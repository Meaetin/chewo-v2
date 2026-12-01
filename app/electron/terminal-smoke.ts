import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { StateStore } from "./storage";
import { TerminalManager } from "./terminals";

export async function runTerminalSmoke(): Promise<void> {
  const temp = await mkdtemp(path.join(os.tmpdir(), "aw-terminal-test-"));
  try {
    const filename = path.join(temp, "state.json");
    const store = new StateStore(filename);
    await store.load();
    const projectId = randomUUID();
    await store.update((draft) => {
      draft.projects.push({
        id: projectId,
        name: "pty-fixture",
        path: temp,
        createdAt: new Date().toISOString(),
      });
      draft.activeProjectId = projectId;
    });
    let output = "";
    const manager = new TerminalManager(
      store,
      ({ data }) => {
        output += data;
      },
      () => undefined,
      () => undefined,
    );
    const first = await manager.create(projectId, null, "sidebar");
    const second = await manager.create(projectId, null, "sidebar");
    const waitFor = async (token: string) => {
      const start = Date.now();
      while (!output.includes(token) && Date.now() - start < 10_000) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(output.includes(token), `PTY output missing ${token}`);
    };
    manager.write(first.id, "printf 'AW_PTY_FIRST\\n'\r");
    manager.write(second.id, "printf 'AW_PTY_SECOND\\n'\r");
    await waitFor("AW_PTY_FIRST");
    await waitFor("AW_PTY_SECOND");
    await manager.move(first.id, "main");
    manager.write(first.id, "printf 'AW_PTY_MOVED\\n'\r");
    await waitFor("AW_PTY_MOVED");
    assert.equal(
      manager.list(projectId, null).find((item) => item.id === first.id)
        ?.placement,
      "main",
    );
    await manager.shutdown();
    const reopened = new StateStore(filename);
    const state = await reopened.load();
    const restoredFirst = state.terminals.find((item) => item.id === first.id)!;
    const restoredSecond = state.terminals.find((item) =>
      item.id === second.id
    )!;
    assert.ok(restoredFirst.history.includes("AW_PTY_MOVED"));
    assert.ok(restoredSecond.history.includes("AW_PTY_SECOND"));
    assert.equal(restoredFirst.endReason, "app_closed");
    assert.equal(restoredSecond.endReason, "app_closed");
    assert.ok(restoredFirst.endedAt);
    assert.ok(restoredSecond.endedAt);
    process.stdout.write(
      "Two PTYs, moved placement, and ended history passed.\n",
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
