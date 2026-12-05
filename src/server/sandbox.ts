import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * OS-level sandbox for every subprocess that touches untrusted input:
 * model-written Python (`run_python`) and the document extractors.
 *
 * Threat model: a model that has been prompt-injected by a document in the
 * user's workspace. The sandbox must stop it from reading the user's data
 * outside the workspace and its own output directory (API keys, the hidden
 * rubric, other seats' drafts, home directories, mounted volumes, temp files),
 * from reaching the network, from writing outside its output directory, and
 * from leaving processes behind. On macOS the read policy is a denylist of
 * user-data locations: system locations (/usr, /System, /Library, /opt, /etc)
 * stay readable because the interpreter needs them.
 *
 * macOS uses Seatbelt (`/usr/bin/sandbox-exec`), Linux uses bubblewrap.
 * Anything else has no OS sandbox, and `run_python` refuses to run there
 * unless the user explicitly opts in (`allowUnsandboxedPython`).
 */

export interface SandboxPolicy {
  /** Opt-in escape hatch for platforms with no OS sandbox. Never set implicitly. */
  allowUnsandboxedPython: boolean;
  /** Directories no sandboxed process may read, even inside the workspace (plugin data dir). */
  protectedReadPaths: string[];
  /** Exact secret values (API keys) scrubbed from any tool output returned to a model. */
  secretValues: string[];
}

function defaultProtectedReadPaths(): string[] {
  return [
    process.env.ARENA_DATA_DIR,
    process.env.PLUGIN_DATA,
    path.join(os.homedir(), ".gemini"),
  ].filter((p): p is string => typeof p === "string" && p.length > 0);
}

let policy: SandboxPolicy = {
  allowUnsandboxedPython: process.env.ARENA_ALLOW_UNSANDBOXED_PYTHON === "1",
  protectedReadPaths: defaultProtectedReadPaths(),
  secretValues: [],
};

export function configureSandbox(partial: Partial<SandboxPolicy>): void {
  policy = {
    allowUnsandboxedPython:
      partial.allowUnsandboxedPython ?? policy.allowUnsandboxedPython,
    protectedReadPaths: partial.protectedReadPaths
      ? Array.from(new Set([...defaultProtectedReadPaths(), ...partial.protectedReadPaths]))
      : policy.protectedReadPaths,
    secretValues: partial.secretValues
      ? partial.secretValues.filter((s) => typeof s === "string" && s.length >= 12)
      : policy.secretValues,
  };
}

export function getSandboxPolicy(): SandboxPolicy {
  return { ...policy, protectedReadPaths: [...policy.protectedReadPaths], secretValues: [...policy.secretValues] };
}

/**
 * Best-effort scrub of known secret values from text that is about to be sent
 * to a model. This only catches verbatim echoes; the read and network denials
 * in the OS sandbox are the real control.
 */
export function redactSecrets(text: string): string {
  let out = text;
  for (const secret of policy.secretValues) {
    if (secret && out.includes(secret)) out = out.split(secret).join("[redacted]");
  }
  return out;
}

/** True when a path lies inside a directory no candidate may ever read. */
export function isProtectedPath(absolutePath: string): boolean {
  const real = resolveDeepestReal(absolutePath);
  return uniqueReal(policy.protectedReadPaths).some((prot) => isWithin(prot, real));
}

/**
 * A cheap matcher for directory walks: resolves the protected directories once
 * and then tests already-resolved paths by prefix.
 */
export function makeProtectedPathMatcher(): (realPath: string) => boolean {
  const roots = uniqueReal(policy.protectedReadPaths);
  if (roots.length === 0) return () => false;
  return (realPath: string) => roots.some((prot) => isWithin(prot, realPath));
}

export type SandboxKind = "seatbelt" | "bwrap" | "none";

export interface SandboxDetection {
  kind: SandboxKind;
  launcher?: string;
  /** Human-readable reason when kind is "none". */
  reason?: string;
}

let detectionOverride: SandboxDetection | null = null;
let cachedDetection: SandboxDetection | null = null;

/** Test hook: force a detection result (pass null to restore real detection). */
export function setSandboxDetectionForTests(detection: SandboxDetection | null): void {
  detectionOverride = detection;
}

export function detectSandbox(): SandboxDetection {
  if (detectionOverride) return detectionOverride;
  if (cachedDetection) return cachedDetection;
  let result: SandboxDetection;
  if (process.platform === "darwin") {
    result = fs.existsSync("/usr/bin/sandbox-exec")
      ? { kind: "seatbelt", launcher: "/usr/bin/sandbox-exec" }
      : { kind: "none", reason: "/usr/bin/sandbox-exec is missing" };
  } else if (process.platform === "linux") {
    const bwrap = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"].find((p) => fs.existsSync(p));
    if (!bwrap) {
      result = { kind: "none", reason: "bubblewrap (bwrap) is not installed" };
    } else {
      // Being installed is not enough: inside containers, or where unprivileged user
      // namespaces are restricted, bwrap cannot create a sandbox at all.
      const probeError = probeBwrap(bwrap);
      result = probeError
        ? { kind: "none", reason: `bubblewrap is installed but cannot create a sandbox here (${probeError})` }
        : { kind: "bwrap", launcher: bwrap };
    }
  } else {
    result = { kind: "none", reason: `no OS sandbox is available on ${process.platform}` };
  }
  cachedDetection = result;
  return result;
}

function probeBwrap(bwrap: string): string | null {
  try {
    execFileSync(
      bwrap,
      ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "/bin/sh", "-c", ":"],
      { timeout: 10_000, stdio: ["ignore", "ignore", "pipe"] }
    );
    return null;
  } catch (err) {
    const stderr = (err as { stderr?: Buffer | string }).stderr;
    const detail = stderr ? String(stderr).trim().split("\n").pop() : err instanceof Error ? err.message : String(err);
    return (detail || "unknown error").slice(0, 200);
  }
}

