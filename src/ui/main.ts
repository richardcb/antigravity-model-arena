import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import type {
  ApiProviderId,
  ArenaConfig,
  ArenaRound,
  ArenaRun,
  CandidateResult,
  ClaimGroupBucket,
  ProviderId,
  ProviderStatus,
  RunSummary,
} from "../shared/types.js";

interface UiState {
  activeRun: ArenaRun | null;
  runs: RunSummary[];
  providers: ProviderStatus[];
  config: ArenaConfig | null;
  dotEnvPath: string;
  tab: "overview" | "claims" | "candidates" | "settings";
  claimFilter: "All" | ClaimGroupBucket;
  selectedCandidateLabel: string | null;
  selectedBaseLabel: string | null;
  selectedGraftKeys: Set<string>;
  round2Prompt: string;
  discoveredModels: Partial<Record<ApiProviderId, { models: string[]; error?: string }>>;
  busy: string | null;
  toast: string | null;
  copiedCandidate: boolean;
  canMessage: boolean;
  canUpdateContext: boolean;
  isRefreshing: boolean;
  justRevealedAt: number;
  justBumpedGraftAt: number;
  recentlyLockedLabels: Set<string>;
}

const state: UiState = {
  activeRun: null,
  runs: [],
  providers: [],
  config: null,
  dotEnvPath: "",
  tab: "overview",
  claimFilter: "All",
  selectedCandidateLabel: null,
  selectedBaseLabel: null,
  selectedGraftKeys: new Set(),
  round2Prompt: "",
  discoveredModels: {},
  busy: null,
  toast: null,
  copiedCandidate: false,
  canMessage: false,
  canUpdateContext: false,
  isRefreshing: false,
  justRevealedAt: 0,
  justBumpedGraftAt: 0,
  recentlyLockedLabels: new Set(),
};

const app = new App({ name: "Model Arena", version: "0.2.0" }, {});

// Tracks previous candidate statuses & costs so we trigger lock-in animations and cost roll-ups
const prevCandidateStatus = new Map<string, CandidateResult["status"]>();
const clientFirstSeenStartMs = new Map<string, number>();
let prevRenderedSignature = "";
let prevDisplayedTotalCost = 0;

// ── Authentic Brand & UI Inline SVGs ─────────────────────────────────
const BRAND_SVGS: Record<ProviderId | "blind" | "refresh" | "lock" | "file", string> = {
  anthropic:
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M13.83 4.5h3.15L22 19.5h-3.15l-1.05-3.45h-4.95L11.8 19.5H8.65L13.83 4.5zm.07 9.15h3.05l-1.52-5.02-1.53 5.02zM2 19.5L7.18 4.5h3.12L5.12 19.5H2z" fill="#D97757"/></svg>',
  openai:
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20.2 9.8a4.9 4.9 0 0 0-.42-4.03 5 5 0 0 0-5.38-2.4 4.9 4.9 0 0 0-3.7-1.64 5 5 0 0 0-4.77 3.46 4.9 4.9 0 0 0-3.28 2.38 5 5 0 0 0 .62 5.86 4.9 4.9 0 0 0 .42 4.03 5 5 0 0 0 5.38 2.4 4.9 4.9 0 0 0 3.7 1.64 5 5 0 0 0 4.77-3.46 4.9 4.9 0 0 0 3.28-2.38 5 5 0 0 0-.62-5.86zm-7.43 10.1a3.7 3.7 0 0 1-2.38-.86l.12-.07 3.96-2.29a.64.64 0 0 0 .33-.56v-5.58l1.67.97a.06.06 0 0 1 .03.05v4.62a3.73 3.73 0 0 1-3.73 3.72zM4.75 16.5a3.7 3.7 0 0 1-.44-2.49l.12.07 3.96 2.29a.65.65 0 0 0 .65 0l4.83-2.79v1.93a.06.06 0 0 1-.03.05l-4 2.31a3.73 3.73 0 0 1-5.09-1.37zM3.7 8.18A3.7 3.7 0 0 1 5.64 6.55v4.71a.64.64 0 0 0 .32.56l4.83 2.79-1.67.96a.06.06 0 0 1-.06 0l-4-2.31A3.73 3.73 0 0 1 3.7 8.18zm13.73 3.2-4.83-2.79 1.67-.96a.06.06 0 0 1 .06 0l4 2.31a3.73 3.73 0 0 1-.57 6.72v-4.72a.65.65 0 0 0-.33-.56zm1.66-2.5-.12-.07-3.96-2.29a.65.65 0 0 0-.65 0L9.53 9.31V7.38a.06.06 0 0 1 .03-.05l4-2.31a3.73 3.73 0 0 1 5.53 3.86zm-10.46 3.44-1.67-.97a.06.06 0 0 1-.03-.05V6.68a3.73 3.73 0 0 1 6.11-2.86l-.12.07-3.96 2.29a.64.64 0 0 0-.33.56v5.58zm.91-1.96 2.15-1.24 2.15 1.24v2.48l-2.15 1.24-2.15-1.24v-2.48z" fill="#10A37F"/></svg>',
  gemini:
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2C12.9 7.5 16.5 11.1 22 12C16.5 12.9 12.9 16.5 12 22C11.1 16.5 7.5 12.9 2 12C7.5 11.1 11.1 7.5 12 2Z" fill="#74A8F0"/></svg>',
  "gemini-native":
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2C12.9 7.5 16.5 11.1 22 12C16.5 12.9 12.9 16.5 12 22C11.1 16.5 7.5 12.9 2 12C7.5 11.1 11.1 7.5 12 2Z" fill="#74A8F0"/></svg>',
  xai:
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path fill-rule="evenodd" d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815" fill="currentColor"/></svg>',
  blind:
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5" stroke="currentColor" stroke-width="1.8" opacity="0.7"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5v.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" opacity="0.7"/><circle cx="12" cy="17" r="1.1" fill="currentColor" opacity="0.7"/></svg>',
  refresh:
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.34-5.66L20 8.5M20 4v4.5h-4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  lock:
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" stroke="currentColor" stroke-width="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  file:
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" stroke="currentColor" stroke-width="1.8"/><path d="M14 2v6h6" stroke="currentColor" stroke-width="1.8"/></svg>',
};

function iconHtml(key: keyof typeof BRAND_SVGS, small = false): string {
  return `<span class="brand-icon${small ? " sm" : ""}">${BRAND_SVGS[key] ?? BRAND_SVGS.blind}</span>`;
}

