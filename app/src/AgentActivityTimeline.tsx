import { Fragment, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { ChatStatus, ChatTime } from "./ChatSurfaces";
import type { AgentActivityEvent, Message } from "./shared/contracts";

type ToolCall = AgentActivityEvent & { label: string; detail?: string; summary: string; applied?: boolean };

function describeCall(operation: AgentActivityEvent): ToolCall {
  if (operation.title.startsWith("Edited ")) {
    return { ...operation, label: "Edited files", detail: operation.title.slice(7), summary: "File edits", applied: true };
  }
  const separator = operation.title.indexOf(" · ");
  const name = separator < 0 ? operation.title : operation.title.slice(0, separator);
  const detail = separator < 0 ? undefined : operation.title.slice(separator + 3);
  switch (name) {
    case "read_project_file": return { ...operation, label: "Read project file", detail, summary: "File reads" };
    case "search_project_file": return { ...operation, label: "Search project file", detail, summary: "File searches" };
    case "list_project_files": return { ...operation, label: "List project files", detail, summary: "File listings" };
    default: return { ...operation, label: name, detail, summary: "Tool activity" };
  }
}

function CallSummary({ call }: { call: ToolCall }) {
  const failed = call.status === "failed";
  return (
    <summary>
      <ChevronRight className="paper-chat-icon" aria-hidden="true" />
      <strong>{call.label}</strong>
      <code title={call.detail}>{call.detail}</code>
      <ChatStatus tone={failed ? "danger" : "success"}>{failed ? "Failed" : call.applied ? "Applied" : "Complete"}</ChatStatus>
      <ChatTime at={call.at} />
    </summary>
  );
}

function CallOutput({ call }: { call: ToolCall }) {
  return <div className="paper-activity-operation-output"><pre className="snapshot-contents">{call.output}</pre></div>;
}

function ActivityBatch({ operations }: { operations: AgentActivityEvent[] }) {
  const calls = operations.map(describeCall);
  const first = calls[0]!;
  const single = calls.length === 1;
  const summary = calls.every((call) => call.summary === first.summary) ? first.summary : "Tool activity";
  const failures = calls.filter((call) => call.status === "failed").length;
  return (
    <details className={single ? "paper-activity-batch paper-activity-operation" : "paper-activity-batch"}>
      {single ? <CallSummary call={first} /> : (
        <summary className="paper-activity-batch-summary">
          <ChevronRight className="paper-chat-icon" aria-hidden="true" />
          <strong>{summary}</strong>
          <span className="paper-activity-batch-count">{calls.length} calls</span>
          {failures > 0 && <ChatStatus tone="danger">{failures} failed</ChatStatus>}
        </summary>
      )}
      {single ? <CallOutput call={first} /> : (
        <ol className="paper-activity-batch-list" aria-label="Tool calls">
          {calls.map((call) => (
            <li key={call.id}>
              <details className="paper-activity-operation">
                <CallSummary call={call} />
                <CallOutput call={call} />
              </details>
            </li>
          ))}
        </ol>
      )}
    </details>
  );
}

export function AgentActivityTimeline({ messages, operations, renderMessage }: {
  messages: Message[];
  operations: AgentActivityEvent[];
  renderMessage: (message: Message) => ReactNode;
}) {
  const ordered = [
    ...messages.map((message) => ({ at: message.createdAt, message })),
    ...operations.map((operation) => ({ at: operation.at, operation })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const entries: Array<Message | { calls: AgentActivityEvent[] }> = [];

  for (const entry of ordered) {
    if ("message" in entry) {
      entries.push(entry.message);
    } else {
      const previous = entries.at(-1);
      if (previous && "calls" in previous) previous.calls.push(entry.operation);
      else entries.push({ calls: [entry.operation] });
    }
  }

  return entries.map((entry) => "calls" in entry
    ? <ActivityBatch key={entry.calls[0]!.id} operations={entry.calls} />
    : <Fragment key={entry.id}>{renderMessage(entry)}</Fragment>);
}
