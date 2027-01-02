/**
 * VOICE-E2E-LIVE-PROVIDER-001-DEV-3: offline unit coverage for
 * `./native-tool-events.ts`. Every scenario below drives the real, already
 * merged `createNativeProviderProjection` (`../../../../apps/voice-media-
 * worker/src/providers/native-voice/native-provider-observation.ts`)
 * through its own `TransportFrameHook` signature with synthetic JSON frames
 * -- never a socket, never `process.env`, never a network call -- then
 * asserts what `./native-tool-events.ts` does with the resulting
 * `NativeProviderObservation` stream. This module and the file it tests had
 * zero existing automated coverage before this task.
 */
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import { readFileSync } from "node:fs";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { VOICE_AGENT_TOOL_NAMES } from "@drts/contracts";
import type { NativeProviderObservation } from "../../../../apps/voice-media-worker/src/providers/native-voice/native-provider-observation";
import {
  createNativeToolEvidenceCollector,
  createNativeToolEvidenceConnection,
  projectNativeToolEvidenceEvent,
  NativeToolEvidenceConflictError,
  type NativeToolEvidenceEvent,
} from "./native-tool-events";

// `./native-tool-events.ts` and every function it calls (the real
// `createNativeProviderProjection`) is pure, synchronous JSON-in/JSON-out
// logic. Guard the whole file against any network activity creeping in, the
// same way `./worker-profile.test.ts` guards its own offline contract.
let fetchGuard: ReturnType<typeof vi.spyOn>;
let socketGuard: ReturnType<typeof vi.spyOn>;
beforeAll(() => {
  const fail = () => {
    throw new Error("unexpected network activity in native-tool-events tests");
  };
  fetchGuard = vi.spyOn(globalThis, "fetch").mockImplementation(fail as never);
  socketGuard = vi
    .spyOn(Socket.prototype, "connect")
    .mockImplementation(fail as never);
});
afterEach(() => {
  expect(fetchGuard).not.toHaveBeenCalled();
  expect(socketGuard).not.toHaveBeenCalled();
});
afterAll(() => {
  fetchGuard.mockRestore();
  socketGuard.mockRestore();
});

function sha256(id: string): string {
  return createHash("sha256").update(id, "utf8").digest("hex");
}

function clockFrom(start = 0): () => number {
  let atMs = start;
  return () => (atMs += 1);
}

/** Returns each value in `values` in order, one per call; throws if called
 * more times than `values` has entries (a test bug, not a production path). */
function clockSequence(values: readonly number[]): () => number {
  let index = 0;
  return () => {
    const value = values[index];
    index += 1;
    if (value === undefined) {
      throw new Error(
        "clockSequence: exhausted -- test called the clock too many times",
      );
    }
    return value;
  };
}

/** Like `clockFrom`, but the `nth` call (1-indexed) throws instead of
 * returning a value, simulating the run clock itself failing rather than
 * merely returning an out-of-range `atMs`. */
function clockThrowingOnCall(nth: number, start = 0): () => number {
  let atMs = start;
  let call = 0;
  return () => {
    call += 1;
    if (call === nth)
      throw new Error("native-tool-events test: run clock failure");
    return (atMs += 1);
  };
}

/** Like `clockThrowingOnCall`, but throws the caller-supplied `value`
 * verbatim on the `nth` call, so a test can simulate a run clock throwing
 * something other than a well-behaved `Error` -- e.g. a value `String()`
 * itself cannot convert, or an `Error` carrying extra caller-supplied
 * fields that must not leak into evidence. */
function clockThrowingValueOnCall(
  nth: number,
  value: unknown,
  start = 0,
): () => number {
  let atMs = start;
  let call = 0;
  return () => {
    call += 1;
    if (call === nth) throw value;
    return (atMs += 1);
  };
}

// --- Pure `projectNativeToolEvidenceEvent` coverage ------------------------

