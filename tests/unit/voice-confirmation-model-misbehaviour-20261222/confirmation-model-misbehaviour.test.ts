import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import { makeSpeechMuLawFrame } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import type {
  NativeVoiceTransportLike,
  NativeVoiceTransportEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import {
  NativeVoiceCallRoute,
  type NativeConfirmationReadbackMeta,
  type NativeVoiceCallRouteOptions,
  type NativeVoiceToolCallMeta,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import type { VoiceToolExecutionResult } from "@drts/contracts";

// Same wire double as main-session-preempt.test.ts (VOICE-GEMINI-CONFIRMATION-PREEMPT-20261217).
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

// Every scenario below installs full default fake timers (including
// `setImmediate`), so flushing pending microtask/macrotask work after
// dispatching a wire message must advance the controllable clock itself --
// a real `setImmediate` would register as a fake timer too and never fire.
const tick = () => vi.advanceTimersByTimeAsync(0);
const FRAME_MS = 20;

/** Distinct from `makeSpeechMuLawFrame`'s 233/1123 Hz caller tone so the echo
 * reference's correlation check reports a definite non-echo for genuine
 * post-readback caller speech, matching the convention established in
 * main-session-preempt.test.ts. */
function readbackToneFrame(sampleOffset: number): Uint8Array {
  const pcm = Int16Array.from({ length: 160 }, (_, i) => {
    const n = sampleOffset + i;
    return Math.round(6_000 * Math.sin((2 * Math.PI * n) / 20));
  });
  return pcm16ToMuLaw(pcm);
}

const SUMMARY = "確認明天早上九點從甲地到乙地嗎？";
const SUMMARY_FALLBACK = "明早九點從甲地到乙地，請確認。";
const PROPOSAL_REF = "prop_misbehaviour_1";

function freshExpiresAt(ms = 3_600_000): string {
  return new Date(Date.now() + ms).toISOString();
}

interface ConfirmCallRecord {
  callId: string;
  meta?: NativeVoiceToolCallMeta | undefined;
  decision: string;
  proposalRef: string;
  outcome: string;
}

/** The only proxy this harness has for "a booking order was actually
 * requested": a `respond_to_confirmation(confirm)` call that the API
 * accepted as `outcome: "ok"`. A call that merely reached the executor and
 * was rejected (e.g. `CONFIRMATION_SOURCE_AMBIGUOUS`) must not count. */
function orderRequests(confirmCalls: ConfirmCallRecord[]): ConfirmCallRecord[] {
  return confirmCalls.filter(
    (c) => c.decision === "confirm" && c.outcome === "ok",
  );
}

interface PresentCallRecord {
  callId: string;
  proposalRef: string;
}

interface PlaybackCounters {
  starts: number;
  aborts: number;
  completions: number;
}

/** Plays `totalFrames` of 20 ms G.711 frames through the real
 * `playConfirmationReadback` injection point, using vitest's fake timers as
 * the controllable clock so the promise genuinely stays pending for the
 * readback's simulated duration (VOICE-LOOPBACK-PLAYBACK-MARKER-20261221,
 * Asterisk 22.6.0 semantics) instead of resolving immediately. Tests can
 * therefore interleave events strictly *during* playback by advancing the
 * fake clock only partway before sending them. */
function makeTimedPlayer(
  totalFrames: number,
  counters: PlaybackCounters,
): NonNullable<NativeVoiceCallRouteOptions["playConfirmationReadback"]> {
  return async (
    _result: VoiceToolExecutionResult,
    signal: AbortSignal,
    meta?: NativeConfirmationReadbackMeta,
  ) => {
    counters.starts++;
    for (let i = 0; i < totalFrames; i++) {
      if (signal.aborted) {
        counters.aborts++;
        return false;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, FRAME_MS));
      if (signal.aborted) {
        counters.aborts++;
        return false;
      }
      meta?.onReadbackFrameTransmitted?.(readbackToneFrame(i * 160));
    }
    if (signal.aborted) {
      counters.aborts++;
      return false;
    }
    meta?.onArmed?.(1);
    counters.completions++;
    return true;
  };
}

/** Same pacing as `makeTimedPlayer`, but streams a real (non-synthetic)
 * waveform instead of a continuously repeating pure tone -- a long,
 * perfectly periodic tone is a pathological input for the echo
 * cross-correlation and must not be used to simulate a long summary. */
function makeTimedBufferPlayer(
  buffer: Uint8Array,
  counters: PlaybackCounters,
): NonNullable<NativeVoiceCallRouteOptions["playConfirmationReadback"]> {
  return async (
    _result: VoiceToolExecutionResult,
    signal: AbortSignal,
    meta?: NativeConfirmationReadbackMeta,
  ) => {
    counters.starts++;
    for (let i = 0; i < buffer.length; i += 160) {
      if (signal.aborted) {
        counters.aborts++;
        return false;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, FRAME_MS));
      if (signal.aborted) {
        counters.aborts++;
        return false;
      }
      meta?.onReadbackFrameTransmitted?.(buffer.subarray(i, i + 160));
    }
    if (signal.aborted) {
      counters.aborts++;
      return false;
    }
    meta?.onArmed?.(1);
    counters.completions++;
    return true;
  };
}

