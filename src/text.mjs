// Text helpers: search tokens, chunking, and the excerpts that go back to the model.

const CJK_CLASS = "\\u3040-\\u30ff\\u3400-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff";
const RUN = new RegExp(`[A-Za-z0-9_]+|[${CJK_CLASS}]+`, "g");
const CJK_START = new RegExp(`^[${CJK_CLASS}]`);
const WORD_SPLIT = /_+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/;

/**
 * Search tokens for indexing and querying.
 * CJK text has no word breaks, so it is indexed as overlapping two-character pairs;
 * identifiers are indexed whole and by their camelCase / snake_case parts.
 */
export function tokenize(text) {
  const out = [];
  for (const [run] of text.matchAll(RUN)) {
    if (CJK_START.test(run)) {
      if (run.length === 1) out.push(run);
      for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2));
      continue;
    }
    const whole = run.replace(/_/g, "").toLowerCase();
    if (!whole) continue;
    out.push(whole);
    const parts = run.split(WORD_SPLIT).filter(Boolean);
    if (parts.length > 1) for (const p of parts) out.push(p.toLowerCase());
  }
  return out;
}

const BOUNDARY = /^(#{1,6} |commit [0-9a-f]{7,40}\b|diff --git |@@ )/;

/** Split text into chunks of about `target` characters, on line boundaries, keeping line numbers. */
export function chunk(text, target = 1200) {
  const chunks = [];
  let buf = [];
  let size = 0;
  let start = 1;
  const flush = (endLine) => {
    if (buf.length) chunks.push({ startLine: start, endLine, text: buf.join("\n") });
    buf = [];
    size = 0;
  };
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const n = i + 1;
    if (line.length > target * 2) {
      // One very long line (minified code, a JSON blob): cut it by length.
      flush(n - 1);
      for (let p = 0; p < line.length; p += target) {
        chunks.push({ startLine: n, endLine: n, text: line.slice(p, p + target) });
      }
      continue;
    }
    const startsSection = size > target * 0.3 && BOUNDARY.test(line);
    if (startsSection || size + line.length > target) flush(n - 1);
    if (!buf.length) start = n;
    buf.push(line);
    size += line.length + 1;
  }
  flush(lines.length);
  return chunks;
}

/** The window of lines inside a chunk that matches the most query terms, at most `maxChars` long. */
export function snippet(chunkText, startLine, terms, maxChars = 600) {
  const lines = chunkText.split("\n").map((l) => (l.length > maxChars ? l.slice(0, maxChars) : l));
  if (chunkText.length <= maxChars) {
    return { text: chunkText, startLine, endLine: startLine + lines.length - 1 };
  }
  const wanted = new Set(terms);
  const score = lines.map((l) => {
    let s = 0;
    for (const t of new Set(tokenize(l))) if (wanted.has(t)) s++;
    return s;
  });
  let best = { from: 0, to: 0, score: -1 };
  for (let from = 0; from < lines.length; from++) {
    let chars = 0;
    let sum = 0;
    let to = from;
    while (to < lines.length && chars + lines[to].length + 1 <= maxChars) {
      chars += lines[to].length + 1;
      sum += score[to];
      to++;
    }
    if (to === from) to = from + 1;
    if (sum > best.score) best = { from, to, score: sum };
  }
  return {
    text: lines.slice(best.from, best.to).join("\n"),
    startLine: startLine + best.from,
    endLine: startLine + best.to - 1,
  };
}

/** The first and last lines of a long text, with a note for what was left out. */
export function headTail(text, headChars = 1300, tailChars = 900) {
  const lines = text.split("\n");
  const cap = (l, max) => (l.length > max ? l.slice(0, max) + " …" : l);
  const head = [];
  let used = 0;
  let i = 0;
  for (; i < lines.length; i++) {
    const l = cap(lines[i], headChars);
    if (used + l.length + 1 > headChars && head.length) break;
    head.push(l);
    used += l.length + 1;
  }
  const tail = [];
  used = 0;
  let j = lines.length - 1;
  for (; j >= i; j--) {
    const l = cap(lines[j], tailChars);
    if (used + l.length + 1 > tailChars && tail.length) break;
    tail.unshift(l);
    used += l.length + 1;
  }
  const omitted = j - i + 1;
  if (omitted <= 0) return [...head, ...tail].join("\n");
  return [...head, `… [${omitted} lines omitted] …`, ...tail].join("\n");
}

const DECLARATION = new RegExp(
  "^\\s*(?:(?:export|default|public|private|protected|internal|open|abstract|final|static|async|override|suspend|inline|data|sealed|pub|unsafe|extern)\\s+)*" +
    "(?:function\\*?|class|interface|struct|enum|fun|func|def|fn|trait|impl|object|protocol|extension|namespace|module|type)\\s+[\\w$<`(]",
);
// `const f = (a, b) => …` or `const f = function …`; a plain `var x = (expr)` is not a declaration.
const ASSIGNED_FUNCTION =
  /^\s*(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s*)?(?:function\b|\([^()]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>)/;
const HEADING = /^#{1,4} /;

/** Declarations and headings with their line numbers, so a model can pick a range to read. */
export function outline(text, maxEntries = 60) {
  let entries = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 400) continue;
    if (DECLARATION.test(line) || ASSIGNED_FUNCTION.test(line) || HEADING.test(line)) {
      entries.push({ line: i + 1, indent: line.length - line.trimStart().length, text: line.trim().slice(0, 100) });
    }
  }
  const total = entries.length;
  if (total > maxEntries) {
    // Too many: keep the outermost declarations first.
    const indents = [...new Set(entries.map((e) => e.indent))].sort((a, b) => a - b);
    let kept = [];
    for (const level of indents) {
      const next = entries.filter((e) => e.indent <= level);
      if (next.length > maxEntries && kept.length) break;
      kept = next;
      if (kept.length >= maxEntries) break;
    }
    entries = kept.slice(0, maxEntries);
  }
  return { entries, total };
}

export const byteLength = (s) => Buffer.byteLength(s, "utf8");

/** Used wherever bytes are shown as tokens. An estimate: the real ratio depends on the model and the text. */
export const BYTES_PER_TOKEN = 4;

export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
