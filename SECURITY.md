# Security Policy

## Reporting a vulnerability

Please report vulnerabilities privately using GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. Please do not open a public issue for security problems.

## Trust model

Model candidates get read-only access to the workspace you point the plugin at, plus a sandboxed Python runner that can write only to its own output directory. The task and the contents of the files you select are sent to the vendor APIs you have configured (Anthropic, OpenAI, xAI and optionally Google), so do not use it on data you cannot share with them. When you explicitly enable the **Exa Web Search** toggle in Settings *and* opt a run in via `web_search: true`, candidate search queries and allowed public URLs are also sent to Exa (`https://api.exa.ai`); `run_python` remains strictly network-denied, is omitted on web-only runs, and `web_get_contents` is restricted to URLs returned by `web_search` or present in the brief whenever a local workspace is attached. API keys (including `EXA_API_KEY`) are stored locally in a `.env` file with `0600` permissions in the plugin data directory, entered only through the side pane, and are never exposed to the model. Reports about sandbox escapes, path traversal, key exposure, or prompt-injection paths that lead to file writes outside the output directory are especially welcome.
