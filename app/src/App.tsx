import { useEffect, useRef, useState } from "react";
import type { CSSProperties, PointerEvent } from "react";
import { FileTree } from "./registry/cuelark/ui/file-tree";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "./registry/cuelark/ui/popover";
import { PromptInput } from "./registry/cuelark/ui/prompt-input";
import { NewChat, ScenarioContent } from "./ScenarioContent";
import {
  baseProjectFiles,
  changedFiles,
  fixtures,
  projectFiles,
  stages,
} from "./fixtures";
import type { ScenarioKey } from "./fixtures";

type Pane = { kind: "chat" } | { kind: "agent"; id: string } | {
  kind: "file";
  path: string;
} | { kind: "terminal" };
type Terminal = { id: number; placement: "sidebar" | "main" };
type Theme = "light" | "dark";
const scenarioKeys: ScenarioKey[] = [
  "newChat",
  "execution",
  "approval",
  "verification",
  "failure",
  "preview",
];
const agentNames: Record<string, string> = {
  orchestrator: "Orchestrator",
  ux: "Product & UX",
  web: "Web developer",
  backend: "Backend developer",
  reviewer: "Code reviewer",
  qa: "Test and QA",
};

function initialTheme(): Theme {
  const stored = localStorage.getItem("agent-workstation-theme");
  if (stored === "light" || stored === "dark") return stored;
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

function UserMessage({ text }: { text: string }) {
  return (
    <article className="chat-message mine">
      <div className="message-content">
        <div className="message-text">{text}</div>
      </div>
    </article>
  );
}

function AssistantMessage({ children }: { children: React.ReactNode }) {
  return (
    <article className="chat-message theirs">
      <div className="message-content">
        <div className="speaker-line">
          <strong>Orchestrator</strong>
        </div>
        <p>{children}</p>
      </div>
    </article>
  );
}

export function App({ onBackToWorkspace }: { onBackToWorkspace?: () => void }) {
  const [scenario, setScenario] = useState<ScenarioKey>("newChat");
  const [pane, setPane] = useState<Pane>({ kind: "chat" });
  const [rightOpen, setRightOpen] = useState(true);
  const [rightWidth, setRightWidth] = useState(330);
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [messages, setMessages] = useState<
    Partial<Record<ScenarioKey, string[]>>
  >({});
  const [agentMessages, setAgentMessages] = useState<Record<string, string[]>>(
    {},
  );
  const [terminals, setTerminals] = useState<Terminal[]>([]);
  const [activeTerminal, setActiveTerminal] = useState<number | null>(null);
  const [fileMode, setFileMode] = useState<"current" | "changes">("current");
  const [notice, setNotice] = useState("");
  const [demoOpen, setDemoOpen] = useState(false);
  const resizeStart = useRef<{ x: number; width: number } | null>(null);
  const noticeTimer = useRef<number | undefined>(undefined);
  const fixture = fixtures[scenario];
  const newChat = scenario === "newChat";

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);
  useEffect(() => {
    window.workstation.signalReady();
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

  function notify(text: string) {
    setNotice(text);
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(""), 3500);
  }
  function selectScenario(key: ScenarioKey) {
    setScenario(key);
    setPane({ kind: "chat" });
    setDemoOpen(false);
  }
  function sendMessage({ text, files }: { text: string; files: File[] }) {
    const content = files.length
      ? `${text}${text ? "\n" : ""}Attachments: ${
        files.map((file) => file.name).join(", ")
      }`
      : text;
    setMessages((current) => ({
      ...current,
      [scenario]: [...(current[scenario] ?? []), content],
    }));
    notify("Demo message saved locally. No agent was contacted.");
  }
  function sendAgentMessage({ text, files }: { text: string; files: File[] }) {
    if (pane.kind !== "agent") return;
    const content = files.length
      ? `${text}${text ? "\n" : ""}Attachments: ${
        files.map((file) => file.name).join(", ")
      }`
      : text;
    const id = pane.id;
    setAgentMessages((current) => ({
      ...current,
      [id]: [...(current[id] ?? []), content],
    }));
    notify("Demo message saved locally. No agent was contacted.");
  }
  function addTerminal() {
    const next = Math.max(0, ...terminals.map((item) => item.id)) + 1;
    const placement = pane.kind === "terminal" ? "main" : "sidebar";
    setTerminals((current) => [...current, { id: next, placement }]);
    setActiveTerminal(next);
    if (placement === "sidebar") setRightOpen(true);
  }
  function moveTerminal(id: number, placement: Terminal["placement"]) {
    setTerminals((current) =>
      current.map((item) => item.id === id ? { ...item, placement } : item)
    );
    if (placement === "main") {
      setActiveTerminal(id);
      setPane({ kind: "terminal" });
    } else {
      const remaining = terminals.find((item) =>
        item.placement === "main" && item.id !== id
      );
      if (remaining) setActiveTerminal(remaining.id);
      else {
        setActiveTerminal(null);
        setPane({ kind: "chat" });
      }
      setRightOpen(true);
    }
  }
  function openTerminals() {
    const first = terminals.find((item) => item.placement === "main");
    if (first) {
      setActiveTerminal(first.id);
      setPane({ kind: "terminal" });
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
  const mainTerminals = terminals.filter((item) => item.placement === "main");
  const sidebarTerminals = terminals.filter((item) =>
    item.placement === "sidebar"
  );
  const selectedFile = pane.kind === "file"
    ? changedFiles.find((file) => file.path === pane.path)
    : undefined;
  const selectedName = pane.kind === "agent"
    ? agentNames[pane.id] ?? pane.id
    : "Orchestrator";

  return (
    <div
      className={`workstation ${rightOpen ? "" : "rail-collapsed"}`}
      id="workstation"
      data-review-scenario={scenario}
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
            onClick={() => notify("Activity is available in a later phase.")}
          >
            ◷
          </button>
          <span className="app-rail-rule" />
          <button
            className="app-rail-item"
            aria-label="Worktrees"
            title="Worktrees"
            onClick={() =>
              notify("Worktree management is available in a later phase.")}
          >
            ⑂
          </button>
          <button
            className="app-rail-item"
            aria-label="Settings"
            title="Settings"
            onClick={() => notify("Settings are available in a later phase.")}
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
                title={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
                onClick={() => {
                  const next = theme === "dark" ? "light" : "dark";
                  localStorage.setItem("agent-workstation-theme", next);
                  setTheme(next);
                }}
              >
                <span aria-hidden="true">{theme === "dark" ? "☼" : "☾"}</span>
              </button>
              <button
                className="sidebar-search"
                aria-label="Search sessions"
                onClick={() =>
                  notify("Session search is available in a later phase.")}
              >
                ⌕
              </button>
            </div>
          </div>
          <div className="sidebar-scroll">
            <button
              className="sidebar-new-chat"
              onClick={() => selectScenario("newChat")}
            >
              <span>✎</span> New chat
            </button>
            <div className="sidebar-section-head">
              <span>Projects</span>
              <button
                aria-label="Add project"
                onClick={() =>
                  notify("Project picker is available in a later phase.")}
              >
                ＋
              </button>
            </div>
            <button
              className="project-row active"
              onClick={() => setPane({ kind: "chat" })}
            >
              <span className="project-icon">A</span>
              <span>Acme storefront</span>
              <span className="row-count">3</span>
            </button>
            <button
              className="project-row"
              onClick={() =>
                notify("Project switching is available in a later phase.")}
            >
              <span className="project-icon other">I</span>
              <span>Internal tools</span>
              <span className="row-count">1</span>
            </button>
            <div className="sidebar-section-head sessions-head">
              <span>Chats</span>
              <button
                aria-label="New chat"
                onClick={() => selectScenario("newChat")}
              >
                ＋
              </button>
            </div>
            <button
              className={`session-row ${newChat ? "" : "selected"}`}
              onClick={() => selectScenario("execution")}
            >
              <span className={`session-dot ${newChat ? "" : "active"}`} />
              <span>
                Button and API update<small>
                  {newChat ? "Demo session" : `${fixture.phase} · now`}
                </small>
              </span>
            </button>
            <button
              className="session-row"
              onClick={() => notify("This is a fixture session.")}
            >
              <span className="session-dot" />
              <span>
                Checkout error state<small>Yesterday</small>
              </span>
            </button>
            <button
              className="session-row"
              onClick={() => notify("This is a fixture session.")}
            >
              <span className="session-dot" />
              <span>
                Product page polish<small>Monday</small>
              </span>
            </button>
          </div>
          <div className="sidebar-foot">
            <span className="foot-status">● Local demo project</span>
            {onBackToWorkspace && (
              <button
                className="demo-states-trigger"
                onClick={onBackToWorkspace}
              >
                ← Back to workspace
              </button>
            )}
            <Popover open={demoOpen} onOpenChange={setDemoOpen}>
              <PopoverTrigger asChild>
                <button
                  className="demo-states-trigger"
                  aria-label="Choose demo state"
                >
                  Demo states · {fixture.label} ▾
                </button>
              </PopoverTrigger>
              <PopoverContent
                align="start"
                side="top"
                className="demo-states-popover w-48 p-1"
              >
                <div className="demo-states-list">
                  {scenarioKeys.map((key) => (
                    <button
                      key={key}
                      className={scenario === key ? "selected" : ""}
                      onClick={() => selectScenario(key)}
                    >
                      {fixtures[key].label}
                    </button>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </aside>

        <main className="chat-pane" aria-label="Main workspace">
          <header className="chat-header">
            <div className="chat-title-line">
              <span className="chat-provider">Codex</span>
              <span className="chat-title-divider">/</span>
              <h1>{newChat ? "New chat" : "Button and API update"}</h1>
              <span className="chat-title-divider">/</span>
              <code
                className="chat-branch"
                title={newChat ? "Base folder" : "feature/button-api"}
              >
                {newChat ? "Base folder" : "feature/button-api"}
              </code>
            </div>
            <div className="pane-header-actions">
              {mainTerminals.length > 0 && pane.kind !== "terminal" && (
                <button
                  className="running-terminals-button"
                  onClick={openTerminals}
                >
                  {mainTerminals.length}{" "}
                  {mainTerminals.length === 1 ? "terminal" : "terminals"}{" "}
                  running
                </button>
              )}
              <button
                className="new-terminal-button"
                onClick={addTerminal}
                aria-label="Open a new terminal"
                title="Open a new terminal"
              >
                ＋
              </button>
              <button
                className="rail-toggle"
                onClick={() => setRightOpen((open) => !open)}
                aria-label={rightOpen
                  ? "Hide workspace panel"
                  : "Show workspace panel"}
                aria-controls="workspace-rail"
                aria-expanded={rightOpen}
                title="Toggle workspace panel"
              >
                ◫
              </button>
            </div>
          </header>

          {pane.kind === "chat" && (
            <>
              {newChat
                ? (
                  <section
                    className="scenario-view pane-view"
                    aria-label="New chat"
                  >
                    <NewChat
                      messages={messages.newChat ?? []}
                      onSend={sendMessage}
                    />
                  </section>
                )
                : scenario === "execution"
                ? (
                  <section className="main-view pane-view">
                    <div className="chat-scroll">
                      <div className="day-marker">Today</div>
                      <UserMessage text="Update the primary button so it saves the selected plan and shows a clear success state. Change the API if the current response is insufficient." />
                      <AssistantMessage>
                        I’ll settle the response contract, then run the
                        interface and API work in separate worktrees. I’ll bring
                        the changes together for review.
                      </AssistantMessage>
                      <div className="compact-event">
                        <span className="event-glyph">✓</span>
                        <span>
                          <strong>Plan agreed</strong>{" "}
                          · 2 implementation tasks · shared API contract
                        </span>
                      </div>
                      <AssistantMessage>
                        Web and Backend are running. I’ll integrate their
                        changes, run the checks, and show you the combined diff
                        before a PR is opened.
                      </AssistantMessage>
                      <div className="compact-event contract">
                        <span className="event-glyph">◇</span>
                        <span>
                          <strong>Contract</strong>{" "}
                          <code>POST /api/plans/select</code> →{" "}
                          <code>{"{ planId, status, savedAt }"}</code>
                        </span>
                      </div>
                      {(messages.execution ?? []).map((text, index) => (
                        <UserMessage key={index} text={text} />
                      ))}
                    </div>
                  </section>
                )
                : (
                  <section
                    className="scenario-view pane-view"
                    aria-label={`${fixture.label} demo state`}
                  >
                    <div className="scenario-chat-scroll chat-scroll">
                      <ScenarioContent
                        scenario={scenario}
                        messages={messages[scenario] ?? []}
                        onNotify={notify}
                        onOpenAgent={(id) => setPane({ kind: "agent", id })}
                      />
                    </div>
                  </section>
                )}
              {!newChat && (
                <div className="component-composer">
                  <PromptInput
                    onSubmit={sendMessage}
                    placeholder="Message the orchestrator…"
                    className="workstation-prompt-input"
                  />
                </div>
              )}
            </>
          )}

          {pane.kind === "agent" && (
            <section
              className="agent-view pane-view"
              aria-label={`${selectedName} conversation`}
            >
              <div className="agent-view-header">
                <button
                  className="back-button"
                  onClick={() => setPane({ kind: "chat" })}
                >
                  <span aria-hidden="true">←</span> Main chat
                </button>
                <span className="agent-view-divider" />
                <strong>{selectedName}</strong>
                <span className="agent-view-state">
                  <span className="pulse-dot" /> Demo activity
                </span>
              </div>
              <div className="agent-task-strip">
                <div>
                  <span>Assigned task</span>
                  <strong>
                    {pane.id === "backend"
                      ? "Update the selection endpoint"
                      : pane.id === "web"
                      ? "Build the button interaction"
                      : "Review the session work"}
                  </strong>
                </div>
                <div>
                  <span>Worktree</span>
                  <code>
                    {pane.id === "backend"
                      ? "task/backend-selection"
                      : "task/web-button-state"}
                  </code>
                </div>
              </div>
              <div className="agent-chat-scroll">
                <AssistantMessage>
                  {selectedName}{" "}
                  is shown here as a fixture. Agent execution begins in a later
                  phase.
                </AssistantMessage>
                {(agentMessages[pane.id] ?? []).map((text, index) => (
                  <UserMessage key={index} text={text} />
                ))}
              </div>
              <div className="component-composer">
                <PromptInput
                  onSubmit={sendAgentMessage}
                  placeholder="Ask this agent through the orchestrator…"
                  className="workstation-prompt-input"
                />
              </div>
            </section>
          )}

          {pane.kind === "file" && (
            <section className="file-view pane-view" aria-label="File viewer">
              <div className="file-view-header">
                <button
                  className="back-button"
                  onClick={() =>
                    setPane({ kind: "chat" })}
                >
                  <span aria-hidden="true">←</span> Main chat
                </button>
                <span className="agent-view-divider" />
                <div className="file-heading">
                  <strong>{pane.path.split("/").at(-1)}</strong>
                  <span>{pane.path}</span>
                </div>
                {selectedFile && (
                  <span className="file-change-count">
                    +{selectedFile.added} −{selectedFile.removed}
                  </span>
                )}
              </div>
              <div className="file-subbar">
                <span>Demo session worktree · excerpt</span>
                <div>
                  <button
                    className={`file-mode ${
                      fileMode === "current" ? "active" : ""
                    }`}
                    aria-pressed={fileMode === "current"}
                    onClick={() =>
                      setFileMode("current")}
                  >
                    Current file
                  </button>
                  <button
                    className={`file-mode ${
                      fileMode === "changes" ? "active" : ""
                    }`}
                    aria-pressed={fileMode === "changes"}
                    onClick={() => setFileMode("changes")}
                  >
                    Changes
                  </button>
                </div>
              </div>
              <div
                className="file-content"
                role="region"
                aria-label="File contents"
              >
                {selectedFile
                  ? (fileMode === "current"
                    ? selectedFile.content.map((line, index) => (
                      <div className="code-row" key={index}>
                        <span className="code-number">{index + 1}</span>
                        <span className="code-text">{line || " "}</span>
                      </div>
                    ))
                    : selectedFile.diff.map((line, index) => (
                      <div className={`code-row ${line.type}`} key={index}>
                        <span className="code-number">
                          {line.type === "added"
                            ? "+"
                            : line.type === "removed"
                            ? "−"
                            : " "}
                        </span>
                        <span className="code-text">{line.text || " "}</span>
                      </div>
                    )))
                  : (
                    <div className="file-empty-state">
                      This project file has no fixture preview yet.
                    </div>
                  )}
              </div>
            </section>
          )}

          {pane.kind === "terminal" && (
            <section
              className="terminal-view pane-view"
              aria-label="Project terminal demo"
            >
              <div className="main-terminal-bar">
                <button
                  className="terminal-chat-button"
                  onClick={() => setPane({ kind: "chat" })}
                >
                  <span aria-hidden="true">←</span> Main chat
                </button>
                <div
                  className="main-terminal-tabs"
                  role="tablist"
                  aria-label="Running terminals"
                >
                  {mainTerminals.map((item) => (
                    <button
                      key={item.id}
                      className="main-terminal-tab"
                      role="tab"
                      aria-selected={activeTerminal === item.id}
                      onClick={() => setActiveTerminal(item.id)}
                    >
                      Terminal {item.id}
                    </button>
                  ))}
                </div>
                {activeTerminal !== null && (
                  <button
                    className="terminal-move-button"
                    onClick={() => moveTerminal(activeTerminal, "sidebar")}
                  >
                    Send to sidebar
                  </button>
                )}
              </div>
              <div className="terminal-body">
                <div className="terminal-intro">
                  Terminal {activeTerminal} would start in the {newChat
                    ? "base project folder"
                    : "session worktree for feature/button-api"}.
                </div>
                <div className="terminal-line">
                  <span className="terminal-prompt">
                    {newChat
                      ? "~/Acme-storefront"
                      : "~/Acme-storefront/feature-button-api"} $
                  </span>
                  <span className="terminal-cursor">▌</span>
                </div>
              </div>
              <div className="terminal-composer">
                <span>$</span>
                <input
                  disabled
                  aria-label="Terminal command input"
                  placeholder="Command execution begins in a later phase"
                />
              </div>
            </section>
          )}
        </main>

        <aside
          className="workspace-rail"
          id="workspace-rail"
          aria-label="Terminals, tasks, pipeline, and project files"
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
            title="Drag or use arrow keys to resize"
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
            {sidebarTerminals.length > 0 && (
              <div className="side-terminals" aria-label="Terminals in sidebar">
                {sidebarTerminals.map((item) => (
                  <div className="side-terminal-card" key={item.id}>
                    <div className="side-terminal-heading">
                      <strong>Terminal {item.id}</strong>
                      <button
                        className="side-terminal-move"
                        onClick={() =>
                          moveTerminal(item.id, "main")}
                      >
                        Send to main pane
                      </button>
                    </div>
                    <div className="side-terminal-location">
                      {newChat
                        ? "~/Acme-storefront"
                        : "~/Acme-storefront/feature-button-api"}
                    </div>
                    <div className="side-terminal-body">
                      <span className="side-terminal-prompt">
                        $ Command execution begins in a later phase
                      </span>
                    </div>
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
              {fixture.tasks.length
                ? (
                  <ol className="task-list">
                    {fixture.tasks.map((item, index) => (
                      <li
                        className={`task-item ${item.state}`}
                        key={index}
                        aria-label={`${item.label}, ${item.state}`}
                      >
                        <span className="task-mark" aria-hidden="true">
                          {{
                            done: "✓",
                            active: "·",
                            waiting: "◇",
                            blocked: "!",
                            queued: "",
                          }[item.state]}
                        </span>
                        <span>{item.label}</span>
                      </li>
                    ))}
                  </ol>
                )
                : (
                  <p className="rail-empty-state">
                    Tasks appear when a plan is created.
                  </p>
                )}
            </section>
            <section
              className="rail-section timeline-section"
              aria-labelledby="timeline-title"
            >
              <div className="section-heading">
                <h2 id="timeline-title">Timeline</h2>
                <span>{fixture.phase ?? "Not started"}</span>
              </div>
              {fixture.stages.length
                ? (
                  <div className="timeline-list">
                    {stages.map((stage, index) => {
                      const state = fixture.stages[index] ?? "future";
                      return (
                        <div
                          className={`timeline-row ${state} ${
                            index === stages.length - 1 ? "last" : ""
                          }`}
                          key={stage}
                        >
                          <span className="timeline-track">
                            <i
                              className="timeline-node"
                              aria-label={`${stage} ${
                                state === "current"
                                  ? "in progress"
                                  : state === "finished"
                                  ? "finished"
                                  : "not started"
                              }`}
                            >
                              {state === "finished"
                                ? "✓"
                                : state === "current"
                                ? "●"
                                : ""}
                            </i>
                          </span>
                          <div className="timeline-body">
                            <strong>{stage}</strong>
                            {(fixture.agents[stage] ?? []).length > 0 && (
                              <div className="chip-group">
                                {fixture.agents[stage]?.map((item) => (
                                  <button
                                    key={item.id}
                                    className={`agent-chip ${item.state}`}
                                    onClick={() =>
                                      setPane({ kind: "agent", id: item.id })}
                                  >
                                    {item.state === "live" && (
                                      <span className="pulse-dot" />
                                    )}
                                    {item.label}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )
                : (
                  <p className="rail-empty-state">
                    The pipeline appears after planning starts.
                  </p>
                )}
            </section>
            <section
              className="rail-section changes-section"
              aria-labelledby="changes-title"
            >
              <div className="section-heading">
                <h2 id="changes-title">Changed files</h2>
                {!newChat && (
                  <span className="change-total">
                    <b>+34</b> <i>−12</i>
                  </span>
                )}
              </div>
              {newChat
                ? <p className="rail-empty-state">No changes in this chat.</p>
                : (
                  <div className="change-list">
                    {changedFiles.map((file) => (
                      <button
                        key={file.path}
                        className={`change-file ${
                          pane.kind === "file" && pane.path === file.path
                            ? "selected"
                            : ""
                        }`}
                        onClick={() => {
                          setFileMode("current");
                          setPane({ kind: "file", path: file.path });
                        }}
                      >
                        <span className="change-file-name">
                          {file.path.split("/").at(-1)}
                          <small>
                            {file.path.split("/").slice(0, -1).join("/")}
                          </small>
                        </span>
                        <span className="change-delta">
                          <b>+{file.added}</b>
                          <i>−{file.removed}</i>
                        </span>
                      </button>
                    ))}
                  </div>
                )}
            </section>
            <section
              className="rail-section files-section"
              aria-labelledby="files-title"
            >
              <div className="section-heading">
                <h2 id="files-title">Files</h2>
                <span className="tree-root">Acme storefront</span>
              </div>
              <FileTree
                tree={newChat ? baseProjectFiles : projectFiles}
                selected={pane.kind === "file" ? pane.path : undefined}
                defaultExpanded={[
                  "src",
                  "src/components",
                  "server",
                  "server/routes",
                ]}
                onSelect={(path) => {
                  setFileMode("current");
                  setPane({ kind: "file", path });
                }}
                className="project-file-tree"
              />
            </section>
          </div>
        </aside>
      </div>
      {notice && <div className="toast visible" role="status">{notice}</div>}
    </div>
  );
}
