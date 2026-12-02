import { createHash, randomUUID } from "node:crypto";
import { realpath, rm } from "node:fs/promises";
import path from "node:path";
import type {
  ChangedPath,
  CheckoutSelection,
  ConversationUpdate,
  TaskRecord,
  WorkflowAgent,
  WorkflowChatItem,
  WorkflowCheck,
  WorkflowPlanApproval,
  PlanRevision,
  WorkflowRecord,
  WorkflowRequest,
  WorkstationSession,
  WritingAssignment,
} from "../src/shared/contracts";
import { specialistLabel } from "../src/shared/agent-roster";
import { ApprovalGate, audit } from "./approvals";
import { attachmentContext, attachmentImages, validateAttachments } from "./chat-attachments";
import { CodexConnectionError, type ConversationProvider, object, rejectCredential, safeText } from "./codex";
import { atomicFolderWrite, describeEdits, type Edit } from "./direct-work";
import { checkCheckoutConfig, git } from "./git";
import { validateParallelPlan } from "./parallel-work";
import { validateRelativePath } from "./project-files";
import { projectChatTools } from "./project-chat";
import { prepareWorkflowEdits, readWorkflowFiles, workflowFileContext } from "./workflow-edits";
import { publishWorkflow, type PublishWorkflow } from "./publish-workflow";
import { projectCommandInstructions, type ProjectCommandService } from "./project-commands";
import { StateStore } from "./storage";
import { gitHead, inspectProjectGit } from "./workspace";
import { localCheckCommand, runLocalCheck } from "./workflow-check";
import {
  activeChat,
  ensureSafeDestination,
  WorktreeService,
} from "./worktrees";

type Role = "orchestrator" | "product-ux" | "web" | "reviewer" | "backend";
type LiveWorkflowAgent = {
  sessionId: string;
  controller: AbortController;
  signal: AbortSignal;
  steer?: (text: string) => Promise<void>;
};
type Stop = { controller: AbortController; promise: Promise<void> };
const stoppedWorkflowAgent = new Error("A workflow agent was stopped. Review the saved work before continuing.");
const string = { type: "string" };
const strings = { type: "array", items: string };
const schema = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const planSchema = schema({ note: string, criteria: strings });
const editsSchema = schema({
  summary: string,
  files: {
    type: "array",
    items: {
      anyOf: [
        schema({
          path: string,
          replacements: { type: "array", items: schema({ oldText: string, newText: string }) },
        }),
        schema({ path: string, content: string }),
      ],
    },
  },
});
const editInstructions = [
  "Patch existing files by returning replacements with exact oldText and newText.",
  "Read the relevant lines with read_project_file when a file lacks inline contents. Use search_project_file to find them. Line numbers in tool results are display labels.",
  "Each oldText must occur exactly once in the original file. Include enough surrounding text to identify the location. Replacements must not overlap.",
  "Return content for new files or deliberate full rewrites. Return only changes within the approved file scope.",
].join(" ");
const reviewSchema = schema({ summary: string, blocking: strings });
const gitReviewSchema = schema({ summary: string, blocking: strings, commitSubject: string });
const commitSubjectSchema = schema({ commitSubject: string });
const commitSubjectInstructions = [
  "Write commitSubject as a single Conventional Commit subject, at most 72 characters.",
  "Use fix for a bug fix, feat for new behavior, or the matching refactor, perf, docs, test, build, ci, style, chore, or revert type.",
  "Use an optional scope and an imperative description naming the actual change. Example: fix(composer): align provider controls.",
  "Name only what this commit changes.",
].join(" ");
const genericCommitDescriptions = [
  /^implement (?:the |a )?(?:(?:approved|requested) )?(?:feature|plan|request)$/i,
  /^(?:apply|make|update) (?:the )?changes$/i,
  /^(?:fix|address) (?:the |an? )?(?:issues?|bugs?)$/i,
  /^(?:update|improve) (?:the )?(?:code|implementation)$/i,
];
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const now = () => new Date().toISOString();

function verificationPaths(request: WorkflowRequest): string[] {
  return [request.previewFile, request.checkFile].filter((file) => file !== undefined);
}

function stringList(value: unknown): string[] {
  if (
    !Array.isArray(value) || value.length > 15 ||
    value.some((item) =>
      typeof item !== "string" || !item.trim() || item.length > 2_000
    )
  ) {
    throw new Error("The agent returned invalid criteria or findings.");
  }
  return value as string[];
}

function validCommitSubject(value: unknown): string | undefined {
  if (typeof value !== "string" || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) return;
  const subject = value.trim().replace(/\.$/, "");
  const description = /^(?:feat|fix|refactor|perf|docs|test|build|ci|style|chore|revert)(?:\([\p{L}\p{N}._/-]+\))?!?: (.+)$/u.exec(subject)?.[1];
  if (!description?.trim() || [...subject].length > 72 || safeText(subject, subject.length) !== subject) return;
  if (genericCommitDescriptions.some((pattern) => pattern.test(description.trim()))) return;
  return subject;
}

function workflow(chat: WorkstationSession): WorkflowRecord {
  if (!chat.workflow) throw new Error("Start a feature workflow first.");
  return chat.workflow;
}

function postWorkflowItem(chat: WorkstationSession, entry: WorkflowChatItem, text: string) {
  const id = randomUUID();
  chat.messages.push({ id, role: "system", text, createdAt: now(), workflow: entry });
  return id;
}

function postPlan(chat: WorkstationSession, work: WorkflowRecord) {
  work.planMessageId = postWorkflowItem(chat, {
    kind: "plan",
    revision: structuredClone(work.revisions.at(-1)!),
    request: structuredClone(work.request),
    directRoot: work.direct?.root,
  }, "The Orchestrator proposed a plan.");
}

function workflowSourceMessage(chat: WorkstationSession, work: WorkflowRecord) {
  if (work.sourceMessageId) return chat.messages.find(({ id }) => id === work.sourceMessageId);
  // Saved chat proposals created before source messages were linked.
  if (work.agents[0]?.role !== "orchestrator") return;
  const firstPlan = chat.messages.findIndex(({ workflow }) =>
    workflow?.kind === "plan" && workflow.revision.at === work.revisions[0]?.at
  );
  if (firstPlan < 0) return;
  return chat.messages.slice(0, firstPlan).reverse().find(({ role, replyTo, recipientId }) =>
    role === "user" && !replyTo && !recipientId
  );
}

function approvedRevision(chat: WorkstationSession, work: WorkflowRecord): PlanRevision {
  const approval = [...chat.messages].reverse().find(({ workflow }) => workflow?.kind === "plan_approved")?.workflow;
  const plan = approval?.kind === "plan_approved" &&
    chat.messages.find(({ id }) => id === approval.planId)?.workflow;
  if (plan && plan.kind === "plan") {
    const revision = work.revisions.find(({ at }) => at === plan.revision.at);
    if (revision) return revision;
  }
  return work.revisions.at(-1)!;
}

function recordTaskEdits(chat: WorkstationSession, taskId: string, summary: unknown, files: string[], diff: string) {
  const agent = workflow(chat).agents.find((item) => item.taskId === taskId);
  if (!agent) return;
  const editActivityId = files.length > 0 ? randomUUID() : undefined;
  if (editActivityId) {
    (agent.activity ??= []).push({
      id: editActivityId,
      title: safeText(`Edited ${files.join(", ")}`, 300),
      status: "completed",
      output: safeText(diff, 8_000) || "Diff unavailable.",
      at: now(),
    });
  }
  const text = safeText(summary, 600).trim();
  if (!text) return;
  chat.messages.push({ id: randomUUID(), role: "assistant", agentId: agent.id, editActivityId, text, createdAt: now() });
}

export function updateCompletion(chat: WorkstationSession, commit: string) {
  const work = workflow(chat);
  if (work.review?.commit !== commit || work.review.blocking.length) {
    work.stage = "blocked";
    return;
  }
  const checks = (["local", "browser"] as const).map((kind) =>
    [...work.checks].reverse().find((item) =>
      item.kind === kind && item.commit === commit
    )
  );
  if (checks.some((check) => check?.status === "failed")) {
    work.stage = "blocked";
    return;
  }
  if (checks.some((check) => !check)) {
    work.stage = "verification";
    return;
  }
  const waived = checks.some((check) => check?.status === "waived");
  work.stage = waived ? "completed_with_waiver" : "completed";
  work.report = [
    work.request.intent,
    `Revision ${commit}`,
    `Changed files: ${work.changedFiles.map((file) => file.path).join(", ")}`,
    ...checks.map((check) =>
      `${check!.kind}: ${check!.status} · ${check!.evidence}`
    ),
    `Independent review: ${work.review.summary}`,
  ].join("\n");
  for (const task of chat.tasks) {
    if (task.status !== "waiting") continue;
    task.status = "completed";
    task.evidence.push(
      `${work.direct ? "Folder" : "Session"} revision ${commit}`,
      ...checks.map((check) => `${check!.kind}: ${check!.status}`),
    );
    task.updatedAt = now();
  }
  audit(chat, "workflow_completed", `${commit}${waived ? " with waiver" : ""}`);
  postWorkflowItem(chat, {
    kind: "completion",
    report: work.report,
    evidenceIndexes: checks.map((check) => work.checks.indexOf(check!)),
  }, waived ? "Completed with a waiver" : "Workflow completed");
}

