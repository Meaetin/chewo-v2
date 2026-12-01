import type { TreeNode } from "./registry/cuelark/ui/file-tree";

export type ScenarioKey =
  | "newChat"
  | "execution"
  | "approval"
  | "verification"
  | "failure"
  | "preview";
export type TaskState = "done" | "active" | "waiting" | "blocked" | "queued";
export type StageState = "finished" | "current" | "future";
export type AgentState = "done" | "live";
export type Agent = { id: string; label: string; state: AgentState };
export type Fixture = {
  label: string;
  phase: string | null;
  tasks: { label: string; state: TaskState }[];
  stages: StageState[];
  agents: Partial<Record<string, Agent[]>>;
};

const task = (label: string, state: TaskState) => ({ label, state });
const agent = (id: string, label: string, state: AgentState): Agent => ({
  id,
  label,
  state,
});
const planning = [
  agent("orchestrator", "Orchestrator", "done"),
  agent("ux", "Product & UX", "done"),
];
const execution = [
  agent("web", "Web", "live"),
  agent("backend", "Backend", "live"),
];
export const stages = [
  "Planning",
  "Execution",
  "Integration",
  "Review",
  "Verification",
];

export const fixtures: Record<ScenarioKey, Fixture> = {
  newChat: {
    label: "New chat",
    phase: null,
    tasks: [],
    stages: [],
    agents: {},
  },
  execution: {
    label: "Working",
    phase: "Execution",
    tasks: [
      task("Agree API response contract", "done"),
      task("Update button states", "active"),
      task("Update selection endpoint", "active"),
      task("Integrate task branches", "queued"),
      task("Run checks and review", "queued"),
    ],
    stages: ["finished", "current", "future", "future", "future"],
    agents: { Planning: planning, Execution: execution },
  },
  approval: {
    label: "Approval",
    phase: "Planning",
    tasks: [
      task("Agree API response contract", "done"),
      task("Review the plan", "waiting"),
      task("Update button states", "queued"),
      task("Update selection endpoint", "queued"),
      task("Integrate and verify", "queued"),
    ],
    stages: ["current", "future", "future", "future", "future"],
    agents: {
      Planning: [
        agent("orchestrator", "Orchestrator", "live"),
        agent("ux", "Product & UX", "done"),
      ],
    },
  },
  verification: {
    label: "Checks pass",
    phase: "Verification",
    tasks: [
      task("Agree API response contract", "done"),
      task("Update button states", "done"),
      task("Update selection endpoint", "done"),
      task("Integrate task branches", "done"),
      task("Review combined result", "done"),
      task("Present checked result", "active"),
    ],
    stages: ["finished", "finished", "finished", "finished", "current"],
    agents: {
      Planning: planning,
      Execution: [
        agent("web", "Web", "done"),
        agent("backend", "Backend", "done"),
      ],
      Review: [agent("reviewer", "Code reviewer", "done")],
      Verification: [
        agent("qa", "Test and QA", "done"),
        agent("orchestrator", "Orchestrator", "live"),
      ],
    },
  },
  failure: {
    label: "Check fails",
    phase: "Verification",
    tasks: [
      task("Agree API response contract", "done"),
      task("Update selection endpoint", "done"),
      task("Integrate task branches", "done"),
      task("Fix rejected-save state", "active"),
      task("Rerun component checks", "blocked"),
      task("Present checked result", "queued"),
    ],
    stages: ["finished", "finished", "finished", "finished", "current"],
    agents: {
      Planning: planning,
      Execution: [
        agent("web", "Web", "done"),
        agent("backend", "Backend", "done"),
      ],
      Review: [agent("reviewer", "Code reviewer", "done")],
      Verification: [
        agent("qa", "Test and QA", "live"),
        agent("web", "Web", "live"),
      ],
    },
  },
  preview: {
    label: "Web preview",
    phase: "Execution",
    tasks: [
      task("Agree API response contract", "done"),
      task("Update selection endpoint", "done"),
      task("Update button states", "active"),
      task("Review browser behavior", "active"),
      task("Integrate and verify", "queued"),
    ],
    stages: ["finished", "current", "future", "future", "future"],
    agents: {
      Planning: planning,
      Execution: [
        agent("web", "Web", "live"),
        agent("backend", "Backend", "done"),
      ],
    },
  },
};

