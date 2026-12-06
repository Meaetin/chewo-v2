import { randomUUID } from "node:crypto";
import type { ConversationUpdate, Message, SpecialistThread, WorkstationSession } from "../src/shared/contracts";
import { isSpecialistRole, specialistLabel, type SpecialistRole } from "../src/shared/agent-roster";
import { audit } from "./approvals";
import { attachmentContext, attachmentImages, validateAttachments } from "./chat-attachments";
import { rejectCredential, safeText, validateProviderSelection, type ConversationProvider } from "./codex";
import type { ProviderSelection } from "../src/shared/provider-controls";
import { projectChatTools, sharedChatReplyStyle } from "./project-chat";
import { projectCommandInstructions, type ProjectCommandService } from "./project-commands";
import type { StateStore } from "./storage";
import { activeChat, type WorktreeService } from "./worktrees";

type Run = { controller: AbortController; done: Promise<void> };
type Question = {
  sessionId: string;
  agentId: string;
  signal: AbortSignal;
  resume: (answer: string) => void;
};
const stoppedByUser = new Error("Specialist stopped.");

function workflowBusy(chat: WorkstationSession, specialist: SpecialistThread) {
  return chat.workflow?.agents.some((agent) =>
    agent.role === specialist.role && (agent.status === "running" || agent.status === "waiting"));
}

function closeQuestions(chat: WorkstationSession, agentId: string) {
  for (const message of chat.messages) {
    if (message.agentId === agentId && message.question?.status === "waiting") {
      message.question.status = "closed";
    }
  }
}

export class SpecialistChatService {
  private readonly running = new Map<string, Run>();
  private readonly questions = new Map<string, Question>();
  private closing = false;

  constructor(
    private readonly store: StateStore,
    private readonly provider: ConversationProvider,
    private readonly roles: Partial<Record<SpecialistRole, string>>,
    private readonly notify: (event: ConversationUpdate) => void,
    private readonly worktrees?: WorktreeService,
    private readonly commands?: ProjectCommandService,
  ) {}

  async send(sessionId: string, role: SpecialistRole, text: string, files?: unknown, selection?: ProviderSelection) {
    const attachments = validateAttachments(files);
    const message = typeof text === "string" && !text.trim() && attachments.length
      ? "See attached files."
      : text;
    return this.enqueue(sessionId, role, message, "user", attachments, validateProviderSelection(selection));
  }

  async assign(sessionId: string, role: SpecialistRole, text: string) {
    return this.enqueue(sessionId, role, text, "assistant");
  }

  private async enqueue(
    sessionId: string, role: SpecialistRole, text: string, sender: "user" | "assistant",
    attachments: ReturnType<typeof validateAttachments> = [],
    providerSelection?: ProviderSelection,
  ) {
    if (this.closing) throw new Error("The workstation is closing.");
    if (!isSpecialistRole(role) || !this.roles[role]) throw new Error("This specialist is unavailable.");
    if (typeof text !== "string" || !text.trim() || text.length > 20_000) {
      throw new Error("Message must contain 1–20,000 characters.");
    }
    rejectCredential(text, "Your message");
    await this.store.update((state) => {
      const chat = sender === "user"
        ? activeChat(state, sessionId)
        : state.sessions.find((item) => item.id === sessionId);
      if (!chat) throw new Error("Chat not found.");
      const specialists = chat.specialists ??= [];
      let specialist = specialists.find((item) => item.role === role);
      if (!specialist) {
        specialist = { id: randomUUID(), role, status: "idle" };
        specialists.push(specialist);
      }
      if (specialist.status === "stopped") specialist.status = "idle";
      const at = new Date().toISOString();
      if (sender === "user" && !chat.messages.some((item) => item.role === "user")) {
        chat.title = text.trim().split(/\r?\n/)[0]!.slice(0, 60);
      }
      chat.messages.push({
        id: randomUUID(), role: sender, text: text.trim(), createdAt: at,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(providerSelection ? { providerSelection } : {}),
        recipientId: specialist.id, delivery: { status: "queued" },
      });
      chat.updatedAt = at;
      audit(chat, "specialist_message_queued", specialist.id);
    });
    this.notify({ sessionId });
    this.wake(sessionId);
    return this.store.snapshot();
  }

  async retry(sessionId: string, messageId: string) {
    if (this.closing) throw new Error("The workstation is closing.");
    await this.store.update((state) => {
      const chat = activeChat(state, sessionId);
      const message = chat.messages.find((item) => item.id === messageId);
      if (!message?.delivery || !["failed", "stopped"].includes(message.delivery.status)) {
        throw new Error("This message cannot be retried.");
      }
      message.delivery = { status: "queued" };
      const specialist = chat.specialists?.find((item) => item.id === message.recipientId);
      if (specialist?.status === "stopped") specialist.status = "idle";
      audit(chat, "specialist_message_retried", messageId);
    });
    this.notify({ sessionId });
    this.wake(sessionId);
    return this.store.snapshot();
  }

