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
import { NativeProviderRecovery } from "../../../apps/voice-media-worker/src/server/native-provider-recovery";
import { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

/**
 * DEV-FIX-A4315D7BD26D3C9D, for VCS-TELEPHONY-001-DEV-9: a handoff attempt
 * that does not end in a conversation leaves the caller somewhere safe
 * (`docs/02-architecture/target-voice-dialogue-and-tool-contracts.md` §8.2-8.3).
 *
 * The gateway, handoff worker, API client, controller, services and
 * repositories are the production ones. The doubles are ARI's HTTP responses,
 * the WebSockets and the PostgreSQL driver. The driver answers the
 * repositories' own SQL, runs one transaction at a time, shows other
 * connections committed data only and rejects SQL it does not know. The clock
 * is virtual, so a 20 s ring costs no real time.
 */
vi.mock("node:timers/promises", () => {
  const delay = (
    ms: number,
    value?: unknown,
    options?: { signal?: AbortSignal },
  ) =>
    new Promise((resolve, reject) => {
      const signal = options?.signal;
      if (signal?.aborted) return reject(signal.reason);
      const abort = () => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", abort);
        resolve(value);
      }, ms);
      signal?.addEventListener("abort", abort, { once: true });
    });
  return { default: { setTimeout: delay }, setTimeout: delay };
});

const SESSION = "00000000-0000-4000-8000-000000000001";
const LEG = "77777777-7777-4777-8777-777777777777";
const CARRIER = "1798052089.0";
const MEDIA_CHANNEL = "WebSocket/INCOMING/0x79e0a8004150";
const WORKLOAD = "media-worker";
const OPERATOR = "operator-1";
/** The API and ARI answer after this long. */
const REPLY_MS = 2;
const RING_MS = 20_000;
/** A poll every 3 s, plus the requests of one round. */
const NEXT_POLL_MS = 3_500;

type Row = Record<string, unknown>;

function database() {
  const now = () => new Date(Date.now()).toISOString();
  let committed = {
    session: {
      voice_session_id: SESSION,
      call_id: "call-1",
      provider_account_id: "trunk",
      provider_call_id: CARRIER,
      resource_scope_id: "scope-1",
      route_profile_version: 7,
      dialog_state: "collecting",
      media_state: "active",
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
      created_at: now(),
      updated_at: now(),
    } as Row,
    handoffs: [] as Row[],
    legEndedAt: null as string | null,
    events: [] as Row[],
  };
  type State = typeof committed;
  /** What another connection could have read, at each change. */
  const history: Array<{
    owner: unknown;
    dialog: unknown;
    lease: unknown;
    queue: unknown;
    handoff: unknown;
  }> = [];
  let turn: Promise<void> = Promise.resolve();

  const publish = (next: State) => {
    committed = next;
    const item = next.handoffs.at(-1);
    const seen = {
      owner: next.session.control_owner,
      dialog: next.session.dialog_state,
      lease: next.session.lease_epoch,
      queue: item?.queue_status,
      handoff: item?.handoff_status,
    };
    const last = history.at(-1);
    if (JSON.stringify(seen) !== JSON.stringify(last)) history.push(seen);
  };

  const answer = (
    state: State,
    text: string,
    values: readonly unknown[],
  ): Row[] => {
    const { session, handoffs } = state;
    if (text.startsWith("SELECT * FROM voice.session WHERE"))
      return values[0] === SESSION ? [{ ...session }] : [];
    if (text.startsWith("UPDATE voice.session SET")) {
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
    }
    if (text.startsWith("SELECT se.media_epoch AS epoch")) return [];
    if (text.startsWith("INSERT INTO voice.session_event")) {
      const event = { sequence: values[6], event_type: values[10] };
      state.events.push(event);
      return [event];
    }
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
      state.legEndedAt ??= String(values[4]);
      return [{ leg_id: LEG }];
    }
    if (text.startsWith("SELECT s.call_id, scope.brand_id"))
      return [{ call_id: "call-1", brand_id: "brand", bound_order_id: null }];
    if (text.startsWith("INSERT INTO voice.work_item")) return [];
    if (text.startsWith("INSERT INTO voice.handoff")) {
      const open = handoffs.some(
        ({ state: s }) => s !== "abandoned" && s !== "completed",
      );
      if (open)
        throw new Error("duplicate key: one active handoff per session");
      handoffs.push({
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
        handoff_status: "queued",
        rebound_lease_epoch: null,
        media_ack_at: null,
        media_ack_version: null,
        cancelled_at: null,
        replaced_by_callback_id: null,
      });
      return [{ ...handoffs.at(-1) }];
    }
    if (text.startsWith("UPDATE voice.handoff SET")) {
      const item = handoffs.find(({ handoff_id: id }) => id === values[0])!;
      // Follow the statement itself: `x = $n`, `x = COALESCE($n, x)` or a
      // cast. Anything else has to be taught here first.
      const [, assignments] = /SET (.*) WHERE handoff_id = \$1/.exec(text)!;
      for (const assignment of assignments!.split(/,(?![^(]*\))/)) {
        const match =
          /^\s*(\w+) = (COALESCE\()?\$(\d+)(?:::\w+)?(?:, \w+\))?\s*$/.exec(
            assignment,
          );
        if (!match) throw new Error(`Unexpected assignment: ${assignment}`);
        const [, column, coalesce, index] = match;
        const value = values[Number(index) - 1];
        if (coalesce && value === null) continue;
        item[column!] =
          column === "summary" ? JSON.parse(String(value)) : value;
      }
      return [{ ...item }];
    }
    if (text.startsWith("SELECT * FROM voice.handoff WHERE handoff_id"))
      return handoffs
        .filter(({ handoff_id: id }) => id === values[0])
        .map((item) => ({ ...item }));
    if (text.startsWith("SELECT * FROM voice.handoff WHERE voice_session_id"))
      return handoffs
        .filter(({ state: s }) =>
          ["queued", "claimed", "active"].includes(String(s)),
        )
        .map((item) => ({ ...item }));
    if (text.startsWith("SELECT handoff.* FROM voice.handoff"))
      return handoffs
        .filter(({ queue_status: s }) => (values[1] as unknown[]).includes(s))
        .map((item) => ({ ...item }));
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
  const run = (state: State, sql: string, values: readonly unknown[] = []) => {
    const rows = answer(state, sql.trim().replace(/\s+/g, " "), values);
    return { rows, rowCount: rows.length };
  };

  const db = {
    isEnabled: () => true,
    query: async (sql: string, values?: readonly unknown[]) => {
      const next = structuredClone(committed);
      const result = run(next, sql, values);
      if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql)) publish(next);
      return result;
    },
    connect: async () => {
      let draft: State | undefined;
      let release: (() => void) | undefined;
      const end = () => {
        draft = undefined;
        release?.();
        release = undefined;
      };
      return {
        release: end,
        query: async (sql: string, values?: readonly unknown[]) => {
          if (sql === "BEGIN") {
            const before = turn;
            turn = new Promise((resolve) => {
              release = resolve;
            });
            await before;
            draft = structuredClone(committed);
          } else if (sql === "COMMIT") {
            publish(draft!);
            end();
          } else if (sql === "ROLLBACK") end();
          else if (!sql.startsWith("SET LOCAL"))
            return run(draft!, sql, values);
          return { rows: [], rowCount: 0 };
        },
      };
    },
  } as unknown as DatabaseService;
  return {
    db,
    history,
    session: () => committed.session,
    item: (id?: string) =>
      id
        ? committed.handoffs.find(
            ({ handoff_id: handoffId }) => handoffId === id,
          )!
        : committed.handoffs.at(-1)!,
    legEnded: () => committed.legEndedAt !== null,
    closed: () => committed.events.some((e) => e.event_type === "call.ended"),
    /** The caller says something: the revision moves, the lease does not. */
    callerSpeaks: () =>
      publish({
        ...committed,
        session: {
          ...committed.session,
          session_version: Number(committed.session.session_version) + 1,
        },
      }),
  };
}

