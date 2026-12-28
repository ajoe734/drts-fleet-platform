import { afterEach, describe, expect, it, vi } from "vitest";

import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceHandoffQueueRepository } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { AriHttpClient } from "../../../apps/voice-media-worker/src/pbx/ari-http-client";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type { PbxCallAdmission } from "../../../apps/voice-media-worker/src/pbx/stasis-call-controller";
import { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

/**
 * DEV-FIX-827AE0DC0283D26A, for VOICE-E2E-ASTERISK-001: a caller who hangs
 * up while waiting for a human must leave the queue
 * (`docs/02-architecture/target-voice-dialogue-and-tool-contracts.md` §8.3).
 *
 * The gateway, its API client, the API controller, services and
 * repositories are the production ones. The doubles are ARI's HTTP
 * responses, the WebSockets, and the PostgreSQL driver, which answers the
 * repositories' own SQL and honours BEGIN/COMMIT/ROLLBACK.
 */
const SESSION = "00000000-0000-4000-8000-000000000001";
const LEG = "77777777-7777-4777-8777-777777777777";
const CARRIER = "1798052089.0";
const WORKLOAD = "media-worker";
const HUNG_UP_AT = "2026-12-23T18:54:51.998Z";

type Row = Record<string, unknown>;

function database(overrides: Row = {}) {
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
    legEndedAt: null as unknown,
    events: [] as Row[],
    recordingWork: 0,
  };
  let saved: typeof state | undefined;
  /** Runs once, just before the next session UPDATE reaches the row. */
  let beforeSessionUpdate: (() => void) | undefined;

  const applySession = (values: readonly unknown[]) => {
    beforeSessionUpdate?.();
    beforeSessionUpdate = undefined;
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

  /** The states the recovery query itself asks for, read from its SQL. */
  const recoveryStates = (sql: string) =>
    [
      ...sql.matchAll(
        /\(s\.dialog_state = '(\w+)' AND s\.control_owner (?:= '(\w+)'|IN \(([^)]+)\))(?: AND h\.queue_status = '(\w+)')?\)/g,
      ),
    ].map(([, dialog, owner, owners, queueStatus]) => ({
      dialog,
      owners: owner ? [owner] : owners!.split(", ").map((o) => o.slice(1, -1)),
      queueStatus,
    }));

  const query = async (sql: string, values: readonly unknown[] = []) => {
    const text = sql.trim().replace(/\s+/g, " ");
    const rows = ((): Row[] => {
      if (text === "BEGIN") {
        saved = structuredClone(state);
        return [];
      }
      if (text === "ROLLBACK") {
        state = saved!;
        return [];
      }
      if (text === "COMMIT" || text.startsWith("SET LOCAL")) return [];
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
        if (state.events.some((event) => event.sequence === values[6]))
          return [];
        const event = {
          event_id: `event-${values[6]}`,
          voice_session_id: values[0],
          leg_id: values[1],
          source: values[2],
          provider_account_id: values[3],
          source_event_id: values[4],
          occurred_at: values[5],
          received_at: values[5],
          sequence: values[6],
          media_epoch: values[7],
          input_epoch: values[8],
          lease_epoch: values[9],
          event_type: values[10],
          payload: values[11],
          payload_ref: values[12],
        };
        state.events.push(event);
        return [event];
      }
      if (text.startsWith("SELECT * FROM voice.session_event WHERE source"))
        return state.events.filter(
          (event) =>
            event.source === values[0] && event.source_event_id === values[2],
        );
      if (text.includes("AND media_epoch = $2 AND sequence > $3")) return [];
      if (text.startsWith("SELECT leg_id FROM voice.call_leg"))
        return state.legEndedAt ? [] : [{ leg_id: LEG }];
      if (text.startsWith("UPDATE crm.phase1_call_sessions c")) {
        expect(values).toEqual(["call-1", SESSION, LEG]);
        expect(state.legEndedAt).toBeTruthy();
        return [];
      }
      if (text.startsWith("UPDATE voice.call_leg")) {
        if (state.legEndedAt || values[0] !== LEG) return [];
        state.legEndedAt = values[4];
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
      if (text.startsWith("SELECT h.* FROM voice.handoff AS h")) {
        const { session, handoff } = state;
        const stored = (handoff?.summary as { pbxCarrierRecovery?: Row })
          ?.pbxCarrierRecovery;
        const matches =
          stored?.principalId === values[0] &&
          text.includes("s.media_state = 'active'") &&
          session.media_state === "active" &&
          handoff!.state !== "abandoned" &&
          recoveryStates(text).some(
            (allowed) =>
              allowed.dialog === session.dialog_state &&
              allowed.owners.includes(String(session.control_owner)) &&
              (!allowed.queueStatus ||
                allowed.queueStatus === handoff!.queue_status),
          );
        return matches ? [handoff!] : [];
      }
      if (/voice\.(confirmation|dialogue_snapshot|command_receipt)/.test(text))
        return [];
      throw new Error(`Unexpected SQL: ${text.slice(0, 120)}`);
    })();
    return { rows, rowCount: rows.length };
  };

  const db = {
    isEnabled: () => true,
    query,
    connect: async () => ({ query, release: () => {} }),
  } as unknown as DatabaseService;
  return {
    db,
    set: (patch: Row) => Object.assign(state.session, patch),
    raceNextSessionUpdate: (change: () => void) => {
      beforeSessionUpdate = change;
    },
    read: () => ({
      dialog: state.session.dialog_state,
      media: state.session.media_state,
      owner: state.session.control_owner,
      version: state.session.session_version,
      queue: state.handoff?.queue_status,
      handoff: state.handoff?.state,
      legEnded: state.legEndedAt !== null,
      closeEvents: state.events.filter((e) => e.event_type === "call.ended")
        .length,
      recordingWork: state.recordingWork,
    }),
  };
}

