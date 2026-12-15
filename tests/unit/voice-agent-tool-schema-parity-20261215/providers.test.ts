import { describe, expect, it } from "vitest";
import {
  buildProviderToolCatalog,
  voiceAgentToolCallSchema,
} from "../../../packages/contracts/src/voice-agent-tools";
import type {
  NativeVoiceDuplexEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";

// Only the WebSocket boundary is simulated. Use real setup, parser and output events.
class Wire implements NativeVoiceTransportLike {
  readonly sent: Record<string, unknown>[] = [];
  private readonly listeners = new Map<
    string,
    Parameters<NativeVoiceTransportLike["addEventListener"]>[1]
  >();
  private sequence = 0;

  addEventListener(
    type: string,
    listener: Parameters<NativeVoiceTransportLike["addEventListener"]>[1],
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
      data: JSON.stringify({ event_id: String(++this.sequence), ...event }),
    });
  }
  close() {
    this.listeners.get("close")?.({});
  }
}

const search = { mode: "search", field: "pickup", description: "fixture" };
const version = {
  field: "dropoff",
  location_task_ref: "location",
  expected_resolution_version: 1,
};
const refine = {
  ...version,
  mode: "refine",
  description: "fixture",
  clue_updates: [{ op: "remove", clue_ref: "clue" }],
};
const select = { ...version, mode: "select", candidate_ref: "candidate" };
const booking = {
  pickup_location_ref: "pickup",
  dropoff_location_ref: "dropoff",
  passenger_count: 1,
};
const scheduled = {
  mode: "scheduled",
  pickup_at: "2026-12-17T09:20+08:00",
  time_zone: "Asia/Taipei",
};
const proposal = { proposal_ref: "proposal" };

const flows: [string, object, object, string[]][] = [
  [
    "get_booking",
    { booking_ref: "booking" },
    { booking_ref: "private-value", "private-key": "private-value" },
    ["booking_ref"],
  ],
  [
    "resolve_location",
    search,
    { mode: "search", field: "pickup" },
    ["search", "field", "description"],
  ],
  [
    "resolve_location",
    refine,
    { ...refine, clue_updates: [] },
    [
      "refine",
      "description",
      "location_task_ref",
      "expected_resolution_version",
      "clue_updates",
      "reject_candidate_refs",
    ],
  ],
  [
    "resolve_location",
    select,
    { ...select, description: "private-value" },
    [
      "select",
      "candidate_ref",
      "location_task_ref",
      "expected_resolution_version",
    ],
  ],
  [
    "prepare_booking",
    { ...booking, timing: { mode: "on_demand" } },
    { ...booking, timing: { ...scheduled, mode: "on_demand" } },
    [
      "on_demand",
      "passenger_count",
      "pickup_location_ref",
      "dropoff_location_ref",
    ],
  ],
  [
    "prepare_booking",
    { ...booking, timing: scheduled },
    { ...booking, timing: { mode: "scheduled" } },
    ["scheduled", "pickup_at", "time_zone", "+08:00"],
  ],
  [
    "prepare_booking_change",
    { booking_ref: "booking", changes: { timing: scheduled } },
    {
      booking_ref: "booking",
      changes: { timing: { ...scheduled, pickup_at: "2026-12-17T09:20" } },
    },
    ["booking_ref", "changes", "scheduled", "pickup_at", "time_zone", "+08:00"],
  ],
  [
    "prepare_booking_cancellation",
    { booking_ref: "booking" },
    { confirmed: true },
    ["booking_ref"],
  ],
  ["present_confirmation", proposal, { proposal_ref: " " }, ["proposal_ref"]],
  [
    "respond_to_confirmation",
    { ...proposal, decision: "reject" },
    { ...proposal, decision: "private-value" },
    ["proposal_ref", "decision", "confirm", "reject", "correct", "unclear"],
  ],
];

it("describes the search requirement that rejects a mode + field only call", () => {
  const tool = buildProviderToolCatalog().find(
    (t) => t.name === "resolve_location",
  )!;
  expect(
    voiceAgentToolCallSchema.safeParse({
      name: tool.name,
      args: { mode: "search", field: "pickup" },
    }).success,
  ).toBe(false);
  expect(
    (tool.parameters.properties as { mode: { description: string } }).mode
      .description,
  ).toMatch(/search.*required.*description/);
});

describe.each(["Gemini", "OpenAI"])("%s native tool recovery", (provider) => {
  it.each(flows)(
    "validates %s case %# and returns safe guidance once",
    async (name, valid, invalid, expected) => {
      const wire = new Wire();
      const gemini = provider === "Gemini";
      const session = gemini
        ? new GeminiLiveDuplexSession(() => wire, {
            url: "wss://fixture.invalid",
            headers: {},
            model: "models/test",
            voice: "Aoede",
          })
        : new OpenAiRealtimeDuplexSession(
            () => wire,
            "wss://fixture.invalid",
            "fixture",
          );
      const events: NativeVoiceDuplexEvent[] = [];
      session.onEvent((event) => events.push(event));
      const ready = session.connect();
      wire.open();
      wire.message(
        gemini
          ? { setupComplete: {} }
          : { type: "session.created", session: { id: "session" } },
      );
      await ready;
      try {
        if (!gemini) {
          session.requestResponse();
          expect(wire.sent.at(-1)).toMatchObject({
            response: { tools: buildProviderToolCatalog() },
          });
          wire.message({
            type: "response.created",
            response: { id: "response", status: "in_progress" },
          });
        }
        const call = (id: string, args: object) =>
          wire.message(
            gemini
              ? { toolCall: { functionCalls: [{ id, name, args }] } }
              : {
                  type: "response.function_call_arguments.done",
                  response_id: "response",
                  item_id: "item",
                  output_index: 0,
                  call_id: id,
                  name,
                  arguments: JSON.stringify(args),
                },
          );
        const before = wire.sent.length;
        call("bad", invalid);
        call("bad", invalid);
        expect(events.some((e) => e.kind === "tool_proposal")).toBe(false);
        expect(JSON.stringify(events)).not.toContain("private-");
        const replies = wire.sent.slice(before);
        expect(replies).toHaveLength(1);
        const reply = replies[0]!;
        if (gemini) {
          expect(reply).toMatchObject({
            toolResponse: { functionResponses: [{ id: "bad", name }] },
          });
        } else {
          expect(reply).toMatchObject({
            type: "conversation.item.create",
            item: { type: "function_call_output", call_id: "bad" },
          });
        }
        const result = gemini
          ? (
              reply.toolResponse as {
                functionResponses: [{ response: unknown }];
              }
            ).functionResponses[0].response
          : JSON.parse((reply.item as { output: string }).output);
        expect(result).toMatchObject({
          tool: name,
          outcome: "invalid_input",
          error_code: "INVALID_TOOL_ARGUMENTS",
          retryable: true,
          data: {},
        });
        expect(JSON.stringify(result)).not.toMatch(
          /private-|correlation_ref|call_id/,
        );
        for (const field of expected)
          expect(result.error_message).toContain(field);
        call("fixed", valid);
        expect(
          events
            .filter((e) => e.kind === "tool_proposal")
            .map((e) => e.proposal),
        ).toEqual([{ name, args: valid }]);
      } finally {
        session.terminate();
      }
    },
  );
});
