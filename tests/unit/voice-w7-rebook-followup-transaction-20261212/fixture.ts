import type { VoiceOperationReceiptView } from "@drts/contracts";
import type { Pool } from "pg";
import { vi } from "vitest";
import { DatabaseService } from "../../../apps/api/src/common/db";
import {
  VoiceBookingRepository,
  type VoiceApplicationEventRecord,
  type VoiceQueryExecutor,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { VerifiedRebookPreflight } from "../../../apps/api/src/modules/voice-booking/rebooking/followup-readback";
import {
  syncRebookFollowupAfterCreation,
  readRebookFollowupOnReconnect,
} from "../../../apps/api/src/modules/voice-booking/rebooking/followup-transaction";

const readOnly = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY";
export const recovery = ["BEGIN", readOnly, "read", "COMMIT", "release"];
export const context = {
  voiceSessionId: "session-1",
  resourceScopeId: "scope-1",
  leaseEpoch: 4,
  routeProfileVersion: 2,
  sessionVersion: 12,
  controlOwner: "ai" as const,
  executionRef: "exec-1",
};
const { voiceSessionId } = context;
const callId = "call-1";
export const bookingRef = "original";
const step = {
  voiceSessionId,
  taskRef: "task_rebook_1",
  resourceRefs: [bookingRef],
  resourceVersions: { [bookingRef]: "7" },
};
export const verified = {
  binding: { callId, attemptRef: "rebook_1", bookingRef, originalVersion: 7 },
  cancellation: {
    ...step,
    intentId: "cancel-1",
    operationRef: "op_cancel_rebook_1",
    effect: "cancel_booking" as const,
  },
  creation: {
    ...step,
    intentId: "create-1",
    operationRef: "op_new_rebook_1",
    effect: "create_booking" as const,
  },
} satisfies VerifiedRebookPreflight;

export function receipt(
  operation: "creation" | "cancellation",
  state: VoiceOperationReceiptView["state"],
  receiptVersion = 1,
): VoiceOperationReceiptView {
  const { taskRef, operationRef, effect } = verified[operation];
  const resourceRef =
    operation === "cancellation"
      ? bookingRef
      : state === "succeeded"
        ? "replacement"
        : null;
  return {
    taskRef,
    operationRef,
    effect,
    state,
    receiptVersion,
    resourceRef,
    resourceType: resourceRef ? "order" : null,
    actionKey: operationRef,
    updatedAt: "2026-12-12T03:00:00.000Z",
  };
}

type FollowupContext = Parameters<typeof syncRebookFollowupAfterCreation>[1];

function initialState() {
  const session: Omit<FollowupContext, "executionRef"> & { callId: string } = {
    voiceSessionId,
    callId,
    resourceScopeId: context.resourceScopeId,
    routeProfileVersion: context.routeProfileVersion,
    controlOwner: context.controlOwner,
    leaseEpoch: context.leaseEpoch,
    sessionVersion: context.sessionVersion,
  };
  const events: VoiceApplicationEventRecord[] = [];
  const receipts: Record<
    "cancellation" | "creation",
    VoiceOperationReceiptView | null
  > = {
    cancellation: receipt("cancellation", "succeeded"),
    creation: receipt("creation", "failed"),
  };
  return { session, events, receipts };
}

// Keep both transaction managers, including ambient client checkout and
// savepoint translation. Only pool/client and repository data I/O are doubles.
export function fixture(state = initialState()) {
  const { events, receipts, session } = state;
  const log: string[] = [];
  const hooks = {
    beforeCommit: vi.fn<() => Promise<void>>(),
    afterCommit: vi.fn<() => Promise<void>>(),
    failAppend: false,
    failRead: false,
    hideReceipts: false,
    receiptRead: vi.fn<(id: string, ref: string) => void>(),
  };
  class Client {
    staged: VoiceApplicationEventRecord[] | undefined;
    savepoints: number[] = [];

    async query(sql: string) {
      log.push(sql);
      if (sql === "BEGIN") this.staged = [];
      else if (sql === readOnly) transaction(this);
      else if (sql.startsWith("SAVEPOINT ")) {
        this.savepoints.push(transaction(this).length);
      } else if (sql.startsWith("ROLLBACK TO SAVEPOINT ")) {
        transaction(this).length = this.savepoints.at(-1)!;
      } else if (sql.startsWith("RELEASE SAVEPOINT ")) {
        this.savepoints.pop();
      } else if (sql === "COMMIT") {
        await hooks.beforeCommit();
        events.push(...transaction(this));
        this.staged = undefined;
        await hooks.afterCommit();
      } else if (sql === "ROLLBACK") this.staged = undefined;
      else throw new Error("unexpected SQL: " + sql);
      return { rows: [], rowCount: 0, command: sql, oid: 0, fields: [] };
    }

    release() {
      log.push("release");
    }
  }
  function transaction(tx: VoiceQueryExecutor) {
    if (!(tx instanceof Client) || !tx.staged)
      throw new Error("expected the current transaction");
    return tx.staged;
  }
  const db = new DatabaseService({
    connect: async () => new Client(),
  } as unknown as Pool);
  const repo = new VoiceBookingRepository(db);
  Object.assign(repo, {
    async findSessionById(id: string, tx: VoiceQueryExecutor) {
      transaction(tx);
      return id === session.voiceSessionId ? { ...session } : null;
    },
    async findResourceScopeById(scopeId: string, tx: VoiceQueryExecutor) {
      transaction(tx);
      return { scopeId, brandId: "brand-1" };
    },
    async findIntentByOperationRef(
      _: string,
      ref: string,
      tx: VoiceQueryExecutor,
    ) {
      transaction(tx);
      if (ref === verified.cancellation.operationRef)
        return {
          ...verified.cancellation,
          status: "committed",
          action: "cancel_booking",
          targetResourceType: "order",
          targetResourceRef: bookingRef,
          boundOrderId: bookingRef,
        };
      if (ref !== verified.creation.operationRef) return null;
      const boundOrderId =
        receipts.creation?.state === "succeeded" ? "replacement" : null;
      return {
        ...verified.creation,
        action: "create_owned_order",
        status: boundOrderId
          ? "committed"
          : receipts.creation?.state === "failed"
            ? "failed"
            : "drafting",
        boundOrderId,
      };
    },
    async findOperationReceiptByExecutionRef(
      id: string,
      ref: string,
      tx: VoiceQueryExecutor,
    ) {
      transaction(tx);
      hooks.receiptRead(id, ref);
      if (hooks.hideReceipts || id !== session.voiceSessionId) return null;
      if (ref === verified.cancellation.operationRef)
        return receipts.cancellation;
      if (ref === verified.creation.operationRef) return receipts.creation;
      return null;
    },
    async listApplicationEvents(
      _: string,
      _after: number,
      tx: VoiceQueryExecutor,
    ) {
      log.push("read");
      if (hooks.failRead) throw new Error("read failed");
      return structuredClone([...events, ...transaction(tx)]);
    },
    async appendApplicationEvent(
      input: Parameters<VoiceBookingRepository["appendApplicationEvent"]>[0],
      tx: VoiceQueryExecutor,
    ) {
      log.push("append");
      const event = {
        taskRef: null,
        operationRef: null,
        handoffRef: null,
        resourceVersion: null,
        causationRef: null,
        ...input,
        applicationEventId: "event-" + (events.length + 1),
        eventSequence: events.length + 1,
        createdAt: input.occurredAt,
      };
      transaction(tx).push(structuredClone(event));
      if (hooks.failAppend) throw new Error("append failed");
      return event;
    },
  });
  return {
    db,
    repo,
    state,
    events,
    receipts,
    hooks,
    log,
    sync: () => syncRebookFollowupAfterCreation(repo, context, verified),
    read: () => readRebookFollowupOnReconnect(repo, context, verified),
  };
}

// Only committed rows survive a restart. Recreate the pool, repository,
// transaction clients, hooks and log without sharing mutable objects.
export function restartFixture(previous: ReturnType<typeof fixture>) {
  return fixture(structuredClone(previous.state));
}
