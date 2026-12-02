import test from "node:test";
import assert from "node:assert/strict";
import {
  computeJudgeRanks,
  computeLanePct,
  computeSignature,
  computeSpeedRanks,
  createInitialViewState,
  normalizeLiveProgress,
  renderApp,
  type TabId,
  type ViewState,
} from "../shared/ui-view.js";
import { hostileProviders, inspectHtml, makeCandidate, makeConfig, makeRun, XSS } from "./ui-fixtures.js";

const NOW = Date.parse("2026-01-01T00:10:00Z");
const TABS: TabId[] = ["overview", "claims", "candidates", "settings"];

function hostileState(): ViewState {
  const st = createInitialViewState();
  st.activeRun = makeRun();
  st.runs = [
    {
      id: XSS,
      title: XSS,
      createdAt: "",
      updatedAt: "",
      mode: "tools",
      status: "ready",
      roundCount: 1,
      candidateCount: 2,
      completedCandidates: 2,
      hasJudge: true,
      hasReactions: true,
      totalEstimatedCostUsd: 0,
    },
  ];
  st.providers = hostileProviders;
  st.config = makeConfig();
  st.dotEnvPath = XSS;
  st.canMessage = true;
  st.toast = XSS;
  st.busy = XSS;
  st.discoveredModels = { anthropic: { models: [XSS, "claude-opus-5-5"], error: XSS } };
  return st;
}

test("ui: every tab renders hostile model/workspace/error strings without live tags, handlers or js: URLs", () => {
  const st = hostileState();
  for (const tab of TABS) {
    st.tab = tab;
    const html = renderApp(st, NOW);
    const report = inspectHtml(html);
    assert.deepEqual(report.unexpectedTags, [], `${tab}: unexpected tags`);
    assert.deepEqual(report.eventHandlerAttrs, [], `${tab}: event handler attributes`);
    assert.deepEqual(report.badUrls, [], `${tab}: non-http(s) URLs`);
  }
});

test("ui: lane maths — finished lanes scale to the slowest, running lanes stay below 94%", () => {
  const run = makeRun(null, { status: "running_candidates" });
  const round = run.rounds[0];
  round.raceStartedAt = new Date(NOW - 30_000).toISOString();
  round.candidates = [
    makeCandidate("Candidate A", { status: "completed", durationMs: 20_000, finishOrder: 2 }),
    makeCandidate("Candidate B", { status: "completed", durationMs: 10_000, finishOrder: 1 }),
    makeCandidate("Candidate C", { status: "running", durationMs: 0 }),
  ];
  const pctC = computeLanePct(run, round, round.candidates[2], NOW);
  assert.ok(pctC >= 10 && pctC <= 94, `running lane pct ${pctC}`);
  const pctA = computeLanePct(run, round, round.candidates[0], NOW);
  const pctB = computeLanePct(run, round, round.candidates[1], NOW);
  assert.ok(pctA > pctB, "slower finished lane is longer");
  const speed = computeSpeedRanks(round);
  assert.equal(speed.get("Candidate B"), 1);
  assert.equal(speed.get("Candidate A"), 2);
});

test("ui: a running lane says when the seat has started writing, and how much", () => {
  const st = createInitialViewState();
  st.loaded = true;
  st.activeRun = makeRun(null, { status: "running_candidates" });
  const round = st.activeRun.rounds[0];
  round.raceStartedAt = new Date(NOW - 30_000).toISOString();
  round.candidates = [
    makeCandidate("Candidate A", { status: "running", durationMs: 0 }),
    makeCandidate("Candidate B", { status: "running", durationMs: 0, toolTrace: [] }),
    makeCandidate("Candidate C", { status: "completed", durationMs: 10_000, finishOrder: 1 }),
  ];
  st.liveProgress = normalizeLiveProgress({
    "Candidate A": { phase: "writing", chars: 3210 },
    // A finished seat's leftover entry and malformed entries are not shown.
    "Candidate C": { phase: "writing", chars: 50 },
    "Candidate D": { phase: "<img src=x onerror=alert(1)>", chars: "9" },
    "Candidate E": null,
  });
  assert.deepEqual(Object.keys(st.liveProgress), ["Candidate A", "Candidate C"]);
  const text = renderApp(st, NOW).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(text, /Candidate A\s*writing · 3\.2k chars/);
  assert.match(text, /Candidate B\s*thinking/);
  assert.doesNotMatch(text, /50 chars/);
  assert.notEqual(computeSignature(st, NOW), computeSignature({ ...st, liveProgress: {} }, NOW), "progress alone re-renders the pane");
});

test("ui: the reveal note says whether the chat assistant can see the models too", () => {
  const st = createInitialViewState();
  st.loaded = true;
  st.activeRun = makeRun();
  st.activeRun.revealed = true;
  st.config = makeConfig();
  assert.match(renderApp(st, NOW), /The chat assistant still sees seat labels only\./);
  st.config.blindAssistant = false;
  assert.match(renderApp(st, NOW), /The chat assistant can see them too\./);
});

test("ui: judge ranks put the recommended base first even when its score is lower", () => {
  const run = makeRun();
  const verdict = run.rounds[0].judgeVerdict!;
  verdict.recommendedBaseLabel = "Candidate B";
  const ranks = computeJudgeRanks(run.rounds[0]);
  assert.equal(ranks.get("Candidate B"), 1);
  assert.equal(ranks.get("Candidate A"), 2);
});

test("ui: the judge card can be re-run, and says when its scores predate the current reactions", () => {
  const html = (reactionsCompletedAt?: string) => {
    const st = createInitialViewState();
    st.activeRun = makeRun();
    st.loaded = true;
    if (reactionsCompletedAt) st.activeRun.rounds[0].reactionsCompletedAt = reactionsCompletedAt;
    return renderApp(st, NOW);
  };
  // The fixture verdict was written at 2026-01-01T00:00:00Z.
  const stale = html("2026-01-01T00:05:00Z");
  assert.match(stale, /data-stale-verdict/);
  assert.match(stale, /id="btn-run-judge"/);
  const current = html("2025-12-31T23:59:00Z");
  assert.doesNotMatch(current, /data-stale-verdict/);
  assert.match(current, /id="btn-run-judge"/);
  assert.doesNotMatch(html(), /data-stale-verdict/, "runs stored before the timestamp existed show no note");
});

test("computeJudgeRanks: seats level on points share a place; the recommended base stands alone in first", () => {
  const score = (label: string, totalScore: number) => ({ label, totalScore, scores: {}, strengths: [], weaknesses: [] });
  const round = {
    judgeVerdict: {
      recommendedBaseLabel: "Candidate A",
      candidateScores: [score("Candidate C", 19), score("Candidate A", 23), score("Candidate B", 19), score("Candidate D", 12)],
    },
  } as unknown as Parameters<typeof computeJudgeRanks>[0];
  const ranks = computeJudgeRanks(round);
  assert.deepEqual(
    ["A", "B", "C", "D"].map((l) => ranks.get(`Candidate ${l}`)),
    [1, 2, 2, 4]
  );
  // A base the judge picked despite a level score is still the only first place.
  const tiedTop = {
    judgeVerdict: { recommendedBaseLabel: "Candidate B", candidateScores: [score("Candidate A", 20), score("Candidate B", 20)] },
  } as unknown as Parameters<typeof computeJudgeRanks>[0];
  assert.deepEqual([computeJudgeRanks(tiedTop).get("Candidate B"), computeJudgeRanks(tiedTop).get("Candidate A")], [1, 2]);
});
