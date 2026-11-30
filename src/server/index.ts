import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  getDotEnvPath,
  getProviderStatuses,
  loadConfig,
  resolveDataDir,
  saveApiKeys,
  saveConfig,
} from "./config.js";
import {
  appendArenaRound,
  createArenaRun,
  executeApiCandidates,
  executeCrossJudge,
  executeFullPipeline,
  executePeerReactions,
  submitNativeCandidate,
  submitPeerReactions,
} from "./orchestration.js";
import { discoverProviderModels } from "./providers.js";
import { RunStore } from "./storage.js";
import type { ApiProviderId, ArenaRun } from "../shared/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = "ui://arena/app.html";

const PANE_META = {
  ui: { resourceUri: APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "Model Arena" },
      { type: "global", title: "Model Arena" },
    ],
  },
};

const INLINE_META = {
  ui: { resourceUri: APP_URI },
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

function parseCliFlag(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

function loadAppHtml(): string {
  const candidates = [
    process.env.ARENA_APP_HTML,
    path.resolve(__dirname, "..", "ui", "index.html"),
    path.resolve(__dirname, "..", "..", "dist", "ui", "index.html"),
  ].filter((p): p is string => Boolean(p));

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, "utf8");
    }
  }
  return `<!doctype html><html><body><h3>Arena UI bundle not built yet. Run npm run build:ui.</h3></body></html>`;
}

function isTruncationStopReason(stopReason?: string): boolean {
  if (!stopReason) return false;
  return /^(max_tokens|max_output_tokens|length|MAX_TOKENS)$/i.test(stopReason);
}

function summarizeRunForModel(run: ArenaRun): string {
  const latest = run.rounds[run.rounds.length - 1];
  const lines: string[] = [
    `## Arena Run: ${run.title} (${run.id})`,
    `Mode: ${run.mode} | Status: ${run.status} | Round: ${run.rounds.length} | Est. Cost: $${run.totalEstimatedCostUsd.toFixed(4)}`,
  ];
  if (run.workspacePath) lines.push(`Workspace (read-only): ${run.workspacePath}`);

  if (latest) {
    lines.push("", "### Candidates");
    for (const c of latest.candidates) {
      const identity = run.revealed ? `${c.label} (${c.provider}: ${c.model})` : `${c.label} (blinded)`;
      const truncNote = isTruncationStopReason(c.stopReason) ? ` · [TRUNCATED: ${c.stopReason}]` : "";
      const extra = c.error
        ? `ERROR: ${c.error}`
        : `${c.status}${truncNote} · ${(c.durationMs / 1000).toFixed(1)}s · $${c.usage.estimatedCostUsd.toFixed(4)} · ${c.artifacts.length} file(s)`;
      lines.push(`- **${identity}**: ${extra} | dir: \`${c.outputDir}\``);
    }

    if (latest.claimMap.length) {
      lines.push("", `### Peer Reactions Claim Map (${latest.claimMap.length} claims)`);
      for (const bucket of ["Contested", "Open", "Pivotal", "Kept"] as const) {
        const items = latest.claimMap.filter((cm) => cm.bucket === bucket);
        lines.push(`#### ${bucket} (${items.length})`);
        for (const cm of items.slice(0, 6)) {
          lines.push(`- ${cm.originatorLabel}: "${cm.quote}"`);
          for (const rx of cm.reactions) {
            lines.push(`  - ${rx.fromLabel} · ${rx.type}: ${rx.comment}`);
          }
        }
      }
    }

    if (latest.judgeVerdict) {
      const j = latest.judgeVerdict;
      lines.push(
        "",
        `### Cross-Vendor Judge (${j.judgeProvider}: ${j.judgeModel})`,
        `Recommended Base: **${j.recommendedBaseLabel}**${j.baseOverrideDisqualifier ? ` (override: ${j.baseOverrideDisqualifier})` : ""}`,
        `Summary: ${j.summary}`,
        `Convergence: ${j.convergenceNote}`
      );
      for (const sc of j.candidateScores) {
        const scoreStr = Object.entries(sc.scores)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ");
        lines.push(`- ${sc.label}: **${sc.totalScore}** (${scoreStr})`);
      }
      if (j.suggestedGrafts.length) {
        lines.push("Suggested Grafts:");
        for (const g of j.suggestedGrafts) {
          lines.push(`- From ${g.fromLabel}: ${g.idea} — ${g.why}`);
        }
      }
    }
  }

  return lines.join("\n");
}

/**
 * Compact view payload kept well under the 1 MiB MCP App trajectory cap.
 * The UI fetches full candidate text via app_get_state when needed.
 */
