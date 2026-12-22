import { EventEmitter } from "node:events";
import { voiceToolExecutionResultSchema } from "@drts/contracts";
import { describe, expect, it } from "vitest";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { NativeVoiceCallRoute } from "../../../apps/voice-media-worker/src/server/native-voice-route";
import { fixture } from "../voice-w7-rebook-preflight-20261212/fixture";

const hint =
  "The system has not played the official summary for this confirmation. If the caller wants to proceed, call present_confirmation with the same proposal_ref. Do not read the summary yourself, search for locations again, or prepare a new proposal.";

// preview(undefined) calls the ordinary prepare_booking tool, without a rebook task.
async function prepareBooking() {
  const h = fixture();
  const prepared = await h.preview(undefined);
  expect(prepared.outcome).toBe("ok");
  const ref = String(prepared.data.proposal_ref);
  const proposal = h.proposals.get(ref)!;
  expect(proposal.status).toBe("prepared");
  expect(h.slots.size).toBe(0);
  return { h, ref, proposal };
}

describe("respond_to_confirmation before system readback", () => {
  it.each(["confirm", "reject", "correct", "unclear"])(
    "rejects %s and explains how to present the same proposal",
    async (decision) => {
      const { h, ref, proposal } = await prepareBooking();
      const before = structuredClone(proposal);
      const result = voiceToolExecutionResultSchema.parse(
        await h.run(
          "respond_to_confirmation",
          { proposal_ref: ref, decision },
          [],
        ),
      );
      expect(result).toMatchObject({
        outcome: "rejected",
        error_code: "CONFIRMATION_NOT_ARMED",
        data: {},
        error_message: hint,
      });
      expect(proposal).toEqual(before);
      expect(h.slots.size).toBe(0);
      expect(h.session.activeConfirmationId).toBeNull();
      expect(h.commands).toHaveLength(0);
      expect(h.create).not.toHaveBeenCalled();
      expect(await h.present(ref)).toMatchObject({
        outcome: "ok",
        data: { proposal_ref: ref },
      });
    },
  );
});

const inactiveTarget = {
  outcome: "rejected",
  error_code: "CONFIRMATION_NOT_ARMED",
  error_message: "This proposal is not the active confirmation target.",
};

describe("existing confirmation boundaries", () => {
  it("keeps the normal expiry response and status update", async () => {
    const { h, ref, proposal } = await prepareBooking();
    proposal.expiresAt = new Date(Date.now() - 1).toISOString();
    expect(await h.confirm(ref)).toMatchObject({
      outcome: "rejected",
      error_code: "PROPOSAL_EXPIRED",
      error_message: "Proposal expired before confirmation.",
    });
    expect(proposal.status).toBe("expired");
  });

  it.each([
    "expired",
    "invalidated",
    "presenting",
    "awaiting_confirmation",
    "confirmed",
  ])(
    "does not invite playback for a disconnected %s proposal with time left",
    async (status) => {
      const { h, ref, proposal } = await prepareBooking();
      proposal.status = status;
      expect(await h.confirm(ref)).toMatchObject(inactiveTarget);
      expect(proposal.status).toBe(status);
    },
  );

  it("does not revive a superseded slot after the newer confirmation ends", async () => {
    const { h, ref } = await prepareBooking();
    const previous = await h.arm(ref);
    const other = await h.cancellation();
    expect(other.outcome).toBe("ok");
    const otherRef = String(other.data.proposal_ref);
    await h.arm(otherRef);
    expect(previous.state).toBe("invalidated");
    expect(
      (
        await h.run("respond_to_confirmation", {
          proposal_ref: otherRef,
          decision: "reject",
        })
      ).outcome,
    ).toBe("ok");
    expect(h.session.activeConfirmationId).toBeNull();
    expect(await h.confirm(ref)).toMatchObject(inactiveTarget);
  });

  it("preserves another proposal's active confirmation", async () => {
    const { h, ref } = await prepareBooking();
    const other = await h.cancellation();
    expect(other.outcome).toBe("ok");
    const slot = await h.arm(String(other.data.proposal_ref));
    expect(await h.confirm(ref)).toMatchObject(inactiveTarget);
    expect(h.session.activeConfirmationId).toBe(slot.confirmation_id);
    expect(slot.state).toBe("awaiting_answer");
  });

  it("keeps playback and caller evidence checks after presentation", async () => {
    const { h, ref } = await prepareBooking();
    expect((await h.present(ref)).outcome).toBe("ok");
    expect(await h.confirm(ref)).toMatchObject({
      outcome: "rejected",
      error_code: "CONFIRMATION_NOT_ARMED",
      error_message: "Authoritative summary playback has not finished yet.",
    });
    await h.arm(ref);
    expect(
      await h.run(
        "respond_to_confirmation",
        { proposal_ref: ref, decision: "confirm" },
        [],
      ),
    ).toMatchObject({
      outcome: "rejected",
      error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
    });
  });
});

// Exercise the main Gemini session with no active readback. Substitute the
// socket, PBX and HTTP boundary, keeping the route and wire serializer real.
it("sends the rejection and recovery step in the Gemini function response", async () => {
  const { h, ref } = await prepareBooking();
  const wire = new EventEmitter();
  const sent: unknown[] = [];
  const route = new NativeVoiceCallRoute({
    sessionId: h.session.voiceSessionId,
    scopeId: h.scope.scopeId,
    principalId: "native_voice_provider",
    pbx: { sendAudio: () => undefined, flush: () => undefined },
    outputSampleRateHz: 8000,
    createDuplexSession: () =>
      new GeminiLiveDuplexSession(
        () => ({
          addEventListener: (type, listener) => wire.on(type, listener),
          send: (data) => sent.push(JSON.parse(data.toString())),
          close: () => wire.emit("close", {}),
        }),
        {
          url: "wss://fixture.invalid",
          headers: {},
          model: "models/test",
          voice: "Aoede",
        },
      ),
    executeToolCall: async (tool, _id, signal, meta) =>
      voiceToolExecutionResultSchema.parse(
        await h.run(
          tool.name,
          tool.args,
          [...(meta?.sourceUtteranceRefs ?? [])],
          signal,
        ),
      ),
  });
  try {
    wire.emit("open", {});
    wire.emit("message", {
      data: JSON.stringify({ setupComplete: { sessionId: "main" } }),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const call = {
      id: "decision",
      name: "respond_to_confirmation",
      args: { proposal_ref: ref, decision: "confirm" },
    };
    wire.emit("message", {
      data: JSON.stringify({ toolCall: { functionCalls: [call] } }),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sent.at(-1)).toMatchObject({
      toolResponse: {
        functionResponses: [
          {
            id: call.id,
            name: call.name,
            response: {
              outcome: "rejected",
              error_code: "CONFIRMATION_NOT_ARMED",
              error_message: hint,
            },
          },
        ],
      },
    });
  } finally {
    route.close();
  }
});
