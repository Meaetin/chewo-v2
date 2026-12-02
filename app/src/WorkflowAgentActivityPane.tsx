import { ProjectCommandCard } from "./ProjectCommandCard";
import { useEffect, useRef, useState } from "react";
import { AgentActivityTimeline } from "./AgentActivityTimeline";
import { AssistantMessage } from "./AssistantMessage";
import { AgentActivityHeader, AssistantProse, ChatEvent, ChatRow, ChatStatus } from "./ChatSurfaces";
import { Conversation, ConversationContent } from "./registry/cuelark/ui/conversation";
import { PromptInput } from "./registry/cuelark/ui/prompt-input";
import { specialistLabel } from "./shared/agent-roster";
import type { WorkflowAgent, WorkspaceState, WorkstationSession } from "./shared/contracts";

export function WorkflowAgentActivityPane({ chat, agent, onBack, onState }: {
  chat: WorkstationSession;
  agent: WorkflowAgent;
  onBack: () => void;
  onState: (state: WorkspaceState) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [replyId, setReplyId] = useState<string>();
  const input = useRef<HTMLTextAreaElement>(null);
  const name = specialistLabel(agent.role);
  const questions = new Set(chat.messages.filter((message) => message.agentId === agent.id && message.question).map((message) => message.id));
  const messages = chat.messages.filter((message) =>
    message.agentId === agent.id || message.recipientId === agent.id ||
    (message.replyTo && questions.has(message.replyTo)) ||
    (agent.taskId && message.workflow?.kind === "assignment" && message.workflow.taskId === agent.taskId));
  const reply = messages.find((message) => message.id === replyId);
  const transcript = agent.transcript.filter((text) => text && !text.startsWith("Question:") && !text.startsWith("User:") &&
    !messages.some((message) => message.text === text));
  const operations = (agent.activity ?? []).filter((event) => event.title !== "Message from you");
  const active = agent.status === "running" || agent.status === "waiting";
  useEffect(() => {
    if (replyId) input.current?.focus();
  }, [replyId]);

  async function act(operation: () => Promise<WorkspaceState | void>) {
    setError("");
    setBusy(true);
    try {
      const state = await operation();
      if (state) onState(state);
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="pane-view paper-agent-view" aria-label={`${name} activity`}>
      <AgentActivityHeader role={agent.role} status={agent.status} onBack={onBack} disabled={busy}
        onStop={active ? () => void act(() => window.workstation.stopWorkflowAgent(chat.id, agent.id)) : undefined} />
      <Conversation className="live-conversation paper-chat-scroll">
        <ConversationContent className="paper-chat-lane paper-activity-transcript">
          <AgentActivityTimeline messages={messages} operations={operations} renderMessage={(message) => message.command
            ? <ProjectCommandCard chat={chat} message={message} onState={onState} />
            : (
              <ChatRow at={message.createdAt} role={message.agentId === agent.id ? agent.role : "orchestrator"}
                mine={message.role === "user"} card={Boolean(message.question)}>
                {message.question && (
                  <div className="paper-chat-card-heading">
                    <strong>Question for you</strong>
                    <ChatStatus tone={message.question.status === "waiting" ? "warning" : "neutral"}>
                      {message.question.status === "waiting" ? "Needs reply" : message.question.status === "answered" ? "Answered" : "Closed"}
                    </ChatStatus>
                  </div>
                )}
                {message.role === "assistant" ? <AssistantMessage text={message.text} /> : <div>{message.text}</div>}
                {message.question?.status === "waiting" && (
                  <div className="paper-chat-actions">
                    <button type="button" className="paper-chat-button" data-tone={replyId === message.id ? "primary" : undefined}
                      onClick={() => setReplyId(message.id)} aria-pressed={replyId === message.id}>Reply</button>
                  </div>
                )}
              </ChatRow>
          )} />
          {transcript.map((text, index) => (
            <ChatRow key={index} role={agent.role}><AssistantMessage text={text} /></ChatRow>
          ))}
          {agent.status === "stopped" && <ChatEvent tone="warning">You stopped {name}.</ChatEvent>}
          {!messages.length && !operations.length && !transcript.length && <p className="paper-chat-muted">{active ? "Waiting for the first activity." : "No activity was recorded."}</p>}
          {chat.checkout && (
            <details className="paper-task-details">
              <summary>Session worktree</summary>
              <p>Branch <code>{chat.checkout.branch}</code></p>
              <p><code>{chat.checkout.path}</code></p>
            </details>
          )}
        </ConversationContent>
      </Conversation>
      <div className="component-composer paper-chat-composer">
        {error && <p role="alert" className="paper-chat-lane specialist-activity-error">{error}</p>}
        <PromptInput
          key={agent.id}
          appearance="paper"
          inputRef={input}
          attachments={false}
          disabled={busy || (!reply && (agent.status !== "running" || !agent.turnId))}
          className="workstation-prompt-input"
          placeholder={reply ? "Answer the question…" : active ? `Message ${name}` : "This turn has ended"}
          replyContext={<div className="chat-reply-context">
            <span>
              <strong>{reply ? "Replying to" : "To"} {name}</strong>
              {reply && <small>{reply.question?.status === "waiting" ? <AssistantProse text={reply.text} /> : "Question closed"}</small>}
            </span>
            {reply && <button type="button" className="paper-chat-button" onClick={() => setReplyId(undefined)}>Cancel reply</button>}
          </div>}
          onSubmit={({ text }) => act(async () => {
            if (!reply) return window.workstation.messageWorkflowAgent(chat.id, agent.id, text);
            await window.workstation.answerWorkflow(chat.id, reply.id, text);
            setReplyId(undefined);
          })}
        />
      </div>
    </section>
  );
}
