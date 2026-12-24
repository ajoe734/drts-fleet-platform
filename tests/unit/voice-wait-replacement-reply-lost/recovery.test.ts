/**
 * DEV-FIX-DE2148FBDF2213B8, for VOICE-CONFIRM-REPEAT-AFTER-COMMIT-20261224.
 *
 * The caller waits for a human and agrees to a callback that replaces the
 * wait. The API stores both, but the reply is lost. The worker used to stop
 * the AI dialogue at its next look at the session, so the caller never heard
 * the result.
 *
 * Formal bridge, route, Gemini session, recovery, executor and API services.
 * Doubles: the provider socket, Asterisk, the HTTP boundary and the SQL
 * transport. The integration test of the same name uses real PostgreSQL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  VoiceAgentToolCall,
  VoiceDialogueSnapshotContent,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import { createCallbackFixture } from "../voice-r03-callback-recipient-20261210/callback-fixture";
import {
  heard,
  judged,
  settle,
  startCall,
  turnComplete,
  useCallClock,
  type Api,
  type Call,
  type ToolRequest,
} from "../voice-silent-call-guard-20261224/harness";

const SID = "voice";
type Result = VoiceToolExecutionResult;
type Data = Record<string, unknown>;

let call: Call | undefined;
beforeEach(() => useCallClock());
afterEach(() => {
  call?.close();
  call = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** What happens to the confirm. All but `undelivered` store the callback. */
type Loss =
  /** The provider connection closes before the reply arrives. */
  | "disconnected"
  /** The HTTP reply is lost. */
  | "dropped"
  /** The caller speaks before the reply arrives. */
  | "overtaken"
  /** The worker's own deadline for the request passes. */
  | "timed out"
  /** A retry below the worker brings the receipt of a repeated request. */
  | "repeated"
  /** Not lost, but it takes a second. */
  | "late";

