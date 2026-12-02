import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CodexProvider, type ProviderEvent } from "../electron/codex";

const imagePrompt = "Describe this image.";
const image = {
  mimeType: "image/png" as const,
  base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
};

async function withCodexFixture(run: (provider: CodexProvider) => Promise<void>, turnIdleMs?: number) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "aw-codex-controls-"));
  const originalPath = process.env.PATH;
  const codex = path.join(temp, "codex");
  try {
    await writeFile(codex, `#!${process.execPath}
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.171.0");
  process.exit(0);
}
const { createInterface } = require("node:readline");
const features = process.argv.flatMap((value, index) => value === "--disable" ? [[process.argv[index + 1], false]] : []);
const effort = (reasoningEffort, description) => ({ reasoningEffort, description });
const expectedImageInput = ${JSON.stringify([
  { type: "text", text: imagePrompt },
  { type: "image", url: `data:image/png;base64,${image.base64}` },
])};
const finishTurn = (threadId, status) => console.log(JSON.stringify({
  method: "turn/completed",
  params: { threadId, turn: { id: "new-turn", status } },
}));
let steeredTurn;
let toolTurn;
const askForCommand = (threadId, mode) => {
  toolTurn = { threadId, mode };
  console.log(JSON.stringify({
    id: "shell-call",
    method: "item/tool/call",
    params: { threadId, turnId: "new-turn", tool: "run_project_command",
      arguments: { command: "printf example", reason: mode } },
  }));
};
const outcomes = {
  initialize: () => ({}),
  "config/read": () => ({ config: { mcp_servers: {}, features: Object.fromEntries(features), web_search: "disabled", model_provider: "openai" } }),
  "account/read": () => ({ account: { type: "chatgpt" } }),
  "account/rateLimits/read": () => ({
    rateLimits: { primary: { usedPercent: 99 } },
    rateLimitsByLimitId: {
      codex: {
        primary: { usedPercent: 18.5, windowDurationMins: 300, resetsAt: 1730947200 },
        secondary: { usedPercent: 47, windowDurationMins: null, resetsAt: null },
      },
      codex_other: { primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: 1730947200 } },
    },
  }),
  "model/list": ({ includeHidden, modelProvider, cursor }) => {
    if (includeHidden !== false || modelProvider !== "openai") throw new Error("wrong catalog");
    if (!cursor) return {
      nextCursor: "second-page",
      data: [{ id: "catalog-default", model: "default-model", displayName: "Default model", isDefault: true, inputModalities: ["text"], defaultReasoningEffort: "medium", supportedReasoningEfforts: [effort("medium", "Balanced")]}],
    };
    if (cursor !== "second-page") throw new Error("wrong cursor");
    return {
      nextCursor: null,
      data: [
        { id: "catalog-alpha", model: "model-alpha", displayName: "Model Alpha", inputModalities: ["text", "image"], defaultReasoningEffort: "high", supportedReasoningEfforts: [effort("low", "Fast"), effort("high", "Thorough"), effort("ultra", "Native delegated mode")] },
        { id: "catalog-hidden", model: "hidden-model", displayName: "Hidden model", hidden: true, defaultReasoningEffort: "high", supportedReasoningEfforts: [effort("high", "Thorough")] },
      ],
    };
  },
  "thread/resume": ({ threadId }) => ({ thread: { id: threadId }, model: "default-model", approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: false } }),
  "turn/start": ({ threadId, model, effort: selectedEffort, input }) => {
    if (threadId !== "existing-thread" || model !== "model-alpha" || selectedEffort !== "low") throw new Error("selection not applied to resumed turn");
    if (input[0].text === expectedImageInput[0].text && JSON.stringify(input) !== JSON.stringify(expectedImageInput)) {
      throw new Error("image was not sent as a separate native input");
    }
    if (input[0].text === "Wait for a command approval.") {
      setImmediate(() => askForCommand(threadId, "wait"));
    } else if (input[0].text === "Recover an interrupted command.") {
      setImmediate(() => askForCommand(threadId, "disconnect"));
    } else if (input[0].text.startsWith("Recover an interrupted command.") &&
      input[0].text.includes("saved context and tool results") &&
      input[0].text.includes("previous command result")) {
      setImmediate(() => askForCommand(threadId, "resume"));
    } else if (input[0].text === "Wait for a steering message.") {
      steeredTurn = setTimeout(() => finishTurn(threadId, "failed"), 500);
    } else setImmediate(() => {
      const sendContext = (threadId, modelContextWindow) => console.log(JSON.stringify({
        method: "thread/tokenUsage/updated",
        params: { threadId, turnId: "new-turn", tokenUsage: { last: { totalTokens: 12340 }, total: { totalTokens: 231450 }, modelContextWindow } },
      }));
      sendContext("unrelated-thread", 300000);
      sendContext(threadId, null);
      sendContext(threadId, 50000);
      finishTurn(threadId, "completed");
    });
    return { turn: { id: "new-turn", status: "inProgress" } };
  },
  "turn/steer": ({ threadId, expectedTurnId, input, ...overrides }) => {
    if (!steeredTurn || threadId !== "existing-thread" || expectedTurnId !== "new-turn" ||
      input.length !== 1 || input[0].type !== "text" || input[0].text !== "Keep the current layout." ||
      Object.keys(overrides).length) throw new Error("wrong steering request");
    clearTimeout(steeredTurn);
    steeredTurn = undefined;
    setImmediate(() => finishTurn(threadId, "completed"));
    return { turnId: expectedTurnId };
  },
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (id === undefined) return;
  if (id === "shell-call" && !method && toolTurn) {
    if (!result?.success || result.contentItems[0].text !== "previous command result") process.exit(2);
    if (toolTurn.mode === "disconnect") process.exit(1);
    finishTurn(toolTurn.threadId, "completed");
    return;
  }
  try {
    console.log(JSON.stringify({ id, result: outcomes[method](params) }));
  } catch {
    console.log(JSON.stringify({ id, error: { code: -32602 } }));
  }
});
`, { mode: 0o700 });
    process.env.PATH = temp + path.delimiter + (originalPath ?? "");
    await run(new CodexProvider(temp, turnIdleMs));
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await rm(temp, { recursive: true, force: true });
  }
}

