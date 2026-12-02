import { useEffect, useRef, useState } from "react";
import type {
  CheckoutReview,
  CheckoutSelection,
  ProjectGitState,
  WorkspaceState,
  WorkstationSession,
} from "./shared/contracts";

export function CheckoutPane({ chat, gitState, onState, onBack, approvePlan, initialReview }: {
  chat: WorkstationSession | undefined;
  gitState?: ProjectGitState;
  onState: (state: WorkspaceState) => void;
  onBack: () => void;
  approvePlan?: (selection: CheckoutSelection) => Promise<void>;
  initialReview?: CheckoutReview;
}) {
  const [review, setReview] = useState<CheckoutReview | null>(initialReview ?? null);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reviewPrompt = useRef<HTMLParagraphElement>(null);
  const inline = Boolean(approvePlan);
  const direct = gitState === "none" || gitState === "unborn";
  const needsCheckout = chat?.projectId && (!chat.checkout || chat.workflow?.replaceCheckout);
  const requiredFiles = review?.preview.requiredFiles ?? [];
  const unavailableFiles = requiredFiles.filter((path) =>
    !review?.preview.files.some((file) => file.path === path && file.after !== null));
  const selectedRequiredFiles = requiredFiles.every((path) => selected.includes(path));
  useEffect(() => {
    if (inline && review) reviewPrompt.current?.focus();
  }, [inline, review]);

  async function inspect() {
    if (!chat) return;
    setBusy(true);
    setError("");
    try {
      setReview(await window.workstation.previewCheckout(chat.id));
      setSelected([]);
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : String(issue));
    } finally {
      setBusy(false);
    }
  }
  async function start(choice: "commit" | "snapshot" | "cancel") {
    if (!chat || !review) return;
    setBusy(true);
    setError("");
    try {
      if (approvePlan) {
        if (choice !== "cancel") await approvePlan({ id: review.id, choice, files: selected });
      } else {
        onState(await window.workstation.startCheckout(
          chat.id,
          review.id,
          choice,
          selected,
        ));
      }
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : String(issue));
    } finally {
      setReview(null);
      setBusy(false);
    }
  }
  const backToPlan = <button type="button" className="back-button" disabled={busy} onClick={onBack}>
    Back to plan
  </button>;
  return (
    <section className={approvePlan ? "inline-checkout" : "activity-view pane-view"} aria-label="Session worktree">
      {!approvePlan && <div className="file-view-header">
        <button className="back-button" onClick={onBack}>← Main chat</button>
        <span className="agent-view-divider" />
        <strong>Session worktree</strong>
      </div>}
      <div className={approvePlan ? "inline-checkout-content" : "activity-list"}>
        {!chat && <p>Create or select a chat to set up its worktree.</p>}
        {chat?.checkout && (
          <dl className="checkout-details">
            <dt>Branch</dt>
            <dd>
              <code>{chat.checkout.branch}</code>
            </dd>
            <dt>Base commit</dt>
            <dd>
              <code>{chat.checkout.baseCommit}</code>
            </dd>
            <dt>Start commit</dt>
            <dd>
              <code>{chat.checkout.startCommit}</code>
            </dd>
            <dt>Folder</dt>
            <dd>
              <code>{chat.checkout.path}</code>
            </dd>
          </dl>
        )}
        {chat?.setup && (
          <p role="status">
            {chat.setup.detail}
            {chat.setup.state === "failed" && chat.setup.checkout && (
              <>
                Review the attempted worktree at{" "}
                <code>{chat.setup.checkout.path}</code>.
              </>
            )}
          </p>
        )}
        {error && <p role="alert">{error}</p>}
        {chat && !chat.projectId && <p>This chat has no project.</p>}
        {chat?.projectId && !chat.checkout && direct && (
          <p>This project uses direct folder edits. Ask for a change in the chat and approve the plan there.</p>
        )}
        {needsCheckout && !review && !direct && (
          <div className="checkout-actions">
            <button
              type="button"
              className="live-primary-button"
              disabled={busy}
              onClick={() => void inspect()}
            >
              {busy ? "Checking local changes…" : "Review project checkout"}
            </button>
            {approvePlan && backToPlan}
          </div>
        )}
        {review && (
          <>
            {approvePlan && (
              <p ref={reviewPrompt} tabIndex={-1}>
                {requiredFiles.length
                  ? "Include the required local files so the agent has the source covered by the plan."
                  : review.preview.dirty
                  ? "This project has uncommitted changes. Start from the last commit or choose which local changes to include."
                  : "Confirm the starting commit for this plan."}
              </p>
            )}
            <p>
              Base commit <code>{review.preview.baseCommit}</code>
            </p>
            {unavailableFiles.length > 0 && (
              <p role="alert">Required files could not be included: {unavailableFiles.join(", ")}. Commit the files and prepare a new plan.</p>
            )}
            {review.preview.files.length > 0 && (
              <p>{approvePlan ? "Expand each file to review its contents."
                : "Choose which local changes to include. Expand each file to review its contents."}</p>
            )}
            {review.preview.omitted > 0 && (
              <p>
                {review.preview.omitted}{" "}
                unsupported or oversized changes are excluded.
              </p>
            )}
            {review.preview.files.length > 0 && (
              <div className="checkout-review-files">
                {review.preview.files.map((file) => (
                  <div className="activity-event" key={file.path}>
                    <label>
                      <input
                        type="checkbox"
                        checked={selected.includes(file.path)}
                        disabled={busy || (file.after === null && Boolean(chat?.workflow?.sourceFiles?.includes(file.path)))}
                        onChange={(event) =>
                          setSelected(
                            event.target.checked
                              ? [...selected, file.path]
                              : selected.filter((item) =>
                                item !== file.path
                              ),
                          )}
                      />{" "}
                      {file.path}
                      {requiredFiles.includes(file.path) ? " (required)" : ""}
                      {file.executable ? " (executable)" : ""}
                    </label>
                    <details>
                      <summary>Review contents</summary>
                      <h4>Base commit</h4>
                      <pre className="snapshot-contents">{file.before ?? "File absent"}</pre>
                      <h4>Working copy</h4>
                      <pre className="snapshot-contents">{file.after ?? "File deleted"}</pre>
                    </details>
                  </div>
                ))}
              </div>
            )}
            <div className="checkout-actions">
              <button
                className="live-primary-button"
                disabled={busy || requiredFiles.length > 0}
                onClick={() => void start("commit")}
              >
                {approvePlan ? "Approve from last commit" : "Start from last commit"}
              </button>
              {review.preview.files.length > 0 && (
                <button
                  className="live-primary-button"
                  disabled={busy || !selected.length || !selectedRequiredFiles}
                  onClick={() => void start("snapshot")}
                >
                  {approvePlan ? "Approve with selected changes" : "Include selected changes"}
                </button>
              )}
              {approvePlan ? backToPlan : <button
                className="back-button"
                disabled={busy}
                onClick={() =>
                  void start("cancel")}
              >
                Cancel setup
              </button>}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
