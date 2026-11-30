import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveApiKeys } from "../server/config.js";
import {
  ensureJsonKeywordInInput,
  filterGeminiToolTurnParts,
  makeToolTraceEntry,
  resolveGeminiToolConfig,
  resolveGeminiTurnMaxOutputTokens,
  resolveGroundedEffort,
  resolveToolTurnEffort,
  runProviderCompletion,
  shouldGrantToolRecoveryTurn,
} from "../server/providers.js";

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("resolveToolTurnEffort keeps baseEffort=low as low across all phases", () => {
  assert.equal(
    resolveToolTurnEffort("low", { turn: 0, maxToolTurns: 6, hasSuccessfulPython: false, toolsDisabled: false }),
    "low"
  );
  assert.equal(
    resolveToolTurnEffort("low", { turn: 2, maxToolTurns: 6, hasSuccessfulPython: false, toolsDisabled: false }),
    "low"
  );
  assert.equal(
    resolveToolTurnEffort("low", { turn: 4, maxToolTurns: 6, hasSuccessfulPython: true, toolsDisabled: false }),
    "low"
  );
  assert.equal(
    resolveToolTurnEffort("low", { turn: 6, maxToolTurns: 6, hasSuccessfulPython: true, toolsDisabled: true }),
    "low"
  );
});

test("resolveToolTurnEffort preserves baseEffort=none across all phases", () => {
  assert.equal(
    resolveToolTurnEffort("none", { turn: 0, maxToolTurns: 6, hasSuccessfulPython: false, toolsDisabled: false }),
    "none"
  );
  assert.equal(
    resolveToolTurnEffort("none", { turn: 3, maxToolTurns: 6, hasSuccessfulPython: true, toolsDisabled: false }),
    "none"
  );
  assert.equal(
    resolveToolTurnEffort("none", { turn: 6, maxToolTurns: 6, hasSuccessfulPython: true, toolsDisabled: true }),
    "none"
  );
});

test("resolveToolTurnEffort steps naturally on both Python and non-Python tools runs", () => {
  // T1-T2 pre-python stay low
  assert.equal(
    resolveToolTurnEffort("high", { turn: 1, maxToolTurns: 4, hasSuccessfulPython: false, toolsDisabled: false }),
    "low"
  );
  assert.equal(
    resolveToolTurnEffort("high", { turn: 2, maxToolTurns: 4, hasSuccessfulPython: false, toolsDisabled: false }),
    "low"
  );
  // Early Python success on T1 steps T2 to medium immediately
  assert.equal(
    resolveToolTurnEffort("high", { turn: 2, maxToolTurns: 4, hasSuccessfulPython: true, toolsDisabled: false }),
    "medium"
  );
  // T3 steps to medium whether Python succeeded OR on non-Python code/doc workspaces (hasSuccessfulPython=false)
  assert.equal(
    resolveToolTurnEffort("high", { turn: 3, maxToolTurns: 4, hasSuccessfulPython: true, toolsDisabled: false }),
    "medium"
  );
  assert.equal(
    resolveToolTurnEffort("high", { turn: 3, maxToolTurns: 4, hasSuccessfulPython: false, toolsDisabled: false }),
    "medium"
  );
  assert.equal(
    resolveToolTurnEffort("high", { hasSuccessfulPython: true, toolsDisabled: false }),
    "medium"
  );
  // Final toolsDisabled synthesis turn uses full baseEffort
  assert.equal(
    resolveToolTurnEffort("high", { hasSuccessfulPython: true, toolsDisabled: true }),
    "high"
  );
  assert.equal(
    resolveToolTurnEffort("high", { turn: 4, maxToolTurns: 4, hasSuccessfulPython: false, toolsDisabled: true }),
    "high"
  );
});