function api() {
  const data = database();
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
    JSON.parse(String(headers.authorization).replace(/^Bearer /, ""));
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
  } as NonNullable<Parameters<VoiceBookingController["reservePbxHandoff"]>[1]>;
  const capability = (leaseEpoch: number) =>
    JSON.stringify({
      voiceSessionId: SESSION,
      resourceScopeId: "scope-1",
      routeProfileVersion: 7,
      servicePrincipalId: WORKLOAD,
      scopes: ["session_execute"],
      leaseEpoch,
    });

  /** The routes of `VoiceBookingController` this worker calls. */
  const route = async (url: string, headers: Headers, body: never) => {
    const path = new URL(url).pathname.split("/");
    const operation = path.at(-1)!;
    const lease = headers.get("x-drts-voice-capability")!;
    const handoffId = path.at(-2)!;
    const session = [SESSION, identity, lease, body] as const;
    const handoff = [SESSION, handoffId, identity, lease, body] as const;
    switch (operation) {
      case SESSION:
        return controller.getSession(SESSION);
      case "capabilities":
        return {
          success: true,
          data: { token: capability((body as Row).leaseEpoch as number) },
        };
      case "pbx-handoff-carrier-close":
        return controller.closePbxHandoffCarrier(...session);
      case "pbx-handoff-reservation":
        return controller.reservePbxHandoff(...session);
      case "pbx-handoff-recovery":
        return controller.readRecoverablePbxHandoff(...session);
      case "pbx-dial-origin":
        return controller.recordPbxDialOrigin(...handoff);
      case "pbx-dial-failure":
        return controller.reportPbxDialFailure(...handoff);
      case "pbx-takeover":
        return controller.beginPbxHandoffTakeover(...handoff);
      case "pbx-completion-prepare":
        return controller.preparePbxHandoffCompletion(...handoff);
      case "pbx-completion":
        return controller.completePbxHandoff(...handoff);
      case "verify":
        return controller.verifyPbxHandoffOwner(
          SESSION,
          path.at(-3)!,
          identity,
          lease,
          body,
        );
      case "pbx-media-ack":
        return controller.recordPbxMediaAck(...handoff);
      case "pbx-drop":
        return controller.reportPbxHandoffDrop(...handoff);
      case "pbx-drop-receipt":
        return controller.verifyPbxAgentDrop(...handoff);
      default:
        throw new Error(`Unexpected API operation ${operation}`);
    }
  };
  return {
    ...data,
    queue,
    handoffs,
    capability,
    route,
    /** The caller asks the AI for a person. */
    requestHuman: async () =>
      (
        await handoffs.enqueueWaitingHandoff({
          voiceSessionId: SESSION,
          initiatedBy: "customer_request",
          reasonSummary: "乘客要求真人",
          customerGoal: "找真人客服",
          expectedLeaseEpoch: Number(data.session().lease_epoch),
        })
      ).handoffRef,
    /** An operator takes the waiting call. */
    claim: () => queue.claimSession({ callId: "call-1", operatorId: OPERATOR }),
    /** The caller asks the AI to carry on instead. */
    withdraw: (handoffRef: string) =>
      handoffs.cancelHandoff({
        voiceSessionId: SESSION,
        handoffRef,
        expectedLeaseEpoch: Number(data.session().lease_epoch),
      }),
    status: async (handoffRef: string) =>
      (await handoffs.getHandoffStatus(SESSION, handoffRef))!,
  };
}

function socket() {
  const listeners = new Map<string, (event: Row) => void>();
  return {
    send: vi.fn(),
    close: vi.fn(),
    addEventListener(type: string, listen: (event: never) => void) {
      listeners.set(type, listen as never);
    },
    fire: (type: string, event: Row = {}) => listeners.get(type)?.(event),
  };
}

interface Seat {
  id: string;
  createdAt: number;
  /** When the worker asked ARI to end this channel. */
  hangups: number[];
  goneAt?: number;
  answer(): void;
  /** The phone itself ends the call, with this Asterisk cause. */
  end(cause: number): void;
}

const running: Array<() => void> = [];

