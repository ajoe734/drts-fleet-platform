import type { VoiceRecordingFinalization } from "@drts/contracts";
import { validateFinalRecordingResult } from "./voice-media-recording.adapter";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { VoiceBookingRepository } from "./voice-booking.repository";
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

export const VOICE_EVIDENCE_ACCESS = Symbol("VOICE_EVIDENCE_ACCESS");
export const VOICE_EVIDENCE_READER = Symbol("VOICE_EVIDENCE_READER");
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
  } | null>;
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
      const admission = events
        .filter((event) => event.kind === "admission")
        .sort((a, b) => b.payload.epoch - a.payload.epoch)[0];
      if (
        !admission ||
        admission.scope.callId !== callId ||
        admission.scope.recordingId !== recordingId ||
        !events.some(
          (event) =>
            event.kind === "attachment" &&
            isDeepStrictEqual(event.scope, admission.scope) &&
            isDeepStrictEqual(event.payload, admission.payload),
        )
      ) {
        return null;
      }
      return {
        binding: {
          scope: { ...admission.scope },
          snapshotHash: confirmation.snapshotHash,
          readbackPlaybackId: confirmation.readbackPlaybackId,
          mediaEpoch: confirmation.mediaEpoch,
        },
        policyVersion: DEFAULT_VOICE_POLICY_VERSION,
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

  async checkpoint(
    credential: string,
    request: {
      callId: string;
      recordingId: string;
      manifestVersion: number;
      manifest: EvidenceManifestRef;
    },
  ) {
    const input = structuredClone(request);
    const verified = await this.verify(
      credential,
      input.callId,
      input.recordingId,
      input.manifest,
    );
    return this.checkpoints.appendVerified({
      callId: input.callId,
      recordingId: input.recordingId,
      manifestVersion: input.manifestVersion,
      manifest: { ...input.manifest },
      manifestHash: input.manifest.checksum,
      ...verified,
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
  ) {
    try {
      if (!this.access || !this.reader || !credential.trim()) throw new Error();
      const resolved = await this.access.resolve(
        credential,
        callId,
        recordingId,
      );
      if (!resolved) throw new Error();
      const { binding, policyVersion } = structuredClone(resolved);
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
