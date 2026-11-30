# Model Arena — Native Antigravity Multi-Model Plugin

Race **4 frontier model labs** natively inside Google Antigravity — **Claude** (Anthropic), **GPT** (OpenAI), **Grok** (xAI), and **Gemini** (native Antigravity subagent) — across both **technical work** and **knowledge work** (local folders of PDFs, Word docs, Excel spreadsheets, CSVs, JSON datasets, notes, or code — no git required).

Combines the best of:
- **`pstack` `/arena`**: hidden 3–6 criterion rubric, blinded seats (`Candidate A–D`), cross-vendor judge, pick-base + hand-graft + verify.
- **`mumo`**: blinded cross-model typed peer reactions (`KEEP` / `EXPLORE` / `CHALLENGE` / `CORE` / `SHIFT`) grouped into **Contested → Open → Pivotal → Kept**, plus multi-round steering.
- **Antigravity MCP App**: interactive side-pane & sidebar UI themed natively to Antigravity, with blind-mode reveal toggle, click-to-open artifacts, and app-only API key storage (the LLM never sees your keys).

## Quick Start

1. Open the **Model Arena** side pane from Antigravity's `+` menu (or left sidebar), or run `/arena-setup` in chat.
2. Open the **Keys & Models** tab, paste your **Anthropic**, **OpenAI**, and **xAI** API keys, click **Detect Live Models**, pick your preferred models, and click **Save Keys & Settings**.
   - Keys are saved to `${PLUGIN_DATA}/.env` (`chmod 0600`) via an app-only tool (`visibility: ["app"]`) that the model cannot call or read.
3. In any workspace or folder, say:
   - *"Arena this design"* (Grounded Mode — packs selected files into context)
   - *"Run a Model Arena in tools mode on the datasets and docs in this folder"* (Read-Only Folder/Dataset Tool Loop with sandboxed Python analysis)
   - *"Interrogate this analysis / branch"* (`/interrogate` — 4-lab adversarial review where only proven/evidence-backed findings survive)

## Development

```bash
npm run build           # Compile server (tsc) + single-file MCP App UI (vite)
npm test                # Run unit & sandbox tests
npm run install-plugin  # Rebuild and sync into ~/.gemini/config/plugins/arena
```
