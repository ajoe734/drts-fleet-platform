import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import {
  assertRebookConfirmationSequence,
  captureRebookConfirmation,
  readRebookConfirmations,
  type RebookConfirmationObservation,
  type RebookConfirmationRows,
} from "../../integration/voice-customer-service/w7-rebook/confirmation-readback";
import { assertRebookOperationProjections } from "../../integration/voice-customer-service/w7-rebook/operation-projection";
import type { RebookRows } from "../../integration/voice-customer-service/w7-rebook/operation-readback";

const keys = {
  session: { sid: randomUUID(), callId: "call", brandId: "brand" },
  leaseEpoch: 3,
  taskRef: "task_rebook_1",
  attemptRef: "rebook_1",
  originalOrderId: "old",
  originalVersion: 1,
  original: { intentId: randomUUID(), operationRef: "op-original" },
  cancellation: { intentId: randomUUID(), operationRef: "op_cancel_rebook_1" },
  replacement: { intentId: randomUUID(), operationRef: "op_new_rebook_1" },
};
const session = {
  voice_session_id: keys.session.sid,
  call_id: keys.session.callId,
};
const at = "2026-12-12T01:00:00.000Z";
const later = "2026-12-12T01:01:00.000Z";
const expiresAt = "2026-12-12T01:03:00.000Z";
const roles = ["cancellation", "replacement"] as const;
type Role = (typeof roles)[number];

function presentation(role: Role) {
  const cancel = role === "cancellation";
  const effect = cancel ? "cancel_booking" : "create_booking";
  const confirmationId = randomUUID();
  return {
    proposal: {
      ...keys[role],
      voiceSessionId: keys.session.sid,
      taskRef: keys.taskRef,
      proposalId: randomUUID(),
      proposalRef: cancel ? "prop_cancel_rebook_1" : "prop_new_rebook_1",
      effect,
      confirmationPurpose: effect,
      proposalVersion: 1,
      payloadHash: `hash-${role}`,
      readbackVersion: "rebook-v3",
      authoritativeReadback: cancel ? "請確認只取消原單。" : "請確認建立新單。",
      status: "awaiting_confirmation",
      expiresAt,
    },
    confirmationId,
    readbackPlaybackId: randomUUID(),
    utterance: {
      confirmationId,
      callerLegId: keys.session.sid,
      requestId: randomUUID(),
      providerCallId: `call-${role}`,
      providerResponseId: `response-${role}`,
      providerItemId: `item-${role}`,
      sourceUtteranceRef: `utt_${keys.session.sid}_${cancel ? 9 : 10}`,
      echoFiltered: true,
      startedAfterPlaybackSeq: cancel ? 42 : 83,
      playbackGeneration: 2,
    },
  };
}

const presented = {
  cancellation: presentation("cancellation"),
  replacement: presentation("replacement"),
};
function capture(role: Role, slot = presented[role]) {
  return captureRebookConfirmation(keys, role, slot, slot.utterance);
}
const pair = {
  cancellation: capture("cancellation"),
  replacement: capture("replacement"),
};

// Simulated pg projections, independent of the helper's captured expectations.
// Only #3887's consumed rebook rows persist the actual confirmationUtterance.
function snapshot(pending: boolean): RebookConfirmationRows {
  const rows: RebookConfirmationRows = {
    sessions: [
      {
        ...session,
        lease_epoch: 3,
        confirmation_state: pending ? "awaiting_answer" : "consumed",
        active_confirmation_id: pending
          ? presented.replacement.confirmationId
          : null,
      },
    ],
    proposals: [],
    confirmations: [],
  };
  for (const role of roles) {
    const {
      proposal: p,
      confirmationId,
      readbackPlaybackId,
      utterance,
    } = presented[role];
    const consumed = role === "cancellation" || !pending;
    const binding = {
      voice_session_id: keys.session.sid,
      intent_id: keys[role].intentId,
      proposal_id: p.proposalId,
      proposal_ref: p.proposalRef,
      proposal_version: 1,
      effect: p.effect,
      confirmation_purpose: p.effect,
      readback_version: "rebook-v3",
      readback_hash: createHash("sha256")
        .update(p.authoritativeReadback)
        .digest("hex"),
      expires_ms: Date.parse(expiresAt),
    };
    rows.proposals.push({
      ...binding,
      task_ref: keys.taskRef,
      operation_ref: keys[role].operationRef,
      payload_hash: p.payloadHash,
      status: consumed ? "consumed" : "awaiting_confirmation",
    });
    rows.confirmations.push({
      ...binding,
      action: p.effect,
      confirmation_id: confirmationId,
      confirmation_method: "speech_llm",
      snapshot_hash: p.payloadHash,
      lease_epoch: 3,
      readback_playback_id: readbackPlaybackId,
      armed_after_playback_seq: role === "cancellation" ? "42" : "83",
      playback_generation: 2,
      state: consumed ? "consumed" : "awaiting_answer",
      decision: consumed ? "confirm" : null,
      confirmed_at: role === "cancellation" ? at : pending ? null : later,
      source_utterance_refs: consumed ? [utterance.sourceUtteranceRef] : [],
      answer: consumed ? { ...utterance } : null,
    });
  }
  return rows;
}

const outcomes = {
  drafting: { state: "drafting" },
  committed: { state: "succeeded", orderId: "new" },
  failed: {
    state: "failed",
    source: "application_event",
    errorCode: "ORDER_VERSION_CHANGED",
  },
} as const;

