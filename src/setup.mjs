// setup / remove / doctor. Everything is written at user level, so it applies to every project.

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { CLI_FILE, startClient } from "./client.mjs";
import { GUIDANCE } from "./guidance.mjs";
import { dataRoot } from "./paths.mjs";

const SERVER_KEY = "token-saver";
const MIN_NODE = [22, 13];

export function vscodeUserDirs(home = homedir(), platform = process.platform, env = process.env) {
  const base =
    platform === "darwin"
      ? join(home, "Library", "Application Support")
      : platform === "win32"
        ? (env.APPDATA ?? join(home, "AppData", "Roaming"))
        : (env.XDG_CONFIG_HOME ?? join(home, ".config"));
  return ["Code", "Code - Insiders"].map((name) => join(base, name, "User")).filter((dir) => existsSync(dir));
}

export function targets({ home = homedir(), platform, env } = {}) {
  return {
    mcpFiles: vscodeUserDirs(home, platform, env).map((dir) => join(dir, "mcp.json")),
    hookFiles: [join(home, ".copilot", "hooks", "token-saver-vscode.json"), join(home, ".copilot", "hooks", "token-saver.json")],
    instructionsFile: join(home, ".copilot", "instructions", "token-saver.instructions.md"),
  };
}

/**
 * The Node command to write into config files. Package managers install Node in a versioned
 * folder and keep a stable link on PATH (/opt/homebrew/bin/node -> ../Cellar/node/25.2.1/bin/node).
 * Prefer that link, so upgrading Node does not break the entries. An absolute path is still
 * needed: an editor started from the Dock does not have the shell's PATH.
 */
export function nodeCommand(env = process.env) {
  const real = realpathSync(process.execPath);
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, basename(process.execPath));
    try {
      if (candidate !== real && realpathSync(candidate) === real) return candidate;
    } catch {
      // not in this folder
    }
  }
  return process.execPath;
}

const serverEntry = () => ({ command: nodeCommand(), args: [CLI_FILE, "server"] });
const hookCommand = (event = "PreToolUse") => `"${nodeCommand()}" "${CLI_FILE}" hook ${event}`;

// VS Code and Copilot CLI read the same folder but expect different shapes, so each gets a file.
// UserPromptSubmit is registered only in the VS Code file so the agent host does not run it twice.
const hookFileContents = () => [
  {
    version: 1,
    hooks: {
      PreToolUse: [{ type: "command", command: hookCommand("PreToolUse"), timeout: 5 }],
      UserPromptSubmit: [{ type: "command", command: hookCommand("UserPromptSubmit"), timeout: 5 }],
    },
  },
  {
    version: 1,
    hooks: {
      preToolUse: [{ type: "command", bash: hookCommand("PreToolUse"), powershell: `& ${hookCommand("PreToolUse")}`, timeoutSec: 5 }],
    },
  },
];

const instructionsContent = () => `---\napplyTo: "**"\n---\n# token-saver\n\n${GUIDANCE}\n`;

const toJson = (value) => JSON.stringify(value, null, 2) + "\n";

function readJson(file) {
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `${file} is not plain JSON (it may contain comments), so it was left untouched. ` +
        `Add this under "servers" by hand:\n${toJson({ [SERVER_KEY]: serverEntry() })}`,
    );
  }
}

function writeIfChanged(file, content, dataDir) {
  const before = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  if (before === content) return `unchanged  ${file}`;
  if (before !== undefined) {
    const backupDir = join(dataDir, "backups");
    mkdirSync(backupDir, { recursive: true });
    copyFileSync(file, join(backupDir, `${Date.now()}-${basename(file)}`));
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return `${before === undefined ? "created" : "updated"}    ${file}`;
}

export function install(options = {}) {
  const dataDir = options.dataDir ?? dataRoot();
  const t = targets(options);
  const done = [];
  if (!t.mcpFiles.length) done.push("skipped    no VS Code user folder found; the MCP server entry was not written");
  for (const file of t.mcpFiles) {
    const config = readJson(file) ?? {};
    config.servers = { ...config.servers, [SERVER_KEY]: serverEntry() };
    done.push(writeIfChanged(file, toJson(config), dataDir));
  }
  hookFileContents().forEach((content, i) => done.push(writeIfChanged(t.hookFiles[i], toJson(content), dataDir)));
  done.push(writeIfChanged(t.instructionsFile, instructionsContent(), dataDir));
  return done;
}

export function remove(options = {}) {
  const dataDir = options.dataDir ?? dataRoot();
  const t = targets(options);
  const done = [];
  for (const file of t.mcpFiles) {
    const config = readJson(file);
    if (!config?.servers?.[SERVER_KEY]) continue;
    delete config.servers[SERVER_KEY];
    const empty = !Object.keys(config.servers).length && Object.keys(config).length === 1;
    if (empty) {
      rmSync(file);
      done.push(`removed    ${file}`);
    } else {
      done.push(writeIfChanged(file, toJson(config), dataDir));
    }
  }
  for (const file of [...t.hookFiles, t.instructionsFile]) {
    if (!existsSync(file)) continue;
    rmSync(file);
    done.push(`removed    ${file}`);
  }
  return done;
}

function nodeIsNewEnough() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
}

