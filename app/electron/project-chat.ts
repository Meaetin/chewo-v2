import { createReadStream } from "node:fs";
import { realpath } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { FileNode } from "../src/shared/contracts";
import { rejectCredential, safeText, type ProviderTool } from "./codex";
import { listProjectFiles, readProjectFile, resolveProjectFile } from "./project-files";

export const sharedChatReplyStyle =
  "Lead with the result or blocker. For several findings, use short Markdown bullets and keep routine tool steps in Activity. " +
  "Set exact quotes and code apart with Markdown. Cite relevant files once using short labels and project-relative links. " +
  "Keep important caveats visible and expand when the user asks for detail.";

const text = { type: "string" };
const texts = { type: "array", items: text };
const positiveInteger = { type: "integer", minimum: 1 };
const nonnegativeInteger = { type: "integer", minimum: 0 };
const maxReadBytes = 32 * 1024;
const maxReadLines = 500;
const maxSearchResults = 30;
const schema = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: "object", properties, required, additionalProperties: false,
});

function filenames(nodes: FileNode[], prefix = ""): string[] {
  return nodes.flatMap((node) => node.children
    ? filenames(node.children, `${prefix}${node.name}/`)
    : [`${prefix}${node.name}`]);
}

function integerOption(value: unknown, fallback: number, minimum: number, maximum: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}.`);
  }
  return value as number;
}

function prefixWithinBytes(value: string, limit: number): string {
  let length = 0;
  let bytes = 0;
  for (const character of value) {
    const size = Buffer.byteLength(character);
    if (bytes + size > limit) break;
    bytes += size;
    length += character.length;
  }
  return value.slice(0, length);
}

async function* fileLines(filename: string, signal: AbortSignal): AsyncGenerator<string> {
  const input = createReadStream(filename, { encoding: "utf8", signal });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      signal.throwIfAborted();
      if (line.includes("\0") || line.includes("\uFFFD")) {
        throw new Error("This tool reads UTF-8 text files only.");
      }
      yield line;
    }
  } finally {
    lines.close();
    input.destroy();
  }
}

async function readLines(
  filename: string,
  relativePath: string,
  signal: AbortSignal,
  startLine: number,
  lineCount: number,
  startColumn: number,
): Promise<string> {
  const output: string[] = [];
  let lineNumber = 0;
  let bytes = 0;
  let next: { line: number; column: number } | null = null;
  let reachedStart = false;
  for await (const line of fileLines(filename, signal)) {
    lineNumber++;
    if (lineNumber < startLine) continue;
    reachedStart = true;
    if (lineNumber >= startLine + lineCount) {
      next = { line: lineNumber, column: 0 };
      break;
    }
    const column = lineNumber === startLine ? startColumn : 0;
    if (column > line.length) throw new Error("Start column is past the end of the line.");
    rejectCredential(line, `Line ${lineNumber}`);
    const prefix = `${lineNumber}: `;
    const available = maxReadBytes - bytes - Buffer.byteLength(prefix) - 512;
    if (available < 4) {
      next = { line: lineNumber, column };
      break;
    }
    const remaining = line.slice(column);
    const portion = prefixWithinBytes(remaining, available);
    output.push(prefix + portion);
    bytes += Buffer.byteLength(prefix + portion + "\n");
    if (portion.length < remaining.length) {
      next = { line: lineNumber, column: column + portion.length };
      break;
    }
  }
  if (!reachedStart) throw new Error("Start line is past the end of the file.");
  const header = `Lines from ${relativePath}, starting at ${startLine}${startColumn ? ` column ${startColumn}` : ""}:`;
  const continuation = next
    ? `\nContinue with read_project_file({"path":${JSON.stringify(relativePath)},"startLine":${next.line},"startColumn":${next.column}}).`
    : "";
  return `${header}\n${output.join("\n")}${continuation}`;
}

async function searchLines(
  filename: string,
  relativePath: string,
  signal: AbortSignal,
  query: string,
  startLine: number,
  maxResults: number,
): Promise<string> {
  const matches: string[] = [];
  const needle = query.toLocaleLowerCase();
  let lineNumber = 0;
  let nextLine: number | null = null;
  for await (const line of fileLines(filename, signal)) {
    lineNumber++;
    if (lineNumber < startLine) continue;
    const index = line.toLocaleLowerCase().indexOf(needle);
    if (index < 0) continue;
    rejectCredential(line, `Line ${lineNumber}`);
    const from = Math.max(0, index - 120);
    const to = Math.min(line.length, index + query.length + 120);
    const snippet = `${from ? "…" : ""}${line.slice(from, to)}${to < line.length ? "…" : ""}`;
    matches.push(`${lineNumber}: ${prefixWithinBytes(snippet, 700)}`);
    if (matches.length >= maxResults) {
      nextLine = lineNumber + 1;
      break;
    }
  }
  const continuation = nextLine
    ? `\nContinue with search_project_file({"path":${JSON.stringify(relativePath)},"query":${JSON.stringify(query)},"startLine":${nextLine}}).`
    : "";
  return matches.length
    ? `Matches in ${relativePath}:\n${matches.join("\n")}${continuation}`
    : `No matches for ${JSON.stringify(query)} in ${relativePath} from line ${startLine}.`;
}

export function projectChatTools({
  root,
  signal,
  propose,
}: {
  root: string;
  signal: AbortSignal;
  propose?: (intent: string, args: Record<string, unknown>) => Promise<void>;
}): ProviderTool[] {
  let planned = false;
  async function checkRoot() {
    signal.throwIfAborted();
    if (await realpath(root) !== root) throw new Error("The project folder moved.");
  }
  const tools: ProviderTool[] = [{
    type: "function",
    name: "list_project_files",
    description: "List paths inside this chat's project. Inspect files with read_project_file or search_project_file.",
    inputSchema: schema({}),
    async invoke() {
      await checkRoot();
      const tree = await listProjectFiles(root);
      const list = filenames(tree.tree).join("\n");
      return safeText(list, 24_000) +
        (tree.truncated || list.length > 24_000 ? "\nFile list truncated." : "");
    },
  }, {
    type: "function",
    name: "read_project_file",
    description: "Read a UTF-8 project file. Small files return in full; large files return bounded lines. Use startLine, lineCount, and startColumn to continue.",
    inputSchema: schema({ path: text, startLine: positiveInteger, lineCount: positiveInteger, startColumn: nonnegativeInteger }, ["path"]),
    async invoke(args) {
      if (typeof args.path !== "string") throw new Error("Enter a relative path.");
      await checkRoot();
      const startLine = integerOption(args.startLine, 1, 1, Number.MAX_SAFE_INTEGER, "startLine");
      const lineCount = integerOption(args.lineCount, 200, 1, maxReadLines, "lineCount");
      const startColumn = integerOption(args.startColumn, 0, 0, Number.MAX_SAFE_INTEGER, "startColumn");
      const file = await resolveProjectFile(root, args.path);
      if (file.size <= maxReadBytes && startLine === 1 && startColumn === 0 && args.lineCount === undefined) {
        const content = (await readProjectFile(root, args.path)).content;
        if (content.includes("\uFFFD")) throw new Error("This tool reads UTF-8 text files only.");
        rejectCredential(content, "The file");
        return content;
      }
      return readLines(file.path, file.relativePath, signal, startLine, lineCount, startColumn);
    },
  }, {
    type: "function",
    name: "search_project_file",
    description: "Search one UTF-8 project file for literal text and return bounded matching snippets with line numbers. Use startLine to continue.",
    inputSchema: schema({ path: text, query: text, startLine: positiveInteger, maxResults: positiveInteger }, ["path", "query"]),
    async invoke(args) {
      if (typeof args.path !== "string") throw new Error("Enter a relative path.");
      if (typeof args.query !== "string" || !args.query.trim() || args.query.length > 200 || /[\r\n]/.test(args.query)) {
        throw new Error("Enter a single-line search query up to 200 characters.");
      }
      rejectCredential(args.query, "The search query");
      await checkRoot();
      const startLine = integerOption(args.startLine, 1, 1, Number.MAX_SAFE_INTEGER, "startLine");
      const maxResults = integerOption(args.maxResults, 12, 1, maxSearchResults, "maxResults");
      const file = await resolveProjectFile(root, args.path);
      return searchLines(file.path, file.relativePath, signal, args.query, startLine, maxResults);
    },
  }];
  if (propose) tools.push({
    type: "function",
    name: "propose_project_change",
    description: "Present a plan for a requested edit. The user must approve it in the app before files change.",
    inputSchema: schema({
      intent: text,
      note: text,
      criteria: texts,
      files: texts,
      previewFile: text,
      checkFile: text,
      parallel: schema({
        contract: text,
        assignments: {
          type: "array",
          items: schema({
            key: text,
            title: text,
            role: { type: "string", enum: ["web", "backend"] },
            files: texts,
            dependencies: texts,
            resources: texts,
          }),
        },
      }),
    }, ["intent", "note", "criteria", "files"]),
    async invoke(args) {
      await checkRoot();
      if (planned || typeof args.intent !== "string") {
        throw new Error("Submit one plan per turn with a specific feature request.");
      }
      planned = true;
      try {
        await propose(args.intent, args);
      } catch (error) {
        planned = false;
        throw error;
      }
      return "Plan shown to the user. Wait for their approval in the app.";
    },
  });
  return tools;
}
