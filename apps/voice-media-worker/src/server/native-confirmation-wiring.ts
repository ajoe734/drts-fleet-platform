import {
  VOICE_AGENT_TOOL_REGISTRY,
  type VoiceCapabilityScope,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import { VoiceMediaOutputFence } from "../media/output-fence";
import type { PbxPlaybackFence } from "../pbx/external-media-socket";
import type { PbxGateway } from "../pbx/pbx-gateway";
import type {
  NativeAudioDuplexSession,
  NativeVoiceToolProposalEvent,
} from "../providers/native-voice/duplex-transport";
import {
  wavToMuLawCarrierFrames,
  type NativeBookingWavRenderer,
} from "./native-booking-output";
import type { ConfirmationTtsAdapter } from "./provider-composition";
import type { VoiceSessionProviderFactory } from "./session-composer";
import {
  MAX_NATIVE_READBACK_AUDIO_MS,
  READBACK_STALLED,
  untilAborted,
  type NativeConfirmationReadbackMeta,
  type NativeVoiceToolCallMeta,
} from "./native-voice-route";
import {
  buildTrustedExecutionContext,
  scopeForVoiceTool,
  type VoiceApiClient,
} from "./voice-api-client";

export type NativeConfirmationReadbackAudioPlayer = (
  input: {
    sessionId: string;
    confirmationId: string;
    text: string;
    result: VoiceToolExecutionResult;
  },
  signal: AbortSignal,
  onTransmitted?: (frame: Uint8Array) => void,
) => Promise<boolean>;

export interface NativeToolCallExecutorOptions {
  /**
   * Whether authoritative confirmation readback audio playback is wired for
   * this worker. Defaults to `true` for backward-compatible unit callers;
   * `server.ts` passes `Boolean(playNativeConfirmationReadback)`. When `false`,
   * transactional (`prepare` and `confirm`) tools fail closed with
   * `CAPABILITY_UNAVAILABLE` and `suggested_next_actions: ["request_handoff"]`
   * without calling apps/api so no confirmation ever gets stuck in
   * `readback_playing`.
   */
  readonly confirmationReadbackAvailable?: boolean;
  readonly confirmationReadbackUnavailableReason?: string;
}

type NativeConfirmationWiringClient = Pick<
  VoiceApiClient,
  | "getSession"
  | "issueCapability"
  | "executeToolCall"
  | "markConfirmationReadbackCompleted"
>;

// Simplified forms the transcription may return for the words below.
const TRADITIONAL: Readonly<Record<string, string>> = {
  对: "對",
  没: "沒",
  错: "錯",
  问: "問",
  题: "題",
  这: "這",
  样: "樣",
  确: "確",
  认: "認",
  订: "訂",
  预: "預",
  约: "約",
  车: "車",
  帮: "幫",
  烦: "煩",
  谢: "謝",
  单: "單",
  请: "請",
  么: "麼",
};
// Words must not combine freely: 好 also means "very" (好麻煩), and 是 between
// two equal words concedes a point before an objection (好是好). So 麻煩 needs
// its object, and 是 or 行 without 的 only opens an answer or repeats itself.
const PARTICLES = "(?:啊|喔|哦|呀|啦)*";
const AGREEMENT = `(?:(?:好的|好|對的|對|是的|可以的|可以|沒錯|沒有錯|沒問題|沒有問題|正確|確認|確定|同意|就照這樣|照這樣|就這樣|ok|okay|yes)${PARTICLES})+`;
const YES = `(?:是${PARTICLES}(?:,?是${PARTICLES})*|行${PARTICLES}(?:,?行${PARTICLES})*)`;
const COURTESY = `(?:(?:麻煩你|麻煩您|拜託|謝謝你|謝謝您|謝謝|(?:麻煩|請)?幫我(?:預約|訂車|叫車|安排|送出|下單))${PARTICLES})`;
const EXPLICIT_CONSENT = new RegExp(
  `^(?:(?:嗯|恩|啊|喔|哦),?)*(?:${AGREEMENT}|${YES})${COURTESY}*(?:,(?:${AGREEMENT}${COURTESY}*|${COURTESY}+))*$`,
  "u",
);

/** True only if everything the caller was heard to say is plain agreement.
 * An allowlist: a negation, correction, question, hedge, unknown word or
 * missing transcript is never consent. In particular 要 alone may be the end
 * of 不要, and 對了 changes the subject. */
export function isExplicitConsent(transcript: string | undefined): boolean {
  if (!transcript) return false;
  const text = transcript
    .normalize("NFKC")
    .toLowerCase()
    // A question or a trailing-off voice is no agreement.
    .replace(/\?|\.{2,}/gu, "嗎")
    .replace(/[\p{Z}\s]/gu, "")
    // A pause separates statements: 是，沒錯 agrees, 是沒錯 only concedes.
    .replace(/\p{P}+/gu, ",")
    .replace(/^,|,$/gu, "")
    .replace(/./gu, (char) => TRADITIONAL[char] ?? char);
  return text.length <= 40 && EXPLICIT_CONSENT.test(text);
}

const DEFAULT_READBACK_UNAVAILABLE_MESSAGE =
  "Confirmation readback audio playback is not configured; transactional requests cannot be confirmed and require human agent assistance.";

export function createNativeToolCallExecutor(
  voiceApiClient: Pick<
    VoiceApiClient,
    "getSession" | "issueCapability" | "executeToolCall"
  >,
  options: NativeToolCallExecutorOptions = {},
) {
  const confirmationReadbackAvailable =
    options.confirmationReadbackAvailable ?? true;
  const unavailableMessage =
    options.confirmationReadbackUnavailableReason?.trim() ||
    DEFAULT_READBACK_UNAVAILABLE_MESSAGE;

  return async (
    sessionId: string,
    toolCall: NativeVoiceToolProposalEvent["proposal"],
    callId: string,
    signal: AbortSignal,
    meta?: NativeVoiceToolCallMeta,
  ): Promise<VoiceToolExecutionResult> => {
    // Started before the admission calls, so both waits overlap.
    const heard =
      toolCall.name === "respond_to_confirmation" &&
      toolCall.args.decision === "confirm" &&
      meta?.confirmationUtterance
        ? meta.confirmationTranscript?.().catch(() => undefined)
        : undefined;
    const def = VOICE_AGENT_TOOL_REGISTRY[toolCall.name];
    if (
      !confirmationReadbackAvailable &&
      (def?.executionMode === "prepare" || def?.executionMode === "confirm")
    ) {
      return {
        tool: toolCall.name,
        outcome: "unavailable",
        error_code: "CAPABILITY_UNAVAILABLE",
        error_message: unavailableMessage,
        retryable: false,
        suggested_next_actions: ["request_handoff"],
        data: {
          reason: "confirmation_readback_unavailable",
          handoff_required: true,
          handoff_reason: "provider_unavailable",
        },
        correlation_ref: callId,
      };
    }

    const requireCurrentConnection = () => {
      signal.throwIfAborted();
      if (meta?.isConnectionCurrent?.() === false)
        throw new Error("Provider connection changed during tool admission.");
    };
    const { session } = await voiceApiClient.getSession(sessionId, signal);
    requireCurrentConnection();
    meta?.checkSession?.(session);
    const scopes: VoiceCapabilityScope[] = [
      "session_execute",
      scopeForVoiceTool(toolCall.name),
    ];
    const capability = await voiceApiClient.issueCapability(
      {
        voiceSessionId: sessionId,
        resourceScopeId: session.resourceScopeId,
        routeProfileVersion: session.routeProfileVersion,
        leaseEpoch: session.leaseEpoch,
        scopes,
      },
      signal,
    );
    requireCurrentConnection();
    // The model's own arguments cannot vouch for what the caller said. This
    // only ever lowers a confirm. Every other decision passes unchanged.
    let call = toolCall;
    if (heard && call.name === "respond_to_confirmation") {
      const consented = isExplicitConsent(await heard);
      requireCurrentConnection();
      if (!consented)
        call = { ...call, args: { ...call.args, decision: "unclear" } };
    }
    const lowered = call !== toolCall;
    // Zero marks an unknown transport generation. Playback has its own fence.
    const generation = meta?.providerConnectionGeneration ?? 0;
    const hasGeneration = Number.isSafeInteger(generation) && generation > 0;
    // A new onset or ownership change during either await invalidates the
    // queued decision. Let the API reject the unproven call without consuming.
    const current =
      meta?.isConfirmationCurrent?.(session.leaseEpoch) &&
      !meta?.confirmationSignal?.aborted;
    // A lowered decision keeps its source, but no longer attests consent.
    const evidence =
      current && !lowered ? meta?.confirmationUtterance : undefined;
    // A checked single-input confirmation keeps its own request binding,
    // including Gemini's isolated decision on a separate socket.
    const providerResponseId =
      evidence?.providerResponseId ??
      (hasGeneration ? meta?.providerResponseId : undefined);
    const confirmingWithEvidence = Boolean(
      evidence && meta?.confirmationSignal,
    );
    const executeSignal = confirmingWithEvidence
      ? AbortSignal.any([signal, meta!.confirmationSignal!])
      : signal;
    try {
      meta?.onDispatch?.();
      return await voiceApiClient.executeToolCall(
        sessionId,
        capability.token,
        {
          toolCall: call,
          trustedContext: buildTrustedExecutionContext({
            voiceSessionId: session.voiceSessionId,
            resourceScopeId: session.resourceScopeId,
            routeProfileVersion: session.routeProfileVersion,
            leaseEpoch: session.leaseEpoch,
            sessionVersion: session.sessionVersion,
            inputEpoch: session.inputEpoch ?? 0,
            lastProcessedInputSequence: session.lastAppliedControlSequence ?? 0,
            sourceUtteranceRefs:
              meta?.confirmationUtterance && !current
                ? []
                : [...(meta?.sourceUtteranceRefs ?? [])],
            confirmationUtterance: evidence,
            ...(providerResponseId ? { providerResponseId } : {}),
            providerConnectionGeneration: hasGeneration ? generation : 0,
            providerCallId: callId,
          }),
        },
        executeSignal,
      );
    } catch (err) {
      if (
        confirmingWithEvidence &&
        meta?.confirmationSignal?.aborted &&
        !signal.aborted
      ) {
        return {
          tool: toolCall.name,
          outcome: "pending",
          error_code: "OPERATION_PENDING",
          error_message:
            "Confirmation decision was superseded while in flight; reconcile operation status via get_operation_status instead of assuming rollback.",
          retryable: true,
          suggested_next_actions: ["get_operation_status"],
          data: {
            ...(toolCall.name === "respond_to_confirmation"
              ? { proposal_ref: toolCall.args.proposal_ref }
              : {}),
            status: "unknown",
            recovery_required: true,
          },
          correlation_ref: callId,
        };
      }
      throw err;
    }
  };
}

export function createNativeConfirmationReadbackPlayer(options: {
  voiceApiClient: NativeConfirmationWiringClient;
  playAudio: NativeConfirmationReadbackAudioPlayer;
}) {
  return async (
    sessionId: string,
    result: VoiceToolExecutionResult,
    signal: AbortSignal,
    meta?: NativeConfirmationReadbackMeta,
  ): Promise<boolean> => {
    if (signal.aborted || result.outcome !== "ok") return false;
    if (meta?.notice !== undefined)
      // A fixed sentence from the worker. It never arms a confirmation.
      return options.playAudio(
        {
          sessionId,
          confirmationId: "notice",
          text: meta.notice,
          result,
        },
        signal,
        meta.onReadbackFrameTransmitted,
      );
    const confirmationId =
      typeof result.data.confirmation_id === "string"
        ? result.data.confirmation_id.trim()
        : "";
    if (!confirmationId) return false;
    const text =
      typeof result.data.authoritative_readback === "string" &&
      result.data.authoritative_readback.trim()
        ? result.data.authoritative_readback.trim()
        : typeof result.data.readback_summary === "string"
          ? result.data.readback_summary.trim()
          : "";

    const played = await options.playAudio(
      {
        sessionId,
        confirmationId,
        text,
        result,
      },
      signal,
      meta?.onReadbackFrameTransmitted,
    );
    if (!played || signal.aborted) return false;

    const { session } = await options.voiceApiClient.getSession(
      sessionId,
      signal,
    );
    if (signal.aborted) return false;
    const capability = await options.voiceApiClient.issueCapability(
      {
        voiceSessionId: sessionId,
        resourceScopeId: session.resourceScopeId,
        routeProfileVersion: session.routeProfileVersion,
        leaseEpoch: session.leaseEpoch,
        scopes: ["session_execute"],
      },
      signal,
    );
    if (signal.aborted) return false;

    const ack = await options.voiceApiClient.markConfirmationReadbackCompleted(
      sessionId,
      capability.token,
      confirmationId,
      {
        playbackSequence: meta?.playbackSequence ?? 1,
        playbackGeneration: meta?.playbackGeneration ?? 1,
      },
      signal,
    );
    if (
      signal.aborted ||
      ack.armed !== true ||
      ack.confirmationId !== confirmationId ||
      ack.playbackSequence !== (meta?.playbackSequence ?? 1) ||
      ack.playbackGeneration !== (meta?.playbackGeneration ?? 1)
    )
      return false;
    meta?.onArmed?.(session.leaseEpoch);
    return true;
  };
}

async function sendCarrierFrame(
  pbxGateway: Pick<PbxGateway, "sendAudio">,
  sessionId: string,
  frame: Uint8Array,
  signal: AbortSignal,
  onTransmitted?: (frame: Uint8Array) => void,
): Promise<boolean> {
  if (signal.aborted) return false;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      // A synchronous callback and a non-queued return may both signal
      // success. Record this carrier frame once, never on XOFF or discard.
      if (ok && !signal.aborted) {
        try {
          onTransmitted?.(frame);
        } catch {
          resolve(false);
          return;
        }
      }
      resolve(ok && !signal.aborted);
    };
    const onAbort = () => finish(false);
    signal.addEventListener("abort", onAbort, { once: true });
    const status = pbxGateway.sendAudio(
      sessionId,
      frame,
      () => finish(true),
      () => finish(false),
    );
    if (status !== "queued") {
      finish(true);
    }
  });
}

