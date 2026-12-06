import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import * as pty from "node-pty";
import type {
  TerminalDataEvent,
  TerminalErrorEvent,
  TerminalExitEvent,
  TerminalRecord,
} from "../src/shared/contracts";
import { StateStore } from "./storage";

const maxHistory = 256 * 1024;
const exitWaitMs = 1500;
const processPollMs = 50;
const execFileAsync = promisify(execFile);

type PtyProcess = { pid: number; parentId: number; groupId: number; tty: string };

async function listPtyProcesses(): Promise<PtyProcess[]> {
  const { stdout } = await execFileAsync(
    "/bin/ps", ["-ax", "-o", "pid=,ppid=,pgid=,tty=,stat="], { timeout: exitWaitMs },
  );
  return stdout.trim().split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*$/.exec(line);
    if (!match) throw new Error("Unexpected process list output.");
    const [, pid, parentId, groupId, tty, state] = match;
    // A zombie cannot run and may remain listed while its parent reaps it.
    return state.startsWith("Z") ? [] : [{
      pid: Number(pid), parentId: Number(parentId), groupId: Number(groupId), tty,
    }];
  });
}

type EndReason = NonNullable<TerminalRecord["endReason"]>;
type ProcessExit = Pick<TerminalExitEvent, "endedAt" | "exitCode">;
type RunningTerminal = {
  process: pty.IPty;
  title: string;
  history: string;
  saved: Promise<void>;
  exit: Promise<ProcessExit>;
  exited: boolean;
  stopped: boolean;
  groups: Set<number>;
  listeners: pty.IDisposable[];
  endReason: EndReason | null;
  teardown: Promise<void> | null;
};

export class TerminalManager {
  private live = new Map<string, RunningTerminal>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private shutdownTask: Promise<void> | null = null;

  constructor(
    private readonly store: StateStore,
    private readonly sendData: (event: TerminalDataEvent) => void,
    private readonly sendExit: (event: TerminalExitEvent) => void,
    private readonly sendError: (event: TerminalErrorEvent) => void,
    private readonly inspectProcesses = listPtyProcesses,
  ) {}

  async create(
    projectId: string,
    sessionId: string | null,
    placement: TerminalRecord["placement"],
  ): Promise<TerminalRecord> {
    if (this.shutdownTask) throw new Error("Terminals are shutting down.");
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
    if (this.shutdownTask) throw new Error("Terminals are shutting down.");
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
    let confirmExit!: (event: ProcessExit) => void;
    const exit = new Promise<ProcessExit>((resolve) => { confirmExit = resolve; });
    const saved = this.store.update((draft) => {
      draft.terminals.push(record);
      const chat = draft.sessions.find((item) => item.id === sessionId);
      chat?.audit.push({
        id: randomUUID(),
        at: record.startedAt,
        action: "terminal_created",
        detail: `${title} opened in the user-operated terminal.`,
      });
    });
    const running: RunningTerminal = {
      process: processHandle,
      title,
      history: "",
      saved,
      exit,
      exited: false,
      stopped: false,
      groups: new Set(),
      listeners: [],
      endReason: null,
      teardown: null,
    };
    this.live.set(id, running);
    running.listeners.push(
      processHandle.onData((data) => {
        if (running.exited) return;
        running.history = (running.history + data).slice(-maxHistory);
        this.sendData({ id, data });
        this.scheduleFlush();
      }),
      processHandle.onExit(({ exitCode }) => {
        running.exited = true;
        confirmExit({ endedAt: new Date().toISOString(), exitCode });
        if (!running.teardown) {
          void this.finish(id, running, "exited").catch((error) =>
            this.reportError(String(error))
          );
        }
      }),
    );
    try {
      await saved;
    } catch (error) {
      try {
        await this.finish(id, running, "user_closed");
      } catch (cleanupError) {
        throw new Error(
          `Terminal creation could not be saved: ${String(error)}. ${String(cleanupError)}`,
        );
      }
      throw error;
    }
    return { ...record, history: running.history };
  }

  list(projectId: string, sessionId: string | null): TerminalRecord[] {
    return this.store.snapshot().terminals.flatMap((item) => {
      const running = this.live.get(item.id);
      return running && !running.exited && item.endedAt === null &&
          item.projectId === projectId &&
          (item.sessionId === null || item.sessionId === sessionId)
        ? [{ ...item, history: running.history }]
        : [];
    });
  }

  write(id: string, data: string): void {
    this.assertAccessible(id);
    if (typeof data !== "string" || data.length > 8192) {
      throw new Error("Invalid terminal input.");
    }
    this.requireRunning(id).process.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    this.assertAccessible(id);
    if (
      !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 10 ||
      cols > 500 || rows < 2 || rows > 200
    ) {
      throw new Error("Invalid terminal size.");
    }
    const running = this.live.get(id);
    if (running && !running.exited && !running.endReason) {
      running.process.resize(cols, rows);
    }
  }

