import { captureR03CallerEvidence } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import {
  voiceToolExecutionResultSchema,
  type PreparedProposal,
  type VoiceOperationReceiptView,
  type VoiceProposalEffect,
  type VoiceUtteranceEvidence,
} from "@drts/contracts";
import { describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import {
  VoiceBookingRepository,
  createVoiceStatePersistencePort,
  type VoiceQueryExecutor,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import {
  InMemoryVoiceConfirmationSlotStore,
  VoiceConfirmationService,
  createVoiceConfirmationPort,
} from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import type {
  VoiceConfirmationEffectHandler,
  VoiceConfirmationEffectInput,
  VoiceVerifiedExecutionContext,
} from "../../../apps/api/src/modules/voice-booking/voice-customer-service-ports";

function makeProposal(
  effect: VoiceProposalEffect = "create_booking",
  expiresAt = "2026-12-08T06:10:00.000Z",
): PreparedProposal {
  return {
    proposalRef: `prop_${effect}_1`,
    proposalVersion: 1,
    taskRef: "task-1",
    operationRef: `op_${effect}_1`,
    effect,
    resourceRefs: [],
    payloadHash: "sha256_0123456789abcdef0123",
    resourceVersions: {},
    policyVersion: "v2026.12.07",
    locationEvidenceRefs: ["locref_1"],
    authoritativeReadback: `請確認執行 ${effect}`,
    readbackVersion: "v1",
    confirmationPurpose: effect,
    expiresAt,
  };
}

function makeCtx(
  voiceSessionId: string,
  overrides: Partial<VoiceVerifiedExecutionContext> & {
    trustedOverrides?: Partial<VoiceVerifiedExecutionContext["trusted"]>;
  } = {},
): VoiceVerifiedExecutionContext {
  return {
    trusted: {
      voiceSessionId,
      resourceScopeId: "scope-taxi-1",
      routeProfileVersion: 1,
      controlOwner: "ai",
      leaseEpoch: 1,
      sessionVersion: 2,
      providerConnectionGeneration: 1,
      providerResponseId: "resp-1",
      providerCallId: "pcall-1",
      executionRef: "exec-1",
      sourceUtteranceRefs: ["utt-after-readback"],
      inputEpoch: 1,
      lastProcessedInputSequence: 10,
      confirmationEvidenceRef: "utt-after-readback",
      ...overrides.trustedOverrides,
    },
    conversationMode: overrides.conversationMode ?? "active",
    grant: overrides.grant ?? null,
    activeTaskRef: overrides.activeTaskRef ?? "task-1",
  };
}

function makeUtteranceEvidence(
  voiceSessionId: string,
  overrides: Partial<VoiceUtteranceEvidence> = {},
): VoiceUtteranceEvidence {
  return {
    evidenceRef: "utt-after-readback",
    voiceSessionId,
    callerLegId: "leg-1",
    inputItemId: "item-1",
    inputSequence: 10,
    startedAfterPlaybackSeq: 5,
    echoFiltered: true,
    capturedAt: "2026-12-08T06:00:05.000Z",
    ...overrides,
  };
}

function makeEffectHandler(effect: VoiceProposalEffect = "create_booking"): {
  handler: VoiceConfirmationEffectHandler;
  spy: ReturnType<typeof vi.fn>;
} {
  const spy = vi.fn(
    async ({ proposal }): Promise<VoiceOperationReceiptView> => ({
      operationRef: proposal.operationRef,
      taskRef: proposal.taskRef,
      actionKey: `act_${proposal.operationRef}`,
      effect,
      state: "succeeded",
      receiptVersion: 1,
      resourceType: effect === "schedule_callback" ? "callback" : "order",
      resourceRef: "RES-101",
      updatedAt: "2026-12-08T06:00:06.000Z",
    }),
  );
  return {
    spy,
    handler: {
      effect,
      executeConfirmedEffect: spy,
    },
  };
}

describe("VCS-CONFIRM-001 VoiceConfirmationPort, utterance evidence, and single active slot", () => {
  it("completes present -> playback completed -> confirm once with idempotent replay (VA-C01, VA-C02, VA-R07)", async () => {
    const now = Date.parse("2026-12-08T06:00:00.000Z");
    const store = new InMemoryVoiceConfirmationSlotStore();
    store.seedSession("vs-c1", 1);
    store.seedProposal(
      "vs-c1",
      makeProposal("create_booking"),
      "2026-12-08T06:10:00.000Z",
    );
    store.seedUtteranceEvidence(makeUtteranceEvidence("vs-c1"));

    const port = createVoiceConfirmationPort({ store, now: () => now });
    const ctx = makeCtx("vs-c1");
    const { handler, spy } = makeEffectHandler("create_booking");

    const present = await port.presentConfirmation(
      { proposal_ref: "prop_create_booking_1" },
      ctx,
    );
    expect(present.outcome).toBe("ok");
    const playbackId = String(present.data.readback_playback_id);

    // Cannot confirm before readback playback completes.
    const premature = await port.respondToConfirmation(
      { proposal_ref: "prop_create_booking_1", decision: "confirm" },
      ctx,
      handler,
    );
    expect(premature.outcome).toBe("rejected");
    expect(premature.error_code).toBe("CONFIRMATION_NOT_ARMED");
    expect(spy).not.toHaveBeenCalled();

    await port.markPlaybackCompleted({
      voiceSessionId: "vs-c1",
      proposalRef: "prop_create_booking_1",
      readbackPlaybackId: playbackId,
      playbackGeneration: 1,
      armedAfterPlaybackSeq: 5,
    });

    // Unclear utterance preserves armed slot so follow-up confirm still works.
    const unclear = await port.respondToConfirmation(
      { proposal_ref: "prop_create_booking_1", decision: "unclear" },
      ctx,
      handler,
    );
    expect(unclear.outcome).toBe("needs_confirmation");

    const accepted = await port.respondToConfirmation(
      { proposal_ref: "prop_create_booking_1", decision: "confirm" },
      ctx,
      handler,
    );
    expect(accepted.outcome).toBe("ok");
    expect(accepted.data.status).toBe("accepted");
    expect(spy).toHaveBeenCalledTimes(1);

    // Replaying confirm returns cached receipt without double-executing side effects.
    const replay = await port.respondToConfirmation(
      { proposal_ref: "prop_create_booking_1", decision: "confirm" },
      ctx,
      handler,
    );
    expect(replay.outcome).toBe("ok");
    expect(replay.data.idempotent_replay).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("rejects background/unfiltered audio, pre-readback speech, purpose mismatch, and expired proposals (VA-C03..C11)", async () => {
    let now = Date.parse("2026-12-08T06:00:00.000Z");
    const store = new InMemoryVoiceConfirmationSlotStore();
    store.seedSession("vs-c2", 1);
    store.seedProposal(
      "vs-c2",
      makeProposal("submit_refund_review", "2026-12-08T06:02:00.000Z"),
      "2026-12-08T06:02:00.000Z",
    );
    store.seedUtteranceEvidence(
      makeUtteranceEvidence("vs-c2", {
        evidenceRef: "utt-unfiltered",
        echoFiltered: false,
        startedAfterPlaybackSeq: 6,
      }),
    );
    store.seedUtteranceEvidence(
      makeUtteranceEvidence("vs-c2", {
        evidenceRef: "utt-pre-readback",
        echoFiltered: true,
        startedAfterPlaybackSeq: 2,
      }),
    );
    store.seedUtteranceEvidence(
      makeUtteranceEvidence("vs-c2", {
        evidenceRef: "utt-valid",
        echoFiltered: true,
        startedAfterPlaybackSeq: 6,
      }),
    );

    const port = createVoiceConfirmationPort({ store, now: () => now });
    const present = await port.presentConfirmation(
      { proposal_ref: "prop_submit_refund_review_1" },
      makeCtx("vs-c2"),
    );
    await port.markPlaybackCompleted({
      voiceSessionId: "vs-c2",
      proposalRef: "prop_submit_refund_review_1",
      readbackPlaybackId: String(present.data.readback_playback_id),
      playbackGeneration: 1,
      armedAfterPlaybackSeq: 5,
    });

    const { handler: refundHandler, spy } = makeEffectHandler(
      "submit_refund_review",
    );
    const { handler: wrongPurposeHandler } =
      makeEffectHandler("create_booking");

    // Unfiltered / background noise fails closed.
    const echoFail = await port.respondToConfirmation(
      { proposal_ref: "prop_submit_refund_review_1", decision: "confirm" },
      makeCtx("vs-c2", {
        trustedOverrides: { confirmationEvidenceRef: "utt-unfiltered" },
      }),
      refundHandler,
    );
    expect(echoFail.outcome).toBe("rejected");
    expect(echoFail.error_code).toBe("CONFIRMATION_SOURCE_AMBIGUOUS");

    // Pre-readback utterance fails closed.
    const earlySpeechFail = await port.respondToConfirmation(
      { proposal_ref: "prop_submit_refund_review_1", decision: "confirm" },
      makeCtx("vs-c2", {
        trustedOverrides: { confirmationEvidenceRef: "utt-pre-readback" },
      }),
      refundHandler,
    );
    expect(earlySpeechFail.outcome).toBe("rejected");
    expect(earlySpeechFail.error_code).toBe("CONFIRMATION_NOT_ARMED");

    // Wrong effect/purpose fails closed.
    const wrongPurpose = await port.respondToConfirmation(
      { proposal_ref: "prop_submit_refund_review_1", decision: "confirm" },
      makeCtx("vs-c2", {
        trustedOverrides: { confirmationEvidenceRef: "utt-valid" },
      }),
      wrongPurposeHandler,
    );
    expect(wrongPurpose.outcome).toBe("rejected");

    // Expired proposal fails closed.
    now = Date.parse("2026-12-08T06:03:00.000Z");
    const expired = await port.respondToConfirmation(
      { proposal_ref: "prop_submit_refund_review_1", decision: "confirm" },
      makeCtx("vs-c2", {
        trustedOverrides: { confirmationEvidenceRef: "utt-valid" },
      }),
      refundHandler,
    );
    expect(expired.outcome).toBe("rejected");
    expect(expired.error_code).toBe("PROPOSAL_EXPIRED");
    expect(spy).not.toHaveBeenCalled();
  });

  it("allows schedule_callback in handoff_wait while blocking non-callback effects, and invalidates on correct (VA-C07, VA-C12, VA-H11)", async () => {
    const store = new InMemoryVoiceConfirmationSlotStore();
    store.seedSession("vs-c3", 2);
    store.seedProposal(
      "vs-c3",
      makeProposal("change_booking"),
      "2026-12-08T06:10:00.000Z",
    );
    store.seedProposal(
      "vs-c3",
      makeProposal("schedule_callback"),
      "2026-12-08T06:10:00.000Z",
    );
    store.seedUtteranceEvidence(makeUtteranceEvidence("vs-c3"));

    const port = createVoiceConfirmationPort({
      store,
      now: () => Date.parse("2026-12-08T06:00:00.000Z"),
    });
    const waitCtx = makeCtx("vs-c3", {
      conversationMode: "handoff_wait",
      trustedOverrides: { leaseEpoch: 2 },
    });

    const blockedInWait = await port.presentConfirmation(
      { proposal_ref: "prop_change_booking_1" },
      waitCtx,
    );
    expect(blockedInWait.outcome).toBe("rejected");
    expect(blockedInWait.error_code).toBe("HANDOFF_WAIT_ACTIVE");

    const presentCb = await port.presentConfirmation(
      { proposal_ref: "prop_schedule_callback_1" },
      waitCtx,
    );
    expect(presentCb.outcome).toBe("ok");

    // Caller corrects during readback -> invalidates slot without running handler.
    const { handler, spy } = makeEffectHandler("schedule_callback");
    const corrected = await port.respondToConfirmation(
      { proposal_ref: "prop_schedule_callback_1", decision: "correct" },
      waitCtx,
      handler,
    );
    expect(corrected.outcome).toBe("ok");
    expect(corrected.data.status).toBe("corrected");
    expect(spy).not.toHaveBeenCalled();
  });

  it("enforces single active confirmation slot across multiple proposals (VA-C08)", async () => {
    const now = Date.parse("2026-12-08T06:00:00.000Z");
    const store = new InMemoryVoiceConfirmationSlotStore();
    store.seedSession("vs-c4", 1);
    store.seedProposal(
      "vs-c4",
      makeProposal("create_booking"),
      "2026-12-08T06:10:00.000Z",
    );
    store.seedProposal(
      "vs-c4",
      makeProposal("cancel_booking"),
      "2026-12-08T06:10:00.000Z",
    );
    store.seedUtteranceEvidence(makeUtteranceEvidence("vs-c4"));

    const port = createVoiceConfirmationPort({ store, now: () => now });
    const ctx = makeCtx("vs-c4");

    const firstPresent = await port.presentConfirmation(
      { proposal_ref: "prop_create_booking_1" },
      ctx,
    );
    expect(firstPresent.outcome).toBe("ok");
    await port.markPlaybackCompleted({
      voiceSessionId: "vs-c4",
      proposalRef: "prop_create_booking_1",
      readbackPlaybackId: String(firstPresent.data.readback_playback_id),
      playbackGeneration: 1,
      armedAfterPlaybackSeq: 5,
    });

    // Presenting a second proposal invalidates the first slot.
    const secondPresent = await port.presentConfirmation(
      { proposal_ref: "prop_cancel_booking_1" },
      ctx,
    );
    expect(secondPresent.outcome).toBe("ok");
    await port.markPlaybackCompleted({
      voiceSessionId: "vs-c4",
      proposalRef: "prop_cancel_booking_1",
      readbackPlaybackId: String(secondPresent.data.readback_playback_id),
      playbackGeneration: 1,
      armedAfterPlaybackSeq: 5,
    });

    const { handler: createHandler, spy: createSpy } =
      makeEffectHandler("create_booking");
    const staleConfirm = await port.respondToConfirmation(
      { proposal_ref: "prop_create_booking_1", decision: "confirm" },
      ctx,
      createHandler,
    );
    expect(staleConfirm.outcome).toBe("rejected");
    expect(staleConfirm.error_code).toBe("CONFIRMATION_NOT_ARMED");
    expect(createSpy).not.toHaveBeenCalled();

    const { handler: cancelHandler, spy: cancelSpy } =
      makeEffectHandler("cancel_booking");
    const activeConfirm = await port.respondToConfirmation(
      { proposal_ref: "prop_cancel_booking_1", decision: "confirm" },
      ctx,
      cancelHandler,
    );
    expect(activeConfirm.outcome).toBe("ok");
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("does not strand slot in consumed-with-no-receipt when executeConfirmedEffect throws (VA-C09, VA-R07)", async () => {
    const now = Date.parse("2026-12-08T06:00:00.000Z");
    const store = new InMemoryVoiceConfirmationSlotStore();
    store.seedSession("vs-c5", 1);
    store.seedProposal(
      "vs-c5",
      makeProposal("change_booking"),
      "2026-12-08T06:10:00.000Z",
    );
    store.seedUtteranceEvidence(makeUtteranceEvidence("vs-c5"));

    const port = createVoiceConfirmationPort({ store, now: () => now });
    const ctx = makeCtx("vs-c5");

    const present = await port.presentConfirmation(
      { proposal_ref: "prop_change_booking_1" },
      ctx,
    );
    await port.markPlaybackCompleted({
      voiceSessionId: "vs-c5",
      proposalRef: "prop_change_booking_1",
      readbackPlaybackId: String(present.data.readback_playback_id),
      playbackGeneration: 1,
      armedAfterPlaybackSeq: 5,
    });

    // Failure mode 1a: domain version conflict (VA-C09) thrown by executeConfirmedEffect.
    const conflictHandler: VoiceConfirmationEffectHandler = {
      effect: "change_booking",
      executeConfirmedEffect: vi.fn(async () => {
        throw new ApiRequestError(
          409,
          "ORDER_VERSION_CHANGED",
          "Order version changed before commit; re-prepare proposal.",
        );
      }),
    };
    const conflictRes = await port.respondToConfirmation(
      { proposal_ref: "prop_change_booking_1", decision: "confirm" },
      ctx,
      conflictHandler,
    );
    expect(voiceToolExecutionResultSchema.safeParse(conflictRes).success).toBe(
      true,
    );
    expect(conflictRes.outcome).toBe("rejected");
    expect(conflictRes.error_code).toBe("ORDER_VERSION_CHANGED");
    // Slot & proposal must NOT be stranded in consumed state with no receipt.
    expect(
      (await store.getSlotByProposal("vs-c5", "prop_change_booking_1"))?.state,
    ).toBe("armed");
    expect(
      (await store.getProposal("vs-c5", "prop_change_booking_1"))?.status,
    ).toBe("awaiting_confirmation");
    expect(await store.getReceiptByOperation("op_change_booking_1")).toBeNull();

    // Failure mode 1b: unexpected transient error thrown by executeConfirmedEffect.
    let attempts = 0;
    const flakyHandler: VoiceConfirmationEffectHandler = {
      effect: "change_booking",
      executeConfirmedEffect: vi.fn(
        async ({
          proposal,
        }: VoiceConfirmationEffectInput): Promise<VoiceOperationReceiptView> => {
          attempts += 1;
          if (attempts === 1) {
            throw new Error("transient DB deadlock during commit");
          }
          return {
            operationRef: proposal.operationRef,
            taskRef: proposal.taskRef,
            actionKey: `act_${proposal.operationRef}`,
            effect: "change_booking",
            state: "succeeded",
            receiptVersion: 1,
            resourceType: "order",
            resourceRef: "RES-505",
            updatedAt: "2026-12-08T06:00:07.000Z",
          };
        },
      ),
    };
    await expect(
      port.respondToConfirmation(
        { proposal_ref: "prop_change_booking_1", decision: "confirm" },
        ctx,
        flakyHandler,
      ),
    ).rejects.toThrow("transient DB deadlock during commit");
    expect(
      (await store.getSlotByProposal("vs-c5", "prop_change_booking_1"))?.state,
    ).toBe("armed");
    expect(
      (await store.getProposal("vs-c5", "prop_change_booking_1"))?.status,
    ).toBe("awaiting_confirmation");

    // Retry must succeed cleanly instead of falling through to CONFIRMATION_NOT_ARMED.
    const retried = await port.respondToConfirmation(
      { proposal_ref: "prop_change_booking_1", decision: "confirm" },
      ctx,
      flakyHandler,
    );
    expect(retried.outcome).toBe("ok");
    expect(retried.data.status).toBe("accepted");
    expect(attempts).toBe(2);
    expect(
      (await store.getSlotByProposal("vs-c5", "prop_change_booking_1"))?.state,
    ).toBe("consumed");
    expect(
      await store.getReceiptByOperation("op_change_booking_1"),
    ).not.toBeNull();
  });

  it("recovers cleanly from crash between consume and receipt-save via transactional rollback, VoiceStatePersistencePort, and recoverable unknown status (VA-R07)", async () => {
    const now = Date.parse("2026-12-08T06:00:00.000Z");

    // Failure mode 2a: crash during store.saveReceipt rolls back so retry succeeds instead of CONFIRMATION_NOT_ARMED.
    const storeA = new InMemoryVoiceConfirmationSlotStore();
    storeA.seedSession("vs-c6a", 1);
    storeA.seedProposal(
      "vs-c6a",
      makeProposal("create_booking"),
      "2026-12-08T06:10:00.000Z",
    );
    storeA.seedUtteranceEvidence(makeUtteranceEvidence("vs-c6a"));
    const saveReceiptSpy = vi
      .spyOn(storeA, "saveReceipt")
      .mockRejectedValueOnce(
        new Error("simulated crash before receipt persisted"),
      );

    const portA = createVoiceConfirmationPort({
      store: storeA,
      now: () => now,
    });
    const ctxA = makeCtx("vs-c6a");
    const presentA = await portA.presentConfirmation(
      { proposal_ref: "prop_create_booking_1" },
      ctxA,
    );
    await portA.markPlaybackCompleted({
      voiceSessionId: "vs-c6a",
      proposalRef: "prop_create_booking_1",
      readbackPlaybackId: String(presentA.data.readback_playback_id),
      playbackGeneration: 1,
      armedAfterPlaybackSeq: 5,
    });

    const { handler: handlerA, spy: spyA } =
      makeEffectHandler("create_booking");
    await expect(
      portA.respondToConfirmation(
        { proposal_ref: "prop_create_booking_1", decision: "confirm" },
        ctxA,
        handlerA,
      ),
    ).rejects.toThrow("simulated crash before receipt persisted");

    // Must not be stuck consumed-with-no-receipt.
    expect(
      (await storeA.getSlotByProposal("vs-c6a", "prop_create_booking_1"))
        ?.state,
    ).toBe("armed");
    expect(
      (await storeA.getProposal("vs-c6a", "prop_create_booking_1"))?.status,
    ).toBe("awaiting_confirmation");

    // Retry persists receipt + consumes atomically.
    const retryA = await portA.respondToConfirmation(
      { proposal_ref: "prop_create_booking_1", decision: "confirm" },
      ctxA,
      handlerA,
    );
    expect(retryA.outcome).toBe("ok");
    expect(retryA.data.status).toBe("accepted");
    expect(saveReceiptSpy).toHaveBeenCalledTimes(2);
    expect(spyA).toHaveBeenCalledTimes(2);

    // Failure mode 2b: orphaned consumed slot with NO local receipt in store.
    // Without durable receipt yet, must return explicit recoverable unknown/OPERATION_PENDING, NOT CONFIRMATION_NOT_ARMED.
    const durableReceipts = new Map<string, Record<string, unknown>>();
    const fakeExecutor: VoiceQueryExecutor = {
      async query(sql, values = []) {
        if (
          sql.includes("FROM voice.intent AS i") &&
          sql.includes("i.operation_ref = $2")
        ) {
          const row = durableReceipts.get(
            `${String(values[0])}:${String(values[1])}`,
          );
          return {
            command: "SELECT",
            rowCount: row ? 1 : 0,
            oid: 0,
            fields: [],
            rows: (row ? [row] : []) as never[],
          };
        }
        return {
          command: "SELECT",
          rowCount: 0,
          oid: 0,
          fields: [],
          rows: [] as never[],
        };
      },
    };
    const fakeRepo = new VoiceBookingRepository({
      isEnabled: () => true,
      query: fakeExecutor.query.bind(fakeExecutor),
      connect: async () => ({
        query: fakeExecutor.query.bind(fakeExecutor),
        release: () => {},
      }),
    } as never);
    const statePersistence = createVoiceStatePersistencePort(fakeRepo);

    const storeB = new InMemoryVoiceConfirmationSlotStore();
    storeB.seedSession("vs-c6b", 1);
    storeB.seedProposal(
      "vs-c6b",
      makeProposal("create_booking"),
      "2026-12-08T06:10:00.000Z",
    );
    storeB.seedUtteranceEvidence(makeUtteranceEvidence("vs-c6b"));

    const portB = createVoiceConfirmationPort({
      store: storeB,
      statePersistence,
      now: () => now,
    });
    const ctxB = makeCtx("vs-c6b");
    const presentB = await portB.presentConfirmation(
      { proposal_ref: "prop_create_booking_1" },
      ctxB,
    );
    const armedB = await portB.markPlaybackCompleted({
      voiceSessionId: "vs-c6b",
      proposalRef: "prop_create_booking_1",
      readbackPlaybackId: String(presentB.data.readback_playback_id),
      playbackGeneration: 1,
      armedAfterPlaybackSeq: 5,
    });

    // Simulate pre-existing crash state: slot consumed durably, local receipt missing.
    await storeB.saveSlot({ ...armedB, state: "consumed" });
    await storeB.markProposalStatus(
      "vs-c6b",
      "prop_create_booking_1",
      "consumed",
    );

    const { handler: handlerB, spy: spyB } =
      makeEffectHandler("create_booking");
    const unknownRes = await portB.respondToConfirmation(
      { proposal_ref: "prop_create_booking_1", decision: "confirm" },
      ctxB,
      handlerB,
    );
    expect(voiceToolExecutionResultSchema.safeParse(unknownRes).success).toBe(
      true,
    );
    expect(unknownRes.outcome).toBe("pending");
    expect(unknownRes.error_code).toBe("OPERATION_PENDING");
    expect(unknownRes.retryable).toBe(true);
    expect(unknownRes.suggested_next_actions).toContain("get_operation_status");
    expect(unknownRes.data.status).toBe("unknown");
    expect(spyB).not.toHaveBeenCalled();

    // Once durable receipt is visible via VoiceStatePersistencePort (VCS-STATE-001),
    // replay recovers the authoritative receipt without re-executing the effect handler.
    durableReceipts.set("vs-c6b:op_create_booking_1", {
      intent_id: "intent-c6b",
      task_ref: "task-1",
      operation_ref: "op_create_booking_1",
      action: "create_owned_order",
      effect: "create_booking",
      target_resource_type: "order",
      target_resource_ref: "ORD-RECOVERED-1",
      bound_order_id: "ORD-RECOVERED-1",
      intent_status: "committed",
      intent_updated_at: "2026-12-08T06:00:08.000Z",
      command_id: "cmd-c6b",
      brand_id: "brand-1",
      call_id: "call-c6b",
      receipt_status: "succeeded",
      order_id: "ORD-RECOVERED-1",
      result_version: 1,
      error_code: null,
      receipt_updated_at: "2026-12-08T06:00:08.000Z",
    });

    const recoveredRes = await portB.respondToConfirmation(
      { proposal_ref: "prop_create_booking_1", decision: "confirm" },
      ctxB,
      handlerB,
    );
    expect(recoveredRes.outcome).toBe("ok");
    expect(recoveredRes.data.status).toBe("accepted");
    expect(recoveredRes.data.idempotent_replay).toBe(true);
    expect(
      (recoveredRes.data.receipt as VoiceOperationReceiptView).resourceRef,
    ).toBe("ORD-RECOVERED-1");
    expect(spyB).not.toHaveBeenCalled();
  });

  it("recovers committed durable receipt when executeConfirmedEffect commits to VoiceStatePersistencePort before saveReceipt crashes (VA-R07)", async () => {
    const now = Date.parse("2026-12-08T06:00:00.000Z");
    const durableReceipts = new Map<string, Record<string, unknown>>();
    const fakeExecutor: VoiceQueryExecutor = {
      async query(sql, values = []) {
        if (
          sql.includes("FROM voice.intent AS i") &&
          sql.includes("i.operation_ref = $2")
        ) {
          const row = durableReceipts.get(
            `${String(values[0])}:${String(values[1])}`,
          );
          return {
            command: "SELECT",
            rowCount: row ? 1 : 0,
            oid: 0,
            fields: [],
            rows: (row ? [row] : []) as never[],
          };
        }
        return {
          command: "SELECT",
          rowCount: 0,
          oid: 0,
          fields: [],
          rows: [] as never[],
        };
      },
    };
    const fakeRepo = new VoiceBookingRepository({
      isEnabled: () => true,
      query: fakeExecutor.query.bind(fakeExecutor),
      connect: async () => ({
        query: fakeExecutor.query.bind(fakeExecutor),
        release: () => {},
      }),
    } as never);
    const statePersistence = createVoiceStatePersistencePort(fakeRepo);

    const store = new InMemoryVoiceConfirmationSlotStore();
    store.seedSession("vs-c7", 1);
    store.seedProposal(
      "vs-c7",
      makeProposal("create_booking"),
      "2026-12-08T06:10:00.000Z",
    );
    store.seedUtteranceEvidence(makeUtteranceEvidence("vs-c7"));
    vi.spyOn(store, "saveReceipt").mockRejectedValueOnce(
      new Error("local receipt store crash"),
    );

    const port = createVoiceConfirmationPort({
      store,
      statePersistence,
      now: () => now,
    });
    const ctx = makeCtx("vs-c7");
    const present = await port.presentConfirmation(
      { proposal_ref: "prop_create_booking_1" },
      ctx,
    );
    await port.markPlaybackCompleted({
      voiceSessionId: "vs-c7",
      proposalRef: "prop_create_booking_1",
      readbackPlaybackId: String(present.data.readback_playback_id),
      playbackGeneration: 1,
      armedAfterPlaybackSeq: 5,
    });

    const executeSpy = vi.fn(
      async ({ proposal }): Promise<VoiceOperationReceiptView> => {
        durableReceipts.set("vs-c7:op_create_booking_1", {
          intent_id: "intent-c7",
          task_ref: proposal.taskRef,
          operation_ref: proposal.operationRef,
          action: "create_owned_order",
          effect: "create_booking",
          target_resource_type: "order",
          target_resource_ref: "ORD-777",
          bound_order_id: "ORD-777",
          intent_status: "committed",
          intent_updated_at: "2026-12-08T06:00:08.000Z",
          command_id: "cmd-c7",
          brand_id: "brand-1",
          call_id: "call-c7",
          receipt_status: "succeeded",
          order_id: "ORD-777",
          result_version: 1,
          error_code: null,
          receipt_updated_at: "2026-12-08T06:00:08.000Z",
        });
        return {
          operationRef: proposal.operationRef,
          taskRef: proposal.taskRef,
          actionKey: "brand-1:call-c7:intent-c7:create_owned_order",
          effect: "create_booking",
          state: "succeeded",
          receiptVersion: 1,
          resourceType: "order",
          resourceRef: "ORD-777",
          updatedAt: "2026-12-08T06:00:08.000Z",
        };
      },
    );
    const handler: VoiceConfirmationEffectHandler = {
      effect: "create_booking",
      executeConfirmedEffect: executeSpy,
    };

    const res = await port.respondToConfirmation(
      { proposal_ref: "prop_create_booking_1", decision: "confirm" },
      ctx,
      handler,
    );
    expect(res.outcome).toBe("ok");
    expect(res.data.status).toBe("accepted");
    expect((res.data.receipt as VoiceOperationReceiptView).resourceRef).toBe(
      "ORD-777",
    );
    expect(executeSpy).toHaveBeenCalledTimes(1);

    // Subsequent retry returns idempotent replay with zero double execution.
    const replay = await port.respondToConfirmation(
      { proposal_ref: "prop_create_booking_1", decision: "confirm" },
      ctx,
      handler,
    );
    expect(replay.outcome).toBe("ok");
    expect(replay.data.idempotent_replay).toBe(true);
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  it("formal VoiceConfirmationService.respondToProposalConfirmation rolls back atomically on onConfirmed throw and recovers receipt on replay (VA-C09, VA-R07)", async () => {
    let confirmationState = "awaiting_answer";
    let proposalStatus = "awaiting_confirmation";
    let activeConfirmationId: string | null = "conf-sql-1";
    let txConfirmationState = confirmationState;
    let txProposalStatus = proposalStatus;
    let txActiveConfirmationId: string | null = activeConfirmationId;
    let receiptCommitted = false;
    const txEvents: string[] = [];

    let playbackMeta = { playbackSequence: 0, playbackGeneration: 0 };
    const client = {
      async query(sql: string, values: readonly unknown[] = []) {
        if (
          sql.includes("UPDATE voice.confirmation") &&
          sql.includes("awaiting_answer")
        ) {
          playbackMeta = {
            playbackSequence: Number(values[2]),
            playbackGeneration: Number(values[3]),
          };
          txConfirmationState = "awaiting_answer";
          return {
            command: "UPDATE",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [{ confirmation_id: "conf-sql-1" }],
          };
        }
        const trimmed = sql.trim();
        if (trimmed === "BEGIN") {
          txEvents.push("BEGIN");
          txConfirmationState = confirmationState;
          txProposalStatus = proposalStatus;
          txActiveConfirmationId = activeConfirmationId;
          return {
            command: "BEGIN",
            rowCount: 0,
            oid: 0,
            fields: [],
            rows: [],
          };
        }
        if (trimmed === "COMMIT") {
          txEvents.push("COMMIT");
          confirmationState = txConfirmationState;
          proposalStatus = txProposalStatus;
          activeConfirmationId = txActiveConfirmationId;
          return {
            command: "COMMIT",
            rowCount: 0,
            oid: 0,
            fields: [],
            rows: [],
          };
        }
        if (trimmed === "ROLLBACK") {
          txEvents.push("ROLLBACK");
          return {
            command: "ROLLBACK",
            rowCount: 0,
            oid: 0,
            fields: [],
            rows: [],
          };
        }
        if (
          sql.includes(
            "FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
          )
        ) {
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [{ voice_session_id: values[0] }],
          };
        }
        if (sql.includes("FROM voice.session WHERE voice_session_id = $1")) {
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [
              {
                voice_session_id: "vs-sql-1",
                call_id: "call-sql-1",
                provider_account_id: "acct-1",
                resource_scope_id: "scope-1",
                control_owner: "ai",
                dialog_state: "confirming",
                media_state: "active",
                confirmation_state: txConfirmationState,
                commit_status: "none",
                conversation_mode: "active",
                active_confirmation_id: txActiveConfirmationId,
                session_version: 2,
                lease_epoch: 1,
                input_epoch: 1,
                last_resolved_input_epoch: 1,
                last_applied_control_sequence: 10,
                pending_input: false,
                created_at: "2026-12-08T06:00:00.000Z",
                updated_at: "2026-12-08T06:00:00.000Z",
              },
            ],
          };
        }
        if (sql.includes("FROM voice.proposal WHERE proposal_ref = $1")) {
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [
              {
                proposal_id: "prop-id-sql-1",
                proposal_ref: "prop-sql-1",
                voice_session_id: "vs-sql-1",
                intent_id: "intent-sql-1",
                task_ref: "task-sql-1",
                operation_ref: "op-sql-1",
                proposal_version: 1,
                effect: "change_booking",
                resource_refs: ["ORD-1"],
                payload: {},
                payload_hash: "a".repeat(64),
                resource_versions: { "ORD-1": "3" },
                policy_version: "v2026.12.07",
                identity_grant_ref: null,
                location_evidence_refs: [],
                amount_minor: null,
                currency: null,
                amount_basis: null,
                authoritative_readback: "請確認變更訂單 ORD-1",
                readback_version: "v1",
                confirmation_purpose: "change_booking",
                status: txProposalStatus,
                expires_at: "2099-12-08T06:10:00.000Z",
                created_at: "2026-12-08T06:00:00.000Z",
                updated_at: "2026-12-08T06:00:00.000Z",
              },
            ],
          };
        }
        if (
          sql.includes("FROM voice.intent AS i") &&
          sql.includes("i.operation_ref = $2")
        ) {
          return {
            command: "SELECT",
            rowCount: receiptCommitted ? 1 : 0,
            oid: 0,
            fields: [],
            rows: receiptCommitted
              ? [
                  {
                    intent_id: "intent-sql-1",
                    task_ref: "task-sql-1",
                    operation_ref: "op-sql-1",
                    action: "change_booking",
                    effect: "change_booking",
                    target_resource_type: "order",
                    target_resource_ref: "ORD-1",
                    bound_order_id: "ORD-1",
                    intent_status: "committed",
                    intent_updated_at: "2026-12-08T06:00:05.000Z",
                    command_id: "cmd-sql-1",
                    brand_id: "brand-1",
                    call_id: "call-sql-1",
                    receipt_status: "succeeded",
                    order_id: "ORD-1",
                    result_version: 2,
                    error_code: null,
                    receipt_updated_at: "2026-12-08T06:00:05.000Z",
                  },
                ]
              : [],
          };
        }
        if (
          sql.includes("FROM voice.confirmation") &&
          sql.includes(
            "state IN ('readback_playing', 'awaiting_answer', 'accepted')",
          )
        ) {
          if (
            !["readback_playing", "awaiting_answer", "accepted"].includes(
              txConfirmationState,
            )
          ) {
            return {
              command: "SELECT",
              rowCount: 0,
              oid: 0,
              fields: [],
              rows: [],
            };
          }
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [
              {
                confirmation_id: "conf-sql-1",
                voice_session_id: "vs-sql-1",
                intent_id: "intent-sql-1",
                draft_version: 0,
                action: "change_booking",
                confirmation_method: "speech_llm",
                snapshot_hash: "a".repeat(64),
                readback_playback_id: "pb-sql-1",
                input_epoch: 1,
                media_epoch: 0,
                control_sequence: 10,
                lease_epoch: 1,
                evidence: { armedAtInputEpoch: 0 },
                state: txConfirmationState,
                expires_at: "2099-12-08T06:10:00.000Z",
                proposal_id: "prop-id-sql-1",
                confirmation_purpose: "change_booking",
                playback_generation: playbackMeta.playbackGeneration,
                armed_after_playback_seq: playbackMeta.playbackSequence,
                created_at: "2026-12-08T06:00:00.000Z",
              },
            ],
          };
        }
        if (
          sql.includes("SELECT confirmation_id") &&
          sql.includes("FROM voice.confirmation") &&
          sql.includes("proposal_id = $2")
        ) {
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [{ confirmation_id: "conf-sql-1" }],
          };
        }
        if (
          sql.includes("UPDATE voice.confirmation") &&
          sql.includes("SET state = 'consumed'")
        ) {
          txConfirmationState = "consumed";
          return {
            command: "UPDATE",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [],
          };
        }
        if (sql.includes("UPDATE voice.proposal SET status = $2")) {
          txProposalStatus = String(values[1]);
          return {
            command: "UPDATE",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [],
          };
        }
        if (
          sql.includes("UPDATE voice.session") &&
          sql.includes("confirmation_state = 'consumed'")
        ) {
          txActiveConfirmationId = null;
          return {
            command: "UPDATE",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [],
          };
        }
        return { command: "SELECT", rowCount: 0, oid: 0, fields: [], rows: [] };
      },
      release: () => {},
    };

    const repository = new VoiceBookingRepository({
      isEnabled: () => true,
      query: client.query.bind(client),
      connect: async () => client,
    } as never);
    const service = new VoiceConfirmationService(
      repository,
      {} as never,
      {} as never,
    );

    const callerEvidence = await captureR03CallerEvidence(
      "vs-sql-1",
      "conf-sql-1",
      (meta) =>
        service.markProposalReadbackCompleted({
          voiceSessionId: "vs-sql-1",
          confirmationId: "conf-sql-1",
          ...meta,
        }),
    );
    txEvents.length = 0;
    const trustedContext = {
      ...makeCtx("vs-sql-1").trusted,
      ...callerEvidence,
    };

    // 1. onConfirmed throws (VA-C09 version conflict) -> SQL ROLLBACK restores awaiting_answer / awaiting_confirmation.
    await expect(
      service.respondToProposalConfirmation({
        voiceSessionId: "vs-sql-1",
        proposalRef: "prop-sql-1",
        decision: "confirm",
        trustedContext,
        onConfirmed: async () => {
          throw new ApiRequestError(
            409,
            "ORDER_VERSION_CHANGED",
            "Version conflict",
          );
        },
      }),
    ).rejects.toMatchObject({ code: "ORDER_VERSION_CHANGED" });
    expect(txEvents).toEqual(["BEGIN", "ROLLBACK"]);
    expect(confirmationState).toBe("awaiting_answer");
    expect(proposalStatus).toBe("awaiting_confirmation");
    expect(activeConfirmationId).toBe("conf-sql-1");

    // 2. Retry succeeds and commits atomically inside one SQL transaction.
    const onConfirmedSpy = vi.fn(async () => {
      receiptCommitted = true;
      return { orderId: "ORD-1" };
    });
    const accepted = await service.respondToProposalConfirmation({
      voiceSessionId: "vs-sql-1",
      proposalRef: "prop-sql-1",
      decision: "confirm",
      trustedContext,
      onConfirmed: onConfirmedSpy,
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(accepted.status).toBe("accepted");
      expect(accepted.executionResult).toEqual({ orderId: "ORD-1" });
    }
    expect(txEvents).toEqual(["BEGIN", "ROLLBACK", "BEGIN", "COMMIT"]);
    expect(confirmationState).toBe("consumed");
    expect(proposalStatus).toBe("consumed");
    expect(onConfirmedSpy).toHaveBeenCalledTimes(1);

    // 3. Replaying confirm recovers existing durable receipt without re-running onConfirmed.
    const replay = await service.respondToProposalConfirmation({
      voiceSessionId: "vs-sql-1",
      proposalRef: "prop-sql-1",
      decision: "confirm",
      trustedContext,
      onConfirmed: onConfirmedSpy,
    });
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      expect(replay.status).toBe("accepted");
      expect(replay.confirmationId).toBe("conf-sql-1");
    }
    expect(onConfirmedSpy).toHaveBeenCalledTimes(1);
  });
});