test("resolveToolTurnEffort keeps baseEffort=medium at low on T1-T2 pre-python and medium from T3 or after python", () => {
  assert.equal(
    resolveToolTurnEffort("medium", { turn: 1, maxToolTurns: 4, hasSuccessfulPython: false, toolsDisabled: false }),
    "low"
  );
  assert.equal(
    resolveToolTurnEffort("medium", { turn: 2, maxToolTurns: 4, hasSuccessfulPython: false, toolsDisabled: false }),
    "low"
  );
  assert.equal(
    resolveToolTurnEffort("medium", { turn: 3, maxToolTurns: 4, hasSuccessfulPython: false, toolsDisabled: false }),
    "medium"
  );
  assert.equal(
    resolveToolTurnEffort("medium", { turn: 3, maxToolTurns: 4, hasSuccessfulPython: true, toolsDisabled: false }),
    "medium"
  );
  assert.equal(
    resolveToolTurnEffort("medium", { turn: 4, maxToolTurns: 4, hasSuccessfulPython: true, toolsDisabled: true }),
    "medium"
  );
});

test("makeToolTraceEntry captures the last 240 chars of STDERR (or output) on error", () => {
  const longStdout = "A".repeat(300);
  const stderrMsg = "STDERR:\nTraceback (most recent call last):\n  File \"test.py\", line 1\nValueError: bad";
  const withStderr = makeToolTraceEntry(
    2,
    "run_python",
    { code: "x" },
    { ok: false, output: `${longStdout}\n${stderrMsg}` },
    15
  );
  assert.equal(withStderr.ok, false);
  assert.ok(withStderr.error?.startsWith("STDERR:"));
  assert.ok(withStderr.error?.includes("ValueError: bad"));

  const longStderr =
    "STDERR:\nTraceback (most recent call last):\n  File \"/tmp/_runner_wrap_123.py\", line 99\n" +
    "  File \"/tmp/_runner_script_123.py\", line 12, in <module>\n" +
    "X".repeat(220) +
    "\nKeyError: 'missing_col'";
  const withLongStderr = makeToolTraceEntry(
    2,
    "run_python",
    { code: "x" },
    { ok: false, output: `${longStdout}\n${longStderr}` },
    15
  );
  assert.equal(withLongStderr.error?.length, 240);
  assert.ok(withLongStderr.error?.endsWith("KeyError: 'missing_col'"));
  assert.ok(!withLongStderr.error?.includes("_runner_wrap_123.py"));

  const longErr = "HEAD-" + "B".repeat(260) + "-TAIL";
  const withoutStderr = makeToolTraceEntry(
    2,
    "run_python",
    { code: "x" },
    { ok: false, output: longErr },
    15
  );
  assert.equal(withoutStderr.error?.length, 240);
  assert.ok(withoutStderr.error?.endsWith("-TAIL"));
  assert.ok(!withoutStderr.error?.startsWith("HEAD-"));
});

