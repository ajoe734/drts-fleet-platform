import type {
  VoiceRecordingContinuationEvent,
  VoiceRecordingFinalization,
} from "@drts/contracts";
import { validateFinalRecordingResult } from "./voice-media-recording.adapter";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import {
  VoiceBookingRepository,
  type VoiceConfirmationRecord,
  type VoiceSessionRecord,
  type VoiceSessionEventRecord,
} from "./voice-booking.repository";
import {
  CheckpointJournalError,
  VoiceCheckpointRepository,
} from "./voice-checkpoint.repository";
import { VoiceCapabilityGuard } from "../../common/auth";
import { assertVoiceCapabilityScope } from "../../common/auth/voice-capability.service";
import { DEFAULT_VOICE_POLICY_VERSION } from "./voice-policy.service";

export interface EvidenceBinding {
  scope: {
    brandId: string;
    callId: string;
    recordingId: string;
    legId: string;
  };
  snapshotHash: string;
  readbackPlaybackId: string;
  mediaEpoch: number;
}

export interface EvidenceManifestRef {
  objectKey: string;
  objectVersion: string;
  checksum: string;
  byteLength: number;
  durableAt: string;
}

export const PBX_RECORDING_EVIDENCE_SOURCE = "voice_pbx_recording";
export const PBX_RECORDING_NOTICE = "recording_notice_delivered";
export const PBX_RECORDING_CONSENT = "recording_consent_received";

export function isPbxRecordingConsentEvent(eventType: string): boolean {
  return (
    eventType === PBX_RECORDING_NOTICE || eventType === PBX_RECORDING_CONSENT
  );
}
export const PBX_RECORDING_EVIDENCE_TYPES: ReadonlySet<string> = new Set([
  PBX_RECORDING_NOTICE,
  PBX_RECORDING_CONSENT,
  "recording_disclosure_completed",
  "recording_correction_completed",
  "playback_completed",
  "dtmf",
  "asr_final",
]);

export const VOICE_EVIDENCE_ACCESS = Symbol("VOICE_EVIDENCE_ACCESS");
export const VOICE_EVIDENCE_READER = Symbol("VOICE_EVIDENCE_READER");
export const VOICE_COMMAND_CHECKPOINT_ACCESS = Symbol(
  "VOICE_COMMAND_CHECKPOINT_ACCESS",
);
export const VOICE_MEDIA_RECORDING_ADAPTER = Symbol(
  "VOICE_MEDIA_RECORDING_ADAPTER",
);

export interface FinalizeRecordingParams {
  scope: {
    brandId: string;
    callId: string;
    recordingId: string;
    legId?: string | null | undefined;
  };
  voiceSessionId?: string | null | undefined;
  credential?: string | undefined;
  linkedOrderId?: string | null | undefined;
}

export interface FinalizeRecordingResult extends VoiceRecordingFinalization {
  recordingUrl?: string | null;
  durationMs?: number;
}

export interface VoiceMediaRecordingAdapter {
  finalizeRecording(
    params: FinalizeRecordingParams,
  ): Promise<FinalizeRecordingResult>;
}

/** Deployment adapter authenticates the recorder principal and resolves pinned
 * call/brand/leg, confirmation and retention/access policy from server state.
 * No request body binding or policy is accepted as authority. */
export interface VoiceEvidenceAccess {
  resolve(
    credential: string,
    callId: string,
    recordingId: string,
  ): Promise<{
    binding: EvidenceBinding;
    policyVersion: string;
    voiceSessionId?: string;
  } | null>;
}

export interface VoiceCommandCheckpointAccess {
  resolve(
    credential: string,
    ref: EvidenceManifestRef,
  ): Promise<{
    checkpointId: string;
    binding: EvidenceBinding;
    policyVersion: string;
    voiceSessionId: string;
    confirmationReceipt: unknown;
  } | null>;
}