/** Environment variables Windows programs need to start; empty elsewhere. */
export function platformBaseEnv(): Record<string, string> {
  if (process.platform !== "win32") return {};
  const out: Record<string, string> = {};
  for (const name of ["SYSTEMROOT", "WINDIR", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "TEMP", "TMP", "PATHEXT", "COMSPEC"]) {
    const value = process.env[name];
    if (value) out[name] = value;
  }
  return out;
}

export class SandboxUnavailableError extends Error {
  constructor(reason: string) {
    super(
      `Python execution is disabled: ${reason}. Model-written code only runs inside an OS sandbox ` +
        `(macOS sandbox-exec or Linux bubblewrap).`
    );
    this.name = "SandboxUnavailableError";
  }
}

/** Whether `run_python` can run at all under the current platform and policy. */
export function getPythonSandboxStatus(): { available: boolean; sandboxed: boolean; detail: string } {
  const det = detectSandbox();
  if (det.kind !== "none") {
    return { available: true, sandboxed: true, detail: `OS sandbox: ${det.kind}` };
  }
  if (policy.allowUnsandboxedPython) {
    return {
      available: true,
      sandboxed: false,
      detail: `UNSANDBOXED (${det.reason}); allowUnsandboxedPython is enabled`,
    };
  }
  return { available: false, sandboxed: false, detail: det.reason ?? "no OS sandbox" };
}

export interface PythonRuntime {
  /** Interpreter path to launch (sys.executable of `python3` on PATH). */
  executable: string;
  realExecutable: string;
  /** sys.prefix / base_prefix / exec_prefix: must be readable and executable in the sandbox. */
  prefixes: string[];
  /** sys.path entries of the isolated interpreter. */
  sysPath: string[];
  /** The real user's site-packages directory, if it exists (pip --user installs). */
  userSite: string | null;
  version: string;
}

const PYTHON_PROBE = `import json, os, site, sys
print(json.dumps({
    "executable": sys.executable,
    "realExecutable": os.path.realpath(sys.executable),
    "prefixes": sorted({sys.prefix, sys.base_prefix, sys.exec_prefix, getattr(sys, "base_exec_prefix", sys.exec_prefix)}),
    "sysPath": [p for p in sys.path if p],
    "userSite": site.getusersitepackages(),
    "version": "%d.%d.%d" % sys.version_info[:3],
}))`;

let cachedRuntime: PythonRuntime | null | undefined;
let lastFailedProbeAt = 0;
const FAILED_PROBE_RETRY_MS = 60_000;