test("resolveGeminiTurnMaxOutputTokens and resolveGeminiToolConfig only force ANY / 4096 on Turn 1 initial discovery", () => {
  // Turn 1 initial discovery -> mode ANY + 4096 cap
  assert.equal(
    resolveGeminiTurnMaxOutputTokens(16384, {
      toolsEnabled: true,
      toolsDisabled: false,
      turn: 1,
      hasSuccessfulPython: false,
    }),
    4096
  );
  assert.deepEqual(
    resolveGeminiToolConfig({
      toolsEnabled: true,
      toolsDisabled: false,
      turn: 1,
      hasSuccessfulPython: false,
    }),
    { functionCallingConfig: { mode: "ANY" } }
  );
  assert.equal(
    resolveGeminiTurnMaxOutputTokens(2048, {
      toolsEnabled: true,
      toolsDisabled: false,
      turn: 1,
      hasSuccessfulPython: false,
    }),
    2048
  );

  // Turn 2 & Turn 3 without Python (codebase/doc-only tools workspaces) -> AUTO (undefined) + full baseMaxTokens
  for (const turn of [2, 3]) {
    assert.equal(
      resolveGeminiTurnMaxOutputTokens(16384, {
        toolsEnabled: true,
        toolsDisabled: false,
        turn,
        hasSuccessfulPython: false,
      }),
      16384
    );
    assert.equal(
      resolveGeminiToolConfig({
        toolsEnabled: true,
        toolsDisabled: false,
        turn,
        hasSuccessfulPython: false,
      }),
      undefined
    );
  }

  // Post-python -> AUTO (undefined) + full baseMaxTokens
  assert.equal(
    resolveGeminiTurnMaxOutputTokens(16384, {
      toolsEnabled: true,
      toolsDisabled: false,
      turn: 2,
      hasSuccessfulPython: true,
    }),
    16384
  );
  assert.equal(
    resolveGeminiToolConfig({
      toolsEnabled: true,
      toolsDisabled: false,
      turn: 2,
      hasSuccessfulPython: true,
    }),
    undefined
  );

  // toolsDisabled -> mode NONE + full baseMaxTokens
  assert.equal(
    resolveGeminiTurnMaxOutputTokens(16384, {
      toolsEnabled: true,
      toolsDisabled: true,
      turn: 4,
      hasSuccessfulPython: false,
    }),
    16384
  );
  assert.deepEqual(
    resolveGeminiToolConfig({
      toolsEnabled: true,
      toolsDisabled: true,
      turn: 4,
      hasSuccessfulPython: false,
    }),
    { functionCallingConfig: { mode: "NONE" } }
  );

  // toolsEnabled=false -> undefined + full baseMaxTokens
  assert.equal(
    resolveGeminiTurnMaxOutputTokens(16384, {
      toolsEnabled: false,
      toolsDisabled: false,
      turn: 1,
      hasSuccessfulPython: false,
    }),
    16384
  );
  assert.equal(
    resolveGeminiToolConfig({
      toolsEnabled: false,
      toolsDisabled: false,
      turn: 1,
      hasSuccessfulPython: false,
    }),
    undefined
  );
});

test("filterGeminiToolTurnParts drops pure non-thought draft text while keeping functionCall, thought, and thoughtSignature", () => {
  const parts = [
    { text: "Let me inspect the workspace first." },
    { text: "Internal thinking", thought: true, thoughtSignature: "sig_t" },
    { functionCall: { name: "inspect_workspace", args: {} }, thoughtSignature: "sig_fc" },
    { text: "Trailing narration" },
  ];
  const filtered = filterGeminiToolTurnParts(parts);
  assert.equal(filtered.length, 2);
  assert.deepEqual(filtered[0], parts[1]);
  assert.deepEqual(filtered[1], parts[2]);

  // Falls back to original parts if filter would be empty
  const onlyText = [{ text: "fallback" }];
  assert.deepEqual(filterGeminiToolTurnParts(onlyText), onlyText);
});

