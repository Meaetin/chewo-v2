import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type {
  FileNode,
  FileStatus,
  ProjectFile,
  ProjectTree,
} from "../src/shared/contracts";
import { checkCheckoutConfig, git } from "./git";

const ignored = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  ".venv",
  "vendor",
  ".codex",
  ".claude",
  ".dev-profile",
  ".ssh",
  ".aws",
]);
const maxEntries = 1200;
const maxDepth = 6;
const maxFileBytes = 512 * 1024;
export const maxAgentFileBytes = 64 * 1024;
export const maxAgentContextBytes = 192 * 1024;

function privateName(name: string): boolean {
  return name === ".env" || name.startsWith(".env.") || name === ".npmrc" ||
    name === ".pypirc" || name === ".netrc" || name === "auth.json" ||
    name === "credentials.json" || /\.(pem|key|p12|pfx)$/.test(name);
}

export function validateRelativePath(relativePath: string): string[] {
  if (
    typeof relativePath !== "string" || !relativePath ||
    relativePath.length > 2048 || path.isAbsolute(relativePath) ||
    relativePath.includes("\0") || relativePath.includes("\\")
  ) {
    throw new Error("Invalid project path.");
  }
  const segments = relativePath.split("/");
  if (
    segments.some((part) =>
      !part || part === "." || part === ".." ||
      ignored.has(part.toLowerCase()) ||
      privateName(part.toLowerCase())
    )
  ) {
    throw new Error("Project path is outside the browsable file set.");
  }
  return segments;
}

export async function resolveProjectFile(
  root: string,
  relativePath: string,
): Promise<{ path: string; relativePath: string; size: number; mtimeMs: number }> {
  const segments = validateRelativePath(relativePath);
  const canonicalRoot = await realpath(root);
  const candidate = path.join(canonicalRoot, ...segments);
  const canonicalFile = await realpath(candidate);
  const within = path.relative(canonicalRoot, canonicalFile);
  if (
    !within || within.startsWith(`..${path.sep}`) || within === ".." ||
    path.isAbsolute(within)
  ) {
    throw new Error("File escapes the selected project.");
  }
  if (candidate !== canonicalFile) {
    throw new Error("Symbolic links cannot be opened in the project viewer.");
  }
  const info = await stat(canonicalFile);
  if (!info.isFile()) {
    throw new Error("This file is not a supported text file.");
  }
  return {
    path: canonicalFile,
    relativePath: segments.join("/"),
    size: info.size,
    mtimeMs: info.mtimeMs,
  };
}

export async function readProjectFile(
  root: string,
  relativePath: string,
): Promise<ProjectFile> {
  const file = await resolveProjectFile(root, relativePath);
  if (file.size > maxFileBytes) {
    throw new Error("This file is not a supported text file.");
  }
  const bytes = await readFile(file.path);
  if (bytes.includes(0)) {
    throw new Error("Binary files cannot be opened in the text viewer.");
  }
  return {
    path: file.relativePath,
    content: bytes.toString("utf8"),
    mtimeMs: file.mtimeMs,
    size: bytes.length,
  };
}

const unmerged = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

function fileStatus(code: string): FileStatus | undefined {
  if (code === "??") return "untracked";
  if (unmerged.has(code)) return "conflicted";
  if (code.includes("D")) return "deleted";
  if (code.includes("R")) return "renamed";
  if (code.includes("C")) return "copied";
  if (code.includes("A")) return "added";
  if (/[MT]/.test(code)) return "modified";
}

async function workingTreeStatuses(root: string) {
  const files = new Map<string, FileStatus>();
  const folders = new Map<string, FileStatus | "mixed">();
  let output: string;
  try {
    await checkCheckoutConfig(root);
    output = await git(root, "status", "--porcelain=v1", "-z", "--untracked-files=all",
      "--ignore-submodules=all", "--renames", "--", ".");
  } catch {
    return { files, folders };
  }

  const records = output.split("\0");
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    const code = record.slice(0, 2);
    // In -z output, rename and copy destinations come before source paths.
    if (/[RC]/.test(code)) index++;
    const status = fileStatus(code);
    if (!status) continue;
    const relativePath = record.slice(3);
    try {
      validateRelativePath(relativePath);
    } catch {
      continue;
    }
    files.set(relativePath, status);
  }

  for (const [filename, status] of files) {
    for (let directory = path.posix.dirname(filename); directory !== ".";
      directory = path.posix.dirname(directory)) {
      const current = folders.get(directory);
      folders.set(directory, current && current !== status ? "mixed" : status);
    }
  }
  return { files, folders };
}

export async function listProjectFiles(
  root: string,
  { includeGitStatus = false } = {},
): Promise<ProjectTree> {
  const canonicalRoot = await realpath(root);
  const statuses = includeGitStatus ? await workingTreeStatuses(canonicalRoot) : undefined;
  let count = 0;
  let truncated = false;
  async function visit(directory: string, depth: number, prefix: string): Promise<FileNode[]> {
    if (depth >= maxDepth) {
      truncated = true;
      return [];
    }
    const entries = (await readdir(directory, { withFileTypes: true })).sort(
      (a, b) => {
        if (a.isDirectory() !== b.isDirectory()) {
          return a.isDirectory() ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
      },
    );
    const nodes: FileNode[] = [];
    for (const entry of entries) {
      const name = entry.name.toLowerCase();
      if (ignored.has(name) || privateName(name)) continue;
      if (count >= maxEntries) {
        truncated = true;
        break;
      }
      const location = path.join(directory, entry.name);
      const info = await lstat(location);
      if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) {
        continue;
      }
      count++;
      const relativePath = prefix + entry.name;
      const node: FileNode = { name: entry.name };
      if (info.isDirectory()) {
        node.children = await visit(location, depth + 1, relativePath + "/");
      }
      const status = (node.children ? statuses?.folders : statuses?.files)?.get(relativePath);
      if (status) node.status = status;
      nodes.push(node);
    }
    return nodes;
  }
  return {
    tree: await visit(canonicalRoot, 0, ""),
    truncated,
    scannedAt: new Date().toISOString(),
  };
}
