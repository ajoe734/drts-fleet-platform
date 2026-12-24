import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type {
  TrustedExecutionContext,
  VoiceAgentToolCall,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import { vi } from "vitest";
import { VoiceDialogueState } from "../../../apps/voice-media-worker/src/dialogue/dialogue-state";
import { muLawToPcm16 } from "../../../apps/voice-media-worker/src/media/audio-codec";
import { ExternalMediaSocket } from "../../../apps/voice-media-worker/src/pbx/external-media-socket";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import {
  createNativeConfirmationReadbackPlayer,
  createNativeToolCallExecutor,
  createPbxConfirmationReadbackAudioPlayer,
} from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import {
  attachNativeVoiceCallBridge,
  createPbxNativeAttachGate,
  type NativeVoiceCallBridgeSource,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import {
  Wire,
  callerFrame,
  callerFrames,
  heard,
  judged,
  settle,
  turnComplete,
} from "../voice-confirm-reject-misheard-20261223/harness";
import { makeValidAsteriskWav } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";

export { callerFrame, callerFrames, heard, judged, settle, turnComplete, Wire };

export const PROPOSAL = "prop_silent_1";
const FRAME_MS = 20;
const SILENCE = new Uint8Array(160).fill(0xff);

/** Real time for a real database, or the fake clock of the unit runs. */
export interface Clock {
  pass(ms: number): Promise<void>;
}
export const fakeClock: Clock = {
  pass: async (ms) => void (await vi.advanceTimersByTimeAsync(ms)),
};
export const realClock: Clock = {
  pass: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Also fakes the deadlines, which fake timers leave on the real clock. */
export function useCallClock(): void {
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
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException("timeout", "TimeoutError")),
      ms,
    );
    return controller.signal;
  });
}

/** Asterisk's side of the leg. Plays 8 kHz G.711 in real time and echoes a
 * marker once everything before it was played. A flush discards both. */
class Asterisk extends EventEmitter {
  /** Voiced packets as [start, end] on the clock of the call. */
  readonly voice: [number, number][] = [];
  loseMarkers = false;
  /** Asks the worker to pause after this many more packets. */
  pauseAfter = Infinity;
  private playedUntil = 0;
  private flushes = 0;
  addEventListener(type: string, listener: (event: object) => void) {
    this.on(type, listener);
  }
  send(data: string | Uint8Array) {
    const now = Date.now();
    if (typeof data !== "string") {
      const start = Math.max(this.playedUntil, now);
      this.playedUntil = start + data.byteLength / 8;
      if (data.some((byte) => byte !== 0xff && byte !== 0x7f))
        this.voice.push([start, this.playedUntil]);
      if (!--this.pauseAfter) this.text("MEDIA_XOFF");
      return;
    }
    if (data.startsWith("FLUSH_MEDIA")) {
      this.flushes++;
      this.playedUntil = Math.min(this.playedUntil, now);
      for (const packet of this.voice) packet[1] = Math.min(packet[1], now);
      while (this.voice.length && this.voice.at(-1)![0] >= now)
        this.voice.pop();
      return;
    }
    const marker = /^STOP_MEDIA_BUFFERING (\S+)/.exec(data)?.[1];
    if (!marker) return;
    const { flushes } = this;
    setTimeout(
      () => {
        if (flushes === this.flushes && !this.loseMarkers)
          this.text(`MEDIA_BUFFERING_COMPLETED ${marker}`);
      },
      Math.max(0, this.playedUntil - now),
    );
  }
  text(data: string) {
    this.emit("message", { data });
  }
  close() {
    this.emit("close", {});
  }
}

/** Speech of the given length, as the TTS adapter returns it. */
export function speechWav(ms: number): Uint8Array {
  const samples = ms * 8;
  const speech = muLawToPcm16(
    new Uint8Array(
      readFileSync("tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw"),
    ),
  );
  const wav = makeValidAsteriskWav(samples);
  const view = new DataView(wav.buffer);
  for (let i = 0; i < samples; i++)
    view.setInt16(44 + i * 2, speech[i % speech.length]!, true);
  return wav;
}

