// Per-project SQLite store: indexed text (FTS5, BM25 ranking) and a log of bytes saved.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { projectDbFile } from "./paths.mjs";
import { chunk, tokenize, byteLength } from "./text.mjs";

// node:sqlite prints an ExperimentalWarning on load in some Node versions; keep stderr quiet.
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
  if (type === "ExperimentalWarning") return;
  return emitWarning.call(process, warning, ...rest);
};
const { DatabaseSync } = await import("node:sqlite");
process.emitWarning = emitWarning;

const MAX_QUERY_TERMS = 32;
const KEEP_DAYS = 30;

export class Store {
  constructor(file) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS sources (
        id INTEGER PRIMARY KEY, label TEXT UNIQUE, bytes INTEGER, lines INTEGER, stamp TEXT, created_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY, source_id INTEGER, start_line INTEGER, end_line INTEGER, text TEXT
      );
      CREATE INDEX IF NOT EXISTS chunks_source ON chunks (source_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5 (tokens);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY, ts INTEGER, session TEXT, tool TEXT, raw_bytes INTEGER, sent_bytes INTEGER
      );
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    `);
    this.#dropOlderThan(Date.now() - KEEP_DAYS * 24 * 3600 * 1000);
  }

  close() {
    this.db.close();
  }

  setMeta(key, value) {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  getSource(label) {
    return this.db.prepare("SELECT id, label, bytes, lines, stamp FROM sources WHERE label = ?").get(label);
  }

  /** Index `text` under `label`, replacing what was stored under that label before. */
  addSource(label, text, stamp = "") {
    const parts = chunk(text);
    const lines = text.split("\n").length;
    this.db.exec("BEGIN");
    try {
      const old = this.getSource(label);
      if (old) this.#deleteSource(old.id);
      const { lastInsertRowid } = this.db
        .prepare("INSERT INTO sources (label, bytes, lines, stamp, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(label, byteLength(text), lines, stamp, Date.now());
      const id = Number(lastInsertRowid);
      const addChunk = this.db.prepare("INSERT INTO chunks (source_id, start_line, end_line, text) VALUES (?, ?, ?, ?)");
      const addTokens = this.db.prepare("INSERT INTO chunks_fts (rowid, tokens) VALUES (?, ?)");
      for (const p of parts) {
        const row = addChunk.run(id, p.startLine, p.endLine, p.text);
        addTokens.run(Number(row.lastInsertRowid), tokenize(p.text).join(" "));
      }
      this.db.exec("COMMIT");
      return { id, label, bytes: byteLength(text), lines, chunks: parts.length };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Best-matching chunks for a free-text query. Terms are OR-ed and ranked with BM25,
   * so chunks that match more, and rarer, terms come first.
   * `source` narrows the search: a numeric id, or part of a label.
   */
  search(query, { source, limit = 5 } = {}) {
    const terms = [...new Set(tokenize(query))].slice(0, MAX_QUERY_TERMS);
    if (!terms.length) return { terms, hits: [] };
    const where = ["chunks_fts MATCH ?"];
    const args = [terms.map((t) => `"${t}"`).join(" OR ")];
    if (typeof source === "number" || /^\d+$/.test(String(source ?? ""))) {
      where.push("c.source_id = ?");
      args.push(Number(source));
    } else if (source) {
      where.push("instr(s.label, ?) > 0");
      args.push(String(source));
    }
    const hits = this.db
      .prepare(
        `SELECT c.source_id AS sourceId, s.label, c.start_line AS startLine, c.end_line AS endLine, c.text
           FROM chunks_fts
           JOIN chunks c ON c.id = chunks_fts.rowid
           JOIN sources s ON s.id = c.source_id
          WHERE ${where.join(" AND ")}
          ORDER BY chunks_fts.rank
          LIMIT ?`,
      )
      .all(...args, limit);
    return { terms, hits };
  }

  sourceCount() {
    return this.db.prepare("SELECT COUNT(*) AS n FROM sources").get().n;
  }

  recordEvent(session, tool, rawBytes, sentBytes) {
    this.db
      .prepare("INSERT INTO events (ts, session, tool, raw_bytes, sent_bytes) VALUES (?, ?, ?, ?, ?)")
      .run(Date.now(), session, tool, rawBytes, sentBytes);
  }

  /** Bytes produced vs bytes sent to the model, per tool, for one session or for all time. */
  stats(session) {
    const filter = session ? "WHERE session = ?" : "";
    const args = session ? [session] : [];
    return this.db
      .prepare(
        `SELECT tool, COUNT(*) AS calls, SUM(raw_bytes) AS raw, SUM(sent_bytes) AS sent
           FROM events ${filter} GROUP BY tool ORDER BY raw DESC`,
      )
      .all(...args);
  }

  #deleteSource(id) {
    this.db.prepare("DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE source_id = ?)").run(id);
    this.db.prepare("DELETE FROM chunks WHERE source_id = ?").run(id);
    this.db.prepare("DELETE FROM sources WHERE id = ?").run(id);
  }

  #dropOlderThan(cutoff) {
    const old = this.db.prepare("SELECT id FROM sources WHERE created_at < ?").all(cutoff);
    for (const { id } of old) this.#deleteSource(id);
  }
}

/** The store of a project. Records the project's path in it: the folder name is only a hash. */
export function openProjectStore(projectDir) {
  const store = new Store(projectDbFile(projectDir));
  store.setMeta("project", projectDir);
  return store;
}

/** A read-only connection, safe to use next to the process that is writing to the file. */
export const openReadOnly = (file) => new DatabaseSync(file, { readOnly: true });

/**
 * Totals of one store file, for the report. Opens it read-only, so it can run next to the
 * servers that are writing to it. Returns undefined for a file that is not a token-saver store.
 */
export function summarizeStore(file, days = 14) {
  const db = openReadOnly(file);
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    const hasTable = (name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
    if (!hasTable("events")) return undefined;
    const sums = "COUNT(*) AS calls, COALESCE(SUM(raw_bytes), 0) AS raw, COALESCE(SUM(sent_bytes), 0) AS sent";
    const localDay = "date(ts / 1000, 'unixepoch', 'localtime')";
    return {
      project: hasTable("meta") ? db.prepare("SELECT value FROM meta WHERE key = 'project'").get()?.value : undefined,
      all: db.prepare(`SELECT ${sums}, MAX(ts) AS lastAt FROM events`).get(),
      today: db.prepare(`SELECT ${sums} FROM events WHERE ${localDay} = date('now', 'localtime')`).get(),
      tools: db.prepare(`SELECT tool, ${sums} FROM events GROUP BY tool ORDER BY raw DESC`).all(),
      daily: db
        .prepare(`SELECT ${localDay} AS day, ${sums} FROM events WHERE ts >= ? GROUP BY day ORDER BY day`)
        .all(Date.now() - days * 24 * 3600 * 1000),
    };
  } finally {
    db.close();
  }
}
