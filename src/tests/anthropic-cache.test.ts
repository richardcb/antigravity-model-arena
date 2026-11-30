import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveApiKeys } from "../server/config.js";
import {
  applyAnthropicMessageCacheBreakpoint,
  prepareAnthropicTurnMessages,
  runProviderCompletion,
  toAnthropicTools,
  type AnthropicMessage,
} from "../server/providers.js";
import { CANDIDATE_TOOL_DEFINITIONS } from "../server/workspace-tools.js";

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

test("toAnthropicTools attaches cache_control only to the last tool definition", () => {
  assert.deepEqual(toAnthropicTools([]), []);

  const mapped = toAnthropicTools(CANDIDATE_TOOL_DEFINITIONS);
  assert.equal(mapped.length, CANDIDATE_TOOL_DEFINITIONS.length);
  for (let i = 0; i < mapped.length - 1; i++) {
    assert.equal(mapped[i].cache_control, undefined, `tool ${mapped[i].name} should not have cache_control`);
  }
  assert.deepEqual(mapped[mapped.length - 1].cache_control, { type: "ephemeral" });
});

test("applyAnthropicMessageCacheBreakpoint maintains <=2 message breakpoints, gates on canReuseCache, and skips when turn+2 >= maxTurns", () => {
  const messages: AnthropicMessage[] = [{ role: "user", content: "start" }];

  // 6-turn budget: T1, T2, T3 attach breakpoints (sliding window of 2); T4 (4+2 >= 6) skips.
  const t1Results: Array<Record<string, unknown>> = [
    { type: "tool_result", tool_use_id: "1a", content: "a" },
    { type: "tool_result", tool_use_id: "1b", content: "b" },
  ];
  applyAnthropicMessageCacheBreakpoint(messages, t1Results, 1, 6);
  assert.equal(t1Results[0].cache_control, undefined);
  assert.deepEqual(t1Results[1].cache_control, { type: "ephemeral" });
  messages.push({ role: "assistant", content: [] }, { role: "user", content: t1Results });

  // T2 -> preserves T1 breakpoint and adds T2 breakpoint (total 2 in messages)
  const t2Results: Array<Record<string, unknown>> = [{ type: "tool_result", tool_use_id: "2", content: "c" }];
  applyAnthropicMessageCacheBreakpoint(messages, t2Results, 2, 6);
  assert.deepEqual(t1Results[1].cache_control, { type: "ephemeral" });
  assert.deepEqual(t2Results[0].cache_control, { type: "ephemeral" });
  messages.push({ role: "assistant", content: [] }, { role: "user", content: t2Results });

  // canReuseCache=false -> skips without pruning existing breakpoints
  const skippedResults: Array<Record<string, unknown>> = [{ type: "tool_result", tool_use_id: "skip", content: "x" }];
  applyAnthropicMessageCacheBreakpoint(messages, skippedResults, 3, 6, 2, false);
  assert.equal(skippedResults[0].cache_control, undefined);
  assert.equal(countCacheBreakpoints(messages), 2);

  // T3 -> prunes only oldest (T1), preserves T2, adds T3 (still 2 in messages)
  const t3Results: Array<Record<string, unknown>> = [{ type: "tool_result", tool_use_id: "3", content: "d" }];
  applyAnthropicMessageCacheBreakpoint(messages, t3Results, 3, 6);
  assert.equal(t1Results[1].cache_control, undefined);
  assert.deepEqual(t2Results[0].cache_control, { type: "ephemeral" });
  assert.deepEqual(t3Results[0].cache_control, { type: "ephemeral" });
  messages.push({ role: "assistant", content: [] }, { role: "user", content: t3Results });

  // T4 (4+2 >= 6, reading turn would be final toolsDisabled turn 6) -> skips, keeps T2 & T3 intact
  const t4Results: Array<Record<string, unknown>> = [{ type: "tool_result", tool_use_id: "4", content: "e" }];
  applyAnthropicMessageCacheBreakpoint(messages, t4Results, 4, 6);
  assert.equal(t4Results[0].cache_control, undefined);
  assert.deepEqual(t2Results[0].cache_control, { type: "ephemeral" });
  assert.deepEqual(t3Results[0].cache_control, { type: "ephemeral" });
  assert.equal(countCacheBreakpoints(messages), 2);
});

