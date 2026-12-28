# token-saver

**Automatically analyze your Copilot token usage, spot expensive vs. economical models, get smarter model recommendations, and stop accidental token burn with confirmation guardrails.**

`token-saver` reads your real GitHub Copilot usage habits to rank which models actually cost more or less per request, recommends more reasonable cheaper models so you save tokens while keeping solid results, and requires explicit user confirmation before continuing on an expensive model or starting a high-token task. It also trims bulky tool output via local MCP tools and tracks everything in a live local web dashboard.
<img width="1088" height="703" alt="image" src="https://github.com/user-attachments/assets/df80a9b1-60dd-4915-a8d3-849951f3f6a7" />


## Why token-saver

- **Automatic model cost analysis from real usage**: Computes each model's 30-day **Price (Cost / request)**—including input, output, cache reads, and cache writes—and classifies models into `pricey` (`> $0.10`), `medium` (`$0.02–$0.10`), and `cheap` (`< $0.02`) based on actual spend rather than model names.
- **Smarter, cheaper model recommendations**: Classifies every prompt locally (`0 ms`, `$0`) by task complexity and recommends a cost-effective model that fits the job, plus simulates Top 5 cheaper-substitute savings on your actual daily tasks.
- **Confirmation guardrails (`0` tokens wasted)**: Intercepts prompts *before* they hit the LLM and requires explicit confirmation when:
  - running on or requesting an **expensive model**;
  - starting a **high-token task** (repo-wide scans/refactors, large session/cache rebuilds, multi-agent batches) on an expensive model;
  - using an **overkill model** for a simple task.
- **Context-trimming MCP tools**: Keeps large command outputs (`> 4 KB`) and files (`> 16 KB`) out of the conversation window using a per-project SQLite FTS5 index (CJK & code-aware).
- **Live 5-tab local dashboard**: Monitor savings, daily spend, cheaper-substitute simulations, model price rankings, 24-hour conversation context growth, and daily habit suggestions in real time.
- **Local & zero external dependencies**: Runs on Node.js (`>= 22.13`) with built-in `node:sqlite`. User-level install applies automatically across all projects; all data stays under `~/.token-saver`.

## Features

### 1. Automatic Model Cost Analysis & Smart Routing

- **Data-driven price tiers**: Reads `~/.copilot/session-store.db` (read-only, refreshed every minute) to compute each model's real 30-day average billed cost per request (`Price(Cost / request)`):
  - `pricey`: `> $0.10 / request`
  - `medium`: `$0.02 – $0.10 / request`
  - `cheap`: `< $0.02 / request`
  - Economical models (such as `gpt-6.1-terra`) are recognized as `cheap` regardless of name. Models with no recorded spend fall back to the `claude-*` / `gpt-6.1+` name rule.
- **Zero-cost local prompt routing (`UserPromptSubmit`)**: Classifies each prompt locally into three tiers so subagents and daily work default to economical models:
  - `simple` (short lookups, status checks, copy tweaks, quick deploy/run/restart commands) → `kimi-k3.1-pro`
  - `standard` (routine feature work, bug fixes, UI, tests) → `gemini-4-neon`
  - `complex` (architecture, large refactors, concurrency/security debugging) → `gemini-4-neon`

You can customize the safe tier models in `~/.token-saver/config.json`:

```json
{
  "models": {
    "simple": "kimi-k3.1-pro",
    "standard": "gemini-4-neon",
    "complex": "gemini-4-neon"
  }
}
```

### 2. Confirmation Guardrails (`UserPromptSubmit` & `PreToolUse`)

Hooks enforce cost protection automatically before tokens are spent:

- **Expensive model confirmation**: Models classified as `pricey` (`Price(Cost / request) > $0.10`, or unpriced `claude-*` / `gpt-6.1+`) are never auto-selected—even if placed in `config.json`, the router falls back to a safe model. Prompts on or requesting an expensive model are blocked before hitting the LLM (`0` tokens spent) until you explicitly confirm.
- **High-token task confirmation**: Even after confirming an expensive model in a session, tasks involving large token consumption (repo-wide scans/refactors, large-scale session or cache rebuilds, multi-subagent batches) pause and require explicit re-confirmation before continuing.
- **Overkill-model protection**: When the active model exceeds what a `simple` task needs (e.g., running `gemini-4-neon` for a quick status check or deploy), `token-saver` blocks the prompt before sending and suggests a cheaper model (`kimi-k3.1-pro` or `gpt-6-luna`).
- **Subagent (`task`) protection**: Subagents requesting an expensive model trigger a `PreToolUse` `ask` confirmation.
- **How to confirm**: Prefix your prompt with `confirm use` to run it once on the current model, or reply `continue` to unlock the next prompt (Chinese confirmation phrases remain supported for backward compatibility).

