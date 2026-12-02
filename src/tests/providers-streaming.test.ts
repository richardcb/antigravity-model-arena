import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { effectiveInputTokens, estimateCostUsd, saveApiKeys } from "../server/config.js";
import {
  NON_STREAMING_MAX_TOKENS_CAP,
  PARTIAL_STOP_REASON,
  isStreamingEnabled,
  resetStreamingStateForTests,
  runProviderCompletion,
} from "../server/providers.js";
import { createArenaRun, executeApiCandidates, getSeatProgress } from "../server/orchestration.js";
import { RunStore } from "../server/storage.js";
import type { ApiProviderId } from "../shared/types.js";

// All responses below are mocked SSE / JSON bodies: no live vendor calls.

const MODELS: Record<ApiProviderId, string> = {
  anthropic: "claude-opus-5-5",
  openai: "gpt-6.2-sol",
  xai: "grok-4.7",
  gemini: "gemini-4-neon",
};
const PROVIDERS = Object.keys(MODELS) as ApiProviderId[];

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setup(): { dataDir: string; ws: string; out: string; cleanup: () => void } {
  delete process.env.ARENA_DISABLE_STREAMING;
  resetStreamingStateForTests();
  const dataDir = mkTmp("arena-stream-data-");
  const ws = mkTmp("arena-stream-ws-");
  const out = mkTmp("arena-stream-out-");
  fs.writeFileSync(path.join(ws, "note.txt"), "hello", "utf8");
  saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock", xai: "sk-xai-mock", gemini: "gem-mock" });
  return {
    dataDir,
    ws,
    out,
    cleanup: () => {
      for (const d of [dataDir, ws, out]) fs.rmSync(d, { recursive: true, force: true });
      resetStreamingStateForTests();
    },
  };
}

const ev = (data: unknown, event?: string) =>
  `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;

/** The SSE events of a complete "Hello world." answer, per provider. */
function completeStream(provider: ApiProviderId): string[] {
  if (provider === "anthropic") {
    return [
      ev({ type: "message_start", message: { id: "msg_1", usage: { input_tokens: 1000, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500, output_tokens: 1 } } }, "message_start"),
      ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "content_block_start"),
      ev({ type: "ping" }, "ping"),
      ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } }, "content_block_delta"),
      ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world." } }, "content_block_delta"),
      ev({ type: "content_block_stop", index: 0 }, "content_block_stop"),
      ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 300 } }, "message_delta"),
      ev({ type: "message_stop" }, "message_stop"),
    ];
  }
  if (provider === "openai") {
    return [
      ev({ type: "response.created", response: { id: "resp_1", status: "in_progress" } }, "response.created"),
      ev({ type: "response.output_text.delta", delta: "Hello " }, "response.output_text.delta"),
      ev({ type: "response.output_text.delta", delta: "world." }, "response.output_text.delta"),
      ev(
        {
          type: "response.completed",
          response: {
            id: "resp_1",
            status: "completed",
            output: [{ type: "message", content: [{ type: "output_text", text: "Hello world." }] }],
            usage: {
              input_tokens: 1000,
              output_tokens: 300,
              input_tokens_details: { cached_tokens: 400 },
              output_tokens_details: { reasoning_tokens: 120 },
            },
          },
        },
        "response.completed"
      ),
    ];
  }
  if (provider === "xai") {
    return [
      ev({ choices: [{ index: 0, delta: { role: "assistant", content: "" } }] }),
      ev({ choices: [{ index: 0, delta: { reasoning_content: "thinking..." } }] }),
      ev({ choices: [{ index: 0, delta: { content: "Hello " } }] }),
      ev({ choices: [{ index: 0, delta: { content: "world." }, finish_reason: "stop" }] }),
      ev({
        choices: [],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 300,
          prompt_tokens_details: { cached_tokens: 200 },
          completion_tokens_details: { reasoning_tokens: 50 },
          cost_in_usd_ticks: 12_345_678,
        },
      }),
      ev("[DONE]"),
    ];
  }
  // Gemini, with CRLF line endings
  return [
    `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Hello " }] } }], usageMetadata: { promptTokenCount: 1000 } })}\r\n\r\n`,
    `data: ${JSON.stringify({
      candidates: [{ content: { role: "model", parts: [{ text: "world." }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 300, candidatesTokenCount: 200, thoughtsTokenCount: 100 },
    })}\r\n\r\n`,
  ];
}