function buildUiPayload(dataDir: string, store: RunStore, run: ArenaRun | null) {
  return {
    activeRunId: run?.id ?? null,
    activeRun: run ? trimRunForTrajectory(run) : null,
    runs: store.listRuns(20),
    providers: getProviderStatuses(dataDir),
    config: loadConfig(dataDir),
    dotEnvPath: getDotEnvPath(dataDir),
  };
}

function trimRunForTrajectory(run: ArenaRun): ArenaRun {
  const clone = structuredClone(run);
  for (const round of clone.rounds) {
    for (const c of round.candidates) {
      if (c.response.length > 24_000) {
        c.response = c.response.slice(0, 24_000) + "\n\n... [truncated in inline view; click Refresh or open response.md]";
      }
    }
  }
  return clone;
}

interface InflightJob {
  kind: "candidates" | "pipeline";
  promise: Promise<ArenaRun | null>;
  error?: string;
}

const MAX_RECENT_JOB_ERRORS = 100;

async function waitWithTimeout<T>(promise: Promise<T>, waitMs: number): Promise<void> {
  if (waitMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createArenaServer(cliDataDir?: string): McpServer {
  const dataDir = resolveDataDir(cliDataDir);
  const store = new RunStore(dataDir);
  const inflightJobs = new Map<string, InflightJob>();
  const recentJobErrors = new Map<string, string>();

  function recordJobError(jobKey: string, message: string): void {
    if (recentJobErrors.has(jobKey)) {
      recentJobErrors.delete(jobKey);
    }
    recentJobErrors.set(jobKey, message);
    while (recentJobErrors.size > MAX_RECENT_JOB_ERRORS) {
      const oldestKey = recentJobErrors.keys().next().value;
      if (oldestKey === undefined) break;
      recentJobErrors.delete(oldestKey);
    }
  }

  function resolveRunAndRound(
    runId: string,
    roundIndex?: number
  ):
    | { ok: true; run: ArenaRun; resolvedRoundIdx: number; jobKey: string }
    | { ok: false; error: string } {
    const initialRun = store.loadRun(runId);
    if (!initialRun) {
      return { ok: false, error: `Run not found: ${runId}` };
    }
    const resolvedRoundIdx = roundIndex ?? initialRun.rounds.length - 1;
    if (resolvedRoundIdx < 0 || !initialRun.rounds[resolvedRoundIdx]) {
      return { ok: false, error: `Round ${resolvedRoundIdx} not found` };
    }
    return {
      ok: true,
      run: initialRun,
      resolvedRoundIdx,
      jobKey: `${runId}:${resolvedRoundIdx}`,
    };
  }

  function startTrackedJob(
    jobKey: string,
    kind: "candidates" | "pipeline",
    runner: () => Promise<ArenaRun>
  ): InflightJob {
    recentJobErrors.delete(jobKey);
    const job: InflightJob = {
      kind,
      promise: Promise.resolve(null),
    };
    const settled = (async () => runner())().then(
      (result) => result,
      (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        job.error = msg;
        recordJobError(jobKey, msg);
        return null;
      }
    );
    job.promise = settled.finally(() => {
      if (inflightJobs.get(jobKey) === job) {
        inflightJobs.delete(jobKey);
      }
    });
    inflightJobs.set(jobKey, job);
    return job;
  }

  const server = new McpServer(
    { name: "arena", version: "0.1.0" },
    { capabilities: { tools: {}, resources: {} } }
  );

  // 1. Register MCP App HTML UI resource
  server.registerResource(
    "Model Arena UI",
    APP_URI,
    {
      description: "Interactive Antigravity Model Arena side pane and inline dashboard.",
      mimeType: "text/html;profile=mcp-app",
      _meta: { ui: { prefersBorder: false } },
    },
    async () => ({
      contents: [
        {
          uri: APP_URI,
          mimeType: "text/html;profile=mcp-app",
          text: loadAppHtml(),
        },
      ],
    })
  );

  // 2. Entrypoint tool — opens/updates the side pane (all args optional!)
  server.registerTool(
    "arena_open",
    {
      title: "Model Arena",
      description:
        "Open or refresh the interactive Model Arena side pane. Pass run_id to focus a specific run, or omit arguments to open the latest run and settings.",
      inputSchema: {
        run_id: z.string().optional().describe("Optional Arena run ID to display."),
      },
      _meta: PANE_META,
    },
    async ({ run_id }) => {
      const run = run_id ? store.loadRun(run_id) : store.getLatestRun();
      const text = run
        ? summarizeRunForModel(run)
        : "Model Arena opened. No runs yet — configure API keys in Settings or start a run with arena_create_run.";
      return {
        content: [{ type: "text", text }],
        structuredContent: buildUiPayload(dataDir, store, run),
      };
    }
  );

  // 3. Status tool
  server.registerTool(
    "arena_status",
    {
      title: "Arena Status",
      description:
        "Check configured providers (Anthropic, OpenAI, xAI, native Gemini), default models, judge vendor, and recent Arena runs. Never reveals API keys.",
      inputSchema: {},
    },
    async () => {
      const statuses = getProviderStatuses(dataDir);
      const cfg = loadConfig(dataDir);
      const runs = store.listRuns(10);
      const lines = [
        "## Model Arena Status",
        `Keys file: \`${getDotEnvPath(dataDir)}\` (mode 0600)`,
        `Default mode: ${cfg.defaultMode} | Judge: ${cfg.defaultJudgeProvider} | Reactions: ${cfg.defaultRunReactions ? "on" : "off"} | Blind by default: ${cfg.blindByDefault ? "on" : "off"}`,
        "",
        "### Providers",
        ...statuses.map(
          (s) =>
            `- **${s.provider}**: ${s.configured ? `ready (${s.source})` : "MISSING KEY"} · model: \`${s.model}\`${s.effort ? ` (${s.effort})` : ""} · ${s.enabled ? "enabled" : "disabled"}`
        ),
        "",
        `Recent runs: ${runs.length}`,
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: buildUiPayload(dataDir, store, store.getLatestRun()),
      };
    }
  );

  // 4. Phase A: Create run
  server.registerTool(
    "arena_create_run",
    {
      title: "Create Arena Run",
      description:
        "Phase A (Frame): Create a new multi-model Arena run with an organic task prompt, hidden 3-6 criterion rubric, mode ('grounded' for docs/specs or 'tools' for read-only folder/dataset/CSV/PDF/Python exploration), and randomized blinded candidate seats (A-D).",
      inputSchema: {
        title: z.string().min(2).describe("Short human-readable title for this Arena run."),
        task: z.string().min(5).describe("Organic task prompt shown to candidates. Must NOT mention arena, judging, rubrics, or other models."),
        rubric: z
          .array(
            z.object({
              name: z.string().min(1),
              description: z.string().min(1),
            })
          )
          .min(2)
          .max(6)
          .describe("3-6 gradeable criteria held back from candidates and shown only to the cross-judge and coordinator."),
        mode: z.enum(["grounded", "tools"]).optional().describe("'grounded' packs context_files; 'tools' mounts workspace_path read-only with file/search/Python tools."),
        workspace_path: z.string().optional().describe("Absolute path to local folder, dataset directory, or git repo (mounted read-only)."),
        context_files: z.array(z.string()).optional().describe("Optional list of files (relative to workspace_path or absolute) to pack into shared grounding."),
        reference_text: z.string().optional().describe("Optional extra shared context or notes."),
        providers: z.array(z.enum(["anthropic", "openai", "xai", "gemini"])).optional().describe("API providers to include (default: all enabled; includes gemini automatically when GEMINI_API_KEY is configured)."),
        include_native_gemini: z.boolean().optional().describe("Reserve a blinded seat for Antigravity's native Gemini subagent (automatically skipped when GEMINI_API_KEY is configured)."),
        run_reactions: z.boolean().optional().describe("Whether to run mumo-style blinded peer reactions (default: true)."),
        judge_provider: z.enum(["anthropic", "openai", "xai"]).optional().describe("Cross-vendor judge provider (non-Gemini)."),
      },
    },
    async (args) => {
      const { run, nativeGeminiSeat } = await createArenaRun({
        dataDir,
        store,
        title: args.title,
        task: args.task,
        rubric: args.rubric,
        mode: args.mode,
        workspacePath: args.workspace_path,
        contextFiles: args.context_files,
        referenceText: args.reference_text,
        providers: args.providers as ApiProviderId[] | undefined,
        includeNativeGemini: args.include_native_gemini,
        runReactions: args.run_reactions,
        judgeProvider: args.judge_provider as ApiProviderId | undefined,
      });

      const lines = [
        `Created Arena run \`${run.id}\` (${run.mode} mode, ${run.rounds[0].candidates.length} blinded seats).`,
        `Packed ${run.contextFiles.length} grounding file(s). Judge vendor: ${run.judgeProvider}.`,
      ];
      if (nativeGeminiSeat) {
        lines.push(
          `Native Gemini seat reserved: **${nativeGeminiSeat.label}** | isolated output dir: \`${nativeGeminiSeat.outputDir}\``,
          `Next: call \`arena_run_candidates(run_id="${run.id}")\` in parallel with spawning a native Gemini subagent on the exact organic task, then submit Gemini's result via \`arena_submit_candidate\`.`
        );
      } else {
        lines.push(
          `All seats are API-backed (zero Antigravity subagent quota).`,
          `Next: call \`arena_run_pipeline(run_id="${run.id}")\` + \`arena_open(run_id="${run.id}")\` to run Candidates -> Peer Reactions -> Cross-Vendor Judge in the background.`
        );
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: buildUiPayload(dataDir, store, run),
      };
    }
  );

  // 5. Phase B: Run API candidates in parallel (async with bounded initial wait to avoid MCP 3m timeouts)
  server.registerTool(
    "arena_run_candidates",
    {
      title: "Run API Candidates",
      description:
        "Phase B (Fan out): Launch all API candidates (Anthropic Claude, OpenAI GPT, xAI Grok) in parallel in the background. Waits up to wait_seconds (default 35, max 45) before returning; if still running, call arena_wait_run to keep waiting without hitting MCP timeouts.",
      inputSchema: {
        run_id: z.string().min(1),
        round_index: z.number().int().min(0).optional(),
        wait_seconds: z.number().int().min(0).max(45).optional().default(35),
      },
    },
    async ({ run_id, round_index, wait_seconds }) => {
      const resolved = resolveRunAndRound(run_id, round_index);
      if (!resolved.ok) {
        return { isError: true, content: [{ type: "text", text: resolved.error }] };
      }
      const { resolvedRoundIdx, jobKey } = resolved;

      let job = inflightJobs.get(jobKey);
      if (!job) {
        job = startTrackedJob(jobKey, "candidates", () =>
          executeApiCandidates({ dataDir, store, runId: run_id, roundIndex: resolvedRoundIdx })
        );
      }

      const waitMs = Math.min(45, Math.max(0, wait_seconds ?? 35)) * 1000;
      await waitWithTimeout(job.promise, waitMs);

      const stillRunning = inflightJobs.has(jobKey);
      const jobError = job.error ?? (!stillRunning ? recentJobErrors.get(jobKey) : undefined);
      if (!stillRunning && jobError) {
        recentJobErrors.delete(jobKey);
        return { isError: true, content: [{ type: "text", text: `Background job failed: ${jobError}` }] };
      }

      const run = store.loadRun(run_id);
      if (!run) return { isError: true, content: [{ type: "text", text: `Run not found: ${run_id}` }] };
      const header = stillRunning
        ? `Action: poll_again (API candidates still running — call arena_wait_run(run_id="${run_id}"))`
        : `Action: proceed (API candidates settled)`;
      return {
        content: [{ type: "text", text: `${header}\n\n${summarizeRunForModel(run)}` }],
        structuredContent: buildUiPayload(dataDir, store, run),
      };
    }
  );

  // 5b. Wait for in-flight background candidates (bounded 45s poll, mumo-style)
  server.registerTool(
    "arena_wait_run",
    {
      title: "Wait for Arena Candidates",
      description:
        "Block up to timeout_seconds (default 40, max 45) waiting for in-flight API candidates to finish, returning Action: poll_again or Action: proceed plus current per-seat status.",
      inputSchema: {
        run_id: z.string().min(1),
        round_index: z.number().int().min(0).optional(),
        timeout_seconds: z.number().int().min(1).max(45).optional().default(40),
      },
    },
    async ({ run_id, round_index, timeout_seconds }) => {
      const resolved = resolveRunAndRound(run_id, round_index);
      if (!resolved.ok) {
        return { isError: true, content: [{ type: "text", text: resolved.error }] };
      }
      const { jobKey } = resolved;

      const job = inflightJobs.get(jobKey);
      const waitMs = Math.min(45, Math.max(1, timeout_seconds ?? 40)) * 1000;
      if (job) {
        await waitWithTimeout(job.promise, waitMs);
      }

      const stillRunning = inflightJobs.has(jobKey);
      const jobError = job?.error ?? (!stillRunning ? recentJobErrors.get(jobKey) : undefined);
      if (!stillRunning && jobError) {
        recentJobErrors.delete(jobKey);
        return { isError: true, content: [{ type: "text", text: `Background job failed: ${jobError}` }] };
      }

      const run = store.loadRun(run_id);
      if (!run) return { isError: true, content: [{ type: "text", text: `Run not found: ${run_id}` }] };
      const header = stillRunning
        ? `Action: poll_again (still running — call arena_wait_run(run_id="${run_id}"))`
        : `Action: proceed (all API candidates settled)`;
      return {
        content: [{ type: "text", text: `${header}\n\n${summarizeRunForModel(run)}` }],
        structuredContent: buildUiPayload(dataDir, store, run),
      };
    }
  );

  // 5c. One-shot background pipeline (Candidates -> Peer Reactions -> Cross-Vendor Judge)
  server.registerTool(
    "arena_run_pipeline",
    {
      title: "Run Full Arena Pipeline",
      description:
        "Launch Candidates -> Blinded Peer Reactions -> Blinded Cross-Vendor Judge as a single background pipeline (ideal when GEMINI_API_KEY is configured so all 4 labs run off API credits). Returns immediately (or after wait_seconds) while the Model Arena side pane auto-refreshes live.",
      inputSchema: {
        run_id: z.string().min(1),
        round_index: z.number().int().min(0).optional(),
        wait_seconds: z.number().int().min(0).max(45).optional().default(10),
      },
    },
    async ({ run_id, round_index, wait_seconds }) => {
      const resolved = resolveRunAndRound(run_id, round_index);
      if (!resolved.ok) {
        return { isError: true, content: [{ type: "text", text: resolved.error }] };
      }
      const { resolvedRoundIdx, jobKey } = resolved;

      let job = inflightJobs.get(jobKey);
      if (!job) {
        job = startTrackedJob(jobKey, "pipeline", () =>
          executeFullPipeline({ dataDir, store, runId: run_id, roundIndex: resolvedRoundIdx })
        );
      } else if (job.kind === "candidates") {
        const existingJob = job;
        job = startTrackedJob(jobKey, "pipeline", async () => {
          const afterCandidates = await existingJob.promise;
          if (existingJob.error) {
            throw new Error(existingJob.error);
          }
          let currentRun = afterCandidates ?? store.loadRun(run_id);
          if (!currentRun) {
            throw new Error(`Run not found: ${run_id}`);
          }
          const currentRound = currentRun.rounds[resolvedRoundIdx];
          const completedCount =
            currentRound?.candidates.filter(
              (c) => c.status === "completed" && c.response.trim().length > 0
            ).length ?? 0;

          if (completedCount >= 2) {
            if (currentRun.runReactions) {
              currentRun = await executePeerReactions({
                dataDir,
                store,
                runId: run_id,
                roundIndex: resolvedRoundIdx,
              });
            }
            currentRun = await executeCrossJudge({
              dataDir,
              store,
              runId: run_id,
              roundIndex: resolvedRoundIdx,
            });
          }
          return currentRun;
        });
      }

      const waitMs = Math.min(45, Math.max(0, wait_seconds ?? 10)) * 1000;
      await waitWithTimeout(job.promise, waitMs);

      const stillRunning = inflightJobs.has(jobKey);
      const jobError = job.error ?? (!stillRunning ? recentJobErrors.get(jobKey) : undefined);
      if (!stillRunning && jobError) {
        recentJobErrors.delete(jobKey);
        return { isError: true, content: [{ type: "text", text: `Background job failed: ${jobError}` }] };
      }

      const run = store.loadRun(run_id);
      if (!run) return { isError: true, content: [{ type: "text", text: `Run not found: ${run_id}` }] };
      const header = stillRunning
        ? `Action: wait_timer (Full pipeline running in background — open Model Arena side pane to watch live, or schedule a single timer before calling arena_get_run(run_id="${run_id}"))`
        : `Action: proceed (Full pipeline complete)`;
      return {
        content: [{ type: "text", text: `${header}\n\n${summarizeRunForModel(run)}` }],
        structuredContent: buildUiPayload(dataDir, store, run),
      };
    }
  );

  // 6. Phase B: Submit native Gemini subagent candidate
  server.registerTool(
    "arena_submit_candidate",
    {
      title: "Submit Native Gemini Candidate",
      description:
        "Register Antigravity's native Gemini subagent output into its reserved blinded seat for the run.",
      inputSchema: {
        run_id: z.string().min(1),
        response: z.string().min(1).describe("The candidate's full deliverable response."),
        rationale: z.string().optional().describe("Optional separate Alternatives Considered rationale."),
        model_name: z.string().optional().describe("Display name of the Gemini model that ran."),
        round_index: z.number().int().min(0).optional(),
      },
    },
    async ({ run_id, response, rationale, model_name, round_index }) => {
      const run = submitNativeCandidate({
        store,
        runId: run_id,
        response,
        rationale,
        modelName: model_name,
        roundIndex: round_index,
      });
      return {
        content: [{ type: "text", text: summarizeRunForModel(run) }],
        structuredContent: buildUiPayload(dataDir, store, run),
      };
    }
  );

  // 7. Phase C1: Blinded Peer Reactions (mumo mechanic)
  server.registerTool(
    "arena_run_reactions",
    {
      title: "Run Peer Reactions",
      description:
        "Phase C1: Have completed API models read the other candidates under blinded labels and emit typed cross-model reactions (KEEP, EXPLORE, CHALLENGE, CORE, SHIFT), grouped into Contested / Open / Pivotal / Kept.",
      inputSchema: {
        run_id: z.string().min(1),
        round_index: z.number().int().min(0).optional(),
      },
    },
    async ({ run_id, round_index }) => {
      const run = await executePeerReactions({ dataDir, store, runId: run_id, roundIndex: round_index });
      return {
        content: [{ type: "text", text: summarizeRunForModel(run) }],
        structuredContent: buildUiPayload(dataDir, store, run),
      };
    }
  );

  // 8. Optional: submit native Gemini reactions
  server.registerTool(
    "arena_submit_reactions",
    {
      title: "Submit Native Peer Reactions",
      description:
        "Optionally add typed peer reactions (KEEP/EXPLORE/CHALLENGE/CORE/SHIFT) from the native Gemini seat onto other candidates' verbatim claims.",
      inputSchema: {
        run_id: z.string().min(1),
        from_label: z.string().min(1),
        reactions: z.array(
          z.object({
            targetLabel: z.string().min(1),
            type: z.enum(["KEEP", "EXPLORE", "CHALLENGE", "CORE", "SHIFT"]),
            quote: z.string().min(1),
            comment: z.string().min(1),
          })
        ),
        round_index: z.number().int().min(0).optional(),
      },
    },
    async ({ run_id, from_label, reactions, round_index }) => {
      const run = submitPeerReactions({
        store,
        runId: run_id,
        fromLabel: from_label,
        reactions,
        roundIndex: round_index,
      });
      return {
        content: [{ type: "text", text: summarizeRunForModel(run) }],
        structuredContent: buildUiPayload(dataDir, store, run),
      };
    }
  );

  // 9. Phase C2: Blinded Cross-Vendor Judge (pstack mechanic)
  server.registerTool(
    "arena_run_judge",
    {
      title: "Run Cross-Vendor Judge",
      description:
        "Phase C2: Run a blinded cross-vendor judge (non-Gemini) scoring all completed candidates (A-D) criterion-by-criterion against the hidden rubric and recommending a base plus top grafts.",
      inputSchema: {
        run_id: z.string().min(1),
        judge_provider: z.enum(["anthropic", "openai", "xai"]).optional(),
        round_index: z.number().int().min(0).optional(),
      },
    },
    async ({ run_id, judge_provider, round_index }) => {
      const run = await executeCrossJudge({
        dataDir,
        store,
        runId: run_id,
        judgeProvider: judge_provider as ApiProviderId | undefined,
        roundIndex: round_index,
      });
      return {
        content: [{ type: "text", text: summarizeRunForModel(run) }],
        structuredContent: buildUiPayload(dataDir, store, run),
      };
    }
  );

  // 10. Append Round 2+ with typed steering snippets
  server.registerTool(
    "arena_append_round",
    {
      title: "Append Steered Round",
      description:
        "Start a follow-up round on an existing Arena run, forwarding moderator-selected KEEP/EXPLORE/CHALLENGE/CORE/SHIFT snippets and a steering prompt to all seats.",
      inputSchema: {
        run_id: z.string().min(1),
        prompt: z.string().min(3),
        snippets: z
          .array(
            z.object({
              type: z.enum(["KEEP", "EXPLORE", "CHALLENGE", "CORE", "SHIFT"]),
              targetLabel: z.string().min(1),
              quote: z.string().min(1),
              comment: z.string().optional(),
            })
          )
          .default([]),
      },
    },
    async ({ run_id, prompt, snippets }) => {
      const { run, roundIndex, nativeGeminiSeat } = appendArenaRound({
        store,
        runId: run_id,
        prompt,
        snippets,
      });
      const note = nativeGeminiSeat
        ? `Round ${roundIndex + 1} queued. Native Gemini output dir: \`${nativeGeminiSeat.outputDir}\`. Call \`arena_run_candidates\` + native Gemini subagent in parallel.`
        : `Round ${roundIndex + 1} queued. Call \`arena_run_candidates(run_id="${run.id}", round_index=${roundIndex})\`.`;
      return {
        content: [{ type: "text", text: note }],
        structuredContent: buildUiPayload(dataDir, store, run),
      };
    }
  );

  // 11. Read run summary (default compact to protect coordinator context/quota; opt-in to full responses)
  server.registerTool(
    "arena_get_run",
    {
      title: "Get Arena Run",
      description:
        "Read the scorecard, claim map, judge verdict, and artifact paths for a run. Defaults to include_full_responses=false to keep coordinator context compact; pass include_full_responses=true or read individual response.md files when grafting.",
      inputSchema: {
        run_id: z.string().min(1),
        include_full_responses: z.boolean().optional().default(false),
      },
      _meta: INLINE_META,
    },
    async ({ run_id, include_full_responses }) => {
      const run = store.loadRun(run_id);
      if (!run) {
        return { isError: true, content: [{ type: "text", text: `Run not found: ${run_id}` }] };
      }
      const sections: string[] = [summarizeRunForModel(run)];
      const latest = run.rounds[run.rounds.length - 1];
      if (include_full_responses && latest) {
        sections.push("\n---\n## Full Candidate Deliverables");
        for (const c of latest.candidates) {
          const title = run.revealed ? `${c.label} (${c.provider}: ${c.model})` : c.label;
          sections.push(
            `### ${title}\nOutput dir: \`${c.outputDir}\`\n\n${c.response || "(no response)"}${
              c.rationale ? `\n\n${c.rationale}` : ""
            }`
          );
        }
      }
      return {
        content: [{ type: "text", text: sections.join("\n\n") }],
        structuredContent: buildUiPayload(dataDir, store, run),
      };
    }
  );

  // 12. List recent runs
  server.registerTool(
    "arena_list_runs",
    {
      title: "List Arena Runs",
      description: "List recent Model Arena runs with status, round counts, and estimated API cost.",
      inputSchema: { limit: z.number().int().min(1).max(50).optional() },
    },
    async ({ limit }) => {
      const runs = store.listRuns(limit ?? 20);
      const text = runs.length
        ? runs
            .map(
              (r) =>
                `- \`${r.id}\` — **${r.title}** (${r.mode}, ${r.status}, ${r.completedCandidates}/${r.candidateCount} seats, $${r.totalEstimatedCostUsd.toFixed(4)})`
            )
            .join("\n")
        : "No Arena runs recorded yet.";
      return { content: [{ type: "text", text }] };
    }
  );

  // =========================================================================
  // APP-ONLY TOOLS (invisible to the LLM — called directly by the side pane!)
  // =========================================================================

  server.registerTool(
    "app_get_state",
    {
      title: "App Get State",
      description: "Fetch full run payload, run list, provider status, and config for the UI.",
      inputSchema: { run_id: z.string().optional() },
      _meta: APP_ONLY_META,
    },
    async ({ run_id }) => {
      const run = run_id ? store.loadRun(run_id) : store.getLatestRun();
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          activeRunId: run?.id ?? null,
          activeRun: run,
          runs: store.listRuns(30),
          providers: getProviderStatuses(dataDir),
          config: loadConfig(dataDir),
          dotEnvPath: getDotEnvPath(dataDir),
        },
      };
    }
  );

  server.registerTool(
    "app_toggle_reveal",
    {
      title: "Toggle Blind Reveal",
      description: "Reveal or hide true model identities for a run.",
      inputSchema: { run_id: z.string().min(1), revealed: z.boolean() },
      _meta: APP_ONLY_META,
    },
    async ({ run_id, revealed }) => {
      const run = store.loadRun(run_id);
      if (!run) return { isError: true, content: [{ type: "text", text: "Run not found" }] };
      run.revealed = revealed;
      store.saveRun(run);
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: { activeRun: run },
      };
    }
  );

  server.registerTool(
    "app_save_keys",
    {
      title: "Save API Keys",
      description: "Save API keys directly to mode-0600 .env without exposing them to the model.",
      inputSchema: {
        anthropic: z.string().optional(),
        openai: z.string().optional(),
        xai: z.string().optional(),
        gemini: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = saveApiKeys(dataDir, args);
      return {
        content: [{ type: "text", text: "Keys updated." }],
        structuredContent: {
          saved: res.saved,
          cleared: res.cleared,
          providers: getProviderStatuses(dataDir),
        },
      };
    }
  );

  server.registerTool(
    "app_save_config",
    {
      title: "Save Arena Config",
      description: "Update default models, reasoning effort, judge provider, mode, and blinding settings.",
      inputSchema: {
        anthropicModel: z.string().optional(),
        openaiModel: z.string().optional(),
        xaiModel: z.string().optional(),
        geminiModel: z.string().optional(),
        anthropicEffort: z.enum(["none", "low", "medium", "high"]).optional(),
        openaiEffort: z.enum(["none", "low", "medium", "high"]).optional(),
        xaiEffort: z.enum(["none", "low", "medium", "high"]).optional(),
        geminiEffort: z.enum(["none", "low", "medium", "high"]).optional(),
        anthropicEnabled: z.boolean().optional(),
        openaiEnabled: z.boolean().optional(),
        xaiEnabled: z.boolean().optional(),
        geminiEnabled: z.boolean().optional(),
        includeNativeGemini: z.boolean().optional(),
        defaultJudgeProvider: z.enum(["anthropic", "openai", "xai"]).optional(),
        defaultMode: z.enum(["grounded", "tools"]).optional(),
        defaultRunReactions: z.boolean().optional(),
        blindByDefault: z.boolean().optional(),
        maxToolTurns: z.number().int().min(1).max(25).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const cur = loadConfig(dataDir);
      const next = saveConfig(dataDir, {
        providers: {
          anthropic: {
            ...cur.providers.anthropic,
            model: args.anthropicModel ?? cur.providers.anthropic.model,
            effort: args.anthropicEffort ?? cur.providers.anthropic.effort,
            enabled: args.anthropicEnabled ?? cur.providers.anthropic.enabled,
          },
          openai: {
            ...cur.providers.openai,
            model: args.openaiModel ?? cur.providers.openai.model,
            effort: args.openaiEffort ?? cur.providers.openai.effort,
            enabled: args.openaiEnabled ?? cur.providers.openai.enabled,
          },
          xai: {
            ...cur.providers.xai,
            model: args.xaiModel ?? cur.providers.xai.model,
            effort: args.xaiEffort ?? cur.providers.xai.effort,
            enabled: args.xaiEnabled ?? cur.providers.xai.enabled,
          },
          gemini: {
            ...cur.providers.gemini,
            model: args.geminiModel ?? cur.providers.gemini.model,
            effort: args.geminiEffort ?? cur.providers.gemini.effort,
            enabled: args.geminiEnabled ?? cur.providers.gemini.enabled,
          },
        },
        includeNativeGemini: args.includeNativeGemini ?? cur.includeNativeGemini,
        defaultJudgeProvider: (args.defaultJudgeProvider as ApiProviderId | undefined) ?? cur.defaultJudgeProvider,
        defaultMode: args.defaultMode ?? cur.defaultMode,
        defaultRunReactions: args.defaultRunReactions ?? cur.defaultRunReactions,
        blindByDefault: args.blindByDefault ?? cur.blindByDefault,
        maxToolTurns: args.maxToolTurns ?? cur.maxToolTurns,
      });
      return {
        content: [{ type: "text", text: "Config saved." }],
        structuredContent: {
          config: next,
          providers: getProviderStatuses(dataDir),
        },
      };
    }
  );

  server.registerTool(
    "app_detect_models",
    {
      title: "Detect Live Provider Models",
      description: "Query Anthropic, OpenAI, xAI, and Google Gemini model endpoints to list available model slugs.",
      inputSchema: { force_refresh: z.boolean().optional() },
      _meta: APP_ONLY_META,
    },
    async ({ force_refresh }) => {
      const [anthropic, openai, xai, gemini] = await Promise.all([
        discoverProviderModels(dataDir, "anthropic", Boolean(force_refresh)),
        discoverProviderModels(dataDir, "openai", Boolean(force_refresh)),
        discoverProviderModels(dataDir, "xai", Boolean(force_refresh)),
        discoverProviderModels(dataDir, "gemini", Boolean(force_refresh)),
      ]);
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: { anthropic, openai, xai, gemini },
      };
    }
  );

  server.registerTool(
    "app_run_reactions",
    {
      title: "App Run Reactions",
      description: "Trigger blinded peer reactions from the side pane.",
      inputSchema: { run_id: z.string().min(1) },
      _meta: APP_ONLY_META,
    },
    async ({ run_id }) => {
      const run = await executePeerReactions({ dataDir, store, runId: run_id });
      return { content: [{ type: "text", text: "ok" }], structuredContent: { activeRun: run } };
    }
  );

  server.registerTool(
    "app_run_judge",
    {
      title: "App Run Judge",
      description: "Trigger blinded cross-vendor judge from the side pane.",
      inputSchema: { run_id: z.string().min(1) },
      _meta: APP_ONLY_META,
    },
    async ({ run_id }) => {
      const run = await executeCrossJudge({ dataDir, store, runId: run_id });
      return { content: [{ type: "text", text: "ok" }], structuredContent: { activeRun: run } };
    }
  );

  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cliDataDir = parseCliFlag("data_dir");
  const server = createArenaServer(cliDataDir);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
