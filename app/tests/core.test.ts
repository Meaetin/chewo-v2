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
import { assistantProse } from "../src/assistant-prose";
import "./codex-controls.test";
import "./project-chat.test";
import "./specialist-questions.test";
import "./workflow-stop.test";

const execFileAsync = promisify(execFile);

test("assistant prose formats Markdown bold while preserving literal and code asterisks", () => {
  assert.deepEqual(assistantProse("Use the **icon rail only**."), [
    { text: "Use the ", bold: false },
    { text: "icon rail only", bold: true },
    { text: ".", bold: false },
  ]);
  assert.deepEqual(assistantProse("Type \\*\\*literal\\*\\*, `**code**`, or 2 * 3.\n\n```md\n**sample**\n```"), [
    { text: "Type **literal**, `**code**`, or 2 * 3.\n\n```md\n**sample**\n```", bold: false },
  ]);
  assert.deepEqual(assistantProse("The **draft is incomplete"), [
    { text: "The **draft is incomplete", bold: false },
  ]);
});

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

test("the Files tree decorates working tree changes and rolls them up to folders", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "aw-file-status-"));
  const { git } = await import("../electron/git");
  try {
    await git(root, "init", "-q");
    await mkdir(path.join(root, "app/electron"), { recursive: true });
    await mkdir(path.join(root, "docs"));
    await mkdir(path.join(root, "private"));
    await writeFile(path.join(root, "app/electron/main.ts"), "original main\n");
    await writeFile(path.join(root, "app/old name.ts"), "original name\n");
    await writeFile(path.join(root, "docs/obsolete.md"), "obsolete\n");
    await writeFile(path.join(root, "docs/current.md"), "current\n");
    await git(root, "add", ".");
    await git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
      "commit", "-qm", "Base");
    await writeFile(path.join(root, "app/electron/main.ts"), "updated main\n");
    await writeFile(path.join(root, "app/electron/new.ts"), "untracked\n");
    await writeFile(path.join(root, "app/added.ts"), "staged\n");
    await git(root, "add", "app/added.ts");
    await git(root, "mv", "app/old name.ts", "app/new name.ts");
    await rm(path.join(root, "docs/obsolete.md"));
    await writeFile(path.join(root, "private/.env"), "excluded\n");

    const { tree } = await listProjectFiles(root, { includeGitStatus: true });
    const app = tree.find((file) => file.name === "app")!;
    const electron = app.children?.find((file) => file.name === "electron")!;
    assert.equal(app.status, "mixed");
    assert.equal(electron.status, "mixed");
    assert.deepEqual(electron.children, [
      { name: "main.ts", status: "modified" },
      { name: "new.ts", status: "untracked" },
    ]);
    assert.equal(app.children?.find((file) => file.name === "new name.ts")?.status, "renamed");
    assert.equal(app.children?.find((file) => file.name === "added.ts")?.status, "added");
    assert.equal(tree.find((file) => file.name === "docs")?.status, "deleted");
    assert.deepEqual(tree.find((file) => file.name === "private"), { name: "private", children: [] });
    assert.equal((await listProjectFiles(root)).tree.find((file) => file.name === "app")?.status, undefined);

    await git(root, "config", "filter.fixture.clean", "false");
    assert.equal((await listProjectFiles(root, { includeGitStatus: true })).tree
      .find((file) => file.name === "app")?.status, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("manual worktree setup reviews dirty changes, supports cancellation and retry, and isolates the session", async () => {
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
    assert.equal((await git(checkout.path, "log", "-1", "--format=%s")).trim(), "chore: snapshot selected local files");
    assert.match(await git(checkout.path, "log", "-1", "--format=%b"), /index\.html[\s\S]*remove\.txt/);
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

    assert.deepEqual(await service.ensureSession(dirtyId), checkout);
    assert.equal(await git(original, "status", "--porcelain=v1"), dirtyStatus);
    assert.equal(await git(original, "branch", "--show-current"), branch);
    const restored = await new StateStore(filename).load();
    assert.ok(
      restored.sessions[1]?.audit.some((item) =>
        item.action === "snapshot_recorded"
      ),
    );
    assert.equal(restored.sessions[1]?.checkout?.branch, checkout.branch);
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
  const notifications = [
    ["turn/started", { turn: { id: "test-turn", status: "inProgress" } }],
    ["item/agentMessage/delta", { delta: "Fixture" }],
    ["item/completed", { item: { type: "agentMessage", text: "Fixture response" } }],
    ["turn/completed", { turn: { id: "test-turn", status: "completed" } }],
  ] as const;
  assert.deepEqual(notifications.map(([method, params]) => normalizeProviderEvent(method, params)), [
    { kind: "progress", detail: "Codex started responding" },
    { kind: "delta", text: "Fixture" },
    { kind: "message", text: "Fixture response" },
    { kind: "finished", status: "completed" },
  ]);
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

test("attachment text is validated and the manager retries its own message with the same files", async () => {
  const { ConversationService } = await import("../electron/conversations");
  const temp = await mkdtemp(path.join(os.tmpdir(), "aw-chat-attachments-"));
  try {
    const filename = path.join(temp, "state.json");
    const store = new StateStore(filename);
    await store.load();
    const workspace = new WorkspaceService(store);
    const id = (await workspace.createSession(null)).activeSessionId!;
    const prompts: string[] = [];
    const service = new ConversationService(store, {
      status: async () => ({ ready: true, detail: "Fixture provider" }),
      async run(input) {
        prompts.push(input.prompt);
        return prompts.length === 1 ? "failed" : "completed";
      },
    }, () => {});
    await assert.rejects(service.send(id, "Read this", [{ name: "../notes.md", text: "Hidden" }]), /attachment name/i);
    await assert.rejects(service.send(id, "Read this", [{ name: "image.svg", text: "<svg/>" }]), /text file/i);
    await assert.rejects(service.send(id, "Read this", [{ name: "notes.md", text: "Bearer 123456789012" }]), /credential/i);
    await assert.rejects(service.send(id, "Read this", [{ name: "notes.md", text: "x".repeat(17_000) }]), /16 KB/i);
    assert.equal(store.snapshot().sessions[0]!.messages.length, 0);
    const files = [{ name: "notes.md", text: "Keyboard activation still needs a check." }];
    await service.send(id, "Read this", files);
    await service.wait(id);
    await store.update((state) => {
      state.sessions[0]!.messages.push({
        id: "specialist-message", role: "user", text: "Can you inspect this?",
        recipientId: "specialist", createdAt: new Date().toISOString(),
      });
    });
    await service.retry(id);
    await service.wait(id);
    assert.equal(prompts.length, 2);
    assert.ok(prompts.every((prompt) => prompt.includes("Read this") && prompt.includes(files[0]!.text)));
    const reopened = await new StateStore(filename).load();
    assert.deepEqual(reopened.sessions[0]!.messages[0]!.attachments, files);
    assert.equal(reopened.sessions[0]!.messages[0]!.text, "Read this");
    assert.equal(reopened.sessions[0]!.messages.filter((message) => message.role === "user").length, 2);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("pasted PNGs reach Codex as images and retry from the saved attachment", async () => {
  const { ConversationService } = await import("../electron/conversations");
  const temp = await mkdtemp(path.join(os.tmpdir(), "aw-chat-image-"));
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKSUAAAAASUVORK5CYII=";
  const attachment = { kind: "image", name: "image.png", mimeType: "image/png", base64: png } as const;
  try {
    const filename = path.join(temp, "state.json");
    const store = new StateStore(filename);
    await store.load();
    const id = (await new WorkspaceService(store).createSession(null)).activeSessionId!;
    const turns: import("../electron/codex").ProviderRun[] = [];
    const service = new ConversationService(store, {
      status: async () => ({ ready: true, detail: "Fixture provider" }),
      async run(input) {
        turns.push(input);
        return turns.length === 1 ? "failed" : "completed";
      },
    }, () => {});
    await service.send(id, "Describe this screenshot", [attachment]);
    await service.wait(id);
    await service.retry(id);
    await service.wait(id);
    assert.deepEqual(turns.map(({ images }) => images), [
      [{ mimeType: "image/png", base64: png }],
      [{ mimeType: "image/png", base64: png }],
    ]);
    assert.ok(turns.every(({ prompt }) => prompt.includes("Describe this screenshot") && !prompt.includes(png)));
    assert.deepEqual((await new StateStore(filename).load()).sessions[0]?.messages[0]?.attachments, [attachment]);
    await assert.rejects(service.send(id, "Invalid", [{ ...attachment, base64: "SGVsbG8=" }]), /valid PNG/i);
    await assert.rejects(service.send(id, "Wrong type", [{ ...attachment, name: "photo.jpg" }]), /file type/i);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("chat model and reasoning selections reach the provider and context appears after a sample", async () => {
  const { ConversationService } = await import("../electron/conversations");
  const temp = await mkdtemp(path.join(os.tmpdir(), "aw-chat-controls-"));
  try {
    const store = new StateStore(path.join(temp, "state.json"));
    await store.load();
    const id = (await new WorkspaceService(store).createSession(null)).activeSessionId!;
    const selections: unknown[] = [];
    const service = new ConversationService(store, {
      status: async () => ({ ready: true, detail: "Fixture provider" }),
      async run(input) {
        selections.push({ model: input.model, effort: input.effort });
        if (selections.length === 1) {
          input.onEvent({ kind: "context", context: { usedTokens: 2_000, contextWindow: 16_000 } });
        }
        return "completed";
      },
    }, () => {});
    const conversation = () => store.snapshot().sessions[0]!.conversation;
    assert.equal(conversation()?.contextUsage, undefined);
    await service.send(id, "Use the selected model", undefined, { model: "model-a", effort: "high" });
    await service.wait(id);
    assert.deepEqual(conversation()?.selection, { model: "model-a", effort: "high" });
    assert.deepEqual(conversation()?.contextUsage, { usedTokens: 2_000, contextWindow: 16_000 });
    await service.send(id, "Change the model", undefined, { model: "model-b" });
    await service.wait(id);
    assert.equal(conversation()?.contextUsage, undefined);
    await service.send(id, "Keep the model");
    await service.wait(id);
    assert.deepEqual(selections, [{ model: "model-a", effort: "high" }, { model: "model-b", effort: undefined }, { model: "model-b", effort: undefined }]);
    await assert.rejects(service.send(id, "Invalid", undefined, { effort: "high" }), /model/i);
  } finally {
    await rm(temp, { recursive: true, force: true });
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
          if (!input.outputSchema && input.tools) {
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

test("project chats start at the latest commit and keep one checkout through plan approval", async () => {
  const { SpecialistChatService } = await import("../electron/specialist-chat");
  const { ConversationService } = await import("../electron/conversations");
  const { git } = await import("../electron/git");
  const { createWorkflowFixture, buttonSource, finishedSource, waitUntil } = await import("./workflow-fixture");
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
      if (!input.outputSchema && input.tools) {
        const read = input.tools.find((tool) => tool.name === "read_project_file")!;
        assert.equal(await read.invoke({ path: "button.mjs" }), buttonSource);
        await assert.rejects(read.invoke({ path: "../outside.txt" }));
        await assert.rejects(read.invoke({ path: ".env" }));
        await assert.rejects(read.invoke({ path: ".dev-profile/workspace-state.json" }));
        const plan = input.tools.find((tool) => tool.name === "propose_project_change");
        if (input.prompt === "Check the latest commit") {
          assert.equal(plan, undefined);
          assert.equal(await read.invoke({ path: "latest.txt" }), "Latest committed content");
          input.onEvent({ kind: "message", text: "I can read the session files." });
        } else if (input.prompt === "What does the button do?") {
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
          : { summary: "Reviewed the change.", blocking: [], commitSubject: "feat: show Saved after clicking Save" };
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
    const specialist = new SpecialistChatService(store, provider, { reviewer: "Review" }, () => {}, worktrees);
    const conversations = new ConversationService(store, provider, () => {}, service, specialist, worktrees);
    await conversations.send(askId, "What does the button do?");
    await conversations.wait(askId);
    const savedAsk = store.snapshot().sessions.find((item) => item.id === askId)!;
    assert.equal(savedAsk.conversation?.status, "completed", savedAsk.conversation?.detail ?? "");
    assert.equal(savedAsk.workflow, undefined);
    assert.ok(savedAsk.checkout);
    await writeFile(path.join(original, "latest.txt"), "Latest committed content");
    await git(original, "add", "--", "latest.txt");
    await git(original, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-m", "Latest project commit");
    const latest = (await git(original, "rev-parse", "HEAD")).trim();
    await writeFile(path.join(original, "notes.md"), "Local changes");
    assert.notEqual(savedAsk.checkout.baseCommit, latest);

    const id = (await workspace.createSession(projectId)).activeSessionId!;
    const chat = () => store.snapshot().sessions.find((item) => item.id === id)!;
    await Promise.all([
      specialist.send(id, "reviewer", "Check the latest commit"),
      conversations.send(id, "Make the Save button show Saved"),
    ]);
    await waitUntil(() => chat().messages.some((message) => message.text === "I can read the session files."), 5_000);
    await conversations.wait(id);
    assert.equal(chat().conversation?.status, "completed", chat().conversation?.detail ?? "");
    assert.equal(chat().workflow?.stage, "plan_review");
    const checkout = chat().checkout!;
    assert.equal(checkout.baseCommit, latest);
    assert.equal(await readFile(path.join(checkout.path, "latest.txt"), "utf8"), "Latest committed content");
    const branches = await git(original, "worktree", "list", "--porcelain");
    assert.equal(branches.match(/^worktree /gm)?.length, 4);
    const revision = JSON.stringify(chat().workflow!.revisions.at(-1));
    await assert.rejects(service.approve(id, "stale"), /plan changed/i);
    const approval = await service.approve(id, revision);
    assert.equal(approval.kind, "approved");
    await service.wait(id);
    assert.equal(chat().workflow?.stage, "verification", chat().workflow?.detail ?? "");
    assert.deepEqual(chat().checkout, checkout);
    assert.equal(await git(original, "worktree", "list", "--porcelain").then((raw) => raw.match(/^worktree /gm)?.length), 4);
    assert.equal(await readFile(path.join(chat().checkout!.path, "button.mjs"), "utf8"), finishedSource);
    await assert.rejects(readFile(path.join(chat().checkout!.path, "notes.md")), { code: "ENOENT" });
    assert.equal(await readFile(path.join(original, "button.mjs"), "utf8"), buttonSource);
    assert.equal(await readFile(path.join(original, "notes.md"), "utf8"), "Local changes");
    assert.equal(chat().workflow?.checks.length, 0);
    assert.equal((await git(checkout.path, "log", "-1", "--format=%s")).trim(), "feat: show Saved after clicking Save");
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

test("a failed local check and a blocking review prevent completion; a fix starts from the current session edits", async () => {
  const { git } = await import("../electron/git");
  const { createWorkflowFixture, finishedSource, fixtureRequest } =
    await import("./workflow-fixture");
  let edits = 0;
  let reviews = 0;
  const publications: string[] = [];
  const pullRequest = "https://github.com/fixture/project/pull/12";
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
          commitSubject: reviews === 1 ? "feat: display Save progress" : "fix: show Saved when saving finishes",
        };
      }
      input.onEvent({ kind: "message", text: JSON.stringify(output) });
      return "completed";
    },
  }, undefined, false, async (_root, checkout, work, commit) => {
    publications.push(commit);
    assert.equal((await git(checkout.path, "rev-parse", "HEAD")).trim(), commit);
    assert.equal(work.checks.filter((check) => check.commit === commit).length, 2);
    if (publications.length === 1) throw new Error("Fixture network failure");
    return pullRequest;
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
    assert.equal((await git(fixture.worktree, "rev-parse", "HEAD")).trim(), failedRevision);
    assert.ok(await git(fixture.worktree, "diff", "--cached", "--name-only"));
    assert.equal(publications.length, 0);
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
    const verified = snapshot().workflow!.review!.commit;
    assert.equal((await git(fixture.worktree, "log", "-1", "--format=%s")).trim(), "fix: show Saved when saving finishes");
    assert.equal((await git(fixture.worktree, "log", "-1", "--format=%s", failedRevision)).trim(), "feat: display Save progress");
    assert.equal(snapshot().workflow?.publication?.status, "failed");
    assert.deepEqual(publications, [verified]);
    await service.retryPublication(sessionId);
    assert.deepEqual(publications, [verified, verified]);
    assert.equal((await git(fixture.worktree, "rev-list", "--count", "HEAD", "--not", failedRevision)).trim(), "1");
    const recovered = await new StateStore(fixture.filename).load();
    assert.deepEqual(recovered.sessions[0]?.workflow?.publication, {
      status: "published", commit: verified, url: pullRequest,
    });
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

test("generic commit subjects leave edits staged for a review retry", async () => {
  const { git } = await import("../electron/git");
  const { createWorkflowFixture, finishedSource, fixtureRequest } = await import("./workflow-fixture");
  let reviewerCalls = 0;
  let writerCalls = 0;
  const fixture = await createWorkflowFixture({
    status: async () => ({ ready: true, detail: "Fixture" }),
    async run(input) {
      let result: unknown = { note: "Update the label.", criteria: ["Save shows Saved."] };
      if (input.instructions?.startsWith("# Web")) {
        writerCalls++;
        result = { summary: "Updated label.", files: [{ path: "button.mjs", content: finishedSource }] };
      }
      if (input.instructions?.startsWith("# Code reviewer")) {
        reviewerCalls++;
        assert.match(input.prompt, /Conventional Commit subject/);
        assert.match(input.prompt, /return "Saved"/);
        result = {
          summary: "The staged diff meets the plan.",
          blocking: [],
          commitSubject: reviewerCalls < 3 ? "feat: implement approved feature" : "fix(save): show Saved after activation",
        };
      }
      input.onEvent({ kind: "message", text: JSON.stringify(result) });
      return "completed";
    },
  });
  const { service, store, worktree, sessionId } = fixture;
  try {
    const baseline = (await git(worktree, "rev-parse", "HEAD")).trim();
    await service.start(sessionId, fixtureRequest);
    await service.wait(sessionId);
    await service.approve(sessionId);
    await service.wait(sessionId);
    const work = () => store.snapshot().sessions[0]?.workflow;
    assert.equal(reviewerCalls, 2);
    assert.equal(work()?.stage, "blocked");
    assert.match(work()?.detail ?? "", /specific Conventional Commit subject/);
    assert.equal((await git(worktree, "rev-parse", "HEAD")).trim(), baseline);
    assert.equal((await git(worktree, "diff", "--cached", "--name-only")).trim(), "button.mjs");
    await service.fix(sessionId);
    await service.wait(sessionId);
    assert.equal(writerCalls, 1);
    assert.equal(work()?.stage, "verification", work()?.detail ?? "Review did not reach verification.");
    assert.equal((await git(worktree, "log", "-1", "--format=%s")).trim(), "fix(save): show Saved after activation");
  } finally {
    await service.shutdown();
    await fixture.cleanup();
  }
});

test("an outside staged edit during review prevents a session commit", async () => {
  const { git } = await import("../electron/git");
  const { createWorkflowFixture, finishedSource, fixtureRequest } = await import("./workflow-fixture");
  let worktree = "";
  const fixture = await createWorkflowFixture({
    status: async () => ({ ready: true, detail: "Fixture" }),
    async run(input) {
      let result: unknown = { note: "Update the label.", criteria: ["Save shows Saved."] };
      if (input.instructions?.startsWith("# Web")) {
        result = { summary: "Updated label.", files: [{ path: "button.mjs", content: finishedSource }] };
      }
      if (input.instructions?.startsWith("# Code reviewer")) {
        await writeFile(path.join(worktree, "outside.txt"), "Added by the user during review.");
        await git(worktree, "add", "--", "outside.txt");
        result = { summary: "Staged diff passed review.", blocking: [], commitSubject: "fix: show Saved after activation" };
      }
      input.onEvent({ kind: "message", text: JSON.stringify(result) });
      return "completed";
    },
  });
  worktree = fixture.worktree;
  const { service, store, sessionId } = fixture;
  try {
    const baseline = (await git(worktree, "rev-parse", "HEAD")).trim();
    await service.start(sessionId, fixtureRequest);
    await service.wait(sessionId);
    await service.approve(sessionId);
    await service.wait(sessionId);
    const work = store.snapshot().sessions[0]?.workflow;
    assert.equal(work?.stage, "blocked");
    assert.match(work?.detail ?? "", /index changed/);
    assert.equal((await git(worktree, "rev-parse", "HEAD")).trim(), baseline);
    assert.match(await git(worktree, "diff", "--cached", "--name-only"), /outside.txt/);
    assert.equal(work?.publication, undefined);
  } finally {
    await service.shutdown();
    await fixture.cleanup();
  }
});

test("workflow recovery preserves assigned worktrees and closes interrupted questions", async () => {
  const { createWorkflowFixture, fixtureRequest } = await import(
    "./workflow-fixture"
  );
  const fixture = await createWorkflowFixture({
    status: async () => ({ ready: false, detail: "Fixture" }),
    run: async () => "failed",
  });
  try {
    await fixture.store.update((state) => {
      const chat = state.sessions[0]!;
      chat.workflow = {
        request: fixtureRequest,
        stage: "execution",
        checks: [],
        revisions: [],
        changedFiles: [],
        agents: [{
          id: "web",
          role: "web",
          task: "Implement",
          status: "waiting",
          transcript: [],
        }],
      };
      chat.messages.push(
        {
          id: "web-question",
          role: "assistant",
          text: "Which behavior?",
          agentId: "web",
          createdAt: new Date().toISOString(),
          question: { status: "waiting", speaker: "web" },
        },
        {
          id: "legacy-question",
          role: "assistant",
          text: "Which status?",
          createdAt: new Date().toISOString(),
          question: { status: "waiting", speaker: "backend" },
        },
      );
      Object.assign(chat.workflow, {
        question: { id: "legacy-question", agentId: "backend", text: "Which status?" },
      });
    });
    const state = await new StateStore(fixture.filename).load();
    assert.equal(state.sessions[0]?.workflow?.stage, "blocked");
    assert.equal(state.sessions[0]?.workflow?.agents[0]?.status, "failed");
    assert.equal("question" in state.sessions[0]!.workflow!, false);
    assert.deepEqual(state.sessions[0]?.messages.slice(-2).map((message) =>
      message.question?.status), ["closed", "closed"]);
    assert.equal(state.sessions[0]?.checkout?.path, fixture.worktree);
    assert.equal(
      state.sessions[0]?.audit.at(-1)?.action,
      "workflow_interrupted",
    );
  } finally {
    await fixture.cleanup();
  }
});

test("a disconnected workflow resumes its saved agent and task without rerunning the command", async () => {
  const { CodexConnectionError } = await import("../electron/codex");
  const { ProjectCommandService } = await import("../electron/project-commands");
  const { WorktreeService } = await import("../electron/worktrees");
  const { WorkflowService } = await import("../electron/workflows");
  const { fixtureRequest, finishedSource, createWorkflowFixture } = await import("./workflow-fixture");
  let command = "";
  let writerCalls = 0;
  const provider: import("../electron/codex").ConversationProvider = {
    status: async () => ({ ready: true, detail: "Fixture" }),
    async run(input) {
      let result: unknown = { note: "Update the label", criteria: ["Save shows Saved"] };
      if (input.instructions?.startsWith("# Web")) {
        writerCalls++;
        assert.equal(input.threadId, writerCalls === 1 ? undefined : "writer-thread");
        await input.started("writer-thread", `turn-${writerCalls}`);
        const tool = input.tools?.find(({ name }) => name === "run_project_command");
        assert.ok(tool);
        if (writerCalls === 2) assert.match(input.prompt, /saved shell result/);
        const receipt = JSON.parse(await tool.invoke({ command, reason: "Gather the saved result." }));
        assert.equal(receipt.output, "saved shell result");
        if (writerCalls === 1) throw new CodexConnectionError("Codex disconnected.");
        result = { summary: "Saved label", files: [{ path: "button.mjs", content: finishedSource }] };
      } else if (input.instructions?.startsWith("# Code reviewer")) {
        result = { summary: "Review passed", blocking: [], commitSubject: "fix: show the Saved label" };
      }
      input.onEvent({ kind: "message", text: JSON.stringify(result) });
      return "completed";
    },
  };
  const fixture = await createWorkflowFixture(provider);
  const { store, filename, worktrees, roles, sessionId, root, worktree } = fixture;
  const commands = new ProjectCommandService(store, () => {});
  const service = new WorkflowService(store, worktrees, provider, roles, () => {}, undefined, commands);
  const receipt = path.join(root, "command-receipt");
  command = `printf run >> ${JSON.stringify(receipt)} && printf "saved shell result"`;
  let resumed: InstanceType<typeof WorkflowService> | undefined;
  try {
    await commands.setMode(sessionId, "automatic");
    await service.start(sessionId, fixtureRequest);
    await service.wait(sessionId);
    await service.approve(sessionId);
    await service.wait(sessionId);
    const blocked = store.snapshot().sessions[0]!;
    assert.equal(blocked.workflow?.stage, "blocked", blocked.workflow?.detail ?? "");
    const writer = blocked.workflow?.agents.find((agent) => agent.role === "web");
    assert.ok(writer?.interrupted);
    assert.equal(blocked.tasks.length, 1);
    assert.equal(await readFile(receipt, "utf8"), "run");

    const restored = new StateStore(filename);
    await restored.load();
    resumed = new WorkflowService(restored, new WorktreeService(restored, path.join(root, "worktrees")),
      provider, roles, () => {}, undefined, new ProjectCommandService(restored, () => {}));
    await resumed.fix(sessionId);
    await resumed.wait(sessionId);
    const chat = restored.snapshot().sessions[0]!;
    assert.equal(chat.workflow?.stage, "verification", chat.workflow?.detail ?? "");
    assert.deepEqual(chat.tasks.map(({ id }) => id), blocked.tasks.map(({ id }) => id));
    assert.deepEqual(chat.workflow?.agents.filter((agent) => agent.role === "web").map(({ id }) => id), [writer.id]);
    assert.equal(chat.workflow?.agents.find((agent) => agent.id === writer.id)?.status, "done");
    assert.equal(await readFile(receipt, "utf8"), "run");
    assert.equal(await readFile(path.join(worktree, "button.mjs"), "utf8"), finishedSource);
  } finally {
    await resumed?.shutdown();
    await service.shutdown();
    await fixture.cleanup();
  }
});

test("retrying an interrupted writer after reopening restores its plan, source, and original image", async () => {
  const { ConversationService } = await import("../electron/conversations");
  const { WorkflowService } = await import("../electron/workflows");
  const { WorktreeService } = await import("../electron/worktrees");
  const { buttonSource, createWorkflowFixture, finishedSource, waitUntil } = await import("./workflow-fixture");
  const image = {
    kind: "image" as const, name: "reference.png", mimeType: "image/png" as const,
    base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKSUAAAAASUVORK5CYII=",
  };
  const note = "Keep the existing button handler and only change its status label.";
  const criteria = ["Activating Save displays Saved."];
  type Run = import("../electron/codex").ProviderRun;
  const writes: Pick<Run, "prompt" | "images">[] = [];
  const provider: import("../electron/codex").ConversationProvider = {
    status: async () => ({ ready: true, detail: "Fixture" }),
    async run(input) {
      if (!input.outputSchema && input.tools) {
        await input.tools.find((tool) => tool.name === "propose_project_change")!.invoke({
          intent: "Update the Save button.", note, criteria, files: ["button.mjs"],
        });
        input.onEvent({ kind: "message", text: "Plan ready." });
      } else if (input.instructions?.startsWith("# Web implementer")) {
        await input.started("writer-thread", "writer-turn");
        writes.push({ prompt: input.prompt, images: input.images });
        if (writes.length === 1) {
          await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
          return "cancelled";
        }
        input.onEvent({ kind: "message", text: JSON.stringify({
          summary: "Updated the label.", files: [{ path: "button.mjs", content: finishedSource }],
        }) });
      } else {
        input.onEvent({ kind: "message", text: JSON.stringify({ summary: "Reviewed.", blocking: [], commitSubject: "fix: show Saved after activation" }) });
      }
      return "completed";
    },
  };
  const fixture = await createWorkflowFixture(provider);
  try {
    const { store, service, sessionId, roles } = fixture;
    const conversations = new ConversationService(store, provider, () => {}, service);
    await conversations.send(sessionId, "Update the Save button to match the reference.", [image]);
    await conversations.wait(sessionId);
    assert.equal(store.snapshot().sessions[0]?.workflow?.stage, "plan_review",
      store.snapshot().sessions[0]?.conversation?.detail ?? "The plan was not saved.");
    await service.approve(sessionId);
    await waitUntil(() => writes.length === 1, 5_000);
    const recovery = path.join(fixture.root, "recovery.json");
    await writeFile(recovery, await readFile(fixture.filename));
    await service.shutdown();
    const reopened = new StateStore(recovery);
    await reopened.load();
    const restored = new WorkflowService(reopened, new WorktreeService(reopened, path.join(fixture.root, "retry-worktrees")),
      provider, roles, () => {});
    await restored.fix(sessionId);
    await restored.wait(sessionId);
    const chat = reopened.snapshot().sessions[0]!;
    assert.equal(chat.workflow?.stage, "verification", chat.workflow?.detail ?? "The retry did not reach verification.");
    assert.equal(writes.length, 2);
    const retry = writes[1]!;
    assert.ok(retry.prompt.includes(note), "The new writer did not receive the approved plan.");
    assert.ok(retry.prompt.includes(criteria[0]!));
    assert.ok(retry.prompt.includes(JSON.stringify(buttonSource)));
    assert.ok(retry.prompt.includes("reference.png"));
    assert.deepEqual(retry.images, [{ mimeType: image.mimeType, base64: image.base64 }]);
    assert.deepEqual(writes[0]?.images, retry.images);
    assert.equal(await readFile(path.join(chat.checkout!.path, "button.mjs"), "utf8"), finishedSource);
  } finally {
    await fixture.service.shutdown();
    await fixture.cleanup();
  }
});

test("saved plans that depend on local source require an explicit snapshot before starting", async () => {
  const { git } = await import("../electron/git");
  const { createWorkflowFixture } = await import("./workflow-fixture");
  const sourcePath = "writer-source.mjs";
  const originalSource = 'export const label = "Ready";\n';
  const updatedSource = 'export const label = "Saved";\n';
  const note = "Change the label in the existing local source.";
  const prompts: string[] = [];
  const fixture = await createWorkflowFixture({
    status: async () => ({ ready: true, detail: "Fixture" }),
    async run(input) {
      const writer = input.instructions?.startsWith("# Web implementer");
      if (writer) prompts.push(input.prompt);
      const result = writer
        ? { summary: "Implementation.", files: prompts.length === 1 ? [] : [
          { path: sourcePath, content: updatedSource },
          { path: "new-file.mjs", content: "export {};\n" },
        ] }
        : { summary: "Reviewed.", blocking: [], commitSubject: "feat: export the Saved status label" };
      input.onEvent({ kind: "message", text: JSON.stringify(result) });
      return "completed";
    },
  });
  try {
    const { original, store, service } = fixture;
    await writeFile(path.join(original, sourcePath), originalSource);
    await Promise.all(Array.from({ length: 41 }, (_, index) =>
      writeFile(path.join(original, `extra-${index}.txt`), "Unrelated local file")));
    const workspace = new WorkspaceService(store);
    const id = (await workspace.createSession(store.snapshot().activeProjectId!)).activeSessionId!;
    const chat = () => store.snapshot().sessions.find((item) => item.id === id)!;
    const head = (await git(original, "rev-parse", "HEAD")).trim();
    await service.proposeFromChat(id, "Update the label", {
      note, criteria: ["The label is Saved."], files: [sourcePath, "new-file.mjs"],
    }, head);
    const preview = await service.approve(id);
    assert.equal(preview.kind, "checkout_review_required");
    assert.deepEqual(preview.checkout.preview.requiredFiles, [sourcePath]);
    assert.equal(preview.checkout.preview.files[0]?.path, sourcePath);
    await assert.rejects(service.approve(id, undefined, {
      id: preview.checkout.id, choice: "commit", files: [],
    }), /Include the planned source files/);
    await assert.rejects(service.approve(id, undefined, {
      id: preview.checkout.id, choice: "snapshot", files: ["extra-0.txt"],
    }), /Include the planned source files/);
    assert.equal(chat().workflow?.stage, "plan_review");
    assert.equal(chat().checkout, undefined);
    assert.equal(prompts.length, 0);

    await service.approve(id, undefined, { id: preview.checkout.id, choice: "snapshot", files: [sourcePath] });
    await service.wait(id);
    const checkout = chat().checkout!;
    assert.equal(chat().workflow?.stage, "blocked");
    assert.ok(prompts[0]?.includes(JSON.stringify(originalSource)));
    await service.fix(id);
    await service.wait(id);
    assert.equal(chat().workflow?.stage, "verification", chat().workflow?.detail ?? "The retry did not reach verification.");
    assert.deepEqual(chat().checkout, checkout);
    assert.ok(prompts[1]?.includes(JSON.stringify(originalSource)));
    assert.equal(await readFile(path.join(checkout.path, sourcePath), "utf8"), updatedSource);
    assert.equal(await readFile(path.join(checkout.path, "new-file.mjs"), "utf8"), "export {};\n");
    assert.equal(await readFile(path.join(original, sourcePath), "utf8"), originalSource);
  } finally {
    await fixture.service.shutdown();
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
            assert.equal(state.tasks[0]?.integration?.state, "applied");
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
          output = { summary: "Reviewed both changes.", blocking: [], commitSubject: "feat: connect Save to the mock API" };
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
    assert.equal((await git(fixture.original, "worktree", "list", "--porcelain")).match(/^worktree /gm)?.length, 2);
    assert.equal((await git(fixture.worktree, "rev-parse", "HEAD^")).trim(), session.checkout?.baseCommit);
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
      blocked.tasks.every((task) => task.integration?.state === "applied"),
    );
    assert.equal(blocked.workflow?.report, undefined);
    await service.fix(sessionId);
    await service.wait(sessionId);
    const fixed = store.snapshot().sessions[0]!;
    assert.equal((await git(fixture.worktree, "rev-parse", "HEAD^")).trim(), blocked.workflow?.review?.commit);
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

test("mentioning a specialist starts one conversation and queues messages in order", async () => {
  const { SpecialistChatService } = await import("../electron/specialist-chat");
  const { waitUntil } = await import("./workflow-fixture");
  const root = await mkdtemp(path.join(os.tmpdir(), "aw-specialist-chat-"));
  const store = new StateStore(path.join(root, "workspace-state.json"));
  await store.load();
  const sessionId = (await new WorkspaceService(store).createSession(null)).activeSessionId!;
  const prompts: { text: string; threadId?: string }[] = [];
  let release!: () => void;
  const firstReply = new Promise<void>((resolve) => { release = resolve; });
  const specialists = new SpecialistChatService(store, {
    status: async () => ({ ready: true, detail: "Fixture" }),
    async run(input) {
      prompts.push({ text: input.prompt, threadId: input.threadId });
      await input.started("specialist-thread", `turn-${prompts.length}`);
      if (prompts.length === 1) await firstReply;
      input.onEvent({ kind: "message", text: `Reply to ${input.prompt}` });
      return "completed";
    },
  }, { web: "Explain software changes." }, () => {});
  const chat = () => store.snapshot().sessions[0]!;
  try {
    await specialists.send(sessionId, "web", "What would you recommend?");
    await waitUntil(() => chat().messages[0]?.delivery?.status === "delivered");
    await specialists.send(sessionId, "web", "What would you verify?");
    assert.equal(chat().messages[1]?.delivery?.status, "queued");
    assert.equal(chat().specialists?.length, 1);
    release();
    await waitUntil(() => chat().messages.some((message) => message.text === "Reply to What would you verify?"));
    assert.deepEqual(prompts, [
      { text: "What would you recommend?", threadId: undefined },
      { text: "What would you verify?", threadId: "specialist-thread" },
    ]);
    assert.equal(chat().messages[1]?.delivery?.status, "delivered");
    assert.equal(chat().messages.at(-1)?.agentId, chat().specialists?.[0]?.id);
  } finally {
    release();
    await specialists.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("stopping a specialist leaves other conversations and the stopped history intact", async () => {
  const { SpecialistChatService } = await import("../electron/specialist-chat");
  const { waitUntil } = await import("./workflow-fixture");
  const root = await mkdtemp(path.join(os.tmpdir(), "aw-stop-specialist-"));
  const store = new StateStore(path.join(root, "workspace-state.json"));
  await store.load();
  const sessionId = (await new WorkspaceService(store).createSession(null)).activeSessionId!;
  const stopped = new Set<string>();
  let finishReview!: () => void;
  const review = new Promise<void>((resolve) => { finishReview = resolve; });
  const specialists = new SpecialistChatService(store, {
    status: async () => ({ ready: true, detail: "Fixture" }),
    async run(input) {
      const name = input.prompt;
      await input.started(name, name + "-turn");
      const cancelled = new Promise<"cancelled">((resolve) => {
        const stop = () => { stopped.add(name); resolve("cancelled"); };
        if (input.signal.aborted) stop();
        else input.signal.addEventListener("abort", stop, { once: true });
      });
      if (name === "Engineer") return cancelled;
      const status = await Promise.race([review.then(() => "completed" as const), cancelled]);
      if (status === "completed") input.onEvent({ kind: "message", text: "Review completed." });
      return status;
    },
  }, { web: "Engineer", reviewer: "Reviewer" }, () => {});
  const chat = () => store.snapshot().sessions[0]!;
  try {
    await specialists.send(sessionId, "web", "Engineer");
    await specialists.send(sessionId, "reviewer", "Reviewer");
    await waitUntil(() => chat().messages.filter((message) => message.delivery?.status === "delivered").length === 2);
    const engineer = chat().specialists!.find((agent) => agent.role === "web")!;
    await specialists.stop(sessionId, engineer.id);
    assert.deepEqual([...stopped], ["Engineer"]);
    assert.equal(chat().specialists?.find((agent) => agent.id === engineer.id)?.status, "stopped");
    assert.ok(chat().messages.some((message) => message.text === "Engineer"));
    finishReview();
    await waitUntil(() => chat().messages.some((message) => message.text === "Review completed."));
  } finally {
    finishReview();
    await specialists.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed specialist turn does not strand the next queued message", async () => {
  const { SpecialistChatService } = await import("../electron/specialist-chat");
  const { waitUntil } = await import("./workflow-fixture");
  const temp = await mkdtemp(path.join(os.tmpdir(), "aw-specialist-queue-failure-"));
  try {
    const store = new StateStore(path.join(temp, "state.json"));
    await store.load();
    const id = (await new WorkspaceService(store).createSession(null)).activeSessionId!;
    let resolveFirst!: () => void;
    const first = new Promise<void>((resolve) => { resolveFirst = resolve; });
    const prompts: string[] = [];
    const selections: unknown[] = [];
    const service = new SpecialistChatService(store, {
      status: async () => ({ ready: true, detail: "Fixture provider" }),
      async run(input) {
        prompts.push(input.prompt);
        selections.push({ model: input.model, effort: input.effort });
        if (input.prompt === "First request") {
          await first;
          return "failed";
        }
        input.onEvent({ kind: "message", text: "Second request handled." });
        return "completed";
      },
    }, { web: "Web specialist" }, () => {});
    await service.send(id, "web", "First request");
    await service.send(id, "web", "Second request", undefined, { model: "chosen-model", effort: "high" });
    resolveFirst();
    await waitUntil(() => store.snapshot().sessions[0]!.messages.some((item) =>
      item.text === "Second request handled."), 2_500);
    const messages = store.snapshot().sessions[0]!.messages;
    assert.deepEqual(prompts, ["First request", "Second request"]);
    assert.deepEqual(selections[1], { model: "chosen-model", effort: "high" });
    assert.equal(messages[0]!.delivery?.status, "failed");
    assert.equal(messages[1]!.delivery?.status, "delivered");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("the Orchestrator can read specialist advice during its turn and catches up on the next turn", async () => {
  const { ConversationService } = await import("../electron/conversations");
  const { SpecialistChatService } = await import("../electron/specialist-chat");
  const { waitUntil } = await import("./workflow-fixture");
  const root = await mkdtemp(path.join(os.tmpdir(), "aw-manager-chat-"));
  const store = new StateStore(path.join(root, "workspace-state.json"));
  await store.load();
  const sessionId = (await new WorkspaceService(store).createSession(null)).activeSessionId!;
  const managerPrompts: string[] = [];
  const provider: import("../electron/codex").ConversationProvider = {
    status: async () => ({ ready: true, detail: "Fixture" }),
    async run(input) {
      if (input.instructions?.includes("Reply concisely as a specialist")) {
        await input.started("reviewer-thread", "reviewer-turn");
        input.onEvent({ kind: "message", text: "Cover keyboard activation." });
      } else {
        managerPrompts.push(input.prompt);
        await input.started("manager-thread", `manager-${managerPrompts.length}`);
        if (managerPrompts.length === 1) {
          const request = input.tools?.find((tool) => tool.name === "message_specialist");
          assert.ok(request);
          await request.invoke({ role: "reviewer", text: "Suggest one verification check." });
          const read = input.tools?.find((tool) => tool.name === "read_shared_chat");
          assert.ok(read);
          await waitUntil(() => chat().messages.some((item) => item.text === "Cover keyboard activation."), 2_500);
          assert.match(await read.invoke({}), /Cover keyboard activation/);
        }
        input.onEvent({ kind: "message", text: "Ready." });
      }
      return "completed";
    },
  };
  const specialists = new SpecialistChatService(store, provider, { reviewer: "Review" }, () => {});
  const manager = new ConversationService(store, provider, () => {}, undefined, specialists);
  const chat = () => store.snapshot().sessions[0]!;
  try {
    await manager.send(sessionId, "Ask a reviewer for advice.");
    await manager.wait(sessionId);
    assert.equal(chat().conversation?.status, "completed", chat().conversation?.detail ?? "The manager turn did not complete.");
    await waitUntil(() => chat().messages.some((message) => message.text === "Cover keyboard activation."), 2_000);
    await manager.send(sessionId, "What needs checking?");
    await manager.wait(sessionId);
    assert.match(managerPrompts[1] ?? "", /Cover keyboard activation\./);
    await manager.send(sessionId, "And after that?");
    await manager.wait(sessionId);
    assert.equal(managerPrompts[2], "And after that?");
  } finally {
    await Promise.all([manager.shutdown(), specialists.shutdown()]);
    await rm(root, { recursive: true, force: true });
  }
});

test("the shared chat records the plan, assignment, review, and verification in order", async () => {
  const { git } = await import("../electron/git");
  const { createWorkflowFixture, finishedSource, fixtureRequest } = await import(
    "./workflow-fixture"
  );
  let reviewPrompt = "";
  let reviewInstructions = "";
  const fixture = await createWorkflowFixture({
    status: async () => ({ ready: true, detail: "Fixture" }),
    async run(input) {
      let output: unknown = { note: "Update the label.", criteria: ["Save displays Saved."] };
      if (input.instructions?.startsWith("# Web")) {
        output = {
          summary: "Updated the Save label.",
          files: [{ path: "button.mjs", content: finishedSource }],
        };
      }
      if (input.instructions?.startsWith("# Code reviewer")) {
        reviewPrompt = input.prompt;
        reviewInstructions = input.instructions;
        output = { summary: "The Save behavior matches the plan.", blocking: [], commitSubject: "fix: show Saved after activation" };
      }
      input.onEvent({ kind: "message", text: JSON.stringify(output) });
      return "completed";
    },
  });
  const { service, sessionId, store } = fixture;
  const chat = () => store.snapshot().sessions[0]!;
  try {
    await service.start(sessionId, fixtureRequest);
    await service.wait(sessionId);
    const workflowEvents = () => chat().messages.flatMap((message) =>
      message.workflow ? [message.workflow.kind] : []);
    assert.deepEqual(workflowEvents(), ["plan"]);
    assert.equal(chat().messages.some((message) => message.text === "Updated the Save label."), false);
    await service.approve(sessionId);
    await service.wait(sessionId);
    const current = chat();
    assert.ok(current.workflow?.review);
    const tree = (await git(fixture.worktree, "rev-parse", `${current.workflow.review.commit}^{tree}`)).trim();
    assert.ok(reviewPrompt.includes(`Revision under review: ${tree}\n`));
    assert.match(reviewInstructions, /## Code review and quality procedure/);
    for (const axis of ["Correctness", "Readability and simplicity", "Architecture", "Security", "Performance"]) {
      assert.ok(reviewInstructions.includes(`**${axis}.**`), `Missing review guidance for ${axis}`);
    }
    const writer = current.workflow?.agents.find((agent) => agent.role === "web");
    assert.ok(writer);
    assert.deepEqual(current.messages.filter((message) => message.agentId === writer.id).map(({ text }) => text),
      ["Updated the Save label."]);
    assert.equal(await readFile(path.join(fixture.worktree, "button.mjs"), "utf8"), finishedSource);
    assert.ok(writer.activity?.some((event) =>
      event.title.includes("button.mjs") && event.output.includes('+export function statusLabel() { return "Saved"; }')));
    await service.recordBrowser(sessionId, true, "Save shows Saved in the browser.");
    await service.waive(sessionId, "local", "Waived for this transcript fixture.");
    assert.deepEqual(workflowEvents(), [
      "plan", "plan_approved", "assignment", "review", "local_approval",
      "check", "check", "completion",
    ]);
    const reopened = (await new StateStore(fixture.filename).load()).sessions[0]!;
    const report = reopened.messages.at(-1);
    assert.equal(report?.workflow?.kind, "completion");
    assert.match(report!.text, /waiver/i);
  } finally {
    await service.shutdown();
    await fixture.cleanup();
  }
});

test("parallel specialists can each ask in chat and receive the selected reply", async () => {
  const { createWorkflowFixture, parallelRequest, waitUntil } = await import(
    "./workflow-fixture"
  );
  const answers = new Map<string, string>();
  const fixture = await createWorkflowFixture({
    status: async () => ({ ready: true, detail: "Fixture" }),
    async run(input) {
      const specialist = input.instructions?.startsWith("# Web")
        ? "Web"
        : input.instructions?.startsWith("# Backend") ? "Backend" : undefined;
      let output: unknown = input.instructions?.startsWith("# Code reviewer")
        ? { summary: "Reviewed both changes.", blocking: [], commitSubject: "feat: connect Save to the mock API" }
        : { note: "Use the agreed contract.", criteria: ["Save uses the API."] };
      if (specialist) {
        answers.set(specialist, await input.ask!(`${specialist} needs a decision`));
        const file = specialist === "Web"
          ? { path: "button.mjs", content: fixtureWeb }
          : { path: "api.mjs", content: fixtureApi };
        output = { summary: "Edited assigned file.", files: [file] };
      }
      input.onEvent({ kind: "message", text: JSON.stringify(output) });
      return "completed";
    },
  }, undefined, true);
  const { service, sessionId, store } = fixture;
  const chat = () => store.snapshot().sessions[0]!;
  try {
    await service.start(sessionId, parallelRequest);
    await service.wait(sessionId);
    await service.approve(sessionId);
    await waitUntil(() =>
      chat().messages.filter((message) => message.question?.status === "waiting").length === 2,
      3_000,
    );
    const [first, second] = chat().messages.filter((message) => message.question?.status === "waiting");
    assert.ok(first && second);
    const firstRole = first.text.split(" ")[0]!;
    const secondRole = second.text.split(" ")[0]!;
    await service.answer(sessionId, second.id, "Answer the later question first.");
    await waitUntil(() => answers.has(secondRole));
    assert.deepEqual([...answers], [[secondRole, "Answer the later question first."]]);
    assert.equal(chat().messages.find((message) => message.id === first.id)?.question?.status, "waiting");
    assert.equal(chat().messages.find((message) => message.id === second.id)?.question?.status, "answered");
    assert.equal(chat().messages.at(-1)?.replyTo, second.id);
    await assert.rejects(() => service.answer(sessionId, second.id, "Duplicate"), /question/i);

    await service.answer(sessionId, first.id, "Answer the earlier question second.");
    await service.wait(sessionId);
    assert.equal(answers.get(firstRole), "Answer the earlier question second.");
    assert.equal(chat().workflow?.stage, "verification", chat().workflow?.detail ?? "");
  } finally {
    await service.shutdown();
    await fixture.cleanup();
  }
});

test("stopping one workflow agent closes its question while another can finish", async () => {
  const { createWorkflowFixture, parallelRequest, waitUntil } = await import("./workflow-fixture");
  const fixture = await createWorkflowFixture({
    status: async () => ({ ready: true, detail: "Fixture" }),
    async run(input) {
      const web = input.instructions?.startsWith("# Web");
      const backend = input.instructions?.startsWith("# Backend");
      let output: unknown = { note: "Use the shared contract.", criteria: ["Save uses the API."] };
      if (web || backend) {
        const answer = await input.ask!(web ? "Web question" : "Backend question");
        if (backend) assert.equal(answer, "Continue with the approved contract.");
        output = {
          summary: "Edited the assigned file.",
          files: [web ? { path: "button.mjs", content: fixtureWeb } : { path: "api.mjs", content: fixtureApi }],
        };
      }
      input.onEvent({ kind: "message", text: JSON.stringify(output) });
      return "completed";
    },
  }, undefined, true);
  const { service, sessionId, store } = fixture;
  const chat = () => store.snapshot().sessions[0]!;
  try {
    await service.start(sessionId, parallelRequest);
    await service.wait(sessionId);
    await service.approve(sessionId);
    await waitUntil(() => chat().messages.filter((message) => message.question?.status === "waiting").length === 2);
    const web = chat().workflow!.agents.find((agent) => agent.role === "web")!;
    const other = chat().messages.find((message) => message.text === "Backend question")!;
    await service.stopAgent(sessionId, web.id);
    await waitUntil(() => chat().messages.find((message) => message.text === "Web question")?.question?.status === "closed");
    assert.equal(chat().messages.find((message) => message.id === other.id)?.question?.status, "waiting");
    await service.answer(sessionId, other.id, "Continue with the approved contract.");
    await service.wait(sessionId);
    assert.equal(chat().workflow!.agents.find((agent) => agent.id === web.id)?.status, "stopped");
    assert.equal(chat().tasks.find((task) => task.owner === "backend")?.integration?.state, "applied");
    assert.equal(chat().workflow!.stage, "blocked");
  } finally {
    await service.shutdown();
    await fixture.cleanup();
  }
});

test("contract revision stops concurrent writers and requires new plan approval in the same worktree", async () => {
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
        store.snapshot().sessions[0]?.tasks.filter((task) => task.status === "running")
          .length === 2,
      5_000,
    );
    const answered = new Set<string>();
    const nextQuestion = () => store.snapshot().sessions[0]?.messages.find((message) =>
      message.question?.status === "waiting" && message.agentId);
    for (let index = 0; index < 2; index++) {
      await waitUntil(() => Boolean(nextQuestion()), 5_000);
      const question = nextQuestion()!;
      const role = question.text.split(" ")[0]!;
      answered.add(role);
      await service.answer(sessionId, question.id, `Answer for ${role}`);
    }
    assert.deepEqual([...answered].sort(), ["Backend", "Web"]);
    const running = store.snapshot().sessions[0]!;

    const recovery = path.join(fixture.root, "recovery.json");
    await writeFile(recovery, await readFile(fixture.filename));
    const restored = await new StateStore(recovery).load();
    assert.equal(restored.sessions[0]?.workflow?.stage, "blocked");
    assert.deepEqual(restored.sessions[0]?.checkout, running.checkout);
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
    assert.deepEqual(revised.sessions[0]?.checkout, running.checkout);
  } finally {
    await fixture.service.shutdown();
    await fixture.cleanup();
  }
});

test("parallel assignments reject overlapping ownership before execution", async () => {
  const { validateParallelPlan } = await import("../electron/parallel-work");
  const { parallelRequest } = await import("./workflow-fixture");
  const invalid = structuredClone(parallelRequest.parallel);
  invalid.assignments[1]!.files = ["button.mjs"];
  assert.throws(() => validateParallelPlan(invalid, parallelRequest.files), /ownership overlaps/);
});