describe("projectNativeToolEvidenceEvent", () => {
  const connection = sha256(randomUUID());

  it("maps arguments_complete to a tool_call event, verbatim identity", () => {
    const event = projectNativeToolEvidenceEvent(
      {
        provider: "openai",
        connection_sha256: connection,
        sequence: 1,
        event_type: "arguments_complete",
        call_id_sha256: sha256("call_1"),
        provider_turn_sha256: sha256("turn_1"),
        event_id_sha256: sha256("evt_1"),
        tool_name: "get_booking",
      },
      10,
    );
    expect(event).toStrictEqual({
      sessionIdHash: connection,
      kind: "tool_call",
      atMs: 10,
      toolCallIdHash: sha256("call_1"),
      toolName: "get_booking",
    });
    expect(Object.isFrozen(event)).toBe(true);
  });

  it("maps tool_result_sent to a tool_output event and drops toolName", () => {
    // Gemini's own `sent()` call can legitimately carry a `tool_name` (the
    // wire frame places it on the outbound item), but `validate.mjs`'s
    // `validateProvider` requires `Boolean(toolName) === (kind ===
    // "tool_call")`, so this module drops it regardless of provider.
    const event = projectNativeToolEvidenceEvent(
      {
        provider: "gemini_vertex",
        connection_sha256: connection,
        sequence: 2,
        event_type: "tool_result_sent",
        call_id_sha256: sha256("call_1"),
        tool_name: "get_booking",
      },
      11,
    );
    expect(event).toStrictEqual({
      sessionIdHash: connection,
      kind: "tool_output",
      atMs: 11,
      toolCallIdHash: sha256("call_1"),
    });
    expect("toolName" in (event as object)).toBe(false);
  });

  it("never emits responseIdHash, even though OpenAI observations carry provider_turn_sha256", () => {
    const event = projectNativeToolEvidenceEvent(
      {
        provider: "openai",
        connection_sha256: connection,
        sequence: 1,
        event_type: "arguments_complete",
        call_id_sha256: sha256("call_1"),
        provider_turn_sha256: sha256("turn_1"),
        tool_name: "get_booking",
      },
      5,
    );
    expect(event).not.toHaveProperty("responseIdHash");
  });

  const nonToolEventTypes = [
    "provider_connected",
    "provider_disconnected",
    "response_created",
    "response_done",
    "argument_delta",
    "response_create",
  ] as const;
  for (const event_type of nonToolEventTypes) {
    it(`returns null for ${event_type} (no providerEvent.kind exists at this granularity)`, () => {
      expect(
        projectNativeToolEvidenceEvent(
          {
            provider: "openai",
            connection_sha256: connection,
            sequence: 1,
            event_type,
          },
          0,
        ),
      ).toBeNull();
    });
  }

  it("never fabricates a call id or tool name when a malformed observation omits one", () => {
    expect(
      projectNativeToolEvidenceEvent(
        {
          provider: "openai",
          connection_sha256: connection,
          sequence: 1,
          event_type: "arguments_complete",
          tool_name: "get_booking",
          // call_id_sha256 omitted
        },
        0,
      ),
    ).toBeNull();
    expect(
      projectNativeToolEvidenceEvent(
        {
          provider: "openai",
          connection_sha256: connection,
          sequence: 1,
          event_type: "tool_result_sent",
          // call_id_sha256 omitted
        },
        0,
      ),
    ).toBeNull();
  });

  it.each([-1, 1.5, NaN, Infinity, -0])(
    "rejects an invalid atMs (%p) rather than silently accepting it",
    (atMs) => {
      expect(() =>
        projectNativeToolEvidenceEvent(
          {
            provider: "openai",
            connection_sha256: connection,
            sequence: 1,
            event_type: "arguments_complete",
            call_id_sha256: sha256("call_1"),
            tool_name: "get_booking",
          },
          atMs,
        ),
      ).toThrow(RangeError);
    },
  );

  it("throws NativeToolEvidenceConflictError when a tool_result_sent's wire tool name contradicts expectedToolName", () => {
    expect(() =>
      projectNativeToolEvidenceEvent(
        {
          provider: "gemini_vertex",
          connection_sha256: connection,
          sequence: 3,
          event_type: "tool_result_sent",
          call_id_sha256: sha256("call_1"),
          tool_name: "search_service_knowledge",
        },
        12,
        "resolve_location",
      ),
    ).toThrow(NativeToolEvidenceConflictError);
  });

  it("does not throw when a tool_result_sent's wire tool name matches expectedToolName", () => {
    const event = projectNativeToolEvidenceEvent(
      {
        provider: "gemini_vertex",
        connection_sha256: connection,
        sequence: 3,
        event_type: "tool_result_sent",
        call_id_sha256: sha256("call_1"),
        tool_name: "resolve_location",
      },
      12,
      "resolve_location",
    );
    expect(event).toStrictEqual({
      sessionIdHash: connection,
      kind: "tool_output",
      atMs: 12,
      toolCallIdHash: sha256("call_1"),
    });
  });

  it("does not throw when there is no expectedToolName to compare against", () => {
    expect(() =>
      projectNativeToolEvidenceEvent(
        {
          provider: "gemini_vertex",
          connection_sha256: connection,
          sequence: 3,
          event_type: "tool_result_sent",
          call_id_sha256: sha256("call_1"),
          tool_name: "search_service_knowledge",
        },
        12,
        // expectedToolName omitted -- e.g. no prior arguments_complete was
        // observed for this call id, or it was already ambiguous.
      ),
    ).not.toThrow();
  });
});