test("Codex exposes visible catalog effort choices and applies the selected model and effort to a resumed turn", async () => {
  await withCodexFixture(async (provider) => {
    assert.deepEqual((await provider.controls()).models, [
      { id: "default-model", label: "Default model", isDefault: true, supportsImages: false, defaultEffort: "medium", efforts: [{ id: "medium", description: "Balanced" }] },
      { id: "model-alpha", label: "Model Alpha", isDefault: false, supportsImages: true, defaultEffort: "high", efforts: [{ id: "low", description: "Fast" }, { id: "high", description: "Thorough" }] },
    ]);
    const run = {
      threadId: "existing-thread",
      model: "model-alpha",
      effort: "low",
      prompt: "Use the settings from the composer.",
      started: async (threadId: string, turnId: string) => {
        assert.equal(threadId, "existing-thread");
        assert.equal(turnId, "new-turn");
      },
      onEvent: (_event: ProviderEvent) => {},
      signal: new AbortController().signal,
    };
    assert.equal(await provider.run(run), "completed");
    await assert.rejects(provider.run({ ...run, effort: "ultra" }), /reasoning effort.*unavailable/i);
  });
});

test("Codex sends an attached image as a native input alongside an unmodified text prompt", async () => {
  await withCodexFixture(async (provider) => {
    assert.equal(await provider.run({
      threadId: "existing-thread",
      model: "model-alpha",
      effort: "low",
      prompt: imagePrompt,
      images: [image],
      started: async () => {},
      onEvent: () => {},
      signal: new AbortController().signal,
    }), "completed");
  });
});

test("Codex rejects images when the catalog identifies the chosen or resumed model as text-only", async () => {
  await withCodexFixture(async (provider) => {
    const run = {
      threadId: "existing-thread",
      prompt: imagePrompt,
      images: [image],
      started: async () => assert.fail("an unsupported image should not start a turn"),
      onEvent: () => {},
      signal: new AbortController().signal,
    };
    const error = /Default model does not accept image attachments/;
    await assert.rejects(provider.run(run), error);
    await assert.rejects(provider.run({ ...run, model: "default-model" }), error);
  });
});