export interface ToolRequest {
  readonly at: number;
  readonly toolCall: VoiceAgentToolCall;
  readonly context: TrustedExecutionContext;
}
export type Api = Pick<
  VoiceApiClient,
  | "getSession"
  | "issueCapability"
  | "executeToolCall"
  | "markConfirmationReadbackCompleted"
  | "getDialogueSnapshotRestoration"
  | "resolveInput"
  | "persistDialogueSnapshot"
>;

/** The HTTP boundary for unit runs, with the state changes this task relies
 * on. `api-evidence.postgres.test.ts` proves them against the real service. */
export function fakeApi(
  respond?: (
    call: VoiceAgentToolCall,
    count: number,
  ) =>
    | Promise<VoiceToolExecutionResult | undefined>
    | VoiceToolExecutionResult
    | undefined,
) {
  const calls: ToolRequest[] = [];
  const state = {
    mode: "active" as "active" | "handoff_wait",
    /** By confirmation id, oldest first. */
    confirmations: new Map<string, string>(),
    effects: 0,
    /** False: nothing was saved yet, so a lost connection cannot resume. */
    restorable: true,
    /** Set to make the acknowledgement of a readback hang or fail. */
    acknowledge: undefined as (() => Promise<unknown>) | undefined,
  };
  const live = () => [...state.confirmations].at(-1);
  const retire = (as: string) => {
    for (const [id, status] of state.confirmations)
      if (status === "readback_playing" || status === "awaiting_answer")
        state.confirmations.set(id, as);
  };
  const session = {
    voiceSessionId: "silent-session",
    callId: "call",
    providerCallId: "provider-call",
    providerAccountId: "provider",
    resourceScopeId: "scope",
    routeProfileVersion: 1,
    leaseEpoch: 1,
    sessionVersion: 1,
    inputEpoch: 0,
    controlOwner: "ai",
    mediaState: "active",
    dialogState: "collecting",
    pendingInput: false,
    lastAppliedControlSequence: 0,
  };
  const snapshot = {
    voiceSessionId: session.voiceSessionId,
    snapshotId: "snapshot",
    sessionVersion: 1,
    inputEpoch: 0,
    mediaEpoch: 0,
    turnId: "turn",
    createdAt: new Date().toISOString(),
    retentionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    content: {
      ...new VoiceDialogueState().toSnapshotContent(),
      activeTaskRef: "task_1",
      tasks: [{ taskRef: "task_1", kind: "booking", status: "collecting" }],
    },
  };
  const current = () => ({ ...session, conversationMode: state.mode });
  const api = {
    getSession: async () => ({ session: current() }),
    issueCapability: async () => ({ token: "t" }),
    getDialogueSnapshotRestoration: async () => ({
      session: current(),
      snapshot: state.restorable ? snapshot : null,
    }),
    resolveInput: async () => {
      session.sessionVersion++;
      return { session: current() };
    },
    persistDialogueSnapshot: async () => ({ snapshot: {}, deduped: false }),
    markConfirmationReadbackCompleted: async (
      _sid: string,
      _token: string,
      id: string,
      meta: object,
    ) => {
      await state.acknowledge?.();
      const armed = state.confirmations.get(id) === "readback_playing";
      if (armed) state.confirmations.set(id, "awaiting_answer");
      return { confirmationId: id, ...meta, armed };
    },
    executeToolCall: async (
      _sid: string,
      _token: string,
      request: {
        toolCall: VoiceAgentToolCall;
        trustedContext: TrustedExecutionContext;
      },
    ): Promise<VoiceToolExecutionResult> => {
      const { toolCall, trustedContext } = request;
      calls.push({ at: Date.now(), toolCall, context: trustedContext });
      const count = calls.filter(
        (call) => call.toolCall.name === toolCall.name,
      ).length;
      const special = await respond?.(toolCall, count);
      if (special) return special;
      const result = (
        data: Record<string, unknown>,
        error_code?: "CONFIRMATION_NOT_ARMED",
      ) =>
        ({
          tool: toolCall.name,
          outcome: error_code ? "rejected" : "ok",
          ...(error_code ? { error_code, error_message: "refused" } : {}),
          correlation_ref: trustedContext.executionRef,
          data,
        }) as VoiceToolExecutionResult;
      switch (toolCall.name) {
        case "present_confirmation": {
          retire("invalidated");
          const id = `conf_${state.confirmations.size + 1}`;
          state.confirmations.set(id, "readback_playing");
          return result({
            proposal_ref: toolCall.args.proposal_ref,
            confirmation_id: id,
            authoritative_readback: "系統摘要",
            expires_at: new Date(Date.now() + 180_000).toISOString(),
          });
        }
        case "request_handoff":
          retire("invalidated");
          state.mode = "handoff_wait";
          return result({
            handoff_ref: "queue_1",
            status: "queued",
            conversation_mode: "handoff_wait",
          });
        case "respond_to_confirmation": {
          const { decision, proposal_ref } = toolCall.args;
          const [id, status] = live() ?? [];
          if (decision === "confirm") {
            if (
              status !== "awaiting_answer" ||
              trustedContext.confirmationUtterance?.confirmationId !== id
            )
              return result({}, "CONFIRMATION_NOT_ARMED");
            state.confirmations.set(id!, "consumed");
            state.effects++;
            return result({
              effect: "schedule_callback",
              receipt_status: "succeeded",
            });
          }
          if (decision !== "unclear") retire("invalidated");
          return result({
            proposal_ref,
            decision_status:
              { reject: "rejected", correct: "corrected" }[
                decision as "reject"
              ] ?? "unclear",
          });
        }
        default:
          return result({});
      }
    },
  };
  return { api: api as unknown as Api, calls, state };
}

