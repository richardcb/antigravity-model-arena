# CLAUDE.md

@AGENTS.md

## Quick Reminders for Claude

- Read [AGENTS.md](./AGENTS.md) first for the full repository map, architecture, tuning history, and load-bearing invariants.
- Always run `npm run build:server && npm test` to verify changes — `npm test` runs against compiled `dist/tests/*.test.js`. If touching `src/ui/` or `src/shared/ui-*.ts`, run `npm run build && npm run typecheck:ui && npm test`.
- Never run `npm run install-plugin` unasked: it overwrites the user's live Antigravity install.
- Never expose `fixtures/BENCHMARK_SPEC.md` to candidate models if running live Arena evaluations.
- Never commit `.env` files, real API keys, `dist/`, or `node_modules/`.
