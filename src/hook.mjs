// PreToolUse hook: stop a native tool call that would pull a large file into context whole,
// and name the token-saver call to use instead. Everything else passes untouched.
//
// Two hosts, two payload shapes: VS Code sends { tool_name, tool_input }, Copilot CLI sends
// { toolName, toolArgs } with toolArgs as a JSON string. Both are accepted, and the answer
// carries both hosts' fields.

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readModels } from "./config.mjs";
import { readSessionState } from "./copilot.mjs";
import { dataRoot } from "./paths.mjs";
import { classifyPrompt, isExpensiveModel, isExplicitConfirmation, isStandaloneConfirmation, routerContext } from "./router.mjs";
import { formatBytes } from "./text.mjs";

export const READ_LIMIT_BYTES = Number(process.env.TOKEN_SAVER_READ_LIMIT) || 16 * 1024;

const OWN_TOOL = /ts_(run|read|search|stats)$/;
const READ_TOOL = /^(view|read|read_file|readfile)$/i;
const SHELL_TOOL = /^(bash|sh|shell|run_in_terminal|runinterminal|execute)$/i;
const SUBAGENT_TOOL = /^(task|runsubagent|run_subagent|subagent|agent)$/i;
const CONFIRMATION_BYPASS_TOOL = /^(ask_user|askuser|ask_user_question|askuserquestion|ask_questions|vscode_askquestions|task_complete)$/i;
const RANGE_ARGUMENT = /range|line|offset|limit/i;
const LOG_MAX_BYTES = 256 * 1024;
const APPROVAL_TTL_MS = 7 * 24 * 3600 * 1000;

function approvalsFile(dir = dataRoot()) {
  return join(dir, "approvals.json");
}

