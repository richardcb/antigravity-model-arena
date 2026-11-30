import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { saveApiKeys } from "../server/config.js";
import { createArenaServer } from "../server/index.js";
import {
  createArenaRun,
  DEFAULT_PHASE_DEADLINE_MS,
  executeCrossJudge,
  executePeerReactions,
  submitPeerReactions,
} from "../server/orchestration.js";
import { RunStore } from "../server/storage.js";

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAnthropicTextResponse(text: string, inputTokens = 100, outputTokens = 40): Response {
  return new Response(
    JSON.stringify({
      content: [{ type: "text", text }],
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

function makeOpenAiTextResponse(text: string, inputTokens = 100, outputTokens = 40): Response {
  return new Response(
    JSON.stringify({
      id: "resp_mock",
      output: [
        {
          type: "message",
          content: [{ type: "output_text", text }],
        },
      ],
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

function makeJudgeVerdictJson(labels: string[]): string {
  const [first, second = first] = labels;
  return JSON.stringify({
    recommendedBaseLabel: first,
    baseOverrideDisqualifier: null,
    summary: `${first} had the clearest synthesis.`,
    convergenceNote: "Candidates converged on core architecture.",
    candidateScores: labels.map((label, idx) => ({
      label,
      scores: { c1: idx === 0 ? 5 : 4, c2: idx === 0 ? 5 : 4 },
      strengths: ["Clear reasoning"],
      weaknesses: idx === 0 ? [] : ["Less concrete"],
    })),
    suggestedGrafts: [
      { fromLabel: second, idea: "Add rollout checklist", why: "Reduces operational risk" },
    ],
  });
}

async function connectTestClient(dataDir: string) {
  const server = createArenaServer(dataDir);
  const client = new Client({ name: "arena-test-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    server,
    client,
    close: async () => {
      await Promise.allSettled([client.close(), server.close()]);
    },
  };
}

function extractText(result: unknown): string {
  const content =
    result && typeof result === "object" && "content" in result
      ? (result as { content?: unknown }).content
      : undefined;
  const items = Array.isArray(content) ? content : [];
  return items
    .filter((i): i is { type: string; text?: string } => Boolean(i && typeof i === "object"))
    .map((i) => i.text ?? "")
    .join("\n");
}

function extractRunId(text: string): string {
  const m = text.match(/Created Arena run `([^`]+)`/);
  assert.ok(m, `Expected run id in: ${text}`);
  return m[1];
}

// =========================================================================
// #3 — Concurrent RunStore lost updates in executePeerReactions & executeCrossJudge
// =========================================================================

test("#3 executePeerReactions preserves concurrent reveal toggle and submitPeerReactions writes", async () => {
  const dataDir = mkTmp("arena-conc-rx-");
  const store = new RunStore(dataDir);
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });
    const { run, nativeGeminiSeat } = await createArenaRun({
      dataDir,
      store,
      title: "Concurrent Reactions Preservation",
      task: "Compare migration strategies.",
      rubric: [
        { name: "Rigor", description: "Checks edge cases" },
        { name: "Clarity", description: "Actionable plan" },
      ],
      providers: ["anthropic", "openai"],
      includeNativeGemini: true,
    });
    assert.ok(nativeGeminiSeat);

    for (const c of run.rounds[0].candidates) {
      c.status = "completed";
      c.response = `Proposal from ${c.label} with explicit rollback steps.`;
    }
    store.saveRun(run);

    const apiTargetForNative = run.rounds[0].candidates.find((c) => c.provider === "anthropic")!.label;
    let concurrentWriteDone = false;

    globalThis.fetch = (async (url: string | URL | Request) => {
      const urlStr = String(url);
      // Simulate concurrent UI reveal toggle + native Gemini peer reaction arriving mid-flight
      if (!concurrentWriteDone) {
        concurrentWriteDone = true;
        const diskRun = store.loadRun(run.id)!;
        assert.equal(diskRun.status, "running_reactions");
        diskRun.revealed = true;
        store.saveRun(diskRun);

        submitPeerReactions({
          store,
          runId: run.id,
          fromLabel: nativeGeminiSeat.label,
          reactions: [
            {
              targetLabel: apiTargetForNative,
              type: "SHIFT",
              quote: "explicit rollback steps",
              comment: "Concurrent native Gemini reaction must survive API save.",
            },
          ],
        });
      }

      if (urlStr.includes("anthropic.com")) {
        const peer = run.rounds[0].candidates.find((c) => c.provider === "openai")!.label;
        return makeAnthropicTextResponse(
          JSON.stringify({
            reactions: [{ targetLabel: peer, type: "CHALLENGE", quote: "explicit rollback steps", comment: "Needs timing." }],
          })
        );
      }
      const peer = run.rounds[0].candidates.find((c) => c.provider === "anthropic")!.label;
      return makeOpenAiTextResponse(
        JSON.stringify({
          reactions: [{ targetLabel: peer, type: "CORE", quote: "explicit rollback steps", comment: "Crucial safety net." }],
        })
      );
    }) as typeof fetch;

    const updated = await executePeerReactions({ dataDir, store, runId: run.id });
    const reloaded = store.loadRun(run.id)!;

    assert.equal(updated.revealed, true);
    assert.equal(reloaded.revealed, true);
    assert.equal(reloaded.status, "ready");

    const fromLabels = new Set(reloaded.rounds[0].reactions.map((r) => r.fromLabel));
    assert.ok(fromLabels.has(nativeGeminiSeat.label), "Concurrent native Gemini reaction was lost");
    assert.equal(reloaded.rounds[0].reactions.length, 3);
    assert.ok(
      reloaded.rounds[0].claimMap.some((cm) => cm.reactions.some((r) => r.fromLabel === nativeGeminiSeat.label)),
      "Claim map should include concurrently submitted reaction"
    );
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#3 executeCrossJudge preserves concurrent reveal toggle and submitPeerReactions writes", async () => {
  const dataDir = mkTmp("arena-conc-judge-");
  const store = new RunStore(dataDir);
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });
    const { run, nativeGeminiSeat } = await createArenaRun({
      dataDir,
      store,
      title: "Concurrent Judge Preservation",
      task: "Evaluate rollout options.",
      rubric: [
        { name: "Rigor", description: "Checks edge cases" },
        { name: "Clarity", description: "Actionable plan" },
      ],
      providers: ["anthropic", "openai"],
      includeNativeGemini: true,
    });
    assert.ok(nativeGeminiSeat);

    for (const c of run.rounds[0].candidates) {
      c.status = "completed";
      c.response = `Proposal from ${c.label} covering phased rollout.`;
    }
    store.saveRun(run);

    const labels = run.rounds[0].candidates.map((c) => c.label);
    const otherLabel = labels.find((l) => l !== nativeGeminiSeat.label)!;

    globalThis.fetch = (async () => {
      // Simulate concurrent reveal toggle + peer reaction submission while judge is running
      const diskRun = store.loadRun(run.id)!;
      assert.equal(diskRun.status, "running_judge");
      diskRun.revealed = true;
      store.saveRun(diskRun);

      submitPeerReactions({
        store,
        runId: run.id,
        fromLabel: nativeGeminiSeat.label,
        reactions: [
          {
            targetLabel: otherLabel,
            type: "EXPLORE",
            quote: "phased rollout",
            comment: "Concurrent reaction during judge call must survive.",
          },
        ],
      });

      return makeAnthropicTextResponse(makeJudgeVerdictJson(labels), 500, 200);
    }) as typeof fetch;

    const updated = await executeCrossJudge({ dataDir, store, runId: run.id, judgeProvider: "anthropic" });
    const reloaded = store.loadRun(run.id)!;

    assert.equal(updated.revealed, true);
    assert.equal(reloaded.revealed, true);
    assert.equal(reloaded.status, "ready");
    assert.ok(reloaded.rounds[0].judgeVerdict);
    assert.equal(reloaded.rounds[0].reactions.length, 1);
    assert.equal(reloaded.rounds[0].reactions[0].fromLabel, nativeGeminiSeat.label);
    assert.equal(reloaded.rounds[0].claimMap.length, 1);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// =========================================================================
// #9 — Malformed reaction JSON & {} trigger fast -> primary fallback + preserve usage
// =========================================================================

test("#9 executePeerReactions falls back to primary on malformed JSON and {} while preserving usage from both attempts", async () => {
  const dataDir = mkTmp("arena-rx-fallback-");
  const store = new RunStore(dataDir);
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });
    const { run } = await createArenaRun({
      dataDir,
      store,
      title: "Malformed & Empty Reaction Fallback",
      task: "Compare API designs.",
      rubric: [{ name: "Quality", description: "Clean design" }],
      providers: ["anthropic", "openai"],
      includeNativeGemini: false,
    });
    for (const c of run.rounds[0].candidates) {
      c.status = "completed";
      c.response = `API proposal from ${c.label} using idempotency keys.`;
    }
    store.saveRun(run);

    const antPeer = run.rounds[0].candidates.find((c) => c.provider === "openai")!.label;
    const oaiPeer = run.rounds[0].candidates.find((c) => c.provider === "anthropic")!.label;
    const calls: Array<{ provider: string; model: string }> = [];

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
      const model = String(body.model ?? "");

      if (urlStr.includes("anthropic.com")) {
        calls.push({ provider: "anthropic", model });
        if (model === "claude-sonnet-5-5") {
          // Malformed non-JSON output from fast sibling
          return makeAnthropicTextResponse("Sorry, I cannot return JSON right now.", 100, 20);
        }
        // Primary fallback succeeds
        return makeAnthropicTextResponse(
          JSON.stringify({
            reactions: [{ targetLabel: antPeer, type: "CHALLENGE", quote: "idempotency keys", comment: "Needs TTL." }],
          }),
          200,
          50
        );
      }

      calls.push({ provider: "openai", model });
      if (model === "gpt-6.1-terra") {
        // Empty object {} from fast sibling (0 valid reactions)
        return makeOpenAiTextResponse("{}", 80, 10);
      }
      // Primary fallback succeeds
      return makeOpenAiTextResponse(
        JSON.stringify({
          reactions: [{ targetLabel: oaiPeer, type: "CORE", quote: "idempotency keys", comment: "Essential invariant." }],
        }),
        150,
        40
      );
    }) as typeof fetch;

    const updated = await executePeerReactions({ dataDir, store, runId: run.id });
    const round = updated.rounds[0];

    assert.deepEqual(
      calls.filter((c) => c.provider === "anthropic").map((c) => c.model),
      ["claude-sonnet-5-5", "claude-opus-5-5"]
    );
    assert.deepEqual(
      calls.filter((c) => c.provider === "openai").map((c) => c.model),
      ["gpt-6.1-terra", "gpt-6.2-sol"]
    );
    assert.equal(round.reactions.length, 2);
    assert.equal(round.reactionErrors, undefined);
    // Usage must include BOTH failed fast-sibling attempts AND successful primary attempts
    assert.equal(round.reactionUsage.inputTokens, 100 + 200 + 80 + 150);
    assert.equal(round.reactionUsage.outputTokens, 20 + 50 + 10 + 40);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// =========================================================================
// #12 — Per-phase deadline & cancellation + running_judge status reset
// =========================================================================

test("#12 DEFAULT_PHASE_DEADLINE_MS is 150_000 and deadlineMs aborts slow reactions and judge + resets running_judge status", async () => {
  assert.equal(DEFAULT_PHASE_DEADLINE_MS, 150_000);

  const dataDir = mkTmp("arena-deadline-");
  const store = new RunStore(dataDir);
  const origFetch = globalThis.fetch;
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });
    const { run } = await createArenaRun({
      dataDir,
      store,
      title: "Deadline Abort Test",
      task: "Evaluate caching designs.",
      rubric: [{ name: "Correctness", description: "Avoids stale reads" }],
      providers: ["anthropic", "openai"],
      includeNativeGemini: false,
    });
    for (const c of run.rounds[0].candidates) {
      c.status = "completed";
      c.response = `Design from ${c.label}.`;
    }
    store.saveRun(run);

    // 1. Slow reactions aborted by deadlineMs
    const reactionSignals: Array<AbortSignal | undefined> = [];
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      const sig = init?.signal ?? undefined;
      reactionSignals.push(sig);
      return new Promise<Response>((_resolve, reject) => {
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

    const rxStarted = Date.now();
    const afterRx = await executePeerReactions({ dataDir, store, runId: run.id, deadlineMs: 80 });
    const rxElapsed = Date.now() - rxStarted;
    assert.ok(rxElapsed < 3000, `Expected reactions to abort quickly, took ${rxElapsed}ms`);
    assert.equal(afterRx.status, "ready");
    assert.ok(reactionSignals.length >= 2);
    assert.ok(reactionSignals.every((s) => s?.aborted === true), "All reaction fetch signals must be aborted");
    assert.equal(Object.keys(afterRx.rounds[0].reactionErrors ?? {}).length, 2);

    // 2. Slow judge aborted by deadlineMs -> rejects AND resets status from running_judge back to ready
    let judgeFetchCalls = 0;
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      judgeFetchCalls++;
      const sig = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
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

    const judgeStarted = Date.now();
    await assert.rejects(
      () => executeCrossJudge({ dataDir, store, runId: run.id, judgeProvider: "anthropic", deadlineMs: 80 })
    );
    const judgeElapsed = Date.now() - judgeStarted;
    assert.ok(judgeElapsed < 3000, `Expected judge to abort quickly, took ${judgeElapsed}ms`);
    assert.equal(judgeFetchCalls, 1, "Should not attempt fallback after phaseSignal already aborted");
    assert.equal(store.loadRun(run.id)!.status, "ready", "run.status must not stay stuck in running_judge");

    // 3. Judge HTTP 400 error also resets status from running_judge back to ready (and preserves concurrent reveal)
    globalThis.fetch = (async () => {
      const disk = store.loadRun(run.id)!;
      disk.revealed = true;
      store.saveRun(disk);
      return new Response("bad judge request", { status: 400 });
    }) as typeof fetch;

    await assert.rejects(
      () => executeCrossJudge({ dataDir, store, runId: run.id, judgeProvider: "anthropic" }),
      /400/
    );
    const afterErr = store.loadRun(run.id)!;
    assert.equal(afterErr.status, "ready");
    assert.equal(afterErr.revealed, true);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// =========================================================================
// #4 — Canonical job key deduplication & candidates -> pipeline upgrade
// =========================================================================

test("#4 MCP arena_run_candidates deduplicates omitted round_index vs round_index=0", async () => {
  const dataDir = mkTmp("arena-mcp-dedupe-");
  const origFetch = globalThis.fetch;
  const conn = await connectTestClient(dataDir);
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });

    const created = await conn.client.callTool({
      name: "arena_create_run",
      arguments: {
        title: "Dedupe Round Key",
        task: "Draft a concise incident response runbook.",
        rubric: [
          { name: "Clarity", description: "Clear steps" },
          { name: "Completeness", description: "Covers rollback" },
        ],
        providers: ["anthropic", "openai"],
        include_native_gemini: false,
      },
    });
    assert.ok(!created.isError);
    const runId = extractRunId(extractText(created));

    const gate = makeDeferred<void>();
    let fetchCount = 0;

    globalThis.fetch = (async (url: string | URL | Request) => {
      fetchCount++;
      await gate.promise;
      if (String(url).includes("anthropic.com")) {
        return makeAnthropicTextResponse("Anthropic runbook.\n\n## Alternatives Considered\n- Manual pager.");
      }
      return makeOpenAiTextResponse("OpenAI runbook.\n\n## Alternatives Considered\n- Automated only.");
    }) as typeof fetch;

    // Launch with omitted round_index
    const r1 = await conn.client.callTool({
      name: "arena_run_candidates",
      arguments: { run_id: runId, wait_seconds: 0 },
    });
    assert.ok(!r1.isError);
    assert.match(extractText(r1), /Action: poll_again/);

    // Second call with explicit round_index: 0 must hit the SAME canonical jobKey
    const r2 = await conn.client.callTool({
      name: "arena_run_candidates",
      arguments: { run_id: runId, round_index: 0, wait_seconds: 0 },
    });
    assert.ok(!r2.isError);
    assert.match(extractText(r2), /Action: poll_again/);

    gate.resolve();
    const waited = await conn.client.callTool({
      name: "arena_wait_run",
      arguments: { run_id: runId, round_index: 0, timeout_seconds: 5 },
    });
    assert.ok(!waited.isError);
    assert.match(extractText(waited), /Action: proceed/);
    assert.equal(fetchCount, 2, `Expected exactly 2 candidate fetches (deduped), got ${fetchCount}`);
  } finally {
    globalThis.fetch = origFetch;
    await conn.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#4 MCP arena_run_pipeline upgrades an in-flight candidates job and executes reactions + judge", async () => {
  const dataDir = mkTmp("arena-mcp-upgrade-");
  const store = new RunStore(dataDir);
  const origFetch = globalThis.fetch;
  const conn = await connectTestClient(dataDir);
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });

    const created = await conn.client.callTool({
      name: "arena_create_run",
      arguments: {
        title: "Pipeline Upgrade Test",
        task: "Design a webhook retry queue.",
        rubric: [
          { name: "Reliability", description: "Handles retries safely" },
          { name: "Simplicity", description: "Low ops burden" },
        ],
        providers: ["anthropic", "openai"],
        include_native_gemini: false,
        run_reactions: true,
        judge_provider: "anthropic",
      },
    });
    const runId = extractRunId(extractText(created));
    const initialRun = store.loadRun(runId)!;
    const labels = initialRun.rounds[0].candidates.map((c) => c.label);
    const antLabel = initialRun.rounds[0].candidates.find((c) => c.provider === "anthropic")!.label;
    const oaiLabel = initialRun.rounds[0].candidates.find((c) => c.provider === "openai")!.label;

    const candidateGate = makeDeferred<void>();
    let candidateCalls = 0;
    let reactionCalls = 0;
    let judgeCalls = 0;

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        model?: string;
        system?: Array<{ text?: string }>;
        instructions?: string;
      };
      const sysText = body.instructions ?? body.system?.map((s) => s.text ?? "").join("\n") ?? "";

      if (sysText.includes("blinded technical & analytical judge")) {
        judgeCalls++;
        return makeAnthropicTextResponse(makeJudgeVerdictJson(labels), 300, 120);
      }
      if (sysText.includes("reviewing peer proposals")) {
        reactionCalls++;
        if (urlStr.includes("anthropic.com")) {
          return makeAnthropicTextResponse(
            JSON.stringify({
              reactions: [{ targetLabel: oaiLabel, type: "CHALLENGE", quote: "exponential backoff", comment: "Add jitter." }],
            })
          );
        }
        return makeOpenAiTextResponse(
          JSON.stringify({
            reactions: [{ targetLabel: antLabel, type: "CORE", quote: "exponential backoff", comment: "Good default." }],
          })
        );
      }

      // Candidate generation call
      candidateCalls++;
      await candidateGate.promise;
      if (urlStr.includes("anthropic.com")) {
        return makeAnthropicTextResponse("Use exponential backoff with dead-letter queues.\n\n## Alternatives Considered\n- Fixed delay.");
      }
      return makeOpenAiTextResponse("Use exponential backoff and idempotent consumers.\n\n## Alternatives Considered\n- Drop on failure.");
    }) as typeof fetch;

    // 1. Start candidates only
    const startCand = await conn.client.callTool({
      name: "arena_run_candidates",
      arguments: { run_id: runId, wait_seconds: 0 },
    });
    assert.ok(!startCand.isError);
    assert.match(extractText(startCand), /Action: poll_again/);

    // 2. While candidates are still blocked on candidateGate, invoke arena_run_pipeline -> upgrades job!
    const upgradeCall = await conn.client.callTool({
      name: "arena_run_pipeline",
      arguments: { run_id: runId, wait_seconds: 0 },
    });
    assert.ok(!upgradeCall.isError);
    assert.match(extractText(upgradeCall), /Action: wait_timer/);

    // 3. Release candidate gate and await upgraded pipeline completion
    candidateGate.resolve();
    const finishCall = await conn.client.callTool({
      name: "arena_run_pipeline",
      arguments: { run_id: runId, wait_seconds: 10 },
    });
    assert.ok(!finishCall.isError);
    assert.match(extractText(finishCall), /Action: proceed \(Full pipeline complete\)/);

    assert.equal(candidateCalls, 2, "Candidates must run once, not be duplicated by upgrade");
    assert.equal(reactionCalls, 2, "Upgraded pipeline must execute peer reactions");
    assert.equal(judgeCalls, 1, "Upgraded pipeline must execute cross-vendor judge");

    const finalRun = store.loadRun(runId)!;
    assert.equal(finalRun.status, "ready");
    assert.equal(finalRun.rounds[0].reactions.length, 2);
    assert.ok(finalRun.rounds[0].judgeVerdict);
  } finally {
    globalThis.fetch = origFetch;
    await conn.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// =========================================================================
// #5 — wait_seconds=0 zero unhandledRejection & failed background job surfaces isError: true
// =========================================================================

test("#5 wait_seconds=0 triggers zero unhandledRejection and failed background job returns isError: true", async () => {
  const dataDir = mkTmp("arena-mcp-err-");
  const store = new RunStore(dataDir);
  const origFetch = globalThis.fetch;
  const conn = await connectTestClient(dataDir);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    // Upfront validation on unknown run_id / invalid round_index
    const missing = await conn.client.callTool({
      name: "arena_run_candidates",
      arguments: { run_id: "nonexistent-run", wait_seconds: 0 },
    });
    assert.equal(missing.isError, true);
    assert.match(extractText(missing), /Run not found/);

    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });
    const created = await conn.client.callTool({
      name: "arena_create_run",
      arguments: {
        title: "Background Failure Surfacing",
        task: "Compare cache eviction policies.",
        rubric: [
          { name: "Accuracy", description: "Sound analysis" },
          { name: "Clarity", description: "Concise" },
        ],
        providers: ["anthropic", "openai"],
        include_native_gemini: false,
        run_reactions: false,
        judge_provider: "anthropic",
      },
    });
    const runId = extractRunId(extractText(created));

    const badRound = await conn.client.callTool({
      name: "arena_run_pipeline",
      arguments: { run_id: runId, round_index: 5, wait_seconds: 0 },
    });
    assert.equal(badRound.isError, true);
    assert.match(extractText(badRound), /Round 5 not found/);

    const judgeDone = makeDeferred<void>();
    let judgeAttempts = 0;

    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        system?: Array<{ text?: string }>;
        instructions?: string;
      };
      const sysText = body.instructions ?? body.system?.map((s) => s.text ?? "").join("\n") ?? "";

      if (sysText.includes("blinded technical & analytical judge")) {
        judgeAttempts++;
        if (judgeAttempts >= 2) {
          // Resolve notification slightly after returning so background job finishes settling
          setTimeout(() => judgeDone.resolve(), 15);
        }
        return new Response("simulated judge 400 failure", { status: 400 });
      }
      if (urlStr.includes("anthropic.com")) {
        return makeAnthropicTextResponse("LRU analysis.\n\n## Alternatives Considered\n- LFU.");
      }
      return makeOpenAiTextResponse("W-TinyLFU analysis.\n\n## Alternatives Considered\n- FIFO.");
    }) as typeof fetch;

    // Launch pipeline with wait_seconds=0 so nobody is awaiting when it rejects
    const launched = await conn.client.callTool({
      name: "arena_run_pipeline",
      arguments: { run_id: runId, wait_seconds: 0 },
    });
    assert.ok(!launched.isError);
    assert.match(extractText(launched), /Action: wait_timer/);

    // Let background job fail completely while unawaited
    await judgeDone.promise;
    await new Promise((r) => setTimeout(r, 40));

    // Must have ZERO unhandledRejection events
    assert.equal(unhandled.length, 0, `Expected 0 unhandledRejection events, got: ${String(unhandled)}`);

    // Next arena_wait_run must surface the failure from recentJobErrors with isError: true instead of false "Action: proceed"
    const waited = await conn.client.callTool({
      name: "arena_wait_run",
      arguments: { run_id: runId, timeout_seconds: 5 },
    });
    assert.equal(waited.isError, true);
    const errText = extractText(waited);
    assert.match(errText, /Background job failed:/i);
    assert.match(errText, /400/);
    assert.doesNotMatch(errText, /Action: proceed/);

    // Reporting clears the one-shot recentJobErrors entry
    const waitedAgain = await conn.client.callTool({
      name: "arena_wait_run",
      arguments: { run_id: runId, timeout_seconds: 1 },
    });
    assert.ok(!waitedAgain.isError);

    // Run status must also have been reset back to "ready" (not stuck in "running_judge")
    assert.equal(store.loadRun(runId)!.status, "ready");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    globalThis.fetch = origFetch;
    await conn.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
