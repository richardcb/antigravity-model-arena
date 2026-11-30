import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInitialViewState, renderApp } from "../shared/ui-view.js";
import { makeRun, makeVerdict, parseHtml, textOf } from "./ui-fixtures.js";
import { bootPane } from "./ui-harness.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("ui a11y: toasts are status regions; tabs expose aria-controls and roving tabindex", () => {
  const st = createInitialViewState();
  st.loaded = true;
  st.activeRun = makeRun();
  st.toast = "Saved";
  const doc = parseHtml(renderApp(st, Date.now()));
  assert.equal(doc.querySelector(".toast")?.getAttribute("role"), "status");
  const tabs = Array.from(doc.querySelectorAll('[role="tab"]'));
  assert.equal(tabs.length, 4);
  for (const t of tabs) assert.equal(t.getAttribute("aria-controls"), "arena-tabpanel");
  assert.deepEqual(tabs.map((t) => t.getAttribute("tabindex")), ["0", "-1", "-1", "-1"]);
  assert.equal(doc.getElementById("arena-tabpanel")?.getAttribute("role"), "tabpanel");
});

test("ui a11y: per-criterion judge scores are visible text; strengths/weaknesses rendered; blind mode explained", () => {
  const st = createInitialViewState();
  st.loaded = true;
  const run = makeRun(
    makeVerdict({
      candidateScores: [
        { label: "Candidate A", scores: { c1: 4 }, totalScore: 4, strengths: ["Clear unit economics"], weaknesses: ["Ignores FX"] },
      ],
    }),
    { revealed: false }
  );
  run.rubric = [{ id: "c1", name: "Accuracy", description: "d" }];
  st.activeRun = run;
  const html = renderApp(st, Date.now());
  const doc = parseHtml(html);
  assert.equal(doc.querySelector(".rubric-num")?.textContent, "4");
  assert.equal(doc.querySelector(".rubric-cell")?.getAttribute("aria-label"), "Accuracy: 4 out of 5");
  const text = textOf(html);
  assert.match(text, /Clear unit economics/);
  assert.match(text, /Ignores FX/);
  assert.match(text, /Blind mode: seats are shuffled/);
});

test("ui a11y: CSS has focus-visible for hidden-input switches and a darker primary fill", () => {
  const css = readFileSync(path.join(REPO, "src/ui/styles.css"), "utf8");
  assert.match(css, /\.switch input:focus-visible \+ \.switch-slider/);
  assert.match(css, /button\.primary \{\s*background: var\(--primary-fill, #2563eb\)/);
  // white on #2563eb
  const lin = (c: number) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const L = (r: number, g: number, b: number) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  const ratio = (1 + 0.05) / (L(0x25, 0x63, 0xeb) + 0.05);
  assert.ok(ratio >= 4.5, `contrast ${ratio.toFixed(2)}`);
});

test("ui a11y (wired): arrow keys move between tabs", async () => {
  const pane = await bootPane({ initialState: { activeRun: makeRun(), runs: [], providers: [] } });
  const first = pane.q<HTMLButtonElement>("#tab-overview")!;
  first.dispatchEvent(new pane.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  await pane.settle();
  assert.equal(pane.q("#tab-claims")?.getAttribute("aria-selected"), "true");
  assert.equal(pane.document.activeElement?.id, "tab-claims");
  pane.q<HTMLButtonElement>("#tab-claims")!.dispatchEvent(new pane.window.KeyboardEvent("keydown", { key: "End", bubbles: true }));
  await pane.settle();
  assert.equal(pane.q("#tab-settings")?.getAttribute("aria-selected"), "true");
});