test("Codex reports real quota windows from its account bucket without inventing reset times", async () => {
  await withCodexFixture(async (provider) => {
    const controls = await provider.controls();
    assert.equal(controls.models.length, 2);
    assert.deepEqual(controls.rateLimits, {
      primary: { usedPercent: 18.5, windowDurationMins: 300, resetsAt: 1730947200 },
      secondary: { usedPercent: 47 },
    });
  });
});

test("Codex reports the active thread's last context size when the provider supplies its model window", async () => {
  await withCodexFixture(async (provider) => {
    const contexts: ProviderEvent[] = [];
    await provider.run({
      threadId: "existing-thread",
      model: "model-alpha",
      effort: "low",
      prompt: "Measure the active context.",
      started: async () => {},
      onEvent: (event) => {
        if (event.kind === "context") contexts.push(event);
      },
      signal: new AbortController().signal,
    });
    assert.deepEqual(contexts, [{ kind: "context", context: { usedTokens: 12340, contextWindow: 50000 } }]);
  });
});

test("Codex delivers a steering message to the bound turn and rejects it after completion", async () => {
  await withCodexFixture(async (provider) => {
    let sendSteering: ((text: string) => Promise<void>) | undefined;
    let delivery: Promise<void> | undefined;
    let turnBound = false;
    const status = await provider.run({
      threadId: "existing-thread",
      model: "model-alpha",
      effort: "low",
      prompt: "Wait for a steering message.",
      started: async (threadId, turnId) => {
        assert.equal(threadId, "existing-thread");
        assert.equal(turnId, "new-turn");
        turnBound = true;
      },
      steer: (send: (text: string) => Promise<void>) => {
        assert.ok(turnBound);
        sendSteering = send;
        delivery = (async () => {
          await assert.rejects(send("Bearer synthetic_fixture_credential"), /credential-like value/);
          await send("  Keep the current layout.  ");
        })();
        void delivery.catch(() => {});
      },
      onEvent: () => {},
      signal: new AbortController().signal,
    });
    assert.ok(sendSteering, "the active turn should expose steering");
    await delivery;
    assert.equal(status, "completed");
    await assert.rejects(sendSteering("Keep the current layout."), /turn.*no longer active/i);
  });
});

test("the Codex idle timeout pauses while the user is deciding on a command", async () => {
  await withCodexFixture(async (provider) => {
    let toolCalls = 0;
    const result = await provider.run({
      threadId: "existing-thread",
      model: "model-alpha",
      effort: "low",
      prompt: "Wait for a command approval.",
      tools: [{
        name: "run_project_command", type: "function", description: "Fixture", inputSchema: {},
        async invoke() {
          toolCalls++;
          await new Promise((resolve) => setTimeout(resolve, 350));
          return "previous command result";
        },
      }],
      started: async () => {},
      onEvent: () => {},
      signal: new AbortController().signal,
    });
    assert.equal(result, "completed");
    assert.equal(toolCalls, 1);
  }, 150);
});

test("Codex reconnects to the same thread and returns saved command output without running it again", async () => {
  await withCodexFixture(async (provider) => {
    let toolCalls = 0;
    const starts: string[] = [];
    const events: ProviderEvent[] = [];
    const result = await provider.run({
      threadId: "existing-thread",
      model: "model-alpha",
      effort: "low",
      prompt: "Recover an interrupted command.",
      tools: [{
        name: "run_project_command", type: "function", description: "Fixture", inputSchema: {},
        async invoke() {
          toolCalls++;
          return "previous command result";
        },
      }],
      started: async (id) => { starts.push(id); },
      onEvent: (event) => events.push(event),
      signal: new AbortController().signal,
    });
    assert.equal(result, "completed");
    assert.equal(toolCalls, 1);
    assert.deepEqual(starts, ["existing-thread", "existing-thread"]);
    assert.ok(events.some((event) => event.kind === "progress" && event.detail.includes("Reconnecting")));
  });
});