/** Events that carry the first words of an answer and nothing else. */
function openingEvents(provider: ApiProviderId): string[] {
  const all = completeStream(provider);
  if (provider === "anthropic") return all.slice(0, 4); // start, block start, ping, "Hello "
  if (provider === "openai") return all.slice(0, 2);
  if (provider === "xai") return all.slice(0, 3);
  return all.slice(0, 1);
}

/** Non-streaming JSON for the same answer (used by fallbacks). */
function jsonAnswer(provider: ApiProviderId, text = "Hello world."): unknown {
  if (provider === "anthropic") return { content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 } };
  if (provider === "openai") {
    return { id: "r", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 10, output_tokens: 10 } };
  }
  if (provider === "xai") return { choices: [{ finish_reason: "stop", message: { content: text } }], usage: { prompt_tokens: 10, completion_tokens: 10 } };
  return { candidates: [{ finishReason: "STOP", content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10 } };
}

/** An SSE body split into awkward 7-byte chunks; `stall` keeps it open after the last chunk. */
function sseResponse(parts: string[], opts: { stall?: boolean; contentType?: string } = {}): Response {
  const bytes = new TextEncoder().encode(parts.join(""));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
      if (!opts.stall) controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": opts.contentType ?? "text/event-stream" } });
}

function isStreamRequest(url: string, body: Record<string, unknown>): boolean {
  return body.stream === true || url.includes(":streamGenerateContent");
}

interface Seen {
  url: string;
  body: Record<string, unknown>;
}

function baseReq(env: { dataDir: string }, provider: ApiProviderId) {
  return {
    dataDir: env.dataDir,
    provider,
    model: MODELS[provider],
    effort: "high" as const,
    maxTokens: 24576,
    systemPrompt: "sys",
    userPrompt: "Write the memo.",
    toolsEnabled: false,
  };
}