export class WorkflowService {
  private running = new Map<string, Stop>();
  private agentRuns = new Map<string, LiveWorkflowAgent>();
  private questions = new Map<
    string,
    { sessionId: string; agentId: string; signal: AbortSignal; answer: (text: string) => void }
  >();
  private reservations = new Set<string>();
  private publications = new Map<string, Promise<void>>();
  private directWrites = new Set<string>();
  private readonly gate: ApprovalGate;

  constructor(
    private readonly store: StateStore,
    private readonly worktrees: WorktreeService,
    private readonly provider: ConversationProvider,
    private readonly roles: Record<Role, string>,
    private readonly notify: (event: ConversationUpdate) => void,
    private readonly publish: PublishWorkflow = publishWorkflow,
    private readonly commands?: ProjectCommandService,
  ) {
    this.gate = new ApprovalGate(store);
  }

  async start(id: string, request: WorkflowRequest) {
    activeChat(this.store.snapshot(), id);
    await this.worktrees.ensureSession(id);
    const state = this.store.snapshot();
    const chat = activeChat(state, id);
    const project = state.projects.find((item) => item.id === chat.projectId);
    if (!project) throw new Error("Select a project first.");
    const direct = !chat.checkout && (await inspectProjectGit(project.path)).gitState !== "ready";
    if (!direct && (!request?.previewFile || !request.checkFile)) {
      throw new Error("Choose an HTML preview and a separate JavaScript verification file.");
    }
    const { request: normalized } = await this.validateRequest(chat.checkout?.path ?? project.path,
      direct ? { ...request, parallel: undefined } : request);
    await this.change(id, (chat) => {
      if (chat.workflow) throw new Error("A feature already exists.");
      chat.workflow = {
        request: normalized,
        direct: direct ? { root: project.path } : undefined,
        stage: "planning",
        revisions: [],
        agents: [],
        changedFiles: [],
        checks: [],
      };
      audit(chat, "workflow_requested", "Feature saved with explicit editable files.");
    });
    this.launch(id, (signal) => this.plan(id, signal));
    return this.store.snapshot();
  }

  async proposeFromChat(id: string, intent: string, proposal: Record<string, unknown>, planningHead: string | null) {
    const state = this.store.snapshot();
    const chat = state.sessions.find((item) => item.id === id);
    const project = state.projects.find((item) => item.id === chat?.projectId);
    if (!chat || !project) throw new Error("This chat has no project.");
    if (chat.workflow) throw new Error("This chat already has a plan. Finish or decline it first.");
    const criteria = stringList(proposal.criteria);
    const note = safeText(proposal.note, 4_000).trim();
    if (!criteria.length || !note || !Array.isArray(proposal.files)) {
      throw new Error("Include a plan, editable files, and acceptance criteria.");
    }
    const root = chat.checkout?.path ?? project.path;
    const direct = !chat.checkout && (await inspectProjectGit(root)).gitState !== "ready";
    const head = direct ? null : await gitHead(root);
    if (head !== planningHead) throw new Error("The revision changed during planning. Ask for a new plan.");
    if (!direct && !head) throw new Error("The session worktree no longer has a Git base.");
    const projectBase = chat.checkout?.baseCommit ?? head ?? undefined;
    const { request, sourceFiles } = await this.validateRequest(root, {
      intent,
      files: stringList(proposal.files),
      previewFile: typeof proposal.previewFile === "string" && proposal.previewFile.trim()
        ? proposal.previewFile : undefined,
      checkFile: typeof proposal.checkFile === "string" && proposal.checkFile.trim()
        ? proposal.checkFile : undefined,
      parallel: direct || proposal.parallel == null ? undefined : proposal.parallel as WorkflowRequest["parallel"],
    });
    const folderBase = direct ? await this.folderRevision(root, request) : undefined;
    await this.change(id, (current) => {
      if (current.workflow) throw new Error("This chat already has a plan.");
      current.workflow = {
        request,
        sourceMessageId: [...chat.messages].reverse().find(({ role, replyTo, recipientId }) =>
          role === "user" && !replyTo && !recipientId)?.id,
        sourceFiles: !direct && !chat.checkout ? sourceFiles : undefined,
        direct: direct ? { root } : undefined,
        stage: "plan_review",
        revisions: [{
          note,
          criteria: criteria.map((item) => safeText(item, 2_000)),
          at: now(),
          contract: request.parallel?.contract,
          projectBase,
          plannedHead: chat.checkout ? head ?? undefined : undefined,
          folderBase,
        }],
        agents: [{
          id: randomUUID(),
          role: "orchestrator",
          task: "Inspect the project and propose a plan",
          status: "done",
          threadId: current.conversation?.threadId,
          turnId: current.conversation?.turnId,
          transcript: [note],
        }],
        changedFiles: [],
        checks: [],
      };
      postPlan(current, current.workflow);
      audit(current, "plan_proposed", "Orchestrator proposed a plan and file scope in chat.");
    });
  }

  private async validateRequest(root: string, request: WorkflowRequest) {
    if (
      !request || typeof request.intent !== "string" ||
      !request.intent.trim() || request.intent.length > 4_000 ||
      !Array.isArray(request.files) || request.files.length < 1 ||
      request.files.length > 8
    ) {
      throw new Error(
        "Enter a feature request and one to eight editable paths.",
      );
    }
    const files = [...new Set(request.files)];
    for (const name of [...files, ...verificationPaths(request)]) {
      validateRelativePath(name);
    }
    if (
      (request.previewFile !== undefined && !request.previewFile.endsWith(".html")) ||
      (request.checkFile !== undefined && (!/\.[cm]?js$/.test(request.checkFile) ||
        files.includes(request.checkFile)))
    ) {
      throw new Error(
        "Choose an HTML preview and a separate JavaScript verification file.",
      );
    }
    rejectCredential(request.intent, "The feature request");
    const verification = verificationPaths(request);
    const scopedFiles = await readWorkflowFiles(root, [...new Set([...files, ...verification])]);
    const missingVerification = scopedFiles.find((file) => file.content === null && verification.includes(file.path));
    if (missingVerification) throw new Error(`The verification file is missing: ${missingVerification.path}`);
    const parallel = request.parallel === undefined
      ? undefined
      : validateParallelPlan(request.parallel, files);
    if (parallel) rejectCredential(JSON.stringify(parallel), "The parallel plan");

    return {
      request: { ...request, intent: request.intent.trim(), files, parallel },
      sourceFiles: scopedFiles.filter(({ content }) => content !== null).map(({ path }) => path),
    };
  }

  private async plan(id: string, signal: AbortSignal, feedback?: string) {
    const chat = this.chat(id);
    const work = workflow(chat);
    const project = feedback && this.store.snapshot().projects.find((item) => item.id === chat.projectId);
    const checkout = chat.checkout;
    const root = work.direct?.root ?? checkout?.path ?? (project ? project.path : this.workflowRoot(chat));
    if (feedback && await realpath(root) !== root) throw new Error("The project folder moved.");
    const planHead = feedback && !work.direct ? await gitHead(root) : undefined;
    if (feedback && !work.direct && !planHead) throw new Error("The project no longer has a Git base.");
    const files = await readWorkflowFiles(root, this.workflowPaths(work.request));
    const context = workflowFileContext(files);
    const folderBase = work.direct ? sha(JSON.stringify(files)) : undefined;
    const prompt =
      `Feature request: ${work.request.intent}\nEditable files: ${
        work.request.files.join(", ")
      }\nProject text:\n${context}` +
      (work.direct ? "\nPlan one writing task in the selected folder. This project has no Git base commit." : "") +
      (work.request.parallel
        ? `\nProposed shared contract and assignments: ${
          JSON.stringify(work.request.parallel)
        }`
        : "") +
      (feedback
        ? `\nPrior plan: ${JSON.stringify(work.revisions.at(-1))}\nUser requested these plan changes: ${JSON.stringify(feedback)}`
        : "");
    const design = await this.role(
      id,
      "product-ux",
      "Define behavior and acceptance criteria",
      prompt,
      planSchema,
      signal,
    );
    const plan = await this.role(
      id,
      "orchestrator",
      "Plan the implementation",
      `${prompt}\nUX handoff: ${
        JSON.stringify(design)
      }\nDescribe the proposed implementation and acceptance checks. Planning ends at user approval. No edits or checks are expected at this stage.`,
      planSchema,
      signal,
    );
    const criteria = stringList(plan.criteria);
    if (!criteria.length || typeof plan.note !== "string") {
      throw new Error("The plan did not include acceptance criteria.");
    }
    await this.change(id, (chat, work) => {
      work.revisions.push({
        note: safeText(plan.note, 4000),
        criteria,
        at: now(),
        contract: work.request.parallel?.contract,
        folderBase,
        ...(feedback && planHead ? {
          projectBase: checkout?.baseCommit ?? planHead,
          plannedHead: checkout ? planHead : undefined,
        } : {}),
      });
      work.stage = "plan_review";
      postPlan(chat, work);
      audit(
        chat,
        "plan_proposed",
        "Product and UX handoff and implementation plan recorded.",
      );
    });
  }

