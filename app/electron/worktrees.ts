import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  Checkout,
  CheckoutPreview,
  SnapshotFile,
  WorkspaceState,
  WorkstationSession,
} from "../src/shared/contracts";
import { audit } from "./approvals";
import { checkCheckoutConfig, git } from "./git";
import { readProjectFile, validateRelativePath } from "./project-files";
import { StateStore } from "./storage";

export function activeChat(
  state: WorkspaceState,
  id: string,
): WorkstationSession {
  const chat = state.sessions.find((item) =>
    item.id === id && item.projectId === state.activeProjectId
  );
  if (!chat || state.activeSessionId !== id) {
    throw new Error("Select this chat first.");
  }
  return chat;
}

function projectRoot(state: WorkspaceState, chat: WorkstationSession): string {
  const project = state.projects.find((item) => item.id === chat.projectId);
  if (!project) throw new Error("Select a project to create a worktree.");
  return project.path;
}

async function snapshotFile(
  root: string,
  revision: string,
  name: string,
): Promise<SnapshotFile> {
  validateRelativePath(name);
  if (/\.(pem|key|p12|pfx)$/i.test(name)) throw new Error("Private key file.");
  const entry = await git(root, "ls-tree", revision, "--", name);
  let before: string | null = null;
  if (entry) {
    if (!/^100[67][45][45] blob /.test(entry)) {
      throw new Error("Only regular files can be included.");
    }
    if (
      Number(await git(root, "cat-file", "-s", `${revision}:${name}`)) >
        128 * 1024
    ) throw new Error("Snapshot file exceeds 128 KiB.");
    before = await git(root, "cat-file", "blob", `${revision}:${name}`);
    if (/[\0\uFFFD]/.test(before)) {
      throw new Error("Only UTF-8 text can be included.");
    }
  }
  const info = await lstat(path.join(root, name)).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    },
  );
  if (!info && before === null) throw new Error("File no longer exists.");
  const after = info ? (await readProjectFile(root, name)).content : null;
  if (
    after !== null &&
    (/[\0\uFFFD]/.test(after) || Buffer.byteLength(after) > 128 * 1024)
  ) {
    throw new Error("Only UTF-8 text up to 128 KiB can be included.");
  }
  return {
    path: name,
    before,
    after,
    executable: Boolean(info && (info.mode & 0o111)),
  };
}

export async function ensureSafeDestination(
  root: string,
  name: string,
): Promise<string> {
  const pieces = validateRelativePath(name);
  let location = root;
  for (const [index, piece] of pieces.entries()) {
    location = path.join(location, piece);
    const info = await lstat(location).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info) continue;
    if (index === pieces.length - 1 ? !info.isFile() : !info.isDirectory()) {
      throw new Error("Snapshot path crosses a symbolic link or special file.");
    }
  }
  return location;
}

export class WorktreeService {
  private previews = new Map<
    string,
    { id: string; preview: CheckoutPreview }
  >();

  constructor(
    private readonly store: StateStore,
    private readonly directory: string,
  ) {}

  async preview(id: string) {
    const state = this.store.snapshot();
    const chat = activeChat(state, id);
    if (chat.checkout || chat.setup?.state === "creating") {
      throw new Error("This chat already has a worktree or setup in progress.");
    }
    const root = projectRoot(state, chat);
    await checkCheckoutConfig(root);
    const baseCommit = await git(root, "rev-parse", "--verify", "HEAD^{commit}")
      .then((output) => output.trim()).catch(() => {
        throw new Error(
          "Create a Git commit before starting work in this project.",
        );
      });
    const changes = (await git(
      root,
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--untracked-files=all",
    ))
      .split("\0").filter(Boolean);
    const files: SnapshotFile[] = [];
    for (const line of changes.slice(0, 40)) {
      if (/^(DD|AU|UD|UA|DU|AA|UU)/.test(line)) continue;
      try {
        const file = await snapshotFile(root, baseCommit, line.slice(3));
        if (
          JSON.stringify(files).length + JSON.stringify(file).length <=
            512 * 1024
        ) files.push(file);
      } catch {
        // Unsupported files stay in the original checkout and are counted below.
      }
    }
    const result = {
      id: randomUUID(),
      preview: {
        baseCommit,
        dirty: changes.length > 0,
        files,
        omitted: changes.length - files.length,
      },
    };
    this.previews.set(id, result);
    return result;
  }

