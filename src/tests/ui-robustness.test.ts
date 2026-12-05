import test from "node:test";
import assert from "node:assert/strict";
import { createInitialViewState, esc, normalizeRun, renderApp, type ViewState } from "../shared/ui-view.js";
import { inspectHtml, makeRun, makeVerdict, textOf, XSS } from "./ui-fixtures.js";
import { bootPane } from "./ui-harness.js";

const NOW = Date.parse("2026-01-01T00:10:00Z");

function stateWith(run: unknown, tab: ViewState["tab"] = "overview"): ViewState {
  const st = createInitialViewState();
  st.activeRun = run as ViewState["activeRun"];
  st.tab = tab;
  st.canMessage = true;
  return st;
}

test("ui esc: coerces any value and escapes all five HTML-significant characters", () => {
  assert.equal(esc(undefined), "");
  assert.equal(esc(null), "");
  assert.equal(esc(42), "42");
  assert.equal(esc({ a: "<b>" }), "{&quot;a&quot;:&quot;&lt;b&gt;&quot;}");
  assert.equal(esc(`<a href='x' title="y">&`), "&lt;a href=&#39;x&#39; title=&quot;y&quot;&gt;&amp;");
});

test("ui robustness: a malformed judge verdict still renders the judge card (no throw, no blank pane)", () => {
  const verdict = {
    ...makeVerdict(),
    summary: { text: "object instead of string" },
    judgeModel: undefined,
    recommendedBaseLabel: 7,
    candidateScores: [
      { label: "Candidate A", scores: { c1: "4" }, totalScore: "<b>9</b>" },
      { label: null, scores: null, totalScore: null, strengths: "not-an-array" },
      "garbage",
    ],
    suggestedGrafts: [{ idea: "Add rollback plan" }, null, { fromLabel: ["x"], idea: 5, why: { y: 1 } }],
  };
  const run = makeRun(verdict as never);
  for (const tab of ["overview", "claims", "candidates", "settings"] as const) {
    const html = renderApp(stateWith(run, tab), NOW);
    assert.doesNotMatch(html, /Display error/, `${tab} rendered normally`);
    const report = inspectHtml(html);
    assert.deepEqual(report.unexpectedTags, [], tab);
  }
  const text = textOf(renderApp(stateWith(run), NOW));
  assert.match(text, /Cross-Vendor Judge/);
  assert.match(text, /Add rollback plan/);
  assert.match(text, /object instead of string/);
  assert.doesNotMatch(renderApp(stateWith(run), NOW), /<b>9<\/b>/, "non-numeric totalScore is never inserted raw");
});

test("ui robustness: hostile reaction type is escaped and mapped to a neutral pill class", () => {
  const run = makeRun();
  (run.rounds[0].claimMap[0].reactions[0] as { type: string }).type = `<img src=x onerror=alert(1)>`;
  const html = renderApp(stateWith(run, "claims"), NOW);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.deepEqual(inspectHtml(html).eventHandlerAttrs, []);
});

test("ui robustness: structurally broken runs render instead of throwing", () => {
  const broken: unknown[] = [
    { id: "x", rounds: "nope" },
    { id: "x", rounds: [{ candidates: "nope", claimMap: null, judgeVerdict: "str" }] },
    { id: "x", rounds: [{ candidates: [null, 5, { label: 3, usage: null, toolTrace: [null] }] }] },
    { id: "x", rubric: [null, { name: 4 }], rounds: [{ candidates: [{}], judgeVerdict: { candidateScores: {} } }] },
  ];
  for (const run of broken) {
    for (const tab of ["overview", "claims", "candidates"] as const) {
      const html = renderApp(stateWith(run, tab), NOW);
      assert.doesNotMatch(html, /Display error/, `${JSON.stringify(run)} on ${tab}`);
    }
  }
  assert.equal(normalizeRun("not a run"), null);
  const n = normalizeRun(broken[2]);
  assert.equal(n!.rounds[0].candidates.length, 3);
  assert.equal(typeof n!.rounds[0].candidates[2].label, "string");
});

test("ui robustness: if a renderer still throws, a visible, escaped error card is shown", () => {
  const st = stateWith(makeRun(), "candidates");
  const html = renderApp(st, NOW, {
    markdown: () => {
      throw new Error(`boom ${XSS}`);
    },
    inline: (s) => esc(s),
  });
  assert.match(html, /Display error/);
  assert.match(html, /role="alert"/);
  assert.match(textOf(html), /boom/);
  assert.deepEqual(inspectHtml(html).unexpectedTags, []);
});

test("ui robustness (wired): a malformed verdict pushed by the host renders the judge card", async () => {
  const pane = await bootPane({ initialState: {} });
  pane.host.app.ontoolresult?.({
    structuredContent: { activeRun: makeRun({ ...makeVerdict(), suggestedGrafts: [{ idea: "Add rollback plan" }], summary: 5 } as never) },
  });
  await pane.settle();
  assert.match(pane.text(), /Cross-Vendor Judge/);
  assert.match(pane.text(), /Add rollback plan/);
});

test("ui robustness: malformed state.exa never throws during renderApp", () => {
  const st = stateWith(makeRun(), "settings");
  (st as unknown as { exa: unknown }).exa = "broken-exa-payload";
  const html = renderApp(st, NOW);
  assert.doesNotMatch(html, /Display error/);
  assert.match(html, /data-exa-card/);
  assert.deepEqual(inspectHtml(html).unexpectedTags, []);
});

test("ui robustness: score-snapped judge verdict renders a visible, escaped note", () => {
  const verdict = {
    ...makeVerdict(),
    recommendedBaseLabel: "Candidate B",
    baseSnappedFromLabel: "Candidate A",
  };
  const st = stateWith(makeRun(verdict), "overview");
  const html = renderApp(st, NOW);
  assert.match(html, /data-base-snapped/);
  assert.match(textOf(html), /Score-snapped base:.*A.*B/);
  assert.deepEqual(inspectHtml(html).unexpectedTags, []);
});
