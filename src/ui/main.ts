import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import type { ApiProviderId, ArenaConfig, CandidateResult, ProviderStatus } from "../shared/types.js";
import {
  computeLanePct,
  computeSignature,
  applyDraftInput,
  buildRound2Message,
  buildSynthesisMessage,
  normalizeExaStatus,
  normalizeLiveProgress,
  normalizeProviders,
  normalizeRun,
  normalizeRunSummaries,
  renderErrorCard,
  createInitialViewState,
  draftConfigPayload,
  draftFromConfig,
  draftKeyUpdates,
  formatCost,
  isTrimmedResponse,
  getLiveDurationMs,
  getLiveElapsedRunMs,
  isRacingCandidates,
  isRunActive,
  dropStaleSelections,
  latestRound,
  renderApp,
  type SettingsDraft,
  type ViewState,
} from "../shared/ui-view.js";
import { createMarkdownRenderer } from "../shared/ui-markdown.js";

type UiState = ViewState;

const state: UiState = createInitialViewState();

const app = new App({ name: "Model Arena", version: "0.2.0" }, {});
const markdownDeps = createMarkdownRenderer(window);

// Tracks previous candidate statuses & costs so we trigger lock-in animations and cost roll-ups
const prevCandidateStatus = new Map<string, CandidateResult["status"]>();
let prevRenderedSignature = "";
let prevDisplayedTotalCost = 0;

