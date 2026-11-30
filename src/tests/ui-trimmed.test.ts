import test from "node:test";
import assert from "node:assert/strict";
import { isTrimmedResponse } from "../shared/ui-view.js";
import { makeCandidate, makeRun } from "./ui-fixtures.js";
import { bootPane } from "./ui-harness.js";

const FULL = "# Full report\n\n" + "Line of analysis. ".repeat(2000) + "\n\nFINAL CONCLUSION";
const TRIMMED = FULL.slice(0, 24_000) + "\n\n... [truncated in inline view; click Refresh or open response.md]";

function runWith(response: string) {
  const run = makeRun(null);
  run.rounds[0].candidates = [makeCandidate("Candidate A", { response, error: undefined, outputDir: "/data/runs/r1/candidates/candidate-a" })];
  return run;
}

test("ui trimmed: marker detection", () => {
  assert.equal(isTrimmedResponse(TRIMMED), true);
  assert.equal(isTrimmedResponse(FULL), false);
});

test("ui trimmed (wired): Candidates tab fetches full text via app_get_state; Copy copies it", async () => {
  let serve: unknown = {};
  const pane = await bootPane({
    handlers: { app_get_state: () => ({ content: [], structuredContent: serve }) },
  });
  pane.host.app.ontoolresult?.({ structuredContent: { activeRun: runWith(TRIMMED) } });
  await pane.settle();
  serve = { activeRun: runWith(FULL) };
  pane.host.calls.length = 0;
  await pane.click('[data-tab="candidates"]');
  await pane.settle();
  assert.ok(pane.host.calls.some((c) => c.name === "app_get_state" && c.arguments?.run_id === "r1"));
  assert.match(pane.text(), /FINAL CONCLUSION/);
  assert.doesNotMatch(pane.text(), /trimmed preview/);
  await pane.click("#btn-copy-cand");
  assert.equal(pane.host.clipboard.at(-1), FULL);
});

test("ui trimmed (wired): if the full text cannot be fetched, the view says it is trimmed", async () => {
  const pane = await bootPane({
    handlers: { app_get_state: () => ({ content: [], structuredContent: { activeRun: runWith(TRIMMED) } }) },
  });
  await pane.click('[data-tab="candidates"]');
  await pane.settle();
  assert.match(pane.text(), /trimmed preview: the full text could not be loaded/);
  assert.match(pane.text(), /response\.md/);
  await pane.click("#btn-copy-cand");
  assert.equal(pane.host.clipboard.at(-1), TRIMMED);
  assert.match(pane.text(), /Copied the trimmed preview only/);
});
