import { randomUUID } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type {
  ChatAttachment,
  Project,
  ProjectGitState,
  WorkspaceState,
  WorkstationSession,
} from "../src/shared/contracts";
import { StateStore } from "./storage";
import { git } from "./git";

function activateProject(state: WorkspaceState, project: Project | null) {
  state.activeProjectId = project?.id ?? null;
  const chats = state.sessions.filter((item) => item.projectId === state.activeProjectId)
    .reverse();
  state.activeSessionId =
    chats.find((item) => item.id === project?.lastSessionId)?.id ??
      chats.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]?.id ??
      null;
}

async function findProjectRoot(folder: string): Promise<string | null> {
  try {
    const root = await git(folder, "rev-parse", "--show-toplevel");
    return await realpath(root.replace(/\n$/, ""));
  } catch (error) {
    const failure = error as { code?: number; stderr?: string };
    if (failure.code !== 128 || !/^fatal: not a git repository \(/.test(failure.stderr ?? "")) {
      throw new Error("Git could not read this folder as a working repository.");
    }
  }
  const metadata = await lstat(path.join(folder, ".git")).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    },
  );
  if (metadata) throw new Error("Git metadata already exists in this folder and could not be read.");
  return null;
}

export async function gitHead(root: string): Promise<string | null> {
  try {
    return (await git(root, "rev-parse", "--verify", "--quiet", "HEAD^{commit}")).trim();
  } catch (error) {
    if ((error as { code?: number }).code === 1) return null;
    throw error;
  }
}

export async function inspectProjectGit(folder: string): Promise<{
  root: string;
  gitState: ProjectGitState;
}> {
  const canonical = await realpath(folder);
  if (!(await stat(canonical)).isDirectory()) throw new Error("Choose a project folder.");
  const root = await findProjectRoot(canonical);
  return root === null
    ? { root: canonical, gitState: "none" }
    : { root, gitState: await gitHead(root) ? "ready" : "unborn" };
}

export class WorkspaceService {
  constructor(private readonly store: StateStore) {}

  snapshot(): WorkspaceState {
    return this.store.snapshot();
  }

  async addProjectFromPath(selectedPath: string): Promise<WorkspaceState> {
    const { root, gitState } = await inspectProjectGit(selectedPath);
    await this.store.update((draft) => {
      let project = draft.projects.find((item) => item.path === root);
      if (!project) {
        project = {
          id: randomUUID(),
          name: path.basename(root),
          path: root,
          createdAt: new Date().toISOString(),
        };
        draft.projects.push(project);
      }
      project.gitState = gitState;
      activateProject(draft, project);
    });
    return this.snapshot();
  }

  async refreshProjectGit(id: string | null) {
    const project = this.store.snapshot().projects.find((item) => item.id === id);
    if (!project) return;
    if (await realpath(project.path) !== project.path) throw new Error("The project folder moved.");
    const { gitState } = await inspectProjectGit(project.path);
    if (project.gitState !== gitState) {
      await this.store.update((draft) => {
        const current = draft.projects.find((item) => item.id === id);
        if (current) current.gitState = gitState;
      });
    }
    return gitState;
  }

  async selectProject(projectId: string | null): Promise<WorkspaceState> {
    await this.refreshProjectGit(projectId).catch(() => {});
    await this.store.update((draft) => {
      if (projectId === null) return activateProject(draft, null);
      const project = draft.projects.find((item) => item.id === projectId);
      if (!project) throw new Error("Project not found.");
      activateProject(draft, project);
    });
    return this.snapshot();
  }

  async createSession(projectId: string | null): Promise<WorkspaceState> {
    await this.refreshProjectGit(projectId).catch(() => {});
    await this.store.update((draft) => {
      const project = draft.projects.find((item) => item.id === projectId);
      if (!project && projectId !== null) throw new Error("Project not found.");
      const now = new Date().toISOString();
      const id = randomUUID();
      const session: WorkstationSession = {
        id,
        projectId,
        provider: "codex",
        title: "New chat",
        branchName: null,
        worktreePath: null,
        messages: [],
        tasks: [],
        audit: [{
          id: randomUUID(),
          at: now,
          action: "session_created",
          detail: "New chat created without a branch.",
        }],
        createdAt: now,
        updatedAt: now,
      };
      draft.sessions.push(session);
      if (project) project.lastSessionId = id;
      draft.activeProjectId = projectId;
      draft.activeSessionId = id;
    });
    return this.snapshot();
  }

  async configureNewChat(id: string, projectId: string | null, mode: "auto" | "ask") {
    if (mode !== "auto" && mode !== "ask") throw new Error("Invalid chat mode.");
    await this.refreshProjectGit(projectId).catch(() => {});
    await this.store.update((draft) => {
      const chat = draft.sessions.find((item) => item.id === id && item.id === draft.activeSessionId);
      if (!chat || chat.messages.length || chat.checkout || chat.setup ||
        chat.conversation || chat.workflow) {
        throw new Error("Choose the project and mode before starting the chat.");
      }
      const project = draft.projects.find((item) => item.id === projectId);
      if (!project && projectId !== null) throw new Error("Project not found.");
      const previous = draft.projects.find((item) => item.lastSessionId === id);
      if (previous) delete previous.lastSessionId;
      if (project) project.lastSessionId = id;
      chat.projectId = projectId;
      chat.mode = mode;
      draft.activeProjectId = projectId;
    });
    return this.snapshot();
  }

  async selectSession(sessionId: string): Promise<WorkspaceState> {
    const projectId = this.store.snapshot().sessions.find((item) => item.id === sessionId)?.projectId;
    await this.refreshProjectGit(projectId ?? null).catch(() => {});
    await this.store.update((draft) => {
      const session = draft.sessions.find((item) => item.id === sessionId);
      if (!session) throw new Error("Chat not found.");
      const project = draft.projects.find((item) =>
        item.id === session.projectId
      );
      if (!project && session.projectId !== null) throw new Error("Project not found.");
      if (project) project.lastSessionId = session.id;
      draft.activeProjectId = session.projectId;
      draft.activeSessionId = session.id;
    });
    return this.snapshot();
  }

  async addUserMessage(
    sessionId: string,
    text: string,
    attachments: ChatAttachment[] = [],
  ): Promise<WorkspaceState> {
    if (typeof text !== "string" || !text.trim() || text.length > 20_000) {
      throw new Error("Message must contain 1–20,000 characters.");
    }
    await this.store.update((draft) => {
      const session = draft.sessions.find((item) => item.id === sessionId);
      if (!session) throw new Error("Chat not found.");
      const now = new Date().toISOString();
      const first = session.messages.length === 0;
      session.messages.push({
        id: randomUUID(),
        role: "user",
        text: text.trim(),
        ...(attachments.length > 0 ? { attachments } : {}),
        createdAt: now,
      });
      if (first) session.title = text.trim().split(/\r?\n/)[0]!.slice(0, 60);
      session.audit.push({
        id: randomUUID(),
        at: now,
        action: "message_added",
        detail: "User message saved locally.",
      });
      session.updatedAt = now;
    });
    return this.snapshot();
  }

  async updateLayout(
    rightOpen: boolean,
    rightWidth: number,
  ): Promise<WorkspaceState> {
    if (typeof rightOpen !== "boolean" || !Number.isFinite(rightWidth)) {
      throw new Error("Invalid layout.");
    }
    await this.store.update((draft) => {
      draft.ui = {
        rightOpen,
        rightWidth: Math.max(280, Math.min(520, Math.round(rightWidth))),
      };
    });
    return this.snapshot();
  }
}