/** A caller who talks with the AI through the production gateway. */
async function connect(
  options: {
    /** How long each seat channel outlives the DELETE that ends it. */
    lingerMs?: number[];
    /** This many DELETEs of a seat channel are answered and do nothing. */
    lostHangups?: number;
    /** The relay's media never greets: the bridge cannot be prepared. */
    muteRelay?: () => boolean;
  } = {},
) {
  const backend = api();
  const requests: Array<{
    at: number;
    operation: string;
    body: Row | undefined;
    lease: number | undefined;
    status: number;
    /** Repeats this exact request, as a copy that arrives late would. */
    replay(): Promise<{ status: number; data: unknown }>;
  }> = [];
  const intercept = new Map<
    string,
    (send: () => Promise<Response>) => Promise<Response>
  >();
  const seats: Seat[] = [];
  const channels = new Map<string, Row>();
  const bridges = new Map<string, Set<string>>();
  const relays: Array<{
    socket: ReturnType<typeof socket>;
    channelId: string;
  }> = [];
  const carrierHangups: number[] = [];
  const carrier = {
    id: CARRIER,
    name: "PJSIP/fixture-trunk-00000001",
    creationtime: "2026-12-25T18:54:47Z",
    state: "Up",
  };
  channels.set(CARRIER, carrier);
  const wait = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  const emit = (event: Row) =>
    gateway.controller.handleEvent({ application: "voice", ...event } as never);

  const remove = (id: string, cause = 16) => {
    const channel = channels.get(id);
    if (!channel) return;
    channels.delete(id);
    for (const members of bridges.values()) members.delete(id);
    const seat = seats.find((s) => s.id === id);
    if (seat) seat.goneAt = Date.now();
    void emit({ type: "ChannelDestroyed", channel, cause });
  };
  const createSeat = (id: string, endpoint: string): Row => {
    const channel: Row = {
      id,
      name: `${endpoint}-0000000${seats.length + 2}`,
      creationtime: new Date(Date.now()).toISOString(),
      state: "Down",
    };
    channels.set(id, channel);
    seats.push({
      id,
      createdAt: Date.now(),
      hangups: [],
      answer: () => {
        channel.state = "Up";
        void emit({ type: "ChannelStateChange", channel: { ...channel } });
      },
      end: (cause) => remove(id, cause),
    });
    return channel;
  };
  const ari = new AriHttpClient({
    baseUrl: "http://pbx.invalid",
    ariUsername: "user",
    ariPassword: "password",
    async fetchImpl(input, init) {
      await wait(REPLY_MS);
      init?.signal?.throwIfAborted();
      const { pathname, searchParams } = new URL(String(input));
      const [, , kind, id, action] = pathname.split("/");
      const found = () =>
        channels.has(id!)
          ? Response.json(channels.get(id!))
          : new Response(null, { status: 404 });
      if (kind === "bridges") {
        if (!id) {
          const bridgeId = searchParams.get("bridgeId")!;
          bridges.set(bridgeId, new Set());
          return Response.json({ id: bridgeId });
        }
        const members = bridges.get(id);
        if (!members) return new Response(null, { status: 404 });
        if (action === "addChannel") members.add(searchParams.get("channel")!);
        else if (init?.method === "DELETE") bridges.delete(id);
        else if (init?.method === "GET")
          return Response.json({
            id,
            bridge_type: "mixing",
            technology: "simple_bridge",
            channels: [...members],
          });
        return new Response(null, { status: 204 });
      }
      if (id === "externalMedia") {
        const relayId = searchParams.get("channelId");
        const data = searchParams.get("data")!;
        const channel: Row = {
          id: relayId ?? "1798052089.1",
          name: relayId
            ? `WebSocket/INCOMING/0x${relays.length + 1}`
            : MEDIA_CHANNEL,
          creationtime: new Date(Date.now()).toISOString(),
          state: "Up",
          channelvars: {
            MEDIA_WEBSOCKET_CONNECTION_ID: relayId
              ? `relay-${relays.length + 1}`
              : "media",
          },
        };
        channels.set(String(channel.id), channel);
        if (relayId) relayStarts.push({ channel, data });
        return Response.json(channel);
      }
      if (id === "create") {
        const channel = createSeat(
          searchParams.get("channelId")!,
          searchParams.get("endpoint")!,
        );
        void emit({
          type: "StasisStart",
          channel: { ...channel },
          args: searchParams.get("appArgs")!.split(","),
        });
        return Response.json(channel);
      }
      if (action === "dial") {
        channels.get(id!)!.state = "Ringing";
        return new Response(null, { status: 204 });
      }
      if (init?.method === "GET") return found();
      if (init?.method === "DELETE") {
        if (id === CARRIER) carrierHangups.push(Date.now());
        if (!channels.has(id!)) return new Response(null, { status: 404 });
        const index = seats.findIndex((seat) => seat.id === id);
        const seat = seats[index];
        const linger = seat ? (options.lingerMs?.[index] ?? 0) : 0;
        if (seat) {
          seat.hangups.push(Date.now());
          if (seat.hangups.length !== 1 + (options.lostHangups ?? 0))
            return new Response(null, { status: 204 });
        }
        if (linger === 0) remove(id!);
        else if (Number.isFinite(linger)) setTimeout(() => remove(id!), linger);
      }
      return new Response(null, { status: 204 });
    },
  });
  const relayStarts: Array<{ channel: Row; data: string }> = [];

  const client = new VoiceApiClient(
    {
      baseUrl: "http://api.invalid",
      async fetchImpl(input, init) {
        const url = String(input);
        const last = new URL(url).pathname.split("/").at(-1)!;
        const operation = last === SESSION ? "session" : last;
        const headers = new Headers(init?.headers);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        const credential = headers.get("x-drts-voice-capability");
        const execute = async () => {
          try {
            const envelope = await backend.route(url, headers, body as never);
            return { status: 200, data: envelope as unknown };
          } catch (error) {
            const { status = 500, code = "ERROR" } = error as Row;
            return {
              status: status as number,
              data: { success: false, error: { code, message: String(error) } },
            };
          }
        };
        const entry = {
          at: Date.now(),
          operation,
          body,
          lease: credential
            ? (JSON.parse(credential.replace(/^Bearer /, ""))
                .leaseEpoch as number)
            : undefined,
          status: 0,
          replay: execute,
        };
        requests.push(entry);
        const send = async () => {
          const { status, data } = await execute();
          entry.status = status;
          return Response.json(data, { status });
        };
        await wait(REPLY_MS);
        init?.signal?.throwIfAborted();
        const response = await (intercept.get(operation)?.(send) ?? send());
        await wait(REPLY_MS);
        init?.signal?.throwIfAborted();
        return response;
      },
    },
    { getToken: async () => "workload-token" },
  );

  const events = socket();
  const media = socket();
  const greeting = (id: string, channel: Row) =>
    `MEDIA_START connection_id:${id} channel:${String(channel.name)} channel_id:${String(channel.id)} format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false`;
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
    (url) => {
      const connectionId = url.split("/").at(-1)!;
      if (connectionId === "media") return media as never;
      const { channel, data } = relayStarts.at(-1)!;
      const relay = { socket: socket(), channelId: String(channel.id) };
      relays.push(relay);
      setTimeout(() => {
        relay.socket.fire("open");
        if (!options.muteRelay?.())
          relay.socket.fire("message", {
            data: greeting(connectionId, channel),
          });
        void emit({ type: "StasisStart", channel, args: [data] });
      }, REPLY_MS);
      return relay.socket as never;
    },
    () => events as never,
    undefined,
    client,
  );
  const detach = attachPbxHandoffWorker(gateway, client);
  gateway.start();
  events.fire("open");

  /** One AI frame each 20 ms. A frame counts once it is on the wire. */
  const AI_FRAME = new Uint8Array(160).fill(0x41);
  const SEAT_FRAME = new Uint8Array(160).fill(0x53);
  const heard: Array<{ at: number; from: "ai" | "seat"; seats: number }> = [];
  media.send.mockImplementation((data: unknown) => {
    if (typeof data === "string" || !(data as Uint8Array).byteLength) return;
    heard.push({
      at: Date.now(),
      from: (data as Uint8Array)[0] === 0x41 ? "ai" : "seat",
      seats: seats.filter((seat) => seat.goneAt === undefined).length,
    });
  });
  let ended = false;
  const talk = setInterval(() => {
    if (ended) return;
    gateway.sendAudio(SESSION, AI_FRAME);
    const relay = relays.at(-1);
    if (relay && channels.has(relay.channelId))
      relay.socket.fire("message", { data: SEAT_FRAME.slice().buffer });
  }, 20);
  running.push(() => {
    clearInterval(talk);
    detach();
    gateway.stop();
  });

  const started = (async () => {
    for (const [channel, args] of [
      [carrier, ["fixture-did"]],
      [{ id: "1798052089.1", name: MEDIA_CHANNEL }, [SESSION]],
    ] as const)
      await emit({ type: "StasisStart", channel, args: [...args] });
  })();
  await pass(200);
  await started;
  media.fire("open");
  media.fire("message", {
    data: greeting("media", { id: "1798052089.1", name: MEDIA_CHANNEL }),
  });
  await pass(50);
  expect(gateway.controller.getHandoffCarrierChannel(SESSION)).toBe(CARRIER);

  const rings = async (count: number, limitMs = NEXT_POLL_MS) => {
    await until(
      () => channels.get(String(seats[count - 1]?.id))?.state === "Ringing",
      limitMs,
    );
    return seats[count - 1]!;
  };
  const sent = (operation: string) =>
    requests.filter((request) => request.operation === operation);
  return {
    ...backend,
    client,
    gateway,
    requests,
    intercept,
    seats,
    relays,
    channels,
    bridges,
    carrierHangups,
    heard,
    emit,
    /** Outcome of each request to `operation`, oldest first. */
    sent,
    accepted: (operation: string) =>
      sent(operation).filter(({ status }) => status === 200),
    /** The API cannot be reached for one operation, from its first request
     * on: either the request or its reply is lost. */
    outage(operation: string, lost: "request" | "reply", ms: number) {
      let end = 0;
      intercept.set(operation, async (send) => {
        end ||= Date.now() + ms;
        if (Date.now() >= end) return send();
        if (lost === "reply") await send();
        throw new Error(`${operation} ${lost} lost`);
      });
    },
    /** Frames the caller heard from `from` between two times. */
    frames: (from: "ai" | "seat", since = 0, until = Infinity) =>
      heard.filter((f) => f.from === from && f.at >= since && f.at < until)
        .length,
    /** The caller's voice reaches the AI. */
    aiListens: () => {
      const listener = vi.fn();
      gateway.on("audio.inbound", listener);
      media.fire("message", { data: new Uint8Array(160).fill(0x55).buffer });
      gateway.off("audio.inbound", listener);
      return listener.mock.calls.length === 1;
    },
    hangUp() {
      ended = true;
      channels.delete(CARRIER);
      for (const members of bridges.values()) members.delete(CARRIER);
      void emit({
        type: "StasisEnd",
        channel: carrier,
        timestamp: new Date(Date.now()).toISOString(),
      });
    },
    /** Waits until the `count`-th phone of this call rings. */
    rings,
    /** The caller asks for a person, an operator claims, the phone rings. */
    async ring() {
      const handoffRef = await backend.requestHuman();
      await backend.claim();
      return { handoffRef, seat: await rings(seats.length + 1) };
    },
  };
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Passes virtual time until `done`, for at most `limitMs`. */
async function until(done: () => unknown, limitMs = 5_000) {
  for (let waited = 0; waited < limitMs; waited += 10) {
    if (done()) return;
    await pass(10);
  }
  throw new Error(`Not so within ${limitMs} ms: ${String(done)}`);
}

