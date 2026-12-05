import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CandidateArtifact, GroundingFileInfo } from "../shared/types.js";
import { EXA_TOOL_DEFINITIONS, executeExaTool, type ExaSeatSession } from "./exa.js";
import {
  SandboxUnavailableError,
  execSandboxed,
  findOnPath,
  getPythonRuntime,
  getSandboxSupportDir,
  isProtectedPath,
  makeProtectedPathMatcher,
  platformBaseEnv,
  redactSecrets,
} from "./sandbox.js";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  "__pycache__",
  ".venv",
  "venv",
  ".DS_Store",
]);

const MAX_PACKED_FILE_CHARS = 32_000;
const MAX_TOTAL_PACKED_CHARS = 120_000;

function detectKind(filePath: string): GroundingFileInfo["kind"] {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".csv" || ext === ".tsv") return "csv";
  if (ext === ".pdf") return "pdf";
  if (ext === ".docx" || ext === ".doc" || ext === ".rtf") return "docx";
  if (ext === ".xlsx" || ext === ".xls") return "xlsx";
  if (ext === ".json" || ext === ".jsonl") return "json";
  if (
    [
      ".md", ".txt", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".rs", ".go",
      ".java", ".swift", ".c", ".cpp", ".h", ".css", ".html", ".sql", ".yaml",
      ".yml", ".toml", ".sh", ".xml", ".env.example",
    ].includes(ext)
  ) {
    return "text";
  }
  return "other";
}

function isPathWithin(rootDir: string, candidatePath: string): boolean {
  const prefix = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
  return candidatePath === rootDir || candidatePath.startsWith(prefix);
}

export function assertWithinRoot(rootDir: string, targetPath: string): string {
  if (targetPath.includes("\0")) {
    throw new Error(`Invalid path containing null byte: ${targetPath}`);
  }
  const rawRoot = path.resolve(rootDir);
  const resolvedRoot = fs.realpathSync(rawRoot);
  const candidate = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(resolvedRoot, targetPath);

  // Walk up to the nearest existing ancestor via lstatSync so dangling symlinks are caught.
  const missingSegments: string[] = [];
  let current = candidate;

  while (true) {
    try {
      fs.lstatSync(current);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        const parent = path.dirname(current);
        if (parent === current) {
          throw new Error(`Path escapes allowed directory: ${targetPath}`);
        }
        missingSegments.unshift(path.basename(current));
        current = parent;
        continue;
      }
      throw new Error(`Path escapes allowed directory: ${targetPath}`);
    }
  }

  let resolvedAncestor: string;
  try {
    resolvedAncestor = fs.realpathSync(current);
  } catch {
    throw new Error(`Path escapes allowed directory (unresolvable symlink): ${targetPath}`);
  }

  if (!isPathWithin(resolvedRoot, resolvedAncestor)) {
    throw new Error(`Path escapes allowed directory: ${targetPath}`);
  }

  // Ensure no existing intermediate component is a symlink pointing outside resolvedRoot.
  const checkBase = isPathWithin(resolvedRoot, current)
    ? resolvedRoot
    : isPathWithin(rawRoot, current)
    ? rawRoot
    : null;
  if (checkBase && current !== checkBase) {
    const relFromBase = path.relative(checkBase, current);
    const parts = relFromBase.split(path.sep).filter(Boolean);
    let prefixPath = checkBase;
    for (const part of parts) {
      prefixPath = path.join(prefixPath, part);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(prefixPath);
      } catch {
        throw new Error(`Path escapes allowed directory: ${targetPath}`);
      }
      if (st.isSymbolicLink()) {
        let linkReal: string;
        try {
          linkReal = fs.realpathSync(prefixPath);
        } catch {
          throw new Error(`Path escapes allowed directory (unresolvable symlink): ${targetPath}`);
        }
        if (!isPathWithin(resolvedRoot, linkReal)) {
          throw new Error(`Path escapes allowed directory: ${targetPath}`);
        }
      }
    }
  }

  const finalPath =
    missingSegments.length > 0 ? path.resolve(resolvedAncestor, ...missingSegments) : resolvedAncestor;

  if (!isPathWithin(resolvedRoot, finalPath)) {
    throw new Error(`Path escapes allowed directory: ${targetPath}`);
  }
  return finalPath;
}

/** Largest file the server will read fully into memory on its own (event-loop) thread. */
const MAX_SYNC_READ_BYTES = 16 * 1024 * 1024;

/**
 * Throws unless the path is a regular file. Named pipes, sockets and devices
 * would block a synchronous read forever and freeze the whole server.
 */
export function assertRegularFile(absolutePath: string): fs.Stats {
  const st = fs.statSync(absolutePath);
  if (!st.isFile()) {
    throw new Error(`Not a regular file: ${path.basename(absolutePath)}`);
  }
  return st;
}

/**
 * Reads at most MAX_SYNC_READ_BYTES of a regular file as UTF-8 so one huge
 * file cannot stall the server or exhaust its memory.
 */
