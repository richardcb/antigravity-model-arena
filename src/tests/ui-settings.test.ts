import test from "node:test";
import assert from "node:assert/strict";
import {
  applyDraftInput,
  createInitialViewState,
  draftConfigPayload,
  draftFromConfig,
  draftKeyUpdates,
  renderApp,
} from "../shared/ui-view.js";
import { makeConfig } from "./ui-fixtures.js";
import { bootPane } from "./ui-harness.js";
import type { ProviderStatus } from "../shared/types.js";

const providers: ProviderStatus[] = [
  { provider: "anthropic", configured: false, source: "missing", model: "claude-opus-5-5", enabled: true },
  { provider: "openai", configured: true, source: "dotenv", model: "gpt-6.2-sol", enabled: true },
  { provider: "xai", configured: false, source: "missing", model: "grok-4.7", enabled: true },
  { provider: "gemini", configured: false, source: "missing", model: "gemini-4-neon", enabled: true },
];

test("ui settings: draft payload mirrors edits and only sends typed keys", () => {
  const draft = draftFromConfig(makeConfig(), providers);
  assert.equal(draft.dirty, false);
  assert.ok(applyDraftInput(draft, "key:anthropic", "  sk-ant-test  "));
  assert.ok(applyDraftInput(draft, "model:openai", "gpt-custom-preview"));
  assert.ok(applyDraftInput(draft, "effort:xai", "low"));
  assert.ok(applyDraftInput(draft, "enabled:gemini", false));
  assert.ok(applyDraftInput(draft, "defaultMode", "tools"));
  assert.equal(applyDraftInput(draft, "effort:xai", "ultra"), false, "invalid effort rejected");
  assert.equal(applyDraftInput(draft, "key:evil", "x"), false, "unknown provider rejected");
  assert.equal(draft.dirty, true);
  assert.deepEqual(draftKeyUpdates(draft), { anthropic: "sk-ant-test" });
  const cfg = draftConfigPayload(draft);
  assert.equal(cfg.openaiModel, "gpt-custom-preview");
  assert.equal(cfg.xaiEffort, "low");
  assert.equal(cfg.geminiEnabled, false);
  assert.equal(cfg.defaultMode, "tools");
});

test("ui settings: the two blind switches, the last-seat wait and the unsandboxed switch round-trip", () => {
  const cfg = makeConfig();
  cfg.stragglerGraceSeconds = 45;
  const draft = draftFromConfig(cfg, providers);
  assert.equal(draft.blindAssistant, true);
  assert.equal(draft.stragglerGraceSeconds, "45");
  assert.equal(draft.allowUnsandboxedPython, false);
  // A config saved before the switch existed keeps the assistant blind.
  assert.equal(draftFromConfig({ ...cfg, blindAssistant: undefined as unknown as boolean }, providers).blindAssistant, true);

  assert.ok(applyDraftInput(draft, "blindByDefault", false));
  assert.ok(applyDraftInput(draft, "blindAssistant", false));
  assert.ok(applyDraftInput(draft, "stragglerGraceSeconds", " 90 "));
  let payload = draftConfigPayload(draft);
  assert.equal(payload.blindByDefault, false);
  assert.equal(payload.blindAssistant, false);
  assert.equal(payload.stragglerGraceSeconds, 90);
  assert.equal(payload.allowUnsandboxedPython, false);

  for (const [typed, saved] of [["", 0], ["abc", 0], ["-5", 0], ["12.9", 12], ["99999", 600]] as const) {
    applyDraftInput(draft, "stragglerGraceSeconds", typed);
    payload = draftConfigPayload(draft);
    assert.equal(payload.stragglerGraceSeconds, saved, `typed ${JSON.stringify(typed)}`);
  }

  const st = createInitialViewState();
  st.config = cfg;
  st.providers = providers;
  st.tab = "settings";
  st.settingsDraft = draftFromConfig(cfg, providers);
  st.osSandbox = true;
  const withSandbox = renderApp(st, Date.now());
  assert.match(withSandbox, /data-draft="blindByDefault" checked/);
  assert.match(withSandbox, /data-draft="blindAssistant" checked/);
  assert.match(withSandbox, /data-draft="stragglerGraceSeconds"[^>]*value="45"/);
  assert.match(withSandbox, /data-draft="allowUnsandboxedPython"\s+disabled/, "no effect where an OS sandbox exists");
  st.osSandbox = false;
  assert.doesNotMatch(renderApp(st, Date.now()), /data-draft="allowUnsandboxedPython"\s+disabled/);
});

