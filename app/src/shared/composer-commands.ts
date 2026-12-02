import type { WorkflowRecord } from "./contracts";

const registry = [
  { id: "plan", description: "Propose a plan for a change", takesArgument: true },
  { id: "diff", description: "Show the combined changes", takesArgument: false },
  { id: "verify", description: "Review the verification checks", takesArgument: false },
  { id: "preview", description: "Open the browser preview", takesArgument: false },
] as const;

export type ComposerCommandId = typeof registry[number]["id"];
export type ComposerCommandOption = typeof registry[number] & { disabledReason?: string };
export type ComposerCommand = { id: ComposerCommandId; argument: string };
export type ComposerCommandContext = {
  hasProject: boolean;
  mode: "auto" | "ask";
  orchestratorBusy: boolean;
  workflow?: {
    stage: WorkflowRecord["stage"];
    changedFiles: number;
    review?: Pick<NonNullable<WorkflowRecord["review"]>, "commit" | "blocking">;
    previewFile?: string;
  };
};

function disabledReason(id: ComposerCommandId, { hasProject, mode, orchestratorBusy, workflow }: ComposerCommandContext) {
  if (id === "plan") {
    if (!hasProject) return "Choose a project first";
    if (mode === "ask") return "Planning is available in an Auto chat";
    if (workflow) return "This chat already has a workflow";
    if (orchestratorBusy) return "Wait for the Orchestrator to finish";
    return undefined;
  }
  if (id === "diff") return workflow?.changedFiles ? undefined : "No combined changes yet";
  const passed = workflow?.review && workflow.review.blocking.length === 0;
  if (!passed || !workflow) return "A passing review is required";
  if (id === "verify") return ["verification", "blocked", "completed", "completed_with_waiver"].includes(workflow.stage)
    ? undefined : "Verification is not available yet";
  if (!workflow.previewFile) return "No browser preview for this revision";
  if (workflow.stage !== "verification" && workflow.stage !== "blocked") return "Browser verification is not active";
  return undefined;
}

export function composerSlashQuery(text: string): string | null {
  const match = /^[ \t]*\/([a-z][a-z0-9-]*)?$/i.exec(text);
  return match ? (match[1] ?? "").toLowerCase() : null;
}

export function composerCommandOptions(context: ComposerCommandContext, query: string): ComposerCommandOption[] {
  return registry.filter(({ id }) => id.startsWith(query))
    .map((option) => ({ ...option, disabledReason: disabledReason(option.id, context) }));
}

export function selectedComposerCommand(text: string, id: ComposerCommandId | undefined): ComposerCommand | undefined {
  if (!id) return undefined;
  const match = /^\/([a-z]+)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (match?.[1]?.toLowerCase() !== id) return undefined;
  const argument = match[2]?.trim() ?? "";
  if (argument && id !== "plan") return undefined;
  return { id, argument };
}