function readTextBounded(absolutePath: string): { text: string; bytes: number; clippedBytes: number } {
  const st = assertRegularFile(absolutePath);
  if (st.size <= MAX_SYNC_READ_BYTES) {
    return { text: fs.readFileSync(absolutePath, "utf8"), bytes: st.size, clippedBytes: 0 };
  }
  const fd = fs.openSync(absolutePath, "r");
  try {
    const buf = Buffer.alloc(MAX_SYNC_READ_BYTES);
    const read = fs.readSync(fd, buf, 0, MAX_SYNC_READ_BYTES, 0);
    return {
      text: buf.subarray(0, read).toString("utf8"),
      bytes: st.size,
      clippedBytes: st.size - read,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Writes a file the server owns into a directory a candidate can write to.
 * Whatever is already at that name (symlink, hard link, named pipe, directory)
 * is removed first and the file is created with O_EXCL | O_NOFOLLOW, so the
 * write can never be redirected to another file or block on a pipe.
 */
export function writeFileExclusive(targetPath: string, content: string): void {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isDirectory()) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    } else {
      fs.unlinkSync(targetPath);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const flags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(targetPath, flags, 0o644);
  try {
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

const EXTRACTOR_TIMEOUT_MS = 15_000;
const EXTRACTOR_MAX_BUFFER = 4 * 1024 * 1024;

function extractorEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin:/opt/homebrew/bin",
    HOME: os.homedir(),
    PYTHONDONTWRITEBYTECODE: "1",
    ...(process.env.PYTHONPATH ? { PYTHONPATH: process.env.PYTHONPATH } : {}),
    ...platformBaseEnv(),
  };
}

/**
 * Runs one of our fixed extractor snippets over an untrusted document. The
 * process gets a minimal environment (no API keys), an empty working directory
 * (so `python -c` cannot import a module planted next to the server) and, where
 * an OS sandbox exists, read access to that one file only and no network.
 */
async function runPythonExtractor(code: string, absolutePath: string): Promise<string> {
  const runtime = getPythonRuntime();
  const cwd = path.join(getSandboxSupportDir(), "empty");
  // The sandbox mounts and allows resolved paths only, so hand the process the resolved path.
  const realPath = fs.realpathSync(absolutePath);
  const { stdout } = await execSandboxed(runtime?.executable ?? "python3", ["-c", code, realPath], {
    spec: { readPaths: [cwd], readFiles: [realPath], writePaths: [] },
    cwd,
    env: extractorEnv(),
    timeoutMs: EXTRACTOR_TIMEOUT_MS,
    maxBuffer: EXTRACTOR_MAX_BUFFER,
    requireSandbox: false,
  });
  return stdout;
}

/** Same isolation for the native fallback converters (pdftotext, textutil). */
async function runExtractorBinary(name: string, args: string[], absolutePath: string): Promise<string> {
  const binary = findOnPath(name);
  if (!binary) throw new Error(`${name} is not installed`);
  const cwd = path.join(getSandboxSupportDir(), "empty");
  const { stdout } = await execSandboxed(binary, args, {
    spec: {
      readPaths: [cwd],
      readFiles: [absolutePath],
      writePaths: [],
      execFiles: [binary],
      allowMachLookup: true,
    },
    cwd,
    env: extractorEnv(),
    timeoutMs: EXTRACTOR_TIMEOUT_MS,
    maxBuffer: EXTRACTOR_MAX_BUFFER,
    requireSandbox: false,
  });
  return stdout;
}

/**
 * Extracts readable text/preview from plain text, CSV, JSON, PDF, DOCX, or XLSX.
 * Never mutates the source file.
 */
export async function extractReadableFile(
  absolutePath: string,
  maxChars = MAX_PACKED_FILE_CHARS
): Promise<{ text: string; truncated: boolean; kind: GroundingFileInfo["kind"] }> {
  const kind = detectKind(absolutePath);
  assertRegularFile(absolutePath);
  let rawText = "";
  let structurallyTruncated = false;

  if (kind === "pdf") {
    try {
      const stdout = await runPythonExtractor(
        `import sys, pypdf
reader = pypdf.PdfReader(sys.argv[1])
parts = []
for i, page in enumerate(reader.pages[:60], 1):
    parts.append(f"--- Page {i} ---\\n" + (page.extract_text() or ""))
if len(reader.pages) > 60:
    parts.append(f"... [truncated: showing 60 of {len(reader.pages)} pages]")
print("\\n".join(parts))`,
        absolutePath
      );
      rawText = stdout;
      if (/\.\.\. \[truncated: showing 60 of \d+ pages\]/.test(rawText)) {
        structurallyTruncated = true;
      }
    } catch {
      try {
        const stdout = await runExtractorBinary("pdftotext", [absolutePath, "-"], absolutePath);
        rawText = stdout;
      } catch (err) {
        rawText = `[Could not extract PDF text: ${String(err)}]`;
      }
    }
  } else if (kind === "docx") {
    try {
      const stdout = await runPythonExtractor(
        `import sys, docx
from docx.oxml.text.paragraph import CT_P
from docx.oxml.table import CT_Tbl
from docx.table import Table
from docx.text.paragraph import Paragraph
doc = docx.Document(sys.argv[1])
lines = []
for child in doc.element.body.iterchildren():
    if isinstance(child, CT_P):
        txt = Paragraph(child, doc).text.strip()
        if txt:
            lines.append(txt)
    elif isinstance(child, CT_Tbl):
        t = Table(child, doc)
        for row in t.rows[:50]:
            lines.append(" | ".join(c.text.strip().replace("\\n", " ") for c in row.cells))
        if len(t.rows) > 50:
            lines.append(f"... [truncated table: showing 50 of {len(t.rows)} rows]")
print("\\n".join(lines))`,
        absolutePath
      );
      rawText = stdout;
      if (/\.\.\. \[truncated table: showing 50 of \d+ rows\]/.test(rawText)) {
        structurallyTruncated = true;
      }
    } catch {
      try {
        const stdout = await runExtractorBinary(
          "textutil",
          ["-convert", "txt", "-stdout", absolutePath],
          absolutePath
        );
        rawText = stdout;
      } catch (err) {
        rawText = `[Could not extract document text: ${String(err)}]`;
      }
    }
  } else if (kind === "xlsx") {
    try {
      const stdout = await runPythonExtractor(
        `import sys, openpyxl
wb = openpyxl.load_workbook(sys.argv[1], read_only=True, data_only=True)
out = []
for name in wb.sheetnames[:10]:
    ws = wb[name]
    out.append(f"=== Sheet: {name} ===")
    for idx, row in enumerate(ws.iter_rows(values_only=True)):
        if idx >= 120:
            out.append("... (truncated rows)")
            break
        out.append(" | ".join("" if v is None else str(v) for v in row))
if len(wb.sheetnames) > 10:
    out.append(f"... [truncated: showing 10 of {len(wb.sheetnames)} sheets]")
print("\\n".join(out))`,
        absolutePath
      );
      rawText = stdout;
      if (
        /(?:^|\n)\.\.\. \(truncated rows\)(?:\n|$)/.test(rawText) ||
        /\.\.\. \[truncated: showing 10 of \d+ sheets\]/.test(rawText)
      ) {
        structurallyTruncated = true;
      }
    } catch (err) {
      rawText = `[Could not extract spreadsheet: ${String(err)}]`;
    }
  } else if (kind === "csv") {
    const bounded = readTextBounded(absolutePath);
    const lines = bounded.text.split(/\r?\n/);
    const totalRows = Math.max(0, lines.filter((l) => l.trim().length > 0).length - 1);
    const header = bounded.clippedBytes
      ? `CSV metadata: ${bounded.bytes} bytes (large file: only the first ${MAX_SYNC_READ_BYTES} bytes were scanned, at least ${totalRows} data rows)\n`
      : `CSV metadata: ~${totalRows} data rows, ${bounded.bytes} bytes\n`;
    rawText = header + lines.slice(0, 200).join("\n");
    if (lines.length > 200) {
      rawText += `\n... (${lines.length - 200} more lines)`;
      structurallyTruncated = true;
    }
  } else {
    const bounded = readTextBounded(absolutePath);
    // Reject obvious binary files
    if (bounded.text.slice(0, 4096).includes("\u0000")) {
      rawText = `[Binary file: ${bounded.bytes} bytes, extension ${path.extname(absolutePath) || "none"}]`;
    } else {
      rawText = bounded.text;
      if (bounded.clippedBytes) structurallyTruncated = true;
    }
  }

  const charTruncated = rawText.length > maxChars;
  const truncated = structurallyTruncated || charTruncated;
  const text = charTruncated ? rawText.slice(0, maxChars) + `\n... [truncated at ${maxChars} chars]` : rawText;
  return { text, truncated, kind };
}

export type SkippedGroundingReason = "protected" | "missing_or_not_file" | "size_budget";

export interface SkippedGroundingFile {
  path: string;
  reason: SkippedGroundingReason;
}

type GatedGroundingPath =
  | { ok: true; inputPath: string; absPath: string }
  | { ok: false; skipped: SkippedGroundingFile };

function gateGroundingPath(workspacePath: string | null, inputPath: string): GatedGroundingPath {
  const absPath =
    workspacePath && !path.isAbsolute(inputPath)
      ? assertWithinRoot(workspacePath, inputPath)
      : path.resolve(inputPath);
  if (isProtectedPath(absPath)) {
    return { ok: false, skipped: { path: inputPath, reason: "protected" } };
  }
  return { ok: true, inputPath, absPath };
}

export async function packGroundingFiles(
  workspacePath: string | null,
  filePaths: string[]
): Promise<{ files: GroundingFileInfo[]; packedText: string; skippedFiles: SkippedGroundingFile[] }> {
  const infos: GroundingFileInfo[] = [];
  const blocks: string[] = [];
  const skippedFiles: SkippedGroundingFile[] = [];
  let totalChars = 0;
  const resolvedWorkspace =
    workspacePath && fs.existsSync(workspacePath) ? fs.realpathSync(path.resolve(workspacePath)) : null;

  for (const fp of filePaths) {
    const entry = gateGroundingPath(workspacePath, fp);
    if (!entry.ok) {
      skippedFiles.push(entry.skipped);
      continue;
    }
    const abs = entry.absPath;
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      skippedFiles.push({ path: fp, reason: "missing_or_not_file" });
      continue;
    }
    if (totalChars >= MAX_TOTAL_PACKED_CHARS) {
      skippedFiles.push({ path: fp, reason: "size_budget" });
      continue;
    }
    const stat = fs.statSync(abs);
    const realAbs = fs.realpathSync(abs);
    if (isProtectedPath(realAbs)) {
      skippedFiles.push({ path: fp, reason: "protected" });
      continue;
    }
    const remaining = Math.max(2_000, MAX_TOTAL_PACKED_CHARS - totalChars);

    const extracted = await extractReadableFile(realAbs, Math.min(MAX_PACKED_FILE_CHARS, remaining));
    const rel = resolvedWorkspace
      ? path.relative(resolvedWorkspace, realAbs)
      : workspacePath
      ? path.relative(workspacePath, realAbs)
      : path.basename(realAbs);
    infos.push({
      relativePath: rel,
      absolutePath: realAbs,
      bytes: stat.size,
      kind: extracted.kind,
      truncated: extracted.truncated,
    });
    const block = `<file path="${rel}" kind="${extracted.kind}" bytes="${stat.size}">\n${extracted.text}\n</file>`;
    blocks.push(block);
    totalChars += block.length;
  }

  return { files: infos, packedText: blocks.join("\n\n"), skippedFiles };
}

export function listDirectoryTree(
  rootDir: string,
  subpath = "",
  maxDepth = 3,
  maxEntries = 200
): string[] {
  const resolvedRoot = fs.realpathSync(path.resolve(rootDir));
  const base = subpath ? assertWithinRoot(resolvedRoot, subpath) : resolvedRoot;
  const results: string[] = [];
  const isProtected = makeProtectedPathMatcher();
  if (isProtected(base)) return results;

  function walk(dir: string, depth: number) {
    if (results.length >= maxEntries || depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxEntries) break;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      // Keys and run state stay invisible even when the workspace contains them.
      if (isProtected(full)) continue;
      const rel = path.relative(resolvedRoot, full);
      if (entry.isDirectory()) {
        results.push(`${rel}/`);
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {
          continue;
        }
        results.push(`${rel} (${size} B)`);
      }
    }
  }

  walk(base, 0);
  return results;
}

