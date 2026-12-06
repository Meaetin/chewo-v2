import type { SpecialistRole } from "./agent-roster";
import type { ChatImage } from "./chat-attachments";
import type { ProviderContextUsage, ProviderControls, ProviderSelection } from "./provider-controls";

export type ProjectGitState = "none" | "unborn" | "ready";

export type Project = {
  id: string;
  name: string;
  path: string;
  createdAt: string;
  lastSessionId?: string;
  gitState?: ProjectGitState;
};

export type ChatAttachment = { name: string; text: string; kind?: never } |
  ({ name: string; kind: "image" } & ChatImage);

export type Message = {
  id: string;
  role: "user" | "assistant" | "system";
  agentId?: string;
  editActivityId?: string;
  recipientId?: string;
  delivery?: { status: "queued" | "starting" | "delivered" | "failed" | "stopped"; detail?: string };
  attachments?: ChatAttachment[];
  providerSelection?: ProviderSelection;
  text: string;
  createdAt: string;
  replyTo?: string;
  workflow?: WorkflowChatItem;
  command?: { approvalId: string; reason: string; automatic?: boolean; result?: CommandResult };
  question?: {
    status: "waiting" | "answered" | "closed";
    speaker?: string;
  };
};

export type TaskRecord = {
  id: string;
  title: string;
  status:
    | "queued"
    | "running"
    | "waiting"
    | "blocked"
    | "failed"
    | "cancelled"
    | "completed";
  owner: string | null;
  dependencies: string[];
  acceptanceCriteria: string[];
  evidence: string[];
  updatedAt: string;
  ownedFiles?: string[];
  resources?: string[];
  integration?: {
    state:
      | "queued"
      | "editing"
      | "applied"
      | "superseded";
    files?: string[];
    detail?: string;
  };
};

export type Checkout = {
  branch: string;
  path: string;
  baseCommit: string;
  startCommit: string;
  baseBranch?: string | null;
};
export type SetupStatus = {
  state: "creating" | "failed" | "cancelled";
  detail: string;
  checkout?: { branch: string; path: string; baseCommit?: string; baseBranch?: string | null };
};
export type SnapshotFile = {
  path: string;
  before: string | null;
  after: string | null;
  executable: boolean;
};
export type CheckoutPreview = {
  baseCommit: string;
  dirty: boolean;
  files: SnapshotFile[];
  omitted: number;
  requiredFiles: string[];
};
export type CheckoutReview = { id: string; preview: CheckoutPreview };
export type CheckoutSelection = {
  id: string;
  choice: "commit" | "snapshot";
  files: string[];
};
export type WorkflowPlanApproval =
  | { kind: "approved"; state: WorkspaceState }
  | { kind: "checkout_review_required"; checkout: CheckoutReview };
export type CommandResult = {
  status: "completed" | "failed" | "cancelled" | "interrupted";
  exitCode: number | null;
  output: string;
  detail?: string;
};

export type ApprovalScope = {
  action:
    | "dependency_install"
    | "local_check"
    | "project_command"
    | "remote_check"
    | "push_pr"
    | "update_pr"
    | "merge"
    | "deploy"
    | "rollback";
  target: string;
  command: string[];
  packages: string[];
  lifecycleScripts: string[];
  commit: string | null;
  diffDigest: string | null;
  lockfileDigest: string | null;
};
export type ActionApproval = {
  id: string;
  scope: ApprovalScope;
  digest: string;
  status: "pending" | "approved" | "denied" | "used";
};

export type AuditEvent = {
  id: string;
  at: string;
  action: string;
  detail: string;
};

export type CommandApprovalMode = "ask" | "automatic";

export type WorkstationSession = {
  id: string;
  projectId: string | null;
  provider: "codex";
  mode?: "auto" | "ask";
  commandApprovalMode?: CommandApprovalMode;
  title: string;
  branchName: string | null;
  worktreePath: string | null;
  messages: Message[];
  specialists?: SpecialistThread[];
  tasks: TaskRecord[];
  audit: AuditEvent[];
  createdAt: string;
  updatedAt: string;
  checkout?: Checkout;
  setup?: SetupStatus;
  approvals?: ActionApproval[];
  conversation?: ProviderConversation;
  workflow?: WorkflowRecord;
};

export type SpecialistThread = {
  id: string;
  role: SpecialistRole;
  status: "idle" | "running" | "waiting" | "failed" | "stopped";
  threadId?: string;
  questionTools?: boolean;
  commandTools?: boolean;
  activeMessageId?: string;
  activity?: AgentActivityEvent[];
};

export type AgentActivityEvent = {
  id: string;
  title: string;
  status: "completed" | "failed";
  output: string;
  at: string;
};

export type WritingAssignment = {
  key: string;
  title: string;
  role: "web" | "backend";
  files: string[];
  dependencies: string[];
  resources: string[];
};

