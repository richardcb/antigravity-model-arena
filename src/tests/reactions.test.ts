import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { estimateCostUsd, saveApiKeys } from "../server/config.js";
import {
  createArenaRun,
  executePeerReactions,
  extractJsonBlock,
  resolveReactionTarget,
} from "../server/orchestration.js";
import { RunStore } from "../server/storage.js";

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("resolveReactionTarget routes all 4 API providers to fast same-vendor siblings and preserves native fallback", () => {
  assert.deepEqual(resolveReactionTarget("anthropic", "claude-opus-5-5"), {
    model: "claude-sonnet-5-5",
    effort: "none",
  });
  assert.deepEqual(resolveReactionTarget("openai", "gpt-6.2-sol"), {
    model: "gpt-6.1-terra",
    effort: "low",
  });
  assert.deepEqual(resolveReactionTarget("xai", "grok-4.7"), {
    model: "grok-4.20-0309-non-reasoning",
    effort: "none",
  });
  assert.deepEqual(resolveReactionTarget("gemini", "gemini-4-neon"), {
    model: "gemini-3.8-flash",
    effort: "low",
  });
  assert.deepEqual(resolveReactionTarget("gemini-native", "Antigravity Gemini (native)"), {
    model: "Antigravity Gemini (native)",
    effort: "low",
  });
});

test("estimateCostUsd prices all 4 fast reaction sibling models via PRICE_TABLE", () => {
  // 1M input + 1M output -> inputPerM + outputPerM
  assert.equal(estimateCostUsd("claude-sonnet-5-5", 1_000_000, 1_000_000), 12);
  assert.equal(estimateCostUsd("gpt-6.1-terra", 1_000_000, 1_000_000), 6);
  assert.equal(estimateCostUsd("grok-4.20-0309-non-reasoning", 1_000_000, 1_000_000), 3.75);
  assert.equal(estimateCostUsd("gemini-3.8-flash", 1_000_000, 1_000_000), 4.5);
});

test("extractJsonBlock handles prose, braces inside strings, trailing braces, and unclosed code fences", () => {
  const withProseAndTrailingBraces = `Here are my reactions:
{"reactions":[{"targetLabel":"Candidate B","type":"CHALLENGE","quote":"Use {x} here","comment":"Braces inside {quote}."}]}
Note: ignore {this trailing note}.`;
  const parsed1 = extractJsonBlock(withProseAndTrailingBraces) as { reactions: Array<{ quote: string }> };
  assert.equal(parsed1.reactions.length, 1);
  assert.equal(parsed1.reactions[0].quote, "Use {x} here");

  const unclosedFence = "```json\n{\"reactions\":[{\"targetLabel\":\"Candidate A\",\"type\":\"KEEP\",\"quote\":\"Good\",\"comment\":\"Solid\"}]}";
  const parsed2 = extractJsonBlock(unclosedFence) as { reactions: Array<{ type: string }> };
  assert.equal(parsed2.reactions[0].type, "KEEP");
});

