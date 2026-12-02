import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ConversationProvider } from "../electron/codex";
import { SpecialistChatService } from "../electron/specialist-chat";
import { StateStore } from "../electron/storage";
import { WorkspaceService } from "../electron/workspace";
import { waitUntil } from "./workflow-fixture";

async function createQuestionFixture(run: ConversationProvider["run"]) {
  const root = await mkdtemp(path.join(os.tmpdir(), "aw-specialist-questions-"));
  const filename = path.join(root, "workspace-state.json");
  const store = new StateStore(filename);
  await store.load();
  const workspace = new WorkspaceService(store);
  const sessionId = (await workspace.createSession(null)).activeSessionId!;
  const service = new SpecialistChatService(store, {
    status: async () => ({ ready: true, detail: "Fixture" }),
    run,
  }, { web: "Software Engineer", reviewer: "Code Reviewer" }, () => {});
  return {
    service, store, workspace, sessionId, filename,
    chat: () => store.snapshot().sessions.find((item) => item.id === sessionId)!,
    async cleanup() {
      await service.shutdown();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("the selected specialist question receives the reply while another waits", async () => {
  const received: string[] = [];
  const fixture = await createQuestionFixture(async (input) => {
    await input.started(`${input.prompt}-thread`, `${input.prompt}-turn`);
    const answer = await input.ask!(`Clarify ${input.prompt}?`);
    received.push(`${input.prompt}: ${answer}`);
    input.onEvent({ kind: "message", text: `Thanks for clarifying ${input.prompt}.` });
    return "completed";
  });
  const { service, workspace, sessionId, chat } = fixture;
  try {
    await service.send(sessionId, "web", "Enter behavior");
    await service.send(sessionId, "reviewer", "Pass criteria");
    await waitUntil(() => chat().messages.filter((item) => item.question?.status === "waiting").length === 2, 5000);
    const question = (speaker: string) => chat().messages.find((item) => item.question?.speaker === speaker)!;
    const web = question("web");
    const review = question("reviewer");
    assert.notEqual(web.id, review.id);
    assert.ok(chat().specialists?.every((agent) => agent.status === "waiting"));

    const otherChatId = (await workspace.createSession(null)).activeSessionId!;
    await assert.rejects(service.answer(otherChatId, review.id, "Wrong chat."));
    await assert.rejects(service.answer(sessionId, review.id, "Inactive chat."));
    await workspace.selectSession(sessionId);

    await service.answer(sessionId, review.id, "Confirm keyboard usage.");
    await assert.rejects(service.answer(sessionId, review.id, "Duplicate answer."));
    await waitUntil(() => received.length === 1, 5000);
    assert.deepEqual(received, ["Pass criteria: Confirm keyboard usage."]);
    assert.equal(question("web").question?.status, "waiting");
    assert.deepEqual(chat().messages.filter((item) => item.role === "user" && item.replyTo)
      .map(({ replyTo, recipientId }) => [replyTo, recipientId]), [[review.id, review.agentId]]);

    await service.answer(sessionId, web.id, "Keep native keyboard activation.");
    await waitUntil(() => chat().specialists?.every((agent) => agent.status === "idle") === true, 5000);
    assert.deepEqual(received, ["Pass criteria: Confirm keyboard usage.", "Enter behavior: Keep native keyboard activation."]);
    assert.equal(question("web").question?.status, "answered");
  } finally {
    await fixture.cleanup();
  }
});

test("stopped and interrupted specialists close their waiting questions", { timeout: 15_000 }, async () => {
  const fixture = await createQuestionFixture(async (input) => {
    await input.started(`${input.prompt}-thread`, `${input.prompt}-turn`);
    await input.ask!(`Clarify ${input.prompt}?`);
    return "completed";
  });
  const { service, sessionId, chat, filename } = fixture;
  try {
    await service.send(sessionId, "web", "UI behavior");
    await service.send(sessionId, "reviewer", "Review requirement");
    await waitUntil(() => chat().messages.filter((item) => item.question?.status === "waiting").length === 2, 5000);
    const web = chat().messages.find((item) => item.question?.speaker === "web")!;
    const review = chat().messages.find((item) => item.question?.speaker === "reviewer")!;

    await service.stop(sessionId, web.agentId!);
    assert.equal(chat().messages.find((item) => item.id === web.id)?.question?.status, "closed");
    assert.equal(chat().messages.find((item) => item.id === review.id)?.question?.status, "waiting");
    await assert.rejects(service.answer(sessionId, web.id, "Late answer."), /question has closed/);

    const recovered = (await new StateStore(filename).load()).sessions.find((item) => item.id === sessionId)!;
    assert.equal(recovered.messages.find((item) => item.id === review.id)?.question?.status, "closed");
    assert.equal(recovered.specialists?.find((item) => item.id === review.agentId)?.status, "failed");
    assert.equal(recovered.messages.find((item) => item.id === review.replyTo)?.delivery?.status, "failed");
  } finally {
    await fixture.cleanup();
  }
});

test("an existing specialist can ask after reconnecting with its recent chat", async () => {
  const runs: { threadId?: string; prompt: string }[] = [];
  const fixture = await createQuestionFixture(async (input) => {
    runs.push({ threadId: input.threadId, prompt: input.prompt });
    await input.started("updated-thread", `turn-${runs.length}`);
    if (runs.length === 1) {
      await input.ask!("Should we include keyboard activation?");
    }
    return "completed";
  });
  const { service, store, sessionId, chat } = fixture;
  try {
    await store.update((state) => {
      const saved = state.sessions.find((item) => item.id === sessionId)!;
      saved.specialists = [{ id: "web-id", role: "web", status: "idle", threadId: "first-thread" }];
      saved.messages.push({
        id: "earlier-reply", agentId: "web-id", role: "assistant", text: "Earlier software advice.",
        createdAt: new Date().toISOString(),
      });
    });
    await service.send(sessionId, "web", "Check scope.");
    await waitUntil(() => chat().messages.some((item) => item.question?.status === "waiting"), 5000);
    assert.equal(runs[0]?.threadId, undefined);
    assert.match(runs[0]!.prompt, /Earlier software advice/);
    await service.answer(sessionId, chat().messages.find((item) => item.question)!.id, "Yes.");
    await service.send(sessionId, "web", "Check scope again.");
    await waitUntil(() => runs.length === 2, 5000);
    assert.deepEqual(runs[1], { threadId: "updated-thread", prompt: "Check scope again." });
  } finally {
    await fixture.cleanup();
  }
});
