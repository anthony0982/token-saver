#!/usr/bin/env node
// Measures what token-saver keeps out of context for a list of tasks.
//
//   node bench/bench.mjs bench/tasks.example.json [--cwd <project dir>] [--preview]
//
// Each task has the shell command an agent would run without token-saver ("raw") and the
// token-saver calls that answer the same question ("calls"). Both sides include what the model
// has to write (the command, or the tool arguments), not only what comes back.
//
// Token counts use gpt-tokenizer (o200k_base) when it is installed
// (npm i --no-save gpt-tokenizer); otherwise they are estimated at 4 bytes per token.

import { execSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startClient } from "../src/client.mjs";

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const tasksFile = argv.find((a) => !a.startsWith("--") && a !== flag("--cwd"));
if (!tasksFile) {
  console.error("usage: node bench/bench.mjs <tasks.json> [--cwd <project dir>] [--preview]");
  process.exit(2);
}
const cwd = resolve(flag("--cwd") ?? process.cwd());
const preview = argv.includes("--preview");
const tasks = JSON.parse(readFileSync(tasksFile, "utf8"));

const bytes = (s) => Buffer.byteLength(s, "utf8");
let tokens = (s) => Math.ceil(bytes(s) / 4);
let tokenizer = "estimate, 4 bytes per token";
try {
  const { encode } = await import("gpt-tokenizer/encoding/o200k_base");
  tokens = (s) => encode(s).length;
  tokenizer = "o200k_base";
} catch {
  // not installed: keep the estimate
}

function rawOutput(command) {
  try {
    return execSync(command, { cwd, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  } catch (err) {
    return err.stdout ?? "";
  }
}

// A scratch data folder: the benchmark must not show up in the user's own stats.
const dataDir = mkdtempSync(join(tmpdir(), "token-saver-bench-"));
const client = startClient({ cwd, env: { TOKEN_SAVER_HOME: dataDir }, name: "token-saver-bench" });
await client.initialize();

const rows = [];
for (const task of tasks) {
  const rawText = JSON.stringify({ command: task.raw }) + rawOutput(task.raw);
  let sent = "";
  let failed = false;
  const replies = [];
  for (const [name, args] of task.calls) {
    const reply = await client.call(name, args, 600_000);
    failed ||= reply.isError;
    sent += JSON.stringify({ name, arguments: args }) + reply.text;
    replies.push(reply.text);
  }
  rows.push({ id: task.id, rawBytes: bytes(rawText), rawTokens: tokens(rawText), sentBytes: bytes(sent), sentTokens: tokens(sent), failed });
  if (preview) console.log(`--- ${task.id}\n${replies.join("\n").slice(0, 400)}\n`);
}

const definitions = await client.request("tools/list", {});
const definitionTokens = tokens(JSON.stringify(definitions.result.tools));
client.close();
rmSync(dataDir, { recursive: true, force: true });

const saved = (raw, sent) => `${((1 - sent / raw) * 100).toFixed(1)}%`;
const pad = (v, n) => String(v).padStart(n);
console.log(`tokenizer: ${tokenizer}\n`);
console.log(`${"task".padEnd(6)}${pad("raw B", 10)}${pad("raw tok", 10)}${pad("sent B", 9)}${pad("sent tok", 10)}${pad("saved", 9)}`);
for (const r of rows) {
  console.log(
    `${r.id.padEnd(6)}${pad(r.rawBytes, 10)}${pad(r.rawTokens, 10)}${pad(r.sentBytes, 9)}${pad(r.sentTokens, 10)}${pad(saved(r.rawTokens, r.sentTokens), 9)}${r.failed ? "  TOOL ERROR" : ""}`,
  );
}
const sum = (key) => rows.reduce((a, r) => a + r[key], 0);
console.log(
  `${"total".padEnd(6)}${pad(sum("rawBytes"), 10)}${pad(sum("rawTokens"), 10)}${pad(sum("sentBytes"), 9)}${pad(sum("sentTokens"), 10)}${pad(saved(sum("rawTokens"), sum("sentTokens")), 9)}`,
);
console.log(`\ntool definitions (sent with every request): ${definitionTokens} tokens`);
