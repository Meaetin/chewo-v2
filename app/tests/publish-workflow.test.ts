import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("publishes only the reviewed branch to the selected GitHub base and reuses its pull request", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "workstation-publish-"));
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const bin = path.join(directory, "bin");
  const remote = path.join(directory, "origin.git");
  const receipt = path.join(directory, "pull-request.json");
  const originalPath = process.env.PATH ?? "";
  try {
    await mkdir(bin);
    const githubRemote = "https://github.com/fixture/project.git";
    await writeFile(path.join(bin, "git"), `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args.includes("fetch") || args.includes("push")) {
  const index = args.indexOf(${JSON.stringify(githubRemote)});
  if (index >= 0) args[index] = ${JSON.stringify(remote)};
}
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
`, { mode: 0o700 });
    await writeFile(path.join(bin, "gh"), `#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
const option = (key) => args[args.indexOf(key) + 1];
const receipt = ${JSON.stringify(receipt)};
assert.equal(process.env.GH_PROMPT_DISABLED, "1");
assert.equal(args[0], "pr");
assert.equal(option("--repo"), "github.com/fixture/project");
assert.equal(option("--base"), "release");
if (args[1] === "list") {
  process.stdout.write(fs.existsSync(receipt) ? fs.readFileSync(receipt) : "[]");
} else {
  assert.equal(args[1], "create");
  assert.equal(option("--title"), "Deliver the verified feature");
  assert.ok(option("--body").includes("Browser check: waived"));
  const headRefOid = execFileSync(${JSON.stringify(realGit)},
    ["-C", ${JSON.stringify(remote)}, "rev-parse", "refs/heads/" + option("--head")],
    { encoding: "utf8" }).trim();
  const url = "https://github.com/fixture/project/pull/42";
  fs.writeFileSync(receipt, JSON.stringify([{ url, headRefOid, isCrossRepository: false }]), { flag: "wx" });
  process.stdout.write(url);
}
`, { mode: 0o700 });
    process.env.PATH = bin + path.delimiter + originalPath;
    const { git } = await import("../electron/git");
    const { publishWorkflow } = await import("../electron/publish-workflow");
    const { createWorkflowFixture } = await import("./workflow-fixture");
    const fixture = await createWorkflowFixture({
      status: async () => ({ ready: true, detail: "Fixture" }),
      run: async () => "failed",
    }, directory);
    const { original, worktree, store } = fixture;
    const checkout = store.snapshot().sessions[0]!.checkout!;
    await git(directory, "init", "--bare", remote);
    await git(original, "remote", "add", "origin", githubRemote);
    await git(original, "config", `branch.${checkout.baseBranch}.remote`, "origin");
    await git(original, "config", `branch.${checkout.baseBranch}.merge`, "refs/heads/release");
    await git(original, "push", remote, "HEAD:refs/heads/release");

    await writeFile(path.join(worktree, "button.mjs"), "export const label = 'Saved';\n");
    await git(worktree, "add", "--", "button.mjs");
    await git(worktree, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-m", "Verified change");
    const commit = (await git(worktree, "rev-parse", "HEAD")).trim();
    const work = {
      request: { intent: "Deliver the verified feature", files: ["button.mjs"] },
      stage: "completed_with_waiver" as const,
      revisions: [],
      agents: [],
      changedFiles: [],
      checks: [
        { kind: "local" as const, status: "passed" as const, commit, evidence: "Passed", at: "" },
        { kind: "browser" as const, status: "waived" as const, commit, evidence: "Waived", at: "" },
      ],
    };
    const url = await publishWorkflow(original, checkout, work, commit);
    assert.equal(url, "https://github.com/fixture/project/pull/42");
    assert.equal(await publishWorkflow(original, checkout, work, commit), url);
    assert.equal((await git(remote, "rev-parse", `refs/heads/${checkout.branch}`)).trim(), commit);
    assert.equal((await git(remote, "rev-parse", "refs/heads/release")).trim(), checkout.baseCommit);
    assert.equal(JSON.parse(await readFile(receipt, "utf8"))[0].headRefOid, commit);
  } finally {
    process.env.PATH = originalPath;
    await rm(directory, { recursive: true, force: true });
  }
});
