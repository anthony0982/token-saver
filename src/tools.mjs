// The four tools. The rule they share: short results go back unchanged, long results are
// stored in the project index and only the useful part goes back.

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { runCode, DEFAULT_TIMEOUT_MS } from "./sandbox.mjs";
import { BYTES_PER_TOKEN, byteLength, formatBytes, headTail, outline, snippet } from "./text.mjs";

export const LIMITS = {
  runPassThroughBytes: 4096,
  // Same size the hook lets a native read through whole: below it, an outline only adds a round trip.
  readPassThroughBytes: 16 * 1024,
  rangeMaxLines: 400,
  matchesPerReply: 4,
  searchReplyChars: 3600,
};

const oneLine = (s) => s.replace(/\s+/g, " ").trim();

function renderHits(hits, terms, maxChars, withLabel) {
  return hits
    .map((hit) => {
      const s = snippet(hit.text, hit.startLine, terms, maxChars);
      const where = `lines ${s.startLine}-${s.endLine}`;
      return `── ${withLabel ? `${hit.label} · ` : ""}${where}\n${s.text}`;
    })
    .join("\n");
}

export class Tools {
  constructor({ projectDir, store, session }) {
    this.projectDir = projectDir;
    this.store = store;
    this.session = session;
  }

  async call(name, args = {}) {
    switch (name) {
      case "ts_run":
        return this.run(args);
      case "ts_read":
        return this.read(args);
      case "ts_search":
        return this.search(args);
      case "ts_stats":
        return this.stats();
      default:
        return { text: `unknown tool "${name}"`, isError: true };
    }
  }