// --- End-to-end through the real createNativeProviderProjection -----------

function openaiConnection(clock: () => number) {
  const { hook, events, failures } = createNativeToolEvidenceConnection(
    "openai",
    clock,
  );
  hook("open");
  return {
    events,
    failures,
    created(responseId: string, eventId: string) {
      hook(
        "message",
        JSON.stringify({
          type: "response.created",
          event_id: eventId,
          response: { id: responseId },
        }),
      );
    },
    done(responseId: string, eventId: string) {
      hook(
        "message",
        JSON.stringify({
          type: "response.done",
          event_id: eventId,
          response: { id: responseId },
        }),
      );
    },
    delta(
      responseId: string,
      callId: string,
      eventId: string,
      itemId = "item_1",
    ) {
      hook(
        "message",
        JSON.stringify({
          type: "response.function_call_arguments.delta",
          event_id: eventId,
          response_id: responseId,
          call_id: callId,
          item_id: itemId,
          output_index: 0,
          delta: "{",
        }),
      );
    },
    argumentsComplete(
      responseId: string,
      callId: string,
      name: string,
      eventId: string,
      itemId = "item_1",
    ) {
      hook(
        "message",
        JSON.stringify({
          type: "response.function_call_arguments.done",
          event_id: eventId,
          response_id: responseId,
          call_id: callId,
          item_id: itemId,
          output_index: 0,
          name,
          arguments: "{}",
        }),
      );
    },
    toolResultSent(callId: string) {
      hook(
        "sent",
        JSON.stringify({
          type: "conversation.item.create",
          item: {
            type: "function_call_output",
            call_id: callId,
            output: '{"ok":true}',
          },
        }),
      );
    },
    close(phase: "close" | "error" = "close") {
      hook(phase);
    },
  };
}

function geminiConnection(clock: () => number) {
  const { hook, events, failures } = createNativeToolEvidenceConnection(
    "gemini_vertex",
    clock,
  );
  hook("open");
  return {
    events,
    failures,
    toolCall(callId: string, name: string) {
      hook(
        "message",
        JSON.stringify({
          toolCall: { functionCalls: [{ id: callId, name, args: {} }] },
        }),
      );
    },
    toolResultSent(callId: string, name: string) {
      hook(
        "sent",
        JSON.stringify({
          toolResponse: {
            functionResponses: [{ id: callId, name, response: { ok: true } }],
          },
        }),
      );
    },
    close(phase: "close" | "error" = "close") {
      hook(phase);
    },
  };
}

