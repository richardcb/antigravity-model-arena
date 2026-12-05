import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveApiKeys } from "../server/config.js";
import {
  createArenaRun,
  executeCrossJudge,
  resolveJudgeTarget,
  resolveRecommendedBaseLabel,
} from "../server/orchestration.js";
import { RunStore } from "../server/storage.js";

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeJudgeResponseJson(
  baseLabel: string,
  opts?: { scoreA?: number; scoreB?: number; disqualifier?: string | null }
) {
  return JSON.stringify({
    recommendedBaseLabel: baseLabel,
    ...(opts?.disqualifier !== undefined ? { baseOverrideDisqualifier: opts.disqualifier } : {}),
    summary: "Strongest structure and verified calculations.",
    convergenceNote: "Candidates converged on key findings.",
    candidateScores: [
      { label: "Candidate A", scores: { c1: opts?.scoreA ?? 5 }, strengths: ["Accurate"], weaknesses: [] },
      { label: "Candidate B", scores: { c1: opts?.scoreB ?? 4 }, strengths: ["Clear"], weaknesses: ["Minor gap"] },
    ],
    suggestedGrafts: [{ fromLabel: "Candidate B", idea: "Add summary table", why: "Improves scanability" }],
  });
}

test("resolveJudgeTarget routes anthropic to claude-sonnet-5-5 at medium and keeps other providers at configured models", () => {
  assert.deepEqual(resolveJudgeTarget("anthropic", "claude-opus-5-5"), {
    model: "claude-sonnet-5-5",
    effort: "medium",
  });
  assert.deepEqual(resolveJudgeTarget("openai", "gpt-6.2-sol"), {
    model: "gpt-6.2-sol",
    effort: "medium",
  });
  assert.deepEqual(resolveJudgeTarget("xai", "grok-4.7"), {
    model: "grok-4.7",
    effort: "medium",
  });
});

