import { VoiceVadEchoGate, muLawToPcm16 } from "../media/audio-codec";
import {
  VoiceMediaOutputFence,
  type VoiceMediaOutputSink,
} from "../media/output-fence";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
} from "../providers/native-voice/duplex-transport";
import { isStrictVoiceMediaEnvironment } from "./environment";

/**
 * UV-NATIVE-002: wires an already-verified native (speech-to-speech) duplex
 * session (UV-NATIVE-001, `../providers/native-voice/`) onto this worker's
 * normal call routing -- caller audio reaches the provider and the
 * provider's own audio reaches the PBX leg with NO transcript required on
 * this path; the existing ASR/TTS `VoiceMediaWorkerSession`/
 * `VoiceCallTurnCoordinator` path (`../media-session.ts`,
 * `../dialogue/call-turn-coordinator.ts`) is untouched and remains the
 * fallback route for every session this route is not explicitly composed
 * for.
 *
 * `NativePbxAudioPort` is a minimal structural port (not an import of
 * `../pbx/pbx-gateway.ts`'s concrete `PbxGateway`) deliberately satisfied by
 * that class rather than depending on it directly -- this module stays
 * decoupled from the PBX transport's own composition/lifecycle, exactly
 * like every other provider seam in `./provider-composition.ts`.
 *
 * Barge-in (SD §5.3/§5.4) is this route's own responsibility, not the
 * provider's: `OpenAiRealtimeDuplexSession` deliberately ignores the
 * server's own `input_audio_buffer.speech_started`/`speech_stopped` VAD
 * events (see that module's `handleServerEvent`) and instead exposes
 * `truncate()`/`cancelResponse()` for an explicit caller-audio trigger this
 * route supplies locally -- by running the same `VoiceVadEchoGate` the
 * ASR/TTS path already uses (`../media/audio-codec.ts`) over the raw
 * inbound G.711 bytes, decoded to PCM16 only for that local speech-onset
 * check (never for what is actually forwarded to the provider, which always
 * stays the original encoded bytes).
 */

export interface NativePbxAudioPort {
  /** Sends one outbound (worker -> carrier) audio frame for `sessionId`. A
   * no-op for a session with no ready media socket. */
  sendAudio(sessionId: string, chunk: Uint8Array): void;
  /** Discards `sessionId`'s locally queued outbound audio and asks the PBX
   * to discard its own already-buffered audio for this leg. May throw if
   * the leg cannot currently confirm the flush (e.g. already closed) --
   * mirrors `VoiceMediaOutputSink.clear()`'s own contract. */
  flush(sessionId: string): void;
}

export interface NativeVoiceCallRouteOptions {
  sessionId: string;
  scopeId: string;
  /** The output-fence principal id this route's own AI audio is issued
   * under (SD §5.4 owner/epoch model, `../media/output-fence.ts`). */
  principalId: string;
  pbx: NativePbxAudioPort;
  /** Builds the duplex session against THIS route's own fence, so the
   * session's internal barge-in bridge (`RealtimeSharedGateBridge.
   * handleBargeIn`) and this route's own `handleBargeIn` below always
   * invalidate and PBX-flush the exact same fence instance -- never two
   * independently constructed ones that could disagree on generation. */
  createDuplexSession: (
    fence: VoiceMediaOutputFence,
  ) => NativeAudioDuplexSession;
  /** The wire sample rate of the PBX leg's own encoding (8000 for G.711) --
   * used only to convert an outbound chunk's byte length into a duration
   * for the fence's buffered-audio accounting; never assumed to be 16-bit
   * PCM (see `VoiceMediaOutputFence.writeEncoded`). */
  outputSampleRateHz: number;
  maxBufferedAudioMs?: number;
  vadRmsThreshold?: number;
}

const DEFAULT_MAX_BUFFERED_AUDIO_MS = 10_000;
/** Conservative default for 8-bit G.711 samples; real calibration is the
 * live-acceptance task's concern (UV-EXEC-027/028), not this wiring. */
