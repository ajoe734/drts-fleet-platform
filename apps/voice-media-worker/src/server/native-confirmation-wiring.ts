import type {
  VoiceCapabilityScope,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import type { PbxPlaybackFence } from "../pbx/external-media-socket";
import type { PbxGateway } from "../pbx/pbx-gateway";
import type { NativeVoiceToolProposalEvent } from "../providers/native-voice/duplex-transport";
import {
  wavToMuLawCarrierFrames,
  type NativeBookingWavRenderer,
} from "./native-booking-output";
import type { VoiceSessionProviderFactory } from "./session-composer";
import type {
  NativeConfirmationReadbackMeta,
  NativeVoiceToolCallMeta,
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
) => Promise<boolean>;

type NativeConfirmationWiringClient = Pick<
  VoiceApiClient,
  | "getSession"
  | "issueCapability"
  | "executeToolCall"
  | "markConfirmationReadbackCompleted"
>;

export interface NativeToolCallExecutorOptions {
  /** Whether a production-capable confirmation-readback player is actually
   * wired for this worker (SD §6.2 requires the final confirmation turn to
   * use controlled TTS or fixed-recording playback with real playback
   * completion -- never free-form native speech -- before a confirmation
   * may become armed). Defaults to `true` so existing callers that never
   * exercised this axis keep their prior behavior; `server.ts`'s real
   * `main()` wiring always passes the actually-computed value, which is
   * `false` in every environment today (no verified controlled-TTS/native-
   * readback vendor account exists yet, UV-EXEC-027/028). When `false`,
   * a successful `present_confirmation` result is downgraded here to an
   * honest `unavailable`/`CAPABILITY_UNAVAILABLE` outcome instead of being
   * passed through as `ok` with no way for this worker to ever actually
   * play or arm it -- the caller-facing fix for the
   * "confirmation permanently stuck at readback_playing" failure mode,
   * surfaced immediately instead of only much later as
   * `CONFIRMATION_NOT_ARMED` on the eventual mutation attempt. */
  confirmationReadbackAvailable?: boolean;
}

export function createNativeToolCallExecutor(
  voiceApiClient: Pick<
    VoiceApiClient,
    "getSession" | "issueCapability" | "executeToolCall"
  >,
  options: NativeToolCallExecutorOptions = {},
) {
  const confirmationReadbackAvailable =
    options.confirmationReadbackAvailable ?? true;
  return async (
    sessionId: string,
    toolCall: NativeVoiceToolProposalEvent["proposal"],
    callId: string,
    signal: AbortSignal,
    meta?: NativeVoiceToolCallMeta,
  ): Promise<VoiceToolExecutionResult> => {
    const { session } = await voiceApiClient.getSession(sessionId, signal);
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
    const result = await voiceApiClient.executeToolCall(
      sessionId,
      capability.token,
      {
        toolCall,
        trustedContext: buildTrustedExecutionContext({
          voiceSessionId: session.voiceSessionId,
          resourceScopeId: session.resourceScopeId,
          routeProfileVersion: session.routeProfileVersion,
          leaseEpoch: session.leaseEpoch,
          sessionVersion: session.sessionVersion,
          inputEpoch: session.inputEpoch ?? 0,
          lastProcessedInputSequence: session.lastAppliedControlSequence ?? 0,
          sourceUtteranceRefs: meta?.sourceUtteranceRefs
            ? [...meta.sourceUtteranceRefs]
            : [],
          providerConnectionGeneration: meta?.playbackGeneration ?? 1,
          providerCallId: callId,
        }),
      },
      signal,
    );
    if (
      toolCall.name === "present_confirmation" &&
      result.outcome === "ok" &&
      !confirmationReadbackAvailable
    ) {
      return {
        tool: result.tool,
        outcome: "unavailable",
        error_code: "CAPABILITY_UNAVAILABLE",
        error_message:
          "No production-capable confirmation readback player is configured on this worker; this transaction cannot be confirmed right now.",
        data: {},
        correlation_ref: result.correlation_ref,
      };
    }
    return result;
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
    return Boolean(ack.armed);
  };
}

async function sendCarrierFrame(
  pbxGateway: Pick<PbxGateway, "sendAudio">,
  sessionId: string,
  frame: Uint8Array,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(ok);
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
  return async ({ sessionId, text }, signal) => {
    if (!text.trim() || signal.aborted) return false;
    const wav = await renderWav({ sessionId, text }, signal);
    if (signal.aborted) return false;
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
      const sent = await sendCarrierFrame(pbxGateway, sessionId, frame, signal);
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