describe("createNativeToolEvidenceConnection (OpenAI, real correlation engine)", () => {
  it("projects a full argument-complete + result-sent turn in order", () => {
    const conn = openaiConnection(clockFrom());
    conn.created("resp_1", "evt_1");
    conn.delta("resp_1", "call_1", "evt_2");
    conn.argumentsComplete("resp_1", "call_1", "get_booking", "evt_3");
    conn.toolResultSent("call_1");
    conn.done("resp_1", "evt_4");
    conn.close();

    expect(conn.events).toStrictEqual([
      {
        sessionIdHash: expect.any(String),
        kind: "tool_call",
        atMs: expect.any(Number),
        toolCallIdHash: sha256("call_1"),
        toolName: "get_booking",
      },
      {
        sessionIdHash: expect.any(String),
        kind: "tool_output",
        atMs: expect.any(Number),
        toolCallIdHash: sha256("call_1"),
      },
    ]);
    // Same connection identity across both events of one turn.
    expect(conn.events[0]?.sessionIdHash).toBe(conn.events[1]?.sessionIdHash);
    // Argument deltas, response.created/.done, and the outbound
    // response.create control frame never surface at this granularity.
    expect(conn.events).toHaveLength(2);
  });

  it("preserves a missing-result tool_call with no fabricated tool_output", () => {
    const conn = openaiConnection(clockFrom());
    conn.created("resp_1", "evt_1");
    conn.argumentsComplete("resp_1", "call_1", "get_booking", "evt_2");
    conn.close(); // Connection drops before any result is sent.

    expect(conn.events).toStrictEqual([
      {
        sessionIdHash: expect.any(String),
        kind: "tool_call",
        atMs: expect.any(Number),
        toolCallIdHash: sha256("call_1"),
        toolName: "get_booking",
      },
    ]);
  });

  it("preserves an out-of-order result with no antecedent tool_call", () => {
    // The hook was attached mid-session, or a frame was dropped upstream:
    // the result for "call_1" arrives with no prior arguments_complete for
    // it. This module does not invent the missing tool_call to "balance"
    // the stream.
    const conn = openaiConnection(clockFrom());
    conn.toolResultSent("call_1");
    conn.close();

    expect(conn.events).toStrictEqual([
      {
        sessionIdHash: expect.any(String),
        kind: "tool_output",
        atMs: expect.any(Number),
        toolCallIdHash: sha256("call_1"),
      },
    ]);
  });

  it("preserves a duplicate wire event rather than deduplicating it", () => {
    const conn = openaiConnection(clockFrom());
    conn.created("resp_1", "evt_1");
    conn.argumentsComplete("resp_1", "call_1", "get_booking", "evt_2");
    // The provider (or a retried frame) emits the identical completion a
    // second time. createNativeProviderProjection's own contract says this
    // must not be collapsed into one execution.
    conn.argumentsComplete("resp_1", "call_1", "get_booking", "evt_3");
    conn.close();

    const toolCalls = conn.events.filter((e) => e.kind === "tool_call");
    expect(toolCalls).toHaveLength(2);
    // Identical content, but two distinct moments in the stream -- this
    // module never collapses a duplicate wire event into one occurrence.
    expect(toolCalls[0]?.toolName).toBe(toolCalls[1]?.toolName);
    expect(toolCalls[0]?.toolCallIdHash).toBe(toolCalls[1]?.toolCallIdHash);
    expect(toolCalls[0]?.sessionIdHash).toBe(toolCalls[1]?.sessionIdHash);
    expect(toolCalls[0]?.atMs).toBeLessThan(toolCalls[1]?.atMs as number);
    // A consumer joining this pair by (sessionIdHash, toolCallIdHash) would
    // correctly see it as `duplicate_or_unprompted_provider_tool`, not a
    // deduplicated single call.
    expect(
      new Set(toolCalls.map((e) => `${e.sessionIdHash}/${e.toolCallIdHash}`))
        .size,
    ).toBe(1);
    // A plain repeated wire event with the same tool name both times is not
    // a collection failure -- only a genuinely conflicting name is.
    expect(conn.failures).toHaveLength(0);
  });

  it("preserves an ambiguous reused call id as two conflicting tool_call events", () => {
    // Same wire call_id, two different response turns and tool names. The
    // real projection can no longer safely attribute a later result to
    // either turn (its own `calls.set(id, null)` comment), but it still
    // emits both arguments_complete events faithfully.
    const conn = openaiConnection(clockFrom());
    conn.created("resp_1", "evt_1");
    conn.argumentsComplete("resp_1", "call_1", "get_booking", "evt_2");
    conn.created("resp_2", "evt_3");
    conn.argumentsComplete(
      "resp_2",
      "call_1",
      "search_service_knowledge",
      "evt_4",
    );
    conn.toolResultSent("call_1");
    conn.close();

    const toolCalls = conn.events.filter((e) => e.kind === "tool_call");
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0]?.toolName).toBe("get_booking");
    expect(toolCalls[1]?.toolName).toBe("search_service_knowledge");
    // Same correlation key, disagreeing content -- the anomaly a full-
    // timeline consumer must reject, not silently accept one version of.
    expect(toolCalls[0]?.toolCallIdHash).toBe(toolCalls[1]?.toolCallIdHash);
    expect(toolCalls[0]?.sessionIdHash).toBe(toolCalls[1]?.sessionIdHash);
    const toolOutputs = conn.events.filter((e) => e.kind === "tool_output");
    expect(toolOutputs).toHaveLength(1);
    expect(toolOutputs[0]).not.toHaveProperty("toolName");
  });

  it("stops observing once disconnected and never fabricates post-close events", () => {
    const conn = openaiConnection(clockFrom());
    conn.created("resp_1", "evt_1");
    conn.argumentsComplete("resp_1", "call_1", "get_booking", "evt_2");
    conn.close("error");
    const countAfterClose = conn.events.length;
    // Frames arriving after close/error must not produce further events;
    // the real projection latches `closed` and drops everything.
    conn.toolResultSent("call_1");
    conn.argumentsComplete("resp_1", "call_2", "get_booking", "evt_3");
    expect(conn.events).toHaveLength(countAfterClose);
  });

  it("keeps two connections' identical raw call ids distinguishable only by sessionIdHash", () => {
    // Cross-connection: the same raw wire call_id string hashes to the same
    // toolCallIdHash regardless of connection, so toolCallIdHash alone
    // cannot be the correlation key -- only (sessionIdHash, toolCallIdHash)
    // together identify one turn, matching validate.mjs's own `turnId`.
    const first = openaiConnection(clockFrom());
    first.created("resp_1", "evt_1");
    first.argumentsComplete("resp_1", "call_1", "get_booking", "evt_2");
    first.close();

    const second = openaiConnection(clockFrom());
    second.created("resp_1", "evt_1");
    second.argumentsComplete(
      "resp_1",
      "call_1",
      "search_service_knowledge",
      "evt_2",
    );
    second.close();

    const [a] = first.events;
    const [b] = second.events;
    expect(a?.toolCallIdHash).toBe(b?.toolCallIdHash);
    expect(a?.sessionIdHash).not.toBe(b?.sessionIdHash);
  });
});

