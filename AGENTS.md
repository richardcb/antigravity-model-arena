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
├── package.json                     # ESM TypeScript project, scripts, minimal deps (MCP SDK + zod)
├── tsconfig.server.json             # Compiles src/{server,shared,tests} -> dist/ (NodeNext / ES2022)
├── vite.config.ts                   # Bundles src/ui/ -> single-file dist/ui/index.html
├── scripts/
│   └── install-plugin.mjs           # Copies plugin/, dist/, package.json & symlinks node_modules to ~/.gemini/config/plugins/arena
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
│   │   └── types.ts                 # All shared interfaces: ArenaRun, ArenaRound, CandidateResult, PeerReaction, ClaimMapEntry, JudgeVerdict, ArenaConfig, telemetry types
│   ├── server/
│   │   ├── index.ts                 # MCP stdio server: registers ui://arena/app.html, 13 LLM tools (arena_*), 7 app-only tools (app_*), in-flight background job tracker
│   │   ├── orchestration.ts         # Run lifecycle, leak-free prompt builder, parallel candidate fan-out, peer reactions + claim map, cross-vendor judge + fallbacks, multi-round steering, JSON extraction
│   │   ├── providers.ts             # Direct fetch() clients for Anthropic Messages, OpenAI Responses, xAI Chat Completions, Gemini generateContent; tool loops, retries, adaptive turn effort, Anthropic prompt caching, 404 model fallback
│   │   ├── workspace-tools.ts       # Read-only candidate tools (inspect_workspace, list_files, read_file, search_files, run_python, write_artifact), symlink-safe path guards, PDF/DOCX/XLSX/CSV/JSONL extractors, 40/60 middle compaction, dual-layer Python sandbox
│   │   ├── config.ts                # DEFAULT_CONFIG, model price table, mode-0600 .env key storage, config validation/sanitization
│   │   └── storage.ts               # RunStore: path-traversal-guarded run dirs, isolated candidate outputDirs, atomic temp-file-rename run.json persistence
│   ├── ui/
│   │   ├── index.html               # Minimal shell bundled into dist/ui/index.html via vite-plugin-singlefile
│   │   ├── main.ts                  # Vanilla TS MCP App client (@modelcontextprotocol/ext-apps): Overview, Claim Map, Candidates, Settings tabs; 10Hz race telemetry; 1.8s polling; blind reveal; chat steering
│   │   └── styles.css               # Antigravity-themed side-pane styles
│   └── tests/                       # 9 Node test files (72 tests, `node --test dist/tests/*.test.js`)
│       ├── anthropic-cache.test.ts  # Sliding-window Anthropic cache_control breakpoints & T4 stripping
│       ├── arena.test.ts            # Core config, claim map, sandbox, blinding, v1.0 defaults, turnMetrics
│       ├── config-storage.test.ts   # RunStore path traversal, cost precision, config sanitization
│       ├── judge.test.ts            # Sonnet judge routing, Opus fallback, base-vs-score consistency
│       ├── orchestration-server.test.ts # Background job tracking, wait_seconds, error propagation, pipeline upgrade
│       ├── providers-hardening.test.ts  # Transient 429/5xx retry, Retry-After, JSON envelope errors, Responses API json keyword, timeouts
│       ├── reactions.test.ts        # Fast sibling reaction routing, fallback, partial failure tolerance, clipped excerpt notices
│       ├── turn-effort.test.ts      # Adaptive tool-turn effort, grounded xAI effort, Gemini mode=ANY/part filtering, +1 Python recovery turn, stopReason
│       └── workspace-tools.test.ts  # inspect_workspace, JSON/JSONL schema previews, compactMiddle, symlink escapes, Python sandbox escapes, DOCX/XLSX/CSV extraction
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

- **13 LLM-visible tools:**
  - Lifecycle: `arena_create_run`, `arena_run_candidates`, `arena_wait_run`, `arena_run_pipeline`, `arena_submit_candidate`, `arena_run_reactions`, `arena_submit_reactions`, `arena_run_judge`, `arena_append_round`
  - Inspection / UI: `arena_open` (side-pane entrypoint), `arena_status`, `arena_get_run` (compact summary by default; `include_full_responses` opt-in), `arena_list_runs`
  - Long-running candidate/pipeline jobs run in the background (`inflightJobs` map keyed by `${runId}:${roundIndex}`) with bounded `wait_seconds` (max 45s) so MCP tool calls never hit client timeouts.
- **7 App-only tools (`_meta: { ui: { visibility: ["app"] } }` — invisible to the LLM):**
  - `app_get_state`, `app_toggle_reveal`, `app_save_keys`, `app_save_config`, `app_detect_models`, `app_run_reactions`, `app_run_judge`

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
   - Candidate prompts (`buildCandidatePrompts`) must never contain rubric criteria, vendor names, or meta-terms (`arena`, `judge`, `rubric`, `candidate`, `other models`).
   - Seat labels (`Candidate A`–`D`) are randomly assigned via `crypto.randomInt`.
   - The cross-vendor judge is never `gemini` because the Antigravity coordinator itself runs on Gemini.
   - `fixtures/BENCHMARK_SPEC.md` contains planted ground-truth answers and rubrics — never pass it to candidates.