export function createRuntimeConfirmationWavRenderer(
  providerFactory: Pick<VoiceSessionProviderFactory, "createAdapters">,
  isProductionCapable: boolean,
): NativeBookingWavRenderer | undefined {
  if (!isProductionCapable) return undefined;
  return async ({ sessionId, text }, signal) => {
    signal.throwIfAborted();
    const { ttsAdapter } = providerFactory.createAdapters(sessionId);
    if (!ttsAdapter?.isProductionCapable) {
      throw new Error(
        `TTS adapter '${ttsAdapter?.providerName ?? "unknown"}' is not production-capable.`,
      );
    }
    const playback = await ttsAdapter.synthesize({
      sessionId,
      text,
      languageCode: "zh-TW",
      generation: 1,
    });
    signal.throwIfAborted();
    const chunks = playback.audioChunks.filter((c) => c.byteLength > 0);
    if (chunks.length === 0) {
      throw new Error(
        "TTS adapter returned no audio chunks for confirmation readback.",
      );
    }
    const totalLength = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    const merged = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  };
}

interface Rendering {
  readonly text: string;
  readonly wav: Promise<Uint8Array>;
  readonly cancel: { abort(): void };
  readonly expiry: ReturnType<typeof setTimeout>;
}
/** The synthesis itself may take 15 s. The text is dropped soon after. */
const SLOW_RENDERING_KEPT_MS = 20_000;