  async start(
    id: string,
    previewId: string,
    choice: "commit" | "snapshot" | "cancel",
    files: string[],
    expectedBase?: string,
  ) {
    if (
      !["commit", "snapshot", "cancel"].includes(choice) ||
      !Array.isArray(files) || files.length > 40
    ) {
      throw new Error("Invalid setup choice.");
    }
    const saved = this.previews.get(id);
    if (!saved || previewId !== saved.id) {
      throw new Error("Inspect the project again before starting.");
    }
    if (expectedBase && saved.preview.baseCommit !== expectedBase) {
      throw new Error("The project base changed after planning. Prepare a new plan.");
    }
    this.previews.delete(id);
    const state = this.store.snapshot();
    const chat = activeChat(state, id);
    const root = projectRoot(state, chat);
    const selected = [...new Set(files)].map((file) =>
      saved.preview.files.find((item) => item.path === file)
    );
    if (
      choice === "snapshot" &&
      (!selected.length || selected.some((item) => !item))
    ) {
      throw new Error("Select files shown in the reviewed snapshot.");
    }
    const suffix = randomUUID();
    const target = {
      branch: `workstation/session-${suffix}`,
      path: path.join(this.directory, suffix),
    };
    await this.store.update((draft) => {
      const current = activeChat(draft, id);
      if (current.checkout || current.setup?.state === "creating") {
        throw new Error("Worktree setup already started.");
      }
      current.setup = choice === "cancel"
        ? { state: "cancelled", detail: "Setup cancelled." }
        : {
          state: "creating",
          detail: "Preparing session worktree.",
          checkout: target,
        };
      audit(
        current,
        choice === "cancel" ? "checkout_cancelled" : "checkout_started",
        current.setup.detail,
      );
    });
    if (choice === "cancel") return this.store.snapshot();

    try {
      await checkCheckoutConfig(root);
      const base = (await git(root, "rev-parse", "--verify", "HEAD^{commit}"))
        .trim();
      if (base !== saved.preview.baseCommit) {
        throw new Error("HEAD changed. Review the new base commit.");
      }
      const reviewed = choice === "snapshot" ? selected as SnapshotFile[] : [];
      for (const file of reviewed) {
        const live = await snapshotFile(root, base, file.path);
        if (JSON.stringify(live) !== JSON.stringify(file)) {
          throw new Error(`Snapshot changed: ${file.path}. Review it again.`);
        }
      }
      const checkout = await this.create(root, base, target);
      for (const file of reviewed) {
        const destination = await ensureSafeDestination(
          checkout.path,
          file.path,
        );
        if (file.after === null) {
          await rm(destination, { force: true });
        } else {
          await mkdir(path.dirname(destination), { recursive: true });
          await writeFile(destination, file.after, {
            mode: file.executable ? 0o755 : 0o644,
          });
          await git(checkout.path, "add", "--", file.path);
          await git(
            checkout.path,
            "update-index",
            file.executable ? "--chmod=+x" : "--chmod=-x",
            "--",
            file.path,
          );
        }
      }
      if (reviewed.length) {
        await git(
          checkout.path,
          "add",
          "-A",
          "--",
          ...reviewed.map((file) => file.path),
        );
        await git(
          checkout.path,
          "-c",
          "user.name=Agent Workstation",
          "-c",
          "user.email=workstation@localhost",
          "commit",
          "--allow-empty",
          "-m",
          "Record selected session snapshot",
        );
        checkout.startCommit = (await git(checkout.path, "rev-parse", "HEAD"))
          .trim();
      }
      await this.store.update((draft) => {
        const current = draft.sessions.find((item) => item.id === id)!;
        current.checkout = checkout;
        current.branchName = checkout.branch;
        current.worktreePath = checkout.path;
        delete current.setup;
        audit(current, "checkout_ready", `${checkout.branch} · ${base}`);
        if (reviewed.length) {
          audit(
            current,
            "snapshot_recorded",
            `${checkout.startCommit} · ${
              reviewed.map((f) => f.path).join(", ")
            }`,
          );
        }
      });
    } catch (error) {
      await this.store.update((draft) => {
        const current = draft.sessions.find((item) => item.id === id)!;
        current.setup = {
          state: "failed",
          detail: error instanceof Error ? error.message : String(error),
          checkout: target,
        };
        audit(current, "checkout_failed", current.setup.detail);
      });
    }
    return this.store.snapshot();
  }

  async createTask(
    sessionId: string,
    taskId: string,
    base?: string,
  ): Promise<Checkout> {
    const session = this.store.snapshot().sessions.find((item) =>
      item.id === sessionId
    );
    const task = session?.tasks.find((item) => item.id === taskId);
    if (!session?.checkout || !task?.owner || task.checkout) {
      throw new Error(
        "A session worktree and an unassigned worktree for an owned task are required.",
      );
    }
    const revision = (await git(session.checkout.path, "rev-parse", "HEAD"))
      .trim();
    if (base && revision !== base) {
      throw new Error("The integration baseline changed before task checkout.");
    }
    const suffix = randomUUID();
    const checkout = await this.create(session.checkout.path, revision, {
      branch: `workstation/task-${suffix}`,
      path: path.join(this.directory, suffix),
    });
    await this.store.update((draft) => {
      const chat = draft.sessions.find((item) => item.id === sessionId)!;
      chat.tasks.find((item) => item.id === taskId)!.checkout = checkout;
      audit(
        chat,
        "task_checkout_ready",
        `${taskId} · ${checkout.branch} · ${revision}`,
      );
    });
    return checkout;
  }

  private async create(
    root: string,
    revision: string,
    target: { branch: string; path: string },
  ): Promise<Checkout> {
    await checkCheckoutConfig(root);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const directory = await realpath(this.directory);
    const destination = path.join(directory, path.basename(target.path));
    await git(
      root,
      "worktree",
      "add",
      "-b",
      target.branch,
      destination,
      revision,
    );
    return {
      branch: target.branch,
      path: destination,
      baseCommit: revision,
      startCommit: revision,
    };
  }
}
