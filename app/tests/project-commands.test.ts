import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { ConversationProvider } from "../electron/codex";
import { ConversationService } from "../electron/conversations";
import { ProjectCommandService } from "../electron/project-commands";
import { StateStore } from "../electron/storage";
import { WorkspaceService } from "../electron/workspace";

import { createWorkflowFixture, waitUntil } from "./workflow-fixture";

const notRunning: ConversationProvider = {
  status: async () => ({ ready: true, detail: "Fixture" }),
  run: async () => "failed",
};

test("an existing project chat can approve a GitHub shell command and receive its output", async () => {
  const command = "gh issue list --state open --limit 5 --json number,title";
  let previousThread: string | undefined = "not yet called";
  const provider: ConversationProvider = {
    ...notRunning,
    async run(input) {
      previousThread = input.threadId;
      assert.match(input.prompt, /Previous chat reply/);
      await input.started("new-thread", "turn");
      const tool = input.tools?.find(({ name }) => name === "run_project_command");
      assert.ok(tool);
      const result = JSON.parse(await tool.invoke({ command, reason: "List the open issues." }));
      assert.equal(result.exitCode, 0);
      assert.equal(result.status, "completed");
      assert.deepEqual(JSON.parse(result.output), [{ number: 7, title: "Improve keyboard navigation" }]);
      input.onEvent({ kind: "message", text: "Issue #7 is about keyboard navigation." });
      return "completed";
    },
  };
  const { root, store, sessionId, worktree, worktrees, cleanup } = await createWorkflowFixture(provider);
  const commands = new ProjectCommandService(store, () => {});
  const chat = () => store.snapshot().sessions.find(({ id }) => id === sessionId)!;
  const conversations = new ConversationService(store, provider, () => {}, undefined, undefined, worktrees, commands);
  const originalPath = process.env.PATH;
  try {
    const bin = path.join(root, "bin");
    const receipt = path.join(root, "command-receipt");
    await mkdir(bin);
    await writeFile(path.join(bin, "gh"), `#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
assert.deepEqual(process.argv.slice(2), ["issue", "list", "--state", "open", "--limit", "5", "--json", "number,title"]);
fs.writeFileSync(${JSON.stringify(receipt)}, process.cwd(), { flag: "wx" });
process.stdout.write(JSON.stringify([{ number: 7, title: "Improve keyboard navigation" }]));
`, { mode: 0o700 });
    process.env.PATH = [bin, originalPath].filter(Boolean).join(path.delimiter);
    await store.update((draft) => {
      draft.sessions[0]!.conversation = { threadId: "old-thread", projectTools: true, status: "completed" };
      draft.sessions[0]!.messages.push({
        id: "old-reply", role: "assistant", text: "Previous chat reply", createdAt: new Date().toISOString(),
      });
    });
    await conversations.send(sessionId, "List open issues.");
    await waitUntil(() => chat().messages.some((item) => item.command), 5_000);
    const request = chat().messages.find((item) => item.command)!.command!;
    const approval = chat().approvals?.find((item) => item.id === request.approvalId);
    assert.equal(previousThread, undefined);
    assert.equal(approval?.scope.target, worktree);
    assert.equal(approval?.scope.command[3], command);
    assert.equal(approval?.status, "pending");
    await assert.rejects(access(receipt), { code: "ENOENT" });

    await commands.decide(sessionId, request.approvalId, true);
    await conversations.wait(sessionId);
    assert.equal(await readFile(receipt, "utf8"), worktree);
    assert.equal(chat().conversation?.commandTools, true);
    assert.equal(chat().conversation?.status, "completed", chat().conversation?.detail ?? "");
    assert.equal(chat().messages.at(-1)?.text, "Issue #7 is about keyboard navigation.");
    assert.equal(chat().messages.find((item) => item.command)?.command?.result?.status, "completed");
    await assert.rejects(commands.decide(sessionId, request.approvalId, true), /no longer awaiting approval/);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await conversations.shutdown();
    await cleanup();
  }
});

