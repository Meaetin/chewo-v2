import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  Checkout,
  CheckoutReview,
  CheckoutSelection,
  SnapshotFile,
  WorkspaceState,
  WorkstationSession,
} from "../src/shared/contracts";
import { audit } from "./approvals";
import { checkCheckoutConfig, git } from "./git";
import { readProjectFile, validateRelativePath } from "./project-files";
import { StateStore } from "./storage";
import { gitHead, inspectProjectGit } from "./workspace";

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
  private previews = new Map<string, CheckoutReview>();
  private preparing = new Map<string, Promise<Checkout | undefined>>();

  constructor(
    private readonly store: StateStore,
    private readonly directory: string,
  ) {}

  async ensureSession(id: string): Promise<Checkout | undefined> {
    const existing = this.preparing.get(id);
    if (existing) return existing;
    const preparation = this.prepareSession(id).finally(() => this.preparing.delete(id));
    this.preparing.set(id, preparation);
    return preparation;
  }

  private async prepareSession(id: string): Promise<Checkout | undefined> {
    const state = this.store.snapshot();
    const chat = state.sessions.find((item) => item.id === id);
    if (!chat) throw new Error("Chat not found.");
    if (chat.checkout || !chat.projectId || chat.workflow?.direct) return chat.checkout;
    if (chat.setup?.state === "creating") throw new Error("Session worktree setup is in progress.");
    const root = projectRoot(state, chat);
    const project = await inspectProjectGit(root);
    if (project.root !== root) throw new Error("The selected project folder moved.");
    if (project.gitState !== "ready") return;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const directory = await realpath(this.directory);
    const target = {
      branch: `workstation/session-${id}`,
      path: path.join(directory, id),
    };
    const prior = chat.setup?.checkout;
    if (prior && prior.branch !== target.branch && await lstat(prior.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    })) {
      throw new Error("Review the existing worktree from the interrupted setup before retrying.");
    }
    const base = prior?.branch === target.branch && prior.baseCommit
      ? prior.baseCommit
      : await gitHead(root);
    if (!base) throw new Error("The project has no Git base commit.");
    const originalBranch = prior?.branch === target.branch
      ? prior.baseBranch
      : (await git(root, "branch", "--show-current")).trim() || null;
    const setup = { ...target, baseCommit: base, baseBranch: originalBranch };
    await this.store.update((draft) => {
      const current = draft.sessions.find((item) => item.id === id)!;
      if (current.checkout || current.setup?.state === "creating" || current.projectId !== chat.projectId) {
        throw new Error("The chat changed during worktree setup. Retry to continue.");
      }
      current.setup = { state: "creating", detail: "Preparing session worktree.", checkout: setup };
      audit(current, "checkout_started", current.setup.detail);
    });
    try {
      const saved = prior?.branch === target.branch && await lstat(target.path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      let checkout: Checkout;
      if (saved) {
        if (!saved.isDirectory() || await realpath(target.path) !== target.path ||
          (await git(target.path, "rev-parse", "--show-toplevel")).trim() !== target.path ||
          (await git(target.path, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim() !==
            (await git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim() ||
          (await git(target.path, "branch", "--show-current")).trim() !== target.branch ||
          await gitHead(target.path) !== base) {
          throw new Error("The interrupted worktree setup needs inspection before retrying.");
        }
        checkout = { ...target, baseCommit: base, startCommit: base, baseBranch: originalBranch };
      } else {
        const branchCommit = prior?.branch === target.branch
          ? await git(root, "rev-parse", "--verify", "--quiet", `refs/heads/${target.branch}`).then(
            (value) => value.trim(), (error: { code?: number }) => {
              if (error.code === 1) return null;
              throw error;
            })
          : null;
        if (branchCommit && branchCommit !== base) {
          throw new Error("The session branch changed during the interrupted setup.");
        }
        checkout = await this.create(root, base, target, originalBranch, Boolean(branchCommit));
      }
      await this.store.update((draft) => {
        const current = draft.sessions.find((item) => item.id === id)!;
        this.recordCheckout(current, checkout);
      });
      return checkout;
    } catch (error) {
      await this.store.update((draft) => {
        const current = draft.sessions.find((item) => item.id === id)!;
        current.setup = {
          state: "failed", detail: error instanceof Error ? error.message : String(error), checkout: setup,
        };
        audit(current, "checkout_failed", current.setup.detail);
      });
      throw error;
    }
  }

  private recordCheckout(chat: WorkstationSession, checkout: Checkout) {
    chat.checkout = checkout;
    chat.branchName = checkout.branch;
    chat.worktreePath = checkout.path;
    delete chat.setup;
    audit(chat, "checkout_ready", `${checkout.branch} · ${checkout.baseCommit}`);
  }

  async preview(id: string): Promise<CheckoutReview> {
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
    const sources = chat.workflow?.sourceFiles ?? [];
    const sourceEntries = sources.length
      ? await git(root, "ls-tree", "-rz", baseCommit, "--", ...sources)
      : "";
    const baseFiles = new Set(sourceEntries.split("\0").filter(Boolean).map((entry) => entry.slice(entry.indexOf("\t") + 1)));
    const requiredFiles = sources.filter((file) => !baseFiles.has(file));
    const required = new Set(requiredFiles);
    changes.sort((a, b) => Number(required.has(b.slice(3))) - Number(required.has(a.slice(3))));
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
        requiredFiles,
      },
    };
    this.previews.set(id, result);
    return result;
  }

  validateSelection(id: string, selection: CheckoutSelection, expectedBase?: string) {
    this.reviewedSelection(id, selection.id, selection.choice, selection.files, expectedBase);
  }

  private reviewedSelection(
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
    const reviewed = choice === "snapshot" ? selected as SnapshotFile[] : [];
    if (choice !== "cancel") {
      const missing = new Set(saved.preview.requiredFiles);
      for (const file of reviewed) {
        if (file.after !== null) {
          missing.delete(file.path);
        } else if (chat.workflow?.sourceFiles?.includes(file.path)) {
          missing.add(file.path);
        }
      }
      if (missing.size) throw new Error(`Include the planned source files in the worktree: ${[...missing].join(", ")}.`);
    }
    return { saved, chat, root, reviewed };
  }

  async start(
    id: string,
    previewId: string,
    choice: "commit" | "snapshot" | "cancel",
    files: string[],
    expectedBase?: string,
  ) {
    const { saved, chat, root, reviewed } = this.reviewedSelection(id, previewId, choice, files, expectedBase);
    this.previews.delete(id);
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
      for (const file of reviewed) {
        const live = await snapshotFile(root, base, file.path);
        if (JSON.stringify(live) !== JSON.stringify(file)) {
          throw new Error(`Snapshot changed: ${file.path}. Review it again.`);
        }
      }
      const baseBranch = (await git(root, "branch", "--show-current")).trim() || null;
      const checkout = await this.create(root, base, target, baseBranch);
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
          "chore: snapshot selected local files",
          "-m",
          reviewed.map(({ path }) => `- ${path}`).join("\n"),
        );
        checkout.startCommit = (await git(checkout.path, "rev-parse", "HEAD"))
          .trim();
      }
      await this.store.update((draft) => {
        const current = draft.sessions.find((item) => item.id === id)!;
        this.recordCheckout(current, checkout);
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

  private async create(
    root: string,
    revision: string,
    target: { branch: string; path: string },
    baseBranch?: string | null,
    useExistingBranch = false,
  ): Promise<Checkout> {
    await checkCheckoutConfig(root);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const directory = await realpath(this.directory);
    const destination = path.join(directory, path.basename(target.path));
    await git(
      root,
      "worktree",
      "add",
      ...(useExistingBranch ? [destination, target.branch] : ["-b", target.branch, destination, revision]),
    );
    return {
      branch: target.branch,
      path: destination,
      baseCommit: revision,
      startCommit: revision,
      baseBranch,
    };
  }
}
