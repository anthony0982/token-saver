// Minimal MCP server over stdio (newline-delimited JSON-RPC). No dependencies.

import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { GUIDANCE } from "./guidance.mjs";
import { dataRoot, projectDbFile, resolveProject, workspaceArg } from "./paths.mjs";
import { LANGUAGES } from "./sandbox.mjs";
import { Store } from "./store.mjs";
import { Tools } from "./tools.mjs";

const ROOTS_TIMEOUT_MS = 2000;

export const TOOL_DEFINITIONS = [
  {
    name: "ts_run",
    description:
      "Run code in the project directory. Short output comes back unchanged. Long output is stored and only part " +
      "comes back: the sections matching `intent` if given, else head and tail. Best: write code that prints only " +
      "the answer. `file` is passed to the code as $TS_FILE.",
    inputSchema: {
      type: "object",
      properties: {
        language: { type: "string", enum: LANGUAGES, default: "shell" },
        code: { type: "string" },
        intent: { type: "string", description: "What you are looking for in the output" },
        file: { type: "string" },
        timeout_ms: { type: "integer", minimum: 1, maximum: 600000 },
      },
      required: ["code"],
    },
  },
  {
    name: "ts_read",
    description:
      "Read a file without flooding context. Small files come back whole. Larger ones return an outline with line " +
      "numbers, or the sections matching `query`, or exactly start_line..end_line.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        query: { type: "string" },
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 },
      },
      required: ["path"],
    },
  },
  {
    name: "ts_search",
    description:
      "Search what ts_run and ts_read stored earlier in this project. Several queries per call. `source` narrows " +
      "to one stored source (its number, or part of its label).",
    inputSchema: {
      type: "object",
      properties: {
        queries: { type: "array", items: { type: "string" }, minItems: 1 },
        source: { type: ["integer", "string"] },
        limit: { type: "integer", minimum: 1, maximum: 8 },
      },
      required: ["queries"],
    },
  },
  {
    name: "ts_stats",
    description: "Report how many bytes token-saver kept out of context in this project.",
    inputSchema: { type: "object", properties: {} },
  },
];

function noteClient(info) {
  // Lets `token-saver doctor` say which host last started the server, and when.
  try {
    mkdirSync(dataRoot(), { recursive: true });
    writeFileSync(join(dataRoot(), "last-client.json"), JSON.stringify({ ...info, at: new Date().toISOString() }));
  } catch {
    // diagnostics only
  }
}

export function serve({ argv = process.argv.slice(2), cwd = process.cwd(), input = process.stdin, output = process.stdout } = {}) {
  const session = randomUUID();
  const waiting = new Map();
  let client = {};
  let clientCapabilities = {};
  let toolsPromise;

  const send = (message) => output.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

  function listRoots() {
    return new Promise((resolve) => {
      const id = `ts-roots-${randomUUID()}`;
      const timer = setTimeout(() => {
        waiting.delete(id);
        resolve([]);
      }, ROOTS_TIMEOUT_MS);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        const roots = message.result?.roots ?? [];
        resolve(
          roots.flatMap((root) => {
            try {
              return root.uri?.startsWith("file://") ? [fileURLToPath(root.uri)] : [];
            } catch {
              return [];
            }
          }),
        );
      });
      send({ id, method: "roots/list" });
    });
  }

  async function createTools() {
    const roots = !workspaceArg(argv) && clientCapabilities.roots ? await listRoots() : [];
    const project = resolveProject({ argv, roots, cwd });
    noteClient({ ...client, project: project.dir, projectSource: project.source });
    return new Tools({ projectDir: project.dir, store: new Store(projectDbFile(project.dir)), session });
  }

  async function handle(message) {
    const { id, method, params } = message;
    if (method === undefined) {
      waiting.get(id)?.(message);
      waiting.delete(id);
      return;
    }
    if (id === undefined) return; // notification
    switch (method) {
      case "initialize":
        client = { name: params?.clientInfo?.name, version: params?.clientInfo?.version };
        clientCapabilities = params?.capabilities ?? {};
        noteClient(client);
        send({
          id,
          result: {
            protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "token-saver", version: "0.1.0" },
            instructions: GUIDANCE,
          },
        });
        return;
      case "ping":
        send({ id, result: {} });
        return;
      case "tools/list":
        send({ id, result: { tools: TOOL_DEFINITIONS } });
        return;
      case "tools/call": {
        let result;
        try {
          toolsPromise ??= createTools();
          const tools = await toolsPromise;
          result = await tools.call(params?.name, params?.arguments ?? {});
        } catch (err) {
          result = { text: `token-saver error: ${err?.message ?? err}`, isError: true };
        }
        send({ id, result: { content: [{ type: "text", text: result.text }], ...(result.isError ? { isError: true } : {}) } });
        return;
      }
      default:
        send({ id, error: { code: -32601, message: `method not found: ${method}` } });
    }
  }

  const lines = createInterface({ input });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      send({ id: null, error: { code: -32700, message: "parse error" } });
      return;
    }
    handle(message).catch((err) => console.error(`token-saver: ${err?.stack ?? err}`));
  });
  lines.on("close", () => process.exit(0));
}
