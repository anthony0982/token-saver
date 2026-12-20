// The one piece of guidance given to the model, shared by the MCP server's `instructions`
// and by the user-level instructions file that setup writes.

// Worded as a default, not as "use it when the output might be large": a model cannot know the
// size of an output before it runs the command, and guesses "small" too readily.
export const GUIDANCE =
  "token-saver keeps long tool output out of the conversation. Load its tools at the start of a task and make " +
  "them your default for looking at things: ts_read to read a file (whole if small; else an outline, the " +
  "sections matching `query`, or a line range), and ts_run for any command you run to inspect something " +
  "(git log/diff/status, grep, find, ls, cat). Short results come back unchanged; long ones are stored and " +
  "trimmed, so you never have to guess the size first. Prefer code that prints only the answer, pass `intent` " +
  "when looking for something in long output, and use ts_search for follow-ups instead of running a command " +
  "again. Keep the normal tools for edits and for commands that change things or run for minutes.";
