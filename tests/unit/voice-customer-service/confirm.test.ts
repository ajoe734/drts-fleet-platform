import type {
  PreparedProposal,
  VoiceOperationReceiptView,
  VoiceProposalEffect,
  VoiceUtteranceEvidence,
} from "@drts/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  InMemoryVoiceConfirmationSlotStore,
  createVoiceConfirmationPort,
} from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import type {
  VoiceConfirmationEffectHandler,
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

function makeEffectHandler(
  effect: VoiceProposalEffect = "create_booking",
): { handler: VoiceConfirmationEffectHandler; spy: ReturnType<typeof vi.fn> } {
  const spy = vi.fn(async ({ proposal }): Promise<VoiceOperationReceiptView> => ({
    operationRef: proposal.operationRef,
    taskRef: proposal.taskRef,
    actionKey: `act_${proposal.operationRef}`,
    effect,
    state: "succeeded",
    receiptVersion: 1,
    resourceType: effect === "schedule_callback" ? "callback" : "order",
    resourceRef: "RES-101",
    updatedAt: "2026-12-08T06:00:06.000Z",
  }));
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
    store.seedProposal("vs-c1", makeProposal("create_booking"), "2026-12-08T06:10:00.000Z");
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
    store.seedProposal("vs-c2", makeProposal("submit_refund_review", "2026-12-08T06:02:00.000Z"), "2026-12-08T06:02:00.000Z");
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

    const { handler: refundHandler, spy } = makeEffectHandler("submit_refund_review");
    const { handler: wrongPurposeHandler } = makeEffectHandler("create_booking");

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
    store.seedProposal("vs-c3", makeProposal("change_booking"), "2026-12-08T06:10:00.000Z");
    store.seedProposal("vs-c3", makeProposal("schedule_callback"), "2026-12-08T06:10:00.000Z");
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
});