export type ParallelPlan = {
  contract: string;
  assignments: WritingAssignment[];
};

export type WorkflowRequest = {
  intent: string;
  files: string[];
  checkFile?: string;
  previewFile?: string;
  parallel?: ParallelPlan;
};
export type WorkflowStage =
  | "planning"
  | "plan_review"
  | "execution"
  | "review"
  | "verification"
  | "blocked"
  | "completed"
  | "completed_with_waiver";
export type WorkflowAgent = {
  id: string;
  role: string;
  task: string;
  taskId?: string;
  status: "running" | "waiting" | "done" | "failed" | "stopped";
  interrupted?: boolean;
  threadId?: string;
  turnId?: string;
  transcript: string[];
  activity?: AgentActivityEvent[];
};
export type ChangedPath = {
  path: string;
  added: number | null;
  removed: number | null;
};
export type WorkflowCheck = {
  kind: "local" | "browser";
  status: "passed" | "failed" | "waived";
  commit: string;
  evidence: string;
  at: string;
};
export type PlanRevision = {
  note: string;
  criteria: string[];
  at: string;
  contract?: string;
  projectBase?: string;
  plannedHead?: string;
  folderBase?: string;
  retryReason?: string;
};
export type WorkflowReview = { commit: string; blocking: string[]; summary: string };
export type WorkflowChatItem =
  | { kind: "plan"; revision: PlanRevision; request: WorkflowRequest; directRoot?: string }
  | { kind: "plan_approved" | "plan_declined" | "plan_changes_requested"; planId?: string }
  | { kind: "assignment"; taskId: string; assignee: string }
  | { kind: "review"; review: WorkflowReview }
  | { kind: "local_approval"; approvalId: string }
  | { kind: "check"; check: WorkflowCheck; index: number }
  | { kind: "completion"; report: string; evidenceIndexes: number[] }
  | { kind: "blocked" | "stopped" | "local_approved" | "agent_stopped" };
export type WorkflowRecord = {
  request: WorkflowRequest;
  stage: WorkflowStage;
  revisions: PlanRevision[];
  planMessageId?: string;
  activeTaskIds?: string[];
  sourceMessageId?: string;
  sourceFiles?: string[];
  pendingEdits?: { head: string; tree: string; needsCommitSubject?: boolean };
  reviewMessageId?: string;
  agents: WorkflowAgent[];
  changedFiles: ChangedPath[];
  checkApprovalId?: string;
  checks: WorkflowCheck[];
  review?: WorkflowReview;
  direct?: { root: string; revision?: string; diff?: string };
  detail?: string;
  report?: string;
  publication?:
    | { status: "publishing"; commit: string }
    | { status: "published"; commit: string; url: string }
    | { status: "failed"; commit: string; detail: string };
};

export type ProviderConversation = {
  threadId?: string;
  turnId?: string;
  projectTools?: boolean;
  commandTools?: boolean;
  rosterTools?: boolean;
  sharedThrough?: string;
  selection?: ProviderSelection;
  contextUsage?: ProviderContextUsage;
  status: "running" | "waiting" | "completed" | "cancelled" | "failed";
  question?: { id: string; text: string };
  detail?: string;
};
export type ConversationUpdate = { sessionId: string; streaming?: string };

export type TerminalRecord = {
  id: string;
  projectId: string;
  sessionId: string | null;
  title: string;
  cwd: string;
  placement: "sidebar" | "main";
  history: string;
  startedAt: string;
  endedAt: string | null;
  endReason: "exited" | "app_closed" | "user_closed" | null;
  exitCode: number | null;
};

export type WorkspaceState = {
  version: 1;
  projects: Project[];
  sessions: WorkstationSession[];
  terminals: TerminalRecord[];
  activeProjectId: string | null;
  activeSessionId: string | null;
  ui: { rightOpen: boolean; rightWidth: number };
};

export type FileStatus =
  | "untracked" | "added" | "modified" | "deleted" | "renamed" | "copied"
  | "conflicted";
export type FileNode = {
  name: string;
  children?: FileNode[];
  status?: FileStatus | "mixed";
};
export type ProjectTree = {
  tree: FileNode[];
  truncated: boolean;
  scannedAt: string;
};
export type ProjectFile = {
  path: string;
  content: string;
  mtimeMs: number;
  size: number;
};
export type TerminalDataEvent = { id: string; data: string };
export type TerminalExitEvent = {
  id: string;
  endedAt: string;
  endReason: TerminalRecord["endReason"];
  exitCode: number | null;
};
export type TerminalErrorEvent = { message: string };

