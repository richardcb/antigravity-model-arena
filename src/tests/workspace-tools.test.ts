import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertWithinRoot,
  CANDIDATE_TOOL_DEFINITIONS,
  compactMiddle,
  compactMiddleWithStats,
  executeCandidateTool,
  extractReadableFile,
  listDirectoryTree,
  packGroundingFiles,
  RUN_PYTHON_FAIL_STDOUT_CAP,
  RUN_PYTHON_STDOUT_CAP,
} from "../server/workspace-tools.js";
import { execFileSync } from "node:child_process";
import { saveApiKeys } from "../server/config.js";
import { runProviderCompletion } from "../server/providers.js";

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("inspect_workspace is first in CANDIDATE_TOOL_DEFINITIONS and summarizes fixtures/q4-expansion in one call", async () => {
  assert.equal(CANDIDATE_TOOL_DEFINITIONS[0]?.name, "inspect_workspace");
  assert.match(CANDIDATE_TOOL_DEFINITIONS[0]?.description ?? "", /Call this FIRST/i);

  const fixtureWs = path.resolve(process.cwd(), "fixtures/q4-expansion");
  const out = mkTmp("arena-inspect-out-");
  try {
    const res = await executeCandidateTool({
      toolName: "inspect_workspace",
      args: {},
      workspacePath: fixtureWs,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(res.ok, true);
    assert.ok(res.output.length <= 26_000);

    // Tree with sizes
    assert.match(res.output, /board-memo\.md/);
    assert.match(res.output, /unit_economics\.json/);
    assert.match(res.output, /transactions_q3\.csv/);

    // Full small MD & JSON content
    assert.match(res.output, /Q4 Go-to-Market Budget Proposal/);
    assert.match(res.output, /"q4_marketing_budget_usd": 400000/);

    // Bounded CSV header + exact row count (1 header + 196 data rows = 197 lines) + preview rows
    assert.match(res.output, /Total lines: 197 \(1 header \+ 196 data rows\)/);
    assert.match(res.output, /Header: invoice_id,date,region,tier,gross_usd,status,support_hours,cac_usd/);
    assert.match(res.output, /Sample rows \(8 of 196\):/);
    assert.match(res.output, /INV-1035/);
    // Must never dump all 196 rows
    assert.doesNotMatch(res.output, /INV-1196/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("inspect_workspace ignores hidden files/node_modules and honors custom params + 26k cap", async () => {
  const ws = mkTmp("arena-inspect-ws-");
  const out = mkTmp("arena-inspect-out2-");
  try {
    fs.writeFileSync(path.join(ws, ".secret"), "SHOULD_NOT_APPEAR", "utf8");
    fs.mkdirSync(path.join(ws, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(ws, "node_modules", "pkg", "index.js"), "IGNORED", "utf8");
    fs.writeFileSync(path.join(ws, "small.md"), "Hello world", "utf8");
    fs.writeFileSync(path.join(ws, "large.txt"), "X".repeat(7_000), "utf8");
    fs.writeFileSync(path.join(ws, "data.tsv"), "a\tb\n1\t2\n3\t4\n5\t6\n", "utf8");

    const res = await executeCandidateTool({
      toolName: "inspect_workspace",
      args: { max_text_chars: 1000, csv_preview_rows: 2 },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(res.ok, true);
    assert.doesNotMatch(res.output, /\.secret/);
    assert.doesNotMatch(res.output, /SHOULD_NOT_APPEAR/);
    assert.doesNotMatch(res.output, /node_modules/);
    assert.match(res.output, /Hello world/);
    assert.doesNotMatch(res.output, /X{100}/);
    assert.match(res.output, /Total lines: 4 \(1 header \+ 3 data rows\)/);
    assert.match(res.output, /Sample rows \(2 of 3\):/);
    assert.doesNotMatch(res.output, /5\t6/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("providers populate ToolTraceEntry.error (<=240 chars) when a tool call fails", async () => {
  const dataDir = mkTmp("arena-trace-data-");
  const ws = mkTmp("arena-trace-ws-");
  const out = mkTmp("arena-trace-out-");
  const origFetch = globalThis.fetch;
  let callCount = 0;
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock-key" });
    globalThis.fetch = (async () => {
      callCount++;
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            content: [
              { type: "tool_use", id: "tu_1", name: "read_file", input: { path: "missing_file.txt" } },
            ],
            usage: { input_tokens: 10, output_tokens: 10 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "Done." }],
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const res = await runProviderCompletion({
      dataDir,
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "low",
      systemPrompt: "sys",
      userPrompt: "usr",
      toolsEnabled: true,
      workspacePath: ws,
      outputDir: out,
      maxToolTurns: 3,
    });
    assert.equal(res.toolTrace.length, 1);
    assert.equal(res.toolTrace[0].ok, false);
    assert.ok(res.toolTrace[0].error && res.toolTrace[0].error.length > 0 && res.toolTrace[0].error.length <= 240);
    assert.match(res.toolTrace[0].error!, /Tool error \(read_file\)/);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("run_python hardens fd open(), __name__ == '__main__', write guard, and returns both stdout and stderr on failure", async () => {
  const ws = mkTmp("arena-py-ws-");
  const out = mkTmp("arena-py-out-");
  try {
    const pyDef = CANDIDATE_TOOL_DEFINITIONS.find((t) => t.name === "run_python");
    assert.ok(pyDef);
    assert.match(pyDef.description, /STATELESS/i);

    // 1. Integer fd open() + os.PathLike + __name__ == '__main__'
    const fdRes = await executeCandidateTool({
      toolName: "run_python",
      args: {
        code: `import os, pathlib

def main():
    r_fd, w_fd = os.pipe()
    with open(w_fd, "w") as wf:
        wf.write("from_pipe")
    with open(r_fd, "r") as rf:
        data = rf.read()
    p = pathlib.Path("pathlike.txt")
    with open(p, "w") as pf:
        pf.write(data + ":" + __name__)
    print("OK=" + data + ":" + __name__)

if __name__ == "__main__":
    main()`,
      },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(fdRes.ok, true, fdRes.output);
    assert.match(fdRes.output, /OK=from_pipe:__main__/);
    assert.equal(fs.readFileSync(path.join(out, "pathlike.txt"), "utf8"), "from_pipe:__main__");

    // 2. Write outside OUTPUT_DIR (including via PathLike) is blocked
    const blockedRes = await executeCandidateTool({
      toolName: "run_python",
      args: {
        code: `import os, pathlib
with open(pathlib.Path(os.environ["WORKSPACE_DIR"]) / "escape.txt", "w") as f:
    f.write("bad")`,
      },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(blockedRes.ok, false);
    assert.match(blockedRes.output, /PermissionError: Write blocked outside OUTPUT_DIR/);
    assert.equal(fs.existsSync(path.join(ws, "escape.txt")), false);

    // 3. Non-zero exit returns BOTH stdout and stderr (preserving traceback tail) + exit code
    const failRes = await executeCandidateTool({
      toolName: "run_python",
      args: {
        code: `import sys
print("PARTIAL_STDOUT_LINE", flush=True)
print("STDERR_BEFORE_FAIL", file=sys.stderr, flush=True)
raise ValueError("BOOM_VALUE_ERROR")`,
      },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(failRes.ok, false);
    assert.match(failRes.output, /exit.*code 1/i);
    assert.match(failRes.output, /STDOUT:\nPARTIAL_STDOUT_LINE/);
    assert.match(failRes.output, /STDERR:/);
    assert.match(failRes.output, /STDERR_BEFORE_FAIL/);
    assert.match(failRes.output, /ValueError: BOOM_VALUE_ERROR/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("compactMiddle preserves strings <= maxChars and keeps tail-weighted ~40% head + ~60% tail with stats", () => {
  const short = "HEAD_DIAGNOSTIC\nFINAL_TOTAL=42\n";
  assert.equal(compactMiddle(short, short.length), short);
  assert.equal(compactMiddle(short, 10_000), short);
  const shortStats = compactMiddleWithStats(short, 10_000);
  assert.equal(shortStats.compacted, false);
  assert.equal(shortStats.omittedChars, 0);
  assert.equal(shortStats.rawChars, short.length);

  const head = "EARLY_DIAGNOSTIC_HEADER\n";
  const tail = "\nFINAL_SUMMARY_TOTAL=987654.32\n";
  const middle = "M".repeat(20_000);
  const full = head + middle + tail;

  const stats = compactMiddleWithStats(full, 10_000);
  const compacted = stats.text;
  assert.equal(stats.compacted, true);
  assert.equal(stats.rawChars, full.length);
  assert.ok(compacted.length <= 10_000, `Expected <= 10000, got ${compacted.length}`);
  assert.ok(compacted.startsWith(head), "Expected head to be preserved");
  assert.ok(compacted.endsWith(tail), "Expected tail to be preserved");
  assert.match(compacted, /\.\.\.\[omitted \d+ chars — print compact summary tables only\]\.\.\./);

  // Verify tail-weighted ~40/60 split ratio around the marker
  const markerMatch = compacted.match(/\n\.\.\.\[omitted (\d+) chars — print compact summary tables only\]\.\.\.\n/);
  assert.ok(markerMatch);
  const markerIdx = markerMatch.index!;
  const headPartLen = markerIdx;
  const tailPartLen = compacted.length - (markerIdx + markerMatch[0].length);
  const ratio = headPartLen / (headPartLen + tailPartLen);
  assert.ok(ratio > 0.36 && ratio < 0.44, `Expected ~0.40 head ratio, got ${ratio}`);
  assert.equal(Number(markerMatch[1]), full.length - headPartLen - tailPartLen);
  assert.equal(stats.omittedChars, Number(markerMatch[1]));
});

test("run_python description documents Python 3.9/Z-suffix/read_file rules and >10k stdout compacts with telemetry", async () => {
  assert.equal(RUN_PYTHON_STDOUT_CAP, 10_000);
  assert.equal(RUN_PYTHON_FAIL_STDOUT_CAP, 5_000);
  const pyDef = CANDIDATE_TOOL_DEFINITIONS.find((t) => t.name === "run_python");
  assert.ok(pyDef);
  assert.match(pyDef.description, /Use read_file \(not run_python\) to inspect source code/i);
  assert.match(pyDef.description, /Python 3\.9 stdlib/i);
  assert.match(pyDef.description, /NO pandas, numpy, or python-dateutil/i);
  assert.match(pyDef.description, /replace 'Z' with '\+00:00' before datetime\.fromisoformat/i);
  assert.match(
    pyDef.description,
    /Keep scripts concise \(<=50 lines\) and print compact summary tables\/key metrics only \(avoid dumping raw rows; stdout >10k chars is middle-truncated\)\./
  );

  const ws = mkTmp("arena-compact-ws-");
  const out = mkTmp("arena-compact-out-");
  try {
    // Small output untouched, compacted undefined/false
    const smallRes = await executeCandidateTool({
      toolName: "run_python",
      args: { code: 'print("SMALL_OK_42")' },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(smallRes.ok, true);
    assert.equal(smallRes.output, "STDOUT:\nSMALL_OK_42\n");
    assert.equal(smallRes.compacted, undefined);

    // 7,500 char stdout (previously dropped by 6k cap!) now survives uncompacted
    const medRes = await executeCandidateTool({
      toolName: "run_python",
      args: {
        code: `print("HEAD_DIAG")
print("A" * 3500)
print("MIDDLE_USD_ROLLUP=176045.72")
print("B" * 3500)
print("TAIL_SEGMENTS_OK")`,
      },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(medRes.ok, true);
    assert.equal(medRes.compacted, undefined);
    assert.match(medRes.output, /MIDDLE_USD_ROLLUP=176045\.72/);

    // >10,000 char stdout compacted via compactMiddleWithStats, preserving head + tail + telemetry
    const longRes = await executeCandidateTool({
      toolName: "run_python",
      args: {
        code: `print("EARLY_AUDIT: rows=12000")
for i in range(450):
    print(f"ROW_{i:04d}=" + ("X" * 35))
print("FINAL_GRAND_TOTAL=123456.78")`,
      },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(longRes.ok, true);
    assert.equal(longRes.compacted, true);
    assert.ok((longRes.rawOutputChars ?? 0) > 10_000);
    assert.ok((longRes.omittedChars ?? 0) > 0);
    assert.ok(longRes.output.length <= "STDOUT:\n".length + 10_000);
    assert.match(longRes.output, /EARLY_AUDIT: rows=12000/);
    assert.match(longRes.output, /\[omitted \d+ chars — print compact summary tables only\]/);
    assert.match(longRes.output, /FINAL_GRAND_TOTAL=123456\.78/);

    // Failure >5,000 char stdout compacted to <=5,000 with telemetry and stderr kept up to 4,000
    const failLongRes = await executeCandidateTool({
      toolName: "run_python",
      args: {
        code: `import sys
print("FAIL_HEAD_DIAGNOSTIC")
print("Y" * 9000)
print("FAIL_TAIL_TOTAL=999")
print("TRACE_STDERR_LINE", file=sys.stderr)
raise RuntimeError("FAIL_BOOM")`,
      },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(failLongRes.ok, false);
    assert.equal(failLongRes.compacted, true);
    assert.ok((failLongRes.rawOutputChars ?? 0) > 5_000);
    const stdoutSection = failLongRes.output.split("\n\nSTDERR:")[0].split("STDOUT:\n")[1] ?? "";
    assert.ok(stdoutSection.length <= 5_000, `Expected failure stdout <= 5000, got ${stdoutSection.length}`);
    assert.match(failLongRes.output, /FAIL_HEAD_DIAGNOSTIC/);
    assert.match(failLongRes.output, /\[omitted \d+ chars — print compact summary tables only\]/);
    assert.match(failLongRes.output, /FAIL_TAIL_TOTAL=999/);
    assert.match(failLongRes.output, /RuntimeError: FAIL_BOOM/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("inspect_workspace previews schema keys and diverse samples for large .jsonl and >6k .json files", async () => {
  const out = mkTmp("arena-inspect-json-out-");
  const ws = mkTmp("arena-inspect-json-ws-");
  try {
    // 1. Real incident-triage fixture (.jsonl 165KB)
    const incidentWs = path.resolve(process.cwd(), "fixtures/tech-incident-triage");
    const incRes = await executeCandidateTool({
      toolName: "inspect_workspace",
      args: {},
      workspacePath: incidentWs,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(incRes.ok, true);
    assert.match(incRes.output, /=== JSONL: app_logs\.jsonl/);
    assert.match(incRes.output, /Total lines: 542/);
    assert.match(incRes.output, /Observed keys \(\d+\):.*order_id/);
    assert.match(incRes.output, /amount_usd/);
    assert.match(incRes.output, /checkout_failed/);

    // 2. Real tech-data-pipeline fixture (data/refunds.json 10.3KB)
    const etlWs = path.resolve(process.cwd(), "fixtures/tech-data-pipeline");
    const etlRes = await executeCandidateTool({
      toolName: "inspect_workspace",
      args: {},
      workspacePath: etlWs,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(etlRes.ok, true);
    assert.match(etlRes.output, /=== JSON: data\/refunds\.json/);
    assert.match(etlRes.output, /Shape: JSON array of 46 item\(s\)/);
    assert.match(etlRes.output, /Observed item keys \(\d+\):.*refund_amount_minor/);
    assert.match(etlRes.output, /RF-801/);

    // 3. Large top-level JSON object with nested array of objects
    const bigObj = {
      meta: { version: 2, currency: "USD" },
      records: Array.from({ length: 120 }, (_, i) => ({
        rec_id: `R-${i}`,
        total_cents: 1000 + i,
        region: "NA",
      })),
    };
    fs.writeFileSync(path.join(ws, "nested.json"), JSON.stringify(bigObj, null, 2), "utf8");
    const nestedRes = await executeCandidateTool({
      toolName: "inspect_workspace",
      args: {},
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(nestedRes.ok, true);
    assert.match(nestedRes.output, /=== JSON: nested\.json/);
    assert.match(nestedRes.output, /Shape: JSON object with 2 top-level key\(s\)/);
    assert.match(nestedRes.output, /records: array\[120\] of objects \(keys: rec_id, total_cents, region\)/);
    assert.match(nestedRes.output, /R-0/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("#1 assertWithinRoot blocks symlink escapes, dangling symlinks, and non-existent paths under symlinks", () => {
  const base = mkTmp("arena-root-check-");
  const root = path.join(base, "root");
  const outside = path.join(base, "outside");
  try {
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(root, "inside.txt"), "ok", "utf8");
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret", "utf8");

    // Symlink inside root -> outside dir
    fs.symlinkSync(outside, path.join(root, "escape_dir"));
    // Dangling symlink inside root -> non-existent outside path
    fs.symlinkSync(path.join(outside, "does_not_exist"), path.join(root, "dangling"));
    // Bounce-back symlink: outside/back -> root
    fs.symlinkSync(root, path.join(outside, "back"));
    // Legitimate in-root directory
    fs.mkdirSync(path.join(root, "sub"), { recursive: true });

    // Allowed: existing and non-existent nested paths inside root
    const resolvedInside = assertWithinRoot(root, "inside.txt");
    assert.equal(resolvedInside, path.join(fs.realpathSync(root), "inside.txt"));
    const resolvedNew = assertWithinRoot(root, "sub/newdir/newfile.txt");
    assert.equal(resolvedNew, path.join(fs.realpathSync(root), "sub/newdir/newfile.txt"));

    // Blocked: ../ traversal (existing and non-existent)
    assert.throws(() => assertWithinRoot(root, "../outside/secret.txt"), /escapes allowed directory/);
    assert.throws(() => assertWithinRoot(root, "../outside/nonexistent.txt"), /escapes allowed directory/);

    // Blocked: existing and non-existent paths under escaping symlink
    assert.throws(() => assertWithinRoot(root, "escape_dir/secret.txt"), /escapes allowed directory/);
    assert.throws(() => assertWithinRoot(root, "escape_dir/new_sub/new.txt"), /escapes allowed directory/);

    // Blocked: dangling symlink and non-existent path under dangling symlink
    assert.throws(() => assertWithinRoot(root, "dangling"), /escapes allowed directory/);
    assert.throws(() => assertWithinRoot(root, "dangling/child.txt"), /escapes allowed directory/);

    // Blocked: bounce-back symlink traversing outside root
    assert.throws(() => assertWithinRoot(root, "escape_dir/back/inside.txt"), /escapes allowed directory/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("#1 write_artifact rejects symlink escapes and symlinks while allowing nested files", async () => {
  const base = mkTmp("arena-write-art-");
  const out = path.join(base, "out");
  const outside = path.join(base, "outside");
  try {
    fs.mkdirSync(out, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const outsideTarget = path.join(outside, "pwned.txt");
    fs.writeFileSync(outsideTarget, "original", "utf8");
    fs.writeFileSync(path.join(out, "real.txt"), "real", "utf8");

    fs.symlinkSync(outsideTarget, path.join(out, "sym_outside.txt"));
    fs.symlinkSync(outside, path.join(out, "sym_dir"));
    fs.symlinkSync(path.join(outside, "dangling_new.txt"), path.join(out, "sym_dangling.txt"));
    fs.symlinkSync(path.join(out, "real.txt"), path.join(out, "sym_inside.txt"));

    for (const bad of ["sym_outside.txt", "sym_dir/new.txt", "sym_dangling.txt", "sym_inside.txt", "."]) {
      const res = await executeCandidateTool({
        toolName: "write_artifact",
        args: { filename: bad, content: "mutated" },
        workspacePath: null,
        outputDir: out,
        pythonTimeoutMs: 5_000,
      });
      assert.equal(res.ok, false, `Expected write_artifact("${bad}") to fail, got: ${res.output}`);
    }
    assert.equal(fs.readFileSync(outsideTarget, "utf8"), "original");
    assert.equal(fs.existsSync(path.join(outside, "new.txt")), false);
    assert.equal(fs.existsSync(path.join(outside, "dangling_new.txt")), false);
    assert.equal(fs.readFileSync(path.join(out, "real.txt"), "utf8"), "real");

    const okRes = await executeCandidateTool({
      toolName: "write_artifact",
      args: { filename: "nested/report.txt", content: "hello artifact" },
      workspacePath: null,
      outputDir: out,
      pythonTimeoutMs: 5_000,
    });
    assert.equal(okRes.ok, true, okRes.output);
    assert.equal(fs.readFileSync(path.join(out, "nested/report.txt"), "utf8"), "hello artifact");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("#1 run_python sandbox blocks pathlib/io/os/symlink/subprocess/sqlite writes outside OUTPUT_DIR while allowing normal analysis", async () => {
  const base = mkTmp("arena-sandbox-");
  const ws = path.join(base, "ws space");
  const out = path.join(base, "out space");
  try {
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(ws, "data.csv"), "k,v\na,1\nb,2\n", "utf8");
    // Create a read-only sqlite db inside workspace to verify mode=ro works
    execFileSync("python3", [
      "-c",
      `import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute("CREATE TABLE items(name TEXT, qty INT)")
c.execute("INSERT INTO items VALUES ('widget', 7)")
c.commit()
c.close()`,
      path.join(ws, "readonly.db"),
    ]);

    // 1. Normal analysis: stdlib + openpyxl/pypdf/docx + tempfile + workspace reads + OUTPUT_DIR writes + sqlite :memory: & mode=ro
    const okRes = await executeCandidateTool({
      toolName: "run_python",
      args: {
        code: `import csv, json, os, pathlib, sqlite3, tempfile
import openpyxl, pypdf, docx

ws = pathlib.Path(os.environ["WORKSPACE_DIR"])
out = pathlib.Path(os.environ["OUTPUT_DIR"])

with open(ws / "data.csv", "r") as f:
    rows = list(csv.DictReader(f))

with open(os.devnull, "w") as dn:
    dn.write("discard")

with tempfile.TemporaryDirectory() as td:
    tp = pathlib.Path(td) / "tmp.json"
    tp.write_text(json.dumps(rows))
    loaded = json.loads(tp.read_text())

mem = sqlite3.connect(":memory:")
mem.execute("CREATE TABLE t(x INT)")
mem.execute("INSERT INTO t VALUES (42)")
mem_val = mem.execute("SELECT x FROM t").fetchone()[0]
mem.close()

ro = sqlite3.connect(f"file:{ws / 'readonly.db'}?mode=ro", uri=True)
ro_val = ro.execute("SELECT qty FROM items").fetchone()[0]
ro.close()

out_db = sqlite3.connect(out / "work.db")
out_db.execute("CREATE TABLE w(x INT)")
out_db.execute("INSERT INTO w VALUES (99)")
out_db.commit()
out_db.close()

(out / "summary.txt").write_text(f"rows={len(loaded)},mem={mem_val},ro={ro_val}")
print(f"SANDBOX_OK rows={len(loaded)} mem={mem_val} ro={ro_val}")`,
      },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 15_000,
    });
    assert.equal(okRes.ok, true, okRes.output);
    assert.match(okRes.output, /SANDBOX_OK rows=2 mem=42 ro=7/);
    assert.equal(fs.readFileSync(path.join(out, "summary.txt"), "utf8"), "rows=2,mem=42,ro=7");

    // 2. Escape attempts must ALL be blocked without mutating workspace
    const escapes: Array<{ name: string; code: string; checkMissing?: string }> = [
      {
        name: "pathlib.Path.write_text",
        code: `import os, pathlib
pathlib.Path(os.environ["WORKSPACE_DIR"], "p1.txt").write_text("bad")`,
        checkMissing: "p1.txt",
      },
      {
        name: "io.open",
        code: `import io, os
with io.open(os.path.join(os.environ["WORKSPACE_DIR"], "p2.txt"), "w") as f:
    f.write("bad")`,
        checkMissing: "p2.txt",
      },
      {
        name: "os.open",
        code: `import os
fd = os.open(os.path.join(os.environ["WORKSPACE_DIR"], "p3.txt"), os.O_CREAT | os.O_WRONLY)
os.write(fd, b"bad")
os.close(fd)`,
        checkMissing: "p3.txt",
      },
      {
        name: "os.symlink into workspace",
        code: `import os
os.symlink(os.path.join(os.environ["OUTPUT_DIR"], "summary.txt"), os.path.join(os.environ["WORKSPACE_DIR"], "p4.sym"))`,
        checkMissing: "p4.sym",
      },
      {
        name: "os.symlink escaping OUTPUT_DIR",
        code: `import os
os.symlink(os.path.join(os.environ["WORKSPACE_DIR"], "data.csv"), os.path.join(os.environ["OUTPUT_DIR"], "escape.sym"))`,
      },
      {
        name: "subprocess.run touch",
        code: `import os, subprocess
subprocess.run(["touch", os.path.join(os.environ["WORKSPACE_DIR"], "p5.txt")], check=True)`,
        checkMissing: "p5.txt",
      },
      {
        name: "os.system",
        code: `import os
os.system("touch " + repr(os.path.join(os.environ["WORKSPACE_DIR"], "p6.txt")))`,
        checkMissing: "p6.txt",
      },
      {
        name: "os.unlink workspace file",
        code: `import os
os.unlink(os.path.join(os.environ["WORKSPACE_DIR"], "data.csv"))`,
      },
      {
        name: "sqlite3.connect rw outside OUTPUT_DIR",
        code: `import os, sqlite3
c = sqlite3.connect(os.path.join(os.environ["WORKSPACE_DIR"], "p7.db"))
c.execute("CREATE TABLE x(a INT)")`,
        checkMissing: "p7.db",
      },
    ];

    for (const esc of escapes) {
      const res = await executeCandidateTool({
        toolName: "run_python",
        args: { code: esc.code },
        workspacePath: ws,
        outputDir: out,
        pythonTimeoutMs: 10_000,
      });
      assert.equal(res.ok, false, `Expected escape "${esc.name}" to fail, got ok=true: ${res.output}`);
      if (esc.checkMissing) {
        assert.equal(fs.existsSync(path.join(ws, esc.checkMissing)), false, `${esc.name} mutated workspace!`);
      }
    }
    assert.equal(fs.existsSync(path.join(ws, "data.csv")), true, "data.csv must remain intact");
    assert.equal(fs.existsSync(path.join(out, "escape.sym")), false, "escape symlink must not be created");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("#2 CSV read_file honors max_lines with start_line/end_line and enforces MAX_PACKED_FILE_CHARS cap", async () => {
  const ws = mkTmp("arena-csv-lines-ws-");
  const out = mkTmp("arena-csv-lines-out-");
  try {
    const rows = ["id,val", ...Array.from({ length: 50 }, (_, i) => `${i + 1},row_${i + 1}`)];
    fs.writeFileSync(path.join(ws, "nums.csv"), rows.join("\n") + "\n", "utf8");

    const res = await executeCandidateTool({
      toolName: "read_file",
      args: { path: "nums.csv", start_line: 3, max_lines: 4 },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 5_000,
    });
    assert.equal(res.ok, true, res.output);
    const outLines = res.output.split("\n");
    assert.equal(outLines.length, 4);
    assert.equal(outLines[0], "3: 2,row_2");
    assert.equal(outLines[3], "6: 5,row_5");

    // Wide CSV lines exceeding MAX_PACKED_FILE_CHARS (32,000) get truncated explicitly
    const wideRows = ["col", ...Array.from({ length: 20 }, (_, i) => `R${i}_` + "W".repeat(3_000))];
    fs.writeFileSync(path.join(ws, "wide.csv"), wideRows.join("\n") + "\n", "utf8");
    const wideRes = await executeCandidateTool({
      toolName: "read_file",
      args: { path: "wide.csv", start_line: 1, end_line: 20 },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 5_000,
    });
    assert.equal(wideRes.ok, true, wideRes.output);
    assert.match(wideRes.output, /\.\.\. \[truncated at 32000 chars\]$/);
    assert.ok(wideRes.output.length <= 32_000 + 60);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("#8 listDirectoryTree on symlinked root returns clean relative paths that round-trip to read_file", async () => {
  const base = mkTmp("arena-symlink-root-");
  const realWs = path.join(base, "real_ws");
  const linkWs = path.join(base, "link_ws");
  const out = path.join(base, "out");
  try {
    fs.mkdirSync(path.join(realWs, "sub"), { recursive: true });
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(realWs, "sub", "note.txt"), "ROUNDTRIP_CONTENT", "utf8");
    fs.symlinkSync(realWs, linkWs);

    const tree = listDirectoryTree(linkWs);
    assert.ok(tree.some((entry) => entry === "sub/"), `Unexpected tree: ${JSON.stringify(tree)}`);
    const noteEntry = tree.find((entry) => entry.startsWith("sub/note.txt "));
    assert.ok(noteEntry, `Expected clean relative path sub/note.txt, got: ${JSON.stringify(tree)}`);
    assert.ok(!tree.some((entry) => entry.includes("..")), `Relative paths must not contain '..': ${JSON.stringify(tree)}`);

    const relPath = noteEntry.replace(/ \(\d+ B\)$/, "");
    const readRes = await executeCandidateTool({
      toolName: "read_file",
      args: { path: relPath },
      workspacePath: linkWs,
      outputDir: out,
      pythonTimeoutMs: 5_000,
    });
    assert.equal(readRes.ok, true, readRes.output);
    assert.equal(readRes.output, "ROUNDTRIP_CONTENT");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("#10 extractReadableFile sets truncated=true on structural truncation (CSV >200 lines, XLSX >10 sheets, DOCX >50-row table)", async () => {
  const dir = mkTmp("arena-trunc-");
  try {
    // 1. CSV >200 lines (short enough to be well under 32k chars)
    const csvLines = ["id,v", ...Array.from({ length: 220 }, (_, i) => `${i},x`)];
    const bigCsv = path.join(dir, "big.csv");
    fs.writeFileSync(bigCsv, csvLines.join("\n"), "utf8");
    const bigCsvRes = await extractReadableFile(bigCsv);
    assert.equal(bigCsvRes.kind, "csv");
    assert.equal(bigCsvRes.truncated, true);
    assert.match(bigCsvRes.text, /\.\.\. \(21 more lines\)/);
    assert.doesNotMatch(bigCsvRes.text, /\[truncated at 32000 chars\]/);

    // Small CSV is not truncated
    const smallCsv = path.join(dir, "small.csv");
    fs.writeFileSync(smallCsv, "id,v\n1,a\n2,b\n", "utf8");
    const smallCsvRes = await extractReadableFile(smallCsv);
    assert.equal(smallCsvRes.truncated, false);

    // 2. XLSX with >10 sheets (if openpyxl is installed)
    const xlsxPath = path.join(dir, "many_sheets.xlsx");
    let hasOpenpyxl = false;
    try {
      execFileSync("python3", [
        "-c",
        `import openpyxl, sys
wb = openpyxl.Workbook()
wb.active.title = "S1"
wb.active.append(["a", 1])
for i in range(2, 13):
    ws = wb.create_sheet(f"S{i}")
    ws.append(["a", i])
wb.save(sys.argv[1])`,
        xlsxPath,
      ]);
      hasOpenpyxl = true;
    } catch {
      hasOpenpyxl = false;
    }
    if (hasOpenpyxl) {
      const xlsxRes = await extractReadableFile(xlsxPath);
      assert.equal(xlsxRes.kind, "xlsx");
      assert.equal(xlsxRes.truncated, true);
      assert.match(xlsxRes.text, /\.\.\. \[truncated: showing 10 of 12 sheets\]/);
    }

    // 3. DOCX with >50-row table (if python-docx is installed)
    const docxPath = path.join(dir, "big_table.docx");
    let hasDocx = false;
    try {
      execFileSync("python3", [
        "-c",
        `import docx, sys
doc = docx.Document()
t = doc.add_table(rows=55, cols=2)
for i in range(55):
    t.cell(i, 0).text = f"r{i}"
    t.cell(i, 1).text = str(i)
doc.save(sys.argv[1])`,
        docxPath,
      ]);
      hasDocx = true;
    } catch {
      hasDocx = false;
    }
    if (hasDocx) {
      const docxRes = await extractReadableFile(docxPath);
      assert.equal(docxRes.kind, "docx");
      assert.equal(docxRes.truncated, true);
      assert.match(docxRes.text, /\.\.\. \[truncated table: showing 50 of 55 rows\]/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("#15 packGroundingFiles rejects relative traversal outside workspace while allowing explicit absolute paths", async () => {
  const base = mkTmp("arena-pack-confine-");
  const ws = path.join(base, "ws");
  const outside = path.join(base, "outside");
  try {
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(ws, "ok.txt"), "INSIDE_OK", "utf8");
    const secretPath = path.join(outside, "secret.txt");
    fs.writeFileSync(secretPath, "OUTSIDE_SECRET", "utf8");
    fs.symlinkSync(secretPath, path.join(ws, "escape_link.txt"));

    // Relative traversal rejected
    await assert.rejects(
      () => packGroundingFiles(ws, ["../outside/secret.txt"]),
      /escapes allowed directory/
    );
    // Symlink escape rejected
    await assert.rejects(
      () => packGroundingFiles(ws, ["escape_link.txt"]),
      /escapes allowed directory/
    );
    // Normal workspace-relative + explicit absolute paths allowed
    const packed = await packGroundingFiles(ws, ["ok.txt", secretPath]);
    assert.equal(packed.files.length, 2);
    assert.equal(packed.files[0].relativePath, "ok.txt");
    assert.match(packed.packedText, /INSIDE_OK/);
    assert.match(packed.packedText, /OUTSIDE_SECRET/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("#16 extractReadableFile preserves interleaved paragraph and table order in DOCX files", async () => {
  const dir = mkTmp("arena-docx-order-");
  try {
    const docxPath = path.join(dir, "ordered.docx");
    let hasDocx = false;
    try {
      execFileSync("python3", [
        "-c",
        `import docx, sys
doc = docx.Document()
doc.add_paragraph("SECTION_ONE_BEFORE_TABLE")
t = doc.add_table(rows=2, cols=2)
t.cell(0, 0).text = "VENTURE"
t.cell(0, 1).text = "AMOUNT"
t.cell(1, 0).text = "MGA"
t.cell(1, 1).text = "$256k"
doc.add_paragraph("SECTION_TWO_RISKS_AFTER_TABLE")
doc.save(sys.argv[1])`,
        docxPath,
      ]);
      hasDocx = true;
    } catch {
      hasDocx = false;
    }
    if (hasDocx) {
      const res = await extractReadableFile(docxPath);
      assert.equal(res.kind, "docx");
      const i1 = res.text.indexOf("SECTION_ONE_BEFORE_TABLE");
      const iTbl = res.text.indexOf("VENTURE | AMOUNT");
      const i2 = res.text.indexOf("SECTION_TWO_RISKS_AFTER_TABLE");
      assert.ok(i1 >= 0 && iTbl > i1 && i2 > iTbl, `expected paragraph -> table -> paragraph order, got:\n${res.text}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
