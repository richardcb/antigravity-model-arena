import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { saveApiKeys } from "../server/config.js";
import {
  TRUNCATED_TOOL_CALL_MESSAGE,
  normalizeAnthropicFinishReason,
  normalizeChatCompletionsFinishReason,
  normalizeGeminiFinishReason,
  normalizeOpenAiResponsesFinishReason,
  ProviderRunError,
  RETRY_AFTER_CAP_MS,
  anthropicAcceptsTemperature,
  resolveAnthropicReasoningParams,
  fetchWithTransientRetry,
  isModelNotFoundError,
  parseRetryAfterMs,
  transientBackoffDelayMs,
  modelFamilyKey,
  openAiPromptCacheKey,
  parseToolCallArguments,
  pickBestFallbackModel,
  runProviderCompletion,
} from "../server/providers.js";
import type { ApiProviderId } from "../shared/types.js";

// Every request in this file is answered by a mocked fetch: no live vendor calls.
// Streaming is switched off here so request counts stay deterministic; the
// streaming path has its own test file.
process.env.ARENA_DISABLE_STREAMING = "1";

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const MODELS: Record<ApiProviderId, string> = {
  anthropic: "claude-opus-5-5",
  openai: "gpt-6.2-sol",
  xai: "grok-4.7",
  gemini: "gemini-4-neon",
};

function withEnv(): { dataDir: string; ws: string; out: string; cleanup: () => void } {
  const dataDir = mkTmp("arena-audit-data-");
  const ws = mkTmp("arena-audit-ws-");
  const out = mkTmp("arena-audit-out-");
  fs.writeFileSync(path.join(ws, "note.txt"), "hello", "utf8");
  saveApiKeys(dataDir, {
    anthropic: "sk-ant-mock",
    openai: "sk-oai-mock",
    xai: "sk-xai-mock",
    gemini: "gem-mock",
  });
  return {
    dataDir,
    ws,
    out,
    cleanup: () => {
      for (const d of [dataDir, ws, out]) fs.rmSync(d, { recursive: true, force: true });
    },
  };
}

/** A tool-call turn for `provider`, optionally carrying a given raw finish signal. */
function toolCallTurn(provider: ApiProviderId, opts: { finish?: string; rawArgs?: string } = {}): unknown {
  const argsObj = { path: "note.txt" };
  const rawArgs = opts.rawArgs ?? JSON.stringify(argsObj);
  if (provider === "anthropic") {
    return {
      content: [{ type: "tool_use", id: "tu_1", name: "read_file", input: argsObj }],
      stop_reason: opts.finish ?? "tool_use",
      usage: { input_tokens: 10, output_tokens: 10 },
    };
  }
  if (provider === "openai") {
    return {
      id: "resp_1",
      status: opts.finish ? "incomplete" : "completed",
      ...(opts.finish ? { incomplete_details: { reason: opts.finish } } : {}),
      output: [{ type: "function_call", call_id: "fc_1", name: "read_file", arguments: rawArgs }],
      usage: { input_tokens: 10, output_tokens: 10 },
    };
  }
  if (provider === "xai") {
    return {
      choices: [
        {
          finish_reason: opts.finish ?? "tool_calls",
          message: {
            content: null,
            tool_calls: [{ id: "tc_1", type: "function", function: { name: "read_file", arguments: rawArgs } }],
          },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    };
  }
  return {
    candidates: [
      {
        finishReason: opts.finish ?? "STOP",
        content: { parts: [{ functionCall: { name: "read_file", args: argsObj } }] },
      },
    ],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10 },
  };
}

function textTurn(provider: ApiProviderId, text: string): unknown {
  if (provider === "anthropic") {
    return { content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 } };
  }
  if (provider === "openai") {
    return {
      id: "resp_2",
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text }] }],
      usage: { input_tokens: 10, output_tokens: 10 },
    };
  }
  if (provider === "xai") {
    return { choices: [{ finish_reason: "stop", message: { content: text } }], usage: { prompt_tokens: 10, completion_tokens: 10 } };
  }
  return {
    candidates: [{ finishReason: "STOP", content: { parts: [{ text }] } }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10 },
  };
}

