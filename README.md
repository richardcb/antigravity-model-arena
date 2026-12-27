# Model Arena

Model Arena is a plugin for Google Antigravity that gives the same task to four frontier model labs at once (Anthropic, OpenAI, xAI and Google), then helps you compare what came back. The answers are blinded, so you see "Candidate A" to "Candidate D" rather than vendor names. The labs then critique each other's work, and a judge from a different vendor scores every answer against a hidden rubric.

It works on code and on knowledge work: a folder of PDFs, Word documents, spreadsheets, CSV or JSON files, or notes. You do not need a git repository.

## Prerequisites

- Google Antigravity
- Node.js 22 or newer
- Python 3, used for the sandboxed analysis runner and for reading documents
- Optional Python packages for document extraction: `pypdf` (PDF), `python-docx` (Word), `openpyxl` (Excel)
- API keys for Anthropic, OpenAI and xAI, and optionally Google Gemini and Exa (for opt-in shared web search)

Without a Gemini API key, the fourth seat runs as Antigravity's own native Gemini subagent. With a Gemini key configured and enabled, Gemini runs through the API like the other three.

## Install

```bash
git clone https://github.com/richardcb/antigravity-model-arena.git
cd antigravity-model-arena
npm install
npm run install-plugin
```

Then restart Antigravity.

`npm run install-plugin` builds the project and copies it to `~/.gemini/config/plugins/arena`, with its own production dependencies, so the clone can be moved or deleted afterwards. To install somewhere else, set `ARENA_PLUGIN_DIR` or pass `--target <dir>` to `node scripts/install-plugin.mjs`. The installer checks your Node version and warns about any missing optional Python packages, printing the `pip` command to fix it.

To remove the plugin:

```bash
npm run uninstall-plugin
```

This deletes the plugin directory only. Your API keys, settings and past runs live in the data directory (`~/.gemini/config/plugin-data/arena` by default) and are left in place; delete that directory yourself if you want them gone.

## Setup

1. In Antigravity, open the Model Arena side pane (or run `/arena-setup` in chat).
2. Open the **Keys & Models** tab and paste your API keys.
3. Click **Detect Live Models** to list the models your accounts can use, choose the ones you want, and click **Save Keys & Settings**.

xAI is switched off by default; turn it on with its toggle in the same tab. Keys are saved locally by the side pane itself, so the chat model never sees them. You can also provide them as environment variables: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, `GEMINI_API_KEY`, `EXA_API_KEY`.

**Optional shared web search (Exa):** Off by default. To allow runs to opt into live web research (`web_search` and `web_get_contents` shared identically across all API seats), add an Exa API key and turn on the **Exa Web Search** toggle in **Keys & Models**. Even with the toggle on, runs stay closed-world unless `web_search: true` is explicitly passed (`tools` mode).

## Workflows

| Command | What it does | Example prompt |
|---|---|---|
| `/arena` | Races the seats on your task, runs blinded peer reactions, has a cross-vendor judge score the results, then you pick a base answer and graft in the best ideas from the others. | "Arena this design doc: which approach to the migration is safest?" |
| `/interrogate` | Adversarial review. Each lab independently tries to break a change, dataset or plan; only findings backed by evidence or a reproduction survive. | "Interrogate this analysis of the Q4 numbers." |
| `/arena-setup` | Opens the side pane and walks you through keys and models. | "Open Model Arena settings." |

Each run uses one of two modes:

| Mode | Use it for | How candidates see your files |
|---|---|---|
| `grounded` | Specs, memos, RFCs, small fixed sets of files | Selected files are extracted to text and placed in the prompt; one turn each. |
| `tools` | Large folders, codebases, spreadsheets and datasets | Candidates explore the folder with read-only tools and can run Python for analysis, for several turns. |

The side pane shows each seat's progress live (including when it starts writing its answer), the claim map of agreements and disagreements, each candidate's deliverable, and a toggle to reveal which vendor wrote which answer.

Blinding has two switches in **Keys & Models**. **Blind seats in this pane by default** decides whether a new run opens with the models hidden from you. **Keep the chat assistant blind** (on by default) means the Antigravity agent that merges the answers only ever sees "Candidate A" to "Candidate D", even after you reveal the models in the pane; turn it off if you want the agent to see whatever the pane shows.

## Cost and time

