import assert from "node:assert/strict";
import { test } from "node:test";
import {
  composerCommandOptions,
  composerSlashQuery,
  selectedComposerCommand,
  type ComposerCommandContext,
} from "../src/shared/composer-commands";

const project: ComposerCommandContext = {
  hasProject: true,
  mode: "auto",
  orchestratorBusy: false,
};

test("slash autocomplete only opens on a leading command token", () => {
  assert.equal(composerSlashQuery("/"), "");
  assert.equal(composerSlashQuery(" /Ve"), "ve");
  for (const text of ["look at /", "./notes", "/tmp/notes", "//", "/plan change the save label", "\n/"]) {
    assert.equal(composerSlashQuery(text), null, text);
  }
});

test("slash suggestions are filtered and explain unavailable actions", () => {
  assert.deepEqual(composerCommandOptions(project, "").map((option) => option.id), ["plan", "diff", "verify", "preview"]);
  assert.deepEqual(composerCommandOptions(project, "pr").map((option) => option.id), ["preview"]);
  assert.deepEqual(composerCommandOptions(project, "unknown"), []);
  assert.equal(composerCommandOptions(project, "plan")[0]?.disabledReason, undefined);
  assert.match(composerCommandOptions({ ...project, mode: "ask" }, "plan")[0]?.disabledReason ?? "", /Auto/);
  assert.match(composerCommandOptions({ ...project, orchestratorBusy: true }, "plan")[0]?.disabledReason ?? "", /Orchestrator/);
  assert.match(composerCommandOptions(project, "diff")[0]?.disabledReason ?? "", /changes/i);
  assert.match(composerCommandOptions(project, "verify")[0]?.disabledReason ?? "", /review/i);
  assert.match(composerCommandOptions(project, "preview")[0]?.disabledReason ?? "", /review/i);
});

test("verification and preview availability track the current reviewed revision", () => {
  const review: NonNullable<ComposerCommandContext["workflow"]>["review"] = {
    commit: "a",
    blocking: [],
  };
  const workflow = { stage: "verification" as const, changedFiles: 1, review, previewFile: "index.html" };
  const context = { ...project, workflow };
  const available = (value: ComposerCommandContext) => composerCommandOptions(value, "")
    .filter(({ disabledReason }) => !disabledReason).map(({ id }) => id);
  assert.deepEqual(available(context), ["diff", "verify", "preview"]);
  assert.deepEqual(available({ ...project, workflow: { ...workflow, stage: "blocked", review: { ...review, blocking: ["wrong label"] } } }), ["diff"]);
  assert.deepEqual(available({ ...project, workflow: { ...workflow, previewFile: undefined } }), ["diff", "verify"]);
  assert.deepEqual(available({ ...project, workflow: { ...workflow, stage: "completed" } }), ["diff", "verify"]);
});

test("a command requires an explicit selection and only plan takes an argument", () => {
  assert.equal(selectedComposerCommand("/verify", undefined), undefined);
  assert.equal(selectedComposerCommand("/preview", "verify"), undefined);
  assert.equal(selectedComposerCommand("/diff --anything", "diff"), undefined);
  assert.deepEqual(selectedComposerCommand(" /verify ", "verify"), { id: "verify", argument: "" });
  assert.deepEqual(selectedComposerCommand("/plan ", "plan"), { id: "plan", argument: "" });
  assert.deepEqual(selectedComposerCommand("/plan Change the Save label\nand run verification", "plan"), {
    id: "plan",
    argument: "Change the Save label\nand run verification",
  });
});
