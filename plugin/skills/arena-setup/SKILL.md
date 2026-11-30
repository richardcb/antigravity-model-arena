---
name: arena-setup
description: "Configure Model Arena API keys (Anthropic, OpenAI, xAI), detect live model slugs, and choose default mode and cross-vendor judge. Use for /arena-setup, 'configure arena', or 'set arena models'."
---

# Model Arena Setup

1. Call `arena_open` on the `arena_panel` MCP server to open the **Model Arena** side pane.
2. Call `arena_status` to check which providers are already configured.
3. Guide the user to open the **Keys & Models** tab in the Model Arena side pane:
   - Paste their **Anthropic**, **OpenAI**, and **xAI** API keys directly there (saved locally with `chmod 0600` via an app-only tool — never visible to the LLM).
   - Click **Detect Live Models** to populate dropdowns with the exact models available on each account.
   - Choose their preferred models, cross-vendor judge (default: Anthropic), native Gemini 4th seat toggle, and default mode (`grounded` vs `tools`).
   - Click **Save Keys & Settings**.
4. Remind the user that they can also export `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and `XAI_API_KEY` in their environment if preferred.
