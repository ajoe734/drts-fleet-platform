import { isDeepStrictEqual } from "node:util";
import {
  voiceRecordingFinalizationSchema,
  voiceRecordingManifestRefSchema,
  voiceRecordingScopeSchema,
  type VoiceRecordingFinalization,
} from "@drts/contracts";
import { VoiceBookingRepository } from "./voice-booking.repository";
import type {
  EvidenceBinding,
  EvidenceManifestRef,
  FinalizeRecordingParams,
  VoiceEvidenceReader,
  VoiceMediaRecordingAdapter,
} from "./voice-evidence.service";

/** Existing upstream call authority, independently issued for finalize. Missing
 * issuance/configuration remains an external unavailable boundary. */
export const VOICE_RECORDING_FINALIZE_AUTHORITY = Symbol(
  "VOICE_RECORDING_FINALIZE_AUTHORITY",
);
export interface VoiceRecordingFinalizeAuthority {
  resolve(
    params: FinalizeRecordingParams,
  ): Promise<{ sessionId: string; callAuthorityToken: string }>;
}
export function validateFinalRecordingResult(
  raw: unknown,
  expected?: {
    brandId: string;
    callId: string;
    recordingId: string;
    legId?: string | null | undefined;
  },
): VoiceRecordingFinalization {
  const value = raw as Partial<VoiceRecordingFinalization> | null;
  const parsed = voiceRecordingFinalizationSchema.safeParse({
    scope: value?.scope,
    recordingId: value?.recordingId,
    manifestRef: value?.manifestRef,
    coverage: value?.coverage,
    verifiedAt: value?.verifiedAt,
  });
  if (!parsed.success)
    throw new Error(
      "voice_recording_manifest_unverified: incomplete immutable identity/version/checksum/coverage",
    );
  const final = parsed.data;
  if (
    Object.values(final.scope).some(value=>!value.trim()) || !final.manifestRef.objectKey.trim() || !final.manifestRef.objectVersion.trim() ||
    !final.coverage.closedEventId.trim() || final.recordingId !== final.scope.recordingId ||
    Date.parse(final.manifestRef.durableAt) > Date.parse(final.verifiedAt) ||
    Date.parse(final.coverage.endedAt) >
      (Date.parse(final.manifestRef.durableAt) % 1000 === 0
        ? Date.parse(final.manifestRef.durableAt) + 999
        : Date.parse(final.manifestRef.durableAt)) ||
    (expected &&
      (final.scope.brandId !== expected.brandId ||
        final.scope.callId !== expected.callId ||
        final.scope.recordingId !== expected.recordingId ||
        (expected.legId != null && final.scope.legId !== expected.legId)))
  )
    throw new Error(
      "voice_recording_manifest_unverified: recording scope/coverage correlation mismatch",
    );
  return final;
}
export class FirstPartyVoiceMediaRecordingAdapter implements VoiceMediaRecordingAdapter {
  constructor(
    private readonly repository: VoiceBookingRepository,
    private readonly authority: VoiceRecordingFinalizeAuthority,
    private readonly config: {
      baseUrl: string;
      internalKey: string;
      fetchImpl?: typeof fetch;
    },
  ) {}
  async finalizeRecording(
    params: FinalizeRecordingParams,
  ): Promise<VoiceRecordingFinalization> {
    const sessionId = params.voiceSessionId;
    if (!sessionId) throw new Error("voice_recording_session_required");
    const scope = await this.repository.resolveRecordingContinuationScope(
      sessionId,
    );
    if (
      scope.brandId !== params.scope.brandId ||
      scope.callId !== params.scope.callId ||
      (params.scope.recordingId &&
        scope.recordingId !== params.scope.recordingId) ||
      (params.scope.legId && scope.legId !== params.scope.legId)
    )
      throw new Error("voice_recording_context_mismatch");
    const events = await this.repository.readRecordingContinuation(sessionId, scope);
    const closed = events.find((e) => e.kind === "closure");
    if (
      !closed ||
      closed.kind !== "closure" ||
      closed.eventKey !== "closure" ||
      !isDeepStrictEqual(closed.scope, scope)
    )
      throw new Error("voice_recording_closure_unavailable");
    const access = await this.authority.resolve({ ...params, voiceSessionId: sessionId, scope });
    if (access.sessionId !== sessionId)
      throw new Error("voice_recording_finalize_session_mismatch");
    const response = await (this.config.fetchImpl ?? fetch)(
      new URL("/recording/finalize", this.config.baseUrl),
      {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          "x-drts-internal-key": this.config.internalKey,
        },
        // Segments and closure come from the durable producer journal, not body.
        body: JSON.stringify({
          sessionId,
          callAuthorityToken: access.callAuthorityToken,
        }),
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!response.ok)
      throw new Error(`voice_recording_worker_unavailable:${response.status}`);
    const final = validateFinalRecordingResult(await response.json(), scope);
    if (
      final.coverage.endMs !== closed.payload.endMs ||
      final.coverage.closedEventId !== closed.payload.closedEventId ||
      final.coverage.endedAt !== closed.payload.endedAt
    )
      throw new Error("voice_recording_closure_mismatch");
    const durable = (
      await this.repository.readRecordingContinuation(sessionId, scope)
    ).find((e) => e.kind === "finalized");
    if (
      !durable ||
      durable.eventKey !== "finalized" ||
      !isDeepStrictEqual(durable.scope, scope) ||
      !isDeepStrictEqual(durable.payload, final)
    )
      throw new Error("voice_recording_final_manifest_not_journaled");
    return final;
  }
}
export function createVoiceMediaRecordingAdapter(
  repository: VoiceBookingRepository,
  authority: VoiceRecordingFinalizeAuthority | undefined,
  env: NodeJS.ProcessEnv = process.env,
): VoiceMediaRecordingAdapter | undefined {
  const baseUrl = env.VOICE_MEDIA_WORKER_BASE_URL?.trim(),
    internalKey = env.VOICE_MEDIA_INTERNAL_KEY?.trim();
  if (!baseUrl || !internalKey || !authority) return undefined;
  return new FirstPartyVoiceMediaRecordingAdapter(repository, authority, {
    baseUrl,
    internalKey,
  });
}