export interface WorkstationBridge {
  getAppInfo(): Promise<{ version: string; platform: string }>;
  signalReady(): void;
  getState(): Promise<WorkspaceState>;
  chooseProject(): Promise<WorkspaceState | null>;
  selectProject(projectId: string | null): Promise<WorkspaceState>;
  createSession(projectId: string | null): Promise<WorkspaceState>;
  configureNewChat(sessionId: string, projectId: string | null, mode: "auto" | "ask"): Promise<WorkspaceState>;
  selectSession(sessionId: string): Promise<WorkspaceState>;
  addUserMessage(sessionId: string, text: string): Promise<WorkspaceState>;
  getProviderControls(): Promise<ProviderControls>;
  decideProjectCommand(sessionId: string, approvalId: string, approved: boolean): Promise<WorkspaceState>;
  setCommandApprovalMode(sessionId: string, mode: CommandApprovalMode): Promise<WorkspaceState>;
  sendToProvider(sessionId: string, text: string, attachments?: ChatAttachment[], selection?: ProviderSelection): Promise<WorkspaceState>;
  sendToSpecialist(sessionId: string, role: SpecialistRole, text: string, attachments?: ChatAttachment[], selection?: ProviderSelection): Promise<WorkspaceState>;
  answerSpecialist(sessionId: string, questionId: string, text: string): Promise<void>;
  retrySpecialistMessage(sessionId: string, messageId: string): Promise<WorkspaceState>;
  stopSpecialist(sessionId: string, agentId: string): Promise<WorkspaceState>;
  retryProvider(sessionId: string): Promise<WorkspaceState>;
  cancelProvider(sessionId: string): Promise<void>;
  answerProvider(
    sessionId: string,
    questionId: string,
    answer: string,
  ): Promise<void>;
  onConversationUpdate(
    listener: (event: ConversationUpdate) => void,
  ): () => void;
  startWorkflow(
    sessionId: string,
    request: WorkflowRequest,
  ): Promise<WorkspaceState>;
  approveWorkflowPlan(
    sessionId: string,
    revision: string,
    checkout?: CheckoutSelection,
  ): Promise<WorkflowPlanApproval>;
  declineWorkflowPlan(sessionId: string): Promise<WorkspaceState>;
  requestPlanChanges(sessionId: string, revision: string, feedback: string): Promise<WorkspaceState>;
  stopWorkflow(sessionId: string): Promise<WorkspaceState>;
  stopWorkflowAgent(sessionId: string, agentId: string): Promise<WorkspaceState>;
  messageWorkflowAgent(sessionId: string, agentId: string, text: string): Promise<WorkspaceState>;
  reviseWorkflowContract(
    sessionId: string,
    contract: string,
  ): Promise<WorkspaceState>;
  requestWorkflowCheck(sessionId: string): Promise<WorkspaceState>;
  answerWorkflow(
    sessionId: string,
    questionId: string,
    text: string,
  ): Promise<void>;
  decideWorkflowCheck(
    sessionId: string,
    approvalId: string,
    approved: boolean,
  ): Promise<WorkspaceState>;
  recordBrowserCheck(
    sessionId: string,
    passed: boolean,
    evidence: string,
  ): Promise<WorkspaceState>;
  waiveWorkflowCheck(
    sessionId: string,
    kind: WorkflowCheck["kind"],
    reason: string,
  ): Promise<WorkspaceState>;
  fixWorkflow(sessionId: string): Promise<WorkspaceState>;
  openWorkflowPreview(sessionId: string): Promise<void>;
  retryWorkflowPublication(id: string): Promise<WorkspaceState>;
  openWorkflowPullRequest(id: string): Promise<void>;
  workflowDiff(sessionId: string): Promise<string>;
  updateLayout(rightOpen: boolean, rightWidth: number): Promise<WorkspaceState>;
  previewCheckout(
    sessionId: string,
  ): Promise<CheckoutReview>;
  startCheckout(
    sessionId: string,
    previewId: string,
    choice: "commit" | "snapshot" | "cancel",
    files: string[],
  ): Promise<WorkspaceState>;
  listProjectFiles(projectId: string): Promise<ProjectTree>;
  readProjectFile(
    projectId: string,
    relativePath: string,
  ): Promise<ProjectFile>;
  createTerminal(
    projectId: string,
    sessionId: string | null,
    placement: TerminalRecord["placement"],
  ): Promise<TerminalRecord>;
  listTerminals(
    projectId: string,
    sessionId: string | null,
  ): Promise<TerminalRecord[]>;
  writeTerminal(id: string, data: string): Promise<void>;
  resizeTerminal(id: string, cols: number, rows: number): Promise<void>;
  moveTerminal(
    id: string,
    placement: TerminalRecord["placement"],
  ): Promise<TerminalRecord>;
  closeTerminal(id: string): Promise<void>;
  onTerminalData(listener: (event: TerminalDataEvent) => void): () => void;
  onTerminalExit(listener: (event: TerminalExitEvent) => void): () => void;
  onTerminalError(listener: (event: TerminalErrorEvent) => void): () => void;
}
