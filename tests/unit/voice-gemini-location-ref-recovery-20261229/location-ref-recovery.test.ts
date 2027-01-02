import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  voiceToolExecutionResultSchema,
  type VoiceAgentToolCall,
} from "@drts/contracts";
import { pcm16ToMuLaw } from "../../../apps/voice-media-worker/src/media/audio-codec";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import {
  P1,
  P2,
  refOf,
  startCall,
  stepOf,
  type Found,
} from "../voice-location-reject-degraded-20261223/offline-call";
import {
  fixture,
  headers,
  vertex,
} from "../voice-w7-provider-wire-20261212/memory";
import { fixture as bookingSession } from "../voice-w7-rebook-preflight-20261212/fixture";

describe("Gemini Live recovery after prepare_booking rejects a location_ref", () => {
  it("delivers the search step on the Gemini wire and rejects a fabricated proposal (S4)", async () => {
    // Real Gemini parser/serializer and API ports, with an in-memory socket
    // and repository. The confirmation service still looks up the proposal.
    const { factory, url, sockets } = fixture(vertex);
    const session = new GeminiLiveDuplexSession(factory, {
      url,
      headers,
      voice: "Aoede",
      model:
        "projects/offline-project/locations/us-central1/publishers/google/models/offline-model",
    });
    onTestFinished(() => session.terminate());
    const connected = session.connect();
    const socket = sockets[0]!;
    socket.open();
    socket.frame({ setupComplete: {} });
    await connected;
    const calls: { callId: string; proposal: VoiceAgentToolCall }[] = [];
    session.onEvent((event) => {
      if (event.kind === "tool_proposal") calls.push(event);
    });
    const api = bookingSession();
    const tool = async (id: string, name: string, args: object) => {
      socket.frame({ toolCall: { functionCalls: [{ id, name, args }] } });
      expect(calls).toHaveLength(1);
      const { callId, proposal } = calls.shift()!;
      const result = await api.run(proposal.name, proposal.args);
      session.submitToolResult(callId, result);
      const [reply] = JSON.parse(socket.sent.at(-1)!).toolResponse
        .functionResponses;
      expect(reply).toMatchObject({ id, name });
      return voiceToolExecutionResultSchema.parse(reply.response);
    };

    const onDemandArgs = {
      pickup_location_ref: "locref_unknown",
      dropoff_location_ref: "dropoff",
      timing: { mode: "on_demand" },
      passenger_count: 1,
    };
    const nonEmptyModelPcm = Buffer.from(
      Int16Array.from([4_000, -4_000, 4_000, -4_000, 4_000, -4_000]).buffer,
    ).toString("base64");
    const callerSpeechUlaw = pcm16ToMuLaw(
      Int16Array.from({ length: 160 }, (_, i) =>
        i % 2 === 0 ? 4_000 : -4_000,
      ),
    );
    const emitModelAudio = () =>
      socket.frame({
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
        },
      });
    const runSpy = vi.spyOn(api, "run");

    socket.frame({
      toolCall: {
        functionCalls: [
          { id: "prepare-ask", name: "prepare_booking", args: onDemandArgs },
        ],
      },
    });
    expect(calls).toHaveLength(0);
    expect(api.proposals.size).toBe(0);
    expect(
      JSON.parse(socket.sent.at(-1)!).toolResponse.functionResponses[0]
        .response,
    ).toMatchObject({
      tool: "prepare_booking",
      outcome: "needs_input",
      data: { reason: "timing_mode_mismatch" },
    });

    emitModelAudio();
    socket.frame({
      toolCall: {
        functionCalls: [
          {
            id: "prepare-no-caller",
            name: "prepare_booking",
            args: onDemandArgs,
          },
        ],
      },
    });
    expect(calls).toHaveLength(0);
    expect(
      JSON.parse(socket.sent.at(-1)!).toolResponse.functionResponses[0]
        .response,
    ).toMatchObject({
      tool: "prepare_booking",
      outcome: "needs_input",
      data: { reason: "timing_mode_mismatch" },
    });

    emitModelAudio();
    session.sendAudioFrame(callerSpeechUlaw);

    const refused = await tool("prepare", "prepare_booking", onDemandArgs);
    expect(
      runSpy.mock.calls.filter(([name]) => name === "prepare_booking"),
    ).toHaveLength(1);
    const invented = await tool("present", "present_confirmation", {
      proposal_ref: "prop_invented",
    });
    expect(invented).toMatchObject({
      outcome: "rejected",
      error_code: "RESOURCE_NOT_ACCESSIBLE",
    });
    expect(api.proposals.size).toBe(0);
    expect(api.slots.size).toBe(0);
    expect(api.commands).toHaveLength(0);
    expect(refused.error_message).toMatch(
      /resolve_location.*mode=search.*mode=select/,
    );
    expect(refused.error_message).toMatch(
      /不可.*重試.*proposal_ref.*不可.*present_confirmation/,
    );
    expect(refused).toMatchObject({
      outcome: "rejected",
      error_code: "LOCATION_AMBIGUOUS",
      suggested_next_actions: ["resolve_location"],
      data: {
        proposal_created: false,
        resolve_before_retry: ["pickup"],
        locations: {
          pickup: {
            next_call: {
              name: "resolve_location",
              args: { field: "pickup", mode: "search" },
            },
            fill: ["description"],
          },
        },
      },
    });
    expect(refused.data).not.toHaveProperty("proposal_ref");
    expect(JSON.stringify(refused)).not.toContain("locref_unknown");
  });

  it("still supplies a search template when there is no task store to consult", async () => {
    const api = bookingSession();
    vi.spyOn(api.repo, "isEnabled").mockReturnValue(false);
    const result = await api.run("prepare_booking", {
      pickup_location_ref: "pickup",
      dropoff_location_ref: "locref_unknown",
      timing: { mode: "on_demand" },
      passenger_count: 1,
    });
    expect(result.data.locations).toEqual({
      dropoff: {
        status: "search_required",
        next_call: {
          name: "resolve_location",
          args: { field: "dropoff", mode: "search" },
        },
        fill: ["description"],
      },
    });
    expect(result.outcome).toBe("rejected");
    expect(api.proposals.size).toBe(0);
  });

  it("keeps both stops unresolved on repeated bad input and recovers using only the returned selects (S1)", async () => {
    const c = startCall();
    const pickup = await c.search("pickup");
    const dropoff = await c.search("dropoff");
    const bad = () => c.book("locref_stale_pickup", "locref_stale_dropoff");
    const first = await bad();
    const retry = await bad();
    expect(retry.data).toEqual(first.data);
    expect(c.proposals).toHaveLength(0);
    expect(c.geo.resolved).toBe(0);
    expect(retry.error_message).toMatch(/resolve_location.*mode=select/);
    expect(retry.error_message).toContain("candidate_ref");
    expect(retry).toMatchObject({
      outcome: "rejected",
      suggested_next_actions: ["resolve_location"],
      data: {
        proposal_created: false,
        resolve_before_retry: ["pickup", "dropoff"],
      },
    });
    const refs: string[] = [];
    for (const [field, found] of [
      ["pickup", pickup],
      ["dropoff", dropoff],
    ] as const) {
      const step = stepOf(retry, field);
      expect(step.next_call).toEqual({
        name: "resolve_location",
        args: {
          mode: "select",
          field,
          candidate_ref: refOf(found),
          location_task_ref: found.location_task_ref,
          expected_resolution_version: found.resolution_version,
        },
      });
      const selected = await c.locate(step.next_call.args);
      expect(selected.outcome).toBe("ok");
      refs.push(String(selected.data.location_ref));
    }
    const prepared = await c.book(refs[0]!, refs[1]!);
    expect(c.proposals).toHaveLength(1);
    expect(prepared.data.proposal_ref).toEqual(expect.any(String));
    expect(prepared).toMatchObject({
      outcome: "ok",
      data: { proposal_ref: c.proposals[0]!.proposalRef },
      suggested_next_actions: ["present_confirmation"],
    });
  });

  it("asks for a choice only at the unresolved stop and preserves the current selection", async () => {
    const c = startCall();
    c.answers.pickup = [P1, P2];
    const found = await c.search("pickup");
    const dropoff = await c.select("dropoff", await c.search("dropoff"));
    const refused = await c.book("bad_pickup", "bad_dropoff");
    expect(refused.data.resolve_before_retry).toEqual(["pickup"]);
    expect(stepOf(refused, "dropoff")).toMatchObject({
      status: "already_selected",
      location_ref: dropoff.data.location_ref,
    });
    const choice = stepOf(refused, "pickup");
    expect(choice.status).toBe("candidate_choice_required");
    expect(choice.fill).toEqual(["candidate_ref"]);
    expect(choice.next_call.args).not.toHaveProperty("candidate_ref");
    const pickup = await c.locate({
      ...choice.next_call.args,
      candidate_ref: refOf(found, 1),
    });
    const ready = await c.book(String(pickup.data.location_ref), "bad_dropoff");
    expect(ready).toMatchObject({
      outcome: "rejected",
      suggested_next_actions: ["prepare_booking"],
      data: { proposal_created: false, resolve_before_retry: [] },
    });
    expect(ready.error_message).not.toContain("mode=select");
    expect(c.proposals).toHaveLength(0);
  });

  it.each([true, false])(
    "renews an expired selection with stable identity = %s",
    async (stable) => {
      const c = startCall();
      const pickup = await c.select("pickup", await c.search("pickup"));
      const found = await c.search("dropoff");
      const old = await c.select("dropoff", found);
      const row = c.rows.get(found.location_task_ref)!;
      row.expiresAt = new Date(0).toISOString();
      if (!stable) {
        delete row.candidates[0]!.placeId;
        delete row.candidates[0]!.providerCandidateId;
      }
      const book = (ref: unknown) =>
        c.book(String(pickup.data.location_ref), String(ref));
      const result = await book(old.data.location_ref);
      expect(result).toMatchObject({
        outcome: "rejected",
        error_code: "LOCATION_AMBIGUOUS",
        suggested_next_actions: ["resolve_location"],
        data: { proposal_created: false, resolve_before_retry: ["dropoff"] },
      });
      expect(JSON.stringify(result)).not.toContain(old.data.location_ref);
      expect(c.proposals).toHaveLength(0);
      const { next_call: next, fill } = stepOf(result, "dropoff");
      expect(next.name).toBe("resolve_location");
      let renewed;
      if (stable) {
        expect(next.args).toMatchObject({
          mode: "select",
          candidate_ref: refOf(found),
          expected_resolution_version: old.data.resolution_version,
        });
        renewed = await c.locate(next.args);
      } else {
        expect(next.args).toEqual({ field: "dropoff", mode: "search" });
        expect(fill).toEqual(["description"]);
        const search = await c.locate({
          ...next.args,
          description: "下車地點",
        });
        renewed = await c.select("dropoff", search.data as Found);
      }
      expect(renewed.outcome).toBe("ok");
      expect(renewed.data.location_ref).not.toBe(old.data.location_ref);
      expect((await book(renewed.data.location_ref)).outcome).toBe("ok");
    },
  );
});
