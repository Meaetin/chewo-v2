import { useEffect, useRef, useState } from "react";
import type { CSSProperties, PointerEvent } from "react";
import { Badge } from "./registry/cuelark/ui/badge";
import {
  Conversation,
  ConversationContent,
} from "./registry/cuelark/ui/conversation";
import { FileTree } from "./registry/cuelark/ui/file-tree";
import { Message, MessageContent } from "./registry/cuelark/ui/message";
import { ModelSelector } from "./registry/cuelark/ui/model-selector";
import { PromptInput } from "./registry/cuelark/ui/prompt-input";
import { TerminalSurface } from "./TerminalSurface";
import { CheckoutPane } from "./CheckoutPane";
import { roleLabel, WorkflowPane } from "./WorkflowPane";
import type {
  ProjectFile,
  ProjectTree,
  TerminalRecord,
  WorkspaceState,
  WorkstationSession,
} from "./shared/contracts";

type Theme = "light" | "dark";
type Pane =
  | { kind: "chat" }
  | { kind: "file"; path: string }
  | {
    kind: "terminal";
  }
  | { kind: "activity" }
  | { kind: "checkout" }
  | { kind: "workflow"; agentId?: string };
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
const models = [
  { id: "codex", name: "Codex", provider: "OpenAI" },
  {
    id: "claude",
    name: "Claude",
    provider: "Anthropic",
    tags: ["Unavailable"],
    disabled: true,
  },
];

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