  async requestPlanChanges(id: string, expectedRevision: string, feedback: string) {
    if (typeof feedback !== "string" || !feedback.trim() || feedback.length > 4_000) {
      throw new Error("Describe the requested plan changes in up to 4,000 characters.");
    }
    rejectCredential(feedback, "The requested plan changes");
    const previous = activeChat(this.store.snapshot(), id);
    if (this.running.has(id) || previous.conversation?.status === "running" || previous.conversation?.status === "waiting") {
      throw new Error("Wait for the current plan to finish.");
    }
    const text = feedback.trim();
    await this.change(id, (chat, work) => {
      if (work.stage !== "plan_review" || !work.revisions.length ||
        JSON.stringify(work.revisions.at(-1)) !== expectedRevision) {
        throw new Error("The plan changed. Review the current plan before requesting changes.");
      }
      work.stage = "planning";
      delete work.detail;
      chat.messages.push({ id: randomUUID(), role: "user", text, replyTo: work.planMessageId, createdAt: now() });
      postWorkflowItem(chat, { kind: "plan_changes_requested" }, "You requested changes to the plan.");
      audit(chat, "plan_changes_requested", "The user asked the Orchestrator to revise the plan.");
    });
    this.launch(id, (signal) => this.plan(id, signal, text));
    return this.store.snapshot();
  }

  async approve(id: string, expectedRevision?: string, checkout?: CheckoutSelection): Promise<WorkflowPlanApproval> {
    const chat = activeChat(this.store.snapshot(), id);
    const work = workflow(chat);
    const base = work.revisions.at(-1)?.projectBase;
    const needsCheckout = !work.direct && !chat.checkout;
    if (this.running.has(id)) {
      throw new Error("Wait for the current operation to finish.");
    }
    if (chat.conversation?.status === "running" || chat.conversation?.status === "waiting") {
      throw new Error("Wait for the orchestrator to finish presenting the plan.");
    }
    if (work.stage !== "plan_review" ||
      (expectedRevision !== undefined && expectedRevision !== JSON.stringify(work.revisions.at(-1)))) {
      throw new Error("The plan changed. Review the current plan before approving it.");
    }
    let selection = checkout;
    if (selection && (typeof selection.id !== "string" ||
      !["commit", "snapshot"].includes(selection.choice) || !Array.isArray(selection.files) ||
      selection.files.some((file) => typeof file !== "string"))) {
      throw new Error("Choose a reviewed worktree base.");
    }
    if (work.direct) {
      const root = await this.directRoot(work);
      if (selection) throw new Error("This plan applies directly to the project folder.");
      if (this.isDirectWriteActive(root)) throw new Error("Another chat is editing this project.");
      if (await this.folderRevision(root, work.request) !== work.revisions.at(-1)?.folderBase) {
        throw new Error("Project files changed after planning. Request a new plan before editing.");
      }
    }
    if (needsCheckout && !selection) {
      const preview = await this.worktrees.preview(id);
      if (base && preview.preview.baseCommit !== base) {
        throw new Error("The project base changed after planning. Decline this plan and request a new one.");
      }
      if (preview.preview.dirty || preview.preview.requiredFiles.length) {
        return { kind: "checkout_review_required", checkout: preview };
      }
      selection = { id: preview.id, choice: "commit", files: [] };
    }
    if (needsCheckout && selection) this.worktrees.validateSelection(id, selection, base);
    if (!needsCheckout && !work.direct && selection) throw new Error("This plan already has a session worktree.");
    if (!needsCheckout && base && chat.checkout && chat.checkout.baseCommit !== base) {
      throw new Error("The session worktree uses a different base. Prepare a new plan.");
    }
    const plannedHead = work.revisions.at(-1)?.plannedHead;
    if (!needsCheckout && plannedHead && chat.checkout &&
      (await this.sessionRevision(chat)).head !== plannedHead) {
      throw new Error("The session worktree changed after planning. Prepare a new plan.");
    }
    await this.change(id, (chat, work) => {
      if (work.stage !== "plan_review") {
        throw new Error("The plan is not awaiting approval.");
      }
      if (
        expectedRevision !== undefined &&
            expectedRevision !== JSON.stringify(work.revisions.at(-1))
      ) {
        throw new Error(
          "The plan changed. Review the current plan before approving it.",
        );
      }
      work.stage = "execution";
      delete work.detail;
      postWorkflowItem(chat, { kind: "plan_approved", planId: work.planMessageId }, "You approved the plan.");
      audit(chat, "plan_approved", work.direct
        ? `User approved edits in ${work.direct.root}.`
        : "User approved the plan and file scope.");
    });
    this.launch(
      id,
      async (signal) => {
        if (work.direct) return this.implementDirect(id, signal);
        if (needsCheckout && selection) {
          await this.worktrees.start(id, selection.id, selection.choice, selection.files, base);
          const prepared = this.chat(id);
          if (!prepared.checkout || prepared.setup?.state === "failed") {
            throw new Error(prepared.setup?.detail ?? "The worktree could not be prepared.");
          }
          await this.validateRequest(prepared.checkout.path, work.request);
        }
        if (signal.aborted) throw new Error("Workflow stopped.");
        if (work.request.parallel) await this.implementParallel(id, signal);
        else await this.implement(id, signal);
      },
    );
    return { kind: "approved", state: this.store.snapshot() };
  }

  async decline(id: string) {
    activeChat(this.store.snapshot(), id);
    await this.change(id, (chat, work) => {
      if (work.stage !== "plan_review" || chat.tasks.length) {
        throw new Error("This plan cannot be declined.");
      }
      postWorkflowItem(chat, { kind: "plan_declined", planId: work.planMessageId }, "You declined the plan.");
      delete chat.workflow;
      audit(chat, "plan_declined", "User declined the plan.");
    });
    return this.store.snapshot();
  }

  async stop(id: string) {
    activeChat(this.store.snapshot(), id);
    const run = this.running.get(id);
    if (!run) throw new Error("No workflow operation is running.");
    run.controller.abort();
    await run.promise;
    await this.change(id, (chat, work) => {
      if (work.stage === "blocked") {
        work.detail = work.direct
          ? "Workflow stopped. Review the project folder before retrying."
          : "Workflow stopped. Staged edits and the session worktree were preserved.";
      }
      postWorkflowItem(chat, { kind: "stopped" }, "You stopped the workflow.");
      audit(chat, "workflow_stopped", "Cancellation requested by the user.");
    });
    return this.store.snapshot();
  }

  async stopAgent(id: string, agentId: string) {
    const chat = activeChat(this.store.snapshot(), id);
    const agent = chat.workflow?.agents.find((item) => item.id === agentId);
    const run = this.agentRuns.get(agentId);
    if (run?.sessionId !== id || run.controller.signal.aborted ||
        (agent?.status !== "running" && agent?.status !== "waiting")) {
      throw new Error("This workflow agent is not running.");
    }
    run.controller.abort(stoppedWorkflowAgent);
    return this.store.snapshot();
  }

  async messageAgent(id: string, agentId: string, text: string) {
    const chat = activeChat(this.store.snapshot(), id);
    const run = this.agentRuns.get(agentId);
    const agent = chat.workflow?.agents.find((item) => item.id === agentId);
    if (run?.sessionId !== id || !run.steer || run.signal.aborted ||
      agent?.status !== "running") {
      throw new Error("This agent does not have a live turn that can receive this message.");
    }
    if (typeof text !== "string" || !text.trim() || text.length > 4_000) {
      throw new Error("Enter a message up to 4,000 characters.");
    }
    const message = text.trim();
    rejectCredential(message, "Your message");
    await run.steer(message);
    await this.change(id, (current, work) => {
      const target = work.agents.find((item) => item.id === agentId)!;
      (target.activity ??= []).push({
        id: randomUUID(), title: "Message from you", output: message,
        status: "completed", at: now(),
      });
      current.messages.push({
        id: randomUUID(), role: "user", text: message,
        recipientId: agentId, createdAt: now(),
      });
      audit(current, "workflow_agent_steered", agentId);
    });
    return this.store.snapshot();
  }