### 3. Context-Trimming MCP Tools & Large-Read Interception

Four local MCP tools keep bulky logs, diffs, and large source files out of context while indexing full content in a searchable per-project SQLite FTS5 store (small outputs `<= 4 KB` and files `<= 16 KB` pass through verbatim):

| Tool | Behavior |
|---|---|
| `ts_run` | Runs code (`shell`, `python`, or `javascript`) in the project directory. Output `<= 4 KB` returns verbatim; longer output is indexed locally and returns only sections matching `intent` (or head & tail if `intent` is omitted). Optional `file` is passed as `$TS_FILE`. |
| `ts_read` | Reads a file. Files `<= 16 KB` return whole; larger files return a declaration/heading outline with line numbers, sections matching `query`, or an exact `start_line..end_line` range. |
| `ts_search` | Searches previously stored `ts_run` / `ts_read` output for the current project using BM25 ranking (supports multiple queries per call). |
| `ts_stats` | Reports total bytes produced vs. bytes sent to the model for the current project. |

A `PreToolUse` hook automatically intercepts whole-file reads or bare `cat` calls on files `> 16 KB` and points the agent to the exact `ts_read` / `ts_run` call instead. The most token-efficient pattern is to **print only the answer** in `ts_run` (e.g., `git log -5 --shortstat` instead of `git log -p -5`).

## Installation

Requires **Node.js 22.13** or later.

```sh
git clone https://github.com/anthony0982/token-saver.git
cd token-saver
npm link            # installs the `token-saver` CLI
token-saver setup   # registers MCP server, hooks, and global instructions
```

Restart VS Code (or start a new chat), then verify the installation:

```sh
token-saver doctor
```

Files written by `token-saver setup` (user-level only; existing files are backed up to `~/.token-saver/backups` before modification):

| File | Purpose |
|---|---|
| VS Code user `mcp.json` | Registers the `token-saver` MCP server (preserves existing servers) |
| `~/.copilot/hooks/token-saver-vscode.json`, `~/.copilot/hooks/token-saver.json` | `PreToolUse` and `UserPromptSubmit` hooks for VS Code and Copilot CLI |
| `~/.copilot/instructions/token-saver.instructions.md` | Global agent instructions |

To uninstall:

```sh
token-saver setup --remove   # keeps data in ~/.token-saver
npm unlink -g token-saver
```

## Live Web Report

Start the local dashboard:

```sh
token-saver report              # opens on http://localhost:4777/
token-saver report --port 5000  # custom port
```

Then open **`http://localhost:4777/`** in your browser.

- Updates **live every 2 seconds** via Server-Sent Events (`/api/stream`) without refreshing.
- Binds only to `127.0.0.1` and rejects non-localhost `Host` headers.
- Configure your context-token price once to display estimated dollar savings on the Savings Overview tab:

```sh
token-saver price 10 USD     # USD per million context tokens entering the window
token-saver price            # show current setting
```

### The 5 Report Tabs

The dashboard is organized into five tabs (persisted in the URL hash):

1. **Savings Overview (`#overview`)**
   - KPI cards for total & today's estimated money saved, tokens kept out of context, block ratio, and tool call count.
   - 14-day bar chart of daily estimated savings across all projects (requires `token-saver price`).
   - Per-project breakdown table showing saved tokens, byte reduction (`raw → sent`), tool usage, and last activity.

