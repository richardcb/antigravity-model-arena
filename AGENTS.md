# AGENTS.md — Model Arena (`antigravity-model-arena`)

This guide helps human contributors and AI agents quickly understand what **Model Arena** does, how the repository is structured, which invariants are load-bearing, and how to build, test, and evaluate changes safely.

---

## 1. Project Purpose

**Model Arena** is a native **Google Antigravity** plugin (MCP stdio server + interactive MCP App side pane + Antigravity skills) that races **four frontier model labs in parallel** on the exact same task:

- **Anthropic** (Claude)
- **OpenAI** (GPT)
- **xAI** (Grok)
- **Google** (Gemini — via `GEMINI_API_KEY` API seat, or automatically falling back to Antigravity's native Gemini subagent when no Gemini API key is configured)

It is designed for **both technical work** (security/concurrency code audits, production outage triage, SQL/ETL debugging, architecture RFCs) and **knowledge work** (local folders of PDFs, Word `.docx`, Excel `.xlsx`, CSV/TSV, JSON/JSONL, and Markdown — **no git repository required**).

### Core Workflow & Design Lineage

The system combines three mechanics into one end-to-end pipeline:

1. **Blinded Parallel Racing (`pstack` `/arena` lineage):**
   - Candidates receive an identical, **organic** task prompt with zero mention of arenas, judging, rubrics, or other models.
   - Seats are cryptographically shuffled (`crypto.randomInt`) and assigned blinded labels (`Candidate A`–`D`).
   - A 3–6 criterion grading rubric is stored on the run and withheld from candidates.
2. **Blinded Cross-Model Peer Reactions (`mumo` lineage):**
   - Completed seats critique the *other* blinded candidates via typed reactions (`CHALLENGE`, `EXPLORE`, `CORE`, `SHIFT`, `KEEP`) anchored to verbatim quotes.
   - Reactions are clustered into a **Claim Map** ordered `Contested → Open → Pivotal → Kept` (`buildClaimMap`).
   - Supports multi-round steering (`arena_append_round`) that forwards user-selected snippets into Round 2+.
3. **Blinded Cross-Vendor Rubric Judging + Interactive MCP App Side Pane:**
   - A non-Gemini judge (`anthropic`, `openai`, or `xai`) scores every candidate criterion-by-criterion (1–5), enforces score-vs-base consistency (`resolveRecommendedBaseLabel`), and proposes concrete grafts from losing seats.
   - The side pane (`ui://arena/app.html`) renders live race lanes, blind-mode reveal toggle, claim map, candidate deliverables, and an **app-only** Settings tab where API keys are saved without ever being exposed to the LLM.

Two primary user workflows ship as skills under `plugin/skills/`:
- **`/arena`** — Convergent synthesis: race → peer reactions → cross-vendor judge → pick base + hand-graft best ideas + verify.
- **`/interrogate`** — Adversarial review (`run_reactions: false`): each lab independently tries to break a change, dataset, or plan; only reproduced / evidence-backed findings survive.
- **`/arena-setup`** — Opens the side pane and guides API key + model configuration.

---

## 2. Repository Map

Start with `src/shared/types.ts` and `src/server/index.ts`, then dive into `orchestration.ts`, `providers.ts`, and `workspace-tools.ts`.

```text
.
├── AGENTS.md                        # This repository guide for agents & humans
├── CLAUDE.md                        # Entry pointer for Claude agents (references AGENTS.md)
├── README.md                        # User-facing overview & quick start
├── SECURITY.md                      # Vulnerability reporting + trust model
├── .github/workflows/ci.yml         # macOS CI: build, test, UI typecheck
├── package.json                     # ESM TypeScript project, scripts; runtime deps are only the MCP SDK + zod
├── tsconfig.server.json             # Compiles src/{server,shared,tests} -> dist/ (NodeNext / ES2022)
├── tsconfig.ui.json                 # `npm run typecheck:ui` (Vite does not type-check)
├── vite.config.ts                   # Bundles src/ui/ -> single-file dist/ui/index.html
├── scripts/
│   └── install-plugin.mjs           # Copies plugin/ + dist/ and runs `npm ci --omit=dev` in the target (default ~/.gemini/config/plugins/arena; override with ARENA_PLUGIN_DIR / --target); `--uninstall` removes it
├── plugin/                          # Antigravity plugin manifest & skills
│   ├── plugin.json                  # Plugin metadata & suggested prompts
│   ├── mcp_config.json              # Launches `node ${PLUGIN_ROOT}/dist/server/index.js --data_dir=${PLUGIN_DATA}`
│   ├── assets/logo.svg
│   └── skills/
│       ├── arena/SKILL.md           # 6-phase /arena coordinator workflow
│       ├── interrogate/SKILL.md     # Adversarial /interrogate workflow
│       └── arena-setup/SKILL.md     # Key/model setup workflow
├── src/
│   ├── shared/
│   │   ├── types.ts                 # All shared interfaces: ArenaRun, ArenaRound, CandidateResult, PeerReaction, ClaimMapEntry, JudgeVerdict, ArenaConfig, telemetry types
│   │   ├── ui-view.ts               # Pure side-pane view: renderApp(state, nowMs, deps) -> HTML string, payload normalisation, esc(), chat-message builders. No DOM or host imports, so node:test can drive it
│   │   └── ui-markdown.ts           # marked (GFM) + DOMPurify allowlist for model-written markdown
│   ├── server/
│   │   ├── index.ts                 # MCP stdio server: registers ui://arena/app.html, 14 LLM tools (arena_*), 8 app-only tools (app_*), in-flight background job tracker, blinded run summaries
│   │   ├── orchestration.ts         # Run lifecycle, leak-free prompt builder, parallel candidate fan-out, peer reactions + claim map, cross-vendor judge + verdict validation, stage dedupe/resume/cancel, multi-round steering, JSON extraction
│   │   ├── providers.ts             # Direct fetch() clients for Anthropic Messages, OpenAI Responses, xAI Chat Completions, Gemini generateContent; tool loops, SSE streaming for final/grounded turns, retry policy, normalised finish reasons, adaptive turn effort, Anthropic prompt caching, same-family model fallback
│   │   ├── workspace-tools.ts       # Read-only candidate tools (inspect_workspace, list_files, read_file, search_files, run_python, write_artifact), selectCandidateToolDefinitions, symlink-safe path guards, PDF/DOCX/XLSX/CSV/JSONL extractors, 40/60 middle compaction, Python wrapper
│   │   ├── exa.ts                   # Opt-in shared Exa REST client (web_search, web_get_contents), process-wide concurrency semaphore, per-seat budget & allowlist, SSRF/URL validation, nonce prompt-injection framing, cost accounting
│   │   ├── sandbox.ts               # The security boundary: Seatbelt profile + bubblewrap args, fail-closed policy, Python interpreter probe, secret redaction
│   │   ├── config.ts                # DEFAULT_CONFIG, dated exact-ID price table (PRICES_AS_OF, lookupModelPrice), mode-0600 .env key storage, config validation/sanitization
│   │   └── storage.ts               # RunStore: path-traversal-guarded run dirs, isolated candidate outputDirs, atomic temp-file-rename run.json persistence
│   ├── ui/
│   │   ├── index.html               # Minimal shell bundled into dist/ui/index.html via vite-plugin-singlefile
│   │   ├── main.ts                  # MCP App client (@modelcontextprotocol/ext-apps): state, host bridge and event wiring only; assigns renderApp() output to #root; 10Hz race telemetry; 1.8s polling while a run is active
│   │   └── styles.css               # Antigravity-themed side-pane styles
│   └── tests/                       # node:test files, run as compiled `dist/tests/*.test.js`; one file per area
│       ├── sandbox.test.ts          # Red-team regressions: reads of keys/rubric/peer drafts, network, fork/exec, symlink + FIFO writes, fail-closed
│       ├── trust.test.ts            # Forged judge blocks, incomplete verdicts, double billing, empty/cut-off answers, interrupted runs, round-2 prompts
│       ├── server-blinding.test.ts  # What the coordinator sees through LLM-visible tools while a run is blinded; cancel; restart recovery
│       ├── pricing.test.ts          # Exact-ID price lookup, cached-input prices, unknown-model flag
│       ├── ui-*.test.ts             # Side pane: pure renderApp() tests and "wired" tests that run the real main.ts in jsdom against a fake host (ui-harness.ts, ui-fixtures.ts)
│       └── ...                      # arena, judge, reactions, orchestration-server, exa, providers-audit, providers-hardening, providers-streaming, turn-effort, anthropic-cache, config-storage, workspace-tools
├── fixtures/                        # Offline benchmark workspaces for evaluating arena changes
│   ├── BENCHMARK_SPEC.md            # Ground-truth traps, hidden rubrics, and organic prompts (NEVER expose to candidates!)
│   ├── q4-expansion/                # Quantitative revenue/unit-economics knowledge-work benchmark
│   ├── tech-codebase-audit/         # Non-Python TypeScript security & concurrency code audit benchmark
│   ├── knowledge-vendor-rfc/        # Multi-doc enterprise SaaS contract/TCO grounded-mode benchmark
│   ├── tech-incident-triage/        # Production SEV-1 outage triage (CSV + JSONL + YAML) benchmark
│   └── tech-data-pipeline/          # Mixed SQL/CSV/JSON ETL revenue reconciliation benchmark
├── tuning-log.tsv                   # Empirical record of 14 iterative harness-tuning runs on q4-expansion
└── generalization-log.tsv           # Cross-domain validation & v1.0 hardening benchmark runs across fixtures 1–4
```

---

## 3. Architecture & Runtime Data Flow

### Execution Modes

| Mode | When to use | Candidate context |
|---|---|---|
| `grounded` | Specs, RFCs, memos, architecture reviews, small fixed file sets | `packGroundingFiles()` extracts text from text/code/CSV/JSON/PDF/DOCX/XLSX (up to 32k chars/file, 120k total) into `grounding.txt` and injects `<file>` blocks into the prompt. Single turn (`maxTurns = 1`). |
| `tools` | Large folders, multi-file codebases, CSV/JSON/Excel datasets | Candidates run a multi-turn tool loop (`maxToolTurns = 4`, plus at most `+1` recovery turn if `run_python` fails on a non-final turn) with read-only access to `workspacePath` and write access only to their isolated `outputDir`. |

### MCP Tool Surface (`src/server/index.ts`)

- **14 LLM-visible tools:**
  - Lifecycle: `arena_create_run`, `arena_run_candidates`, `arena_wait_run`, `arena_run_pipeline`, `arena_submit_candidate`, `arena_run_reactions`, `arena_submit_reactions`, `arena_run_judge`, `arena_cancel_run`, `arena_append_round`
  - Inspection / UI: `arena_open` (side-pane entrypoint), `arena_status`, `arena_get_run` (compact summary by default; `include_full_responses` opt-in), `arena_list_runs`
  - Every model-calling stage (candidates, pipeline, reactions, judge) runs as a tracked background job (`inflightJobs`) with a bounded `wait_seconds` (max 45s), and answers with an `Action:` line (`proceed`, `poll_again`, `wait_timer`, `submit_native`, `rerun_needed`, `stop`) that the skills key off.
  - Their `structuredContent` is only `{ activeRunId, refresh }`. The pane loads run data through `app_get_state`.
- **8 App-only tools (`_meta: { ui: { visibility: ["app"] } }` — invisible to the LLM):**
  - `app_get_state`, `app_toggle_reveal`, `app_save_keys`, `app_save_config`, `app_detect_models`, `app_run_reactions`, `app_run_judge`, `app_cancel_run`

### Runtime Storage Layout (`${PLUGIN_DATA}` / `--data_dir`)

Defaults to `~/.gemini/config/plugin-data/arena` (overridable via `--data_dir`, `ARENA_DATA_DIR`, or `PLUGIN_DATA`):

```text
${PLUGIN_DATA}/
├── .env                         # API keys (chmod 0600, written only by app_save_keys)
├── config.json                  # Sanitized ArenaConfig (models, efforts, enabled flags, defaults)
└── runs/
    └── <slug>-<6hex>/
        ├── run.json             # Atomic-renamed ArenaRun state (rounds, telemetry, claimMap, judgeVerdict)
        ├── grounding.txt        # Packed grounding files (grounded mode)
        ├── candidates/
        │   └── candidate-a/     # Isolated writable OUTPUT_DIR for Round 1 (response.md + write_artifact outputs)
        └── round-2/
            └── candidate-a/     # Isolated writable OUTPUT_DIR for Round 2+
```

---

## 4. Load-Bearing Invariants & Hard-Won Design Decisions

Any recommendation or refactor should preserve these invariants (or explicitly justify changing them):

1. **Strict Blinding & Anti-Leakage:**
   - Candidate prompts (`buildCandidatePrompts`) must never contain rubric criteria, vendor names, seat labels, or meta-terms (`arena`, `judge`, `rubric`, `candidate`, `other models`). Round 2+ restates the original task and names prior work `Draft N`.
   - Seat labels (`Candidate A`–`D`) are randomly assigned via `crypto.randomInt`.
   - The cross-vendor judge is never `gemini` because the Antigravity coordinator itself runs on Gemini.
   - The coordinator is blind too: LLM-visible tool results carry no run object, and `summarizeRunForModel` omits per-seat cost and scrubs vendor/model names from errors (`scrubVendorNames`). Anything new you add to a tool result needs the same treatment. Two settings control blinding. `blindByDefault` sets `run.revealed` at creation, which is what the pane shows and what its Reveal button flips. `blindAssistant` (default on) keeps the coordinator blind whatever the pane shows; only with it off does the coordinator see models, and then only while `run.revealed` is true (`isBlindToAssistant` in `index.ts`).
   - `findMetaTerms` warns when the task text contains comparison words. `ARENA` in capitals is exempt (it is an agency's name); `arena` and `Arena` are not.
   - `fixtures/BENCHMARK_SPEC.md` contains planted ground-truth answers and rubrics — never pass it to candidates.
2. **Secret Isolation:**
   - API keys are stored in `${PLUGIN_DATA}/.env` (`chmod 0600`) via `app_save_keys` (`visibility: ["app"]`) or read from environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, `GEMINI_API_KEY`, `EXA_API_KEY`). No LLM-visible tool ever reads, echoes, or accepts raw API keys.
   - The plugin data directory is a protected path: sandboxed code cannot read it, `packGroundingFiles` refuses files inside it, known key values (including `EXA_API_KEY`) are redacted from tool output (`redactSecrets`), and `exa.ts` directly scrubs `EXA_API_KEY` from upstream HTTP error bodies.
   - **Shared Opt-In Exa Web Search (`src/server/exa.ts`):** Disabled globally by default (`exaEnabled: false`) and opt-in per run (`web_search: true` in `tools` mode). All API seats share identical neutral `web_search` / `web_get_contents` tools (zero mention of "Exa"). Web-only runs (`workspacePath === null && webSearch === true`) omit `run_python`. Hybrid runs (`workspacePath !== null && webSearch === true`) restrict `web_get_contents` to URLs returned by `web_search` in that seat's session or seeded from the task/reference text, and cap search queries at 300 chars. Exa outputs are budgeted `<= 14,500` chars before wrapping in per-call `<web_results_${nonce}>` tags with all `web_results_*` tokens scrubbed. Server-verified `retrievedUrls` (without raw untrusted titles) are surfaced outside untrusted blocks to Peer Reactions and the Judge; total Exa failure triggers a visible warning in `summarizeRunForModel` and the side-pane Overview.
3. **Candidate Code Runs Only Inside an OS Sandbox (`src/server/sandbox.ts`):**
   - Threat model: a candidate that was prompt-injected by a document in the workspace. `src/tests/sandbox.test.ts` holds the reproductions; keep them green.
   - **macOS Seatbelt** (`buildSeatbeltProfile`): denies network, fork, exec outside the Python install, signals and Mach lookups, all writes outside `OUTPUT_DIR`, and `file-read-data` under `/Users`, `/Volumes`, temp dirs and the data directory. Re-allowed: the workspace, the Python install, `OUTPUT_DIR`. Later rules win, so the order of the rules is load-bearing.
   - **Linux bubblewrap** (`buildBwrapArgs`): allowlisted read-only binds (system dirs, Python install, workspace), `OUTPUT_DIR` read-write, `--unshare-all`. Written by inspection; not yet run on Linux.
   - **No sandbox available** (Windows, missing `sandbox-exec`/`bwrap`): `run_python` refuses to run unless the user sets `allowUnsandboxedPython: true`. Keep it fail-closed.
   - The Python wrapper's `builtins.open` guard and audit hook give the model clear errors; Python code can disable them, so they are a usability layer and never the boundary.
   - The server itself must not trust `OUTPUT_DIR`: write there only through `writeFileExclusive` (unlink + `O_EXCL | O_NOFOLLOW`), and read workspace files only after `assertRegularFile`.
   - Document extractors run through the same sandbox with a minimal environment and an empty working directory.
   - `assertWithinRoot()` uses `lstatSync` + `realpathSync` across every path segment to block traversal and symlink escapes (including dangling symlinks).
   - Known gap: on macOS, sandboxed code can read other same-user processes' launch environment through `sysctl(KERN_PROCARGS2)`; no Seatbelt rule tried blocks it.
4. **Empirical Tuning Lessons (see `tuning-log.tsv` & `generalization-log.tsv`):**
   - **Don't push a giant preflight brief into Turn 0** (Iter 1 regressed +32% time / +17% cost); instead provide `inspect_workspace` as tool #1 (Iter 4).
   - **Don't lock all tool turns to `low` effort or force synthesis immediately after Turn 2 Python** (Iter 6 & Iter 9 dropped quality sharply when models discovered anomalies on T2 and needed T3 to recompute). Keep `resolveToolTurnEffort`: `low` for early discovery (`turn <= 2` before successful Python), `medium` after successful Python or `turn >= 3` with tools enabled, and full `baseEffort` on the final `toolsDisabled` turn.
   - **Keep `maxToolTurns = 4` + conditional `+1` recovery turn** (`shouldGrantToolRecoveryTurn`) only when `run_python` fails on a non-final turn.
   - **Anthropic prompt caching (`anthropic-cache.test.ts`):** Total `cache_control` breakpoints must stay `<= 4` (`tools[last]` + `system` + sliding window of `<= 2` message breakpoints). Gate message breakpoints on `writeEffort === readEffort` and strip `cache_control` on the final `toolsDisabled` turn (`prepareAnthropicTurnMessages`) to avoid unrecouped cache-write surcharges.
   - **Provider-specific quirks already encoded & tested:**
     - **xAI (`grok-4.7`):** `resolveGroundedEffort` steps `high → medium` in grounded mode to avoid 300s+ single-turn timeouts; tool-calling assistant messages echo `content: null`.
     - **OpenAI Responses API (`/v1/responses`):** `text.format.type = "json_object"` rejects requests unless the literal word `"json"` appears in `input` (`ensureJsonKeywordInInput`).
     - **Google Gemini:** `mode: "ANY"` and `4096` `maxOutputTokens` cap apply **only** on Turn 1 initial discovery (`resolveGeminiToolConfig` / `resolveGeminiTurnMaxOutputTokens`), switching to default `AUTO` from Turn 2 onward so non-Python code/doc workspaces don't get trapped; `filterGeminiToolTurnParts` preserves `functionCall`, `thought`, and `thoughtSignature` while stripping noisy draft narration.
     - **Review clipping & tool compaction:** `compactMiddleWithStats` keeps ~40% head / ~60% tail (`RUN_PYTHON_STDOUT_CAP = 10_000`, `PROVIDER_TOOL_OUTPUT_CAP = 16_000`). Peer reaction and judge excerpts use `16_000` / `24_000` char caps with an explicit `[clipped by harness ...]` notice so reviewers do not falsely accuse candidates of truncation.
     - **Streaming:** only the final tools-disabled turn and grounded candidate calls stream (`requestProviderTurn`), with a 90s idle timeout in place of the total timeout. A protocol-shaped stream failure falls back once to the plain request and turns streaming off for that provider for the process; `ARENA_DISABLE_STREAMING=1` turns it off everywhere. JSON-mode calls and tool turns never stream. Event shapes are verified against mocked SSE only. While a seat's answer streams, `onTextProgress` feeds an in-memory map (`getSeatProgress`), which `app_get_state` returns as `liveProgress` so the pane's lane reads "writing · N chars"; it is never written to `run.json`.
     - **Retries (`fetchWithTransientRetry`):** a network error is retried only if the attempt lasted under 10s (a long request that drops was probably billed); `Retry-After` is honoured up to 60s; 429/5xx back off about 2s, 8s, 20s; the caller's signal ends any wait.
     - **Finish reasons:** every loop reports `finishReason` (`stop`, `length`, `tool_use`, `blocked`, `malformed`, `other`). Tool calls from a `length` response and tool arguments that are not valid JSON are answered with an error result and never executed.
     - **Model fallback:** only before any tool has run, only within the same model family, never to a pricier model; otherwise the seat fails naming the missing model. `fallbackFrom` records a substitution.
     - **Anthropic effort `none` (`resolveAnthropicReasoningParams`):** omitting `thinking` leaves adaptive thinking on at high effort on current models, so `none` maps to `between_tools` on `claude-sonnet-5-5`, `disabled` where that is accepted, and effort `low` where thinking cannot be turned off. `temperature` is sent only to models that accept it.
     - **Failures carry spend:** loops throw `ProviderRunError` with `partialUsage`, which orchestration bills to the failed seat.
     - **Fast sibling routing with fallback:** Peer reactions route to fast same-vendor siblings (`resolveReactionTarget`) and Anthropic judging routes to `claude-sonnet-5-5` at `medium` effort (`resolveJudgeTarget`), automatically falling back to the primary configured model on API or JSON-parse failure.

5. **Results Must Be Trustworthy:**
   - Candidate text is untrusted input to the reviewers. Reaction and judge prompts wrap it with `wrapUntrustedBlock` (a tag carrying a per-prompt random nonce) and `untrustedBlockRules`; route any new model-written text into those prompts the same way.
   - A judge verdict is stored only if `validateJudgeScores` passes (a 1–5 score for every completed seat on every criterion). On failure the judge retries once, then records `judgeError`. Scores are never invented.
   - Stages are idempotent (`runStageOnce`): a duplicate call joins the running stage, `executeApiCandidates` re-runs only unfinished seats, and reviews made stale by a re-run seat are cleared. Spend on replaced or failed work stays in the total (`discardedStageUsage`).
   - A reaction quote is checked against the answer it cites (`isVerbatimQuote`): markdown marks, bullets, quote-mark style and elided words do not count as differences, anything else is shown as the reviewer's paraphrase. `buildClaimMap` files reactions under one claim when they target the same seat and one quote contains the other.
   - Re-running reactions keeps the existing verdict, which the judge scored with the earlier claim map in its prompt. `isVerdictOlderThanReactions` (verdict `createdAt` before the round's `reactionsCompletedAt`) makes the pane and `summarizeRunForModel` say so; the judge card's Re-run refreshes it.
   - Claim ids (`claim_N`) and graft numbers are list positions, so they name different text after a re-run. The pane unticks any checked item whose text changed (`dropStaleSelections`).
   - An empty answer is a failed seat; an answer cut off at the output limit is `truncated` and flagged to reviewers. Run status `error` means fewer than two usable answers; `interrupted` means the owning server process died (`markInterruptedRuns`).

---

## 5. Development, Build & Test Commands

Requires **Node.js 22+** (uses native `fetch`, `AbortSignal.any`, `AbortSignal.timeout`, and `node:test`) and **Python 3** (for `run_python` and PDF/DOCX/XLSX extraction; optional packages `pypdf`, `python-docx`, `openpyxl`).

```bash
npm install               # Install dev/runtime dependencies
npm run build:server      # Compile src/{server,shared,tests} -> dist/ via tsc
npm run build:ui          # Bundle src/ui -> single-file dist/ui/index.html via Vite
npm run build             # Run both build:server and build:ui
npm test                  # Run every dist/tests/*.test.js (server, sandbox and jsdom UI tests)
npm run typecheck:ui      # Type-check src/ui (the Vite build does not)
npm run install-plugin    # Rebuild and install into ~/.gemini/config/plugins/arena (the user's live install)
npm run uninstall-plugin  # Remove the installed plugin; keys and runs in the data dir are kept
```

> **Important:** `npm test` executes compiled JavaScript in `dist/tests/*.test.js`. Always run `npm run build:server` (or `npm run build`) after editing TypeScript files before running `npm test`.

---

## 6. Open Problems

Known gaps, most consequential first. Each is a real limitation today, not a style preference.

- **Changes since the last live benchmark are unvalidated against real vendors.** The sandbox, trust, server, pane and provider changes are covered by mocked tests only. Run each fixture once (see `tuning-log.tsv` for the baseline) before trusting cost, latency or quality numbers.
- **Linux sandbox is untested** (`buildBwrapArgs` in `sandbox.ts`), and CI runs on macOS only.
- **macOS: same-user process environments are readable from the sandbox** via `sysctl(KERN_PROCARGS2)`. Keys saved through the pane are safe; keys passed as environment variables are not.
- **`OUTPUT_DIR` sits inside the data directory**, so its path shows the words `arena` and `candidate` to model-written code. Moving it needs a copy-back step that treats the directory as hostile.
- **Tuning decisions rest on single runs.** Every KEEP/REVERT in `tuning-log.tsv` is n=1 on one fixture, with noted variance of 150s+ on one seat. Repeat runs before changing the invariants in section 4.4.
- **Two server processes sharing one data directory** (two Antigravity windows) interleave read-modify-write cycles on `run.json`. Within one process the cycles are synchronous and safe.
- **No retention**: run directories accumulate forever; `run.json` is rewritten in full on every turn.
- **Judge sees no source material**: evidence and citation criteria are scored on plausibility, because `grounding.txt` is not passed to the judge (it would roughly double judge cost).
- **`/interrogate` has no findings view**: the pane's Claim Map is empty when reactions are off, and the coordinator merges findings by reading four full reports.
- **Pane**: only the latest round is shown, there is no export or compare view, and light host themes have no tuned palette. A seat's lane shows "thinking" until its answer starts streaming; tool turns and non-streamed turns report no finer progress.
- **Prompt-cache hits on OpenAI and Gemini are unmeasured.** Stored runs showed zero cache hits on their multi-turn calls, worth roughly 7–10% of run cost. Candidate calls now send OpenAI a hashed `prompt_cache_key` per run and seat (a documented Responses API parameter), but OpenAI's guide says GPT-5.6 and later route caches automatically, so it may change nothing on current models. Check `cacheReadTokens` in the seat's `turnMetrics` on a live tools-mode run before counting on a saving. Nothing has been tried for Gemini.
- **`providers.ts`** still has four near-duplicate provider loops.