test("executePeerReactions uses fast siblings at maxTokens=4096, falls back on error, and records reactionDurationMs & reactionErrors", async () => {
  const dataDir = mkTmp("arena-rx-");
  const store = new RunStore(dataDir);
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, {
      anthropic: "sk-ant-mock",
      openai: "sk-oai-mock",
      xai: "sk-xai-mock",
      gemini: "gem-mock",
    });

    const { run } = await createArenaRun({
      dataDir,
      store,
      title: "Iter 7 Reactions Test",
      task: "Evaluate proposals.",
      rubric: [{ name: "Rigor", description: "Checks tradeoffs" }],
      providers: ["anthropic", "openai", "xai", "gemini"],
      includeNativeGemini: false,
    });

    for (const c of run.rounds[0].candidates) {
      c.status = "completed";
      c.response = `Proposal from ${c.label} with concrete numbers.`;
    }
    store.saveRun(run);

    const calls: Array<{ url: string; model: string; body: Record<string, unknown> }> = [];

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const modelMatch = urlStr.match(/models\/([^/:?]+)/);
      const model = String(body.model ?? (modelMatch ? decodeURIComponent(modelMatch[1]) : ""));
      calls.push({ url: urlStr, model, body });

      // Simulate Anthropic fast sibling returning HTTP 400 -> must fall back once to primary claude-opus-5-5 with effort none
      if (urlStr.includes("anthropic.com") && model === "claude-sonnet-5-5") {
        return new Response("bad model request", { status: 400 });
      }
      if (urlStr.includes("anthropic.com") && model === "claude-opus-5-5") {
        const peerLabel = run.rounds[0].candidates.find((c) => c.provider !== "anthropic")!.label;
        return new Response(
          JSON.stringify({
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  reactions: [{ targetLabel: peerLabel, type: "CHALLENGE", quote: "concrete numbers", comment: "Fallback worked" }],
                }),
              },
            ],
            usage: { input_tokens: 100, output_tokens: 40 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      // Simulate xAI failing both fast sibling and fallback -> recorded in reactionErrors
      if (urlStr.includes("api.x.ai")) {
        // Retry-After: 0 keeps the (now 2 s / 8 s / 20 s) transient backoff out of the test's wall time.
        return new Response("xai transient failure", { status: 500, headers: { "Retry-After": "0" } });
      }

      if (urlStr.includes("openai.com")) {
        const peerLabel = run.rounds[0].candidates.find((c) => c.provider !== "openai")!.label;
        return new Response(
          JSON.stringify({
            id: "resp_rx",
            output: [
              {
                type: "message",
                content: [
                  {
                    type: "output_text",
                    text: JSON.stringify({
                      reactions: [{ targetLabel: peerLabel, type: "CORE", quote: "concrete numbers", comment: "Key point" }],
                    }),
                  },
                ],
              },
            ],
            usage: { input_tokens: 90, output_tokens: 30 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      // Gemini
      const peerLabel = run.rounds[0].candidates.find((c) => c.provider !== "gemini")!.label;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      reactions: [{ targetLabel: peerLabel, type: "EXPLORE", quote: "concrete numbers", comment: "Verify" }],
                    }),
                  },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 25, thoughtsTokenCount: 15 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const updated = await executePeerReactions({ dataDir, store, runId: run.id });
    const round = updated.rounds[0];

    assert.equal(typeof round.reactionDurationMs, "number");
    assert.ok((round.reactionDurationMs ?? -1) >= 0);
    assert.equal(round.reactions.length, 3);

    // Check fast sibling models & maxTokens=4096 & effort & literal JSON in OpenAI input
    const oaiCall = calls.find((c) => c.url.includes("openai.com"));
    assert.equal(oaiCall?.model, "gpt-6.1-terra");
    assert.equal(oaiCall?.body.max_output_tokens, 4096);
    assert.deepEqual(oaiCall?.body.reasoning, { effort: "low" });
    assert.match(String(oaiCall?.body.input ?? ""), /\bjson\b/i);
    assert.match(String(oaiCall?.body.instructions ?? ""), /clipped by harness/i);

    const gemCall = calls.find((c) => c.url.includes("generativelanguage.googleapis.com"));
    assert.equal(gemCall?.model, "gemini-3.8-flash");
    assert.deepEqual((gemCall?.body.generationConfig as Record<string, unknown>)?.thinkingConfig, { thinkingLevel: "LOW" });
    assert.equal((gemCall?.body.generationConfig as Record<string, unknown>)?.maxOutputTokens, 4096);

    const antFallback = calls.find((c) => c.url.includes("anthropic.com") && c.model === "claude-opus-5-5");
    assert.ok(antFallback);
    assert.equal(antFallback?.body.max_tokens, 4096);
    assert.equal(antFallback?.body.thinking, undefined);

    const xaiSeat = run.rounds[0].candidates.find((c) => c.provider === "xai")!;
    assert.ok(round.reactionErrors?.[xaiSeat.label]);
    assert.match(round.reactionErrors[xaiSeat.label], /500/);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