function attachedRecordingScope(events: VoiceRecordingContinuationEvent[]) {
  const admission = events
    .filter((event) => event.kind === "admission")
    .sort((a, b) => b.payload.epoch - a.payload.epoch)[0];
  if (
    !admission ||
    !events.some(
      (event) =>
        event.kind === "attachment" &&
        isDeepStrictEqual(event.scope, admission.scope) &&
        isDeepStrictEqual(event.payload, admission.payload),
    )
  )
    return null;
  return admission.scope;
}

/**
 * UV-REC-002: the production `VoiceEvidenceAccess` -- reuses the same
 * `session_execute` capability pattern `VOICE_CONFIRMATION_ACCESS`
 * (`voice-booking.module.ts`) already authenticates with, never a
 * caller-declared binding. The recording `scope` (brandId/callId/
 * recordingId/legId) is read back from this session's own durable
 * `voice.recording_continuation_event` journal
 * (`VoiceBookingRepository.readRecordingContinuation`) -- never guessed or
 * accepted from the request; the confirmation-evidence identity
 * (`snapshotHash`/`readbackPlaybackId`/`mediaEpoch`) is read back from this
 * session's own active `create_owned_order` intent/confirmation row (the
 * same `findActiveCreateIntent`/`findActiveConfirmation` pair
 * `VoiceConfirmationService` itself already reads), never embedded in or
 * trusted from the caller's own request. Resolves `null` (never throws) on
 * any unauthenticated/stale/missing-evidence case, leaving
 * `VoiceEvidenceService.verify`'s own existing fail-closed behavior
 * unchanged -- a plain exported factory (not inlined in the DI module) so
 * it stays directly callable from a unit test/probe without booting the
 * full Nest module graph, the same convention
 * `createVoiceMediaRecordingAdapter` below already uses.
 */
export function createVoiceEvidenceAccess(
  guard: Pick<VoiceCapabilityGuard, "authenticate">,
  repository: Pick<
    VoiceBookingRepository,
    | "findSessionById"
    | "findActiveCreateIntent"
    | "findActiveConfirmation"
    | "readRecordingContinuation"
  >,
): VoiceEvidenceAccess {
  return {
    async resolve(credential, callId, recordingId) {
      let claims;
      try {
        claims = await guard.authenticate({ authorization: credential });
        assertVoiceCapabilityScope(claims, "session_execute");
      } catch {
        return null;
      }
      const session = await repository.findSessionById(claims.voiceSessionId);
      if (
        !session ||
        session.callId !== callId ||
        session.resourceScopeId !== claims.resourceScopeId ||
        session.routeProfileVersion !== claims.routeProfileVersion ||
        session.leaseEpoch !== claims.leaseEpoch
      ) {
        return null;
      }
      const intent = await repository.findActiveCreateIntent(
        session.voiceSessionId,
      );
      if (!intent) return null;
      const confirmation = await repository.findActiveConfirmation(
        intent.intentId,
        intent.currentDraftVersion,
        intent.action,
      );
      if (!confirmation) return null;
      const expiresAt = Date.parse(confirmation.expiresAt);
      if (
        confirmation.leaseEpoch !== session.leaseEpoch ||
        !Number.isFinite(expiresAt) ||
        expiresAt <= Date.now()
      ) {
        return null;
      }
      const events = await repository.readRecordingContinuation(
        session.voiceSessionId,
      );
      const scope = attachedRecordingScope(events);
      if (
        !scope ||
        scope.callId !== callId ||
        scope.recordingId !== recordingId
      ) {
        return null;
      }
      return {
        binding: {
          scope: { ...scope },
          snapshotHash: confirmation.snapshotHash,
          readbackPlaybackId: confirmation.readbackPlaybackId,
          mediaEpoch: confirmation.mediaEpoch,
        },
        policyVersion: DEFAULT_VOICE_POLICY_VERSION,
        voiceSessionId: session.voiceSessionId,
      };
    },
  };
}

/** Implemented by ConfirmedRecordingManifests in the recording worker (or its
 * authenticated RPC adapter). readTrusted checks immutable object/audio bytes,
 * bidirectional coverage and the independently persisted confirmation ledger.
 * This is a trusted injected capability, never a boolean from a callback DTO. */