function probePython(command: string): PythonRuntime | null {
  try {
    const stdout = execFileSync(command, ["-I", "-c", PYTHON_PROBE], {
      encoding: "utf8",
      timeout: 15_000,
      cwd: os.tmpdir(),
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin:/opt/homebrew/bin",
        HOME: os.homedir(),
        ...platformBaseEnv(),
      },
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "{}") as Partial<PythonRuntime>;
    if (!parsed.executable) return null;
    const userSite = parsed.userSite && fs.existsSync(parsed.userSite) ? parsed.userSite : null;
    return {
      executable: parsed.executable,
      realExecutable: parsed.realExecutable ?? parsed.executable,
      prefixes: (parsed.prefixes ?? []).filter(Boolean),
      sysPath: (parsed.sysPath ?? []).filter(Boolean),
      userSite,
      version: parsed.version ?? "unknown",
    };
  } catch {
    return null;
  }
}

/**
 * Resolves the Python interpreter. The probe runs our own fixed code with `-I`
 * (isolated: ignores the working directory, PYTHON* variables and user site),
 * so it is safe to run outside the sandbox.
 *
 * The result is cached, but revalidated cheaply on every call: if the
 * interpreter was upgraded or removed while the server was running (its real
 * path changed), the sandbox rules built from the old paths would deny the new
 * binary, so the probe runs again. A failed probe is retried after a minute
 * rather than remembered for the life of the process.
 */
export function getPythonRuntime(): PythonRuntime | null {
  if (cachedRuntime) {
    if (realOrNull(cachedRuntime.executable) === cachedRuntime.realExecutable) return cachedRuntime;
    cachedRuntime = undefined;
  }
  if (cachedRuntime === null && Date.now() - lastFailedProbeAt < FAILED_PROBE_RETRY_MS) return null;
  const commands = process.platform === "win32" ? ["python3", "python"] : ["python3"];
  let found: PythonRuntime | null = null;
  for (const command of commands) {
    found = probePython(command);
    if (found) break;
  }
  cachedRuntime = found;
  if (!found) lastFailedProbeAt = Date.now();
  return cachedRuntime;
}

/** Test hook: forget the cached interpreter probe. */
export function resetPythonRuntimeCacheForTests(): void {
  cachedRuntime = undefined;
  lastFailedProbeAt = 0;
}

export interface SandboxSpec {
  /** Directories the process may read (recursively). */
  readPaths: string[];
  /** Individual files the process may read. */
  readFiles?: string[];
  /** Directories the process may read and write (recursively). */
  writePaths: string[];
  /** Extra executables (beyond the Python install) the process may exec. */
  execFiles?: string[];
  /** Cocoa command-line tools (textutil) need Mach service lookups; Python does not. */
  allowMachLookup?: boolean;
}

function realOrNull(p: string): string | null {
  try {
    return fs.realpathSync(path.resolve(p));
  } catch {
    return null;
  }
}

function resolveDeepestReal(p: string, hopsRemaining = 32): string {
  const resolved = path.resolve(p);
  const tail: string[] = [];
  let cur = resolved;
  while (true) {
    const real = realOrNull(cur);
    if (real) return tail.length ? path.join(real, ...tail.reverse()) : real;
    if (hopsRemaining > 0) {
      try {
        if (fs.lstatSync(cur).isSymbolicLink()) {
          const target = fs.readlinkSync(cur);
          const resolvedTarget = path.resolve(path.dirname(cur), target);
          const next = tail.length ? path.join(resolvedTarget, ...tail.reverse()) : resolvedTarget;
          return resolveDeepestReal(next, hopsRemaining - 1);
        }
      } catch {
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return resolved;
    tail.push(path.basename(cur));
    cur = parent;
  }
}

function uniqueReal(paths: Array<string | null | undefined>): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    if (!p) continue;
    const real = realOrNull(p);
    if (real) out.add(real);
  }
  return Array.from(out);
}

function isWithin(root: string, candidate: string): boolean {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate === root || candidate.startsWith(prefix);
}

