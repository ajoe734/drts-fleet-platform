import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  VOICE_AGENT_TOOL_NAMES,
  buildProviderToolCatalog,
} from "../../../packages/contracts/src/index";
import { pcm16ToMuLaw } from "../../../apps/voice-media-worker/src/media/audio-codec";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";

const GEMINI_SESSION_SOURCE_PATH = path.resolve(
  __dirname,
  "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts",
);

type LiveMessageHandler = Parameters<
  NativeVoiceTransportLike["addEventListener"]
>[1];

/** Minimal in-memory double for the Gemini Live wire; mirrors the one in
 * `tests/unit/voice-native-sip-gcp/uv-native-004.test.ts` but owned locally
 * so this suite does not depend on that legacy test module's internals. */
class FixtureGeminiSocket implements NativeVoiceTransportLike {
  readonly sent: Record<string, unknown>[] = [];
  closed = false;
  private readonly listeners = new Map<string, LiveMessageHandler>();

  addEventListener(type: string, listener: LiveMessageHandler): void {
    this.listeners.set(type, listener);
  }

  send(data: string | Uint8Array): void {
    this.sent.push(JSON.parse(data.toString()));
  }

  close(): void {
    this.closed = true;
    this.listeners.get("close")?.({});
  }

  open(): void {
    this.listeners.get("open")?.({});
  }

  message(data: object): void {
    this.listeners.get("message")?.({
      data: Buffer.from(JSON.stringify(data)),
    });
  }
}

function createGeminiSession() {
  const sockets: FixtureGeminiSocket[] = [];
  const session = new GeminiLiveDuplexSession(
    () => {
      const socket = new FixtureGeminiSocket();
      sockets.push(socket);
      return socket;
    },
    {
      url: "wss://gemini.fixture.invalid",
      headers: {},
      model: "models/fixture-gemini-live",
      voice: "Aoede",
    },
  );
  const events: NativeVoiceDuplexEvent[] = [];
  session.onEvent((event) => events.push(event));
  return { session, sockets, events };
}

async function connectAndReady(
  session: ReturnType<typeof createGeminiSession>["session"],
  sockets: FixtureGeminiSocket[],
) {
  const ready = session.connect();
  const socket = sockets.at(-1)!;
  socket.open();
  socket.message({ setupComplete: {} });
  await ready;
  return socket;
}

function toolCallMessage(id: string, name: string, args: object) {
  return { toolCall: { functionCalls: [{ id, name, args }] } };
}

const NON_EMPTY_MODEL_PCM = Buffer.from(
  Int16Array.from([4_000, -4_000, 4_000, -4_000, 4_000, -4_000]).buffer,
).toString("base64");
const CALLER_SPEECH_ULAW = pcm16ToMuLaw(
  Int16Array.from({ length: 160 }, (_, i) => (i % 2 === 0 ? 4_000 : -4_000)),
);