test("runGemini sets toolConfig mode ANY pre-python, omits it post-python, sets NONE at limit, and strips pure draft prose from echoed contents", async () => {
  const dataDir = mkTmp("arena-gem-toolcfg-data-");
  const ws = mkTmp("arena-gem-toolcfg-ws-");
  const out = mkTmp("arena-gem-toolcfg-out-");
  const origFetch = globalThis.fetch;
  try {
    fs.writeFileSync(path.join(ws, "note.txt"), "hello", "utf8");
    saveApiKeys(dataDir, { gemini: "gem-mock" });

    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      const turn = bodies.length;
      if (turn === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: "STRAY_PROSE_T1" },
                    { text: "THOUGHT_T1", thought: true },
                    { functionCall: { name: "inspect_workspace", args: {} }, thoughtSignature: "SIG_1" },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 15, thoughtsTokenCount: 5 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (turn === 2) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: "STRAY_PROSE_T2" },
                    { functionCall: { name: "run_python", args: { code: "print(42)" } }, thoughtSignature: "SIG_2" },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 20, thoughtsTokenCount: 5 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (turn === 3) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: "STRAY_PROSE_T3" },
                    { functionCall: { name: "write_artifact", args: { filename: "a.txt", content: "ok" } }, thoughtSignature: "SIG_3" },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 90, candidatesTokenCount: 20, thoughtsTokenCount: 10 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Gemini final answer." }] } }],
          usageMetadata: { promptTokenCount: 110, candidatesTokenCount: 40, thoughtsTokenCount: 20 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const res = await runProviderCompletion({
      dataDir,
      provider: "gemini",
      model: "gemini-4-neon",
      effort: "high",
      systemPrompt: "sys",
      userPrompt: "analyze",
      toolsEnabled: true,
      workspacePath: ws,
      outputDir: out,
      maxToolTurns: 4,
    });

    assert.equal(res.text, "Gemini final answer.");
    assert.equal(bodies.length, 4);

    // T1 (initial discovery): mode ANY + 4096 maxOutputTokens + LOW thinking
    assert.deepEqual(bodies[0].toolConfig, { functionCallingConfig: { mode: "ANY" } });
    assert.equal((bodies[0].generationConfig as Record<string, unknown>).maxOutputTokens, 4096);
    assert.deepEqual((bodies[0].generationConfig as Record<string, unknown>).thinkingConfig, { thinkingLevel: "LOW" });

    // T2 (follow-up tool turn): AUTO (omitted) + 16384 maxOutputTokens + LOW thinking
    assert.equal(bodies[1].toolConfig, undefined);
    assert.equal((bodies[1].generationConfig as Record<string, unknown>).maxOutputTokens, 16384);
    assert.deepEqual((bodies[1].generationConfig as Record<string, unknown>).thinkingConfig, { thinkingLevel: "LOW" });

    // T3 (post-python, tools still enabled): AUTO (omitted) + 16384 maxOutputTokens + MEDIUM thinking
    assert.equal(bodies[2].toolConfig, undefined);
    assert.equal((bodies[2].generationConfig as Record<string, unknown>).maxOutputTokens, 16384);
    assert.deepEqual((bodies[2].generationConfig as Record<string, unknown>).thinkingConfig, { thinkingLevel: "MEDIUM" });

    // T4 (toolsDisabled): mode NONE, 16384 maxOutputTokens, HIGH thinking
    assert.deepEqual(bodies[3].toolConfig, { functionCallingConfig: { mode: "NONE" } });
    assert.equal((bodies[3].generationConfig as Record<string, unknown>).maxOutputTokens, 16384);
    assert.deepEqual((bodies[3].generationConfig as Record<string, unknown>).thinkingConfig, { thinkingLevel: "HIGH" });

    // Echoed model turns in T4 contents must NOT include STRAY_PROSE_T* while preserving thought + thoughtSignature
    const serializedT4Contents = JSON.stringify(bodies[3].contents);
    assert.doesNotMatch(serializedT4Contents, /STRAY_PROSE_T1|STRAY_PROSE_T2|STRAY_PROSE_T3/);
    assert.match(serializedT4Contents, /THOUGHT_T1/);
    assert.match(serializedT4Contents, /SIG_1/);
    assert.match(serializedT4Contents, /SIG_2/);
    assert.match(serializedT4Contents, /SIG_3/);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("runGemini on non-Python codebase/doc tools workspace steps T3 to MEDIUM, omits mode ANY on T2-T3, and allows T3 synthesis", async () => {
  const dataDir = mkTmp("arena-gem-nonpy-data-");
  const ws = mkTmp("arena-gem-nonpy-ws-");
  const out = mkTmp("arena-gem-nonpy-out-");
  const origFetch = globalThis.fetch;
  try {
    fs.writeFileSync(path.join(ws, "app.ts"), "export const answer = 42;\n", "utf8");
    saveApiKeys(dataDir, { gemini: "gem-mock" });

    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      const turn = bodies.length;
      if (turn === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ functionCall: { name: "inspect_workspace", args: {} }, thoughtSignature: "S1" }],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 15, thoughtsTokenCount: 5 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (turn === 2) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ functionCall: { name: "read_file", args: { path: "app.ts" } }, thoughtSignature: "S2" }],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 15, thoughtsTokenCount: 5 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      // Turn 3: ready to synthesize without ever calling run_python!
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Audit complete on T3." }] } }],
          usageMetadata: { promptTokenCount: 110, candidatesTokenCount: 60, thoughtsTokenCount: 25 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const res = await runProviderCompletion({
      dataDir,
      provider: "gemini",
      model: "gemini-4-neon",
      effort: "high",
      systemPrompt: "sys",
      userPrompt: "audit codebase",
      toolsEnabled: true,
      workspacePath: ws,
      outputDir: out,
      maxToolTurns: 4,
    });

    assert.equal(res.text, "Audit complete on T3.");
    assert.equal(bodies.length, 3);
    assert.deepEqual(
      res.turnMetrics.map((m) => m.effort),
      ["low", "low", "medium"]
    );
    // T1: mode ANY + 4096 + LOW
    assert.deepEqual(bodies[0].toolConfig, { functionCallingConfig: { mode: "ANY" } });
    assert.equal((bodies[0].generationConfig as Record<string, unknown>).maxOutputTokens, 4096);
    // T2: no forced mode ANY + 16384 + LOW
    assert.equal(bodies[1].toolConfig, undefined);
    assert.equal((bodies[1].generationConfig as Record<string, unknown>).maxOutputTokens, 16384);
    assert.deepEqual((bodies[1].generationConfig as Record<string, unknown>).thinkingConfig, { thinkingLevel: "LOW" });
    // T3: no forced mode ANY + 16384 + MEDIUM (even though run_python was never called)
    assert.equal(bodies[2].toolConfig, undefined);
    assert.equal((bodies[2].generationConfig as Record<string, unknown>).maxOutputTokens, 16384);
    assert.deepEqual((bodies[2].generationConfig as Record<string, unknown>).thinkingConfig, { thinkingLevel: "MEDIUM" });
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("runOpenAiCompatible (xai/Grok) pushes content: null on tool-calling assistant turns", async () => {
  const dataDir = mkTmp("arena-xai-null-data-");
  const ws = mkTmp("arena-xai-null-ws-");
  const out = mkTmp("arena-xai-null-out-");
  const origFetch = globalThis.fetch;
  try {
    fs.writeFileSync(path.join(ws, "note.txt"), "hello", "utf8");
    saveApiKeys(dataDir, { xai: "sk-xai-mock" });

    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      const turn = bodies.length;
      if (turn === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "GROK_INTERMEDIATE_NARRATION_SHOULD_NOT_ECHO",
                  tool_calls: [
                    { id: "tc_1", type: "function", function: { name: "inspect_workspace", arguments: "{}" } },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 20 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Grok final answer." } }],
          usage: { prompt_tokens: 90, completion_tokens: 30 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const res = await runProviderCompletion({
      dataDir,
      provider: "xai",
      model: "grok-4.7",
      effort: "high",
      systemPrompt: "sys",
      userPrompt: "analyze",
      toolsEnabled: true,
      workspacePath: ws,
      outputDir: out,
      maxToolTurns: 3,
    });

    assert.equal(res.text, "Grok final answer.");
    assert.equal(bodies.length, 2);
    const t2Messages = bodies[1].messages as Array<Record<string, unknown>>;
    const assistantTurn = t2Messages.find((m) => m.role === "assistant");
    assert.ok(assistantTurn);
    assert.equal(assistantTurn.content, null);
    assert.ok(Array.isArray(assistantTurn.tool_calls));
    assert.doesNotMatch(JSON.stringify(t2Messages), /GROK_INTERMEDIATE_NARRATION_SHOULD_NOT_ECHO/);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("resolveGroundedEffort steps xai high->medium while preserving other providers, and ensureJsonKeywordInInput guards OpenAI jsonMode", async () => {
  assert.equal(resolveGroundedEffort("xai", "high"), "medium");
  assert.equal(resolveGroundedEffort("xai", "medium"), "medium");
  assert.equal(resolveGroundedEffort("xai", "low"), "low");
  assert.equal(resolveGroundedEffort("xai", "none"), "none");
  assert.equal(resolveGroundedEffort("anthropic", "high"), "high");
  assert.equal(resolveGroundedEffort("openai", "high"), "high");
  assert.equal(resolveGroundedEffort("gemini", "high"), "high");

  assert.equal(ensureJsonKeywordInInput("Return strict JSON please."), "Return strict JSON please.");
  assert.match(String(ensureJsonKeywordInInput("Review this vendor RFC.")), /Return valid JSON\./);

  const dataDir = mkTmp("arena-grounded-eff-");
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { xai: "sk-xai-mock", openai: "sk-oai-mock" });

    // 1. xAI grounded mode sends reasoning_effort: "medium" and records finish_reason as stopReason
    let xaiBody: Record<string, unknown> | null = null;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      xaiBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: "Grounded Grok response." } }],
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const xaiRes = await runProviderCompletion({
      dataDir,
      provider: "xai",
      model: "grok-4.7",
      effort: "high",
      systemPrompt: "sys",
      userPrompt: "Analyze RFC",
      toolsEnabled: false,
    });
    assert.equal((xaiBody as unknown as { reasoning_effort?: string })?.reasoning_effort, "medium");
    assert.equal(xaiRes.stopReason, "stop");
    assert.equal(xaiRes.turnMetrics[0]?.stopReason, "stop");

    // 2. OpenAI jsonMode appends JSON keyword to input when absent and records incomplete stopReason
    let oaiBody: Record<string, unknown> | null = null;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      oaiBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "resp_json",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [{ type: "message", content: [{ type: "output_text", text: '{"ok":true}' }] }],
          usage: { input_tokens: 80, output_tokens: 40 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const oaiRes = await runProviderCompletion({
      dataDir,
      provider: "openai",
      model: "gpt-5-mini",
      effort: "low",
      systemPrompt: "Return strict JSON",
      userPrompt: "Evaluate contract terms without mentioning the format word.",
      jsonMode: true,
      toolsEnabled: false,
    });
    assert.match(String((oaiBody as unknown as { input?: string })?.input ?? ""), /\bjson\b/i);
    assert.equal(oaiRes.stopReason, "max_output_tokens");
    assert.equal(oaiRes.turnMetrics[0]?.stopReason, "max_output_tokens");
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("shouldGrantToolRecoveryTurn grants at most +1 turn after T2 run_python failure while keeping happy path at 4 turns", async () => {
  assert.equal(
    shouldGrantToolRecoveryTurn({ toolName: "run_python", ok: false, turn: 2, maxTurns: 4, recoveryGranted: false }),
    true
  );
  assert.equal(
    shouldGrantToolRecoveryTurn({ toolName: "run_python", ok: true, turn: 2, maxTurns: 4, recoveryGranted: false }),
    false
  );
  assert.equal(
    shouldGrantToolRecoveryTurn({ toolName: "run_python", ok: false, turn: 3, maxTurns: 4, recoveryGranted: true }),
    false
  );
  assert.equal(
    shouldGrantToolRecoveryTurn({ toolName: "read_file", ok: false, turn: 2, maxTurns: 4, recoveryGranted: false }),
    false
  );
  assert.equal(
    shouldGrantToolRecoveryTurn({ toolName: "run_python", ok: false, turn: 4, maxTurns: 4, recoveryGranted: false }),
    false
  );

  // End-to-end verification on Anthropic: T1 inspect -> T2 pyFail (+1 recovery -> 5 turns) -> T3 pyOk -> T4 pyOk -> T5 toolsDisabled synthesis
  const dataDir = mkTmp("arena-recovery-data-");
  const ws = mkTmp("arena-recovery-ws-");
  const out = mkTmp("arena-recovery-out-");
  const origFetch = globalThis.fetch;
  try {
    fs.writeFileSync(path.join(ws, "note.txt"), "hello", "utf8");
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock" });

    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      const turn = bodies.length;
      if (turn === 1) {
        return new Response(
          JSON.stringify({
            stop_reason: "tool_use",
            content: [{ type: "tool_use", id: "tu_1", name: "inspect_workspace", input: {} }],
            usage: { input_tokens: 50, output_tokens: 15 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (turn === 2) {
        // Deliberate Python failure on T2 -> triggers +1 recovery turn
        return new Response(
          JSON.stringify({
            stop_reason: "tool_use",
            content: [{ type: "tool_use", id: "tu_2", name: "run_python", input: { code: "raise ValueError('bad')" } }],
            usage: { input_tokens: 60, output_tokens: 20 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (turn === 3) {
        // Retry Python succeeds (with >10k stdout to also verify compaction telemetry in ToolTraceEntry!)
        return new Response(
          JSON.stringify({
            stop_reason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "tu_3",
                name: "run_python",
                input: { code: 'print("HEAD"); print("X" * 11000); print("TAIL")' },
              },
            ],
            usage: { input_tokens: 70, output_tokens: 20 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (turn === 4) {
        // Second Python verification turn on T4 (only possible because recovery granted +1 turn!)
        return new Response(
          JSON.stringify({
            stop_reason: "tool_use",
            content: [{ type: "tool_use", id: "tu_4", name: "run_python", input: { code: 'print("SQL_VERIFIED")' } }],
            usage: { input_tokens: 80, output_tokens: 20 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Recovered final synthesis." }],
          usage: { input_tokens: 90, output_tokens: 40 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const res = await runProviderCompletion({
      dataDir,
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "high",
      systemPrompt: "sys",
      userPrompt: "audit",
      toolsEnabled: true,
      workspacePath: ws,
      outputDir: out,
      maxToolTurns: 4,
    });

    assert.equal(res.text, "Recovered final synthesis.");
    assert.equal(res.stopReason, "end_turn");
    assert.equal(bodies.length, 5);
    assert.deepEqual(
      res.turnMetrics.map((m) => ({ turn: m.turn, effort: m.effort, dis: m.toolsDisabled, stop: m.stopReason })),
      [
        { turn: 1, effort: "low", dis: false, stop: "tool_use" },
        { turn: 2, effort: "low", dis: false, stop: "tool_use" },
        { turn: 3, effort: "medium", dis: false, stop: "tool_use" },
        { turn: 4, effort: "medium", dis: false, stop: "tool_use" },
        { turn: 5, effort: "high", dis: true, stop: "end_turn" },
      ]
    );
    // Verify compaction telemetry recorded on T3 run_python ToolTraceEntry
    const t3Trace = res.toolTrace.find((t) => t.turn === 3);
    assert.equal(t3Trace?.compacted, true);
    assert.ok((t3Trace?.rawOutputChars ?? 0) > 10_000);
    assert.ok((t3Trace?.omittedChars ?? 0) > 0);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("runGemini persists finishReason (including MAX_TOKENS) onto turnMetrics and CompletionResult.stopReason", async () => {
  const dataDir = mkTmp("arena-gem-stop-");
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { gemini: "gem-mock" });
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "MAX_TOKENS",
              content: { parts: [{ text: "Truncated text..." }] },
            },
          ],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 16384, thoughtsTokenCount: 8000 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as typeof fetch;

    const res = await runProviderCompletion({
      dataDir,
      provider: "gemini",
      model: "gemini-4-neon",
      effort: "high",
      systemPrompt: "sys",
      userPrompt: "write report",
      toolsEnabled: false,
    });
    assert.equal(res.stopReason, "MAX_TOKENS");
    assert.equal(res.turnMetrics[0]?.stopReason, "MAX_TOKENS");
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
