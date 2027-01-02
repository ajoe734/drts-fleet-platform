import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PROPOSAL as GUARD_PROPOSAL,
  fakeApi,
  heard,
  judged,
  speechWav,
  startCall,
  turnComplete,
  useCallClock,
  type Call,
} from "../voice-silent-call-guard-20261224/harness";
import type { PersistDialogueSnapshotResult } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { readFileSync } from "node:fs";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import { ConfirmationEchoReference } from "../../../apps/voice-media-worker/src/media/confirmation-echo-reference";
import { makeSpeechMuLawFrame } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
  NativeVoiceTransportLike,
  NativeVoiceTransportEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import {
  NativeVoiceCallRoute,
  type NativeVoiceCallRouteOptions,
  type NativeVoiceToolCallMeta,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import type { VoiceToolExecutionResult } from "@drts/contracts";

// Same wire double as confirmation-providers.test.ts (R03).
class Wire implements NativeVoiceTransportLike {
  readonly sent: Record<string, unknown>[] = [];
  private readonly listeners = new Map<
    string,
    (event: NativeVoiceTransportEvent) => void
  >();
  closed = false;
  private sequence = 0;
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
    this.listeners.get("message")?.({
      data: JSON.stringify({ event_id: `e${++this.sequence}`, ...event }),
    });
  }
  close() {
    this.closed = true;
    this.listeners.get("close")?.({});
  }
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Distinct from `makeSpeechMuLawFrame`'s 233 Hz caller tone (bridge-fixture.ts)
 * so the echo reference's correlation check (`ConfirmationEchoReference`,
 * `../../../apps/voice-media-worker/src/media/confirmation-echo-reference.ts`)
 * reports a definite non-echo for the caller's post-readback speech. */
function readbackToneFrame(sampleOffset: number): Uint8Array {
  const pcm = Int16Array.from({ length: 160 }, (_, i) => {
    const n = sampleOffset + i;
    return Math.round(6_000 * Math.sin((2 * Math.PI * n) / 20));
  });
  return pcm16ToMuLaw(pcm);
}

const SUMMARY = "確認明天早上九點從甲地到乙地嗎？";
const SUMMARY_FALLBACK = "明早九點從甲地到乙地，請確認。";
const EXPIRES_AT = new Date(Date.now() + 180_000).toISOString();
const PROPOSAL_REF = "prop_gemini_preempt_1";

interface ConfirmCallRecord {
  callId: string;
  meta?: NativeVoiceToolCallMeta | undefined;
  decision: string;
  proposalRef: string;
}

interface SetupRouteOptions {
  pbx?: NativeVoiceCallRouteOptions["pbx"];
  playConfirmationReadback?: NativeVoiceCallRouteOptions["playConfirmationReadback"];
  onRespondToConfirmation?: (
    record: ConfirmCallRecord,
    defaultResult: VoiceToolExecutionResult,
  ) => Promise<VoiceToolExecutionResult>;
}

function setupGeminiConfirmationRoute(options: SetupRouteOptions = {}) {
  const sockets: Wire[] = [];
  const adapter = new GeminiLiveDuplexSession(
    () => {
      const socket = new Wire();
      sockets.push(socket);
      return socket;
    },
    {
      url: "wss://fixture.invalid",
      headers: {},
      model: "models/test",
      voice: "Aoede",
    },
  );
  const confirmCalls: ConfirmCallRecord[] = [];
  const playConfirmationReadback: NonNullable<
    NativeVoiceCallRouteOptions["playConfirmationReadback"]
  > =
    options.playConfirmationReadback ??
    (async (_result, _signal, meta) => {
      meta?.onReadbackFrameTransmitted?.(readbackToneFrame(0));
      meta?.onReadbackFrameTransmitted?.(readbackToneFrame(160));
      meta?.onArmed?.(1);
      return true;
    });

  const route = new NativeVoiceCallRoute({
    sessionId: "gemini-preempt-session",
    scopeId: "gemini-preempt-scope",
    principalId: "native_voice_provider",
    pbx: options.pbx ?? { sendAudio: () => undefined, flush: () => undefined },
    outputSampleRateHz: 8_000,
    createDuplexSession: () => adapter,
    executeToolCall: async (proposal, callId, _signal, meta) => {
      if (
        proposal.name === "request_handoff" ||
        proposal.name === "cancel_handoff"
      ) {
        const waiting = proposal.name === "request_handoff";
        return {
          tool: proposal.name,
          outcome: "ok",
          data: {
            handoff_ref: "queue1",
            status: waiting ? "queued" : "cancelled",
            conversation_mode: waiting ? "handoff_wait" : "active",
          },
          correlation_ref: `exec_${callId}`,
        };
      }
      if (
        proposal.name === "prepare_booking" ||
        proposal.name === "present_confirmation"
      ) {
        return {
          tool: proposal.name,
          suggested_next_actions: [
            proposal.name === "prepare_booking"
              ? "present_confirmation"
              : "respond_to_confirmation",
          ],
          outcome: "ok",
          data: {
            proposal_ref: PROPOSAL_REF,
            ...(proposal.name === "present_confirmation"
              ? { confirmation_id: "conf_gemini_preempt_1" }
              : {}),
            expires_at: EXPIRES_AT,
            authoritative_readback: SUMMARY,
            readback_summary: SUMMARY_FALLBACK,
          },
          correlation_ref: callId,
        };
      }
      if (proposal.name !== "respond_to_confirmation") {
        throw new Error(`Unexpected tool ${proposal.name}`);
      }
      const record: ConfirmCallRecord = {
        callId,
        meta,
        decision: proposal.args.decision,
        proposalRef: proposal.args.proposal_ref,
      };
      confirmCalls.push(record);
      const hasEvidence =
        !!meta?.confirmationUtterance &&
        (meta?.sourceUtteranceRefs.length ?? 0) > 0;
      const defaultResult: VoiceToolExecutionResult =
        proposal.args.decision !== "confirm"
          ? {
              tool: "respond_to_confirmation",
              outcome: "ok",
              data: { status: proposal.args.decision },
              correlation_ref: callId,
            }
          : hasEvidence
            ? {
                tool: "respond_to_confirmation",
                outcome: "ok",
                data: { status: "accepted" },
                correlation_ref: callId,
              }
            : {
                tool: "respond_to_confirmation",
                outcome: "rejected",
                error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
                data: {},
                correlation_ref: callId,
              };
      if (options.onRespondToConfirmation) {
        return options.onRespondToConfirmation(record, defaultResult);
      }
      return defaultResult;
    },
    playConfirmationReadback,
  });

  return { route, adapter, sockets, confirmCalls };
}

function setupOpenAiConfirmationRoute(options: SetupRouteOptions = {}) {
  const sockets: Wire[] = [];
  const adapter = new OpenAiRealtimeDuplexSession(
    () => {
      const socket = new Wire();
      sockets.push(socket);
      return socket;
    },
    "wss://fixture.invalid",
    "fixture",
  );
  const confirmCalls: ConfirmCallRecord[] = [];
  const route = new NativeVoiceCallRoute({
    sessionId: "openai-preempt-session",
    scopeId: "openai-preempt-scope",
    principalId: "native_voice_provider",
    pbx: options.pbx ?? { sendAudio: () => undefined, flush: () => undefined },
    outputSampleRateHz: 8_000,
    createDuplexSession: () => adapter,
    executeToolCall: async (proposal, callId, _signal, meta) => {
      if (proposal.name === "present_confirmation") {
        return {
          tool: "present_confirmation",
          outcome: "ok",
          data: {
            proposal_ref: proposal.args.proposal_ref,
            confirmation_id: "conf_openai_preempt_1",
            expires_at: EXPIRES_AT,
            authoritative_readback: "確認明天早上九點從甲地到乙地嗎？",
          },
          correlation_ref: callId,
        };
      }
      if (proposal.name !== "respond_to_confirmation") {
        throw new Error(`Unexpected tool ${proposal.name}`);
      }
      confirmCalls.push({
        callId,
        meta,
        decision: proposal.args.decision,
        proposalRef: proposal.args.proposal_ref,
      });
      const hasEvidence =
        !!meta?.confirmationUtterance &&
        (meta?.sourceUtteranceRefs.length ?? 0) > 0;
      return hasEvidence
        ? {
            tool: "respond_to_confirmation",
            outcome: "ok",
            data: { status: "accepted" },
            correlation_ref: callId,
          }
        : {
            tool: "respond_to_confirmation",
            outcome: "rejected",
            error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
            data: {},
            correlation_ref: callId,
          };
    },
    playConfirmationReadback:
      options.playConfirmationReadback ??
      (async (_result, _signal, meta) => {
        meta?.onReadbackFrameTransmitted?.(readbackToneFrame(0));
        meta?.onReadbackFrameTransmitted?.(readbackToneFrame(160));
        meta?.onArmed?.(1);
        return true;
      }),
  });
  return { route, adapter, sockets, confirmCalls };
}

// Real monotonic time. A busy machine needs more than 4 s for the 24.92 s
// readbacks under parallel load, and some tests fake `Date`.
async function waitFor(fn: () => void, timeoutMs = 15_000): Promise<void> {
  const deadline = process.hrtime.bigint() + BigInt(timeoutMs) * 1_000_000n;
  let lastErr: unknown;
  while (process.hrtime.bigint() < deadline) {
    try {
      fn();
      return;
    } catch (err) {
      lastErr = err;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  try {
    fn();
    return;
  } catch (err) {
    throw err ?? lastErr;
  }
}

/** Drives present_confirmation -> readback completion on the primary
 * (main-dialogue) Gemini socket, returning it armed and ready for caller
 * speech, exactly like the real worker's own tool-call/readback sequence. */
async function armConfirmation(
  primary: Wire,
  previous?: Uint8Array,
  prepare = false,
  route?: NativeVoiceCallRoute,
) {
  primary.open();
  primary.message({ setupComplete: { sessionId: "main" } });
  await tick();
  if (prepare) {
    if (route) {
      await unlockImmediateBookingRoute(primary, route, "prepare1Ask");
    }
    primary.message({
      toolCall: {
        functionCalls: [
          {
            id: "prepare1",
            name: "prepare_booking",
            args: {
              pickup_location_ref: "loc-1",
              dropoff_location_ref: "loc-2",
              timing: { mode: "on_demand" },
              passenger_count: 1,
            },
          },
        ],
      },
    });
    await tick();
    primary.message({ serverContent: { turnComplete: true } });
  }
  if (previous) {
    for (let i = 0; i < previous.length; i += 160) {
      sendGeminiAudio(primary, previous.subarray(i, i + 160));
      vi.advanceTimersByTime(20);
    }
    primary.message({ serverContent: { turnComplete: true } });
    await tick();
  }
  primary.message({
    toolCall: {
      functionCalls: [
        {
          id: "present1",
          name: "present_confirmation",
          args: { proposal_ref: PROPOSAL_REF },
        },
      ],
    },
  });
  await waitFor(() => {
    expect(
      primary.sent.some((frame) =>
        JSON.stringify(frame).includes("confirmation_readback_completed"),
      ),
    ).toBe(true);
  });
  // End the present_confirmation turn (as the real provider eventually does)
  // so the main session has no stale active response left to barge-in
  // against -- otherwise the caller's first post-readback speech frame
  // mutes the (never-finished) present_confirmation turn and every
  // subsequent tool call on it is silently dropped by the provider.
  primary.message({ serverContent: { turnComplete: true } });
  await tick();
}

async function armOpenAiConfirmation(socket: Wire) {
  socket.open();
  socket.message({ type: "session.created", session: { id: "openai-main" } });
  await tick();
  socket.message({
    type: "response.created",
    response: { id: "r_present", status: "in_progress" },
  });
  socket.message({
    type: "response.function_call_arguments.done",
    response_id: "r_present",
    item_id: "item_present",
    call_id: "present1",
    name: "present_confirmation",
    arguments: JSON.stringify({ proposal_ref: PROPOSAL_REF }),
  });
  await waitFor(() => {
    expect(
      socket.sent.some((frame) =>
        JSON.stringify(frame).includes("confirmation_readback_completed"),
      ),
    ).toBe(true);
  });
  socket.message({
    type: "response.done",
    response: {
      id: "r_present",
      status: "completed",
      output: [
        {
          type: "function_call",
          id: "item_present",
          call_id: "present1",
          name: "present_confirmation",
          arguments: JSON.stringify({ proposal_ref: PROPOSAL_REF }),
        },
      ],
    },
  });
  await tick();
}

// About 260 RMS, below the speech threshold of 400.
function fadingPacket() {
  return pcm16ToMuLaw(muLawToPcm16(makeSpeechMuLawFrame()).map((x) => x / 20));
}

function sendGeminiAudio(primary: Wire, audio: Uint8Array) {
  const pcm = muLawToPcm16(audio);
  const samples = new Int16Array(pcm.length * 3);
  for (let i = 0; i < pcm.length; i++) samples.fill(pcm[i]!, 3 * i, 3 * i + 3);
  const data = Buffer.from(samples.buffer).toString("base64");
  primary.message({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data } }],
      },
    },
  });
}

function playPackets(
  playback: Uint8Array,
): NonNullable<SetupRouteOptions["playConfirmationReadback"]> {
  return async (_result, _signal, meta) => {
    for (let i = 0; i < playback.length; i += 160)
      meta?.onReadbackFrameTransmitted?.(playback.subarray(i, i + 160));
    meta?.onArmed?.(1);
    return true;
  };
}

function sendSilenceFrames(route: NativeVoiceCallRoute, count: number) {
  for (let frame = 0; frame < count; frame++) {
    route.handleInboundAudio(new Uint8Array(160).fill(0xff));
  }
}

