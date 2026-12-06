import { useState } from "react";
import { ChatRow, ChatStatus } from "./ChatSurfaces";
import type { Message, WorkspaceState, WorkstationSession } from "./shared/contracts";

export function ProjectCommandCard({ chat, message, onState }: {
  chat: WorkstationSession;
  message: Message;
  onState: (state: WorkspaceState) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const command = message.command;
  const approval = chat.approvals?.find((item) => item.id === command?.approvalId);
  if (!command || !approval) return null;

  const { result, approvalId } = command;
  const pending = approval.status === "pending" && !result;
  const status = result?.status === "completed" ? "Completed"
    : result?.status === "failed" ? "Failed"
    : result?.status === "cancelled" ? "Stopped"
    : result?.status === "interrupted" ? "Interrupted"
    : pending ? "Approval needed"
    : approval.status === "denied" ? "Declined" : "Running";
  const role = [...(chat.workflow?.agents ?? []), ...(chat.specialists ?? [])]
    .find((agent) => agent.id === message.agentId)?.role ?? "orchestrator";

  async function decide(approved: boolean) {
    setBusy(true);
    setError("");
    try {
      onState(await window.workstation.decideProjectCommand(chat.id, approvalId, approved));
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : String(issue));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ChatRow at={message.createdAt} role={role} card>
      <div className="paper-chat-card-heading">
        <strong>Shell command</strong>
        <ChatStatus tone={pending ? "warning" : result?.status === "completed" ? "success" : result?.status === "failed" ? "danger" : "neutral"}>
          {status}
        </ChatStatus>
      </div>
      <p>{command.reason}</p>
      <pre className="snapshot-contents">{approval.scope.command[3]}</pre>
      <p className="paper-chat-muted">Working directory <code>{approval.scope.target}</code></p>
      {pending && (
        <>
          <p className="paper-chat-muted">Runs with your terminal permissions.</p>
          <div className="paper-chat-actions">
            <button type="button" className="paper-chat-button" data-tone="primary" disabled={busy} onClick={() => void decide(true)}>Run command</button>
            <button type="button" className="paper-chat-button" disabled={busy} onClick={() => void decide(false)}>Decline</button>
          </div>
        </>
      )}
      {command.automatic && <p className="paper-chat-muted">Automatic approval</p>}
      {result?.detail && <p>{result.detail}</p>}
      {result && result.exitCode !== null && <p className="paper-chat-muted">Exit code {result.exitCode}</p>}
      {result?.output && <details><summary>Command output</summary><pre className="snapshot-contents">{result.output}</pre></details>}
      {error && <p role="alert">{error}</p>}
    </ChatRow>
  );
}
