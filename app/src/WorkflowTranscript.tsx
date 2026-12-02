import { useState } from "react";
import { roleLabel, WorkflowPane, type WorkflowSection } from "./WorkflowPane";
import { AssistantProse, ChatEvent, ChatRow, ChatStatus } from "./ChatSurfaces";
import type { Message, ProjectGitState, WorkspaceState, WorkstationSession } from "./shared/contracts";

type Props = {
  chat: WorkstationSession;
  gitState?: ProjectGitState;
  onState: (state: WorkspaceState) => void;
};

function scrollToCheck(index: number) {
  const result = document.getElementById(`workflow-check-${index}`);
  const evidence = result?.querySelector("details");
  if (evidence) evidence.open = true;
  result?.scrollIntoView({ block: "nearest" });
  result?.focus({ preventScroll: true });
}

export function WorkflowTranscriptItem({ message, chat, gitState, onState, onAgent, onDiff }: Props & {
  message: Message;
  onAgent: (id: string) => void;
  onDiff: () => void;
}) {
  const entry = message.workflow;
  const work = chat.workflow;
  if (!entry) return null;
  const controls = (...sections: WorkflowSection[]) => (
    <WorkflowPane chat={chat} gitState={gitState} onState={onState} onBack={() => {}} embedded sections={sections} />
  );
  const row = (content: React.ReactNode, role = "orchestrator") => (
    <ChatRow at={message.createdAt} role={role} card>{content}</ChatRow>
  );

  if (entry.kind === "plan") {
    if (message.id === work?.planMessageId && work.stage === "plan_review") {
      return row(controls("plan", "status"));
    }
    return row(
      <div className="paper-chat-card-body">
        <strong className="paper-chat-card-title">Proposed plan</strong>
        <p><AssistantProse text={entry.revision.note} /></p>
        {entry.revision.criteria[0] && entry.revision.criteria[0] !== entry.revision.note && <p><AssistantProse text={entry.revision.criteria[0]} /></p>}
        <details>
          <summary>{entry.revision.criteria.length > 1 ? "Scope and more acceptance criteria" : "View scope"}</summary>
          <p>Editable files {entry.request.files.join(", ")}</p>
          {entry.directRoot && <p>Project folder <code>{entry.directRoot}</code></p>}
          {entry.revision.criteria.length > 1 &&
            <ul>{entry.revision.criteria.slice(1).map((criterion, index) => <li key={index}><AssistantProse text={criterion} /></li>)}</ul>}
        </details>
      </div>
    );
  }
  if (entry.kind === "assignment") {
    const agent = work?.agents.find((item) => item.taskId === entry.taskId);
    return row(
      <div className="paper-chat-card-body">
        <p><span className="paper-chat-mention">@{roleLabel(entry.assignee)}</span>{" "}{message.text}</p>
        {agent && <button type="button" className="paper-chat-button" onClick={() => onAgent(agent.id)}>View activity</button>}
      </div>
    );
  }
  if (entry.kind === "review") {
    const reviewer = work?.agents.filter((agent) =>
      agent.role === "reviewer" && agent.status === "done" && agent.transcript.some((text) => text.trim())).at(-1);
    const blocking = entry.review.blocking.length > 0;
    return (
      <>
        {row(
          <>
            <div className="paper-chat-card-heading">
              <strong>{blocking ? "Review found a blocker" : "Review complete"}</strong>
              <ChatStatus tone={blocking ? "danger" : "success"}>{blocking ? "Blocked" : "Clear"}</ChatStatus>
            </div>
            <p><AssistantProse text={entry.review.summary} /></p>
            {blocking && <ul>{entry.review.blocking.map((finding, index) => <li key={index}><AssistantProse text={finding} /></li>)}</ul>}
            <div className="paper-chat-actions">
              {message.id === work?.reviewMessageId && work.changedFiles.length > 0 && (
                <button type="button" className="paper-chat-button" data-tone="primary" onClick={onDiff}>View combined diff</button>
              )}
              {reviewer && <button type="button" className="paper-chat-button" onClick={() => onAgent(reviewer.id)}>Open review details</button>}
            </div>
          </>, "reviewer"
        )}
      </>
    );
  }
  if (entry.kind === "local_approval" && entry.approvalId === work?.checkApprovalId) {
    return row(controls("local"), "qa");
  }
  if (entry.kind === "check") {
    return row(
      <div className="paper-chat-card-body" id={`workflow-check-${entry.index}`} tabIndex={-1}>
        <div className="paper-chat-card-heading">
          <strong>{message.text}</strong>
          <ChatStatus tone={entry.check.status === "passed" ? "success" : entry.check.status === "failed" ? "danger" : "warning"}>
            {entry.check.status === "passed" ? "Passed" : entry.check.status === "failed" ? "Failed" : "Waived"}
          </ChatStatus>
        </div>
        <details>
          <summary>View evidence</summary>
          <code>{entry.check.commit.slice(0, 12)}</code>
          <pre className="snapshot-contents">{entry.check.evidence}</pre>
        </details>
      </div>, "qa"
    );
  }
  if (entry.kind === "completion") {
    const waived = message.text.toLowerCase().includes("waiver");
    return row(
      <>
        <div className="paper-chat-card-heading">
          <strong>{waived ? "Completed with a waiver" : "Work verified"}</strong>
          <ChatStatus tone={waived ? "warning" : "success"}>{waived ? "With waiver" : "Completed"}</ChatStatus>
        </div>
        <p>{work?.request.intent}</p>
        {work?.review && <p className="paper-chat-muted">Revision {work.review.commit.slice(0, 7)} · {work.changedFiles.length} {work.changedFiles.length === 1 ? "changed file" : "changed files"}</p>}
        <div className="paper-chat-actions" aria-label="Verification evidence">
          {work?.changedFiles.length ? <button type="button" className="paper-chat-button" onClick={onDiff}>Combined diff</button> : null}
          {entry.evidenceIndexes.map((index) => (
            <button type="button" className="paper-chat-button" key={index} onClick={() => scrollToCheck(index)}>
              {work?.checks[index]?.kind === "local" ? "Local test result" : "Browser observation"}
            </button>
          ))}
        </div>
        {work?.publication && <PullRequestStatus chat={chat} onState={onState} />}
        <details>
          <summary>Final report</summary>
          <pre className="snapshot-contents">{entry.report}</pre>
        </details>
      </>
    );
  }
  return <ChatEvent tone={entry.kind === "plan_approved" || entry.kind === "local_approved"
    ? "success" : entry.kind === "blocked" || entry.kind === "stopped" ? "warning" : "neutral"}>{message.text}</ChatEvent>;
}

