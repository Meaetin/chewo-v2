import type { ParallelPlan, WritingAssignment } from "../src/shared/contracts";
import { validateRelativePath } from "./project-files";

export function validateParallelPlan(
  plan: ParallelPlan,
  scope: string[],
): ParallelPlan {
  if (
    typeof plan?.contract !== "string" || !plan.contract.trim() ||
    plan.contract.length > 8_000 ||
    !Array.isArray(plan.assignments) || plan.assignments.length < 2 ||
    plan.assignments.length > scope.length
  ) {
    throw new Error(
      "Parallel work requires a shared contract and at least two assignments with separate files.",
    );
  }
  const occupied: string[] = [];
  const keys = new Set<string>();
  const assignments = plan.assignments.map((assignment): WritingAssignment => {
    if (
      !assignment || !/^[a-z][a-z0-9-]{0,31}$/.test(assignment.key) ||
      keys.has(assignment.key) ||
      !["web", "backend"].includes(assignment.role) ||
      typeof assignment.title !== "string" || !assignment.title.trim() ||
      assignment.title.length > 120 ||
      !Array.isArray(assignment.files) || !assignment.files.length ||
      !Array.isArray(assignment.dependencies) ||
      assignment.dependencies.some((key) => typeof key !== "string") ||
      !Array.isArray(assignment.resources) ||
      assignment.resources.length > 10 ||
      assignment.resources.some((key) =>
        typeof key !== "string" || !/^[a-z0-9][a-z0-9:_./-]{0,100}$/i.test(key)
      )
    ) {
      throw new Error(
        "Each assignment needs a unique key, a role, owned files, and valid resource names.",
      );
    }
    keys.add(assignment.key);
    for (const file of assignment.files) {
      const normalized = validateRelativePath(file).join("/").normalize("NFD")
        .toLowerCase();
      if (
        !scope.includes(file) ||
        occupied.some((used) =>
          used === normalized || used.startsWith(normalized + "/") ||
          normalized.startsWith(used + "/")
        )
      ) {
        throw new Error(
          `File ownership overlaps or is outside the approved scope: ${file}`,
        );
      }
      occupied.push(normalized);
    }
    return {
      key: assignment.key,
      title: assignment.title.trim(),
      role: assignment.role,
      files: [...assignment.files],
      dependencies: [...new Set(assignment.dependencies)],
      resources: [
        ...new Set(assignment.resources.map((name) => name.toLowerCase())),
      ],
    };
  });
  if (occupied.length !== scope.length) {
    throw new Error("Assign every editable file to exactly one task.");
  }
  const visited = new Set<string>();
  while (visited.size < assignments.length) {
    const batch = assignments.filter((assignment) =>
      !visited.has(assignment.key) &&
      assignment.dependencies.every((key) => visited.has(key))
    );
    if (!batch.length) {
      throw new Error(
        "Task dependencies contain a cycle or an unknown task key.",
      );
    }
    for (const task of batch) visited.add(task.key);
  }
  return { contract: plan.contract.trim(), assignments };
}