describe("createNativeToolEvidenceConnection (Gemini, real correlation engine)", () => {
  it("projects a tool call/result turn and drops the wire-carried tool name from the result", () => {
    const conn = geminiConnection(clockFrom());
    conn.toolCall("tc_1", "get_booking");
    conn.toolResultSent("tc_1", "get_booking");
    conn.close();

    expect(conn.events).toStrictEqual([
      {
        sessionIdHash: expect.any(String),
        kind: "tool_call",
        atMs: expect.any(Number),
        toolCallIdHash: sha256("tc_1"),
        toolName: "get_booking",
      },
      {
        sessionIdHash: expect.any(String),
        kind: "tool_output",
        atMs: expect.any(Number),
        toolCallIdHash: sha256("tc_1"),
      },
    ]);
    // A matching wire-carried result name is not a conflict.
    expect(conn.failures).toHaveLength(0);
  });

  it("records a collection failure instead of silently losing a duplicate arguments_complete when the run clock returns an invalid atMs", () => {
    // Exact reproduction from the R1 review finding: open, the identical
    // toolCall wire frame observed twice (a duplicate, not two distinct
    // calls), the matching toolResponse, close -- 5 observations total, so
    // the clock is called exactly 5 times. Before this fix, the second
    // arguments_complete's invalid atMs (-1) threw past this module's own
    // callback and was silently absorbed by
    // native-provider-observation.ts's inbound-frame try/catch (meant only
    // for malformed JSON): `events` ended up with only one tool_call and
    // one tool_output, with nothing in the output distinguishing that from
    // a connection that only ever sent the call once.
    const conn = geminiConnection(clockSequence([0, 11, -1, 14, 15]));
    conn.toolCall("wire", "get_booking");
    conn.toolCall("wire", "get_booking");
    conn.toolResultSent("wire", "get_booking");
    conn.close();

    const toolCalls = conn.events.filter((e) => e.kind === "tool_call");
    expect(toolCalls).toHaveLength(1);
    expect(conn.failures).toHaveLength(1);
    expect(conn.failures[0]?.reason).toBe("invalid_run_clock_timestamp");
    expect(conn.failures[0]?.observation.event_type).toBe("arguments_complete");
    // The failure record carries only the fixed reason and the original
    // (already de-identified) observation -- never the thrown value itself.
    expect(conn.failures[0]).not.toHaveProperty("error");
  });

  it("records a collection failure instead of silently losing a duplicate arguments_complete when the run clock itself throws", () => {
    // Same reproduction, except the run clock throws on its 3rd call
    // (connected, 1st arguments_complete, 2nd arguments_complete) instead
    // of merely returning an out-of-range atMs.
    const conn = geminiConnection(clockThrowingOnCall(3));
    conn.toolCall("wire", "get_booking");
    conn.toolCall("wire", "get_booking");
    conn.toolResultSent("wire", "get_booking");
    conn.close();

    const toolCalls = conn.events.filter((e) => e.kind === "tool_call");
    expect(toolCalls).toHaveLength(1);
    expect(conn.failures).toHaveLength(1);
    expect(conn.failures[0]?.reason).toBe("run_clock_threw");
  });

  it("records a collection failure instead of crashing past its own boundary when the run clock throws a value String() itself cannot convert", () => {
    // Exact minimal reproduction from the second review round's R1 finding:
    // the prior fix's own catch did `error instanceof Error ? error : new
    // Error(String(error))`, and `String(Object.create(null))` itself
    // throws TypeError (no `Symbol.toPrimitive`/`valueOf`/`toString` on a
    // null-prototype object) -- so that catch block threw a *second*,
    // unrelated exception, which escaped this module's own callback
    // boundary and was silently absorbed by one of the two outer,
    // unrelated try/catch layers this module's own doc describes
    // (native-provider-observation.ts's inbound-frame handler, or
    // hosted-native-websocket.ts's observeConnection). Same 5-observation
    // sequence as the two regressions above (open, duplicate toolCall x2,
    // toolResultSent, close); the run clock throws on its 3rd call.
    const conn = geminiConnection(
      clockThrowingValueOnCall(3, Object.create(null)),
    );
    expect(() => {
      conn.toolCall("wire", "get_booking");
      conn.toolCall("wire", "get_booking");
      conn.toolResultSent("wire", "get_booking");
      conn.close();
    }).not.toThrow();

    const toolCalls = conn.events.filter((e) => e.kind === "tool_call");
    expect(toolCalls).toHaveLength(1);
    expect(conn.failures).toHaveLength(1);
    expect(conn.failures[0]?.reason).toBe("run_clock_threw");
    expect(conn.failures[0]?.observation.event_type).toBe("arguments_complete");
  });

  it("never repeats a thrown Error's own message or extra fields into failures, even when it carries caller-supplied content", () => {
    // R3 (acceptance 4): a buggy or hostile run clock could throw an Error
    // carrying arbitrary extra properties -- e.g. a transcript fragment
    // attached by whatever upstream code constructed it. Storing that Error
    // verbatim (as the second review round's fix did) would let
    // `JSON.stringify(collector.failures)` leak it straight into evidence,
    // even though `observation` itself stays de-identified. The fixed
    // `reason` classification must never repeat any of that content.
    const conn = geminiConnection(
      clockThrowingValueOnCall(
        3,
        Object.assign(new Error("SYNTHETIC_DIAGNOSTIC_MARKER"), {
          transcript: "SYNTHETIC_TRANSCRIPT_MARKER",
        }),
      ),
    );
    conn.toolCall("wire", "get_booking");
    conn.toolCall("wire", "get_booking");
    conn.toolResultSent("wire", "get_booking");
    conn.close();

    expect(conn.failures).toHaveLength(1);
    expect(conn.failures[0]?.reason).toBe("run_clock_threw");
    expect(conn.failures[0]?.observation.event_type).toBe("arguments_complete");
    // `Error.message` is non-enumerable by default, so JSON.stringify of a
    // retained Error would not surface it regardless of whether the failure
    // record still carried one -- the JSON check below only proves the
    // `transcript` field (own, enumerable, attached via Object.assign) isn't
    // leaked. Only a direct property assertion proves no `error` field (and
    // therefore no in-memory reference to the thrown Error, message or not)
    // survives into the failure record at all.
    expect(conn.failures[0]).not.toHaveProperty("error");
    const serialized = JSON.stringify(conn.failures);
    expect(serialized).not.toContain("SYNTHETIC_DIAGNOSTIC_MARKER");
    expect(serialized).not.toContain("SYNTHETIC_TRANSCRIPT_MARKER");
  });

  it("records a collection failure instead of writing a conflicting wire tool name onto tool_output", () => {
    // R2 review finding: a single, unambiguous arguments_complete recorded
    // "resolve_location" for this call id on this connection, but the
    // outbound toolResponse's own wire frame names "search_service_knowledge"
    // for the same id -- a contradiction the original code silently
    // ignored by unconditionally dropping tool_result_sent's tool_name.
    const conn = geminiConnection(clockFrom());
    conn.toolCall("wire", "resolve_location");
    conn.toolResultSent("wire", "search_service_knowledge");
    conn.close();

    expect(conn.events).toStrictEqual([
      {
        sessionIdHash: expect.any(String),
        kind: "tool_call",
        atMs: expect.any(Number),
        toolCallIdHash: sha256("wire"),
        toolName: "resolve_location",
      },
    ]);
    // Never deleted: the conflicting observation is preserved in failures,
    // not silently skipped and not merged into a second ledger.
    expect(conn.failures).toHaveLength(1);
    expect(conn.failures[0]?.reason).toBe("tool_name_conflict");
    expect(conn.failures[0]?.observation.event_type).toBe("tool_result_sent");
    expect(conn.failures[0]?.observation.call_id_sha256).toBe(sha256("wire"));
  });
});

