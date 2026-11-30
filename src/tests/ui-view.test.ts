import test from "node:test";
import assert from "node:assert/strict";
import {
  computeJudgeRanks,
  computeLanePct,
  computeSpeedRanks,
  createInitialViewState,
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

test("ui: judge ranks put the recommended base first even when its score is lower", () => {
  const run = makeRun();
  const verdict = run.rounds[0].judgeVerdict!;
  verdict.recommendedBaseLabel = "Candidate B";
  const ranks = computeJudgeRanks(run.rounds[0]);
  assert.equal(ranks.get("Candidate B"), 1);
  assert.equal(ranks.get("Candidate A"), 2);
});
