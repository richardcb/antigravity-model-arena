import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import type { ApiProviderId, ArenaConfig, ArenaRun, CandidateResult, ProviderStatus, RunSummary } from "../shared/types.js";
import {
  computeLanePct,
  computeSignature,
  createInitialViewState,
  formatCost,
  getLiveDurationMs,
  getLiveElapsedRunMs,
  isRacingCandidates,
  isRunActive,
  latestRound,
  renderApp,
  type ViewState,
} from "../shared/ui-view.js";

type UiState = ViewState;

const state: UiState = createInitialViewState();

const app = new App({ name: "Model Arena", version: "0.2.0" }, {});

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
  const sig = computeSignature(state);
  if (!force && sig === prevRenderedSignature) {
    return false;
  }
  prevRenderedSignature = sig;

  const root = document.getElementById("root");
  if (!root) return false;

  // Preserve scroll positions across structural updates
  const prevWinScroll = window.scrollY;
  const prevMdScroll = document.querySelector<HTMLElement>(".md-body")?.scrollTop ?? 0;

  root.innerHTML = renderApp(state, Date.now());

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