export interface VoiceEvidenceReader {
  readTrusted(
    credential: string,
    binding: EvidenceBinding,
    ref: EvidenceManifestRef,
  ): Promise<{
    startMs: number;
    endMs: number;
    confirmationReceipt?: unknown;
  }>;
}

function eventPayload(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function evidenceWindow(event: VoiceSessionEventRecord) {
  const { startMs, endMs, timingSource, timingPrecision } = eventPayload(
    eventPayload(event.payload).recordingWindow,
  );
  if (
    typeof startMs !== "number" ||
    !Number.isSafeInteger(startMs) ||
    startMs < 0 ||
    typeof endMs !== "number" ||
    !Number.isSafeInteger(endMs) ||
    endMs <= startMs ||
    (timingSource !== "provider" && timingSource !== "local_utterance") ||
    (timingPrecision !== "exact" && timingPrecision !== "bounded") ||
    (timingSource === "local_utterance" && timingPrecision === "exact")
  ) {
    return null;
  }
  return { startMs, endMs, timingSource, timingPrecision };
}

function resolvePbxConfirmationReceipt(
  binding: EvidenceBinding,
  session: VoiceSessionRecord,
  confirmation: VoiceConfirmationRecord,
  events: VoiceSessionEventRecord[],
) {
  const cutoff = session.lastAppliedControlSequence;
  if (
    session.pendingInput ||
    session.inputEpoch !== session.lastResolvedInputEpoch ||
    !Number.isSafeInteger(cutoff) ||
    cutoff < 1 ||
    events.some(
      (event) =>
        event.mediaEpoch > binding.mediaEpoch ||
        (event.mediaEpoch === binding.mediaEpoch && event.sequence > cutoff),
    )
  ) {
    return null;
  }
  const stream = events.filter(
    (event) => event.mediaEpoch === binding.mediaEpoch,
  );
  if (
    stream.length !== cutoff ||
    stream.some(
      (event, index) =>
        event.sequence !== index + 1 ||
        event.voiceSessionId !== session.voiceSessionId ||
        event.leaseEpoch !== session.leaseEpoch ||
        event.providerAccountId !== session.providerAccountId ||
        !event.sourceEventId,
    )
  ) {
    return null;
  }
  const recorded = stream.filter(
    (event) =>
      event.source === PBX_RECORDING_EVIDENCE_SOURCE &&
      event.legId === binding.scope.legId,
  );
  const plan = eventPayload(confirmation.evidence);
  if (typeof plan.readbackScriptHash !== "string" || !plan.readbackScriptHash)
    return null;
  const playbacks = recorded.filter((event) => {
    if (event.eventType !== "playback_completed") return false;
    const payload = eventPayload(event.payload);
    return (
      payload.readbackPlaybackId === binding.readbackPlaybackId &&
      payload.readbackScriptHash === plan.readbackScriptHash &&
      typeof payload.audioVersion === "string" &&
      !!payload.audioVersion.trim() &&
      payload.completionSource === "provider_playback" &&
      payload.outcome === "completed"
    );
  });
  const playback = playbacks.length === 1 ? playbacks[0] : undefined;
  if (!playback) return null;
  const accepted = confirmation.state === "accepted";
  if (
    accepted
      ? playback.eventId !== confirmation.readbackCompletedEventId
      : playback.sequence <= confirmation.controlSequence
  ) {
    return null;
  }

  const pairedReadback = playback.sourceEventId?.startsWith(
    "asterisk-booking-readback:",
  );
  const playbackPayload = eventPayload(playback.payload);
  const disclosure = recorded
    .filter((event) => {
      if (
        event.eventType !== "recording_disclosure_completed" ||
        event.sequence >= playback.sequence
      )
        return false;
      const payload = eventPayload(event.payload);
      return (
        payload.outcome === "completed" &&
        (!pairedReadback ||
          (event.sourceEventId?.startsWith("asterisk-recording-disclosure:") &&
            typeof plan.controlSequence === "number" &&
            event.sequence <= plan.controlSequence &&
            payload.completionSource === "provider_playback" &&
            payload.captureId === playbackPayload.captureId &&
            payload.captureStartedAt === playbackPayload.captureStartedAt))
      );
    })
    .at(-1);
  const readback = evidenceWindow(playback);
  if (!disclosure || !readback) return null;
  const disclosureWindow = evidenceWindow(disclosure);
  if (!disclosureWindow || disclosureWindow.endMs > readback.startMs)
    return null;
  const corrections = recorded
    .filter(
      (event) =>
        event.eventType === "recording_correction_completed" &&
        event.sequence > disclosure.sequence &&
        event.sequence < playback.sequence,
    )
    .map(evidenceWindow);
  if (corrections.some((window) => !window || window.endMs > readback.startMs))
    return null;

  const candidates = recorded.filter((event) => {
    const payload = eventPayload(event.payload);
    return (
      (event.eventType === "dtmf" || event.eventType === "asr_final") &&
      event.sequence > playback.sequence &&
      event.inputEpoch === session.inputEpoch &&
      payload.readbackPlaybackId === binding.readbackPlaybackId &&
      payload.snapshotHash === binding.snapshotHash &&
      payload.replay === false
    );
  });
  const answer = candidates.length === 1 ? candidates[0] : undefined;
  if (!answer) return null;
  if (
    (accepted &&
      answer.eventId !==
        (answer.eventType === "dtmf" ? plan.eventId : plan.finalEventId)) ||
    stream.some(
      (event) =>
        event.sequence > answer.sequence &&
        event.eventType !== "input_resolved_irrelevant",
    ) ||
    stream.some(
      (event) =>
        event.sequence >
          (accepted ? playback.sequence : confirmation.controlSequence) &&
        [
          "clear",
          "playback_cleared",
          "material_edit",
          "language_switch",
          "owner_switch",
          "asr_disconnected",
          "input_unknown",
        ].includes(event.eventType),
    )
  ) {
    return null;
  }

  const payload = eventPayload(answer.payload);
  const answerBinding = {
    eventId: answer.eventId,
    readbackPlaybackId: binding.readbackPlaybackId,
    snapshotHash: binding.snapshotHash,
    mediaEpoch: binding.mediaEpoch,
    sequence: answer.sequence,
  };
  let answerEvidence;
  if (answer.eventType === "dtmf") {
    if (
      payload.digit !== "1" ||
      payload.expectedDigit !== "1" ||
      payload.timingSource !== "provider"
    )
      return null;
    const recordedThroughMs = payload.recordedThroughMs;
    if (
      pairedReadback &&
      (typeof recordedThroughMs !== "number" ||
        !Number.isSafeInteger(recordedThroughMs) ||
        recordedThroughMs <= readback.endMs ||
        typeof payload.captureId !== "string" ||
        payload.captureId !== eventPayload(playback.payload).captureId)
    )
      return null;
    answerEvidence = {
      ...answerBinding,
      method: "dtmf" as const,
      digit: "1",
      expectedDigit: "1",
      timingSource: "provider" as const,
      timingPrecision: "event_order" as const,
      ...(pairedReadback && typeof recordedThroughMs === "number"
        ? { recordedThroughMs }
        : {}),
    };
  } else {
    const affirmation = evidenceWindow(answer);
    if (
      !affirmation ||
      affirmation.startMs < readback.endMs ||
      payload.isFinal !== true ||
      payload.intent !== "confirm_booking" ||
      payload.sourceAttribution !== "passenger" ||
      payload.vadPassed !== true ||
      payload.echoDetected !== false ||
      payload.competingSpeech !== false
    )
      return null;
    answerEvidence = {
      ...answerBinding,
      method: "speech" as const,
      affirmation,
    };
  }
  return {
    ...binding,
    disclosure: disclosureWindow,
    corrections: corrections.filter((window) => window !== null),
    readback: {
      ...readback,
      completedEventId: playback.eventId,
      outcome: "completed" as const,
      completionSource: "provider_playback" as const,
      sequence: playback.sequence,
    },
    confirmation: answerEvidence,
  };
}

@Injectable()
export class VoiceEvidenceService {
  constructor(
    private readonly checkpoints: VoiceCheckpointRepository,
    private readonly repository: VoiceBookingRepository,
    @Optional()
    @Inject(VOICE_EVIDENCE_ACCESS)
    private readonly access?: VoiceEvidenceAccess,
    @Optional()
    @Inject(VOICE_EVIDENCE_READER)
    private readonly reader?: VoiceEvidenceReader,
    @Optional()
    @Inject(VOICE_MEDIA_RECORDING_ADAPTER)
    private readonly mediaAdapter?: VoiceMediaRecordingAdapter,
    @Optional()
    @Inject(VOICE_COMMAND_CHECKPOINT_ACCESS)
    private readonly commandCheckpointAccess?: VoiceCommandCheckpointAccess,
  ) {}

  hasMediaAdapter(): boolean {
    return Boolean(this.mediaAdapter);
  }

  async finalizeRecording(
    params: FinalizeRecordingParams,
  ): Promise<FinalizeRecordingResult> {
    if (!this.mediaAdapter) {
      throw new CheckpointJournalError(
        "Media recording adapter unavailable for finalize recording",
      );
    }
    const result = await this.mediaAdapter.finalizeRecording(params);
    return validateFinalRecordingResult(
      result,
      params.scope.recordingId ? params.scope : undefined,
    );
  }

  async resolveRecordingConfirmation(
    credential: string,
    binding: EvidenceBinding,
    manifest?: EvidenceManifestRef,
  ) {
    if (manifest) {
      const sealed = await this.commandCheckpointAccess?.resolve(
        credential,
        manifest,
      );
      if (sealed) {
        return isDeepStrictEqual(sealed.binding, binding)
          ? sealed.confirmationReceipt
          : null;
      }
    }
    const resolved = await this.access?.resolve(
      credential,
      binding.scope.callId,
      binding.scope.recordingId,
    );
    if (
      !resolved?.voiceSessionId ||
      !isDeepStrictEqual(resolved.binding, binding)
    )
      return null;
    const session = await this.repository.findSessionById(
      resolved.voiceSessionId,
    );
    if (!session || session.callId !== binding.scope.callId) return null;
    const intent = await this.repository.findActiveCreateIntent(
      session.voiceSessionId,
    );
    if (!intent) return null;
    const confirmation = await this.repository.findActiveConfirmation(
      intent.intentId,
      intent.currentDraftVersion,
      intent.action,
    );
    if (
      !confirmation ||
      confirmation.voiceSessionId !== session.voiceSessionId ||
      confirmation.leaseEpoch !== session.leaseEpoch ||
      confirmation.snapshotHash !== binding.snapshotHash ||
      confirmation.readbackPlaybackId !== binding.readbackPlaybackId ||
      confirmation.mediaEpoch !== binding.mediaEpoch ||
      !Number.isFinite(Date.parse(confirmation.expiresAt)) ||
      Date.parse(confirmation.expiresAt) <= Date.now()
    )
      return null;
    const events = await this.repository.listSessionEvents(
      session.voiceSessionId,
    );
    const current = await this.repository.findSessionById(
      session.voiceSessionId,
    );
    if (current?.sessionVersion !== session.sessionVersion) return null;
    const stillAuthorized = await this.access?.resolve(
      credential,
      binding.scope.callId,
      binding.scope.recordingId,
    );
    if (!isDeepStrictEqual(resolved, stillAuthorized)) return null;
    return resolvePbxConfirmationReceipt(
      binding,
      session,
      confirmation,
      events,
    );
  }

  async checkpoint(
    credential: string,
    request: {
      callId: string;
      recordingId: string;
      manifestVersion: number;
      manifest: EvidenceManifestRef;
    },
    session?: Pick<VoiceSessionRecord, "voiceSessionId" | "sessionVersion">,
  ) {
    const input = structuredClone(request);
    const expectedSession = session && {
      voiceSessionId: session.voiceSessionId,
      sessionVersion: session.sessionVersion,
    };
    const { voiceSessionId, ...verified } = await this.verify(
      credential,
      input.callId,
      input.recordingId,
      input.manifest,
    );
    const append = {
      callId: input.callId,
      recordingId: input.recordingId,
      manifestVersion: input.manifestVersion,
      manifest: { ...input.manifest },
      manifestHash: input.manifest.checksum,
      ...verified,
    };
    if (!expectedSession) return this.checkpoints.appendVerified(append);
    if (voiceSessionId !== expectedSession.voiceSessionId) {
      throw new CheckpointJournalError(
        "Recording checkpoint belongs to another session",
      );
    }
    // Storage readback completed above. Commit the booking checkpoint and
    // its exact closure-index entry together while the session is locked.
    return this.repository.withTransaction(async (tx) => {
      const current = await this.repository.findSessionById(
        voiceSessionId,
        tx,
        true,
      );
      if (
        !current ||
        current.sessionVersion !== expectedSession.sessionVersion
      ) {
        throw new CheckpointJournalError(
          "Recording checkpoint session changed",
        );
      }
      const scope = verified.coverage.scope;
      const history = await this.repository.readRecordingContinuation(
        voiceSessionId,
        undefined,
        tx,
      );
      if (!isDeepStrictEqual(attachedRecordingScope(history), scope)) {
        throw new CheckpointJournalError(
          "Recording checkpoint attachment changed",
        );
      }
      const checkpoint = await this.checkpoints.appendVerified(append, tx);
      try {
        await this.repository.appendRecordingContinuation(
          voiceSessionId,
          {
            kind: "checkpoint",
            eventKey: `checkpoint:${input.manifest.objectKey}:${input.manifest.objectVersion}`,
            scope,
            payload: input.manifest,
          },
          tx,
        );
      } catch {
        throw new CheckpointJournalError(
          "Recording checkpoint cannot join the closure index",
        );
      }
      return checkpoint;
    });
  }

  /** A non-empty checkpointId or previous success is insufficient: retrieval
   * rechecks storage and current authorization before a new mutation gate. */
  async requireCheckpoint(
    credential: string,
    callId: string,
    checkpointId: string,
  ) {
    const row = await this.repository.findRecordingCheckpointById(checkpointId);
    if (!row || row.callId !== callId || !row.recordingId || !row.verifiedAt) {
      throw new CheckpointJournalError("Verified checkpoint unavailable");
    }
    const ref = row.manifest as EvidenceManifestRef;
    const verified = await this.verify(
      credential,
      callId,
      row.recordingId,
      ref,
      checkpointId,
    );
    if (
      row.manifestHash !== ref.checksum ||
      row.policyVersion !== verified.policyVersion ||
      !isDeepStrictEqual(row.coverage, verified.coverage)
    ) {
      throw new CheckpointJournalError("Checkpoint binding changed");
    }
    return row;
  }

  private async verify(
    credential: string,
    callId: string,
    recordingId: string,
    ref: EvidenceManifestRef,
    checkpointId?: string,
  ) {
    try {
      if (!this.reader || !credential.trim()) throw new Error();
      const sealed = checkpointId
        ? await this.commandCheckpointAccess?.resolve(credential, ref)
        : null;
      if (sealed && sealed.checkpointId !== checkpointId) throw new Error();
      const resolved =
        sealed ?? (await this.access?.resolve(credential, callId, recordingId));
      if (!resolved) throw new Error();
      const { binding, policyVersion, voiceSessionId } =
        structuredClone(resolved);
      if (
        binding.scope.callId !== callId ||
        binding.scope.recordingId !== recordingId ||
        !policyVersion.trim()
      ) {
        throw new Error();
      }
      const manifest = await this.reader.readTrusted(credential, binding, ref);
      if (!manifest.confirmationReceipt) throw new Error();
      return {
        voiceSessionId,
        policyVersion,
        coverage: {
          ...binding,
          startMs: manifest.startMs,
          endMs: manifest.endMs,
          confirmationReceipt: structuredClone(manifest.confirmationReceipt),
        },
      };
    } catch {
      throw new CheckpointJournalError(
        "Recording evidence verification failed",
      );
    }
  }
}
