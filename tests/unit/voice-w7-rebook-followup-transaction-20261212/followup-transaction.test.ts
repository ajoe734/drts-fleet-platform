import type { VoiceOperationReceiptView } from "@drts/contracts";
import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseService } from "../../../apps/api/src/common/db";
import {
  VoiceBookingRepository,
  type VoiceApplicationEventRecord,
  type VoiceQueryExecutor,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { VerifiedRebookPreflight } from "../../../apps/api/src/modules/voice-booking/rebooking/followup-readback";
import * as responses from "../../../apps/api/src/modules/voice-booking/rebooking/followup-response";
import {
  syncRebookFollowupAfterCreation,
  readRebookFollowupOnReconnect,
} from "../../../apps/api/src/modules/voice-booking/rebooking/followup-transaction";

const readOnly = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY";
const recovery = ["BEGIN", readOnly, "read", "COMMIT", "release"];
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
    effect: "cancel_booking" as const,
  },
  creation: {
    ...step,
    intentId: "create-1",
    operationRef: "op_new_rebook_1",
    effect: "create_booking" as const,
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

// Keep both transaction managers, including ambient client checkout and
// savepoint translation. Only pool/client and repository data I/O are doubles.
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
    beforeCommit: vi.fn<() => Promise<void>>(),
    afterCommit: vi.fn<() => Promise<void>>(),
    failAppend: false,
    failRead: false,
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
  return {
    db,
    repo,
    events,
    receipts,
    hooks,
    log,
    sync: () => syncRebookFollowupAfterCreation(repo, context, verified),
    read: () => readRebookFollowupOnReconnect(repo, context, verified),
  };
}