export type ChangedFile = {
  path: string;
  added: number;
  removed: number;
  content: string[];
  diff: { type: "context" | "added" | "removed"; text: string }[];
};
export const changedFiles: ChangedFile[] = [
  {
    path: "src/components/PlanButton.tsx",
    added: 18,
    removed: 5,
    content: [
      "export function PlanButton({ planId }: { planId: string }) {",
      "  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'retry'>('idle');",
      "",
      "  async function savePlan() {",
      "    setStatus('saving');",
      "    const result = await selectPlan(planId);",
      "    setStatus(result.status === 'saved' ? 'saved' : 'retry');",
      "  }",
      "",
      '  return <button onClick={savePlan}>{status === "saved" ? "Saved" : "Save plan"}</button>;',
      "}",
    ],
    diff: [
      { type: "context", text: "async function savePlan(planId: string) {" },
      { type: "removed", text: "  await selectPlan(planId);" },
      { type: "added", text: "  setStatus('saving');" },
      { type: "added", text: "  const result = await selectPlan(planId);" },
      {
        type: "added",
        text: "  setStatus(result.status === 'saved' ? 'saved' : 'retry');",
      },
      { type: "context", text: "}" },
    ],
  },
  {
    path: "src/components/PlanButton.test.tsx",
    added: 9,
    removed: 0,
    content: [
      'it("saves the selected plan", async () => {',
      '  await user.click(screen.getByRole("button", { name: "Save plan" }));',
      '  expect(api.selectPlan).toHaveBeenCalledWith("team");',
      "});",
    ],
    diff: [{
      type: "added",
      text: 'it("saves the selected plan", async () => {',
    }, {
      type: "added",
      text: '  expect(api.selectPlan).toHaveBeenCalledWith("team");',
    }, { type: "added", text: "});" }],
  },
  {
    path: "server/routes/plans.ts",
    added: 5,
    removed: 4,
    content: [
      'app.post("/api/plans/select", async (request, reply) => {',
      "  const { planId } = request.body;",
      "  const savedAt = await plans.save(planId);",
      '  return reply.send({ planId, status: "saved", savedAt });',
      "});",
    ],
    diff: [
      { type: "context", text: "  const savedAt = await plans.save(planId);" },
      { type: "removed", text: "  return reply.send({ ok: true });" },
      {
        type: "added",
        text: '  return reply.send({ planId, status: "saved", savedAt });',
      },
    ],
  },
  {
    path: "server/routes/plans.test.ts",
    added: 2,
    removed: 3,
    content: [
      'it("returns the agreed selection response", async () => {',
      '  const result = await app.inject({ method: "POST", url: "/api/plans/select" });',
      '  expect(result.json()).toMatchObject({ planId: "team", status: "saved" });',
      "});",
    ],
    diff: [{
      type: "removed",
      text: "  expect(result.json()).toEqual({ ok: true });",
    }, {
      type: "added",
      text:
        '  expect(result.json()).toMatchObject({ planId: "team", status: "saved" });',
    }],
  },
];

export const projectFiles: TreeNode[] = [
  {
    name: "src",
    children: [{
      name: "components",
      children: [{ name: "PlanButton.tsx", status: "modified" }, {
        name: "PlanButton.test.tsx",
        status: "modified",
      }],
    }],
  },
  {
    name: "server",
    children: [{
      name: "routes",
      children: [{ name: "plans.ts", status: "modified" }, {
        name: "plans.test.ts",
        status: "modified",
      }],
    }],
  },
  { name: "package.json" },
  { name: "README.md" },
];

export const baseProjectFiles: TreeNode[] = projectFiles.map(
  function clearStatus(node): TreeNode {
    return { name: node.name, children: node.children?.map(clearStatus) };
  },
);