async function unlockImmediateBookingRoute(
  primary: Wire,
  route: NativeVoiceCallRoute,
  askId: string,
) {
  primary.message({
    toolCall: {
      functionCalls: [
        {
          id: askId,
          name: "prepare_booking",
          args: {
            pickup_location_ref: "loc-1",
            dropoff_location_ref: "loc-2",
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        },
      ],
    },
  });
  await tick();
  sendGeminiAudio(primary, makeSpeechMuLawFrame(1501));
  primary.message({ serverContent: { turnComplete: true } });
  route.handleInboundAudio(makeSpeechMuLawFrame());
  sendSilenceFrames(route, 40);
  await tick();
}

async function unlockImmediateBookingCall(
  activeCall: Call,
  postSilenceMs = 800,
) {
  activeCall.tool("prepare_booking", {
    pickup_location_ref: "loc-1",
    dropoff_location_ref: "loc-2",
    timing: { mode: "on_demand" },
    passenger_count: 1,
  });
  await activeCall.caller(200);
  activeCall.speak(200);
  await activeCall.caller(300, 2_000);
  await activeCall.caller(postSilenceMs);
}

function assertNonPiiShortCircuitReply(
  socket: Wire,
  callId: string,
  expectedSubstrings: string[] = [],
) {
  const reply = socket.sent.at(-1) as {
    toolResponse?: {
      functionResponses?: Array<{
        id: string;
        name: string;
        response: {
          outcome: string;
          error_code?: string;
          error_message?: string;
          retryable?: boolean;
        };
      }>;
    };
  };
  expect(reply).toMatchObject({
    toolResponse: {
      functionResponses: [
        {
          id: callId,
          name: "respond_to_confirmation",
          response: {
            outcome: "rejected",
            error_code: "CONFIRMATION_NOT_ARMED",
            retryable: false,
          },
        },
      ],
    },
  });
  const replyText = JSON.stringify(reply);
  expect(replyText).not.toContain("甲地");
  expect(replyText).not.toContain("乙地");
  expect(replyText).not.toContain(PROPOSAL_REF);
  const errorMessage =
    reply.toolResponse?.functionResponses?.[0]?.response.error_message ?? "";
  for (const snippet of expectedSubstrings) {
    expect(errorMessage.toLowerCase()).toContain(snippet.toLowerCase());
  }
}

describe("VOICE-GEMINI-CONFIRMATION-PREEMPT-20261217", () => {
  // Use a carrier clock independent of CPU time. Only the external
  // transport and the provider's semantic answer are simulated.
  async function replayAnswer(
    playback: Buffer,
    answer: Buffer,
    expectDecision: "confirm" | "reject" | undefined,
    delay = 0,
    previous?: Uint8Array,
    followUpSeconds?: number,
  ) {
    // Fake `Date` and `performance` together, once, before the route (and
    // its `RecentCarrierAudio` playout clock) exists at all. `estimatePlayoutStart`
    // reads `performance.now()` the moment the readback is armed -- inside
    // `armConfirmation` below, well before `playConfirmationReadback` itself
    // runs -- so faking it only inside that callback let a real,
    // test-runtime-dependent `performance.now()` leak into the playout
    // clock's baseline first, silently inflating every subsequent estimated
    // playout time by that (non-deterministic, setup-cost-dependent)
    // leftover and making the near-field echo window falsely swallow
    // genuine caller audio. `armConfirmation`'s own `previous`-dialogue leg
    // (below) can advance this same fake `performance` clock well before
    // `playConfirmationReadback` ever runs, so re-installing fake timers
    // later (which always resets `performance.now()` back to 0, discarding
    // whatever it already advanced to) would silently wipe that elapsed
    // time and desynchronize history's timestamps from the readback's own.
    // Only `vi.setSystemTime` below, never a re-install, touches the clock
    // again.
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    let transmitted = 0;
    const { route, adapter, sockets, confirmCalls } =
      setupGeminiConfirmationRoute({
        pbx: {
          sendAudio: (_id, chunk, sent) => {
            transmitted += chunk.length;
            sent?.();
          },
          flush: () => undefined,
        },
        playConfirmationReadback: async (_result, _signal, meta) => {
          // Backdate `Date` only (so downstream freshness checks see the
          // whole readback as already having happened) once the actual
          // frame-pacing starts. `performance` is already faked and keeps
          // advancing from wherever it is -- `setSystemTime` only moves the
          // already-faked `Date`, never resets `performance.now()`.
          vi.setSystemTime(Date.now() - playback.length / 8);
          for (let i = 0; i < playback.length; i += 160) {
            meta?.onReadbackFrameTransmitted?.(playback.subarray(i, i + 160));
            vi.advanceTimersByTime(20);
          }
          meta?.onArmed?.(1);
          return true;
        },
      });
    try {
      await armConfirmation(sockets[0]!, previous);
      expect(transmitted).toBe(previous?.length ?? 0);
      if (followUpSeconds !== undefined) {
        const primary = sockets[0]!;
        const cancel = vi.spyOn(adapter, "cancelResponse");
        const speech = Buffer.concat(
          Array.from({ length: 50 }, () => readbackToneFrame(0)),
        );
        for (let i = 0; i < followUpSeconds; i++) {
          sendGeminiAudio(primary, speech);
          vi.advanceTimersByTime(1000);
        }
        primary.message({ serverContent: { turnComplete: true } });
        // 24.92 s prompt + 80 ms of boundary padding leaves exactly 5 s.
        expect(cancel).toHaveBeenCalledTimes(followUpSeconds > 5 ? 1 : 0);
        expect(transmitted).toBe(Math.min(followUpSeconds, 5) * 8000);
      }
      vi.advanceTimersByTime(delay);
      const expected: Uint8Array[] = [];
      let end = 0;
      for (let i = 0; i < answer.length; i += 160) {
        const packet = answer.subarray(i, i + 160);
        const voiced =
          muLawToPcm16(packet).reduce((sum, x) => sum + x * x, 0) >=
          160 * 400 ** 2;
        if (voiced) end = expected.push(packet);
        else if (end) expected.push(Buffer.alloc(160, 255));
        route.handleInboundAudio(packet);
        vi.advanceTimersByTime(20);
      }
      sendSilenceFrames(route, 16);
      await tick();
      expect(confirmCalls).toHaveLength(0);
      if (!expectDecision) {
        expect(sockets).toHaveLength(1);
        return;
      }
      expect(sockets).toHaveLength(2);
      const child = sockets[1]!;
      child.open();
      child.message({ setupComplete: { sessionId: "isolated" } });
      await tick();
      const audio = child.sent.filter(
        (msg) => (msg.realtimeInput as { audio?: unknown })?.audio,
      );
      expect(audio).toHaveLength(1);
      const data = (audio[0]!.realtimeInput as { audio: { data: string } })
        .audio.data;
      const bytes = Buffer.from(data, "base64");
      const pcm = muLawToPcm16(Buffer.concat(expected.slice(0, end)));
      expect(bytes.length).toBe(4 * pcm.length);
      expect(
        pcm.every((sample, i) => bytes.readInt16LE(4 * i + 2) === sample),
      ).toBe(true);
      child.message({
        toolCall: {
          functionCalls: [
            {
              id: "iso",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: expectDecision },
            },
          ],
        },
      });
      await tick();
      expect(confirmCalls).toHaveLength(1);
      expect(confirmCalls[0]).toMatchObject({
        decision: expectDecision,
        proposalRef: PROPOSAL_REF,
        callId: expect.stringMatching(/^confirmation_/),
      });
      const meta = confirmCalls[0]!.meta;
      if (expectDecision === "confirm") {
        expect(meta?.sourceUtteranceRefs).toHaveLength(1);
        expect(meta?.confirmationUtterance).toMatchObject({
          sourceUtteranceRef: meta!.sourceUtteranceRefs[0],
          echoFiltered: true,
          startedAfterPlaybackSeq: 1,
        });
      } else expect(meta?.confirmationUtterance).toBeUndefined();
      expect(child.closed).toBe(true);
    } finally {
      vi.useRealTimers();
      route.close();
    }
  }

  it("keeps the prepare and present summaries off the main Gemini wire", async () => {
    const played = vi.fn(playPackets(readbackToneFrame(0)));
    const { route, sockets } = setupGeminiConfirmationRoute({
      pbx: {
        sendAudio: (_s, _c, onTransmitted) => {
          onTransmitted?.();
        },
        flush: () => undefined,
      },
      playConfirmationReadback: played,
    });
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary, undefined, true, route);
      const allResults = primary.sent.flatMap(
        (frame) =>
          (
            frame.toolResponse as
              | {
                  functionResponses: {
                    id?: string;
                    response: VoiceToolExecutionResult;
                  }[];
                }
              | undefined
          )?.functionResponses ?? [],
      );
      expect(allResults[0]).toMatchObject({
        id: "prepare1Ask",
        response: {
          tool: "prepare_booking",
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        },
      });
      const results = allResults.slice(1);
      expect(results).toHaveLength(2);
      for (const [index, { response }] of results.entries()) {
        expect.soft(response).toMatchObject({
          tool: index === 0 ? "prepare_booking" : "present_confirmation",
          suggested_next_actions: [
            index === 0 ? "present_confirmation" : "respond_to_confirmation",
          ],
          data: {
            proposal_ref: PROPOSAL_REF,
            expires_at: EXPIRES_AT,
            readback_instruction: expect.stringContaining(
              index === 0 ? "present_confirmation" : "靜待",
            ),
          },
        });
        expect.soft(JSON.stringify(response)).not.toContain(SUMMARY);
        expect.soft(JSON.stringify(response)).not.toContain(SUMMARY_FALLBACK);
      }
      expect(played.mock.calls[0]![0].data).toMatchObject({
        authoritative_readback: SUMMARY,
        readback_summary: SUMMARY_FALLBACK,
      });
      route.handleInboundAudio(makeSpeechMuLawFrame());
      sendSilenceFrames(route, 16);
      await tick();
      sockets[1]!.open();
      expect(JSON.stringify(sockets[1]!.sent)).toContain(SUMMARY);
    } finally {
      route.close();
    }
  });

  const corpus = process.env.DRTS_CONFIRMATION_PCMU;
  function longPrompt() {
    if (corpus) return readFileSync(`${corpus}/summary.ulaw`);
    const seed = readFileSync(
      "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
    );
    return Buffer.concat([seed, seed, seed, seed], 1246 * 160);
  }

  const reask =
    "[CONFIRMATION_ANSWER_DISCARDED] 沒有取得可用的答覆，不代表同意、拒絕或更正。請立即用語音只問一個問題：是否同意剛才覆誦的內容。不得改問是否取消、更改或其他事項，也不要重述摘要。不要呼叫 respond_to_confirmation。";

  function prompts(primary: Wire) {
    return primary.sent.flatMap(({ clientContent }) => {
      const content = clientContent as
        | { turnComplete?: boolean; turns?: unknown }
        | undefined;
      return content?.turnComplete ? [content] : [];
    });
  }

  function prompt(text: string) {
    return { turns: [{ role: "user", parts: [{ text }] }], turnComplete: true };
  }

  const nudge =
    "[EMPTY_TURN] 請依目前進度立即用語音回應來電者。這是系統提醒，不是來電者的答覆，不代表同意、拒絕或更正。不要呼叫 respond_to_confirmation。";

  function emptyTurn(primary: Wire) {
    primary.message({
      serverContent: { turnComplete: true },
      usageMetadata: {
        promptTokenCount: 918,
        candidatesTokenCount: 0,
        totalTokenCount: 918,
      },
    });
  }

  it("nudges the main Gemini socket once after 3 s of silence following an empty turn", () => {
    vi.useFakeTimers();
    const sendAudio = vi.fn();
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute({
      pbx: { sendAudio, flush: () => undefined },
    });
    try {
      const primary = sockets[0]!;
      primary.open();
      primary.message({ setupComplete: {} });
      route.handleInboundAudio(makeSpeechMuLawFrame());
      sendSilenceFrames(route, 15);
      const before = primary.sent.length;
      emptyTurn(primary);
      vi.advanceTimersByTime(2999);
      expect(primary.sent).toHaveLength(before);
      expect(sendAudio).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(primary.sent.slice(before)).toEqual([
        { clientContent: prompt(nudge) },
      ]);
      vi.advanceTimersByTime(4_999);
      expect(prompts(primary)).toEqual([prompt(nudge)]);
      // Never this prompt again. A model that stays silent anyway is up to
      // the guard of VOICE-SILENT-CALL-GUARD-20261224.
      vi.advanceTimersByTime(67_001);
      expect(
        prompts(primary).filter(({ turns }) =>
          JSON.stringify(turns).includes("[EMPTY_TURN]"),
        ),
      ).toEqual([prompt(nudge)]);
      sendGeminiAudio(primary, readbackToneFrame(0));
      expect(sendAudio).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(1);
      expect(confirmCalls).toHaveLength(0);
    } finally {
      route.close();
      vi.useRealTimers();
    }
  });

  it.each([
    "caller",
    "continuing speech",
    "audio",
    "tool",
    "invalid tool",
    "interruption",
    "transfer",
    "disconnect",
    "reconnect",
    "close",
  ])("cancels a pending empty turn on %s", async (reason) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { route, sockets, adapter } = setupGeminiConfirmationRoute();
    try {
      const primary = sockets[0]!;
      primary.open();
      primary.message({ setupComplete: {} });
      if (reason === "continuing speech")
        route.handleInboundAudio(makeSpeechMuLawFrame());
      emptyTurn(primary);
      vi.advanceTimersByTime(2999);
      switch (reason) {
        case "caller":
        case "continuing speech":
          route.handleInboundAudio(makeSpeechMuLawFrame());
          break;
        case "audio":
          sendGeminiAudio(primary, readbackToneFrame(0));
          primary.message({ serverContent: { turnComplete: true } });
          break;
        case "tool":
        case "invalid tool":
          primary.message({
            toolCall: {
              functionCalls: [
                {
                  id: "call",
                  name:
                    reason === "tool"
                      ? "respond_to_confirmation"
                      : "unsupported",
                  args: { proposal_ref: PROPOSAL_REF, decision: "reject" },
                },
              ],
            },
          });
          await tick();
          expect(primary.sent.at(-1)).toHaveProperty("toolResponse");
          primary.message({ serverContent: { turnComplete: true } });
          break;
        case "interruption":
          primary.message({
            serverContent: { interrupted: true, turnComplete: true },
          });
          break;
        case "transfer":
          expect(
            route.fence.transfer(
              route.fence.issueAccess("native_voice_provider")!,
              "human",
              "agent",
            ),
          ).toBe(true);
          emptyTurn(primary);
          break;
        case "disconnect":
          primary.close();
          break;
        case "reconnect": {
          const ready = adapter.reconnect();
          sockets[1]!.open();
          sockets[1]!.message({ setupComplete: {} });
          await ready;
          emptyTurn(primary);
          break;
        }
        case "close":
          route.close();
          break;
      }
      vi.advanceTimersByTime(6000);
      expect(sockets.flatMap(prompts)).toEqual([]);
    } finally {
      route.close();
      vi.useRealTimers();
    }
  });

  it("coalesces empty boundaries, resets after audio and fails the provider after two consecutive nudges", () => {
    vi.useFakeTimers();
    const { route, sockets, adapter } = setupGeminiConfirmationRoute();
    const ended = vi.fn();
    adapter.onEvent((event) => {
      if (event.kind === "ended") ended(event.reason);
    });
    try {
      const primary = sockets[0]!;
      primary.open();
      primary.message({ setupComplete: {} });
      for (let i = 0; i < 2; i++) {
        emptyTurn(primary);
        emptyTurn(primary);
        vi.advanceTimersByTime(3000);
      }
      expect(prompts(primary)).toEqual([prompt(nudge), prompt(nudge)]);
      emptyTurn(primary);
      vi.advanceTimersByTime(2999);
      sendGeminiAudio(primary, readbackToneFrame(0));
      primary.message({ serverContent: { turnComplete: true } });
      vi.advanceTimersByTime(3000);
      expect(ended).not.toHaveBeenCalled();
      for (let i = 0; i < 3; i++) {
        primary.message({ serverContent: { turnComplete: true } });
        vi.advanceTimersByTime(3000);
      }
      expect(prompts(primary)).toHaveLength(4);
      expect(ended).toHaveBeenCalledExactlyOnceWith("transport_error");
      expect(primary.closed).toBe(true);
      expect(route.isConnected()).toBe(false);
    } finally {
      route.close();
      vi.useRealTimers();
    }
  });

  it("suppresses empty turns during handoff wait until the API confirms cancellation", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { route, sockets } = setupGeminiConfirmationRoute();
    try {
      const primary = sockets[0]!;
      primary.open();
      primary.message({ setupComplete: {} });
      for (const call of [
        {
          id: "request",
          name: "request_handoff",
          args: {
            initiated_by: "customer_request",
            reason_summary: "轉接",
            customer_goal: "詢問",
          },
        },
        {
          id: "cancel",
          name: "cancel_handoff",
          args: { handoff_ref: "queue1" },
        },
      ]) {
        primary.message({ toolCall: { functionCalls: [call] } });
        primary.message({ serverContent: { turnComplete: true } });
        await tick();
        expect(primary.sent.at(-1)).toMatchObject({
          toolResponse: {
            functionResponses: [{ id: call.id, response: { outcome: "ok" } }],
          },
        });
        emptyTurn(primary);
        vi.advanceTimersByTime(3000);
        expect(prompts(primary)).toEqual(
          call.id === "request" ? [] : [prompt(nudge)],
        );
      }
    } finally {
      route.close();
      vi.useRealTimers();
    }
  });

  it("does not queue an empty turn during readback, even if playback finishes before the deadline", async () => {
    let finish!: (value: boolean) => void;
    const { route, sockets } = setupGeminiConfirmationRoute({
      playConfirmationReadback: () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    });
    try {
      const primary = sockets[0]!;
      primary.open();
      primary.message({ setupComplete: {} });
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "present",
              name: "present_confirmation",
              args: { proposal_ref: PROPOSAL_REF },
            },
          ],
        },
      });
      primary.message({ serverContent: { turnComplete: true } });
      await tick();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      emptyTurn(primary);
      finish(true);
      await tick();
      vi.advanceTimersByTime(3000);
      expect(prompts(primary)).toEqual([]);
    } finally {
      route.close();
      vi.useRealTimers();
    }
  });

  it.each(["collecting", "judging", "discarded"])(
    "defers to confirmation handling when an empty turn arrives while %s",
    async (phase) => {
      const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
      try {
        const primary = sockets[0]!;
        await armConfirmation(primary);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        if (phase === "discarded") {
          emptyTurn(primary);
          sendEcho(route, 14);
          emptyTurn(primary);
          sendSilenceFrames(route, 1);
          emptyTurn(primary);
        } else {
          route.handleInboundAudio(makeSpeechMuLawFrame());
          if (phase === "judging") {
            sendSilenceFrames(route, 15);
            await tick();
            sockets[1]!.open();
            sockets[1]!.message({ setupComplete: {} });
            await tick();
          }
          emptyTurn(primary);
        }
        vi.advanceTimersByTime(3000);
        expect(sockets.flatMap(prompts)).toEqual(
          phase === "discarded" ? [prompt(reask)] : [],
        );
        expect(confirmCalls).toHaveLength(0);
      } finally {
        route.close();
        vi.useRealTimers();
      }
    },
  );

  it("does not nudge OpenAI after an empty response.done", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { route, sockets } = setupOpenAiConfirmationRoute();
    try {
      const primary = sockets[0]!;
      primary.open();
      primary.message({ type: "session.created", session: { id: "main" } });
      await tick();
      expect(route.isConnected()).toBe(true);
      const before = primary.sent.length;
      primary.message({
        type: "response.created",
        response: { id: "empty", status: "in_progress" },
      });
      primary.message({
        type: "response.done",
        response: { id: "empty", status: "completed", output: [] },
      });
      vi.advanceTimersByTime(6000);
      expect(primary.sent).toHaveLength(before);
    } finally {
      route.close();
      vi.useRealTimers();
    }
  });

  it("keeps discarded answers silent on OpenAI", async () => {
    const { route, sockets, confirmCalls } = setupOpenAiConfirmationRoute();
    try {
      const primary = sockets[0]!;
      await armOpenAiConfirmation(primary);
      const before = primary.sent.length;
      sendEcho(route);
      await tick();
      expect(
        primary.sent
          .slice(before)
          .filter((frame) => frame.type === "conversation.item.create"),
      ).toEqual([]);
      expect(confirmCalls).toHaveLength(0);
    } finally {
      route.close();
    }
  });

  it.each(["echo", "uncertain", "short"] as const)(
    "reasks once after 300 ms for a discarded %s answer, even after a preemptive confirm",
    async (source) => {
      const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute({
        ...(source === "short"
          ? { playConfirmationReadback: playPackets(longPrompt()) }
          : {}),
      });
      try {
        const primary = sockets[0]!;
        await armConfirmation(primary);
        expect(primary.sent.at(-1)).toMatchObject({
          clientContent: { turnComplete: false },
        });
        await preempt(primary, "early");
        assertNonPiiShortCircuitReply(primary, "early", [
          "wait",
          "delivered automatically",
        ]);
        primary.message({ serverContent: { turnComplete: true } });
        const before = primary.sent.length;
        for (let i = 0; i < (source === "short" ? 9 : 12); i++)
          route.handleInboundAudio(
            source === "short"
              ? makeSpeechMuLawFrame(1501)
              : source === "echo"
                ? readbackToneFrame(0)
                : new Uint8Array(160).fill(0x1e),
          );
        sendSilenceFrames(route, 14);
        expect(prompts(primary)).toEqual([]);
        sendSilenceFrames(route, 1);
        await tick();
        if (source === "short") {
          // VOICE-ECHO-ANSWER-DISCARD-LONG-READBACK-20261222: a readback
          // too long for the single-packet strict scan to finish within
          // budget is not itself evidence of an echo. Nine genuine (non-echo)
          // voiced packets after a 24.92 s readback must still reach the
          // isolated judgment, unlike a genuine echo or an actually
          // ambiguous short answer (covered by the other two sources).
          expect(sockets).toHaveLength(2);
          const isolated = sockets[1]!;
          isolated.open();
          isolated.message({ setupComplete: { sessionId: "isolated" } });
          await tick();
          isolated.message({
            toolCall: {
              functionCalls: [
                {
                  id: "iso",
                  name: "respond_to_confirmation",
                  args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
                },
              ],
            },
          });
          await tick();
          expect(confirmCalls).toHaveLength(1);
          expect(confirmCalls[0]).toMatchObject({ decision: "confirm" });
          expect(confirmCalls[0]!.meta?.confirmationUtterance).toBeDefined();
          return;
        }
        expect(sockets).toHaveLength(1);
        expect(confirmCalls).toHaveLength(0);
        expect(
          primary.sent.slice(before).filter((frame) => !frame.realtimeInput),
        ).toEqual([{ clientContent: prompt(reask) }]);
        sendSilenceFrames(route, 30);
        expect(prompts(primary)).toEqual([prompt(reask)]);
      } finally {
        route.close();
      }
    },
  );

  function sendEcho(route: NativeVoiceCallRoute, quiet = 15) {
    for (let i = 0; i < 12; i++) route.handleInboundAudio(readbackToneFrame(0));
    sendSilenceFrames(route, quiet);
  }

  async function preempt(primary: Wire, id: string) {
    primary.message({
      toolCall: {
        functionCalls: [
          {
            id,
            name: "respond_to_confirmation",
            args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
          },
        ],
      },
    });
    await tick();
  }

  it("defers a reask when a late confirm arrives just before the gap", async () => {
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary);
      sendEcho(route, 14);
      await preempt(primary, "during_gap");
      assertNonPiiShortCircuitReply(primary, "during_gap", ["end of"]);
      expect(prompts(primary)).toEqual([]);
      sendSilenceFrames(route, 1);
      expect(prompts(primary)).toEqual([prompt(reask)]);
      expect(confirmCalls).toHaveLength(0);
      expect(sockets).toHaveLength(1);
    } finally {
      route.close();
    }
  });

  it.each([1, 3])(
    "does not promise a result to a late confirm after discard %i",
    async (count) => {
      const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
      try {
        const primary = sockets[0]!;
        await armConfirmation(primary);
        // B01-reject ordering: an uncertain 16th voiced packet retires the
        // answer, then the main socket tries to confirm after the gap.
        for (let i = 0; i < 15; i++)
          route.handleInboundAudio(makeSpeechMuLawFrame());
        route.handleInboundAudio(new Uint8Array(160).fill(0x1e));
        sendSilenceFrames(route, 15);
        for (let i = 1; i < count; i++) sendEcho(route);
        expect(prompts(primary)).toHaveLength(count);
        await preempt(primary, "late");
        assertNonPiiShortCircuitReply(primary, "late", [
          "no usable answer",
          count === 1 ? "ask again" : "present_confirmation",
        ]);
        expect(JSON.stringify(primary.sent.at(-1))).not.toContain(
          "delivered automatically",
        );
        expect(prompts(primary)).toHaveLength(count);
        expect(sockets).toHaveLength(1);
        expect(confirmCalls).toHaveLength(0);
      } finally {
        route.close();
      }
    },
  );

  it("preserves isolated judgment when reask audio overflows after a late confirm", async () => {
    const sent: Uint8Array[] = [];
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute({
      playConfirmationReadback: playPackets(longPrompt()),
      pbx: {
        sendAudio: (_id, chunk, transmit) => {
          sent.push(chunk);
          transmit?.();
        },
        flush: () => undefined,
      },
    });
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary);
      // VOICE-ECHO-ANSWER-DISCARD-LONG-READBACK-20261222: a genuine short
      // answer no longer discards just because the readback is too long
      // for the single-packet strict scan to finish within budget (see the
      // "short" source above), so this setup now needs a genuinely
      // ambiguous (not merely budget-unverifiable) answer to still reach
      // a reask -- an uncertain packet, like the sibling parametrized test.
      for (let i = 0; i < 12; i++)
        route.handleInboundAudio(new Uint8Array(160).fill(0x1e));
      sendSilenceFrames(route, 15);
      expect(prompts(primary)).toEqual([prompt(reask)]);
      await preempt(primary, "late");
      const audio = Buffer.concat(Array(100).fill(makeSpeechMuLawFrame(827)));
      sendGeminiAudio(primary, audio);
      sendGeminiAudio(primary, Buffer.concat([audio, audio]));
      primary.message({ serverContent: { turnComplete: true } });
      expect(sent.map((chunk) => chunk.length)).toEqual([audio.length]);
      for (let i = 0; i < 12; i++)
        route.handleInboundAudio(makeSpeechMuLawFrame(1661));
      sendSilenceFrames(route, 15);
      await tick();
      expect(sockets).toHaveLength(2);
      expect(confirmCalls).toHaveLength(0);
      await preempt(primary, "judging");
      assertNonPiiShortCircuitReply(primary, "judging", [
        "delivered automatically",
      ]);
      expect(sockets[1]!.closed).toBe(false);
    } finally {
      route.close();
    }
  });

  it("limits discarded answers to two reasks and one alternative per readback", async () => {
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary);
      const limit = prompt(
        "[CONFIRMATION_ANSWER_RETRY_LIMIT] 仍未取得可用的答覆，不代表同意、拒絕或更正。請呼叫 present_confirmation 由系統重新覆誦，或開口詢問來電者是否要轉真人。",
      );
      const expected = [prompt(reask), prompt(reask), limit];
      for (let i = 0; i < 5; i++) {
        sendEcho(route);
        expect(prompts(primary)).toEqual(expected.slice(0, i + 1));
      }
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "again",
              name: "present_confirmation",
              args: { proposal_ref: PROPOSAL_REF },
            },
          ],
        },
      });
      await tick();
      primary.message({ serverContent: { turnComplete: true } });
      sendEcho(route);
      expect(prompts(primary)).toEqual([...expected, prompt(reask)]);
      expect(confirmCalls).toHaveLength(0);
      expect(sockets).toHaveLength(1);
    } finally {
      route.close();
    }
  });

  it("VOICE-READBACK-REPRESENT-IDEMPOTENT-20261222: bounds retry-limit-invited present_confirmation replays to two per proposal, then asks the model to confirm directly or offer a human agent", async () => {
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary);
      const limit = prompt(
        "[CONFIRMATION_ANSWER_RETRY_LIMIT] 仍未取得可用的答覆，不代表同意、拒絕或更正。請呼叫 present_confirmation 由系統重新覆誦，或開口詢問來電者是否要轉真人。",
      );
      const completions = () =>
        primary.sent.filter((frame) =>
          JSON.stringify(frame).includes("confirmation_readback_completed"),
        ).length;
      const reachLimit = () => {
        for (let i = 0; i < 3; i++) sendEcho(route);
        expect(prompts(primary).at(-1)).toEqual(limit);
      };
      const replay = async (id: string) => {
        primary.message({
          toolCall: {
            functionCalls: [
              {
                id,
                name: "present_confirmation",
                args: { proposal_ref: PROPOSAL_REF },
              },
            ],
          },
        });
        await tick();
        primary.message({ serverContent: { turnComplete: true } });
        await tick();
      };
      reachLimit();
      // Replay 1/2: the retry-limit invite makes this a legitimate replay --
      // a real executeToolCall + a brand-new readback instance play out.
      await replay("replay1");
      expect(completions()).toBe(2);
      reachLimit();
      // Replay 2/2: still within budget.
      await replay("replay2");
      expect(completions()).toBe(3);
      reachLimit();
      // Budget exhausted: a third invited present_confirmation gets the
      // fixed ask-directly-or-handoff result instead of a third replay --
      // no executeToolCall, no new readback.
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "replay3",
              name: "present_confirmation",
              args: { proposal_ref: PROPOSAL_REF },
            },
          ],
        },
      });
      await tick();
      const response = primary.sent.at(-1) as {
        toolResponse?: {
          functionResponses?: { response?: { data?: unknown } }[];
        };
      };
      expect(
        response.toolResponse?.functionResponses?.[0]?.response?.data,
      ).toEqual({
        readback_instruction:
          "已重播達上限。請直接詢問來電者是否確認，或詢問是否要轉真人客服，不要再呼叫 present_confirmation。",
      });
      expect(completions()).toBe(3);
      expect(confirmCalls).toHaveLength(0);
      expect(sockets).toHaveLength(1);
    } finally {
      route.close();
    }
  });

  it.each([
    "clear",
    "barge-in",
    "handoff",
    "disconnect",
    "reconnect",
    "close",
    "expiry",
    "reject",
  ] as const)(
    "drops a pending reask on %s before the silence boundary",
    async (reason) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { route, adapter, sockets, confirmCalls } =
        setupGeminiConfirmationRoute({
          pbx: {
            sendAudio: (_id, _chunk, transmit) => transmit?.(),
            flush: () => undefined,
          },
        });
      try {
        const primary = sockets[0]!;
        await armConfirmation(primary);
        sendEcho(route, 14);
        switch (reason) {
          case "clear":
            route.fence.localClear();
            break;
          case "barge-in":
            {
              const cancel = vi.spyOn(adapter, "cancelResponse");
              sendGeminiAudio(primary, makeSpeechMuLawFrame(1661));
              route.handleInboundAudio(makeSpeechMuLawFrame());
              await tick();
              expect(cancel).toHaveBeenCalledTimes(1);
            }
            break;
          case "handoff":
            expect(
              route.fence.transfer(
                route.fence.issueAccess("native_voice_provider")!,
                "human",
                "agent",
              ),
            ).toBe(true);
            break;
          case "disconnect":
            primary.close();
            break;
          case "reconnect": {
            const ready = adapter.reconnect();
            sockets[1]!.open();
            sockets[1]!.message({
              setupComplete: { sessionId: "replacement" },
            });
            await ready;
            break;
          }
          case "close":
            route.close();
            break;
          case "expiry":
            vi.setSystemTime(Date.parse(EXPIRES_AT));
            break;
          case "reject":
            primary.message({
              toolCall: {
                functionCalls: [
                  {
                    id: "reject",
                    name: "respond_to_confirmation",
                    args: { proposal_ref: PROPOSAL_REF, decision: "reject" },
                  },
                ],
              },
            });
            await tick();
            expect(confirmCalls).toHaveLength(1);
            break;
        }
        sendSilenceFrames(route, 30);
        await tick();
        expect(sockets.flatMap(prompts)).toEqual([]);
        expect(sockets).toHaveLength(reason === "reconnect" ? 2 : 1);
      } finally {
        route.close();
        vi.useRealTimers();
      }
    },
  );

  it("VOICE-READBACK-REPRESENT-IDEMPOTENT-20261222: a duplicate present_confirmation for the same proposal does not drop a pending reask before the silence boundary", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute({
      pbx: {
        sendAudio: (_id, _chunk, transmit) => transmit?.(),
        flush: () => undefined,
      },
    });
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary);
      sendEcho(route, 14);
      const completedBefore = primary.sent.filter((frame) =>
        JSON.stringify(frame).includes("confirmation_readback_completed"),
      ).length;
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "replacement",
              name: "present_confirmation",
              args: { proposal_ref: PROPOSAL_REF },
            },
          ],
        },
      });
      await tick();
      // Fixed, non-PII result; the stale duplicate never re-runs
      // executeToolCall or clears the readback that is still awaiting the
      // caller's answer.
      const response = primary.sent.at(-1) as {
        toolResponse?: {
          functionResponses?: { response?: { data?: unknown } }[];
        };
      };
      expect(
        response.toolResponse?.functionResponses?.[0]?.response?.data,
      ).toEqual({
        readback_instruction:
          "確認摘要正在播放或已播放。請靜待來電者回答，不要再呼叫 present_confirmation。",
      });
      expect(confirmCalls).toHaveLength(0);
      const completedAfterDuplicate = primary.sent.filter((frame) =>
        JSON.stringify(frame).includes("confirmation_readback_completed"),
      ).length;
      expect(completedAfterDuplicate).toBe(completedBefore);
      // The pending reask that was already building before the duplicate
      // call survives untouched and still fires once the real silence
      // boundary is reached -- unlike every genuine invalidation reason
      // above, a stale duplicate present_confirmation must never discard it.
      sendSilenceFrames(route, 30);
      await tick();
      expect(sockets.flatMap(prompts)).toEqual([prompt(reask)]);
      expect(sockets).toHaveLength(1);
    } finally {
      route.close();
      vi.useRealTimers();
    }
  });

  it.each(["confirm", "reject"] as const)(
    // DEV-4 probe (.local/voice-e2e-live-provider-001-dev-4/7312aed6c/20261222T0258Z/probe.mjs):
    // a live call had the main connection call present_confirmation 20
    // times ~0.8s apart for the same proposal while the readback was still
    // playing; the old code aborted and restarted playback on every one of
    // them, so it never finished (19 aborts, 0 completions) and the caller
    // was never actually asked for a decision.
    "plays the readback exactly once across 20 duplicate present_confirmation calls, finishes it, and still isolates the caller's %s",
    async (decision) => {
      const starts: {
        signal: AbortSignal;
        release: (completed: boolean) => void;
      }[] = [];
      const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute({
        playConfirmationReadback: (_result, signal, meta) =>
          new Promise((resolve) => {
            let aborted = false;
            signal.addEventListener(
              "abort",
              () => {
                aborted = true;
                resolve(false);
              },
              { once: true },
            );
            starts.push({
              signal,
              release: (completed) => {
                if (aborted) return;
                meta?.onReadbackFrameTransmitted?.(readbackToneFrame(0));
                meta?.onReadbackFrameTransmitted?.(readbackToneFrame(160));
                meta?.onArmed?.(1);
                resolve(completed);
              },
            });
          }),
      });
      try {
        const primary = sockets[0]!;
        primary.open();
        primary.message({ setupComplete: { sessionId: "main" } });
        await tick();
        for (let i = 0; i < 20; i++) {
          primary.message({
            toolCall: {
              functionCalls: [
                {
                  id: `present${i + 1}`,
                  name: "present_confirmation",
                  args: { proposal_ref: PROPOSAL_REF },
                },
              ],
            },
          });
          await tick();
        }
        // Exactly one playback ever started, and it was never aborted --
        // the 19 repeats all got the fixed, non-PII busy result instead.
        expect(starts).toHaveLength(1);
        expect(starts[0]!.signal.aborted).toBe(false);
        starts[0]!.release(true);
        await waitFor(() => {
          expect(
            primary.sent.some((frame) =>
              JSON.stringify(frame).includes("confirmation_readback_completed"),
            ),
          ).toBe(true);
        });
        primary.message({ serverContent: { turnComplete: true } });
        await tick();
        for (let i = 0; i < 12; i++)
          route.handleInboundAudio(makeSpeechMuLawFrame(1661));
        sendSilenceFrames(route, 15);
        await tick();
        expect(sockets).toHaveLength(2);
        expect(confirmCalls).toHaveLength(0);
        const child = sockets[1]!;
        child.open();
        child.message({ setupComplete: { sessionId: "isolated" } });
        await tick();
        child.message({
          toolCall: {
            functionCalls: [
              {
                id: "after_spam",
                name: "respond_to_confirmation",
                args: { proposal_ref: PROPOSAL_REF, decision },
              },
            ],
          },
        });
        await tick();
        expect(confirmCalls).toHaveLength(1);
        expect(confirmCalls[0]).toMatchObject({ decision });
      } finally {
        route.close();
      }
    },
  );

  it.each(["confirm", "reject"] as const)(
    "filters reask playback and still isolates the next %s",
    async (decision) => {
      const sent: Uint8Array[] = [];
      const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute({
        pbx: {
          sendAudio: (_id, chunk, transmit) => {
            sent.push(chunk);
            transmit?.();
          },
          flush: () => undefined,
        },
      });
      try {
        const primary = sockets[0]!;
        await armConfirmation(primary);
        sendEcho(route);
        expect(prompts(primary)).toEqual([prompt(reask)]);
        for (let i = 0; i < 12; i++)
          sendGeminiAudio(primary, makeSpeechMuLawFrame(1501));
        primary.message({ serverContent: { turnComplete: true } });
        expect(sent).toHaveLength(12);
        for (const frame of sent) route.handleInboundAudio(frame);
        sendSilenceFrames(route, 15);
        expect(prompts(primary)).toEqual([prompt(reask), prompt(reask)]);
        expect(sockets).toHaveLength(1);
        for (let i = 0; i < 12; i++)
          route.handleInboundAudio(makeSpeechMuLawFrame(1661));
        sendSilenceFrames(route, 15);
        await tick();
        expect(sockets).toHaveLength(2);
        expect(confirmCalls).toHaveLength(0);
        const child = sockets[1]!;
        child.open();
        child.message({ setupComplete: { sessionId: "isolated" } });
        await tick();
        child.message({
          toolCall: {
            functionCalls: [
              {
                id: "after_retry",
                name: "respond_to_confirmation",
                args: { proposal_ref: PROPOSAL_REF, decision },
              },
            ],
          },
        });
        await tick();
        expect(confirmCalls).toHaveLength(1);
        expect(confirmCalls[0]).toMatchObject({
          decision,
          callId: expect.stringMatching(/^confirmation_/),
        });
        if (decision === "confirm")
          expect(confirmCalls[0]!.meta?.confirmationUtterance).toMatchObject({
            echoFiltered: true,
            startedAfterPlaybackSeq: 1,
          });
        const results = prompts(primary);
        expect(results).toHaveLength(3);
        expect(JSON.stringify(results[2])).toContain("[CONFIRMATION_RESULT]");
        sendEcho(route);
        expect(prompts(primary)).toEqual(results);
      } finally {
        route.close();
      }
    },
  );

  for (const decision of ["confirm", "reject"] as const) {
    it.each([0, 2, 5, 6, 12, 30])(
      `isolates ${decision} after %is of follow-up speech`,
      async (seconds) => {
        const answer = corpus
          ? readFileSync(`${corpus}/${decision}.ulaw`)
          : Buffer.concat(
              Array.from({ length: 10 }, () =>
                makeSpeechMuLawFrame(decision === "confirm" ? 1501 : 1661),
              ),
            );
        await replayAnswer(
          longPrompt(),
          answer,
          decision,
          0,
          undefined,
          seconds,
        );
      },
      15000,
    );
  }

  it.each(["drain", "barge-in", "echo"] as const)(
    "reserves irregular queued deltas across responses until %s",
    async (mode) => {
      const queue: {
        audio: Uint8Array;
        transmit: () => void;
        discard: () => void;
      }[] = [];
      const sent: Uint8Array[] = [];
      const { route, adapter, sockets } = setupGeminiConfirmationRoute({
        playConfirmationReadback: playPackets(longPrompt()),
        pbx: {
          sendAudio: (_id, audio, transmit, discard) => {
            queue.push({
              audio,
              transmit: () => {
                sent.push(audio);
                transmit?.();
              },
              discard: () => discard?.(),
            });
            return "queued";
          },
          flush: () => {
            for (const item of queue.splice(0)) item.discard();
          },
        },
      });
      const recorded = vi.spyOn(
        ConfirmationEchoReference.prototype,
        "recordFollowUp",
      );
      const cancel = vi.spyOn(adapter, "cancelResponse");
      try {
        const primary = sockets[0]!;
        await armConfirmation(primary);
        const generation = route.fence.getGeneration();
        const frame = makeSpeechMuLawFrame(827);
        const audio = Buffer.concat(Array.from({ length: 246 }, () => frame));
        // Two padded boundaries leave 39,360 samples. First turn ends
        // before its final queued delta reaches the carrier.
        sendGeminiAudio(primary, audio.subarray(0, 117));
        sendGeminiAudio(primary, audio.subarray(117, 17003));
        primary.message({ serverContent: { turnComplete: true } });
        expect(recorded).not.toHaveBeenCalled();
        queue.shift()!.transmit();
        sendGeminiAudio(primary, audio.subarray(17003, 20001));
        sendGeminiAudio(primary, audio.subarray(20001));
        sendGeminiAudio(primary, frame.subarray(0, 1));
        sendGeminiAudio(primary, frame);
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(route.fence.getGeneration()).toBe(generation);
        expect(queue.map((item) => item.audio.length)).toEqual([
          16886, 2998, 19359,
        ]);
        expect(recorded).toHaveBeenCalledTimes(1);
        if (mode !== "barge-in") {
          primary.message({ serverContent: { turnComplete: true } });
          for (const item of queue.splice(0)) item.transmit();
          expect(Buffer.concat(sent).equals(audio)).toBe(true);
        }
        for (let i = 0; i < 10; i++)
          route.handleInboundAudio(
            mode === "echo" ? frame : makeSpeechMuLawFrame(1501),
          );
        sendSilenceFrames(route, 16);
        await tick();
        expect(queue).toHaveLength(0);
        expect(recorded.mock.calls.map(([, chunk]) => chunk)).toEqual(sent);
        expect(recorded.mock.results.map((r) => r.value)).toEqual(
          sent.map(() => true),
        );
        expect(sockets).toHaveLength(mode === "echo" ? 1 : 2);
      } finally {
        recorded.mockRestore();
        route.close();
      }
    },
    15000,
  );

  it.each([
    "unanswered",
    "question",
    "collecting",
    "judging",
    "reask",
    "limit",
  ] as const)(
    "plays complete replies after overflow protection ends (%s)",
    async (phase) => {
      const sent: Uint8Array[] = [];
      const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute({
        playConfirmationReadback: playPackets(longPrompt()),
        pbx: {
          sendAudio: (_id, chunk, transmit) => {
            sent.push(chunk);
            transmit?.();
          },
          flush: () => undefined,
        },
      });
      try {
        const primary = sockets[0]!;
        await armConfirmation(primary);
        const second = Buffer.concat(
          Array.from({ length: 50 }, () => readbackToneFrame(0)),
        );
        function reply(seconds = 12) {
          const start = sent.length;
          for (let i = 0; i < seconds; i++) sendGeminiAudio(primary, second);
          primary.message({ serverContent: { turnComplete: true } });
          return Buffer.concat(sent.slice(start));
        }
        function speak() {
          for (let i = 0; i < 10; i++)
            route.handleInboundAudio(makeSpeechMuLawFrame(1501));
        }
        if (phase === "reask" || phase === "limit") {
          // VOICE-ECHO-ANSWER-DISCARD-LONG-READBACK-20261222: a genuine
          // short answer no longer discards just because the readback is
          // too long for the single-packet strict scan to finish within
          // budget, so reaching a reask here needs a genuinely ambiguous
          // (not merely budget-unverifiable) packet instead.
          for (let i = 0; i < (phase === "limit" ? 3 : 1); i++) {
            for (let j = 0; j < 12; j++)
              route.handleInboundAudio(new Uint8Array(160).fill(0x1e));
            sendSilenceFrames(route, 15);
          }
          expect(prompts(primary)).toHaveLength(phase === "limit" ? 3 : 1);
          if (phase === "reask") expect(reply()).toHaveLength(40000);
        } else if (phase !== "unanswered") {
          // Fill before onset. Changing the echo reference mid-scan would
          // independently invalidate that segment's accumulated correlations.
          if (phase === "collecting") expect(reply(5)).toHaveLength(40000);
          speak();
          if (phase === "collecting") expect(reply()).toHaveLength(0);
          sendSilenceFrames(route, 16);
          await tick();
          expect(sockets).toHaveLength(2);
          const child = sockets[1]!;
          child.open();
          child.message({ setupComplete: { sessionId: "isolated" } });
          await tick();
          if (phase === "judging") expect(reply()).toHaveLength(40000);
          child.message({
            toolCall: {
              functionCalls: [
                {
                  id: "question",
                  name: "respond_to_confirmation",
                  args: { proposal_ref: PROPOSAL_REF, decision: "unclear" },
                },
              ],
            },
          });
          await tick();
          expect(confirmCalls.map((call) => call.decision)).toEqual([
            "unclear",
          ]);
        } else {
          // Only the first oversized response may be cut before caller onset.
          expect(reply()).toHaveLength(40000);
        }
        const expected = Buffer.concat(Array(12).fill(second));
        const replies = [reply(), reply(), reply()];
        expect(replies.map((audio) => audio.length)).toEqual([
          96000, 96000, 96000,
        ]);
        for (const audio of replies) expect(audio.equals(expected)).toBe(true);

        // Once unindexed speech was allowed, a later yes needs a fresh readback.
        const count = sockets.length;
        speak();
        sendSilenceFrames(route, 16);
        await tick();
        expect(sockets).toHaveLength(count);
      } finally {
        route.close();
      }
    },
    15000,
  );

  it("keeps OpenAI readback private and cancels an oversized response before PBX admission", async () => {
    const sent: Uint8Array[] = [];
    const { route, sockets } = setupOpenAiConfirmationRoute({
      playConfirmationReadback: playPackets(longPrompt()),
      pbx: {
        sendAudio: (_id, chunk, transmit) => {
          sent.push(chunk);
          transmit?.();
        },
        flush: () => undefined,
      },
    });
    try {
      const socket = sockets[0]!;
      await armOpenAiConfirmation(socket);
      const output = socket.sent
        .map(
          (frame) =>
            frame.item as { call_id?: string; output: string } | undefined,
        )
        .find((item) => item?.call_id === "present1")!;
      expect(output.output).not.toContain(SUMMARY);
      expect(JSON.parse(output.output).data.readback_instruction).toContain(
        "靜待",
      );
      socket.message({
        type: "response.created",
        response: { id: "follow", status: "in_progress" },
      });
      for (const size of [117, 39884, 1])
        socket.message({
          type: "response.output_audio.delta",
          response_id: "follow",
          item_id: "item_follow",
          content_index: 0,
          output_index: 0,
          delta: Buffer.alloc(size, 0xff).toString("base64"),
        });
      expect(sent.map((chunk) => chunk.length)).toEqual([117]);
      expect(
        socket.sent.filter((frame) => frame.type === "response.cancel"),
      ).toMatchObject([{ response_id: "follow" }]);
      for (let i = 0; i < 10; i++)
        route.handleInboundAudio(makeSpeechMuLawFrame(1501));
      sendSilenceFrames(route, 16);
      await tick();
      const isolated = socket.sent.filter((frame) =>
        JSON.stringify(frame).includes("confirmation_request_id"),
      );
      expect(isolated).toHaveLength(1);
      expect(JSON.stringify(isolated)).toContain(SUMMARY);
    } finally {
      route.close();
    }
  }, 15000);

  it.each([1, 5, 9, 10])(
    "isolates %i independently cleared packets, including short answers",
    async (count) => {
      await replayAnswer(
        Buffer.concat([readbackToneFrame(0), readbackToneFrame(160)]),
        Buffer.concat(
          Array.from({ length: count }, () => makeSpeechMuLawFrame()),
        ),
        "confirm",
      );
    },
  );

  const priorSpeech = () =>
    readFileSync(
      "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
    ).subarray(0, 24000);

  it.each([3, 8])(
    "rejects %i-packet single and triple replays surrounded by speech, including after previous dialogue",
    async (count) => {
      let seed = 17;
      const playback = Buffer.from(
        pcm16ToMuLaw(
          Int16Array.from({ length: 4800 }, () => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return (seed >>> 18) - 8192;
          }),
        ),
      );
      const side = (hz: number) =>
        Array.from({ length: 5 }, () => makeSpeechMuLawFrame(hz));
      const delay = count === 3 ? 0 : 2500;
      const answer = (middle: Uint8Array) =>
        Buffer.concat([...side(1501), middle, ...side(1661)]);
      await replayAnswer(playback, answer(Buffer.alloc(0)), "confirm", delay);
      await replayAnswer(
        playback,
        answer(playback.subarray(1601, 1601 + count * 160)),
        undefined,
        delay,
      );
      const previous = priorSpeech();
      const x = muLawToPcm16(playback);
      const triple = pcm16ToMuLaw(
        Int16Array.from({ length: count * 160 }, (_, i) => {
          const j = 1601 + i;
          return Math.round(0.4 * (x[j]! - x[j + 33]! + x[j + 66]!));
        }),
      );
      await replayAnswer(
        playback,
        answer(Buffer.alloc(0)),
        "confirm",
        delay,
        previous,
      );
      for (const echo of [playback.subarray(1601, 1601 + count * 160), triple])
        await replayAnswer(playback, answer(echo), undefined, delay, previous);
    },
    15000,
  );

  it.each([1, 5, 9])(
    "requires every packet of a short answer to clear the dev scan (%i packets)",
    async (count) => {
      const playback = Buffer.concat([
        readbackToneFrame(0),
        readbackToneFrame(160),
      ]);
      for (const index of new Set([0, count - 1])) {
        const packets = Array.from({ length: count }, () =>
          makeSpeechMuLawFrame(),
        );
        packets[index] = readbackToneFrame(0);
        await replayAnswer(playback, Buffer.concat(packets), undefined);
      }
    },
  );

  it("keeps pending short-answer checks across a 280 ms pause", async () => {
    const playback = Buffer.concat([
      readbackToneFrame(0),
      readbackToneFrame(160),
    ]);
    const prefix = Array.from({ length: 8 }, () => makeSpeechMuLawFrame());
    const pause = Buffer.alloc(14 * 160, 255);
    const answer = (last: Uint8Array) =>
      Buffer.concat([...prefix, pause, last]);
    await replayAnswer(playback, answer(makeSpeechMuLawFrame()), "confirm");
    await replayAnswer(playback, answer(readbackToneFrame(0)), undefined);
    prefix[0] = readbackToneFrame(0);
    await replayAnswer(playback, answer(makeSpeechMuLawFrame()), undefined);
  });

  it.each([
    "direct",
    "inverted",
    "pair",
    "triple",
    "mix",
    "ambiguous",
  ] as const)(
    "rejects a near %s return inside a longer independent turn",
    async (kind) => {
      let seed = 42;
      const playback = Buffer.from(
        pcm16ToMuLaw(
          Int16Array.from({ length: 4800 }, () => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return (seed >>> 18) - 8192;
          }),
        ),
      );
      const x = muLawToPcm16(playback);
      const replay = pcm16ToMuLaw(
        Int16Array.from({ length: 480 }, (_, i) => {
          const j = 1601 + i;
          const first = x[j]!;
          if (kind === "direct") return first;
          if (kind === "inverted") return -first;
          const pair = first - x[j + 33]!;
          if (kind === "pair") return Math.round(0.4 * pair);
          const noise = kind === "mix" ? 350 : kind === "ambiguous" ? 3000 : 0;
          return Math.round(
            0.4 * (pair + x[j + 66]!) + noise * Math.sin(i * 0.73),
          );
        }),
      );
      const answer = Buffer.concat([
        ...Array.from({ length: 5 }, () => makeSpeechMuLawFrame(1501)),
        replay,
        ...Array.from({ length: 5 }, () => makeSpeechMuLawFrame(1661)),
      ]);
      for (const delay of [0, 500, 1500])
        await replayAnswer(playback, answer, undefined, delay);
    },
  );

  it("retires the whole answer if resumed speech interrupts queued output", async () => {
    let queued = 0;
    const { route, sockets } = setupGeminiConfirmationRoute({
      pbx: {
        sendAudio: () => {
          queued++;
          return "queued";
        },
        flush: () => undefined,
      },
    });
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary);
      for (let i = 0; i < 10; i++)
        route.handleInboundAudio(makeSpeechMuLawFrame());
      sendSilenceFrames(route, 1);
      primary.message({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: Buffer.alloc(960, 1).toString("base64"),
                },
              },
            ],
          },
        },
      });
      await tick();
      expect(queued).toBe(1);
      route.handleInboundAudio(makeSpeechMuLawFrame());
      sendSilenceFrames(route, 16);
      await tick();
      expect(prompts(primary)).toEqual([]);
      expect(sockets).toHaveLength(1);
    } finally {
      route.close();
    }
  });

  if (corpus) {
    it("isolates #4054 confirm after dialogue and a 24.92 second readback", async () => {
      await replayAnswer(
        readFileSync(`${corpus}/summary.ulaw`),
        readFileSync(`${corpus}/confirm.ulaw`),
        "confirm",
        0,
        priorSpeech(),
      );
    }, 15000);

    // The original Wire reflection and mixed replay controls have exactly
    // five voiced packets. The three middle packets replay material sent
    // over 16 s earlier, even when the caller starts immediately.
    it.each(["reflection", "mix", "direct"] as const)(
      "rejects a five-packet turn containing the delayed #4054 %s",
      async (kind) => {
        const playback = readFileSync(`${corpus}/summary.ulaw`);
        expect(playback.length).toBe(1246 * 160);
        const x = muLawToPcm16(playback);
        const replay =
          kind === "direct"
            ? playback.subarray(70975, 70975 + 480)
            : kind === "reflection"
              ? pcm16ToMuLaw(
                  Int16Array.from({ length: 480 }, (_, i) =>
                    Math.round(
                      -(x[70975 + i]! + x[71008 + i]! + x[71041 + i]!) / 4,
                    ),
                  ),
                )
              : readFileSync(`${corpus}/reject.ulaw`).subarray(
                  39 * 160,
                  42 * 160,
                );
        // Fake `performance` ALONE before the route exists, so no real,
        // test-runtime-dependent `performance.now()` leaks into the
        // playout clock's baseline (see `replayAnswer` above). `Date`
        // stays real until the frame-pacing loop below actually needs it
        // backdated.
        vi.useFakeTimers({ toFake: ["performance"] });
        const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute({
          playConfirmationReadback: async (_result, _signal, meta) => {
            // Pace the carrier without waiting 24.92 s or advancing provider
            // timers. `performance` restarts at 0 again here, but nothing
            // advanced it since the bare install above, so this is a
            // continuation, not a reset.
            vi.useFakeTimers({
              toFake: ["Date", "performance"],
              now: Date.now() - 24_920,
            });
            for (let i = 0; i < playback.length; i += 160) {
              meta?.onReadbackFrameTransmitted?.(playback.subarray(i, i + 160));
              vi.advanceTimersByTime(20);
            }
            meta?.onArmed?.(1);
            return true;
          },
        });
        try {
          await armConfirmation(sockets[0]!);
          const answer = Buffer.concat([
            makeSpeechMuLawFrame(1501),
            replay,
            makeSpeechMuLawFrame(1661),
          ]);
          expect(answer.length).toBe(5 * 160);
          for (let i = 0; i < answer.length; i += 160) {
            route.handleInboundAudio(answer.subarray(i, i + 160));
            vi.advanceTimersByTime(20);
          }
          for (let i = 0; i < 16; i++) {
            sendSilenceFrames(route, 1);
            vi.advanceTimersByTime(20);
          }
          await tick();
          expect(sockets).toHaveLength(1);
          expect(confirmCalls).toHaveLength(0);
        } finally {
          vi.useRealTimers();
          route.close();
        }
      },
    );

    it.each(["confirm", "reject"] as const)(
      "isolates the complete #4054 %s after short and long playback",
      async (name) => {
        const answer = readFileSync(`${corpus}/${name}.ulaw`);
        await replayAnswer(
          Buffer.concat([readbackToneFrame(0), readbackToneFrame(160)]),
          answer,
          name,
        );
        await replayAnswer(
          readFileSync(`${corpus}/summary.ulaw`),
          answer,
          name,
        );
      },
      20000,
    );

    it.each(["confirm", "reject"] as const)(
      "preserves the #4054 %s segment at four onset delays",
      async (decision) => {
        const playback = readFileSync(`${corpus}/summary.ulaw`);
        const original = readFileSync(`${corpus}/${decision}.ulaw`);
        // Only remove the leading quiet before the first VAD onset. The
        // separate whole-clip control above includes that original silence.
        const voiced = original.subarray(
          (decision === "confirm" ? 14 : 13) * 160,
        );
        for (const delay of [0, 200, 500, 1000])
          await replayAnswer(playback, voiced, decision, delay);
      },
      30000,
    );

    it("isolates the ten voiced packets of 確認 after the long readback", async () => {
      const answer = readFileSync(`${corpus}/a2-queren.ulaw`);
      await replayAnswer(
        readFileSync(`${corpus}/summary.ulaw`),
        answer,
        "confirm",
      );
    });

    it("rejects delayed single-path replay of 25 packets even inside a longer answer", async () => {
      const playback = readFileSync(`${corpus}/summary.ulaw`);
      await replayAnswer(
        playback,
        Buffer.concat([
          makeSpeechMuLawFrame(1501),
          playback.subarray(70975, 70975 + 25 * 160),
          makeSpeechMuLawFrame(1661),
        ]),
        undefined,
        2500,
      );
    });

    it.each([8, 9, 10, 25])(
      "rejects %i packets of distant three-path replay surrounded by speech",
      async (count) => {
        const playback = readFileSync(`${corpus}/summary.ulaw`);
        const x = muLawToPcm16(playback);
        const replay = pcm16ToMuLaw(
          Int16Array.from({ length: count * 160 }, (_, i) =>
            Math.round(-(x[70975 + i]! + x[71008 + i]! + x[71041 + i]!) / 4),
          ),
        );
        for (const side of [1, 5]) {
          await replayAnswer(
            playback,
            Buffer.concat([
              ...Array.from({ length: side }, () => makeSpeechMuLawFrame(1501)),
              replay,
              ...Array.from({ length: side }, () => makeSpeechMuLawFrame(1661)),
            ]),
            undefined,
          );
        }
      },
      20000,
    );
  }

  it.each(["echo", "uncertain"] as const)(
    "keeps the whole turn retired after %s followed by a fading syllable and 280 ms of quiet",
    async (source) => {
      const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
      try {
        await armConfirmation(sockets[0]!);
        route.handleInboundAudio(makeSpeechMuLawFrame());
        route.handleInboundAudio(
          source === "echo"
            ? readbackToneFrame(0)
            : new Uint8Array(160).fill(0x1e),
        );
        route.handleInboundAudio(fadingPacket());
        sendSilenceFrames(route, 14);
        expect(prompts(sockets[0]!)).toEqual([]);
        route.handleInboundAudio(makeSpeechMuLawFrame());
        sendSilenceFrames(route, 15);
        await tick();
        expect(prompts(sockets[0]!)).toEqual([prompt(reask)]);
        expect(sockets).toHaveLength(1);
        expect(confirmCalls).toHaveLength(0);
        // The release margin is bounded even under sustained low noise.
        for (let i = 0; i < 10; i++)
          route.handleInboundAudio(makeSpeechMuLawFrame());
        for (let i = 0; i < 15; i++) route.handleInboundAudio(fadingPacket());
        expect(sockets).toHaveLength(1);
        route.handleInboundAudio(fadingPacket());
        expect(sockets).toHaveLength(2);
      } finally {
        route.close();
      }
    },
  );

  // Synthetic controls exercise #4054's packet timing independently of
  // source ambiguity. Only the isolated Wire supplies decision semantics.
  it.each([
    ["confirm", "short"],
    ["reject", "short"],
    ["confirm", "24.92s"],
    ["reject", "24.92s"],
    ["confirm", "24.92s two tones"],
    ["reject", "24.92s two tones"],
  ] as const)(
    "delivers the complete isolated %s control after %s playback",
    async (decision, mode) => {
      const twoTones = mode === "24.92s two tones";
      const seed = readFileSync(
        "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
      );
      const playback =
        mode === "short"
          ? Buffer.concat([readbackToneFrame(0), readbackToneFrame(160)])
          : Buffer.concat([seed, seed, seed, seed], 1246 * 160);
      const runs =
        decision === "confirm"
          ? ([
              [14, 20],
              [30, 37],
              [43, 56],
            ] as const)
          : ([
              [13, 19],
              [35, 42],
              [47, 61],
            ] as const);
      const expected: Uint8Array[] = [];
      const frames: Uint8Array[] = [];
      if (twoTones) {
        for (let pair = 0; pair < 5; pair++)
          frames.push(makeSpeechMuLawFrame(1501), makeSpeechMuLawFrame(1661));
        if (decision === "reject") frames.reverse();
        expected.push(...frames);
      } else {
        const quiet = new Uint8Array(160).fill(0xff);
        const count = decision === "confirm" ? 82 : 85;
        for (let i = 0; i < count; i++) {
          const voiced = runs.some(([a, b]) => i >= a && i <= b);
          const packet = voiced
            ? makeSpeechMuLawFrame(1501 + (i % 4) * 40)
            : quiet;
          frames.push(i === runs[0][1] + 1 ? fadingPacket() : packet);
          if (i >= runs[0][0] && i <= runs[2][1]) expected.push(packet);
        }
      }
      const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute({
        onRespondToConfirmation: async (call, result) => ({
          ...result,
          data:
            call.decision === "reject"
              ? { decision_status: "rejected", proposal_ref: call.proposalRef }
              : { effect: "create_booking", receipt_status: "succeeded" },
        }),
        playConfirmationReadback: playPackets(playback),
      });
      try {
        const primary = sockets[0]!;
        await armConfirmation(primary);
        for (const [index, frame] of frames.entries()) {
          route.handleInboundAudio(frame);
          if (index <= runs[2][1])
            expect(sockets.length, `frame ${index}`).toBe(1);
        }
        if (twoTones) sendSilenceFrames(route, 15);
        await tick();
        expect(sockets).toHaveLength(2);
        const isolated = sockets[1]!;
        isolated.open();
        isolated.message({ setupComplete: { sessionId: "isolated" } });
        await tick();
        // The child receives the complete caller segment, upsampled to 16 kHz.
        const audio = isolated.sent.find(
          (message) => (message.realtimeInput as { audio?: unknown })?.audio,
        )?.realtimeInput as { audio: { data: string } };
        const bytes = Buffer.from(audio.audio.data, "base64");
        const original = muLawToPcm16(Buffer.concat(expected));
        expect(bytes.length).toBe(4 * original.length);
        expect(
          original.every(
            (sample, i) => bytes.readInt16LE(4 * i + 2) === sample,
          ),
        ).toBe(true);
        isolated.message({
          toolCall: {
            functionCalls: [
              {
                id: "iso",
                name: "respond_to_confirmation",
                args: { proposal_ref: PROPOSAL_REF, decision },
              },
            ],
          },
        });
        await tick();
        expect(confirmCalls).toHaveLength(1);
        const call = confirmCalls[0]!;
        expect(call).toMatchObject({
          decision,
          proposalRef: PROPOSAL_REF,
          callId: expect.stringMatching(/^confirmation_/),
        });
        // Only a confirmation binds to the single segment ref. Other
        // decisions retain the recent onset refs, without trusted consent.
        expect(call.meta?.sourceUtteranceRefs).toHaveLength(
          decision === "confirm" || twoTones ? 1 : runs.length,
        );
        if (decision === "confirm") {
          expect(call.meta?.confirmationUtterance).toMatchObject({
            sourceUtteranceRef: call.meta!.sourceUtteranceRefs[0],
            echoFiltered: true,
            startedAfterPlaybackSeq: 1,
          });
        } else {
          expect(call.meta?.confirmationUtterance).toBeUndefined();
        }
        expect(isolated.closed).toBe(true);
        const reply = primary.sent.at(-1)!.clientContent as {
          turns: { parts: { text: string }[] }[];
        };
        expect(
          JSON.parse(
            reply.turns[0]!.parts[0]!.text.replace(
              "[CONFIRMATION_RESULT] ",
              "",
            ),
          ),
        ).toMatchObject({
          outcome: "ok",
          data:
            decision === "reject"
              ? { decision_status: "rejected", proposal_ref: PROPOSAL_REF }
              : { effect: "create_booking", receipt_status: "succeeded" },
        });
      } finally {
        route.close();
      }
    },
    20_000,
  );

  it("preserves the isolated judgment and answers the main session's own confirm with a fixed, non-PII result instead of retiring it", async () => {
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary);

      // Caller speaks after the readback finished playing.
      route.handleInboundAudio(makeSpeechMuLawFrame());
      sendSilenceFrames(route, 15);
      await tick();

      // The worker opened an isolated judgment on a fresh child connection.
      const isolated = sockets[1]!;
      isolated.open();
      isolated.message({ setupComplete: { sessionId: "isolated" } });
      await tick();
      expect(isolated.closed).toBe(false);

      // Main dialogue model races ahead and calls respond_to_confirmation(confirm)
      // itself, before the isolated judgment resolves (no confirmationRequestId).
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "mainConfirm1",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
            },
          ],
        },
      });
      await tick();

      // Fixed behavior: the isolated channel survives the race...
      expect(isolated.closed).toBe(false);
      // ...the main model's own call never reaches real tool execution...
      expect(confirmCalls.some((c) => c.callId.endsWith(":mainConfirm1"))).toBe(
        false,
      );
      // ...and it gets a fixed, non-PII reply instead.
      assertNonPiiShortCircuitReply(primary, "mainConfirm1");

      // The isolated judgment now delivers its own, worker-verified confirm.
      isolated.message({
        toolCall: {
          functionCalls: [
            {
              id: "iso1",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
            },
          ],
        },
      });
      await tick();

      const isolatedCall = confirmCalls.find((c) =>
        c.callId.startsWith("confirmation_"),
      );
      expect(isolatedCall).toBeDefined();
      expect(isolatedCall?.meta?.confirmationUtterance).toBeDefined();
      expect(isolatedCall?.meta?.sourceUtteranceRefs).toHaveLength(1);
      expect(isolated.closed).toBe(true);

      expect(isolated.sent.at(-1)).toMatchObject({
        toolResponse: {
          functionResponses: [{ id: "iso1", response: { outcome: "ok" } }],
        },
      });
      const finalReply = primary.sent.at(-1)! as {
        clientContent: { turns: Array<{ parts: Array<{ text: string }> }> };
      };
      expect(finalReply).toMatchObject({
        clientContent: { turnComplete: true },
      });
      const relayedText = finalReply.clientContent.turns[0]!.parts[0]!.text;
      expect(relayedText).toContain("[CONFIRMATION_RESULT]");
      expect(
        JSON.parse(relayedText.replace("[CONFIRMATION_RESULT] ", "")),
      ).toMatchObject({ outcome: "ok", data: { status: "accepted" } });
    } finally {
      route.close();
    }
  });

  it("guards active callerSegment against duplicate present_confirmation (same or stale alternate proposal_ref) so live confirmation commits once", async () => {
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary);

      // Caller starts speaking "好，我確認送出。" (less than 300ms silence -> callerSegment active).
      route.handleInboundAudio(makeSpeechMuLawFrame());
      sendSilenceFrames(route, 5);
      await tick();
      expect(sockets).toHaveLength(1);

      for (const [id, ref] of [
        ["dupPresentSameRef", PROPOSAL_REF],
        ["dupPresentStaleAltRef", "prop_stale_duplicate_002"],
      ] as const) {
        primary.message({
          toolCall: {
            functionCalls: [
              { id, name: "present_confirmation", args: { proposal_ref: ref } },
            ],
          },
        });
        await tick();
        const response = primary.sent.at(-1) as {
          toolResponse?: {
            functionResponses?: {
              id?: string;
              response?: { data?: unknown };
            }[];
          };
        };
        expect(response.toolResponse?.functionResponses?.[0]?.id).toBe(id);
        expect(
          response.toolResponse?.functionResponses?.[0]?.response?.data,
        ).toEqual({
          readback_instruction:
            "確認摘要正在播放或已播放。請靜待來電者回答，不要再呼叫 present_confirmation。",
        });
      }

      // Finish silence boundary: preserved callerSegment opens isolated child and commits once.
      sendSilenceFrames(route, 10);
      await tick();
      expect(sockets).toHaveLength(2);
      const isolated = sockets[1]!;
      isolated.open();
      isolated.message({
        setupComplete: { sessionId: "isolated-dup-present" },
      });
      await tick();
      isolated.message({
        toolCall: {
          functionCalls: [
            {
              id: "isoAfterDupPresent",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
            },
          ],
        },
      });
      await tick();
      expect(confirmCalls).toHaveLength(1);
      expect(confirmCalls[0]?.decision).toBe("confirm");
    } finally {
      route.close();
    }
  });

  it("guards in-flight isolated confirmationDecision against duplicate present_confirmation", async () => {
    let resolveIsolated!: () => void;
    const isolatedGate = new Promise<void>((resolve) => {
      resolveIsolated = resolve;
    });
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute({
      onRespondToConfirmation: async (record, defaultResult) => {
        if (record.callId.startsWith("confirmation_")) {
          await isolatedGate;
        }
        return defaultResult;
      },
    });
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary);
      route.handleInboundAudio(makeSpeechMuLawFrame());
      sendSilenceFrames(route, 15);
      await tick();
      expect(sockets).toHaveLength(2);
      const isolated = sockets[1]!;
      isolated.open();
      isolated.message({ setupComplete: { sessionId: "isolated-inflight" } });
      await tick();
      isolated.message({
        toolCall: {
          functionCalls: [
            {
              id: "isoInflight1",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
            },
          ],
        },
      });
      await tick();

      // Main session tries to re-present while isolated judgment executeToolCall is still pending.
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "dupPresentInflight",
              name: "present_confirmation",
              args: { proposal_ref: PROPOSAL_REF },
            },
          ],
        },
      });
      await tick();
      const response = primary.sent.at(-1) as {
        toolResponse?: {
          functionResponses?: { id?: string; response?: { data?: unknown } }[];
        };
      };
      expect(response.toolResponse?.functionResponses?.[0]?.id).toBe(
        "dupPresentInflight",
      );
      expect(
        response.toolResponse?.functionResponses?.[0]?.response?.data,
      ).toEqual({
        readback_instruction:
          "確認摘要正在播放或已播放。請靜待來電者回答，不要再呼叫 present_confirmation。",
      });

      resolveIsolated();
      await tick();
      await tick();
      expect(confirmCalls).toHaveLength(1);
      expect(confirmCalls[0]?.decision).toBe("confirm");
    } finally {
      resolveIsolated();
      route.close();
    }
  });

  it("gates back-to-back present_confirmation calls synchronously while the first executeToolCall is still pending", async () => {
    let releaseFirstPresent!: () => void;
    const firstPresentGate = new Promise<void>((resolve) => {
      releaseFirstPresent = resolve;
    });
    let presentExecuteCount = 0;
    const sockets: Wire[] = [];
    const route = new NativeVoiceCallRoute({
      sessionId: "sess_sync_present_gate",
      scopeId: "gemini-preempt-scope",
      principalId: "native_voice_provider",
      pbx: { sendAudio: () => undefined, flush: () => undefined },
      outputSampleRateHz: 8_000,
      createDuplexSession: () =>
        new GeminiLiveDuplexSession(
          () => {
            const s = new Wire();
            sockets.push(s);
            return s;
          },
          {
            url: "wss://fixture.invalid",
            headers: {},
            model: "models/test",
            voice: "Aoede",
          },
        ),
      executeToolCall: async (proposal) => {
        if (proposal.name === "present_confirmation") {
          presentExecuteCount += 1;
          await firstPresentGate;
          return {
            tool: "present_confirmation",
            outcome: "ok",
            data: {
              proposal_ref: PROPOSAL_REF,
              confirmation_id: "conf_sync_1",
              authoritative_readback: "預約確認摘要",
              expires_at: new Date(Date.now() + 180_000).toISOString(),
            },
            correlation_ref: "corr_sync_1",
          };
        }
        return {
          tool: proposal.name,
          outcome: "ok",
          data: {},
          correlation_ref: "corr_other",
        };
      },
      playConfirmationReadback: async () => true,
    });
    try {
      const primary = sockets[0]!;
      primary.open();
      primary.message({ setupComplete: { sessionId: "primary-sync" } });
      await tick();

      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "firstPresent",
              name: "present_confirmation",
              args: { proposal_ref: PROPOSAL_REF },
            },
            {
              id: "secondPresentSameTick",
              name: "present_confirmation",
              args: { proposal_ref: "prop_stale_duplicate_002" },
            },
          ],
        },
      });
      await tick();
      await tick();
      await tick();

      expect(presentExecuteCount).toBe(1);
      expect(
        primary.sent.some((frame) =>
          JSON.stringify(frame).includes(
            "確認摘要正在播放或已播放。請靜待來電者回答，不要再呼叫 present_confirmation。",
          ),
        ),
      ).toBe(true);

      releaseFirstPresent();
      await tick();
      await tick();
      expect(presentExecuteCount).toBe(1);
    } finally {
      releaseFirstPresent();
      route.close();
    }
  });

  it("admits a worker retry present_confirmation after readback failure while still gating duplicate model calls during the retry", async () => {
    let releaseRetryPresent!: () => void;
    const retryPresentGate = new Promise<void>((resolve) => {
      releaseRetryPresent = resolve;
    });
    let presentExecuteCount = 0;
    const sockets: Wire[] = [];
    const route = new NativeVoiceCallRoute({
      sessionId: "sess_retry_present_gate",
      scopeId: "gemini-preempt-scope",
      principalId: "native_voice_provider",
      pbx: { sendAudio: () => undefined, flush: () => undefined },
      outputSampleRateHz: 8_000,
      createDuplexSession: () =>
        new GeminiLiveDuplexSession(
          () => {
            const s = new Wire();
            sockets.push(s);
            return s;
          },
          {
            url: "wss://fixture.invalid",
            headers: {},
            model: "models/test",
            voice: "Aoede",
          },
        ),
      executeToolCall: async (proposal) => {
        if (proposal.name === "present_confirmation") {
          presentExecuteCount += 1;
          if (presentExecuteCount === 2) {
            await retryPresentGate;
          }
          return {
            tool: "present_confirmation",
            outcome: "ok",
            data: {
              proposal_ref: PROPOSAL_REF,
              confirmation_id: `conf_retry_${presentExecuteCount}`,
              authoritative_readback: "預約確認摘要",
              expires_at: new Date(Date.now() + 180_000).toISOString(),
            },
            correlation_ref: `corr_retry_${presentExecuteCount}`,
          };
        }
        return {
          tool: proposal.name,
          outcome: "ok",
          data: {},
          correlation_ref: "corr_other",
        };
      },
      playConfirmationReadback: async () => presentExecuteCount >= 2,
    });
    try {
      const primary = sockets[0]!;
      primary.open();
      primary.message({ setupComplete: { sessionId: "primary-retry" } });
      await tick();

      // Model initiates present_confirmation; playback fails (non-barge-in)
      // so readbackFailed() synchronously queues a worker { retry: true }
      // present_confirmation for the same proposal_ref before outer settle().
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "firstPresentFail",
              name: "present_confirmation",
              args: { proposal_ref: PROPOSAL_REF },
            },
          ],
        },
      });
      await tick();
      await tick();
      await tick();

      // Worker retry MUST have been admitted and started executing.
      expect(presentExecuteCount).toBe(2);

      // Outer settle() already ran; verify it did NOT clobber the retry's
      // pendingConfirmation guard when the model sends a duplicate call.
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "dupDuringRetry",
              name: "present_confirmation",
              args: { proposal_ref: PROPOSAL_REF },
            },
          ],
        },
      });
      await tick();
      await tick();

      expect(presentExecuteCount).toBe(2);
      expect(
        primary.sent.some(
          (frame) =>
            JSON.stringify(frame).includes("dupDuringRetry") &&
            JSON.stringify(frame).includes(
              "確認摘要正在播放或已播放。請靜待來電者回答，不要再呼叫 present_confirmation。",
            ),
        ),
      ).toBe(true);

      releaseRetryPresent();
      await tick();
      await tick();
      expect(presentExecuteCount).toBe(2);
    } finally {
      releaseRetryPresent();
      route.close();
    }
  });

  it("short-circuits duplicate prepare_booking with identical args while confirmation is playing or armed", async () => {
    const sameArgs = {
      pickup_location_ref: "loc-1",
      dropoff_location_ref: "loc-2",
      timing: { mode: "on_demand" },
      passenger_count: 1,
    };
    const startWindow = async (sessionId: string) => {
      const sockets: Wire[] = [];
      let releasePlayback!: () => void;
      const playbackGate = new Promise<boolean>((resolve) => {
        releasePlayback = () => resolve(true);
      });
      const executedTools: Array<{ name: string; args: unknown }> = [];
      const route = new NativeVoiceCallRoute({
        sessionId,
        scopeId: "gemini-preempt-scope",
        principalId: "native_voice_provider",
        pbx: {
          sendAudio: (_s, _c, onTransmitted) => {
            onTransmitted?.();
          },
          flush: () => undefined,
        },
        outputSampleRateHz: 8_000,
        createDuplexSession: () =>
          new GeminiLiveDuplexSession(
            () => {
              const s = new Wire();
              sockets.push(s);
              return s;
            },
            {
              url: "wss://fixture.invalid",
              headers: {},
              model: "models/test",
              voice: "Aoede",
            },
          ),
        executeToolCall: async (proposal) => {
          executedTools.push({ name: proposal.name, args: proposal.args });
          if (proposal.name === "prepare_booking") {
            return {
              tool: "prepare_booking",
              outcome: "ok",
              data: { proposal_ref: PROPOSAL_REF },
              correlation_ref: "corr_prep_1",
            };
          }
          if (proposal.name === "present_confirmation") {
            return {
              tool: "present_confirmation",
              outcome: "ok",
              data: {
                proposal_ref: PROPOSAL_REF,
                confirmation_id: "conf_dup_prep_1",
                authoritative_readback: "預約確認摘要",
                expires_at: new Date(Date.now() + 180_000).toISOString(),
              },
              correlation_ref: "corr_pres_1",
            };
          }
          return {
            tool: proposal.name,
            outcome: "ok",
            data: {},
            correlation_ref: "corr_other",
          };
        },
        playConfirmationReadback: async (_result, _signal, meta) => {
          meta?.onArmed?.(1);
          return playbackGate;
        },
      });
      const primary = sockets[0]!;
      primary.open();
      primary.message({ setupComplete: { sessionId: `primary-${sessionId}` } });
      await tick();

      await unlockImmediateBookingRoute(primary, route, "prep1Ask");
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "prep1",
              name: "prepare_booking",
              args: { ...sameArgs, task_ref: "task_alpha" },
            },
          ],
        },
      });
      await tick();
      await tick();

      await unlockImmediateBookingRoute(primary, route, "prep2Ask");
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "pres1",
              name: "present_confirmation",
              args: { proposal_ref: PROPOSAL_REF },
            },
          ],
        },
      });
      await tick();
      await tick();
      return { route, primary, executedTools, releasePlayback };
    };

    // Sub-window 1: While playback is in flight, duplicate prepare_booking (even omitting task_ref)
    // must short-circuit without calling executeToolCall.
    {
      const { route, primary, executedTools, releasePlayback } =
        await startWindow("sess_dup_prepare_playing");
      try {
        primary.message({
          toolCall: {
            functionCalls: [
              {
                id: "prepDupPlaying",
                name: "prepare_booking",
                args: { ...sameArgs },
              },
            ],
          },
        });
        await tick();
        await tick();
        expect(
          executedTools.filter((t) => t.name === "prepare_booking"),
        ).toHaveLength(1);
        const dupPlayingResp = primary.sent.find((frame) =>
          JSON.stringify(frame).includes("prepDupPlaying"),
        );
        expect(
          (
            dupPlayingResp as {
              toolResponse?: {
                functionResponses?: Array<{ response?: { data?: unknown } }>;
              };
            }
          )?.toolResponse?.functionResponses?.[0]?.response?.data,
        ).toEqual({
          proposal_ref: PROPOSAL_REF,
          readback_instruction:
            "確認摘要正在播放或已播放。請靜待來電者回答，不要再呼叫 present_confirmation。",
        });
      } finally {
        releasePlayback();
        route.close();
      }
    }

    // Sub-window 2: Finish playback -> confirmation is now armed; duplicate prepare_booking with
    // matching task_ref must still short-circuit.
    {
      const { route, primary, executedTools, releasePlayback } =
        await startWindow("sess_dup_prepare_armed");
      try {
        releasePlayback();
        await tick();
        await tick();
        primary.message({
          toolCall: {
            functionCalls: [
              {
                id: "prepDupArmed",
                name: "prepare_booking",
                args: { ...sameArgs, task_ref: "task_alpha" },
              },
            ],
          },
        });
        await tick();
        await tick();
        expect(
          executedTools.filter((t) => t.name === "prepare_booking"),
        ).toHaveLength(1);
        const dupArmedResp = primary.sent.find((frame) =>
          JSON.stringify(frame).includes("prepDupArmed"),
        );
        expect(
          (
            dupArmedResp as {
              toolResponse?: {
                functionResponses?: Array<{ response?: { data?: unknown } }>;
              };
            }
          )?.toolResponse?.functionResponses?.[0]?.response?.data,
        ).toEqual({
          proposal_ref: PROPOSAL_REF,
          readback_instruction:
            "確認摘要正在播放或已播放。請靜待來電者回答，不要再呼叫 present_confirmation。",
        });
      } finally {
        releasePlayback();
        route.close();
      }
    }

    // Sub-window 3: An explicit distinct task_ref with identical trip fields represents a separate
    // booking task and must reach executeToolCall.
    {
      const { route, primary, executedTools, releasePlayback } =
        await startWindow("sess_dup_prepare_distinct");
      try {
        releasePlayback();
        await tick();
        await tick();
        primary.message({
          toolCall: {
            functionCalls: [
              {
                id: "prepDistinctTask",
                name: "prepare_booking",
                args: { ...sameArgs, task_ref: "task_beta" },
              },
            ],
          },
        });
        await tick();
        await tick();
        expect(
          executedTools.filter((t) => t.name === "prepare_booking"),
        ).toHaveLength(2);
      } finally {
        releasePlayback();
        route.close();
      }
    }
  });

  it("allows prepare_booking with different args mid-playback without aborting the current readback", async () => {
    const sockets: Wire[] = [];
    let readbackAborted = false;
    let releasePlayback!: () => void;
    const playbackGate = new Promise<boolean>((resolve) => {
      releasePlayback = () => resolve(true);
    });
    const executedPrepares: string[] = [];
    const route = new NativeVoiceCallRoute({
      sessionId: "sess_dup_prepare_diff",
      scopeId: "gemini-preempt-scope",
      principalId: "native_voice_provider",
      pbx: {
        sendAudio: (_s, _c, onTransmitted) => {
          onTransmitted?.();
        },
        flush: () => undefined,
      },
      outputSampleRateHz: 8_000,
      createDuplexSession: () =>
        new GeminiLiveDuplexSession(
          () => {
            const s = new Wire();
            sockets.push(s);
            return s;
          },
          {
            url: "wss://fixture.invalid",
            headers: {},
            model: "models/test",
            voice: "Aoede",
          },
        ),
      executeToolCall: async (proposal, callId) => {
        if (proposal.name === "prepare_booking") {
          executedPrepares.push(callId);
          return {
            tool: "prepare_booking",
            outcome: "ok",
            data: {
              proposal_ref: callId.endsWith("prep1")
                ? PROPOSAL_REF
                : "prop_second_trip",
            },
            correlation_ref: `corr_${callId}`,
          };
        }
        if (proposal.name === "present_confirmation") {
          return {
            tool: "present_confirmation",
            outcome: "ok",
            data: {
              proposal_ref: PROPOSAL_REF,
              confirmation_id: "conf_diff_prep_1",
              authoritative_readback: "預約確認摘要",
              expires_at: new Date(Date.now() + 180_000).toISOString(),
            },
            correlation_ref: "corr_pres_diff",
          };
        }
        return {
          tool: proposal.name,
          outcome: "ok",
          data: {},
          correlation_ref: "corr_other",
        };
      },
      playConfirmationReadback: async (_result, signal, meta) => {
        signal.addEventListener("abort", () => {
          readbackAborted = true;
        });
        meta?.onArmed?.(1);
        return playbackGate;
      },
    });
    try {
      const primary = sockets[0]!;
      primary.open();
      primary.message({ setupComplete: { sessionId: "primary-diff-prep" } });
      await tick();

      await unlockImmediateBookingRoute(primary, route, "prep1Ask");
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "prep1",
              name: "prepare_booking",
              args: {
                pickup_location_ref: "loc-1",
                dropoff_location_ref: "loc-2",
                timing: { mode: "on_demand" },
                passenger_count: 1,
              },
            },
          ],
        },
      });
      await tick();
      await tick();

      await unlockImmediateBookingRoute(primary, route, "prep2Ask");
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "pres1",
              name: "present_confirmation",
              args: { proposal_ref: PROPOSAL_REF },
            },
          ],
        },
      });
      await tick();
      await tick();

      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "prep2Diff",
              name: "prepare_booking",
              args: {
                pickup_location_ref: "loc-3",
                dropoff_location_ref: "loc-4",
                timing: { mode: "on_demand" },
                passenger_count: 2,
              },
            },
          ],
        },
      });
      await tick();
      await tick();

      expect(readbackAborted).toBe(false);
      releasePlayback();
      await tick();
      await tick();
      expect(executedPrepares).toHaveLength(2);
      expect(readbackAborted).toBe(false);
    } finally {
      releasePlayback();
      route.close();
    }
  });

  it("allows re-confirmation with a new proposal_ref after the passenger changes details post-readback", async () => {
    const sockets: Wire[] = [];
    const presentedRefs: string[] = [];
    const confirmCalls: ConfirmCallRecord[] = [];
    const route = new NativeVoiceCallRoute({
      sessionId: "sess_reconfirm_after_change",
      scopeId: "gemini-preempt-scope",
      principalId: "native_voice_provider",
      pbx: {
        sendAudio: (_s, _c, onTransmitted) => {
          onTransmitted?.();
        },
        flush: () => undefined,
      },
      outputSampleRateHz: 8_000,
      createDuplexSession: () =>
        new GeminiLiveDuplexSession(
          () => {
            const s = new Wire();
            sockets.push(s);
            return s;
          },
          {
            url: "wss://fixture.invalid",
            headers: {},
            model: "models/test",
            voice: "Aoede",
          },
        ),
      executeToolCall: async (proposal, callId, _signal, meta) => {
        if (proposal.name === "prepare_booking") {
          const isUpdated =
            proposal.args.pickup_location_ref === "loc-3" &&
            proposal.args.passenger_count === 2;
          return {
            tool: "prepare_booking",
            outcome: "ok",
            data: {
              proposal_ref: isUpdated ? "prop_updated_trip" : PROPOSAL_REF,
            },
            correlation_ref: `corr_${callId}`,
          };
        }
        if (proposal.name === "present_confirmation") {
          presentedRefs.push(proposal.args.proposal_ref);
          return {
            tool: "present_confirmation",
            outcome: "ok",
            data: {
              proposal_ref: proposal.args.proposal_ref,
              confirmation_id: `conf_${proposal.args.proposal_ref}`,
              authoritative_readback:
                proposal.args.proposal_ref === "prop_updated_trip"
                  ? "確認改為從丙地到丁地、兩位乘客嗎？"
                  : SUMMARY,
              expires_at: new Date(Date.now() + 180_000).toISOString(),
            },
            correlation_ref: `corr_${callId}`,
          };
        }
        if (proposal.name === "respond_to_confirmation") {
          confirmCalls.push({
            callId,
            meta,
            decision: proposal.args.decision,
            proposalRef: proposal.args.proposal_ref,
          });
          return {
            tool: "respond_to_confirmation",
            outcome: "ok",
            data: {},
            correlation_ref: `corr_${callId}`,
          };
        }
        return {
          tool: proposal.name,
          outcome: "ok",
          data: {},
          correlation_ref: `corr_${callId}`,
        };
      },
      playConfirmationReadback: async (_result, _signal, meta) => {
        meta?.onReadbackFrameTransmitted?.(readbackToneFrame(0));
        meta?.onReadbackFrameTransmitted?.(readbackToneFrame(160));
        meta?.onArmed?.(1);
        return true;
      },
    });
    try {
      const primary = sockets[0]!;
      primary.open();
      primary.message({ setupComplete: { sessionId: "primary-reconfirm" } });
      await tick();

      await unlockImmediateBookingRoute(primary, route, "prepInitialAsk");
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "prepInitial",
              name: "prepare_booking",
              args: {
                pickup_location_ref: "loc-1",
                dropoff_location_ref: "loc-2",
                timing: { mode: "on_demand" },
                passenger_count: 1,
              },
            },
          ],
        },
      });
      await tick();
      await tick();

      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "presInitial",
              name: "present_confirmation",
              args: { proposal_ref: PROPOSAL_REF },
            },
          ],
        },
      });
      await tick();
      await tick();
      expect(presentedRefs).toEqual([PROPOSAL_REF]);

      // Caller speaks a modification; isolated socket returns `correct`.
      route.handleInboundAudio(makeSpeechMuLawFrame());
      sendSilenceFrames(route, 15);
      await tick();
      expect(sockets).toHaveLength(2);
      const isoCorrect = sockets[1]!;
      isoCorrect.open();
      isoCorrect.message({ setupComplete: { sessionId: "iso-correct" } });
      await tick();
      isoCorrect.message({
        toolCall: {
          functionCalls: [
            {
              id: "isoCorrectCall",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "correct" },
            },
          ],
        },
      });
      await tick();
      await tick();
      expect(confirmCalls).toHaveLength(1);
      expect(confirmCalls[0]).toMatchObject({
        proposalRef: PROPOSAL_REF,
        decision: "correct",
      });

      // Main session prepares the updated trip (new turn after caller spoke) and presents the new proposal_ref.
      primary.message({ serverContent: { turnComplete: true } });
      await unlockImmediateBookingRoute(primary, route, "prepUpdatedAsk");
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "prepUpdated",
              name: "prepare_booking",
              args: {
                pickup_location_ref: "loc-3",
                dropoff_location_ref: "loc-4",
                timing: { mode: "on_demand" },
                passenger_count: 2,
              },
            },
          ],
        },
      });
      await tick();
      await tick();
      primary.message({ serverContent: { turnComplete: true } });

      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "presUpdated",
              name: "present_confirmation",
              args: { proposal_ref: "prop_updated_trip" },
            },
          ],
        },
      });
      await tick();
      await tick();
      expect(presentedRefs).toEqual([PROPOSAL_REF, "prop_updated_trip"]);

      // Caller confirms the updated proposal; commits exactly once for prop_updated_trip.
      route.handleInboundAudio(makeSpeechMuLawFrame());
      sendSilenceFrames(route, 15);
      await tick();
      expect(sockets).toHaveLength(3);
      const isoConfirm = sockets[2]!;
      isoConfirm.open();
      isoConfirm.message({ setupComplete: { sessionId: "iso-confirm-new" } });
      await tick();
      isoConfirm.message({
        toolCall: {
          functionCalls: [
            {
              id: "isoConfirmNew",
              name: "respond_to_confirmation",
              args: { proposal_ref: "prop_updated_trip", decision: "confirm" },
            },
          ],
        },
      });
      await tick();
      await tick();

      const confirms = confirmCalls.filter((c) => c.decision === "confirm");
      expect(confirms).toHaveLength(1);
      expect(confirms[0]?.proposalRef).toBe("prop_updated_trip");
    } finally {
      route.close();
    }
  });

  it("allows presenting a new proposal_ref after the passenger barges in mid-readback to change details", async () => {
    const sockets: Wire[] = [];
    const presentedRefs: string[] = [];
    let releaseFirstPlayback!: () => void;
    const firstPlaybackGate = new Promise<boolean>((resolve) => {
      releaseFirstPlayback = () => resolve(true);
    });
    let firstAborted = false;
    let secondCompleted = false;
    const route = new NativeVoiceCallRoute({
      sessionId: "sess_reconfirm_bargein",
      scopeId: "gemini-preempt-scope",
      principalId: "native_voice_provider",
      pbx: {
        sendAudio: (_s, _c, onTransmitted) => {
          onTransmitted?.();
        },
        flush: () => undefined,
      },
      outputSampleRateHz: 8_000,
      createDuplexSession: () =>
        new GeminiLiveDuplexSession(
          () => {
            const s = new Wire();
            sockets.push(s);
            return s;
          },
          {
            url: "wss://fixture.invalid",
            headers: {},
            model: "models/test",
            voice: "Aoede",
          },
        ),
      executeToolCall: async (proposal, callId) => {
        if (proposal.name === "prepare_booking") {
          return {
            tool: "prepare_booking",
            outcome: "ok",
            data: { proposal_ref: "prop_bargein_trip" },
            correlation_ref: `corr_${callId}`,
          };
        }
        if (proposal.name === "present_confirmation") {
          presentedRefs.push(proposal.args.proposal_ref);
          return {
            tool: "present_confirmation",
            outcome: "ok",
            data: {
              proposal_ref: proposal.args.proposal_ref,
              confirmation_id: `conf_${proposal.args.proposal_ref}`,
              authoritative_readback: "確認更新後的行程嗎？",
              expires_at: new Date(Date.now() + 180_000).toISOString(),
            },
            correlation_ref: `corr_${callId}`,
          };
        }
        return {
          tool: proposal.name,
          outcome: "ok",
          data: {},
          correlation_ref: `corr_${callId}`,
        };
      },
      playConfirmationReadback: async (result, signal, meta) => {
        if (result.data.proposal_ref === PROPOSAL_REF) {
          signal.addEventListener("abort", () => {
            firstAborted = true;
          });
          meta?.onArmed?.(1);
          return firstPlaybackGate;
        }
        meta?.onReadbackFrameTransmitted?.(readbackToneFrame(0));
        meta?.onArmed?.(2);
        secondCompleted = true;
        return true;
      },
    });
    try {
      const primary = sockets[0]!;
      primary.open();
      primary.message({ setupComplete: { sessionId: "primary-bargein" } });
      await tick();

      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "presFirst",
              name: "present_confirmation",
              args: { proposal_ref: PROPOSAL_REF },
            },
          ],
        },
      });
      await tick();
      await tick();
      expect(presentedRefs).toEqual([PROPOSAL_REF]);

      // Passenger barges in mid-readback -> aborts active readback and clears pending/armed gate.
      route.handleInboundAudio(makeSpeechMuLawFrame());
      await tick();
      expect(firstAborted).toBe(true);

      // Model prepares updated booking (new turn after barge-in) and presents new confirmation proposal.
      primary.message({ serverContent: { turnComplete: true } });
      sendSilenceFrames(route, 40);
      await unlockImmediateBookingRoute(primary, route, "prepBargeInAsk");
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "prepBargeIn",
              name: "prepare_booking",
              args: {
                pickup_location_ref: "loc-5",
                dropoff_location_ref: "loc-6",
                timing: { mode: "on_demand" },
                passenger_count: 3,
              },
            },
          ],
        },
      });
      await tick();
      await tick();
      primary.message({ serverContent: { turnComplete: true } });

      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "presBargeIn",
              name: "present_confirmation",
              args: { proposal_ref: "prop_bargein_trip" },
            },
          ],
        },
      });
      await tick();
      await tick();
      expect(presentedRefs).toEqual([PROPOSAL_REF, "prop_bargein_trip"]);
      expect(secondCompleted).toBe(true);
    } finally {
      releaseFirstPlayback();
      route.close();
    }
  });

  it("worker retry after readback failure commits respond_to_confirmation(confirm) at most once", async () => {
    let presentExecuteCount = 0;
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute({
      playConfirmationReadback: async (_result, _signal, meta) => {
        presentExecuteCount += 1;
        if (presentExecuteCount === 1) {
          return false;
        }
        meta?.onReadbackFrameTransmitted?.(readbackToneFrame(0));
        meta?.onReadbackFrameTransmitted?.(readbackToneFrame(160));
        meta?.onArmed?.(1);
        return true;
      },
    });
    try {
      const primary = sockets[0]!;
      primary.open();
      primary.message({ setupComplete: { sessionId: "primary-retry-once" } });
      await tick();

      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "presFailThenRetry",
              name: "present_confirmation",
              args: { proposal_ref: PROPOSAL_REF },
            },
          ],
        },
      });
      await tick();
      await tick();
      await tick();
      await tick();
      expect(presentExecuteCount).toBe(2);

      // Caller confirms after the worker retry armed the readback.
      route.handleInboundAudio(makeSpeechMuLawFrame());
      sendSilenceFrames(route, 15);
      await tick();
      expect(sockets).toHaveLength(2);
      const isolated = sockets[1]!;
      isolated.open();
      isolated.message({ setupComplete: { sessionId: "iso-retry-once" } });
      await tick();

      // Main session fires duplicate present_confirmation and preemptive confirm before isolated settles.
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "dupPresentAfterRetry",
              name: "present_confirmation",
              args: { proposal_ref: PROPOSAL_REF },
            },
            {
              id: "preemptConfirmAfterRetry",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
            },
          ],
        },
      });
      await tick();
      await tick();
      expect(presentExecuteCount).toBe(2);
      expect(confirmCalls).toHaveLength(0);

      // Isolated confirmation judgment commits once.
      isolated.message({
        toolCall: {
          functionCalls: [
            {
              id: "isoConfirmAfterRetry",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
            },
          ],
        },
      });
      await tick();
      await tick();

      expect(confirmCalls).toHaveLength(1);
      expect(confirmCalls[0]).toMatchObject({
        proposalRef: PROPOSAL_REF,
        decision: "confirm",
      });
    } finally {
      route.close();
    }
  });

  it("caps stalled readback silence after MAX_SILENT_PROMPTS without truncating a normal readback", async () => {
    vi.useFakeTimers();
    try {
      const setupSilentRoute = (
        playConfirmationReadback: NonNullable<
          NativeVoiceCallRouteOptions["playConfirmationReadback"]
        >,
      ) => {
        const sockets: Wire[] = [];
        const events: string[] = [];
        const handoffs: string[] = [];
        const route = new NativeVoiceCallRoute({
          sessionId: `sess_silence_cap_${Math.random().toString(36).slice(2, 8)}`,
          scopeId: "gemini-preempt-scope",
          principalId: "native_voice_provider",
          pbx: { sendAudio: () => undefined, flush: () => undefined },
          outputSampleRateHz: 8_000,
          createDuplexSession: () => {
            const session = new GeminiLiveDuplexSession(
              () => {
                const s = new Wire();
                sockets.push(s);
                return s;
              },
              {
                url: "wss://fixture.invalid",
                headers: {},
                model: "models/test",
                voice: "Aoede",
              },
            );
            const origAppend = session.appendApplicationEvent?.bind(session);
            session.appendApplicationEvent = (event) => {
              events.push(event.event_type);
              origAppend?.(event);
            };
            return session;
          },
          executeToolCall: async (proposal, callId) => {
            if (proposal.name === "request_handoff") {
              handoffs.push(proposal.args.reason_summary);
              return {
                tool: "request_handoff",
                outcome: "ok",
                data: {
                  handoff_ref: "queue_silence",
                  status: "queued",
                  conversation_mode: "handoff_wait",
                },
                correlation_ref: `corr_${callId}`,
              };
            }
            if (proposal.name === "present_confirmation") {
              return {
                tool: "present_confirmation",
                outcome: "ok",
                data: {
                  proposal_ref: PROPOSAL_REF,
                  confirmation_id: "conf_silence_cap",
                  authoritative_readback: SUMMARY,
                  expires_at: new Date(Date.now() + 180_000).toISOString(),
                },
                correlation_ref: `corr_${callId}`,
              };
            }
            return {
              tool: proposal.name,
              outcome: "ok",
              data: {},
              correlation_ref: `corr_${callId}`,
            };
          },
          playConfirmationReadback,
        });
        return { route, sockets, events, handoffs };
      };

      // Sub-case 1: normal readback transmitting frames over 10s must NOT be truncated
      // even after MAX_SILENT_PROMPTS (2) have been reached.
      let normalAborted = false;
      let normalFinished = false;
      const normal = setupSilentRoute(async (_result, signal, meta) => {
        signal.addEventListener("abort", () => {
          normalAborted = true;
        });
        meta?.onArmed?.(1);
        for (let step = 0; step < 50; step += 1) {
          if (signal.aborted) return false;
          meta?.onReadbackFrameTransmitted?.(readbackToneFrame(step * 160));
          await new Promise<void>((resolve) => setTimeout(resolve, 200));
        }
        normalFinished = !signal.aborted;
        return normalFinished;
      });
      try {
        const primary = normal.sockets[0]!;
        primary.open();
        primary.message({ setupComplete: { sessionId: "normal-cap" } });
        await vi.advanceTimersByTimeAsync(0);
        // Trigger 2 silent prompts (8s + 5s = 13s).
        await vi.advanceTimersByTimeAsync(8_000);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(normal.events.filter((e) => e === "call_silent")).toHaveLength(
          2,
        );
        // Advance 3s into the 5s MODEL_REPLY_WAIT_MS window (2s left before deadline).
        await vi.advanceTimersByTimeAsync(3_000);

        primary.message({
          toolCall: {
            functionCalls: [
              {
                id: "presNormalAfterSilent",
                name: "present_confirmation",
                args: { proposal_ref: PROPOSAL_REF },
              },
            ],
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        // Run the entire 10s readback.
        for (let step = 0; step < 55; step += 1) {
          await vi.advanceTimersByTimeAsync(200);
        }
        expect(normalAborted).toBe(false);
        expect(normalFinished).toBe(true);
        expect(normal.events).toContain("confirmation_readback_completed");
        expect(normal.handoffs).toHaveLength(0);
      } finally {
        normal.route.close();
      }

      // Sub-case 2: stalled readback (no audio frames) after MAX_SILENT_PROMPTS
      // must be capped at the existing handoff deadline (2s left, NOT extended to 5s)
      // and hand off directly with cause "silence" without confirmation_readback_retrying.
      let stalledAbortedAt: number | undefined;
      const stalled = setupSilentRoute(async (_result, signal) => {
        signal.addEventListener("abort", () => {
          stalledAbortedAt = Date.now();
        });
        return await new Promise<boolean>(() => undefined);
      });
      try {
        const primary = stalled.sockets[0]!;
        primary.open();
        primary.message({ setupComplete: { sessionId: "stalled-cap" } });
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(8_000);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(stalled.events.filter((e) => e === "call_silent")).toHaveLength(
          2,
        );
        await vi.advanceTimersByTimeAsync(3_000);
        const startedAt = Date.now();

        primary.message({
          toolCall: {
            functionCalls: [
              {
                id: "presStalledAfterSilent",
                name: "present_confirmation",
                args: { proposal_ref: PROPOSAL_REF },
              },
            ],
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        // Still alive before the remaining 2s deadline.
        await vi.advanceTimersByTimeAsync(1_500);
        expect(stalledAbortedAt).toBeUndefined();
        // Aborts at 2s (existing handoff due time), not extended to MIN_READBACK_START_MS (5s).
        await vi.advanceTimersByTimeAsync(600);
        expect(stalledAbortedAt).toBeDefined();
        expect(stalledAbortedAt! - startedAt).toBeLessThanOrEqual(2_100);
        await vi.advanceTimersByTimeAsync(0);
        expect(stalled.events).not.toContain("confirmation_readback_retrying");
        expect(stalled.handoffs).toHaveLength(1);
      } finally {
        stalled.route.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("F1 / F3(a): prevents collecting-phase preemption (hosted run 49964927767 connections=1 race) and lets callerSegment open the isolated connection", async () => {
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary);

      // Caller starts speaking, but less than 300ms of silence has elapsed
      // (5 silent frames = 100ms): callerSegment is still collecting and no
      // isolated connection has opened yet (connections=1).
      route.handleInboundAudio(makeSpeechMuLawFrame());
      sendSilenceFrames(route, 5);
      await tick();
      expect(sockets).toHaveLength(1);

      // Main session emits respond_to_confirmation(confirm) during collection.
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "mainCollectingConfirm1",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
            },
          ],
        },
      });
      await tick();

      // Must NOT reach executeToolCall and must NOT abort callerSegment.
      expect(confirmCalls).toHaveLength(0);
      expect(sockets).toHaveLength(1);
      assertNonPiiShortCircuitReply(primary, "mainCollectingConfirm1");

      // Feed the remaining silence frames to reach >=300ms; the preserved
      // callerSegment must still open the isolated child connection.
      sendSilenceFrames(route, 10);
      await tick();
      expect(sockets).toHaveLength(2);

      const isolated = sockets[1]!;
      isolated.open();
      isolated.message({ setupComplete: { sessionId: "isolated-after-f1" } });
      await tick();
      isolated.message({
        toolCall: {
          functionCalls: [
            {
              id: "isoCollecting1",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
            },
          ],
        },
      });
      await tick();

      expect(confirmCalls).toHaveLength(1);
      expect(confirmCalls[0]?.callId.startsWith("confirmation_")).toBe(true);
      expect(confirmCalls[0]?.meta?.confirmationUtterance).toBeDefined();
      expect(confirmCalls[0]?.meta?.sourceUtteranceRefs).toHaveLength(1);
      expect(isolated.closed).toBe(true);
      const finalReply = primary.sent.at(-1)! as {
        clientContent: { turns: Array<{ parts: Array<{ text: string }> }> };
      };
      expect(finalReply.clientContent.turns[0]!.parts[0]!.text).toContain(
        '"status":"accepted"',
      );
    } finally {
      route.close();
    }
  });

  it("F2 / F3(b): does not abort a claimed in-flight isolated decision when the main session races confirm before executeToolCall settles", async () => {
    let resolveIsolated!: (result: VoiceToolExecutionResult) => void;
    const isolatedInFlight = new Promise<VoiceToolExecutionResult>(
      (resolve) => {
        resolveIsolated = resolve;
      },
    );
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute({
      onRespondToConfirmation: async (record, defaultResult) => {
        if (record.callId.startsWith("confirmation_")) {
          return isolatedInFlight.then(() => defaultResult);
        }
        return defaultResult;
      },
    });
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary);

      route.handleInboundAudio(makeSpeechMuLawFrame());
      sendSilenceFrames(route, 15);
      await tick();

      const isolated = sockets[1]!;
      isolated.open();
      isolated.message({ setupComplete: { sessionId: "isolated-inflight" } });
      await tick();

      // Isolated child responds first -> claimConfirmation marks claimed=true
      // synchronously and executeToolCall starts and stays in flight.
      isolated.message({
        toolCall: {
          functionCalls: [
            {
              id: "isoInFlight1",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
            },
          ],
        },
      });
      await waitFor(() => {
        expect(confirmCalls).toHaveLength(1);
      });
      const isolatedCall = confirmCalls[0]!;
      expect(isolatedCall.callId.startsWith("confirmation_")).toBe(true);
      expect(isolatedCall.meta?.confirmationUtterance).toBeDefined();
      expect(isolatedCall.meta?.confirmationSignal?.aborted).toBe(false);
      expect(isolatedCall.meta?.isConfirmationCurrent?.(1)).toBe(true);
      expect(isolated.closed).toBe(false);

      // While isolated executeToolCall is STILL pending, main session sends
      // respond_to_confirmation(confirm).
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "mainInFlightRace1",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
            },
          ],
        },
      });
      await tick();

      // Immediately (while isolated call is still pending):
      // 1. Primary gets its non-PII short-circuit toolResponse without waiting
      //    behind toolMutationTail.
      assertNonPiiShortCircuitReply(primary, "mainInFlightRace1");
      // 2. Main confirm never invoked executeToolCall.
      expect(confirmCalls).toHaveLength(1);
      // 3. The claimed in-flight isolated decision & child socket were NOT aborted.
      expect(isolated.closed).toBe(false);
      expect(isolatedCall.meta?.confirmationSignal?.aborted).toBe(false);
      expect(isolatedCall.meta?.isConfirmationCurrent?.(1)).toBe(true);

      // Now let the isolated executeToolCall settle.
      resolveIsolated({
        tool: "respond_to_confirmation",
        outcome: "ok",
        data: { status: "accepted" },
        correlation_ref: isolatedCall.callId,
      });
      await tick();

      expect(isolated.sent.at(-1)).toMatchObject({
        toolResponse: {
          functionResponses: [
            { id: "isoInFlight1", response: { outcome: "ok" } },
          ],
        },
      });
      expect(isolated.closed).toBe(true);
      const finalReply = primary.sent.at(-1)! as {
        clientContent: { turns: Array<{ parts: Array<{ text: string }> }> };
      };
      expect(finalReply.clientContent.turns[0]!.parts[0]!.text).toContain(
        '"status":"accepted"',
      );
    } finally {
      route.close();
    }
  });

  it("Supervisor F4: short-circuits a post-readback pre-speech main-session confirm before caller speaks without calling API or clearing armed readback", async () => {
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary);

      // Readback is armed, caller has NOT spoken yet (no callerSegment, no confirmationDecision).
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "preSpeechConfirm1",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
            },
          ],
        },
      });
      await tick();

      // Short-circuited: never sent to executeToolCall (no CONFIRMATION_SOURCE_AMBIGUOUS),
      // fixed non-PII reply instructs waiting for caller response and not replaying.
      expect(confirmCalls).toHaveLength(0);
      assertNonPiiShortCircuitReply(primary, "preSpeechConfirm1", [
        "wait",
        "not replay",
      ]);

      // Armed readback survived: caller subsequently speaks and confirms via isolated child.
      route.handleInboundAudio(makeSpeechMuLawFrame());
      sendSilenceFrames(route, 15);
      await tick();
      expect(sockets).toHaveLength(2);
      const isolated = sockets[1]!;
      isolated.open();
      isolated.message({ setupComplete: { sessionId: "isolated-after-f4" } });
      await tick();
      isolated.message({
        toolCall: {
          functionCalls: [
            {
              id: "isoAfterF4",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
            },
          ],
        },
      });
      await tick();

      expect(confirmCalls).toHaveLength(1);
      expect(confirmCalls[0]?.callId.startsWith("confirmation_")).toBe(true);
      expect(confirmCalls[0]?.meta?.confirmationUtterance).toBeDefined();
      expect(confirmCalls[0]?.meta?.sourceUtteranceRefs).toHaveLength(1);
      expect(isolated.closed).toBe(true);
    } finally {
      route.close();
    }
  });

  it.each(["reject", "correct", "unclear"] as const)(
    "F3(c): does not short-circuit a main-session %s while an isolated decision is pending",
    async (decision) => {
      const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
      try {
        const primary = sockets[0]!;
        await armConfirmation(primary);

        route.handleInboundAudio(makeSpeechMuLawFrame());
        sendSilenceFrames(route, 15);
        await tick();
        const isolated = sockets[1]!;
        isolated.open();
        isolated.message({ setupComplete: { sessionId: "isolated" } });
        await tick();

        const callId = `main_${decision}_1`;
        primary.message({
          toolCall: {
            functionCalls: [
              {
                id: callId,
                name: "respond_to_confirmation",
                args: { proposal_ref: PROPOSAL_REF, decision },
              },
            ],
          },
        });
        await tick();

        const call = confirmCalls.find((c) => c.callId.endsWith(`:${callId}`));
        expect(call).toBeDefined();
        expect(call?.decision).toBe(decision);
        expect(isolated.closed).toBe(true);
        expect(primary.sent.at(-1)).toMatchObject({
          toolResponse: {
            functionResponses: [
              {
                id: callId,
                name: "respond_to_confirmation",
                response: { outcome: "ok", data: { status: decision } },
              },
            ],
          },
        });
      } finally {
        route.close();
      }
    },
  );

  it("Supervisor F4: allows main-session reject to succeed after isolated child closes/fails", async () => {
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary);

      route.handleInboundAudio(makeSpeechMuLawFrame());
      sendSilenceFrames(route, 15);
      await tick();
      const isolated = sockets[1]!;
      isolated.open();
      isolated.message({ setupComplete: { sessionId: "isolated-fail" } });
      await tick();

      // Isolated child closes without producing a decision.
      isolated.close();
      await tick();

      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "mainRejectAfterFailure1",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "reject" },
            },
          ],
        },
      });
      await tick();

      const call = confirmCalls.find((c) =>
        c.callId.endsWith(":mainRejectAfterFailure1"),
      );
      expect(call).toBeDefined();
      expect(call?.decision).toBe("reject");
      expect(primary.sent.at(-1)).toMatchObject({
        toolResponse: {
          functionResponses: [
            {
              id: "mainRejectAfterFailure1",
              response: { outcome: "ok", data: { status: "reject" } },
            },
          ],
        },
      });
    } finally {
      route.close();
    }
  });

  it("F3(d): rejects unarmed main-session confirm and mismatched proposal_ref on both main and isolated channels", async () => {
    // (d1) Unarmed main-session confirm before present_confirmation
    {
      const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
      try {
        const primary = sockets[0]!;
        primary.open();
        primary.message({ setupComplete: { sessionId: "main-unarmed" } });
        await tick();

        primary.message({
          toolCall: {
            functionCalls: [
              {
                id: "unarmedConfirm1",
                name: "respond_to_confirmation",
                args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
              },
            ],
          },
        });
        await tick();

        const call = confirmCalls.find((c) =>
          c.callId.endsWith(":unarmedConfirm1"),
        );
        expect(call).toBeDefined();
        expect(call?.meta?.confirmationUtterance).toBeUndefined();
        expect(call?.meta?.sourceUtteranceRefs).toEqual([]);
        expect(primary.sent.at(-1)).toMatchObject({
          toolResponse: {
            functionResponses: [
              {
                id: "unarmedConfirm1",
                response: { error_code: "CONFIRMATION_SOURCE_AMBIGUOUS" },
              },
            ],
          },
        });
      } finally {
        route.close();
      }
    }

    // (d2a) Main-session confirm with mismatched proposal_ref is NOT short-circuited
    {
      const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
      try {
        const primary = sockets[0]!;
        await armConfirmation(primary);

        primary.message({
          toolCall: {
            functionCalls: [
              {
                id: "mismatchMainConfirm1",
                name: "respond_to_confirmation",
                args: { proposal_ref: "prop_other", decision: "confirm" },
              },
            ],
          },
        });
        await tick();

        const call = confirmCalls.find((c) =>
          c.callId.endsWith(":mismatchMainConfirm1"),
        );
        expect(call).toBeDefined();
        expect(call?.meta?.confirmationUtterance).toBeUndefined();
        expect(call?.meta?.sourceUtteranceRefs).toEqual([]);
        expect(primary.sent.at(-1)).toMatchObject({
          toolResponse: {
            functionResponses: [
              {
                id: "mismatchMainConfirm1",
                response: { error_code: "CONFIRMATION_SOURCE_AMBIGUOUS" },
              },
            ],
          },
        });
      } finally {
        route.close();
      }
    }

    // (d2b) Isolated child confirm with mismatched proposal_ref carries no evidence and is rejected
    {
      const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
      try {
        const primary = sockets[0]!;
        await armConfirmation(primary);
        route.handleInboundAudio(makeSpeechMuLawFrame());
        sendSilenceFrames(route, 15);
        await tick();

        const isolated = sockets[1]!;
        isolated.open();
        isolated.message({
          setupComplete: { sessionId: "isolated-mismatch" },
        });
        await tick();

        isolated.message({
          toolCall: {
            functionCalls: [
              {
                id: "isoMismatch1",
                name: "respond_to_confirmation",
                args: { proposal_ref: "prop_other", decision: "confirm" },
              },
            ],
          },
        });
        await tick();

        const call = confirmCalls.find((c) =>
          c.callId.startsWith("confirmation_"),
        );
        expect(call).toBeDefined();
        expect(call?.meta?.confirmationUtterance).toBeUndefined();
        expect(call?.meta?.sourceUtteranceRefs).toEqual([]);
        // Mismatch retires the isolated decision and closes the child socket
        // without relaying an accepted [CONFIRMATION_RESULT].
        expect(isolated.closed).toBe(true);
        expect(
          primary.sent.some((frame) =>
            JSON.stringify(frame).includes("[CONFIRMATION_RESULT]"),
          ),
        ).toBe(false);
      } finally {
        route.close();
      }
    }
  });

  it("F3(d): rejects echo-only audio and pre-readback speech from arming isolated confirmation", async () => {
    // (d3) Echo-only audio after readback never opens an isolated child
    {
      const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
      try {
        const primary = sockets[0]!;
        await armConfirmation(primary);

        // Feed exact reflected readback frames -> local echo filter classifies as likelyEcho.
        route.handleInboundAudio(readbackToneFrame(0));
        route.handleInboundAudio(readbackToneFrame(160));
        sendSilenceFrames(route, 15);
        await tick();

        expect(sockets).toHaveLength(1);
        expect(confirmCalls).toHaveLength(0);
      } finally {
        route.close();
      }
    }

    // (d4) Pre-readback speech is cleared on readback and cannot supply confirmation evidence
    {
      const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
      try {
        const primary = sockets[0]!;
        primary.open();
        primary.message({ setupComplete: { sessionId: "main-prereadback" } });
        await tick();

        // Caller speaks BEFORE present_confirmation runs.
        route.handleInboundAudio(makeSpeechMuLawFrame());
        sendSilenceFrames(route, 15);
        await tick();
        expect(sockets).toHaveLength(1);

        // Now present_confirmation completes and arms readback.
        primary.message({
          toolCall: {
            functionCalls: [
              {
                id: "presentPreSpeech1",
                name: "present_confirmation",
                args: { proposal_ref: PROPOSAL_REF },
              },
            ],
          },
        });
        await waitFor(() => {
          expect(
            primary.sent.some((frame) =>
              JSON.stringify(frame).includes("confirmation_readback_completed"),
            ),
          ).toBe(true);
        });
        primary.message({ serverContent: { turnComplete: true } });
        await tick();

        // Still no post-readback speech -> no isolated child opened.
        expect(sockets).toHaveLength(1);
        // Any mismatched confirm still receives empty sourceUtteranceRefs (pre-readback refs were cleared).
        primary.message({
          toolCall: {
            functionCalls: [
              {
                id: "postReadbackOther1",
                name: "respond_to_confirmation",
                args: { proposal_ref: "prop_other", decision: "confirm" },
              },
            ],
          },
        });
        await tick();
        const call = confirmCalls.find((c) =>
          c.callId.endsWith(":postReadbackOther1"),
        );
        expect(call?.meta?.sourceUtteranceRefs).toEqual([]);
        expect(call?.meta?.confirmationUtterance).toBeUndefined();
      } finally {
        route.close();
      }
    }
  });

  it("F3(e): mid-readback caller barge-in invalidates confirmation and blocks isolated or direct confirm", async () => {
    let resolveReadback!: (completed: boolean) => void;
    let readbackStarted!: () => void;
    const readbackStartedPromise = new Promise<void>((resolve) => {
      readbackStarted = resolve;
    });
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute({
      playConfirmationReadback: (_result, signal, meta) => {
        meta?.onReadbackFrameTransmitted?.(readbackToneFrame(0));
        meta?.onArmed?.(1);
        readbackStarted();
        return new Promise<boolean>((resolve) => {
          resolveReadback = resolve;
          signal.addEventListener("abort", () => resolve(false), {
            once: true,
          });
        });
      },
    });
    try {
      const primary = sockets[0]!;
      primary.open();
      primary.message({ setupComplete: { sessionId: "main-bargein" } });
      await tick();

      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "presentBargeIn1",
              name: "present_confirmation",
              args: { proposal_ref: PROPOSAL_REF },
            },
          ],
        },
      });
      await readbackStartedPromise;

      // Caller barges in mid-readback with non-echo speech.
      route.handleInboundAudio(makeSpeechMuLawFrame());
      await waitFor(() => {
        expect(
          primary.sent.some((frame) =>
            JSON.stringify(frame).includes("confirmation_readback_interrupted"),
          ),
        ).toBe(true);
      });
      expect(
        primary.sent.some((frame) =>
          JSON.stringify(frame).includes("confirmation_readback_completed"),
        ),
      ).toBe(false);
      // Ensure the deferred resolver would not succeed after abort.
      resolveReadback(false);
      primary.message({ serverContent: { turnComplete: true } });
      await tick();

      // Post-barge-in speech + silence must NOT open an isolated child because
      // the interrupted readback never armed completedReadback.
      sendSilenceFrames(route, 15);
      route.handleInboundAudio(makeSpeechMuLawFrame());
      sendSilenceFrames(route, 15);
      await tick();
      expect(sockets).toHaveLength(1);

      expect(prompts(primary)).toEqual([]);
      // A main-session confirm must NOT be short-circuited and must be rejected
      // with empty evidence.
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "bargeInConfirm1",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
            },
          ],
        },
      });
      await tick();

      const call = confirmCalls.find((c) =>
        c.callId.endsWith(":bargeInConfirm1"),
      );
      expect(call).toBeDefined();
      expect(call?.meta?.confirmationUtterance).toBeUndefined();
      expect(call?.meta?.sourceUtteranceRefs).toEqual([]);
      expect(primary.sent.at(-1)).toMatchObject({
        toolResponse: {
          functionResponses: [
            {
              id: "bargeInConfirm1",
              response: { error_code: "CONFIRMATION_SOURCE_AMBIGUOUS" },
            },
          ],
        },
      });
    } finally {
      route.close();
    }
  });

  it("F3(f): rejects delayed/superseded isolated judgment on new caller onset and rejects replay of accepted isolated judgment", async () => {
    // (f1) Superseded by new caller speech onset
    {
      const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
      try {
        const primary = sockets[0]!;
        await armConfirmation(primary);

        // First caller utterance opens isolated child #1.
        route.handleInboundAudio(makeSpeechMuLawFrame());
        sendSilenceFrames(route, 15);
        await tick();
        const isolated1 = sockets[1]!;
        isolated1.open();
        isolated1.message({ setupComplete: { sessionId: "isolated-1" } });
        await tick();
        expect(isolated1.closed).toBe(false);

        // New caller speech onset supersedes isolated #1 before it answers.
        route.handleInboundAudio(makeSpeechMuLawFrame());
        await tick();
        expect(isolated1.closed).toBe(true);

        // Delayed toolCall arriving on retired isolated #1 is rejected/ignored.
        isolated1.message({
          toolCall: {
            functionCalls: [
              {
                id: "staleIso1",
                name: "respond_to_confirmation",
                args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
              },
            ],
          },
        });
        await tick();
        expect(confirmCalls).toHaveLength(0);

        // Second utterance completes and opens isolated #2, which succeeds.
        sendSilenceFrames(route, 15);
        await tick();
        expect(sockets).toHaveLength(3);
        const isolated2 = sockets[2]!;
        isolated2.open();
        isolated2.message({ setupComplete: { sessionId: "isolated-2" } });
        await tick();
        isolated2.message({
          toolCall: {
            functionCalls: [
              {
                id: "freshIso2",
                name: "respond_to_confirmation",
                args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
              },
            ],
          },
        });
        await tick();

        expect(confirmCalls).toHaveLength(1);
        expect(confirmCalls[0]?.meta?.confirmationUtterance).toBeDefined();
        expect(confirmCalls[0]?.meta?.sourceUtteranceRefs).toHaveLength(1);
        expect(isolated2.closed).toBe(true);
      } finally {
        route.close();
      }
    }

    // (f2) Replaying an already-accepted isolated judgment produces no extra execution
    {
      const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
      try {
        const primary = sockets[0]!;
        await armConfirmation(primary);
        route.handleInboundAudio(makeSpeechMuLawFrame());
        sendSilenceFrames(route, 15);
        await tick();

        const isolated = sockets[1]!;
        isolated.open();
        isolated.message({ setupComplete: { sessionId: "isolated-replay" } });
        await tick();
        const isoCall = {
          toolCall: {
            functionCalls: [
              {
                id: "isoOnce1",
                name: "respond_to_confirmation",
                args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
              },
            ],
          },
        };
        isolated.message(isoCall);
        await tick();
        expect(confirmCalls).toHaveLength(1);
        expect(isolated.closed).toBe(true);

        // Replay the same isolated toolCall after acceptance -> ignored.
        isolated.message(isoCall);
        await tick();
        expect(confirmCalls).toHaveLength(1);

        // Post-acceptance main-session confirm also never succeeds (readback cleared).
        primary.message({
          toolCall: {
            functionCalls: [
              {
                id: "postAcceptMain1",
                name: "respond_to_confirmation",
                args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
              },
            ],
          },
        });
        await tick();
        expect(confirmCalls).toHaveLength(2);
        const postAcceptCall = confirmCalls[1]!;
        expect(postAcceptCall.callId.endsWith(":postAcceptMain1")).toBe(true);
        expect(postAcceptCall.meta?.confirmationUtterance).toBeUndefined();
        expect(postAcceptCall.meta?.sourceUtteranceRefs).toEqual([]);
      } finally {
        route.close();
      }
    }
  });

  it("F3(g): preserves OpenAI Realtime route parity and preempts premature main-session confirm", async () => {
    // 1. Uncorrelated automatic main-session confirm on OpenAI for the armed
    //    proposal_ref is preempted (VOICE-OPENAI-CONFIRM-ISOLATION-20261228):
    //    live gpt-realtime emits premature main-session confirm calls without
    //    confirmationRequestId, so it must receive CONFIRMATION_NOT_ARMED,
    //    never reach executeToolCall, and never prematurely restore
    //    create_response: true while the isolated decision is pending.
    {
      const { route, sockets, confirmCalls } = setupOpenAiConfirmationRoute();
      try {
        const socket = sockets[0]!;
        await armOpenAiConfirmation(socket);

        route.handleInboundAudio(makeSpeechMuLawFrame());
        await tick();
        expect(socket.sent.at(-1)).toMatchObject({
          type: "session.update",
          session: {
            audio: { input: { turn_detection: { create_response: false } } },
          },
        });

        sendSilenceFrames(route, 15);
        await tick();
        expect(socket.sent.at(-1)).toMatchObject({
          type: "response.create",
          response: {
            metadata: { confirmation_request_id: expect.any(String) },
          },
        });

        // Uncorrelated automatic response (no confirmation_request_id metadata)
        socket.message({
          type: "response.created",
          response: { id: "r_auto", status: "in_progress", metadata: null },
        });
        socket.message({
          type: "response.function_call_arguments.done",
          response_id: "r_auto",
          item_id: "item_auto",
          call_id: "autoConfirm1",
          name: "respond_to_confirmation",
          arguments: JSON.stringify({
            proposal_ref: PROPOSAL_REF,
            decision: "confirm",
          }),
        });
        await tick();

        const autoCall = confirmCalls.find((c) => c.callId === "autoConfirm1");
        expect(autoCall).toBeUndefined();
        expect(
          socket.sent.some(
            (msg) =>
              msg.type === "conversation.item.create" &&
              (msg.item as { call_id?: string; output?: string })?.call_id ===
                "autoConfirm1" &&
              (
                msg.item as { call_id?: string; output?: string }
              )?.output?.includes("CONFIRMATION_NOT_ARMED") &&
              (
                msg.item as { call_id?: string; output?: string }
              )?.output?.includes("Wait for the caller's spoken response"),
          ),
        ).toBe(true);
        expect(
          socket.sent.some(
            (msg) =>
              msg.type === "session.update" &&
              (
                msg.session as {
                  audio?: {
                    input?: { turn_detection?: { create_response?: boolean } };
                  };
                }
              )?.audio?.input?.turn_detection?.create_response === true,
          ),
        ).toBe(false);
      } finally {
        route.close();
      }
    }

    // 2. Correlated isolated OpenAI confirmation succeeds with worker-verified evidence.
    {
      const { route, sockets, confirmCalls } = setupOpenAiConfirmationRoute();
      try {
        const socket = sockets[0]!;
        await armOpenAiConfirmation(socket);

        route.handleInboundAudio(makeSpeechMuLawFrame());
        sendSilenceFrames(route, 15);
        await tick();

        const reqCreate = [...socket.sent]
          .reverse()
          .find((m) => m.type === "response.create") as {
          response: { metadata: { confirmation_request_id: string } };
        };
        const confirmationRequestId =
          reqCreate.response.metadata.confirmation_request_id;
        expect(typeof confirmationRequestId).toBe("string");

        const argsJson = JSON.stringify({
          proposal_ref: PROPOSAL_REF,
          decision: "confirm",
        });
        socket.message({
          type: "response.created",
          response: {
            id: "r_iso_openai",
            status: "in_progress",
            metadata: { confirmation_request_id: confirmationRequestId },
          },
        });
        socket.message({
          type: "response.function_call_arguments.done",
          response_id: "r_iso_openai",
          item_id: "item_iso_openai",
          call_id: "isoOpenAiConfirm1",
          name: "respond_to_confirmation",
          arguments: argsJson,
        });
        socket.message({
          type: "response.done",
          response: {
            id: "r_iso_openai",
            status: "completed",
            metadata: { confirmation_request_id: confirmationRequestId },
            output: [
              {
                type: "function_call",
                id: "item_iso_openai",
                call_id: "isoOpenAiConfirm1",
                name: "respond_to_confirmation",
                arguments: argsJson,
              },
            ],
          },
        });
        await tick();

        const isoCall = confirmCalls.find(
          (c) => c.callId === "isoOpenAiConfirm1",
        );
        expect(isoCall).toBeDefined();
        expect(isoCall?.meta?.confirmationUtterance).toBeDefined();
        expect(isoCall?.meta?.sourceUtteranceRefs).toHaveLength(1);
        expect(
          socket.sent.some(
            (msg) =>
              msg.type === "conversation.item.create" &&
              (msg.item as { call_id?: string; output?: string })?.call_id ===
                "isoOpenAiConfirm1" &&
              (
                msg.item as { call_id?: string; output?: string }
              )?.output?.includes('"status":"accepted"'),
          ),
        ).toBe(true);
        expect(
          socket.sent.some(
            (msg) =>
              msg.type === "session.update" &&
              (
                msg.session as {
                  audio?: {
                    input?: { turn_detection?: { create_response?: boolean } };
                  };
                }
              )?.audio?.input?.turn_detection?.create_response === true,
          ),
        ).toBe(true);
      } finally {
        route.close();
      }
    }
  });
});

