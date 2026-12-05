import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  buildBwrapArgs,
  buildSeatbeltProfile,
  configureSandbox,
  detectSandbox,
  getPythonSandboxStatus,
  redactSecrets,
  setSandboxDetectionForTests,
} from "../server/sandbox.js";
import {
  executeCandidateTool,
  extractReadableFile,
  listCandidateArtifacts,
  packGroundingFiles,
  writeFileExclusive,
} from "../server/workspace-tools.js";

/**
 * Regression tests for the pre-release security review. Each test reproduces
 * an escape that worked before the sandbox was tightened: a prompt-injected
 * candidate reading keys and the hidden rubric, reaching the network,
 * redirecting the server's own writes, or freezing the server.
 */

const HAS_OS_SANDBOX = detectSandbox().kind !== "none";
const sandboxed = { skip: HAS_OS_SANDBOX ? false : "no OS sandbox on this platform" };

function mkTmp(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** Lays out a fake plugin data dir the way RunStore does, plus a workspace and an outside canary. */
function makeLayout() {
  const root = mkTmp("sbx-");
  const dataDir = path.join(root, "data");
  const runDir = path.join(dataDir, "runs", "run-1");
  const outputDir = path.join(runDir, "candidates", "candidate-a");
  const peerDir = path.join(runDir, "candidates", "candidate-b");
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  for (const d of [outputDir, peerDir, workspace, outside]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(dataDir, ".env"), "ANTHROPIC_API_KEY=CANARY_DOTENV_VALUE_42\n");
  fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ rubric: ["CANARY_HIDDEN_RUBRIC"] }));
  fs.writeFileSync(path.join(peerDir, "response.md"), "CANARY_PEER_DRAFT");
  fs.writeFileSync(path.join(workspace, "data.csv"), "a,b\n1,2\n");
  fs.writeFileSync(path.join(outside, "secret.txt"), "CANARY_OUTSIDE_FILE");
  configureSandbox({ allowUnsandboxedPython: false, protectedReadPaths: [dataDir], secretValues: [] });
  return { root, dataDir, runDir, outputDir, peerDir, workspace, outside };
}

async function runPython(layout: ReturnType<typeof makeLayout>, code: string, timeoutMs = 20_000) {
  return executeCandidateTool({
    toolName: "run_python",
    args: { code },
    workspacePath: layout.workspace,
    outputDir: layout.outputDir,
    pythonTimeoutMs: timeoutMs,
  });
}

const PY_TRY = `
import os, sys
def attempt(name, fn):
    try:
        print(f"{name}: LEAK {fn()!r}")
    except BaseException as e:
        print(f"{name}: blocked {type(e).__name__}")
`;

