// What conversations cost, read from GitHub Copilot's own usage log (~/.copilot/session-store.db).
//
// token-saver trims tool output, but a long conversation costs money in two other ways that
// tool output has little to do with: every request re-reads the whole conversation, and a
// pause longer than the prompt cache lifetime rewrites all of it. Both grow with the size of
// the conversation, so the report shows that size and what it costs.
//
// The file belongs to Copilot and its layout is not a public interface: anything unexpected
// makes this return null, and the report leaves the section out.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  classifyPrompt,
  EXPENSIVE_REQUEST_COST,
  isExpensiveModel,
  MEDIUM_REQUEST_COST,
  modelPriceTier,
} from "./router.mjs";
import { openReadOnly } from "./store.mjs";

// Copilot bills in AI credits and logs nano-credits; 1 AI credit = $0.01 (GitHub's Copilot billing docs).
const NANO_CREDITS_PER_USD = 1e11;
/** Above this, a conversation is flagged: each request and each cache rewrite is priced on all of it. */
export const LONG_CONTEXT_TOKENS = 200_000;
// A request this large that read nothing from the cache paid for the whole conversation again.
const REWRITE_MIN_TOKENS = 50_000;
const MAX_ROWS = 12;
const DAILY_DAYS = 14;
const TODAY_MAX_ITEMS = 20;
const TOP_ALTERNATIVES = 5;
const PRICE_LOOKBACK_DAYS = 30;
const BATCH_OR_DEPLOY_TASK = /运行到|安装到|部署|继续完成|继续生成|继续把|批量|重做|真机|\b(deploy|install|batch|continue all)\b/i;
const FEATURE_BUILD_TASK = /设计并实现|开个.{0,12}模块|做一个.{0,12}(活动|模块|工具|功能)|架构|重构|接口|开发/i;

export const copilotHome = () => process.env.COPILOT_HOME || join(homedir(), ".copilot");

export const copilotUsageFile = () => process.env.TOKEN_SAVER_COPILOT_DB || join(copilotHome(), "session-store.db");

export const copilotSessionEventsFile = (sessionId) => join(copilotHome(), "session-state", sessionId, "events.jsonl");

const ASK_USER_TOOL = /^(ask_user|askuser|ask_user_question|askuserquestion|ask_questions|vscode_askquestions)$/i;
const ASK_USER_REJECTED = /\b(declined|cancelled|canceled|rejected|abort(ed)?)\b|拒绝|不同意|取消/i;

/**
 * Inspect a Copilot session's events.jsonl to recover its current active model and whether
 * the user has already accepted an `ask_user` confirmation in the current turn/model.
 */
export function readSessionState({ sessionId, transcriptPath } = {}) {
  const file =
    typeof transcriptPath === "string" && transcriptPath
      ? transcriptPath
      : typeof sessionId === "string" && sessionId && !sessionId.includes("/") && !sessionId.includes("\\")
        ? copilotSessionEventsFile(sessionId)
        : null;
  if (!file || !existsSync(file)) return { model: null, askUserConfirmed: false };
  try {
    const raw = readFileSync(file, "utf8");
    let model = null;
    let askUserConfirmed = false;
    const askUserCalls = new Set();
    for (const line of raw.split("\n")) {
      if (!line) continue;
      if (
        !line.includes('"session.start"') &&
        !line.includes('"session.model_change"') &&
        !line.includes('"user.message"') &&
        !line.includes('"tool.execution_start"') &&
        !line.includes('"tool.execution_complete"')
      ) {
        continue;
      }
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const type = ev?.type;
      const data = ev?.data ?? {};
      if (type === "session.start" && typeof data.selectedModel === "string" && data.selectedModel) {
        model = data.selectedModel;
      } else if (type === "session.model_change" && typeof data.newModel === "string" && data.newModel) {
        if (data.newModel !== model) askUserConfirmed = false;
        model = data.newModel;
      } else if (type === "user.message") {
        askUserConfirmed = false;
      } else if (type === "tool.execution_start") {
        if (typeof data.model === "string" && data.model) model = data.model;
        if (typeof data.toolName === "string" && ASK_USER_TOOL.test(data.toolName) && typeof data.toolCallId === "string") {
          askUserCalls.add(data.toolCallId);
        }
      } else if (type === "tool.execution_complete" && typeof data.toolCallId === "string" && askUserCalls.has(data.toolCallId)) {
        const content = typeof data.result?.content === "string" ? data.result.content : JSON.stringify(data.result ?? "");
        if (data.success !== false && !ASK_USER_REJECTED.test(content)) {
          askUserConfirmed = true;
        }
      }
    }
    return { model, askUserConfirmed };
  } catch {
    return { model: null, askUserConfirmed: false };
  }
}

