import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceHandoffQueueRepository } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { attachPbxHandoffWorker } from "../../../apps/voice-media-worker/src/handoff/pbx-handoff-worker";
import { AriHttpClient } from "../../../apps/voice-media-worker/src/pbx/ari-http-client";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type { PbxCallAdmission } from "../../../apps/voice-media-worker/src/pbx/stasis-call-controller";
import { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

/**
 * DEV-FIX-2D75E0D230DB1B1A, for VCS-JOURNEYQA-001: the cases #4418 left open.
 * A caller who hangs up leaves the queue whichever side commits first
 * (`docs/02-architecture/target-voice-dialogue-and-tool-contracts.md` §8.3).
 *
 * Every call starts as admission leaves it: `connecting`, lease 0.
 *
 * The gateway, handoff worker, API client, controller, services and
 * repositories are the production ones. The doubles are ARI's HTTP responses,
 * the WebSockets, and the PostgreSQL driver, which answers the repositories'
 * own SQL, honours BEGIN/COMMIT/ROLLBACK and rejects SQL it does not know.
 * It has no row locks: those are covered by
 * `w7-r03-handoff-recovery.integration.test.ts`. The harness follows
 * `voice-pbx-call-lifecycle-20261223/hangup-while-waiting.test.ts` (#4418).
 */
const SESSION = "00000000-0000-4000-8000-000000000001";
const LEG = "77777777-7777-4777-8777-777777777777";
const OTHER_LEG = "88888888-8888-4888-8888-888888888888";
const CARRIER = "1798052089.0";
const MEDIA_CHANNEL = "WebSocket/INCOMING/0x79e0a8004150";
const WORKLOAD = "media-worker";
const OPERATOR = "operator-1";
const HUNG_UP_AT = "2026-12-23T18:54:51.998Z";
/** The gateway tries at 0, 200 and 450 ms after the last attempt. */
const RETRY_WINDOW_MS = 650;

type Row = Record<string, unknown>;

function database(overrides: Row = {}, hasCarrierLeg = true) {
  let state = {
    session: {
      voice_session_id: SESSION,
      call_id: "call-1",
      provider_account_id: "trunk",
      provider_call_id: CARRIER,
      resource_scope_id: "scope-1",
      route_profile_version: 7,
      dialog_state: "admitted",
      media_state: "connecting",
      control_owner: "ai",
      conversation_mode: "active",
      recording_state: "pending",
      confirmation_state: "none",
      input_epoch: 0,
      pending_input: false,
      last_resolved_input_epoch: 0,
      last_applied_control_sequence: 0,
      lease_epoch: 0,
      session_version: 1,
      created_at: "2026-12-23T18:54:47Z",
      updated_at: "2026-12-23T18:54:47Z",
      ...overrides,
    } as Row,
    handoff: null as Row | null,
    legEndedAt: null as string | null,
    events: [] as Row[],
    recordingWork: 0,
  };
  let saved: typeof state | undefined;
  /** Every queue status another connection could have read. */
  const committedQueue: string[] = [];
  /** Tables written since the last `writes.length = 0`. */
  const writes: string[] = [];
  /** Runs once, after the next read of this session's open handoff. */
  let afterQueueRead: (() => Promise<unknown>) | undefined;

  const applySession = (values: readonly unknown[]) => {
    const { session } = state;
    if (session.voice_session_id !== values[0]) return [];
    if (session.session_version !== values[1]) return [];
    const columns = [
      "dialog_state",
      "media_state",
      "control_owner",
      "lease_epoch",
      "commit_status",
      "recording_state",
      "confirmation_state",
      "outcome",
      "input_epoch",
      "pending_input",
      "last_resolved_input_epoch",
      "last_applied_control_sequence",
      "conversation_mode",
    ];
    columns.forEach((column, index) => {
      session[column] = values[index + 2] ?? session[column];
    });
    session.session_version = Number(session.session_version) + 1;
    return [{ ...session }];
  };

  const answer = (text: string, values: readonly unknown[]): Row[] => {
    if (text === "BEGIN") {
      saved = structuredClone(state);
      return [];
    }
    if (text === "ROLLBACK") {
      state = saved!;
      return [];
    }
    if (text === "COMMIT") {
      const status = state.handoff?.queue_status;
      if (status && committedQueue.at(-1) !== status)
        committedQueue.push(String(status));
      return [];
    }
    if (text.startsWith("SET LOCAL")) return [];
    if (text.startsWith("SELECT * FROM voice.session WHERE"))
      return values[0] === SESSION ? [{ ...state.session }] : [];
    if (text.startsWith("UPDATE voice.session SET"))
      return applySession(values);
    if (text.startsWith("SELECT se.media_epoch AS epoch"))
      return state.events
        .filter(
          (event) =>
            event.sequence === state.session.last_applied_control_sequence,
        )
        .map((event) => ({ epoch: event.media_epoch }));
    if (text.startsWith("INSERT INTO voice.session_event")) {
      if (state.events.some((event) => event.sequence === values[6])) return [];
      const event = {
        event_id: `event-${String(values[6])}`,
        voice_session_id: values[0],
        leg_id: values[1],
        source: values[2],
        occurred_at: values[5],
        sequence: values[6],
        media_epoch: values[7],
        event_type: values[10],
        payload: values[11],
      };
      state.events.push(event);
      return [event];
    }
    if (text.startsWith("SELECT leg_id FROM voice.call_leg"))
      return hasCarrierLeg && !state.legEndedAt ? [{ leg_id: LEG }] : [];
    if (text.startsWith("SELECT leg_id, ended_at FROM voice.call_leg"))
      return hasCarrierLeg && state.legEndedAt
        ? [{ leg_id: LEG, ended_at: new Date(state.legEndedAt) }]
        : [];
    if (text.startsWith("UPDATE crm.phase1_call_sessions c")) {
      expect(values).toEqual(["call-1", SESSION, LEG]);
      expect(state.legEndedAt).toBeTruthy();
      return [];
    }
    if (text.startsWith("UPDATE voice.call_leg")) {
      if (!hasCarrierLeg || values[0] !== LEG) return [];
      if (state.legEndedAt && text.includes("ended_at IS NULL")) return [];
      state.legEndedAt ??= String(values[4]);
      return [{ leg_id: LEG }];
    }
    if (text.startsWith("SELECT s.call_id, scope.brand_id"))
      return [{ call_id: "call-1", brand_id: "brand", bound_order_id: null }];
    if (text.startsWith("INSERT INTO voice.work_item")) {
      state.recordingWork += 1;
      return [];
    }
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
        redispatch_count: values[5],
        bridge_attempts: values[6],
        last_error: values[7],
        summary: JSON.parse(String(values[8])),
      };
      return [state.handoff];
    }
    if (text.startsWith("SELECT * FROM voice.handoff WHERE handoff_id"))
      return state.handoff ? [state.handoff] : [];
    if (text.startsWith("SELECT * FROM voice.handoff WHERE voice_session_id"))
      return state.handoff && state.handoff.state !== "abandoned"
        ? [state.handoff]
        : [];
    if (text.includes("FROM voice.resource_scope"))
      return [{ scope_id: "scope-1", brand_id: "brand", status: "active" }];
    if (
      /^(SELECT|WITH)/.test(text) &&
      /voice\.(confirmation|dialogue_snapshot|command_receipt)/.test(text)
    )
      return [];
    if (text.startsWith("UPDATE voice.confirmation")) return [];
    throw new Error(`Unexpected SQL: ${text.slice(0, 160)}`);
  };

  const query = async (sql: string, values: readonly unknown[] = []) => {
    const text = sql.trim().replace(/\s+/g, " ");
    const rows = answer(text, values);
    const table = /^(?:INSERT INTO|UPDATE|DELETE FROM) (\S+)/.exec(text)?.[1];
    if (table) writes.push(table);
    if (
      afterQueueRead &&
      text.startsWith("SELECT * FROM voice.handoff WHERE voice_session_id")
    ) {
      const run = afterQueueRead;
      afterQueueRead = undefined;
      await run();
    }
    return { rows, rowCount: rows.length };
  };

  const db = {
    isEnabled: () => true,
    query,
    connect: async () => ({ query, release: () => {} }),
  } as unknown as DatabaseService;
  return {
    db,
    writes,
    committedQueue,
    set: (patch: Row) => Object.assign(state.session, patch),
    raceNextQueueRead: (run: () => Promise<unknown>) => {
      afterQueueRead = run;
    },
    handoff: () => state.handoff,
    closeEvent: () => state.events.find((e) => e.event_type === "call.ended"),
    legEndedAt: () => state.legEndedAt,
    read: () => ({
      dialog: state.session.dialog_state,
      media: state.session.media_state,
      owner: state.session.control_owner,
      queue: state.handoff?.queue_status,
      handoff: state.handoff?.state,
      legEnded: state.legEndedAt !== null,
      closeEvents: state.events.filter((e) => e.event_type === "call.ended")
        .length,
      recordingWork: state.recordingWork,
    }),
  };
}