describe("VOICE-GEMINI-PRESENT-CONFIRM-GATE-20261226 Codex2 R1 counterexample regressions", () => {
  let call: Call | undefined;
  beforeEach(() => {
    call = undefined;
    useCallClock();
  });
  afterEach(() => {
    call?.close();
    call = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const makeVersionedPrepareApi = () => {
    const backend = fakeApi();
    let prepSeq = 0;
    let snapSeq = 0;
    let latestSnapshot: Record<string, unknown> | undefined;
    const origGetRestoration = backend.api.getDialogueSnapshotRestoration;
    backend.api.getDialogueSnapshotRestoration = async (...args) => {
      const res = await origGetRestoration(...args);
      if (!latestSnapshot && res.snapshot) {
        latestSnapshot = res.snapshot as unknown as Record<string, unknown>;
      }
      return {
        session: res.session,
        snapshot: (latestSnapshot ?? res.snapshot) as typeof res.snapshot,
      };
    };
    backend.api.persistDialogueSnapshot = async (_sid, _token, input) => {
      latestSnapshot = {
        voiceSessionId: "silent-session",
        snapshotId: `snap_${++snapSeq}`,
        sessionVersion: input.expectedSessionVersion,
        inputEpoch: input.inputEpoch,
        mediaEpoch: input.mediaEpoch,
        turnId: input.turnId,
        createdAt: new Date().toISOString(),
        retentionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        content: input.content,
      };
      return {
        snapshot:
          latestSnapshot as unknown as PersistDialogueSnapshotResult["snapshot"],
        deduped: false,
      };
    };
    const origExecute = backend.api.executeToolCall;
    backend.api.executeToolCall = async (sid, token, request) => {
      if (request.toolCall.name === "prepare_booking") {
        backend.calls.push({
          at: Date.now(),
          toolCall: request.toolCall,
          context: request.trustedContext,
        });
        const proposalRef = `prop_prep_${++prepSeq}`;
        return {
          tool: "prepare_booking",
          outcome: "ok",
          correlation_ref: request.trustedContext.executionRef,
          data: {
            task_ref: "task_1",
            operation_ref: "op_book_1",
            proposal_ref: proposalRef,
            effect: "create_booking",
          },
        };
      }
      return origExecute(sid, token, request);
    };
    return backend;
  };

  describe("1. trailing full stops are not explicit consent", () => {
    it.each([
      "我確認。。。",
      "我確認 . . .",
      "我確認送出。。。",
      "我確認送出 . . .",
      "我不同意",
      "我不確定",
      "我確認嗎？",
      "我確認…",
    ])("lowers %s to unclear with zero effects", async (transcript) => {
      const backend = fakeApi();
      let summaryCount = 0;
      call = await startCall(backend.api, {
        synthesize: async (text) => {
          if (text === "系統摘要" && ++summaryCount === 1) {
            throw new Error("tts failed");
          }
          return speechWav(2_000);
        },
      });
      call.model = "mute";
      call.present();
      await call.caller(2_600);
      const w = (await call.answer())!;
      expect(w).toBeDefined();
      call.present();
      call.tool("respond_to_confirmation", {
        proposal_ref: GUARD_PROPOSAL,
        decision: "confirm",
      });
      await call.caller(100);
      call.judge(w, "confirm", transcript);
      await call.caller(1_000);

      expect(backend.state.effects).toBe(0);
      const responses = backend.calls.filter(
        (c) => c.toolCall.name === "respond_to_confirmation",
      );
      expect(responses.length).toBeGreaterThanOrEqual(1);
      expect(
        responses.every(
          (c) =>
            c.toolCall.name === "respond_to_confirmation" &&
            c.toolCall.args.decision === "unclear",
        ),
      ).toBe(true);
    });

    it.each(["我確認送出。", "我確認。"])(
      "commits %s once using conf_2 evidence",
      async (transcript) => {
        const backend = fakeApi();
        let summaryCount = 0;
        call = await startCall(backend.api, {
          synthesize: async (text) => {
            if (text === "系統摘要" && ++summaryCount === 1) {
              throw new Error("tts failed");
            }
            return speechWav(2_000);
          },
        });
        call.model = "mute";
        call.present();
        await call.caller(2_600);
        const w = (await call.answer())!;
        expect(w).toBeDefined();
        call.present();
        call.tool("respond_to_confirmation", {
          proposal_ref: GUARD_PROPOSAL,
          decision: "confirm",
        });
        await call.caller(100);
        call.judge(w, "confirm", transcript);
        await call.caller(1_000);

        expect(backend.state.effects).toBe(1);
        const confirms = backend.calls.filter(
          (c) =>
            c.toolCall.name === "respond_to_confirmation" &&
            c.toolCall.args.decision === "confirm",
        );
        expect(confirms).toHaveLength(1);
        expect(confirms[0]?.context.confirmationUtterance?.confirmationId).toBe(
          "conf_2",
        );
      },
    );
  });

  describe("2. delayed first present_confirmation + barge-in does not play twice", () => {
    it("plays the same effective proposal only once when re-sent after barge-in during delayed present", async () => {
      const backend = fakeApi(async (toolCall, count) => {
        if (toolCall.name === "present_confirmation" && count === 1) {
          await new Promise((r) => setTimeout(r, 1_000));
        }
        return undefined;
      });
      call = await startCall(backend.api, {
        synthesize: async () => speechWav(2_000),
      });
      call.model = "mute";
      await call.caller(200);
      call.present();
      await call.caller(100);
      await call.caller(200, 2_000);
      await call.caller(400);
      call.present();
      await call.caller(5_400);

      expect(call.readbacks().filter((r) => r === "completed")).toHaveLength(1);
      expect(call.readbacks()).toEqual(["interrupted", "completed"]);
      expect(call.syntheses.filter((s) => s.text === "系統摘要")).toHaveLength(
        1,
      );

      const w = (await call.answer())!;
      expect(w).toBeDefined();
      call.judge(w, "confirm", "我確認送出。");
      await call.caller(1_000);
      expect(backend.state.effects).toBe(1);
    });

    it("cancels delayed prop_1 after barge-in when a new prop_2 is prepared and presented", async () => {
      const backend = fakeApi(async (toolCall, count) => {
        if (toolCall.name === "present_confirmation" && count === 1) {
          await new Promise((r) => setTimeout(r, 1_000));
        }
        return undefined;
      });
      call = await startCall(backend.api, {
        synthesize: async () => speechWav(2_000),
      });
      call.model = "mute";
      await call.caller(200);
      call.tool("present_confirmation", { proposal_ref: "prop_1" });
      await call.caller(100);
      await call.caller(200, 2_000);
      await call.caller(400);
      call.tool("present_confirmation", { proposal_ref: "prop_2" });
      await call.caller(5_400);

      expect(call.readbacks()).toEqual(["interrupted", "completed"]);
      expect(call.syntheses.filter((s) => s.text === "系統摘要")).toHaveLength(
        1,
      );
      const presents = backend.calls.filter(
        (c) => c.toolCall.name === "present_confirmation",
      );
      expect(
        presents.map(
          (c) =>
            c.toolCall.name === "present_confirmation" &&
            c.toolCall.args.proposal_ref,
        ),
      ).toEqual(["prop_1", "prop_2"]);
    });
  });

  describe("3. main-session correct / reject invalidates dedupe gate", () => {
    it.each([false, true])(
      "re-prepares and plays A -> B -> A after main-session correct (recovery=%s)",
      async (recovery) => {
        const backend = makeVersionedPrepareApi();
        call = await startCall(backend.api, {
          recovery,
          synthesize: async () => speechWav(2_000),
        });
        call.model = "mute";

        await unlockImmediateBookingCall(call);
        call.tool("prepare_booking", {
          task_ref: "task_1",
          pickup_location_ref: "loc-1",
          dropoff_location_ref: "loc-2",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        });
        await call.caller(200);
        call.tool("present_confirmation", { proposal_ref: "prop_prep_1" });
        await call.caller(2_500);
        expect(call.readbacks()).toEqual(["completed"]);

        await call.caller(300, 2_000);
        await call.caller(400);
        call.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_1",
          decision: "correct",
        });
        await call.caller(200);

        await unlockImmediateBookingCall(call);
        call.tool("prepare_booking", {
          task_ref: "task_1",
          pickup_location_ref: "loc-1",
          dropoff_location_ref: "loc-2",
          timing: { mode: "on_demand" },
          passenger_count: 2,
        });
        await call.caller(200);

        await unlockImmediateBookingCall(call);
        call.tool("prepare_booking", {
          task_ref: "task_1",
          pickup_location_ref: "loc-1",
          dropoff_location_ref: "loc-2",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        });
        await call.caller(200);

        const prepares = backend.calls.filter(
          (c) => c.toolCall.name === "prepare_booking",
        );
        expect(prepares).toHaveLength(3);

        call.tool("present_confirmation", { proposal_ref: "prop_prep_3" });
        await call.caller(2_500);
        const presents = backend.calls.filter(
          (c) => c.toolCall.name === "present_confirmation",
        );
        expect(
          presents.map(
            (c) =>
              c.toolCall.name === "present_confirmation" &&
              c.toolCall.args.proposal_ref,
          ),
        ).toEqual(["prop_prep_1", "prop_prep_3"]);
        expect(call.readbacks().filter((r) => r === "completed")).toHaveLength(
          2,
        );
      },
    );

    it.each([false, true])(
      "re-prepares and plays the same trip after main-session reject (recovery=%s)",
      async (recovery) => {
        const backend = makeVersionedPrepareApi();
        call = await startCall(backend.api, {
          recovery,
          synthesize: async () => speechWav(2_000),
        });
        call.model = "mute";

        await unlockImmediateBookingCall(call);
        call.tool("prepare_booking", {
          task_ref: "task_1",
          pickup_location_ref: "loc-1",
          dropoff_location_ref: "loc-2",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        });
        await call.caller(200);
        call.tool("present_confirmation", { proposal_ref: "prop_prep_1" });
        await call.caller(2_500);
        expect(call.readbacks()).toEqual(["completed"]);

        await call.caller(300, 2_000);
        await call.caller(400);
        call.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_1",
          decision: "reject",
        });
        await call.caller(200);

        await unlockImmediateBookingCall(call);
        call.tool("prepare_booking", {
          task_ref: "task_1",
          pickup_location_ref: "loc-1",
          dropoff_location_ref: "loc-2",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        });
        await call.caller(200);

        const prepares = backend.calls.filter(
          (c) => c.toolCall.name === "prepare_booking",
        );
        expect(prepares).toHaveLength(2);

        call.tool("present_confirmation", { proposal_ref: "prop_prep_2" });
        await call.caller(2_500);
        const presents = backend.calls.filter(
          (c) => c.toolCall.name === "present_confirmation",
        );
        expect(
          presents.map(
            (c) =>
              c.toolCall.name === "present_confirmation" &&
              c.toolCall.args.proposal_ref,
          ),
        ).toEqual(["prop_prep_1", "prop_prep_2"]);
        expect(call.readbacks().filter((r) => r === "completed")).toHaveLength(
          2,
        );
      },
    );
  });

  describe("4. hanging summary synthesis respects 23500ms silence bound", () => {
    it.each([7_900, 9_000, 12_000, 16_000])(
      "announces handoff directly within 23500ms when summary hangs starting at %ims",
      async (startMs) => {
        const backend = fakeApi();
        call = await startCall(backend.api, {
          synthesize: async (text) =>
            text === "系統摘要"
              ? new Promise<never>(() => undefined)
              : speechWav(1_500),
        });
        call.model = "mute";
        const startedAt = Date.now() - call.now;
        await call.caller(startMs);
        call.present();
        await call.caller(19_000);

        expect(backend.state.mode).toBe("handoff_wait");
        const notice = call.syntheses.find((s) =>
          s.text.startsWith("已為您登記"),
        );
        expect(notice).toBeDefined();
        expect(call.prompts.length).toBeLessThanOrEqual(2);
        const until = notice!.at - startedAt;
        expect(call.silences(0, until)[0] ?? 0).toBeLessThanOrEqual(23_500);
      },
    );

    it("still completes a normal long readback after silence prompts", async () => {
      const backend = fakeApi();
      call = await startCall(backend.api, {
        synthesize: async () => speechWav(10_000),
      });
      call.model = "mute";
      await call.caller(12_000);
      call.present();
      await call.caller(15_000);

      expect(call.readbacks()).toEqual(["completed"]);
    });
  });
});

