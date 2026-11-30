#!/usr/bin/env node
/**
 * Installs (or uninstalls) the Model Arena plugin into the Antigravity plugins directory.
 *
 *   node scripts/install-plugin.mjs [--target <dir>]
 *   node scripts/install-plugin.mjs --uninstall [--target <dir>]
 *
 * Target resolution: --target flag, then ARENA_PLUGIN_DIR, then
 * ~/.gemini/config/plugins/arena.
 *
 * Install copies plugin/, the compiled dist/ (without tests), package.json and
 * package-lock.json, then runs `npm ci --omit=dev --ignore-scripts` inside the target so the
 * installed plugin is self-contained and does not depend on this clone staying put.
 * Uninstall removes only the plugin directory; keys and run history in the plugin
 * data directory are left alone.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const pluginSource = path.join(repoRoot, "plugin");

const REQUIRED_NODE_MAJOR = 22;
const PYTHON_PACKAGES = [
  { importName: "pypdf", pipName: "pypdf", purpose: "PDF extraction" },
  { importName: "docx", pipName: "python-docx", purpose: "Word .docx extraction" },
  { importName: "openpyxl", pipName: "openpyxl", purpose: "Excel .xlsx extraction" },
];

function fail(message) {
  console.error(`\nError: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { uninstall: false, target: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--uninstall") args.uninstall = true;
    else if (arg === "--target") {
      args.target = argv[++i];
      if (!args.target) fail("--target requires a directory argument.");
    } else if (arg.startsWith("--target=")) args.target = arg.slice("--target=".length);
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/install-plugin.mjs [--uninstall] [--target <dir>]\nTarget defaults to $ARENA_PLUGIN_DIR, then ~/.gemini/config/plugins/arena.");
      process.exit(0);
    } else fail(`Unknown argument: ${arg}`);
  }
  return args;
}

function resolveTarget(flag) {
  const chosen = flag || process.env.ARENA_PLUGIN_DIR;
  if (chosen) return path.resolve(chosen.replace(/^~(?=$|\/)/, os.homedir()));
  return path.join(os.homedir(), ".gemini", "config", "plugins", "arena");
}

function resolveDataDir() {
  return (
    process.env.ARENA_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), ".gemini", "config", "plugin-data", "arena")
  );
}

function copyRecursive(src, dest, skip = () => false) {
  if (skip(src)) return;
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry), skip);
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function checkNode() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < REQUIRED_NODE_MAJOR) {
    fail(
      `Node.js ${REQUIRED_NODE_MAJOR} or newer is required (this is ${process.versions.node}). ` +
        "Install a current Node.js release and run the installer again."
    );
  }
}

function checkPython() {
  const probe = spawnSync("python3", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    console.warn(
      "\nWarning: python3 was not found on PATH. The run_python tool and PDF/DOCX/XLSX extraction need Python 3."
    );
    return;
  }
  const missing = [];
  for (const pkg of PYTHON_PACKAGES) {
    const result = spawnSync("python3", ["-c", `import ${pkg.importName}`], { encoding: "utf8" });
    if (result.status !== 0) missing.push(pkg);
  }
  if (missing.length > 0) {
    console.warn(
      `\nWarning: optional Python packages missing (${missing.map((m) => `${m.pipName}: ${m.purpose}`).join(", ")}).`
    );
    console.warn(`  Install with: python3 -m pip install ${missing.map((m) => m.pipName).join(" ")}`);
  }
}

function install(targetDir) {
  checkNode();

  const distSource = path.join(repoRoot, "dist");
  if (
    !fs.existsSync(path.join(distSource, "server", "index.js")) ||
    !fs.existsSync(path.join(distSource, "ui", "index.html"))
  ) {
    fail("dist/ is missing or incomplete. Run `npm run build` first (or use `npm run install-plugin`).");
  }

  console.log(`Installing Model Arena plugin -> ${targetDir}`);
  fs.mkdirSync(targetDir, { recursive: true });

  // 1. Plugin manifest, mcp_config.json, assets, skills
  copyRecursive(pluginSource, targetDir);

  // 2. Compiled server + single-file UI (test files are not shipped)
  const distTarget = path.join(targetDir, "dist");
  fs.rmSync(distTarget, { recursive: true, force: true });
  copyRecursive(distSource, distTarget, (p) => p === path.join(distSource, "tests"));

  // 3. Manifest + lockfile, then production dependencies inside the target (no symlink)
  fs.copyFileSync(path.join(repoRoot, "package.json"), path.join(targetDir, "package.json"));
  fs.copyFileSync(path.join(repoRoot, "package-lock.json"), path.join(targetDir, "package-lock.json"));
  fs.rmSync(path.join(targetDir, "node_modules"), { recursive: true, force: true });
  console.log("Installing production dependencies (npm ci --omit=dev --ignore-scripts)...");
  const npm = spawnSync("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: targetDir,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (npm.status !== 0) fail("npm ci failed inside the plugin directory; see the output above.");

  checkPython();

  console.log(`\nInstalled Model Arena plugin:`);
  console.log(`  plugin directory : ${targetDir}`);
  console.log(`  data directory   : chosen by Antigravity (PLUGIN_DATA); outside Antigravity it defaults to ${resolveDataDir()}`);
  console.log(`                     It holds your API keys, config and run history and is created on first use.`);
  console.log(`\nNext step: restart Antigravity, then run /arena-setup to add your API keys.`);
}

function uninstall(targetDir) {
  if (!fs.existsSync(targetDir)) {
    console.log(`Nothing to uninstall: ${targetDir} does not exist.`);
    return;
  }
  // Guard against pointing --target at an unrelated directory.
  if (!fs.existsSync(path.join(targetDir, "plugin.json")) || !fs.existsSync(path.join(targetDir, "mcp_config.json"))) {
    fail(`${targetDir} does not look like a Model Arena plugin directory (no plugin.json / mcp_config.json); refusing to delete it.`);
  }
  fs.rmSync(targetDir, { recursive: true, force: true });
  console.log(`Removed plugin directory: ${targetDir}`);
  console.log("Left untouched: the plugin data directory (API keys in .env, config.json and run history).");
  console.log(`Antigravity chooses its location (PLUGIN_DATA); the fallback is ${resolveDataDir()}. Delete it yourself if you want those gone too.`);
  console.log("Restart Antigravity to finish removing the plugin.");
}

const args = parseArgs(process.argv.slice(2));
const targetDir = resolveTarget(args.target);
if (args.uninstall) uninstall(targetDir);
else install(targetDir);
