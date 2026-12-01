import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type {
  FileNode,
  ProjectFile,
  ProjectTree,
} from "../src/shared/contracts";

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

export async function readProjectFile(
  root: string,
  relativePath: string,
): Promise<ProjectFile> {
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
  if (!info.isFile() || info.size > maxFileBytes) {
    throw new Error("This file is not a supported text file.");
  }
  const bytes = await readFile(canonicalFile);
  if (bytes.includes(0)) {
    throw new Error("Binary files cannot be opened in the text viewer.");
  }
  return {
    path: segments.join("/"),
    content: bytes.toString("utf8"),
    mtimeMs: info.mtimeMs,
    size: bytes.length,
  };
}

export async function listProjectFiles(root: string): Promise<ProjectTree> {
  const canonicalRoot = await realpath(root);
  let count = 0;
  let truncated = false;
  async function visit(directory: string, depth: number): Promise<FileNode[]> {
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
      nodes.push(
        info.isDirectory()
          ? { name: entry.name, children: await visit(location, depth + 1) }
          : { name: entry.name },
      );
    }
    return nodes;
  }
  return {
    tree: await visit(canonicalRoot, 0),
    truncated,
    scannedAt: new Date().toISOString(),
  };
}
