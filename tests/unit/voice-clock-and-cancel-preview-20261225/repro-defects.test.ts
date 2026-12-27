import { describe, expect, it } from "vitest";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import type {
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { OpenAiRealtimeFixtureAdapter } from "../../../apps/voice-media-worker/src/providers/native-voice/native-voice-adapter";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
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

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

function assertMainDialogueHasClockContext(instructions: string, label: string) {
  expect(instructions, `${label} must state Asia/Taipei`).toContain(
    "Asia/Taipei",
  );
  expect(instructions, `${label} must contain YYYY-MM-DD date`).toMatch(
    /\d{4}-\d{2}-\d{2}/,
  );
  expect(instructions, `${label} must contain weekday`).toMatch(
    /星期[日一二三四五六]/,
  );
  expect(instructions, `${label} must contain HH:mm time`).toMatch(
    /\b([01]\d|2[0-3]):[0-5]\d\b/,
  );
  for (const term of ["今天", "明天", "後天", "凌晨"]) {
    expect(instructions, `${label} must contain conversion term ${term}`).toContain(
      term,
    );
  }
}

const POLICY_NOTE =
  "尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。";
const AUTHORITATIVE_READBACK = `請確認是否取消訂單 ord_v_repro_1：${POLICY_NOTE}`;
const READBACK_SUMMARY = "摘要備援文字：取消訂單 ord_v_repro_1。";

function makeCancelPreviewResult(callId: string): VoiceToolExecutionResult {
  return {
    tool: "prepare_booking_cancellation",
    outcome: "ok",
    data: {
      task_ref: "task_cancel_repro_1",
      operation_ref: "op_cancel_repro_1",
      proposal_ref: "prop_vac01_repro_1",
      effect: "cancel_booking",
      booking_ref: "ord_v_repro_1",
      fee_minor: null,
      fee_known: false,
      currency: "TWD",
      policy_note: POLICY_NOTE,
      authoritative_readback: AUTHORITATIVE_READBACK,
      readback_summary: READBACK_SUMMARY,
      expires_at: new Date(Date.now() + 180_000).toISOString(),
    },
    suggested_next_actions: ["present_confirmation"],
    correlation_ref: callId,
  };
}

function assertCancelPreviewInstruction(
  delivered: VoiceToolExecutionResult,
  label: string,
) {
  expect(delivered.data, `${label} strips authoritative_readback`).not.toHaveProperty(
    "authoritative_readback",
  );
  expect(delivered.data, `${label} strips readback_summary`).not.toHaveProperty(
    "readback_summary",
  );
  expect(delivered.data.policy_note, `${label} keeps policy_note`).toBe(
    POLICY_NOTE,
  );
  expect(delivered.data.fee_minor, `${label} keeps fee_minor`).toBeNull();
  expect(delivered.data.fee_known, `${label} keeps fee_known`).toBe(false);
  expect(delivered.data.currency, `${label} keeps currency`).toBe("TWD");

  const instruction = String(delivered.data.readback_instruction ?? "");
  expect(
    instruction,
    `${label} must NOT command immediate present_confirmation`,
  ).not.toContain("請立即呼叫 present_confirmation");
  expect(instruction, `${label} must forbid self-reading summary`).toContain(
    "不要自行朗讀摘要",
  );
  expect(instruction, `${label} must reference policy_note`).toContain(
    "policy_note",
  );
  expect(instruction, `${label} must mention fee/conditions wait`).toContain(
    "等待",
  );
  expect(instruction, `${label} must require explicit cancel intent`).toContain(
    "明確",
  );
  expect(instruction, `${label} must still mention present_confirmation`).toContain(
    "present_confirmation",
  );
}

describe("VOICE-CLOCK-AND-CANCEL-PREVIEW-20261225 defect reproduction", () => {
  it("Defect 1: main dialogue setup includes Asia/Taipei date, weekday, time, and conversion rules across Gemini and OpenAI paths", async () => {
    // Gemini Live
    const geminiSockets: MockSocket[] = [];
    const gemini = new GeminiLiveDuplexSession(
      () => {
        const s = createMockSocket();
        geminiSockets.push(s);
        return s.transport;
      },
      {
        url: "wss://example.invalid/gemini",
        headers: {},
        model: "gemini-live-2.5-flash-native-audio",
        voice: "Aoede",
      },
    );
    const geminiConnect = gemini.connect();
    geminiSockets[0]!.open();
    geminiSockets[0]!.message({ setupComplete: { sessionId: "repro-g-1" } });
    await geminiConnect;
    const geminiSetup = geminiSockets[0]!.sent.find((m) => "setup" in m) as
      | { setup?: { systemInstruction?: { parts?: Array<{ text?: string }> } } }
      | undefined;
    const geminiInstructions =
      geminiSetup?.setup?.systemInstruction?.parts?.[0]?.text ?? "";
    gemini.terminate();

    // OpenAI Realtime GA duplex session
    const openaiSockets: MockSocket[] = [];
    const openai = new OpenAiRealtimeDuplexSession(
      () => {
        const s = createMockSocket();
        openaiSockets.push(s);
        return s.transport;
      },
      "wss://example.invalid/openai",
      "test-token",
    );
    const openaiConnect = openai.connect();
    openaiSockets[0]!.open();
    openaiSockets[0]!.message({
      event_id: "evt_1",
      type: "session.created",
      session: { id: "sess_repro_1" },
    });
    await openaiConnect;
    const openaiUpdate = openaiSockets[0]!.sent.find(
      (m) => m.type === "session.update",
    ) as { session?: { instructions?: string } } | undefined;
    const openaiInstructions = openaiUpdate?.session?.instructions ?? "";
    openai.terminate();

    // OpenAI Fixture adapter
    const adapter = new OpenAiRealtimeFixtureAdapter();
    const created = adapter.connect("fixture-token");
    const adapterInstructions = created.session.instructions ?? "";

    assertMainDialogueHasClockContext(geminiInstructions, "GeminiLiveDuplexSession");
    assertMainDialogueHasClockContext(
      openaiInstructions,
      "OpenAiRealtimeDuplexSession",
    );
    assertMainDialogueHasClockContext(
      adapterInstructions,
      "OpenAiRealtimeFixtureAdapter",
    );
  });

  it("Defect 2: prepare_booking_cancellation preview does not command immediate present_confirmation on Gemini or OpenAI routes", async () => {
    // Gemini route
    const geminiSockets: MockSocket[] = [];
    const geminiRoute = new NativeVoiceCallRoute({
      sessionId: "repro-vac01-gemini",
      scopeId: "repro-scope",
      principalId: "native_voice_provider",
      pbx: { sendAudio: () => undefined, flush: () => undefined },
      outputSampleRateHz: 8_000,
      createDuplexSession: () =>
        new GeminiLiveDuplexSession(
          () => {
            const s = createMockSocket();
            geminiSockets.push(s);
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
        if (proposal.name === "prepare_booking_cancellation") {
          return makeCancelPreviewResult(callId);
        }
        throw new Error(`Unexpected tool ${proposal.name}`);
      },
      playConfirmationReadback: async () => true,
    });
    try {
      await tick();
      const socket = geminiSockets[0]!;
      socket.open();
      socket.message({ setupComplete: { sessionId: "repro-vac01-g" } });
      await tick();
      socket.message({
        toolCall: {
          functionCalls: [
            {
              id: "fc-cancel-1",
              name: "prepare_booking_cancellation",
              args: { booking_ref: "ord_v_repro_1" },
            },
          ],
        },
      });
      await tick();
      await tick();
      const geminiResp = socket.sent
        .flatMap(
          (frame) =>
            (
              frame.toolResponse as
                | {
                    functionResponses?: Array<{
                      name: string;
                      response: VoiceToolExecutionResult;
                    }>;
                  }
                | undefined
            )?.functionResponses ?? [],
        )
        .find((r) => r.name === "prepare_booking_cancellation")?.response;
      expect(geminiResp).toBeDefined();
      assertCancelPreviewInstruction(geminiResp!, "Gemini route");
    } finally {
      geminiRoute.close();
    }

    // OpenAI route
    const openaiSockets: MockSocket[] = [];
    const openaiRoute = new NativeVoiceCallRoute({
      sessionId: "repro-vac01-openai",
      scopeId: "repro-scope",
      principalId: "native_voice_provider",
      pbx: { sendAudio: () => undefined, flush: () => undefined },
      outputSampleRateHz: 8_000,
      createDuplexSession: () =>
        new OpenAiRealtimeDuplexSession(
          () => {
            const s = createMockSocket();
            openaiSockets.push(s);
            return s.transport;
          },
          "wss://example.invalid/openai",
          "test-token",
        ),
      executeToolCall: async (proposal, callId) => {
        if (proposal.name === "prepare_booking_cancellation") {
          return makeCancelPreviewResult(callId);
        }
        throw new Error(`Unexpected tool ${proposal.name}`);
      },
      playConfirmationReadback: async () => true,
    });
    try {
      await tick();
      const socket = openaiSockets[0]!;
      socket.open();
      socket.message({
        event_id: "evt_s1",
        type: "session.created",
        session: { id: "sess_vac01_o" },
      });
      await tick();
      socket.message({
        event_id: "evt_r1",
        type: "response.created",
        response: { id: "resp_1", status: "in_progress" },
      });
      socket.message({
        event_id: "evt_fc1",
        type: "response.function_call_arguments.done",
        response_id: "resp_1",
        item_id: "item_1",
        call_id: "call_cancel_1",
        name: "prepare_booking_cancellation",
        arguments: JSON.stringify({ booking_ref: "ord_v_repro_1" }),
      });
      socket.message({
        event_id: "evt_d1",
        type: "response.done",
        response: { id: "resp_1", status: "completed" },
      });
      await tick();
      await tick();
      const itemEvent = socket.sent.find(
        (frame) =>
          frame.type === "conversation.item.create" &&
          (frame.item as { call_id?: string } | undefined)?.call_id ===
            "call_cancel_1",
      );
      expect(itemEvent).toBeDefined();
      const openaiResp = JSON.parse(
        (itemEvent!.item as { output: string }).output,
      ) as VoiceToolExecutionResult;
      assertCancelPreviewInstruction(openaiResp, "OpenAI route");
    } finally {
      openaiRoute.close();
    }
  });
});
