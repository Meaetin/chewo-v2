import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import type { WorkspaceState } from "../src/shared/contracts";
import { buttonSource, createWorkflowFixture, finishedSource, fixtureRequest, waitUntil } from "./workflow-fixture";

test("requesting changes presents a new plan revision before any edit is allowed", { timeout: 15_000 }, async () => {
  let wantedChange = false;
  const { service, sessionId, store, worktree, cleanup } = await createWorkflowFixture({
    status: async () => ({ ready: true, detail: "Fixture" }),
    async run(input) {
      const revised = input.prompt.includes("Verify keyboard activation as well.");
      wantedChange ||= revised;
      input.onEvent({ kind: "message", text: JSON.stringify({
        note: revised ? "Update Save feedback and cover keyboard activation." : "Update Save feedback.",
        criteria: revised ? ["Save and Enter both show Saved."] : ["Save shows Saved."],
      }) });
      return "completed";
    },
  });
  const chat = () => store.snapshot().sessions.find((item) => item.id === sessionId)!;
  try {
    await service.start(sessionId, fixtureRequest);
    await service.wait(sessionId);
    const previous = JSON.stringify(chat().workflow!.revisions[0]);
    await service.requestPlanChanges(sessionId, previous, "Verify keyboard activation as well.");
    await service.wait(sessionId);
    assert.equal(wantedChange, true);
    assert.equal(chat().workflow?.stage, "plan_review");
    assert.equal(chat().workflow?.revisions.length, 2);
    assert.match(chat().workflow!.revisions[1]!.note, /keyboard/);
    assert.equal(chat().messages.filter((message) => message.workflow?.kind === "plan").length, 2);
    assert.equal(await readFile(path.join(worktree, "button.mjs"), "utf8"), buttonSource);
    await assert.rejects(service.approve(sessionId, previous), /plan changed/i);
  } finally {
    await service.shutdown();
    await cleanup();
  }
});

test("a message in workflow activity steers only the selected live agent turn", { timeout: 15_000 }, async () => {
  let finishWriter!: () => void;
  const writerDone = new Promise<void>((resolve) => { finishWriter = resolve; });
  const received: string[] = [];
  const { service, sessionId, store, cleanup } = await createWorkflowFixture({
    status: async () => ({ ready: true, detail: "Fixture" }),
    async run(input) {
      const writer = input.instructions?.startsWith("# Web");
      if (writer) {
        await input.started("writer-thread", "writer-turn");
        input.steer?.(async (text) => { received.push(text); });
        await writerDone;
      }
      const output = writer ? {
        summary: "Updated the Save status.",
        files: [{ path: "button.mjs", content: finishedSource }],
      } : input.instructions?.startsWith("# Reviewer") ? {
        summary: "The edit satisfies the criteria.",
        blocking: [],
      } : {
        note: "Update the Save status.",
        criteria: ["Save shows Saved."],
      };
      input.onEvent({ kind: "message", text: JSON.stringify(output) });
      return "completed";
    },
  });
  const chat = () => store.snapshot().sessions.find((item) => item.id === sessionId)!;
  try {
    await service.start(sessionId, fixtureRequest);
    await service.wait(sessionId);
    await service.approve(sessionId);
    await waitUntil(() => chat().workflow!.agents.some((item) => item.turnId === "writer-turn"), 2_500);
    const writer = chat().workflow!.agents.find((item) => item.role === "web")!;
    const planner = chat().workflow!.agents.find((item) => item.role === "orchestrator")!;
    await assert.rejects(service.messageAgent(sessionId, planner.id, "Wrong turn"), /live turn/i);
    await service.messageAgent(sessionId, writer.id, "Check keyboard activation.");
    assert.deepEqual(received, ["Check keyboard activation."]);
    assert.equal(chat().messages.find((item) => item.text === received[0])?.recipientId, writer.id);
    finishWriter();
    await service.wait(sessionId);
    await assert.rejects(service.messageAgent(sessionId, writer.id, "Too late"), /live turn/i);
  } finally {
    finishWriter();
    await service.shutdown();
    await cleanup();
  }
});

test("stopping a writer before its result is saved prevents the proposed edit", { timeout: 15_000 }, async (context) => {
  let beginPersistence!: () => void;
  let resumePersistence!: () => void;
  const persisting = new Promise<void>((resolve) => { beginPersistence = resolve; });
  const releasePersistence = new Promise<void>((resolve) => { resumePersistence = resolve; });
  let holdNextUpdate = false;
  const { service, sessionId, store, worktree, cleanup } = await createWorkflowFixture({
    status: async () => ({ ready: true, detail: "Fixture" }),
    async run(input) {
      const writer = input.instructions?.startsWith("# Web");
      const output = writer ? {
        summary: "Updated the Save status.",
        files: [{ path: "button.mjs", content: finishedSource }],
      } : input.instructions?.startsWith("# Reviewer") ? {
        summary: "The proposed edit satisfies the criteria.",
        blocking: [],
      } : {
        note: "Update the Save status.",
        criteria: ["Save shows Saved."],
      };
      input.onEvent({ kind: "message", text: JSON.stringify(output) });
      holdNextUpdate ||= Boolean(writer);
      return "completed";
    },
  });
  const save = store.update.bind(store);
  context.mock.method(store, "update", async <T>(change: (state: WorkspaceState) => T) => {
    if (holdNextUpdate) {
      holdNextUpdate = false;
      beginPersistence();
      await releasePersistence;
    }
    return save(change);
  });
  const session = () => store.snapshot().sessions.find((item) => item.id === sessionId)!;
  try {
    await service.start(sessionId, fixtureRequest);
    await service.wait(sessionId);
    await service.approve(sessionId);
    await persisting;
    const writer = session().workflow!.agents.find((item) => item.role === "web")!;
    assert.equal(writer.status, "running");
    await service.stopAgent(sessionId, writer.id);
    resumePersistence();
    await service.wait(sessionId);

    assert.equal(await readFile(path.join(worktree, "button.mjs"), "utf8"), buttonSource);
    const task = session().tasks.find((item) => item.id === writer.taskId)!;
    assert.equal(await readFile(path.join(task.checkout!.path, "button.mjs"), "utf8"), buttonSource);
    assert.equal(session().workflow!.agents.find((item) => item.id === writer.id)?.status, "stopped");
    assert.equal(session().workflow!.stage, "blocked");
    assert.match(session().workflow!.detail ?? "", /agent was stopped/);
  } finally {
    resumePersistence();
    await service.shutdown();
    await cleanup();
  }
});
