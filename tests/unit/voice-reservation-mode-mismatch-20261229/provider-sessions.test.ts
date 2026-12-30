import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type {
  NativeVoiceDuplexEvent,
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import {
  TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
  TIMING_MODE_MISMATCH_ESCALATION_ACTION,
} from "../../../apps/voice-media-worker/src/providers/native-voice/booking-timing-intent";

interface WireDouble {
  readonly transport: NativeVoiceTransportLike;
  readonly sent: Record<string, unknown>[];
  closed: boolean;
  open(): void;
  message(payload: Record<string, unknown>): void;
  close(): void;
}

function createWire(): WireDouble {
  const listeners = new Map<
    string,
    Array<(event: NativeVoiceTransportEvent) => void>
  >();
  const sent: Record<string, unknown>[] = [];
  let closed = false;
  const emit = (type: string, event: NativeVoiceTransportEvent = {}) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };
  return {
    sent,
    get closed() {
      return closed;
    },
    transport: {
      send(data) {
        if (typeof data === "string") {
          sent.push(JSON.parse(data) as Record<string, unknown>);
        }
      },
      close() {
        if (closed) return;
        closed = true;
        emit("close");
      },
      addEventListener(type, listener) {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
    },
    open() {
      emit("open");
    },
    message(payload) {
      emit("message", { data: JSON.stringify(payload) });
    },
    close() {
      if (closed) return;
      closed = true;
      emit("close");
    },
  };
}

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
    pickup_at: "2026-12-30T06:30:00+08:00",
    time_zone: "Asia/Taipei",
  },
  passenger_count: 1,
};

const CHANGE_TO_ON_DEMAND_ARGS = {
  booking_ref: "bkg_existing_1",
  changes: {
    timing: { mode: "on_demand" as const },
  },
};

const CANCEL_ARGS = {
  booking_ref: "bkg_existing_1",
  reason: "行程取消",
};

const HANDOFF_ARGS = {
  initiated_by: "customer_request" as const,
  reason_summary: "customer_requested",
  customer_goal: "確認出發時間",
};

const CLUE_COUNTEREXAMPLES = [
  "我要預約明天早上六點半的一般計程車",
  "請問可以幫我預約明天早上六點半的車嗎",
  "我要預約明天早上六點半，不要馬上出發",
  "不是明天是後天早上六點半",
  "請十分鐘後來接我",
  "我要預約明天早上六點半，不是要馬上出發",
  "明天早上六點半，不要現在馬上出發",
  "請問可以預約司機明天早上六點半來接我嗎",
  "請三天後來接我",
  "半個鐘頭後來接我",
  "我要預約明天早上六點半從我現在的位置上車",
  "我要預約明天早上六點半，不是要你馬上派車",
  "我要預約明天早上六點半，不是七點半",
  "不是預約明天是後天早上六點半",
  "幫我看看能不能預約明天早上六點半",
  "我想預約明天早上六點半的車請問在哪裡等",
  "再等十分鐘來接我",
  "晚點再來接我",
  "晚一點再來接我",
  "稍後再來接我",
  "幾分鐘後來接我",
  "幾小時後來接我",
  "下星期一早上八點",
] as const;

const NON_UNLOCK_FOLLOWUPS = [
  "從我現在的位置上車",
  "不是要你馬上派車",
  "我不要你現在派車",
  "現在不行",
  "不是現在",
  "不要現在",
  "對",
  "從台北車站上車",
] as const;

function createGeminiRig() {
  const wires: WireDouble[] = [];
  const events: NativeVoiceDuplexEvent[] = [];
  const session = new GeminiLiveDuplexSession(
    () => {
      const wire = createWire();
      wires.push(wire);
      return wire.transport;
    },
    {
      url: "wss://example.invalid/gemini",
      headers: {},
      model: "gemini-live-2.5-flash-native-audio",
      voice: "Aoede",
      now: () => new Date("2026-12-29T05:00:00Z"),
      enableMainDialogueInputTranscription: true,
    },
  );
  session.onEvent((event) => events.push(event));

  const connect = async (sessionId = "gem-sess-1") => {
    const ready = session.connect();
    const wire = wires.at(-1)!;
    wire.open();
    wire.message({ setupComplete: { sessionId } });
    await ready;
    return wire;
  };

  const reconnect = async (sessionId = "gem-sess-2") => {
    const ready = session.reconnect();
    const wire = wires.at(-1)!;
    wire.open();
    wire.message({ setupComplete: { sessionId } });
    await ready;
    return wire;
  };

  const say = (wire: WireDouble, text: string, finished = true) => {
    wire.message({
      serverContent: { inputTranscription: { text, finished } },
    });
  };

  const callTool = (
    wire: WireDouble,
    id: string,
    name: string,
    args: Record<string, unknown>,
  ) => {
    wire.message({ toolCall: { functionCalls: [{ id, name, args }] } });
  };

  const toolResponses = (wire: WireDouble) =>
    wire.sent
      .filter((frame) => "toolResponse" in frame)
      .map(
        (frame) =>
          (
            frame.toolResponse as {
              functionResponses: Array<{
                id: string;
                name: string;
                response: Record<string, unknown>;
              }>;
            }
          ).functionResponses[0]!,
      );

  const proposals = () => events.filter((e) => e.kind === "tool_proposal");

  const playModelAudio = (wire: WireDouble) => {
    wire.message({
      serverContent: {
        modelTurn: {
          parts: [
            {
              inlineData: {
                mimeType: "audio/pcm;rate=24000",
                data: Buffer.from(Int16Array.of(500, 500, 500).buffer).toString(
                  "base64",
                ),
              },
            },
          ],
        },
        turnComplete: true,
      },
    });
  };

  return {
    session,
    wires,
    events,
    connect,
    reconnect,
    say,
    callTool,
    toolResponses,
    proposals,
    playModelAudio,
  };
}

function createOpenAiRig(enableTranscription = true) {
  const wires: WireDouble[] = [];
  const events: NativeVoiceDuplexEvent[] = [];
  let seq = 0;
  let respSeq = 0;
  const session = new OpenAiRealtimeDuplexSession(
    () => {
      const wire = createWire();
      wires.push(wire);
      return wire.transport;
    },
    "wss://example.invalid/openai",
    "offline-test-token",
    undefined,
    { now: () => new Date("2026-12-29T05:00:00Z") },
  );
  if (enableTranscription) {
    session.configureInputTranscription("whisper-1");
  }
  session.onEvent((event) => events.push(event));

  const sendServer = (wire: WireDouble, event: Record<string, unknown>) => {
    wire.message({ event_id: `evt_${++seq}`, ...event });
  };

  const connect = async (sessionId = "oai-sess-1") => {
    const ready = session.connect();
    const wire = wires.at(-1)!;
    wire.open();
    sendServer(wire, {
      type: "session.created",
      session: { id: sessionId, type: "realtime" },
    });
    await ready;
    return wire;
  };

  const reconnect = async (sessionId = "oai-sess-2") => {
    const ready = session.reconnect();
    const wire = wires.at(-1)!;
    wire.open();
    sendServer(wire, {
      type: "session.created",
      session: { id: sessionId, type: "realtime" },
    });
    await ready;
    return wire;
  };

  const speechStart = (wire: WireDouble, itemId: string) => {
    sendServer(wire, {
      type: "input_audio_buffer.speech_started",
      audio_start_ms: 0,
      item_id: itemId,
    });
  };

  const speechStop = (wire: WireDouble, itemId: string) => {
    sendServer(wire, {
      type: "input_audio_buffer.speech_stopped",
      audio_end_ms: 1000,
      item_id: itemId,
    });
  };

  const transcribe = (
    wire: WireDouble,
    itemId: string,
    transcript: string,
    contentIndex = 0,
  ) => {
    sendServer(wire, {
      type: "conversation.item.input_audio_transcription.completed",
      item_id: itemId,
      content_index: contentIndex,
      transcript,
    });
  };

  const say = (wire: WireDouble, itemId: string, transcript: string) => {
    speechStart(wire, itemId);
    speechStop(wire, itemId);
    transcribe(wire, itemId, transcript);
  };

  const playModelAudio = (
    wire: WireDouble,
    delta = Buffer.from(Uint8Array.of(0x7f, 0x7e)).toString("base64"),
  ) => {
    const responseId = `resp_audio_${++respSeq}`;
    sendServer(wire, {
      type: "response.created",
      response: { id: responseId, status: "in_progress" },
    });
    sendServer(wire, {
      type: "response.output_audio.delta",
      response_id: responseId,
      item_id: `item_${responseId}`,
      output_index: 0,
      content_index: 0,
      delta,
    });
    sendServer(wire, {
      type: "response.done",
      response: { id: responseId, status: "completed", output: [] },
    });
  };

  const callTool = (
    wire: WireDouble,
    callId: string,
    name: string,
    args: Record<string, unknown>,
  ) => {
    const responseId = `resp_${++respSeq}`;
    sendServer(wire, {
      type: "response.created",
      response: { id: responseId, status: "in_progress" },
    });
    sendServer(wire, {
      type: "response.function_call_arguments.done",
      response_id: responseId,
      item_id: `item_${callId}`,
      output_index: 0,
      call_id: callId,
      name,
      arguments: JSON.stringify(args),
    });
    sendServer(wire, {
      type: "response.done",
      response: { id: responseId, status: "completed", output: [] },
    });
    return responseId;
  };

  const functionOutputs = (wire: WireDouble) =>
    wire.sent
      .filter(
        (frame) =>
          frame.type === "conversation.item.create" &&
          (frame.item as { type?: string } | undefined)?.type ===
            "function_call_output",
      )
      .map((frame) => {
        const item = frame.item as { call_id: string; output: string };
        return {
          call_id: item.call_id,
          response: JSON.parse(item.output) as Record<string, unknown>,
        };
      });

  const responseCreates = (wire: WireDouble) =>
    wire.sent.filter((frame) => frame.type === "response.create");

  const proposals = () => events.filter((e) => e.kind === "tool_proposal");

  return {
    session,
    wires,
    events,
    sendServer,
    connect,
    reconnect,
    speechStart,
    speechStop,
    transcribe,
    say,
    playModelAudio,
    callTool,
    functionOutputs,
    responseCreates,
    proposals,
  };
}

function expectStandardClarification(
  response: Record<string, unknown>,
  correlationRef: string,
  expectedCount: number,
) {
  expect(response).toMatchObject({
    tool: "prepare_booking",
    outcome: "needs_input",
    retryable: true,
    suggested_next_actions: ["prepare_booking"],
    correlation_ref: correlationRef,
    data: {
      clarification_required: true,
      reason: "timing_mode_mismatch",
      requested_mode: "on_demand",
      expected_mode: "scheduled",
      clarification_count: expectedCount,
      escalation_recommended: false,
      action_required: TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
    },
  });
}