describe("createNativeToolEvidenceCollector: tool-name cross-check is scoped per connection", () => {
  it("does not let two different connections' identical raw call ids contaminate each other's recorded tool name", () => {
    // The same raw wire call_id hashes to the same toolCallIdHash
    // regardless of connection (see the sessionIdHash-only test above), so
    // a collector shared across every connection one process observes
    // (as native-tool-events.ts's own module doc recommends for
    // subscribeNativeProviderObservation, which is itself process-wide)
    // must key its tool-name memory by (sessionIdHash, toolCallIdHash),
    // never by toolCallIdHash alone -- otherwise an unrelated connection's
    // own, internally-consistent call would be misread as a conflict.
    const collector = createNativeToolEvidenceCollector();
    const callId = sha256("wire");

    const connectionA = sha256("connection-a");
    const connectionB = sha256("connection-b");

    const observation = (
      overrides: Partial<NativeProviderObservation> &
        Pick<
          NativeProviderObservation,
          "connection_sha256" | "sequence" | "event_type"
        >,
    ): NativeProviderObservation =>
      Object.freeze({ provider: "gemini_vertex", ...overrides });

    collector.observe(
      observation({
        connection_sha256: connectionA,
        sequence: 1,
        event_type: "arguments_complete",
        call_id_sha256: callId,
        tool_name: "resolve_location",
      }),
      () => 1,
    );
    collector.observe(
      observation({
        connection_sha256: connectionB,
        sequence: 1,
        event_type: "arguments_complete",
        call_id_sha256: callId,
        tool_name: "search_service_knowledge",
      }),
      () => 2,
    );
    // Connection A's own result, carrying its own (matching) name.
    collector.observe(
      observation({
        connection_sha256: connectionA,
        sequence: 2,
        event_type: "tool_result_sent",
        call_id_sha256: callId,
        tool_name: "resolve_location",
      }),
      () => 3,
    );
    // Connection B's own result, carrying its own (matching) name.
    collector.observe(
      observation({
        connection_sha256: connectionB,
        sequence: 2,
        event_type: "tool_result_sent",
        call_id_sha256: callId,
        tool_name: "search_service_knowledge",
      }),
      () => 4,
    );

    expect(collector.failures).toHaveLength(0);
    expect(collector.events).toHaveLength(4);
    const outputs = collector.events.filter((e) => e.kind === "tool_output");
    expect(outputs.map((e) => e.sessionIdHash).sort()).toStrictEqual(
      [connectionA, connectionB].sort(),
    );
  });
});

