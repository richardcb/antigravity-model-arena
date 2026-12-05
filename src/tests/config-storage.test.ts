import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_CONFIG,
  addUsage,
  estimateCostUsd,
  getConfigPath,
  getExaKey,
  getExaStatus,
  loadConfig,
  sanitizeConfig,
  saveApiKeys,
  saveConfig,
  zeroUsage,
} from "../server/config.js";
import { RunStore } from "../server/storage.js";
import type { ArenaRun } from "../shared/types.js";

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMinimalRun(id: string, candidateUsage = zeroUsage()): ArenaRun {
  const now = new Date().toISOString();
  return {
    id,
    title: "Test Run",
    createdAt: now,
    updatedAt: now,
    mode: "grounded",
    workspacePath: null,
    contextFiles: [],
    referenceText: "",
    rubric: [{ id: "c1", name: "Accuracy", description: "Accurate output" }],
    includeNativeGemini: false,
    runReactions: false,
    judgeProvider: "anthropic",
    revealed: false,
    status: "ready",
    rounds: [
      {
        roundIndex: 0,
        prompt: "Test prompt",
        steeringSnippets: [],
        createdAt: now,
        candidates: [
          {
            label: "Candidate A",
            order: 0,
            provider: "openai",
            model: "gpt-5-mini",
            status: "completed",
            outputDir: "/tmp/out",
            response: "Done",
            rationale: "",
            artifacts: [],
            toolTrace: [],
            usage: candidateUsage,
            durationMs: 100,
          },
        ],
        reactions: [],
        claimMap: [],
        judgeVerdict: null,
        reactionUsage: zeroUsage(),
      },
    ],
    totalEstimatedCostUsd: 0,
  };
}

