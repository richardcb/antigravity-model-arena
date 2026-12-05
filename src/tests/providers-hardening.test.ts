import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveApiKeys } from "../server/config.js";
import {
  PROVIDER_TOOL_OUTPUT_CAP,
  ProviderRunError,
  capProviderToolOutput,
  fetchWithTransientRetry,
  makeFetchSignal,
  parseProviderJson,
  pickBestFallbackModel,
  resetStreamingStateForTests,
  runProviderCompletion,
  toAnthropicTools,
} from "../server/providers.js";
import { CANDIDATE_TOOL_DEFINITIONS, selectCandidateToolDefinitions } from "../server/workspace-tools.js";
import { buildCandidatePrompts, createArenaRun, resolveEffectiveMaxToolTurns } from "../server/orchestration.js";
import { saveConfig } from "../server/config.js";
import { RunStore } from "../server/storage.js";
import type { ApiProviderId } from "../shared/types.js";

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function countCacheBreakpoints(obj: unknown): number {
  let count = 0;
  if (Array.isArray(obj)) {
    for (const item of obj) count += countCacheBreakpoints(item);
  } else if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      if (k === "cache_control" && v !== undefined) count++;
      else count += countCacheBreakpoints(v);
    }
  }
  return count;
}

test("#2 capProviderToolOutput preserves head, tail, and explicit omission marker across all 4 providers", async () => {
  assert.equal(PROVIDER_TOOL_OUTPUT_CAP, 16_000);

  const shortText = "short output";
  assert.equal(capProviderToolOutput(shortText), shortText);

  const longPayload = `HEAD_SENTINEL\n${"X".repeat(20_000)}\nTAIL_SENTINEL`;
  const capped = capProviderToolOutput(longPayload);
  assert.ok(capped.length <= PROVIDER_TOOL_OUTPUT_CAP, `expected <= ${PROVIDER_TOOL_OUTPUT_CAP}, got ${capped.length}`);
  assert.ok(capped.startsWith("HEAD_SENTINEL"), "should preserve head");
  assert.ok(capped.endsWith("TAIL_SENTINEL"), "should preserve tail");
  assert.match(capped, /\.\.\.\[omitted \d+ chars/);

  const dataDir = mkTmp("arena-cap-data-");
  const ws = mkTmp("arena-cap-ws-");
  const out = mkTmp("arena-cap-out-");
  const origFetch = globalThis.fetch;
  try {
    fs.writeFileSync(path.join(ws, "big.txt"), longPayload, "utf8");
    saveApiKeys(dataDir, {
      anthropic: "sk-ant-mock",
      openai: "sk-oai-mock",
      xai: "sk-xai-mock",
      gemini: "gem-mock",
    });

    const providers: Array<{ provider: ApiProviderId; model: string }> = [
      { provider: "anthropic", model: "claude-opus-5-5" },
      { provider: "openai", model: "gpt-6.2-sol" },
      { provider: "xai", model: "grok-4.7" },
      { provider: "gemini", model: "gemini-4-neon" },
    ];

    for (const { provider, model } of providers) {
      const bodies: Array<Record<string, unknown>> = [];
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        const turn = bodies.length;
        if (provider === "anthropic") {
          return new Response(
            JSON.stringify(
              turn === 1
                ? {
                    content: [{ type: "tool_use", id: "tu_big", name: "read_file", input: { path: "big.txt" } }],
                    usage: { input_tokens: 20, output_tokens: 10 },
                  }
                : {
                    content: [{ type: "text", text: "Done." }],
                    usage: { input_tokens: 20, output_tokens: 10 },
                  }
            ),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (provider === "openai") {
          return new Response(
            JSON.stringify(
              turn === 1
                ? {
                    id: "resp_1",
                    status: "completed",
                    output: [
                      {
                        type: "function_call",
                        call_id: "fc_big",
                        name: "read_file",
                        arguments: JSON.stringify({ path: "big.txt" }),
                      },
                    ],
                    usage: { input_tokens: 20, output_tokens: 10 },
                  }
                : {
                    id: "resp_2",
                    status: "completed",
                    output: [{ type: "message", content: [{ type: "output_text", text: "Done." }] }],
                    usage: { input_tokens: 20, output_tokens: 10 },
                  }
            ),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (provider === "xai") {
          return new Response(
            JSON.stringify(
              turn === 1
                ? {
                    choices: [
                      {
                        message: {
                          content: null,
                          tool_calls: [
                            {
                              id: "tc_big",
                              type: "function",
                              function: { name: "read_file", arguments: JSON.stringify({ path: "big.txt" }) },
                            },
                          ],
                        },
                      },
                    ],
                    usage: { prompt_tokens: 20, completion_tokens: 10 },
                  }
                : {
                    choices: [{ message: { content: "Done." } }],
                    usage: { prompt_tokens: 20, completion_tokens: 10 },
                  }
            ),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify(
            turn === 1
              ? {
                  candidates: [
                    { content: { parts: [{ functionCall: { name: "read_file", args: { path: "big.txt" } } }] } },
                  ],
                  usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10 },
                }
              : {
                  candidates: [{ content: { parts: [{ text: "Done." }] } }],
                  usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10 },
                }
          ),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof fetch;

      await runProviderCompletion({
        dataDir,
        provider,
        model,
        effort: "low",
        systemPrompt: "sys",
        userPrompt: "read big.txt",
        toolsEnabled: true,
        workspacePath: ws,
        outputDir: out,
        maxToolTurns: 3,
      });

      assert.equal(bodies.length, 2, `${provider} should run 2 turns`);
      let sentToolOutput = "";
      if (provider === "anthropic") {
        const msgs = bodies[1].messages as Array<{ role: string; content: Array<{ content?: string }> }>;
        sentToolOutput = String(msgs[msgs.length - 1].content[0].content ?? "");
      } else if (provider === "openai") {
        const inp = bodies[1].input as Array<{ output?: string }>;
        sentToolOutput = String(inp[0].output ?? "");
      } else if (provider === "xai") {
        const msgs = bodies[1].messages as Array<{ role: string; content?: string }>;
        const toolMsg = msgs.find((m) => m.role === "tool");
        sentToolOutput = String(toolMsg?.content ?? "");
      } else {
        const contents = bodies[1].contents as Array<{
          parts: Array<{ functionResponse?: { response?: { output?: string } } }>;
        }>;
        sentToolOutput = String(contents[contents.length - 1].parts[0].functionResponse?.response?.output ?? "");
      }

      assert.ok(sentToolOutput.length <= PROVIDER_TOOL_OUTPUT_CAP, `${provider}: output exceeded cap`);
      assert.ok(sentToolOutput.includes("HEAD_SENTINEL"), `${provider}: missing HEAD_SENTINEL`);
      assert.ok(sentToolOutput.includes("TAIL_SENTINEL"), `${provider}: missing TAIL_SENTINEL`);
      assert.match(sentToolOutput, /\.\.\.\[omitted \d+ chars/, `${provider}: missing omission marker`);
    }
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("#6 404 model fallback excludes failed req.model (even when top preference) and succeeds on a same-tier model", async () => {
  // Updated for the same-tier fallback rule: a missing Opus never becomes a Sonnet (or vice versa).
  assert.equal(
    pickBestFallbackModel("anthropic", ["claude-opus-5-5", "claude-sonnet-5-5"], "CLAUDE-OPUS-5-5"),
    null
  );
  assert.equal(
    pickBestFallbackModel("anthropic", ["claude-opus-5-5", "claude-sonnet-5-5"], "CLAUDE-SONNET-5"),
    "claude-sonnet-5-5"
  );
  assert.equal(pickBestFallbackModel("anthropic", ["claude-opus-5-5"], "claude-opus-5-5"), null);

  const dataDir = mkTmp("arena-fallback-");
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock" });
    const seenModels: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { model: string };
      seenModels.push(parsed.model);
      if (parsed.model === "claude-sonnet-5") {
        return new Response(
          JSON.stringify({ error: { type: "not_found_error", message: "model_not_found" } }),
          { status: 404, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "Recovered via fallback model." }],
          usage: { input_tokens: 10, output_tokens: 10 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const res = await runProviderCompletion({
      dataDir,
      provider: "anthropic",
      model: "claude-sonnet-5",
      effort: "low",
      systemPrompt: "sys",
      userPrompt: "hi",
      toolsEnabled: false,
    });

    assert.equal(res.modelUsed, "claude-sonnet-5-5");
    assert.equal(res.fallbackFrom, "claude-sonnet-5");
    assert.equal(res.text, "Recovered via fallback model.");
    assert.deepEqual(seenModels, ["claude-sonnet-5", "claude-sonnet-5-5"]);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#6 transient 429 with Retry-After: 0 and transient network errors retry and succeed; Gemini 400 thinking fallback works", async () => {
  const dataDir = mkTmp("arena-retry-");
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { openai: "sk-oai-mock", gemini: "gem-mock" });

    // 1. 429 with Retry-After: 0 -> immediate retry succeeds
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "Retry-After": "0" },
        });
      }
      return new Response(
        JSON.stringify({
          id: "resp_ok",
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: "Retry succeeded." }] }],
          usage: { input_tokens: 10, output_tokens: 10 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const res = await runProviderCompletion({
      dataDir,
      provider: "openai",
      model: "gpt-6.2-sol",
      effort: "low",
      systemPrompt: "sys",
      userPrompt: "hi",
      toolsEnabled: false,
    });
    assert.equal(calls, 2);
    assert.equal(res.text, "Retry succeeded.");

    // 2. Direct fetchWithTransientRetry test for transient network error + 503 with tiny backoff
    let netCalls = 0;
    globalThis.fetch = (async () => {
      netCalls++;
      if (netCalls === 1) throw new TypeError("fetch failed");
      if (netCalls === 2) return new Response("unavailable", { status: 503, headers: { "Retry-After": "0" } });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const retryRes = await fetchWithTransientRetry(
      "https://example.invalid/test",
      () => ({ method: "POST" }),
      { provider: "openai", timeoutMs: 5_000, maxRetries: 2, baseDelayMs: 1 }
    );
    assert.equal(netCalls, 3);
    assert.equal(retryRes.status, 200);

    // 3. Gemini 400 thinkingConfig fallback works seamlessly with fetchWithTransientRetry
    const gemBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      gemBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      if (gemBodies.length === 1) {
        return new Response("Invalid argument: thinkingConfig is not supported for this model", { status: 400 });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ finishReason: "STOP", content: { parts: [{ text: "No-thinking ok." }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const gemRes = await runProviderCompletion({
      dataDir,
      provider: "gemini",
      model: "gemini-2.5-pro",
      effort: "high",
      systemPrompt: "sys",
      userPrompt: "hi",
      toolsEnabled: false,
    });
    assert.equal(gemBodies.length, 2);
    assert.ok((gemBodies[0].generationConfig as Record<string, unknown>).thinkingConfig);
    assert.equal((gemBodies[1].generationConfig as Record<string, unknown>).thinkingConfig, undefined);
    assert.equal(gemRes.text, "No-thinking ok.");
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#6 parseProviderJson rejects malformed HTTP-200 HTML, non-object roots, and HTTP-200 error envelopes", async () => {
  await assert.rejects(
    () =>
      parseProviderJson(
        "openai",
        new Response("<html><body>502 Bad Gateway</body></html>", { status: 200 })
      ),
    /openai HTTP 200 returned malformed JSON: <html><body>502 Bad Gateway/
  );

  await assert.rejects(
    () => parseProviderJson("openai", new Response("[]", { status: 200 })),
    /unexpected JSON root/
  );

  await assert.rejects(
    () =>
      parseProviderJson(
        "anthropic",
        new Response(JSON.stringify({ error: { message: "quota exceeded" } }), { status: 200 })
      ),
    /anthropic HTTP 200 error: quota exceeded/
  );

  // End-to-end provider call rejects HTTP-200 HTML and HTTP-200 error envelope
  const dataDir = mkTmp("arena-json-");
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { xai: "sk-xai-mock" });

    globalThis.fetch = (async () => new Response("<html>proxy error</html>", { status: 200 })) as typeof fetch;
    await assert.rejects(
      () =>
        runProviderCompletion({
          dataDir,
          provider: "xai",
          model: "grok-4.7",
          effort: "low",
          systemPrompt: "sys",
          userPrompt: "hi",
          toolsEnabled: false,
        }),
      /xai HTTP 200 returned malformed JSON/
    );

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { message: "upstream overload" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    await assert.rejects(
      () =>
        runProviderCompletion({
          dataDir,
          provider: "xai",
          model: "grok-4.7",
          effort: "low",
          systemPrompt: "sys",
          userPrompt: "hi",
          toolsEnabled: false,
        }),
      /upstream overload/
    );
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#7 Turn-1 preamble is never returned when terminal turn has zero text; OpenAI failed/cancelled HTTP-200 throws", async () => {
  const dataDir = mkTmp("arena-preamble-data-");
  const ws = mkTmp("arena-preamble-ws-");
  const out = mkTmp("arena-preamble-out-");
  const origFetch = globalThis.fetch;
  try {
    fs.writeFileSync(path.join(ws, "note.txt"), "hello", "utf8");
    saveApiKeys(dataDir, {
      anthropic: "sk-ant-mock",
      openai: "sk-oai-mock",
      xai: "sk-xai-mock",
      gemini: "gem-mock",
    });

    const cases: Array<{ provider: ApiProviderId; model: string }> = [
      { provider: "anthropic", model: "claude-opus-5-5" },
      { provider: "openai", model: "gpt-6.2-sol" },
      { provider: "xai", model: "grok-4.7" },
      { provider: "gemini", model: "gemini-4-neon" },
    ];

    for (const { provider, model } of cases) {
      let turn = 0;
      globalThis.fetch = (async () => {
        turn++;
        if (provider === "anthropic") {
          return new Response(
            JSON.stringify(
              turn === 1
                ? {
                    content: [
                      { type: "text", text: "TURN1_PREAMBLE_MUST_NOT_LEAK" },
                      { type: "tool_use", id: "tu_1", name: "inspect_workspace", input: {} },
                    ],
                    usage: { input_tokens: 10, output_tokens: 10 },
                  }
                : {
                    content: [],
                    stop_reason: "end_turn",
                    usage: { input_tokens: 10, output_tokens: 0 },
                  }
            ),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (provider === "openai") {
          return new Response(
            JSON.stringify(
              turn === 1
                ? {
                    id: "resp_1",
                    status: "completed",
                    output: [
                      { type: "message", content: [{ type: "output_text", text: "TURN1_PREAMBLE_MUST_NOT_LEAK" }] },
                      { type: "function_call", call_id: "fc_1", name: "inspect_workspace", arguments: "{}" },
                    ],
                    usage: { input_tokens: 10, output_tokens: 10 },
                  }
                : {
                    id: "resp_2",
                    status: "completed",
                    output: [],
                    usage: { input_tokens: 10, output_tokens: 0 },
                  }
            ),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (provider === "xai") {
          return new Response(
            JSON.stringify(
              turn === 1
                ? {
                    choices: [
                      {
                        message: {
                          content: "TURN1_PREAMBLE_MUST_NOT_LEAK",
                          tool_calls: [
                            { id: "tc_1", type: "function", function: { name: "inspect_workspace", arguments: "{}" } },
                          ],
                        },
                      },
                    ],
                    usage: { prompt_tokens: 10, completion_tokens: 10 },
                  }
                : {
                    choices: [{ finish_reason: "stop", message: { content: null } }],
                    usage: { prompt_tokens: 10, completion_tokens: 0 },
                  }
            ),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify(
            turn === 1
              ? {
                  candidates: [
                    {
                      content: {
                        parts: [
                          { text: "TURN1_PREAMBLE_MUST_NOT_LEAK" },
                          { functionCall: { name: "inspect_workspace", args: {} } },
                        ],
                      },
                    },
                  ],
                  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10 },
                }
              : {
                  candidates: [{ finishReason: "STOP", content: { parts: [] } }],
                  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 0 },
                }
          ),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof fetch;

      const res = await runProviderCompletion({
        dataDir,
        provider,
        model,
        effort: "low",
        systemPrompt: "sys",
        userPrompt: "analyze",
        toolsEnabled: true,
        workspacePath: ws,
        outputDir: out,
        maxToolTurns: 3,
      });

      assert.equal(turn, 2, `${provider} should run 2 turns`);
      assert.equal(res.text, "", `${provider} leaked Turn-1 preamble on textless terminal turn`);
    }

    // OpenAI HTTP-200 status: "failed" and "cancelled" must throw
    for (const badStatus of ["failed", "cancelled"] as const) {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            id: "resp_bad",
            status: badStatus,
            error: null,
            incomplete_details: { reason: "backend_abort" },
            output: [],
            usage: { input_tokens: 10, output_tokens: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )) as typeof fetch;

      await assert.rejects(
        () =>
          runProviderCompletion({
            dataDir,
            provider: "openai",
            model: "gpt-6.2-sol",
            effort: "low",
            systemPrompt: "sys",
            userPrompt: "hi",
            toolsEnabled: false,
          }),
        new RegExp(`openai response ${badStatus}: backend_abort`)
      );
    }
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("#11b toolsEnabled: true without outputDir throws instead of defaulting to process.cwd()", async () => {
  const dataDir = mkTmp("arena-outdir-");
  const origFetch = globalThis.fetch;
  let fetchCalled = false;
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock" });
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    await assert.rejects(
      () =>
        runProviderCompletion({
          dataDir,
          provider: "anthropic",
          model: "claude-opus-5-5",
          systemPrompt: "sys",
          userPrompt: "hi",
          toolsEnabled: true,
        }),
      /outputDir is required when toolsEnabled is true/
    );

    await assert.rejects(
      () =>
        runProviderCompletion({
          dataDir,
          provider: "anthropic",
          model: "claude-opus-5-5",
          systemPrompt: "sys",
          userPrompt: "hi",
          toolsEnabled: true,
          outputDir: "   ",
        }),
      /outputDir is required when toolsEnabled is true/
    );

    assert.equal(fetchCalled, false, "should fail before making any provider fetch");
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#12 aborting req.signal cancels an in-flight provider request cleanly without retrying", async () => {
  const dataDir = mkTmp("arena-abort-");
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock" });
    const controller = new AbortController();
    let fetchCalls = 0;

    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      fetchCalls++;
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(sig.reason ?? new DOMException("Aborted", "AbortError"));
          return;
        }
        sig?.addEventListener(
          "abort",
          () => reject(sig.reason ?? new DOMException("Aborted", "AbortError")),
          { once: true }
        );
      });
    }) as typeof fetch;

    // Verify makeFetchSignal propagates abort
    const combined = makeFetchSignal(60_000, controller.signal);
    assert.equal(combined.aborted, false);

    const pending = runProviderCompletion({
      dataDir,
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "low",
      systemPrompt: "sys",
      userPrompt: "hi",
      toolsEnabled: false,
      signal: controller.signal,
    });

    setTimeout(() => controller.abort(new DOMException("deadline exceeded", "AbortError")), 15);

    await assert.rejects(() => pending, (err: unknown) => {
      assert.ok(err instanceof Error || (typeof err === "object" && err !== null));
      assert.equal((err as { name?: string }).name, "AbortError");
      return true;
    });
    assert.equal(combined.aborted, true);
    assert.equal(fetchCalls, 1, "aborted request must not retry");
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#13 xAI cost_in_usd_ticks preserves full precision without rounding small turns to 0", async () => {
  const dataDir = mkTmp("arena-xai-ticks-");
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { xai: "sk-xai-mock" });
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: "Tiny turn." } }],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            cost_in_usd_ticks: 250_000, // 250_000 / 1e10 = 0.000025 (previously rounded to 0!)
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as typeof fetch;

    const res = await runProviderCompletion({
      dataDir,
      provider: "xai",
      model: "grok-4.7",
      effort: "low",
      systemPrompt: "sys",
      userPrompt: "hi",
      toolsEnabled: false,
    });

    assert.ok(Math.abs(res.usage.estimatedCostUsd - 0.000025) < 1e-12, `got ${res.usage.estimatedCostUsd}`);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#16 Anthropic toolsDisabled final turn has 0 cache_control markers on system, tools, and messages", async () => {
  const uncached = toAnthropicTools(CANDIDATE_TOOL_DEFINITIONS, false);
  assert.equal(countCacheBreakpoints(uncached), 0);

  const dataDir = mkTmp("arena-ant-t16-data-");
  const ws = mkTmp("arena-ant-t16-ws-");
  const out = mkTmp("arena-ant-t16-out-");
  const origFetch = globalThis.fetch;
  try {
    fs.writeFileSync(path.join(ws, "note.txt"), "hello", "utf8");
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock" });

    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({
            content: [{ type: "tool_use", id: "tu_1", name: "inspect_workspace", input: {} }],
            usage: { input_tokens: 50, output_tokens: 15 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "Final answer." }],
          usage: { input_tokens: 80, output_tokens: 20 },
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
      userPrompt: "analyze",
      toolsEnabled: true,
      workspacePath: ws,
      outputDir: out,
      maxToolTurns: 2,
    });

    assert.equal(res.text, "Final answer.");
    assert.equal(bodies.length, 2);

    // Turn 1 (tools enabled): preserves system + tools cache breakpoints
    assert.equal(countCacheBreakpoints(bodies[0].system), 1);
    assert.equal(countCacheBreakpoints(bodies[0].tools), 1);

    // Turn 2 (toolsDisabled): 0 cache_control markers across system, tools, and messages
    assert.deepEqual(bodies[1].tool_choice, { type: "none" });
    assert.equal(countCacheBreakpoints(bodies[1].system), 0);
    assert.equal(countCacheBreakpoints(bodies[1].tools), 0);
    assert.equal(countCacheBreakpoints(bodies[1].messages), 0);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("#16 fetchWithTransientRetry does not retry undici HeadersTimeoutError/BodyTimeoutError wrapped in TypeError", async () => {
  const origFetch = globalThis.fetch;
  try {
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts++;
      const cause = Object.assign(new Error("Headers Timeout Error"), {
        name: "HeadersTimeoutError",
        code: "UND_ERR_HEADERS_TIMEOUT",
      });
      throw Object.assign(new TypeError("fetch failed"), { cause });
    }) as typeof fetch;

    await assert.rejects(
      () =>
        fetchWithTransientRetry("https://api.x.ai/v1/chat/completions", () => ({ method: "POST" }), {
          provider: "xai",
          timeoutMs: 1000,
          maxRetries: 2,
          baseDelayMs: 5,
        }),
      /fetch failed/
    );
    assert.equal(attempts, 1, "should fail fast without retrying headers timeout");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("#17 runAnthropic bumps max_tokens to 32768 on high-effort grounded synthesis while preserving smaller caps", async () => {
  // Updated for streaming: the 32,768 bump applies to the streamed request; on the
  // non-streaming path (kill switch / fallback) it is capped at 20,000 so the
  // single request can finish inside its 240 s timeout.
  const dataDir = mkTmp("arena-ant-maxtok-");
  const origFetch = globalThis.fetch;
  const origKill = process.env.ARENA_DISABLE_STREAMING;
  try {
    resetStreamingStateForTests();
    delete process.env.ARENA_DISABLE_STREAMING;
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock" });
    const seenMaxTokens: number[] = [];
    const seenStream: boolean[] = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { max_tokens: number; stream?: boolean };
      seenMaxTokens.push(body.max_tokens);
      seenStream.push(body.stream === true);
      if (body.stream) {
        const sse = [
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } })}\n\n`,
          `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
        ].join("");
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 10, output_tokens: 5 },
          stop_reason: "end_turn",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    await runProviderCompletion({
      dataDir,
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "high",
      maxTokens: 24576,
      systemPrompt: "sys",
      userPrompt: "grounded review",
      toolsEnabled: false,
    });
    await runProviderCompletion({
      dataDir,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      effort: "high",
      maxTokens: 4096,
      systemPrompt: "sys",
      userPrompt: "small reaction cap",
      toolsEnabled: false,
    });

    process.env.ARENA_DISABLE_STREAMING = "1";
    await runProviderCompletion({
      dataDir,
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "high",
      maxTokens: 24576,
      systemPrompt: "sys",
      userPrompt: "grounded review, streaming off",
      toolsEnabled: false,
    });

    assert.deepEqual(seenMaxTokens, [32768, 4096, 20000]);
    assert.deepEqual(seenStream, [true, true, false]);
  } finally {
    if (origKill === undefined) delete process.env.ARENA_DISABLE_STREAMING;
    else process.env.ARENA_DISABLE_STREAMING = origKill;
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("selectCandidateToolDefinitions covers all 4 (hasWorkspace, webSearch) combinations", () => {
  const names = (defs: Array<{ name: string }>) => defs.map((d) => d.name);

  assert.deepEqual(
    names(selectCandidateToolDefinitions({ hasWorkspace: true, webSearch: false })),
    names(CANDIDATE_TOOL_DEFINITIONS)
  );
  assert.deepEqual(
    names(selectCandidateToolDefinitions({ hasWorkspace: false, webSearch: false })),
    names(CANDIDATE_TOOL_DEFINITIONS)
  );
  assert.deepEqual(names(selectCandidateToolDefinitions({ hasWorkspace: false, webSearch: true })), [
    "web_search",
    "web_get_contents",
    "write_artifact",
  ]);
  assert.deepEqual(names(selectCandidateToolDefinitions({ hasWorkspace: true, webSearch: true })), [
    "inspect_workspace",
    "list_files",
    "read_file",
    "search_files",
    "run_python",
    "web_search",
    "web_get_contents",
    "write_artifact",
  ]);
});

test("immutable totalUsage prevents double-counting Exa spend, preserves Exa spend on ProviderRunError, and exits multi-tool loop on AbortSignal", async () => {
  const dataDir = mkTmp("arena-exa-prov-");
  const outDir = mkTmp("arena-exa-prov-out-");
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock-123456", exa: "exa-mock-key-1234567890" });
    saveConfig(dataDir, { exaEnabled: true });

    // 1. Happy path: Exa spend counted once (never double-counted via aliasing) and recorded on toolTrace
    let anthropicCalls = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const href = String(url);
      if (href.includes("api.exa.ai")) {
        return new Response(
          JSON.stringify({
            results: [{ title: "Doc", url: "https://example.com/a", publishedDate: "2026-10-10", highlights: ["fact"] }],
            costDollars: { total: 0.0125 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      anthropicCalls++;
      return new Response(
        JSON.stringify(
          anthropicCalls === 1
            ? {
                content: [{ type: "tool_use", id: "tu_1", name: "web_search", input: { queries: ["q1"] } }],
                stop_reason: "tool_use",
                usage: { input_tokens: 0, output_tokens: 0 },
              }
            : {
                content: [{ type: "text", text: "Answer with https://example.com/a" }],
                stop_reason: "end_turn",
                usage: { input_tokens: 0, output_tokens: 0 },
              }
        ),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const okRes = await runProviderCompletion({
      dataDir,
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "low",
      systemPrompt: "sys",
      userPrompt: "research",
      toolsEnabled: true,
      webSearch: true,
      workspacePath: null,
      outputDir: outDir,
      maxToolTurns: 5,
    });
    assert.ok(Math.abs(okRes.usage.estimatedCostUsd - 0.0125) < 1e-12, `expected 0.0125, got ${okRes.usage.estimatedCostUsd}`);
    assert.equal(okRes.toolTrace[0].costUsd, 0.0125);
    assert.equal(okRes.retrievedUrls?.length, 1);
    assert.equal(okRes.webSearchSummary?.succeeded, 1);

    // 2. Abort mid multi-tool turn: 2nd tool call never executes, and ProviderRunError preserves 1st tool's Exa spend
    const controller = new AbortController();
    let exaExecutions = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const href = String(url);
      if (href.includes("api.exa.ai")) {
        exaExecutions++;
        // Abort right as the first Exa tool call finishes
        controller.abort(new Error("user stopped"));
        return new Response(
          JSON.stringify({
            results: [{ title: "Doc", url: "https://example.com/b", highlights: ["fact"] }],
            costDollars: { total: 0.005 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          content: [
            { type: "tool_use", id: "tu_a", name: "web_search", input: { queries: ["q1"] } },
            { type: "tool_use", id: "tu_b", name: "web_search", input: { queries: ["q2"] } },
          ],
          stop_reason: "tool_use",
          usage: { input_tokens: 0, output_tokens: 0 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    let caught: unknown;
    try {
      await runProviderCompletion({
        dataDir,
        provider: "anthropic",
        model: "claude-opus-5-5",
        effort: "low",
        systemPrompt: "sys",
        userPrompt: "research",
        toolsEnabled: true,
        webSearch: true,
        workspacePath: null,
        outputDir: outDir,
        maxToolTurns: 5,
        signal: controller.signal,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof ProviderRunError, "expected ProviderRunError on mid-turn abort");
    assert.equal(exaExecutions, 1, "second queued tool call must not run after abort");
    assert.ok(
      Math.abs((caught as ProviderRunError).partialUsage.estimatedCostUsd - 0.005) < 1e-12,
      "partialUsage must carry Exa spend from the completed tool call"
    );

    // 3. effectiveMaxToolTurns matches between buildCandidatePrompts and runProviderCompletion
    const store = new RunStore(dataDir);
    const { run } = await createArenaRun({
      dataDir,
      store,
      title: "Turns Sync",
      task: "Research market trends.",
      rubric: [{ name: "A", description: "a" }, { name: "B", description: "b" }],
      webSearch: true,
      providers: ["anthropic"],
      includeNativeGemini: false,
    });
    const effTurns = resolveEffectiveMaxToolTurns(run, 4);
    assert.equal(effTurns, 5);
    const prompts = buildCandidatePrompts({
      run,
      round: run.rounds[0],
      packedGrounding: "",
      maxToolTurns: effTurns,
    });
    assert.match(prompts.systemPrompt, /4 tool turns before final synthesis/);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