/** Extracts the tool result text the harness sent back on the second request. */
function sentToolResult(provider: ApiProviderId, body: Record<string, unknown>): string {
  if (provider === "anthropic") {
    const msgs = body.messages as Array<{ role: string; content: Array<{ content?: string }> }>;
    return String(msgs[msgs.length - 1].content[0].content ?? "");
  }
  if (provider === "openai") {
    return String((body.input as Array<{ output?: string }>)[0].output ?? "");
  }
  if (provider === "xai") {
    const msgs = body.messages as Array<{ role: string; content?: string }>;
    return String(msgs.find((m) => m.role === "tool")?.content ?? "");
  }
  const contents = body.contents as Array<{ parts: Array<{ functionResponse?: { response?: { output?: string } } }> }>;
  return String(contents[contents.length - 1].parts[0].functionResponse?.response?.output ?? "");
}

test("finish reasons: vendor stop reasons normalise to stop/length/tool_use/blocked/malformed/other", () => {
  assert.equal(normalizeAnthropicFinishReason("end_turn"), "stop");
  assert.equal(normalizeAnthropicFinishReason(undefined), "stop");
  assert.equal(normalizeAnthropicFinishReason("max_tokens"), "length");
  assert.equal(normalizeAnthropicFinishReason("refusal"), "blocked");
  assert.equal(normalizeAnthropicFinishReason("tool_use"), "tool_use");
  assert.equal(normalizeAnthropicFinishReason("pause_turn"), "other");

  assert.equal(normalizeOpenAiResponsesFinishReason("completed", undefined), "stop");
  assert.equal(normalizeOpenAiResponsesFinishReason("incomplete", "max_output_tokens"), "length");
  assert.equal(normalizeOpenAiResponsesFinishReason("incomplete", "content_filter"), "blocked");
  assert.equal(normalizeOpenAiResponsesFinishReason("incomplete", "something_new"), "other");

  assert.equal(normalizeChatCompletionsFinishReason("stop"), "stop");
  assert.equal(normalizeChatCompletionsFinishReason("length"), "length");
  assert.equal(normalizeChatCompletionsFinishReason("content_filter"), "blocked");
  assert.equal(normalizeChatCompletionsFinishReason("tool_calls"), "tool_use");

  assert.equal(normalizeGeminiFinishReason("STOP"), "stop");
  assert.equal(normalizeGeminiFinishReason("MAX_TOKENS"), "length");
  for (const r of ["SAFETY", "RECITATION", "PROHIBITED_CONTENT"]) {
    assert.equal(normalizeGeminiFinishReason(r), "blocked");
  }
  assert.equal(normalizeGeminiFinishReason("MALFORMED_FUNCTION_CALL"), "malformed");
  assert.equal(normalizeGeminiFinishReason(undefined, "SAFETY"), "blocked");
  assert.equal(normalizeGeminiFinishReason("OTHER"), "other");
});