test("streaming: grounded turns stream for every provider with correct text, usage and cost", async () => {
  const env = setup();
  const origFetch = globalThis.fetch;
  try {
    for (const provider of PROVIDERS) {
      const seen: Seen[] = [];
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seen.push({ url: String(url), body });
        return sseResponse(completeStream(provider));
      }) as typeof fetch;

      const progress: number[] = [];
      const res = await runProviderCompletion({ ...baseReq(env, provider), onTextProgress: (n) => progress.push(n) });

      assert.equal(seen.length, 1, `${provider}: one streamed request`);
      assert.ok(isStreamRequest(seen[0].url, seen[0].body), `${provider}: request asked for a stream`);
      if (provider === "xai") assert.deepEqual(seen[0].body.stream_options, { include_usage: true });
      if (provider === "gemini") assert.match(seen[0].url, /:streamGenerateContent\?alt=sse$/);
      if (provider === "anthropic") assert.equal(seen[0].body.max_tokens, 32768, "the 32,768 bump stays on streamed turns");

      assert.equal(res.text, "Hello world.", provider);
      assert.equal(res.finishReason, "stop", provider);
      assert.equal(res.partial, undefined, provider);
      assert.equal(res.turnMetrics[0].streamed, true, provider);
      assert.ok(progress.length >= 1 && progress[progress.length - 1] === "Hello world.".length, `${provider}: progress ${progress}`);

      const model = MODELS[provider];
      if (provider === "anthropic") {
        assert.equal(res.stopReason, "end_turn");
        assert.equal(res.usage.inputTokens, 3500);
        assert.equal(res.usage.outputTokens, 300);
        assert.equal(res.turnMetrics[0].cacheReadTokens, 2000);
        assert.equal(res.turnMetrics[0].cacheCreateTokens, 500);
        assert.equal(res.usage.estimatedCostUsd, estimateCostUsd(model, effectiveInputTokens(model, "anthropic", 1000, 2000, 500), 300));
      } else if (provider === "openai") {
        assert.equal(res.stopReason, "completed");
        assert.equal(res.usage.inputTokens, 1000);
        assert.equal(res.usage.outputTokens, 300);
        assert.equal(res.turnMetrics[0].reasoningTokens, 120);
        assert.equal(res.turnMetrics[0].cacheReadTokens, 400);
        assert.equal(res.usage.estimatedCostUsd, estimateCostUsd(model, effectiveInputTokens(model, "openai", 600, 400), 300));
      } else if (provider === "xai") {
        assert.equal(res.stopReason, "stop");
        assert.equal(res.usage.inputTokens, 1000);
        assert.equal(res.usage.outputTokens, 350, "completion + reasoning tokens, as on the non-streaming path");
        assert.equal(res.turnMetrics[0].cacheReadTokens, 200);
        assert.ok(Math.abs(res.usage.estimatedCostUsd - 12_345_678 / 1e10) < 1e-12);
      } else {
        assert.equal(res.stopReason, "STOP");
        assert.equal(res.usage.inputTokens, 1000);
        assert.equal(res.usage.outputTokens, 300);
        assert.equal(res.turnMetrics[0].reasoningTokens, 100);
        assert.equal(res.turnMetrics[0].cacheReadTokens, 300);
        assert.equal(res.usage.estimatedCostUsd, estimateCostUsd(model, effectiveInputTokens(model, "gemini", 700, 300), 300));
      }
      assert.ok(isStreamingEnabled(provider), `${provider}: streaming stays on after a good stream`);
    }
  } finally {
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

test("streaming: only the final tools-disabled turn streams; tool turns and JSON-mode calls do not", async () => {
  const env = setup();
  const origFetch = globalThis.fetch;
  try {
    for (const provider of PROVIDERS) {
      const seen: Seen[] = [];
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seen.push({ url: String(url), body });
        if (isStreamRequest(String(url), body)) return sseResponse(completeStream(provider));
        // Tool turn: ask to read a file.
        const toolTurn =
          provider === "anthropic"
            ? { content: [{ type: "tool_use", id: "tu", name: "read_file", input: { path: "note.txt" } }], stop_reason: "tool_use", usage: { input_tokens: 5, output_tokens: 5 } }
            : provider === "openai"
            ? { id: "r1", status: "completed", output: [{ type: "function_call", call_id: "c", name: "read_file", arguments: '{"path":"note.txt"}' }], usage: { input_tokens: 5, output_tokens: 5 } }
            : provider === "xai"
            ? { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "t", type: "function", function: { name: "read_file", arguments: '{"path":"note.txt"}' } }] } }], usage: { prompt_tokens: 5, completion_tokens: 5 } }
            : { candidates: [{ finishReason: "STOP", content: { parts: [{ functionCall: { name: "read_file", args: { path: "note.txt" } } }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5 } };
        return new Response(JSON.stringify(toolTurn), { status: 200, headers: { "Content-Type": "application/json" } });
      }) as typeof fetch;

      const res = await runProviderCompletion({
        ...baseReq(env, provider),
        toolsEnabled: true,
        workspacePath: env.ws,
        outputDir: env.out,
        maxToolTurns: 2,
      });
      assert.equal(seen.length, 2, provider);
      assert.equal(isStreamRequest(seen[0].url, seen[0].body), false, `${provider}: tool turn must not stream`);
      assert.equal(isStreamRequest(seen[1].url, seen[1].body), true, `${provider}: final synthesis turn streams`);
      assert.equal(res.text, "Hello world.");
      assert.equal(res.turnMetrics[1].streamed, true);
      assert.equal(res.turnMetrics[0].streamed, undefined);

      // JSON mode (peer reactions / judge) never streams.
      seen.length = 0;
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        seen.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return new Response(JSON.stringify(jsonAnswer(provider, '{"ok":true}')), { status: 200, headers: { "Content-Type": "application/json" } });
      }) as typeof fetch;
      await runProviderCompletion({ ...baseReq(env, provider), jsonMode: true });
      assert.equal(isStreamRequest(seen[0].url, seen[0].body), false, `${provider}: JSON mode must not stream`);
    }
  } finally {
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

test("streaming: a stream that goes quiet hits the idle timeout (no fallback, no retry)", async () => {
  const env = setup();
  const origFetch = globalThis.fetch;
  try {
    for (const provider of PROVIDERS) {
      let calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        return sseResponse(openingEvents(provider), { stall: true });
      }) as typeof fetch;
      const started = Date.now();
      await assert.rejects(
        () => runProviderCompletion({ ...baseReq(env, provider), streamIdleTimeoutMs: 150 }),
        (err: unknown) => {
          const e = err as { name?: string; message?: string; partialUsage?: unknown };
          assert.equal(e.name, "TimeoutError", provider);
          assert.match(e.message ?? "", /stream stalled: no data for/);
          assert.ok(e.partialUsage, `${provider}: still a ProviderRunError`);
          return true;
        }
      );
      assert.ok(Date.now() - started < 3_000, `${provider}: idle timeout, not a total timeout`);
      assert.equal(calls, 1, `${provider}: an idle timeout is not a protocol failure`);
      assert.ok(isStreamingEnabled(provider), `${provider}: streaming stays on after a timeout`);
    }

    // A stream that keeps sending (slower than the idle limit, longer in total) is fine.
    globalThis.fetch = (async () => {
      const events = completeStream("anthropic");
      let i = 0;
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (i >= events.length) {
            controller.close();
            return;
          }
          await new Promise((r) => setTimeout(r, 60));
          controller.enqueue(enc.encode(events[i++]));
        },
      });
      return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;
    const slow = await runProviderCompletion({ ...baseReq(env, "anthropic"), streamIdleTimeoutMs: 200 });
    assert.equal(slow.text, "Hello world.");
  } finally {
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

test("streaming: the caller's abort mid-stream returns the text so far as a partial answer", async () => {
  const env = setup();
  const origFetch = globalThis.fetch;
  try {
    for (const provider of PROVIDERS) {
      let calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        return sseResponse(openingEvents(provider), { stall: true });
      }) as typeof fetch;
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("seat deadline", "TimeoutError")), 80);
      const res = await runProviderCompletion({ ...baseReq(env, provider), signal: controller.signal });

      assert.equal(calls, 1);
      assert.equal(res.text, "Hello ", provider);
      assert.equal(res.partial, true, provider);
      assert.equal(res.finishReason, "length", provider);
      assert.equal(res.stopReason, PARTIAL_STOP_REASON, provider);
      assert.equal(res.turnMetrics[0].partial, true);
      assert.ok(res.usage.outputTokens > 0, `${provider}: output tokens estimated for the partial answer`);
      assert.ok(res.usage.inputTokens > 0, `${provider}: input tokens known or estimated`);
      assert.ok(res.usage.estimatedCostUsd > 0, provider);
    }

    // Abort before any text: nothing to keep, so it is an error.
    globalThis.fetch = (async () => sseResponse([], { stall: true })) as typeof fetch;
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("cancelled", "AbortError")), 50);
    await assert.rejects(
      () => runProviderCompletion({ ...baseReq(env, "anthropic"), signal: controller.signal }),
      (err: unknown) => (err as { name?: string }).name === "AbortError"
    );
  } finally {
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

test("streaming: protocol failures fall back once to the non-streaming request, then streaming stays off", async () => {
  const env = setup();
  const origFetch = globalThis.fetch;
  const origError = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const failures: Array<{ name: string; respond: (provider: ApiProviderId) => Response }> = [
      { name: "unparseable event", respond: () => sseResponse(["data: {not json\n\n"]) },
      {
        name: "no terminal event",
        respond: (provider) => sseResponse(openingEvents(provider)),
      },
      {
        name: "no text and no usage",
        respond: (provider) =>
          sseResponse(
            provider === "anthropic"
              ? [ev({ type: "message_stop" }, "message_stop")]
              : provider === "openai"
              ? [ev({ type: "response.completed", response: { id: "r", status: "completed", output: [] } })]
              : provider === "xai"
              ? [ev("[DONE]")]
              : [ev({ candidates: [{ finishReason: "STOP", content: { parts: [] } }] })]
          ),
      },
      {
        name: "non-SSE content type",
        respond: () => new Response("<html>gateway</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
      },
    ];

    for (const failure of failures) {
      for (const provider of PROVIDERS) {
        resetStreamingStateForTests();
        logged.length = 0;
        const seen: Seen[] = [];
        globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          seen.push({ url: String(url), body });
          if (isStreamRequest(String(url), body)) return failure.respond(provider);
          return new Response(JSON.stringify(jsonAnswer(provider, "From the fallback.")), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }) as typeof fetch;

        const res = await runProviderCompletion(baseReq(env, provider));
        const tag = `${provider} / ${failure.name}`;
        assert.equal(res.text, "From the fallback.", tag);
        assert.equal(seen.length, 2, `${tag}: one stream attempt, one fallback`);
        assert.equal(isStreamRequest(seen[1].url, seen[1].body), false, tag);
        assert.equal(isStreamingEnabled(provider), false, `${tag}: streaming off for the rest of the process`);
        assert.ok(logged.some((l) => l.includes(`${provider}: streaming turned off`)), `${tag}: logged to stderr`);
        const cap = NON_STREAMING_MAX_TOKENS_CAP[provider];
        if (provider === "anthropic") assert.equal(seen[1].body.max_tokens, cap, `${tag}: fallback max_tokens capped`);
        if (provider === "xai") assert.equal(seen[1].body.max_tokens, cap, `${tag}: fallback max_tokens capped`);

        // Next call skips the stream attempt entirely.
        seen.length = 0;
        await runProviderCompletion(baseReq(env, provider));
        assert.equal(seen.length, 1, tag);
        assert.equal(isStreamRequest(seen[0].url, seen[0].body), false, tag);
      }
    }

    // HTTP errors on the stream request are not protocol failures: no fallback.
    resetStreamingStateForTests();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400 });
    }) as typeof fetch;
    await assert.rejects(() => runProviderCompletion(baseReq(env, "anthropic")), /Anthropic HTTP 400/);
    assert.equal(calls, 1);
    assert.equal(isStreamingEnabled("anthropic"), true);
  } finally {
    console.error = origError;
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

test("streaming: a complete JSON body sent in reply to a stream request is used as is (no second bill)", async () => {
  const env = setup();
  const origFetch = globalThis.fetch;
  const origError = console.error;
  console.error = () => {};
  try {
    for (const provider of PROVIDERS) {
      resetStreamingStateForTests();
      let calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        return new Response(JSON.stringify(jsonAnswer(provider, "Whole answer.")), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;
      const res = await runProviderCompletion(baseReq(env, provider));
      assert.equal(res.text, "Whole answer.");
      assert.equal(calls, 1, `${provider}: the turn is not sent twice`);
      assert.equal(isStreamingEnabled(provider), false);
    }
  } finally {
    console.error = origError;
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

test("streaming (local server, real fetch): chunked SSE, mid-stream abort and idle timeout over a real socket", async () => {
  const env = setup();
  const origFetch = globalThis.fetch;
  let mode: "complete" | "stall" = "complete";
  let closedConnections = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const events = mode === "complete" ? completeStream("anthropic") : openingEvents("anthropic");
      let i = 0;
      const tick = () => {
        if (i < events.length) {
          res.write(events[i++]);
          setTimeout(tick, 20);
        } else if (mode === "complete") {
          res.end();
        }
        // "stall": keep the connection open and silent
      };
      tick();
    });
    res.on("close", () => {
      closedConnections++;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  // Route the provider's URL to the local server, through Node's real fetch.
  globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
    origFetch(`http://127.0.0.1:${port}/v1/messages`, init)) as typeof fetch;
  try {
    const ok = await runProviderCompletion(baseReq(env, "anthropic"));
    assert.equal(ok.text, "Hello world.");
    assert.equal(ok.usage.outputTokens, 300);

    mode = "stall";
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("seat deadline", "TimeoutError")), 250);
    const partial = await runProviderCompletion({ ...baseReq(env, "anthropic"), signal: controller.signal });
    assert.equal(partial.partial, true);
    assert.equal(partial.text, "Hello ");

    await assert.rejects(
      () => runProviderCompletion({ ...baseReq(env, "anthropic"), streamIdleTimeoutMs: 200 }),
      (err: unknown) => (err as { name?: string }).name === "TimeoutError"
    );
    // Both cut-short streams closed their connections (the vendor stops generating).
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(closedConnections >= 3, `connections closed: ${closedConnections}`);
  } finally {
    globalThis.fetch = origFetch;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    env.cleanup();
  }
});

test("streaming: ARENA_DISABLE_STREAMING=1 forces the non-streaming path everywhere", async () => {
  const env = setup();
  const origFetch = globalThis.fetch;
  try {
    process.env.ARENA_DISABLE_STREAMING = "1";
    for (const provider of PROVIDERS) {
      const seen: Seen[] = [];
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        seen.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return new Response(JSON.stringify(jsonAnswer(provider)), { status: 200, headers: { "Content-Type": "application/json" } });
      }) as typeof fetch;
      const res = await runProviderCompletion(baseReq(env, provider));
      assert.equal(res.text, "Hello world.");
      assert.equal(seen.length, 1);
      assert.equal(isStreamRequest(seen[0].url, seen[0].body), false, provider);
      assert.equal(seen[0].body.stream_options, undefined);
      if (provider === "anthropic") assert.equal(seen[0].body.max_tokens, 20_000);
      if (provider === "xai") assert.equal(seen[0].body.max_tokens, 18_000);
    }
  } finally {
    delete process.env.ARENA_DISABLE_STREAMING;
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});

test("a seat's streamed answer is reported as live progress while it runs, and OpenAI gets a hashed cache key", async () => {
  const env = setup();
  const origFetch = globalThis.fetch;
  const store = new RunStore(env.dataDir);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  try {
    const { run } = await createArenaRun({
      dataDir: env.dataDir,
      store,
      title: "Live progress",
      task: "Write the memo.",
      rubric: [{ name: "Rigor", description: "r" }, { name: "Clarity", description: "c" }],
      providers: ["anthropic", "openai"],
      includeNativeGemini: false,
      runReactions: false,
    });
    const label = (p: ApiProviderId) => run.rounds[0].candidates.find((c) => c.provider === p)!.label;

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seen.push({ url: String(url), body });
      if (!String(url).includes("api.anthropic.com")) return sseResponse(completeStream("openai"));
      // Anthropic writes "Hello " and then waits until the test has looked at the progress.
      const enc = new TextEncoder();
      const all = completeStream("anthropic");
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(enc.encode(all.slice(0, 4).join("")));
          await held;
          controller.enqueue(enc.encode(all.slice(4).join("")));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;

    const done = executeApiCandidates({ dataDir: env.dataDir, store, runId: run.id });
    let live = getSeatProgress(run.id, 0);
    for (let i = 0; i < 200 && !live[label("anthropic")]; i++) {
      await new Promise((r) => setTimeout(r, 10));
      live = getSeatProgress(run.id, 0);
    }
    assert.deepEqual(live[label("anthropic")], { phase: "writing", chars: "Hello ".length });
    assert.deepEqual(getSeatProgress("some-other-run", 0), {});

    release();
    const finished = await done;
    assert.deepEqual(getSeatProgress(run.id, 0), {}, "nothing is reported once the seats have settled");
    assert.deepEqual(finished.rounds[0].candidates.map((c) => c.response), ["Hello world.", "Hello world."]);

    const openai = seen.find((r) => r.url.includes("api.openai.com"))!;
    assert.match(String(openai.body.prompt_cache_key), /^arena-[0-9a-f]{32}$/);
    assert.ok(!JSON.stringify(openai.body.prompt_cache_key).includes(run.id), "the run id itself is never sent");
    const anthropic = seen.find((r) => r.url.includes("api.anthropic.com"))!;
    assert.equal(anthropic.body.prompt_cache_key, undefined);
  } finally {
    release();
    globalThis.fetch = origFetch;
    env.cleanup();
  }
});
