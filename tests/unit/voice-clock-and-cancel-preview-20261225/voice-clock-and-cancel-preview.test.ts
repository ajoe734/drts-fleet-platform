import { describe, expect, it, vi } from "vitest";
import {
  VOICE_BASELINE_SYSTEM_INSTRUCTIONS,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import {
  VOICE_TIME_ZONE,
  buildMainDialogueSystemInstructions,
  formatTaipeiCurrentTimeContext,
  getTaipeiTimeSnapshot,
} from "../../../apps/voice-media-worker/src/providers/native-voice/current-time-context";
import type {
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { OpenAiRealtimeFixtureAdapter } from "../../../apps/voice-media-worker/src/providers/native-voice/native-voice-adapter";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import { pcm16ToMuLaw } from "../../../apps/voice-media-worker/src/media/audio-codec";
import { NativeVoiceCallRoute } from "../../../apps/voice-media-worker/src/server/native-voice-route";

interface MockSocket {
  transport: NativeVoiceTransportLike;
  sent: Array<Record<string, unknown>>;
  open: () => void;
  close: () => void;
  message: (payload: Record<string, unknown>) => void;
}

function createMockSocket(): MockSocket {
  const listeners = new Map<
    string,
    Array<(event: NativeVoiceTransportEvent) => void>
  >();
  const sent: Array<Record<string, unknown>> = [];
  const emit = (type: string, event: NativeVoiceTransportEvent = {}) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };
  const transport: NativeVoiceTransportLike = {
    send(data) {
      if (typeof data === "string") {
        sent.push(JSON.parse(data) as Record<string, unknown>);
      }
    },
    close() {
      emit("close");
    },
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
  };
  return {
    transport,
    sent,
    open: () => emit("open"),
    close: () => emit("close"),
    message: (payload) => emit("message", { data: JSON.stringify(payload) }),
  };
}

const tick = (ms = 20) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function makeSpeechMuLawFrame(): Uint8Array {
  const frame = new Uint8Array(160);
  for (let i = 0; i < frame.length; i += 1) {
    frame[i] = i % 34 < 17 ? 0x1e : 0x9e;
  }
  return frame;
}

function makeSilenceMuLawFrame(): Uint8Array {
  return new Uint8Array(160).fill(0xff);
}

function makeReadbackToneFrame(sampleOffset: number): Uint8Array {
  const pcm = Int16Array.from({ length: 160 }, (_, i) => {
    const n = sampleOffset + i;
    return Math.round(6_000 * Math.sin((2 * Math.PI * n) / 20));
  });
  return pcm16ToMuLaw(pcm);
}

function findGeminiSetupInstructions(socket: MockSocket): string {
  const frame = socket.sent.find((m) => "setup" in m) as
    | { setup?: { systemInstruction?: { parts?: Array<{ text?: string }> } } }
    | undefined;
  return frame?.setup?.systemInstruction?.parts?.[0]?.text ?? "";
}

function findGeminiToolResponses(
  socket: MockSocket,
): Array<{ id: string; name: string; response: VoiceToolExecutionResult }> {
  return socket.sent.flatMap(
    (frame) =>
      (
        frame.toolResponse as
          | {
              functionResponses?: Array<{
                id: string;
                name: string;
                response: VoiceToolExecutionResult;
              }>;
            }
          | undefined
      )?.functionResponses ?? [],
  );
}

function findLastOpenAiSessionUpdateInstructions(socket: MockSocket): string {
  const updates = socket.sent.filter(
    (m) => m.type === "session.update",
  ) as Array<{
    session?: { instructions?: string };
  }>;
  return updates.at(-1)?.session?.instructions ?? "";
}

function findOpenAiToolResponse(
  socket: MockSocket,
  callId: string,
): VoiceToolExecutionResult | undefined {
  const frame = socket.sent.find(
    (m) =>
      m.type === "conversation.item.create" &&
      (m.item as { call_id?: string } | undefined)?.call_id === callId,
  );
  if (!frame) return undefined;
  return JSON.parse(
    (frame.item as { output: string }).output,
  ) as VoiceToolExecutionResult;
}

function findLastOpenAiConfirmationMetadata(
  socket: MockSocket,
): Record<string, string> {
  const sent = [...socket.sent]
    .reverse()
    .find(
      (event) =>
        event.type === "response.create" &&
        (event.response as { input?: unknown[] } | undefined)?.input?.length ===
          1,
    );
  const response = sent?.response as
    | { metadata?: Record<string, string> }
    | undefined;
  if (!response?.metadata?.confirmation_request_id) {
    throw new Error("Missing OpenAI confirmation request metadata");
  }
  return response.metadata;
}

const IMMEDIATE_PRESENT_INSTRUCTION =
  "確認摘要由系統播放。請立即呼叫 present_confirmation，不要自行朗讀摘要。";
const WAIT_AFTER_PRESENT_INSTRUCTION =
  "確認摘要由系統播放。請靜待來電者回答，不要重述摘要，也不要再呼叫 present_confirmation。";

describe("VOICE-CLOCK-AND-CANCEL-PREVIEW-20261225: Taipei time context", () => {
  const baselineSnapshot = [...VOICE_BASELINE_SYSTEM_INSTRUCTIONS];

  it("formats New Year's Eve, month-end (incl. leap & non-leap Feb), weekend, and before/after midnight accurately in Asia/Taipei", () => {
    const cases = [
      {
        label: "New Year's Eve (cross-year)",
        utc: "2026-12-31T15:45:00Z", // 2026-12-31 23:45 +08:00 (Thu)
        date: "2026-12-31",
        weekday: "星期四",
        time: "23:45",
        isoDateTime: "2026-12-31T23:45:00+08:00",
        tomorrow: { date: "2027-01-01", weekday: "星期五" },
        dayAfterTomorrow: { date: "2027-01-02", weekday: "星期六" },
      },
      {
        label: "Month-end (Jan 31 -> Feb 1)",
        utc: "2026-01-31T06:20:00Z", // 2026-01-31 14:20 +08:00 (Sat)
        date: "2026-01-31",
        weekday: "星期六",
        time: "14:20",
        isoDateTime: "2026-01-31T14:20:00+08:00",
        tomorrow: { date: "2026-02-01", weekday: "星期日" },
        dayAfterTomorrow: { date: "2026-02-02", weekday: "星期一" },
      },
      {
        label: "Leap-year Feb 28",
        utc: "2024-02-28T02:00:00Z", // 2024-02-28 10:00 +08:00 (Wed)
        date: "2024-02-28",
        weekday: "星期三",
        time: "10:00",
        isoDateTime: "2024-02-28T10:00:00+08:00",
        tomorrow: { date: "2024-02-29", weekday: "星期四" },
        dayAfterTomorrow: { date: "2024-03-01", weekday: "星期五" },
      },
      {
        label: "Non-leap Feb 28",
        utc: "2026-02-28T02:00:00Z", // 2026-02-28 10:00 +08:00 (Sat)
        date: "2026-02-28",
        weekday: "星期六",
        time: "10:00",
        isoDateTime: "2026-02-28T10:00:00+08:00",
        tomorrow: { date: "2026-03-01", weekday: "星期日" },
        dayAfterTomorrow: { date: "2026-03-02", weekday: "星期一" },
      },
      {
        label: "Weekend (Saturday morning)",
        utc: "2026-12-26T01:15:00Z", // 2026-12-26 09:15 +08:00 (Sat)
        date: "2026-12-26",
        weekday: "星期六",
        time: "09:15",
        isoDateTime: "2026-12-26T09:15:00+08:00",
        tomorrow: { date: "2026-12-27", weekday: "星期日" },
        dayAfterTomorrow: { date: "2026-12-28", weekday: "星期一" },
      },
      {
        label: "Before midnight (23:55 Taipei)",
        utc: "2026-12-25T15:55:00Z", // 2026-12-25 23:55 +08:00 (Fri)
        date: "2026-12-25",
        weekday: "星期五",
        time: "23:55",
        isoDateTime: "2026-12-25T23:55:00+08:00",
        tomorrow: { date: "2026-12-26", weekday: "星期六" },
        dayAfterTomorrow: { date: "2026-12-27", weekday: "星期日" },
      },
      {
        label: "After midnight (00:05 Taipei)",
        utc: "2026-12-25T16:05:00Z", // 2026-12-26 00:05 +08:00 (Sat)
        date: "2026-12-26",
        weekday: "星期六",
        time: "00:05",
        isoDateTime: "2026-12-26T00:05:00+08:00",
        tomorrow: { date: "2026-12-27", weekday: "星期日" },
        dayAfterTomorrow: { date: "2026-12-28", weekday: "星期一" },
      },
    ];

    for (const c of cases) {
      const now = new Date(c.utc);
      const snap = getTaipeiTimeSnapshot(now);
      expect(snap, c.label).toEqual({
        timeZone: VOICE_TIME_ZONE,
        utcOffset: "+08:00",
        date: c.date,
        weekday: c.weekday,
        time: c.time,
        isoDateTime: c.isoDateTime,
        today: { date: c.date, weekday: c.weekday },
        tomorrow: c.tomorrow,
        dayAfterTomorrow: c.dayAfterTomorrow,
      });

      const context = formatTaipeiCurrentTimeContext(now);
      expect(context, c.label).toContain("Asia/Taipei");
      expect(context, c.label).toContain(`${c.date}（${c.weekday}）${c.time}`);
      expect(context, c.label).toContain(`今天是 ${c.date}（${c.weekday}）`);
      expect(context, c.label).toContain(
        `明天是 ${c.tomorrow.date}（${c.tomorrow.weekday}）`,
      );
      expect(context, c.label).toContain(
        `後天是 ${c.dayAfterTomorrow.date}（${c.dayAfterTomorrow.weekday}）`,
      );
      expect(context, c.label).toContain("凌晨");
      expect(context, c.label).not.toContain("24:");

      const full = buildMainDialogueSystemInstructions(() => now);
      expect(full, c.label).toBe(
        [...VOICE_BASELINE_SYSTEM_INSTRUCTIONS, context].join("\n"),
      );
    }

    // Shared baseline array in @drts/contracts must remain unmodified.
    expect([...VOICE_BASELINE_SYSTEM_INSTRUCTIONS]).toEqual(baselineSnapshot);
  });

  it("throws RangeError for an invalid Date", () => {
    expect(() => getTaipeiTimeSnapshot(new Date(Number.NaN))).toThrow(
      RangeError,
    );
  });

  it("produces byte-for-byte identical instructions across Gemini Live, OpenAI Realtime, and OpenAI Fixture Adapter", async () => {
    const fixedNow = new Date("2026-12-31T15:45:00Z"); // 2026-12-31 23:45 +08:00
    const clock = () => fixedNow;
    const expected = buildMainDialogueSystemInstructions(clock);

    // Gemini Live
    const gSockets: MockSocket[] = [];
    const gemini = new GeminiLiveDuplexSession(
      () => {
        const s = createMockSocket();
        gSockets.push(s);
        return s.transport;
      },
      {
        url: "wss://example.invalid/gemini",
        headers: {},
        model: "gemini-live-2.5-flash-native-audio",
        voice: "Aoede",
        now: clock,
      },
    );
    const gReady = gemini.connect();
    gSockets[0]!.open();
    gSockets[0]!.message({ setupComplete: { sessionId: "parity-g" } });
    await gReady;
    expect(findGeminiSetupInstructions(gSockets[0]!)).toBe(expected);
    gemini.terminate();

    // OpenAI Realtime GA duplex session
    const oSockets: MockSocket[] = [];
    const openai = new OpenAiRealtimeDuplexSession(
      () => {
        const s = createMockSocket();
        oSockets.push(s);
        return s.transport;
      },
      "wss://example.invalid/openai",
      "test-token",
      undefined,
      { now: clock },
    );
    const oReady = openai.connect();
    oSockets[0]!.open();
    oSockets[0]!.message({
      event_id: "evt_1",
      type: "session.created",
      session: { id: "parity-o" },
    });
    await oReady;
    expect(findLastOpenAiSessionUpdateInstructions(oSockets[0]!)).toBe(
      expected,
    );
    openai.requestResponse();
    const respCreate = oSockets[0]!.sent.find(
      (m) => m.type === "response.create",
    ) as { response?: { instructions?: string } } | undefined;
    expect(respCreate?.response?.instructions).toBe(expected);
    openai.terminate();

    // OpenAI Fixture adapter
    const adapter = new OpenAiRealtimeFixtureAdapter(undefined, { now: clock });
    const created = adapter.connect("fixture-token");
    expect(created.session.instructions).toBe(expected);
  });

  it("refreshes Taipei time on Gemini reconnect/new connect and keeps isolated confirmation setup untouched", async () => {
    const t1 = new Date("2026-12-25T15:58:00Z"); // 2026-12-25 23:58 +08:00
    const t2 = new Date("2026-12-25T16:03:00Z"); // 2026-12-26 00:03 +08:00
    const t3 = new Date("2026-12-25T22:30:00Z"); // 2026-12-26 06:30 +08:00
    let currentTime = t1;
    const clock = vi.fn(() => currentTime);

    const sockets: MockSocket[] = [];
    const session = new GeminiLiveDuplexSession(
      () => {
        const s = createMockSocket();
        sockets.push(s);
        return s.transport;
      },
      {
        url: "wss://example.invalid/gemini",
        headers: {},
        model: "gemini-live-2.5-flash-native-audio",
        voice: "Aoede",
        now: clock,
      },
    );

    // 1. Initial connect at T1
    const c1 = session.connect();
    sockets[0]!.open();
    sockets[0]!.message({ setupComplete: { sessionId: "g-1" } });
    await c1;
    expect(findGeminiSetupInstructions(sockets[0]!)).toBe(
      buildMainDialogueSystemInstructions(() => t1),
    );
    expect(clock).toHaveBeenCalledTimes(1);

    // 2. Reconnect at T2
    currentTime = t2;
    const r2 = session.reconnect();
    sockets[1]!.open();
    sockets[1]!.message({ setupComplete: { sessionId: "g-2" } });
    await r2;
    const instr2 = findGeminiSetupInstructions(sockets[1]!);
    expect(instr2).toBe(buildMainDialogueSystemInstructions(() => t2));
    expect(instr2).not.toContain("23:58");
    expect(clock).toHaveBeenCalledTimes(2);

    // 3. Disconnect and new connect() at T3
    sockets[1]!.close();
    currentTime = t3;
    const c3 = session.connect();
    sockets[2]!.open();
    sockets[2]!.message({ setupComplete: { sessionId: "g-3" } });
    await c3;
    const instr3 = findGeminiSetupInstructions(sockets[2]!);
    expect(instr3).toBe(buildMainDialogueSystemInstructions(() => t3));
    expect(instr3).not.toContain("00:03");
    expect(clock).toHaveBeenCalledTimes(3);

    // 4. Isolated confirmation child keeps its own instructions and does not call clock
    const controller = new AbortController();
    session.requestConfirmationDecision(
      {
        requestId: "req-iso-1",
        audio: makeSpeechMuLawFrame(),
        instructions: "ISOLATED_CONFIRM_ONLY",
      },
      controller.signal,
    );
    sockets[3]!.open();
    sockets[3]!.message({ setupComplete: { sessionId: "g-iso" } });
    await tick();
    const isoInstructions = findGeminiSetupInstructions(sockets[3]!);
    expect(isoInstructions).toBe("ISOLATED_CONFIRM_ONLY");
    expect(isoInstructions).not.toContain("Asia/Taipei");
    expect(clock).toHaveBeenCalledTimes(3);

    controller.abort();
    session.terminate();
  });

  it("refreshes Taipei time on OpenAI reconnect/new connect/requestResponse even after session.updated echoes stale instructions, and keeps isolated confirmation untouched", async () => {
    const t1 = new Date("2026-12-25T15:58:00Z"); // 2026-12-25 23:58 +08:00
    const t2 = new Date("2026-12-25T16:03:00Z"); // 2026-12-26 00:03 +08:00
    const t3 = new Date("2026-12-25T22:30:00Z"); // 2026-12-26 06:30 +08:00
    const t4 = new Date("2026-12-26T01:00:00Z"); // 2026-12-26 09:00 +08:00
    let currentTime = t1;
    const clock = vi.fn(() => currentTime);

    const sockets: MockSocket[] = [];
    const session = new OpenAiRealtimeDuplexSession(
      () => {
        const s = createMockSocket();
        sockets.push(s);
        return s.transport;
      },
      "wss://example.invalid/openai",
      "test-token",
      undefined,
      { now: clock },
    );

    // 1. Initial connect at T1 + server echoes T1 instructions
    const c1 = session.connect();
    sockets[0]!.open();
    const instr1 = findLastOpenAiSessionUpdateInstructions(sockets[0]!);
    expect(instr1).toBe(buildMainDialogueSystemInstructions(() => t1));
    sockets[0]!.message({
      event_id: "evt_1",
      type: "session.created",
      session: { id: "o-1" },
    });
    sockets[0]!.message({
      event_id: "evt_2",
      type: "session.updated",
      session: { type: "realtime", instructions: instr1 },
    });
    await c1;
    expect(clock).toHaveBeenCalledTimes(1);

    // 2. Reconnect at T2 (must overwrite echoed T1 instructions)
    currentTime = t2;
    const r2 = session.reconnect();
    sockets[1]!.open();
    const instr2 = findLastOpenAiSessionUpdateInstructions(sockets[1]!);
    expect(instr2).toBe(buildMainDialogueSystemInstructions(() => t2));
    expect(instr2).not.toContain("23:58");
    sockets[1]!.message({
      event_id: "evt_3",
      type: "session.created",
      session: { id: "o-2" },
    });
    await r2;
    expect(clock).toHaveBeenCalledTimes(2);

    // 3. Close and new connect() at T3
    sockets[1]!.close();
    currentTime = t3;
    const c3 = session.connect();
    sockets[2]!.open();
    const instr3 = findLastOpenAiSessionUpdateInstructions(sockets[2]!);
    expect(instr3).toBe(buildMainDialogueSystemInstructions(() => t3));
    expect(instr3).not.toContain("00:03");
    sockets[2]!.message({
      event_id: "evt_4",
      type: "session.created",
      session: { id: "o-3" },
    });
    await c3;
    expect(clock).toHaveBeenCalledTimes(3);

    // 4. requestResponse() at T4 uses T4
    currentTime = t4;
    session.requestResponse();
    const respCreate = sockets[2]!.sent.find(
      (m) => m.type === "response.create",
    ) as { response?: { instructions?: string } } | undefined;
    expect(respCreate?.response?.instructions).toBe(
      buildMainDialogueSystemInstructions(() => t4),
    );
    expect(clock).toHaveBeenCalledTimes(4);

    // 5. Isolated confirmation decision keeps its own instructions verbatim
    const controller = new AbortController();
    session.requestConfirmationDecision(
      {
        requestId: "req-o-iso-1",
        audio: makeSpeechMuLawFrame(),
        instructions: "ISOLATED_OPENAI_CONFIRM",
      },
      controller.signal,
    );
    const isoEvent = [...sockets[2]!.sent]
      .reverse()
      .find(
        (m) =>
          m.type === "response.create" &&
          (m.response as { metadata?: { confirmation_request_id?: string } })
            ?.metadata?.confirmation_request_id === "req-o-iso-1",
      ) as { response?: { instructions?: string } } | undefined;
    expect(isoEvent?.response?.instructions).toBe("ISOLATED_OPENAI_CONFIRM");
    expect(isoEvent?.response?.instructions).not.toContain("Asia/Taipei");
    expect(clock).toHaveBeenCalledTimes(4);

    controller.abort();
    session.terminate();
  });

  it("refreshes Taipei time on each OpenAiRealtimeFixtureAdapter connect()", () => {
    const t1 = new Date("2026-12-25T15:58:00Z");
    const t2 = new Date("2026-12-25T16:03:00Z");
    let currentTime = t1;
    const adapter = new OpenAiRealtimeFixtureAdapter(undefined, {
      now: () => currentTime,
    });

    const first = adapter.connect("fixture-token-1");
    expect(first.session.instructions).toBe(
      buildMainDialogueSystemInstructions(() => t1),
    );

    currentTime = t2;
    const second = adapter.connect("fixture-token-2");
    expect(second.session.instructions).toBe(
      buildMainDialogueSystemInstructions(() => t2),
    );
    expect(second.session.instructions).not.toContain("23:58");
  });
});

describe("VOICE-CLOCK-AND-CANCEL-PREVIEW-20261225: cancel preview vs booking/change", () => {
  const POLICY_NOTE = "距離用車尚有 24 小時，取消手續費為新台幣 50 元。";
  const AUTHORITATIVE_READBACK = `請確認是否取消訂單 ord_1：${POLICY_NOTE}`;
  const READBACK_SUMMARY = "備援摘要：取消 ord_1";

  it("keeps prepare_booking and prepare_booking_change readback_instruction verbatim while omitting instruction on rejected cancellation", async () => {
    const sockets: MockSocket[] = [];
    const expiresAt = new Date(Date.now() + 180_000).toISOString();
    let prepareBookingCalls = 0;
    const onDemandArgs = {
      pickup_location_ref: "loc_1",
      dropoff_location_ref: "loc_2",
      timing: { mode: "on_demand" },
      passenger_count: 1,
    };
    const nonEmptyModelPcm = Buffer.from(
      Int16Array.from([4_000, -4_000, 4_000, -4_000, 4_000, -4_000]).buffer,
    ).toString("base64");
    const route = new NativeVoiceCallRoute({
      sessionId: "sess-preserve-1",
      scopeId: "scope-1",
      principalId: "native_voice_provider",
      pbx: {
        sendAudio: (_sessionId, _chunk, onTransmitted) => {
          onTransmitted?.();
        },
        flush: () => undefined,
      },
      outputSampleRateHz: 8_000,
      createDuplexSession: () =>
        new GeminiLiveDuplexSession(
          () => {
            const s = createMockSocket();
            sockets.push(s);
            return s.transport;
          },
          {
            url: "wss://example.invalid/gemini",
            headers: {},
            model: "gemini-live-2.5-flash-native-audio",
            voice: "Aoede",
          },
        ),
      executeToolCall: async (proposal, callId) => {
        if (proposal.name === "prepare_booking") {
          prepareBookingCalls += 1;
          return {
            tool: "prepare_booking",
            outcome: "ok",
            data: {
              proposal_ref: "prop_book_1",
              authoritative_readback: "確認建立叫車訂單？",
              readback_summary: "建立訂單摘要",
              expires_at: expiresAt,
            },
            suggested_next_actions: ["present_confirmation"],
            correlation_ref: callId,
          };
        }
        if (proposal.name === "prepare_booking_change") {
          return {
            tool: "prepare_booking_change",
            outcome: "ok",
            data: {
              proposal_ref: "prop_change_1",
              authoritative_readback: "確認修改訂單時間？",
              readback_summary: "修改訂單摘要",
              expires_at: expiresAt,
            },
            suggested_next_actions: ["present_confirmation"],
            correlation_ref: callId,
          };
        }
        if (proposal.name === "prepare_booking_cancellation") {
          return {
            tool: "prepare_booking_cancellation",
            outcome: "rejected",
            error_code: "ORDER_VERSION_CHANGED",
            error_message: "此訂單目前不可取消。",
            data: {
              authoritative_readback: "不應露出",
              readback_summary: "不應露出",
              booking_ref: "ord_1",
            },
            correlation_ref: callId,
          };
        }
        throw new Error(`Unexpected tool ${proposal.name}`);
      },
      playConfirmationReadback: async () => true,
    });

    try {
      await tick();
      const socket = sockets[0]!;
      socket.open();
      socket.message({ setupComplete: { sessionId: "g-preserve" } });
      await tick();

      const emitModelAudio = () =>
        socket.message({
          serverContent: {
            modelTurn: {
              parts: [
                {
                  inlineData: {
                    mimeType: "audio/pcm;rate=24000",
                    data: nonEmptyModelPcm,
                  },
                },
              ],
            },
            turnComplete: true,
          },
        });

      socket.message({
        toolCall: {
          functionCalls: [
            { id: "fc-book-ask", name: "prepare_booking", args: onDemandArgs },
          ],
        },
      });
      await tick(40);
      expect(prepareBookingCalls).toBe(0);
      expect(
        findGeminiToolResponses(socket).find((r) => r.id === "fc-book-ask")
          ?.response,
      ).toMatchObject({
        tool: "prepare_booking",
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });

      emitModelAudio();
      socket.message({
        toolCall: {
          functionCalls: [
            {
              id: "fc-book-no-caller",
              name: "prepare_booking",
              args: onDemandArgs,
            },
          ],
        },
      });
      await tick(40);
      expect(prepareBookingCalls).toBe(0);
      expect(
        findGeminiToolResponses(socket).find(
          (r) => r.id === "fc-book-no-caller",
        )?.response,
      ).toMatchObject({
        outcome: "needs_input",
        data: { reason: "timing_mode_mismatch" },
      });

      emitModelAudio();
      route.handleInboundAudio(makeSpeechMuLawFrame());
      for (let i = 0; i < 4; i += 1) {
        route.handleInboundAudio(makeSilenceMuLawFrame());
      }

      socket.message({
        toolCall: {
          functionCalls: [
            {
              id: "fc-book",
              name: "prepare_booking",
              args: onDemandArgs,
            },
            {
              id: "fc-change",
              name: "prepare_booking_change",
              args: {
                booking_ref: "ord_1",
                changes: { passenger_count: 2 },
              },
            },
            {
              id: "fc-cancel-rej",
              name: "prepare_booking_cancellation",
              args: { booking_ref: "ord_1" },
            },
          ],
        },
      });
      await tick(60);

      expect(prepareBookingCalls).toBe(1);
      const responses = findGeminiToolResponses(socket);
      const bookResp = responses.find((r) => r.id === "fc-book")!.response;
      const changeResp = responses.find(
        (r) => r.name === "prepare_booking_change",
      )!.response;
      const cancelRejResp = responses.find(
        (r) => r.name === "prepare_booking_cancellation",
      )!.response;

      for (const [label, resp] of [
        ["prepare_booking", bookResp],
        ["prepare_booking_change", changeResp],
      ] as const) {
        expect(resp.data, label).not.toHaveProperty("authoritative_readback");
        expect(resp.data, label).not.toHaveProperty("readback_summary");
        expect(resp.data.readback_instruction, label).toBe(
          IMMEDIATE_PRESENT_INSTRUCTION,
        );
      }

      expect(cancelRejResp.data).not.toHaveProperty("authoritative_readback");
      expect(cancelRejResp.data).not.toHaveProperty("readback_summary");
      expect(cancelRejResp.data).not.toHaveProperty("readback_instruction");
    } finally {
      route.close();
    }
  });

  it("supports two-stage cancellation flow on Gemini Live: fee preview without present_confirmation, then explicit cancel confirmation", async () => {
    const sockets: MockSocket[] = [];
    const executedTools: Array<{ name: string; args: unknown }> = [];
    const playedReadbacks: VoiceToolExecutionResult[] = [];
    const expiresAt = new Date(Date.now() + 180_000).toISOString();

    const route = new NativeVoiceCallRoute({
      sessionId: "sess-cancel-2stage-g",
      scopeId: "scope-1",
      principalId: "native_voice_provider",
      pbx: { sendAudio: () => undefined, flush: () => undefined },
      outputSampleRateHz: 8_000,
      createDuplexSession: () =>
        new GeminiLiveDuplexSession(
          () => {
            const s = createMockSocket();
            sockets.push(s);
            return s.transport;
          },
          {
            url: "wss://example.invalid/gemini",
            headers: {},
            model: "gemini-live-2.5-flash-native-audio",
            voice: "Aoede",
          },
        ),
      executeToolCall: async (proposal, callId) => {
        executedTools.push({ name: proposal.name, args: proposal.args });
        if (proposal.name === "prepare_booking_cancellation") {
          return {
            tool: "prepare_booking_cancellation",
            outcome: "ok",
            data: {
              task_ref: "task_cancel_1",
              operation_ref: "op_cancel_1",
              proposal_ref: "prop_cancel_1",
              effect: "cancel_booking",
              booking_ref: "ord_1",
              fee_minor: 50,
              fee_known: true,
              currency: "TWD",
              policy_note: POLICY_NOTE,
              authoritative_readback: AUTHORITATIVE_READBACK,
              readback_summary: READBACK_SUMMARY,
              expires_at: expiresAt,
            },
            suggested_next_actions: ["present_confirmation"],
            correlation_ref: callId,
          };
        }
        if (proposal.name === "present_confirmation") {
          return {
            tool: "present_confirmation",
            outcome: "ok",
            data: {
              proposal_ref: "prop_cancel_1",
              confirmation_id: "conf_cancel_1",
              authoritative_readback: AUTHORITATIVE_READBACK,
              readback_summary: READBACK_SUMMARY,
              expires_at: expiresAt,
            },
            suggested_next_actions: ["respond_to_confirmation"],
            correlation_ref: callId,
          };
        }
        if (proposal.name === "respond_to_confirmation") {
          return {
            tool: "respond_to_confirmation",
            outcome: "ok",
            data: {
              proposal_ref: "prop_cancel_1",
              status: "cancelled",
              effect: "cancel_booking",
            },
            correlation_ref: callId,
          };
        }
        throw new Error(`Unexpected tool ${proposal.name}`);
      },
      playConfirmationReadback: async (result, _signal, meta) => {
        playedReadbacks.push(result);
        meta?.onReadbackFrameTransmitted?.(makeReadbackToneFrame(0));
        meta?.onReadbackFrameTransmitted?.(makeReadbackToneFrame(160));
        meta?.onArmed?.(1);
        return true;
      },
    });

    try {
      await tick();
      const primary = sockets[0]!;
      primary.open();
      primary.message({ setupComplete: { sessionId: "g-2stage" } });
      await tick();

      // Stage 1: caller asks fee/conditions only
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "fc-preview",
              name: "prepare_booking_cancellation",
              args: { booking_ref: "ord_1" },
            },
          ],
        },
      });
      await tick(40);
      primary.message({ serverContent: { turnComplete: true } });

      const previewResp = findGeminiToolResponses(primary).find(
        (r) => r.id === "fc-preview",
      )!.response;
      expect(previewResp.data).not.toHaveProperty("authoritative_readback");
      expect(previewResp.data).not.toHaveProperty("readback_summary");
      expect(previewResp.data.policy_note).toBe(POLICY_NOTE);
      expect(previewResp.data.fee_minor).toBe(50);
      expect(previewResp.data.fee_known).toBe(true);
      expect(previewResp.data.currency).toBe("TWD");
      expect(String(previewResp.data.readback_instruction)).not.toContain(
        "請立即呼叫 present_confirmation",
      );
      expect(String(previewResp.data.readback_instruction)).toContain(
        "不要自行朗讀摘要",
      );
      expect(String(previewResp.data.readback_instruction)).toContain(
        "policy_note",
      );
      expect(String(previewResp.data.readback_instruction)).toContain(
        "明確表示要取消",
      );
      expect(playedReadbacks).toHaveLength(0);
      expect(executedTools.map((t) => t.name)).toEqual([
        "prepare_booking_cancellation",
      ]);

      // Stage 2: caller explicitly wants to cancel -> present_confirmation -> confirm
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "fc-present",
              name: "present_confirmation",
              args: { proposal_ref: "prop_cancel_1" },
            },
          ],
        },
      });
      await tick(40);
      primary.message({ serverContent: { turnComplete: true } });

      expect(playedReadbacks).toHaveLength(1);
      expect(playedReadbacks[0]!.data.authoritative_readback).toBe(
        AUTHORITATIVE_READBACK,
      );
      const presentResp = findGeminiToolResponses(primary).find(
        (r) => r.id === "fc-present",
      )!.response;
      expect(presentResp.data).not.toHaveProperty("authoritative_readback");
      expect(presentResp.data).not.toHaveProperty("readback_summary");
      expect(presentResp.data.readback_instruction).toBe(
        WAIT_AFTER_PRESENT_INSTRUCTION,
      );

      // Caller speaks confirmation audio -> isolated Gemini child decides confirm
      route.handleInboundAudio(makeSpeechMuLawFrame());
      for (let i = 0; i < 16; i += 1) {
        route.handleInboundAudio(makeSilenceMuLawFrame());
      }
      await tick(40);

      const child = sockets[1]!;
      expect(child).toBeDefined();
      child.open();
      child.message({ setupComplete: { sessionId: "g-2stage-iso" } });
      await tick(20);
      child.message({
        serverContent: {
          inputTranscription: { text: "確定取消", finished: true },
        },
      });
      child.message({
        toolCall: {
          functionCalls: [
            {
              id: "fc-iso-confirm",
              name: "respond_to_confirmation",
              args: {
                proposal_ref: "prop_cancel_1",
                decision: "confirm",
              },
            },
          ],
        },
      });
      await tick(280);

      expect(executedTools.map((t) => t.name)).toEqual([
        "prepare_booking_cancellation",
        "present_confirmation",
        "respond_to_confirmation",
      ]);
      expect(executedTools[2]!.args).toEqual({
        proposal_ref: "prop_cancel_1",
        decision: "confirm",
      });
    } finally {
      route.close();
    }
  });

  it("supports two-stage cancellation flow on OpenAI Realtime: fee preview without present_confirmation, then explicit cancel confirmation", async () => {
    const sockets: MockSocket[] = [];
    const executedTools: Array<{ name: string; args: unknown }> = [];
    const playedReadbacks: VoiceToolExecutionResult[] = [];
    const expiresAt = new Date(Date.now() + 180_000).toISOString();

    const route = new NativeVoiceCallRoute({
      sessionId: "sess-cancel-2stage-o",
      scopeId: "scope-1",
      principalId: "native_voice_provider",
      pbx: { sendAudio: () => undefined, flush: () => undefined },
      outputSampleRateHz: 8_000,
      createDuplexSession: () =>
        new OpenAiRealtimeDuplexSession(
          () => {
            const s = createMockSocket();
            sockets.push(s);
            return s.transport;
          },
          "wss://example.invalid/openai",
          "test-token",
        ),
      executeToolCall: async (proposal, callId) => {
        executedTools.push({ name: proposal.name, args: proposal.args });
        if (proposal.name === "prepare_booking_cancellation") {
          return {
            tool: "prepare_booking_cancellation",
            outcome: "ok",
            data: {
              task_ref: "task_cancel_o1",
              operation_ref: "op_cancel_o1",
              proposal_ref: "prop_cancel_o1",
              effect: "cancel_booking",
              booking_ref: "ord_1",
              fee_minor: 50,
              fee_known: true,
              currency: "TWD",
              policy_note: POLICY_NOTE,
              authoritative_readback: AUTHORITATIVE_READBACK,
              readback_summary: READBACK_SUMMARY,
              expires_at: expiresAt,
            },
            suggested_next_actions: ["present_confirmation"],
            correlation_ref: callId,
          };
        }
        if (proposal.name === "present_confirmation") {
          return {
            tool: "present_confirmation",
            outcome: "ok",
            data: {
              proposal_ref: "prop_cancel_o1",
              confirmation_id: "conf_cancel_o1",
              authoritative_readback: AUTHORITATIVE_READBACK,
              readback_summary: READBACK_SUMMARY,
              expires_at: expiresAt,
            },
            suggested_next_actions: ["respond_to_confirmation"],
            correlation_ref: callId,
          };
        }
        if (proposal.name === "respond_to_confirmation") {
          return {
            tool: "respond_to_confirmation",
            outcome: "ok",
            data: {
              proposal_ref: "prop_cancel_o1",
              status: "cancelled",
              effect: "cancel_booking",
            },
            correlation_ref: callId,
          };
        }
        throw new Error(`Unexpected tool ${proposal.name}`);
      },
      playConfirmationReadback: async (result, _signal, meta) => {
        playedReadbacks.push(result);
        meta?.onReadbackFrameTransmitted?.(makeReadbackToneFrame(0));
        meta?.onReadbackFrameTransmitted?.(makeReadbackToneFrame(160));
        meta?.onArmed?.(1);
        return true;
      },
    });

    try {
      await tick();
      const primary = sockets[0]!;
      primary.open();
      primary.message({
        event_id: "evt_s1",
        type: "session.created",
        session: { id: "o-2stage" },
      });
      await tick();

      // Stage 1: fee preview only
      primary.message({
        event_id: "evt_r1",
        type: "response.created",
        response: { id: "resp_1", status: "in_progress" },
      });
      primary.message({
        event_id: "evt_fc1",
        type: "response.function_call_arguments.done",
        response_id: "resp_1",
        item_id: "item_1",
        call_id: "call_preview",
        name: "prepare_booking_cancellation",
        arguments: JSON.stringify({ booking_ref: "ord_1" }),
      });
      primary.message({
        event_id: "evt_d1",
        type: "response.done",
        response: { id: "resp_1", status: "completed" },
      });
      await tick(40);

      const previewResp = findOpenAiToolResponse(primary, "call_preview")!;
      expect(previewResp.data).not.toHaveProperty("authoritative_readback");
      expect(previewResp.data).not.toHaveProperty("readback_summary");
      expect(previewResp.data.policy_note).toBe(POLICY_NOTE);
      expect(previewResp.data.fee_minor).toBe(50);
      expect(previewResp.data.fee_known).toBe(true);
      expect(previewResp.data.currency).toBe("TWD");
      expect(String(previewResp.data.readback_instruction)).not.toContain(
        "請立即呼叫 present_confirmation",
      );
      expect(playedReadbacks).toHaveLength(0);
      expect(executedTools.map((t) => t.name)).toEqual([
        "prepare_booking_cancellation",
      ]);

      // Stage 2: caller explicitly wants to cancel -> present_confirmation
      primary.message({
        event_id: "evt_r2",
        type: "response.created",
        response: { id: "resp_2", status: "in_progress" },
      });
      primary.message({
        event_id: "evt_fc2",
        type: "response.function_call_arguments.done",
        response_id: "resp_2",
        item_id: "item_2",
        call_id: "call_present",
        name: "present_confirmation",
        arguments: JSON.stringify({ proposal_ref: "prop_cancel_o1" }),
      });
      primary.message({
        event_id: "evt_d2",
        type: "response.done",
        response: { id: "resp_2", status: "completed" },
      });
      await tick(40);

      expect(playedReadbacks).toHaveLength(1);
      expect(playedReadbacks[0]!.data.authoritative_readback).toBe(
        AUTHORITATIVE_READBACK,
      );
      const presentResp = findOpenAiToolResponse(primary, "call_present")!;
      expect(presentResp.data).not.toHaveProperty("authoritative_readback");
      expect(presentResp.data).not.toHaveProperty("readback_summary");
      expect(presentResp.data.readback_instruction).toBe(
        WAIT_AFTER_PRESENT_INSTRUCTION,
      );

      // Caller speaks confirmation audio -> transcription socket + isolated confirm
      route.handleInboundAudio(makeSpeechMuLawFrame());
      for (let i = 0; i < 16; i += 1) {
        route.handleInboundAudio(makeSilenceMuLawFrame());
      }
      await tick(40);

      const transcriptSocket = sockets[1]!;
      expect(transcriptSocket).toBeDefined();
      transcriptSocket.open();
      transcriptSocket.message({
        event_id: "evt_ts1",
        type: "session.created",
        session: { id: "o-trans" },
      });
      transcriptSocket.message({
        event_id: "evt_tc1",
        type: "input_audio_buffer.committed",
        item_id: "item_heard_1",
      });
      transcriptSocket.message({
        event_id: "evt_tt1",
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_heard_1",
        content_index: 0,
        transcript: "確定取消",
      });

      const metadata = findLastOpenAiConfirmationMetadata(primary);
      const argsJson = JSON.stringify({
        proposal_ref: "prop_cancel_o1",
        decision: "confirm",
      });
      primary.message({
        event_id: "evt_r3",
        type: "response.created",
        response: { id: "resp_3", status: "in_progress", metadata },
      });
      primary.message({
        event_id: "evt_fc3",
        type: "response.function_call_arguments.done",
        response_id: "resp_3",
        item_id: "item_3",
        call_id: "call_confirm",
        name: "respond_to_confirmation",
        arguments: argsJson,
      });
      primary.message({
        event_id: "evt_d3",
        type: "response.done",
        response: {
          id: "resp_3",
          status: "completed",
          metadata,
          output: [
            {
              type: "function_call",
              id: "item_3",
              call_id: "call_confirm",
              name: "respond_to_confirmation",
              arguments: argsJson,
            },
          ],
        },
      });
      await tick(80);

      expect(executedTools.map((t) => t.name)).toEqual([
        "prepare_booking_cancellation",
        "present_confirmation",
        "respond_to_confirmation",
      ]);
      expect(executedTools[2]!.args).toEqual({
        proposal_ref: "prop_cancel_o1",
        decision: "confirm",
      });
    } finally {
      route.close();
    }
  });
});
