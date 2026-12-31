import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  VoiceAgentToolCall,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import {
  BookingTimingIntentTracker,
  TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
} from "../../../apps/voice-media-worker/src/providers/native-voice/booking-timing-intent";
import type { VoiceMediaOutputFence } from "../../../apps/voice-media-worker/src/media/output-fence";
import { ExternalMediaSocket } from "../../../apps/voice-media-worker/src/pbx/external-media-socket";
import type { PbxWebSocketEvent } from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
import type {
  NativeVoiceDuplexEvent,
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { createNativeToolCallExecutor } from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import { NativeVoiceCallRoute } from "../../../apps/voice-media-worker/src/server/native-voice-route";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { makeSpeechMuLawFrame } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";

const SESSION_ID = "speech-boundary-route-session";
const FRAME_BYTES = 160;
const FRAME_MS = 20;
const SILENCE_FRAME = new Uint8Array(FRAME_BYTES).fill(0xff);
const SPEECH_FRAME = makeSpeechMuLawFrame();

const ON_DEMAND_ARGS = {
  pickup_location_ref: "loc_pickup_verified",
  dropoff_location_ref: "loc_dropoff_verified",
  timing: { mode: "on_demand" as const },
  passenger_count: 1,
};

const SCHEDULED_ARGS = {
  pickup_location_ref: "loc_pickup_verified",
  dropoff_location_ref: "loc_dropoff_verified",
  timing: {
    mode: "scheduled" as const,
    pickup_at: "2026-12-31T06:30:00+08:00",
    time_zone: "Asia/Taipei",
  },
  passenger_count: 1,
};

const ON_DEMAND_CALL: VoiceAgentToolCall = {
  name: "prepare_booking",
  args: ON_DEMAND_ARGS,
};

const SCHEDULED_CALL: VoiceAgentToolCall = {
  name: "prepare_booking",
  args: SCHEDULED_ARGS,
};

const REJECT_CALL: VoiceAgentToolCall = {
  name: "respond_to_confirmation",
  args: {
    proposal_ref: "prop_sb_1",
    decision: "reject",
  },
};

// 20ms at 24 kHz = 480 PCM16 samples -> 160 u-law bytes (1 carrier frame).
const MODEL_20MS_NON_SILENT_PCM = Buffer.from(
  Int16Array.from({ length: 480 }, (_, i) => (i % 2 === 0 ? 4_000 : -4_000))
    .buffer,
).toString("base64");

const MODEL_20MS_SILENT_PCM = Buffer.from(new Int16Array(480).buffer).toString(
  "base64",
);

// Encodes to u-law 0xff, decodes to all 0 on the carrier leg.
const MODEL_20MS_SUB_ULAW_PCM = Buffer.from(
  Int16Array.from({ length: 480 }, () => 1).buffer,
).toString("base64");

type WireListener = (event: NativeVoiceTransportEvent) => void;

class ProviderWire implements NativeVoiceTransportLike {
  readonly sent: Record<string, unknown>[] = [];
  private readonly listeners = new Map<string, WireListener[]>();
  private transcriptionRequested = false;

  addEventListener(type: string, listener: WireListener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string | Uint8Array) {
    if (typeof data !== "string") return;
    const parsed = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(parsed);
    const setup = parsed.setup as Record<string, unknown> | undefined;
    if (setup) {
      this.transcriptionRequested = setup.inputAudioTranscription !== undefined;
    }
  }

  close() {
    this.emit("close");
  }

  open(sessionId = "sb-wire") {
    this.emit("open");
    this.message({ setupComplete: { sessionId } });
  }

  message(payload: Record<string, unknown>) {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  isTranscriptionRequested(): boolean {
    return this.transcriptionRequested;
  }

  private emit(type: string, event: NativeVoiceTransportEvent = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

class CarrierWire {
  private readonly listeners = new Map<
    string,
    Array<(event: PbxWebSocketEvent) => void>
  >();
  private playedUntil = 0;
  private queueGeneration = 0;
  readonly transmittedChunks: Uint8Array[] = [];
  flushes = 0;

  addEventListener(type: string, listener: (event: PbxWebSocketEvent) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string | Uint8Array) {
    if (typeof data !== "string") {
      this.transmittedChunks.push(data.slice());
      this.playedUntil =
        Math.max(this.playedUntil, performance.now()) + data.byteLength / 8;
      return;
    }
    if (data.startsWith("FLUSH_MEDIA")) {
      this.flushes += 1;
      this.queueGeneration += 1;
      this.playedUntil = performance.now();
      return;
    }
    const marker = /^STOP_MEDIA_BUFFERING (\S+)/.exec(data)?.[1];
    if (!marker) return;
    const generation = this.queueGeneration;
    setTimeout(
      () => {
        if (generation !== this.queueGeneration) return;
        this.receive(`MEDIA_BUFFERING_COMPLETED ${marker}`);
      },
      Math.max(0, this.playedUntil - performance.now()),
    );
  }

  close() {}

  receive(data: string) {
    for (const listener of this.listeners.get("message") ?? []) {
      listener({ data });
    }
  }
}

function toolResponses(wire: ProviderWire) {
  return wire.sent
    .filter((frame) => "toolResponse" in frame)
    .flatMap(
      (frame) =>
        (
          frame.toolResponse as {
            functionResponses: Array<{
              id: string;
              name: string;
              response: Record<string, unknown>;
            }>;
          }
        ).functionResponses,
    );
}

interface RouteHarness {
  route: NativeVoiceCallRoute;
  session: GeminiLiveDuplexSession;
  primary: ProviderWire;
  wires: ProviderWire[];
  carrier: CarrierWire;
  media: ExternalMediaSocket;
  tools: string[];
  executedArgs: Array<{ name: string; args: Record<string, unknown> }>;
  proposals: NativeVoiceDuplexEvent[];
  readbacks: VoiceToolExecutionResult[];
  sendSpeech: (ms: number) => Promise<void>;
  sendSilence: (ms: number) => Promise<void>;
  sendTranscript: (
    wire: ProviderWire,
    text: string,
    finished?: boolean,
  ) => void;
  sendModelAudio: (wire?: ProviderWire, pcmBase64?: string) => void;
  sendToolCall: (
    wire: ProviderWire,
    id: string,
    name: string,
    args: Record<string, unknown>,
    completeTurn?: boolean,
  ) => void;
  responseFor: (
    wire: ProviderWire,
    id: string,
  ) => Record<string, unknown> | undefined;
  flushAsync: () => Promise<void>;
  close: () => void;
}

function setupRoute(options: {
  enableMainDialogueInputTranscription: boolean;
  sessionId?: string;
}): RouteHarness {
  const sessionId = options.sessionId ?? SESSION_ID;
  const carrier = new CarrierWire();
  const media = new ExternalMediaSocket(
    `conn-${sessionId}`,
    carrier as never,
    {
      handleExternalMediaTextFrame: (_connectionId: string, text: string) => {
        if (text === "MEDIA_START") {
          return {
            kind: "media_start",
            sessionId,
            optimalFrameSize: FRAME_BYTES,
          };
        }
        if (text === "MEDIA_XOFF") return { kind: "xoff" };
        if (text === "MEDIA_XON") return { kind: "xon" };
        if (text.startsWith("MEDIA_BUFFERING_COMPLETED ")) {
          return {
            kind: "media_buffering_completed",
            sessionId,
            markerId: text.split(" ")[1],
          };
        }
        return { kind: "rejected", reason: "unexpected_frame" };
      },
    } as never,
  );
  carrier.receive("MEDIA_START");

  const pbx = {
    sendAudio: (
      _session: string,
      chunk: Uint8Array,
      sent?: () => void,
      dropped?: () => void,
    ) => media.sendAudio(chunk, sent, dropped),
    flush: () => media.flush(),
    capturePlaybackFence: () => media.capturePlaybackFence(),
    awaitPlaybackBoundary: (
      _session: string,
      fence: Parameters<typeof media.awaitPlaybackBoundary>[0],
      signal: AbortSignal,
    ) => media.awaitPlaybackBoundary(fence, signal),
    isRecordingNoticeCurrent: (
      _session: string,
      fence: Parameters<typeof media.isPlaybackFenceCurrent>[0],
    ) => media.isPlaybackFenceCurrent(fence),
  };

  const tools: string[] = [];
  const executedArgs: Array<{ name: string; args: Record<string, unknown> }> =
    [];
  const readbacks: VoiceToolExecutionResult[] = [];
  const client = {
    getSession: async () => ({
      session: {
        voiceSessionId: sessionId,
        resourceScopeId: "scope",
        routeProfileVersion: 1,
        leaseEpoch: 1,
        sessionVersion: 1,
        controlOwner: "ai",
        conversationMode: "active",
      },
    }),
    issueCapability: async () => ({ token: "capability" }),
    executeToolCall: async (
      _session: string,
      _token: string,
      request: { toolCall: { name: string; args: Record<string, unknown> } },
    ): Promise<VoiceToolExecutionResult> => {
      const { name, args } = request.toolCall;
      tools.push(name);
      executedArgs.push({ name, args });
      if (name === "prepare_booking") {
        return {
          tool: "prepare_booking",
          outcome: "ok",
          data: {
            proposal_ref: `prop_${tools.length}`,
            authoritative_readback: "確認叫車摘要",
          },
          correlation_ref: `exec_${tools.length}`,
          suggested_next_actions: ["present_confirmation"],
        };
      }
      if (name === "present_confirmation") {
        return {
          tool: "present_confirmation",
          outcome: "ok",
          data: {
            confirmation_id: `conf_${tools.length}`,
            proposal_ref: String(args.proposal_ref ?? "prop_1"),
            authoritative_readback: "確認叫車摘要",
          },
          correlation_ref: `exec_${tools.length}`,
        };
      }
      return {
        tool: name,
        outcome: "ok",
        data: {
          decision_status:
            typeof args.decision === "string"
              ? args.decision === "reject"
                ? "rejected"
                : args.decision === "correct"
                  ? "corrected"
                  : "confirmed"
              : undefined,
        },
        correlation_ref: `exec_${tools.length}`,
      } as VoiceToolExecutionResult;
    },
    markConfirmationReadbackCompleted: vi.fn(),
  } as unknown as VoiceApiClient;

  const wires: ProviderWire[] = [];
  const proposals: NativeVoiceDuplexEvent[] = [];
  let sessionRef!: GeminiLiveDuplexSession;
  const execute = createNativeToolCallExecutor(client);
  const route = new NativeVoiceCallRoute({
    sessionId,
    scopeId: "scope",
    principalId: "native_voice_provider",
    pbx,
    outputSampleRateHz: 8_000,
    createDuplexSession: () => {
      sessionRef = new GeminiLiveDuplexSession(
        () => {
          const wire = new ProviderWire();
          wires.push(wire);
          return wire;
        },
        {
          url: "wss://example.invalid/gemini",
          headers: {},
          model: "gemini-live-2.5-flash-native-audio",
          voice: "Aoede",
          now: () => new Date("2026-12-31T05:00:00Z"),
          ...(options.enableMainDialogueInputTranscription
            ? { enableMainDialogueInputTranscription: true }
            : {}),
        },
      );
      sessionRef.onEvent((event) => {
        if (event.kind === "tool_proposal") proposals.push(event);
      });
      return sessionRef;
    },
    executeToolCall: (proposal, callId, signal, meta) =>
      execute(sessionId, proposal, callId, signal, meta),
    playConfirmationReadback: async (result) => {
      readbacks.push(result);
      return true;
    },
  });

  const primary = wires[0]!;
  primary.open("sb-route-1");

  const sendSpeech = async (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += FRAME_MS) {
      route.handleInboundAudio(SPEECH_FRAME);
      await vi.advanceTimersByTimeAsync(FRAME_MS);
    }
  };
  const sendSilence = async (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += FRAME_MS) {
      route.handleInboundAudio(SILENCE_FRAME);
      await vi.advanceTimersByTimeAsync(FRAME_MS);
    }
  };
  const sendTranscript = (
    wire: ProviderWire,
    text: string,
    finished = true,
  ) => {
    wire.message({
      serverContent: { inputTranscription: { text, finished } },
    });
  };
  const sendModelAudio = (
    wire: ProviderWire = primary,
    pcmBase64 = MODEL_20MS_NON_SILENT_PCM,
  ) => {
    wire.message({
      serverContent: {
        modelTurn: {
          parts: [
            {
              inlineData: {
                mimeType: "audio/pcm;rate=24000",
                data: pcmBase64,
              },
            },
          ],
        },
        turnComplete: true,
      },
    });
  };
  const sendToolCall = (
    wire: ProviderWire,
    id: string,
    name: string,
    args: Record<string, unknown>,
    completeTurn = true,
  ) => {
    wire.message({ toolCall: { functionCalls: [{ id, name, args }] } });
    if (completeTurn) wire.message({ serverContent: { turnComplete: true } });
  };
  const responseFor = (wire: ProviderWire, id: string) =>
    toolResponses(wire).find((entry) => entry.id === id)?.response;
  const flushAsync = async () => {
    await vi.advanceTimersByTimeAsync(100);
  };
  const close = () => {
    route.close();
    media.close();
  };

  return {
    route,
    session: sessionRef,
    primary,
    wires,
    carrier,
    media,
    tools,
    executedArgs,
    proposals,
    readbacks,
    sendSpeech,
    sendSilence,
    sendTranscript,
    sendModelAudio,
    sendToolCall,
    responseFor,
    flushAsync,
    close,
  };
}

function expectTimingClarification(
  response: Record<string, unknown> | undefined,
  expected: { count: number; expectedMode?: "scheduled" },
) {
  expect(response).toMatchObject({
    tool: "prepare_booking",
    outcome: "needs_input",
    retryable: true,
    data: {
      clarification_required: true,
      reason: "timing_mode_mismatch",
      requested_mode: "on_demand",
      clarification_count: expected.count,
      escalation_recommended: expected.count >= 3,
      ...(expected.expectedMode
        ? { expected_mode: expected.expectedMode }
        : {}),
      action_required: TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
    },
  });
}

async function enterReservationClarification(h: RouteHarness) {
  await h.sendSpeech(400);
  await h.sendSilence(1040);
  h.sendTranscript(h.primary, "我要預約明天早上六點半的一般計程車", true);
  h.sendToolCall(h.primary, "c1", "prepare_booking", ON_DEMAND_ARGS);
  await h.flushAsync();
  expect(h.proposals).toHaveLength(0);
  expect(h.tools).toEqual([]);
  expectTimingClarification(h.responseFor(h.primary, "c1"), {
    count: 1,
    expectedMode: "scheduled",
  });
}

let harness: RouteHarness | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException("timeout", "TimeoutError")),
      ms,
    );
    return controller.signal;
  });
});

