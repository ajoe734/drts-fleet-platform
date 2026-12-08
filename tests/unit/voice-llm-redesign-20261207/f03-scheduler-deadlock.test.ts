import { describe, expect, it, vi } from "vitest";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import {
  NativeVoiceCallRoute,
  type NativePbxAudioPort,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";

function getActiveToolExecutionsCount(route: NativeVoiceCallRoute): number {
  return (route as unknown as { activeToolExecutions: number })
    .activeToolExecutions;
}

function createTestRoute(
  executeImpl: (
    proposalName: string,
    callId: string,
    signal: AbortSignal,
  ) => Promise<VoiceToolExecutionResult>,
) {
  let eventListener: ((event: NativeVoiceDuplexEvent) => void) | undefined;
  const submitted: Array<{ callId: string; result: VoiceToolExecutionResult }> =
    [];
  const requestResponse = vi.fn();

  const duplex: NativeAudioDuplexSession = {
    candidateId: "openai_realtime",
    supportsInputTranscript: true,
    isConnected: () => true,
    isTerminated: () => false,
    onEvent(listener) {
      eventListener = listener;
      return () => undefined;
    },
    async connect() {},
    async reconnect() {},
    sendAudioFrame() {},
    commitInput() {},
    clearInput() {},
    cancelResponse() {},
    async truncate(itemId, audioEndMs) {
      return {
        itemId,
        audioEndMs,
        truncated: true,
        truncatedAt: new Date().toISOString(),
        reason: "caller_barge_in",
        mode: "provider_truncate",
      };
    },
    terminate() {},
    submitToolResult(callId, result) {
      submitted.push({ callId, result });
    },
    requestResponse,
  };

  const pbx: NativePbxAudioPort = {
    sendAudio: vi.fn(),
    flush: vi.fn(),
  };

  const route = new NativeVoiceCallRoute({
    sessionId: "11111111-1111-4111-8111-111111111111",
    scopeId: "22222222-2222-4222-8222-222222222222",
    principalId: "ai-principal-test",
    pbx,
    outputSampleRateHz: 8000,
    createDuplexSession: () => duplex,
    executeToolCall: async (proposal, callId, signal) =>
      executeImpl(proposal.name, callId, signal),
  });

  const emitTool = (kind: "R" | "M", callId: string) => {
    eventListener?.({
      kind: "tool_proposal",
      responseId: "resp-1",
      itemId: `item-${callId}`,
      callId,
      proposal:
        kind === "R"
          ? { name: "list_bookings", args: {} }
          : {
              name: "prepare_callback",
              args: {
                contact_ref: "contact_1",
                callback_window: "tomorrow",
                pending_goal: "callback",
              },
            },
    });
  };

  const waitConnected = () =>
    new Promise<void>((resolve) => setImmediate(resolve));

  const settleTicks = async (ticks = 25) => {
    for (let i = 0; i < ticks; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };

  return { route, emitTool, waitConnected, settleTicks, submitted, requestResponse };
}

describe("F03 NativeVoiceCallRoute tool scheduler regressions", () => {
  it("runs RRM with concurrent reads before serialized mutation", async () => {
    const events: string[] = [];
    const { route, emitTool, waitConnected, settleTicks, submitted, requestResponse } =
      createTestRoute(async (name, callId) => {
        events.push(`start:${callId}`);
        await Promise.resolve();
        events.push(`end:${callId}`);
        return { tool: name as "list_bookings", outcome: "ok", data: {}, correlation_ref: callId };
      });
    await waitConnected();

    emitTool("R", "R0");
    emitTool("R", "R1");
    emitTool("M", "M2");
    await settleTicks();

    expect(submitted.map((s) => s.callId)).toEqual(["R0", "R1", "M2"]);
    expect(events.indexOf("start:M2")).toBeGreaterThan(events.indexOf("end:R0"));
    expect(events.indexOf("start:M2")).toBeGreaterThan(events.indexOf("end:R1"));
    expect(requestResponse).toHaveBeenCalledTimes(1);
    expect(getActiveToolExecutionsCount(route)).toBe(0);
    route.close();
  });

  it("unblocks MR sequence (mutation followed by read in same batch)", async () => {
    const events: string[] = [];
    const { route, emitTool, waitConnected, settleTicks, submitted, requestResponse } =
      createTestRoute(async (name, callId) => {
        events.push(`start:${callId}`);
        await Promise.resolve();
        events.push(`end:${callId}`);
        return { tool: name as "list_bookings", outcome: "ok", data: {}, correlation_ref: callId };
      });
    await waitConnected();

    emitTool("M", "M0");
    emitTool("R", "R1");
    await settleTicks();

    expect(submitted.map((s) => s.callId)).toEqual(["M0", "R1"]);
    expect(events).toEqual(["start:M0", "end:M0", "start:R1", "end:R1"]);
    expect(requestResponse).toHaveBeenCalledTimes(1);
    expect(getActiveToolExecutionsCount(route)).toBe(0);
    route.close();
  });

  it("unblocks RMR sequence and enforces R0 -> M1 -> R2 ordering", async () => {
    const events: string[] = [];
    const { route, emitTool, waitConnected, settleTicks, submitted, requestResponse } =
      createTestRoute(async (name, callId) => {
        events.push(`start:${callId}`);
        await Promise.resolve();
        events.push(`end:${callId}`);
        return { tool: name as "list_bookings", outcome: "ok", data: {}, correlation_ref: callId };
      });
    await waitConnected();

    emitTool("R", "R0");
    emitTool("M", "M1");
    emitTool("R", "R2");
    await settleTicks();

    expect(submitted.map((s) => s.callId)).toEqual(["R0", "M1", "R2"]);
    expect(events).toEqual([
      "start:R0",
      "end:R0",
      "start:M1",
      "end:M1",
      "start:R2",
      "end:R2",
    ]);
    expect(requestResponse).toHaveBeenCalledTimes(1);
    expect(getActiveToolExecutionsCount(route)).toBe(0);
    route.close();
  });

  it("enforces barrier across RMRM sequence without starvation", async () => {
    const events: string[] = [];
    const { route, emitTool, waitConnected, settleTicks, submitted, requestResponse } =
      createTestRoute(async (name, callId) => {
        events.push(`start:${callId}`);
        await Promise.resolve();
        events.push(`end:${callId}`);
        return { tool: name as "list_bookings", outcome: "ok", data: {}, correlation_ref: callId };
      });
    await waitConnected();

    emitTool("R", "R0");
    emitTool("M", "M1");
    emitTool("R", "R2");
    emitTool("M", "M3");
    await settleTicks();

    expect(submitted.map((s) => s.callId)).toEqual(["R0", "M1", "R2", "M3"]);
    expect(events.indexOf("start:M1")).toBeGreaterThan(events.indexOf("end:R0"));
    expect(events.indexOf("start:R2")).toBeGreaterThan(events.indexOf("end:M1"));
    expect(events.indexOf("start:M3")).toBeGreaterThan(events.indexOf("end:R2"));
    expect(requestResponse).toHaveBeenCalledTimes(1);
    expect(getActiveToolExecutionsCount(route)).toBe(0);
    route.close();
  });

  it("deduplicates repeated callId across reads and mutations", async () => {
    const executed: string[] = [];
    const { route, emitTool, waitConnected, settleTicks, submitted } =
      createTestRoute(async (name, callId) => {
        executed.push(callId);
        return { tool: name as "list_bookings", outcome: "ok", data: {}, correlation_ref: callId };
      });
    await waitConnected();

    emitTool("M", "dup-m");
    emitTool("M", "dup-m");
    emitTool("R", "dup-r");
    emitTool("R", "dup-r");
    await settleTicks();

    expect(executed).toEqual(["dup-m", "dup-r"]);
    expect(submitted.map((s) => s.callId)).toEqual(["dup-m", "dup-r"]);
    expect(getActiveToolExecutionsCount(route)).toBe(0);
    route.close();
  });

  it("recovers cleanly when an in-flight mutation throws before a queued read", async () => {
    const { route, emitTool, waitConnected, settleTicks, submitted, requestResponse } =
      createTestRoute(async (name, callId) => {
        if (callId === "M0") {
          throw new Error("boom");
        }
        return { tool: name as "list_bookings", outcome: "ok", data: {}, correlation_ref: callId };
      });
    await waitConnected();

    emitTool("M", "M0");
    emitTool("R", "R1");
    await settleTicks();

    expect(submitted).toHaveLength(2);
    const [firstSubmitted, secondSubmitted] = submitted;
    expect(firstSubmitted?.callId).toBe("M0");
    expect(firstSubmitted?.result.outcome).toBe("unavailable");
    expect(secondSubmitted?.callId).toBe("R1");
    expect(secondSubmitted?.result.outcome).toBe("ok");
    expect(requestResponse).toHaveBeenCalledTimes(1);
    expect(getActiveToolExecutionsCount(route)).toBe(0);
    route.close();
  });

  it("suppresses tool submission and requestResponse if closed while tool is in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { route, emitTool, waitConnected, settleTicks, submitted, requestResponse } =
      createTestRoute(async (name, callId) => {
        await gate;
        return { tool: name as "list_bookings", outcome: "ok", data: {}, correlation_ref: callId };
      });
    await waitConnected();

    emitTool("M", "M0");
    emitTool("R", "R1");
    await settleTicks(5);
    route.close();
    release();
    await settleTicks();

    expect(submitted).toHaveLength(0);
    expect(requestResponse).not.toHaveBeenCalled();
    expect(getActiveToolExecutionsCount(route)).toBe(0);
  });
});