// ── State Sync, Smart Diffing & Cost Roll-Up ─────────────────────────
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
  state.loaded = true;
  const oldTotalCost = state.activeRun?.totalEstimatedCostUsd ?? 0;

  if ("activeRun" in sc) {
    const nextRun = normalizeRun(sc.activeRun);
    const prevRunId = state.activeRun?.id;
    const prevRound = latestRound(state.activeRun);
    const prevRoundIdx = prevRound?.roundIndex;
    state.activeRun = nextRun;
    if (nextRun?.id === prevRunId && latestRound(nextRun)?.roundIndex === prevRoundIdx) {
      dropStaleSelections(prevRound, latestRound(nextRun), state.selectedGraftKeys);
    }

    if (nextRun && nextRun.id !== prevRunId) {
      prevCandidateStatus.clear();
      state.liveProgress = {};
      state.fullTextStatus = "idle";
      state.recentlyLockedLabels.clear();
    }
    // Selections (base, claim/graft checkboxes, open composer) belong to one round of one run.
    if (nextRun?.id !== prevRunId || latestRound(nextRun)?.roundIndex !== prevRoundIdx) {
      if (prevRunId !== undefined) {
        state.selectedBaseLabel = null;
        state.selectedGraftKeys.clear();
        state.composer = null;
      }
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
  if ("liveProgress" in sc) state.liveProgress = normalizeLiveProgress(sc.liveProgress);
  if (Array.isArray(sc.runs)) state.runs = normalizeRunSummaries(sc.runs);
  if (Array.isArray(sc.providers)) state.providers = normalizeProviders(sc.providers);
  if ("exa" in sc && sc.exa) state.exa = normalizeExaStatus(sc.exa);
  if (sc.config) state.config = sc.config as ArenaConfig;
  if (typeof sc.dotEnvPath === "string") state.dotEnvPath = sc.dotEnvPath;
  if (sc.pythonSandbox && typeof sc.pythonSandbox === "object") {
    state.osSandbox = (sc.pythonSandbox as { sandboxed?: unknown }).sandboxed === true;
  }
  // Seed the Settings draft from saved config, but never clobber unsaved edits.
  if ((sc.config || Array.isArray(sc.providers) || "exa" in sc) && (!state.settingsDraft || !state.settingsDraft.dirty)) {
    state.settingsDraft = draftFromConfig(state.config, state.providers);
  }

  const didRender = render(false);
  const newTotalCost = state.activeRun?.totalEstimatedCostUsd ?? 0;
  if (didRender && newTotalCost > oldTotalCost + 0.00005) {
    document.querySelectorAll<HTMLElement>("[data-total-cost]").forEach((el) => {
      animateCostRollup(el, prevDisplayedTotalCost, newTotalCost);
    });
  }
  prevDisplayedTotalCost = newTotalCost;
}

let lastRefreshError = "";

async function refreshState(runId?: string, silent = false): Promise<boolean> {
  if (!silent) {
    state.isRefreshing = true;
    render(true);
  }
  try {
    const res = await app.callServerTool({
      name: "app_get_state",
      arguments: runId ? { run_id: runId } : {},
    });
    if (res.isError) throw new Error(toolErrorText(res, "Server returned an error"));
    applyPayload(res.structuredContent as Record<string, unknown> | undefined);
    return true;
  } catch (err) {
    lastRefreshError = err instanceof Error ? err.message : String(err);
    if (!silent) {
      showToast(`Refresh failed: ${lastRefreshError}`);
    }
    return false;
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

async function sendToConversation(text: string): Promise<boolean> {
  try {
    if (state.canMessage) {
      await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
      showToast("Sent to Antigravity conversation.");
      return true;
    }
    if (state.canUpdateContext) {
      await app.updateModelContext({ content: [{ type: "text", text }] });
      showToast("Attached to your next message.");
      return true;
    }
    showToast("Open this panel inside a conversation to send actions directly.");
  } catch (err) {
    showToast(`Could not send: ${err instanceof Error ? err.message : String(err)}`);
  }
  return false;
}

// ── Targeted 10Hz Live Ticker (ZERO DOM wipes!) ──────────────────────
function tickLiveTelemetry() {
  const run = state.activeRun;
  const round = latestRound(run);
  if (!run || !round || !isRacingCandidates(run, round)) return;

  const now = Date.now();
  const elapsedMs = getLiveElapsedRunMs(run, round, now, state.seatFirstSeenMs);
  const elapsedEl = document.querySelector<HTMLElement>("[data-live-elapsed]");
  if (elapsedEl) {
    elapsedEl.textContent = `${(elapsedMs / 1000).toFixed(1)}s`;
  }

  for (const c of round.candidates) {
    if (c.status !== "running") continue;
    const ms = getLiveDurationMs(run, round, c, now, state.seatFirstSeenMs);
    const timerEl = document.querySelector<HTMLElement>(`[data-seat-timer="${CSS.escape(c.label)}"]`);
    if (timerEl) {
      timerEl.textContent = `${(ms / 1000).toFixed(1)}s`;
    }
    const barEl = document.querySelector<HTMLElement>(`[data-seat-bar="${CSS.escape(c.label)}"]`);
    if (barEl) {
      barEl.style.width = `${computeLanePct(run, round, c, now, state.seatFirstSeenMs)}%`;
    }
  }
}


function render(force = false): boolean {
  const sig = computeSignature(state, Date.now());
  if (!force && sig === prevRenderedSignature) {
    return false;
  }
  prevRenderedSignature = sig;

  const root = document.getElementById("root");
  if (!root) return false;

  // Preserve scroll positions and keyboard focus across structural updates
  const prevWinScroll = window.scrollY;
  const prevMdScroll = document.querySelector<HTMLElement>(".md-body")?.scrollTop ?? 0;
  const focused = document.activeElement as HTMLInputElement | null;
  const focusId = focused && root.contains(focused) && focused.id ? focused.id : null;
  let selStart: number | null = null;
  let selEnd: number | null = null;
  try {
    selStart = focused?.selectionStart ?? null;
    selEnd = focused?.selectionEnd ?? null;
  } catch {
    // selectionStart throws on checkbox/select elements
  }

  try {
    root.innerHTML = renderApp(state, Date.now(), markdownDeps);
    bindEvents();
    if (state.tab === "candidates" && state.fullTextStatus === "idle" && isTrimmedResponse(activeCandidate()?.response ?? "")) {
      queueMicrotask(() => void ensureFullText());
    }
  } catch (err) {
    // renderApp never throws, but event binding or a host quirk might: never leave the pane blank.
    root.innerHTML = renderErrorCard(err);
    document.getElementById("btn-refresh")?.addEventListener("click", () => {
      void refreshState(state.activeRun?.id);
    });
    return true;
  }

  if (focusId) {
    const el = document.getElementById(focusId) as HTMLInputElement | null;
    if (el) {
      el.focus({ preventScroll: true });
      try {
        if (selStart !== null && selEnd !== null) el.setSelectionRange(selStart, selEnd);
      } catch {
        // not a text input
      }
    }
  }

  window.scrollTo(0, prevWinScroll);
  const mdEl = document.querySelector<HTMLElement>(".md-body");
  if (mdEl && prevMdScroll > 0) mdEl.scrollTop = prevMdScroll;
  return true;
}

// ── Full text for trimmed responses ──────────────────────────────────
function activeCandidate() {
  const round = latestRound(state.activeRun);
  return round?.candidates.find((c) => c.label === state.selectedCandidateLabel) ?? round?.candidates[0];
}

/**
 * Older servers trim responses over 24k chars in tool-result payloads. app_get_state is
 * never trimmed, so reload through it; if the text is still trimmed, mark the view failed
 * so the pane says it is showing a preview.
 */
async function ensureFullText(): Promise<void> {
  const run = state.activeRun;
  if (!run || !isTrimmedResponse(activeCandidate()?.response ?? "")) return;
  if (state.fullTextStatus !== "idle") return;
  state.fullTextStatus = "loading";
  render(true);
  const ok = await refreshState(run.id, true);
  state.fullTextStatus = ok && !isTrimmedResponse(activeCandidate()?.response ?? "") ? "idle" : "failed";
  render(true);
}

// ── Settings: draft-backed form, key save, model detection ───────────
function ensureDraft(): SettingsDraft {
  if (!state.settingsDraft) state.settingsDraft = draftFromConfig(state.config, state.providers);
  return state.settingsDraft;
}

function toolErrorText(res: { content?: unknown[] }, fallback: string): string {
  const first = res.content?.[0] as { text?: unknown } | undefined;
  return typeof first?.text === "string" && first.text ? first.text : fallback;
}

/**
 * Saves any typed API keys via the app-only app_save_keys tool. On success the saved
 * keys are cleared from the draft (they now live in the 0600 .env); on failure the
 * draft is left untouched so nothing the user typed is lost. Returns saved provider ids.
 */
async function saveTypedKeys(): Promise<string[]> {
  const draft = ensureDraft();
  const updates = draftKeyUpdates(draft);
  if (!Object.keys(updates).length) return [];
  const res = await app.callServerTool({ name: "app_save_keys", arguments: updates });
  if (res.isError) throw new Error(toolErrorText(res, "Failed to save API keys"));
  const sc = res.structuredContent as { saved?: unknown; providers?: unknown; exa?: unknown } | undefined;
  const saved = Array.isArray(sc?.saved) ? sc!.saved.map(String) : Object.keys(updates);
  for (const p of Object.keys(updates)) {
    if (p === "exa") draft.exaKey = "";
    else if (p in draft.providers) draft.providers[p as ApiProviderId].key = "";
  }
  if (Array.isArray(sc?.providers)) state.providers = sc!.providers as ProviderStatus[];
  if (sc && "exa" in sc && sc.exa) state.exa = normalizeExaStatus(sc.exa);
  return saved;
}

async function saveSettings(): Promise<void> {
  const draft = ensureDraft();
  state.busy = "Saving keys and settings…";
  render(true);
  try {
    const savedKeys = await saveTypedKeys();
    const cfgRes = await app.callServerTool({ name: "app_save_config", arguments: draftConfigPayload(draft) });
    if (cfgRes.isError) throw new Error(toolErrorText(cfgRes, "Failed to save config"));
    draft.dirty = false;
    applyPayload(cfgRes.structuredContent as Record<string, unknown> | undefined);
    await refreshState(state.activeRun?.id, true);
    showToast(savedKeys.length ? `Saved keys (${savedKeys.join(", ")}) and settings.` : "Saved settings.");
  } catch (err) {
    // Draft (including any keys not yet saved) is intentionally kept so the user can retry.
    showToast(`Save failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    state.busy = null;
    render(true);
  }
}

async function detectModels(): Promise<void> {
  state.busy = "Detecting live models across all providers…";
  render(true);
  try {
    // The server only reads saved keys, so persist anything typed first.
    const savedKeys = await saveTypedKeys();
    const res = await app.callServerTool({ name: "app_detect_models", arguments: { force_refresh: true } });
    if (res.isError) throw new Error(toolErrorText(res, "Model detection failed"));
    state.discoveredModels = (res.structuredContent ?? {}) as UiState["discoveredModels"];
    showToast(savedKeys.length ? `Saved keys (${savedKeys.join(", ")}) and detected live models.` : "Detected live models.");
  } catch (err) {
    showToast(`Model detection failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    state.busy = null;
    render(true);
  }
}

function bindSettingsEvents() {
  document.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-draft]").forEach((el) => {
    const isCheckbox = el instanceof HTMLInputElement && el.type === "checkbox";
    const isText = el instanceof HTMLInputElement && !isCheckbox;
    const onChange = () => {
      const field = el.dataset.draft ?? "";
      const value = isCheckbox ? (el as HTMLInputElement).checked : el.value;
      if (!applyDraftInput(ensureDraft(), field, value)) return;
      // Text fields update silently (no re-render while typing); toggles/selects re-render
      // so badges and the unsaved-changes note stay in sync.
      if (!isText) render(true);
    };
    el.addEventListener(isText ? "input" : "change", onChange);
  });

  document.getElementById("btn-detect-models")?.addEventListener("click", () => void detectModels());
  document.getElementById("btn-save-settings")?.addEventListener("click", () => void saveSettings());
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

  document.getElementById("btn-cancel-run")?.addEventListener("click", async () => {
    const runId = state.activeRun?.id;
    if (!runId) return;
    try {
      const res = await app.callServerTool({ name: "app_cancel_run", arguments: { run_id: runId } });
      const cancelled = (res.structuredContent as { cancelled?: boolean } | undefined)?.cancelled === true;
      showToast(cancelled ? "Stopping the run…" : "Nothing is running for this run in the server.");
    } catch (err) {
      showToast(`Could not stop the run: ${err instanceof Error ? err.message : String(err)}`);
    }
    void refreshState(runId, true);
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

  // WAI-ARIA tabs pattern: Left/Right/Home/End move between tabs and activate them.
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  tabs.forEach((btn, idx) => {
    btn.addEventListener("keydown", (e) => {
      let next = -1;
      if (e.key === "ArrowRight") next = (idx + 1) % tabs.length;
      else if (e.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = tabs.length - 1;
      if (next < 0) return;
      e.preventDefault();
      state.tab = tabs[next].dataset.tab as UiState["tab"];
      render(true);
      document.getElementById(`tab-${state.tab}`)?.focus();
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
    if (isTrimmedResponse(activeCandidate()?.response ?? "")) {
      state.fullTextStatus = "idle"; // explicit user action: retry even after a failure
      await ensureFullText();
    }
    const active = activeCandidate();
    if (!active?.response) return;
    try {
      await navigator.clipboard.writeText(active.response);
      if (isTrimmedResponse(active.response)) {
        showToast("Copied the trimmed preview only: the full text could not be loaded.");
      }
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

  bindSettingsEvents();

  document.getElementById("round2-input")?.addEventListener("input", (e) => {
    state.round2Prompt = (e.target as HTMLInputElement).value;
  });

  // Synthesize / Round 2 open an editable preview; nothing is sent until the user presses Send.
  document.getElementById("btn-synthesize")?.addEventListener("click", () => {
    if (!state.activeRun) return;
    state.composer = {
      kind: "synthesize",
      text: buildSynthesisMessage(state.activeRun, state.selectedBaseLabel, state.selectedGraftKeys),
    };
    render(true);
    document.getElementById("composer-text")?.focus();
  });

  document.getElementById("btn-round2")?.addEventListener("click", () => {
    if (!state.activeRun) return;
    state.composer = {
      kind: "round2",
      text: buildRound2Message(state.activeRun, state.round2Prompt, state.selectedGraftKeys),
    };
    render(true);
    document.getElementById("composer-text")?.focus();
  });

  document.getElementById("composer-text")?.addEventListener("input", (e) => {
    if (state.composer) state.composer.text = (e.target as HTMLTextAreaElement).value;
  });

  document.getElementById("btn-composer-cancel")?.addEventListener("click", () => {
    state.composer = null;
    render(true);
  });

  document.getElementById("btn-composer-send")?.addEventListener("click", async () => {
    const text = state.composer?.text.trim();
    if (!text) return;
    const ok = await sendToConversation(text);
    if (ok) {
      state.composer = null;
      render(true);
    }
  });
}

// Register handlers BEFORE connect() so no notification is missed
app.ontoolinput = () => {
  state.busy = "Updating Arena…";
  render(true);
};

// If the user or host cancels the tool call, no result will arrive: never leave `busy` stuck.
app.ontoolcancelled = (params) => {
  state.busy = null;
  const reason = (params as { reason?: unknown } | undefined)?.reason;
  showToast(typeof reason === "string" && reason ? `Arena action cancelled: ${reason}` : "Arena action cancelled.");
};

/**
 * Newer servers keep LLM-visible arena_* results free of run data (it leaked the unblinded
 * vendor map to the coordinating model) and return only { activeRunId, refresh: true }.
 * Those results are a cue to load full state through the app-only app_get_state tool.
 */
function isRefreshOnlyPayload(sc: Record<string, unknown> | undefined): boolean {
  if (!sc || "activeRun" in sc) return false;
  return sc.refresh === true || "activeRunId" in sc;
}

app.ontoolresult = (result) => {
  state.busy = null;
  const sc = result.structuredContent as Record<string, unknown> | undefined;
  if (isRefreshOnlyPayload(sc)) {
    const runId = typeof sc!.activeRunId === "string" && sc!.activeRunId ? sc!.activeRunId : undefined;
    render(true);
    void refreshState(runId, true);
    return;
  }
  // Older servers embed the run directly.
  applyPayload(sc);
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

/**
 * Links inside rendered model output never navigate the iframe: every click on an anchor
 * is cancelled, and http(s) URLs are handed to the host's openLink (which may ask the user).
 */
async function openExternalLink(url: string) {
  if (!/^https?:\/\//i.test(url)) return;
  if (!state.canOpenLinks) {
    showToast(`Link: ${url}`);
    return;
  }
  try {
    const res = await app.openLink({ url });
    if ((res as { isError?: boolean } | undefined)?.isError) showToast(`The host declined to open ${url}`);
  } catch (err) {
    showToast(`Could not open link: ${err instanceof Error ? err.message : String(err)}`);
  }
}

document.addEventListener("click", (e) => {
  const target = e.target as Element | null;
  const anchor = target?.closest?.("a");
  if (!anchor) return;
  e.preventDefault();
  void openExternalLink(anchor.getAttribute("href") ?? "");
});

const POLL_MS = 1800;

function isPaneHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

async function boot() {
  render(true);
  try {
    await app.connect();
  } catch (err) {
    state.connectError = err instanceof Error ? err.message : String(err);
    render(true);
    return;
  }
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  state.canMessage = Boolean(caps?.message);
  state.canUpdateContext = Boolean(caps?.updateModelContext);
  state.canOpenLinks = Boolean(caps?.openLinks);

  if (!state.activeRun) {
    const ok = await refreshState(undefined, true);
    if (!ok && !state.loaded) {
      state.loaded = true;
      showToast(`Could not load Arena state: ${lastRefreshError || "unknown error"}. Press Refresh to retry.`);
    }
  } else {
    render(true);
  }

  // Smooth 10Hz client-side telemetry ticker (patches only timer & lane bar nodes!)
  setInterval(() => {
    if (!isPaneHidden()) tickLiveTelemetry();
  }, 100);

  // Background state poll while a run is actively executing; paused while the pane is hidden.
  setInterval(() => {
    if (isPaneHidden()) return;
    if (isRunActive(state.activeRun)) {
      void refreshState(state.activeRun?.id, true).then(() => render(false));
    }
  }, POLL_MS);

  document.addEventListener("visibilitychange", () => {
    if (!isPaneHidden() && isRunActive(state.activeRun)) void refreshState(state.activeRun?.id, true);
  });
}

void boot();