export function createPbxConfirmationReadbackAudioPlayer(
  pbxGateway: Pick<PbxGateway, "sendAudio"> &
    Partial<
      Pick<
        PbxGateway,
        | "capturePlaybackFence"
        | "awaitPlaybackBoundary"
        | "isRecordingNoticeCurrent"
      >
    >,
  renderWav: NativeBookingWavRenderer,
): NativeConfirmationReadbackAudioPlayer {
  // A synthesis slower than the caller can be left waiting. The retry asks
  // again and takes whichever arrives first. Never kept for anything else.
  const slow = new Map<string, Rendering>();
  const takeSlow = (sessionId: string, text: string) => {
    const kept = slow.get(sessionId);
    if (!kept) return;
    slow.delete(sessionId);
    clearTimeout(kept.expiry);
    if (kept.text === text) return kept;
    kept.cancel.abort();
    return;
  };
  const renderOnce = async (
    sessionId: string,
    text: string,
    signal: AbortSignal,
  ): Promise<Uint8Array> => {
    const kept = takeSlow(sessionId, text);
    const cancel = new AbortController();
    const fresh = renderWav({ sessionId, text }, cancel.signal);
    const wav = kept ? Promise.any([kept.wav, fresh]) : fresh;
    // Also handled when nobody waits for it any more.
    wav.catch(() => undefined);
    try {
      return await untilAborted(wav, signal);
    } finally {
      const cancelAll = () => {
        cancel.abort();
        kept?.cancel.abort();
      };
      if (signal.reason === READBACK_STALLED) {
        const rendering: Rendering = {
          text,
          wav,
          cancel: { abort: cancelAll },
          expiry: setTimeout(() => {
            if (slow.get(sessionId) === rendering) slow.delete(sessionId);
            cancelAll();
          }, SLOW_RENDERING_KEPT_MS),
        };
        slow.set(sessionId, rendering);
      } else cancelAll();
    }
  };

  return async ({ sessionId, text }, signal, onTransmitted) => {
    if (!text.trim() || signal.aborted) return false;
    let wav: Uint8Array;
    try {
      wav = await renderOnce(sessionId, text, signal);
    } catch (error) {
      if (signal.aborted) return false;
      throw error;
    }
    const frames = wavToMuLawCarrierFrames(wav);
    if (!frames || frames.length === 0) return false;

    let fence: PbxPlaybackFence | undefined;
    if (typeof pbxGateway.capturePlaybackFence === "function") {
      try {
        fence = pbxGateway.capturePlaybackFence(sessionId);
      } catch {
        return false;
      }
    }

    for (const frame of frames) {
      const sent = await sendCarrierFrame(
        pbxGateway,
        sessionId,
        frame,
        signal,
        onTransmitted,
      );
      if (!sent) return false;
    }

    if (fence && typeof pbxGateway.awaitPlaybackBoundary === "function") {
      try {
        await pbxGateway.awaitPlaybackBoundary(sessionId, fence, signal);
      } catch {
        return false;
      }
      if (signal.aborted) return false;
      if (
        typeof pbxGateway.isRecordingNoticeCurrent === "function" &&
        !pbxGateway.isRecordingNoticeCurrent(sessionId, fence)
      ) {
        return false;
      }
    }

    return !signal.aborted;
  };
}

