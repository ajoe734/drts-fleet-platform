import { setTimeout as delay } from "node:timers/promises";
import type {
  PbxGateway,
  PbxHandoffCallbackConsent,
  PbxHandoffCallbackPrompt,
} from "../pbx/pbx-gateway";
import {
  type PbxDialFailure,
  type PbxHandoffReservation,
  VoiceApiError,
  type VoiceApiClient,
} from "../server/voice-api-client";

type HandoffGateway = Pick<
  PbxGateway,
  | "on"
  | "off"
  | "fencePendingHumanHandoff"
  | "recoverDetachedPbxHandoff"
  | "bindPbxCarrierRecovery"
  | "reserveAndDialHumanHandoff"
  | "prepareHumanHandoffMedia"
  | "completeReservedHumanHandoff"
  | "activateHumanHandoffMedia"
  | "discardHumanHandoffLeg"
  | "collectHandoffCallbackConsent"
> &
  Partial<
    Pick<
      PbxGateway,
      | "rebindReservedHumanHandoff"
      | "reopenWaitingCallAudio"
      | "retireHumanHandoffLeg"
    >
  >;
type HandoffApi = Pick<
  VoiceApiClient,
  "getSession" | "issueCapability" | "reportPbxDialFailure"
> &
  Partial<
    Pick<VoiceApiClient, "beginPbxHandoffTakeover" | "recordPbxMediaAck">
  >;

export interface PbxHandoffCallbackPort {
  getPrompt(
    reservation: PbxHandoffReservation,
    coordinatorToken: string,
    signal: AbortSignal,
  ): Promise<PbxHandoffCallbackPrompt | null>;
  submitConsent(
    reservation: PbxHandoffReservation,
    coordinatorToken: string,
    consent: PbxHandoffCallbackConsent,
    signal: AbortSignal,
  ): Promise<void>;
}

/** The API read this attempt and it is over, unlike a reply that got lost. */
const REFUSED_REPORTS = new Set([
  "VOICE_SESSION_NOT_OWNER",
  "VOICE_HANDOFF_IDENTITY_MISMATCH",
  "VOICE_HANDOFF_INVALID_STATE",
]);

interface AttachedCall {
  attached: boolean;
  ready: boolean;
  run?: AbortController;
}