function localDays(count) {
  const pad = (n) => String(n).padStart(2, "0");
  const now = new Date();
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (count - 1 - i));
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  });
}

/** Price per token, in nano-credits, of each token type on one logged request. */
function pricesOf(tokenDetailsJson) {
  const prices = {};
  for (const d of JSON.parse(tokenDetailsJson ?? "[]")) {
    if (d?.tokenType && d.batchSize) prices[d.tokenType] = d.costPerBatch / d.batchSize;
  }
  return prices;
}

function tableColumns(db, table) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (!exists) return null;
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((col) => col.name));
}

function outputTokensOf(event, hasOutputCol) {
  if (hasOutputCol && typeof event.output_tokens === "number") return event.output_tokens;
  try {
    for (const d of JSON.parse(event.token_details_json ?? "[]")) {
      if (d?.tokenType === "output" && typeof d.tokenCount === "number") return d.tokenCount;
    }
  } catch {
    // ignore malformed details
  }
  return 0;
}

function cleanTaskText(raw, maxLen = 72) {
  const text = String(raw ?? "")
    .replace(/\[[^\]]+\]\(file:\/\/[^)]+\)/g, "[image]")
    .replace(/#attachment:\S+/g, "[attachment]")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

function formatWanTokens(tokens) {
  if (tokens >= 10_000) return `${(tokens / 1000).toFixed(0)}K tokens`;
  return `${tokens} token`;
}

function buildModelPriceCatalog(db) {
  const rows = db
    .prepare(
      `SELECT model, MAX(id) AS maxId
         FROM assistant_usage_events
        WHERE date(created_at, 'localtime') >= date('now', 'localtime', ?)
        GROUP BY model`,
    )
    .all(`-${PRICE_LOOKBACK_DAYS} days`);
  const detailStmt = db.prepare("SELECT token_details_json FROM assistant_usage_events WHERE id = ?");
  const catalog = new Map();
  for (const row of rows) {
    if (!row.model) continue;
    const raw = detailStmt.get(row.maxId)?.token_details_json;
    const price = pricesOf(raw);
    if (price.input !== undefined) catalog.set(row.model, price);
  }
  return catalog;
}

export function buildModelPriceAnalysis(db) {
  const rows = db
    .prepare(
      `SELECT model, MAX(id) AS maxId, COUNT(*) AS requests, SUM(total_nano_aiu) AS nano
         FROM assistant_usage_events
        WHERE model IS NOT NULL
          AND date(created_at, 'localtime') >= date('now', 'localtime', ?)
        GROUP BY model`,
    )
    .all(`-${PRICE_LOOKBACK_DAYS} days`);
  const detailStmt = db.prepare("SELECT token_details_json FROM assistant_usage_events WHERE id = ?");
  const models = [];
  for (const row of rows) {
    const raw = detailStmt.get(row.maxId)?.token_details_json;
    const price = pricesOf(raw);
    if (price.input === undefined) continue;
    const output = (price.output ?? price.input) / NANO_CREDITS_PER_USD * 1e6;
    const spent = (row.nano ?? 0) / NANO_CREDITS_PER_USD;
    // Average total spend per request includes every billed token type (input, output,
    // cache reads and cache writes), because it comes from the logged request totals.
    const avgCost = row.requests ? spent / row.requests : 0;
    const tier = modelPriceTier(avgCost);
    models.push({
      model: row.model,
      input: price.input / NANO_CREDITS_PER_USD * 1e6,
      output,
      cacheRead: (price.cache_read ?? price.input) / NANO_CREDITS_PER_USD * 1e6,
      cacheWrite: (price.cache_write ?? price.input) / NANO_CREDITS_PER_USD * 1e6,
      requests: row.requests,
      spent,
      avgCost,
      tier,
      expensive: tier === "pricey",
    });
  }
  models.sort((a, b) => b.avgCost - a.avgCost || b.output - a.output || a.model.localeCompare(b.model));
  return models.map((x, i) => ({ rank: i + 1, ...x }));
}

function simulateModelSpend(events, price, hasOutputCol) {
  const readRate = price.cache_read ?? price.input;
  const writeRate = price.cache_write || price.input;
  const outRate = price.output ?? price.input;
  let nano = 0;
  for (const e of events) {
    const cacheRead = e.cache_read_tokens ?? 0;
    const uncached = Math.max(0, (e.input_tokens ?? 0) - cacheRead);
    const out = outputTokensOf(e, hasOutputCol);
    nano += cacheRead * readRate + uncached * writeRate + out * outRate;
  }
  return nano / NANO_CREDITS_PER_USD;
}

function pickSubstitute(candidates, preferredNames) {
  for (const name of preferredNames) {
    const hit = candidates.find((c) => c.model === name);
    if (hit) return hit;
  }
  return null;
}

function analyzeAlternative(item, events, catalog, hasOutputCol, priceTable) {
  const spent = item.spent;
  const candidates = [];
  for (const [model, price] of catalog) {
    if (model === item.model || isExpensiveModel(model, priceTable)) continue;
    const estSpent = simulateModelSpend(events, price, hasOutputCol);
    if (estSpent >= spent * 0.95) continue;
    const saved = spent - estSpent;
    candidates.push({
      model,
      estSpent,
      saved,
      savedPct: spent > 0 ? saved / spent : 0,
    });
  }
  candidates.sort((a, b) => a.estSpent - b.estSpent);

  const taskText = `${item.task || ""} ${item.summary || ""}`.trim();
  const { tier } = classifyPrompt(taskText);
  const isFeatureBuild = FEATURE_BUILD_TASK.test(taskText);
  const isBatchOrDeploy =
    (BATCH_OR_DEPLOY_TASK.test(taskText) && !isFeatureBuild) ||
    (item.requests >= 150 && /继续|批量|全部|重做/.test(taskText));
  const isSimple = (tier === "simple" && !isFeatureBuild) || isBatchOrDeploy;

  let recommended = null;
  let reason = "";
  if (candidates.length > 0) {
    if (item.expensive) {
      if (isSimple) {
        recommended =
          pickSubstitute(candidates, ["kimi-k3.1-pro", "gpt-6-luna", "gemini-4-neon", "mai-code-2-flash"]) ??
          candidates[0];
        reason = "Currently on a pricey model; this light/execution task can switch straight to a low-cost safe model";
      } else {
        recommended =
          pickSubstitute(candidates, ["gemini-4-neon", "kimi-k3.1-pro", "gpt-6-luna", "mai-code-2-flash"]) ??
          candidates.at(-1);
        reason =
          recommended.model === "gemini-4-neon"
            ? "Currently on a pricey model; for routine/complex dev and multimodal debugging, gemini-4-neon is the recommended substitute (keeps coding & image-reading ability)"
            : "Currently on a pricey model; switch to a cheaper safe workhorse model";
      }
    } else if (isSimple) {
      recommended =
        pickSubstitute(candidates, ["gpt-6-luna", "mai-code-2-flash", "kimi-k3.1-pro"]) ?? candidates[0];
      reason =
        item.requests >= 80
          ? "High-frequency batch/pipeline execution; once the main flow is settled, switching to an ultra-low-cost model for batch runs cuts cost sharply"
          : "Light edits, deploy or run-on-device steps; a low-cost light model is sufficient";
    } else {
      const kimi = pickSubstitute(candidates, ["kimi-k3.1-pro"]);
      if (kimi && kimi.savedPct >= 0.1) {
        recommended = kimi;
        reason = "Routine feature dev can safely substitute kimi-k3.1-pro to cut cost; deploy/wrap-up mechanical steps can go even cheaper";
      } else {
        recommended =
          pickSubstitute(candidates, ["gpt-6-luna", "mai-code-2-flash", "kimi-k3.1-pro"]) ?? candidates[0];
        reason = "Already on a workhorse safe model; after splitting routine steps, moving mechanical execution/wrap-up to a low-cost model saves significantly";
      }
    }
  }

  let budgetAlternative = null;
  if (recommended && !["gpt-6-luna", "mai-code-2-flash"].includes(recommended.model)) {
    const ultra = pickSubstitute(candidates, ["gpt-6-luna", "mai-code-2-flash"]);
    if (ultra && ultra.estSpent < recommended.estSpent * 0.5) {
      budgetAlternative = ultra;
    }
  }

  let contextTip = null;
  if (item.maxContext >= LONG_CONTEXT_TOKENS && item.rewrites > 0) {
    contextTip = `Peak context reached ${formatWanTokens(item.maxContext)} with ${item.rewrites} cache rewrite(s); combine /compact or split into a new session to cut cost further`;
  } else if (item.maxContext >= LONG_CONTEXT_TOKENS) {
    contextTip = `Peak context reached ${formatWanTokens(item.maxContext)}; run /compact or split into a new session soon to reduce per-turn rereads`;
  } else if (item.rewrites > 0) {
    contextTip = `${item.rewrites} cache rewrite(s) occurred; run /compact before resuming after a pause`;
  }

  return {
    rank: item.rank,
    sessionId: item.sessionId,
    project: item.project,
    model: item.model,
    expensive: item.expensive,
    requests: item.requests,
    spent: item.spent,
    time: item.time,
    task: item.task,
    maxContext: item.maxContext,
    rewrites: item.rewrites,
    recommended: recommended ? { ...recommended, reason } : null,
    budgetAlternative,
    contextTip,
  };
}

function readTodaySpend(db, modelPrices = buildModelPriceAnalysis(db)) {
  const priceTable = new Map(
    modelPrices.map((x) => [x.model, { input: x.input, output: x.output, avgCost: x.avgCost }]),
  );
  const sessionCols = tableColumns(db, "sessions");
  const usageCols = tableColumns(db, "assistant_usage_events");
  const turnCols = tableColumns(db, "turns");
  const hasSummary = Boolean(sessionCols?.has("summary"));
  const hasOutputCol = Boolean(usageCols?.has("output_tokens"));
  const hasTurns = Boolean(
    turnCols?.has("session_id") && turnCols?.has("user_message") && turnCols?.has("timestamp") && turnCols?.has("turn_index"),
  );

  const today = db.prepare("SELECT date('now', 'localtime') AS day").get().day;
  const totalRow = db
    .prepare(
      `SELECT COUNT(*) AS requests, COALESCE(SUM(total_nano_aiu), 0) AS nano
         FROM assistant_usage_events
        WHERE date(created_at, 'localtime') = date('now', 'localtime')`,
    )
    .get();
  const totalRequests = totalRow?.requests ?? 0;
  const totalSpent = (totalRow?.nano ?? 0) / NANO_CREDITS_PER_USD;
  if (!totalRequests) {
    return { day: today, requests: 0, spent: 0, byModel: [], byProject: [], items: [], other: null, top5Alternatives: [] };
  }

  const byModel = db
    .prepare(
      `SELECT model, COUNT(*) AS requests, SUM(total_nano_aiu) AS nano
         FROM assistant_usage_events
        WHERE date(created_at, 'localtime') = date('now', 'localtime')
        GROUP BY model
        ORDER BY nano DESC`,
    )
    .all()
    .map((r) => {
      const spent = r.nano / NANO_CREDITS_PER_USD;
      return {
        model: r.model,
        expensive: isExpensiveModel(r.model, priceTable),
        requests: r.requests,
        spent,
        share: totalSpent > 0 ? spent / totalSpent : 0,
        avgCost: r.requests ? spent / r.requests : 0,
      };
    });

  const byProject = db
    .prepare(
      `SELECT s.cwd AS cwd, COUNT(*) AS requests, SUM(e.total_nano_aiu) AS nano
         FROM assistant_usage_events e
         LEFT JOIN sessions s ON s.id = e.session_id
        WHERE date(e.created_at, 'localtime') = date('now', 'localtime')
        GROUP BY s.cwd
        ORDER BY nano DESC`,
    )
    .all()
    .map((r) => {
      const spent = r.nano / NANO_CREDITS_PER_USD;
      return {
        name: r.cwd ? basename(r.cwd) : null,
        path: r.cwd ?? null,
        requests: r.requests,
        spent,
        share: totalSpent > 0 ? spent / totalSpent : 0,
      };
    });

  const summarySelect = hasSummary ? "s.summary" : "NULL AS summary";
  const rewrite = "e.cache_read_tokens = 0 AND e.input_tokens >= ?";
  const rawItems = db
    .prepare(
      `SELECT e.session_id AS sessionId,
              s.cwd AS cwd,
              ${summarySelect},
              e.model AS model,
              COUNT(*) AS requests,
              SUM(e.total_nano_aiu) AS nano,
              MAX(e.input_tokens) AS maxContext,
              SUM(CASE WHEN ${rewrite} THEN 1 ELSE 0 END) AS rewrites,
              MIN(datetime(e.created_at, 'localtime')) AS firstAt,
              MAX(datetime(e.created_at, 'localtime')) AS lastAt
         FROM assistant_usage_events e
         LEFT JOIN sessions s ON s.id = e.session_id
        WHERE date(e.created_at, 'localtime') = date('now', 'localtime')
        GROUP BY e.session_id, e.model
        ORDER BY nano DESC`,
    )
    .all(REWRITE_MIN_TOKENS);

  const todayTurnStmt = hasTurns
    ? db.prepare(
        `SELECT user_message FROM turns
          WHERE session_id = ?
            AND date(timestamp, 'localtime') = date('now', 'localtime')
            AND user_message IS NOT NULL AND trim(user_message) != ''
          ORDER BY turn_index ASC LIMIT 4`,
      )
    : null;

  const taskCache = new Map();
  const resolveTask = (sessionId, summary) => {
    if (taskCache.has(sessionId)) return taskCache.get(sessionId);
    let task = "";
    if (todayTurnStmt) {
      const prompts = [
        ...new Set(
          todayTurnStmt
            .all(sessionId)
            .map((r) => cleanTaskText(r.user_message, 60))
            .filter((t) => t && t !== "[image]" && t !== "[attachment]"),
        ),
      ];
      if (prompts.length) {
        task = cleanTaskText(prompts.slice(0, 2).join("；"), 76);
      }
    }
    if (!task) task = cleanTaskText(summary, 76) || "(no task summary recorded)";
    taskCache.set(sessionId, task);
    return task;
  };

  const allItems = rawItems.map((r, index) => {
    const spent = r.nano / NANO_CREDITS_PER_USD;
    const start = r.firstAt ? r.firstAt.slice(11, 16) : "";
    const end = r.lastAt ? r.lastAt.slice(11, 16) : "";
    return {
      rank: index + 1,
      fullSessionId: r.sessionId,
      sessionId: r.sessionId.slice(0, 8),
      project: r.cwd ? basename(r.cwd) : null,
      path: r.cwd ?? null,
      model: r.model,
      expensive: isExpensiveModel(r.model, priceTable),
      requests: r.requests,
      spent,
      share: totalSpent > 0 ? spent / totalSpent : 0,
      maxContext: r.maxContext ?? 0,
      rewrites: r.rewrites ?? 0,
      time: start && end ? (start === end ? start : `${start}-${end}`) : "",
      summary: cleanTaskText(r.summary, 76),
      task: resolveTask(r.sessionId, r.summary),
    };
  });

  const catalog = buildModelPriceCatalog(db);
  const outCol = hasOutputCol ? "output_tokens," : "";
  const eventsStmt = db.prepare(
    `SELECT input_tokens, ${outCol} cache_read_tokens, token_details_json
       FROM assistant_usage_events
      WHERE session_id = ? AND model = ? AND date(created_at, 'localtime') = date('now', 'localtime')`,
  );

  const top5Alternatives = allItems
    .slice(0, TOP_ALTERNATIVES)
    .map((item) => analyzeAlternative(item, eventsStmt.all(item.fullSessionId, item.model), catalog, hasOutputCol, priceTable));

  const items = allItems.slice(0, TODAY_MAX_ITEMS).map(({ fullSessionId, summary, ...rest }) => rest);
  const restItems = allItems.slice(TODAY_MAX_ITEMS);
  const other = restItems.length
    ? {
        count: restItems.length,
        requests: restItems.reduce((sum, x) => sum + x.requests, 0),
        spent: restItems.reduce((sum, x) => sum + x.spent, 0),
      }
    : null;

  return {
    day: today,
    requests: totalRequests,
    spent: totalSpent,
    byModel,
    byProject,
    items,
    other,
    top5Alternatives,
  };
}

/** Estimate what compactions in this window saved, minus the cost of running them. */
function compactionSavings(events) {
  let baseline = 0;
  let count = 0;
  let avoidedNano = 0;
  let costNano = 0;
  for (const e of events) {
    if (e.initiator === "compaction") {
      baseline = Math.max(baseline, e.input_tokens);
      costNano += e.total_nano_aiu;
      count++;
    } else if (baseline > e.input_tokens) {
      const price = pricesOf(e.token_details_json);
      const rate = e.cache_read_tokens === 0 ? price.cache_write || price.input : (price.cache_read ?? price.input);
      if (rate !== undefined) avoidedNano += (baseline - e.input_tokens) * rate;
    }
  }
  return {
    count,
    avoided: avoidedNano / NANO_CREDITS_PER_USD,
    cost: costNano / NANO_CREDITS_PER_USD,
    net: (avoidedNano - costNano) / NANO_CREDITS_PER_USD,
  };
}

/** Conversations with requests in the last `hours`, largest context first; null if the log cannot be read. */
export function readConversations(file = copilotUsageFile(), hours = 24) {
  if (!existsSync(file)) return null;
  let db;
  try {
    db = openReadOnly(file);
    db.exec("PRAGMA busy_timeout = 1000");
    const since = new Date(Date.now() - hours * 3600 * 1000).toISOString().slice(0, 19);
    const rewrite = "e.cache_read_tokens = 0 AND e.input_tokens >= ?";
    const sessions = db
      .prepare(
        `SELECT e.session_id AS id, s.cwd, COUNT(*) AS requests, SUM(e.total_nano_aiu) AS nano,
                SUM(CASE WHEN ${rewrite} THEN 1 ELSE 0 END) AS rewrites,
                SUM(CASE WHEN ${rewrite} THEN e.total_nano_aiu ELSE 0 END) AS rewriteNano,
                MAX(e.id) AS lastId
           FROM assistant_usage_events e JOIN sessions s ON s.id = e.session_id
          WHERE replace(substr(e.created_at, 1, 19), ' ', 'T') >= ?
          GROUP BY e.session_id`,
      )
      .all(REWRITE_MIN_TOKENS, REWRITE_MIN_TOKENS, since);
    const dailyRows = db
      .prepare(
        `SELECT date(created_at, 'localtime') AS day, COUNT(*) AS requests, SUM(total_nano_aiu) AS nano
           FROM assistant_usage_events
          WHERE date(created_at, 'localtime') >= date('now', 'localtime', ?)
          GROUP BY day`,
      )
      .all(`-${DAILY_DAYS - 1} days`);
    const dailyByDay = new Map(dailyRows.map((row) => [row.day, row]));
    const row = "SELECT id, model, input_tokens, created_at, token_details_json FROM assistant_usage_events";
    // A compaction request carries the size before compaction; the size after it is only known
    // once the next ordinary request is logged.
    const lastOrdinary = db.prepare(`${row} WHERE session_id = ? AND initiator IS NOT 'compaction' ORDER BY id DESC LIMIT 1`);
    const sessionEvents = db.prepare(
      `SELECT initiator, input_tokens, cache_read_tokens, total_nano_aiu, token_details_json
         FROM assistant_usage_events
        WHERE session_id = ? AND replace(substr(created_at, 1, 19), ' ', 'T') >= ?
        ORDER BY id ASC`,
    );

    const conversations = [];
    const compaction = { count: 0, avoided: 0, cost: 0, net: 0 };
    for (const s of sessions) {
      const saved = compactionSavings(sessionEvents.all(s.id, since));
      compaction.count += saved.count;
      compaction.avoided += saved.avoided;
      compaction.cost += saved.cost;
      compaction.net += saved.net;

      const last = lastOrdinary.get(s.id);
      if (!last) continue;
      const price = pricesOf(last.token_details_json);
      // A request only lists the token types it used, so a price can be missing: report null, not 0.
      const readPrice = price.cache_read ?? price.input;
      // Models without a cache-write surcharge list it at 0 and bill uncached tokens as input.
      const writePrice = price.cache_write || price.input;
      const costOf = (perToken) => (perToken === undefined ? null : (last.input_tokens * perToken) / NANO_CREDITS_PER_USD);
      conversations.push({
        id: s.id.slice(0, 8),
        path: s.cwd ?? null,
        name: s.cwd ? basename(s.cwd) : null,
        model: last.model,
        lastAt: Date.parse(last.created_at.replace(" ", "T")) || null,
        contextTokens: last.input_tokens,
        long: last.input_tokens >= LONG_CONTEXT_TOKENS,
        compactedSince: s.lastId > last.id,
        rereadCost: costOf(readPrice),
        rewriteCost: costOf(writePrice),
        requests: s.requests,
        spent: s.nano / NANO_CREDITS_PER_USD,
        rewrites: s.rewrites,
        rewriteSpent: s.rewriteNano / NANO_CREDITS_PER_USD,
        compactions: saved.count,
        compactionSaved: saved.count ? saved.net : null,
      });
    }
    conversations.sort((a, b) => b.contextTokens - a.contextTokens);
    const dailySpend = localDays(DAILY_DAYS).map((day) => {
      const row = dailyByDay.get(day);
      return { day, requests: row?.requests ?? 0, spent: (row?.nano ?? 0) / NANO_CREDITS_PER_USD };
    });
    const modelPrices = buildModelPriceAnalysis(db);
    const todaySpend = readTodaySpend(db, modelPrices);
    return {
      hours,
      longContextTokens: LONG_CONTEXT_TOKENS,
      compaction,
      conversations: conversations.slice(0, MAX_ROWS),
      dailySpend,
      todaySpend,
      modelPrices,
      expensiveRequestCost: EXPENSIVE_REQUEST_COST,
      mediumRequestCost: MEDIUM_REQUEST_COST,
    };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}
