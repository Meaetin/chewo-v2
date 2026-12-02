import { ProjectCommandCard } from "./ProjectCommandCard";
import { useEffect, useRef, useState } from "react";
import { AgentActivityTimeline } from "./AgentActivityTimeline";
import { MessageAttachments, readChatFiles } from "./ChatAttachments";
import { AssistantMessage } from "./AssistantMessage";
import { attachmentAccept } from "./shared/chat-attachments";
import { specialistLabel } from "./shared/agent-roster";
import type { SpecialistThread, WorkspaceState, WorkstationSession } from "./shared/contracts";
import { Conversation, ConversationContent } from "./registry/cuelark/ui/conversation";
import { AgentActivityHeader, AssistantProse, ChatEvent, ChatRow, ChatStatus } from "./ChatSurfaces";
import { PromptInput } from "./registry/cuelark/ui/prompt-input";

export function SpecialistActivityPane({ chat, agent, onBack, onState }: {
  chat: WorkstationSession;
  agent: SpecialistThread;
  onBack: () => void;
  onState: (state: WorkspaceState) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [replyId, setReplyId] = useState<string>();
  const input = useRef<HTMLTextAreaElement>(null);
  const question = chat.messages.find((item) => item.id === replyId && item.agentId === agent.id);
  useEffect(() => {
    if (replyId) input.current?.focus();
  }, [replyId]);
  const name = specialistLabel(agent.role);
  const messages = chat.messages.filter((item) => item.agentId === agent.id || item.recipientId === agent.id);
  const operations = agent.activity ?? [];

  async function act(operation: () => Promise<WorkspaceState | void>) {
    setBusy(true);
    setError("");
    try {
      const state = await operation();
      if (state) onState(state);
      return true;
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="specialist-activity pane-view paper-agent-view" aria-label={`${name} activity`}>
      <AgentActivityHeader role={agent.role} status={agent.status} onBack={onBack} disabled={busy}
        onStop={agent.status === "running" || agent.status === "waiting"
          ? () => void act(() => window.workstation.stopSpecialist(chat.id, agent.id)) : undefined} />
      <Conversation className="live-conversation paper-chat-scroll">
        <ConversationContent className="paper-chat-lane paper-activity-transcript">
          {!messages.length && !operations.length && <p className="paper-chat-muted">No activity was recorded.</p>}
          <AgentActivityTimeline messages={messages} operations={operations} renderMessage={(message) => {
            if (message.command) return <ProjectCommandCard chat={chat} message={message} onState={onState} />;
            if (message.role === "system") {
              return <ChatEvent>{message.text}</ChatEvent>;
            }
            const user = message.role === "user";
            return (
              <ChatRow at={message.createdAt} mine={user}
                role={message.agentId === agent.id ? agent.role : "orchestrator"} card={Boolean(message.question)}>
                  {message.question && (
                    <div className="paper-chat-card-heading">
                      <strong>Question for you</strong>
                      <ChatStatus tone={message.question.status === "waiting" ? "warning" : "neutral"}>
                        {message.question.status === "waiting" ? "Needs reply" : message.question.status === "answered" ? "Answered" : "Closed"}
                      </ChatStatus>
                    </div>
                  )}
                  {user ? <div>{message.text}</div> : <AssistantMessage text={message.text} />}
                  <MessageAttachments attachments={message.attachments} />
                  {message.question?.status === "waiting" && (
                    <div className="paper-chat-actions">
                      <button type="button" className="paper-chat-button" aria-pressed={replyId === message.id}
                        onClick={() => setReplyId(message.id)}>Reply</button>
                    </div>
                  )}
                  {message.delivery && message.delivery.status !== "delivered" && (
                    <div className="chat-mention-delivery">
                      <span>{message.delivery.status}</span>
                      {message.delivery.detail && <small>{message.delivery.detail}</small>}
                      {["failed", "stopped"].includes(message.delivery.status) && (
                        <button type="button" disabled={busy} className="paper-chat-button"
                          onClick={() => void act(() => window.workstation.retrySpecialistMessage(chat.id, message.id))}>
                          Retry message
                        </button>
                      )}
                    </div>
                  )}
              </ChatRow>
            );
          }} />
        </ConversationContent>
      </Conversation>
      <div className="component-composer paper-chat-composer">
        {error && <p role="alert" className="paper-chat-lane specialist-activity-error">{error}</p>}
        <PromptInput
          inputRef={input}
          appearance="paper"
          attachments={!question}
          attachmentAccept={attachmentAccept}
          disabled={busy}
          placeholder={question ? "Answer the question…" : `Message ${name}…`}
          className="workstation-prompt-input"
          replyContext={(
            <div className="chat-reply-context">
              <span>
                <strong>{question ? `Replying to ${name}` : `To ${name}`}</strong>
                {question && <small>{question.question?.status === "waiting" ? <AssistantProse text={question.text} /> : "Question closed"}</small>}
              </span>
              {question && <button type="button" className="back-button" onClick={() => setReplyId(undefined)}>Cancel reply</button>}
            </div>
          )}
          onSubmit={({ text, files }) => act(async () => {
            if (!question) return window.workstation.sendToSpecialist(chat.id, agent.role, text, await readChatFiles(files));
            if (files.length) throw new Error("Remove attachments before replying to this question.");
            await window.workstation.answerSpecialist(chat.id, question.id, text);
            setReplyId(undefined);
          })}
        />
      </div>
    </section>
  );
}