async function processHandoff(
  gateway: HandoffGateway,
  api: HandoffApi,
  voiceSessionId: string,
  signal: AbortSignal,
  callback?: PbxHandoffCallbackPort,
): Promise<"wait" | "finished"> {
  const { session } = await api.getSession(
    voiceSessionId,
    AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
  );
  if (
    session.voiceSessionId !== voiceSessionId ||
    session.mediaState === "ended" ||
    session.dialogState === "closed" ||
    signal.aborted
  )
    return "finished";

  const currentBinding = {
    voiceSessionId,
    resourceScopeId: session.resourceScopeId,
    routeProfileVersion: session.routeProfileVersion,
  };
  const capabilityFor = (leaseEpoch: number) =>
    api.issueCapability(
      { ...currentBinding, leaseEpoch, scopes: ["session_execute"] },
      AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
    );
  if (session.controlOwner === "human") {
    if (
      session.mediaState !== "active" ||
      session.dialogState !== "human_controlled"
    )
      return "wait";
    if (!gateway.fencePendingHumanHandoff(voiceSessionId)) return "wait";
    const human = await capabilityFor(session.leaseEpoch);
    return gateway.recoverDetachedPbxHandoff(
      voiceSessionId,
      {
        capabilityToken: human.token,
        leaseEpoch: session.leaseEpoch,
        state: "connected",
      },
      signal,
    );
  }
  const isWaitingHandoff = session.dialogState === "handoff_wait";
  if (
    session.mediaState !== "active" ||
    (!isWaitingHandoff &&
      session.dialogState !== "handoff_pending" &&
      session.dialogState !== "connecting") ||
    (!isWaitingHandoff &&
      session.controlOwner !== "coordinator" &&
      session.controlOwner !== "handoff")
  )
    return "wait";
  // In handoff_wait, AI stays active and un-fenced while queuing/ringing;
  // only legacy handoff_pending / connecting fences immediately.
  if (!isWaitingHandoff && !gateway.fencePendingHumanHandoff(voiceSessionId))
    return "wait";
  // The API returned a failed takeover to the AI. Its audio opens again once
  // no phone of that attempt is left.
  if (
    isWaitingHandoff &&
    (await gateway.reopenWaitingCallAudio?.(voiceSessionId)) === false
  )
    return "wait";

  const coordinator = await capabilityFor(session.leaseEpoch);
  await gateway.bindPbxCarrierRecovery(
    voiceSessionId,
    coordinator.token,
    signal,
  );
  const reportFailure = async (
    reservation: PbxHandoffReservation,
    reason: PbxDialFailure,
    capabilityToken: string = coordinator.token,
  ) => {
    let unanswered = false;
    for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
      try {
        const receipt = await api.reportPbxDialFailure(
          reservation,
          capabilityToken,
          reason,
          AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
        );
        if (receipt.status === "unanswered") {
          unanswered = true;
          break;
        }
      } catch (error) {
        // The same exact attempt and outcome can be retried after a lost reply.
        if (error instanceof VoiceApiError && REFUSED_REPORTS.has(error.code))
          break;
      }
    }
    if (signal.aborted) return "finished" as const;
    // The caller may have withdrawn and can ask again: keep looking.
    if (!unanswered) return "wait" as const;
    if (!callback || (reason !== "busy" && reason !== "no_answer"))
      return "wait" as const;
    return await promptForCallback(
      gateway,
      callback,
      reservation,
      capabilityToken,
      signal,
    );
  };
  const outcome = await gateway.reserveAndDialHumanHandoff(
    voiceSessionId,
    { capabilityToken: coordinator.token, leaseEpoch: session.leaseEpoch },
    signal,
  );
  if (outcome.status === "unassigned") {
    return gateway.recoverDetachedPbxHandoff(
      voiceSessionId,
      {
        capabilityToken: coordinator.token,
        leaseEpoch: session.leaseEpoch,
        state: "pending",
      },
      signal,
    );
  }
  if (outcome.status === "withdrawn") return "wait";
  if (outcome.status !== "answered") {
    if (!outcome.reservation || outcome.status === "dial_in_progress")
      return "wait";
    if (outcome.status === "caller_ended") return "finished";
    return reportFailure(outcome.reservation, outcome.status);
  }
  const { leg, reservation } = outcome;
  let forwarding = false;
  try {
    if (!reservation) return "finished";
    let activeCoordinator = coordinator;
    let activeReservation = reservation;
    if (isWaitingHandoff) {
      const takeover = await api.beginPbxHandoffTakeover?.(
        voiceSessionId,
        reservation.handoffId,
        coordinator.token,
        { agentId: reservation.agentId },
        signal,
      );
      const isPositiveSafeInt = (value: unknown): value is number =>
        typeof value === "number" && Number.isSafeInteger(value) && value > 0;
      const reboundLeaseEpoch = isPositiveSafeInt(takeover?.reboundLeaseEpoch)
        ? takeover.reboundLeaseEpoch
        : isPositiveSafeInt(takeover?.session?.leaseEpoch)
          ? takeover.session.leaseEpoch
          : isPositiveSafeInt(takeover?.handoff?.reboundLeaseEpoch)
            ? takeover.handoff.reboundLeaseEpoch
            : session.leaseEpoch;
      const nextSessionVersion = isPositiveSafeInt(
        takeover?.session?.sessionVersion,
      )
        ? takeover.session.sessionVersion
        : reservation.expectedSessionVersion;
      const nextBridgeAttempt = isPositiveSafeInt(
        takeover?.handoff?.bridgeAttempts,
      )
        ? takeover.handoff.bridgeAttempts
        : reservation.expectedBridgeAttempt;
      activeReservation =
        gateway.rebindReservedHumanHandoff?.(leg, {
          leaseEpoch: reboundLeaseEpoch,
          expectedSessionVersion: nextSessionVersion,
          expectedBridgeAttempt: nextBridgeAttempt,
        }) ?? {
          ...reservation,
          leaseEpoch: reboundLeaseEpoch,
          expectedSessionVersion: nextSessionVersion,
          expectedBridgeAttempt: nextBridgeAttempt,
        };
      if (reboundLeaseEpoch !== session.leaseEpoch) {
        activeCoordinator = await capabilityFor(reboundLeaseEpoch);
        await gateway.bindPbxCarrierRecovery(
          voiceSessionId,
          activeCoordinator.token,
          signal,
        );
      }
      if (!gateway.fencePendingHumanHandoff(voiceSessionId)) return "wait";
    }
    const prepared = await gateway.prepareHumanHandoffMedia(leg, signal);
    if (signal.aborted) return "finished";
    if (!prepared) {
      // This report returns the caller to the AI: the phone must have gone.
      // Otherwise the next poll retires the recorded channel.
      if ((await gateway.retireHumanHandoffLeg?.(leg)) === false) return "wait";
      return await reportFailure(
        activeReservation,
        "setup_failed",
        activeCoordinator.token,
      );
    }
    const completion = await gateway.completeReservedHumanHandoff(
      leg,
      prepared,
      activeCoordinator.token,
      signal,
    );
    if (signal.aborted) return "finished";
    if (!completion) return "wait";
    const human = await capabilityFor(completion.leaseEpoch);
    forwarding = Boolean(
      await gateway.activateHumanHandoffMedia(
        leg,
        prepared,
        {
          handoffId: activeReservation.handoffId,
          agentId: activeReservation.agentId,
          expectedBridgeAttempt: activeReservation.expectedBridgeAttempt,
          capabilityToken: human.token,
        },
        signal,
      ),
    );
    if (forwarding) {
      await api.recordPbxMediaAck?.(
        voiceSessionId,
        activeReservation.handoffId,
        human.token,
        { mediaAckVersion: 1 },
        signal,
      );
    }
    return forwarding ? "finished" : "wait";
  } finally {
    if (!forwarding) await gateway.discardHumanHandoffLeg(leg);
  }
}