export function createConfirmationTtsWavRenderer(
  adapter: ConfirmationTtsAdapter,
): NativeBookingWavRenderer | undefined {
  if (!adapter.isProductionCapable) return undefined;
  return async ({ sessionId, text }, signal) => {
    signal.throwIfAborted();
    return adapter.synthesizeWav(
      { sessionId, text, languageCode: "zh-TW" },
      signal,
    );
  };
}

const MULAW_CARRIER_FRAME_BYTES = 160;
const MULAW_SILENCE_BYTE = 0xff;
const DEFAULT_MULAW_SAMPLE_RATE_HZ = 8_000;

function splitMuLawCarrierFrames(
  chunks: readonly Uint8Array[],
): readonly Uint8Array[] {
  const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  if (totalBytes === 0) return [];
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const frames: Uint8Array[] = [];
  for (let pos = 0; pos < merged.byteLength; pos += MULAW_CARRIER_FRAME_BYTES) {
    const end = Math.min(pos + MULAW_CARRIER_FRAME_BYTES, merged.byteLength);
    if (end - pos === MULAW_CARRIER_FRAME_BYTES) {
      frames.push(merged.subarray(pos, end));
    } else {
      const padded = new Uint8Array(MULAW_CARRIER_FRAME_BYTES);
      padded.fill(MULAW_SILENCE_BYTE);
      padded.set(merged.subarray(pos, end), 0);
      frames.push(padded);
    }
  }
  return frames;
}

