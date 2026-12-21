// PreToolUse hook: stop a native tool call that would pull a large file into context whole,
// and name the token-saver call to use instead. Everything else passes untouched.
//
// Two hosts, two payload shapes: VS Code sends { tool_name, tool_input }, Copilot CLI sends
// { toolName, toolArgs } with toolArgs as a JSON string. Both are accepted, and the answer
// carries both hosts' fields.

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readModels } from "./config.mjs";
import { dataRoot } from "./paths.mjs";
import { classifyPrompt, routerContext } from "./router.mjs";
import { formatBytes } from "./text.mjs";

export const READ_LIMIT_BYTES = Number(process.env.TOKEN_SAVER_READ_LIMIT) || 16 * 1024;

const OWN_TOOL = /ts_(run|read|search|stats)$/;
const READ_TOOL = /^(view|read|read_file|readfile)$/i;
const SHELL_TOOL = /^(bash|sh|shell|run_in_terminal|runinterminal|execute)$/i;
const RANGE_ARGUMENT = /range|line|offset|limit/i;
const LOG_MAX_BYTES = 256 * 1024;

export function normalize(payload) {
  let args = payload.tool_input ?? payload.toolArgs ?? payload.toolInput ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      args = {};
    }
  }
  return {
    tool: String(payload.tool_name ?? payload.toolName ?? ""),
    args: args && typeof args === "object" ? args : {},
    cwd: typeof payload.cwd === "string" ? payload.cwd : process.cwd(),
  };
}

function sizeOf(path, cwd) {
  try {
    const stat = statSync(isAbsolute(path) ? path : join(cwd, path));
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

const shellWords = (text) => [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);

/**
 * The files a bare `cat a b` would print, and the directory it runs in; agents often write
 * it as `cd <dir> && cat a b`. Undefined for anything piped, redirected or more complex.
 */
function plainCatTargets(command, cwd) {
  const match = /^\s*(?:cd\s+([^|&;<>`$()]+?)\s*(?:&&|;)\s*)?cat\s+([^|&;<>`$()]+)$/.exec(command);
  if (!match) return undefined;
  const [dir] = match[1] ? shellWords(match[1]) : [];
  return {
    cwd: dir ? (isAbsolute(dir) ? dir : join(cwd, dir)) : cwd,
    files: shellWords(match[2]).filter((w) => !w.startsWith("-")),
  };
}

/** Returns the reason to refuse the call, or undefined to let it through. */
export function decide({ tool, args, cwd }, limit = READ_LIMIT_BYTES) {
  if (OWN_TOOL.test(tool)) return undefined;

  if (READ_TOOL.test(tool)) {
    const path = args.path ?? args.filePath ?? args.file_path;
    if (typeof path !== "string") return undefined;
    const ranged = Object.entries(args).some(
      ([key, value]) => RANGE_ARGUMENT.test(key) && value != null && !(Array.isArray(value) && !value.length),
    );
    if (ranged) return undefined;
    const size = sizeOf(path, cwd);
    if (size <= limit) return undefined;
    return (
      `token-saver: ${path} is ${formatBytes(size)}; reading it whole would flood the context. ` +
      `Call ts_read({path:${JSON.stringify(path)}, query:"<what you need>"}) for the matching sections, ` +
      `ts_read({path:${JSON.stringify(path)}}) for an outline, or read a line range.`
    );
  }

  if (SHELL_TOOL.test(tool)) {
    const command = args.command ?? args.cmd ?? args.script;
    if (typeof command !== "string") return undefined;
    const targets = plainCatTargets(command, cwd);
    if (!targets) return undefined;
    const size = targets.files.reduce((sum, path) => sum + sizeOf(path, targets.cwd), 0);
    if (size <= limit) return undefined;
    return (
      `token-saver: this would print ${formatBytes(size)} into the context. ` +
      `Call ts_run({code:${JSON.stringify(command.trim())}, intent:"<what you need>"}), or ts_read with a query.`
    );
  }
  return undefined;
}

function log(event, tool, outcome) {
  // `token-saver doctor` reads this to report whether the host has ever run the hook.
  try {
    const file = join(dataRoot(), "hook.log");
    mkdirSync(dataRoot(), { recursive: true });
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      // first run
    }
    if (size > LOG_MAX_BYTES) writeFileSync(file, "");
    appendFileSync(file, `${new Date().toISOString()}\t${event}\t${tool}\t${outcome}\n`);
  } catch {
    // diagnostics only
  }
}

export function runHook(eventArgument) {
  let payload;
  try {
    payload = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    log(eventArgument ?? "?", "?", "unreadable-input");
    return;
  }
  const event = String(eventArgument ?? payload.hook_event_name ?? payload.hookEventName ?? "");
  const lower = event.toLowerCase();
  if (lower === "userpromptsubmit" || lower === "userpromptsubmitted") {
    const prompt = String(payload.prompt ?? payload.userPrompt ?? payload.message ?? "").trim();
    if (!prompt || prompt.startsWith("/")) {
      log(event, "prompt", "skip");
      return;
    }
    const decision = classifyPrompt(prompt, readModels());
    const additionalContext = routerContext(decision);
    log(event, decision.tier, decision.model);
    process.stdout.write(
      JSON.stringify({
        additionalContext,
        hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext },
      }) + "\n",
    );
    return;
  }
  const call = normalize(payload);
  if (lower !== "pretooluse") {
    log(event, call.tool, "ignored");
    return;
  }
  const reason = decide(call);
  log(event, call.tool, reason ? "deny" : "allow");
  if (!reason) return;
  process.stdout.write(
    JSON.stringify({
      permissionDecision: "deny",
      permissionDecisionReason: reason,
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    }) + "\n",
  );
}
