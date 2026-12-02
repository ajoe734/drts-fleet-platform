import { readFileSync } from "node:fs";

import type { PbxGateway } from "./pbx-gateway";
import type { PbxCarrierDtmfEvent } from "./stasis-call-controller";

/** The deployment-provided, already-approved disclosure this worker plays
 * verbatim over the carrier leg -- never synthesized, transcoded or
 * translated here. `bytes` must already be encoded in this deployment's
 * single negotiated carrier codec (`PbxGatewayConfig.negotiatedFormat`);
 * `consentEvidenceRef`/`disclosureTextVersion` must be the exact values the
 * currently-published recording policy carries (`resolveRecordingEligibility`,
 * apps/api's `voice-pbx-admission.service.ts`) for the audio actually
 * loaded -- `issueRecordingAuthority`'s own live policy re-read (same file)
 * rejects the mismatch rather than this worker catching a stale rotation
 * itself, so an operator who rotates the published policy without
 * redeploying this configuration simply gets a recording-eligible call that
 * never records, never a wrong disclosure silently accepted as evidence. */
export interface RecordingConsentNoticeAudio {
  bytes: Uint8Array;
  consentEvidenceRef: string;
  disclosureTextVersion: string;
  /** Single DTMF digit this worker's disclosure asks the caller to press;
   * must satisfy `/^[0-9#*]$/`, matching `issueRecordingAuthority`'s own
   * `notice.expectedDigit` check. */
  expectedDigit: string;
}

/** The exact two calls this driver needs from `VoiceApiClient` -- kept as a
 * narrow structural type so a test can supply a fixture without
 * constructing the whole client. */
export interface PbxRecordingConsentApiClient {
  getDialogueSnapshotRestoration(
    sessionId: string,
    capabilityToken: string,
    signal?: AbortSignal,
  ): Promise<{ session: { lastAppliedControlSequence: number } }>;
  recordPbxRecordingEvidence(
    sessionId: string,
    capabilityToken: string,
    command: {
      sourceEventId: string;
      occurredAt: string;
      sequence: number;
      mediaEpoch: number;
      eventType: string;
      payload?: unknown;
    },
    signal?: AbortSignal,
  ): Promise<{ gap: boolean; appliedThroughSequence: number }>;
}

export interface PbxRecordingConsentDriverOptions {
  /** Bounded wait for the disclosure's own PBX dequeue + same-clock notice
   * timestamp (`PbxGateway.awaitRecordingNoticeBoundary`). */
  noticeTimeoutMs?: number;
  /** Bounded wait, after the notice boundary resolves, for a qualifying
   * DTMF digit on the same carrier leg. */
  consentTimeoutMs?: number;
  /** Bounded retries for the durable control-event watermark
   * (`voice.session_event`'s own `UNIQUE(session, sequence)`) this driver
   * shares with every other writer of a session's control stream -- see
   * this module's own top-level doc. */
  maxSequenceAttempts?: number;
}

const DEFAULT_NOTICE_TIMEOUT_MS = 15_000;
const DEFAULT_CONSENT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_SEQUENCE_ATTEMPTS = 5;
/** G.711 mu-law's own silence sample -- padding a sub-frame tail with this
 * (never `0x00`, which mu-law decodes as a loud near-full-scale click)
 * keeps a deployment-provided disclosure buffer that is not already an
 * exact multiple of this call's negotiated frame size inaudible past its
 * real content, while still satisfying `ExternalMediaSocket`'s own
 * playback-fence frame-alignment check (ANY non-aligned tail invalidates
 * the fence entirely -- see that module's own `transmitAudio` doc). */
const MU_LAW_SILENCE_BYTE = 0xff;

function padToFrameSize(bytes: Uint8Array, frameSize: number): Uint8Array {
  if (frameSize <= 0 || bytes.byteLength === 0 || bytes.byteLength % frameSize === 0) {
    return bytes;
  }
  const padded = new Uint8Array(
    Math.ceil(bytes.byteLength / frameSize) * frameSize,
  );
  padded.set(bytes);
  padded.fill(MU_LAW_SILENCE_BYTE, bytes.byteLength);
  return padded;
}

