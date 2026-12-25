// What conversations cost, read from GitHub Copilot's own usage log (~/.copilot/session-store.db).
//
// token-saver trims tool output, but a long conversation costs money in two other ways that
// tool output has little to do with: every request re-reads the whole conversation, and a
// pause longer than the prompt cache lifetime rewrites all of it. Both grow with the size of
// the conversation, so the report shows that size and what it costs.
//
// The file belongs to Copilot and its layout is not a public interface: anything unexpected
// makes this return null, and the report leaves the section out.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { openReadOnly } from "./store.mjs";

// Copilot bills in AI credits and logs nano-credits; 1 AI credit = $0.01 (GitHub's Copilot billing docs).
const NANO_CREDITS_PER_USD = 1e11;
/** Above this, a conversation is flagged: each request and each cache rewrite is priced on all of it. */
export const LONG_CONTEXT_TOKENS = 200_000;
// A request this large that read nothing from the cache paid for the whole conversation again.
const REWRITE_MIN_TOKENS = 50_000;
const MAX_ROWS = 12;
const DAILY_DAYS = 14;

export const copilotUsageFile = () =>
  process.env.TOKEN_SAVER_COPILOT_DB || join(process.env.COPILOT_HOME || join(homedir(), ".copilot"), "session-store.db");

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
  for (const d of JSON.parse(tokenDetailsJson ?? "[]")) prices[d.tokenType] = d.costPerBatch / d.batchSize;
  return prices;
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
    return { hours, longContextTokens: LONG_CONTEXT_TOKENS, compaction, conversations: conversations.slice(0, MAX_ROWS), dailySpend };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}
