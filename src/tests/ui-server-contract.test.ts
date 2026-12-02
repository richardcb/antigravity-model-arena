import test from "node:test";
import assert from "node:assert/strict";
import { createInitialViewState, isRacingCandidates, isRunActive, renderApp } from "../shared/ui-view.js";
import { makeCandidate, makeRun, textOf } from "./ui-fixtures.js";
import { bootPane } from "./ui-harness.js";

test("ui contract (wired): refresh-only tool results load full state via app_get_state", async () => {
  const full = makeRun(null, { id: "run-new-1", title: "Fresh run" });
  const pane = await bootPane({
    initialState: {},
    handlers: {
      app_get_state: (args) => ({
        content: [],
        structuredContent: args.run_id === "run-new-1" ? { activeRun: full, runs: [], providers: [] } : {},
      }),
    },
  });
  pane.host.calls.length = 0;
  pane.host.app.ontoolresult?.({ structuredContent: { activeRunId: "run-new-1", refresh: true } });
  await pane.settle();
  const call = pane.host.calls.find((c) => c.name === "app_get_state");
  assert.deepEqual(call?.arguments, { run_id: "run-new-1" });
  assert.match(pane.text(), /Candidate A/, "full run rendered after refresh");

  // activeRunId without activeRun also triggers a refresh (refresh flag optional).
  pane.host.calls.length = 0;
  pane.host.app.ontoolresult?.({ structuredContent: { activeRunId: "run-new-1" } });
  await pane.settle();
  assert.ok(pane.host.calls.some((c) => c.name === "app_get_state"));
});

test("ui contract (wired): old payloads that embed activeRun are applied directly", async () => {
  const pane = await bootPane({ initialState: {} });
  pane.host.calls.length = 0;
  pane.host.app.ontoolresult?.({ structuredContent: { activeRunId: "r1", activeRun: makeRun(null), runs: [] } });
  await pane.settle();
  assert.equal(pane.host.calls.filter((c) => c.name === "app_get_state").length, 0);
  assert.match(pane.text(), /Candidate B/);
});

test("ui contract: error and interrupted runs are end states with an explanation and no running clock", () => {
  for (const status of ["error", "interrupted"]) {
    const run = makeRun(null, { status: status as never });
    run.rounds[0].candidates = [
      makeCandidate("Candidate A", { status: "running", error: undefined }),
      makeCandidate("Candidate B", { status: "failed", error: "HTTP 401" }),
    ];
    assert.equal(isRunActive(run), false, `${status}: not active`);
    assert.equal(isRacingCandidates(run, run.rounds[0]), false, `${status}: clock stopped`);
    const st = createInitialViewState();
    st.activeRun = run;
    const text = textOf(renderApp(st, Date.now()));
    assert.doesNotMatch(text, /Racing|Live Race Lanes/);
    assert.match(text, status === "error" ? /Run failed\. Fewer than two seats/ : /Run interrupted\. The Arena server restarted/);
  }
});

test("ui contract: truncated flag (or a max-tokens stopReason) shows a chip on the seat and in Candidates", () => {
  const run = makeRun(null);
  run.rounds[0].candidates = [
    makeCandidate("Candidate A", { error: undefined, ...({ truncated: true } as object) }),
    makeCandidate("Candidate B", { error: undefined, stopReason: "max_output_tokens" }),
    makeCandidate("Candidate C", { error: undefined, stopReason: "end_turn" }),
  ];
  const st = createInitialViewState();
  st.activeRun = run;
  const overview = renderApp(st, Date.now());
  assert.equal((overview.match(/>Truncated</g) ?? []).length, 2);
  st.tab = "candidates";
  st.selectedCandidateLabel = "Candidate A";
  assert.match(renderApp(st, Date.now()), />Truncated</);
  st.selectedCandidateLabel = "Candidate C";
  assert.doesNotMatch(renderApp(st, Date.now()), />Truncated</);
});

test("ui contract (wired): Stop run appears only while a run is active and calls app_cancel_run", async () => {
  const running = makeRun(null, { id: "run-live-1", status: "running_candidates" as never });
  const pane = await bootPane({
    initialState: { activeRun: running, runs: [], providers: [] },
    handlers: {
      app_cancel_run: () => ({ content: [], structuredContent: { cancelled: true } }),
      app_get_state: () => ({ content: [], structuredContent: { activeRun: running, runs: [], providers: [] } }),
    },
  });
  await pane.settle();
  assert.ok(pane.q("#btn-cancel-run"), "button is shown for an active run");
  pane.host.calls.length = 0;
  await pane.click("#btn-cancel-run");
  await pane.settle();
  assert.deepEqual(pane.host.calls.find((c) => c.name === "app_cancel_run")?.arguments, { run_id: "run-live-1" });

  const st = createInitialViewState();
  st.activeRun = makeRun(null, { status: "ready" as never });
  assert.doesNotMatch(renderApp(st, Date.now()), /btn-cancel-run/, "no Stop button once the run has settled");
});
