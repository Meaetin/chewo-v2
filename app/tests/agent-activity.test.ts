import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentActivityTimeline } from "../src/AgentActivityTimeline";
import type { AgentActivityEvent, Message } from "../src/shared/contracts";

function at(second: number) {
  return new Date(Date.UTC(2026, 11, 2, 1, 0, second)).toISOString();
}

function render(messages: Message[], operations: AgentActivityEvent[]) {
  return renderToStaticMarkup(createElement(AgentActivityTimeline, {
    messages,
    operations,
    renderMessage: (message) => createElement("p", null, message.text),
  }));
}

test("agent activity collapses adjacent tool calls in chronological runs and retains every tool result", () => {
  const messages: Message[] = [
    { id: "request", role: "user", text: "Inspect the project.", createdAt: at(0) },
    { id: "note", role: "assistant", text: "Now checking the source.", createdAt: at(3) },
  ];
  const operations: AgentActivityEvent[] = [
    { id: "read-two", title: "read_project_file · app/second.ts", status: "failed", output: "File missing.", at: at(2) },
    { id: "search", title: "search_project_file · app/first.ts", status: "completed", output: "Found the handler.", at: at(4) },
    { id: "read-one", title: "read_project_file · app/first.ts", status: "completed", output: "First tool output.", at: at(1) },
  ];
  const html = render(messages, operations);
  assert.equal((html.match(/<details class="paper-activity-batch/g) ?? []).length, 2);
  assert.match(html, /File reads.*2 calls.*1 failed/);
  assert.match(html, /app\/first\.ts.*First tool output\..*app\/second\.ts.*File missing\./);
  assert.match(html, /Inspect the project\..*File reads.*Now checking the source\..*Search project file.*Found the handler\./);
  assert.equal((html.match(/<details[^>]*\sopen(?:=|\s|>)/g) ?? []).length, 0);
});

test("a single tool call exposes captured output in its first disclosure", () => {
  const html = render([], [
    { id: "edit", title: "Edited app/index.ts", status: "completed", output: "Change was applied.", at: at(1) },
  ]);
  assert.equal((html.match(/<details/g) ?? []).length, 1);
  assert.match(html, /Edited files.*app\/index\.ts.*Applied.*Change was applied\./);
});