describe("VOICE-RESERVATION-MODE-MISMATCH-20261229: GeminiLiveDuplexSession (R1-R4)", () => {
  it("blocks all Round 1-3 clue counterexamples with zero proposals on c1/c2/c3", async () => {
    for (const sentence of CLUE_COUNTEREXAMPLES) {
      const rig = createGeminiRig();
      try {
        const wire = await rig.connect("gem-clue");
        rig.say(wire, sentence);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), sentence).toHaveLength(0);
        const resps = rig.toolResponses(wire);
        expect(resps, sentence).toHaveLength(3);
        expectStandardClarification(resps[0]!.response, "1:c1", 1);
        expectStandardClarification(resps[1]!.response, "1:c2", 1);
        expectStandardClarification(resps[2]!.response, "1:c3", 1);
      } finally {
        rig.session.terminate();
      }
    }
  });

  it("never unlocks on post-clue location, negated-immediate, or neutral follow-ups", async () => {
    for (const followup of NON_UNLOCK_FOLLOWUPS) {
      const rig = createGeminiRig();
      try {
        const wire = await rig.connect("gem-followup");
        rig.say(wire, "我要預約明天早上六點半的一般計程車");
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.playModelAudio(wire);
        rig.say(wire, followup);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), followup).toHaveLength(0);
        expect(rig.toolResponses(wire), followup).toHaveLength(3);
      } finally {
        rig.session.terminate();
      }
    }
  });

  it("stays locked on late tails, interrupted turns, reconnects, and split chunks", async () => {
    // Late tail after model audio
    const lateTail = createGeminiRig();
    try {
      const wire = await lateTail.connect("gem-tail");
      lateTail.say(wire, "我要預約明天早上六點半", false);
      lateTail.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      lateTail.playModelAudio(wire);
      lateTail.say(wire, "的一般計程車", true);
      lateTail.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      lateTail.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(lateTail.proposals()).toHaveLength(0);
      expect(lateTail.toolResponses(wire)).toHaveLength(3);
    } finally {
      lateTail.session.terminate();
    }

    // Interrupted turn + late tail + turnComplete
    const interrupted = createGeminiRig();
    try {
      const wire = await interrupted.connect("gem-int");
      interrupted.say(wire, "我要預約明天早上六點半", false);
      interrupted.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      wire.message({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: Buffer.from(
                    Int16Array.of(500, 500, 500).buffer,
                  ).toString("base64"),
                },
              },
            ],
          },
          interrupted: true,
        },
      });
      interrupted.say(wire, "的一般計程車", true);
      wire.message({ serverContent: { turnComplete: true } });
      interrupted.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      interrupted.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(interrupted.proposals()).toHaveLength(0);
      expect(interrupted.toolResponses(wire)).toHaveLength(3);
    } finally {
      interrupted.session.terminate();
    }

    // Reconnect preserves lock
    const reconnected = createGeminiRig();
    try {
      const w1 = await reconnected.connect("gem-r1");
      reconnected.say(w1, "我要預約明天早上六點半", false);
      reconnected.callTool(w1, "c1", "prepare_booking", ON_DEMAND_ARGS);
      const w2 = await reconnected.reconnect("gem-r2");
      reconnected.say(w2, "的一般計程車", true);
      reconnected.callTool(w2, "c2", "prepare_booking", ON_DEMAND_ARGS);
      reconnected.callTool(w2, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconnected.proposals()).toHaveLength(0);
      expect(reconnected.toolResponses(w2)).toHaveLength(2);
    } finally {
      reconnected.session.terminate();
    }

    // Negated tail split across model audio, interrupted turn, and reconnect (Finding 1)
    const negTail = createGeminiRig();
    try {
      const wire = await negTail.connect("gem-neg-tail");
      negTail.say(wire, "我要預約明天早上六點半，不是要你", false);
      negTail.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      negTail.playModelAudio(wire);
      negTail.say(wire, "馬上派車", true);
      negTail.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      negTail.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(negTail.proposals()).toHaveLength(0);
      expect(negTail.toolResponses(wire)).toHaveLength(3);

      negTail.say(wire, "現在就要", true);
      negTail.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(negTail.proposals()).toHaveLength(1);
    } finally {
      negTail.session.terminate();
    }

    const negInterrupted = createGeminiRig();
    try {
      const wire = await negInterrupted.connect("gem-neg-int");
      negInterrupted.say(wire, "我要預約明天早上六點半，不是要你", false);
      negInterrupted.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      wire.message({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: Buffer.from(
                    Int16Array.of(500, 500, 500).buffer,
                  ).toString("base64"),
                },
              },
            ],
          },
          interrupted: true,
        },
      });
      negInterrupted.say(wire, "馬上派車", true);
      wire.message({ serverContent: { turnComplete: true } });
      negInterrupted.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      negInterrupted.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(negInterrupted.proposals()).toHaveLength(0);
      expect(negInterrupted.toolResponses(wire)).toHaveLength(3);

      negInterrupted.say(wire, "現在就要", true);
      negInterrupted.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(negInterrupted.proposals()).toHaveLength(1);
    } finally {
      negInterrupted.session.terminate();
    }

    const negReconnected = createGeminiRig();
    try {
      const w1 = await negReconnected.connect("gem-neg-r1");
      negReconnected.say(w1, "我要預約明天早上六點半，不是要你", false);
      negReconnected.callTool(w1, "c1", "prepare_booking", ON_DEMAND_ARGS);
      const w2 = await negReconnected.reconnect("gem-neg-r2");
      negReconnected.say(w2, "馬上派車", true);
      negReconnected.callTool(w2, "c2", "prepare_booking", ON_DEMAND_ARGS);
      negReconnected.callTool(w2, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(negReconnected.proposals()).toHaveLength(0);
      expect(negReconnected.toolResponses(w2)).toHaveLength(2);

      negReconnected.say(w2, "現在就要", true);
      negReconnected.callTool(w2, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(negReconnected.proposals()).toHaveLength(1);
      expect(negReconnected.proposals()[0]!.callId).toBe("2:c4");
    } finally {
      negReconnected.session.terminate();
    }

    // Unfinished "現在" before "不行" must not unlock early (Finding 2)
    const unfinishedNow = createGeminiRig();
    try {
      const wire = await unfinishedNow.connect("gem-unfinished-now");
      unfinishedNow.say(wire, "明天", true);
      unfinishedNow.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      unfinishedNow.playModelAudio(wire);
      unfinishedNow.say(wire, "現在", false);
      unfinishedNow.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      unfinishedNow.say(wire, "不行", true);
      unfinishedNow.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(unfinishedNow.proposals()).toHaveLength(0);
      expect(unfinishedNow.toolResponses(wire)).toHaveLength(3);

      unfinishedNow.playModelAudio(wire);
      unfinishedNow.say(wire, "現在", false);
      unfinishedNow.say(wire, "", true);
      unfinishedNow.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(unfinishedNow.proposals()).toHaveLength(1);
    } finally {
      unfinishedNow.session.terminate();
    }

    // Punctuation-separated time and >500-char transcript (Finding 4)
    const chunkedTime = createGeminiRig();
    try {
      const wire = await chunkedTime.connect("gem-chunked-time");
      chunkedTime.say(wire, "6", false);
      chunkedTime.say(wire, ":", false);
      chunkedTime.say(wire, "30 am", true);
      chunkedTime.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      chunkedTime.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      chunkedTime.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(chunkedTime.proposals()).toHaveLength(0);
      expect(chunkedTime.toolResponses(wire)).toHaveLength(3);
    } finally {
      chunkedTime.session.terminate();
    }

    const longGem = createGeminiRig();
    try {
      const wire = await longGem.connect("gem-long");
      longGem.say(wire, `${"好".repeat(499)}明天`, true);
      longGem.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(longGem.proposals()).toHaveLength(0);

      longGem.playModelAudio(wire);
      longGem.say(wire, `現在就要${"好".repeat(500)}不行`, true);
      longGem.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(longGem.proposals()).toHaveLength(0);

      longGem.playModelAudio(wire);
      longGem.say(wire, `${"好".repeat(500)}現在就要`, true);
      longGem.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(longGem.proposals()).toHaveLength(1);
    } finally {
      longGem.session.terminate();
    }

    // R3 literal exception excludes 不要預訂，現在就要
    const literalExc = createGeminiRig();
    try {
      const wire = await literalExc.connect("gem-exc");
      literalExc.say(wire, "明天", true);
      literalExc.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      literalExc.playModelAudio(wire);
      literalExc.say(wire, "不要預訂，現在就要", true);
      literalExc.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      literalExc.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(literalExc.proposals()).toHaveLength(0);

      literalExc.playModelAudio(wire);
      literalExc.say(wire, "不要預約，現在就要", true);
      literalExc.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(literalExc.proposals()).toHaveLength(1);
    } finally {
      literalExc.session.terminate();
    }

    // Split chunks: reiterated reservation and negated "現在" + "不行"
    const split = createGeminiRig();
    try {
      const wire = await split.connect("gem-split");
      split.say(wire, "明天", true);
      split.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      split.playModelAudio(wire);
      split.say(wire, "明天", false);
      split.say(wire, "才要出發", true);
      split.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      split.playModelAudio(wire);
      split.say(wire, "現在", false);
      split.say(wire, "不行", true);
      split.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      split.playModelAudio(wire);
      split.say(wire, "我不要你", false);
      split.say(wire, "現在派車", true);
      split.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(split.proposals()).toHaveLength(0);
      expect(split.toolResponses(wire)).toHaveLength(4);
    } finally {
      split.session.terminate();
    }
  });

  it("allows direct immediate, exception, clue-then-immediate, POI/inquiry recovery, unfinished u1 recovery, and re-locks on new clue", async () => {
    for (const phrase of ["現在就要", "不要預約，現在就要"]) {
      const rig = createGeminiRig();
      try {
        const wire = await rig.connect("gem-allow");
        rig.say(wire, phrase);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), phrase).toHaveLength(1);
      } finally {
        rig.session.terminate();
      }
    }

    // No clue / missing transcript at start
    const neutral = createGeminiRig();
    try {
      const wire = await neutral.connect("gem-neutral");
      neutral.callTool(wire, "c0", "prepare_booking", ON_DEMAND_ARGS);
      expect(neutral.proposals()).toHaveLength(1);
    } finally {
      neutral.session.terminate();
    }

    // Clue -> explicit immediate unlocks -> new clue re-locks
    const unlockCases = [
      ["明天早上六點半", "現在就要出發"],
      ["我想查我明天的預約單", "現在就要"],
      ["我在七點半便利商店要叫車", "現在就要"],
      ["我在七點半星光小築要叫車", "現在就要"],
    ] as const;
    for (const [clue, unlock] of unlockCases) {
      const rig = createGeminiRig();
      try {
        const wire = await rig.connect("gem-unlock");
        rig.say(wire, clue, true);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), clue).toHaveLength(0);

        rig.playModelAudio(wire);
        rig.say(wire, unlock, true);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), `${clue} -> ${unlock}`).toHaveLength(1);

        rig.say(wire, "改後天早上八點");
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), `${clue} -> ${unlock} -> re-lock`).toHaveLength(
          1,
        );
      } finally {
        rig.session.terminate();
      }
    }
  });

  it("escalates on the 3rd clarification separated by model audio without unlocking on_demand", async () => {
    const rig = createGeminiRig();
    try {
      const wire = await rig.connect("gem-r4");
      rig.say(wire, "我要預約明天早上六點半");

      rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      rig.callTool(wire, "c1b", "prepare_booking", ON_DEMAND_ARGS);
      rig.playModelAudio(wire);
      rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      rig.playModelAudio(wire);
      rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);

      expect(rig.proposals()).toHaveLength(0);
      const resps = rig.toolResponses(wire);
      expect(resps).toHaveLength(4);
      expectStandardClarification(resps[0]!.response, "1:c1", 1);
      expectStandardClarification(resps[1]!.response, "1:c1b", 1);
      expectStandardClarification(resps[2]!.response, "1:c2", 2);
      expect(resps[3]!.response).toMatchObject({
        outcome: "needs_input",
        suggested_next_actions: ["prepare_booking", "request_handoff"],
        data: {
          clarification_count: 3,
          escalation_recommended: true,
          action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
        },
      });

      // scheduled, change, cancel, handoff, and explicit immediate still work
      rig.callTool(wire, "c_sched", "prepare_booking", SCHEDULED_ARGS);
      rig.callTool(
        wire,
        "c_chg",
        "prepare_booking_change",
        CHANGE_TO_ON_DEMAND_ARGS,
      );
      rig.callTool(wire, "c_can", "prepare_booking_cancellation", CANCEL_ARGS);
      rig.callTool(wire, "c_ho", "request_handoff", HANDOFF_ARGS);
      expect(rig.proposals()).toHaveLength(4);

      rig.say(wire, "現在就要");
      rig.callTool(wire, "c_now", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(5);
    } finally {
      rig.session.terminate();
    }

    // Same-turn audio chunks without turnComplete still increment R4 count (Finding 5)
    const sameTurn = createGeminiRig();
    try {
      const wire = await sameTurn.connect("gem-r4-same-turn");
      sameTurn.say(wire, "明天", true);
      sameTurn.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      const sendAudioChunk = () =>
        wire.message({
          serverContent: {
            modelTurn: {
              parts: [
                {
                  inlineData: {
                    mimeType: "audio/pcm;rate=24000",
                    data: Buffer.from(
                      Int16Array.of(500, 500, 500).buffer,
                    ).toString("base64"),
                  },
                },
              ],
            },
          },
        });
      sendAudioChunk();
      sameTurn.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      sendAudioChunk();
      sameTurn.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      wire.message({ serverContent: { turnComplete: true } });

      expect(sameTurn.proposals()).toHaveLength(0);
      const resps = sameTurn.toolResponses(wire);
      expect(resps).toHaveLength(3);
      expectStandardClarification(resps[0]!.response, "1:c1", 1);
      expectStandardClarification(resps[1]!.response, "1:c2", 2);
      expect(resps[2]!.response).toMatchObject({
        outcome: "needs_input",
        suggested_next_actions: ["prepare_booking", "request_handoff"],
        data: {
          clarification_count: 3,
          escalation_recommended: true,
          action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
        },
      });
    } finally {
      sameTurn.session.terminate();
    }
  });

  it("isolates state across calls, keeps isolated confirmation unchanged, and leaks zero PII", async () => {
    const secretPhone = "0912345678";
    const rig1 = createGeminiRig();
    const rig2 = createGeminiRig();
    try {
      const wire1 = await rig1.connect("gem-call-1");
      const wire2 = await rig2.connect("gem-call-2");

      rig1.say(wire1, `電話 ${secretPhone} 我要預約明天早上六點半的一般計程車`);
      rig1.callTool(wire1, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig1.proposals()).toHaveLength(0);

      const serializedResp = JSON.stringify(rig1.toolResponses(wire1));
      const serializedEvents = JSON.stringify(rig1.events);
      expect(serializedResp).not.toContain(secretPhone);
      expect(serializedResp).not.toContain("明天早上六點半");
      expect(serializedEvents).not.toContain(secretPhone);
      expect(serializedEvents).not.toContain("明天早上六點半");

      rig2.callTool(wire2, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig2.proposals()).toHaveLength(1);

      const ac = new AbortController();
      rig1.session.requestConfirmationDecision(
        {
          requestId: randomUUID(),
          audio: Uint8Array.of(0x7f, 0x7e),
          instructions: "只判定確認或拒絕",
        },
        ac.signal,
      );
      const childWire = rig1.wires[1]!;
      childWire.open();
      const childSetup = childWire.sent[0] as {
        setup: {
          realtimeInputConfig?: {
            automaticActivityDetection?: { disabled?: boolean };
          };
          inputAudioTranscription?: unknown;
          tools: Array<{ functionDeclarations: Array<{ name: string }> }>;
        };
      };
      expect(
        childSetup.setup.realtimeInputConfig?.automaticActivityDetection
          ?.disabled,
      ).toBe(true);
      expect(childSetup.setup.inputAudioTranscription).toEqual({});
      expect(
        childSetup.setup.tools[0]!.functionDeclarations.map((d) => d.name),
      ).toEqual(["respond_to_confirmation"]);
      childWire.message({ setupComplete: { sessionId: "gem-iso-1" } });
      await Promise.resolve();
      childWire.message({
        serverContent: { inputTranscription: { text: "好", finished: true } },
      });
      childWire.message({
        toolCall: {
          functionCalls: [
            {
              id: "iso_call",
              name: "respond_to_confirmation",
              args: { proposal_ref: "prop-1", decision: "confirm" },
            },
          ],
        },
      });
      expect(
        rig1.events.some(
          (e) =>
            e.kind === "tool_proposal" &&
            e.proposal.name === "respond_to_confirmation",
        ),
      ).toBe(true);
      ac.abort();
    } finally {
      rig1.session.terminate();
      rig2.session.terminate();
    }
  });
});