test("#11a: RunStore.getRunDir rejects traversal/invalid IDs and loadRun returns null without escaping runsRoot", () => {
  const dataDir = mkTmp("arena-store-sec-");
  const store = new RunStore(dataDir);
  try {
    // Plant decoy run.json files outside a valid run directory (at dataDir/run.json and dataDir/runs/run.json)
    const decoyRun = makeMinimalRun("decoy-outside");
    fs.writeFileSync(path.join(dataDir, "run.json"), JSON.stringify(decoyRun), "utf8");
    fs.writeFileSync(path.join(dataDir, "runs", "run.json"), JSON.stringify(decoyRun), "utf8");

    for (const badId of ["..", ".", "../evil", "a/b", "a\\b", "run\0id", "", "   ", " valid "]) {
      assert.throws(() => store.getRunDir(badId), /Invalid runId/, `Expected getRunDir(${JSON.stringify(badId)}) to throw`);
      assert.equal(store.loadRun(badId), null, `Expected loadRun(${JSON.stringify(badId)}) to return null`);
    }

    // Valid runId stays inside runsRoot
    const validDir = store.getRunDir("test-run-abc123");
    const runsRoot = path.resolve(dataDir, "runs");
    assert.equal(validDir, path.join(runsRoot, "test-run-abc123"));
    assert.ok(validDir.startsWith(runsRoot + path.sep));

    // getCandidateDir guards empty/dot/punctuation labels against escaping candidates/
    const candidatesRoot = path.join(validDir, "candidates");
    for (const badLabel of ["", ".", "..", "---", "!!!"]) {
      const dir = store.getCandidateDir("test-run-abc123", badLabel);
      assert.equal(dir, path.join(candidatesRoot, "candidate"));
      assert.ok(dir.startsWith(candidatesRoot + path.sep));
    }
    const normalDir = store.getCandidateDir("test-run-abc123", "Candidate A");
    assert.equal(normalDir, path.join(candidatesRoot, "candidate-a"));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#13: estimateCostUsd, addUsage, and RunStore.saveRun preserve small billable usage precision", () => {
  const dataDir = mkTmp("arena-cost-prec-");
  const store = new RunStore(dataDir);
  try {
    // gpt-5-mini: $0.25/1M input + $2/1M output -> 100 in / 9 out = 0.000025 + 0.000018 = 0.000043
    const singleTurnCost = estimateCostUsd("gpt-5-mini", 100, 9);
    assert.ok(singleTurnCost > 0, `Expected small turn cost > 0, got ${singleTurnCost}`);
    assert.ok(Math.abs(singleTurnCost - 0.000043) < 1e-12);

    let totalUsage = zeroUsage();
    for (let i = 0; i < 10; i++) {
      totalUsage = addUsage(totalUsage, {
        inputTokens: 100,
        outputTokens: 9,
        estimatedCostUsd: estimateCostUsd("gpt-5-mini", 100, 9),
      });
    }
    assert.equal(totalUsage.inputTokens, 1000);
    assert.equal(totalUsage.outputTokens, 90);
    assert.ok(Math.abs(totalUsage.estimatedCostUsd - 0.00043) < 1e-12);

    const run = makeMinimalRun("small-cost-run", totalUsage);
    store.saveRun(run);
    assert.equal(run.totalEstimatedCostUsd, 0.00043);
    assert.equal(run.totalEstimatedCostUsd.toFixed(4), "0.0004");

    const loaded = store.loadRun("small-cost-run");
    assert.ok(loaded);
    assert.equal(loaded.totalEstimatedCostUsd, 0.00043);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#14: loadConfig and saveConfig sanitize invalid config.json values and non-object JSON roots", () => {
  const dataDir = mkTmp("arena-cfg-val-");
  try {
    const cfgPath = getConfigPath(dataDir);

    // Non-object JSON roots return DEFAULT_CONFIG safely
    for (const rawJson of ["null", "[]", '"str"', "42", "true"]) {
      fs.writeFileSync(cfgPath, rawJson, "utf8");
      assert.deepEqual(loadConfig(dataDir), DEFAULT_CONFIG, `Failed for root JSON: ${rawJson}`);
    }

    // Invalid maxToolTurns (0, negative, string) fall back to default 4; >25 clamps to 25
    for (const badTurns of [0, -5, "abc", null, true]) {
      fs.writeFileSync(cfgPath, JSON.stringify({ maxToolTurns: badTurns }), "utf8");
      assert.equal(loadConfig(dataDir).maxToolTurns, DEFAULT_CONFIG.maxToolTurns);
    }
    fs.writeFileSync(cfgPath, JSON.stringify({ maxToolTurns: 99 }), "utf8");
    assert.equal(loadConfig(dataDir).maxToolTurns, 25);
    fs.writeFileSync(cfgPath, JSON.stringify({ maxToolTurns: 6.9 }), "utf8");
    assert.equal(loadConfig(dataDir).maxToolTurns, 6);

    // Invalid pythonTimeoutMs, defaultMode, defaultJudgeProvider, booleans, and provider fields fall back cleanly
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        pythonTimeoutMs: 500,
        defaultMode: "turbo",
        defaultJudgeProvider: "gemini",
        includeNativeGemini: "yes",
        defaultRunReactions: 1,
        blindByDefault: null,
        providers: {
          anthropic: {
            model: "   ",
            effort: "extreme",
            enabled: "true",
            maxTokens: 100,
            temperature: 5,
          },
          openai: {
            model: "gpt-5-mini",
            effort: "low",
            enabled: false,
            maxTokens: 999_999,
            temperature: 0.7,
          },
          xai: "not-an-object",
          gemini: {
            maxTokens: 8192.8,
            temperature: -0.1,
          },
        },
      }),
      "utf8"
    );

    const cfg = loadConfig(dataDir);
    assert.equal(cfg.pythonTimeoutMs, DEFAULT_CONFIG.pythonTimeoutMs);
    assert.equal(cfg.defaultMode, DEFAULT_CONFIG.defaultMode);
    assert.equal(cfg.defaultJudgeProvider, DEFAULT_CONFIG.defaultJudgeProvider);
    assert.equal(cfg.includeNativeGemini, DEFAULT_CONFIG.includeNativeGemini);
    assert.equal(cfg.defaultRunReactions, DEFAULT_CONFIG.defaultRunReactions);
    assert.equal(cfg.blindByDefault, DEFAULT_CONFIG.blindByDefault);

    // Anthropic: all invalid -> defaults
    assert.deepEqual(cfg.providers.anthropic, DEFAULT_CONFIG.providers.anthropic);
    // OpenAI: valid fields kept, maxTokens clamped to 200_000
    assert.deepEqual(cfg.providers.openai, {
      model: "gpt-5-mini",
      effort: "low",
      enabled: false,
      maxTokens: 200_000,
      temperature: 0.7,
    });
    // xAI: non-object -> defaults
    assert.deepEqual(cfg.providers.xai, DEFAULT_CONFIG.providers.xai);
    // Gemini: valid maxTokens floored, invalid negative temperature omitted
    assert.equal(cfg.providers.gemini.maxTokens, 8192);
    assert.equal(cfg.providers.gemini.temperature, undefined);

    // saveConfig also sanitizes updates and preserves prior valid values
    fs.rmSync(cfgPath, { force: true });
    const saved1 = saveConfig(dataDir, { maxToolTurns: 8, pythonTimeoutMs: 30_000, defaultMode: "tools" });
    assert.equal(saved1.maxToolTurns, 8);
    assert.equal(saved1.pythonTimeoutMs, 30_000);
    assert.equal(saved1.defaultMode, "tools");

    const saved2 = saveConfig(dataDir, {
      maxToolTurns: 0,
      pythonTimeoutMs: 999_999,
      defaultMode: "bad" as ArenaRun["mode"],
    });
    assert.equal(saved2.maxToolTurns, 8);
    assert.equal(saved2.pythonTimeoutMs, 30_000);
    assert.equal(saved2.defaultMode, "tools");

    // sanitizeConfig handles NaN / Infinity directly without mutating base
    const sanitized = sanitizeConfig(
      { maxToolTurns: Number.NaN, pythonTimeoutMs: Number.POSITIVE_INFINITY },
      DEFAULT_CONFIG
    );
    assert.equal(sanitized.maxToolTurns, DEFAULT_CONFIG.maxToolTurns);
    assert.equal(sanitized.pythonTimeoutMs, DEFAULT_CONFIG.pythonTimeoutMs);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Exa config: exaEnabled defaults false, persists cleanly, and EXA_API_KEY supports save/clear/env override", () => {
  const dataDir = mkTmp("arena-exa-cfg-");
  const origEnv = process.env.EXA_API_KEY;
  delete process.env.EXA_API_KEY;
  try {
    assert.equal(DEFAULT_CONFIG.exaEnabled, false);
    assert.deepEqual(loadConfig(dataDir), DEFAULT_CONFIG);
    assert.deepEqual(getExaStatus(dataDir), { configured: false, source: "missing", enabled: false });

    const saved = saveApiKeys(dataDir, { exa: "exa-saved-key-1234567890" });
    assert.deepEqual(saved, { saved: ["exa"], cleared: [] });
    assert.deepEqual(getExaKey(dataDir), { key: "exa-saved-key-1234567890", source: "dotenv" });
    assert.deepEqual(getExaStatus(dataDir), { configured: true, source: "dotenv", enabled: false });

    // Enable toggle persists and partial updates preserve it
    saveConfig(dataDir, { exaEnabled: true });
    assert.equal(loadConfig(dataDir).exaEnabled, true);
    assert.deepEqual(getExaStatus(dataDir), { configured: true, source: "dotenv", enabled: true });

    saveConfig(dataDir, { maxToolTurns: 6 });
    assert.equal(loadConfig(dataDir).exaEnabled, true, "partial config update keeps exaEnabled");

    // Non-boolean exaEnabled is treated as false (strictly opt-in)
    assert.equal(sanitizeConfig({ exaEnabled: "yes" }, DEFAULT_CONFIG).exaEnabled, false);

    // Env var takes precedence over dotenv
    process.env.EXA_API_KEY = "exa-env-override-1234567890";
    assert.deepEqual(getExaKey(dataDir), { key: "exa-env-override-1234567890", source: "env" });
    assert.deepEqual(getExaStatus(dataDir), { configured: true, source: "env", enabled: true });

    delete process.env.EXA_API_KEY;
    const cleared = saveApiKeys(dataDir, { exa: "__CLEAR__" });
    assert.deepEqual(cleared, { saved: [], cleared: ["exa"] });
    assert.deepEqual(getExaKey(dataDir), { key: null, source: "missing" });
  } finally {
    if (origEnv === undefined) delete process.env.EXA_API_KEY;
    else process.env.EXA_API_KEY = origEnv;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
