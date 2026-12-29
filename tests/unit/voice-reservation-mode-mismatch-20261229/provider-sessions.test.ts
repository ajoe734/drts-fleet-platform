import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type {
  NativeVoiceDuplexEvent,
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import { TIMING_MODE_MISMATCH_CLARIFICATION_ACTION } from "../../../apps/voice-media-worker/src/providers/native-voice/booking-timing-intent";
import { makeSpeechMuLawFrame } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";

function sendGeminiAudio(
  session: GeminiLiveDuplexSession,
  ms: number,
  speech: boolean,
) {
  const frame = speech
    ? makeSpeechMuLawFrame()
    : new Uint8Array(160).fill(0xff);
  for (let elapsed = 0; elapsed < ms; elapsed += 20) {
    session.sendAudioFrame(frame);
  }
}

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

  const transcribe = (wire: WireDouble, itemId: string, transcript: string) => {
    sendServer(wire, {
      type: "conversation.item.input_audio_transcription.completed",
      item_id: itemId,
      content_index: 0,
      transcript,
    });
  };

  const say = (wire: WireDouble, itemId: string, transcript: string) => {
    speechStart(wire, itemId);
    speechStop(wire, itemId);
    transcribe(wire, itemId, transcript);
  };

  const callTool = (
    wire: WireDouble,
    callId: string,
    name: string,
    args: Record<string, unknown>,
    opts?: { finish?: boolean; responseId?: string },
  ) => {
    const responseId = opts?.responseId ?? `resp_${++respSeq}`;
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
    if (opts?.finish !== false) {
      sendServer(wire, {
        type: "response.done",
        response: { id: responseId, status: "completed", output: [] },
      });
    }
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
    callTool,
    functionOutputs,
    responseCreates,
    proposals,
  };
}

function expectClarificationPayload(
  response: Record<string, unknown>,
  correlationRef: string,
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
      action_required: TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
    },
  });
}