test("executeCrossJudge routes anthropic to claude-sonnet-5-5 at medium effort and records modelUsed & usage", async () => {
  const dataDir = mkTmp("arena-judge-primary-");
  const store = new RunStore(dataDir);
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });
    const { run } = await createArenaRun({
      dataDir,
      store,
      title: "Judge Primary Test",
      task: "Compare options.",
      rubric: [{ name: "Rigor", description: "Thoroughness" }],
      providers: ["anthropic", "openai"],
      includeNativeGemini: false,
    });
    for (const c of run.rounds[0].candidates) {
      c.status = "completed";
      c.response = `Response from ${c.label}.`;
    }
    store.saveRun(run);

    const calls: Array<{ model: string; effort?: string }> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        model?: string;
        output_config?: { effort?: string };
      };
      calls.push({ model: String(body.model), effort: body.output_config?.effort });
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: makeJudgeResponseJson("Candidate A") }],
          usage: { input_tokens: 1_000, output_tokens: 500 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const updated = await executeCrossJudge({ dataDir, store, runId: run.id, judgeProvider: "anthropic" });
    const verdict = updated.rounds[0].judgeVerdict!;

    assert.deepEqual(calls, [{ model: "claude-sonnet-5-5", effort: "medium" }]);
    assert.equal(verdict.judgeModel, "claude-sonnet-5-5");
    assert.equal(verdict.usage.inputTokens, 1_000);
    assert.equal(verdict.usage.outputTokens, 500);
    // claude-sonnet-5 pricing: $2/1M input + $10/1M output -> 0.002 + 0.005 = 0.007
    assert.equal(verdict.usage.estimatedCostUsd, 0.007);
    assert.ok(verdict.durationMs >= 0);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("executeCrossJudge falls back to configured claude-opus-5-5 when claude-sonnet-5-5 throws", async () => {
  const dataDir = mkTmp("arena-judge-err-");
  const store = new RunStore(dataDir);
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });
    const { run } = await createArenaRun({
      dataDir,
      store,
      title: "Judge Error Fallback Test",
      task: "Compare options.",
      rubric: [{ name: "Rigor", description: "Thoroughness" }],
      providers: ["anthropic", "openai"],
      includeNativeGemini: false,
    });
    for (const c of run.rounds[0].candidates) {
      c.status = "completed";
      c.response = `Response from ${c.label}.`;
    }
    store.saveRun(run);

    const calls: Array<{ model: string; effort?: string }> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        model?: string;
        output_config?: { effort?: string };
      };
      calls.push({ model: String(body.model), effort: body.output_config?.effort });

      if (body.model === "claude-sonnet-5-5") {
        return new Response("upstream error", { status: 500, headers: { "Retry-After": "0" } });
      }
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: makeJudgeResponseJson("Candidate B", { scoreA: 4, scoreB: 5 }) }],
          usage: { input_tokens: 1_000, output_tokens: 500 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const updated = await executeCrossJudge({ dataDir, store, runId: run.id, judgeProvider: "anthropic" });
    const verdict = updated.rounds[0].judgeVerdict!;

    // HTTP 500 triggers 3 bounded transient retries on claude-sonnet-5-5 before falling back to claude-opus-5-5
    assert.deepEqual(calls, [
      { model: "claude-sonnet-5-5", effort: "medium" },
      { model: "claude-sonnet-5-5", effort: "medium" },
      { model: "claude-sonnet-5-5", effort: "medium" },
      { model: "claude-sonnet-5-5", effort: "medium" },
      { model: "claude-opus-5-5", effort: "medium" },
    ]);
    assert.equal(verdict.judgeModel, "claude-opus-5-5");
    assert.equal(verdict.recommendedBaseLabel, "Candidate B");
    assert.equal(verdict.usage.inputTokens, 1_000);
    assert.equal(verdict.usage.outputTokens, 500);
    // claude-opus-5 pricing: $4/1M input + $20/1M output -> 0.004 + 0.010 = 0.014
    assert.equal(verdict.usage.estimatedCostUsd, 0.014);
    assert.ok(verdict.durationMs >= 0);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("executeCrossJudge falls back to configured claude-opus-5-5 when claude-sonnet-5-5 returns unparseable JSON", async () => {
  const dataDir = mkTmp("arena-judge-badjson-");
  const store = new RunStore(dataDir);
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });
    const { run } = await createArenaRun({
      dataDir,
      store,
      title: "Judge Bad JSON Fallback Test",
      task: "Compare options.",
      rubric: [{ name: "Rigor", description: "Thoroughness" }],
      providers: ["anthropic", "openai"],
      includeNativeGemini: false,
    });
    for (const c of run.rounds[0].candidates) {
      c.status = "completed";
      c.response = `Response from ${c.label}.`;
    }
    store.saveRun(run);

    const calls: Array<{ model: string; effort?: string }> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        model?: string;
        output_config?: { effort?: string };
      };
      calls.push({ model: String(body.model), effort: body.output_config?.effort });

      if (body.model === "claude-sonnet-5-5") {
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Sorry, I could not format this as JSON." }],
            usage: { input_tokens: 500, output_tokens: 100 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: makeJudgeResponseJson("Candidate A") }],
          usage: { input_tokens: 1_000, output_tokens: 500 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const updated = await executeCrossJudge({ dataDir, store, runId: run.id, judgeProvider: "anthropic" });
    const verdict = updated.rounds[0].judgeVerdict!;

    assert.deepEqual(calls, [
      { model: "claude-sonnet-5-5", effort: "medium" },
      { model: "claude-opus-5-5", effort: "medium" },
    ]);
    assert.equal(verdict.judgeModel, "claude-opus-5-5");
    assert.equal(verdict.recommendedBaseLabel, "Candidate A");
    assert.equal(verdict.usage.inputTokens, 1_500);
    assert.equal(verdict.usage.outputTokens, 600);
    assert.equal(verdict.usage.estimatedCostUsd, 0.016);
    assert.ok(verdict.durationMs >= 0);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("resolveRecommendedBaseLabel prevents top-score inversion unless an explicit substantive disqualifier is cited", () => {
  const scores = [
    { label: "Candidate A", scores: { c1: 4 }, totalScore: 19, strengths: [], weaknesses: [] },
    { label: "Candidate C", scores: { c1: 4 }, totalScore: 22, strengths: [], weaknesses: [] },
    { label: "Candidate D", scores: { c1: 5 }, totalScore: 24, strengths: [], weaknesses: [] },
  ];
  const completedLabels = ["Candidate A", "Candidate C", "Candidate D"];

  // Inversion without disqualifier -> snaps to highest-scoring Candidate D
  assert.deepEqual(
    resolveRecommendedBaseLabel({
      requestedLabel: "Candidate C",
      candidateScores: scores,
      completedLabels,
    }),
    { recommendedBaseLabel: "Candidate D" }
  );

  // Placeholder disqualifier ("none") -> still snaps to Candidate D
  assert.deepEqual(
    resolveRecommendedBaseLabel({
      requestedLabel: "Candidate C",
      disqualifier: "none",
      candidateScores: scores,
      completedLabels,
    }),
    { recommendedBaseLabel: "Candidate D" }
  );

  // Explicit substantive disqualifier -> honors Candidate C and persists disqualifier
  assert.deepEqual(
    resolveRecommendedBaseLabel({
      requestedLabel: "Candidate C",
      disqualifier: "Candidate D truncated mid-sentence before delivering redlines.",
      candidateScores: scores,
      completedLabels,
    }),
    {
      recommendedBaseLabel: "Candidate C",
      baseOverrideDisqualifier: "Candidate D truncated mid-sentence before delivering redlines.",
    }
  );

  // Tied top score -> keeps judge's choice
  const tiedScores = [
    { label: "Candidate A", scores: { c1: 5 }, totalScore: 24, strengths: [], weaknesses: [] },
    { label: "Candidate B", scores: { c1: 5 }, totalScore: 24, strengths: [], weaknesses: [] },
  ];
  assert.deepEqual(
    resolveRecommendedBaseLabel({
      requestedLabel: "Candidate B",
      candidateScores: tiedScores,
      completedLabels: ["Candidate A", "Candidate B"],
    }),
    { recommendedBaseLabel: "Candidate B" }
  );
});

test("executeCrossJudge enforces base-vs-score consistency end-to-end and includes literal JSON in userPrompt", async () => {
  const dataDir = mkTmp("arena-judge-consistency-");
  const store = new RunStore(dataDir);
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });
    const { run } = await createArenaRun({
      dataDir,
      store,
      title: "Judge Consistency Test",
      task: "Compare vendor contracts.",
      rubric: [{ name: "Rigor", description: "Thoroughness" }],
      providers: ["anthropic", "openai"],
      includeNativeGemini: false,
    });
    for (const c of run.rounds[0].candidates) {
      c.status = "completed";
      c.response = `Proposal from ${c.label}.`;
    }
    store.saveRun(run);

    let capturedUserPrompt = "";
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ content?: string }>;
      };
      capturedUserPrompt = String(body.messages?.[0]?.content ?? "");
      // Deliberately return inverted base (Candidate B=4 over Candidate A=5) with NO disqualifier
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: makeJudgeResponseJson("Candidate B", { scoreA: 5, scoreB: 4 }) }],
          usage: { input_tokens: 500, output_tokens: 200 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const updated = await executeCrossJudge({ dataDir, store, runId: run.id, judgeProvider: "anthropic" });
    const verdict = updated.rounds[0].judgeVerdict!;
    assert.equal(verdict.recommendedBaseLabel, "Candidate A");
    assert.equal(verdict.baseOverrideDisqualifier, undefined);
    assert.equal(verdict.baseSnappedFromLabel, "Candidate B");
    assert.match(capturedUserPrompt, /\bjson\b/i);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("executeCrossJudge drops self-grafts when base is snapped or explicitly chosen", async () => {
  const dataDir = mkTmp("arena-judge-selfgraft-");
  const store = new RunStore(dataDir);
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock", xai: "xai-mock" });
    const { run } = await createArenaRun({
      dataDir,
      store,
      title: "Judge Self-Graft Test",
      task: "Compare architectures.",
      rubric: [{ name: "Rigor", description: "Thoroughness" }],
      providers: ["anthropic", "openai", "xai"],
      includeNativeGemini: false,
    });
    for (const c of run.rounds[0].candidates) {
      c.status = "completed";
      c.response = `Proposal from ${c.label}.`;
    }
    store.saveRun(run);

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                recommendedBaseLabel: "Candidate B",
                baseOverrideDisqualifier: null,
                summary: "Candidate B is clearest.",
                convergenceNote: "Close call.",
                candidateScores: [
                  { label: "Candidate A", scores: { c1: 3 }, strengths: ["a"], weaknesses: [] },
                  { label: "Candidate B", scores: { c1: 4 }, strengths: ["b"], weaknesses: [] },
                  { label: "Candidate C", scores: { c1: 5 }, strengths: ["c"], weaknesses: [] },
                ],
                suggestedGrafts: [
                  { fromLabel: "Candidate C", idea: "Port C's tables onto B", why: "Better numbers" },
                  { fromLabel: "Candidate A", idea: "Port A's checklist", why: "Practical rollout" },
                ],
              }),
            },
          ],
          usage: { input_tokens: 500, output_tokens: 200 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as typeof fetch;

    const snappedRun = await executeCrossJudge({ dataDir, store, runId: run.id, judgeProvider: "anthropic" });
    const snapped = snappedRun.rounds[0].judgeVerdict!;
    assert.equal(snapped.recommendedBaseLabel, "Candidate C");
    assert.equal(snapped.baseSnappedFromLabel, "Candidate B");
    assert.deepEqual(
      snapped.suggestedGrafts.map((g) => g.fromLabel),
      ["Candidate A"],
      "self-graft from Candidate C onto snapped base Candidate C must be dropped"
    );

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                recommendedBaseLabel: "Candidate C",
                baseOverrideDisqualifier: null,
                summary: "Candidate C wins cleanly.",
                convergenceNote: "Aligned.",
                candidateScores: [
                  { label: "Candidate A", scores: { c1: 3 }, strengths: ["a"], weaknesses: [] },
                  { label: "Candidate B", scores: { c1: 4 }, strengths: ["b"], weaknesses: [] },
                  { label: "Candidate C", scores: { c1: 5 }, strengths: ["c"], weaknesses: [] },
                ],
                suggestedGrafts: [
                  { fromLabel: "Candidate C", idea: "Self graft should vanish", why: "Oops" },
                  { fromLabel: "Candidate B", idea: "Port B's matrix", why: "Useful" },
                ],
              }),
            },
          ],
          usage: { input_tokens: 500, output_tokens: 200 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as typeof fetch;

    const cleanRun = await executeCrossJudge({ dataDir, store, runId: run.id, judgeProvider: "anthropic" });
    const clean = cleanRun.rounds[0].judgeVerdict!;
    assert.equal(clean.recommendedBaseLabel, "Candidate C");
    assert.equal(clean.baseSnappedFromLabel, undefined);
    assert.deepEqual(
      clean.suggestedGrafts.map((g) => g.fromLabel),
      ["Candidate B"]
    );
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