export function searchDirectory(
  rootDir: string,
  query: string,
  maxMatches = 40
): Array<{ file: string; line: number; text: string }> {
  const matches: Array<{ file: string; line: number; text: string }> = [];
  const lowerQuery = query.toLowerCase();
  const root = fs.realpathSync(path.resolve(rootDir));
  const isProtected = makeProtectedPathMatcher();

  function walk(dir: string, depth: number) {
    if (matches.length >= maxMatches || depth > 5) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (matches.length >= maxMatches) break;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (isProtected(full)) continue;
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        const kind = detectKind(full);
        if (kind !== "text" && kind !== "csv" && kind !== "json") continue;
        let stat: fs.Stats;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        if (stat.size > 2 * 1024 * 1024) continue;
        try {
          const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(lowerQuery)) {
              matches.push({
                file: path.relative(root, full),
                line: i + 1,
                text: lines[i].slice(0, 220),
              });
              if (matches.length >= maxMatches) break;
            }
          }
        } catch {
          // skip unreadable
        }
      }
    }
  }

  walk(root, 0);
  return matches;
}

const MAX_INSPECT_RESPONSE_CHARS = 26_000;
const MAX_INSPECT_CONTENT_CHARS = 24_000;

interface WalkedWorkspaceFile {
  rel: string;
  abs: string;
  size: number;
  kind: GroundingFileInfo["kind"];
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function trimHead(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const suffix = `\n... [truncated at ${maxChars} chars]`;
  return text.slice(0, Math.max(0, maxChars - suffix.length)) + suffix;
}

function trimTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const prefix = `... [trimmed earlier output, showing last ${maxChars} chars]\n`;
  return prefix + text.slice(-Math.max(0, maxChars - prefix.length));
}

export const RUN_PYTHON_STDOUT_CAP = 10_000;
export const RUN_PYTHON_FAIL_STDOUT_CAP = 5_000;

/** Largest single file a run_python script may write (RLIMIT_FSIZE). */
export const RUN_PYTHON_MAX_FILE_BYTES = 256 * 1024 * 1024;

/**
 * Wrapper that launches the model's script via runpy.run_path(..., run_name="__main__")
 * so tracebacks show exact user line numbers and __name__ == "__main__" works.
 *
 * It sets hard resource limits and installs a guarded open() plus an audit hook
 * that turn writes outside OUTPUT_DIR and subprocess attempts into clear
 * PermissionErrors. The hook is a usability layer: Python code can disable it,
 * so the OS sandbox in sandbox.ts is the only security boundary.
 */
