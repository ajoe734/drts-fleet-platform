import { ok } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { expect, vi } from "vitest";
import type {
  TrustedExecutionContext,
  VoiceAgentToolCall,
} from "@drts/contracts";
import { buildTrustedExecutionContext } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { captureR03CallerEvidence } from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { verifyCallbackContact } from "../../unit/voice-r03-callback-recipient-20261210/verified-callback";
import {
  bookingArgs,
  grantAccess,
  journeyCall,
  refundTrip,
  withR02Fixtures,
} from "./dbqa-r02-fixtures";
import {
  constraints,
  digest,
  readback,
  resources,
  type Effect,
  type Readback,
} from "./dbqa-r02-readback";

type Call = Omit<ReturnType<typeof journeyCall>, "sid"> & { sid: string };

async function context(
  call: Call,
  generation = 1,
  answer?: Awaited<ReturnType<typeof captureR03CallerEvidence>>,
) {
  const session = await call.repository.findSessionById(call.sid);
  ok(session);
  return buildTrustedExecutionContext({
    voiceSessionId: call.sid,
    resourceScopeId: session.resourceScopeId,
    routeProfileVersion: session.routeProfileVersion,
    leaseEpoch: session.leaseEpoch,
    sessionVersion: session.sessionVersion,
    inputEpoch: session.inputEpoch,
    lastProcessedInputSequence: session.lastAppliedControlSequence,
    providerConnectionGeneration: generation,
    providerCallId: answer?.providerCallId ?? randomUUID(),
    ...(answer && {
      sourceUtteranceRefs: answer.sourceUtteranceRefs,
      providerResponseId: answer.providerResponseId,
      confirmationUtterance: answer.confirmationUtterance,
    }),
  });
}

async function send(
  call: Call,
  toolCall: VoiceAgentToolCall,
  trustedContext: TrustedExecutionContext,
) {
  const result = await call.gateway.executeToolCall({
    toolCall,
    trustedContext,
  });
  expect(result.tool).toBe(toolCall.name);
  expect(result.correlation_ref).toBe(trustedContext.executionRef);
  return result;
}

function ref(value: unknown) {
  ok(typeof value === "string" && value.trim());
  return value;
}