  async stop(sessionId: string, agentId: string) {
    const chat = activeChat(this.store.snapshot(), sessionId);
    const specialist = chat.specialists?.find((item) => item.id === agentId);
    const run = specialist && this.running.get(specialist.id);
    if (!run || run.controller.signal.aborted) throw new Error("This specialist is not running.");
    run.controller.abort(stoppedByUser);
    await run.done;
    return this.store.snapshot();
  }

  async answer(sessionId: string, questionId: string, text: string) {
    if (typeof text !== "string" || !text.trim() || text.length > 4_000) {
      throw new Error("Enter an answer up to 4,000 characters.");
    }
    rejectCredential(text, "Your answer");
    const question = this.questions.get(questionId);
    if (question?.sessionId !== sessionId || question.signal.aborted) {
      throw new Error("This question has closed.");
    }
    const answer = text.trim();
    await this.store.update((state) => {
      const chat = activeChat(state, sessionId);
      const agent = chat.specialists?.find((item) => item.id === question.agentId);
      const post = chat.messages.find((item) => item.id === questionId);
      if (question.signal.aborted || agent?.status !== "waiting" ||
          post?.agentId !== agent.id || post.question?.status !== "waiting") {
        throw new Error("This question has closed.");
      }
      post.question.status = "answered";
      agent.status = "running";
      const at = new Date().toISOString();
      chat.messages.push({
        id: randomUUID(), role: "user", recipientId: agent.id, text: answer,
        createdAt: at, replyTo: questionId,
      });
      chat.updatedAt = at;
      audit(chat, "specialist_question_answered", questionId);
    });
    question.resume(answer);
    this.notify({ sessionId });
  }

  private async ask(
    sessionId: string, agentId: string, messageId: string, text: string, signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    if ([...this.questions.values()].some((question) => question.agentId === agentId)) {
      throw new Error("This specialist already has a question waiting for an answer.");
    }
    const prompt = safeText(text, 1_500).trim();
    if (!prompt) throw new Error("Enter a question.");
    const id = randomUUID();
    let resume!: (answer: string) => void;
    let reject!: (reason: Error) => void;
    const response = new Promise<string>((resolve, decline) => {
      resume = resolve;
      reject = decline;
    });
    void response.catch(() => {});
    this.questions.set(id, { sessionId, agentId, signal, resume });
    const abort = () => reject(new Error("This question has closed."));
    signal.addEventListener("abort", abort, { once: true });
    try {
      await this.store.update((state) => {
        signal.throwIfAborted();
        const chat = state.sessions.find((item) => item.id === sessionId)!;
        const agent = chat.specialists?.find((item) => item.id === agentId);
        if (agent?.activeMessageId !== messageId) throw new Error("This specialist is no longer working on the request.");
        agent.status = "waiting";
        chat.messages.push({
          id, role: "assistant", agentId, replyTo: messageId, text: prompt,
          createdAt: new Date().toISOString(), question: { status: "waiting", speaker: agent.role },
        });
        audit(chat, "specialist_question_asked", id);
      });
      this.notify({ sessionId });
      return await response;
    } finally {
      signal.removeEventListener("abort", abort);
      this.questions.delete(id);
    }
  }

  wake(sessionId: string) {
    if (this.closing) return;
    const chat = this.store.snapshot().sessions.find((item) => item.id === sessionId);
    if (!chat) return;
    for (const specialist of chat.specialists ?? []) {
      if (this.running.has(specialist.id) || specialist.status === "stopped" || workflowBusy(chat, specialist) ||
        !chat.messages.some((message) => message.recipientId === specialist.id && message.delivery?.status === "queued")) continue;
      const controller = new AbortController();
      const done = this.drain(sessionId, specialist.id, controller.signal)
        .finally(() => this.running.delete(specialist.id))
        .then(() => this.wake(sessionId));
      this.running.set(specialist.id, { controller, done });
      void done.catch(() => this.notify({ sessionId }));
    }
  }

  private async drain(sessionId: string, specialistId: string, signal: AbortSignal) {
    while (!signal.aborted) {
      const state = this.store.snapshot();
      const chat = state.sessions.find((item) => item.id === sessionId);
      const agent = chat?.specialists?.find((item) => item.id === specialistId);
      const message = chat?.messages.find((item) =>
        item.recipientId === specialistId && item.delivery?.status === "queued");
      if (!chat || !agent || !message || workflowBusy(chat, agent)) return;
      if (!await this.deliver(chat, agent, message, signal)) return;
    }
  }