// --- Shape conformance against the real evidence v2 contract ---------------
//
// `format.mjs` is deliberately plain JavaScript (see its own module doc) so
// the root TS project's `allowJs: false` stays untouched; use the same
// opaque-specifier dynamic-import pattern `./worker-profile.ts` already uses
// for `./preflight.mjs`, instead of re-declaring any of its shape.

const FORMAT_MODULE_PATH = "../evidence/format.mjs";

interface EvidenceFormatModule {
  observedShape(value: unknown, path: string): void;
  artifactRef(sha256: string): { sha256: string; uri: string };
}

async function loadEvidenceFormat(): Promise<EvidenceFormatModule> {
  return (await import(FORMAT_MODULE_PATH)) as unknown as EvidenceFormatModule;
}

describe("conformance with tests/e2e/voice-audio/evidence/format.mjs", () => {
  it("passes the real observedShape validator for a full generated event stream", async () => {
    const { observedShape, artifactRef } = await loadEvidenceFormat();

    const openai = openaiConnection(clockFrom(100));
    openai.created("resp_1", "evt_1");
    openai.argumentsComplete("resp_1", "call_1", "get_booking", "evt_2");
    openai.toolResultSent("call_1");
    openai.done("resp_1", "evt_3");
    openai.close();

    const gemini = geminiConnection(clockFrom(100));
    gemini.toolCall("tc_1", "search_service_knowledge");
    gemini.toolResultSent("tc_1", "search_service_knowledge");
    gemini.close();

    const events: NativeToolEvidenceEvent[] = [
      ...openai.events,
      ...gemini.events,
    ]
      .slice()
      .sort((a, b) => a.atMs - b.atMs);
    expect(events.length).toBeGreaterThan(0);

    // `observedShape`'s second argument group is entirely optional, so
    // supplying only `provider` here validates exactly -- and only --
    // `format.mjs`'s real `providerEvent` shape for each generated event,
    // with no other section's required fields pulled in.
    const digest = sha256(randomUUID());
    expect(() =>
      observedShape(
        {
          provider: {
            workerSessionIdHash: sha256(randomUUID()),
            mode: "native_live",
            provider: "openai_realtime",
            model: "gpt-realtime",
            region: "us-central1",
            protocol: "ga",
            fallback: false,
            events,
            timeline: artifactRef(digest),
          },
        },
        "observed",
      ),
    ).not.toThrow();
  });
});

