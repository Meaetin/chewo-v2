import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const environment = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
);

export async function git(root: string, ...args: string[]): Promise<string> {
  const result = await run("git", [
    "--literal-pathspecs",
    "--no-optional-locks",
    "-C",
    root,
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "commit.gpgSign=false",
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
    ...args,
  ], {
    env: {
      ...environment,
      LC_ALL: "C",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_LAZY_FETCH: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return result.stdout;
}

export async function checkCheckoutConfig(root: string) {
  // Checkout and staging can execute configured filters. Custom merge drivers
  // also execute external programs during integration.
  const configured = await git(
    root,
    "config",
    "--name-only",
    "--null",
    "--list",
  );
  if (
    configured.split("\0").some((key) =>
      /^(filter|merge)\..+\.(clean|smudge|process|driver)$/.test(key)
    )
  ) {
    throw new Error(
      "This repository has Git filters or merge drivers that require review before worktree setup.",
    );
  }
}
