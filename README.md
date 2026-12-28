# token-saver

Keep large tool output out of your VS Code AI agent's context, prevent accidental spending on expensive or overkill models, and monitor both token savings and real Copilot costs in a live local web dashboard.

- **Local & zero external dependencies**: Runs on Node.js (`>= 22.13`) with built-in `node:sqlite`. All data stays under `~/.token-saver`.
- **User-level install, automatic across all projects**: Configure once; every project gets its own isolated local FTS5 index.
- **Zero overhead on small outputs**: Command output `<= 4 KB` and file reads `<= 16 KB` are returned verbatim.
- **CJK & code-aware search**: Indexes CJK text with bigrams and splits camelCase / snake_case identifiers.
- **Model routing & cost protection**: Automatically classifies task complexity locally (`0 ms`, `$0`), blocks unconfirmed expensive-model and overkill-tier prompts before they hit the model (`0` tokens spent), and guards subagent model selection. Expensive models are identified by the actual prices in your usage log, not by name.
- **Live 4-tab web report**: Tracks tokens/money saved alongside actual GitHub Copilot spend, Top 5 cheaper-substitute simulations, 24-hour conversation context growth, and daily AI usage-habit advice.

Inspired by [context-mode](https://github.com/mksglu/context-mode) (sandboxed execution + local indexing + hook interception); implemented independently.

## Features

### 1. Context-Trimming MCP Tools

Four local MCP tools keep bulky logs, diffs, and large source files out of the conversation window while storing full content in a searchable per-project SQLite FTS5 index:

| Tool | Behavior |
|---|---|
| `ts_run` | Runs code (`shell`, `python`, or `javascript`) in the project directory. Output `<= 4 KB` returns verbatim; longer output is indexed locally and returns only sections matching `intent` (or head & tail if `intent` is omitted). Optional `file` is passed as `$TS_FILE`. |
| `ts_read` | Reads a file. Files `<= 16 KB` return whole; larger files return a declaration/heading outline with line numbers, sections matching `query`, or an exact `start_line..end_line` range. |
| `ts_search` | Searches previously stored `ts_run` / `ts_read` output for the current project using BM25 ranking (supports multiple queries per call). |
| `ts_stats` | Reports total bytes produced vs. bytes sent to the model for the current project. |

The most token-efficient pattern is to **print only the answer** in `ts_run` (e.g., `git log -5 --shortstat` instead of `git log -p -5`).

### 2. Hook Enforcement (`PreToolUse` & `UserPromptSubmit`)

Three layers work together:

1. **MCP tools** — give the agent a compact alternative to dumping raw files/command output.
2. **Global instructions** — instruct the agent to default to `ts_read` / `ts_run` for inspection and follow model-routing rules.
3. **Hooks** — enforce guardrails automatically:
   - **Large-read interception (`PreToolUse`)**: Blocks whole-file reads or bare `cat` calls on files `> 16 KB` and suggests the exact `ts_read` / `ts_run` call instead. Ranged reads, piped/filtered commands, and small files pass through untouched.
   - **Task-complexity model routing (`UserPromptSubmit`)**: Classifies each prompt locally into three tiers:
     - `simple` (short lookups, status checks, copy tweaks, quick deploy/run-on-phone/restart commands) → `kimi-k3.1-pro`
     - `standard` (routine feature work, bug fixes, UI, tests) → `gemini-4-neon`
     - `complex` (architecture, large refactors, concurrency/security debugging) → `gemini-4-neon`
   - **Expensive & overkill model protection**:
     - **Hard-expensive models (`Price(Cost / request) > $0.10`)**: Decided from the 30-day average billed cost per request (input + output + cache reads + cache writes) recorded in your local Copilot usage log (the same data as the report's **Model Prices** tab), refreshed every minute. `$0.02–$0.10` is `medium` and `< $0.02` is `cheap`, so cheap models such as `gpt-6.1-terra` are **not** expensive, regardless of their name; models with no recorded spend fall back to the `claude-*` / `gpt-6.1+` name rule. Expensive models are never auto-selected: even if configured in `~/.token-saver/config.json`, the router falls back to a safe model. Prompts on or requesting them are blocked before hitting the LLM (`0` token cost) until you explicitly confirm. High-token tasks (repo-wide scans/refactors, session/cache rebuilds) require re-confirmation.
     - **Overkill-tier models**: When the active model exceeds what a `simple` task needs (for example, running `gemini-4-neon` on a quick deploy or status check), `token-saver` blocks the prompt before sending and recommends a cheaper model (`kimi-k3.1-pro` or `gpt-6-luna`).
     - **How to confirm**: Prefix your prompt with `confirm use` to run it once on the current model, or reply `continue` to unlock the next prompt. Chinese confirmations remain supported for backward compatibility.
     - **Subagent (`task`) protection**: Subagents requesting an expensive model (by the same price-based rule) trigger a `PreToolUse` `ask` confirmation.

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

## How to View the Report

Start the local live dashboard:

```sh
token-saver report              # opens on http://localhost:4777/
token-saver report --port 5000  # custom port
```

Then open **`http://localhost:4777/`** in your browser.

- The page updates **live every 2 seconds** via Server-Sent Events (`/api/stream`) without refreshing.
- It binds only to `127.0.0.1` and rejects non-localhost `Host` headers.
- To see estimated dollar savings on the Savings Overview tab, configure your context-token price once:

```sh
token-saver price 10 USD     # USD per million context tokens entering the window
token-saver price            # show current setting
```

### Understanding the 4 Report Tabs

The dashboard is organized into four tabs (persisted in the URL hash so reloads keep your place):

1. **Savings Overview (`#overview`)**
   - KPI cards for total & today's estimated money saved, tokens kept out of context, block ratio, and tool call count.
   - 14-day bar chart of daily estimated savings across all projects (requires `token-saver price`).
   - Per-project breakdown table showing saved tokens, byte reduction (`raw → sent`), tool usage, and last activity.

2. **Today's Spend & Cheaper Alternatives (`#today`)**
   - Reads GitHub Copilot's local usage log (`~/.copilot/session-store.db`, read-only; 1 AI credit = `$0.01`).
   - **14-day actual spend chart**: Daily Copilot spend and request counts in local time.
   - **Today's breakdown**: Summary tables **by model** (flagging expensive models) and **by project**, plus a collapsible full **session × model task breakdown**.
   - **Top 5 Cheaper-Substitute Analysis**: Simulates what your 5 highest-cost items today would have cost on cheaper safe models (those not marked pricey in Model Prices) using actual per-token rates (`input`, `cache_read`, `cache_write`, `output`) logged in your local DB over the last 30 days—showing recommended substitutes, estimated savings, and warnings for oversized contexts or cache rewrites.
   - **Model Prices**: Ranks every model in your usage log by **Price(Cost / request)**—total billed spend (input + output + cache reads + cache writes) divided by request count—alongside per-1M-token rates, request count, and total spend. Models are tagged `pricey` (`> $0.10`), `medium` (`$0.02–$0.10`), or `cheap` (`< $0.02`); the router's expensive-model blocking and substitute recommendations use exactly this classification.

3. **Conversation Context (`#context`)**
   - Shows active conversations from the last 24 hours sorted by current context size.
   - Surfaces costs that tool-output trimming cannot eliminate: **per-request reread cost**, **post-pause cache rewrite cost**, total spend, cache-rewrite spend, and **estimated net compaction savings** (avoided reread/rewrite cost minus compaction call cost).
   - Flags conversations over **200,000 tokens** as oversized—run `/compact` or open a new session to stop paying for full-history rereads and rewrites.

4. **Daily Usage Habit Suggestions (`#habits`)**
   - Displays daily AI-generated usage habit analyses saved as Markdown under `~/.token-saver/habit-reports/YYYY-MM-DD.md`.
   - Switch between dates to review recurring cost patterns (e.g., cache-rewrite ratios, overkill model usage) and actionable recommendations on which model to use for each kind of task.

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