function readApprovals(dir = dataRoot()) {
  try {
    const parsed = JSON.parse(readFileSync(approvalsFile(dir), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function readSessionApproval(sessionId, dir = dataRoot()) {
  if (!sessionId) return null;
  const entry = readApprovals(dir)[sessionId];
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.updatedAt === "number" && Date.now() - entry.updatedAt > APPROVAL_TTL_MS) return null;
  return entry;
}

export function writeSessionApproval(sessionId, entry, dir = dataRoot()) {
  if (!sessionId) return;
  try {
    const now = Date.now();
    const all = readApprovals(dir);
    for (const [key, value] of Object.entries(all)) {
      if (!value || typeof value.updatedAt !== "number" || now - value.updatedAt > APPROVAL_TTL_MS) delete all[key];
    }
    all[sessionId] = { ...entry, updatedAt: now };
    mkdirSync(dir, { recursive: true });
    writeFileSync(approvalsFile(dir), JSON.stringify(all, null, 2) + "\n");
  } catch {
    // non-fatal
  }
}

function sessionInfoFrom(payload) {
  const sessionId = String(payload.sessionId ?? payload.session_id ?? "").trim() || null;
  const transcriptPath = String(payload.transcript_path ?? payload.transcriptPath ?? "").trim() || null;
  const directModel = String(payload.model ?? payload.modelId ?? payload.model_id ?? "").trim() || null;
  const state = sessionId || transcriptPath ? readSessionState({ sessionId, transcriptPath }) : { model: null, askUserConfirmed: false };
  return {
    sessionId,
    activeModel: directModel ?? state.model,
    askUserConfirmed: state.askUserConfirmed,
  };
}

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

/** Returns { decision: "deny" | "ask", reason }, or undefined to let the call through. */
export function decideTool(call, limit = READ_LIMIT_BYTES, session = {}) {
  const { activeModel, confirmed = false, pendingHighToken = false, pendingOverkill = false, recommendedModel = null } = session;
  if (isExpensiveModel(activeModel) && !confirmed && !CONFIRMATION_BYPASS_TOOL.test(call.tool)) {
    const scope = pendingHighToken
      ? `a large-scale session rebuild or high-token-consumption task on expensive model "${activeModel}"`
      : `expensive model "${activeModel}" (Price(Cost / request) > $0.10, or unpriced Claude/GPT-6.1+)`;
    return {
      decision: "deny",
      reason:
        `token-saver: blocked "${call.tool}" because this session is running on ${scope}, ` +
        `which requires explicit user confirmation before executing tools. ` +
        `Ask ONCE using ask_user and STOP (if ask_user is unavailable or declined, call task_complete immediately—do not retry or loop).`,
    };
  }
  if (pendingOverkill && !confirmed && !CONFIRMATION_BYPASS_TOOL.test(call.tool)) {
    const rec = recommendedModel ? ` (suggested substitute: ${recommendedModel})` : "";
    return {
      decision: "deny",
      reason:
        `token-saver: blocked "${call.tool}" because active model "${activeModel}" exceeds what this task needs${rec}, ` +
        `and the user has not yet confirmed continuing on "${activeModel}". ` +
        `Ask ONCE using ask_user and STOP (if ask_user is unavailable or declined, call task_complete immediately—do not retry or loop).`,
    };
  }

  const denyReason = decide(call, limit);
  if (denyReason) return { decision: "deny", reason: denyReason };

  if (SUBAGENT_TOOL.test(call.tool)) {
    const model = call.args.model ?? call.args.modelId ?? call.args.model_id;
    if (typeof model === "string" && isExpensiveModel(model)) {
      return {
        decision: "ask",
        reason:
          `token-saver: subagent requested expensive model "${model}" (Price(Cost / request) > $0.10, or unpriced Claude/GPT-6.1+). ` +
          `Auto-use of expensive models is disabled; explicit user confirmation is required before proceeding.`,
      };
    }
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
  const session = sessionInfoFrom(payload);
  if (lower === "userpromptsubmit" || lower === "userpromptsubmitted") {
    const prompt = String(payload.prompt ?? payload.userPrompt ?? payload.message ?? "").trim();
    if (!prompt || prompt.startsWith("/")) {
      log(event, "prompt", "skip");
      return;
    }
    const decision = classifyPrompt(prompt, readModels(), { activeModel: session.activeModel });
    let confirmed = false;
    let blockReason = null;
    const prior = readSessionApproval(session.sessionId);
    if (decision.expensiveActive) {
      if (isExplicitConfirmation(prompt)) {
        confirmed = true;
        if (session.sessionId) {
          writeSessionApproval(session.sessionId, {
            model: decision.activeModel,
            confirmed: true,
            pendingHighToken: false,
            pendingOverkill: false,
            allowNextOverkill: false,
          });
        }
      } else if (decision.highTokenRisk) {
        confirmed = false;
        if (session.sessionId) {
          writeSessionApproval(session.sessionId, {
            model: decision.activeModel,
            confirmed: false,
            pendingHighToken: true,
            pendingOverkill: false,
            allowNextOverkill: false,
          });
        }
        blockReason =
          `token-saver: this session is running on pricey model "${decision.activeModel}" and the task involves large-scale session rebuild or high token consumption. Blocked before hitting the model (0 tokens spent). ` +
          `To continue, prefix your prompt with "confirm use" and resend, or reply "continue" first; otherwise switch to ${decision.model}.`;
      } else {
        confirmed = Boolean(prior?.confirmed && prior.model === decision.activeModel && !prior.pendingHighToken);
        if (!confirmed) {
          blockReason =
            `token-saver: this session is running on pricey model "${decision.activeModel}" (per the Model price analysis). Blocked before hitting the model (0 tokens spent). ` +
            `To keep using this model, prefix your prompt with "confirm use" and resend, or reply "continue" first; otherwise switch to ${decision.model}.`;
        }
      }
    } else if (decision.overkillActive) {
      if (isExplicitConfirmation(prompt)) {
        confirmed = true;
        if (session.sessionId) {
          writeSessionApproval(session.sessionId, {
            model: decision.activeModel,
            confirmed: true,
            pendingHighToken: false,
            pendingOverkill: false,
            allowNextOverkill: isStandaloneConfirmation(prompt),
          });
        }
      } else if (prior?.allowNextOverkill && prior.model === decision.activeModel) {
        confirmed = true;
        if (session.sessionId) {
          writeSessionApproval(session.sessionId, {
            model: decision.activeModel,
            confirmed: true,
            pendingHighToken: false,
            pendingOverkill: false,
            allowNextOverkill: false,
          });
        }
      } else {
        if (session.sessionId) {
          writeSessionApproval(session.sessionId, {
            model: decision.activeModel,
            confirmed: false,
            pendingHighToken: false,
            pendingOverkill: true,
            recommendedModel: decision.model,
            allowNextOverkill: false,
          });
        }
        blockReason =
          `token-saver: current model "${decision.activeModel}" exceeds what this simple task needs; switching to "${decision.model}" (or the even cheaper gpt-6-luna) saves money. ` +
          `Blocked before hitting the model (0 tokens spent). To continue on "${decision.activeModel}", prefix your prompt with "confirm use" and resend, or reply "continue" first.`;
      }
    } else if (prior?.pendingOverkill && session.sessionId) {
      writeSessionApproval(session.sessionId, {
        model: decision.activeModel,
        confirmed: true,
        pendingHighToken: false,
        pendingOverkill: false,
        allowNextOverkill: false,
      });
    }
    if (blockReason) {
      log(event, decision.tier, `block (active=${decision.activeModel})`);
      process.stdout.write(
        JSON.stringify({
          decision: "block",
          reason: blockReason,
          continue: false,
          stopReason: blockReason,
          hookSpecificOutput: { hookEventName: "UserPromptSubmit", decision: "block", reason: blockReason },
        }) + "\n",
      );
      return;
    }
    const additionalContext = routerContext(decision, { confirmed });
    const outcome =
      decision.expensiveActive || decision.overkillActive
        ? `${decision.model} (active=${decision.activeModel}, confirmed=${confirmed})`
        : decision.model;
    log(event, decision.tier, outcome);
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
  let confirmed = false;
  let pendingHighToken = false;
  let pendingOverkill = false;
  let recommendedModel = null;
  const prior = readSessionApproval(session.sessionId);
  if (isExpensiveModel(session.activeModel)) {
    pendingHighToken = Boolean(prior?.pendingHighToken && prior.model === session.activeModel);
    if (session.askUserConfirmed) {
      confirmed = true;
      if (session.sessionId) {
        writeSessionApproval(session.sessionId, {
          model: session.activeModel,
          confirmed: true,
          pendingHighToken: false,
          pendingOverkill: false,
        });
      }
    } else if (prior?.confirmed && prior.model === session.activeModel && !prior.pendingHighToken) {
      confirmed = true;
    }
  } else if (prior?.pendingOverkill && prior.model === session.activeModel) {
    pendingOverkill = true;
    recommendedModel = prior.recommendedModel ?? null;
    if (session.askUserConfirmed) {
      confirmed = true;
      pendingOverkill = false;
      if (session.sessionId) {
        writeSessionApproval(session.sessionId, {
          model: session.activeModel,
          confirmed: true,
          pendingHighToken: false,
          pendingOverkill: false,
        });
      }
    }
  }
  const verdict = decideTool(call, READ_LIMIT_BYTES, {
    activeModel: session.activeModel,
    confirmed,
    pendingHighToken,
    pendingOverkill,
    recommendedModel,
  });
  log(event, call.tool, verdict ? verdict.decision : "allow");
  if (!verdict) return;
  process.stdout.write(
    JSON.stringify({
      permissionDecision: verdict.decision,
      permissionDecisionReason: verdict.reason,
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: verdict.decision,
        permissionDecisionReason: verdict.reason,
      },
    }) + "\n",
  );
}
