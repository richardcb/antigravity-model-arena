import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { addUsage, DEFAULT_CONFIG, ENV_VAR_BY_PROVIDER, getApiKey, loadConfig, zeroUsage } from "./config.js";
import { runProviderCompletion } from "./providers.js";
import { RunStore } from "./storage.js";
import { configureSandbox } from "./sandbox.js";
import { listCandidateArtifacts, packGroundingFiles, writeFileExclusive } from "./workspace-tools.js";
import type {
  ApiProviderId,
  ArenaMode,
  ArenaRound,
  ArenaRun,
  CandidateResult,
  ClaimGroupBucket,
  ClaimMapEntry,
  JudgeCandidateScore,
  JudgeGraftSuggestion,
  JudgeVerdict,
  PeerReaction,
  ProviderId,
  ReactionType,
  ReasoningEffort,
  RubricCriterion,
  SteeringSnippet,
} from "../shared/types.js";

const LABELS = ["Candidate A", "Candidate B", "Candidate C", "Candidate D", "Candidate E", "Candidate F"];

export const PEER_REACTION_SLICE_LIMIT = 16_000;
export const JUDGE_CANDIDATE_SLICE_LIMIT = 24_000;
export const JUDGE_REASONING_EFFORT: ReasoningEffort = "medium";
export const DEFAULT_PHASE_DEADLINE_MS = 150_000;

const REACTION_STRENGTH: Record<ReactionType, number> = {
  CHALLENGE: 5,
  EXPLORE: 4,
  CORE: 3,
  SHIFT: 2,
  KEEP: 1,
};

const REACTION_TO_BUCKET: Record<ReactionType, ClaimGroupBucket> = {
  CHALLENGE: "Contested",
  EXPLORE: "Open",
  CORE: "Pivotal",
  SHIFT: "Pivotal",
  KEEP: "Kept",
};

const BUCKET_ORDER: Record<ClaimGroupBucket, number> = {
  Contested: 0,
  Open: 1,
  Pivotal: 2,
  Kept: 3,
};

/**
 * Tells the sandbox which directory holds keys and run state (never readable by
 * model-written code) and which secret values must never be echoed to a model.
 */
export function applySandboxPolicy(dataDir: string, allowUnsandboxedPython: boolean): void {
  const secretValues: string[] = [];
  for (const provider of Object.keys(ENV_VAR_BY_PROVIDER) as ApiProviderId[]) {
    const key = getApiKey(dataDir, provider).key;
    if (key) secretValues.push(key);
  }
  configureSandbox({ allowUnsandboxedPython, protectedReadPaths: [dataDir], secretValues });
}

export function shuffleArray<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function findBalancedJson(text: string, openChar: "{" | "[", closeChar: "}" | "]"): unknown | undefined {
  for (let start = text.indexOf(openChar); start >= 0; start = text.indexOf(openChar, start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === openChar) {
        depth++;
      } else if (ch === closeChar) {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(text.slice(start, i + 1));
          } catch {
            break;
          }
        }
      }
    }
  }
  return undefined;
}

export function extractJsonBlock(raw: string): unknown {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Look for closed fenced ```json ... ``` blocks first
    for (const fence of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
      try {
        return JSON.parse(fence[1].trim());
      } catch {
        // continue
      }
    }
    // Strip unclosed leading code fence if model truncated or omitted closing ticks
    const withoutOpenFence = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
    if (withoutOpenFence !== trimmed) {
      try {
        return JSON.parse(withoutOpenFence);
      } catch {
        // continue
      }
    }
    // Scan for balanced { ... } or [ ... ] ignoring braces inside strings or trailing prose
    const objCandidate = findBalancedJson(trimmed, "{", "}");
    if (objCandidate !== undefined) return objCandidate;
    const arrCandidate = findBalancedJson(trimmed, "[", "]");
    if (arrCandidate !== undefined) return arrCandidate;

    // Last-resort slice fallback
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        // continue
      }
    }
    throw new Error("Could not parse JSON from model response");
  }
}

