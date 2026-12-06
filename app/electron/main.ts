import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  protocol,
  session,
  shell,
} from "electron";
import path from "node:path";
import { mkdir, readFile } from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { CheckoutSelection, WorkflowCheck, WorkflowRequest } from "../src/shared/contracts";
import type { ProviderSelection } from "../src/shared/provider-controls";
import { specialistRoles, type SpecialistRole } from "../src/shared/agent-roster";
import { CodexProvider } from "./codex";
import { ConversationService } from "./conversations";
import { ProjectCommandService } from "./project-commands";
import { SpecialistChatService } from "./specialist-chat";
import { listProjectFiles, readProjectFile } from "./project-files";
import { StateStore } from "./storage";
import { TerminalManager } from "./terminals";
import {
  createTerminalListGate,
  runTerminalAppSmoke,
  runTerminalRendererSmoke,
  runTerminalRestartSmoke,
  runTerminalSmoke,
} from "./terminal-smoke";
import { WorkspaceService } from "./workspace";
import { WorktreeService } from "./worktrees";
import { WorkflowService } from "./workflows";
import { isPullRequestUrl } from "./publish-workflow";
import { openPreview, previewScheme } from "./workflow-preview";

const appScheme = "workstation-app";
const appOrigin = `${appScheme}://local`;
const appURL = `${appOrigin}/index.html`;
const appAssets = new Map([
  ["/index.html", "text/html; charset=utf-8"],
  ["/renderer.js", "text/javascript; charset=utf-8"],
  ["/renderer.css", "text/css; charset=utf-8"],
  ["/fonts/InterVariable.woff2", "font/woff2"],
  ["/fonts/IBMPlexMono-Regular.woff2", "font/woff2"],
]);

let mainWindow: BrowserWindow | null = null;
let terminalManager: TerminalManager;
let conversations: ConversationService;
let specialists: SpecialistChatService;
let workflows: WorkflowService;
let closing = false;
let shutdownComplete = false;
let smokeExitCode = 0;
const smoke = process.argv.includes("--smoke");
const terminalSmoke = process.argv.includes("--smoke-terminal");
const terminalSmokeProfileArg = "--terminal-smoke-profile=";
const terminalSmokeProfile = terminalSmoke
  ? process.argv.find((arg) => arg.startsWith(terminalSmokeProfileArg))?.slice(terminalSmokeProfileArg.length)
  : undefined;
const terminalSmokeRestart = !!terminalSmokeProfile && process.argv.includes("--terminal-smoke-restart");
const dev = !app.isPackaged && process.argv.includes("--workstation-dev");
if (dev) {
  let quitRequested = false;
  const quit = () => {
    if (quitRequested) return;
    quitRequested = true;
    app.quit();
  };
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
}
if (terminalSmokeProfile) {
  app.setPath("userData", terminalSmokeProfile);
} else if (smoke || terminalSmoke) {
  const directory = mkdtempSync(
    path.join(tmpdir(), "workstation-renderer-smoke-"),
  );
  app.setPath("userData", directory);
  app.once("quit", () => rmSync(directory, { recursive: true, force: true }));
}
const canLaunch = smoke || terminalSmoke || app.requestSingleInstanceLock();
if (!canLaunch) app.quit();
protocol.registerSchemesAsPrivileged([appScheme, previewScheme].map((scheme) => ({
  scheme,
  privileges: { standard: true, secure: true, supportFetchAPI: true },
})));
app.on("second-instance", () => {
  if (mainWindow?.isMinimized()) mainWindow.restore();
  mainWindow?.focus();
});

