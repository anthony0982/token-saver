// The one piece of guidance given to the model, shared by the MCP server's `instructions`
// and by the user-level instructions file that setup writes.

export const GUIDANCE =
  "token-saver keeps long tool output out of the conversation. When a result could be more than a few KB, " +
  "use ts_run (code that prints only the answer, or `intent` to get the matching sections) instead of a raw " +
  "shell command, ts_read (outline, `query`, or a line range) instead of reading a large file whole, and " +
  "ts_search for follow-up questions instead of running the command again. Short results come back unchanged, " +
  "so there is no cost to using these tools by default. Use the normal tools for edits.";
