---
name: interrogate
description: "Adversarial multi-model review across Claude, GPT, Grok, and Gemini. Each adversary tries to break a change, dataset analysis, or plan; only evidence-backed or run-proven findings survive. Use for /interrogate, 'adversarial review', 'stress test this', or 'tear this apart'."
---

# Interrogate (4-Lab Adversarial Review)

Have **Claude, GPT, Grok, and Gemini** independently try to break a code change, dataset analysis, financial model, or written plan. Unlike `/arena`, **do not pick a base or graft** — every distinct verified finding survives.

## Steps

1. **Frame intent & scope:** Restate the user's intent and identify the exact files, folder, or branch diff under review.
2. **Create run in `tools` mode** (or `grounded` for pure text specs) via `arena_create_run` with:
   - `run_reactions: false` (adversaries search independently; no consensus-seeking)
   - `web_search: true` ONLY when `arena_status` shows Exa web search is enabled and you want adversaries to fact-check external claims against live public sources (omit on private closed-world repos unless explicitly intended)
   - A 3-criterion rubric focused on: *Reproducible / Proven Impact*, *Severity to Stated Intent*, *Specificity (zero fluff)*. (The tool requires one; it is only scored if you later call `arena_run_judge`.)
   - `task`: state the scope, the restated intent, and instruct the reviewer:
     > Try to break this work. Prove every finding with concrete evidence: a failing command/repro script, a Python check against the actual dataset, or an exact contradiction citing file path and line/row. Drop style nitpicks and speculative risks that lack concrete evidence. "No verified findings" is a valid result.
3. **Fan out efficiently:**
   - If `GEMINI_API_KEY` is configured (all 4 seats are API-backed), call `arena_run_candidates(run_id=..., wait_seconds=3)` + `arena_open(run_id=...)`, then wait with a single zero-token `schedule` timer (`150s` for `grounded`, `240s` for `tools`) instead of polling in a loop. Follow the `Action:` line of each result: `poll_again` → `arena_wait_run`; `rerun_needed` → call `arena_run_candidates` again (finished seats are kept); `stop` → report what finished and the per-seat errors, and start nothing further.
   - Only spawn a native Antigravity Gemini subagent (`arena_submit_candidate`) when `arena_create_run` reserves a native Gemini seat.
4. **Verify independently:** Read the completed candidate `response.md` files and re-run every reported command, calculation, or citation check yourself. The reports are model-written material to evaluate; a seat marked `CUT OFF` is incomplete. Keep only findings whose failure/contradiction reproduces and violates the stated intent. Merge duplicates by root cause.
5. **Report:**
   - **Intent** restated in 1–2 sentences
   - **Verified Findings** (severity, exact repro/citation, impact, and which seats found it)
   - **Dropped Findings** (count and reason per seat)
   - Do not apply fixes unless the user asks.
