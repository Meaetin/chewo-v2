export const specialistRoles = ["product-ux", "web", "backend", "reviewer", "qa"] as const;
export type SpecialistRole = typeof specialistRoles[number];

const labels: Record<SpecialistRole, string> = {
  "product-ux": "Product & UX",
  web: "Software Engineer",
  backend: "Backend Engineer",
  reviewer: "Code Reviewer",
  qa: "QA Agent",
};

export function isSpecialistRole(value: unknown): value is SpecialistRole {
  return specialistRoles.some((role) => role === value);
}

export function specialistLabel(role: string) {
  return isSpecialistRole(role) ? labels[role] : role === "orchestrator" ? "Orchestrator" : role;
}
