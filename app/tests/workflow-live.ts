import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CodexProvider } from "../electron/codex";
import { ConversationService } from "../electron/conversations";
import { git } from "../electron/git";
import { StateStore } from "../electron/storage";
import { WorkspaceService } from "../electron/workspace";
import {
  buttonSource,
  createWorkflowFixture,
  fixtureRequest,
  parallelRequest,
  waitUntil,
} from "./workflow-fixture";

const parallel = process.argv.includes("--parallel");
const fromChat = process.argv.includes("--from-chat");
const root = await mkdtemp(path.join(os.tmpdir(), "aw-workflow-live-"));
const providerRoot = path.join(root, "provider");
await mkdir(providerRoot);
const provider = new CodexProvider(providerRoot);
const fixture = await createWorkflowFixture(provider, root, parallel);
console.log("Fixture profile", fixture.profile);
const { service, store } = fixture;
const conversations = new ConversationService(store, provider, () => {}, service);
const sessionId = fromChat
  ? (await new WorkspaceService(store).createSession(store.snapshot().activeProjectId)).activeSessionId!
  : fixture.sessionId;
const chat = () => store.snapshot().sessions.find((item) => item.id === sessionId)!;
async function runUntil(done: () => boolean, expectUxQuestion = false) {
  const deadline = Date.now() + 180_000;
  let asked = 0;
  while (!done() && Date.now() < deadline) {
    const work = chat().workflow;
    if (work?.stage === "blocked") break;
    const question = chat().messages.find((message) =>
      message.question?.status === "waiting" && message.agentId);
    if (question) {
      if (asked === 0 && expectUxQuestion) {
        assert.equal(
          question.question?.speaker,
          "product-ux",
        );
      }
      asked++;
      assert.ok(asked < 6, "Too many follow-up questions.");
      await service.answer(
        sessionId,
        question.id,
        "Yes. Keep the native Save button and keyboard activation. Use the label Saved.",
      );
    } else {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  assert.ok(
    Date.now() < deadline,
    "Live workflow did not reach the next gate in time.",
  );
  await service.wait(sessionId);
  return asked;
}

try {
  if (fromChat) {
    const branches = await git(fixture.original, "worktree", "list", "--porcelain");
    await conversations.send(sessionId, [
      parallel
        ? `${parallelRequest.intent} Use this exact parallel contract and assignment configuration: ${JSON.stringify(parallelRequest.parallel)}`
        : "Please change button.mjs so that activating the native Save button shows Saved in the existing status region.",
      "Inspect index.html and button.mjs with the project tools. Do not edit the HTML.",
      "Before proposing the change in the app, use ask_workstation to ask whether I want to retain keyboard access.",
      "Include index.html as the preview and button.test.mjs as the local check.",
    ].join(" "));
    await waitUntil(() => Boolean(chat().conversation?.question), 60_000);
    assert.ok(chat().conversation?.question, "The orchestrator did not ask a question.");
    await conversations.answer(sessionId, chat().conversation!.question!.id,
      "Yes. Preserve the native Save button and keyboard activation. Use the label Saved.");
    await conversations.wait(sessionId);
    assert.equal(chat().conversation?.status, "completed", chat().conversation?.detail ?? "");
    assert.ok(chat().messages.some((message) => message.question?.status === "answered"));
    assert.equal(chat().checkout, undefined);
    assert.equal(await git(fixture.original, "worktree", "list", "--porcelain"), branches);
    assert.equal(chat().workflow?.stage, "plan_review", "The orchestrator did not submit a plan.");
    assert.deepEqual(chat().workflow?.request.files.slice().sort(), parallel ? ["api.mjs", "button.mjs"] : ["button.mjs"]);
    assert.equal(chat().workflow?.request.checkFile, "button.test.mjs");
    assert.equal(chat().workflow?.request.previewFile, "index.html");
    console.log("Chat routed the question and proposed scoped changes without creating a worktree.");
  } else {
    await service.start(sessionId, parallel ? parallelRequest : fixtureRequest);
    const asked = await runUntil(() => chat().workflow?.stage === "plan_review", true);
    assert.ok(asked > 0, "Product & UX did not route a question.");
  }
  let work = chat().workflow!;
  assert.equal(work.stage, "plan_review", work.detail ?? "Plan was not ready");
  assert.ok(work.revisions[0]?.criteria.length);
  await service.approve(sessionId, JSON.stringify(work.revisions.at(-1)));
  if (parallel) {
    await waitUntil(() => {
      const agents = chat().workflow?.agents ?? [];
      return agents.filter((agent) =>
        ["web", "backend"].includes(agent.role) &&
        (agent.status === "running" || agent.status === "waiting")
      ).length === 2;
    }, 15_000);
  }
  await runUntil(() =>
    Boolean(chat().workflow?.checkApprovalId)
  );
  work = chat().workflow!;
  assert.equal(
    work.stage,
    "verification",
    JSON.stringify({ detail: work.detail, review: work.review }),
  );
  assert.deepEqual(
    work.changedFiles.map((file) => file.path).sort(),
    parallel ? ["api.mjs", "button.mjs"] : ["button.mjs"],
  );
  if (parallel) {
    const tasks = chat().tasks;
    assert.equal(tasks.length, 2);
    assert.notEqual(tasks[0]?.checkout?.branch, tasks[1]?.checkout?.branch);
    assert.equal(
      tasks[0]?.checkout?.baseCommit,
      work.revisions.at(-1)?.contractCommit,
    );
    assert.equal(
      tasks[1]?.checkout?.baseCommit,
      work.revisions.at(-1)?.contractCommit,
    );
    assert.ok(tasks.every((task) => task.integration?.state === "integrated"));
    assert.notEqual(
      tasks[0]?.integration?.integratedCommit,
      tasks[1]?.integration?.integratedCommit,
    );
  }
  assert.ok(
    work.agents.some((agent) => agent.role === "reviewer" && agent.threadId),
  );
  assert.notEqual(
    work.agents.find((agent) => agent.role === "reviewer")?.threadId,
    work.agents.find((agent) => agent.role === "web")?.threadId,
  );
  assert.ok(work.checkApprovalId);
  const pendingCheck = process.argv.includes("--pending-check");
  if (!pendingCheck) {
    await service.decideCheck(sessionId, work.checkApprovalId, true);
    await service.wait(sessionId);
    work = chat().workflow!;
    assert.equal(
      work.checks.at(-1)?.status,
      "passed",
      work.checks.at(-1)?.evidence ?? "Local check did not finish",
    );
  }
  assert.equal(work.stage, "verification");
  assert.equal(
    await readFile(path.join(fixture.original, "button.mjs"), "utf8"),
    buttonSource,
  );
  assert.equal(await git(fixture.original, "status", "--porcelain"), "");
  const reopened = await new StateStore(fixture.filename).load();
  const restoredChat = reopened.sessions.find((item) => item.id === sessionId);
  assert.equal(restoredChat?.tasks[0]?.status, "waiting");
  assert.equal(restoredChat?.workflow?.stage, "verification");
  assert.ok(
    restoredChat?.audit.some((item) =>
      item.action === (fromChat ? "provider_question_answered" : "agent_question_answered")
    ),
  );
  console.log(
    `Live ${
      parallel ? "parallel" : "single-writer"
    } workflow passed planning, question routing, integration, and independent review. Ready for ${pendingCheck ? "desktop check approval" : "native browser verification"}.`,
  );
} finally {
  await conversations.shutdown();
  await service.shutdown();
}
