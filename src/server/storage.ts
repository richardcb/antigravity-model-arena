import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { ArenaRun, RunSummary } from "../shared/types.js";

export class RunStore {
  private readonly runsRoot: string;

  constructor(dataDir: string) {
    this.runsRoot = path.join(dataDir, "runs");
    fs.mkdirSync(this.runsRoot, { recursive: true });
  }

  generateRunId(title: string): string {
    const slug = title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "arena";
    const suffix = crypto.randomBytes(3).toString("hex");
    return `${slug}-${suffix}`;
  }

  getRunDir(runId: string): string {
    if (typeof runId !== "string") {
      throw new Error(`Invalid runId: ${String(runId)}`);
    }
    const trimmed = runId.trim();
    if (
      !trimmed ||
      trimmed !== runId ||
      trimmed === "." ||
      trimmed === ".." ||
      trimmed.includes("/") ||
      trimmed.includes("\\") ||
      trimmed.includes("\0")
    ) {
      throw new Error(`Invalid runId: ${runId}`);
    }
    const rootResolved = path.resolve(this.runsRoot);
    const rootPrefix = rootResolved.endsWith(path.sep) ? rootResolved : rootResolved + path.sep;
    const resolved = path.resolve(rootResolved, trimmed);
    if (!resolved.startsWith(rootPrefix)) {
      throw new Error(`Invalid runId: ${runId}`);
    }
    return resolved;
  }

  getCandidateDir(runId: string, label: string): string {
    const safeLabel =
      String(label ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "candidate";
    const candidatesRoot = path.resolve(this.getRunDir(runId), "candidates");
    const candidatesPrefix = candidatesRoot.endsWith(path.sep)
      ? candidatesRoot
      : candidatesRoot + path.sep;
    const dir = path.resolve(candidatesRoot, safeLabel);
    if (!dir.startsWith(candidatesPrefix)) {
      throw new Error(`Invalid candidate label: ${label}`);
    }
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  saveRun(run: ArenaRun): void {
    const runDir = this.getRunDir(run.id);
    fs.mkdirSync(runDir, { recursive: true });
    run.updatedAt = new Date().toISOString();
    run.totalEstimatedCostUsd = this.computeTotalCost(run);
    const tmp = path.join(runDir, `run.${process.pid}.${Date.now()}.tmp`);
    const target = path.join(runDir, "run.json");
    fs.writeFileSync(tmp, JSON.stringify(run, null, 2), "utf8");
    fs.renameSync(tmp, target);
  }

  loadRun(runId: string): ArenaRun | null {
    let runDir: string;
    try {
      runDir = this.getRunDir(runId);
    } catch {
      return null;
    }
    const target = path.join(runDir, "run.json");
    if (!fs.existsSync(target)) return null;
    try {
      return JSON.parse(fs.readFileSync(target, "utf8")) as ArenaRun;
    } catch (err) {
      // Distinguish a damaged file from a missing run in the server log.
      console.error(`[arena] run.json for "${runId}" could not be read (${err instanceof Error ? err.message : String(err)})`);
      return null;
    }
  }

  listRuns(limit = 30): RunSummary[] {
    if (!fs.existsSync(this.runsRoot)) return [];
    const entries = fs.readdirSync(this.runsRoot, { withFileTypes: true });
    // The side pane polls this every couple of seconds. Order run directories by
    // run.json modification time (saveRun rewrites it on every update) and parse
    // only the newest ones, instead of parsing every run ever recorded.
    const byRecency: Array<{ name: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        byRecency.push({
          name: entry.name,
          mtimeMs: fs.statSync(path.join(this.runsRoot, entry.name, "run.json")).mtimeMs,
        });
      } catch {
        // no run.json yet (or unreadable): not a listable run
      }
    }
    byRecency.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const runs: ArenaRun[] = [];
    for (const { name } of byRecency) {
      if (runs.length >= limit) break;
      const run = this.loadRun(name);
      if (run) runs.push(run);
    }
    runs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return runs.slice(0, limit).map((r) => {
      const latest = r.rounds[r.rounds.length - 1];
      return {
        id: r.id,
        title: r.title,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        mode: r.mode,
        status: r.status,
        roundCount: r.rounds.length,
        candidateCount: latest?.candidates.length ?? 0,
        completedCandidates: latest?.candidates.filter((c) => c.status === "completed").length ?? 0,
        hasJudge: Boolean(latest?.judgeVerdict),
        hasReactions: (latest?.reactions.length ?? 0) > 0,
        totalEstimatedCostUsd: r.totalEstimatedCostUsd,
      };
    });
  }

  getLatestRun(): ArenaRun | null {
    const list = this.listRuns(1);
    if (list.length === 0) return null;
    return this.loadRun(list[0].id);
  }

  private computeTotalCost(run: ArenaRun): number {
    let total = 0;
    for (const round of run.rounds) {
      for (const c of round.candidates) {
        total += c.usage?.estimatedCostUsd ?? 0;
      }
      total += round.reactionUsage?.estimatedCostUsd ?? 0;
      total += round.judgeVerdict?.usage?.estimatedCostUsd ?? 0;
      total += round.discardedStageUsage?.estimatedCostUsd ?? 0;
    }
    return Math.round(total * 1_000_000) / 1_000_000;
  }
}
