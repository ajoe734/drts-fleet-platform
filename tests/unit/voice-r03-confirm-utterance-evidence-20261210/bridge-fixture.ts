import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import type {
  VoiceAgentToolCall,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import {
  attachNativeVoiceCallBridge,
  type NativeVoiceCallBridgeSource,
  type NativePbxAudioPort,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import {
  createNativeConfirmationReadbackPlayer,
  createNativeDuplexConfirmationReadbackAudioPlayer,
  createNativeToolCallExecutor,
  createPbxConfirmationReadbackAudioPlayer,
  type NativeConfirmationReadbackAudioPlayer,
} from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

// Independent 8 kHz waveforms keep the positive caller control distinct from
// the transmitted prompt, including after G.711 quantization or a frame shift.
export function readbackPcm(samples = 320): Int16Array {
  return Int16Array.from({ length: samples }, (_, i) => {
    const t = (2 * Math.PI * i) / 8_000;
    return Math.round(6_500 * Math.sin(413 * t) + 3_000 * Math.sin(727 * t));
  });
}

export function makeValidAsteriskWav(sampleCount = 320): Uint8Array {
  const dataBytes = sampleCount * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8_000, true);
  view.setUint32(28, 16_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  const samples = readbackPcm(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    view.setInt16(44 + i * 2, samples[i]!, true);
  }
  return new Uint8Array(buf);
}

export function reflectReadback(
  sent: readonly Uint8Array[],
  gain = 0.45,
  length = 160,
): Uint8Array {
  const outgoing = muLawToPcm16(
    Uint8Array.from(sent.flatMap((frame) => [...frame])),
  );
  // The caller leg receives only these two delayed, scaled copies of playback.
  return pcm16ToMuLaw(
    Int16Array.from({ length }, (_, i) =>
      Math.round(0.55 * (outgoing[69 + i]! + gain * outgoing[60 + i]!)),
    ),
  );
}

export function makeSpeechMuLawFrame(frequency = 233): Uint8Array {
  return pcm16ToMuLaw(
    Int16Array.from({ length: 160 }, (_, i) => {
      const t = (2 * Math.PI * i) / 8_000;
      return Math.round(
        7_000 * Math.sin(frequency * t) + 2_500 * Math.sin(1_123 * t),
      );
    }),
  );
}

/** An eight-second rendering with a silent lead-in. Only carrier bytes that
 * actually crossed the player boundary contribute to the returning packet. */
export const longReflectionCases = [
  [2945, 40, 1, 4800],
  [3360, 96, 0.85, 4800],
  [3200, 80, -1, 4800],
  [2945, 40, 1, 52000],
  [3360, 96, 0.85, 52000],
  [3200, 80, -1, 52000],
] as const;

export const threePathCases = [
  ["wav", 4800, 4800],
  ["native", 4800, 4800],
  ["wav", 4800, 64000],
  ["native", 4800, 64000],
  ["wav", 52000, 64000],
  ["native", 52000, 64000],
] as const;

// Synthesis is external. The production player still splits and transmits
// the audio, and only its carrier bytes can be reflected into the caller leg.
function readbackDuplex(audio: Uint8Array): NativeAudioDuplexSession {
  let listener: (event: NativeVoiceDuplexEvent) => void;
  return {
    candidateId: "r03-readback",
    supportsInputTranscript: false,
    connect: async () => {},
    reconnect: async () => {},
    isConnected: () => true,
    isTerminated: () => false,
    appendApplicationEvent: () => {},
    sendAudioFrame: () => {},
    clearInput: () => {},
    commitInput: () => {},
    cancelResponse: () => {},
    terminate: () => {},
    truncate: async () => {
      throw new Error("Unexpected readback truncation");
    },
    onEvent(fn) {
      listener = fn;
      return () => {};
    },
    requestResponse() {
      listener({
        kind: "audio_output",
        audio,
        sequence: 0,
        responseId: "rb",
        itemId: "item",
        outputIndex: 0,
        contentIndex: 0,
      });
      listener({
        kind: "response_terminal",
        status: "completed",
        responseId: "rb",
      });
    },
  };
}

export function mandarinReadback(
  kind: "wav" | "native",
  samples: number,
  total: number,
) {
  const sent: Uint8Array[] = [];
  const carrier: Pick<NativePbxAudioPort, "sendAudio"> = {
    sendAudio: (_id, chunk, transmitted) => {
      sent.push(chunk.slice());
      transmitted?.();
    },
  };
  const audio = Buffer.alloc(total, 0xff);
  readFileSync("tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw").copy(
    audio,
    total - samples,
    0,
    samples,
  );
  if (kind === "native") {
    return {
      sent,
      player: createNativeDuplexConfirmationReadbackAudioPlayer(carrier, () =>
        readbackDuplex(audio),
      ),
    };
  }
  const pcm = muLawToPcm16(audio);
  const wav = makeValidAsteriskWav(total);
  const view = new DataView(wav.buffer);
  for (let i = 0; i < total; i++) view.setInt16(44 + 2 * i, pcm[i]!, true);
  return {
    sent,
    player: createPbxConfirmationReadbackAudioPlayer(carrier, async () => wav),
  };
}

// In these returns the delayed copies partially cancel. No pair alone
// explains the single packet at 4160, even though all of it came from TTS.
const cancellingReturns = [
  { start: 4160, packets: 1, first: 12, second: 48 },
  { start: 4160, packets: 2, first: 12, second: 48 },
  { start: 3840, packets: 4, first: 12, second: 48 },
  { start: 2702, packets: 1, first: 69, second: 97 },
];

export const cancellingEchoCases = threePathCases.flatMap(
  ([kind, samples, total]) =>
    cancellingReturns.map((echo) => [kind, samples, total, echo] as const),
);

export function threePathEcho(
  sent: readonly Uint8Array[],
  samples: number,
  { start: offset, first, second, packets } = {
    start: 1120,
    first: 40,
    second: 96,
    packets: 4,
  },
) {
  const pcm = muLawToPcm16(Buffer.concat(sent));
  const start = pcm.length - samples + offset;
  return Array.from({ length: packets }, (_, frame) =>
    pcm16ToMuLaw(
      Int16Array.from({ length: 160 }, (_, i) => {
        const k = start + frame * 160 + i;
        return Math.round(
          0.4 * (pcm[k]! + 0.85 * pcm[k - first]! + 0.7 * pcm[k - second]!),
        );
      }),
    ),
  );
}

export function longReadback(samples: number) {
  const { sent, player } = mandarinReadback("wav", samples, 64000);
  const prefix = 64000 - samples;
  return {
    sent,
    player,
    reflection(offset: number, delay: number, gain: number) {
      const played = muLawToPcm16(Buffer.concat(sent));
      const start = prefix + offset;
      return pcm16ToMuLaw(
        Int16Array.from({ length: 160 }, (_, i) =>
          Math.round(
            0.55 * (played[start + i]! + gain * played[start + i - delay]!),
          ),
        ),
      );
    },
  };
}

/** Two acoustically different renderings of the same proposal. Only the
 * actual PBX frames, after conversion by the production player, are replayed. */
export function differentReadbackRenderings(varyFirst = true) {
  const sent: Uint8Array[] = [];
  const player = createPbxConfirmationReadbackAudioPlayer(
    {
      sendAudio: (_id, chunk, onTransmitted) => {
        sent.push(chunk.slice());
        onTransmitted?.();
      },
    },
    async () => {
      const wav = makeValidAsteriskWav(1600);
      if (varyFirst && sent.length === 0) {
        const samples = muLawToPcm16(makeSpeechMuLawFrame());
        const view = new DataView(wav.buffer);
        for (let i = 0; i < 1600; i++)
          view.setInt16(44 + 2 * i, samples[i % samples.length]!, true);
      }
      return wav;
    },
  );
  return { sent, player };
}

// Same 34-sample period as the post-arm OpenAI and Gemini probes.
// Its fundamental is close to 233 Hz, so use 329 Hz for a distinct caller.
export function followUpAudio() {
  return Uint8Array.from({ length: 1600 }, (_, i) =>
    i % 34 < 17 ? 0x1e : 0x9e,
  );
}

export function transmitReadback(onTransmitted?: (frame: Uint8Array) => void) {
  const audio = pcm16ToMuLaw(readbackPcm());
  for (let offset = 0; offset < audio.length; offset += 160) {
    onTransmitted?.(audio.slice(offset, offset + 160));
  }
}

/** Only external PBX, duplex provider and HTTP transport are replaced. */
export function createR03Bridge(
  sessionId: string,
  api: Pick<
    VoiceApiClient,
    | "getSession"
    | "issueCapability"
    | "executeToolCall"
    | "markConfirmationReadbackCompleted"
  >,
  playAudio: NativeConfirmationReadbackAudioPlayer = async (
    _input,
    signal,
    onTransmitted,
  ) => {
    if (signal.aborted) return false;
    transmitReadback(onTransmitted);
    return true;
  },
  supportsInputTranscript = false,
  sendAudio?: NativePbxAudioPort["sendAudio"],
) {
  const listeners = new Set<(event: NativeVoiceDuplexEvent) => void>();
  const results = new Map<string, VoiceToolExecutionResult>();
  const events: Array<{ event_type: string }> = [];
  const requests: {
    requestId: string;
    audio: Uint8Array;
    signal: AbortSignal;
  }[] = [];
  const session: NativeAudioDuplexSession = {
    requestConfirmationDecision(input, signal) {
      requests.push({
        requestId: input.requestId,
        audio: input.audio.slice(),
        signal,
      });
    },
    // The caller of this fixture always gives plain consent.
    confirmationTranscript: async () => "對",
    candidateId: "r03-external-provider",
    supportsInputTranscript,
    isConnected: () => true,
    isTerminated: () => false,
    connect: async () => {},
    reconnect: async () => {},
    sendAudioFrame: () => {},
    commitInput: () => {},
    clearInput: () => {},
    truncate: async () => ({
      itemId: "r03",
      audioEndMs: 0,
      truncatedAt: new Date().toISOString(),
      reason: "caller_barge_in",
    }),
    cancelResponse: () => {},
    requestResponse: () => {},
    terminate: () => {},
    onEvent: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    submitToolResult: (id, result) => {
      results.set(id, result);
    },
    appendApplicationEvent: (event) => {
      events.push(event);
    },
  };
  const sentFrames: Uint8Array[] = [];
  class Source extends EventEmitter {
    sendAudio: NativePbxAudioPort["sendAudio"] = (
      id,
      chunk,
      sent,
      discarded,
    ) => {
      const transmit = () => {
        sentFrames.push(chunk.slice());
        sent?.();
      };
      if (sendAudio) return sendAudio(id, chunk, transmit, discarded);
      transmit();
    };
    flush() {}
  }
  const source = new Source();
  const execute = createNativeToolCallExecutor(api);
  const readback = createNativeConfirmationReadbackPlayer({
    voiceApiClient: api,
    playAudio,
  });
  const bridge = attachNativeVoiceCallBridge(
    source as unknown as NativeVoiceCallBridgeSource,
    {
      decision: { enabled: true, reason: "" },
      createDuplexSession: () => session,
      executeToolCall: execute,
      playConfirmationReadback: readback,
    },
  );
  source.emit("media.started", { sessionId, format: "ulaw" });
  source.emit("media.ready", { sessionId });
  source.emit("call.media_attached", { sessionId });
  const emit = (event: NativeVoiceDuplexEvent) => {
    for (const listener of listeners) listener(event);
  };
  const inbound = (chunk: Uint8Array) =>
    source.emit("audio.inbound", { sessionId, chunk });
  let sequence = 0;
  return {
    events,
    bridge,
    emit,
    inbound,
    requests,
    sentFrames,
    followUp(chunks: Uint8Array[]) {
      const responseId = `follow_${++sequence}`;
      emit({ kind: "response_started", responseId });
      chunks.forEach((audio, index) =>
        emit({
          kind: "audio_output",
          responseId,
          itemId: responseId,
          audio,
          sequence: index,
          outputIndex: 0,
          contentIndex: 0,
        }),
      );
      emit({ kind: "response_terminal", responseId, status: "completed" });
    },
    speech: (frequency?: number) => inbound(makeSpeechMuLawFrame(frequency)),
    silence: () => {
      for (let i = 0; i < 15; ++i) inbound(new Uint8Array(160).fill(0xff));
    },
    async tool(
      proposal: VoiceAgentToolCall,
      requestId: string | null | undefined = requests.at(-1)?.requestId,
    ) {
      const callId = `r03_call_${++sequence}`;
      emit({
        kind: "tool_proposal",
        callId,
        ...(proposal.name === "respond_to_confirmation" && requestId
          ? { confirmationRequestId: requestId }
          : {}),
        responseId: `resp_${sequence}`,
        itemId: `tool_${sequence}`,
        proposal,
      });
      const deadline = Date.now() + 5_000;
      while (!results.has(callId)) {
        if (Date.now() >= deadline)
          throw new Error(`Timed out waiting for ${proposal.name}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return results.get(callId)!;
    },
    async played(count: number) {
      const deadline = Date.now() + 5_000;
      while (events.length < count) {
        if (Date.now() >= deadline)
          throw new Error("Timed out waiting for readback");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    close: () => bridge.close(),
  };
}

/** Produce fixture evidence by playing a completed readback and sending caller
 * audio through the production bridge. `complete` must run the caller's real
 * confirmation-service arming logic; the terminal tool response only captures
 * metadata and deliberately returns unavailable rather than faking acceptance.
 */
export async function captureR03CallerEvidence(
  sessionId: string,
  confirmationId: string,
  complete: (meta: {
    playbackSequence: number;
    playbackGeneration: number;
  }) => Promise<boolean>,
) {
  let captured:
    | Pick<
        import("@drts/contracts").TrustedExecutionContext,
        | "sourceUtteranceRefs"
        | "confirmationUtterance"
        | "providerCallId"
        | "providerResponseId"
      >
    | undefined;
  const api: Parameters<typeof createR03Bridge>[1] = {
    getSession: async () =>
      ({
        session: {
          voiceSessionId: sessionId,
          resourceScopeId: "r03-scope",
          routeProfileVersion: 1,
          leaseEpoch: 1,
          sessionVersion: 1,
          inputEpoch: 0,
        },
      }) as never,
    issueCapability: async () =>
      ({
        token: "external-http",
        tokenType: "Bearer",
        expiresIn: 300,
        claims: {},
      }) as never,
    executeToolCall: async (_sid, _token, req) => {
      if (req.toolCall.name === "present_confirmation") {
        return {
          tool: "present_confirmation",
          outcome: "ok",
          correlation_ref: "r03-present",
          data: {
            confirmation_id: confirmationId,
            authoritative_readback: "請確認上述內容。",
          },
        };
      }
      captured = {
        sourceUtteranceRefs: [...req.trustedContext.sourceUtteranceRefs],
        confirmationUtterance: req.trustedContext.confirmationUtterance,
        providerCallId: req.trustedContext.providerCallId,
        providerResponseId: req.trustedContext.providerResponseId,
      };
      return {
        tool: req.toolCall.name,
        outcome: "unavailable",
        correlation_ref: "capture-only",
        data: {},
      };
    },
    markConfirmationReadbackCompleted: async (_sid, _token, id, meta) => ({
      confirmationId: id,
      ...meta,
      armed: await complete(meta),
    }),
  };
  const bridge = createR03Bridge(sessionId, api);
  try {
    await bridge.tool({
      name: "present_confirmation",
      args: { proposal_ref: "captured-present-response" },
    });
    await bridge.played(1);
    if (bridge.events[0]?.event_type !== "confirmation_readback_completed")
      throw new Error("Real confirmation arming failed");
    bridge.speech();
    bridge.silence();
    await bridge.tool({
      name: "respond_to_confirmation",
      args: { proposal_ref: "captured-present-response", decision: "confirm" },
    });
    if (!captured?.confirmationUtterance)
      throw new Error("Worker failed to capture caller evidence");
    return captured;
  } finally {
    bridge.close();
  }
}