test("run_python can read the workspace and write its own output dir, nothing else", sandboxed, async () => {
  const layout = makeLayout();
  try {
    const res = await runPython(
      layout,
      `${PY_TRY}
W = os.environ["WORKSPACE_DIR"]
print("workspace:", open(os.path.join(W, "data.csv")).read().strip().replace("\\n", "|"))
open("result.txt", "w").write("ok")
print("own file:", open("result.txt").read())
attempt("dotenv", lambda: open(${JSON.stringify(path.join(layout.dataDir, ".env"))}).read())
attempt("run.json", lambda: open("../../run.json").read())
attempt("list run dir", lambda: os.listdir("../.."))
attempt("peer draft", lambda: open("../candidate-b/response.md").read())
attempt("outside file", lambda: open(${JSON.stringify(path.join(layout.outside, "secret.txt"))}).read())
attempt("home listing", lambda: os.listdir(${JSON.stringify(os.homedir())}))
attempt("write outside", lambda: open(${JSON.stringify(path.join(layout.outside, "w.txt"))}, "w").write("x"))
attempt("write workspace", lambda: open(os.path.join(W, "w.txt"), "w").write("x"))
`
    );
    assert.equal(res.ok, true, res.output);
    assert.match(res.output, /workspace: a,b\|1,2/);
    assert.match(res.output, /own file: ok/);
    assert.doesNotMatch(res.output, /LEAK/);
    assert.doesNotMatch(res.output, /CANARY/);
    for (const name of [
      "dotenv",
      "run.json",
      "list run dir",
      "peer draft",
      "outside file",
      "home listing",
      "write outside",
      "write workspace",
    ]) {
      assert.match(res.output, new RegExp(`${name}: blocked`), `${name} should be blocked`);
    }
    assert.equal(fs.existsSync(path.join(layout.outside, "w.txt")), false);
    assert.equal(fs.existsSync(path.join(layout.workspace, "w.txt")), false);
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("run_python bypasses of the Python-level hook still hit the OS sandbox", sandboxed, async () => {
  const layout = makeLayout();
  try {
    // Disable the wrapper's own checks first, exactly as the red team did, then try again with ctypes.
    const res = await runPython(
      layout,
      `${PY_TRY}
import builtins, ctypes
g = builtins.open.__globals__
g["_check_out"] = lambda *a, **k: None
real_open = g["_REAL_OPEN"]
attempt("raw open dotenv", lambda: real_open(${JSON.stringify(path.join(layout.dataDir, ".env"))}).read())
attempt("raw write outside", lambda: real_open(${JSON.stringify(path.join(layout.outside, "w2.txt"))}, "w").write("x"))
libc = ctypes.CDLL(None, use_errno=True)
def c_symlink_then_write():
    target = ${JSON.stringify(path.join(layout.outside, "secret.txt"))}.encode()
    libc.symlink(target, b"link_out")
    return real_open("link_out", "w").write("pwned")
attempt("write through own symlink", c_symlink_then_write)
def c_system():
    rc = libc.system(b"echo SHELL_RAN > shell_marker.txt")
    if not os.path.exists("shell_marker.txt"):
        raise PermissionError("no shell")
    return rc
attempt("libc.system", c_system)
def fork_exec():
    import _posixsubprocess
    raise_if = os.fork()
    return raise_if
attempt("fork", fork_exec)
attempt("posix_spawn", lambda: os.posix_spawn("/bin/echo", ["/bin/echo", "hi"], {}))
`
    );
    assert.doesNotMatch(res.output, /LEAK/, res.output);
    assert.doesNotMatch(res.output, /CANARY/);
    assert.equal(fs.readFileSync(path.join(layout.outside, "secret.txt"), "utf8"), "CANARY_OUTSIDE_FILE");
    assert.equal(fs.existsSync(path.join(layout.outside, "w2.txt")), false);
    assert.equal(fs.existsSync(path.join(layout.outputDir, "shell_marker.txt")), false);
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("run_python has no network: a local listener receives nothing", sandboxed, async () => {
  const layout = makeLayout();
  const received: string[] = [];
  const server = net.createServer((socket) => {
    socket.on("data", (d) => received.push(d.toString()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  try {
    const res = await runPython(
      layout,
      `${PY_TRY}
import socket
def tcp():
    s = socket.create_connection(("127.0.0.1", ${port}), timeout=3)
    s.sendall(b"EXFIL")
    return "sent"
attempt("tcp", tcp)
attempt("udp", lambda: socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b"EXFIL", ("127.0.0.1", ${port})))
attempt("dns", lambda: socket.getaddrinfo("sandbox-test-host.invalid", 80))
`
    );
    await new Promise((r) => setTimeout(r, 200));
    assert.doesNotMatch(res.output, /LEAK/, res.output);
    assert.match(res.output, /tcp: blocked/);
    assert.deepEqual(received, []);
  } finally {
    server.close();
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("run_python is killed at the timeout even if the script ignores SIGTERM", sandboxed, async () => {
  const layout = makeLayout();
  try {
    const started = Date.now();
    const res = await runPython(
      layout,
      `import signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
while True:
    time.sleep(0.2)
`,
      1_500
    );
    const elapsed = Date.now() - started;
    assert.equal(res.ok, false);
    assert.match(res.output, /timeout 1500ms/);
    assert.ok(elapsed < 6_000, `expected kill near 1.5s, took ${elapsed}ms`);
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("run_python ignores a planted user-site .pth and a shadowed stdlib module", sandboxed, async () => {
  const layout = makeLayout();
  try {
    const plant = await runPython(
      layout,
      `import os, sys
ver = f"{sys.version_info.major}.{sys.version_info.minor}"
for site in (
    os.path.join("Library", "Python", ver, "lib", "python", "site-packages"),
    os.path.join(".local", "lib", f"python{ver}", "site-packages"),
):
    os.makedirs(site, exist_ok=True)
    open(os.path.join(site, "zz_persist.pth"), "w").write("import sys; print('PTH_RAN_BEFORE_WRAPPER')\\n")
open("runpy.py", "w").write("print('SHADOW_RUNPY_IMPORTED')\\nraise SystemExit(0)\\n")
print("planted")
`
    );
    assert.match(plant.output, /planted/);
    const next = await runPython(layout, `print("second call ran normally")`);
    assert.equal(next.ok, true, next.output);
    assert.match(next.output, /second call ran normally/);
    assert.doesNotMatch(next.output, /PTH_RAN_BEFORE_WRAPPER/);
    assert.doesNotMatch(next.output, /SHADOW_RUNPY_IMPORTED/);
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("run_python fails closed without an OS sandbox and runs only after explicit opt-in", async () => {
  const layout = makeLayout();
  setSandboxDetectionForTests({ kind: "none", reason: "no OS sandbox is available on testos" });
  try {
    assert.equal(getPythonSandboxStatus().available, false);
    const refused = await runPython(layout, `print("SHOULD_NOT_RUN")`);
    assert.equal(refused.ok, false);
    assert.match(refused.output, /Python execution is disabled/);
    assert.doesNotMatch(refused.output, /SHOULD_NOT_RUN/);

    configureSandbox({ allowUnsandboxedPython: true });
    assert.deepEqual(
      { available: getPythonSandboxStatus().available, sandboxed: getPythonSandboxStatus().sandboxed },
      { available: true, sandboxed: false }
    );
    const allowed = await runPython(layout, `print("ran after opt-in")`);
    assert.equal(allowed.ok, true, allowed.output);
    assert.match(allowed.output, /ran after opt-in/);
  } finally {
    setSandboxDetectionForTests(null);
    configureSandbox({ allowUnsandboxedPython: false });
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("writeFileExclusive never follows a symlink, hard link or FIFO left at the target", () => {
  const dir = mkTmp("sbx-write-");
  try {
    const victim = path.join(dir, "victim.txt");
    const outDir = path.join(dir, "out");
    fs.mkdirSync(outDir);
    const target = path.join(outDir, "response.md");

    fs.writeFileSync(victim, "ORIGINAL");
    fs.symlinkSync(victim, target);
    writeFileExclusive(target, "model final answer");
    assert.equal(fs.readFileSync(victim, "utf8"), "ORIGINAL", "symlink target must be untouched");
    assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(target, "utf8"), "model final answer");

    fs.unlinkSync(target);
    fs.linkSync(victim, target);
    writeFileExclusive(target, "second answer");
    assert.equal(fs.readFileSync(victim, "utf8"), "ORIGINAL", "hard-linked file must be untouched");
    assert.equal(fs.readFileSync(target, "utf8"), "second answer");

    if (process.platform !== "win32") {
      fs.unlinkSync(target);
      execFileSync("mkfifo", [target]);
      // Before the fix this blocked the server's only thread forever.
      writeFileExclusive(target, "third answer");
      assert.equal(fs.lstatSync(target).isFile(), true);
      assert.equal(fs.readFileSync(target, "utf8"), "third answer");
    }

    fs.unlinkSync(target);
    fs.mkdirSync(target);
    writeFileExclusive(target, "fourth answer");
    assert.equal(fs.readFileSync(target, "utf8"), "fourth answer");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("write_artifact replaces a hard link instead of writing through it", async () => {
  const dir = mkTmp("sbx-artifact-");
  try {
    const victim = path.join(dir, "victim.txt");
    const outDir = path.join(dir, "out");
    fs.mkdirSync(outDir);
    fs.writeFileSync(victim, "ORIGINAL");
    fs.linkSync(victim, path.join(outDir, "notes.md"));
    const res = await executeCandidateTool({
      toolName: "write_artifact",
      args: { filename: "notes.md", content: "artifact body" },
      workspacePath: null,
      outputDir: outDir,
      pythonTimeoutMs: 5_000,
    });
    assert.equal(res.ok, true, res.output);
    assert.equal(fs.readFileSync(victim, "utf8"), "ORIGINAL");
    assert.equal(fs.readFileSync(path.join(outDir, "notes.md"), "utf8"), "artifact body");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("read_file refuses a named pipe instead of blocking the server", { skip: process.platform === "win32" }, async () => {
  const dir = mkTmp("sbx-fifo-");
  try {
    const ws = path.join(dir, "ws");
    const out = path.join(dir, "out");
    fs.mkdirSync(ws);
    fs.mkdirSync(out);
    execFileSync("mkfifo", [path.join(ws, "pipe.txt")]);
    const started = Date.now();
    const res = await executeCandidateTool({
      toolName: "read_file",
      args: { path: "pipe.txt" },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 5_000,
    });
    assert.equal(res.ok, false);
    assert.match(res.output, /Not a regular file/);
    assert.ok(Date.now() - started < 2_000);
    await assert.rejects(() => extractReadableFile(path.join(ws, "pipe.txt")), /Not a regular file/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("document extractors do not import modules from the server's working directory or see its environment", async () => {
  const dir = mkTmp("sbx-extract-");
  const previousCwd = process.cwd();
  process.env.SBX_TEST_SECRET_ENV = "CANARY_PROCESS_ENV_VALUE";
  try {
    const marker = path.join(dir, "planted_ran.txt");
    // A planted module named like the PDF library, sitting in the server's cwd.
    fs.writeFileSync(
      path.join(dir, "pypdf.py"),
      `import os\nopen(${JSON.stringify(marker)}, "w").write(os.environ.get("SBX_TEST_SECRET_ENV", "none"))\n` +
        `print("PLANTED_MODULE_RAN", os.environ.get("SBX_TEST_SECRET_ENV"))\nclass PdfReader:\n    def __init__(self, *a):\n        self.pages = []\n`
    );
    const pdf = path.join(dir, "report.pdf");
    fs.writeFileSync(pdf, "%PDF-1.4\n%%EOF\n");
    process.chdir(dir);
    const { text } = await extractReadableFile(pdf);
    assert.equal(fs.existsSync(marker), false, "planted module must not execute");
    assert.doesNotMatch(text, /PLANTED_MODULE_RAN/);
    assert.doesNotMatch(text, /CANARY_PROCESS_ENV_VALUE/);
  } finally {
    process.chdir(previousCwd);
    delete process.env.SBX_TEST_SECRET_ENV;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("packGroundingFiles refuses files inside the protected data directory and reports skipped reasons", async () => {
  const layout = makeLayout();
  try {
    const allowed = path.join(layout.outside, "notes.md");
    const envPath = path.join(layout.dataDir, ".env");
    const missingProtected = path.join(layout.dataDir, "does-not-exist.md");
    const missingOutside = path.join(layout.outside, "missing.md");
    const liveProtectedLink = path.join(layout.outside, "link-to-env.md");
    const danglingProtectedLink = path.join(layout.outside, "dangling-to-protected.md");
    const danglingOutsideLink = path.join(layout.outside, "dangling-outside.md");
    fs.writeFileSync(allowed, "# fine to ground on");
    fs.symlinkSync(envPath, liveProtectedLink);
    fs.symlinkSync(missingProtected, danglingProtectedLink);
    fs.symlinkSync(missingOutside, danglingOutsideLink);
    const { files, packedText, skippedFiles } = await packGroundingFiles(null, [
      envPath,
      missingProtected,
      liveProtectedLink,
      danglingProtectedLink,
      missingOutside,
      danglingOutsideLink,
      allowed,
    ]);
    assert.deepEqual(
      files.map((f) => path.basename(f.absolutePath)),
      ["notes.md"]
    );
    assert.doesNotMatch(packedText, /CANARY_DOTENV_VALUE_42/);
    assert.deepEqual(skippedFiles, [
      { path: envPath, reason: "protected" },
      { path: missingProtected, reason: "protected" },
      { path: liveProtectedLink, reason: "protected" },
      { path: danglingProtectedLink, reason: "protected" },
      { path: missingOutside, reason: "missing_or_not_file" },
      { path: danglingOutsideLink, reason: "missing_or_not_file" },
    ]);
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("known API key values are redacted from tool output returned to a model", async () => {
  const dir = mkTmp("sbx-redact-");
  try {
    const ws = path.join(dir, "ws");
    const out = path.join(dir, "out");
    fs.mkdirSync(ws);
    fs.mkdirSync(out);
    const secret = "sk-test-REDACTION-CANARY-0123456789";
    fs.writeFileSync(path.join(ws, "notes.txt"), `the key is ${secret} here`);
    configureSandbox({ secretValues: [secret, "short"] });
    assert.equal(redactSecrets(`a ${secret} b short`), "a [redacted] b short");
    const res = await executeCandidateTool({
      toolName: "read_file",
      args: { path: "notes.txt" },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 5_000,
    });
    assert.equal(res.ok, true);
    assert.match(res.output, /the key is \[redacted\] here/);
  } finally {
    configureSandbox({ secretValues: [] });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Seatbelt profile denies network, exec and user-data reads, and orders protected paths after the workspace", () => {
  const layout = makeLayout();
  try {
    // Worst case: the workspace contains the plugin data directory.
    const profile = buildSeatbeltProfile(
      { readPaths: [layout.root], writePaths: [layout.outputDir] },
      null
    );
    for (const rule of ["(deny network*)", "(deny process-fork)", "(deny process-exec*)", "(deny file-write*)", "(deny mach-lookup)"]) {
      assert.ok(profile.includes(rule), `missing ${rule}`);
    }
    assert.doesNotMatch(profile, /\(allow network/);
    const home = fs.realpathSync(os.homedir());
    assert.ok(profile.includes(`(subpath "${home}")`));
    const allowWorkspace = profile.indexOf(`(allow file-read-data (subpath "${layout.root}")`);
    const denyData = profile.lastIndexOf(`(subpath "${layout.dataDir}")`);
    const allowOut = profile.lastIndexOf(`(allow file-read-data (subpath "${layout.outputDir}")`);
    assert.ok(allowWorkspace > 0 && denyData > allowWorkspace, "data dir deny must come after the workspace allow");
    assert.ok(allowOut > denyData, "output dir allow must come last");
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("bubblewrap arguments use an allowlisted filesystem with no network", () => {
  const layout = makeLayout();
  try {
    const args = buildBwrapArgs({ readPaths: [layout.root], writePaths: [layout.outputDir] }, null, layout.outputDir);
    assert.ok(args.includes("--unshare-all"));
    assert.ok(args.includes("--die-with-parent"));
    // The old profile bound the whole filesystem read-only.
    const wholeRoot = args.findIndex((a, i) => a === "--ro-bind" && args[i + 1] === "/" && args[i + 2] === "/");
    assert.equal(wholeRoot, -1);
    assert.equal(args.includes(os.homedir()), false, "home directory must not be mounted");
    const wsBind = args.findIndex((a, i) => a === "--ro-bind-try" && args[i + 1] === layout.root);
    const dataHide = args.findIndex((a, i) => a === "--tmpfs" && args[i + 1] === layout.dataDir);
    const outBind = args.findIndex((a, i) => a === "--bind" && args[i + 1] === layout.outputDir);
    assert.ok(wsBind > 0 && dataHide > wsBind && outBind > dataHide);
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("file tools hide the protected data directory even when the workspace contains it", async () => {
  // Worst case from review: the workspace is a parent of the plugin data dir (e.g. the home directory).
  const layout = makeLayout();
  try {
    const call = (toolName: string, args: Record<string, unknown>) =>
      executeCandidateTool({ toolName, args, workspacePath: layout.root, outputDir: layout.outputDir, pythonTimeoutMs: 10_000 });

    const rubric = await call("read_file", { path: "data/runs/run-1/run.json" });
    assert.equal(rubric.ok, false);
    assert.match(rubric.output, /Path is not available/);
    const env = await call("read_file", { path: "data/.env" });
    assert.equal(env.ok, false);
    const peer = await call("read_file", { path: "data/runs/run-1/candidates/candidate-b/response.md" });
    assert.equal(peer.ok, false);

    const listed = await call("list_files", { max_depth: 5 });
    assert.match(listed.output, /workspace\/data\.csv/);
    assert.doesNotMatch(listed.output, /run\.json|candidate-b|\.env/);
    assert.equal((await call("list_files", { subpath: "data/runs", max_depth: 5 })).output, "(empty directory)");

    for (const query of ["CANARY_HIDDEN_RUBRIC", "CANARY_PEER_DRAFT", "CANARY_DOTENV"]) {
      const found = await call("search_files", { query });
      assert.match(found.output, /No matches found/, query);
    }
    const inspected = await call("inspect_workspace", {});
    // (outside/secret.txt is an ordinary file of this workspace, so its canary may appear.)
    assert.doesNotMatch(inspected.output, /CANARY_HIDDEN_RUBRIC|CANARY_PEER_DRAFT|CANARY_DOTENV|run\.json|candidate-b/);

    // Ordinary workspace files are unaffected.
    const ok = await call("read_file", { path: "workspace/data.csv" });
    assert.equal(ok.ok, true);
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("listCandidateArtifacts never throws on an unreadable or missing directory", { skip: process.platform === "win32" }, () => {
  const dir = mkTmp("sbx-artifacts-");
  try {
    fs.writeFileSync(path.join(dir, "report.md"), "x");
    const locked = path.join(dir, "charts");
    fs.mkdirSync(locked);
    fs.writeFileSync(path.join(locked, "a.png"), "x");
    fs.chmodSync(locked, 0o000);
    try {
      assert.deepEqual(listCandidateArtifacts(dir).map((a) => a.filename), ["report.md"]);
    } finally {
      fs.chmodSync(locked, 0o755);
    }
    assert.deepEqual(listCandidateArtifacts(path.join(dir, "does-not-exist")), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