interface PendingCall {
  carrierLegId: string;
  capabilityToken: string;
  frameSize?: number;
  started: boolean;
}

function isPayloadConflict(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as { code?: unknown }).code === "VOICE_ACTION_PAYLOAD_CONFLICT"
  );
}

/**
 * UV-REC-002: drives the real pre-recording disclosure -> qualified-consent
 * pipeline that `StasisCallController.activateAuthorizedRecording` (armed
 * only once `VoiceApiClient`'s own `onPbxRecordingAuthority` callback fires,
 * see `50a7d0871`) has waited on since that wiring landed -- nothing in
 * this worker, until this driver, ever actually played the disclosure or
 * submitted the `recording_notice_delivered`/`recording_consent_received`
 * evidence pair `issueRecordingAuthority` (apps/api's
 * `voice-pbx-admission.service.ts`) requires before it ever mints that
 * authority.
 *
 * Plays exactly ONE deployment-provided, pre-approved disclosure buffer
 * (never synthesized here) over the real PBX leg, proves its delivery with
 * the same ARI clock `observeRecordingNoticeTime` already exposes
 * (`PbxGateway.awaitRecordingNoticeBoundary`), then waits for the first
 * qualifying DTMF digit this exact leg reports strictly after that
 * boundary. Submits the matching evidence pair to the durable per-session
 * control-event watermark (`voice.session_event`'s own
 * `UNIQUE(session, sequence)`) through the SAME contiguity contract every
 * other writer of that stream already honors (`VoiceCallTurnCoordinator.
 * restoreBoundAttachment`, `../dialogue/call-turn-coordinator.ts`): never a
 * locally-guessed sequence, always read fresh from
 * `getDialogueSnapshotRestoration`'s own `lastAppliedControlSequence`
 * (the exact same read that coordinator's own attach-time seeding already
 * relies on), and re-read again on either a `gap` response or a durable
 * `VOICE_ACTION_PAYLOAD_CONFLICT` (a concurrent writer already took the
 * guessed slot) -- bounded by `maxSequenceAttempts`, never an unbounded
 * retry loop.
 *
 * This never collides with `VoiceCallTurnCoordinator`'s own control-event
 * watermark in practice today: a PBX-admitted call's directional recording
 * is armed (if ever) strictly before any dialogue turn exists to write a
 * competing event for the same session, since no verified native-voice
 * duplex session exists yet to let dialogue ever reach a real PBX call (see
 * `../server.ts`'s own doc on `nativeVoiceDuplexSessionFactory`). A future
 * caller wiring a real dialogue turn onto a recording-eligible session's
 * own PBX leg must still gate that attach on this driver's own settlement
 * (consented, declined, or timed out) for that session, exactly as this
 * doc already warns -- this driver has no way to enforce that ordering
 * from its own side of the boundary.
 */
export class PbxRecordingConsentDriver {
  private readonly pending = new Map<string, PendingCall>();
  private readonly aborts = new Map<string, AbortController>();
  private readonly pendingDtmf = new Map<string, (event: PbxCarrierDtmfEvent) => void>();
  /** `media.started`'s own per-session `optimalFrameSize`, kept independent
   * of `pending` so an arrival order this driver does not control --
   * `media.started` racing ahead of `call.recording_eligible`, exactly as
   * `media.ready` is already documented to race `call.media_attached`
   * elsewhere in this gateway -- can never permanently strand a call
   * waiting on a frame size this driver simply discarded because no
   * `pending` entry existed yet when it arrived. Cleared once the call
   * this entry belongs to ends (`forgetSession`), never left to grow
   * unboundedly across a worker's lifetime. */
  private readonly frameSizes = new Map<string, number>();
  private readonly noticeTimeoutMs: number;
  private readonly consentTimeoutMs: number;
  private readonly maxSequenceAttempts: number;