describe("VOICE-GEMINI-PRESENT-CONFIRM-GATE-20261226 Codex R2 counterexample regressions", () => {
  let call: Call | undefined;
  beforeEach(() => {
    call = undefined;
    useCallClock();
  });
  afterEach(() => {
    call?.close();
    call = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const makeVersionedPrepareApi = (opts?: {
    onPrepare?: (count: number) => Promise<void> | void;
  }) => {
    const backend = fakeApi();
    let prepSeq = 0;
    let snapSeq = 0;
    let latestSnapshot: Record<string, unknown> | undefined;
    const origGetRestoration = backend.api.getDialogueSnapshotRestoration;
    backend.api.getDialogueSnapshotRestoration = async (...args) => {
      const res = await origGetRestoration(...args);
      if (!latestSnapshot && res.snapshot) {
        latestSnapshot = res.snapshot as unknown as Record<string, unknown>;
      }
      return {
        session: res.session,
        snapshot: (latestSnapshot ?? res.snapshot) as typeof res.snapshot,
      };
    };
    backend.api.persistDialogueSnapshot = async (_sid, _token, input) => {
      latestSnapshot = {
        voiceSessionId: "silent-session",
        snapshotId: `snap_${++snapSeq}`,
        sessionVersion: input.expectedSessionVersion,
        inputEpoch: input.inputEpoch,
        mediaEpoch: input.mediaEpoch,
        turnId: input.turnId,
        createdAt: new Date().toISOString(),
        retentionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        content: input.content,
      };
      return {
        snapshot:
          latestSnapshot as unknown as PersistDialogueSnapshotResult["snapshot"],
        deduped: false,
      };
    };
    const origExecute = backend.api.executeToolCall;
    backend.api.executeToolCall = async (sid, token, request) => {
      if (request.toolCall.name === "prepare_booking") {
        const count = ++prepSeq;
        await opts?.onPrepare?.(count);
        backend.calls.push({
          at: Date.now(),
          toolCall: request.toolCall,
          context: request.trustedContext,
        });
        return {
          tool: "prepare_booking",
          outcome: "ok",
          correlation_ref: request.trustedContext.executionRef,
          data: {
            task_ref: "task_1",
            operation_ref: "op_book_1",
            proposal_ref: `prop_prep_${count}`,
            effect: "create_booking",
          },
        };
      }
      return origExecute(sid, token, request);
    };
    return backend;
  };

  const SCHEDULED_TIMING = {
    mode: "scheduled" as const,
    pickup_at: "2026-12-31T06:30:00+08:00",
    time_zone: "Asia/Taipei",
  };

  async function startR2BookingCall(
    recovery: boolean,
    opts?: {
      onPrepare?: (count: number) => Promise<void> | void;
      preUnlockNext?: boolean;
      timing?:
        | { mode: "on_demand" }
        | { mode: "scheduled"; pickup_at: string; time_zone: string };
    },
  ) {
    const timing = opts?.timing ?? { mode: "on_demand" as const };
    const backend = makeVersionedPrepareApi(opts);
    call = await startCall(backend.api, {
      recovery,
      proposalRef: "prop_prep_1",
      synthesize: async () => speechWav(2_000),
    });
    call.model = "mute";
    const activeCall = call;
    const prepare = async (
      passengerCount: number,
      unlock = timing.mode === "on_demand",
    ) => {
      if (unlock) await unlockImmediateBookingCall(activeCall);
      activeCall.tool("prepare_booking", {
        task_ref: "task_1",
        pickup_location_ref: "loc-1",
        dropoff_location_ref: "loc-2",
        timing,
        passenger_count: passengerCount,
      });
      await activeCall.caller(200);
    };
    const speak = async () => {
      await activeCall.caller(300, 2_000);
      await activeCall.caller(400);
    };
    const presents = () =>
      backend.calls
        .filter((c) => c.toolCall.name === "present_confirmation")
        .map(
          (c) =>
            c.toolCall.name === "present_confirmation" &&
            c.toolCall.args.proposal_ref,
        );
    await prepare(1);
    if (opts?.preUnlockNext) await unlockImmediateBookingCall(activeCall);
    activeCall.tool("present_confirmation", { proposal_ref: "prop_prep_1" });
    await activeCall.caller(2_500);
    expect(activeCall.readbacks()).toEqual(["completed"]);
    return { backend, activeCall, prepare, speak, presents };
  }

  describe("1. proposal replacement and invalidation", () => {
    it.each([false, true])(
      "plays B and accepts only B's evidence after isolated correct and P(2) (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, prepare, speak, presents } =
          await startR2BookingCall(recovery);
        const w = (await activeCall.answer())!;
        expect(w).toBeDefined();
        activeCall.judge(w, "correct", "我要改人數");
        await activeCall.caller(1_000);
        await speak();
        await prepare(2);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);

        expect(presents()).toEqual(["prop_prep_1", "prop_prep_2"]);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);
        expect(backend.state.effects).toBe(0);

        const wb = (await activeCall.answer())!;
        expect(wb).toBeDefined();
        wb.message(judged("confirm", "prop_prep_2"));
        wb.message(heard("好", true));
        wb.message(turnComplete);
        await activeCall.caller(1_000);

        expect(backend.state.effects).toBe(1);
        const lastRespond = backend.calls
          .filter((c) => c.toolCall.name === "respond_to_confirmation")
          .at(-1)!;
        expect(
          lastRespond.toolCall.name === "respond_to_confirmation" &&
            lastRespond.toolCall.args.proposal_ref,
        ).toBe("prop_prep_2");
        expect(lastRespond.context.confirmationUtterance).toMatchObject({
          confirmationId: "conf_2",
          startedAfterPlaybackSeq: 2,
        });
      },
    );

    it.each([false, true])(
      "aborts pending isolated judgment and plays B when P(2) supersedes A (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, prepare, speak, presents } =
          await startR2BookingCall(recovery, { preUnlockNext: true });
        await speak();
        const oldWire = activeCall.wires.at(-1)!;
        expect(oldWire).toBeDefined();
        await prepare(2, false);
        expect(oldWire.closed).toBe(true);

        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);

        expect(presents()).toEqual(["prop_prep_1", "prop_prep_2"]);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);

        activeCall.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_1",
          decision: "confirm",
        });
        await activeCall.caller(200);
        expect(backend.state.effects).toBe(0);

        const wb = (await activeCall.answer())!;
        expect(wb).toBeDefined();
        wb.message(judged("confirm", "prop_prep_2"));
        wb.message(heard("好", true));
        wb.message(turnComplete);
        await activeCall.caller(1_000);

        expect(backend.state.effects).toBe(1);
        const lastRespond = backend.calls
          .filter((c) => c.toolCall.name === "respond_to_confirmation")
          .at(-1)!;
        expect(
          lastRespond.toolCall.name === "respond_to_confirmation" &&
            lastRespond.toolCall.args.proposal_ref,
        ).toBe("prop_prep_2");
        expect(lastRespond.context.confirmationUtterance).toMatchObject({
          confirmationId: "conf_2",
          startedAfterPlaybackSeq: 2,
        });
      },
    );

    it.each([false, true])(
      "allocates a third ref on S -> P(2) -> S -> P(1) without reusing A (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, prepare, speak, presents } =
          await startR2BookingCall(recovery, { preUnlockNext: true });
        await speak();
        await prepare(2, false);
        await speak();
        await prepare(1);

        expect(
          backend.calls.filter((c) => c.toolCall.name === "prepare_booking"),
        ).toHaveLength(3);

        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_3",
        });
        await activeCall.caller(2_500);
        expect(presents()).toEqual(["prop_prep_1", "prop_prep_3"]);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);
      },
    );

    it.each([false, true])(
      "completes second prepare when P(1) immediately follows queued main-session reject(A) (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, prepare, speak, presents } =
          await startR2BookingCall(recovery, { timing: SCHEDULED_TIMING });
        await speak();
        activeCall.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_1",
          decision: "reject",
        });
        await prepare(1, false);

        expect(
          backend.calls.filter((c) => c.toolCall.name === "prepare_booking"),
        ).toHaveLength(2);

        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);
        expect(presents()).toEqual(["prop_prep_1", "prop_prep_2"]);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);
      },
    );

    it.each([false, true])(
      "blocks pre-unlocked on_demand immediately following queued main-session reject(A) until re-asked (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, prepare, speak, presents } =
          await startR2BookingCall(recovery, { preUnlockNext: true });
        await speak();
        activeCall.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_1",
          decision: "reject",
        });
        await prepare(1, false);

        expect(
          backend.calls.filter((c) => c.toolCall.name === "prepare_booking"),
        ).toHaveLength(1);
        const latestPrepare = activeCall.main.sent
          .flatMap((frame) => {
            const toolResponse = frame.toolResponse as
              | {
                  functionResponses?: Array<{
                    name?: string;
                    response?: VoiceToolExecutionResult;
                  }>;
                }
              | undefined;
            return (toolResponse?.functionResponses ?? []).flatMap((r) =>
              r.name === "prepare_booking" && r.response ? [r.response] : [],
            );
          })
          .at(-1);
        expect(latestPrepare).toMatchObject({
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        });

        await prepare(1, true);
        expect(
          backend.calls.filter((c) => c.toolCall.name === "prepare_booking"),
        ).toHaveLength(2);

        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);
        expect(presents()).toEqual(["prop_prep_1", "prop_prep_2"]);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);
      },
    );

    it("blocks unknown replacement present_confirmation during active isolated judgment", async () => {
      const { backend, activeCall, speak, presents } =
        await startR2BookingCall(true);
      await speak();
      const wireA = activeCall.wires.at(-1)!;
      wireA.open();
      wireA.message({ setupComplete: { sessionId: "iso-a" } });
      await activeCall.caller(40);

      activeCall.tool("present_confirmation", {
        proposal_ref: "prop_unknown_999",
      });
      await activeCall.caller(100);
      expect(presents()).toEqual(["prop_prep_1"]);
      expect(
        activeCall.main.sent.some((f) =>
          JSON.stringify(f).includes("確認摘要正在播放或已播放"),
        ),
      ).toBe(true);

      activeCall.judge(wireA, "confirm", "好");
      await activeCall.caller(1_000);
      expect(backend.state.effects).toBe(1);
    });

    it("still suppresses genuine duplicate prepare_booking and present_confirmation while A is active", async () => {
      const { backend, activeCall, prepare, presents } =
        await startR2BookingCall(true, { preUnlockNext: true });
      await prepare(1, false);
      activeCall.tool("present_confirmation", { proposal_ref: "prop_prep_1" });
      await activeCall.caller(200);

      expect(
        backend.calls.filter((c) => c.toolCall.name === "prepare_booking"),
      ).toHaveLength(1);
      expect(presents()).toEqual(["prop_prep_1"]);
    });

    it.each(["confirm", "correct"] as const)(
      "prevents a late isolated %s for A queued behind P(2) from polluting B",
      async (staleDecision) => {
        let releasePrepare2: (() => void) | undefined;
        const { backend, activeCall, speak, presents } =
          await startR2BookingCall(true, {
            preUnlockNext: true,
            onPrepare: async (count) => {
              if (count === 2) {
                await new Promise<void>((resolve) => {
                  releasePrepare2 = resolve;
                });
              }
            },
          });
        await speak();
        const wireA = activeCall.wires.at(-1)!;
        wireA.open();
        wireA.message({ setupComplete: { sessionId: "iso-a" } });
        await activeCall.caller(40);

        activeCall.tool("prepare_booking", {
          task_ref: "task_1",
          pickup_location_ref: "loc-1",
          dropoff_location_ref: "loc-2",
          timing: { mode: "on_demand" },
          passenger_count: 2,
        });
        await activeCall.caller(40);
        // Emit stale isolated callback while P(2) is still in flight.
        activeCall.judge(wireA, staleDecision, "好");
        await activeCall.caller(40);
        releasePrepare2?.();
        await activeCall.caller(200);

        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);
        expect(presents()).toEqual(["prop_prep_1", "prop_prep_2"]);
        expect(backend.state.effects).toBe(0);

        const wb = (await activeCall.answer())!;
        expect(wb).toBeDefined();
        wb.message(judged("confirm", "prop_prep_2"));
        wb.message(heard("好", true));
        wb.message(turnComplete);
        await activeCall.caller(1_000);
        expect(backend.state.effects).toBe(1);
        const lastRespond = backend.calls
          .filter((c) => c.toolCall.name === "respond_to_confirmation")
          .at(-1)!;
        expect(
          lastRespond.toolCall.name === "respond_to_confirmation" &&
            lastRespond.toolCall.args.proposal_ref,
        ).toBe("prop_prep_2");
        expect(lastRespond.context.confirmationUtterance).toMatchObject({
          confirmationId: "conf_2",
          startedAfterPlaybackSeq: 2,
        });
      },
    );
  });

  describe("2. hanging summary synthesis respects unified 23500ms silence budget", () => {
    const startHangingSummaryCall = async (presentDelayMs = 0) => {
      const backend = fakeApi();
      const origExec = backend.api.executeToolCall;
      backend.api.executeToolCall = async (sid, token, request) => {
        if (
          presentDelayMs > 0 &&
          request.toolCall.name === "present_confirmation"
        ) {
          await new Promise((resolve) => setTimeout(resolve, presentDelayMs));
        }
        return origExec(sid, token, request);
      };
      call = await startCall(backend.api, {
        synthesize: async (text) =>
          text === "系統摘要"
            ? new Promise<never>(() => undefined)
            : speechWav(1_500),
      });
      call.model = "mute";
      return { backend, activeCall: call, startedAt: Date.now() - call.now };
    };

    const assertBoundedHandoff = (
      backend: ReturnType<typeof fakeApi>,
      activeCall: Call,
      startedAt: number,
    ) => {
      expect(backend.state.mode).toBe("handoff_wait");
      const notice = activeCall.syntheses.find((s) =>
        s.text.startsWith("已為您登記"),
      );
      expect(notice).toBeDefined();
      const until = notice!.at - startedAt;
      expect(activeCall.silences(0, until)[0] ?? 0).toBeLessThanOrEqual(23_500);
      expect(activeCall.asterisk.voice.length).toBeGreaterThan(0);
      const firstVoicedAt = activeCall.asterisk.voice[0]![0] - startedAt;
      expect(activeCall.silences(0, firstVoicedAt)[0] ?? 0).toBeLessThanOrEqual(
        23_500,
      );
    };

    it.each([
      { preMs: 7_400, postMs: 8_600 },
      { preMs: 7_800, postMs: 9_200 },
    ])(
      "bounds silence <= 23500ms with search_service_knowledge ($preMs / $postMs)",
      async ({ preMs, postMs }) => {
        const { backend, activeCall, startedAt } =
          await startHangingSummaryCall();
        await activeCall.caller(preMs);
        activeCall.tool("search_service_knowledge", { query: "help" });
        await activeCall.caller(postMs);
        activeCall.present();
        await activeCall.caller(21_000);
        assertBoundedHandoff(backend, activeCall, startedAt);
      },
    );

    it.each([
      { preMs: 12_000, apiDelayMs: 1_000 },
      { preMs: 12_900, apiDelayMs: 400 },
      { preMs: 12_000, apiDelayMs: 0 },
    ])(
      "bounds silence <= 23500ms with preMs=$preMs and present API delay=$apiDelayMs",
      async ({ preMs, apiDelayMs }) => {
        const { backend, activeCall, startedAt } =
          await startHangingSummaryCall(apiDelayMs);
        await activeCall.caller(preMs);
        activeCall.present();
        await activeCall.caller(21_000);
        assertBoundedHandoff(backend, activeCall, startedAt);
      },
    );

    it("still completes a normal retry when attempt 1 hangs and attempt 2 succeeds with 1000ms API delay", async () => {
      const backend = fakeApi();
      const origExec = backend.api.executeToolCall;
      backend.api.executeToolCall = async (sid, token, request) => {
        if (request.toolCall.name === "present_confirmation") {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
        return origExec(sid, token, request);
      };
      let summaryAttempts = 0;
      call = await startCall(backend.api, {
        synthesize: async (text) => {
          if (text !== "系統摘要") return speechWav(1_500);
          return ++summaryAttempts === 1
            ? new Promise<never>(() => undefined)
            : speechWav(2_000);
        },
      });
      call.model = "mute";
      await call.caller(12_000);
      call.present();
      await call.caller(21_000);

      expect(call.readbacks()).toEqual(["completed"]);
      expect(
        backend.calls.some((c) => c.toolCall.name === "request_handoff"),
      ).toBe(false);
    });
  });
});

