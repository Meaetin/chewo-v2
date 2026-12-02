import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Checkout, WorkflowRecord } from "../src/shared/contracts";
import { git } from "./git";

const run = promisify(execFile);

async function findGitHubCLI() {
  const directories = [
    ...(process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute),
    path.join(homedir(), ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const directory of directories) {
    const candidate = path.join(directory, "gh");
    if (await access(candidate, 1).then(() => true, () => false)) return candidate;
  }
  throw new Error("Install GitHub CLI and sign in with gh auth login, then retry.");
}

async function config(root: string, key: string) {
  return git(root, "config", "--get", key).then(
    (value) => value.trim(),
    (error: { code?: number }) => {
      if (error.code === 1) return "";
      throw error;
    },
  );
}

export function isPullRequestUrl(url: string) {
  return /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*$/i.test(url);
}

export type PublishWorkflow = (
  projectRoot: string,
  checkout: Checkout,
  work: WorkflowRecord,
  commit: string,
) => Promise<string>;

export const publishWorkflow: PublishWorkflow = async (projectRoot, checkout, work, commit) => {
  const root = checkout.path;
  const localBranch = checkout.baseBranch === undefined
    ? (await git(projectRoot, "branch", "--show-current")).trim()
    : checkout.baseBranch;
  if (!localBranch) throw new Error("A named project branch is required to choose the pull request base.");
  const upstream = await config(root, `branch.${localBranch}.remote`);
  const remote = upstream && upstream !== "." ? upstream : "origin";
  const mergeRef = upstream === remote ? await config(root, `branch.${localBranch}.merge`) : "";
  const base = mergeRef.startsWith("refs/heads/") ? mergeRef.slice(11) : localBranch;
  const configuredUrl = await git(root, "remote", "get-url", "--", remote).then(
    (url) => url.trim(),
    () => { throw new Error("Configure a GitHub remote for the project's base branch, then retry."); },
  );
  const repository = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i
    .exec(configuredUrl)?.[1];
  if (!repository || repository.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("Automatic pull requests require a github.com remote.");
  }

  const executable = await findGitHubCLI();
  const gh = async (...args: string[]) => (await run(executable, args, {
    cwd: root,
    env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
    timeout: 30_000,
    maxBuffer: 512 * 1024,
  })).stdout.trim();
  const trustedUrl = (url: string) => isPullRequestUrl(url) &&
    url.toLowerCase().startsWith(`https://github.com/${repository.toLowerCase()}/pull/`);
  const target = ["--repo", `github.com/${repository}`, "--base", base, "--head", checkout.branch];
  const findPR = async () => {
    const results = JSON.parse(await gh("pr", "list", ...target,
      "--state", "all", "--json", "url,headRefOid,isCrossRepository"));
    return (results as { url: string; headRefOid: string; isCrossRepository: boolean }[])
      .find((pr) => !pr.isCrossRepository && pr.headRefOid === commit && trustedUrl(pr.url))?.url;
  };
  const existing = await findPR().catch(() => {
    throw new Error("Could not look up the pull request. Check GitHub CLI sign-in and repository access, then retry.");
  });
  if (existing) return existing;

  const url = `https://github.com/${repository}.git`;
  const helper = `!'${executable.replaceAll("'", "'\\''")}' auth git-credential`;
  const network = [
    "-c", "credential.helper=", "-c", `credential.helper=${helper}`,
    "-c", "http.followRedirects=false", "-c", "push.followTags=false",
  ];
  await git(root, "merge-base", "--is-ancestor", checkout.baseCommit, commit).catch(() => {
    throw new Error("The reviewed commit is no longer based on this chat's starting commit.");
  });
  await git(root, ...network, "fetch", "--no-tags", "--", url, `refs/heads/${base}`).catch(() => {
    throw new Error(`Could not fetch ${base} from GitHub. Check the base branch and GitHub access, then retry.`);
  });
  await git(root, "merge-base", "--is-ancestor", checkout.baseCommit, "FETCH_HEAD").catch(() => {
    throw new Error(`GitHub's ${base} branch does not contain this chat's starting commit. Publish the base commit or start a new chat from the intended base.`);
  });
  await git(root, ...network, "push", "--recurse-submodules=no", "--", url, `${commit}:refs/heads/${checkout.branch}`).catch(() => {
    throw new Error("Could not push the reviewed session branch. Check repository write access, then retry.");
  });

  const title = work.request.intent.trim().split(/\r?\n/, 1)[0]!.slice(0, 120);
  const checks = (["local", "browser"] as const).map((kind) =>
    [...work.checks].reverse().find((item) => item.kind === kind && item.commit === commit));
  const body = [
    `Reviewed session commit \`${commit}\`.`,
    "",
    ...checks.map((check) => `- ${check!.kind === "local" ? "Local test" : "Browser check"}: ${check!.status}`),
  ].join("\n");
  try {
    const created = await gh("pr", "create", ...target, "--title", title, "--body", body);
    if (trustedUrl(created)) return created;
  } catch {
    // A lost response can follow successful creation.
  }
  const recovered = await findPR().catch(() => undefined);
  if (recovered) return recovered;
  throw new Error("The reviewed branch was pushed, but GitHub did not confirm a pull request. Retry to look it up or create it.");
};
