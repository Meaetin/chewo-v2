import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CodexProvider } from "../electron/codex";
import { ConversationService } from "../electron/conversations";
import { git } from "../electron/git";
import { StateStore } from "../electron/storage";
import { WorkspaceService } from "../electron/workspace";

async function main() {
  const root = await mkdtemp(path.join(os.tmpdir(), "aw-codex-test-"));
  let service: ConversationService | undefined;
  try {
    const repo = path.join(root, "project");
    const providerRoot = path.join(root, "provider");
    await mkdir(repo);
    await mkdir(providerRoot);
    await git(repo, "init", "-q");
    const filename = path.join(root, "state.json");
    const store = new StateStore(filename);
    await store.load();
    const workspace = new WorkspaceService(store);
    const projectId = (await workspace.addProjectFromPath(repo))
      .activeProjectId!;
    const sessionId = (await workspace.createSession(
      process.argv.includes("--projectless") ? null : projectId,
    ))
      .activeSessionId!;
    const provider = new CodexProvider(providerRoot);
    const connection = await provider.status();
    assert.ok(connection.ready, connection.detail);
    let streamed = false;
    service = new ConversationService(store, provider, (event) => {
      if (event.streaming?.length) streamed = true;
    });
    const turn = service;
    await turn.send(
      sessionId,
      'Use the ask_workstation tool to ask "Blue or green?" before replying. Wait for its answer. Then reply exactly with the uppercase answer.',
    );
    await until(
      () => !!store.snapshot().sessions[0]?.conversation?.question,
      "Codex question",
    );
    const question = store.snapshot().sessions[0]!.conversation!.question!;
    await turn.answer(sessionId, question.id, "blue");
    await turn.wait(sessionId);
    const first = store.snapshot().sessions[0]!;
    assert.equal(
      first.conversation?.status,
      "completed",
      first.conversation?.detail ?? "Codex did not complete the turn",
    );
    assert.ok(
      first.messages.some((message) =>
        message.role === "assistant" && message.text.trim() === "BLUE"
      ),
    );
    assert.ok(streamed);
    assert.equal(first.messages.find((message) => message.id === question.id)?.question?.status, "answered");

    await turn.send(sessionId, "Write 500 numbered facts about arithmetic.");
    await until(
      () => !!store.snapshot().sessions[0]?.conversation?.turnId,
      "Codex turn",
    );
    await turn.cancel(sessionId);
    await turn.wait(sessionId);
    assert.equal(
      store.snapshot().sessions[0]?.conversation?.status,
      "cancelled",
    );
    await turn.shutdown();

    const restored = new StateStore(filename);
    await restored.load();
    service = new ConversationService(restored, provider, () => {});
    await service.send(
      sessionId,
      "What upper-case color did I answer in this conversation? Reply with only that word.",
    );
    await service.wait(sessionId);
    const final = restored.snapshot().sessions[0]!;
    assert.equal(
      final.conversation?.status,
      "completed",
      final.conversation?.detail ?? "Codex did not complete the resumed turn",
    );
    assert.equal(final.conversation.threadId, first.conversation?.threadId);
    assert.equal(final.messages.at(-1)?.text.trim(), "BLUE");
    assert.equal(await git(repo, "status", "--porcelain"), "");
    console.log(
      "Codex live streaming, question and answer, cancellation, and resume passed.",
    );
  } finally {
    await service?.shutdown();
    await rm(root, { recursive: true, force: true });
  }
}

async function until(condition: () => boolean, description: string) {
  const deadline = Date.now() + 60_000;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(condition(), `Timed out waiting for ${description}`);
}

await main();
