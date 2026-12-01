import { realpath } from "node:fs/promises";
import type { FileNode } from "../src/shared/contracts";
import { rejectCredential, safeText, type ProviderTool } from "./codex";
import { listProjectFiles, maxAgentContextBytes, maxAgentFileBytes, readProjectFile } from "./project-files";

const text = { type: "string" };
const texts = { type: "array", items: text };
const schema = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: "object", properties, required, additionalProperties: false,
});

function filenames(nodes: FileNode[], prefix = ""): string[] {
  return nodes.flatMap((node) => node.children
    ? filenames(node.children, `${prefix}${node.name}/`)
    : [`${prefix}${node.name}`]);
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
  let reads = 0;
  let bytesRead = 0;
  let planned = false;
  async function checkRoot() {
    signal.throwIfAborted();
    if (await realpath(root) !== root) throw new Error("The project folder moved.");
  }
  const tools: ProviderTool[] = [{
    type: "function",
    name: "list_project_files",
    description: "List paths inside this chat's project. Inspect files with read_project_file.",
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
    description: "Read a small text file from the project using its relative path.",
    inputSchema: schema({ path: text }),
    async invoke(args) {
      if (typeof args.path !== "string") throw new Error("Enter a relative path.");
      if (++reads > 16) throw new Error("Project file read limit reached for this turn.");
      await checkRoot();
      const file = await readProjectFile(root, args.path);
      if (file.size > maxAgentFileBytes || file.content.includes("\uFFFD")) {
        throw new Error("This tool reads UTF-8 text files up to 64 KiB.");
      }
      if (bytesRead + file.size > maxAgentContextBytes) {
        throw new Error("Project context size limit reached for this turn.");
      }
      rejectCredential(file.content, "The file");
      bytesRead += file.size;
      return file.content;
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
