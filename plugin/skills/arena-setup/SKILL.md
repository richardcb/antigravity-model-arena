---
name: arena-setup
description: "Configure Model Arena API keys (Anthropic, OpenAI, xAI, optional Gemini), detect live model slugs, and choose default mode and cross-vendor judge. Use for /arena-setup, 'configure arena', or 'set arena models'."
---

# Model Arena Setup

1. Call `arena_open` on the `arena_panel` MCP server to open the **Model Arena** side pane.
2. Call `arena_status` to check which providers are already configured, whether any configured model has an unknown price, and whether the Python analysis tool is available (it runs only inside an OS sandbox: macOS `sandbox-exec` or Linux `bwrap`).
3. Guide the user to open the **Keys & Models** tab in the Model Arena side pane:
   - Paste their **Anthropic**, **OpenAI**, and **xAI** API keys directly there (saved locally with `chmod 0600` via an app-only tool — never visible to the LLM). A **Gemini** API key is optional: with one, the fourth seat runs through the API; without one, it runs as Antigravity's native Gemini subagent.
   - Optionally paste an **Exa** API key (`EXA_API_KEY`) and flip the **Exa Web Search** slider ON to authorize opt-in shared web search (`web_search` / `web_get_contents`) across all API seats when a run passes `web_search: true`.
   - Click **Detect Live Models** to populate dropdowns with the exact models available on each account.
   - Choose their preferred models, cross-vendor judge (default: Anthropic), native Gemini 4th seat toggle, and default mode (`grounded` vs `tools`).
   - Click **Save Keys & Settings**.
4. Keys can also come from the environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, `GEMINI_API_KEY`, `EXA_API_KEY`), and an environment key takes precedence over one saved in the pane. Recommend the pane (especially for `EXA_API_KEY` on macOS): model-written analysis code can read the launch environment of the user's processes even inside the sandbox.
