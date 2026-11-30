import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const pluginSource = path.join(repoRoot, "plugin");
const targetDir = path.join(os.homedir(), ".gemini", "config", "plugins", "arena");

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

console.log(`Installing Model Arena plugin -> ${targetDir}`);
fs.mkdirSync(targetDir, { recursive: true });

// 1. Copy plugin manifest, mcp_config.json, assets, skills
copyRecursive(pluginSource, targetDir);

// 2. Copy compiled server + single-file UI
const distTarget = path.join(targetDir, "dist");
fs.rmSync(distTarget, { recursive: true, force: true });
copyRecursive(path.join(repoRoot, "dist"), distTarget);

// 3. Copy package.json and link/copy runtime node_modules
fs.copyFileSync(path.join(repoRoot, "package.json"), path.join(targetDir, "package.json"));
const nmTarget = path.join(targetDir, "node_modules");
fs.rmSync(nmTarget, { recursive: true, force: true });
fs.symlinkSync(path.join(repoRoot, "node_modules"), nmTarget, "dir");

console.log("Done! Plugin installed at:", targetDir);