test("finish reasons: each provider reports the normalised finish reason of its final turn, keeping raw stopReason", async () => {
  const env = withEnv();
  const origFetch = globalThis.fetch;
  try {
    const cases: Array<{ provider: ApiProviderId; body: unknown; raw: string; expected: string }> = [
      {
        provider: "anthropic",
        body: { content: [], stop_reason: "refusal", usage: { input_tokens: 5, output_tokens: 0 } },
        raw: "refusal",
        expected: "blocked",
      },
      {
        provider: "openai",
        body: {
          id: "r",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [{ type: "message", content: [{ type: "output_text", text: "half" }] }],
          usage: { input_tokens: 5, output_tokens: 5 },
        },
        raw: "max_output_tokens",
        expected: "length",
      },
      {
        provider: "xai",
        body: { choices: [{ finish_reason: "content_filter", message: { content: "" } }], usage: { prompt_tokens: 5, completion_tokens: 0 } },
        raw: "content_filter",
        expected: "blocked",
      },
      {
        provider: "gemini",
        body: { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "half" }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5 } },
        raw: "MAX_TOKENS",
        expected: "length",
      },
    ];
    for (const c of cases) {
      globalThis.fetch = (async () => json(c.body)) as typeof fetch;
      const res = await runProviderCompletion({
        dataDir: env.dataDir,
        provider: c.provider,
        model: MODELS[c.provider],
        effort: "low",
        systemPrompt: "sys",
        userPrompt: "hi",
        toolsEnabled: false,
      });
      assert.equal(res.stopReason, c.raw, `${c.provider} raw stopReason`);
      assert.equal(res.finishReason, c.expected, `${c.provider} finishReason`);
      assert.equal(res.turnMetrics[0].finishReason, c.expected, `${c.provider} turn metric finishReason`);
    }
  } finally {
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

test("finish reasons: tool calls from a response cut off at the token limit are never executed", async () => {
  const env = withEnv();
  const origFetch = globalThis.fetch;
  try {
    const lengthSignal: Record<ApiProviderId, string> = {
      anthropic: "max_tokens",
      openai: "max_output_tokens",
      xai: "length",
      gemini: "MAX_TOKENS",
    };
    for (const provider of Object.keys(MODELS) as ApiProviderId[]) {
      const bodies: Array<Record<string, unknown>> = [];
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return json(
          bodies.length === 1
            ? toolCallTurn(provider, { finish: lengthSignal[provider] })
            : textTurn(provider, "Final.")
        );
      }) as typeof fetch;

      const res = await runProviderCompletion({
        dataDir: env.dataDir,
        provider,
        model: MODELS[provider],
        effort: "low",
        systemPrompt: "sys",
        userPrompt: "read note.txt",
        toolsEnabled: true,
        workspacePath: env.ws,
        outputDir: env.out,
        maxToolTurns: 3,
      });

      assert.equal(bodies.length, 2, `${provider}: one cut-off turn then the final turn`);
      assert.equal(res.text, "Final.");
      assert.equal(res.toolTrace.length, 1);
      assert.equal(res.toolTrace[0].ok, false, `${provider}: cut-off call must be reported as not run`);
      assert.match(res.toolTrace[0].error ?? "", /cut off/);
      const sent = sentToolResult(provider, bodies[1]);
      assert.equal(sent, TRUNCATED_TOOL_CALL_MESSAGE, `${provider}: model is told to resend a shorter call`);
      assert.ok(!sent.includes("hello"), `${provider}: the file must not have been read`);
      assert.equal(res.turnMetrics[0].finishReason, "length");
      assert.equal(res.finishReason, "stop");
    }
  } finally {
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

test("finish reasons: Gemini MALFORMED_FUNCTION_CALL retries the turn once, then gives up", async () => {
  const env = withEnv();
  const origFetch = globalThis.fetch;
  try {
    const malformed = {
      candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL", content: { parts: [] } }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 7 },
    };

    // Tools mode: malformed, then a good call on the retry, then the answer.
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) return json(malformed);
      if (calls === 2) return json(toolCallTurn("gemini"));
      return json(textTurn("gemini", "Recovered."));
    }) as typeof fetch;
    const res = await runProviderCompletion({
      dataDir: env.dataDir,
      provider: "gemini",
      model: MODELS.gemini,
      effort: "low",
      systemPrompt: "sys",
      userPrompt: "read note.txt",
      toolsEnabled: true,
      workspacePath: env.ws,
      outputDir: env.out,
      maxToolTurns: 3,
    });
    assert.equal(calls, 3);
    assert.equal(res.text, "Recovered.");
    assert.equal(res.toolTrace.length, 1);
    assert.equal(res.toolTrace[0].ok, true);
    // The failed attempt's tokens are counted, both in the turn and the total.
    assert.equal(res.turnMetrics[0].inputTokens, 110);
    assert.equal(res.usage.inputTokens, 120);

    // Malformed twice: one retry only, then the result reports "malformed".
    calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return json(malformed);
    }) as typeof fetch;
    const gaveUp = await runProviderCompletion({
      dataDir: env.dataDir,
      provider: "gemini",
      model: MODELS.gemini,
      effort: "low",
      systemPrompt: "sys",
      userPrompt: "hi",
      toolsEnabled: false,
    });
    assert.equal(calls, 2);
    assert.equal(gaveUp.finishReason, "malformed");
    assert.equal(gaveUp.stopReason, "MALFORMED_FUNCTION_CALL");
    assert.equal(gaveUp.usage.inputTokens, 200);
  } finally {
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

test("tool arguments: invalid JSON is reported back to the model instead of running the tool with {}", async () => {
  assert.deepEqual(parseToolCallArguments(""), { args: {} });
  assert.deepEqual(parseToolCallArguments(undefined), { args: {} });
  assert.deepEqual(parseToolCallArguments('{"path":"a"}'), { args: { path: "a" } });
  assert.match(parseToolCallArguments('{"path": "a"').error ?? "", /JSON|Expected|Unterminated/i);
  assert.equal(parseToolCallArguments("[1,2]").error, "arguments must be a JSON object");
  assert.equal(parseToolCallArguments('"str"').error, "arguments must be a JSON object");

  const env = withEnv();
  const origFetch = globalThis.fetch;
  try {
    for (const provider of ["openai", "xai"] as ApiProviderId[]) {
      const bodies: Array<Record<string, unknown>> = [];
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return json(
          bodies.length === 1
            ? toolCallTurn(provider, { rawArgs: '{"path": "note.txt"' })
            : textTurn(provider, "Final.")
        );
      }) as typeof fetch;

      const res = await runProviderCompletion({
        dataDir: env.dataDir,
        provider,
        model: MODELS[provider],
        effort: "low",
        systemPrompt: "sys",
        userPrompt: "read note.txt",
        toolsEnabled: true,
        workspacePath: env.ws,
        outputDir: env.out,
        maxToolTurns: 3,
      });

      assert.equal(bodies.length, 2);
      const sent = sentToolResult(provider, bodies[1]);
      assert.match(sent, /^Invalid JSON in tool arguments: .+\. Resend the call with valid JSON\.$/, `${provider}: ${sent}`);
      assert.ok(!sent.includes("EISDIR"), `${provider}: tool must not have run with empty args`);
      assert.equal(res.toolTrace[0].ok, false);
      assert.match(res.toolTrace[0].error ?? "", /Invalid JSON/);
    }
  } finally {
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

test("partial spend: a failure after earlier turns throws ProviderRunError carrying usage, model, trace and turn metrics", async () => {
  const env = withEnv();
  const origFetch = globalThis.fetch;
  try {
    for (const provider of Object.keys(MODELS) as ApiProviderId[]) {
      let calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        if (calls === 1) return json(toolCallTurn(provider));
        return json({ error: { message: "invalid request: context too long" } }, 400);
      }) as typeof fetch;

      let caught: unknown;
      try {
        await runProviderCompletion({
          dataDir: env.dataDir,
          provider,
          model: MODELS[provider],
          effort: "low",
          systemPrompt: "sys",
          userPrompt: "read note.txt",
          toolsEnabled: true,
          workspacePath: env.ws,
          outputDir: env.out,
          maxToolTurns: 3,
        });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof ProviderRunError, `${provider}: expected ProviderRunError`);
      const e = caught as ProviderRunError;
      for (const prop of ["partialUsage", "partialModelUsed", "partialToolTrace", "partialTurnMetrics"]) {
        assert.ok(Object.hasOwn(e, prop), `${provider}: ${prop} must be an own property`);
      }
      assert.equal(e.status, 400);
      assert.match(e.message, /HTTP 400/);
      assert.equal(e.partialModelUsed, MODELS[provider]);
      assert.equal(e.partialUsage.inputTokens, 10, `${provider}: turn-1 input tokens kept`);
      assert.equal(e.partialUsage.outputTokens, 10);
      assert.ok(e.partialUsage.estimatedCostUsd > 0, `${provider}: turn-1 cost kept`);
      assert.equal(e.partialToolTrace.length, 1);
      assert.equal(e.partialTurnMetrics.length, 1);
    }
  } finally {
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

test("partial spend: a model-not-found restart carries the first attempt's usage into the total", async () => {
  const env = withEnv();
  const origFetch = globalThis.fetch;
  try {
    const seen: string[] = [];
    let fallbackFails = false;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/models?")) {
        return json({
          models: [
            { name: "models/gemini-3.9-flash", supportedGenerationMethods: ["generateContent"] },
          ],
        });
      }
      seen.push(u);
      if (u.includes("gemini-3.8-flash")) {
        if (seen.length === 1) {
          // First attempt spends tokens (a malformed turn), then the retry finds the model gone.
          return json({
            candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL", content: { parts: [] } }],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5 },
          });
        }
        return json(
          { error: { code: 404, message: "models/gemini-3.8-flash is not found for API version v1beta", status: "NOT_FOUND" } },
          404
        );
      }
      if (fallbackFails) return json({ error: { message: "bad request" } }, 400);
      return json(textTurn("gemini", "From the fallback."));
    }) as typeof fetch;

    const res = await runProviderCompletion({
      dataDir: env.dataDir,
      provider: "gemini",
      model: "gemini-3.8-flash",
      effort: "low",
      systemPrompt: "sys",
      userPrompt: "hi",
      toolsEnabled: false,
    });
    assert.equal(res.modelUsed, "gemini-3.9-flash");
    assert.equal(res.text, "From the fallback.");
    assert.equal(res.usage.inputTokens, 110, "first attempt's 100 input tokens are kept");
    assert.equal(res.usage.outputTokens, 15);

    seen.length = 0;
    fallbackFails = true;
    await assert.rejects(
      () =>
        runProviderCompletion({
          dataDir: env.dataDir,
          provider: "gemini",
          model: "gemini-3.8-flash",
          effort: "low",
          systemPrompt: "sys",
          userPrompt: "hi",
          toolsEnabled: false,
        }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderRunError);
        assert.equal(err.partialModelUsed, "gemini-3.9-flash");
        assert.equal(err.partialUsage.inputTokens, 100, "first attempt's spend survives a failed fallback");
        return true;
      }
    );
  } finally {
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

test("model fallback: family keys, strict model-not-found detection, same-tier and never-more-expensive choice", () => {
  assert.equal(modelFamilyKey("claude-opus-5-5"), "claude-opus");
  assert.equal(modelFamilyKey("claude-opus-4-5-20251101"), "claude-opus");
  assert.equal(modelFamilyKey("claude-sonnet-5-5"), "claude-sonnet");
  assert.equal(modelFamilyKey("gpt-6.2-sol"), "gpt-sol");
  assert.equal(modelFamilyKey("gpt-5-mini"), "gpt-mini");
  assert.equal(modelFamilyKey("gemini-3.8-flash"), "gemini-flash");
  assert.equal(modelFamilyKey("models/gemini-4-neon"), "gemini-neon");
  assert.equal(modelFamilyKey("grok-4.7"), "grok");
  assert.equal(modelFamilyKey("grok-4.20-0309-non-reasoning"), "grok-non-reasoning");

  // Only real "this model does not exist" responses count.
  assert.equal(isModelNotFoundError(404, "Not Found"), false, "bare 404 (wrong URL / proxy) is not a missing model");
  assert.equal(isModelNotFoundError(404, '{"error":{"message":"file does not exist"}}'), false);
  assert.equal(isModelNotFoundError(404, '{"type":"error","error":{"type":"not_found_error","message":"model: claude-x"}}'), true);
  assert.equal(isModelNotFoundError(404, "models/gemini-9 is not found for API version v1beta"), true);
  assert.equal(isModelNotFoundError(400, '{"error":{"code":"model_not_found"}}'), true);
  assert.equal(isModelNotFoundError(400, "The model `grok-9` does not exist or your team does not have access to it."), true);
  assert.equal(isModelNotFoundError(400, '"thinking.type.between_tools" is not supported for this model.'), false);
  assert.equal(isModelNotFoundError(400, "Tool 'x' does not exist"), false);
  assert.equal(isModelNotFoundError(500, "model overloaded"), false);

  // A retired cheap model is replaced within its tier, not by the flagship.
  assert.equal(pickBestFallbackModel("gemini", ["gemini-4-neon", "gemini-3.8-flash"], "gemini-3.7-flash"), "gemini-3.8-flash");
  assert.equal(pickBestFallbackModel("openai", ["gpt-6.2-sol", "gpt-6.2-astra"], "gpt-6-luna"), null);
  assert.equal(pickBestFallbackModel("anthropic", ["claude-opus-5-5", "claude-fable-5-2"], "claude-sonnet-5-5"), null);
  // Same family but a higher per-token price is refused.
  assert.equal(pickBestFallbackModel("openai", ["gpt-5.6-sol", "gpt-6-sol"], "gpt-6.2-sol"), "gpt-6-sol");
  assert.equal(pickBestFallbackModel("openai", ["gpt-5.6-sol"], "gpt-6.2-sol"), null);
  // Retired models are never picked.
  assert.equal(pickBestFallbackModel("anthropic", ["claude-opus-4-20250514"], "claude-opus-4-1"), null);
  assert.equal(pickBestFallbackModel("openai", ["gpt-5", "gpt-5.5"], "gpt-5.4"), null);
  assert.equal(pickBestFallbackModel("gemini", ["gemini-2.5-pro"], "gemini-2.0-pro"), null);
});

test("model fallback: no same-tier model fails clearly; a missing model after tools ran never restarts", async () => {
  const env = withEnv();
  const origFetch = globalThis.fetch;
  try {
    const completionModels: string[] = [];
    let discoveryCalls = 0;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/v1/models")) {
        discoveryCalls++;
        return json({ data: [{ id: "gpt-6.2-astra" }, { id: "gpt-6.2-sol" }] });
      }
      completionModels.push((JSON.parse(String(init?.body ?? "{}")) as { model: string }).model);
      return json({ error: { message: "The model `gpt-6-luna` does not exist", code: "model_not_found" } }, 404);
    }) as typeof fetch;

    await assert.rejects(
      () =>
        runProviderCompletion({
          dataDir: env.dataDir,
          provider: "openai",
          model: "gpt-6-luna",
          effort: "low",
          systemPrompt: "sys",
          userPrompt: "hi",
          toolsEnabled: false,
        }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderRunError);
        assert.match(err.message, /"gpt-6-luna" is not available/);
        assert.match(err.message, /Keys & Models/);
        assert.equal(err.status, 404);
        return true;
      }
    );
    assert.equal(discoveryCalls, 1);
    assert.deepEqual(completionModels, ["gpt-6-luna"], "must not silently restart on the flagship");

    // Turn 1 runs a tool, turn 2 says the model is gone: fail, do not restart elsewhere.
    discoveryCalls = 0;
    let calls = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/v1/models")) {
        discoveryCalls++;
        return json({ data: [{ id: "claude-opus-5" }] });
      }
      calls++;
      if (calls === 1) return json(toolCallTurn("anthropic"));
      return json({ type: "error", error: { type: "not_found_error", message: "model: claude-opus-5-5" } }, 404);
    }) as typeof fetch;
    await assert.rejects(
      () =>
        runProviderCompletion({
          dataDir: env.dataDir,
          provider: "anthropic",
          model: "claude-opus-5-5",
          effort: "low",
          systemPrompt: "sys",
          userPrompt: "read note.txt",
          toolsEnabled: true,
          workspacePath: env.ws,
          outputDir: env.out,
          maxToolTurns: 3,
        }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderRunError);
        assert.match(err.message, /Anthropic HTTP 404/);
        assert.equal(err.partialToolTrace.length, 1);
        return true;
      }
    );
    assert.equal(discoveryCalls, 0);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