export function WorkspaceApp(
  { onOpenDesignPreview }: { onOpenDesignPreview: () => void },
) {
  const [state, setState] = useState<WorkspaceState | null>(null);
  const [pane, setPane] = useState<Pane>({ kind: "chat" });
  const [theme, setTheme] = useState<Theme>(currentTheme);
  const [rightOpen, setRightOpen] = useState(true);
  const [rightWidth, setRightWidth] = useState(330);
  const [layoutLoaded, setLayoutLoaded] = useState(false);
  const [tree, setTree] = useState<ProjectTree | null>(null);
  const [file, setFile] = useState<ProjectFile | null>(null);
  const [fileError, setFileError] = useState("");
  const [terminals, setTerminals] = useState<TerminalRecord[]>([]);
  const [activeTerminal, setActiveTerminal] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [sending, setSending] = useState(false);
  const [streaming, setStreaming] = useState<Record<string, string>>({});
  const [search, setSearch] = useState("");
  const resizeStart = useRef<{ x: number; width: number } | null>(null);
  const noticeTimer = useRef<number | undefined>(undefined);

  const project = state?.projects.find((item) =>
    item.id === state.activeProjectId
  );
  const chat = state?.sessions.find((item) =>
    item.id === state.activeSessionId
  );
  const projectId = project?.id ?? null;
  const sessionId = chat?.id ?? null;
  const conversation = chat?.conversation;
  const workflow = chat?.workflow;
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
  const mainTerminals = terminals.filter((item) => item.placement === "main");
  const sideTerminals = terminals.filter((item) =>
    item.placement === "sidebar"
  );
  const activeRecord =
    mainTerminals.find((item) => item.id === activeTerminal) ??
      mainTerminals[0];
  const emptyChat = !chat || (!chat.messages.length && !workflow);
  const chatMode = chat?.mode ?? "auto";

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
    if (!projectId) {
      setTree(null);
      return;
    }
    let cancelled = false;
    const refresh = () =>
      void window.workstation.listProjectFiles(projectId).then((result) => {
        if (!cancelled) setTree(result);
      }).catch((error) => {
        if (!cancelled) notify(errorText(error));
      });
    refresh();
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

  useEffect(() => {
    if (!projectId) {
      setTerminals([]);
      return;
    }
    let cancelled = false;
    void window.workstation.listTerminals(projectId, sessionId).then(
      (records) => {
        if (!cancelled) setTerminals(records);
      },
    ).catch((error) => notify(errorText(error)));
    return () => {
      cancelled = true;
    };
  }, [projectId, sessionId]);
  useEffect(() => {
    const offData = window.workstation.onTerminalData(({ id, data }) => {
      setTerminals((current) =>
        current.map((item) =>
          item.id === id
            ? { ...item, history: (item.history + data).slice(-(256 * 1024)) }
            : item
        )
      );
    });
    const offExit = window.workstation.onTerminalExit(
      ({ id, endedAt, endReason, exitCode }) => {
        setTerminals((current) =>
          current.map((item) =>
            item.id === id ? { ...item, endedAt, endReason, exitCode } : item
          )
        );
      },
    );
    const offError = window.workstation.onTerminalError(({ message }) =>
      notify(message)
    );
    return () => {
      offData();
      offExit();
      offError();
    };
  }, []);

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
  async function sendMessage({ text }: { text: string; files: File[] }) {
    if (sending) return;
    setSending(true);
    try {
      if (sessionId && conversation?.question) {
        await window.workstation.answerProvider(
          sessionId,
          conversation.question.id,
          text,
        );
        return;
      }
      if (sessionId && workflow?.question) {
        await window.workstation.answerWorkflow(sessionId, workflow.question.id, text);
        return;
      }
      let id = sessionId;
      if (!id) {
        const created = await window.workstation.createSession(projectId);
        id = created.activeSessionId;
      }
      if (!id) throw new Error("Could not create the chat.");
      setState(await window.workstation.sendToProvider(id, text));
    } catch (error) {
      notify(errorText(error));
    } finally {
      setSending(false);
    }
  }
  async function addTerminal() {
    if (!projectId) {
      notify("Choose a Git project first.");
      return;
    }
    const placement = pane.kind === "terminal" ? "main" : "sidebar";
    try {
      const record = await window.workstation.createTerminal(
        projectId,
        sessionId,
        placement,
      );
      setTerminals(
        await window.workstation.listTerminals(projectId, sessionId),
      );
      setActiveTerminal(record.id);
      if (placement === "main") setPane({ kind: "terminal" });
      else setRightOpen(true);
    } catch (error) {
      notify(errorText(error));
    }
  }
  async function moveTerminal(
    id: string,
    placement: TerminalRecord["placement"],
  ) {
    try {
      const moved = await window.workstation.moveTerminal(id, placement);
      setTerminals((current) =>
        current.map((item) => item.id === id ? moved : item)
      );
      if (placement === "main") {
        setActiveTerminal(id);
        setPane({ kind: "terminal" });
      } else {
        setRightOpen(true);
        setActiveTerminal(
          mainTerminals.find((item) => item.id !== id)?.id ?? null,
        );
        if (pane.kind === "terminal" && mainTerminals.length <= 1) {
          setPane({ kind: "chat" });
        }
      }
    } catch (error) {
      notify(errorText(error));
    }
  }
  async function closeTerminal(id: string) {
    try {
      await window.workstation.closeTerminal(id);
      if (projectId) {
        setTerminals(
          await window.workstation.listTerminals(projectId, sessionId),
        );
      }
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

        <main className="chat-pane" aria-label="Main workspace">
          <header className="chat-header">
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
            <div className="pane-header-actions">
              {mainTerminals.length > 0 && pane.kind !== "terminal" && (
                <button
                  className="running-terminals-button"
                  onClick={() => {
                    setActiveTerminal(mainTerminals[0]!.id);
                    setPane({ kind: "terminal" });
                  }}
                >
                  {mainTerminals.filter((item) => !item.endedAt).length
                    ? `${
                      mainTerminals.filter((item) => !item.endedAt).length
                    } ${
                      mainTerminals.filter((item) => !item.endedAt).length === 1
                        ? "terminal"
                        : "terminals"
                    } running`
                    : `${mainTerminals.length} terminal ${
                      mainTerminals.length === 1 ? "history" : "histories"
                    }`}
                </button>
              )}
              <button
                className="new-terminal-button"
                aria-label="Open a new terminal"
                title="Open a new terminal"
                onClick={() => void addTerminal()}
              >
                ＋
              </button>
              <button
                className="rail-toggle"
                aria-label={rightOpen
                  ? "Hide workspace panel"
                  : "Show workspace panel"}
                aria-controls="workspace-rail"
                aria-expanded={rightOpen}
                onClick={() => setRightOpen((open) => !open)}
              >
                ◫
              </button>
            </div>
          </header>

          {pane.kind === "chat" && (emptyChat
            ? (
              <section className="scenario-view pane-view">
                <div className="new-chat-shell is-empty">
                  <div className="new-chat-center">
                    <h2 className="new-chat-welcome-title text-xl font-semibold text-foreground">
                      {project ? "What would you like to build?" : "What would you like to ask?"}
                    </h2>
                    <PromptInput
                      onSubmit={sendMessage}
                      disabled={sending}
                      attachments={false}
                      placeholder={project ? "Describe the work…" : "Ask anything…"}
                      className="new-chat-prompt"
                      toolbar={
                        <>
                          <ModelSelector
                            models={models}
                            value="codex"
                            className="new-chat-model-selector"
                          />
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
                          <Badge
                            variant="outline"
                            size="sm"
                            className="live-context-badge"
                            title="Provider usage is not available yet"
                          >
                            Context unavailable
                          </Badge>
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
                  <Conversation className="live-conversation">
                    <ConversationContent className="live-conversation-content">
                      {chat.messages.map((item) => (
                        <Message
                          key={item.id}
                          from={item.role === "user" ? "user" : "assistant"}
                          className={item.role === "user"
                            ? "live-user-message"
                            : "live-agent-message"}
                        >
                          <MessageContent
                            className={item.role === "user"
                              ? "live-user-content"
                              : "live-agent-content"}
                          >
                            {item.question && (
                              <strong className="chat-question-label">
                                {item.question.speaker ? roleLabel(item.question.speaker) : "Codex"} asks
                                {item.question.status === "answered" && " · Answered"}
                                {item.question.status === "closed" && " · Closed"}
                              </strong>
                            )}
                            {item.text}
                          </MessageContent>
                        </Message>
                      ))}
                      {providerBusy && streaming[chat.id] && (
                        <Message
                          from="assistant"
                          className="live-agent-message"
                        >
                          <MessageContent className="live-agent-content">
                            {streaming[chat.id]}
                          </MessageContent>
                        </Message>
                      )}
                      {workflow && (
                        <WorkflowPane
                          key={chat.id}
                          chat={chat}
                          gitState={project?.gitState}
                          embedded
                          onBack={() => setPane({ kind: "chat" })}
                          onState={setState}
                        />
                      )}
                    </ConversationContent>
                  </Conversation>
                </section>
                <div className="component-composer">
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
                    onSubmit={sendMessage}
                    disabled={sending || conversation?.status === "running"}
                    attachments={false}
                    placeholder={conversation?.question || workflow?.question
                      ? "Answer the question…"
                      : project ? "Message the orchestrator…" : "Message Codex…"}
                    className="workstation-prompt-input"
                    toolbar={<span className="composer-context-label">{project?.name ?? "No project"}</span>}
                  />
                </div>
              </>
            ))}

          {pane.kind === "file" && (
            <section className="file-view pane-view">
              <div className="file-view-header">
                <button
                  className="back-button"
                  onClick={() => setPane({ kind: "chat" })}
                >
                  ← Main chat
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

          {pane.kind === "terminal" && (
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
                      {item.endedAt ? " · ended" : ""}
                    </button>
                  ))}
                </div>
                {activeRecord && (
                  <button
                    className="terminal-move-button"
                    onClick={() =>
                      void moveTerminal(activeRecord.id, "sidebar")}
                  >
                    Send to sidebar
                  </button>
                )}
              </div>
              {activeRecord
                ? (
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
                      className="live-terminal-close"
                      onClick={() => void closeTerminal(activeRecord.id)}
                      disabled={!!activeRecord.endedAt}
                    >
                      End terminal
                    </button>
                  </div>
                )
                : (
                  <div className="file-empty-state">
                    No terminal in the main pane.
                  </div>
                )}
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
              key={chat?.id}
              chat={chat}
              gitState={project?.gitState}
              agentId={pane.agentId}
              onState={setState}
              onBack={() => setPane({ kind: "chat" })}
            />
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
                      <strong>
                        {item.title}
                        {item.endedAt ? " · ended" : ""}
                      </strong>
                      <button
                        className="side-terminal-move"
                        onClick={() =>
                          void moveTerminal(item.id, "main")}
                      >
                        Send to main pane
                      </button>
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
                        <span title={task.checkout?.branch}>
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