function PullRequestStatus({ chat, onState }: Pick<Props, "chat" | "onState">) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const publication = chat.workflow?.publication;
  if (!publication) return null;

  async function openOrRetry() {
    setBusy(true);
    setError("");
    try {
      if (publication?.status === "published") {
        await window.workstation.openWorkflowPullRequest(chat.id);
      } else {
        onState(await window.workstation.retryWorkflowPublication(chat.id));
      }
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : String(issue));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="paper-chat-publication" aria-live="polite">
      {publication.status === "publishing" ? <p>Creating GitHub pull request…</p> : (
        <>
          {publication.status === "failed" && <p>{publication.detail}</p>}
          <button type="button" className="paper-chat-button" disabled={busy} onClick={() => void openOrRetry()}>
            {publication.status === "published" ? "Open GitHub pull request" : "Retry pull request"}
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

export function WorkflowTranscriptActions({ chat, gitState, onState }: Props) {
  const work = chat.workflow;
  if (!work) return null;
  const sections: WorkflowSection[] = [];
  const includes = (kind: NonNullable<Message["workflow"]>["kind"]) =>
    chat.messages.some((message) => message.workflow?.kind === kind);
  if (work.stage === "blocked" || work.detail ||
    (work.request.parallel && work.stage === "execution")) {
    sections.push("status");
  }
  if (!work.planMessageId) {
    sections.push("plan");
    if (work.stage === "plan_review") sections.push("status");
  }
  if (!work.reviewMessageId) sections.push("review", "verification");
  if (work.review && (!work.checkApprovalId || !chat.messages.some(({ workflow }) =>
    workflow?.kind === "local_approval" && workflow.approvalId === work.checkApprovalId))) {
    sections.push("local");
  }
  if (work.checks.length && chat.messages.filter(({ workflow }) =>
    workflow?.kind === "check").length < work.checks.length) {
    sections.push("checks");
  }
  if (work.report && !includes("completion")) sections.push("report");
  const browser = work.reviewMessageId && work.request.previewFile &&
    (work.stage === "verification" || (work.stage === "blocked" && work.review?.blocking.length === 0));
  return <>
    {sections.length > 0 && <WorkflowPane chat={chat} gitState={gitState} onState={onState} onBack={() => {}} embedded sections={sections} />}
    {browser && (
      <ChatRow role="qa" card>
        <WorkflowPane chat={chat} gitState={gitState} onState={onState} onBack={() => {}} embedded sections={["verification"]} />
      </ChatRow>
    )}
  </>;
}