// Exercise the existing classifier, retention and repository receipt views.
// Only the external read results are synthetic. No PG transaction runs here.
async function observe(
  status: keyof typeof outcomes,
): Promise<RebookConfirmationObservation> {
  const rows: RebookRows = {
    sessions: [{ ...session, brand_id: "brand" }],
    intents: [
      {
        voice_session_id: keys.session.sid,
        intent_id: keys.cancellation.intentId,
        operation_ref: keys.cancellation.operationRef,
        action: "cancel_booking",
        effect: "cancel_booking",
        status: "committed",
        bound_order_id: "old",
        target_resource_type: "order",
        target_resource_ref: "old",
      },
    ],
    receipts: [],
    orders: [],
    links: [],
    audits: [],
    events: [],
  };
  const action = "create_owned_order";
  const effect = "create_booking";
  for (const op of [keys.original, keys.replacement]) {
    const original = op === keys.original;
    const { intentId: intent_id, operationRef: operation_ref } = op;
    const order_id = original ? "old" : status === "committed" ? "new" : null;
    rows.intents.push({
      voice_session_id: keys.session.sid,
      intent_id,
      operation_ref,
      action,
      effect,
      status: original ? "committed" : status,
      bound_order_id: order_id,
      target_resource_type: null,
      target_resource_ref: order_id,
    });
    if (!order_id) continue;
    const orderStatus = original ? "cancelled" : "created";
    const command_id = original ? originalCommand : newCommand;
    rows.orders.push({
      order_id,
      call_id: "call",
      voice_intent_id: intent_id,
      status: orderStatus,
      record_order_id: order_id,
      record_status: orderStatus,
      record_voice_session_id: keys.session.sid,
      aggregate_version: original ? 2 : 1,
      service_product_code: original ? "taxi_realtime" : "taxi_reservation",
    });
    rows.receipts.push({
      command_id,
      brand_id: "brand",
      call_id: "call",
      intent_id,
      action,
      status: "succeeded",
      order_id,
      error_code: null,
      result_version: 1,
    });
    rows.audits.push({
      command_id,
      order_id,
      intent_id,
      operation_ref,
      call_id: "call",
    });
    rows.links.push({
      ...session,
      link_id: `link-${order_id}`,
      intent_id,
      resource_type: "order",
      resource_ref: order_id,
      ownership_source: "receipt_bound",
    });
  }
  if (status !== "drafting") {
    const operation_ref = keys.replacement.operationRef;
    rows.events.push({
      voice_session_id: keys.session.sid,
      operation_ref,
      event_type:
        status === "failed"
          ? "create_booking_failed"
          : "create_booking_completed",
      public_projection: {
        effect,
        operation_ref,
        ...(status === "failed"
          ? { receipt_status: "failed", error_code: outcomes.failed.errorCode }
          : {
              receipt_status: "succeeded",
              booking_ref: "new",
              status: "created",
            }),
      },
    });
  }
  const repo = new VoiceBookingRepository({
    isEnabled: () => true,
    async query(_sql: string, [sid, ref]: unknown[]) {
      const intent = rows.intents.find(
        (i) => i.voice_session_id === sid && i.operation_ref === ref,
      )!;
      const receipt = rows.receipts.find(
        (r) => r.intent_id === intent.intent_id,
      );
      return {
        rows: [
          {
            ...intent,
            ...receipt,
            intent_status: intent.status,
            task_ref: keys.taskRef,
            receipt_status: receipt?.status,
            intent_updated_at: at,
          },
        ],
      };
    },
  } as unknown as DatabaseService);
  const read = (role: Role) =>
    repo.findOperationReceiptByExecutionRef(
      keys.session.sid,
      keys[role].operationRef,
    );
  return {
    rows,
    expected: outcomes[status],
    cancellation: await read("cancellation"),
    replacement: await read("replacement"),
    confirmationRows: snapshot(status === "drafting"),
  };
}
const originalCommand = randomUUID();
const newCommand = randomUUID();

async function journey() {
  const armed = snapshot(true);
  const rollback = await observe("drafting");
  const retry = await observe("committed");
  const replay = await observe("committed");
  const attempts = [rollback, retry, replay];
  return {
    armed,
    rollback,
    retry,
    replay,
    attempts,
    check: () => assertRebookConfirmationSequence(keys, pair, armed, attempts),
  };
}

describe("VA-B11 per-proposal confirmation readback", () => {
  it("rejects swapped cancellation and replacement IDs despite three consumed answers and valid operations", async () => {
    const { replay, attempts, check } = await journey();
    const rows = replay.confirmationRows.confirmations;
    const [cancel, create] = rows;
    [cancel!.confirmation_id, create!.confirmation_id] = [
      create!.confirmation_id,
      cancel!.confirmation_id,
    ];
    const withOriginal = [{ state: "consumed" }, ...rows];
    expect(withOriginal.filter((row) => row.state === "consumed")).toHaveLength(
      3,
    );
    assertRebookOperationProjections(keys, attempts);
    expect(check).toThrow("cancellation confirmation binding");
  });

  it("retains two distinct answers in one generation across rollback, retry and unordered replay", async () => {
    const { replay, check } = await journey();
    replay.confirmationRows.proposals.reverse();
    replay.confirmationRows.confirmations.reverse();
    check();
  });
});