  async reviseContract(id: string, contract: string) {
    const current = workflow(activeChat(this.store.snapshot(), id));
    if (
      !current.request.parallel || !current.revisions.length ||
      !["execution", "plan_review", "blocked"].includes(
        current.stage,
      )
    ) {
      throw new Error(
        "This workflow does not have a revisable parallel contract.",
      );
    }
    const next = validateParallelPlan(
      { ...current.request.parallel, contract },
      current.request.files,
    );
    rejectCredential(next.contract, "The revised contract");
    if (next.contract === current.request.parallel.contract) {
      throw new Error("Enter a changed contract.");
    }
    const run = this.running.get(id);
    run?.controller.abort();
    await run?.promise;
    await this.change(id, (chat, work) => {
      work.request.parallel = next;
      work.stage = "plan_review";
      delete work.activeTaskIds;
      for (const agent of work.agents) delete agent.interrupted;
      work.detail =
        "Review the revised contract before assigning the remaining work.";
      delete work.checkApprovalId;
      delete work.review;
      delete work.reviewMessageId;
      delete work.report;
      for (const task of chat.tasks) {
        if (!task.integration || task.integration.state === "applied") {
          continue;
        }
        task.status = "cancelled";
        task.integration.state = "superseded";
      }
      work.revisions.push({
        note: "Replan the remaining work against the revised contract.",
        criteria: work.revisions.at(-1)!.criteria,
        at: now(),
        contract: next.contract,
      });
      postPlan(chat, work);
      audit(
        chat,
        "contract_revised",
        "Prior tasks with unapplied edits superseded. New approval required.",
      );
    });
    return this.store.snapshot();
  }

  async fix(id: string) {
    if (this.running.has(id)) {
      throw new Error("Wait for the current operation to finish.");
    }
    const chat = activeChat(this.store.snapshot(), id);
    const current = workflow(chat);
    if (current.stage !== "blocked") throw new Error("There is no blocked implementation to fix.");
    const interrupted = current.agents.filter((agent) => agent.status === "failed" && agent.threadId &&
      (agent.interrupted || /^Codex (?:disconnected|input closed)\.$/.test(current.detail ?? ""))).at(-1);
    if (interrupted) {
      const task = chat.tasks.find((item) => item.id === interrupted.taskId);
      const taskGroup = (current.activeTaskIds ?? []).map((taskId) =>
        chat.tasks.find((item) => item.id === taskId)).filter((item) => item !== undefined);
      const stage = task ? "execution" : interrupted.role === "reviewer" ? "review" : "planning";
      await this.change(id, (chat, work) => {
        if (work.stage !== "blocked") throw new Error("The workflow is already resuming.");
        work.agents.find((agent) => agent.id === interrupted.id)!.interrupted = true;
        work.stage = stage;
        delete work.detail;
        audit(chat, "workflow_resumed", interrupted.id);
      });
      this.launch(id, (signal) => {
        if (!task) return stage === "review" ? this.review(id, signal) : this.plan(id, signal);
        if (current.direct) return this.implementDirect(id, signal, task);
        if (taskGroup.length > 1 && taskGroup.some((item) => item.id === task.id)) {
          return this.implementParallel(id, signal, taskGroup);
        }
        return this.implement(id, signal, undefined, task);
      });
      return this.store.snapshot();
    }
    if (current.pendingEdits?.needsCommitSubject) {
      await this.change(id, (_, work) => {
        if (work.stage !== "blocked") throw new Error("The review is already running.");
        work.stage = "review";
        delete work.detail;
      });
      this.launch(id, (signal) => this.review(id, signal));
      return this.store.snapshot();
    }
    const restartPlan = !current.revisions.length;
    const retryReason = current.detail ?? "Address the recorded review findings or check failures.";
    if (current.direct) {
      const folderBase = await this.folderRevision(await this.directRoot(current), current.request);
      if (restartPlan) {
        await this.change(id, (_, work) => {
          work.stage = "planning";
          delete work.detail;
        });
        this.launch(id, (signal) => this.plan(id, signal));
      } else {
        await this.change(id, (chat, work) => {
          if (work.stage !== "blocked") throw new Error("A fix is already being prepared.");
          work.revisions.push({
            ...approvedRevision(chat, work),
            at: now(),
            folderBase,
            retryReason,
          });
          work.stage = "plan_review";
          postPlan(chat, work);
          delete work.detail;
          delete work.checkApprovalId;
          for (const task of chat.tasks) if (task.status === "waiting") task.status = "failed";
          audit(chat, "fix_requested", "Direct folder edits require approval.");
        });
      }
      return this.store.snapshot();
    }
    if (!chat.checkout) {
      await this.change(id, (_, work) => {
        if (work.stage !== "blocked" || !work.revisions.length) {
          throw new Error("Review the plan before preparing the worktree.");
        }
        work.stage = "plan_review";
        delete work.detail;
      });
      return this.store.snapshot();
    }
    await this.change(id, (chat, work) => {
      if (work.stage !== "blocked") {
        throw new Error("There is no blocked implementation to fix.");
      }
      if (restartPlan) {
        work.stage = "planning";
        delete work.detail;
        audit(chat, "plan_retried", "The user retried planning.");
        return;
      }
      for (const task of chat.tasks) {
        if (task.status === "waiting" || task.status === "running") {
          task.status = "failed";
        }
      }
      delete work.detail;
      work.stage = "execution";
      audit(
        chat,
        "fix_requested",
        "Fix task starts from the current session files.",
      );
    });
    this.launch(
      id,
      (signal) =>
        restartPlan ? this.plan(id, signal) : this.implement(id, signal, retryReason),
    );
    return this.store.snapshot();
  }

  async answer(id: string, questionId: string, text: string) {
    activeChat(this.store.snapshot(), id);
    const question = this.questions.get(questionId);
    if (
      question?.sessionId !== id || question.signal.aborted || typeof text !== "string" ||
      !text.trim() || text.length > 4_000
    ) {
      throw new Error("Enter a valid answer to the active question.");
    }
    rejectCredential(text, "Your answer");
    const answer = text.trim();
    await this.change(id, (chat, work) => {
      const agent = work.agents.find((agent) => agent.id === question.agentId);
      const saved = chat.messages.find((item) => item.id === questionId);
      if (
        question.signal.aborted || !agent ||
        saved?.agentId !== agent.id || saved.question?.status !== "waiting"
      ) {
        throw new Error("The question has closed.");
      }
      agent.transcript.push(`User: ${answer}`);
      saved.question.status = "answered";
      chat.messages.push({ id: randomUUID(), role: "user", text: answer, createdAt: now(), replyTo: questionId });
      agent.status = "running";
      audit(chat, "agent_question_answered", agent.id);
    });
    question.answer(answer);
  }

  async requestCheck(id: string) {
    const chat = activeChat(this.store.snapshot(), id);
    if (this.running.has(id)) throw new Error("The workflow is still running.");
    const prior = chat.approvals?.find((item) =>
      item.id === workflow(chat).checkApprovalId
    );
    if (prior?.status === "pending") return this.store.snapshot();
    await this.proposeCheck(id);
    return this.store.snapshot();
  }

  async decideCheck(id: string, approvalId: string, approved: boolean) {
    if (typeof approved !== "boolean") {
      throw new Error("Invalid approval decision.");
    }
    const chat = activeChat(this.store.snapshot(), id);
    if (workflow(chat).checkApprovalId !== approvalId) {
      throw new Error("This approval is stale.");
    }
    const { scope, commit, command } = await this.checkScope(id);
    await this.gate.decide(id, approvalId, approved);
    if (!approved) {
      await this.checkResult(id, {
        kind: "local",
        status: "failed",
        commit,
        evidence: "The exact command was declined.",
        at: now(),
      });
      return this.store.snapshot();
    }
    await this.change(id, (chat) => {
      postWorkflowItem(chat, { kind: "local_approved" }, "You approved the local test command.");
    });
    this.launch(id, async (signal) => {
      const result = await this.gate.run(id, approvalId, scope, async () => {
        const current = await this.checkScope(id);
        if (JSON.stringify(current.scope) !== JSON.stringify(scope)) {
          throw new Error("The approved command or revision changed.");
        }
        return runLocalCheck(command, scope.target, signal);
      });
      await this.reviewedCommit(this.chat(id));
      await this.checkResult(id, {
        kind: "local",
        status: result.passed ? "passed" : "failed",
        commit,
        evidence: result.evidence,
        at: now(),
      });
    });
    return this.store.snapshot();
  }

