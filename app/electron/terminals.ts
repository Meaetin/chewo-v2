import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import * as pty from "node-pty";
import type {
  TerminalDataEvent,
  TerminalErrorEvent,
  TerminalExitEvent,
  TerminalRecord,
} from "../src/shared/contracts";
import { StateStore } from "./storage";

const maxHistory = 256 * 1024;
type RunningTerminal = { process: pty.IPty; history: string; closing: boolean };

export class TerminalManager {
  private live = new Map<string, RunningTerminal>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly store: StateStore,
    private readonly sendData: (event: TerminalDataEvent) => void,
    private readonly sendExit: (event: TerminalExitEvent) => void,
    private readonly sendError: (event: TerminalErrorEvent) => void,
  ) {}

  async create(
    projectId: string,
    sessionId: string | null,
    placement: TerminalRecord["placement"],
  ): Promise<TerminalRecord> {
    if (placement !== "sidebar" && placement !== "main") {
      throw new Error("Invalid terminal placement.");
    }
    const state = this.store.snapshot();
    if (
      state.activeProjectId !== projectId || state.activeSessionId !== sessionId
    ) {
      throw new Error("Terminal must open in the active project and chat.");
    }
    const project = state.projects.find((item) => item.id === projectId);
    if (!project) throw new Error("Project not found.");
    const session = sessionId
      ? state.sessions.find((item) =>
        item.id === sessionId && item.projectId === projectId
      )
      : null;
    if (sessionId && !session) {
      throw new Error("Session not found in this project.");
    }
    const cwd = await realpath(session?.worktreePath ?? project.path);
    const shell = process.env.SHELL && process.env.SHELL.startsWith("/")
      ? process.env.SHELL
      : "/bin/zsh";
    const processHandle = pty.spawn(shell, ["-l"], {
      name: "xterm-256color",
      cols: 80,
      rows: 24,
      cwd,
      env: { ...process.env, TERM: "xterm-256color" },
    });
    const id = randomUUID();
    const title = `Terminal ${
      state.terminals.filter((item) =>
        item.projectId === projectId && item.sessionId === sessionId
      ).length + 1
    }`;
    const record: TerminalRecord = {
      id,
      projectId,
      sessionId,
      title,
      cwd,
      placement,
      history: "",
      startedAt: new Date().toISOString(),
      endedAt: null,
      endReason: null,
      exitCode: null,
    };
    try {
      await this.store.update((draft) => {
        draft.terminals.push(record);
        const chat = draft.sessions.find((item) => item.id === sessionId);
        chat?.audit.push({
          id: randomUUID(),
          at: record.startedAt,
          action: "terminal_created",
          detail: `${title} opened in the user-operated terminal.`,
        });
      });
    } catch (error) {
      processHandle.kill();
      throw error;
    }
    const running: RunningTerminal = {
      process: processHandle,
      history: "",
      closing: false,
    };
    this.live.set(id, running);
    processHandle.onData((data) => {
      running.history = (running.history + data).slice(-maxHistory);
      this.sendData({ id, data });
      this.scheduleFlush();
    });
    processHandle.onExit(({ exitCode }) => {
      if (!running.closing) {
        void this.finish(id, "exited", exitCode).catch((error) =>
          this.sendError({
            message: `Terminal exit could not be saved: ${String(error)}`,
          })
        );
      }
    });
    return record;
  }

  list(projectId: string, sessionId: string | null): TerminalRecord[] {
    return this.store.snapshot().terminals
      .filter((item) =>
        item.projectId === projectId &&
        (item.sessionId === null || item.sessionId === sessionId)
      )
      .map((item) => ({
        ...item,
        history: this.live.get(item.id)?.history ?? item.history,
      }));
  }

  write(id: string, data: string): void {
    this.assertAccessible(id);
    if (typeof data !== "string" || data.length > 8192) {
      throw new Error("Invalid terminal input.");
    }
    const running = this.live.get(id);
    if (!running) throw new Error("Terminal has ended.");
    running.process.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    this.assertAccessible(id);
    if (
      !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 10 ||
      cols > 500 || rows < 2 || rows > 200
    ) {
      throw new Error("Invalid terminal size.");
    }
    this.live.get(id)?.process.resize(cols, rows);
  }

  async move(
    id: string,
    placement: TerminalRecord["placement"],
  ): Promise<TerminalRecord> {
    this.assertAccessible(id);
    if (placement !== "sidebar" && placement !== "main") {
      throw new Error("Invalid terminal placement.");
    }
    await this.flush();
    return this.store.update((draft) => {
      const record = draft.terminals.find((item) => item.id === id);
      if (!record) throw new Error("Terminal not found.");
      record.placement = placement;
      const chat = draft.sessions.find((item) => item.id === record.sessionId);
      chat?.audit.push({
        id: randomUUID(),
        at: new Date().toISOString(),
        action: "terminal_moved",
        detail: `${record.title} moved to ${placement}.`,
      });
      return structuredClone(record);
    });
  }

  async close(id: string): Promise<void> {
    this.assertAccessible(id);
    const running = this.live.get(id);
    if (!running) return;
    running.closing = true;
    try {
      await this.finish(id, "user_closed", null);
      running.process.kill();
    } catch (error) {
      running.closing = false;
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    const now = new Date().toISOString();
    const ids = [...this.live.keys()];
    await this.store.update((draft) => {
      for (const id of ids) {
        const record = draft.terminals.find((item) => item.id === id);
        const running = this.live.get(id);
        if (record && running && record.endedAt === null) {
          record.history = running.history;
          record.endedAt = now;
          record.endReason = "app_closed";
          record.exitCode = null;
          const chat = draft.sessions.find((item) =>
            item.id === record.sessionId
          );
          chat?.audit.push({
            id: randomUUID(),
            at: now,
            action: "terminal_ended",
            detail: `${record.title} ended when the app closed.`,
          });
        }
      }
    });
    for (const item of this.live.values()) {
      item.closing = true;
      item.process.kill();
    }
    this.live.clear();
  }

  private async finish(
    id: string,
    reason: TerminalRecord["endReason"],
    exitCode: number | null,
  ): Promise<void> {
    const running = this.live.get(id);
    if (!running) return;
    const endedAt = new Date().toISOString();
    await this.store.update((draft) => {
      const record = draft.terminals.find((item) => item.id === id);
      if (record && record.endedAt === null) {
        record.history = running.history;
        record.endedAt = endedAt;
        record.endReason = reason;
        record.exitCode = exitCode;
        const chat = draft.sessions.find((item) =>
          item.id === record.sessionId
        );
        chat?.audit.push({
          id: randomUUID(),
          at: endedAt,
          action: "terminal_ended",
          detail: `${record.title} ${reason?.replaceAll("_", " ") ?? "ended"}.`,
        });
      }
    });
    this.live.delete(id);
    if (!running.closing) {
      this.sendExit({ id, endedAt, endReason: reason, exitCode });
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush().catch((error) =>
        this.sendError({
          message: `Terminal history could not be saved: ${String(error)}`,
        })
      );
    }, 500);
  }

  private async flush(): Promise<void> {
    if (!this.live.size) return;
    const histories = new Map(
      [...this.live].map(([id, value]) => [id, value.history]),
    );
    await this.store.update((draft) => {
      for (const record of draft.terminals) {
        const history = histories.get(record.id);
        if (history !== undefined) record.history = history;
      }
    });
  }

  private assertAccessible(id: string): void {
    if (typeof id !== "string") throw new Error("Invalid terminal ID.");
    const state = this.store.snapshot();
    const record = state.terminals.find((item) => item.id === id);
    if (
      !record || record.projectId !== state.activeProjectId ||
      (record.sessionId !== null && record.sessionId !== state.activeSessionId)
    ) {
      throw new Error("Terminal is outside the active project or chat.");
    }
  }
}
