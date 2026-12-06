import { ProjectCommandCard } from "./ProjectCommandCard";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent } from "react";
import { Hash } from "lucide-react";
import {
  Conversation,
  ConversationContent,
} from "./registry/cuelark/ui/conversation";
import { FileTree } from "./registry/cuelark/ui/file-tree";
import { AssistantProse, ChatEvent, ChatRow, ChatStatus, type ChatTone } from "./ChatSurfaces";
import { AssistantMessage, ChatReferences } from "./AssistantMessage";
import { PromptInput, type MentionTarget } from "./registry/cuelark/ui/prompt-input";
import { ComposerProviderControls, ComposerUsageIndicator } from "./ComposerProviderControls";
import { MessageAttachments, readChatFiles } from "./ChatAttachments";
import { TerminalSurface } from "./TerminalSurface";
import { CheckoutPane } from "./CheckoutPane";
import { roleLabel, WorkflowPane } from "./WorkflowPane";
import { WorkflowTranscriptActions, WorkflowTranscriptItem } from "./WorkflowTranscript";
import { SpecialistActivityPane } from "./SpecialistActivityPane";
import { specialistLabel, specialistRoles } from "./shared/agent-roster";
import { attachmentAccept } from "./shared/chat-attachments";
import type { ProviderControls, ProviderSelection } from "./shared/provider-controls";
import { composerCommandOptions, selectedComposerCommand, type ComposerCommand } from "./shared/composer-commands";
import type {
  ProjectFile,
  ProjectTree,
  TerminalRecord,
  WorkspaceState,
  WorkstationSession,
} from "./shared/contracts";

type Theme = "light" | "dark";
type TerminalScope = { projectId: string; sessionId: string | null; listVersion: number };
type TerminalViewRecord = TerminalRecord & { outputVersion?: number };
type AgentPane = { kind: "specialist"; agentId: string } | { kind: "workflow"; agentId?: string };
type Pane =
  | { kind: "chat" }
  | { kind: "file"; path: string; back?: AgentPane }
  | { kind: "combined-diff"; sessionId: string; text: string }
  | {
    kind: "terminal";
  }
  | { kind: "activity" }
  | { kind: "checkout" }
  | AgentPane;