function api(overrides: Row = {}) {
  const data = database(overrides);
  const sessions = new VoiceSessionRepository(data.db);
  const booking = new VoiceBookingRepository(data.db);
  const sessionService = new VoiceSessionService(sessions);
  const handoffs = new VoiceHandoffService(
    sessions,
    sessionService,
    booking,
    new VoiceHandoffQueueService(new VoiceHandoffQueueRepository(data.db)),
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
    sessionService,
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
  };
}

const speech = (sequence = 1, leaseEpoch = 0) => ({
  voiceSessionId: SESSION,
  source: "voice_media_worker",
  sourceEventId: `speech-${sequence}`,
  occurredAt: "2026-12-23T18:54:49Z",
  sequence,
  mediaEpoch: 0,
  leaseEpoch,
  eventType: "speech_start",
});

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

/** A caller connected through the production gateway to `backend`. */
async function connectedCall(
  backend: ReturnType<typeof api>,
  options: { answeredSessionId?: string; afterCapability?: () => void } = {},
) {
  let carrierStatus = 200;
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
      const url = new URL(String(input));
      if (url.pathname === "/ari/channels/externalMedia")
        return Response.json({
          id: "1798052089.1",
          name: "WebSocket/INCOMING/0x79e0a8004150",
          channelvars: { MEDIA_WEBSOCKET_CONNECTION_ID: "media" },
        });
      if (url.pathname === "/ari/bridges")
        return Response.json({ id: url.searchParams.get("bridgeId") });
      if (init?.method === "GET" && url.pathname.endsWith(CARRIER))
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
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        try {
          if (operation === SESSION) {
            const envelope = await backend.controller.getSession(SESSION);
            if (options.answeredSessionId)
              envelope.data.session.voiceSessionId = options.answeredSessionId;
            return Response.json(envelope);
          }
          if (operation === "capabilities") {
            const token = backend.capability(body.leaseEpoch);
            options.afterCapability?.();
            return Response.json({ success: true, data: { token } });
          }
          if (operation === "pbx-handoff-carrier-close")
            return Response.json(
              await backend.close(
                new Headers(init?.headers)
                  .get("x-drts-voice-capability")!
                  .replace("Bearer ", ""),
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
  gateway.start();
  events.fire("open");
  for (const [channel, args] of [
    [carrier, ["fixture-did"]],
    [
      { id: "1798052089.1", name: "WebSocket/INCOMING/0x79e0a8004150" },
      [SESSION],
    ],
  ] as const)
    await gateway.controller.handleEvent({
      type: "StasisStart",
      application: "voice",
      channel,
      args: [...args],
    });
  expect(gateway.controller.getHandoffCarrierChannel(SESSION)).toBe(CARRIER);
  const end = {
    type: "StasisEnd" as const,
    application: "voice",
    channel: carrier,
    timestamp: HUNG_UP_AT,
  };
  const settled = () =>
    vi.waitFor(
      () => expect(gateway.status.pendingCarrierWork).toBe(false),
      // The gateway makes three attempts, 0, 200 and 450 ms apart.
      { timeout: 3_000 },
    );
  return {
    gateway,
    requests,
    async hangUp(status = 404) {
      carrierStatus = status;
      await gateway.controller.handleEvent(end);
      await settled();
    },
    /** The same verified carrier end, delivered again. */
    async replayHangUp() {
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

const gateways: PbxGateway[] = [];
const connect = async (...args: Parameters<typeof connectedCall>) => {
  const call = await connectedCall(...args);
  gateways.push(call.gateway);
  return call;
};
afterEach(() => {
  for (const gateway of gateways.splice(0)) gateway.stop();
});

const WAITING = {
  dialog: "handoff_wait",
  media: "active",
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

describe("media_state follows the first write from connected media", () => {
  it("marks the call active in the update that applies its first control event", async () => {
    const f = api();
    expect(f.read()).toMatchObject({ media: "connecting", version: 1 });
    await expect(
      f.sessionService.recordControlEvent(speech()),
    ).resolves.toMatchObject({
      applied: true,
      session: { mediaState: "active", lastAppliedControlSequence: 1 },
    });
    expect(f.read()).toMatchObject({ media: "active", version: 2 });
    await f.sessionService.recordControlEvent(speech());
    expect(f.read()).toMatchObject({ media: "active", version: 2 });
  });

  it("marks the call active in the update that starts the wait for a human", async () => {
    const f = api();
    await expect(f.requestHuman()).resolves.toMatchObject({
      status: "queued",
      session: { mediaState: "active", dialogState: "handoff_wait" },
    });
    expect(f.read()).toEqual({ ...WAITING, version: 2 });
  });

  it("marks the call active in the update that transfers a key press to a human", async () => {
    const f = api();
    await f.handoffs.initiateHandoff({
      voiceSessionId: SESSION,
      expectedSessionVersion: 1,
      expectedLeaseEpoch: 0,
      reason: "customer_requested",
    });
    expect(f.read()).toMatchObject({
      dialog: "handoff_pending",
      media: "active",
      owner: "coordinator",
      version: 2,
    });
  });

  it("does not count a control event that was only buffered behind a gap", async () => {
    const f = api();
    await expect(
      f.sessionService.recordControlEvent(speech(2)),
    ).resolves.toMatchObject({ applied: false, gap: true });
    expect(f.read()).toMatchObject({ media: "connecting", version: 1 });
  });

  it.each([
    ["ended", { dialog_state: "closed", media_state: "ended" }],
    [
      "reconnecting",
      { dialog_state: "collecting", media_state: "reconnecting" },
    ],
    ["closed", { dialog_state: "closed", media_state: "connecting" }],
  ])("never turns a %s call active", async (_case, session) => {
    const f = api(session);
    await f.sessionService.recordControlEvent(speech());
    expect(f.read()).toMatchObject({
      dialog: session.dialog_state,
      media: session.media_state,
    });
    if (session.dialog_state === "closed") {
      await expect(f.requestHuman()).rejects.toMatchObject({
        code: "VOICE_SESSION_NOT_FOUND",
      });
      expect(f.read()).toMatchObject({ media: session.media_state });
    }
  });

  it("refuses an expired lease without touching the call", async () => {
    const f = api({ lease_epoch: 1 });
    const before = f.read();
    for (const write of [
      () => f.sessionService.recordControlEvent(speech(1, 0)),
      () => f.requestHuman(0),
      () =>
        f.handoffs.initiateHandoff({
          voiceSessionId: SESSION,
          expectedSessionVersion: 1,
          expectedLeaseEpoch: 0,
          reason: "customer_requested",
        }),
    ])
      await expect(write()).rejects.toMatchObject({
        code: "VOICE_SESSION_NOT_OWNER",
      });
    expect(f.read()).toEqual(before);
    expect(before.media).toBe("connecting");
  });

  it.each([
    [
      "control event",
      (f: ReturnType<typeof api>) =>
        f.sessionService.recordControlEvent(speech()),
    ],
    ["human request", (f: ReturnType<typeof api>) => f.requestHuman()],
  ])(
    "loses to a call that ended between the read and the update (%s)",
    async (_case, write) => {
      const f = api();
      f.raceNextSessionUpdate(() =>
        f.set({
          dialog_state: "closed",
          media_state: "ended",
          session_version: 2,
        }),
      );
      await expect(write(f)).rejects.toMatchObject({
        code: "VOICE_DRAFT_STALE",
      });
      expect(f.read()).toMatchObject({ queue: undefined, recordingWork: 0 });
      expect(f.read().media).not.toBe("active");
    },
  );
});

describe("hanging up while waiting for a human", () => {
  it("leaves the queue, closes the call once, and ignores a repeated hangup", async () => {
    const f = api();
    const call = await connect(f);
    await f.requestHuman();
    expect(f.read()).toMatchObject(WAITING);

    await call.hangUp();
    const closed = f.read();
    expect(closed).toEqual({ ...CLOSED, version: 3 });
    expect(call.requests).toEqual([
      "session",
      "capabilities",
      "pbx-handoff-carrier-close",
    ]);

    await call.replayHangUp();
    expect(f.read()).toEqual(closed);
    // The repeated event reads the closed session and stops there.
    expect(call.requests.slice(3)).toEqual(["session"]);
    await expect(f.close(f.capability(0))).resolves.toMatchObject({
      data: { sessionClosed: false },
    });
    expect(f.read()).toEqual(closed);
  });

  it.each([
    ["the caller is still connected", 200],
    ["the PBX cannot confirm the channel is gone", 503],
  ])("keeps waiting while %s", async (_case, status) => {
    const f = api();
    const call = await connect(f);
    await f.requestHuman();
    await call.hangUp(status);
    expect(f.read()).toMatchObject(WAITING);
    expect(call.requests).toEqual([]);
  });

  it("does not act on another session's answer", async () => {
    const f = api();
    const call = await connect(f, {
      answeredSessionId: "00000000-0000-4000-8000-000000000009",
    });
    await f.requestHuman();
    await call.hangUp();
    expect(f.read()).toMatchObject(WAITING);
    expect(call.requests).toEqual(["session"]);
  });

  it("rechecks the lease when it moves after the capability was issued", async () => {
    const f = api();
    let moved = false;
    const call = await connect(f, {
      afterCapability() {
        if (moved) return;
        moved = true;
        f.set({ lease_epoch: 1, session_version: 9 });
        expect(f.read()).toMatchObject(WAITING);
      },
    });
    await f.requestHuman();
    await call.hangUp();
    // The first close is refused; the second reads the new lease.
    expect(call.requests).toEqual([
      "session",
      "capabilities",
      "pbx-handoff-carrier-close",
      "session",
      "capabilities",
      "pbx-handoff-carrier-close",
    ]);
    expect(f.read()).toEqual({ ...CLOSED, version: 10 });
  });

  it.each([
    ["an older lease", { leaseEpoch: 4 }, {}],
    ["a newer lease", { leaseEpoch: 6 }, {}],
    ["another session", { voiceSessionId: "another-session" }, {}],
    ["another workload", { servicePrincipalId: "another-worker" }, {}],
    ["another scope", { resourceScopeId: "scope-2" }, {}],
    ["another route version", { routeProfileVersion: 8 }, {}],
    ["another carrier channel", {}, { carrierChannelId: "1798052089.9" }],
    [
      "another carrier leg",
      {},
      { carrierLegId: "88888888-8888-4888-8888-888888888888" },
    ],
  ])("the API refuses to close for %s", async (_case, claims, body) => {
    const f = api({ lease_epoch: 5 });
    await f.requestHuman(5);
    const before = f.read();
    expect(before).toMatchObject(WAITING);
    await expect(f.close(f.capability(5, claims), body)).rejects.toMatchObject({
      code: "VOICE_SESSION_NOT_OWNER",
    });
    expect(f.read()).toEqual(before);
    await expect(f.close(f.capability(5))).resolves.toMatchObject({
      data: { sessionClosed: true },
    });
  });
});

describe("recovering a waiting call whose worker is gone", () => {
  const proof = {
    carrierChannelId: CARRIER,
    carrierLegId: LEG,
    channelCreatedAt: "2026-12-23T18:54:47.000Z",
    instance: {
      entityId: "02:00:00:00:00:01",
      startedAt: "2026-12-23T18:00:00.000Z",
    },
  };

  it("binds the carrier while the AI still answers, lists it, and closes it", async () => {
    const f = api();
    await f.requestHuman();
    const list = async () =>
      (
        await f.controller.queryPbxCarrierRecovery(f.identity, {
          instance: proof.instance,
        })
      ).data.candidates;
    await expect(list()).resolves.toEqual([]);
    await expect(
      f.controller.bindPbxCarrierRecovery(
        SESSION,
        f.identity,
        `Bearer ${f.capability(0)}`,
        proof,
      ),
    ).resolves.toMatchObject({ data: { bound: true } });
    await expect(list()).resolves.toEqual([{ voiceSessionId: SESSION, proof }]);
    await expect(
      f.close(f.capability(0), {
        recovery: proof,
        observedInstance: proof.instance,
      }),
    ).resolves.toMatchObject({ data: { sessionClosed: true } });
    expect(f.read()).toMatchObject(CLOSED);
    await expect(list()).resolves.toEqual([]);
  });

  it("uses one definition of waiting in the gateway, the API and the recovery query", async () => {
    const waiting = [
      "handoff_pending/coordinator",
      "handoff_pending/handoff",
      "handoff_wait/ai",
    ];
    const found = {
      gateway: [] as string[],
      api: [] as string[],
      recovery: [] as string[],
    };
    for (const dialog of [
      "callback_pending",
      "collecting",
      "connecting",
      "handoff_pending",
      "handoff_wait",
      "human_controlled",
    ])
      for (const owner of ["ai", "coordinator", "handoff", "human", "none"]) {
        const key = `${dialog}/${owner}`;
        const f = api();
        await f.requestHuman();
        await f.controller.bindPbxCarrierRecovery(
          SESSION,
          f.identity,
          `Bearer ${f.capability(0)}`,
          proof,
        );
        const call = await connect(f);
        f.set({ dialog_state: dialog, control_owner: owner });
        const listed = await f.controller.queryPbxCarrierRecovery(f.identity, {
          instance: proof.instance,
        });
        if (listed.data.candidates.length) found.recovery.push(key);
        const direct = await f
          .close(f.capability(1))
          .then(() => "closed")
          .catch((error: { code: string }) => error.code);
        expect(direct).toBe("VOICE_SESSION_NOT_OWNER");
        await call.hangUp();
        if (call.requests.includes("pbx-handoff-carrier-close"))
          found.gateway.push(key);
        if (f.read().dialog === "closed") found.api.push(key);
        else
          await expect(f.close(f.capability(0))).rejects.toMatchObject({
            code: "VOICE_SESSION_NOT_OWNER",
          });
      }
    expect(found).toEqual({
      gateway: waiting,
      api: waiting,
      recovery: waiting,
    });
  });
});