beforeEach(() => {
  vi.useFakeTimers({
    now: new Date("2026-12-25T18:54:50Z"),
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
    ],
  });
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException("Timed out", "TimeoutError")),
      ms,
    );
    return controller.signal;
  });
  vi.stubEnv(
    "VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS",
    JSON.stringify([
      { brandId: "brand", operatorId: OPERATOR, endpointName: "seat-1" },
    ]),
  );
});
afterEach(() => {
  for (const stop of running.splice(0)) stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

/** Only the caller and the AI are left on the PBX. */
function expectNothingLeftOver(call: Awaited<ReturnType<typeof connect>>) {
  expect([...call.channels.keys()].sort()).toEqual([CARRIER, "1798052089.1"]);
  expect(call.bridges.size).toBe(1);
}
const reasons = (call: Awaited<ReturnType<typeof connect>>) =>
  call
    .sent("pbx-dial-failure")
    .map(({ status, body }) => [status, body!.reason] as const);

describe("nobody answers", () => {
  it.each([0, 100, 1_000, 4_000])(
    "reports no_answer once when the seat channel outlives its DELETE by %i ms",
    async (lingerMs) => {
      const call = await connect({ lingerMs: [lingerMs] });
      const { handoffRef, seat } = await call.ring();
      await pass(RING_MS + lingerMs + NEXT_POLL_MS * 2);

      expect(reasons(call)).toEqual([[200, "no_answer"]]);
      expect(call.sent("pbx-dial-failure")[0]!.at).toBeGreaterThanOrEqual(
        seat.goneAt!,
      );
      expect(call.item(handoffRef)).toMatchObject({
        queue_status: "unanswered",
        last_error: "pbx_dial:no_answer",
        bridge_attempts: 1,
      });
      expect(await call.status(handoffRef)).toMatchObject({
        status: "queued",
        canCancel: true,
      });
      expect(call.session()).toMatchObject({
        control_owner: "ai",
        lease_epoch: 0,
      });
      expectNothingLeftOver(call);

      // An operator can take the same caller again, and that rings.
      await call.claim();
      await call.rings(2);
      expect(call.item(handoffRef).bridge_attempts).toBe(2);
    },
  );

  it("keeps the result while the channel stays, and reports it once it has gone", async () => {
    const call = await connect({ lingerMs: [14_000] });
    const { handoffRef, seat } = await call.ring();
    await pass(RING_MS + 13_000);

    // Nobody may be told that this phone is free, and it is not called again.
    expect(seat.goneAt).toBeUndefined();
    expect(reasons(call)).toEqual([]);
    expect(call.seats).toHaveLength(1);
    expect(seat.hangups.length).toBeGreaterThan(1);
    expect(await call.status(handoffRef)).toMatchObject({
      status: "ringing",
      canCancel: true,
    });

    await pass(1_500 + NEXT_POLL_MS * 3);
    expect(reasons(call)).toEqual([[200, "no_answer"]]);
    expect(call.item(handoffRef).last_error).toBe("pbx_dial:no_answer");
    expectNothingLeftOver(call);
  });

  it("never dials a second phone while the first one cannot be ended", async () => {
    const call = await connect({ lingerMs: [Infinity] });
    const { handoffRef, seat } = await call.ring();
    await pass(RING_MS + 40_000);
    expect(reasons(call)).toEqual([]);

    // The caller is still with the AI, and may give up waiting.
    expect(call.frames("ai", Date.now() - 1_000)).toBeGreaterThan(40);
    expect(await call.withdraw(handoffRef)).toMatchObject({ ok: true });
    await call.requestHuman();
    await call.claim();
    await pass(12_000);
    expect(call.seats).toHaveLength(1);
    expect(reasons(call).filter(([status]) => status === 200)).toEqual([]);

    call.channels.delete(seat.id);
    await call.rings(2, NEXT_POLL_MS * 3);
    expect(reasons(call).filter(([status]) => status === 200)).toEqual([]);
  });

  it("keeps looking when an earlier dial of the call has not ended yet", async () => {
    const call = await connect();
    vi.spyOn(call.gateway.controller, "dialHumanHandoff").mockResolvedValueOnce(
      {
        status: "dial_in_progress",
      },
    );
    const handoffRef = await call.requestHuman();
    await call.claim();
    await until(() => call.accepted("pbx-dial-failure").length === 1, 15_000);
    expect(call.item(handoffRef)).toMatchObject({
      queue_status: "unanswered",
      last_error: "pbx_dial:agent_ended",
    });
    await call.claim();
    await call.rings(1);
  });

  it("reports the attempt later when the API could not be reached at first", async () => {
    const call = await connect();
    call.outage("pbx-dial-failure", "request", 4_000);
    const { handoffRef, seat } = await call.ring();
    seat.end(17);
    await until(() => call.accepted("pbx-dial-failure").length === 1, 15_000);
    await pass(NEXT_POLL_MS * 2);
    expect(call.accepted("pbx-dial-failure")).toHaveLength(1);
    expect(call.item(handoffRef)).toMatchObject({
      queue_status: "unanswered",
      last_error: "pbx_dial:agent_ended",
    });
    expect(call.session()).toMatchObject({
      control_owner: "ai",
      lease_epoch: 0,
    });
    expect(call.frames("ai", seat.goneAt!, seat.goneAt! + 5_000)).toBe(250);
  });

  it("does not report twice when the first reply is lost", async () => {
    const call = await connect();
    let lost = 0;
    call.intercept.set("pbx-dial-failure", async (send) => {
      const response = await send();
      if (lost++ === 0) throw new Error("reply lost");
      return response;
    });
    const { handoffRef, seat } = await call.ring();
    seat.end(17);
    await pass(NEXT_POLL_MS * 3);

    expect(reasons(call)).toEqual([
      [200, "busy"],
      [200, "busy"],
    ]);
    expect(
      call.history.filter(
        (now, index, all) =>
          now.queue === "unanswered" && all[index - 1]?.queue !== "unanswered",
      ),
    ).toHaveLength(1);
    expect(call.item(handoffRef)).toMatchObject({
      bridge_attempts: 1,
      redispatch_count: 0,
    });
  });
});

describe("the caller withdraws while the phone rings", () => {
  /** The worker looks at the session about once a second while it dials. */
  const NOTICED_MS = 1_500;

  it("ends the ringing phone soon and leaves the caller with the AI", async () => {
    const call = await connect({ lingerMs: [100] });
    const { handoffRef, seat } = await call.ring();
    await pass(2_000);
    expect(await call.status(handoffRef)).toMatchObject({
      status: "ringing",
      canCancel: true,
    });
    expect(seat.hangups).toEqual([]);

    const withdrawnAt = Date.now();
    expect(await call.withdraw(handoffRef)).toMatchObject({
      ok: true,
      status: "cancelled",
    });
    await until(() => seat.goneAt !== undefined, NOTICED_MS);
    await pass(RING_MS);

    expect(await call.status(handoffRef)).toMatchObject({
      status: "cancelled",
    });
    expect(call.session()).toMatchObject({
      control_owner: "ai",
      dialog_state: "collecting",
      conversation_mode: "active",
      lease_epoch: 0,
    });
    // Nothing was reported for an attempt the caller had already ended.
    expect(reasons(call)).toEqual([]);
    expect(call.sent("pbx-takeover")).toEqual([]);
    expect(call.carrierHangups).toEqual([]);
    expect(call.frames("ai", withdrawnAt, withdrawnAt + 10_000)).toBe(500);
    expect(call.aiListens()).toBe(true);
    expectNothingLeftOver(call);
  });

  it("dials again for a second request, and refuses everything from the first", async () => {
    const call = await connect();
    const first = await call.ring();
    await call.withdraw(first.handoffRef);
    await until(() => first.seat.goneAt !== undefined, NOTICED_MS);
    const [origin] = call.accepted("pbx-dial-origin");

    const second = await call.ring();
    expect(second.handoffRef).not.toBe(first.handoffRef);
    const oldAttempt = [
      [
        "pbx-dial-failure",
        {
          agentId: OPERATOR,
          carrierChannelId: CARRIER,
          expectedBridgeAttempt: 1,
          reason: "no_answer",
        },
      ],
      ["pbx-takeover", { agentId: OPERATOR }],
    ] as const;
    const before = structuredClone(call.item(second.handoffRef));
    const refused = async () => {
      expect((await origin!.replay()).status).toBe(409);
      for (const [operation, body] of oldAttempt)
        await expect(
          call.route(
            `http://api.invalid/sessions/${SESSION}/handoffs/${first.handoffRef}/${operation}`,
            new Headers({
              "x-drts-voice-capability": `Bearer ${call.capability(Number(call.session().lease_epoch))}`,
            }),
            body as never,
          ),
        ).rejects.toMatchObject({ status: 409 });
    };
    await refused();
    first.seat.answer();
    await pass(2_000);
    expect(call.item(second.handoffRef)).toEqual(before);
    expect(call.item(first.handoffRef).queue_status).toBe("cancelled");
    expect(second.seat.goneAt).toBeUndefined();
    expect(call.sent("pbx-takeover")).toEqual([]);

    second.seat.answer();
    await until(() => call.accepted("pbx-media-ack").length === 1);
    await pass(500);
    expect(await call.status(second.handoffRef)).toMatchObject({
      status: "connected",
      canCancel: false,
    });
    expect(call.frames("seat", Date.now() - 200)).toBeGreaterThan(5);
    await refused();
    expect(call.item(second.handoffRef).queue_status).toBe("connected");
  });

  it("notices a withdrawal and a new request that both came between two looks", async () => {
    const call = await connect();
    const first = await call.ring();
    await pass(500);
    await call.withdraw(first.handoffRef);
    const again = await call.requestHuman();
    await call.claim();

    await until(() => first.seat.goneAt !== undefined, NOTICED_MS);
    const next = await call.rings(2);
    expect(next.createdAt).toBeGreaterThanOrEqual(first.seat.goneAt!);
    expect(call.item(again)).toMatchObject({
      queue_status: "bridging",
      bridge_attempts: 1,
    });
    next.answer();
    await until(() => call.accepted("pbx-media-ack").length === 1);
    expect(reasons(call)).toEqual([]);
  });

  it("gives a phone that is picked up too late no part in the call", async () => {
    const call = await connect();
    const { handoffRef, seat } = await call.ring();
    await pass(300);
    await call.withdraw(handoffRef);
    seat.answer();
    await until(() => seat.goneAt !== undefined, NOTICED_MS);
    await pass(NEXT_POLL_MS);

    expect(call.sent("pbx-takeover").map(({ status }) => status)).toEqual([
      409,
    ]);
    expect(call.session()).toMatchObject({
      control_owner: "ai",
      lease_epoch: 0,
    });
    expect(call.frames("seat")).toBe(0);
    expect(call.aiListens()).toBe(true);
    expectNothingLeftOver(call);

    // The next request is served.
    const next = await call.ring();
    next.seat.answer();
    await until(() => call.accepted("pbx-media-ack").length === 1);
  });

  it("answers too late once the takeover has begun, and connects", async () => {
    const call = await connect();
    const { handoffRef, seat } = await call.ring();
    seat.answer();
    await until(() => call.accepted("pbx-takeover").length === 1);
    expect(await call.status(handoffRef)).toMatchObject({
      status: "connecting",
      canCancel: false,
    });
    expect(await call.withdraw(handoffRef)).toMatchObject({
      ok: false,
      errorCode: "TOO_LATE_CONNECTING",
    });
    await until(() => call.accepted("pbx-media-ack").length === 1);
    expect(await call.status(handoffRef)).toMatchObject({
      status: "connected",
    });
  });

  it("does not take the caller's own words or a failed read for a withdrawal", async () => {
    const call = await connect();
    const { seat } = await call.ring();
    let reads = 0;
    call.intercept.set("session", async (send) => {
      if (++reads % 3 === 0) throw new Error("read failed");
      return send();
    });
    for (let second = 0; second < 15; second += 1) {
      call.callerSpeaks();
      await pass(1_000);
    }
    expect(reads).toBeGreaterThan(5);
    expect(seat.hangups).toEqual([]);
    seat.answer();
    await until(() => call.accepted("pbx-media-ack").length === 1);
  });

  it("ends the phone and the call when the caller hangs up", async () => {
    const call = await connect();
    const { handoffRef, seat } = await call.ring();
    call.hangUp();
    await pass(NEXT_POLL_MS);

    expect(seat.goneAt).toBeDefined();
    expect(call.closed()).toBe(true);
    expect(call.session()).toMatchObject({ dialog_state: "closed" });
    expect(call.item(handoffRef).queue_status).toBe("caller_dropped");
    expect(reasons(call).filter(([status]) => status === 200)).toEqual([]);
    expect(call.bridges.size).toBe(0);
  });

  it.each(["withdraws", "hangs up"])(
    "ends the wait once when the caller %s first and does the other right after",
    async (first) => {
      const call = await connect();
      const { handoffRef, seat } = await call.ring();
      if (first === "hangs up") {
        call.hangUp();
        await until(() => call.closed());
      }
      const withdrawal = await call.withdraw(handoffRef);
      if (first === "withdraws") call.hangUp();
      await pass(NEXT_POLL_MS);

      // A caller who withdrew talks with the AI: its own ending of the call
      // closes the session, and the hangup only records the end of the line.
      const withdrew = first === "withdraws";
      expect(withdrawal.ok).toBe(withdrew);
      expect(call.legEnded()).toBe(true);
      expect(call.session().dialog_state).toBe(
        withdrew ? "collecting" : "closed",
      );
      expect(call.item(handoffRef).queue_status).toBe(
        withdrew ? "cancelled" : "caller_dropped",
      );
      expect(await call.status(handoffRef)).toMatchObject({ canCancel: false });
      expect(seat.goneAt).toBeDefined();
      expect(reasons(call)).toEqual([]);
      expect(call.seats).toHaveLength(1);
      expect(call.bridges.size).toBe(0);
    },
  );
});

describe("the phone is picked up but its media does not start", () => {
  /** The AI is silent from the takeover until the phone has gone. */
  function expectOneVoice(
    call: Awaited<ReturnType<typeof connect>>,
    seat: Seat,
  ) {
    const takeover = call.accepted("pbx-takeover").at(-1)!.at;
    expect(call.frames("ai", takeover + 100, seat.goneAt)).toBe(0);
    expect(call.frames("seat")).toBe(0);
  }

  it.each(["", ", once, although the reply is lost"])(
    "returns the caller to the AI under a new lease when no bridge can be made%s",
    async (lost) => {
      let mute = true;
      const call = await connect({ lingerMs: [300], muteRelay: () => mute });
      if (lost)
        call.intercept.set("pbx-dial-failure", async (send) => {
          await send();
          call.intercept.delete("pbx-dial-failure");
          throw new Error("reply lost");
        });
      const { handoffRef, seat } = await call.ring();
      seat.answer();
      await until(() => call.accepted("pbx-takeover").length === 1);
      await pass(2_000);
      expect(await call.status(handoffRef)).toMatchObject({
        status: "connecting",
      });
      expect(call.aiListens()).toBe(false);

      await until(() => call.sent("pbx-dial-failure").length > 0, 15_000);
      expect(call.sent("pbx-dial-failure")[0]!.at).toBeGreaterThanOrEqual(
        seat.goneAt!,
      );
      await pass(NEXT_POLL_MS * 2);

      expect(reasons(call)).toEqual(
        lost
          ? [
              [200, "setup_failed"],
              [409, "setup_failed"],
            ]
          : [[200, "setup_failed"]],
      );
      expect(call.session()).toMatchObject({
        control_owner: "ai",
        dialog_state: "handoff_wait",
        conversation_mode: "handoff_wait",
        lease_epoch: 2,
      });
      expect(await call.status(handoffRef)).toMatchObject({
        status: "recovering",
        canCancel: true,
        mediaAcked: false,
      });
      expectOneVoice(call, seat);
      expect(call.aiListens()).toBe(true);
      expect(call.frames("ai", Date.now() - 200)).toBeGreaterThan(5);
      expect(call.sent("pbx-media-ack")).toEqual([]);
      expectNothingLeftOver(call);

      // The next operator reaches the caller under the leases that follow.
      mute = false;
      await call.claim();
      (await call.rings(2)).answer();
      await until(() => call.accepted("pbx-media-ack").length === 1);
      expect(call.session()).toMatchObject({
        control_owner: "human",
        lease_epoch: 4,
      });
      expect(await call.status(handoffRef)).toMatchObject({
        status: "connected",
      });
    },
  );

  it.each(["", " and the reply to the drop is lost"])(
    "returns the caller to the AI when the relay breaks after the owner changed%s",
    async (lost) => {
      const call = await connect({ lingerMs: [300] });
      call.intercept.set("verify", async (send) => {
        const response = await send();
        call.intercept.delete("verify");
        call.relays[0]!.socket.fire("close");
        return response;
      });
      if (lost)
        call.intercept.set("pbx-drop", async (send) => {
          await send();
          throw new Error("reply lost");
        });
      const { handoffRef, seat } = await call.ring();
      seat.answer();
      await until(() => call.sent("pbx-drop").length > 0, 15_000);
      expect(call.sent("pbx-drop")[0]!.at).toBeGreaterThanOrEqual(seat.goneAt!);
      expect(
        call.history
          .filter(({ owner }) => owner !== "ai")
          .map(({ handoff, owner, queue }) => [owner, queue, handoff]),
      ).toEqual([
        ["coordinator", "bridging", "connecting"],
        ["human", "connected", "connected"],
      ]);
      await pass(NEXT_POLL_MS * 2);

      expect(call.accepted("pbx-drop")).toHaveLength(1);
      expect(call.accepted("pbx-drop-receipt")).toHaveLength(lost ? 1 : 0);
      expect(reasons(call)).toEqual([]);
      expect(call.session()).toMatchObject({
        control_owner: "ai",
        dialog_state: "handoff_wait",
        conversation_mode: "handoff_wait",
        lease_epoch: 3,
      });
      expect(call.item(handoffRef)).toMatchObject({
        queue_status: "queued",
        agent_id: null,
        redispatch_count: 1,
        media_ack_at: null,
      });
      expect(await call.status(handoffRef)).toMatchObject({
        status: "recovering",
        canCancel: true,
        mediaAcked: false,
      });
      expectOneVoice(call, seat);
      expect(call.aiListens()).toBe(true);
      expect(call.frames("ai", Date.now() - 200)).toBeGreaterThan(5);
      expect(call.sent("pbx-media-ack")).toEqual([]);
      expectNothingLeftOver(call);

      await call.claim();
      (await call.rings(2)).answer();
      await until(() => call.accepted("pbx-media-ack").length === 1);
      expect(call.item(handoffRef).bridge_attempts).toBe(2);
      expect(call.session()).toMatchObject({
        control_owner: "human",
        lease_epoch: 5,
      });
    },
  );

  // Each step has a different record of the attempt to recover from. The first
  // hangup is lost as well, so the phone has to be ended again.
  it.each([
    ["pbx-takeover", "request", "queued", 0],
    ["pbx-takeover", "reply", "recovering", 2],
    ["pbx-completion-prepare", "request", "recovering", 2],
    ["pbx-completion-prepare", "reply", "recovering", 2],
    ["pbx-completion", "request", "recovering", 2],
    ["verify", "request", "recovering", 3],
    ["verify", "reply", "recovering", 3],
  ] as const)(
    "returns the caller to the AI after an outage at %s, %s lost",
    async (operation, lost, status, leaseEpoch) => {
      const call = await connect({ lingerMs: [1_000], lostHangups: 1 });
      call.outage(operation, lost, 8_000);
      const { handoffRef, seat } = await call.ring();
      seat.answer();
      const reported = () => [
        ...call.accepted("pbx-dial-failure"),
        ...call.accepted("pbx-drop"),
      ];
      await until(() => reported().length > 0, 15_000);
      expect(reported()[0]!.at).toBeGreaterThanOrEqual(seat.goneAt!);
      await pass(NEXT_POLL_MS * 3);

      expect(reported()).toHaveLength(1);
      expect(call.session()).toMatchObject({
        control_owner: "ai",
        dialog_state: "handoff_wait",
        conversation_mode: "handoff_wait",
        lease_epoch: leaseEpoch,
      });
      expect(await call.status(handoffRef)).toMatchObject({
        status,
        canCancel: true,
        mediaAcked: false,
      });
      expect(call.frames("seat")).toBe(0);
      expect(call.frames("ai", Date.now() - 200)).toBeGreaterThan(5);
      expect(call.aiListens()).toBe(true);
      expectNothingLeftOver(call);

      await call.claim();
      (await call.rings(2)).answer();
      await until(() => call.accepted("pbx-media-ack").length === 1);
    },
  );

  it("connects when only the reply that the human owns the call was lost", async () => {
    const call = await connect();
    call.outage("pbx-completion", "reply", 500);
    const { handoffRef, seat } = await call.ring();
    seat.answer();
    await until(() => call.accepted("pbx-media-ack").length === 1, 10_000);
    expect(await call.status(handoffRef)).toMatchObject({
      status: "connected",
    });
    expect(call.session()).toMatchObject({
      control_owner: "human",
      lease_epoch: 2,
    });
    expect(call.seats).toHaveLength(1);
  });

  /** The AI's side of the call, as the media worker keeps it. */
  async function aiRoute(call: Awaited<ReturnType<typeof connect>>) {
    const read = async () => {
      const reply = call.client.getSession(SESSION);
      await pass(REPLY_MS * 3);
      return (await reply).session;
    };
    const stopped = vi.fn();
    const route = new NativeProviderRecovery(
      { api: call.client, signal: new AbortController().signal } as never,
      await read(),
      { isTerminated: () => false } as never,
      () => true,
      vi.fn(),
      stopped,
    );
    const result = (
      name: "request_handoff" | "cancel_handoff",
      args: Row,
      data: Row,
      waiting: boolean,
    ) =>
      route.recordToolResult(
        { name, args } as never,
        name,
        {
          tool: name,
          outcome: "ok",
          correlation_ref: `exec_${name}`,
          data,
        } as never,
        waiting,
      );
    return {
      route,
      read,
      stopped,
      requested: (handoffRef: string) =>
        result(
          "request_handoff",
          {
            initiated_by: "customer_request",
            reason_summary: "乘客要求真人",
            customer_goal: "找真人客服",
          },
          {
            handoff_ref: handoffRef,
            status: "queued",
            conversation_mode: "handoff_wait",
          },
          false,
        ),
      withdrew: (handoffRef: string) =>
        result(
          "cancel_handoff",
          { handoff_ref: handoffRef },
          {
            handoff_ref: handoffRef,
            status: "cancelled",
            conversation_mode: "active",
          },
          true,
        ),
    };
  }

  it.each(["asked nothing", "used a tool"])(
    "leaves the AI, which %s while the caller waited, able to work under the new lease",
    async (before) => {
      const call = await connect({ muteRelay: () => true });
      const { route, read, stopped, requested } = await aiRoute(call);
      const { handoffRef, seat } = await call.ring();
      requested(handoffRef);
      const waited = await read();
      expect(waited).toMatchObject({ controlOwner: "ai", leaseEpoch: 0 });
      if (before === "used a tool") route.checkToolSession(waited);

      seat.answer();
      await until(() => call.accepted("pbx-takeover").length === 1);
      const takenOver = await read();
      expect(takenOver).toMatchObject({
        controlOwner: "coordinator",
        leaseEpoch: 1,
      });
      // The others were read before the takeover and arrive after it.
      for (const session of [takenOver, waited, waited])
        expect(() => route.checkToolSession(session)).toThrow("taking over");
      expect(stopped).not.toHaveBeenCalled();

      await until(() => call.accepted("pbx-dial-failure").length === 1, 15_000);
      const returned = await read();
      expect(returned).toMatchObject({ controlOwner: "ai", leaseEpoch: 2 });
      expect(() => route.checkToolSession(waited)).toThrow("taking over");
      route.checkToolSession(returned);
      expect(stopped).not.toHaveBeenCalled();

      // From here on only the new lease counts.
      for (const [index, old] of [takenOver, waited].entries()) {
        expect(() => route.checkToolSession(old)).toThrow();
        expect(stopped).toHaveBeenCalledTimes(index + 1);
      }
      route.checkToolSession(returned);
    },
  );

  it("moves the AI to a new lease only if it gets this waiting caller back", async () => {
    const call = await connect({ muteRelay: () => true });
    const { route, read, stopped, requested } = await aiRoute(call);
    const { handoffRef, seat } = await call.ring();
    requested(handoffRef);
    seat.answer();
    await until(() => call.accepted("pbx-dial-failure").length === 1, 15_000);
    const returned = await read();
    expect(returned).toMatchObject({ controlOwner: "ai", leaseEpoch: 2 });

    const next = {
      ...returned,
      leaseEpoch: 4,
      sessionVersion: returned.sessionVersion + 2,
    };
    const pending = {
      ...next,
      leaseEpoch: 3,
      controlOwner: "coordinator",
      dialogState: "handoff_pending",
      conversationMode: "connecting",
    } as const;
    const refused: Array<[string, Partial<typeof next>]> = [
      ["a human owner", { ...next, controlOwner: "human" }],
      ["a coordinator", { ...next, controlOwner: "coordinator" }],
      ["no owner", { ...next, controlOwner: "none" }],
      [
        "a call that does not wait",
        { ...next, conversationMode: "active", dialogState: "collecting" },
      ],
      ["a human on the line", { ...next, conversationMode: "human" }],
      ["an AI that connects", { ...next, conversationMode: "connecting" }],
      ["a closed call", { ...next, dialogState: "closed" }],
      ["ended media", { ...next, mediaState: "ended" }],
      ["another call", { ...next, callId: "call-2" }],
      ["another provider call", { ...next, providerCallId: "other" }],
      ["another account", { ...next, providerAccountId: "other" }],
      ["another session", { ...next, voiceSessionId: "other" }],
      ["another scope", { ...next, resourceScopeId: "other" }],
      [
        "another route",
        { ...next, routeProfileVersion: next.routeProfileVersion + 1 },
      ],
      ["no whole lease", { ...next, leaseEpoch: 2.5 }],
      ["no lease", { ...next, leaseEpoch: Number.NaN }],
      ["a takeover of another call", { ...pending, callId: "call-2" }],
      ["a takeover of a closed call", { ...pending, dialogState: "closed" }],
    ];
    // Twice: at the lease before the takeover, then at the one given back.
    for (const lease of [0, 2]) {
      for (const [name, session] of refused) {
        stopped.mockClear();
        expect(
          () => route.checkToolSession({ ...returned, ...session }),
          name,
        ).toThrow("voice_provider_recovery_rejected");
        expect(stopped, name).toHaveBeenCalledTimes(1);
      }
      stopped.mockClear();
      if (lease === 0) route.checkToolSession(returned);
    }
    for (const session of [
      { ...next, leaseEpoch: 1 },
      { ...next, leaseEpoch: 2, controlOwner: "human" as const },
      { ...next, sessionVersion: returned.sessionVersion },
      { ...next, sessionVersion: returned.sessionVersion - 1 },
    ])
      expect(() => route.checkToolSession(session)).toThrow(
        "voice_provider_recovery_rejected",
      );
    expect(stopped).toHaveBeenCalledTimes(4);

    // None of them left a trace, and the next failed takeover is followed.
    stopped.mockClear();
    route.checkToolSession(returned);
    expect(() => route.checkToolSession(pending)).toThrow("taking over");
    expect(() =>
      route.checkToolSession({
        ...pending,
        controlOwner: "human",
        dialogState: "human_controlled",
      }),
    ).toThrow("taking over");
    expect(stopped).not.toHaveBeenCalled();
    route.checkToolSession(next);
    expect(() => route.checkToolSession(returned)).toThrow();
    expect(stopped).toHaveBeenCalledTimes(1);
  });

  it.each(["never asked for a person", "withdrew the request"])(
    "does not follow another lease for a caller who %s",
    async (reason) => {
      const call = await connect();
      const { route, read, stopped, requested, withdrew } = await aiRoute(call);
      const handoffRef = await call.requestHuman();
      const waited = await read();
      if (reason === "withdrew the request") {
        requested(handoffRef);
        route.checkToolSession(waited);
        withdrew(handoffRef);
      }
      for (const [index, other] of [
        { leaseEpoch: 2 },
        {
          leaseEpoch: 1,
          controlOwner: "coordinator",
          conversationMode: "connecting",
        } as const,
      ].entries()) {
        expect(() =>
          route.checkToolSession({
            ...waited,
            ...other,
            sessionVersion: waited.sessionVersion + 2,
          }),
        ).toThrow("voice_provider_recovery_rejected");
        expect(stopped).toHaveBeenCalledTimes(index + 1);
      }
    },
  );

  it.each([0, 300, 2_000, 8_000])(
    "queues the caller again when the relay breaks during the conversation and the phone stays %i ms",
    async (lingerMs) => {
      const call = await connect({ lingerMs: [lingerMs] });
      const { handoffRef, seat } = await call.ring();
      seat.answer();
      await until(() => call.accepted("pbx-media-ack").length === 1);
      await pass(500);
      call.relays[0]!.socket.fire("close");
      await until(() => call.accepted("pbx-drop").length === 1, 15_000);
      expect(call.accepted("pbx-drop")[0]!.at).toBeGreaterThanOrEqual(
        seat.goneAt!,
      );
      await pass(NEXT_POLL_MS * 2);

      expect(call.accepted("pbx-drop")).toHaveLength(1);
      expect(call.item(handoffRef)).toMatchObject({
        queue_status: "queued",
        redispatch_count: 1,
      });
      expect(call.session()).toMatchObject({
        control_owner: "coordinator",
        dialog_state: "handoff_pending",
        lease_epoch: 3,
      });
      expect(
        call.frames("ai", call.accepted("pbx-takeover")[0]!.at + 100),
      ).toBe(0);
      expect(call.aiListens()).toBe(false);
      expectNothingLeftOver(call);

      await call.claim();
      (await call.rings(2)).answer();
      await until(() => call.accepted("pbx-media-ack").length === 2);
    },
  );

  it("does not take the ACK of an earlier conversation for a new one", async () => {
    const call = await connect();
    const { handoffRef, seat } = await call.ring();
    seat.answer();
    await until(() => call.accepted("pbx-media-ack").length === 1);
    const [firstAck] = call.accepted("pbx-media-ack");
    seat.end(16);
    await until(() => call.accepted("pbx-drop").length === 1);
    expect(await call.status(handoffRef)).toMatchObject({ mediaAcked: false });
    // It stays on record for the conversation that ended.
    expect(call.item(handoffRef).summary).toMatchObject({
      pbxEndedMediaAck: { bridgeAttempt: 1, leaseEpoch: 2, mediaAckVersion: 1 },
    });
    // These two did talk: the caller goes back to the queue, not to the AI.
    expect(call.session()).toMatchObject({ control_owner: "coordinator" });

    await call.claim();
    const second = await call.rings(2);
    const verified = new Promise<void>((resolve) => {
      call.intercept.set("verify", async (send) => {
        const response = await send();
        resolve();
        return response;
      });
    });
    second.answer();
    await until(() => call.accepted("verify").length === 2);
    await verified;
    // The second owner is committed. Its media is not confirmed yet.
    expect(call.item(handoffRef).queue_status).toBe("connected");
    expect(await call.status(handoffRef)).toMatchObject({
      status: "connecting",
      mediaAcked: false,
    });
    expect((await firstAck!.replay()).status).toBe(409);
    expect(await call.status(handoffRef)).toMatchObject({
      status: "connecting",
    });
    await until(() => call.accepted("pbx-media-ack").length === 2);
    expect(await call.status(handoffRef)).toMatchObject({
      status: "connected",
    });
  });

  it("closes the call when the caller hangs up before the media starts", async () => {
    const call = await connect({ muteRelay: () => true });
    const { handoffRef, seat } = await call.ring();
    seat.answer();
    await until(() => call.accepted("pbx-takeover").length === 1);
    await pass(500);
    call.hangUp();
    await pass(NEXT_POLL_MS);

    expect(seat.goneAt).toBeDefined();
    expect(call.session()).toMatchObject({ dialog_state: "closed" });
    expect(call.item(handoffRef).queue_status).toBe("caller_dropped");
    expect(call.sent("pbx-media-ack")).toEqual([]);
    expect(call.bridges.size).toBe(0);
  });
});