const PYTHON_WRAPPER = `import builtins, json, os, pathlib, runpy, sys, urllib.parse

_cfg = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}

def _limit(name, value):
    try:
        import resource
        res = getattr(resource, name)
        _soft, hard = resource.getrlimit(res)
        new = value if hard == resource.RLIM_INFINITY else min(value, hard)
        resource.setrlimit(res, (new, new))
    except Exception:
        pass

_limit("RLIMIT_CORE", 0)
if _cfg.get("cpuSeconds"):
    _limit("RLIMIT_CPU", int(_cfg["cpuSeconds"]))
if _cfg.get("maxFileBytes"):
    _limit("RLIMIT_FSIZE", int(_cfg["maxFileBytes"]))

_OUT = pathlib.Path(os.environ["OUTPUT_DIR"]).resolve()
_REAL_OPEN = builtins.open
_WRITE_FLAGS = (
    getattr(os, "O_WRONLY", 0)
    | getattr(os, "O_RDWR", 0)
    | getattr(os, "O_CREAT", 0)
    | getattr(os, "O_APPEND", 0)
    | getattr(os, "O_TRUNC", 0)
)
_DEVNULL = os.path.realpath(os.devnull)

def _to_path_str(val):
    raw = os.fspath(val)
    if isinstance(raw, bytes):
        raw = os.fsdecode(raw)
    return raw

def _is_within_out(path_val, base_dir=None):
    raw = _to_path_str(path_val)
    if raw == os.devnull or raw == "/dev/null" or os.path.realpath(raw) == _DEVNULL:
        return True
    p = pathlib.Path(raw)
    if base_dir is not None and not p.is_absolute():
        p = pathlib.Path(base_dir) / p
    resolved = p.resolve()
    return resolved == _OUT or _OUT in resolved.parents

def _check_out(path_val, action="Write", base_dir=None):
    if not _is_within_out(path_val, base_dir=base_dir):
        raw = _to_path_str(path_val)
        raise PermissionError(f"{action} blocked outside OUTPUT_DIR: {raw}")

def _guarded_open(file, *a, **kw):
    if isinstance(file, int):
        return _REAL_OPEN(file, *a, **kw)
    mode = a[0] if a else kw.get("mode", "r")
    if any(m in str(mode) for m in ("w", "a", "x", "+")):
        _check_out(file, "Write")
    return _REAL_OPEN(file, *a, **kw)

def _audit_hook(event, args):
    if event == "open":
        path_arg, mode, flags = args
        if isinstance(path_arg, int):
            return
        is_write = (
            (isinstance(mode, str) and any(m in mode for m in ("w", "a", "x", "+")))
            or (isinstance(flags, int) and bool(flags & _WRITE_FLAGS))
        )
        if is_write:
            _check_out(path_arg, "Write")
    elif event in ("os.remove", "os.unlink", "os.rmdir", "os.mkdir", "shutil.rmtree"):
        if args and not isinstance(args[0], int):
            _check_out(args[0], f"Write ({event})")
    elif event in ("os.chmod", "os.chown", "os.truncate"):
        if args and not isinstance(args[0], int):
            _check_out(args[0], f"Write ({event})")
    elif event in ("os.rename", "os.replace", "os.link"):
        if len(args) >= 2:
            _check_out(args[0], f"Write ({event} src)")
            _check_out(args[1], f"Write ({event} dst)")
    elif event == "os.symlink":
        if len(args) >= 2:
            src, dst = args[0], args[1]
            _check_out(dst, "Write (os.symlink dst)")
            dst_parent = pathlib.Path(_to_path_str(dst)).resolve().parent
            _check_out(src, "Write (os.symlink src)", base_dir=dst_parent)
    elif event in ("subprocess.Popen", "os.system", "os.posix_spawn", "os.fork", "os.exec"):
        raise PermissionError(f"Subprocess execution blocked: {event}")
    elif event == "sqlite3.connect":
        if args:
            db = _to_path_str(args[0])
            if db == ":memory:":
                return
            if db.startswith("file:"):
                parsed = urllib.parse.urlsplit(db)
                qs = urllib.parse.parse_qs(parsed.query)
                if qs.get("mode") == ["ro"]:
                    return
                if parsed.path in ("", ":memory:"):
                    return
                _check_out(parsed.path, "Write (sqlite3.connect)")
            else:
                _check_out(db, "Write (sqlite3.connect)")

builtins.open = _guarded_open
for _cand in _cfg.get("extraSitePaths", []):
    if os.path.isdir(_cand) and _cand not in sys.path:
        sys.path.append(_cand)
_script = sys.argv[1]
sys.argv = [_script]
sys.addaudithook(_audit_hook)
runpy.run_path(_script, run_name="__main__")
`;

export interface CompactMiddleResult {
  text: string;
  compacted: boolean;
  rawChars: number;
  omittedChars: number;
}

/**
 * Compacts long text by keeping ~40% of the head and ~60% of the tail with an
 * omission marker in the middle, preserving early diagnostics while weighting
 * the budget toward final summary/rollup tables and totals, strictly <= maxChars.
 */
export function compactMiddleWithStats(text: string, maxChars: number): CompactMiddleResult {
  if (maxChars <= 0) {
    return { text: "", compacted: text.length > 0, rawChars: text.length, omittedChars: text.length };
  }
  if (text.length <= maxChars) {
    return { text, compacted: false, rawChars: text.length, omittedChars: 0 };
  }

  const markerFor = (omitted: number) =>
    `\n...[omitted ${omitted} chars — print compact summary tables only]...\n`;

  const worstCaseMarkerLen = markerFor(text.length).length;
  if (maxChars <= worstCaseMarkerLen) {
    return {
      text: text.slice(0, maxChars),
      compacted: true,
      rawChars: text.length,
      omittedChars: text.length - maxChars,
    };
  }

  let budget = maxChars - worstCaseMarkerLen;
  let headLen = Math.floor(budget * 0.4);
  let tailLen = budget - headLen;
  let omitted = text.length - headLen - tailLen;
  let marker = markerFor(omitted);

  // Reclaim any 1-char difference if `omitted` has fewer digits than `text.length`.
  const refinedBudget = maxChars - marker.length;
  if (refinedBudget > budget) {
    const refinedHead = Math.floor(refinedBudget * 0.4);
    const refinedTail = refinedBudget - refinedHead;
    const refinedOmitted = text.length - refinedHead - refinedTail;
    const refinedMarker = markerFor(refinedOmitted);
    if (refinedHead + refinedMarker.length + refinedTail <= maxChars) {
      headLen = refinedHead;
      tailLen = refinedTail;
      omitted = refinedOmitted;
      marker = refinedMarker;
    }
  }

  const head = text.slice(0, headLen);
  const tail = tailLen > 0 ? text.slice(-tailLen) : "";
  return {
    text: head + marker + tail,
    compacted: true,
    rawChars: text.length,
    omittedChars: omitted,
  };
}

/**
 * Compacts long text by keeping ~40% of the head and ~60% of the tail with an
 * omission marker in the middle, strictly staying <= maxChars.
 */
export function compactMiddle(text: string, maxChars: number): string {
  return compactMiddleWithStats(text, maxChars).text;
}

function walkWorkspaceFiles(rootDir: string, maxDepth = 5, maxEntries = 200): WalkedWorkspaceFile[] {
  const root = fs.realpathSync(path.resolve(rootDir));
  const files: WalkedWorkspaceFile[] = [];
  const isProtected = makeProtectedPathMatcher();

  function walk(dir: string, depth: number) {
    if (files.length >= maxEntries || depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxEntries) break;
      if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      let real: string;
      try {
        real = fs.realpathSync(full);
      } catch {
        continue;
      }
      if (real !== root && !real.startsWith(root + path.sep)) continue;
      if (isProtected(real)) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(real);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(real, depth + 1);
      } else if (stat.isFile()) {
        files.push({
          rel: path.relative(root, full),
          abs: real,
          size: stat.size,
          kind: detectKind(real),
        });
      }
    }
  }

  walk(root, 0);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return files;
}

function formatCompactJsonSample(value: unknown, maxChars = 320): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = String(value);
  }
  return serialized.length > maxChars ? serialized.slice(0, maxChars - 3) + "..." : serialized;
}

function summarizeJsonValueShape(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    if (!value.length) return "array[0]";
    const first = value[0];
    if (first && typeof first === "object" && !Array.isArray(first)) {
      const keys = new Set<string>();
      for (const item of value.slice(0, 500)) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          for (const k of Object.keys(item as Record<string, unknown>)) {
            keys.add(k);
            if (keys.size >= 25) break;
          }
        }
        if (keys.size >= 25) break;
      }
      return `array[${value.length}] of objects (keys: ${Array.from(keys).join(", ")})`;
    }
    return `array[${value.length}] of ${typeof first}`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>);
    return `object{${keys.slice(0, 8).join(", ")}${keys.length > 8 ? ", ..." : ""}}`;
  }
  return typeof value;
}