  async move(
    id: string,
    placement: TerminalRecord["placement"],
  ): Promise<TerminalRecord> {
    this.assertAccessible(id);
    if (placement !== "sidebar" && placement !== "main") {
      throw new Error("Invalid terminal placement.");
    }
    this.requireRunning(id);
    return this.store.update((draft) => {
      const running = this.requireRunning(id);
      const record = draft.terminals.find((item) => item.id === id);
      if (!record) throw new Error("Terminal not found.");
      record.history = running.history;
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

  close(id: string): Promise<void> {
    this.assertAccessible(id);
    const running = this.live.get(id);
    return running ? this.finish(id, running, "user_closed") : Promise.resolve();
  }

  shutdown(): Promise<void> {
    if (this.shutdownTask) return this.shutdownTask;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.shutdownTask = Promise.allSettled(
      [...this.live].map(([id, running]) => this.finish(id, running, "app_closed")),
    ).then((results) => {
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [String(result.reason)] : []
      );
      if (failures.length) {
        this.shutdownTask = null;
        throw new Error(failures.join("\n"));
      }
    });
    return this.shutdownTask;
  }

  private finish(id: string, running: RunningTerminal, reason: EndReason): Promise<void> {
    if (running.teardown) return running.teardown;
    const endReason = running.endReason ??= reason;
    // Publish the shared attempt before a kill can trigger the exit listener.
    running.teardown = Promise.resolve().then(async () => {
      try {
        if (!running.stopped) {
          await this.stopProcess(running);
          running.stopped = true;
        }
      } catch (error) {
        // A confirmed exit still needs to reach the renderer and disk before cleanup can retry.
        if (running.exited) {
          await this.finalizeExit(id, running, endReason).catch((saveError) =>
            this.reportError(String(saveError))
          );
        }
        throw error;
      }
      await this.finalizeExit(id, running, endReason);
      this.live.delete(id);
    }).catch((error) => {
      running.teardown = null;
      throw error;
    });
    return running.teardown;
  }

  private async finalizeExit(id: string, running: RunningTerminal, endReason: EndReason): Promise<void> {
    const { endedAt, exitCode: code } = await running.exit;
    const exitCode = endReason === "exited" ? code : null;

    // Notify promptly without making audit persistence depend on renderer availability.
    if (running.listeners.length) {
      for (const listener of running.listeners.splice(0)) listener.dispose();
      try {
        this.sendExit({ id, endedAt, endReason, exitCode });
      } catch (error) {
        this.reportError(`${running.title} stopped, but its exit notification could not be delivered: ${String(error)}`);
      }
    }

    if (await running.saved.then(() => true, () => false)) {
      try {
        await this.store.update((draft) => {
          const record = draft.terminals.find((item) => item.id === id);
          if (!record || record.endedAt !== null) return;
          record.history = running.history;
          record.endedAt = endedAt;
          record.endReason = endReason;
          record.exitCode = exitCode;
          const chat = draft.sessions.find((item) => item.id === record.sessionId);
          chat?.audit.push({
            id: randomUUID(),
            at: endedAt,
            action: "terminal_ended",
            detail: `${record.title} ${endReason.replaceAll("_", " ")}.`,
          });
        });
      } catch (error) {
        throw new Error(`${running.title} stopped, but its exit could not be saved: ${String(error)}`);
      }
    }
  }

  private async stopProcess(running: RunningTerminal): Promise<void> {
    if (running.exited && !running.groups.size) return;
    const { pid } = running.process;
    const failures = new Set<string>();

    for (const signal of ["SIGHUP", "SIGKILL"] as const) {
      const signaled = new Set<number>();
      const deadline = performance.now() + exitWaitMs;
      do {
        let processes: PtyProcess[];
        try {
          processes = await this.inspectProcesses();
        } catch (error) {
          throw new Error(`Could not inspect process groups for ${running.title}: ${String(error)}`);
        }
        const shell = !running.exited && processes.find((item) =>
          item.pid === pid && item.parentId === process.pid
        );
        if (shell && shell.groupId === pid && pid > 1) {
          running.groups.add(pid);
          // Capture groups on this PTY before signaling the shell. A surviving
          // foreground job can lose its controlling TTY when the shell exits.
          if (!shell.tty.startsWith("?")) {
            for (const item of processes) {
              if (item.tty === shell.tty && item.groupId > 1) running.groups.add(item.groupId);
            }
          }
        }
        const liveGroups = new Set(processes.map(({ groupId }) => groupId));
        for (const groupId of running.groups) {
          if (!liveGroups.has(groupId)) running.groups.delete(groupId);
        }
        if (running.exited && !running.groups.size) return;

        const targets = [...running.groups].filter((groupId) => groupId !== pid)
          .map((groupId) => -groupId);
        if (running.groups.has(pid)) targets.push(-pid);
        // A just-spawned shell might not have established its private group yet.
        else if (shell && pid > 1) targets.push(pid);
        for (const target of targets) {
          if (signaled.has(target)) continue;
          signaled.add(target);
          try {
            process.kill(target, signal);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
              failures.add(`${signal} to ${target}: ${String(error)}`);
            } else {
              signaled.delete(target);
            }
          }
        }
        await delay(processPollMs);
      } while (performance.now() < deadline);
    }
    const details = failures.size ? ` (${[...failures].join("; ")})` : "";
    throw new Error(`Could not confirm that ${running.title} and its process groups stopped${details}.`);
  }

  private requireRunning(id: string): RunningTerminal {
    const running = this.live.get(id);
    if (!running || running.exited) throw new Error("Terminal has ended.");
    if (running.endReason) throw new Error("Terminal is ending.");
    return running;
  }

  private reportError(message: string): void {
    try {
      this.sendError({ message });
    } catch (error) {
      console.error(`Terminal error notification could not be delivered: ${String(error)}\n${message}`);
    }
  }

  private scheduleFlush(): void {
    if (this.shutdownTask || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush().catch((error) =>
        this.reportError(`Terminal history could not be saved: ${String(error)}`)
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
        if (record.endedAt === null && history !== undefined) record.history = history;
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
