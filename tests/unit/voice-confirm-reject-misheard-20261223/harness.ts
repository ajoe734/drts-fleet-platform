import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type {
  TrustedExecutionContext,
  VoiceAgentToolCall,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import { vi } from "vitest";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import type {
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import {
  createNativeConfirmationReadbackPlayer,
  createNativeToolCallExecutor,
  type NativeConfirmationReadbackAudioPlayer,
} from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import {
  attachNativeVoiceCallBridge,
  type NativeVoiceCallBridgeSource,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { makeSpeechMuLawFrame } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";

export const FRAME = 160;
export const SILENT_FRAME = () => new Uint8Array(FRAME).fill(0xff);

/** Only the provider socket is replaced. Setup, tool and turn handling,
 * PCM conversion and the isolated decision all run in the real session. */
export class Wire implements NativeVoiceTransportLike {
  readonly sent: Record<string, any>[] = [];
  private readonly listeners = new Map<
    string,
    (event: NativeVoiceTransportEvent) => void
  >();
  closed = false;
  addEventListener(
    type: string,
    listener: (event: NativeVoiceTransportEvent) => void,
  ) {
    this.listeners.set(type, listener);
  }
  send(data: string | Uint8Array) {
    this.sent.push(JSON.parse(data.toString()));
  }
  open() {
    this.listeners.get("open")?.({});
  }
  message(event: object) {
    this.listeners.get("message")?.({ data: JSON.stringify(event) });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.listeners.get("close")?.({});
  }
}

export const settle = async (rounds = 12) => {
  for (let i = 0; i < rounds; i++)
    await new Promise<void>((resolve) => setImmediate(resolve));
};

export async function until(ready: () => boolean, what: string) {
  // The clock may be faked. Real I/O still completes between these turns.
  const started = process.hrtime.bigint();
  for (let i = 0; !ready(); i++) {
    if (i > 20_000 && process.hrtime.bigint() - started > 5_000_000_000n)
      throw new Error(`Timed out: ${what}`);
    await settle(1);
  }
}

/** An existing synthetic Mandarin seed stands in for the spoken summary. */
export function promptFrames(count = 100): Uint8Array[] {
  const seed = readFileSync(
    "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
  );
  return Array.from({ length: count }, (_, frame) => {
    const chunk = SILENT_FRAME();
    chunk.set(seed.subarray(frame * FRAME, (frame + 1) * FRAME));
    return chunk;
  });
}

const tone = muLawToPcm16(makeSpeechMuLawFrame(329));
const toneRms = Math.sqrt(
  tone.reduce((sum, sample) => sum + sample * sample, 0) / FRAME,
);

/** One caller packet at an exact level, distinct from the prompt. */
export function callerFrame(rms: number, frequency = 329): Uint8Array {
  if (rms < 1) return SILENT_FRAME();
  const pcm = muLawToPcm16(makeSpeechMuLawFrame(frequency));
  return pcm16ToMuLaw(
    Int16Array.from(pcm, (sample) => Math.round((sample * rms) / toneRms)),
  );
}

export const callerFrames = (levels: readonly number[], frequency?: number) =>
  levels.map((rms) => callerFrame(rms, frequency));

/** The same packet at a fraction of its level. */
export const scaled = (frame: Uint8Array, gain: number) =>
  pcm16ToMuLaw(muLawToPcm16(frame).map((s) => Math.round(s * gain)));

const levelOf = (frame: Uint8Array) => {
  const pcm = muLawToPcm16(frame);
  return Math.sqrt(
    pcm.reduce((sum, sample) => sum + sample * sample, 0) / FRAME,
  );
};
/** A recording by name, from the committed synthetic corpus, or by path. */
function recording(name: string): Uint8Array[] {
  const file = name.includes("/")
    ? name
    : `tests/fixtures/voice-audio-e2e/seeds/${name}.ulaw`;
  const bytes = readFileSync(file);
  return Array.from(
    { length: Math.floor(bytes.length / FRAME) },
    (_, i) => new Uint8Array(bytes.subarray(i * FRAME, (i + 1) * FRAME)),
  );
}
/** Its first packets as the summary, ending on speech. */
export function spokenPrompt(name: string, max: number): Uint8Array[] {
  const frames = recording(name).slice(0, max);
  while (levelOf(frames.at(-1)!) < 300) frames.pop();
  return frames;
}
/** Part of it as the caller, turned down until its loudest packet has `peak`
 * RMS. `from` counts from the first audible packet. */
export function spokenFrames(
  name: string,
  from: number,
  count: number,
  peak: number,
): Uint8Array[] {
  const all = recording(name);
  const start = all.findIndex((frame) => levelOf(frame) >= 100) + from;
  const frames = all.slice(start, start + count);
  const gain = peak / Math.max(...frames.map(levelOf));
  return frames.map((frame) => scaled(frame, gain));
}

/** Two sounds on the same line. */
export function mixed(a: Uint8Array, b: Uint8Array): Uint8Array {
  const other = muLawToPcm16(b);
  return pcm16ToMuLaw(
    muLawToPcm16(a).map((sample, i) =>
      Math.max(-32_768, Math.min(32_767, sample + other[i]!)),
    ),
  );
}

/** A line that returns part of what it plays, two packets late. The last two
 * packets of the echo arrive after the summary: see `echoTail`. */
export const echoLine =
  (prompt: readonly Uint8Array[], gain: number) =>
  (index: number): Uint8Array =>
    index < 2 || !gain ? SILENT_FRAME() : scaled(prompt[index - 2]!, gain);
export const echoTail = (prompt: readonly Uint8Array[], gain: number) =>
  gain ? prompt.slice(-2).map((frame) => scaled(frame, gain)) : [];

export type Api = Pick<
  VoiceApiClient,
  | "getSession"
  | "issueCapability"
  | "executeToolCall"
  | "markConfirmationReadbackCompleted"
>;

export const PROPOSAL = "prop_misheard_1";

export interface ApiCall {
  toolCall: VoiceAgentToolCall;
  context: TrustedExecutionContext;
}

/** The HTTP boundary for unit runs. It applies only the first evidence check
 * of the API. The PostgreSQL suite runs the real service instead. */
export function fakeApi(
  respond?: (
    call: ApiCall,
    result: VoiceToolExecutionResult,
  ) => Promise<VoiceToolExecutionResult> | undefined,
) {
  const calls: ApiCall[] = [];
  const api: Api = {
    getSession: async (sessionId) =>
      ({
        session: {
          voiceSessionId: sessionId,
          resourceScopeId: "scope",
          routeProfileVersion: 1,
          leaseEpoch: 1,
          sessionVersion: 1,
          inputEpoch: 0,
        },
      }) as never,
    issueCapability: async () =>
      ({
        token: "t",
        tokenType: "Bearer",
        expiresIn: 300,
        claims: {},
      }) as never,
    markConfirmationReadbackCompleted: async (_sid, _token, id, meta) =>
      ({ confirmationId: id, ...meta, armed: true }) as never,
    executeToolCall: async (_sid, _token, { toolCall, trustedContext }) => {
      const call = { toolCall, context: trustedContext as never };
      calls.push(call);
      return (
        respond?.(call, defaultResult(call)) ??
        Promise.resolve(defaultResult(call))
      );
    },
  };
  return { api, calls };
}

/** The same API, but every request takes `ms` once `slow` is set. */
export function withLatency(api: Api, ms: number) {
  const latency = { slow: false };
  const delayed = <A extends unknown[], R>(
    request: (...args: A) => Promise<R>,
  ) => {
    return async (...args: A): Promise<R> => {
      if (latency.slow) await new Promise((done) => setTimeout(done, ms));
      return request(...args);
    };
  };
  const slowApi: Api = {
    getSession: delayed(api.getSession),
    issueCapability: delayed(api.issueCapability),
    executeToolCall: delayed(api.executeToolCall),
    markConfirmationReadbackCompleted: api.markConfirmationReadbackCompleted,
  };
  return { api: slowApi, latency };
}

function defaultResult({
  toolCall,
  context,
}: ApiCall): VoiceToolExecutionResult {
  const corr = `exec_${context.providerCallId}`;
  if (toolCall.name === "present_confirmation")
    return {
      tool: toolCall.name,
      outcome: "ok",
      correlation_ref: corr,
      data: {
        proposal_ref: toolCall.args.proposal_ref,
        confirmation_id: "conf_1",
        authoritative_readback: "系統摘要",
        expires_at: new Date(Date.now() + 180_000).toISOString(),
      },
    };
  if (toolCall.name === "request_handoff")
    return {
      tool: toolCall.name,
      outcome: "ok",
      correlation_ref: corr,
      data: {
        handoff_ref: "queue_1",
        status: "queued",
        conversation_mode: "handoff_wait",
      },
    };
  if (toolCall.name !== "respond_to_confirmation")
    throw new Error(`Unexpected ${toolCall.name}`);
  const { decision, proposal_ref } = toolCall.args;
  if (decision !== "confirm")
    return {
      tool: toolCall.name,
      outcome: "ok",
      correlation_ref: corr,
      data: {
        proposal_ref,
        decision_status: {
          reject: "rejected",
          correct: "corrected",
          unclear: "unclear",
        }[decision],
      },
    };
  return context.confirmationUtterance &&
    context.sourceUtteranceRefs.length === 1
    ? {
        tool: toolCall.name,
        outcome: "ok",
        correlation_ref: corr,
        data: { effect: "create_booking", receipt_status: "succeeded" },
      }
    : {
        tool: toolCall.name,
        outcome: "rejected",
        error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
        error_message: "missing",
        correlation_ref: corr,
        data: {},
      };
}

export interface CallOptions {
  sessionId?: string;
  proposalRef?: string;
  prompt?: Uint8Array[];
  /** Runs after the summary has played, before the API arms it. */
  beforeArm?: (call: Call) => void | Promise<void>;
  /** What the caller leg returns while the summary plays, one packet per
   * prompt packet. Null delivers no inbound packets at all. */
  line?: ((index: number, prompt: Uint8Array) => Uint8Array) | null;
  playAudio?: NativeConfirmationReadbackAudioPlayer;
}

/** Formal bridge, route, Gemini session, executor and readback player. Only
 * the PBX leg, the provider socket and the HTTP boundary are replaced. */
export function startCall(api: Api, options: CallOptions = {}) {
  const sessionId = options.sessionId ?? "misheard-session";
  const proposalRef = options.proposalRef ?? PROPOSAL;
  const wires: Wire[] = [];
  const session = new GeminiLiveDuplexSession(
    () => {
      const wire = new Wire();
      wires.push(wire);
      return wire;
    },
    {
      url: "wss://fixture.invalid",
      headers: {},
      model: "models/test",
      voice: "Aoede",
    },
  );
  const played: Uint8Array[] = [];
  class Source extends EventEmitter {
    sendAudio(_id: string, chunk: Uint8Array, sent?: () => void) {
      played.push(chunk.slice());
      sent?.();
    }
    flush() {}
  }
  const source = new Source();
  const prompt = options.prompt ?? promptFrames();
  const bridge = attachNativeVoiceCallBridge(
    source as unknown as NativeVoiceCallBridgeSource,
    {
      decision: { enabled: true, reason: "" },
      createDuplexSession: () => session,
      executeToolCall: createNativeToolCallExecutor(api),
      playConfirmationReadback: createNativeConfirmationReadbackPlayer({
        voiceApiClient: api,
        playAudio:
          options.playAudio ??
          (async (_input, signal, onTransmitted) => {
            if (signal.aborted) return false;
            // Media reaches the leg ahead of its playout, as on the PBX.
            for (const frame of prompt) onTransmitted?.(frame);
            if (options.line !== null)
              prompt.forEach((frame, index) =>
                source.emit("audio.inbound", {
                  sessionId,
                  chunk: options.line?.(index, frame) ?? SILENT_FRAME(),
                }),
              );
            await options.beforeArm?.(call as Call);
            return true;
          }),
      }),
    },
  );
  source.emit("media.started", { sessionId, format: "ulaw" });
  source.emit("media.ready", { sessionId });
  source.emit("call.media_attached", { sessionId });
  const main = wires[0]!;
  main.open();
  main.message({ setupComplete: { sessionId: "main" } });
  let next = 0;

  const texts = () =>
    main.sent
      .map((frame) => frame.clientContent?.turns?.[0]?.parts?.[0]?.text)
      .filter((text): text is string => typeof text === "string");
  const call = {
    bridge,
    session,
    wires,
    main,
    prompt,
    played,
    texts,
    /** Prompts that make the main model speak now, in order. */
    spoken: () =>
      main.sent
        .filter((frame) => frame.clientContent?.turnComplete === true)
        .map(
          (frame) =>
            String(frame.clientContent.turns[0].parts[0].text).match(
              /^\[([A-Z_]+)/,
            )?.[1],
        ),
    toolResponses: () =>
      main.sent.flatMap(
        (frame) => frame.toolResponse?.functionResponses ?? [],
      ) as { id: string; name: string; response: VoiceToolExecutionResult }[],
    inbound(frames: readonly Uint8Array[]) {
      for (const chunk of frames)
        source.emit("audio.inbound", { sessionId, chunk });
    },
    silence(count = 16) {
      call.inbound(Array.from({ length: count }, SILENT_FRAME));
    },
    mainTool(name: string, args: object) {
      main.message({
        toolCall: { functionCalls: [{ id: `m${++next}`, name, args }] },
      });
    },
    /** One spoken turn of the main model, 24 kHz PCM as Gemini sends it.
     * `end` may leave the turn open. */
    speak(ms: number, end: object | null = turnComplete) {
      const pcm = Int16Array.from({ length: ms * 24 }, (_, i) =>
        Math.round(6_000 * Math.sin((2 * Math.PI * 211 * i) / 24_000)),
      );
      main.message({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: Buffer.from(pcm.buffer).toString("base64"),
                },
              },
            ],
          },
        },
      });
      if (end) main.message(end);
    },
    async present(ref = proposalRef) {
      const count = texts().filter((text) =>
        text.includes("confirmation_readback_completed"),
      ).length;
      call.mainTool("present_confirmation", { proposal_ref: ref });
      await until(
        () =>
          texts().filter((text) =>
            text.includes("confirmation_readback_completed"),
          ).length > count,
        "readback",
      );
      main.message({ serverContent: { turnComplete: true } });
      await settle();
    },
    /** The next isolated judgment, opened and ready for the provider. */
    async judge() {
      await until(
        () => wires.slice(1).some((wire) => !wire.closed && !wire.sent.length),
        "isolated decision",
      );
      const wire = wires.find((w, i) => i > 0 && !w.closed && !w.sent.length)!;
      wire.open();
      wire.message({ setupComplete: { sessionId: "isolated" } });
      await settle();
      return wire;
    },
    close: () => bridge.close(),
  };
  return call;
}

