import { useState } from "react";
import type { ReactNode } from "react";
import { Button } from "./registry/cuelark/ui/button";
import { Badge } from "./registry/cuelark/ui/badge";
import { Confirmation } from "./registry/cuelark/ui/confirmation";
import { ContextMeter } from "./registry/cuelark/ui/context-meter";
import {
  Conversation,
  ConversationContent,
} from "./registry/cuelark/ui/conversation";
import { FileDiff } from "./registry/cuelark/ui/file-diff";
import { Message, MessageContent } from "./registry/cuelark/ui/message";
import { ModelSelector } from "./registry/cuelark/ui/model-selector";
import { Plan } from "./registry/cuelark/ui/plan";
import { PromptInput } from "./registry/cuelark/ui/prompt-input";
import { StackTrace } from "./registry/cuelark/ui/stack-trace";
import { Subagent } from "./registry/cuelark/ui/subagent";
import { Suggestion, Suggestions } from "./registry/cuelark/ui/suggestions";
import { TestResults } from "./registry/cuelark/ui/test-results";
import { Tool } from "./registry/cuelark/ui/tool";
import { WebPreview } from "./registry/cuelark/ui/web-preview";

export type Scenario = "approval" | "verification" | "failure" | "preview";
type SendMessage = (message: { text: string; files: File[] }) => void;

const providerChoices = [
  { id: "codex", name: "Codex", provider: "OpenAI" },
  {
    id: "claude",
    name: "Claude",
    provider: "Anthropic",
    tags: ["Unavailable"],
    disabled: true,
  },
];

export function NewChat(
  { messages, onSend }: { messages: string[]; onSend: SendMessage },
) {
  const started = messages.length > 0;
  const toolbar = (
    <>
      {started
        ? (
          <Badge
            variant="neutral"
            size="sm"
            className="new-chat-provider-badge"
          >
            Codex
          </Badge>
        )
        : (
          <ModelSelector
            models={providerChoices}
            value="codex"
            className="new-chat-model-selector"
          />
        )}
      <ContextMeter used={0} max={100000} className="new-chat-context-meter" />
      <Badge
        variant="outline"
        size="sm"
        className="new-chat-demo-badge"
        title="Fixture state; no agent is contacted"
      >
        Demo
      </Badge>
    </>
  );

  return (
    <div
      className={started
        ? "new-chat-shell is-started"
        : "new-chat-shell is-empty"}
    >
      {started
        ? (
          <>
            <Conversation className="new-chat-conversation min-h-0 flex-1">
              <ConversationContent className="new-chat-conversation-content mx-auto w-full max-w-[760px] gap-5 px-6 py-7">
                {messages.map((message, index) => (
                  <UserTurn key={index}>{message}</UserTurn>
                ))}
              </ConversationContent>
            </Conversation>
            <div className="new-chat-bottom-input">
              <PromptInput
                onSubmit={onSend}
                toolbar={toolbar}
                placeholder="Message the orchestrator…"
                className="new-chat-prompt"
              />
            </div>
          </>
        )
        : (
          <div className="new-chat-center">
            <Badge
              variant="neutral"
              size="sm"
              className="new-chat-project-badge"
            >
              Acme storefront
            </Badge>
            <h2 className="new-chat-welcome-title text-xl font-semibold text-foreground">
              What would you like to build?
            </h2>
            <PromptInput
              onSubmit={onSend}
              toolbar={toolbar}
              placeholder="Describe the work…"
              className="new-chat-prompt"
            />
            <Suggestions className="new-chat-suggestions">
              <Suggestion
                onClick={() =>
                  onSend({ text: "Help me plan a new feature", files: [] })}
              >
                Plan a feature
              </Suggestion>
              <Suggestion
                onClick={() =>
                  onSend({
                    text: "Investigate a bug in this project",
                    files: [],
                  })}
              >
                Investigate a bug
              </Suggestion>
              <Suggestion
                onClick={() =>
                  onSend({ text: "Review the current codebase", files: [] })}
              >
                Review the project
              </Suggestion>
            </Suggestions>
          </div>
        )}
    </div>
  );
}

function UserTurn({ children }: { children: ReactNode }) {
  return (
    <Message from="user" className="scenario-user-message">
      <MessageContent className="scenario-user-content">
        {children}
      </MessageContent>
    </Message>
  );
}

function AgentTurn({ children }: { children: ReactNode }) {
  return (
    <Message from="assistant" className="scenario-agent-message">
      <MessageContent className="scenario-agent-content">
        <span className="scenario-speaker text-xs font-semibold text-muted-foreground">
          Orchestrator
        </span>
        {children}
      </MessageContent>
    </Message>
  );
}

const passingSuites = [
  {
    name: "PlanButton.test.tsx",
    tests: [
      {
        name: "saves the selected plan",
        status: "pass" as const,
        duration: 104,
      },
      { name: "shows a saved state", status: "pass" as const, duration: 97 },
      {
        name: "offers retry after rejection",
        status: "pass" as const,
        duration: 121,
      },
    ],
  },
  {
    name: "plans.test.ts",
    tests: [
      {
        name: "returns planId, status, savedAt",
        status: "pass" as const,
        duration: 88,
      },
      {
        name: "rejects an invalid plan",
        status: "pass" as const,
        duration: 70,
      },
    ],
  },
];

const failingSuites = [
  {
    name: "PlanButton.test.tsx",
    tests: [
      {
        name: "saves the selected plan",
        status: "pass" as const,
        duration: 104,
      },
      {
        name: "shows an error after a rejected save",
        status: "fail" as const,
        duration: 113,
        error: "Expected a visible ‘Retry save’ button after a 500 response.",
      },
    ],
  },
  passingSuites[1]!,
];