async function backend() {
  const h = await createCallbackFixture({
    callId: "call",
    inputEpoch: 0,
    claims: {
      iss: "drts_voice_capability_issuer",
      aud: "voice-tool-gateway",
      exp: Math.floor(Date.now() / 1000) + 3600,
      servicePrincipalId: "voice-worker",
      voiceSessionId: SID,
      resourceScopeId: "scope",
      routeProfileVersion: 1,
      leaseEpoch: 1,
      scopes: ["session_execute", "handoff_request", "order_read_bound"],
    },
  });
  const state = {
    requests: [] as ToolRequest[],
    results: [] as Result[],
    scopes: [] as string[][],
    writes: [] as VoiceDialogueSnapshotContent[],
    snapshot: null as Data | null,
    /** Set to lose the reply to the next confirm. */
    loss: undefined as Loss | undefined,
    /** False: that confirm never reaches the API. */
    delivered: true,
    /** How long the API needs to store it. */
    storesAfter: 0,
    lost: 0,
    stored: 0,
    /** How long the API needs to answer anything but that confirm. */
    latency: 0,
    /** Edits what the worker reads. */
    readSession: undefined as ((session: Data) => void) | undefined,
    readTool: undefined as
      | ((call: VoiceAgentToolCall, result: Result) => void)
      | undefined,
  };
  const arrive = async (signal?: AbortSignal) => {
    if (state.latency)
      await new Promise((resolve) => setTimeout(resolve, state.latency));
    signal?.throwIfAborted();
  };
  const session = async () => {
    const record = (await h.repository.findSessionById(SID))!;
    state.readSession?.(record as unknown as Data);
    return { session: record };
  };
  const save = (content: VoiceDialogueSnapshotContent, more: Data = {}) => {
    state.snapshot = {
      voiceSessionId: SID,
      snapshotId: `snapshot_${state.writes.length}`,
      sessionVersion: h.session.session_version,
      inputEpoch: 0,
      mediaEpoch: 0,
      turnId: "turn",
      createdAt: new Date().toISOString(),
      retentionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      content,
      ...more,
    };
    return state.snapshot;
  };
  const conflict = (version: number) => {
    if (version !== h.session.session_version) throw new Error("409");
  };
  const api = {
    getSession: async (_sid: string, signal?: AbortSignal) => {
      await arrive(signal);
      return session();
    },
    issueCapability: async (
      { scopes }: { scopes: string[] },
      signal?: AbortSignal,
    ) => {
      await arrive(signal);
      state.scopes.push(scopes);
      return { token: "synthetic" };
    },
    getDialogueSnapshotRestoration: async () => ({
      ...(await session()),
      snapshot: state.snapshot,
    }),
    resolveInput: async (
      _sid: string,
      _token: string,
      command: { expectedSessionVersion: number },
    ) => {
      conflict(command.expectedSessionVersion);
      h.session.session_version++;
      return session();
    },
    persistDialogueSnapshot: async (
      _sid: string,
      _token: string,
      command: {
        expectedSessionVersion: number;
        turnId: string;
        content: VoiceDialogueSnapshotContent;
      },
    ) => {
      conflict(command.expectedSessionVersion);
      state.writes.push(command.content);
      const { turnId } = command;
      return { snapshot: save(command.content, { turnId }), deduped: false };
    },
    markConfirmationReadbackCompleted: async (
      _sid: string,
      _token: string,
      confirmationId: string,
      playback: { playbackSequence: number; playbackGeneration: number },
    ) => ({
      confirmationId,
      ...playback,
      armed: await h.confirmationService.markProposalReadbackCompleted({
        voiceSessionId: SID,
        confirmationId,
        ...playback,
      }),
    }),
    executeToolCall: async (
      _sid: string,
      _token: string,
      request: {
        toolCall: VoiceAgentToolCall;
        trustedContext: ToolRequest["context"];
      },
      signal: AbortSignal,
    ) => {
      signal.throwIfAborted();
      const { toolCall, trustedContext: context } = request;
      state.requests.push({ at: Date.now(), toolCall, context });
      const execute = async () => {
        const result = await h.ports.executeToolCall(
          toolCall,
          h.ctx(context.executionRef, context),
        );
        state.results.push(result);
        return result;
      };
      const loss =
        toolCall.name === "respond_to_confirmation" ? state.loss : undefined;
      if (!loss) {
        await arrive(signal);
        const result = structuredClone(await execute());
        state.readTool?.(toolCall, result);
        return result;
      }
      state.loss = undefined;
      const store = async () => {
        if (!state.delivered) return;
        const result = await execute();
        expect(result).toMatchObject({
          outcome: "ok",
          data: { receipt_status: "succeeded" },
        });
        state.stored++;
        return result;
      };
      const result = state.storesAfter
        ? void setTimeout(store, state.storesAfter)
        : await store();
      state.lost++;
      if (loss === "repeated") return execute();
      if (loss === "late") {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return structuredClone(result!);
      }
      if (loss === "disconnected") call!.main.close();
      if (loss === "dropped") throw new Error("socket hang up");
      return new Promise<never>((_, reject) => {
        const abort = () => reject(signal.reason as Error);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    },
  };
  return { h, api: api as unknown as Api, state, save };
}

/** The caller waits for a human, and has heard the summary of a callback. */
async function waiting({
  replaces = true,
  task = false,
}: { replaces?: boolean; task?: boolean } = {}) {
  const { h, api, state, save } = await backend();
  if (task)
    save({
      draftVersion: 1,
      confirmationId: null,
      slots: {},
      slotHistory: [],
      addressRepairs: { pickup: 0, dropoff: 0 },
      addressHistory: [],
      handoff: null,
      conversationMode: "active",
      activeTaskRef: "trip",
      tasks: [{ taskRef: "trip", kind: "booking", status: "collecting" }],
    } as unknown as VoiceDialogueSnapshotContent);
  const line = (call = await startCall(api, { sessionId: SID }));
  line.model = "mute";
  const outputs = (name: string): Result[] =>
    line.wires.flatMap((wire) =>
      wire.sent.flatMap((frame) =>
        ((frame.toolResponse?.functionResponses ?? []) as Data[]).flatMap(
          (reply) => (reply.name === name ? [reply.response as Result] : []),
        ),
      ),
    );
  /** A tool call of the main model, and what it is told. */
  async function tool(name: string, args: object) {
    const count = outputs(name).length;
    line.tool(name, args);
    for (let i = 0; i < 100 && outputs(name).length === count; i++)
      await line.caller(20);
    return outputs(name)[count];
  }
  const contact_ref = await h.verify();
  const queued = await tool("request_handoff", {
    initiated_by: "customer_request",
    reason_summary: "agent",
    customer_goal: "booking",
  });
  const queue = String(queued!.data.handoff_ref);
  expect(h.session.conversation_mode).toBe("handoff_wait");
  const callback = {
    contact_ref,
    callback_window: "今天稍後",
    pending_goal: "請專員回撥",
    ...(replaces ? { replace_handoff_ref: queue } : {}),
  };
  const prepared = (await tool("prepare_callback", callback))!;
  expect(prepared.outcome).toBe("ok");
  const { proposal_ref, operation_ref, task_ref } = prepared.data;
  line.tool("present_confirmation", { proposal_ref });
  await line.caller(4_000);
  expect(line.readbacks()).toEqual(["completed"]);

  const before = state.scopes.length;
  const f = {
    h,
    state,
    line,
    tool,
    queue,
    callback,
    operation: String(operation_ref),
    task: String(task_ref),
    proposal: String(proposal_ref),
    async say(decision: "confirm" | "unclear", text: string) {
      const wire = await line.answer();
      expect(wire, "isolated judgment").toBeDefined();
      wire!.message(judged(decision, String(proposal_ref)));
      wire!.message(heard(text, true));
      wire!.message(turnComplete);
      await settle();
    },
    /** The caller agrees, and the reply never arrives. */
    async agree(loss: Loss) {
      state.loss = loss;
      await f.say("confirm", "好");
      for (let i = 0; i < 100 && !state.lost; i++) await line.caller(20);
      expect(state.lost).toBe(1);
      if (loss === "late") return;
      if (loss === "overtaken") await line.caller(300, 2_000);
      if (loss === "timed out") await line.caller(10_000);
      await line.caller(2_000);
    },
    async reconnect() {
      await line.connect();
      await line.caller(200);
    },
    status: () =>
      tool("get_operation_status", { operation_ref: String(operation_ref) }),
    /** Tasks in the dialogue given to the new connection. */
    restored: () =>
      line.main.sent.flatMap((frame) => {
        const text = String(frame.clientContent?.turns?.[0]?.parts?.[0]?.text);
        const [, json] = text.split("[APPLICATION_EVENT:dialogue_restored] ");
        return json ? (JSON.parse(json).tasks as Data[]) : [];
      }),
    /** Not the lookups of a stored receipt, which can store nothing. */
    confirms: () =>
      state.requests.filter(
        ({ toolCall }) =>
          toolCall.name === "respond_to_confirmation" &&
          toolCall.args.decision === "confirm",
      ),
    /** What the model is told of the caller's last answer. */
    answered: () =>
      line.main.sent
        .map((frame) => {
          const text = String(
            frame.clientContent?.turns?.[0]?.parts?.[0]?.text,
          );
          return text.split("[CONFIRMATION_RESULT] ")[1];
        })
        .filter((json) => json !== undefined)
        .map((json) => JSON.parse(json) as Result)
        .at(-1),
    /** What the worker asked the API for on its own. */
    reads: () =>
      state.requests
        .filter(({ context }) => context.providerCallId.startsWith("recovery_"))
        .map(({ toolCall }) => toolCall),
    /** The number in the reply that was lost. */
    callbackRef: () =>
      state.results.find((r) => r.data.callback_ref)!.data.callback_ref,
    scopesSince: () => state.scopes.slice(before),
    /** The AI dialogue is over. Only the queue can answer this caller now. */
    expectStopped() {
      expect(line.main.closed).toBe(true);
      expect(line.route()?.isConnected() ?? false).toBe(false);
      expect(f.restored()).toEqual([]);
      expect(state.writes).toEqual([]);
      expect(f.confirms()).toHaveLength(1);
    },
    /** One callback, and the queue left once. */
    expectStoredOnce() {
      expect(h.tasks).toHaveLength(1);
      expect(state.stored).toBe(1);
      expect(
        state.results.filter((r) => r.data.replaced_handoff_ref === queue),
      ).toHaveLength(1);
      expect(f.confirms()).toHaveLength(1);
      expect(state.requests.map(({ toolCall }) => toolCall.name)).not.toContain(
        "cancel_handoff",
      );
      expect(h.session).toMatchObject({
        conversation_mode: "active",
        dialog_state: "collecting",
        control_owner: "ai",
      });
    },
  };
  return f;
}

const succeeded = (f: Awaited<ReturnType<typeof waiting>>) => ({
  task_ref: f.task,
  kind: "callback",
  operation_ref: f.operation,
  status: "succeeded",
  resource_ref: f.callbackRef(),
  revalidation_required: false,
});
/** The first time after the reply was lost. */
const registered = (f: Awaited<ReturnType<typeof waiting>>) => ({
  ...succeeded(f),
  receipt_instruction: expect.stringContaining("這筆專人回電已經登記"),
});
const savedCallback = (f: Awaited<ReturnType<typeof waiting>>) => ({
  taskRef: f.task,
  kind: "callback",
  status: "succeeded",
  operationRef: f.operation,
  activeProposalRef: null,
  resourceRefs: [f.callbackRef()],
});

describe("the provider connection closes before the reply", () => {
  it.each([false, true])(
    "resumes with the stored callback (another task saved: %s)",
    async (task) => {
      const f = await waiting({ task });
      await f.agree("disconnected");
      expect(f.reads()).toEqual([
        {
          name: "get_operation_status",
          args: { operation_ref: f.operation },
        },
        { name: "get_handoff_status", args: { handoff_ref: f.queue } },
      ]);
      await f.reconnect();
      expect(f.line.route()!.isConnected()).toBe(true);
      expect(f.restored()).toHaveLength(task ? 2 : 1);
      expect(f.restored()).toContainEqual(registered(f));
      expect(f.line.spoken()).toContain("CONNECTION_RESTORED");
      expect(f.state.writes).toHaveLength(1);
      expect(f.state.writes[0]!.tasks).toContainEqual(savedCallback(f));
      f.expectStoredOnce();
      // The dialogue goes on, also through another lost connection.
      expect(await f.status()).toMatchObject({
        outcome: "ok",
        data: { status: "succeeded" },
      });
      f.line.main.close();
      await f.line.caller(1_000);
      await f.reconnect();
      expect(f.restored()).toContainEqual(succeeded(f));
      expect(f.reads().slice(2)).not.toContainEqual(
        expect.objectContaining({ name: "get_handoff_status" }),
      );
      f.expectStoredOnce();
    },
  );

  it("waits for a confirm that is still being stored", async () => {
    const f = await waiting();
    f.state.storesAfter = 600;
    await f.agree("disconnected");
    await f.reconnect();
    expect(f.restored()).toEqual([registered(f)]);
    f.expectStoredOnce();
  });

  it("stops if the callback was not stored", async () => {
    const f = await waiting();
    f.state.delivered = false;
    await f.agree("disconnected");
    f.expectStopped();
    expect(f.h.tasks).toHaveLength(0);
    expect(f.h.session.conversation_mode).toBe("handoff_wait");
    // No proof was asked for while the wait goes on.
    expect(f.reads()).toEqual([]);
  });

  it("stops if the callback was stored beside the wait", async () => {
    const f = await waiting({ replaces: false });
    await f.agree("disconnected");
    f.expectStopped();
    expect(f.h.tasks).toHaveLength(1);
    expect(f.h.session.conversation_mode).toBe("handoff_wait");
  });

  it("stops if the records cannot be read", async () => {
    const f = await waiting();
    f.state.readTool = () => {
      throw new Error("503");
    };
    await f.agree("disconnected");
    f.expectStopped();
  });
});

describe.each(["dropped", "overtaken", "timed out"] as const)(
  "the reply is %s on a live connection",
  (loss) => {
    it("keeps the dialogue, and its tools work again", async () => {
      const f = await waiting();
      // More than what is left of the deadline that this confirm used up.
      f.state.latency = 400;
      await f.agree(loss);
      f.state.latency = 0;
      expect(f.state.writes).toHaveLength(1);
      expect(f.state.writes[0]!.tasks).toEqual([savedCallback(f)]);
      expect(await f.status()).toMatchObject({
        outcome: "ok",
        data: { status: "succeeded", resource_ref: f.callbackRef() },
      });
      f.expectStoredOnce();
      f.line.main.close();
      await f.line.caller(1_000);
      await f.reconnect();
      expect(f.restored()).toEqual([registered(f)]);
      f.expectStoredOnce();
    });

    it("tells the caller who speaks again that it is registered", async () => {
      const f = await waiting();
      await f.agree(loss);
      await f.say("unclear", "喂？");
      await f.line.caller(1_000);
      expect(f.answered()).toMatchObject({
        outcome: "ok",
        data: {
          callback_ref: f.callbackRef(),
          operation_ref: f.operation,
          receipt_status: "succeeded",
          receipt_instruction:
            expect.stringContaining("這筆專人回電先前已經登記"),
        },
      });
      f.expectStoredOnce();
    });

    it("holds back a tool until a late callback is proven", async () => {
      const f = await waiting();
      f.state.storesAfter = loss === "timed out" ? 14_000 : 4_000;
      await f.agree(loss);
      expect(f.state.stored).toBe(0);
      await f.line.caller(3_000);
      expect(f.state.stored).toBe(1);
      expect(f.state.writes).toEqual([]);
      const seen = f.state.requests.length;
      expect(await f.status()).toMatchObject({ outcome: "unavailable" });
      // Only the reads of the worker. The model's own request never ran.
      expect(
        f.state.requests
          .slice(seen)
          .every(({ context }) =>
            context.providerCallId.startsWith("recovery_"),
          ),
      ).toBe(true);
      expect(f.state.writes[0]!.tasks).toEqual([savedCallback(f)]);
      expect(await f.status()).toMatchObject({
        outcome: "ok",
        data: { status: "succeeded" },
      });
      f.expectStoredOnce();
    });

    it.each([
      [
        "a failed request",
        () => {
          throw new Error("503");
        },
      ],
      [
        "an unavailable service",
        (_: unknown, result: Result) => {
          result.outcome = "unavailable";
        },
      ],
    ])("tries to read the records again after %s", async (_, readTool) => {
      const f = await waiting();
      f.state.readTool = readTool;
      await f.agree(loss);
      expect(f.state.writes).toEqual([]);
      expect(f.line.main.closed).toBe(false);
      expect(await f.status()).toMatchObject({ outcome: "unavailable" });
      expect(f.state.writes).toEqual([]);
      f.state.readTool = undefined;
      expect(await f.status()).toMatchObject({ outcome: "unavailable" });
      expect(f.state.writes).toHaveLength(1);
      expect(await f.status()).toMatchObject({ outcome: "ok" });
      f.expectStoredOnce();
    });

    it("settles it on the next connection", async () => {
      const f = await waiting();
      f.state.readTool = () => {
        throw new Error("503");
      };
      await f.agree(loss);
      f.state.readTool = undefined;
      f.line.main.close();
      await f.line.caller(1_000);
      await f.reconnect();
      expect(f.restored()).toEqual([registered(f)]);
      f.expectStoredOnce();
    });
  },
);

it("asks for proof if only a repeated receipt arrives", async () => {
  const f = await waiting();
  await f.agree("repeated");
  // It says that the callback is stored, but not which queue it replaced.
  expect(f.state.results.at(-3)!.data).toMatchObject({
    idempotent_replay: true,
  });
  expect(f.reads().map(({ name }) => name)).toEqual([
    "get_operation_status",
    "get_handoff_status",
  ]);
  expect(await f.status()).toMatchObject({ outcome: "ok" });
  f.expectStoredOnce();
});

it("needs no other proof than a reply that comes late", async () => {
  const f = await waiting();
  await f.agree("late");
  expect(f.state.stored).toBe(1);
  expect(await f.status()).toMatchObject({ outcome: "ok" });
  expect(f.reads()).toEqual([]);
  f.expectStoredOnce();
});

it("keeps waiting if the callback was not stored", async () => {
  const f = await waiting();
  f.state.delivered = false;
  await f.agree("dropped");
  expect(f.line.main.closed).toBe(false);
  expect(f.reads()).toEqual([]);
  expect(f.state.writes).toEqual([]);
  // The queue still answers, and still protects this caller from the AI.
  expect(
    await f.tool("get_handoff_status", { handoff_ref: f.queue }),
  ).toMatchObject({ outcome: "ok", data: { status: "queued" } });
  expect(f.h.session.conversation_mode).toBe("handoff_wait");
  f.line.main.close();
  await f.line.caller(1_000);
  f.expectStopped();
});

/** Everything the API shows is true and complete, except for one thing. */
const operation =
  (edit: (data: Data) => void) =>
  ({ state }: Awaited<ReturnType<typeof waiting>>) => {
    state.readTool = (toolCall, result) => {
      if (toolCall.name === "get_operation_status") edit(result.data);
    };
  };
const handoff =
  (edit: (result: Result) => void) =>
  ({ state }: Awaited<ReturnType<typeof waiting>>) => {
    state.readTool = (toolCall, result) => {
      if (toolCall.name === "get_handoff_status") edit(result);
    };
  };
type Contradictions = [
  string,
  (f: Awaited<ReturnType<typeof waiting>>) => void,
][];
const RECORDS: Contradictions = [
  ["a callback still in draft", operation((d) => (d.status = "drafting"))],
  ["a callback of unknown outcome", operation((d) => (d.status = "unknown"))],
  ["a failed callback", operation((d) => (d.status = "failed"))],
  ["no callback number", operation((d) => (d.resource_ref = null))],
  ["another operation", operation((d) => (d.operation_ref = "op_other"))],
  ["another task", operation((d) => (d.task_ref = "task_other"))],
  ["another effect", operation((d) => (d.effect = "create_booking"))],
  ["a queue that goes on", handoff((r) => (r.data.status = "queued"))],
  ["a human answering", handoff((r) => (r.data.status = "connecting"))],
  ["another queue", handoff((r) => (r.data.handoff_ref = "other"))],
  [
    "a queue read in another mode",
    handoff((r) => (r.data.conversation_mode = "handoff_wait")),
  ],
  [
    "a reply to another queue request",
    handoff((r) => (r.correlation_ref = "other")),
  ],
  [
    "an inaccessible queue",
    handoff((r) => {
      r.outcome = "rejected";
      r.error_code = "RESOURCE_NOT_ACCESSIBLE";
    }),
  ],
];
/** The session, as soon as it is no longer waiting. */
const SESSIONS: [string, Data][] = [
  ["another lease", { leaseEpoch: 2 }],
  ["a human owner", { controlOwner: "human" }],
  ["a coordinator", { controlOwner: "coordinator" }],
  ["a human connecting", { conversationMode: "connecting" }],
  ["a human on the line", { conversationMode: "human" }],
  ["another scope", { resourceScopeId: "other" }],
  ["another call", { callId: "other" }],
  ["a session older than the wait", { sessionVersion: 3 }],
];
/** Found after the records were read. */
const ENDED: [string, Data][] = [
  ["a closed session", { dialogState: "closed" }],
  ["ended media", { mediaState: "ended" }],
  ["an unchanged session version", { sessionVersion: 4 }],
];
const showing =
  (edit: Data) =>
  ({ state }: Awaited<ReturnType<typeof waiting>>) => {
    state.readSession = (record) => {
      if (record.conversationMode === "active") Object.assign(record, edit);
    };
  };

describe.each(["disconnected", "dropped"] as const)(
  "the callback is stored, its reply is %s, and the API shows",
  (loss) => {
    async function stops(arrange: Contradictions[number][1]) {
      const f = await waiting();
      expect(f.h.session.session_version).toBe(4);
      arrange(f);
      await f.agree(loss);
      // The next look at the session, at the latest, ends the dialogue.
      if (loss === "dropped") await f.status();
      f.expectStopped();
      return f;
    }
    it.each(RECORDS)("%s: the AI does not go on", async (_, arrange) => {
      expect((await stops(arrange)).reads()).not.toEqual([]);
    });
    it.each(ENDED)("%s: the AI does not go on", async (_, edit) => {
      await stops(showing(edit));
    });
    it.each(SESSIONS)("%s: the AI does not go on", async (_, edit) => {
      const f = await stops(showing(edit));
      // Nothing is asked for on the terms of a session that is not this one.
      expect(f.reads()).toEqual([]);
      expect(f.scopesSince()).toEqual([["session_execute", "session_execute"]]);
    });
  },
);

it("stops if the worker waits in another queue than the replaced one", async () => {
  const f = await waiting();
  f.state.storesAfter = 6_000;
  await f.agree("dropped");
  f.state.readTool = (toolCall, result) => {
    if (toolCall.name === "request_handoff")
      result.data.handoff_ref = "another_queue";
  };
  const again = await f.tool("request_handoff", {
    initiated_by: "customer_request",
    reason_summary: "agent",
    customer_goal: "booking",
  });
  expect(again).toMatchObject({
    outcome: "ok",
    data: { handoff_ref: "another_queue" },
  });
  await f.line.caller(5_000);
  expect(f.state.stored).toBe(1);
  await f.status();
  f.expectStopped();
  expect(f.reads()).toEqual([]);
});