  private async deliver(
    chat: WorkstationSession, agent: SpecialistThread, message: Message, signal: AbortSignal,
  ) {
    const sessionId = chat.id;
    const update = async (
      change: (session: WorkstationSession, specialist: SpecialistThread, post: Message) => void,
    ) => {
      await this.store.update((state) => {
        const session = state.sessions.find((item) => item.id === sessionId)!;
        const specialist = session.specialists!.find((item) => item.id === agent.id)!;
        const post = session.messages.find((item) => item.id === message.id)!;
        change(session, specialist, post);
      });
      this.notify({ sessionId });
    };
    await update((_, specialist, post) => {
      specialist.status = "running";
      specialist.activeMessageId = post.id;
      post.delivery = { status: "starting" };
    });
    const replies: string[] = [];
    const questionLifetime = new AbortController();
    const questionSignal = AbortSignal.any([signal, questionLifetime.signal]);
    try {
      const checkout = await this.worktrees?.ensureSession(sessionId) ?? chat.checkout;
      signal.throwIfAborted();
      const project = this.store.snapshot().projects.find((item) => item.id === chat.projectId);
      const root = project ? checkout?.path ?? project.path : undefined;
      const attachments = validateAttachments(message.attachments);
      const files = attachmentContext(attachments);
      const commandTool = root && this.commands?.tool(sessionId, root, signal, agent.id);
      const tools = root ? projectChatTools({ root, signal }) : [];
      if (commandTool) tools.push(commandTool);
      const reconnect = Boolean(agent.threadId && (!agent.questionTools || (commandTool && !agent.commandTools)));
      const history = reconnect ? chat.messages.filter((item) => item.id !== message.id && (
        item.agentId === agent.id || (item.recipientId === agent.id &&
          (!item.delivery || item.delivery.status === "delivered"))
      )).slice(-12).map(({ role, text }) => ({ role, text: safeText(text, 400) })) : [];
      const context = [history.length > 0 && `Prior specialist chat:\n${JSON.stringify(history)}`, files].filter(Boolean);
      const status = await this.provider.run({
        images: attachmentImages(attachments),
        ...message.providerSelection,
        threadId: reconnect ? undefined : agent.threadId,
        prompt: context.length ? [...context, `Current message:\n${message.text}`].join("\n\n") : message.text,
        instructions: [
          this.roles[agent.role],
          "Reply concisely as a specialist in the shared chat.",
          sharedChatReplyStyle,
          "Inspect project files through the supplied tools. Propose code edits through the Orchestrator's workflow.",
          commandTool ? projectCommandInstructions : "",
          "Use ask_workstation if you need a specific answer before continuing.",
          message.role === "assistant" ? "The Orchestrator sent this request." : "The user sent this request.",
        ].join("\n"),
        tools: tools.length ? tools.map((tool) => ({
          ...tool,
          invoke: async (args) => {
            const title = safeText(
              typeof args.path === "string" ? `${tool.name} · ${args.path}` : tool.name,
              300,
            );
            const record = (status: "completed" | "failed", output: string) =>
              update((_, specialist) => {
                const activity = specialist.activity ??= [];
                if (activity.length >= 200) return;
                activity.push({ id: randomUUID(), title, status, output: safeText(output, 3_000), at: new Date().toISOString() });
              });
            let output: string;
            try {
              output = await tool.invoke(args);
            } catch (error) {
              await record("failed", error instanceof Error ? error.message : String(error));
              throw error;
            }
            await record("completed", output);
            return output;
          },
        })) : undefined,
        signal,
        ask: (question) => this.ask(sessionId, agent.id, message.id, question, questionSignal),
        started: (threadId) => update((session, specialist, post) => {
          specialist.threadId = threadId;
          specialist.questionTools = true;
          specialist.commandTools = Boolean(commandTool);
          post.delivery = { status: "delivered" };
          audit(session, "specialist_message_delivered", post.id);
        }),
        onEvent(event) {
          if (event.kind === "message") replies.push(safeText(event.text, 2_000));
        },
      }).finally(() => questionLifetime.abort());
      if (status !== "completed" || signal.aborted) {
        throw new Error(signal.aborted ? "Specialist stopped." : "The specialist could not complete this turn.");
      }
      await update((session, specialist, post) => {
        signal.throwIfAborted();
        closeQuestions(session, specialist.id);
        specialist.status = "idle";
        delete specialist.activeMessageId;
        post.delivery = { status: "delivered" };
        const text = safeText(replies.filter(Boolean).join("\n\n"), 4_000).trim();
        if (text) {
          session.messages.push({
            id: randomUUID(), agentId: agent.id, role: "assistant", replyTo: post.id,
            text, createdAt: new Date().toISOString(),
          });
        }
      });
      return true;
    } catch (error) {
      await update((session, specialist, post) => {
        const stopped = signal.reason === stoppedByUser;
        closeQuestions(session, specialist.id);
        specialist.status = stopped ? "stopped" : "failed";
        delete specialist.activeMessageId;
        post.delivery = {
          status: stopped ? "stopped" : "failed",
          detail: safeText(error instanceof Error ? error.message : String(error), 500),
        };
        if (stopped) {
          for (const pending of session.messages) {
            if (pending.recipientId === agent.id && pending.delivery?.status === "queued") {
              pending.delivery = { status: "stopped", detail: "The specialist stopped before delivery." };
            }
          }
          session.messages.push({ id: randomUUID(), role: "system", recipientId: agent.id,
            text: `You stopped ${specialistLabel(agent.role)}.`, createdAt: new Date().toISOString() });
        }
        audit(session, stopped ? "specialist_stopped" : "specialist_message_failed", specialistLabel(agent.role));
      });
      return !signal.aborted;
    }
  }

  async shutdown() {
    this.closing = true;
    for (const run of this.running.values()) run.controller.abort();
    await Promise.allSettled([...this.running.values()].map((run) => run.done));
  }
}