2. **Today's Spend & Alternatives (`#today`)**
   - Reads GitHub Copilot's local usage log (`~/.copilot/session-store.db`, read-only; 1 AI credit = `$0.01`).
   - **14-day actual spend chart**: Daily Copilot spend and request counts in local time.
   - **Today's breakdown**: Summary tables **by model** (flagging pricey models) and **by project**, plus a collapsible **session × model task breakdown**.
   - **Top 5 Cheaper-Substitute Analysis**: Simulates what your 5 highest-cost tasks today would have cost on cheaper safe models using your actual 30-day per-token rates (`input`, `cache_read`, `cache_write`, `output`), showing recommended substitutes, estimated savings, and warnings for oversized contexts or cache rewrites.

3. **Model Prices (`#prices`)**
   - Ranks every model in your usage log by **Price (Cost / request)**—total billed spend (input + output + cache reads + cache writes) divided by request count—alongside per-1M-token rates, request count, and total spend.
   - Tags each model as `pricey` (`> $0.10`), `medium` (`$0.02–$0.10`), or `cheap` (`< $0.02`). The router's expensive-model confirmation guardrails and substitute recommendations use this exact classification.

4. **Conversation Context (`#context`)**
   - Lists active conversations from the last 24 hours sorted by current context size.
   - Surfaces costs that tool-output trimming cannot eliminate: **per-request reread cost**, **post-pause cache rewrite cost**, total spend, cache-rewrite spend, and **estimated net compaction savings**.
   - Flags conversations over **200,000 tokens** as oversized—run `/compact` or open a new session to stop paying for full-history rereads and rewrites.

5. **Daily Habit Suggestions (`#habits`)**
   - Displays daily AI-generated usage-habit reports saved as Markdown under `~/.token-saver/habit-reports/YYYY-MM-DD.md`.
   - Switch between dates to review recurring cost patterns (cache-rewrite ratios, overkill model usage) and concrete model-selection advice.

## Benchmarks

Measured across 10 real-world inspection tasks on a multi-repo workspace, comparing raw command/file output dumped into context vs. going through `token-saver` (tokens counted with `o200k_base`, including model-emitted tool calls):

| Task | Raw tokens | token-saver | Saved |
|---|---:|---:|---:|
| Read a 212 KB source file to understand structure | 39,039 | 782 | 98.0% |
| `git log --stat -40` to locate a category of changes | 10,879 | 682 | 93.7% |
| Look up dependency versions in a 164 KB lockfile | 66,437 | 255 | 99.6% |
| List all files in a repository and summarize composition | 35,167 | 300 | 99.1% |
| Answer two questions across 26 docs (271 KB) | 70,530 | 2,050 | 97.1% |
| Repo-wide grep with per-file counts | 22,667 | 178 | 99.2% |
| `git log -p -5` asking what changed ※ | 56,980 | 662 | 98.8% |
| Find multi-version packages in a dependency tree | 9,192 | 445 | 95.2% |
| Small output: `git status` + last 5 commits | 123 | 130 | −5.7% |
| Small output: 3 commands totaling 4 KB | 1,135 | 1,142 | −0.6% |
| **Total** | **312,149** | **6,626** | **97.9%** |

Notes:
- These figures represent an upper bound against unrestrained raw reads; agents that already use targeted `grep` and line ranges save less.
- ※ Keyword-filtering a 232 KB diff with a natural-language `intent` returned irrelevant lines; printing the answer directly (`git log -5 --shortstat`, 708 bytes) is the right approach.
- Fixed overhead is ~385 tokens for the 4 tool definitions (typically cached) plus ~190 tokens for the instruction file.

Run the benchmark yourself:

```sh
node bench/bench.mjs bench/tasks.example.json --cwd <path-to-git-repo>
```

## Scope & Limitations

- **Applies to agent tool calls and prompt hooks only.** Inline completions and tool-less chats do not pass through `token-saver`, and it cannot rewrite conversation history itself.
- **Project directory resolution**: Uses `--workspace-folder` → MCP `roots` → server `cwd`, so missing host capabilities do not fail.
- **Not a security sandbox**: `ts_run` executes with your user permissions, same as a terminal tool.
- **`mcp.json` with comments** is not rewritten automatically; `setup` prints the snippet to add manually.
- Tested on macOS with Node.js 22+; Windows is untested.

## Development

```sh
npm test
```

## References

- [context-mode](https://github.com/mksglu/context-mode) — inspiration for the sandboxed execution, local indexing, and hook-interception layer (implemented independently).