/** Local 127.0.0.1 server; `handler` decides per request (attempt numbers start at 1). */
async function withLocalServer(
  handler: (attempt: number, req: http.IncomingMessage, res: http.ServerResponse) => void,
  fn: (url: string, attempts: () => number) => Promise<void>
): Promise<void> {
  let attempts = 0;
  const server = http.createServer((req, res) => {
    attempts++;
    handler(attempts, req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}/v1/test`, () => attempts);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("retry policy: backoff schedule, Retry-After honoured up to 60 s", () => {
  for (let i = 0; i < 50; i++) {
    const d0 = transientBackoffDelayMs(0);
    const d1 = transientBackoffDelayMs(1);
    const d2 = transientBackoffDelayMs(2);
    assert.ok(d0 >= 1_600 && d0 <= 2_400, `retry 1 ~2 s, got ${d0}`);
    assert.ok(d1 >= 6_400 && d1 <= 9_600, `retry 2 ~8 s, got ${d1}`);
    assert.ok(d2 >= 16_000 && d2 <= 24_000, `retry 3 ~20 s, got ${d2}`);
  }
  const ra = (v: string) => parseRetryAfterMs(new Response("", { status: 429, headers: { "retry-after": v } }));
  assert.equal(RETRY_AFTER_CAP_MS, 60_000);
  assert.equal(ra("60"), 60_000, "a 60 s Retry-After is honoured in full (was capped at 10 s)");
  assert.equal(ra("15"), 15_000);
  assert.equal(ra("600"), 60_000);
  assert.equal(ra("0"), 0);
});

test("retry policy (local server): a connection dropped after a long attempt is not retried", async () => {
  // The server reads the request, "generates" for a while, then drops the socket.
  await withLocalServer(
    (_attempt, req, _res) => {
      setTimeout(() => req.socket.destroy(), 150);
    },
    async (url, attempts) => {
      await assert.rejects(() =>
        fetchWithTransientRetry(url, () => ({ method: "POST", body: "{}" }), {
          provider: "anthropic",
          timeoutMs: 5_000,
          baseDelayMs: 1,
          networkRetryWindowMs: 100,
        })
      );
      assert.equal(attempts(), 1, "a drop after the request had been running must not be re-sent");
    }
  );

  // The same drop, but fast (the request never got going): retried up to maxRetries.
  await withLocalServer(
    (attempt, req, res) => {
      if (attempt < 3) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    },
    async (url, attempts) => {
      const res = await fetchWithTransientRetry(url, () => ({ method: "POST", body: "{}" }), {
        provider: "anthropic",
        timeoutMs: 5_000,
        baseDelayMs: 1,
        networkRetryWindowMs: 5_000,
      });
      assert.equal(res.status, 200);
      assert.equal(attempts(), 3);
    }
  );
});

test("retry policy (local server): 503/529 overload is retried three times before giving up", async () => {
  await withLocalServer(
    (attempt, _req, res) => {
      if (attempt <= 3) {
        res.writeHead(attempt === 2 ? 529 : 503, { "Content-Type": "application/json" });
        res.end('{"error":{"type":"overloaded_error"}}');
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    },
    async (url, attempts) => {
      const res = await fetchWithTransientRetry(url, () => ({ method: "POST", body: "{}" }), {
        provider: "anthropic",
        timeoutMs: 5_000,
        baseDelayMs: 1,
      });
      assert.equal(res.status, 200);
      assert.equal(attempts(), 4, "three retries (was two, giving up after ~1.6 s)");
    }
  );
});

test("retry policy (local server): the caller's abort ends a Retry-After wait and a backoff immediately", async () => {
  for (const headers of [{ "Retry-After": "60" }, {}] as Array<Record<string, string>>) {
    await withLocalServer(
      (_attempt, _req, res) => {
        res.writeHead(429, { "Content-Type": "application/json", ...headers });
        res.end('{"error":{"message":"rate limited"}}');
      },
      async (url, attempts) => {
        const controller = new AbortController();
        const started = Date.now();
        setTimeout(() => controller.abort(new DOMException("seat cancelled", "AbortError")), 100);
        await assert.rejects(
          () =>
            fetchWithTransientRetry(url, () => ({ method: "POST", body: "{}" }), {
              provider: "openai",
              timeoutMs: 5_000,
              signal: controller.signal,
            }),
          (err: unknown) => (err as { name?: string }).name === "AbortError"
        );
        assert.ok(Date.now() - started < 1_500, "must not sit out the wait after the abort");
        assert.equal(attempts(), 1);
      }
    );
  }
});

test("anthropic effort none: least thinking each model allows, and no temperature where it is rejected", async () => {
  // Thinking on: unchanged request shape.
  assert.deepEqual(resolveAnthropicReasoningParams("claude-opus-5-5", "high"), {
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
  });
  // Effort "none":
  assert.deepEqual(resolveAnthropicReasoningParams("claude-sonnet-5-5", "none"), { thinking: { type: "between_tools" } });
  assert.deepEqual(resolveAnthropicReasoningParams("claude-opus-5-5", "none"), { output_config: { effort: "low" } });
  assert.deepEqual(resolveAnthropicReasoningParams("claude-fable-5-2", "none"), { output_config: { effort: "low" } });
  assert.deepEqual(resolveAnthropicReasoningParams("claude-opus-5", "none"), { thinking: { type: "disabled" } });
  assert.deepEqual(resolveAnthropicReasoningParams("claude-sonnet-5", "none"), { thinking: { type: "disabled" } });
  assert.deepEqual(resolveAnthropicReasoningParams("claude-haiku-5-5", "none"), { thinking: { type: "disabled" } });
  assert.deepEqual(resolveAnthropicReasoningParams("claude-opus-4-8", "none"), {});
  assert.deepEqual(resolveAnthropicReasoningParams("claude-sonnet-4-6", "none"), {});
  assert.deepEqual(resolveAnthropicReasoningParams("claude-opus-6", "none"), { output_config: { effort: "low" } });

  for (const m of ["claude-sonnet-5-5", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-fable-5-2", "claude-haiku-5-5", "claude-sonnet-5", "some-unknown-model"]) {
    assert.equal(anthropicAcceptsTemperature(m), false, m);
  }
  for (const m of ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5", "claude-sonnet-4-5-20250929", "claude-3-7-sonnet-latest"]) {
    assert.equal(anthropicAcceptsTemperature(m), true, m);
  }

  const env = withEnv();
  const origFetch = globalThis.fetch;
  try {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return json(textTurn("anthropic", '{"reactions":[]}'));
    }) as typeof fetch;
    for (const model of ["claude-sonnet-5-5", "claude-sonnet-4-6"]) {
      await runProviderCompletion({
        dataDir: env.dataDir,
        provider: "anthropic",
        model,
        effort: "none",
        temperature: 0.2,
        systemPrompt: "sys",
        userPrompt: "react",
        maxTokens: 4096,
        jsonMode: true,
      });
    }
    assert.deepEqual(bodies[0].thinking, { type: "between_tools" }, "peer reactions on Sonnet 5.5 turn thinking off");
    assert.equal(bodies[0].output_config, undefined);
    assert.equal(bodies[0].temperature, undefined, "Sonnet 5.5 rejects temperature");
    assert.equal(bodies[1].thinking, undefined);
    assert.equal(bodies[1].temperature, 0.2, "older models still get the configured temperature");
  } finally {
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

test("xAI chat completions: xAI-only request shape; reasoning tokens added once", async () => {
  const env = withEnv();
  const origFetch = globalThis.fetch;
  try {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return json({
        choices: [{ finish_reason: "stop", message: { content: "ok" } }],
        usage: { prompt_tokens: 10, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 5 } },
      });
    }) as typeof fetch;
    const res = await runProviderCompletion({
      dataDir: env.dataDir,
      provider: "xai",
      model: "grok-4.7",
      effort: "medium",
      maxTokens: 1000,
      systemPrompt: "sys",
      userPrompt: "hi",
      toolsEnabled: false,
    });
    assert.equal(bodies[0].max_tokens, 1000);
    assert.equal(bodies[0].reasoning_effort, "medium");
    assert.equal(bodies[0].max_completion_tokens, undefined);
    assert.equal(res.usage.outputTokens, 25);
    assert.equal(res.turnMetrics[0].reasoningTokens, 5);

    await runProviderCompletion({
      dataDir: env.dataDir,
      provider: "xai",
      model: "grok-4.20-0309-non-reasoning",
      effort: "none",
      temperature: 0.3,
      systemPrompt: "sys",
      userPrompt: "hi",
      jsonMode: true,
    });
    assert.equal(bodies[1].reasoning_effort, undefined);
    assert.equal(bodies[1].temperature, 0.3);
  } finally {
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

test("OpenAI prompt_cache_key: a stable hashed per-seat key on every turn, OpenAI only", async () => {
  const key = "run-abc123:Candidate B";
  assert.equal(openAiPromptCacheKey(key), openAiPromptCacheKey(key));
  assert.notEqual(openAiPromptCacheKey(key), openAiPromptCacheKey("run-abc123:Candidate C"));
  assert.match(openAiPromptCacheKey(key), /^arena-[0-9a-f]{32}$/);

  const env = withEnv();
  const origFetch = globalThis.fetch;
  try {
    for (const provider of Object.keys(MODELS) as ApiProviderId[]) {
      const bodies: Array<Record<string, unknown>> = [];
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return json(bodies.length === 1 ? toolCallTurn(provider) : textTurn(provider, "Final."));
      }) as typeof fetch;
      await runProviderCompletion({
        dataDir: env.dataDir,
        provider,
        model: MODELS[provider],
        effort: "low",
        systemPrompt: "sys",
        userPrompt: "read note.txt",
        toolsEnabled: true,
        workspacePath: env.ws,
        outputDir: env.out,
        maxToolTurns: 2,
        promptCacheKey: key,
      });
      for (const body of bodies) {
        if (provider === "openai") {
          assert.equal(body.prompt_cache_key, openAiPromptCacheKey(key));
          assert.ok(!JSON.stringify(body).includes("run-abc123"), "raw run id never sent");
        } else {
          assert.equal(body.prompt_cache_key, undefined, `${provider} must not get prompt_cache_key`);
        }
      }
    }

    // Absent when the caller passes no key.
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return json(textTurn("openai", "ok"));
    }) as typeof fetch;
    await runProviderCompletion({
      dataDir: env.dataDir,
      provider: "openai",
      model: MODELS.openai,
      effort: "low",
      systemPrompt: "sys",
      userPrompt: "hi",
    });
    assert.equal(bodies[0].prompt_cache_key, undefined);
  } finally {
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});