  async recordBrowser(id: string, passed: boolean, evidence: string) {
    if (
      typeof passed !== "boolean" || typeof evidence !== "string" ||
      !evidence.trim() || evidence.length > 4000
    ) {
      throw new Error("Describe what happened when you tested the preview.");
    }
    const chat = activeChat(this.store.snapshot(), id);
    const commit = await this.reviewedCommit(chat);
    await this.checkResult(id, {
      kind: "browser",
      status: passed ? "passed" : "failed",
      commit,
      evidence: evidence.trim(),
      at: now(),
    });
    return this.store.snapshot();
  }

  async waive(id: string, kind: WorkflowCheck["kind"], reason: string) {
    if (
      !["local", "browser"].includes(kind) || typeof reason !== "string" ||
      !reason.trim() || reason.length > 4000
    ) {
      throw new Error("A specific check and reason are required.");
    }
    const chat = activeChat(this.store.snapshot(), id);
    const commit = await this.reviewedCommit(chat);
    const prior = [...workflow(chat).checks].reverse().find((check) =>
      check.kind === kind && check.commit === commit
    );
    if (prior?.status === "passed") {
      throw new Error("This check already passed.");
    }
    await this.checkResult(id, {
      kind,
      status: "waived",
      commit,
      evidence: reason.trim(),
      at: now(),
    });
    return this.store.snapshot();
  }

  async preview(id: string) {
    const chat = activeChat(this.store.snapshot(), id);
    const commit = await this.reviewedCommit(chat);
    const file = workflow(chat).request.previewFile;
    if (!file) throw new Error("This plan has no supported HTML preview.");
    return {
      root: this.workflowRoot(chat),
      file,
      commit,
      direct: Boolean(workflow(chat).direct),
    };
  }

  async diff(id: string) {
    const chat = activeChat(this.store.snapshot(), id);
    return this.combinedDiff(chat);
  }

  async wait(id: string) {
    await this.running.get(id)?.promise;
    await this.publications.get(id);
  }
  async shutdown() {
    for (const run of this.running.values()) run.controller.abort();
    await Promise.allSettled(
      [...this.running.values()].map((run) => run.promise).concat([...this.publications.values()]),
    );
  }

  private chat(id: string) {
    const chat = this.store.snapshot().sessions.find((item) => item.id === id);
    if (!chat) throw new Error("Chat not found.");
    return chat;
  }

  private async change(
    id: string,
    change: (chat: WorkstationSession, work: WorkflowRecord) => void,
  ) {
    await this.store.update((draft) => {
      const chat = draft.sessions.find((item) => item.id === id);
      if (!chat) throw new Error("Chat not found.");
      // The first change creates the workflow; handlers after that always have it.
      change(chat, chat.workflow!);
    });
    this.notify({ sessionId: id });
  }

  private launch(
    id: string,
    operation: (signal: AbortSignal) => Promise<void>,
  ) {
    if (this.running.has(id)) {
      throw new Error("This feature is already running.");
    }
    const controller = new AbortController();
    const promise = Promise.resolve().then(() => operation(controller.signal))
      .catch((error) =>
        this.change(id, (chat, work) => {
          if (work.stage === "completed" || work.stage === "completed_with_waiver") return;
          work.stage = "blocked";
          work.detail = safeText(
            error instanceof Error ? error.message : String(error),
            600,
          );
          for (const task of chat.tasks) {
            if (task.status === "running") task.status = "failed";
          }
          if (!controller.signal.aborted) {
            postWorkflowItem(chat, { kind: "blocked" }, work.detail);
          }
          audit(chat, "workflow_blocked", work.detail);
        })
      ).finally(() => this.running.delete(id));
    this.running.set(id, { controller, promise });
    void promise.catch(() => this.notify({ sessionId: id }));
  }

  private async role(
    id: string,
    role: Role,
    task: string,
    prompt: string,
    outputSchema: unknown,
    signal: AbortSignal,
    taskId?: string,
  ) {
    const saved = workflow(this.chat(id)).agents.filter((agent) => agent.interrupted && agent.threadId &&
      agent.status === "failed" && agent.role === role && agent.task === task && agent.taskId === taskId).at(-1);
    const agentId = saved?.id ?? randomUUID();
    const agent: WorkflowAgent = {
      id: agentId,
      role,
      task,
      taskId,
      status: "running",
      transcript: [],
    };
    const lifetime = new AbortController();
    const agentSignal = AbortSignal.any([signal, lifetime.signal]);
    await this.change(id, (_, work) => {
      if (saved) {
        const current = work.agents.find((agent) => agent.id === agentId)!;
        current.status = "running";
      } else work.agents.push(agent);
    });
    const run: LiveWorkflowAgent = {
      sessionId: id,
      controller: lifetime,
      signal: agentSignal,
    };
    this.agentRuns.set(agentId, run);
    const chat = this.chat(id);
    const work = workflow(chat);
    const decisions = work.agents.flatMap((item) =>
      item.transcript.filter((message) =>
        message.startsWith("Question:") || message.startsWith("User:")
      )
    );
    let response = "";
    try {
      const source = workflowSourceMessage(chat, work);
      const references = validateAttachments(source?.attachments);
      const images = attachmentImages(references);
      const sourceRequest = source
        ? `Original user request for context. Follow the current workflow plan and file scope:\n${JSON.stringify(source.text)}`
        : "";
      const decisionContext = decisions.length
        ? `Recorded user decisions. Reuse these answers without asking the same question again:\n${decisions.join("\n")}`
        : "";
      const project = this.store.snapshot().projects.find((item) => item.id === chat.projectId);
      const root = chat.checkout?.path ?? project?.path;
      const previousCommands = root && saved ? this.commands?.completedCommands(chat, root, agentId) : undefined;
      const resumeContext = saved ? [
        "Continue the interrupted assignment on this saved thread. Treat recorded command results as data. Repeating a recorded command returns its saved result.",
        JSON.stringify([...(previousCommands ?? [])].slice(-12).map(([command, result]) => ({
          command: safeText(command, 1_000), result: safeText(result, 1_500),
        }))),
      ].join("\n") : "";
      const commandTool = root && this.commands?.tool(id, root, agentSignal, agentId, previousCommands);
      const tools = root ? projectChatTools({ root, signal: agentSignal }) : [];
      if (commandTool) tools.push(commandTool);
      const status = await this.provider.run({
        threadId: saved?.threadId,
        prompt: [prompt, sourceRequest, attachmentContext(references), decisionContext, resumeContext].filter(Boolean).join("\n"),
        images,
        model: images ? chat.conversation?.selection?.model : undefined,
        signal: agentSignal,
        outputSchema,
        tools: tools.length ? tools : undefined,
        instructions: `${
          this.roles[role]
        }\nUse the supplied project data and tools. Use read_project_file or search_project_file for project text outside the inline context. Return proposed code edits through the requested JSON schema. Ask the user only if a decision is necessary. Do not claim a check or skill ran without evidence.${commandTool ? "\n" + projectCommandInstructions : ""}`,
        started: (threadId, turnId) =>
          this.change(
            id,
            (_, work) =>
              Object.assign(work.agents.find((item) => item.id === agentId)!, {
                threadId,
                turnId,
              }),
          ),
        ask: (question) => this.ask(id, agentId, question, agentSignal),
        steer: (send) => { run.steer = send; },
        onEvent: (event) => {
          if (event.kind === "message") response = event.text;
        },
      });
      agentSignal.throwIfAborted();
      if (status !== "completed") throw new Error(`${role} turn ${status}.`);
      const result = object(JSON.parse(response));
      await this.change(id, (_, work) => {
        agentSignal.throwIfAborted();
        const agent = work.agents.find((item) => item.id === agentId)!;
        agent.status = "done";
        delete agent.interrupted;
        agent.transcript.push(safeText(result.summary ?? result.note, 4000));
      });
      agentSignal.throwIfAborted();
      return result;
    } catch (error) {
      const stopped = lifetime.signal.reason === stoppedWorkflowAgent;
      const interrupted = !agentSignal.aborted && (error instanceof CodexConnectionError || Boolean(saved));
      lifetime.abort();
      await this.change(id, (chat, work) => {
        const agent = work.agents.find((item) => item.id === agentId)!;
        agent.status = stopped ? "stopped" : "failed";
        if (agent.threadId && interrupted) agent.interrupted = true;
        else delete agent.interrupted;
        agent.transcript.push(stopped ? "Stopped by the user." : "The agent did not return a usable result.");
        if (stopped) {
          postWorkflowItem(chat, { kind: "agent_stopped" }, `You stopped ${specialistLabel(role)}.`);
        }
      });
      throw stopped ? stoppedWorkflowAgent : error;
    } finally {
      this.agentRuns.delete(agentId);
      lifetime.abort();
    }
  }