test("prepareAnthropicTurnMessages strips cache_control and appends wrap-up prompt without mutating prior messages", () => {
  const cachedBlock: Record<string, unknown> = {
    type: "tool_result",
    tool_use_id: "tu_2",
    content: "ok",
    cache_control: { type: "ephemeral" },
  };
  const finalUserContent: Array<Record<string, unknown>> = [
    { type: "tool_result", tool_use_id: "tu_3", content: "latest", cache_control: { type: "ephemeral" } },
  ];
  const messages: AnthropicMessage[] = [
    { role: "user", content: "prompt" },
    { role: "assistant", content: [{ type: "tool_use", id: "tu_2", name: "list_files", input: {} }] },
    { role: "user", content: [cachedBlock] },
    { role: "assistant", content: [{ type: "tool_use", id: "tu_3", name: "read_file", input: { path: "a" } }] },
    { role: "user", content: finalUserContent },
  ];

  assert.equal(prepareAnthropicTurnMessages(messages, false), messages);

  const wrapped = prepareAnthropicTurnMessages(messages, true);
  assert.notEqual(wrapped, messages);
  assert.equal(finalUserContent.length, 1);
  assert.deepEqual(cachedBlock.cache_control, { type: "ephemeral" });
  assert.deepEqual(finalUserContent[0].cache_control, { type: "ephemeral" });
  assert.equal(countCacheBreakpoints(wrapped), 0);

  const wrappedLastContent = wrapped[wrapped.length - 1].content as Array<Record<string, unknown>>;
  assert.equal(wrappedLastContent.length, 2);
  assert.equal(wrappedLastContent[0].cache_control, undefined);
  assert.equal(wrappedLastContent[1].type, "text");
  assert.match(String(wrappedLastContent[1].text), /tool-call limit/i);

  // Also wraps string content cleanly without mutating the original message
  const strMessages: AnthropicMessage[] = [{ role: "user", content: "initial prompt" }];
  const strWrapped = prepareAnthropicTurnMessages(strMessages, true);
  assert.equal(strMessages[0].content, "initial prompt");
  assert.deepEqual((strWrapped[0].content as Array<Record<string, unknown>>)[0], {
    type: "text",
    text: "initial prompt",
  });
  assert.equal((strWrapped[0].content as Array<Record<string, unknown>>).length, 2);
});

