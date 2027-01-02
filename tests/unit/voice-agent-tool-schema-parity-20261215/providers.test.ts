import { describe, expect, it } from "vitest";
import {
  buildProviderToolCatalog,
  voiceAgentToolCallSchema,
} from "../../../packages/contracts/src/voice-agent-tools";
import type {
  NativeVoiceDuplexEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { pcm16ToMuLaw } from "../../../apps/voice-media-worker/src/media/audio-codec";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";

const NON_EMPTY_MODEL_PCM = Buffer.from(
  Int16Array.from([4_000, -4_000, 4_000, -4_000, 4_000, -4_000]).buffer,
).toString("base64");
const CALLER_SPEECH_ULAW = pcm16ToMuLaw(
  Int16Array.from({ length: 160 }, (_, i) => (i % 2 === 0 ? 4_000 : -4_000)),
);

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
const taskRef = "task_booking_1";
const replacement = {
  ...booking,
  timing: scheduled,
  product_preference: "taxi_realtime",
  task_ref: "task_rebook_0123456789abcdef0123456789abcdef",
};
const locationRules = [
  "task_ref is optional for search",
  "Omit task_ref for refine and select",
  "location_task_ref is required for refine and select",
  "Omit location_task_ref for search",
];

const flows: [
  name: string,
  valid: object,
  invalid: object,
  expected: string[],
  correctedWireArgs?: object,
][] = [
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
    { ...search, candidate_ref: null, clue_updates: [], location_task_ref: "" },
  ],
  [
    "resolve_location",
    { ...search, task_ref: taskRef },
    { mode: "search", field: "pickup", task_ref: "private-task" },
    ["search", "field", "description", ...locationRules],
  ],
  [
    "resolve_location",
    { ...search, task_ref: taskRef },
    { ...search, task_ref: taskRef, location_task_ref: "private-location" },
    locationRules,
  ],
  [
    "resolve_location",
    { ...search, task_ref: taskRef },
    { ...search, task_ref: "" },
    locationRules,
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
    { ...refine, task_ref: null },
  ],
  [
    "resolve_location",
    refine,
    { ...refine, task_ref: "private-task" },
    [
      ...locationRules,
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
    { ...select, task_ref: [] },
  ],
  [
    "resolve_location",
    { ...select, pickup_point_ref: "point" },
    { ...select, task_ref: "private-task", pickup_point_ref: "point" },
    [
      ...locationRules,
      "candidate_ref",
      "expected_resolution_version",
      "pickup_point_ref",
    ],
  ],
  [
    "resolve_location",
    select,
    { ...select, location_task_ref: null },
    [...locationRules, "candidate_ref", "expected_resolution_version"],
  ],
  [
    "resolve_location",
    select,
    { mode: "select", ...version },
    [...locationRules, "candidate_ref", "data.candidates"],
  ],
  [
    "resolve_location",
    refine,
    { ...refine, location_task_ref: "" },
    [...locationRules, "clue_updates", "reject_candidate_refs"],
  ],
  [
    "prepare_booking",
    replacement,
    { ...replacement, task_ref: "" },
    ["task_ref", "prepare_booking_change", "requires_rebooking"],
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
  ["search_service_knowledge", { query: "fixture" }, { query: " " }, ["query"]],
  [
    "begin_identity_verification",
    {
      purpose: "booking_access",
      method: "sms_otp",
      target: { kind: "claimed_contact", phone: "+12345678" },
    },
    {
      purpose: "booking_access",
      method: "sms_otp",
      target: { kind: "claimed_contact", phone: "private-value" },
    },
    ["purpose", "method", "target", "claimed_contact", "phone", "8-15"],
  ],
  [
    "complete_identity_verification",
    { challenge_ref: "challenge", code: "fixture" },
    { challenge_ref: "private-ref", code: "private-code".repeat(5) },
    ["challenge_ref", "code", "1-32"],
  ],
  ["list_bookings", {}, { from: "private-time" }, ["from", "to", "+08:00"]],
  [
    "get_operation_status",
    { operation_ref: "operation" },
    { operation_ref: null },
    ["operation_ref"],
  ],
  [
    "prepare_customer_case",
    {
      mode: "append",
      category: "complaint",
      description: "fixture",
      case_ref: "case",
    },
    { mode: "append", category: "complaint", description: "private-value" },
    ["append", "category", "description", "case_ref"],
  ],
  ["get_customer_case", { hint: "fixture" }, {}, ["hint", "case_ref"]],
  [
    "prepare_refund",
    { booking_ref: "booking", reason: "fixture", requested_amount_minor: 1 },
    {
      booking_ref: "private-ref",
      reason: "private-reason",
      requested_amount_minor: 0,
    },
    ["booking_ref", "reason", "requested_amount_minor"],
  ],
  [
    "request_handoff",
    {
      initiated_by: "customer_request",
      reason_summary: "fixture",
      customer_goal: "fixture",
    },
    { initiated_by: "private-mode" },
    ["initiated_by", "reason_summary", "customer_goal"],
  ],
  [
    "get_handoff_status",
    { handoff_ref: "handoff" },
    { handoff_ref: "" },
    ["handoff_ref"],
  ],
  [
    "cancel_handoff",
    { handoff_ref: "handoff" },
    { handoff_ref: "private-ref", confirmed: true },
    ["handoff_ref"],
  ],
  [
    "prepare_callback",
    {
      contact_ref: "contact",
      callback_window: "fixture",
      pending_goal: "fixture",
    },
    { contact_ref: "private-ref", phone: "private-phone" },
    ["contact_ref", "callback_window", "pending_goal"],
  ],
  [
    "contact_driver",
    {
      booking_ref: "booking",
      reason: "pickup_coordination",
    },
    { booking_ref: "private-ref", phone: "private-phone" },
    ["booking_ref"],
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

it("exercises every declared tool through both native sessions", () => {
  const catalog = buildProviderToolCatalog();
  expect(catalog).toHaveLength(20);
  expect(new Set(flows.map(([name]) => name))).toEqual(
    new Set(catalog.map((tool) => tool.name)),
  );
});

function geminiSession(wire: Wire) {
  return new GeminiLiveDuplexSession(() => wire, {
    url: "wss://fixture.invalid",
    headers: {},
    model: "models/test",
    voice: "Aoede",
  });
}

type GeminiCall = { id: string; name: string; args?: unknown };

async function geminiCalls(functionCalls: GeminiCall[]) {
  const wire = new Wire();
  const session = geminiSession(wire);
  const events: NativeVoiceDuplexEvent[] = [];
  session.onEvent((event) => events.push(event));
  const ready = session.connect();
  wire.open();
  wire.message({ setupComplete: {} });
  await ready;
  try {
    const before = wire.sent.length;
    wire.message({ toolCall: { functionCalls } });
    return {
      proposals: events
        .filter((event) => event.kind === "tool_proposal")
        .map(({ callId, proposal }) => ({ callId, proposal })),
      errors: events.filter((event) => event.kind === "error"),
      replies: wire.sent.slice(before),
    };
  } finally {
    session.terminate();
  }
}

function geminiRejection({ id, name }: GeminiCall) {
  const response = {
    outcome: "invalid_input",
    error_code: "INVALID_TOOL_ARGUMENTS",
    error_message:
      name === "get_booking"
        ? expect.stringContaining("booking_ref")
        : expect.any(String),
  };
  return { toolResponse: { functionResponses: [{ id, name, response }] } };
}

it.each(buildProviderToolCatalog())(
  "checks Gemini omitted, null and empty args against the requirements of $name",
  async ({ name }) => {
    const calls = [
      { id: "omitted", name },
      { id: "null", name, args: null },
      { id: "empty", name, args: {} },
    ];
    const { proposals, errors, replies } = await geminiCalls(calls);
    // Only the Gemini envelope has a null default. The shared contract does not.
    expect(
      voiceAgentToolCallSchema.safeParse({ name, args: null }).success,
    ).toBe(false);
    if (name === "list_bookings") {
      expect(proposals).toEqual(
        calls.map(({ id }) => ({
          callId: `1:${id}`,
          proposal: { name, args: {} },
        })),
      );
      expect(errors).toEqual([]);
      expect(replies).toEqual([]);
      return;
    }
    expect(proposals).toEqual([]);
    expect(replies).toMatchObject(calls.map(geminiRejection));
  },
);

it("rejects malformed Gemini args, invalid filters and unknown fields on list_bookings", async () => {
  const name = "list_bookings";
  const malformed = [[], "{}", "", 0, false];
  const invalid = [{ status: null }, { status: 42 }, { "private-key": null }];
  const calls = [...malformed, ...invalid].map((args, i) => ({
    id: String(i),
    name,
    args,
  }));
  const { proposals, errors, replies } = await geminiCalls(calls);
  expect(proposals).toEqual([]);
  expect(errors).toMatchObject(
    calls.map(() => ({ code: "voice_tool_proposal_invalid" })),
  );
  expect(replies).toMatchObject(calls.map(geminiRejection));
  expect(JSON.stringify(replies)).not.toContain("private-key");
});

describe.each(["Gemini", "OpenAI"])("%s native tool recovery", (provider) => {
  it.each(flows)(
    "validates %s case %# and returns safe guidance once",
    async (name, valid, invalid, expected, corrected = valid) => {
      const wire = new Wire();
      const gemini = provider === "Gemini";
      const session = gemini
        ? geminiSession(wire)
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
        const catalog = buildProviderToolCatalog();
        if (gemini) {
          const functionDeclarations = catalog.map(
            ({ name, description, parameters }) => ({
              name,
              description,
              parametersJsonSchema: parameters,
            }),
          );
          expect(wire.sent[0]).toMatchObject({
            setup: { tools: [{ functionDeclarations }] },
          });
        } else {
          expect(wire.sent[0]).toMatchObject({
            type: "session.update",
            session: { tools: catalog },
          });
          session.requestResponse();
          expect(wire.sent.at(-1)).toMatchObject({
            response: { tools: catalog },
          });
          wire.message({
            type: "response.created",
            response: { id: "response", status: "in_progress" },
          });
        }
        let responseId = "response";
        const call = (id: string, args: object, tool = name) =>
          wire.message(
            gemini
              ? { toolCall: { functionCalls: [{ id, name: tool, args }] } }
              : {
                  type: "response.function_call_arguments.done",
                  response_id: responseId,
                  item_id: "item",
                  output_index: 0,
                  call_id: id,
                  name: tool,
                  arguments: JSON.stringify(args),
                },
          );
        const before = wire.sent.length;
        call("bad", invalid);
        call("bad", invalid);
        call("bad", valid);
        call(" bad-id", valid);
        call("", invalid);
        call("unknown", {}, "private-unknown-tool");
        call("array", []);
        if (!gemini)
          wire.message({
            type: "response.function_call_arguments.done",
            response_id: responseId,
            item_id: "item",
            call_id: "malformed",
            name,
            arguments: "{private-json",
          });
        expect(events.some((e) => e.kind === "tool_proposal")).toBe(false);
        expect(JSON.stringify(events)).not.toContain("private-");
        const replies = wire.sent.slice(before);
        expect(replies).toHaveLength(gemini ? 3 : 4);
        const parseReply = (frame: Record<string, unknown>) =>
          gemini
            ? (
                frame.toolResponse as {
                  functionResponses: [{ response: unknown }];
                }
              ).functionResponses[0].response
            : JSON.parse((frame.item as { output: string }).output);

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
        const result = parseReply(reply);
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
        expect(result.error_message.length).toBeLessThan(1000);
        for (const field of expected)
          expect(result.error_message).toContain(field);

        // Unknown tool call receives fixed UNKNOWN_TOOL reply without leaking
        // the unknown name in response/output or events. (Gemini wire
        // functionResponses[0].name carries the provider-required call name only.)
        const unknownReply = replies[1]!;
        if (gemini) {
          expect(unknownReply).toMatchObject({
            toolResponse: {
              functionResponses: [
                { id: "unknown", name: "private-unknown-tool" },
              ],
            },
          });
        } else {
          expect(unknownReply).toMatchObject({
            type: "conversation.item.create",
            item: { type: "function_call_output", call_id: "unknown" },
          });
          expect(JSON.stringify(unknownReply)).not.toContain("private-");
        }
        const unknownResult = parseReply(unknownReply);
        expect(unknownResult).toMatchObject({
          tool: "unknown",
          outcome: "invalid_input",
          error_code: "UNKNOWN_TOOL",
          retryable: false,
          data: {},
        });
        expect(JSON.stringify(unknownResult)).not.toMatch(
          /private-|correlation_ref|call_id/,
        );

        // Declared tool with non-object args receives INVALID_TOOL_ARGUMENTS.
        const arrayReply = replies[2]!;
        const arrayResult = parseReply(arrayReply);
        expect(arrayResult).toMatchObject({
          tool: name,
          outcome: "invalid_input",
          error_code: "INVALID_TOOL_ARGUMENTS",
          retryable: true,
          data: {},
        });
        expect(
          (arrayResult as { error_message: string }).error_message,
        ).toContain("JSON object");
        expect(JSON.stringify(arrayResult)).not.toMatch(
          /private-|correlation_ref|call_id/,
        );

        if (!gemini) {
          const malformedResult = parseReply(replies[3]!);
          expect(malformedResult).toMatchObject({
            tool: name,
            outcome: "invalid_input",
            error_code: "INVALID_TOOL_ARGUMENTS",
            retryable: true,
            data: {},
          });
          expect(JSON.stringify(replies[3]!)).not.toContain("private-");
          wire.message({
            type: "response.done",
            response: {
              id: responseId,
              status: "completed",
              output: [
                {
                  type: "function_call",
                  id: "item",
                  call_id: "bad",
                  name,
                  arguments: JSON.stringify(invalid),
                },
              ],
            },
          });
          expect(wire.sent.slice(before + replies.length)).toMatchObject([
            { type: "response.create" },
          ]);
          responseId = "correction";
          wire.message({
            type: "response.created",
            response: { id: responseId, status: "in_progress" },
          });
        }
        if (
          gemini &&
          name === "prepare_booking" &&
          (valid as { timing?: { mode?: string } }).timing?.mode === "on_demand"
        ) {
          const emitAudio = () =>
            wire.message({
              serverContent: {
                modelTurn: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: "audio/pcm;rate=24000",
                        data: NON_EMPTY_MODEL_PCM,
                      },
                    },
                  ],
                },
              },
            });
          call("ask", corrected);
          expect(events.filter((e) => e.kind === "tool_proposal")).toEqual([]);
          expect(parseReply(wire.sent.at(-1)!)).toMatchObject({
            tool: "prepare_booking",
            outcome: "needs_input",
            data: {
              reason: "timing_mode_mismatch",
              requested_mode: "on_demand",
            },
          });
          emitAudio();
          call("ask-no-caller", corrected);
          expect(events.filter((e) => e.kind === "tool_proposal")).toEqual([]);
          expect(parseReply(wire.sent.at(-1)!)).toMatchObject({
            tool: "prepare_booking",
            outcome: "needs_input",
            data: {
              reason: "timing_mode_mismatch",
              requested_mode: "on_demand",
            },
          });
          emitAudio();
          session.sendAudioFrame(CALLER_SPEECH_ULAW);
        }
        call("fixed", corrected);
        call("fixed", corrected);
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

describe("Realtime invalid-only continuation", () => {
  it.each([
    "mixed",
    "cancelled",
    "barge-in",
    "failed",
    "incomplete",
    "retry",
    "confirmation",
    "send error",
    "follow-up send error",
  ])("does not resume on %s", async (scenario) => {
    const wire = new Wire();
    const session = new OpenAiRealtimeDuplexSession(
      () => wire,
      "wss://fixture.invalid",
      "fixture",
    );
    const events: NativeVoiceDuplexEvent[] = [];
    session.onEvent((event) => events.push(event));
    const ready = session.connect();
    wire.open();
    wire.message({ type: "session.created", session: { id: "session" } });
    await ready;
    try {
      const isolated = scenario === "confirmation";
      const metadata = isolated
        ? { confirmation_request_id: "request" }
        : undefined;
      if (isolated)
        session.requestConfirmationDecision(
          {
            requestId: "request",
            audio: new Uint8Array([1]),
            instructions: "fixture",
          },
          new AbortController().signal,
        );
      const before = wire.sent.length;
      const start = (id: string) =>
        wire.message({
          type: "response.created",
          response: { id, status: "in_progress", metadata },
        });
      const bad = (id: string) =>
        wire.message({
          type: "response.function_call_arguments.done",
          response_id: id,
          item_id: "item",
          call_id: id,
          name: isolated ? "respond_to_confirmation" : "resolve_location",
          arguments: JSON.stringify({
            mode: "search",
            field: "pickup",
            "private-key": "private-content",
          }),
        });
      const done = (id: string, status = "completed") =>
        wire.message({
          type: "response.done",
          response: { id, status, output: [] },
        });
      start("original");
      if (scenario.endsWith("send error")) {
        if (scenario === "follow-up send error") bad("original");
        wire.send = () => {
          throw new Error("private-wire");
        };
        expect(() =>
          scenario === "send error" ? bad("original") : done("original"),
        ).not.toThrow();
        expect(session.isConnected()).toBe(false);
        expect(JSON.stringify(events)).not.toContain("private-");
        return;
      }
      bad("original");
      if (scenario === "mixed") {
        wire.message({
          type: "response.function_call_arguments.done",
          response_id: "original",
          item_id: "other",
          call_id: "good",
          name: "resolve_location",
          arguments: JSON.stringify(search),
        });
        expect(
          events.filter((event) => event.kind === "tool_proposal"),
        ).toHaveLength(1);
      }
      if (scenario === "barge-in")
        wire.message({
          type: "input_audio_buffer.speech_started",
          item_id: "utterance",
        });
      done(
        "original",
        ["cancelled", "failed", "incomplete"].includes(scenario)
          ? scenario
          : "completed",
      );
      if (scenario === "retry") {
        start("retry");
        bad("retry");
        done("retry");
      }
      const sent = wire.sent.slice(before);
      expect(
        sent.filter((event) => event.type === "response.create"),
      ).toHaveLength(scenario === "retry" ? 1 : 0);
      if (isolated) {
        expect(sent).toHaveLength(0);
        expect(events.some((event) => event.kind === "tool_proposal")).toBe(
          false,
        );
      }
    } finally {
      session.terminate();
    }
  });
});
