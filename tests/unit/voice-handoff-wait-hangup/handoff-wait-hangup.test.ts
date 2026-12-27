import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceHandoffQueueRepository } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { handOffOnKeypress } from "../../../apps/api/src/modules/voice-booking/voice-dtmf-handoff";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { AriHttpClient } from "../../../apps/voice-media-worker/src/pbx/ari-http-client";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type { PbxCallAdmission } from "../../../apps/voice-media-worker/src/pbx/stasis-call-controller";
import { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

/**
 * DEV-FIX-5B6D5C9D15AFE53A, for VOICE-E2E-ASTERISK-001. A caller who hangs up
 * while waiting for a human leaves the queue and the call ends
 * (`docs/02-architecture/target-voice-dialogue-and-tool-contracts.md` §8.3):
 *
 * A. in whichever order the hangup and the request for a human are saved;
 * B. when the waiting call is still saved as `connecting`;
 * C. without changing an order or a callback that was already accepted.
 *
 * Each call starts from the column defaults of V0086. The request for a human
 * goes through the `request_handoff` tool or the key press, and the hangup
 * through the gateway. The doubles are ARI's HTTP responses, the WebSockets,
 * the capability token and the PostgreSQL driver, which answers the
 * repositories' own SQL. It has no row locks: those, and the same cases on
 * the real tables, are in `w7-r03-handoff-recovery.integration.test.ts`.
 * `../voice-handoff-wait-hangup-20261224` and
 * `../voice-pbx-call-lifecycle-20261223` cover the wider behaviour.
 */
const SESSION = "00000000-0000-4000-8000-000000000001";
const LEG = "77777777-7777-4777-8777-777777777777";
const CARRIER = "1798052089.0";
const MEDIA = { id: "1798052089.1", name: "WebSocket/INCOMING/0x79e0a8004150" };
const WORKLOAD = "media-worker";
const HUNG_UP_AT = "2026-12-23T18:54:51.998Z";

type Row = Record<string, unknown>;

/** What a new `voice.session` row holds when admission names no value. */
const SESSION_TABLE = readFileSync(
  new URL(
    "../../../infra/migrations/V0086__voice_persistence_domain_schema.sql",
    import.meta.url,
  ),
  "utf8",
)
  .split("CREATE TABLE IF NOT EXISTS voice.session (")[1]!
  .split("\n);")[0]!;
const columnDefault = (column: string) =>
  new RegExp(`^  ${column} .*? DEFAULT '?(\\w+)`, "m").exec(SESSION_TABLE)![1]!;

/** An order and a callback the API accepted earlier in the call. */
const acceptedWork = (): Record<string, Row[]> => ({
  "voice.command_receipt": ["pending", "succeeded"].map((status, index) => ({
    command_id: `command-${index}`,
    intent_id: `intent-${index}`,
    brand_id: "brand",
    call_id: "call-1",
    action: "create_owned_order",
    payload_hash: `hash-${index}`,
    status,
    order_id: status === "succeeded" ? "order-1" : null,
    result_version: 1,
    error_code: null,
    error_reason: null,
    created_at: "2026-12-23T18:54:49Z",
    updated_at: "2026-12-23T18:54:49Z",
  })),
  "voice.callback_task": [
    {
      task_id: "callback-1",
      voice_session_id: SESSION,
      status: "pending",
      due_at: "2026-12-23T19:24:49Z",
      version: 1,
      create_command_id: "command-callback",
      create_payload_hash: "hash-callback",
    },
  ],
  "voice.work_item": [
    { command_id: "command-0", work_type: "create_owned_order" },
  ],
});

function database(overrides: Row = {}, accepted: Record<string, Row[]> = {}) {
  let state = {
    session: {
      voice_session_id: SESSION,
      call_id: "call-1",
      provider_account_id: "trunk",
      provider_call_id: CARRIER,
      resource_scope_id: "scope-1",
      route_profile_version: 7,
      conversation_mode: "active",
      ...Object.fromEntries(
        [
          "dialog_state",
          "media_state",
          "control_owner",
          "commit_status",
          "recording_state",
          "confirmation_state",
        ].map((column) => [column, columnDefault(column)]),
      ),
      ...Object.fromEntries(
        [
          "lease_epoch",
          "session_version",
          "input_epoch",
          "last_resolved_input_epoch",
          "last_applied_control_sequence",
        ].map((column) => [column, Number(columnDefault(column))]),
      ),
      pending_input: false,
      created_at: "2026-12-23T18:54:47Z",
      updated_at: "2026-12-23T18:54:47Z",
      ...overrides,
    } as Row,
    handoff: null as Row | null,
    legEndedAt: null as string | null,
    events: [] as Row[],
    accepted: { "voice.work_item": [], ...accepted } as Record<string, Row[]>,
  };
  let saved: typeof state | undefined;
  let hold: { reached: () => void; released: Promise<void> } | undefined;
  /** Every queue status another connection could have read. */
  const committedQueue: unknown[] = [];

  const answer = (text: string, values: readonly unknown[]): Row[] => {
    const { session } = state;
    if (text === "BEGIN") {
      if (saved) throw new Error("The double runs one transaction at a time.");
      saved = structuredClone(state);
      return [];
    }
    if (text === "ROLLBACK" || text === "COMMIT") {
      if (text === "ROLLBACK") state = saved!;
      saved = undefined;
      const status = state.handoff?.queue_status;
      if (status && committedQueue.at(-1) !== status)
        committedQueue.push(status);
      return [];
    }
    if (text.startsWith("SET LOCAL")) return [];
    if (text.startsWith("SELECT * FROM voice.session WHERE"))
      return values[0] === SESSION ? [{ ...session }] : [];
    if (text.startsWith("UPDATE voice.session SET")) {
      if (session.session_version !== values[1]) return [];
      for (const [, column, index] of text.matchAll(
        /(\w+) = COALESCE\(\$(\d+), \1\)/g,
      ))
        session[column!] = values[Number(index) - 1] ?? session[column!];
      session.session_version = Number(session.session_version) + 1;
      return [{ ...session }];
    }
    if (text.startsWith("INSERT INTO voice.session_event")) {
      const event = {
        leg_id: values[1],
        source: values[2],
        sequence: values[6],
        event_type: values[10],
      };
      state.events.push(event);
      return [event];
    }
    if (text.startsWith("SELECT se.media_epoch AS epoch")) return [];
    if (text.startsWith("SELECT leg_id FROM voice.call_leg"))
      return state.legEndedAt ? [] : [{ leg_id: LEG }];
    if (text.startsWith("SELECT leg_id, ended_at FROM voice.call_leg"))
      return state.legEndedAt
        ? [{ leg_id: LEG, ended_at: new Date(state.legEndedAt) }]
        : [];
    if (text.startsWith("UPDATE crm.phase1_call_sessions c")) {
      expect(values).toEqual(["call-1", SESSION, LEG]);
      expect(state.legEndedAt).toBeTruthy();
      return [];
    }
    if (text.startsWith("UPDATE voice.call_leg")) {
      if (state.legEndedAt || values[0] !== LEG) return [];
      state.legEndedAt = String(values[4]);
      return [{ leg_id: LEG }];
    }
    if (text.startsWith("SELECT s.call_id, scope.brand_id"))
      return [{ call_id: "call-1", brand_id: "brand", bound_order_id: null }];
    if (text.startsWith("INSERT INTO voice.handoff")) {
      state.handoff = {
        handoff_id: values[0],
        voice_session_id: values[1],
        call_id: values[2],
        resource_scope_id: values[3],
        reason: values[4],
        state: values[5],
        queue_status: values[6],
        agent_id: values[7],
        priority: values[8],
        target_kind: values[9],
        target: values[10],
        summary: JSON.parse(String(values[11])),
        enqueued_at: values[12],
        updated_at: values[12],
        redispatch_count: values[13],
        bridge_attempts: values[14],
        last_error: values[15],
      };
      return [state.handoff];
    }
    if (text.startsWith("UPDATE voice.handoff SET")) {
      state.handoff = {
        ...state.handoff,
        state: values[1],
        queue_status: values[2],
        agent_id: values[3],
        last_error: values[7],
        summary: JSON.parse(String(values[8])),
      };
      return [state.handoff];
    }
    if (text.startsWith("SELECT * FROM voice.handoff WHERE"))
      return state.handoff &&
        (text.includes("handoff_id = $1") ||
          state.handoff.state !== "abandoned")
        ? [state.handoff]
        : [];
    if (text.startsWith("SELECT cr.* FROM voice.command_receipt cr"))
      return (state.accepted["voice.command_receipt"] ?? []).filter(
        (receipt) => receipt.status === "pending",
      );
    // No case has a confirmation, a snapshot or a sealed order proof.
    if (/^SELECT .* FROM voice\.(confirmation|dialogue_snapshot)/.test(text))
      return [];
    if (text.startsWith("SELECT c.confirmation_id, c.draft_version")) return [];
    if (text.startsWith("UPDATE voice.confirmation")) return [];
    // Any other write to work the API has accepted shows up in its rows.
    const write =
      /^(?:INSERT INTO|UPDATE|DELETE FROM) (voice\.(?:work_item|command_receipt|intent|callback_\w+))/.exec(
        text,
      );
    if (write) {
      (state.accepted[write[1]!] ??= []).push(
        text.startsWith("INSERT INTO voice.work_item") &&
          text.includes("'finalize_recording'")
          ? { command_id: null, work_type: "finalize_recording" }
          : { unexpectedWrite: text },
      );
      return [];
    }
    throw new Error(`Unexpected SQL: ${text.slice(0, 160)}`);
  };

  const query = async (sql: string, values: readonly unknown[] = []) => {
    const rows = answer(sql.trim().replace(/\s+/g, " "), values);
    return { rows, rowCount: rows.length };
  };
  const db = {
    isEnabled: () => true,
    query,
    connect: async () => {
      const held = hold;
      hold = undefined;
      held?.reached();
      await held?.released;
      return { query, release: () => {} };
    },
  } as unknown as DatabaseService;
  const isFinalize = (row: Row) => row.work_type === "finalize_recording";
  return {
    db,
    committedQueue,
    set: (patch: Row) => Object.assign(state.session, patch),
    handoff: () => state.handoff,
    /** The next transaction waits for its connection until `release()`. */
    holdNextTransaction() {
      let reached!: () => void;
      let release!: () => void;
      const waiting = new Promise<void>((done) => (reached = done));
      const released = new Promise<void>((done) => (release = done));
      hold = { reached, released };
      return { waiting, release };
    },
    read: () => ({
      dialog: state.session.dialog_state,
      media: state.session.media_state,
      owner: state.session.control_owner,
      version: state.session.session_version,
      queue: state.handoff?.queue_status,
      handoff: state.handoff?.state,
      legEndedAt: state.legEndedAt,
      closeEvents: state.events.filter((e) => e.event_type === "call.ended")
        .length,
      finalizeItems:
        state.accepted["voice.work_item"]!.filter(isFinalize).length,
    }),
    /** Accepted orders and callbacks: all but the one new recording job. */
    accepted: () =>
      structuredClone({
        ...state.accepted,
        "voice.work_item": state.accepted["voice.work_item"]!.filter(
          (row) => !isFinalize(row),
        ),
      }),
  };
}

function api(overrides: Row = {}, accepted: Record<string, Row[]> = {}) {
  const data = database(overrides, accepted);
  const sessions = new VoiceSessionRepository(data.db);
  const booking = new VoiceBookingRepository(data.db);
  const sessionService = new VoiceSessionService(sessions);
  const handoffs = new VoiceHandoffService(
    sessions,
    sessionService,
    booking,
    new VoiceHandoffQueueService(new VoiceHandoffQueueRepository(data.db)),
  );
  const tools = new VoiceHandoffToolPorts(booking, handoffs);
  // The fixture token is its own claims: the services compare the lease and
  // scope it was issued for with the session.
  const authenticate = async (headers: { authorization?: string }) =>
    JSON.parse(String(headers.authorization).replace("Bearer ", ""));
  const controller = new VoiceBookingController(
    {} as never,
    {} as never,
    undefined,
    undefined,
    { authenticate } as never,
    sessionService,
    undefined,
    undefined,
    handoffs,
  );
  const identity = {
    actorType: "system",
    principalId: WORKLOAD,
    scopes: ["voice:capability:issue"],
  } as NonNullable<
    Parameters<VoiceBookingController["closePbxHandoffCarrier"]>[1]
  >;
  const token = (claims: Row = {}) =>
    JSON.stringify({
      voiceSessionId: SESSION,
      resourceScopeId: "scope-1",
      routeProfileVersion: 7,
      servicePrincipalId: WORKLOAD,
      scopes: ["session_execute"],
      leaseEpoch: 0,
      ...claims,
    });
  return {
    ...data,
    controller,
    identity,
    token,
    close: (claims: Row = {}, body: Row = {}) =>
      controller.closePbxHandoffCarrier(
        SESSION,
        identity,
        `Bearer ${token(claims)}`,
        {
          carrierChannelId: CARRIER,
          carrierLegId: LEG,
          occurredAt: HUNG_UP_AT,
          ...body,
        },
      ),
    /** The `request_handoff` tool, as the AI calls it. */
    toolCall: async (leaseEpoch = 0) => {
      const { outcome } = await tools.executeHandoffTool(
        {
          name: "request_handoff",
          args: {
            initiated_by: "customer_request",
            reason_summary: "乘客要求真人",
            customer_goal: "找真人客服",
          },
        } as never,
        {
          claims: { voiceSessionId: SESSION, leaseEpoch },
          trustedContext: { executionRef: "execution-1" },
          signal: new AbortController().signal,
        } as never,
      );
      return outcome === "ok";
    },
    /** The caller presses 0. */
    keyPress: async () =>
      handOffOnKeypress(
        handoffs,
        (await sessionService.getSession(SESSION))!,
        (id) => sessionService.getSession(id).catch(() => null),
      ),
  };
}
type Api = ReturnType<typeof api>;

function socket() {
  const listeners = new Map<string, (event: { data?: string }) => void>();
  return {
    send: vi.fn(),
    close: vi.fn(),
    addEventListener(type: string, listen: (event: never) => void) {
      listeners.set(type, listen as never);
    },
    fire: (type: string) => listeners.get(type)?.({}),
  };
}

const gateways: PbxGateway[] = [];
afterEach(() => {
  for (const gateway of gateways.splice(0)) gateway.stop();
});

/** A caller connected through the production gateway to `backend`. */
async function connect(backend: Api) {
  let carrierStatus = 200;
  let afterSessionRead: (() => Promise<unknown>) | undefined;
  const requests: string[] = [];
  const carrier = {
    id: CARRIER,
    name: "PJSIP/fixture-trunk-00000001",
    creationtime: "2026-12-23T18:54:47Z",
  };
  const ari = new AriHttpClient({
    baseUrl: "http://pbx.invalid",
    ariUsername: "user",
    ariPassword: "password",
    async fetchImpl(input, init) {
      const { pathname, searchParams } = new URL(String(input));
      if (pathname === "/ari/channels/externalMedia")
        return Response.json({
          ...MEDIA,
          channelvars: { MEDIA_WEBSOCKET_CONNECTION_ID: "media" },
        });
      if (pathname === "/ari/bridges")
        return Response.json({ id: searchParams.get("bridgeId") });
      if (init?.method === "GET" && pathname.endsWith(CARRIER))
        return carrierStatus === 200
          ? Response.json({ ...carrier, state: "Up" })
          : new Response(null, { status: carrierStatus });
      return new Response(null, { status: 204 });
    },
  });
  const client = new VoiceApiClient(
    {
      baseUrl: "http://api.invalid",
      async fetchImpl(input, init) {
        const operation = new URL(String(input)).pathname.split("/").at(-1)!;
        requests.push(operation === SESSION ? "session" : operation);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        try {
          if (operation === SESSION) {
            const session = await backend.controller.getSession(SESSION);
            const run = afterSessionRead;
            afterSessionRead = undefined;
            await run?.();
            return Response.json(session);
          }
          if (operation === "capabilities")
            return Response.json({
              success: true,
              data: { token: backend.token({ leaseEpoch: body.leaseEpoch }) },
            });
          if (operation === "pbx-handoff-carrier-close")
            return Response.json(
              await backend.controller.closePbxHandoffCarrier(
                SESSION,
                backend.identity,
                new Headers(init?.headers).get("x-drts-voice-capability")!,
                body,
              ),
            );
        } catch (error) {
          const { status = 500, code = "ERROR" } = error as {
            status?: number;
            code?: string;
          };
          return Response.json(
            { success: false, error: { code, message: String(error) } },
            { status },
          );
        }
        throw new Error(`Unexpected API operation ${operation}`);
      },
    },
    { getToken: async () => "workload-token" },
  );
  const events = socket();
  const gateway = new PbxGateway(
    {
      stasisAppName: "voice",
      carrierEndpointName: "fixture-trunk",
      negotiatedFormat: "ulaw",
      ariHttpBaseUrl: "http://pbx.invalid",
      ariWsBaseUrl: "ws://pbx.invalid",
      ariUsername: "user",
      ariPassword: "password",
    },
    ari,
    {
      admitCall: async () =>
        ({
          sessionId: SESSION,
          callAuthorityToken: "authority",
          lineCapability: { token: "line" },
          carrierLegId: LEG,
        }) as PbxCallAdmission,
    },
    () => socket() as never,
    () => events as never,
    undefined,
    client,
  );
  gateways.push(gateway);
  gateway.start();
  events.fire("open");
  for (const [channel, args] of [
    [carrier, ["fixture-did"]],
    [MEDIA, [SESSION]],
  ] as const)
    await gateway.controller.handleEvent({
      type: "StasisStart",
      application: "voice",
      channel,
      args: [...args],
    });
  expect(gateway.controller.getHandoffCarrierChannel(SESSION)).toBe(CARRIER);
  /** Until the gateway has reported the hangup or used its last attempt. */
  const settled = () =>
    vi.waitFor(() => expect(gateway.status.pendingCarrierWork).toBe(false), {
      timeout: 3_000,
    });
  return {
    requests,
    onNextSessionRead: (run: () => Promise<unknown>) => {
      afterSessionRead = run;
    },
    async hangUp(status = 404) {
      carrierStatus = status;
      await gateway.controller.handleEvent({
        type: "StasisEnd",
        application: "voice",
        channel: carrier,
        timestamp: HUNG_UP_AT,
      });
      await settled();
    },
    /** The PBX reports the same end twice more. */
    async hangUpAgain() {
      for (let copy = 0; copy < 2; copy++)
        gateway.controller.emit("call.handoff_carrier_ended", {
          sessionId: SESSION,
          carrierChannelId: CARRIER,
          carrierLegId: LEG,
          occurredAt: HUNG_UP_AT,
        });
      await settled();
    },
  };
}
type Call = Awaited<ReturnType<typeof connect>>;

const CLOSED = {
  dialog: "closed",
  media: "ended",
  queue: "caller_dropped",
  handoff: "abandoned",
  legEndedAt: HUNG_UP_AT,
  closeEvents: 1,
  finalizeItems: 1,
};
/** No request was saved, so the hangup closed the call by itself. The
 * recorder starts the finalization of such a call. */
const CLOSED_ALONE = {
  ...CLOSED,
  owner: "ai",
  queue: undefined,
  handoff: undefined,
  finalizeItems: 0,
};
const NOTHING_CLOSED = {
  legEndedAt: null,
  closeEvents: 0,
  finalizeItems: 0,
};

const ENTRIES = [
  ["the request_handoff tool", "toolCall", "ai"],
  ["the key press", "keyPress", "coordinator"],
] as const;

/** `run` returns once both sides are over, and whether a human was promised. */
const ORDERS: Array<
  [
    string,
    (f: Api, call: Call, ask: () => Promise<boolean>) => Promise<boolean>,
  ]
> = [
  [
    "the request is saved first",
    async (_f, call, ask) => {
      const promised = await ask();
      await call.hangUp();
      return promised;
    },
  ],
  [
    "the request is saved after the gateway has finished with the hangup",
    async (f, call, ask) => {
      const request = f.holdNextTransaction();
      const asked = ask();
      await request.waiting;
      await call.hangUp();
      const reports = call.requests.length;
      expect(f.read()).toMatchObject(CLOSED_ALONE);
      request.release();
      const promised = await asked;
      // The API settled it: the gateway sent nothing more.
      expect(call.requests).toHaveLength(reports);
      return promised;
    },
  ],
  [
    "the request is saved between the gateway's read and its report",
    async (_f, call, ask) => {
      let promised = false;
      call.onNextSessionRead(async () => {
        promised = await ask();
      });
      await call.hangUp();
      return promised;
    },
  ],
  [
    "the request is saved while the API is about to record the hangup",
    async (f, call, ask) => {
      const recording = f.holdNextTransaction();
      // A gateway that reports nothing opens no transaction to hold.
      const hungUp = call.hangUp().finally(recording.release);
      await Promise.race([recording.waiting, hungUp]);
      const promised = await ask();
      recording.release();
      await hungUp;
      return promised;
    },
  ],
];

describe("A. the hangup and the request for a human, in either order", () => {
  describe.each(ENTRIES)("asked by %s", (_entry, ask, owner) => {
    it.each(ORDERS)("%s", async (order, run) => {
      const f = api();
      expect(f.read()).toMatchObject({
        dialog: "admitted",
        media: "connecting",
        ...NOTHING_CLOSED,
      });
      const call = await connect(f);

      const promised = await run(f, call, () => f[ask]());

      const hangupWasFirst = order.includes("has finished with the hangup");
      expect(f.read()).toMatchObject(
        hangupWasFirst ? CLOSED_ALONE : { ...CLOSED, owner },
      );
      expect(promised).toBe(!hangupWasFirst);
      // No operator could ever have read a caller who had already gone.
      if (hangupWasFirst) expect(f.committedQueue).toEqual([]);

      // Neither side changes, reopens or closes the call a second time.
      const closed = f.read();
      await call.hangUpAgain();
      await expect(f.toolCall()).resolves.toBe(false);
      await expect(f.keyPress()).resolves.toBe(false);
      expect(f.read()).toEqual(closed);
    });
  });
});

describe("B. a waiting call still saved as handoff_wait, ai, connecting", () => {
  const waiting = async (lease = 0) => {
    const f = api({ lease_epoch: lease });
    await expect(f.toolCall(lease)).resolves.toBe(true);
    // As a wait that began before #4418 was saved.
    f.set({ media_state: "connecting" });
    expect(f.read()).toMatchObject({
      dialog: "handoff_wait",
      media: "connecting",
      owner: "ai",
      queue: "queued",
      ...NOTHING_CLOSED,
    });
    return f;
  };

  it("leaves the queue and closes once", async () => {
    const f = await waiting();
    const call = await connect(f);
    await call.hangUp();
    const closed = f.read();
    expect(closed).toMatchObject({ ...CLOSED, owner: "ai" });
    await call.hangUpAgain();
    expect(f.read()).toEqual(closed);
  });

  it.each([
    ["still has the channel", 200],
    ["cannot say whether the channel is gone", 503],
  ])("keeps waiting while the PBX %s", async (_case, status) => {
    const f = await waiting();
    const before = f.read();
    const call = await connect(f);
    await call.hangUp(status);
    expect(f.read()).toEqual(before);
    expect(call.requests).toEqual([]);
  });

  it.each([
    ["an expired lease", { leaseEpoch: 4 }, {}],
    ["another scope", { resourceScopeId: "scope-2" }, {}],
    ["another carrier channel", {}, { carrierChannelId: "1798052089.9" }],
    [
      "another carrier leg",
      {},
      { carrierLegId: "88888888-8888-4888-8888-888888888888" },
    ],
  ])("is not closed for %s", async (_case, claims, body) => {
    const f = await waiting(5);
    const before = f.read();
    await expect(
      f.close({ leaseEpoch: 5, ...claims }, body),
    ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
    expect(f.read()).toEqual(before);
    // The exact evidence closes the same call.
    await f.close({ leaseEpoch: 5 });
    expect(f.read()).toMatchObject(CLOSED);
  });
});

describe("C. an order and a callback accepted before the hangup", () => {
  describe.each(ENTRIES)("asked by %s", (_entry, ask) => {
    it.each(ORDERS)("are unchanged when %s", async (order, run) => {
      const f = api({}, acceptedWork());
      const call = await connect(f);
      const queued = !order.includes("has finished with the hangup");
      const closed = queued ? CLOSED : CLOSED_ALONE;

      await run(f, call, () => f[ask]());
      // Before the repeat, which could close what the first hangup left open.
      expect(f.read()).toMatchObject(closed);
      expect(f.accepted()).toEqual(acceptedWork());

      await call.hangUpAgain();
      expect(f.read()).toMatchObject(closed);
      expect(f.accepted()).toEqual(acceptedWork());
      // The key press reads the open order from the same rows for the human.
      if (ask === "keyPress" && queued)
        expect(f.handoff()!.summary).toMatchObject({
          unknownReceipt: { commandId: "command-0", status: "pending" },
        });
    });
  });

  it("are unchanged when nobody asked for a human", async () => {
    const f = api({}, acceptedWork());
    const call = await connect(f);
    await call.hangUp();
    expect(f.read()).toMatchObject(CLOSED_ALONE);
    expect(f.accepted()).toEqual(acceptedWork());
  });
});
