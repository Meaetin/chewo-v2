import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { projectChatTools } from "../electron/project-chat";

test("project chat reads large files in chunks without a per-turn read quota", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "aw-project-chat-"));
  try {
    const root = await realpath(temp);
    const small = "export const answer = 42;\n";
    await writeFile(path.join(root, "small.ts"), small);
    const large = Array.from({ length: 700 }, (_, index) =>
      `line-${index + 1} ${"x".repeat(1000)}${index === 649 ? " NEEDLE-AT-650" : ""}`
    ).join("\n");
    assert.ok(Buffer.byteLength(large) > 512 * 1024);
    await writeFile(path.join(root, "large.ts"), large);
    const tools = projectChatTools({ root, signal: new AbortController().signal });
    const read = tools.find((tool) => tool.name === "read_project_file")!;
    const search = tools.find((tool) => tool.name === "search_project_file")!;

    for (let attempt = 0; attempt < 20; attempt++) {
      await assert.rejects(read.invoke({ path: "../outside.ts" }));
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      assert.equal(await read.invoke({ path: "small.ts" }), small);
    }

    const first = await read.invoke({ path: "large.ts" });
    assert.match(first, /^Lines from large\.ts, starting at 1:/);
    assert.ok(Buffer.byteLength(first) < 36 * 1024);
    const continuation = first.match(/"startLine":(\d+),"startColumn":(\d+)/);
    assert.ok(continuation);
    const next = await read.invoke({
      path: "large.ts",
      startLine: Number(continuation[1]),
      startColumn: Number(continuation[2]),
    });
    assert.match(next, /^Lines from large\.ts/);
    assert.match(await read.invoke({ path: "large.ts", startLine: 650, lineCount: 1 }), /650: .*NEEDLE-AT-650/);
    assert.match(await search.invoke({ path: "large.ts", query: "needle-at-650" }), /650: .*NEEDLE-AT-650/);
    await assert.rejects(search.invoke({ path: "../outside.ts", query: "needle" }));
    await assert.rejects(read.invoke({ path: "large.ts", lineCount: 501 }), /lineCount/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("a long single line can be read completely through column continuations", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "aw-project-long-line-"));
  try {
    const root = await realpath(temp);
    const content = "界".repeat(25_000);
    await writeFile(path.join(root, "minified.ts"), content);
    const read = projectChatTools({ root, signal: new AbortController().signal })
      .find((tool) => tool.name === "read_project_file")!;
    let column = 0;
    let assembled = "";
    for (let attempt = 0; attempt < 10; attempt++) {
      const response = await read.invoke({ path: "minified.ts", startLine: 1, startColumn: column });
      assembled += response.split("\n")[1]!.replace(/^1: /, "");
      const next = response.match(/"startLine":1,"startColumn":(\d+)/);
      if (!next) break;
      column = Number(next[1]);
    }
    assert.equal(assembled, content);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("project file search returns bounded snippets with a continuation line", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "aw-project-search-"));
  try {
    const root = await realpath(temp);
    await writeFile(path.join(root, "matches.ts"), "Token one\ntoken two\nTOKEN three\ntoken four\n");
    const search = projectChatTools({ root, signal: new AbortController().signal })
      .find((tool) => tool.name === "search_project_file")!;
    const first = await search.invoke({ path: "matches.ts", query: "token", maxResults: 2 });
    assert.match(first, /1: Token one/);
    assert.match(first, /2: token two/);
    assert.match(first, /"startLine":3/);
    const second = await search.invoke({ path: "matches.ts", query: "token", startLine: 3 });
    assert.match(second, /3: TOKEN three/);
    assert.match(second, /4: token four/);
    assert.doesNotMatch(second, /1: Token one/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
