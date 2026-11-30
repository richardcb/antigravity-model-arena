import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG, getApiKey, saveApiKeys, loadConfig, saveConfig } from "../server/config.js";
import {
  buildCandidatePrompts,
  buildClaimMap,
  createArenaRun,
  executeCrossJudge,
  formatJudgeCandidatesBlock,
  formatPeerReactionCandidatesBlock,
  JUDGE_CANDIDATE_SLICE_LIMIT,
  JUDGE_REASONING_EFFORT,
  PEER_REACTION_SLICE_LIMIT,
  submitNativeCandidate,
  submitPeerReactions,
  splitResponseAndRationale,
} from "../server/orchestration.js";
import { DEFAULT_MAX_TOOL_TURNS, runProviderCompletion } from "../server/providers.js";
import { RunStore } from "../server/storage.js";
import { CANDIDATE_TOOL_DEFINITIONS, executeCandidateTool, packGroundingFiles } from "../server/workspace-tools.js";
import type { PeerReaction } from "../shared/types.js";

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("config saves and loads API keys with mode 0600 without leaking", () => {
  const dir = mkTmp("arena-cfg-");
  const prev = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const res = saveApiKeys(dir, { anthropic: "sk-ant-test-123" });
    assert.deepEqual(res.saved, ["anthropic"]);
    const loaded = getApiKey(dir, "anthropic");
    assert.equal(loaded.key, "sk-ant-test-123");
    assert.equal(loaded.source, "dotenv");

    const cfg = saveConfig(dir, { defaultMode: "tools", defaultJudgeProvider: "openai" });
    assert.equal(cfg.defaultMode, "tools");
    assert.equal(loadConfig(dir).defaultJudgeProvider, "openai");
  } finally {
    if (prev !== undefined) process.env.ANTHROPIC_API_KEY = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildClaimMap groups reactions by strongest reaction (Contested > Open > Pivotal > Kept)", () => {
  const reactions: PeerReaction[] = [
    { id: "1", fromLabel: "Candidate B", targetLabel: "Candidate A", type: "KEEP", quote: "Use SQLite for local state.", comment: "Simple and zero-ops." },
    { id: "2", fromLabel: "Candidate C", targetLabel: "Candidate A", type: "CHALLENGE", quote: "Use SQLite for local state.", comment: "Concurrent writes can lock under load." },
    { id: "3", fromLabel: "Candidate A", targetLabel: "Candidate B", type: "EXPLORE", quote: "Cache embeddings in memory.", comment: "Need memory ceiling measurement." },
    { id: "4", fromLabel: "Candidate A", targetLabel: "Candidate C", type: "CORE", quote: "Source folders must stay read-only.", comment: "Non-negotiable safety invariant." },
    { id: "5", fromLabel: "Candidate B", targetLabel: "Candidate D", type: "KEEP", quote: "Export markdown briefs.", comment: "Great for audit trails." },
  ];
  const map = buildClaimMap(reactions);
  assert.equal(map.length, 4);
  assert.equal(map[0].bucket, "Contested");
  assert.equal(map[0].reactions.length, 2);
  assert.equal(map[1].bucket, "Open");
  assert.equal(map[2].bucket, "Pivotal");
  assert.equal(map[3].bucket, "Kept");
});