function api(overrides: Row = {}, hasCarrierLeg = true) {
  const data = database(overrides, hasCarrierLeg);
  const sessions = new VoiceSessionRepository(data.db);
  const sessionService = new VoiceSessionService(sessions);
  const queue = new VoiceHandoffQueueService(
    new VoiceHandoffQueueRepository(data.db),
  );
  const handoffs = new VoiceHandoffService(
    sessions,
    sessionService,
    new VoiceBookingRepository(data.db),
    queue,
  );
  // The fixture capability is its own claims: the lease it was issued for is
  // what the services compare with the locked session.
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
  const capability = (leaseEpoch: number, claims: Row = {}) =>
    JSON.stringify({
      voiceSessionId: SESSION,
      resourceScopeId: "scope-1",
      routeProfileVersion: 7,
      servicePrincipalId: WORKLOAD,
      scopes: ["session_execute"],
      leaseEpoch,
      ...claims,
    });
  const close = (credential: string, body: Row = {}) =>
    controller.closePbxHandoffCarrier(
      SESSION,
      identity,
      `Bearer ${credential}`,
      {
        carrierChannelId: CARRIER,
        carrierLegId: LEG,
        occurredAt: HUNG_UP_AT,
        ...body,
      },
    );
  return {
    ...data,
    queue,
    handoffs,
    controller,
    identity,
    capability,
    close,
    requestHuman: (expectedLeaseEpoch = 0) =>
      handoffs.enqueueWaitingHandoff({
        voiceSessionId: SESSION,
        initiatedBy: "customer_request",
        reasonSummary: "乘客要求真人",
        customerGoal: "找真人客服",
        expectedLeaseEpoch,
      }),
    pressKeyForHuman: () =>
      handoffs.initiateHandoff({
        voiceSessionId: SESSION,
        expectedSessionVersion: 1,
        expectedLeaseEpoch: 0,
        reason: "customer_requested",
      }),
  };
}

