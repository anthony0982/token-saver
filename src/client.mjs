// A small MCP client for the server in this package. Used by doctor, the tests and the benchmark.

import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const CLI_FILE = fileURLToPath(new URL("../bin/token-saver.mjs", import.meta.url));

/**
 * Start the server as a child process.
 * `roots` set: the client offers MCP roots (as VS Code's own MCP host does).
 * `roots` unset: it offers none (as VS Code's Copilot SDK agent host does).
 */
export function startClient({ cwd, env = {}, roots, args = [], name = "token-saver-client" } = {}) {
  const child = spawn(process.execPath, [CLI_FILE, "server", ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  let buffer = "";
  let stderr = "";
  let nextId = 1;

  const write = (message) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  child.stderr.on("data", (data) => (stderr += data));
  child.stdout.on("data", (data) => {
    buffer += data;
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.method === "roots/list") {
        write({ id: message.id, result: { roots: (roots ?? []).map((dir) => ({ uri: pathToFileURL(dir).href })) } });
      } else if (pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    }
  });

  const request = (method, params, timeoutMs = 60_000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out; stderr: ${stderr.slice(-400)}`));
      }, timeoutMs);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      write({ id, method, params });
    });

  return {
    request,
    async initialize() {
      const reply = await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: roots ? { roots: {} } : {},
        clientInfo: { name, version: "0" },
      });
      write({ method: "notifications/initialized" });
      return reply.result;
    },
    /** Call a tool; resolves with { text, isError }. */
    async call(toolName, toolArguments = {}, timeoutMs) {
      const reply = await request("tools/call", { name: toolName, arguments: toolArguments }, timeoutMs);
      if (reply.error) return { text: reply.error.message, isError: true };
      return {
        text: (reply.result.content ?? []).map((c) => c.text ?? "").join("\n"),
        isError: Boolean(reply.result.isError),
      };
    },
    close() {
      child.kill();
    },
    stderr: () => stderr,
  };
}
