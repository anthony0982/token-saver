import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

// Keep every test away from the real ~/.token-saver.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "token-saver-test-")));
process.env.TOKEN_SAVER_HOME = join(scratch, "data");
process.env.TOKEN_SAVER_COPILOT_DB = join(scratch, "no-copilot.db"); // never read the real usage log

const { chunk, outline, tokenize } = await import("../src/text.mjs");
const { Store } = await import("../src/store.mjs");
const { Tools, LIMITS } = await import("../src/tools.mjs");
const { decide, decideTool, normalize } = await import("../src/hook.mjs");
const { CLI_FILE, startClient } = await import("../src/client.mjs");
const { install, nodeCommand, remove, targets } = await import("../src/setup.mjs");

const { rmSync } = await import("node:fs");
after(() => rmSync(scratch, { recursive: true, force: true }));

function newProject(name) {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("text", () => {
  test("tokenize splits identifiers and pairs up CJK characters", () => {
    const tokens = tokenize("promotionTelemetry user_id 试用会员");
    for (const expected of ["promotiontelemetry", "promotion", "telemetry", "userid", "user", "id", "试用", "用会", "会员"]) {
      assert.ok(tokens.includes(expected), `missing ${expected}`);
    }
  });

  test("chunk keeps every line and its line number", () => {
    const text = Array.from({ length: 500 }, (_, i) => `line ${i + 1} ${"x".repeat(i % 40)}`).join("\n");
    const chunks = chunk(text, 400);
    assert.ok(chunks.length > 10);
    assert.equal(chunks.map((c) => c.text).join("\n"), text);
    for (const c of chunks) assert.equal(c.text.split("\n")[0].split(" ")[1], String(c.startLine));
  });

  test("outline lists declarations, not ordinary assignments", () => {
    const code = [
      "class FireflyState {",
      "    var speedX = (Random.nextFloat() - 0.5f) * 0.001f",
      "    fun update() {}",
      "}",
      "const add = (a, b) => a + b;",
      "let total = (1 + 2) * 3;",
    ].join("\n");
    assert.deepEqual(outline(code).entries.map((e) => e.line), [1, 3, 5]);
  });
});

describe("store", () => {
  test("a Chinese query finds the one chunk that is about it", () => {
    const store = new Store(":memory:");
    const filler = Array.from({ length: 300 }, (_, i) => `## 小节 ${i}\n推送配置与渠道统计说明，第 ${i} 条记录。`).join("\n");
    store.addSource("docs", `${filler}\n## 试用会员\n新用户注册后自动发放三天试用会员。\n${filler}`);
    const { hits } = store.search("试用会员怎么发放", { limit: 1 });
    assert.match(hits[0].text, /自动发放三天试用会员/);
    store.close();
  });

  test("storing under the same label replaces the old content", () => {
    const store = new Store(":memory:");
    store.addSource("run:build", "error: missing semicolon in parser.ts");
    store.addSource("run:build", "build succeeded");
    assert.equal(store.search("semicolon").hits.length, 0);
    assert.equal(store.sourceCount(), 1);
    store.close();
  });
});

describe("tools", () => {
  const dir = newProject("tools");
  const tools = new Tools({ projectDir: dir, store: new Store(":memory:"), session: "s1" });

  test("short command output comes back byte for byte", async () => {
    const reply = await tools.run({ code: "printf 'a\\nb\\n'" });
    assert.equal(reply.text, "a\nb\n");
  });

  test("a failing command reports its exit code", async () => {
    const reply = await tools.run({ code: "echo oops; exit 3" });
    assert.equal(reply.text, "oops\n[exit 3]");
  });

  test("long output is cut down, the part matching the intent survives, and it stays searchable", async () => {
    const code = "for i in $(seq 1 4000); do echo \"row $i status ok payload ........................\"; done; echo 'row 4001 FATAL 数据库连接超时 retry budget exhausted'; for i in $(seq 4002 6000); do echo \"row $i status ok payload ........................\"; done";
    const reply = await tools.run({ code, intent: "数据库连接超时 FATAL" });
    assert.ok(Buffer.byteLength(reply.text) < LIMITS.runPassThroughBytes, `reply is ${Buffer.byteLength(reply.text)} B`);
    assert.match(reply.text, /row 4001 FATAL 数据库连接超时/);

    const again = await tools.search({ queries: ["retry budget exhausted"] });
    assert.match(again.text, /row 4001 FATAL/);
  });

  test("long output without an intent returns head and tail", async () => {
    const reply = await tools.run({ code: "seq 1 5000" });
    assert.match(reply.text, /^\[token-saver\]/);
    assert.match(reply.text, /\n1\n2\n/);
    assert.match(reply.text, /lines omitted/);
    assert.match(reply.text, /\n5000\n?$/);
  });

  test("ts_read: small file whole, large file as outline, range exact, query finds the section", async () => {
    writeFileSync(join(dir, "small.txt"), "hello\nworld\n");
    assert.equal((await tools.read({ path: "small.txt" })).text, "hello\nworld\n");

    const body = Array.from({ length: 40 }, (_, i) => `    val item${i} = compute(${i})`).join("\n");
    const source = Array.from({ length: 30 }, (_, i) => `fun screen${i}() {\n${body}\n}`).join("\n\n");
    const special = `${source}\n\nfun refundOrder() {\n    // 退款时回滚会员权益\n    rollbackEntitlement()\n}\n`;
    writeFileSync(join(dir, "Big.kt"), special);
    const lines = special.split("\n");

    const outlineReply = await tools.read({ path: "Big.kt" });
    assert.ok(Buffer.byteLength(outlineReply.text) < Buffer.byteLength(special) / 10);
    const refundLine = lines.indexOf("fun refundOrder() {") + 1;
    assert.match(outlineReply.text, new RegExp(`\\n${refundLine}: fun refundOrder\\(\\) \\{`));

    const range = await tools.read({ path: "Big.kt", start_line: refundLine, end_line: refundLine + 2 });
    assert.equal(range.text.split("\n").slice(1).join("\n"), lines.slice(refundLine - 1, refundLine + 2).join("\n"));

    const found = await tools.read({ path: "Big.kt", query: "退款 回滚 会员权益" });
    assert.match(found.text, /rollbackEntitlement/);
  });
});

describe("hook", () => {
  const dir = newProject("hook");
  const big = join(dir, "big.log");
  const small = join(dir, "small.log");
  writeFileSync(big, "x".repeat(100_000));
  writeFileSync(small, "x".repeat(100));
  const vscode = (tool_name, tool_input) => decide(normalize({ tool_name, tool_input, cwd: dir }));

  test("refuses a whole-file read of a large file, in both hosts' payload shapes", () => {
    assert.match(vscode("read_file", { filePath: big }), /ts_read/);
    const cli = normalize({ toolName: "view", toolArgs: JSON.stringify({ path: "big.log" }), cwd: dir });
    assert.match(decide(cli), /ts_read/);
  });

  test("lets ranged reads, small files and its own tools through", () => {
    assert.equal(vscode("view", { path: big, view_range: [1, 50] }), undefined);
    assert.equal(vscode("read_file", { filePath: small }), undefined);
    assert.equal(vscode("token-saver-ts_read", { path: big }), undefined);
  });

  test("refuses a bare cat of a large file but not a filtered one", () => {
    assert.match(vscode("bash", { command: `cat ${big}` }), /ts_run/);
    assert.match(vscode("bash", { command: `cd ${dir} && cat big.log` }), /ts_run/);
    assert.equal(vscode("bash", { command: `cd ${dir} && cat small.log` }), undefined);
    assert.equal(vscode("bash", { command: `cat ${big} | grep -c x` }), undefined);
    assert.equal(vscode("bash", { command: "git status --short" }), undefined);
  });

  test("the command prints a deny decision both hosts can read", () => {
    const run = spawnSync(process.execPath, [CLI_FILE, "hook", "PreToolUse"], {
      input: JSON.stringify({ toolName: "view", toolArgs: JSON.stringify({ path: big }) }),
      encoding: "utf8",
    });
    const answer = JSON.parse(run.stdout);
    assert.equal(answer.permissionDecision, "deny");
    assert.equal(answer.hookSpecificOutput.permissionDecision, "deny");
  });

  test("requires explicit confirmation when a subagent requests Claude or GPT-6.1+", () => {
    const askClaude = decideTool(normalize({ tool_name: "task", tool_input: { model: "claude-opus-5.6", prompt: "hi" } }));
    assert.equal(askClaude?.decision, "ask");
    assert.match(askClaude.reason, /claude-opus-5\.6/);

    const askGpt61 = decideTool(normalize({ tool_name: "task", tool_input: { model: "gpt-6.1-terra", prompt: "hi" } }));
    assert.equal(askGpt61?.decision, "ask");
    assert.match(askGpt61.reason, /gpt-6\.1-terra/);

    assert.equal(decideTool(normalize({ tool_name: "task", tool_input: { model: "gemini-4-neon", prompt: "hi" } })), undefined);
    assert.equal(decideTool(normalize({ tool_name: "task", tool_input: { model: "gpt-6-sol", prompt: "hi" } })), undefined);

    const run = spawnSync(process.execPath, [CLI_FILE, "hook", "PreToolUse"], {
      input: JSON.stringify({ tool_name: "task", tool_input: { model: "gpt-6.2-astra", prompt: "refactor" } }),
      encoding: "utf8",
    });
    const answer = JSON.parse(run.stdout);
    assert.equal(answer.permissionDecision, "ask");
    assert.equal(answer.hookSpecificOutput.permissionDecision, "ask");
  });
});

describe("server", () => {
  const project = newProject("server-project");
  const other = newProject("server-other");

  async function pwdSeenBy(options) {
    const client = startClient(options);
    try {
      await client.initialize();
      return (await client.call("ts_run", { code: "pwd" })).text.trim();
    } finally {
      client.close();
    }
  }

  test("lists four tools", async () => {
    const client = startClient({ cwd: project });
    try {
      const info = await client.initialize();
      assert.equal(info.serverInfo.name, "token-saver");
      const list = await client.request("tools/list", {});
      assert.deepEqual(list.result.tools.map((t) => t.name), ["ts_run", "ts_read", "ts_search", "ts_stats"]);
    } finally {
      client.close();
    }
  });

  test("uses the working directory when the host offers no roots", async () => {
    assert.equal(await pwdSeenBy({ cwd: project }), project);
  });

  test("an unexpanded ${workspaceFolder} argument is ignored", async () => {
    assert.equal(await pwdSeenBy({ cwd: project, args: ["--workspace-folder", "${workspaceFolder}"] }), project);
  });

  test("prefers the client's roots over the working directory", async () => {
    assert.equal(await pwdSeenBy({ cwd: project, roots: [other] }), other);
  });
});

describe("setup", () => {
  const home = join(scratch, "home");
  const options = { home, platform: "linux", env: {}, dataDir: join(scratch, "setup-data") };
  const mcpFile = join(home, ".config", "Code", "User", "mcp.json");
  mkdirSync(join(home, ".config", "Code", "User"), { recursive: true });
  const existing = { servers: { other: { command: "other-server" } }, inputs: [] };

  test("adds its entry next to existing servers, is idempotent, and remove puts things back", () => {
    writeFileSync(mcpFile, JSON.stringify(existing));
    install(options);
    const config = JSON.parse(readFileSync(mcpFile, "utf8"));
    assert.deepEqual(config.servers.other, existing.servers.other);
    assert.deepEqual(config.servers["token-saver"].args, [CLI_FILE, "server"]);
    const t = targets(options);
    for (const file of [...t.hookFiles, t.instructionsFile]) assert.ok(existsSync(file), file);

    assert.ok(install(options).every((line) => line.startsWith("unchanged")));

    remove(options);
    assert.deepEqual(JSON.parse(readFileSync(mcpFile, "utf8")), existing);
    for (const file of [...t.hookFiles, t.instructionsFile]) assert.ok(!existsSync(file), file);
  });

  test("prefers a stable link to Node on PATH over the versioned install path", () => {
    const bin = join(scratch, "stable-bin");
    mkdirSync(bin, { recursive: true });
    symlinkSync(process.execPath, join(bin, "node"));
    assert.equal(nodeCommand({ PATH: `${join(scratch, "nowhere")}:${bin}` }), join(bin, "node"));
    assert.equal(nodeCommand({ PATH: join(scratch, "nowhere") }), process.execPath);
  });

  test("leaves an mcp.json with comments untouched", () => {
    const withComments = '{\n  // my servers\n  "servers": {}\n}\n';
    writeFileSync(mcpFile, withComments);
    assert.throws(() => install(options), /not plain JSON/);
    assert.equal(readFileSync(mcpFile, "utf8"), withComments);
  });
});

describe("report", () => {
  const dataDir = join(scratch, "report-data");
  const storeFile = (id) => join(dataDir, "projects", id, "store.db");

  const big = new Store(storeFile("aaaa"));
  big.setMeta("project", "/work/shop-api");
  big.recordEvent("s", "ts_run", 100_000, 2_000);
  big.recordEvent("s", "ts_read", 40_000, 4_000);
  big.close();
  const unnamed = new Store(storeFile("bbbb")); // written before paths were recorded
  unnamed.recordEvent("s", "ts_run", 10_000, 1_000);
  new Store(storeFile("cccc")).close(); // never used

  test("adds up each project and all of them, largest saving first", async () => {
    const { collect } = await import("../src/report.mjs");
    const report = collect(dataDir);
    assert.deepEqual(report.projects.map((p) => [p.name, p.path, p.savedTokens]), [
      ["shop-api", "/work/shop-api", 33_500],
      [null, null, 2_250],
    ]);
    assert.equal(report.projects[0].keptOut, 134 / 140);
    assert.deepEqual(report.projects[0].tools.map((t) => [t.tool, t.calls]), [["ts_run", 1], ["ts_read", 1]]);
    assert.equal(report.total.savedTokens, 35_750);
    assert.equal(report.today.calls, 3);
    assert.equal(report.daily.length, 14);
    assert.equal(report.daily.at(-1).savedTokens, 35_750);
  });

  test("serves the page and pushes a new total when a call is recorded", async () => {
    const { startReport } = await import("../src/report.mjs");
    const report = await startReport({ port: 0, dataDir, intervalMs: 30 });
    try {
      const page = await fetch(report.url);
      assert.match(page.headers.get("content-type"), /text\/html/);
      const html = await page.text();
      assert.match(html, /Daily money saved \(last 14 days, all projects\)/);
      assert.match(html, /EventSource\("\/api\/stream"\)/);

      const stream = await fetch(`${report.url}api/stream`);
      const reader = stream.body.getReader();
      const decoder = new TextDecoder();
      let text = "";
      const nextTotal = async () => {
        for (;;) {
          const match = /data: (\{.*\})\n\n/.exec(text);
          if (match) {
            text = text.slice(match.index + match[0].length);
            return JSON.parse(match[1]).total.savedTokens;
          }
          text += decoder.decode((await reader.read()).value, { stream: true });
        }
      };
      assert.equal(await nextTotal(), 35_750);
      unnamed.recordEvent("s", "ts_run", 8_000, 0);
      assert.equal(await nextTotal(), 37_750);
      await reader.cancel();
    } finally {
      report.close();
      unnamed.close();
    }
  });

  test("refuses requests that did not come in through localhost", async () => {
    const { startReport } = await import("../src/report.mjs");
    const { request } = await import("node:http");
    const report = await startReport({ port: 0, dataDir });
    try {
      const status = await new Promise((resolve, reject) => {
        const req = request(`${report.url}api/summary`, { headers: { host: "evil.example" } }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on("error", reject);
        req.end();
      });
      assert.equal(status, 403);
    } finally {
      report.close();
    }
  });
});

describe("report money", () => {
  const dataDir = join(scratch, "report-money");
  const store = new Store(join(dataDir, "projects", "aaaa", "store.db"));
  store.recordEvent("s", "ts_run", 4_000_000, 0); // one million tokens kept out
  store.close();

  test("shows no amount until a price is set, then tokens times the price", async () => {
    const { collect } = await import("../src/report.mjs");
    const { writePrice } = await import("../src/config.mjs");
    assert.equal(collect(dataDir).price, null);
    assert.equal(collect(dataDir).total.savedCost, null);
    assert.equal(collect(dataDir).daily.at(-1).savedCost, null);

    writePrice(12.5, "usd", dataDir);
    const report = collect(dataDir);
    assert.deepEqual(report.price, { perMillionTokens: 12.5, currency: "USD" });
    assert.equal(report.total.savedCost, 12.5);
    assert.equal(report.projects[0].today.savedCost, 12.5);
    assert.equal(report.daily.at(-1).savedCost, 12.5);
    assert.throws(() => writePrice(1, "dollars", dataDir), /not a currency code/);
  });
});

describe("conversation cost", () => {
  const file = join(scratch, "copilot-usage.db");
  const iso = (minutesAgo) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const localDay = (offset) => {
    const day = new Date();
    day.setDate(day.getDate() + offset);
    day.setHours(12, 0, 0, 0);
    return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  };
  const atLocalDay = (offset) => {
    const day = new Date();
    day.setDate(day.getDate() + offset);
    day.setHours(12, 0, 0, 0);
    return day.toISOString();
  };
  const details = JSON.stringify([
    { batchSize: 1_000_000, costPerBatch: 20e9, tokenType: "cache_read" },
    { batchSize: 1_000_000, costPerBatch: 1000e9, tokenType: "cache_write" },
  ]);

  test("reports the size of each conversation and what re-reading and rewriting it costs", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT);
             CREATE TABLE assistant_usage_events (id INTEGER PRIMARY KEY, session_id TEXT, model TEXT, input_tokens INTEGER,
               cache_read_tokens INTEGER, cache_write_tokens INTEGER, total_nano_aiu INTEGER, initiator TEXT,
               token_details_json TEXT, created_at TEXT)`);
    db.prepare("INSERT INTO sessions VALUES (?, ?)").run("aaaaaaaa-long", "/work/shop-api");
    db.prepare("INSERT INTO sessions VALUES (?, ?)").run("bbbbbbbb-short", "/work/site");
    const add = db.prepare("INSERT INTO assistant_usage_events (session_id, model, input_tokens, cache_read_tokens, cache_write_tokens, total_nano_aiu, initiator, token_details_json, created_at) VALUES (?, 'm', ?, ?, ?, ?, ?, ?, ?)");
    add.run("aaaaaaaa-long", 300_000, 0, 300_000, 300e9, "agent", details, iso(60 * 30)); // older than the window
    add.run("aaaaaaaa-long", 480_000, 0, 480_000, 480e9, "user", details, iso(60)); // rewrote the conversation
    add.run("aaaaaaaa-long", 500_000, 499_000, 1_000, 11e9, "agent", details, iso(50));
    add.run("bbbbbbbb-short", 40_000, 39_000, 1_000, 2e9, "agent", details, iso(10));
    add.run("bbbbbbbb-short", 41_000, 41_000, 0, 5e9, "compaction", details, iso(5));
    db.close();

    const { readConversations } = await import("../src/copilot.mjs");
    const [long, short] = readConversations(file).conversations;
    assert.deepEqual(
      { name: long.name, contextTokens: long.contextTokens, long: long.long, requests: long.requests, rewrites: long.rewrites },
      { name: "shop-api", contextTokens: 500_000, long: true, requests: 2, rewrites: 1 },
    );
    assert.equal(long.rereadCost, 0.1); // 500K tokens at 20 credits per million, 1 credit = $0.01
    assert.equal(long.rewriteCost, 5);
    assert.equal(long.spent, 4.91);
    assert.equal(long.rewriteSpent, 4.8);
    assert.deepEqual([short.contextTokens, short.long, short.compactedSince], [40_000, false, true]);
  });

  test("estimates net money saved by compactions minus the compaction call cost", async () => {
    const compFile = join(scratch, "copilot-compaction.db");
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(compFile);
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT);
             CREATE TABLE assistant_usage_events (id INTEGER PRIMARY KEY, session_id TEXT, model TEXT, input_tokens INTEGER,
               cache_read_tokens INTEGER, cache_write_tokens INTEGER, total_nano_aiu INTEGER, initiator TEXT,
               token_details_json TEXT, created_at TEXT)`);
    db.prepare("INSERT INTO sessions VALUES (?, ?)").run("cccccccc-comp", "/work/app");
    const add = db.prepare("INSERT INTO assistant_usage_events (session_id, model, input_tokens, cache_read_tokens, cache_write_tokens, total_nano_aiu, initiator, token_details_json, created_at) VALUES (?, 'm', ?, ?, ?, ?, ?, ?, ?)");
    // Compacted from 500K, costing $0.50 (50e9 nano-credits).
    add.run("cccccccc-comp", 500_000, 490_000, 10_000, 50e9, "compaction", details, iso(30));
    // Subsequent cache-hit request at 100K avoids 400K cache_read ($0.08).
    add.run("cccccccc-comp", 100_000, 95_000, 5_000, 10e9, "agent", details, iso(20));
    // Subsequent cache-miss rewrite at 100K avoids 400K cache_write ($4.00).
    add.run("cccccccc-comp", 100_000, 0, 100_000, 100e9, "user", details, iso(5));
    db.close();

    const { readConversations } = await import("../src/copilot.mjs");
    const report = readConversations(compFile);
    assert.equal(report.compaction.count, 1);
    assert.ok(Math.abs(report.compaction.avoided - 4.08) < 1e-9);
    assert.ok(Math.abs(report.compaction.cost - 0.5) < 1e-9);
    assert.ok(Math.abs(report.compaction.net - 3.58) < 1e-9);
    assert.equal(report.conversations[0].compactions, 1);
    assert.ok(Math.abs(report.conversations[0].compactionSaved - 3.58) < 1e-9);
  });

  test("sums actual usage costs by local day for the last 14 days", async () => {
    const dailyFile = join(scratch, "copilot-daily.db");
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dailyFile);
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT);
             CREATE TABLE assistant_usage_events (id INTEGER PRIMARY KEY, session_id TEXT, model TEXT, input_tokens INTEGER,
               cache_read_tokens INTEGER, cache_write_tokens INTEGER, total_nano_aiu INTEGER, initiator TEXT,
               token_details_json TEXT, created_at TEXT)`);
    db.prepare("INSERT INTO sessions VALUES (?, ?)").run("dddddddd-daily", "/work/daily");
    const add = db.prepare("INSERT INTO assistant_usage_events (session_id, model, input_tokens, cache_read_tokens, cache_write_tokens, total_nano_aiu, initiator, token_details_json, created_at) VALUES (?, 'm', 100, 0, 100, ?, 'agent', ?, ?)");
    add.run("dddddddd-daily", 200e9, details, atLocalDay(0));
    add.run("dddddddd-daily", 350e9, details, atLocalDay(0));
    add.run("dddddddd-daily", 125e9, details, atLocalDay(-1));
    add.run("dddddddd-daily", 900e9, details, atLocalDay(-15));
    db.close();

    const { readConversations } = await import("../src/copilot.mjs");
    const { dailySpend } = readConversations(dailyFile);
    assert.equal(dailySpend.length, 14);
    assert.deepEqual(dailySpend.at(-1), { day: localDay(0), requests: 2, spent: 5.5 });
    assert.deepEqual(dailySpend.at(-2), { day: localDay(-1), requests: 1, spent: 1.25 });
    assert.deepEqual(dailySpend.at(-3), { day: localDay(-2), requests: 0, spent: 0 });
  });

  test("summarizes today spend by model, project, task and recommends cheaper safe alternatives for top 5", async () => {
    const todayFile = join(scratch, "copilot-today.db");
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(todayFile);
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, summary TEXT);
             CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, timestamp TEXT);
             CREATE TABLE assistant_usage_events (id INTEGER PRIMARY KEY, session_id TEXT, model TEXT, input_tokens INTEGER,
               output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, total_nano_aiu INTEGER,
               initiator TEXT, token_details_json TEXT, created_at TEXT)`);
    const mkDetails = (input, cacheRead, cacheWrite, output) =>
      JSON.stringify([
        { tokenType: "input", batchSize: 1e6, costPerBatch: input * 1e11 },
        { tokenType: "cache_read", batchSize: 1e6, costPerBatch: cacheRead * 1e11 },
        { tokenType: "cache_write", batchSize: 1e6, costPerBatch: cacheWrite * 1e11 },
        { tokenType: "output", batchSize: 1e6, costPerBatch: output * 1e11 },
      ]);
    const fableDetails = mkDetails(8, 0.2, 10, 40);
    const geminiDetails = mkDetails(3, 0.15, 0, 15);
    const kimiDetails = mkDetails(2, 0.2, 2, 10);
    const lunaDetails = mkDetails(0.07, 0.007, 0.0875, 0.35);

    db.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run("sess-1111", "/work/demo-app", "demo feature A");
    db.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run("sess-2222", "/work/demo-app", "demo batch job");
    db.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run("sess-3333", "/work/demo-cli", "demo cli tool");
    db.prepare("INSERT INTO turns VALUES (?, ?, ?, ?)").run("sess-1111", 0, "implement demo feature A", atLocalDay(0));
    db.prepare("INSERT INTO turns VALUES (?, ?, ?, ?)").run("sess-2222", 0, "continue the batch job", atLocalDay(0));
    db.prepare("INSERT INTO turns VALUES (?, ?, ?, ?)").run("sess-3333", 0, "build a demo cli tool", atLocalDay(0));

    const add = db.prepare(
      `INSERT INTO assistant_usage_events
        (session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_nano_aiu, initiator, token_details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'agent', ?, ?)`,
    );
    // Yesterday reference rows so kimi-k3.1-pro, gpt-6-luna and gemini-4-neon have realistic 30-day avg costs
    add.run("sess-3333", "kimi-k3.1-pro", 10_000, 1_000, 0, 0, 3e9, kimiDetails, atLocalDay(-1)); // $0.03 -> medium
    add.run("sess-3333", "gpt-6-luna", 10_000, 1_000, 0, 0, 0.12e9, lunaDetails, atLocalDay(-1)); // $0.0012 -> cheap
    for (let i = 0; i < 6; i++) {
      add.run("sess-3333", "gemini-4-neon", 5_000, 500, 4_000, 0, 1e9, geminiDetails, atLocalDay(-1)); // $0.01 each -> avg $0.07875 (medium)
    }
    // Today's events
    add.run("sess-1111", "claude-fable-5.2", 300_000, 10_000, 0, 300_000, 340e9, fableDetails, atLocalDay(0)); // $3.40, rewrite + long context
    add.run("sess-2222", "gemini-4-neon", 200_000, 5_000, 100_000, 0, 39e9, geminiDetails, atLocalDay(0)); // $0.39, batch task
    add.run("sess-3333", "gemini-4-neon", 50_000, 2_000, 0, 0, 18e9, geminiDetails, atLocalDay(0)); // $0.18
    db.close();

    const { readConversations } = await import("../src/copilot.mjs");
    const { isExpensiveModel } = await import("../src/router.mjs");
    const report = readConversations(todayFile);
    const { todaySpend } = report;

    assert.equal(todaySpend.day, localDay(0));
    assert.equal(todaySpend.requests, 3);
    assert.ok(Math.abs(todaySpend.spent - 3.97) < 1e-6);
    assert.deepEqual(
      todaySpend.byModel.map((m) => [m.model, m.expensive]),
      [
        ["claude-fable-5.2", true],
        ["gemini-4-neon", false],
      ],
    );
    assert.deepEqual(
      todaySpend.byProject.map((p) => p.name),
      ["demo-app", "demo-cli"],
    );
    assert.equal(todaySpend.top5Alternatives.length, 3);

    const [first, second] = todaySpend.top5Alternatives;
    assert.equal(first.model, "claude-fable-5.2");
    assert.equal(first.recommended.model, "gemini-4-neon");
    assert.equal(isExpensiveModel(first.recommended.model), false);
    assert.ok(first.recommended.estSpent < first.spent);
    assert.ok(Math.abs(first.recommended.estSpent - 1.05) < 1e-6); // 300k*$3/1M + 10k*$15/1M = $1.05
    assert.match(first.contextTip, /Peak context/);
    assert.match(first.contextTip, /cache rewrite/);

    assert.equal(second.model, "gemini-4-neon");
    assert.equal(second.recommended.model, "gpt-6-luna");
    assert.ok(second.recommended.saved > 0.35);
    assert.deepEqual(
      report.modelPrices.map((x) => [x.rank, x.model, x.tier, x.expensive]),
      [
        [1, "claude-fable-5.2", "pricey", true], // $3.40 / req
        [2, "gemini-4-neon", "medium", false], // $0.07875 / req
        [3, "kimi-k3.1-pro", "medium", false], // $0.03 / req
        [4, "gpt-6-luna", "cheap", false], // $0.0012 / req
      ],
    );
    assert.ok(Math.abs(report.modelPrices[0].avgCost - 3.4) < 1e-9);
    assert.ok(Math.abs(report.modelPrices[1].avgCost - 0.07875) < 1e-9);
  });

  test("collect reads daily habit reports newest first", async () => {
    const dir = join(scratch, "habits-home");
    mkdirSync(join(dir, "habit-reports"), { recursive: true });
    writeFileSync(join(dir, "habit-reports", "2026-12-26.md"), "## Day 1\n- tip 1\n");
    writeFileSync(join(dir, "habit-reports", "2026-12-27.md"), "## Day 2\n- tip 2\n");
    writeFileSync(join(dir, "habit-reports", "notes.txt"), "ignored");
    const { readHabitReports } = await import("../src/report.mjs");
    const reports = readHabitReports(dir);
    assert.deepEqual(
      reports.map((r) => r.day),
      ["2026-12-27", "2026-12-26"],
    );
    assert.match(reports[0].content, /Day 2/);
  });

  test("a missing or unexpected usage log gives null instead of failing", async () => {
    const { readConversations } = await import("../src/copilot.mjs");
    assert.equal(readConversations(join(scratch, "absent.db")), null);
    writeFileSync(join(scratch, "not-a-db.db"), "hello");
    assert.equal(readConversations(join(scratch, "not-a-db.db")), null);
  });
});

