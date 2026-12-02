import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ConversationProvider } from "../electron/codex";
import { git } from "../electron/git";
import type { PublishWorkflow } from "../electron/publish-workflow";
import { StateStore } from "../electron/storage";
import { WorktreeService } from "../electron/worktrees";
import { WorkspaceService } from "../electron/workspace";
import { WorkflowService } from "../electron/workflows";

export const buttonSource =
  'export function statusLabel() { return "Ready"; }\n';
export const finishedSource =
  'export function statusLabel() { return "Saved"; }\n';
export const fixtureRequest = {
  intent:
    "Update button.mjs so that clicking Save in index.html displays Saved. Preserve the existing native button and status region. Edit only the returned text in statusLabel. During Product & UX planning, call ask_workstation to ask whether to keep keyboard activation, then use the answer. The requested behavior is a simple local mock.",
  files: ["button.mjs"],
  previewFile: "index.html",
  checkFile: "button.test.mjs",
};

export const parallelRequest = {
  ...fixtureRequest,
  intent:
    "Connect the existing Save button to the mock API. Web owns button.mjs and Backend owns api.mjs. The native button caption stays Save at all times. The separate status region initially reads Ready from index.html and changes to Saved after activating Save. Preserve the existing HTML and native keyboard activation. During Product & UX planning, call ask_workstation to confirm keyboard support.",
  files: ["button.mjs", "api.mjs"],
  parallel: {
    contract:
      "Local, in-process mock for POST /save. No authentication or body. api.mjs exports save(method, path), synchronously returning {status: 200, label: 'Saved'} for POST /save, and {status: 404, label: 'Unavailable'} otherwise. The existing HTML invokes button.mjs's statusLabel() only inside its native click handler. Implement statusLabel() as a synchronous function that directly returns save('POST', '/save').label on every call. It has no initial-state responsibility or DOM access. The HTML renders the initial status Ready and retains the button caption Save. Never hardcode the success label in button.mjs.",
    assignments: [
      {
        key: "web",
        title: "Connect the Save button",
        role: "web" as const,
        files: ["button.mjs"],
        dependencies: [],
        resources: ["web-fixture"],
      },
      {
        key: "backend",
        title: "Implement the mock Save endpoint",
        role: "backend" as const,
        files: ["api.mjs"],
        dependencies: [],
        resources: ["api-fixture"],
      },
    ],
  },
};

export async function createWorkflowFixture(
  provider: ConversationProvider,
  root?: string,
  parallel = false,
  publish?: PublishWorkflow,
) {
  root ??= await mkdtemp(path.join(os.tmpdir(), "aw-workflow-"));
  const original = path.join(root, "project");
  const profile = path.join(root, "profile");
  await mkdir(original, { recursive: true });
  await mkdir(profile, { recursive: true });
  await git(original, "init", "-q");
  await writeFile(path.join(original, "button.mjs"), buttonSource);
  await writeFile(
    path.join(original, "button.test.mjs"),
    [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { statusLabel } from "./button.mjs";',
      'test("save shows the expected label", () => assert.equal(statusLabel(), "Saved"));',
      "",
    ].join("\n"),
  );
  await writeFile(
    path.join(original, "index.html"),
    [
      '<!doctype html><html lang="en"><meta charset="utf-8"><title>Save button fixture</title>',
      '<h1>Save button fixture</h1><button id="save" type="button">Save</button>',
      '<p id="status" role="status">Ready</p>',
      '<script type="module">import { statusLabel } from "./button.mjs";',
      'document.querySelector("#save").addEventListener("click", () => {',
      '  document.querySelector("#status").textContent = statusLabel();',
      "});</script></html>",
    ].join("\n"),
  );
  if (parallel) {
    await writeFile(
      path.join(original, "api.mjs"),
      'export function save() { return {status: 501, label: "Unavailable"}; }\n',
    );
    await writeFile(
      path.join(original, "button.test.mjs"),
      [
        'import { test } from "node:test";',
        'import assert from "node:assert/strict";',
        'import { statusLabel } from "./button.mjs";',
        'import { save } from "./api.mjs";',
        'test("Save uses the agreed contract", () => {',
        '  assert.deepEqual(save("POST", "/save"), { status: 200, label: "Saved" });',
        '  assert.deepEqual(save("GET", "/save"), { status: 404, label: "Unavailable" });',
        '  assert.equal(statusLabel(), "Saved");',
        "});",
      ].join("\n") + "\n",
    );
  }
  await git(original, "add", ".");
  await git(
    original,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-m",
    "Fixture baseline",
  );
  const filename = path.join(profile, "workspace-state.json");
  const store = new StateStore(filename);
  await store.load();
  const workspace = new WorkspaceService(store);
  const projectId = (await workspace.addProjectFromPath(original))
    .activeProjectId!;
  const sessionId = (await workspace.createSession(projectId)).activeSessionId!;
  await workspace.addUserMessage(sessionId, "Save button fixture workflow");
  const worktrees = new WorktreeService(store, path.join(profile, "worktrees"));
  const request = await worktrees.preview(sessionId);
  const snapshot = await worktrees.start(sessionId, request.id, "commit", []);
  const worktree = snapshot.sessions[0]?.checkout?.path;
  assert.ok(worktree);
  const roleNames = [
    "orchestrator",
    "product-ux",
    "web",
    "reviewer",
    "backend",
  ] as const;
  const roles = Object.fromEntries(
    await Promise.all(roleNames.map(async (role) => [
      role,
      await readFile(path.resolve("..", "agents", role, "AGENTS.md"), "utf8"),
    ])),
  ) as Record<typeof roleNames[number], string>;
  const service = new WorkflowService(
    store,
    worktrees,
    provider,
    roles,
    () => {},
    publish,
  );
  return {
    root,
    original,
    profile,
    filename,
    sessionId,
    store,
    worktrees,
    roles,
    service,
    worktree,
    cleanup: () => rm(root!, { recursive: true, force: true }),
  };
}

export async function waitUntil(predicate: () => boolean, timeout = 90_000) {
  const start = Date.now();
  while (!predicate() && Date.now() - start < timeout) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(predicate(), "Expected workflow state did not arrive.");
}
