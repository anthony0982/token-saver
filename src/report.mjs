// `token-saver report`: a local web page with the bytes and tokens kept out of context,
// per project, updated live.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import { readPrice } from "./config.mjs";
import { readConversations } from "./copilot.mjs";
import { dataRoot } from "./paths.mjs";
import { summarizeStore } from "./store.mjs";
import { BYTES_PER_TOKEN } from "./text.mjs";

export const DEFAULT_PORT = 4777;
const DAYS = 14;
// The page is for the person at this machine. A page on another site could otherwise reach
// it through a DNS name that resolves to 127.0.0.1.
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const PAGE_FILE = new URL("./report.html", import.meta.url);

/** `price` is { perMillionTokens } or null; without one, savedCost is null rather than a guess. */
function measure({ calls = 0, raw = 0, sent = 0 }, price) {
  const saved = raw - sent;
  const savedTokens = Math.round(saved / BYTES_PER_TOKEN);
  return {
    calls,
    rawBytes: raw,
    sentBytes: sent,
    savedBytes: saved,
    savedTokens,
    // Each token kept out is counted once, at the price of entering the context.
    savedCost: price ? (savedTokens / 1e6) * price.perMillionTokens : null,
    keptOut: raw ? saved / raw : 0,
  };
}

const add = (a, b) => ({ calls: a.calls + b.calls, raw: a.raw + b.raw, sent: a.sent + b.sent });
const NOTHING = { calls: 0, raw: 0, sent: 0 };

function lastDays(count) {
  const pad = (n) => String(n).padStart(2, "0");
  const now = new Date();
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (count - 1 - i));
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  });
}

const MAX_HABIT_REPORTS = 30;

/** Read daily AI usage-habit reports saved under `<dataDir>/habit-reports/YYYY-MM-DD.md`, newest first. */
export function readHabitReports(dataDir = dataRoot()) {
  const dir = join(dataDir, "habit-reports");
  if (!existsSync(dir)) return [];
  const entries = [];
  for (const name of readdirSync(dir)) {
    if (!/^\d{4}-\d{2}-\d{2}\.md$/.test(name)) continue;
    const file = join(dir, name);
    try {
      const stat = statSync(file);
      if (!stat.isFile()) continue;
      entries.push({
        day: name.slice(0, 10),
        content: readFileSync(file, "utf8"),
        updatedAt: stat.mtimeMs,
      });
    } catch {
      // ignore unreadable report file
    }
  }
  entries.sort((a, b) => b.day.localeCompare(a.day));
  return entries.slice(0, MAX_HABIT_REPORTS);
}

/** Totals for every project that has recorded at least one call. */
export function collect(dataDir = dataRoot()) {
  const root = join(dataDir, "projects");
  const price = readPrice(dataDir);
  const projects = [];
  const byDay = new Map();
  let total = NOTHING;
  let today = NOTHING;
  let unreadable = 0;

  for (const id of existsSync(root) ? readdirSync(root) : []) {
    const file = join(root, id, "store.db");
    if (!existsSync(file)) continue;
    let summary;
    try {
      summary = summarizeStore(file, DAYS);
    } catch {
      unreadable++;
      continue;
    }
    if (!summary || !summary.all.calls) continue;
    total = add(total, summary.all);
    today = add(today, summary.today);
    for (const d of summary.daily) byDay.set(d.day, add(byDay.get(d.day) ?? NOTHING, d));
    projects.push({
      id,
      path: summary.project ?? null,
      name: summary.project ? basename(summary.project) : null,
      ...measure(summary.all, price),
      lastAt: summary.all.lastAt,
      today: measure(summary.today, price),
      tools: summary.tools.map((t) => ({ tool: t.tool, ...measure(t, price) })),
    });
  }
  projects.sort((a, b) => b.savedTokens - a.savedTokens || b.lastAt - a.lastAt);

  return {
    bytesPerToken: BYTES_PER_TOKEN,
    price,
    total: measure(total, price),
    today: measure(today, price),
    daily: lastDays(DAYS).map((day) => ({ day, ...measure(byDay.get(day) ?? NOTHING, price) })),
    projects,
    unreadable,
    copilot: readConversations(),
    habitReports: readHabitReports(dataDir),
  };
}

/** Start the report server. Resolves once it is listening; rejects if the port is taken. */
export function startReport({ port = DEFAULT_PORT, dataDir = dataRoot(), intervalMs = 2000 } = {}) {
  const page = readFileSync(PAGE_FILE);
  const streams = new Set();
  let lastSent = "";

  const server = createServer((req, res) => {
    if (!LOCAL_HOST.test(req.headers.host ?? "")) {
      res.writeHead(403, { "content-type": "text/plain" }).end("token-saver report only answers on localhost\n");
      return;
    }
    const path = new URL(req.url, "http://localhost").pathname;
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET" }).end();
    } else if (path === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(page);
    } else if (path === "/api/summary") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(collect(dataDir)));
    } else if (path === "/api/stream") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" });
      lastSent = JSON.stringify(collect(dataDir));
      res.write(`retry: 2000\n\ndata: ${lastSent}\n\n`);
      streams.add(res);
      req.on("close", () => streams.delete(res));
    } else {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found\n");
    }
  });

  // One read of the stores per tick, however many pages are open; nothing is read while none is.
  const timer = setInterval(() => {
    if (!streams.size) return;
    const data = JSON.stringify(collect(dataDir));
    const message = data === lastSent ? ": no change\n\n" : `data: ${data}\n\n`;
    lastSent = data;
    for (const stream of streams) stream.write(message);
  }, intervalMs);

  return new Promise((resolve, reject) => {
    server.once("error", (err) => {
      clearInterval(timer);
      reject(err);
    });
    server.listen(port, "127.0.0.1", () => {
      resolve({
        url: `http://localhost:${server.address().port}/`,
        close() {
          clearInterval(timer);
          for (const stream of streams) stream.end();
          server.close();
          server.closeAllConnections();
        },
      });
    });
  });
}