describe("VOICE-GEMINI-PRESENT-CONFIRM-GATE-20261226 Codex2 R3 counterexample regressions", () => {
  let call: Call | undefined;
  beforeEach(() => {
    call = undefined;
    useCallClock();
  });
  afterEach(() => {
    call?.close();
    call = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const makeR3BookingApi = (opts?: {
    onPrepare?: (count: number) => Promise<void> | void;
    onPresent?: (proposalRef: string, count: number) => Promise<void> | void;
  }) => {
    const backend = fakeApi();
    let prepSeq = 0;
    let presentSeq = 0;
    let snapSeq = 0;
    let activeProposalRef: string | undefined;
    const retiredProposals = new Set<string>();
    let latestSnapshot: Record<string, unknown> | undefined;
    const origGetRestoration = backend.api.getDialogueSnapshotRestoration;
    backend.api.getDialogueSnapshotRestoration = async (...args) => {
      const res = await origGetRestoration(...args);
      if (!latestSnapshot && res.snapshot) {
        latestSnapshot = res.snapshot as unknown as Record<string, unknown>;
      }
      return {
        session: res.session,
        snapshot: (latestSnapshot ?? res.snapshot) as typeof res.snapshot,
      };
    };
    backend.api.persistDialogueSnapshot = async (_sid, _token, input) => {
      latestSnapshot = {
        voiceSessionId: "silent-session",
        snapshotId: `snap_${++snapSeq}`,
        sessionVersion: input.expectedSessionVersion,
        inputEpoch: input.inputEpoch,
        mediaEpoch: input.mediaEpoch,
        turnId: input.turnId,
        createdAt: new Date().toISOString(),
        retentionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        content: input.content,
      };
      return {
        snapshot:
          latestSnapshot as unknown as PersistDialogueSnapshotResult["snapshot"],
        deduped: false,
      };
    };
    const origExecute = backend.api.executeToolCall;
    backend.api.executeToolCall = async (sid, token, request) => {
      const { toolCall, trustedContext } = request;
      if (toolCall.name === "prepare_booking") {
        const count = ++prepSeq;
        await opts?.onPrepare?.(count);
        if (activeProposalRef) retiredProposals.add(activeProposalRef);
        activeProposalRef = `prop_prep_${count}`;
        backend.calls.push({
          at: Date.now(),
          toolCall,
          context: trustedContext,
        });
        return {
          tool: "prepare_booking",
          outcome: "ok",
          correlation_ref: trustedContext.executionRef,
          data: {
            task_ref: "task_1",
            operation_ref: "op_book_1",
            proposal_ref: activeProposalRef,
            effect: "create_booking",
          },
        };
      }
      // Match voice-confirmation.service.ts:1063-87: reject expired/superseded
      // proposals BEFORE invalidating the live confirmation slot.
      if (
        (toolCall.name === "present_confirmation" ||
          toolCall.name === "respond_to_confirmation") &&
        retiredProposals.has(toolCall.args.proposal_ref)
      ) {
        backend.calls.push({
          at: Date.now(),
          toolCall,
          context: trustedContext,
        });
        return {
          tool: toolCall.name,
          outcome: "rejected",
          error_code: "PROPOSAL_EXPIRED",
          error_message:
            "Proposal expired or was superseded; re-prepare before confirming.",
          data: {},
          correlation_ref: trustedContext.executionRef,
        };
      }
      if (toolCall.name === "present_confirmation") {
        await opts?.onPresent?.(toolCall.args.proposal_ref, ++presentSeq);
      }
      return origExecute(sid, token, request);
    };
    return backend;
  };

  async function startR3BookingCall(
    recovery: boolean,
    opts?: {
      onPrepare?: (count: number) => Promise<void> | void;
      onPresent?: (proposalRef: string, count: number) => Promise<void> | void;
    },
  ) {
    const backend = makeR3BookingApi(opts);
    call = await startCall(backend.api, {
      recovery,
      proposalRef: "prop_prep_1",
      synthesize: async () => speechWav(2_000),
    });
    call.model = "mute";
    const activeCall = call;
    const prepare = async (passengerCount: number, unlock = true) => {
      if (unlock) await unlockImmediateBookingCall(activeCall);
      activeCall.tool("prepare_booking", {
        task_ref: "task_1",
        pickup_location_ref: "loc-1",
        dropoff_location_ref: "loc-2",
        timing: { mode: "on_demand" },
        passenger_count: passengerCount,
      });
      await activeCall.caller(200);
    };
    const speak = async () => {
      await activeCall.caller(300, 2_000);
      await activeCall.caller(400);
    };
    const presents = () =>
      backend.calls
        .filter((c) => c.toolCall.name === "present_confirmation")
        .map(
          (c) =>
            c.toolCall.name === "present_confirmation" &&
            c.toolCall.args.proposal_ref,
        );
    const toolResponseFor = (id: string) => {
      for (const frame of activeCall.main.sent) {
        const responses = (
          frame as {
            toolResponse?: {
              functionResponses?: Array<{
                id?: string;
                response?: Record<string, unknown>;
              }>;
            };
          }
        ).toolResponse?.functionResponses;
        const match = responses?.find((r) => r.id === id);
        if (match) return match.response;
      }
      return undefined;
    };
    const confirmB = async () => {
      const wb = (await activeCall.answer())!;
      expect(wb).toBeDefined();
      wb.message(judged("confirm", "prop_prep_2"));
      wb.message(heard("我確認送出。", true));
      wb.message(turnComplete);
      await activeCall.caller(1_000);
      expect(backend.state.effects).toBe(1);
      const lastRespond = backend.calls
        .filter((c) => c.toolCall.name === "respond_to_confirmation")
        .at(-1)!;
      expect(
        lastRespond.toolCall.name === "respond_to_confirmation" &&
          lastRespond.toolCall.args.proposal_ref,
      ).toBe("prop_prep_2");
      expect(lastRespond.context.confirmationUtterance).toMatchObject({
        confirmationId: "conf_2",
        startedAfterPlaybackSeq: 2,
      });
    };
    await prepare(1);
    activeCall.tool("present_confirmation", { proposal_ref: "prop_prep_1" });
    await activeCall.caller(2_500);
    expect(activeCall.readbacks()).toEqual(["completed"]);
    await speak();
    await prepare(2);
    return {
      backend,
      activeCall,
      prepare,
      speak,
      presents,
      toolResponseFor,
      confirmB,
    };
  }

  describe("1. stale proposal A cannot block, clear, or replay new proposal B", () => {
    it.each([false, true])(
      "control (no stale A): plays B once and commits conf_2 once (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, confirmB } =
          await startR3BookingCall(recovery);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);
        expect(backend.state.confirmations.size).toBe(2);
        expect(backend.state.confirmations.get("conf_2")).toBe(
          "awaiting_answer",
        );
        await confirmB();
      },
    );

    it.each([false, true])(
      "same-batch [present(A), present(B)] rejects A and still plays and confirms B once (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, toolResponseFor, confirmB } =
          await startR3BookingCall(recovery);
        activeCall.main.message({
          toolCall: {
            functionCalls: [
              {
                id: "batchA",
                name: "present_confirmation",
                args: { proposal_ref: "prop_prep_1" },
              },
              {
                id: "batchB",
                name: "present_confirmation",
                args: { proposal_ref: "prop_prep_2" },
              },
            ],
          },
        });
        activeCall.main.message(turnComplete);
        await activeCall.caller(2_500);

        const respA = toolResponseFor("batchA");
        expect(respA?.error_code).toBe("PROPOSAL_EXPIRED");
        const respB = toolResponseFor("batchB");
        expect(JSON.stringify(respB ?? {})).not.toContain("正在播放或已播放");
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);
        expect(backend.state.confirmations.size).toBe(2);
        expect(backend.state.confirmations.get("conf_2")).toBe(
          "awaiting_answer",
        );
        await confirmB();
      },
    );

    it.each([false, true])(
      "same-batch reverse [present(B), present(A)] plays and confirms B once with zero A side effects (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, confirmB } =
          await startR3BookingCall(recovery);
        activeCall.main.message({
          toolCall: {
            functionCalls: [
              {
                id: "batchB",
                name: "present_confirmation",
                args: { proposal_ref: "prop_prep_2" },
              },
              {
                id: "batchA",
                name: "present_confirmation",
                args: { proposal_ref: "prop_prep_1" },
              },
            ],
          },
        });
        activeCall.main.message(turnComplete);
        await activeCall.caller(2_500);

        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);
        expect(backend.state.confirmations.size).toBe(2);
        expect(backend.state.confirmations.get("conf_2")).toBe(
          "awaiting_answer",
        );
        await confirmB();
      },
    );

    it.each([false, true])(
      "present(B) completed -> present(A) -> answer() keeps B armed and commits conf_2 once (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, confirmB } =
          await startR3BookingCall(recovery);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);
        expect(backend.state.confirmations.get("conf_2")).toBe(
          "awaiting_answer",
        );

        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(100);
        expect(backend.state.effects).toBe(0);
        await confirmB();
      },
    );

    it.each([false, true])(
      "present(B) completed -> present(A) -> present(B) does not replay B and commits conf_2 once (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, confirmB } =
          await startR3BookingCall(recovery);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(100);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);

        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);
        expect(backend.state.confirmations.size).toBe(2);
        expect(backend.state.confirmations.get("conf_2")).toBe(
          "awaiting_answer",
        );
        await confirmB();
      },
    );

    it.each([false, true])(
      "control (omit stale A): present(B) -> present(B) plays B only once and commits conf_2 once (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, confirmB } =
          await startR3BookingCall(recovery);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);

        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);
        expect(backend.state.confirmations.size).toBe(2);
        await confirmB();
      },
    );

    it.each([false, true])(
      "main-session respond_to_confirmation(A, confirm) while B's isolated judgment is open leaves w open (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall } = await startR3BookingCall(recovery);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);
        const wb = (await activeCall.answer())!;
        expect(wb).toBeDefined();

        activeCall.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_1",
          decision: "confirm",
        });
        await activeCall.caller(100);
        expect(wb.closed).toBe(false);
        expect(backend.state.effects).toBe(0);

        wb.message(judged("confirm", "prop_prep_2"));
        wb.message(heard("我確認送出。", true));
        wb.message(turnComplete);
        await activeCall.caller(1_000);
        expect(backend.state.effects).toBe(1);
        const lastRespond = backend.calls
          .filter((c) => c.toolCall.name === "respond_to_confirmation")
          .at(-1)!;
        expect(lastRespond.context.confirmationUtterance).toMatchObject({
          confirmationId: "conf_2",
          startedAfterPlaybackSeq: 2,
        });
      },
    );

    it.each([false, true])(
      "deferred queue [prepare(2), present(A), present(B)] re-checks validity on execution so A cannot block B (recovery=%s)",
      async (recovery) => {
        let releasePrep2: (() => void) | undefined;
        const backend = makeR3BookingApi({
          onPrepare: async (count) => {
            if (count === 2) {
              await new Promise<void>((resolve) => {
                releasePrep2 = resolve;
              });
            }
          },
        });
        call = await startCall(backend.api, {
          recovery,
          proposalRef: "prop_prep_1",
          synthesize: async () => speechWav(2_000),
        });
        call.model = "mute";
        const activeCall = call;

        await unlockImmediateBookingCall(activeCall);
        activeCall.tool("prepare_booking", {
          task_ref: "task_1",
          pickup_location_ref: "loc-1",
          dropoff_location_ref: "loc-2",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        });
        await activeCall.caller(200);
        await unlockImmediateBookingCall(activeCall);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        expect(activeCall.readbacks()).toEqual(["completed"]);

        await activeCall.caller(300, 2_000);
        await activeCall.caller(400);
        activeCall.main.message({
          toolCall: {
            functionCalls: [
              {
                id: "prep2",
                name: "prepare_booking",
                args: {
                  task_ref: "task_1",
                  pickup_location_ref: "loc-1",
                  dropoff_location_ref: "loc-2",
                  timing: { mode: "on_demand" },
                  passenger_count: 2,
                },
              },
              {
                id: "queuedA",
                name: "present_confirmation",
                args: { proposal_ref: "prop_prep_1" },
              },
              {
                id: "queuedB",
                name: "present_confirmation",
                args: { proposal_ref: "prop_prep_2" },
              },
            ],
          },
        });
        activeCall.main.message(turnComplete);
        await activeCall.caller(50);
        releasePrep2?.();
        await activeCall.caller(2_500);

        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);
        expect(backend.state.confirmations.size).toBe(2);
        const wb = (await activeCall.answer())!;
        expect(wb).toBeDefined();
        wb.message(judged("confirm", "prop_prep_2"));
        wb.message(heard("我確認送出。", true));
        wb.message(turnComplete);
        await activeCall.caller(1_000);
        expect(backend.state.effects).toBe(1);
        const lastRespond = backend.calls
          .filter((c) => c.toolCall.name === "respond_to_confirmation")
          .at(-1)!;
        expect(lastRespond.context.confirmationUtterance).toMatchObject({
          confirmationId: "conf_2",
          startedAfterPlaybackSeq: 2,
        });
      },
    );

    it("preserves legitimate main-session correct on B and rejects uncorrelated confirm without evidence", async () => {
      const { backend, activeCall, prepare, speak, presents } =
        await startR3BookingCall(true);
      activeCall.tool("present_confirmation", { proposal_ref: "prop_prep_2" });
      await activeCall.caller(2_500);
      expect(presents()).toEqual(["prop_prep_1", "prop_prep_2"]);

      // Uncorrelated confirm without evidence must NOT create an effect.
      activeCall.tool("respond_to_confirmation", {
        proposal_ref: "prop_prep_2",
        decision: "confirm",
      });
      await activeCall.caller(100);
      expect(backend.state.effects).toBe(0);

      // Legitimate main-session correct on active B still invalidates B and permits C.
      await speak();
      activeCall.tool("respond_to_confirmation", {
        proposal_ref: "prop_prep_2",
        decision: "correct",
      });
      await activeCall.caller(200);
      await prepare(3);
      activeCall.tool("present_confirmation", { proposal_ref: "prop_prep_3" });
      await activeCall.caller(2_500);
      expect(presents()).toEqual(["prop_prep_1", "prop_prep_2", "prop_prep_3"]);
      expect(
        activeCall.readbacks().filter((r) => r === "completed"),
      ).toHaveLength(3);
      expect(backend.state.effects).toBe(0);
    });
  });

  describe("2. PBX first-voiced packet respects 23500ms bound across handoff and notice delays", () => {
    const startDelayedHandoffCall = async (opts: {
      handoffDelayMs: number;
      noticeSynthDelayMs: number;
      handoffFails?: boolean;
    }) => {
      let handoffSettledAt: number | undefined;
      const backend = fakeApi(async (toolCall) => {
        if (toolCall.name === "request_handoff") {
          if (opts.handoffDelayMs > 0) {
            await new Promise((resolve) =>
              setTimeout(resolve, opts.handoffDelayMs),
            );
          }
          handoffSettledAt = Date.now();
          if (opts.handoffFails) {
            return {
              tool: "request_handoff",
              outcome: "unavailable",
              error_code: "CAPABILITY_UNAVAILABLE",
              error_message: "handoff unavailable",
              data: {},
              correlation_ref: "handoff_fail",
            };
          }
        }
        return undefined;
      });
      call = await startCall(backend.api, {
        synthesize: async (text) => {
          if (text === "系統摘要") return new Promise<never>(() => undefined);
          if (opts.noticeSynthDelayMs > 0) {
            await new Promise((resolve) =>
              setTimeout(resolve, opts.noticeSynthDelayMs),
            );
          }
          return speechWav(1_500);
        },
      });
      call.model = "mute";
      return {
        backend,
        activeCall: call,
        startedAt: Date.now() - call.now,
        getHandoffSettledAt: () => handoffSettledAt,
      };
    };

    const delayMatrix = [0, 1_000, 1_500].flatMap((handoffDelayMs) =>
      [0, 1_000, 1_500].map((noticeSynthDelayMs) => ({
        handoffDelayMs,
        noticeSynthDelayMs,
      })),
    );

    it.each(delayMatrix)(
      "PBX first voiced packet <= 23500ms (handoff=$handoffDelayMs ms, noticeSynth=$noticeSynthDelayMs ms)",
      async ({ handoffDelayMs, noticeSynthDelayMs }) => {
        const { backend, activeCall, startedAt, getHandoffSettledAt } =
          await startDelayedHandoffCall({
            handoffDelayMs,
            noticeSynthDelayMs,
          });
        await activeCall.caller(7_400);
        activeCall.tool("search_service_knowledge", { query: "help" });
        await activeCall.caller(8_600);
        activeCall.present();
        await activeCall.caller(25_000);

        expect(backend.state.mode).toBe("handoff_wait");
        expect(activeCall.asterisk.voice.length).toBeGreaterThan(0);
        const firstVoicedAt = activeCall.asterisk.voice[0]![0] - startedAt;
        expect(
          activeCall.silences(0, firstVoicedAt)[0] ?? 0,
        ).toBeLessThanOrEqual(23_500);
        const handoffNotice = activeCall.syntheses.find((s) =>
          s.text.startsWith("已為您登記"),
        );
        expect(handoffNotice).toBeDefined();
        expect(handoffNotice!.at).toBeGreaterThanOrEqual(
          getHandoffSettledAt()!,
        );
      },
    );

    it.each([false, true])(
      "plays neutral hold notice before slow handoff resolves and announces outcome only after authoritative reply (handoffFails=%s)",
      async (handoffFails) => {
        const { backend, activeCall, startedAt, getHandoffSettledAt } =
          await startDelayedHandoffCall({
            handoffDelayMs: 2_500,
            noticeSynthDelayMs: 1_500,
            handoffFails,
          });
        await activeCall.caller(7_400);
        activeCall.tool("search_service_knowledge", { query: "help" });
        await activeCall.caller(8_600);
        activeCall.present();
        await activeCall.caller(25_000);

        expect(activeCall.asterisk.voice.length).toBeGreaterThan(0);
        const firstVoicedAt = activeCall.asterisk.voice[0]![0] - startedAt;
        expect(
          activeCall.silences(0, firstVoicedAt)[0] ?? 0,
        ).toBeLessThanOrEqual(23_500);

        const settledAt = getHandoffSettledAt()!;
        const holdNotice = activeCall.syntheses.find((s) =>
          s.text.includes("請稍候"),
        );
        expect(holdNotice).toBeDefined();
        expect(holdNotice!.text).not.toContain("已為您登記");

        if (handoffFails) {
          expect(backend.state.mode).toBe("active");
          expect(
            activeCall.syntheses.some((s) => s.text.startsWith("已為您登記")),
          ).toBe(false);
          const unavailableNotice = activeCall.syntheses.find((s) =>
            s.text.startsWith("很抱歉"),
          );
          expect(unavailableNotice).toBeDefined();
          expect(unavailableNotice!.at).toBeGreaterThanOrEqual(settledAt);
        } else {
          expect(backend.state.mode).toBe("handoff_wait");
          const handoffNotice = activeCall.syntheses.find((s) =>
            s.text.startsWith("已為您登記"),
          );
          expect(handoffNotice).toBeDefined();
          expect(handoffNotice!.at).toBeGreaterThanOrEqual(settledAt);
        }
      },
    );

    it("still completes a normal long readback and a normal retry without handoff", async () => {
      const backend = fakeApi();
      call = await startCall(backend.api, {
        synthesize: async () => speechWav(10_000),
      });
      call.model = "mute";
      await call.caller(12_000);
      call.present();
      await call.caller(15_000);
      expect(call.readbacks()).toEqual(["completed"]);
      expect(
        backend.calls.some((c) => c.toolCall.name === "request_handoff"),
      ).toBe(false);
    });
  });
});