export function ScenarioContent(
  { scenario, messages, onNotify, onOpenAgent }: {
    scenario: Scenario;
    messages: string[];
    onNotify: (text: string) => void;
    onOpenAgent: (id: string) => void;
  },
) {
  const [saved, setSaved] = useState(false);
  const notify = (action: string) =>
    onNotify(`${action}: demo state only. No action taken.`);

  return (
    <Conversation className="scenario-conversation h-full">
      <ConversationContent className="scenario-conversation-content mx-auto w-full max-w-[760px] gap-5 px-6 py-7">
        {scenario === "approval" && (
          <>
            <UserTurn>
              Update the plan button and its API. Show me the plan before making
              changes.
            </UserTurn>
            <AgentTurn>
              <p>
                I’ve split the button and API work around one response contract.
                Review the steps before I assign them.
              </p>
              <Plan
                title="Button and API update"
                shortcuts={false}
                steps={[
                  { label: "Agree POST /api/plans/select response" },
                  { label: "Build button states in the Web worktree" },
                  {
                    label: "Update the selection route in the Backend worktree",
                  },
                  { label: "Integrate, review, and verify" },
                ]}
                onApprove={() => notify("Plan approval")}
                onReject={() => notify("Plan rejection")}
              />
            </AgentTurn>
            <AgentTurn>
              <p>
                The Web agent requested a dependency. This needs a separate
                decision.
              </p>
              <Confirmation
                title="Install @acme/plan-client"
                description="Run in the Web task worktree. Review the package and lifecycle scripts first."
                command="npm install @acme/plan-client"
                risk="high"
                onApprove={() => notify("Dependency approval")}
                onDeny={() => notify("Dependency denial")}
              />
            </AgentTurn>
          </>
        )}
        {scenario === "verification" && (
          <>
            <UserTurn>How did the button and API changes turn out?</UserTurn>
            <AgentTurn>
              <p>
                Both task branches are integrated. The combined checks passed,
                and the reviewer found no blocking issue.
              </p>
              <TestResults suites={passingSuites} />
              <p>
                The button now shows saving, saved, and retry states. The
                endpoint returns the agreed fields. Here is the combined change
                to inspect before a PR.
              </p>
              <FileDiff
                filename="src/components/PlanButton.tsx"
                lines={[
                  {
                    type: "context",
                    content: "async function savePlan(planId: string) {",
                  },
                  { type: "remove", content: "  await selectPlan(planId);" },
                  { type: "add", content: "  setStatus('saving');" },
                  {
                    type: "add",
                    content: "  const result = await selectPlan(planId);",
                  },
                  {
                    type: "add",
                    content:
                      "  setStatus(result.status === 'saved' ? 'saved' : 'retry');",
                  },
                  { type: "context", content: "}" },
                ]}
                onAccept={() => notify("Diff acceptance")}
                onReject={() => notify("Diff rejection")}
              />
            </AgentTurn>
          </>
        )}
        {scenario === "failure" && (
          <>
            <UserTurn>
              Run the checks before opening the PR. Tell me if anything fails.
            </UserTurn>
            <AgentTurn>
              <p>
                One component check failed. I’ve assigned the rejected save
                state to Web for a fix; the session remains active.
              </p>
              <TestResults suites={failingSuites} />
              <StackTrace
                trace={"AssertionError: Expected ‘Retry save’ to be visible\n    at PlanButton.test.tsx:42:7\n    at node_modules/vitest/dist/runner.js:175:9"}
              />
              <Tool
                name="npm test -- PlanButton.test.tsx"
                status="error"
                duration={1.2}
                output="1 failed, 1 passed"
              />
              <Subagent
                name="Web developer"
                task="Fix the rejected save state"
                status="running"
                activity="Updating the error branch in PlanButton.tsx"
              >
                <p>
                  The API returns a 500 response; the button should show Retry
                  save and preserve the selected plan.
                </p>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onOpenAgent("web")}
                >
                  Open agent chat
                </Button>
              </Subagent>
              <p>
                I’ll rerun the component checks and combined verification after
                the fix.
              </p>
            </AgentTurn>
          </>
        )}
        {scenario === "preview" && (
          <>
            <UserTurn>Can I see the save flow before I approve it?</UserTurn>
            <AgentTurn>
              <p>
                Here is the current local preview. Switch widths and try the
                save button. This design study does not contact an API.
              </p>
              <WebPreview
                url="acme.local/plans"
                className="scenario-web-preview min-h-[420px]"
              >
                <div className="scenario-demo-page mx-auto grid max-w-[450px] gap-4 p-6 text-foreground">
                  <div className="scenario-demo-brand border-b border-border pb-3 text-sm font-semibold">
                    acme · Plans
                  </div>
                  <h2 className="scenario-demo-heading text-xl font-semibold">
                    Choose a plan
                  </h2>
                  <p className="scenario-demo-description text-sm text-muted-foreground">
                    Select a plan, then save it to your account.
                  </p>
                  <div className="scenario-demo-option rounded-lg border border-border bg-card p-3 text-sm">
                    Starter · $12 / month
                  </div>
                  <div className="scenario-demo-option rounded-lg border border-primary bg-primary/5 p-3 text-sm">
                    Team · $29 / month
                  </div>
                  <Button onClick={() => setSaved((current) => !current)}>
                    {saved ? "Saved" : "Save plan"}
                  </Button>
                  {saved && (
                    <p
                      className="scenario-demo-feedback text-sm text-success"
                      role="status"
                    >
                      Team plan saved in this design preview.
                    </p>
                  )}
                </div>
              </WebPreview>
            </AgentTurn>
          </>
        )}
        {messages.map((text, index) => <UserTurn key={index}>{text}</UserTurn>)}
      </ConversationContent>
    </Conversation>
  );
}