async function promptForCallback(
  gateway: HandoffGateway,
  callback: PbxHandoffCallbackPort,
  reservation: PbxHandoffReservation,
  coordinatorToken: string,
  signal: AbortSignal,
): Promise<"wait" | "finished"> {
  const offerDeadline = AbortSignal.any([signal, AbortSignal.timeout(6_000)]);
  let prompt: PbxHandoffCallbackPrompt | null = null;
  for (let attempt = 0; attempt < 3 && !offerDeadline.aborted; attempt++) {
    try {
      prompt = await callback.getPrompt(
        reservation,
        coordinatorToken,
        AbortSignal.any([offerDeadline, AbortSignal.timeout(2_000)]),
      );
      break;
    } catch {
      // A lost response may already have created this exact offer.
    }
  }
  if (!prompt || offerDeadline.aborted) return "wait";
  const consent = await gateway.collectHandoffCallbackConsent(
    reservation,
    prompt,
    signal,
  );
  if (!consent || signal.aborted) return "wait";
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  let submitted = false;
  for (let attempt = 0; attempt < 3 && !deadline.aborted; attempt++) {
    try {
      await callback.submitConsent(
        reservation,
        coordinatorToken,
        consent,
        AbortSignal.any([deadline, AbortSignal.timeout(2_500)]),
      );
      submitted = true;
      break;
    } catch {
      // The callback API must replay the same proof if its first reply was lost.
    }
  }
  // All 3 attempts can fail on a transient API error or a concurrent
  // operator takeover (409); the carrier call may still be live, so the
  // worker must keep polling rather than exit the loop permanently.
  return submitted ? "finished" : "wait";
}

/** Start one bounded polling loop per admitted media attachment. The API
 * reservation decides when an authenticated operator has claimed the call. */
export function attachPbxHandoffWorker(
  gateway: HandoffGateway,
  api: HandoffApi,
  callback?: PbxHandoffCallbackPort,
) {
  const calls = new Map<string, AttachedCall>();

  async function run(sessionId: string, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        if (
          (await processHandoff(gateway, api, sessionId, signal, callback)) ===
          "finished"
        )
          return;
      } catch {
        // Keep the loop available for a current, authenticated readback.
      }
      await delay(3_000, undefined, { signal, ref: false }).catch(
        () => undefined,
      );
    }
  }

  function mark(
    sessionId: string | undefined,
    event: "attached" | "ready",
  ): void {
    if (!sessionId) return;
    const call = calls.get(sessionId) ?? { attached: false, ready: false };
    calls.set(sessionId, call);
    call[event] = true;
    if (!call.attached || !call.ready || call.run) return;
    call.run = new AbortController();
    void run(sessionId, call.run.signal);
  }
  const attached = ({ sessionId }: { sessionId?: string }) =>
    mark(sessionId, "attached");
  const ready = ({ sessionId }: { sessionId: string }) =>
    mark(sessionId, "ready");
  const ended = ({ sessionId }: { sessionId?: string }) => {
    if (!sessionId) return;
    calls.get(sessionId)?.run?.abort();
    calls.delete(sessionId);
  };
  const resume = ({ sessionId }: { sessionId: string }) => {
    const call = calls.get(sessionId);
    if (!call) return;
    call.run?.abort();
    delete call.run;
    mark(sessionId, "attached");
  };
  gateway.on("call.media_attached", attached);
  gateway.on("media.ready", ready);
  const queueEvents = [
    "handoff.redispatched",
    "handoff.attempt_retired",
    "handoff.recovery_needed",
  ];
  for (const event of queueEvents) gateway.on(event, resume);
  for (const event of ["call.ended", "call.rejected", "media.closed"])
    gateway.on(event, ended);

  return () => {
    gateway.off("call.media_attached", attached);
    gateway.off("media.ready", ready);
    for (const event of queueEvents) gateway.off(event, resume);
    for (const event of ["call.ended", "call.rejected", "media.closed"])
      gateway.off(event, ended);
    for (const call of calls.values()) call.run?.abort();
    calls.clear();
  };
}
