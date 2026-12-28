// The one piece of guidance given to the model, shared by the MCP server's `instructions`
// and by the user-level instructions file that setup writes.

// Worded as a default, not as "use it when the output might be large": a model cannot know the
// size of an output before it runs the command, and guesses "small" too readily.
// The loading sentence names the summary case because hosts that defer tools unload them when
// history is compacted, and a model resuming from a summary does not see that as a new task.
export const GUIDANCE =
  "token-saver keeps long tool output out of the conversation. Its tools are often deferred: load them with " +
  "tool search before your first read or inspection command, and again whenever earlier history has been " +
  "replaced by a summary, since that unloads them. Make " +
  "them your default for looking at things: ts_read to read a file (whole if small; else an outline, the " +
  "sections matching `query`, or a line range), and ts_run for any command you run to inspect something " +
  "(git log/diff/status, grep, find, ls, cat). Short results come back unchanged; long ones are stored and " +
  "trimmed, so you never have to guess the size first. Prefer code that prints only the answer, pass `intent` " +
  "when looking for something in long output, and use ts_search for follow-ups instead of running a command " +
  "again. Keep the normal tools for edits and for commands that change things or run for minutes.\n\n" +
  "Model routing: when `[token-saver model-router]` specifies a `recommended_model` for the current request, " +
  "you MUST pass that model explicitly in the `model` parameter of any `task` subagent you launch for the request " +
  "(unless the user explicitly confirmed a different model).\n\n" +
  "Expensive-model policy: a model counts as expensive when its Price(Cost / request) in the local usage log is " +
  "> $0.10 per request (see the report's Model Prices tab; $0.02–$0.10 is medium, < $0.02 is cheap); models with no " +
  "recorded spend are treated as expensive when named Claude (`claude-*`) or GPT-6.1+ (`gpt-6.1*`, `gpt-6.2*`, " +
  "`gpt-6.3*`, `gpt-7*`, etc.). Cheap models such as gpt-6.1-terra are NOT expensive even though their name matches. NEVER automatically use expensive models " +
  "for subagents or automatic routing. Whenever a prompt runs on or requests an expensive model, STOP and ask the " +
  "user ONCE for explicit confirmation before executing tools or making changes (unless the user has already " +
  "explicitly confirmed continuing with that model for the current request). While using an expensive model, BEFORE " +
  "starting any large-scale session/cache rebuild or high-token-consumption task (such as repo-wide scans or " +
  "refactors, multi-subagent batches, large context rewrites, or session compaction/rebuilds), STOP and obtain the " +
  "user's explicit confirmation first. In autopilot mode, if waiting for confirmation without `ask_user` or if the " +
  "user declines using the expensive model, reply ONCE and immediately call `task_complete` to end the turn—NEVER " +
  "stay in a loop without calling `task_complete`.";
