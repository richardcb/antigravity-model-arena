import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { saveApiKeys, saveConfig } from "../server/config.js";
import { createArenaServer, detectTotalWebSearchFailure, findMetaTerms, scrubVendorNames } from "../server/index.js";
import { RunStore } from "../server/storage.js";
import type { ArenaRun } from "../shared/types.js";

/**
 * What the coordinating model can see through the LLM-visible tools. While a
 * run is blinded, nothing in a tool result may tie a seat label to a vendor.
 */

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function connect(dataDir: string) {
  const server = createArenaServer(dataDir);
  const client = new Client({ name: "blinding-test-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: async () => void (await Promise.allSettled([client.close(), server.close()])) };
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content ?? [];
  return content.map((c) => c.text ?? "").join("\n");
}

const VENDOR_LEAK = /anthropic|openai|xai|claude|gpt-|grok|gemini-4/i;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("blinded tool results carry no vendor map, model names, per-seat costs or vendor-named errors", async () => {
  const dataDir = mkTmp("blind-tools-");
  const origFetch = globalThis.fetch;
  const { client, close } = await connect(dataDir);
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });
    globalThis.fetch = (async (url: string | URL | Request) => {
      const href = String(url);
      if (href.includes("api.anthropic.com")) {
        return jsonResponse({
          content: [{ type: "text", text: "Use Postgres.\n\n## Alternatives Considered\n- MySQL" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 2_000, output_tokens: 900 },
        });
      }
      // The OpenAI seat fails with an error message that names the vendor.
      return jsonResponse({ error: { message: "Incorrect API key provided for gpt-6.2-sol" } }, 401);
    }) as typeof fetch;

    const created = await client.callTool({
      name: "arena_create_run",
      arguments: {
        title: "Ledger DB",
        task: "Recommend a database for the ledger service.",
        rubric: [
          { name: "Rigor", description: "Thorough" },
          { name: "Clarity", description: "Readable" },
        ],
        include_native_gemini: false,
        run_reactions: false,
      },
    });
    const runId = /Created Arena run `([^`]+)`/.exec(textOf(created))?.[1];
    assert.ok(runId);

    const ran = await client.callTool({ name: "arena_run_candidates", arguments: { run_id: runId, wait_seconds: 20 } });
    const got = await client.callTool({ name: "arena_get_run", arguments: { run_id: runId, include_full_responses: true } });
    const opened = await client.callTool({ name: "arena_open", arguments: { run_id: runId } });

    for (const result of [created, ran, got, opened]) {
      const structured = JSON.stringify((result as { structuredContent?: unknown }).structuredContent ?? {});
      assert.doesNotMatch(structured, VENDOR_LEAK, "structuredContent must not name a vendor or model");
      assert.deepEqual(Object.keys((result as { structuredContent: object }).structuredContent).sort(), ["activeRunId", "refresh"]);
    }
    const ranText = textOf(ran);
    assert.match(ranText, /Action: stop/, "one usable seat of two cannot be compared");
    assert.match(ranText, /FAILED: \[vendor\] HTTP 401/);
    for (const text of [ranText, textOf(got), textOf(opened)]) {
      const seatLines = text.split("\n").filter((l) => l.startsWith("- **Candidate"));
      assert.equal(seatLines.length, 2);
      for (const line of seatLines) {
        assert.doesNotMatch(line, VENDOR_LEAK);
        assert.doesNotMatch(line, /\$\d/, "per-seat cost identifies the vendor while blinded");
      }
    }

    // The side pane still gets everything through its app-only tool.
    const state = (await client.callTool({ name: "app_get_state", arguments: { run_id: runId } })) as unknown as {
      structuredContent: { activeRun: ArenaRun; pythonSandbox: { available: boolean } };
    };
    const providers = state.structuredContent.activeRun.rounds[0].candidates.map((c) => c.provider).sort();
    assert.deepEqual(providers, ["anthropic", "openai"]);
    assert.equal(typeof state.structuredContent.pythonSandbox.available, "boolean");

    // Revealing models in the pane does not tell the chat assistant, which stays blind by default.
    await client.callTool({ name: "app_toggle_reveal", arguments: { run_id: runId, revealed: true } });
    const stillBlind = textOf(
      await client.callTool({ name: "arena_get_run", arguments: { run_id: runId, include_full_responses: true } })
    );
    assert.doesNotMatch(stillBlind, /anthropic|openai|claude-|gpt-/i);
    assert.doesNotMatch(stillBlind, /\$0\.\d{4} ·/, "no per-seat cost");

    // With "Keep the chat assistant blind" off, it sees what the pane shows.
    saveConfig(dataDir, { blindAssistant: false });
    const revealed = textOf(await client.callTool({ name: "arena_get_run", arguments: { run_id: runId } }));
    assert.match(revealed, /anthropic: claude-/);
    assert.match(revealed, /openai HTTP 401/);

    // Hiding the models in the pane hides them from the assistant again.
    await client.callTool({ name: "app_toggle_reveal", arguments: { run_id: runId, revealed: false } });
    const hidden = textOf(await client.callTool({ name: "arena_get_run", arguments: { run_id: runId } }));
    assert.doesNotMatch(hidden, /anthropic|openai|claude-|gpt-/i);
  } finally {
    globalThis.fetch = origFetch;
    await close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("arena_create_run leaves out keyless providers, warns about comparison words, and refuses when nothing can run", async () => {
  const dataDir = mkTmp("blind-create-");
  const { client, close } = await connect(dataDir);
  try {
    const noKeys = await client.callTool({
      name: "arena_create_run",
      arguments: {
        title: "No keys",
        task: "Summarise the plan.",
        rubric: [{ name: "A", description: "a" }, { name: "B", description: "b" }],
        include_native_gemini: false,
      },
    });
    assert.equal((noKeys as { isError?: boolean }).isError, true);
    assert.match(textOf(noKeys), /No provider has an API key configured/);

    saveApiKeys(dataDir, { anthropic: "sk-ant-mock" });
    const created = await client.callTool({
      name: "arena_create_run",
      arguments: {
        title: "One key",
        task: "You are a candidate in an arena; the judge will use a rubric. Summarise the plan.",
        rubric: [{ name: "A", description: "a" }, { name: "B", description: "b" }],
        include_native_gemini: false,
      },
    });
    const text = textOf(created);
    assert.match(text, /1 blinded seats/);
    assert.match(text, /Left out \(no API key\): openai/);
    assert.match(text, /Warning: the text the candidates will see contains/);
    for (const term of ["arena", "judge", "rubric", "candidate"]) assert.ok(text.includes(`"${term}"`), term);
  } finally {
    await close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("the pane's blind default and the chat assistant's blinding are separate switches", async () => {
  const dataDir = mkTmp("blind-off-");
  const { client, close } = await connect(dataDir);
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });
    const create = async (title: string) =>
      textOf(
        await client.callTool({
          name: "arena_create_run",
          arguments: {
            title,
            task: "Summarise the plan.",
            rubric: [{ name: "A", description: "a" }, { name: "B", description: "b" }],
            include_native_gemini: false,
          },
        })
      );
    const runIdOf = (created: string) => /Created Arena run `([^`]+)`/.exec(created)![1];

    // Pane starts revealed; the assistant is still kept blind.
    saveConfig(dataDir, { blindByDefault: false });
    const paneOnly = await create("Pane shows models");
    assert.match(paneOnly, /2 blinded seats/);
    const paneRun = (await client.callTool({ name: "app_get_state", arguments: { run_id: runIdOf(paneOnly) } })) as unknown as {
      structuredContent: { activeRun: ArenaRun; config: { blindAssistant: boolean } };
    };
    assert.equal(paneRun.structuredContent.activeRun.revealed, true);
    assert.equal(paneRun.structuredContent.config.blindAssistant, true, "blind unless turned off");
    const blindGot = textOf(await client.callTool({ name: "arena_get_run", arguments: { run_id: runIdOf(paneOnly) } }));
    assert.match(blindGot, /Candidate A \(blinded\)/);
    assert.doesNotMatch(blindGot, /anthropic|openai|claude-|gpt-/i);

    // Both switches off: the creation result says so and results name the models.
    saveConfig(dataDir, { blindAssistant: false });
    const created = await create("Blind off");
    assert.match(created, /2 seats; the user has turned blinding off for both the side pane and you/);
    assert.doesNotMatch(created, /blinded seats/);
    const got = textOf(await client.callTool({ name: "arena_get_run", arguments: { run_id: runIdOf(created) } }));
    assert.match(got, /Candidate [AB] \((anthropic|openai): /);
  } finally {
    await close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("arena_wait_run reports rerun_needed for an interrupted run instead of 'proceed'", async () => {
  const dataDir = mkTmp("blind-interrupted-");
  const { client, close } = await connect(dataDir);
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });
    const created = await client.callTool({
      name: "arena_create_run",
      arguments: {
        title: "Interrupted",
        task: "Summarise the plan.",
        rubric: [{ name: "A", description: "a" }, { name: "B", description: "b" }],
        include_native_gemini: false,
      },
    });
    const runId = /Created Arena run `([^`]+)`/.exec(textOf(created))![1];
    const store = new RunStore(dataDir);
    const run = store.loadRun(runId)!;
    run.status = "interrupted";
    store.saveRun(run);

    const waited = textOf(await client.callTool({ name: "arena_wait_run", arguments: { run_id: runId, timeout_seconds: 1 } }));
    assert.match(waited, /Action: rerun_needed/);
    assert.doesNotMatch(waited, /Action: proceed/);

    const cancel = textOf(await client.callTool({ name: "arena_cancel_run", arguments: { run_id: runId } }));
    assert.match(cancel, /Nothing is running/);
  } finally {
    await close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("arena_cancel_run aborts in-flight seats and records them as cancelled", async () => {
  const dataDir = mkTmp("blind-cancel-");
  const origFetch = globalThis.fetch;
  const { client, close } = await connect(dataDir);
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });
    let started = 0;
    // Never answers until the request is aborted.
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      started++;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
      });
    }) as typeof fetch;

    const created = await client.callTool({
      name: "arena_create_run",
      arguments: {
        title: "Cancel me",
        task: "Summarise the plan.",
        rubric: [{ name: "A", description: "a" }, { name: "B", description: "b" }],
        include_native_gemini: false,
      },
    });
    const runId = /Created Arena run `([^`]+)`/.exec(textOf(created))![1];
    const running = textOf(await client.callTool({ name: "arena_run_candidates", arguments: { run_id: runId, wait_seconds: 0 } }));
    assert.match(running, /Action: poll_again/);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(started, 2);

    const cancel = textOf(await client.callTool({ name: "arena_cancel_run", arguments: { run_id: runId } }));
    assert.match(cancel, /Cancelling run/);
    const settled = textOf(await client.callTool({ name: "arena_wait_run", arguments: { run_id: runId, timeout_seconds: 5 } }));
    assert.match(settled, /Action: stop \(the user cancelled this run/);
    assert.match(settled, /The user stopped this run\. Do not retry seats/);
    assert.doesNotMatch(settled, /fix the key or model/);
    const run = new RunStore(dataDir).loadRun(runId)!;
    assert.ok(run.rounds[0].cancelledAt);
    for (const c of run.rounds[0].candidates) {
      assert.equal(c.status, "failed");
      assert.equal(c.error, "Cancelled.");
    }
  } finally {
    globalThis.fetch = origFetch;
    await close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("scrubVendorNames and findMetaTerms", () => {
  const run = {
    rounds: [{ candidates: [{ model: "claude-opus-5-5" }, { model: "gpt-6.2-sol" }] }],
  } as unknown as ArenaRun;
  assert.equal(
    scrubVendorNames("openai HTTP 429 for gpt-6.2-sol; Anthropic claude-opus-5-5 overloaded; xAI grok-4.7", run),
    "[vendor] HTTP 429 for [model]; [vendor] [model] overloaded; [vendor] [vendor]"
  );
  // Hosts and variable names that embed a vendor name are scrubbed whole.
  const body = scrubVendorNames(
    'gemini HTTP 429: {"service":"generativelanguage.googleapis.com"} or set OPENAI_API_KEY / ANTHROPIC_API_KEY',
    run
  );
  assert.doesNotMatch(body, /google|openai|anthropic|gemini/i);
  assert.match(body, /HTTP 429/);
  assert.deepEqual(findMetaTerms("Compare the Q4 plans and recommend one."), []);
  // The agency's name in capitals is subject matter; the word in any other case is not.
  assert.deepEqual(findMetaTerms("Summarise the ARENA funding guidelines."), []);
  assert.deepEqual(findMetaTerms("Throw this in the Arena, then the arena again."), ["arena"]);
  assert.deepEqual(findMetaTerms("The judge scores each candidate with the rubric.").sort(), ["candidate", "judge", "rubric"]);
});

test("web_search gating, warnings, EXA_API_KEY isolation, hidden Exa cost while blinded, and total Exa failure warning", async () => {
  const dataDir = mkTmp("blind-exa-");
  const wsDir = mkTmp("blind-exa-ws-");
  const origFetch = globalThis.fetch;
  const origExaEnv = process.env.EXA_API_KEY;
  delete process.env.EXA_API_KEY;
  const { client, close } = await connect(dataDir);
  const EXA_SECRET = "exa-top-secret-key-abcdef123456";
  try {
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock-123456", openai: "sk-oai-mock-123456" });

    // Status reports Exa not configured
    const statusBefore = textOf(await client.callTool({ name: "arena_status", arguments: {} }));
    assert.match(statusBefore, /Exa web search: not configured/);

    // 1. Rejected before creating any run directory when slider OFF
    const offRes = await client.callTool({
      name: "arena_create_run",
      arguments: {
        title: "Web Off",
        task: "Research current cloud pricing.",
        rubric: [{ name: "A", description: "a" }, { name: "B", description: "b" }],
        web_search: true,
        include_native_gemini: false,
      },
    });
    assert.equal((offRes as { isError?: boolean }).isError, true);
    assert.match(textOf(offRes), /turned off in Settings/i);
    assert.equal(new RunStore(dataDir).listRuns().length, 0, "no orphaned run dir created when slider is OFF");

    // 2. Rejected before creating run dir when slider ON but key missing
    saveConfig(dataDir, { exaEnabled: true });
    const noKeyRes = await client.callTool({
      name: "arena_create_run",
      arguments: {
        title: "Web No Key",
        task: "Research current cloud pricing.",
        rubric: [{ name: "A", description: "a" }, { name: "B", description: "b" }],
        web_search: true,
        include_native_gemini: false,
      },
    });
    assert.equal((noKeyRes as { isError?: boolean }).isError, true);
    assert.match(textOf(noKeyRes), /EXA_API_KEY/i);
    assert.equal(new RunStore(dataDir).listRuns().length, 0, "no orphaned run dir created when key missing");

    // 3. Save Exa key via app-only app_save_keys; verify key never leaks in arena_status
    const savedExa = (await client.callTool({
      name: "app_save_keys",
      arguments: { exa: EXA_SECRET },
    })) as unknown as { structuredContent: { exa: { configured: boolean; enabled: boolean; source: string } } };
    assert.equal(savedExa.structuredContent.exa.configured, true);
    assert.equal(savedExa.structuredContent.exa.enabled, true);
    assert.equal(savedExa.structuredContent.exa.source, "dotenv");

    const statusOn = textOf(await client.callTool({ name: "arena_status", arguments: {} }));
    assert.match(statusOn, /Exa web search: enabled \(dotenv\)/);
    assert.ok(!statusOn.includes(EXA_SECRET), "EXA_API_KEY must never appear in arena_status");

    // 4. Rejected before creating run dir when mode='grounded' is explicitly passed with web_search=true
    const groundedRes = await client.callTool({
      name: "arena_create_run",
      arguments: {
        title: "Web Grounded",
        task: "Research current cloud pricing.",
        rubric: [{ name: "A", description: "a" }, { name: "B", description: "b" }],
        mode: "grounded",
        web_search: true,
        include_native_gemini: false,
      },
    });
    assert.equal((groundedRes as { isError?: boolean }).isError, true);
    assert.match(textOf(groundedRes), /requires mode='tools'/i);
    assert.equal(new RunStore(dataDir).listRuns().length, 0);

    // 5. Succeeds with hybrid workspace + native Gemini fallback, defaults mode to 'tools', emits both notes
    const createdHybrid = await client.callTool({
      name: "arena_create_run",
      arguments: {
        title: "Hybrid Research",
        task: "Compare local notes with live market pricing.",
        rubric: [{ name: "A", description: "a" }, { name: "B", description: "b" }],
        workspace_path: wsDir,
        web_search: true,
        include_native_gemini: true,
      },
    });
    const hybridText = textOf(createdHybrid);
    assert.match(hybridText, /\(tools mode,/);
    assert.match(hybridText, /Warning: web_search is enabled alongside a local workspace/);
    assert.match(hybridText, /native Gemini fallback seat uses Antigravity's own tools/);
    assert.ok(!hybridText.includes(EXA_SECRET));

    // 6. Web-only run: mock Exa returning 401 on all seats -> total Exa failure warning & blinded per-seat cost
    let anthropicTurn = 0;
    let openaiTurn = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const href = String(url);
      if (href.includes("api.exa.ai")) {
        return new Response(`Invalid key ${EXA_SECRET}`, { status: 401 });
      }
      if (href.includes("api.anthropic.com")) {
        anthropicTurn++;
        return jsonResponse(
          anthropicTurn === 1
            ? {
                content: [{ type: "tool_use", id: "tu_w1", name: "web_search", input: { queries: ["q1"] } }],
                stop_reason: "tool_use",
                usage: { input_tokens: 100, output_tokens: 50 },
              }
            : {
                content: [{ type: "text", text: "Fallback memory answer A.\n\n## Alternatives Considered\n- None" }],
                stop_reason: "end_turn",
                usage: { input_tokens: 100, output_tokens: 50 },
              }
        );
      }
      openaiTurn++;
      return jsonResponse(
        openaiTurn === 1
          ? {
              id: "r1",
              status: "completed",
              output: [
                {
                  type: "function_call",
                  call_id: "fc_w1",
                  name: "web_search",
                  arguments: JSON.stringify({ queries: ["q1"] }),
                },
              ],
              usage: { input_tokens: 100, output_tokens: 50 },
            }
          : {
              id: "r2",
              status: "completed",
              output: [{ type: "message", content: [{ type: "output_text", text: "Fallback memory answer B.\n\n## Alternatives Considered\n- None" }] }],
              usage: { input_tokens: 100, output_tokens: 50 },
            }
      );
    }) as typeof fetch;

    const webOnly = await client.callTool({
      name: "arena_create_run",
      arguments: {
        title: "Web Failure Warning",
        task: "Check current interest rates.",
        rubric: [{ name: "A", description: "a" }, { name: "B", description: "b" }],
        web_search: true,
        include_native_gemini: false,
        run_reactions: false,
      },
    });
    const runId = /Created Arena run `([^`]+)`/.exec(textOf(webOnly))![1];
    const ran = textOf(await client.callTool({ name: "arena_run_candidates", arguments: { run_id: runId, wait_seconds: 20 } }));
    assert.match(ran, /\| Web search: on/);
    assert.match(ran, /Warning: Web search failed on all seats \(HTTP 401/);
    assert.ok(!ran.includes(EXA_SECRET));
    for (const line of ran.split("\n").filter((l) => l.startsWith("- **Candidate"))) {
      assert.doesNotMatch(line, /\$\d/, "per-seat cost (including Exa) stays hidden while blinded");
    }

    // 7. No premature "failed on all seats" warning while other seats are running or round was cancelled
    const makeFakeWebRun = (candidates: Array<{ provider: string; status: string; webSearchSummary?: { attempted: number; succeeded: number; authOrQuotaError?: string } }>, cancelledAt?: string) =>
      ({
        webSearch: true,
        rounds: [{ cancelledAt, candidates }],
      }) as unknown as ArenaRun;

    // One settled seat failed, another still running -> no premature "failed on all seats" warning
    const midRaceRun = makeFakeWebRun([
      { provider: "anthropic", status: "completed", webSearchSummary: { attempted: 2, succeeded: 0 } },
      { provider: "openai", status: "running" },
    ]);
    assert.equal(detectTotalWebSearchFailure(midRaceRun, midRaceRun.rounds[0]), null);

    // One settled seat hit HTTP 401 while another is still running -> mentions auth error without claiming "on all seats"
    const midRaceAuth = makeFakeWebRun([
      { provider: "anthropic", status: "completed", webSearchSummary: { attempted: 1, succeeded: 0, authOrQuotaError: "HTTP 401" } },
      { provider: "openai", status: "running" },
    ]);
    const midAuthMsg = detectTotalWebSearchFailure(midRaceAuth, midRaceAuth.rounds[0]);
    assert.ok(midAuthMsg);
    assert.doesNotMatch(midAuthMsg, /on all seats/i);
    assert.match(midAuthMsg, /HTTP 401/);

    // Cancelled round -> never emits web search failure warning
    const cancelledRun = makeFakeWebRun(
      [
        { provider: "anthropic", status: "failed", webSearchSummary: { attempted: 1, succeeded: 0 } },
        { provider: "openai", status: "failed", webSearchSummary: { attempted: 1, succeeded: 0 } },
      ],
      "2026-12-05T00:00:00.000Z"
    );
    assert.equal(detectTotalWebSearchFailure(cancelledRun, cancelledRun.rounds[0]), null);
  } finally {
    if (origExaEnv === undefined) delete process.env.EXA_API_KEY;
    else process.env.EXA_API_KEY = origExaEnv;
    globalThis.fetch = origFetch;
    await close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test("arena_create_run warns explicitly on skipped protected/missing context_files and arena_get_run flags score-snapped judge base", async () => {
  const dataDir = mkTmp("arena-skip-snap-");
  const wsDir = mkTmp("arena-skip-snap-ws-");
  saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });
  const protectedBrief = path.join(dataDir, "scratch-brief.md");
  fs.writeFileSync(protectedBrief, "# secret scratch brief");
  const missingFile = path.join(wsDir, "nope.md");

  const { client, close } = await connect(dataDir);
  try {
    const created = await client.callTool({
      name: "arena_create_run",
      arguments: {
        title: "Protected Context Warning",
        task: "Compare two database platforms.",
        rubric: [
          { name: "Accuracy", description: "Factual precision" },
          { name: "Clarity", description: "Decision quality" },
        ],
        mode: "grounded",
        context_files: [protectedBrief, missingFile],
        include_native_gemini: false,
      },
    });
    const createdText = textOf(created);
    assert.match(createdText, /Packed 0 grounding file\(s\)/);
    assert.match(createdText, /Warning: skipped 1 protected context_file\(s\).*reference_text/i);
    assert.match(createdText, /Warning: skipped 1 missing or non-file context_file\(s\)/i);

    const runId = /Created Arena run `([^`]+)`/.exec(createdText)![1];
    const store = new RunStore(dataDir);
    const run = store.loadRun(runId)!;
    run.status = "ready";
    run.rounds[0].judgeVerdict = {
      judgeProvider: "anthropic",
      judgeModel: "claude-sonnet-5-5",
      recommendedBaseLabel: "Candidate B",
      baseSnappedFromLabel: "Candidate A",
      summary: "Candidate A was preferred in prose.",
      convergenceNote: "Close call.",
      candidateScores: [
        { label: "Candidate A", scores: { crit_1: 4, crit_2: 4 }, totalScore: 8, strengths: [], weaknesses: [] },
        { label: "Candidate B", scores: { crit_1: 5, crit_2: 5 }, totalScore: 10, strengths: [], weaknesses: [] },
      ],
      suggestedGrafts: [],
      usage: { inputTokens: 100, outputTokens: 50, estimatedCostUsd: 0.01 },
      durationMs: 1000,
      createdAt: new Date().toISOString(),
    };
    store.saveRun(run);

    const summaryText = textOf(await client.callTool({ name: "arena_get_run", arguments: { run_id: runId } }));
    assert.match(
      summaryText,
      /Note: the judge wrote its summary and grafts for Candidate A, but scored Candidate B higher without citing a disqualifier/
    );
    assert.doesNotMatch(summaryText, /gpt-5\.4/i);
  } finally {
    await close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});
