import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { listProjectFiles, readProjectFile } from "../electron/project-files";
import { StateStore } from "../electron/storage";
import { WorkspaceService } from "../electron/workspace";

const execFileAsync = promisify(execFile);

test("adding a project preserves plain folders and detects existing Git status", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "aw-project-picker-"));
  try {
    const folder = path.join(temp, "Plain project");
    const nested = path.join(folder, "nested");
    await mkdir(nested, { recursive: true });
    const filename = path.join(folder, "index.html");
    await writeFile(filename, "<button>Save</button>");
    const store = new StateStore(path.join(temp, "state.json"));
    await store.load();
    const workspace = new WorkspaceService(store);
    const added = await workspace.addProjectFromPath(folder);
    assert.equal(added.projects[0]?.gitState, "none");
    await assert.rejects(readFile(path.join(folder, ".git", "HEAD")), { code: "ENOENT" });
    assert.ok(added?.activeProjectId);
    assert.equal(added.projects.length, 1);
    assert.equal(await readFile(filename, "utf8"), "<button>Save</button>");
    await execFileAsync("git", ["init", "--quiet", folder]);
    const reopened = await workspace.addProjectFromPath(nested);
    assert.equal(reopened?.activeProjectId, added.activeProjectId);
    assert.equal(reopened?.projects.length, 1);
    assert.equal(reopened.projects[0]?.gitState, "unborn");
    await execFileAsync("git", [
      "-C", folder, "-c", "user.name=Test", "-c", "user.email=test@example.com",
      "commit", "--allow-empty", "-qm", "Initial",
    ]);
    assert.equal((await workspace.selectProject(added.activeProjectId)).projects[0]?.gitState, "ready");

    const broken = path.join(temp, "Broken project");
    await mkdir(path.join(broken, ".git"), { recursive: true });
    await assert.rejects(workspace.addProjectFromPath(broken), /Git metadata already exists/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("two projects and two chats survive reopening with layout, messages, tasks, and audit", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "aw-state-test-"));
  try {
    const first = path.join(temp, "first");
    const second = path.join(temp, "second");
    await mkdir(first);
    await mkdir(second);
    await execFileAsync("git", ["init", "--quiet", first]);
    await execFileAsync("git", ["init", "--quiet", second]);
    const filename = path.join(temp, "data", "state.json");
    const store = new StateStore(filename);
    await store.load();
    const workspace = new WorkspaceService(store);
    let state = await workspace.addProjectFromPath(first);
    const firstProject = state.activeProjectId!;
    state = await workspace.createSession(firstProject);
    const firstChat = state.activeSessionId!;
    state = await workspace.addUserMessage(firstChat, "Build a button");
    assert.equal(
      state.sessions.find((item) => item.id === firstChat)?.branchName,
      null,
    );
    state = await workspace.createSession(firstProject);
    const secondChat = state.activeSessionId!;
    await workspace.addUserMessage(secondChat, "Review the API");
    await store.update((draft) => {
      draft.sessions.find((item) => item.id === firstChat)!.tasks.push({
        id: "task-1",
        title: "Agree contract",
        status: "completed",
        owner: "orchestrator",
        dependencies: [],
        acceptanceCriteria: ["Endpoint fields documented"],
        evidence: ["Contract reviewed"],
        updatedAt: new Date().toISOString(),
      });
    });
    state = await workspace.addProjectFromPath(second);
    const secondProject = state.activeProjectId!;
    state = await workspace.createSession(secondProject);
    await workspace.addUserMessage(state.activeSessionId!, "Fix the checkout");
    await workspace.updateLayout(false, 420);
    await store.update((draft) => {
      draft.terminals.push({
        id: "abandoned-terminal",
        projectId: firstProject,
        sessionId: firstChat,
        title: "Terminal 1",
        cwd: first,
        placement: "main",
        history: "saved output",
        startedAt: new Date().toISOString(),
        endedAt: null,
        endReason: null,
        exitCode: null,
      });
    });
    const reopened = new StateStore(filename);
    state = await reopened.load();
    assert.equal(state.projects.length, 2);
    assert.equal(state.sessions.length, 3);
    assert.equal(state.activeProjectId, secondProject);
    assert.deepEqual(state.ui, { rightOpen: false, rightWidth: 420 });
    assert.equal(
      state.sessions.find((item) => item.id === firstChat)?.tasks[0]?.status,
      "completed",
    );
    assert.equal(
      state.sessions.find((item) => item.id === firstChat)?.messages[0]?.text,
      "Build a button",
    );
    assert.equal(
      state.sessions.find((item) => item.id === firstChat)?.audit.at(-1)
        ?.action,
      "message_added",
    );
    assert.equal(state.terminals[0]?.endReason, "app_closed");
    assert.equal(state.terminals[0]?.history, "saved output");
    const reopenedWorkspace = new WorkspaceService(reopened);
    state = await reopenedWorkspace.selectProject(firstProject);
    assert.equal(state.activeSessionId, secondChat);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("file browsing refreshes external edits and rejects escapes, secrets, and symlinks", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "aw-files-test-"));
  try {
    const root = path.join(temp, "project");
    await mkdir(root);
    await mkdir(path.join(root, "src"));
    await writeFile(
      path.join(root, "src", "button.ts"),
      "export const label = 'Old';\n",
    );
    await writeFile(path.join(root, ".env"), "SECRET=fixture\n");
    await writeFile(path.join(temp, "outside.txt"), "outside\n");
    await symlink(
      path.join(temp, "outside.txt"),
      path.join(root, "escape.txt"),
    );
    const tree = await listProjectFiles(root);
    assert.deepEqual(tree.tree.map((item) => item.name), ["src"]);
    assert.equal(
      (await readProjectFile(root, "src/button.ts")).content,
      "export const label = 'Old';\n",
    );
    await writeFile(
      path.join(root, "src", "button.ts"),
      "export const label = 'New';\n",
    );
    assert.equal(
      (await readProjectFile(root, "src/button.ts")).content,
      "export const label = 'New';\n",
    );
    await assert.rejects(() => readProjectFile(root, "../outside.txt"));
    await assert.rejects(() =>
      readProjectFile(root, path.join(temp, "outside.txt"))
    );
    await assert.rejects(() => readProjectFile(root, "escape.txt"));
    await assert.rejects(() => readProjectFile(root, ".env"));
    assert.equal(
      await readFile(path.join(temp, "outside.txt"), "utf8"),
      "outside\n",
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("worktree setup reviews dirty changes, supports cancellation and retry, and isolates session and task writes", async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "aw-worktree-test-"));
  try {
    const original = path.join(temporary, "source");
    await mkdir(original);
    await execFileAsync("git", ["init", "-q", original]);
    const { git } = await import("../electron/git");
    const { WorktreeService } = await import("../electron/worktrees");
    await writeFile(path.join(original, "index.html"), "base button");
    await writeFile(path.join(original, "remove.txt"), "base file");
    await writeFile(path.join(original, ".gitignore"), "ignored.txt\n");
    await git(original, "add", ".");
    await git(
      original,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@localhost",
      "commit",
      "-m",
      "Base",
    );
    const branch = await git(original, "branch", "--show-current");
    const commit = (await git(original, "rev-parse", "HEAD")).trim();
    const filename = path.join(temporary, "state.json");
    const store = new StateStore(filename);
    await store.load();
    const workspace = new WorkspaceService(store);
    const service = new WorktreeService(
      store,
      path.join(temporary, "worktrees"),
    );
    const state = await workspace.addProjectFromPath(original);
    const projectId = state.activeProjectId!;
    const sessionId = (await workspace.createSession(projectId))
      .activeSessionId!;
    const clean = await service.preview(sessionId);
    assert.equal(clean.preview.dirty, false);
    const ready = await service.start(sessionId, clean.id, "commit", []);
    assert.equal(ready.sessions[0]?.checkout?.baseCommit, commit);

    await writeFile(path.join(original, "index.html"), "reviewed button");
    await writeFile(path.join(original, "only-local.txt"), "leave behind");
    await writeFile(path.join(original, "ignored.txt"), "ignored");
    await writeFile(path.join(original, ".env"), "PRIVATE=fixture");
    await rm(path.join(original, "remove.txt"));
    const dirtyStatus = await git(original, "status", "--porcelain=v1");
    const dirtyId = (await workspace.createSession(projectId)).activeSessionId!;
    const cancelled = await service.preview(dirtyId);
    assert.equal(cancelled.preview.dirty, true);
    assert.deepEqual(cancelled.preview.files.map((file) => file.path).sort(), [
      "index.html",
      "only-local.txt",
      "remove.txt",
    ]);
    await service.start(dirtyId, cancelled.id, "cancel", []);
    assert.equal(store.snapshot().sessions[1]?.checkout, undefined);
    assert.equal(store.snapshot().sessions[1]?.setup?.state, "cancelled");

    const stale = await service.preview(dirtyId);
    await assert.rejects(
      () => service.start(dirtyId, stale.id, "snapshot", ["../outside.txt"]),
      /Select files/,
    );
    const preview = await service.preview(dirtyId);
    await writeFile(path.join(original, "index.html"), "changed after review");
    const failed = await service.start(dirtyId, preview.id, "snapshot", [
      "index.html",
    ]);
    assert.equal(failed.sessions[1]?.setup?.state, "failed");
    assert.match(failed.sessions[1]!.setup!.detail, /Snapshot changed/);
    await writeFile(path.join(original, "index.html"), "reviewed button");
    const retry = await service.preview(dirtyId);
    const finished = await service.start(dirtyId, retry.id, "snapshot", [
      "index.html",
      "remove.txt",
    ]);
    const checkout = finished.sessions[1]?.checkout;
    assert.ok(
      checkout,
      finished.sessions[1]?.setup?.detail ?? "Worktree was not created",
    );
    assert.notEqual(checkout.startCommit, commit);
    assert.equal(
      await readFile(path.join(checkout.path, "index.html"), "utf8"),
      "reviewed button",
    );
    await assert.rejects(
      () => readFile(path.join(checkout.path, "only-local.txt")),
      { code: "ENOENT" },
    );
    await assert.rejects(
      () => readFile(path.join(checkout.path, "remove.txt")),
      { code: "ENOENT" },
    );

    await store.update((draft) =>
      draft.sessions[1]!.tasks.push({
        id: "web",
        title: "Update button",
        owner: "web",
        status: "queued",
        dependencies: [],
        acceptanceCriteria: ["Updated button"],
        evidence: [],
        updatedAt: new Date().toISOString(),
      })
    );
    const task = await service.createTask(dirtyId, "web");
    assert.equal(task.baseCommit, checkout.startCommit);
    await writeFile(path.join(task.path, "index.html"), "task button");
    assert.equal(
      await readFile(path.join(checkout.path, "index.html"), "utf8"),
      "reviewed button",
    );
    assert.equal(await git(original, "status", "--porcelain=v1"), dirtyStatus);
    assert.equal(await git(original, "branch", "--show-current"), branch);
    const restored = await new StateStore(filename).load();
    assert.ok(
      restored.sessions[1]?.audit.some((item) =>
        item.action === "snapshot_recorded"
      ),
    );
    assert.equal(restored.sessions[1]?.tasks[0]?.checkout?.branch, task.branch);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("approval denial blocks side effects and revised scopes require a fresh decision", async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "aw-approval-test-"));
  try {
    const filename = path.join(temporary, "state.json");
    const store = new StateStore(filename);
    await store.load();
    await execFileAsync("git", ["init", "-q", temporary]);
    const workspace = new WorkspaceService(store);
    const projectId = (await workspace.addProjectFromPath(temporary))
      .activeProjectId!;
    const sessionId = (await workspace.createSession(projectId))
      .activeSessionId!;
    const { ApprovalGate } = await import("../electron/approvals");
    const gate = new ApprovalGate(store);
    const scope = {
      action: "dependency_install" as const,
      target: temporary,
      command: ["npm", "ci"],
      packages: ["fixture@1.0.0"],
      lifecycleScripts: ["install: node setup.js"],
      commit: "base",
      diffDigest: "diff-v1",
      lockfileDigest: "lock-v1",
    };
    const denied = await gate.propose(sessionId, scope);
    await gate.decide(sessionId, denied.id, false);
    const marker = path.join(temporary, "changed");
    const effect = () => writeFile(marker, "ran");
    await assert.rejects(
      () => gate.run(sessionId, denied.id, scope, effect),
      /fresh approval/,
    );
    const approved = await gate.propose(sessionId, scope);
    await gate.decide(sessionId, approved.id, true);
    await assert.rejects(
      () =>
        gate.run(
          sessionId,
          approved.id,
          { ...scope, diffDigest: "diff-v2" },
          effect,
        ),
      /fresh approval/,
    );
    await assert.rejects(
      () =>
        gate.run(sessionId, approved.id, {
          ...scope,
          packages: ["fixture@2.0.0"],
        }, effect),
      /fresh approval/,
    );
    await assert.rejects(() => readFile(marker), { code: "ENOENT" });
    await gate.run(sessionId, approved.id, scope, effect);
    await assert.rejects(
      () => gate.run(sessionId, approved.id, scope, effect),
      /fresh approval/,
    );
    const restored = await new StateStore(filename).load();
    assert.equal(restored.sessions[0]?.approvals?.[0]?.status, "denied");
    assert.equal(restored.sessions[0]?.approvals?.[1]?.status, "used");
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("Codex events map only visible messages, progress, and terminal outcomes", async () => {
  const { normalizeProviderEvent } = await import("../electron/codex");
  const fixture = JSON.parse(
    await readFile(
      path.resolve("..", "phase0/results/codex-basic.json"),
      "utf8",
    ),
  );
  const events = fixture.events.map((
    entry: { method: string; status?: string; itemType?: string },
  ) =>
    normalizeProviderEvent(entry.method, {
      turn: { status: entry.status },
      item: { type: entry.itemType, text: "Fixture response" },
      delta: "Fixture",
    })
  ).filter(Boolean);
  assert.ok(events.some((event: { kind: string }) => event.kind === "message"));
  assert.ok(
    events.some((event: { kind: string }) => event.kind === "finished"),
  );
  assert.equal(
    normalizeProviderEvent("item/reasoning/textDelta", {
      delta: "private reasoning",
    }),
    null,
  );
  assert.equal(
    normalizeProviderEvent("account/updated", { token: "private token" }),
    null,
  );
  assert.deepEqual(
    normalizeProviderEvent("turn/completed", {
      turn: { status: "interrupted" },
    }),
    { kind: "finished", status: "cancelled" },
  );
});

test("a projectless chat sends normally and keeps a closed question in its transcript", async () => {
  const { ConversationService } = await import("../electron/conversations");
  const { waitUntil } = await import("./workflow-fixture");
  const root = await mkdtemp(path.join(os.tmpdir(), "aw-projectless-chat-"));
  const filename = path.join(root, "state.json");
  try {
    const store = new StateStore(filename);
    await store.load();
    const workspace = new WorkspaceService(store);
    const id = (await workspace.createSession(null)).activeSessionId!;
    await workspace.configureNewChat(id, null, "ask");
    let finish!: () => void;
    const completed = new Promise<void>((resolve) => { finish = resolve; });
    const service = new ConversationService(store, {
      status: async () => ({ ready: true, detail: "Fixture provider" }),
      async run(input) {
        assert.equal(input.tools, undefined);
        assert.equal(input.prompt, "Explain callbacks");
        await input.started("fake-thread", "fake-turn");
        input.onEvent({ kind: "message", text: "I can explain." });
        void input.ask!("Which language?").catch(() => {});
        await completed;
        input.onEvent({ kind: "message", text: "A callback is a function passed to another function." });
        return "completed";
      },
    }, () => {});
    await service.send(id, "Explain callbacks");
    await waitUntil(() => Boolean(store.snapshot().sessions[0]?.conversation?.question));
    assert.equal(store.snapshot().sessions[0]?.messages.at(-1)?.question?.status, "waiting");
    finish();
    await service.wait(id);
    const restored = await new StateStore(filename).load();
    const chat = restored.sessions[0]!;
    assert.equal(chat.projectId, null);
    assert.equal(chat.mode, "ask");
    assert.equal(chat.checkout, undefined);
    assert.equal(chat.conversation?.question, undefined);
    assert.deepEqual(chat.messages.map((message) => message.text), [
      "Explain callbacks", "I can explain.", "Which language?",
      "A callback is a function passed to another function.",
    ]);
    assert.equal(chat.messages[2]?.question?.status, "closed");
    await assert.rejects(workspace.configureNewChat(id, null, "auto"), /before starting/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const gitState of ["none", "unborn"] as const) {
  test(`a ${gitState} project plans, edits, and verifies directly without a worktree`, async () => {
    const { ConversationService } = await import("../electron/conversations");
    const { WorktreeService } = await import("../electron/worktrees");
    const { WorkflowService } = await import("../electron/workflows");
    const root = await mkdtemp(path.join(os.tmpdir(), "aw-direct-test-"));
    try {
      const folder = path.join(root, "project");
      await mkdir(folder);
      if (gitState === "unborn") await execFileAsync("git", ["init", "--quiet", folder]);
      const file = path.join(folder, "status.mjs");
      const original = 'export const status = "Ready";\n';
      const edited = 'export const status = "Saved";\n';
      await writeFile(file, original);
      await writeFile(path.join(folder, "index.html"), '<button>Save</button>');
      await writeFile(path.join(folder, "status.test.mjs"), [
        'import { test } from "node:test";',
        'import assert from "node:assert/strict";',
        'import { status } from "./status.mjs";',
        'test("status", () => assert.equal(status, "Saved"));',
      ].join("\n"));
      const store = new StateStore(path.join(root, "state.json"));
      await store.load();
      const workspace = new WorkspaceService(store);
      const projectId = (await workspace.addProjectFromPath(folder)).activeProjectId!;
      const id = (await workspace.createSession(projectId)).activeSessionId!;
      const chat = () => store.snapshot().sessions[0]!;
      const provider: import("../electron/codex").ConversationProvider = {
        status: async () => ({ ready: true, detail: "Fixture provider" }),
        async run(input) {
          await input.started("fixture-thread", "fixture-turn");
          if (input.tools) {
            assert.match(input.instructions!, /Git initialization and commits are optional/);
            await input.tools.find((tool) => tool.name === "propose_project_change")!.invoke({
              intent: input.prompt,
              note: "Update the status label.",
              criteria: ["Status is Saved."],
              files: ["status.mjs"],
              previewFile: "index.html",
              checkFile: "status.test.mjs",
            });
            input.onEvent({ kind: "message", text: "Review the plan." });
          } else {
            const result = input.instructions?.startsWith("# Web implementer")
              ? { summary: "Updated the label", files: [{ path: "status.mjs", content: edited }] }
              : { summary: "Reviewed folder edits", blocking: [] };
            input.onEvent({ kind: "message", text: JSON.stringify(result) });
          }
          return "completed";
        },
      };
      const worktrees = path.join(root, "worktrees");
      const service = new WorkflowService(store, new WorktreeService(store, worktrees), provider, {
        orchestrator: "# Orchestrator", "product-ux": "# UX",
        web: "# Web implementer", backend: "# Backend", reviewer: "# Reviewer",
      }, () => {});
      const conversations = new ConversationService(store, provider, () => {}, service);
      await conversations.send(id, "Update the status to Saved.");
      await conversations.wait(id);
      assert.equal(chat().workflow?.stage, "plan_review", chat().conversation?.detail ?? "");
      assert.equal(await readFile(file, "utf8"), original);
      const revision = JSON.stringify(chat().workflow?.revisions.at(-1));
      await writeFile(file, "An external edit");
      await assert.rejects(service.approve(id, revision), /files changed after planning/);
      assert.equal(await readFile(file, "utf8"), "An external edit");
      await writeFile(file, original);
      await service.approve(id, revision);
      await service.wait(id);
      assert.equal(chat().workflow?.stage, "verification", chat().workflow?.detail ?? "");
      assert.equal(chat().checkout, undefined);
      assert.equal(chat().branchName, null);
      assert.equal(chat().tasks[0]?.checkout, undefined);
      assert.equal(chat().tasks[0]?.integration?.state, "applied");
      await assert.rejects(readFile(path.join(worktrees, ".git")), { code: "ENOENT" });
      assert.equal(await readFile(file, "utf8"), edited);
      assert.match(await service.diff(id), /\+export const status = "Saved"/);
      assert.equal(chat().workflow?.changedFiles[0]?.added, 1);
      const approval = chat().workflow!.checkApprovalId!;
      await service.decideCheck(id, approval, true);
      await service.wait(id);
      assert.equal(chat().workflow?.checks.at(-1)?.status, "passed", chat().workflow?.detail ?? "");
      assert.equal((await service.preview(id)).direct, true);
      await service.recordBrowser(id, true, "Verified Save in the fixture.");
      assert.equal(chat().workflow?.stage, "completed");
      if (gitState === "none") {
        await assert.rejects(readFile(path.join(folder, ".git", "HEAD")), { code: "ENOENT" });
      } else {
        await assert.rejects(execFileAsync("git", ["-C", folder, "rev-parse", "--verify", "HEAD"]));
        const refs = await execFileAsync("git", ["-C", folder, "for-each-ref", "refs/heads"]);
        assert.equal(refs.stdout, "");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("project chat reads scoped files and creates a worktree only after plan and dirty-base approval", async () => {
  const { ConversationService } = await import("../electron/conversations");
  const { git } = await import("../electron/git");
  const { createWorkflowFixture, buttonSource, finishedSource } = await import("./workflow-fixture");
  const proposal = {
    intent: "Update the Save button",
    note: "Use the existing status handler and display Saved.",
    criteria: ["Activating Save shows Saved."],
    files: ["button.mjs"],
  };
  const provider: import("../electron/codex").ConversationProvider = {
    status: async () => ({ ready: true, detail: "Fixture provider" }),
    async run(input) {
      await input.started("fixture-thread", "fixture-turn");
      if (input.tools) {
        const read = input.tools.find((tool) => tool.name === "read_project_file")!;
        assert.equal(await read.invoke({ path: "button.mjs" }), buttonSource);
        await assert.rejects(read.invoke({ path: "../outside.txt" }));
        await assert.rejects(read.invoke({ path: ".env" }));
        await assert.rejects(read.invoke({ path: ".dev-profile/workspace-state.json" }));
        const plan = input.tools.find((tool) => tool.name === "propose_project_change");
        if (input.prompt === "What does the button do?") {
          assert.equal(plan, undefined);
          input.onEvent({ kind: "message", text: "The current label is Ready." });
        } else {
          assert.ok(plan);
          await plan.invoke(proposal);
          input.onEvent({ kind: "message", text: "The plan is ready for review." });
        }
      } else {
        const result = input.instructions?.startsWith("# Web implementer")
          ? { summary: "Use the approved label.", files: [{ path: "button.mjs", content: finishedSource }] }
          : { summary: "Reviewed the change.", blocking: [] };
        input.onEvent({ kind: "message", text: JSON.stringify(result) });
      }
      return "completed";
    },
  };
  const fixture = await createWorkflowFixture(provider);
  try {
    const { store, service, original, worktrees } = fixture;
    const workspace = new WorkspaceService(store);
    const projectId = store.snapshot().activeProjectId!;
    const askId = (await workspace.createSession(null)).activeSessionId!;
    await workspace.configureNewChat(askId, projectId, "ask");
    const conversations = new ConversationService(store, provider, () => {}, service);
    await conversations.send(askId, "What does the button do?");
    await conversations.wait(askId);
    const savedAsk = store.snapshot().sessions.find((item) => item.id === askId)!;
    assert.equal(savedAsk.conversation?.status, "completed", savedAsk.conversation?.detail ?? "");
    assert.equal(savedAsk.workflow, undefined);
    assert.equal(savedAsk.checkout, undefined);

    const id = (await workspace.createSession(projectId)).activeSessionId!;
    const chat = () => store.snapshot().sessions.find((item) => item.id === id)!;
    const branches = await git(original, "worktree", "list", "--porcelain");
    await conversations.send(id, "Make the Save button show Saved");
    await conversations.wait(id);
    assert.equal(chat().conversation?.status, "completed", chat().conversation?.detail ?? "");
    assert.equal(chat().workflow?.stage, "plan_review");
    assert.equal(chat().checkout, undefined);
    assert.equal(await git(original, "worktree", "list", "--porcelain"), branches);
    const revision = JSON.stringify(chat().workflow!.revisions.at(-1));
    await assert.rejects(service.approve(id, "stale"), /plan changed/i);
    await writeFile(path.join(original, "notes.md"), "Local changes");
    await assert.rejects(service.approve(id, revision), /uncommitted changes/);
    assert.equal(chat().checkout, undefined);
    const preview = await worktrees.preview(id);
    await service.approve(id, revision, { id: preview.id, choice: "commit", files: [] });
    await service.wait(id);
    assert.equal(chat().workflow?.stage, "verification", chat().workflow?.detail ?? "");
    assert.ok(chat().checkout);
    assert.equal(await readFile(path.join(chat().checkout!.path, "button.mjs"), "utf8"), finishedSource);
    assert.equal(await readFile(path.join(original, "button.mjs"), "utf8"), buttonSource);
    assert.equal(await readFile(path.join(original, "notes.md"), "utf8"), "Local changes");
    assert.equal(chat().workflow?.checks.length, 0);
  } finally {
    await fixture.cleanup();
  }
});

test("a provider failure persists visibly and retry keeps a single user message", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "aw-provider-test-"));
  try {
    const { ConversationService } = await import("../electron/conversations");
    await execFileAsync("git", ["init", "-q", root]);
    const store = new StateStore(path.join(root, "state.json"));
    await store.load();
    const workspace = new WorkspaceService(store);
    const project = (await workspace.addProjectFromPath(root)).activeProjectId!;
    const id = (await workspace.createSession(project)).activeSessionId!;
    let calls = 0;
    const service = new ConversationService(store, {
      status: async () => ({ ready: true, detail: "Fixture" }),
      async run(input) {
        calls++;
        if (calls === 1) throw new Error("Connection closed");
        await input.started("fixture-thread", "fixture-turn");
        input.onEvent({ kind: "message", text: "Retry succeeded" });
        return "completed";
      },
    }, () => {});
    await service.send(id, "Test the retry");
    await service.wait(id);
    assert.deepEqual(
      store.snapshot().sessions[0]?.conversation?.status,
      "failed",
    );
    assert.equal(
      store.snapshot().sessions[0]?.conversation?.detail,
      "Connection closed",
    );
    await service.retry(id);
    await service.wait(id);
    assert.equal(
      store.snapshot().sessions[0]?.conversation?.status,
      "completed",
    );
    assert.deepEqual(
      store.snapshot().sessions[0]?.messages.map((message) => message.text),
      ["Test the retry", "Retry succeeded"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("credential-like values in chat and scoped source never reach the provider or saved state", async () => {
  const { ConversationService } = await import("../electron/conversations");
  const { createWorkflowFixture, fixtureRequest } = await import("./workflow-fixture");
  const { normalizeProviderEvent } = await import("../electron/codex");
  const canary = "sk-" + "workstation-fixture-canary-0123456789";
  let calls = 0;
  const provider = {
    status: async () => ({ ready: true, detail: "Fixture provider" }),
    async run() {
      calls++;
      return "completed" as const;
    },
  };
  const fixture = await createWorkflowFixture(provider);
  try {
    const conversation = new ConversationService(fixture.store, provider, () => {});
    await assert.rejects(conversation.send(fixture.sessionId, canary), /credential-like/);
    await writeFile(path.join(fixture.worktree, "button.mjs"), `// ${canary}\n`);
    await assert.rejects(fixture.service.start(fixture.sessionId, fixtureRequest), /credential-like/);
    assert.equal(calls, 0);
    assert.ok(!(await readFile(fixture.filename, "utf8")).includes(canary));
    assert.deepEqual(
      normalizeProviderEvent("item/completed", {
        item: { type: "agentMessage", text: `Result ${canary}` },
      }),
      { kind: "message", text: "Result [REDACTED]" },
    );
  } finally {
    await fixture.cleanup();
  }
});

test("a failed local check and a blocking review prevent completion; a fix starts from the integrated commit", async () => {
  const { createWorkflowFixture, finishedSource, fixtureRequest } =
    await import("./workflow-fixture");
  let edits = 0;
  let reviews = 0;
  const fixture = await createWorkflowFixture({
    status: async () => ({ ready: true, detail: "Fixture provider" }),
    async run(input) {
      await input.started(
        "fixture-thread-" + (edits + reviews),
        "fixture-turn",
      );
      let output: unknown = {
        note: "Use the existing button.",
        criteria: ["Clicking Save shows Saved."],
      };
      if (input.instructions?.startsWith("# Web implementer")) {
        edits++;
        output = {
          summary: "Update the status label.",
          files: [{
            path: "button.mjs",
            content: edits === 1
              ? 'export function statusLabel() { return "Saving"; }\n'
              : finishedSource + "\n".repeat(edits),
          }],
        };
      }
      if (input.instructions?.startsWith("# Code reviewer")) {
        reviews++;
        output = {
          summary: "Reviewed the current revision.",
          blocking: reviews === 2 ? ["Fix the fixture reviewer blocker."] : [],
        };
      }
      input.onEvent({ kind: "message", text: JSON.stringify(output) });
      return "completed";
    },
  });
  const { service, sessionId, store } = fixture;
  const snapshot = () => store.snapshot().sessions[0]!;
  try {
    await service.start(sessionId, fixtureRequest);
    await service.wait(sessionId);
    assert.equal(snapshot().workflow?.stage, "plan_review");
    await service.approve(sessionId);
    await service.wait(sessionId);
    assert.equal(
      snapshot().workflow?.stage,
      "verification",
      snapshot().workflow?.detail ?? "Verification not ready",
    );
    await service.decideCheck(
      sessionId,
      snapshot().workflow!.checkApprovalId!,
      true,
    );
    await service.wait(sessionId);
    assert.equal(snapshot().workflow?.stage, "blocked");
    assert.equal(snapshot().workflow?.checks.at(-1)?.status, "failed");
    assert.match(snapshot().workflow!.checks.at(-1)!.evidence, /Saving/);
    assert.equal(snapshot().tasks[0]?.status, "waiting");
    const failedRevision = snapshot().workflow!.review!.commit;

    await service.fix(sessionId);
    await service.wait(sessionId);
    assert.equal(snapshot().workflow?.stage, "blocked");
    assert.deepEqual(snapshot().workflow?.review?.blocking, [
      "Fix the fixture reviewer blocker.",
    ]);
    assert.equal(snapshot().tasks[1]?.checkout?.baseCommit, failedRevision);
    assert.equal(snapshot().workflow?.report, undefined);
    await assert.rejects(
      () => service.waive(sessionId, "local", "Attempt to waive review"),
      /passing review/,
    );

    await service.fix(sessionId);
    await service.wait(sessionId);
    assert.equal(snapshot().workflow?.stage, "verification");
    await service.decideCheck(
      sessionId,
      snapshot().workflow!.checkApprovalId!,
      true,
    );
    await service.wait(sessionId);
    assert.equal(snapshot().workflow?.checks.at(-1)?.status, "passed");
    assert.equal(snapshot().workflow?.stage, "verification");
    await service.waive(
      sessionId,
      "browser",
      "Fixture-test waiver to exercise completion policy.",
    );
    const recovered = await new StateStore(fixture.filename).load();
    assert.equal(
      recovered.sessions[0]?.workflow?.stage,
      "completed_with_waiver",
    );
    assert.equal(recovered.sessions[0]?.tasks[2]?.status, "completed");
    assert.match(recovered.sessions[0]!.workflow!.report!, /browser: waived/);
  } finally {
    await service.shutdown();
    await fixture.cleanup();
  }
});

test("workflow recovery preserves assigned worktrees and clears an interrupted question", async () => {
  const { createWorkflowFixture, fixtureRequest } = await import(
    "./workflow-fixture"
  );
  const fixture = await createWorkflowFixture({
    status: async () => ({ ready: false, detail: "Fixture" }),
    run: async () => "failed",
  });
  try {
    await fixture.store.update((state) => {
      state.sessions[0]!.workflow = {
        request: fixtureRequest,
        stage: "execution",
        checks: [],
        revisions: [],
        changedFiles: [],
        question: { id: "question", agentId: "web", text: "Which behavior?" },
        agents: [{
          id: "web",
          role: "web",
          task: "Implement",
          status: "waiting",
          transcript: [],
        }],
      };
    });
    const state = await new StateStore(fixture.filename).load();
    assert.equal(state.sessions[0]?.workflow?.stage, "blocked");
    assert.equal(state.sessions[0]?.workflow?.agents[0]?.status, "failed");
    assert.equal(state.sessions[0]?.workflow?.question, undefined);
    assert.equal(state.sessions[0]?.checkout?.path, fixture.worktree);
    assert.equal(
      state.sessions[0]?.audit.at(-1)?.action,
      "workflow_interrupted",
    );
  } finally {
    await fixture.cleanup();
  }
});

test("the web preview serves the reviewed Git revision and refuses private or unsupported resources", async () => {
  const { createWorkflowFixture } = await import("./workflow-fixture");
  const { previewResponse } = await import("../electron/preview-response");
  const fixture = await createWorkflowFixture({
    status: async () => ({ ready: false, detail: "Fixture" }),
    run: async () => "failed",
  });
  try {
    const commit = fixture.store.snapshot().sessions[0]!.checkout!.startCommit;
    await writeFile(
      path.join(fixture.worktree, "button.mjs"),
      "uncommitted edit",
    );
    const script = await previewResponse(
      fixture.worktree,
      commit,
      new Request("workstation-preview://revision/button.mjs"),
    );
    assert.equal(script.status, 200);
    assert.equal(
      script.headers.get("content-type"),
      "text/javascript; charset=utf-8",
    );
    assert.match(
      script.headers.get("content-security-policy") ?? "",
      /connect-src 'self'/,
    );
    assert.match(await script.text(), /Ready/);
    for (
      const asset of [
        ".git/config",
        ".env",
        "node_modules/x.js",
        "missing.html",
        "%2Fetc%2Fhosts",
        "button.png",
      ]
    ) {
      const result = await previewResponse(
        fixture.worktree,
        commit,
        new Request("workstation-preview://revision/" + asset),
      );
      assert.ok(result.status >= 400, asset);
    }
    const post = new Request("workstation-preview://revision/index.html", {
      method: "POST",
    });
    assert.equal(
      (await previewResponse(fixture.worktree, commit, post)).status,
      403,
    );
  } finally {
    await fixture.cleanup();
  }
});

const fixtureWeb =
  'import { save } from "./api.mjs";\nexport function statusLabel() { return save("POST", "/save").label; }\n';
const fixtureApi =
  'export function save(method, path) { return method === "POST" && path === "/save" ? { status: 200, label: "Saved" } : { status: 404, label: "Unavailable" }; }\n';

test("parallel assignments serialize colliding resources and verify combined behavior before completion", async () => {
  const { createWorkflowFixture, parallelRequest } = await import(
    "./workflow-fixture"
  );
  const { git } = await import("../electron/git");
  const request = structuredClone(parallelRequest);
  request.parallel.assignments.forEach((task) =>
    task.resources = ["port:4365"]
  );
  const writers: string[] = [];
  const fixture = await createWorkflowFixture(
    {
      status: async () => ({ ready: true, detail: "Fixture" }),
      async run(input) {
        const backend = input.instructions?.startsWith("# Backend");
        const web = input.instructions?.startsWith("# Web");
        let output: unknown = {
          note: "Use the agreed mock API.",
          criteria: ["Save displays Saved."],
        };
        if (web || backend) {
          writers.push(web ? "web" : "backend");
          const state = fixture.store.snapshot().sessions[0]!;
          assert.equal(
            state.tasks.filter((task) => task.status === "running").length,
            1,
          );
          if (web && writers.length === 1) {
            assert.match(
              state.tasks[1]!.integration!.detail!,
              /Waiting for resource/,
            );
          } else if (backend) {
            assert.equal(state.tasks[0]?.integration?.state, "integrated");
          }
          assert.match(input.prompt, /Local, in-process mock for POST/);
          output = {
            summary: "Edited assigned file.",
            files: [{
              path: writers.length === 1 ? "button.mjs" : "api.mjs",
              content: writers.length === 1
                ? fixtureWeb
                : backend
                ? fixtureApi.replace('"Saved"', '"Incorrect"')
                : fixtureApi,
            }],
          };
        }
        if (input.instructions?.startsWith("# Code reviewer")) {
          assert.match(input.prompt, /diff --git a\/api.mjs b\/api.mjs/);
          assert.match(input.prompt, /diff --git a\/button.mjs b\/button.mjs/);
          output = { summary: "Reviewed both changes.", blocking: [] };
        }
        input.onEvent({ kind: "message", text: JSON.stringify(output) });
        return "completed";
      },
    },
    undefined,
    true,
  );
  try {
    const { service, sessionId, store } = fixture;
    await service.start(sessionId, request);
    await service.wait(sessionId);
    await service.approve(sessionId);
    await service.wait(sessionId);
    const session = store.snapshot().sessions[0]!;
    assert.equal(
      session.workflow?.stage,
      "verification",
      session.workflow?.detail ?? "",
    );
    assert.deepEqual(writers, ["web", "backend"]);
    assert.equal(
      session.tasks[1]?.checkout?.startCommit,
      session.tasks[0]?.integration?.integratedCommit,
    );
    assert.ok(session.tasks.every((task) => task.status === "waiting"));
    assert.equal(await git(fixture.original, "status", "--porcelain"), "");
    await service.decideCheck(
      sessionId,
      session.workflow!.checkApprovalId!,
      true,
    );
    await service.wait(sessionId);
    assert.equal(
      store.snapshot().sessions[0]?.workflow?.checks.at(-1)?.status,
      "failed",
    );
    const blocked = store.snapshot().sessions[0]!;
    assert.equal(blocked.workflow?.stage, "blocked");
    assert.ok(
      blocked.tasks.every((task) => task.integration?.state === "integrated"),
    );
    assert.equal(blocked.workflow?.report, undefined);
    await service.fix(sessionId);
    await service.wait(sessionId);
    const fixed = store.snapshot().sessions[0]!;
    assert.equal(
      fixed.tasks.at(-1)?.checkout?.baseCommit,
      blocked.workflow?.review?.commit,
    );
    assert.equal(
      fixed.workflow?.stage,
      "verification",
      fixed.workflow?.detail ?? "",
    );
    await service.decideCheck(
      sessionId,
      fixed.workflow!.checkApprovalId!,
      true,
    );
    await service.wait(sessionId);
    assert.equal(
      store.snapshot().sessions[0]?.workflow?.checks.at(-1)?.status,
      "passed",
    );
    assert.equal(store.snapshot().sessions[0]?.workflow?.stage, "verification");
  } finally {
    await fixture.service.shutdown();
    await fixture.cleanup();
  }
});

test("contract revision aborts concurrent writers, preserves branches, and requires new plan approval", async () => {
  const { createWorkflowFixture, parallelRequest, waitUntil } = await import(
    "./workflow-fixture"
  );
  const fixture = await createWorkflowFixture(
    {
      status: async () => ({ ready: true, detail: "Fixture" }),
      async run(input) {
        if (
          input.instructions?.startsWith("# Web") ||
          input.instructions?.startsWith("# Backend")
        ) {
          const role = input.instructions.startsWith("# Web")
            ? "Web"
            : "Backend";
          const answer = await input.ask?.(`${role} needs a decision`);
          assert.equal(answer, `Answer for ${role}`);
          if (!input.signal.aborted) {
            await new Promise<void>((resolve) =>
              input.signal.addEventListener("abort", () => resolve(), {
                once: true,
              })
            );
          }
          return "cancelled";
        }
        input.onEvent({
          kind: "message",
          text: JSON.stringify({
            note: "Use the shared contract.",
            criteria: ["Save uses the API."],
          }),
        });
        return "completed";
      },
    },
    undefined,
    true,
  );
  try {
    const { service, sessionId, store } = fixture;
    await service.start(sessionId, parallelRequest);
    await service.wait(sessionId);
    await service.approve(sessionId);
    await waitUntil(
      () =>
        store.snapshot().sessions[0]?.tasks.filter((task) => task.checkout)
          .length === 2,
      5_000,
    );
    const answered = new Set<string>();
    for (let index = 0; index < 2; index++) {
      await waitUntil(
        () => Boolean(store.snapshot().sessions[0]?.workflow?.question),
        5_000,
      );
      const question = store.snapshot().sessions[0]!.workflow!.question!;
      const role = question.text.split(" ")[0]!;
      answered.add(role);
      await service.answer(sessionId, question.id, `Answer for ${role}`);
    }
    assert.deepEqual([...answered].sort(), ["Backend", "Web"]);
    const running = store.snapshot().sessions[0]!;
    assert.equal(
      running.tasks[0]?.contractCommit,
      running.tasks[1]?.contractCommit,
    );
    const recovery = path.join(fixture.root, "recovery.json");
    await writeFile(recovery, await readFile(fixture.filename));
    const restored = await new StateStore(recovery).load();
    assert.equal(restored.sessions[0]?.workflow?.stage, "blocked");
    assert.equal(
      restored.sessions[0]?.tasks[0]?.checkout?.branch,
      running.tasks[0]?.checkout?.branch,
    );
    assert.equal(
      restored.sessions[0]?.tasks[1]?.checkout?.branch,
      running.tasks[1]?.checkout?.branch,
    );
    const revised = await service.reviseContract(
      sessionId,
      parallelRequest.parallel.contract + " Reject unexpected paths.",
    );
    assert.equal(revised.sessions[0]?.workflow?.stage, "plan_review");
    assert.ok(
      revised.sessions[0]?.tasks.every((task) =>
        task.integration?.state === "superseded"
      ),
    );
    await assert.rejects(
      () =>
        service.approve(
          sessionId,
          JSON.stringify(running.workflow?.revisions.at(-1)),
        ),
      /plan changed/,
    );
    assert.equal(revised.sessions[0]?.workflow?.revisions.length, 2);
    assert.equal(
      revised.sessions[0]?.workflow?.revisions.at(-1)?.contractCommit,
      undefined,
    );
  } finally {
    await fixture.service.shutdown();
    await fixture.cleanup();
  }
});

test("serial Git integration stops on conflict and preserves both versions", async () => {
  const { createWorkflowFixture } = await import("./workflow-fixture");
  const { git } = await import("../electron/git");
  const { integrateTask, validateParallelPlan } = await import(
    "../electron/parallel-work"
  );
  const { parallelRequest } = await import("./workflow-fixture");
  const invalid = structuredClone(parallelRequest.parallel);
  invalid.assignments[1]!.files = ["button.mjs"];
  assert.throws(
    () => validateParallelPlan(invalid, parallelRequest.files),
    /ownership overlaps/,
  );
  const fixture = await createWorkflowFixture({
    status: async () => ({ ready: false, detail: "Fixture" }),
    run: async () => "failed",
  });
  try {
    const other = path.join(fixture.root, "conflicting");
    const root = fixture.worktree;
    await git(root, "worktree", "add", "-b", "conflicting-task", other, "HEAD");
    async function commit(root: string, content: string) {
      await writeFile(path.join(root, "button.mjs"), content);
      await git(root, "add", "button.mjs");
      await git(
        root,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@localhost",
        "commit",
        "-m",
        content,
      );
      return (await git(root, "rev-parse", "HEAD")).trim();
    }
    const before = await commit(root, "session version");
    const incoming = await commit(other, "task version");
    assert.deepEqual(await integrateTask(root, incoming), {
      commit: null,
      conflicts: ["button.mjs"],
    });
    assert.equal((await git(root, "rev-parse", "HEAD")).trim(), before);
    assert.equal((await git(other, "rev-parse", "HEAD")).trim(), incoming);
    assert.equal(await git(root, "status", "--porcelain"), "");
    assert.equal(
      await readFile(path.join(root, "button.mjs"), "utf8"),
      "session version",
    );
  } finally {
    await fixture.cleanup();
  }
});