export async function doctor(options = {}) {
  const dataDir = options.dataDir ?? dataRoot();
  const t = targets(options);
  const checks = [];
  const add = (status, name, detail) => checks.push({ status, name, detail });

  add(nodeIsNewEnough() ? "PASS" : "FAIL", "node", `${process.versions.node} (needs ${MIN_NODE.join(".")} or later)`);

  try {
    const { Store } = await import("./store.mjs");
    const store = new Store(":memory:");
    store.addSource("probe", "体验会员 trial membership");
    const found = store.search("会员").hits.length === 1;
    store.close();
    add(found ? "PASS" : "FAIL", "index", found ? "SQLite FTS5 search works" : "FTS5 search returned nothing");
  } catch (err) {
    add("FAIL", "index", `node:sqlite with FTS5 is not available: ${err.message}`);
  }

  if (!t.mcpFiles.length) add("WARN", "mcp entry", "no VS Code user folder found");
  for (const file of t.mcpFiles) {
    let entry;
    let problem;
    try {
      entry = readJson(file)?.servers?.[SERVER_KEY];
    } catch (err) {
      problem = err.message.split("\n")[0];
    }
    const script = entry?.args?.[0];
    if (problem) add("FAIL", "mcp entry", problem);
    else if (!entry) add("FAIL", "mcp entry", `${file} has no "${SERVER_KEY}" server; run: token-saver setup`);
    else if (!script || !existsSync(script)) add("FAIL", "mcp entry", `${file} points at a missing file (${script}); run: token-saver setup`);
    else add("PASS", "mcp entry", file);
  }

  const missing = [...t.hookFiles, t.instructionsFile].filter((file) => !existsSync(file));
  add(missing.length ? "FAIL" : "PASS", "hook + instructions files", missing.length ? `missing: ${missing.join(", ")}; run: token-saver setup` : "present");

  const scratch = mkdtempSync(join(tmpdir(), "token-saver-doctor-"));
  const scratchEnv = { TOKEN_SAVER_HOME: join(scratch, "data") };
  try {
    const client = startClient({ cwd: scratch, env: scratchEnv, name: "token-saver-doctor" });
    try {
      await client.initialize();
      const list = await client.request("tools/list", {});
      const reply = await client.call("ts_run", { code: "echo ok" });
      const ok = list.result?.tools?.length === 4 && reply.text.trim() === "ok";
      add(ok ? "PASS" : "FAIL", "server round trip", ok ? "initialize, tools/list and a ts_run call work" : `unexpected reply: ${reply.text.slice(0, 120)}`);
    } finally {
      client.close();
    }
  } catch (err) {
    add("FAIL", "server round trip", err.message);
  }

  try {
    const big = join(scratch, "big.txt");
    writeFileSync(big, "x".repeat(64 * 1024));
    const run = spawnSync(process.execPath, [CLI_FILE, "hook", "PreToolUse"], {
      input: JSON.stringify({ tool_name: "read_file", tool_input: { filePath: big } }),
      env: { ...process.env, ...scratchEnv },
      encoding: "utf8",
    });
    const denied = run.status === 0 && run.stdout.includes('"deny"');
    add(denied ? "PASS" : "FAIL", "hook self-test", denied ? "a whole-file read of a large file is refused" : `exit ${run.status}: ${(run.stdout + run.stderr).slice(0, 120)}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  // The two checks below report what a real host did. Self-tests above write to a scratch
  // data folder, so they can never make these look good.
  const lastClientFile = join(dataDir, "last-client.json");
  if (existsSync(lastClientFile)) {
    const c = JSON.parse(readFileSync(lastClientFile, "utf8"));
    const project = c.project ? `, project ${c.project} (from ${c.projectSource})` : ", no tool call yet";
    add("PASS", "started by a host", `${c.name ?? "unknown client"} ${c.version ?? ""} at ${c.at}${project}`);
  } else {
    add("WARN", "started by a host", "no host has started the server yet; restart VS Code or send a new message");
  }

  const hookLog = join(dataDir, "hook.log");
  const lastHook = existsSync(hookLog) ? readFileSync(hookLog, "utf8").trim().split("\n").pop() : "";
  if (lastHook) add("PASS", "hook run by a host", `last: ${lastHook.replace(/\t/g, " ")}`);
  else add("WARN", "hook run by a host", "no host has run the hook yet; the tools and the instructions file work without it");

  return { checks, ok: !checks.some((c) => c.status === "FAIL") };
}
