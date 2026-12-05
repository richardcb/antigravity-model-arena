import test from "node:test";
import assert from "node:assert/strict";
import {
  applyDraftInput,
  computeSignature,
  createInitialViewState,
  draftConfigPayload,
  draftFromConfig,
  draftKeyUpdates,
  renderApp,
} from "../shared/ui-view.js";
import { inspectHtml, makeCandidate, makeConfig, makeRun } from "./ui-fixtures.js";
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

test("ui settings: Exa card renders cleanly (data-exa-card, ALLOWED_TAGS SVG), draft input rules, signature reactivity, and Overview Web pill + Exa failure warning", () => {
  const cfg = makeConfig();
  const draft = draftFromConfig(cfg, providers);
  assert.equal(draft.exaEnabled, false);
  assert.equal(draft.exaKey, "");

  assert.ok(applyDraftInput(draft, "key:exa", "  exa-key-1234567890  "));
  assert.ok(applyDraftInput(draft, "exaEnabled", true));
  assert.equal(applyDraftInput(draft, "key:evil", "x"), false, "unknown provider key rejected");
  assert.equal(applyDraftInput(draft, "model:exa", "foo"), false, "model:exa rejected");
  assert.equal(applyDraftInput(draft, "effort:exa", "low"), false, "effort:exa rejected");
  assert.deepEqual(draftKeyUpdates(draft), { exa: "exa-key-1234567890" });
  assert.equal(draftConfigPayload(draft).exaEnabled, true);

  const st = createInitialViewState();
  st.config = cfg;
  st.providers = providers;
  st.exa = { configured: false, source: "missing", enabled: false };
  st.tab = "settings";
  st.settingsDraft = draftFromConfig(cfg, providers);
  applyDraftInput(st.settingsDraft, "exaEnabled", true);

  const settingsHtml = renderApp(st, Date.now());
  assert.match(settingsHtml, /data-exa-card/);
  assert.doesNotMatch(settingsHtml, /data-provider-card="exa"/);
  assert.match(settingsHtml, /id="enabled-exa" data-draft="exaEnabled" checked/);
  assert.match(settingsHtml, /id="key-exa"[^>]*data-draft="key:exa"/);
  assert.match(settingsHtml, /Enabled but no key: web-enabled runs require an EXA_API_KEY/);
  const report = inspectHtml(settingsHtml);
  assert.deepEqual(report.unexpectedTags, [], "Exa search SVG must use allowed tags only");

  // Signature reacts to state.exa and run.webSearch
  const sigBefore = computeSignature(st, 0);
  st.exa = { configured: true, source: "dotenv", enabled: true };
  const sigAfterExa = computeSignature(st, 0);
  assert.notEqual(sigBefore, sigAfterExa, "computeSignature must react to state.exa changes");

  // Overview shows Web pill in both race lanes and summary strip + total Exa failure warning
  st.tab = "overview";
  const racingRun = makeRun(null, {
    status: "running_candidates",
    webSearch: true,
  });
  racingRun.rounds[0].candidates[0].status = "running";
  st.activeRun = racingRun;
  const raceHtml = renderApp(st, Date.now());
  assert.match(raceHtml, /<span class="pill info">Web<\/span>/);

  const failedWebRun = makeRun(null, { status: "ready", webSearch: true });
  failedWebRun.rounds[0].candidates = [
    makeCandidate("Candidate A", {
      error: undefined,
      webSearchSummary: { attempted: 2, succeeded: 0, authOrQuotaError: "HTTP 401" },
    }),
    makeCandidate("Candidate B", {
      error: undefined,
      webSearchSummary: { attempted: 1, succeeded: 0, authOrQuotaError: "HTTP 401" },
    }),
  ];
  st.activeRun = failedWebRun;
  const sigWebWarn = computeSignature(st, 0);
  const doneHtml = renderApp(st, Date.now());
  assert.match(doneHtml, /<span class="pill info">Web<\/span>/);
  assert.match(doneHtml, /data-web-search-warning/);
  assert.match(doneHtml, /HTTP 401/);

  failedWebRun.webSearch = false;
  assert.notEqual(sigWebWarn, computeSignature(st, 0), "computeSignature must react to webSearch changes");
});

test("ui settings (wired): saving EXA_API_KEY clears draft.exaKey without crashing and updates state.exa immediately", async () => {
  let cfgFail = true;
  let serverExa = { configured: false, source: "missing" as "missing" | "dotenv", enabled: false };
  let serverCfg = makeConfig();
  const pane = await bootPane({
    initialState: {
      activeRun: null,
      runs: [],
      providers,
      exa: serverExa,
      config: serverCfg,
      dotEnvPath: "/tmp/.env",
    },
    handlers: {
      app_get_state: () => ({
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          activeRun: null,
          runs: [],
          providers,
          exa: serverExa,
          config: serverCfg,
          dotEnvPath: "/tmp/.env",
        },
      }),
      app_save_keys: (args) => {
        if ("exa" in args) serverExa = { ...serverExa, configured: true, source: "dotenv" };
        return {
          content: [{ type: "text", text: "Keys updated." }],
          structuredContent: {
            saved: Object.keys(args),
            providers,
            exa: serverExa,
          },
        };
      },
      app_save_config: (args) => {
        if (cfgFail) return { isError: true, content: [{ type: "text", text: "config write error" }] };
        serverCfg = { ...serverCfg, exaEnabled: Boolean(args.exaEnabled) };
        serverExa = { ...serverExa, enabled: Boolean(args.exaEnabled) };
        return {
          content: [{ type: "text", text: "Config saved." }],
          structuredContent: {
            config: serverCfg,
            providers,
            exa: serverExa,
          },
        };
      },
    },
  });

  await pane.click('[data-tab="settings"]');
  await pane.type("#key-exa", "exa-wired-secret-12345678");
  await pane.check("#enabled-exa", true);

  // Even if app_save_config fails, app_save_keys already saved the key, cleared #key-exa, and updated state.exa
  // so no false "Enabled but no key" warning flashes!
  await pane.click("#btn-save-settings");
  const keyCall = pane.host.calls.find((c) => c.name === "app_save_keys");
  assert.deepEqual(keyCall?.arguments, { exa: "exa-wired-secret-12345678" });
  assert.equal(pane.q<HTMLInputElement>("#key-exa")!.value, "", "saved Exa key cleared from input");
  const exaCard = pane.q("[data-exa-card]")!;
  assert.equal(exaCard.getAttribute("data-configured"), "1", "state.exa updated immediately on key save");
  assert.doesNotMatch(exaCard.textContent ?? "", /Enabled but no key/, "no false missing-key warning on Exa card");

  cfgFail = false;
  await pane.click("#btn-save-settings");
  const cfgCall = pane.host.calls.filter((c) => c.name === "app_save_config").pop();
  assert.equal(cfgCall?.arguments?.exaEnabled, true);
  assert.match(pane.q("[data-exa-badge]")!.textContent ?? "", /Active/);
});