function previewJsonlFile(rel: string, abs: string, size: number, maxSamples = 6): string {
  const MAX_SCAN_BYTES = 2 * 1024 * 1024;
  let raw: string;
  let scannedPartial = false;
  if (size > MAX_SCAN_BYTES) {
    const fd = fs.openSync(abs, "r");
    try {
      const buf = Buffer.alloc(256 * 1024);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      raw = buf.subarray(0, bytesRead).toString("utf8");
      scannedPartial = true;
    } finally {
      fs.closeSync(fd);
    }
  } else {
    raw = fs.readFileSync(abs, "utf8");
  }

  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const scanLines = scannedPartial && lines.length > 1 ? lines.slice(0, -1) : lines;
  const observedKeys = new Set<string>();
  const seenSignatures = new Set<string>();
  const samples: Array<{ lineNo: number; text: string }> = [];
  let parsedObjects = 0;

  for (let i = 0; i < scanLines.length && i < 10_000; i++) {
    const line = scanLines[i];
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        parsedObjects++;
        const obj = parsed as Record<string, unknown>;
        const keys = Object.keys(obj);
        let introducedNewKey = false;
        for (const k of keys) {
          if (!observedKeys.has(k) && observedKeys.size < 50) {
            observedKeys.add(k);
            introducedNewKey = true;
          }
        }
        const discriminator =
          typeof obj.event === "string"
            ? `event=${obj.event}`
            : typeof obj.type === "string"
            ? `type=${obj.type}`
            : typeof obj.kind === "string"
            ? `kind=${obj.kind}`
            : "";
        const sig = `${keys.join(",")}|${discriminator}`;
        if (samples.length < maxSamples && (samples.length === 0 || introducedNewKey || !seenSignatures.has(sig))) {
          seenSignatures.add(sig);
          samples.push({ lineNo: i + 1, text: formatCompactJsonSample(obj, 320) });
        }
      } else if (samples.length < 2) {
        samples.push({ lineNo: i + 1, text: formatCompactJsonSample(parsed, 320) });
      }
    } catch {
      // skip malformed line
    }
  }

  const headerLines = [
    `=== JSONL: ${rel} (${size} B) ===`,
    scannedPartial
      ? `Scanned first ${scanLines.length} lines of large file (parsed JSON objects: ${parsedObjects})`
      : `Total lines: ${scanLines.length} (parsed JSON objects: ${parsedObjects})`,
  ];
  if (observedKeys.size > 0) {
    headerLines.push(`Observed keys (${observedKeys.size}): ${Array.from(observedKeys).join(", ")}`);
  }
  if (samples.length > 0) {
    headerLines.push(`Sample records (${samples.length}, covering distinct shapes/events):`);
    for (const s of samples) {
      headerLines.push(`L${s.lineNo}: ${s.text}`);
    }
  } else {
    headerLines.push(`Head preview:\n${trimHead(raw, 1000)}`);
  }
  return headerLines.join("\n");
}

function previewLargeJsonFile(rel: string, abs: string, size: number, maxSamples = 3): string {
  const MAX_PARSE_BYTES = 2 * 1024 * 1024;
  if (size > MAX_PARSE_BYTES) {
    const fd = fs.openSync(abs, "r");
    try {
      const buf = Buffer.alloc(4096);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      return `=== JSON: ${rel} (${size} B) ===\nLarge JSON file (>2 MB). Head preview:\n${trimHead(buf.subarray(0, bytesRead).toString("utf8"), 1200)}`;
    } finally {
      fs.closeSync(fd);
    }
  }

  const raw = fs.readFileSync(abs, "utf8");
  try {
    const parsed = JSON.parse(raw) as unknown;
    const out: string[] = [`=== JSON: ${rel} (${size} B) ===`];
    if (Array.isArray(parsed)) {
      out.push(`Shape: JSON array of ${parsed.length} item(s)`);
      const observedKeys = new Set<string>();
      const samples: unknown[] = [];
      const seenKeySigs = new Set<string>();
      for (let i = 0; i < parsed.length && i < 2_000; i++) {
        const item = parsed[i];
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const keys = Object.keys(item as Record<string, unknown>);
          let hasNewKey = false;
          for (const k of keys) {
            if (!observedKeys.has(k) && observedKeys.size < 50) {
              observedKeys.add(k);
              hasNewKey = true;
            }
          }
          const sig = keys.join(",");
          if (samples.length < maxSamples || (samples.length < maxSamples + 2 && (hasNewKey || !seenKeySigs.has(sig)))) {
            seenKeySigs.add(sig);
            samples.push(item);
          }
        } else if (samples.length < maxSamples) {
          samples.push(item);
        }
      }
      if (observedKeys.size > 0) {
        out.push(`Observed item keys (${observedKeys.size}): ${Array.from(observedKeys).join(", ")}`);
      }
      if (samples.length > 0) {
        out.push(`Sample items (${samples.length} of ${parsed.length}):`);
        for (let i = 0; i < samples.length; i++) {
          out.push(`[${i}]: ${formatCompactJsonSample(samples[i], 320)}`);
        }
      }
      return out.join("\n");
    }

    if (parsed && typeof parsed === "object") {
      const entries = Object.entries(parsed as Record<string, unknown>);
      out.push(`Shape: JSON object with ${entries.length} top-level key(s)`);
      for (const [k, v] of entries.slice(0, 20)) {
        out.push(`- ${k}: ${summarizeJsonValueShape(v)}`);
      }
      if (entries.length > 20) {
        out.push(`... (${entries.length - 20} more keys)`);
      }
      // Show sample items from first non-empty nested array of objects if present
      for (const [k, v] of entries) {
        if (Array.isArray(v) && v.length > 0 && v[0] && typeof v[0] === "object") {
          out.push(`Sample items from "${k}" (first ${Math.min(2, v.length)} of ${v.length}):`);
          for (let i = 0; i < Math.min(2, v.length); i++) {
            out.push(`[${i}]: ${formatCompactJsonSample(v[i], 320)}`);
          }
          break;
        }
      }
      return out.join("\n");
    }

    out.push(`Value: ${formatCompactJsonSample(parsed, 500)}`);
    return out.join("\n");
  } catch {
    return `=== JSON: ${rel} (${size} B) ===\nCould not parse JSON; head preview:\n${trimHead(raw, 1200)}`;
  }
}