function createWindow() {
  const narrow = terminalSmoke || process.argv.includes("--narrow");
  const window = new BrowserWindow({
    width: narrow ? 860 : 1440,
    height: narrow ? 620 : 900,
    minWidth: 860,
    minHeight: 620,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#090c10" : "#ffffff",
    titleBarStyle: "hidden",
    trafficLightPosition: { x: 12, y: 17 },
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      devTools: !app.isPackaged,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-frame-navigate", (event) => event.preventDefault());
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.webContents.on("did-fail-load", (_event, code, description) => {
    if (smoke || terminalSmoke) {
      process.stderr.write(`Renderer load failed (${code}): ${description}\n`);
      app.exit(1);
    }
  });
  void window.loadURL(appURL);
  mainWindow = window;
}

app.whenReady().then(async () => {
  if (!canLaunch) return;
  if (terminalSmoke && !terminalSmokeProfile) {
    await runTerminalAppSmoke(app.getAppPath());
    app.quit();
    return;
  }
  const exerciseTerminals = terminalSmoke && !terminalSmokeRestart;
  const terminalListGate = exerciseTerminals ? createTerminalListGate() : undefined;
  if (exerciseTerminals) await runTerminalSmoke();
  const store = new StateStore(
    path.join(app.getPath("userData"), "workspace-state.json"),
  );
  await store.load();
  const workspace = new WorkspaceService(store);
  if (exerciseTerminals) {
    const fixture = path.join(app.getPath("userData"), "terminal-fixture");
    await mkdir(fixture);
    await workspace.addProjectFromPath(fixture);
  }
  await workspace.refreshProjectGit(store.snapshot().activeProjectId).catch(() => {});
  const providerRoot = path.join(app.getPath("userData"), "provider");
  await mkdir(providerRoot, { recursive: true, mode: 0o700 });
  const provider = new CodexProvider(providerRoot);
  const notify = (
    data: import("../src/shared/contracts").ConversationUpdate,
  ) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("provider:update", data);
    }
  };
  const worktrees = new WorktreeService(
    store,
    path.join(app.getPath("userData"), "worktrees"),
  );
  const roles = ["orchestrator", ...specialistRoles] as const;
  const instructions = Object.fromEntries(
    await Promise.all(roles.map(async (role) => [
      role,
      await readFile(path.join(__dirname, "roles", `${role}.md`), "utf8"),
    ])),
  ) as Record<typeof roles[number], string>;
  const commands = new ProjectCommandService(store, notify);
  specialists = new SpecialistChatService(store, provider, instructions, notify, worktrees, commands);
  workflows = new WorkflowService(
    store,
    worktrees,
    provider,
    instructions,
    (event) => {
      notify(event);
      specialists.wake(event.sessionId);
    },
    undefined,
    commands,
  );
  conversations = new ConversationService(store, provider, notify, workflows, specialists, worktrees, commands);
  const previews = new Map<string, { revision: string; verify: () => Promise<void> }>();
  function terminalIsVisible(id: string): boolean {
    const state = store.snapshot();
    const record = state.terminals.find((item) => item.id === id);
    return !!record && record.projectId === state.activeProjectId &&
      (record.sessionId === null || record.sessionId === state.activeSessionId);
  }
  const terminalContents = () => {
    const contents = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : undefined;
    return contents?.isDestroyed() ? undefined : contents;
  };
  terminalManager = new TerminalManager(
    store,
    (data) => {
      if (terminalIsVisible(data.id)) {
        terminalContents()?.send("terminal:data", data);
      }
    },
    // The renderer can still have an in-flight list from an inactive scope.
    (data) => terminalContents()?.send("terminal:exit", data),
    (data) => terminalContents()?.send("terminal:error", data),
  );
  function isMainRenderer(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) {
    return event.sender === mainWindow?.webContents &&
      event.senderFrame === event.sender.mainFrame &&
      event.senderFrame?.url === appURL;
  }
  function fromWindow(event: Electron.IpcMainInvokeEvent): void {
    if (!isMainRenderer(event)) {
      throw new Error("Unknown renderer.");
    }
  }
  function projectPath(projectId: string): string {
    if (typeof projectId !== "string") throw new Error("Invalid project ID.");
    const state = store.snapshot();
    if (state.activeProjectId !== projectId) {
      throw new Error("Project is not active.");
    }
    const project = state.projects.find((item) => item.id === projectId);
    if (!project) throw new Error("Project not found.");
    return project.path;
  }
  ipcMain.handle("workspace:get-state", (event) => {
    fromWindow(event);
    return workspace.snapshot();
  });
  ipcMain.handle(
    "workflow:start",
    (event, id: string, request: WorkflowRequest) => {
      fromWindow(event);
      return workflows.start(id, request);
    },
  );
  ipcMain.handle("workflow:approve", (event, id: string, revision: string, checkout?: CheckoutSelection) => {
    fromWindow(event);
    if (typeof revision !== "string") {
      throw new Error("Review the current plan before approving it.");
    }
    return workflows.approve(id, revision, checkout);
  });
  ipcMain.handle("workflow:request-plan-changes", (event, id: string, revision: string, feedback: string) => {
    fromWindow(event);
    return workflows.requestPlanChanges(id, revision, feedback);
  });
  ipcMain.handle("workflow:decline", (event, id: string) => {
    fromWindow(event);
    return workflows.decline(id);
  });
  ipcMain.handle("workflow:stop", (event, id: string) => {
    fromWindow(event);
    return workflows.stop(id);
  });
  ipcMain.handle("workflow:stop-agent", (event, id: string, agentId: string) => {
    fromWindow(event);
    return workflows.stopAgent(id, agentId);
  });
  ipcMain.handle("workflow:message-agent", (event, id: string, agentId: string, text: string) => {
    fromWindow(event);
    return workflows.messageAgent(id, agentId, text);
  });
  ipcMain.handle(
    "workflow:revise-contract",
    (event, id: string, contract: string) => {
      fromWindow(event);
      return workflows.reviseContract(id, contract);
    },
  );
  ipcMain.handle("workflow:request-check", (event, id: string) => {
    fromWindow(event);
    return workflows.requestCheck(id);
  });
  ipcMain.handle(
    "workflow:answer",
    (event, id: string, question: string, text: string) => {
      fromWindow(event);
      return workflows.answer(id, question, text);
    },
  );
  ipcMain.handle(
    "workflow:check",
    (event, id: string, approval: string, approved: boolean) => {
      fromWindow(event);
      return workflows.decideCheck(id, approval, approved);
    },
  );
  ipcMain.handle("workflow:fix", (event, id: string) => {
    fromWindow(event);
    return workflows.fix(id);
  });
  ipcMain.handle(
    "workflow:waive",
    (event, id: string, kind: WorkflowCheck["kind"], reason: string) => {
      fromWindow(event);
      return workflows.waive(id, kind, reason);
    },
  );
  ipcMain.handle("workflow:preview", async (event, id: string) => {
    fromWindow(event);
    const preview = await workflows.preview(id);
    const verify = await openPreview(preview.root, preview.file, preview.commit, mainWindow!, preview.direct);
    previews.set(id, { revision: preview.commit, verify });
  });
  ipcMain.handle(
    "workflow:browser",
    async (event, id: string, passed: boolean, evidence: string) => {
      fromWindow(event);
      if (passed) {
        const opened = previews.get(id);
        if (!opened || opened.revision !== (await workflows.preview(id)).commit) {
          throw new Error("Open and test this revision in the preview before recording a pass.");
        }
        await opened.verify();
      }
      return workflows.recordBrowser(id, passed, evidence);
    },
  );
  ipcMain.handle("workflow:retry-publication", (event, id: string) => {
    fromWindow(event);
    return workflows.retryPublication(id);
  });
  ipcMain.handle("workflow:open-pr", (event, id: string) => {
    fromWindow(event);
    const state = store.snapshot();
    const publication = state.sessions.find((chat) => chat.id === id && id === state.activeSessionId)
      ?.workflow?.publication;
    if (publication?.status !== "published" || !isPullRequestUrl(publication.url)) {
      throw new Error("This chat has no published GitHub pull request.");
    }
    return shell.openExternal(publication.url);
  });
  ipcMain.handle("workflow:diff", (event, id: string) => {
    fromWindow(event);
    return workflows.diff(id);
  });
  ipcMain.handle("provider:controls", (event) => {
    fromWindow(event);
    return provider.controls();
  });
  ipcMain.handle("provider:send", (event, id: string, text: string, attachments?: unknown, selection?: ProviderSelection) => {
    fromWindow(event);
    return conversations.send(id, text, attachments, selection);
  });
  ipcMain.handle("specialist:send", (event, id: string, role: SpecialistRole, text: string, attachments?: unknown, selection?: ProviderSelection) => {
    fromWindow(event);
    return specialists.send(id, role, text, attachments, selection);
  });
  ipcMain.handle("specialist:retry", (event, id: string, messageId: string) => {
    fromWindow(event);
    return specialists.retry(id, messageId);
  });
  ipcMain.handle("specialist:answer", (event, id: string, questionId: string, text: string) => {
    fromWindow(event);
    return specialists.answer(id, questionId, text);
  });
  ipcMain.handle("specialist:stop", (event, id: string, agentId: string) => {
    fromWindow(event);
    return specialists.stop(id, agentId);
  });
  ipcMain.handle("command:set-mode", (event, id: string, mode: "ask" | "automatic") => {
    fromWindow(event);
    return commands.setMode(id, mode);
  });
  ipcMain.handle("command:decide", (event, id: string, approvalId: string, approved: boolean) => {
    fromWindow(event);
    return commands.decide(id, approvalId, approved);
  });
  ipcMain.handle("provider:retry", (event, id: string) => {
    fromWindow(event);
    return conversations.retry(id);
  });
  ipcMain.handle("provider:cancel", (event, id: string) => {
    fromWindow(event);
    return conversations.cancel(id);
  });
  ipcMain.handle(
    "provider:answer",
    (event, id: string, questionId: string, text: string) => {
      fromWindow(event);
      return conversations.answer(id, questionId, text);
    },
  );
  ipcMain.handle("workspace:choose-project", async (event) => {
    fromWindow(event);
    const window = mainWindow!;
    const result = await dialog.showOpenDialog(window, {
      title: "Choose a project folder",
      buttonLabel: "Add Project",
      properties: ["openDirectory"],
    });
    if (result.canceled || !result.filePaths[0] || window.isDestroyed()) return null;
    return workspace.addProjectFromPath(result.filePaths[0]);
  });
  ipcMain.handle("workspace:select-project", (event, projectId: string | null) => {
    fromWindow(event);
    return workspace.selectProject(projectId);
  });
  ipcMain.handle("workspace:create-session", (event, projectId: string | null) => {
    fromWindow(event);
    return workspace.createSession(projectId);
  });
  ipcMain.handle("workspace:configure-new-chat", (event, id: string, projectId: string | null, mode: "auto" | "ask") => {
    fromWindow(event);
    return workspace.configureNewChat(id, projectId, mode);
  });
  ipcMain.handle("workspace:select-session", (event, sessionId: string) => {
    fromWindow(event);
    return workspace.selectSession(sessionId);
  });
  ipcMain.handle(
    "workspace:add-user-message",
    (event, sessionId: string, text: string) => {
      fromWindow(event);
      return workspace.addUserMessage(sessionId, text);
    },
  );
  ipcMain.handle(
    "workspace:update-layout",
    (event, rightOpen: boolean, rightWidth: number) => {
      fromWindow(event);
      return workspace.updateLayout(rightOpen, rightWidth);
    },
  );
  ipcMain.handle("files:list", (event, projectId: string) => {
    fromWindow(event);
    const root = projectPath(projectId);
    const state = store.snapshot();
    return listProjectFiles(
      state.sessions.find((chat) => chat.id === state.activeSessionId && chat.projectId === projectId)
        ?.worktreePath ?? root,
      { includeGitStatus: true },
    );
  });
  ipcMain.handle(
    "files:read",
    (event, projectId: string, relativePath: string) => {
      fromWindow(event);
      const root = projectPath(projectId);
      const state = store.snapshot();
      return readProjectFile(
        state.sessions.find((chat) => chat.id === state.activeSessionId)
          ?.worktreePath ?? root,
        relativePath,
      );
    },
  );
  ipcMain.handle("checkout:preview", (event, id: string) => {
    fromWindow(event);
    return worktrees.preview(id);
  });
  ipcMain.handle(
    "checkout:start",
    (
      event,
      id: string,
      previewId: string,
      choice: "commit" | "snapshot" | "cancel",
      files: string[],
    ) => {
      fromWindow(event);
      return worktrees.start(id, previewId, choice, files);
    },
  );
  ipcMain.handle(
    "terminal:create",
    (
      event,
      projectId: string,
      sessionId: string | null,
      placement: "sidebar" | "main",
    ) => {
      fromWindow(event);
      return terminalManager.create(projectId, sessionId, placement);
    },
  );
  ipcMain.handle(
    "terminal:list",
    (event, projectId: string, sessionId: string | null) => {
      fromWindow(event);
      projectPath(projectId);
      if (store.snapshot().activeSessionId !== sessionId) {
        throw new Error("Chat is not active.");
      }
      const records = terminalManager.list(projectId, sessionId);
      return terminalListGate?.reply(records) ?? records;
    },
  );
  ipcMain.handle("terminal:write", (event, id: string, data: string) => {
    fromWindow(event);
    terminalManager.write(id, data);
  });
  ipcMain.handle(
    "terminal:resize",
    (event, id: string, cols: number, rows: number) => {
      fromWindow(event);
      terminalManager.resize(id, cols, rows);
    },
  );
  ipcMain.handle(
    "terminal:move",
    (event, id: string, placement: "sidebar" | "main") => {
      fromWindow(event);
      return terminalManager.move(id, placement);
    },
  );
  ipcMain.handle("terminal:close", (event, id: string) => {
    fromWindow(event);
    return terminalManager.close(id);
  });
  let rendererTimeout: ReturnType<typeof setTimeout> | undefined;
  if (smoke || terminalSmoke) {
    process.stdout.write("Electron ready.\n");
    rendererTimeout = setTimeout(() => {
      process.stderr.write("Renderer did not mount within 10 seconds.\n");
      app.exit(1);
    }, 10_000).unref();
  }
  session.defaultSession.setPermissionRequestHandler((
    _webContents,
    _permission,
    callback,
  ) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.on("will-download", (event) => event.preventDefault());
  session.defaultSession.webRequest.onBeforeRequest((details, respond) => {
    respond({ cancel: !details.url.startsWith(`${appOrigin}/`) });
  });
  protocol.handle(appScheme, async (request) => {
    const url = new URL(request.url);
    const contentType = appAssets.get(url.pathname);
    if (request.method !== "GET" || url.host !== "local" || !contentType) {
      return new Response(null, { status: 404 });
    }
    const asset = await readFile(path.join(__dirname, url.pathname.slice(1)));
    return new Response(new Uint8Array(asset), {
      headers: { "Content-Type": contentType, "X-Content-Type-Options": "nosniff" },
    });
  });
  ipcMain.on("renderer:ready", (event) => {
    if (!isMainRenderer(event) || !rendererTimeout) return;
    clearTimeout(rendererTimeout);
    rendererTimeout = undefined;
    process.stdout.write("Renderer mounted.\n");
    if (terminalSmoke) {
      const verification = terminalListGate
        ? runTerminalRendererSmoke(mainWindow!, terminalListGate)
        : runTerminalRestartSmoke(mainWindow!);
      void verification.catch((error) => {
        smokeExitCode = 1;
        process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
      }).finally(() => app.quit());
    } else if (smoke) {
      app.quit();
    }
  });
  ipcMain.handle("app:info", (event) => {
    fromWindow(event);
    return { version: app.getVersion(), platform: process.platform };
  });
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch((error) => {
  if (smoke || terminalSmoke) {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  } else {
    dialog.showErrorBox("Agent Workstation could not start", String(error));
  }
  app.exit(1);
});

app.on("before-quit", (event) => {
  if (shutdownComplete || !terminalManager) return;
  event.preventDefault();
  if (closing) return;
  closing = true;
  void Promise.allSettled([
    terminalManager.shutdown(),
    conversations.shutdown(),
    specialists.shutdown(),
    workflows.shutdown(),
  ]).then((results) => {
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [String(result.reason)] : []
    );
    if (failures.length) {
      closing = false;
      if (smoke || terminalSmoke) {
        process.stderr.write(`${failures.join("\n")}\n`);
        app.exit(1);
      } else {
        dialog.showErrorBox("Could not finish shutting down", failures.join("\n"));
      }
      return;
    }
    shutdownComplete = true;
    if (smokeExitCode) app.exit(smokeExitCode);
    else app.quit();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