With the default models, a four-seat run in this repository's benchmark logs (`tuning-log.tsv`, `generalization-log.tsv`) cost roughly $0.60 to $1.15 and took about 2.5 to 4.5 minutes, including peer reactions and judging. Your numbers depend on the size of your files and the models you choose. The cost shown in the app is an estimate computed locally from a price table dated 2026-11-30 (`PRICES_AS_OF` in `src/server/config.ts`); vendor prices change, and models missing from the table are priced with a generic default. Check your vendor dashboards for actual charges.

## Privacy and data handling

The task text and the contents of any files you point Model Arena at are sent to each configured vendor's API (Anthropic, OpenAI, xAI, and Google if you use a Gemini key). When you explicitly enable **Exa Web Search** in Settings *and* opt a run in with `web_search: true`, candidate search queries and allowed public URLs are also sent to Exa (`https://api.exa.ai`). Nothing is sent anywhere else. Runs, settings and keys are stored on your machine in the plugin data directory. Do not point it at material you are not allowed to share with those vendors.

## Sandbox

Candidates get read-only access to the folder you choose and can write only to their own output directory. The Python analysis tool runs model-written code, so it only runs inside an operating-system sandbox:

| Platform | Sandbox | Python analysis tool |
|---|---|---|
| macOS | `sandbox-exec` (built in) | Available |
| Linux | `bwrap` (install the `bubblewrap` package) | Available once `bwrap` is installed. The Linux profile has not yet been exercised in testing. |
| Windows | None | Disabled. Candidates can still read and search files. |

Inside the sandbox, code can read the workspace and its own output directory, has no network access, cannot start other programs, and cannot read file contents or directory listings in your home directory, your saved API keys, or other seats' work. (It can still test whether a given path exists.) `arena_status` reports the current state.

To run the tool on a platform with no sandbox, set `"allowUnsandboxedPython": true` in `config.json` in the plugin data directory. Model-written code then runs with your full user permissions, so only do this for folders you trust completely.

One known limit on macOS: sandboxed code can still read the launch environment of your other processes. If you put API keys in environment variables rather than saving them in the side pane, a prompt-injected model could print them into its answer. It has no network access to send them anywhere else. Saving keys in the pane avoids this.

## Advanced settings

These are at the bottom of **Keys & Models** in the side pane (and in `config.json` in the plugin data directory). Both are off by default.

| Setting | Effect |
|---|---|
| **Stop the last seat after** (`"stragglerGraceSeconds": 30`) | Once every other API seat has finished, the last seat gets this many seconds and is then stopped, so a run is not held to its slowest model. In the benchmark logs the slowest seat finished about 90 seconds after the others on average. The trade-off is losing that seat's answer. Needs three or more API seats. |
| **Run Python without a sandbox** (`"allowUnsandboxedPython": true`) | Lets the Python analysis tool run where no OS sandbox exists. The switch is disabled on a computer that has one. See [Sandbox](#sandbox) before enabling it. |

Each seat also has a fixed deadline (6 minutes in grounded mode, 10 in tools mode), and you can stop a run at any time with **Stop run** in the side pane or by asking the agent to cancel it.

Long answers are streamed from the vendors so a slow model is not cut off by a request timeout. If a vendor's stream misbehaves, the plugin falls back to a normal request on its own; to turn streaming off entirely, start Antigravity with the environment variable `ARENA_DISABLE_STREAMING=1`.

## Troubleshooting

- **A seat says the key is missing.** Open the **Keys & Models** tab (or run `/arena-setup`) and add the key, or export the matching environment variable. Also check that the provider is enabled there.
- **A seat failed or timed out.** The other seats still complete and the run continues. Re-run, or choose a faster model or lower effort for that provider in **Keys & Models**.
- **Document extraction says a Python package is missing.** Install it: `python3 -m pip install pypdf python-docx openpyxl`.
- **Where is my run data?** In `~/.gemini/config/plugin-data/arena/runs/` by default, one directory per run. Override the location with `ARENA_DATA_DIR`, `PLUGIN_DATA` or the `--data_dir` server argument.

## Development

```bash
npm install
npm run build           # compile the server (tsc) and the single-file side pane UI (vite)
npm test                # run the tests against the compiled output in dist/
npm run typecheck:ui    # type-check src/ui
```

Run `npm run build` before `npm test`, since the tests execute the compiled files. `AGENTS.md` describes the architecture and the design decisions to preserve. `fixtures/` holds offline benchmark workspaces; `fixtures/BENCHMARK_SPEC.md` contains the answer keys, so never show it to a model you are evaluating.

## License

MIT — see [LICENSE](./LICENSE).