const workflowStages = [
  "Planning",
  "Execution",
  "Integration",
  "Review",
  "Verification",
];
const agentStage: Record<string, string> = {
  orchestrator: "Planning",
  "product-ux": "Planning",
  web: "Execution",
  backend: "Execution",
  reviewer: "Review",
};
function currentTheme(): Theme {
  const stored = localStorage.getItem("agent-workstation-theme");
  return stored === "light" || stored === "dark"
    ? stored
    : window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function chatStatus(chat: WorkstationSession | undefined): { label: string; tone: ChatTone } | undefined {
  if (!chat) return;
  const waiting = chat.messages.filter((message) => message.question?.status === "waiting").length;
  if (waiting) return { label: waiting === 1 ? "1 question needs you" : `${waiting} questions need you`, tone: "warning" };
  if (chat.approvals?.some((item) => item.scope.action === "project_command" && item.status === "pending")) {
    return { label: "Command approval needed", tone: "warning" };
  }
  const workflow = chat.workflow;
  switch (workflow?.stage) {
    case "plan_review": return { label: "Awaiting plan approval", tone: "warning" };
    case "planning":
    case "execution":
    case "review": return { label: "Work in progress", tone: "active" };
    case "verification": {
      const approval = chat.approvals?.find(({ id }) => id === workflow.checkApprovalId);
      if (approval?.status === "pending") return { label: "Awaiting command approval", tone: "warning" };
      const localPassed = workflow.checks.some((check) => check.commit === workflow.review?.commit &&
        check.kind === "local" && (check.status === "passed" || check.status === "waived"));
      return localPassed && workflow.request.previewFile
        ? { label: "Browser check needed", tone: "warning" }
        : { label: "Ready for verification", tone: "active" };
    }
    case "blocked": return { label: "Needs attention", tone: "warning" };
    case "completed": return { label: "Completed", tone: "success" };
    case "completed_with_waiver": return { label: "Completed with waiver", tone: "warning" };
  }
  if (chat.conversation?.status === "running") return { label: "Orchestrator is working", tone: "active" };
}

export function WorkspaceApp(
  { onOpenDesignPreview }: { onOpenDesignPreview: () => void },
) {
  const [state, setState] = useState<WorkspaceState | null>(null);
  const [requestedPane, setPane] = useState<Pane>({ kind: "chat" });
  const [theme, setTheme] = useState<Theme>(currentTheme);
  const [rightOpen, setRightOpen] = useState(true);
  const [rightWidth, setRightWidth] = useState(324);
  const [layoutLoaded, setLayoutLoaded] = useState(false);
  const [tree, setTree] = useState<ProjectTree | null>(null);
  const [file, setFile] = useState<ProjectFile | null>(null);
  const [fileError, setFileError] = useState("");
  const [terminalView, setTerminalView] = useState<{
    scope: TerminalScope;
    records: TerminalViewRecord[];
  } | null>(null);
  const [activeTerminal, setActiveTerminal] = useState<string | null>(null);
  const terminalScope = useRef<TerminalScope | null>(null);
  const terminalOutputVersion = useRef(0);
  const endedTerminals = useRef(new Set<string>());
  const [notice, setNotice] = useState("");
  const [sending, setSending] = useState(false);
  const [reply, setReply] = useState<{ sessionId: string; questionId: string } | null>(null);
  const [streaming, setStreaming] = useState<Record<string, string>>({});
  const [search, setSearch] = useState("");
  const [providerControls, setProviderControls] = useState<ProviderControls>();
  const [modelDraft, setModelDraft] = useState<{ sessionId: string | null; selection: ProviderSelection }>();
  const resizeStart = useRef<{ x: number; width: number } | null>(null);
  const noticeTimer = useRef<number | undefined>(undefined);
  const chatInput = useRef<HTMLTextAreaElement>(null);

  const project = state?.projects.find((item) =>
    item.id === state.activeProjectId
  );
  const chat = state?.sessions.find((item) =>
    item.id === state.activeSessionId
  );
  const references = useMemo(() => {
    if (!project?.path) return null;
    const roots = [chat?.worktreePath, chat?.checkout?.path, project.path].filter(
      (root): root is string => Boolean(root),
    );
    return {
      roots,
      openPath: (path: string) => setPane((current) => ({
        kind: "file",
        path,
        back: current.kind === "specialist" || current.kind === "workflow" ? current : undefined,
      })),
    };
  }, [project?.path, chat?.worktreePath, chat?.checkout?.path]);
  const projectId = project?.id ?? null;
  const sessionId = chat?.id ?? null;
  const terminals = terminalView && terminalView.scope.projectId === projectId &&
      terminalView.scope.sessionId === sessionId ? terminalView.records : [];
  const mainTerminals = terminals.filter((item) => item.placement === "main");
  const sideTerminals = terminals.filter((item) => item.placement === "sidebar");
  const activeRecord = mainTerminals.find((item) => item.id === activeTerminal) ?? mainTerminals[0];
  const pane: Pane = (
    (requestedPane.kind === "combined-diff" && requestedPane.sessionId !== sessionId) ||
    (requestedPane.kind === "terminal" && !activeRecord)
  ) ? { kind: "chat" } : requestedPane;
  const conversation = chat?.conversation;
  const selection = modelDraft?.sessionId === sessionId ? modelDraft.selection : conversation?.selection;
  const workflow = chat?.workflow;
  const headingStatus = chatStatus(chat);
  const inspectingAgent = pane.kind === "specialist" || (pane.kind === "workflow" && Boolean(pane.agentId));
  const workflowRunning = Boolean(workflow && ["planning", "execution", "review"].includes(workflow.stage));
  const mentions = specialistRoles.flatMap((role) => {
    const existing = chat?.specialists?.find((agent) => agent.role === role);
    const working = workflow?.agents.filter((agent) =>
      agent.role === role && (agent.status === "running" || agent.status === "waiting")) ?? [];
    if (working.length) return working.map((agent) => ({
      role,
      name: specialistLabel(role),
      status: agent.status === "waiting" ? "Waiting for a reply" : agent.task,
      workflowAgentId: agent.id,
    }));
    const status = existing?.status === "running" || existing?.status === "waiting" ? "Busy · message queues"
      : existing?.status === "idle" && existing.threadId ? "Active"
      : "Starts on send";
    return [{ role, name: specialistLabel(role), status }];
  });
  const replyQuestion = reply?.sessionId === sessionId
    ? chat?.messages.find((message) => message.id === reply.questionId)
    : undefined;
  const gitStatus = project?.gitState === "none"
    ? "Git not initialized"
    : project?.gitState === "unborn" ? "Git has no commits" : null;
  const branchLabel = chat?.branchName ?? gitStatus ?? (project ? "Base folder" : "No project");
  const activeStage = workflow?.stage === "plan_review"
    ? "planning"
    : workflow?.stage;
  const stageIndex = workflowStages.findIndex((stage) =>
    stage.toLowerCase() === activeStage
  );
  const providerBusy = conversation?.status === "running" ||
    conversation?.status === "waiting";
  const projectChats =
    state?.sessions.filter((item) =>
      item.projectId === projectId &&
      item.title.toLowerCase().includes(search.toLowerCase())
    ).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) ?? [];
  const emptyChat = !chat || (!chat.messages.length && !workflow);
  const chatMode = chat?.mode ?? "auto";
  const commands = composerCommandOptions({
    hasProject: Boolean(project),
    mode: chatMode,
    orchestratorBusy: providerBusy,
    workflow: workflow && {
      stage: workflow.stage,
      changedFiles: workflow.changedFiles.length,
      review: workflow.review,
      previewFile: workflow.request.previewFile,
    },
  }, "");
  const focusedReply = replyQuestion?.id;
  useEffect(() => {
    if (focusedReply) chatInput.current?.focus();
  }, [focusedReply]);
  const completedTurn = conversation?.status === "completed" ? conversation.turnId : undefined;
  useEffect(() => {
    let cancelled = false;
    const refresh = () => void window.workstation.getProviderControls().then((controls) => {
      if (!cancelled) setProviderControls(controls);
    }).catch(() => {
      if (!cancelled) setProviderControls(undefined);
    });
    refresh();
    const interval = window.setInterval(refresh, 5 * 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [completedTurn]);
  const composerProvider = <ComposerProviderControls
    controls={providerControls}
    selection={selection}
    locked={Boolean(chat?.messages.length)}
    disabled={sending || Boolean(replyQuestion) || providerBusy}
    onSelect={(value) => setModelDraft({ sessionId, selection: value })}
  />;
  const usageIndicator = <ComposerUsageIndicator
    controls={providerControls}
    context={selection?.model === conversation?.selection?.model ? conversation?.contextUsage : undefined}
  />;

  function notify(message: string) {
    setNotice(message);
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(""), 4000);
  }

  useEffect(() => {
    let cancelled = false;
    void window.workstation.getState().then((loaded) => {
      if (cancelled) return;
      setState(loaded);
      setRightOpen(loaded.ui.rightOpen);
      setRightWidth(loaded.ui.rightWidth);
      setLayoutLoaded(true);
      window.workstation.signalReady();
    }).catch((error) => notify(errorText(error)));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);
  useEffect(() => {
    return window.workstation.onConversationUpdate((update) => {
      if (update.streaming !== undefined) {
        setStreaming((current) => ({
          ...current,
          [update.sessionId]: update.streaming!,
        }));
      } else {
        void window.workstation.getState().then((next) => {
          setState(next);
          const status = next.sessions.find((chat) =>
            chat.id === update.sessionId
          )?.conversation?.status;
          if (status !== "running" && status !== "waiting") {
            setStreaming((current) => {
              const next = { ...current };
              delete next[update.sessionId];
              return next;
            });
          }
        }).catch((error) => notify(errorText(error)));
      }
    });
  }, []);
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => {
      if (!localStorage.getItem("agent-workstation-theme")) {
        setTheme(media.matches ? "dark" : "light");
      }
    };
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);
  useEffect(() => () => window.clearTimeout(noticeTimer.current), []);
  useEffect(() => {
    if (!layoutLoaded) return;
    const timer = window.setTimeout(() => {
      void window.workstation.updateLayout(rightOpen, rightWidth).catch((
        error,
      ) => notify(errorText(error)));
    }, 300);
    return () => window.clearTimeout(timer);
  }, [layoutLoaded, rightOpen, rightWidth]);

  useEffect(() => {
    setTree(null);
    if (!projectId) return;
    let cancelled = false;
    let loading = false;
    const refresh = async () => {
      if (loading) return;
      loading = true;
      try {
        const result = await window.workstation.listProjectFiles(projectId);
        if (!cancelled) setTree(result);
      } catch (error) {
        if (!cancelled) notify(errorText(error));
      } finally {
        loading = false;
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [projectId, chat?.worktreePath]);

  useEffect(() => {
    if (!projectId || pane.kind !== "file") {
      setFile(null);
      return;
    }
    const path = pane.path;
    let cancelled = false;
    const refresh = () =>
      void window.workstation.readProjectFile(projectId, path).then(
        (result) => {
          if (cancelled) return;
          setFile((previous) =>
            previous?.path === result.path &&
              previous.content === result.content
              ? previous
              : result
          );
          setFileError("");
        },
      ).catch((error) => {
        if (!cancelled) {
          setFile(null);
          setFileError(errorText(error));
        }
      });
    refresh();
    const timer = window.setInterval(refresh, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [projectId, chat?.worktreePath, pane.kind === "file" ? pane.path : null]);

  function removeTerminal(id: string) {
    endedTerminals.current.add(id);
    setTerminalView((current) => current && {
      ...current,
      records: current.records.filter((item) => item.id !== id),
    });
  }

  async function refreshTerminals(scope: TerminalScope): Promise<void> {
    const version = ++scope.listVersion;
    const outputAtRequest = terminalOutputVersion.current;
    const isCurrent = () => terminalScope.current === scope && scope.listVersion === version;
    try {
      const records = await window.workstation.listTerminals(scope.projectId, scope.sessionId);
      if (!isCurrent()) return;
      setTerminalView((current) => {
        if (!isCurrent()) return current;
        const previous = current?.scope === scope
          ? new Map(current.records.map((item) => [item.id, item]))
          : undefined;
        return {
          scope,
          records: records.flatMap((item) => {
            if (item.endedAt !== null || endedTerminals.current.has(item.id)) return [];
            const local = previous?.get(item.id);
            // The list decides membership and placement, but its output may predate the stream.
            if (local?.outputVersion !== undefined && local.outputVersion > outputAtRequest) {
              return [{ ...item, history: local.history, outputVersion: local.outputVersion }];
            }
            return [item];
          }),
        };
      });
    } catch (error) {
      if (isCurrent()) throw error;
    }
  }

  function showTerminalAction(scope: TerminalScope, record: TerminalRecord) {
    const isLiveHere = () => terminalScope.current === scope &&
      record.endedAt === null && !endedTerminals.current.has(record.id);
    if (!isLiveHere()) return;
    // The confirmed action controls navigation independently of list reply order.
    setTerminalView((current) => {
      if (!isLiveHere()) return current;
      const records = current?.scope === scope ? current.records : [];
      return {
        scope,
        records: records.some((item) => item.id === record.id)
          ? records.map((item) => item.id === record.id ? { ...item, placement: record.placement } : item)
          : [...records, record],
      };
    });
    if (record.placement === "main") {
      setActiveTerminal(record.id);
      setPane({ kind: "terminal" });
    } else {
      setRightOpen(true);
    }
  }

  useEffect(() => {
    const offData = window.workstation.onTerminalData(({ id, data }) => {
      const outputVersion = ++terminalOutputVersion.current;
      setTerminalView((current) => current && {
        ...current,
        records: current.records.map((item) =>
          item.id === id
            ? { ...item, history: (item.history + data).slice(-(256 * 1024)), outputVersion }
            : item
        ),
      });
    });
    const offExit = window.workstation.onTerminalExit(({ id }) => removeTerminal(id));
    const offError = window.workstation.onTerminalError(({ message }) =>
      notify(message)
    );
    return () => {
      offData();
      offExit();
      offError();
    };
  }, []);
  useEffect(() => {
    setTerminalView(null);
    if (!projectId) return;
    const scope: TerminalScope = { projectId, sessionId, listVersion: 0 };
    terminalScope.current = scope;
    void refreshTerminals(scope).catch((error) => notify(errorText(error)));
    return () => {
      terminalScope.current = null;
    };
  }, [projectId, sessionId]);
  useEffect(() => {
    if (requestedPane.kind === "terminal" && !activeRecord) setPane({ kind: "chat" });
  }, [requestedPane.kind, activeRecord?.id]);

  async function chooseProject() {
    try {
      const next = await window.workstation.chooseProject();
      if (!next) return;
      setState(next);
      setPane({ kind: "chat" });
      setFile(null);
      setSearch("");
    } catch (error) {
      notify(errorText(error));
    }
  }
  async function selectProject(id: string | null) {
    try {
      setState(await window.workstation.selectProject(id));
      setPane({ kind: "chat" });
      setFile(null);
      setSearch("");
    } catch (error) {
      notify(errorText(error));
    }
  }
  async function newChat() {
    try {
      setState(await window.workstation.createSession(projectId));
      setPane({ kind: "chat" });
    } catch (error) {
      notify(errorText(error));
    }
  }
  async function configureChat(nextProject: string | null, mode: NonNullable<WorkstationSession["mode"]>) {
    setSending(true);
    try {
      const next = sessionId
        ? state
        : await window.workstation.createSession(nextProject);
      const id = next?.activeSessionId;
      if (!id) throw new Error("Could not create a new chat.");
      setState(await window.workstation.configureNewChat(id, nextProject, mode));
      setSearch("");
    } catch (error) {
      notify(errorText(error));
    } finally {
      setSending(false);
    }
  }
  async function selectChat(id: string) {
    try {
      setState(await window.workstation.selectSession(id));
      setPane({ kind: "chat" });
    } catch (error) {
      notify(errorText(error));
    }
  }
  async function sendMessage({ text, files, recipient, command }: { text: string; files: File[]; recipient?: MentionTarget; command?: ComposerCommand }) {
    if (sending) return false;
    setSending(true);
    try {
      if (command) {
        if (recipient || files.length || replyQuestion) throw new Error("Send commands from a standalone chat draft.");
        const selected = selectedComposerCommand(text, command.id);
        if (!selected || selected.argument !== command.argument) throw new Error("Choose a command from the slash menu.");
        const option = commands.find(({ id }) => id === command.id);
        if (!option || option.disabledReason) throw new Error(option?.disabledReason ?? "This command is unavailable.");
        if (command.id === "plan") {
          if (!command.argument) throw new Error("Describe the change after /plan.");
          text = `Please propose a plan for this project change. Wait for approval before making changes.\n\n${command.argument}`;
        } else {
          if (!sessionId) throw new Error("Choose a chat first.");
          if (command.id === "preview") await window.workstation.openWorkflowPreview(sessionId);
          if (command.id === "diff") {
            const diff = await window.workstation.workflowDiff(sessionId);
            setPane((current) => current.kind === "chat" ? { kind: "combined-diff", sessionId, text: diff } : current);
          }
          if (command.id === "verify") {
            const anchor = ["verification-approval", "verification-review", "verification-actions"]
              .map((section) => document.getElementById(`${section}-${sessionId}`))
              .find((section) => section !== null);
            if (!anchor) throw new Error("Verification details are not available yet.");
            anchor.scrollIntoView({ block: "start" });
            anchor.focus({ preventScroll: true });
          }
          return true;
        }
      }
      if (sessionId && reply?.sessionId === sessionId) {
        if (files.length) throw new Error("Remove attachments before replying to this question.");
        if (replyQuestion?.question?.status !== "waiting") {
          throw new Error("This question is closed. Cancel the reply to send your draft as a new message.");
        }
        const questionId = replyQuestion.id;
        if (chat?.specialists?.some((agent) => agent.id === replyQuestion.agentId)) {
          await window.workstation.answerSpecialist(sessionId, questionId, text);
        } else if (replyQuestion.agentId) {
          await window.workstation.answerWorkflow(sessionId, questionId, text);
        } else {
          await window.workstation.answerProvider(sessionId, questionId, text);
        }
        setReply((current) => current === reply ? null : current);
        return true;
      }
      if (!recipient && conversation?.question) {
        throw new Error("Select Reply on the open question to answer it.");
      }
      if (!recipient && conversation?.status === "running") {
        throw new Error("The Orchestrator is responding. You can still mention a specialist.");
      }
      if (recipient?.workflowAgentId && sessionId) {
        if (files.length) throw new Error("Remove attachments before messaging this live workflow turn.");
        setState(await window.workstation.messageWorkflowAgent(sessionId, recipient.workflowAgentId, text));
        return true;
      }
      const attachments = await readChatFiles(files);
      let id = sessionId;
      if (!id) {
        const created = await window.workstation.createSession(projectId);
        id = created.activeSessionId;
      }
      if (!id) throw new Error("Could not create the chat.");
      setState(await (recipient
        ? window.workstation.sendToSpecialist(id, recipient.role, text, attachments, selection)
        : window.workstation.sendToProvider(id, text, attachments, selection)));
      return true;
    } catch (error) {
      notify(errorText(error));
      return false;
    } finally {
      setSending(false);
    }
  }
  async function addTerminal() {
    const scope = terminalScope.current;
    if (!scope || scope.projectId !== projectId || scope.sessionId !== sessionId) {
      notify("Choose a Git project first.");
      return;
    }
    const placement = pane.kind === "terminal" ? "main" : "sidebar";
    try {
      const record = await window.workstation.createTerminal(scope.projectId, scope.sessionId, placement);
      if (terminalScope.current !== scope) return;
      showTerminalAction(scope, record);
      await refreshTerminals(scope);
    } catch (error) {
      if (terminalScope.current === scope) notify(errorText(error));
    }
  }
  async function moveTerminal(id: string, placement: TerminalRecord["placement"]) {
    const scope = terminalScope.current;
    if (!scope || scope.projectId !== projectId || scope.sessionId !== sessionId) return;
    try {
      const record = await window.workstation.moveTerminal(id, placement);
      if (terminalScope.current !== scope) return;
      showTerminalAction(scope, record);
      await refreshTerminals(scope);
    } catch (error) {
      if (terminalScope.current === scope) notify(errorText(error));
    }
  }
  async function closeTerminal(id: string) {
    try {
      await window.workstation.closeTerminal(id);
      removeTerminal(id);
    } catch (error) {
      notify(errorText(error));
    }
  }
  function onResizeStart(event: PointerEvent<HTMLDivElement>) {
    resizeStart.current = { x: event.clientX, width: rightWidth };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function onResizeMove(event: PointerEvent<HTMLDivElement>) {
    if (!resizeStart.current) return;
    setRightWidth(
      Math.max(
        280,
        Math.min(
          520,
          resizeStart.current.width + resizeStart.current.x - event.clientX,
        ),
      ),
    );
  }

  if (!state) {
    return (
      <div className="workspace-loading" role="status">
        Opening local workspace…
      </div>
    );
  }

  return (
    <div
      className={`workstation ${rightOpen ? "" : "rail-collapsed"}`}
      id="workstation"
      style={{ "--rail-width": `${rightWidth}px` } as CSSProperties}
    >
      <div className="workspace-grid">
        <nav className="app-rail" aria-label="Primary navigation">
          <button
            className="app-rail-item active"
            aria-label="Projects"
            title="Projects"
            onClick={() => setPane({ kind: "chat" })}
          >
            ⌂
          </button>
          <button
            className="app-rail-item"
            aria-label="Chats"
            title="Chats"
            onClick={() => setPane({ kind: "chat" })}
          >
            ▢
          </button>
          <button
            className="app-rail-item"
            aria-label="Activity"
            title="Activity"
            onClick={() => setPane({ kind: "activity" })}
          >
            ◷
          </button>
          <span className="app-rail-rule" />
          <button
            className="app-rail-item"
            aria-label="Feature workflow"
            title="Feature workflow"
            onClick={() => setPane({ kind: "workflow" })}
          >
            ◇
          </button>
          <button
            className="app-rail-item"
            aria-label="Worktrees"
            title="Worktrees"
            onClick={() => setPane({ kind: "checkout" })}
          >
            ⑂
          </button>
          <button className="app-rail-item" aria-label="Open a new terminal" title="Open a new terminal"
            onClick={() => void addTerminal()}>
            ＋
          </button>
          <button className="app-rail-item" aria-label={rightOpen ? "Hide workspace panel" : "Show workspace panel"}
            title={rightOpen ? "Hide workspace panel" : "Show workspace panel"}
            aria-controls="workspace-rail" aria-expanded={rightOpen}
            onClick={() => setRightOpen((open) => !open)}>
            ◫
          </button>
          <button
            className="app-rail-item"
            aria-label="Settings"
            title="Settings"
            onClick={() =>
              notify("Use the theme switch in the sidebar header.")}
          >
            ⚙
          </button>
        </nav>

        <aside className="sidebar" aria-label="Projects and chat sessions">
          <div className="sidebar-header">
            <strong className="sidebar-app-button">
              Arc <span>⌄</span>
            </strong>
            <div className="sidebar-header-actions">
              <button
                className="theme-toggle"
                aria-label={`Switch to ${
                  theme === "dark" ? "light" : "dark"
                } theme`}
                aria-pressed={theme === "dark"}
                onClick={() => {
                  const next = theme === "dark" ? "light" : "dark";
                  localStorage.setItem("agent-workstation-theme", next);
                  setTheme(next);
                }}
              >
                {theme === "dark" ? "☼" : "☾"}
              </button>
            </div>
          </div>
          <div className="sidebar-scroll">
            <button className="sidebar-new-chat" onClick={() => void newChat()}>
              <span>✎</span> New chat
            </button>
            <div className="sidebar-section-head">
              <span>Projects</span>
              <button
                aria-label="Add project"
                onClick={() => void chooseProject()}
              >
                ＋
              </button>
            </div>
            {state.projects.length
              ? state.projects.map((item) => (
                <button
                  key={item.id}
                  className={`project-row ${
                    item.id === projectId ? "active" : ""
                  }`}
                  onClick={() => void selectProject(item.id)}
                  title={item.path}
                >
                  <span className="project-icon">
                    {item.name.slice(0, 1).toUpperCase()}
                  </span>
                  <span>{item.name}</span>
                  <span className="row-count">
                    {state.sessions.filter((chat) => chat.projectId === item.id)
                      .length}
                  </span>
                </button>
              ))
              : (
                <p className="sidebar-empty">
                  Choose a local folder to begin.
                </p>
              )}
            <button
              className={`project-row ${projectId === null ? "active" : ""}`}
              onClick={() => void selectProject(null)}
            >
              <span className="project-icon" aria-hidden="true">—</span>
              <span>No project</span>
              <span className="row-count">
                {state.sessions.filter((item) => item.projectId === null).length}
              </span>
            </button>
            <div className="sidebar-section-head sessions-head">
              <span>Chats</span>
              <button aria-label="New chat" onClick={() => void newChat()}>
                ＋
              </button>
            </div>
            {projectChats.length || search ? (
              <input
                className="session-search"
                aria-label="Search chats"
                placeholder="Search chats…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            ) : null}
            {projectChats.map((item) => (
              <button
                key={item.id}
                className={`session-row ${
                  item.id === sessionId ? "selected" : ""
                }`}
                onClick={() => void selectChat(item.id)}
              >
                <span
                  className={`session-dot ${
                    item.id === sessionId ? "active" : ""
                  }`}
                />
                <span>
                  {item.title}
                  <small>
                    {item.branchName ?? (item.projectId ? "Base folder" : "No project")} ·{" "}
                    {new Date(item.updatedAt).toLocaleDateString()}
                  </small>
                </span>
              </button>
            ))}
            {!projectChats.length && (
              <p className="sidebar-empty">{search ? "No matching chats." : "No chats yet."}</p>
            )}
          </div>
          <div className="sidebar-foot">
            <span className="foot-status">● Local workspace</span>
            <span>{project ? project.path : "No project selected"}</span>
            <button
              className="demo-states-trigger"
              onClick={onOpenDesignPreview}
            >
              Design preview ↗
            </button>
          </div>
        </aside>

        <main className="chat-pane paper-chat-pane" data-paper-view={pane.kind === "chat" || inspectingAgent ? "chat" : undefined} aria-label="Main workspace">
          <ChatReferences.Provider value={references}>
          {!inspectingAgent && <header className={pane.kind === "chat" ? "chat-header paper-shared-header" : "chat-header"}>
            {pane.kind === "chat" ? (
              <div className="paper-channel-title">
                <Hash className="paper-chat-icon" aria-hidden="true" />
                <h1>{chat?.title ?? "New chat"}</h1>
              </div>
            ) : (
            <div className="chat-title-line">
              <span className="chat-provider" title="Uses your signed-in Codex CLI">
                Codex
              </span>
              <span className="chat-title-divider">/</span>
              <h1>{chat?.title ?? "New chat"}</h1>
              <span className="chat-title-divider">/</span>
              <code
                className={`chat-branch ${gitStatus && !chat?.branchName ? "chat-git-status" : ""}`}
                title={branchLabel}
              >
                {branchLabel}
              </code>
            </div>
            )}
            <div className="pane-header-actions">
              {pane.kind === "chat" && chat?.projectId && (
                <select
                  aria-label="Shell command approvals"
                  title="Applies to new shell commands in this chat. Automatic commands run with your terminal permissions."
                  className="shell-approval-select composer-context-select"
                  value={chat.commandApprovalMode ?? "ask"}
                  onChange={(event) => {
                    const mode = event.target.value === "automatic" ? "automatic" : "ask";
                    void window.workstation.setCommandApprovalMode(chat.id, mode)
                      .then(setState).catch((error) => notify(errorText(error)));
                  }}
                >
                  <option value="ask">Ask before shell commands</option>
                  <option value="automatic">Run shell automatically</option>
                </select>
              )}
              {pane.kind === "chat" && headingStatus && (
                chat && workflowRunning ? (
                  <details className="paper-run-controls">
                    <summary aria-label={`${headingStatus.label}, run controls`}><ChatStatus tone={headingStatus.tone}>{headingStatus.label}</ChatStatus></summary>
                    <div className="paper-run-controls-menu">
                      <strong>Run controls</strong>
                      <p className="paper-chat-muted">Stopping interrupts current work and keeps the chat history.</p>
                      <button type="button" className="paper-chat-button" data-tone="danger"
                        onClick={() => void window.workstation.stopWorkflow(chat.id).then(setState)
                          .catch((error) => notify(errorText(error)))}>
                        Stop workflow
                      </button>
                    </div>
                  </details>
                ) : <ChatStatus tone={headingStatus.tone}>{headingStatus.label}</ChatStatus>
              )}
              {mainTerminals.length > 0 && pane.kind !== "terminal" && (
                <button
                  className="running-terminals-button"
                  onClick={() => {
                    setActiveTerminal(mainTerminals[0]!.id);
                    setPane({ kind: "terminal" });
                  }}
                >
                  {mainTerminals.length} {mainTerminals.length === 1 ? "terminal" : "terminals"} running
                </button>
              )}
            </div>
          </header>}

          <div className="workspace-chat-layout" hidden={pane.kind !== "chat"}>
          {emptyChat
            ? (
              <section className="scenario-view pane-view">
                <div className="new-chat-shell is-empty">
                  <div className="new-chat-center">
                    <h2 className="new-chat-welcome-title text-xl font-semibold text-foreground">
                      {project ? "What would you like to build?" : "What would you like to ask?"}
                    </h2>
                    <PromptInput
                      key={sessionId ?? "new"}
                      appearance="paper"
                      usageIndicator={usageIndicator}
                      onSubmit={sendMessage}
                      mentionOptions={mentions}
                      commandOptions={commands}
                      disabled={sending}
                      attachmentAccept={attachmentAccept}
                      placeholder={project ? "Describe the work…" : "Ask anything…"}
                      className="new-chat-prompt"
                      toolbar={
                        <>
                          {composerProvider}
                          <select
                            aria-label="Project"
                            title={project?.path ?? "No project"}
                            className="composer-context-select"
                            disabled={sending}
                            value={projectId ?? ""}
                            onChange={(event) =>
                              void configureChat(event.target.value || null, chatMode)}
                          >
                            <option value="">No project</option>
                            {state.projects.map((item) => (
                              <option key={item.id} value={item.id}>{item.name}</option>
                            ))}
                          </select>
                          <select
                            aria-label="Chat mode"
                            className="composer-context-select"
                            title="Auto can propose project changes. Ask is for questions and explanations."
                            disabled={sending}
                            value={chatMode}
                            onChange={(event) =>
                              void configureChat(projectId, event.target.value === "ask" ? "ask" : "auto")}
                          >
                            <option value="auto">Auto</option>
                            <option value="ask">Ask</option>
                          </select>
                        </>
                      }
                    />
                  </div>
                </div>
              </section>
            )
            : (
              <>
                <section className="main-view pane-view">
                  <Conversation className="live-conversation paper-chat-scroll">
                    <ConversationContent className="paper-chat-lane paper-chat-transcript">
                      {chat.messages.map((item) => {
                        if (item.command) return <ProjectCommandCard key={item.id} chat={chat} message={item} onState={setState} />;
                        if (item.workflow) {
                          const card = (
                            <WorkflowTranscriptItem
                              key={item.id}
                              message={item}
                              chat={chat}
                              gitState={project?.gitState}
                              onState={setState}
                              onAgent={(agentId) => setPane({ kind: "workflow", agentId })}
                              onDiff={() => void window.workstation.workflowDiff(chat.id)
                                .then((text) => setPane({ kind: "combined-diff", sessionId: chat.id, text }))
                                .catch((error) => notify(errorText(error)))}
                            />
                          );
                          const section = item.id === workflow?.reviewMessageId ? "verification-review"
                            : item.workflow.kind === "local_approval" && workflow && item.workflow.approvalId === workflow.checkApprovalId &&
                              chat.approvals?.some((item) => item.id === workflow.checkApprovalId && item.status === "pending")
                              ? "verification-approval" : undefined;
                          return section ? (
                            <div key={item.id} id={`${section}-${chat.id}`} tabIndex={-1} aria-label="Verification checks" className="verification-command-anchor">
                              {card}
                            </div>
                          ) : card;
                        }
                        const original = item.replyTo
                          ? chat.messages.find((message) => message.id === item.replyTo)
                          : undefined;
                        const workflowAuthor = item.agentId
                          ? workflow?.agents.find((agent) => agent.id === item.agentId)
                          : undefined;
                        const author = workflowAuthor ?? chat.specialists?.find((agent) => agent.id === item.agentId);
                        const recipient = chat.specialists?.find((agent) => agent.id === item.recipientId);
                        const workflowRecipient = workflow?.agents.find((agent) => agent.id === item.recipientId);
                        if (item.role === "system") return <ChatEvent key={item.id}>{item.text}</ChatEvent>;
                        const question = item.question;
                        const role = question?.speaker ?? author?.role ?? "orchestrator";
                        const target = recipient ?? workflowRecipient;
                        const selected = replyQuestion?.id === item.id;
                        const agentId = workflowAuthor?.id ?? workflowRecipient?.id ?? recipient?.id ?? author?.id;
                        const activityPane = workflowAuthor || workflowRecipient ? "workflow" : "specialist";
                        const edit = workflowAuthor?.activity?.find((event) =>
                          item.editActivityId ? event.id === item.editActivityId : event.title.startsWith("Edited "));
                        const failed = item.delivery?.status === "failed" || item.delivery?.status === "stopped";
                        const stateLabel = item.delivery?.status === "starting" ? "Starting specialist"
                          : item.delivery?.status === "queued" ? "Queued"
                          : failed ? item.delivery?.status === "failed" ? "Delivery failed" : "Stopped"
                          : undefined;
                        const content = (
                          <>
                            {original?.question && <div className="paper-chat-mention">Reply to {roleLabel(original.question.speaker ?? "orchestrator")}</div>}
                            {target && !original?.question && <span className="paper-chat-mention">@{specialistLabel(target.role)}{" "}</span>}
                            {item.role === "assistant" ? <AssistantMessage text={item.text} /> : item.text}
                            <MessageAttachments attachments={item.attachments} />
                          </>
                        );
                        const openActivity = () => {
                          if (agentId) setPane({ kind: activityPane, agentId });
                        };
                        return (
                          <ChatRow key={item.id} role={role} mine={item.role === "user"} at={item.createdAt}
                            card={Boolean(question || edit || (item.role === "assistant" && target) || failed)}
                            onActivity={author && !question && !edit ? openActivity : undefined}
                            status={stateLabel && !failed && <ChatStatus tone="active">{stateLabel}</ChatStatus>}>
                            {question ? (
                              <>
                                <div className="paper-chat-card-heading">
                                  <strong>Question for you</strong>
                                  <ChatStatus tone={question.status === "waiting" ? "warning" : question.status === "answered" ? "success" : "neutral"}>
                                    {question.status === "waiting" ? "Needs reply" : question.status === "answered" ? "Answered" : "Closed"}
                                  </ChatStatus>
                                </div>
                                <div>{content}</div>
                                {question.status === "waiting" && (
                                  <div className="paper-chat-actions">
                                    <button type="button" className="paper-chat-button"
                                      data-tone={selected ? "primary" : undefined}
                                      aria-label={`Reply to ${roleLabel(role)}`}
                                      aria-pressed={selected}
                                      onClick={() => setReply({ sessionId: chat.id, questionId: item.id })}>
                                      {selected ? "Replying…" : `Reply to ${roleLabel(role)}`}
                                    </button>
                                  </div>
                                )}
                              </>
                            ) : edit ? (
                              <>
                                <strong className="paper-chat-card-title">Changes made</strong>
                                <div>{content}</div>
                                <div className="paper-chat-actions">
                                  <button type="button" className="paper-chat-button" data-tone="primary" onClick={openActivity}>View activity</button>
                                  <button type="button" className="paper-chat-button" onClick={() =>
                                    setPane({ kind: "combined-diff", sessionId: chat.id, text: edit.output })}>View diff</button>
                                </div>
                              </>
                            ) : (
                              <>
                                <div>{content}</div>
                                {failed && (
                                  <>
                                    <div className="paper-chat-card-heading"><ChatStatus tone="danger">{stateLabel}</ChatStatus></div>
                                    {item.delivery?.detail && <small className="paper-chat-muted">{item.delivery.detail}</small>}
                                  </>
                                )}
                                {(failed || (agentId && !author)) && (
                                  <div className="paper-chat-actions">
                                    {failed && <button type="button" className="paper-chat-button"
                                      onClick={() => void window.workstation.retrySpecialistMessage(chat.id, item.id)
                                        .then(setState).catch((error) => notify(errorText(error)))}>
                                      Retry delivery
                                    </button>}
                                    {agentId && !author && <button type="button" className="paper-chat-button" onClick={openActivity}>View activity</button>}
                                  </div>
                                )}
                              </>
                            )}
                          </ChatRow>
                        );
                      })}
                      {providerBusy && streaming[chat.id] && <ChatRow><AssistantMessage text={streaming[chat.id]} /></ChatRow>}
                      {workflow && (workflow.review && !workflow.reviewMessageId ? (
                        <div id={`verification-actions-${chat.id}`} tabIndex={-1} aria-label="Verification checks" className="verification-command-anchor">
                          <WorkflowTranscriptActions chat={chat} gitState={project?.gitState} onState={setState} />
                        </div>
                      ) : (
                        <WorkflowTranscriptActions
                          key={chat.id}
                          chat={chat}
                          gitState={project?.gitState}
                          onState={setState}
                        />
                      ))}
                    </ConversationContent>
                  </Conversation>
                </section>
                <div className="component-composer paper-chat-composer">
                  {conversation && conversation.status !== "completed" && (
                    <div className="provider-turn-status" role="status">
                      <span>
                        {conversation.status === "waiting"
                          ? "Waiting for your answer"
                          : conversation.status === "running"
                          ? "Codex is responding"
                          : conversation.detail ||
                            `Turn ${conversation.status}`}
                      </span>
                      {providerBusy
                        ? (
                          <button
                            className="back-button"
                            onClick={() =>
                              void window.workstation.cancelProvider(chat.id)
                                .catch((error) => notify(errorText(error)))}
                          >
                            Stop
                          </button>
                        )
                        : (
                          <button
                            className="back-button"
                            onClick={() =>
                              void window.workstation.retryProvider(chat.id)
                                .then(setState).catch((error) =>
                                  notify(errorText(error))
                                )}
                          >
                            Retry turn
                          </button>
                        )}
                    </div>
                  )}
                  <PromptInput
                    key={chat.id}
                    appearance="paper"
                    usageIndicator={usageIndicator}
                    onSubmit={sendMessage}
                    mentionOptions={mentions}
                    commandOptions={commands}
                    disabled={sending}
                    inputRef={chatInput}
                    attachments={!replyQuestion}
                    attachmentAccept={attachmentAccept}
                    placeholder={replyQuestion
                      ? "Answer the question…"
                      : `Message #${chat.title.toLowerCase().trim().replace(/\s+/g, "-")}`}
                    replyContext={replyQuestion?.question && (
                      <div className="chat-reply-context">
                        <span>
                          <strong>Replying to {replyQuestion.question.speaker ? roleLabel(replyQuestion.question.speaker) : "Codex"}</strong>
                          <small>{replyQuestion.question.status === "waiting" ? <AssistantProse text={replyQuestion.text} /> : "Question closed"}</small>
                        </span>
                        <button
                          type="button"
                          className="back-button"
                          onClick={() => { setReply(null); chatInput.current?.focus(); }}
                        >
                          Cancel reply
                        </button>
                      </div>
                    )}
                    className="workstation-prompt-input"
                    toolbar={composerProvider}
                  />
                </div>
              </>
            )}
          </div>

          {pane.kind === "combined-diff" && (
            <section className="workflow-combined-diff file-view pane-view" aria-label="Combined changes">
              <div className="file-view-header">
                <button type="button" className="back-button" onClick={() => setPane({ kind: "chat" })}>← Main chat</button>
                <span className="agent-view-divider" />
                <strong>Combined changes</strong>
              </div>
              <pre className="workflow-combined-diff-content overflow-auto whitespace-pre px-6 py-5 text-sm" tabIndex={0}>
                {pane.text || "No combined changes for this revision."}
              </pre>
            </section>
          )}

          {pane.kind === "file" && (
            <section className="file-view pane-view">
              <div className="file-view-header">
                <button
                  className="back-button"
                  onClick={() => setPane(pane.back ?? { kind: "chat" })}
                >
                  {pane.back ? "← Agent activity" : "← Main chat"}
                </button>
                <span className="agent-view-divider" />
                <div className="file-heading">
                  <strong>{pane.path.split("/").at(-1)}</strong>
                  <span>{pane.path}</span>
                </div>
              </div>
              <div className="file-subbar">
                <span>
                  {file
                    ? `${file.size.toLocaleString()} bytes · updated ${
                      new Date(file.mtimeMs).toLocaleTimeString()
                    }`
                    : fileError || "Loading file…"}
                </span>
                <button
                  className="file-mode"
                  onClick={() => {
                    if (projectId) {
                      void window.workstation.readProjectFile(
                        projectId,
                        pane.path,
                      ).then(setFile).catch((error) =>
                        setFileError(errorText(error))
                      );
                    }
                  }}
                >
                  Refresh
                </button>
              </div>
              <div
                className="file-content"
                role="region"
                aria-label="Current file contents"
              >
                {file
                  ? <pre className="live-file-code">{file.content}</pre>
                  : (
                    <p className="file-empty-state">
                      {fileError || "Loading file…"}
                    </p>
                  )}
              </div>
            </section>
          )}

          {pane.kind === "terminal" && activeRecord && (
            <section className="terminal-view pane-view">
              <div className="main-terminal-bar">
                <button
                  className="terminal-chat-button"
                  onClick={() => setPane({ kind: "chat" })}
                >
                  ← Main chat
                </button>
                <div
                  className="main-terminal-tabs"
                  role="tablist"
                  aria-label="Project terminals"
                >
                  {mainTerminals.map((item) => (
                    <button
                      key={item.id}
                      role="tab"
                      className="main-terminal-tab"
                      aria-selected={activeRecord?.id === item.id}
                      onClick={() => setActiveTerminal(item.id)}
                    >
                      {item.title}
                    </button>
                  ))}
                </div>
                <button
                  className="terminal-move-button"
                  onClick={() => void moveTerminal(activeRecord.id, "sidebar")}
                >
                  Send to sidebar
                </button>
              </div>
              <div className="live-terminal-main">
                <div className="live-terminal-location">
                  User terminal · {activeRecord.cwd}
                </div>
                <TerminalSurface
                  key={activeRecord.id}
                  record={activeRecord}
                  theme={theme}
                  onError={notify}
                />
                <button
                  type="button"
                  className="live-terminal-close"
                  onClick={() => void closeTerminal(activeRecord.id)}
                >
                  End terminal
                </button>
              </div>
            </section>
          )}

          {pane.kind === "checkout" && (
            <CheckoutPane
              key={chat?.id}
              chat={chat}
              gitState={project?.gitState}
              onState={setState}
              onBack={() => setPane({ kind: "chat" })}
            />
          )}
          {pane.kind === "workflow" && (
            <WorkflowPane
              key={pane.agentId ?? chat?.id}
              chat={chat}
              gitState={project?.gitState}
              agentId={pane.agentId}
              onState={setState}
              onBack={() => setPane({ kind: "chat" })}
            />
          )}
          {pane.kind === "specialist" && chat && chat.specialists?.map((agent) =>
            agent.id === pane.agentId && (
              <SpecialistActivityPane key={agent.id} chat={chat} agent={agent} onState={setState}
                onBack={() => setPane({ kind: "chat" })} />
            )
          )}
          {pane.kind === "activity" && (
            <section className="activity-view pane-view">
              <div className="file-view-header">
                <button
                  className="back-button"
                  onClick={() => setPane({ kind: "chat" })}
                >
                  ← Main chat
                </button>
                <span className="agent-view-divider" />
                <strong>Session activity</strong>
              </div>
              <div className="activity-list">
                {chat?.audit.length
                  ? chat.audit.map((event) => (
                    <div className="activity-event" key={event.id}>
                      <time>{new Date(event.at).toLocaleString()}</time>
                      <strong>{event.action.replaceAll("_", " ")}</strong>
                      <span>{event.detail}</span>
                    </div>
                  ))
                  : <p>No activity in this chat yet.</p>}
              </div>
            </section>
          )}
          </ChatReferences.Provider>
        </main>

        <aside
          className="workspace-rail"
          id="workspace-rail"
          aria-label="Terminals, tasks, timeline, and project files"
          aria-hidden={!rightOpen}
        >
          <div
            className="rail-resizer"
            role="separator"
            tabIndex={rightOpen ? 0 : -1}
            aria-orientation="vertical"
            aria-label="Resize right panel"
            aria-valuemin={280}
            aria-valuemax={520}
            aria-valuenow={rightWidth}
            onPointerDown={onResizeStart}
            onPointerMove={onResizeMove}
            onPointerUp={() => {
              resizeStart.current = null;
            }}
            onPointerCancel={() => {
              resizeStart.current = null;
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                setRightWidth((width) =>
                  Math.max(
                    280,
                    Math.min(
                      520,
                      width + (event.key === "ArrowLeft" ? 20 : -20),
                    ),
                  )
                );
              }
            }}
          />
          <div className="rail-scroll">
            {sideTerminals.length > 0 && (
              <div className="side-terminals" aria-label="Terminals in sidebar">
                {sideTerminals.map((item) => (
                  <div className="side-terminal-card" key={item.id}>
                    <div className="side-terminal-heading">
                      <strong className="side-terminal-title">{item.title}</strong>
                      <div className="side-terminal-actions">
                        <button
                          type="button"
                          className="side-terminal-move"
                          onClick={() => void moveTerminal(item.id, "main")}
                        >
                          Send to main pane
                        </button>
                        <button
                          type="button"
                          className="side-terminal-end"
                          aria-label={`End terminal, ${item.title}`}
                          onClick={() => void closeTerminal(item.id)}
                        >
                          End terminal
                        </button>
                      </div>
                    </div>
                    <div className="side-terminal-location">{item.cwd}</div>
                    <TerminalSurface
                      record={item}
                      compact
                      theme={theme}
                      onError={notify}
                    />
                  </div>
                ))}
              </div>
            )}
            <section
              className="rail-section tasks-section"
              aria-labelledby="tasks-title"
            >
              <div className="section-heading">
                <h2 id="tasks-title">Tasks</h2>
                <span>Orchestrator</span>
              </div>
              {chat?.tasks.length
                ? (
                  <ol className="task-list">
                    {chat.tasks.map((task) => (
                      <li
                        key={task.id}
                        className={`task-item ${
                          task.status === "completed"
                            ? "done"
                            : task.status === "running"
                            ? "active"
                            : task.status
                        }`}
                      >
                        <span className="task-mark">
                          {task.status === "completed"
                            ? "✓"
                            : task.status === "running"
                            ? "·"
                            : task.status === "blocked"
                            ? "!"
                            : ""}
                        </span>
                        <span>
                          {task.title}
                          {task.integration?.detail
                            ? ` · ${task.integration.detail}`
                            : ""}
                        </span>
                      </li>
                    ))}
                  </ol>
                )
                : (
                  <p className="rail-empty-state">
                    Tasks appear when the orchestrator creates a plan.
                  </p>
                )}
            </section>
            <section
              className="rail-section timeline-section"
              aria-labelledby="timeline-title"
            >
              <div className="section-heading">
                <h2 id="timeline-title">Timeline</h2>
                <span>
                  {workflow?.stage.replaceAll("_", " ") ?? "Not started"}
                </span>
              </div>
              <div className="timeline-list">
                {workflowStages.map((stage, index) => (
                  (workflow?.direct || gitStatus) && stage === "Integration" ? null :
                  <div
                    key={stage}
                    className={`timeline-row ${
                      stageIndex === index
                        ? "current"
                        : stageIndex > index || workflow?.report
                        ? "finished"
                        : "future"
                    } ${index === 4 ? "last" : ""}`}
                  >
                    <span className="timeline-track">
                      <i className="timeline-node" />
                    </span>
                    <div className="timeline-body">
                      <strong>{stage}</strong>
                      <div className="agent-stack">
                        {workflow?.agents.filter((agent) =>
                          agentStage[agent.role] === stage
                        ).map((agent) => (
                          <button
                            className="agent-chip"
                            key={agent.id}
                            aria-label={`${
                              roleLabel(agent.role)
                            } · ${agent.task} · ${agent.status}`}
                            onClick={() =>
                              setPane({ kind: "workflow", agentId: agent.id })}
                          >
                            {roleLabel(agent.role)} · {agent.status}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>
            <section
              className="rail-section changes-section"
              aria-labelledby="changes-title"
            >
              <div className="section-heading">
                <h2 id="changes-title">Changed files</h2>
              </div>
              {workflow?.changedFiles.length
                ? (
                  <div className="workflow-files">
                    {workflow.changedFiles.map((file) => (
                      <button
                        className="change-file"
                        key={file.path}
                        onClick={() => {
                          setFile(null);
                          setPane({ kind: "file", path: file.path });
                        }}
                      >
                        <span className="change-file-name">{file.path}</span>
                        <span>+{file.added ?? "–"} −{file.removed ?? "–"}</span>
                      </button>
                    ))}
                  </div>
                )
                : <p className="rail-empty-state">No file changes.</p>}
            </section>
            <section
              className="rail-section files-section"
              aria-labelledby="files-title"
            >
              <div className="section-heading">
                <h2 id="files-title">Files</h2>
                <span className="tree-root">
                  {project?.name ?? "No project"}
                </span>
              </div>
              {project
                ? (
                  <>
                    <FileTree
                      key={project.id}
                      tree={tree?.tree ?? []}
                      defaultExpanded={["src", "app"]}
                      selected={pane.kind === "file" ? pane.path : undefined}
                      onSelect={(path) => {
                        setFile(null);
                        setPane({ kind: "file", path });
                      }}
                      className="project-file-tree"
                    />
                    {tree?.truncated && (
                      <p className="rail-empty-state">
                        Showing the first 1,200 entries. Narrow the project
                        folder to browse more.
                      </p>
                    )}
                    <button
                      className="text-action"
                      onClick={() => {
                        if (projectId) {
                          void window.workstation.listProjectFiles(projectId)
                            .then(setTree).catch((error) =>
                              notify(errorText(error))
                            );
                        }
                      }}
                    >
                      Refresh files
                    </button>
                  </>
                )
                : (
                  <p className="rail-empty-state">
                    Choose a project to browse files.
                  </p>
                )}
            </section>
          </div>
        </aside>
      </div>
      {notice && <div className="toast visible" role="status">{notice}</div>}
    </div>
  );
}