  constructor(
    private readonly gateway: PbxGateway,
    private readonly apiClient: PbxRecordingConsentApiClient,
    private readonly notice: RecordingConsentNoticeAudio,
    options: PbxRecordingConsentDriverOptions = {},
  ) {
    if (!/^[0-9#*]$/.test(notice.expectedDigit)) {
      throw new Error("pbx_recording_notice_digit_invalid");
    }
    this.noticeTimeoutMs = options.noticeTimeoutMs ?? DEFAULT_NOTICE_TIMEOUT_MS;
    this.consentTimeoutMs = options.consentTimeoutMs ?? DEFAULT_CONSENT_TIMEOUT_MS;
    this.maxSequenceAttempts =
      options.maxSequenceAttempts ?? DEFAULT_MAX_SEQUENCE_ATTEMPTS;

    gateway.on(
      "call.recording_eligible",
      (event: { sessionId: string; carrierLegId: string; capabilityToken: string }) => {
        this.onEligible(event);
      },
    );
    gateway.on(
      "media.started",
      (event: { sessionId: string; optimalFrameSize: number }) => {
        this.onMediaStarted(event);
      },
    );
    gateway.on("call.carrier_dtmf", (event: PbxCarrierDtmfEvent) => {
      this.onDtmf(event);
    });
    for (const name of ["call.ended", "call.rejected"] as const) {
      gateway.on(name, (event: { sessionId?: string }) => {
        if (event.sessionId) this.forgetSession(event.sessionId);
      });
    }
  }

  private onEligible(event: {
    sessionId: string;
    carrierLegId: string;
    capabilityToken: string;
  }): void {
    if (
      !event.sessionId || !event.carrierLegId || !event.capabilityToken ||
      this.pending.has(event.sessionId)
    ) return;
    const frameSize = this.frameSizes.get(event.sessionId);
    this.pending.set(event.sessionId, {
      carrierLegId: event.carrierLegId,
      capabilityToken: event.capabilityToken,
      ...(frameSize !== undefined ? { frameSize } : {}),
      started: false,
    });
    this.maybeStart(event.sessionId);
  }

  private onMediaStarted(event: {
    sessionId: string;
    optimalFrameSize: number;
  }): void {
    this.frameSizes.set(event.sessionId, event.optimalFrameSize);
    const entry = this.pending.get(event.sessionId);
    if (!entry || entry.frameSize !== undefined) return;
    entry.frameSize = event.optimalFrameSize;
    this.maybeStart(event.sessionId);
  }

  private onDtmf(event: PbxCarrierDtmfEvent): void {
    this.pendingDtmf.get(event.sessionId)?.(event);
  }

  private maybeStart(sessionId: string): void {
    const entry = this.pending.get(sessionId);
    if (!entry || entry.started || entry.frameSize === undefined) return;
    entry.started = true;
    const { carrierLegId, capabilityToken, frameSize } = entry;
    const controller = new AbortController();
    this.aborts.set(sessionId, controller);
    // Deferred past the current synchronous call stack: this is reached
    // synchronously from the controller's own `media.started` emission
    // (`ExternalMediaSocket.handleTextFrame`), which still calls
    // `this.ready = true` on that SAME socket only AFTER that emission
    // returns -- capturing a playback fence (`run`'s own first call)
    // synchronously, right here, would race ahead of that assignment and
    // always see `!ready`. A microtask is enough: `handleTextFrame` never
    // awaits anything, so by the time any microtask runs, `ready` is
    // already set.
    queueMicrotask(() => {
      if (this.aborts.get(sessionId) !== controller) return;
      void this.run(sessionId, carrierLegId, capabilityToken, frameSize, controller.signal)
        .catch(() => {
          // Best-effort only: a failed/timed-out/aborted notice-or-consent
          // attempt leaves this call simply unrecorded
          // (`activateAuthorizedRecording` never runs for it) -- never a
          // crash, never a retry against a caller who already hung up,
          // declined, or whose carrier leg is gone.
        })
        .finally(() => {
          this.forgetSession(sessionId);
        });
    });
  }

  private forgetSession(sessionId: string): void {
    this.aborts.get(sessionId)?.abort();
    this.aborts.delete(sessionId);
    this.pending.delete(sessionId);
    this.pendingDtmf.delete(sessionId);
    this.frameSizes.delete(sessionId);
  }

  private async run(
    sessionId: string,
    carrierLegId: string,
    capabilityToken: string,
    frameSize: number,
    signal: AbortSignal,
  ): Promise<void> {
    const noticeSignal = AbortSignal.any([signal, AbortSignal.timeout(this.noticeTimeoutMs)]);
    const fence = this.gateway.capturePlaybackFence(sessionId);
    this.gateway.sendAudio(sessionId, padToFrameSize(this.notice.bytes, frameSize));
    const boundary = await this.gateway.awaitRecordingNoticeBoundary(
      sessionId, carrierLegId, fence, noticeSignal,
    );

    const consentSignal = AbortSignal.any([signal, AbortSignal.timeout(this.consentTimeoutMs)]);
    const dtmf = await this.awaitQualifiedDtmf(
      sessionId, carrierLegId, boundary.occurredAt, consentSignal,
    );

    const noticeSourceEventId =
      `pbx-recording-notice:${boundary.carrierChannelId}:${boundary.markerId}`;
    // `mediaEpoch: 0` -- this PBX layer has no media-epoch-advance tracking
    // of its own yet (no re-attach/renegotiation path exists for a PBX-
    // admitted call today), and `voice.call_leg.media_epoch` is `0` for
    // every freshly-created leg (`infra/migrations/V0086__...sql`). A
    // future caller that adds PBX-side media-epoch tracking must thread
    // the real value through `call.recording_eligible`'s payload instead
    // of this constant.
    const noticeSequence = await this.submitWithRetry(sessionId, capabilityToken, {
      sourceEventId: noticeSourceEventId,
      occurredAt: boundary.occurredAt,
      mediaEpoch: 0,
      eventType: "recording_notice_delivered",
      payload: {
        outcome: "completed",
        completionSource: "provider_playback",
        playbackMarkerId: boundary.markerId,
        consentEvidenceRef: this.notice.consentEvidenceRef,
        disclosureTextVersion: this.notice.disclosureTextVersion,
        expectedDigit: this.notice.expectedDigit,
        ...(boundary.asteriskId ? { asteriskId: boundary.asteriskId } : {}),
      },
    }, signal);

    await this.submitWithRetry(sessionId, capabilityToken, {
      sourceEventId: dtmf.sourceEventId,
      occurredAt: dtmf.occurredAt,
      mediaEpoch: 0,
      eventType: "recording_consent_received",
      payload: {
        digit: dtmf.digit,
        timingSource: "provider",
        replay: false,
        durationMs: dtmf.durationMs,
        noticeSourceEventId,
        ...(dtmf.asteriskId ? { asteriskId: dtmf.asteriskId } : {}),
      },
    }, signal, noticeSequence + 1);
  }

  private awaitQualifiedDtmf(
    sessionId: string,
    carrierLegId: string,
    noticeOccurredAt: string,
    signal: AbortSignal,
  ): Promise<PbxCarrierDtmfEvent> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("pbx_recording_consent_aborted"));
        return;
      }
      const noticeAtMs = Date.parse(noticeOccurredAt);
      const onDtmf = (event: PbxCarrierDtmfEvent) => {
        if (
          event.carrierLegId !== carrierLegId ||
          event.digit !== this.notice.expectedDigit
        ) return;
        const occurredAtMs = Date.parse(event.occurredAt);
        if (
          !Number.isFinite(occurredAtMs) ||
          occurredAtMs - event.durationMs <= noticeAtMs
        ) return;
        finish(event);
      };
      const onAbort = () => finish(undefined, new Error("pbx_recording_consent_aborted"));
      const finish = (event?: PbxCarrierDtmfEvent, error?: Error) => {
        this.pendingDtmf.delete(sessionId);
        signal.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve(event!);
      };
      this.pendingDtmf.set(sessionId, onDtmf);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Submits one control event at a sequence read fresh from this session's
   * own durable watermark, retrying forward (never backward, never
   * guessed) on either a `gap` response or a concurrent writer's own
   * `VOICE_ACTION_PAYLOAD_CONFLICT`. Returns the sequence this event was
   * actually durably applied at. */
  private async submitWithRetry(
    sessionId: string,
    capabilityToken: string,
    base: {
      sourceEventId: string;
      occurredAt: string;
      mediaEpoch: number;
      eventType: string;
      payload?: unknown;
    },
    signal: AbortSignal,
    knownNextSequence?: number,
  ): Promise<number> {
    let sequence = knownNextSequence ?? await this.readNextSequence(sessionId, capabilityToken, signal);
    for (let attempt = 0; attempt < this.maxSequenceAttempts; attempt += 1) {
      try {
        const result = await this.apiClient.recordPbxRecordingEvidence(
          sessionId, capabilityToken, { ...base, sequence }, signal,
        );
        if (!result.gap) return sequence;
        if (
          !Number.isSafeInteger(result.appliedThroughSequence) ||
          result.appliedThroughSequence < sequence
        ) {
          throw new Error("pbx_recording_evidence_gap_unresolvable");
        }
        sequence = result.appliedThroughSequence + 1;
      } catch (error) {
        if (!isPayloadConflict(error)) throw error;
        sequence = await this.readNextSequence(sessionId, capabilityToken, signal);
      }
    }
    throw new Error("pbx_recording_evidence_retry_exhausted");
  }

  private async readNextSequence(
    sessionId: string,
    capabilityToken: string,
    signal: AbortSignal,
  ): Promise<number> {
    const restoration = await this.apiClient.getDialogueSnapshotRestoration(
      sessionId, capabilityToken, signal,
    );
    return restoration.session.lastAppliedControlSequence + 1;
  }
}