test("knowledge-work workspace tools read CSV/markdown and sandbox Python writes to OUTPUT_DIR", async () => {
  const ws = mkTmp("arena-ws-");
  const out = mkTmp("arena-out-");
  try {
    fs.writeFileSync(path.join(ws, "sales.csv"), "region,revenue\nUS,120\nAPAC,380\nEU,200\n", "utf8");
    fs.writeFileSync(path.join(ws, "notes.md"), "# Q4 Notes\nAPAC led growth.\n", "utf8");

    const packed = await packGroundingFiles(ws, ["sales.csv", "notes.md"]);
    assert.equal(packed.files.length, 2);
    assert.match(packed.packedText, /APAC,380/);

    const listed = await executeCandidateTool({
      toolName: "list_files",
      args: {},
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(listed.ok, true);
    assert.match(listed.output, /sales\.csv/);

    // Python can read CSV in WORKSPACE_DIR and write summary to OUTPUT_DIR
    const pyOk = await executeCandidateTool({
      toolName: "run_python",
      args: {
        code: `import csv, os
with open(os.path.join(os.environ['WORKSPACE_DIR'], 'sales.csv')) as f:
    total = sum(int(r['revenue']) for r in csv.DictReader(f))
with open('total.txt', 'w') as out:
    out.write(str(total))
print('TOTAL=' + str(total))`,
      },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(pyOk.ok, true);
    assert.match(pyOk.output, /TOTAL=700/);
    assert.equal(fs.readFileSync(path.join(out, "total.txt"), "utf8"), "700");

    // Python write into read-only WORKSPACE_DIR must be blocked!
    const pyBlocked = await executeCandidateTool({
      toolName: "run_python",
      args: {
        code: `import os
with open(os.path.join(os.environ['WORKSPACE_DIR'], 'hacked.txt'), 'w') as f:
    f.write('nope')`,
      },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(pyBlocked.ok, false);
    assert.equal(fs.existsSync(path.join(ws, "hacked.txt")), false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("createArenaRun blinds seats and accepts native Gemini candidate + reactions", async () => {
  const dataDir = mkTmp("arena-data-");
  const store = new RunStore(dataDir);
  try {
    // Seats are only created for providers that have a key.
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });
    const { run, nativeGeminiSeat } = await createArenaRun({
      dataDir,
      store,
      title: "Q4 Strategy Memo",
      task: "Draft a concise Q4 expansion plan based on the data.",
      rubric: [
        { name: "Clarity", description: "Clear decision and tradeoffs" },
        { name: "Grounding", description: "Cites real numbers" },
      ],
      includeNativeGemini: true,
    });

    // xAI is disabled by default; default roster is Anthropic + OpenAI + native Gemini (3 seats)
    assert.equal(run.rounds[0].candidates.length, 3);
    assert.equal(run.rounds[0].candidates.some((c) => c.provider === "xai"), false);
    assert.ok(nativeGeminiSeat);
    assert.equal(nativeGeminiSeat.provider, "gemini-native");

    const updated = submitNativeCandidate({
      store,
      runId: run.id,
      response: "Focus on APAC enterprise.\n\n## Alternatives Considered\n- EU first (slower cycle).",
    });
    const seat = updated.rounds[0].candidates.find((c) => c.provider === "gemini-native")!;
    assert.equal(seat.status, "completed");
    assert.match(seat.rationale, /EU first/);
    assert.ok(seat.artifacts.some((a) => a.filename === "response.md"));

    const other = updated.rounds[0].candidates.find((c) => c.provider !== "gemini-native")!;
    const withRx = submitPeerReactions({
      store,
      runId: run.id,
      fromLabel: seat.label,
      reactions: [
        { targetLabel: other.label, type: "CHALLENGE", quote: "Wait for Q1.", comment: "Delays revenue." },
      ],
    });
    assert.equal(withRx.rounds[0].claimMap.length, 1);
    assert.equal(withRx.rounds[0].claimMap[0].bucket, "Contested");

    const split = splitResponseAndRationale("Main body\n\n## Alternatives Considered\n- Option B");
    assert.equal(split.response, "Main body");
    assert.match(split.rationale, /Option B/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("read_file caps unbounded CSV/TSV previews at 25 lines while allowing explicit bounds and uncapped non-CSV files", async () => {
  const ws = mkTmp("arena-csv-ws-");
  const out = mkTmp("arena-csv-out-");
  try {
    const csvLines = ["id,value", ...Array.from({ length: 59 }, (_, i) => `row_${i + 1},${i + 1}`)];
    fs.writeFileSync(path.join(ws, "big.csv"), csvLines.join("\n") + "\n", "utf8");

    const tsvLines = ["id\tvalue", ...Array.from({ length: 39 }, (_, i) => `tsv_${i + 1}\t${i + 1}`)];
    fs.writeFileSync(path.join(ws, "big.tsv"), tsvLines.join("\n"), "utf8");

    const smallCsv = ["id,value", ...Array.from({ length: 9 }, (_, i) => `small_${i + 1},${i + 1}`)];
    fs.writeFileSync(path.join(ws, "small.csv"), smallCsv.join("\n"), "utf8");

    const mdLines = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}`);
    fs.writeFileSync(path.join(ws, "notes.md"), mdLines.join("\n"), "utf8");

    // 1. Unbounded CSV read -> capped at 25 of 60 lines with note
    const csvPreview = await executeCandidateTool({
      toolName: "read_file",
      args: { path: "big.csv" },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(csvPreview.ok, true);
    assert.match(csvPreview.output, /row_24,24/);
    assert.doesNotMatch(csvPreview.output, /row_25,25/);
    assert.doesNotMatch(csvPreview.output, /row_59,59/);
    assert.ok(
      csvPreview.output.includes("[CSV/TSV preview capped at 25 of 60 lines — use run_python to inspect and analyze the full table]")
    );

    // 2. Unbounded TSV read -> capped at 25 of 40 lines with note
    const tsvPreview = await executeCandidateTool({
      toolName: "read_file",
      args: { path: "big.tsv" },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(tsvPreview.ok, true);
    assert.match(tsvPreview.output, /tsv_24\t24/);
    assert.doesNotMatch(tsvPreview.output, /tsv_25\t25/);
    assert.ok(
      tsvPreview.output.includes("[CSV/TSV preview capped at 25 of 40 lines — use run_python to inspect and analyze the full table]")
    );

    // 3. Explicit start_line/end_line range on CSV works without 25-line cap
    const csvRange = await executeCandidateTool({
      toolName: "read_file",
      args: { path: "big.csv", start_line: 26, end_line: 35 },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(csvRange.ok, true);
    assert.match(csvRange.output, /26: row_25,25/);
    assert.match(csvRange.output, /35: row_34,34/);
    assert.doesNotMatch(csvRange.output, /CSV\/TSV preview capped/);

    // 4. Explicit max_lines <= 25 honored
    const csvMax10 = await executeCandidateTool({
      toolName: "read_file",
      args: { path: "big.csv", max_lines: 10 },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(csvMax10.ok, true);
    assert.match(csvMax10.output, /row_9,9/);
    assert.doesNotMatch(csvMax10.output, /row_10,10/);
    assert.ok(csvMax10.output.includes("[CSV/TSV preview capped at 10 of 60 lines"));

    // 5. max_lines > 25 still capped at 25
    const csvMax50 = await executeCandidateTool({
      toolName: "read_file",
      args: { path: "big.csv", max_lines: 50 },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(csvMax50.ok, true);
    assert.doesNotMatch(csvMax50.output, /row_25,25/);
    assert.ok(csvMax50.output.includes("[CSV/TSV preview capped at 25 of 60 lines"));

    // 6. Small CSV (<= 25 lines) is not capped
    const smallRes = await executeCandidateTool({
      toolName: "read_file",
      args: { path: "small.csv" },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(smallRes.ok, true);
    assert.match(smallRes.output, /small_9,9/);
    assert.doesNotMatch(smallRes.output, /CSV\/TSV preview capped/);

    // 7. Non-CSV file remains uncapped
    const mdRes = await executeCandidateTool({
      toolName: "read_file",
      args: { path: "notes.md" },
      workspacePath: ws,
      outputDir: out,
      pythonTimeoutMs: 10_000,
    });
    assert.equal(mdRes.ok, true);
    assert.match(mdRes.output, /Line 1/);
    assert.match(mdRes.output, /Line 60/);
    assert.doesNotMatch(mdRes.output, /CSV\/TSV preview capped/);

    // 8. write_artifact tool definition warns against duplicating final markdown answer
    const writeTool = CANDIDATE_TOOL_DEFINITIONS.find((t) => t.name === "write_artifact");
    assert.ok(writeTool);
    assert.match(writeTool.description, /Do NOT duplicate your final markdown answer/i);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("v1.0 defaults: maxToolTurns=4, 24576 maxTokens, grounded+tools guidance, 16k/24k clipped excerpts with harness notice, and medium judge effort", async () => {
  const dataDir = mkTmp("arena-iter5-");
  const store = new RunStore(dataDir);
  const origFetch = globalThis.fetch;
  try {
    assert.equal(DEFAULT_CONFIG.maxToolTurns, 4);
    assert.equal(DEFAULT_MAX_TOOL_TURNS, 4);
    assert.equal(loadConfig(dataDir).maxToolTurns, 4);
    for (const p of ["anthropic", "openai", "xai", "gemini"] as const) {
      assert.equal(DEFAULT_CONFIG.providers[p].maxTokens, 24576);
    }
    assert.equal(PEER_REACTION_SLICE_LIMIT, 16_000);
    assert.equal(JUDGE_CANDIDATE_SLICE_LIMIT, 24_000);
    assert.equal(JUDGE_REASONING_EFFORT, "medium");
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock", openai: "sk-oai-mock" });

    saveApiKeys(dataDir, { anthropic: "sk-ant-mock-key" });

    const { run } = await createArenaRun({
      dataDir,
      store,
      title: "Iter 5 Check",
      task: "Analyze data.",
      mode: "tools",
      rubric: [{ name: "Accuracy", description: "Exact figures" }],
      providers: ["anthropic", "openai"],
      includeNativeGemini: false,
    });

    const prompts = buildCandidatePrompts({ run, round: run.rounds[0], packedGrounding: "" });
    assert.match(prompts.systemPrompt, /ONE comprehensive run_python script/i);
    assert.match(prompts.systemPrompt, /use read_file \(not run_python\) for source code/i);
    assert.match(prompts.systemPrompt, /3 tool turns/i);
    assert.ok(
      prompts.systemPrompt.includes(
        "On tool-calling turns, emit ONLY the tool call—write zero draft prose, commentary, or preliminary tables until your final response turn."
      )
    );
    assert.match(prompts.systemPrompt, /audit integrity.*duplicate IDs\/rows.*date\/status shifts/i);
    assert.match(prompts.systemPrompt, /exact unrounded Python figures.*temporal correlation/i);
    assert.match(prompts.systemPrompt, /<=7,500 chars/);
    assert.match(prompts.systemPrompt, /Do NOT duplicate your final markdown report into write_artifact/i);
    assert.doesNotMatch(prompts.systemPrompt, /\b(arena|rubric|judge|competing)\b/i);

    const { run: groundedRun } = await createArenaRun({
      dataDir,
      store,
      title: "Grounded RFC Check",
      task: "Evaluate vendor contract.",
      mode: "grounded",
      rubric: [{ name: "TCO", description: "Exact math" }],
      providers: ["anthropic", "openai"],
      includeNativeGemini: false,
    });
    const groundedPrompts = buildCandidatePrompts({
      run: groundedRun,
      round: groundedRun.rounds[0],
      packedGrounding: "",
    });
    assert.match(groundedPrompts.systemPrompt, /<=10,000 chars/);
    assert.match(groundedPrompts.systemPrompt, /Alternatives Considered/);
    assert.doesNotMatch(groundedPrompts.systemPrompt, /\b(arena|rubric|judge|competing)\b/i);

    const customPrompts = buildCandidatePrompts({
      run,
      round: run.rounds[0],
      packedGrounding: "",
      maxToolTurns: 6,
    });
    assert.match(customPrompts.systemPrompt, /5 tool turns/i);

    // Populate long responses (>16k and >24k chars) and short response (<16k)
    const bodyA =
      "A".repeat(14_000) +
      "MARKER_14K" +
      "B".repeat(6_000) +
      "MARKER_20K" +
      "C".repeat(5_000) +
      "MARKER_25K";
    const bodyB = "D".repeat(12_000) + "PEER_12K";
    run.rounds[0].candidates[0].status = "completed";
    run.rounds[0].candidates[0].response = bodyA;
    run.rounds[0].candidates[1].status = "completed";
    run.rounds[0].candidates[1].response = bodyB;
    store.saveRun(run);

    const rxBlock = formatPeerReactionCandidatesBlock(run.rounds[0].candidates);
    assert.ok(rxBlock.includes("MARKER_14K"));
    assert.ok(rxBlock.includes("PEER_12K"));
    assert.ok(!rxBlock.includes("MARKER_20K"));
    assert.match(rxBlock, /\[clipped by harness at 16000 of \d+ chars/);
    // Candidate B (12,008 chars <= 16k) must NOT get a clipped notice
    // Candidates are delimited by nonce-tagged blocks; split on the closing tags.
    const rxSegments = rxBlock.split(/<\/response-[0-9a-f]+>/);
    assert.ok(rxSegments[0].includes("[clipped by harness"));
    assert.ok(!rxSegments[1].includes("[clipped by harness"));

    const judgeBlock = formatJudgeCandidatesBlock(run.rounds[0].candidates);
    assert.ok(judgeBlock.includes("MARKER_20K"));
    assert.ok(!judgeBlock.includes("MARKER_25K"));
    assert.match(judgeBlock, /\[clipped by harness at 24000 of \d+ chars/);

    let capturedBody: Record<string, unknown> | null = null;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                recommendedBaseLabel: "Candidate A",
                summary: "Solid.",
                convergenceNote: "Aligned.",
                candidateScores: [
                  { label: "Candidate A", scores: { c1: 5 }, strengths: ["Deep"], weaknesses: [] },
                  { label: "Candidate B", scores: { c1: 4 }, strengths: ["Clear"], weaknesses: [] },
                ],
                suggestedGrafts: [],
              }),
            },
          ],
          usage: { input_tokens: 100, output_tokens: 50 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    await executeCrossJudge({ dataDir, store, runId: run.id, judgeProvider: "anthropic" });
    assert.ok(capturedBody);
    const bodyObj = capturedBody as {
      output_config?: { effort?: string };
      messages?: Array<{ content?: string }>;
    };
    assert.equal(bodyObj.output_config?.effort, "medium");
    const promptSent = String(bodyObj.messages?.[0]?.content ?? "");
    assert.ok(promptSent.includes("MARKER_20K"));
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("OpenAI Responses injects wrap-up prompt on final tool-disabled turn and all 4 providers record turnMetrics", async () => {
  const dataDir = mkTmp("arena-turn-metrics-");
  const ws = mkTmp("arena-tm-ws-");
  const out = mkTmp("arena-tm-out-");
  const origFetch = globalThis.fetch;
  try {
    fs.writeFileSync(path.join(ws, "note.txt"), "hello", "utf8");
    saveApiKeys(dataDir, {
      anthropic: "sk-ant-mock",
      openai: "sk-oai-mock",
      xai: "sk-xai-mock",
      gemini: "gem-mock",
    });

    // 1. OpenAI Responses: 2 turns (turn 1 tool call, turn 2 toolsDisabled=true with wrap-up message + tool_choice="none")
    const oaiBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      oaiBodies.push(body);
      if (oaiBodies.length === 1) {
        return new Response(
          JSON.stringify({
            id: "resp_1",
            output: [
              { type: "function_call", call_id: "call_1", name: "inspect_workspace", arguments: "{}" },
            ],
            usage: {
              input_tokens: 110,
              output_tokens: 25,
              input_tokens_details: { cached_tokens: 30 },
              output_tokens_details: { reasoning_tokens: 12 },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          id: "resp_2",
          output: [
            { type: "message", content: [{ type: "output_text", text: "Final OpenAI answer." }] },
          ],
          usage: {
            input_tokens: 220,
            output_tokens: 80,
            input_tokens_details: { cached_tokens: 90 },
            output_tokens_details: { reasoning_tokens: 45 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const oaiRes = await runProviderCompletion({
      dataDir,
      provider: "openai",
      model: "gpt-6.2-sol",
      effort: "high",
      systemPrompt: "sys",
      userPrompt: "analyze",
      toolsEnabled: true,
      workspacePath: ws,
      outputDir: out,
      maxToolTurns: 2,
    });
    assert.equal(oaiRes.text, "Final OpenAI answer.");
    assert.equal(oaiBodies.length, 2);
    assert.equal(oaiBodies[1].tool_choice, "none");
    const turn2Input = oaiBodies[1].input as Array<{ type?: string; role?: string; content?: string }>;
    assert.ok(Array.isArray(turn2Input));
    assert.ok(
      turn2Input.some(
        (item) => item.role === "user" && typeof item.content === "string" && /tool-call limit/i.test(item.content)
      )
    );
    assert.equal(oaiRes.turnMetrics.length, 2);
    assert.deepEqual(
      oaiRes.turnMetrics.map((m) => ({
        turn: m.turn,
        effort: m.effort,
        in: m.inputTokens,
        out: m.outputTokens,
        reasoning: m.reasoningTokens,
        cacheRead: m.cacheReadTokens,
        toolCalls: m.toolCalls,
        toolsDisabled: m.toolsDisabled,
      })),
      [
        { turn: 1, effort: "low", in: 110, out: 25, reasoning: 12, cacheRead: 30, toolCalls: 1, toolsDisabled: false },
        { turn: 2, effort: "high", in: 220, out: 80, reasoning: 45, cacheRead: 90, toolCalls: 0, toolsDisabled: true },
      ]
    );
    assert.ok(oaiRes.turnMetrics.every((m) => m.latencyMs >= 0));

    // 2. Anthropic, xAI, and Gemini turnMetrics
    for (const provider of ["anthropic", "xai", "gemini"] as const) {
      let turnCall = 0;
      globalThis.fetch = (async () => {
        turnCall++;
        if (provider === "anthropic") {
          return new Response(
            JSON.stringify(
              turnCall === 1
                ? {
                    content: [{ type: "tool_use", id: "tu_1", name: "inspect_workspace", input: {} }],
                    usage: { input_tokens: 50, cache_read_input_tokens: 20, cache_creation_input_tokens: 10, output_tokens: 15 },
                  }
                : {
                    content: [{ type: "text", text: "Anthropic done." }],
                    usage: { input_tokens: 90, cache_read_input_tokens: 70, output_tokens: 40 },
                  }
            ),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (provider === "xai") {
          return new Response(
            JSON.stringify(
              turnCall === 1
                ? {
                    choices: [{ message: { content: null, tool_calls: [{ id: "tc_1", type: "function", function: { name: "inspect_workspace", arguments: "{}" } }] } }],
                    usage: {
                      prompt_tokens: 60,
                      completion_tokens: 12,
                      prompt_tokens_details: { cached_tokens: 15 },
                      completion_tokens_details: { reasoning_tokens: 8 },
                    },
                  }
                : {
                    choices: [{ message: { content: "xAI done." } }],
                    usage: {
                      prompt_tokens: 100,
                      completion_tokens: 35,
                      completion_tokens_details: { reasoning_tokens: 14 },
                    },
                  }
            ),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify(
            turnCall === 1
              ? {
                  candidates: [{ content: { parts: [{ functionCall: { name: "inspect_workspace", args: {} } }] } }],
                  usageMetadata: { promptTokenCount: 70, cachedContentTokenCount: 25, candidatesTokenCount: 18, thoughtsTokenCount: 7 },
                }
              : {
                  candidates: [{ content: { parts: [{ text: "Gemini done." }] } }],
                  usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 50, candidatesTokenCount: 45, thoughtsTokenCount: 20 },
                }
          ),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof fetch;

      const res = await runProviderCompletion({
        dataDir,
        provider,
        model: provider === "anthropic" ? "claude-opus-5-5" : provider === "xai" ? "grok-4.7" : "gemini-4-neon",
        effort: "high",
        systemPrompt: "sys",
        userPrompt: "analyze",
        toolsEnabled: true,
        workspacePath: ws,
        outputDir: out,
        maxToolTurns: 2,
      });
      assert.equal(res.turnMetrics.length, 2, `${provider} should have 2 turnMetrics`);
      assert.equal(res.turnMetrics[0].turn, 1);
      assert.equal(res.turnMetrics[0].toolCalls, 1);
      assert.equal(res.turnMetrics[0].toolsDisabled, false);
      assert.equal(res.turnMetrics[1].turn, 2);
      assert.equal(res.turnMetrics[1].effort, "high");
      assert.equal(res.turnMetrics[1].toolCalls, 0);
      assert.equal(res.turnMetrics[1].toolsDisabled, true);
      if (provider === "anthropic") {
        assert.equal(res.turnMetrics[0].cacheReadTokens, 20);
        assert.equal(res.turnMetrics[0].cacheCreateTokens, 10);
        assert.equal(res.turnMetrics[1].cacheReadTokens, 70);
        assert.equal(res.turnMetrics[1].cacheCreateTokens, 0);
      } else if (provider === "xai") {
        assert.equal(res.turnMetrics[0].reasoningTokens, 8);
        assert.equal(res.turnMetrics[0].cacheReadTokens, 15);
        assert.equal(res.turnMetrics[1].reasoningTokens, 14);
        assert.equal(res.turnMetrics[1].cacheReadTokens, 0);
      } else {
        assert.equal(res.turnMetrics[0].reasoningTokens, 7);
        assert.equal(res.turnMetrics[0].cacheReadTokens, 25);
        assert.equal(res.turnMetrics[1].reasoningTokens, 20);
        assert.equal(res.turnMetrics[1].cacheReadTokens, 50);
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});
