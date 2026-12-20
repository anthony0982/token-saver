// Runs model-written code in a child process and captures what it prints.
// This is not a security boundary: the code runs with the same rights as the user's terminal.

import { spawn } from "node:child_process";

const MAX_CAPTURE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 600_000;

const isWindows = process.platform === "win32";

const RUNTIMES = {
  shell: (code) => (isWindows ? ["cmd.exe", ["/d", "/s", "/c", code]] : ["/bin/sh", ["-c", code]]),
  python: (code) => [isWindows ? "python" : "python3", ["-c", code]],
  javascript: (code) => [process.execPath, ["-e", code]],
};

export const LANGUAGES = Object.keys(RUNTIMES);

/** Resolves with { output, exitCode, timedOut, truncated }; stdout and stderr are merged. */
export function runCode({ language = "shell", code, file, cwd, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    const runtime = RUNTIMES[language];
    if (!runtime) {
      resolve({ output: `unknown language "${language}"; use one of: ${LANGUAGES.join(", ")}`, exitCode: 2 });
      return;
    }
    const [command, args] = runtime(code);
    const env = { ...process.env };
    if (file) env.TS_FILE = file;

    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: !isWindows });
    const parts = [];
    let size = 0;
    let truncated = false;
    let timedOut = false;

    const kill = () => {
      try {
        // Negative pid: the whole process group, so pipelines and grandchildren stop too.
        if (isWindows) child.kill();
        else process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    };
    const onData = (data) => {
      if (truncated) return;
      size += data.length;
      if (size > MAX_CAPTURE_BYTES) {
        truncated = true;
        kill();
        return;
      }
      parts.push(data);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, Math.min(timeoutMs, MAX_TIMEOUT_MS));

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ output: `could not start ${command}: ${err.message}`, exitCode: 127 });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ output: Buffer.concat(parts).toString("utf8"), exitCode: code ?? 1, timedOut, truncated });
    });
  });
}