async function replay(
  call: Call,
  effect: Effect,
  prepare: VoiceAgentToolCall,
  changed: VoiceAgentToolCall,
  refund?: () => NonNullable<Readback["refund"]>,
) {
  const { sid, repository, pool, confirmation } = call;
  const event = await context(call);
  const first = await send(call, prepare, event);
  expect(first.outcome, `${effect}: ${first.error_code}`).toBe("ok");
  const proposalRef = ref(first.data.proposal_ref);
  const p = await repository.findProposalByRef(proposalRef);
  ok(p);
  expect(p.effect).toBe(effect);
  // A prepare execution owns exactly one immutable proposal and hash.
  expect(await send(call, prepare, event)).toMatchObject({
    outcome: "ok",
    data: { proposal_ref: proposalRef },
  });
  const conflict = await send(call, changed, event);
  expect(conflict).toMatchObject({
    outcome: "rejected",
    error_code: "RESOURCE_NOT_ACCESSIBLE",
  });
  expect(await repository.findProposalByRef(proposalRef)).toEqual(p);

  const presented = await send(
    call,
    { name: "present_confirmation", args: { proposal_ref: proposalRef } },
    await context(call),
  );
  expect(presented.outcome).toBe("ok");
  const confirmationId = ref(presented.data.confirmation_id);
  const answer = await captureR03CallerEvidence(
    sid,
    confirmationId,
    (playback) =>
      confirmation.markProposalReadbackCompleted({
        voiceSessionId: sid,
        confirmationId,
        ...playback,
      }),
  );
  const original = await context(call, 1, answer);
  const confirm: VoiceAgentToolCall = {
    name: "respond_to_confirmation",
    args: { proposal_ref: proposalRef, decision: "confirm" },
  };
  const inspect = (resource?: string) =>
    readback({
      pool,
      callId: call.callId,
      effect,
      proposal: p,
      confirmationId,
      executionRef: original.executionRef,
      ...(resource && { resource }),
      ...(refund && { refund: refund() }),
    });
  const before = await inspect();
  const accepted = await send(call, confirm, original);
  expect(accepted.outcome, `${effect}: ${accepted.error_code}`).toBe("ok");
  const [field] = resources[effect];
  const resource = ref(accepted.data[field]);
  const identity = {
    effect,
    operation_ref: p.operationRef,
    receipt_status: "succeeded",
    [field]: resource,
  };
  expect(accepted.data).toMatchObject(identity);
  const after = await inspect(resource);
  const receipt = await repository.findOperationReceiptByExecutionRef(
    sid,
    p.operationRef,
  );
  ok(receipt && after.domainKey);
  expect(receipt).toMatchObject({
    operationRef: p.operationRef,
    taskRef: p.taskRef,
    effect,
    state: "succeeded",
    resourceRef: resource,
    actionKey: effect === "create_booking" ? after.domainKey : p.operationRef,
  });

  const transport = (ctx: TrustedExecutionContext) => ({
    generation: ctx.providerConnectionGeneration,
    providerCallId: digest(ctx.providerCallId),
    executionRef: digest(ctx.executionRef),
  });
  const retry = async (trusted: TrustedExecutionContext) => {
    expect(await send(call, confirm, trusted)).toMatchObject({
      outcome: "ok",
      data: { ...identity, idempotent_replay: true },
    });
    const recovered = await repository.findOperationReceiptByExecutionRef(
      sid,
      p.operationRef,
    );
    expect(recovered).toEqual(receipt);
    expect(
      await repository.findOperationReceiptByActionKey(receipt.actionKey),
    ).toEqual(receipt);
    const observed = await inspect(resource);
    expect(observed).toEqual(after);
    return {
      observed,
      transport: transport(trusted),
      receipt: digest(JSON.stringify(recovered)),
    };
  };
  const duplicate = await retry(original);
  // Keep the original answer consumed. The new provider has no fresh speech
  // evidence and must recover the original committed operation by proposal.
  const resumed = await context(
    call,
    original.providerConnectionGeneration + 1,
  );
  expect(resumed.providerCallId).not.toBe(original.providerCallId);
  expect(resumed.executionRef).not.toBe(original.executionRef);
  const update = await pool.query(
    "UPDATE voice.session SET provider_call_id=$2 WHERE voice_session_id=$1 AND call_id=$3 AND provider_call_id<>$2 RETURNING provider_call_id",
    [sid, resumed.providerCallId, call.callId],
  );
  expect(update.rows).toEqual([{ provider_call_id: resumed.providerCallId }]);
  const reconnect = await retry(resumed);
  // A different decision cannot revoke or repurpose a consumed confirmation.
  const correction = await send(
    call,
    {
      name: "respond_to_confirmation",
      args: { proposal_ref: proposalRef, decision: "correct" },
    },
    await context(call, 2),
  );
  expect(correction).toMatchObject({
    outcome: "rejected",
    error_code: "CONFIRMATION_NOT_ARMED",
  });
  const status = await send(
    call,
    { name: "get_operation_status", args: { operation_ref: p.operationRef } },
    await context(call, 2),
  );
  expect(status).toMatchObject({
    outcome: "ok",
    data: {
      operation_ref: p.operationRef,
      task_ref: p.taskRef,
      effect,
      status: "succeeded",
      resource_ref: resource,
    },
  });
  const reconciled = await inspect(resource);
  expect(reconciled).toEqual(after);
  return {
    resource,
    inspect: () => inspect(resource),
    after,
    evidence: {
      effect,
      dedup_keys_per_layer: {
        session: digest(sid),
        call: digest(call.callId),
        prepare: transport(event),
        confirmed: transport(original),
        duplicate: duplicate.transport,
        reconnect: reconnect.transport,
        intentId: digest(p.intentId),
        taskRef: digest(p.taskRef),
        proposalRef: digest(proposalRef),
        confirmationId: digest(confirmationId),
        operationRef: digest(p.operationRef),
        actionKey: digest(receipt.actionKey),
        payloadHash: p.payloadHash,
        domainKey: digest(after.domainKey),
        commandPayloadHash: after.commandPayloadHash,
        resource: digest(resource),
      },
      receiptSha256: {
        after: digest(JSON.stringify(receipt)),
        duplicate: duplicate.receipt,
        reconnect: reconnect.receipt,
      },
      conflict: conflict.error_code,
      consumedCorrection: correction.error_code,
      single_business_effect_counts: {
        before: before.counts,
        after: after.counts,
        duplicate: duplicate.observed.counts,
        reconnect: reconnect.observed.counts,
      },
      readbackSha256: {
        before: before.fingerprint,
        after: after.fingerprint,
        duplicate: duplicate.observed.fingerprint,
        reconnect: reconnect.observed.fingerprint,
        reconciled: reconciled.fingerprint,
      },
    },
  };
}

