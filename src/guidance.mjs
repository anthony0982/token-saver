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
  "(unless the user explicitly asks for a different model). For a `simple` task on an expensive main-chat model, " +
  "or a `complex` task on a lightweight main-chat model, add a brief one-line reminder suggesting the user switch " +
  "the main chat to `recommended_model`.";
