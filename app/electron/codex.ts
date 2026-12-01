import { type ChildProcessByStdio, execFile, spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { promisify } from "node:util";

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

class RpcClient {
  private nextId = 1;
  private pending = new Map<
    number,
    { finish: (value: unknown) => void; fail: (error: Error) => void }
  >();
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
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
    const error = new Error(message);
    for (const waiter of this.pending.values()) waiter.fail(error);
    this.onClose(error);
  }

  private send(value: unknown) {
    this.child.stdin.write(JSON.stringify(value) + "\n");
  }

  request(method: string, params: unknown = {}): Promise<ObjectValue> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const end = () => {
        clearTimeout(timer);
        this.pending.delete(id);
      };
      const timer = setTimeout(() => {
        end();
        reject(new Error(`Codex timed out on ${method}.`));
      }, 20_000);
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

export type ProviderRun = {
  threadId?: string;
  prompt: string;
  instructions?: string;
  outputSchema?: unknown;
  started: (threadId: string, turnId: string) => Promise<void>;
  onEvent: (event: ProviderEvent) => void;
  ask?: (question: string) => Promise<string>;
  tools?: ProviderTool[];
  signal: AbortSignal;
};

export interface ConversationProvider {
  status(): Promise<{ ready: boolean; detail: string }>;
  run(input: ProviderRun): Promise<"completed" | "failed" | "cancelled">;
}

export class CodexProvider implements ConversationProvider {
  constructor(private readonly root: string) {}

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

  async run(input: ProviderRun): Promise<"completed" | "failed" | "cancelled"> {
    if (input.signal.aborted) return "cancelled";
    const client = await this.connect();
    const tools = new Map(input.tools?.map((tool) => [tool.name, tool]));
    let threadId = "";
    let turnId = "";
    let interruptTimer: ReturnType<typeof setTimeout> | undefined;
    let turnTimer: ReturnType<typeof setTimeout> | undefined;
    function interrupt() {
      if (!turnId) return;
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
    client.onClose = (error) =>
      input.signal.aborted ? resolveTurn("cancelled") : rejectTurn(error);
    let activeTurn = false;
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
            void result.then((answer) =>
              client.respond(serverRequest, {
                success: true,
                contentItems: [{ type: "inputText", text: answer }],
              })
            ).catch((error) => client.respond(serverRequest, {
              success: false,
              contentItems: [{ type: "inputText", text: safeText(String(error), 500) }],
            }));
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
      const event = normalizeProviderEvent(rpc.method, params);
      if (!event) return;
      input.onEvent(event);
      if (event.kind === "finished") resolveTurn(event.status);
    };

    input.signal.addEventListener("abort", interrupt);
    try {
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
          environments: [],
          dynamicTools: [
            ...(input.ask ? [questionTool] : []),
            ...(input.tools ?? []).map(({ invoke, ...definition }) => definition),
          ],
        });
      const thread = object(result.thread);
      threadId = typeof thread.id === "string" ? thread.id : "";
      if (
        !threadId || result.approvalPolicy !== "never" ||
        object(result.sandbox).type !== "readOnly" ||
        object(result.sandbox).networkAccess !== false
      ) {
        throw new Error(
          "The Codex thread did not confirm its read-only policy.",
        );
      }
      if (input.signal.aborted) return "cancelled";
      activeTurn = true;
      const started = await client.request("turn/start", {
        threadId,
        environments: [],
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
        input: [{ type: "text", text: input.prompt }],
        ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
      });
      const id = object(started.turn).id;
      if (typeof id !== "string") {
        throw new Error("Codex did not return a turn ID.");
      }
      turnId = id;
      await input.started(threadId, turnId);
      if (input.signal.aborted) interrupt();
      turnTimer = setTimeout(() => client.stop(), 5 * 60_000);
      return await done;
    } finally {
      input.signal.removeEventListener("abort", interrupt);
      clearTimeout(interruptTimer);
      clearTimeout(turnTimer);
      client.stop();
    }
  }
}
