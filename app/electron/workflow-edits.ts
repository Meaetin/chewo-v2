import { readFile } from "node:fs/promises";
import { object, rejectCredential } from "./codex";
import type { Edit, TextFile } from "./direct-work";
import { resolveProjectFile } from "./project-files";
import { ensureSafeDestination } from "./worktrees";

const inlineFileBytes = 64 * 1024;
const inlineContextBytes = 192 * 1024;
const editPayloadBytes = 192 * 1024;

export async function readWorkflowFiles(root: string, paths: string[]): Promise<TextFile[]> {
  const files: TextFile[] = [];
  for (const name of paths) {
    await ensureSafeDestination(root, name);
    if (/(^|\/)(package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|\.gitmodules)$/.test(name)) {
      throw new Error("Dependency files are outside this workflow.");
    }
    const file = await resolveProjectFile(root, name).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const content = file ? await readFile(file.path, "utf8") : null;
    if (content !== null) {
      if (/[\0\uFFFD]/.test(content)) throw new Error(`Workflow edits require UTF-8 text: ${name}`);
      rejectCredential(content, `File ${name}`);
    }
    files.push({ path: name, content });
  }
  return files;
}

export function workflowFileContext(files: TextFile[]) {
  let remaining = inlineContextBytes;
  return JSON.stringify(files.map((file) => {
    if (file.content === null) return file;
    const size = Buffer.byteLength(file.content);
    if (size <= inlineFileBytes) {
      const bytes = Buffer.byteLength(JSON.stringify(file));
      if (bytes <= remaining) {
        remaining -= bytes;
        return file;
      }
    }
    return { path: file.path, size, readWith: "read_project_file" };
  }));
}

export function prepareWorkflowEdits(before: TextFile[], scope: string[], value: unknown): Edit[] {
  if (!Array.isArray(value) || !value.length || value.length > scope.length) {
    throw new Error("The agent returned no deliverable edits.");
  }
  const seen = new Set<string>();
  let remaining = editPayloadBytes;
  return value.map((entry) => {
    const edit = object(entry);
    const { path: name } = edit;
    if (typeof name !== "string" || !scope.includes(name) || seen.has(name)) {
      throw new Error("The agent proposed changes outside its assigned text files.");
    }
    seen.add(name);
    const original = before.find((file) => file.path === name)?.content;
    if (original === undefined) throw new Error(`The file was not read for this edit: ${name}.`);

    function consumeText(text: unknown): string {
      if (typeof text !== "string" || /[\0\uFFFD\p{Cs}]/u.test(text)) {
        throw new Error(`The agent proposed an invalid text edit for ${name}.`);
      }
      remaining -= Buffer.byteLength(text);
      if (remaining < 0) throw new Error("The proposed edit payload is too large. Split the changes into smaller edits.");
      rejectCredential(text, `Proposed edit to ${name}`);
      return text;
    }

    if ("content" in edit && !("replacements" in edit)) {
      return { name, content: consumeText(edit.content) };
    }
    if ("content" in edit || original === null ||
      !Array.isArray(edit.replacements) || !edit.replacements.length || edit.replacements.length > 64) {
      throw new Error(`Use a non-empty patch for an existing file or complete contents for a rewrite: ${name}.`);
    }
    const crlf = original.includes("\r\n") && !/(?<!\r)\n/.test(original);
    const replacements = edit.replacements.map((value) => {
      const part = object(value);
      let oldText = consumeText(part.oldText);
      let newText = consumeText(part.newText);
      if (crlf) {
        oldText = oldText.replace(/\r?\n/g, "\r\n");
        newText = newText.replace(/\r?\n/g, "\r\n");
      }
      if (!oldText) throw new Error(`A patch must include the original text in ${name}.`);
      const start = original.indexOf(oldText);
      if (start === -1) throw new Error(`The patch no longer matches ${name}. Read the current file and retry.`);
      if (original.indexOf(oldText, start + 1) !== -1) {
        throw new Error(`A patch matches multiple locations in ${name}. Include more surrounding text.`);
      }
      return { start, end: start + oldText.length, newText };
    }).sort((a, b) => a.start - b.start);

    const pieces: string[] = [];
    let cursor = 0;
    for (const replacement of replacements) {
      if (replacement.start < cursor) throw new Error(`Patch replacements overlap in ${name}.`);
      pieces.push(original.slice(cursor, replacement.start), replacement.newText);
      cursor = replacement.end;
    }
    pieces.push(original.slice(cursor));
    return { name, content: pieces.join("") };
  });
}