export async function replayR02(admin: Pool, connectionString: string) {
  return withR02Fixtures(admin, connectionString, async (h, payment, w7) => {
    await w7.pool.query("CREATE EXTENSION IF NOT EXISTS postgis");
    const db_uniqueness_constraints_proof = {
      journey: await constraints(h.read(), false),
      callback: await constraints(w7.pool, true),
    };
    const trip = await h.seedSession();
    const args = await bookingArgs(h, trip.sid);
    const booking = await replay(
      journeyCall(h, trip, w7),
      "create_booking",
      { name: "prepare_booking", args },
      { name: "prepare_booking", args: { ...args, passenger_count: 2 } },
    );

    // A second call in the same scope is authorized to cancel that exact trip.
    const cancel = await h.seedSession();
    await h.read().query(
      `UPDATE voice.session s SET resource_scope_id=t.resource_scope_id,line_binding_id=t.line_binding_id
       FROM voice.session t WHERE s.voice_session_id=$1 AND t.voice_session_id=$2`,
      [cancel.sid, trip.sid],
    );
    await grantAccess(h, cancel.sid, booking.resource, "booking_access");
    const cancellation = await replay(
      journeyCall(h, { ...cancel, scopeId: trip.scopeId }, w7),
      "cancel_booking",
      {
        name: "prepare_booking_cancellation",
        args: { booking_ref: booking.resource },
      },
      {
        name: "prepare_booking_cancellation",
        args: { booking_ref: booking.resource, reason: "changed reason" },
      },
    );

    const complaint = await replay(
      journeyCall(h, await h.seedSession(), w7),
      "create_customer_case",
      {
        name: "prepare_customer_case",
        args: {
          mode: "create",
          category: "lost_property",
          description: "遺失雨傘",
        },
      },
      {
        name: "prepare_customer_case",
        args: {
          mode: "create",
          category: "lost_property",
          description: "遺失背包",
        },
      },
    );

    const refundSession = await h.seedSession();
    const { orderId, grantRef } = await refundTrip(h, refundSession, payment);
    const provider = payment.provider;
    const refund = await replay(
      journeyCall(h, refundSession, w7),
      "execute_policy_refund",
      {
        name: "prepare_refund",
        args: { booking_ref: orderId, reason: "重複計費" },
      },
      {
        name: "prepare_refund",
        args: { booking_ref: orderId, reason: "金額錯誤" },
      },
      () => ({ grantRef, providerCalls: provider.refund.mock.calls.length }),
    );
    expect(provider.refund.mock.calls).toEqual([
      [
        expect.objectContaining({
          idempotencyKey: refund.resource,
          amountMinor: 125,
          currency: "TWD",
        }),
      ],
    ]);
    expect(provider.readRefund.mock.calls).toHaveLength(0);

    const session = await w7.seedSession();
    const sid = session.voiceSessionId;
    await w7.contactService.initializeContacts({
      voiceSessionId: sid,
      callerPhone: session.callerPhone,
    });
    const call = {
      sid,
      callId: session.callId,
      pool: w7.pool,
      repository: w7.bookingRepo,
      confirmation: w7.confirmationService,
      gateway: w7.createGatewayForSession(session),
    };
    const contact_ref = await verifyCallbackContact(
      async (tool) => send(call, tool, await context(call)),
      "0912000222",
    );
    const schedule = {
      contact_ref,
      callback_window: "未指定",
      pending_goal: "請專員回電",
    };
    // Observe, never replace, the actual service call. Retry the same persisted
    // create action below the consumed-slot shortcut, then change its payload.
    const create = vi.spyOn(w7.callbackService, "createCallbackDurable");
    try {
      const callback = await replay(
        call,
        "schedule_callback",
        { name: "prepare_callback", args: schedule },
        {
          name: "prepare_callback",
          args: { ...schedule, pending_goal: "更改回電事項" },
        },
      );
      expect(create).toHaveBeenCalledTimes(1);
      const [request] = create.mock.calls[0]!;
      const saved = await w7.callbackService.getReceiptByActionKeyForRead(
        ref(request.actionKey),
      );
      expect(saved.receipt).toMatchObject({
        status: "succeeded",
        taskId: callback.resource,
      });
      expect(
        await w7.callbackService.createCallbackDurable(request),
      ).toMatchObject({ receipt: saved.receipt, replayed: true });
      await expect(
        w7.callbackService.createCallbackDurable({
          ...request,
          priority: "urgent",
        }),
      ).rejects.toMatchObject({ code: "VOICE_ACTION_PAYLOAD_CONFLICT" });
      expect(await callback.inspect()).toEqual(callback.after);

      const actions = [booking, cancellation, complaint, refund, callback].map(
        (item) => item.evidence,
      );
      expect(actions.map((row) => row.effect)).toEqual(Object.keys(resources));
      return { db_uniqueness_constraints_proof, actions };
    } finally {
      create.mockRestore();
    }
  });
}