describe("VOICE-GEMINI-PRESENT-CONFIRM-GATE-20261226 Codex2 R4 counterexample regressions", () => {
  let call: Call | undefined;
  beforeEach(() => {
    call = undefined;
    useCallClock();
  });
  afterEach(() => {
    call?.close();
    call = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const makeR4BookingApi = (opts?: {
    presentTtlMs?: number;
    onQuery?: (count: number) => Promise<void> | void;
    onHandoff?: () => Promise<VoiceToolExecutionResult | undefined> | void;
  }) => {
    const backend = fakeApi();
    let prepSeq = 0;
    let querySeq = 0;
    let snapSeq = 0;
    let activeProposalRef: string | undefined;
    let activeExpiresAtMs: number | undefined;
    const retiredProposals = new Set<string>();
    let latestSnapshot: Record<string, unknown> | undefined;
    const origGetRestoration = backend.api.getDialogueSnapshotRestoration;
    backend.api.getDialogueSnapshotRestoration = async (...args) => {
      const res = await origGetRestoration(...args);
      if (!latestSnapshot && res.snapshot) {
        latestSnapshot = res.snapshot as unknown as Record<string, unknown>;
      }
      return {
        session: res.session,
        snapshot: (latestSnapshot ?? res.snapshot) as typeof res.snapshot,
      };
    };
    backend.api.persistDialogueSnapshot = async (_sid, _token, input) => {
      latestSnapshot = {
        voiceSessionId: "silent-session",
        snapshotId: `snap_${++snapSeq}`,
        sessionVersion: input.expectedSessionVersion,
        inputEpoch: input.inputEpoch,
        mediaEpoch: input.mediaEpoch,
        turnId: input.turnId,
        createdAt: new Date().toISOString(),
        retentionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        content: input.content,
      };
      return {
        snapshot:
          latestSnapshot as unknown as PersistDialogueSnapshotResult["snapshot"],
        deduped: false,
      };
    };
    const origExecute = backend.api.executeToolCall;
    backend.api.executeToolCall = async (sid, token, request) => {
      const { toolCall, trustedContext } = request;
      if (toolCall.name === "search_service_knowledge") {
        await opts?.onQuery?.(++querySeq);
      }
      if (toolCall.name === "request_handoff" && opts?.onHandoff) {
        const special = await opts.onHandoff();
        if (special) {
          backend.calls.push({
            at: Date.now(),
            toolCall,
            context: trustedContext,
          });
          return special;
        }
      }
      if (toolCall.name === "prepare_booking") {
        const count = ++prepSeq;
        if (activeProposalRef) retiredProposals.add(activeProposalRef);
        activeProposalRef = `prop_prep_${count}`;
        activeExpiresAtMs = undefined;
        backend.calls.push({
          at: Date.now(),
          toolCall,
          context: trustedContext,
        });
        return {
          tool: "prepare_booking",
          outcome: "ok",
          correlation_ref: trustedContext.executionRef,
          data: {
            task_ref: "task_1",
            operation_ref: "op_book_1",
            proposal_ref: activeProposalRef,
            effect: "create_booking",
          },
        };
      }
      const isExpiredActive =
        activeProposalRef !== undefined &&
        toolCall.name !== "request_handoff" &&
        "proposal_ref" in toolCall.args &&
        toolCall.args.proposal_ref === activeProposalRef &&
        activeExpiresAtMs !== undefined &&
        Date.now() >= activeExpiresAtMs;
      if (
        (toolCall.name === "present_confirmation" ||
          toolCall.name === "respond_to_confirmation") &&
        (retiredProposals.has(toolCall.args.proposal_ref) || isExpiredActive)
      ) {
        backend.calls.push({
          at: Date.now(),
          toolCall,
          context: trustedContext,
        });
        return {
          tool: toolCall.name,
          outcome: "rejected",
          error_code: "PROPOSAL_EXPIRED",
          error_message:
            "Proposal expired or was superseded; re-prepare before confirming.",
          data: {
            proposal_ref: toolCall.args.proposal_ref,
            revalidation_required: true,
          },
          correlation_ref: trustedContext.executionRef,
        };
      }
      const res = await origExecute(sid, token, request);
      if (
        toolCall.name === "present_confirmation" &&
        res.outcome === "ok" &&
        opts?.presentTtlMs !== undefined
      ) {
        activeExpiresAtMs = Date.now() + opts.presentTtlMs;
        return {
          ...res,
          data: {
            ...res.data,
            expires_at: new Date(activeExpiresAtMs).toISOString(),
          },
        };
      }
      return res;
    };
    return backend;
  };

  const startR4Call = async (
    recovery: boolean,
    opts?: {
      presentTtlMs?: number;
      synthesize?: (text: string, count: number) => Promise<Uint8Array>;
      onQuery?: (count: number) => Promise<void> | void;
      onHandoff?: () => Promise<VoiceToolExecutionResult | undefined> | void;
    },
  ) => {
    const backend = makeR4BookingApi({
      ...(opts?.presentTtlMs !== undefined
        ? { presentTtlMs: opts.presentTtlMs }
        : {}),
      ...(opts?.onQuery !== undefined ? { onQuery: opts.onQuery } : {}),
      ...(opts?.onHandoff !== undefined ? { onHandoff: opts.onHandoff } : {}),
    });
    call = await startCall(backend.api, {
      recovery,
      proposalRef: "prop_prep_1",
      synthesize: opts?.synthesize ?? (async () => speechWav(2_000)),
    });
    call.model = "mute";
    const activeCall = call;
    const prepare = async (passengerCount: number, unlock = true) => {
      if (unlock) await unlockImmediateBookingCall(activeCall);
      activeCall.tool("prepare_booking", {
        task_ref: "task_1",
        pickup_location_ref: "loc-1",
        dropoff_location_ref: "loc-2",
        timing: { mode: "on_demand" },
        passenger_count: passengerCount,
      });
      await activeCall.caller(200);
    };
    const presents = () =>
      backend.calls
        .filter((c) => c.toolCall.name === "present_confirmation")
        .map(
          (c) =>
            c.toolCall.name === "present_confirmation" &&
            c.toolCall.args.proposal_ref,
        );
    const prepares = () =>
      backend.calls.filter((c) => c.toolCall.name === "prepare_booking");
    const lastToolResponseText = (toolName?: string) => {
      const matches: string[] = [];
      for (const frame of activeCall.main.sent) {
        const responses = (
          frame as {
            toolResponse?: {
              functionResponses?: Array<{
                name?: string;
                response?: Record<string, unknown>;
              }>;
            };
          }
        ).toolResponse?.functionResponses;
        for (const r of responses ?? []) {
          if (!toolName || r.name === toolName) {
            matches.push(JSON.stringify(r.response ?? {}));
          }
        }
      }
      return matches.at(-1) ?? "";
    };
    const confirmWith = async (proposalRef: string) => {
      const w = (await activeCall.answer())!;
      expect(w).toBeDefined();
      w.message(judged("confirm", proposalRef));
      w.message(heard("我確認送出。", true));
      w.message(turnComplete);
      await activeCall.caller(1_000);
      return w;
    };
    return {
      backend,
      activeCall,
      prepare,
      presents,
      prepares,
      lastToolResponseText,
      confirmWith,
      startedAt: Date.now() - activeCall.now,
    };
  };

  describe("1. silence reask and non-limit unclear must not bypass duplicate gates", () => {
    it.each([false, true])(
      "gates duplicate present(A) after silence reask and keeps conf_1 (recovery=%s)",
      async (recovery) => {
        const {
          backend,
          activeCall,
          prepare,
          presents,
          lastToolResponseText,
          confirmWith,
        } = await startR4Call(recovery);
        await prepare(1);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        expect(activeCall.readbacks()).toEqual(["completed"]);

        await activeCall.caller(8_000);
        expect(activeCall.spoken()).toEqual(["CONFIRMATION_ANSWER_DISCARDED"]);

        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        expect(presents()).toEqual(["prop_prep_1"]);
        expect(activeCall.readbacks()).toEqual(["completed"]);
        expect(lastToolResponseText("present_confirmation")).toContain(
          "確認摘要正在播放或已播放",
        );

        await confirmWith("prop_prep_1");
        expect(backend.state.effects).toBe(1);
        const lastRespond = backend.calls
          .filter((c) => c.toolCall.name === "respond_to_confirmation")
          .at(-1)!;
        expect(lastRespond.context.confirmationUtterance).toMatchObject({
          confirmationId: "conf_1",
        });
      },
    );

    it.each([false, true])(
      "gates duplicate prepare(P1) after silence reask and keeps conf_1 (recovery=%s)",
      async (recovery) => {
        const {
          backend,
          activeCall,
          prepare,
          prepares,
          lastToolResponseText,
          confirmWith,
        } = await startR4Call(recovery);
        await prepare(1);
        await unlockImmediateBookingCall(activeCall);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        await activeCall.caller(8_000);
        expect(activeCall.spoken()).toEqual(["CONFIRMATION_ANSWER_DISCARDED"]);

        await prepare(1, false);
        expect(prepares()).toHaveLength(1);
        expect(lastToolResponseText("prepare_booking")).toContain(
          "確認摘要正在播放或已播放",
        );

        await confirmWith("prop_prep_1");
        expect(backend.state.effects).toBe(1);
        const lastRespond = backend.calls
          .filter((c) => c.toolCall.name === "respond_to_confirmation")
          .at(-1)!;
        expect(lastRespond.context.confirmationUtterance).toMatchObject({
          confirmationId: "conf_1",
        });
      },
    );

    it.each([false, true])(
      "gates duplicate present(A) and P1 after non-limit unclear answer (recovery=%s)",
      async (recovery) => {
        const {
          backend,
          activeCall,
          prepare,
          presents,
          prepares,
          confirmWith,
        } = await startR4Call(recovery);
        await prepare(1);
        await unlockImmediateBookingCall(activeCall);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        const w = (await activeCall.answer())!;
        expect(w).toBeDefined();
        w.message(judged("unclear", "prop_prep_1"));
        w.message(heard("等一下", true));
        w.message(turnComplete);
        await activeCall.caller(500);
        expect(activeCall.spoken()).toEqual(["CONFIRMATION_ANSWER_DISCARDED"]);

        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        await prepare(1, false);

        expect(presents()).toEqual(["prop_prep_1"]);
        expect(prepares()).toHaveLength(1);
        expect(activeCall.readbacks()).toEqual(["completed"]);

        // Once the model actually speaks the reask prompt, a clear consent
        // commits once against the original conf_1 (no replay needed).
        activeCall.speak(1_000);
        await activeCall.caller(1_200);
        await confirmWith("prop_prep_1");
        expect(backend.state.effects).toBe(1);
        const lastRespond = backend.calls
          .filter((c) => c.toolCall.name === "respond_to_confirmation")
          .at(-1)!;
        expect(lastRespond.context.confirmationUtterance).toMatchObject({
          confirmationId: "conf_1",
        });
      },
    );

    it.each([false, true])(
      "preserves legitimate P2 order change after silence reask (recovery=%s)",
      async (recovery) => {
        const {
          backend,
          activeCall,
          prepare,
          presents,
          prepares,
          confirmWith,
        } = await startR4Call(recovery);
        await prepare(1);
        await unlockImmediateBookingCall(activeCall);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        await activeCall.caller(8_000);
        expect(activeCall.spoken()).toEqual(["CONFIRMATION_ANSWER_DISCARDED"]);

        await prepare(2, false);
        expect(prepares()).toHaveLength(2);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);
        expect(presents()).toEqual(["prop_prep_1", "prop_prep_2"]);
        expect(activeCall.readbacks()).toEqual(["completed", "completed"]);

        await confirmWith("prop_prep_2");
        expect(backend.state.effects).toBe(1);
        const lastRespond = backend.calls
          .filter((c) => c.toolCall.name === "respond_to_confirmation")
          .at(-1)!;
        expect(lastRespond.context.confirmationUtterance).toMatchObject({
          confirmationId: "conf_2",
        });
      },
    );

    it.each([false, true])(
      "preserves replay invite after CONFIRMATION_ANSWER_RETRY_LIMIT (recovery=%s)",
      async (recovery) => {
        const { activeCall, prepare, presents } = await startR4Call(recovery);
        await prepare(1);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);

        // Model speaks each prompt (just like silence-guard.test.ts:227), so
        // three unanswered intervals naturally emit the retry-limit invite.
        activeCall.model = "speaks";
        await activeCall.caller(35_000);
        expect(activeCall.spoken()).toEqual([
          "CONFIRMATION_ANSWER_DISCARDED",
          "CONFIRMATION_ANSWER_DISCARDED",
          "CONFIRMATION_ANSWER_RETRY_LIMIT",
        ]);

        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        expect(presents()).toEqual(["prop_prep_1", "prop_prep_1"]);
        expect(activeCall.readbacks()).toEqual(["completed", "completed"]);

        // Once the summary is replayed after the invite, a bare repeat before any
        // new limit invite is gated again.
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        expect(presents()).toEqual(["prop_prep_1", "prop_prep_1"]);
        expect(activeCall.readbacks()).toEqual(["completed", "completed"]);
      },
    );
  });

  describe("2. expired proposal exits dedup and allows fresh prepare and present", () => {
    it.each([false, true])(
      "allows re-preparing P1 and confirming B after natural expiry notice (recovery=%s)",
      async (recovery) => {
        const {
          backend,
          activeCall,
          prepare,
          presents,
          prepares,
          lastToolResponseText,
          confirmWith,
        } = await startR4Call(recovery, { presentTtlMs: 6_000 });
        await prepare(1);
        await unlockImmediateBookingCall(activeCall);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        expect(activeCall.readbacks()).toEqual(["completed"]);

        await activeCall.caller(8_000);
        expect(
          activeCall.main.sent.some((f) =>
            JSON.stringify(f).includes("PROPOSAL_EXPIRED"),
          ),
        ).toBe(true);

        await prepare(1, false);
        expect(prepares()).toHaveLength(2);
        expect(lastToolResponseText("prepare_booking")).toContain(
          "prop_prep_2",
        );
        expect(lastToolResponseText("prepare_booking")).not.toContain(
          "確認摘要正在播放或已播放",
        );

        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);
        expect(presents()).toEqual(["prop_prep_1", "prop_prep_2"]);
        expect(activeCall.readbacks()).toEqual(["completed", "completed"]);

        await confirmWith("prop_prep_2");
        expect(backend.state.effects).toBe(1);
      },
    );

    it.each([false, true])(
      "allows re-preparing P1 after expiry even before watch fires and rejects stale A evidence (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, prepare, prepares, lastToolResponseText } =
          await startR4Call(recovery, { presentTtlMs: 6_000 });
        await prepare(1);
        await unlockImmediateBookingCall(activeCall);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        await activeCall.caller(4_000);

        // Prepare directly past expiry (without any caller speech setting answerAttempted).
        await prepare(1, false);
        expect(prepares()).toHaveLength(2);
        expect(lastToolResponseText("prepare_booking")).toContain(
          "prop_prep_2",
        );
        expect(lastToolResponseText("prepare_booking")).not.toContain(
          "確認摘要正在播放或已播放",
        );

        // Stale caller speech or respond_to_confirmation against expired A never commits.
        expect(await activeCall.answer()).toBeUndefined();
        activeCall.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_1",
          decision: "confirm",
        });
        await activeCall.caller(500);
        expect(backend.state.effects).toBe(0);
      },
    );
  });

  describe("3. pending readbackRetry survives non-invalidating main calls", () => {
    const startStalledFirstSummary = async (recovery: boolean) => {
      let summaryCount = 0;
      const ctx = await startR4Call(recovery, {
        synthesize: async (text) => {
          if (text === "系統摘要" && ++summaryCount === 1) {
            return new Promise<never>(() => undefined);
          }
          return speechWav(2_000);
        },
      });
      await ctx.prepare(1);
      await unlockImmediateBookingCall(ctx.activeCall);
      ctx.activeCall.tool("present_confirmation", {
        proposal_ref: "prop_prep_1",
      });
      await ctx.activeCall.caller(8_300);
      expect(ctx.activeCall.spoken()).toEqual([
        "CONFIRMATION_READBACK_RETRYING",
      ]);
      return ctx;
    };

    it.each([false, true])(
      "survives invalid main respond_to_confirmation(A, confirm) and commits once after retry (recovery=%s)",
      async (recovery) => {
        const {
          backend,
          activeCall,
          presents,
          lastToolResponseText,
          confirmWith,
        } = await startStalledFirstSummary(recovery);

        activeCall.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_1",
          decision: "confirm",
        });
        await activeCall.caller(8_000);
        expect(lastToolResponseText("respond_to_confirmation")).toContain(
          "CONFIRMATION_NOT_ARMED",
        );
        expect(presents()).toEqual(["prop_prep_1", "prop_prep_1"]);
        expect(activeCall.readbacks()).toEqual(["completed"]);

        await confirmWith("prop_prep_1");
        expect(backend.state.effects).toBe(1);
      },
    );

    it.each([false, true])(
      "survives main unclear and duplicate P1/present(A) calls during retry (recovery=%s)",
      async (recovery) => {
        const {
          backend,
          activeCall,
          prepare,
          presents,
          prepares,
          confirmWith,
        } = await startStalledFirstSummary(recovery);

        activeCall.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_1",
          decision: "unclear",
        });
        await prepare(1, false);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(8_000);

        expect(prepares()).toHaveLength(1);
        expect(presents()).toEqual(["prop_prep_1", "prop_prep_1"]);
        expect(activeCall.readbacks()).toEqual(["completed"]);

        await confirmWith("prop_prep_1");
        expect(backend.state.effects).toBe(1);
      },
    );

    it.each(["barge-in", "reject", "change"] as const)(
      "still cancels pending retry on legitimate %s",
      async (action) => {
        const { backend, activeCall, prepare, presents, confirmWith } =
          await startStalledFirstSummary(true);

        if (action === "barge-in") {
          expect(await activeCall.answer()).toBeUndefined();
          await activeCall.caller(8_000);
          expect(presents()).toEqual(["prop_prep_1"]);
          expect(activeCall.readbacks()).toEqual(["interrupted"]);
          expect(backend.state.effects).toBe(0);
        } else if (action === "reject") {
          activeCall.tool("respond_to_confirmation", {
            proposal_ref: "prop_prep_1",
            decision: "reject",
          });
          await activeCall.caller(8_000);
          expect(presents()).toEqual(["prop_prep_1"]);
          expect(backend.state.effects).toBe(0);
        } else {
          await prepare(2, false);
          await activeCall.caller(8_000);
          expect(presents()).toEqual(["prop_prep_1"]);
          activeCall.tool("present_confirmation", {
            proposal_ref: "prop_prep_2",
          });
          await activeCall.caller(2_500);
          expect(presents()).toEqual(["prop_prep_1", "prop_prep_2"]);
          await confirmWith("prop_prep_2");
          expect(backend.state.effects).toBe(1);
        }
      },
    );
  });

  describe("4. silence budget accounts for queued tools and NOTICE_START_MS=5000 synthesis", () => {
    const startR4DelayedHandoffCall = async (opts: {
      handoffDelayMs: number;
      noticeSynthDelayMs: number;
      secondQueryDelayMs?: number;
    }) => {
      let handoffSettledAt: number | undefined;
      const backend = makeR4BookingApi({
        onQuery: async (count) => {
          if (count === 2 && opts.secondQueryDelayMs) {
            await new Promise((resolve) =>
              setTimeout(resolve, opts.secondQueryDelayMs),
            );
          }
        },
        onHandoff: async () => {
          if (opts.handoffDelayMs > 0) {
            await new Promise((resolve) =>
              setTimeout(resolve, opts.handoffDelayMs),
            );
          }
          handoffSettledAt = Date.now();
          return undefined;
        },
      });
      call = await startCall(backend.api, {
        synthesize: async (text) => {
          if (text === "系統摘要") return new Promise<never>(() => undefined);
          if (opts.noticeSynthDelayMs > 0) {
            await new Promise((resolve) =>
              setTimeout(resolve, opts.noticeSynthDelayMs),
            );
          }
          return speechWav(1_500);
        },
      });
      call.model = "mute";
      return {
        backend,
        activeCall: call,
        startedAt: Date.now() - call.now,
        getHandoffSettledAt: () => handoffSettledAt,
      };
    };

    const assertR4Bounded = (
      backend: ReturnType<typeof fakeApi>,
      activeCall: Call,
      startedAt: number,
      settledAt: number | undefined,
    ) => {
      expect(backend.state.mode).toBe("handoff_wait");
      expect(activeCall.asterisk.voice.length).toBeGreaterThan(0);
      const firstVoicedAt = activeCall.asterisk.voice[0]![0] - startedAt;
      expect(activeCall.silences(0, firstVoicedAt)[0] ?? 0).toBeLessThanOrEqual(
        23_500,
      );
      const handoffNotice = activeCall.syntheses.find((s) =>
        s.text.startsWith("已為您登記"),
      );
      expect(handoffNotice).toBeDefined();
      expect(handoffNotice!.at).toBeGreaterThanOrEqual(settledAt!);
    };

    it.each([3_000, 5_000])(
      "bounds PBX first-voiced packet <= 23500ms when queued second query delays %i ms",
      async (secondQueryDelayMs) => {
        const { backend, activeCall, startedAt, getHandoffSettledAt } =
          await startR4DelayedHandoffCall({
            handoffDelayMs: 1_500,
            noticeSynthDelayMs: 1_500,
            secondQueryDelayMs,
          });
        await activeCall.caller(7_400);
        activeCall.tool("search_service_knowledge", { query: "help" });
        await activeCall.caller(8_600);
        activeCall.present();
        await activeCall.caller(1_000);
        activeCall.tool("search_service_knowledge", { query: "help" });
        await activeCall.caller(22_000);

        assertR4Bounded(backend, activeCall, startedAt, getHandoffSettledAt());
        const holdNotice = activeCall.syntheses.find((s) =>
          s.text.includes("請稍候"),
        );
        expect(holdNotice).toBeDefined();
        expect(holdNotice!.text).not.toContain("已為您登記");
      },
    );

    it.each([
      { handoffDelayMs: 2_500, noticeSynthDelayMs: 2_500 },
      { handoffDelayMs: 1_500, noticeSynthDelayMs: 3_000 },
      { handoffDelayMs: 0, noticeSynthDelayMs: 4_500 },
      { handoffDelayMs: 5_000, noticeSynthDelayMs: 3_000 },
      { handoffDelayMs: 1_500, noticeSynthDelayMs: 4_500 },
    ])(
      "bounds PBX first-voiced packet <= 23500ms (handoff=$handoffDelayMs ms, noticeSynth=$noticeSynthDelayMs ms)",
      async ({ handoffDelayMs, noticeSynthDelayMs }) => {
        const { backend, activeCall, startedAt, getHandoffSettledAt } =
          await startR4DelayedHandoffCall({
            handoffDelayMs,
            noticeSynthDelayMs,
          });
        await activeCall.caller(7_400);
        activeCall.tool("search_service_knowledge", { query: "help" });
        await activeCall.caller(8_600);
        activeCall.present();
        await activeCall.caller(25_000);

        assertR4Bounded(backend, activeCall, startedAt, getHandoffSettledAt());
      },
    );

    it("preserves normal 10s readback and normal retry without handoff", async () => {
      let attempt = 0;
      const backend = fakeApi();
      call = await startCall(backend.api, {
        synthesize: async (text) => {
          if (text === "系統摘要" && ++attempt === 1) {
            return new Promise<never>(() => undefined);
          }
          return speechWav(10_000);
        },
      });
      call.model = "mute";
      await call.caller(12_000);
      call.present();
      await call.caller(25_000);
      expect(call.readbacks()).toEqual(["completed"]);
      expect(
        backend.calls.some((c) => c.toolCall.name === "request_handoff"),
      ).toBe(false);
    });
  });
});