test("declined and interrupted commands stay closed and stopping a running command ends it", async () => {
  const { filename, root, store, sessionId, worktree, cleanup } = await createWorkflowFixture(notRunning);
  const commands = new ProjectCommandService(store, () => {});
  const newest = () => store.snapshot().sessions[0]?.messages.filter((item) => item.command).at(-1)?.command;
  const controller = new AbortController();
  const tool = commands.tool(sessionId, worktree, controller.signal, "fixture-agent");
  const requests: Promise<unknown>[] = [];
  try {
    const denied = tool.invoke({ command: "touch declined", reason: "Exercise the decline action." });
    requests.push(denied);
    await waitUntil(() => Boolean(newest()), 5_000);
    const first = newest()!.approvalId;
    await commands.decide(sessionId, first, false);
    assert.match(await denied, /declined/);
    await assert.rejects(access(path.join(worktree, "declined")), { code: "ENOENT" });

    const running = tool.invoke({ command: "touch started && sleep 60", reason: "Exercise command cancellation." });
    requests.push(running);
    await waitUntil(() => newest()?.approvalId !== first, 5_000);
    const second = newest()!.approvalId;
    const saved = path.join(root, "interrupted.json");
    await writeFile(saved, await readFile(filename));
    const reopened = (await new StateStore(saved).load()).sessions[0]!;
    assert.equal(reopened.messages.at(-1)?.command?.result?.status, "interrupted");
    assert.equal(reopened.approvals?.find(({ id }) => id === second)?.status, "denied");

    await commands.decide(sessionId, second, true);
    const deadline = Date.now() + 5_000;
    const started = path.join(worktree, "started");
    while (!await access(started).then(() => true, () => false) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await access(started);
    controller.abort();
    assert.equal(JSON.parse(await running).status, "cancelled");
    assert.equal(newest()?.result?.status, "cancelled");
  } finally {
    controller.abort();
    await Promise.allSettled(requests);
    await cleanup();
  }
});

test("automatic shell approval is remembered in one chat and can be turned off", async () => {
  const { filename, store, sessionId, worktree, cleanup } = await createWorkflowFixture(notRunning);
  const commands = new ProjectCommandService(store, () => {});
  const workspace = new WorkspaceService(store);
  const controller = new AbortController();
  const tool = commands.tool(sessionId, worktree, controller.signal);
  let pending: Promise<unknown> | undefined;
  try {
    await commands.setMode(sessionId, "automatic");
    const output = JSON.parse(await tool.invoke({ command: "printf auto", reason: "Print a fixture label." }));
    assert.equal(output.output, "auto");
    const reopened = (await new StateStore(filename).load()).sessions[0]!;
    assert.equal(reopened.commandApprovalMode, "automatic");
    assert.equal(reopened.approvals?.[0]?.status, "used");
    assert.equal(reopened.messages.at(-1)?.command?.automatic, true);

    const next = await workspace.createSession(store.snapshot().activeProjectId);
    assert.equal(next.sessions.find(({ id }) => id === next.activeSessionId)?.commandApprovalMode, undefined);
    await workspace.selectSession(sessionId);
    await commands.setMode(sessionId, "ask");

    pending = tool.invoke({ command: "touch mode-test", reason: "Exercise the restored approval requirement." });
    await waitUntil(() => store.snapshot().sessions[0]?.approvals?.at(-1)?.status === "pending", 5_000);
    await assert.rejects(access(path.join(worktree, "mode-test")), { code: "ENOENT" });
    const approvalId = store.snapshot().sessions[0]!.approvals!.at(-1)!.id;
    await commands.decide(sessionId, approvalId, false);
    assert.match(String(await pending), /declined/);
  } finally {
    controller.abort();
    await pending?.catch(() => {});
    await cleanup();
  }
});
