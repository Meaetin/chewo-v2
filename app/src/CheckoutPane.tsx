import { useState } from "react";
import type {
  CheckoutPreview,
  CheckoutSelection,
  ProjectGitState,
  WorkspaceState,
  WorkstationSession,
} from "./shared/contracts";

export function CheckoutPane({ chat, gitState, onState, onBack, approvePlan }: {
  chat: WorkstationSession | undefined;
  gitState?: ProjectGitState;
  onState: (state: WorkspaceState) => void;
  onBack: () => void;
  approvePlan?: (selection: CheckoutSelection) => Promise<WorkspaceState>;
}) {
  const [review, setReview] = useState<
    { id: string; preview: CheckoutPreview } | null
  >(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const direct = gitState === "none" || gitState === "unborn";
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
        if (choice === "cancel") onBack();
        else onState(await approvePlan({ id: review.id, choice, files: selected }));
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
        {chat?.projectId && !chat.checkout && !review && !direct && (
          <button
            className="live-primary-button"
            disabled={busy}
            onClick={() => void inspect()}
          >
            Review project checkout
          </button>
        )}
        {review && (
          <>
            <p>
              Base commit <code>{review.preview.baseCommit}</code>
            </p>
            {review.preview.dirty && (
              <p>
                Choose which local changes to include. Expand each file to
                review its contents.
              </p>
            )}
            {review.preview.omitted > 0 && (
              <p>
                {review.preview.omitted}{" "}
                unsupported or oversized changes are excluded.
              </p>
            )}
            {review.preview.files.map((file) => (
              <div className="activity-event" key={file.path}>
                <label>
                  <input
                    type="checkbox"
                    checked={selected.includes(file.path)}
                    disabled={busy}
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
            <div className="checkout-actions">
              <button
                className="live-primary-button"
                disabled={busy}
                onClick={() => void start("commit")}
              >
                {approvePlan ? "Approve from last commit" : "Start from last commit"}
              </button>
              {review.preview.files.length > 0 && (
                <button
                  className="live-primary-button"
                  disabled={busy || !selected.length}
                  onClick={() => void start("snapshot")}
                >
                  {approvePlan ? "Approve with selected changes" : "Include selected changes"}
                </button>
              )}
              <button
                className="back-button"
                disabled={busy}
                onClick={() =>
                  void start("cancel")}
              >
                {approvePlan ? "Back to plan" : "Cancel setup"}
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
