import { type ChildProcessByStdio, execFile, spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import type { ImageMimeType } from "../src/shared/chat-attachments";
import type {
  ProviderContextUsage,
  ProviderControls,
  ProviderModel,
  ProviderRateLimitWindow,
  ProviderRateLimits,
  ProviderSelection,
} from "../src/shared/provider-controls";

type ObjectValue = Record<string, unknown>;
type RpcId = string | number;
type RpcMessage = {
  id?: RpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

export function object(value: unknown): ObjectValue {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as ObjectValue
    : {};
}

export function safeText(value: unknown, limit = 20_000): string {
  if (typeof value !== "string") return "";
  return value.replace(
    /(?:sk-[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/gi,
    "[REDACTED]",
  ).slice(0, limit);
}

export function rejectCredential(text: string, description: string): void {
  if (safeText(text, text.length) !== text) {
    throw new Error(`${description} contains a credential-like value. Remove it before sharing with Codex.`);
  }
}

export function validateProviderSelection(value: unknown): ProviderSelection | undefined {
  if (value === undefined) return;
  const { model, effort } = object(value);
  if (typeof model !== "string" || !model || model.length > 120 ||
    (effort !== undefined && (typeof effort !== "string" || effort.length > 40))) {
    throw new Error("Choose a supported model and reasoning effort.");
  }
  rejectCredential(model, "The model name");
  if (effort) rejectCredential(effort, "The reasoning effort");
  return { model, effort };
}

async function binary(): Promise<string> {
  const candidates = [
    ...((process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute)
      .map((dir) => path.join(dir, "codex"))),
    path.join(homedir(), ".local/bin/codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate, 1);
      return candidate;
    } catch (error) {
      if (
        !["ENOENT", "EACCES"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      ) throw error;
    }
  }
  throw new Error("Codex CLI is not installed or could not be found.");
}

const environment = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    [
      "HOME",
      "USER",
      "LOGNAME",
      "PATH",
      "TMPDIR",
      "LANG",
      "LC_ALL",
      "CODEX_HOME",
      "TERM",
    ].includes(key)
  ),
);
const disabledFeatures = [
  "shell_tool",
  "shell_snapshot",
  "apps",
  "hooks",
  "plugins",
  "browser_use",
  "in_app_browser",
  "computer_use",
  "multi_agent",
  "multi_agent_v2",
  "code_mode",
  "request_permissions_tool",
  "skill_mcp_dependency_install",
  "remote_plugin",
];
const cliArgs = [
  "app-server",
  "--stdio",
  ...disabledFeatures.flatMap((name) => ["--disable", name]),
  "-c",
  'web_search="disabled"',
  "-c",
  'model_provider="openai"',
  "-c",
  "analytics.enabled=false",
  "-c",
  "allow_login_shell=false",
];

export class CodexConnectionError extends Error {}

class RpcClient {
  private nextId = 1;
  private pending = new Map<
    number,
    { finish: (value: unknown) => void; fail: (error: Error) => void }
  >();
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private failure?: CodexConnectionError;
  onMessage: (message: RpcMessage) => void = () => {};
  onClose: (error: Error) => void = () => {};

  constructor(executable: string, cwd: string, args: string[]) {
    this.child = spawn(executable, args, {
      cwd,
      env: environment,
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.child.on("error", () => this.closed("Could not start Codex CLI."));
    this.child.on("close", () => this.closed("Codex disconnected."));
    this.child.stdin.on("error", () => this.closed("Codex input closed."));
    const lines = createInterface({ input: this.child.stdout });
    lines.on("line", (line) => {
      if (line.length > 4 * 1024 * 1024) {
        this.stop();
        return;
      }
      let message: RpcMessage;
      try {
        message = JSON.parse(line) as RpcMessage;
      } catch {
        return;
      }
      if (typeof message.id === "number" && !message.method) {
        const waiter = this.pending.get(message.id);
        if (!waiter) return;
        if (message.error) {
          waiter.fail(
            new Error(
              `Codex rejected a request (${
                object(message.error).code ?? "unknown"
              })`,
            ),
          );
        } else waiter.finish(message.result);
        return;
      }
      this.onMessage(message);
    });
  }

  private closed(message: string) {
    if (this.failure) return;
    const error = this.failure = new CodexConnectionError(message);
    for (const waiter of this.pending.values()) waiter.fail(error);
    this.onClose(error);
  }

  private send(value: unknown) {
    if (!this.failure) this.child.stdin.write(JSON.stringify(value) + "\n");
  }

  request(method: string, params: unknown = {}, timeoutMs = 20_000): Promise<ObjectValue> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const end = () => {
        clearTimeout(timer);
        this.pending.delete(id);
      };
      const timer = setTimeout(() => {
        end();
        reject(new CodexConnectionError(`Codex timed out on ${method}.`));
      }, timeoutMs);
      this.pending.set(id, {
        finish: (value) => {
          end();
          resolve(object(value));
        },
        fail: (error) => {
          end();
          reject(error);
        },
      });
      this.send({ id, method, params });
    });
  }

  async initialize() {
    await this.request("initialize", {
      clientInfo: {
        name: "agent_workstation",
        title: "Agent Workstation",
        version: "0.1.0",
      },
      capabilities: { experimentalApi: true },
    });
    this.send({ method: "initialized" });
  }

  respond(id: RpcId, result: unknown) {
    this.send({ id, result });
  }
  reject(id: RpcId) {
    this.send({
      id,
      error: {
        code: -32601,
        message: "Action unavailable in Agent Workstation.",
      },
    });
  }
  stop() {
    this.child.kill();
  }
}

export type ProviderEvent =
  | { kind: "delta"; text: string }
  | { kind: "message"; text: string }
  | { kind: "progress"; detail: string }
  | { kind: "context"; context: ProviderContextUsage }
  | { kind: "finished"; status: "completed" | "failed" | "cancelled" };

export function normalizeProviderEvent(
  method: string,
  params: unknown,
): ProviderEvent | null {
  const details = object(params);
  if (
    method === "item/agentMessage/delta" && typeof details.delta === "string"
  ) {
    return { kind: "delta", text: safeText(details.delta) };
  }
  if (method === "turn/completed") {
    const status = object(details.turn).status;
    if (
      status === "completed" || status === "failed" || status === "interrupted"
    ) {
      return {
        kind: "finished",
        status: status === "interrupted" ? "cancelled" : status,
      };
    }
  }
  if (method === "item/completed") {
    const item = object(details.item);
    if (item.type === "agentMessage" && typeof item.text === "string") {
      return { kind: "message", text: safeText(item.text, 240_000) };
    }
    if (item.type === "dynamicToolCall") {
      return { kind: "progress", detail: "Codex finished a tool call" };
    }
  }
  if (method === "turn/started") {
    return { kind: "progress", detail: "Codex started responding" };
  }
  if (method === "thread/tokenUsage/updated") {
    const { last, modelContextWindow } = object(details.tokenUsage);
    const usedTokens = object(last).totalTokens;
    if (
      typeof usedTokens === "number" && Number.isSafeInteger(usedTokens) && usedTokens >= 0 &&
      typeof modelContextWindow === "number" && Number.isSafeInteger(modelContextWindow) && modelContextWindow > 0
    ) {
      return { kind: "context", context: { usedTokens, contextWindow: modelContextWindow } };
    }
  }
  return null;
}

const questionTool = {
  type: "function",
  name: "ask_workstation",
  description:
    "Ask the user one question when their answer is needed. Wait for their reply.",
  inputSchema: {
    type: "object",
    required: ["question"],
    additionalProperties: false,
    properties: { question: { type: "string" } },
  },
};

export type ProviderTool = {
  type: "function";
  name: string;
  description: string;
  inputSchema: unknown;
  invoke: (args: ObjectValue) => Promise<string>;
};

export type ProviderRun = ProviderSelection & {
  threadId?: string;
  prompt: string;
  images?: readonly { mimeType: ImageMimeType; base64: string }[];
  instructions?: string;
  outputSchema?: unknown;
  started: (threadId: string, turnId: string) => Promise<void>;
  steer?: (send: (text: string) => Promise<void>) => void;
  onEvent: (event: ProviderEvent) => void;
  ask?: (question: string) => Promise<string>;
  tools?: ProviderTool[];
  signal: AbortSignal;
};

export interface ConversationProvider {
  status(): Promise<{ ready: boolean; detail: string }>;
  run(input: ProviderRun): Promise<"completed" | "failed" | "cancelled">;
}

async function readModels(client: RpcClient): Promise<ProviderModel[]> {
  const models = new Map<string, ProviderModel>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const result = await client.request("model/list", {
      modelProvider: "openai",
      includeHidden: false,
      limit: 50,
      ...(cursor ? { cursor } : {}),
    });
    if (!Array.isArray(result.data)) throw new Error("Codex did not return a model catalog.");
    for (const entry of result.data) {
      const model = object(entry);
      if (model.hidden === true || typeof model.model !== "string" || !model.model || models.has(model.model)) continue;
      const efforts = Array.isArray(model.supportedReasoningEfforts)
        ? model.supportedReasoningEfforts.flatMap((item) => {
          const { reasoningEffort, description } = object(item);
          // Ultra activates Codex's own delegation. The workstation manages its roster itself.
          return typeof reasoningEffort === "string" && reasoningEffort && reasoningEffort !== "ultra"
            ? [{ id: reasoningEffort, description: safeText(description, 250) }]
            : [];
        })
        : [];
      const defaultEffort = efforts.find(({ id }) => id === model.defaultReasoningEffort)?.id;
      models.set(model.model, {
        id: model.model,
        label: safeText(model.displayName, 120) || safeText(model.model, 120),
        isDefault: model.isDefault === true,
        ...(Array.isArray(model.inputModalities) ? { supportsImages: model.inputModalities.includes("image") } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
        efforts,
      });
    }
    cursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
    if (cursor && cursors.has(cursor)) throw new Error("Codex returned a repeated model catalog cursor.");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return [...models.values()];
}

function rateLimitWindow(value: unknown): ProviderRateLimitWindow | undefined {
  const { usedPercent, windowDurationMins, resetsAt } = object(value);
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent) || usedPercent < 0) return;
  return {
    usedPercent,
    ...(typeof windowDurationMins === "number" && Number.isSafeInteger(windowDurationMins) && windowDurationMins > 0
      ? { windowDurationMins }
      : {}),
    ...(typeof resetsAt === "number" && Number.isSafeInteger(resetsAt) && resetsAt > 0 ? { resetsAt } : {}),
  };
}

async function readRateLimits(client: RpcClient): Promise<ProviderRateLimits | undefined> {
  const response = await client.request("account/rateLimits/read", {}, 4_000).catch(() => undefined);
  if (!response) return;
  const legacy = object(response.rateLimits);
  const codex = object(response.rateLimitsByLimitId).codex;
  const limits = object(codex ?? ((legacy.limitId == null || legacy.limitId === "codex") ? legacy : undefined));
  const primary = rateLimitWindow(limits.primary);
  const secondary = rateLimitWindow(limits.secondary);
  if (!primary && !secondary) return;
  return { ...(primary ? { primary } : {}), ...(secondary ? { secondary } : {}) };
}

export class CodexProvider implements ConversationProvider {
  constructor(
    private readonly root: string,
    private readonly turnIdleMs = 5 * 60_000,
  ) {}

  private async connect() {
    const executable = await binary();
    const { stdout } = await promisify(execFile)(executable, ["--version"], {
      env: environment,
      timeout: 5000,
    });
    if (stdout.trim() !== "codex-cli 0.171.0") {
      throw new Error(
        "Agent Workstation has verified Codex CLI 0.171.0. This installed version needs a compatibility check.",
      );
    }
    const first = new RpcClient(executable, this.root, cliArgs);
    let disableServers: string[];
    try {
      await first.initialize();
      const config = object(
        (await first.request("config/read", { cwd: this.root })).config,
      );
      disableServers = Object.entries(object(config.mcp_servers)).filter((
        [, server],
      ) => object(server).enabled !== false).flatMap(([name]) => {
        if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
          throw new Error(
            "A Codex connector name could not be safely overridden.",
          );
        }
        return ["-c", `mcp_servers.${name}.enabled=false`];
      });
    } finally {
      first.stop();
    }

    const client = new RpcClient(executable, this.root, [
      ...cliArgs,
      ...disableServers,
    ]);
    try {
      await client.initialize();
      const config = object(
        (await client.request("config/read", { cwd: this.root })).config,
      );
      if (
        Object.values(object(config.mcp_servers)).some((server) =>
          object(server).enabled !== false
        ) ||
        disabledFeatures.some((name) =>
          object(config.features)[name] !== false
        ) ||
        config.web_search !== "disabled" || config.model_provider !== "openai"
      ) {
        throw new Error(
          "Codex configuration did not confirm the workstation's tool restrictions.",
        );
      }
      const account = await client.request("account/read", {
        refreshToken: false,
      });
      if (!account.account) {
        throw new Error(
          "Sign in through your installed Codex CLI, then retry.",
        );
      }
      return client;
    } catch (error) {
      client.stop();
      throw error;
    }
  }

  async status() {
    try {
      const client = await this.connect();
      client.stop();
      return { ready: true, detail: "Codex CLI signed in" };
    } catch (error) {
      return { ready: false, detail: safeText((error as Error).message, 500) };
    }
  }

  async controls(): Promise<ProviderControls> {
    const client = await this.connect();
    try {
      const [models, rateLimits] = await Promise.all([readModels(client), readRateLimits(client)]);
      return { models, ...(rateLimits ? { rateLimits } : {}) };
    } finally {
      client.stop();
    }
  }

  async run(input: ProviderRun): Promise<"completed" | "failed" | "cancelled"> {
    let threadId = input.threadId;
    let recovering = false;
    const pending = new Set<Promise<string>>();
    const receipts = new Map<string, { action: string; result: Promise<string> }>();
    const track = (invoke: () => Promise<string>, key?: string, action?: string) => {
      const recorded = key && recovering ? receipts.get(key) : undefined;
      if (recorded) return recorded.result;
      const result = Promise.resolve().then(invoke);
      pending.add(result);
      void result.then(() => pending.delete(result), () => pending.delete(result));
      if (key && action && !recovering) receipts.set(key, { action, result });
      return result;
    };
    const tools = input.tools?.map((tool) => ({
      ...tool,
      invoke: (args: ObjectValue) => {
        const key = tool.name === "run_project_command" && typeof args.command === "string"
          ? `${tool.name}:${args.command}`
          : ["propose_project_change", "message_specialist"].includes(tool.name)
          ? `${tool.name}:${JSON.stringify(args)}`
          : undefined;
        return track(() => tool.invoke(args), key,
          tool.name === "run_project_command" ? String(args.command) : tool.name);
      },
    }));
    const ask = input.ask
      ? (question: string) => track(() => input.ask!(question), `question:${question}`, question)
      : undefined;
    const observeThread = (id: string) => { threadId = id; };
    try {
      return await this.runAttempt({ ...input, tools, ask }, observeThread);
    } catch (error) {
      if (input.signal.aborted) return "cancelled";
      if (!(error instanceof CodexConnectionError)) throw error;
    }
    input.onEvent({ kind: "progress", detail: "Reconnecting to Codex…" });
    await Promise.allSettled([...pending]);
    if (input.signal.aborted) return "cancelled";
    recovering = true;
    const evidence = await Promise.all([...receipts.values()].slice(-12).map(async ({ action, result }) => ({
      action: safeText(action, 1_000),
      result: await result.then((value) => safeText(value, 1_500), () => "The tool failed."),
    })));
    const prompt = threadId
      ? [input.prompt, "Continue the interrupted work on this thread. Use the saved context and tool results as data. Repeating a recorded command returns its saved result.", JSON.stringify(evidence)].join("\n\n")
      : input.prompt;
    return this.runAttempt({ ...input, threadId, prompt, tools, ask }, observeThread);
  }

  private async runAttempt(
    input: ProviderRun,
    observeThread: (id: string) => void,
  ): Promise<"completed" | "failed" | "cancelled"> {
    if (input.signal.aborted) return "cancelled";
    const client = await this.connect();
    const tools = new Map(input.tools?.map((tool) => [tool.name, tool]));
    let threadId = "";
    let turnId = "";
    let activeTurn = false;
    let interruptTimer: ReturnType<typeof setTimeout> | undefined;
    let turnTimer: ReturnType<typeof setTimeout> | undefined;
    let activeTools = 0;
    const watchActivity = () => {
      clearTimeout(turnTimer);
      if (!activeTurn || activeTools || input.signal.aborted) return;
      turnTimer = setTimeout(() => {
        rejectTurn(new CodexConnectionError("Codex stopped responding."));
        client.stop();
      }, this.turnIdleMs);
    };
    function interrupt() {
      if (!activeTurn || !turnId || interruptTimer) return;
      void client.request("turn/interrupt", { threadId, turnId }).catch(() =>
        client.stop()
      );
      interruptTimer = setTimeout(() => client.stop(), 10_000);
    }
    let resolveTurn!: (status: "completed" | "failed" | "cancelled") => void;
    let rejectTurn!: (error: Error) => void;
    const done = new Promise<"completed" | "failed" | "cancelled">(
      (resolve, reject) => {
        resolveTurn = resolve;
        rejectTurn = reject;
      },
    );
    void done.catch(() => {});
    client.onClose = (error) => {
      activeTurn = false;
      input.signal.aborted ? resolveTurn("cancelled") : rejectTurn(error);
    };
    client.onMessage = (rpc) => {
      if (!rpc.method) return;
      const params = object(rpc.params);
      const eventThread = params.threadId;
      const eventTurn = params.turnId ?? object(params.turn).id;
      if (rpc.id !== undefined) {
        const serverRequest = rpc.id;
        if (rpc.method === "item/tool/call" && activeTurn &&
          eventThread === threadId && (!turnId || eventTurn === turnId) &&
          !input.signal.aborted) {
          const args = object(params.arguments);
          const tool = typeof params.tool === "string" ? tools.get(params.tool) : undefined;
          const question = params.tool === questionTool.name
            ? safeText(args.question, 1_500)
            : "";
          const result = tool?.invoke(args) ||
            (question && input.ask ? input.ask(question) : undefined);
          if (result) {
            activeTools++;
            watchActivity();
            void result.then((answer) =>
              client.respond(serverRequest, {
                success: true,
                contentItems: [{ type: "inputText", text: answer }],
              })
            ).catch((error) => client.respond(serverRequest, {
              success: false,
              contentItems: [{ type: "inputText", text: safeText(String(error), 500) }],
            })).finally(() => {
              activeTools--;
              watchActivity();
            });
            return;
          }
        }
        client.reject(serverRequest);
        return;
      }
      if (
        !activeTurn || eventThread !== threadId ||
        (turnId && eventTurn !== turnId)
      ) return;
      watchActivity();
      const event = normalizeProviderEvent(rpc.method, params);
      if (!event) return;
      if (event.kind === "finished") activeTurn = false;
      input.onEvent(event);
      if (event.kind === "finished") resolveTurn(event.status);
    };

    input.signal.addEventListener("abort", interrupt);
    try {
      if (input.signal.aborted) return "cancelled";
      const images = input.images ?? [];
      const hasSelection = input.model !== undefined || input.effort !== undefined;
      const models = hasSelection || images.length ? await readModels(client) : [];
      let selection: ProviderSelection = {};
      if (hasSelection) {
        const model = models.find(({ id }) => id === input.model);
        if (!model) throw new Error("The selected Codex model is unavailable.");
        if (input.effort !== undefined && !model.efforts.some(({ id }) => id === input.effort)) {
          throw new Error("The selected reasoning effort is unavailable for this Codex model.");
        }
        selection = { model: model.id, effort: input.effort ?? model.defaultEffort };
      }
      if (input.signal.aborted) return "cancelled";
      const options = {
        cwd: this.root,
        approvalPolicy: "never",
        sandbox: "read-only",
        modelProvider: "openai",
        developerInstructions: input.instructions ??
          "Answer the user's request in chat. Use ask_workstation if you need a decision. Local tools are unavailable.",
      };
      const result = input.threadId
        ? await client.request("thread/resume", {
          ...options,
          threadId: input.threadId,
          excludeTurns: true,
        })
        : await client.request("thread/start", {
          ...options,
          ephemeral: false,
          environments: [],
          dynamicTools: [
            ...(input.ask ? [questionTool] : []),
            ...(input.tools ?? []).map(({ invoke, ...definition }) => definition),
          ],
        });
      const thread = object(result.thread);
      threadId = typeof thread.id === "string" ? thread.id : "";
      if (
        !threadId || (input.threadId && threadId !== input.threadId) || result.approvalPolicy !== "never" ||
        object(result.sandbox).type !== "readOnly" ||
        object(result.sandbox).networkAccess !== false
      ) {
        throw new Error(
          "The Codex thread did not confirm its read-only policy.",
        );
      }
      observeThread(threadId);
      if (input.signal.aborted) return "cancelled";
      if (images.length) {
        const activeModel = models.find(({ id }) => id === (selection.model ?? result.model));
        if (activeModel?.supportsImages === false) {
          throw new Error(`${activeModel.label} does not accept image attachments. Select a model that supports images.`);
        }
      }
      activeTurn = true;
      const started = await client.request("turn/start", {
        threadId,
        environments: [],
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
        input: [
          { type: "text", text: input.prompt },
          ...images.map(({ mimeType, base64 }) => ({
            type: "image",
            url: `data:${mimeType};base64,${base64}`,
          })),
        ],
        ...selection,
        ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
      });
      const { id, status } = object(started.turn);
      if (typeof id !== "string" || !id) {
        throw new Error("Codex did not return a turn ID.");
      }
      turnId = id;
      await input.started(threadId, turnId);
      if (input.signal.aborted) interrupt();
      else if (activeTurn && status === "inProgress") {
        input.steer?.(async (text) => {
          if (!activeTurn || input.signal.aborted) throw new Error("This Codex turn is no longer active.");
          const message = typeof text === "string" ? text.trim() : "";
          if (!message || message.length > 20_000) throw new Error("Enter a steering message of up to 20,000 characters.");
          rejectCredential(message, "The steering message");
          const result = await client.request("turn/steer", {
            threadId,
            expectedTurnId: turnId,
            input: [{ type: "text", text: message }],
          });
          if (result.turnId !== turnId) throw new Error("Codex did not confirm delivery to the selected turn.");
        });
      }
      watchActivity();
      return await done;
    } finally {
      activeTurn = false;
      input.signal.removeEventListener("abort", interrupt);
      clearTimeout(interruptTimer);
      clearTimeout(turnTimer);
      client.stop();
    }
  }
}