function emitModelAudio(socket: FixtureGeminiSocket) {
  socket.message({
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
}

function unlockImmediateBooking(
  session: ReturnType<typeof createGeminiSession>["session"],
  socket: FixtureGeminiSocket,
  events: NativeVoiceDuplexEvent[],
  args: object,
  prefix: string,
) {
  const beforeProposals = events.filter(
    (event) => event.kind === "tool_proposal",
  ).length;
  socket.message(toolCallMessage(`${prefix}-ask`, "prepare_booking", args));
  expect(events.filter((event) => event.kind === "tool_proposal")).toHaveLength(
    beforeProposals,
  );
  expect(socket.sent.at(-1)).toMatchObject({
    toolResponse: {
      functionResponses: [
        {
          id: `${prefix}-ask`,
          name: "prepare_booking",
          response: {
            tool: "prepare_booking",
            outcome: "needs_input",
            data: { reason: "timing_mode_mismatch" },
          },
        },
      ],
    },
  });

  emitModelAudio(socket);
  socket.message(
    toolCallMessage(`${prefix}-no-caller`, "prepare_booking", args),
  );
  expect(events.filter((event) => event.kind === "tool_proposal")).toHaveLength(
    beforeProposals,
  );
  expect(socket.sent.at(-1)).toMatchObject({
    toolResponse: {
      functionResponses: [
        {
          id: `${prefix}-no-caller`,
          name: "prepare_booking",
          response: {
            tool: "prepare_booking",
            outcome: "needs_input",
            data: { reason: "timing_mode_mismatch" },
          },
        },
      ],
    },
  });

  emitModelAudio(socket);
  session.sendAudioFrame(CALLER_SPEECH_ULAW);
}

describe("VCS-GEMINI-001: Gemini Live reuses the single VCS-CONTRACT-001 tool registry", () => {
  it("sends exactly the shared provider tool catalog as its function declarations, never a private list", async () => {
    const { session, sockets } = createGeminiSession();
    try {
      const socket = await connectAndReady(session, sockets);
      const setupMessage = socket.sent[0] as {
        setup: { tools: [{ functionDeclarations: unknown[] }] };
      };
      const declared = setupMessage.setup.tools[0]!
        .functionDeclarations as Array<{
        name: string;
        description: string;
        parametersJsonSchema: unknown;
      }>;
      const catalog = buildProviderToolCatalog();
      expect(catalog).toHaveLength(20);
      expect(declared).toHaveLength(catalog.length);
      expect(declared.map((entry) => entry.name)).toEqual(
        catalog.map((entry) => entry.name),
      );
      for (const [index, entry] of declared.entries()) {
        expect(entry.description).toBe(catalog[index]!.description);
        // Round-tripped through JSON over the wire, so compare by value, not
        // by reference.
        expect(entry.parametersJsonSchema).toEqual(catalog[index]!.parameters);
      }
      expect(declared.map((entry) => entry.name)).toEqual([
        ...VOICE_AGENT_TOOL_NAMES,
      ]);
    } finally {
      session.terminate();
    }
  });

  it("never imports a second provider-specific tool catalog or wires an alternate service entry point", () => {
    const source = readFileSync(GEMINI_SESSION_SOURCE_PATH, "utf8");
    // The pre-registry per-provider catalog (`getRealtimeVoiceTools`,
    // `shared-gate-bridge.ts`) exists only for the OpenAI fixture-adapter
    // comparison role (UV-EXEC-026); the formal Gemini adapter must build its
    // catalog from the single `@drts/contracts` registry instead of
    // duplicating or re-deriving a tool list of its own.
    expect(source).not.toMatch(/shared-gate-bridge/);
    expect(source).not.toMatch(/getRealtimeVoiceTools/);
    expect(source).toMatch(/buildProviderToolCatalog/);
    expect(source).toMatch(/from\s+"@drts\/contracts"/);
  });
});

describe("VCS-GEMINI-001: generation-fenced call IDs and tool-result replay", () => {
  it("prefixes every tool call id with the current connection generation and rejects a reply sent under a stale generation after reconnect", async () => {
    const { session, sockets, events } = createGeminiSession();
    const onDemandArgs = {
      pickup_location_ref: "loc-1",
      dropoff_location_ref: "loc-2",
      timing: { mode: "on_demand" },
      passenger_count: 1,
    };
    try {
      const socket = await connectAndReady(session, sockets);
      unlockImmediateBooking(session, socket, events, onDemandArgs, "call-1");
      socket.message(
        toolCallMessage("call-1", "prepare_booking", onDemandArgs),
      );
      const firstProposal = events.find(
        (event) => event.kind === "tool_proposal",
      )!;
      expect(
        events.filter((event) => event.kind === "tool_proposal"),
      ).toHaveLength(1);
      expect(firstProposal).toMatchObject({ callId: "1:call-1" });

      const reconnected = session.reconnect();
      const fresh = sockets.at(-1)!;
      fresh.open();
      fresh.message({ setupComplete: {} });
      await reconnected;

      // The call id minted before reconnect must never be honored again --
      // the stale generation prefix no longer matches the live connection.
      expect(() =>
        session.sendToolResponse("1:call-1", { eligible: true }),
      ).toThrow("no longer active");

      socket.message(
        toolCallMessage("call-1", "prepare_booking", onDemandArgs),
      );
      expect(
        events.filter((event) => event.kind === "tool_proposal"),
      ).toHaveLength(1);

      // Reconnect clears the ask record (N3), so on_demand must ask again.
      unlockImmediateBooking(session, fresh, events, onDemandArgs, "call-2");
      fresh.message(toolCallMessage("call-2", "prepare_booking", onDemandArgs));
      const allProposals = events.filter(
        (event) => event.kind === "tool_proposal",
      );
      expect(allProposals).toHaveLength(2);
      const secondProposal = allProposals.at(-1)!;
      expect(secondProposal).toMatchObject({ callId: "2:call-2" });

      session.sendToolResponse("2:call-2", { eligible: false });
      expect(fresh.sent.at(-1)).toEqual({
        toolResponse: {
          functionResponses: [
            {
              id: "call-2",
              name: "prepare_booking",
              response: { eligible: false },
            },
          ],
        },
      });
    } finally {
      session.terminate();
    }
  });

  it("ignores a duplicated wire tool call id instead of proposing or executing it twice", async () => {
    const { session, sockets, events } = createGeminiSession();
    try {
      const socket = await connectAndReady(session, sockets);
      const call = {
        id: "dup-1",
        name: "present_confirmation",
        args: { proposal_ref: "prop-1" },
      };
      socket.message({ toolCall: { functionCalls: [call, call] } });
      expect(
        events
          .filter((event) => event.kind === "tool_proposal")
          .map((event) => event.callId),
      ).toEqual(["1:dup-1"]);
    } finally {
      session.terminate();
    }
  });

  it("rejects resubmitting a tool result for a call that already received one (submit-exactly-once)", async () => {
    const { session, sockets, events } = createGeminiSession();
    try {
      const socket = await connectAndReady(session, sockets);
      socket.message(
        toolCallMessage("once-1", "present_confirmation", {
          proposal_ref: "prop-1",
        }),
      );
      const proposal = events.find((event) => event.kind === "tool_proposal")!;
      session.submitToolResult(proposal.callId, {
        tool: "present_confirmation",
        outcome: "ok",
        data: {},
        correlation_ref: "corr-once-1",
      });
      expect(() =>
        session.sendToolResponse(proposal.callId, { status: "ok" }),
      ).toThrow("no longer active");
    } finally {
      session.terminate();
    }
  });

  it("rejects a tool result for a call cancelled by the provider mid-turn", async () => {
    const { session, sockets, events } = createGeminiSession();
    try {
      const socket = await connectAndReady(session, sockets);
      socket.message(
        toolCallMessage("cancelled-1", "present_confirmation", {
          proposal_ref: "prop-1",
        }),
      );
      const proposal = events.find((event) => event.kind === "tool_proposal")!;
      socket.message({ toolCallCancellation: { ids: ["cancelled-1"] } });
      expect(() =>
        session.sendToolResponse(proposal.callId, { status: "succeeded" }),
      ).toThrow("no longer active");
    } finally {
      session.terminate();
    }
  });

  it("keeps a pending tool call answerable across serverContent.turnComplete so async tool execution can reply with toolResponse, then retires it on subsequent turn completion", async () => {
    const { session, sockets, events } = createGeminiSession();
    try {
      const socket = await connectAndReady(session, sockets);
      socket.message(
        toolCallMessage("async-turn-1", "present_confirmation", {
          proposal_ref: "prop-1",
        }),
      );
      const firstProposal = events.find(
        (event) => event.kind === "tool_proposal",
      )!;
      // Gemini Live commonly emits turnComplete: true immediately after functionCalls
      // while waiting asynchronously for toolResponse.
      socket.message({ serverContent: { turnComplete: true } });

      session.sendToolResponse(firstProposal.callId, { status: "succeeded" });
      expect(socket.sent.at(-1)).toEqual({
        toolResponse: {
          functionResponses: [
            {
              id: "async-turn-1",
              name: "present_confirmation",
              response: { status: "succeeded" },
            },
          ],
        },
      });
      // Submit-exactly-once remains enforced after reply.
      expect(() =>
        session.sendToolResponse(firstProposal.callId, { status: "succeeded" }),
      ).toThrow("no longer active");

      // Unanswered tool call from Turn 1 becomes stale once a subsequent Turn 2 completes.
      socket.message(
        toolCallMessage("stale-turn-2", "present_confirmation", {
          proposal_ref: "prop-2",
        }),
      );
      const secondProposal = events
        .filter((event) => event.kind === "tool_proposal")
        .at(-1)!;
      socket.message({ serverContent: { turnComplete: true } });
      socket.message({ serverContent: { turnComplete: true } });
      expect(() =>
        session.sendToolResponse(secondProposal.callId, {
          status: "succeeded",
        }),
      ).toThrow("no longer active");
    } finally {
      session.terminate();
    }
  });

  it("emits voice_tool_proposal_invalid and replies once with fixed error toolResponse for invalid args, non-object args, and undeclared tools without executing them", async () => {
    const { session, sockets, events } = createGeminiSession();
    try {
      const socket = await connectAndReady(session, sockets);
      const sentCountBefore = socket.sent.length;
      socket.message({
        toolCall: {
          functionCalls: [
            {
              id: "bad-args-1",
              name: "resolve_location",
              args: { unexpected_key: "nope" },
            },
            {
              id: "malformed-non-object",
              name: "list_bookings",
              args: [],
            },
            {
              id: "undeclared-1",
              name: "create_booking_receipt",
              args: {},
            },
          ],
        },
      });

      expect(events.filter((event) => event.kind === "tool_proposal")).toEqual(
        [],
      );
      expect(events.filter((event) => event.kind === "error")).toHaveLength(3);
      expect(() =>
        session.sendToolResponse("1:bad-args-1", { ok: true }),
      ).toThrow("no longer active");
      expect(() =>
        session.sendToolResponse("1:malformed-non-object", { ok: true }),
      ).toThrow("no longer active");
      expect(() =>
        session.sendToolResponse("1:undeclared-1", { ok: true }),
      ).toThrow("no longer active");

      // Declared tools receive INVALID_TOOL_ARGUMENTS; undeclared tools receive
      // fixed UNKNOWN_TOOL feedback so Gemini Live does not wait in silence.
      // Only Gemini's wire `functionResponses[0].name` matches FunctionCall.name;
      // `response`, events, and logs never carry the unknown tool name or args.
      const toolResponses = socket.sent.slice(sentCountBefore);
      expect(toolResponses).toHaveLength(3);
      expect(toolResponses[0]).toMatchObject({
        toolResponse: {
          functionResponses: [
            {
              id: "bad-args-1",
              name: "resolve_location",
              response: {
                tool: "resolve_location",
                outcome: "invalid_input",
                error_code: "INVALID_TOOL_ARGUMENTS",
                retryable: true,
                data: {},
              },
            },
          ],
        },
      });
      expect(toolResponses[1]).toMatchObject({
        toolResponse: {
          functionResponses: [
            {
              id: "malformed-non-object",
              name: "list_bookings",
              response: {
                tool: "list_bookings",
                outcome: "invalid_input",
                error_code: "INVALID_TOOL_ARGUMENTS",
                retryable: true,
                data: {},
              },
            },
          ],
        },
      });
      expect(toolResponses[2]).toMatchObject({
        toolResponse: {
          functionResponses: [
            {
              id: "undeclared-1",
              name: "create_booking_receipt",
              response: {
                tool: "unknown",
                outcome: "invalid_input",
                error_code: "UNKNOWN_TOOL",
                retryable: false,
                data: {},
              },
            },
          ],
        },
      });
      const unknownResponse = (
        toolResponses[2] as {
          toolResponse: {
            functionResponses: [{ response: { error_message: string } }];
          };
        }
      ).toolResponse.functionResponses[0].response;
      for (const toolName of VOICE_AGENT_TOOL_NAMES) {
        expect(unknownResponse.error_message).toContain(toolName);
      }
      expect(JSON.stringify(unknownResponse)).not.toMatch(
        /create_booking_receipt|unexpected_key|nope/,
      );
    } finally {
      session.terminate();
    }
  });
});

describe("VCS-GEMINI-001: no fabricated provider capabilities", () => {
  it("rejects truncate() instead of fabricating a provider-timed output truncation Gemini Live does not expose", async () => {
    const { session, sockets } = createGeminiSession();
    try {
      await connectAndReady(session, sockets);
      // Called through the provider-neutral contract (as every real caller
      // does) rather than this concrete class's own narrower signature.
      const duplex: NativeAudioDuplexSession = session;
      await expect(duplex.truncate("item-1", 100)).rejects.toThrow(
        "no timed output truncation",
      );
    } finally {
      session.terminate();
    }
  });

  it("rejects requestResponse() and clearInput() instead of fabricating explicit-request/clear-buffer support Gemini Live's server VAD does not use", async () => {
    const { session, sockets } = createGeminiSession();
    try {
      await connectAndReady(session, sockets);
      expect(() => session.requestResponse()).toThrow(
        "voice activity detection",
      );
      expect(() => session.clearInput()).toThrow(
        "already received streamed input",
      );
    } finally {
      session.terminate();
    }
  });
});

describe("VCS-GEMINI-001: audio bridging smoke coverage shared with the registry-level tests", () => {
  it("bridges 16 kHz input / 24 kHz output around the fixed 8 kHz PBX leg and tracks one response per turn", async () => {
    const { session, sockets, events } = createGeminiSession();
    try {
      const socket = await connectAndReady(session, sockets);
      session.sendAudioFrame(Uint8Array.of(0xff, 0xff));
      session.commitInput();
      socket.message({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: Buffer.from(
                    Int16Array.of(600, 600, 600).buffer,
                  ).toString("base64"),
                },
              },
            ],
          },
          turnComplete: true,
        },
      });
      const audioOutput = events.find((event) => event.kind === "audio_output");
      expect(audioOutput).toMatchObject({
        sequence: 1,
        audio: pcm16ToMuLaw(Int16Array.of(600)),
      });
      expect(events.at(-1)).toMatchObject({
        kind: "response_terminal",
        status: "completed",
      });
    } finally {
      session.terminate();
    }
  });
});