describe("VOICE-RESERVATION-MODE-MISMATCH-20261229: OpenAiRealtimeDuplexSession (R1-R4)", () => {
  it("blocks all Round 1-3 clue counterexamples with zero proposals on c1/c2/c3", async () => {
    for (const sentence of CLUE_COUNTEREXAMPLES) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect("oai-clue");
        rig.say(wire, "u1", sentence);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), sentence).toHaveLength(0);
        const outputs = rig.functionOutputs(wire);
        expect(outputs, sentence).toHaveLength(3);
        expectStandardClarification(outputs[0]!.response, "c1", 1);
        expectStandardClarification(outputs[1]!.response, "c2", 1);
        expectStandardClarification(outputs[2]!.response, "c3", 1);
        expect(rig.responseCreates(wire), sentence).toHaveLength(1);
      } finally {
        rig.session.terminate();
      }
    }
  });

  it("never unlocks on post-clue location, negated-immediate, or neutral follow-ups", async () => {
    for (const followup of NON_UNLOCK_FOLLOWUPS) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect("oai-followup");
        rig.say(wire, "u1", "我要預約明天早上六點半的一般計程車");
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.playModelAudio(wire);
        rig.say(wire, "u2", followup);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), followup).toHaveLength(0);
        expect(rig.functionOutputs(wire), followup).toHaveLength(3);
      } finally {
        rig.session.terminate();
      }
    }
  });

  it("stays locked on out-of-order transcripts and across reconnects", async () => {
    for (const neutralItem of ["從台北車站上車", "從我現在的位置上車"]) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect("oai-ooo");
        rig.speechStart(wire, "u1");
        rig.speechStop(wire, "u1");
        rig.say(wire, "u2", neutralItem);
        rig.transcribe(wire, "u1", "我要預約明天早上六點半的一般計程車");
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), neutralItem).toHaveLength(0);
        expect(rig.functionOutputs(wire), neutralItem).toHaveLength(2);
      } finally {
        rig.session.terminate();
      }
    }

    // Forward stale immediate u1="現在就要" arriving after u2="明天" (Finding 3)
    const staleNow = createOpenAiRig(true);
    try {
      const wire = await staleNow.connect("oai-stale-now");
      staleNow.speechStart(wire, "u1");
      staleNow.speechStop(wire, "u1");
      staleNow.say(wire, "u2", "明天");
      staleNow.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      staleNow.playModelAudio(wire);
      staleNow.transcribe(wire, "u1", "現在就要");
      staleNow.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      staleNow.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        staleNow.session
          .getLatestUtteranceRefs()
          .map((r) => [r.inputItemId, r.inputSequence]),
      ).toEqual([
        ["u1", 1],
        ["u2", 2],
      ]);
      expect(staleNow.proposals()).toHaveLength(0);
      expect(staleNow.functionOutputs(wire)).toHaveLength(3);
    } finally {
      staleNow.session.terminate();
    }

    // In-order control: u1="現在就要", u2="明天" -> blocked
    const inOrderBlock = createOpenAiRig(true);
    try {
      const wire = await inOrderBlock.connect("oai-inorder-block");
      inOrderBlock.say(wire, "u1", "現在就要");
      inOrderBlock.say(wire, "u2", "明天");
      inOrderBlock.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      inOrderBlock.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      inOrderBlock.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(inOrderBlock.proposals()).toHaveLength(0);
      expect(inOrderBlock.functionOutputs(wire)).toHaveLength(3);
    } finally {
      inOrderBlock.session.terminate();
    }

    // Reverse late older clue: u2="現在就要出發" arrives before u1="明天" (Finding 3)
    const lateClue = createOpenAiRig(true);
    try {
      const wire = await lateClue.connect("oai-late-clue");
      lateClue.speechStart(wire, "u1");
      lateClue.speechStop(wire, "u1");
      lateClue.speechStart(wire, "u2");
      lateClue.speechStop(wire, "u2");
      lateClue.transcribe(wire, "u2", "現在就要出發");
      lateClue.transcribe(wire, "u1", "明天");
      lateClue.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(lateClue.proposals()).toHaveLength(1);
    } finally {
      lateClue.session.terminate();
    }

    // In-order control: u1="明天", u2="現在就要出發" -> allowed
    const inOrderAllow = createOpenAiRig(true);
    try {
      const wire = await inOrderAllow.connect("oai-inorder-allow");
      inOrderAllow.say(wire, "u1", "明天");
      inOrderAllow.say(wire, "u2", "現在就要出發");
      inOrderAllow.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(inOrderAllow.proposals()).toHaveLength(1);
    } finally {
      inOrderAllow.session.terminate();
    }

    // >500-char transcript (Finding 4)
    const longOai = createOpenAiRig(true);
    try {
      const wire = await longOai.connect("oai-long");
      longOai.say(wire, "u1", `${"好".repeat(499)}明天`);
      longOai.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(longOai.proposals()).toHaveLength(0);

      longOai.playModelAudio(wire);
      longOai.say(wire, "u2", `現在就要${"好".repeat(500)}不行`);
      longOai.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(longOai.proposals()).toHaveLength(0);

      longOai.playModelAudio(wire);
      longOai.say(wire, "u3", `${"好".repeat(500)}現在就要`);
      longOai.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(longOai.proposals()).toHaveLength(1);
    } finally {
      longOai.session.terminate();
    }

    // R3 literal exception excludes 不要預訂，現在就要
    const literalExc = createOpenAiRig(true);
    try {
      const wire = await literalExc.connect("oai-exc");
      literalExc.say(wire, "u1", "明天");
      literalExc.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      literalExc.playModelAudio(wire);
      literalExc.say(wire, "u2", "不要預訂，現在就要");
      literalExc.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      literalExc.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(literalExc.proposals()).toHaveLength(0);

      literalExc.playModelAudio(wire);
      literalExc.say(wire, "u3", "不要預約，現在就要");
      literalExc.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(literalExc.proposals()).toHaveLength(1);
    } finally {
      literalExc.session.terminate();
    }

    const reconnected = createOpenAiRig(true);
    try {
      const w1 = await reconnected.connect("oai-r1");
      reconnected.say(w1, "u1", "我要預約明天早上六點半");
      reconnected.callTool(w1, "c1", "prepare_booking", ON_DEMAND_ARGS);
      const w2 = await reconnected.reconnect("oai-r2");
      reconnected.say(w2, "u1", "從台北車站上車");
      reconnected.callTool(w2, "c2", "prepare_booking", ON_DEMAND_ARGS);
      reconnected.callTool(w2, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconnected.proposals()).toHaveLength(0);
      expect(reconnected.functionOutputs(w2)).toHaveLength(2);
    } finally {
      reconnected.session.terminate();
    }
  });

  it("allows direct immediate, exception, clue-then-immediate, POI/inquiry recovery, failed transcription, and re-locks on new clue", async () => {
    for (const phrase of ["現在就要", "不要預約，現在就要"]) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect("oai-allow");
        rig.say(wire, "u1", phrase);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), phrase).toHaveLength(1);
      } finally {
        rig.session.terminate();
      }
    }

    // Transcription disabled or failed at start does not block.
    const disabled = createOpenAiRig(false);
    try {
      const wire = await disabled.connect("oai-no-asr");
      disabled.callTool(wire, "c0", "prepare_booking", ON_DEMAND_ARGS);
      expect(disabled.proposals()).toHaveLength(1);
    } finally {
      disabled.session.terminate();
    }

    const failed = createOpenAiRig(true);
    try {
      const wire = await failed.connect("oai-asr-fail");
      failed.sendServer(wire, {
        type: "conversation.item.input_audio_transcription.failed",
        item_id: "u1",
        content_index: 0,
        error: { type: "server_error", message: "asr failed" },
      });
      failed.callTool(wire, "c0", "prepare_booking", ON_DEMAND_ARGS);
      expect(failed.proposals()).toHaveLength(1);
    } finally {
      failed.session.terminate();
    }

    const unlockCases = [
      ["明天早上六點半", "現在就要出發"],
      ["我想查我明天的預約單", "現在就要"],
      ["我在七點半便利商店要叫車", "現在就要"],
      ["我在七點半星光小築要叫車", "現在就要"],
    ] as const;
    for (const [clue, unlock] of unlockCases) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect("oai-unlock");
        rig.say(wire, "u1", clue);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), clue).toHaveLength(0);

        rig.playModelAudio(wire);
        rig.say(wire, "u2", unlock);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), `${clue} -> ${unlock}`).toHaveLength(1);

        rig.say(wire, "u3", "改後天早上八點");
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), `${clue} -> ${unlock} -> re-lock`).toHaveLength(
          1,
        );
      } finally {
        rig.session.terminate();
      }
    }
  });

  it("escalates on the 3rd clarification separated by model audio without unlocking on_demand", async () => {
    const rig = createOpenAiRig(true);
    try {
      const wire = await rig.connect("oai-r4");
      rig.say(wire, "u1", "我要預約明天早上六點半");

      rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      rig.callTool(wire, "c1b", "prepare_booking", ON_DEMAND_ARGS);
      rig.playModelAudio(wire);
      rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      rig.playModelAudio(wire);
      rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);

      expect(rig.proposals()).toHaveLength(0);
      const outputs = rig.functionOutputs(wire);
      expect(outputs).toHaveLength(4);
      expectStandardClarification(outputs[0]!.response, "c1", 1);
      expectStandardClarification(outputs[1]!.response, "c1b", 1);
      expectStandardClarification(outputs[2]!.response, "c2", 2);
      expect(outputs[3]!.response).toMatchObject({
        outcome: "needs_input",
        suggested_next_actions: ["prepare_booking", "request_handoff"],
        data: {
          clarification_count: 3,
          escalation_recommended: true,
          action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
        },
      });

      rig.callTool(wire, "c_sched", "prepare_booking", SCHEDULED_ARGS);
      rig.callTool(
        wire,
        "c_chg",
        "prepare_booking_change",
        CHANGE_TO_ON_DEMAND_ARGS,
      );
      rig.callTool(wire, "c_can", "prepare_booking_cancellation", CANCEL_ARGS);
      rig.callTool(wire, "c_ho", "request_handoff", HANDOFF_ARGS);
      expect(rig.proposals()).toHaveLength(4);

      rig.say(wire, "u2", "現在就要");
      rig.callTool(wire, "c_now", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(5);
    } finally {
      rig.session.terminate();
    }
  });

  it("fences interrupted responses, isolates cross-call state, leaves isolated confirmation unchanged, and leaks zero PII in function_call_output", async () => {
    const secretPhone = "0987654321";
    const rig1 = createOpenAiRig(true);
    const rig2 = createOpenAiRig(true);
    try {
      const wire1 = await rig1.connect("oai-call-1");
      const wire2 = await rig2.connect("oai-call-2");

      rig1.say(
        wire1,
        "item_pii",
        `電話 ${secretPhone} 我要預約明天早上六點半的一般計程車`,
      );
      const respId = "resp_interrupted";
      rig1.sendServer(wire1, {
        type: "response.created",
        response: { id: respId, status: "in_progress" },
      });
      rig1.session.cancelResponse(respId);
      rig1.sendServer(wire1, {
        type: "response.function_call_arguments.done",
        response_id: respId,
        item_id: "item_fc_int",
        output_index: 0,
        call_id: "c_int",
        name: "prepare_booking",
        arguments: JSON.stringify(ON_DEMAND_ARGS),
      });
      rig1.sendServer(wire1, {
        type: "response.done",
        response: { id: respId, status: "cancelled", output: [] },
      });
      expect(rig1.proposals()).toHaveLength(0);
      expect(rig1.functionOutputs(wire1)).toHaveLength(0);

      rig1.callTool(wire1, "c_active", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig1.proposals()).toHaveLength(0);
      const outputs = rig1.functionOutputs(wire1);
      expect(outputs).toHaveLength(1);
      const serialized = JSON.stringify(outputs);
      expect(serialized).not.toContain(secretPhone);
      expect(serialized).not.toContain("明天早上六點半");

      rig2.callTool(wire2, "c_other", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig2.proposals()).toHaveLength(1);

      const ac = new AbortController();
      const requestId = randomUUID();
      rig1.session.requestConfirmationDecision(
        {
          requestId,
          audio: Uint8Array.of(0x7f, 0x7e),
          instructions: "confirm",
        },
        ac.signal,
      );
      rig1.sendServer(wire1, {
        type: "response.created",
        response: {
          id: "resp_iso",
          status: "in_progress",
          metadata: { confirmation_request_id: requestId },
        },
      });
      const isoArgs = JSON.stringify({
        proposal_ref: "prop-1",
        decision: "confirm",
      });
      rig1.sendServer(wire1, {
        type: "response.function_call_arguments.done",
        response_id: "resp_iso",
        item_id: "item_iso",
        output_index: 0,
        call_id: "call_iso",
        name: "respond_to_confirmation",
        arguments: isoArgs,
      });
      rig1.sendServer(wire1, {
        type: "response.done",
        response: {
          id: "resp_iso",
          status: "completed",
          metadata: { confirmation_request_id: requestId },
          output: [
            {
              type: "function_call",
              id: "item_iso",
              call_id: "call_iso",
              name: "respond_to_confirmation",
              arguments: isoArgs,
            },
          ],
        },
      });
      expect(
        rig1.events.some(
          (e) =>
            e.kind === "tool_proposal" &&
            e.confirmationRequestId === requestId &&
            e.proposal.name === "respond_to_confirmation",
        ),
      ).toBe(true);
      ac.abort();
    } finally {
      rig1.session.terminate();
      rig2.session.terminate();
    }
  });

  it("preserves OpenAI utterance order when transcribe precedes speechStop and beyond 50 utterances (Codex Finding 1)", async () => {
    // Repro 1A forward: speechStart/Stop(u1) -> speechStart(u2) -> transcribe(u2,"明天") -> speechStop(u2) -> c1 -> audio -> transcribe(u1,"現在就要") -> c2, c3
    const earlyForward = createOpenAiRig(true);
    try {
      const wire = await earlyForward.connect("oai-early-fwd");
      earlyForward.speechStart(wire, "u1");
      earlyForward.speechStop(wire, "u1");
      earlyForward.speechStart(wire, "u2");
      earlyForward.transcribe(wire, "u2", "明天");
      earlyForward.speechStop(wire, "u2");
      earlyForward.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      earlyForward.playModelAudio(wire);
      earlyForward.transcribe(wire, "u1", "現在就要");
      earlyForward.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      earlyForward.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        earlyForward.session
          .getLatestUtteranceRefs()
          .map((r) => [r.inputItemId, r.inputSequence]),
      ).toEqual([
        ["u1", 1],
        ["u2", 2],
      ]);
      expect(earlyForward.proposals()).toHaveLength(0);
      expect(earlyForward.functionOutputs(wire)).toHaveLength(3);
      for (const out of earlyForward.functionOutputs(wire)) {
        expect(out.response.outcome).toBe("needs_input");
      }
    } finally {
      earlyForward.session.terminate();
    }

    // Repro 1A control: speechStop(u2) before transcribe(u2)
    const stoppedControl = createOpenAiRig(true);
    try {
      const wire = await stoppedControl.connect("oai-early-ctrl");
      stoppedControl.speechStart(wire, "u1");
      stoppedControl.speechStop(wire, "u1");
      stoppedControl.speechStart(wire, "u2");
      stoppedControl.speechStop(wire, "u2");
      stoppedControl.transcribe(wire, "u2", "明天");
      stoppedControl.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      stoppedControl.playModelAudio(wire);
      stoppedControl.transcribe(wire, "u1", "現在就要");
      stoppedControl.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      stoppedControl.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(stoppedControl.proposals()).toHaveLength(0);
      expect(stoppedControl.functionOutputs(wire)).toHaveLength(3);
    } finally {
      stoppedControl.session.terminate();
    }

    // Repro 1A reverse: u2="現在就要出發" arrives before speechStop(u2), then u1="明天" arrives late -> allow c2/c3
    const earlyReverse = createOpenAiRig(true);
    try {
      const wire = await earlyReverse.connect("oai-early-rev");
      earlyReverse.speechStart(wire, "u1");
      earlyReverse.speechStop(wire, "u1");
      earlyReverse.speechStart(wire, "u2");
      earlyReverse.transcribe(wire, "u2", "現在就要出發");
      earlyReverse.speechStop(wire, "u2");
      earlyReverse.transcribe(wire, "u1", "明天");
      earlyReverse.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      earlyReverse.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(earlyReverse.proposals()).toHaveLength(2);
    } finally {
      earlyReverse.session.terminate();
    }

    // Repro 1B: 51 utterances (u1 evicted from 50-item getLatestUtteranceRefs()) & 50-utterance control
    for (const total of [50, 51]) {
      const fwd = createOpenAiRig(true);
      try {
        const wire = await fwd.connect(`oai-cap-fwd-${total}`);
        fwd.speechStart(wire, "u1");
        fwd.speechStop(wire, "u1");
        for (let i = 2; i < total; i += 1) {
          fwd.say(wire, `u${i}`, "從台北車站上車");
        }
        fwd.say(wire, `u${total}`, "明天");
        fwd.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        fwd.playModelAudio(wire);
        fwd.transcribe(wire, "u1", "現在就要");
        fwd.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        fwd.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        if (total === 51) {
          const refs = fwd.session.getLatestUtteranceRefs();
          expect(refs).toHaveLength(50);
          expect(refs[0]!.inputItemId).toBe("u2");
          expect(refs.at(-1)!.inputItemId).toBe("u51");
        }
        expect(fwd.proposals(), `cap fwd ${total}`).toHaveLength(0);
        expect(fwd.functionOutputs(wire), `cap fwd ${total}`).toHaveLength(3);
      } finally {
        fwd.session.terminate();
      }

      const rev = createOpenAiRig(true);
      try {
        const wire = await rev.connect(`oai-cap-rev-${total}`);
        rev.speechStart(wire, "u1");
        rev.speechStop(wire, "u1");
        for (let i = 2; i < total; i += 1) {
          rev.say(wire, `u${i}`, "從台北車站上車");
        }
        rev.say(wire, `u${total}`, "現在就要出發");
        rev.transcribe(wire, "u1", "明天");
        rev.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rev.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(rev.proposals(), `cap rev ${total}`).toHaveLength(2);
      } finally {
        rev.session.terminate();
      }
    }

    // Reconnect isolation: conn 1 u1="明天" -> reconnect -> conn 2 u1 neutral stays locked, u2="現在就要" unlocks
    const reconnNeutral = createOpenAiRig(true);
    try {
      const w1 = await reconnNeutral.connect("oai-reconn-1");
      reconnNeutral.say(w1, "u1", "明天");
      reconnNeutral.callTool(w1, "c1", "prepare_booking", ON_DEMAND_ARGS);
      const w2 = await reconnNeutral.reconnect("oai-reconn-2");
      reconnNeutral.say(w2, "u1", "從台北車站上車");
      reconnNeutral.callTool(w2, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconnNeutral.proposals()).toHaveLength(0);
      reconnNeutral.say(w2, "u2", "現在就要");
      reconnNeutral.callTool(w2, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconnNeutral.proposals()).toHaveLength(1);
    } finally {
      reconnNeutral.session.terminate();
    }

    // Reconnect fresh item_id namespace: conn 1 u1="明天" -> reconnect -> conn 2 u1="現在就要" unlocks
    const reconnReuse = createOpenAiRig(true);
    try {
      const w1 = await reconnReuse.connect("oai-reconn-reuse-1");
      reconnReuse.say(w1, "u1", "明天");
      reconnReuse.callTool(w1, "c1", "prepare_booking", ON_DEMAND_ARGS);
      const w2 = await reconnReuse.reconnect("oai-reconn-reuse-2");
      reconnReuse.say(w2, "u1", "現在就要");
      reconnReuse.callTool(w2, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconnReuse.proposals()).toHaveLength(1);
    } finally {
      reconnReuse.session.terminate();
    }
  });

  it("merges OpenAI same-item content_index parts in order and recomputes R1-R3 (Codex Finding 2)", async () => {
    // Split clues on same item_id (0/1 and reverse 1/0)
    for (const [label, parts] of [
      [
        "明天 0->1",
        [
          [0, "明"],
          [1, "天"],
        ],
      ],
      [
        "明天 1->0",
        [
          [1, "天"],
          [0, "明"],
        ],
      ],
      [
        "預約 0->1",
        [
          [0, "預"],
          [1, "約"],
        ],
      ],
    ] as const) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect("oai-ci-clue");
        rig.speechStart(wire, "u1");
        rig.speechStop(wire, "u1");
        for (const [idx, text] of parts) {
          rig.transcribe(wire, "u1", text, idx);
        }
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), label).toHaveLength(0);
        expect(rig.functionOutputs(wire), label).toHaveLength(3);
      } finally {
        rig.session.terminate();
      }
    }

    // Single full clue control
    const fullClue = createOpenAiRig(true);
    try {
      const wire = await fullClue.connect("oai-ci-clue-full");
      fullClue.say(wire, "u1", "明天");
      fullClue.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      fullClue.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      fullClue.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(fullClue.proposals()).toHaveLength(0);
      expect(fullClue.functionOutputs(wire)).toHaveLength(3);
    } finally {
      fullClue.session.terminate();
    }

    // Cross-utterance clue control: u1="明", u2="天" are distinct utterances -> allowed
    const crossClue = createOpenAiRig(true);
    try {
      const wire = await crossClue.connect("oai-ci-clue-cross");
      crossClue.say(wire, "u1", "明");
      crossClue.say(wire, "u2", "天");
      crossClue.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(crossClue.proposals()).toHaveLength(1);
    } finally {
      crossClue.session.terminate();
    }

    // Post-clue split negated immediate (both 0->1 and 1->0) -> stays locked
    for (const [label, parts] of [
      [
        "不是要你+馬上派車 0->1",
        [
          [0, "不是要你"],
          [1, "馬上派車"],
        ],
      ],
      [
        "不是要你+馬上派車 1->0",
        [
          [1, "馬上派車"],
          [0, "不是要你"],
        ],
      ],
      [
        "現在+不行 0->1",
        [
          [0, "現在"],
          [1, "不行"],
        ],
      ],
      [
        "現在+不行 1->0",
        [
          [1, "不行"],
          [0, "現在"],
        ],
      ],
    ] as const) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect("oai-ci-neg");
        rig.say(wire, "u1", "明天");
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.playModelAudio(wire);
        rig.speechStart(wire, "u2");
        rig.speechStop(wire, "u2");
        for (const [idx, text] of parts) {
          rig.transcribe(wire, "u2", text, idx);
        }
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), label).toHaveLength(0);
        expect(rig.functionOutputs(wire), label).toHaveLength(3);
      } finally {
        rig.session.terminate();
      }
    }

    // Cross-utterance control: u2="不是要你", u3="馬上派車" -> u3 unlocks
    const crossUnlock = createOpenAiRig(true);
    try {
      const wire = await crossUnlock.connect("oai-ci-neg-cross");
      crossUnlock.say(wire, "u1", "明天");
      crossUnlock.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      crossUnlock.playModelAudio(wire);
      crossUnlock.say(wire, "u2", "不是要你");
      crossUnlock.say(wire, "u3", "馬上派車");
      crossUnlock.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(crossUnlock.proposals()).toHaveLength(1);
    } finally {
      crossUnlock.session.terminate();
    }

    // Post-clue split unlock (both 0->1 and 1->0) -> unlocks
    for (const [label, parts] of [
      [
        "現+在就要 0->1",
        [
          [0, "現"],
          [1, "在就要"],
        ],
      ],
      [
        "現+在就要 1->0",
        [
          [1, "在就要"],
          [0, "現"],
        ],
      ],
      [
        "不要+預約，現在就要 0->1",
        [
          [0, "不要"],
          [1, "預約，現在就要"],
        ],
      ],
      [
        "不要+預約，現在就要 1->0",
        [
          [1, "預約，現在就要"],
          [0, "不要"],
        ],
      ],
    ] as const) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect("oai-ci-unlock");
        rig.say(wire, "u1", "明天");
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.playModelAudio(wire);
        rig.speechStart(wire, "u2");
        rig.speechStop(wire, "u2");
        for (const [idx, text] of parts) {
          rig.transcribe(wire, "u2", text, idx);
        }
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), label).toHaveLength(2);
      } finally {
        rig.session.terminate();
      }
    }
  });

  it("excludes empty audio deltas from R4 clarification counting (Codex Finding 3)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");

    // Empty delta: clarification_count stays 1/1/1
    const emptyRig = createOpenAiRig(true);
    try {
      const wire = await emptyRig.connect("oai-empty-audio");
      emptyRig.say(wire, "u1", "明天");
      emptyRig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      emptyRig.playModelAudio(wire, "");
      emptyRig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      emptyRig.playModelAudio(wire, "");
      emptyRig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(emptyRig.proposals()).toHaveLength(0);
      const outputs = emptyRig.functionOutputs(wire);
      expect(outputs).toHaveLength(3);
      expect(
        outputs.map(
          (o) =>
            (o.response.data as { clarification_count: number })
              .clarification_count,
        ),
      ).toEqual([1, 1, 1]);
      expect(
        outputs.map(
          (o) =>
            (o.response.data as { escalation_recommended: boolean })
              .escalation_recommended,
        ),
      ).toEqual([false, false, false]);
    } finally {
      emptyRig.session.terminate();
    }

    // No-delta control: response.created -> response.done stays 1/1/1
    const noDeltaRig = createOpenAiRig(true);
    try {
      const wire = await noDeltaRig.connect("oai-no-delta");
      const emptyTurn = (id: string) => {
        noDeltaRig.sendServer(wire, {
          type: "response.created",
          response: { id, status: "in_progress" },
        });
        noDeltaRig.sendServer(wire, {
          type: "response.done",
          response: { id, status: "completed", output: [] },
        });
      };
      noDeltaRig.say(wire, "u1", "明天");
      noDeltaRig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      emptyTurn("resp_empty_1");
      noDeltaRig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      emptyTurn("resp_empty_2");
      noDeltaRig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(noDeltaRig.proposals()).toHaveLength(0);
      expect(
        noDeltaRig
          .functionOutputs(wire)
          .map(
            (o) =>
              (o.response.data as { clarification_count: number })
                .clarification_count,
          ),
      ).toEqual([1, 1, 1]);
    } finally {
      noDeltaRig.session.terminate();
    }

    // Real 160-byte audio control: counts 1/2/3 and escalates on c3
    const realRig = createOpenAiRig(true);
    try {
      const wire = await realRig.connect("oai-real-audio");
      realRig.say(wire, "u1", "明天");
      realRig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      realRig.playModelAudio(wire, audio160);
      realRig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      realRig.playModelAudio(wire, audio160);
      realRig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(realRig.proposals()).toHaveLength(0);
      const outputs = realRig.functionOutputs(wire);
      expect(
        outputs.map(
          (o) =>
            (o.response.data as { clarification_count: number })
              .clarification_count,
        ),
      ).toEqual([1, 2, 3]);
      expect(
        outputs.map(
          (o) =>
            (o.response.data as { escalation_recommended: boolean })
              .escalation_recommended,
        ),
      ).toEqual([false, false, true]);
    } finally {
      realRig.session.terminate();
    }

    // Same-turn real 160-byte audio control: counts 1/2/3 and escalates on c3
    const sameTurnRig = createOpenAiRig(true);
    try {
      const wire = await sameTurnRig.connect("oai-same-turn-audio");
      sameTurnRig.say(wire, "u1", "明天");
      sameTurnRig.sendServer(wire, {
        type: "response.created",
        response: { id: "resp_st", status: "in_progress" },
      });
      const sendCall = (callId: string) =>
        sameTurnRig.sendServer(wire, {
          type: "response.function_call_arguments.done",
          response_id: "resp_st",
          item_id: `item_${callId}`,
          output_index: 0,
          call_id: callId,
          name: "prepare_booking",
          arguments: JSON.stringify(ON_DEMAND_ARGS),
        });
      const sendDelta = () =>
        sameTurnRig.sendServer(wire, {
          type: "response.output_audio.delta",
          response_id: "resp_st",
          item_id: "item_st_audio",
          output_index: 0,
          content_index: 0,
          delta: audio160,
        });
      sendCall("c1");
      sendDelta();
      sendCall("c2");
      sendDelta();
      sendCall("c3");
      sameTurnRig.sendServer(wire, {
        type: "response.done",
        response: { id: "resp_st", status: "completed", output: [] },
      });
      expect(sameTurnRig.proposals()).toHaveLength(0);
      const outputs = sameTurnRig.functionOutputs(wire);
      expect(
        outputs.map(
          (o) =>
            (o.response.data as { clarification_count: number })
              .clarification_count,
        ),
      ).toEqual([1, 2, 3]);
      expect(
        outputs.map(
          (o) =>
            (o.response.data as { escalation_recommended: boolean })
              .escalation_recommended,
        ),
      ).toEqual([false, false, true]);
    } finally {
      sameTurnRig.session.terminate();
    }

    // Isolated confirmation & interrupted response real audio do NOT count
    const fencedRig = createOpenAiRig(true);
    try {
      const wire = await fencedRig.connect("oai-fenced-audio");
      fencedRig.say(wire, "u1", "明天");
      fencedRig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);

      const ac = new AbortController();
      const requestId = randomUUID();
      fencedRig.session.requestConfirmationDecision(
        {
          requestId,
          audio: Uint8Array.of(0x7f, 0x7e),
          instructions: "confirm",
        },
        ac.signal,
      );
      fencedRig.sendServer(wire, {
        type: "response.created",
        response: {
          id: "resp_iso_audio",
          status: "in_progress",
          metadata: { confirmation_request_id: requestId },
        },
      });
      fencedRig.sendServer(wire, {
        type: "response.output_audio.delta",
        response_id: "resp_iso_audio",
        item_id: "item_iso_audio",
        output_index: 0,
        content_index: 0,
        delta: audio160,
      });
      fencedRig.sendServer(wire, {
        type: "response.done",
        response: { id: "resp_iso_audio", status: "completed", output: [] },
      });
      ac.abort();

      fencedRig.sendServer(wire, {
        type: "response.created",
        response: { id: "resp_int_audio", status: "in_progress" },
      });
      fencedRig.session.cancelResponse("resp_int_audio");
      fencedRig.sendServer(wire, {
        type: "response.output_audio.delta",
        response_id: "resp_int_audio",
        item_id: "item_int_audio",
        output_index: 0,
        content_index: 0,
        delta: audio160,
      });
      fencedRig.sendServer(wire, {
        type: "response.done",
        response: { id: "resp_int_audio", status: "cancelled", output: [] },
      });

      fencedRig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(fencedRig.proposals()).toHaveLength(0);
      expect(
        fencedRig
          .functionOutputs(wire)
          .map(
            (o) =>
              (o.response.data as { clarification_count: number })
                .clarification_count,
          ),
      ).toEqual([1, 1]);
    } finally {
      fencedRig.session.terminate();
    }
  });

  it("does not unlock on incomplete OpenAI content_index gaps before missing parts arrive (Codex 60f5ce8c82 Finding 1)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");

    // Repro 1a: missing content_index 0
    const missingZero = createOpenAiRig(true);
    try {
      const wire = await missingZero.connect("oai-gap-0");
      missingZero.say(wire, "u1", "明天");
      missingZero.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      missingZero.playModelAudio(wire, audio160);
      missingZero.speechStart(wire, "u2");
      missingZero.speechStop(wire, "u2");
      missingZero.transcribe(wire, "u2", "馬上派車", 1);
      missingZero.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      missingZero.transcribe(wire, "u2", "不是要你", 0);
      missingZero.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      missingZero.say(wire, "u3", "現在就要");
      missingZero.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(missingZero.proposals().map((p) => p.callId)).toEqual(["c4"]);
      const outs = missingZero.functionOutputs(wire);
      expect(outs).toHaveLength(3);
      expect(outs.map((o) => o.call_id)).toEqual(["c1", "c2", "c3"]);
      expect(outs.every((o) => o.response.outcome === "needs_input")).toBe(
        true,
      );
    } finally {
      missingZero.session.terminate();
    }

    // Repro 1b: missing middle content_index 1
    const missingMiddle = createOpenAiRig(true);
    try {
      const wire = await missingMiddle.connect("oai-gap-mid");
      missingMiddle.say(wire, "u1", "明天");
      missingMiddle.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      missingMiddle.playModelAudio(wire, audio160);
      missingMiddle.speechStart(wire, "u2");
      missingMiddle.speechStop(wire, "u2");
      missingMiddle.transcribe(wire, "u2", "我", 0);
      missingMiddle.transcribe(wire, "u2", "現在派車", 2);
      missingMiddle.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      missingMiddle.transcribe(wire, "u2", "不要你", 1);
      missingMiddle.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      missingMiddle.say(wire, "u3", "現在就要");
      missingMiddle.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(missingMiddle.proposals().map((p) => p.callId)).toEqual(["c4"]);
      const outs = missingMiddle.functionOutputs(wire);
      expect(outs).toHaveLength(3);
      expect(outs.map((o) => o.call_id)).toEqual(["c1", "c2", "c3"]);
      expect(outs.every((o) => o.response.outcome === "needs_input")).toBe(
        true,
      );
    } finally {
      missingMiddle.session.terminate();
    }

    // Control: both parts arrived before c2 -> c1..c3 blocked, c4 allowed
    const completeControl = createOpenAiRig(true);
    try {
      const wire = await completeControl.connect("oai-gap-ctrl");
      completeControl.say(wire, "u1", "明天");
      completeControl.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      completeControl.playModelAudio(wire, audio160);
      completeControl.speechStart(wire, "u2");
      completeControl.speechStop(wire, "u2");
      completeControl.transcribe(wire, "u2", "馬上派車", 1);
      completeControl.transcribe(wire, "u2", "不是要你", 0);
      completeControl.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      completeControl.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      completeControl.say(wire, "u3", "現在就要");
      completeControl.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(completeControl.proposals().map((p) => p.callId)).toEqual(["c4"]);
      expect(completeControl.functionOutputs(wire)).toHaveLength(3);
    } finally {
      completeControl.session.terminate();
    }

    // Arrived clue on missing index 0 locks immediately
    const partialClue = createOpenAiRig(true);
    try {
      const wire = await partialClue.connect("oai-gap-clue");
      partialClue.speechStart(wire, "u1");
      partialClue.speechStop(wire, "u1");
      partialClue.transcribe(wire, "u1", "明天", 1);
      partialClue.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(partialClue.proposals()).toHaveLength(0);
      expect(partialClue.functionOutputs(wire)).toHaveLength(1);
      expect(partialClue.functionOutputs(wire)[0]!.response.outcome).toBe(
        "needs_input",
      );
    } finally {
      partialClue.session.terminate();
    }

    // Reverse exception unlock: (1,"預約，現在就要") stays locked until (0,"不要") arrives
    const revExc = createOpenAiRig(true);
    try {
      const wire = await revExc.connect("oai-gap-rev-exc");
      revExc.say(wire, "u1", "明天");
      revExc.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      revExc.playModelAudio(wire, audio160);
      revExc.speechStart(wire, "u2");
      revExc.speechStop(wire, "u2");
      revExc.transcribe(wire, "u2", "預約，現在就要", 1);
      revExc.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      revExc.transcribe(wire, "u2", "不要", 0);
      revExc.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(revExc.proposals().map((p) => p.callId)).toEqual(["c3"]);
      expect(revExc.functionOutputs(wire).map((o) => o.call_id)).toEqual([
        "c1",
        "c2",
      ]);
    } finally {
      revExc.session.terminate();
    }

    // Positive controls: complete single-part "現在", forward "不要"+"預約，現在就要", and middle-gap positive
    const singleNow = createOpenAiRig(true);
    try {
      const wire = await singleNow.connect("oai-gap-single-now");
      singleNow.say(wire, "u1", "明天");
      singleNow.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      singleNow.playModelAudio(wire, audio160);
      singleNow.say(wire, "u2", "現在");
      singleNow.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(singleNow.proposals().map((p) => p.callId)).toEqual(["c2"]);
    } finally {
      singleNow.session.terminate();
    }

    const fwdExc = createOpenAiRig(true);
    try {
      const wire = await fwdExc.connect("oai-gap-fwd-exc");
      fwdExc.say(wire, "u1", "明天");
      fwdExc.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      fwdExc.playModelAudio(wire, audio160);
      fwdExc.speechStart(wire, "u2");
      fwdExc.speechStop(wire, "u2");
      fwdExc.transcribe(wire, "u2", "不要", 0);
      fwdExc.transcribe(wire, "u2", "預約，現在就要", 1);
      fwdExc.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(fwdExc.proposals().map((p) => p.callId)).toEqual(["c2"]);
    } finally {
      fwdExc.session.terminate();
    }

    const midPositive = createOpenAiRig(true);
    try {
      const wire = await midPositive.connect("oai-gap-mid-pos");
      midPositive.say(wire, "u1", "明天");
      midPositive.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      midPositive.playModelAudio(wire, audio160);
      midPositive.speechStart(wire, "u2");
      midPositive.speechStop(wire, "u2");
      midPositive.transcribe(wire, "u2", "我", 0);
      midPositive.transcribe(wire, "u2", "馬上出發", 2);
      midPositive.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      midPositive.transcribe(wire, "u2", "真的", 1);
      midPositive.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(midPositive.proposals().map((p) => p.callId)).toEqual(["c3"]);
      expect(midPositive.functionOutputs(wire).map((o) => o.call_id)).toEqual([
        "c1",
        "c2",
      ]);
    } finally {
      midPositive.session.terminate();
    }
  });

  it("reorders OpenAI utterances by within-connection speech timing and inputSequence (Codex 60f5ce8c82 Finding 2)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");
    const startAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioStartMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    };
    const stopAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioEndMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });
    };

    // Repro 2a forward: swapped speech_started, timestamps u1=0..1000, u2=2000..3000
    const swappedFwd = createOpenAiRig(true);
    try {
      const wire = await swappedFwd.connect("oai-swap-fwd");
      startAt(swappedFwd, wire, "u2", 2000);
      startAt(swappedFwd, wire, "u1", 0);
      stopAt(swappedFwd, wire, "u1", 1000);
      stopAt(swappedFwd, wire, "u2", 3000);
      swappedFwd.transcribe(wire, "u2", "明天");
      swappedFwd.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      swappedFwd.playModelAudio(wire, audio160);
      swappedFwd.transcribe(wire, "u1", "現在就要");
      swappedFwd.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      swappedFwd.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(
        swappedFwd.session
          .getLatestUtteranceRefs()
          .map((r) => [r.inputItemId, r.inputSequence]),
      ).toEqual([
        ["u1", 1],
        ["u2", 2],
      ]);
      expect(swappedFwd.proposals()).toHaveLength(0);
      expect(swappedFwd.functionOutputs(wire)).toHaveLength(3);
      expect(
        swappedFwd
          .functionOutputs(wire)
          .every((o) => o.response.outcome === "needs_input"),
      ).toBe(true);

      // Newer explicit unlock u3 still unlocks
      startAt(swappedFwd, wire, "u3", 4000);
      stopAt(swappedFwd, wire, "u3", 5000);
      swappedFwd.transcribe(wire, "u3", "現在就要");
      swappedFwd.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(swappedFwd.proposals().map((p) => p.callId)).toEqual(["c4"]);
    } finally {
      swappedFwd.session.terminate();
    }

    // Repro 2a reverse: u2="現在就要出發", u1="明天" -> c2, c3 allowed
    const swappedRev = createOpenAiRig(true);
    try {
      const wire = await swappedRev.connect("oai-swap-rev");
      startAt(swappedRev, wire, "u2", 2000);
      startAt(swappedRev, wire, "u1", 0);
      stopAt(swappedRev, wire, "u1", 1000);
      stopAt(swappedRev, wire, "u2", 3000);
      swappedRev.transcribe(wire, "u2", "現在就要出發");
      swappedRev.transcribe(wire, "u1", "明天");
      swappedRev.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      swappedRev.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(swappedRev.proposals().map((p) => p.callId)).toEqual(["c2", "c3"]);
    } finally {
      swappedRev.session.terminate();
    }

    // Repro 2b forward: transcribe(u2) arrives before ALL starts/stops
    const earlyAllFwd = createOpenAiRig(true);
    try {
      const wire = await earlyAllFwd.connect("oai-early-all-fwd");
      earlyAllFwd.transcribe(wire, "u2", "明天");
      startAt(earlyAllFwd, wire, "u1", 0);
      stopAt(earlyAllFwd, wire, "u1", 1000);
      startAt(earlyAllFwd, wire, "u2", 2000);
      stopAt(earlyAllFwd, wire, "u2", 3000);
      earlyAllFwd.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      earlyAllFwd.playModelAudio(wire, audio160);
      earlyAllFwd.transcribe(wire, "u1", "現在就要");
      earlyAllFwd.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      earlyAllFwd.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(earlyAllFwd.proposals()).toHaveLength(0);
      expect(earlyAllFwd.functionOutputs(wire)).toHaveLength(3);
    } finally {
      earlyAllFwd.session.terminate();
    }

    // Repro 2b reverse: transcribe(u2,"現在就要出發") before ALL starts/stops
    const earlyAllRev = createOpenAiRig(true);
    try {
      const wire = await earlyAllRev.connect("oai-early-all-rev");
      earlyAllRev.transcribe(wire, "u2", "現在就要出發");
      startAt(earlyAllRev, wire, "u1", 0);
      stopAt(earlyAllRev, wire, "u1", 1000);
      startAt(earlyAllRev, wire, "u2", 2000);
      stopAt(earlyAllRev, wire, "u2", 3000);
      earlyAllRev.transcribe(wire, "u1", "明天");
      earlyAllRev.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      earlyAllRev.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(earlyAllRev.proposals().map((p) => p.callId)).toEqual([
        "c2",
        "c3",
      ]);
    } finally {
      earlyAllRev.session.terminate();
    }

    // Repro 2c: swapped speech_started with equal constant timestamps (0/1000) -> stopOrder/inputSequence breaks tie
    const tieFwd = createOpenAiRig(true);
    try {
      const wire = await tieFwd.connect("oai-tie-fwd");
      tieFwd.speechStart(wire, "u2");
      tieFwd.speechStart(wire, "u1");
      tieFwd.speechStop(wire, "u1");
      tieFwd.speechStop(wire, "u2");
      tieFwd.transcribe(wire, "u2", "明天");
      tieFwd.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      tieFwd.playModelAudio(wire, audio160);
      tieFwd.transcribe(wire, "u1", "現在就要");
      tieFwd.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      tieFwd.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(tieFwd.proposals()).toHaveLength(0);
      expect(tieFwd.functionOutputs(wire)).toHaveLength(3);
    } finally {
      tieFwd.session.terminate();
    }

    const tieRev = createOpenAiRig(true);
    try {
      const wire = await tieRev.connect("oai-tie-rev");
      tieRev.speechStart(wire, "u2");
      tieRev.speechStart(wire, "u1");
      tieRev.speechStop(wire, "u1");
      tieRev.speechStop(wire, "u2");
      tieRev.transcribe(wire, "u2", "現在就要出發");
      tieRev.transcribe(wire, "u1", "明天");
      tieRev.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      tieRev.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(tieRev.proposals().map((p) => p.callId)).toEqual(["c2", "c3"]);
    } finally {
      tieRev.session.terminate();
    }

    // Late sole clue still locks
    const soleClue = createOpenAiRig(true);
    try {
      const wire = await soleClue.connect("oai-swap-sole");
      startAt(soleClue, wire, "u2", 2000);
      startAt(soleClue, wire, "u1", 0);
      stopAt(soleClue, wire, "u1", 1000);
      stopAt(soleClue, wire, "u2", 3000);
      soleClue.transcribe(wire, "u2", "從台北車站上車");
      soleClue.transcribe(wire, "u1", "明天");
      soleClue.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(soleClue.proposals()).toHaveLength(0);
      expect(soleClue.functionOutputs(wire)).toHaveLength(1);
    } finally {
      soleClue.session.terminate();
    }

    // Over 50 utterances with swapped speech_started on u1 (0..1000) and u51 (100000..101000)
    const capFwd = createOpenAiRig(true);
    try {
      const wire = await capFwd.connect("oai-swap-cap-fwd");
      startAt(capFwd, wire, "u51", 100000);
      startAt(capFwd, wire, "u1", 0);
      stopAt(capFwd, wire, "u1", 1000);
      for (let i = 2; i <= 50; i += 1) {
        startAt(capFwd, wire, `u${i}`, (i - 1) * 2000);
        stopAt(capFwd, wire, `u${i}`, (i - 1) * 2000 + 1000);
        capFwd.transcribe(wire, `u${i}`, "從台北車站上車");
      }
      stopAt(capFwd, wire, "u51", 101000);
      capFwd.transcribe(wire, "u51", "明天");
      capFwd.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      capFwd.playModelAudio(wire, audio160);
      capFwd.transcribe(wire, "u1", "現在就要");
      capFwd.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      capFwd.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(capFwd.session.getLatestUtteranceRefs()).toHaveLength(50);
      expect(capFwd.proposals()).toHaveLength(0);
      expect(capFwd.functionOutputs(wire)).toHaveLength(3);
    } finally {
      capFwd.session.terminate();
    }

    const capRev = createOpenAiRig(true);
    try {
      const wire = await capRev.connect("oai-swap-cap-rev");
      startAt(capRev, wire, "u51", 100000);
      startAt(capRev, wire, "u1", 0);
      stopAt(capRev, wire, "u1", 1000);
      for (let i = 2; i <= 50; i += 1) {
        startAt(capRev, wire, `u${i}`, (i - 1) * 2000);
        stopAt(capRev, wire, `u${i}`, (i - 1) * 2000 + 1000);
        capRev.transcribe(wire, `u${i}`, "從台北車站上車");
      }
      stopAt(capRev, wire, "u51", 101000);
      capRev.transcribe(wire, "u51", "現在就要出發");
      capRev.transcribe(wire, "u1", "明天");
      capRev.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      capRev.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(capRev.session.getLatestUtteranceRefs()).toHaveLength(50);
      expect(capRev.proposals().map((p) => p.callId)).toEqual(["c2", "c3"]);
    } finally {
      capRev.session.terminate();
    }

    // Reconnect isolation: conn 1 swapped lock -> conn 2 neutral stays locked, u2 unlocks
    const reconnNeutral = createOpenAiRig(true);
    try {
      const w1 = await reconnNeutral.connect("oai-swap-reconn-1");
      startAt(reconnNeutral, w1, "u2", 2000);
      startAt(reconnNeutral, w1, "u1", 0);
      stopAt(reconnNeutral, w1, "u1", 1000);
      stopAt(reconnNeutral, w1, "u2", 3000);
      reconnNeutral.transcribe(w1, "u2", "明天");
      reconnNeutral.callTool(w1, "c1", "prepare_booking", ON_DEMAND_ARGS);
      reconnNeutral.transcribe(w1, "u1", "現在就要");
      const w2 = await reconnNeutral.reconnect("oai-swap-reconn-2");
      startAt(reconnNeutral, w2, "u1", 0);
      stopAt(reconnNeutral, w2, "u1", 1000);
      reconnNeutral.transcribe(w2, "u1", "從台北車站上車");
      reconnNeutral.callTool(w2, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconnNeutral.proposals()).toHaveLength(0);
      startAt(reconnNeutral, w2, "u2", 2000);
      stopAt(reconnNeutral, w2, "u2", 3000);
      reconnNeutral.transcribe(w2, "u2", "現在就要");
      reconnNeutral.callTool(w2, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconnNeutral.proposals().map((p) => p.callId)).toEqual(["c3"]);
    } finally {
      reconnNeutral.session.terminate();
    }

    // Reconnect reuse item_id: conn 2 u1="現在就要" (0..1000) unlocks immediately
    const reconnReuse = createOpenAiRig(true);
    try {
      const w1 = await reconnReuse.connect("oai-swap-reuse-1");
      startAt(reconnReuse, w1, "u2", 2000);
      startAt(reconnReuse, w1, "u1", 0);
      stopAt(reconnReuse, w1, "u1", 1000);
      stopAt(reconnReuse, w1, "u2", 3000);
      reconnReuse.transcribe(w1, "u2", "明天");
      reconnReuse.callTool(w1, "c1", "prepare_booking", ON_DEMAND_ARGS);
      reconnReuse.transcribe(w1, "u1", "現在就要");
      const w2 = await reconnReuse.reconnect("oai-swap-reuse-2");
      startAt(reconnReuse, w2, "u1", 0);
      stopAt(reconnReuse, w2, "u1", 1000);
      reconnReuse.transcribe(w2, "u1", "現在就要");
      reconnReuse.callTool(w2, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconnReuse.proposals().map((p) => p.callId)).toEqual(["c2"]);
    } finally {
      reconnReuse.session.terminate();
    }
  });

  it("prevents unpositioned OpenAI utterances from unlocking clues during partial speech-timing reordering (Codex 300ecb987f Finding 1)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");
    const startAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioStartMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    };
    const stopAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioEndMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });
    };

    // Repro 1A: start(u1) with no transcript between c1 and c2 must NOT jump u2 past untimed clue u3
    const repro1a = createOpenAiRig(true);
    try {
      const wire = await repro1a.connect("oai-300ecb-1a");
      startAt(repro1a, wire, "u2", 2000);
      stopAt(repro1a, wire, "u2", 3000);
      repro1a.transcribe(wire, "u2", "現在就要");
      repro1a.transcribe(wire, "u3", "明天");
      repro1a.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      startAt(repro1a, wire, "u1", 0);
      repro1a.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      stopAt(repro1a, wire, "u1", 1000);
      startAt(repro1a, wire, "u3", 4000);
      stopAt(repro1a, wire, "u3", 5000);
      repro1a.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(repro1a, wire, "u4", 6000);
      stopAt(repro1a, wire, "u4", 7000);
      repro1a.transcribe(wire, "u4", "現在就要");
      repro1a.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(repro1a.proposals().map((p) => p.callId)).toEqual(["c4"]);
      expect(
        repro1a
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);
    } finally {
      repro1a.session.terminate();
    }

    // Repro 1A variant: playModelAudio(160) + start/stop(u1) + neutral u1 between c1 and c2
    const repro1aNeutral = createOpenAiRig(true);
    try {
      const wire = await repro1aNeutral.connect("oai-300ecb-1a-neutral");
      startAt(repro1aNeutral, wire, "u2", 2000);
      stopAt(repro1aNeutral, wire, "u2", 3000);
      repro1aNeutral.transcribe(wire, "u2", "現在就要");
      repro1aNeutral.transcribe(wire, "u3", "明天");
      repro1aNeutral.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      repro1aNeutral.playModelAudio(wire, audio160);
      startAt(repro1aNeutral, wire, "u1", 0);
      stopAt(repro1aNeutral, wire, "u1", 1000);
      repro1aNeutral.transcribe(wire, "u1", "從台北車站上車");
      repro1aNeutral.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      startAt(repro1aNeutral, wire, "u3", 4000);
      stopAt(repro1aNeutral, wire, "u3", 5000);
      repro1aNeutral.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(repro1aNeutral, wire, "u4", 6000);
      stopAt(repro1aNeutral, wire, "u4", 7000);
      repro1aNeutral.transcribe(wire, "u4", "現在就要");
      repro1aNeutral.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(repro1aNeutral.proposals().map((p) => p.callId)).toEqual(["c4"]);
      expect(
        repro1aNeutral
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);
    } finally {
      repro1aNeutral.session.terminate();
    }

    // Control 1A without u1
    const ctrlNoU1 = createOpenAiRig(true);
    try {
      const wire = await ctrlNoU1.connect("oai-300ecb-1a-no-u1");
      startAt(ctrlNoU1, wire, "u2", 2000);
      stopAt(ctrlNoU1, wire, "u2", 3000);
      ctrlNoU1.transcribe(wire, "u2", "現在就要");
      ctrlNoU1.transcribe(wire, "u3", "明天");
      ctrlNoU1.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      ctrlNoU1.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      startAt(ctrlNoU1, wire, "u3", 4000);
      stopAt(ctrlNoU1, wire, "u3", 5000);
      ctrlNoU1.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(ctrlNoU1, wire, "u4", 6000);
      stopAt(ctrlNoU1, wire, "u4", 7000);
      ctrlNoU1.transcribe(wire, "u4", "現在就要");
      ctrlNoU1.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(ctrlNoU1.proposals().map((p) => p.callId)).toEqual(["c4"]);
      expect(
        ctrlNoU1
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);
    } finally {
      ctrlNoU1.session.terminate();
    }

    // Control 1A with start/stop(u3) before c1
    const ctrlU3First = createOpenAiRig(true);
    try {
      const wire = await ctrlU3First.connect("oai-300ecb-1a-u3-first");
      startAt(ctrlU3First, wire, "u2", 2000);
      stopAt(ctrlU3First, wire, "u2", 3000);
      ctrlU3First.transcribe(wire, "u2", "現在就要");
      startAt(ctrlU3First, wire, "u3", 4000);
      stopAt(ctrlU3First, wire, "u3", 5000);
      ctrlU3First.transcribe(wire, "u3", "明天");
      ctrlU3First.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      startAt(ctrlU3First, wire, "u1", 0);
      ctrlU3First.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      stopAt(ctrlU3First, wire, "u1", 1000);
      ctrlU3First.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(ctrlU3First, wire, "u4", 6000);
      stopAt(ctrlU3First, wire, "u4", 7000);
      ctrlU3First.transcribe(wire, "u4", "現在就要");
      ctrlU3First.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(ctrlU3First.proposals().map((p) => p.callId)).toEqual(["c4"]);
      expect(
        ctrlU3First
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);
    } finally {
      ctrlU3First.session.terminate();
    }

    // Positive reverse control: untimed clue u1 blocks until start/stop(u1, 0..1000) proves it older than u2(2000..3000)
    const revProvedOlder = createOpenAiRig(true);
    try {
      const wire = await revProvedOlder.connect("oai-300ecb-1a-rev-older");
      startAt(revProvedOlder, wire, "u2", 2000);
      stopAt(revProvedOlder, wire, "u2", 3000);
      revProvedOlder.transcribe(wire, "u2", "現在就要");
      revProvedOlder.transcribe(wire, "u1", "明天");
      revProvedOlder.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      startAt(revProvedOlder, wire, "u1", 0);
      stopAt(revProvedOlder, wire, "u1", 1000);
      revProvedOlder.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(revProvedOlder.proposals().map((p) => p.callId)).toEqual(["c2"]);
      expect(
        revProvedOlder
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([["c1", "needs_input"]]);
    } finally {
      revProvedOlder.session.terminate();
    }

    // Repro 1B: untimed u1="現在就要" must NOT unlock u2="明天" before or after start/stop(u1, 0..1000)
    const repro1b = createOpenAiRig(true);
    try {
      const wire = await repro1b.connect("oai-300ecb-1b");
      startAt(repro1b, wire, "u2", 2000);
      stopAt(repro1b, wire, "u2", 3000);
      repro1b.transcribe(wire, "u2", "明天");
      repro1b.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      repro1b.playModelAudio(wire, audio160);
      repro1b.transcribe(wire, "u1", "現在就要");
      repro1b.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      startAt(repro1b, wire, "u1", 0);
      stopAt(repro1b, wire, "u1", 1000);
      repro1b.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(repro1b, wire, "u4", 6000);
      stopAt(repro1b, wire, "u4", 7000);
      repro1b.transcribe(wire, "u4", "現在就要");
      repro1b.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(repro1b.proposals().map((p) => p.callId)).toEqual(["c4"]);
      expect(
        repro1b
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);
    } finally {
      repro1b.session.terminate();
    }

    // Positive control for 1B: untimed u3="現在就要" stays blocked while order unknown, then unlocks once proven newer
    const ctrl1bNewer = createOpenAiRig(true);
    try {
      const wire = await ctrl1bNewer.connect("oai-300ecb-1b-newer");
      startAt(ctrl1bNewer, wire, "u2", 2000);
      stopAt(ctrl1bNewer, wire, "u2", 3000);
      ctrl1bNewer.transcribe(wire, "u2", "明天");
      ctrl1bNewer.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      ctrl1bNewer.playModelAudio(wire, audio160);
      ctrl1bNewer.transcribe(wire, "u3", "現在就要");
      ctrl1bNewer.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      startAt(ctrl1bNewer, wire, "u3", 4000);
      stopAt(ctrl1bNewer, wire, "u3", 5000);
      ctrl1bNewer.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(ctrl1bNewer.proposals().map((p) => p.callId)).toEqual(["c3"]);
      expect(
        ctrl1bNewer
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
      ]);
    } finally {
      ctrl1bNewer.session.terminate();
    }

    // Reconnect with unpositioned clue: conn 1 untimed u3="明天" locks; conn 2 neutral stays locked; conn 2 timed u2="現在就要" unlocks
    const reconnUntimed = createOpenAiRig(true);
    try {
      const w1 = await reconnUntimed.connect("oai-300ecb-reconn-1");
      reconnUntimed.transcribe(w1, "u3", "明天");
      reconnUntimed.callTool(w1, "c1", "prepare_booking", ON_DEMAND_ARGS);
      const w2 = await reconnUntimed.reconnect("oai-300ecb-reconn-2");
      startAt(reconnUntimed, w2, "u1", 0);
      stopAt(reconnUntimed, w2, "u1", 1000);
      reconnUntimed.transcribe(w2, "u1", "從台北車站上車");
      reconnUntimed.callTool(w2, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconnUntimed.proposals()).toHaveLength(0);
      startAt(reconnUntimed, w2, "u2", 2000);
      stopAt(reconnUntimed, w2, "u2", 3000);
      reconnUntimed.transcribe(w2, "u2", "現在就要");
      reconnUntimed.callTool(w2, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconnUntimed.proposals().map((p) => p.callId)).toEqual(["c3"]);
      expect(
        reconnUntimed
          .functionOutputs(w1)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([["c1", "needs_input"]]);
      expect(
        reconnUntimed
          .functionOutputs(w2)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([["c2", "needs_input"]]);
    } finally {
      reconnUntimed.session.terminate();
    }
  });

  it("blocks unlock when same OpenAI item has a failed content_index part until completed (Codex 300ecb987f Finding 2)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");
    const startAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioStartMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    };
    const stopAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioEndMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });
    };
    const failTranscribe = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      contentIndex: number,
    ) => {
      rig.sendServer(wire, {
        type: "conversation.item.input_audio_transcription.failed",
        item_id: itemId,
        content_index: contentIndex,
        error: { type: "server_error", message: "asr failed" },
      });
    };

    // Repro 2A: failed(u2, 1) before completed(u2, "現在", 0)
    const repro2a = createOpenAiRig(true);
    try {
      const wire = await repro2a.connect("oai-300ecb-2a");
      startAt(repro2a, wire, "u1", 0);
      stopAt(repro2a, wire, "u1", 1000);
      repro2a.transcribe(wire, "u1", "明天");
      repro2a.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      repro2a.playModelAudio(wire, audio160);
      startAt(repro2a, wire, "u2", 2000);
      stopAt(repro2a, wire, "u2", 3000);
      failTranscribe(repro2a, wire, "u2", 1);
      repro2a.transcribe(wire, "u2", "現在", 0);
      repro2a.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      repro2a.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(repro2a, wire, "u4", 6000);
      stopAt(repro2a, wire, "u4", 7000);
      repro2a.transcribe(wire, "u4", "現在就要");
      repro2a.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(repro2a.proposals().map((p) => p.callId)).toEqual(["c4"]);
      expect(
        repro2a
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);
    } finally {
      repro2a.session.terminate();
    }

    // Repro 2B: completed(u2, "現在", 0) before failed(u2, 1), both before c2
    const repro2b = createOpenAiRig(true);
    try {
      const wire = await repro2b.connect("oai-300ecb-2b");
      startAt(repro2b, wire, "u1", 0);
      stopAt(repro2b, wire, "u1", 1000);
      repro2b.transcribe(wire, "u1", "明天");
      repro2b.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      repro2b.playModelAudio(wire, audio160);
      startAt(repro2b, wire, "u2", 2000);
      stopAt(repro2b, wire, "u2", 3000);
      repro2b.transcribe(wire, "u2", "現在", 0);
      failTranscribe(repro2b, wire, "u2", 1);
      repro2b.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      repro2b.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(repro2b, wire, "u4", 6000);
      stopAt(repro2b, wire, "u4", 7000);
      repro2b.transcribe(wire, "u4", "現在就要");
      repro2b.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(repro2b.proposals().map((p) => p.callId)).toEqual(["c4"]);
      expect(
        repro2b
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);
    } finally {
      repro2b.session.terminate();
    }

    // Repro 2C: late completed (1, "不行") after c2
    const repro2c = createOpenAiRig(true);
    try {
      const wire = await repro2c.connect("oai-300ecb-2c");
      startAt(repro2c, wire, "u1", 0);
      stopAt(repro2c, wire, "u1", 1000);
      repro2c.transcribe(wire, "u1", "明天");
      repro2c.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      repro2c.playModelAudio(wire, audio160);
      startAt(repro2c, wire, "u2", 2000);
      stopAt(repro2c, wire, "u2", 3000);
      failTranscribe(repro2c, wire, "u2", 1);
      repro2c.transcribe(wire, "u2", "現在", 0);
      repro2c.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      repro2c.transcribe(wire, "u2", "不行", 1);
      repro2c.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(repro2c, wire, "u4", 6000);
      stopAt(repro2c, wire, "u4", 7000);
      repro2c.transcribe(wire, "u4", "現在就要");
      repro2c.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(repro2c.proposals().map((p) => p.callId)).toEqual(["c4"]);
      expect(
        repro2c
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);
    } finally {
      repro2c.session.terminate();
    }

    // Control: single-part "現在" without failed unlocks c2
    const singleNow = createOpenAiRig(true);
    try {
      const wire = await singleNow.connect("oai-300ecb-2-single-now");
      startAt(singleNow, wire, "u1", 0);
      stopAt(singleNow, wire, "u1", 1000);
      singleNow.transcribe(wire, "u1", "明天");
      singleNow.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      singleNow.playModelAudio(wire, audio160);
      startAt(singleNow, wire, "u2", 2000);
      stopAt(singleNow, wire, "u2", 3000);
      singleNow.transcribe(wire, "u2", "現在", 0);
      singleNow.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(singleNow.proposals().map((p) => p.callId)).toEqual(["c2"]);
    } finally {
      singleNow.session.terminate();
    }

    // Control: no clue + failed does not intervene
    const noClueFail = createOpenAiRig(true);
    try {
      const wire = await noClueFail.connect("oai-300ecb-2-noclue");
      startAt(noClueFail, wire, "u1", 0);
      stopAt(noClueFail, wire, "u1", 1000);
      failTranscribe(noClueFail, wire, "u1", 0);
      noClueFail.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(noClueFail.proposals().map((p) => p.callId)).toEqual(["c1"]);
    } finally {
      noClueFail.session.terminate();
    }

    // Control: failure on other item u2 does not block complete u3="現在就要"
    const otherItemFail = createOpenAiRig(true);
    try {
      const wire = await otherItemFail.connect("oai-300ecb-2-other-item");
      startAt(otherItemFail, wire, "u1", 0);
      stopAt(otherItemFail, wire, "u1", 1000);
      otherItemFail.transcribe(wire, "u1", "明天");
      otherItemFail.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      otherItemFail.playModelAudio(wire, audio160);
      startAt(otherItemFail, wire, "u2", 2000);
      stopAt(otherItemFail, wire, "u2", 3000);
      failTranscribe(otherItemFail, wire, "u2", 1);
      startAt(otherItemFail, wire, "u3", 4000);
      stopAt(otherItemFail, wire, "u3", 5000);
      otherItemFail.transcribe(wire, "u3", "現在就要", 0);
      otherItemFail.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(otherItemFail.proposals().map((p) => p.callId)).toEqual(["c2"]);
    } finally {
      otherItemFail.session.terminate();
    }

    // Control: arrived clue with failed tail still locks immediately
    const clueWithFailedTail = createOpenAiRig(true);
    try {
      const wire = await clueWithFailedTail.connect("oai-300ecb-2-clue-fail");
      startAt(clueWithFailedTail, wire, "u1", 0);
      stopAt(clueWithFailedTail, wire, "u1", 1000);
      clueWithFailedTail.transcribe(wire, "u1", "明天", 0);
      failTranscribe(clueWithFailedTail, wire, "u1", 1);
      clueWithFailedTail.callTool(
        wire,
        "c1",
        "prepare_booking",
        ON_DEMAND_ARGS,
      );
      expect(clueWithFailedTail.proposals()).toHaveLength(0);
      expect(
        clueWithFailedTail.functionOutputs(wire)[0]!.response.outcome,
      ).toBe("needs_input");
    } finally {
      clueWithFailedTail.session.terminate();
    }

    // Positive: filling failed tail to form "現在就要" (and "現"+"在就要") unlocks
    for (const [label, firstPart, secondPart] of [
      ["現在+就要", "現在", "就要"],
      ["現+在就要", "現", "在就要"],
    ] as const) {
      const fillUnlock = createOpenAiRig(true);
      try {
        const wire = await fillUnlock.connect(`oai-300ecb-2-fill-${label}`);
        startAt(fillUnlock, wire, "u1", 0);
        stopAt(fillUnlock, wire, "u1", 1000);
        fillUnlock.transcribe(wire, "u1", "明天");
        fillUnlock.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        fillUnlock.playModelAudio(wire, audio160);
        startAt(fillUnlock, wire, "u2", 2000);
        stopAt(fillUnlock, wire, "u2", 3000);
        if (firstPart === "現在") {
          failTranscribe(fillUnlock, wire, "u2", 1);
          fillUnlock.transcribe(wire, "u2", firstPart, 0);
        } else {
          fillUnlock.transcribe(wire, "u2", firstPart, 0);
          failTranscribe(fillUnlock, wire, "u2", 1);
        }
        fillUnlock.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        fillUnlock.transcribe(wire, "u2", secondPart, 1);
        fillUnlock.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          fillUnlock.proposals().map((p) => p.callId),
          label,
        ).toEqual(["c3"]);
        expect(
          fillUnlock
            .functionOutputs(wire)
            .map((o) => [o.call_id, o.response.outcome]),
          label,
        ).toEqual([
          ["c1", "needs_input"],
          ["c2", "needs_input"],
        ]);
      } finally {
        fillUnlock.session.terminate();
      }
    }

    // Reconnect isolation: conn 1 u2 failed part 1 + "現在" stays blocked; conn 2 reused item_id="u2" single-part "現在" unlocks
    const reconnFail = createOpenAiRig(true);
    try {
      const w1 = await reconnFail.connect("oai-300ecb-2-reconn-1");
      startAt(reconnFail, w1, "u1", 0);
      stopAt(reconnFail, w1, "u1", 1000);
      reconnFail.transcribe(w1, "u1", "明天");
      reconnFail.callTool(w1, "c1", "prepare_booking", ON_DEMAND_ARGS);
      reconnFail.playModelAudio(w1, audio160);
      startAt(reconnFail, w1, "u2", 2000);
      stopAt(reconnFail, w1, "u2", 3000);
      failTranscribe(reconnFail, w1, "u2", 1);
      reconnFail.transcribe(w1, "u2", "現在", 0);
      reconnFail.callTool(w1, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconnFail.proposals()).toHaveLength(0);
      const w2 = await reconnFail.reconnect("oai-300ecb-2-reconn-2");
      startAt(reconnFail, w2, "u2", 2000);
      stopAt(reconnFail, w2, "u2", 3000);
      reconnFail.transcribe(w2, "u2", "現在", 0);
      reconnFail.callTool(w2, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconnFail.proposals().map((p) => p.callId)).toEqual(["c3"]);
    } finally {
      reconnFail.session.terminate();
    }
  });

  it("retains clues and negations across conflicting same-item same-index OpenAI redeliveries (Codex f36587593a Finding 1)", async () => {
    const startAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioStartMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    };
    const stopAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioEndMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });
    };

    // Primary repro + overwrite variants (neutral, empty string, immediate)
    for (const [label, second] of [
      ["neutral", "從台北車站上車"],
      ["empty", ""],
      ["immediate", "現在就要"],
    ] as const) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect(`oai-f365-1-${label}`);
        startAt(rig, wire, "u1", 0);
        stopAt(rig, wire, "u1", 1000);
        rig.transcribe(wire, "u1", "明天", 0);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.transcribe(wire, "u1", second, 0);
        expect(
          rig.session
            .getLatestUtteranceRefs()
            .map((r) => [r.inputItemId, r.inputSequence]),
          label,
        ).toEqual([["u1", 1]]);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        startAt(rig, wire, "u2", 2000);
        stopAt(rig, wire, "u2", 3000);
        rig.transcribe(wire, "u2", "現在就要", 0);
        rig.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          rig.proposals().map((p) => p.callId),
          label,
        ).toEqual(["c4"]);
        expect(
          rig.functionOutputs(wire).map((o) => [o.call_id, o.response.outcome]),
          label,
        ).toEqual([
          ["c1", "needs_input"],
          ["c2", "needs_input"],
          ["c3", "needs_input"],
        ]);
      } finally {
        rig.session.terminate();
      }
    }

    // Both completed before c1
    const bothBefore = createOpenAiRig(true);
    try {
      const wire = await bothBefore.connect("oai-f365-1-both-before");
      startAt(bothBefore, wire, "u1", 0);
      stopAt(bothBefore, wire, "u1", 1000);
      bothBefore.transcribe(wire, "u1", "明天", 0);
      bothBefore.transcribe(wire, "u1", "從台北車站上車", 0);
      bothBefore.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      bothBefore.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      bothBefore.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(bothBefore, wire, "u2", 2000);
      stopAt(bothBefore, wire, "u2", 3000);
      bothBefore.transcribe(wire, "u2", "現在就要", 0);
      bothBefore.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(bothBefore.proposals().map((p) => p.callId)).toEqual(["c4"]);
      expect(
        bothBefore
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);
    } finally {
      bothBefore.session.terminate();
    }

    // Split clue overwrite (part 1 and part 0)
    for (const [label, idx] of [
      ["part1", 1],
      ["part0", 0],
    ] as const) {
      const split = createOpenAiRig(true);
      try {
        const wire = await split.connect(`oai-f365-1-split-${label}`);
        startAt(split, wire, "u1", 0);
        stopAt(split, wire, "u1", 1000);
        split.transcribe(wire, "u1", "明", 0);
        split.transcribe(wire, "u1", "天", 1);
        split.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        split.transcribe(wire, "u1", "好", idx);
        split.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        split.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        startAt(split, wire, "u2", 2000);
        stopAt(split, wire, "u2", 3000);
        split.transcribe(wire, "u2", "現在就要", 0);
        split.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          split.proposals().map((p) => p.callId),
          label,
        ).toEqual(["c4"]);
        expect(
          split
            .functionOutputs(wire)
            .map((o) => [o.call_id, o.response.outcome]),
          label,
        ).toEqual([
          ["c1", "needs_input"],
          ["c2", "needs_input"],
          ["c3", "needs_input"],
        ]);
      } finally {
        split.session.terminate();
      }
    }

    // Reverse late clue on u1 (neutral/immediate -> "明天")
    for (const [label, first] of [
      ["neutral-first", "從台北車站上車"],
      ["immediate-first", "現在就要"],
    ] as const) {
      const revClue = createOpenAiRig(true);
      try {
        const wire = await revClue.connect(`oai-f365-1-rev-${label}`);
        startAt(revClue, wire, "u1", 0);
        stopAt(revClue, wire, "u1", 1000);
        revClue.transcribe(wire, "u1", first, 0);
        revClue.transcribe(wire, "u1", "明天", 0);
        revClue.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        revClue.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        revClue.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        startAt(revClue, wire, "u2", 2000);
        stopAt(revClue, wire, "u2", 3000);
        revClue.transcribe(wire, "u2", "現在就要", 0);
        revClue.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          revClue.proposals().map((p) => p.callId),
          label,
        ).toEqual(["c4"]);
      } finally {
        revClue.session.terminate();
      }
    }

    // Post-clue negation overwrite on u2
    const negOverwrite = createOpenAiRig(true);
    try {
      const wire = await negOverwrite.connect("oai-f365-1-neg");
      startAt(negOverwrite, wire, "u1", 0);
      stopAt(negOverwrite, wire, "u1", 1000);
      negOverwrite.transcribe(wire, "u1", "明天", 0);
      negOverwrite.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      startAt(negOverwrite, wire, "u2", 2000);
      stopAt(negOverwrite, wire, "u2", 3000);
      negOverwrite.transcribe(wire, "u2", "不是要你馬上派車", 0);
      negOverwrite.transcribe(wire, "u2", "馬上派車", 0);
      negOverwrite.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      negOverwrite.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(negOverwrite, wire, "u3", 4000);
      stopAt(negOverwrite, wire, "u3", 5000);
      negOverwrite.transcribe(wire, "u3", "現在就要", 0);
      negOverwrite.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(negOverwrite.proposals().map((p) => p.callId)).toEqual(["c4"]);
      expect(
        negOverwrite
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);
    } finally {
      negOverwrite.session.terminate();
    }

    // Controls: identical content redelivery, same event_id, cross-index, failed->complete, no-clue neutral conflict
    const controls = createOpenAiRig(true);
    try {
      const wire = await controls.connect("oai-f365-1-ctrl-same-id");
      startAt(controls, wire, "u1", 0);
      stopAt(controls, wire, "u1", 1000);
      wire.message({
        event_id: "fixed_evt_1",
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "u1",
        content_index: 0,
        transcript: "明天",
      });
      wire.message({
        event_id: "fixed_evt_1",
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "u1",
        content_index: 0,
        transcript: "從台北車站上車",
      });
      controls.transcribe(wire, "u1", "明天", 0);
      controls.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      startAt(controls, wire, "u2", 2000);
      stopAt(controls, wire, "u2", 3000);
      controls.transcribe(wire, "u2", "現在就要", 0);
      controls.transcribe(wire, "u2", "現在就要", 0);
      controls.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(controls.proposals().map((p) => p.callId)).toEqual(["c2"]);
      expect(
        controls
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([["c1", "needs_input"]]);
    } finally {
      controls.session.terminate();
    }

    const crossIdx = createOpenAiRig(true);
    try {
      const wire = await crossIdx.connect("oai-f365-1-ctrl-cross");
      startAt(crossIdx, wire, "u1", 0);
      stopAt(crossIdx, wire, "u1", 1000);
      crossIdx.transcribe(wire, "u1", "明天", 0);
      crossIdx.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      startAt(crossIdx, wire, "u2", 2000);
      stopAt(crossIdx, wire, "u2", 3000);
      crossIdx.transcribe(wire, "u2", "不要", 0);
      crossIdx.transcribe(wire, "u2", "預約，現在就要", 1);
      crossIdx.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(crossIdx.proposals().map((p) => p.callId)).toEqual(["c2"]);
    } finally {
      crossIdx.session.terminate();
    }

    const failThenFill = createOpenAiRig(true);
    try {
      const wire = await failThenFill.connect("oai-f365-1-ctrl-fail");
      startAt(failThenFill, wire, "u1", 0);
      stopAt(failThenFill, wire, "u1", 1000);
      failThenFill.transcribe(wire, "u1", "明天", 0);
      failThenFill.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      startAt(failThenFill, wire, "u2", 2000);
      stopAt(failThenFill, wire, "u2", 3000);
      failThenFill.sendServer(wire, {
        type: "conversation.item.input_audio_transcription.failed",
        item_id: "u2",
        content_index: 1,
        error: { type: "server_error", message: "asr failed" },
      });
      failThenFill.transcribe(wire, "u2", "現在", 0);
      failThenFill.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      failThenFill.transcribe(wire, "u2", "就要", 1);
      failThenFill.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(failThenFill.proposals().map((p) => p.callId)).toEqual(["c3"]);
    } finally {
      failThenFill.session.terminate();
    }

    const neutralCtrl = createOpenAiRig(true);
    try {
      const wire = await neutralCtrl.connect("oai-f365-1-ctrl-neutral");
      startAt(neutralCtrl, wire, "u1", 0);
      stopAt(neutralCtrl, wire, "u1", 1000);
      neutralCtrl.transcribe(wire, "u1", "從台北車站上車", 0);
      neutralCtrl.transcribe(wire, "u1", "到松山機場", 0);
      neutralCtrl.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(neutralCtrl.proposals().map((p) => p.callId)).toEqual(["c1"]);
    } finally {
      neutralCtrl.session.terminate();
    }
  });

  it("compares OpenAI speech timing on shared basis without mixing audioStartMs and audioEndMs (Codex f36587593a Finding 2)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");
    const startAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioStartMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    };
    const stopAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioEndMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });
    };

    // Primary repro (without and with model audio): stop(u1,1000) -> start(u2,900) -> stop(u2,2000)
    for (const withAudio of [false, true]) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect(`oai-f365-2-fwd-${withAudio}`);
        stopAt(rig, wire, "u1", 1000);
        startAt(rig, wire, "u2", 900);
        stopAt(rig, wire, "u2", 2000);
        rig.transcribe(wire, "u2", "明天");
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        if (withAudio) rig.playModelAudio(wire, audio160);
        expect(
          rig.session
            .getLatestUtteranceRefs()
            .map((r) => [r.inputItemId, r.inputSequence]),
        ).toEqual([
          ["u1", 1],
          ["u2", 2],
        ]);
        rig.transcribe(wire, "u1", "現在就要");
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        startAt(rig, wire, "u1", 0);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        startAt(rig, wire, "u3", 4000);
        stopAt(rig, wire, "u3", 5000);
        rig.transcribe(wire, "u3", "現在就要");
        rig.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals().map((p) => p.callId)).toEqual(["c4"]);
        expect(
          rig.functionOutputs(wire).map((o) => [o.call_id, o.response.outcome]),
        ).toEqual([
          ["c1", "needs_input"],
          ["c2", "needs_input"],
          ["c3", "needs_input"],
        ]);
      } finally {
        rig.session.terminate();
      }
    }

    // Reverse 900..2000: u1="明天" -> c1 -> u2="現在就要" -> c2 allowed immediately
    const revOverlap = createOpenAiRig(true);
    try {
      const wire = await revOverlap.connect("oai-f365-2-rev");
      stopAt(revOverlap, wire, "u1", 1000);
      startAt(revOverlap, wire, "u2", 900);
      stopAt(revOverlap, wire, "u2", 2000);
      revOverlap.transcribe(wire, "u1", "明天");
      revOverlap.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      revOverlap.transcribe(wire, "u2", "現在就要");
      revOverlap.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(revOverlap.proposals().map((p) => p.callId)).toEqual(["c2"]);
      expect(
        revOverlap
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([["c1", "needs_input"]]);
    } finally {
      revOverlap.session.terminate();
    }

    // Equal-timestamp 0/1000 repro (forward + reverse)
    const tieFwd = createOpenAiRig(true);
    try {
      const wire = await tieFwd.connect("oai-f365-2-tie-fwd");
      tieFwd.speechStop(wire, "u1");
      tieFwd.speechStart(wire, "u2");
      tieFwd.speechStop(wire, "u2");
      tieFwd.transcribe(wire, "u2", "明天");
      tieFwd.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      tieFwd.transcribe(wire, "u1", "現在就要");
      tieFwd.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      tieFwd.speechStart(wire, "u1");
      tieFwd.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      tieFwd.speechStart(wire, "u3");
      tieFwd.speechStop(wire, "u3");
      tieFwd.transcribe(wire, "u3", "現在就要");
      tieFwd.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(tieFwd.proposals().map((p) => p.callId)).toEqual(["c4"]);
      expect(
        tieFwd
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);
    } finally {
      tieFwd.session.terminate();
    }

    const tieRev = createOpenAiRig(true);
    try {
      const wire = await tieRev.connect("oai-f365-2-tie-rev");
      tieRev.speechStop(wire, "u1");
      tieRev.speechStart(wire, "u2");
      tieRev.speechStop(wire, "u2");
      tieRev.transcribe(wire, "u1", "明天");
      tieRev.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      tieRev.transcribe(wire, "u2", "現在就要");
      tieRev.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(tieRev.proposals().map((p) => p.callId)).toEqual(["c2"]);
      expect(
        tieRev
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([["c1", "needs_input"]]);
    } finally {
      tieRev.session.terminate();
    }

    // Controls: start(u1,0) sent first, and u2=2000..3000
    const startFirst = createOpenAiRig(true);
    try {
      const wire = await startFirst.connect("oai-f365-2-start-first");
      startAt(startFirst, wire, "u1", 0);
      stopAt(startFirst, wire, "u1", 1000);
      startAt(startFirst, wire, "u2", 900);
      stopAt(startFirst, wire, "u2", 2000);
      startFirst.transcribe(wire, "u2", "明天");
      startFirst.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      startFirst.transcribe(wire, "u1", "現在就要");
      startFirst.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      startFirst.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(startFirst, wire, "u3", 4000);
      stopAt(startFirst, wire, "u3", 5000);
      startFirst.transcribe(wire, "u3", "現在就要");
      startFirst.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(startFirst.proposals().map((p) => p.callId)).toEqual(["c4"]);
    } finally {
      startFirst.session.terminate();
    }

    const disjoint = createOpenAiRig(true);
    try {
      const wire = await disjoint.connect("oai-f365-2-disjoint");
      stopAt(disjoint, wire, "u1", 1000);
      startAt(disjoint, wire, "u2", 2000);
      stopAt(disjoint, wire, "u2", 3000);
      disjoint.transcribe(wire, "u2", "明天");
      disjoint.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      disjoint.transcribe(wire, "u1", "現在就要");
      disjoint.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      startAt(disjoint, wire, "u1", 0);
      disjoint.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(disjoint, wire, "u3", 4000);
      stopAt(disjoint, wire, "u3", 5000);
      disjoint.transcribe(wire, "u3", "現在就要");
      disjoint.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(disjoint.proposals().map((p) => p.callId)).toEqual(["c4"]);
    } finally {
      disjoint.session.terminate();
    }

    // Disjoint partial timing: stop(u1,1000) + start(u2,900|2000) stays uncertain in both directions until shared basis arrives
    for (const u2Start of [900, 2000]) {
      const partialRev = createOpenAiRig(true);
      try {
        const wire = await partialRev.connect(`oai-f365-2-partial-${u2Start}`);
        stopAt(partialRev, wire, "u1", 1000);
        startAt(partialRev, wire, "u2", u2Start);
        partialRev.transcribe(wire, "u1", "明天");
        partialRev.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        partialRev.transcribe(wire, "u2", "現在就要");
        partialRev.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        expect(partialRev.proposals()).toHaveLength(0);
        stopAt(partialRev, wire, "u2", u2Start + 1000);
        partialRev.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(partialRev.proposals().map((p) => p.callId)).toEqual(["c3"]);
      } finally {
        partialRev.session.terminate();
      }
    }
  });

  it("retains observed clues across OpenAI split parts and Gemini finished chunks (Codex cd321196d8 Finding 1)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");
    const startAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioStartMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    };
    const stopAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioEndMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });
    };

    // OpenAI primary repro: "in 15 min" -> c1 -> "u" -> c2 -> "tes" -> c3 -> u2 "現在就要" -> c4
    const seqSplit = createOpenAiRig(true);
    try {
      const wire = await seqSplit.connect("oai-cd32-1-seq");
      startAt(seqSplit, wire, "u1", 0);
      stopAt(seqSplit, wire, "u1", 1000);
      seqSplit.transcribe(wire, "u1", "in 15 min", 0);
      seqSplit.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      seqSplit.transcribe(wire, "u1", "u", 1);
      seqSplit.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      seqSplit.transcribe(wire, "u1", "tes", 2);
      seqSplit.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(seqSplit, wire, "u2", 2000);
      stopAt(seqSplit, wire, "u2", 3000);
      seqSplit.transcribe(wire, "u2", "現在就要", 0);
      seqSplit.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(seqSplit.proposals().map((p) => p.callId)).toEqual(["c4"]);
      expect(
        seqSplit
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);
    } finally {
      seqSplit.session.terminate();
    }

    // OpenAI split "ut" + "es" with 160-byte model audio between calls
    const utSplit = createOpenAiRig(true);
    try {
      const wire = await utSplit.connect("oai-cd32-1-ut");
      startAt(utSplit, wire, "u1", 0);
      stopAt(utSplit, wire, "u1", 1000);
      utSplit.transcribe(wire, "u1", "in 15 min", 0);
      utSplit.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      utSplit.playModelAudio(wire, audio160);
      utSplit.transcribe(wire, "u1", "ut", 1);
      utSplit.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      utSplit.playModelAudio(wire, audio160);
      utSplit.transcribe(wire, "u1", "es", 2);
      utSplit.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(utSplit, wire, "u2", 2000);
      stopAt(utSplit, wire, "u2", 3000);
      utSplit.transcribe(wire, "u2", "現在就要", 0);
      utSplit.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(utSplit.proposals().map((p) => p.callId)).toEqual(["c4"]);
      expect(
        utSplit
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);
    } finally {
      utSplit.session.terminate();
    }

    // OpenAI: two parts arrive first, then 3 consecutive tool calls before tail
    const twoFirst = createOpenAiRig(true);
    try {
      const wire = await twoFirst.connect("oai-cd32-1-two");
      startAt(twoFirst, wire, "u1", 0);
      stopAt(twoFirst, wire, "u1", 1000);
      twoFirst.transcribe(wire, "u1", "in 15 min", 0);
      twoFirst.transcribe(wire, "u1", "u", 1);
      twoFirst.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      twoFirst.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      twoFirst.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      twoFirst.transcribe(wire, "u1", "tes", 2);
      twoFirst.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      startAt(twoFirst, wire, "u2", 2000);
      stopAt(twoFirst, wire, "u2", 3000);
      twoFirst.transcribe(wire, "u2", "現在就要", 0);
      twoFirst.callTool(wire, "c5", "prepare_booking", ON_DEMAND_ARGS);
      expect(twoFirst.proposals().map((p) => p.callId)).toEqual(["c5"]);
      expect(
        twoFirst
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
        ["c4", "needs_input"],
      ]);
    } finally {
      twoFirst.session.terminate();
    }

    // OpenAI control: one-shot "in 15 min" + "utes"
    const oneShot = createOpenAiRig(true);
    try {
      const wire = await oneShot.connect("oai-cd32-1-oneshot");
      startAt(oneShot, wire, "u1", 0);
      stopAt(oneShot, wire, "u1", 1000);
      oneShot.transcribe(wire, "u1", "in 15 min", 0);
      oneShot.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      oneShot.transcribe(wire, "u1", "utes", 1);
      oneShot.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      startAt(oneShot, wire, "u2", 2000);
      stopAt(oneShot, wire, "u2", 3000);
      oneShot.transcribe(wire, "u2", "現在就要", 0);
      oneShot.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(oneShot.proposals().map((p) => p.callId)).toEqual(["c3"]);
    } finally {
      oneShot.session.terminate();
    }

    // OpenAI controls: 不要 + 預約，現在就要 forward/reverse and no-clue neutral
    for (const order of [
      [
        [0, "不要"],
        [1, "預約，現在就要"],
      ],
      [
        [1, "預約，現在就要"],
        [0, "不要"],
      ],
    ] as const) {
      const exc = createOpenAiRig(true);
      try {
        const wire = await exc.connect(`oai-cd32-1-exc-${order[0][0]}`);
        startAt(exc, wire, "u1", 0);
        stopAt(exc, wire, "u1", 1000);
        for (const [idx, text] of order) {
          exc.transcribe(wire, "u1", text, idx);
        }
        exc.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        expect(exc.proposals().map((p) => p.callId)).toEqual(["c1"]);
      } finally {
        exc.session.terminate();
      }
    }

    const neutral = createOpenAiRig(true);
    try {
      const wire = await neutral.connect("oai-cd32-1-neutral");
      startAt(neutral, wire, "u1", 0);
      stopAt(neutral, wire, "u1", 1000);
      neutral.transcribe(wire, "u1", "從台北車站上車", 0);
      neutral.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(neutral.proposals().map((p) => p.callId)).toEqual(["c1"]);
    } finally {
      neutral.session.terminate();
    }

    // Gemini repro: ("in 15 min", false) -> c1 -> ("u", false) -> ("", true) -> c2 -> ("好", true) -> c3 -> ("現在就要", true) -> c4
    const gemTrunc = createGeminiRig();
    try {
      const wire = await gemTrunc.connect("gem-cd32-1-trunc");
      gemTrunc.say(wire, "in 15 min", false);
      gemTrunc.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      gemTrunc.say(wire, "u", false);
      gemTrunc.say(wire, "", true);
      gemTrunc.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      gemTrunc.say(wire, "好", true);
      gemTrunc.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      gemTrunc.say(wire, "現在就要", true);
      gemTrunc.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(gemTrunc.proposals().map((p) => p.callId)).toEqual(["1:c4"]);
      expect(
        gemTrunc.toolResponses(wire).map((r) => [r.id, r.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);
    } finally {
      gemTrunc.session.terminate();
    }

    // Gemini controls: normal 3-part and 不要預約 + ，現在就要
    const gemNormal = createGeminiRig();
    try {
      const wire = await gemNormal.connect("gem-cd32-1-normal");
      gemNormal.say(wire, "in 15 min", false);
      gemNormal.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      gemNormal.say(wire, "u", false);
      gemNormal.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      gemNormal.say(wire, "tes", true);
      gemNormal.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      gemNormal.say(wire, "現在就要", true);
      gemNormal.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(gemNormal.proposals().map((p) => p.callId)).toEqual(["1:c4"]);
    } finally {
      gemNormal.session.terminate();
    }

    const gemExc = createGeminiRig();
    try {
      const wire = await gemExc.connect("gem-cd32-1-exc");
      gemExc.say(wire, "不要預約", false);
      gemExc.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      gemExc.say(wire, "，現在就要", true);
      gemExc.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(gemExc.proposals().map((p) => p.callId)).toEqual(["1:c2"]);
      expect(
        gemExc.toolResponses(wire).map((r) => [r.id, r.response.outcome]),
      ).toEqual([["c1", "needs_input"]]);
    } finally {
      gemExc.session.terminate();
    }
  });

  it("allows equivalent complete immediate unlock variants on same OpenAI content_index (Codex cd321196d8 Finding 2)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");
    const startAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioStartMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    };
    const stopAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioEndMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });
    };

    // Primary repro: u1 POI -> c1 -> tr(u2,"現在就要",0) -> tr(u2,"現在就要 ",0) -> c2, c3
    const primary = createOpenAiRig(true);
    try {
      const wire = await primary.connect("oai-cd32-2-primary");
      startAt(primary, wire, "u1", 0);
      stopAt(primary, wire, "u1", 1000);
      primary.transcribe(wire, "u1", "我在七點半便利商店要叫車", 0);
      primary.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      startAt(primary, wire, "u2", 2000);
      stopAt(primary, wire, "u2", 3000);
      primary.transcribe(wire, "u2", "現在就要", 0);
      primary.transcribe(wire, "u2", "現在就要 ", 0);
      primary.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      primary.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(primary.proposals().map((p) => p.callId)).toEqual(["c2", "c3"]);
      expect(
        primary
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([["c1", "needs_input"]]);
    } finally {
      primary.session.terminate();
    }

    // Second variant moved after c2
    const afterC2 = createOpenAiRig(true);
    try {
      const wire = await afterC2.connect("oai-cd32-2-afterc2");
      startAt(afterC2, wire, "u1", 0);
      stopAt(afterC2, wire, "u1", 1000);
      afterC2.transcribe(wire, "u1", "我在七點半便利商店要叫車", 0);
      afterC2.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      startAt(afterC2, wire, "u2", 2000);
      stopAt(afterC2, wire, "u2", 3000);
      afterC2.transcribe(wire, "u2", "現在就要", 0);
      afterC2.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      afterC2.transcribe(wire, "u2", "現在就要 ", 0);
      afterC2.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(afterC2.proposals().map((p) => p.callId)).toEqual(["c2", "c3"]);
      expect(
        afterC2
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([["c1", "needs_input"]]);
    } finally {
      afterC2.session.terminate();
    }

    // Reverse order, trailing period, 現在/現在。, and sole exception with trailing space
    for (const [label, v1, v2] of [
      ["reverse", "現在就要 ", "現在就要"],
      ["period", "現在就要", "現在就要。"],
      ["now-period", "現在", "現在。"],
      ["exception-space", "不要預約，現在就要", "不要預約，現在就要 "],
    ] as const) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect(`oai-cd32-2-${label}`);
        startAt(rig, wire, "u1", 0);
        stopAt(rig, wire, "u1", 1000);
        rig.transcribe(wire, "u1", "我在七點半便利商店要叫車", 0);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        startAt(rig, wire, "u2", 2000);
        stopAt(rig, wire, "u2", 3000);
        rig.transcribe(wire, "u2", v1, 0);
        rig.transcribe(wire, "u2", v2, 0);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          rig.proposals().map((p) => p.callId),
          label,
        ).toEqual(["c2", "c3"]);
      } finally {
        rig.session.terminate();
      }
    }

    // Existing booking inquiry recovery without escalation
    const inquiry = createOpenAiRig(true);
    try {
      const wire = await inquiry.connect("oai-cd32-2-inquiry");
      startAt(inquiry, wire, "u1", 0);
      stopAt(inquiry, wire, "u1", 1000);
      inquiry.transcribe(wire, "u1", "我想查我明天的預約單", 0);
      inquiry.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      inquiry.playModelAudio(wire, audio160);
      startAt(inquiry, wire, "u2", 2000);
      stopAt(inquiry, wire, "u2", 3000);
      inquiry.transcribe(wire, "u2", "現在就要", 0);
      inquiry.transcribe(wire, "u2", "現在就要 ", 0);
      inquiry.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(inquiry.proposals().map((p) => p.callId)).toEqual(["c2"]);
      expect(
        inquiry
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([["c1", "needs_input"]]);
    } finally {
      inquiry.session.terminate();
    }

    // Negative controls: negation, clue, gap, failed part, cross-part whitespace/punctuation
    for (const [label, v1, v2] of [
      ["neg", "現在就要", "現在不行"],
      ["clue", "現在就要", "明天"],
    ] as const) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect(`oai-cd32-2-block-${label}`);
        startAt(rig, wire, "u1", 0);
        stopAt(rig, wire, "u1", 1000);
        rig.transcribe(wire, "u1", "我在七點半便利商店要叫車", 0);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        startAt(rig, wire, "u2", 2000);
        stopAt(rig, wire, "u2", 3000);
        rig.transcribe(wire, "u2", v1, 0);
        rig.transcribe(wire, "u2", v2, 0);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        startAt(rig, wire, "u3", 4000);
        stopAt(rig, wire, "u3", 5000);
        rig.transcribe(wire, "u3", "現在就要", 0);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          rig.proposals().map((p) => p.callId),
          label,
        ).toEqual(["c3"]);
      } finally {
        rig.session.terminate();
      }
    }

    const gapRig = createOpenAiRig(true);
    try {
      const wire = await gapRig.connect("oai-cd32-2-gap");
      startAt(gapRig, wire, "u1", 0);
      stopAt(gapRig, wire, "u1", 1000);
      gapRig.transcribe(wire, "u1", "我在七點半便利商店要叫車", 0);
      gapRig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      startAt(gapRig, wire, "u2", 2000);
      stopAt(gapRig, wire, "u2", 3000);
      gapRig.transcribe(wire, "u2", "現在就要", 1);
      gapRig.transcribe(wire, "u2", "現在就要 ", 1);
      gapRig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(gapRig.proposals()).toHaveLength(0);
    } finally {
      gapRig.session.terminate();
    }

    const failRig = createOpenAiRig(true);
    try {
      const wire = await failRig.connect("oai-cd32-2-fail");
      startAt(failRig, wire, "u1", 0);
      stopAt(failRig, wire, "u1", 1000);
      failRig.transcribe(wire, "u1", "我在七點半便利商店要叫車", 0);
      failRig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      startAt(failRig, wire, "u2", 2000);
      stopAt(failRig, wire, "u2", 3000);
      failRig.transcribe(wire, "u2", "現在就要", 0);
      failRig.transcribe(wire, "u2", "現在就要 ", 0);
      failRig.sendServer(wire, {
        type: "conversation.item.input_audio_transcription.failed",
        item_id: "u2",
        content_index: 1,
        error: { message: "transcription failed" },
      });
      failRig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(failRig.proposals()).toHaveLength(0);
    } finally {
      failRig.session.terminate();
    }

    for (const [label, parts] of [
      ["in-space-15", ["in", " ", "15 minutes"]],
      ["6-colon-30am", ["6", ":", "30 am"]],
    ] as const) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect(`oai-cd32-2-${label}`);
        startAt(rig, wire, "u1", 0);
        stopAt(rig, wire, "u1", 1000);
        parts.forEach((p, idx) => rig.transcribe(wire, "u1", p, idx));
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), label).toHaveLength(0);
      } finally {
        rig.session.terminate();
      }
    }
  });

  it("retains clues and contiguous prefixes across out-of-order OpenAI content_index arrivals (Codex 6147594364 Finding 1)", async () => {
    const audio160 = Buffer.alloc(160, 0x7f).toString("base64");
    const startAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioStartMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    };
    const stopAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioEndMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });
    };

    // Group 1 primary: start/stop(u1) -> (1,"u") -> (0,"in 15 min") -> c1, c2 -> (2,"tes") -> c3 -> u2 "現在就要" -> c4
    const g1Primary = createOpenAiRig(true);
    try {
      const wire = await g1Primary.connect("oai-6147-g1-primary");
      startAt(g1Primary, wire, "u1", 0);
      stopAt(g1Primary, wire, "u1", 1000);
      g1Primary.transcribe(wire, "u1", "u", 1);
      g1Primary.transcribe(wire, "u1", "in 15 min", 0);
      g1Primary.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      g1Primary.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      g1Primary.transcribe(wire, "u1", "tes", 2);
      g1Primary.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(g1Primary, wire, "u2", 2000);
      stopAt(g1Primary, wire, "u2", 3000);
      g1Primary.transcribe(wire, "u2", "現在就要", 0);
      g1Primary.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(g1Primary.proposals().map((p) => p.callId)).toEqual(["c4"]);
      expect(
        g1Primary
          .functionOutputs(wire)
          .map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([
        ["c1", "needs_input"],
        ["c2", "needs_input"],
        ["c3", "needs_input"],
      ]);
    } finally {
      g1Primary.session.terminate();
    }

    // Group 1 variants: "ut" + "es" with and without 160-byte audio between c1 and c2
    for (const withAudio of [false, true]) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect(`oai-6147-g1-ut-${withAudio}`);
        startAt(rig, wire, "u1", 0);
        stopAt(rig, wire, "u1", 1000);
        rig.transcribe(wire, "u1", "ut", 1);
        rig.transcribe(wire, "u1", "in 15 min", 0);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        if (withAudio) rig.playModelAudio(wire, audio160);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.transcribe(wire, "u1", "es", 2);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        startAt(rig, wire, "u2", 2000);
        stopAt(rig, wire, "u2", 3000);
        rig.transcribe(wire, "u2", "現在就要", 0);
        rig.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          rig.proposals().map((p) => p.callId),
          `ut+es audio=${withAudio}`,
        ).toEqual(["c4"]);
      } finally {
        rig.session.terminate();
      }
    }

    // Group 1 4-part prefix: ["in ", "15 min", "u", "tes"] arriving 2 -> 1 -> 0 -> c1, c2 -> 3 -> c3 -> u2 -> c4
    const g1Prefix4 = createOpenAiRig(true);
    try {
      const wire = await g1Prefix4.connect("oai-6147-g1-prefix4");
      startAt(g1Prefix4, wire, "u1", 0);
      stopAt(g1Prefix4, wire, "u1", 1000);
      g1Prefix4.transcribe(wire, "u1", "u", 2);
      g1Prefix4.transcribe(wire, "u1", "15 min", 1);
      g1Prefix4.transcribe(wire, "u1", "in ", 0);
      g1Prefix4.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      g1Prefix4.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      g1Prefix4.transcribe(wire, "u1", "tes", 3);
      g1Prefix4.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(g1Prefix4, wire, "u2", 2000);
      stopAt(g1Prefix4, wire, "u2", 3000);
      g1Prefix4.transcribe(wire, "u2", "現在就要", 0);
      g1Prefix4.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(g1Prefix4.proposals().map((p) => p.callId)).toEqual(["c4"]);
    } finally {
      g1Prefix4.session.terminate();
    }

    // Group 1 controls: forward 0->1 and all-3-before-c1
    for (const [label, order] of [
      ["forward", [0, 1, 2]],
      ["all-before-c1", [1, 0, 2]],
    ] as const) {
      const rig = createOpenAiRig(true);
      const parts = ["in 15 min", "u", "tes"] as const;
      try {
        const wire = await rig.connect(`oai-6147-g1-ctrl-${label}`);
        startAt(rig, wire, "u1", 0);
        stopAt(rig, wire, "u1", 1000);
        if (label === "forward") {
          rig.transcribe(wire, "u1", parts[0], 0);
          rig.transcribe(wire, "u1", parts[1], 1);
          rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
          rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
          rig.transcribe(wire, "u1", parts[2], 2);
          rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        } else {
          for (const idx of order) rig.transcribe(wire, "u1", parts[idx]!, idx);
          rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
          rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
          rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        }
        startAt(rig, wire, "u2", 2000);
        stopAt(rig, wire, "u2", 3000);
        rig.transcribe(wire, "u2", "現在就要", 0);
        rig.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          rig.proposals().map((p) => p.callId),
          label,
        ).toEqual(["c4"]);
      } finally {
        rig.session.terminate();
      }
    }

    // Group 2 (already-locked): u1 "明天" -> c1 -> audio160 -> u2 reverse -> c2 -> tail -> c3 -> u3 "現在就要" -> c4
    for (const [label, parts, reverse] of [
      ["in-15-min-rev", ["現在就要 in 15 min", "u", "tes"], true],
      ["in-15-min-fwd", ["現在就要 in 15 min", "u", "tes"], false],
      ["6-30-am-rev", ["現在就要 6:30", "a", "m"], true],
      ["6-30-am-fwd", ["現在就要 6:30", "a", "m"], false],
    ] as const) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect(`oai-6147-g2-${label}`);
        startAt(rig, wire, "u1", 0);
        stopAt(rig, wire, "u1", 1000);
        rig.transcribe(wire, "u1", "明天", 0);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.playModelAudio(wire, audio160);
        startAt(rig, wire, "u2", 2000);
        stopAt(rig, wire, "u2", 3000);
        if (reverse) {
          rig.transcribe(wire, "u2", parts[1], 1);
          rig.transcribe(wire, "u2", parts[0], 0);
        } else {
          rig.transcribe(wire, "u2", parts[0], 0);
          rig.transcribe(wire, "u2", parts[1], 1);
        }
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.transcribe(wire, "u2", parts[2], 2);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        startAt(rig, wire, "u3", 4000);
        stopAt(rig, wire, "u3", 5000);
        rig.transcribe(wire, "u3", "現在就要", 0);
        rig.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          rig.proposals().map((p) => p.callId),
          label,
        ).toEqual(["c4"]);
        expect(
          rig.functionOutputs(wire).map((o) => [o.call_id, o.response.outcome]),
          label,
        ).toEqual([
          ["c1", "needs_input"],
          ["c2", "needs_input"],
          ["c3", "needs_input"],
        ]);
      } finally {
        rig.session.terminate();
      }
    }

    // Group 2 4-part prefix variant
    const g2Prefix4 = createOpenAiRig(true);
    try {
      const wire = await g2Prefix4.connect("oai-6147-g2-prefix4");
      startAt(g2Prefix4, wire, "u1", 0);
      stopAt(g2Prefix4, wire, "u1", 1000);
      g2Prefix4.transcribe(wire, "u1", "明天", 0);
      g2Prefix4.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      g2Prefix4.playModelAudio(wire, audio160);
      startAt(g2Prefix4, wire, "u2", 2000);
      stopAt(g2Prefix4, wire, "u2", 3000);
      g2Prefix4.transcribe(wire, "u2", "u", 2);
      g2Prefix4.transcribe(wire, "u2", "15 min", 1);
      g2Prefix4.transcribe(wire, "u2", "現在就要 in ", 0);
      g2Prefix4.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      g2Prefix4.transcribe(wire, "u2", "tes", 3);
      g2Prefix4.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(g2Prefix4, wire, "u3", 4000);
      stopAt(g2Prefix4, wire, "u3", 5000);
      g2Prefix4.transcribe(wire, "u3", "現在就要", 0);
      g2Prefix4.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(g2Prefix4.proposals().map((p) => p.callId)).toEqual(["c4"]);
    } finally {
      g2Prefix4.session.terminate();
    }

    // Reverse exception control: "不要" + "預約，現在就要" arriving 1 -> 0 unlocks
    const excRev = createOpenAiRig(true);
    try {
      const wire = await excRev.connect("oai-6147-exc-rev");
      startAt(excRev, wire, "u1", 0);
      stopAt(excRev, wire, "u1", 1000);
      excRev.transcribe(wire, "u1", "明天", 0);
      excRev.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      startAt(excRev, wire, "u2", 2000);
      stopAt(excRev, wire, "u2", 3000);
      excRev.transcribe(wire, "u2", "預約，現在就要", 1);
      excRev.transcribe(wire, "u2", "不要", 0);
      excRev.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(excRev.proposals().map((p) => p.callId)).toEqual(["c2"]);
    } finally {
      excRev.session.terminate();
    }
  });

  it("handles OpenAI >256 variant combinations for F (lock) and A (equivalent unlock) (Codex b497c718 Findings 1 & 2)", async () => {
    const audio160 = Buffer.alloc(160, 0x55).toString("base64");
    const startAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioStartMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_started",
        audio_start_ms: audioStartMs,
        item_id: itemId,
      });
    };
    const stopAt = (
      rig: ReturnType<typeof createOpenAiRig>,
      wire: WireDouble,
      itemId: string,
      audioEndMs: number,
    ) => {
      rig.sendServer(wire, {
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: audioEndMs,
        item_id: itemId,
      });
    };

    const F = [
      ["請十 ", "分", "鐘", "後", "來", "接", "我"],
      ["請十 ", "分 ", "钟", "后", "来", "接 ", "我。"],
      ["請十 ", " 分", "鐘 ", "後 ", "來 ", "接 ", "我。"],
      ["請十", "分", "鐘", "後", "來", "接", "我"],
    ] as const;
    const A = [
      ["不要", "預", "約", "，", "現在就", "要"],
      ["不要 ", "预", "约", ",", "现在就", "要。"],
      ["不要\u3000", "預", "約 ", "， ", "現在就", "要 "],
    ] as const;

    // Finding 1: F forward, no-audio, reverse column order, and controls
    for (const [label, rows, withAudio, reverseCols] of [
      ["F-fwd-audio", F, true, false],
      ["F-fwd-no-audio", F, false, false],
      ["F-rev-audio", F, true, true],
      ["F-last-only", [F[3]], true, false],
      ["F-last-first", [F[3], F[0], F[1], F[2]], true, false],
      [
        "F-row2-col4",
        [F[0], F[1], ["請十 ", " 分", "鐘 ", "後 ", "來", "接 ", "我。"], F[3]],
        true,
        false,
      ],
    ] as const) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect(`oai-b497-${label}`);
        startAt(rig, wire, "u1", 0);
        stopAt(rig, wire, "u1", 1000);
        for (const row of rows) {
          const indices = reverseCols
            ? [...row.keys()].reverse()
            : [...row.keys()];
          for (const idx of indices) {
            rig.transcribe(wire, "u1", row[idx]!, idx);
          }
        }
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        if (withAudio) rig.playModelAudio(wire, audio160);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        startAt(rig, wire, "u2", 2000);
        stopAt(rig, wire, "u2", 3000);
        rig.transcribe(wire, "u2", "好", 0);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        startAt(rig, wire, "u3", 4000);
        stopAt(rig, wire, "u3", 5000);
        rig.transcribe(wire, "u3", "現在就要", 0);
        rig.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
        expect(
          rig.proposals().map((p) => p.callId),
          label,
        ).toEqual(["c4"]);
        expect(
          rig.functionOutputs(wire).map((o) => [o.call_id, o.response.outcome]),
          label,
        ).toEqual([
          ["c1", "needs_input"],
          ["c2", "needs_input"],
          ["c3", "needs_input"],
        ]);
      } finally {
        rig.session.terminate();
      }
    }

    // Finding 2: A after POI clue (only c1 blocked; c2..c4 proposed)
    const aPoi = createOpenAiRig(true);
    try {
      const wire = await aPoi.connect("oai-b497-A-poi");
      startAt(aPoi, wire, "u1", 0);
      stopAt(aPoi, wire, "u1", 1000);
      aPoi.transcribe(wire, "u1", "我在七點半便利商店要叫車", 0);
      aPoi.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      aPoi.playModelAudio(wire, audio160);
      startAt(aPoi, wire, "u2", 2000);
      stopAt(aPoi, wire, "u2", 3000);
      for (const row of A) {
        row.forEach((part, idx) => aPoi.transcribe(wire, "u2", part, idx));
      }
      aPoi.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      aPoi.playModelAudio(wire, audio160);
      aPoi.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(aPoi, wire, "u3", 4000);
      stopAt(aPoi, wire, "u3", 5000);
      aPoi.transcribe(wire, "u3", "現在就要", 0);
      aPoi.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(aPoi.proposals().map((p) => p.callId)).toEqual(["c2", "c3", "c4"]);
      expect(
        aPoi.functionOutputs(wire).map((o) => [o.call_id, o.response.outcome]),
      ).toEqual([["c1", "needs_input"]]);
    } finally {
      aPoi.session.terminate();
    }

    // Finding 2: existing booking inquiry, c2 after A[0], no re-lock after A[1..2]
    const aInquiry = createOpenAiRig(true);
    try {
      const wire = await aInquiry.connect("oai-b497-A-inquiry");
      startAt(aInquiry, wire, "u1", 0);
      stopAt(aInquiry, wire, "u1", 1000);
      aInquiry.transcribe(wire, "u1", "我想查我明天的預約單", 0);
      aInquiry.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      aInquiry.playModelAudio(wire, audio160);
      startAt(aInquiry, wire, "u2", 2000);
      stopAt(aInquiry, wire, "u2", 3000);
      A[0].forEach((part, idx) => aInquiry.transcribe(wire, "u2", part, idx));
      aInquiry.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      A[1].forEach((part, idx) => aInquiry.transcribe(wire, "u2", part, idx));
      A[2].forEach((part, idx) => aInquiry.transcribe(wire, "u2", part, idx));
      aInquiry.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(aInquiry, wire, "u3", 4000);
      stopAt(aInquiry, wire, "u3", 5000);
      aInquiry.transcribe(wire, "u3", "現在就要", 0);
      aInquiry.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(aInquiry.proposals().map((p) => p.callId)).toEqual([
        "c2",
        "c3",
        "c4",
      ]);
    } finally {
      aInquiry.session.terminate();
    }

    // Finding 2 negative control: conflict variant blocks c2/c3 until u3
    const aConflict = createOpenAiRig(true);
    try {
      const wire = await aConflict.connect("oai-b497-A-conflict");
      startAt(aConflict, wire, "u1", 0);
      stopAt(aConflict, wire, "u1", 1000);
      aConflict.transcribe(wire, "u1", "我在七點半便利商店要叫車", 0);
      aConflict.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      aConflict.playModelAudio(wire, audio160);
      startAt(aConflict, wire, "u2", 2000);
      stopAt(aConflict, wire, "u2", 3000);
      for (const row of A) {
        row.forEach((part, idx) => aConflict.transcribe(wire, "u2", part, idx));
      }
      aConflict.transcribe(wire, "u2", "現在不行", 5);
      aConflict.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      aConflict.playModelAudio(wire, audio160);
      aConflict.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      startAt(aConflict, wire, "u3", 4000);
      stopAt(aConflict, wire, "u3", 5000);
      aConflict.transcribe(wire, "u3", "現在就要", 0);
      aConflict.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(aConflict.proposals().map((p) => p.callId)).toEqual(["c4"]);
    } finally {
      aConflict.session.terminate();
    }
  });
});
