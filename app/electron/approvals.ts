import { createHash, randomUUID } from "node:crypto";
import type {
  ActionApproval,
  ApprovalScope,
  WorkstationSession,
} from "../src/shared/contracts";
import { StateStore } from "./storage";

export function audit(
  chat: WorkstationSession,
  action: string,
  detail: string,
) {
  chat.audit.push({
    id: randomUUID(),
    at: new Date().toISOString(),
    action,
    detail,
  });
}

function fingerprint(scope: ApprovalScope): string {
  return createHash("sha256").update(JSON.stringify([
    scope.action,
    scope.target,
    scope.command,
    scope.packages,
    scope.lifecycleScripts,
    scope.commit,
    scope.diffDigest,
    scope.lockfileDigest,
  ])).digest("hex");
}

export class ApprovalGate {
  constructor(private readonly store: StateStore) {}

  async propose(
    sessionId: string,
    scope: ApprovalScope,
    onProposed?: (chat: WorkstationSession, approval: ActionApproval) => void,
  ): Promise<ActionApproval> {
    const record: ActionApproval = {
      id: randomUUID(),
      scope,
      digest: fingerprint(scope),
      status: "pending",
    };
    await this.store.update((draft) => {
      const chat = draft.sessions.find((item) => item.id === sessionId);
      if (!chat) throw new Error("Chat not found.");
      (chat.approvals ??= []).push(record);
      onProposed?.(chat, record);
      audit(chat, record.status === "approved" ? "approval_automatic" : "approval_requested", `${scope.action} · ${record.id}`);
    });
    return record;
  }

  async decide(
    sessionId: string,
    id: string,
    approved: boolean,
  ): Promise<void> {
    await this.store.update((draft) => {
      const chat = draft.sessions.find((item) => item.id === sessionId);
      const record = chat?.approvals?.find((item) => item.id === id);
      if (!chat || !record || record.status !== "pending") {
        throw new Error("Approval is no longer pending.");
      }
      record.status = approved ? "approved" : "denied";
      audit(chat, approved ? "approval_granted" : "approval_denied", record.id);
    });
  }

  async run<T>(
    sessionId: string,
    id: string,
    actual: ApprovalScope,
    effect: () => Promise<T>,
  ): Promise<T> {
    await this.store.update((draft) => {
      const chat = draft.sessions.find((item) => item.id === sessionId);
      const record = chat?.approvals?.find((item) => item.id === id);
      if (
        !chat || !record || record.status !== "approved" ||
        record.digest !== fingerprint(actual)
      ) {
        throw new Error(
          "This action requires a fresh approval for its exact scope.",
        );
      }
      record.status = "used";
      audit(chat, "approval_used", record.id);
    });
    return effect();
  }
}