describe("VOICE-GEMINI-PRESENT-CONFIRM-GATE-20261226 Codex2 R5 counterexample regressions", () => {
  let call: Call | undefined;
  beforeEach(() => {
    call = undefined;
    useCallClock();
  });
  afterEach(() => {
    call?.close();
    call = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const makeR5BookingApi = (opts?: {
    presentTtlMs?: number;
    onPresent?: (
      count: number,
      signal: AbortSignal | undefined,
    ) => Promise<void> | void;
  }) => {
    const backend = fakeApi();
    let prepSeq = 0;
    let presentSeq = 0;
    let snapSeq = 0;
    let activeProposalRef: string | undefined;
    const proposalExpiryMs = new Map<string, number>();
    const retiredProposals = new Set<string>();
    let latestSnapshot: Record<string, unknown> | undefined;
    const origGetRestoration = backend.api.getDialogueSnapshotRestoration;
    backend.api.getDialogueSnapshotRestoration = async (...args) => {
      const res = await origGetRestoration(...args);
      if (!latestSnapshot && res.snapshot) {
        latestSnapshot = res.snapshot as unknown as Record<string, unknown>;
      }
      return {
        session: res.session,
        snapshot: (latestSnapshot ?? res.snapshot) as typeof res.snapshot,
      };
    };
    backend.api.persistDialogueSnapshot = async (_sid, _token, input) => {
      latestSnapshot = {
        voiceSessionId: "silent-session",
        snapshotId: `snap_${++snapSeq}`,
        sessionVersion: input.expectedSessionVersion,
        inputEpoch: input.inputEpoch,
        mediaEpoch: input.mediaEpoch,
        turnId: input.turnId,
        createdAt: new Date().toISOString(),
        retentionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        content: input.content,
      };
      return {
        snapshot:
          latestSnapshot as unknown as PersistDialogueSnapshotResult["snapshot"],
        deduped: false,
      };
    };
    const origExecute = backend.api.executeToolCall;
    backend.api.executeToolCall = async (sid, token, request, signal) => {
      const { toolCall, trustedContext } = request;
      if (toolCall.name === "prepare_booking") {
        const count = ++prepSeq;
        if (activeProposalRef) retiredProposals.add(activeProposalRef);
        activeProposalRef = `prop_prep_${count}`;
        backend.calls.push({
          at: Date.now(),
          toolCall,
          context: trustedContext,
        });
        return {
          tool: "prepare_booking",
          outcome: "ok",
          correlation_ref: trustedContext.executionRef,
          data: {
            task_ref: "task_1",
            operation_ref: "op_book_1",
            proposal_ref: activeProposalRef,
            effect: "create_booking",
          },
        };
      }
      if (toolCall.name === "present_confirmation") {
        await opts?.onPresent?.(++presentSeq, signal);
        signal?.throwIfAborted();
      }
      const expiresAt =
        "proposal_ref" in toolCall.args
          ? proposalExpiryMs.get(toolCall.args.proposal_ref)
          : undefined;
      const isExpired = expiresAt !== undefined && Date.now() >= expiresAt;
      if (
        (toolCall.name === "present_confirmation" ||
          toolCall.name === "respond_to_confirmation") &&
        (retiredProposals.has(toolCall.args.proposal_ref) || isExpired)
      ) {
        backend.calls.push({
          at: Date.now(),
          toolCall,
          context: trustedContext,
        });
        return {
          tool: toolCall.name,
          outcome: "rejected",
          error_code: "PROPOSAL_EXPIRED",
          error_message:
            "Proposal expired or was superseded; re-prepare before confirming.",
          data: {
            proposal_ref: toolCall.args.proposal_ref,
            revalidation_required: true,
          },
          correlation_ref: trustedContext.executionRef,
        };
      }
      const res = await origExecute(sid, token, request, signal);
      if (
        toolCall.name === "present_confirmation" &&
        res.outcome === "ok" &&
        opts?.presentTtlMs !== undefined
      ) {
        const exp = Date.now() + opts.presentTtlMs;
        proposalExpiryMs.set(toolCall.args.proposal_ref, exp);
        return {
          ...res,
          data: {
            ...res.data,
            expires_at: new Date(exp).toISOString(),
          },
        };
      }
      return res;
    };
    return backend;
  };

  const startR5Call = async (
    recovery: boolean,
    opts?: {
      presentTtlMs?: number;
      onPresent?: (
        count: number,
        signal: AbortSignal | undefined,
      ) => Promise<void> | void;
      synthesize?: (text: string, count: number) => Promise<Uint8Array>;
    },
  ) => {
    const backend = makeR5BookingApi({
      ...(opts?.presentTtlMs !== undefined
        ? { presentTtlMs: opts.presentTtlMs }
        : {}),
      ...(opts?.onPresent !== undefined ? { onPresent: opts.onPresent } : {}),
    });
    call = await startCall(backend.api, {
      recovery,
      proposalRef: "prop_prep_1",
      synthesize: opts?.synthesize ?? (async () => speechWav(2_000)),
    });
    call.model = "mute";
    const activeCall = call;
    const prepare = async (passengerCount: number, unlock = true) => {
      if (unlock) await unlockImmediateBookingCall(activeCall);
      activeCall.tool("prepare_booking", {
        task_ref: "task_1",
        pickup_location_ref: "loc-1",
        dropoff_location_ref: "loc-2",
        timing: { mode: "on_demand" },
        passenger_count: passengerCount,
      });
      await activeCall.caller(200);
    };
    const speakTurn = async () => {
      await activeCall.caller(300, 2_000);
      await activeCall.caller(400);
    };
    const presents = () =>
      backend.calls
        .filter((c) => c.toolCall.name === "present_confirmation")
        .map(
          (c) =>
            c.toolCall.name === "present_confirmation" &&
            c.toolCall.args.proposal_ref,
        );
    const confirmWith = async (proposalRef: string) => {
      const w = (await activeCall.answer())!;
      expect(w).toBeDefined();
      w.message(judged("confirm", proposalRef));
      w.message(heard("我確認送出。", true));
      w.message(turnComplete);
      await activeCall.caller(1_000);
      return w;
    };
    return {
      backend,
      activeCall,
      prepare,
      speakTurn,
      presents,
      confirmWith,
      startedAt: Date.now() - activeCall.now,
    };
  };

  describe("1. quoted and interrupted consent phrases must be unclear with zero effects after retry", () => {
    it.each([
      "我確認——",
      "我確認送出——",
      "「我確認送出」",
      "“我確認送出”",
      '"我確認送出"',
      "（我確認送出）",
      "我確認送出。。。",
      "我不確定",
      "我確認送出嗎？",
    ])(
      "lowers %s to unclear with zero effects after retry",
      async (transcript) => {
        const backend = fakeApi();
        let summaryCount = 0;
        call = await startCall(backend.api, {
          synthesize: async (text) => {
            if (text === "系統摘要" && ++summaryCount === 1) {
              throw new Error("tts failed");
            }
            return speechWav(2_000);
          },
        });
        call.model = "mute";
        call.present();
        await call.caller(2_600);
        const w = (await call.answer())!;
        expect(w).toBeDefined();
        call.present();
        call.tool("respond_to_confirmation", {
          proposal_ref: GUARD_PROPOSAL,
          decision: "confirm",
        });
        await call.caller(100);
        call.judge(w, "confirm", transcript);
        await call.caller(1_000);

        expect(backend.state.effects).toBe(0);
        const responses = backend.calls.filter(
          (c) => c.toolCall.name === "respond_to_confirmation",
        );
        expect(responses.length).toBeGreaterThanOrEqual(1);
        expect(
          responses.every(
            (c) =>
              c.toolCall.name === "respond_to_confirmation" &&
              c.toolCall.args.decision === "unclear",
          ),
        ).toBe(true);
      },
    );

    it("commits normal period explicit consent once using conf_2 evidence", async () => {
      const backend = fakeApi();
      let summaryCount = 0;
      call = await startCall(backend.api, {
        synthesize: async (text) => {
          if (text === "系統摘要" && ++summaryCount === 1) {
            throw new Error("tts failed");
          }
          return speechWav(2_000);
        },
      });
      call.model = "mute";
      call.present();
      await call.caller(2_600);
      const w = (await call.answer())!;
      expect(w).toBeDefined();
      call.present();
      call.tool("respond_to_confirmation", {
        proposal_ref: GUARD_PROPOSAL,
        decision: "confirm",
      });
      await call.caller(100);
      call.judge(w, "confirm", "我確認送出。");
      await call.caller(1_000);

      expect(backend.state.effects).toBe(1);
      const confirms = backend.calls.filter(
        (c) =>
          c.toolCall.name === "respond_to_confirmation" &&
          c.toolCall.args.decision === "confirm",
      );
      expect(confirms).toHaveLength(1);
      expect(confirms[0]?.context.confirmationUtterance?.confirmationId).toBe(
        "conf_2",
      );
    });
  });

  describe("2. re-presenting same proposal after normal reject keeps pending, dedup, and barge-in cancellation", () => {
    it.each([false, true])(
      "plays at most once for same-batch dual present(A) after isolated reject (recovery=%s)",
      async (recovery) => {
        const {
          backend,
          activeCall,
          prepare,
          speakTurn,
          presents,
          confirmWith,
        } = await startR5Call(recovery);
        await prepare(1);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        const w = (await activeCall.answer())!;
        expect(w).toBeDefined();
        activeCall.judge(w, "reject", "不要");
        await activeCall.caller(500);
        await speakTurn();

        activeCall.main.message({
          toolCall: {
            functionCalls: [
              {
                id: "rej_dup_1",
                name: "present_confirmation",
                args: { proposal_ref: "prop_prep_1" },
              },
              {
                id: "rej_dup_2",
                name: "present_confirmation",
                args: { proposal_ref: "prop_prep_1" },
              },
            ],
          },
        });
        activeCall.main.message(turnComplete);
        await activeCall.caller(5_000);

        expect(presents()).toEqual(["prop_prep_1", "prop_prep_1"]);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);
        await confirmWith("prop_prep_1");
        expect(backend.state.effects).toBe(1);
        const confirms = backend.calls.filter(
          (c) =>
            c.toolCall.name === "respond_to_confirmation" &&
            c.toolCall.args.decision === "confirm",
        );
        expect(confirms).toHaveLength(1);
        expect(confirms[0]?.context.confirmationUtterance?.confirmationId).toBe(
          "conf_2",
        );
      },
    );

    it.each([false, true])(
      "dedups second present(A) while delayed re-present is in flight after main reject (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, prepare, speakTurn, presents } =
          await startR5Call(recovery, {
            onPresent: async (count) => {
              if (count === 2) {
                await new Promise((resolve) => setTimeout(resolve, 1_000));
              }
            },
          });
        await prepare(1);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        await speakTurn();
        activeCall.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_1",
          decision: "reject",
        });
        await activeCall.caller(500);
        await speakTurn();

        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(800);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(5_400);

        expect(presents()).toEqual(["prop_prep_1", "prop_prep_1"]);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);
        expect(backend.state.confirmations.has("conf_3")).toBe(false);
        expect(backend.state.confirmations.get("conf_2")).toBe(
          "awaiting_answer",
        );
      },
    );

    it.each([false, true])(
      "cancels delayed re-present on barge-in after isolated reject and does not arm conf_2 (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, prepare, speakTurn } = await startR5Call(
          recovery,
          {
            onPresent: async (count) => {
              if (count === 2) {
                await new Promise((resolve) => setTimeout(resolve, 1_000));
              }
            },
          },
        );
        await prepare(1);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        const w = (await activeCall.answer())!;
        expect(w).toBeDefined();
        activeCall.judge(w, "reject", "不要");
        await activeCall.caller(500);
        await speakTurn();

        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(100);
        await speakTurn();
        await activeCall.caller(3_000);

        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(1);
        expect(activeCall.readbacks().at(-1)).toBe("interrupted");
        expect(await activeCall.answer()).toBeUndefined();
        expect(backend.state.effects).toBe(0);
      },
    );

    it.each([false, true])(
      "control: same-batch dual present(A) without prior reject plays once (recovery=%s)",
      async (recovery) => {
        const { activeCall, prepare, presents } = await startR5Call(recovery);
        await prepare(1);
        activeCall.main.message({
          toolCall: {
            functionCalls: [
              {
                id: "ctl_dup_1",
                name: "present_confirmation",
                args: { proposal_ref: "prop_prep_1" },
              },
              {
                id: "ctl_dup_2",
                name: "present_confirmation",
                args: { proposal_ref: "prop_prep_1" },
              },
            ],
          },
        });
        activeCall.main.message(turnComplete);
        await activeCall.caller(5_000);

        expect(presents()).toEqual(["prop_prep_1"]);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(1);
      },
    );
  });

  describe("3. expired proposal A mismatched answer must not clear valid proposal B", () => {
    it.each([false, true])(
      "keeps valid B and re-asks when isolated confirm wrongly references expired A (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, prepare, speakTurn, confirmWith } =
          await startR5Call(recovery, { presentTtlMs: 6_200 });
        await prepare(1);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        await speakTurn();
        await prepare(2);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);
        const w = (await activeCall.answer())!;
        expect(w).toBeDefined();

        w.message(judged("confirm", "prop_prep_1"));
        w.message(heard("我確認送出。", true));
        w.message(turnComplete);
        await activeCall.caller(500);

        expect(backend.state.effects).toBe(0);
        expect(activeCall.spoken()).toContain("CONFIRMATION_ANSWER_DISCARDED");

        activeCall.speak(1_000);
        await activeCall.caller(1_200);
        await confirmWith("prop_prep_2");
        expect(backend.state.effects).toBe(1);
        const confirms = backend.calls.filter(
          (c) =>
            c.toolCall.name === "respond_to_confirmation" &&
            c.toolCall.args.decision === "confirm",
        );
        expect(confirms).toHaveLength(1);
        expect(confirms[0]?.context.confirmationUtterance?.confirmationId).toBe(
          "conf_2",
        );
      },
    );

    it.each([false, true])(
      "control: mismatched isolated confirm for unknown prop_other keeps valid B (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, prepare, speakTurn, confirmWith } =
          await startR5Call(recovery, { presentTtlMs: 6_200 });
        await prepare(1);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        await speakTurn();
        await prepare(2);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);
        const w = (await activeCall.answer())!;
        expect(w).toBeDefined();

        w.message(judged("confirm", "prop_other"));
        w.message(heard("我確認送出。", true));
        w.message(turnComplete);
        await activeCall.caller(500);

        expect(backend.state.effects).toBe(0);
        expect(activeCall.spoken()).toContain("CONFIRMATION_ANSWER_DISCARDED");

        activeCall.speak(1_000);
        await activeCall.caller(1_200);
        await confirmWith("prop_prep_2");
        expect(backend.state.effects).toBe(1);
      },
    );

    it.each([false, true])(
      "keeps valid B on mismatched isolated reject(expired A) and main reject(expired A) (recovery=%s)",
      async (recovery) => {
        const { backend, activeCall, prepare, speakTurn, confirmWith } =
          await startR5Call(recovery, { presentTtlMs: 6_200 });
        await prepare(1);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        await speakTurn();
        await prepare(2);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);
        const w = (await activeCall.answer())!;
        expect(w).toBeDefined();

        w.message(judged("reject", "prop_prep_1"));
        w.message(heard("不要", true));
        w.message(turnComplete);
        await activeCall.caller(500);

        expect(backend.state.effects).toBe(0);
        expect(activeCall.spoken()).toContain("CONFIRMATION_ANSWER_DISCARDED");

        activeCall.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_1",
          decision: "reject",
        });
        await activeCall.caller(300);
        expect(backend.state.effects).toBe(0);

        activeCall.speak(1_000);
        await activeCall.caller(1_200);
        await confirmWith("prop_prep_2");
        expect(backend.state.effects).toBe(1);
      },
    );

    it.each([
      { order: "A-then-B" as const, recovery: false },
      { order: "A-then-B" as const, recovery: true },
      { order: "B-then-A" as const, recovery: false },
      { order: "B-then-A" as const, recovery: true },
    ])(
      "handles interleaved batch [$order] after content change without clearing valid B (recovery=$recovery)",
      async ({ order, recovery }) => {
        const {
          backend,
          activeCall,
          prepare,
          speakTurn,
          presents,
          confirmWith,
        } = await startR5Call(recovery, { presentTtlMs: 6_200 });
        await prepare(1);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        await speakTurn();
        await prepare(2);

        const calls =
          order === "A-then-B"
            ? [
                {
                  id: "intl_1",
                  name: "present_confirmation",
                  args: { proposal_ref: "prop_prep_1" },
                },
                {
                  id: "intl_2",
                  name: "present_confirmation",
                  args: { proposal_ref: "prop_prep_2" },
                },
              ]
            : [
                {
                  id: "intl_1",
                  name: "present_confirmation",
                  args: { proposal_ref: "prop_prep_2" },
                },
                {
                  id: "intl_2",
                  name: "present_confirmation",
                  args: { proposal_ref: "prop_prep_1" },
                },
              ];
        activeCall.main.message({ toolCall: { functionCalls: calls } });
        activeCall.main.message(turnComplete);
        await activeCall.caller(2_500);

        expect(presents()).toContain("prop_prep_2");
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);
        await confirmWith("prop_prep_2");
        expect(backend.state.effects).toBe(1);
      },
    );
  });

  describe("4. unified silence budget reserves headroom for normal worker retry", () => {
    const startR5RetryCall = async (opts: {
      presentDelayMs: number;
      secondSynthDelayMs: number;
      hangSecond?: boolean;
    }) => {
      const backend = fakeApi();
      const origExec = backend.api.executeToolCall;
      backend.api.executeToolCall = async (sid, token, request, signal) => {
        if (
          request.toolCall.name === "present_confirmation" &&
          opts.presentDelayMs > 0
        ) {
          await new Promise((resolve) =>
            setTimeout(resolve, opts.presentDelayMs),
          );
          signal?.throwIfAborted();
        }
        return origExec(sid, token, request, signal);
      };
      let summaryAttempts = 0;
      call = await startCall(backend.api, {
        synthesize: async (text) => {
          if (text !== "系統摘要") return speechWav(1_500);
          if (++summaryAttempts === 1 || opts.hangSecond) {
            return new Promise<never>(() => undefined);
          }
          if (opts.secondSynthDelayMs > 0) {
            await new Promise((resolve) =>
              setTimeout(resolve, opts.secondSynthDelayMs),
            );
          }
          return speechWav(2_000);
        },
      });
      call.model = "mute";
      return { backend, activeCall: call, startedAt: Date.now() - call.now };
    };

    it.each([
      // R5 counterexamples (positive remaining budget too small for retry)
      { pre: 12_000, d: 700, s: 0 },
      { pre: 12_500, d: 400, s: 0 },
      { pre: 12_000, d: 300, s: 700 },
      { pre: 12_000, d: 0, s: 1_500 },
      // Controls
      { pre: 12_000, d: 1_000, s: 0 },
      { pre: 12_000, d: 1_000, s: 700 },
      { pre: 12_000, d: 300, s: 0 },
      { pre: 9_000, d: 300, s: 700 },
    ])(
      "completes retry without handoff within 23500ms first voice (pre=$pre, d=$d, s=$s)",
      async ({ pre, d, s }) => {
        const { backend, activeCall, startedAt } = await startR5RetryCall({
          presentDelayMs: d,
          secondSynthDelayMs: s,
        });
        await activeCall.caller(pre);
        activeCall.present();
        await activeCall.caller(13_500);

        expect(activeCall.readbacks()).toEqual(["completed"]);
        expect(
          backend.calls.some((c) => c.toolCall.name === "request_handoff"),
        ).toBe(false);
        expect(activeCall.asterisk.voice.length).toBeGreaterThan(0);
        const firstVoicedAt = activeCall.asterisk.voice[0]![0] - startedAt;
        expect(firstVoicedAt).toBeLessThanOrEqual(23_500);
        expect(
          activeCall.silences(0, firstVoicedAt)[0] ?? 0,
        ).toBeLessThanOrEqual(23_500);

        const w = (await activeCall.answer())!;
        expect(w).toBeDefined();
        activeCall.judge(w, "confirm", "我確認送出。");
        await activeCall.caller(1_000);
        expect(backend.state.effects).toBe(1);
        const confirms = backend.calls.filter(
          (c) =>
            c.toolCall.name === "respond_to_confirmation" &&
            c.toolCall.args.decision === "confirm",
        );
        expect(confirms).toHaveLength(1);
        expect(confirms[0]?.context.confirmationUtterance?.confirmationId).toBe(
          "conf_2",
        );
      },
    );

    it("hands over within 23500ms when second summary attempt genuinely hangs", async () => {
      const { backend, activeCall, startedAt } = await startR5RetryCall({
        presentDelayMs: 700,
        secondSynthDelayMs: 0,
        hangSecond: true,
      });
      await activeCall.caller(12_000);
      activeCall.present();
      await activeCall.caller(21_000);

      expect(activeCall.readbacks()).toEqual([]);
      expect(backend.state.mode).toBe("handoff_wait");
      expect(
        backend.calls.some((c) => c.toolCall.name === "request_handoff"),
      ).toBe(true);
      expect(activeCall.asterisk.voice.length).toBeGreaterThan(0);
      const firstVoicedAt = activeCall.asterisk.voice[0]![0] - startedAt;
      expect(firstVoicedAt).toBeLessThanOrEqual(23_500);
      expect(activeCall.silences(0, firstVoicedAt)[0] ?? 0).toBeLessThanOrEqual(
        23_500,
      );
    });

    it("preserves normal 10s readback without handoff", async () => {
      const backend = fakeApi();
      call = await startCall(backend.api, {
        synthesize: async () => speechWav(10_000),
      });
      call.model = "mute";
      await call.caller(12_000);
      call.present();
      await call.caller(15_000);

      expect(call.readbacks()).toEqual(["completed"]);
      expect(
        backend.calls.some((c) => c.toolCall.name === "request_handoff"),
      ).toBe(false);
    });
  });
});