function seatIconHtml(run: ArenaRun, c: CandidateResult | undefined, small = false): string {
  if (!c || !run.revealed) return iconHtml("blind", small);
  return iconHtml(c.provider, small);
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function shortSeatName(label: string): string {
  return label.replace(/^Candidate\s+/i, "Seat ");
}

function ordinal(n: number): string {
  if (n === 1) return "1st";
  if (n === 2) return "2nd";
  if (n === 3) return "3rd";
  return `${n}th`;
}

function formatTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k tok`;
  return `${n} tok`;
}

function formatBytes(b: number): string {
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatCost(usd: number): string {
  return `$${usd.toFixed(4)}`;
}

function latestRound(run: ArenaRun | null): ArenaRound | null {
  if (!run || !run.rounds.length) return null;
  return run.rounds[run.rounds.length - 1];
}

function isRunActive(run: ArenaRun | null): boolean {
  if (!run) return false;
  if (
    run.status === "running_candidates" ||
    run.status === "running_reactions" ||
    run.status === "running_judge" ||
    run.status === "awaiting_native_gemini"
  ) {
    return true;
  }
  const round = latestRound(run);
  return Boolean(round?.candidates.some((c) => c.status === "running"));
}

function isRacingCandidates(run: ArenaRun | null, round: ArenaRound | null): boolean {
  if (!run || !round) return false;
  if (run.status === "running_candidates" || run.status === "awaiting_native_gemini") return true;
  return round.candidates.some((c) => c.status === "running");
}

function getSeatStartMs(run: ArenaRun, round: ArenaRound, c: CandidateResult): number {
  const key = `${run.id}:${round.roundIndex}:${c.label}`;
  if (c.startedAt) {
    const parsed = Date.parse(c.startedAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (round.raceStartedAt) {
    const parsed = Date.parse(round.raceStartedAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  let cached = clientFirstSeenStartMs.get(key);
  if (!cached) {
    const fallback = Date.parse(round.createdAt);
    cached = Number.isFinite(fallback) ? fallback : Date.now();
    clientFirstSeenStartMs.set(key, cached);
  }
  return cached;
}

function getLiveDurationMs(run: ArenaRun, round: ArenaRound, c: CandidateResult, nowMs = Date.now()): number {
  if (c.status === "completed" || c.status === "failed") {
    return Math.max(0, c.durationMs);
  }
  if (c.status === "running") {
    const started = getSeatStartMs(run, round, c);
    return Math.max(c.durationMs, nowMs - started);
  }
  return 0;
}

function getLiveElapsedRunMs(run: ArenaRun, round: ArenaRound, nowMs = Date.now()): number {
  const anyRunning = round.candidates.some((c) => c.status === "running");
  if (anyRunning) {
    const starts = round.candidates
      .filter((c) => c.status === "running" || c.status === "completed")
      .map((c) => getSeatStartMs(run, round, c));
    const earliest = starts.length ? Math.min(...starts) : Date.parse(round.raceStartedAt ?? round.createdAt);
    return Math.max(0, nowMs - earliest);
  }
  return round.candidates.reduce((max, c) => Math.max(max, c.durationMs), 0);
}

/**
 * Computes visual bar percentage (10..100%) for OpenRouter/Vercel-style race lanes.
 * Finished lanes scale relative to the current max duration; running lanes advance smoothly with elapsed time.
 */
function computeLanePct(run: ArenaRun, round: ArenaRound, c: CandidateResult, nowMs = Date.now()): number {
  const durMs = getLiveDurationMs(run, round, c, nowMs);
  const allDurs = round.candidates.map((x) => getLiveDurationMs(run, round, x, nowMs));
  const maxMs = Math.max(15_000, ...allDurs);

  if (c.status === "completed" || c.status === "failed") {
    return Math.max(16, Math.min(100, Math.round((durMs / maxMs) * 100)));
  }
  if (c.status === "running") {
    const sec = durMs / 1000;
    // Smooth asymptotic creep that always advances visibly as seconds tick up, staying <= 94% until lock-in
    const asymptotic = (1 - Math.exp(-sec / 55)) * 88;
    const relative = (durMs / maxMs) * 92;
    return Math.max(10, Math.min(94, Math.round(Math.max(asymptotic, relative))));
  }
  return 6;
}

function latestToolActivity(c: CandidateResult): string {
  if (c.toolTrace.length) {
    return c.toolTrace[c.toolTrace.length - 1].tool;
  }
  return "thinking";
}

function computeJudgeRanks(round: ArenaRound): Map<string, number> {
  const ranks = new Map<string, number>();
  const verdict = round.judgeVerdict;
  if (!verdict) return ranks;
  const sorted = [...verdict.candidateScores].sort((a, b) => {
    if (a.label === verdict.recommendedBaseLabel) return -1;
    if (b.label === verdict.recommendedBaseLabel) return 1;
    return b.totalScore - a.totalScore;
  });
  sorted.forEach((s, idx) => ranks.set(s.label, idx + 1));
  return ranks;
}

function computeSpeedRanks(round: ArenaRound): Map<string, number> {
  const ranks = new Map<string, number>();
  const done = round.candidates
    .filter((c) => c.status === "completed")
    .sort((a, b) => {
      if (typeof a.finishOrder === "number" && typeof b.finishOrder === "number") {
        return a.finishOrder - b.finishOrder;
      }
      return a.durationMs - b.durationMs;
    });
  done.forEach((c, idx) => ranks.set(c.label, idx + 1));
  return ranks;
}

function rankBadgeMeta(rank: number | undefined, isJudge: boolean): { text: string; cls: string } | null {
  if (!rank) return null;
  if (isJudge) {
    if (rank === 1) return { text: "★ Judge Pick", cls: "rank-1" };
    if (rank === 2) return { text: "2nd Pick", cls: "rank-2" };
    if (rank === 3) return { text: "3rd Pick", cls: "rank-3" };
    return { text: `${ordinal(rank)} Pick`, cls: "rank-4" };
  }
  return { text: ordinal(rank), cls: rank === 1 ? "ok" : "info" };
}

// ── Lightweight Safe Markdown Renderer ───────────────────────────────
function formatInlineMd(raw: string): string {
  let s = esc(raw);
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
  return s;
}

function renderMarkdown(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inCode = false;
  let codeLines: string[] = [];
  let listTag: "ul" | "ol" | null = null;

  const closeList = () => {
    if (listTag) {
      out.push(`</${listTag}>`);
      listTag = null;
    }
  };

  for (const line of lines) {
    if (line.trimStart().startsWith("```")) {
      closeList();
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        out.push(`<pre><code>${esc(codeLines.join("\n"))}</code></pre>`);
        inCode = false;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      closeList();
      continue;
    }
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      closeList();
      const lvl = hMatch[1].length;
      out.push(`<h${lvl}>${formatInlineMd(hMatch[2])}</h${lvl}>`);
      continue;
    }
    const ulMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (ulMatch) {
      if (listTag !== "ul") {
        closeList();
        listTag = "ul";
        out.push("<ul>");
      }
      out.push(`<li>${formatInlineMd(ulMatch[1])}</li>`);
      continue;
    }
    const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
    if (olMatch) {
      if (listTag !== "ol") {
        closeList();
        listTag = "ol";
        out.push("<ol>");
      }
      out.push(`<li>${formatInlineMd(olMatch[1])}</li>`);
      continue;
    }
    closeList();
    out.push(`<p>${formatInlineMd(trimmed)}</p>`);
  }

  if (inCode) {
    out.push(`<pre><code>${esc(codeLines.join("\n"))}</code></pre>`);
  }
  closeList();
  return out.join("");
}

// ── State Sync, Smart Diffing & Cost Roll-Up ─────────────────────────
function computeSignature(): string {
  const run = state.activeRun;
  const round = latestRound(run);
  return JSON.stringify({
    tab: state.tab,
    claimFilter: state.claimFilter,
    selCand: state.selectedCandidateLabel,
    selBase: state.selectedBaseLabel,
    grafts: [...state.selectedGraftKeys].sort(),
    busy: state.busy,
    toast: state.toast,
    copied: state.copiedCandidate,
    refreshing: state.isRefreshing,
    runsLen: state.runs.length,
    prov: state.providers.map((p) => `${p.provider}:${p.configured}:${p.enabled}:${p.model}`),
    discovered: Object.keys(state.discoveredModels).map((k) => `${k}:${state.discoveredModels[k as ApiProviderId]?.models?.length ?? 0}`),
    run: run
      ? {
          id: run.id,
          status: run.status,
          revealed: run.revealed,
          cost: run.totalEstimatedCostUsd.toFixed(5),
          roundIdx: round?.roundIndex,
          claims: round?.claimMap.length ?? 0,
          hasJudge: Boolean(round?.judgeVerdict),
          cands: round?.candidates.map((c) => [
            c.label,
            c.status,
            c.model,
            c.toolTrace.length,
            c.artifacts.length,
            c.usage.estimatedCostUsd.toFixed(5),
            c.response.length,
            c.finishOrder ?? 0,
            c.error ?? "",
          ]),
        }
      : null,
  });
}

