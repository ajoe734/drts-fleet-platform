import { randomUUID } from "node:crypto";
import {
  durableApplicationEventSchema,
  type VoiceOperationReceiptView,
} from "@drts/contracts";
import { describe, expect, it } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import {
  VoiceBookingRepository,
  type VoiceApplicationEventRecord,
  type VoiceQueryExecutor,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import {
  buildRebookFollowupEventRefs,
  REBOOK_FOLLOWUP_PENDING_EVENT_TYPE,
  REBOOK_FOLLOWUP_PROJECTION_VERSION,
  REBOOK_FOLLOWUP_RESOLVED_EVENT_TYPE,
  readRebookFollowupProgress,
  syncRebookFollowupEvents,
  type RebookFollowupEventOptions,
} from "../../../apps/api/src/modules/voice-booking/rebooking/followup-events";
import { assessRebookFollowup } from "../../../apps/api/src/modules/voice-booking/rebooking/followup-policy";
import {
  readRebookFollowup,
  type VerifiedRebookPreflight,
} from "../../../apps/api/src/modules/voice-booking/rebooking/followup-readback";

const sid = "10000000-0000-4000-8000-000000000001";
const otherSid = "20000000-0000-4000-8000-000000000001";
const scopeId = "10000000-0000-4000-8000-000000000002";
const cancelId = "10000000-0000-4000-8000-000000000003";
const createId = "10000000-0000-4000-8000-000000000004";
const callId = "call-1";
const brandId = "brand-1";
const taskRef = "task_rebook_2d09743346100d827e99f481a331e13d";
const attemptRef = "rebook_32da5be1f903";
const cancelOp = `op_cancel_${attemptRef}`;
const createOp = `op_new_${attemptRef}`;
const bookingRef = "original";
const replacement = "replacement";
const now = "2026-12-12T03:00:00.000Z";
const t1 = "2026-12-12T03:01:00.000Z";
const t2 = "2026-12-12T03:02:00.000Z";
const t3 = "2026-12-12T03:03:00.000Z";

const step = {
  voiceSessionId: sid,
  taskRef,
  resourceRefs: [bookingRef],
  resourceVersions: { [bookingRef]: "7" },
};

const verified: VerifiedRebookPreflight = {
  binding: { attemptRef, callId, bookingRef, originalVersion: 7 },
  cancellation: {
    ...step,
    intentId: cancelId,
    operationRef: cancelOp,
    effect: "cancel_booking",
  },
  creation: {
    ...step,
    intentId: createId,
    operationRef: createOp,
    effect: "create_booking",
  },
};

type Row = Record<string, unknown>;

type StoredApplicationEventRow = {
  application_event_id: string;
  event_ref: string;
  voice_session_id: string;
  event_sequence: number;
  task_ref: string | null;
  operation_ref: string | null;
  handoff_ref: string | null;
  resource_version: string | null;
  causation_ref: string | null;
  event_type: string;
  public_projection: Record<string, unknown>;
  occurred_at: string;
  created_at: string;
};

function enforceVarchar(value: unknown, max: number, column: string) {
  if (value === null || value === undefined) return;
  if (typeof value !== "string" || value.length > max) {
    throw new Error(`value too long for column ${column}(${max})`);
  }
}

/**
 * Offline SQL transport fixture keeping VoiceBookingRepository,
 * readRebookFollowup, assessRebookFollowup, and followup-events in production.
 */
function fixture() {
  const timestamps = { created_at: now, updated_at: now };
  const session = {
    ...timestamps,
    voice_session_id: sid,
    resource_scope_id: scopeId,
    call_id: callId,
  };
  const intent = {
    ...timestamps,
    voice_session_id: sid,
    task_ref: taskRef,
    current_draft_version: 0,
  };
  const cancel = {
    ...intent,
    intent_id: cancelId,
    operation_ref: cancelOp,
    effect: "cancel_booking",
    action: "cancel_booking",
    status: "committed",
    bound_order_id: bookingRef,
    target_resource_type: "order",
    target_resource_ref: bookingRef,
  };
  const create = {
    ...intent,
    intent_id: createId,
    operation_ref: createOp,
    effect: "create_booking",
    action: "create_owned_order",
    status: "drafting",
    bound_order_id: null,
    target_resource_type: null,
    target_resource_ref: null,
  };

  const rows: Record<
    "session" | "scope" | "cancel" | "create" | "cancellation" | "creation",
    Row | null
  > = {
    session,
    scope: { scope_id: scopeId, brand_id: brandId },
    cancel,
    create,
    cancellation: {
      ...cancel,
      brand_id: brandId,
      call_id: callId,
      result_version: 1,
      receipt_status: "succeeded",
      receipt_updated_at: now,
      order_id: bookingRef,
      intent_status: cancel.status,
      intent_updated_at: now,
    },
    creation: {
      ...create,
      intent_status: create.status,
      intent_updated_at: now,
    },
  };

  let durableEvents: StoredApplicationEventRow[] = [];
  const operations: string[] = [];
  const hooks: {
    failOnAppend: Error | null;
    failOnList: Error | null;
    ignoreSessionFilterOnList: boolean;
    onInsertConflict:
      | ((eventRef: string) => StoredApplicationEventRow | null)
      | null;
  } = {
    failOnAppend: null,
    failOnList: null,
    ignoreSessionFilterOnList: false,
    onInsertConflict: null,
  };

  function makeExecutor(
    activeEventsRef: () => StoredApplicationEventRow[],
    setActiveEvents: (next: StoredApplicationEventRow[]) => void,
  ): VoiceQueryExecutor {
    const exec: VoiceQueryExecutor = {
      async query(sql: string, params: readonly unknown[] = []) {
        const trimmed = sql.trim();

        if (
          trimmed.startsWith("UPDATE voice.application_event") ||
          trimmed.startsWith("DELETE FROM voice.application_event")
        ) {
          throw new Error("voice.application_event is append-only");
        }
        if (
          trimmed.includes("INSERT INTO voice.command_receipt") ||
          trimmed.includes("UPDATE voice.command_receipt") ||
          trimmed.includes("INSERT INTO voice.intent") ||
          trimmed.includes("UPDATE voice.intent") ||
          trimmed.includes("INSERT INTO ops.phase1_owned_orders") ||
          trimmed.includes("UPDATE ops.phase1_owned_orders")
        ) {
          throw new Error(`Business command write forbidden: ${trimmed}`);
        }

        if (
          trimmed.includes(
            "FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
          )
        ) {
          operations.push("lock_session");
          return {
            rows: rows.session ? [{ voice_session_id: sid }] : [],
          } as never;
        }

        if (trimmed.startsWith("INSERT INTO voice.application_event")) {
          operations.push("insert_application_event");
          if (hooks.failOnAppend) throw hooks.failOnAppend;

          const [
            eventRef,
            voiceSessionId,
            taskRefParam,
            operationRefParam,
            handoffRefParam,
            resourceVersionParam,
            causationRefParam,
            eventTypeParam,
            projectionJson,
            occurredAtParam,
          ] = params;

          enforceVarchar(eventRef, 120, "event_ref");
          enforceVarchar(taskRefParam, 120, "task_ref");
          enforceVarchar(operationRefParam, 120, "operation_ref");
          enforceVarchar(handoffRefParam, 120, "handoff_ref");
          enforceVarchar(resourceVersionParam, 120, "resource_version");
          enforceVarchar(causationRefParam, 120, "causation_ref");
          enforceVarchar(eventTypeParam, 80, "event_type");

          const currentEvents = activeEventsRef();
          if (hooks.onInsertConflict) {
            const injected = hooks.onInsertConflict(String(eventRef));
            if (injected) {
              if (
                !currentEvents.some((e) => e.event_ref === injected.event_ref)
              ) {
                setActiveEvents([...currentEvents, injected]);
              }
              return { rows: [] } as never;
            }
          }

          if (currentEvents.some((e) => e.event_ref === eventRef)) {
            return { rows: [] } as never;
          }

          const maxSeq = currentEvents
            .filter((e) => e.voice_session_id === voiceSessionId)
            .reduce((acc, e) => Math.max(acc, e.event_sequence), 0);
          const nextRow: StoredApplicationEventRow = {
            application_event_id: randomUUID(),
            event_ref: String(eventRef),
            voice_session_id: String(voiceSessionId),
            event_sequence: maxSeq + 1,
            task_ref: taskRefParam ? String(taskRefParam) : null,
            operation_ref: operationRefParam ? String(operationRefParam) : null,
            handoff_ref: handoffRefParam ? String(handoffRefParam) : null,
            resource_version: resourceVersionParam
              ? String(resourceVersionParam)
              : null,
            causation_ref: causationRefParam ? String(causationRefParam) : null,
            event_type: String(eventTypeParam),
            public_projection: JSON.parse(String(projectionJson)) as Record<
              string,
              unknown
            >,
            occurred_at: String(occurredAtParam),
            created_at: String(occurredAtParam),
          };
          setActiveEvents([...currentEvents, nextRow]);
          return { rows: [nextRow] } as never;
        }

        if (
          trimmed.startsWith(
            "SELECT * FROM voice.application_event WHERE event_ref = $1",
          )
        ) {
          operations.push("select_application_event_by_ref");
          const found = activeEventsRef().find(
            (e) => e.event_ref === params[0],
          );
          return { rows: found ? [found] : [] } as never;
        }

        if (trimmed.startsWith("SELECT * FROM voice.application_event")) {
          operations.push("list_application_events");
          if (hooks.failOnList) throw hooks.failOnList;
          const [sessionIdParam, afterSeqParam] = params;
          const list = activeEventsRef()
            .filter(
              (e) =>
                (hooks.ignoreSessionFilterOnList ||
                  e.voice_session_id === sessionIdParam) &&
                e.event_sequence > Number(afterSeqParam ?? 0),
            )
            .sort((a, b) => a.event_sequence - b.event_sequence);
          return { rows: list } as never;
        }

        if (trimmed.includes("FROM voice.session")) {
          operations.push("select_session");
          return { rows: rows.session ? [rows.session] : [] } as never;
        }
        if (trimmed.includes("FROM voice.resource_scope")) {
          operations.push("select_scope");
          return { rows: rows.scope ? [rows.scope] : [] } as never;
        }
        if (trimmed.includes("FROM voice.intent")) {
          const op = params[1];
          const key = trimmed.includes("LEFT JOIN voice.command_receipt")
            ? op === cancelOp
              ? "cancellation"
              : "creation"
            : op === cancelOp
              ? "cancel"
              : "create";
          operations.push(`select_${key}`);
          return { rows: rows[key] ? [rows[key]] : [] } as never;
        }

        throw new Error(`Unexpected SQL in fixture: ${trimmed}`);
      },
    };
    return exec;
  }

  function createRepo() {
    const database = {
      isEnabled: () => true,
      query() {
        throw new Error("query escaped the transaction");
      },
      async connect() {
        let inTx = false;
        let snapshot: StoredApplicationEventRow[] | null = null;
        let workingEvents: StoredApplicationEventRow[] = [];
        const txExec = makeExecutor(
          () => (inTx ? workingEvents : durableEvents),
          (next) => {
            if (inTx) workingEvents = next;
            else durableEvents = next;
          },
        );
        return {
          async query(sql: string, params: readonly unknown[] = []) {
            const trimmed = sql.trim();
            if (trimmed === "BEGIN") {
              inTx = true;
              snapshot = durableEvents.map((e) => structuredClone(e));
              workingEvents = durableEvents.map((e) => structuredClone(e));
              operations.push("BEGIN");
              return { rows: [] };
            }
            if (trimmed === "COMMIT") {
              durableEvents = workingEvents;
              snapshot = null;
              inTx = false;
              operations.push("COMMIT");
              return { rows: [] };
            }
            if (trimmed === "ROLLBACK") {
              if (snapshot) durableEvents = snapshot;
              snapshot = null;
              inTx = false;
              operations.push("ROLLBACK");
              return { rows: [] };
            }
            return txExec.query(sql, params);
          },
          release() {
            operations.push("RELEASE");
          },
        };
      },
    };
    return new VoiceBookingRepository(database as unknown as DatabaseService);
  }

  let repo = createRepo();

  return {
    rows,
    operations,
    hooks,
    getEvents: () => durableEvents,
    setEvents: (next: StoredApplicationEventRow[]) => {
      durableEvents = next;
    },
    rebuildRepo: () => {
      repo = createRepo();
      return repo;
    },
    getRepo: () => repo,
    sync: (
      options?: RebookFollowupEventOptions,
      input: VerifiedRebookPreflight | null = verified,
      sessionId = sid,
    ) =>
      repo.withTransaction((tx) =>
        syncRebookFollowupEvents(repo, tx, sessionId, input, options),
      ),
    readProgress: (
      options?: RebookFollowupEventOptions,
      input: VerifiedRebookPreflight | null = verified,
      sessionId = sid,
    ) =>
      repo.withTransaction((tx) =>
        readRebookFollowupProgress(repo, tx, sessionId, input, options),
      ),
  };
}

const command = {
  brand_id: brandId,
  call_id: callId,
  result_version: 1,
  receipt_status: "pending",
  receipt_updated_at: now,
  order_id: null,
};

const bound = {
  status: "committed",
  bound_order_id: replacement,
  target_resource_ref: replacement,
};

function makeReceipt(
  overrides: Partial<VoiceOperationReceiptView>,
): VoiceOperationReceiptView {
  return {
    operationRef: createOp,
    taskRef,
    actionKey: createOp,
    effect: "create_booking",
    state: "unknown",
    receiptVersion: 1,
    resourceType: null,
    resourceRef: null,
    updatedAt: now,
    ...overrides,
  };
}

function toContractDurableEvent(record: VoiceApplicationEventRecord) {
  return durableApplicationEventSchema.parse({
    event_ref: record.eventRef,
    event_sequence: record.eventSequence,
    session_ref: record.voiceSessionId,
    task_ref: record.taskRef ?? undefined,
    operation_ref: record.operationRef ?? undefined,
    handoff_ref: record.handoffRef ?? undefined,
    resource_version: record.resourceVersion ?? undefined,
    occurred_at: record.occurredAt,
    causation_ref: record.causationRef ?? undefined,
    event_type: record.eventType,
    public_projection: record.publicProjection,
  });
}

function makePersistedEventRow(
  overrides: Partial<StoredApplicationEventRow> & {
    public_projection: Record<string, unknown>;
  },
): StoredApplicationEventRow {
  return {
    application_event_id: randomUUID(),
    event_ref: "rebook_followup_placeholder_opened",
    voice_session_id: sid,
    event_sequence: 1,
    task_ref: taskRef,
    operation_ref: createOp,
    handoff_ref: null,
    resource_version: "7",
    causation_ref: null,
    event_type: REBOOK_FOLLOWUP_PENDING_EVENT_TYPE,
    occurred_at: t1,
    created_at: t1,
    ...overrides,
  };
}

describe("VA-B11 rebooking follow-up application_event lifecycle", () => {
  it("runs the full minimal reproduction: unknown creation -> duplicate callback -> restart recovery -> delayed success -> replay", async () => {
    const f = fixture();

    // Step 1: initial readback gives cancellation succeeded, creation null;
    // simulate confirmation runner holding an assessed `unknown` creation receipt.
    const initial = await f
      .getRepo()
      .withTransaction((tx) =>
        readRebookFollowup(f.getRepo(), tx, sid, verified),
      );
    if (initial.kind !== "assessed") throw new Error(initial.reason);

    const unknownPrevious = {
      ...initial,
      creation: makeReceipt({ state: "unknown", updatedAt: t1 }),
    };

    const first = await f.sync({
      previous: unknownPrevious,
      causationRef: "corr-rebook-1",
      occurredAt: t1,
    });
    expect(first).toMatchObject({
      kind: "pending",
      followupKey: initial.followupKey,
      needsFollowup: true,
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      eventAction: "recorded",
      cancellation: { state: "succeeded", resourceRef: bookingRef },
      creation: { state: "unknown", receiptVersion: 1 },
      resolvedEvent: null,
    });
    if (first.kind !== "pending") throw new Error("expected pending");

    const expectedRefs = buildRebookFollowupEventRefs(initial.followupKey);
    expect(expectedRefs).not.toBeNull();
    expect(expectedRefs!.pendingEventRef.length).toBeLessThanOrEqual(120);
    expect(expectedRefs!.resolvedEventRef.length).toBeLessThanOrEqual(120);
    expect(first.pendingEvent.eventRef).toBe(expectedRefs!.pendingEventRef);
    expect(first.pendingEvent.eventType).toBe(
      REBOOK_FOLLOWUP_PENDING_EVENT_TYPE,
    );
    expect(first.pendingEvent.causationRef).toBe("corr-rebook-1");
    expect(toContractDurableEvent(first.pendingEvent)).toBeTruthy();
    expect(f.getEvents()).toHaveLength(1);

    // Step 2: duplicate callback before restart reuses the pending event with zero writes.
    f.operations.length = 0;
    const duplicate = await f.sync({ occurredAt: t2 });
    expect(duplicate).toMatchObject({
      kind: "pending",
      followupKey: initial.followupKey,
      needsFollowup: true,
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      eventAction: "reused",
      creation: { state: "unknown", receiptVersion: 1 },
      pendingEvent: first.pendingEvent,
      resolvedEvent: null,
    });
    expect(f.operations).not.toContain("insert_application_event");
    expect(f.getEvents()).toHaveLength(1);

    // Step 3: rebuild a brand-new repository instance (process restart, zero in-memory state)
    // and temporarily omit rows.cancellation to prove recovery relies on durable state.
    f.rebuildRepo();
    const savedCancellationRow = f.rows.cancellation;
    f.rows.cancellation = null;
    f.operations.length = 0;

    const recovered = await f.readProgress();
    expect(recovered).toMatchObject({
      kind: "pending",
      followupKey: initial.followupKey,
      needsFollowup: true,
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      eventAction: "none",
      cancellation: { state: "succeeded", resourceRef: bookingRef },
      creation: { state: "unknown", receiptVersion: 1 },
      pendingEvent: first.pendingEvent,
      resolvedEvent: null,
    });
    expect(f.operations).not.toContain("insert_application_event");

    // Step 4: delayed creation succeeds in DB (first command at version 1 or bumped v2).
    f.rows.cancellation = savedCancellationRow;
    Object.assign(f.rows.create!, bound);
    Object.assign(f.rows.creation!, bound, command, {
      intent_status: "committed",
      receipt_status: "succeeded",
      order_id: replacement,
      result_version: 2,
      receipt_updated_at: t2,
    });

    const resolved = await f.sync({ occurredAt: t2 });
    expect(resolved).toMatchObject({
      kind: "resolved",
      followupKey: initial.followupKey,
      needsFollowup: false,
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      eventAction: "recorded",
      attempt: { replacementOrderId: replacement },
      cancellation: { state: "succeeded", resourceRef: bookingRef },
      creation: {
        state: "succeeded",
        receiptVersion: 2,
        resourceRef: replacement,
      },
      pendingEvent: first.pendingEvent,
    });
    if (resolved.kind !== "resolved") throw new Error("expected resolved");
    expect(resolved.resolvedEvent.eventRef).toBe(
      expectedRefs!.resolvedEventRef,
    );
    expect(resolved.resolvedEvent.eventType).toBe(
      REBOOK_FOLLOWUP_RESOLVED_EVENT_TYPE,
    );
    expect(resolved.resolvedEvent.causationRef).toBe(
      first.pendingEvent.eventRef,
    );
    expect(resolved.resolvedEvent.eventSequence).toBe(
      first.pendingEvent.eventSequence + 1,
    );
    expect(resolved.resolvedEvent.publicProjection).toMatchObject({
      schemaVersion: REBOOK_FOLLOWUP_PROJECTION_VERSION,
      followupKey: initial.followupKey,
      followupStatus: "resolved",
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      replacementOrderId: replacement,
      resolvedFromEventRef: first.pendingEvent.eventRef,
    });
    expect(toContractDurableEvent(resolved.resolvedEvent)).toBeTruthy();
    expect(f.getEvents()).toHaveLength(2);
    // Original pending event remains intact (append-only).
    expect(f.getEvents()[0]!.event_ref).toBe(first.pendingEvent.eventRef);

    // Step 5: restart again and replay stale creation receipt -> resolved event reused, 0 writes.
    f.rebuildRepo();
    Object.assign(f.rows.creation!, command);
    f.operations.length = 0;

    const replayed = await f.sync({ occurredAt: t3 });
    expect(replayed).toMatchObject({
      kind: "resolved",
      followupKey: initial.followupKey,
      needsFollowup: false,
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      eventAction: "reused",
      creation: {
        state: "succeeded",
        receiptVersion: 2,
        resourceRef: replacement,
      },
      pendingEvent: first.pendingEvent,
      resolvedEvent: resolved.resolvedEvent,
    });
    expect(f.operations).not.toContain("insert_application_event");
    expect(f.getEvents()).toHaveLength(2);
  });

  it("derives valid V0147 event refs only for valid followup keys", () => {
    const validKey = `rebook_followup_${"a".repeat(64)}`;
    expect(buildRebookFollowupEventRefs(validKey)).toEqual({
      pendingEventRef: `${validKey}_opened`,
      resolvedEventRef: `${validKey}_resolved`,
    });
    expect(buildRebookFollowupEventRefs("bad-key")).toBeNull();
    expect(
      buildRebookFollowupEventRefs(`rebook_followup_${"z".repeat(64)}`),
    ).toBeNull();
  });

  it("saves one pending event for all non-succeeded creation states using single readback and single event list", async () => {
    for (const status of [
      null,
      "failed",
      "pending",
      "accepted",
      "rejected",
    ] as const) {
      const f = fixture();
      if (status === null) {
        f.rows.create!.status = "drafting";
        f.rows.creation!.intent_status = "drafting";
      } else if (status === "failed") {
        f.rows.create!.status = "failed";
        f.rows.creation!.intent_status = "failed";
      } else {
        Object.assign(f.rows.creation!, command, { receipt_status: status });
      }
      f.operations.length = 0;

      const res = await f.sync({ occurredAt: t1 });
      expect(res).toMatchObject({
        kind: "pending",
        needsFollowup: true,
        formalCaseAccepted: false,
        caseIntakeStatus: "not_created",
        eventAction: "recorded",
      });
      expect(f.getEvents()).toHaveLength(1);
      // Verify single listApplicationEvents and single readRebookFollowup (no double reads/writes).
      expect(
        f.operations.filter((op) => op === "list_application_events"),
      ).toHaveLength(1);
      expect(f.operations.filter((op) => op === "select_session")).toHaveLength(
        1,
      );
      expect(
        f.operations.filter((op) => op === "insert_application_event"),
      ).toHaveLength(1);
    }
  });

  it("returns not_needed with zero writes when cancellation and creation already succeeded without prior follow-up", async () => {
    const f = fixture();
    Object.assign(f.rows.create!, bound);
    Object.assign(f.rows.creation!, bound, command, {
      intent_status: "committed",
      receipt_status: "succeeded",
      order_id: replacement,
    });
    f.operations.length = 0;

    const res = await f.sync({ occurredAt: t1 });
    expect(res).toMatchObject({
      kind: "not_needed",
      needsFollowup: false,
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      pendingEvent: null,
      resolvedEvent: null,
      eventAction: "none",
    });
    expect(f.getEvents()).toHaveLength(0);
    expect(f.operations).not.toContain("insert_application_event");

    const progress = await f.readProgress();
    expect(progress).toMatchObject({
      kind: "not_needed",
      needsFollowup: false,
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      eventAction: "none",
    });
  });

  it("rejects unverified preflight, failed cancellation, and oversized V0147 inputs without writing", async () => {
    const f = fixture();
    expect(await f.sync(undefined, null)).toMatchObject({
      kind: "undetermined",
      reason: "unverified_attempt",
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      eventAction: "none",
    });
    expect(f.operations).not.toContain("list_application_events");

    // Oversized taskRef (> 120) or causationRef (> 120) or invalid occurredAt -> 0 DB writes
    const longTask = `task_rebook_${"a".repeat(120)}`;
    expect(
      await f.sync(undefined, {
        ...verified,
        cancellation: { ...verified.cancellation, taskRef: longTask },
        creation: { ...verified.creation, taskRef: longTask },
      }),
    ).toMatchObject({ kind: "undetermined", reason: "unverified_attempt" });

    expect(await f.sync({ causationRef: "c".repeat(121) })).toMatchObject({
      kind: "undetermined",
      reason: "invalid_event_options",
    });

    expect(
      await f.sync({ occurredAt: "2026-12-12T03:00:00+08:00" }),
    ).toMatchObject({ kind: "undetermined", reason: "invalid_event_options" });

    // Non-succeeded cancellation -> never records pending event
    f.rows.cancellation!.receipt_status = "pending";
    expect(await f.sync({ occurredAt: t1 })).toMatchObject({
      kind: "undetermined",
      reason: "cancellation_not_succeeded",
    });
    expect(f.getEvents()).toHaveLength(0);
  });

  it("reuses a valid same-attempt event returned on ON CONFLICT race", async () => {
    const f = fixture();
    f.rows.create!.status = "failed";
    f.rows.creation!.intent_status = "failed";

    const read = await f
      .getRepo()
      .withTransaction((tx) =>
        readRebookFollowup(f.getRepo(), tx, sid, verified),
      );
    if (read.kind !== "assessed") throw new Error(read.reason);
    const refs = buildRebookFollowupEventRefs(read.followupKey)!;

    // Concurrent worker commits the same attempt's pending event between our
    // listApplicationEvents and INSERT ... ON CONFLICT (event_ref) DO NOTHING.
    f.hooks.onInsertConflict = (eventRef) => {
      if (eventRef !== refs.pendingEventRef) return null;
      return makePersistedEventRow({
        event_ref: refs.pendingEventRef,
        causation_ref: "concurrent-corr",
        occurred_at: t1,
        public_projection: {
          schemaVersion: 1,
          followupKey: read.followupKey,
          followupStatus: "pending",
          formalCaseAccepted: false,
          caseIntakeStatus: "not_created",
          brandId,
          attemptRef,
          bookingRef,
          replacementOrderId: null,
          cancelOperationRef: cancelOp,
          createOperationRef: createOp,
          cancellation: read.cancellation,
          creation: null,
        },
      });
    };

    const res = await f.sync({ causationRef: "my-corr", occurredAt: t2 });
    expect(res).toMatchObject({
      kind: "pending",
      followupKey: read.followupKey,
      needsFollowup: true,
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      eventAction: "reused",
      pendingEvent: {
        eventRef: refs.pendingEventRef,
        causationRef: "concurrent-corr",
      },
    });
  });

  it("rejects foreign, misplaced, or tampered events returned on ON CONFLICT race", async () => {
    const f = fixture();
    f.rows.create!.status = "failed";
    f.rows.creation!.intent_status = "failed";

    const read = await f
      .getRepo()
      .withTransaction((tx) =>
        readRebookFollowup(f.getRepo(), tx, sid, verified),
      );
    if (read.kind !== "assessed") throw new Error(read.reason);
    const refs = buildRebookFollowupEventRefs(read.followupKey)!;

    const badConflictRows: StoredApplicationEventRow[] = [
      // Wrong session
      makePersistedEventRow({
        event_ref: refs.pendingEventRef,
        voice_session_id: otherSid,
        public_projection: {
          schemaVersion: 1,
          followupKey: read.followupKey,
          followupStatus: "pending",
          formalCaseAccepted: false,
          caseIntakeStatus: "not_created",
          brandId,
          attemptRef,
          bookingRef,
          replacementOrderId: null,
          cancelOperationRef: cancelOp,
          createOperationRef: createOp,
          cancellation: read.cancellation,
          creation: null,
        },
      }),
      // Wrong taskRef
      makePersistedEventRow({
        event_ref: refs.pendingEventRef,
        task_ref: "task_rebook_other",
        public_projection: {
          schemaVersion: 1,
          followupKey: read.followupKey,
          followupStatus: "pending",
          formalCaseAccepted: false,
          caseIntakeStatus: "not_created",
          brandId,
          attemptRef,
          bookingRef,
          replacementOrderId: null,
          cancelOperationRef: cancelOp,
          createOperationRef: createOp,
          cancellation: read.cancellation,
          creation: null,
        },
      }),
      // Falsified formalCaseAccepted: true
      makePersistedEventRow({
        event_ref: refs.pendingEventRef,
        public_projection: {
          schemaVersion: 1,
          followupKey: read.followupKey,
          followupStatus: "pending",
          formalCaseAccepted: true,
          caseIntakeStatus: "not_created",
          brandId,
          attemptRef,
          bookingRef,
          replacementOrderId: null,
          cancelOperationRef: cancelOp,
          createOperationRef: createOp,
          cancellation: read.cancellation,
          creation: null,
        },
      }),
      // Conflicting receipt version
      makePersistedEventRow({
        event_ref: refs.pendingEventRef,
        public_projection: {
          schemaVersion: 1,
          followupKey: read.followupKey,
          followupStatus: "pending",
          formalCaseAccepted: false,
          caseIntakeStatus: "not_created",
          brandId,
          attemptRef,
          bookingRef,
          replacementOrderId: null,
          cancelOperationRef: cancelOp,
          createOperationRef: createOp,
          cancellation: read.cancellation,
          creation: makeReceipt({
            state: "succeeded",
            resourceType: "order",
            resourceRef: replacement,
          }),
        },
      }),
    ];

    for (const badRow of badConflictRows) {
      f.setEvents([]);
      f.hooks.onInsertConflict = () => badRow;
      const res = await f.sync({ occurredAt: t1 });
      expect(res).toMatchObject({
        kind: "undetermined",
        reason: "conflicting_followup_event",
        formalCaseAccepted: false,
        caseIntakeStatus: "not_created",
        pendingEvent: null,
        resolvedEvent: null,
      });
    }
  });

  it("propagates write failure, rolls back the transaction, and retains follow-up when create-order tx rolls back", async () => {
    const f = fixture();
    f.rows.create!.status = "failed";
    f.rows.creation!.intent_status = "failed";

    const dbError = new Error("application_event insert failed");
    f.hooks.failOnAppend = dbError;

    await expect(f.sync({ occurredAt: t1 })).rejects.toBe(dbError);
    expect(f.operations).toContain("ROLLBACK");
    expect(f.getEvents()).toHaveLength(0);

    // Simulate create-order transaction rolling back, followed by an independent
    // follow-up transaction that durably records the pending event.
    f.hooks.failOnAppend = null;
    const createOrderTxError = new Error("create order timed out");
    await expect(
      f.getRepo().withTransaction(async () => {
        throw createOrderTxError;
      }),
    ).rejects.toBe(createOrderTxError);

    const saved = await f.sync({ occurredAt: t2 });
    expect(saved).toMatchObject({
      kind: "pending",
      needsFollowup: true,
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      eventAction: "recorded",
    });
    expect(f.getEvents()).toHaveLength(1);
  });

  it("ignores unrelated session events and rejects cross-session, misplaced, orphan, duplicate, and contradictory persisted events", async () => {
    const f = fixture();
    f.rows.create!.status = "failed";
    f.rows.creation!.intent_status = "failed";

    const read = await f
      .getRepo()
      .withTransaction((tx) =>
        readRebookFollowup(f.getRepo(), tx, sid, verified),
      );
    if (read.kind !== "assessed") throw new Error(read.reason);
    const refs = buildRebookFollowupEventRefs(read.followupKey)!;

    // Unrelated events in the same session and another rebook attempt do not interfere.
    f.setEvents([
      makePersistedEventRow({
        event_ref: "evt_unrelated_1",
        event_sequence: 1,
        task_ref: "task_rebook_other",
        operation_ref: "op_new_rebook_456",
        event_type: "create_booking_failed",
        public_projection: { status: "failed" },
      }),
      makePersistedEventRow({
        event_ref: "evt_unrelated_2",
        event_sequence: 2,
        task_ref: "task_rebook_other",
        operation_ref: "op_new_rebook_456",
        event_type: REBOOK_FOLLOWUP_PENDING_EVENT_TYPE,
        public_projection: { attemptRef: "rebook_456" },
      }),
    ]);

    const ok = await f.sync({ occurredAt: t1 });
    expect(ok).toMatchObject({
      kind: "pending",
      eventAction: "recorded",
      pendingEvent: { eventSequence: 3 },
    });

    // Cross-session query returns 0 events for otherSid; even if a buggy executor returns
    // another session's event, parsePersistedFollowupEvent rejects it.
    const validPendingRow = f.getEvents()[2]!;
    f.setEvents([{ ...validPendingRow, voice_session_id: otherSid }]);
    f.hooks.ignoreSessionFilterOnList = true;
    expect(await f.sync({ occurredAt: t2 })).toMatchObject({
      kind: "undetermined",
      reason: "invalid_followup_event",
    });
    f.hooks.ignoreSessionFilterOnList = false;

    // Misplaced taskRef or extra projection keys or falsified formalCaseAccepted
    f.setEvents([
      {
        ...validPendingRow,
        task_ref: "task_rebook_other",
        public_projection: { ...validPendingRow.public_projection, attemptRef },
      },
    ]);
    expect(await f.sync({ occurredAt: t2 })).toMatchObject({
      kind: "undetermined",
      reason: "invalid_followup_event",
    });
    f.setEvents([
      {
        ...validPendingRow,
        public_projection: {
          ...validPendingRow.public_projection,
          unexpectedExtraField: true,
        },
      },
    ]);
    expect(await f.sync({ occurredAt: t2 })).toMatchObject({
      kind: "undetermined",
      reason: "invalid_followup_event",
    });
    f.setEvents([
      {
        ...validPendingRow,
        public_projection: {
          ...validPendingRow.public_projection,
          formalCaseAccepted: true,
        },
      },
    ]);
    expect(await f.sync({ occurredAt: t2 })).toMatchObject({
      kind: "undetermined",
      reason: "invalid_followup_event",
    });

    // Collision where an unrelated event type holds our pendingEventRef
    f.setEvents([
      makePersistedEventRow({
        event_ref: refs.pendingEventRef,
        event_type: "handoff_requested",
        task_ref: "task_other",
        operation_ref: "op_other",
        public_projection: { reason: "collision" },
      }),
    ]);
    expect(await f.sync({ occurredAt: t2 })).toMatchObject({
      kind: "undetermined",
      reason: "conflicting_followup_event",
    });

    // Orphan resolved event without pending
    const succeededCreation = makeReceipt({
      actionKey: `${brandId}:${callId}:${createId}:create_owned_order`,
      state: "succeeded",
      receiptVersion: 2,
      resourceType: "order",
      resourceRef: replacement,
    });
    const orphanResolved = makePersistedEventRow({
      event_ref: refs.resolvedEventRef,
      event_sequence: 2,
      causation_ref: refs.pendingEventRef,
      event_type: REBOOK_FOLLOWUP_RESOLVED_EVENT_TYPE,
      public_projection: {
        schemaVersion: 1,
        followupKey: read.followupKey,
        followupStatus: "resolved",
        formalCaseAccepted: false,
        caseIntakeStatus: "not_created",
        brandId,
        attemptRef,
        bookingRef,
        replacementOrderId: replacement,
        cancelOperationRef: cancelOp,
        createOperationRef: createOp,
        resolvedFromEventRef: refs.pendingEventRef,
        cancellation: read.cancellation,
        creation: succeededCreation,
      },
    });
    f.setEvents([orphanResolved]);
    expect(await f.sync({ occurredAt: t2 })).toMatchObject({
      kind: "undetermined",
      reason: "orphan_resolved_followup_event",
    });

    // Duplicate pending events
    f.setEvents([
      validPendingRow,
      {
        ...validPendingRow,
        application_event_id: randomUUID(),
        event_sequence: 4,
      },
    ]);
    expect(await f.sync({ occurredAt: t2 })).toMatchObject({
      kind: "undetermined",
      reason: "duplicate_followup_event",
    });

    // Resolved event contradicted by higher-version non-succeeded live creation receipt
    f.setEvents([
      { ...validPendingRow, event_sequence: 1 },
      { ...orphanResolved, event_sequence: 2 },
    ]);
    Object.assign(f.rows.create!, bound);
    Object.assign(f.rows.creation!, bound, command, {
      intent_status: "committed",
      result_version: 3,
      receipt_status: "rejected",
    });
    expect(await f.sync({ occurredAt: t2 })).toMatchObject({
      kind: "undetermined",
      reason: "resolved_followup_contradiction",
    });
    // Also reject if create intent lost its bound replacement order while resolved event exists
    f.rows.create!.status = "failed";
    f.rows.create!.bound_order_id = null;
    f.rows.create!.target_resource_ref = null;
    expect(await f.sync({ occurredAt: t2 })).toMatchObject({
      kind: "undetermined",
      reason: "unverified_attempt",
    });

    // Same-version conflict between persisted pending event and live DB receipt
    f.setEvents([
      makePersistedEventRow({
        ...validPendingRow,
        event_sequence: 1,
        public_projection: {
          ...validPendingRow.public_projection,
          creation: makeReceipt({
            actionKey: `${brandId}:${callId}:${createId}:create_owned_order`,
            state: "pending",
            receiptVersion: 1,
          }),
        },
      }),
    ]);
    Object.assign(f.rows.creation!, command, {
      status: "failed",
      intent_status: "failed",
      bound_order_id: null,
      target_resource_ref: null,
      result_version: 1,
      receipt_status: "rejected",
    });
    expect(await f.sync({ occurredAt: t2 })).toMatchObject({
      kind: "undetermined",
      reason: "creation_version_conflict",
    });

    // Cross-session query on otherSid finds nothing (unverified_attempt for verified preflight bound to sid)
    expect(await f.readProgress(undefined, verified, otherSid)).toMatchObject({
      kind: "undetermined",
      reason: "unverified_attempt",
    });

    // Verify assessRebookFollowup consistency when resolved event has out-of-order sequence
    const outOfOrder = await (async () => {
      f.setEvents([
        { ...validPendingRow, event_sequence: 5 },
        { ...orphanResolved, event_sequence: 2 },
      ]);
      return f.sync({ occurredAt: t2 });
    })();
    expect(outOfOrder).toMatchObject({
      kind: "undetermined",
      reason: "conflicting_followup_event",
    });
    expect(
      assessRebookFollowup(
        {
          voiceSessionId: sid,
          brandId,
          callId,
          taskRef,
          attemptRef,
          bookingRef,
          cancelIntentId: cancelId,
          createIntentId: createId,
          replacementOrderId: null,
        },
        { cancellation: read.cancellation, creation: read.creation },
      ).kind,
    ).toBe("assessed");
  });

  it("handles listApplicationEvents errors, caller previous conflicts, and resolved ON CONFLICT races", async () => {
    const f = fixture();
    const listErr = new Error("list events failed");
    f.hooks.failOnList = listErr;
    await expect(f.sync({ occurredAt: t1 })).rejects.toBe(listErr);
    expect(f.operations).toContain("ROLLBACK");
    f.hooks.failOnList = null;

    // Persist pending event first
    f.rows.create!.status = "failed";
    f.rows.creation!.intent_status = "failed";
    const pending = await f.sync({ occurredAt: t1 });
    if (pending.kind !== "pending") throw new Error("expected pending");

    // Conflicting caller previous against persisted pending event
    expect(
      await f.sync({
        occurredAt: t2,
        previous: {
          kind: "assessed",
          attempt: { ...pending.attempt, brandId: "other-brand" },
          cancellation: pending.cancellation,
          creation: null,
          needsFollowup: true,
          followupKey: pending.followupKey,
        },
      }),
    ).toMatchObject({ kind: "undetermined", reason: "unverified_attempt" });

    // Transition creation to succeeded and simulate ON CONFLICT on resolved event
    Object.assign(f.rows.create!, bound);
    Object.assign(f.rows.creation!, bound, command, {
      intent_status: "committed",
      receipt_status: "succeeded",
      order_id: replacement,
      result_version: 2,
      receipt_updated_at: t2,
    });
    const refs = buildRebookFollowupEventRefs(pending.followupKey)!;
    const validResolvedRow = makePersistedEventRow({
      event_ref: refs.resolvedEventRef,
      event_sequence: pending.pendingEvent.eventSequence + 1,
      causation_ref: pending.pendingEvent.eventRef,
      event_type: REBOOK_FOLLOWUP_RESOLVED_EVENT_TYPE,
      occurred_at: t2,
      public_projection: {
        schemaVersion: 1,
        followupKey: pending.followupKey,
        followupStatus: "resolved",
        formalCaseAccepted: false,
        caseIntakeStatus: "not_created",
        brandId,
        attemptRef,
        bookingRef,
        replacementOrderId: replacement,
        cancelOperationRef: cancelOp,
        createOperationRef: createOp,
        resolvedFromEventRef: pending.pendingEvent.eventRef,
        cancellation: pending.cancellation,
        creation: makeReceipt({
          actionKey: `${brandId}:${callId}:${createId}:create_owned_order`,
          state: "succeeded",
          receiptVersion: 2,
          resourceType: "order",
          resourceRef: replacement,
          updatedAt: t2,
        }),
      },
    });

    // Reject ON CONFLICT resolved row with wrong sequence or wrong causationRef
    f.hooks.onInsertConflict = () => ({
      ...validResolvedRow,
      event_sequence: pending.pendingEvent.eventSequence,
    });
    expect(await f.sync({ occurredAt: t3 })).toMatchObject({
      kind: "undetermined",
      reason: "conflicting_followup_event",
    });

    // Reset events to just pending and test valid ON CONFLICT resolved reuse
    f.setEvents([f.getEvents()[0]!]);
    f.hooks.onInsertConflict = () => validResolvedRow;
    expect(await f.sync({ occurredAt: t3 })).toMatchObject({
      kind: "resolved",
      followupKey: pending.followupKey,
      needsFollowup: false,
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      eventAction: "reused",
      resolvedEvent: { eventRef: refs.resolvedEventRef },
    });
  });
});