export function inspectWorkspace(
  workspacePath: string,
  opts?: { maxFiles?: number; maxTextChars?: number; csvPreviewRows?: number }
): string {
  const maxFiles = clampInt(opts?.maxFiles, 20, 1, 100);
  const maxTextChars = clampInt(opts?.maxTextChars, 6_000, 200, 24_000);
  const csvPreviewRows = clampInt(opts?.csvPreviewRows, 8, 1, 50);

  const files = walkWorkspaceFiles(workspacePath, 5, 200);
  if (!files.length) {
    return "(empty workspace)";
  }

  const fileListBlock = [
    `Workspace files (${files.length}):`,
    ...files.map((f) => `- ${f.rel} (${f.size} B, ${f.kind})`),
  ].join("\n");

  const sections: string[] = [fileListBlock];
  let totalChars = fileListBlock.length;

  for (const f of files.slice(0, maxFiles)) {
    if (totalChars >= MAX_INSPECT_CONTENT_CHARS) break;

    if ((f.kind === "text" || f.kind === "json") && f.size <= maxTextChars) {
      let buf: Buffer;
      try {
        buf = fs.readFileSync(f.abs);
      } catch {
        continue;
      }
      const sample = buf.subarray(0, Math.min(buf.length, 4096));
      if (sample.includes(0)) continue;
      const content = buf.toString("utf8");
      if (content.length > maxTextChars) continue;
      const block = `=== FILE: ${f.rel} (${f.size} B) ===\n${content}`;
      if (totalChars + block.length + 2 > MAX_INSPECT_CONTENT_CHARS) continue;
      sections.push(block);
      totalChars += block.length + 2;
    } else if (f.kind === "json") {
      let previewBlock: string;
      try {
        const ext = path.extname(f.abs).toLowerCase();
        previewBlock =
          ext === ".jsonl"
            ? previewJsonlFile(f.rel, f.abs, f.size)
            : previewLargeJsonFile(f.rel, f.abs, f.size);
      } catch {
        continue;
      }
      const remaining = MAX_INSPECT_CONTENT_CHARS - totalChars - 2;
      if (remaining < 160) break;
      const boundedBlock = trimHead(previewBlock, Math.min(remaining, 3_500));
      sections.push(boundedBlock);
      totalChars += boundedBlock.length + 2;
    } else if (f.kind === "csv") {
      let raw: string;
      try {
        // Bounded: a multi-gigabyte CSV must not be read whole on the server's only thread.
        raw = readTextBounded(f.abs).text;
      } catch {
        continue;
      }
      const nonEmptyLines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
      const totalLines = nonEmptyLines.length;
      const headerRow = nonEmptyLines[0] ?? "";
      const dataRows = Math.max(0, totalLines - 1);
      const sampleRows = nonEmptyLines.slice(1, 1 + csvPreviewRows);
      const linesBlock = [
        `=== CSV/TSV: ${f.rel} (${f.size} B) ===`,
        `Total lines: ${totalLines} (1 header + ${dataRows} data rows)`,
        `Header: ${headerRow}`,
        `Sample rows (${sampleRows.length} of ${dataRows}):`,
        ...sampleRows,
      ].join("\n");
      const remaining = MAX_INSPECT_CONTENT_CHARS - totalChars - 2;
      if (remaining < 160) break;
      const boundedBlock = trimHead(linesBlock, remaining);
      sections.push(boundedBlock);
      totalChars += boundedBlock.length + 2;
    }
  }

  return trimHead(sections.join("\n\n"), MAX_INSPECT_RESPONSE_CHARS);
}

export interface CandidateToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export const LOCAL_WORKSPACE_TOOL_DEFINITIONS: CandidateToolDefinition[] = [
  {
    name: "inspect_workspace",
    description:
      "Inspect the workspace in one call: lists files with sizes, returns full text of small docs/JSON/Markdown files, returns schema keys and sample records for large JSON and JSONL files, and returns headers, exact row counts, and sample rows for CSV/TSV files. Call this FIRST instead of calling list_files + read_file separately.",
    parameters: {
      type: "object",
      properties: {
        max_files: { type: "integer", description: "Optional max files to inline/preview (default 20)." },
        max_text_chars: { type: "integer", description: "Optional max size in chars/bytes for full-text small files (default 6000)." },
        csv_preview_rows: { type: "integer", description: "Optional number of CSV/TSV data rows to preview (default 8)." },
      },
    },
  },
  {
    name: "list_files",
    description:
      "List files and folders inside the read-only source workspace (prefer inspect_workspace first for initial exploration).",
    parameters: {
      type: "object",
      properties: {
        subpath: { type: "string", description: "Optional relative subdirectory path." },
        max_depth: { type: "integer", description: "Max recursion depth (1-5, default 3)." },
      },
    },
  },
  {
    name: "read_file",
    description:
      "Read a file from the read-only source workspace. Supports text, markdown, code, CSV/TSV (unbounded reads return a 25-line preview; use run_python to inspect and analyze full tables), JSON, PDF, DOCX, and XLSX spreadsheets.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path inside the source workspace." },
        start_line: { type: "integer", description: "Optional 1-based start line." },
        end_line: { type: "integer", description: "Optional 1-based end line (inclusive)." },
        max_lines: { type: "integer", description: "Optional maximum number of lines to read." },
      },
      required: ["path"],
    },
  },
  {
    name: "search_files",
    description: "Case-insensitive substring search across text, code, JSON, and CSV files in the read-only workspace.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text to search for." },
      },
      required: ["query"],
    },
  },
  {
    name: "run_python",
    description:
      "Run a Python 3 script in a fresh, STATELESS subprocess (variables/imports do NOT persist across calls) with read-only access to the workspace (WORKSPACE_DIR / cwd) and write access only to OUTPUT_DIR. Put all data loading, validation, and calculations into one comprehensive script when possible. Use read_file (not run_python) to inspect source code, SQL, YAML, or markdown files. Installed modules: Python 3.9 stdlib (csv, json, sqlite3, statistics, collections, math, datetime) plus openpyxl, pypdf, and python-docx (NO pandas, numpy, or python-dateutil). For ISO-8601 timestamps ending in 'Z', replace 'Z' with '+00:00' before datetime.fromisoformat() (Python 3.9 rejects trailing 'Z'). Current cwd is OUTPUT_DIR; read workspace files via os.environ['WORKSPACE_DIR']. Keep scripts concise (<=50 lines) and print compact summary tables/key metrics only (avoid dumping raw rows; stdout >10k chars is middle-truncated).",
    parameters: {
      type: "object",
      properties: {
        code: { type: "string", description: "Python 3 code to execute." },
      },
      required: ["code"],
    },
  },
];

export const ARTIFACT_TOOL_DEFINITION: CandidateToolDefinition = {
  name: "write_artifact",
  description:
    "Write a standalone generated deliverable ONLY (e.g., code files, CSVs, scripts, patches) into your isolated output directory. Do NOT duplicate your final markdown answer into write_artifact — your final response is saved automatically.",
  parameters: {
    type: "object",
    properties: {
      filename: { type: "string", description: "Relative filename (no '..' or leading slash)." },
      content: { type: "string", description: "UTF-8 text content to write." },
    },
    required: ["filename", "content"],
  },
};

export const CANDIDATE_TOOL_DEFINITIONS: CandidateToolDefinition[] = [
  ...LOCAL_WORKSPACE_TOOL_DEFINITIONS,
  ARTIFACT_TOOL_DEFINITION,
];

export function selectCandidateToolDefinitions(opts: {
  hasWorkspace: boolean;
  webSearch: boolean;
}): CandidateToolDefinition[] {
  if (!opts.webSearch) {
    return CANDIDATE_TOOL_DEFINITIONS;
  }
  if (!opts.hasWorkspace) {
    return [...EXA_TOOL_DEFINITIONS, ARTIFACT_TOOL_DEFINITION];
  }
  return [...LOCAL_WORKSPACE_TOOL_DEFINITIONS, ...EXA_TOOL_DEFINITIONS, ARTIFACT_TOOL_DEFINITION];
}

export interface ExecuteCandidateToolResult {
  ok: boolean;
  output: string;
  compacted?: boolean;
  rawOutputChars?: number;
  omittedChars?: number;
  costUsd?: number;
}

export interface ExecuteCandidateToolOptions {
  toolName: string;
  args: Record<string, unknown>;
  workspacePath: string | null;
  outputDir: string;
  pythonTimeoutMs: number;
  webSearch?: boolean;
  exaApiKey?: string | null;
  exaSession?: ExaSeatSession;
  signal?: AbortSignal;
}

