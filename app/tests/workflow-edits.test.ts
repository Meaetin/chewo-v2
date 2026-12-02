import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { ConversationProvider } from "../electron/codex";
import { git } from "../electron/git";
import { prepareWorkflowEdits } from "../electron/workflow-edits";
import { WorkspaceService } from "../electron/workspace";
import { createWorkflowFixture, fixtureRequest } from "./workflow-fixture";

const screen = "WorkspaceApp.tsx";
const note = "Save reflects the current workspace state.";
const plan = { note, criteria: ["Save shows Saved and is enabled."] };

test("an approved workflow patches a file larger than the viewer limit and creates a new file", async () => {
  const first = 'export const label = "Ready";';
  const last = "export const enabled = false;";
  const firstAfter = 'export const label = "Saved";';
  const lastAfter = "export const enabled = true;";
  const padding = "// Existing source remains intact.\n".repeat(17_000);
  const source = `${first}\n${padding}${last}\n`;
  assert.ok(Buffer.byteLength(source) > 512 * 1024);
  const receipt = "save-note.ts";
  const newContents = `export const note = ${JSON.stringify(note)};\n`;
  const provider: ConversationProvider = {
    status: async () => ({ ready: true, detail: "Fixture" }),
    async run(input) {
      let result: unknown = plan;
      if (input.instructions?.startsWith("# Web")) {
        assert.match(input.prompt, /Patch existing files/);
        assert.doesNotMatch(input.prompt, /Existing source remains intact/);
        const read = input.tools?.find((tool) => tool.name === "read_project_file");
        const search = input.tools?.find((tool) => tool.name === "search_project_file");
        assert.ok(read && search);
        assert.match(await read.invoke({ path: screen, startLine: 1, lineCount: 1 }), /export const label = "Ready"/);
        assert.match(await search.invoke({ path: screen, query: last }), /export const enabled = false/);
        result = {
          summary: note,
          files: [
            { path: screen, replacements: [{ oldText: first, newText: firstAfter }, { oldText: last, newText: lastAfter }] },
            { path: receipt, content: newContents },
          ],
        };
      } else if (input.instructions?.startsWith("# Code reviewer")) {
        assert.ok(input.prompt.includes(firstAfter));
        assert.ok(input.prompt.includes(lastAfter));
        result = { summary: note, blocking: [], commitSubject: "fix: show the saved workspace state" };
      }
      input.onEvent({ kind: "message", text: JSON.stringify(result) });
      return "completed";
    },
  };
  const fixture = await createWorkflowFixture(provider);
  const { service, original, store } = fixture;
  try {
    await writeFile(path.join(original, screen), source);
    await git(original, "add", "--", screen);
    await git(original, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
      "commit", "-m", "Add a large workspace component");
    const sessionId = (await new WorkspaceService(store).createSession(store.snapshot().activeProjectId)).activeSessionId!;
    const chat = () => store.snapshot().sessions.find((item) => item.id === sessionId)!;
    await service.start(sessionId, { ...fixtureRequest, files: [screen, receipt] });
    await service.wait(sessionId);
    assert.equal(chat().workflow?.stage, "plan_review", chat().workflow?.detail ?? "");
    assert.equal(await readFile(path.join(chat().checkout!.path, screen), "utf8"), source);
    await service.approve(sessionId);
    await service.wait(sessionId);
    assert.equal(chat().workflow?.stage, "verification", chat().workflow?.detail ?? "");
    assert.equal(await readFile(path.join(chat().checkout!.path, screen), "utf8"), `${firstAfter}\n${padding}${lastAfter}\n`);
    assert.equal(await readFile(path.join(chat().checkout!.path, receipt), "utf8"), newContents);
    assert.equal(await readFile(path.join(original, screen), "utf8"), source);
  } finally {
    await service.shutdown();
    await fixture.cleanup();
  }
});

test("a direct-folder patch checks the entire baseline before applying an approved change", async () => {
  const first = 'export const label = "Ready";';
  const source = `${first}\n${"// Existing context.\n".repeat(3_600)}`;
  const external = `${source}// An edit made while the writer was running.\n`;
  const revised = 'export const label = "Saved";';
  let root = "";
  let writers = 0;
  const provider: ConversationProvider = {
    status: async () => ({ ready: true, detail: "Fixture" }),
    async run(input) {
      let result: unknown = plan;
      if (input.instructions?.startsWith("# Web")) {
        if (++writers === 1) await writeFile(path.join(root, screen), external);
        result = { summary: note, files: [{ path: screen, replacements: [{ oldText: first, newText: revised }] }] };
      } else if (input.instructions?.startsWith("# Code reviewer")) {
        result = { summary: note, blocking: [] };
      }
      input.onEvent({ kind: "message", text: JSON.stringify(result) });
      return "completed";
    },
  };
  const fixture = await createWorkflowFixture(provider);
  const { service, store } = fixture;
  try {
    root = path.join(fixture.root, "plain-folder");
    await mkdir(root);
    await writeFile(path.join(root, screen), source);
    const workspace = new WorkspaceService(store);
    const project = await workspace.addProjectFromPath(root);
    const sessionId = (await workspace.createSession(project.activeProjectId)).activeSessionId!;
    const chat = () => store.snapshot().sessions.find((item) => item.id === sessionId)!;
    await service.start(sessionId, { intent: note, files: [screen] });
    await service.wait(sessionId);
    await service.approve(sessionId);
    await service.wait(sessionId);
    assert.equal(chat().workflow?.stage, "blocked");
    assert.match(chat().workflow?.detail ?? "", /changed while the agent was working/);
    assert.equal(await readFile(path.join(root, screen), "utf8"), external);

    await service.fix(sessionId);
    await service.approve(sessionId);
    await service.wait(sessionId);
    assert.equal(chat().workflow?.stage, "verification", chat().workflow?.detail ?? "");
    assert.equal(await readFile(path.join(root, screen), "utf8"), external.replace(first, revised));
  } finally {
    await service.shutdown();
    await fixture.cleanup();
  }
});

test("patches require a unique, non-overlapping match and preserve CRLF", () => {
  const before = [{ path: screen, content: "save once\r\nsave twice\r\n" }];
  const patch = (oldText: string, newText: string) => ({ oldText, newText });
  const edit = (...replacements: ReturnType<typeof patch>[]) => (
    prepareWorkflowEdits(before, [screen], [{ path: screen, replacements }])
  );

  assert.throws(() => edit(patch("save", "submit")), /multiple locations/);
  assert.throws(() => edit(patch("missing anchor", "submit")), /no longer matches/);
  assert.throws(() => edit(patch("save once", "submit once"), patch("once", "one time")), /overlap/);
  assert.throws(() => edit(patch("save once", "x".repeat(200_000))), /edit payload is too large/);
  assert.deepEqual(edit(patch("save once\nsave twice", "save once\nsubmit twice")),
    [{ name: screen, content: "save once\r\nsubmit twice\r\n" }]);
});