/** The media worker owns the bucket credentials and validates the read
 * against its independent receipt ledger. Forward the live session's
 * credential unchanged so the worker can verify that authority again. */
export function createVoiceMediaEvidenceReader(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): VoiceEvidenceReader | undefined {
  const baseUrl = env.VOICE_MEDIA_WORKER_BASE_URL?.trim();
  const internalKey = env.VOICE_MEDIA_INTERNAL_KEY?.trim();
  if (!baseUrl || !internalKey) return undefined;

  return {
    async readTrusted(
      credential: string,
      binding: EvidenceBinding,
      ref: EvidenceManifestRef,
    ) {
      const response = await fetchImpl(
        new URL("/recording/checkpoints/read", baseUrl),
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-drts-internal-key": internalKey,
            authorization: credential,
          },
          body: JSON.stringify({
            binding,
            manifest: voiceRecordingManifestRefSchema.parse(ref),
          }),
          redirect: "error",
          signal: AbortSignal.timeout(8_000),
        },
      );
      if (!response.ok) {
        throw new Error("voice_recording_checkpoint_unreadable");
      }
      const result = (await response.json()) as {
        startMs?: unknown;
        endMs?: unknown;
        confirmationReceipt?: {
          scope?: unknown;
          snapshotHash?: unknown;
          readbackPlaybackId?: unknown;
          mediaEpoch?: unknown;
        };
      } | null;
      const receipt = result?.confirmationReceipt;
      const scope = voiceRecordingScopeSchema.safeParse(receipt?.scope);
      if (
        typeof result?.startMs !== "number" ||
        !Number.isSafeInteger(result.startMs) ||
        result.startMs < 0 ||
        typeof result.endMs !== "number" ||
        !Number.isSafeInteger(result.endMs) ||
        result.endMs <= result.startMs ||
        !scope.success ||
        !isDeepStrictEqual(scope.data, binding.scope) ||
        receipt?.snapshotHash !== binding.snapshotHash ||
        receipt.readbackPlaybackId !== binding.readbackPlaybackId ||
        receipt.mediaEpoch !== binding.mediaEpoch
      ) {
        throw new Error("voice_recording_checkpoint_binding_mismatch");
      }
      return {
        startMs: result.startMs,
        endMs: result.endMs,
        confirmationReceipt: receipt,
      };
    },
  };
}
