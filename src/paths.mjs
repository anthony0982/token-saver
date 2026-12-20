// Where token-saver keeps its data, and which directory counts as "the project".

import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const dataRoot = () => process.env.TOKEN_SAVER_HOME || join(homedir(), ".token-saver");

function usableDir(p) {
  // A host that does not expand variables passes "${workspaceFolder}" through literally.
  if (!p || p.includes("${")) return undefined;
  try {
    return statSync(p).isDirectory() ? realpathSync(p) : undefined;
  } catch {
    return undefined;
  }
}

export function workspaceArg(argv) {
  const i = argv.indexOf("--workspace-folder");
  return i < 0 ? undefined : usableDir(argv[i + 1]);
}

/**
 * Pick the project directory from whatever the host provides, in order of how explicit it is:
 * a --workspace-folder argument, the client's MCP roots, then the working directory.
 * Hosts differ in which of these they supply, so none of them is required.
 */
export function resolveProject({ argv = [], roots = [], cwd = process.cwd() } = {}) {
  const fromArg = workspaceArg(argv);
  if (fromArg) return { dir: fromArg, source: "argument" };
  for (const root of roots) {
    const dir = usableDir(root);
    if (dir) return { dir, source: "roots" };
  }
  const home = usableDir(homedir());
  const here = usableDir(cwd);
  if (here && here !== "/" && here !== home) return { dir: here, source: "cwd" };
  return { dir: home ?? here ?? "/", source: "home" };
}

export function projectDbFile(dir) {
  const key = createHash("sha256").update(dir).digest("hex").slice(0, 16);
  return join(dataRoot(), "projects", key, "store.db");
}
