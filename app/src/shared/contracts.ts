export type ProjectGitState = "none" | "unborn" | "ready";

export type Project = {
  id: string;
  name: string;
  path: string;
  createdAt: string;
  lastSessionId?: string;
  gitState?: ProjectGitState;
};

export type Message = {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  createdAt: string;
  question?: { status: "waiting" | "answered" | "closed"; speaker?: string };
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
  checkout?: Checkout;
  ownedFiles?: string[];
  resources?: string[];
  contractCommit?: string;
  integration?: {
    state:
      | "queued"
      | "editing"
      | "ready"
      | "integrated"
      | "applied"
      | "conflict"
      | "superseded";
    taskCommit?: string;
    integratedCommit?: string;
    files?: string[];
    conflicts?: string[];
    detail?: string;
  };
};

export type Checkout = {
  branch: string;
  path: string;
  baseCommit: string;
  startCommit: string;
};
export type SetupStatus = {
  state: "creating" | "failed" | "cancelled";
  detail: string;
  checkout?: { branch: string; path: string };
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
};
export type CheckoutSelection = {
  id: string;
  choice: "commit" | "snapshot";
  files: string[];
};
export type ApprovalScope = {
  action:
    | "dependency_install"
    | "local_check"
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

export type WorkstationSession = {
  id: string;
  projectId: string | null;
  provider: "codex";
  mode?: "auto" | "ask";
  title: string;
  branchName: string | null;
  worktreePath: string | null;
  messages: Message[];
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
  | "integration"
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
  status: "running" | "waiting" | "done" | "failed";
  threadId?: string;
  turnId?: string;
  transcript: string[];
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
export type WorkflowRecord = {
  request: WorkflowRequest;
  stage: WorkflowStage;
  revisions: {
    note: string;
    criteria: string[];
    at: string;
    contract?: string;
    contractCommit?: string;
    projectBase?: string;
    plannedHead?: string;
    folderBase?: string;
  }[];
  agents: WorkflowAgent[];
  question?: { id: string; agentId: string; text: string };
  changedFiles: ChangedPath[];
  checkApprovalId?: string;
  checks: WorkflowCheck[];
  review?: { commit: string; blocking: string[]; summary: string };
  direct?: { root: string; revision?: string; diff?: string };
  detail?: string;
  report?: string;
};

export type ProviderConversation = {
  threadId?: string;
  turnId?: string;
  projectTools?: boolean;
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

export type FileNode = { name: string; children?: FileNode[] };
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
  sendToProvider(sessionId: string, text: string): Promise<WorkspaceState>;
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
  ): Promise<WorkspaceState>;
  declineWorkflowPlan(sessionId: string): Promise<WorkspaceState>;
  stopWorkflow(sessionId: string): Promise<WorkspaceState>;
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
  workflowDiff(sessionId: string): Promise<string>;
  updateLayout(rightOpen: boolean, rightWidth: number): Promise<WorkspaceState>;
  previewCheckout(
    sessionId: string,
  ): Promise<{ id: string; preview: CheckoutPreview }>;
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
