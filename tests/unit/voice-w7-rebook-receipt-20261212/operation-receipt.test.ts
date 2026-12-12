import { describe, expect, it } from "vitest";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";

const booking = {
  voiceSessionId: "session-1",
  operationRef: "op-rebook",
  taskRef: "replacement",
  action: "create_owned_order",
  effect: "create_booking",
};
const now = "2026-12-12T01:00:00Z";
type QueryContext = Parameters<VoiceDomainToolPorts["executeToolCall"]>[1];

// Model the V0086 default when a writer omits status. Keep the actual INSERT
// bindings, repository mapping and public get_operation_status path under test.
function fixture(initialStatus?: string | null, receipt: string | null = null) {
  const row = {
    voice_session_id: booking.voiceSessionId,
    intent_id: "intent-1",
    task_ref: booking.taskRef,
    operation_ref: booking.operationRef,
    action: booking.action,
    effect: booking.effect,
    status: initialStatus,
    bound_order_id: null,
    created_at: now,
    updated_at: now,
  };
  const command = receipt && {
    command_id: "command-1",
    intent_id: row.intent_id,
    action: row.action,
    brand_id: "brand-1",
    call_id: "call-1",
    status: receipt,
    order_id: receipt === "succeeded" ? "order-2" : null,
    error_code: receipt === "rejected" ? "NOT_AVAILABLE" : null,
    created_at: now,
    updated_at: now,
  };
  let inserts = 0;
  const repository = new VoiceBookingRepository({
    isEnabled: () => true,
    async query(sql: string, values: unknown[]) {
      if (sql.includes("INSERT INTO voice.intent")) {
        inserts++;
        const columns = sql
          .match(/INSERT INTO voice\.intent\s*\(([^)]+)\)/)![1]!
          .split(",")
          .map((column) => column.trim());
        const bindings = Object.fromEntries(
          columns.map((column, i) => [column, values[i]]),
        );
        Object.assign(row, { status: "collecting" }, bindings);
        return { rows: [row] };
      }
      if (sql.includes("i.status AS intent_status")) {
        if (sql.includes("FROM voice.command_receipt AS r")) {
          expect(values).toEqual([
            "brand-1",
            "call-1",
            "intent-1",
            "create_owned_order",
          ]);
        }
        return {
          rows: [
            {
              ...row,
              ...(command || {}),
              intent_status: row.status,
              intent_updated_at: now,
              receipt_status: receipt,
            },
          ],
        };
      }
      if (sql.includes("SELECT * FROM voice.intent")) {
        expect(values).toEqual([booking.voiceSessionId, booking.operationRef]);
        return { rows: row.status === undefined ? [] : [row] };
      }
      if (sql.includes("FROM voice.session")) {
        return {
          rows: [
            {
              voice_session_id: booking.voiceSessionId,
              call_id: "call-1",
              created_at: now,
              updated_at: now,
            },
          ],
        };
      }
      if (sql.includes("FROM voice.command_receipt")) {
        return { rows: command ? [command] : [] };
      }
      throw new Error(sql);
    },
  } as never);
  const ports = new VoiceDomainToolPorts({} as never, undefined, undefined, {
    repository,
  } as never);
  return {
    repository,
    insertCount: () => inserts,
    byExecution: () =>
      repository.findOperationReceiptByExecutionRef(
        booking.voiceSessionId,
        booking.operationRef,
      ),
    byAction: () =>
      repository.findOperationReceiptByActionKey(
        receipt
          ? "brand-1:call-1:intent-1:create_owned_order"
          : booking.operationRef,
      ),
    publicStatus: () =>
      ports.executeToolCall(
        {
          name: "get_operation_status",
          args: { operation_ref: booking.operationRef },
        },
        {
          claims: {
            voiceSessionId: booking.voiceSessionId,
          } as QueryContext["claims"],
          trustedContext: {
            executionRef: "status-query",
          } as QueryContext["trustedContext"],
          authorizedOrderIds: [],
          signal: new AbortController().signal,
        },
      ),
  };
}

describe("VA-B11: only durable commands produce operation receipts", () => {
  it("keeps a receipt-less replacement in draft and reuses it on retry", async () => {
    const f = fixture();
    const draft = await f.repository.createOrGetTaskIntent(booking);
    expect(draft.status).toBe("drafting");
    expect(await f.byExecution()).toBeNull();
    expect(await f.byAction()).toBeNull();
    expect(await f.publicStatus()).toMatchObject({
      outcome: "ok",
      data: { status: "drafting", resource_ref: null },
    });
    expect(await f.repository.createOrGetTaskIntent(booking)).toEqual(draft);
    expect(f.insertCount()).toBe(1);
  });

  it("preserves the default state of non-booking tasks", async () => {
    const f = fixture();
    const other = await f.repository.createOrGetTaskIntent({
      ...booking,
      action: "schedule_callback",
      effect: "schedule_callback",
    });
    expect(other.status).toBe("collecting");
    expect(await f.byExecution()).toBeNull();
  });

  it.each(["collecting", "drafting", "qualified", null])(
    "leaves receipt-less %s intact",
    async (status) => {
      const f = fixture(status);
      expect(await f.byExecution()).toBeNull();
      expect(await f.byAction()).toBeNull();
      expect(await f.publicStatus()).toMatchObject({
        outcome: "ok",
        data: { status, resource_ref: null },
      });
      expect((await f.repository.createOrGetTaskIntent(booking)).status).toBe(
        status,
      );
      expect(f.insertCount()).toBe(0);
    },
  );

  it.each(["pending", "succeeded", "rejected"])(
    "honors a real %s receipt even on a legacy collecting intent",
    async (state) => {
      const f = fixture("collecting", state);
      const expected = {
        state,
        resourceRef: state === "succeeded" ? "order-2" : null,
        ...(state === "rejected" ? { rejectionCode: "NOT_AVAILABLE" } : {}),
      };
      expect(await f.byExecution()).toMatchObject(expected);
      expect(await f.byAction()).toMatchObject(expected);
      expect(await f.publicStatus()).toMatchObject({
        outcome: "ok",
        data: { status: state, resource_ref: expected.resourceRef },
      });
    },
  );

  it.each([
    ["accepted", "accepted"],
    ["committed", "succeeded"],
    ["failed", "failed"],
    ["abandoned", "rejected"],
  ] as const)("preserves the legacy %s projection", async (status, state) => {
    const f = fixture(status);
    expect(await f.byExecution()).toMatchObject({ state });
    expect(await f.byAction()).toMatchObject({ state });
    expect(await f.publicStatus()).toMatchObject({
      outcome: "ok",
      data: { status: state },
    });
  });
});