function animateCostRollup(el: HTMLElement, fromVal: number, toVal: number) {
  if (Math.abs(toVal - fromVal) < 0.00005) {
    el.textContent = formatCost(toVal);
    return;
  }
  const start = performance.now();
  const duration = 420;
  const step = (now: number) => {
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    const val = fromVal + (toVal - fromVal) * eased;
    el.textContent = formatCost(val);
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function showToast(msg: string) {
  state.toast = msg;
  render(true);
  setTimeout(() => {
    if (state.toast === msg) {
      state.toast = null;
      render(true);
    }
  }, 4000);
}

function applyPayload(sc: Record<string, unknown> | undefined) {
  if (!sc) return;
  const oldTotalCost = state.activeRun?.totalEstimatedCostUsd ?? 0;

  if ("activeRun" in sc) {
    const nextRun = (sc.activeRun as ArenaRun | null) ?? null;
    const prevRunId = state.activeRun?.id;
    state.activeRun = nextRun;

    if (nextRun && nextRun.id !== prevRunId) {
      prevCandidateStatus.clear();
      state.recentlyLockedLabels.clear();
    }

    const round = latestRound(nextRun);
    if (nextRun && round) {
      for (const c of round.candidates) {
        const key = `${nextRun.id}:${round.roundIndex}:${c.label}`;
        const prev = prevCandidateStatus.get(key);
        if (prev && prev !== "completed" && c.status === "completed") {
          state.recentlyLockedLabels.add(c.label);
          setTimeout(() => {
            state.recentlyLockedLabels.delete(c.label);
          }, 900);
        }
        prevCandidateStatus.set(key, c.status);
      }

      if (
        !state.selectedCandidateLabel ||
        !round.candidates.some((c) => c.label === state.selectedCandidateLabel)
      ) {
        state.selectedCandidateLabel = round.candidates[0]?.label ?? null;
      }
      if (!state.selectedBaseLabel && round.judgeVerdict?.recommendedBaseLabel) {
        state.selectedBaseLabel = round.judgeVerdict.recommendedBaseLabel;
      }
    }
  }
  if (Array.isArray(sc.runs)) state.runs = sc.runs as RunSummary[];
  if (Array.isArray(sc.providers)) state.providers = sc.providers as ProviderStatus[];
  if (sc.config) state.config = sc.config as ArenaConfig;
  if (typeof sc.dotEnvPath === "string") state.dotEnvPath = sc.dotEnvPath;

  const didRender = render(false);
  const newTotalCost = state.activeRun?.totalEstimatedCostUsd ?? 0;
  if (didRender && newTotalCost > oldTotalCost + 0.00005) {
    document.querySelectorAll<HTMLElement>("[data-total-cost]").forEach((el) => {
      animateCostRollup(el, prevDisplayedTotalCost, newTotalCost);
    });
  }
  prevDisplayedTotalCost = newTotalCost;
}

async function refreshState(runId?: string, silent = false) {
  if (!silent) {
    state.isRefreshing = true;
    render(true);
  }
  try {
    const res = await app.callServerTool({
      name: "app_get_state",
      arguments: runId ? { run_id: runId } : {},
    });
    applyPayload(res.structuredContent as Record<string, unknown> | undefined);
  } catch (err) {
    if (!silent) {
      showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  } finally {
    if (!silent) {
      state.isRefreshing = false;
      render(true);
    }
  }
}

async function openFileInAntigravity(absPath: string) {
  const uri = "file://" + encodeURI(absPath);
  try {
    await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
  } catch {
    showToast(`File saved at ${absPath}`);
  }
}

async function sendToConversation(text: string) {
  if (state.canMessage) {
    await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
    showToast("Sent to Antigravity conversation.");
  } else if (state.canUpdateContext) {
    await app.updateModelContext({ content: [{ type: "text", text }] });
    showToast("Attached to your next message.");
  } else {
    showToast("Open this panel inside a conversation to send actions directly.");
  }
}

// ── Targeted 10Hz Live Ticker (ZERO DOM wipes!) ──────────────────────
function tickLiveTelemetry() {
  const run = state.activeRun;
  const round = latestRound(run);
  if (!run || !round || !isRacingCandidates(run, round)) return;

  const now = Date.now();
  const elapsedMs = getLiveElapsedRunMs(run, round, now);
  const elapsedEl = document.querySelector<HTMLElement>("[data-live-elapsed]");
  if (elapsedEl) {
    elapsedEl.textContent = `${(elapsedMs / 1000).toFixed(1)}s`;
  }

  for (const c of round.candidates) {
    if (c.status !== "running") continue;
    const ms = getLiveDurationMs(run, round, c, now);
    const timerEl = document.querySelector<HTMLElement>(`[data-seat-timer="${CSS.escape(c.label)}"]`);
    if (timerEl) {
      timerEl.textContent = `${(ms / 1000).toFixed(1)}s`;
    }
    const barEl = document.querySelector<HTMLElement>(`[data-seat-bar="${CSS.escape(c.label)}"]`);
    if (barEl) {
      barEl.style.width = `${computeLanePct(run, round, c, now)}%`;
    }
  }
}

// ── Render Sections ──────────────────────────────────────────────────
function renderTopbar(): string {
  const run = state.activeRun;
  const round = latestRound(run);
  const active = isRunActive(run);
  const inSettings = state.tab === "settings";

  const readyCount =
    state.providers.filter((p) => p.configured && p.enabled && p.provider !== "gemini-native").length +
    (state.providers.some((p) => p.provider === "gemini-native" && p.enabled) ? 1 : 0);

  let statusPill = `<span class="pill mono ${readyCount >= 3 ? "ok" : "warn"}">${readyCount}/4 ready</span>`;
  if (run && round && !inSettings) {
    const doneCount = round.candidates.filter((c) => c.status === "completed").length;
    const total = round.candidates.length;
    if (active) {
      statusPill = `<span class="pill mono info"><span class="pill-dot pulse"></span>Racing ${doneCount}/${total}</span>`;
    } else if (doneCount === total && total > 0) {
      statusPill = `<span class="pill mono ok">${doneCount}/${total} locked</span>`;
    } else {
      statusPill = `<span class="pill mono">${doneCount}/${total} done</span>`;
    }
  }

  const runOptions = state.runs
    .map(
      (r) =>
        `<option value="${esc(r.id)}" ${run?.id === r.id ? "selected" : ""}>${esc(r.title)} (${r.completedCandidates}/${r.candidateCount})</option>`
    )
    .join("");

  return `
    <div class="topbar">
      <div class="topbar-row">
        <div class="brand">
          <span class="brand-dot ${active ? "live" : ""}"></span>
          <span>Model Arena</span>
          ${statusPill}
        </div>
        <div class="topbar-actions">
          ${
            run && !inSettings
              ? `<button id="btn-reveal" class="sm ${run.revealed ? "selected" : ""}" title="Toggle blinded seats vs true model brands">${
                  run.revealed ? "Hide Models" : "Reveal Models"
                }</button>`
              : ""
          }
          <button id="btn-refresh" class="icon-btn ${state.isRefreshing ? "spinning" : ""}" title="Refresh state" ${
            state.busy ? "disabled" : ""
          }>${iconHtml("refresh", true)}</button>
        </div>
      </div>
      ${
        !inSettings && state.runs.length
          ? `<div class="run-select-wrap"><select id="run-select" aria-label="Select run">${runOptions}</select></div>`
          : ""
      }
    </div>
  `;
}

function renderStepper(): string {
  const run = state.activeRun;
  const round = latestRound(run);
  if (!run || !round || state.tab === "settings") return "";

  const allCandsDone = round.candidates.length > 0 && round.candidates.every((c) => c.status === "completed" || c.status === "failed");
  const hasReactions = round.claimMap.length > 0;
  const hasJudge = Boolean(round.judgeVerdict);

  const raceState = isRacingCandidates(run, round) ? "active" : allCandsDone ? "done" : "todo";
  const rxState = run.status === "running_reactions" ? "active" : hasReactions ? "done" : "todo";
  const judgeState = run.status === "running_judge" ? "active" : hasJudge ? "done" : "todo";
  const synthState = allCandsDone && (hasJudge || hasReactions) && !isRunActive(run) ? "active" : "todo";

  const steps: Array<{ label: string; st: string; tab: UiState["tab"] }> = [
    { label: "Race", st: raceState, tab: "overview" },
    { label: "Reactions", st: rxState, tab: "claims" },
    { label: "Judge", st: judgeState, tab: "overview" },
    { label: "Synthesize", st: synthState, tab: "overview" },
  ];

  return `
    <div class="stepper" role="navigation" aria-label="Arena pipeline stages">
      ${steps
        .map(
          (s, idx) =>
            `<button class="step-btn ${s.st}" data-tab="${s.tab}"><span class="step-dot"></span>${esc(s.label)}</button>${
              idx < steps.length - 1 ? `<span class="step-sep">›</span>` : ""
            }`
        )
        .join("")}
    </div>
  `;
}

function renderTabs(): string {
  const round = latestRound(state.activeRun);
  const claimsCount = round?.claimMap.length ?? 0;
  const candCount = round?.candidates.length ?? 0;
  const tabs: Array<{ id: UiState["tab"]; label: string; count?: number }> = [
    { id: "overview", label: "Overview" },
    { id: "claims", label: "Claim Map", count: claimsCount > 0 ? claimsCount : undefined },
    { id: "candidates", label: "Candidates", count: candCount > 0 ? candCount : undefined },
    { id: "settings", label: "Keys" },
  ];

  return `
    <div class="tabs-wrap">
      <div class="tabs" role="tablist">
        ${tabs
          .map(
            (t) =>
              `<button class="tab ${state.tab === t.id ? "selected" : ""}" role="tab" aria-selected="${
                state.tab === t.id
              }" data-tab="${t.id}">${esc(t.label)}${
                t.count !== undefined ? `<span class="tab-count">${t.count}</span>` : ""
              }</button>`
          )
          .join("")}
      </div>
    </div>
  `;
}

function renderRaceLanes(run: ArenaRun, round: ArenaRound): string {
  const now = Date.now();
  const elapsedMs = getLiveElapsedRunMs(run, round, now);
  const doneCount = round.candidates.filter((c) => c.status === "completed").length;
  const lockedCost = round.candidates.reduce((sum, c) => sum + (c.status === "completed" ? c.usage.estimatedCostUsd : 0), 0);
  const speedRanks = computeSpeedRanks(round);

  const lanesHtml = round.candidates
    .map((c) => {
      const durMs = getLiveDurationMs(run, round, c, now);
      const pct = computeLanePct(run, round, c, now);
      const justLocked = state.recentlyLockedLabels.has(c.label);
      const speedRank = speedRanks.get(c.label);

      let tagHtml = `<span class="pill">Queued</span>`;
      if (c.status === "completed") {
        tagHtml = `<span class="pill ok mono">${speedRank ? ordinal(speedRank) : "Locked"}</span>`;
      } else if (c.status === "running") {
        tagHtml = `<span class="pill info mono"><span class="pill-dot pulse"></span>${esc(latestToolActivity(c))}</span>`;
      } else if (c.status === "failed") {
        tagHtml = `<span class="pill danger">Failed</span>`;
      }

      const costDisplay =
        c.status === "completed"
          ? formatCost(c.usage.estimatedCostUsd)
          : c.status === "failed"
          ? "err"
          : "—";

      return `
        <div class="race-lane ${c.status} ${justLocked ? "just-locked" : ""}">
          <div class="race-lane-meta">
            <div class="row-left">
              ${seatIconHtml(run, c, true)}
              <span class="race-lane-name">${esc(shortSeatName(c.label))}</span>
              ${tagHtml}
            </div>
            <div class="row-right">
              <span class="race-lane-time" data-seat-timer="${esc(c.label)}">${(durMs / 1000).toFixed(1)}s</span>
              <span class="race-lane-cost">${esc(costDisplay)}</span>
            </div>
          </div>
          <div class="race-track">
            <div class="race-bar" data-seat-bar="${esc(c.label)}" style="width:${pct}%"></div>
          </div>
        </div>
      `;
    })
    .join("");

  return `
    <div class="telemetry-hero live">
      <div class="metric-block">
        <span class="metric-label">Elapsed</span>
        <span class="metric-value live" data-live-elapsed>${(elapsedMs / 1000).toFixed(1)}s</span>
      </div>
      <div class="metric-block">
        <span class="metric-label">Locked Cost</span>
        <span class="metric-value ok" data-total-cost>${formatCost(lockedCost)}</span>
      </div>
      <div class="metric-block right">
        <span class="metric-label">Round ${round.roundIndex + 1}</span>
        <span class="pill">${run.mode === "tools" ? "Tools Mode" : "Grounded"}</span>
      </div>
    </div>

    <div class="race-lanes-card">
      <div class="row">
        <strong>Live Race Lanes</strong>
        <span class="tiny mono" style="color:var(--ok)">${doneCount} locked</span>
      </div>
      ${lanesHtml}
    </div>
  `;
}

function renderOverview(): string {
  const run = state.activeRun;
  const round = latestRound(run);
  if (!run || !round) {
    const missing = state.providers.filter((p) => !p.configured && p.provider !== "gemini-native");
    return `
      <div class="empty-state">
        <strong>No Arena runs yet</strong>
        <div class="muted">Say <code>arena this</code> in Antigravity chat to race Claude, OpenAI, Gemini, and Grok in parallel.</div>
        ${
          missing.length
            ? `<div class="pill warn">Configure keys in Keys (${missing.map((m) => m.provider).join(", ")})</div>`
            : `<div class="pill ok">All labs configured and ready</div>`
        }
        <button class="primary" id="btn-goto-settings">Open Keys & Models</button>
      </div>
    `;
  }

  const racing = isRacingCandidates(run, round);
  const verdict = round.judgeVerdict;
  const judgeRanks = computeJudgeRanks(round);
  const speedRanks = computeSpeedRanks(round);
  const isFreshReveal = Date.now() - state.justRevealedAt < 500;
  const maxDurMs = round.candidates.reduce((m, c) => Math.max(m, c.durationMs), 0);

  const promptDisclosure = `
    <details class="prompt-disclosure">
      <summary>
        <span>▸ Prompt${run.contextFiles.length ? ` and ${run.contextFiles.length} grounded files` : ""}</span>
        <span class="tiny">Expand</span>
      </summary>
      <div class="prompt-disclosure-body">${esc(round.prompt)}</div>
    </details>
  `;

  if (racing) {
    return `${renderRaceLanes(run, round)}${promptDisclosure}`;
  }

  // Completed / Post-Race Overview
  const summaryStrip = `
    <div class="summary-strip">
      <div class="row-left">
        <span class="pill">${run.mode === "tools" ? "Tools" : "Grounded"}</span>
        <span class="muted">Round ${round.roundIndex + 1}</span>
      </div>
      <div class="row-right">
        <span class="tiny mono">${(maxDurMs / 1000).toFixed(1)}s total</span>
        <span class="mono" style="font-size:11.5px;font-weight:700;color:var(--ok)" data-total-cost>${formatCost(run.totalEstimatedCostUsd)}</span>
      </div>
    </div>
  `;

  const maxRubricPoints = run.rubric.length * 5;
  const seatsHtml = round.candidates
    .map((c, idx) => {
      const isBase = state.selectedBaseLabel === c.label;
      const score = verdict?.candidateScores.find((s) => s.label === c.label);
      const jRank = judgeRanks.get(c.label);
      const sRank = speedRanks.get(c.label);
      const badge = verdict ? rankBadgeMeta(jRank, true) : rankBadgeMeta(sRank, false);
      const justLocked = state.recentlyLockedLabels.has(c.label);

      const scorePill = score
        ? `<span class="pill mono ${jRank === 1 ? "ok" : "info"}">${score.totalScore}/${maxRubricPoints}</span>`
        : c.status === "failed"
        ? `<span class="pill danger">Failed</span>`
        : `<span class="pill ok">Done</span>`;

      const slotHtml = badge
        ? `<span class="pill ${badge.cls}">${esc(badge.text)}</span>`
        : c.error
        ? `<span class="seat-error" title="${esc(c.error)}">${esc(c.error)}</span>`
        : `<span class="tiny">Locked</span>`;

      return `
        <div class="seat-card ${isBase ? "base-picked" : ""} ${justLocked ? "just-locked" : ""} ${
        isFreshReveal ? "reveal-anim" : ""
      }" style="--stagger-idx:${idx}">
          <div class="seat-top">
            <div class="row">
              <div class="row-left">
                ${seatIconHtml(run, c)}
                <span class="seat-title">${esc(shortSeatName(c.label))}</span>
              </div>
              ${scorePill}
            </div>
            <div class="seat-model">${run.revealed ? esc(c.model) : "Blinded seat"}</div>
          </div>

          <div class="seat-mid">
            <div class="seat-metrics">
              <span class="seat-time">${(c.durationMs / 1000).toFixed(1)}s</span>
              <span class="seat-cost">${formatCost(c.usage.estimatedCostUsd)}</span>
            </div>
            <div class="seat-rank-slot">${slotHtml}</div>
          </div>

          <div class="seat-actions">
            <button class="sm ${isBase ? "selected" : ""}" data-pick-base="${esc(c.label)}">${
        isBase ? "Base ✓" : "Pick Base"
      }</button>
            <button class="sm" data-view-cand="${esc(c.label)}">Read</button>
          </div>
        </div>
      `;
    })
    .join("");

  let judgeHtml = "";
  if (verdict) {
    const critCount = Math.max(1, run.rubric.length);
    const critHeaders = run.rubric
      .map((r) => `<span class="crit-head" title="${esc(r.name)}: ${esc(r.description)}">${esc(r.name)}</span>`)
      .join("");

    const sortedScores = [...verdict.candidateScores].sort((a, b) => {
      const ra = judgeRanks.get(a.label) ?? 99;
      const rb = judgeRanks.get(b.label) ?? 99;
      return ra - rb;
    });

    const rowsHtml = sortedScores
      .map((cs) => {
        const cand = round.candidates.find((c) => c.label === cs.label);
        const rank = judgeRanks.get(cs.label) ?? 4;
        const rankCls = `rank-${Math.min(4, rank)}`;
        const tracks = run.rubric
          .map((r) => {
            const val = cs.scores[r.id] ?? 0;
            const pct = Math.max(0, Math.min(100, Math.round((val / 5) * 100)));
            return `<div class="rubric-track" title="${esc(r.name)}: ${val}/5"><div class="rubric-fill" style="width:${pct}%"></div></div>`;
          })
          .join("");
        return `
          <div class="judge-grid-row ${rankCls}" style="--crit-count:${critCount}">
            <div class="judge-seat-cell">
              ${seatIconHtml(run, cand, true)}
              <span>${esc(shortSeatName(cs.label))}</span>
            </div>
            ${tracks}
            <span class="judge-total-cell">${cs.totalScore}/${maxRubricPoints}</span>
          </div>
        `;
      })
      .join("");

    const graftsHtml = verdict.suggestedGrafts
      .map((g, idx) => {
        const key = `judge:${idx}:${g.fromLabel}:${g.idea}`;
        const checked = state.selectedGraftKeys.has(key);
        return `
          <label class="graft-item ${checked ? "checked" : ""}">
            <input type="checkbox" data-graft-key="${esc(key)}" ${checked ? "checked" : ""} />
            <div class="graft-text">
              <div class="row-left" style="flex-wrap:wrap">
                <span class="pill info">${esc(shortSeatName(g.fromLabel))}</span>
                <span class="graft-idea">${esc(g.idea)}</span>
              </div>
              <div class="muted">${esc(g.why)}</div>
            </div>
          </label>
        `;
      })
      .join("");

    judgeHtml = `
      <div class="judge-card">
        <div class="row">
          <strong>Cross-Vendor Judge</strong>
          <span class="tiny mono">${esc(verdict.judgeModel)}</span>
        </div>
        <p class="judge-summary"><strong>${esc(shortSeatName(verdict.recommendedBaseLabel))}</strong> — ${esc(verdict.summary)}</p>
        <div class="judge-grid-head" style="--crit-count:${critCount}">
          <span>Seat</span>
          ${critHeaders}
          <span class="total-head">Total</span>
        </div>
        ${rowsHtml}
        ${graftsHtml ? `<div style="display:flex;flex-direction:column;gap:6px;margin-top:2px">${graftsHtml}</div>` : ""}
      </div>
    `;
  } else {
    judgeHtml = `
      <div class="card row">
        <div>
          <strong>Cross-Vendor Judge</strong>
          <div class="muted">Scores blinded seats across your ${run.rubric.length} rubric criteria.</div>
        </div>
        <button class="primary" id="btn-run-judge" ${state.busy ? "disabled" : ""}>Run Judge</button>
      </div>
    `;
  }

  return `${summaryStrip}<div class="seat-grid">${seatsHtml}</div>${judgeHtml}${promptDisclosure}`;
}

function renderClaimMap(): string {
  const run = state.activeRun;
  const round = latestRound(run);
  if (!run || !round) return `<div class="empty-state">No active run.</div>`;

  if (!round.claimMap.length) {
    return `
      <div class="empty-state">
        <strong>No peer reactions yet</strong>
        <div class="muted">Run blinded cross-model reactions to surface real disagreements across seats.</div>
        <button class="primary" id="btn-run-reactions" ${state.busy ? "disabled" : ""}>Run Peer Reactions</button>
      </div>
    `;
  }

  const buckets: ClaimGroupBucket[] = ["Contested", "Open", "Pivotal", "Kept"];
  const bucketGuide: Record<ClaimGroupBucket, string> = {
    Contested: "Disputed by a peer; resolve first",
    Open: "Unresolved angle worth exploring",
    Pivotal: "Key insight that shifted views",
    Kept: "Consensus point safe to keep",
  };
  const counts = Object.fromEntries(
    buckets.map((b) => [b, round.claimMap.filter((c) => c.bucket === b).length])
  ) as Record<ClaimGroupBucket, number>;

  const filterBar = `
    <div class="filter-strip">
      <button class="filter-pill ${state.claimFilter === "All" ? "active" : ""}" data-claim-filter="All">All ${round.claimMap.length}</button>
      ${buckets
        .filter((b) => counts[b] > 0)
        .map(
          (b) =>
            `<button class="filter-pill ${b} ${state.claimFilter === b ? "active" : ""}" data-claim-filter="${b}" title="${esc(bucketGuide[b])}">${b} ${counts[b]}</button>`
        )
        .join("")}
    </div>
    <div class="claim-legend" aria-label="Claim bucket key">
      ${buckets
        .map(
          (b) => `
            <div class="claim-legend-item">
              <span class="claim-legend-dot ${b}"></span>
              <div class="claim-legend-text">
                <span class="claim-legend-name">${b}</span>
                <span class="claim-legend-desc">${esc(bucketGuide[b])}</span>
              </div>
            </div>
          `
        )
        .join("")}
    </div>
  `;

  const visibleBuckets = state.claimFilter === "All" ? buckets : [state.claimFilter];
  const groupsHtml = visibleBuckets
    .map((bucket) => {
      const items = round.claimMap.filter((c) => c.bucket === bucket);
      if (!items.length) return "";
      const cards = items
        .map((cm) => {
          const key = `claim:${cm.id}:${cm.originatorLabel}:${cm.strongestReaction}:${cm.quote}`;
          const checked = state.selectedGraftKeys.has(key);
          const originCand = round.candidates.find((c) => c.label === cm.originatorLabel);

          const rxLines = cm.reactions
            .map((r) => {
              const fromCand = round.candidates.find((c) => c.label === r.fromLabel);
              const rxCls =
                r.type === "CHALLENGE" ? "danger" : r.type === "EXPLORE" ? "warn" : r.type === "KEEP" ? "ok" : "info";
              return `
                <div class="rx-row">
                  <div class="row-left">
                    <span class="pill mono ${rxCls}">${r.type}</span>
                    ${seatIconHtml(run, fromCand, true)}
                    <strong style="font-size:11px">${esc(shortSeatName(r.fromLabel))}</strong>
                  </div>
                  <div class="rx-text">${esc(r.comment)}</div>
                </div>
              `;
            })
            .join("");

          return `
            <div class="claim-card ${bucket} ${checked ? "checked" : ""}">
              <div class="claim-rail"></div>
              <div class="claim-body">
                <div class="row">
                  <label class="row-left" style="cursor:pointer">
                    <input type="checkbox" data-graft-key="${esc(key)}" ${checked ? "checked" : ""} />
                    ${seatIconHtml(run, originCand, true)}
                    <strong style="font-size:12px">${esc(shortSeatName(cm.originatorLabel))}</strong>
                  </label>
                  <span class="tiny">${cm.reactions.length} ${cm.reactions.length === 1 ? "reaction" : "reactions"}</span>
                </div>
                <div class="claim-quote">“${formatInlineMd(cm.quote)}”</div>
                ${rxLines}
              </div>
            </div>
          `;
        })
        .join("");

      return `
        <div class="claim-group">
          <div class="bucket-header">
            <span class="bucket-label ${bucket}">${bucket}</span>
            <span class="tiny mono">${items.length} ${items.length === 1 ? "claim" : "claims"}</span>
          </div>
          ${cards}
        </div>
      `;
    })
    .join("");

  return `
    ${filterBar}
    <div class="row">
      <span class="muted">Check claims to carry into synthesis</span>
      <button class="sm" id="btn-run-reactions" ${state.busy ? "disabled" : ""}>Re-run</button>
    </div>
    ${groupsHtml}
  `;
}

function renderCandidates(): string {
  const run = state.activeRun;
  const round = latestRound(run);
  if (!run || !round) return `<div class="empty-state">No active run.</div>`;

  const pills = round.candidates
    .map((c) => {
      const active = state.selectedCandidateLabel === c.label;
      return `
        <button class="seat-tab-btn ${active ? "active" : ""}" data-select-cand="${esc(c.label)}">
          ${seatIconHtml(run, c, true)}
          <span>${esc(shortSeatName(c.label))}</span>
        </button>
      `;
    })
    .join("");

  const active = round.candidates.find((c) => c.label === state.selectedCandidateLabel) ?? round.candidates[0];
  if (!active) return "";

  const judgeRanks = computeJudgeRanks(round);
  const rank = judgeRanks.get(active.label);
  const badge = rankBadgeMeta(rank, Boolean(round.judgeVerdict));
  const score = round.judgeVerdict?.candidateScores.find((s) => s.label === active.label);
  const maxPoints = run.rubric.length * 5;

  const artifactsHtml = active.artifacts.length
    ? `<div class="artifact-grid">${active.artifacts
        .map(
          (a) =>
            `<button class="artifact-chip" data-open-file="${esc(a.absolutePath)}">
              <span class="row-left">${iconHtml("file", true)}<span>${esc(a.filename)}</span></span>
              <span class="tiny mono">${formatBytes(a.bytes)}</span>
            </button>`
        )
        .join("")}</div>`
    : "";

  // Build proportional Tool-Trace Waterfall
  let waterfallHtml = "";
  if (active.toolTrace.length) {
    const totalToolMs = Math.max(
      1,
      active.toolTrace.reduce((sum, t) => sum + Math.max(10, t.durationMs), 0)
    );
    let offsetMs = 0;
    const rows = active.toolTrace
      .map((t) => {
        const dur = Math.max(10, t.durationMs);
        const startPct = Math.min(92, (offsetMs / totalToolMs) * 100);
        const widthPct = Math.max(6, Math.min(100 - startPct, (dur / totalToolMs) * 100));
        offsetMs += dur;
        return `
          <div class="waterfall-row" title="#${t.turn} ${esc(t.tool)}(${esc(t.argsSummary)})">
            <span class="waterfall-name">${esc(t.tool)}</span>
            <div class="waterfall-track">
              <div class="waterfall-bar ${t.ok ? "" : "err"}" style="left:${startPct.toFixed(1)}%;width:${widthPct.toFixed(1)}%"></div>
            </div>
            <span class="waterfall-dur">${formatDurationMs(t.durationMs)}</span>
          </div>
        `;
      })
      .join("");

    waterfallHtml = `
      <div class="waterfall-card">
        <div class="row">
          <strong>Tool Trace Waterfall</strong>
          <span class="tiny mono">${formatDurationMs(totalToolMs)} tool time</span>
        </div>
        ${rows}
      </div>
    `;
  }

  return `
    <div class="seat-switcher">${pills}</div>

    <div class="card" style="display:flex;flex-direction:column;gap:9px">
      <div class="row">
        <div class="row-left">
          ${seatIconHtml(run, active)}
          <strong style="font-size:13px">${esc(shortSeatName(active.label))}</strong>
          ${badge ? `<span class="pill ${badge.cls}">${esc(badge.text)}</span>` : ""}
        </div>
        ${score ? `<span class="pill mono ${rank === 1 ? "ok" : "info"}">${score.totalScore}/${maxPoints}</span>` : ""}
      </div>
      <div class="row">
        <span class="tiny mono" style="color:var(--fg-2)">${run.revealed ? esc(active.model) : "Blinded seat"}</span>
        <div class="row-right">
          <span class="mono" style="font-size:11px;font-weight:600">${(active.durationMs / 1000).toFixed(1)}s</span>
          <span class="mono" style="font-size:11px;font-weight:700;color:var(--ok)">${formatCost(active.usage.estimatedCostUsd)}</span>
        </div>
      </div>
      <div class="stat-grid-3">
        <div class="stat-cell">
          <span class="stat-cell-k">Input</span>
          <span class="stat-cell-v">${formatTokens(active.usage.inputTokens)}</span>
        </div>
        <div class="stat-cell">
          <span class="stat-cell-k">Output</span>
          <span class="stat-cell-v">${formatTokens(active.usage.outputTokens)}</span>
        </div>
        <div class="stat-cell">
          <span class="stat-cell-k">Tools</span>
          <span class="stat-cell-v">${active.toolTrace.length} ${active.toolTrace.length === 1 ? "call" : "calls"}</span>
        </div>
      </div>
      ${artifactsHtml}
    </div>

    <div class="md-card">
      <div class="md-header">
        <strong style="font-size:12px">Response</strong>
        <button class="sm" id="btn-copy-cand">${state.copiedCandidate ? "Copied ✓" : "Copy"}</button>
      </div>
      <div class="md-body">${renderMarkdown(active.response || active.error || "_Pending response…_")}</div>
    </div>

    ${
      active.rationale
        ? `<div class="md-card">
            <div class="md-header"><strong style="font-size:12px">Alternatives Considered</strong></div>
            <div class="md-body" style="max-height:220px">${renderMarkdown(active.rationale)}</div>
          </div>`
        : ""
    }

    ${waterfallHtml}
  `;
}

function renderSettings(): string {
  const cfg = state.config;
  const provMap = Object.fromEntries(state.providers.map((p) => [p.provider, p]));
  const providersMeta: Array<{ id: ApiProviderId; name: string }> = [
    { id: "anthropic", name: "Anthropic" },
    { id: "openai", name: "OpenAI" },
    { id: "gemini", name: "Google AI Studio" },
    { id: "xai", name: "xAI (Grok)" },
  ];

  const cardsHtml = providersMeta
    .map(({ id: p, name }) => {
      const st = provMap[p];
      const enabled = cfg?.providers[p]?.enabled ?? st?.enabled ?? p !== "xai";
      const badge = st?.configured
        ? enabled
          ? `<span class="pill ok" data-provider-badge="${p}"><span class="pill-dot"></span>Active</span>`
          : `<span class="pill" data-provider-badge="${p}">Paused</span>`
        : p === "gemini"
        ? `<span class="pill warn" data-provider-badge="${p}">Fallback</span>`
        : `<span class="pill danger" data-provider-badge="${p}">Missing</span>`;

      const discovered = state.discoveredModels[p];
      const modelControl = discovered?.models?.length
        ? `<select id="model-select-${p}">${discovered.models
            .slice(0, 40)
            .map((m) => `<option value="${esc(m)}" ${cfg?.providers[p].model === m ? "selected" : ""}>${esc(m)}</option>`)
            .join("")}</select>`
        : `<input type="text" id="model-input-${p}" value="${esc(cfg?.providers[p].model ?? "")}" placeholder="Model ID" />`;

      return `
        <div class="provider-card ${enabled ? "" : "is-disabled"}" data-provider-card="${p}" data-configured="${st?.configured ? "1" : "0"}">
          <div class="row">
            <div class="row-left">
              ${iconHtml(p)}
              <strong style="font-size:12px">${esc(name)}</strong>
            </div>
            <div class="provider-header-right">
              ${badge}
              <label class="switch" title="Include ${esc(name)} in default runs">
                <input type="checkbox" id="enabled-${p}" data-provider-toggle="${p}" ${enabled ? "checked" : ""} aria-label="Include ${esc(name)} in default runs" />
                <span class="switch-slider"></span>
              </label>
            </div>
          </div>
          <div class="provider-card-fields">
            <input id="key-${p}" type="password" placeholder="${
        st?.configured ? "•••••••••••• (leave blank to keep)" : "Paste API key…"
      }" autocomplete="off" />
            <div class="model-effort-row">
              ${modelControl}
              <select id="effort-${p}" aria-label="${esc(name)} effort">
                ${(["high", "medium", "low", "none"] as const)
                  .map(
                    (ef) =>
                      `<option value="${ef}" ${(cfg?.providers[p].effort ?? "high") === ef ? "selected" : ""}>${
                        ef[0].toUpperCase() + ef.slice(1)
                      }</option>`
                  )
                  .join("")}
              </select>
            </div>
            ${discovered?.error ? `<div class="tiny" style="color:var(--danger)">${esc(discovered.error)}</div>` : ""}
          </div>
        </div>
      `;
    })
    .join("");

  return `
    <div class="security-banner">
      <span class="brand-icon" style="color:var(--ok)">${BRAND_SVGS.lock}</span>
      <div>
        <div style="font-size:11.5px;font-weight:600;color:var(--ok)">Stored locally via app-only tool (chmod 0600)</div>
        <div class="tiny" style="color:var(--fg-2)">Saved to <code class="mono">${esc(state.dotEnvPath || ".env")}</code>. Models never see your keys.</div>
      </div>
    </div>

    ${cardsHtml}

    <div class="card" style="display:flex;flex-direction:column;gap:10px">
      <strong style="font-size:12px">Run Defaults</strong>
      <div class="defaults-select-grid">
        <div class="field-col">
          <span class="metric-label">Cross-Judge</span>
          <select id="cfg-judge">
            ${(["anthropic", "openai", "xai"] as ApiProviderId[])
              .map((p) => `<option value="${p}" ${cfg?.defaultJudgeProvider === p ? "selected" : ""}>${p}</option>`)
              .join("")}
          </select>
        </div>
        <div class="field-col">
          <span class="metric-label">Default Mode</span>
          <select id="cfg-mode">
            <option value="grounded" ${cfg?.defaultMode === "grounded" ? "selected" : ""}>Grounded</option>
            <option value="tools" ${cfg?.defaultMode === "tools" ? "selected" : ""}>Tools</option>
          </select>
        </div>
      </div>

      <label class="toggle-row">
        <span class="muted">Run peer reactions automatically</span>
        <span class="switch"><input type="checkbox" id="cfg-reactions" ${cfg?.defaultRunReactions ? "checked" : ""} /><span class="switch-slider"></span></span>
      </label>

      <label class="toggle-row">
        <span class="muted">Blind seats by default</span>
        <span class="switch"><input type="checkbox" id="cfg-blind" ${cfg?.blindByDefault ? "checked" : ""} /><span class="switch-slider"></span></span>
      </label>

      <label class="toggle-row">
        <span class="muted">Use Antigravity Gemini fallback if no key</span>
        <span class="switch"><input type="checkbox" id="cfg-gemini" ${cfg?.includeNativeGemini ? "checked" : ""} /><span class="switch-slider"></span></span>
      </label>
    </div>
  `;
}

function renderActionBar(): string {
  if (state.tab === "settings") {
    return `
      <div class="action-bar">
        <div class="row">
          <button id="btn-detect-models" ${state.busy ? "disabled" : ""}>Detect Live Models</button>
          <button class="primary" id="btn-save-settings" ${state.busy ? "disabled" : ""}>Save Settings</button>
        </div>
      </div>
    `;
  }

  const run = state.activeRun;
  if (!run) return "";
  if (!state.canMessage && !state.canUpdateContext) return "";

  const base = shortSeatName(
    state.selectedBaseLabel || latestRound(run)?.judgeVerdict?.recommendedBaseLabel || "Candidate A"
  );
  const graftCount = state.selectedGraftKeys.size;
  const bumpCls = Date.now() - state.justBumpedGraftAt < 350 ? "graft-pill-bump" : "";
  const showRound2 = state.tab === "claims" || graftCount > 0;

  return `
    <div class="action-bar">
      <div class="row">
        <div class="row-left">
          <strong style="font-size:11.5px">Base: ${esc(base)}</strong>
          ${
            graftCount > 0
              ? `<span class="pill info ${bumpCls}">+${graftCount} ${graftCount === 1 ? "graft" : "grafts"}</span>`
              : ""
          }
        </div>
        <button class="primary" id="btn-synthesize">Synthesize in Chat</button>
      </div>
      ${
        showRound2
          ? `<div class="row" style="gap:6px">
              <input type="text" id="round2-input" style="flex:1;min-width:0" placeholder="Steer Round 2 with checked claims…" value="${esc(state.round2Prompt)}" />
              <button id="btn-round2">Round 2</button>
            </div>`
          : ""
      }
    </div>
  `;
}

function render(force = false): boolean {
  const sig = computeSignature();
  if (!force && sig === prevRenderedSignature) {
    return false;
  }
  prevRenderedSignature = sig;

  const root = document.getElementById("root");
  if (!root) return false;

  // Preserve scroll positions across structural updates
  const prevWinScroll = window.scrollY;
  const prevMdScroll = document.querySelector<HTMLElement>(".md-body")?.scrollTop ?? 0;

  let body = "";
  if (state.tab === "overview") body = renderOverview();
  else if (state.tab === "claims") body = renderClaimMap();
  else if (state.tab === "candidates") body = renderCandidates();
  else body = renderSettings();

  root.innerHTML = `
    <div class="shell">
      ${renderTopbar()}
      ${renderStepper()}
      ${renderTabs()}
      <div class="content">
        ${state.busy ? `<div class="toast"><span class="pill-dot pulse"></span>${esc(state.busy)}</div>` : ""}
        ${state.toast ? `<div class="toast">${esc(state.toast)}</div>` : ""}
        ${body}
      </div>
      ${renderActionBar()}
    </div>
  `;

  bindEvents();

  window.scrollTo(0, prevWinScroll);
  const mdEl = document.querySelector<HTMLElement>(".md-body");
  if (mdEl && prevMdScroll > 0) mdEl.scrollTop = prevMdScroll;
  return true;
}

function bindEvents() {
  document.getElementById("run-select")?.addEventListener("change", (e) => {
    const id = (e.target as HTMLSelectElement).value;
    state.selectedBaseLabel = null;
    state.selectedGraftKeys.clear();
    void refreshState(id);
  });

  document.getElementById("btn-refresh")?.addEventListener("click", () => {
    void refreshState(state.activeRun?.id);
  });

  document.getElementById("btn-goto-settings")?.addEventListener("click", () => {
    state.tab = "settings";
    render(true);
  });

  document.getElementById("btn-reveal")?.addEventListener("click", async () => {
    if (!state.activeRun) return;
    const next = !state.activeRun.revealed;
    if (next) state.justRevealedAt = Date.now();
    const res = await app.callServerTool({
      name: "app_toggle_reveal",
      arguments: { run_id: state.activeRun.id, revealed: next },
    });
    applyPayload(res.structuredContent as Record<string, unknown> | undefined);
  });

  document.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.tab = btn.dataset.tab as UiState["tab"];
      render(true);
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-claim-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.claimFilter = (btn.dataset.claimFilter as UiState["claimFilter"]) ?? "All";
      render(true);
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-pick-base]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedBaseLabel = btn.dataset.pickBase ?? null;
      render(true);
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-view-cand]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedCandidateLabel = btn.dataset.viewCand ?? null;
      state.tab = "candidates";
      render(true);
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-select-cand]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedCandidateLabel = btn.dataset.selectCand ?? null;
      state.copiedCandidate = false;
      render(true);
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-open-file]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.openFile) void openFileInAntigravity(btn.dataset.openFile);
    });
  });

  document.getElementById("btn-copy-cand")?.addEventListener("click", async () => {
    const round = latestRound(state.activeRun);
    const active = round?.candidates.find((c) => c.label === state.selectedCandidateLabel) ?? round?.candidates[0];
    if (!active?.response) return;
    try {
      await navigator.clipboard.writeText(active.response);
      state.copiedCandidate = true;
      render(true);
      setTimeout(() => {
        state.copiedCandidate = false;
        render(true);
      }, 1800);
    } catch {
      showToast("Clipboard unavailable in this view.");
    }
  });

  document.querySelectorAll<HTMLInputElement>("[data-graft-key]").forEach((cb) => {
    cb.addEventListener("change", () => {
      const k = cb.dataset.graftKey ?? "";
      if (cb.checked) state.selectedGraftKeys.add(k);
      else state.selectedGraftKeys.delete(k);
      state.justBumpedGraftAt = Date.now();
      render(true);
    });
  });

  document.getElementById("btn-run-reactions")?.addEventListener("click", async () => {
    if (!state.activeRun) return;
    state.busy = "Running blinded peer reactions across labs…";
    render(true);
    try {
      const res = await app.callServerTool({
        name: "app_run_reactions",
        arguments: { run_id: state.activeRun.id },
      });
      applyPayload(res.structuredContent as Record<string, unknown> | undefined);
      showToast("Peer reactions complete.");
    } catch (err) {
      showToast(`Reactions failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      state.busy = null;
      render(true);
    }
  });

  document.getElementById("btn-run-judge")?.addEventListener("click", async () => {
    if (!state.activeRun) return;
    state.busy = "Running blinded cross-vendor judge…";
    render(true);
    try {
      const res = await app.callServerTool({
        name: "app_run_judge",
        arguments: { run_id: state.activeRun.id },
      });
      applyPayload(res.structuredContent as Record<string, unknown> | undefined);
      showToast("Judge scorecard ready.");
    } catch (err) {
      showToast(`Judge failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      state.busy = null;
      render(true);
    }
  });

  document.getElementById("btn-detect-models")?.addEventListener("click", async () => {
    state.busy = "Detecting live models across all providers…";
    render(true);
    try {
      const res = await app.callServerTool({
        name: "app_detect_models",
        arguments: { force_refresh: true },
      });
      state.discoveredModels = (res.structuredContent ?? {}) as UiState["discoveredModels"];
      showToast("Detected live models.");
    } catch (err) {
      showToast(`Model detection failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      state.busy = null;
      render(true);
    }
  });

  document.querySelectorAll<HTMLInputElement>("[data-provider-toggle]").forEach((el) => {
    el.addEventListener("change", () => {
      const p = el.dataset.providerToggle;
      if (!p) return;
      const on = el.checked;
      const card = document.querySelector<HTMLElement>(`[data-provider-card="${p}"]`);
      const badge = document.querySelector<HTMLElement>(`[data-provider-badge="${p}"]`);
      card?.classList.toggle("is-disabled", !on);
      if (badge && card?.dataset.configured === "1") {
        badge.className = on ? "pill ok" : "pill";
        badge.innerHTML = on ? `<span class="pill-dot"></span>Active` : "Paused";
      }
    });
  });

  document.getElementById("btn-save-settings")?.addEventListener("click", async () => {
    const keyUpdates: Record<string, string> = {};
    for (const p of ["anthropic", "openai", "xai", "gemini"] as const) {
      const el = document.getElementById(`key-${p}`) as HTMLInputElement | null;
      if (el && el.value.trim()) keyUpdates[p] = el.value.trim();
    }

    const readModel = (p: ApiProviderId) => {
      const sel = document.getElementById(`model-select-${p}`) as HTMLSelectElement | null;
      const inp = document.getElementById(`model-input-${p}`) as HTMLInputElement | null;
      return (sel?.value ?? inp?.value ?? "").trim() || undefined;
    };

    const readEffort = (p: ApiProviderId) =>
      (document.getElementById(`effort-${p}`) as HTMLSelectElement | null)?.value || undefined;

    const readEnabled = (p: ApiProviderId) =>
      (document.getElementById(`enabled-${p}`) as HTMLInputElement | null)?.checked;

    const configPayload = {
      anthropicModel: readModel("anthropic"),
      openaiModel: readModel("openai"),
      xaiModel: readModel("xai"),
      geminiModel: readModel("gemini"),
      anthropicEffort: readEffort("anthropic"),
      openaiEffort: readEffort("openai"),
      xaiEffort: readEffort("xai"),
      geminiEffort: readEffort("gemini"),
      anthropicEnabled: readEnabled("anthropic"),
      openaiEnabled: readEnabled("openai"),
      xaiEnabled: readEnabled("xai"),
      geminiEnabled: readEnabled("gemini"),
      includeNativeGemini: (document.getElementById("cfg-gemini") as HTMLInputElement | null)?.checked,
      defaultJudgeProvider: (document.getElementById("cfg-judge") as HTMLSelectElement | null)?.value,
      defaultMode: (document.getElementById("cfg-mode") as HTMLSelectElement | null)?.value,
      defaultRunReactions: (document.getElementById("cfg-reactions") as HTMLInputElement | null)?.checked,
      blindByDefault: (document.getElementById("cfg-blind") as HTMLInputElement | null)?.checked,
    };

    state.busy = "Saving keys and settings…";
    render(true);
    try {
      let savedKeys: string[] = [];
      if (Object.keys(keyUpdates).length) {
        const keyRes = await app.callServerTool({ name: "app_save_keys", arguments: keyUpdates });
        if (keyRes.isError) {
          throw new Error(
            String((keyRes.content?.[0] as { text?: string } | undefined)?.text ?? "Failed to save API keys")
          );
        }
        const sc = keyRes.structuredContent as { saved?: string[] } | undefined;
        savedKeys = sc?.saved ?? Object.keys(keyUpdates);
      }

      const cfgRes = await app.callServerTool({
        name: "app_save_config",
        arguments: configPayload,
      });
      if (cfgRes.isError) {
        throw new Error(
          String((cfgRes.content?.[0] as { text?: string } | undefined)?.text ?? "Failed to save config")
        );
      }

      await refreshState(state.activeRun?.id, true);
      showToast(savedKeys.length ? `Saved keys (${savedKeys.join(", ")}) and settings.` : "Saved settings.");
    } catch (err) {
      showToast(`Save failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      state.busy = null;
      render(true);
    }
  });

  document.getElementById("round2-input")?.addEventListener("input", (e) => {
    state.round2Prompt = (e.target as HTMLInputElement).value;
  });

  document.getElementById("btn-synthesize")?.addEventListener("click", () => {
    if (!state.activeRun) return;
    const base =
      state.selectedBaseLabel || latestRound(state.activeRun)?.judgeVerdict?.recommendedBaseLabel || "Candidate A";
    const grafts = Array.from(state.selectedGraftKeys);
    const msg = [
      `For Arena run \`${state.activeRun.id}\`: use **${base}** as the base.`,
      grafts.length
        ? `Fold in these selected grafts/claims:\n${grafts.map((g) => `- ${g}`).join("\n")}`
        : "Review the losing candidates for any 1-2 high-value grafts to fold in.",
      "Proceed with Phase E (Graft) and Phase F (Verify).",
    ].join("\n\n");
    void sendToConversation(msg);
  });

  document.getElementById("btn-round2")?.addEventListener("click", () => {
    if (!state.activeRun) return;
    const prompt = state.round2Prompt.trim() || "Resolve the contested points and produce a sharper final proposal.";
    const selected = Array.from(state.selectedGraftKeys);
    const msg = [
      `Run Round 2 on Arena run \`${state.activeRun.id}\` with steering prompt: "${prompt}"`,
      selected.length ? `Forward these selected claims as snippets:\n${selected.map((s) => `- ${s}`).join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    void sendToConversation(msg);
  });
}

// Register handlers BEFORE connect() so no notification is missed
app.ontoolinput = () => {
  state.busy = "Updating Arena…";
  render(true);
};

app.ontoolresult = (result) => {
  state.busy = null;
  applyPayload(result.structuredContent as Record<string, unknown> | undefined);
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  render(true);
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  state.canMessage = Boolean(caps?.message);
  state.canUpdateContext = Boolean(caps?.updateModelContext);

  if (!state.activeRun) {
    await refreshState(undefined, true);
  } else {
    render(true);
  }

  // Smooth 10Hz client-side telemetry ticker (patches only timer & lane bar nodes!)
  setInterval(tickLiveTelemetry, 100);

  // Background state poll every 1.8s while a run is actively executing
  setInterval(() => {
    if (isRunActive(state.activeRun)) {
      void refreshState(state.activeRun?.id, true);
    }
  }, 1800);
}

void boot();