afterEach(() => {
  harness?.close();
  harness = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("VOICE-RESERVATION-SPEECH-BOUNDARY-20261229: formal NativeVoiceCallRoute E2E", () => {
  it("transcription ON: missing transcript after completed new utterance allows prepare_booking once and enters readback", async () => {
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    expect(harness.primary.isTranscriptionRequested()).toBe(true);

    await enterReservationClarification(harness);
    harness.sendModelAudio();
    // Caller speaks a genuine new utterance (>= 300ms trailing silence) with NO transcript.
    await harness.sendSpeech(400);
    await harness.sendSilence(320);

    harness.sendToolCall(
      harness.primary,
      "c2",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await hflush(harness);
    expect(harness.proposals).toHaveLength(1);
    expect(harness.tools).toEqual(["prepare_booking"]);
    expect(harness.responseFor(harness.primary, "c2")).toMatchObject({
      outcome: "ok",
    });

    harness.sendToolCall(harness.primary, "pc1", "present_confirmation", {
      proposal_ref: "prop_1",
    });
    await hflush(harness);
    expect(harness.tools).toEqual(["prepare_booking", "present_confirmation"]);
    expect(harness.readbacks).toHaveLength(1);
  });

  it("transcription OFF (default Gemini Live): #5008 baseline allows once after model audio + non-echo onset, enters readback, and never double-counts", async () => {
    harness = setupRoute({ enableMainDialogueInputTranscription: false });
    expect(harness.primary.isTranscriptionRequested()).toBe(false);

    harness.sendToolCall(
      harness.primary,
      "c1",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.proposals).toHaveLength(0);
    expect(harness.tools).toEqual([]);
    expectTimingClarification(harness.responseFor(harness.primary, "c1"), {
      count: 1,
    });

    harness.sendModelAudio();
    await harness.sendSpeech(400);
    await harness.sendSilence(320);

    harness.sendToolCall(
      harness.primary,
      "c2",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.proposals).toHaveLength(1);
    expect(harness.tools).toEqual(["prepare_booking"]);

    harness.sendToolCall(harness.primary, "pc1", "present_confirmation", {
      proposal_ref: "prop_1",
    });
    await harness.flushAsync();
    expect(harness.readbacks).toHaveLength(1);

    // Back-to-back resend stays blocked and clarification_count increments cleanly (no double-count).
    harness.sendToolCall(
      harness.primary,
      "c3",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.proposals).toHaveLength(2);
    expect(harness.tools).toEqual(["prepare_booking", "present_confirmation"]);
    expectTimingClarification(harness.responseFor(harness.primary, "c3"), {
      count: 2,
    });
  });

  it("Condition 1: zero proposals and zero executions before the new utterance finishes (including intra-utterance silence < 300ms)", async () => {
    for (const [speechMs, silenceMs] of [
      [20, 0],
      [200, 0],
      [400, 200],
      [400, 280],
    ] as const) {
      harness = setupRoute({ enableMainDialogueInputTranscription: true });
      await enterReservationClarification(harness);
      harness.sendModelAudio();
      await harness.sendSpeech(speechMs);
      if (silenceMs > 0) await harness.sendSilence(silenceMs);

      harness.sendToolCall(
        harness.primary,
        "c2",
        "prepare_booking",
        ON_DEMAND_ARGS,
      );
      await harness.flushAsync();
      expect(harness.proposals, `${speechMs}/${silenceMs}`).toHaveLength(0);
      expect(harness.tools, `${speechMs}/${silenceMs}`).toEqual([]);
      expectTimingClarification(harness.responseFor(harness.primary, "c2"), {
        count: 2,
        expectedMode: "scheduled",
      });

      // Merely finishing that interrupted utterance without a fresh clarification audio must NOT unlock.
      await harness.sendSilence(400);
      harness.sendToolCall(
        harness.primary,
        "c3",
        "prepare_booking",
        ON_DEMAND_ARGS,
      );
      await harness.flushAsync();
      expect(
        harness.proposals,
        `${speechMs}/${silenceMs} after end`,
      ).toHaveLength(0);
      expect(harness.tools, `${speechMs}/${silenceMs} after end`).toEqual([]);
      harness.close();
      harness = undefined;
    }
  });

  it("Condition 2: empty/whitespace transcript does not re-block, resend c3 stays blocked, and scheduled/reject/correct clear unused pass", async () => {
    // Empty whitespace transcript after completed utterance still unlocks once.
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    await enterReservationClarification(harness);
    harness.sendModelAudio();
    await harness.sendSpeech(400);
    await harness.sendSilence(320);
    harness.sendTranscript(harness.primary, "   ", true);
    harness.sendToolCall(
      harness.primary,
      "c2",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual(["prepare_booking"]);

    // Back-to-back resend c3 stays blocked.
    harness.sendToolCall(
      harness.primary,
      "c3",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual(["prepare_booking"]);
    expectTimingClarification(harness.responseFor(harness.primary, "c3"), {
      count: 2,
      expectedMode: "scheduled",
    });
    harness.close();
    harness = undefined;

    // prepare_booking(scheduled) clears any unused missing-transcript pass.
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    await enterReservationClarification(harness);
    harness.sendModelAudio();
    await harness.sendSpeech(400);
    await harness.sendSilence(320);
    harness.sendToolCall(
      harness.primary,
      "cs",
      "prepare_booking",
      SCHEDULED_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual(["prepare_booking"]);
    harness.sendToolCall(
      harness.primary,
      "c2",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual(["prepare_booking"]);
    expectTimingClarification(harness.responseFor(harness.primary, "c2"), {
      count: 2,
      expectedMode: "scheduled",
    });
    harness.close();
    harness = undefined;

    // Confirmation rejection / correction clears any unused missing-transcript pass.
    for (const decision of ["reject", "correct"] as const) {
      harness = setupRoute({ enableMainDialogueInputTranscription: true });
      await enterReservationClarification(harness);
      harness.sendModelAudio();
      await harness.sendSpeech(400);
      await harness.sendSilence(320);
      harness.sendToolCall(harness.primary, "rc", "respond_to_confirmation", {
        proposal_ref: "prop_1",
        decision,
      });
      harness.sendToolCall(
        harness.primary,
        "c2",
        "prepare_booking",
        ON_DEMAND_ARGS,
      );
      await harness.flushAsync();
      expect(harness.proposals.length, decision).toBe(1);
      expect(harness.tools, decision).toEqual(["respond_to_confirmation"]);
      expectTimingClarification(harness.responseFor(harness.primary, "c2"), {
        count: 2,
        expectedMode: "scheduled",
      });
      harness.close();
      harness = undefined;
    }
  });

  it("Condition 3: reiterated reservation (single or split) still requires scheduled; non-unlocking transcripts revoke fallback; explicit immediate unlocks", async () => {
    // Single chunk reservation reiteration.
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    await enterReservationClarification(harness);
    harness.sendModelAudio();
    await harness.sendSpeech(400);
    await harness.sendSilence(320);
    harness.sendTranscript(harness.primary, "我要預約明天早上八點", true);
    harness.sendToolCall(
      harness.primary,
      "c2",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual([]);
    expectTimingClarification(harness.responseFor(harness.primary, "c2"), {
      count: 2,
      expectedMode: "scheduled",
    });
    harness.sendToolCall(
      harness.primary,
      "cs",
      "prepare_booking",
      SCHEDULED_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual(["prepare_booking"]);
    harness.close();
    harness = undefined;

    // Split chunk reservation reiteration arriving mid-utterance and after speech end.
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    await enterReservationClarification(harness);
    harness.sendModelAudio();
    await harness.sendSpeech(200);
    harness.sendTranscript(harness.primary, "我要預約", false);
    await harness.sendSpeech(200);
    await harness.sendSilence(320);
    harness.sendTranscript(harness.primary, "明天早上八點", true);
    harness.sendToolCall(
      harness.primary,
      "c2",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual([]);
    expectTimingClarification(harness.responseFor(harness.primary, "c2"), {
      count: 2,
      expectedMode: "scheduled",
    });
    harness.close();
    harness = undefined;

    // Non-unlocking transcripts revoke fallback and remain blocked.
    for (const phrase of ["不要現在", "對", "從台北車站上車"]) {
      harness = setupRoute({ enableMainDialogueInputTranscription: true });
      await enterReservationClarification(harness);
      harness.sendModelAudio();
      await harness.sendSpeech(400);
      await harness.sendSilence(320);
      harness.sendTranscript(harness.primary, phrase, true);
      harness.sendToolCall(
        harness.primary,
        "c2",
        "prepare_booking",
        ON_DEMAND_ARGS,
      );
      await harness.flushAsync();
      expect(harness.tools, phrase).toEqual([]);
      expectTimingClarification(harness.responseFor(harness.primary, "c2"), {
        count: 2,
        expectedMode: "scheduled",
      });
      harness.close();
      harness = undefined;
    }

    // Unfinished "現在" + "不行" revokes fallback.
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    await enterReservationClarification(harness);
    harness.sendModelAudio();
    await harness.sendSpeech(400);
    harness.sendSilence(320);
    harness.sendTranscript(harness.primary, "現在", false);
    harness.sendTranscript(harness.primary, "不行", true);
    harness.sendToolCall(
      harness.primary,
      "c2",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual([]);
    harness.close();
    harness = undefined;

    // Explicit immediate unlocks per R3.
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    await enterReservationClarification(harness);
    harness.sendModelAudio();
    await harness.sendSpeech(400);
    await harness.sendSilence(320);
    harness.sendTranscript(harness.primary, "現在就要", true);
    harness.sendToolCall(
      harness.primary,
      "c2",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual(["prepare_booking"]);
  });

  it("Condition 4: echo, model playback/silent/sub-ulaw/queued-dropped/bundled audio, old late tail, sink.clear, muteCurrentTurn, resend, and reconnect never unlock", async () => {
    // 4a. Echo frames rejected by echoReference followed by 320ms silence.
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    await enterReservationClarification(harness);
    harness.sendModelAudio();
    const routeInternal = harness.route as unknown as {
      fence: VoiceMediaOutputFence;
      echoReference:
        | { isLikelyEcho: () => boolean; dispose: () => void }
        | undefined;
    };
    routeInternal.echoReference = {
      isLikelyEcho: () => true,
      dispose: () => undefined,
    };
    await harness.sendSpeech(400);
    await harness.sendSilence(320);
    harness.sendToolCall(
      harness.primary,
      "c_echo",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual([]);
    // Genuine non-echo speech after a fresh clarification audio unlocks once.
    harness.sendModelAudio();
    routeInternal.echoReference = {
      isLikelyEcho: () => false,
      dispose: () => undefined,
    };
    await harness.sendSpeech(400);
    await harness.sendSilence(320);
    harness.sendToolCall(
      harness.primary,
      "c_real",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual(["prepare_booking"]);
    harness.close();
    harness = undefined;

    // 4b. Model playback alone (no caller speech).
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    await enterReservationClarification(harness);
    harness.sendModelAudio();
    await harness.sendSilence(600);
    harness.sendToolCall(
      harness.primary,
      "c2",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual([]);
    harness.close();
    harness = undefined;

    // 4c. Silent / all-zero and sub-u-law model audio do not satisfy clarification playback.
    for (const [label, pcm] of [
      ["all_zero", MODEL_20MS_SILENT_PCM],
      ["sub_ulaw", MODEL_20MS_SUB_ULAW_PCM],
    ] as const) {
      harness = setupRoute({ enableMainDialogueInputTranscription: true });
      await enterReservationClarification(harness);
      harness.sendModelAudio(harness.primary, pcm);
      await harness.sendSpeech(400);
      await harness.sendSilence(320);
      harness.sendToolCall(
        harness.primary,
        "c2",
        "prepare_booking",
        ON_DEMAND_ARGS,
      );
      await harness.flushAsync();
      expect(harness.tools, label).toEqual([]);
      harness.close();
      harness = undefined;
    }

    // 4d. MEDIA_XOFF queued + FLUSH_MEDIA dropped model audio does not satisfy clarification playback.
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    await enterReservationClarification(harness);
    harness.carrier.receive("MEDIA_XOFF");
    harness.sendModelAudio();
    harness.media.flush();
    harness.carrier.receive("MEDIA_XON");
    await harness.sendSpeech(400);
    await harness.sendSilence(320);
    harness.sendToolCall(
      harness.primary,
      "c2",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual([]);
    harness.close();
    harness = undefined;

    // 4e. Same-message audio bundled with blocked toolCall does not satisfy clarification playback.
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    await harness.sendSpeech(400);
    await harness.sendSilence(1040);
    harness.sendTranscript(harness.primary, "我要預約明天早上六點半", true);
    harness.primary.message({
      toolCall: {
        functionCalls: [
          { id: "c1_bundle", name: "prepare_booking", args: ON_DEMAND_ARGS },
        ],
      },
      serverContent: {
        modelTurn: {
          parts: [
            {
              inlineData: {
                mimeType: "audio/pcm;rate=24000",
                data: MODEL_20MS_NON_SILENT_PCM,
              },
            },
          ],
        },
        turnComplete: true,
      },
    });
    await harness.sendSpeech(400);
    await harness.sendSilence(320);
    harness.sendToolCall(
      harness.primary,
      "c2",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual([]);
    harness.close();
    harness = undefined;

    // 4f. Old utterance late tail (brief <300ms pause inside old utterance, then tail + end).
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    await harness.sendSpeech(400);
    await harness.sendSilence(100);
    harness.sendTranscript(harness.primary, "我要預約明天早上六點半", true);
    harness.sendToolCall(
      harness.primary,
      "c1",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    harness.sendModelAudio();
    await harness.sendSpeech(200);
    await harness.sendSilence(320);
    harness.sendToolCall(
      harness.primary,
      "c2",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual([]);
    harness.close();
    harness = undefined;

    // 4g. Pre-clarification u2 starting before c1 (leadMs=20, tailMs=380) continuing across c1.
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    await harness.sendSpeech(400);
    await harness.sendSilence(1040);
    harness.sendTranscript(harness.primary, "我要預約明天早上六點半", true);
    await harness.sendSpeech(20);
    harness.sendToolCall(
      harness.primary,
      "c1",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.sendSpeech(380);
    harness.sendModelAudio();
    await harness.sendSilence(320);
    harness.sendToolCall(
      harness.primary,
      "c2",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual([]);
    harness.close();
    harness = undefined;

    // 4h. sink.clear() / fence.localClear() without genuine new caller speech.
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    await enterReservationClarification(harness);
    harness.sendModelAudio();
    (
      harness.route as unknown as { fence: VoiceMediaOutputFence }
    ).fence.localClear();
    await harness.sendSilence(400);
    harness.sendToolCall(
      harness.primary,
      "c2",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual([]);
    harness.close();
    harness = undefined;

    // 4i. muteCurrentTurn() / serverContent.interrupted: true.
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    await enterReservationClarification(harness);
    harness.sendModelAudio();
    harness.primary.message({ serverContent: { interrupted: true } });
    harness.primary.message({ serverContent: { turnComplete: true } });
    await harness.sendSilence(400);
    harness.sendToolCall(
      harness.primary,
      "c2",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual([]);
    harness.close();
    harness = undefined;

    // 4j. Back-to-back resends c1/c2/c3 without new speech.
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    await enterReservationClarification(harness);
    harness.sendToolCall(
      harness.primary,
      "c2",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    harness.sendToolCall(
      harness.primary,
      "c3",
      "prepare_booking",
      ON_DEMAND_ARGS,
    );
    await harness.flushAsync();
    expect(harness.tools).toEqual([]);
    harness.close();
    harness = undefined;

    // 4k. Disconnect/reconnect during and after new speech clears fallback while preserving lock.
    harness = setupRoute({ enableMainDialogueInputTranscription: true });
    await enterReservationClarification(harness);
    harness.sendModelAudio();
    await harness.sendSpeech(400);
    const r1 = harness.session.reconnect();
    const wire2 = harness.wires[1]!;
    wire2.open("sb-route-2");
    await r1;
    await harness.sendSilence(400);
    harness.sendToolCall(wire2, "c2", "prepare_booking", ON_DEMAND_ARGS);
    await harness.flushAsync();
    expect(harness.tools).toEqual([]);

    harness.sendModelAudio(wire2);
    await harness.sendSpeech(400);
    await harness.sendSilence(320);
    const r2 = harness.session.reconnect();
    const wire3 = harness.wires[2]!;
    wire3.open("sb-route-3");
    await r2;
    harness.sendToolCall(wire3, "c3", "prepare_booking", ON_DEMAND_ARGS);
    await harness.flushAsync();
    expect(harness.tools).toEqual([]);
  });
});

async function hflush(h: RouteHarness) {
  await h.flushAsync();
}

describe("BookingTimingIntentTracker external speech-boundary unit tests", () => {
  it("keeps speech boundaries as no-ops when enableExternalSpeechBoundaries is not called", () => {
    const tracker = new BookingTimingIntentTracker();
    tracker.recordChunk("我要預約明天早上六點半", true);
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c1")).not.toBeNull();
    expect(tracker.getAwaitingSpeechFallbackAudioGeneration()).toBeNull();
    expect(tracker.noteModelAudioForSpeechFallback()).toBe(false);
    tracker.noteCallerSpeechStarted();
    tracker.noteCallerSpeechEnded();
    expect(tracker.wouldBlockToolCall(ON_DEMAND_CALL)).toBe(true);
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c2")).not.toBeNull();
  });

  it("enforces exact single-use state machine transitions, idempotency, non-PII snapshots, and reset", () => {
    const tracker = new BookingTimingIntentTracker();
    tracker.enableExternalSpeechBoundaries();

    tracker.recordChunk("我要預約明天早上八點", true);
    const c1 = tracker.checkToolCall(ON_DEMAND_CALL, "c1");
    expect(c1?.outcome).toBe("needs_input");
    expect(c1?.data.clarification_count).toBe(1);

    const gen1 = tracker.getAwaitingSpeechFallbackAudioGeneration();
    expect(gen1).not.toBeNull();
    // Stale generation ignored.
    expect(tracker.noteModelAudioForSpeechFallback(gen1! - 1)).toBe(false);
    // Matching generation advances awaiting_audio -> awaiting_speech_start without affecting R4 counter.
    expect(tracker.noteModelAudioForSpeechFallback(gen1!)).toBe(true);
    expect(tracker.noteModelAudioForSpeechFallback(gen1!)).toBe(false);
    expect(tracker.getSnapshot()).toEqual({
      needsClarification: true,
      clarificationCount: 1,
      escalationRequired: false,
    });

    // Duplicate end while not in speech is a no-op.
    tracker.noteCallerSpeechEnded();
    expect(tracker.wouldBlockToolCall(ON_DEMAND_CALL)).toBe(true);

    // Start + duplicate start stay awaiting_speech_end.
    tracker.noteCallerSpeechStarted();
    tracker.noteCallerSpeechStarted();
    expect(tracker.wouldBlockToolCall(ON_DEMAND_CALL)).toBe(true);

    // End moves to completed_without_transcript -> single-use unlock.
    tracker.noteCallerSpeechEnded();
    tracker.noteCallerSpeechEnded();
    expect(tracker.wouldBlockToolCall(ON_DEMAND_CALL)).toBe(false);
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();
    // Consumed -> next resend blocked.
    expect(tracker.wouldBlockToolCall(ON_DEMAND_CALL)).toBe(true);
    const c3 = tracker.checkToolCall(ON_DEMAND_CALL, "c3");
    expect(c3?.outcome).toBe("needs_input");
    // R4 count stayed 1 because noteModelAudioForSpeechFallback did not bump modelSpokeSinceClarification.
    expect(c3?.data.clarification_count).toBe(1);

    // Reject and scheduled clear an unused fallback.
    tracker.noteModelAudioForSpeechFallback();
    tracker.noteCallerSpeechStarted();
    tracker.noteCallerSpeechEnded();
    expect(tracker.wouldBlockToolCall(ON_DEMAND_CALL)).toBe(false);
    expect(tracker.checkToolCall(REJECT_CALL, "rj1")).toBeNull();
    expect(tracker.wouldBlockToolCall(ON_DEMAND_CALL)).toBe(true);

    tracker.checkToolCall(ON_DEMAND_CALL, "c4");
    tracker.noteModelAudioForSpeechFallback();
    tracker.noteCallerSpeechStarted();
    tracker.noteCallerSpeechEnded();
    expect(tracker.wouldBlockToolCall(ON_DEMAND_CALL)).toBe(false);
    expect(tracker.checkToolCall(SCHEDULED_CALL, "sc1")).toBeNull();
    expect(tracker.wouldBlockToolCall(ON_DEMAND_CALL)).toBe(true);

    // Disconnect clears fallback but keeps lock.
    tracker.checkToolCall(ON_DEMAND_CALL, "c5");
    tracker.noteModelAudioForSpeechFallback();
    tracker.noteCallerSpeechStarted();
    tracker.noteCallerSpeechEnded();
    expect(tracker.wouldBlockToolCall(ON_DEMAND_CALL)).toBe(false);
    tracker.noteCallerSpeechDisconnected();
    expect(tracker.wouldBlockToolCall(ON_DEMAND_CALL)).toBe(true);

    // Reset clears everything cleanly while keeping external speech boundaries enabled.
    tracker.reset();
    expect(tracker.getSnapshot()).toEqual({
      needsClarification: false,
      clarificationCount: 0,
      escalationRequired: false,
    });
    tracker.recordChunk("明天早上八點", true);
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c6")?.outcome).toBe(
      "needs_input",
    );
    expect(tracker.getAwaitingSpeechFallbackAudioGeneration()).not.toBeNull();
  });
});
