import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { BrowserWindow } from "electron";
import type { TerminalExitEvent, TerminalRecord, WorkspaceState } from "../src/shared/contracts";
import { StateStore } from "./storage";
import { TerminalManager } from "./terminals";

async function waitFor(label: string, condition: () => unknown | Promise<unknown>): Promise<void> {
  const deadline = Date.now() + 10_000;
  do {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${label}.`);
}

function foregroundJobCommand(marker: string): string {
  // Split the marker so the echoed shell input cannot count as job output.
  return `/bin/sh -c 'trap "" HUP; printf "%s%s:%s\\n" ${marker.slice(0, 7)} ${marker.slice(7)} "$$"; exec /bin/sleep 30'\r`;
}

function foregroundJobPid(history: string, marker: string): number | undefined {
  const pid = Number(history.match(new RegExp(`${marker}:(\\d+)`))?.[1]);
  return Number.isSafeInteger(pid) && pid > 1 ? pid : undefined;
}

function foregroundJobIsRunning(pid: number): boolean {
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" });
  if (result.error) throw result.error;
  const state = result.stdout.trim();
  if (result.status === 1 && !state && !result.stderr.trim()) return false;
  assert.equal(result.status, 0, result.stderr);
  assert.ok(state, "Process status was missing.");
  return !state.startsWith("Z");
}

async function verifyExitDuringFailedInspection(store: StateStore, filename: string, projectId: string): Promise<void> {
  const release = path.join(path.dirname(filename), "release-inspection-race");
  const marker = "AW_PTY_INSPECTION_RACE";
  const exits: TerminalExitEvent[] = [];
  let output = "";
  let terminalId: string;
  const manager = new TerminalManager(
    store,
    ({ data }) => { output += data; },
    (event) => exits.push(event),
    () => {},
    async () => {
      await writeFile(release, "");
      await waitFor("PTY exit during process inspection", () => {
        try {
          manager.write(terminalId, "");
        } catch (error) {
          if (error instanceof Error && error.message === "Terminal has ended.") return true;
          assert.match(String(error), /Terminal is ending/);
        }
        return false;
      });
      throw new Error("Simulated process inspection failure");
    },
  );
  try {
    const terminal = await manager.create(projectId, null, "main");
    terminalId = terminal.id;
    const releasePath = release.replaceAll("'", "'\\''");
    manager.write(terminalId,
      "printf '%s%s\\n' AW_PTY_ INSPECTION_RACE; " +
      "while [ ! -f '" + releasePath + "' ]; do /bin/sleep 0.03; done; exit 31\r");
    await waitFor(marker, () => output.includes(marker));
    await assert.rejects(manager.close(terminalId), /Simulated process inspection failure/);

    assert.deepEqual(manager.list(projectId, null), [], "A dead PTY remained in the live list.");
    const state = JSON.parse(await readFile(filename, "utf8")) as WorkspaceState;
    const saved = state.terminals.find(({ id }) => id === terminalId);
    assert.ok(saved?.endedAt, "The PTY exit must be saved before any cleanup retry.");
    assert.equal(saved.endReason, "user_closed");
    assert.ok(saved.history.includes(marker));
    const expectedExit = { id: terminalId, endedAt: saved.endedAt, endReason: "user_closed", exitCode: null };
    assert.deepEqual(exits, [expectedExit]);
    await manager.shutdown();
    assert.deepEqual(exits, [expectedExit], "Retrying cleanup sent a duplicate exit event.");
    process.stdout.write("PTY exit was finalized despite failed process inspection during End.\n");
  } finally {
    await writeFile(release, "");
    await manager.shutdown();
  }
}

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
    const output = new Map<string, string>();
    const exits: TerminalExitEvent[] = [];
    const errors: string[] = [];
    let failedExitId: string | undefined;
    const manager = new TerminalManager(
      store,
      ({ id, data }) => output.set(id, (output.get(id) ?? "") + data),
      (event) => {
        if (event.id === failedExitId) throw new Error("Simulated renderer delivery failure");
        exits.push(event);
      },
      ({ message }) => errors.push(message),
    );
    const liveIds = () => manager.list(projectId, null).map(({ id }) => id);
    const waitForOutput = (id: string, token: string) =>
      waitFor(token, () => output.get(id)?.includes(token));
    try {
      const first = await manager.create(projectId, null, "sidebar");
      const second = await manager.create(projectId, null, "sidebar");
      await manager.move(first.id, "main");
      manager.write(first.id, "printf '%s%s\\n' AW_PTY_ MOVED\r");
      await waitForOutput(first.id, "AW_PTY_MOVED");
      assert.equal(manager.list(projectId, null)[0]?.placement, "main");
      const endMarker = "AW_PTY_END_FOREGROUND";
      manager.write(first.id, foregroundJobCommand(endMarker));
      const firstJob = () => foregroundJobPid(output.get(first.id) ?? "", endMarker);
      await waitFor("foreground job in the terminal being ended", firstJob);
      const firstJobPid = firstJob();
      assert.ok(firstJobPid && foregroundJobIsRunning(firstJobPid));

      const endingFirst = manager.close(first.id);
      assert.equal(manager.close(first.id), endingFirst);
      assert.throws(() => manager.write(first.id, "ignored"), /Terminal is ending/);
      await endingFirst;
      assert.equal(foregroundJobIsRunning(firstJobPid), false, "End left the foreground job running.");
      await manager.close(first.id);
      assert.deepEqual(liveIds(), [second.id]);
      assert.throws(() => manager.write(first.id, "ignored"), /Terminal has ended/);

      const natural = await manager.create(projectId, null, "main");
      manager.write(natural.id, "printf '%s%s\\n' AW_PTY_ NATURAL; exit 23\r");
      await waitFor("natural exit", () => exits.some(({ id }) => id === natural.id));
      assert.deepEqual(liveIds(), [second.id]);

      const missedExit = await manager.create(projectId, null, "main");
      failedExitId = missedExit.id;
      manager.write(missedExit.id, "printf '%s%s\\n' AW_PTY_ MISSED_EXIT; exit 19\r");
      await waitFor("persisted exit after notification failure", () =>
        store.snapshot().terminals.some(({ id, endedAt }) => id === missedExit.id && endedAt !== null));
      // Check the raw record before shutdown can retry teardown or load can repair it.
      const persisted = JSON.parse(await readFile(filename, "utf8")) as WorkspaceState;
      const savedMissedExit = persisted.terminals.find(({ id }) => id === missedExit.id);
      assert.ok(savedMissedExit?.endedAt);
      assert.equal(savedMissedExit.endReason, "exited");
      assert.equal(savedMissedExit.exitCode, 19);
      assert.ok(savedMissedExit.history.includes("AW_PTY_MISSED_EXIT"));
      assert.deepEqual(liveIds(), [second.id]);
      assert.throws(() => manager.write(missedExit.id, "ignored"), /Terminal has ended/);

      manager.write(second.id, "printf '%270000s\\n' ''; printf '%s%s\\n' AW_PTY_ SIBLING\r");
      await waitForOutput(second.id, "AW_PTY_SIBLING");

      const raced = await manager.create(projectId, null, "sidebar");
      manager.write(raced.id, "exit 3\r");
      const endingRaced = manager.close(raced.id);
      const starting = assert.rejects(manager.create(projectId, null, "sidebar"), /shutting down/);
      const shuttingDown = manager.shutdown();
      assert.equal(manager.shutdown(), shuttingDown);
      assert.throws(() => manager.write(second.id, "ignored"), /Terminal is ending/);
      await Promise.all([endingRaced, shuttingDown, starting]);

      assert.deepEqual(liveIds(), []);
      assert.deepEqual(errors, [
        `${missedExit.title} stopped, but its exit notification could not be delivered: Error: Simulated renderer delivery failure`,
      ]);
      const reopened = new StateStore(filename);
      const state = await reopened.load();
      assert.equal(state.terminals.length, 5);
      for (const [id, reason, code, token] of [
        [first.id, "user_closed", null, "AW_PTY_MOVED"],
        [natural.id, "exited", 23, "AW_PTY_NATURAL"],
        [raced.id, "user_closed", null, null],
        [second.id, "app_closed", null, "AW_PTY_SIBLING"],
      ] as const) {
        const saved = state.terminals.find((item) => item.id === id);
        assert.ok(saved?.endedAt);
        assert.equal(saved.endReason, reason);
        assert.equal(saved.exitCode, code);
        assert.ok(saved.history.length <= 256 * 1024);
        if (token) assert.ok(saved.history.includes(token));
        assert.deepEqual(exits.filter((event) => event.id === id), [{
          id, endedAt: saved.endedAt, endReason: reason, exitCode: code,
        }]);
      }
      assert.equal(
        state.terminals.find(({ id }) => id === second.id)?.history.length,
        256 * 1024,
      );
      const restarted = new TerminalManager(reopened, () => {}, () => {}, () => {});
      assert.deepEqual(restarted.list(projectId, null), []);
      const fresh = await restarted.create(projectId, null, "sidebar");
      try {
        assert.deepEqual(restarted.list(projectId, null).map(({ id }) => id), [fresh.id]);
      } finally {
        await restarted.shutdown();
      }
      await verifyExitDuringFailedInspection(reopened, filename, projectId);
      process.stdout.write("PTY End with a HUP-resistant foreground job, natural exit, notification failure, sibling isolation, teardown races, and restart passed.\n");
    } finally {
      await manager.shutdown();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const open = '.app-rail-item[aria-label="Open a new terminal"]';
const quitPlacements = ["main", "sidebar"] as const;
const quitMarker = (placement: TerminalRecord["placement"]) => `AW_PTY_APP_QUIT_${placement.toUpperCase()}`;

function runTerminalChild(appPath: string, profile: string, restart: boolean): Promise<void> {
  const args = [appPath, "--smoke-terminal", `--terminal-smoke-profile=${profile}`];
  if (restart) args.push("--terminal-smoke-restart");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      stdio: "inherit",
      timeout: 90_000,
      killSignal: "SIGKILL",
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Terminal smoke ${restart ? "relaunch" : "first launch"} failed (${signal ?? code}).`));
    });
  });
}

