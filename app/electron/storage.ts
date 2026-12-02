import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { Message, WorkspaceState, WorkstationSession } from "../src/shared/contracts";

export function emptyState(): WorkspaceState {
  return {
    version: 1,
    projects: [],
    sessions: [],
    terminals: [],
    activeProjectId: null,
    activeSessionId: null,
    ui: { rightOpen: true, rightWidth: 324 },
  };
}

function assertState(value: unknown): asserts value is WorkspaceState {
  if (
    !value || typeof value !== "object" ||
    (value as WorkspaceState).version !== 1 ||
    !Array.isArray((value as WorkspaceState).projects) ||
    !Array.isArray((value as WorkspaceState).sessions) ||
    !Array.isArray((value as WorkspaceState).terminals) ||
    typeof (value as WorkspaceState).ui?.rightOpen !== "boolean" ||
    !Number.isFinite((value as WorkspaceState).ui?.rightWidth)
  ) {
    throw new Error(
      "Unsupported or damaged workstation state. The saved file was left untouched.",
    );
  }
}

function interruptedProjectCommand(chat: WorkstationSession, message: Message) {
  if (!message.command || message.command.result) return;
  return chat.approvals?.find((item) =>
    item.id === message.command?.approvalId && item.status !== "denied");
}

export class StateStore {
  private state = emptyState();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly filename: string) {}

  async load(): Promise<WorkspaceState> {
    await mkdir(dirname(this.filename), { recursive: true, mode: 0o700 });
    try {
      const parsed: unknown = JSON.parse(await readFile(this.filename, "utf8"));
      assertState(parsed);
      this.state = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await this.write(this.state);
    }
    const now = new Date().toISOString();
    if (
      this.state.terminals.some((terminal) => terminal.endedAt === null) ||
      this.state.sessions.some((chat) =>
        chat.setup?.state === "creating" ||
        chat.workflow?.publication?.status === "publishing" ||
        chat.messages.some((message) => message.question?.status === "waiting" || interruptedProjectCommand(chat, message)) ||
        chat.specialists?.some((agent) => agent.status === "running" || agent.status === "waiting") ||
        chat.messages.some((message) => message.delivery?.status === "queued" || message.delivery?.status === "starting") ||
        (chat.workflow && "question" in chat.workflow) ||
        chat.conversation?.status === "running" ||
        chat.conversation?.status === "waiting" ||
        (chat.workflow &&
          ["planning", "execution", "integration", "review"].includes(
            chat.workflow.stage,
          ))
      )
    ) {
      await this.update((draft) => {
        for (const terminal of draft.terminals) {
          if (terminal.endedAt === null) {
            terminal.endedAt = now;
            terminal.endReason = "app_closed";
          }
        }
        for (const chat of draft.sessions) {
          const work = chat.workflow;
          if (work?.publication?.status === "publishing") {
            work.publication = {
              status: "failed", commit: work.publication.commit,
              detail: "The app closed while publishing. Retry to look up the pull request or finish creating it.",
            };
          }
          const interrupted = new Set<string>();
          for (const specialist of chat.specialists ?? []) {
            if (specialist.status !== "running" && specialist.status !== "waiting") continue;
            specialist.status = "failed";
            if (specialist.activeMessageId) interrupted.add(specialist.activeMessageId);
            delete specialist.activeMessageId;
          }
          if (work && "question" in work) delete work.question;
          for (const message of chat.messages) {
            const command = interruptedProjectCommand(chat, message);
            if (command) {
              message.command!.result = {
                status: "interrupted", output: "", exitCode: null,
                detail: command.status === "used"
                  ? "Chewo closed before the result was recorded. Check whether the command finished."
                  : "Chewo closed before the command ran.",
              };
              if (command.status !== "used") command.status = "denied";
            }
            if (message.question?.status === "waiting") message.question.status = "closed";
            if (message.delivery && (interrupted.has(message.id) ||
              message.delivery.status === "queued" || message.delivery.status === "starting")) {
              message.delivery = { status: "failed", detail: "The app closed before this message finished. Retry to continue." };
            }
          }
          if (
            work &&
            ["planning", "execution", "integration", "review"].includes(
              work.stage,
            )
          ) {
            work.stage = "blocked";
            work.detail = work.direct
              ? "The app stopped during direct work. Review the project files before retrying."
              : "The app stopped during the workflow. Review the saved state before retrying.";
            for (const agent of work.agents) {
              if (agent.status === "running" || agent.status === "waiting") {
                agent.status = "failed";
                if (agent.threadId) agent.interrupted = true;
              }
            }
            for (const task of chat.tasks) {
              if (task.status !== "running") continue;
              task.status = "failed";
              if (task.integration) {
                task.integration.detail =
                  "Interrupted before the task edits were recorded.";
              }
            }
            chat.audit.push({
              id: randomUUID(),
              at: now,
              action: "workflow_interrupted",
              detail: work.detail,
            });
          }
          if (
            chat.conversation?.status === "running" ||
            chat.conversation?.status === "waiting"
          ) {
            chat.conversation.status = "cancelled";
            chat.conversation.detail =
              "The app closed during this turn. Retry to continue.";
            delete chat.conversation.question;
            chat.audit.push({
              id: randomUUID(),
              at: now,
              action: "provider_turn_interrupted",
              detail: chat.conversation.detail,
            });
          }
          if (chat.setup?.state !== "creating") continue;
          chat.setup.state = "failed";
          chat.setup.detail =
            "The app stopped during worktree setup. Review the project to retry.";
          chat.audit.push({
            id: randomUUID(),
            at: now,
            action: "checkout_interrupted",
            detail: chat.setup.detail,
          });
        }
      });
    }
    return this.snapshot();
  }

  snapshot(): WorkspaceState {
    return structuredClone(this.state);
  }

  async update<T>(change: (draft: WorkspaceState) => T): Promise<T> {
    const work = this.queue.then(async () => {
      const draft = this.snapshot();
      const result = change(draft);
      await this.write(draft);
      this.state = draft;
      return result;
    });
    this.queue = work.then(() => undefined, () => undefined);
    return work;
  }

  private async write(state: WorkspaceState): Promise<void> {
    const temporary = `${this.filename}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(state), {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporary, this.filename);
  }
}