describe("VOICE-RESERVATION-MODE-MISMATCH-20261229: GeminiLiveDuplexSession event sequences", () => {
  it("preserves mismatch lock across reconnect and unlocks only on new caller speech", async () => {
    const rig = createGeminiRig();
    try {
      const wire1 = await rig.connect("gem-1");
      rig.say(wire1, "我要預約明天早上六點半的一般計程車");
      rig.callTool(wire1, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      expect(rig.toolResponses(wire1)).toHaveLength(1);
      expectClarificationPayload(rig.toolResponses(wire1)[0]!.response, "1:c1");

      // Reconnect before caller responds; model retries on_demand immediately.
      const wire2 = await rig.reconnect("gem-2");
      rig.callTool(wire2, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      expect(rig.toolResponses(wire2)).toHaveLength(1);
      expectClarificationPayload(rig.toolResponses(wire2)[0]!.response, "2:c2");

      // New caller speech switches to now -> proposal allowed.
      rig.say(wire2, "不好意思，改現在出發");
      rig.callTool(wire2, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(1);
      expect(rig.proposals()[0]!.callId).toBe("2:c3");
    } finally {
      rig.session.terminate();
    }
  });

  it("keeps late tail blocked even after model audio and supports external caller speech boundaries (Finding 1)", async () => {
    const rig = createGeminiRig();
    try {
      const wire = await rig.connect();
      rig.say(wire, "我要預約明天早上六點半", false);
      rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);

      // Model speaks clarification; late tail arrives with NO new caller speech -> all 3 stay blocked.
      rig.playModelAudio(wire);
      rig.say(wire, "的一般計程車", true);
      rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      expect(rig.toolResponses(wire)).toHaveLength(3);
      for (const [idx, callId] of ["1:c1", "1:c2", "1:c3"].entries()) {
        expectClarificationPayload(
          rig.toolResponses(wire)[idx]!.response,
          callId,
        );
      }
    } finally {
      rig.session.terminate();
    }

    // External caller speech boundary contract on Gemini session.
    const ext = createGeminiRig();
    try {
      ext.session.enableCallerSpeechBoundaries();
      const wire = await ext.connect("gem-ext-1");
      ext.session.noteCallerSpeechStarted();
      ext.say(wire, "我要預約明天早上六點半", false);
      ext.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      // Same utterance finishes after mid-utterance clarification -> must NOT unlock.
      ext.session.noteCallerSpeechEnded();
      ext.playModelAudio(wire);
      ext.say(wire, "的一般計程車", true);
      ext.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      ext.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(ext.proposals()).toHaveLength(0);
      expect(ext.toolResponses(wire)).toHaveLength(3);

      // New caller speech with no transcript unlocks once speech ends.
      ext.session.noteCallerSpeechStarted();
      ext.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(ext.proposals()).toHaveLength(0);
      ext.session.noteCallerSpeechEnded();
      ext.callTool(wire, "c5", "prepare_booking", ON_DEMAND_ARGS);
      expect(ext.proposals()).toHaveLength(1);
      expect(ext.proposals()[0]!.callId).toBe("1:c5");

      // New caller speech reiterating reservation re-blocks on_demand and allows scheduled.
      ext.session.noteCallerSpeechStarted();
      ext.say(wire, "還是要預約明天早上七點", true);
      ext.session.noteCallerSpeechEnded();
      ext.callTool(wire, "c6", "prepare_booking", ON_DEMAND_ARGS);
      expect(ext.proposals()).toHaveLength(1);
      ext.callTool(wire, "c7", "prepare_booking", SCHEDULED_ARGS);
      expect(ext.proposals()).toHaveLength(2);
      expect(ext.proposals()[1]!.callId).toBe("1:c7");
    } finally {
      ext.session.terminate();
    }
  });

  it("blocks Finding 3 new reservation phrases and unlocks Finding 4 POI immediate replies on Gemini", async () => {
    for (const phrase of [
      "請問可以幫我預約明天早上六點半的車嗎",
      "我要預約明天早上六點半，不要馬上出發",
      "不是明天是後天早上六點半",
      "請十分鐘後來接我",
    ]) {
      const rig = createGeminiRig();
      try {
        const wire = await rig.connect();
        rig.say(wire, phrase);
        rig.callTool(wire, "f3_c1", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), phrase).toHaveLength(0);
        expectClarificationPayload(
          rig.toolResponses(wire)[0]!.response,
          "1:f3_c1",
        );
      } finally {
        rig.session.terminate();
      }
    }

    const poi = createGeminiRig();
    try {
      const wire = await poi.connect();
      poi.say(wire, "我在七點半星光小築要叫車");
      poi.callTool(wire, "p1", "prepare_booking", ON_DEMAND_ARGS);
      expect(poi.proposals()).toHaveLength(0);
      poi.say(wire, "現在就要，我在七點半星光小築");
      poi.callTool(wire, "p2", "prepare_booking", ON_DEMAND_ARGS);
      expect(poi.proposals()).toHaveLength(1);
      expect(poi.proposals()[0]!.callId).toBe("1:p2");
      poi.say(wire, "改預約明天早上七點半");
      poi.callTool(wire, "p3", "prepare_booking", ON_DEMAND_ARGS);
      expect(poi.proposals()).toHaveLength(1);
    } finally {
      poi.session.terminate();
    }
  });

  it("Finding 1 (41f424b717): keeps late tail blocked after interrupted=true and across reconnect on Gemini", async () => {
    // Interrupted=true before late tail.
    const interrupted = createGeminiRig();
    try {
      const wire = await interrupted.connect("gem-int-1");
      interrupted.say(wire, "我要預約明天早上六點半", false);
      interrupted.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      interrupted.playModelAudio(wire);
      wire.message({ serverContent: { interrupted: true } });
      interrupted.say(wire, "的一般計程車", true);
      wire.message({ serverContent: { turnComplete: true } });
      interrupted.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      interrupted.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(interrupted.proposals()).toHaveLength(0);
      expect(interrupted.toolResponses(wire)).toHaveLength(3);
      for (const [idx, callId] of ["1:c1", "1:c2", "1:c3"].entries()) {
        expectClarificationPayload(
          interrupted.toolResponses(wire)[idx]!.response,
          callId,
        );
      }

      // Genuine new reply unlocks c4.
      interrupted.say(wire, "對", true);
      interrupted.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(interrupted.proposals()).toHaveLength(1);
      expect(interrupted.proposals()[0]!.callId).toBe("1:c4");
    } finally {
      interrupted.session.terminate();
    }

    // Reconnect before late tail arrives on new wire.
    const reconn = createGeminiRig();
    try {
      const wire1 = await reconn.connect("gem-rec-1");
      reconn.say(wire1, "我要預約明天早上六點半", false);
      reconn.callTool(wire1, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconn.proposals()).toHaveLength(0);
      expect(reconn.toolResponses(wire1)).toHaveLength(1);
      expectClarificationPayload(
        reconn.toolResponses(wire1)[0]!.response,
        "1:c1",
      );

      const wire2 = await reconn.reconnect("gem-rec-2");
      reconn.say(wire2, "的一般計程車", true);
      reconn.callTool(wire2, "c2", "prepare_booking", ON_DEMAND_ARGS);
      reconn.callTool(wire2, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconn.proposals()).toHaveLength(0);
      expect(reconn.toolResponses(wire2)).toHaveLength(2);
      expectClarificationPayload(
        reconn.toolResponses(wire2)[0]!.response,
        "2:c2",
      );
      expectClarificationPayload(
        reconn.toolResponses(wire2)[1]!.response,
        "2:c3",
      );

      reconn.say(wire2, "現在就要", true);
      reconn.callTool(wire2, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconn.proposals()).toHaveLength(1);
      expect(reconn.proposals()[0]!.callId).toBe("2:c4");
    } finally {
      reconn.session.terminate();
    }

    // After reconnect + late tail: "對" unlocks, reiterated reservation still blocks.
    const reconnBrief = createGeminiRig();
    try {
      const wire1 = await reconnBrief.connect("gem-rec-b1");
      reconnBrief.say(wire1, "我要預約明天早上六點半", false);
      reconnBrief.callTool(wire1, "c1", "prepare_booking", ON_DEMAND_ARGS);
      const wire2 = await reconnBrief.reconnect("gem-rec-b2");
      reconnBrief.say(wire2, "的一般計程車", true);
      reconnBrief.say(wire2, "對", true);
      reconnBrief.callTool(wire2, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconnBrief.proposals()).toHaveLength(1);
      expect(reconnBrief.proposals()[0]!.callId).toBe("2:c2");

      reconnBrief.say(wire2, "還是要預約明天早上七點", true);
      reconnBrief.callTool(wire2, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(reconnBrief.proposals()).toHaveLength(1);
      expectClarificationPayload(
        reconnBrief.toolResponses(wire2)[0]!.response,
        "2:c3",
      );
    } finally {
      reconnBrief.session.terminate();
    }
  });

  it("Finding 3 (41f424b717): blocks negated immediate, 預約司機, and relative day/鐘頭 phrases on Gemini while preserving counter-examples", async () => {
    // Two-turn negated immediate replies after full reservation.
    for (const reply of ["不是現在", "不要現在"]) {
      const rig = createGeminiRig();
      try {
        const wire = await rig.connect();
        rig.say(wire, "我要預約明天早上六點半的一般計程車");
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.say(wire, reply);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), reply).toHaveLength(0);
        expect(rig.toolResponses(wire), reply).toHaveLength(3);
        expectClarificationPayload(
          rig.toolResponses(wire)[0]!.response,
          "1:c1",
        );
        expectClarificationPayload(
          rig.toolResponses(wire)[1]!.response,
          "1:c2",
        );
        expectClarificationPayload(
          rig.toolResponses(wire)[2]!.response,
          "1:c3",
        );
        rig.callTool(wire, "c4", "prepare_booking", SCHEDULED_ARGS);
        expect(rig.proposals(), reply).toHaveLength(1);
        expect(rig.proposals()[0]!.callId).toBe("1:c4");
      } finally {
        rig.session.terminate();
      }
    }

    // Unlock counter-examples after clarification still work.
    for (const reply of ["現在就要", "不要預約，現在就要", "對"]) {
      const rig = createGeminiRig();
      try {
        const wire = await rig.connect();
        rig.say(wire, "我要預約明天早上六點半的一般計程車");
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.say(wire, reply);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), reply).toHaveLength(1);
        expect(rig.proposals()[0]!.callId).toBe("1:c2");
      } finally {
        rig.session.terminate();
      }
    }

    // Single-turn negated immediate + new reservation with 司機 + relative day/鐘頭.
    for (const phrase of [
      "我要預約明天早上六點半，不是要馬上出發",
      "明天早上六點半，不要現在馬上出發",
      "請問可以預約司機明天早上六點半來接我嗎",
      "請三天後來接我",
      "半個鐘頭後來接我",
    ]) {
      const rig = createGeminiRig();
      try {
        const wire = await rig.connect();
        rig.say(wire, phrase);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), phrase).toHaveLength(0);
        expect(rig.toolResponses(wire), phrase).toHaveLength(2);
        expectClarificationPayload(
          rig.toolResponses(wire)[0]!.response,
          "1:c1",
        );
        expectClarificationPayload(
          rig.toolResponses(wire)[1]!.response,
          "1:c2",
        );
      } finally {
        rig.session.terminate();
      }
    }

    // Existing-booking driver inquiries remain allowed.
    for (const inquiry of ["請問我預約的司機到了嗎", "請問我預約的司機在哪"]) {
      const rig = createGeminiRig();
      try {
        const wire = await rig.connect();
        rig.say(wire, inquiry);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), inquiry).toHaveLength(1);
      } finally {
        rig.session.terminate();
      }
    }
  });

  it("Finding 3 (88150c936a): treats 現在的位置 as neutral across single-turn and late pre-c1 u2 on Gemini", async () => {
    // Single-turn combined utterance.
    const single = createGeminiRig();
    try {
      const wire = await single.connect();
      single.say(wire, "我要預約明天早上六點半從我現在的位置上車");
      single.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      single.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      single.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(single.proposals()).toHaveLength(0);
      expect(single.toolResponses(wire)).toHaveLength(3);
    } finally {
      single.session.terminate();
    }

    // Two-turn: u1 and u2 audio finish BEFORE c1; u2 "從我現在的位置上車" transcript arrives after c1.
    const split = createGeminiRig();
    try {
      const wire = await split.connect();
      sendGeminiAudio(split.session, 400, true);
      sendGeminiAudio(split.session, 1040, false);
      split.say(wire, "我要預約明天早上六點半的一般計程車", true);
      sendGeminiAudio(split.session, 400, true);
      sendGeminiAudio(split.session, 1040, false);

      split.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      split.playModelAudio(wire);
      split.say(wire, "從我現在的位置上車", true);
      split.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      split.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(split.proposals()).toHaveLength(0);
      expect(split.toolResponses(wire)).toHaveLength(3);
    } finally {
      split.session.terminate();
    }

    // Control: explicit newer override "不要預約，現在就要" still unlocks.
    const override = createGeminiRig();
    try {
      const wire = await override.connect();
      override.say(wire, "我要預約明天早上六點半的一般計程車", true);
      override.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      override.say(wire, "不要預約，現在就要", true);
      override.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(override.proposals()).toHaveLength(1);
    } finally {
      override.session.terminate();
    }
  });

  it("Finding 4 (88150c936a): blocks negated-immediate, contrastive time, inquiry narrowing, and deferred departure on Gemini", async () => {
    const singleCases = [
      "我要預約明天早上六點半，不是要你馬上派車",
      "我要預約明天早上六點半，不是七點半",
      "不是預約明天是後天早上六點半",
      "幫我看看能不能預約明天早上六點半",
      "我想預約明天早上六點半的車請問在哪裡等",
      "再等十分鐘來接我",
      "晚點再來接我",
      "晚一點再來接我",
    ];
    for (const phrase of singleCases) {
      const rig = createGeminiRig();
      try {
        const wire = await rig.connect();
        rig.say(wire, phrase);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), phrase).toHaveLength(0);
        expect(rig.toolResponses(wire), phrase).toHaveLength(3);
      } finally {
        rig.session.terminate();
      }
    }

    for (const reply of ["我不要你現在派車", "現在不行"]) {
      const rig = createGeminiRig();
      try {
        const wire = await rig.connect();
        rig.say(wire, "我要預約明天早上六點半的一般計程車", true);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.playModelAudio(wire);
        rig.say(wire, reply, true);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), reply).toHaveLength(0);
        expect(rig.toolResponses(wire), reply).toHaveLength(3);
      } finally {
        rig.session.terminate();
      }
    }

    // Controls: existing-booking inquiry and "不要預約，現在就要" stay allowed.
    for (const allowed of [
      "幫我看一下剛才預約的時間",
      "請問我預約的司機在哪",
      "不要預約，現在就要",
    ]) {
      const rig = createGeminiRig();
      try {
        const wire = await rig.connect();
        rig.say(wire, allowed);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), allowed).toHaveLength(1);
      } finally {
        rig.session.terminate();
      }
    }
  });

  it("blocks late tails, empty finish, and exact replays; unlocks on prompt boundary + new ambiguous or immediate reply", async () => {
    const rig = createGeminiRig();
    try {
      const wire = await rig.connect();
      rig.say(wire, "我要預約明天早上六點半", false);
      rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);

      // Late tail of unfinished utterance + empty finish + exact replay all stay blocked.
      rig.say(wire, "的一般計程車", true);
      rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      rig.say(wire, "   ", true);
      rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      rig.say(wire, "我要預約明天早上六點半的一般計程車", true);
      rig.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      expect(rig.toolResponses(wire)).toHaveLength(4);

      // Model speaks clarification; caller replies with reiterated reservation -> still blocks on_demand, allows scheduled.
      rig.playModelAudio(wire);
      rig.say(wire, "還是要預約明天早上七點", true);
      rig.callTool(wire, "c5", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      rig.callTool(wire, "c6", "prepare_booking", SCHEDULED_ARGS);
      expect(rig.proposals()).toHaveLength(1);
      expect(rig.proposals()[0]!.callId).toBe("1:c6");

      // New reservation then brief ambiguous reply unlocks for readback + isExplicitConsent.
      rig.say(wire, "我要預約後天下午兩點", true);
      rig.callTool(wire, "c7", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(1);
      rig.say(wire, "對", true);
      rig.callTool(wire, "c8", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(2);
      expect(rig.proposals()[1]!.callId).toBe("1:c8");
    } finally {
      rig.session.terminate();
    }
  });

  it("allows immediate, negated reservation, POI names, existing-booking inquiry, change/cancel, and missing transcripts", async () => {
    const rig = createGeminiRig();
    try {
      const wire = await rig.connect();

      // Missing transcripts throughout start of call -> never blocks.
      rig.callTool(wire, "m1", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(1);

      for (const [idx, phrase] of [
        "我現在就要車",
        "不要預約，現在就要",
        "我在七點半便利商店要叫車",
        "我在三點水餐廳要叫車",
        "我想查我明天的預約單",
      ].entries()) {
        rig.say(wire, phrase);
        rig.callTool(wire, `ok_${idx}`, "prepare_booking", ON_DEMAND_ARGS);
      }
      expect(rig.proposals()).toHaveLength(6);

      // Unlisted store name clarifies at most once, then unlocks on caller reply.
      rig.say(wire, "我在七點半星光小築要叫車");
      rig.callTool(wire, "poi_1", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(6);
      rig.say(wire, "那是店名");
      rig.callTool(wire, "poi_2", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(7);

      // Change & cancel are never blocked even during an active reservation mismatch.
      rig.say(wire, "我要預約明天早上六點半的一般計程車");
      rig.callTool(
        wire,
        "chg_1",
        "prepare_booking_change",
        CHANGE_TO_ON_DEMAND_ARGS,
      );
      rig.callTool(wire, "can_1", "prepare_booking_cancellation", CANCEL_ARGS);
      expect(rig.proposals()).toHaveLength(9);
      expect(rig.toolResponses(wire)).toHaveLength(1);
    } finally {
      rig.session.terminate();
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

      // Verify zero transcript or phone leakage in sent toolResponse and emitted events.
      const serializedResp = JSON.stringify(rig1.toolResponses(wire1));
      const serializedEvents = JSON.stringify(rig1.events);
      expect(serializedResp).not.toContain(secretPhone);
      expect(serializedResp).not.toContain("明天早上六點半");
      expect(serializedEvents).not.toContain(secretPhone);
      expect(serializedEvents).not.toContain("明天早上六點半");

      // Separate call rig2 is unaffected.
      rig2.callTool(wire2, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig2.proposals()).toHaveLength(1);

      // Isolated confirmation child connection keeps exact confirmation behavior and setup.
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

describe("VOICE-RESERVATION-MODE-MISMATCH-20261229: OpenAiRealtimeDuplexSession event sequences", () => {
  it("preserves mismatch lock across reconnect and allows reused item_id on new socket", async () => {
    const rig = createOpenAiRig(true);
    try {
      const wire1 = await rig.connect("oai-1");
      rig.say(wire1, "item_1", "我要預約明天早上六點半的一般計程車");
      rig.callTool(wire1, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      expect(rig.functionOutputs(wire1)).toHaveLength(1);
      expectClarificationPayload(rig.functionOutputs(wire1)[0]!.response, "c1");
      expect(rig.responseCreates(wire1)).toHaveLength(1);

      // Reconnect preserves lock when model retries with no new caller speech.
      const wire2 = await rig.reconnect("oai-2");
      rig.callTool(wire2, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      expect(rig.functionOutputs(wire2)).toHaveLength(1);
      expectClarificationPayload(rig.functionOutputs(wire2)[0]!.response, "c2");

      // Reused item_id on new socket is treated as genuinely new caller speech.
      rig.say(wire2, "item_1", "現在就要");
      rig.callTool(wire2, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(1);
      expect(rig.proposals()[0]!.callId).toBe("c3");
    } finally {
      rig.session.terminate();
    }
  });

  it("blocks delayed earlier reservation when a newer neutral location arrives first (Finding 2)", async () => {
    const rig = createOpenAiRig(true);
    try {
      const wire = await rig.connect("oai-ooo-1");
      rig.speechStart(wire, "u1");
      rig.speechStop(wire, "u1");
      rig.say(wire, "u2", "從台北車站上車");
      rig.transcribe(wire, "u1", "我要預約明天早上六點半的一般計程車");
      rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      expect(rig.functionOutputs(wire)).toHaveLength(2);
      expectClarificationPayload(rig.functionOutputs(wire)[0]!.response, "c1");
      expectClarificationPayload(rig.functionOutputs(wire)[1]!.response, "c2");
    } finally {
      rig.session.terminate();
    }

    // Reverse: newer explicit immediate u2 wins over delayed u1 reservation transcript.
    const imm = createOpenAiRig(true);
    try {
      const wire = await imm.connect("oai-ooo-2");
      imm.speechStart(wire, "u1");
      imm.speechStop(wire, "u1");
      imm.say(wire, "u2", "不要預約，現在就要");
      imm.transcribe(wire, "u1", "我要預約明天早上六點半的一般計程車");
      imm.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(imm.proposals()).toHaveLength(1);
      expect(imm.proposals()[0]!.callId).toBe("c1");
    } finally {
      imm.session.terminate();
    }
  });

  it("blocks Finding 3 new reservation phrases and unlocks Finding 4 POI immediate replies on OpenAI", async () => {
    for (const phrase of [
      "請問可以幫我預約明天早上六點半的車嗎",
      "我要預約明天早上六點半，不要馬上出發",
      "不是明天是後天早上六點半",
      "請十分鐘後來接我",
    ]) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect();
        rig.say(wire, "u_f3", phrase);
        rig.callTool(wire, "f3_c1", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), phrase).toHaveLength(0);
        expectClarificationPayload(
          rig.functionOutputs(wire)[0]!.response,
          "f3_c1",
        );
      } finally {
        rig.session.terminate();
      }
    }

    const poi = createOpenAiRig(true);
    try {
      const wire = await poi.connect();
      poi.say(wire, "u_p1", "我在七點半星光小築要叫車");
      poi.callTool(wire, "p1", "prepare_booking", ON_DEMAND_ARGS);
      expect(poi.proposals()).toHaveLength(0);
      poi.say(wire, "u_p2", "現在就要，我在七點半星光小築");
      poi.callTool(wire, "p2", "prepare_booking", ON_DEMAND_ARGS);
      expect(poi.proposals()).toHaveLength(1);
      expect(poi.proposals()[0]!.callId).toBe("p2");
      poi.say(wire, "u_p3", "改預約明天早上七點半");
      poi.callTool(wire, "p3", "prepare_booking", ON_DEMAND_ARGS);
      expect(poi.proposals()).toHaveLength(1);
    } finally {
      poi.session.terminate();
    }
  });

  it("Finding 3 (41f424b717): blocks negated immediate, 預約司機, and relative day/鐘頭 phrases on OpenAI while preserving counter-examples", async () => {
    // Two-turn negated immediate replies after full reservation.
    for (const reply of ["不是現在", "不要現在"]) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect();
        rig.say(wire, "u1", "我要預約明天早上六點半的一般計程車");
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.say(wire, "u2", reply);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), reply).toHaveLength(0);
        expect(rig.functionOutputs(wire), reply).toHaveLength(3);
        expectClarificationPayload(
          rig.functionOutputs(wire)[0]!.response,
          "c1",
        );
        expectClarificationPayload(
          rig.functionOutputs(wire)[1]!.response,
          "c2",
        );
        expectClarificationPayload(
          rig.functionOutputs(wire)[2]!.response,
          "c3",
        );
        rig.callTool(wire, "c4", "prepare_booking", SCHEDULED_ARGS);
        expect(rig.proposals(), reply).toHaveLength(1);
        expect(rig.proposals()[0]!.callId).toBe("c4");
      } finally {
        rig.session.terminate();
      }
    }

    // Unlock counter-examples after clarification still work.
    for (const reply of ["現在就要", "不要預約，現在就要", "對"]) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect();
        rig.say(wire, "u1", "我要預約明天早上六點半的一般計程車");
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.say(wire, "u2", reply);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), reply).toHaveLength(1);
        expect(rig.proposals()[0]!.callId).toBe("c2");
      } finally {
        rig.session.terminate();
      }
    }

    // Single-turn negated immediate + new reservation with 司機 + relative day/鐘頭.
    for (const phrase of [
      "我要預約明天早上六點半，不是要馬上出發",
      "明天早上六點半，不要現在馬上出發",
      "請問可以預約司機明天早上六點半來接我嗎",
      "請三天後來接我",
      "半個鐘頭後來接我",
    ]) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect();
        rig.say(wire, "u1", phrase);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), phrase).toHaveLength(0);
        expect(rig.functionOutputs(wire), phrase).toHaveLength(2);
        expectClarificationPayload(
          rig.functionOutputs(wire)[0]!.response,
          "c1",
        );
        expectClarificationPayload(
          rig.functionOutputs(wire)[1]!.response,
          "c2",
        );
      } finally {
        rig.session.terminate();
      }
    }

    // Existing-booking driver inquiries remain allowed.
    for (const inquiry of ["請問我預約的司機到了嗎", "請問我預約的司機在哪"]) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect();
        rig.say(wire, "u1", inquiry);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), inquiry).toHaveLength(1);
      } finally {
        rig.session.terminate();
      }
    }
  });

  it("Finding 3 (88150c936a): treats 現在的位置 as neutral across single-turn, late pre-c1 u2, and out-of-order on OpenAI", async () => {
    // Single-turn combined utterance.
    const single = createOpenAiRig(true);
    try {
      const wire = await single.connect();
      single.say(wire, "u1", "我要預約明天早上六點半從我現在的位置上車");
      single.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      single.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      single.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(single.proposals()).toHaveLength(0);
      expect(single.functionOutputs(wire)).toHaveLength(3);
    } finally {
      single.session.terminate();
    }

    // Two-turn: u1 and u2 speechStart/Stop before c1; u2 transcript arrives after c1.
    const split = createOpenAiRig(true);
    try {
      const wire = await split.connect();
      split.speechStart(wire, "u1");
      split.speechStop(wire, "u1");
      split.transcribe(wire, "u1", "我要預約明天早上六點半的一般計程車");
      split.speechStart(wire, "u2");
      split.speechStop(wire, "u2");
      split.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      split.transcribe(wire, "u2", "從我現在的位置上車");
      split.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      split.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(split.proposals()).toHaveLength(0);
      expect(split.functionOutputs(wire)).toHaveLength(3);
    } finally {
      split.session.terminate();
    }

    // Out-of-order: u1 speechStart/Stop -> u2 say -> u1 transcribe.
    const ooo = createOpenAiRig(true);
    try {
      const wire = await ooo.connect();
      ooo.speechStart(wire, "u1");
      ooo.speechStop(wire, "u1");
      ooo.say(wire, "u2", "從我現在的位置上車");
      ooo.transcribe(wire, "u1", "我要預約明天早上六點半的一般計程車");
      ooo.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      ooo.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      ooo.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(ooo.proposals()).toHaveLength(0);
      expect(ooo.functionOutputs(wire)).toHaveLength(3);
    } finally {
      ooo.session.terminate();
    }

    // Control: explicit newer override "不要預約，現在就要" still unlocks.
    const override = createOpenAiRig(true);
    try {
      const wire = await override.connect();
      override.say(wire, "u1", "我要預約明天早上六點半的一般計程車");
      override.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      override.say(wire, "u2", "不要預約，現在就要");
      override.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(override.proposals()).toHaveLength(1);
    } finally {
      override.session.terminate();
    }
  });

  it("Finding 4 (88150c936a): blocks negated-immediate, contrastive time, inquiry narrowing, and deferred departure on OpenAI", async () => {
    const singleCases = [
      "我要預約明天早上六點半，不是要你馬上派車",
      "我要預約明天早上六點半，不是七點半",
      "不是預約明天是後天早上六點半",
      "幫我看看能不能預約明天早上六點半",
      "我想預約明天早上六點半的車請問在哪裡等",
      "再等十分鐘來接我",
      "晚點再來接我",
      "晚一點再來接我",
    ];
    for (const phrase of singleCases) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect();
        rig.say(wire, "u1", phrase);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), phrase).toHaveLength(0);
        expect(rig.functionOutputs(wire), phrase).toHaveLength(3);
      } finally {
        rig.session.terminate();
      }
    }

    for (const reply of ["我不要你現在派車", "現在不行"]) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect();
        rig.say(wire, "u1", "我要預約明天早上六點半的一般計程車");
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        rig.say(wire, "u2", reply);
        rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
        rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), reply).toHaveLength(0);
        expect(rig.functionOutputs(wire), reply).toHaveLength(3);
      } finally {
        rig.session.terminate();
      }
    }

    // Controls: existing-booking inquiry and "不要預約，現在就要" stay allowed.
    for (const allowed of [
      "幫我看一下剛才預約的時間",
      "請問我預約的司機在哪",
      "不要預約，現在就要",
    ]) {
      const rig = createOpenAiRig(true);
      try {
        const wire = await rig.connect();
        rig.say(wire, "u1", allowed);
        rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
        expect(rig.proposals(), allowed).toHaveLength(1);
      } finally {
        rig.session.terminate();
      }
    }
  });

  it("handles out-of-order late transcripts, replays, late scheduled transcript, and failed post-clarification ASR", async () => {
    const rig = createOpenAiRig(true);
    try {
      const wire = await rig.connect();
      rig.speechStart(wire, "item_0");
      rig.speechStop(wire, "item_0");

      rig.say(wire, "item_1", "我要預約明天早上六點半的一般計程車");
      rig.callTool(wire, "c1", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);

      // Late neutral transcript from older item_0 must NOT unlock.
      rig.transcribe(wire, "item_0", "你好");
      rig.callTool(wire, "c2", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);

      // Replayed item_1 transcript must NOT unlock.
      rig.transcribe(wire, "item_1", "我要預約明天早上六點半的一般計程車");
      rig.callTool(wire, "c3", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);

      // Only one recovery response.create was emitted across all three retries.
      expect(rig.responseCreates(wire)).toHaveLength(1);

      // Caller reiterates reservation -> still blocks on_demand, allows scheduled.
      rig.say(wire, "item_2", "明天早上七點預約");
      rig.callTool(wire, "c4", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(0);
      rig.callTool(wire, "c5", "prepare_booking", SCHEDULED_ARGS);
      expect(rig.proposals()).toHaveLength(1);
      expect(rig.proposals()[0]!.callId).toBe("c5");

      // Failed transcription on a genuine post-clarification caller turn does not stall.
      rig.say(wire, "item_3", "預約後天下午三點");
      rig.callTool(wire, "c6", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(1);
      rig.speechStart(wire, "item_4");
      rig.speechStop(wire, "item_4");
      rig.sendServer(wire, {
        type: "conversation.item.input_audio_transcription.failed",
        item_id: "item_4",
        content_index: 0,
        error: { type: "server_error", message: "asr failed" },
      });
      rig.callTool(wire, "c7", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(2);
      expect(rig.proposals()[1]!.callId).toBe("c7");
    } finally {
      rig.session.terminate();
    }
  });

  it("allows immediate, negated reservation, POI names, existing-booking inquiry, change/cancel, and missing transcription config", async () => {
    // Missing transcription config -> never blocks and never assumes consent.
    const noAsr = createOpenAiRig(false);
    try {
      const wire = await noAsr.connect();
      noAsr.callTool(wire, "n1", "prepare_booking", ON_DEMAND_ARGS);
      expect(noAsr.proposals()).toHaveLength(1);
      expect(noAsr.session.supportsInputTranscript).toBe(false);
    } finally {
      noAsr.session.terminate();
    }

    const rig = createOpenAiRig(true);
    try {
      const wire = await rig.connect();
      for (const [idx, phrase] of [
        "我現在就要車",
        "不要預約，現在就要",
        "我在七點半便利商店要叫車",
        "我在三點水餐廳要叫車",
        "我想查我明天的預約單",
      ].entries()) {
        rig.say(wire, `item_ok_${idx}`, phrase);
        rig.callTool(wire, `ok_${idx}`, "prepare_booking", ON_DEMAND_ARGS);
      }
      expect(rig.proposals()).toHaveLength(5);

      // Unlisted store name clarifies at most once.
      rig.say(wire, "item_poi_1", "我在七點半星光小築要叫車");
      rig.callTool(wire, "poi_1", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(5);
      rig.say(wire, "item_poi_2", "對");
      rig.callTool(wire, "poi_2", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig.proposals()).toHaveLength(6);

      // Change & cancel are never blocked.
      rig.say(wire, "item_res_1", "我要預約明天早上六點半的一般計程車");
      rig.callTool(
        wire,
        "chg_1",
        "prepare_booking_change",
        CHANGE_TO_ON_DEMAND_ARGS,
      );
      rig.callTool(wire, "can_1", "prepare_booking_cancellation", CANCEL_ARGS);
      expect(rig.proposals()).toHaveLength(8);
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
      // Interrupted response must not emit proposal, output, or mutate tracker.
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

      // Next active response IS blocked and leaks zero PII in function_call_output.
      rig1.callTool(wire1, "c_active", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig1.proposals()).toHaveLength(0);
      const outputs = rig1.functionOutputs(wire1);
      expect(outputs).toHaveLength(1);
      const serialized = JSON.stringify(outputs);
      expect(serialized).not.toContain(secretPhone);
      expect(serialized).not.toContain("明天早上六點半");

      // Separate call rig2 is unaffected.
      rig2.callTool(wire2, "c_other", "prepare_booking", ON_DEMAND_ARGS);
      expect(rig2.proposals()).toHaveLength(1);

      // Isolated confirmation path remains untouched.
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
});
