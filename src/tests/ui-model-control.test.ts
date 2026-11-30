import test from "node:test";
import assert from "node:assert/strict";
import { createInitialViewState, draftFromConfig, renderApp } from "../shared/ui-view.js";
import { makeConfig, parseHtml } from "./ui-fixtures.js";
import { bootPane } from "./ui-harness.js";

// Shape of a /v1/models listing after the server's descending sort: dated snapshot IDs, alias absent,
// and more than 40 entries with the configured model sorted past position 40.
const anth = [
  "claude-sonnet-5-5-20260915",
  "claude-sonnet-4-5-20250929",
  "claude-opus-5-5-20261001",
  "claude-opus-4-1-20250805",
  "claude-haiku-4-5-20251001",
].sort((a, b) => b.localeCompare(a));
const oai = [
  ...Array.from({ length: 45 }, (_, i) => `o${[1, 3, 4][i % 3]}-variant-${String(i).padStart(2, "0")}`),
  "gpt-6.2-sol",
].sort((a, b) => b.localeCompare(a));

test("ui model control: the configured model is always the value, with every detected ID offered", () => {
  assert.ok(oai.indexOf("gpt-6.2-sol") >= 40, "fixture puts the configured model past the old 40 cap");
  const st = createInitialViewState();
  st.config = makeConfig();
  st.settingsDraft = draftFromConfig(st.config);
  st.discoveredModels = { anthropic: { models: anth }, openai: { models: oai } };
  st.tab = "settings";
  const doc = parseHtml(renderApp(st, Date.now()));
  for (const [p, list] of [["anthropic", anth], ["openai", oai]] as const) {
    const input = doc.getElementById(`model-input-${p}`) as HTMLInputElement;
    assert.ok(input, `${p} model input exists`);
    assert.equal(input.value, st.config.providers[p].model, `${p}: configured model is the control's value`);
    const listId = input.getAttribute("list")!;
    const options = Array.from(doc.getElementById(listId)!.querySelectorAll("option")).map((o) => o.getAttribute("value"));
    assert.deepEqual(options, list, `${p}: all detected models offered, uncapped`);
  }
  assert.match(doc.body.textContent ?? "", /Current ID is not in the detected list/, "alias not listed is called out");
});

test("ui model control (wired): Detect then Save without touching the model keeps the configured model", async () => {
  const providers = [
    { provider: "anthropic", configured: true, source: "dotenv", model: "claude-opus-5-5", enabled: true },
    { provider: "openai", configured: true, source: "dotenv", model: "gpt-6.2-sol", enabled: true },
  ];
  const pane = await bootPane({
    initialState: { activeRun: null, runs: [], providers, config: makeConfig(), dotEnvPath: "/tmp/.env" },
    handlers: {
      app_detect_models: () => ({ content: [], structuredContent: { anthropic: { models: anth }, openai: { models: oai } } }),
      app_save_config: () => ({ content: [], structuredContent: { config: makeConfig(), providers } }),
    },
  });
  await pane.click('[data-tab="settings"]');
  await pane.click("#btn-detect-models");
  assert.equal(pane.q<HTMLInputElement>("#model-input-openai")!.value, "gpt-6.2-sol");
  assert.equal(pane.q<HTMLInputElement>("#model-input-anthropic")!.value, "claude-opus-5-5");
  await pane.click("#btn-save-settings");
  const saved = pane.host.calls.find((c) => c.name === "app_save_config")!.arguments!;
  assert.equal(saved.openaiModel, "gpt-6.2-sol");
  assert.equal(saved.anthropicModel, "claude-opus-5-5");
  // Picking a suggestion is just typing into the same input.
  await pane.type("#model-input-anthropic", "claude-opus-5-5-20261001");
  await pane.click("#btn-save-settings");
  const saved2 = pane.host.calls.filter((c) => c.name === "app_save_config").pop()!.arguments!;
  assert.equal(saved2.anthropicModel, "claude-opus-5-5-20261001");
});