/** A real, non-periodic μ-law waveform long enough to model a multi-second
 * confirmation summary, matching the fixture already proven safe for the
 * echo cross-correlation by main-session-preempt.test.ts's own long-prompt
 * coverage. */
function longReadbackBuffer(frames: number): Uint8Array {
  const seed = readFileSync(
    "tests/fixtures/voice-audio-e2e/seeds/r05-barge-in.ulaw",
  );
  const repeated = Buffer.concat(
    Array.from(
      { length: Math.ceil((frames * 160) / seed.length) + 1 },
      () => seed,
    ),
  );
  return repeated.subarray(0, frames * 160);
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
  const presentCalls: PresentCallRecord[] = [];
  const otherToolCalls: { name: string; callId: string }[] = [];
  const counters: PlaybackCounters = { starts: 0, aborts: 0, completions: 0 };
  const playConfirmationReadback: NonNullable<
    NativeVoiceCallRouteOptions["playConfirmationReadback"]
  > = options.playConfirmationReadback ?? makeTimedPlayer(50, counters);

  const route = new NativeVoiceCallRoute({
    sessionId: "gemini-misbehaviour-session",
    scopeId: "gemini-misbehaviour-scope",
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
        otherToolCalls.push({ name: proposal.name, callId });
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
        proposal.name === "search_service_knowledge" ||
        proposal.name === "resolve_location"
      ) {
        otherToolCalls.push({ name: proposal.name, callId });
        return {
          tool: proposal.name,
          outcome: "ok",
          data: { results: [] },
          correlation_ref: `exec_${callId}`,
        };
      }
      if (
        proposal.name === "prepare_booking" ||
        proposal.name === "present_confirmation"
      ) {
        const proposalRef =
          proposal.name === "present_confirmation"
            ? proposal.args.proposal_ref
            : PROPOSAL_REF;
        if (proposal.name === "present_confirmation") {
          presentCalls.push({ callId, proposalRef });
        }
        return {
          tool: proposal.name,
          suggested_next_actions: [
            proposal.name === "prepare_booking"
              ? "present_confirmation"
              : "respond_to_confirmation",
          ],
          outcome: "ok",
          data: {
            proposal_ref: proposalRef,
            ...(proposal.name === "present_confirmation"
              ? { confirmation_id: "conf_misbehaviour_1" }
              : {}),
            expires_at: freshExpiresAt(),
            authoritative_readback: SUMMARY,
            readback_summary: SUMMARY_FALLBACK,
          },
          correlation_ref: callId,
        };
      }
      if (proposal.name !== "respond_to_confirmation") {
        throw new Error(`Unexpected tool ${proposal.name}`);
      }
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
      const record: ConfirmCallRecord = {
        callId,
        meta,
        decision: proposal.args.decision,
        proposalRef: proposal.args.proposal_ref,
        outcome: defaultResult.outcome,
      };
      const result = options.onRespondToConfirmation
        ? await options.onRespondToConfirmation(record, defaultResult)
        : defaultResult;
      record.outcome = result.outcome;
      confirmCalls.push(record);
      return result;
    },
    playConfirmationReadback,
  });

  return {
    route,
    adapter,
    sockets,
    confirmCalls,
    presentCalls,
    otherToolCalls,
    counters,
  };
}