describe("model router", () => {
  test("falls back to the Claude/GPT-6.1+ name rule when no price is recorded", async () => {
    const { isExpensiveModel } = await import("../src/router.mjs");
    const noPrices = new Map();
    for (const model of [
      "claude-fable-5.2",
      "claude-opus-5.6",
      "openrouter/OpenRouter/anthropic/claude-sonnet-5.6",
      "gpt-6.1-terra",
      "gpt-6.1-sol",
      "gpt-6.2-astra",
      "gpt-6.3-astra",
      "gpt-6.10-pro",
      "gpt-7-sol",
      "openrouter/OpenRouter/openai/gpt-6.3-astra",
    ]) {
      assert.equal(isExpensiveModel(model, noPrices), true, `expected ${model} to be expensive`);
    }
    for (const model of ["gpt-6-sol", "gpt-6.0-astra", "gpt-5.6-luna", "gpt-5.3-codex", "gpt-oss-120b", "gemini-4-neon", "kimi-k3.1-pro", ""]) {
      assert.equal(isExpensiveModel(model, noPrices), false, `expected ${model} to be allowed`);
    }
  });

  test("classifies models into pricey / medium / cheap by Price(Cost / request), not by name", async () => {
    const { isExpensiveModel, modelPriceTier, EXPENSIVE_REQUEST_COST, MEDIUM_REQUEST_COST } = await import("../src/router.mjs");
    assert.equal(EXPENSIVE_REQUEST_COST, 0.1);
    assert.equal(MEDIUM_REQUEST_COST, 0.02);
    assert.equal(modelPriceTier(0.32), "pricey");
    assert.equal(modelPriceTier(0.1), "medium");
    assert.equal(modelPriceTier(0.05), "medium");
    assert.equal(modelPriceTier(0.02), "medium");
    assert.equal(modelPriceTier(0.009), "cheap");

    const prices = new Map([
      ["gpt-6.1-terra", { avgCost: 0.009 }],
      ["gpt-6.1-sol", { avgCost: 0.034 }],
      ["claude-sonnet-5.5", { avgCost: 0.029 }],
      ["gpt-6.2-astra", { avgCost: 0.071 }],
      ["claude-fable-5.2", { avgCost: 0.324 }],
      ["gpt-6.3-astra", { avgCost: 0.149 }],
    ]);
    assert.equal(isExpensiveModel("gpt-6.1-terra", prices), false);
    assert.equal(isExpensiveModel("gpt-6.1-sol", prices), false);
    assert.equal(isExpensiveModel("claude-sonnet-5.5", prices), false);
    assert.equal(isExpensiveModel("gpt-6.2-astra", prices), false);
    assert.equal(isExpensiveModel("claude-fable-5.2", prices), true);
    assert.equal(isExpensiveModel("gpt-6.3-astra", prices), true);
    // Unpriced models still fall back to the name rule.
    assert.equal(isExpensiveModel("claude-opus-5.6", prices), true);
    assert.equal(isExpensiveModel("gpt-7-sol", prices), true);
  });

  test("reads per-model average cost per request and latest token rates from the Copilot usage log", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const file = join(scratch, "price-table.db");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE assistant_usage_events (id INTEGER PRIMARY KEY, model TEXT, total_nano_aiu INTEGER, token_details_json TEXT, created_at TEXT)");
    const details = (input, output) =>
      JSON.stringify([
        { tokenType: "input", batchSize: 1e6, costPerBatch: input * 1e11 },
        { tokenType: "output", batchSize: 1e6, costPerBatch: output * 1e11 },
      ]);
    const add = db.prepare("INSERT INTO assistant_usage_events (model, total_nano_aiu, token_details_json, created_at) VALUES (?, ?, ?, ?)");
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    add.run("gpt-6.1-terra", 1e9, details(1, 5), yesterday); // $0.01
    add.run("gpt-6.1-terra", 0.8e9, details(0.7, 3.5), new Date().toISOString()); // $0.008 -> avg $0.009
    add.run("claude-fable-5.2", 32e9, details(8, 40), new Date().toISOString()); // $0.32 -> pricey
    db.close();

    const previous = process.env.TOKEN_SAVER_COPILOT_DB;
    process.env.TOKEN_SAVER_COPILOT_DB = file;
    try {
      const { readModelPriceTable, isExpensiveModel } = await import("../src/router.mjs");
      const table = readModelPriceTable({ refresh: true });
      const terra = table.get("gpt-6.1-terra");
      assert.equal(terra.input, 0.7);
      assert.equal(terra.output, 3.5);
      assert.ok(Math.abs(terra.avgCost - 0.009) < 1e-9);
      assert.equal(isExpensiveModel("gpt-6.1-terra", table), false);
      assert.equal(isExpensiveModel("claude-fable-5.2", table), true);
    } finally {
      if (previous === undefined) delete process.env.TOKEN_SAVER_COPILOT_DB;
      else process.env.TOKEN_SAVER_COPILOT_DB = previous;
    }
  });

  test("classifies simple, standard, and complex prompts into safe non-expensive models", async () => {
    const { classifyPrompt, isExpensiveModel, isStandaloneConfirmation, isExplicitConfirmation } = await import("../src/router.mjs");
    assert.equal(isStandaloneConfirmation("continue"), true);
    assert.equal(isStandaloneConfirmation("confirm use"), true);
    assert.equal(isExplicitConfirmation("confirm use: run the demo"), true);
    assert.equal(isStandaloneConfirmation("确认继续"), true);
    assert.equal(classifyPrompt("再看看").tier, "simple");
    assert.equal(classifyPrompt("再看看").model, "kimi-k3.1-pro");
    assert.equal(classifyPrompt("为什么报错了？").tier, "simple");
    assert.equal(classifyPrompt("在后台表格里加一列最后活跃时间并改文案").tier, "simple");
    assert.equal(classifyPrompt("在后台表格里加一列最后活跃时间并改文案").model, "kimi-k3.1-pro");
    assert.equal(classifyPrompt("帮我修复登录按钮点击无响应的 bug 并补一个单元测试").tier, "standard");
    assert.equal(classifyPrompt("帮我修复登录按钮点击无响应的 bug 并补一个单元测试").model, "gemini-4-neon");
    assert.equal(classifyPrompt("帮我重新做一下整个微服务的分布式架构设计和并发死锁排查").tier, "complex");
    assert.equal(classifyPrompt("帮我重新做一下整个微服务的分布式架构设计和并发死锁排查").model, "gemini-4-neon");
    assert.equal(isExpensiveModel(classifyPrompt("帮我重新做一下整个微服务的分布式架构设计和并发死锁排查").model), false);
  });

  test("blocks configured expensive models and flags confirmation + high-token risks", async () => {
    const { classifyPrompt, routerContext } = await import("../src/router.mjs");
    const blocked = classifyPrompt("帮我做架构重构", { complex: "claude-fable-5.2" });
    assert.equal(blocked.model, "gemini-4-neon");
    assert.equal(blocked.blockedConfiguredModel, "claude-fable-5.2");
    assert.match(routerContext(blocked), /blocked by the expensive-model policy/i);

    const active = classifyPrompt("帮我修复这个 bug", undefined, { activeModel: "gpt-6.2-sol" });
    assert.equal(active.expensiveActive, true);
    assert.equal(active.requiresConfirmation, true);
    assert.match(routerContext(active), /\[CONFIRMATION REQUIRED\].*gpt-6\.2-sol/);

    const mentioned = classifyPrompt("用 claude-opus-5.6 对整个仓库做大规模会话重建和全面审计");
    assert.equal(mentioned.requiresConfirmation, true);
    assert.equal(mentioned.highTokenRisk, true);
    assert.deepEqual(mentioned.mentionedExpensiveModels, ["claude-opus-5.6"]);
    const ctx = routerContext(mentioned);
    assert.match(ctx, /\[CONFIRMATION REQUIRED\].*claude-opus-5\.6/);
    assert.match(ctx, /\[HIGH-TOKEN RISK\]/);
  });

  test("UserPromptSubmit hook emits additionalContext with the chosen model and skips slash commands", async () => {
    const run = (payload) =>
      spawnSync(process.execPath, [CLI_FILE, "hook", "UserPromptSubmit"], {
        input: JSON.stringify(typeof payload === "string" ? { prompt: payload } : payload),
        encoding: "utf8",
        env: { ...process.env, TOKEN_SAVER_HOME: join(scratch, "router-hook-home") },
      });

    const normal = run("帮我新增一个导出 CSV 的接口");
    assert.equal(normal.status, 0);
    const out = JSON.parse(normal.stdout);
    assert.match(out.additionalContext, /complexity=standard/);
    assert.match(out.additionalContext, /recommended_model=gemini-4-neon/);
    assert.match(out.additionalContext, /NEVER auto-use expensive models/);
    assert.equal(out.hookSpecificOutput.hookEventName, "UserPromptSubmit");

    const onExpensive = run({ prompt: "对全仓库做大规模批量重构", model: "claude-sonnet-5.6" });
    assert.equal(onExpensive.status, 0);
    const expOut = JSON.parse(onExpensive.stdout);
    assert.equal(expOut.decision, "block");
    assert.equal(expOut.continue, false);
    assert.match(expOut.reason, /claude-sonnet-5\.6/);
    assert.match(expOut.reason, /large-scale session rebuild|high token/);

    const slash = run("/compact");
    assert.equal(slash.status, 0);
    assert.equal(slash.stdout.trim(), "");
  });

  test("blocks unconfirmed Claude/GPT-6.1+ prompts before model invocation and allows AskUserQuestion fallback", () => {
    const copilotHome = join(scratch, "copilot-home-e2e");
    const tsHome = join(scratch, "ts-home-e2e");
    const sid = "test-claude-session-1";
    const sessionDir = join(copilotHome, "session-state", sid);
    mkdirSync(sessionDir, { recursive: true });
    const eventsFile = join(sessionDir, "events.jsonl");
    writeFileSync(
      eventsFile,
      [
        JSON.stringify({ type: "session.start", data: { selectedModel: "auto" } }),
        JSON.stringify({ type: "session.model_change", data: { newModel: "claude-fable-5.2" } }),
      ].join("\n") + "\n",
    );
    const env = { ...process.env, COPILOT_HOME: copilotHome, TOKEN_SAVER_HOME: tsHome };
    const runHookEvent = (event, payload) =>
      spawnSync(process.execPath, [CLI_FILE, "hook", event], {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env,
      });

    // 1. UserPromptSubmit without payload.model detects claude-fable-5.2 from events.jsonl and blocks before hitting the model.
    const prompt1 = runHookEvent("UserPromptSubmit", { sessionId: sid, prompt: "运行最新版到安卓手机" });
    assert.equal(prompt1.status, 0);
    const out1 = JSON.parse(prompt1.stdout);
    assert.equal(out1.decision, "block");
    assert.equal(out1.continue, false);
    assert.match(out1.reason, /claude-fable-5\.2/);

    // 2. PreToolUse denies ordinary tools and token-saver tools until confirmed, while allowing ask_user / AskUserQuestion.
    const blockedTsRun = runHookEvent("PreToolUse", {
      sessionId: sid,
      tool_name: "token-saver-ts_run",
      tool_input: { code: "ls" },
    });
    assert.equal(JSON.parse(blockedTsRun.stdout).permissionDecision, "deny");
    assert.match(JSON.parse(blockedTsRun.stdout).permissionDecisionReason, /claude-fable-5\.2/);

    for (const askTool of ["ask_user", "AskUserQuestion"]) {
      const allowedAsk = runHookEvent("PreToolUse", {
        sessionId: sid,
        tool_name: askTool,
        tool_input: { message: "Confirm using claude-fable-5.2?" },
      });
      assert.equal(allowedAsk.stdout.trim(), "", `${askTool} should not be blocked`);
    }

    // 3. Explicit user confirmation (inline or standalone) unlocks the prompt and tools for this session.
    const confirmReply = runHookEvent("UserPromptSubmit", { sessionId: sid, prompt: "确认使用：运行最新版到安卓手机" });
    const confirmedOut = JSON.parse(confirmReply.stdout);
    assert.equal(confirmedOut.decision, undefined);
    assert.match(confirmedOut.additionalContext, /\[CONFIRMED\].*claude-fable-5\.2/);
    const allowedAfterConfirm = runHookEvent("PreToolUse", {
      sessionId: sid,
      tool_name: "token-saver-ts_run",
      tool_input: { code: "ls" },
    });
    assert.equal(allowedAfterConfirm.stdout.trim(), "");

    // 4. A high-token / session-rebuild prompt on the same expensive model is blocked again until re-confirmed.
    const highTokenPrompt = runHookEvent("UserPromptSubmit", {
      sessionId: sid,
      prompt: "对整个仓库做大规模会话重建和批量重构",
    });
    const highOut = JSON.parse(highTokenPrompt.stdout);
    assert.equal(highOut.decision, "block");
    assert.match(highOut.reason, /large-scale session rebuild|high token/);
    const blockedHighToken = runHookEvent("PreToolUse", {
      sessionId: sid,
      tool_name: "bash",
      tool_input: { command: "git status" },
    });
    assert.equal(JSON.parse(blockedHighToken.stdout).permissionDecision, "deny");
    assert.match(JSON.parse(blockedHighToken.stdout).permissionDecisionReason, /high-token/i);

    // 5. Completing an accepted AskUserQuestion / ask_user call in events.jsonl also unlocks tools.
    writeFileSync(
      eventsFile,
      [
        JSON.stringify({ type: "session.start", data: { selectedModel: "auto" } }),
        JSON.stringify({ type: "session.model_change", data: { newModel: "claude-fable-5.2" } }),
        JSON.stringify({ type: "user.message", data: { content: "对整个仓库做大规模会话重建和批量重构" } }),
        JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "call_1", toolName: "AskUserQuestion", model: "claude-fable-5.2" } }),
        JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "call_1", success: true, result: { content: "approved" } } }),
      ].join("\n") + "\n",
    );
    const allowedAfterAsk = runHookEvent("PreToolUse", {
      sessionId: sid,
      tool_name: "bash",
      tool_input: { command: "git status" },
    });
    assert.equal(allowedAfterAsk.stdout.trim(), "");
  });

  test("blocks overkill models for simple tasks until user confirms", async () => {
    const { classifyPrompt } = await import("../src/router.mjs");
    const overkill = classifyPrompt("部署并运行到手机", undefined, { activeModel: "gemini-4-neon" });
    assert.equal(overkill.tier, "simple");
    assert.equal(overkill.overkillActive, true);
    assert.equal(overkill.requiresConfirmation, true);

    const matched = classifyPrompt("实现一个新的 API 接口", undefined, { activeModel: "gemini-4-neon" });
    assert.equal(matched.tier, "standard");
    assert.equal(matched.overkillActive, false);
    assert.equal(matched.requiresConfirmation, false);

    const env = { ...process.env, TOKEN_SAVER_HOME: join(scratch, "overkill-home") };
    const run = (event, payload) =>
      spawnSync(process.execPath, [CLI_FILE, "hook", event], { input: JSON.stringify(payload), encoding: "utf8", env });

    const blocked = run("UserPromptSubmit", {
      sessionId: "sess-overkill-1",
      model: "gemini-4-neon",
      prompt: "运行到手机",
    });
    assert.equal(blocked.status, 0);
    const out1 = JSON.parse(blocked.stdout);
    assert.equal(out1.decision, "block");
    assert.match(out1.reason, /gemini-4-neon/);
    assert.match(out1.reason, /kimi-k3\.1-pro/);

    const toolBlocked = run("PreToolUse", {
      sessionId: "sess-overkill-1",
      model: "gemini-4-neon",
      tool_name: "bash",
      tool_input: { command: "echo hi" },
    });
    assert.equal(JSON.parse(toolBlocked.stdout).permissionDecision, "deny");

    const ack = run("UserPromptSubmit", {
      sessionId: "sess-overkill-1",
      model: "gemini-4-neon",
      prompt: "确认继续",
    });
    assert.equal(JSON.parse(ack.stdout).decision, undefined);

    const allowedNext = run("UserPromptSubmit", {
      sessionId: "sess-overkill-1",
      model: "gemini-4-neon",
      prompt: "运行到手机",
    });
    const out3 = JSON.parse(allowedNext.stdout);
    assert.equal(out3.decision, undefined);
    assert.match(out3.additionalContext, /\[CONFIRMED\]/);

    const inlineAllowed = run("UserPromptSubmit", {
      sessionId: "sess-overkill-1",
      model: "gemini-4-neon",
      prompt: "确认使用 运行到手机",
    });
    assert.equal(JSON.parse(inlineAllowed.stdout).decision, undefined);
  });
});
