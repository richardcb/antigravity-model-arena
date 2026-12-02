import test from "node:test";
import assert from "node:assert/strict";
import {
  createInitialViewState,
  draftFromConfig,
  explainSeatError,
  isStalled,
  renderApp,
  STALL_MS,
  type ViewState,
} from "../shared/ui-view.js";
import { makeCandidate, makeConfig, makeRun, parseHtml, textOf } from "./ui-fixtures.js";
import { bootPane } from "./ui-harness.js";

const NOW = Date.parse("2026-01-01T01:00:00Z");

function st(run: ViewState["activeRun"], tab: ViewState["tab"] = "overview"): ViewState {
  const s = createInitialViewState();
  s.activeRun = run;
  s.tab = tab;
  s.loaded = true;
  return s;
}

test("ui failures: common provider errors get a plain-language reason", () => {
  assert.equal(explainSeatError("Anthropic HTTP 401: invalid x-api-key").headline, "Key rejected");
  assert.equal(explainSeatError("OpenAI HTTP 403: forbidden").headline, "Key rejected");
  assert.equal(explainSeatError("xai HTTP 429: Too Many Requests").headline, "Rate limited");
  assert.equal(explainSeatError("The operation was aborted due to timeout").headline, "Timed out");
  assert.equal(explainSeatError("Gemini HTTP 404: model not found").headline, "Model not found");
  assert.equal(explainSeatError("weird").headline, "Seat failed");
  assert.equal(explainSeatError(undefined).headline, "Seat failed");
});

test("ui failures: failed seats show a reason and the raw error collapsed, on Overview and Candidates", () => {
  const run = makeRun(null);
  run.rounds[0].candidates = [
    makeCandidate("Candidate A", { status: "failed", response: "", error: "Anthropic HTTP 401: invalid x-api-key" }),
    makeCandidate("Candidate B", { status: "completed", error: undefined }),
  ];
  const overview = renderApp(st(run), NOW);
  const text = textOf(overview);
  assert.match(text, /Key rejected/);
  assert.match(text, /rejected the API key \(401\/403\)/);
  const doc = parseHtml(overview);
  const details = doc.querySelector(".seat-error-block details")!;
  assert.ok(details && !details.hasAttribute("open"), "raw detail collapsed");
  assert.match(details.textContent ?? "", /invalid x-api-key/);

  const s = st(run, "candidates");
  s.selectedCandidateLabel = "Candidate A";
  const cand = textOf(renderApp(s, NOW));
  assert.match(cand, /rejected the API key/);
  assert.match(cand, /No response: this seat failed\./);
  assert.doesNotMatch(renderApp(s, NOW), /_Pending/);
});

test("ui failures: reactionErrors render as visible chips on the Claim Map", () => {
  const run = makeRun(null);
  run.rounds[0].reactionErrors = { "Candidate B": "xai HTTP 429: rate limit" };
  const html = renderApp(st(run, "claims"), NOW);
  assert.match(textOf(html), /Reactions missing from 1 seat: Candidate B: Rate limited/);
  run.rounds[0].claimMap = [];
  assert.match(textOf(renderApp(st(run, "claims"), NOW)), /Candidate B: Rate limited/, "also in the empty state");
});

test("ui failures: Settings warns when a seat is enabled without a key", () => {
  const s = st(null, "settings");
  s.config = makeConfig();
  s.providers = [
    { provider: "anthropic", configured: true, source: "dotenv", model: "m", enabled: true },
    { provider: "openai", configured: false, source: "missing", model: "m", enabled: true },
  ];
  s.settingsDraft = draftFromConfig(s.config, s.providers);
  s.settingsDraft.providers.xai.enabled = false;
  const doc = parseHtml(renderApp(s, NOW));
  const warn = (p: string) => doc.querySelector(`[data-provider-card="${p}"] .no-key-warning`);
  assert.equal(warn("anthropic"), null, "configured: no warning");
  assert.ok(warn("openai"), "enabled + missing key warns");
  assert.equal(warn("xai"), null, "disabled: no warning");
  assert.equal(warn("gemini"), null, "gemini falls back to native");
  assert.match(doc.querySelector('[data-provider-card="gemini"]')!.textContent ?? "", /built-in Gemini/);
  s.settingsDraft.providers.openai.key = "sk-typed";
  assert.equal(parseHtml(renderApp(s, NOW)).querySelector('[data-provider-card="openai"] .no-key-warning'), null);
});

test("ui failures: loading state until the first payload, not 'All labs configured and ready'", () => {
  const s = createInitialViewState();
  const text = textOf(renderApp(s, NOW));
  assert.match(text, /Loading Arena state/);
  assert.doesNotMatch(text, /All labs configured|0\/4 ready/);
});

test("ui failures: an active run with no server progress for 5 minutes is marked stalled", () => {
  const run = makeRun(null, { status: "running_candidates", updatedAt: new Date(NOW - STALL_MS - 1000).toISOString() });
  run.rounds[0].candidates = [makeCandidate("Candidate A", { status: "running", error: undefined })];
  assert.equal(isStalled(run, NOW), true);
  assert.match(textOf(renderApp(st(run), NOW)), /Possibly stalled\. No progress from the server for 5 min/);
  run.updatedAt = new Date(NOW - 60_000).toISOString();
  assert.equal(isStalled(run, NOW), false);
  assert.equal(isStalled({ ...run, status: "ready", rounds: [{ ...run.rounds[0], candidates: [] }] }, NOW + STALL_MS * 3), false);
});

test("ui failures (wired): connect() failure shows a visible message", async () => {
  const pane = await bootPane({ connectError: "host handshake timed out" });
  assert.match(pane.text(), /could not connect to Antigravity/);
  assert.match(pane.text(), /host handshake timed out/);
});

test("ui failures (wired): ontoolcancelled clears busy", async () => {
  const pane = await bootPane({ initialState: { activeRun: makeRun(null), runs: [], providers: [] } });
  pane.host.app.ontoolinput?.({});
  await pane.settle();
  assert.match(pane.text(), /Updating Arena/);
  pane.host.app.ontoolcancelled?.({ reason: "user" });
  await pane.settle();
  assert.doesNotMatch(pane.text(), /Updating Arena/);
  assert.match(pane.text(), /cancelled/);
});

test("ui failures (wired): polling pauses while the pane is hidden", async () => {
  const run = makeRun(null, { status: "running_candidates", updatedAt: new Date().toISOString() });
  run.rounds[0].candidates = [makeCandidate("Candidate A", { status: "running", error: undefined })];
  const pane = await bootPane({ initialState: { activeRun: run, runs: [], providers: [] } });
  let hidden = true;
  Object.defineProperty(pane.document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
  pane.host.calls.length = 0;
  await pane.tickIntervals();
  assert.equal(pane.host.calls.length, 0, "no poll while hidden");
  hidden = false;
  await pane.tickIntervals();
  assert.equal(pane.host.calls.filter((c) => c.name === "app_get_state").length, 1, "polls when visible");
});