export const failed = (
  tool: VoiceAgentToolCall["name"],
  error_code: NonNullable<VoiceToolExecutionResult["error_code"]>,
  outcome: "rejected" | "unavailable" = "unavailable",
): VoiceToolExecutionResult => ({
  tool,
  outcome,
  error_code,
  error_message: "refused",
  data: {},
  correlation_ref: "refused",
});

export type Synthesis = (
  text: string,
  count: number,
  signal: AbortSignal,
) => Promise<Uint8Array>;

export interface CallOptions {
  sessionId?: string;
  proposalRef?: string;
  clock?: Clock;
  /** Renders the summary and every sentence the worker speaks itself. */
  synthesize?: Synthesis;
  /** False: the caller leg has no provider recovery. */
  recovery?: boolean;
  /** Leaves the first provider connection closed. */
  connect?: boolean;
}

/** Whether the main model answers a prompt or a tool result with speech. */
export type Model = "speaks" | "mute";

/** Formal bridge, route, Gemini session, recovery, executor and PBX readback
 * player on a real media socket. Only the three far ends are replaced: the
 * provider socket, Asterisk and the HTTP boundary. */
export async function startCall(api: Api, options: CallOptions = {}) {
  const sessionId = options.sessionId ?? "silent-session";
  const proposalRef = options.proposalRef ?? PROPOSAL;
  const clock = options.clock ?? fakeClock;
  const startedAt = Date.now();
  const wires: Wire[] = [];
  const syntheses: { at: number; text: string }[] = [];
  const asterisk = new Asterisk();
  const callerSpeech: number[] = [];
  let model: Model = "speaks";
  let sequence = 0;

  class Source extends EventEmitter {
    readonly media = new ExternalMediaSocket(
      "conn-1",
      asterisk as never,
      {
        handleExternalMediaTextFrame: (_id: string, text: string) => {
          if (text === "MEDIA_START")
            return { kind: "media_start", sessionId, optimalFrameSize: 160 };
          if (text === "MEDIA_XOFF") return { kind: "xoff" };
          if (text === "MEDIA_XON") return { kind: "xon" };
          return {
            kind: "media_buffering_completed",
            sessionId,
            markerId: text.split(" ")[1],
          };
        },
      } as never,
      {
        onInboundAudio: (_id, chunk) =>
          this.emit("audio.inbound", { sessionId, chunk }),
      },
    );
    sendAudio(
      _id: string,
      chunk: Uint8Array,
      sent?: () => void,
      dropped?: () => void,
    ) {
      return this.media.sendAudio(chunk, sent, dropped);
    }
    flush() {
      this.media.flush();
    }
    capturePlaybackFence() {
      return this.media.capturePlaybackFence();
    }
    awaitPlaybackBoundary(
      _id: string,
      ...args: Parameters<ExternalMediaSocket["awaitPlaybackBoundary"]>
    ) {
      return this.media.awaitPlaybackBoundary(...args);
    }
    isRecordingNoticeCurrent(
      _id: string,
      fence: Parameters<ExternalMediaSocket["isPlaybackFenceCurrent"]>[0],
    ) {
      return this.media.isPlaybackFenceCurrent(fence);
    }
  }
  const source = new Source();
  asterisk.text("MEDIA_START");
  const access = new AbortController();

  const main = () => wires.filter((wire) => !isolated.has(wire)).at(-1) as Wire;
  const isolated = new Set<Wire>();
  let reply: (wire: Wire) => void = () => undefined;

  const render: Synthesis =
    options.synthesize ?? (async () => speechWav(2_000));
  const bridge = attachNativeVoiceCallBridge(
    source as unknown as NativeVoiceCallBridgeSource,
    {
      decision: { enabled: true, reason: "" },
      createDuplexSession: () =>
        new GeminiLiveDuplexSession(
          () => {
            const wire = new Wire();
            // A judgment always opens its own connection beside the main one.
            if (wires.some((other) => !other.closed && !isolated.has(other)))
              isolated.add(wire);
            wires.push(wire);
            const send = wire.send.bind(wire);
            wire.send = (data) => {
              send(data);
              const frame = wire.sent.at(-1)!;
              if (isolated.has(wire)) return;
              if (frame.clientContent?.turnComplete)
                prompts.push({
                  at: Date.now(),
                  type: String(
                    frame.clientContent.turns[0].parts[0].text,
                  ).match(/^\[([A-Z_]+)/)![1]!,
                });
              if (
                model === "speaks" &&
                (frame.clientContent?.turnComplete || frame.toolResponse)
              )
                setTimeout(() => {
                  if (!wire.closed) reply(wire);
                }, 1_000);
            };
            return wire;
          },
          {
            url: "wss://fixture.invalid",
            headers: {},
            model: "models/test",
            voice: "Aoede",
          },
        ),
      executeToolCall: createNativeToolCallExecutor(api),
      playConfirmationReadback: createNativeConfirmationReadbackPlayer({
        voiceApiClient: api,
        playAudio: createPbxConfirmationReadbackAudioPlayer(
          source,
          async ({ text }, signal) => {
            syntheses.push({ at: Date.now(), text });
            return render(text, syntheses.length, signal);
          },
        ),
      }),
      ...(options.recovery === false
        ? {}
        : {
            beforeAttach: createPbxNativeAttachGate(api),
            providerRecovery: { api, signal: access.signal },
          }),
    },
  );
  const prompts: { at: number; type: string }[] = [];

  const call = {
    bridge,
    source,
    asterisk,
    wires,
    access,
    syntheses,
    prompts,
    get main() {
      return main();
    },
    set model(value: Model) {
      model = value;
    },
    get now() {
      return Date.now() - startedAt;
    },
    route: () => bridge.get(sessionId),
    spoken: () => prompts.map(({ type }) => type),
    /** Readback outcomes reported to the main dialogue without a prompt. */
    readbacks: () =>
      wires.flatMap((wire) =>
        wire.sent.flatMap(
          (frame) =>
            /confirmation_readback_(completed|interrupted)\]/.exec(
              frame.clientContent?.turns?.[0]?.parts?.[0]?.text ?? "",
            )?.[1] ?? [],
        ),
      ),
    /** The caller leg never stops: one packet every 20 ms. */
    async caller(ms: number, rms = 0): Promise<void> {
      for (let done = 0; done < ms; done += FRAME_MS) {
        if (rms) callerSpeech.push(Date.now());
        asterisk.emit("message", {
          data: Buffer.from(rms ? callerFrame(rms) : SILENCE),
        });
        await clock.pass(FRAME_MS);
      }
    },
    /** One turn of the main model, 24 kHz PCM as Gemini sends it. */
    speak(ms: number, wire = main(), end = true): void {
      const pcm = Int16Array.from({ length: ms * 24 }, (_, i) =>
        Math.round(6_000 * Math.sin((2 * Math.PI * 211 * i) / 24_000)),
      );
      wire.message({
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
      if (end) wire.message(turnComplete);
    },
    /** The provider ends a turn without any output. */
    emptyTurn() {
      main().message({
        ...turnComplete,
        usageMetadata: {
          promptTokenCount: 900,
          candidatesTokenCount: 0,
          totalTokenCount: 900,
        },
      });
    },
    tool(name: string, args: object = {}): void {
      main().message({
        toolCall: { functionCalls: [{ id: `m${++sequence}`, name, args }] },
      });
      main().message(turnComplete);
    },
    present: (): void =>
      call.tool("present_confirmation", { proposal_ref: proposalRef }),
    /** Opens the newest provider connection. */
    async connect(): Promise<void> {
      const wire = wires.at(-1)!;
      wire.open();
      wire.message({ setupComplete: { sessionId: `s${wires.length}` } });
      await settle();
    },
    /** The caller says something. Its judgment is opened, if there is one. */
    async answer(rms = 2_000): Promise<Wire | undefined> {
      const before = wires.length;
      await call.caller(300, rms);
      await call.caller(400);
      const wire = wires.slice(before).find((w) => isolated.has(w));
      if (wire) {
        wire.open();
        wire.message({ setupComplete: { sessionId: "isolated" } });
        await settle();
      }
      return wire;
    },
    judge(
      wire: Wire,
      decision: "confirm" | "reject" | "correct" | "unclear",
      text: string,
    ) {
      wire.message(judged(decision, proposalRef));
      wire.message(heard(text, true));
      wire.message(turnComplete);
    },
    /** Silent stretches of the line since `from`, longest first. Voice that
     * is still queued at a paused PBX is not voice on the line. */
    silences(from = 0, until?: number): number[] {
      const to = until ?? Date.now() - startedAt;
      const sounds: [number, number][] = [
        ...asterisk.voice,
        ...callerSpeech.map((at): [number, number] => [at, at + FRAME_MS]),
      ].map(([start, end]) => [start - startedAt, end - startedAt]);
      sounds.sort((a, b) => a[0] - b[0]);
      const gaps: number[] = [];
      let end = from;
      for (const [start, stop] of [...sounds, [to, to] as [number, number]]) {
        if (Math.min(start, to) > end)
          gaps.push(Math.round(Math.min(start, to) - end));
        end = Math.max(end, stop);
      }
      return gaps.sort((a, b) => b - a);
    },
    close() {
      bridge.close();
      source.media.close();
    },
  };
  reply = (wire) => call.speak(1_000, wire);

  source.emit("media.started", { sessionId, format: "ulaw" });
  source.emit("media.ready", { sessionId });
  source.emit("call.media_attached", { sessionId });
  for (let i = 0; i < 50 && !wires.length; i++) await clock.pass(1);
  if (options.connect !== false) await call.connect();
  return call;
}

export type Call = Awaited<ReturnType<typeof startCall>>;