const DEFAULT_VAD_RMS_THRESHOLD = 400;

/**
 * One attached call's native-route harness. Owns exactly one
 * `VoiceMediaOutputFence` and one `NativeAudioDuplexSession` for the
 * lifetime of this attachment -- never shared across sessions.
 */
export class NativeVoiceCallRoute {
  readonly fence: VoiceMediaOutputFence;
  private readonly duplexSession: NativeAudioDuplexSession;
  private readonly vad: VoiceVadEchoGate;
  private readonly unsubscribe: () => void;
  private activeResponseId: string | null = null;
  private activeItemId: string | null = null;
  private inSpeech = false;
  private closed = false;

  constructor(private readonly options: NativeVoiceCallRouteOptions) {
    const sink: VoiceMediaOutputSink = {
      clear: () => options.pbx.flush(options.sessionId),
      write: (chunk) => options.pbx.sendAudio(options.sessionId, chunk),
    };
    this.fence = new VoiceMediaOutputFence({
      sessionId: options.sessionId,
      scopeId: options.scopeId,
      sink,
      maxBufferedAudioMs:
        options.maxBufferedAudioMs ?? DEFAULT_MAX_BUFFERED_AUDIO_MS,
      initialOwner: "ai",
      initialPrincipalId: options.principalId,
    });
    this.duplexSession = options.createDuplexSession(this.fence);
    this.vad = new VoiceVadEchoGate({
      speechRmsThreshold:
        options.vadRmsThreshold ?? DEFAULT_VAD_RMS_THRESHOLD,
    });
    this.unsubscribe = this.duplexSession.onEvent((event) =>
      this.handleDuplexEvent(event),
    );
  }

  /**
   * Inbound carrier audio (already wire-encoded, e.g. G.711) for this
   * session. Always forwarded to the provider unconditionally -- VAD is
   * only ever a local turn/barge-in signal here (see
   * `VoiceVadEchoGate`'s own doc: it never discards a silent or
   * echo-flagged frame from the provider-bound stream, only from this
   * route's own barge-in decision).
   */
  handleInboundAudio(chunk: Uint8Array): void {
    if (this.closed) return;
    this.duplexSession.sendAudioFrame(chunk);
    const assessment = this.vad.assessPcm16(muLawToPcm16(chunk));
    if (assessment.speechCandidate && !assessment.likelyEcho) {
      if (!this.inSpeech) {
        this.inSpeech = true;
        this.handleBargeIn();
      }
    } else {
      this.inSpeech = false;
    }
  }

  isConnected(): boolean {
    return this.duplexSession.isConnected();
  }

  /**
   * The caller-audio-driven barge-in trigger itself (SD §5.3/§5.4):
   * 1. Local generation fence advance + synchronous PBX flush -- via
   *    `duplexSession.truncate()`'s own bridge when something was actually
   *    mid-playback (a trustworthy boundary to tell the provider about
   *    exists), or directly via `fence.localClear()` otherwise (nothing to
   *    truncate -- "unsupported truncate" stays safe by skipping the wire
   *    call entirely rather than fabricating a boundary).
   * 2. Provider response cancellation, strictly after step 1 settles.
   * Safe to call repeatedly (each step is independently idempotent) and
   * safe with nothing active (both steps become no-ops).
   */
  private handleBargeIn(): void {
    const itemId = this.activeItemId;
    const responseId = this.activeResponseId;
    this.activeItemId = null;
    if (itemId) {
      // `sentAudioMs` is this route's own best current estimate, never a
      // measured/confirmed cursor (none exists without a trusted PBX
      // playback-position marker) -- used only as the provider's own
      // truncation boundary, never as this fence's `confirmedAudioMs`
      // (which `markCompleted` below always leaves `null` with no cursor).
      const timing = responseId
        ? this.fence.getPlaybackTiming(responseId)
        : null;
      const audioEndMs = timing?.sentAudioMs ?? 0;
      this.duplexSession.truncate(itemId, audioEndMs).then(
        () => this.cancelActiveResponse(responseId),
        () => this.cancelActiveResponse(responseId),
      );
      return;
    }
    this.fence.localClear();
    this.cancelActiveResponse(responseId);
  }

