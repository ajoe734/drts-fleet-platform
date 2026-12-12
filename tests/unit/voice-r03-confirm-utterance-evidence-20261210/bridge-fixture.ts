import { EventEmitter } from "node:events";
import type {
  VoiceAgentToolCall,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import {
  attachNativeVoiceCallBridge,
  type NativeVoiceCallBridgeSource,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import {
  createNativeConfirmationReadbackPlayer,
  createNativeToolCallExecutor,
  type NativeConfirmationReadbackAudioPlayer,
} from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

/** Only external PBX, duplex provider and HTTP transport are replaced. */
export function createR03Bridge(
  sessionId: string,
  api: Pick<
    VoiceApiClient,
    | "getSession"
    | "issueCapability"
    | "executeToolCall"
    | "markConfirmationReadbackCompleted"
  >,
  playAudio: NativeConfirmationReadbackAudioPlayer = async () => true,
  supportsInputTranscript = false,
) {
  const listeners = new Set<(event: NativeVoiceDuplexEvent) => void>();
  const results = new Map<string, VoiceToolExecutionResult>();
  const events: Array<{ event_type: string }> = [];
  const session: NativeAudioDuplexSession = {
    candidateId: "r03-external-provider",
    supportsInputTranscript,
    isConnected: () => true,
    isTerminated: () => false,
    connect: async () => {},
    reconnect: async () => {},
    sendAudioFrame: () => {},
    commitInput: () => {},
    clearInput: () => {},
    truncate: async () => ({
      itemId: "r03",
      audioEndMs: 0,
      truncatedAt: new Date().toISOString(),
      reason: "caller_barge_in",
    }),
    cancelResponse: () => {},
    requestResponse: () => {},
    terminate: () => {},
    onEvent: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    submitToolResult: (id, result) => {
      results.set(id, result);
    },
    appendApplicationEvent: (event) => {
      events.push(event);
    },
  };
  class Source extends EventEmitter {
    sendAudio(_id: string, _chunk: Uint8Array, onTransmitted?: () => void) {
      onTransmitted?.();
    }
    flush() {}
  }
  const source = new Source();
  const execute = createNativeToolCallExecutor(api);
  const readback = createNativeConfirmationReadbackPlayer({
    voiceApiClient: api,
    playAudio,
  });
  const bridge = attachNativeVoiceCallBridge(
    source as unknown as NativeVoiceCallBridgeSource,
    {
      decision: { enabled: true, reason: "" },
      createDuplexSession: () => session,
      executeToolCall: execute,
      playConfirmationReadback: readback,
    },
  );
  source.emit("media.started", { sessionId, format: "ulaw" });
  source.emit("media.ready", { sessionId });
  source.emit("call.media_attached", { sessionId });
  const emit = (event: NativeVoiceDuplexEvent) => {
    for (const listener of listeners) listener(event);
  };
  let sequence = 0;
  return {
    events,
    bridge,
    emit,
    speech: () =>
      source.emit("audio.inbound", {
        sessionId,
        chunk: new Uint8Array(160).fill(0x1e),
      }),
    silence: () =>
      source.emit("audio.inbound", {
        sessionId,
        chunk: new Uint8Array(160).fill(0xff),
      }),
    async tool(proposal: VoiceAgentToolCall) {
      const callId = `r03_call_${++sequence}`;
      emit({
        kind: "tool_proposal",
        callId,
        responseId: `resp_${sequence}`,
        itemId: `tool_${sequence}`,
        proposal,
      });
      const deadline = Date.now() + 5_000;
      while (!results.has(callId)) {
        if (Date.now() >= deadline)
          throw new Error(`Timed out waiting for ${proposal.name}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return results.get(callId)!;
    },
    async played(count: number) {
      const deadline = Date.now() + 5_000;
      while (events.length < count) {
        if (Date.now() >= deadline)
          throw new Error("Timed out waiting for readback");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    close: () => bridge.close(),
  };
}

/** Produce fixture evidence by playing a completed readback and sending caller
 * audio through the production bridge. `complete` must run the caller's real
 * confirmation-service arming logic; the terminal tool response only captures
 * metadata and deliberately returns unavailable rather than faking acceptance.
 */
export async function captureR03CallerEvidence(
  sessionId: string,
  confirmationId: string,
  complete: (meta: {
    playbackSequence: number;
    playbackGeneration: number;
  }) => Promise<boolean>,
) {
  let captured:
    | Pick<
        import("@drts/contracts").TrustedExecutionContext,
        "sourceUtteranceRefs" | "confirmationUtterance"
      >
    | undefined;
  const api: Parameters<typeof createR03Bridge>[1] = {
    getSession: async () =>
      ({
        session: {
          voiceSessionId: sessionId,
          resourceScopeId: "r03-scope",
          routeProfileVersion: 1,
          leaseEpoch: 1,
          sessionVersion: 1,
          inputEpoch: 0,
        },
      }) as never,
    issueCapability: async () =>
      ({
        token: "external-http",
        tokenType: "Bearer",
        expiresIn: 300,
        claims: {},
      }) as never,
    executeToolCall: async (_sid, _token, req) => {
      if (req.toolCall.name === "present_confirmation") {
        return {
          tool: "present_confirmation",
          outcome: "ok",
          correlation_ref: "r03-present",
          data: {
            confirmation_id: confirmationId,
            authoritative_readback: "請確認上述內容。",
          },
        };
      }
      captured = {
        sourceUtteranceRefs: [...req.trustedContext.sourceUtteranceRefs],
        confirmationUtterance: req.trustedContext.confirmationUtterance,
      };
      return {
        tool: req.toolCall.name,
        outcome: "unavailable",
        correlation_ref: "capture-only",
        data: {},
      };
    },
    markConfirmationReadbackCompleted: async (_sid, _token, id, meta) => ({
      confirmationId: id,
      ...meta,
      armed: await complete(meta),
    }),
  };
  const bridge = createR03Bridge(sessionId, api);
  try {
    await bridge.tool({
      name: "present_confirmation",
      args: { proposal_ref: "captured-present-response" },
    });
    await bridge.played(1);
    if (bridge.events[0]?.event_type !== "confirmation_readback_completed")
      throw new Error("Real confirmation arming failed");
    bridge.speech();
    bridge.silence();
    await bridge.tool({
      name: "respond_to_confirmation",
      args: { proposal_ref: "captured-present-response", decision: "confirm" },
    });
    if (!captured?.confirmationUtterance)
      throw new Error("Worker failed to capture caller evidence");
    return captured;
  } finally {
    bridge.close();
  }
}