test("4-turn adaptive high Anthropic run skips unwinnable T2->T4 message cache write and strips T4 message cache_control", async () => {
  const dataDir = mkTmp("arena-ant-cache-data-");
  const ws = mkTmp("arena-ant-cache-ws-");
  const out = mkTmp("arena-ant-cache-out-");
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
            content: [{ type: "tool_use", id: "tu_1", name: "inspect_workspace", input: {} }],
            usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 20, output_tokens: 20 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (turn === 2) {
        return new Response(
          JSON.stringify({
            content: [{ type: "tool_use", id: "tu_2", name: "run_python", input: { code: "print(42)" } }],
            usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 20, output_tokens: 20 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (turn === 3) {
        return new Response(
          JSON.stringify({
            content: [{ type: "tool_use", id: "tu_3", name: "write_artifact", input: { filename: "out.txt", content: "42" } }],
            usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 0, output_tokens: 20 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "Final cached answer." }],
          usage: { input_tokens: 120, cache_read_input_tokens: 200, cache_creation_input_tokens: 0, output_tokens: 30 },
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
      maxToolTurns: 4,
    });

    assert.equal(res.text, "Final cached answer.");
    assert.equal(bodies.length, 4);
    assert.deepEqual(
      res.turnMetrics.map((m) => m.effort),
      ["low", "low", "medium", "high"]
    );

    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i];
      const tools = b.tools as Array<Record<string, unknown>>;
      const isFinalToolsDisabled = i === bodies.length - 1;
      assert.equal(tools[0].cache_control, undefined);
      if (isFinalToolsDisabled) {
        assert.equal(countCacheBreakpoints(b.tools), 0);
        assert.equal(countCacheBreakpoints(b.system), 0);
      } else {
        assert.deepEqual(tools[tools.length - 1].cache_control, { type: "ephemeral" });
        assert.equal(countCacheBreakpoints(b.system), 1);
      }
      const total = countCacheBreakpoints({ tools: b.tools, system: b.system, messages: b.messages });
      assert.ok(total <= 4, `turn ${i + 1} exceeded 4 breakpoints: ${total}`);
    }

    // T1: 0 message breakpoints
    assert.equal(countCacheBreakpoints(bodies[0].messages), 0);
    // T2: 0 message breakpoints (T1->T3 skipped because T2 is low and T3 deterministically steps to medium)
    assert.equal(countCacheBreakpoints(bodies[1].messages), 0);
    // T3: 0 message breakpoints (T2->T4 skipped because T4 changes effort & disables tools)
    assert.equal(countCacheBreakpoints(bodies[2].messages), 0);
    // T4: 0 message breakpoints (stripped for toolsDisabled final turn), wrap-up appended
    const t4Messages = bodies[3].messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    assert.equal(countCacheBreakpoints(t4Messages), 0);
    assert.deepEqual(bodies[3].tool_choice, { type: "none" });
    const t4LastContent = t4Messages[t4Messages.length - 1].content;
    assert.equal(t4LastContent[0].type, "tool_result");
    assert.equal(t4LastContent[0].cache_control, undefined);
    assert.equal(t4LastContent[1].type, "text");
    assert.match(String(t4LastContent[1].text), /tool-call limit/i);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("5-turn adaptive high Anthropic run caches T3->T4 medium-effort turn pair and strips on T5", async () => {
  const dataDir = mkTmp("arena-ant-5turn-data-");
  const ws = mkTmp("arena-ant-5turn-ws-");
  const out = mkTmp("arena-ant-5turn-out-");
  const origFetch = globalThis.fetch;
  try {
    fs.writeFileSync(path.join(ws, "note.txt"), "hello", "utf8");
    saveApiKeys(dataDir, { anthropic: "sk-ant-mock" });

    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      const turn = bodies.length;
      if (turn <= 4) {
        return new Response(
          JSON.stringify({
            content: [{ type: "tool_use", id: `tu_${turn}`, name: "read_file", input: { path: "note.txt" } }],
            usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 10, output_tokens: 15 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "Done 5-turn non-Python." }],
          usage: { input_tokens: 100, cache_read_input_tokens: 150, cache_creation_input_tokens: 0, output_tokens: 25 },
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
      maxToolTurns: 5,
    });

    assert.equal(res.text, "Done 5-turn non-Python.");
    assert.deepEqual(
      res.turnMetrics.map((m) => m.effort),
      ["low", "low", "medium", "medium", "high"]
    );
    // T1: 0, T2: 0 (T2 low != T3 med), T3: 1 (T3 med === T4 med!), T4: 1 (T3->T5 skipped since T5 is toolsDisabled), T5: 0 (stripped)
    assert.equal(countCacheBreakpoints(bodies[0].messages), 0);
    assert.equal(countCacheBreakpoints(bodies[1].messages), 0);
    assert.equal(countCacheBreakpoints(bodies[2].messages), 1);
    assert.equal(countCacheBreakpoints(bodies[3].messages), 1);
    assert.equal(countCacheBreakpoints(bodies[4].messages), 0);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test("uniform low/none effort Anthropic run with maxTurns >= 4 still sets message breakpoints on T1/T2 and strips on final turn", async () => {
  for (const effort of ["low", "none"] as const) {
    const dataDir = mkTmp("arena-ant-uniform-data-");
    const ws = mkTmp("arena-ant-uniform-ws-");
    const out = mkTmp("arena-ant-uniform-out-");
    const origFetch = globalThis.fetch;
    try {
      fs.writeFileSync(path.join(ws, "note.txt"), "hello", "utf8");
      saveApiKeys(dataDir, { anthropic: "sk-ant-mock" });

      const bodies: Array<Record<string, unknown>> = [];
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        const turn = bodies.length;
        if (turn <= 4) {
          return new Response(
            JSON.stringify({
              content: [{ type: "tool_use", id: `tu_${turn}`, name: "inspect_workspace", input: {} }],
              usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 10, output_tokens: 15 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: `Done (${effort}).` }],
            usage: { input_tokens: 100, cache_read_input_tokens: 150, cache_creation_input_tokens: 0, output_tokens: 25 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof fetch;

      const res = await runProviderCompletion({
        dataDir,
        provider: "anthropic",
        model: "claude-opus-5-5",
        effort,
        systemPrompt: "sys",
        userPrompt: "analyze",
        toolsEnabled: true,
        workspacePath: ws,
        outputDir: out,
        maxToolTurns: 5,
      });

      assert.equal(res.text, `Done (${effort}).`);
      assert.equal(bodies.length, 5);
      assert.equal(countCacheBreakpoints(bodies[0].messages), 0);
      assert.equal(countCacheBreakpoints(bodies[1].messages), 1);
      assert.equal(countCacheBreakpoints(bodies[2].messages), 2);
      assert.equal(countCacheBreakpoints(bodies[3].messages), 2);
      // T1-T4 preserve system + tools breakpoints; T5 (toolsDisabled) strips all breakpoints across system, tools, and messages
      assert.equal(countCacheBreakpoints(bodies[3].system), 1);
      assert.equal(countCacheBreakpoints(bodies[3].tools), 1);
      assert.equal(countCacheBreakpoints(bodies[4].messages), 0);
      assert.equal(countCacheBreakpoints(bodies[4].system), 0);
      assert.equal(countCacheBreakpoints(bodies[4].tools), 0);
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
  }
});