function sbQuote(p: string): string {
  return `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function pythonReadPaths(runtime: PythonRuntime | null): string[] {
  if (!runtime) return [];
  const fromEnv = (process.env.PYTHONPATH ?? "").split(path.delimiter).filter(Boolean);
  return uniqueReal([...runtime.prefixes, ...runtime.sysPath, runtime.userSite, ...fromEnv]);
}

function pythonExecEntries(runtime: PythonRuntime | null): { literals: string[]; subpaths: string[] } {
  if (!runtime) return { literals: [], subpaths: [] };
  const literals = Array.from(
    new Set([runtime.executable, runtime.realExecutable, ...uniqueReal([runtime.executable])])
  );
  return { literals, subpaths: uniqueReal(runtime.prefixes) };
}

/**
 * Seatbelt profile. Later rules win, so the order is: broad denials, then the
 * narrow allowances, then the protected paths, then the output directory.
 *
 * Reads: `file-read-data` (file contents and directory listings) is denied for
 * every user-data location and re-allowed only for the workspace, the Python
 * install and the output directory. Metadata (stat) stays allowed because
 * path resolution needs it.
 */
export function buildSeatbeltProfile(spec: SandboxSpec, runtime: PythonRuntime | null): string {
  const home = realOrNull(os.homedir());
  const tmp = realOrNull(os.tmpdir());
  const deniedReadRoots = uniqueReal([
    "/Users",
    "/Volumes",
    "/private/tmp",
    "/private/var/folders",
    home,
    tmp,
    // Service data and config that Homebrew and apps keep outside home directories.
    "/opt/homebrew/var",
    "/opt/homebrew/etc",
    "/usr/local/var",
    "/usr/local/etc",
    "/Library/Application Support",
  ]);
  const exec = pythonExecEntries(runtime);
  const execLiterals = Array.from(new Set([...exec.literals, ...(spec.execFiles ?? []), ...uniqueReal(spec.execFiles ?? [])]));
  const readSubpaths = Array.from(new Set([...uniqueReal(spec.readPaths), ...pythonReadPaths(runtime)]));
  const readLiterals = uniqueReal(spec.readFiles ?? []);
  const writeSubpaths = uniqueReal(spec.writePaths);
  const protectedPaths = uniqueReal(policy.protectedReadPaths);

  const lines: string[] = [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny system-socket)",
    "(deny process-fork)",
    "(deny process-exec*)",
  ];
  const execRules = [
    ...execLiterals.map((p) => `(literal ${sbQuote(p)})`),
    ...exec.subpaths.map((p) => `(subpath ${sbQuote(p)})`),
  ];
  if (execRules.length) lines.push(`(allow process-exec* ${execRules.join(" ")})`);
  lines.push("(deny signal (target others))", "(deny appleevent-send)", "(deny lsopen)");
  if (!spec.allowMachLookup) {
    lines.push(
      "(deny mach-lookup)",
      '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))'
    );
  }
  lines.push("(deny file-write*)");
  const writeRules = [
    ...writeSubpaths.map((p) => `(subpath ${sbQuote(p)})`),
    '(literal "/dev/null")',
    '(literal "/dev/dtracehelper")',
  ];
  lines.push(`(allow file-write* ${writeRules.join(" ")})`);
  lines.push(`(deny file-read-data ${deniedReadRoots.map((p) => `(subpath ${sbQuote(p)})`).join(" ")})`);
  const readRules = [
    ...readSubpaths.map((p) => `(subpath ${sbQuote(p)})`),
    ...readLiterals.map((p) => `(literal ${sbQuote(p)})`),
  ];
  if (readRules.length) lines.push(`(allow file-read-data ${readRules.join(" ")})`);
  if (protectedPaths.length) {
    lines.push(`(deny file-read-data ${protectedPaths.map((p) => `(subpath ${sbQuote(p)})`).join(" ")})`);
  }
  if (writeSubpaths.length) {
    lines.push(`(allow file-read-data ${writeSubpaths.map((p) => `(subpath ${sbQuote(p)})`).join(" ")})`);
  }
  return lines.join("\n");
}

/**
 * bubblewrap arguments. The filesystem is an allowlist: system directories,
 * the Python install, the workspace (read-only) and the output directory
 * (read-write). The home directory and the plugin data directory are simply
 * not mounted. All namespaces are unshared, so there is no network, and the
 * PID namespace is torn down when the launcher dies.
 */
export function buildBwrapArgs(spec: SandboxSpec, runtime: PythonRuntime | null, cwd: string): string[] {
  const args: string[] = ["--unshare-all", "--die-with-parent", "--new-session"];
  for (const sys of ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/etc", "/opt", "/nix"]) {
    args.push("--ro-bind-try", sys, sys);
  }
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
  const readSubpaths = Array.from(new Set([...pythonReadPaths(runtime), ...uniqueReal(spec.readPaths)]));
  for (const p of readSubpaths) args.push("--ro-bind-try", p, p);
  // The interpreter is launched by the path Python reported (so virtualenvs keep
  // working), which may run through symlinks. Only resolved paths are mounted
  // above, so also mount each one at its unresolved location.
  if (runtime) {
    for (const original of [runtime.executable, ...runtime.prefixes, ...runtime.sysPath, runtime.userSite]) {
      if (!original) continue;
      const real = realOrNull(original);
      if (real && real !== path.resolve(original)) args.push("--ro-bind-try", real, path.resolve(original));
    }
  }
  for (const p of uniqueReal(spec.readFiles ?? [])) args.push("--ro-bind-try", p, p);
  for (const p of spec.execFiles ?? []) {
    const real = realOrNull(p);
    if (real) args.push("--ro-bind-try", real, real);
  }
  // Hide protected directories that a read bind above would otherwise expose.
  for (const prot of uniqueReal(policy.protectedReadPaths)) {
    if (readSubpaths.some((r) => isWithin(r, prot))) args.push("--tmpfs", prot);
  }
  for (const p of uniqueReal(spec.writePaths)) args.push("--bind", p, p);
  args.push("--chdir", cwd);
  return args;
}

export interface SandboxedExecOptions {
  spec: SandboxSpec;
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  maxBuffer: number;
  /**
   * true: refuse to run when no OS sandbox exists and the user has not opted in
   * (model-written code). false: fall back to a plain subprocess (our own fixed
   * extractor code reading a document).
   */
  requireSandbox: boolean;
}

/**
 * Runs a command inside the OS sandbox. The child is killed with SIGKILL on
 * timeout so a script that ignores SIGTERM cannot outlive its deadline.
 */
export async function execSandboxed(
  cmd: string,
  args: string[],
  opts: SandboxedExecOptions
): Promise<{ stdout: string; stderr: string }> {
  const det = detectSandbox();
  const runtime = getPythonRuntime();
  let execCmd = cmd;
  let execArgs = args;

  if (det.kind === "seatbelt" && det.launcher) {
    execCmd = det.launcher;
    execArgs = ["-p", buildSeatbeltProfile(opts.spec, runtime), cmd, ...args];
  } else if (det.kind === "bwrap" && det.launcher) {
    execCmd = det.launcher;
    execArgs = [...buildBwrapArgs(opts.spec, runtime, opts.cwd), "--", cmd, ...args];
  } else if (opts.requireSandbox && !policy.allowUnsandboxedPython) {
    throw new SandboxUnavailableError(det.reason ?? "no OS sandbox is available");
  }

  const { stdout, stderr } = await execFileAsync(execCmd, execArgs, {
    cwd: opts.cwd,
    timeout: opts.timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: opts.maxBuffer,
    env: opts.env,
  });
  return { stdout, stderr };
}

let cachedSupportDir: string | null = null;

/**
 * A server-owned directory outside every candidate's reach. It holds the
 * Python wrapper (so a candidate cannot shadow or rewrite it) and serves as an
 * empty working directory for extractors (so `python -c` cannot import a
 * planted module from the server's working directory).
 */
export function getSandboxSupportDir(): string {
  if (cachedSupportDir && fs.existsSync(cachedSupportDir)) return cachedSupportDir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pyrun-"));
  fs.mkdirSync(path.join(dir, "empty"), { recursive: true });
  cachedSupportDir = fs.realpathSync(dir);
  return cachedSupportDir;
}

/** Resolves a command on PATH without a shell. Returns null when not found. */
export function findOnPath(name: string): string | null {
  const dirs = (process.env.PATH ?? "/usr/bin:/bin:/opt/homebrew/bin").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}
