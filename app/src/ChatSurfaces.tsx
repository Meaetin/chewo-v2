import { memo, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { assistantProse } from "./assistant-prose";
import { specialistLabel } from "./shared/agent-roster";

export type ChatTone = "neutral" | "active" | "success" | "warning" | "danger";

export const AssistantProse = memo(function AssistantProse({ text }: { text: string }) {
  return assistantProse(text).map((part, index) => part.bold
    ? <strong key={index}>{part.text}</strong>
    : part.text);
});

export function ChatStatus({ children, tone = "neutral" }: { children: ReactNode; tone?: ChatTone }) {
  return <span className="paper-chat-status" data-tone={tone}>{children}</span>;
}

export function ChatAvatar({ role = "orchestrator" }: { role?: string }) {
  const initials = role === "orchestrator" ? "O" : role === "qa" ? "QA"
    : specialistLabel(role).split(/\s+/).map((word) => word[0]).join("").slice(0, 2).toUpperCase();
  return <span className="paper-chat-avatar" data-agent={role} aria-hidden="true">{initials}</span>;
}

export function ChatTime({ at }: { at?: string }) {
  if (!at) return null;
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return null;
  return <time dateTime={at} title={date.toLocaleString()}>
    {date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}
  </time>;
}

export function ChatRow({ at, role = "orchestrator", mine, card, status, children, onActivity }: {
  at?: string;
  role?: string;
  mine?: boolean;
  card?: boolean;
  status?: ReactNode;
  children: ReactNode;
  onActivity?: () => void;
}) {
  return (
    <article className="paper-chat-row" data-mine={mine || undefined} data-card={card || undefined}>
      {!mine && (onActivity
        ? <button type="button" className="paper-chat-avatar-button" aria-label={`Open ${specialistLabel(role)} activity`} onClick={onActivity}><ChatAvatar role={role} /></button>
        : <ChatAvatar role={role} />)}
      <div className="paper-chat-row-content">
        <header className="paper-chat-byline">
          <strong>{mine ? "You" : specialistLabel(role)}</strong>
          <ChatTime at={at} />
          {status}
        </header>
        <div className="paper-chat-message">{children}</div>
      </div>
    </article>
  );
}

export function ChatEvent({ children, tone = "neutral" }: { children: ReactNode; tone?: ChatTone }) {
  return <p className="paper-chat-event" data-tone={tone}>{children}</p>;
}

export function AgentActivityHeader({ role, status, onBack, onStop, disabled }: {
  role: string;
  status: string;
  onBack: () => void;
  onStop?: () => void;
  disabled?: boolean;
}) {
  const working = status === "running";
  const waiting = status === "waiting";
  const stopped = status === "stopped";
  const failed = status === "failed";
  return (
    <header className="paper-agent-header">
      <button type="button" className="paper-chat-button" onClick={onBack}><ArrowLeft className="paper-chat-icon" aria-hidden="true" />Main chat</button>
      <span className="paper-agent-header-divider" />
      <ChatAvatar role={role} />
      <div className="paper-agent-identity">
        <strong>{specialistLabel(role)}</strong>
        <span>Agent activity</span>
      </div>
      <div className="paper-chat-header-actions">
        <ChatStatus tone={working ? "active" : waiting || stopped ? "warning" : failed ? "danger" : "success"}>
          {working ? "Working" : waiting ? "Needs reply" : stopped ? "Stopped" : failed ? "Failed" : status === "done" ? "Complete" : "Ready"}
        </ChatStatus>
        {onStop && <button type="button" className="paper-chat-button" data-tone="danger" onClick={onStop} disabled={disabled}>Stop agent</button>}
      </div>
    </header>
  );
}