describe("VA-B11 follow-up transaction boundary", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["commit", "rollback"])(
    "renders only after COMMIT settles (%s)",
    async (outcome) => {
      const f = fixture();
      const render = vi.spyOn(responses, "buildRebookFollowupResponse");
      const committing = signal();
      const finish = signal();
      f.hooks.beforeCommit.mockImplementationOnce(async () => {
        committing.resolve();
        await finish.promise;
        if (outcome === "rollback") throw new Error("COMMIT failed");
      });
      const writing = f.sync();
      await committing.promise;
      expect(f.log).toEqual(["BEGIN", "read", "append", "COMMIT"]);
      expect(f.events).toHaveLength(0);
      expect(render).not.toHaveBeenCalled();
      finish.resolve();
      const { progress, response } = await writing;
      expect(render).toHaveBeenCalledExactlyOnceWith(progress);
      expect(progress).toMatchObject({
        kind: "pending",
        formalCaseAccepted: false,
        caseIntakeStatus: "not_created",
      });
      if (outcome === "commit") {
        expect(f.events).toHaveLength(1);
        expect(progress.pendingEvent).toEqual(f.events[0]);
        expect(f.events[0]?.causationRef).toBe(context.executionRef);
        expect(response.message).toBe(
          "原訂單已取消。新訂單建立失敗。已登記後續追蹤。",
        );
      } else {
        expect(f.events).toHaveLength(0);
        expect(progress).toMatchObject({
          pendingEvent: null,
          eventAction: "none",
        });
        expect(response.message).toBe(
          "原訂單已取消。新訂單建立失敗。是否已登記後續追蹤仍待確認。",
        );
        expect(f.log.slice(4)).toEqual(["ROLLBACK", "release", ...recovery]);
      }
    },
  );

  it("does not truncate a long execution reference or lose tracking", async () => {
    const f = fixture();
    const { progress } = await syncRebookFollowupAfterCreation(
      f.repo,
      { ...context, executionRef: "x".repeat(160) },
      verified,
    );
    expect(progress).toMatchObject({
      kind: "pending",
      pendingEvent: { causationRef: null },
    });
    expect(f.events).toHaveLength(1);
  });

  it.each(["sync", "read"] as const)(
    "rejects %s inside an ambient transaction after creation rollback",
    async (entry) => {
      const f = fixture();
      f.receipts.creation = null;
      await expect(
        f.repo.withTransaction(async () => {
          throw new Error("creation aborted");
        }),
      ).rejects.toThrow("creation aborted");

      const render = vi.spyOn(responses, "buildRebookFollowupResponse");
      const outer = f.db.withTransaction(async () => {
        const { progress, response } = await f[entry]();
        throw new Error(
          `abort outer after ${progress.eventAction}: ${response.followup} (${f.log.join(", ")})`,
        );
      });
      await expect(outer).rejects.toThrow("independent transaction");
      expect(render).not.toHaveBeenCalled();
      expect(f.log).toEqual([
        "BEGIN",
        "ROLLBACK",
        "release",
        "BEGIN",
        "ROLLBACK",
        "release",
      ]);
      expect(f.events).toHaveLength(0);
      expect(await f.read()).toMatchObject({
        progress: { pendingEvent: null, eventAction: "none" },
        response: { followup: "是否已登記後續追蹤仍待確認。" },
      });
      const retry = await f.sync();
      expect(retry.progress.eventAction).toBe("recorded");
      expect(f.events).toHaveLength(1);
      expect((await f.read()).response).toEqual(retry.response);
    },
  );

  it("opens tracking after creation rolls back and recovers a lost reply on a new connection", async () => {
    const f = fixture();
    f.receipts.creation = null;
    await expect(
      f.repo.withTransaction(async () => {
        throw new Error("creation aborted");
      }),
    ).rejects.toThrow("creation aborted");
    const deliver = async () => {
      const result = await f.sync();
      expect(result.progress.eventAction).toBe("recorded");
      throw new Error("reply interrupted");
    };
    await expect(deliver()).rejects.toThrow("reply interrupted");
    expect(f.log).toEqual([
      "BEGIN",
      "ROLLBACK",
      "release",
      "BEGIN",
      "read",
      "append",
      "COMMIT",
      "release",
    ]);
    const restart = fixture(structuredClone(f.events));
    restart.receipts.creation = null;
    const { progress, response } = await restart.read();
    expect(progress).toMatchObject({
      kind: "pending",
      pendingEvent: f.events[0],
      eventAction: "none",
      creation: null,
    });
    expect(response.message).toBe(
      "原訂單已取消。新訂單的建立結果待確認。已登記後續追蹤。",
    );
    expect(restart.log).toEqual(recovery);
  });

  it("does not replay an append after a lost COMMIT acknowledgement", async () => {
    const f = fixture();
    f.hooks.afterCommit.mockImplementationOnce(async () => {
      f.receipts.creation = null;
      throw new Error("connection lost after COMMIT");
    });
    const { progress, response } = await f.sync();
    expect(f.events).toHaveLength(1);
    expect(progress).toMatchObject({
      kind: "pending",
      eventAction: "none",
      pendingEvent: f.events[0],
      formalCaseAccepted: false,
      creation: { state: "failed" },
    });
    expect(response.message).toBe(
      "原訂單已取消。新訂單建立失敗。已登記後續追蹤。",
    );
    expect(f.log).toEqual([
      "BEGIN",
      "read",
      "append",
      "COMMIT",
      "ROLLBACK",
      "release",
      ...recovery,
    ]);
  });

  it("discards a failed write and propagates failure if the independent read is unavailable", async () => {
    const f = fixture();
    f.hooks.failAppend = true;
    const result = await f.sync();
    expect(f.events).toHaveLength(0);
    expect(f.log).toEqual([
      "BEGIN",
      "read",
      "append",
      "ROLLBACK",
      "release",
      ...recovery,
    ]);
    expect(result.progress).toMatchObject({
      eventAction: "none",
      pendingEvent: null,
      formalCaseAccepted: false,
    });
    expect(result.response.followup).toBe("是否已登記後續追蹤仍待確認。");

    f.hooks.failAppend = false;
    f.hooks.beforeCommit.mockImplementationOnce(async () => {
      f.hooks.failRead = true;
      throw new Error("lost COMMIT");
    });
    const render = vi.spyOn(responses, "buildRebookFollowupResponse");
    await expect(f.sync()).rejects.toThrow("read failed");
    expect(render).not.toHaveBeenCalled();
    expect(f.events).toHaveLength(0);
  });

  it("keeps the same key on replay and only reports resolution after its own commit", async () => {
    const f = fixture();
    const initial = await f.sync();
    const { followupKey } = initial.progress;
    expect(followupKey).toMatch(/^rebook_followup_/);
    expect((await f.sync()).progress).toMatchObject({
      followupKey,
      eventAction: "reused",
      pendingEvent: f.events[0],
    });
    expect((await f.read()).response).toEqual(initial.response);
    expect(f.events).toHaveLength(1);

    f.receipts.creation = receipt("creation", "succeeded", 2);
    f.hooks.beforeCommit.mockRejectedValueOnce(
      new Error("resolution rolled back"),
    );
    const interim = await f.sync();
    expect(interim.progress).toMatchObject({
      followupKey,
      pendingEvent: f.events[0],
      resolvedEvent: null,
      eventAction: "none",
    });
    expect(interim.response.message).toBe(
      "原訂單已取消。新訂單已建立。已有追蹤紀錄，是否完成追蹤仍待確認。",
    );
    expect(f.events).toHaveLength(1);
    const resolved = await f.sync();
    expect(resolved.progress).toMatchObject({
      kind: "resolved",
      followupKey,
      eventAction: "recorded",
      cancellation: { state: "succeeded", resourceRef: bookingRef },
      creation: {
        state: "succeeded",
        resourceRef: "replacement",
        receiptVersion: 2,
      },
      resolvedEvent: { causationRef: f.events[0]?.eventRef },
      formalCaseAccepted: false,
    });
    expect(resolved.response.message).toBe(
      "原訂單已取消。新訂單已建立。後續追蹤已完成。",
    );
    expect((await f.sync()).progress).toMatchObject({
      followupKey,
      eventAction: "reused",
    });
    expect(f.events).toHaveLength(2);
    const restart = fixture(structuredClone(f.events));
    restart.receipts.creation = f.receipts.creation;
    expect(await restart.read()).toMatchObject({
      progress: {
        followupKey,
        resolvedEvent: f.events[1],
        eventAction: "none",
      },
      response: resolved.response,
    });
    expect(restart.log).toEqual(recovery);
  });

  it("does not treat missing cancellation evidence as success after a lost commit", async () => {
    const f = fixture();
    f.hooks.beforeCommit.mockImplementationOnce(async () => {
      f.receipts.cancellation = null;
      throw new Error("commit not confirmed");
    });
    const result = await f.sync();
    expect(result.progress).toMatchObject({
      kind: "undetermined",
      reason: "unverified_cancellation",
      followupKey: null,
    });
    expect(result.response.cancellation).toBe("原訂單的取消結果待確認。");
    expect(f.events).toHaveLength(0);
  });

  it.each(["cancellation", "creation"] as const)(
    "rejects conflicting %s receipts at the same version",
    async (operation) => {
      const f = fixture();
      await f.sync();
      f.receipts[operation] = receipt(operation, "rejected");
      for (const run of [f.read, f.sync]) {
        const { progress, response } = await run();
        expect(progress).toMatchObject({
          kind: "undetermined",
          reason: operation + "_version_conflict",
          formalCaseAccepted: false,
        });
        expect(response.cancellation).toBe(
          operation === "creation"
            ? "原訂單已取消。"
            : "原訂單的取消結果待確認。",
        );
        expect(response.creation).toBe("新訂單的建立結果待確認。");
      }
      expect(f.events).toHaveLength(1);
    },
  );

  it.each([
    ["missing preflight", context, null],
    [
      "different call",
      context,
      { ...verified, binding: { ...verified.binding, callId: "other" } },
    ],
    [
      "stale original version",
      context,
      { ...verified, binding: { ...verified.binding, originalVersion: 6 } },
    ],
    ["different scope", { ...context, resourceScopeId: "other" }, verified],
    ["different session", { ...context, voiceSessionId: "other" }, verified],
    ["stale lease", { ...context, leaseEpoch: 3 }, verified],
    ["stale session version", { ...context, sessionVersion: 11 }, verified],
    ["stale route", { ...context, routeProfileVersion: 1 }, verified],
    ["changed owner", { ...context, controlOwner: "human" }, verified],
  ] as const)(
    "does not infer cancellation with %s",
    async (_, active, pair) => {
      const f = fixture();
      for (const run of [
        syncRebookFollowupAfterCreation,
        readRebookFollowupOnReconnect,
      ]) {
        const result = await run(f.repo, active, pair);
        expect(result.progress).toMatchObject({
          kind: "undetermined",
          cancellation: null,
          followupKey: null,
          formalCaseAccepted: false,
        });
        expect(result.response.cancellation).toBe("原訂單的取消結果待確認。");
      }
      expect(f.log).not.toContain("append");
    },
  );
});