  private async ask(
    id: string,
    agentId: string,
    text: string,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    if ([...this.questions.values()].some((question) => question.agentId === agentId)) {
      throw new Error("This agent already has a question waiting for an answer.");
    }
    const questionId = randomUUID();
    let answer!: (text: string) => void;
    let stop!: (reason: Error) => void;
    const response = new Promise<string>((resolve, reject) => {
      answer = resolve;
      stop = reject;
    });
    void response.catch(() => {});
    this.questions.set(questionId, { sessionId: id, agentId, signal, answer });
    const abort = () => stop(new Error("The agent's question has closed."));
    signal.addEventListener("abort", abort, { once: true });
    try {
      await this.change(id, (chat, work) => {
        signal.throwIfAborted();
        const agent = work.agents.find((item) => item.id === agentId)!;
        agent.status = "waiting";
        agent.transcript.push(`Question: ${text}`);
        chat.messages.push({
          id: questionId, role: "assistant", agentId, text, createdAt: now(),
          question: { status: "waiting", speaker: agent.role },
        });
        audit(chat, "agent_question_asked", agentId);
      });
      return await response;
    } finally {
      signal.removeEventListener("abort", abort);
      this.questions.delete(questionId);
      if (signal.aborted) {
        await this.change(id, (chat) => {
          const question = chat.messages.find((item) => item.id === questionId)?.question;
          if (question?.status === "waiting") question.status = "closed";
        });
      }
    }
  }

  private workflowRoot(chat: WorkstationSession) {
    const root = chat.workflow?.direct?.root ?? chat.checkout?.path;
    if (!root) throw new Error("Worktree not ready.");
    return root;
  }

  private workflowPaths(request: WorkflowRequest) {
    return [...new Set([...request.files, ...verificationPaths(request)])];
  }

  private async directRoot(work: WorkflowRecord) {
    const root = work.direct!.root;
    if (await realpath(root) !== root) throw new Error("The selected project folder moved.");
    if ((await inspectProjectGit(root)).gitState === "ready") {
      throw new Error("The project now has a Git base. Ask for a new plan to use a worktree.");
    }
    return root;
  }

  private isDirectWriteActive(root: string) {
    for (const active of this.directWrites) {
      if (root === active || root.startsWith(active + path.sep) || active.startsWith(root + path.sep)) return true;
    }
    return false;
  }

  private async folderRevision(root: string, request: WorkflowRequest) {
    if (await realpath(root) !== root) throw new Error("The selected project folder moved.");
    return sha(JSON.stringify(await readWorkflowFiles(root, this.workflowPaths(request))));
  }

  private async context(root: string, files: string[]) {
    return workflowFileContext(await readWorkflowFiles(root, files));
  }

  private async implement(id: string, signal: AbortSignal, retryReason?: string, resumeTask?: TaskRecord) {
    const chat = this.chat(id);
    const work = workflow(chat);
    const revision = retryReason ? approvedRevision(chat, work) : work.revisions.at(-1)!;
    const base = await this.sessionRevision(chat);
    const resources = [
      ...new Set(
        work.request.parallel?.assignments.flatMap((item) => item.resources) ??
          [],
      ),
    ];
    const collision = resources.find((resource) =>
      this.reservations.has(resource)
    );
    if (collision) {
      throw new Error(
        `The fix needs resource ${collision}. Retry once it is available.`,
      );
    }
    for (const resource of resources) this.reservations.add(resource);
    try {
      const [task] = resumeTask ? [resumeTask] : await this.stageTasks(id, [{
        key: "web",
        title: retryReason || revision.retryReason
          ? "Fix implementation"
          : "Implement feature",
        role: "web",
        files: work.request.files,
        dependencies: [],
        resources,
      }]);
      const result = await this.proposeTaskEdits(id, task!, signal, retryReason, revision);
      await this.applyTaskEdits(id, task!, result, base, signal);
    } finally {
      for (const resource of resources) this.reservations.delete(resource);
    }
    await this.review(id, signal);
  }

  private async implementDirect(id: string, signal: AbortSignal, resumeTask?: TaskRecord) {
    const work = workflow(this.chat(id));
    const root = await this.directRoot(work);
    if (this.isDirectWriteActive(root)) throw new Error("Another chat is editing this project.");
    this.directWrites.add(root);
    try {
      const revision = work.revisions.at(-1)!;
      const before = await readWorkflowFiles(root, this.workflowPaths(work.request));
      if (sha(JSON.stringify(before)) !== revision.folderBase) {
        throw new Error("Project files changed after planning. Review a fresh plan before editing.");
      }
      const [task] = resumeTask ? [resumeTask] : await this.stageTasks(id, [{
        key: "web", role: "web", title: "Edit project files",
        files: work.request.files, dependencies: [], resources: [],
      }]);
      await this.updateTask(id, task!.id, (record) => {
        record.status = "running";
        record.integration = { state: "editing" };
      });
      const result = await this.role(id, "web", task!.title, [
        `Request: ${work.request.intent}`,
        `Approved plan: ${revision.note}`,
        `Acceptance criteria: ${JSON.stringify(revision.criteria)}`,
        `Editable files: ${JSON.stringify(work.request.files)}`,
        `Current file context: ${workflowFileContext(before)}`,
        revision.retryReason ? `Retry reason: ${revision.retryReason}` : "",
        `Prior findings and checks: ${JSON.stringify([work.review?.blocking, work.checks.slice(-2)])}`,
        editInstructions,
      ].join("\n"), editsSchema, signal, task!.id);
      signal.throwIfAborted();
      const edits = prepareWorkflowEdits(before, work.request.files, result.files);
      const { diff, files } = await describeEdits(before, edits);
      rejectCredential(diff, "The folder diff");
      await this.directRoot(work);
      let expected = before;
      const written: Edit[] = [];
      try {
        for (const edit of edits.filter((edit) => files.some((file) => file.path === edit.name))) {
          signal.throwIfAborted();
          if (await this.folderRevision(root, work.request) !== sha(JSON.stringify(expected))) {
            throw new Error("Project files changed while the agent was working.");
          }
          await atomicFolderWrite(await ensureSafeDestination(root, edit.name), edit.content);
          written.push(edit);
          expected = expected.map((file) => file.path === edit.name ? { ...file, content: edit.content } : file);
        }
        if (await this.folderRevision(root, work.request) !== sha(JSON.stringify(expected))) {
          throw new Error("Project files changed while applying the approved edit.");
        }
      } catch (error) {
        const unresolved: string[] = [];
        for (const edit of written.reverse()) {
          try {
            const destination = await ensureSafeDestination(root, edit.name);
            const [current] = await readWorkflowFiles(root, [edit.name]);
            if (current?.content !== edit.content) {
              unresolved.push(edit.name);
              continue;
            }
            const original = before.find((file) => file.path === edit.name)!.content;
            if (original === null) await rm(destination);
            else await atomicFolderWrite(destination, original);
          } catch {
            unresolved.push(edit.name);
          }
        }
        if (unresolved.length) throw new Error(`Review these files after the interrupted edit: ${unresolved.join(", ")}.`);
        throw error;
      }
      const receipt = sha(JSON.stringify(expected));
      await this.updateTask(id, task!.id, (record, chat, current) => {
        record.status = "waiting";
        record.integration = { state: "applied", files: files.map((file) => file.path) };
        record.evidence.push(`Applied in ${root}`);
        current.direct = { root, revision: receipt, diff };
        current.changedFiles = files;
        recordTaskEdits(chat, record.id, result.summary, files.map((file) => file.path), diff);
        audit(chat, "folder_edits_applied", receipt);
      });
      await this.review(id, signal);
    } finally {
      this.directWrites.delete(root);
    }
  }