/**
 * Plays authoritative confirmation readback over the PBX carrier leg using
 * audio synthesized through an isolated native duplex session. Arms only
 * after real G.711 μ-law audio chunks are received, transmitted frame-by-frame
 * to the PBX, drained past `awaitPlaybackBoundary`, and verified still current
 * via `isRecordingNoticeCurrent`. Fails closed on empty audio, provider error,
 * cancellation, barge-in abort, or stale fence.
 */
export function createNativeDuplexConfirmationReadbackAudioPlayer(
  pbxGateway: Pick<PbxGateway, "sendAudio"> &
    Partial<
      Pick<
        PbxGateway,
        | "capturePlaybackFence"
        | "awaitPlaybackBoundary"
        | "isRecordingNoticeCurrent"
      >
    >,
  createDuplexSession: (
    sessionId: string,
    fence: VoiceMediaOutputFence,
  ) => NativeAudioDuplexSession,
  options?: {
    readonly maxAudioMs?: number;
    readonly sampleRateHz?: number;
  },
): NativeConfirmationReadbackAudioPlayer {
  const maxAudioMs = options?.maxAudioMs ?? MAX_NATIVE_READBACK_AUDIO_MS;
  const sampleRateHz = options?.sampleRateHz ?? DEFAULT_MULAW_SAMPLE_RATE_HZ;
  const maxBytes = Math.floor((sampleRateHz * maxAudioMs) / 1_000);

  return async ({ sessionId, confirmationId, text }, signal, onTransmitted) => {
    const trimmed = text.trim();
    if (!trimmed || signal.aborted) return false;

    let fence: PbxPlaybackFence | undefined;
    if (typeof pbxGateway.capturePlaybackFence === "function") {
      try {
        fence = pbxGateway.capturePlaybackFence(sessionId);
      } catch {
        return false;
      }
    }

    const readbackSessionId = `${sessionId}:readback:${confirmationId}`;
    const localFence = new VoiceMediaOutputFence({
      sessionId: readbackSessionId,
      scopeId: sessionId,
      maxBufferedAudioMs: maxAudioMs,
      sink: { clear: () => undefined, write: () => undefined },
    });
    const duplexSession = createDuplexSession(readbackSessionId, localFence);

    const audioChunks: Uint8Array[] = [];
    let totalBytes = 0;

    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    let readySettled = false;
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = () => {
        if (readySettled) return;
        readySettled = true;
        resolve();
      };
      rejectReady = (error: Error) => {
        if (readySettled) return;
        readySettled = true;
        reject(error);
      };
    });
    // Attach a no-op rejection handler so aborting/failing before awaiting
    // `readyPromise` (or when `isConnected()` skips awaiting it) never triggers
    // Node.js `unhandledRejection`.
    readyPromise.catch(() => undefined);

    let resolveCompleted!: () => void;
    let rejectCompleted!: (error: Error) => void;
    let completedSettled = false;
    const completedPromise = new Promise<void>((resolve, reject) => {
      resolveCompleted = () => {
        if (completedSettled) return;
        completedSettled = true;
        resolve();
      };
      rejectCompleted = (error: Error) => {
        if (completedSettled) return;
        completedSettled = true;
        reject(error);
      };
    });
    // Attach a no-op rejection handler so rejecting during connect/ready never
    // leaves `completedPromise` unhandled before `await completedPromise`.
    completedPromise.catch(() => undefined);

    const onAbort = () => {
      const err = new Error("confirmation_readback_aborted");
      rejectReady(err);
      rejectCompleted(err);
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const unsubscribe = duplexSession.onEvent((event) => {
      switch (event.kind) {
        case "session_ready":
          resolveReady();
          return;
        case "audio_output":
          if (event.audio.byteLength > 0) {
            totalBytes += event.audio.byteLength;
            if (totalBytes > maxBytes) {
              rejectCompleted(
                new Error("confirmation_readback_audio_limit_exceeded"),
              );
              return;
            }
            audioChunks.push(event.audio);
          }
          return;
        case "response_terminal":
          if (event.status === "completed") {
            resolveCompleted();
          } else {
            rejectCompleted(new Error(`confirmation_readback_${event.status}`));
          }
          return;
        case "cancelled":
        case "ended":
        case "error": {
          const err = new Error(`confirmation_readback_${event.kind}`);
          rejectReady(err);
          rejectCompleted(err);
          return;
        }
        default:
          return;
      }
    });

    try {
      // Abort must reach finally even if the isolated socket never opens.
      // terminate() there also settles the outstanding connect attempt.
      await Promise.race([duplexSession.connect(), readyPromise]);
      if (signal.aborted) return false;
      if (!duplexSession.isConnected()) {
        await readyPromise;
      }
      if (signal.aborted) return false;
      if (typeof duplexSession.appendApplicationEvent !== "function") {
        return false;
      }
      duplexSession.appendApplicationEvent({
        event_ref: `evt_rb_req_${confirmationId.slice(0, 16)}`,
        session_ref: sessionId,
        event_sequence: 0,
        event_type: "confirmation_readback_request",
        public_projection: {
          confirmation_id: confirmationId,
          authoritative_readback: trimmed,
          verbatim_only: true,
        },
        occurred_at: new Date().toISOString(),
      });
      duplexSession.requestResponse();
      await completedPromise;
    } catch {
      return false;
    } finally {
      signal.removeEventListener("abort", onAbort);
      unsubscribe();
      try {
        duplexSession.terminate("closed_by_caller");
      } catch {
        // Best-effort teardown of isolated readback synthesis session.
      }
    }

    if (signal.aborted || totalBytes === 0) return false;
    const frames = splitMuLawCarrierFrames(audioChunks);
    if (frames.length === 0) return false;

    if (
      fence &&
      typeof pbxGateway.isRecordingNoticeCurrent === "function" &&
      !pbxGateway.isRecordingNoticeCurrent(sessionId, fence)
    ) {
      return false;
    }

    for (const frame of frames) {
      const sent = await sendCarrierFrame(
        pbxGateway,
        sessionId,
        frame,
        signal,
        onTransmitted,
      );
      if (!sent) return false;
    }

    if (fence && typeof pbxGateway.awaitPlaybackBoundary === "function") {
      try {
        await pbxGateway.awaitPlaybackBoundary(sessionId, fence, signal);
      } catch {
        return false;
      }
      if (signal.aborted) return false;
      if (
        typeof pbxGateway.isRecordingNoticeCurrent === "function" &&
        !pbxGateway.isRecordingNoticeCurrent(sessionId, fence)
      ) {
        return false;
      }
    }

    return !signal.aborted;
  };
}