  #done(tool, rawBytes, text) {
    const sent = byteLength(text);
    this.store.recordEvent(this.session, tool, Math.max(rawBytes, sent), sent);
    return { text };
  }

  #resolve(path) {
    return isAbsolute(path) ? path : join(this.projectDir, path);
  }

  async run({ language = "shell", code, file, intent, timeout_ms }) {
    if (typeof code !== "string" || !code.trim()) return { text: "ts_run needs `code`", isError: true };
    const result = await runCode({
      language,
      code,
      file: file ? this.#resolve(file) : undefined,
      cwd: this.projectDir,
      timeoutMs: timeout_ms ?? DEFAULT_TIMEOUT_MS,
    });
    let status = "";
    if (result.timedOut) status = "[timed out]";
    else if (result.truncated) status = "[stopped: more than 20 MB of output]";
    else if (result.exitCode !== 0) status = `[exit ${result.exitCode}]`;

    const output = result.output;
    const raw = byteLength(output);
    if (raw <= LIMITS.runPassThroughBytes) {
      const text = status ? `${output}${output.endsWith("\n") || !output ? "" : "\n"}${status}` : output;
      return this.#done("ts_run", raw, text || "(no output)");
    }

    const source = this.store.addSource(`run:${oneLine(code).slice(0, 80)}`, output);
    let body;
    let shown = "head and tail";
    if (intent) {
      const { terms, hits } = this.store.search(intent, { source: source.id, limit: LIMITS.matchesPerReply });
      if (hits.length) {
        body = renderHits(hits, terms, 600, false);
        shown = `best matches for "${oneLine(intent)}"`;
      }
    }
    body ??= headTail(output);
    const header =
      `[token-saver] ${formatBytes(raw)}, ${source.lines} lines stored as source ${source.id}${status ? ` ${status}` : ""}. ` +
      `Showing ${shown}. More: ts_search({queries:[...], source:${source.id}})`;
    return this.#done("ts_run", raw, `${header}\n${body}`);
  }

  async read({ path, query, start_line, end_line }) {
    if (typeof path !== "string" || !path) return { text: "ts_read needs `path`", isError: true };
    const file = this.#resolve(path);
    let stat;
    try {
      stat = statSync(file);
    } catch {
      return { text: `no such file: ${file}`, isError: true };
    }
    if (!stat.isFile()) return { text: `not a file: ${file}`, isError: true };
    const buffer = readFileSync(file);
    if (buffer.subarray(0, 8000).includes(0)) {
      return this.#done("ts_read", 0, `${path}: binary file, ${formatBytes(stat.size)}`);
    }
    const text = buffer.toString("utf8");
    const lines = text.split("\n");

    if (start_line != null || end_line != null) {
      const from = Math.max(1, Math.trunc(start_line ?? 1));
      const wanted = Math.trunc(end_line ?? from + LIMITS.rangeMaxLines - 1);
      const to = Math.min(lines.length, wanted, from + LIMITS.rangeMaxLines - 1);
      const note = wanted > to && to < lines.length ? ` (capped at ${LIMITS.rangeMaxLines} lines per call)` : "";
      const body = lines.slice(from - 1, to).join("\n");
      // A range read is already the minimal read, so no saving is claimed for it.
      return this.#done("ts_read", 0, `[${path} lines ${from}-${to} of ${lines.length}${note}]\n${body}`);
    }

    if (stat.size <= LIMITS.readPassThroughBytes && !query) return this.#done("ts_read", stat.size, text);

    const label = `file:${relative(this.projectDir, file) || file}`;
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    let source = this.store.getSource(label);
    if (!source || source.stamp !== stamp) source = this.store.addSource(label, text, stamp);
    const about = `${path}: ${formatBytes(stat.size)}, ${lines.length} lines`;

    if (query) {
      const { terms, hits } = this.store.search(query, { source: source.id, limit: LIMITS.matchesPerReply });
      if (hits.length) {
        const header = `[token-saver] ${about}. Best matches for "${oneLine(query)}" (read more with start_line/end_line):`;
        return this.#done("ts_read", stat.size, `${header}\n${renderHits(hits, terms, 600, false)}`);
      }
    }

    const { entries, total } = outline(text);
    const miss = query ? `No match for "${oneLine(query)}". ` : "";
    if (!entries.length) {
      const header = `[token-saver] ${about}. ${miss}Head and tail below; pass \`query\` or start_line/end_line for a part.`;
      return this.#done("ts_read", stat.size, `${header}\n${headTail(text, 900, 500)}`);
    }
    const count = total > entries.length ? `${total} declarations, outermost ${entries.length} shown` : `${total} declarations`;
    const header = `[token-saver] ${about}. ${miss}Outline (${count}); pass \`query\` or start_line/end_line for a part.`;
    const body = entries.map((e) => `${e.line}: ${e.text}`).join("\n");
    return this.#done("ts_read", stat.size, `${header}\n${body}`);
  }

  async search({ queries, query, source, limit }) {
    const list = (Array.isArray(queries) ? queries : [queries ?? query]).filter((q) => typeof q === "string" && q.trim());
    if (!list.length) return { text: "ts_search needs `queries`", isError: true };
    if (!this.store.sourceCount()) {
      return this.#done("ts_search", 0, "Nothing is stored for this project yet. ts_run and ts_read store long output automatically.");
    }
    const perQuery = Math.min(Math.max(Math.trunc(limit ?? 3), 1), 8);
    const maxChars = Math.min(600, Math.max(250, Math.floor(LIMITS.searchReplyChars / (list.length * perQuery))));
    const sections = list.map((q) => {
      const { terms, hits } = this.store.search(q, { source, limit: perQuery });
      return `## ${oneLine(q)}\n${hits.length ? renderHits(hits, terms, maxChars, true) : "(no match)"}`;
    });
    // What re-reading the sources would have cost is unknown, so no saving is claimed for a search.
    return this.#done("ts_search", 0, sections.join("\n"));
  }

  async stats() {
    const line = (label, rows) => {
      const raw = rows.reduce((a, r) => a + r.raw, 0);
      const sent = rows.reduce((a, r) => a + r.sent, 0);
      const calls = rows.reduce((a, r) => a + r.calls, 0);
      const pct = raw ? ((1 - sent / raw) * 100).toFixed(1) : "0.0";
      return { text: `${label}${calls} calls, ${formatBytes(raw)} produced → ${formatBytes(sent)} sent (${pct}% kept out)`, raw, sent };
    };
    const session = line("this session: ", this.store.stats(this.session));
    const allRows = this.store.stats();
    const all = line("all time:     ", allRows);
    const perTool = allRows.map((r) => line(`  ${r.tool.padEnd(10)}`, [r]).text);
    const tokens = Math.round((all.raw - all.sent) / BYTES_PER_TOKEN);
    const text = [
      `token-saver · ${this.projectDir}`,
      session.text,
      all.text,
      ...perTool,
      `about ${tokens.toLocaleString("en-US")} tokens kept out (estimate: ${BYTES_PER_TOKEN} bytes per token)`,
      `stored sources: ${this.store.sourceCount()}`,
    ].join("\n");
    return { text };
  }
}