export function splitResponseAndRationale(raw: string): { response: string; rationale: string } {
  const marker = raw.match(/\n##\s+Alternatives\s+Considered\b[\s\S]*$/i);
  if (marker && marker.index !== undefined) {
    return {
      response: raw.slice(0, marker.index).trim(),
      rationale: raw.slice(marker.index).trim(),
    };
  }
  return { response: raw.trim(), rationale: "" };
}

/**
 * Groups peer reactions by normalized claim quote into mumo-style buckets:
 * Contested (CHALLENGE) -> Open (EXPLORE) -> Pivotal (CORE/SHIFT) -> Kept (KEEP).
 */
export function buildClaimMap(reactions: PeerReaction[]): ClaimMapEntry[] {
  const byKey = new Map<string, ClaimMapEntry>();

  for (const r of reactions) {
    if (!r.quote?.trim()) continue;
    const normQuote = r.quote.trim().replace(/\s+/g, " ");
    const key = `${r.targetLabel}::${normQuote.toLowerCase().slice(0, 120)}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        id: `claim_${byKey.size + 1}`,
        bucket: REACTION_TO_BUCKET[r.type],
        strongestReaction: r.type,
        originatorLabel: r.targetLabel,
        quote: normQuote,
        reactions: [{ fromLabel: r.fromLabel, type: r.type, comment: r.comment }],
      });
    } else {
      existing.reactions.push({ fromLabel: r.fromLabel, type: r.type, comment: r.comment });
      if (REACTION_STRENGTH[r.type] > REACTION_STRENGTH[existing.strongestReaction]) {
        existing.strongestReaction = r.type;
        existing.bucket = REACTION_TO_BUCKET[r.type];
      }
    }
  }

  return Array.from(byKey.values()).sort((a, b) => {
    const bucketDiff = BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket];
    if (bucketDiff !== 0) return bucketDiff;
    const strengthDiff = REACTION_STRENGTH[b.strongestReaction] - REACTION_STRENGTH[a.strongestReaction];
    if (strengthDiff !== 0) return strengthDiff;
    return b.reactions.length - a.reactions.length;
  });
}

/**
 * Builds an organic, leak-free candidate prompt.
 * Never mentions arena, evaluation, rubrics, judges, or competing models.
 */
export function buildCandidatePrompts(opts: {
  run: ArenaRun;
  round: ArenaRound;
  packedGrounding: string;
  maxToolTurns?: number;
}): { systemPrompt: string; userPrompt: string } {
  const { run, round, packedGrounding } = opts;
  const toolTurnBudget = Math.max(0, (opts.maxToolTurns ?? DEFAULT_CONFIG.maxToolTurns) - 1);

  const modeGuidance =
    run.mode === "tools"
      ? `\nYou have read-only tools to explore the workspace folder (${run.workspacePath ?? "none"}) and run Python scripts for quantitative analysis of CSV/JSON/Excel/PDF files. Start with inspect_workspace, use read_file (not run_python) for source code/SQL/YAML/markdown, use run_python (not read_file) for CSV/TSV tables, and batch data inspection and calculations into ONE comprehensive run_python script (you have at most ${toolTurnBudget} tool turns before final synthesis). On tool-calling turns, emit ONLY the tool call—write zero draft prose, commentary, or preliminary tables until your final response turn. In your first run_python pass, audit integrity (row counts, duplicate IDs/rows, missing/anomalous values, date/status shifts) before aggregating; report exact unrounded Python figures (keep decimals) and distinguish temporal correlation from causation. Use write_artifact ONLY for standalone generated deliverables (e.g., code files, CSVs, scripts) — do NOT duplicate your final markdown report into write_artifact (your final response is saved automatically), and never attempt to modify source files. Keep your final response crisp, complete, and executive-ready (~900-1,400 words / <=7,500 chars) without repeating raw tool dumps, preserving exact figures, summary tables, risks, tradeoffs, verified file paths/row counts, and \`## Alternatives Considered\`.`
      : `\nKeep your response crisp, complete, and executive-ready (~1,000-1,600 words / <=10,000 chars). Prioritize exact reconciled numbers, clause/source citations, concrete recommendations, risks, tradeoffs, and \`## Alternatives Considered\` over verbose repetition or raw excerpt dumps.`;

  const systemPrompt = [
    "You are an expert collaborator producing a thorough, concrete deliverable for the user.",
    "Take a clear position, surface real tradeoffs and edge cases, and keep the work practical and verifiable.",
    modeGuidance,
    "At the end of your response, include a short `## Alternatives Considered` section naming 2-3 alternatives you considered and why you rejected them.",
  ]
    .filter(Boolean)
    .join("\n");

  const parts: string[] = [round.prompt];

  if (run.referenceText.trim()) {
    parts.push(`## Shared Context\n\n${run.referenceText.trim()}`);
  }
  if (packedGrounding.trim()) {
    parts.push(`## Grounding Files\n\n${packedGrounding}`);
  }

  if (round.roundIndex > 0) {
    const prev = run.rounds[round.roundIndex - 1];
    const snippetLines = round.steeringSnippets.map(
      (s) =>
        `- [${s.type}] On ${s.targetLabel}'s claim: "${s.quote}"${s.comment ? ` — User note: ${s.comment}` : ""}`
    );
    if (snippetLines.length) {
      parts.push(
        `## Prior Points & Steering Signals\nThe user highlighted these points from the earlier draft:\n${snippetLines.join("\n")}`
      );
    }
    if (prev) {
      const priorSummary = prev.candidates
        .filter((c) => c.status === "completed")
        .map((c) => `### Prior Draft (${c.label})\n${c.response.slice(0, 3500)}`)
        .join("\n\n");
      if (priorSummary) {
        parts.push(`## Previous Round Context\n${priorSummary}`);
      }
    }
  }

  return { systemPrompt, userPrompt: parts.join("\n\n---\n\n") };
}

export async function createArenaRun(opts: {
  dataDir: string;
  store: RunStore;
  title: string;
  task: string;
  rubric: Array<{ name: string; description: string }>;
  mode?: ArenaMode;
  workspacePath?: string;
  contextFiles?: string[];
  referenceText?: string;
  providers?: ApiProviderId[];
  includeNativeGemini?: boolean;
  runReactions?: boolean;
  judgeProvider?: ApiProviderId;
}): Promise<{ run: ArenaRun; packedGrounding: string; nativeGeminiSeat: CandidateResult | null }> {
  const cfg = loadConfig(opts.dataDir);
  const mode = opts.mode ?? cfg.defaultMode;
  const workspacePath = opts.workspacePath ? path.resolve(opts.workspacePath) : null;
  const runReactions = opts.runReactions ?? cfg.defaultRunReactions;
  const hasGeminiApiKey = getApiKey(opts.dataDir, "gemini").key !== null && cfg.providers.gemini.enabled;
  const defaultApiProviders = hasGeminiApiKey
    ? (["anthropic", "openai", "xai", "gemini"] as ApiProviderId[])
    : (["anthropic", "openai", "xai"] as ApiProviderId[]);
  const activeApiProviders = opts.providers
    ? opts.providers
    : defaultApiProviders.filter((p) => cfg.providers[p].enabled);

  // If Gemini API key is active in the roster, don't duplicate it with a native Antigravity subagent
  const includeNativeGemini =
    activeApiProviders.includes("gemini")
      ? false
      : (opts.includeNativeGemini ?? cfg.includeNativeGemini);

  // Pick a cross-vendor judge (never Gemini since Antigravity coordinator is Gemini)
  const preferredJudge = opts.judgeProvider ?? cfg.defaultJudgeProvider;
  const judgeOrder: ApiProviderId[] = [preferredJudge, "anthropic", "openai", "xai"];
  const judgeProvider =
    judgeOrder.find((p) => p !== "gemini" && getApiKey(opts.dataDir, p).key !== null) ?? "anthropic";

  applySandboxPolicy(opts.dataDir, cfg.allowUnsandboxedPython === true);
  const { files, packedText } = await packGroundingFiles(workspacePath, opts.contextFiles ?? []);
  const runId = opts.store.generateRunId(opts.title);

  const seats: Array<{ provider: ProviderId; model: string }> = activeApiProviders.map((p) => ({
    provider: p,
    model: cfg.providers[p].model,
  }));
  if (includeNativeGemini) {
    seats.push({ provider: "gemini-native", model: "Antigravity Gemini (native)" });
  }

  // Randomize order before assigning blinded labels A..D so label never leaks vendor!
  const shuffledSeats = shuffleArray(seats);
  const candidates: CandidateResult[] = shuffledSeats.map((seat, idx) => {
    const label = LABELS[idx] ?? `Candidate ${idx + 1}`;
    const outputDir = opts.store.getCandidateDir(runId, label);
    return {
      label,
      order: idx,
      provider: seat.provider,
      model: seat.model,
      status: "pending",
      outputDir,
      response: "",
      rationale: "",
      artifacts: [],
      toolTrace: [],
      usage: zeroUsage(),
      durationMs: 0,
    };
  });

  const rubric: RubricCriterion[] = opts.rubric.map((r, i) => ({
    id: `c${i + 1}`,
    name: r.name,
    description: r.description,
  }));

  const now = new Date().toISOString();
  const round: ArenaRound = {
    roundIndex: 0,
    prompt: opts.task,
    steeringSnippets: [],
    createdAt: now,
    candidates,
    reactions: [],
    claimMap: [],
    judgeVerdict: null,
    reactionUsage: zeroUsage(),
  };

  const run: ArenaRun = {
    id: runId,
    title: opts.title,
    createdAt: now,
    updatedAt: now,
    mode,
    workspacePath,
    contextFiles: files,
    referenceText: opts.referenceText ?? "",
    rubric,
    includeNativeGemini,
    runReactions,
    judgeProvider,
    revealed: !cfg.blindByDefault,
    status: "framing",
    rounds: [round],
    totalEstimatedCostUsd: 0,
  };

  opts.store.saveRun(run);
  // Save packed grounding alongside run for subsequent rounds / inspection
  if (packedText) {
    fs.writeFileSync(path.join(opts.store.getRunDir(runId), "grounding.txt"), packedText, "utf8");
  }

  const nativeGeminiSeat = candidates.find((c) => c.provider === "gemini-native") ?? null;
  return { run, packedGrounding: packedText, nativeGeminiSeat };
}

export function loadSavedGrounding(store: RunStore, runId: string): string {
  const p = path.join(store.getRunDir(runId), "grounding.txt");
  if (!fs.existsSync(p)) return "";
  return fs.readFileSync(p, "utf8");
}

/**
 * Fans out all API candidates (Anthropic, OpenAI, xAI) in parallel for the latest round.
 */
export async function executeApiCandidates(opts: {
  dataDir: string;
  store: RunStore;
  runId: string;
  roundIndex?: number;
}): Promise<ArenaRun> {
  const run = opts.store.loadRun(opts.runId);
  if (!run) throw new Error(`Run not found: ${opts.runId}`);
  const cfg = loadConfig(opts.dataDir);
  const roundIdx = opts.roundIndex ?? run.rounds.length - 1;
  const round = run.rounds[roundIdx];
  if (!round) throw new Error(`Round ${roundIdx} not found`);

  applySandboxPolicy(opts.dataDir, cfg.allowUnsandboxedPython === true);

  const packedGrounding = loadSavedGrounding(opts.store, run.id);
  const { systemPrompt, userPrompt } = buildCandidatePrompts({
    run,
    round,
    packedGrounding,
    maxToolTurns: cfg.maxToolTurns,
  });

  const apiCandidates = round.candidates.filter(
    (c): c is CandidateResult & { provider: ApiProviderId } => c.provider !== "gemini-native"
  );

  const raceStartedIso = new Date().toISOString();
  run.status = "running_candidates";
  round.raceStartedAt = raceStartedIso;
  for (const c of apiCandidates) {
    c.status = "running";
    c.startedAt = raceStartedIso;
    c.completedAt = undefined;
    c.finishOrder = undefined;
  }
  const nativeSeat = round.candidates.find((c) => c.provider === "gemini-native");
  if (nativeSeat && nativeSeat.status === "pending" && !nativeSeat.startedAt) {
    nativeSeat.startedAt = raceStartedIso;
  }
  opts.store.saveRun(run);

  await Promise.all(
    apiCandidates.map(async (candidate) => {
      const started = Date.now();
      try {
        const providerCfg = cfg.providers[candidate.provider];
        const res = await runProviderCompletion({
          dataDir: opts.dataDir,
          provider: candidate.provider,
          model: candidate.model,
          effort: providerCfg.effort,
          systemPrompt,
          userPrompt,
          maxTokens: providerCfg.maxTokens ?? DEFAULT_CONFIG.providers[candidate.provider].maxTokens ?? 24576,
          temperature: providerCfg.temperature,
          toolsEnabled: run.mode === "tools",
          workspacePath: run.workspacePath,
          outputDir: candidate.outputDir,
          maxToolTurns: cfg.maxToolTurns,
          pythonTimeoutMs: cfg.pythonTimeoutMs,
          onTurnProgress: (info) => {
            const curRun = opts.store.loadRun(opts.runId);
            const curSlot = curRun?.rounds[roundIdx]?.candidates.find((c) => c.label === candidate.label);
            if (curRun && curSlot && curSlot.status === "running") {
              curSlot.model = info.modelUsed;
              curSlot.usage = info.usage;
              curSlot.toolTrace = info.toolTrace;
              curSlot.turnMetrics = info.turnMetrics;
              curSlot.durationMs = info.durationMs;
              opts.store.saveRun(curRun);
            }
          },
        });

        const { response, rationale } = splitResponseAndRationale(res.text);
        candidate.model = res.modelUsed;
        candidate.response = response;
        candidate.rationale = rationale;
        candidate.usage = res.usage;
        candidate.toolTrace = res.toolTrace;
        candidate.turnMetrics = res.turnMetrics;
        candidate.stopReason = res.stopReason;
        candidate.durationMs = res.durationMs;
        candidate.completedAt = new Date().toISOString();
        candidate.status = "completed";
        candidate.error = undefined;

        // Write primary response.md into the candidate output dir for side-pane viewing.
        // The candidate could write to this directory, so never follow whatever it left
        // at this name (symlink, hard link, named pipe).
        writeFileExclusive(path.join(candidate.outputDir, "response.md"), res.text);
        candidate.artifacts = listCandidateArtifacts(candidate.outputDir);
      } catch (err) {
        candidate.status = "failed";
        candidate.durationMs = Date.now() - started;
        candidate.completedAt = new Date().toISOString();
        candidate.error = err instanceof Error ? err.message : String(err);
      }
      // Reload latest run from disk before saving so concurrent updates & onTurnProgress usage are never clobbered
      const latestRun = opts.store.loadRun(opts.runId) ?? run;
      const latestRound = latestRun.rounds[roundIdx];
      const slot = latestRound?.candidates.find((c) => c.label === candidate.label);
      if (slot) {
        if (candidate.status === "failed") {
          slot.status = "failed";
          slot.durationMs = candidate.durationMs;
          slot.completedAt = candidate.completedAt;
          slot.error = candidate.error;
          slot.artifacts = listCandidateArtifacts(slot.outputDir);
        } else {
          const existingMaxOrder = latestRound.candidates.reduce(
            (max, c) => (typeof c.finishOrder === "number" && c.finishOrder > max ? c.finishOrder : max),
            0
          );
          candidate.finishOrder = existingMaxOrder + 1;
          Object.assign(slot, candidate);
        }
      }
      opts.store.saveRun(latestRun);
    })
  );

  const finalRun = opts.store.loadRun(opts.runId) ?? run;
  const finalRound = finalRun.rounds[roundIdx];
  const pendingNative = finalRound.candidates.some(
    (c) => c.provider === "gemini-native" && c.status !== "completed"
  );
  finalRun.status = pendingNative ? "awaiting_native_gemini" : "ready";
  opts.store.saveRun(finalRun);
  return finalRun;
}

export function submitNativeCandidate(opts: {
  store: RunStore;
  runId: string;
  response: string;
  rationale?: string;
  modelName?: string;
  roundIndex?: number;
}): ArenaRun {
  const run = opts.store.loadRun(opts.runId);
  if (!run) throw new Error(`Run not found: ${opts.runId}`);
  const roundIdx = opts.roundIndex ?? run.rounds.length - 1;
  const round = run.rounds[roundIdx];
  if (!round) throw new Error(`Round ${roundIdx} not found`);

  const seat = round.candidates.find((c) => c.provider === "gemini-native");
  if (!seat) throw new Error("This run does not have a native Gemini seat.");

  const split = splitResponseAndRationale(opts.response);
  seat.response = split.response;
  seat.rationale = opts.rationale?.trim() || split.rationale;
  if (opts.modelName) seat.model = opts.modelName;
  seat.status = "completed";
  seat.error = undefined;
  seat.completedAt = new Date().toISOString();
  if (!seat.durationMs) {
    const startRef = seat.startedAt ?? round.raceStartedAt ?? round.createdAt;
    const elapsed = Date.now() - Date.parse(startRef);
    if (Number.isFinite(elapsed) && elapsed > 0) seat.durationMs = elapsed;
  }
  if (typeof seat.finishOrder !== "number") {
    const existingMaxOrder = round.candidates.reduce(
      (max, c) => (typeof c.finishOrder === "number" && c.finishOrder > max ? c.finishOrder : max),
      0
    );
    seat.finishOrder = existingMaxOrder + 1;
  }

  const fullText = seat.rationale && !opts.response.includes(seat.rationale)
    ? `${seat.response}\n\n## Alternatives Considered\n\n${seat.rationale}`
    : opts.response;
  writeFileExclusive(path.join(seat.outputDir, "response.md"), fullText);
  seat.artifacts = listCandidateArtifacts(seat.outputDir);

  const anyStillRunning = round.candidates.some((c) => c.status === "running");
  if (!anyStillRunning) run.status = "ready";
  opts.store.saveRun(run);
  return run;
}

const VALID_REACTION_TYPES = new Set<ReactionType>(["KEEP", "EXPLORE", "CHALLENGE", "CORE", "SHIFT"]);

/**
 * Maps each vendor seat to a fast same-vendor sibling model and reasoning effort for peer reactions,
 * preserving cross-model blindness while cutting reaction latency and thinking-token overhead.
 */
export function resolveReactionTarget(
  provider: ProviderId,
  primaryModel: string
): { model: string; effort: ReasoningEffort } {
  switch (provider) {
    case "anthropic":
      return { model: "claude-sonnet-5-5", effort: "none" };
    case "openai":
      return { model: "gpt-6.1-terra", effort: "low" };
    case "xai":
      return { model: "grok-4.20-0309-non-reasoning", effort: "none" };
    case "gemini":
      return { model: "gemini-3.8-flash", effort: "low" };
    default:
      return { model: primaryModel, effort: "low" };
  }
}

export function formatClippedExcerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n\n[clipped by harness at ${limit} of ${text.length} chars — review display limit only, NOT candidate truncation]`;
}

export function formatPeerReactionCandidatesBlock(peers: CandidateResult[]): string {
  return peers
    .map((p) => `### ${p.label}\n${formatClippedExcerpt(p.response, PEER_REACTION_SLICE_LIMIT)}`)
    .join("\n\n---\n\n");
}

/**
 * Runs mumo-style blinded peer reactions in parallel across completed API models.
 * Each model sees ONLY the other candidates under blinded labels (Candidate A..D).
 */
export async function executePeerReactions(opts: {
  dataDir: string;
  store: RunStore;
  runId: string;
  roundIndex?: number;
  deadlineMs?: number;
}): Promise<ArenaRun> {
  const run = opts.store.loadRun(opts.runId);
  if (!run) throw new Error(`Run not found: ${opts.runId}`);
  const roundIdx = opts.roundIndex ?? run.rounds.length - 1;
  const round = run.rounds[roundIdx];
  if (!round) throw new Error(`Round ${roundIdx} not found`);

  const completed = round.candidates.filter((c) => c.status === "completed" && c.response.trim().length > 0);
  if (completed.length < 2) {
    throw new Error("Need at least 2 completed candidates to run peer reactions.");
  }

  run.status = "running_reactions";
  opts.store.saveRun(run);

  const reactors = completed.filter(
    (c): c is CandidateResult & { provider: ApiProviderId } => c.provider !== "gemini-native"
  );

  const systemPrompt = `You are reviewing peer proposals on the same task. Select 3 to 6 high-signal verbatim quotes from the OTHER candidates and tag each with one reaction type:
- CHALLENGE: "I'm not sold on this — it has a flaw, blind spot, or hidden risk."
- EXPLORE: "This needs deeper investigation or verification before committing."
- CORE: "This is the pivotal constraint or decision that everything else hinges on."
- SHIFT: "This changed my own view or caught something I missed."
- KEEP: "Strong idea worth preserving."

Rules:
- React ONLY to other candidates (never quote yourself).
- Quotes must be verbatim excerpts (1-2 sentences, <= 220 chars).
- Prioritize substantive disagreements (CHALLENGE, EXPLORE, CORE, SHIFT) over polite praise.
- If a candidate excerpt ends with a "[clipped by harness ...]" notice, that is a review display cap — do NOT challenge or flag that candidate as truncated or incomplete.
- Return STRICT JSON ONLY:
{"reactions":[{"targetLabel":"Candidate B","type":"CHALLENGE","quote":"...","comment":"concise 1-2 sentence explanation"}]}`;

  const phaseSignal = AbortSignal.timeout(opts.deadlineMs ?? DEFAULT_PHASE_DEADLINE_MS);
  const apiCollected: PeerReaction[] = [];
  let reactionUsage = zeroUsage();
  const reactionErrors: Record<string, string> = {};
  const started = Date.now();

  await Promise.all(
    reactors.map(async (reactor) => {
      const peers = completed.filter((c) => c.label !== reactor.label);
      const peerText = formatPeerReactionCandidatesBlock(peers);
      const userPrompt = `Task:\n${round.prompt}\n\nYour own label is ${reactor.label}. Here are the other candidates' responses:\n\n${peerText}\n\nReturn your peer reactions as strict JSON matching the requested schema.`;
      const target = resolveReactionTarget(reactor.provider, reactor.model);
      const validPeerLabels = new Set(peers.map((p) => p.label));

      const attemptReactions = async (model: string, effort: ReasoningEffort): Promise<PeerReaction[]> => {
        const completion = await runProviderCompletion({
          dataDir: opts.dataDir,
          provider: reactor.provider,
          model,
          effort,
          systemPrompt,
          userPrompt,
          maxTokens: 4096,
          jsonMode: true,
          signal: phaseSignal,
        });
        reactionUsage = addUsage(reactionUsage, completion.usage);

        const parsed = extractJsonBlock(completion.text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Reaction response JSON must be an object");
        }
        const rawReactions = (parsed as { reactions?: unknown }).reactions;
        if (!Array.isArray(rawReactions)) {
          throw new Error("Reaction response JSON must contain a reactions array");
        }

        const extracted: PeerReaction[] = [];
        for (const rawItem of rawReactions) {
          if (!rawItem || typeof rawItem !== "object") continue;
          const item = rawItem as {
            targetLabel?: unknown;
            type?: unknown;
            quote?: unknown;
            comment?: unknown;
          };
          const type = String(item.type ?? "").toUpperCase() as ReactionType;
          const targetLabel = String(item.targetLabel ?? "").trim();
          const quote = String(item.quote ?? "").trim();
          const comment = String(item.comment ?? "").trim();
          if (!VALID_REACTION_TYPES.has(type)) continue;
          if (!validPeerLabels.has(targetLabel)) continue;
          if (!quote) continue;
          extracted.push({
            id: `rx_${crypto.randomBytes(3).toString("hex")}`,
            fromLabel: reactor.label,
            targetLabel,
            type,
            quote: quote.slice(0, 300),
            comment: comment.slice(0, 400),
          });
        }

        if (extracted.length === 0) {
          throw new Error("Reaction response contained no valid reactions");
        }
        return extracted;
      };

      try {
        let extracted: PeerReaction[];
        try {
          extracted = await attemptReactions(target.model, target.effort);
        } catch (primaryErr) {
          if (phaseSignal.aborted || target.model === reactor.model) {
            throw primaryErr;
          }
          console.error(
            "[arena] fast reaction model failed, falling back to primary",
            reactor.label,
            target.model,
            primaryErr
          );
          extracted = await attemptReactions(
            reactor.model,
            reactor.provider === "anthropic" ? "none" : "low"
          );
        }
        apiCollected.push(...extracted);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[arena] reaction failed", reactor.label, target.model, err);
        reactionErrors[reactor.label] = message;
      }
    })
  );

  // Reload latest run from disk so concurrent updates (e.g. reveal toggle or manual native reactions) are never clobbered
  const latestRun = opts.store.loadRun(opts.runId) ?? run;
  const latestRound = latestRun.rounds[roundIdx] ?? round;
  const apiReactorLabels = new Set(reactors.map((r) => r.label));
  const mergedReactions: PeerReaction[] = [
    ...latestRound.reactions.filter((r) => !apiReactorLabels.has(r.fromLabel)),
    ...apiCollected,
  ];

  latestRound.reactions = mergedReactions;
  latestRound.claimMap = buildClaimMap(mergedReactions);
  latestRound.reactionUsage = addUsage(latestRound.reactionUsage, reactionUsage);
  latestRound.reactionDurationMs = Date.now() - started;
  latestRound.reactionErrors = Object.keys(reactionErrors).length > 0 ? reactionErrors : undefined;
  latestRun.status = "ready";
  opts.store.saveRun(latestRun);
  return latestRun;
}

export function submitPeerReactions(opts: {
  store: RunStore;
  runId: string;
  fromLabel: string;
  reactions: Array<{ targetLabel: string; type: ReactionType; quote: string; comment: string }>;
  roundIndex?: number;
}): ArenaRun {
  const run = opts.store.loadRun(opts.runId);
  if (!run) throw new Error(`Run not found: ${opts.runId}`);
  const roundIdx = opts.roundIndex ?? run.rounds.length - 1;
  const round = run.rounds[roundIdx];
  if (!round) throw new Error(`Round ${roundIdx} not found`);

  for (const r of opts.reactions) {
    if (r.targetLabel === opts.fromLabel) continue;
    round.reactions.push({
      id: `rx_${crypto.randomBytes(3).toString("hex")}`,
      fromLabel: opts.fromLabel,
      targetLabel: r.targetLabel,
      type: r.type,
      quote: r.quote.trim().slice(0, 300),
      comment: r.comment.trim().slice(0, 400),
    });
  }
  round.claimMap = buildClaimMap(round.reactions);
  opts.store.saveRun(run);
  return run;
}

export function formatJudgeCandidatesBlock(completed: CandidateResult[]): string {
  return completed
    .map((c) => {
      const artifactList = c.artifacts.length
        ? `\nArtifacts written: ${c.artifacts.map((a) => a.filename).join(", ")}`
        : "";
      return `## ${c.label}${artifactList}\n\n${formatClippedExcerpt(c.response, JUDGE_CANDIDATE_SLICE_LIMIT)}${
        c.rationale ? `\n\n${c.rationale.slice(0, 2000)}` : ""
      }`;
    })
    .join("\n\n====================\n\n");
}

/**
 * Ensures Judge recommendedBaseLabel stays consistent with the highest total rubric score
 * unless an explicit, substantive disqualifier is cited for the higher-scoring candidate(s).
 */
export function resolveRecommendedBaseLabel(opts: {
  requestedLabel?: string;
  disqualifier?: string;
  candidateScores: JudgeCandidateScore[];
  completedLabels: string[];
}): { recommendedBaseLabel: string; baseOverrideDisqualifier?: string } {
  const validLabels = new Set(opts.completedLabels);
  const scored = opts.candidateScores.filter((cs) => validLabels.has(cs.label));
  if (!scored.length) {
    const fallback =
      opts.requestedLabel && validLabels.has(opts.requestedLabel)
        ? opts.requestedLabel
        : opts.completedLabels[0] ?? "";
    return { recommendedBaseLabel: fallback };
  }

  const topScore = Math.max(...scored.map((cs) => cs.totalScore));
  const topCandidates = scored.filter((cs) => cs.totalScore === topScore);
  const requested = opts.requestedLabel?.trim();

  if (requested && topCandidates.some((cs) => cs.label === requested)) {
    return { recommendedBaseLabel: requested };
  }

  if (requested && validLabels.has(requested)) {
    const cleanDisq = typeof opts.disqualifier === "string" ? opts.disqualifier.trim() : "";
    const isSubstantive =
      cleanDisq.length >= 12 && !/^(none|n\/a|null|nil|no)$/i.test(cleanDisq);
    if (isSubstantive) {
      return {
        recommendedBaseLabel: requested,
        baseOverrideDisqualifier: cleanDisq.slice(0, 300),
      };
    }
  }

  return { recommendedBaseLabel: topCandidates[0].label };
}

/**
 * Maps a cross-vendor judge provider to its cost/latency-optimized judging model and reasoning effort.
 * Anthropic routes to Sonnet 5.5 at medium effort (half token price vs Opus while preserving strict rubric grading);
 * other providers keep their configured model at JUDGE_REASONING_EFFORT.
 */
export function resolveJudgeTarget(
  provider: ProviderId,
  configuredModel: string
): { model: string; effort: ReasoningEffort } {
  switch (provider) {
    case "anthropic":
      return { model: "claude-sonnet-5-5", effort: JUDGE_REASONING_EFFORT };
    default:
      return { model: configuredModel, effort: JUDGE_REASONING_EFFORT };
  }
}

/**
 * Runs a blinded cross-vendor Judge (non-Gemini) scoring Candidate A..D against the hidden rubric.
 */
export async function executeCrossJudge(opts: {
  dataDir: string;
  store: RunStore;
  runId: string;
  judgeProvider?: ApiProviderId;
  roundIndex?: number;
  deadlineMs?: number;
}): Promise<ArenaRun> {
  const run = opts.store.loadRun(opts.runId);
  if (!run) throw new Error(`Run not found: ${opts.runId}`);
  const cfg = loadConfig(opts.dataDir);
  const roundIdx = opts.roundIndex ?? run.rounds.length - 1;
  const round = run.rounds[roundIdx];
  if (!round) throw new Error(`Round ${roundIdx} not found`);

  const completed = round.candidates.filter((c) => c.status === "completed" && c.response.trim().length > 0);
  if (completed.length < 2) {
    throw new Error("Need at least 2 completed candidates to run the cross-judge.");
  }

  const judgeProvider = opts.judgeProvider ?? run.judgeProvider;
  const configuredJudgeModel = cfg.providers[judgeProvider].model;
  const judgeTarget = resolveJudgeTarget(judgeProvider, configuredJudgeModel);

  run.status = "running_judge";
  opts.store.saveRun(run);

  const rubricBlock = run.rubric
    .map((r) => `- ${r.id} (${r.name}): ${r.description}`)
    .join("\n");

  const candidatesBlock = formatJudgeCandidatesBlock(completed);

  const claimMapBlock = round.claimMap.length
    ? `\n\n## Blinded Peer Reactions Summary\n` +
      round.claimMap
        .slice(0, 16)
        .map(
          (cm) =>
            `- [${cm.bucket} / ${cm.strongestReaction}] ${cm.originatorLabel}: "${cm.quote}" -> ${cm.reactions
              .map((r) => `${r.fromLabel} (${r.type}): ${r.comment}`)
              .join(" | ")}`
        )
        .join("\n")
    : "";

  const systemPrompt = `You are a strict, blinded technical & analytical judge evaluating anonymous candidates against a rubric.
You do NOT know which model produced which candidate. Grade strictly criterion-by-criterion (1 = poor, 3 = solid, 5 = exceptional), pick the single strongest base for a maintainer/operator to build on, and identify 1-2 specific high-value ideas ("grafts") from losing candidates worth folding into the base.
Consistency rule: recommendedBaseLabel MUST be a candidate with the highest total rubric score (break ties in favor of the strongest base). You may ONLY pick a lower-scoring candidate if every higher-scoring candidate has an explicit disqualifier (e.g., severe truncation/incomplete deliverable, wrong core calculations, or critical legal/safety flaw), in which case you MUST explain it in "baseOverrideDisqualifier" (otherwise omit it or set it to null).
Note: if a candidate excerpt ends with a "[clipped by harness ...]" notice, that is a review display cap, NOT candidate truncation.

Return STRICT JSON ONLY with this exact shape:
{
  "recommendedBaseLabel": "Candidate A",
  "baseOverrideDisqualifier": null,
  "summary": "2-3 sentences explaining why the base wins and the key differentiator.",
  "convergenceNote": "1 sentence on whether candidates converged, diverged usefully, or revealed an under-specified prompt.",
  "candidateScores": [
    {
      "label": "Candidate A",
      "scores": { "c1": 4, "c2": 5 },
      "strengths": ["specific strength"],
      "weaknesses": ["specific weakness"]
    }
  ],
  "suggestedGrafts": [
    {
      "fromLabel": "Candidate B",
      "idea": "Concrete idea to port into the base",
      "why": "Why it improves the base"
    }
  ]
}`;

  const userPrompt = `## Original Task\n${round.prompt}\n\n## Grading Rubric (1-5 per criterion)\n${rubricBlock}\n\n## Blinded Candidates\n${candidatesBlock}${claimMapBlock}\n\nReturn your verdict as strict JSON matching the requested schema.`;

  type ParsedJudgeVerdict = {
    recommendedBaseLabel?: string;
    baseOverrideDisqualifier?: string | null;
    summary?: string;
    convergenceNote?: string;
    candidateScores?: Array<{
      label: string;
      scores: Record<string, number>;
      strengths?: string[];
      weaknesses?: string[];
    }>;
    suggestedGrafts?: JudgeGraftSuggestion[];
  };

  const phaseSignal = AbortSignal.timeout(opts.deadlineMs ?? DEFAULT_PHASE_DEADLINE_MS);
  const started = Date.now();
  let totalUsage = zeroUsage();

  const attemptJudge = async (model: string, effort: ReasoningEffort) => {
    const completion = await runProviderCompletion({
      dataDir: opts.dataDir,
      provider: judgeProvider,
      model,
      effort,
      systemPrompt,
      userPrompt,
      maxTokens: 8192,
      jsonMode: true,
      signal: phaseSignal,
    });
    totalUsage = addUsage(totalUsage, completion.usage);
    const parsed = extractJsonBlock(completion.text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Judge response JSON must be an object");
    }
    return { completion, parsed: parsed as ParsedJudgeVerdict };
  };

  try {
    let res;
    let parsed: ParsedJudgeVerdict;
    try {
      ({ completion: res, parsed } = await attemptJudge(judgeTarget.model, judgeTarget.effort));
    } catch (primaryErr) {
      if (
        phaseSignal.aborted ||
        (judgeTarget.model === configuredJudgeModel && judgeTarget.effort === JUDGE_REASONING_EFFORT)
      ) {
        throw primaryErr;
      }
      console.error(
        "[arena] fast judge model failed, falling back to configured model",
        judgeProvider,
        judgeTarget.model,
        primaryErr
      );
      ({ completion: res, parsed } = await attemptJudge(configuredJudgeModel, JUDGE_REASONING_EFFORT));
    }

    const candidateScores: JudgeCandidateScore[] = (parsed.candidateScores ?? []).map((cs) => {
      const scores: Record<string, number> = {};
      let total = 0;
      for (const crit of run.rubric) {
        const val = Number(cs.scores?.[crit.id] ?? 0);
        const clamped = Number.isFinite(val) ? Math.min(5, Math.max(1, Math.round(val))) : 3;
        scores[crit.id] = clamped;
        total += clamped;
      }
      return {
        label: cs.label,
        scores,
        totalScore: total,
        strengths: (cs.strengths ?? []).slice(0, 4),
        weaknesses: (cs.weaknesses ?? []).slice(0, 4),
      };
    });

    const baseResolution = resolveRecommendedBaseLabel({
      requestedLabel: parsed.recommendedBaseLabel,
      disqualifier: typeof parsed.baseOverrideDisqualifier === "string" ? parsed.baseOverrideDisqualifier : undefined,
      candidateScores,
      completedLabels: completed.map((c) => c.label),
    });

    const verdict: JudgeVerdict = {
      judgeProvider,
      judgeModel: res.modelUsed,
      recommendedBaseLabel: baseResolution.recommendedBaseLabel,
      ...(baseResolution.baseOverrideDisqualifier
        ? { baseOverrideDisqualifier: baseResolution.baseOverrideDisqualifier }
        : {}),
      summary: parsed.summary ?? "",
      convergenceNote: parsed.convergenceNote ?? "",
      candidateScores,
      suggestedGrafts: (parsed.suggestedGrafts ?? []).slice(0, 6),
      usage: totalUsage,
      durationMs: Date.now() - started,
      createdAt: new Date().toISOString(),
    };

    // Reload latest run from disk so concurrent updates (e.g. reveal toggle or manual reactions) are never clobbered
    const latestRun = opts.store.loadRun(opts.runId) ?? run;
    const latestRound = latestRun.rounds[roundIdx] ?? round;
    latestRound.judgeVerdict = verdict;
    latestRun.status = "ready";
    opts.store.saveRun(latestRun);
    return latestRun;
  } catch (err) {
    const latestRun = opts.store.loadRun(opts.runId);
    if (latestRun && latestRun.status === "running_judge") {
      latestRun.status = "ready";
      opts.store.saveRun(latestRun);
    }
    throw err;
  }
}

export function appendArenaRound(opts: {
  store: RunStore;
  runId: string;
  prompt: string;
  snippets: SteeringSnippet[];
}): { run: ArenaRun; roundIndex: number; nativeGeminiSeat: CandidateResult | null } {
  const run = opts.store.loadRun(opts.runId);
  if (!run) throw new Error(`Run not found: ${opts.runId}`);
  const prev = run.rounds[run.rounds.length - 1];
  if (!prev) throw new Error("Run has no initial round.");

  const nextIndex = run.rounds.length;
  const candidates: CandidateResult[] = prev.candidates.map((c) => {
    const dir = path.join(opts.store.getRunDir(run.id), `round-${nextIndex + 1}`, c.label.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
    fs.mkdirSync(dir, { recursive: true });
    return {
      label: c.label,
      order: c.order,
      provider: c.provider,
      model: c.model,
      status: "pending",
      outputDir: dir,
      response: "",
      rationale: "",
      artifacts: [],
      toolTrace: [],
      usage: zeroUsage(),
      durationMs: 0,
    };
  });

  run.rounds.push({
    roundIndex: nextIndex,
    prompt: opts.prompt,
    steeringSnippets: opts.snippets,
    createdAt: new Date().toISOString(),
    candidates,
    reactions: [],
    claimMap: [],
    judgeVerdict: null,
    reactionUsage: zeroUsage(),
  });
  run.status = "framing";
  opts.store.saveRun(run);

  const nativeGeminiSeat = candidates.find((c) => c.provider === "gemini-native") ?? null;
  return { run, roundIndex: nextIndex, nativeGeminiSeat };
}

/**
 * One-shot background pipeline: runs all API candidates -> blinded peer reactions (if enabled) -> blinded cross-vendor judge.
 * Ideal when all 4 labs run via API keys (zero Antigravity polling turns required!).
 */
export async function executeFullPipeline(opts: {
  dataDir: string;
  store: RunStore;
  runId: string;
  roundIndex?: number;
}): Promise<ArenaRun> {
  let run = await executeApiCandidates(opts);
  const roundIdx = opts.roundIndex ?? run.rounds.length - 1;
  const round = run.rounds[roundIdx];
  const completedCount = round?.candidates.filter((c) => c.status === "completed" && c.response.trim().length > 0).length ?? 0;

  if (completedCount >= 2) {
    if (run.runReactions) {
      run = await executePeerReactions({ dataDir: opts.dataDir, store: opts.store, runId: opts.runId, roundIndex: roundIdx });
    }
    run = await executeCrossJudge({ dataDir: opts.dataDir, store: opts.store, runId: opts.runId, roundIndex: roundIdx });
  }
  return run;
}