function socket() {
  const listeners = new Map<string, (event: { data?: string }) => void>();
  return {
    send: vi.fn(),
    close: vi.fn(),
    addEventListener(type: string, listen: (event: never) => void) {
      listeners.set(type, listen as never);
    },
    fire: (type: string, event: { data?: string } = {}) =>
      listeners.get(type)?.(event),
  };
}

const gateways: PbxGateway[] = [];
const detachers: Array<() => void> = [];

/** A caller connected through the production gateway to `backend`. */
async function connect(
  backend: ReturnType<typeof api>,
  options: {
    /** Runs once, after the gateway's first session read was answered. */
    afterSessionRead?: () => Promise<unknown>;
    withHandoffWorker?: boolean;
  } = {},
) {
  let carrierStatus = 200;
  let { afterSessionRead } = options;
  const requests: string[] = [];
  const dials: URL[] = [];
  const carrier = {
    id: CARRIER,
    name: "PJSIP/fixture-trunk-00000001",
    creationtime: "2026-12-23T18:54:47Z",
  };
  let agent: Row | undefined;
  const ari = new AriHttpClient({
    baseUrl: "http://pbx.invalid",
    ariUsername: "user",
    ariPassword: "password",
    async fetchImpl(input, init) {
      const url = new URL(String(input));
      const { pathname, searchParams } = url;
      if (pathname === "/ari/channels/externalMedia")
        return Response.json({
          id: "1798052089.1",
          name: MEDIA_CHANNEL,
          channelvars: { MEDIA_WEBSOCKET_CONNECTION_ID: "media" },
        });
      if (pathname === "/ari/bridges")
        return Response.json({ id: searchParams.get("bridgeId") });
      if (pathname === "/ari/channels/create") {
        agent = {
          id: searchParams.get("channelId"),
          name: `${searchParams.get("endpoint")}-00000002`,
          creationtime: "2026-12-23T18:54:50Z",
          state: "Down",
        };
        void gateway.controller.handleEvent({
          type: "StasisStart",
          application: "voice",
          channel: agent,
          args: searchParams.get("appArgs")!.split(","),
        } as never);
        return Response.json(agent);
      }
      if (pathname.endsWith("/dial")) {
        dials.push(url);
        return new Response(null, { status: 204 });
      }
      if (init?.method === "GET" && pathname.endsWith(CARRIER))
        return carrierStatus === 200
          ? Response.json({ ...carrier, state: "Up" })
          : new Response(null, { status: carrierStatus });
      if (init?.method === "GET" && agent && pathname.endsWith(`${agent.id}`))
        return Response.json(agent);
      return new Response(null, { status: 204 });
    },
  });
  const client = new VoiceApiClient(
    {
      baseUrl: "http://api.invalid",
      async fetchImpl(input, init) {
        const path = new URL(String(input)).pathname.split("/");
        const operation = path.at(-1)!;
        requests.push(operation === SESSION ? "session" : operation);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        const credential = () =>
          new Headers(init?.headers).get("x-drts-voice-capability")!;
        const { controller, identity } = backend;
        try {
          if (operation === SESSION) {
            const envelope = await controller.getSession(SESSION);
            const race = afterSessionRead;
            afterSessionRead = undefined;
            await race?.();
            return Response.json(envelope);
          }
          if (operation === "capabilities")
            return Response.json({
              success: true,
              data: { token: backend.capability(body.leaseEpoch) },
            });
          if (operation === "pbx-handoff-carrier-close")
            return Response.json(
              await controller.closePbxHandoffCarrier(
                SESSION,
                identity,
                credential(),
                body,
              ),
            );
          if (operation === "pbx-handoff-reservation")
            return Response.json(
              await controller.reservePbxHandoff(
                SESSION,
                identity,
                credential(),
                body,
              ),
            );
          if (operation === "pbx-dial-origin")
            return Response.json(
              await controller.recordPbxDialOrigin(
                SESSION,
                path.at(-2)!,
                identity,
                credential(),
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
  const media = socket();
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
    () => media as never,
    () => events as never,
    undefined,
    client,
  );
  gateways.push(gateway);
  if (options.withHandoffWorker)
    detachers.push(attachPbxHandoffWorker(gateway, client));
  gateway.start();
  events.fire("open");
  for (const [channel, args] of [
    [carrier, ["fixture-did"]],
    [{ id: "1798052089.1", name: MEDIA_CHANNEL }, [SESSION]],
  ] as const)
    await gateway.controller.handleEvent({
      type: "StasisStart",
      application: "voice",
      channel,
      args: [...args],
    });
  expect(gateway.controller.getHandoffCarrierChannel(SESSION)).toBe(CARRIER);
  media.fire("open");
  media.fire("message", {
    data: `MEDIA_START connection_id:media channel:${MEDIA_CHANNEL} channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false`,
  });
  const settled = () =>
    vi.waitFor(() => expect(gateway.status.pendingCarrierWork).toBe(false), {
      timeout: 3_000,
    });
  return {
    gateway,
    requests,
    dials,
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
    /** The same carrier end, delivered twice more at once. */
    async replayHangUp(status = 404) {
      carrierStatus = status;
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

beforeEach(() => {
  vi.stubEnv(
    "VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS",
    JSON.stringify([
      { brandId: "brand", operatorId: OPERATOR, endpointName: "agent-1" },
    ]),
  );
});
afterEach(() => {
  for (const detach of detachers.splice(0)) detach();
  for (const gateway of gateways.splice(0)) gateway.stop();
  vi.unstubAllEnvs();
});

const WAITING = {
  dialog: "handoff_wait",
  owner: "ai",
  queue: "queued",
  handoff: "queued",
  legEnded: false,
  closeEvents: 0,
  recordingWork: 0,
};
const CLOSED = {
  dialog: "closed",
  media: "ended",
  owner: "ai",
  queue: "caller_dropped",
  handoff: "abandoned",
  legEnded: true,
  closeEvents: 1,
  recordingWork: 1,
};
/** No request was saved, so the hangup closed the call by itself. The
 * recorder starts the finalization of such a call. */
const CLOSED_ALONE = {
  ...CLOSED,
  queue: undefined,
  handoff: undefined,
  recordingWork: 0,
};
/** Everything a hangup writes. Orders, receipts and callbacks are not here. */
const CLOSE_WRITES = [
  "crm.phase1_call_sessions",
  "voice.call_leg",
  "voice.handoff",
  "voice.session",
  "voice.session_event",
  "voice.work_item",
];
const written = (writes: string[]) => [...new Set(writes)].sort();
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

const MISMATCHES: Array<[string, Row, Row]> = [
  ["an older lease", { leaseEpoch: 4 }, {}],
  ["a newer lease", { leaseEpoch: 6 }, {}],
  ["another scope", { resourceScopeId: "scope-2" }, {}],
  ["another route version", { routeProfileVersion: 8 }, {}],
  ["another carrier channel", {}, { carrierChannelId: "1798052089.9" }],
  ["another carrier leg", {}, { carrierLegId: OTHER_LEG }],
];

describe("the hangup is handled before the request for a human commits", () => {
  it.each([
    ["the tool call", (f: ReturnType<typeof api>) => f.requestHuman()],
    ["the key press", (f: ReturnType<typeof api>) => f.pressKeyForHuman()],
  ] as const)(
    "refuses %s that arrives after every retry is over",
    async (_case, request) => {
      const f = api();
      const call = await connect(f);
      await call.hangUp();
      await pause(RETRY_WINDOW_MS + 150);
      expect(call.gateway.status.pendingCarrierWork).toBe(false);
      const requestsBefore = call.requests.length;

      const refused = await request(f).then(
        () => undefined,
        (error: { code: string }) => error.code,
      );

      expect(f.read()).toEqual(CLOSED_ALONE);
      expect(refused).toBe("VOICE_SESSION_NOT_FOUND");
      // No operator could ever read the caller as waiting.
      expect(f.committedQueue).toEqual([]);
      expect(f.closeEvent()).toMatchObject({
        leg_id: LEG,
        source: "pbx_handoff",
        occurred_at: HUNG_UP_AT,
        payload: { carrierChannelId: CARRIER, carrierLegId: LEG },
      });
      // The API settled it alone: the gateway had already stopped.
      expect(call.requests).toHaveLength(requestsBefore);

      // The request and the hangup can both be delivered again.
      await expect(f.requestHuman()).rejects.toMatchObject({
        code: "VOICE_SESSION_NOT_FOUND",
      });
      await call.replayHangUp();
      expect(f.read()).toEqual(CLOSED_ALONE);
    },
  );

  it("drops a request that commits between the gateway's read and its report", async () => {
    const f = api();
    const call = await connect(f, { afterSessionRead: () => f.requestHuman() });
    await call.hangUp();
    expect(f.read()).toEqual(CLOSED);
    expect(call.requests).toEqual([
      "session",
      "capabilities",
      "pbx-handoff-carrier-close",
    ]);
  });

  it("drops a request that commits while the API is recording the hangup", async () => {
    const f = api();
    const call = await connect(f);
    f.raceNextQueueRead(() => f.requestHuman());
    await call.hangUp();
    expect(f.read()).toEqual(CLOSED);
  });

  it("closes the call and starts no recording work when nobody asked for a human", async () => {
    const f = api();
    const call = await connect(f);
    await call.hangUp();
    const after = f.read();
    expect(after).toEqual(CLOSED_ALONE);
    expect(f.legEndedAt()).toBe(HUNG_UP_AT);
    expect(f.writes).toEqual([
      "voice.call_leg",
      "voice.session_event",
      "voice.session",
      "crm.phase1_call_sessions",
    ]);

    // Reported again, with a later time: the first time stands.
    await call.replayHangUp();
    await f.close(f.capability(0), { occurredAt: "2026-12-23T18:55:30.000Z" });
    expect(f.read()).toEqual(after);
    expect(f.legEndedAt()).toBe(HUNG_UP_AT);
  });

  it.each([
    ["the PBX still has the channel", 200],
    ["the PBX cannot say whether the channel is gone", 503],
  ])("queues the caller while %s", async (_case, status) => {
    const f = api();
    const call = await connect(f);
    await call.hangUp(status);
    expect(call.requests).toEqual([]);
    await f.requestHuman();
    expect(f.read()).toEqual({ ...WAITING, media: "active" });
  });

  it.each(MISMATCHES)(
    "the API records nothing for %s, and the caller can still queue",
    async (_case, claims, body) => {
      const f = api({ lease_epoch: 5 });
      await expect(
        f.close(f.capability(5, claims), body),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
      expect(f.writes).toEqual([]);
      await f.requestHuman(5);
      expect(f.read()).toEqual({ ...WAITING, media: "active" });
    },
  );

  it.each([
    ["a human", { control_owner: "human", dialog_state: "human_controlled" }],
    [
      "the coordinator",
      { control_owner: "coordinator", dialog_state: "handoff_pending" },
    ],
    ["nobody, with its media over", { media_state: "ended" }],
  ])("the API records nothing for a call held by %s", async (_case, row) => {
    const f = api(row);
    await expect(f.close(f.capability(0))).rejects.toMatchObject({
      code: "VOICE_SESSION_NOT_OWNER",
    });
    expect(f.writes).toEqual([]);
  });

  it("queues a call that has no PBX carrier leg", async () => {
    const f = api({}, false);
    await f.requestHuman();
    expect(f.read()).toEqual({ ...WAITING, media: "active" });
  });
});

describe("a waiting call saved as connecting before #4418", () => {
  const saved = async (overrides: Row = {}, lease = 0) => {
    const f = api({ lease_epoch: lease });
    await f.requestHuman(lease);
    f.set({ media_state: "connecting", ...overrides });
    f.writes.length = 0;
    return f;
  };

  it("leaves the queue and ends when the caller hangs up", async () => {
    const f = await saved();
    const call = await connect(f);
    expect(f.read()).toEqual({ ...WAITING, media: "connecting" });
    await call.hangUp();
    expect(f.read()).toEqual(CLOSED);
    expect(written(f.writes)).toEqual(CLOSE_WRITES);

    await call.replayHangUp();
    await expect(f.close(f.capability(0))).resolves.toMatchObject({
      data: { sessionClosed: false },
    });
    expect(f.read()).toEqual(CLOSED);
  });

  it("is closed too when a key press had already transferred it", async () => {
    const f = api();
    await f.pressKeyForHuman();
    f.set({ media_state: "connecting" });
    const call = await connect(f);
    await call.hangUp();
    expect(f.read()).toEqual({ ...CLOSED, owner: "coordinator" });
  });

  it("keeps waiting while the PBX still has the channel", async () => {
    const f = await saved();
    const call = await connect(f);
    await call.hangUp(200);
    expect(f.read()).toEqual({ ...WAITING, media: "connecting" });
    expect(call.requests).toEqual([]);
  });

  it.each(MISMATCHES)("is not closed for %s", async (_case, claims, body) => {
    const f = await saved({}, 5);
    const before = f.read();
    await expect(f.close(f.capability(5, claims), body)).rejects.toMatchObject({
      code: "VOICE_SESSION_NOT_OWNER",
    });
    expect(f.read()).toEqual(before);
    expect(f.writes).toEqual([]);
    await expect(f.close(f.capability(5))).resolves.toMatchObject({
      data: { sessionClosed: true },
    });
  });

  it.each([
    ["ended", { dialog_state: "closed", media_state: "ended" }],
    ["reconnecting", { media_state: "reconnecting" }],
    ["back with the AI", { dialog_state: "collecting" }],
    [
      "with a human",
      { dialog_state: "human_controlled", control_owner: "human" },
    ],
  ])("is not closed once it is %s", async (_case, row) => {
    const f = await saved(row);
    const call = await connect(f);
    const before = f.read();
    await call.hangUp();
    await expect(f.close(f.capability(0))).rejects.toMatchObject({
      code: "VOICE_SESSION_NOT_OWNER",
    });
    expect(f.read()).toEqual(before);
    expect(call.requests).not.toContain("pbx-handoff-carrier-close");
  });

  it("is still refused by the other PBX handoff operations", async () => {
    const f = await saved();
    await f.queue.assignAgent(String(f.handoff()!.handoff_id), OPERATOR);
    const credential = `Bearer ${f.capability(0)}`;
    const proof = {
      carrierChannelId: CARRIER,
      carrierLegId: LEG,
      channelCreatedAt: "2026-12-23T18:54:47.000Z",
      instance: {
        entityId: "02:00:00:00:00:01",
        startedAt: "2026-12-23T18:00:00.000Z",
      },
    };
    await expect(
      f.controller.reservePbxHandoff(SESSION, f.identity, credential, {
        carrierChannelId: CARRIER,
      }),
    ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
    await expect(
      f.controller.bindPbxCarrierRecovery(
        SESSION,
        f.identity,
        credential,
        proof,
      ),
    ).resolves.toMatchObject({ data: { bound: false } });
    // The recovery scan only ever bound calls whose media was active.
    await expect(
      f.close(f.capability(0), {
        recovery: proof,
        observedInstance: proof.instance,
      }),
    ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
    expect(f.read()).toMatchObject({ dialog: "handoff_wait", legEnded: false });
  });
});

describe("a waiting caller reaches an operator", () => {
  it("goes from connecting, through the wait, to a reserved and dialled operator", async () => {
    const f = api();
    const call = await connect(f, { withHandoffWorker: true });
    // As admission saved it: nothing has marked the media up yet.
    expect(f.read()).toMatchObject({ dialog: "admitted", media: "connecting" });

    await f.requestHuman();
    expect(f.read()).toEqual({ ...WAITING, media: "active" });
    await f.queue.assignAgent(String(f.handoff()!.handoff_id), OPERATOR);

    // The worker polls every three seconds.
    await vi.waitFor(() => expect(call.dials).toHaveLength(1), {
      timeout: 8_000,
      interval: 50,
    });
    expect(call.requests).toEqual(
      expect.arrayContaining(["pbx-handoff-reservation", "pbx-dial-origin"]),
    );
    expect(call.dials[0]!.searchParams.get("caller")).toBe(CARRIER);
    expect(f.handoff()).toMatchObject({
      queue_status: "bridging",
      agent_id: OPERATOR,
      bridge_attempts: 1,
      summary: {
        pbxDialOrigin: {
          bridgeAttempt: 1,
          leaseEpoch: 0,
          proof: { carrierChannelId: CARRIER, endpointName: "agent-1" },
        },
      },
    });
    expect(f.read()).toMatchObject({ dialog: "handoff_wait", owner: "ai" });

    // Hanging up while the operator's phone rings ends the same way.
    await call.hangUp();
    expect(f.read()).toEqual(CLOSED);
  }, 15_000);

  it("stays active when the caller withdraws and the AI goes on", async () => {
    const f = api();
    const { handoffRef } = await f.requestHuman();
    await expect(
      f.handoffs.cancelHandoff({ voiceSessionId: SESSION, handoffRef }),
    ).resolves.toMatchObject({ ok: true });
    expect(f.read()).toMatchObject({
      dialog: "collecting",
      media: "active",
      queue: "cancelled",
    });
  });
});

describe("orders, receipts and callbacks accepted before the hangup", () => {
  it("are not written to by the hangup", async () => {
    const f = api();
    const call = await connect(f);
    await f.requestHuman();
    f.writes.length = 0;
    await call.hangUp();
    expect(f.read()).toEqual(CLOSED);
    expect(written(f.writes)).toEqual(CLOSE_WRITES);
  });

  it("are not written to by a request that arrives after it", async () => {
    const f = api();
    const call = await connect(f);
    await call.hangUp();
    f.writes.length = 0;
    await f.requestHuman().catch(() => undefined);
    expect(f.read()).toEqual(CLOSED_ALONE);
    expect(f.writes).toEqual([]);
  });
});