test("ui settings: render reads from the draft, so typed values survive a re-render", () => {
  const st = createInitialViewState();
  st.config = makeConfig();
  st.providers = providers;
  st.tab = "settings";
  st.settingsDraft = draftFromConfig(st.config, providers);
  applyDraftInput(st.settingsDraft, "model:anthropic", "claude-typed-model");
  applyDraftInput(st.settingsDraft, "enabled:openai", false);
  const html = renderApp(st, Date.now());
  assert.match(html, /data-draft="model:anthropic" value="claude-typed-model"/);
  assert.doesNotMatch(html, /id="enabled-openai" data-draft="enabled:openai" checked/);
  assert.match(html, /Unsaved changes/);
});

test("ui settings (wired): Detect saves typed keys first; a failed save keeps the whole draft", async () => {
  let saveShouldFail = true;
  const pane = await bootPane({
    initialState: { activeRun: null, runs: [], providers, config: makeConfig(), dotEnvPath: "/tmp/.env" },
    handlers: {
      app_save_keys: (args) =>
        saveShouldFail
          ? { isError: true, content: [{ type: "text", text: "disk full" }] }
          : { content: [{ type: "text", text: "ok" }], structuredContent: { saved: Object.keys(args), providers } },
      app_detect_models: () => ({
        content: [{ type: "text", text: "ok" }],
        structuredContent: { anthropic: { models: ["claude-opus-5-5-20261001"] } },
      }),
    },
  });
  await pane.click('[data-tab="settings"]');
  await pane.type("#key-anthropic", "sk-ant-typed");
  await pane.type("#model-input-openai", "gpt-typed");
  await pane.check("#enabled-xai", false);
  await pane.select("#effort-gemini", "low");

  // A background re-render (e.g. a poll) must not wipe the form.
  pane.host.app.ontoolresult?.({ structuredContent: { providers, config: makeConfig() } });
  await pane.settle();
  assert.equal(pane.q<HTMLInputElement>("#key-anthropic")!.value, "sk-ant-typed");
  assert.equal(pane.q<HTMLInputElement>("#model-input-openai")!.value, "gpt-typed");

  await pane.click("#btn-detect-models");
  const names = pane.host.calls.map((c) => c.name);
  assert.ok(names.includes("app_save_keys"), "typed key saved before detecting");
  assert.ok(!names.includes("app_detect_models"), "detection skipped after failed key save");
  assert.match(pane.text(), /Model detection failed: disk full/);
  assert.equal(pane.q<HTMLInputElement>("#key-anthropic")!.value, "sk-ant-typed", "key survives failed save");
  assert.equal(pane.q<HTMLInputElement>("#model-input-openai")!.value, "gpt-typed", "model survives failed save");
  assert.equal(pane.q<HTMLInputElement>("#enabled-xai")!.checked, false, "toggle survives failed save");
  assert.equal(pane.q<HTMLSelectElement>("#effort-gemini")!.value, "low", "effort survives failed save");

  saveShouldFail = false;
  pane.host.calls.length = 0;
  await pane.click("#btn-detect-models");
  assert.deepEqual(
    pane.host.calls.map((c) => c.name).filter((n) => n !== "app_get_state"),
    ["app_save_keys", "app_detect_models"]
  );
  assert.deepEqual(pane.host.calls[0].arguments, { anthropic: "sk-ant-typed" });
  assert.equal(pane.q<HTMLInputElement>("#key-anthropic")!.value, "", "saved key cleared from the form");
  assert.equal(pane.q<HTMLInputElement>("#model-input-openai")?.value ?? "", "gpt-typed", "unsaved model edit kept");
});

test("ui settings (wired): Save sends the draft, not stale DOM, and a failed config save keeps edits", async () => {
  let cfgFail = true;
  const pane = await bootPane({
    initialState: { activeRun: null, runs: [], providers, config: makeConfig(), dotEnvPath: "/tmp/.env" },
    handlers: {
      app_save_config: (args) =>
        cfgFail
          ? { isError: true, content: [{ type: "text", text: "invalid model" }] }
          : { content: [{ type: "text", text: "ok" }], structuredContent: { config: makeConfig({ openai: String(args.openaiModel) }), providers } },
    },
  });
  await pane.click('[data-tab="settings"]');
  await pane.type("#model-input-openai", "gpt-typed");
  await pane.click("#btn-save-settings");
  assert.match(pane.text(), /Save failed: invalid model/);
  assert.equal(pane.q<HTMLInputElement>("#model-input-openai")!.value, "gpt-typed");
  cfgFail = false;
  await pane.click("#btn-save-settings");
  const cfgCall = pane.host.calls.filter((c) => c.name === "app_save_config").pop();
  assert.equal(cfgCall?.arguments?.openaiModel, "gpt-typed");
  assert.doesNotMatch(pane.text(), /Unsaved changes/);
});