// --- The two tool-name identity sources this module does not reconcile ----

describe("VOICE_AGENT_TOOL_NAMES vs. the 86-case fixture's expected_tools union", () => {
  it("preserves all 19 frozen fixture tools, adds only contact_driver, and format.mjs accepts all 20", () => {
    const { toolName } = createRequire(import.meta.url)(
      "../evidence/format.mjs",
    ) as { toolName: (value: unknown, path: string) => void };
    const fixtureBytes = readFileSync(
      new URL(
        "../../../fixtures/voice-customer-service/cases-86.json",
        import.meta.url,
      ),
    );
    const cases = JSON.parse(fixtureBytes.toString("utf8")).cases as Array<{
      reproducible_inputs: { expected_tools: string[] };
    }>;
    const fromFixture = new Set(
      cases.flatMap((entry) => entry.reproducible_inputs.expected_tools),
    );
    const fromContracts = new Set(VOICE_AGENT_TOOL_NAMES);

    for (const name of fromFixture) {
      expect(
        fromContracts.has(name as (typeof VOICE_AGENT_TOOL_NAMES)[number]),
      ).toBe(true);
    }
    const additions = [...fromContracts].filter(
      (name) => !fromFixture.has(name),
    );
    expect(additions).toStrictEqual(["contact_driver"]);

    for (const name of fromContracts) {
      expect(() => toolName(name, "toolName")).not.toThrow();
    }
  });
});
