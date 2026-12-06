import { contextBridge, ipcRenderer } from "electron";
import type {
  ConversationUpdate,
  TerminalDataEvent,
  TerminalErrorEvent,
  TerminalExitEvent,
  WorkstationBridge,
} from "../src/shared/contracts";

const bridge: WorkstationBridge = {
  getAppInfo: () => ipcRenderer.invoke("app:info"),
  signalReady: () => ipcRenderer.send("renderer:ready"),
  getState: () => ipcRenderer.invoke("workspace:get-state"),
  startWorkflow: (id, request) =>
    ipcRenderer.invoke("workflow:start", id, request),
  stopWorkflow: (id) => ipcRenderer.invoke("workflow:stop", id),
  stopWorkflowAgent: (id, agentId) => ipcRenderer.invoke("workflow:stop-agent", id, agentId),
  messageWorkflowAgent: (id, agentId, text) => ipcRenderer.invoke("workflow:message-agent", id, agentId, text),
  reviseWorkflowContract: (id, contract) =>
    ipcRenderer.invoke("workflow:revise-contract", id, contract),
  approveWorkflowPlan: (id, revision, checkout) =>
    ipcRenderer.invoke("workflow:approve", id, revision, checkout),
  declineWorkflowPlan: (id) => ipcRenderer.invoke("workflow:decline", id),
  requestPlanChanges: (id, revision, feedback) => ipcRenderer.invoke("workflow:request-plan-changes", id, revision, feedback),
  requestWorkflowCheck: (id) =>
    ipcRenderer.invoke("workflow:request-check", id),
  answerWorkflow: (id, question, text) =>
    ipcRenderer.invoke("workflow:answer", id, question, text),
  decideWorkflowCheck: (id, approval, approved) =>
    ipcRenderer.invoke("workflow:check", id, approval, approved),
  recordBrowserCheck: (id, passed, evidence) =>
    ipcRenderer.invoke("workflow:browser", id, passed, evidence),
  waiveWorkflowCheck: (id, kind, reason) =>
    ipcRenderer.invoke("workflow:waive", id, kind, reason),
  fixWorkflow: (id) => ipcRenderer.invoke("workflow:fix", id),
  openWorkflowPreview: (id) => ipcRenderer.invoke("workflow:preview", id),
  retryWorkflowPublication: (id) => ipcRenderer.invoke("workflow:retry-publication", id),
  openWorkflowPullRequest: (id) => ipcRenderer.invoke("workflow:open-pr", id),
  workflowDiff: (id) => ipcRenderer.invoke("workflow:diff", id),
  getProviderControls: () => ipcRenderer.invoke("provider:controls"),
  setCommandApprovalMode: (id, mode) => ipcRenderer.invoke("command:set-mode", id, mode),
  decideProjectCommand: (id, approvalId, approved) => ipcRenderer.invoke("command:decide", id, approvalId, approved),
  sendToProvider: (id, text, attachments, selection) => ipcRenderer.invoke("provider:send", id, text, attachments, selection),
  sendToSpecialist: (id, role, text, attachments, selection) => ipcRenderer.invoke("specialist:send", id, role, text, attachments, selection),
  answerSpecialist: (id, questionId, text) => ipcRenderer.invoke("specialist:answer", id, questionId, text),
  retrySpecialistMessage: (id, messageId) => ipcRenderer.invoke("specialist:retry", id, messageId),
  stopSpecialist: (id, agentId) => ipcRenderer.invoke("specialist:stop", id, agentId),
  retryProvider: (id) => ipcRenderer.invoke("provider:retry", id),
  cancelProvider: (id) => ipcRenderer.invoke("provider:cancel", id),
  answerProvider: (id, questionId, text) =>
    ipcRenderer.invoke("provider:answer", id, questionId, text),
  onConversationUpdate: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      update: ConversationUpdate,
    ) => listener(update);
    ipcRenderer.on("provider:update", handler);
    return () => ipcRenderer.removeListener("provider:update", handler);
  },
  chooseProject: () => ipcRenderer.invoke("workspace:choose-project"),
  selectProject: (projectId) =>
    ipcRenderer.invoke("workspace:select-project", projectId),
  createSession: (projectId) =>
    ipcRenderer.invoke("workspace:create-session", projectId),
  configureNewChat: (id, projectId, mode) =>
    ipcRenderer.invoke("workspace:configure-new-chat", id, projectId, mode),
  selectSession: (sessionId) =>
    ipcRenderer.invoke("workspace:select-session", sessionId),
  addUserMessage: (sessionId, text) =>
    ipcRenderer.invoke("workspace:add-user-message", sessionId, text),
  updateLayout: (rightOpen, rightWidth) =>
    ipcRenderer.invoke("workspace:update-layout", rightOpen, rightWidth),
  previewCheckout: (id) => ipcRenderer.invoke("checkout:preview", id),
  startCheckout: (id, previewId, choice, files) =>
    ipcRenderer.invoke("checkout:start", id, previewId, choice, files),
  listProjectFiles: (projectId) => ipcRenderer.invoke("files:list", projectId),
  readProjectFile: (projectId, relativePath) =>
    ipcRenderer.invoke("files:read", projectId, relativePath),
  createTerminal: (projectId, sessionId, placement) =>
    ipcRenderer.invoke("terminal:create", projectId, sessionId, placement),
  listTerminals: (projectId, sessionId) =>
    ipcRenderer.invoke("terminal:list", projectId, sessionId),
  writeTerminal: (id, data) => ipcRenderer.invoke("terminal:write", id, data),
  resizeTerminal: (id, cols, rows) =>
    ipcRenderer.invoke("terminal:resize", id, cols, rows),
  moveTerminal: (id, placement) =>
    ipcRenderer.invoke("terminal:move", id, placement),
  closeTerminal: (id) => ipcRenderer.invoke("terminal:close", id),
  onTerminalData: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      detail: TerminalDataEvent,
    ) => listener(detail);
    ipcRenderer.on("terminal:data", handler);
    return () => ipcRenderer.removeListener("terminal:data", handler);
  },
  onTerminalExit: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      detail: TerminalExitEvent,
    ) => listener(detail);
    ipcRenderer.on("terminal:exit", handler);
    return () => ipcRenderer.removeListener("terminal:exit", handler);
  },
  onTerminalError: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      detail: TerminalErrorEvent,
    ) => listener(detail);
    ipcRenderer.on("terminal:error", handler);
    return () => ipcRenderer.removeListener("terminal:error", handler);
  },
};

contextBridge.exposeInMainWorld("workstation", bridge);
