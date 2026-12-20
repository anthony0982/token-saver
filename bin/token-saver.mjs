#!/usr/bin/env node
// token-saver command line. Each command loads only what it needs, so the hook stays fast.

const [command, ...rest] = process.argv.slice(2);

const HELP = `token-saver <command>

  setup            Register the MCP server, the hook and the instructions for VS Code (user level)
  setup --remove   Undo setup (stored data in ~/.token-saver is kept)
  doctor           Check the install, and report whether VS Code has actually used it
  stats            Show the bytes kept out of context for the project in the current directory
  report           Serve a live page with the tokens and money kept out, per project (--port N, default 4777)
  price [n] [cur]  Show or set the price of a million context tokens, used for the money in the report
  server           Run the MCP server on stdio (VS Code starts this)
  hook <event>     Handle one hook call: JSON on stdin (VS Code starts this)
`;

switch (command) {
  case "server": {
    const { serve } = await import("../src/server.mjs");
    serve({ argv: rest });
    break;
  }
  case "hook": {
    const { runHook } = await import("../src/hook.mjs");
    runHook(rest[0]);
    break;
  }
  case "setup": {
    const { install, remove } = await import("../src/setup.mjs");
    try {
      const done = rest.includes("--remove") ? remove() : install();
      console.log(done.length ? done.join("\n") : "nothing to do");
      if (!rest.includes("--remove")) console.log("\nRestart VS Code (or start a new chat), then run: token-saver doctor");
    } catch (err) {
      console.error(err.message);
      process.exitCode = 1;
    }
    break;
  }
  case "doctor": {
    const { doctor } = await import("../src/setup.mjs");
    const { checks, ok } = await doctor();
    for (const c of checks) console.log(`${c.status.padEnd(5)} ${c.name.padEnd(26)} ${c.detail}`);
    process.exitCode = ok ? 0 : 1;
    break;
  }
  case "stats": {
    const { resolveProject } = await import("../src/paths.mjs");
    const { openProjectStore } = await import("../src/store.mjs");
    const { Tools } = await import("../src/tools.mjs");
    const project = resolveProject({ argv: rest });
    const tools = new Tools({ projectDir: project.dir, store: openProjectStore(project.dir), session: "cli" });
    console.log((await tools.stats()).text);
    break;
  }
  case "report": {
    const { DEFAULT_PORT, startReport } = await import("../src/report.mjs");
    const at = rest.indexOf("--port");
    const port = at < 0 ? DEFAULT_PORT : Number(rest[at + 1]);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      console.error("--port needs a number between 0 and 65535");
      process.exitCode = 2;
      break;
    }
    try {
      const report = await startReport({ port });
      console.log(`token-saver report: ${report.url}\nUpdates live. Ctrl-C to stop.`);
    } catch (err) {
      console.error(err.code === "EADDRINUSE" ? `port ${port} is in use; try: token-saver report --port ${port + 1}` : err.message);
      process.exitCode = 1;
    }
    break;
  }
  case "price": {
    const { readPrice, writePrice } = await import("../src/config.mjs");
    const describe = (p) => `${p.perMillionTokens} ${p.currency} per million context tokens`;
    if (!rest.length) {
      const price = readPrice();
      console.log(price ? describe(price) : "no price set; set one with: token-saver price <amount per million tokens> [currency]");
      break;
    }
    try {
      console.log(`price set: ${describe(writePrice(Number(rest[0]), rest[1] ?? "USD"))}`);
    } catch (err) {
      console.error(err.message);
      process.exitCode = 2;
    }
    break;
  }
  default:
    console.log(HELP);
    process.exitCode = command && command !== "help" && command !== "--help" && command !== "-h" ? 2 : 0;
}