  private async implementParallel(id: string, signal: AbortSignal, resumeTasks?: TaskRecord[]) {
    const chat = this.chat(id);
    const plan = workflow(chat).request.parallel!;
    let base = await this.sessionRevision(chat);
    const tasks = resumeTasks ?? await this.stageTasks(id, plan.assignments);
    const applied = new Set(tasks.filter((task) => task.integration?.state === "applied").map((task) => task.id));
    while (applied.size < tasks.length) {
      signal.throwIfAborted();
      const ready: TaskRecord[] = [];
      try {
        for (const task of tasks) {
          if (applied.has(task.id)) continue;
          const dependenciesReady = task.dependencies.every((dependency) =>
            applied.has(dependency)
          );
          const collision = task.resources?.find((resource) =>
            this.reservations.has(resource)
          );
          if (!dependenciesReady || collision) {
            await this.updateTask(id, task.id, (record) => {
              record.integration!.detail = collision
                ? `Waiting for resource ${collision}`
                : "Waiting for dependency edits";
            });
            continue;
          }
          for (const resource of task.resources ?? []) {
            this.reservations.add(resource);
          }
          ready.push(task);
        }
        if (!ready.length) {
          throw new Error(
            "Pending tasks are waiting for a reserved resource. Retry once it is available.",
          );
        }
        await this.change(id, (_, work) => {
          work.stage = "execution";
        });
        const results = await Promise.allSettled(
          ready.map((task) => this.proposeTaskEdits(id, task, signal)),
        );
        for (const [index, result] of results.entries()) {
          if (result.status !== "fulfilled") continue;
          const task = ready[index]!;
          base = await this.applyTaskEdits(id, task, result.value, base, signal);
          applied.add(task.id);
        }
        const failure = results.find((result) => result.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
      } finally {
        for (const task of ready) {
          for (const resource of task.resources ?? []) {
            this.reservations.delete(resource);
          }
        }
      }
    }
    await this.review(id, signal);
  }

  private async stageTasks(
    id: string,
    assignments: WritingAssignment[],
  ) {
    const keys = new Map(
      assignments.map((assignment) => [assignment.key, randomUUID()]),
    );
    const revision = workflow(this.chat(id)).revisions.at(-1)!;
    const tasks: TaskRecord[] = assignments.map((assignment) => ({
      id: keys.get(assignment.key)!,
      title: assignment.title,
      owner: assignment.role,
      status: "queued",
      dependencies: assignment.dependencies.map((key) => keys.get(key)!),
      acceptanceCriteria: revision.criteria,
      evidence: [],
      updatedAt: now(),
      ownedFiles: assignment.files,
      resources: assignment.resources,
      integration: { state: "queued" },
    }));
    await this.change(id, (chat, work) => {
      delete work.detail;
      chat.tasks.push(...tasks);
      work.activeTaskIds = tasks.map((task) => task.id);
      for (const task of tasks) {
        if (task.owner) {
          postWorkflowItem(chat, { kind: "assignment", taskId: task.id, assignee: task.owner }, task.title);
        }
      }
      audit(chat, "tasks_planned", tasks.map((task) => task.title).join(", "));
    });
    return tasks;
  }

  private async updateTask(
    id: string,
    taskId: string,
    update: (
      record: TaskRecord,
      chat: WorkstationSession,
      work: WorkflowRecord,
    ) => void,
  ) {
    await this.change(id, (chat, work) => {
      const record = chat.tasks.find((item) => item.id === taskId)!;
      record.updatedAt = now();
      update(record, chat, work);
    });
  }

  private async proposeTaskEdits(
    id: string,
    record: TaskRecord,
    signal: AbortSignal,
    retryReason?: string,
    approvedPlan?: PlanRevision,
  ) {
    signal.throwIfAborted();
    const work = workflow(this.chat(id));
    const scope = record.ownedFiles!;
    const revision = approvedPlan ?? work.revisions.at(-1)!;
    await this.updateTask(id, record.id, (task, chat) => {
      task.status = "running";
      task.integration = { state: "editing" };
      audit(chat, "task_started", task.id);
    });
    const root = this.workflowRoot(this.chat(id));
    const context = await this.context(root, scope);
    const entry = work.request.previewFile && !scope.includes(work.request.previewFile)
      ? await this.context(root, [work.request.previewFile])
      : "";
    const prompt = [
      `Request: ${work.request.intent}`,
      `Your assignment: ${record.title}`,
      `Plan: ${JSON.stringify(revision)}`,
      retryReason ? `Retry reason: ${retryReason}` : "",
      `Owned files: ${context}`,
      `Existing browser entry for context only: ${entry}`,
      `Prior blocking findings: ${JSON.stringify(work.review?.blocking ?? [])}`,
      `Prior check results: ${JSON.stringify(work.checks.slice(-2))}`,
      editInstructions,
      "Preserve existing behavior outside the request and keep the approved interface contract fixed.",
    ].join("\n");
    return this.role(
      id,
      record.owner as "web" | "backend",
      record.title,
      prompt,
      editsSchema,
      signal,
      record.id,
    );
  }

  private async applyTaskEdits(
    id: string,
    task: TaskRecord,
    result: Record<string, unknown>,
    base: { head: string; tree: string },
    signal: AbortSignal,
  ) {
    const chat = this.chat(id);
    const root = this.workflowRoot(chat);
    const scope = task.ownedFiles!;
    const before = await readWorkflowFiles(root, scope);
    const edits = prepareWorkflowEdits(before, scope, result.files);
    const { files, diff } = await describeEdits(before, edits);
    await checkCheckoutConfig(root);
    const current = await this.sessionRevision(chat);
    if (current.head !== base.head || current.tree !== base.tree) {
      throw new Error("The session files changed while the agent was working.");
    }
    signal.throwIfAborted();
    const changed = edits.filter((edit) => files.some((file) => file.path === edit.name));
    for (const edit of changed) {
      await atomicFolderWrite(await ensureSafeDestination(root, edit.name), edit.content);
    }
    await git(root, "add", "--", ...changed.map((edit) => edit.name));
    const next = await this.indexRevision(chat);
    const staged = (await git(root, "diff", "--name-only", "--no-renames", "-z", base.tree, next.tree))
      .split("\0").filter(Boolean);
    if (next.head !== base.head || staged.length !== changed.length ||
      staged.some((file) => !changed.some((edit) => edit.name === file))) {
      throw new Error("The session index changed while applying the task. Inspect the staged changes.");
    }
    await this.updateTask(id, task.id, (record, chat, work) => {
      record.status = "waiting";
      record.integration = { state: "applied", files: staged };
      work.pendingEdits = next;
      recordTaskEdits(chat, record.id, result.summary, staged, diff);
      audit(chat, "task_edits_staged", staged.join(", "));
    });
    return next;
  }

  private async indexRevision(chat: WorkstationSession) {
    const { path: root, branch } = chat.checkout!;
    if ((await git(root, "branch", "--show-current")).trim() !== branch) {
      throw new Error("Restore the recorded session branch before continuing.");
    }
    const head = (await git(root, "rev-parse", "HEAD")).trim();
    const tree = (await git(root, "write-tree")).trim();
    const workingChanges = await git(root, "diff", "--name-only", "-z", "--ignore-submodules=none");
    const untracked = await git(root, "ls-files", "--others", "--exclude-standard", "-z");
    if (workingChanges || untracked) {
      throw new Error("The session worktree has unstaged changes. Inspect them before continuing.");
    }
    return { head, tree };
  }

  private async sessionRevision(chat: WorkstationSession) {
    const revision = await this.indexRevision(chat);
    const pending = workflow(chat).pendingEdits;
    const expectedTree = pending?.tree ??
      (await git(chat.checkout!.path, "rev-parse", `${revision.head}^{tree}`)).trim();
    const pendingCommitted = pending && revision.head !== pending.head &&
      (await git(chat.checkout!.path, "rev-parse", "--verify", "--quiet", `${revision.head}^`)
        .then((value) => value.trim(), () => null)) === pending.head &&
      (await git(chat.checkout!.path, "rev-parse", `${revision.head}^{tree}`)).trim() === pending.tree;
    if (revision.tree !== expectedTree || (pending && revision.head !== pending.head && !pendingCommitted)) {
      throw new Error("The session index changed outside the workflow. Inspect the staged changes.");
    }
    return revision;
  }

  private async commitReviewedTree(chat: WorkstationSession, revision: { head: string; tree: string }, subject: string) {
    const { path: root, branch } = chat.checkout!;
    const commit = (await git(root,
      "-c", "user.name=Agent Workstation", "-c", "user.email=workstation@localhost",
      "commit-tree", revision.tree, "-p", revision.head, "-m", subject,
    )).trim();
    await git(root, "update-ref", "-m", "Commit reviewed session changes",
      `refs/heads/${branch}`, commit, revision.head);
    return commit;
  }

  private async review(id: string, signal: AbortSignal) {
    const chat = this.chat(id);
    const work = workflow(chat);
    const root = this.workflowRoot(chat);
    const revision = work.direct ? undefined : await this.sessionRevision(chat);
    const reviewedRevision = revision?.tree ?? await this.folderRevision(root, work.request);
    if (work.direct && reviewedRevision !== work.direct.revision) {
      throw new Error("Project files changed before review. Review the folder again.");
    }
    const diff = await this.combinedDiff(chat, revision?.tree);
    rejectCredential(diff, "The combined diff");
    const commitDiff = revision
      ? (revision.head === chat.checkout!.baseCommit ? diff : await this.combinedDiff(chat, revision.tree, revision.head))
      : "";
    rejectCredential(commitDiff, "The staged diff");
    const stats = work.direct ? "" : await git(
      root,
      "diff",
      "--numstat",
      "-z",
      "--no-renames",
      chat.checkout!.baseCommit,
      reviewedRevision,
    );
    const changedFiles: ChangedPath[] = work.direct ? work.changedFiles : stats.split("\0").filter(Boolean).map(
      (entry) => {
        const [add, remove, ...name] = entry.split("\t");
        return {
          path: name.join("\t"),
          added: add === "-" ? null : Number(add),
          removed: remove === "-" ? null : Number(remove),
        };
      },
    );
    await this.change(id, (_, work) => {
      work.stage = "review";
      work.changedFiles = changedFiles;
      delete work.checkApprovalId;
    });
    const context = await this.context(
      root,
      [...new Set(verificationPaths(work.request))],
    );
    const reviewed = await this.role(
      id,
      "reviewer",
      "Review the combined changes",
      [
        `Request: ${work.request.intent}`,
        `Revision under review: ${reviewedRevision}`,
        `Acceptance criteria: ${
          JSON.stringify(work.revisions.at(-1)?.criteria)
        }`,
        `Exact combined diff:\n${diff}`,
        commitDiff && commitDiff !== diff ? `Changes for this commit:\n${commitDiff}` : "",
        commitDiff ? commitSubjectInstructions : "",
        `Current browser entry and test source:\n${context}`,
        "Apply the supplied review procedure. When a browser entry is supplied, inspect its interaction wiring before drawing conclusions about the diff. Checks and browser evidence are separate gates.",
      ].filter(Boolean).join("\n"),
      commitDiff ? gitReviewSchema : reviewSchema,
      signal,
    );
    const blocking = stringList(reviewed.blocking);
    let subject = validCommitSubject(reviewed.commitSubject);
    if (!blocking.length && revision && commitDiff && !subject) {
      await this.change(id, (_, work) => {
        work.pendingEdits = { ...revision, needsCommitSubject: true };
      });
      const named = await this.role(id, "reviewer", "Name the reviewed commit",
        `${commitSubjectInstructions}\nChanges for this commit:\n${commitDiff}`, commitSubjectSchema, signal);
      subject = validCommitSubject(named.commitSubject);
    }
    signal.throwIfAborted();
    let commit = reviewedRevision;
    if (revision) {
      const current = await this.sessionRevision(this.chat(id));
      if (current.head !== revision.head || current.tree !== revision.tree) {
        throw new Error("Session files changed during review. Review the current changes again.");
      }
      if (!blocking.length && commitDiff && !subject) {
        throw new Error("The reviewer did not return a specific Conventional Commit subject. Retry the review to name the staged changes.");
      }
      if (!blocking.length) commit = subject && commitDiff
        ? await this.commitReviewedTree(chat, revision, subject)
        : revision.head;
    } else if (await this.folderRevision(root, work.request) !== reviewedRevision) {
      throw new Error("Project files changed during review. Review the folder again.");
    }
    await this.change(id, (chat, work) => {
      if (!blocking.length && revision) {
        delete work.pendingEdits;
        audit(chat, "reviewed_commit_created", commit);
      } else if (work.pendingEdits) {
        delete work.pendingEdits.needsCommitSubject;
      }
      work.review = {
        commit,
        blocking,
        summary: safeText(reviewed.summary, 4000),
      };
      work.stage = blocking.length ? "blocked" : "verification";
      work.reviewMessageId = postWorkflowItem(chat, { kind: "review", review: work.review },
        blocking.length ? "Independent review found blockers." : "Independent review passed.");
      audit(chat, blocking.length ? "review_blocked" : "review_passed", commit);
    });
    if (!blocking.length && work.request.checkFile) await this.proposeCheck(id);
  }

  private async proposeCheck(id: string) {
    const { scope } = await this.checkScope(id);
    const approval = await this.gate.propose(id, scope);
    await this.change(id, (chat, work) => {
      work.checkApprovalId = approval.id;
      if (!chat.messages.some((message) =>
        message.workflow?.kind === "local_approval" && message.workflow.approvalId === approval.id)) {
        postWorkflowItem(chat, { kind: "local_approval", approvalId: approval.id }, "Review the local test command.");
      }
    });
  }

  private async cleanHead(root: string, branch: string) {
    if ((await git(root, "branch", "--show-current")).trim() !== branch) {
      throw new Error(
        "The workstation worktree is on a different branch. Restore the recorded branch before continuing.",
      );
    }
    if (
      (await git(root, "status", "--porcelain=v1", "--untracked-files=all"))
        .trim()
    ) {
      throw new Error(
        "The workstation worktree has uncommitted changes. Review them before continuing.",
      );
    }
    return (await git(root, "rev-parse", "HEAD")).trim();
  }

  private async combinedDiff(chat: WorkstationSession, target?: string, base?: string) {
    const direct = chat.workflow?.direct;
    if (direct) return direct.diff ?? "";
    const checkout = chat.checkout;
    if (!checkout) throw new Error("Worktree not ready.");
    const diff = await git(
      checkout.path,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      base ?? checkout.baseCommit,
      target ?? chat.workflow?.pendingEdits?.tree ?? "HEAD",
    );
    if (diff.length > 100_000) {
      throw new Error("The combined diff is too large for review.");
    }
    return diff;
  }

  private async reviewedCommit(chat: WorkstationSession) {
    const work = workflow(chat);
    if (
      (!chat.checkout && !work.direct) || !work.review || work.review.blocking.length ||
      !["blocked", "verification"].includes(work.stage)
    ) throw new Error("A passing review of the current revision is required.");
    const root = this.workflowRoot(chat);
    const commit = work.direct
      ? await this.folderRevision(root, work.request)
      : await this.cleanHead(root, chat.checkout!.branch);
    if (commit !== work.review.commit) {
      throw new Error(
        "The reviewed files changed and require a new review.",
      );
    }
    return commit;
  }

  private async checkScope(id: string) {
    const chat = this.chat(id);
    const commit = await this.reviewedCommit(chat);
    const file = workflow(chat).request.checkFile;
    if (!file) throw new Error("This plan has no supported JavaScript test file.");
    const root = this.workflowRoot(chat);
    const command = await localCheckCommand(root, file);
    const scope = {
      action: "local_check" as const,
      target: root,
      command,
      packages: [],
      lifecycleScripts: [],
      commit,
      diffDigest: sha(await this.combinedDiff(chat)),
      lockfileDigest: null,
    };
    return { scope, command, commit };
  }

  private async checkResult(id: string, check: WorkflowCheck) {
    await this.change(id, (chat, work) => {
      if (!["verification", "blocked"].includes(work.stage)) {
        throw new Error("This workflow is no longer awaiting checks.");
      }
      if (work.review?.commit !== check.commit || work.review.blocking.length) {
        throw new Error("Check refers to an unreviewed revision.");
      }
      if (check.status === "waived" && [...work.checks].reverse().find((prior) =>
        prior.kind === check.kind && prior.commit === check.commit)?.status === "passed") {
        throw new Error("This check already passed.");
      }
      work.checks.push(check);
      postWorkflowItem(chat, { kind: "check", check, index: work.checks.length - 1 },
        `${check.kind === "local" ? "Local test" : "Browser check"} · ${check.status}`);
      audit(chat, `check_${check.status}`, `${check.kind} · ${check.commit}`);
      updateCompletion(chat, check.commit);
      if (chat.checkout && !work.direct && work.changedFiles.length > 0 &&
        ["completed", "completed_with_waiver"].includes(work.stage)) {
        work.publication = { status: "publishing", commit: check.commit };
      }
    });
    if (workflow(this.chat(id)).publication?.status === "publishing") {
      await this.publishCompleted(id);
    }
  }

  async retryPublication(id: string) {
    const work = workflow(activeChat(this.store.snapshot(), id));
    if (work.publication?.status !== "failed") throw new Error("There is no failed pull request to retry.");
    await this.change(id, (_, work) => {
      if (work.publication?.status !== "failed") throw new Error("Pull request publication is already running.");
      work.publication = { status: "publishing", commit: work.publication.commit };
    });
    await this.publishCompleted(id);
    return this.store.snapshot();
  }

  private async publishCompleted(id: string) {
    const existing = this.publications.get(id);
    if (existing) return existing;
    const operation = this.publishSession(id).finally(() => this.publications.delete(id));
    this.publications.set(id, operation);
    return operation;
  }

  private async publishSession(id: string) {
    const state = this.store.snapshot();
    const chat = state.sessions.find((item) => item.id === id)!;
    const work = workflow(chat);
    const project = state.projects.find((item) => item.id === chat.projectId);
    const checkout = chat.checkout;
    const publication = work.publication;
    if (publication?.status !== "publishing") return;
    const { commit } = publication;
    try {
      if (!project || !checkout || work.review?.commit !== commit || work.review.blocking.length ||
        await this.cleanHead(checkout.path, checkout.branch) !== commit) {
        throw new Error("The session worktree no longer matches the verified commit.");
      }
      const url = await this.publish(project.path, checkout, work, commit);
      await this.change(id, (chat, work) => {
        work.publication = { status: "published", commit, url };
        audit(chat, "pull_request_created", url);
      });
    } catch (error) {
      const detail = safeText(error instanceof Error ? error.message : String(error), 600);
      await this.change(id, (chat, work) => {
        work.publication = { status: "failed", commit, detail };
        audit(chat, "pull_request_failed", detail);
      });
    }
  }
}
