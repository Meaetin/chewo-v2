import assert from "node:assert/strict";
import { test } from "node:test";
import { projectFileReference } from "../src/project-reference";

const project = "/Users/martin/Projects/app";
const checkout = "/Users/martin/Projects/app/.worktrees/change";

test("chat file references resolve to the most specific project-relative path", () => {
  const roots = [project, checkout];
  const cases = [
    [`sandbox:${checkout}/src/panel.ts#L12-L19`, "src/panel.ts"],
    [`${checkout}/src/panel.ts:12:3`, "src/panel.ts"],
    [`${project}/src/panel.ts#L12`, "src/panel.ts"],
    ["src/panel.ts", "src/panel.ts"],
    ["./src/panel.ts:12", "src/panel.ts"],
    ["README.md:12", "README.md"],
    ["docs/Save%20feedback.md", "docs/Save feedback.md"],
    ["docs/Option%20%231.md", "docs/Option #1.md"],
    [".github/CODEOWNERS", ".github/CODEOWNERS"],
  ] as const;
  for (const [input, expected] of cases) {
    assert.equal(projectFileReference(input, roots), expected, input);
  }
  assert.equal(projectFileReference(`${project}/README.md`, [`${project}/`]), "README.md");
  assert.equal(projectFileReference(`${checkout}/README.md`, [checkout, project]), "README.md");
});

test("chat file references require a root and reject traversal, unsafe schemes, and ambiguous URLs", () => {
  const roots = [project, checkout];
  const cases = [
    checkout,
    `${project}-other/src/panel.ts`,
    "/tmp/src/panel.ts",
    `sandbox:/tmp/src/panel.ts`,
    "sandbox:src/panel.ts",
    "sandbox://host/src/panel.ts",
    "//host/src/panel.ts",
    "https://example.test/src/panel.ts",
    "file:///tmp/src/panel.ts",
    "mailto:user@example.test",
    "custom.scheme://host/file.ts",
    "javascript:1",
    "JaVaScRiPt:alert(1)",
    "%6Aavascript%3Aalert(1)",
    "../README.md",
    "src/../README.md",
    `${project}/../unrelated/README.md`,
    "src/%2e%2e/README.md",
    "src/%252e%252e/README.md",
    "src/folder%2F..%2FREADME.md",
    "src/./panel.ts",
    "src//panel.ts",
    "src\\panel.ts",
    "src%5Cpanel.ts",
    "src/panel%ZZ.ts",
    "src/panel%.ts",
    "src/panel%00.ts",
    "src/panel%7F.ts",
    "src/panel\n.ts",
    "src/panel.ts?query=true",
    "src/panel.ts#section",
  ];
  for (const input of cases) {
    assert.equal(projectFileReference(input, roots), undefined, input);
  }
  assert.equal(projectFileReference("README.md", []), undefined);
  assert.equal(projectFileReference("README.md", [""]), undefined);
  assert.equal(projectFileReference("README.md", ["relative/project"]), undefined);
});