describe("VOICE-GEMINI-PRESENT-CONFIRM-GATE-20261226 Codex2 R6 counterexample regressions", () => {
  let call: Call | undefined;
  beforeEach(() => {
    call = undefined;
    useCallClock();
  });
  afterEach(() => {
    call?.close();
    call = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe("1. normal retry budget is re-evaluated after prompt change and after read-tool queueing", () => {
    const startR6RetryCall = async (opts: {
      recovery: boolean;
      firstMode: "throw" | "empty" | "hang";
      presentDelayMs: number;
      secondSynthDelayMs: number;
      queryDelayMs?: number;
      hangSecond?: boolean;
      throwSecond?: boolean;
    }) => {
      const backend = fakeApi();
      const origExec = backend.api.executeToolCall;
      backend.api.executeToolCall = async (sid, token, request, signal) => {
        if (
          request.toolCall.name === "present_confirmation" &&
          opts.presentDelayMs > 0
        ) {
          await new Promise((resolve) =>
            setTimeout(resolve, opts.presentDelayMs),
          );
          signal?.throwIfAborted();
        }
        if (
          request.toolCall.name === "search_service_knowledge" &&
          opts.queryDelayMs &&
          opts.queryDelayMs > 0
        ) {
          await new Promise((resolve) =>
            setTimeout(resolve, opts.queryDelayMs),
          );
          signal?.throwIfAborted();
        }
        return origExec(sid, token, request, signal);
      };
      let summaryAttempts = 0;
      call = await startCall(backend.api, {
        recovery: opts.recovery,
        synthesize: async (text) => {
          if (text !== "系統摘要") return speechWav(1_500);
          if (++summaryAttempts === 1) {
            if (opts.firstMode === "throw") throw new Error("tts failed");
            if (opts.firstMode === "empty") return new Uint8Array();
            return new Promise<never>(() => undefined);
          }
          if (opts.throwSecond) throw new Error("tts failed second");
          if (opts.hangSecond) return new Promise<never>(() => undefined);
          if (opts.secondSynthDelayMs > 0) {
            await new Promise((resolve) =>
              setTimeout(resolve, opts.secondSynthDelayMs),
            );
          }
          return speechWav(2_000);
        },
      });
      call.model = "mute";
      return { backend, activeCall: call, startedAt: Date.now() - call.now };
    };

    const assertCommittedOnceWithConf2 = async (
      backend: ReturnType<typeof fakeApi>,
      activeCall: Call,
      startedAt: number,
    ) => {
      expect(activeCall.readbacks()).toEqual(["completed"]);
      expect(
        backend.calls.some((c) => c.toolCall.name === "request_handoff"),
      ).toBe(false);
      expect(activeCall.asterisk.voice.length).toBeGreaterThan(0);
      const firstVoicedAt = activeCall.asterisk.voice[0]![0] - startedAt;
      expect(firstVoicedAt).toBeLessThanOrEqual(23_500);
      expect(activeCall.silences(0, firstVoicedAt)[0] ?? 0).toBeLessThanOrEqual(
        23_500,
      );
      const w = (await activeCall.answer())!;
      expect(w).toBeDefined();
      activeCall.judge(w, "confirm", "我確認送出。");
      await activeCall.caller(1_000);
      expect(backend.state.effects).toBe(1);
      const confirms = backend.calls.filter(
        (c) =>
          c.toolCall.name === "respond_to_confirmation" &&
          c.toolCall.args.decision === "confirm",
      );
      expect(confirms).toHaveLength(1);
      expect(confirms[0]?.context.confirmationUtterance?.confirmationId).toBe(
        "conf_2",
      );
    };

    describe.each([false, true])("recovery=%s", (recovery) => {
      it.each([
        { firstMode: "throw" as const, pre: 8_100 },
        { firstMode: "empty" as const, pre: 8_100 },
        { firstMode: "throw" as const, pre: 7_700 },
        { firstMode: "throw" as const, pre: 11_000 },
      ])(
        "1a: completes fast-fail retry without handoff (firstMode=$firstMode, pre=$pre)",
        async ({ firstMode, pre }) => {
          const { backend, activeCall, startedAt } = await startR6RetryCall({
            recovery,
            firstMode,
            presentDelayMs: 0,
            secondSynthDelayMs: 2_500,
          });
          await activeCall.caller(pre);
          activeCall.present();
          await activeCall.caller(12_500);
          await assertCommittedOnceWithConf2(backend, activeCall, startedAt);
        },
      );

      it.each(["hang", "throw"] as const)(
        "1a safety: hands over within 23500ms when second summary %s after fast-fail retry",
        async (secondFailure) => {
          const { backend, activeCall, startedAt } = await startR6RetryCall({
            recovery,
            firstMode: "throw",
            presentDelayMs: 0,
            secondSynthDelayMs: 0,
            hangSecond: secondFailure === "hang",
            throwSecond: secondFailure === "throw",
          });
          await activeCall.caller(8_100);
          activeCall.present();
          await activeCall.caller(18_000);
          expect(activeCall.readbacks()).toEqual([]);
          expect(backend.state.mode).toBe("handoff_wait");
          expect(
            backend.calls.some((c) => c.toolCall.name === "request_handoff"),
          ).toBe(true);
          expect(backend.state.effects).toBe(0);
          expect(activeCall.asterisk.voice.length).toBeGreaterThan(0);
          const firstVoicedAt = activeCall.asterisk.voice[0]![0] - startedAt;
          expect(firstVoicedAt).toBeLessThanOrEqual(23_500);
        },
      );

      it("1a safety: caller barge-in during retry hold notice cancels retry cleanly", async () => {
        const { backend, activeCall } = await startR6RetryCall({
          recovery,
          firstMode: "throw",
          presentDelayMs: 0,
          secondSynthDelayMs: 2_500,
        });
        await activeCall.caller(8_100);
        activeCall.present();
        await activeCall.caller(500);
        await activeCall.caller(300, 2_000);
        await activeCall.caller(6_000);
        expect(activeCall.readbacks().every((r) => r === "interrupted")).toBe(
          true,
        );
        expect(backend.state.effects).toBe(0);
        expect(backend.state.confirmations.has("conf_2")).toBe(false);
      });

      it.each([
        { queryDelayMs: 5_000, d: 300, s: 2_000, expectHold: true },
        { queryDelayMs: 4_000, d: 300, s: 2_000, expectHold: false },
        { queryDelayMs: 5_000, d: 1_000, s: 1_500, expectHold: true },
      ])(
        "1b: completes retry queued behind read tool (query=$queryDelayMs, d=$d, s=$s)",
        async ({ queryDelayMs, d, s, expectHold }) => {
          const { backend, activeCall, startedAt } = await startR6RetryCall({
            recovery,
            firstMode: "hang",
            presentDelayMs: d,
            secondSynthDelayMs: s,
            queryDelayMs,
          });
          await activeCall.caller(5_200);
          activeCall.present();
          await activeCall.caller(5_600);
          activeCall.tool("search_service_knowledge", { query: "help" });
          await activeCall.caller(12_000);
          if (expectHold) {
            expect(
              activeCall.syntheses.some((entry) =>
                entry.text.includes("請稍候"),
              ),
            ).toBe(true);
          }
          await assertCommittedOnceWithConf2(backend, activeCall, startedAt);
        },
      );

      it("1b safety: caller barge-in while retry waits behind read tool cancels retry", async () => {
        const { backend, activeCall } = await startR6RetryCall({
          recovery,
          firstMode: "hang",
          presentDelayMs: 300,
          secondSynthDelayMs: 2_000,
          queryDelayMs: 5_000,
        });
        await activeCall.caller(5_200);
        activeCall.present();
        await activeCall.caller(5_600);
        activeCall.tool("search_service_knowledge", { query: "help" });
        await activeCall.caller(2_000);
        await activeCall.caller(300, 2_000);
        await activeCall.caller(10_000);
        expect(activeCall.readbacks().every((r) => r === "interrupted")).toBe(
          true,
        );
        expect(backend.state.effects).toBe(0);
        expect(backend.state.confirmations.has("conf_2")).toBe(false);
      });

      it("1b safety: genuine second hang after post-queue hold notice hands over within 23500ms", async () => {
        const { backend, activeCall, startedAt } = await startR6RetryCall({
          recovery,
          firstMode: "hang",
          presentDelayMs: 300,
          secondSynthDelayMs: 0,
          queryDelayMs: 5_000,
          hangSecond: true,
        });
        await activeCall.caller(5_200);
        activeCall.present();
        await activeCall.caller(5_600);
        activeCall.tool("search_service_knowledge", { query: "help" });
        await activeCall.caller(16_000);
        expect(activeCall.readbacks()).toEqual([]);
        expect(backend.state.mode).toBe("handoff_wait");
        expect(
          backend.calls.some((c) => c.toolCall.name === "request_handoff"),
        ).toBe(true);
        expect(backend.state.effects).toBe(0);
        expect(activeCall.asterisk.voice.length).toBeGreaterThan(0);
        const firstVoicedAt = activeCall.asterisk.voice[0]![0] - startedAt;
        expect(firstVoicedAt).toBeLessThanOrEqual(23_500);
      });
    });
  });

  describe("2. rebook paired proposals keep pending/dedup/barge-in and abandoned replacements stay invalidated", () => {
    const REBOOK_TASK = "task_rebook_1";
    const NEW_REF = "prop_rebook_new";
    const NEW_REF_2 = "prop_rebook_new_2";
    const CANCEL_REF = "prop_rebook_cancel";
    const OTHER_REF = "prop_after_abandon";

    const makeRebookApi = (opts?: {
      onPresent?: (
        ref: string,
        count: number,
        signal: AbortSignal | undefined,
      ) => Promise<void> | void;
    }) => {
      const backend = fakeApi();
      const proposals = new Map<
        string,
        {
          taskRef: string;
          operationRef: string;
          effect: "create_booking" | "cancel_booking";
          status: "prepared" | "consumed" | "invalidated";
          replacementProposalRef?: string;
        }
      >();
      let presentCount = 0;
      let newPrepareCount = 0;
      let cancelConfirmed = false;
      const origExec = backend.api.executeToolCall;
      backend.api.executeToolCall = async (sid, token, request, signal) => {
        const { toolCall, trustedContext } = request;
        if (toolCall.name === "prepare_booking") {
          backend.calls.push({
            at: Date.now(),
            toolCall,
            context: trustedContext,
          });
          const taskRef =
            typeof toolCall.args.task_ref === "string"
              ? toolCall.args.task_ref
              : REBOOK_TASK;
          if (taskRef === REBOOK_TASK) {
            const n = ++newPrepareCount;
            const ref = n === 1 ? NEW_REF : NEW_REF_2;
            const opRef = n === 1 ? "op_new" : "op_new_2";
            if (n > 1) {
              const prev = proposals.get(NEW_REF);
              if (prev) prev.status = "invalidated";
            }
            proposals.set(ref, {
              taskRef: REBOOK_TASK,
              operationRef: opRef,
              effect: "create_booking",
              status: "prepared",
            });
            return {
              tool: "prepare_booking",
              outcome: "ok",
              correlation_ref: trustedContext.executionRef,
              data: {
                task_ref: REBOOK_TASK,
                operation_ref: opRef,
                proposal_ref: ref,
                effect: "create_booking",
              },
              suggested_next_actions: ["prepare_booking_cancellation"],
            };
          }
          proposals.set(OTHER_REF, {
            taskRef,
            operationRef: "op_other",
            effect: "create_booking",
            status: "prepared",
          });
          return {
            tool: "prepare_booking",
            outcome: "ok",
            correlation_ref: trustedContext.executionRef,
            data: {
              task_ref: taskRef,
              operation_ref: "op_other",
              proposal_ref: OTHER_REF,
              effect: "create_booking",
            },
            suggested_next_actions: ["present_confirmation"],
          };
        }
        if (toolCall.name === "prepare_booking_cancellation") {
          backend.calls.push({
            at: Date.now(),
            toolCall,
            context: trustedContext,
          });
          proposals.set(CANCEL_REF, {
            taskRef: REBOOK_TASK,
            operationRef: "op_cancel",
            effect: "cancel_booking",
            status: "prepared",
            replacementProposalRef: NEW_REF,
          });
          return {
            tool: "prepare_booking_cancellation",
            outcome: "ok",
            correlation_ref: trustedContext.executionRef,
            data: {
              task_ref: REBOOK_TASK,
              operation_ref: "op_cancel",
              proposal_ref: CANCEL_REF,
              effect: "cancel_booking",
              booking_ref: "original",
              replacement_proposal_ref: NEW_REF,
              authoritative_readback: "系統摘要",
            },
            suggested_next_actions: ["present_confirmation"],
          };
        }
        if (toolCall.name === "present_confirmation") {
          const ref = toolCall.args.proposal_ref;
          const rec = proposals.get(ref);
          await opts?.onPresent?.(ref, ++presentCount, signal);
          signal?.throwIfAborted();
          if (rec?.status === "invalidated" || rec?.status === "consumed") {
            backend.calls.push({
              at: Date.now(),
              toolCall,
              context: trustedContext,
            });
            return {
              tool: "present_confirmation",
              outcome: "rejected",
              error_code: "PROPOSAL_EXPIRED",
              error_message: "Proposal is no longer valid.",
              data: { proposal_ref: ref, revalidation_required: true },
              correlation_ref: trustedContext.executionRef,
            };
          }
          return origExec(sid, token, request, signal);
        }
        if (toolCall.name === "respond_to_confirmation") {
          const { proposal_ref, decision } = toolCall.args;
          const rec = proposals.get(proposal_ref);
          if (decision === "confirm" && rec?.effect === "cancel_booking") {
            const res = await origExec(sid, token, request, signal);
            if (res.outcome === "ok") {
              rec.status = "consumed";
              cancelConfirmed = true;
              return {
                ...res,
                data: {
                  ...res.data,
                  effect: "cancel_booking",
                  booking_ref: "original",
                  operation_ref: "op_cancel",
                  replacement_proposal_ref: NEW_REF,
                  replacement_operation_ref: "op_new",
                  replacement_status: "awaiting_separate_confirmation",
                  status: "cancelled",
                  receipt_status: "succeeded",
                },
              };
            }
            return res;
          }
          if (
            decision === "reject" &&
            cancelConfirmed &&
            proposal_ref === NEW_REF &&
            rec
          ) {
            const res = await origExec(sid, token, request, signal);
            if (res.outcome === "ok") {
              rec.status = "invalidated";
              return {
                ...res,
                data: {
                  decision_status: "rejected",
                  proposal_ref: NEW_REF,
                  confirmation_id: [...backend.state.confirmations.keys()].at(
                    -1,
                  ),
                  operation_ref: "op_new",
                  cancellation_operation_ref: "op_cancel",
                  original_booking_ref: "original",
                  original_status: "cancelled",
                  submitted: false,
                  effect: "create_booking",
                  receipt_status: "rejected",
                },
                suggested_next_actions: [
                  "get_operation_status",
                  "request_handoff",
                ],
              };
            }
            return res;
          }
        }
        return origExec(sid, token, request, signal);
      };
      return backend;
    };

    const startRebookCall = async (opts?: {
      onPresent?: (
        ref: string,
        count: number,
        signal: AbortSignal | undefined,
      ) => Promise<void> | void;
    }) => {
      const backend = makeRebookApi(
        opts?.onPresent !== undefined ? { onPresent: opts.onPresent } : {},
      );
      call = await startCall(backend.api, {
        recovery: false,
        proposalRef: CANCEL_REF,
        synthesize: async () => speechWav(2_000),
      });
      call.model = "mute";
      const activeCall = call;
      const presents = () =>
        backend.calls
          .filter((c) => c.toolCall.name === "present_confirmation")
          .map(
            (c) =>
              c.toolCall.name === "present_confirmation" &&
              c.toolCall.args.proposal_ref,
          );
      const speakTurn = async () => {
        await activeCall.caller(300, 2_000);
        await activeCall.caller(400);
      };
      const judgeRef = (
        w: Pick<NonNullable<Awaited<ReturnType<Call["answer"]>>>, "message">,
        decision: "confirm" | "reject" | "correct" | "unclear",
        proposalRef: string,
        text: string,
      ) => {
        w.message(judged(decision, proposalRef));
        w.message(heard(text, true));
        w.message(turnComplete);
      };
      const preparePairAndCancel = async () => {
        await unlockImmediateBookingCall(activeCall);
        activeCall.tool("prepare_booking", {
          task_ref: REBOOK_TASK,
          passenger_count: 3,
          product_preference: "taxi_realtime",
          timing: { mode: "on_demand" },
          pickup_location_ref: "pickup",
          dropoff_location_ref: "dropoff",
        });
        await activeCall.caller(200);
        activeCall.tool("prepare_booking_cancellation", {
          booking_ref: "original",
          task_ref: REBOOK_TASK,
        });
        await activeCall.caller(200);
        activeCall.tool("present_confirmation", { proposal_ref: CANCEL_REF });
        await activeCall.caller(2_500);
        const w = (await activeCall.answer())!;
        expect(w).toBeDefined();
        judgeRef(w, "confirm", CANCEL_REF, "我確認送出。");
        await activeCall.caller(1_000);
        expect(backend.state.effects).toBe(1);
      };
      return {
        backend,
        activeCall,
        presents,
        speakTurn,
        judgeRef,
        preparePairAndCancel,
      };
    };

    it("2a: deduplicates same-batch dual present(A) after cancelling paired B", async () => {
      const { backend, activeCall, presents, judgeRef, preparePairAndCancel } =
        await startRebookCall();
      await preparePairAndCancel();

      activeCall.main.message({
        toolCall: {
          functionCalls: [
            {
              id: "rebook_a_1",
              name: "present_confirmation",
              args: { proposal_ref: NEW_REF },
            },
            {
              id: "rebook_a_2",
              name: "present_confirmation",
              args: { proposal_ref: NEW_REF },
            },
          ],
        },
      });
      activeCall.main.message(turnComplete);
      await activeCall.caller(6_000);

      expect(presents()).toEqual([CANCEL_REF, NEW_REF]);
      expect(activeCall.readbacks()).toEqual(["completed", "completed"]);

      const w = (await activeCall.answer())!;
      expect(w).toBeDefined();
      judgeRef(w, "confirm", NEW_REF, "我確認送出。");
      await activeCall.caller(1_000);
      expect(backend.state.effects).toBe(2);
      const confirms = backend.calls.filter(
        (c) =>
          c.toolCall.name === "respond_to_confirmation" &&
          c.toolCall.args.decision === "confirm",
      );
      expect(
        confirms.at(-1)?.context.confirmationUtterance?.confirmationId,
      ).toBe("conf_2");
    });

    it("2b: deduplicates staggered present(A) while first A reply is delayed 1000ms", async () => {
      const { backend, activeCall, presents, judgeRef, preparePairAndCancel } =
        await startRebookCall({
          onPresent: async (ref, count) => {
            if (ref === NEW_REF && count === 2) {
              await new Promise((resolve) => setTimeout(resolve, 1_000));
            }
          },
        });
      await preparePairAndCancel();

      activeCall.tool("present_confirmation", { proposal_ref: NEW_REF });
      await activeCall.caller(800);
      activeCall.tool("present_confirmation", { proposal_ref: NEW_REF });
      await activeCall.caller(6_000);

      expect(presents()).toEqual([CANCEL_REF, NEW_REF]);
      expect(activeCall.readbacks()).toEqual(["completed", "completed"]);

      const w = (await activeCall.answer())!;
      expect(w).toBeDefined();
      judgeRef(w, "confirm", NEW_REF, "我確認送出。");
      await activeCall.caller(1_000);
      expect(backend.state.effects).toBe(2);
      const confirms = backend.calls.filter(
        (c) =>
          c.toolCall.name === "respond_to_confirmation" &&
          c.toolCall.args.decision === "confirm",
      );
      expect(
        confirms.at(-1)?.context.confirmationUtterance?.confirmationId,
      ).toBe("conf_2");
    });

    it("2c: caller barge-in during delayed first present(A) cancels A readback cleanly", async () => {
      const { backend, activeCall, preparePairAndCancel } =
        await startRebookCall({
          onPresent: async (ref, count) => {
            if (ref === NEW_REF && count === 2) {
              await new Promise((resolve) => setTimeout(resolve, 1_000));
            }
          },
        });
      await preparePairAndCancel();

      activeCall.tool("present_confirmation", { proposal_ref: NEW_REF });
      await activeCall.caller(500);
      await activeCall.caller(300, 2_000);
      await activeCall.caller(4_000);

      expect(
        activeCall.readbacks().filter((r) => r === "completed"),
      ).toHaveLength(1);
      expect(activeCall.readbacks().at(-1)).toBe("interrupted");
      expect(backend.state.confirmations.get("conf_2")).not.toBe(
        "awaiting_answer",
      );
      expect(await activeCall.answer()).toBeUndefined();
      expect(backend.state.effects).toBe(1);
    });

    it("2d: rejecting A after cancel returns spread submitted=false and invalidates A without harming new C", async () => {
      const {
        backend,
        activeCall,
        presents,
        speakTurn,
        judgeRef,
        preparePairAndCancel,
      } = await startRebookCall();
      await preparePairAndCancel();

      activeCall.tool("present_confirmation", { proposal_ref: NEW_REF });
      await activeCall.caller(2_500);
      const wA = (await activeCall.answer())!;
      expect(wA).toBeDefined();
      judgeRef(wA, "reject", NEW_REF, "不要");
      await activeCall.caller(500);
      await speakTurn();

      // New independent proposal C stays intact even if same batch starts with abandoned A.
      await unlockImmediateBookingCall(activeCall);
      activeCall.tool("prepare_booking", {
        task_ref: "task_other_1",
        passenger_count: 1,
        timing: { mode: "on_demand" },
        pickup_location_ref: "pickup_other",
        dropoff_location_ref: "dropoff_other",
      });
      await activeCall.caller(200);
      activeCall.main.message({
        toolCall: {
          functionCalls: [
            {
              id: "stale_rebook_a",
              name: "present_confirmation",
              args: { proposal_ref: NEW_REF },
            },
            {
              id: "fresh_other_c",
              name: "present_confirmation",
              args: { proposal_ref: OTHER_REF },
            },
          ],
        },
      });
      activeCall.main.message(turnComplete);
      await activeCall.caller(3_500);

      expect(
        activeCall.readbacks().filter((r) => r === "completed"),
      ).toHaveLength(3);
      const wC = (await activeCall.answer())!;
      expect(wC).toBeDefined();
      judgeRef(wC, "confirm", OTHER_REF, "我確認送出。");
      await activeCall.caller(1_000);

      expect(
        presents().filter((r) => r === NEW_REF).length,
      ).toBeLessThanOrEqual(2);
      expect(presents()).toContain(OTHER_REF);
      expect(backend.state.effects).toBe(2);
      const confirms = backend.calls.filter(
        (c) =>
          c.toolCall.name === "respond_to_confirmation" &&
          c.toolCall.args.decision === "confirm",
      );
      expect(
        confirms.at(-1)?.context.confirmationUtterance?.confirmationId,
      ).toBe("conf_3");
    });

    it("2e: controls - single present(A) works and true superseding on same task_ref invalidates old A", async () => {
      const { backend, activeCall, judgeRef, preparePairAndCancel } =
        await startRebookCall();
      await preparePairAndCancel();

      // A2 on same task_rebook_1 without replacement_proposal_ref supersedes A.
      await unlockImmediateBookingCall(activeCall);
      activeCall.tool("prepare_booking", {
        task_ref: REBOOK_TASK,
        passenger_count: 4,
        product_preference: "taxi_realtime",
        timing: { mode: "on_demand" },
        pickup_location_ref: "pickup",
        dropoff_location_ref: "dropoff",
      });
      await activeCall.caller(200);
      activeCall.main.message({
        toolCall: {
          functionCalls: [
            {
              id: "superseded_a",
              name: "present_confirmation",
              args: { proposal_ref: NEW_REF },
            },
            {
              id: "fresh_a2",
              name: "present_confirmation",
              args: { proposal_ref: NEW_REF_2 },
            },
          ],
        },
      });
      activeCall.main.message(turnComplete);
      await activeCall.caller(3_500);

      expect(
        activeCall.readbacks().filter((r) => r === "completed"),
      ).toHaveLength(2);
      const w = (await activeCall.answer())!;
      expect(w).toBeDefined();
      judgeRef(w, "confirm", NEW_REF_2, "我確認送出。");
      await activeCall.caller(1_000);
      expect(backend.state.effects).toBe(2);
      const confirms = backend.calls.filter(
        (c) =>
          c.toolCall.name === "respond_to_confirmation" &&
          c.toolCall.args.decision === "confirm",
      );
      expect(
        confirms.at(-1)?.context.confirmationUtterance?.confirmationId,
      ).toBe("conf_2");
    });
  });
});

describe("VOICE-GEMINI-PRESENT-CONFIRM-GATE-20261226 Codex2 R7 counterexample regressions", () => {
  let call: Call | undefined;
  beforeEach(() => {
    call = undefined;
    useCallClock();
  });
  afterEach(() => {
    call?.close();
    call = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const makeR7BookingApi = (opts?: {
    presentTtlMs?: number;
    onPresent?: (
      count: number,
      signal: AbortSignal | undefined,
    ) => Promise<void> | void;
    onRespond?: (
      decision: string,
      proposalRef: string,
      count: number,
    ) => Promise<void> | void;
  }) => {
    const backend = fakeApi();
    let prepSeq = 0;
    let presentSeq = 0;
    let respondSeq = 0;
    let snapSeq = 0;
    const activeByTask = new Map<string, string>();
    const proposalExpiryMs = new Map<string, number>();
    const retiredProposals = new Set<string>();
    let latestSnapshot: Record<string, unknown> | undefined;
    const origGetRestoration = backend.api.getDialogueSnapshotRestoration;
    backend.api.getDialogueSnapshotRestoration = async (...args) => {
      const res = await origGetRestoration(...args);
      if (!latestSnapshot && res.snapshot) {
        latestSnapshot = res.snapshot as unknown as Record<string, unknown>;
      }
      return {
        session: res.session,
        snapshot: (latestSnapshot ?? res.snapshot) as typeof res.snapshot,
      };
    };
    backend.api.persistDialogueSnapshot = async (_sid, _token, input) => {
      latestSnapshot = {
        voiceSessionId: "silent-session",
        snapshotId: `snap_${++snapSeq}`,
        sessionVersion: input.expectedSessionVersion,
        inputEpoch: input.inputEpoch,
        mediaEpoch: input.mediaEpoch,
        turnId: input.turnId,
        createdAt: new Date().toISOString(),
        retentionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        content: input.content,
      };
      return {
        snapshot:
          latestSnapshot as unknown as PersistDialogueSnapshotResult["snapshot"],
        deduped: false,
      };
    };
    const origExecute = backend.api.executeToolCall;
    backend.api.executeToolCall = async (sid, token, request, signal) => {
      const { toolCall, trustedContext } = request;
      if (toolCall.name === "prepare_booking") {
        const taskRef = toolCall.args.task_ref ?? "task_1";
        const count = ++prepSeq;
        const prev = activeByTask.get(taskRef);
        if (prev) retiredProposals.add(prev);
        const proposalRef = `prop_prep_${count}`;
        activeByTask.set(taskRef, proposalRef);
        backend.calls.push({
          at: Date.now(),
          toolCall,
          context: trustedContext,
        });
        return {
          tool: "prepare_booking",
          outcome: "ok",
          correlation_ref: trustedContext.executionRef,
          data: {
            task_ref: taskRef,
            operation_ref: `op_book_${taskRef}`,
            proposal_ref: proposalRef,
            effect: "create_booking",
          },
        };
      }
      if (toolCall.name === "present_confirmation") {
        await opts?.onPresent?.(++presentSeq, signal);
        signal?.throwIfAborted();
      }
      if (toolCall.name === "respond_to_confirmation") {
        await opts?.onRespond?.(
          toolCall.args.decision,
          toolCall.args.proposal_ref,
          ++respondSeq,
        );
        signal?.throwIfAborted();
      }
      const expiresAt =
        "proposal_ref" in toolCall.args
          ? proposalExpiryMs.get(toolCall.args.proposal_ref)
          : undefined;
      const isExpired = expiresAt !== undefined && Date.now() >= expiresAt;
      if (
        (toolCall.name === "present_confirmation" ||
          toolCall.name === "respond_to_confirmation") &&
        (retiredProposals.has(toolCall.args.proposal_ref) || isExpired)
      ) {
        backend.calls.push({
          at: Date.now(),
          toolCall,
          context: trustedContext,
        });
        return {
          tool: toolCall.name,
          outcome: "rejected",
          error_code: "PROPOSAL_EXPIRED",
          error_message:
            "Proposal expired or was superseded; re-prepare before confirming.",
          data: {
            proposal_ref: toolCall.args.proposal_ref,
            revalidation_required: true,
          },
          correlation_ref: trustedContext.executionRef,
        };
      }
      const res = await origExecute(sid, token, request, signal);
      if (
        toolCall.name === "present_confirmation" &&
        res.outcome === "ok" &&
        opts?.presentTtlMs !== undefined
      ) {
        const exp = Date.now() + opts.presentTtlMs;
        proposalExpiryMs.set(toolCall.args.proposal_ref, exp);
        return {
          ...res,
          data: {
            ...res.data,
            expires_at: new Date(exp).toISOString(),
          },
        };
      }
      return res;
    };
    return backend;
  };

  const startR7Call = async (
    recovery: boolean,
    opts?: {
      presentTtlMs?: number;
      onPresent?: (
        count: number,
        signal: AbortSignal | undefined,
      ) => Promise<void> | void;
      onRespond?: (
        decision: string,
        proposalRef: string,
        count: number,
      ) => Promise<void> | void;
      synthesize?: (text: string, count: number) => Promise<Uint8Array>;
    },
  ) => {
    let synthCount = 0;
    const synthTexts: string[] = [];
    const backend = makeR7BookingApi({
      ...(opts?.presentTtlMs !== undefined
        ? { presentTtlMs: opts.presentTtlMs }
        : {}),
      ...(opts?.onPresent !== undefined ? { onPresent: opts.onPresent } : {}),
      ...(opts?.onRespond !== undefined ? { onRespond: opts.onRespond } : {}),
    });
    call = await startCall(backend.api, {
      recovery,
      proposalRef: "prop_prep_1",
      synthesize: async (text) => {
        synthTexts.push(text);
        const count = ++synthCount;
        return opts?.synthesize
          ? opts.synthesize(text, count)
          : speechWav(2_000);
      },
    });
    call.model = "mute";
    const activeCall = call;
    const prepare = async (
      passengerCount: number,
      taskRef = "task_1",
      unlock = true,
      timing:
        | { mode: "on_demand" }
        | { mode: "scheduled"; pickup_at: string; time_zone: string } = {
        mode: "on_demand",
      },
    ) => {
      if (unlock && timing.mode === "on_demand") {
        await unlockImmediateBookingCall(activeCall);
      }
      activeCall.tool("prepare_booking", {
        task_ref: taskRef,
        pickup_location_ref: "loc-1",
        dropoff_location_ref: "loc-2",
        timing,
        passenger_count: passengerCount,
      });
      await activeCall.caller(200);
    };
    const speakTurn = async () => {
      await activeCall.caller(300, 2_000);
      await activeCall.caller(400);
    };
    const presents = () =>
      backend.calls
        .filter((c) => c.toolCall.name === "present_confirmation")
        .map(
          (c) =>
            c.toolCall.name === "present_confirmation" &&
            c.toolCall.args.proposal_ref,
        );
    const summarySyntheses = () =>
      synthTexts.filter((t) => t === "系統摘要").length;
    const confirmWith = async (proposalRef: string) => {
      const w = (await activeCall.answer())!;
      expect(w).toBeDefined();
      w.message(judged("confirm", proposalRef));
      w.message(heard("我確認送出。", true));
      w.message(turnComplete);
      await activeCall.caller(1_000);
      return w;
    };
    return {
      backend,
      activeCall,
      prepare,
      speakTurn,
      presents,
      summarySyntheses,
      confirmWith,
    };
  };

  describe.each([false, true])("recovery=%s", (recovery) => {
    describe("1. duplicate present(A) during active playback or worker retry with queued reject(A)", () => {
      it("1a: blocks staggered present(A) queued behind main reject(A) during playback", async () => {
        const { backend, activeCall, prepare, presents, summarySyntheses } =
          await startR7Call(recovery);
        await prepare(1);
        activeCall.present();
        await activeCall.caller(500);
        activeCall.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_1",
          decision: "reject",
        });
        await activeCall.caller(800);
        activeCall.present();
        await activeCall.caller(4_800);

        expect(presents()).toEqual(["prop_prep_1"]);
        expect(summarySyntheses()).toBe(1);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(1);
        expect(backend.state.confirmations.get("conf_1")).toBe("invalidated");
        expect(backend.state.confirmations.has("conf_2")).toBe(false);
        expect(backend.state.effects).toBe(0);
      });

      it("1b: blocks same-batch [reject(A), present(A)] during playback", async () => {
        const { backend, activeCall, prepare, presents, summarySyntheses } =
          await startR7Call(recovery);
        await prepare(1);
        activeCall.present();
        await activeCall.caller(500);
        activeCall.main.message({
          toolCall: {
            functionCalls: [
              {
                id: "r7_batch_rej_1",
                name: "respond_to_confirmation",
                args: { proposal_ref: "prop_prep_1", decision: "reject" },
              },
              {
                id: "r7_batch_pres_1",
                name: "present_confirmation",
                args: { proposal_ref: "prop_prep_1" },
              },
            ],
          },
        });
        activeCall.main.message(turnComplete);
        await activeCall.caller(4_800);

        expect(presents()).toEqual(["prop_prep_1"]);
        expect(summarySyntheses()).toBe(1);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(1);
        expect(backend.state.confirmations.get("conf_1")).toBe("invalidated");
        expect(backend.state.confirmations.has("conf_2")).toBe(false);
        expect(backend.state.effects).toBe(0);
      });

      it("1c: does not chain multiple replays on repeated [reject(A), present(A)] bursts", async () => {
        const { backend, activeCall, prepare, presents, summarySyntheses } =
          await startR7Call(recovery);
        await prepare(1);
        activeCall.present();
        for (let i = 1; i <= 3; i++) {
          await activeCall.caller(500);
          activeCall.main.message({
            toolCall: {
              functionCalls: [
                {
                  id: `r7_chain_rej_${i}`,
                  name: "respond_to_confirmation",
                  args: { proposal_ref: "prop_prep_1", decision: "reject" },
                },
                {
                  id: `r7_chain_pres_${i}`,
                  name: "present_confirmation",
                  args: { proposal_ref: "prop_prep_1" },
                },
              ],
            },
          });
          activeCall.main.message(turnComplete);
        }
        await activeCall.caller(5_000);

        expect(presents()).toEqual(["prop_prep_1"]);
        expect(summarySyntheses()).toBe(1);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(1);
        expect(backend.state.confirmations.get("conf_1")).toBe("invalidated");
        expect(backend.state.confirmations.has("conf_2")).toBe(false);
        expect(backend.state.effects).toBe(0);
      });

      it("1d: blocks duplicate present(A) during worker automatic retry playback", async () => {
        let summaryAttempt = 0;
        const { backend, activeCall, prepare, presents, summarySyntheses } =
          await startR7Call(recovery, {
            synthesize: async (text) => {
              if (text === "系統摘要" && ++summaryAttempt === 1) {
                throw new Error("tts failed");
              }
              return speechWav(2_000);
            },
          });
        await prepare(1);
        activeCall.present();
        await activeCall.caller(500);
        activeCall.main.message({
          toolCall: {
            functionCalls: [
              {
                id: "r7_retry_rej",
                name: "respond_to_confirmation",
                args: { proposal_ref: "prop_prep_1", decision: "reject" },
              },
              {
                id: "r7_retry_pres",
                name: "present_confirmation",
                args: { proposal_ref: "prop_prep_1" },
              },
            ],
          },
        });
        activeCall.main.message(turnComplete);
        await activeCall.caller(5_000);

        expect(presents()).toEqual(["prop_prep_1", "prop_prep_1"]);
        expect(summarySyntheses()).toBe(2);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(1);
        expect(backend.state.confirmations.get("conf_2")).toBe("invalidated");
        expect(backend.state.confirmations.has("conf_3")).toBe(false);
        expect(backend.state.effects).toBe(0);
      });

      it("1e: cancels delayed worker readbackRetry and blocks duplicate present(A) while reject(A) is in flight", async () => {
        let summaryAttempt = 0;
        const { backend, activeCall, prepare, presents, summarySyntheses } =
          await startR7Call(recovery, {
            synthesize: async (text) => {
              if (text === "系統摘要" && ++summaryAttempt === 1) {
                throw new Error("tts failed");
              }
              return speechWav(2_000);
            },
            onRespond: async (decision) => {
              if (decision === "reject") {
                await new Promise((resolve) => setTimeout(resolve, 500));
              }
            },
          });
        await prepare(1);
        // Move past READBACK_HOLD_AFTER_MS (4000ms) so failure enters delayed readbackRetry.
        await activeCall.caller(4_500);
        activeCall.present();
        await activeCall.caller(200);
        expect(activeCall.spoken()).toContain("CONFIRMATION_READBACK_RETRYING");
        activeCall.main.message({
          toolCall: {
            functionCalls: [
              {
                id: "r7_delayed_retry_rej",
                name: "respond_to_confirmation",
                args: { proposal_ref: "prop_prep_1", decision: "reject" },
              },
              {
                id: "r7_delayed_retry_pres",
                name: "present_confirmation",
                args: { proposal_ref: "prop_prep_1" },
              },
            ],
          },
        });
        activeCall.main.message(turnComplete);
        await activeCall.caller(6_000);

        expect(presents()).toEqual(["prop_prep_1"]);
        expect(summarySyntheses()).toBe(1);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(0);
        expect(backend.state.confirmations.get("conf_1")).toBe("invalidated");
        expect(backend.state.confirmations.has("conf_2")).toBe(false);
        expect(backend.state.effects).toBe(0);
      });

      it("1f (control): reverse-order [present(A), reject(A)] and standalone present(A) play once", async () => {
        const rev = await startR7Call(recovery);
        await rev.prepare(1);
        rev.activeCall.present();
        await rev.activeCall.caller(500);
        rev.activeCall.main.message({
          toolCall: {
            functionCalls: [
              {
                id: "r7_rev_pres",
                name: "present_confirmation",
                args: { proposal_ref: "prop_prep_1" },
              },
              {
                id: "r7_rev_rej",
                name: "respond_to_confirmation",
                args: { proposal_ref: "prop_prep_1", decision: "reject" },
              },
            ],
          },
        });
        rev.activeCall.main.message(turnComplete);
        await rev.activeCall.caller(4_800);

        expect(rev.presents()).toEqual(["prop_prep_1"]);
        expect(
          rev.activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(1);
        expect(rev.backend.state.confirmations.has("conf_2")).toBe(false);
        rev.activeCall.close();
        call = undefined;

        const alone = await startR7Call(recovery);
        await alone.prepare(1);
        alone.activeCall.present();
        await alone.activeCall.caller(500);
        alone.activeCall.present();
        await alone.activeCall.caller(4_800);

        expect(alone.presents()).toEqual(["prop_prep_1"]);
        expect(
          alone.activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(1);
        expect(alone.backend.state.confirmations.has("conf_2")).toBe(false);
      });
    });

    describe("2. duplicate present(A) while isolated or main reject(A) is in flight", () => {
      it("2a: blocks present(A) while isolated reject(A) is delayed 1000ms", async () => {
        const { backend, activeCall, prepare, presents, summarySyntheses } =
          await startR7Call(recovery, {
            onRespond: async (decision) => {
              if (decision === "reject") {
                await new Promise((resolve) => setTimeout(resolve, 1_000));
              }
            },
          });
        await prepare(1);
        activeCall.present();
        await activeCall.caller(2_500);
        const w = (await activeCall.answer())!;
        expect(w).toBeDefined();
        activeCall.judge(w, "reject", "不要");
        await activeCall.caller(100);
        activeCall.present();
        await activeCall.caller(3_800);

        expect(presents()).toEqual(["prop_prep_1"]);
        expect(summarySyntheses()).toBe(1);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(1);
        expect(backend.state.confirmations.get("conf_1")).toBe("invalidated");
        expect(backend.state.confirmations.has("conf_2")).toBe(false);
        expect(backend.state.effects).toBe(0);
      });

      it("2b: blocks present(A) while main-session reject(A) is delayed 1000ms", async () => {
        const {
          backend,
          activeCall,
          prepare,
          speakTurn,
          presents,
          summarySyntheses,
        } = await startR7Call(recovery, {
          onRespond: async (decision) => {
            if (decision === "reject") {
              await new Promise((resolve) => setTimeout(resolve, 1_000));
            }
          },
        });
        await prepare(1);
        await unlockImmediateBookingCall(activeCall);
        activeCall.present();
        await activeCall.caller(2_500);
        await speakTurn();
        activeCall.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_1",
          decision: "reject",
        });
        await activeCall.caller(100);
        activeCall.present();
        await activeCall.caller(3_800);

        expect(presents()).toEqual(["prop_prep_1"]);
        expect(summarySyntheses()).toBe(1);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(1);
        expect(backend.state.confirmations.get("conf_1")).toBe("invalidated");
        expect(backend.state.confirmations.has("conf_2")).toBe(false);
        expect(backend.state.effects).toBe(0);
      });

      it("2c-1 (control): allows re-presenting A after normal reject settles and caller speaks again", async () => {
        const {
          backend,
          activeCall,
          prepare,
          speakTurn,
          presents,
          confirmWith,
        } = await startR7Call(recovery, {
          onRespond: async (decision) => {
            if (decision === "reject") {
              await new Promise((resolve) => setTimeout(resolve, 1_000));
            }
          },
        });
        await prepare(1);
        activeCall.present();
        await activeCall.caller(2_500);
        const w = (await activeCall.answer())!;
        expect(w).toBeDefined();
        activeCall.judge(w, "reject", "不要");
        await activeCall.caller(1_500);
        expect(backend.state.confirmations.get("conf_1")).toBe("invalidated");

        await speakTurn();
        activeCall.present();
        await activeCall.caller(2_500);
        expect(presents()).toEqual(["prop_prep_1", "prop_prep_1"]);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);
        await confirmWith("prop_prep_1");
        expect(backend.state.effects).toBe(1);
        const confirms = backend.calls.filter(
          (c) =>
            c.toolCall.name === "respond_to_confirmation" &&
            c.toolCall.args.decision === "confirm",
        );
        expect(confirms).toHaveLength(1);
        expect(confirms[0]?.context.confirmationUtterance?.confirmationId).toBe(
          "conf_2",
        );
      });

      it("2c-2 (control): defers identical prepare_booking during in-flight reject(A) and creates prop_prep_2", async () => {
        const scheduledTiming = {
          mode: "scheduled" as const,
          pickup_at: "2026-12-31T06:30:00+08:00",
          time_zone: "Asia/Taipei",
        };
        const {
          backend,
          activeCall,
          prepare,
          speakTurn,
          presents,
          confirmWith,
        } = await startR7Call(recovery, {
          onRespond: async (decision) => {
            if (decision === "reject") {
              await new Promise((resolve) => setTimeout(resolve, 1_000));
            }
          },
        });
        await prepare(1, "task_1", false, scheduledTiming);
        activeCall.present();
        await activeCall.caller(2_500);
        await speakTurn();
        activeCall.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_1",
          decision: "reject",
        });
        await activeCall.caller(100);
        activeCall.tool("prepare_booking", {
          task_ref: "task_1",
          pickup_location_ref: "loc-1",
          dropoff_location_ref: "loc-2",
          timing: scheduledTiming,
          passenger_count: 1,
        });
        await activeCall.caller(1_500);

        expect(
          backend.calls.filter((c) => c.toolCall.name === "prepare_booking"),
        ).toHaveLength(2);

        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);
        expect(presents()).toEqual(["prop_prep_1", "prop_prep_2"]);
        await confirmWith("prop_prep_2");
        expect(backend.state.effects).toBe(1);
      });

      it("2c-2b (N3): blocks pre-unlocked on_demand during in-flight reject(A) until re-asked", async () => {
        const {
          backend,
          activeCall,
          prepare,
          speakTurn,
          presents,
          confirmWith,
        } = await startR7Call(recovery, {
          onRespond: async (decision) => {
            if (decision === "reject") {
              await new Promise((resolve) => setTimeout(resolve, 1_000));
            }
          },
        });
        await prepare(1);
        await unlockImmediateBookingCall(activeCall);
        activeCall.present();
        await activeCall.caller(2_500);
        await speakTurn();
        activeCall.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_1",
          decision: "reject",
        });
        await activeCall.caller(100);
        activeCall.tool("prepare_booking", {
          task_ref: "task_1",
          pickup_location_ref: "loc-1",
          dropoff_location_ref: "loc-2",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        });
        await activeCall.caller(1_500);

        expect(
          backend.calls.filter((c) => c.toolCall.name === "prepare_booking"),
        ).toHaveLength(1);
        expect(backend.state.confirmations.get("conf_1")).toBe("invalidated");
        const latestPrepare = activeCall.main.sent
          .flatMap((frame) => {
            const toolResponse = frame.toolResponse as
              | {
                  functionResponses?: Array<{
                    name?: string;
                    response?: VoiceToolExecutionResult;
                  }>;
                }
              | undefined;
            return (toolResponse?.functionResponses ?? []).flatMap((r) =>
              r.name === "prepare_booking" && r.response ? [r.response] : [],
            );
          })
          .at(-1);
        expect(latestPrepare).toMatchObject({
          outcome: "needs_input",
          data: { reason: "timing_mode_mismatch" },
        });

        await prepare(1);
        expect(
          backend.calls.filter((c) => c.toolCall.name === "prepare_booking"),
        ).toHaveLength(2);

        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(2_500);
        expect(presents()).toEqual(["prop_prep_1", "prop_prep_2"]);
        await confirmWith("prop_prep_2");
        expect(backend.state.effects).toBe(1);
      });

      it("2c-3 (control): defers presenting different proposal B while reject(A) is in flight", async () => {
        const { backend, activeCall, prepare, presents } = await startR7Call(
          recovery,
          {
            onRespond: async (decision) => {
              if (decision === "reject") {
                await new Promise((resolve) => setTimeout(resolve, 1_000));
              }
            },
          },
        );
        await prepare(1, "task_1");
        await prepare(2, "task_2");
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(2_500);
        const w = (await activeCall.answer())!;
        expect(w).toBeDefined();
        activeCall.judge(w, "reject", "不要");
        await activeCall.caller(100);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(4_000);

        expect(presents()).toEqual(["prop_prep_1", "prop_prep_2"]);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);
        expect(backend.state.confirmations.get("conf_1")).toBe("invalidated");
        expect(backend.state.confirmations.get("conf_2")).toBe(
          "awaiting_answer",
        );
      });

      it("2c-4 (control): blocks present(A) during in-flight unclear and confirm; confirm commits once", async () => {
        const unc = await startR7Call(recovery, {
          onRespond: async (decision) => {
            if (decision === "unclear") {
              await new Promise((resolve) => setTimeout(resolve, 1_000));
            }
          },
        });
        await unc.prepare(1);
        unc.activeCall.present();
        await unc.activeCall.caller(2_500);
        const w1 = (await unc.activeCall.answer())!;
        expect(w1).toBeDefined();
        unc.activeCall.judge(w1, "unclear", "嗯");
        await unc.activeCall.caller(100);
        unc.activeCall.present();
        await unc.activeCall.caller(1_500);

        expect(unc.presents()).toEqual(["prop_prep_1"]);
        expect(unc.backend.state.effects).toBe(0);
        unc.activeCall.close();
        call = undefined;

        const conf = await startR7Call(recovery, {
          onRespond: async (decision) => {
            if (decision === "confirm") {
              await new Promise((resolve) => setTimeout(resolve, 1_000));
            }
          },
        });
        await conf.prepare(1);
        conf.activeCall.present();
        await conf.activeCall.caller(2_500);
        const w2 = (await conf.activeCall.answer())!;
        expect(w2).toBeDefined();
        conf.activeCall.judge(w2, "confirm", "我確認送出。");
        await conf.activeCall.caller(100);
        conf.activeCall.present();
        await conf.activeCall.caller(1_500);

        expect(conf.presents()).toEqual(["prop_prep_1"]);
        expect(conf.backend.state.effects).toBe(1);
        const confirms = conf.backend.calls.filter(
          (c) =>
            c.toolCall.name === "respond_to_confirmation" &&
            c.toolCall.args.decision === "confirm",
        );
        expect(confirms).toHaveLength(1);
        expect(confirms[0]?.context.confirmationUtterance?.confirmationId).toBe(
          "conf_1",
        );
      });

      it("R8-1: a present(B) resent behind a queued reject(B) does not re-arm B", async () => {
        const { backend, activeCall, prepare, presents } =
          await startR7Call(recovery);
        await prepare(1, "task_1");
        await unlockImmediateBookingCall(activeCall);
        activeCall.tool("prepare_booking", {
          task_ref: "task_2",
          pickup_location_ref: "loc-3",
          dropoff_location_ref: "loc-4",
          timing: { mode: "on_demand" },
          passenger_count: 2,
        });
        await activeCall.caller(200);
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_1",
        });
        await activeCall.caller(500);
        activeCall.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_1",
          decision: "reject",
        });
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        activeCall.tool("respond_to_confirmation", {
          proposal_ref: "prop_prep_2",
          decision: "reject",
        });
        activeCall.tool("present_confirmation", {
          proposal_ref: "prop_prep_2",
        });
        await activeCall.caller(6_500);

        expect(presents()).toEqual(["prop_prep_1", "prop_prep_2"]);
        expect([...backend.state.confirmations.values()]).not.toContain(
          "awaiting_answer",
        );
      });

      it("2c-5 (control): invited replay at discardNotice limit still succeeds when no reject is in flight", async () => {
        const { backend, activeCall, prepare, presents } =
          await startR7Call(recovery);
        await prepare(1);
        activeCall.present();
        await activeCall.caller(2_500);

        // Model speaks each prompt (matching R4 invited replay test), so
        // three unanswered intervals emit CONFIRMATION_ANSWER_RETRY_LIMIT.
        activeCall.model = "speaks";
        await activeCall.caller(35_000);
        expect(activeCall.spoken()).toEqual([
          "CONFIRMATION_ANSWER_DISCARDED",
          "CONFIRMATION_ANSWER_DISCARDED",
          "CONFIRMATION_ANSWER_RETRY_LIMIT",
        ]);
        activeCall.present();
        await activeCall.caller(2_800);

        expect(presents()).toEqual(["prop_prep_1", "prop_prep_1"]);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(2);
        expect(backend.state.confirmations.get("conf_2")).toBe(
          "awaiting_answer",
        );
      });
    });
  });

  describe("recovery-rejected prepare_booking during worker readbackRetry", () => {
    const mainToolResults = (activeCall: Call, name: string) =>
      activeCall.main.sent.flatMap((frame) => {
        const toolResponse = frame.toolResponse as
          | {
              functionResponses?: Array<{
                name?: string;
                response?: VoiceToolExecutionResult;
              }>;
            }
          | undefined;
        return (toolResponse?.functionResponses ?? []).flatMap((r) =>
          r.name === name && r.response ? [r.response] : [],
        );
      });

    const stallFirstSummary = () => {
      let summaryAttempts = 0;
      return (text: string): Promise<Uint8Array> => {
        if (text === "系統摘要" && ++summaryAttempts === 1) {
          return new Promise<Uint8Array>(() => undefined);
        }
        return Promise.resolve(speechWav(2_000));
      };
    };

    it.each([7_950, 8_100, 8_300, 8_500, 9_200, 10_400, 10_700])(
      "keeps worker retry alive when same-trip prepare_booking with distinct unbound task_ref is rejected (d=%i ms)",
      async (d) => {
        const { backend, activeCall, prepare, presents, confirmWith } =
          await startR7Call(true, { synthesize: stallFirstSummary() });
        await prepare(1);
        await unlockImmediateBookingCall(activeCall, 200);
        activeCall.present();
        await activeCall.caller(d);
        expect(activeCall.spoken()).toContain("CONFIRMATION_READBACK_RETRYING");

        await prepare(1, "task_2", false);
        const prepareResults = mainToolResults(activeCall, "prepare_booking");
        expect(prepareResults.at(-1)).toMatchObject({
          outcome: "rejected",
          error_code: "RESOURCE_NOT_ACCESSIBLE",
        });

        await activeCall.caller(15_800 - d);
        expect(
          backend.calls.filter((c) => c.toolCall.name === "prepare_booking"),
        ).toHaveLength(1);
        expect(presents()).toEqual(["prop_prep_1", "prop_prep_1"]);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(1);
        expect(backend.state.confirmations.get("conf_1")).toBe("invalidated");
        expect(backend.state.confirmations.get("conf_2")).toBe(
          "awaiting_answer",
        );
        expect(activeCall.spoken()).not.toContain("CALL_SILENT");

        await confirmWith("prop_prep_1");
        expect(backend.state.effects).toBe(1);
        const confirms = backend.calls.filter(
          (c) =>
            c.toolCall.name === "respond_to_confirmation" &&
            c.toolCall.args.decision === "confirm",
        );
        expect(confirms).toHaveLength(1);
        expect(confirms[0]?.context.confirmationUtterance?.confirmationId).toBe(
          "conf_2",
        );
      },
    );

    it.each(["same", "omitted"] as const)(
      "control: duplicate prepare_booking (%s task_ref) during readbackRetry keeps worker retry alive",
      async (mode) => {
        const { backend, activeCall, prepare, presents, confirmWith } =
          await startR7Call(true, { synthesize: stallFirstSummary() });
        await prepare(1);
        await unlockImmediateBookingCall(activeCall);
        activeCall.present();
        await activeCall.caller(8_300);
        expect(activeCall.spoken()).toContain("CONFIRMATION_READBACK_RETRYING");

        activeCall.tool("prepare_booking", {
          ...(mode === "same" ? { task_ref: "task_1" } : {}),
          pickup_location_ref: "loc-1",
          dropoff_location_ref: "loc-2",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        });
        await activeCall.caller(200);
        expect(
          mainToolResults(activeCall, "prepare_booking").at(-1),
        ).toMatchObject({
          outcome: "ok",
          data: { proposal_ref: "prop_prep_1" },
        });

        await activeCall.caller(7_500);
        expect(
          backend.calls.filter((c) => c.toolCall.name === "prepare_booking"),
        ).toHaveLength(1);
        expect(presents()).toEqual(["prop_prep_1", "prop_prep_1"]);
        expect(
          activeCall.readbacks().filter((r) => r === "completed"),
        ).toHaveLength(1);
        expect(backend.state.confirmations.get("conf_1")).toBe("invalidated");
        expect(backend.state.confirmations.get("conf_2")).toBe(
          "awaiting_answer",
        );

        await confirmWith("prop_prep_1");
        expect(backend.state.effects).toBe(1);
        const confirms = backend.calls.filter(
          (c) =>
            c.toolCall.name === "respond_to_confirmation" &&
            c.toolCall.args.decision === "confirm",
        );
        expect(confirms).toHaveLength(1);
        expect(confirms[0]?.context.confirmationUtterance?.confirmationId).toBe(
          "conf_2",
        );
      },
    );

    it("control: valid edit (same task_ref, changed passenger_count) cancels worker readbackRetry", async () => {
      const { backend, activeCall, prepare, presents, confirmWith } =
        await startR7Call(true, { synthesize: stallFirstSummary() });
      await prepare(1, "task_1");
      await unlockImmediateBookingCall(activeCall);
      activeCall.present();
      await activeCall.caller(8_300);
      expect(activeCall.spoken()).toContain("CONFIRMATION_READBACK_RETRYING");

      await prepare(2, "task_1", false);
      await activeCall.caller(7_500);
      expect(
        backend.calls.filter((c) => c.toolCall.name === "prepare_booking"),
      ).toHaveLength(2);
      expect(presents()).toEqual(["prop_prep_1"]);

      activeCall.tool("present_confirmation", { proposal_ref: "prop_prep_2" });
      await activeCall.caller(2_500);
      expect(presents()).toEqual(["prop_prep_1", "prop_prep_2"]);
      await confirmWith("prop_prep_2");
      expect(backend.state.effects).toBe(1);
    });

    it("control: valid distinct trip with distinct task_ref reaches API and cancels worker readbackRetry", async () => {
      const { backend, activeCall, prepare, presents } = await startR7Call(
        true,
        { synthesize: stallFirstSummary() },
      );
      await prepare(1, "task_1");
      await unlockImmediateBookingCall(activeCall);
      activeCall.present();
      await activeCall.caller(8_300);
      expect(activeCall.spoken()).toContain("CONFIRMATION_READBACK_RETRYING");

      activeCall.tool("prepare_booking", {
        task_ref: "task_2",
        pickup_location_ref: "loc-3",
        dropoff_location_ref: "loc-4",
        timing: { mode: "on_demand" },
        passenger_count: 1,
      });
      await activeCall.caller(200);
      expect(
        mainToolResults(activeCall, "prepare_booking").at(-1),
      ).toMatchObject({
        outcome: "ok",
        data: { proposal_ref: "prop_prep_2" },
      });

      await activeCall.caller(7_500);
      expect(
        backend.calls.filter((c) => c.toolCall.name === "prepare_booking"),
      ).toHaveLength(2);
      expect(presents()).toEqual(["prop_prep_1"]);
    });
  });
});

describe("non-gemini_live providers preserve in-flight confirmation revocation on replay and unrelated confirm", () => {
  function startOpenAiRevocationRoute() {
    const listeners = new Set<(event: NativeVoiceDuplexEvent) => void>();
    const results = new Map<string, VoiceToolExecutionResult>();
    const requests: Array<{ requestId: string; signal: AbortSignal }> = [];
    const emittedAppEvents: Array<{ event_type: string }> = [];
    let presentCount = 0;
    let deliveredConfirmCalls = 0;
    let releaseConfirm: (() => void) | undefined;
    let firstConfirmEntered: (() => void) | undefined;
    const firstConfirmStarted = new Promise<void>((resolve) => {
      firstConfirmEntered = resolve;
    });
    let firstConfirmSignal: AbortSignal | undefined;

    const session: NativeAudioDuplexSession = {
      candidateId: "openai_realtime",
      supportsInputTranscript: false,
      isConnected: () => true,
      isTerminated: () => false,
      connect: async () => {},
      reconnect: async () => {},
      sendAudioFrame: () => {},
      commitInput: () => {},
      clearInput: () => {},
      truncate: async () => ({
        itemId: "oai",
        audioEndMs: 0,
        truncatedAt: new Date().toISOString(),
        reason: "caller_barge_in",
      }),
      cancelResponse: () => {},
      requestResponse: () => {},
      terminate: () => {},
      requestConfirmationDecision(input, signal) {
        requests.push({ requestId: input.requestId, signal });
      },
      confirmationTranscript: async () => "對",
      submitToolResult: (id, result) => {
        results.set(id, result);
      },
      appendApplicationEvent: (event) => {
        emittedAppEvents.push(event);
      },
      onEvent(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };

    const route = new NativeVoiceCallRoute({
      sessionId: "openai-revoke-session",
      scopeId: "openai-revoke-scope",
      principalId: "native_voice_provider",
      pbx: { sendAudio: () => undefined, flush: () => undefined },
      outputSampleRateHz: 8_000,
      createDuplexSession: () => session,
      executeToolCall: async (proposal, callId, signal, meta) => {
        if (proposal.name === "present_confirmation") {
          presentCount += 1;
          return {
            tool: "present_confirmation",
            outcome: "ok",
            data: {
              proposal_ref: proposal.args.proposal_ref,
              confirmation_id: `conf_oai_${presentCount}`,
              expires_at: EXPIRES_AT,
              authoritative_readback: SUMMARY,
            },
            correlation_ref: callId,
          };
        }
        if (proposal.name === "respond_to_confirmation") {
          const confirmSignal = meta?.confirmationSignal
            ? AbortSignal.any([signal, meta.confirmationSignal])
            : signal;
          firstConfirmSignal = confirmSignal;
          firstConfirmEntered?.();
          await new Promise<void>((resolve) => {
            const finish = () => resolve();
            releaseConfirm = finish;
            if (confirmSignal.aborted) finish();
            else
              confirmSignal.addEventListener("abort", finish, { once: true });
          });
          if (confirmSignal.aborted) {
            throw confirmSignal.reason ?? new Error("aborted");
          }
          deliveredConfirmCalls += 1;
          return {
            tool: "respond_to_confirmation",
            outcome: "ok",
            data: { status: "accepted" },
            correlation_ref: callId,
          };
        }
        throw new Error(`Unexpected tool ${proposal.name}`);
      },
      playConfirmationReadback: async (_result, signal, meta) => {
        if (signal.aborted) return false;
        meta?.onReadbackFrameTransmitted?.(readbackToneFrame(0));
        meta?.onReadbackFrameTransmitted?.(readbackToneFrame(160));
        meta?.onArmed?.(1);
        return true;
      },
    });

    const emit = (event: NativeVoiceDuplexEvent) => {
      for (const listener of listeners) listener(event);
    };

    const waitFor = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 5_000;
      while (!predicate()) {
        if (Date.now() >= deadline) throw new Error(`Timed out: ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };

    const speakAfterReadback = () => {
      route.handleInboundAudio(makeSpeechMuLawFrame(329));
      for (let i = 0; i < 15; i += 1) {
        route.handleInboundAudio(new Uint8Array(160).fill(0xff));
      }
    };

    return {
      route,
      requests,
      results,
      emittedAppEvents,
      emit,
      waitFor,
      speakAfterReadback,
      firstConfirmStarted,
      getPresentCount: () => presentCount,
      getDeliveredConfirmCalls: () => deliveredConfirmCalls,
      getFirstConfirmSignal: () => firstConfirmSignal,
      releaseConfirm: () => releaseConfirm?.(),
    };
  }

  it.each(["replay", "unrelated confirm"] as const)(
    "aborts in-flight confirmation decision and HTTP signal on %s with zero effect mutations",
    async (trigger) => {
      const h = startOpenAiRevocationRoute();
      try {
        h.emit({
          kind: "tool_proposal",
          callId: "oai_present_1",
          itemId: "oai_item_1",
          responseId: "oai_resp_1",
          proposal: {
            name: "present_confirmation",
            args: { proposal_ref: PROPOSAL_REF },
          },
        });
        await h.waitFor(() => h.emittedAppEvents.length >= 1, "first readback");
        h.speakAfterReadback();
        await h.waitFor(() => h.requests.length === 1, "decision request");

        h.emit({
          kind: "tool_proposal",
          callId: "oai_confirm_1",
          itemId: "oai_item_2",
          responseId: "oai_resp_2",
          confirmationRequestId: h.requests[0]!.requestId,
          proposal: {
            name: "respond_to_confirmation",
            args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
          },
        });
        await h.firstConfirmStarted;

        if (trigger === "replay") {
          h.emit({
            kind: "tool_proposal",
            callId: "oai_replay_present",
            itemId: "oai_item_3",
            responseId: "oai_resp_3",
            proposal: {
              name: "present_confirmation",
              args: { proposal_ref: PROPOSAL_REF },
            },
          });
        } else {
          h.emit({
            kind: "tool_proposal",
            callId: "oai_unrelated_confirm",
            itemId: "oai_item_3",
            responseId: "oai_resp_3",
            proposal: {
              name: "respond_to_confirmation",
              args: { proposal_ref: "prop_unrelated", decision: "confirm" },
            },
          });
        }

        const decisionAborted = h.requests[0]!.signal.aborted;
        const httpAborted = h.getFirstConfirmSignal()?.aborted ?? false;
        h.releaseConfirm();
        await h.waitFor(() => h.results.has("oai_confirm_1"), "confirm result");

        expect(decisionAborted).toBe(true);
        expect(httpAborted).toBe(true);
        expect(h.getDeliveredConfirmCalls()).toBe(0);
        if (trigger === "replay") {
          await h.waitFor(
            () => h.emittedAppEvents.length >= 2,
            "replayed readback",
          );
          expect(h.getPresentCount()).toBe(2);
        }
      } finally {
        h.route.close();
      }
    },
  );
});
