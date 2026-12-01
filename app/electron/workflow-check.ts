import { execFile } from "node:child_process";
import { access, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { safeText } from "./codex";
import { readProjectFile } from "./project-files";

const run = promisify(execFile);
const profile = "(version 1)(allow default)(deny network*)(deny file-write*)";

export async function localCheckCommand(
  root: string,
  file: string,
): Promise<string[]> {
  if (process.platform !== "darwin") {
    throw new Error("Local checks require the macOS runner.");
  }
  if (!/\.[cm]?js$/.test(file)) {
    throw new Error("Select a JavaScript test file.");
  }
  await readProjectFile(root, file);
  for (
    const candidate of [
      "/opt/homebrew/bin/node",
      "/usr/local/bin/node",
      ...(process.versions.electron ? [] : [process.execPath]),
    ]
  ) {
    try {
      await access(candidate, 1);
    } catch {
      continue;
    }
    const node = await realpath(candidate);
    return [
      "/usr/bin/sandbox-exec",
      "-p",
      profile,
      node,
      "--permission",
      `--allow-fs-read=${await realpath(root)}`,
      "--test",
      "--test-isolation=none",
      "--",
      file,
    ];
  }
  throw new Error("Install a supported Node.js runtime to run local checks.");
}

export async function runLocalCheck(
  command: string[],
  cwd: string,
  signal: AbortSignal,
): Promise<{ passed: boolean; evidence: string }> {
  const options = {
    cwd,
    signal,
    timeout: 30_000,
    maxBuffer: 128_000,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C", NO_COLOR: "1" },
  };
  try {
    const output = await run(command[0]!, command.slice(1), options);
    const count = Number(/(?:ℹ |# )tests (\d+)/.exec(output.stdout)?.[1]);
    const passed = count > 0 &&
      !/(?:ℹ |# )(?:skipped|todo|cancelled) [1-9]/.test(output.stdout);
    return {
      passed,
      evidence: safeText(output.stdout, 8_000) ||
        "The test runner reported no results.",
    };
  } catch (error) {
    const failed = error as {
      stdout?: string;
      stderr?: string;
      code?: number;
      killed?: boolean;
    };
    const output = safeText(failed.stdout || failed.stderr, 8_000);
    return {
      passed: false,
      evidence: output ||
        (failed.killed
          ? "Check timed out or was stopped."
          : `Check failed with exit code ${failed.code ?? "unknown"}.`),
    };
  }
}
