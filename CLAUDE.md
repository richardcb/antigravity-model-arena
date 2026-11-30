# CLAUDE.md

@AGENTS.md

## Quick Reminders for Claude

- Read [AGENTS.md](./AGENTS.md) first for the full repository map, architecture, tuning history, and load-bearing invariants.
- Always run `npm run build:server && npm test` (or `npm run build && npm test` if touching `src/ui/`) to verify changes — `npm test` runs against compiled `dist/tests/*.test.js`.
- Never expose `fixtures/BENCHMARK_SPEC.md` to candidate models if running live Arena evaluations.
- Never commit `.env` files, real API keys, `dist/`, or `node_modules/`.