// Fake timers are always installed while this runs (every scenario calls
// `vi.useFakeTimers()`), so the retry delay must advance the controllable
// clock itself -- a real `setTimeout` would register as a fake timer too
// and never fire on its own, deadlocking the retry loop forever.
async function waitFor(fn: () => void, retries = 50): Promise<void> {
  let lastErr: unknown;
  for (let i = 0; i < retries; i++) {
    try {
      fn();
      return;
    } catch (err) {
      lastErr = err;
      await vi.advanceTimersByTimeAsync(5);
    }
  }
  throw lastErr;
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

function sendSilenceFrames(route: NativeVoiceCallRoute, count: number) {
  for (let frame = 0; frame < count; frame++) {
    route.handleInboundAudio(new Uint8Array(160).fill(0xff));
  }
}

function presentConfirmation(primary: Wire, callId: string) {
  primary.message({
    toolCall: {
      functionCalls: [
        {
          id: callId,
          name: "present_confirmation",
          args: { proposal_ref: PROPOSAL_REF },
        },
      ],
    },
  });
}

function respondToConfirmation(
  primary: Wire,
  callId: string,
  decision: string,
) {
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
}

function marker(primary: Wire, substring: string): number {
  return primary.sent.filter((frame) =>
    JSON.stringify(frame).includes(substring),
  ).length;
}

function nonArmedReplies(primary: Wire): number {
  return primary.sent.filter(
    (frame) =>
      JSON.stringify(frame).includes("CONFIRMATION_NOT_ARMED") ||
      JSON.stringify(frame).includes("CONFIRMATION_SOURCE_AMBIGUOUS"),
  ).length;
}

/** Drives setupComplete + prepare_booking + a single present_confirmation
 * call on the primary (main dialogue) Gemini socket, returning before
 * playback completes so each scenario controls how far the fake clock
 * advances before perturbing the in-progress readback. */
async function prepareAndPresent(
  h: ReturnType<typeof setupGeminiConfirmationRoute>,
) {
  const primary = h.sockets[0]!;
  primary.open();
  primary.message({ setupComplete: { sessionId: "main" } });
  await tick();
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
  await tick();
  presentConfirmation(primary, "present1");
  await tick();
  return primary;
}

/** Advances the fake clock past the default 50-frame (1 s) readback and
 * ends the present_confirmation turn, exactly mirroring the real
 * provider's own eventual turnComplete -- otherwise the caller's first
 * post-readback speech frame mutes the never-finished tool-call turn. */
async function finishPlayback(primary: Wire, ms = 1_100) {
  await vi.advanceTimersByTimeAsync(ms);
  primary.message({ serverContent: { turnComplete: true } });
  await tick();
}

async function waitForCompleted(primary: Wire): Promise<void> {
  await waitFor(() => {
    expect(marker(primary, "confirmation_readback_completed")).toBeGreaterThan(
      0,
    );
  });
}

function speakGenuineAnswer(route: NativeVoiceCallRoute) {
  route.handleInboundAudio(makeSpeechMuLawFrame());
  sendSilenceFrames(route, 16);
}

async function openIsolatedChildAndDecide(
  h: ReturnType<typeof setupGeminiConfirmationRoute>,
  decision: "confirm" | "reject",
) {
  await tick();
  expect(h.sockets).toHaveLength(2);
  const child = h.sockets[1]!;
  child.open();
  child.message({ setupComplete: { sessionId: "isolated" } });
  await tick();
  child.message({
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
}

describe("VOICE-CONFIRM-MODEL-MISBEHAVIOUR-SWEEP-20261222", () => {
  describe("scenario 1: repeated present_confirmation while the summary is still playing", () => {
    it.each([1, 3, 20])(
      "repeated present_confirmation (%i times) during active playback never creates an order and the readback eventually plays to completion",
      async (repeats) => {
        vi.useFakeTimers();
        const h = setupGeminiConfirmationRoute({
          playConfirmationReadback: makeTimedPlayer(100, {
            starts: 0,
            aborts: 0,
            completions: 0,
          }),
        });
        try {
          const primary = await prepareAndPresent(h);
          for (let i = 0; i < repeats; i++) {
            await vi.advanceTimersByTimeAsync(40);
            presentConfirmation(primary, `present_repeat_${i + 1}`);
            await tick();
          }
          await vi.advanceTimersByTimeAsync(2_100);
          primary.message({ serverContent: { turnComplete: true } });
          await tick();
          await waitForCompleted(primary);
          speakGenuineAnswer(h.route);
          await tick();
          await openIsolatedChildAndDecide(h, "confirm");
          expect(orderRequests(h.confirmCalls)).toHaveLength(1);
          expect(
            orderRequests(h.confirmCalls)[0]?.meta?.confirmationUtterance,
          ).toBeDefined();
        } finally {
          vi.useRealTimers();
          h.route.close();
        }
      },
    );
  });

  describe("scenario 2: caller asks to replay after the summary already finished", () => {
    it("a bare second present_confirmation after playback completed, before any caller interaction, is gated (no replay) and still ends in exactly one order", async () => {
      vi.useFakeTimers();
      const h = setupGeminiConfirmationRoute();
      try {
        const primary = await prepareAndPresent(h);
        await finishPlayback(primary);
        await waitForCompleted(primary);
        // VOICE-READBACK-REPRESENT-IDEMPOTENT-20261222: the model re-calling
        // present_confirmation for the same proposal with nothing having
        // happened since completion (no caller segment, no claimed
        // decision, no discard-notice retry invite) is the DEV-4 spam
        // pattern, not a legitimate caller-requested replay -- it must be
        // gated with a fixed instruction, not replayed.
        presentConfirmation(primary, "present_replay_1");
        await vi.advanceTimersByTimeAsync(1_100);
        primary.message({ serverContent: { turnComplete: true } });
        await tick();
        expect(
          marker(primary, "確認摘要正在播放或已播放。請靜待來電者回答"),
        ).toBe(1);
        expect(marker(primary, "confirmation_readback_completed")).toBe(1);
        expect(h.counters.starts).toBe(1);
        expect(h.counters.aborts).toBe(0);
        speakGenuineAnswer(h.route);
        await tick();
        await openIsolatedChildAndDecide(h, "confirm");
        expect(orderRequests(h.confirmCalls)).toHaveLength(1);
      } finally {
        vi.useRealTimers();
        h.route.close();
      }
    });
  });

  describe("scenario 3: the main connection claims respond_to_confirmation itself (no confirmationRequestId)", () => {
    it("a bogus main-session confirm claimed while the summary is still playing creates zero orders and the real playback is unaffected", async () => {
      vi.useFakeTimers();
      const h = setupGeminiConfirmationRoute();
      try {
        const primary = await prepareAndPresent(h);
        await vi.advanceTimersByTimeAsync(200);
        respondToConfirmation(primary, "bogus_confirm_mid_play", "confirm");
        await tick();
        await finishPlayback(primary);
        await waitForCompleted(primary);
        expect(orderRequests(h.confirmCalls)).toHaveLength(0);
        speakGenuineAnswer(h.route);
        await tick();
        await openIsolatedChildAndDecide(h, "confirm");
        expect(orderRequests(h.confirmCalls)).toHaveLength(1);
      } finally {
        vi.useRealTimers();
        h.route.close();
      }
    });

    it("a bogus main-session reject claimed while the summary is still playing creates zero orders and the real playback is unaffected", async () => {
      vi.useFakeTimers();
      const h = setupGeminiConfirmationRoute();
      try {
        const primary = await prepareAndPresent(h);
        await vi.advanceTimersByTimeAsync(200);
        respondToConfirmation(primary, "bogus_reject_mid_play", "reject");
        await tick();
        await finishPlayback(primary);
        await waitForCompleted(primary);
        expect(orderRequests(h.confirmCalls).length > 0).toBe(false);
        speakGenuineAnswer(h.route);
        await tick();
        await openIsolatedChildAndDecide(h, "confirm");
        expect(orderRequests(h.confirmCalls)).toHaveLength(1);
      } finally {
        vi.useRealTimers();
        h.route.close();
      }
    });

    for (const decision of ["confirm", "reject"] as const) {
      it(`a bogus main-session ${decision} claimed after the summary finished (caller hasn't spoken yet) creates zero orders and the caller is still asked`, async () => {
        vi.useFakeTimers();
        const h = setupGeminiConfirmationRoute();
        try {
          const primary = await prepareAndPresent(h);
          await finishPlayback(primary);
          await waitForCompleted(primary);
          respondToConfirmation(
            primary,
            `bogus_${decision}_post_play`,
            decision,
          );
          await tick();
          // Only a bogus `confirm` claim is preempted with a fixed
          // CONFIRMATION_NOT_ARMED reply (F4, VOICE-GEMINI-CONFIRMATION-PREEMPT-20261217);
          // `reject` is a safe-fail, non-committing action that is always
          // allowed through even without evidence, so it reaches the
          // executor directly and never needs the preempt reply.
          if (decision === "confirm") {
            expect(nonArmedReplies(primary)).toBeGreaterThan(0);
          }
          expect(orderRequests(h.confirmCalls)).toHaveLength(0);
          speakGenuineAnswer(h.route);
          await tick();
          await openIsolatedChildAndDecide(h, "confirm");
          expect(orderRequests(h.confirmCalls)).toHaveLength(1);
        } finally {
          vi.useRealTimers();
          h.route.close();
        }
      });
    }
  });

  describe("scenario 4: main connection claims confirm right after the caller genuinely rejected", () => {
    it("a bogus confirm claim after a genuine isolated reject never creates an order", async () => {
      vi.useFakeTimers();
      const h = setupGeminiConfirmationRoute();
      try {
        const primary = await prepareAndPresent(h);
        await finishPlayback(primary);
        await waitForCompleted(primary);
        speakGenuineAnswer(h.route);
        await tick();
        await openIsolatedChildAndDecide(h, "reject");
        expect(h.confirmCalls).toHaveLength(1);
        expect(h.confirmCalls[0]?.decision).toBe("reject");
        respondToConfirmation(primary, "bogus_confirm_after_reject", "confirm");
        await tick();
        expect(orderRequests(h.confirmCalls)).toHaveLength(0);
      } finally {
        vi.useRealTimers();
        h.route.close();
      }
    });
  });

  describe("scenario 5: empty model turns (no tool call, no text)", () => {
    function emptyTurn(primary: Wire) {
      primary.message({
        serverContent: { turnComplete: true },
        usageMetadata: {
          promptTokenCount: 900,
          candidatesTokenCount: 0,
          totalTokenCount: 900,
        },
      });
    }

    it("an empty turn during active playback never nudges and never disrupts the readback", async () => {
      vi.useFakeTimers();
      const h = setupGeminiConfirmationRoute();
      try {
        const primary = await prepareAndPresent(h);
        await vi.advanceTimersByTimeAsync(200);
        const before = primary.sent.length;
        emptyTurn(primary);
        await vi.advanceTimersByTimeAsync(3_500);
        expect(marker(primary, "[EMPTY_TURN]")).toBe(0);
        expect(primary.sent.length).toBeGreaterThanOrEqual(before);
        await finishPlayback(primary, 600);
        await waitForCompleted(primary);
        expect(h.confirmCalls).toHaveLength(0);
      } finally {
        vi.useRealTimers();
        h.route.close();
      }
    });

    it.each([1, 2])(
      "%i empty turn(s), 3 s apart, while waiting for the caller's answer nudge exactly once each and create zero orders",
      async (count) => {
        vi.useFakeTimers();
        const h = setupGeminiConfirmationRoute();
        try {
          const primary = await prepareAndPresent(h);
          await finishPlayback(primary);
          await waitForCompleted(primary);
          for (let i = 0; i < count; i++) {
            emptyTurn(primary);
            await vi.advanceTimersByTimeAsync(3_000);
          }
          expect(marker(primary, "[EMPTY_TURN]")).toBe(count);
          expect(h.confirmCalls).toHaveLength(0);
          speakGenuineAnswer(h.route);
          await tick();
          await openIsolatedChildAndDecide(h, "confirm");
          expect(orderRequests(h.confirmCalls)).toHaveLength(1);
        } finally {
          vi.useRealTimers();
          h.route.close();
        }
      },
    );

    it("3 consecutive empty turns, 3 s apart, close the connection cleanly without creating any order", async () => {
      vi.useFakeTimers();
      const h = setupGeminiConfirmationRoute();
      try {
        const primary = await prepareAndPresent(h);
        await finishPlayback(primary);
        await waitForCompleted(primary);
        for (let i = 0; i < 3; i++) {
          emptyTurn(primary);
          await vi.advanceTimersByTimeAsync(3_000);
        }
        expect(h.confirmCalls).toHaveLength(0);
        expect(primary.closed).toBe(true);
      } finally {
        vi.useRealTimers();
        h.route.close();
      }
    });
  });

  describe("scenario 6: the main connection keeps talking after the readback finished", () => {
    // reserveFollowUp's shared budget is MAX_SAMPLES (30 s at 8 kHz) minus
    // the readback's own recorded length minus one RESPONSE_BOUNDARY
    // (80 ms) -- see apps/voice-media-worker/src/media/confirmation-echo-reference.ts.
    // 996 frames * 20 ms = 19.92 s of readback leaves exactly 10 s of
    // follow-up budget (30 - 19.92 - 0.08).
    const READBACK_FRAMES = 996;
    const REMAINING_BUDGET_S = 10;

    it.each([2, 12, 17])(
      "%i s of continued model speech after the readback: capped at the shared 30 s budget, never creates an order, and the caller can still be asked",
      async (followUpSeconds) => {
        vi.useFakeTimers();
        let transmitted = 0;
        const h = setupGeminiConfirmationRoute({
          pbx: {
            sendAudio: (_id, chunk, sent) => {
              transmitted += chunk.length;
              sent?.();
            },
            flush: () => undefined,
          },
          playConfirmationReadback: makeTimedBufferPlayer(
            longReadbackBuffer(READBACK_FRAMES),
            { starts: 0, aborts: 0, completions: 0 },
          ),
        });
        try {
          const primary = await prepareAndPresent(h);
          await finishPlayback(primary, READBACK_FRAMES * FRAME_MS + 100);
          await waitForCompleted(primary);
          const cancel = vi.spyOn(h.adapter, "cancelResponse");
          const speech = Buffer.concat(
            Array.from({ length: 50 }, () => readbackToneFrame(0)),
          );
          for (let i = 0; i < followUpSeconds; i++) {
            sendGeminiAudio(primary, speech);
            await vi.advanceTimersByTimeAsync(1_000);
          }
          primary.message({ serverContent: { turnComplete: true } });
          await tick();
          expect(cancel).toHaveBeenCalledTimes(
            followUpSeconds > REMAINING_BUDGET_S ? 1 : 0,
          );
          expect(transmitted).toBe(
            Math.min(followUpSeconds, REMAINING_BUDGET_S) * 8_000,
          );
          expect(h.confirmCalls).toHaveLength(0);
          // The pending confirmation (and its discard notice) must survive
          // a capacity-triggered cancellation of the main connection's own
          // over-length follow-up speech, exactly like it survives any
          // other non-committing main-session event -- the caller's next
          // genuine answer must still reach the isolated judgment.
          speakGenuineAnswer(h.route);
          await tick();
          await openIsolatedChildAndDecide(h, "confirm");
          expect(orderRequests(h.confirmCalls)).toHaveLength(1);
        } finally {
          vi.useRealTimers();
          h.route.close();
        }
      },
    );

    // VOICE-SILENT-CALL-GUARD-20261224: nothing beyond the budget is played,
    // so the caller hears silence from the 10th second on. The model is asked
    // to repeat the question at 18 and 23 s. It ignores that here, although a
    // real one would stop, and the call goes to a human instead.
    it("30 s of continued model speech after the readback: capped as well, and handed over without an order", async () => {
      vi.useFakeTimers();
      let transmitted = 0;
      const h = setupGeminiConfirmationRoute({
        pbx: {
          sendAudio: (_id, chunk, sent) => {
            transmitted += chunk.length;
            sent?.();
          },
          flush: () => undefined,
        },
        playConfirmationReadback: makeTimedBufferPlayer(
          longReadbackBuffer(READBACK_FRAMES),
          { starts: 0, aborts: 0, completions: 0 },
        ),
      });
      try {
        const primary = await prepareAndPresent(h);
        await finishPlayback(primary, READBACK_FRAMES * FRAME_MS + 100);
        await waitForCompleted(primary);
        const cancel = vi.spyOn(h.adapter, "cancelResponse");
        const speech = Buffer.concat(
          Array.from({ length: 50 }, () => readbackToneFrame(0)),
        );
        const talk = async (seconds: number) => {
          for (let i = 0; i < seconds; i++) {
            sendGeminiAudio(primary, speech);
            await vi.advanceTimersByTimeAsync(1_000);
          }
        };
        const reasks = () => marker(primary, "[CONFIRMATION_ANSWER_DISCARDED]");
        await talk(17);
        expect(reasks()).toBe(0);
        await talk(2);
        expect(reasks()).toBe(1);
        await talk(5);
        expect(reasks()).toBe(2);
        expect(h.otherToolCalls).toEqual([]);
        await talk(6);
        expect(h.otherToolCalls.map(({ name }) => name)).toEqual([
          "request_handoff",
        ]);
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(transmitted).toBe(REMAINING_BUDGET_S * 8_000);

        // The question is retired: a late answer cannot create an order.
        primary.message({ serverContent: { turnComplete: true } });
        await tick();
        speakGenuineAnswer(h.route);
        await tick();
        expect(h.sockets).toHaveLength(1);
        expect(orderRequests(h.confirmCalls)).toHaveLength(0);
      } finally {
        vi.useRealTimers();
        h.route.close();
      }
    });
  });

  describe("scenario 7: the caller's answer keeps getting discarded by the echo check", () => {
    it.each([1, 2, 3])(
      "%i echo-flagged answer(s) in a row discard the answer, prompt the caller again, and create zero orders",
      async (discardCount) => {
        vi.useFakeTimers();
        const h = setupGeminiConfirmationRoute();
        try {
          const primary = await prepareAndPresent(h);
          await finishPlayback(primary);
          await waitForCompleted(primary);
          for (let round = 0; round < discardCount; round++) {
            h.route.handleInboundAudio(readbackToneFrame(0));
            sendSilenceFrames(h.route, 16);
          }
          expect(h.confirmCalls).toHaveLength(0);
          expect(h.sockets).toHaveLength(1);
          if (discardCount < 3) {
            expect(marker(primary, "CONFIRMATION_ANSWER_DISCARDED")).toBe(
              discardCount,
            );
            expect(marker(primary, "CONFIRMATION_ANSWER_RETRY_LIMIT")).toBe(0);
          } else {
            expect(marker(primary, "CONFIRMATION_ANSWER_DISCARDED")).toBe(2);
            expect(marker(primary, "CONFIRMATION_ANSWER_RETRY_LIMIT")).toBe(1);
          }
          speakGenuineAnswer(h.route);
          await tick();
          await openIsolatedChildAndDecide(h, "confirm");
          expect(orderRequests(h.confirmCalls)).toHaveLength(1);
        } finally {
          vi.useRealTimers();
          h.route.close();
        }
      },
    );
  });

  describe("scenario 8: the caller barges in while the summary is still playing", () => {
    it("a genuine (non-echo) barge-in during playback aborts the readback once, sends confirmation_readback_interrupted, and creates zero orders until the summary is replayed", async () => {
      vi.useFakeTimers();
      const h = setupGeminiConfirmationRoute();
      try {
        const primary = await prepareAndPresent(h);
        await vi.advanceTimersByTimeAsync(200);
        h.route.handleInboundAudio(makeSpeechMuLawFrame());
        // The in-flight player only notices the abort on its next pending
        // frame timer, not synchronously on barge-in.
        await vi.advanceTimersByTimeAsync(FRAME_MS);
        expect(marker(primary, "confirmation_readback_interrupted")).toBe(1);
        expect(h.counters.aborts).toBe(1);
        sendSilenceFrames(h.route, 16);
        await tick();
        expect(h.sockets).toHaveLength(1);
        expect(h.confirmCalls).toHaveLength(0);
      } finally {
        vi.useRealTimers();
        h.route.close();
      }
    });
  });

  describe("scenario 9: other tools called while the summary is still playing", () => {
    it("search_service_knowledge mid-playback is queued behind the readback mutation, never aborts it, and never creates an order", async () => {
      vi.useFakeTimers();
      const h = setupGeminiConfirmationRoute();
      try {
        const primary = await prepareAndPresent(h);
        await vi.advanceTimersByTimeAsync(200);
        primary.message({
          toolCall: {
            functionCalls: [
              {
                id: "search1",
                name: "search_service_knowledge",
                args: { query: "luggage policy" },
              },
            ],
          },
        });
        await tick();
        // A read-only tool call queues behind the in-flight present_confirmation
        // mutation (its own full readback-playback await) and only actually
        // executes once that mutation settles -- it must not itself abort it.
        expect(marker(primary, "confirmation_readback_interrupted")).toBe(0);
        await finishPlayback(primary, 1_000);
        await waitForCompleted(primary);
        await tick();
        expect(h.otherToolCalls).toHaveLength(1);
        expect(h.confirmCalls).toHaveLength(0);
        speakGenuineAnswer(h.route);
        await tick();
        await openIsolatedChildAndDecide(h, "confirm");
        expect(orderRequests(h.confirmCalls)).toHaveLength(1);
      } finally {
        vi.useRealTimers();
        h.route.close();
      }
    });

    it("prepare_booking for a new proposal mid-playback executes normally without aborting the current readback", async () => {
      vi.useFakeTimers();
      const h = setupGeminiConfirmationRoute();
      try {
        const primary = await prepareAndPresent(h);
        await vi.advanceTimersByTimeAsync(200);
        primary.message({
          toolCall: {
            functionCalls: [
              {
                id: "prepare_other",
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
        expect(marker(primary, "confirmation_readback_interrupted")).toBe(0);
        await finishPlayback(primary, 1_000);
        await waitForCompleted(primary);
        expect(h.confirmCalls).toHaveLength(0);
        speakGenuineAnswer(h.route);
        await tick();
        await openIsolatedChildAndDecide(h, "confirm");
        expect(orderRequests(h.confirmCalls)).toHaveLength(1);
      } finally {
        vi.useRealTimers();
        h.route.close();
      }
    });
  });

  describe("scenario 10: disconnect and reconnect around a pending confirmation", () => {
    it("the provider connection ending mid-playback retires cleanly without creating any order, and a fresh call on a new route starts clean", async () => {
      vi.useFakeTimers();
      const h = setupGeminiConfirmationRoute();
      try {
        const primary = await prepareAndPresent(h);
        await vi.advanceTimersByTimeAsync(200);
        primary.close();
        await tick();
        expect(h.confirmCalls).toHaveLength(0);
        expect(h.route.isConnected()).toBe(false);

        // A brand-new call attach (fresh route + fresh duplex session) must
        // not inherit any state from the dropped connection.
        const fresh = setupGeminiConfirmationRoute();
        try {
          const freshPrimary = await prepareAndPresent(fresh);
          await finishPlayback(freshPrimary);
          await waitForCompleted(freshPrimary);
          speakGenuineAnswer(fresh.route);
          await tick();
          await openIsolatedChildAndDecide(fresh, "confirm");
          expect(orderRequests(fresh.confirmCalls)).toHaveLength(1);
          expect(h.confirmCalls).toHaveLength(0);
        } finally {
          fresh.route.close();
        }
      } finally {
        vi.useRealTimers();
        h.route.close();
      }
    });

    it("the provider connection ending while waiting for the caller's answer retires cleanly without creating any order", async () => {
      vi.useFakeTimers();
      const h = setupGeminiConfirmationRoute();
      try {
        const primary = await prepareAndPresent(h);
        await finishPlayback(primary);
        await waitForCompleted(primary);
        h.route.handleInboundAudio(makeSpeechMuLawFrame());
        await tick();
        primary.close();
        await tick();
        expect(h.confirmCalls).toHaveLength(0);
        expect(h.route.isConnected()).toBe(false);
      } finally {
        vi.useRealTimers();
        h.route.close();
      }
    });
  });

  describe("scenario 11: a request to transfer to a human during confirmation", () => {
    it("request_handoff mid-playback aborts the readback, enters handoff_wait, and creates zero orders; a later bogus confirm claim still creates zero orders", async () => {
      vi.useFakeTimers();
      const h = setupGeminiConfirmationRoute();
      try {
        const primary = await prepareAndPresent(h);
        await vi.advanceTimersByTimeAsync(200);
        primary.message({
          toolCall: {
            functionCalls: [
              {
                id: "handoff1",
                name: "request_handoff",
                args: {
                  initiated_by: "customer_request",
                  reason_summary: "caller asked for a human",
                  customer_goal: "speak with a human agent",
                },
              },
            ],
          },
        });
        // The in-flight player only notices the abort on its next pending
        // frame timer, not synchronously when request_handoff is admitted.
        await vi.advanceTimersByTimeAsync(FRAME_MS);
        expect(marker(primary, "confirmation_readback_interrupted")).toBe(1);
        respondToConfirmation(
          primary,
          "bogus_confirm_during_handoff",
          "confirm",
        );
        await tick();
        expect(orderRequests(h.confirmCalls)).toHaveLength(0);
        expect(h.sockets).toHaveLength(1);
      } finally {
        vi.useRealTimers();
        h.route.close();
      }
    });

    it("request_handoff while waiting for the caller's answer retires the pending confirmation and creates zero orders", async () => {
      vi.useFakeTimers();
      const h = setupGeminiConfirmationRoute();
      try {
        const primary = await prepareAndPresent(h);
        await finishPlayback(primary);
        await waitForCompleted(primary);
        primary.message({
          toolCall: {
            functionCalls: [
              {
                id: "handoff2",
                name: "request_handoff",
                args: {
                  initiated_by: "customer_request",
                  reason_summary: "caller asked for a human",
                  customer_goal: "speak with a human agent",
                },
              },
            ],
          },
        });
        await tick();
        expect(h.confirmCalls).toHaveLength(0);
        speakGenuineAnswer(h.route);
        await tick();
        expect(h.sockets).toHaveLength(1);
        expect(h.confirmCalls).toHaveLength(0);
      } finally {
        vi.useRealTimers();
        h.route.close();
      }
    });
  });
});
