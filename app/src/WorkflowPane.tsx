import { useRef, useState } from "react";
import { specialistLabel } from "./shared/agent-roster";
import { CheckoutPane } from "./CheckoutPane";
import { AssistantProse, ChatStatus } from "./ChatSurfaces";
import { WorkflowAgentActivityPane } from "./WorkflowAgentActivityPane";
import type {
  CheckoutReview,
  CheckoutSelection,
  WorkflowCheck,
  ProjectGitState,
  WorkspaceState,
  WorkstationSession,
} from "./shared/contracts";

export function roleLabel(role: string) {
  return specialistLabel(role);
}

export type WorkflowSection = "status" | "plan" | "review" | "local" | "verification" | "checks" | "report";

export function WorkflowPane({ chat, agentId, gitState, onBack, onState, embedded, sections }: {
  chat: WorkstationSession | undefined;
  agentId?: string;
  gitState?: ProjectGitState;
  onBack: () => void;
  onState: (state: WorkspaceState) => void;
  embedded?: boolean;
  sections?: WorkflowSection[];
}) {
  const [intent, setIntent] = useState("");
  const [files, setFiles] = useState("");
  const [parallel, setParallel] = useState(false);
  const [backendFiles, setBackendFiles] = useState("");
  const [webResources, setWebResources] = useState("");
  const [backendResources, setBackendResources] = useState("");
  const [webDependsOnBackend, setWebDependsOnBackend] = useState(false);
  const [contract, setContract] = useState("");
  const [revisedContract, setRevisedContract] = useState("");
  const lines = (value: string) =>
    value.split("\n").map((line) => line.trim()).filter(Boolean);
  const [checkFile, setCheckFile] = useState("");
  const [previewFile, setPreviewFile] = useState("");
  const [answer, setAnswer] = useState("");
  const [evidence, setEvidence] = useState("");
  const [waiver, setWaiver] = useState<WorkflowCheck["kind"]>("local");
  const [reason, setReason] = useState("");
  const [diff, setDiff] = useState<{ revision?: string; text: string }>();
  const [pendingAction, setPendingAction] = useState<"approve" | "checkout" | "other">();
  const busy = pendingAction !== undefined;
  const [error, setError] = useState("");
  const [checkoutReview, setCheckoutReview] = useState<{ revision: string; checkout: CheckoutReview }>();
  const approveButton = useRef<HTMLButtonElement>(null);
  const [requestingChanges, setRequestingChanges] = useState(false);
  const [planFeedback, setPlanFeedback] = useState("");
  const work = chat?.workflow;
  const folderProject = gitState === "none" || gitState === "unborn";
  const parallelWriters = parallel && !folderProject;
  const revision = work?.revisions.at(-1);
  const revisionKey = revision && JSON.stringify(revision);
  const needsCheckout = !work?.direct && !chat?.checkout;
  const shownCheckout = needsCheckout && checkoutReview?.revision === revisionKey
    ? checkoutReview?.checkout : undefined;
  const agent = work?.agents.find((item) => item.id === agentId);
  const pendingQuestion = chat?.messages.find((message) =>
    message.question?.status === "waiting" && message.agentId &&
    work?.agents.some((workflowAgent) => workflowAgent.id === message.agentId)
  );
  const approval = chat?.approvals?.find((item) =>
    item.id === work?.checkApprovalId
  );
  const checking = work?.stage === "verification" ||
    (work?.stage === "blocked" && work.review?.blocking.length === 0);
  const recentLocalCheck = [...(work?.checks ?? [])].reverse().find((check) =>
    check.kind === "local" && check.commit === work?.review?.commit
  );
  const finished = work?.stage === "completed" ||
    work?.stage === "completed_with_waiver";
  const canApprove = !busy && chat?.conversation?.status !== "running" &&
    chat?.conversation?.status !== "waiting";
  const reviewCommit = work?.review?.commit;
  const shownDiff = diff?.revision === reviewCommit ? diff?.text : undefined;
  const indexedChecks = work?.checks.map((check, index) => ({ check, index })).reverse();
  const reportChecks = (["local", "browser"] as const)
    .map((kind) => indexedChecks?.find(({ check }) =>
      check.kind === kind && check.commit === reviewCommit
    ))
    .filter((entry) => entry !== undefined);
  const api = window.workstation;
  const show = (section: WorkflowSection) => !sections || sections.includes(section);
  const showingPlanReview = show("plan") && revision && work?.stage === "plan_review";
  const postedChecks = new Set(embedded ? chat?.messages.flatMap(({ workflow }) =>
    workflow?.kind === "check" ? [workflow.index] : []) : []);

  async function act(
    operation: () => Promise<WorkspaceState | void>,
    action: NonNullable<typeof pendingAction> = "other",
  ) {
    setError("");
    setPendingAction(action);
    try {
      const state = await operation();
      if (state) onState(state);
      return true;
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setPendingAction(undefined);
    }
  }

  async function approvePlan(selection?: CheckoutSelection) {
    if (!chat || !revisionKey) return;
    const result = await api.approveWorkflowPlan(chat.id, revisionKey, selection);
    if (result.kind === "checkout_review_required") {
      setRequestingChanges(false);
      setCheckoutReview({ revision: revisionKey, checkout: result.checkout });
    } else {
      onState(result.state);
    }
  }

  if (chat && agent) return <WorkflowAgentActivityPane chat={chat} agent={agent} onBack={onBack} onState={onState} />;
  return (
    <section className={embedded ? "chat-workflow" : "activity-view pane-view"} aria-label="Feature workflow">
      {!embedded && <div className="file-view-header">
        <button className="back-button" onClick={onBack}>← Main chat</button>
        <span className="agent-view-divider" />
        <strong>Feature workflow</strong>
      </div>}
      <div className="activity-list workflow-content">
        {error && !showingPlanReview && <p role="alert">{error}</p>}
        {!chat && <p>Create a chat first.</p>}
        {chat && !chat.checkout && !work && !(folderProject && chat.projectId) && (
          <p>
            {chat.projectId
              ? "Ask for a project change in chat. You can also set up a branch in Worktrees."
              : "This chat has no project."}
          </p>
        )}
        {chat && (chat.checkout || (folderProject && chat.projectId)) && !work && (
          <form
            className="workflow-form"
            onSubmit={(event) => {
              event.preventDefault();
              void act(() =>
                api.startWorkflow(chat.id, {
                  intent,
                  files: parallelWriters
                    ? [...lines(files), ...lines(backendFiles)]
                    : lines(files),
                  parallel: parallelWriters
                    ? {
                      contract,
                      assignments: [
                        {
                          key: "web",
                          title: "Implement the web interaction",
                          role: "web",
                          files: lines(files),
                          dependencies: webDependsOnBackend ? ["backend"] : [],
                          resources: lines(webResources),
                        },
                        {
                          key: "backend",
                          title: "Implement the API contract",
                          role: "backend",
                          files: lines(backendFiles),
                          dependencies: [],
                          resources: lines(backendResources),
                        },
                      ],
                    }
                    : undefined,
                  checkFile: checkFile.trim() || undefined,
                  previewFile: previewFile.trim() || undefined,
                })
              );
            }}
          >
            <label>
              Feature request<textarea
                required
                value={intent}
                onChange={(event) => setIntent(event.target.value)}
              />
            </label>
            {!folderProject && <label>
              <span>
                <input
                  type="checkbox"
                  checked={parallel}
                  onChange={(event) =>
                    setParallel(event.target.checked)}
                />{" "}
                Assign Web and Backend separately
              </span>
            </label>}
            <label>
              {parallelWriters
                ? "Web files, one path per line"
                : "Editable files, one path per line"}
              <textarea
                required
                value={files}
                onChange={(event) =>
                  setFiles(event.target.value)}
                placeholder="src/button.js"
              />
            </label>
            {parallelWriters && (
              <>
                <label>
                  Backend files, one path per line<textarea
                    required
                    value={backendFiles}
                    onChange={(event) => setBackendFiles(event.target.value)}
                  />
                </label>
                <label>
                  Shared interface contract<textarea
                    required
                    value={contract}
                    onChange={(event) => setContract(event.target.value)}
                    placeholder="Path, method, authentication, request and response, errors"
                  />
                </label>
                <label>
                  <span>
                    <input
                      type="checkbox"
                      checked={webDependsOnBackend}
                      onChange={(event) =>
                        setWebDependsOnBackend(event.target.checked)}
                    />{" "}
                    Web depends on Backend edits
                  </span>
                </label>
                <label>
                  Web resources, one name per line<textarea
                    value={webResources}
                    onChange={(event) => setWebResources(event.target.value)}
                  />
                </label>
                <label>
                  Backend resources, one name per line<textarea
                    value={backendResources}
                    onChange={(event) =>
                      setBackendResources(event.target.value)}
                  />
                </label>
              </>
            )}
            <label>
              HTML preview path<input
                required={!folderProject}
                value={previewFile}
                onChange={(event) => setPreviewFile(event.target.value)}
                placeholder="index.html"
              />
            </label>
            <label>
              JavaScript test path<input
                required={!folderProject}
                value={checkFile}
                onChange={(event) => setCheckFile(event.target.value)}
                placeholder="button.test.js"
              />
            </label>
            <p>
              Codex receives this request, the selected editable files, and the
              selected preview and test source for review.
            </p>
            <button className="live-primary-button" disabled={busy}>
              Plan feature
            </button>
          </form>
        )}
        {chat && work && (
          <>
            {!embedded && <h2>{work.request.intent}</h2>}
            {show("status") && !embedded && <p role="status">{work.stage.replaceAll("_", " ")}</p>}
            {show("status") && !embedded && ["planning", "execution", "review"].includes(
              work.stage,
            ) &&
              (
                <button
                  className="back-button"
                  disabled={busy}
                  onClick={() => void act(() => api.stopWorkflow(chat.id))}
                >
                  Stop workflow
                </button>
              )}
            {show("status") && work.detail && <p role="alert">{work.detail}</p>}
            {show("plan") && revision && (
              <article className="paper-workflow-card">
                <div className="paper-chat-card-heading">
                  <strong>Proposed plan</strong>
                  <ChatStatus>Revision {work.revisions.length}</ChatStatus>
                </div>
                <p><AssistantProse text={revision.note} /></p>
                {revision.criteria[0] && revision.criteria[0] !== revision.note && <p><AssistantProse text={revision.criteria[0]} /></p>}
                <details className="paper-plan-scope">
                  <summary>{revision.criteria.length > 1 ? "Scope and more acceptance criteria" : "View scope"}</summary>
                  {revision.criteria.length > 1 && (
                    <ul>
                      {revision.criteria.slice(1).map((criterion) => <li key={criterion}><AssistantProse text={criterion} /></li>)}
                    </ul>
                  )}
                <p>Editable files {work.request.files.join(", ")}</p>
                {work.direct && (
                  <p>Approval applies changes directly in <code>{work.direct.root}</code>.</p>
                )}
                {revision.projectBase && <p>Project base <code>{revision.projectBase.slice(0, 12)}</code></p>}
                <p>Local test {work.request.checkFile ?? "unavailable"}</p>
                <p>Browser preview {work.request.previewFile ?? "unavailable"}</p>
                {work.request.parallel && (
                  <>
                    <strong>Shared contract</strong>
                    <pre className="snapshot-contents">{work.request.parallel.contract}</pre>
                    <ul>
                      {work.request.parallel.assignments.map((task) => (
                        <li key={task.key}>
                          {task.title} · {task.files.join(", ")}
                          {task.dependencies.length
                            ? ` · after ${task.dependencies.join(", ")}`
                            : ""}
                          {task.resources.length
                            ? ` · reserves ${task.resources.join(", ")}`
                            : ""}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                </details>
                {work.stage === "plan_review" && !shownCheckout && (
                  <div className="paper-chat-actions">
                    <button
                      ref={approveButton}
                      type="button"
                      className="paper-chat-button"
                      data-tone="primary"
                      disabled={!canApprove}
                      onClick={() => void act(() => approvePlan(), "approve")}
                    >
                      {pendingAction === "approve" ? "Checking approval…" : "Approve plan"}
                    </button>
                    <button type="button" className="paper-chat-button" disabled={!canApprove}
                      aria-expanded={requestingChanges}
                      onClick={() => setRequestingChanges((value) => !value)}>
                      Request changes
                    </button>
                    {needsCheckout && <button
                      type="button"
                      className="paper-chat-button"
                      disabled={!canApprove}
                      onClick={() => void act(async () => {
                        const checkout = await api.previewCheckout(chat.id);
                        setRequestingChanges(false);
                        setCheckoutReview({ revision: JSON.stringify(revision), checkout });
                      }, "checkout")}
                    >
                      {pendingAction === "checkout" ? "Checking local changes…" : "Review local changes"}
                    </button>}
                    {chat.tasks.length === 0 && <button
                      type="button"
                      className="paper-chat-button"
                      data-tone="danger"
                      disabled={!canApprove}
                      onClick={() => void act(() => api.declineWorkflowPlan(chat.id))}
                    >
                      Decline
                    </button>}
                  </div>
                )}
                {work.stage === "plan_review" && error && <p className="workflow-plan-error" role="alert">{error}</p>}
                {work.stage === "plan_review" && !shownCheckout && requestingChanges && (
                  <form className="workflow-form paper-plan-feedback" onSubmit={(event) => {
                    event.preventDefault();
                    void act(async () => {
                      const state = await api.requestPlanChanges(chat.id, JSON.stringify(revision), planFeedback);
                      setPlanFeedback("");
                      setRequestingChanges(false);
                      return state;
                    });
                  }}>
                    <label>What should change?
                      <textarea autoFocus value={planFeedback} maxLength={4000} required
                        onChange={(event) => setPlanFeedback(event.target.value)} />
                    </label>
                    <button type="submit" className="paper-chat-button" data-tone="primary"
                      disabled={!canApprove || !planFeedback.trim()}>Send requested changes</button>
                  </form>
                )}
                {work.stage === "plan_review" && shownCheckout && (
                  <CheckoutPane
                    chat={chat}
                    initialReview={shownCheckout}
                    onState={onState}
                    onBack={() => {
                      setCheckoutReview(undefined);
                      requestAnimationFrame(() => approveButton.current?.focus());
                    }}
                    approvePlan={approvePlan}
                  />
                )}
              </article>
            )}
            {show("status") && work.request.parallel &&
              ["plan_review", "execution", "blocked"].includes(
                work.stage,
              ) && (
              <details className="workflow-waiver">
                <summary>Revise shared contract</summary>
                <label>
                  Updated contract<textarea
                    value={revisedContract}
                    placeholder={work.request.parallel.contract}
                    onChange={(event) => setRevisedContract(event.target.value)}
                  />
                </label>
                <button
                  className="back-button"
                  disabled={busy || !revisedContract.trim()}
                  onClick={() =>
                    void act(async () => {
                      const state = await api.reviseWorkflowContract(
                        chat.id,
                        revisedContract,
                      );
                      setRevisedContract("");
                      return state;
                    })}
                >
                  Pause and replan
                </button>
              </details>
            )}
            {show("review") && work.review && (
              <article className="activity-event">
                <strong>Independent review</strong>
                <code>{work.review.commit}</code>
                <p><AssistantProse text={work.review.summary} /></p>
                {work.review.blocking.length > 0 && (
                  <ul>
                    {work.review.blocking.map((finding) => (
                      <li key={finding}><AssistantProse text={finding} /></li>
                    ))}
                  </ul>
                )}
              </article>
            )}
            {show("verification") && (!embedded || show("review")) && work.changedFiles.length > 0 && (
              <div className="workflow-diff">
                <button
                  className="back-button"
                  aria-expanded={Boolean(shownDiff)}
                  disabled={busy}
                  onClick={() => shownDiff
                    ? setDiff(undefined)
                    : void act(async () =>
                      setDiff({ revision: reviewCommit, text: await api.workflowDiff(chat.id) })
                    )}
                >
                  {shownDiff ? "Hide combined diff" : "Show combined diff"}
                </button>
                {shownDiff && <pre className="snapshot-contents">{shownDiff}</pre>}
              </div>
            )}
            {show("local") && approval && (approval.status === "pending" && checking ? (
              <article className="paper-workflow-card paper-local-approval" aria-label="Permission request">
                <div className="paper-chat-card-heading"><strong>Run the local test?</strong><ChatStatus tone="warning">Approval needed</ChatStatus></div>
                <p className="paper-chat-muted" title={approval.scope.target}>{approval.scope.commit && <>Revision {approval.scope.commit.slice(0, 7)} · </>}{approval.scope.target.split("/").at(-1)}</p>
                <pre className="paper-chat-command">{approval.scope.command.map((arg) => /\s/.test(arg) ? JSON.stringify(arg) : arg).join(" ")}</pre>
                <div className="paper-chat-actions">
                  <button type="button" className="paper-chat-button" data-tone="primary" disabled={busy}
                    onClick={() => void act(() => api.decideWorkflowCheck(chat.id, approval.id, true))}>Approve and run</button>
                  <button type="button" className="paper-chat-button" data-tone="danger" disabled={busy}
                    onClick={() => void act(() => api.decideWorkflowCheck(chat.id, approval.id, false))}>Deny</button>
                </div>
              </article>
            ) : (
              <details className="workflow-approval">
                <summary>Local verification approval · {approval.status}</summary>
                <code>{JSON.stringify(approval.scope.command)}</code>
                <p>Revision <code>{approval.scope.commit}</code></p>
                <p>Folder <code>{approval.scope.target}</code></p>
              </details>
            ))}
            {show("local") && checking && work.request.checkFile && approval?.status !== "pending" &&
              recentLocalCheck?.status !== "passed" &&
              recentLocalCheck?.status !== "waived" && (
              <button
                className="back-button"
                disabled={busy}
                onClick={() =>
                  void act(() => api.requestWorkflowCheck(chat.id))}
              >
                Review local test command
              </button>
            )}
            {show("verification") && checking && work.request.previewFile && (
              <form
                className="workflow-form paper-workflow-card paper-browser-card"
                onSubmit={(event) => event.preventDefault()}
              >
                <div className="paper-chat-card-heading">
                <strong>Verify in the browser</strong>
                <button
                  type="button"
                  className="paper-chat-button"
                  data-tone="primary"
                  onClick={() =>
                    void act(() => api.openWorkflowPreview(chat.id))}
                >
                  Open web preview
                </button>
                </div>
                <p className="paper-chat-muted">Revision {reviewCommit?.slice(0, 7)} · {work.request.previewFile}</p>
                {revision?.criteria[0] && <p><AssistantProse text={revision.criteria[0]} /></p>}
                <label>
                  What did you observe?<textarea
                    value={evidence}
                    onChange={(event) => setEvidence(event.target.value)}
                  />
                </label>
                <div className="paper-chat-actions">
                  <button
                    type="button"
                    className="paper-chat-button"
                    data-tone="danger"
                    disabled={busy || !evidence.trim()}
                    onClick={() =>
                      void act(() =>
                        api.recordBrowserCheck(chat.id, false, evidence)
                      )}
                  >
                    Record failure
                  </button>
                  <button
                    type="button"
                    className="paper-chat-button"
                    data-tone="primary"
                    disabled={busy || !evidence.trim()}
                    onClick={() =>
                      void act(() =>
                        api.recordBrowserCheck(chat.id, true, evidence)
                      )}
                  >
                    Record pass
                  </button>
                </div>
              </form>
            )}
            {show("checks") && work.checks.map((check, index) => !postedChecks.has(index) && (
              <article
                className="activity-event workflow-check"
                id={`workflow-check-${index}`}
                key={index}
                tabIndex={-1}
              >
                <strong>{check.kind === "local" ? "Local" : "Browser"} check · {check.status}</strong>
                <code>{check.commit}</code>
                <time>{new Date(check.at).toLocaleString()}</time>
                <pre className="snapshot-contents">{check.evidence}</pre>
              </article>
            ))}
            {show("status") && work.stage === "blocked" && (
              <button
                className="live-primary-button"
                disabled={busy}
                onClick={() => void act(() => api.fixWorkflow(chat.id))}
              >
                {work.agents.some((agent) => agent.interrupted && agent.status === "failed") ||
                  /^Codex (?:disconnected|input closed)\.$/.test(work.detail ?? "")
                  ? "Resume agent"
                  : work.pendingEdits?.needsCommitSubject
                  ? "Retry review"
                  : work.direct && revision
                  ? "Review fix plan"
                  : chat.checkout || work.direct
                    ? (revision
                      ? (work.review || work.checks.length ? "Create fix task" : "Retry implementation")
                      : "Retry planning")
                    : "Return to plan approval"}
              </button>
            )}
            {show("verification") && checking && !finished && (
              <details className="workflow-waiver">
                <summary>Waive a specific check</summary>
                <form
                  className="workflow-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void act(() =>
                      api.waiveWorkflowCheck(chat.id, waiver, reason)
                    );
                  }}
                >
                  <label>
                    Check<select
                      value={waiver}
                      onChange={(event) =>
                        setWaiver(event.target.value as WorkflowCheck["kind"])}
                    >
                      <option value="local">Local test</option>
                      <option value="browser">Browser verification</option>
                    </select>
                  </label>
                  <label>
                    Reason<textarea
                      required
                      value={reason}
                      onChange={(event) => setReason(event.target.value)}
                    />
                  </label>
                  <button className="back-button" disabled={busy}>
                    Record waiver
                  </button>
                </form>
              </details>
            )}
            {show("report") && work.report && (
              <article className="activity-event">
                <strong>Final report</strong>
                <pre className="snapshot-contents">{work.report}</pre>
                <div className="checkout-actions" aria-label="Verification evidence">
                  {reportChecks.map(({ index, check }) => (
                    <button
                      className="back-button"
                      key={check.kind}
                      onClick={() => {
                        const result = document.getElementById(`workflow-check-${index}`);
                        result?.scrollIntoView({ block: "nearest" });
                        result?.focus({ preventScroll: true });
                      }}
                    >
                      {check.kind === "local" ? "View local test result" : "View browser result"}
                    </button>
                  ))}
                </div>
              </article>
            )}
          </>
        )}
        {!embedded && chat && pendingQuestion && (
          <form
            className="workflow-form"
            onSubmit={(event) => {
              event.preventDefault();
              void act(async () => {
                await api.answerWorkflow(chat.id, pendingQuestion.id, answer);
                setAnswer("");
              });
            }}
          >
            <strong>
              {roleLabel(pendingQuestion.question?.speaker ?? "orchestrator")} asks
            </strong>
            <label>
              <AssistantProse text={pendingQuestion.text} />
              <textarea
                required
                value={answer}
                onChange={(event) => setAnswer(event.target.value)}
              />
            </label>
            <button className="live-primary-button" disabled={busy}>
              Send answer
            </button>
          </form>
        )}
      </div>
    </section>
  );
}
