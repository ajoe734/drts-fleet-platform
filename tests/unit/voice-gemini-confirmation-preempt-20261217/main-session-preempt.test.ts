import { describe, expect, it } from "vitest";
import { pcm16ToMuLaw } from "../../../apps/voice-media-worker/src/media/audio-codec";
import { makeSpeechMuLawFrame } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import type {
  NativeVoiceTransportLike,
  NativeVoiceTransportEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import {
  NativeVoiceCallRoute,
  type NativeVoiceCallRouteOptions,
  type NativeVoiceToolCallMeta,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";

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

const PROPOSAL_REF = "prop_gemini_preempt_1";

interface ConfirmCallRecord {
  callId: string;
  meta?: NativeVoiceToolCallMeta;
  decision: string;
}

function setupGeminiConfirmationRoute() {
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
  > = async (_result, _signal, meta) => {
    meta?.onReadbackFrameTransmitted?.(readbackToneFrame(0));
    meta?.onReadbackFrameTransmitted?.(readbackToneFrame(160));
    meta?.onArmed?.(1);
    return true;
  };

  const route = new NativeVoiceCallRoute({
    sessionId: "gemini-preempt-session",
    scopeId: "gemini-preempt-scope",
    principalId: "native_voice_provider",
    pbx: { sendAudio: () => undefined, flush: () => undefined },
    outputSampleRateHz: 8_000,
    createDuplexSession: () => adapter,
    executeToolCall: async (proposal, callId, _signal, meta) => {
      if (proposal.name === "present_confirmation") {
        return {
          tool: "present_confirmation",
          outcome: "ok",
          data: {
            proposal_ref: proposal.args.proposal_ref,
            confirmation_id: "conf_gemini_preempt_1",
            authoritative_readback: "確認明天早上九點從甲地到乙地嗎？",
          },
          correlation_ref: callId,
        };
      }
      if (proposal.name !== "respond_to_confirmation") {
        throw new Error(`Unexpected tool ${proposal.name}`);
      }
      confirmCalls.push({ callId, meta, decision: proposal.args.decision });
      const hasEvidence =
        !!meta?.confirmationUtterance &&
        (meta?.sourceUtteranceRefs.length ?? 0) > 0;
      if (proposal.args.decision !== "confirm") {
        return {
          tool: "respond_to_confirmation",
          outcome: "ok",
          data: { status: proposal.args.decision },
          correlation_ref: callId,
        };
      }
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
    playConfirmationReadback,
  });

  return { route, adapter, sockets, confirmCalls };
}

async function waitFor(fn: () => void, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      fn();
      return;
    } catch (err) {
      lastErr = err;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  throw lastErr;
}

/** Drives present_confirmation -> readback completion on the primary
 * (main-dialogue) Gemini socket, returning it armed and ready for caller
 * speech, exactly like the real worker's own tool-call/readback sequence. */
async function armConfirmation(primary: Wire) {
  primary.open();
  primary.message({ setupComplete: { sessionId: "main" } });
  await tick();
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

describe("VOICE-GEMINI-CONFIRMATION-PREEMPT-20261217", () => {
  it("preserves the isolated judgment and answers the main session's own confirm with a fixed, non-PII result instead of retiring it", async () => {
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary);

      // Caller speaks after the readback finished playing.
      route.handleInboundAudio(makeSpeechMuLawFrame());
      for (let frame = 0; frame < 15; frame++) {
        route.handleInboundAudio(new Uint8Array(160).fill(0xff));
      }
      await tick();

      // The worker opened an isolated judgment on a fresh child connection.
      const isolated = sockets[1]!;
      isolated.open();
      isolated.message({ setupComplete: { sessionId: "isolated" } });
      await tick();
      expect(isolated.closed).toBe(false);

      // BUG: the main dialogue model races ahead and calls
      // respond_to_confirmation(confirm) itself, before the isolated
      // judgment resolves. This carries no confirmationRequestId.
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
      const mainReply = primary.sent.at(-1)!;
      expect(mainReply).toMatchObject({
        toolResponse: {
          functionResponses: [
            {
              id: "mainConfirm1",
              name: "respond_to_confirmation",
              response: {
                outcome: "rejected",
                error_code: "CONFIRMATION_NOT_ARMED",
              },
            },
          ],
        },
      });
      const replyText = JSON.stringify(mainReply);
      expect(replyText).not.toContain("甲地");
      expect(replyText).not.toContain("乙地");
      expect(replyText).not.toContain(PROPOSAL_REF);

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

      // The isolated channel's reply is relayed under a worker-minted
      // `confirmation_<requestId>` callId (GeminiLiveDuplexSession's own
      // `requestConfirmationDecision`), never the child wire's raw id.
      const isolatedCall = confirmCalls.find((c) =>
        c.callId.startsWith("confirmation_"),
      );
      expect(isolatedCall).toBeDefined();
      expect(isolatedCall?.meta?.confirmationUtterance).toBeDefined();
      expect(isolatedCall?.meta?.sourceUtteranceRefs).toHaveLength(1);
      expect(isolated.closed).toBe(true);

      // The isolated child gets its own function response (its wire protocol
      // requires one), and the accepted outcome is separately relayed to the
      // main session as a conversation message it did not ask for.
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

  it("does not short-circuit a main-session reject/correct/unclear while an isolated decision is pending (unchanged safety boundary)", async () => {
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary);

      route.handleInboundAudio(makeSpeechMuLawFrame());
      for (let frame = 0; frame < 15; frame++) {
        route.handleInboundAudio(new Uint8Array(160).fill(0xff));
      }
      await tick();
      const isolated = sockets[1]!;
      isolated.open();
      isolated.message({ setupComplete: { sessionId: "isolated" } });
      await tick();

      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "mainReject1",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "reject" },
            },
          ],
        },
      });
      await tick();

      // Unchanged: a non-confirm decision from the main session is never
      // short-circuited -- it reaches real tool execution exactly like
      // before this fix, and (as before) retires the isolated judgment.
      expect(confirmCalls.some((c) => c.callId.endsWith(":mainReject1"))).toBe(
        true,
      );
      expect(isolated.closed).toBe(true);
    } finally {
      route.close();
    }
  });

  it("does not short-circuit a main-session confirm when no isolated decision is pending", async () => {
    const { route, sockets, confirmCalls } = setupGeminiConfirmationRoute();
    try {
      const primary = sockets[0]!;
      await armConfirmation(primary);

      // No caller speech, no isolated judgment was ever requested.
      primary.message({
        toolCall: {
          functionCalls: [
            {
              id: "earlyConfirm1",
              name: "respond_to_confirmation",
              args: { proposal_ref: PROPOSAL_REF, decision: "confirm" },
            },
          ],
        },
      });
      await tick();

      // Unchanged: falls through to real tool execution with no evidence,
      // and is rejected by the real API contract (simulated here), exactly
      // as it was before this fix.
      const call = confirmCalls.find((c) =>
        c.callId.endsWith(":earlyConfirm1"),
      );
      expect(call).toBeDefined();
      expect(call?.meta?.confirmationUtterance).toBeUndefined();
      expect(call?.meta?.sourceUtteranceRefs).toEqual([]);
      expect(primary.sent.at(-1)).toMatchObject({
        toolResponse: {
          functionResponses: [
            {
              id: "earlyConfirm1",
              response: { error_code: "CONFIRMATION_SOURCE_AMBIGUOUS" },
            },
          ],
        },
      });
    } finally {
      route.close();
    }
  });
});