2. **Secret Isolation:**
   - API keys are stored in `${PLUGIN_DATA}/.env` (`chmod 0600`) via `app_save_keys` (`visibility: ["app"]`) or read from environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, `GEMINI_API_KEY`). No LLM-visible tool ever reads, echoes, or accepts raw API keys.
3. **Read-Only Workspace & Dual-Layer Python Sandbox (`src/server/workspace-tools.ts`):**
   - `assertWithinRoot()` uses `lstatSync` + `realpathSync` across every path segment to block traversal and symlink escapes (including dangling symlinks).
   - `run_python` runs in a stateless subprocess with `cwd = OUTPUT_DIR` and `WORKSPACE_DIR` read-only, guarded by:
     - **Layer 1 (OS):** macOS `/usr/bin/sandbox-exec` Seatbelt profile or Linux `bwrap` (`--ro-bind / / --bind OUTPUT_DIR OUTPUT_DIR`).
     - **Layer 2 (Python):** wrapper script replacing `builtins.open` and installing `sys.addaudithook` to block file writes, unlinks, renames, symlinks, subprocesses (`Popen`, `os.system`, `fork`, `exec`), and non-read-only `sqlite3.connect` outside `OUTPUT_DIR`.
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
     - **Fast sibling routing with fallback:** Peer reactions route to fast same-vendor siblings (`resolveReactionTarget`) and Anthropic judging routes to `claude-sonnet-5-5` at `medium` effort (`resolveJudgeTarget`), automatically falling back to the primary configured model on API or JSON-parse failure.

---

## 5. Development, Build & Test Commands

Requires **Node.js 22+** (uses native `fetch`, `AbortSignal.any`, `AbortSignal.timeout`, and `node:test`) and **Python 3** (for `run_python` and PDF/DOCX/XLSX extraction; optional packages `pypdf`, `python-docx`, `openpyxl`).

```bash
npm install             # Install dev/runtime dependencies
npm run build:server    # Compile src/{server,shared,tests} -> dist/ via tsc
npm run build:ui        # Bundle src/ui -> single-file dist/ui/index.html via Vite
npm run build           # Run both build:server and build:ui
npm test                # Run all 72 unit & sandbox tests (`node --test dist/tests/*.test.js`)
npm run install-plugin  # Rebuild and sync plugin into ~/.gemini/config/plugins/arena
```

> **Important:** `npm test` executes compiled JavaScript in `dist/tests/*.test.js`. Always run `npm run build:server` (or `npm run build`) after editing TypeScript files before running `npm test`.

---

## 6. High-Leverage Areas for Code Review & Recommendations

If you are auditing this repository to recommend improvements, here are the highest-signal areas to inspect:

- **Concurrency & state persistence (`src/server/storage.ts`, `src/server/orchestration.ts`):** `RunStore.saveRun` uses atomic rename, but parallel candidates (`Promise.all` + `onTurnProgress`) and concurrent UI actions (`app_toggle_reveal`) perform unsynchronized read-modify-write cycles on `run.json`.
- **Provider module structure & configuration (`src/server/providers.ts`, `src/server/config.ts`, `src/server/orchestration.ts`):** `providers.ts` is ~1,730 lines containing four provider loops with duplicated turn-loop scaffolding; fast reaction/judge sibling slugs and pricing tables are hardcoded rather than configurable or dynamically resolved.
- **MCP server job lifecycle (`src/server/index.ts`):** `arena_run_candidates` and `arena_run_pipeline` use `inflightJobs`, whereas `arena_run_reactions`, `arena_run_judge`, `app_run_reactions`, and `app_run_judge` execute synchronously; `inflightJobs` has no cancellation or persistence across server restarts.
- **Sandbox & security boundaries (`src/server/workspace-tools.ts`):** Network access inside `run_python` (macOS Seatbelt currently allows `default` except `file-write*`), Windows fallback (Layer 2 Python audit hook only), and `extractReadableFile` / `packGroundingFiles` limits & error handling.
- **UI architecture & safety (`src/ui/main.ts`):** ~1,750-line monolithic vanilla TS file using full `root.innerHTML` re-renders and regex markdown rendering; zero automated UI unit/DOM tests currently exist.
- **Observability, cost accuracy & test coverage (`src/tests/`):** 72 backend tests pass, including strong coverage of sandboxing, caching, retries, and effort routing, while UI rendering/state transitions, `executeFullPipeline` end-to-end orchestration, and multi-round steering have lighter or no automated coverage.