/**
 * Fail-closed-unless-configured composition for `main()`
 * (`../server.ts`), the same posture `createPbxGatewayFromEnv`
 * (`./pbx-gateway.ts`) already uses: `undefined` whenever the
 * deployment-provided disclosure audio file, its approved
 * `consentEvidenceRef`/`disclosureTextVersion`, or a valid consent digit
 * are not all configured, rather than ever playing a synthesized or
 * mismatched disclosure. Reads the audio file once at startup -- never
 * re-read per call -- so a bad path/permission fails this worker's own
 * startup logging immediately instead of silently stranding every
 * recording-eligible call later.
 */
export function createRecordingConsentNoticeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): RecordingConsentNoticeAudio | undefined {
  const audioPath = env.VOICE_PBX_RECORDING_NOTICE_AUDIO_PATH?.trim();
  const consentEvidenceRef = env.VOICE_PBX_RECORDING_CONSENT_EVIDENCE_REF?.trim();
  const disclosureTextVersion =
    env.VOICE_PBX_RECORDING_DISCLOSURE_TEXT_VERSION?.trim();
  const expectedDigit =
    env.VOICE_PBX_RECORDING_CONSENT_DIGIT?.trim() || "1";
  if (
    !audioPath || !consentEvidenceRef || !disclosureTextVersion ||
    !/^[0-9#*]$/.test(expectedDigit)
  ) {
    return undefined;
  }
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(audioPath);
  } catch {
    return undefined;
  }
  if (bytes.byteLength === 0) return undefined;
  return { bytes, consentEvidenceRef, disclosureTextVersion, expectedDigit };
}