export type Call = ReturnType<typeof startCall>;

/** Answer once and let the provider judge it. `text` is what its separate
 * transcription reports, null if it never sends one. */
export async function answer(
  call: Call,
  decision: "confirm" | "reject" | "correct" | "unclear",
  text: string | null = null,
  proposalRef = PROPOSAL,
) {
  call.inbound(callerFrames(Array(14).fill(2_000)));
  call.silence();
  const wire = await call.judge();
  wire.message(judged(decision, proposalRef));
  if (text !== null) wire.message(heard(text, true));
  wire.message(turnComplete);
  await pass(3_000);
  return wire;
}

/** The main model repeats the question, and the caller hears all of it. */
export async function repeatQuestion(call: Call, ms = 1_000) {
  call.speak(ms);
  await pass(ms);
}

/** Advance the fake clock and complete the I/O it released. */
export async function pass(ms: number) {
  await settle();
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

export const decisions = (calls: readonly ApiCall[]) =>
  calls.flatMap(({ toolCall }) =>
    toolCall.name === "respond_to_confirmation" ? [toolCall.args.decision] : [],
  );

/** Provider messages on one isolated judgment socket. */
export const judged = (
  decision: "confirm" | "reject" | "correct" | "unclear",
  proposalRef = PROPOSAL,
  id = "d1",
) => ({
  toolCall: {
    functionCalls: [
      {
        id,
        name: "respond_to_confirmation",
        args: { proposal_ref: proposalRef, decision },
      },
    ],
  },
});
export const turnComplete = { serverContent: { turnComplete: true } };
export const heard = (text: string, finished?: boolean) => ({
  serverContent: {
    inputTranscription: {
      text,
      ...(finished === undefined ? {} : { finished }),
    },
  },
});

/** The caller audio actually sent to one judgment socket, back at 8 kHz. */
export function judgedAudio(wire: Wire): Int16Array {
  const packets = wire.sent
    .map((frame) => frame.realtimeInput?.audio?.data)
    .filter((data): data is string => typeof data === "string");
  const bytes = Buffer.concat(
    packets.map((data) => Buffer.from(data, "base64")),
  );
  return Int16Array.from({ length: bytes.length / 4 }, (_, i) =>
    bytes.readInt16LE(4 * i + 2),
  );
}

export const frameLevels = (pcm: Int16Array) =>
  Array.from({ length: Math.floor(pcm.length / FRAME) }, (_, frame) =>
    Math.round(
      Math.sqrt(
        pcm
          .subarray(frame * FRAME, (frame + 1) * FRAME)
          .reduce((sum, sample) => sum + sample * sample, 0) / FRAME,
      ),
    ),
  );

export const useVoiceTimers = () =>
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
      "performance",
    ],
  });