export async function executeCandidateTool(
  opts: ExecuteCandidateToolOptions
): Promise<ExecuteCandidateToolResult> {
  const result = await executeCandidateToolUnredacted(opts);
  // Everything returned here goes back to a vendor model; never echo a known API key.
  return { ...result, output: redactSecrets(result.output) };
}

async function executeCandidateToolUnredacted(
  opts: ExecuteCandidateToolOptions
): Promise<ExecuteCandidateToolResult> {
  const { toolName, args, workspacePath, outputDir, pythonTimeoutMs } = opts;

  try {
    if (toolName === "web_search" || toolName === "web_get_contents") {
      if (!opts.webSearch || !opts.exaApiKey || !opts.exaSession) {
        return { ok: false, output: "Web search is not enabled for this run." };
      }
      return await executeExaTool({
        toolName,
        args,
        apiKey: opts.exaApiKey,
        session: opts.exaSession,
        signal: opts.signal,
      });
    }

    if (toolName === "inspect_workspace") {
      if (!workspacePath) return { ok: false, output: "No workspace directory was provided for this run." };
      const output = inspectWorkspace(workspacePath, {
        maxFiles: typeof args.max_files === "number" ? args.max_files : undefined,
        maxTextChars: typeof args.max_text_chars === "number" ? args.max_text_chars : undefined,
        csvPreviewRows: typeof args.csv_preview_rows === "number" ? args.csv_preview_rows : undefined,
      });
      return { ok: true, output };
    }

    if (toolName === "list_files") {
      if (!workspacePath) return { ok: false, output: "No workspace directory was provided for this run." };
      const subpath = typeof args.subpath === "string" ? args.subpath : "";
      const maxDepth = typeof args.max_depth === "number" ? Math.min(5, Math.max(1, args.max_depth)) : 3;
      const items = listDirectoryTree(workspacePath, subpath, maxDepth, 200);
      return { ok: true, output: items.length ? items.join("\n") : "(empty directory)" };
    }

    if (toolName === "read_file") {
      if (!workspacePath) return { ok: false, output: "No workspace directory was provided for this run." };
      const rel = String(args.path ?? "");
      const abs = assertWithinRoot(workspacePath, rel);
      // The workspace may contain the plugin data directory (e.g. the workspace is the
      // home directory). Keys, the hidden rubric and other seats' drafts stay unreadable.
      if (isProtectedPath(abs)) {
        return { ok: false, output: `Path is not available: ${rel}` };
      }
      assertRegularFile(abs);
      const startLine = typeof args.start_line === "number" ? Math.max(1, Math.floor(args.start_line)) : undefined;
      const endLine = typeof args.end_line === "number" ? Math.max(1, Math.floor(args.end_line)) : undefined;
      const maxLines =
        typeof args.max_lines === "number" && Number.isFinite(args.max_lines) && args.max_lines > 0
          ? Math.floor(args.max_lines)
          : undefined;

      if (detectKind(abs) === "csv") {
        const raw = readTextBounded(abs).text;
        const lines = raw.split(/\r?\n/);
        if (lines.length > 1 && lines[lines.length - 1] === "") {
          lines.pop();
        }
        if (startLine !== undefined || endLine !== undefined) {
          const s = (startLine ?? 1) - 1;
          const e = endLine ?? Math.min(lines.length, s + 250);
          const boundedEnd = maxLines !== undefined ? Math.min(e, s + maxLines) : e;
          const slice = lines.slice(s, boundedEnd).map((l, idx) => `${s + idx + 1}: ${l}`);
          const joined = slice.join("\n");
          const bounded =
            joined.length > MAX_PACKED_FILE_CHARS
              ? joined.slice(0, MAX_PACKED_FILE_CHARS) + `\n... [truncated at ${MAX_PACKED_FILE_CHARS} chars]`
              : joined;
          return { ok: true, output: bounded };
        }
        const cap = maxLines !== undefined && maxLines <= 25 ? maxLines : 25;
        const totalRows = Math.max(0, lines.filter((l) => l.trim().length > 0).length - 1);
        const header = `CSV metadata: ~${totalRows} data rows, ${Buffer.byteLength(raw, "utf8")} bytes\n`;
        if (lines.length > cap) {
          const preview = header + lines.slice(0, cap).join("\n");
          const bounded =
            preview.length > MAX_PACKED_FILE_CHARS
              ? preview.slice(0, MAX_PACKED_FILE_CHARS) + `\n... [truncated at ${MAX_PACKED_FILE_CHARS} chars]`
              : preview;
          return {
            ok: true,
            output: `${bounded}\n[CSV/TSV preview capped at ${cap} of ${lines.length} lines — use run_python to inspect and analyze the full table]`,
          };
        }
        const full = header + lines.join("\n");
        return {
          ok: true,
          output:
            full.length > MAX_PACKED_FILE_CHARS
              ? full.slice(0, MAX_PACKED_FILE_CHARS) + `\n... [truncated at ${MAX_PACKED_FILE_CHARS} chars]`
              : full,
        };
      }

      const { text } = await extractReadableFile(abs, MAX_PACKED_FILE_CHARS);
      if (startLine !== undefined || endLine !== undefined) {
        const lines = text.split(/\r?\n/);
        const s = (startLine ?? 1) - 1;
        const e = endLine ?? Math.min(lines.length, s + 250);
        const slice = lines.slice(s, e).map((l, idx) => `${s + idx + 1}: ${l}`);
        return { ok: true, output: slice.join("\n") };
      }
      if (maxLines !== undefined) {
        const lines = text.split(/\r?\n/);
        if (lines.length > maxLines) {
          return { ok: true, output: lines.slice(0, maxLines).join("\n") + `\n... (${lines.length - maxLines} more lines)` };
        }
      }
      return { ok: true, output: text };
    }

    if (toolName === "search_files") {
      if (!workspacePath) return { ok: false, output: "No workspace directory was provided for this run." };
      const q = String(args.query ?? "").trim();
      if (!q) return { ok: false, output: "query must be non-empty" };
      const hits = searchDirectory(workspacePath, q, 40);
      if (!hits.length) return { ok: true, output: `No matches found for "${q}".` };
      return {
        ok: true,
        output: hits.map((h) => `${h.file}:${h.line}: ${h.text}`).join("\n"),
      };
    }

    if (toolName === "run_python") {
      if (opts.webSearch && !workspacePath) {
        return { ok: false, output: "run_python is not available in web-only runs." };
      }
      const code = String(args.code ?? "");
      if (!code.trim()) return { ok: false, output: "code must be non-empty" };
      fs.mkdirSync(outputDir, { recursive: true });
      const realOutputDir = fs.realpathSync(path.resolve(outputDir));
      const runtime = getPythonRuntime();
      if (!runtime) {
        return { ok: false, output: "Python 3 was not found on this machine, so run_python is unavailable. Continue with read_file and search_files." };
      }
      const runTag = `${Date.now()}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
      const userScriptPath = path.join(realOutputDir, `_runner_script_${runTag}.py`);
      // The wrapper lives in a server-owned directory the script cannot write to,
      // so it cannot be shadowed or rewritten between calls.
      const wrapperPath = path.join(getSandboxSupportDir(), "wrap.py");
      if (!fs.existsSync(wrapperPath)) writeFileExclusive(wrapperPath, PYTHON_WRAPPER);
      writeFileExclusive(userScriptPath, code);
      const wrapperConfig = JSON.stringify({
        cpuSeconds: Math.ceil(pythonTimeoutMs / 1000) * Math.max(1, os.cpus().length) + 10,
        maxFileBytes: RUN_PYTHON_MAX_FILE_BYTES,
        extraSitePaths: runtime.userSite ? [runtime.userSite] : [],
      });

      try {
        // Layer 1 (the security boundary): OS sandbox. Layer 2 (the wrapper's audit
        // hook) only gives the model clearer errors; it is not a boundary.
        // -s: ignore the user site directory (HOME is the output dir, so a planted
        // .pth file there would otherwise run before the wrapper on later calls).
        const { stdout, stderr } = await execSandboxed(
          runtime.executable,
          ["-s", "-B", wrapperPath, userScriptPath, wrapperConfig],
          {
            spec: {
              readPaths: workspacePath ? [workspacePath] : [],
              readFiles: [wrapperPath],
              writePaths: [realOutputDir],
            },
            cwd: realOutputDir,
            timeoutMs: pythonTimeoutMs,
            maxBuffer: 2 * 1024 * 1024,
            requireSandbox: true,
            env: {
              PATH: process.env.PATH ?? "/usr/bin:/bin:/opt/homebrew/bin",
              HOME: realOutputDir,
              TMPDIR: realOutputDir,
              PYTHONDONTWRITEBYTECODE: "1",
              // Resolved, because the sandbox exposes the workspace at its real path only.
              WORKSPACE_DIR: workspacePath ? fs.realpathSync(path.resolve(workspacePath)) : "",
              OUTPUT_DIR: realOutputDir,
              ...(process.env.PYTHONPATH ? { PYTHONPATH: process.env.PYTHONPATH } : {}),
              ...platformBaseEnv(),
            },
          }
        );
        const stdoutCompacted = stdout ? compactMiddleWithStats(stdout, RUN_PYTHON_STDOUT_CAP) : null;
        const combined = [
          stdoutCompacted ? `STDOUT:\n${stdoutCompacted.text}` : "",
          stderr ? `STDERR:\n${trimTail(stderr, 2_500)}` : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        return {
          ok: true,
          output: combined || "(completed with no output)",
          ...(stdoutCompacted?.compacted
            ? {
                compacted: true,
                rawOutputChars: stdoutCompacted.rawChars,
                omittedChars: stdoutCompacted.omittedChars,
              }
            : {}),
        };
      } catch (pyErr) {
        if (pyErr instanceof SandboxUnavailableError) {
          return {
            ok: false,
            output: `${pyErr.message} Continue the analysis with read_file and search_files instead.`,
          };
        }
        const e = pyErr as Error & {
          code?: number | string | null;
          signal?: string | null;
          killed?: boolean;
          stdout?: string;
          stderr?: string;
        };
        const stdout = typeof e.stdout === "string" ? e.stdout : "";
        const stderr = typeof e.stderr === "string" ? e.stderr : "";
        const statusLine = e.killed || e.signal
          ? `Python process failed (exit code ${e.code ?? "null"}, signal ${e.signal ?? "killed"}${e.killed ? `, timeout ${pythonTimeoutMs}ms` : ""})`
          : `Python exited with code ${e.code ?? "unknown"}`;
        const stdoutCompacted = stdout ? compactMiddleWithStats(stdout, RUN_PYTHON_FAIL_STDOUT_CAP) : null;
        const parts = [statusLine];
        if (stdoutCompacted) parts.push(`STDOUT:\n${stdoutCompacted.text}`);
        if (stderr) parts.push(`STDERR:\n${trimTail(stderr, 4_000)}`);
        if (!stdout && !stderr && e.message) parts.push(`ERROR:\n${trimTail(e.message, 2_000)}`);
        return {
          ok: false,
          output: parts.join("\n\n"),
          ...(stdoutCompacted?.compacted
            ? {
                compacted: true,
                rawOutputChars: stdoutCompacted.rawChars,
                omittedChars: stdoutCompacted.omittedChars,
              }
            : {}),
        };
      } finally {
        try {
          fs.unlinkSync(userScriptPath);
        } catch {
          // ignore
        }
      }
    }

    if (toolName === "write_artifact") {
      const rawName = String(args.filename ?? "").trim();
      if (!rawName || rawName.includes("..") || rawName.includes("\0") || path.isAbsolute(rawName)) {
        return { ok: false, output: "Invalid filename; use a relative path without '..'." };
      }
      fs.mkdirSync(outputDir, { recursive: true });
      const resolvedOutputDir = fs.realpathSync(path.resolve(outputDir));
      const directTarget = path.resolve(resolvedOutputDir, rawName);
      try {
        if (fs.lstatSync(directTarget).isSymbolicLink()) {
          return { ok: false, output: "Refusing to write artifact through a symbolic link." };
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          return { ok: false, output: "Artifact path could not be verified." };
        }
      }
      let target: string;
      try {
        target = assertWithinRoot(resolvedOutputDir, rawName);
      } catch {
        return { ok: false, output: "Artifact path escaped output directory." };
      }
      if (target === resolvedOutputDir) {
        return { ok: false, output: "Invalid filename; cannot overwrite output directory." };
      }
      try {
        const existingStat = fs.lstatSync(target);
        if (existingStat.isSymbolicLink()) {
          return { ok: false, output: "Refusing to write artifact through a symbolic link." };
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          return { ok: false, output: "Artifact path could not be verified." };
        }
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const realParent = fs.realpathSync(path.dirname(target));
      if (!isPathWithin(resolvedOutputDir, realParent)) {
        return { ok: false, output: "Artifact parent directory escaped output directory." };
      }
      const content = String(args.content ?? "");
      try {
        if (fs.lstatSync(target).isDirectory()) {
          return { ok: false, output: "Invalid filename; a directory already exists at that path." };
        }
      } catch {
        // does not exist yet
      }
      writeFileExclusive(target, content);
      return { ok: true, output: `Wrote ${rawName} (${Buffer.byteLength(content, "utf8")} bytes)` };
    }

    return { ok: false, output: `Unknown tool: ${toolName}` };
  } catch (err) {
    return { ok: false, output: `Tool error (${toolName}): ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Lists the files a candidate left in its output directory. The directory is
 * candidate-controlled, so this must never throw (an unreadable or oddly
 * permissioned folder would otherwise take the whole stage down) and must stay
 * bounded (a script can create any number of files).
 */
export function listCandidateArtifacts(outputDir: string): CandidateArtifact[] {
  const artifacts: CandidateArtifact[] = [];
  const skipDirs = new Set(["Library", "__pycache__", ".cache"]);
  const MAX_ARTIFACTS = 500;
  const MAX_DEPTH = 8;
  function walk(dir: string, depth: number) {
    if (depth > MAX_DEPTH || artifacts.length >= MAX_ARTIFACTS) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // missing or unreadable directory: nothing to list
    }
    for (const entry of entries) {
      if (artifacts.length >= MAX_ARTIFACTS) return;
      if (entry.name.startsWith("_runner_") || entry.name.startsWith(".")) continue;
      if (entry.isDirectory() && skipDirs.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        let bytes = 0;
        try {
          bytes = fs.statSync(full).size;
        } catch {
          continue;
        }
        artifacts.push({ filename: path.relative(outputDir, full), absolutePath: full, bytes });
      }
    }
  }
  walk(outputDir, 0);
  artifacts.sort((a, b) => a.filename.localeCompare(b.filename));
  return artifacts;
}