  private cancelActiveResponse(responseId: string | null): void {
    this.activeResponseId = null;
    try {
      this.duplexSession.cancelResponse(responseId ?? undefined);
    } catch {
      // No active response (already completed/cancelled), or a stale id
      // raced ahead of this barge-in -- nothing left to cancel.
    }
  }

  private handleDuplexEvent(event: NativeVoiceDuplexEvent): void {
    switch (event.kind) {
      case "response_started":
        this.activeResponseId = event.responseId;
        return;
      case "audio_output": {
        // Late/stale audio for a response this route already cancelled (or
        // never saw start) must never reach the fence as if it were the
        // current playback.
        if (event.responseId !== this.activeResponseId) return;
        this.activeItemId = event.itemId;
        const access = this.fence.issueAccess(this.options.principalId);
        if (!access) return; // owner changed away from "ai" (e.g. handoff).
        const durationMs =
          (event.audio.length / this.options.outputSampleRateHz) * 1_000;
        this.fence.writeEncoded(
          access,
          event.responseId,
          event.audio,
          durationMs,
        );
        return;
      }
      case "response_terminal":
        if (event.responseId === this.activeResponseId) {
          this.fence.markCompleted(event.responseId);
          this.activeResponseId = null;
          this.activeItemId = null;
        }
        return;
      case "cancelled":
        if (event.responseId === this.activeResponseId) {
          this.activeResponseId = null;
          this.activeItemId = null;
        }
        return;
      case "ended":
        // Disconnection safety net: never leave this route's own output
        // owner claiming a generation the (now gone) transport can no
        // longer honor.
        this.fence.localClear();
        this.activeResponseId = null;
        this.activeItemId = null;
        return;
      default:
        return;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.fence.localClear();
    this.unsubscribe();
    this.duplexSession.terminate("closed_by_caller");
  }
}

export interface NativeVoiceRouteDecision {
  enabled: boolean;
  reason: string;
}

/**
 * Fail-closed-unless-configured gate for this worker's native audio route --
 * the same posture every other provider seam in this worker already uses
 * (`./provider-composition.ts`, `../dialogue/dialogue-provider-composition.
 * ts`). Disabled by default: an absent/non-"true"
 * `VOICE_NATIVE_ROUTE_ENABLED` never activates this route just because a
 * call was admitted, and a strict (staging/production) environment never
 * activates it at all -- no verified native-voice provider account exists
 * yet (`accountCapabilityVerified: false`, UV-EXEC-027/028 gate; see
 * `../providers/native-voice/openai-realtime-duplex-session.ts`), so there
 * is nothing a strict environment could honestly authorize this route to
 * reach regardless of this flag.
 */
export function composeNativeVoiceRoute(
  env: NodeJS.ProcessEnv = process.env,
): NativeVoiceRouteDecision {
  if (env.VOICE_NATIVE_ROUTE_ENABLED?.trim().toLowerCase() !== "true") {
    return {
      enabled: false,
      reason:
        "VOICE_NATIVE_ROUTE_ENABLED is not 'true'; the native audio route stays disabled by default until an admitted call explicitly opts in.",
    };
  }
  if (isStrictVoiceMediaEnvironment(env)) {
    return {
      enabled: false,
      reason:
        "No verified native-voice provider account exists yet (UV-EXEC-027/028); a staging/production environment never activates this route regardless of VOICE_NATIVE_ROUTE_ENABLED.",
    };
  }
  return { enabled: true, reason: "" };
}
