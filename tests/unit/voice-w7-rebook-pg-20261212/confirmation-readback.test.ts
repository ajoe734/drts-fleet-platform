import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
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
const originalCommand = randomUUID();
const newCommand = randomUUID();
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
function snapshot(
  status: "armed" | keyof typeof outcomes,
): RebookConfirmationRows {
  const pending = status === "armed" || status === "drafting";
  const rows: RebookConfirmationRows = {
    orders: [],
    audits: [],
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
      action: role === "cancellation" ? "cancel_booking" : "create_booking",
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
  if (status === "committed") {
    const confirmation_id = presented.replacement.confirmationId;
    rows.orders.push({
      order_id: "new",
      voice_intent_id: keys.replacement.intentId,
      customer_confirmation_id: confirmation_id,
    });
    rows.audits.push({
      order_id: "new",
      command_id: newCommand,
      intent_id: keys.replacement.intentId,
      confirmation_id,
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
    confirmationRows: snapshot(status),
  };
}

async function journey() {
  const armed = snapshot("armed");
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
  it("requires a fresh replay of immediate success without claiming a rollback", async () => {
    const { armed, rollback, retry, replay } = await journey();
    const verify = (...steps: RebookConfirmationObservation[]) =>
      assertRebookConfirmationSequence(
        keys,
        pair,
        armed,
        steps,
        "immediate-success",
      );
    verify(retry, replay);
    expect(() => verify(retry)).toThrow("immediate success");
    expect(() => verify(rollback, retry, replay)).toThrow("immediate success");
    expect(() => verify(retry, retry)).toThrow();
    expect(() =>
      assertRebookConfirmationSequence(keys, pair, armed, [retry, replay]),
    ).toThrow("rollback, retry and replay");
  });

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

  it("uses the replacement's own generation when playback advanced after cancellation", async () => {
    const slot = structuredClone(presented.replacement);
    slot.utterance.playbackGeneration++;
    const advanced = { ...pair, replacement: capture("replacement", slot) };
    const { armed, attempts } = await journey();
    for (const rows of [armed, ...attempts.map((a) => a.confirmationRows)]) {
      const ticket = rows.confirmations[1]!;
      ticket.playback_generation = slot.utterance.playbackGeneration;
      if (ticket.answer)
        ticket.answer.playbackGeneration = ticket.playback_generation;
    }
    assertRebookConfirmationSequence(keys, advanced, armed, attempts);
  });
});

describe("independent presentation and playback boundaries", () => {
  it("binds both identities in a single h.read() query and rejects missing or split results", async () => {
    expectTypeOf<Pool>().toExtend<
      Parameters<typeof readRebookConfirmations>[0]
    >();
    const rows = snapshot("armed");
    const query = vi
      .fn<Parameters<typeof readRebookConfirmations>[0]["query"]>()
      .mockResolvedValue({ rows: [rows] });
    expect(await readRebookConfirmations({ query }, pair)).toEqual(rows);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0]!;
    expect(params).toEqual([
      keys.session.sid,
      roles.map((role) => presented[role].confirmationId),
      roles.map((role) => presented[role].proposal.proposalId),
      roles.map((role) => keys[role].intentId),
      roles.map((role) => presented[role].proposal.proposalRef),
      roles.map((role) => keys[role].operationRef),
      roles.map((role) => presented[role].readbackPlaybackId),
    ]);
    for (const table of [
      "voice.session",
      "voice.proposal",
      "voice.confirmation",
      "ops.phase1_owned_orders",
      "voice.booking_audit_intent",
    ])
      expect(sql).toContain(`FROM ${table}`);
    expect(sql).toContain("active_confirmation_id");
    expect(sql).toContain("armed_after_playback_seq::text");
    expect(sql).toContain("playback_generation");
    expect(sql).not.toMatch(/\b(count|distinct|limit|insert|update|delete)\b/i);
    for (const result of [[], [rows, snapshot("armed")]]) {
      query.mockResolvedValueOnce({ rows: result });
      await expect(readRebookConfirmations({ query }, pair)).rejects.toThrow(
        "one confirmation snapshot",
      );
    }
  });

  it("keeps the original presentation even if caller objects are reused", () => {
    const slot = structuredClone(presented.replacement);
    const captured = capture("replacement", slot);
    slot.proposal.proposalId = randomUUID();
    slot.utterance.playbackGeneration++;
    expect(captured).toEqual(pair.replacement);
  });

  it.each(["proposalId", "confirmationId", "readbackPlaybackId"] as const)(
    "requires separate %s values before comparing database observations",
    async (field) => {
      const slot = structuredClone(presented.replacement);
      const first = presented.cancellation;
      if (field === "proposalId")
        slot.proposal.proposalId = first.proposal.proposalId;
      else {
        slot[field] = first[field];
        slot.utterance.confirmationId = slot.confirmationId;
      }
      const reused = { ...pair, replacement: capture("replacement", slot) };
      const { armed, attempts } = await journey();
      expect(() =>
        assertRebookConfirmationSequence(keys, reused, armed, attempts),
      ).toThrow("reused");
    },
  );

  it.each([
    { status: "consumed" },
    { voiceSessionId: "foreign" },
    { effect: "cancel_booking" },
    { intentId: keys.cancellation.intentId },
    { operationRef: keys.cancellation.operationRef },
    { proposalRef: "prop_new_rebook_2" },
    { confirmationPurpose: "cancel_booking" },
    { proposalVersion: 2 },
    { taskRef: "task_rebook_2" },
  ])("rejects the wrong pre-answer proposal %j", (change) => {
    const slot = structuredClone(presented.replacement);
    Object.assign(slot.proposal, change);
    expect(() => capture("replacement", slot)).toThrow();
  });

  it.each([
    { confirmationId: presented.cancellation.confirmationId },
    { callerLegId: "foreign" },
    { playbackGeneration: 0 },
    { startedAfterPlaybackSeq: Number.MAX_SAFE_INTEGER + 1 },
    { echoFiltered: false },
  ])("rejects the wrong caller evidence %j", (change) => {
    const slot = structuredClone(presented.replacement);
    Object.assign(slot.utterance, change);
    expect(() => capture("replacement", slot)).toThrow();
  });

  it.each([
    "providerResponseId",
    "requestId",
    "providerItemId",
    "providerCallId",
    "sourceUtteranceRef",
  ] as const)("rejects reuse of cancellation %s", async (field) => {
    const slot = structuredClone(presented.replacement);
    Object.assign(slot.utterance, {
      [field]: presented.cancellation.utterance[field],
    });
    const { armed, attempts } = await journey();
    const reused = { ...pair, replacement: capture("replacement", slot) };
    expect(() =>
      assertRebookConfirmationSequence(keys, reused, armed, attempts),
    ).toThrow("reused");
  });
});

describe("the receipt-write fault leaves exactly the same pending answer", () => {
  it.each([
    { voice_session_id: "foreign" },
    { call_id: "foreign" },
    { lease_epoch: 4 },
    { active_confirmation_id: null },
    { active_confirmation_id: presented.cancellation.confirmationId },
    { confirmation_state: "consumed" },
  ])("rejects a disconnected session %j", async (change) => {
    const { rollback, check } = await journey();
    Object.assign(rollback.confirmationRows.sessions[0]!, change);
    expect(check).toThrow("wrong session or active confirmation");
  });

  it.each([
    { voice_session_id: "foreign" },
    { proposal_id: presented.cancellation.proposal.proposalId },
    { intent_id: keys.cancellation.intentId },
    { operation_ref: keys.cancellation.operationRef },
    { proposal_ref: "other" },
    { task_ref: "other" },
    { effect: "cancel_booking" },
    { status: "consumed" },
    { payload_hash: "other" },
    { expires_ms: 0 },
  ])("rejects a misbound proposal %j", async (change) => {
    const { rollback, check } = await journey();
    Object.assign(rollback.confirmationRows.proposals[1]!, change);
    expect(check).toThrow("replacement proposal");
  });

  it.each([
    { voice_session_id: "foreign" },
    { proposal_id: presented.cancellation.proposal.proposalId },
    { intent_id: keys.cancellation.intentId },
    { confirmation_id: randomUUID() },
    { action: "create_owned_order" },
    { confirmation_purpose: "cancel_booking" },
    { confirmation_method: "dtmf" },
    { lease_epoch: 4 },
    { snapshot_hash: "changed" },
    { expires_ms: 0 },
    { proposal_ref: "foreign" },
    { proposal_version: "1" },
    { effect: "cancel_booking" },
    { readback_version: "other" },
    { readback_hash: "other" },
    { state: "consumed" },
    { decision: "confirm" },
    { confirmed_at: at },
    { source_utterance_refs: ["premature"] },
    { answer: presented.replacement.utterance },
    { readback_playback_id: presented.cancellation.readbackPlaybackId },
    { armed_after_playback_seq: null },
    { armed_after_playback_seq: "84" },
    { playback_generation: 3 },
  ])("rejects altered pending confirmation %j", async (change) => {
    const { rollback, check } = await journey();
    Object.assign(rollback.confirmationRows.confirmations[1]!, change);
    expect(check).toThrow("replacement confirmation");
  });

  it("rejects coordinated playback drift even when every read agrees", async () => {
    const { armed, attempts, check } = await journey();
    for (const rows of [armed, ...attempts.map((a) => a.confirmationRows)]) {
      const ticket = rows.confirmations[1]!;
      ticket.playback_generation++;
      if (ticket.answer) ticket.answer.playbackGeneration++;
    }
    expect(check).toThrow("replacement confirmation");
  });

  it.each(["sessions", "proposals", "confirmations"] as const)(
    "rejects duplicate and missing %s, including substitution at constant count",
    async (table) => {
      const { rollback, check } = await journey();
      const rows = rollback.confirmationRows[table];
      rows.splice(0, 1);
      expect(check).toThrow();
      rollback.confirmationRows = snapshot("armed");
      const original = rollback.confirmationRows[table];
      Object.assign(rollback.confirmationRows, {
        [table]: [...original, original[0]],
      });
      expect(check).toThrow();
      if (table !== "sessions") {
        Object.assign(rollback.confirmationRows, {
          [table]: [original[0], original[0]],
        });
        expect(check).toThrow();
      }
    },
  );
});

describe("terminal replacement evidence", () => {
  it("ties the order and audit to the creation answer even with intact confirmations and receipts", async () => {
    const { rollback, retry, replay, attempts, check } = await journey();
    const wrong = presented.cancellation.confirmationId;
    retry.confirmationRows.orders[0]!.customer_confirmation_id = wrong;
    assertRebookOperationProjections(keys, attempts);
    expect(check).toThrow("replacement order confirmation");
    retry.confirmationRows = snapshot("committed");
    replay.confirmationRows.audits[0]!.confirmation_id = wrong;
    expect(check).toThrow("replacement audit confirmation");
    replay.confirmationRows = snapshot("committed");
    rollback.confirmationRows.orders = retry.confirmationRows.orders;
    expect(check).toThrow("unexpected confirmed order");
  });

  it.each(["rollback", "retry", "replay"] as const)(
    "retains the original cancellation after %s",
    async (stage) => {
      const result = await journey();
      const cancel = result[stage].confirmationRows.confirmations[0]!;
      cancel.confirmed_at = later;
      expect(result.check).toThrow("cancellation changed");
      cancel.state = "invalidated";
      expect(result.check).toThrow("cancellation confirmation");
    },
  );

  it.each(["retry", "replay"] as const)(
    "requires the same consumed confirmation, decision and cleared active slot on %s",
    async (stage) => {
      const result = await journey();
      const observation = result[stage];
      const reset = () => {
        observation.confirmationRows = snapshot("committed");
        return observation.confirmationRows.confirmations[1]!;
      };
      for (const change of [
        { confirmation_id: randomUUID() },
        { state: "awaiting_answer" },
        { decision: "reject" },
        { confirmed_at: null },
        { answer: null },
        { source_utterance_refs: [] },
        { playback_generation: 3 },
        { armed_after_playback_seq: "84" },
        { readback_playback_id: randomUUID() },
      ]) {
        Object.assign(reset(), change);
        expect(result.check).toThrow("replacement confirmation");
      }
      reset().answer!.playbackGeneration++;
      expect(result.check).toThrow("replacement confirmation");
      reset();
      observation.confirmationRows.sessions[0]!.active_confirmation_id =
        presented.replacement.confirmationId;
      expect(result.check).toThrow("active confirmation");
    },
  );

  it("requires fresh readbacks without a second consumption on replay", async () => {
    const { armed, rollback, retry, replay, check } = await journey();
    replay.confirmationRows.confirmations[1]!.confirmed_at = at;
    expect(check).toThrow("replacement changed on replay");
    replay.confirmationRows = retry.confirmationRows;
    expect(check).toThrow("reused confirmation snapshot");
    rollback.confirmationRows = armed;
    expect(check).toThrow("reused confirmation snapshot");
  });

  it("requires both attempts after rollback and checks their own operation evidence", async () => {
    const { armed, rollback, retry, replay, check } = await journey();
    expect(() =>
      assertRebookConfirmationSequence(keys, pair, armed, [rollback, retry]),
    ).toThrow("rollback, retry and replay");
    replay.expected = { state: "succeeded", orderId: "old" };
    expect(check).toThrow("unexpected operation outcome");
  });

  it("keeps the classified refusal consumed and never authorizes retry", async () => {
    const failed = await observe("failed");
    const armed = snapshot("armed");
    const verify = (...attempts: RebookConfirmationObservation[]) =>
      assertRebookConfirmationSequence(keys, pair, armed, attempts);
    verify(failed);
    const again = await observe("failed");
    expect(() => verify(failed, again)).toThrow("business refusal is terminal");
    const retry = await observe("committed");
    expect(() => verify(failed, retry)).toThrow();
    failed.confirmationRows = snapshot("armed");
    expect(() => verify(failed)).toThrow("active confirmation");
    failed.confirmationRows = snapshot("failed");
    failed.rows.events = [];
    expect(() => verify(failed)).toThrow("indeterminate replacement outcome");
  });
});
