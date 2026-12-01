import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ChangedPath } from "../src/shared/contracts";

const run = promisify(execFile);
export type Edit = { name: string; content: string; destination: string };
export type TextFile = { path: string; content: string | null };

export async function describeEdits(before: TextFile[], edits: Edit[]) {
  const files: ChangedPath[] = [];
  let diff = "";
  const temp = await mkdtemp(path.join(tmpdir(), "workstation-folder-diff-"));
  const oldFile = path.join(temp, "before");
  const newFile = path.join(temp, "after");
  try {
    for (const edit of edits) {
      const original = before.find((file) => file.path === edit.name)!.content;
      if (original === edit.content) continue;
      await writeFile(oldFile, original ?? "", { mode: 0o600 });
      await writeFile(newFile, edit.content, { mode: 0o600 });
      const name = JSON.stringify(edit.name);
      let patch = await run("/usr/bin/diff", [
        "-u", "-L", original === null ? "/dev/null" : name, "-L", name, oldFile, newFile,
      ], { maxBuffer: 512 * 1024, timeout: 5_000 }).then(({ stdout }) => stdout)
        .catch((error: { code?: number; stdout?: string }) => {
          if (error.code === 1 && typeof error.stdout === "string") return error.stdout;
          throw error;
        });
      if (!patch && original === null) patch = `New empty file ${name}\n`;
      const lines = patch.split("\n").slice(2);
      files.push({
        path: edit.name,
        added: lines.filter((line) => line.startsWith("+")).length,
        removed: lines.filter((line) => line.startsWith("-")).length,
      });
      diff += patch;
      if (diff.length > 100_000) throw new Error("The proposed diff is too large for review.");
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  if (!files.length) throw new Error("The agent returned no changes.");
  return { diff, files };
}

export async function atomicFolderWrite(destination: string, content: string) {
  const directory = path.dirname(destination);
  await mkdir(directory, { recursive: true });
  const temp = path.join(directory, `.workstation-${randomUUID()}`);
  try {
    const current = await stat(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    await writeFile(temp, content, { flag: "wx", mode: current ? current.mode & 0o777 : 0o666 });
    await rename(temp, destination);
  } finally {
    await rm(temp, { force: true });
  }
}