export async function runTerminalAppSmoke(appPath: string): Promise<void> {
  const profile = await mkdtemp(path.join(os.tmpdir(), "aw-terminal-app-test-"));
  try {
    await runTerminalChild(appPath, profile, false);
    // Read the raw file before StateStore.load can mark interrupted records as app_closed.
    const saved = JSON.parse(await readFile(path.join(profile, "workspace-state.json"), "utf8")) as WorkspaceState;
    assert.ok(saved.terminals.every(({ endedAt }) => endedAt !== null), "Quit left a terminal marked live.");
    const closedOnQuit = saved.terminals.filter(({ endReason }) => endReason === "app_closed");
    assert.equal(closedOnQuit.length, quitPlacements.length);
    for (const placement of quitPlacements) {
      const record = closedOnQuit.find((item) => item.placement === placement);
      assert.ok(record?.endedAt, `Quit did not save the ${placement} terminal exit.`);
      const jobPid = foregroundJobPid(record.history, quitMarker(placement));
      assert.ok(jobPid, `Quit did not save the ${placement} terminal job output.`);
      assert.equal(foregroundJobIsRunning(jobPid), false, `Quit left the ${placement} foreground job running.`);
    }
    process.stdout.write("Electron quit stopped both foreground jobs and saved PTY output and app_closed reasons before restart.\n");
    await runTerminalChild(appPath, profile, true);
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
}

export function createTerminalListGate() {
  let hold: ((records: TerminalRecord[]) => Promise<TerminalRecord[]>) | undefined;
  let requests = 0;
  return {
    get requests() { return requests; },
    reply(records: TerminalRecord[]) {
      requests++;
      const pending = hold;
      hold = undefined;
      return pending ? pending(records) : records;
    },
    holdNext() {
      assert.equal(hold, undefined);
      let snapshot: TerminalRecord[] | undefined;
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      hold = async (records) => {
        snapshot = records;
        await barrier;
        return records;
      };
      return { snapshot: () => snapshot, release };
    },
  };
}

function terminalRenderer(window: BrowserWindow) {
  const contents = window.webContents;
  const evaluate = <T>(code: string): Promise<T> => contents.executeJavaScript(code);
  const click = (selector: string) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const visibleState = (label: string, expression: string) =>
    waitFor(label, () => evaluate<boolean>(`Boolean((${expression}))`));
  const live = () => evaluate<TerminalRecord[]>(`
    window.workstation.getState().then(({ activeProjectId, activeSessionId }) =>
      window.workstation.listTerminals(activeProjectId, activeSessionId))
  `);
  const write = (id: string, data: string) =>
    evaluate(`window.workstation.writeTerminal(${JSON.stringify(id)}, ${JSON.stringify(data)})`);
  return { evaluate, click, visibleState, live, write };
}

export async function runTerminalRendererSmoke(
  window: BrowserWindow,
  lists: ReturnType<typeof createTerminalListGate>,
): Promise<void> {
  const contents = window.webContents;
  const { evaluate, click, visibleState, live, write } = terminalRenderer(window);
  const keyboard = (keyCode: string) => {
    contents.sendInputEvent({ type: "keyDown", keyCode });
    if (keyCode === "Enter") contents.sendInputEvent({ type: "char", keyCode });
    contents.sendInputEvent({ type: "keyUp", keyCode });
  };

  assert.equal(await evaluate<number>("window.innerWidth"), 860);
  await visibleState("mounted workspace controls",
    `document.querySelector(${JSON.stringify(open)}) && document.querySelector(".theme-toggle")`);
  window.focus();
  contents.focus();
  for (const theme of ["light", "dark"]) {
    if (await evaluate("document.documentElement.dataset.theme") !== theme) {
      await click(".theme-toggle");
    }
    await visibleState(`${theme} theme`, `document.documentElement.dataset.theme === "${theme}"`);
    await click(open);
    await visibleState("sidebar terminal card", 'document.querySelectorAll(".side-terminal-card").length === 1');
    await click(".side-terminal-move");
    await visibleState("moved main tab and removed sidebar card",
      'document.querySelectorAll(".main-terminal-tab").length === 1 && !document.querySelector(".side-terminal-card")');
    const [first] = await live();
    assert.ok(first);

    await click(open);
    await visibleState("second main tab", 'document.querySelectorAll(".main-terminal-tab").length === 2');
    const second = (await live()).find(({ id }) => id !== first.id);
    assert.ok(second);
    await visibleState("second tab selected", `
      document.querySelector('.main-terminal-tab[aria-selected="true"]')?.textContent.trim() === ${JSON.stringify(second.title)}
    `);
    await write(second.id, "exit 23\r");
    await visibleState("natural exit removal and sibling selection", `
      document.querySelectorAll(".main-terminal-tab").length === 1 &&
      document.querySelector('.main-terminal-tab[aria-selected="true"]')?.textContent.trim() === ${JSON.stringify(first.title)}
    `);
    await click(".terminal-chat-button");
    await visibleState("live terminal count",
      'document.querySelector(".running-terminals-button")?.textContent.trim() === "1 terminal running"');
    await click(".running-terminals-button");
    await visibleState("reopened sibling tab", 'document.querySelector(".live-terminal-close")');
    await click(".live-terminal-close");
    await visibleState("last tab falls back to Main chat", `
      !document.querySelector(".main-terminal-bar") &&
      !document.querySelector(".running-terminals-button") &&
      document.querySelector(".workspace-chat-layout:not([hidden])")
    `);

    await click(open);
    await visibleState("sidebar End control", 'document.querySelector(".side-terminal-end")');
    assert.equal(await evaluate(`(() => {
      const button = document.querySelector(".side-terminal-end");
      const { left, right, top, bottom, width, height } = button.getBoundingClientRect();
      return button.tagName === "BUTTON" && button.getAttribute("aria-label")?.startsWith("End terminal, ") &&
        width > 0 && height >= 24 && left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight &&
        document.elementFromPoint((left + right) / 2, (top + bottom) / 2) === button;
    })()`), true);
    await evaluate('document.querySelector(".side-terminal-move").focus()');
    keyboard("Tab");
    await visibleState("keyboard-visible focus on sidebar End",
      'document.activeElement.matches(".side-terminal-end:focus-visible") && getComputedStyle(document.activeElement).outlineStyle === "solid"');
    keyboard("Enter");
    await visibleState("sidebar card removed by Enter", '!document.querySelector(".side-terminal-card")');
    assert.deepEqual(await live(), []);
    process.stdout.write(`Electron renderer terminal controls passed at 860px in ${theme} theme.\n`);
  }

  await click(open);
  await visibleState("race fixture sidebar card", 'document.querySelector(".side-terminal-move")');
  await click(".side-terminal-move");
  await visibleState("race fixture main tab", 'document.querySelector(".main-terminal-tab")');
  await click(open);
  await visibleState("race fixture second tab", 'document.querySelectorAll(".main-terminal-tab").length === 2');
  const [first, moving] = await live();
  assert.ok(first && moving);
  const selectedTab = (title: string) =>
    `document.querySelector('.main-terminal-tab[aria-selected="true"]')?.textContent.trim() === ${JSON.stringify(title)}`;
  await visibleState("race fixture second tab selected", selectedTab(moving.title));

  // This terminal is created outside the app's controls, so its tab proves the held list was applied.
  const unlisted = await evaluate<TerminalRecord>(`
    window.workstation.getState().then(({ activeProjectId, activeSessionId }) =>
      window.workstation.createTerminal(activeProjectId, activeSessionId, "main"))
  `);
  const listedTab = `[...document.querySelectorAll(".main-terminal-tab")]
    .some((tab) => tab.textContent.trim() === ${JSON.stringify(unlisted.title)})`;
  assert.equal(await evaluate<boolean>(listedTab), false);
  const renderedOutput = (marker: string) =>
    `document.querySelector(".live-terminal-main .xterm-rows")?.textContent.includes(${JSON.stringify(marker)})`;
  const delayedHistoryList = lists.holdNext();
  try {
    await click(".terminal-move-button");
    await waitFor("held move list before sibling output", delayedHistoryList.snapshot);
    const snapshot = delayedHistoryList.snapshot();
    assert.ok(snapshot);
    assert.ok(snapshot.some(({ id }) => id === unlisted.id));
    const sibling = snapshot.find(({ id }) => id === first.id);
    assert.ok(sibling && !sibling.history.includes("AW_PTY_DURING_MOVE"));
    await write(first.id, "printf '%s%s\\n' AW_PTY_ DURING_MOVE\r");
    await visibleState("sibling output rendered while the move list is held",
      `${selectedTab(first.title)} && ${renderedOutput("AW_PTY_DURING_MOVE")}`);
  } finally {
    delayedHistoryList.release();
  }
  await visibleState("held move list applied", listedTab);
  await write(first.id, "printf '%s%s\\n' AW_PTY_ AFTER_MOVE\r");
  await visibleState("sibling rendered new output after the move list",
    `${selectedTab(first.title)} && ${renderedOutput("AW_PTY_AFTER_MOVE")}`);
  assert.equal(await evaluate<boolean>(renderedOutput("AW_PTY_DURING_MOVE")), true,
    "Applying the move list lost output already rendered in the sibling terminal.");
  process.stdout.write("A delayed move list kept newer output in the sibling terminal.\n");

  await evaluate(`window.workstation.closeTerminal(${JSON.stringify(unlisted.id)})`);
  await visibleState("unlisted fixture terminal removed", `!(${listedTab})`);
  await click(".side-terminal-move");
  await visibleState("moved terminal selected again", selectedTab(moving.title));

  const panelToggle = '.app-rail-item[aria-controls="workspace-rail"]';
  await click(panelToggle);
  await visibleState("collapsed workspace panel", `
    document.querySelector(${JSON.stringify(panelToggle)})?.getAttribute("aria-expanded") === "false"
  `);

  const movedThenAdded = `
    document.querySelector(${JSON.stringify(panelToggle)})?.getAttribute("aria-expanded") === "true" &&
    document.querySelector(".side-terminal-title")?.textContent === ${JSON.stringify(moving.title)} &&
    document.querySelectorAll(".main-terminal-tab").length === 2 &&
    document.querySelector('.main-terminal-tab[aria-selected="true"]')?.textContent.trim() !== ${JSON.stringify(first.title)}
  `;
  const delayedMoveList = lists.holdNext();
  try {
    await click(".terminal-move-button");
    await waitFor("held list after move", delayedMoveList.snapshot);
    assert.equal(delayedMoveList.snapshot()?.find(({ id }) => id === moving.id)?.placement, "sidebar");
    const moveRequest = lists.requests;
    await click(open);
    await waitFor("new sibling's list request", () => lists.requests > moveRequest);
    await visibleState("move opens the panel while the sibling opens in main", movedThenAdded);
  } finally {
    delayedMoveList.release();
  }
  await visibleState("late move list leaves the sidebar and new tab intact", movedThenAdded);
  process.stdout.write("A delayed move list did not suppress the rail or replace the newer terminal view.\n");

  await click(".live-terminal-close");
  await visibleState("existing main tab selected after closing the added sibling", `
    document.querySelectorAll(".main-terminal-tab").length === 1 &&
    document.querySelector('.main-terminal-tab[aria-selected="true"]')?.textContent.trim() === ${JSON.stringify(first.title)}
  `);

  const delayedExitList = lists.holdNext();
  try {
    await click(open);
    await waitFor("held list containing new terminal", delayedExitList.snapshot);
    const shortlyLived = delayedExitList.snapshot()?.find(({ id }) => id !== first.id && id !== moving.id);
    assert.ok(shortlyLived);
    await visibleState("new tab visible while its list is held", `
      document.querySelectorAll(".main-terminal-tab").length === 2 &&
      document.querySelector('.main-terminal-tab[aria-selected="true"]')?.textContent.trim() === ${JSON.stringify(shortlyLived.title)}
    `);
    await write(shortlyLived.id, "exit 17\r");
    await visibleState("exited tab removed with list still in flight", `
      document.querySelectorAll(".main-terminal-tab").length === 1 &&
      document.querySelector('.main-terminal-tab[aria-selected="true"]')?.textContent.trim() === ${JSON.stringify(first.title)}
    `);
  } finally {
    delayedExitList.release();
  }

  const remaining = await live();
  assert.deepEqual(remaining.map(({ placement }) => placement).sort(), quitPlacements);
  for (const { id, placement } of remaining) {
    const marker = quitMarker(placement);
    await write(id, foregroundJobCommand(marker));
    await waitFor(`live ${placement} terminal foreground job before app quit`, async () => {
      const record = (await live()).find((item) => item.id === id);
      const jobPid = foregroundJobPid(record?.history ?? "", marker);
      return jobPid !== undefined && foregroundJobIsRunning(jobPid);
    });
  }
  await visibleState("late list cannot resurrect exited tab", 'document.querySelectorAll(".main-terminal-tab").length === 1');
  // The normal Electron quit handler must tear down these two still-live PTYs.
}

export async function runTerminalRestartSmoke(window: BrowserWindow): Promise<void> {
  const { evaluate, click, visibleState, live } = terminalRenderer(window);
  await visibleState("reopened workspace", `document.querySelector(${JSON.stringify(open)})`);
  const saved = await evaluate<WorkspaceState>("window.workstation.getState()");
  assert.ok(saved.projects.some(({ id, name }) => id === saved.activeProjectId && name === "terminal-fixture"));
  assert.equal(saved.terminals.filter(({ endReason }) => endReason === "app_closed").length, quitPlacements.length);
  assert.deepEqual(await live(), []);
  assert.equal(await evaluate('document.querySelector(".main-terminal-tab, .side-terminal-card, .running-terminals-button") === null'), true);

  await click(open);
  await visibleState("only fresh sidebar card after restart", 'document.querySelectorAll(".side-terminal-card").length === 1');
  const records = await live();
  assert.equal(records.length, 1);
  const [fresh] = records;
  assert.ok(fresh && !saved.terminals.some(({ id }) => id === fresh.id));
  await click(".side-terminal-move");
  await visibleState("only fresh main tab after restart", `
    !document.querySelector(".side-terminal-card") &&
    document.querySelectorAll(".main-terminal-tab").length === 1 &&
    document.querySelector(".main-terminal-tab")?.textContent.trim() === ${JSON.stringify(fresh.title)}
  `);
  await click(".live-terminal-close");
  await visibleState("fresh tab ended after restart", '!document.querySelector(".main-terminal-bar")');
  process.stdout.write("Electron relaunched the same profile with no old terminal tabs or cards.\n");
}
