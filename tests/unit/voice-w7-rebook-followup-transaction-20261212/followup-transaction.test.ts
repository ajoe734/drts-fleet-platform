import type { VoiceOperationReceiptView } from "@drts/contracts";
import { describe, expect, it } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import {
  VoiceBookingRepository,
  type VoiceApplicationEventRecord,
  type VoiceQueryExecutor,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { syncRebookFollowupEvents } from "../../../apps/api/src/modules/voice-booking/rebooking/followup-events";
import type { VerifiedRebookPreflight } from "../../../apps/api/src/modules/voice-booking/rebooking/followup-readback";
import { buildRebookFollowupResponse } from "../../../apps/api/src/modules/voice-booking/rebooking/followup-response";

const context = {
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
const bookingRef = "original";
const step = {
  voiceSessionId,
  taskRef: "task_rebook_1",
  resourceRefs: [bookingRef],
  resourceVersions: { [bookingRef]: "7" },
};
const verified = {
  binding: { callId, attemptRef: "rebook_1", bookingRef, originalVersion: 7 },
  cancellation: {
    ...step,
    intentId: "cancel-1",
    operationRef: "op_cancel_rebook_1",
    effect: "cancel_booking",
  },
  creation: {
    ...step,
    intentId: "create-1",
    operationRef: "op_new_rebook_1",
    effect: "create_booking",
  },
} satisfies VerifiedRebookPreflight;

function receipt(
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

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Keep the production withTransaction, receipt policy, event validation and
// response builder. Only the client and repository data I/O are offline doubles.
function fixture(events: VoiceApplicationEventRecord[] = []) {
  const receipts: Record<
    "cancellation" | "creation",
    VoiceOperationReceiptView | null
  > = {
    cancellation: receipt("cancellation", "succeeded"),
    creation: receipt("creation", "failed"),
  };
  const log: string[] = [];
  const hooks = {
    beforeCommit: async () => {},
    afterCommit: async () => {},
    failAppend: false,
    failRead: false,
  };
  const staged = new Map<VoiceQueryExecutor, VoiceApplicationEventRecord[]>();
  function transaction(tx: VoiceQueryExecutor) {
    const rows = staged.get(tx);
    if (!rows) throw new Error("expected the current transaction");
    return rows;
  }
  const repo = new VoiceBookingRepository({
    isEnabled: () => true,
    async connect() {
      const client = {
        async query(sql: string) {
          log.push(sql);
          if (sql === "BEGIN") staged.set(client, []);
          else if (sql === "COMMIT") {
            await hooks.beforeCommit();
            events.push(...transaction(client));
            staged.delete(client);
            await hooks.afterCommit();
          } else if (sql === "ROLLBACK") staged.delete(client);
          else throw new Error("unexpected SQL: " + sql);
          return { rows: [], rowCount: 0, command: sql, oid: 0, fields: [] };
        },
        release() {
          log.push("release");
        },
      };
      return client;
    },
  } as unknown as DatabaseService);
  Object.assign(repo, {
    async findSessionById(id: string, tx: VoiceQueryExecutor) {
      transaction(tx);
      return id === voiceSessionId ? { ...context, callId } : null;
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
        status: boundOrderId ? "committed" : "drafting",
        boundOrderId,
      };
    },
    async findOperationReceiptByExecutionRef(
      _: string,
      ref: string,
      tx: VoiceQueryExecutor,
    ) {
      transaction(tx);
      return ref === verified.cancellation.operationRef
        ? receipts.cancellation
        : receipts.creation;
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
  return { repo, events, receipts, hooks, log };
}

describe("VA-B11 follow-up transaction boundary", () => {
  it("exposes the pre-COMMIT window when rendering the raw event result", async () => {
    const f = fixture();
    const committing = signal();
    const finish = signal();
    f.hooks.beforeCommit = async () => {
      committing.resolve();
      await finish.promise;
      throw new Error("COMMIT failed");
    };
    let premature: string | undefined;
    const writing = f.repo.withTransaction(async (tx) => {
      const result = await syncRebookFollowupEvents(
        f.repo,
        tx,
        voiceSessionId,
        verified,
      );
      premature = buildRebookFollowupResponse(result).followup;
    });
    await committing.promise;
    expect(f.events).toHaveLength(0);
    expect(premature).toBe("已登記後續追蹤。");
    finish.resolve();
    await expect(writing).rejects.toThrow("COMMIT failed");
    expect(f.events).toHaveLength(0);
  });
});
