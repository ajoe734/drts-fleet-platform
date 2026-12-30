import { randomBytes, randomUUID } from "node:crypto";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import {
  callbackOtpProvider,
  verifyCallbackContact,
} from "../voice-r03-callback-recipient-20261210/verified-callback";
import { createCallbackFixture } from "../voice-r03-callback-recipient-20261210/callback-fixture";
import { answerTranscription } from "../voice-consent-guard-coverage-20261223/transcription-wire";
import { makeSpeechMuLawFrame } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VehicleEligibilityService } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import { EventEmitter } from "node:events";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  voiceToolExecutionRequestSchema,
  voiceDialogueSnapshotContentSchema,
  type GeocodeCandidate,
  type VoiceAgentToolCall,
  type VoiceToolExecutionResult,
  type VoiceToolExecutionRequest,
} from "@drts/contracts";
import {
  composeNativeVoiceDuplexSessionFactoryForProvider,
  type NativeVoiceProviderKind,
} from "../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition";
import { VoiceDialogueState } from "../../../apps/voice-media-worker/src/dialogue/dialogue-state";
import { MEDIA_WEBSOCKET_CONNECTION_ID_VAR } from "../../../apps/voice-media-worker/src/pbx/external-media-protocol";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type {
  NativeVoiceTransportLike,
  NativeAudioDuplexSession,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import {
  type NativeVoiceCallBridgeOptions,
  attachNativeVoiceCallBridge,
  createPbxNativeAttachGate,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import {
  createNativeDuplexConfirmationReadbackAudioPlayer,
  createNativeToolCallExecutor,
} from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import {
  buildTrustedExecutionContext,
  VoiceApiClient,
  type PersistDialogueSnapshotCommand,
} from "../../../apps/voice-media-worker/src/server/voice-api-client";

class Wire extends EventEmitter implements NativeVoiceTransportLike {
  addEventListener = this.on;
  sent: string[] = [];
  send(data: string) {
    this.sent.push(data);
  }
  close = vi.fn(() => {
    this.emit("close", {});
  });
  message(frame: object) {
    this.emit("message", { data: JSON.stringify(frame) });
  }
  private sequence = 0;
  frame(event: object) {
    this.message({ event_id: String(++this.sequence), ...event });
  }
  start(id: string) {
    this.frame({
      type: "response.created",
      response: { id, status: "in_progress" },
    });
  }
  audio(id: string) {
    this.frame({
      type: "response.output_audio.delta",
      response_id: id,
      item_id: "audio-" + id,
      output_index: 0,
      content_index: 0,
      delta: Buffer.alloc(160, 0xff).toString("base64"),
    });
  }
  propose(
    id: string,
    call: string,
    name = "search_service_knowledge",
    args: object = { query: "help" },
  ) {
    this.frame({
      type: "response.function_call_arguments.done",
      response_id: id,
      call_id: call,
      item_id: "item-" + call,
      name,
      arguments: JSON.stringify(args),
      output_index: 0,
    });
  }
  outputs() {
    return this.sent
      .map((s) => JSON.parse(s))
      .filter((f) => f.item?.type === "function_call_output")
      .map((f) => [f.item.call_id, JSON.parse(f.item.output).outcome]);
  }
  ready(provider: NativeVoiceProviderKind = "openai_realtime") {
    this.emit("open", {});
    this.message(
      provider === "gemini_live"
        ? { setupComplete: {} }
        : {
            type: "session.created",
            event_id: "ready",
            session: { id: "wire" },
          },
    );
  }
}

// One pickup in the two spellings a provider may send. A reservation is made
// at most 30 days ahead, so the date follows the clock.
const pickupDay = new Date(Date.now() + 5 * 86_400_000)
  .toISOString()
  .slice(0, 10);
const PICKUP_AT = `${pickupDay}T08:30:00+08:00`;
const PICKUP_AT_UTC = `${pickupDay}T00:30:00Z`;

const bridges: { close(): void }[] = [];
afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.close();
  vi.useRealTimers();
});

function fixture() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const session = {
    voice_session_id: "voice",
    call_id: "call",
    resource_scope_id: "scope",
    route_profile_version: 2,
    lease_epoch: 3,
    session_version: 4,
    input_epoch: 1,
    pending_input: false,
    last_applied_control_sequence: 5,
    control_owner: "ai",
    dialog_state: "confirming",
    media_state: "active",
    conversation_mode: "active",
  };
  const snapshot = {
    voice_session_id: "voice",
    snapshot_id: "snap",
    session_version: 4,
    input_epoch: 1,
    media_epoch: 0,
    created_at: new Date().toISOString(),
    retention_expires_at: new Date(Date.now() + 60_000).toISOString(),
    turn_id: "turn",
    content: {
      draft_version: 1,
      confirmation_id: "old-confirmation",
      slots: {},
      slot_history: [],
      address_repairs: { pickup: 0, dropoff: 0 },
      address_history: [],
      handoff: null,
      conversation_mode: "active",
      active_task_ref: "next",
      tasks: [
        {
          task_ref: "first",
          kind: "booking",
          status: "succeeded",
          operation_ref: "op1",
          resource_refs: ["order"],
        },
        {
          task_ref: "next",
          kind: "booking",
          status: "awaiting_confirmation",
          operation_ref: "op2",
          active_proposal_ref: "old-proposal",
        },
      ],
    },
  };
  const store = {
    snapshot: snapshot as object | null,
    writes: [] as PersistDialogueSnapshotCommand[],
    reads: 0,
    execute: undefined as
      | ((
          request: VoiceToolExecutionRequest,
        ) => Promise<VoiceToolExecutionResult>)
      | undefined,
  };
  const calls: VoiceToolExecutionRequest[] = [];
  const scopes: string[][] = [];
  const statusOverride: Record<string, unknown> = {};
  const api = new VoiceApiClient(
    {
      baseUrl: "https://fixture.invalid",
      fetchImpl: async (url, init) => {
        const path = String(url);
        const body = JSON.parse(String(init?.body ?? "{}"));
        const ok = (data: unknown) => Response.json({ data });
        if (path.endsWith("/capabilities")) {
          scopes.push(body.scopes);
          return ok({ token: "capability" });
        }
        if (path.endsWith("/sessions/voice")) return ok({ session });
        if (path.endsWith("/input-resolutions")) {
          if (
            body.expectedSessionVersion !== session.session_version ||
            body.inputEpoch !== session.input_epoch ||
            body.resolution !== "relevant"
          )
            return new Response(null, { status: 409 });
          session.session_version++;
          return ok({ session });
        }
        if (path.endsWith("/dialogue-snapshot")) {
          if (init?.method === "POST") {
            if (
              body.expectedSessionVersion !== session.session_version ||
              body.inputEpoch !== session.input_epoch ||
              body.mediaEpoch !== 0 ||
              store.writes.some(
                (w) => w.expectedSessionVersion === body.expectedSessionVersion,
              )
            )
              return new Response(null, { status: 409 });
            const content = voiceDialogueSnapshotContentSchema.parse(
              body.content,
            );
            store.writes.push(body);
            store.snapshot = {
              ...snapshot,
              snapshot_id: "saved-" + session.session_version,
              session_version: session.session_version,
              input_epoch: session.input_epoch,
              turn_id: body.turnId,
              content,
            };
            return ok({ snapshot: store.snapshot, deduped: false });
          }
          store.reads++;
          return ok({ session, snapshot: store.snapshot });
        }
        if (path.endsWith("/tool-executions")) {
          const { toolCall, trustedContext } = body;
          const request = voiceToolExecutionRequestSchema.parse(body);
          calls.push(request);
          if (store.execute) return ok(await store.execute(request));
          if (toolCall.name !== "get_operation_status") {
            return ok({
              tool: toolCall.name,
              outcome: "ok",
              correlation_ref: trustedContext.executionRef,
              data:
                toolCall.name === "prepare_booking"
                  ? {
                      proposal_ref:
                        toolCall.args.task_ref === "next"
                          ? "new-proposal"
                          : "proposal-" + toolCall.args.task_ref,
                      task_ref: toolCall.args.task_ref,
                      operation_ref:
                        toolCall.args.task_ref === "next"
                          ? "op2"
                          : "op-" + toolCall.args.task_ref,
                      effect: "create_booking",
                    }
                  : toolCall.name === "present_confirmation"
                    ? {
                        proposal_ref: toolCall.args.proposal_ref,
                        confirmation_id: "test-readback",
                        authoritative_readback: "offline",
                      }
                    : {},
            });
          }
          const first = toolCall.args.operation_ref === "op1";
          return ok({
            tool: toolCall.name,
            outcome: "ok",
            correlation_ref: trustedContext.executionRef,
            data: {
              operation_ref: toolCall.args.operation_ref,
              task_ref: first ? "first" : "next",
              status: first ? "succeeded" : "drafting",
              resource_ref: first ? "order" : null,
              effect: "create_booking",
              ...statusOverride,
            },
          });
        }
        throw new Error("Unexpected API request");
      },
    },
    { getToken: async () => "workload" },
  );
  const wires: Wire[] = [];
  const transportFactory = () => {
    const wire = new Wire();
    wires.push(wire);
    return wire;
  };
  const pbx = Object.assign(new EventEmitter(), {
    start: vi.fn(),
    stop: vi.fn(),
    sendAudio: vi.fn(),
    flush: vi.fn(),
  });
  function attach() {
    for (const event of ["media.started", "call.media_attached", "media.ready"])
      pbx.emit(event, { sessionId: "voice", format: "ulaw" });
  }
  return {
    session,
    snapshot,
    store,
    wires,
    api,
    calls,
    scopes,
    pbx,
    transportFactory,
    statusOverride,
    queue: new VoiceHandoffQueueService(),
    attach,
  };
}

async function setup(
  provider: NativeVoiceProviderKind = "openai_realtime",
  boundary = fixture(),
) {
  const { pbx, api, transportFactory } = boundary;
  const access = new AbortController();
  const token = vi.fn(async () => "offline");
  const create = composeNativeVoiceDuplexSessionFactoryForProvider(provider, {
    env: {
      VOICE_NATIVE_REALTIME_API_KEY: "offline",
      VOICE_NATIVE_GEMINI_PROJECT: "fixture-abc",
    },
    vertexTokenSource: { getAccessToken: token },
    transportFactory,
  })!;
  const playReadback = vi
    .fn<NonNullable<NativeVoiceCallBridgeOptions["playConfirmationReadback"]>>()
    .mockResolvedValue(false);
  let adapter!: NativeAudioDuplexSession;
  const bridge = attachNativeVoiceCallBridge(pbx, {
    decision: { enabled: true, reason: "offline" },
    beforeAttach: createPbxNativeAttachGate(api),
    providerRecovery: { api, signal: access.signal },
    createDuplexSession: (id, fence) => (adapter = create(id, fence)),
    playConfirmationReadback: playReadback,
    executeToolCall: createNativeToolCallExecutor(api),
  });
  bridges.push(bridge);
  boundary.attach();
  await vi.advanceTimersByTimeAsync(0);
  expect(boundary.wires).toHaveLength(1);
  return {
    ...boundary,
    access,
    token,
    bridge,
    adapter,
    create,
    playReadback,
    route: bridge.get("voice")!,
  };
}

it.each(["openai_realtime", "gemini_live"] as const)(
  "restores a ready %s main route once, through the original session and read-only API",
  async (provider) => {
    const { wires, calls, scopes, route, token } = await setup(provider);
    wires[0]!.ready(provider);
    expect(route.isConnected()).toBe(true);
    wires[0]!.close();
    wires[0]!.close();
    await vi.advanceTimersByTimeAsync(1000);
    expect(wires).toHaveLength(2);
    wires[1]!.ready(provider);
    await vi.advanceTimersByTimeAsync(0);
    expect(route.isConnected()).toBe(true);
    expect(
      calls.map((c) => [
        c.toolCall,
        c.trustedContext.providerConnectionGeneration,
      ]),
    ).toEqual(
      ["op1", "op2"].map((operation_ref) => [
        { name: "get_operation_status", args: { operation_ref } },
        2,
      ]),
    );
    expect(scopes).toContainEqual(["session_execute"]);
    expect(scopes.some((s) => s.includes("order_read_bound"))).toBe(true);
    if (provider === "gemini_live") expect(token).toHaveBeenCalledTimes(2);
    const restored = wires[1]!.sent.filter((s) =>
      s.includes("APPLICATION_EVENT"),
    );
    expect(restored).toHaveLength(1);
    const frame = JSON.parse(restored[0]!);
    const text =
      provider === "gemini_live"
        ? frame.clientContent.turns[0].parts[0].text
        : frame.item.content[0].text;
    expect(text).toMatch(/^\[APPLICATION_EVENT:dialogue_restored\] /);
    expect(JSON.parse(text.slice(text.indexOf(" ") + 1))).toEqual({
      active_task_ref: "next",
      connection_generation: 2,
      confirmation_armed: false,
      tasks: [
        {
          task_ref: "first",
          kind: "booking",
          status: "succeeded",
          operation_ref: "op1",
          resource_ref: "order",
          revalidation_required: false,
        },
        {
          task_ref: "next",
          kind: "booking",
          status: "drafting",
          operation_ref: "op2",
          resource_ref: null,
          revalidation_required: true,
        },
      ],
    });
  },
);

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
type Fixture = Awaited<ReturnType<typeof setup>>;
async function drop({ wires }: Fixture) {
  wires[0]!.ready();
  wires[0]!.close();
  await tick(250);
  expect(wires).toHaveLength(2);
  return wires[1]!;
}

function inbound({ pbx }: Fixture, value = 0xff) {
  pbx.emit("audio.inbound", {
    sessionId: "voice",
    chunk: Buffer.alloc(160, value),
  });
}

function deferred() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

it.each([
  "socket first",
  "StasisEnd first",
  "during teardown",
  "backoff during teardown",
  "still live",
])("PBX opening notice with stale AI ownership and %s", async (order) => {
  const f = fixture();
  const sessionId = f.session.voice_session_id;
  const carrier = {
    application: "drts-voice",
    channel: { id: "call", name: "PJSIP/carrier-00000001" },
  };
  const external = {
    id: "external",
    name: "WebSocket/conn/1",
    channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn" },
  };
  // The peer can acknowledge a close after the asynchronous notice finishes.
  const media = new Wire();
  media.close.mockImplementation(() => {});
  const teardown = deferred();
  if (!order.includes("during teardown")) teardown.release();
  const gateway = new PbxGateway(
    {
      stasisAppName: carrier.application,
      carrierEndpointName: "carrier",
      negotiatedFormat: "ulaw",
      ariHttpBaseUrl: "https://pbx.invalid",
      ariWsBaseUrl: "wss://pbx.invalid",
      ariUsername: "offline",
      ariPassword: "offline",
    },
    {
      answerChannel: async () => {},
      hangupChannel: async () => {},
      createBridge: async (id) => ({ id }),
      destroyBridge: async () => {},
      addChannelToBridge: async () => {},
      removeChannelFromBridge: () => teardown.ready,
      createExternalMediaChannel: async () => external,
    },
    {
      admitCall: async () => ({
        sessionId,
        callAuthorityToken: "offline",
        lineCapability: {
          token: "offline",
          tokenType: "Bearer",
          expiresIn: 120,
          claims: {
            iss: "fixture",
            aud: "voice-tool-gateway",
            iat: 1700000000,
            exp: 2100000000,
            servicePrincipalId: "worker",
            voiceSessionId: sessionId,
            resourceScopeId: f.session.resource_scope_id,
            routeProfileVersion: f.session.route_profile_version,
            leaseEpoch: f.session.lease_epoch,
            scopes: ["session_execute"],
          },
        },
      }),
    },
    () => media,
    () => new Wire(),
  );
  const notice = deferred();
  const waitForNotice = vi.fn(() => notice.ready);
  const read = vi.spyOn(f.api, "getSession");
  const create = vi.fn(
    composeNativeVoiceDuplexSessionFactoryForProvider("openai_realtime", {
      env: { VOICE_NATIVE_REALTIME_API_KEY: "offline" },
      transportFactory: f.transportFactory,
    })!,
  );
  const bridge = attachNativeVoiceCallBridge(gateway, {
    decision: { enabled: true, reason: "offline" },
    beforeAttach: createPbxNativeAttachGate(f.api, waitForNotice),
    providerRecovery: { api: f.api, signal: new AbortController().signal },
    createDuplexSession: create,
  });
  onTestFinished(() => {
    bridge.close();
    gateway.stop();
    notice.release();
    teardown.release();
    media.emit("close", {});
  });
  const events: string[] = [];
  for (const name of ["call.ended", "media.closed"])
    gateway.on(name, (event) => {
      expect(event.sessionId).toBe(sessionId);
      events.push(name);
    });
  const ari = gateway.controller;
  await ari.handleEvent({
    ...carrier,
    type: "StasisStart",
    args: ["100", "200"],
  });
  media.emit("message", {
    data: "MEDIA_START connection_id:conn channel:WebSocket/conn/1 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
  });
  media.emit("message", { data: Buffer.alloc(160, 0x11) });
  await ari.handleEvent({
    type: "StasisStart",
    application: carrier.application,
    args: [sessionId],
    channel: external,
  });
  await tick();
  expect(waitForNotice).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
  media.emit("message", { data: Buffer.alloc(160, 0x22) });
  const hangup = () => ari.handleEvent({ ...carrier, type: "StasisEnd" });
  let ending: Promise<void> | undefined;
  if (order === "during teardown") ending = hangup();
  if (order === "socket first" || order === "StasisEnd first") {
    if (order === "socket first") media.emit("close", {});
    await hangup();
    expect(events).toEqual(
      order === "socket first"
        ? ["media.closed", "call.ended"]
        : ["call.ended"],
    );
    if (order === "StasisEnd first") expect(media.close).toHaveBeenCalledOnce();
  }
  notice.release();
  await tick();
  expect(read).toHaveBeenCalledTimes(2);
  expect(f.session).toMatchObject({
    control_owner: "ai",
    media_state: "active",
  });
  const expected =
    order === "still live" || order === "backoff during teardown" ? 1 : 0;
  expect(create).toHaveBeenCalledTimes(expected);
  if (order === "backoff during teardown") {
    f.wires[0]!.ready();
    f.wires[0]!.close();
    ending = hangup();
    await tick(1000);
    expect(f.wires).toHaveLength(1);
  }
  if (ending) {
    expect(events).toEqual([]);
    teardown.release();
    await ending;
    expect(events).toEqual(["call.ended"]);
  }
  if (order === "StasisEnd first") media.emit("close", {});
  gateway.emit("media.ready", { sessionId });
  gateway.emit("call.media_attached", { sessionId });
  await tick(30000);
  expect(waitForNotice).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledTimes(expected);
  expect(f.wires).toHaveLength(expected);
  if (order === "still live") {
    f.wires[0]!.ready();
    await tick();
    expect(bridge.get(sessionId)?.isConnected()).toBe(true);
    expect(
      f.wires[0]!.sent.some((s) => s.includes("input_audio_buffer.append")),
    ).toBe(false);
  } else expect(bridge.get(sessionId)).toBeUndefined();
  expect(f.store.reads).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("PBX keeps concurrent calls independent when a rejected gate settles late", async () => {
  const f = fixture();
  const gate = deferred();
  const create = vi.fn(
    composeNativeVoiceDuplexSessionFactoryForProvider("openai_realtime", {
      env: { VOICE_NATIVE_REALTIME_API_KEY: "offline" },
      transportFactory: f.transportFactory,
    })!,
  );
  const bridge = attachNativeVoiceCallBridge(f.pbx, {
    decision: { enabled: true, reason: "offline" },
    beforeAttach: (sessionId) =>
      sessionId === "waiting" ? gate.ready : undefined,
    createDuplexSession: create,
  });
  bridges.push(bridge);
  const attach = (sessionId: string) => {
    f.pbx.emit("call.media_attached", { sessionId });
    f.pbx.emit("audio.inbound", { sessionId, chunk: Buffer.alloc(160, 0x11) });
    f.pbx.emit("media.started", { sessionId, format: "ulaw" });
    f.pbx.emit("media.ready", { sessionId });
  };
  attach("waiting");
  attach("live");
  f.wires[0]!.ready();
  const live = bridge.get("live");
  expect(live?.isConnected()).toBe(true);
  f.pbx.emit("call.rejected", { channelId: "live", sessionId: "waiting" });
  f.pbx.emit("call.ended", { sessionId: "waiting" });
  attach("waiting");
  gate.release();
  await tick(30000);
  expect(bridge.get("waiting")).toBeUndefined();
  expect(bridge.get("live")).toBe(live);
  expect(live?.isConnected()).toBe(true);
  expect(create).toHaveBeenCalledOnce();
  expect(f.wires[0]!.close).not.toHaveBeenCalled();
});

it.each(["call.ended", "call.rejected", "media.closed"])(
  "PBX terminal event %s retires only the identified session before any late callbacks",
  async (event) => {
    const f = await setup();
    const original = f.wires[0]!;
    original.ready();
    const close = vi.spyOn(f.route, "close");
    for (const sessionId of [undefined, "", " ", "other"])
      f.pbx.emit(event, { sessionId, channelId: "voice" });
    expect(f.bridge.get("voice")?.isConnected()).toBe(true);
    expect(close).not.toHaveBeenCalled();
    f.pbx.emit(event, { sessionId: "voice" });
    expect(f.bridge.get("voice")).toBeUndefined();
    expect(f.adapter.isTerminated()).toBe(true);
    expect(original.close).toHaveBeenCalledOnce();
    for (const name of [event, "media.closed", "call.ended"])
      f.pbx.emit(name, { sessionId: "voice" });
    expect(close).toHaveBeenCalledOnce();
    original.start("late");
    original.audio("late");
    original.close();
    f.attach();
    inbound(f);
    await tick(30000);
    expect(f.bridge.get("voice")).toBeUndefined();
    expect(f.wires).toHaveLength(1);
    expect(f.pbx.sendAudio).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("PBX shutdown drops pending audio and removes only the bridge listeners", async () => {
  const f = await setup();
  const observed = vi.fn();
  f.pbx.on("call.ended", observed);
  f.pbx.emit("media.ready", { sessionId: "pending" });
  f.pbx.emit("audio.inbound", {
    sessionId: "pending",
    chunk: Buffer.alloc(160),
  });
  f.bridge.close();
  f.bridge.close();
  expect(f.pbx.eventNames()).toEqual(["call.ended"]);
  expect(f.pbx.listeners("call.ended")).toEqual([observed]);
  f.attach();
  await tick(30000);
  expect(f.wires).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  { voice_session_id: "other" },
  { call_id: "other" },
  { resource_scope_id: "other" },
  { route_profile_version: 3 },
  { lease_epoch: 4 },
  { control_owner: "human" },
  { dialog_state: "closed" },
  { dialog_state: "handoff_pending" },
  { conversation_mode: "handoff_wait" },
  { media_state: "ended" },
  { media_state: "connecting" },
  { media_state: "reconnecting" },
  { media_state: "invalid" },
])("never opens a replacement after authority changes to %j", async (patch) => {
  const f = await setup();
  f.wires[0]!.ready();
  f.wires[0]!.close();
  Object.assign(f.session, patch);
  await tick(1000);
  expect(f.adapter.isTerminated()).toBe(true);
  expect(f.wires).toHaveLength(1);
  expect(f.scopes).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  "no-ready",
  "explicit",
  "media-closed",
  "call.ended",
  "call.rejected",
  "revoked",
  "transfer",
  "shutdown",
] as const)("cancels backoff or skips scheduling on %s", async (reason) => {
  const f = await setup();
  const old = f.wires[0]!;
  if (reason === "no-ready") old.emit("open", {});
  else old.ready();
  if (reason === "explicit") f.adapter.terminate("closed_by_caller");
  else old.close();
  if (reason === "media-closed")
    f.pbx.emit("media.closed", { sessionId: "voice" });
  if (reason === "call.ended" || reason === "call.rejected") {
    f.pbx.emit(reason, { sessionId: "voice" });
    expect(vi.getTimerCount()).toBe(0);
  }
  if (reason === "revoked") f.access.abort();
  if (reason === "shutdown") f.bridge.close();
  if (reason === "transfer") {
    const access = f.route.fence.issueAccess("native_voice_provider")!;
    f.route.fence.transfer(access, "human", "operator");
  }
  old.start("late");
  old.audio("late");
  await tick(30000);
  expect(f.wires).toHaveLength(1);
  expect(f.pbx.sendAudio).not.toHaveBeenCalled();
  expect(f.adapter.isTerminated()).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("waits for OpenAI session_ready, keeps gap audio and queued events out, then rejects the abandoned wire", async () => {
  const f = await setup();
  const old = f.wires[0]!;
  old.ready();
  old.start("first");
  old.audio("first");
  expect(f.pbx.sendAudio).toHaveBeenCalledTimes(1);
  f.route.fence.localClear();
  f.route.fence.localClear();
  old.emit("error", {});
  old.close();
  expect(f.pbx.flush).toHaveBeenCalledTimes(3);
  f.adapter.appendApplicationEvent!({
    event_ref: "obsolete",
    session_ref: "voice",
    event_type: "confirmation_readback_completed",
    event_sequence: 0,
    occurred_at: new Date().toISOString(),
    public_projection: { marker: "old-event" },
  });
  inbound(f, 0x1e);
  await tick(250);
  const next = f.wires[1]!;
  next.emit("open", {});
  inbound(f, 0x1e);
  await tick();
  expect(f.route.isConnected()).toBe(false);
  expect(f.calls).toHaveLength(0);
  expect(next.sent).toHaveLength(1);
  next.message({
    type: "session.created",
    event_id: "ready",
    session: { id: "replacement" },
  });
  inbound(f, 0x1e);
  next.start("during");
  next.propose("during", "premature");
  next.audio("during");
  await tick();
  expect(f.route.isConnected()).toBe(true);
  expect(f.calls).toHaveLength(2);
  expect(f.calls[0]!.trustedContext.providerConnectionGeneration).toBe(2);
  expect(next.sent.join("")).not.toMatch(
    /old-event|input_audio_buffer.append|response.create/,
  );
  old.start("stale");
  old.audio("stale");
  old.propose("stale", "stale");
  next.audio("during");
  expect(f.pbx.sendAudio).toHaveBeenCalledTimes(1);
  next.start("current");
  next.audio("current");
  expect(f.pbx.sendAudio).toHaveBeenCalledTimes(2);
  inbound(f);
  expect(next.sent.at(-1)).toContain("input_audio_buffer.append");
  await tick();
  expect(f.calls).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["close", "revoke", "deadline"] as const)(
  "fences late ready callbacks on %s during reconnect",
  async (reason) => {
    const f = await setup();
    const next = await drop(f);
    if (reason === "close") f.route.close();
    if (reason === "revoke") f.access.abort();
    if (reason === "deadline") await tick(15000);
    expect(next.close).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    next.ready();
    await tick(20000);
    expect(f.route.isConnected()).toBe(false);
    expect(f.scopes).toHaveLength(0);
    expect(f.wires).toHaveLength(2);
  },
);

it("does not race a late Gemini token resolution against revocation", async () => {
  const f = await setup("gemini_live");
  const gate = deferred();
  f.token.mockImplementationOnce(async () => {
    await gate.ready;
    return "late";
  });
  f.wires[0]!.ready("gemini_live");
  f.wires[0]!.close();
  await tick(250);
  expect(f.token).toHaveBeenCalledTimes(2);
  f.access.abort();
  gate.release();
  await tick(30000);
  expect(f.wires).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("bounds setup failures even when an error also closes the socket and a duplicate close follows", async () => {
  const f = await setup();
  const next = await drop(f);
  next.emit("open", {});
  next.emit("error", {});
  next.close();
  await tick(499);
  expect(f.wires).toHaveLength(2);
  await tick(1);
  expect(f.wires).toHaveLength(3);
  f.wires[2]!.close();
  await tick(60000);
  expect(f.adapter.isTerminated()).toBe(true);
  expect(f.wires).toHaveLength(3);
  expect(f.calls).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  "null",
  "empty",
  "invalid",
  "expired",
  "wrong-call",
  "scope",
  "future",
  "handoff",
  "unavailable",
] as const)("closes without projecting a %s snapshot", async (reason) => {
  const f = await setup();
  const next = await drop(f);
  if (reason === "empty") f.snapshot.content.tasks = [];
  if (reason === "wrong-call") f.snapshot.voice_session_id = "foreign";
  if (reason === "scope") f.session.resource_scope_id = "foreign";
  if (reason === "future") f.snapshot.session_version++;
  if (reason === "expired")
    f.snapshot.retention_expires_at = new Date(0).toISOString();
  if (reason === "handoff")
    f.snapshot.content.conversation_mode = "handoff_wait";
  if (reason === "invalid") f.snapshot.content.tasks[0]!.kind = "alien";
  if (reason === "unavailable")
    vi.spyOn(f.api, "getDialogueSnapshotRestoration").mockRejectedValue(
      new Error("offline"),
    );
  if (reason === "null") {
    const original = f.api.getDialogueSnapshotRestoration.bind(f.api);
    vi.spyOn(f.api, "getDialogueSnapshotRestoration").mockImplementation(
      async (...args) => ({ ...(await original(...args)), snapshot: null }),
    );
  }
  next.ready();
  await tick();
  expect(f.calls).toEqual([]);
  expect(next.sent).toHaveLength(1);
  expect(f.adapter.isTerminated()).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  { task_ref: "other" },
  { operation_ref: "other" },
  { status: "drafting" },
  { status: "invalid" },
])("aborts on inconsistent operation response %j", async (patch) => {
  const f = await setup();
  Object.assign(f.statusOverride, patch);
  const next = await drop(f);
  next.ready();
  await tick();
  expect(f.calls).toHaveLength(1);
  expect(f.adapter.isTerminated()).toBe(true);
  expect(next.sent).toHaveLength(1);
});

it.each([
  "lease",
  "revocation",
  "media.closed",
  "call.ended",
  "handoff",
  "lost-provider",
] as const)(
  "rechecks authority before exposing any recovered data after %s during receipt read",
  async (reason) => {
    const f = await setup();
    const next = await drop(f);
    const gate = deferred();
    const execute = f.api.executeToolCall.bind(f.api);
    const read = vi
      .spyOn(f.api, "executeToolCall")
      .mockImplementationOnce(async (...args) => {
        const result = await execute(...args);
        await gate.ready;
        return result;
      });
    next.ready();
    await tick();
    expect(read).toHaveBeenCalledOnce();
    expect(f.route.isConnected()).toBe(false);
    inbound(f, 0x1e);
    if (reason === "lease") f.session.lease_epoch++;
    if (reason === "handoff") f.session.control_owner = "human";
    if (reason === "revocation") f.access.abort();
    if (reason === "media.closed" || reason === "call.ended")
      f.pbx.emit(reason, { sessionId: "voice" });
    if (reason === "lost-provider") next.close();
    gate.release();
    await tick(30000);
    expect(f.adapter.isTerminated()).toBe(true);
    expect(read.mock.calls[0]![3]?.aborted).toBe(true);
    expect(f.wires).toHaveLength(2);
    expect(next.sent).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  },
);

const booking = (task_ref: string) => ({
  task_ref,
  pickup_location_ref: "pickup",
  dropoff_location_ref: "dropoff",
  timing: { mode: "on_demand" },
  passenger_count: 1,
});

it("rejects old proposals and completed task retries, then permits fresh prepare and readback for unfinished work", async () => {
  const f = await setup();
  const next = await drop(f);
  next.ready();
  await tick();
  next.start("resumed");
  next.propose("resumed", "retry", "prepare_booking", booking("first"));
  next.propose("resumed", "stale", "present_confirmation", {
    proposal_ref: "old-proposal",
  });
  next.propose("resumed", "confirm", "respond_to_confirmation", {
    proposal_ref: "old-proposal",
    decision: "confirm",
  });
  await tick();
  expect(f.calls).toHaveLength(2);
  expect(f.playReadback).not.toHaveBeenCalled();
  expect(next.outputs()).toEqual([
    ["retry", "rejected"],
    ["stale", "rejected"],
    ["confirm", "rejected"],
  ]);
  next.propose("resumed", "fresh", "prepare_booking", booking("next"));
  next.propose("resumed", "present", "present_confirmation", {
    proposal_ref: "new-proposal",
  });
  await tick();
  expect(f.calls.slice(2).map((c) => c.toolCall.name)).toEqual([
    "prepare_booking",
    "present_confirmation",
  ]);
  expect(f.playReadback).toHaveBeenCalledOnce();
});

it("detaches a hung mutation and queued reads without sending late results or replaying caller refs", async () => {
  const f = await setup();
  // The dropped request must be verifiable without its HTTP callback.
  const d = domain(f);
  f.store.execute = d.throughGateway;
  const old = f.wires[0]!;
  old.ready();
  old.start("seed-response");
  old.propose("seed-response", "seed", "prepare_booking", {
    ...booking("seed"),
    dropoff_location_ref: "earlier-trip",
  });
  await tick();
  expect(old.outputs()).toEqual([["seed", "ok"]]);
  const gate = deferred();
  const execute = f.api.executeToolCall.bind(f.api);
  const oldCall = vi
    .spyOn(f.api, "executeToolCall")
    .mockImplementationOnce(async (...args) => {
      const result = await execute(...args);
      await gate.ready;
      return result;
    });
  inbound(f, 0x1e);
  old.start("old-response");
  old.propose("old-response", "late", "prepare_booking", booking("next"));
  old.propose("old-response", "queued");
  await tick();
  expect(oldCall).toHaveBeenCalledOnce();
  expect(f.calls.at(-1)!.trustedContext.sourceUtteranceRefs).not.toHaveLength(
    0,
  );
  old.close();
  expect(oldCall.mock.calls[0]![3]?.aborted).toBe(true);
  await tick(250);
  const next = f.wires[1]!;
  next.ready();
  await tick();
  expect(restoredPreparation(next, 1).args).toMatchObject({ task_ref: "next" });
  f.store.execute = undefined; // Unrelated knowledge service.
  next.start("fresh-response");
  next.propose("fresh-response", "new");
  await tick();
  expect(next.outputs()).toEqual([["new", "ok"]]);
  expect(f.calls.at(-1)!.trustedContext.sourceUtteranceRefs).toEqual([]);
  gate.release();
  await tick();
  expect(next.outputs()).toEqual([["new", "ok"]]);
  expect(f.calls.map((c) => c.trustedContext.providerCallId)).not.toContain(
    "queued",
  );
  expect(next.sent.join("")).not.toContain("response.create");
});

it("retires a readback during disconnect, ignores its late completion, and unblocks new audio", async () => {
  const f = await setup();
  const gate = deferred();
  f.playReadback.mockImplementationOnce(async () => {
    await gate.ready;
    return true;
  });
  const old = f.wires[0]!;
  old.ready();
  old.start("old");
  old.propose("old", "readback", "present_confirmation", {
    proposal_ref: "old-proposal",
  });
  await tick();
  expect(f.playReadback).toHaveBeenCalledOnce();
  old.close();
  expect(f.playReadback.mock.calls[0]![2].aborted).toBe(true);
  await tick(250);
  const next = f.wires[1]!;
  next.ready();
  await tick();
  next.start("fresh");
  next.audio("fresh");
  expect(f.pbx.sendAudio).toHaveBeenCalledOnce();
  gate.release();
  await tick();
  expect(next.sent.filter((s) => s.includes("APPLICATION_EVENT"))).toHaveLength(
    1,
  );
  expect(next.sent.join("")).not.toContain("old-proposal");
});

it("stops if the PBX cannot flush the abandoned output", async () => {
  const f = await setup();
  f.wires[0]!.ready();
  f.pbx.flush.mockImplementation(() => {
    throw new Error("lost leg");
  });
  f.wires[0]!.close();
  await tick(500);
  expect(f.adapter.isTerminated()).toBe(true);
  expect(f.wires).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("aborts outstanding snapshot IO immediately when the replacement disconnects", async () => {
  const f = await setup();
  const next = await drop(f);
  const gate = deferred();
  const original = f.api.getDialogueSnapshotRestoration.bind(f.api);
  const read = vi
    .spyOn(f.api, "getDialogueSnapshotRestoration")
    .mockImplementation(async (...args) => {
      const result = await original(...args);
      await gate.ready;
      return result;
    });
  next.ready();
  await tick();
  expect(read).toHaveBeenCalledOnce();
  next.close();
  expect(read.mock.calls[0]![2]?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  gate.release();
  await tick(20000);
  expect(f.wires).toHaveLength(2);
  expect(f.calls).toHaveLength(0);
});

it("terminates the isolated readback during socket open without scheduling its own recovery", async () => {
  const f = await setup();
  const cancel = new AbortController();
  const play = createNativeDuplexConfirmationReadbackAudioPlayer(
    f.pbx,
    f.create,
  );
  const playing = play(
    {
      sessionId: "voice",
      confirmationId: "test",
      text: "offline",
      result: {
        tool: "present_confirmation",
        outcome: "ok",
        data: {},
        correlation_ref: "test",
      },
    },
    cancel.signal,
  );
  const isolated = f.wires[1]!;
  expect(isolated).toBeDefined();
  cancel.abort();
  await tick();
  expect(isolated.close).toHaveBeenCalledOnce();
  expect(await playing).toBe(false);
  isolated.ready();
  await tick(30000);
  expect(f.wires).toHaveLength(2);
  expect(f.pbx.sendAudio).not.toHaveBeenCalled();
});

it("does not reset the per-call budget on success or confuse a third socket with a playback generation", async () => {
  const f = await setup();
  const second = await drop(f);
  second.ready();
  await tick();
  expect(f.route.isConnected()).toBe(true);
  second.close();
  await tick(500);
  const third = f.wires[2]!;
  third.ready();
  await tick();
  expect(f.route.isConnected()).toBe(true);
  expect(
    f.calls.map((c) => c.trustedContext.providerConnectionGeneration),
  ).toEqual([2, 2, 3, 3]);
  third.close();
  await tick(60000);
  expect(f.wires).toHaveLength(3);
  expect(f.adapter.isTerminated()).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

async function withMain(
  f: ReturnType<typeof fixture>,
  run: () => Promise<void>,
) {
  vi.resetModules();
  const start = vi.fn(async () => 0);
  vi.doMock(
    "../../../apps/voice-media-worker/src/server/media-worker-server",
    () => ({
      MediaWorkerServer: class {
        start = start;
      },
    }),
  );
  vi.doMock("../../../apps/voice-media-worker/src/pbx/pbx-gateway", () => ({
    createPbxGatewayFromEnv: () => f.pbx,
  }));
  vi.doMock(
    "../../../apps/voice-media-worker/src/server/voice-api-client-factory",
    () => ({
      createVoiceApiClient: () => f.api,
    }),
  );
  vi.doMock(
    "../../../apps/voice-media-worker/src/handoff/pbx-handoff-worker",
    () => ({
      attachPbxHandoffWorker: () => () => undefined,
    }),
  );
  vi.stubEnv("VOICE_NATIVE_ROUTE_ENABLED", "true");
  vi.stubEnv("VOICE_NATIVE_PROVIDER", "openai_realtime");
  vi.stubEnv("VOICE_NATIVE_REALTIME_API_KEY", "offline");
  vi.stubEnv("VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED", "false");
  vi.stubEnv("VOICE_PBX_RECORDING_NOTICE_DIR", "");
  const sigterm = process.listeners("SIGTERM");
  const sigint = process.listeners("SIGINT");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { main } =
      await import("../../../apps/voice-media-worker/src/server");
    await main({ nativeVoiceTransportFactory: f.transportFactory });
    expect(start).toHaveBeenCalledOnce();
    await run();
  } finally {
    f.pbx.emit("media.closed", { sessionId: "voice" });
    for (const name of ["SIGTERM", "SIGINT"] as const) {
      const prior = name === "SIGTERM" ? sigterm : sigint;
      for (const listener of process.listeners(name))
        if (!prior.includes(listener)) process.removeListener(name, listener);
    }
    log.mockRestore();
    warn.mockRestore();
    vi.unstubAllEnvs();
    vi.doUnmock(
      "../../../apps/voice-media-worker/src/server/media-worker-server",
    );
    vi.doUnmock("../../../apps/voice-media-worker/src/pbx/pbx-gateway");
    vi.doUnmock(
      "../../../apps/voice-media-worker/src/server/voice-api-client-factory",
    );
    vi.doUnmock(
      "../../../apps/voice-media-worker/src/handoff/pbx-handoff-worker",
    );
  }
}

it("wires recovery through main with the HTTP server, PBX and external IO replaced in-process", async () => {
  const f = fixture();
  await withMain(f, async () => {
    f.attach();
    await tick();
    f.wires[0]!.ready();
    f.wires[0]!.close();
    await tick(250);
    expect(f.wires).toHaveLength(2);
    f.wires[1]!.ready();
    await tick();
    expect(f.calls.map((c) => c.toolCall.name)).toEqual([
      "get_operation_status",
      "get_operation_status",
    ]);
    f.wires[1]!.start("resumed");
    f.wires[1]!.audio("resumed");
    expect(f.pbx.sendAudio).toHaveBeenCalledOnce();
  });
});

it.each(["accepted", "pending"])(
  "does not downgrade work with status %s to a draft",
  async (status) => {
    const f = await setup();
    f.snapshot.content.tasks[1]!.status = status;
    const next = await drop(f);
    next.ready();
    await tick();
    expect(f.calls).toHaveLength(2);
    expect(f.adapter.isTerminated()).toBe(true);
    expect(next.sent).toHaveLength(1);
  },
);

it("refuses a succeeded booking bound to another resource even with matching task and operation IDs", async () => {
  const f = await setup();
  f.statusOverride.resource_ref = "other-order";
  const next = await drop(f);
  next.ready();
  await tick();
  expect(f.adapter.isTerminated()).toBe(true);
  expect(next.sent).toHaveLength(1);
});

function admitted() {
  const f = fixture();
  Object.assign(f.session, {
    dialog_state: "admitted",
    media_state: "connecting",
    lease_epoch: 0,
    session_version: 1,
    input_epoch: 0,
    last_applied_control_sequence: 0,
  });
  f.snapshot.session_version = 1;
  f.snapshot.input_epoch = 0;
  return f;
}

// VoicePbxAdmissionService inserts the call identity. The remaining session
// fields come from the V0086, V0106 and V0147 admission defaults.
function beforeFirstSnapshot(openingEvents = 0) {
  const f = admitted();
  Object.assign(f.session, {
    provider_account_id: "provider",
    provider_call_id: "provider-call",
    session_version: 1 + openingEvents,
    last_applied_control_sequence: openingEvents,
    media_state: openingEvents ? "active" : "connecting",
    commit_status: "none",
    confirmation_state: "absent",
    active_confirmation_id: null,
    last_resolved_input_epoch: 0,
    dialogue_snapshot_fence_version: 0,
    dialogue_snapshot_history_unavailable_floor: 0,
    outcome: null,
    reply_language_preference: null,
  });
  f.store.snapshot = null;
  return f;
}

it.each([0, 1, 2, 3])(
  "pre-snapshot Gemini reconnect asks again after generation two is ready (%i opening events)",
  async (events) => {
    const f = await setup("gemini_live", beforeFirstSnapshot(events));
    const first = f.wires[0]!;
    first.ready("gemini_live");
    expect(f.route.isConnected()).toBe(true);
    first.close();
    await tick(250);
    const next = f.wires[1]!;
    expect(f.store.reads).toBe(0);
    next.ready("gemini_live");
    expect(f.adapter.getConnectionGeneration?.()).toBe(2);
    await tick();
    expect(f.store.reads).toBe(1);
    expect(f.store.snapshot).toBeNull();
    expect({
      connected: f.route.isConnected(),
      terminated: f.adapter.isTerminated(),
      tools: f.calls.map((c) => c.toolCall.name),
    }).toEqual({ connected: true, terminated: false, tools: [] });
    expect(f.scopes).toEqual([["session_execute"]]);
    expect(f.store.writes).toEqual([]);
    expect(f.session.session_version).toBe(1 + events);
    const messages = next.sent.slice(1).map((s) => JSON.parse(s).clientContent);
    expect(messages).toHaveLength(2);
    const restored = messages[0].turns[0].parts[0].text as string;
    expect(restored).toMatch(/^\[APPLICATION_EVENT:dialogue_restored\] /);
    expect(JSON.parse(restored.slice(restored.indexOf(" ") + 1))).toEqual({
      tasks: [],
      confirmation_armed: false,
      connection_generation: 2,
    });
    expect(messages[0].turnComplete).toBe(false);
    expect(messages[1].turnComplete).toBe(true);
    expect(messages[1].turns[0].parts[0].text).toMatch(
      /^\[CONNECTION_RESTORED\].*不代表同意.*重說.*不要呼叫 respond_to_confirmation/,
    );
  },
);

it.each([
  { session_version: 4 }, // room for a prior resolveInput and a lost snapshot
  { last_applied_control_sequence: 1 },
  { last_applied_control_sequence: 3, session_version: 5 },
  {
    last_applied_control_sequence: 3,
    session_version: 4,
    media_state: "connecting",
  },
  { last_applied_control_sequence: 4, session_version: 5 },
  { input_epoch: 1, last_resolved_input_epoch: 1 },
  { pending_input: true },
  { pending_input: undefined },
  { commit_status: "pending" },
  { commit_status: "succeeded" },
  { confirmation_state: "accepted" },
  { active_confirmation_id: "old" },
  { dialogue_snapshot_fence_version: 1 },
  { dialogue_snapshot_history_unavailable_floor: 1 },
  { provider_call_id: undefined },
  { conversation_mode: undefined },
  { dialog_state: "collecting" },
  { lease_epoch: 1 },
])(
  "pre-snapshot recovery refuses an uncertain admission %# %j",
  async (patch) => {
    const start = beforeFirstSnapshot(2);
    Object.assign(start.session, patch);
    const f = await setup("openai_realtime", start);
    const next = await drop(f);
    next.ready();
    await tick();
    expect(f.store.reads).toBe(1);
    expect(f.adapter.isTerminated()).toBe(true);
    expect(next.sent).toHaveLength(1);
    expect(f.calls).toEqual([]);
    expect(f.store.writes).toEqual([]);
  },
);

it.each(["empty", "missing"])(
  "pre-snapshot admission still rejects a stored snapshot with %s tasks",
  async (kind) => {
    const start = beforeFirstSnapshot(2);
    start.store.snapshot = {
      ...start.snapshot,
      session_version: start.session.session_version,
      content: {
        ...start.snapshot.content,
        active_task_ref: null,
        confirmation_id: null,
        tasks: kind === "empty" ? [] : undefined,
      },
    };
    const f = await setup("openai_realtime", start);
    const next = await drop(f);
    next.ready();
    await tick();
    expect(f.store.reads).toBe(1);
    expect(f.adapter.isTerminated()).toBe(true);
    expect(next.sent).toHaveLength(1);
    expect(f.calls).toEqual([]);
    expect(f.store.writes).toEqual([]);
  },
);

it.each([
  ["preflight", { confirmation_state: "awaiting_answer" }],
  ["snapshot", { provider_call_id: "other" }],
  ["snapshot", { call_id: "other" }],
  ["snapshot", { resource_scope_id: "other" }],
  ["snapshot", { conversation_mode: "handoff_wait" }],
  ["snapshot", { session_version: 3, last_applied_control_sequence: 2 }],
  ["final", { pending_input: true }],
  ["final", { commit_status: "pending" }],
  ["final", { active_confirmation_id: "late" }],
  ["final", { last_applied_control_sequence: 2 }],
  ["final", { control_owner: "human" }],
] as const)(
  "pre-snapshot recovery stops on %s drift %j",
  async (stage, patch) => {
    const f = await setup("openai_realtime", beforeFirstSnapshot(1));
    const original = { ...f.session };
    if (stage === "preflight") Object.assign(f.session, patch);
    const next = await drop(f);
    Object.assign(f.session, original);
    if (stage === "snapshot") Object.assign(f.session, patch);
    if (stage === "final") {
      const read = f.api.getDialogueSnapshotRestoration.bind(f.api);
      vi.spyOn(f.api, "getDialogueSnapshotRestoration").mockImplementationOnce(
        async (...args) => {
          const result = await read(...args);
          Object.assign(f.session, patch);
          return result;
        },
      );
    }
    next.ready();
    await tick();
    expect(f.store.reads).toBe(1);
    expect(f.adapter.isTerminated()).toBe(true);
    expect(next.sent).toHaveLength(1);
    expect(f.calls).toEqual([]);
    expect(f.store.writes).toEqual([]);
  },
);

const firstSearch = {
  mode: "search",
  field: "pickup",
  description: "Station",
};

it.each([
  ["prepare_booking", booking("next"), 1],
  [
    "prepare_booking_change",
    {
      task_ref: "next",
      booking_ref: "order",
      changes: { passenger_count: 2 },
    },
    1,
  ],
  [
    "prepare_booking_cancellation",
    { task_ref: "next", booking_ref: "order" },
    1,
  ],
  ["resolve_location", firstSearch, 1],
  ["resolve_location", firstSearch, 2],
] as const)(
  "pre-snapshot recovery never replays %s %j after losing the reply on generation %i",
  async (name, args, generation) => {
    const f = await setup("openai_realtime", beforeFirstSnapshot());
    const d = domain(f);
    f.store.execute = d.throughGateway;
    const gate = holdToolReply(f, "pending");
    f.wires[0]!.ready();
    const wire = generation === 1 ? f.wires[0]! : await replaceWire(f);
    const response = generation === 1 ? "initial" : "resumed";
    if (generation === 1) wire.start(response);
    wire.propose(response, "pending", name, args);
    wire.propose(response, "queued", "resolve_location", firstSearch);
    await tick();
    const search = name === "resolve_location";
    expect(d.locations.size).toBe(Number(search));
    expect(d.proposals.size).toBe(Number(!search));
    expect(wire.outputs()).toEqual([]);
    expect(f.store.snapshot).toBeNull();
    const reads = f.store.reads;
    wire.close();
    await tick(generation === 1 ? 250 : 500);
    const next = f.wires[generation]!;
    next.ready();
    await tick();
    expect(f.store.reads).toBe(reads + 1);
    expect(f.adapter.isTerminated()).toBe(true);
    gate.release();
    await tick();
    expect(next.sent).toHaveLength(1);
    expect(wire.outputs()).toEqual([]);
    expect(f.calls.map((c) => c.toolCall.name)).toEqual([name]);
    expect(f.calls[0]!.trustedContext.providerConnectionGeneration).toBe(
      generation,
    );
    expect(d.locations.size).toBe(Number(search));
    expect(d.rows.size).toBe(Number(!search));
    expect(d.confirmations.size).toBe(0);
    expect(f.store.writes).toEqual([]);
  },
);

it.each([
  ["present_confirmation", { proposal_ref: "old-proposal" }],
  [
    "respond_to_confirmation",
    { proposal_ref: "old-proposal", decision: "confirm" },
  ],
  [
    "request_handoff",
    {
      initiated_by: "customer_request",
      reason_summary: "agent",
      customer_goal: "change ride",
    },
  ],
] as const)(
  "pre-snapshot recovery refuses an outstanding %s without a preparation lookup",
  async (name, args) => {
    const f = await setup("openai_realtime", beforeFirstSnapshot(2));
    const gate = deferred();
    onTestFinished(gate.release);
    const execute = f.api.executeToolCall.bind(f.api);
    vi.spyOn(f.api, "executeToolCall").mockImplementationOnce(
      async (...input) => {
        const result = await execute(...input);
        await gate.ready;
        return result;
      },
    );
    const first = f.wires[0]!;
    first.ready();
    first.start("initial");
    first.propose("initial", "one", name, args);
    await tick();
    expect(f.calls.map((c) => c.toolCall.name)).toEqual([name]);
    first.close();
    await tick(250);
    const next = f.wires[1]!;
    next.ready();
    await tick();
    gate.release();
    await tick();
    expect(f.adapter.isTerminated()).toBe(true);
    expect(f.store.reads).toBe(1);
    expect(f.calls).toHaveLength(1);
    expect(first.outputs()).toEqual([]);
    expect(next.sent).toHaveLength(1);
    expect(f.playReadback).not.toHaveBeenCalled();
    expect(f.store.writes).toEqual([]);
  },
);

it.each(["saved task", "receipt only"] as const)(
  "pre-snapshot recovery rejects a missing snapshot after a %s",
  async (history) => {
    const f = await setup("openai_realtime", beforeFirstSnapshot(2));
    const first = f.wires[0]!;
    first.ready();
    first.start("initial");
    if (history === "saved task")
      first.propose("initial", "one", "prepare_booking", booking("next"));
    else
      first.propose("initial", "one", "get_operation_status", {
        operation_ref: "op1",
      });
    await tick();
    expect(first.outputs()).toEqual([["one", "ok"]]);
    const writes = Number(history === "saved task");
    expect(f.store.writes).toHaveLength(writes);
    expect(f.store.snapshot !== null).toBe(Boolean(writes));
    f.store.snapshot = null;
    first.close();
    await tick(250);
    const next = f.wires[1]!;
    next.ready();
    await tick();
    expect(f.store.reads).toBe(writes + 1);
    expect(f.adapter.isTerminated()).toBe(true);
    expect(next.sent).toHaveLength(1);
    expect(f.calls).toHaveLength(1);
    expect(f.store.writes).toHaveLength(writes);
  },
);

it("pre-snapshot recovery rejects a tool result returned before dispatch", async () => {
  const f = await setup("openai_realtime", beforeFirstSnapshot(3));
  const first = f.wires[0]!;
  first.ready();
  const issue = vi
    .spyOn(f.api, "issueCapability")
    .mockRejectedValueOnce(new Error("capability unavailable"));
  first.start("initial");
  first.propose("initial", "denied");
  await tick();
  expect(issue).toHaveBeenCalledOnce();
  expect(first.outputs()).toEqual([["denied", "unavailable"]]);
  expect(f.calls).toEqual([]);
  first.close();
  await tick(250);
  const next = f.wires[1]!;
  next.ready();
  await tick();
  expect(f.store.reads).toBe(1);
  expect(f.adapter.isTerminated()).toBe(true);
  expect(next.sent).toHaveLength(1);
  expect(f.calls).toEqual([]);
  expect(f.store.writes).toEqual([]);
});

it("pre-snapshot recovery fences both retired wires and saves only the new search", async () => {
  const f = await setup("openai_realtime", beforeFirstSnapshot());
  const d = domain(f);
  f.store.execute = d.throughGateway;
  const first = f.wires[0]!;
  first.ready();
  inbound(f, 0x1e);
  first.close();
  first.close();
  await tick(250);
  const second = f.wires[1]!;
  second.ready();
  await tick();
  expect(restoredProjection(second)).toEqual({
    connection_generation: 2,
    confirmation_armed: false,
    tasks: [],
  });
  second.close();
  await tick(500);
  const third = f.wires[2]!;
  third.ready();
  await tick();
  expect(restoredProjection(third)).toEqual({
    connection_generation: 3,
    confirmation_armed: false,
    tasks: [],
  });
  for (const stale of [first, second]) {
    stale.ready();
    stale.start("retired");
    stale.audio("retired");
    stale.propose("retired", "search", "resolve_location", firstSearch);
    stale.propose("retired", "create", "prepare_booking", booking("next"));
    stale.propose("retired", "change", "prepare_booking_change", changes);
    stale.propose("retired", "cancel", "prepare_booking_cancellation", {
      booking_ref: "order",
    });
    stale.propose("retired", "confirm", "respond_to_confirmation", {
      proposal_ref: "old-proposal",
      decision: "confirm",
    });
    stale.close();
  }
  await tick();
  expect(f.pbx.sendAudio).not.toHaveBeenCalled();
  third.start("current");
  third.audio("current");
  third.propose("current", "present", "present_confirmation", {
    proposal_ref: "old-proposal",
  });
  third.propose("current", "confirm", "respond_to_confirmation", {
    proposal_ref: "old-proposal",
    decision: "confirm",
  });
  await tick();
  expect(f.pbx.sendAudio).toHaveBeenCalledOnce();
  expect(third.outputs()).toEqual([
    ["present", "rejected"],
    ["confirm", "rejected"],
  ]);
  expect(f.playReadback).not.toHaveBeenCalled();
  expect(f.calls).toEqual([]);
  expect(f.store.writes).toEqual([]);
  third.propose("current", "search", "resolve_location", firstSearch);
  await tick();
  expect(third.outputs().at(-1)).toEqual(["search", "needs_input"]);
  expect(f.calls).toMatchObject([
    {
      toolCall: { name: "resolve_location" },
      trustedContext: {
        providerConnectionGeneration: 3,
        sourceUtteranceRefs: [],
      },
    },
  ]);
  expect(d.locations.size).toBe(1);
  expect(d.rows.size).toBe(0);
  expect(d.proposals.size).toBe(0);
  expect(f.store.writes).toHaveLength(1);
  expect(f.store.writes[0]!.content.tasks).toMatchObject([
    { status: "collecting" },
  ]);
  third.close();
  await tick(1000);
  expect(f.wires).toHaveLength(3);
  expect(f.adapter.isTerminated()).toBe(true);
});

it("VA-R06 A recovers a PBX-attached leg still reporting the admission defaults", async () => {
  const f = await setup("openai_realtime", admitted());
  const next = await drop(f);
  next.ready();
  await tick();
  expect(f.store.reads).toBe(1);
  expect(f.route.isConnected()).toBe(true);
});

it("VA-R06 C stops on a cancel receipt for a booking even if the resource matches", async () => {
  const f = await setup();
  f.statusOverride.effect = "cancel_booking";
  const next = await drop(f);
  next.ready();
  await tick();
  expect(next.sent.join("")).not.toContain("dialogue_restored");
  expect(f.adapter.isTerminated()).toBe(true);
});

it("VA-R06 D protects a draft after a later status read returns success", async () => {
  const f = await setup();
  const next = await drop(f);
  next.ready();
  await tick();
  Object.assign(f.statusOverride, {
    status: "succeeded",
    resource_ref: "order2",
  });
  next.start("resumed");
  next.propose("resumed", "check", "get_operation_status", {
    operation_ref: "op2",
  });
  next.propose("resumed", "redo", "prepare_booking", booking("next"));
  await tick();
  expect(next.outputs()).toEqual([
    ["check", "ok"],
    ["redo", "rejected"],
  ]);
  expect(
    f.calls.filter((c) => c.toolCall.name === "prepare_booking"),
  ).toHaveLength(0);
});

it.each(["active", "connecting"])(
  "VA-R06 E persists a new %s main call's own task before restoring it",
  async (media) => {
    const f = admitted();
    f.session.media_state = media;
    f.store.snapshot = null;
    await withMain(f, async () => {
      f.attach();
      await tick();
      const first = f.wires[0]!;
      first.ready();
      first.start("initial");
      first.propose("initial", "one", "prepare_booking", booking("next"));
      await tick();
      expect(first.outputs()).toEqual([["one", "ok"]]);
      first.frame({
        type: "response.done",
        response: { id: "initial", status: "completed" },
      });
      first.close();
      await tick(250);
      f.wires[1]?.ready();
      await tick();
      expect(f.store.writes).toHaveLength(1);
      expect(f.store.writes[0]?.content.tasks).toMatchObject([
        {
          taskRef: "next",
          operationRef: "op2",
          activeProposalRef: "new-proposal",
          kind: "booking",
          status: "prepared",
        },
      ]);
      expect(f.calls.map((c) => c.toolCall.name)).toEqual([
        "prepare_booking",
        "get_operation_status",
      ]);
      const next = f.wires[1]!;
      expect(next.sent.join("")).toContain("dialogue_restored");
      next.start("resumed");
      next.audio("resumed");
      expect(f.pbx.sendAudio).toHaveBeenCalledOnce();
    });
  },
);

// The API and worker see the same stored snapshot. Only storage, external
// verifiers, pricing and order reads are supplied by the fixture.
function domain(
  f: Awaited<ReturnType<typeof setup>>,
  options?: { restore?: boolean; latestSnapshot?: object | null },
) {
  f.store.snapshot = null;
  const claims = {
    voiceSessionId: "voice",
    resourceScopeId: "scope",
    routeProfileVersion: 2,
    leaseEpoch: f.session.lease_epoch,
  };
  type Intent = Parameters<VoiceBookingRepository["createOrGetTaskIntent"]>[0];
  type Proposal = Parameters<VoiceBookingRepository["createProposal"]>[0];
  const intents: Intent[] = [];
  const rows = new Map<
    string,
    Intent & { intentId: string; status: string; boundOrderId?: string }
  >();
  const receipts = new Map<string, object>();
  const confirmations = new Map<string, Record<string, unknown>>();
  const proposals = new Map<
    string,
    Proposal & { proposalId: string; status: string }
  >();
  const events: object[] = [];
  const grants: object[] = [];
  const state = {
    session: {} as Record<string, unknown>,
    receipt: null as object | null,
    command: null as object | null,
    confirmation: null as object | null,
    eligibility: "eligible_auto",
    authorizedOrders: ["order", "other"],
    refundAccess: ["order", "other"],
    extraGeoCandidates: [] as GeocodeCandidate[],
  };
  // Feed the repository its database rows, including the result reference
  // written by bindIntentResource. No precomputed refund receipt.
  const query = vi.fn(async (sql: string, args: unknown[]) => {
    if (sql.includes("FROM voice.location_task")) {
      return {
        rows: [...locations.values()]
          .filter(
            (l) =>
              l.voiceSessionId === args[0] &&
              (sql.includes("task_ref = $2")
                ? l.taskRef === args[1]
                : l.locationRef === args[1]),
          )
          .map((l) => ({ location_task_ref: l.locationTaskRef })),
      };
    }
    // Keep the V0086/V0147 binding written by present and the decision
    // written by respond, independently of the simulated live playback slot.
    if (sql.includes("INSERT INTO voice.confirmation")) {
      confirmations.set(String(args[0]), {
        voice_session_id: args[1],
        intent_id: args[2],
        action: args[4],
        snapshot_hash: args[5],
        lease_epoch: args[9],
        expires_at: new Date(String(args[11])),
        proposal_id: args[12],
        confirmation_purpose: args[13],
        state: "readback_playing",
      });
    }
    if (
      sql.includes("UPDATE voice.confirmation") &&
      sql.includes("decision = $2")
    ) {
      Object.assign(confirmations.get(String(args[0]))!, {
        state: "invalidated",
        decision: args[1],
      });
    }
    if (
      sql.includes("FROM voice.confirmation") &&
      sql.includes("ORDER BY created_at DESC")
    ) {
      return {
        rows: [...confirmations.values()]
          .reverse()
          .filter((c) => c.proposal_id === args[0])
          .slice(0, 1),
      };
    }
    if (
      sql.includes("UPDATE voice.confirmation") &&
      sql.includes("intent_id = $2")
    ) {
      for (const c of confirmations.values()) {
        if (
          c.voice_session_id === args[0] &&
          c.intent_id === args[1] &&
          (!sql.includes("proposal_id = $3") || c.proposal_id === args[2]) &&
          ["readback_playing", "awaiting_answer"].includes(String(c.state))
        )
          c.state = "invalidated";
      }
    }
    if (sql.includes("UPDATE voice.intent")) {
      const row = [...rows.values()].find((r) => r.intentId === args[0])!;
      Object.assign(row, {
        boundOrderId: args[1],
        targetResourceRef: args[2],
        status: args[3],
      });
    }
    if (sql.includes("INSERT INTO voice.command_receipt")) {
      const [command_id, intentId, brand_id, call_id, , order_id] = args;
      receipts.set(String(intentId), {
        command_id,
        brand_id,
        call_id,
        order_id,
        receipt_status: "succeeded",
      });
      return { rows: [{ command_id }] };
    }
    if (sql.includes("FROM voice.intent")) {
      const row = rows.get(String(args[1]));
      if (row && row.voiceSessionId === args[0])
        return {
          rows: [
            {
              voice_session_id: row.voiceSessionId,
              intent_id: row.intentId,
              action: row.action,
              operation_ref: row.operationRef,
              task_ref: row.taskRef,
              effect: row.effect,
              target_resource_ref: row.targetResourceRef,
              target_resource_type: row.targetResourceType,
              status: row.status,
              intent_status: row.status,
              bound_order_id: row.boundOrderId,
              ...receipts.get(row.intentId),
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
        };
    }
    if (sql.includes("FROM voice.handoff") && sql.includes("FOR SHARE")) {
      const item = await f.queue.getHandoffItem(String(args[1]));
      return {
        rows:
          item && item.voiceSessionId === args[0]
            ? [
                {
                  handoff_id: item.handoffId,
                  call_id: item.callId,
                  resource_scope_id: item.resourceScopeId,
                  queue_status: item.status,
                  handoff_status: item.handoffStatus,
                  cancelled_at: item.cancelledAt,
                  media_ack_at: item.mediaAckAt,
                  replaced_by_callback_id: item.replacedByCallbackId,
                },
              ]
            : [],
      };
    }
    if (sql.includes("JOIN voice.handoff")) {
      const active = await f.queue.findActiveForSession(String(args[0]));
      if (!active) return { rows: [] };
      return {
        rows: [...proposals.values()]
          .filter(
            (p) =>
              p.voiceSessionId === args[0] &&
              p.intentId === args[1] &&
              p.operationRef === args[2] &&
              (!sql.includes("p.status <> 'invalidated'") ||
                p.status !== "invalidated"),
          )
          .sort((a, b) => b.proposalVersion - a.proposalVersion)
          .map((p) => ({
            proposal_ref: p.proposalRef,
            proposal_version: p.proposalVersion,
            status: p.status,
            handoff_id: active.handoffId,
            call_id: active.callId,
            resource_scope_id: active.resourceScopeId,
            queue_status: active.status,
            handoff_status: active.handoffStatus,
            cancelled_at: active.cancelledAt ?? null,
            media_ack_at: active.mediaAckAt ?? null,
            replaced_by_callback_id: active.replacedByCallbackId ?? null,
          })),
      };
    }
    if (
      sql.includes("FROM voice.proposal") &&
      sql.includes("ORDER BY proposal_version DESC")
    ) {
      return {
        rows: [...proposals.values()]
          .filter(
            (p) =>
              p.voiceSessionId === args[0] &&
              p.intentId === args[1] &&
              p.operationRef === args[2],
          )
          .sort((a, b) => b.proposalVersion - a.proposalVersion)
          .map((p) => ({
            proposal_ref: p.proposalRef,
            proposal_version: p.proposalVersion,
            status: p.status,
          })),
      };
    }
    if (sql.includes("FROM voice.proposal")) {
      return {
        rows: [...proposals.values()]
          .filter(
            (p) =>
              p.voiceSessionId === args[0] &&
              p.intentId === args[1] &&
              p.operationRef === args[2] &&
              p.status === "consumed",
          )
          .map((p) => ({ proposal_ref: p.proposalRef })),
      };
    }
    if (sql.includes("FROM voice.line_binding")) {
      return {
        rows: [
          {
            line_binding_id: String(args[0] ?? "line"),
            dnis: "0255501001",
            brand_id: "brand",
          },
        ],
      };
    }
    if (sql.includes("FROM admin.feature_flags")) {
      return sql.includes("ANY($1")
        ? { rows: [] }
        : { rows: [{ enabled: false }] };
    }
    return { rows: [] };
  });
  const stored = new VoiceBookingRepository({
    isEnabled: () => true,
    query,
  } as never);
  type LocationWrite = Parameters<
    VoiceBookingRepository["upsertLocationTask"]
  >[0];
  const locations = new Map<
    string,
    LocationWrite & { resolutionVersion: number }
  >();
  const geo = {
    health: () => ({ status: "healthy", mode: "external", failClosed: false }),
    search: async ({ q }: { q: string }) => ({
      provider: "google",
      generatedAt: new Date().toISOString(),
      candidates: [
        {
          candidateId: q,
          placeId: q,
          provider: "google",
          displayName: q,
          address: q,
          confidence: "exact",
        },
        ...state.extraGeoCandidates,
      ],
    }),
    resolve: async ({ placeId }: { placeId: string }) => ({
      provider: "google",
      resolvedAt: new Date().toISOString(),
      address: {
        address: placeId,
        normalizedAddress: placeId,
        lat: placeId === "Start" ? 25.03 : placeId === "End" ? 25.06 : 25.08,
        lng: 121.56,
        placeId,
        coordinateSource: "provider_candidate",
        geocodeConfidence: "exact",
        resolvedAt: new Date().toISOString(),
      },
    }),
  };
  const repository = {
    isEnabled: () => true,
    withTransaction: async (run: (tx: object) => Promise<unknown>) =>
      run({ query }),
    bindIntentResource: stored.bindIntentResource.bind(stored),
    upsertCallResourceLink: vi.fn(),
    findSessionById: async () => ({
      ...claims,
      callId: "call",
      lineBindingId: "line",
      controlOwner: "ai",
      conversationMode: "active",
      sessionVersion: f.session.session_version,
      inputEpoch: f.session.input_epoch,
      ...state.session,
    }),
    findResourceScopeById: async () => ({
      scopeId: "scope",
      version: 1,
      brandId: "brand",
      runtimeMapping: { voiceAutoRefundMaxMinor: 100 },
      status: "active",
    }),
    invalidateProposalsForTask: async (sid: string, taskRef: string) => {
      for (const p of proposals.values())
        if (
          p.voiceSessionId === sid &&
          p.taskRef === taskRef &&
          ["prepared", "presenting", "awaiting_confirmation"].includes(p.status)
        )
          p.status = "invalidated";
    },
    findLocationTaskByRef: async (ref: string) => locations.get(ref) ?? null,
    upsertLocationTask: async (input: LocationWrite) => {
      const prior = [...locations.values()].find(
        (l) =>
          l.voiceSessionId === input.voiceSessionId &&
          l.taskRef === input.taskRef &&
          l.field === input.field,
      );
      if (
        input.expectedVersion !== undefined &&
        (prior?.locationTaskRef !== input.locationTaskRef ||
          prior.resolutionVersion !== input.expectedVersion)
      )
        return null;
      const next = {
        ...input,
        locationTaskRef: prior?.locationTaskRef ?? input.locationTaskRef,
        resolutionVersion: (prior?.resolutionVersion ?? 0) + 1,
      };
      locations.set(next.locationTaskRef, next);
      return next;
    },
    findResolvedLocationByRef: async (sid: string, locationRef: string) => {
      if (!locationRef.startsWith("locref_")) {
        // Non-geo cases use named stops instead of calling search and select.
        return {
          locationRef,
          placeId: locationRef,
          entranceId: null,
          address: { normalizedAddress: locationRef },
        };
      }
      const row = [...locations.values()].find(
        (l) => l.voiceSessionId === sid && l.locationRef === locationRef,
      );
      if (
        !row?.expiresAt ||
        Date.parse(row.expiresAt) <= Date.now() ||
        row.operationalStatus !== "eligible"
      )
        return null;
      return {
        ...row.resolvedLocation,
        pickupPlan: row.pickupPlan,
        operationalStatus: row.operationalStatus,
      };
    },
    listCallResourceLinks: async (_sid: string, type: string) => [
      { resourceRef: type === "order" ? "order" : "case" },
    ],
    listActiveIdentityGrants: async (_sid: string, purpose: string) =>
      purpose === "callback_contact"
        ? grants
        : [
            {
              purpose,
              grantRef: "grant",
              allowedResourceRefs:
                purpose === "refund_access"
                  ? state.refundAccess
                  : ["order", "other"],
            },
          ],
    createIdentityGrant: async (grant: object) => {
      grants.push(grant);
      return grant;
    },
    listApplicationEvents: async () => events,
    appendApplicationEvent: async (event: object) => {
      events.push(event);
      return event;
    },
    createOrGetTaskIntent: async (intent: Intent) => {
      intents.push(intent);
      if (rows.has(intent.operationRef))
        return stored.createOrGetTaskIntent(intent);
      rows.set(intent.operationRef, {
        ...intent,
        intentId: "id-" + intent.operationRef,
        status: intent.effect === "create_booking" ? "drafting" : "collecting",
      });
      return rows.get(intent.operationRef);
    },
    createProposal: async (p: Proposal) => {
      if (!proposals.has(p.proposalRef))
        proposals.set(p.proposalRef, {
          ...p,
          proposalId: "id-" + p.proposalRef,
          status: "prepared",
        });
      return proposals.get(p.proposalRef);
    },
    findProposalByRef: async (ref: string) => proposals.get(ref) ?? null,
    updateProposalStatus: async (id: string, status: string) => {
      const p = [...proposals.values()].find((p) => p.proposalId === id)!;
      p.status = status;
    },
    findActiveHandoffForSession: (sid: string) =>
      f.queue.findActiveForSession(sid),
    listSessionIntents: async () => [...rows.values()],
    findIntentById: async (id: string) =>
      [...rows.values()].find((row) => row.intentId === id) ?? null,
    findIntentByOperationRef: async (_session: string, ref: string) =>
      rows.get(ref) ?? null,
    findReceiptByActionKey: async () => state.command,
    findOperationReceiptByExecutionRef: async (sid: string, ref: string) =>
      state.receipt ?? stored.findOperationReceiptByExecutionRef(sid, ref),
    findActiveSessionConfirmation: async () => state.confirmation,
  };
  const sessions =
    options?.restore === false
      ? ({} as never)
      : {
          getDialogueSnapshotRestoration: (sid: string) =>
            f.api.getDialogueSnapshotRestoration(sid, "fixture"),
        };
  const executeRefund = vi.fn(async () => ({
    refundId: "refund-result",
    amountMinor: 100,
  }));
  const submitReview = vi.fn(() => ({ caseNo: "review-result" }));
  const vehicleEligibility = new VehicleEligibilityService({} as never);
  const ports = new VoiceDomainToolPorts(
    {} as never,
    geo as never,
    undefined,
    {
      repository,
      sessions,
      confirmation: new VoiceConfirmationService(
        repository as never,
        {} as never,
        {} as never,
      ),
      contacts: { getCallbackContactVersion: async () => 1 },
      commands: { enqueue: vi.fn() },
      sessionRepository: {
        findAssertedCallerPhone: async () => "0900000000",
        findLatestDialogueSnapshot: async () => options?.latestSnapshot ?? null,
      },
      drafts: {
        qualifyResolved: async (
          _sid: string,
          req: Record<string, unknown>,
        ) => ({
          bookingRequirements: req.requirements,
          bookingQualification: {
            pickup: req.pickup,
            dropoff: req.dropoff,
            timingMode: req.timingMode,
          },
        }),
      },
    } as never,
    undefined,
    undefined,
    {
      otp: callbackOtpProvider(),
      complaints: {
        createComplaintCase: submitReview,
        addComplaintCaseNote: vi.fn((caseNo: string) => ({ caseNo })),
        getComplaintCaseForOps: async () => null,
      },
      ownedMobility: {
        createVoiceOrder: async (order: object) => order,
        getOrderForRead: async (orderId: string) => ({
          orderId,
          status: "pending",
          aggregateVersion: 1,
          serviceBucket: "standard_taxi",
          serviceProductCode: "taxi_realtime",
          runtimeProfileCode: "ordinary_taxi",
          luggageCount: 0,
          bookingRequirements: {
            passengerCount: 1,
            luggageCount: 0,
            luggageSize: "standard",
            requiredCapabilities: [],
            bookerContact: { name: "Fixture", phone: "0900000000" },
            passengerContact: { name: "Fixture", phone: "0900000000" },
            driverContactRole: "passenger",
            policyVersion: "fixture-v1",
            validationReference: "fixture-ref",
          },
        }),
      },
      vehicleEligibility,
      vehicleMatrix: { loadAll: async () => vehicleEligibility.listMatrix() },
      paymentRefund: {
        executeVoicePolicyRefund: executeRefund,
        evaluateVoiceRefundEligibility: async () => ({
          eligibility: state.eligibility,
          refundableAmountMinor: 100,
          currency: "TWD",
          reason: "policy",
        }),
      },
    } as never,
  );
  const execute = ({ toolCall, trustedContext }: VoiceToolExecutionRequest) =>
    ports.executeToolCall(toolCall, {
      trustedContext,
      claims: { ...claims, scopes: f.scopes.at(-1) ?? [] } as never,
      authorizedOrderIds: state.authorizedOrders,
      signal: f.access.signal,
      verifiedCallScope: {
        lineBindingId: "line",
        resourceScope: {
          brandId: "brand",
          runtimeMapping: { voiceAutoRefundMaxMinor: 100 },
        },
      },
    });
  f.store.execute = execute;
  const throughGateway = (request: VoiceToolExecutionRequest) =>
    new VoiceToolGatewayService(
      {
        authenticate: async () => ({ ...claims, scopes: f.scopes.at(-1) }),
      } as never,
      repository as never,
      { listAuthorizedOrderIds: async () => state.authorizedOrders } as never,
      ports,
      { headers: {}, deadline: Date.now() + 10000, signal: f.access.signal },
    ).executeToolCall(request);
  const invoke = (toolCall: VoiceAgentToolCall, generation = 2, id = "two") =>
    execute({
      toolCall,
      trustedContext: buildTrustedExecutionContext({
        ...claims,
        sessionVersion: f.session.session_version,
        inputEpoch: f.session.input_epoch,
        providerConnectionGeneration: generation,
        providerCallId: id,
      }),
    });
  return {
    intents,
    locations,
    confirmations,
    throughGateway,
    grants,
    rows,
    proposals,
    state,
    invoke,
    query,
    executeRefund,
    submitReview,
    ports,
    claims,
  };
}

it("VA-R06 B revalidates on the same domain intent with a different proposal and reconciles it again", async () => {
  const f = await setup();
  const { intents, proposals, rows } = domain(f);
  const first = f.wires[0]!;
  first.ready();
  first.start("initial");
  first.propose("initial", "one", "prepare_booking", booking("next"));
  await tick();
  expect(first.outputs()).toEqual([["one", "ok"]]);
  expect(f.store.writes[0]?.content.tasks?.[0]?.operationRef).toBe(
    intents[0]!.operationRef,
  );
  first.close();
  await tick(250);
  const second = f.wires[1]!;
  second.ready();
  await tick();
  expect(f.route.isConnected()).toBe(true);
  second.start("resumed");
  const restored = restoredPreparation(second);
  second.propose("resumed", "two", restored.name, restored.args);
  await tick();
  expect(intents.map((i) => i.operationRef)).toEqual([
    intents[0]!.operationRef,
    intents[0]!.operationRef,
  ]);
  expect(proposals.size).toBe(2);
  expect(rows.size).toBe(1);
  expect(second.outputs()).toEqual([["two", "ok"]]);
  second.close();
  await tick(500);
  f.wires[2]!.ready();
  await tick();
  expect(f.route.isConnected()).toBe(true);
  expect(
    f.calls
      .filter((c) => c.toolCall.name === "get_operation_status")
      .map((c) => c.toolCall.args),
  ).toEqual([
    { operation_ref: intents[0]!.operationRef },
    { operation_ref: intents[0]!.operationRef },
  ]);
  const third = f.wires[2]!;
  third.start("again");
  const updated = restoredPreparation(third);
  third.propose("again", "three", updated.name, {
    ...updated.args,
    passenger_count: 2,
  });
  await tick();
  expect(third.outputs()).toEqual([["three", "ok"]]);
  expect(rows.size).toBe(1);
  expect(
    [...proposals.values()].map((p) => [
      p.operationRef,
      p.proposalVersion,
      p.status,
    ]),
  ).toEqual([
    [intents[0]!.operationRef, 1, "invalidated"],
    [intents[0]!.operationRef, 2, "invalidated"],
    [intents[0]!.operationRef, 3, "prepared"],
  ]);
  expect([...proposals.values()][2]?.authoritativeReadback).toContain(
    "乘客 2 位",
  );
});

const changes = {
  booking_ref: "order",
  changes: { passenger_count: 2 },
  task_ref: "next",
};
const refund = { booking_ref: "order", reason: "duplicate", task_ref: "next" };
const customerCase = {
  task_ref: "next",
  category: "complaint",
  description: "late pickup",
  booking_ref: "order",
};
it.each([
  ["prepare_booking_change", "change_booking", changes],
  [
    "prepare_booking_cancellation",
    "cancel_booking",
    { task_ref: "next", booking_ref: "order" },
  ],
  ["prepare_refund", "execute_policy_refund", refund],
  ["prepare_refund", "submit_refund_review", refund],
  [
    "prepare_customer_case",
    "create_customer_case",
    { ...customerCase, mode: "create" },
  ],
  [
    "prepare_customer_case",
    "append_customer_case",
    { ...customerCase, mode: "append", case_ref: "case" },
  ],
  [
    "prepare_callback",
    "schedule_callback",
    { task_ref: "next", callback_window: "tomorrow", pending_goal: "support" },
  ],
] as const)(
  "VA-R06 B resumes %s (%s) and replaces the expired proposal",
  async (name, effect, params) => {
    const f = await setup();
    const d = domain(f);
    const args = { ...params };
    if (effect === "submit_refund_review")
      d.state.eligibility = "review_required";
    if (name === "prepare_callback") {
      vi.stubEnv(
        "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY",
        randomBytes(32).toString("base64"),
      );
      vi.stubEnv("VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION", "offline");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      Object.assign(args, {
        contact_ref: await verifyCallbackContact((call) =>
          d.invoke(call, 1, "verify"),
        ),
      });
    }
    const first = f.wires[0]!;
    first.ready();
    first.start("initial");
    first.propose("initial", "one", name, args);
    await tick();
    expect(first.outputs()).toEqual([["one", "ok"]]);
    const original = [...d.proposals.values()][0]!;
    expect(original.effect).toBe(effect);
    original.expiresAt = new Date(Date.now() - 1).toISOString();
    first.close();
    await tick(250);
    const second = f.wires[1]!;
    second.ready();
    await tick();
    second.start("resumed");
    const restored = restoredPreparation(second);
    expect(restored.name).toBe(name);
    second.propose("resumed", "two", restored.name, restored.args);
    await tick();
    expect(d.rows.size).toBe(1);
    expect(second.outputs()).toEqual([["two", "ok"]]);
    expect(d.proposals.size).toBe(2);
    const renewed = [...d.proposals.values()][1]!;
    expect(renewed).toMatchObject({
      operationRef: original.operationRef,
      intentId: original.intentId,
      effect,
      proposalVersion: 2,
      status: "prepared",
    });
    expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(Date.now());
    expect(f.store.writes[1]?.content.tasks?.[0]?.activeProposalRef).toBe(
      renewed.proposalRef,
    );
  },
);

async function preparedDomain() {
  const f = await setup();
  const d = domain(f);
  const first = f.wires[0]!;
  first.ready();
  first.start("initial");
  first.propose("initial", "one", "prepare_booking", booking("next"));
  await tick();
  expect(first.outputs()).toEqual([["one", "ok"]]);
  return {
    ...d,
    f,
    row: [...d.rows.values()][0]!,
    proposal: [...d.proposals.values()][0]!,
  };
}
const prepare = (task = "next") =>
  voiceToolExecutionRequestSchema.shape.toolCall.parse({
    name: "prepare_booking",
    args: booking(task),
  });

async function replaceWire(f: Fixture) {
  f.wires[0]!.close();
  await tick(250);
  const wire = f.wires[1]!;
  wire.ready();
  await tick();
  wire.start("resumed");
  return wire;
}

it.each(["order", null])(
  "VA-R06 G renews an unbound %s booking awaiting confirmation and presents only the new proposal",
  async (type) => {
    const { f, row, proposal, proposals, rows, state } = await preparedDomain();
    row.targetResourceType = type;
    proposal.status = "awaiting_confirmation";
    proposal.expiresAt = new Date(Date.now() - 60_000).toISOString();
    const stored = f.store.snapshot as {
      content: { tasks: { status: string }[] };
    };
    stored.content.tasks[0]!.status = proposal.status;
    state.confirmation = {
      intentId: row.intentId,
      proposalId: proposal.proposalId,
      state: "awaiting_answer",
    };
    const wire = await replaceWire(f);
    const call = restoredPreparation(wire);
    wire.propose("resumed", "old", "present_confirmation", {
      proposal_ref: proposal.proposalRef,
    });
    wire.propose("resumed", "two", call.name, call.args);
    await tick();
    expect(wire.outputs()).toEqual([
      ["old", "rejected"],
      ["two", "ok"],
    ]);
    expect(rows.size).toBe(1);
    expect(proposals.size).toBe(2);
    expect(proposal.status).toBe("invalidated");
    const renewed = [...proposals.values()][1]!;
    expect(renewed).toMatchObject({
      taskRef: row.taskRef,
      operationRef: row.operationRef,
      intentId: row.intentId,
      proposalVersion: 2,
      status: "prepared",
    });
    expect(f.playReadback).not.toHaveBeenCalled();
    wire.propose("resumed", "read", "present_confirmation", {
      proposal_ref: renewed.proposalRef,
    });
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["read", "ok"]);
    expect(f.playReadback).toHaveBeenCalledOnce();
    expect(f.playReadback.mock.calls[0]![1]).toMatchObject({
      data: {
        proposal_ref: renewed.proposalRef,
        proposal_version: 2,
        authoritative_readback: renewed.authoritativeReadback,
      },
    });
  },
);

it.each([
  { targetResourceType: "refund" },
  { targetResourceType: "order", targetResourceRef: "order" },
  { targetResourceType: "order", boundOrderId: "order" },
  { targetResourceType: "order", status: "committed" },
  { targetResourceType: "order", voiceSessionId: "elsewhere" },
])(
  "VA-R06 G withholds and rejects a conflicting booking %j",
  async (fields) => {
    const { f, row, invoke, proposals } = await preparedDomain();
    Object.assign(row, fields);
    f.scopes.push(["session_execute", "order_read_bound"]);
    const status = await invoke({
      name: "get_operation_status",
      args: { operation_ref: row.operationRef },
    });
    expect.soft(status.data.revalidation).toBeUndefined();
    expect((await invoke(prepare())).outcome).toBe("rejected");
    expect(proposals.size).toBe(1);
  },
);

it.each([
  "foreign session",
  "foreign intent",
  "foreign call",
  "accepted confirmation",
  "pending commit",
  "expired snapshot",
  "foreign proposal",
  "missing intent",
  "wrong task",
  "wrong action",
  "wrong effect",
  "wrong target",
  "accepted",
  "pending receipt",
  "late command",
  "missing snapshot",
  "expired proposal replay",
  "lease changed",
  "conflicting operation",
])(
  "VA-R06 B refuses %s before writing a second intent or proposal",
  async (reason) => {
    const { f, state, row, proposal, rows, invoke, intents, proposals } =
      await preparedDomain();
    switch (reason) {
      case "foreign session":
        Object.assign(f.store.snapshot!, { voice_session_id: "other" });
        break;
      case "foreign call":
        state.session.callId = "different";
        break;
      case "accepted confirmation":
        state.confirmation = { intentId: row.intentId, state: "accepted" };
        break;
      case "pending commit":
        state.session.commitStatus = "pending";
        break;
      case "expired snapshot":
        Object.assign(f.store.snapshot!, {
          retention_expires_at: new Date(0).toISOString(),
        });
        break;
      case "foreign intent":
        row.voiceSessionId = "other";
        break;
      case "foreign proposal":
        proposal.voiceSessionId = "other";
        break;
      case "missing intent":
        rows.clear();
        break;
      case "wrong task":
        row.taskRef = "other";
        break;
      case "wrong action":
        row.action = "cancel_booking";
        break;
      case "wrong effect":
        row.effect = "cancel_booking";
        break;
      case "wrong target":
        row.targetResourceRef = "order";
        break;
      case "accepted":
        row.status = "committed";
        break;
      case "pending receipt":
        state.receipt = { state: "pending" };
        break;
      case "late command":
        state.command = { status: "succeeded" };
        break;
      case "missing snapshot":
        f.store.snapshot = null;
        break;
      case "lease changed":
        state.session.leaseEpoch = 8;
        break;
      case "conflicting operation":
        rows.set("other", { ...row, operationRef: "other", intentId: "other" });
        break;
      case "expired proposal replay": {
        const result = await invoke(prepare());
        expect(result.outcome).toBe("ok");
        const current = proposals.get(String(result.data.proposal_ref))!;
        current.expiresAt = new Date(Date.now() - 1).toISOString();
        expect((await invoke(prepare())).outcome).toBe("rejected");
        expect(proposals.size).toBe(2);
        return;
      }
    }
    expect((await invoke(prepare())).outcome).toBe("rejected");
    expect(intents).toHaveLength(1);
    expect(proposals.size).toBe(1);
  },
);

it("VA-R06 B keeps same-event replay idempotent but scopes reused call IDs by generation", async () => {
  const { invoke, proposal, proposals, rows } = await preparedDomain();
  const next = await invoke(prepare(), 2, "one");
  expect(next.outcome).toBe("ok");
  expect(next.data.operation_ref).toBe(proposal.operationRef);
  expect(next.data.proposal_ref).not.toBe(proposal.proposalRef);
  expect(await invoke(prepare(), 2, "one")).toEqual(next);
  expect(rows.size).toBe(1);
  expect(proposals.size).toBe(2);
});

it.each(["one", "two"])(
  "VA-R06 H revalidates a server-issued task on a new response with call ID %s exactly once",
  async (id) => {
    const f = await setup();
    const d = domain(f);
    const first = f.wires[0]!;
    first.ready();
    first.start("initial");
    const args = { ...booking(""), task_ref: undefined };
    first.propose("initial", "one", "prepare_booking", args);
    await tick();
    expect(first.outputs()).toEqual([["one", "ok"]]);
    const original = [...d.proposals.values()][0]!;
    original.expiresAt = new Date(Date.now() - 60_000).toISOString();
    const second = await replaceWire(f);
    const call = restoredPreparation(second);
    expect(call.args).toMatchObject({ task_ref: original.taskRef });
    first.propose("initial", "late", call.name, call.args);
    second.propose("initial", "one", call.name, call.args);
    await tick();
    expect(second.outputs()).toEqual([]);
    expect(f.calls).toHaveLength(2);
    second.propose("resumed", id, call.name, call.args);
    second.propose("resumed", id, call.name, call.args);
    await tick();
    expect(second.outputs()).toEqual([[id, "ok"]]);
    expect(f.calls).toHaveLength(3);
    expect(f.calls[2]?.trustedContext).toMatchObject({
      providerCallId: id,
      providerResponseId: "resumed",
      providerConnectionGeneration: 2,
    });
    expect(d.rows.size).toBe(1);
    expect(d.proposals.size).toBe(2);
    const renewed = [...d.proposals.values()][1]!;
    expect(renewed).toMatchObject({
      intentId: original.intentId,
      operationRef: original.operationRef,
      taskRef: original.taskRef,
      proposalVersion: 2,
    });
    expect(original.status).toBe("invalidated");
    second.propose("resumed", "old", "present_confirmation", {
      proposal_ref: original.proposalRef,
    });
    second.propose("resumed", "new", "present_confirmation", {
      proposal_ref: renewed.proposalRef,
    });
    await tick();
    expect(second.outputs().slice(1)).toEqual([
      ["old", "rejected"],
      ["new", "ok"],
    ]);
    expect(f.playReadback).toHaveBeenCalledOnce();
  },
);

it.each(["missing task_ref", "unknown task_ref"] as const)(
  "VA-R06 H rejects revalidation on a new response when call ID one has %s",
  async (badCase) => {
    const f = await setup();
    const d = domain(f);
    const first = f.wires[0]!;
    first.ready();
    first.start("initial");
    const args = { ...booking(""), task_ref: undefined };
    first.propose("initial", "one", "prepare_booking", args);
    await tick();
    expect(first.outputs()).toEqual([["one", "ok"]]);
    const original = [...d.proposals.values()][0]!;
    original.expiresAt = new Date(Date.now() - 60_000).toISOString();
    const second = await replaceWire(f);
    const call = restoredPreparation(second);
    second.propose(
      "resumed",
      "one",
      call.name,
      badCase === "missing task_ref"
        ? args
        : { ...call.args, task_ref: "unknown" },
    );
    await tick();
    expect(second.outputs()).toEqual([]);
    expect(f.calls).toHaveLength(2);
  },
);

it.each(["missing proof", "wrong target", "accepted", "in flight"])(
  "VA-R06 H fences reused call IDs for %s",
  async (reason) => {
    const { f, state, proposal, proposals } = await preparedDomain();
    const gate = deferred();
    if (reason === "in flight") {
      const execute = f.store.execute!;
      f.store.execute = async (req) => {
        if (req.trustedContext.providerCallId === "pending") await gate.ready;
        return execute(req);
      };
      f.wires[0]!.propose(
        "initial",
        "pending",
        "prepare_booking",
        booking("next"),
      );
      await tick();
      expect(f.calls).toHaveLength(2);
    }
    if (reason === "missing proof") proposal.status = "consumed";
    const wire = await replaceWire(f);
    if (reason === "accepted") {
      state.receipt = { state: "accepted" };
      wire.propose("resumed", "check", "get_operation_status", {
        operation_ref: proposal.operationRef,
      });
      await tick();
      expect(wire.outputs()).toEqual([["check", "ok"]]);
    }
    const before = f.calls.length;
    const id = reason === "in flight" ? "pending" : "one";
    wire.propose("resumed", id, "prepare_booking", {
      ...booking("next"),
      ...(reason === "wrong target" ? { dropoff_location_ref: "other" } : {}),
    });
    await tick();
    expect(f.calls).toHaveLength(before);
    expect(proposals.size).toBe(1);
    gate.release();
    await tick();
    expect(wire.outputs().some(([ref]) => ref === id)).toBe(false);
  },
);

it("VA-R06 B restores a legacy operation instead of recomputing a key from the new event or task", async () => {
  const { f, rows, row, proposal, invoke } = await preparedDomain();
  // Storage boundary only. Existing sessions may still hold pre-migration keys.
  const ref = "op_book_9af464a6de57";
  rows.delete(row.operationRef);
  row.operationRef = ref;
  rows.set(ref, row);
  proposal.operationRef = ref;
  const snapshot = f.store.snapshot as {
    content: { tasks: { operationRef: string }[] };
  };
  snapshot.content.tasks[0]!.operationRef = ref;
  const result = await invoke(prepare());
  expect(result).toMatchObject({ outcome: "ok", data: { operation_ref: ref } });
  expect(rows.size).toBe(1);
});

it.each(["order", "effect"])(
  "VA-R06 B refuses a changed refund %s even when both bookings are accessible",
  async (change) => {
    const f = await setup();
    const d = domain(f);
    const first = f.wires[0]!;
    first.ready();
    first.start("initial");
    first.propose("initial", "one", "prepare_refund", refund);
    await tick();
    expect(first.outputs()).toEqual([["one", "ok"]]);
    if (change === "effect") d.state.eligibility = "review_required";
    const result = await d.invoke({
      name: "prepare_refund",
      args: { ...refund, booking_ref: change === "order" ? "other" : "order" },
    });
    expect(result.outcome).toBe("rejected");
    expect(d.intents).toHaveLength(1);
    expect(d.proposals.size).toBe(1);
  },
);

it("VA-R06 B does not accept a changed payload on the same tool event", async () => {
  const { invoke, proposals } = await preparedDomain();
  const result = await invoke(prepare());
  expect(result.outcome).toBe("ok");
  const retry = await invoke(
    voiceToolExecutionRequestSchema.shape.toolCall.parse({
      name: "prepare_booking",
      args: { ...booking("next"), passenger_count: 2 },
    }),
  );
  expect(retry.outcome).toBe("rejected");
  expect(proposals.size).toBe(2);
});

it("VA-R06 B permits a distinct task after acceptance without reusing its operation", async () => {
  const { d, original } = await completedTrip(false);
  const result = await d.invoke({
    name: "prepare_booking",
    args: {
      ...booking("different"),
      timing: { mode: "on_demand" },
      dropoff_location_ref: "elsewhere",
    },
  });
  expect(result.outcome).toBe("ok");
  expect(result.data.operation_ref).not.toBe(original.operationRef);
  expect(d.rows.size).toBe(2);
});

it.each(["media.ready", "call.media_attached"])(
  "VA-R06 A requires both PBX signals, not just %s",
  async (event) => {
    const f = admitted();
    await withMain(f, async () => {
      f.pbx.emit(event, { sessionId: "voice" });
      f.pbx.emit(
        event === "media.ready" ? "call.media_attached" : "media.ready",
        { sessionId: "another" },
      );
      await tick(20000);
      expect(f.wires).toHaveLength(0);
    });
  },
);

it.each([
  { lease_epoch: 1 },
  { conversation_mode: "connecting" },
  { dialog_state: "handoff_pending" },
  { control_owner: "human" },
])("VA-R06 A refuses an attached admission after %j", async (patch) => {
  const f = await setup("openai_realtime", admitted());
  f.wires[0]!.ready();
  f.wires[0]!.close();
  Object.assign(f.session, patch);
  await tick(1000);
  expect(f.adapter.isTerminated()).toBe(true);
  expect(f.wires).toHaveLength(1);
  expect(f.store.reads).toBe(0);
});

it("VA-R06 A never falls back to the initial admission after active media", async () => {
  const f = await setup("openai_realtime", admitted());
  const second = await drop(f);
  f.session.media_state = "active";
  second.ready();
  await tick();
  expect(f.route.isConnected()).toBe(true);
  f.session.media_state = "connecting";
  second.close();
  await tick(1000);
  expect(f.adapter.isTerminated()).toBe(true);
  expect(f.wires).toHaveLength(2);
});

it.each([
  ["booking", "create_booking"],
  ["booking_cancel", "cancel_booking"],
  ["booking_change", "change_booking"],
  ["customer_case", "append_customer_case"],
  ["customer_case", "create_customer_case"],
  ["refund", "execute_policy_refund"],
  ["refund", "submit_refund_review"],
  ["callback", "schedule_callback"],
])("VA-R06 C correlates %s with %s", async (kind, effect) => {
  const f = await setup();
  for (const task of f.snapshot.content.tasks) task.kind = kind!;
  f.statusOverride.effect = effect;
  const next = await drop(f);
  next.ready();
  await tick();
  expect(f.route.isConnected()).toBe(true);
});

it.each([undefined, null, "unrecognized"])(
  "VA-R06 C closes on invalid effect %s",
  async (effect) => {
    const f = await setup();
    f.statusOverride.effect = effect;
    const next = await drop(f);
    next.ready();
    await tick();
    expect(f.adapter.isTerminated()).toBe(true);
    expect(next.sent).toHaveLength(1);
  },
);

it("VA-R06 D refuses to reopen a late success as a draft on the next disconnect", async () => {
  const f = await setup();
  const second = await drop(f);
  second.ready();
  await tick();
  Object.assign(f.statusOverride, {
    status: "succeeded",
    resource_ref: "order2",
  });
  second.start("resumed");
  second.propose("resumed", "observed", "get_operation_status", {
    operation_ref: "op2",
  });
  await tick();
  expect(second.outputs()).toEqual([["observed", "ok"]]);
  delete f.statusOverride.status;
  delete f.statusOverride.resource_ref;
  second.close();
  await tick(500);
  f.wires[2]!.ready();
  await tick();
  expect(f.wires[2]!.sent).toHaveLength(1);
  expect(f.adapter.isTerminated()).toBe(true);
});

it("VA-R06 D retires a new proposal on receipt and permits a distinct task", async () => {
  const f = await setup();
  // This separate task was already issued while collecting locations.
  f.store.snapshot = {
    ...f.snapshot,
    content: {
      ...f.snapshot.content,
      tasks: [
        ...f.snapshot.content.tasks,
        { kind: "booking", task_ref: "another", status: "collecting" },
      ],
    },
  };
  const next = await drop(f);
  next.ready();
  await tick();
  next.start("new");
  next.propose("new", "fresh", "prepare_booking", booking("next"));
  await tick();
  Object.assign(f.statusOverride, { status: "pending" });
  next.propose("new", "late", "get_operation_status", { operation_ref: "op2" });
  next.propose("new", "present", "present_confirmation", {
    proposal_ref: "new-proposal",
  });
  next.propose("new", "retry", "prepare_booking", booking("next"));
  next.propose("new", "another", "prepare_booking", {
    ...booking("another"),
    dropoff_location_ref: "elsewhere",
  });
  await tick();
  expect(next.outputs()).toEqual([
    ["fresh", "ok"],
    ["late", "ok"],
    ["present", "rejected"],
    ["retry", "rejected"],
    ["another", "ok"],
  ]);
  expect(f.playReadback).not.toHaveBeenCalled();
  expect(f.store.writes.map((w) => w.expectedSessionVersion)).toEqual([5, 6]);
  expect(f.store.writes[1]?.content.tasks).toMatchObject([
    {
      taskRef: "first",
      status: "succeeded",
      operationRef: "op1",
      resourceRefs: ["order"],
    },
    {
      taskRef: "next",
      status: "pending",
      operationRef: "op2",
      activeProposalRef: null,
    },
    { taskRef: "another", status: "prepared", operationRef: "op-another" },
  ]);
});

it.each(["cas", "write", "ack", "revoke", "drop", "lease"] as const)(
  "VA-R06 E withholds a prepared proposal if the snapshot fails at %s",
  async (reason) => {
    const f = await setup("openai_realtime", admitted());
    f.store.snapshot = null;
    const save = f.api.persistDialogueSnapshot.bind(f.api);
    const gate = deferred();
    const write = vi
      .spyOn(f.api, "persistDialogueSnapshot")
      .mockImplementation(async (...args) => {
        if (reason === "write") throw new Error("storage unavailable");
        const saved = await save(...args);
        if (reason === "ack") saved.snapshot.turnId = "other";
        if (reason === "drop" || reason === "revoke") await gate.ready;
        return saved;
      });
    if (reason === "cas")
      vi.spyOn(f.api, "resolveInput").mockRejectedValue(new Error("stale"));
    if (reason === "lease") {
      const resolve = f.api.resolveInput.bind(f.api);
      vi.spyOn(f.api, "resolveInput").mockImplementation(async (...args) => {
        const result = await resolve(...args);
        result.session.leaseEpoch++;
        return result;
      });
    }
    const first = f.wires[0]!;
    first.ready();
    first.start("initial");
    first.propose("initial", "one", "prepare_booking", booking("next"));
    await tick();
    if (reason === "drop") first.close();
    if (reason === "revoke") f.access.abort();
    gate.release();
    await tick(20000);
    expect(write).toHaveBeenCalledTimes(
      reason === "cas" || reason === "lease" ? 0 : 1,
    );
    expect(first.outputs()).toEqual([]);
    expect(f.adapter.isTerminated()).toBe(true);
    expect(f.wires).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("VA-R06 E stops when the API returns a snapshot older than the last acknowledged write", async () => {
  const f = await setup();
  const first = f.wires[0]!;
  first.ready();
  first.start("initial");
  first.propose("initial", "other", "prepare_booking", booking("another"));
  await tick();
  expect(first.outputs()).toEqual([["other", "ok"]]);
  expect(f.store.writes[0]!.expectedSessionVersion).toBe(5);
  f.store.snapshot = f.snapshot;
  first.close();
  await tick(250);
  f.wires[1]!.ready();
  await tick();
  expect(f.adapter.isTerminated()).toBe(true);
  expect(f.calls).toHaveLength(1);
});

it("VA-R06 B stops before delivering a new proposal for a mismatched operation", async () => {
  const f = await setup();
  const next = await drop(f);
  next.ready();
  await tick();
  const execute = f.api.executeToolCall.bind(f.api);
  vi.spyOn(f.api, "executeToolCall").mockImplementationOnce(async (...args) => {
    const result = await execute(...args);
    result.data.operation_ref = "other";
    return result;
  });
  next.start("new");
  next.propose("new", "retry", "prepare_booking", booking("next"));
  await tick();
  expect(f.adapter.isTerminated()).toBe(true);
  expect(next.outputs()).toEqual([]);
  expect(f.store.writes).toHaveLength(0);
});

it("VA-R06 D protects an operation first learned from an authoritative status read", async () => {
  const f = await setup();
  const first = f.wires[0]!;
  first.ready();
  first.start("initial");
  first.propose("initial", "check", "get_operation_status", {
    operation_ref: "op1",
  });
  first.propose("initial", "retry", "prepare_booking", booking("first"));
  await tick();
  expect(f.calls.map((c) => c.toolCall.name)).toEqual(["get_operation_status"]);
  expect(first.outputs()).toEqual([
    ["check", "ok"],
    ["retry", "rejected"],
  ]);
});

it("VA-R06 E stops if a later snapshot omits a protected operation", async () => {
  const f = await setup();
  const second = await drop(f);
  second.ready();
  await tick();
  expect(f.route.isConnected()).toBe(true);
  f.snapshot.content.tasks.shift();
  second.close();
  await tick(500);
  f.wires[2]!.ready();
  await tick();
  expect(f.adapter.isTerminated()).toBe(true);
  expect(f.wires[2]!.sent).toHaveLength(1);
});

it("keeps the permitted handoff-wait callback flow separate from active recovery", async () => {
  const f = await setup();
  const next = await drop(f);
  next.ready();
  await tick();
  f.session.conversation_mode = "handoff_wait";
  f.store.execute = async ({ trustedContext, toolCall }) => ({
    tool: toolCall.name,
    outcome: "ok",
    correlation_ref: trustedContext.executionRef,
    data: {
      proposal_ref: "callback-proposal",
      task_ref: "callback",
      operation_ref: "callback-op",
      effect: "schedule_callback",
    },
  });
  next.start("waiting");
  next.propose("waiting", "callback", "prepare_callback", {
    contact_ref: "verified",
    callback_window: "later",
    pending_goal: "ride",
    replace_handoff_ref: "handoff",
  });
  await tick();
  expect(next.outputs()).toEqual([["callback", "ok"]]);
  expect(f.store.writes).toHaveLength(0);
  next.close();
  await tick(1000);
  expect(f.wires).toHaveLength(2);
  expect(f.adapter.isTerminated()).toBe(true);
});

it("never mints a tool capability against a replacement lease after resumption", async () => {
  const f = await setup();
  const next = await drop(f);
  next.ready();
  await tick();
  const before = f.scopes.length;
  f.session.lease_epoch++;
  next.start("resumed");
  next.propose("resumed", "late", "prepare_booking", booking("next"));
  await tick();
  expect(f.scopes).toHaveLength(before);
  expect(f.calls).toHaveLength(2);
  expect(f.adapter.isTerminated()).toBe(true);
});
it("VA-R06 B refuses an event collision before allocating an unrelated task", async () => {
  const { invoke, rows, proposals } = await preparedDomain();
  const result = await invoke(prepare());
  expect(result.outcome).toBe("ok");
  expect((await invoke(prepare("another"))).outcome).toBe("rejected");
  expect(rows.size).toBe(1);
  expect(proposals.size).toBe(2);
});

it("VA-R06 B fences a newly receipted operation even before the first disconnect", async () => {
  const { invoke, rows, state, proposals } = await preparedDomain();
  state.receipt = { state: "pending" };
  expect((await invoke(prepare(), 1, "late")).outcome).toBe("rejected");
  expect(rows.size).toBe(1);
  expect(proposals.size).toBe(1);
});

it("VA-R06 B gives a repeated first-generation event its original deadline", async () => {
  const { invoke, proposals, proposal } = await preparedDomain();
  proposal.expiresAt = new Date(Date.now() + 30_000).toISOString();
  expect(await invoke(prepare(), 1, "one")).toMatchObject({
    outcome: "ok",
    data: {
      proposal_ref: proposal.proposalRef,
      expires_at: proposal.expiresAt,
    },
  });
  expect(proposals.size).toBe(1);
});

function restoredProjection(wire: Wire) {
  const frame = wire.sent.find((s) =>
    s.includes("APPLICATION_EVENT:dialogue_restored"),
  );
  expect(frame).toBeDefined();
  const text = JSON.parse(frame!).item.content[0].text as string;
  return JSON.parse(text.slice(text.indexOf(" ") + 1)) as {
    confirmation_armed: boolean;
    tasks: {
      task_ref: string;
      operation_ref: string;
      revalidation_required: boolean;
      revalidation?: unknown;
      locations?: GeoResult[];
      partial_preparation?: { name: string; args: Record<string, unknown> };
    }[];
  };
}

function restoredPreparation(wire: Wire, index = 0) {
  const projection = restoredProjection(wire);
  expect(projection.confirmation_armed).toBe(false);
  const task = projection.tasks[index]!;
  expect(task.revalidation_required).toBe(true);
  expect(task.revalidation).toBeDefined();
  const call = voiceToolExecutionRequestSchema.shape.toolCall.parse(
    task.revalidation,
  );
  expect(call.args).toMatchObject({ task_ref: task.task_ref });
  return call;
}

it.each([1, 2])(
  "VA-R06 F revalidates trip %i solely from the replacement wire",
  async (n) => {
    const f = await setup();
    const d = domain(f);
    const first = f.wires[0]!;
    first.ready();
    first.start("initial");
    const args = {
      ...booking("next"),
      pickup_location_ref: "pickup-" + n,
      dropoff_location_ref: "dropoff-" + n,
      passenger_count: n,
      timing:
        n === 1
          ? { mode: "on_demand" }
          : {
              mode: "scheduled",
              pickup_at: PICKUP_AT,
              time_zone: "Asia/Taipei",
            },
      luggage_count: n,
      required_capabilities: ["child_seat"],
    };
    first.propose("initial", "one", "prepare_booking", args);
    await tick();
    expect(first.outputs()).toEqual([["one", "ok"]]);
    const original = [...d.proposals.values()][0]!;
    original.expiresAt = new Date(0).toISOString();
    Object.assign(original.payload.pickupLocation as object, {
      address: "PRIVATE_ADDRESS",
      lat: 23,
    });
    first.close();
    await tick(250);
    const second = f.wires[1]!;
    second.ready();
    await tick();
    const call = restoredPreparation(second);
    expect(call).toMatchObject({ name: "prepare_booking", args });
    const projection = restoredProjection(second);
    expect(projection.tasks[0]!.operation_ref).toBe(original.operationRef);
    expect(second.sent.join("")).not.toContain(original.proposalRef);
    expect(second.sent.join("")).not.toMatch(
      /PRIVATE_ADDRESS|qualificationScope|identityGrant|authoritative_readback|intent_id|payload_hash/,
    );
    second.start("resumed");
    second.propose("resumed", "expired", "present_confirmation", {
      proposal_ref: original.proposalRef,
    });
    second.propose("resumed", "two", call.name, call.args);
    await tick();
    expect(second.outputs()).toEqual([
      ["expired", "rejected"],
      ["two", "ok"],
    ]);
    expect(d.rows.size).toBe(1);
    const renewed = [...d.proposals.values()][1]!;
    expect(renewed).toMatchObject({
      operationRef: original.operationRef,
      intentId: original.intentId,
      proposalVersion: 2,
    });
    expect(renewed.proposalRef).not.toBe(original.proposalRef);
    expect(f.playReadback).not.toHaveBeenCalled();
  },
);

async function queueOnAdmittedLeg(recovered: boolean, empty = false) {
  const start = admitted();
  if (empty) start.store.snapshot = null;
  const f = await setup("openai_realtime", start);
  const wire = recovered ? await drop(f) : f.wires[0]!;
  wire.ready();
  await tick();
  return requestOnAdmittedLeg(f, wire);
}

async function requestOnAdmittedLeg(f: Fixture, wire: Wire) {
  const findSessionById = async (id: string) =>
    (await f.api.getSession(id)).session;
  const repository = {
    findSessionById,
    casUpdateSessionControl: async (
      id: string,
      version: number,
      patch: {
        dialogState: string;
        conversationMode: string;
        controlOwner: string;
      },
    ) => {
      if (
        id !== f.session.voice_session_id ||
        version !== f.session.session_version
      )
        return null;
      Object.assign(f.session, {
        dialog_state: patch.dialogState,
        conversation_mode: patch.conversationMode,
        control_owner: patch.controlOwner,
        session_version: version + 1,
      });
      return findSessionById(id);
    },
  };
  const { queue } = f;
  const service = new VoiceHandoffService(
    repository as never,
    {
      getDialogueSnapshotRestoration: (id: string) =>
        f.api.getDialogueSnapshotRestoration(id, "fixture"),
    } as never,
    repository as never,
    queue,
  );
  const ports = new VoiceHandoffToolPorts(repository as never, service);
  f.store.execute = async ({ toolCall, trustedContext }) => {
    if (
      toolCall.name !== "request_handoff" &&
      toolCall.name !== "cancel_handoff"
    )
      throw new Error("unexpected tool");
    return ports.executeHandoffTool(toolCall, {
      trustedContext,
      claims: { voiceSessionId: "voice", leaseEpoch: 0 } as never,
      signal: f.access.signal,
    });
  };
  wire.start("handoff");
  wire.propose("handoff", "request", "request_handoff", {
    initiated_by: "customer_request",
    reason_summary: "agent",
    customer_goal: "change ride",
  });
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["request", "ok"]);
  expect(f.session.conversation_mode).toBe("handoff_wait");
  const item = await queue.findActiveForSession("voice");
  expect(item?.status).toBe("queued");
  const cancel = async () => {
    wire.propose("handoff", "cancel", "cancel_handoff", {
      handoff_ref: item!.handoffId,
    });
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["cancel", "ok"]);
    expect((await queue.getHandoffItem(item!.handoffId))?.status).toBe(
      "cancelled",
    );
    expect(f.session).toMatchObject({
      dialog_state: "collecting",
      conversation_mode: "active",
      media_state: "connecting",
      control_owner: "ai",
      lease_epoch: 0,
    });
    f.store.execute = undefined;
  };
  return { f, wire, cancel, handoffRef: item!.handoffId };
}

it.each([false, true])(
  "VA-H05 keeps tools after cancellation on the same attached leg (recovered=%s)",
  async (recovered) => {
    const { f, wire, cancel } = await queueOnAdmittedLeg(recovered);
    await cancel();
    wire.propose("handoff", "help");
    await tick();
    expect(f.calls.at(-1)?.toolCall.name).toBe("search_service_knowledge");
    expect(wire.outputs().at(-1)).toEqual(["help", "ok"]);
    expect(f.adapter.isTerminated()).toBe(false);
  },
);

it.each([false, true])(
  "VA-H05 recovers a drop immediately after cancellation (recovered=%s)",
  async (recovered) => {
    const { f, wire, cancel } = await queueOnAdmittedLeg(recovered);
    await cancel();
    wire.close();
    await tick(recovered ? 500 : 250);
    expect(f.wires).toHaveLength(recovered ? 3 : 2);
    const replacement = f.wires.at(-1)!;
    replacement.ready();
    await tick();
    expect(f.route.isConnected()).toBe(true);
    replacement.start("after");
    replacement.propose("after", "help");
    await tick();
    expect(replacement.outputs()).toEqual([["help", "ok"]]);
  },
);

it.each(["waiting", "owner", "lease", "call", "takeover", "revoked"])(
  "VA-H05 stops a replacement after %s",
  async (reason) => {
    const { f, wire, cancel } = await queueOnAdmittedLeg(false);
    if (reason !== "waiting") await cancel();
    if (reason === "owner") f.session.control_owner = "human";
    if (reason === "lease") f.session.lease_epoch++;
    if (reason === "call") f.session.call_id = "other";
    if (reason === "takeover") f.session.conversation_mode = "connecting";
    if (reason === "revoked") f.access.abort();
    wire.close();
    await tick(1000);
    expect(f.wires).toHaveLength(1);
    expect(f.adapter.isTerminated()).toBe(true);
  },
);

it.each([
  "prepare_booking_cancellation",
  "prepare_refund",
  "prepare_booking_change",
] as const)(
  "distinct targets allow server-assigned tasks for %s in both generations",
  async (name) => {
    const f = await setup();
    const d = domain(f);
    const args = (booking_ref: string) =>
      name === "prepare_booking_change"
        ? { booking_ref, changes: { passenger_count: 2 } }
        : { booking_ref, reason: "duplicate" };
    const first = f.wires[0]!;
    first.ready();
    first.start("initial");
    first.propose("initial", "one", name, args("order"));
    first.propose("initial", "two", name, args("other"));
    await tick();
    expect(first.outputs()).toEqual([
      ["one", "ok"],
      ["two", "ok"],
    ]);
    expect(new Set(d.intents.map((i) => i.taskRef)).size).toBe(2);
    expect(d.rows.size).toBe(2);
    first.close();
    await tick(250);
    const second = f.wires[1]!;
    second.ready();
    await tick();
    expect(restoredProjection(second).tasks).toHaveLength(2);
    second.start("resumed");
    second.propose("resumed", "retry", name, args("other"));
    await tick();
    expect(second.outputs()).toEqual([["retry", "rejected"]]);
    expect(f.calls.filter((c) => c.toolCall.name === name)).toHaveLength(2);
  },
);

it.each(["prepare_booking_cancellation", "prepare_refund"] as const)(
  "distinct targets keep an accepted %s fenced while allowing another order after reconnect",
  async (name) => {
    const f = await setup();
    const d = domain(f);
    const args = (booking_ref: string) => ({
      booking_ref,
      reason: "duplicate",
    });
    const first = f.wires[0]!;
    first.ready();
    first.start("initial");
    first.propose("initial", "one", name, args("order"));
    await tick();
    expect(first.outputs()).toEqual([["one", "ok"]]);
    d.state.receipt = {
      state: "succeeded",
      resourceRef: name === "prepare_refund" ? "refund-result" : "order",
    };
    first.close();
    await tick(250);
    const second = f.wires[1]!;
    second.ready();
    await tick();
    expect(restoredProjection(second).tasks[0]?.revalidation).toBeUndefined();
    second.start("resumed");
    second.propose("resumed", "repeat", name, args("order"));
    second.propose("resumed", "two", name, args("other"));
    await tick();
    expect(second.outputs()).toEqual([
      ["repeat", "rejected"],
      ["two", "ok"],
    ]);
    expect(f.calls.filter((c) => c.toolCall.name === name)).toHaveLength(2);
    expect(d.rows.size).toBe(2);
  },
);

it.each([
  "proposal session",
  "intent",
  "target task",
  "effect",
  "consumed",
  "rebook",
  "invalid timing",
  "receipt",
  "scope",
  "lease",
  "read only",
])("VA-R06 F omits draft inputs on conflicting %s", async (reason) => {
  const { f, proposal, row, state, invoke } = await preparedDomain();
  f.scopes.push(
    reason === "read only"
      ? ["order_read_bound"]
      : ["session_execute", "order_read_bound"],
  );
  if (reason === "proposal session") proposal.voiceSessionId = "another";
  if (reason === "intent") proposal.intentId = "another";
  if (reason === "target task") proposal.taskRef = "another";
  if (reason === "effect") proposal.effect = "cancel_booking";
  if (reason === "consumed") proposal.status = "consumed";
  if (reason === "rebook") proposal.payload.rebook = true;
  if (reason === "invalid timing")
    proposal.payload.timing = { mode: "on_demand", internal: "private" };
  if (reason === "receipt") state.command = { status: "pending" };
  if (reason === "scope") state.session.resourceScopeId = "another";
  if (reason === "lease") state.session.leaseEpoch = 4;
  const result = await invoke({
    name: "get_operation_status",
    args: { operation_ref: row.operationRef },
  });
  expect(result.outcome).toBe("ok");
  expect(result.data.revalidation).toBeUndefined();
  expect(JSON.stringify(result.data)).not.toContain("pickup");
});

it.each([
  { name: "prepare_booking", args: booking("other") },
  {
    name: "prepare_booking",
    args: { ...booking("next"), grant_ref: "private" },
  },
  { name: "prepare_refund", args: refund },
  { name: "present_confirmation", args: { proposal_ref: "old-proposal" } },
])(
  "VA-R06 F refuses an inconsistent or unsafe revalidation %j",
  async (revalidation) => {
    const f = await setup();
    f.statusOverride.revalidation = revalidation;
    const wire = await drop(f);
    wire.ready();
    await tick();
    expect(f.adapter.isTerminated()).toBe(true);
    expect(wire.sent.join("")).not.toContain("APPLICATION_EVENT");
  },
);

it("VA-H05 retains cancellation evidence across a real change preparation, snapshot write and drop", async () => {
  const { f, wire, cancel } = await queueOnAdmittedLeg(false);
  await cancel();
  const d = domain(f);
  wire.propose("handoff", "change", "prepare_booking_change", changes);
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["change", "ok"]);
  expect(f.store.writes).toHaveLength(1);
  wire.close();
  await tick(250);
  const next = f.wires[1]!;
  next.ready();
  await tick();
  expect(restoredPreparation(next)).toMatchObject({
    name: "prepare_booking_change",
    args: changes,
  });
  expect(d.intents).toHaveLength(1);
});

it.each(["no cancellation", "stale version", "active regression"])(
  "VA-H05 rejects collecting with %s",
  async (reason) => {
    const { f, wire, cancel } = await queueOnAdmittedLeg(false);
    if (reason === "no cancellation") {
      f.session.dialog_state = "collecting";
      f.session.conversation_mode = "active";
      f.session.session_version++;
    } else {
      if (reason === "active regression") {
        f.session.media_state = "active";
        const execute = f.store.execute;
        f.store.execute = undefined;
        wire.propose("handoff", "query");
        await tick();
        expect(wire.outputs().at(-1)).toEqual(["query", "ok"]);
        f.store.execute = execute;
        f.session.media_state = "connecting";
      } else {
        await cancel();
        f.session.session_version--;
      }
    }
    wire.propose("handoff", "unsafe");
    await tick();
    expect(f.adapter.isTerminated()).toBe(true);
    expect(wire.outputs().some(([id]) => id === "unsafe")).toBe(false);
  },
);

it.each(["prepare_booking_cancellation", "prepare_refund"] as const)(
  "distinct targets can reuse a wire call ID for a different order after reconnect (%s)",
  async (name) => {
    const f = await setup();
    const d = domain(f);
    const first = f.wires[0]!;
    first.ready();
    first.start("initial");
    first.propose("initial", "one", name, {
      booking_ref: "order",
      reason: "duplicate",
    });
    await tick();
    expect(first.outputs()).toEqual([["one", "ok"]]);
    first.propose("initial", "one", name, {
      booking_ref: "other",
      reason: "duplicate",
    });
    await tick();
    expect(f.calls).toHaveLength(1);
    first.close();
    await tick(250);
    const next = f.wires[1]!;
    next.ready();
    await tick();
    next.start("resumed");
    next.propose("resumed", "one", name, {
      booking_ref: "order",
      reason: "duplicate",
    });
    await tick();
    expect(next.outputs()).toEqual([]);
    expect(f.calls.filter((c) => c.toolCall.name === name)).toHaveLength(1);
    next.close();
    await tick(500);
    const third = f.wires[2]!;
    third.ready();
    await tick();
    third.start("resumed-2");
    third.propose("resumed-2", "one", name, {
      booking_ref: "other",
      reason: "duplicate",
    });
    await tick();
    expect(third.outputs()).toEqual([["one", "ok"]]);
    expect(new Set(d.intents.map((i) => i.taskRef)).size).toBe(2);
    expect(d.rows.size).toBe(2);
  },
);

it.each(["prepare_booking_cancellation", "prepare_refund"] as const)(
  "distinct targets preserve the original order when a %s receipt is learned first",
  async (name) => {
    const f = await setup();
    const d = domain(f);
    const args = (booking_ref: string) => ({
      booking_ref,
      reason: "duplicate",
    });
    const result = await d.invoke({ name, args: args("order") }, 1, "prior");
    expect(result.outcome).toBe("ok");
    d.state.receipt = {
      state: "succeeded",
      resourceRef: name === "prepare_refund" ? "refund-result" : "order",
    };
    const wire = f.wires[0]!;
    wire.ready();
    wire.start("initial");
    wire.propose("initial", "receipt", "get_operation_status", {
      operation_ref: result.data.operation_ref,
    });
    await tick();
    wire.propose("initial", "repeat", name, {
      ...args("order"),
      reason: "retry",
    });
    wire.propose("initial", "new", name, args("other"));
    await tick();
    expect(wire.outputs()).toEqual([
      ["receipt", "ok"],
      ["repeat", "rejected"],
      ["new", "ok"],
    ]);
    expect(f.calls.filter((c) => c.toolCall.name === name)).toHaveLength(1);
    expect(d.rows.size).toBe(2);
  },
);

async function completedRefund(
  eligibility: "eligible_auto" | "review_required",
) {
  const f = await setup();
  const d = domain(f);
  d.state.eligibility = eligibility;
  const prepared = await d.invoke(
    {
      name: "prepare_refund",
      args: { booking_ref: "order", reason: "duplicate" },
    },
    1,
    "prior",
  );
  expect(prepared.outcome).toBe("ok");
  return confirmRefund(f, d, String(prepared.data.proposal_ref));
}

async function confirmProposal(
  f: Fixture,
  d: ReturnType<typeof domain>,
  proposal_ref: string,
) {
  const proposal = d.proposals.get(proposal_ref)!;
  const presented = await d.invoke(
    {
      name: "present_confirmation",
      args: { proposal_ref },
    },
    1,
    "read",
  );
  expect(presented.outcome).toBe("ok");
  const confirmationId = String(presented.data.confirmation_id);
  // Simulate completed playback and the trusted worker's post-playback turn.
  d.state.confirmation = {
    confirmationId,
    intentId: proposal.intentId,
    proposalId: proposal.proposalId,
    confirmationPurpose: proposal.confirmationPurpose,
    state: "awaiting_answer",
    armedAfterPlaybackSeq: 1,
    playbackGeneration: 1,
    evidence: { armedAtInputEpoch: f.session.input_epoch },
  };
  const confirmed = await f.store.execute!({
    toolCall: {
      name: "respond_to_confirmation",
      args: { proposal_ref, decision: "confirm" },
    },
    trustedContext: buildTrustedExecutionContext({
      voiceSessionId: "voice",
      resourceScopeId: "scope",
      routeProfileVersion: 2,
      leaseEpoch: f.session.lease_epoch,
      sessionVersion: f.session.session_version,
      inputEpoch: f.session.input_epoch,
      providerCallId: "confirm",
      sourceUtteranceRefs: ["answer"],
      confirmationUtterance: {
        requestId: randomUUID(),
        providerResponseId: "resp_confirm",
        providerItemId: "item",
        providerCallId: "confirm",
        sourceUtteranceRef: "answer",
        callerLegId: "voice",
        confirmationId,
        startedAfterPlaybackSeq: 1,
        playbackGeneration: 1,
        echoFiltered: true,
      },
    }),
  });
  expect(confirmed).toMatchObject({
    outcome: "ok",
    data: { receipt_status: "succeeded" },
  });
  d.state.confirmation = null;
  expect(proposal.status).toBe("consumed");
  return confirmed;
}

async function confirmRefund(
  f: Fixture,
  d: ReturnType<typeof domain>,
  proposal_ref: string,
) {
  const proposal = d.proposals.get(proposal_ref)!;
  await confirmProposal(f, d, proposal_ref);
  const automatic = d.state.eligibility === "eligible_auto";
  expect(d.executeRefund).toHaveBeenCalledTimes(automatic ? 1 : 0);
  expect(d.submitReview).toHaveBeenCalledTimes(automatic ? 0 : 1);
  expect(proposal.status).toBe("consumed");
  const resultRef = automatic ? "refund-result" : "review-result";
  expect(d.rows.get(proposal.operationRef)).toMatchObject({
    status: "committed",
    targetResourceRef: resultRef,
  });
  return { f, d, proposal, resultRef };
}

it.each([
  ["eligible_auto", false],
  ["review_required", false],
  ["eligible_auto", true],
  ["review_required", true],
] as const)(
  "VA-R06 I learns the original order from a completed %s receipt (replacement %s)",
  async (eligibility, replace) => {
    const { f, d, proposal, resultRef } = await completedRefund(eligibility);
    let wire = f.wires[0]!;
    wire.ready();
    if (replace) {
      wire.start("initial");
      wire.propose("initial", "trip", "prepare_booking", booking("trip"));
      await tick();
      expect(wire.outputs()).toEqual([["trip", "ok"]]);
      wire = await replaceWire(f);
    } else {
      wire.start("resumed");
    }
    wire.propose("resumed", "receipt", "get_operation_status", {
      operation_ref: proposal.operationRef,
    });
    await tick();
    const status = wire.sent
      .map((s) => JSON.parse(s))
      .find((frame) => frame.item?.call_id === "receipt");
    const data = JSON.parse(status.item.output).data;
    expect(data).toMatchObject({
      status: "succeeded",
      resource_ref: resultRef,
      effect: proposal.effect,
    });
    expect(data.revalidation).toBeUndefined();
    expect.soft(data.target_booking_ref).toBe("order");
    expect(
      d.query.mock.calls.find(([sql]) =>
        sql.includes("FROM voice.proposal"),
      )?.[1],
    ).toEqual(["voice", proposal.intentId, proposal.operationRef]);
    for (const [id, booking_ref] of [
      ["repeat", "order"],
      ["new", "other"],
    ] as const)
      wire.propose("resumed", id, "prepare_refund", {
        booking_ref,
        reason: "duplicate",
      });
    await tick();
    expect(wire.outputs()).toEqual([
      ["receipt", "ok"],
      ["repeat", "rejected"],
      ["new", "ok"],
    ]);
    expect(
      f.calls
        .filter((c) => c.toolCall.name === "prepare_refund")
        .map((c) => c.toolCall.args),
    ).toEqual([{ booking_ref: "other", reason: "duplicate" }]);
    expect(
      [...d.rows.values()].filter((r) => r.effect === proposal.effect),
    ).toHaveLength(2);
    expect(
      d.executeRefund.mock.calls.length + d.submitReview.mock.calls.length,
    ).toBe(1);
    // The read must not take a new turn. The next mutation should carry
    // both the previously unseen receipt and the new order into recovery.
    expect(f.store.writes).toHaveLength(replace ? 2 : 1);
    wire.close();
    await tick(replace ? 500 : 250);
    const next = f.wires.at(-1)!;
    next.ready();
    await tick();
    expect(f.route.isConnected()).toBe(true);
    const tasks = restoredProjection(next).tasks;
    expect(tasks).toContainEqual(
      expect.objectContaining({
        operation_ref: proposal.operationRef,
        status: "succeeded",
        resource_ref: resultRef,
        revalidation_required: false,
      }),
    );
    expect(tasks).toContainEqual(
      expect.objectContaining({
        revalidation: expect.objectContaining({
          name: "prepare_refund",
          args: expect.objectContaining({ booking_ref: "other" }),
        }),
      }),
    );
  },
);

it.each([
  "order access",
  "refund grant",
  "foreign proposal",
  "different operation",
  "different effect",
  "different target",
  "missing",
  "ambiguous",
])(
  "VA-R06 I never substitutes the refund result ID for the original order on %s",
  async (reason) => {
    const { f, d, proposal, resultRef } =
      await completedRefund("eligible_auto");
    const operation_ref = proposal.operationRef;
    // The result ID even collides with an authorized order in this case.
    d.state.authorizedOrders.push(resultRef);
    d.state.refundAccess.push(resultRef);
    if (reason === "order access") d.state.authorizedOrders.shift();
    if (reason === "refund grant") d.state.refundAccess.shift();
    if (reason === "foreign proposal") proposal.voiceSessionId = "another";
    if (reason === "different operation") proposal.operationRef = "another";
    if (reason === "different effect") proposal.effect = "submit_refund_review";
    if (reason === "different target") proposal.payload.bookingRef = "other";
    if (reason === "missing") d.proposals.clear();
    if (reason === "ambiguous")
      d.proposals.set("second", { ...proposal, proposalRef: "second" });
    f.scopes.push(["session_execute", "order_read_bound"]);
    const status = await d.invoke(
      { name: "get_operation_status", args: { operation_ref } },
      1,
      "receipt",
    );
    expect(status.outcome).toBe("ok");
    expect(status.data.resource_ref).toBe(resultRef);
    expect(status.data.target_booking_ref).toBeUndefined();
    expect(status.data.revalidation).toBeUndefined();
    const wire = f.wires[0]!;
    wire.ready();
    wire.start("receipt");
    wire.propose("receipt", "lookup", "get_operation_status", {
      operation_ref,
    });
    wire.propose("receipt", "retry", "prepare_refund", {
      booking_ref: "order",
      reason: "duplicate",
    });
    await tick();
    expect(wire.outputs()).toEqual([
      ["lookup", "ok"],
      ["retry", "rejected"],
    ]);
    expect(f.calls).toHaveLength(1);
  },
);

it.each(["prepare_booking", "prepare_customer_case"] as const)(
  "distinct targets allocate independent %s tasks and return each draft to the right trip",
  async (name) => {
    const f = await setup();
    const d = domain(f);
    const args = (order: string) =>
      name === "prepare_booking"
        ? {
            pickup_location_ref: "pickup",
            dropoff_location_ref: "drop-" + order,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          }
        : {
            mode: "create",
            booking_ref: order,
            description: "late pickup",
            category: "complaint",
          };
    const first = f.wires[0]!;
    first.ready();
    first.start("initial");
    first.propose("initial", "one", name, args("order"));
    first.propose("initial", "repeat", name, args("order"));
    first.propose("initial", "two", name, args("other"));
    await tick();
    expect(first.outputs()).toEqual([
      ["one", "ok"],
      ["repeat", "rejected"],
      ["two", "ok"],
    ]);
    expect(d.rows.size).toBe(2);
    first.close();
    await tick(250);
    const second = f.wires[1]!;
    second.ready();
    await tick();
    for (const [index, order] of ["order", "other"].entries()) {
      const restored = restoredPreparation(second, index);
      expect(restored).toMatchObject({
        name,
        args: { ...args(order), task_ref: d.intents[index]!.taskRef },
      });
    }
  },
);

it("distinct targets still require authorization for the new order", async () => {
  const f = await setup();
  const d = domain(f);
  const first = f.wires[0]!;
  first.ready();
  first.start("initial");
  first.propose("initial", "one", "prepare_refund", {
    booking_ref: "order",
    reason: "duplicate",
  });
  first.propose("initial", "unknown", "prepare_refund", {
    booking_ref: "foreign",
    reason: "duplicate",
  });
  await tick();
  expect(first.outputs()).toEqual([
    ["one", "ok"],
    ["unknown", "rejected"],
  ]);
  expect(f.calls).toHaveLength(2);
  expect(d.rows.size).toBe(1);
});

it.each(["correlation", "handoff", "status"])(
  "VA-H05 refuses a mismatched cancel %s even when the session moved to collecting",
  async (field) => {
    const { f, wire, handoffRef } = await queueOnAdmittedLeg(false);
    const execute = f.store.execute!;
    f.store.execute = async (request) => {
      const result = await execute(request);
      expect(result.outcome).toBe("ok");
      if (field === "correlation") result.correlation_ref = "another";
      if (field === "handoff") result.data.handoff_ref = "another";
      if (field === "status") result.data.status = "connecting";
      return result;
    };
    wire.propose("handoff", "cancel", "cancel_handoff", {
      handoff_ref: handoffRef,
    });
    await tick();
    expect(f.session.dialog_state).toBe("collecting");
    expect(f.adapter.isTerminated()).toBe(true);
    expect(wire.outputs()).toEqual([["request", "ok"]]);
    await tick(1000);
    expect(f.wires).toHaveLength(1);
  },
);

// The callback SQL transport and worker HTTP transport share a single call.
// Synchronize both ways, including resolveInput's version bump after a write.
async function queuedCallback(
  media: string,
  { replace = true, book = true, wrongQueue = false } = {},
) {
  const leg = admitted();
  const h = await createCallbackFixture({
    callId: "call",
    inputEpoch: 0,
    claims: {
      iss: "drts_voice_capability_issuer",
      aud: "voice-tool-gateway",
      exp: Math.floor(Date.now() / 1000) + 300,
      servicePrincipalId: "voice-worker",
      voiceSessionId: "voice",
      resourceScopeId: "scope",
      routeProfileVersion: 2,
      leaseEpoch: 0,
      scopes: ["session_execute", "handoff_request", "order_read_bound"],
    },
  });
  Object.assign(h.session, leg.session, { media_state: media });
  Object.assign(leg.session, h.session);
  const f = await setup("openai_realtime", leg);
  const wire = f.wires[0]!;
  const d = domain(f);
  const bookingExecute = f.store.execute!;
  wire.ready();
  if (book) {
    wire.start("original");
    wire.propose("original", "book", "prepare_booking", booking("next"));
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["book", "ok"]);
    wire.frame({
      type: "response.done",
      response: { id: "original", status: "completed", output: [] },
    });
  }

  const results: VoiceToolExecutionResult[] = [];
  f.store.execute = async (request) => {
    const { toolCall, trustedContext } = request;
    if (
      toolCall.name === "prepare_booking" ||
      (toolCall.name === "get_operation_status" &&
        toolCall.args.operation_ref === d.intents[0]?.operationRef)
    )
      return bookingExecute(request);
    Object.assign(h.session, f.session);
    const result = await h.ports.executeToolCall(
      toolCall,
      h.ctx(trustedContext.executionRef, trustedContext),
    );
    Object.assign(f.session, h.session);
    results.push(result);
    if (wrongQueue && toolCall.name === "request_handoff")
      return {
        ...result,
        data: { ...result.data, handoff_ref: "different-queue" },
      };
    return result;
  };
  f.playReadback.mockImplementation(
    async (voiceSessionId, result, _signal, meta) => {
      const ok = await h.confirmationService.markProposalReadbackCompleted({
        voiceSessionId,
        confirmationId: String(result.data.confirmation_id),
        playbackSequence: meta!.playbackSequence,
        playbackGeneration: meta!.playbackGeneration,
      });
      if (ok) {
        meta!.onReadbackFrameTransmitted?.(makeSpeechMuLawFrame(921));
        meta!.onReadbackFrameTransmitted?.(makeSpeechMuLawFrame(501));
        meta!.onArmed?.(0);
      }
      Object.assign(f.session, h.session);
      return ok;
    },
  );
  wire.start("waiting");
  wire.propose("waiting", "request", "request_handoff", {
    initiated_by: "customer_request",
    reason_summary: "agent",
    customer_goal: "booking",
  });
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["request", "ok"]);
  const handoffRef = String(results.at(-1)!.data.handoff_ref);
  expect(f.session.conversation_mode).toBe("handoff_wait");
  const args = {
    contact_ref: await h.verify(),
    callback_window: "今天稍後",
    pending_goal: "請專員回撥",
    ...(replace ? { replace_handoff_ref: handoffRef } : {}),
  };
  wire.propose("waiting", "preview", "prepare_callback", args);
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["preview", "ok"]);
  expect(f.store.writes).toHaveLength(book ? 1 : 0);
  const prepared = results.at(-1)!.data;
  const operationRef = String(prepared.operation_ref);
  const proposalRef = String(prepared.proposal_ref);
  const confirm = async () => {
    wire.propose("waiting", "present", "present_confirmation", {
      proposal_ref: proposalRef,
    });
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["present", "ok"]);
    wire.frame({
      type: "response.done",
      response: { id: "waiting", status: "completed", output: [] },
    });
    f.pbx.emit("audio.inbound", {
      sessionId: "voice",
      chunk: makeSpeechMuLawFrame(),
    });
    for (let i = 0; i < 30; i++) inbound(f);
    await tick();
    const metadata = wire.sent
      .map((s) => JSON.parse(s))
      .reverse()
      .find(
        (frame) => frame.type === "response.create" && frame.response?.metadata,
      )?.response.metadata;
    expect(metadata).toBeDefined();
    // The answer is transcribed on a connection of its own. It closes again
    // and is no replacement of the call's connection.
    const heard = f.wires.pop()!;
    expect(heard).not.toBe(wire);
    answerTranscription(
      {
        open: () => heard.emit("open", {}),
        message: (event) => heard.message(event),
      },
      "對",
    );
    expect(heard.close).toHaveBeenCalledOnce();
    wire.frame({
      type: "response.created",
      response: { id: "answer", status: "in_progress", metadata },
    });
    const decision = { proposal_ref: proposalRef, decision: "confirm" };
    wire.propose("answer", "confirm", "respond_to_confirmation", decision);
    wire.frame({
      type: "response.done",
      response: {
        id: "answer",
        status: "completed",
        metadata,
        output: [
          {
            type: "function_call",
            name: "respond_to_confirmation",
            id: "item-confirm",
            call_id: "confirm",
            arguments: JSON.stringify(decision),
          },
        ],
      },
    });
    await tick();
    expect(h.tasks).toHaveLength(1);
    const receipt = results.at(-1)!;
    expect(receipt).toMatchObject({
      outcome: "ok",
      data: {
        operation_ref: operationRef,
        receipt_status: "succeeded",
        effect: "schedule_callback",
        replaced_handoff_ref: replace ? handoffRef : null,
        callback_ref: expect.any(String),
      },
    });
    return receipt.data.callback_ref;
  };
  return {
    f,
    h,
    d,
    wire,
    confirm,
    args,
    results,
    handoffRef,
    operationRef,
    proposalRef,
  };
}

it.each(["connecting", "active"])(
  "VA-R06 J keeps tools after a confirmed replacement on %s",
  async (media) => {
    const { f, wire, confirm, operationRef, results } =
      await queuedCallback(media);
    const callbackRef = await confirm();
    expect(wire.outputs().at(-1)).toEqual(["confirm", "ok"]);
    expect(f.session).toMatchObject({
      control_owner: "ai",
      dialog_state: "collecting",
      conversation_mode: "active",
      media_state: media,
    });
    wire.start("after");
    wire.propose("after", "status", "get_operation_status", {
      operation_ref: operationRef,
    });
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["status", "ok"]);
    expect(results.at(-1)?.data).toMatchObject({
      operation_ref: operationRef,
      status: "succeeded",
      resource_ref: callbackRef,
    });
    expect(f.route.isConnected()).toBe(true);
  },
);

it.each(["connecting", "active"])(
  "VA-R06 K reconciles the replacement and unfinished booking on %s",
  async (media) => {
    const { f, h, d, wire, confirm, args, operationRef, proposalRef } =
      await queuedCallback(media);
    const callbackRef = await confirm();
    expect(wire.outputs().at(-1)).toEqual(["confirm", "ok"]);
    wire.close();
    await tick(250);
    expect(f.wires).toHaveLength(2);
    const next = f.wires[1]!;
    next.ready();
    await tick();
    expect(f.route.isConnected()).toBe(true);
    expect(f.store.writes.at(-1)?.content.tasks).toMatchObject([
      {
        kind: "booking",
        operationRef: d.intents[0]!.operationRef,
        status: "prepared",
      },
      {
        kind: "callback",
        operationRef,
        status: "succeeded",
        resourceRefs: [callbackRef],
        activeProposalRef: null,
      },
    ]);
    expect(restoredPreparation(next)).toMatchObject({
      name: "prepare_booking",
      args: booking("next"),
    });
    expect(restoredProjection(next).tasks[1]).toMatchObject({
      operation_ref: operationRef,
      status: "succeeded",
      resource_ref: callbackRef,
      revalidation_required: false,
    });
    expect(
      f.calls
        .filter((c) => c.trustedContext.providerConnectionGeneration === 2)
        .map((c) => c.toolCall),
    ).toEqual(
      [d.intents[0]!.operationRef, operationRef].map((operation_ref) => ({
        name: "get_operation_status",
        args: { operation_ref },
      })),
    );
    next.start("resumed");
    next.propose("resumed", "repeat", "prepare_callback", args);
    next.propose("resumed", "stale", "present_confirmation", {
      proposal_ref: proposalRef,
    });
    await tick();
    expect(next.outputs()).toEqual([
      ["repeat", "rejected"],
      ["stale", "rejected"],
    ]);
    const restored = restoredPreparation(next);
    next.propose("resumed", "renew", restored.name, restored.args);
    await tick();
    expect(next.outputs().at(-1)).toEqual(["renew", "ok"]);
    expect(d.rows.size).toBe(1);
    expect(d.proposals.size).toBe(2);
    next.close();
    await tick(500);
    const third = f.wires[2]!;
    third.ready();
    await tick();
    expect(restoredProjection(third).tasks).toMatchObject([
      {
        operation_ref: d.intents[0]!.operationRef,
        revalidation_required: true,
      },
      {
        operation_ref: operationRef,
        status: "succeeded",
        resource_ref: callbackRef,
      },
    ]);
    expect(
      f.calls.filter((c) => c.toolCall.name === "prepare_callback"),
    ).toHaveLength(1);
    expect(h.tasks).toHaveLength(1);
  },
);

it.each([false, true, "lookup", "edited"] as const)(
  "VA-R06 K restores a change after cancelling the wait (preview=%s)",
  async (preview) => {
    const { f, wire, cancel, handoffRef } = await queueOnAdmittedLeg(
      false,
      true,
    );
    const handoff = f.store.execute!;
    const d = domain(f);
    const execute = f.store.execute!;
    f.store.execute = (req) =>
      req.toolCall.name === "cancel_handoff" ? handoff(req) : execute(req);
    d.state.session.conversationMode = "handoff_wait";
    if (preview) {
      vi.stubEnv(
        "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY",
        randomBytes(32).toString("base64"),
      );
      vi.stubEnv("VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION", "offline");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const contact_ref = await verifyCallbackContact((call) =>
        d.invoke(call, 1, "verify"),
      );
      const args = {
        contact_ref,
        callback_window: "tomorrow",
        pending_goal: "support",
        replace_handoff_ref: handoffRef,
      };
      wire.propose("handoff", "preview", "prepare_callback", args);
      await tick();
      expect(wire.outputs().at(-1)).toEqual(["preview", "ok"]);
      if (preview === "edited") {
        wire.propose("handoff", "edit", "prepare_callback", {
          ...args,
          task_ref: d.intents[0]!.taskRef,
          callback_window: "evening",
        });
        await tick();
        expect(wire.outputs().at(-1)).toEqual(["edit", "ok"]);
      }
      expect(f.store.writes).toHaveLength(0);
    }
    await cancel();
    f.store.execute = execute;
    d.state.session.conversationMode = "active";
    if (preview === "lookup") {
      wire.propose("handoff", "lookup", "get_operation_status", {
        operation_ref: d.intents[0]!.operationRef,
      });
      await tick();
      expect(wire.outputs().at(-1)).toEqual(["lookup", "ok"]);
    }
    if (preview) {
      wire.propose("handoff", "retired", "present_confirmation", {
        proposal_ref: [...d.proposals.keys()][0],
      });
      await tick();
      expect(wire.outputs().at(-1)).toEqual(["retired", "rejected"]);
      expect(
        f.calls.some((c) => c.toolCall.name === "present_confirmation"),
      ).toBe(false);
    }
    wire.propose("handoff", "change", "prepare_booking_change", changes);
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["change", "ok"]);
    expect(f.store.writes.at(-1)?.content.tasks?.map((t) => t.kind)).toEqual([
      "booking_change",
    ]);
    wire.close();
    await tick(250);
    const next = f.wires[1]!;
    next.ready();
    await tick();
    expect(f.route.isConnected()).toBe(true);
    expect(restoredPreparation(next)).toMatchObject({
      name: "prepare_booking_change",
      args: changes,
    });
    expect(restoredProjection(next).tasks).toHaveLength(1);
  },
);

it.each([false, true, "pending"] as const)(
  "VA-R06 K keeps a non-replacing receipt queued until direct cancellation (cancel=%s)",
  async (cancel) => {
    const { f, h, wire, confirm, handoffRef, operationRef } =
      await queuedCallback("connecting", { replace: false });
    if (cancel === "pending") {
      // The API committed. Suppress the result at the HTTP boundary until
      // the worker looks up the operation, as for an interrupted decision.
      const execute = f.store.execute!;
      f.store.execute = async (request) => {
        const result = await execute(request);
        if (request.toolCall.name !== "respond_to_confirmation") return result;
        return {
          tool: result.tool,
          correlation_ref: result.correlation_ref,
          outcome: "pending",
          error_code: "OPERATION_PENDING",
          data: { status: "unknown" },
        };
      };
    }
    const callbackRef = await confirm();
    expect(wire.outputs().at(-1)).toEqual([
      "confirm",
      cancel === "pending" ? "pending" : "ok",
    ]);
    expect(f.session.conversation_mode).toBe("handoff_wait");
    expect(f.store.writes).toHaveLength(1);
    if (cancel) {
      wire.start("after");
      wire.propose("after", "cancel", "cancel_handoff", {
        handoff_ref: handoffRef,
      });
      await tick();
      expect(wire.outputs().at(-1)).toEqual(["cancel", "ok"]);
      expect(f.session.conversation_mode).toBe("active");
    }
    wire.close();
    await tick(250);
    if (!cancel) {
      expect(f.wires).toHaveLength(1);
      expect(f.adapter.isTerminated()).toBe(true);
      return;
    }
    const next = f.wires[1]!;
    next.ready();
    await tick();
    expect(f.route.isConnected()).toBe(true);
    expect(restoredProjection(next).tasks[1]).toMatchObject({
      operation_ref: operationRef,
      status: "succeeded",
      resource_ref: callbackRef,
    });
    expect(h.tasks).toHaveLength(1);
  },
);

it("VA-R06 K can restore a replacement as the first durable task", async () => {
  const { f, wire, confirm, operationRef } = await queuedCallback(
    "connecting",
    { book: false },
  );
  await confirm();
  expect(wire.outputs().at(-1)).toEqual(["confirm", "ok"]);
  expect(f.store.writes).toHaveLength(1);
  wire.close();
  await tick(250);
  f.wires[1]!.ready();
  await tick();
  expect(restoredProjection(f.wires[1]!).tasks).toMatchObject([
    { operation_ref: operationRef, status: "succeeded" },
  ]);
});

it.each([
  "missing",
  "other queue",
  "wrong request",
  "failed receipt",
  "wrong operation",
  "wrong effect",
  "wrong correlation",
  "no callback",
])(
  "VA-R06 J withholds a contradictory replacement response (%s)",
  async (reason) => {
    const { f, wire, confirm } = await queuedCallback("connecting", {
      wrongQueue: reason === "wrong request",
    });
    const execute = f.store.execute!;
    f.store.execute = async (request) => {
      const result = await execute(request);
      if (request.toolCall.name !== "respond_to_confirmation") return result;
      const response = structuredClone(result);
      if (reason === "missing") delete response.data.replaced_handoff_ref;
      if (reason === "other queue")
        response.data.replaced_handoff_ref = "other";
      if (reason === "failed receipt") response.data.receipt_status = "failed";
      if (reason === "wrong operation") response.data.operation_ref = "other";
      if (reason === "wrong effect") response.data.effect = "create_booking";
      if (reason === "wrong correlation") response.correlation_ref = "other";
      if (reason === "no callback") delete response.data.callback_ref;
      return response;
    };
    await confirm();
    expect(f.adapter.isTerminated()).toBe(true);
    expect(wire.outputs().at(-1)).toEqual(["present", "ok"]);
    expect(f.store.writes).toHaveLength(1);
    expect(f.wires).toHaveLength(1);
  },
);

it.each([
  "waiting",
  "stale",
  "owner",
  "takeover",
  "lease",
  "scope",
  "call",
  "regression",
  "revoked",
  "snapshot failure",
])(
  "VA-R06 J requires fresh active authority before saving the replacement (%s)",
  async (reason) => {
    const { f, wire, confirm } = await queuedCallback(
      reason === "regression" ? "active" : "connecting",
    );
    const execute = f.store.execute!;
    f.store.execute = async (request) => {
      const result = await execute(request);
      if (request.toolCall.name === "respond_to_confirmation") {
        if (reason === "waiting") f.session.conversation_mode = "handoff_wait";
        if (reason === "stale")
          f.session.session_version = request.trustedContext.sessionVersion;
        if (reason === "owner") f.session.control_owner = "human";
        if (reason === "takeover") f.session.conversation_mode = "connecting";
        if (reason === "lease") f.session.lease_epoch++;
        if (reason === "scope") f.session.resource_scope_id = "other";
        if (reason === "call") f.session.call_id = "other";
        if (reason === "regression") f.session.media_state = "connecting";
        if (reason === "revoked") f.access.abort();
        if (reason === "snapshot failure")
          vi.spyOn(f.api, "persistDialogueSnapshot").mockRejectedValue(
            new Error("unavailable"),
          );
      }
      return result;
    };
    await confirm();
    expect(wire.outputs().at(-1)).toEqual(["present", "ok"]);
    expect(f.adapter.isTerminated()).toBe(true);
    expect(f.store.writes).toHaveLength(1);
    await tick(1000);
    expect(f.wires).toHaveLength(1);
  },
);

it.each(["booking", "callback", "resource", "version"])(
  "VA-R06 K rejects missing or inconsistent durable %s after replacement",
  async (reason) => {
    const { f, wire, confirm, operationRef } =
      await queuedCallback("connecting");
    await confirm();
    expect(wire.outputs().at(-1)).toEqual(["confirm", "ok"]);
    if (reason === "resource" || reason === "version") {
      const execute = f.store.execute!;
      f.store.execute = async (request) => {
        const result = await execute(request);
        if (
          request.toolCall.name === "get_operation_status" &&
          request.toolCall.args.operation_ref === operationRef
        ) {
          if (reason === "version") f.session.session_version--;
          else result.data.resource_ref = "different";
        }
        return result;
      };
    } else {
      const saved = f.store.snapshot as {
        content: PersistDialogueSnapshotCommand["content"];
      };
      const tasks = saved.content.tasks!.filter((t) => t.kind !== reason);
      expect(tasks).toHaveLength(1);
      saved.content = {
        ...saved.content,
        tasks,
        activeTaskRef: tasks[0]!.taskRef,
      };
    }
    wire.close();
    await tick(250);
    f.wires[1]!.ready();
    await tick();
    expect(f.adapter.isTerminated()).toBe(true);
    expect(f.wires[1]!.sent.join("")).not.toContain("dialogue_restored");
  },
);

async function lookupRefund(
  eligibility: "eligible_auto" | "review_required",
  when: "before booking" | "after booking" | "after recovery",
) {
  const completed = await completedRefund(eligibility);
  const { f, d, proposal, resultRef } = completed;
  f.store.execute = d.throughGateway;
  let wire = f.wires[0]!;
  wire.ready();
  wire.start("initial");
  const lookup = async (response: string) => {
    const version = f.session.session_version;
    const writes = f.store.writes.length;
    wire.propose(response, "lookup", "get_operation_status", {
      operation_ref: proposal.operationRef,
    });
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["lookup", "ok"]);
    const output = wire.sent
      .map((s) => JSON.parse(s))
      .find((x) => x.item?.call_id === "lookup");
    expect(JSON.parse(output.item.output).data).toMatchObject({
      task_ref: proposal.taskRef,
      operation_ref: proposal.operationRef,
      status: "succeeded",
      effect: proposal.effect,
      resource_ref: resultRef,
      target_booking_ref: "order",
    });
    expect(f.session.session_version).toBe(version);
    expect(f.store.writes).toHaveLength(writes);
  };
  if (when === "before booking") await lookup("initial");
  wire.propose("initial", "trip", "prepare_booking", {
    ...booking(""),
    task_ref: undefined,
  });
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["trip", "ok"]);
  if (when === "after recovery") wire = await replaceWire(f);
  if (when !== "before booking")
    await lookup(when === "after recovery" ? "resumed" : "initial");
  return { ...completed, wire };
}

it.each(["eligible_auto", "review_required"] as const)(
  "VA-R06 L refuses a new task reference for the reconciled %s order before allocating an intent",
  async (eligibility) => {
    const { f, d, proposal, resultRef } = await lookupRefund(
      eligibility,
      "before booking",
    );
    const wire = await replaceWire(f);
    expect(restoredProjection(wire).tasks).toContainEqual(
      expect.objectContaining({
        operation_ref: proposal.operationRef,
        status: "succeeded",
        resource_ref: resultRef,
      }),
    );
    for (const [id, task_ref, booking_ref] of [
      ["original", proposal.taskRef, "order"],
      ["omitted", undefined, "order"],
      ["distinct", undefined, "other"],
      ["unknown", "unissued-ref", "order"],
    ] as const) {
      wire.propose("resumed", id, "prepare_refund", {
        task_ref,
        booking_ref,
        reason: "duplicate",
      });
      await tick();
    }
    expect(wire.outputs()).toEqual([
      ["original", "rejected"],
      ["omitted", "rejected"],
      ["distinct", "ok"],
      ["unknown", "rejected"],
    ]);
    expect(
      f.calls.filter((c) => c.toolCall.name === "prepare_refund"),
    ).toHaveLength(1);
    expect(d.rows.size).toBe(3);
    expect(d.proposals.size).toBe(3);
    expect(
      d.executeRefund.mock.calls.length + d.submitReview.mock.calls.length,
    ).toBe(1);
    const draft = [...d.proposals.values()].at(-1)!;
    wire.propose("resumed", "edit", "prepare_refund", {
      task_ref: draft.taskRef,
      booking_ref: "other",
      reason: "updated",
    });
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["edit", "ok"]);
    expect([...d.proposals.values()].at(-1)!.operationRef).toBe(
      draft.operationRef,
    );
    expect(d.rows.size).toBe(3);
  },
);

it.each(["eligible_auto", "review_required"] as const)(
  "VA-R06 L checks the original %s action under the session lock even without the worker guard",
  async (eligibility) => {
    const { f, d } = await lookupRefund(eligibility, "before booking");
    await replaceWire(f);
    for (const task_ref of ["unissued-ref", undefined]) {
      const result = await d.invoke(
        {
          name: "prepare_refund",
          args: { task_ref, booking_ref: "order", reason: "duplicate" },
        },
        2,
        task_ref ?? "omitted",
      );
      expect(result.outcome).toBe("rejected");
    }
    expect(d.intents).toHaveLength(2);
    expect(d.proposals.size).toBe(2);
    expect(
      (
        await d.invoke(
          {
            name: "prepare_refund",
            args: { booking_ref: "other", reason: "duplicate" },
          },
          2,
          "another",
        )
      ).outcome,
    ).toBe("ok");
  },
);

it.each([
  ["eligible_auto", "after booking"],
  ["eligible_auto", "after recovery"],
  ["review_required", "after booking"],
  ["review_required", "after recovery"],
] as const)(
  "VA-R06 M reconciles a read-only %s receipt learned %s on every subsequent wire",
  async (eligibility, when) => {
    const { f, d, proposal, resultRef, wire } = await lookupRefund(
      eligibility,
      when,
    );
    const version = f.session.session_version;
    expect(f.store.writes[0]!.content.tasks?.map((t) => t.kind)).toEqual([
      "booking",
    ]);
    let current = wire;
    do {
      const generation = f.wires.length + 1;
      const before = f.calls.length;
      current.close();
      await tick(generation === 2 ? 250 : 500);
      current = f.wires[generation - 1]!;
      current.ready();
      await tick();
      expect(
        f.calls
          .slice(before)
          .map((c) => [
            c.trustedContext.providerConnectionGeneration,
            c.toolCall,
          ]),
      ).toEqual(
        [d.intents[1]!.operationRef, proposal.operationRef].map(
          (operation_ref) => [
            generation,
            { name: "get_operation_status", args: { operation_ref } },
          ],
        ),
      );
      expect(f.route.isConnected()).toBe(true);
      expect(restoredProjection(current).tasks).toMatchObject([
        {
          operation_ref: d.intents[1]!.operationRef,
          revalidation_required: true,
        },
        {
          task_ref: proposal.taskRef,
          operation_ref: proposal.operationRef,
          status: "succeeded",
          resource_ref: resultRef,
          revalidation_required: false,
        },
      ]);
      expect(f.session.session_version).toBe(version);
      expect(f.store.writes).toHaveLength(1);
    } while (f.wires.length < 3);
    current.start("again");
    current.propose("again", "blocked", "prepare_refund", {
      ...refund,
      task_ref: "unissued",
    });
    current.propose("again", "new", "prepare_refund", {
      ...refund,
      task_ref: undefined,
      booking_ref: "other",
    });
    await tick();
    expect(current.outputs()).toEqual([
      ["blocked", "rejected"],
      ["new", "ok"],
    ]);
    expect(f.store.writes).toHaveLength(2);
    const saved = f.store.writes[1]!.content.tasks!;
    expect(saved).toHaveLength(3);
    expect(
      saved.filter((t) => t.operationRef === proposal.operationRef),
    ).toMatchObject([{ status: "succeeded", resourceRefs: [resultRef] }]);
    expect(
      d.executeRefund.mock.calls.length + d.submitReview.mock.calls.length,
    ).toBe(1);
  },
);

it.each([
  "resource",
  "effect",
  "order",
  "task",
  "operation",
  "draft",
  "unavailable",
  "missing operation",
  "missing snapshot",
  "missing persisted receipt",
  "missing persisted booking",
  "colliding task",
  "colliding operation",
])(
  "VA-R06 M stops on contradictory or missing evidence (%s)",
  async (reason) => {
    const persisted = reason.startsWith("missing persisted");
    const { f, d, proposal, wire } = await lookupRefund(
      "eligible_auto",
      persisted ? "before booking" : "after booking",
    );
    const saved = f.store.snapshot as {
      content: PersistDialogueSnapshotCommand["content"];
    };
    const tasks = saved.content.tasks!;
    if (persisted) {
      saved.content.tasks = tasks.filter(
        (t) =>
          t.kind ===
          (reason === "missing persisted receipt" ? "booking" : "refund"),
      );
      saved.content.activeTaskRef = saved.content.tasks[0]!.taskRef;
    }
    if (reason === "missing snapshot") f.store.snapshot = null;
    if (reason === "missing operation") d.rows.delete(proposal.operationRef);
    if (reason === "colliding task" || reason === "colliding operation")
      tasks.push({
        kind: "refund",
        status: "collecting",
        taskRef: reason === "colliding task" ? proposal.taskRef : "different",
        operationRef:
          reason === "colliding operation"
            ? proposal.operationRef
            : "different",
      });
    f.store.execute = async (request) => {
      const result = await d.throughGateway(request);
      if (
        request.toolCall.name === "get_operation_status" &&
        request.toolCall.args.operation_ref === proposal.operationRef
      ) {
        if (reason === "resource") result.data.resource_ref = "different";
        if (reason === "effect") result.data.effect = "submit_refund_review";
        if (reason === "order") result.data.target_booking_ref = "other";
        if (reason === "task") result.data.task_ref = "different";
        if (reason === "operation") result.data.operation_ref = "different";
        if (reason === "draft") result.data.status = "collecting";
        if (reason === "unavailable") result.outcome = "unavailable";
      }
      return result;
    };
    const before = f.calls.length;
    wire.close();
    await tick(250);
    const next = f.wires[1]!;
    next.ready();
    await tick();
    expect(f.adapter.isTerminated()).toBe(true);
    expect(next.sent).toHaveLength(1);
    expect(f.store.writes).toHaveLength(1);
    if (
      !persisted &&
      !reason.startsWith("colliding") &&
      reason !== "missing snapshot"
    )
      expect(f.calls.slice(before).at(-1)?.toolCall).toEqual({
        name: "get_operation_status",
        args: { operation_ref: proposal.operationRef },
      });
  },
);

async function waitingPreview(recovered = true, replace = true) {
  const f = await setup("openai_realtime", admitted());
  const d = domain(f);
  f.store.execute = d.throughGateway;
  let wire = f.wires[0]!;
  wire.ready();
  wire.start("first");
  wire.propose("first", "trip", "prepare_booking", {
    ...booking(""),
    task_ref: undefined,
  });
  await tick();
  expect(wire.outputs()).toEqual([["trip", "ok"]]);
  wire.frame({
    type: "response.done",
    response: { id: "first", status: "completed", output: [] },
  });
  if (recovered) {
    wire.close();
    await tick(250);
    wire = f.wires[1]!;
    wire.ready();
    await tick();
    expect(f.route.isConnected()).toBe(true);
  }
  const { cancel, handoffRef } = await requestOnAdmittedLeg(f, wire);
  const handoff = f.store.execute!;
  f.store.execute = (req) =>
    req.toolCall.name === "cancel_handoff"
      ? handoff(req)
      : d.throughGateway(req);
  d.state.session.conversationMode = "handoff_wait";
  vi.stubEnv(
    "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY",
    randomBytes(32).toString("base64"),
  );
  vi.stubEnv("VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION", "offline");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const contact_ref = await verifyCallbackContact((call) =>
    d.invoke(call, recovered ? 2 : 1, "verify"),
  );
  const args = {
    contact_ref,
    callback_window: "tomorrow",
    pending_goal: "support",
    replace_handoff_ref: handoffRef,
  };
  if (!replace) Reflect.deleteProperty(args, "replace_handoff_ref");
  wire.propose("handoff", "preview", "prepare_callback", args);
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["preview", "ok"]);
  const original = [...d.proposals.values()].at(-1)!;
  const edit = {
    ...args,
    task_ref: original.taskRef,
    callback_window: "evening",
  };
  return { f, wire, cancel, d, original, edit, handoffRef };
}

async function editWaitingCallback(recovered: boolean, replace: boolean) {
  const { f, wire, cancel, d, original, edit, handoffRef } =
    await waitingPreview(recovered, replace);
  expect(original.payload.replaceHandoffRef).toBe(replace ? handoffRef : null);
  const generation = recovered ? 2 : 1;
  const old = {
    name: "present_confirmation",
    args: { proposal_ref: original.proposalRef },
  } as const;
  expect((await d.invoke(old, generation, "present")).outcome).toBe("ok");
  d.state.confirmation = {
    state: "readback_playing",
    intentId: original.intentId,
    proposalId: original.proposalId,
  };
  wire.propose("handoff", "edit", "prepare_callback", edit);
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["edit", "ok"]);
  const updated = [...d.proposals.values()].at(-1)!;
  expect(updated).toMatchObject({
    operationRef: original.operationRef,
    taskRef: original.taskRef,
    intentId: original.intentId,
    status: "prepared",
    payload: {
      callbackWindow: "evening",
      replaceHandoffRef: replace ? handoffRef : null,
    },
  });
  expect(updated.proposalRef).not.toBe(original.proposalRef);
  expect(original.status).toBe("invalidated");
  expect(updated.proposalVersion).toBe(2);
  expect(
    d.query.mock.calls.some(
      ([sql, params]) =>
        sql.includes("UPDATE voice.confirmation") &&
        params[2] === original.proposalId,
    ),
  ).toBe(true);
  expect((await d.invoke(old, generation, "old")).error_code).toBe(
    "PROPOSAL_EXPIRED",
  );
  d.state.confirmation = null;
  wire.propose("handoff", "stale", old.name, old.args);
  wire.propose("handoff", "second-edit", "prepare_callback", {
    ...edit,
    callback_window: "morning",
  });
  await tick();
  expect(wire.outputs().slice(-2)).toEqual([
    ["stale", "rejected"],
    ["second-edit", "ok"],
  ]);
  expect([...d.proposals.values()].at(-1)).toMatchObject({
    operationRef: original.operationRef,
    proposalVersion: 3,
  });
  expect(d.rows.size).toBe(2);
  expect(f.store.writes).toHaveLength(1);
  expect(f.session.conversation_mode).toBe("handoff_wait");
  expect((await f.queue.findActiveForSession("voice"))?.handoffId).toBe(
    handoffRef,
  );
  await cancel();
  d.state.session.conversationMode = "active";
  f.store.execute = d.throughGateway;
  wire.propose("handoff", "after-cancel", "prepare_callback", edit);
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["after-cancel", "rejected"]);
  expect(d.proposals.size).toBe(4);
  expect(f.store.writes).toHaveLength(1);
}
it.each([false, true])(
  "VA-R06 N changes only the pending callback window and retires the prior confirmation (recovered=%s)",
  (recovered) => editWaitingCallback(recovered, true),
);
it.each([false, true])(
  "VA-R06 Q edits a standalone callback twice and retains the queue (recovered=%s)",
  (recovered) => editWaitingCallback(recovered, false),
);

const waitingFailures = [
  "wrong queue",
  "queue no longer active",
  "bridge started",
  "grant revoked during edit",
  "missing queue reference",
  "wrong contact",
  "different goal",
  "expired",
  "invalidated",
  "consumed",
  "accepted",
  "pending",
  "committed",
  "command",
  "lost grant",
  "changed grant",
  "other call",
  "other session",
  "foreign intent",
  "foreign proposal",
  "different slot",
  "ambiguous",
  "payload",
  "wrong operation",
  "lease",
  "owner",
];
it.each(waitingFailures)("VA-R06 N rejects a waiting edit with %s", (reason) =>
  rejectWaitingEdit(reason, true),
);
it.each([
  ...waitingFailures.filter((r) => r !== "missing queue reference"),
  "switch to replacement",
  "new queue",
])("VA-R06 Q rejects a standalone edit with %s", (reason) =>
  rejectWaitingEdit(reason, false),
);
async function rejectWaitingEdit(reason: string, replace: boolean) {
  const { f, d, original, edit, handoffRef } = await waitingPreview(
    true,
    replace,
  );
  if (reason === "switch to replacement") edit.replace_handoff_ref = handoffRef;
  if (reason === "new queue") {
    await f.queue.complete(handoffRef);
    const queue = await f.queue.enqueue({
      voiceSessionId: "voice",
      callId: "call",
      resourceScopeId: "scope",
      reason: "second wait",
    });
    expect(queue.handoffId).not.toBe(handoffRef);
  }
  const intent = d.rows.get(original.operationRef)!;
  if (reason === "wrong queue") edit.replace_handoff_ref = randomUUID();
  if (reason === "queue no longer active") await f.queue.complete(handoffRef);
  if (reason === "bridge started") await f.queue.requestBridge(handoffRef);
  if (reason === "grant revoked during edit") {
    const find = f.queue.findActiveForSession.bind(f.queue);
    vi.spyOn(f.queue, "findActiveForSession").mockImplementationOnce((sid) => {
      d.grants.length = 0;
      return find(sid);
    });
  }
  if (reason === "missing queue reference")
    Reflect.deleteProperty(edit, "replace_handoff_ref");
  if (reason === "wrong contact")
    edit.contact_ref = await verifyCallbackContact(
      (call) => d.invoke(call, 2, "other"),
      "0923456789",
    );
  if (reason === "different goal") edit.pending_goal = "other";
  if (reason === "expired") original.expiresAt = new Date(0).toISOString();
  if (reason === "invalidated" || reason === "consumed")
    original.status = reason;
  if (reason === "accepted")
    d.state.confirmation = { intentId: original.intentId, state: "accepted" };
  if (reason === "pending") d.state.receipt = { state: "pending" };
  if (reason === "committed") intent.status = "committed";
  if (reason === "command") d.state.command = { status: "succeeded" };
  if (reason === "lost grant") d.grants.length = 0;
  if (reason === "changed grant") original.identityGrantRef = "different";
  if (reason === "other call") d.state.session.callId = "other";
  if (reason === "other session") d.state.session.voiceSessionId = "other";
  if (reason === "foreign intent") intent.voiceSessionId = "other";
  if (reason === "foreign proposal") original.voiceSessionId = "other";
  if (reason === "different slot")
    d.state.confirmation = {
      intentId: original.intentId,
      proposalId: "other",
      state: "awaiting_answer",
    };
  if (reason === "ambiguous")
    d.proposals.set("other", { ...original, proposalRef: "other" });
  if (reason === "payload") original.payloadHash = "tampered";
  if (reason === "wrong operation") original.operationRef = "other";
  if (reason === "lease") d.state.session.leaseEpoch = 9;
  if (reason === "owner") d.state.session.controlOwner = "human";
  const count = d.proposals.size;
  const result = await d.invoke(
    { name: "prepare_callback", args: edit },
    2,
    "edit",
  );
  expect(result.outcome).toBe("rejected");
  if (reason === "grant revoked during edit") expect(d.grants).toHaveLength(0);
  expect(d.intents).toHaveLength(2);
  expect(d.proposals.size).toBe(count);
  expect(f.store.writes).toHaveLength(1);
}

it("VA-R06 M never treats a receipt carried forward from an existing snapshot as an unwritten read", async () => {
  const { f, d, proposal, resultRef } = await completedRefund("eligible_auto");
  f.store.execute = d.throughGateway;
  // The first native write also preserves work already in API storage.
  f.store.snapshot = {
    ...f.snapshot,
    content: {
      ...f.snapshot.content,
      active_task_ref: proposal.taskRef,
      tasks: [
        {
          task_ref: proposal.taskRef,
          operation_ref: proposal.operationRef,
          kind: "refund",
          status: "succeeded",
          resource_refs: [resultRef],
        },
      ],
    },
  };
  const wire = f.wires[0]!;
  wire.ready();
  wire.start("initial");
  wire.propose("initial", "trip", "prepare_booking", {
    ...booking(""),
    task_ref: undefined,
  });
  wire.propose("initial", "lookup", "get_operation_status", {
    operation_ref: proposal.operationRef,
  });
  await tick();
  expect(wire.outputs()).toEqual([
    ["trip", "ok"],
    ["lookup", "ok"],
  ]);
  expect(f.store.writes[0]!.content.tasks?.map((t) => t.kind)).toEqual([
    "refund",
    "booking",
  ]);
  const saved = f.store.snapshot as {
    content: PersistDialogueSnapshotCommand["content"];
  };
  saved.content = {
    ...saved.content,
    tasks: saved.content.tasks!.filter((t) => t.kind === "booking"),
  };
  const next = await replaceWire(f);
  expect(f.adapter.isTerminated()).toBe(true);
  expect(next.sent).toHaveLength(1);
  expect(f.store.writes).toHaveLength(1);
});

const interruptedTools = [
  "prepare_booking",
  "prepare_booking_change",
  "prepare_booking_cancellation",
  "prepare_refund",
  "prepare_customer_case",
  "prepare_callback",
] as const;

async function interruptedPreparation(
  name: (typeof interruptedTools)[number],
  pause: "response" | "request" | "none" = "response",
  generation = 1,
  issued = false,
) {
  const f = await setup();
  const d = domain(f);
  f.store.execute = d.throughGateway;
  if (issued) {
    const state = new VoiceDialogueState();
    const kinds = {
      prepare_booking: "booking",
      prepare_booking_change: "booking_change",
      prepare_booking_cancellation: "booking_cancel",
      prepare_refund: "refund",
      prepare_customer_case: "customer_case",
      prepare_callback: "callback",
    } as const;
    state.focusTask("issued", kinds[name]);
    f.store.snapshot = { ...f.snapshot, content: state.toSnapshotContent() };
  }
  let wire = f.wires[0]!;
  wire.ready();
  wire.start("initial");
  wire.propose("initial", "first", "prepare_booking", {
    ...booking(""),
    task_ref: undefined,
  });
  await tick();
  expect(wire.outputs()).toEqual([["first", "ok"]]);
  if (generation === 2) wire = await replaceWire(f);
  let args: object = { booking_ref: "order", reason: "duplicate" };
  if (name === "prepare_booking")
    args = {
      ...booking(""),
      task_ref: undefined,
      dropoff_location_ref: "dropoff2",
    };
  if (name === "prepare_booking_change")
    args = { ...changes, task_ref: undefined };
  if (name === "prepare_customer_case")
    args = { ...customerCase, task_ref: undefined, mode: "create" };
  if (name === "prepare_callback") {
    vi.stubEnv(
      "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY",
      randomBytes(32).toString("base64"),
    );
    vi.stubEnv("VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION", "offline");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const contact_ref = await verifyCallbackContact((call) =>
      d.invoke(call, generation, "verify"),
    );
    args = {
      contact_ref,
      callback_window: "tomorrow",
      pending_goal: "support",
    };
  }
  if (issued) {
    expect(f.store.writes[0]?.content.tasks?.[0]).toEqual({
      taskRef: "issued",
      kind: expect.any(String),
      status: "collecting",
    });
    args = { ...args, task_ref: "issued" };
  }
  const gate = deferred();
  f.store.execute = async (req) => {
    const second = req.trustedContext.providerCallId === "second";
    if (second && pause === "request") await gate.ready;
    const result = await d.throughGateway(req);
    if (second && pause === "response") {
      expect(result.outcome).toBe("ok");
      await gate.ready;
    }
    return result;
  };
  wire.propose(generation === 1 ? "initial" : "resumed", "second", name, args);
  await tick();
  expect(d.rows.size).toBe(pause === "request" ? 1 : 2);
  expect(f.store.writes).toHaveLength(pause === "none" ? 2 : 1);
  const original = [...d.proposals.values()][1]!;
  const resume = async () => {
    wire.close();
    await tick(generation === 1 ? 250 : 500);
    const next = f.wires[generation]!;
    next.ready();
    await tick();
    return next;
  };
  return { f, d, wire, original, gate, resume, args };
}

it.each(
  interruptedTools.flatMap((name) =>
    (["response", "none"] as const).map((pause) => [name, pause] as const),
  ),
)(
  "VA-R06 O restores the same %s with a pause at %s before allowing another prepare",
  async (name, pause) => {
    const { f, d, wire, original, gate, resume } = await interruptedPreparation(
      name,
      pause,
    );
    const next = await resume();
    expect(f.route.isConnected()).toBe(true);
    expect(restoredProjection(next).tasks.map((t) => t.operation_ref)).toEqual([
      ...d.rows.keys(),
    ]);
    expect(f.store.writes[1]?.content.tasks?.[1]).toMatchObject({
      operationRef: original.operationRef,
      taskRef: original.taskRef,
      activeProposalRef: original.proposalRef,
    });
    expect(next.sent.join("")).not.toContain(original.proposalRef);
    const call = restoredPreparation(next, 1);
    expect(call.name).toBe(name);
    expect(call.args).toMatchObject({ task_ref: original.taskRef });
    expect(
      f.calls.filter((c) => c.toolCall.name.startsWith("prepare_")),
    ).toHaveLength(2);
    next.start("retry");
    next.propose("retry", "old", "present_confirmation", {
      proposal_ref: original.proposalRef,
    });
    next.propose("retry", "renew", call.name, call.args);
    await tick();
    gate.release();
    await tick();
    expect(wire.outputs().length).toBe(pause === "none" ? 2 : 1);
    expect(next.outputs()).toEqual([
      ["old", "rejected"],
      ["renew", "ok"],
    ]);
    expect(d.rows.size).toBe(2);
    expect(d.proposals.size).toBe(3);
    expect(original.status).toBe("invalidated");
    expect([...d.proposals.values()][2]).toMatchObject({
      taskRef: original.taskRef,
      operationRef: original.operationRef,
      intentId: original.intentId,
      proposalVersion: 2,
    });
    expect(f.store.writes).toHaveLength(3);
    expect(d.executeRefund).not.toHaveBeenCalled();
    expect(d.submitReview).not.toHaveBeenCalled();
  },
);

it("VA-R06 O reconciles an interrupted second-generation event on the third wire", async () => {
  const { f, original, gate, resume } = await interruptedPreparation(
    "prepare_booking_change",
    "response",
    2,
  );
  const next = await resume();
  expect(restoredPreparation(next, 1).args).toMatchObject({
    task_ref: original.taskRef,
  });
  expect(f.store.writes).toHaveLength(2);
  gate.release();
  await tick();
  expect(next.outputs()).toEqual([]);
});

it.each([
  "not written",
  "missing proposal",
  "missing intent",
  "wrong session",
  "wrong intent",
  "wrong task",
  "wrong effect",
  "wrong target",
  "revoked",
  "lease",
  "snapshot write",
  "lost authority",
  "wrong correlation",
])(
  "VA-R06 O withholds resumption for an unacknowledged preparation with %s",
  async (reason) => {
    const { f, d, original, gate, resume } = await interruptedPreparation(
      "prepare_booking_change",
      reason === "not written" ? "request" : "response",
    );
    if (reason === "missing proposal") d.proposals.delete(original.proposalRef);
    if (reason === "missing intent") d.rows.delete(original.operationRef);
    if (reason === "wrong session") original.voiceSessionId = "foreign";
    if (reason === "wrong intent") original.intentId = "foreign";
    if (reason === "wrong task") original.taskRef = "other";
    if (reason === "wrong effect") original.effect = "cancel_booking";
    if (reason === "wrong target") original.payload.bookingRef = "other";
    if (reason === "revoked") d.state.authorizedOrders = [];
    if (reason === "lease") d.state.session.leaseEpoch = 9;
    if (reason === "snapshot write")
      vi.spyOn(f.api, "persistDialogueSnapshot").mockRejectedValue(
        new Error("no storage"),
      );
    if (reason === "lost authority" || reason === "wrong correlation") {
      f.store.execute = async (req) => {
        const result = await d.throughGateway(req);
        if (
          req.toolCall.name === "get_operation_status" &&
          req.toolCall.args.operation_ref === original.operationRef
        ) {
          if (reason === "lost authority") f.access.abort();
          else result.correlation_ref = "wrong";
        }
        return result;
      };
    }
    const next = await resume();
    gate.release();
    await tick(20000);
    expect(f.adapter.isTerminated()).toBe(true);
    expect(next.sent.join("")).not.toContain("dialogue_restored");
    expect(next.outputs()).toEqual([]);
    expect(f.store.writes).toHaveLength(1);
    expect(d.intents.length).toBeLessThanOrEqual(2);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("VA-R06 O reconciles a committed refund before resumption without offering another preparation", async () => {
  const { f, d, original, gate, resume, args } =
    await interruptedPreparation("prepare_refund");
  const { resultRef } = await confirmRefund(f, d, original.proposalRef);
  const next = await resume();
  expect(restoredProjection(next).tasks[1]).toMatchObject({
    task_ref: original.taskRef,
    operation_ref: original.operationRef,
    status: "succeeded",
    resource_ref: resultRef,
    revalidation_required: false,
  });
  expect(restoredProjection(next).tasks[1]?.revalidation).toBeUndefined();
  next.start("retry");
  next.propose("retry", "again", "prepare_refund", args);
  gate.release();
  await tick();
  expect(next.outputs()).toEqual([["again", "rejected"]]);
  expect(f.store.writes[1]?.content.tasks?.[1]).toMatchObject({
    activeProposalRef: null,
    status: "succeeded",
    operationRef: original.operationRef,
  });
  expect(d.executeRefund).toHaveBeenCalledOnce();
  expect(d.intents).toHaveLength(2);
});

it.each([
  "original",
  "omitted",
  "unissued",
  "unissued with changed passengers",
  "new destination",
  "new time",
  "issued collecting task",
  "same instant",
])(
  "VA-R06 P distinguishes an expired booking from another trip with %s",
  async (scenario) => {
    const f = await setup();
    const d = domain(f);
    f.store.execute = d.throughGateway;
    const wire = f.wires[0]!;
    wire.ready();
    wire.start("first");
    const scheduled = {
      mode: "scheduled",
      pickup_at: PICKUP_AT,
      time_zone: "Asia/Taipei",
    };
    wire.propose("first", "first", "prepare_booking", {
      ...booking(""),
      task_ref: undefined,
      ...(scenario === "same instant" ? { timing: scheduled } : {}),
    });
    await tick();
    expect(wire.outputs()).toEqual([["first", "ok"]]);
    const original = [...d.proposals.values()][0]!;
    original.expiresAt = new Date(0).toISOString();
    if (scenario === "issued collecting task") {
      const saved = f.store.snapshot as {
        content: PersistDialogueSnapshotCommand["content"];
      };
      saved.content.tasks!.push({
        kind: "booking",
        taskRef: "issued",
        status: "collecting",
      });
    }
    const next = await replaceWire(f);
    const call = restoredPreparation(next);
    expect(call.name).toBe("prepare_booking");
    const args: Record<string, unknown> = { ...call.args };
    if (scenario !== "original") delete args.task_ref;
    if (scenario === "issued collecting task") args.task_ref = "issued";
    if (scenario.startsWith("unissued") || scenario === "same instant")
      args.task_ref = "unissued-ref";
    if (scenario === "unissued with changed passengers")
      args.passenger_count = 2;
    if (scenario === "new destination") args.dropoff_location_ref = "another";
    if (scenario === "new time") args.timing = scheduled;
    if (scenario === "same instant")
      args.timing = { ...scheduled, pickup_at: PICKUP_AT_UTC };
    const count = f.calls.length;
    next.propose("resumed", "retry", call.name, args);
    await tick();
    const distinct = [
      "issued collecting task",
      "new destination",
      "new time",
    ].includes(scenario);
    const allowed = distinct || scenario === "original";
    expect(next.outputs()).toEqual([["retry", allowed ? "ok" : "rejected"]]);
    expect(f.calls).toHaveLength(count + Number(allowed));
    expect(d.rows.size).toBe(distinct ? 2 : 1);
    expect(d.proposals.size).toBe(allowed ? 2 : 1);
    expect(original.status).toBe(
      scenario === "original" ? "invalidated" : "prepared",
    );
    expect(f.store.writes.at(-1)?.content.tasks).toHaveLength(distinct ? 2 : 1);
  },
);

it.each(["unissued", "omitted", "other trip"])(
  "VA-R06 P checks an unbound booking against authoritative drafts under lock (%s)",
  async (scenario) => {
    const { invoke, proposal, rows, intents } = await preparedDomain();
    proposal.expiresAt = new Date(0).toISOString();
    const result = await invoke(
      voiceToolExecutionRequestSchema.shape.toolCall.parse({
        name: "prepare_booking",
        args: {
          ...booking(""),
          task_ref: scenario === "unissued" ? "new-ref" : undefined,
          ...(scenario === "other trip"
            ? { pickup_location_ref: "different" }
            : {}),
        },
      }),
    );
    expect(result.outcome).toBe(scenario === "other trip" ? "ok" : "rejected");
    expect(intents).toHaveLength(scenario === "other trip" ? 2 : 1);
    expect(rows.size).toBe(intents.length);
  },
);

it("VA-R06 O releases a restarted call ID only after the missing preparation has been verified and saved", async () => {
  const { f, d, original, gate, resume } = await interruptedPreparation(
    "prepare_booking_change",
  );
  const next = await resume();
  const call = restoredPreparation(next, 1);
  next.start("retry");
  next.propose("retry", "second", call.name, call.args);
  next.propose("retry", "second", call.name, call.args);
  gate.release();
  await tick();
  expect(next.outputs()).toEqual([["second", "ok"]]);
  expect(d.rows.size).toBe(2);
  expect(d.proposals.size).toBe(3);
  expect(original.status).toBe("invalidated");
  next.close();
  await tick(500);
  const final = f.wires[2]!;
  final.ready();
  await tick();
  expect(restoredProjection(final).tasks[1]?.operation_ref).toBe(
    original.operationRef,
  );
  expect(restoredPreparation(final, 1)).toEqual(call);
});

it("VA-R06 O rejects a restarted call ID with wrong task_ref", async () => {
  const { d, resume } = await interruptedPreparation("prepare_booking_change");
  const next = await resume();
  const call = restoredPreparation(next, 1);
  next.start("retry");
  next.propose("retry", "second", call.name, {
    ...call.args,
    task_ref: "wrong",
  });
  await tick();
  expect(next.outputs()).toEqual([]);
  expect(d.proposals.size).toBe(2);
});

it("VA-R06 O keeps the interrupted proposal inaccessible to a normal provider lookup", async () => {
  const { f, d, original, gate } = await interruptedPreparation(
    "prepare_booking_change",
  );
  f.scopes.push(["session_execute", "order_read_bound"]);
  const result = await d.invoke(
    {
      name: "get_operation_status",
      args: { operation_ref: original.operationRef },
    },
    2,
    "reconcile_" + original.proposalRef + "_" + randomUUID(),
  );
  expect(result.outcome).toBe("ok");
  expect(result.data.revalidation).toBeUndefined();
  expect(result.data.reconciled_proposal_ref).toBeUndefined();
  gate.release();
  await tick();
  expect(f.store.writes).toHaveLength(2);
});

async function completedTrip(persisted: boolean) {
  const f = await setup();
  const d = domain(f);
  f.store.execute = d.throughGateway;
  const wire = f.wires[0]!;
  wire.ready();
  wire.start("initial");
  const args = { ...booking(""), task_ref: undefined };
  wire.propose("initial", "first", "prepare_booking", args);
  await tick();
  expect(wire.outputs()).toEqual([["first", "ok"]]);
  const original = [...d.proposals.values()][0]!;
  const result = await confirmProposal(f, d, original.proposalRef);
  const order = result.data.booking_ref;
  expect(order).toEqual(expect.any(String));
  expect(d.rows.get(original.operationRef)).toMatchObject({
    status: "committed",
    boundOrderId: order,
  });
  if (persisted) {
    wire.propose("initial", "lookup", "get_operation_status", {
      operation_ref: original.operationRef,
    });
    wire.propose("initial", "different", "prepare_booking", {
      ...args,
      dropoff_location_ref: "third",
    });
    await tick();
    expect(wire.outputs().slice(-2)).toEqual([
      ["lookup", "ok"],
      ["different", "ok"],
    ]);
    expect(f.store.writes.at(-1)?.content.tasks?.[0]).toMatchObject({
      status: "succeeded",
      resourceRefs: [order],
    });
  }
  return { f, d, original, order };
}

it.each(
  [false, true].flatMap((persisted) =>
    [
      "original",
      "unissued",
      "omit",
      "change passengers",
      "new trip",
      "issued",
    ].map((scenario) => [persisted, scenario] as const),
  ),
)(
  "VA-R06 R protects the completed trip on recovery (persisted=%s, %s)",
  async (persisted, scenario) => {
    const { f, d, original, order } = await completedTrip(persisted);
    if (scenario === "issued") {
      const saved = f.store.snapshot as {
        content: PersistDialogueSnapshotCommand["content"];
      };
      saved.content.tasks!.push({
        kind: "booking",
        taskRef: "issued",
        status: "collecting",
      });
    }
    const next = await replaceWire(f);
    expect(restoredProjection(next).tasks[0]).toMatchObject({
      operation_ref: original.operationRef,
      status: "succeeded",
      resource_ref: order,
    });
    const count = f.calls.length;
    next.propose("resumed", "again", "prepare_booking", {
      ...booking("unissued-ref"),
      ...(scenario === "original" ? { task_ref: original.taskRef } : {}),
      ...(scenario === "issued" ? { task_ref: "issued" } : {}),
      ...(scenario === "omit" ? { task_ref: undefined } : {}),
      ...(scenario === "change passengers" ? { passenger_count: 2 } : {}),
      ...(scenario === "new trip" ? { dropoff_location_ref: "elsewhere" } : {}),
    });
    await tick();
    const allowed = scenario === "new trip" || scenario === "issued";
    expect(next.outputs()).toEqual([["again", allowed ? "ok" : "rejected"]]);
    expect(f.calls).toHaveLength(count + Number(allowed));
    const total = 1 + Number(persisted) + Number(allowed);
    expect(d.rows.size).toBe(total);
    expect(d.proposals.size).toBe(total);
    expect(f.store.writes).toHaveLength(total);
    expect(
      d.query.mock.calls.filter(([q]) =>
        q.includes("INSERT INTO voice.command_receipt"),
      ),
    ).toHaveLength(1);
  },
);

it.each([
  "same",
  "persisted",
  "missing consumed",
  "foreign proposal",
  "wrong action",
  "wrong receipt",
  "first wire same",
  "first wire other",
  "different time",
])(
  "VA-R06 R checks the consumed booking under the session lock (%s)",
  async (scenario) => {
    const { d, original } = await completedTrip(scenario === "persisted");
    if (scenario === "missing consumed") original.status = "invalidated";
    if (scenario === "foreign proposal") original.voiceSessionId = "another";
    if (scenario === "wrong action")
      d.rows.get(original.operationRef)!.action = "cancel_booking";
    if (scenario === "wrong receipt")
      d.state.receipt = {
        state: "succeeded",
        taskRef: original.taskRef,
        operationRef: original.operationRef,
        effect: original.effect,
        resourceRef: "different",
      };
    const count = d.intents.length;
    const result = await d.invoke(
      {
        name: "prepare_booking",
        args: {
          ...booking("unissued-ref"),
          dropoff_location_ref: [
            "same",
            "persisted",
            "different time",
            "first wire same",
          ].includes(scenario)
            ? "dropoff"
            : "elsewhere",
          timing:
            scenario === "different time"
              ? {
                  mode: "scheduled",
                  pickup_at: PICKUP_AT,
                  time_zone: "Asia/Taipei",
                }
              : { mode: "on_demand" },
        },
      },
      scenario.startsWith("first wire") ? 1 : 2,
    );
    const allowed =
      scenario === "different time" || scenario === "first wire other";
    expect(result.outcome).toBe(allowed ? "ok" : "rejected");
    expect(d.intents).toHaveLength(count + Number(allowed));
  },
);

async function editTrip(generation: number, field: string, hold = true) {
  const f = await setup();
  const d = domain(f);
  f.store.execute = d.throughGateway;
  let wire = f.wires[0]!;
  wire.ready();
  wire.start("initial");
  wire.propose("initial", "first", "prepare_booking", {
    ...booking(""),
    task_ref: undefined,
  });
  await tick();
  expect(wire.outputs()).toEqual([["first", "ok"]]);
  const first = [...d.proposals.values()][0]!;
  if (generation === 2) wire = await replaceWire(f);
  const args = {
    ...booking(first.taskRef),
    ...(field === "destination" ? { dropoff_location_ref: "new-stop" } : {}),
    ...(field === "pickup" ? { pickup_location_ref: "new-stop" } : {}),
    ...(field === "time"
      ? {
          timing: {
            mode: "scheduled",
            pickup_at: PICKUP_AT,
            time_zone: "Asia/Taipei",
          },
        }
      : {}),
    ...(field === "passengers" ? { passenger_count: 2 } : {}),
  };
  const gate = deferred();
  let saved: VoiceToolExecutionResult | undefined;
  f.store.execute = async (req) => {
    const result = await d.throughGateway(req);
    if (
      req.trustedContext.providerCallId === "update" &&
      req.trustedContext.providerConnectionGeneration === generation
    ) {
      saved = result;
      if (hold) await gate.ready;
    }
    return result;
  };
  wire.propose(
    generation === 1 ? "initial" : "resumed",
    "update",
    "prepare_booking",
    args,
  );
  await tick();
  const update = [...d.proposals.values()][1]!;
  expect(saved).toMatchObject({
    outcome: "ok",
    data: {
      operation_ref: first.operationRef,
      proposal_ref: update.proposalRef,
    },
  });
  expect(f.store.writes).toHaveLength(hold ? 1 : 2);
  const resume = async () => {
    wire.close();
    await tick(generation === 1 ? 250 : 500);
    const next = f.wires[generation]!;
    next.ready();
    await tick();
    return next;
  };
  return { f, d, first, wire, args, gate, update, resume };
}

it.each(
  [1, 2].flatMap((generation) =>
    ["destination", "pickup", "time", "passengers"].flatMap((field) =>
      [false, true].map((hold) => [generation, field, hold] as const),
    ),
  ),
)(
  "VA-R06 S reconciles generation %s booking edit to %s (response held=%s)",
  async (generation, field, hold) => {
    const { f, d, first, wire, args, gate, update, resume } = await editTrip(
      generation,
      field,
      hold,
    );
    const next = await resume();
    expect(f.route.isConnected()).toBe(true);
    const call = restoredPreparation(next);
    expect(call.args).toMatchObject(args);
    expect(first.status).toBe("invalidated");
    expect(update.proposalVersion).toBe(2);
    expect(f.store.writes).toHaveLength(2);
    expect(f.store.writes[1]?.content.tasks).toMatchObject([
      {
        operationRef: first.operationRef,
        taskRef: first.taskRef,
        activeProposalRef: update.proposalRef,
      },
    ]);
    expect(
      f.calls.filter((c) => c.toolCall.name === "prepare_booking"),
    ).toHaveLength(2);
    next.start("retry");
    next.propose("retry", "stale", "present_confirmation", {
      proposal_ref: update.proposalRef,
    });
    next.propose("retry", "split", "prepare_booking", {
      ...args,
      task_ref: "unissued-ref",
    });
    next.propose("retry", "update", call.name, call.args);
    await tick();
    expect(next.outputs()).toEqual([
      ["stale", "rejected"],
      ["split", "rejected"],
      ["update", "ok"],
    ]);
    gate.release();
    await tick();
    expect(wire.outputs().some(([id]) => id === "update")).toBe(!hold);
    expect(d.rows.size).toBe(1);
    expect(d.proposals.size).toBe(3);
    expect(f.store.writes).toHaveLength(3);
  },
);

it.each([
  "old goal",
  "wrong goal",
  "unrelated event",
  "wrong operation",
  "accepted",
  "revoked",
  "no revalidation",
  "ordinary read",
])("VA-R06 S fences an unverified target change with %s", async (reason) => {
  const { f, d, first, update, gate, resume } = await editTrip(
    2,
    "destination",
    reason !== "ordinary read",
  );
  if (reason === "revoked") d.state.session.controlOwner = "human";
  if (reason === "accepted")
    d.state.confirmation = { intentId: first.intentId, state: "accepted" };
  if (reason === "wrong operation") update.operationRef = "foreign";
  f.store.execute = async (req) => {
    const result = await d.throughGateway(req);
    if (reason === "unrelated event")
      result.data.reconciled_proposal_ref = first.proposalRef;
    if (reason === "no revalidation") delete result.data.revalidation;
    if (["old goal", "wrong goal", "ordinary read"].includes(reason)) {
      const call = result.data.revalidation as {
        args: Record<string, unknown>;
      };
      call.args.dropoff_location_ref =
        reason === "old goal" ? "dropoff" : "elsewhere";
    }
    return result;
  };
  const next = await resume();
  gate.release();
  await tick();
  expect(f.adapter.isTerminated()).toBe(true);
  expect(next.sent.join("")).not.toContain("dialogue_restored");
  expect(d.rows.size).toBe(1);
  expect(f.store.writes).toHaveLength(reason === "ordinary read" ? 2 : 1);
});

async function activeCallbackToWait(
  recovered: boolean,
  editBeforeWait = false,
) {
  const f = await setup("openai_realtime", admitted());
  const d = domain(f);
  f.store.execute = d.throughGateway;
  vi.stubEnv(
    "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY",
    randomBytes(32).toString("base64"),
  );
  vi.stubEnv("VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION", "offline");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  let wire = f.wires[0]!;
  wire.ready();
  wire.start("initial");
  const contact_ref = await verifyCallbackContact((call) =>
    d.invoke(call, 1, "verify"),
  );
  const args = {
    contact_ref,
    callback_window: "tomorrow",
    pending_goal: "support",
  };
  wire.propose("initial", "first", "prepare_callback", args);
  await tick();
  expect(wire.outputs()).toEqual([["first", "ok"]]);
  let original = [...d.proposals.values()][0]!;
  if (editBeforeWait) {
    args.callback_window = "afternoon";
    wire.propose("initial", "update", "prepare_callback", {
      ...args,
      task_ref: original.taskRef,
    });
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["update", "ok"]);
    const updated = [...d.proposals.values()].at(-1)!;
    expect(updated.operationRef).toBe(original.operationRef);
    expect(f.store.writes.at(-1)?.content.tasks?.[0]?.activeProposalRef).toBe(
      updated.proposalRef,
    );
    original = updated;
  }
  if (recovered) {
    wire.close();
    await tick(250);
    wire = f.wires[1]!;
    wire.ready();
    await tick();
    expect(restoredPreparation(wire).args).toMatchObject(args);
  } else
    wire.frame({
      type: "response.done",
      response: { id: "initial", status: "completed", output: [] },
    });
  const { handoffRef, cancel } = await requestOnAdmittedLeg(f, wire);
  const handoff = f.store.execute;
  f.store.execute = (req) =>
    req.toolCall.name === "cancel_handoff"
      ? handoff(req)
      : d.throughGateway(req);
  d.state.session.conversationMode = "handoff_wait";
  const edit = {
    ...args,
    task_ref: original.taskRef,
    callback_window: "evening",
  };
  return { f, d, wire, handoffRef, original, edit, cancel };
}

it.each(
  [true, false].flatMap((recovered) =>
    [
      "window",
      "presented",
      "goal",
      "queue",
      "expired",
      "accepted",
      "owner",
      "revoked",
      "first goal",
      "first expiry",
      "first queue",
    ].map((scenario) => [recovered, scenario] as const),
  ),
)(
  "VA-R06 T edits the latest callback after an active draft enters a wait (recovered=%s, %s)",
  async (recovered, scenario) => {
    const { f, d, wire, handoffRef, original, edit } =
      await activeCallbackToWait(recovered);
    if (scenario === "first goal") edit.pending_goal = "other";
    if (scenario === "first expiry")
      original.expiresAt = new Date(0).toISOString();
    if (scenario === "first queue") await f.queue.requestBridge(handoffRef);
    wire.propose("handoff", "preview", "prepare_callback", edit);
    await tick();
    if (scenario.startsWith("first ")) {
      expect(wire.outputs().at(-1)).toEqual(["preview", "rejected"]);
      expect(d.proposals.size).toBe(1);
      return;
    }
    expect(wire.outputs().at(-1)).toEqual(["preview", "ok"]);
    expect(original.status).toBe("invalidated");
    const preview = [...d.proposals.values()][1]!;
    expect(preview).toMatchObject({
      operationRef: original.operationRef,
      proposalVersion: 2,
      payload: {
        waitingHandoffRef: handoffRef,
        waitingLeaseEpoch: f.session.lease_epoch,
      },
    });
    const old = {
      name: "present_confirmation",
      args: { proposal_ref: preview.proposalRef },
    } as const;
    const generation = recovered ? 2 : 1;
    if (scenario === "presented") {
      expect((await d.invoke(old, generation, "playing")).outcome).toBe("ok");
      d.state.confirmation = {
        state: "readback_playing",
        intentId: preview.intentId,
        proposalId: preview.proposalId,
      };
    }
    if (scenario === "goal") edit.pending_goal = "other";
    if (scenario === "expired") preview.expiresAt = new Date(0).toISOString();
    if (scenario === "queue") {
      await f.queue.complete(handoffRef);
      await f.queue.enqueue({
        voiceSessionId: "voice",
        callId: "call",
        resourceScopeId: "scope",
        reason: "different",
      });
    }
    if (scenario === "accepted")
      d.state.confirmation = {
        state: "accepted",
        intentId: preview.intentId,
        proposalId: preview.proposalId,
      };
    if (scenario === "owner") d.state.session.controlOwner = "human";
    if (scenario === "revoked") d.grants.length = 0;
    wire.propose("handoff", "edit", "prepare_callback", {
      ...edit,
      callback_window: "morning",
    });
    await tick();
    const allowed = ["window", "presented"].includes(scenario);
    if (scenario === "owner") {
      expect(f.adapter.isTerminated()).toBe(true);
      expect(wire.outputs().at(-1)).toEqual(["preview", "ok"]);
    } else
      expect(wire.outputs().at(-1)).toEqual([
        "edit",
        allowed ? "ok" : "rejected",
      ]);
    expect(d.rows.size).toBe(1);
    expect(d.proposals.size).toBe(allowed ? 3 : 2);
    expect(f.store.writes).toHaveLength(1);
    if (!allowed) return;
    // Exercise the API independently of the worker's retired set.
    expect((await d.invoke(old, generation, "old")).error_code).toBe(
      "PROPOSAL_EXPIRED",
    );
    expect(preview.status).toBe("invalidated");
    expect(
      d.query.mock.calls.some(
        ([sql, params]) =>
          sql.includes("UPDATE voice.confirmation") &&
          params[2] === preview.proposalId,
      ),
    ).toBe(true);
    expect([...d.proposals.values()][2]).toMatchObject({
      proposalVersion: 3,
      operationRef: original.operationRef,
      status: "prepared",
      payload: { callbackWindow: "morning", waitingHandoffRef: handoffRef },
    });
    expect((await f.queue.findActiveForSession("voice"))?.handoffId).toBe(
      handoffRef,
    );
  },
);

async function correctWaitingPreview(
  recovered: boolean,
  replace: boolean,
  correct = true,
) {
  const preview = await waitingPreview(recovered, replace);
  const { wire, d, original } = preview;
  const old = {
    name: "present_confirmation",
    args: { proposal_ref: original.proposalRef },
  } as const;
  const generation = recovered ? 2 : 1;
  const presented = await d.invoke(old, generation, "read");
  expect(presented.outcome).toBe("ok");
  const confirmationId = String(presented.data.confirmation_id);
  d.state.confirmation = {
    confirmationId,
    state: "awaiting_answer",
    intentId: original.intentId,
    proposalId: original.proposalId,
    confirmationPurpose: original.confirmationPurpose,
  };
  const stored = d.confirmations.get(confirmationId)!;
  if (correct) {
    wire.propose("handoff", "correct", "respond_to_confirmation", {
      proposal_ref: original.proposalRef,
      decision: "correct",
    });
    await tick();
    const out = wire.sent
      .map((s) => JSON.parse(s))
      .find((frame) => frame.item?.call_id === "correct");
    expect(JSON.parse(out.item.output)).toMatchObject({
      outcome: "ok",
      data: { decision_status: "corrected" },
    });
    expect(original.status).toBe("invalidated");
    expect(stored).toMatchObject({ state: "invalidated", decision: "correct" });
    d.state.confirmation = null;
  }
  return { ...preview, old, stored, confirmationId, generation };
}

it.each(
  [false, true].flatMap((recovered) =>
    [false, true].flatMap((replace) =>
      [false, true].map((correct) => [recovered, replace, correct] as const),
    ),
  ),
)(
  "VA-R06 U reschedules a waiting preview (recovered=%s, replacement=%s, corrected=%s)",
  async (recovered, replace, correct) => {
    const {
      f,
      wire,
      d,
      original,
      edit,
      handoffRef,
      old,
      confirmationId,
      generation,
    } = await correctWaitingPreview(recovered, replace, correct);
    wire.propose("handoff", "edit", "prepare_callback", edit);
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["edit", "ok"]);
    expect(d.proposals.size).toBe(3);
    const updated = [...d.proposals.values()].at(-1)!;
    expect(updated).toMatchObject({
      status: "prepared",
      proposalVersion: 2,
      operationRef: original.operationRef,
      taskRef: original.taskRef,
      payload: { callbackWindow: "evening" },
    });
    expect(updated.proposalRef).not.toBe(original.proposalRef);
    expect((await d.invoke(old, generation, "old")).error_code).toBe(
      "PROPOSAL_EXPIRED",
    );
    d.state.confirmation = null;
    const read = await d.invoke(
      {
        name: "present_confirmation",
        args: { proposal_ref: updated.proposalRef },
      },
      generation,
      "new",
    );
    expect(read.outcome).toBe("ok");
    expect(read.data.confirmation_id).not.toBe(confirmationId);
    expect((await f.queue.findActiveForSession("voice"))?.handoffId).toBe(
      handoffRef,
    );
    expect(d.rows.get(original.operationRef)?.status).toBe("collecting");
    expect(f.store.writes).toHaveLength(1);
  },
);

it.each([
  "missing",
  "reject",
  "wrong intent",
  "wrong session",
  "wrong purpose",
  "wrong hash",
  "wrong lease",
  "wrong proposal",
  "expired confirmation",
  "expired proposal",
  "newer invalidation",
  "committed",
  "withdrawn",
  "takeover",
  "revoked",
  "goal",
  "replace",
])("VA-R06 U refuses to reuse a correction after %s", async (scenario) => {
  const { f, d, original, stored, edit, handoffRef } =
    await correctWaitingPreview(true, false);
  if (scenario === "missing") d.confirmations.clear();
  if (scenario === "reject") stored.decision = "reject";
  if (scenario === "wrong intent") stored.intent_id = "other";
  if (scenario === "wrong session") stored.voice_session_id = "other";
  if (scenario === "wrong purpose") stored.confirmation_purpose = "other";
  if (scenario === "wrong hash") stored.snapshot_hash = "other";
  if (scenario === "wrong lease") stored.lease_epoch = 9;
  if (scenario === "wrong proposal") stored.proposal_id = "other";
  if (scenario === "expired confirmation") stored.expires_at = new Date(0);
  if (scenario === "expired proposal")
    original.expiresAt = new Date(0).toISOString();
  if (scenario === "newer invalidation") {
    const updated = await d.invoke(
      { name: "prepare_callback", args: edit },
      2,
      "first-edit",
    );
    expect(updated.outcome).toBe("ok");
    d.proposals.get(String(updated.data.proposal_ref))!.status = "invalidated";
    edit.callback_window = "morning";
  }
  if (scenario === "committed")
    d.rows.get(original.operationRef)!.status = "committed";
  if (scenario === "withdrawn") await f.queue.complete(handoffRef);
  if (scenario === "takeover") await f.queue.requestBridge(handoffRef);
  if (scenario === "revoked") d.grants.length = 0;
  if (scenario === "goal") edit.pending_goal = "different";
  if (scenario === "replace") edit.replace_handoff_ref = handoffRef;
  const count = d.intents.length;
  expect(
    (await d.invoke({ name: "prepare_callback", args: edit }, 2, "edit"))
      .outcome,
  ).toBe("rejected");
  expect(d.intents).toHaveLength(count);
});

it.each(
  interruptedTools.flatMap((name) =>
    [1, 2].flatMap((generation) =>
      (["response", "none"] as const).map(
        (pause) => [name, generation, pause] as const,
      ),
    ),
  ),
)(
  "VA-R06 V binds an issued collecting task once for %s in generation %i (pause=%s)",
  async (name, generation, pause) => {
    const { f, d, original, gate, resume, wire, args } =
      await interruptedPreparation(name, pause, generation, true);
    const next = await resume();
    expect(f.route.isConnected()).toBe(true);
    expect(restoredPreparation(next)).toMatchObject({ name, args });
    expect(f.store.writes).toHaveLength(2);
    expect(f.store.writes[1]?.content.tasks?.[0]).toMatchObject({
      taskRef: "issued",
      operationRef: original.operationRef,
      activeProposalRef: original.proposalRef,
      status: "prepared",
    });
    expect(next.sent.join("")).not.toContain(original.proposalRef);
    gate.release();
    await tick();
    expect(wire.outputs().some(([id]) => id === "second")).toBe(
      pause === "none",
    );
    expect(
      f.calls.filter((c) => c.toolCall.name.startsWith("prepare_")),
    ).toHaveLength(2);
    expect(d.proposals.size).toBe(2);
    expect(f.store.writes).toHaveLength(2);
  },
);

it.each([
  "different operation",
  "different kind",
  "wrong destination",
  "invalidated",
  "newer proposal",
  "other intent",
  "lost control",
  "accepted",
  "pending",
  "ordinary read",
])("VA-R06 V refuses an unproven first binding with %s", async (reason) => {
  const { f, d, original, gate, resume } = await interruptedPreparation(
    "prepare_booking",
    "response",
    2,
    true,
  );
  const saved = (
    f.store.snapshot as { content: PersistDialogueSnapshotCommand["content"] }
  ).content.tasks![0]!;
  if (reason === "different operation") saved.operationRef = "another";
  if (reason === "different kind") saved.kind = "callback";
  if (reason === "wrong destination")
    original.locationEvidenceRefs[1] = "elsewhere";
  if (reason === "invalidated") original.status = "invalidated";
  if (reason === "newer proposal")
    d.proposals.set("newer", {
      ...original,
      proposalRef: "newer",
      proposalVersion: 2,
    });
  if (reason === "other intent")
    d.rows.set("another", {
      ...d.rows.get(original.operationRef)!,
      intentId: "another",
      operationRef: "another",
    });
  if (reason === "lost control") d.state.session.controlOwner = "human";
  if (reason === "accepted")
    d.state.confirmation = { state: "accepted", intentId: original.intentId };
  if (reason === "pending") d.state.command = { status: "pending" };
  if (reason === "ordinary read") {
    f.scopes.push(["session_execute", "order_read_bound"]);
    const read = await d.invoke(
      {
        name: "get_operation_status",
        args: { operation_ref: original.operationRef },
      },
      2,
      "ordinary",
    );
    expect(read.data.revalidation).toBeUndefined();
    gate.release();
    return;
  }
  const next = await resume();
  gate.release();
  await tick();
  expect(f.adapter.isTerminated()).toBe(true);
  expect(next.sent.join("")).not.toContain("dialogue_restored");
  expect(f.store.writes).toHaveLength(1);
});

const revisions = [
  ["prepare_booking", booking(""), { passenger_count: 2 }],
  ["prepare_booking_change", changes, { changes: { passenger_count: 3 } }],
  [
    "prepare_booking_cancellation",
    { booking_ref: "order", reason: "first" },
    { reason: "second" },
  ],
  ["prepare_refund", refund, { reason: "other" }],
  [
    "prepare_customer_case",
    { ...customerCase, mode: "create" },
    { description: "more detail" },
  ],
  [
    "prepare_customer_case",
    { ...customerCase, mode: "append", case_ref: "case" },
    { description: "more detail" },
  ],
  [
    "prepare_callback",
    { callback_window: "tomorrow", pending_goal: "support" },
    { callback_window: "afternoon" },
  ],
] as const;

it.each(
  [1, 2].flatMap((generation) =>
    revisions.map((revision) => [generation, ...revision] as const),
  ),
)(
  "VA-R06 W revises in generation %i then renews %s %j",
  async (generation, name, source, patch) => {
    const f = await setup();
    const d = domain(f);
    f.store.execute = d.throughGateway;
    const args = { ...source, task_ref: undefined };
    if (name === "prepare_callback") {
      vi.stubEnv(
        "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY",
        randomBytes(32).toString("base64"),
      );
      vi.stubEnv("VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION", "offline");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      Object.assign(args, {
        contact_ref: await verifyCallbackContact((call) =>
          d.invoke(call, 1, "verify"),
        ),
      });
    }
    let wire = f.wires[0]!;
    wire.ready();
    wire.start("initial");
    wire.propose("initial", "one", name, args);
    await tick();
    expect(wire.outputs()).toEqual([["one", "ok"]]);
    const first = [...d.proposals.values()][0]!;
    if (generation === 2) wire = await replaceWire(f);
    const edit = { ...args, ...patch, task_ref: first.taskRef };
    wire.propose(generation === 1 ? "initial" : "resumed", "two", name, edit);
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["two", "ok"]);
    expect(d.proposals.size).toBe(2);
    wire.close();
    await tick(generation === 1 ? 250 : 500);
    const next = f.wires[generation]!;
    next.ready();
    await tick();
    const renewal = restoredPreparation(next);
    expect(renewal).toMatchObject({ name, args: edit });
    next.start("renew");
    next.propose("renew", "three", renewal.name, renewal.args);
    await tick();
    const old = {
      name: "present_confirmation",
      args: { proposal_ref: first.proposalRef },
    } as const;
    next.propose("renew", "old", old.name, old.args);
    await tick();
    expect(next.outputs()).toEqual([
      ["three", "ok"],
      ["old", "rejected"],
    ]);
    expect((await d.invoke(old, generation + 1, "stale")).error_code).toBe(
      "PROPOSAL_EXPIRED",
    );
    expect(d.rows.size).toBe(1);
    expect(
      [...d.proposals.values()].map((p) => [
        p.operationRef,
        p.status,
        p.proposalVersion,
      ]),
    ).toEqual([
      [first.operationRef, "invalidated", 1],
      [first.operationRef, "invalidated", 2],
      [first.operationRef, "prepared", 3],
    ]);
  },
);

it.each(
  [true, false].flatMap((recovered) =>
    [true, false].map((edited) => [recovered, edited] as const),
  ),
)(
  "VA-R06 W enters the wait after active callback revision (recovered=%s, edited=%s)",
  async (recovered, edited) => {
    const { f, d, wire, edit, original, handoffRef } =
      await activeCallbackToWait(recovered, edited);
    wire.propose("handoff", "preview", "prepare_callback", edit);
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["preview", "ok"]);
    expect(original.status).toBe("invalidated");
    const proposals = [...d.proposals.values()];
    expect(proposals.at(-1)).toMatchObject({
      proposalVersion: edited ? 3 : 2,
      status: "prepared",
      operationRef: original.operationRef,
    });
    const stale = await d.invoke(
      {
        name: "present_confirmation",
        args: { proposal_ref: proposals[0]!.proposalRef },
      },
      recovered ? 2 : 1,
      "old",
    );
    expect(stale.error_code).toBe("PROPOSAL_EXPIRED");
    expect((await f.queue.findActiveForSession("voice"))?.handoffId).toBe(
      handoffRef,
    );
  },
);

it.each([
  "same event",
  "playing",
  "pending",
  "command",
  "accepted",
  "conflicting intent",
  "other task",
  "wrong grant",
  "lost access",
  "duplicate",
  "foreign slot",
  "other order",
])(
  "VA-R06 W validates an active first-generation refund edit with %s",
  async (reason) => {
    const f = await setup();
    const d = domain(f);
    f.store.execute = d.throughGateway;
    const wire = f.wires[0]!;
    wire.ready();
    wire.start("initial");
    wire.propose("initial", "one", "prepare_refund", refund);
    await tick();
    const original = [...d.proposals.values()][0]!;
    const row = d.rows.get(original.operationRef)!;
    if (reason === "playing") {
      const presented = await d.invoke(
        {
          name: "present_confirmation",
          args: { proposal_ref: original.proposalRef },
        },
        1,
        "present",
      );
      expect(presented.outcome).toBe("ok");
      d.state.confirmation = {
        intentId: row.intentId,
        proposalId: original.proposalId,
        state: "readback_playing",
      };
    }
    if (reason === "pending") d.state.receipt = { state: "pending" };
    if (reason === "command") d.state.command = { status: "pending" };
    if (reason === "accepted")
      d.state.confirmation = { intentId: row.intentId, state: "accepted" };
    if (reason === "conflicting intent")
      d.rows.set("other", { ...row, operationRef: "other", intentId: "other" });
    if (reason === "other task") original.taskRef = "elsewhere";
    if (reason === "wrong grant") original.identityGrantRef = "elsewhere";
    if (reason === "lost access") d.state.refundAccess = [];
    if (reason === "duplicate")
      d.proposals.set("other", { ...original, proposalRef: "other" });
    if (reason === "foreign slot")
      d.state.confirmation = {
        intentId: row.intentId,
        proposalId: "other",
        state: "awaiting_answer",
      };
    const count = d.proposals.size;
    const result = await d.invoke(
      {
        name: "prepare_refund",
        args: {
          ...refund,
          reason: reason === "same event" ? refund.reason : "another",
          booking_ref: reason === "other order" ? "other" : "order",
        },
      },
      1,
      reason === "same event" ? "one" : "edit",
    );
    expect(result.outcome).toBe(
      ["same event", "playing"].includes(reason) ? "ok" : "rejected",
    );
    expect(d.proposals.size).toBe(count + Number(reason === "playing"));
    if (reason === "playing") {
      expect([...d.confirmations.values()][0]?.state).toBe("invalidated");
      expect(original.status).toBe("invalidated");
    } else expect(original.status).toBe("prepared");
    if (reason === "same event")
      expect(result.data).toMatchObject({
        proposal_ref: original.proposalRef,
        expires_at: original.expiresAt,
      });
  },
);

it.each(
  [false, true].flatMap((drop) =>
    ["unchanged", "edited", "playing"].map(
      (scenario) => [drop, scenario] as const,
    ),
  ),
)(
  "VA-R06 X edits an active callback after cancellation (drop=%s, %s)",
  async (drop, scenario) => {
    const { f, d, wire, edit, original, handoffRef, cancel } =
      await activeCallbackToWait(true);
    const edited = scenario !== "unchanged";
    if (edited) {
      wire.propose("handoff", "preview", "prepare_callback", edit);
      await tick();
      expect(wire.outputs().at(-1)).toEqual(["preview", "ok"]);
    }
    const prior = [...d.proposals.values()].at(-1)!;
    const old = {
      name: "present_confirmation",
      args: { proposal_ref: prior.proposalRef },
    } as const;
    if (scenario === "playing") {
      expect((await d.invoke(old, 2, "present")).outcome).toBe("ok");
      d.state.confirmation = {
        state: "readback_playing",
        intentId: prior.intentId,
        proposalId: prior.proposalId,
      };
    }
    await cancel();
    d.state.session.conversationMode = "active";
    f.store.execute = d.throughGateway;
    let w = wire;
    if (drop) {
      wire.close();
      await tick(500);
      w = f.wires[2]!;
      w.ready();
      await tick();
      expect(f.route.isConnected()).toBe(true);
      w.start("resume");
    }
    w.propose(drop ? "resume" : "handoff", "activeAgain", "prepare_callback", {
      ...edit,
      callback_window: "morning",
    });
    await tick();
    expect(w.outputs().at(-1)).toEqual(["activeAgain", "ok"]);
    expect((await d.invoke(old, drop ? 3 : 2, "old")).error_code).toBe(
      "PROPOSAL_EXPIRED",
    );
    expect(d.rows.size).toBe(1);
    expect([...d.proposals.values()].at(-1)).toMatchObject({
      operationRef: original.operationRef,
      taskRef: original.taskRef,
      proposalVersion: edited ? 3 : 2,
      status: "prepared",
      payload: { callbackWindow: "morning", replaceHandoffRef: null },
    });
    expect([...d.proposals.values()].at(-1)?.payload).not.toHaveProperty(
      "waitingHandoffRef",
    );
    expect((await f.queue.getHandoffItem(handoffRef))?.status).toBe(
      "cancelled",
    );
    if (scenario === "playing")
      expect([...d.confirmations.values()][0]?.state).toBe("invalidated");
  },
);

it.each([
  "pending",
  "command",
  "consumed",
  "active queue",
  "accepted",
  "tampered preview",
  "wrong lease",
  "missing base",
  "ambiguous",
  "revoked",
  "different contact",
])("VA-R06 X refuses to replace a waiting callback with %s", async (reason) => {
  const { d, wire, edit, original, cancel } = await activeCallbackToWait(true);
  wire.propose("handoff", "preview", "prepare_callback", edit);
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["preview", "ok"]);
  const preview = [...d.proposals.values()].at(-1)!;
  if (reason !== "active queue") await cancel();
  d.state.session.conversationMode = "active";
  if (reason === "pending") d.state.receipt = { state: "pending" };
  if (reason === "command") d.state.command = { status: "succeeded" };
  if (reason === "consumed") preview.status = "consumed";
  if (reason === "accepted")
    d.state.confirmation = { state: "accepted", intentId: original.intentId };
  if (reason === "tampered preview") preview.payload.pendingGoal = "other";
  if (reason === "wrong lease") preview.payload.waitingLeaseEpoch = 8;
  if (reason === "missing base") d.proposals.delete(original.proposalRef);
  if (reason === "ambiguous")
    d.proposals.set("other", { ...preview, proposalRef: "other" });
  if (reason === "revoked") d.grants.length = 0;
  if (reason === "different contact")
    edit.contact_ref = await verifyCallbackContact(
      (call) => d.invoke(call, 2, "other"),
      "0923456789",
    );
  const count = d.proposals.size;
  const result = await d.invoke(
    { name: "prepare_callback", args: { ...edit, callback_window: "morning" } },
    2,
    "again",
  );
  expect(result.outcome).toBe("rejected");
  expect(d.proposals.size).toBe(count);
  expect(d.rows.size).toBe(1);
});

it.each([
  "same",
  "same direct",
  "passengers",
  "unissued",
  "issued",
  "destination",
  "destination direct",
  "pickup",
  "scheduled",
  "scheduled direct",
  "same instant",
  "later",
  "missing consumed",
  "ambiguous",
  "missing locations",
  "invalid timing",
  "wrong receipt",
  "different action",
])(
  "VA-R06 Y compares a trip first learned from a successful snapshot (%s)",
  async (scenario) => {
    const f = await setup();
    const d = domain(f);
    const pickup = Date.now() + 24 * 60 * 60_000;
    const scheduled = {
      mode: "scheduled",
      pickup_at: new Date(pickup).toISOString(),
      time_zone: "Asia/Taipei",
    } as const;
    const timed = ["same instant", "later"].includes(scenario);
    const initial = voiceToolExecutionRequestSchema.shape.toolCall.parse({
      name: "prepare_booking",
      args: {
        ...booking(""),
        task_ref: undefined,
        ...(timed ? { timing: scheduled } : {}),
      },
    });
    const first = await d.invoke(initial, 1, "prior");
    expect(first.outcome).toBe("ok");
    const original = [...d.proposals.values()][0]!;
    const result = await confirmProposal(f, d, original.proposalRef);
    const order = String(result.data.booking_ref);
    expect(d.rows.get(original.operationRef)?.boundOrderId).toBe(order);
    const state = new VoiceDialogueState();
    state.recordOperationReceipt(
      original.taskRef,
      original.operationRef,
      order,
      "succeeded",
    );
    if (scenario === "issued") state.focusTask("issued", "booking");
    f.store.snapshot = { ...f.snapshot, content: state.toSnapshotContent() };
    f.store.execute = d.throughGateway;
    f.wires[0]!.ready();
    await tick();
    const wire = await replaceWire(f);
    const task = restoredProjection(wire).tasks[0]!;
    expect(task).toMatchObject({
      task_ref: original.taskRef,
      operation_ref: original.operationRef,
      status: "succeeded",
      resource_ref: order,
    });
    expect(task.revalidation).toBeUndefined();
    expect(JSON.stringify(task)).not.toMatch(
      /pickup|dropoff|payload|timing|location|proposal_ref/,
    );
    if (scenario === "missing consumed") original.status = "invalidated";
    if (scenario === "ambiguous")
      d.proposals.set("another", { ...original, proposalRef: "another" });
    if (scenario === "missing locations") original.locationEvidenceRefs = [];
    if (scenario === "invalid timing")
      original.payload.timing = { mode: "unknown" };
    if (scenario === "wrong receipt")
      d.state.receipt = {
        state: "succeeded",
        operationRef: original.operationRef,
        taskRef: original.taskRef,
        effect: original.effect,
        resourceRef: "other",
      };
    if (scenario === "different action")
      d.rows.get(original.operationRef)!.action = "cancel_booking";
    const next = voiceToolExecutionRequestSchema.shape.toolCall.parse({
      name: "prepare_booking",
      args: {
        ...booking(""),
        task_ref:
          scenario === "issued"
            ? "issued"
            : scenario === "unissued"
              ? "unissued-ref"
              : undefined,
        ...(scenario === "passengers" ? { passenger_count: 2 } : {}),
        ...(scenario === "pickup" ? { pickup_location_ref: "new-pickup" } : {}),
        ...(scenario.startsWith("destination") ||
        [
          "missing consumed",
          "ambiguous",
          "missing locations",
          "invalid timing",
          "wrong receipt",
          "different action",
        ].includes(scenario)
          ? { dropoff_location_ref: "new-place" }
          : {}),
        ...(scenario.startsWith("scheduled") ? { timing: scheduled } : {}),
        ...(timed
          ? {
              timing: {
                ...scheduled,
                pickup_at:
                  scenario === "later"
                    ? new Date(pickup + 3600_000).toISOString()
                    : scheduled.pickup_at.replace("Z", "+00:00"),
              },
            }
          : {}),
      },
    });
    const allowed = [
      "issued",
      "pickup",
      "later",
      "destination",
      "destination direct",
      "scheduled",
      "scheduled direct",
    ].includes(scenario);
    const count = d.proposals.size;
    if (scenario.endsWith(" direct")) {
      expect((await d.invoke(next, 2, "new")).outcome).toBe(
        allowed ? "ok" : "rejected",
      );
    } else {
      wire.propose("resumed", "new", next.name, next.args);
      await tick();
      expect(wire.outputs()).toEqual([["new", allowed ? "ok" : "rejected"]]);
      expect(f.store.writes).toHaveLength(Number(allowed));
      if (allowed)
        expect(f.store.writes[0]?.content.tasks?.[0]).toMatchObject({
          operationRef: original.operationRef,
          status: "succeeded",
          resourceRefs: [order],
        });
    }
    expect(d.rows.size).toBe(1 + Number(allowed));
    expect(d.proposals.size).toBe(count + Number(allowed));
    expect(
      d.query.mock.calls.filter(([q]) =>
        q.includes("INSERT INTO voice.command_receipt"),
      ),
    ).toHaveLength(1);
  },
);

type GeoResult = {
  task_ref: string;
  field: "pickup" | "dropoff";
  location_task_ref: string;
  resolution_version: number;
  candidates: { candidate_ref: string }[];
  location_ref: string;
};

async function locationCall() {
  const f = await setup();
  const d = domain(f);
  let last: VoiceToolExecutionResult;
  f.store.execute = async (req) => (last = await d.throughGateway(req));
  let wire = f.wires[0]!;
  let response = "initial";
  wire.ready();
  wire.start(response);
  let sequence = 0;
  async function locate(args: Record<string, unknown>) {
    const id = "location-" + ++sequence;
    wire.propose(response, id, "resolve_location", args);
    await tick();
    expect(wire.outputs().at(-1)).toEqual([
      id,
      args.mode === "select" ? "ok" : "needs_input",
    ]);
    return last.data as GeoResult;
  }
  const search = (
    field: GeoResult["field"],
    description: string,
    task_ref?: string,
  ) => locate({ mode: "search", field, description, task_ref });
  const select = (s: GeoResult, version = s.resolution_version) =>
    locate({
      mode: "select",
      field: s.field,
      location_task_ref: s.location_task_ref,
      expected_resolution_version: version,
      candidate_ref: s.candidates[0]!.candidate_ref,
    });
  async function reconnect() {
    wire = await replaceWire(f);
    response = "resumed";
    return wire;
  }
  return {
    f,
    d,
    first: wire,
    search,
    select,
    reconnect,
    locate,
    lastResult: () => last,
  };
}

async function omittedTrip(alternative?: GeocodeCandidate) {
  const call = await locationCall();
  if (alternative) call.d.state.extraGeoCandidates.push(alternative);
  const start = await call.search("pickup", "Start");
  const pickup = await call.select(start);
  const end = await call.search("dropoff", "End");
  const dropoff = await call.select(end);
  const args = {
    pickup_location_ref: pickup.location_ref,
    dropoff_location_ref: dropoff.location_ref,
    timing: { mode: "on_demand" },
    passenger_count: 1,
  };
  return {
    ...call,
    pickup,
    dropoff,
    args,
    choices: { pickup: start, dropoff: end },
  };
}

async function preparedOmittedTrip(alternative?: GeocodeCandidate) {
  const trip = await omittedTrip(alternative);
  trip.first.propose("initial", "book", "prepare_booking", trip.args);
  await tick();
  expect(trip.first.outputs().at(-1)).toEqual(["book", "ok"]);
  const original = [...trip.d.proposals.values()][0]!;
  return { ...trip, original };
}

// Let the gateway finish the mutation before losing the provider reply.
function holdToolReply(f: Fixture, callId: string) {
  const gate = deferred();
  onTestFinished(gate.release);
  const execute = f.store.execute!;
  f.store.execute = async (req) => {
    const result = await execute(req);
    if (req.trustedContext.providerCallId === callId) await gate.ready;
    return result;
  };
  return gate;
}

it.each([false, true])(
  "C02 omitted task_ref restores both selections before prepare (repeat search=%s)",
  async (repeat) => {
    const { f, d, pickup, dropoff, args, search, select, reconnect } =
      await omittedTrip();
    const stops = [pickup, dropoff];
    if (repeat) stops.push(await select(await search("dropoff", "Elsewhere")));
    const current = stops.at(-1)!;
    const searches = f.calls.flatMap(({ toolCall }) =>
      toolCall.name === "resolve_location" && toolCall.args.mode === "search"
        ? [toolCall.args]
        : [],
    );
    expect(searches.map((args) => args.field)).toEqual(
      stops.map((s) => s.field),
    );
    for (const search of searches)
      expect(search).not.toHaveProperty("task_ref");
    expect(new Set(stops.map((s) => s.task_ref)).size).toBe(stops.length);
    expect(new Set(stops.map((s) => s.location_task_ref)).size).toBe(
      stops.length,
    );
    expect(f.store.writes).toHaveLength(2 * stops.length);
    expect(f.store.writes.at(-1)!.content).toMatchObject({
      activeTaskRef: current.task_ref,
      locationTaskRefs: stops.map((s) => s.location_task_ref),
      tasks: stops.map((s) => ({
        taskRef: s.task_ref,
        kind: "booking",
        status: "collecting",
      })),
    });
    const count = f.calls.length;
    const wire = await reconnect();
    expect(f.store.writes).toHaveLength(2 * stops.length);
    expect(f.calls.slice(count).map((c) => c.toolCall)).toEqual(
      stops.map((s) => ({
        name: "get_operation_status",
        args: { operation_ref: s.location_task_ref },
      })),
    );
    const projection = restoredProjection(wire);
    expect(projection).toMatchObject({
      active_task_ref: current.task_ref,
      confirmation_armed: false,
      tasks: stops.map((s) => ({
        task_ref: s.task_ref,
        status: "collecting",
        locations: [
          {
            field: s.field,
            task_ref: s.task_ref,
            location_task_ref: s.location_task_ref,
            resolution_version: s.resolution_version,
            location_ref: s.location_ref,
          },
        ],
      })),
    });
    wire.propose("resumed", "book", "prepare_booking", {
      ...args,
      pickup_location_ref: projection.tasks[0]!.locations![0]!.location_ref,
      dropoff_location_ref:
        projection.tasks.at(-1)!.locations![0]!.location_ref,
    });
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["book", "ok"]);
    expect(d.rows.size).toBe(1);
    expect([...d.proposals.values()]).toMatchObject([
      { locationEvidenceRefs: [pickup.location_ref, current.location_ref] },
    ]);
    const proposal = [...d.proposals.values()][0]!;
    expect(stops.map((s) => s.task_ref)).not.toContain(proposal.taskRef);
    expect(f.store.writes.at(-1)!.content.tasks?.at(-1)).toMatchObject({
      taskRef: proposal.taskRef,
      operationRef: proposal.operationRef,
      activeProposalRef: proposal.proposalRef,
      status: "prepared",
    });
  },
);

it.each(["pickup", "dropoff"] as const)(
  "C02 omitted task_ref restores a corrected %s on its merged draft",
  async (field) => {
    const trip = await preparedOmittedTrip();
    const { f, d, first, original, args, locate, select, reconnect } = trip;
    const prior = trip[field];
    const refined = await locate({
      mode: "refine",
      field,
      location_task_ref: prior.location_task_ref,
      expected_resolution_version: prior.resolution_version,
      description: "Elsewhere",
      clue_updates: [{ op: "set", field: "landmark", value: "Clinic" }],
    });
    const corrected = await select(refined);
    expect(corrected).toMatchObject({
      task_ref: prior.task_ref,
      location_task_ref: prior.location_task_ref,
      resolution_version: prior.resolution_version + 2,
    });
    expect(corrected.location_ref).not.toBe(prior.location_ref);
    const count = f.calls.length;
    first.propose("initial", "stale", "present_confirmation", {
      proposal_ref: original.proposalRef,
    });
    await tick();
    expect(first.outputs().at(-1)).toEqual(["stale", "rejected"]);
    expect(f.calls).toHaveLength(count);
    const wire = await reconnect();
    expect(JSON.stringify(restoredProjection(wire))).not.toContain(
      prior.location_ref,
    );
    const restored = restoredPreparation(wire, 2);
    const updated = {
      ...args,
      task_ref: original.taskRef,
      [`${field}_location_ref`]: corrected.location_ref,
    };
    expect(restored.args).toMatchObject(updated);
    wire.propose("resumed", "renew", restored.name, restored.args);
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["renew", "ok"]);
    expect(d.rows.size).toBe(1);
    expect(original.status).toBe("invalidated");
    expect([...d.proposals.values()].at(-1)).toMatchObject({
      operationRef: original.operationRef,
      locationEvidenceRefs: [
        updated.pickup_location_ref,
        updated.dropoff_location_ref,
      ],
    });
  },
);

type PreparedTrip = Awaited<ReturnType<typeof preparedOmittedTrip>>;

function tripWithClosedStop() {
  return preparedOmittedTrip({
    candidateId: "Closed",
    placeId: "Closed",
    provider: "google",
    displayName: "Closed",
    address: "Closed",
    confidence: "exact",
    metadata: { curbsideStopAllowed: false },
  });
}

async function prohibitedEdit(
  field: GeoResult["field"],
  prepared?: PreparedTrip,
) {
  const trip = prepared ?? (await tripWithClosedStop());
  const { first, d, f } = trip;
  const stop = trip[field];
  const choice = trip.choices[field];
  const writes = f.store.writes.length;
  first.propose("initial", "prohibited", "resolve_location", {
    mode: "select",
    field,
    location_task_ref: stop.location_task_ref,
    expected_resolution_version: stop.resolution_version,
    candidate_ref: choice.candidates[1]!.candidate_ref,
  });
  await tick();
  expect(first.outputs().at(-1)).toEqual(["prohibited", "rejected"]);
  const saved = d.locations.get(stop.location_task_ref)!;
  expect(saved).toMatchObject({
    taskRef: stop.task_ref,
    field,
    resolutionVersion: stop.resolution_version + 1,
    operationalStatus: "ineligible",
    locationRef: expect.any(String),
  });
  expect(saved.locationRef).not.toBe(stop.location_ref);
  expect(f.store.writes).toHaveLength(writes);
  return { ...trip, saved, choice };
}

async function rejectUnknownCandidate(
  trip: PreparedTrip,
  field: GeoResult["field"],
) {
  const { first, f, d } = trip;
  const stop = trip[field];
  const row = d.locations.get(stop.location_task_ref)!;
  const writes = f.store.writes.length;
  first.propose("initial", "bad", "resolve_location", {
    mode: "select",
    field,
    location_task_ref: stop.location_task_ref,
    expected_resolution_version: stop.resolution_version,
    candidate_ref: "unknown-candidate",
  });
  await tick();
  expect(first.outputs().at(-1)).toEqual(["bad", "rejected"]);
  expect(d.locations.get(stop.location_task_ref)).toBe(row);
  expect(f.store.writes).toHaveLength(writes);
}

async function expectReadback(
  trip: PreparedTrip | CompletedTrip,
  proposal: PreparedTrip["original"],
  id: string,
  expected: "ok" | "rejected",
) {
  const { f, d } = trip;
  const { wire, responseId } =
    "wire" in trip ? trip : { wire: trip.first, responseId: "initial" };
  const calls = f.calls.length;
  const playbacks = f.playReadback.mock.calls.length;
  const confirmations = d.confirmations.size;
  wire.propose(responseId, id, "present_confirmation", {
    proposal_ref: proposal.proposalRef,
  });
  await tick();
  const count = Number(expected === "ok");
  expect({
    output: wire.outputs().at(-1),
    calls: f.calls.length - calls,
    playbacks: f.playReadback.mock.calls.length - playbacks,
    confirmations: d.confirmations.size - confirmations,
    status: proposal.status,
  }).toEqual({
    output: [id, expected],
    calls: count,
    playbacks: count,
    confirmations: count,
    status: count ? "awaiting_confirmation" : "prepared",
  });
}

// A has two independent placeholders. B shares one unchanged selection
// with A and borrows the other from a trip C which owns both of its rows.
async function sharedStopTrip(field: GeoResult["field"]) {
  const trip = await tripWithClosedStop();
  const { first, d, search, select } = trip;
  const pickup = await select(
    await search("pickup", field === "pickup" ? "End" : "Elsewhere"),
  );
  const dropoff = await select(
    await search(
      "dropoff",
      field === "pickup" ? "Station" : "Start",
      pickup.task_ref,
    ),
  );
  const route = {
    ...trip.args,
    pickup_location_ref: pickup.location_ref,
    dropoff_location_ref: dropoff.location_ref,
  };
  first.propose("initial", "bound", "prepare_booking", {
    ...route,
    task_ref: pickup.task_ref,
  });
  await tick();
  expect(first.outputs().at(-1)).toEqual(["bound", "ok"]);
  const shared = {
    ...route,
    [`${field}_location_ref`]: trip[field].location_ref,
    timing: {
      mode: "scheduled",
      pickup_at: new Date(Date.now() + 86400000).toISOString(),
      time_zone: "Asia/Taipei",
    },
  };
  first.propose("initial", "shared", "prepare_booking", shared);
  await tick();
  expect(first.outputs().at(-1)).toEqual(["shared", "ok"]);
  const proposals = [...d.proposals.values()];
  expect(new Set(proposals.map((p) => p.taskRef)).size).toBe(3);
  const borrower = proposals[2]!;
  expect(borrower.locationEvidenceRefs).toEqual([
    shared.pickup_location_ref,
    shared.dropoff_location_ref,
  ]);
  return { ...trip, borrower, shared, bound: proposals[1]!, route };
}

it.each(
  (["pickup", "dropoff"] as const).flatMap((field) =>
    ["correction", "prohibition", "reselection"].map((edit) => ({
      field,
      edit,
    })),
  ),
)(
  "C02 omitted task_ref shared $field blocks both stale readbacks after $edit",
  async ({ field, edit }) => {
    const trip = await sharedStopTrip(field);
    const { original, borrower, bound, search, select } = trip;
    const stop = trip[field];
    if (edit === "prohibition") await prohibitedEdit(field, trip);
    else {
      const same = edit === "reselection";
      const next = same
        ? await select(trip.choices[field], stop.resolution_version)
        : await select(await search(field, "Clinic", stop.task_ref));
      expect(next.location_task_ref).toBe(stop.location_task_ref);
      expect(next.resolution_version).toBe(
        stop.resolution_version + (same ? 1 : 2),
      );
      expect(next.location_ref).not.toBe(stop.location_ref);
    }
    await expectReadback(trip, borrower, "read-b", "rejected");
    await expectReadback(trip, original, "read-a", "rejected");
    await expectReadback(trip, bound, "read-c", "ok");
  },
);

it.each(
  (["pickup", "dropoff"] as const).flatMap((field) =>
    (["original", "borrower"] as const).flatMap((role) =>
      [false, true].map((denied) => ({ field, role, denied })),
    ),
  ),
)(
  "C02 omitted task_ref shared $field keeps $role readable without a write (denied=$denied)",
  async ({ field, role, denied }) => {
    const trip = await sharedStopTrip(field);
    if (denied) await rejectUnknownCandidate(trip, field);
    await expectReadback(trip, trip[role], "read", "ok");
  },
);

it.each(
  (["pickup", "dropoff"] as const).flatMap((field) =>
    ["correction", "prohibition", "unchanged"].map((edit) => ({ field, edit })),
  ),
)(
  "C02 omitted task_ref shared $field restores only verified stops after $edit",
  async ({ field, edit }) => {
    const trip = await sharedStopTrip(field);
    const { original, borrower, bound, search, select, f, d } = trip;
    if (edit === "prohibition") await prohibitedEdit(field, trip);
    if (edit === "correction")
      await select(await search(field, "Clinic", trip[field].task_ref));
    const writes = f.store.writes.length;
    const wire = await trip.reconnect();
    const { tasks } = restoredProjection(wire);
    const index = (ref: string) => tasks.findIndex((t) => t.task_ref === ref);
    expect(f.store.writes).toHaveLength(writes);
    expect(restoredPreparation(wire, index(bound.taskRef)).args).toMatchObject(
      trip.route,
    );
    const otherKey =
      field === "pickup" ? "dropoff_location_ref" : "pickup_location_ref";
    const expectPartial = (taskRef: string, otherRef: string) => {
      const draft = tasks[index(taskRef)]!;
      expect(draft.revalidation).toBeUndefined();
      expect(draft.partial_preparation?.args).toMatchObject({
        task_ref: taskRef,
        [otherKey]: otherRef,
      });
      expect(draft.partial_preparation?.args).not.toHaveProperty(
        `${field}_location_ref`,
      );
    };
    // A cannot claim a placeholder shared with another live proposal.
    expectPartial(original.taskRef, trip.args[otherKey]);
    if (edit !== "unchanged") {
      expectPartial(borrower.taskRef, trip.shared[otherKey]);
      return;
    }
    const call = restoredPreparation(wire, index(borrower.taskRef));
    expect(call.args).toMatchObject(trip.shared);
    wire.propose("resumed", "renew", call.name, call.args);
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["renew", "ok"]);
    expect([...d.proposals.values()].at(-1)).toMatchObject({
      operationRef: borrower.operationRef,
      locationEvidenceRefs: borrower.locationEvidenceRefs,
    });
  },
);

it.each(
  (["pickup", "dropoff"] as const).flatMap((field) =>
    [false, true].map((correct) => ({ field, correct })),
  ),
)(
  "C02 omitted task_ref prohibited $field blocks stale readback (correct=$correct)",
  async ({ field, correct }) => {
    const trip = await prohibitedEdit(field);
    if (correct) await trip.select(trip.choice, trip.saved.resolutionVersion);
    await expectReadback(trip, trip.original, "read", "rejected");
  },
);

it.each(["pickup", "dropoff"] as const)(
  "C02 omitted task_ref prohibited %s stays absent until a valid selection",
  async (field) => {
    const trip = await prohibitedEdit(field);
    const { f, d, original, saved, reconnect, args } = trip;
    const writes = f.store.writes.length;
    const wire = await reconnect();
    const projection = restoredProjection(wire);
    expect(JSON.stringify(projection)).not.toContain(saved.locationRef);
    expect(JSON.stringify(projection)).not.toContain(trip[field].location_ref);
    const draft = projection.tasks.find(
      (t) => t.task_ref === original.taskRef,
    )!;
    const other = field === "pickup" ? "dropoff" : "pickup";
    expect(draft.revalidation).toBeUndefined();
    expect(draft.partial_preparation?.args).toMatchObject({
      [`${other}_location_ref`]: trip[other].location_ref,
    });
    expect(draft.partial_preparation?.args).not.toHaveProperty(
      `${field}_location_ref`,
    );
    wire.propose("resumed", "denied", "prepare_booking", {
      ...args,
      task_ref: original.taskRef,
      [`${field}_location_ref`]: saved.locationRef,
    });
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["denied", "rejected"]);
    expect(f.store.writes).toHaveLength(writes);
    expect(d.proposals.size).toBe(1);
  },
);

it.each(["pickup", "dropoff"] as const)(
  "C02 omitted task_ref prohibited stop control keeps the draft when %s is rejected before writing",
  async (field) => {
    const trip = await preparedOmittedTrip();
    await rejectUnknownCandidate(trip, field);
    await expectReadback(trip, trip.original, "read", "ok");
  },
);

it.each(["pickup", "dropoff"] as const)(
  "C02 omitted task_ref prohibited %s permits a corrected selection on the original operation",
  async (field) => {
    const trip = await prohibitedEdit(field);
    const { f, d, original, select, choice, saved, reconnect, args } = trip;
    const writes = f.store.writes.length;
    const next = await select(choice, saved.resolutionVersion);
    expect(next.resolution_version).toBe(saved.resolutionVersion + 1);
    const wire = await reconnect();
    const projection = restoredProjection(wire);
    expect(f.store.writes).toHaveLength(writes + 1);
    expect(f.store.writes.at(-1)!.content).toMatchObject({
      activeTaskRef: next.task_ref,
      locationTaskRefs: [
        trip.pickup.location_task_ref,
        trip.dropoff.location_task_ref,
      ],
    });
    expect(JSON.stringify(projection)).not.toContain(saved.locationRef);
    expect(JSON.stringify(projection)).not.toContain(trip[field].location_ref);
    const index = projection.tasks.findIndex(
      (t) => t.task_ref === original.taskRef,
    );
    const updated = {
      ...args,
      task_ref: original.taskRef,
      [`${field}_location_ref`]: next.location_ref,
    };
    const call = restoredPreparation(wire, index);
    expect(call).toMatchObject({ name: "prepare_booking", args: updated });
    wire.propose("resumed", "renew", call.name, call.args);
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["renew", "ok"]);
    expect(d.rows.size).toBe(1);
    expect([...d.proposals.values()].at(-1)).toMatchObject({
      operationRef: original.operationRef,
      locationEvidenceRefs: [
        updated.pickup_location_ref,
        updated.dropoff_location_ref,
      ],
    });
  },
);

it.each([false, true])(
  "C02 omitted task_ref recovers a committed selection before its reply without replay (after prohibition=%s)",
  async (prohibited) => {
    const { f, d, first, dropoff, original, args, reconnect, choices } =
      prohibited
        ? await prohibitedEdit("dropoff")
        : await preparedOmittedTrip();
    const gate = holdToolReply(f, "inflight");
    const ref = dropoff.location_task_ref;
    const count = f.calls.length;
    const writes = f.store.writes.length;
    const prior = d.locations.get(ref)!;
    first.propose("initial", "inflight", "resolve_location", {
      mode: "select",
      field: "dropoff",
      location_task_ref: ref,
      expected_resolution_version: prior.resolutionVersion,
      candidate_ref: choices.dropoff.candidates[0]!.candidate_ref,
    });
    await tick();
    const saved = d.locations.get(ref)!;
    expect(saved.resolutionVersion).toBe(prior.resolutionVersion + 1);
    expect(saved.operationalStatus).toBe("eligible");
    expect(saved.locationRef).not.toBe(prior.locationRef);
    expect(first.outputs().at(-1)?.[0]).toBe(
      prohibited ? "prohibited" : "book",
    );
    const wire = await reconnect();
    gate.release();
    await tick();
    expect(restoredPreparation(wire, 2).args).toMatchObject({
      ...args,
      task_ref: original.taskRef,
      dropoff_location_ref: saved.locationRef,
    });
    expect(f.calls.slice(count).map((c) => c.toolCall.name)).toEqual([
      "resolve_location",
      "get_operation_status",
      "get_operation_status",
      "get_operation_status",
    ]);
    expect(f.store.writes).toHaveLength(writes);
    expect(wire.outputs()).toEqual([]);
    expect(d.proposals.size).toBe(1);
  },
);

it("C02 omitted task_ref keeps two trips separate across a correction and disconnect", async () => {
  const { f, d, first, pickup, args, original, search, select, reconnect } =
    await preparedOmittedTrip();
  const otherPickup = await select(await search("pickup", "End"));
  const otherDropoff = await select(await search("dropoff", "Start"));
  const other = {
    ...args,
    pickup_location_ref: otherPickup.location_ref,
    dropoff_location_ref: otherDropoff.location_ref,
  };
  first.propose("initial", "return", "prepare_booking", other);
  await tick();
  expect(first.outputs().at(-1)).toEqual(["return", "ok"]);
  const second = [...d.proposals.values()].at(-1)!;
  expect(second.taskRef).not.toBe(original.taskRef);
  expect(second.operationRef).not.toBe(original.operationRef);
  const corrected = await select(
    await search("pickup", "Elsewhere", pickup.task_ref),
  );
  expect(corrected.location_task_ref).toBe(pickup.location_task_ref);
  const writes = f.store.writes.length;
  const wire = await reconnect();
  const outbound = restoredPreparation(wire, 2);
  const inbound = restoredPreparation(wire, 5);
  expect(outbound.args).toMatchObject({
    ...args,
    task_ref: original.taskRef,
    pickup_location_ref: corrected.location_ref,
  });
  expect(inbound.args).toMatchObject({ ...other, task_ref: second.taskRef });
  // A collecting placeholder cannot adopt the other trip's selections.
  wire.propose("resumed", "mix", "prepare_booking", {
    ...other,
    task_ref: pickup.task_ref,
  });
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["mix", "rejected"]);
  expect(f.store.writes).toHaveLength(writes);
  expect(d.proposals.size).toBe(2);
  wire.propose("resumed", "renew", outbound.name, outbound.args);
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["renew", "ok"]);
  expect(d.rows.size).toBe(2);
  expect(original.status).toBe("invalidated");
  expect(second.status).toBe("prepared");
});

// B binds one of A's placeholders directly, keeping its original selection.
async function directlyBoundTrip(
  field: GeoResult["field"],
  mode: "scheduled" | "on_demand" | "lost reply",
) {
  const trip = await preparedOmittedTrip();
  const { first, d, f, search, select, args } = trip;
  const other = field === "pickup" ? "dropoff" : "pickup";
  const stop = trip[field];
  const added = await select(await search(other, "Elsewhere", stop.task_ref));
  const next = {
    ...args,
    task_ref: stop.task_ref,
    [`${other}_location_ref`]: added.location_ref,
    timing:
      mode === "on_demand"
        ? args.timing
        : {
            mode: "scheduled",
            pickup_at: new Date(Date.now() + 86400000).toISOString(),
            time_zone: "Asia/Taipei",
          },
  };
  const gate = mode === "lost reply" ? holdToolReply(f, "other") : undefined;
  first.propose("initial", "other", "prepare_booking", next);
  await tick();
  if (gate) expect(first.outputs().at(-1)?.[0]).not.toBe("other");
  else expect(first.outputs().at(-1)).toEqual(["other", "ok"]);
  expect(d.proposals.size).toBe(2);
  const second = [...d.proposals.values()][1]!;
  expect(second).toMatchObject({
    taskRef: stop.task_ref,
    locationEvidenceRefs: [next.pickup_location_ref, next.dropoff_location_ref],
  });
  return { ...trip, added, next, second, gate };
}

it.each(
  (["pickup", "dropoff"] as const).flatMap((field) =>
    (["scheduled", "lost reply", "on_demand"] as const).map((mode) => ({
      field,
      mode,
    })),
  ),
)(
  "C02 omitted task_ref direct binding of $field restores both original routes ($mode)",
  async ({ field, mode }) => {
    const trip = await directlyBoundTrip(field, mode);
    const { f, d, original, second, args, added, next, gate } = trip;
    const writes = f.store.writes.length;
    const wire = await trip.reconnect();
    gate?.release();
    await tick();
    expect(f.store.writes).toHaveLength(writes + Number(!!gate));
    expect(f.store.writes.at(-1)!.content).toMatchObject({
      locationTaskRefs: [trip.pickup, trip.dropoff, added].map(
        (s) => s.location_task_ref,
      ),
      tasks: expect.arrayContaining([
        expect.objectContaining({
          taskRef: original.taskRef,
          activeProposalRef: original.proposalRef,
        }),
      ]),
    });
    const renew = { ...args, task_ref: original.taskRef };
    const checkRoutes = (connection: Wire) => {
      const { tasks } = restoredProjection(connection);
      const draft = (ref: string) => tasks.find((t) => t.task_ref === ref);
      expect(draft(second.taskRef)).toMatchObject({
        operation_ref: second.operationRef,
        revalidation: { name: "prepare_booking", args: next },
      });
      expect(draft(original.taskRef)).toMatchObject({
        operation_ref: original.operationRef,
        revalidation: { name: "prepare_booking", args: renew },
      });
      return restoredPreparation(
        connection,
        tasks.findIndex((t) => t.task_ref === original.taskRef),
      );
    };
    const call = checkRoutes(wire);
    wire.propose("resumed", "renewA", call.name, call.args);
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["renewA", "ok"]);
    expect([...d.proposals.values()].at(-1)).toMatchObject({
      operationRef: original.operationRef,
      locationEvidenceRefs: original.locationEvidenceRefs,
    });
    expect(original.status).toBe("invalidated");
    expect(second.status).toBe("prepared");
    expect(d.rows.size).toBe(2);
    wire.close();
    await tick(500);
    const third = f.wires[2]!;
    third.ready();
    await tick();
    checkRoutes(third);
  },
);

it.each(
  (["pickup", "dropoff"] as const).flatMap((field) =>
    (["pickup", "dropoff"] as const).map((edit) => ({ field, edit })),
  ),
)(
  "C02 omitted task_ref direct binding of $field never replaces A's $edit",
  async ({ field, edit }) => {
    const trip = await directlyBoundTrip(field, "scheduled");
    const { f, d, original, second, args, next, search, select } = trip;
    const changed = await select(
      await search(edit, "Station", trip[edit].task_ref),
    );
    expect(changed.location_task_ref).toBe(trip[edit].location_task_ref);
    expect(changed.location_ref).not.toBe(trip[edit].location_ref);
    await expectReadback(trip, original, "read-a", "rejected");
    const writes = f.store.writes.length;
    const wire = await trip.reconnect();
    const { tasks } = restoredProjection(wire);
    const earlier = tasks.find((t) => t.task_ref === original.taskRef)!;
    const key = `${edit}_location_ref`;
    const other = edit === "pickup" ? "dropoff" : "pickup";
    expect(earlier.revalidation).toBeUndefined();
    expect(earlier.partial_preparation?.args).not.toHaveProperty(key);
    expect(earlier.partial_preparation?.args).toMatchObject({
      task_ref: original.taskRef,
      [`${other}_location_ref`]: trip[other].location_ref,
    });
    expect(
      tasks.find((t) => t.task_ref === second.taskRef)?.revalidation,
    ).toMatchObject({
      name: "prepare_booking",
      args: edit === field ? { ...next, [key]: changed.location_ref } : next,
    });
    for (const [id, location] of [
      ["old", trip[edit]],
      ["replacement", changed],
    ] as const) {
      wire.propose("resumed", id, "prepare_booking", {
        ...args,
        task_ref: original.taskRef,
        [key]: location.location_ref,
      });
      await tick();
      expect(wire.outputs().at(-1)).toEqual([id, "rejected"]);
    }
    expect(f.store.writes).toHaveLength(writes);
    expect(d.proposals.size).toBe(2);
    expect(d.rows.size).toBe(2);
  },
);

it.each(["independent", "rejected"])(
  "C02 omitted task_ref direct binding leaves A editable when B is %s",
  async (mode) => {
    const trip = await preparedOmittedTrip();
    const { first, d, args, original, search, select, reconnect } = trip;
    const independent = mode === "independent";
    // A second search for the same destination does not prove a new trip.
    const start = independent
      ? await select(await search("pickup", "Station"))
      : trip.pickup;
    const end = await select(
      await search(
        "dropoff",
        independent ? "Elsewhere" : "End",
        start.task_ref,
      ),
    );
    const next = {
      ...args,
      task_ref: start.task_ref,
      pickup_location_ref: start.location_ref,
      dropoff_location_ref: end.location_ref,
    };
    first.propose("initial", "other", "prepare_booking", next);
    await tick();
    expect(first.outputs().at(-1)).toEqual([
      "other",
      independent ? "ok" : "rejected",
    ]);
    expect(d.proposals.size).toBe(independent ? 2 : 1);
    const corrected = await select(
      await search("pickup", "Clinic", trip.pickup.task_ref),
    );
    const wire = await reconnect();
    const { tasks } = restoredProjection(wire);
    const restored = (ref: string) =>
      restoredPreparation(
        wire,
        tasks.findIndex((t) => t.task_ref === ref),
      );
    if (independent) expect(restored(start.task_ref).args).toMatchObject(next);
    const call = restored(original.taskRef);
    expect(call.args).toMatchObject({
      ...args,
      task_ref: original.taskRef,
      pickup_location_ref: corrected.location_ref,
    });
    wire.propose("resumed", "renewA", call.name, call.args);
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["renewA", "ok"]);
    expect([...d.proposals.values()].at(-1)).toMatchObject({
      operationRef: original.operationRef,
      locationEvidenceRefs: [corrected.location_ref, trip.dropoff.location_ref],
    });
  },
);

it.each([
  "pickup",
  "corrected pickup",
  "dropoff",
  "both",
  "lost reply",
  "lost reply on pickup task",
])(
  "C02 omitted task_ref transfers the selected row only to the second trip (%s)",
  async (mode) => {
    const {
      f,
      d,
      first,
      pickup,
      dropoff,
      args,
      original,
      search,
      select,
      reconnect,
    } = await preparedOmittedTrip();
    const movesPickup = mode !== "dropoff";
    const movesDropoff = mode === "dropoff" || mode === "both";
    const bindsPickupTask = mode === "lost reply on pickup task";
    const interrupted = mode === "lost reply" || bindsPickupTask;
    const p = await select(
      await search(
        "pickup",
        "Elsewhere",
        movesPickup ? pickup.task_ref : undefined,
      ),
    );
    const q = await select(
      await search(
        "dropoff",
        "Start",
        bindsPickupTask
          ? p.task_ref
          : movesDropoff
            ? dropoff.task_ref
            : undefined,
      ),
    );
    expect(p.location_task_ref === pickup.location_task_ref).toBe(movesPickup);
    expect(q.location_task_ref === dropoff.location_task_ref).toBe(
      movesDropoff,
    );
    const gate = interrupted ? holdToolReply(f, "second") : undefined;
    first.propose("initial", "second", "prepare_booking", {
      ...args,
      ...(bindsPickupTask ? { task_ref: p.task_ref } : {}),
      pickup_location_ref: p.location_ref,
      dropoff_location_ref: q.location_ref,
    });
    await tick();
    if (interrupted) expect(first.outputs().at(-1)?.[0]).not.toBe("second");
    else expect(first.outputs().at(-1)).toEqual(["second", "ok"]);
    expect(d.proposals.size).toBe(2);
    const second = [...d.proposals.values()][1]!;
    expect(second.taskRef).not.toBe(original.taskRef);
    expect(second.locationEvidenceRefs).toEqual([
      p.location_ref,
      q.location_ref,
    ]);
    const current =
      mode === "corrected pickup"
        ? await select(await search("pickup", "Station", p.task_ref))
        : p;
    const writes = f.store.writes.length;
    const wire = await reconnect();
    gate?.release();
    await tick();
    expect(f.store.writes).toHaveLength(writes + Number(interrupted));
    expect(d.proposals.size).toBe(2);
    const checkTrips = (connection: Wire, latest: GeoResult) => {
      const { tasks } = restoredProjection(connection);
      const earlier = tasks.find((t) => t.task_ref === original.taskRef)!;
      expect(earlier.revalidation).toBeUndefined();
      expect(earlier.partial_preparation).toMatchObject({
        name: "prepare_booking",
        args: {
          task_ref: original.taskRef,
          timing: args.timing,
          passenger_count: 1,
        },
      });
      const partial = earlier.partial_preparation!.args;
      if (movesPickup)
        expect(partial).not.toHaveProperty("pickup_location_ref");
      else expect(partial.pickup_location_ref).toBe(pickup.location_ref);
      if (movesDropoff)
        expect(partial).not.toHaveProperty("dropoff_location_ref");
      else expect(partial.dropoff_location_ref).toBe(dropoff.location_ref);
      const call = restoredPreparation(
        connection,
        tasks.findIndex((t) => t.task_ref === second.taskRef),
      );
      expect(call.args).toMatchObject({
        task_ref: second.taskRef,
        pickup_location_ref: latest.location_ref,
        dropoff_location_ref: q.location_ref,
      });
      return call;
    };
    const call = checkTrips(wire, current);
    wire.propose("resumed", "renew", call.name, call.args);
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["renew", "ok"]);
    expect(d.rows.size).toBe(2);
    expect([...d.proposals.values()].at(-1)).toMatchObject({
      operationRef: second.operationRef,
      locationEvidenceRefs: [current.location_ref, q.location_ref],
    });
    if (mode === "pickup") {
      const latest = await select(
        await search("pickup", "Station", p.task_ref),
      );
      wire.close();
      await tick(500);
      const third = f.wires[2]!;
      third.ready();
      await tick();
      checkTrips(third, latest);
      expect(d.proposals.size).toBe(3);
    }
  },
);

// C owns both stops. B combines one of C's selections with a collecting
// row, optionally a new selection on a row previously used by A.
async function prepareWithBorrowedStop(
  call: Awaited<ReturnType<typeof locationCall>>,
  field: GeoResult["field"],
  prior?: GeoResult,
  loseReply = false,
) {
  const { f, d, first, search, select } = call;
  const pickup = await select(await search("pickup", "End"));
  const dropoff = await select(
    await search("dropoff", "Start", pickup.task_ref),
  );
  const route = {
    pickup_location_ref: pickup.location_ref,
    dropoff_location_ref: dropoff.location_ref,
    timing: { mode: "on_demand" },
    passenger_count: 1,
  };
  first.propose("initial", "bound", "prepare_booking", {
    ...route,
    task_ref: pickup.task_ref,
  });
  await tick();
  expect(first.outputs().at(-1)).toEqual(["bound", "ok"]);
  const borrowed = field === "pickup" ? dropoff : pickup;
  const selected = await select(
    await search(field, "Elsewhere", prior?.task_ref),
  );
  if (prior) {
    expect(selected.location_task_ref).toBe(prior.location_task_ref);
    expect(selected.location_ref).not.toBe(prior.location_ref);
  }
  const args = { ...route, [`${field}_location_ref`]: selected.location_ref };
  const gate = loseReply ? holdToolReply(f, "second") : undefined;
  const count = d.proposals.size;
  first.propose("initial", "second", "prepare_booking", args);
  await tick();
  if (loseReply) expect(first.outputs().at(-1)?.[0]).not.toBe("second");
  else expect(first.outputs().at(-1)).toEqual(["second", "ok"]);
  expect(d.proposals.size).toBe(count + 1);
  const second = [...d.proposals.values()].at(-1)!;
  expect(second.taskRef).not.toBe(borrowed.task_ref);
  expect(second.locationEvidenceRefs).toEqual([
    args.pickup_location_ref,
    args.dropoff_location_ref,
  ]);
  return { borrowed, selected, args, second, gate };
}

it.each(
  (["pickup", "dropoff"] as const).flatMap((field) =>
    [false, true].map((loseReply) => ({ field, loseReply })),
  ),
)(
  "C02 omitted task_ref borrowed stop keeps the transferred $field off A (lost reply=$loseReply)",
  async ({ field, loseReply }) => {
    const trip = await preparedOmittedTrip();
    const { f, d, original, reconnect, select, search } = trip;
    const { borrowed, selected, args, second, gate } =
      await prepareWithBorrowedStop(trip, field, trip[field], loseReply);
    const writes = f.store.writes.length;
    const wire = await reconnect();
    gate?.release();
    await tick();
    expect(f.store.writes).toHaveLength(writes + Number(loseReply));
    expect(d.proposals.size).toBe(3);
    const checkEarlier = (connection: Wire) => {
      const { tasks } = restoredProjection(connection);
      const earlier = tasks.find((t) => t.task_ref === original.taskRef)!;
      expect(earlier.revalidation).toBeUndefined();
      const otherKey = `${borrowed.field}_location_ref`;
      expect(earlier.partial_preparation?.args).toMatchObject({
        task_ref: original.taskRef,
        [otherKey]: trip[borrowed.field].location_ref,
        timing: trip.args.timing,
        passenger_count: 1,
      });
      expect(earlier.partial_preparation!.args).not.toHaveProperty(
        `${field}_location_ref`,
      );
      return tasks.findIndex((t) => t.task_ref === second.taskRef);
    };
    const call = restoredPreparation(wire, checkEarlier(wire));
    expect(call.args).toMatchObject({ ...args, task_ref: second.taskRef });
    wire.propose("resumed", "renew", call.name, call.args);
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["renew", "ok"]);
    expect(d.rows.size).toBe(3);
    expect([...d.proposals.values()].at(-1)).toMatchObject({
      operationRef: second.operationRef,
      locationEvidenceRefs: second.locationEvidenceRefs,
    });
    const latest = await select(
      await search(field, "Station", selected.task_ref),
    );
    wire.close();
    await tick(500);
    const third = f.wires[2]!;
    third.ready();
    await tick();
    const index = checkEarlier(third);
    const draft = restoredProjection(third).tasks[index]!;
    expect(draft.revalidation).toBeUndefined();
    expect(draft.partial_preparation?.args).not.toHaveProperty(
      `${field}_location_ref`,
    );
    expect(JSON.stringify(draft)).not.toContain(latest.location_ref);
    expect(d.proposals.size).toBe(4);
  },
);

it.each(
  (["pickup", "dropoff"] as const).flatMap((field) =>
    (["unchanged", "collecting", "bound", "expired"] as const).map((mode) => ({
      field,
      mode,
    })),
  ),
)(
  "C02 omitted task_ref borrowed stop renews only the original pair ($field collecting, $mode)",
  async ({ field, mode }) => {
    const base = await locationCall();
    const { f, d, search, select, reconnect } = base;
    const { selected, borrowed, second, args } = await prepareWithBorrowedStop(
      base,
      field,
    );
    const affected = mode === "collecting" ? selected : borrowed;
    const key = `${affected.field}_location_ref`;
    if (mode === "expired")
      d.locations.get(affected.location_task_ref)!.expiresAt = new Date(
        0,
      ).toISOString();
    const corrected =
      mode === "collecting" || mode === "bound"
        ? await select(
            await search(affected.field, "Station", affected.task_ref),
          )
        : undefined;
    const writes = f.store.writes.length;
    const wire = await reconnect();
    const { tasks } = restoredProjection(wire);
    const index = tasks.findIndex((t) => t.task_ref === second.taskRef);
    const draft = tasks[index]!;
    expect(f.store.writes).toHaveLength(writes);
    const original = { ...args, task_ref: second.taskRef };
    if (mode === "unchanged") {
      const call = restoredPreparation(wire, index);
      expect(call.args).toMatchObject(original);
      wire.propose("resumed", "renew", call.name, call.args);
      await tick();
      expect(wire.outputs().at(-1)).toEqual(["renew", "ok"]);
      expect([...d.proposals.values()].at(-1)).toMatchObject({
        operationRef: second.operationRef,
        locationEvidenceRefs: second.locationEvidenceRefs,
      });
      return;
    }
    const other = affected === selected ? borrowed : selected;
    expect(draft.revalidation).toBeUndefined();
    expect(draft.partial_preparation?.args).toMatchObject({
      task_ref: second.taskRef,
      [`${other.field}_location_ref`]: other.location_ref,
      timing: args.timing,
      passenger_count: 1,
    });
    expect(draft.partial_preparation!.args).not.toHaveProperty(key);
    expect(JSON.stringify(tasks)).not.toContain(affected.location_ref);
    wire.propose("resumed", "stale", "prepare_booking", original);
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["stale", "rejected"]);
    if (corrected) {
      wire.propose("resumed", "substitute", "prepare_booking", {
        ...original,
        [key]: corrected.location_ref,
      });
      await tick();
      expect(wire.outputs().at(-1)).toEqual(["substitute", "rejected"]);
      const owner = tasks.find((t) => t.task_ref === borrowed.task_ref)!;
      expect(owner.revalidation).toMatchObject({
        args: {
          [`${borrowed.field}_location_ref`]:
            mode === "bound" ? corrected.location_ref : borrowed.location_ref,
        },
      });
    }
    expect(f.store.writes).toHaveLength(writes);
    expect(d.proposals.size).toBe(2);
    expect(d.rows.size).toBe(2);
  },
);

it.each(["collecting", "bound"])(
  "C02 omitted task_ref borrowed stop retires the proposal when the %s row changes before disconnect",
  async (source) => {
    const base = await locationCall();
    const { first, f, search } = base;
    const { selected, borrowed, second } = await prepareWithBorrowedStop(
      base,
      "pickup",
    );
    const row = source === "collecting" ? selected : borrowed;
    await search(row.field, "Station", row.task_ref);
    const count = f.calls.length;
    first.propose("initial", "read", "present_confirmation", {
      proposal_ref: second.proposalRef,
    });
    await tick();
    expect(first.outputs().at(-1)).toEqual(["read", "rejected"]);
    expect(f.calls).toHaveLength(count);
    expect(f.playReadback).not.toHaveBeenCalled();
  },
);

it.each(["pickup", "dropoff"] as const)(
  "C02 omitted task_ref borrowed stop cannot follow a committed %s reselect with a lost reply",
  async (field) => {
    const trip = await preparedOmittedTrip();
    const { f, d, first, original, reconnect } = trip;
    const { selected, second } = await prepareWithBorrowedStop(
      trip,
      field,
      trip[field],
    );
    const ref = selected.location_task_ref;
    const gate = holdToolReply(f, "reselect");
    const writes = f.store.writes.length;
    const count = f.calls.length;
    first.propose("initial", "reselect", "resolve_location", {
      mode: "select",
      field,
      location_task_ref: ref,
      expected_resolution_version: selected.resolution_version,
      candidate_ref: d.locations.get(ref)!.selectedCandidateRef,
    });
    await tick();
    expect(first.outputs().at(-1)?.[0]).toBe("second");
    const saved = d.locations.get(ref)!;
    expect(saved.resolutionVersion).toBe(selected.resolution_version + 1);
    expect(saved.locationRef).not.toBe(selected.location_ref);
    const wire = await reconnect();
    gate.release();
    await tick();
    const { tasks } = restoredProjection(wire);
    expect(
      tasks.find((t) => t.task_ref === selected.task_ref)?.locations,
    ).toMatchObject([
      { location_task_ref: ref, location_ref: saved.locationRef },
    ]);
    for (const proposal of [original, second]) {
      const draft = tasks.find((t) => t.task_ref === proposal.taskRef)!;
      expect(draft.revalidation).toBeUndefined();
      expect(draft.partial_preparation!.args).not.toHaveProperty(
        `${field}_location_ref`,
      );
    }
    expect(
      f.calls
        .slice(count + 1)
        .every((c) => c.toolCall.name === "get_operation_status"),
    ).toBe(true);
    expect(f.store.writes).toHaveLength(writes);
    expect(d.proposals.size).toBe(3);
  },
);

async function completedSelectedTrip() {
  const trip = await selectedTrip();
  const { first, args, f, d } = trip;
  first.propose("initial", "prior", "prepare_booking", args);
  await tick();
  expect(first.outputs().at(-1)).toEqual(["prior", "ok"]);
  const prior = [...d.proposals.values()][0]!;
  await confirmProposal(f, d, prior.proposalRef);
  const wire = await trip.reconnect();
  return { ...trip, prior, wire, responseId: "resumed" };
}

type CompletedTrip = Awaited<ReturnType<typeof completedSelectedTrip>>;

async function prepareLaterDeparture(
  trip: CompletedTrip,
  pickup: GeoResult,
  end: GeoResult,
  scheduled = false,
) {
  const { d, wire, args, prior } = trip;
  const next = {
    ...args,
    task_ref: undefined,
    pickup_location_ref: pickup.location_ref,
    dropoff_location_ref: end.location_ref,
    timing: scheduled
      ? {
          mode: "scheduled",
          pickup_at: new Date(Date.now() + 86_400_000).toISOString(),
          time_zone: "Asia/Taipei",
        }
      : args.timing,
  };
  wire.propose("resumed", "later", "prepare_booking", next);
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["later", "ok"]);
  const later = [...d.proposals.values()].at(-1)!;
  expect(later.taskRef).not.toBe(prior.taskRef);
  expect(later.locationEvidenceRefs).toEqual([
    pickup.location_ref,
    end.location_ref,
  ]);
  return { ...trip, later, next, pickup, end };
}

async function editWithoutWrite(
  trip: CompletedTrip,
  stop: GeoResult,
  edit: "select" | "refine" | "clarification" = "select",
) {
  const { f, d, wire } = trip;
  const ref = stop.location_task_ref;
  const row = d.locations.get(ref)!;
  const writes = f.store.writes.length;
  const id = edit + "-" + stop.field;
  const clarify = edit === "clarification";
  if (clarify)
    row.candidates.push({
      ...row.candidates[0],
      candidate_ref: "ambiguous",
      pickup_point_options: [
        { pickup_point_ref: "a" },
        { pickup_point_ref: "b" },
      ],
    });
  wire.propose(trip.responseId, id, "resolve_location", {
    field: stop.field,
    location_task_ref: ref,
    expected_resolution_version: stop.resolution_version,
    ...(edit === "refine"
      ? {
          mode: "refine",
          description: "Clinic",
          clue_updates: [{ op: "remove", clue_ref: "unknown-clue" }],
        }
      : {
          mode: "select",
          candidate_ref: clarify ? "ambiguous" : "unknown-candidate",
        }),
  });
  await tick();
  const outcome = clarify ? "needs_input" : "rejected";
  expect(wire.outputs().at(-1)).toEqual([id, outcome]);
  expect(trip.lastResult()).toMatchObject({
    outcome,
    error_code: clarify ? "LOCATION_AMBIGUOUS" : "RESOURCE_NOT_ACCESSIBLE",
    data: {
      location_task_ref: ref,
      ...(clarify && { resolution_version: stop.resolution_version }),
    },
  });
  expect(d.locations.get(ref)).toBe(row);
  expect(row).toMatchObject({
    resolutionVersion: stop.resolution_version,
    locationRef: stop.location_ref,
  });
  expect(f.store.writes).toHaveLength(writes);
}

it.each(
  [true, false].flatMap((both) =>
    (
      [
        { field: "pickup", edit: "select" },
        { field: "dropoff", edit: "select" },
        { field: "pickup", edit: "refine" },
        { field: "dropoff", edit: "refine" },
        { field: "pickup", edit: "clarification" },
      ] as const
    ).map((test) => ({ ...test, both })),
  ),
)(
  "C02 omitted task_ref edit after borrowing keeps readback for $field $edit (both=$both)",
  async ({ field, edit, both }) => {
    const trip = await completedSelectedTrip();
    const { select, search, prior } = trip;
    const pickup =
      both || field === "pickup"
        ? trip.pickup
        : await select(await search("pickup", "Elsewhere"));
    const dropoff =
      both || field === "dropoff"
        ? trip.dropoff
        : await select(await search("dropoff", "Station"));
    const { later } = await prepareLaterDeparture(trip, pickup, dropoff, true);
    expect(prior.status).toBe("consumed");
    await editWithoutWrite(trip, trip[field], edit);
    await expectReadback(trip, later, "read", "ok");
    expect(prior.status).toBe("consumed");
  },
);

async function borrowAfterRejectedEdit(
  trip: CompletedTrip,
  rejected: GeoResult["field"] | "both" | "neither",
  newPickup = false,
) {
  const { pickup, dropoff } = trip;
  for (const stop of [pickup, dropoff]) {
    if (rejected !== "both" && rejected !== stop.field) continue;
    await editWithoutWrite(trip, stop);
  }
  const start = newPickup
    ? await trip.select(await trip.search("pickup", "Elsewhere"))
    : pickup;
  return prepareLaterDeparture(trip, start, dropoff, true);
}

it.each([
  { rejected: "neither", newPickup: false },
  { rejected: "dropoff", newPickup: false },
  { rejected: "dropoff", newPickup: true },
  { rejected: "both", newPickup: false },
] as const)(
  "C02 omitted task_ref rejected edit before borrowing blocks stale readback ($rejected, new pickup=$newPickup)",
  async ({ rejected, newPickup }) => {
    const trip = await borrowAfterRejectedEdit(
      await completedSelectedTrip(),
      rejected,
      newPickup,
    );
    const { later, prior, select, choice, dropoff } = trip;
    const replacement = await select(choice, dropoff.resolution_version);
    expect(replacement.location_ref).not.toBe(dropoff.location_ref);
    await expectReadback(trip, later, "read", "rejected");
    expect(prior.status).toBe("consumed");
  },
);

const editReplyFaults = [
  "correlation",
  "row",
  "tool",
  "version",
  "conflict",
] as const;

// Change only the transport reply. lastResult still holds Geo's real decision.
function distortEditReplies(
  f: Fixture,
  fault: (typeof editReplyFaults)[number],
) {
  const execute = f.store.execute!;
  f.store.execute = async (req) => {
    const actual = await execute(req);
    if (req.toolCall.name !== "resolve_location") return actual;
    const result = structuredClone(actual);
    if (fault === "correlation") result.correlation_ref = "another";
    if (fault === "row") result.data.location_task_ref = "another";
    if (fault === "tool") result.tool = "get_operation_status";
    if (fault === "version") result.data.resolution_version = 99;
    if (fault === "conflict") result.error_code = "ORDER_VERSION_CHANGED";
    return result;
  };
  return () => {
    f.store.execute = execute;
  };
}

it.each(editReplyFaults)(
  "C02 omitted task_ref rejected edit cannot restore either unverified selection (%s)",
  async (fault) => {
    const trip = await completedSelectedTrip();
    const { f, d, wire } = trip;
    distortEditReplies(f, fault);
    const { later } = await borrowAfterRejectedEdit(trip, "both");
    const writes = f.store.writes.length;
    wire.close();
    await tick(500);
    const final = f.wires[2]!;
    final.ready();
    await tick();
    const draft = restoredProjection(final).tasks.find(
      (t) => t.task_ref === later.taskRef,
    )!;
    expect(draft.revalidation).toBeUndefined();
    expect(draft.partial_preparation!.args).not.toHaveProperty(
      "pickup_location_ref",
    );
    expect(draft.partial_preparation!.args).not.toHaveProperty(
      "dropoff_location_ref",
    );
    expect(f.store.writes).toHaveLength(writes);
    expect(d.proposals.size).toBe(2);
  },
);

it.each(editReplyFaults)(
  "C02 omitted task_ref edit after borrowing retires the proposal on a mismatched %s reply",
  async (fault) => {
    const trip = await completedSelectedTrip();
    const { f, pickup, dropoff } = trip;
    const { later } = await prepareLaterDeparture(trip, pickup, dropoff, true);
    const restore = distortEditReplies(f, fault);
    await editWithoutWrite(trip, pickup);
    restore();
    await expectReadback(trip, later, "unknown", "rejected");
    // A subsequent verified refusal must not undo the previous retirement.
    await editWithoutWrite(trip, pickup, "refine");
    await expectReadback(trip, later, "retired", "rejected");
  },
);

it.each([
  "reselected",
  "prohibited",
  "searched",
  "expired before",
  "expired after",
])(
  "C02 omitted task_ref edit after borrowing cannot revive a stale departure (%s)",
  async (mode) => {
    const trip = await completedSelectedTrip();
    const { d, wire, pickup, dropoff, prior, choice, select, search } = trip;
    const { later } = await prepareLaterDeparture(trip, pickup, dropoff, true);
    const expireStops = () => {
      const now = Date.now() + 121_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      onTestFinished(() => clock.mockRestore());
      expect(Date.parse(later.expiresAt)).toBeGreaterThan(now);
    };
    if (mode === "expired before") expireStops();
    if (mode === "reselected") {
      const replacement = await select(choice, dropoff.resolution_version);
      expect(replacement.location_ref).not.toBe(dropoff.location_ref);
    }
    if (mode === "prohibited") await selectProhibitedStop(d, wire, dropoff);
    if (mode === "searched") await search("dropoff", "Station", prior.taskRef);
    await editWithoutWrite(trip, pickup);
    if (mode === "expired after") expireStops();
    await expectReadback(trip, later, "stale", "rejected");
    expect(prior.status).toBe("consumed");
  },
);

it.each(["before", "after"])(
  "C02 omitted task_ref edit after borrowing denied %s reconnect requires a renewed proposal",
  async (when) => {
    const trip = await completedSelectedTrip();
    const { f, d, wire, pickup, dropoff, prior } = trip;
    const { later, next } = await prepareLaterDeparture(
      trip,
      pickup,
      dropoff,
      true,
    );
    const writes = f.store.writes.length;
    if (when === "before") await editWithoutWrite(trip, pickup);
    wire.close();
    await tick(500);
    const final = f.wires[2]!;
    final.ready();
    await tick();
    const { tasks } = restoredProjection(final);
    const retry = restoredPreparation(
      final,
      tasks.findIndex((t) => t.task_ref === later.taskRef),
    );
    expect(retry.args).toMatchObject({ ...next, task_ref: later.taskRef });
    const reconnected = { ...trip, wire: final, responseId: "last" };
    final.start(reconnected.responseId);
    if (when === "after") await editWithoutWrite(reconnected, pickup);
    await expectReadback(reconnected, later, "old", "rejected");
    expect(f.store.writes).toHaveLength(writes);
    final.propose(reconnected.responseId, "renew", retry.name, retry.args);
    await tick();
    expect(final.outputs().at(-1)).toEqual(["renew", "ok"]);
    const renewed = [...d.proposals.values()].at(-1)!;
    expect(renewed).toMatchObject({
      operationRef: later.operationRef,
      locationEvidenceRefs: later.locationEvidenceRefs,
    });
    expect(renewed.proposalRef).not.toBe(later.proposalRef);
    await expectReadback(reconnected, renewed, "new", "ok");
    expect(prior.status).toBe("consumed");
  },
);

// Supply a prohibited alternative at the Geo storage boundary. Selecting
// it writes a new version even though the tool response is a rejection.
async function selectProhibitedStop(
  d: ReturnType<typeof domain>,
  wire: Wire,
  stop: GeoResult,
) {
  const ref = stop.location_task_ref;
  const row = d.locations.get(ref)!;
  row.candidates.push({
    ...row.candidates[0],
    candidate_ref: "prohibited",
    curbsideStopAllowed: false,
  });
  wire.propose("resumed", "prohibited", "resolve_location", {
    mode: "select",
    field: stop.field,
    location_task_ref: ref,
    expected_resolution_version: stop.resolution_version,
    candidate_ref: "prohibited",
  });
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["prohibited", "rejected"]);
  const saved = d.locations.get(ref)!;
  expect(saved).toMatchObject({
    resolutionVersion: stop.resolution_version + 1,
    operationalStatus: "ineligible",
  });
  expect(saved.locationRef).not.toBe(stop.location_ref);
  return saved.resolutionVersion;
}

async function borrowFromCompletedTrip(source: string) {
  const trip = await completedSelectedTrip();
  if (source === "pickup rejected")
    return borrowAfterRejectedEdit(trip, "pickup");
  if (source === "dropoff rejected")
    return borrowAfterRejectedEdit(trip, "dropoff");
  if (source === "both rejected") return borrowAfterRejectedEdit(trip, "both");
  const { f, d, wire, choice, dropoff, select, search, prior } = trip;
  const beforeEdits = f.store.writes.length;
  if (source === "pickup needs clarification") {
    await editWithoutWrite(trip, trip.pickup, "clarification");
    return prepareLaterDeparture(trip, trip.pickup, dropoff, true);
  }
  const version =
    source === "corrected after prohibition"
      ? await selectProhibitedStop(d, wire, dropoff)
      : dropoff.resolution_version;
  const end = source === "original" ? dropoff : await select(choice, version);
  expect(f.store.writes).toHaveLength(beforeEdits);
  const pickup = await select(
    await search(
      "pickup",
      "Elsewhere",
      source === "both reselected" ? prior.taskRef : undefined,
    ),
  );
  if (source === "both reselected")
    expect(f.store.writes).toHaveLength(beforeEdits);
  return prepareLaterDeparture(trip, pickup, end);
}

it.each([
  { source: "pickup rejected", mode: "unchanged" },
  { source: "dropoff rejected", mode: "unchanged" },
  { source: "pickup needs clarification", mode: "unchanged" },
  { source: "corrected after prohibition", mode: "unchanged" },
  { source: "both rejected", mode: "prohibited" },
  ...["unchanged", "reselected", "expired", "removed", "lost edit"].map(
    (mode) => ({ source: "both rejected", mode }),
  ),
  ...["unchanged", "expired", "reselected", "removed"].map((mode) => ({
    source: "original",
    mode,
  })),
  { source: "one reselected", mode: "unchanged" },
  ...["unchanged", "expired", "reselected", "removed", "lost edit"].map(
    (mode) => ({
      source: "both reselected",
      mode,
    }),
  ),
])(
  "C02 omitted task_ref borrowed stop from a completed trip ($source, $mode)",
  async ({ source, mode }) => {
    const { f, d, wire, choice, select, prior, later, next, pickup, end } =
      await borrowFromCompletedTrip(source);
    expect(f.store.writes.at(-1)!.content.locationTaskRefs).toEqual(
      expect.arrayContaining([pickup.location_task_ref, end.location_task_ref]),
    );
    if (mode === "expired") {
      const now = Date.now() + 121_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      onTestFinished(() => clock.mockRestore());
      f.store.snapshot = {
        ...f.store.snapshot,
        retention_expires_at: new Date(now + 60_000).toISOString(),
      };
    }
    if (mode === "removed")
      f.store.snapshot = {
        ...f.store.snapshot,
        content: {
          ...f.store.writes.at(-1)!.content,
          locationTaskRefs: [pickup.location_task_ref],
        },
      };
    if (mode === "reselected") {
      const latest = await select(choice, end.resolution_version);
      expect(latest.location_ref).not.toBe(end.location_ref);
    }
    if (mode === "prohibited") await selectProhibitedStop(d, wire, end);
    const gate = mode === "lost edit" ? holdToolReply(f, "edit") : undefined;
    if (gate) {
      wire.propose("resumed", "edit", "resolve_location", {
        mode: "select",
        field: "dropoff",
        location_task_ref: end.location_task_ref,
        expected_resolution_version: end.resolution_version,
        candidate_ref: choice.candidates[0]!.candidate_ref,
      });
      await tick();
      expect(wire.outputs().at(-1)).toEqual(["later", "ok"]);
      expect(d.locations.get(end.location_task_ref)!.resolutionVersion).toBe(
        end.resolution_version + 1,
      );
    }
    const writes = f.store.writes.length;
    wire.close();
    await tick(500);
    const final = f.wires[2]!;
    final.ready();
    await tick();
    gate?.release();
    await tick();
    const { tasks } = restoredProjection(final);
    const receipt = tasks.find((t) => t.task_ref === prior.taskRef)!;
    expect(receipt).toMatchObject({ status: "succeeded" });
    expect(receipt.revalidation).toBeUndefined();
    expect(receipt.locations).toBeUndefined();
    expect(receipt.partial_preparation).toBeUndefined();
    expect(f.store.writes).toHaveLength(writes);
    const index = tasks.findIndex((t) => t.task_ref === later.taskRef);
    const original = { ...next, task_ref: later.taskRef };
    final.start("last");
    if (mode === "unchanged") {
      const retry = restoredPreparation(final, index);
      expect(retry.args).toMatchObject(original);
      final.propose("last", "valid", retry.name, retry.args);
      await tick();
      expect(final.outputs().at(-1)).toEqual(["valid", "ok"]);
      expect([...d.proposals.values()].at(-1)).toMatchObject({
        operationRef: later.operationRef,
        locationEvidenceRefs: later.locationEvidenceRefs,
      });
    } else {
      const draft = tasks[index]!;
      expect(draft.revalidation).toBeUndefined();
      const partial = draft.partial_preparation!.args;
      expect(partial).not.toHaveProperty("dropoff_location_ref");
      if (mode === "expired")
        expect(partial).not.toHaveProperty("pickup_location_ref");
      else expect(partial.pickup_location_ref).toBe(pickup.location_ref);
      if (mode !== "removed") {
        final.propose("last", "stale", "prepare_booking", original);
        await tick();
        expect(final.outputs().at(-1)).toEqual(["stale", "rejected"]);
      }
      expect(d.proposals.size).toBe(2);
      expect(f.store.writes).toHaveLength(writes);
    }
    expect(prior.status).toBe("consumed");
    expect(d.rows.size).toBe(2);
  },
);

it("C02 omitted task_ref unrelated search preserves a draft prepared without location rows", async () => {
  const { first, search, reconnect, d } = await locationCall();
  const args = booking("existing");
  first.propose("initial", "existing", "prepare_booking", args);
  await tick();
  expect(first.outputs().at(-1)).toEqual(["existing", "ok"]);
  const prior = [...d.proposals.values()][0]!;
  await search("pickup", "Elsewhere");
  const wire = await reconnect();
  const call = restoredPreparation(wire);
  expect(call.args).toMatchObject(args);
  wire.propose("resumed", "renew", call.name, call.args);
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["renew", "ok"]);
  expect([...d.proposals.values()].at(-1)!.operationRef).toBe(
    prior.operationRef,
  );
});

it("C02 omitted task_ref borrowed stop never falls back to two unlisted rows of a completed trip", async () => {
  const { f, d, original, args, reconnect, search, select } =
    await preparedOmittedTrip();
  await confirmProposal(f, d, original.proposalRef);
  const wire = await reconnect();
  // The completed task had used placeholders. Its own new rows have
  // never belonged to the snapshot and cannot be read back as collecting.
  const pickup = await select(
    await search("pickup", "Elsewhere", original.taskRef),
  );
  const dropoff = await select(
    await search("dropoff", "Start", original.taskRef),
  );
  wire.propose("resumed", "later", "prepare_booking", {
    ...args,
    pickup_location_ref: pickup.location_ref,
    dropoff_location_ref: dropoff.location_ref,
  });
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["later", "ok"]);
  const later = [...d.proposals.values()].at(-1)!;
  for (const stop of [pickup, dropoff])
    expect(f.store.writes.at(-1)!.content.locationTaskRefs).not.toContain(
      stop.location_task_ref,
    );
  const writes = f.store.writes.length;
  wire.close();
  await tick(500);
  const final = f.wires[2]!;
  final.ready();
  await tick();
  const draft = restoredProjection(final).tasks.find(
    (t) => t.task_ref === later.taskRef,
  )!;
  expect(draft.revalidation).toBeUndefined();
  expect(draft.partial_preparation!.args).not.toHaveProperty(
    "pickup_location_ref",
  );
  expect(draft.partial_preparation!.args).not.toHaveProperty(
    "dropoff_location_ref",
  );
  expect(f.store.writes).toHaveLength(writes);
  expect(d.proposals.size).toBe(2);
});

it.each(
  (["pickup", "dropoff"] as const).flatMap((field) =>
    [false, true].map((complete) => ({ field, complete })),
  ),
)(
  "C02 omitted task_ref interrupted first own $field search across two reconnects (complete=$complete)",
  async ({ field, complete }) => {
    const { f, d, first, args, original, reconnect, search, select } =
      await preparedOmittedTrip();
    const gate = holdToolReply(f, "own");
    const writes = f.store.writes.length;
    first.propose("initial", "own", "resolve_location", {
      mode: "search",
      field,
      description: "Elsewhere",
      task_ref: original.taskRef,
    });
    await tick();
    const row = [...d.locations.values()].find(
      (l) => l.taskRef === original.taskRef && l.field === field,
    )!;
    expect(row).toBeDefined();
    expect(first.outputs().at(-1)).toEqual(["book", "ok"]);
    const count = f.calls.length;
    const wire = await reconnect();
    gate.release();
    await tick();
    const draft = restoredProjection(wire).tasks.find(
      (t) => t.task_ref === original.taskRef,
    )!;
    expect(draft.revalidation).toBeUndefined();
    expect(draft.locations).toBeUndefined();
    expect(draft.partial_preparation).toMatchObject({
      name: "prepare_booking",
      args: {
        task_ref: original.taskRef,
        timing: args.timing,
        passenger_count: 1,
      },
    });
    expect(draft.partial_preparation!.args).not.toHaveProperty(
      "pickup_location_ref",
    );
    expect(draft.partial_preparation!.args).not.toHaveProperty(
      "dropoff_location_ref",
    );
    expect(JSON.stringify(restoredProjection(wire))).not.toContain(
      row.locationTaskRef,
    );
    expect(
      f.calls
        .slice(count)
        .every((c) => c.toolCall.name === "get_operation_status"),
    ).toBe(true);
    wire.propose("resumed", "renew", "prepare_booking", {
      ...args,
      task_ref: original.taskRef,
    });
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["renew", "rejected"]);
    expect(f.store.writes).toHaveLength(writes);
    expect(d.proposals.size).toBe(1);
    const corrected = complete
      ? {
          pickup_location_ref: (
            await select(await search("pickup", "Elsewhere", original.taskRef))
          ).location_ref,
          dropoff_location_ref: (
            await select(await search("dropoff", "Start", original.taskRef))
          ).location_ref,
        }
      : undefined;
    wire.close();
    await tick(500);
    const final = f.wires[2]!;
    final.ready();
    await tick();
    const second = restoredProjection(final).tasks.findIndex(
      (t) => t.task_ref === original.taskRef,
    );
    if (!corrected) {
      const stillPartial = restoredProjection(final).tasks[second]!;
      expect(stillPartial.revalidation).toBeUndefined();
      expect(stillPartial.partial_preparation).toEqual(
        draft.partial_preparation,
      );
      expect(stillPartial.locations).toBeUndefined();
      expect(f.store.writes).toHaveLength(writes);
      return;
    }
    const call = restoredPreparation(final, second);
    expect(call.args).toMatchObject({
      ...args,
      ...corrected,
      task_ref: original.taskRef,
    });
    final.start("last");
    final.propose("last", "corrected", call.name, call.args);
    await tick();
    expect(final.outputs().at(-1)).toEqual(["corrected", "ok"]);
    expect(d.rows.size).toBe(1);
    expect([...d.proposals.values()].at(-1)).toMatchObject({
      operationRef: original.operationRef,
      locationEvidenceRefs: [
        corrected.pickup_location_ref,
        corrected.dropoff_location_ref,
      ],
    });
  },
);

it("C02 omitted task_ref interrupted first own search leaves another trip with a rejected search intact", async () => {
  const { f, d, first, args, original, search, select, reconnect } =
    await preparedOmittedTrip();
  const other = {
    ...args,
    pickup_location_ref: (await select(await search("pickup", "End")))
      .location_ref,
    dropoff_location_ref: (await select(await search("dropoff", "Start")))
      .location_ref,
  };
  first.propose("initial", "return", "prepare_booking", other);
  await tick();
  expect(first.outputs().at(-1)).toEqual(["return", "ok"]);
  const second = [...d.proposals.values()].at(-1)!;
  const writes = f.store.writes.length;
  const edit = { mode: "search", field: "pickup", description: "Elsewhere" };
  d.state.session.conversationMode = "connecting";
  first.propose("initial", "denied", "resolve_location", {
    ...edit,
    task_ref: second.taskRef,
  });
  await tick();
  expect(first.outputs().at(-1)).toEqual(["denied", "rejected"]);
  expect(d.locations.size).toBe(4);
  d.state.session.conversationMode = "active";
  const gate = holdToolReply(f, "own");
  first.propose("initial", "own", "resolve_location", {
    ...edit,
    task_ref: original.taskRef,
  });
  await tick();
  expect(d.locations.size).toBe(5);
  const wire = await reconnect();
  gate.release();
  await tick();
  expect(f.store.writes).toHaveLength(writes);
  const { tasks } = restoredProjection(wire);
  const call = restoredPreparation(
    wire,
    tasks.findIndex((t) => t.task_ref === second.taskRef),
  );
  expect(call.args).toMatchObject({ ...other, task_ref: second.taskRef });
  expect(
    tasks.find((t) => t.task_ref === original.taskRef)!.revalidation,
  ).toBeUndefined();
  wire.propose("resumed", "valid", call.name, call.args);
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["valid", "ok"]);
  expect([...d.proposals.values()].at(-1)!.operationRef).toBe(
    second.operationRef,
  );
});

it.each(["pickup", "dropoff"] as const)(
  "C02 omitted task_ref requires both stops on the booking task after its own %s correction",
  async (field) => {
    const { f, d, original, args, search, select, reconnect } =
      await preparedOmittedTrip();
    const own = await select(
      await search(field, "Elsewhere", original.taskRef),
    );
    const key = `${field}_location_ref`;
    const missing = field === "pickup" ? "dropoff" : "pickup";
    const wire = await reconnect();
    const draft = restoredProjection(wire).tasks[2]!;
    expect(draft.revalidation).toBeUndefined();
    expect(draft.partial_preparation).toMatchObject({
      name: "prepare_booking",
      args: {
        task_ref: original.taskRef,
        [key]: own.location_ref,
        timing: args.timing,
        passenger_count: 1,
      },
    });
    expect(draft.partial_preparation!.args).not.toHaveProperty(
      `${missing}_location_ref`,
    );
    const writes = f.store.writes.length;
    wire.propose("resumed", "mixed", "prepare_booking", {
      ...args,
      task_ref: original.taskRef,
      [key]: own.location_ref,
    });
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["mixed", "rejected"]);
    expect(f.store.writes).toHaveLength(writes);
    expect(d.proposals.size).toBe(1);
    const other = await select(
      await search(missing, "Start", original.taskRef),
    );
    wire.close();
    await tick(500);
    const third = f.wires[2]!;
    third.ready();
    await tick();
    const call = restoredPreparation(third, 2);
    expect(call.args).toMatchObject({
      task_ref: original.taskRef,
      [key]: own.location_ref,
      [`${missing}_location_ref`]: other.location_ref,
    });
    third.start("complete");
    third.propose("complete", "renew", call.name, call.args);
    await tick();
    expect(third.outputs().at(-1)).toEqual(["renew", "ok"]);
    expect(d.rows.size).toBe(1);
    expect([...d.proposals.values()].at(-1)!.operationRef).toBe(
      original.operationRef,
    );
  },
);

it.each([
  "expired",
  "other session",
  "other task",
  "old version",
  "unselected",
])(
  "C02 omitted task_ref withholds a merged draft's unverified stop (%s)",
  async (mode) => {
    const { d, pickup, dropoff, locate, reconnect } =
      await preparedOmittedTrip();
    const row = d.locations.get(dropoff.location_task_ref)!;
    if (mode === "expired") row.expiresAt = new Date(0).toISOString();
    if (mode === "other session") row.voiceSessionId = "foreign";
    if (mode === "other task") row.taskRef = pickup.task_ref;
    if (mode === "old version") row.resolutionVersion--;
    if (mode === "unselected") {
      await locate({
        mode: "refine",
        field: "dropoff",
        location_task_ref: dropoff.location_task_ref,
        expected_resolution_version: dropoff.resolution_version,
        description: "Elsewhere",
        clue_updates: [{ op: "set", field: "landmark", value: "Clinic" }],
      });
    }
    const projection = restoredProjection(await reconnect());
    expect(JSON.stringify(projection)).not.toContain(dropoff.location_ref);
    const draft = projection.tasks[2]!;
    expect(draft.revalidation).toBeUndefined();
    expect(draft.partial_preparation?.args).toMatchObject({
      pickup_location_ref: pickup.location_ref,
    });
    expect(draft.partial_preparation?.args).not.toHaveProperty(
      "dropoff_location_ref",
    );
    expect(d.rows.size).toBe(1);
    expect(d.proposals.size).toBe(1);
  },
);

it("C02 omitted task_ref rejects stale select and reuse of a bound order", async () => {
  const { f, d, first, pickup, original, args, reconnect } =
    await preparedOmittedTrip();
  const row = d.locations.get(pickup.location_task_ref)!;
  const writes = f.store.writes.length;
  first.propose("initial", "stale", "resolve_location", {
    mode: "select",
    field: "pickup",
    location_task_ref: pickup.location_task_ref,
    expected_resolution_version: pickup.resolution_version - 1,
    candidate_ref: row.selectedCandidateRef,
  });
  await tick();
  expect(first.outputs().at(-1)).toEqual(["stale", "rejected"]);
  expect(d.locations.get(pickup.location_task_ref)).toBe(row);
  expect(f.store.writes).toHaveLength(writes);
  await confirmProposal(f, d, original.proposalRef);
  const order = d.rows.get(original.operationRef)!.boundOrderId;
  expect(order).toBeTruthy();
  const wire = await reconnect();
  const receipt = restoredProjection(wire).tasks[2]!;
  expect(receipt).toMatchObject({
    task_ref: original.taskRef,
    status: "succeeded",
    resource_ref: order,
  });
  expect(receipt.revalidation).toBeUndefined();
  wire.propose("resumed", "retry", "prepare_booking", {
    ...args,
    task_ref: original.taskRef,
  });
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["retry", "rejected"]);
  expect(d.rows.size).toBe(1);
  expect(d.proposals.size).toBe(1);
  expect(original.status).toBe("consumed");
  expect(f.store.writes).toHaveLength(writes);
});

it.each(
  [true, false].flatMap((committed) =>
    [
      "same",
      "direct",
      "same search",
      "new stop",
      "new time",
      "original",
      "unknown stop",
      "entrance",
      "meeting point",
    ].map((mode) => ({ committed, mode })),
  ),
)(
  "VA-R06 Z compares verified stops after a new resolution ($committed, $mode)",
  async ({ committed, mode }) => {
    const { f, d, first, search, select, reconnect } = await locationCall();
    const pickup = await select(await search("pickup", "Start"));
    const choice = await search("dropoff", "End", pickup.task_ref);
    const end = await select(choice);
    const args = {
      ...booking(pickup.task_ref),
      pickup_location_ref: pickup.location_ref,
      dropoff_location_ref: end.location_ref,
    };
    first.propose("initial", "prior", "prepare_booking", args);
    await tick();
    expect(first.outputs().at(-1)).toEqual(["prior", "ok"]);
    const original = [...d.proposals.values()][0]!;
    expect(original.payload.dropoffLocation).toMatchObject({ placeId: "End" });
    if (committed) await confirmProposal(f, d, original.proposalRef);
    const wire = await reconnect();
    expect(restoredProjection(wire).tasks[0]).toMatchObject({
      status: committed ? "succeeded" : "drafting",
    });
    const next =
      mode === "new stop" || mode === "same search"
        ? await select(
            await search("dropoff", mode === "new stop" ? "Elsewhere" : "End"),
          )
        : await select(choice, end.resolution_version);
    expect(next.location_ref).not.toBe(end.location_ref);
    const row = d.locations.get(next.location_task_ref)!;
    if (mode === "unknown stop")
      row.resolvedLocation = { locationRef: next.location_ref };
    if (mode === "entrance") {
      Object.assign(original.payload.dropoffLocation as object, {
        entranceId: "A",
      });
      row.resolvedLocation!.entranceId = "B";
    }
    if (mode === "meeting point") {
      (
        original.payload.dropoffLocation as {
          pickupPlan: Record<string, unknown>;
        }
      ).pickupPlan.pickupPointRef = "p1";
      row.pickupPlan = { ...row.pickupPlan, pickupPointRef: "p2" };
    }
    const retry = voiceToolExecutionRequestSchema.shape.toolCall.parse({
      name: "prepare_booking",
      args: {
        ...args,
        dropoff_location_ref: next.location_ref,
        task_ref: mode === "original" ? original.taskRef : undefined,
        ...(mode === "new time"
          ? {
              timing: {
                mode: "scheduled",
                time_zone: "Asia/Taipei",
                pickup_at: new Date(Date.now() + 86400000).toISOString(),
              },
            }
          : {}),
      },
    });
    const distinct = [
      "new time",
      "new stop",
      "entrance",
      "meeting point",
    ].includes(mode);
    const allowed = distinct || (!committed && mode === "original");
    if (mode === "direct")
      expect((await d.invoke(retry, 2, "next")).outcome).toBe("rejected");
    else {
      wire.propose("resumed", "next", retry.name, retry.args);
      await tick();
      expect(wire.outputs().at(-1)).toEqual([
        "next",
        allowed ? "ok" : "rejected",
      ]);
    }
    expect(d.rows.size).toBe(1 + Number(distinct));
    expect(d.proposals.size).toBe(1 + Number(allowed));
    if (!distinct)
      expect([...d.proposals.values()].at(-1)!.operationRef).toBe(
        original.operationRef,
      );
  },
);

it.each([
  "search",
  "selected",
  "both",
  "only",
  "new search",
  "snapshot",
  "expired",
  "foreign",
  "wrong task",
  "wrong field",
  "older",
  "changed",
  "ineligible",
  "mismatched location",
  "rejected selection",
  "different candidate",
  "expired proof",
  "missing",
  "not saved",
])(
  "VA-R06 AA restores only current location work before preparation (%s)",
  async (scenario) => {
    const { f, d, first, search, select, reconnect } = await locationCall();
    if (scenario !== "only") {
      first.propose("initial", "prior", "prepare_customer_case", {
        ...customerCase,
        mode: "create",
        task_ref: undefined,
      });
      await tick();
      expect(first.outputs()).toEqual([["prior", "ok"]]);
      await confirmProposal(f, d, [...d.proposals.values()][0]!.proposalRef);
    }
    const start = await search("pickup", "Start");
    const picked = ["search", "only", "snapshot"].includes(scenario)
      ? undefined
      : await select(start);
    const replacement =
      scenario === "new search"
        ? await search("pickup", "Elsewhere", start.task_ref)
        : undefined;
    const end =
      scenario === "both"
        ? await select(await search("dropoff", "End", start.task_ref))
        : undefined;
    const row = d.locations.get(start.location_task_ref)!;
    if (scenario === "snapshot") {
      const state = new VoiceDialogueState();
      state.restoreFromSnapshotContent(f.store.writes[0]!.content);
      state.focusTask(start.task_ref, "booking");
      f.store.snapshot = {
        ...f.store.snapshot,
        content: {
          ...state.toSnapshotContent(),
          locationTaskRefs: [start.location_task_ref],
        },
      };
    }
    if (scenario === "expired") row.expiresAt = new Date(0).toISOString();
    if (scenario === "foreign") row.voiceSessionId = "other";
    if (scenario === "wrong task") row.taskRef = "different";
    if (scenario === "wrong field") row.field = "dropoff";
    if (scenario === "older") row.resolutionVersion--;
    if (scenario === "changed") row.resolutionVersion++;
    if (scenario === "ineligible") row.operationalStatus = "ineligible";
    if (scenario === "mismatched location") row.locationRef = "other";
    if (scenario === "rejected selection")
      row.rejectedCandidateRefs.push(row.selectedCandidateRef!);
    if (scenario === "different candidate")
      row.resolvedLocation!.selectedCandidateId = "someone else";
    if (scenario === "expired proof")
      row.resolvedLocation!.validUntil = new Date(0).toISOString();
    if (scenario === "missing") d.locations.clear();
    if (scenario === "not saved") {
      f.store.snapshot = {
        ...f.store.snapshot,
        content: { ...f.store.writes.at(-1)!.content, locationTaskRefs: [] },
      };
    }
    const count = d.rows.size;
    const writes = f.store.writes.length;
    const calls = f.calls.length;
    const w = await reconnect();
    const projection = restoredProjection(w);
    if (scenario !== "only")
      expect(projection.tasks[0]).toMatchObject({
        status: "succeeded",
        operation_ref: [...d.proposals.values()][0]!.operationRef,
      });
    expect(projection.tasks).toHaveLength(1 + count);
    const task = projection.tasks.at(-1)!;
    expect(task).toMatchObject({
      task_ref: start.task_ref,
      kind: "booking",
      status: "collecting",
    });
    expect(task.operation_ref).toBeUndefined();
    expect(JSON.stringify(task)).not.toMatch(
      /placeId|lat"|lng"|address|candidateId|resolvedLocation|pickupPlan/,
    );
    expect(d.rows.size).toBe(count);
    expect(f.store.writes).toHaveLength(writes);
    expect(
      f.calls
        .slice(calls)
        .every((c) => c.toolCall.name === "get_operation_status"),
    ).toBe(true);
    if (
      ![
        "search",
        "selected",
        "both",
        "only",
        "new search",
        "snapshot",
      ].includes(scenario)
    ) {
      expect(task).not.toHaveProperty("locations");
      expect(JSON.stringify(projection)).not.toContain(start.location_task_ref);
      return;
    }
    const current = replacement ?? picked ?? start;
    const stored = f.store.snapshot as {
      content: PersistDialogueSnapshotCommand["content"];
    };
    expect(stored.content.locationTaskRefs).toEqual([
      start.location_task_ref,
      ...(end ? [end.location_task_ref] : []),
    ]);
    const locations = (task as unknown as { locations: GeoResult[] }).locations;
    expect(locations[0]).toMatchObject({
      field: "pickup",
      location_task_ref: start.location_task_ref,
      resolution_version: current.resolution_version,
      ...(current.location_ref
        ? { location_ref: current.location_ref }
        : {
            candidates: [
              { candidate_ref: current.candidates[0]!.candidate_ref },
            ],
          }),
    });
    if (replacement)
      expect(JSON.stringify(task)).not.toContain(picked!.location_ref);
    if (end)
      expect(locations[1]).toMatchObject({
        field: "dropoff",
        location_ref: end.location_ref,
      });
    const pickup =
      locations[0]!.location_ref ?? (await select(locations[0]!)).location_ref;
    const dropoff =
      locations[1]?.location_ref ??
      (await select(await search("dropoff", "End", task.task_ref)))
        .location_ref;
    w.propose("resumed", "book", "prepare_booking", {
      ...booking(task.task_ref),
      pickup_location_ref: pickup,
      dropoff_location_ref: dropoff,
    });
    await tick();
    expect(w.outputs().at(-1)).toEqual(["book", "ok"]);
    expect(d.rows.size).toBe(count + 1);
    expect([...d.proposals.values()].at(-1)?.taskRef).toBe(task.task_ref);
  },
);

it.each([
  "unchanged",
  "once",
  "twice",
  "before wait",
  "invalidated",
  "missing",
  "ambiguous",
  "tampered",
  "lease",
  "replacement",
  "revoked",
  "unverified queue",
  "accepted",
  "expired",
  "base changed",
])(
  "VA-R06 AB verifies the latest callback window after withdrawing from the queue (%s)",
  async (scenario) => {
    const { f, d, wire, edit, original, handoffRef, cancel } =
      await activeCallbackToWait(true, scenario === "before wait");
    const windows =
      scenario === "unchanged"
        ? []
        : scenario === "twice"
          ? ["evening", "afternoon"]
          : ["evening"];
    for (const window of windows) {
      wire.propose("handoff", window, "prepare_callback", {
        ...edit,
        callback_window: window,
      });
      await tick();
      expect(wire.outputs().at(-1)).toEqual([window, "ok"]);
    }
    const preview = [...d.proposals.values()].at(-1)!;
    await cancel();
    d.state.session.conversationMode = "active";
    f.store.execute = d.throughGateway;
    if (scenario === "invalidated") preview.status = "invalidated";
    if (scenario === "missing") d.proposals.delete(preview.proposalRef);
    if (scenario === "ambiguous")
      d.proposals.set("duplicate", { ...preview, proposalRef: "duplicate" });
    if (scenario === "tampered") preview.payload.callbackWindow = "other";
    if (scenario === "lease") preview.payload.waitingLeaseEpoch = 10;
    if (scenario === "replacement")
      preview.payload.replaceHandoffRef = handoffRef;
    if (scenario === "revoked") d.grants.length = 0;
    if (scenario === "unverified queue")
      vi.spyOn(f.queue, "getHandoffItem").mockResolvedValueOnce(null);
    if (scenario === "accepted")
      d.state.confirmation = { state: "accepted", intentId: original.intentId };
    if (scenario === "expired") preview.status = "expired";
    if (scenario === "base changed") original.payload.callbackWindow = "other";
    const before = d.proposals.size;
    wire.close();
    await tick(500);
    const w = f.wires[2]!;
    w.ready();
    await tick();
    expect(f.route.isConnected()).toBe(true);
    expect(d.proposals.size).toBe(before);
    const task = restoredProjection(w).tasks[0]!;
    expect(task).toMatchObject({
      operation_ref: original.operationRef,
      revalidation_required: true,
    });
    expect(JSON.stringify(task)).not.toContain(handoffRef);
    if (
      ["unchanged", "once", "twice", "before wait", "expired"].includes(
        scenario,
      )
    ) {
      const call = restoredPreparation(w);
      expect(call.args).toMatchObject({
        callback_window: windows.at(-1) ?? "tomorrow",
      });
      w.start("resume");
      w.propose("resume", "renew", call.name, call.args);
      await tick();
      expect(w.outputs()).toEqual([["renew", "ok"]]);
      expect([...d.proposals.values()].at(-1)).toMatchObject({
        operationRef: original.operationRef,
        proposalVersion: preview.proposalVersion + 1,
        payload: {
          callbackWindow: preview.payload.callbackWindow,
          replaceHandoffRef: null,
        },
      });
    } else expect(task.revalidation).toBeUndefined();
    expect(d.rows.size).toBe(1);
    expect((await f.queue.getHandoffItem(handoffRef))?.status).toBe(
      "cancelled",
    );
  },
);

it.each(
  ["snapshot", "direct", "route"].flatMap((source) =>
    [
      "retry",
      "description",
      "append",
      "create",
      "unauthorized",
      "foreign case",
      "append retry",
      "after append",
      "no booking",
      "no booking retry",
      "missing proposal",
      "ambiguous",
      "wrong action",
      "foreign proposal",
      "wrong target",
      "revoked",
    ].map((scenario) => ({ source, scenario })),
  ),
)(
  "VA-R06 AC distinguishes case work from a completed receipt ($source, $scenario)",
  async ({ source, scenario }) => {
    const f = await setup();
    const d = domain(f);
    d.submitReview.mockReturnValue({ caseNo: "case" });
    const appending = ["append retry", "after append"].includes(scenario);
    const initial = voiceToolExecutionRequestSchema.shape.toolCall.parse({
      name: "prepare_customer_case",
      args: {
        ...customerCase,
        task_ref: undefined,
        description: "private details from original case",
        mode: appending ? "append" : "create",
        ...(appending ? { case_ref: "case" } : {}),
        ...(scenario.startsWith("no booking")
          ? { booking_ref: undefined }
          : {}),
      },
    });
    const first = f.wires[0]!;
    first.ready();
    await tick();
    if (source === "route") {
      f.store.execute = d.throughGateway;
      first.start("r");
      first.propose("r", "one", initial.name, initial.args);
      await tick();
      expect(first.outputs()).toEqual([["one", "ok"]]);
    } else expect((await d.invoke(initial, 1, "first")).outcome).toBe("ok");
    const prior = [...d.proposals.values()][0]!;
    const receipt = await confirmProposal(f, d, prior.proposalRef);
    expect(receipt.data.case_ref).toBe("case");
    if (source !== "route") {
      const state = new VoiceDialogueState();
      state.focusTask(prior.taskRef, "customer_case");
      state.recordOperationReceipt(
        prior.taskRef,
        prior.operationRef,
        String(receipt.data.case_ref),
        "succeeded",
      );
      f.store.snapshot = { ...f.snapshot, content: state.toSnapshotContent() };
    }
    f.store.execute = d.throughGateway;
    const wire = await replaceWire(f);
    const projected = restoredProjection(wire).tasks[0]!;
    expect(projected).toMatchObject({
      task_ref: prior.taskRef,
      status: "succeeded",
      operation_ref: prior.operationRef,
      resource_ref: "case",
    });
    expect(JSON.stringify(projected)).not.toMatch(
      /private details|booking_ref|order|description|payload/,
    );
    if (scenario === "missing proposal") d.proposals.delete(prior.proposalRef);
    if (scenario === "ambiguous")
      d.proposals.set("another", { ...prior, proposalRef: "another" });
    if (scenario === "wrong action")
      d.rows.get(prior.operationRef)!.action = "append_customer_case";
    if (scenario === "foreign proposal") prior.voiceSessionId = "elsewhere";
    if (scenario === "wrong target") prior.payload.bookingRef = "wrong";
    if (scenario === "revoked") d.state.authorizedOrders = ["other"];
    const append = ["append", "append retry", "foreign case"].includes(
      scenario,
    );
    const target = voiceToolExecutionRequestSchema.shape.toolCall.parse({
      name: initial.name,
      args: {
        ...customerCase,
        task_ref: undefined,
        mode: append ? "append" : "create",
        description:
          scenario === "retry"
            ? "private details from original case"
            : "additional information",
        booking_ref:
          scenario === "unauthorized"
            ? "unrelated"
            : scenario === "no booking retry"
              ? undefined
              : ["retry", "description", "after append"].includes(scenario) ||
                  append
                ? "order"
                : "other",
        ...(append
          ? { case_ref: scenario === "foreign case" ? "foreign" : "case" }
          : {}),
      },
    });
    const count = d.proposals.size;
    const allowed = ["append", "create", "after append", "no booking"].includes(
      scenario,
    );
    if (source === "direct") {
      expect((await d.invoke(target, 2, "next")).outcome).toBe(
        allowed ? "ok" : "rejected",
      );
    } else {
      wire.propose("resumed", "next", target.name, target.args);
      await tick();
      expect(wire.outputs()).toEqual([["next", allowed ? "ok" : "rejected"]]);
      if (allowed)
        expect(f.store.writes.at(-1)!.content.tasks![0]).toMatchObject({
          operationRef: prior.operationRef,
          status: "succeeded",
          resourceRefs: ["case"],
        });
    }
    expect(d.rows.size).toBe(1 + Number(allowed));
    expect(d.proposals.size).toBe(count + Number(allowed));
    expect(d.submitReview).toHaveBeenCalledTimes(appending ? 0 : 1);
    expect(d.rows.get(prior.operationRef)?.status).toBe("committed");
  },
);

it("VA-R06 AA carries current clue refs through refine, reconnect and explicit removal", async () => {
  const { f, d, search, locate, reconnect } = await locationCall();
  const start = await search("pickup", "Start");
  const refine = {
    mode: "refine",
    field: "pickup",
    location_task_ref: start.location_task_ref,
    description: "Start",
    expected_resolution_version: start.resolution_version,
  };
  const refined = await locate({
    ...refine,
    clue_updates: [{ op: "set", field: "locality", value: "Private locality" }],
  });
  const row = d.locations.get(start.location_task_ref)!;
  const w = await reconnect();
  const task = restoredProjection(w).tasks[0]!;
  const clue_ref = row.currentClues[0]!.clue_ref;
  expect(task).toMatchObject({
    locations: [
      {
        location_task_ref: start.location_task_ref,
        resolution_version: refined.resolution_version,
        current_clues: [{ clue_ref, field: "locality" }],
      },
    ],
  });
  expect(JSON.stringify(task)).not.toContain('"value":"Private locality"');
  const removed = await locate({
    ...refine,
    expected_resolution_version: refined.resolution_version,
    clue_updates: [{ op: "remove", clue_ref }],
  });
  w.close();
  await tick(500);
  const final = f.wires[2]!;
  final.ready();
  await tick();
  expect(restoredProjection(final).tasks[0]).toMatchObject({
    locations: [{ resolution_version: removed.resolution_version }],
  });
  expect(final.sent.join("")).not.toContain(clue_ref);
  expect(d.rows.size).toBe(0);
});

it.each([
  "ordinary",
  "address scope",
  "order scope",
  "session scope",
  "generation",
  "unknown task",
])(
  "VA-R06 AA denies location reconciliation without a verified binding (%s)",
  async (reason) => {
    const { f, d, search } = await locationCall();
    const start = await search(
      "pickup",
      "Start",
      reason === "unknown task" ? "not-issued" : undefined,
    );
    if (reason === "unknown task") {
      expect(f.store.writes).toHaveLength(0);
      return;
    }
    f.scopes.push(
      ["session_execute", "order_read_bound", "address_resolve"].filter(
        (s) => !s.startsWith(reason.split(" ")[0]!),
      ),
    );
    const read = f.store.execute!({
      toolCall: {
        name: "get_operation_status",
        args: { operation_ref: start.location_task_ref },
      },
      trustedContext: buildTrustedExecutionContext({
        voiceSessionId: "voice",
        resourceScopeId: "scope",
        routeProfileVersion: 2,
        leaseEpoch: f.session.lease_epoch,
        sessionVersion: f.session.session_version,
        inputEpoch: f.session.input_epoch,
        providerConnectionGeneration: reason === "generation" ? 1 : 2,
        providerCallId: "another",
        ...(reason === "ordinary"
          ? {}
          : { executionRef: "reconcile_location_" + randomUUID() }),
      }),
    });
    if (reason === "order scope") {
      await expect(read).rejects.toMatchObject({
        code: "VOICE_UNAUTHORIZED_SCOPE",
      });
      return;
    }
    const result = await read;
    expect(result.outcome).toBe("rejected");
    expect(JSON.stringify(result)).not.toContain(
      start.candidates[0]!.candidate_ref,
    );
    expect(d.rows.size).toBe(0);
  },
);

async function selectedTrip() {
  const call = await locationCall();
  const pickup = await call.select(await call.search("pickup", "Start"));
  const choice = await call.search("dropoff", "End", pickup.task_ref);
  const dropoff = await call.select(choice);
  const args = {
    ...booking(pickup.task_ref),
    pickup_location_ref: pickup.location_ref,
    dropoff_location_ref: dropoff.location_ref,
  };
  return { ...call, pickup, dropoff, choice, args };
}

it.each(
  [1, 2].flatMap((generation) =>
    [
      "omitted",
      "invented",
      "another task",
      "mixed",
      "reversed",
      "same field",
      "expired",
      "wrong candidate",
      "independent",
    ].flatMap((mode) =>
      [true, false].map((direct) => ({ generation, mode, direct })),
    ),
  ),
)(
  "VA-R06 AD binds both selected fields before allocating an intent ($generation, $mode, direct=$direct)",
  async ({ generation, mode, direct }) => {
    const { f, d, first, search, select, reconnect, args, pickup, dropoff } =
      await selectedTrip();
    const other = await select(await search("pickup", "Start"));
    const stop = await select(await search("dropoff", "End", other.task_ref));
    const wire = generation === 1 ? first : await reconnect();
    const response = generation === 1 ? "initial" : "resumed";
    const row = d.locations.get(dropoff.location_task_ref)!;
    const attempt = { ...args, task_ref: args.task_ref as string | undefined };
    if (mode === "omitted") attempt.task_ref = undefined;
    if (mode === "invented") attempt.task_ref = "invented";
    if (mode === "another task") attempt.task_ref = other.task_ref;
    if (mode === "mixed") attempt.dropoff_location_ref = stop.location_ref;
    if (mode === "reversed") {
      attempt.pickup_location_ref = dropoff.location_ref;
      attempt.dropoff_location_ref = pickup.location_ref;
    }
    if (mode === "same field")
      attempt.dropoff_location_ref = pickup.location_ref;
    if (mode === "expired") row.expiresAt = new Date(0).toISOString();
    if (mode === "wrong candidate") row.selectedCandidateRef = "foreign";
    const independent = mode === "independent";
    if (independent) {
      wire.propose(response, "original", "prepare_booking", args);
      await tick();
      expect(wire.outputs().at(-1)).toEqual(["original", "ok"]);
      attempt.task_ref = other.task_ref;
      attempt.pickup_location_ref = other.location_ref;
      attempt.dropoff_location_ref = stop.location_ref;
    }
    const call = voiceToolExecutionRequestSchema.shape.toolCall.parse({
      name: "prepare_booking",
      args: attempt,
    });
    const expected = independent ? "ok" : "rejected";
    if (direct)
      expect((await d.invoke(call, generation, "attempt")).outcome).toBe(
        expected,
      );
    else {
      wire.propose(response, "attempt", call.name, call.args);
      await tick();
      expect(wire.outputs().at(-1)).toEqual(["attempt", expected]);
    }
    expect(d.rows.size).toBe(independent ? 2 : 0);
    expect(d.proposals.size).toBe(independent ? 2 : 0);
    expect(f.route.isConnected()).toBe(true);
    if (!independent && mode !== "expired" && mode !== "wrong candidate") {
      wire.propose(response, "original", "prepare_booking", args);
      await tick();
      expect(wire.outputs().at(-1)).toEqual(["original", "ok"]);
      expect([...d.rows.values()].map((i) => i.taskRef)).toEqual([
        pickup.task_ref,
      ]);
    }
  },
);

it.each(
  [1, 2].flatMap((generation) =>
    [
      "pickup",
      "dropoff",
      "omit",
      "wrong field",
      "wrong task",
      "no location",
      "unauthorized",
      "retired",
      "interrupted",
    ].map((mode) => ({ generation, mode })),
  ),
)(
  "VA-R06 AE binds only a verified first change to an unbound location ($generation, $mode)",
  async ({ generation, mode }) => {
    const { f, d, first, search, select, reconnect } = await locationCall();
    const field = mode === "pickup" ? "pickup" : "dropoff";
    const place = await select(await search(field, "Start"));
    const wire = generation === 1 ? first : await reconnect();
    const response = generation === 1 ? "initial" : "resumed";
    if (mode === "retired")
      d.locations
        .get(place.location_task_ref)!
        .rejectedCandidateRefs.push(
          d.locations.get(place.location_task_ref)!.selectedCandidateRef!,
        );
    const args = {
      booking_ref: mode === "unauthorized" ? "unrelated" : "order",
      task_ref:
        mode === "omit"
          ? undefined
          : mode === "wrong task"
            ? "someone"
            : place.task_ref,
      changes:
        mode === "no location"
          ? { passenger_count: 2 }
          : {
              [(mode === "wrong field" ? "pickup" : field) + "_location_ref"]:
                place.location_ref,
            },
    };
    const gate = deferred();
    if (mode === "interrupted") {
      f.store.execute = async (request) => {
        const result = await d.throughGateway(request);
        if (request.toolCall.name === "prepare_booking_change")
          await gate.ready;
        return result;
      };
    }
    wire.propose(response, "change", "prepare_booking_change", args);
    await tick();
    const ok = ["pickup", "dropoff", "interrupted"].includes(mode);
    if (mode !== "interrupted")
      expect(wire.outputs().at(-1)).toEqual(["change", ok ? "ok" : "rejected"]);
    expect(f.route.isConnected()).toBe(true);
    expect(d.rows.size).toBe(Number(ok));
    expect(d.proposals.size).toBe(Number(ok));
    if (!ok) return;
    const proposal = [...d.proposals.values()][0]!;
    expect(proposal.taskRef).toBe(place.task_ref);
    wire.close();
    await tick(generation === 1 ? 250 : 500);
    const final = f.wires.at(-1)!;
    final.ready();
    await tick();
    gate.release();
    expect(f.route.isConnected()).toBe(true);
    expect(restoredProjection(final).tasks).toMatchObject([
      {
        task_ref: place.task_ref,
        kind: "booking_change",
        operation_ref: proposal.operationRef,
      },
    ]);
    const restored = restoredPreparation(final);
    expect(restored.args).toMatchObject(args);
    final.start("finish");
    final.propose("finish", "again", restored.name, restored.args);
    await tick();
    expect(final.outputs().at(-1)).toEqual(["again", "ok"]);
    expect([...d.proposals.values()].at(-1)!.operationRef).toBe(
      proposal.operationRef,
    );
    const changedOrder = await d.invoke(
      voiceToolExecutionRequestSchema.shape.toolCall.parse({
        name: "prepare_booking_change",
        args: { ...args, booking_ref: "other" },
      }),
      generation + 1,
      "different",
    );
    expect(changedOrder.outcome).toBe("rejected");
    expect(d.rows.size).toBe(1);
  },
);

it.each(
  (["pickup", "dropoff"] as const).flatMap((field) =>
    [
      "unchanged",
      "search",
      "select",
      "reselect",
      "reprepared",
      "expired",
      "tamper",
      "wrong field",
      "wrong session",
      "missing",
      "removed",
      "withdrawn",
      "stale",
      "newer",
    ].map((mode) => ({ field, mode })),
  ),
)(
  "VA-R06 AF resumes only the current $field revision of a prepared trip ($mode)",
  async ({ field, mode }) => {
    const { f, d, first, search, select, reconnect, pickup, dropoff, args } =
      await selectedTrip();
    const initial = {
      ...args,
      passenger_count: 3,
      luggage_count: 2,
      passenger_instructions: "call upon arrival",
    };
    first.propose("initial", "book", "prepare_booking", initial);
    await tick();
    expect(first.outputs().at(-1)).toEqual(["book", "ok"]);
    const prior = [...d.proposals.values()][0]!;
    const old = field === "pickup" ? pickup : dropoff;
    let latest = old;
    if (mode === "reselect") {
      const row = d.locations.get(old.location_task_ref)!;
      latest = await select({
        ...old,
        candidates: [{ candidate_ref: row.selectedCandidateRef! }],
      });
    } else if (mode !== "unchanged") {
      latest = await search(field, "Elsewhere", old.task_ref);
      if (mode !== "search") latest = await select(latest);
    }
    const key =
      field === "pickup" ? "pickup_location_ref" : "dropoff_location_ref";
    const updated = { ...initial, [key]: latest.location_ref };
    if (mode === "reprepared") {
      first.propose("initial", "edit", "prepare_booking", updated);
      await tick();
      expect(first.outputs().at(-1)).toEqual(["edit", "ok"]);
    }
    const row = d.locations.get(latest.location_task_ref)!;
    if (mode === "expired") row.expiresAt = new Date(0).toISOString();
    if (mode === "tamper") row.resolvedLocation!.locationRef = "tampered";
    if (mode === "wrong field")
      row.field = field === "pickup" ? "dropoff" : "pickup";
    if (mode === "wrong session") row.voiceSessionId = "foreign";
    if (mode === "missing") d.locations.delete(latest.location_task_ref);
    if (mode === "removed")
      f.store.snapshot = {
        ...f.store.snapshot,
        content: { ...f.store.writes.at(-1)!.content, locationTaskRefs: [] },
      };
    if (mode === "withdrawn")
      row.rejectedCandidateRefs.push(row.selectedCandidateRef!);
    if (mode === "stale") row.resolutionVersion--;
    if (mode === "newer") row.resolutionVersion++;
    const wire = await reconnect();
    const projection = restoredProjection(wire);
    const t = projection.tasks[0]!;
    expect(projection.confirmation_armed).toBe(false);
    expect(t).toMatchObject({
      task_ref: old.task_ref,
      operation_ref: prior.operationRef,
      revalidation_required: true,
    });
    expect(JSON.stringify(t)).not.toMatch(
      /placeId|selectedCandidateId|pickupPlan|normalizedAddress/,
    );
    if (mode !== "unchanged") {
      expect(JSON.stringify(t)).not.toContain(old.location_ref);
      expect(prior.status).toBe("invalidated");
      expect(
        (
          await d.invoke(
            {
              name: "present_confirmation",
              args: { proposal_ref: prior.proposalRef },
            },
            2,
            "old",
          )
        ).outcome,
      ).toBe("rejected");
    }
    wire.propose("resumed", "slot", "present_confirmation", {
      proposal_ref: prior.proposalRef,
    });
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["slot", "rejected"]);
    if (
      !["unchanged", "search", "select", "reselect", "reprepared"].includes(
        mode,
      )
    ) {
      expect(t.revalidation).toBeUndefined();
      expect(JSON.stringify(t)).not.toContain(latest.location_ref);
      return;
    }
    const current = t.locations?.find((l) => l.field === field);
    expect(current).toMatchObject({
      location_task_ref: old.location_task_ref,
      resolution_version: latest.resolution_version,
    });
    if (mode === "search") {
      expect(t.revalidation).toBeUndefined();
      expect(t.partial_preparation?.args).toMatchObject({
        passenger_count: 3,
        luggage_count: 2,
        task_ref: old.task_ref,
      });
      expect(t.partial_preparation?.args).not.toHaveProperty(key);
      const chosen = await select(current!);
      wire.propose("resumed", "renew", "prepare_booking", {
        ...t.partial_preparation!.args,
        [key]: chosen.location_ref,
      });
    } else {
      const prepared = restoredPreparation(wire);
      expect(prepared.args).toMatchObject(updated);
      wire.propose("resumed", "renew", prepared.name, prepared.args);
    }
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["renew", "ok"]);
    expect(d.rows.size).toBe(1);
    const fresh = [...d.proposals.values()].at(-1)!;
    expect(fresh.operationRef).toBe(prior.operationRef);
    expect(fresh.proposalRef).not.toBe(prior.proposalRef);
    expect(fresh.locationEvidenceRefs).toContain(
      d.locations.get(old.location_task_ref)!.locationRef,
    );
    wire.close();
    await tick(500);
    const third = f.wires[2]!;
    third.ready();
    await tick();
    expect(restoredPreparation(third).args).toMatchObject({
      [key]: d.locations.get(old.location_task_ref)!.locationRef,
    });
  },
);

it.each(
  [true, false].flatMap((recovered) =>
    [
      "search",
      "select",
      "two tasks",
      "callback edit",
      "after cancel",
      "waiting",
      "lease",
      "owner",
      "revoked",
      "call",
      "unconfirmed",
    ].map((mode) => ({ recovered, mode })),
  ),
)(
  "VA-R06 AG keeps waiting locations only after verified cancellation ($recovered, $mode)",
  async ({ recovered, mode }) => {
    const { f, d, wire, original, edit, cancel, handoffRef } =
      await activeCallbackToWait(recovered);
    const writes = f.store.writes.length;
    const resume = async () => {
      await cancel();
      d.state.session.conversationMode = "active";
      f.store.execute = d.throughGateway;
    };
    if (mode === "after cancel") await resume();
    const execute = f.store.execute!;
    let result!: VoiceToolExecutionResult;
    f.store.execute = async (request) => (result = await execute(request));
    const locate = async (id: string, args: Record<string, unknown>) => {
      wire.propose("handoff", id, "resolve_location", args);
      await tick();
      expect(wire.outputs().at(-1)).toEqual([
        id,
        args.mode === "select" ? "ok" : "needs_input",
      ]);
      return result.data as GeoResult;
    };
    const start = await locate("start", {
      mode: "search",
      field: "pickup",
      description: "Start",
    });
    const latest =
      mode === "select"
        ? await locate("sel", {
            mode: "select",
            field: start.field,
            location_task_ref: start.location_task_ref,
            expected_resolution_version: start.resolution_version,
            candidate_ref: start.candidates[0]!.candidate_ref,
          })
        : start;
    const second =
      mode === "two tasks"
        ? await locate("end", {
            mode: "search",
            field: "dropoff",
            description: "End",
          })
        : undefined;
    if (mode === "callback edit") {
      wire.propose("handoff", "edit", "prepare_callback", edit);
      await tick();
      expect(wire.outputs().at(-1)).toEqual(["edit", "ok"]);
    }
    if (mode !== "after cancel") {
      expect(f.store.writes).toHaveLength(writes);
      expect(d.rows.size).toBe(1);
      wire.propose(
        "handoff",
        "blocked",
        "prepare_booking",
        booking(start.task_ref),
      );
      await tick();
      expect(d.rows.size).toBe(1);
      expect((await f.queue.getHandoffItem(handoffRef))?.status).toBe("queued");
      if (
        [
          "waiting",
          "lease",
          "owner",
          "revoked",
          "call",
          "unconfirmed",
        ].includes(mode)
      ) {
        if (mode !== "waiting") {
          f.store.execute = async (request) => {
            const response = await execute(request);
            if (mode === "lease") f.session.lease_epoch++;
            if (mode === "owner") f.session.control_owner = "human";
            if (mode === "revoked") f.access.abort();
            if (mode === "call") f.session.call_id = "different";
            if (mode === "unconfirmed") response.data.status = "queued";
            return response;
          };
          wire.propose("handoff", "cancel", "cancel_handoff", {
            handoff_ref: handoffRef,
          });
          await tick();
        }
        wire.close();
        await tick(1000);
        expect(f.store.writes).toHaveLength(writes);
        expect(f.wires).toHaveLength(recovered ? 2 : 1);
        return;
      }
      await resume();
    }
    expect(f.store.writes).toHaveLength(writes + 1);
    expect(f.store.writes.at(-1)!.content.locationTaskRefs).toEqual([
      latest.location_task_ref,
      ...(second ? [second.location_task_ref] : []),
    ]);
    wire.close();
    await tick(recovered ? 500 : 250);
    const final = f.wires.at(-1)!;
    final.ready();
    await tick();
    const tasks = restoredProjection(final).tasks;
    expect(tasks[0]?.operation_ref).toBe(original.operationRef);
    expect(restoredPreparation(final).args).toMatchObject({
      callback_window: mode === "callback edit" ? "evening" : "tomorrow",
    });
    expect(tasks).toHaveLength(second ? 3 : 2);
    for (const expected of second ? [latest, second] : [latest]) {
      expect(tasks.find((t) => t.task_ref === expected.task_ref)).toMatchObject(
        {
          status: "collecting",
          locations: [
            {
              location_task_ref: expected.location_task_ref,
              resolution_version: expected.resolution_version,
              ...(expected.location_ref
                ? { location_ref: expected.location_ref }
                : {
                    candidates: [
                      { candidate_ref: expected.candidates[0]!.candidate_ref },
                    ],
                  }),
            },
          ],
        },
      );
    }
  },
);

it.each(["pickup", "dropoff"] as const)(
  "VA-R06 AE a change must not silently add the other selected stop (%s)",
  async (field) => {
    const { d, first, args, reconnect, search, select } = await selectedTrip();
    const key =
      field === "pickup" ? "pickup_location_ref" : "dropoff_location_ref";
    const request = {
      task_ref: args.task_ref,
      booking_ref: "order",
      changes: { [key]: args[key], passenger_count: 3 },
    };
    first.propose("initial", "edit", "prepare_booking_change", request);
    await tick();
    expect(first.outputs().at(-1)).toEqual(["edit", "ok"]);
    const latest = await select(
      await search(field, "Elsewhere", args.task_ref),
    );
    const wire = await reconnect();
    const retry = restoredPreparation(wire);
    expect(retry.args).toEqual({
      ...request,
      changes: { passenger_count: 3, [key]: latest.location_ref },
    });
    wire.propose("resumed", "renew", retry.name, retry.args);
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["renew", "ok"]);
    expect(d.rows.size).toBe(1);
    expect([...d.proposals.values()].at(-1)!.locationEvidenceRefs).toEqual([
      latest.location_ref,
    ]);
  },
);

it.each(
  [true, false].flatMap((change) =>
    [1, 2].map((generation) => ({ change, generation })),
  ),
)(
  "VA-R06 AE refuses to repurpose a bound location task (change=$change, generation=$generation)",
  async ({ change, generation }) => {
    const { d, first, args, reconnect } = await selectedTrip();
    const create = { name: "prepare_booking", args };
    const modify = {
      name: "prepare_booking_change",
      args: {
        task_ref: args.task_ref,
        booking_ref: "order",
        changes: { pickup_location_ref: args.pickup_location_ref },
      },
    };
    const [initial, other] = change
      ? ([modify, create] as const)
      : ([create, modify] as const);
    first.propose("initial", "bind", initial.name, initial.args);
    await tick();
    expect(first.outputs().at(-1)).toEqual(["bind", "ok"]);
    const wire = generation === 1 ? first : await reconnect();
    wire.propose(
      generation === 1 ? "initial" : "resumed",
      "replace",
      other.name,
      other.args,
    );
    await tick();
    expect(wire.outputs().at(-1)).toEqual(["replace", "rejected"]);
    expect(
      (
        await d.invoke(
          voiceToolExecutionRequestSchema.shape.toolCall.parse(other),
          generation,
          "direct",
        )
      ).outcome,
    ).toBe("rejected");
    expect(d.rows.size).toBe(1);
    expect(d.proposals.size).toBe(1);
  },
);

it("VA-R06 AD a verified second departure can revalidate only its own saved stops and time", async () => {
  const { f, d, first, args, reconnect } = await selectedTrip();
  first.propose("initial", "prior", "prepare_booking", args);
  await tick();
  await confirmProposal(f, d, [...d.proposals.values()][0]!.proposalRef);
  const wire = await reconnect();
  wire.propose("resumed", "later", "prepare_booking", {
    ...args,
    task_ref: undefined,
    timing: {
      mode: "scheduled",
      pickup_at: new Date(Date.now() + 86400000).toISOString(),
      time_zone: "Asia/Taipei",
    },
  });
  await tick();
  expect(wire.outputs().at(-1)).toEqual(["later", "ok"]);
  const second = [...d.proposals.values()].at(-1)!;
  wire.close();
  await tick(500);
  const final = f.wires[2]!;
  final.ready();
  await tick();
  const retry = restoredPreparation(final, 1);
  final.start("last");
  final.propose("last", "duplicate", retry.name, {
    ...retry.args,
    timing: args.timing,
  });
  await tick();
  expect(final.outputs().at(-1)).toEqual(["duplicate", "rejected"]);
  final.propose("last", "valid", retry.name, retry.args);
  await tick();
  expect(final.outputs().at(-1)).toEqual(["valid", "ok"]);
  expect(d.rows.size).toBe(2);
  expect([...d.proposals.values()].at(-1)!.operationRef).toBe(
    second.operationRef,
  );
});

it.each(["search", "reselect", "refine"])(
  "VA-R06 AF invalidates an already presented slot on %s",
  async (mode) => {
    const {
      d,
      first,
      args,
      dropoff,
      choice,
      search,
      locate,
      select,
      reconnect,
    } = await selectedTrip();
    first.propose("initial", "prepare", "prepare_booking", args);
    await tick();
    const proposal = [...d.proposals.values()][0]!;
    const presentation = await d.invoke(
      {
        name: "present_confirmation",
        args: { proposal_ref: proposal.proposalRef },
      },
      1,
      "read",
    );
    expect(presentation.outcome).toBe("ok");
    const slot = d.confirmations.get(
      String(presentation.data.confirmation_id),
    )!;
    expect(slot.state).toBe("readback_playing");
    if (mode === "search") await search("dropoff", "Elsewhere", args.task_ref);
    else if (mode === "reselect")
      await select(choice, dropoff.resolution_version);
    else
      await locate({
        mode: "refine",
        description: "rear",
        field: "dropoff",
        location_task_ref: dropoff.location_task_ref,
        expected_resolution_version: dropoff.resolution_version,
        clue_updates: [
          { op: "set", field: "entrance_description", value: "rear" },
        ],
      });
    expect(slot.state).toBe("invalidated");
    expect(proposal.status).toBe("invalidated");
    const wire = await reconnect();
    expect(restoredProjection(wire).confirmation_armed).toBe(false);
    expect(JSON.stringify(restoredProjection(wire))).not.toContain(
      dropoff.location_ref,
    );
    expect(d.rows.size).toBe(1);
  },
);

it.each(
  [true, false].flatMap((confirmed) =>
    ["same", "omit", "direct"].map((mode) => ({ confirmed, mode })),
  ),
)(
  "VA-R06 AH rejects splitting an edited draft or duplicating its stops after reconnect (confirmed=$confirmed, mode=$mode)",
  async ({ confirmed, mode }) => {
    const { f, d, first, search, select, reconnect, args } =
      await selectedTrip();
    first.propose("initial", "book", "prepare_booking", args);
    await tick();
    expect(first.outputs().at(-1)).toEqual(["book", "ok"]);
    const a = [...d.proposals.values()][0]!;
    const next = await select(
      await search("dropoff", "Elsewhere", args.task_ref),
    );
    const trip = { ...args, dropoff_location_ref: next.location_ref };
    expect(a.status).toBe("invalidated");
    first.propose("initial", "edit", "prepare_booking", {
      ...trip,
      task_ref: mode === "same" ? args.task_ref : undefined,
    });
    await tick();
    if (first.outputs().at(-1)?.[1] === "rejected" && mode !== "same") {
      expect(d.rows.size).toBe(1);
      expect(d.proposals.size).toBe(1);
      const w = await reconnect();
      const p = restoredPreparation(w);
      expect(p.args).toMatchObject(trip);
      if (mode === "direct") {
        expect((await d.invoke(p, 2, "renew")).outcome).toBe("ok");
      } else {
        w.propose("resumed", "renew", p.name, p.args);
        await tick();
        expect(w.outputs().at(-1)).toEqual(["renew", "ok"]);
      }
      expect(d.rows.size).toBe(1);
      expect([...d.proposals.values()].at(-1)!.operationRef).toBe(
        a.operationRef,
      );
      return;
    }
    expect(first.outputs().at(-1)).toEqual(["edit", "ok"]);
    const b = [...d.proposals.values()].at(-1)!;
    if (confirmed) await confirmProposal(f, d, b.proposalRef);
    const w = await reconnect();
    if (mode === "same") {
      expect(d.rows.size).toBe(1);
      return;
    }
    const p = restoredPreparation(w);
    expect(p.args).toMatchObject(trip);
    const result =
      mode === "direct"
        ? (await d.invoke(p, 2, "renew")).outcome
        : (w.propose("resumed", "renew", p.name, p.args),
          await tick(),
          w.outputs().at(-1)?.[1]);
    expect(result).toBe("rejected");
    expect([...d.proposals.values()].at(-1)!.operationRef).toBe(b.operationRef);
  },
);

it.each(
  [true, false].flatMap((confirmed) =>
    ["keep", "match", "direct"].map((mode) => ({ confirmed, mode })),
  ),
)(
  "VA-R06 AH allows keeping original departure and rejects retiming to match second departure (confirmed=$confirmed, mode=$mode)",
  async ({ confirmed, mode }) => {
    const { f, d, first, reconnect, args } = await selectedTrip();
    first.propose("initial", "book", "prepare_booking", args);
    await tick();
    expect(first.outputs().at(-1)).toEqual(["book", "ok"]);
    const a = [...d.proposals.values()][0]!;
    const timing = {
      mode: "scheduled" as const,
      pickup_at: new Date(Date.now() + 86_400_000).toISOString(),
      time_zone: "Asia/Taipei",
    };
    first.propose("initial", "later", "prepare_booking", {
      ...args,
      task_ref: undefined,
      timing,
    });
    await tick();
    expect(first.outputs().at(-1)).toEqual(["later", "ok"]);
    const b = [...d.proposals.values()].at(-1)!;
    if (confirmed) await confirmProposal(f, d, b.proposalRef);
    const w = await reconnect();
    const p = restoredPreparation(w);
    expect(p.name).toBe("prepare_booking");
    expect(p.args).toMatchObject(args);
    const call =
      mode === "keep"
        ? p
        : {
            name: "prepare_booking" as const,
            args: { ...(p.args as typeof args), timing },
          };
    const result =
      mode === "direct"
        ? (await d.invoke(call, 2, "renew")).outcome
        : (w.propose("resumed", "renew", call.name, call.args),
          await tick(),
          w.outputs().at(-1)?.[1]);
    expect(result).toBe(mode === "keep" ? "ok" : "rejected");
    if (mode === "keep") {
      expect([...d.proposals.values()].at(-1)!.operationRef).toBe(
        a.operationRef,
      );
    } else {
      expect([...d.proposals.values()].at(-1)!.operationRef).toBe(
        b.operationRef,
      );
    }
  },
);

it("VA-R06 AH rejects splitting an edited draft when an independent second trip already shares the new route", async () => {
  const { d, first, search, select, reconnect, args } = await selectedTrip();
  first.propose("initial", "book", "prepare_booking", args);
  await tick();
  expect(first.outputs().at(-1)).toEqual(["book", "ok"]);
  const altPickup = await select(await search("pickup", "Start"));
  const altDropoff = await select(
    await search("dropoff", "Elsewhere", altPickup.task_ref),
  );
  first.propose("initial", "second", "prepare_booking", {
    ...args,
    task_ref: altPickup.task_ref,
    pickup_location_ref: altPickup.location_ref,
    dropoff_location_ref: altDropoff.location_ref,
  });
  await tick();
  expect(first.outputs().at(-1)).toEqual(["second", "ok"]);
  const updated = await select(
    await search("dropoff", "Elsewhere", args.task_ref),
  );
  const w = await reconnect();
  const p = restoredPreparation(w);
  expect(p.args).toMatchObject({
    task_ref: args.task_ref,
    dropoff_location_ref: updated.location_ref,
  });
  w.propose("resumed", "renew", p.name, p.args);
  await tick();
  expect(w.outputs().at(-1)).toEqual(["renew", "rejected"]);
  expect(d.rows.size).toBe(2);
});

it.each(
  (["pickup", "dropoff"] as const).flatMap((field) =>
    ["unchanged", "reselect", "changed", "changed-fresh", "updated"].map(
      (mode) => ({ field, mode }),
    ),
  ),
)(
  "VA-R06 AI reuses prior prepare call ID once for verified projected revalidation ($field, $mode)",
  async ({ field, mode }) => {
    const { f, d, first, search, select, reconnect, pickup, dropoff, args } =
      await selectedTrip();
    first.propose("initial", "one", "prepare_booking", args);
    await tick();
    expect(first.outputs().at(-1)).toEqual(["one", "ok"]);
    const a = [...d.proposals.values()][0]!;
    const old = field === "pickup" ? pickup : dropoff;
    const row = d.locations.get(old.location_task_ref)!;
    const next =
      mode === "unchanged"
        ? old
        : mode === "reselect"
          ? await select({
              ...old,
              candidates: [{ candidate_ref: row.selectedCandidateRef! }],
            })
          : await select(await search(field, "Elsewhere", args.task_ref));
    const trip = { ...args, [`${field}_location_ref`]: next.location_ref };
    if (mode === "updated") {
      first.propose("initial", "edit", "prepare_booking", trip);
      await tick();
      expect(first.outputs().at(-1)).toEqual(["edit", "ok"]);
    }
    const w = await reconnect();
    const p = restoredPreparation(w);
    expect(p.args).toMatchObject(trip);
    const id = mode === "changed-fresh" ? "two" : "one";
    const callsBefore = f.calls.length;
    w.propose("resumed", id, p.name, p.args);
    await tick();
    expect(f.calls.length - callsBefore).toBe(1);
    expect(w.outputs()).toEqual([[id, "ok"]]);
    expect([...d.proposals.values()].at(-1)!.operationRef).toBe(a.operationRef);
    expect(d.rows.size).toBe(1);
    // Same-generation replay of the reused ID stays fenced.
    w.propose("resumed", id, p.name, p.args);
    await tick();
    expect(f.calls.length - callsBefore).toBe(1);
    expect(w.outputs()).toEqual([[id, "ok"]]);
  },
);

it.each([
  "stale stop",
  "wrong task",
  "partial search",
  "double reconnect",
  "old wire",
  "other task_ref",
  "distinct target",
] as const)(
  "VA-R06 AI enforces call ID reuse boundaries (%s)",
  async (scenario) => {
    const { f, d, first, search, select, reconnect, args } =
      await selectedTrip();
    first.propose("initial", "one", "prepare_booking", args);
    await tick();
    expect(first.outputs().at(-1)).toEqual(["one", "ok"]);
    const original = [...d.proposals.values()][0]!;
    if (scenario === "partial search") {
      await search("dropoff", "Elsewhere", args.task_ref);
      const w = await reconnect();
      const proj = restoredProjection(w).tasks[0]!;
      expect(proj.revalidation).toBeUndefined();
      expect(proj.partial_preparation).toBeDefined();
      const callsBefore = f.calls.length;
      w.propose("resumed", "one", "prepare_booking", args);
      await tick();
      expect(f.calls.length).toBe(callsBefore);
      expect(w.outputs()).toEqual([]);
      return;
    }
    const next = await select(
      await search("dropoff", "Elsewhere", args.task_ref),
    );
    const trip = { ...args, dropoff_location_ref: next.location_ref };
    const w = await reconnect();
    if (scenario === "double reconnect") {
      w.close();
      await tick(500);
      const w3 = f.wires[2]!;
      w3.ready();
      await tick();
      const p3 = restoredPreparation(w3);
      expect(p3.args).toMatchObject(trip);
      w3.start("gen3");
      w3.propose("gen3", "one", p3.name, p3.args);
      await tick();
      expect(w3.outputs()).toEqual([["one", "ok"]]);
      expect([...d.proposals.values()].at(-1)!.operationRef).toBe(
        original.operationRef,
      );
      return;
    }
    const p = restoredPreparation(w);
    const callsBefore = f.calls.length;
    if (scenario === "old wire") {
      first.propose("initial", "one", p.name, p.args);
      await tick();
      expect(f.calls.length).toBe(callsBefore);
      expect(w.outputs()).toEqual([]);
      return;
    }
    if (scenario === "other task_ref") {
      const otherP = await select(await search("pickup", "Start"));
      const otherD = await select(
        await search("dropoff", "Elsewhere", otherP.task_ref),
      );
      const beforeOther = f.calls.length;
      w.propose("resumed", "one", "prepare_booking", {
        ...args,
        task_ref: otherP.task_ref,
        pickup_location_ref: otherP.location_ref,
        dropoff_location_ref: otherD.location_ref,
      });
      await tick();
      expect(f.calls.length).toBe(beforeOther);
      expect(w.outputs().filter(([id]) => id === "one")).toEqual([]);
      return;
    }
    if (scenario === "distinct target") {
      // Distinct time (different target) can still reuse call ID "one" without task_ref.
      w.propose("resumed", "one", "prepare_booking", {
        ...trip,
        task_ref: undefined,
        timing: {
          mode: "scheduled",
          pickup_at: new Date(Date.now() + 86_400_000).toISOString(),
          time_zone: "Asia/Taipei",
        },
      });
      await tick();
      expect(w.outputs().at(-1)).toEqual(["one", "ok"]);
      expect(d.rows.size).toBe(2);
      return;
    }
    const badArgs =
      scenario === "stale stop"
        ? args
        : { ...(p.args as typeof args), task_ref: "wrong-task" };
    w.propose("resumed", "one", p.name, badArgs);
    await tick();
    expect(f.calls.length).toBe(callsBefore);
    expect(w.outputs()).toEqual([]);
  },
);

it.each(
  [true, false].flatMap((prepared) =>
    [
      "search",
      "select",
      "refine",
      "search-acked",
      "select-acked",
      "refine-acked",
    ].map((mode) => ({ prepared, mode })),
  ),
)(
  "VA-R06 AJ recovers committed location CAS across disconnect without replay (prepared=$prepared, mode=$mode)",
  async ({ prepared, mode }) => {
    const { f, d, first, search, reconnect, dropoff, args } =
      await selectedTrip();
    if (prepared) {
      first.propose("initial", "one", "prepare_booking", args);
      await tick();
      expect(first.outputs().at(-1)).toEqual(["one", "ok"]);
    }
    const refining = mode.startsWith("refine");
    const searching = mode.startsWith("search") || refining;
    const acked = mode.endsWith("-acked");
    const choice = searching
      ? undefined
      : await search("dropoff", "Elsewhere", args.task_ref);
    const gate = deferred();
    let last: VoiceToolExecutionResult | undefined;
    let lookup: VoiceToolExecutionResult | undefined;
    const origExecute = f.store.execute!;
    f.store.execute = async (request) => {
      const result = await origExecute(request);
      if (request.toolCall.name === "resolve_location") {
        last = result;
        if (!acked) await gate.ready;
      }
      if (
        request.toolCall.name === "get_operation_status" &&
        request.toolCall.args.operation_ref === dropoff.location_task_ref
      ) {
        lookup = result;
      }
      return result;
    };
    const edit = refining
      ? ({
          mode: "refine",
          description: "rear",
          field: "dropoff",
          location_task_ref: dropoff.location_task_ref,
          expected_resolution_version: dropoff.resolution_version,
          clue_updates: [
            { op: "set", field: "entrance_description", value: "rear" },
          ],
        } as const)
      : searching
        ? ({
            mode: "search",
            field: "dropoff",
            task_ref: args.task_ref,
            description: "Elsewhere",
          } as const)
        : ({
            mode: "select",
            field: "dropoff",
            location_task_ref: choice!.location_task_ref,
            expected_resolution_version: choice!.resolution_version,
            candidate_ref: choice!.candidates[0]!.candidate_ref,
          } as const);
    const resolveCallsBefore = f.calls.filter(
      (c) => c.toolCall.name === "resolve_location",
    ).length;
    first.propose("initial", "inflight", "resolve_location", edit);
    await tick();
    expect(last?.outcome).toBe(searching ? "needs_input" : "ok");
    expect(first.outputs().at(-1)?.[0] === "inflight").toBe(acked);
    const row = d.locations.get(dropoff.location_task_ref)!;
    expect(row.resolutionVersion).toBe(searching ? 3 : 4);
    const w = await reconnect();
    gate.release();
    await tick();
    expect(w.outputs()).toEqual([]);
    expect(
      f.calls.filter((c) => c.toolCall.name === "resolve_location"),
    ).toHaveLength(resolveCallsBefore + 1);
    expect(lookup?.outcome).toBe("ok");
    expect(lookup?.data.resolution_version).toBe(row.resolutionVersion);
    const task = restoredProjection(w).tasks[0]!;
    const current = task.locations?.find((l) => l.field === "dropoff");
    expect(JSON.stringify(task)).not.toContain(dropoff.location_ref);
    expect(current).toMatchObject({
      location_task_ref: dropoff.location_task_ref,
      resolution_version: row.resolutionVersion,
    });
    if (searching) {
      const expectedCand = (
        last?.data.candidates as Array<{ candidate_ref: string }>
      )[0]?.candidate_ref;
      expect(current?.candidates?.[0]?.candidate_ref).toBe(expectedCand);
    } else {
      expect(current?.location_ref).toBe(last?.data.location_ref);
    }
  },
);

it.each([
  "unsolicited",
  "skipped",
  "wrong field",
  "expired",
  "revoked",
] as const)(
  "VA-R06 AJ rejects unverified or unauthorized location version transitions (%s)",
  async (scenario) => {
    const { f, d, dropoff, reconnect } = await selectedTrip();
    const row = d.locations.get(dropoff.location_task_ref)!;
    if (scenario === "unsolicited") {
      row.resolutionVersion += 1;
      row.locationRef = "locref_unsolicited_next";
      row.resolvedLocation = {
        ...row.resolvedLocation,
        locationRef: row.locationRef,
      };
    }
    if (scenario === "skipped") {
      const origExecute = f.store.execute!;
      const gate = deferred();
      onTestFinished(() => gate.release());
      f.store.execute = async (req) => {
        const res = await origExecute(req);
        if (req.toolCall.name === "resolve_location") {
          d.locations.get(dropoff.location_task_ref)!.resolutionVersion += 1;
          await gate.ready;
        }
        return res;
      };
      f.wires[0]!.propose("initial", "refine", "resolve_location", {
        mode: "refine",
        description: "rear",
        field: "dropoff",
        location_task_ref: dropoff.location_task_ref,
        expected_resolution_version: dropoff.resolution_version,
        clue_updates: [
          { op: "set", field: "entrance_description", value: "rear" },
        ],
      });
      await tick();
      const w = await reconnect();
      expect(
        restoredProjection(w).tasks[0]!.locations?.find(
          (l) => l.field === "dropoff",
        ),
      ).toBeUndefined();
      return;
    }
    if (scenario === "wrong field") {
      const origExecute = f.store.execute!;
      f.store.execute = async (req) => {
        const res = await origExecute(req);
        if (
          req.toolCall.name === "get_operation_status" &&
          req.toolCall.args.operation_ref === dropoff.location_task_ref
        ) {
          return {
            ...res,
            data: {
              ...res.data,
              field: "pickup",
              resolution_version: dropoff.resolution_version + 1,
            },
          };
        }
        return res;
      };
    }
    if (scenario === "expired") {
      row.expiresAt = new Date(0).toISOString();
    }
    if (scenario === "revoked") {
      f.session.control_owner = "human";
      f.wires[0]!.close();
      await tick(250);
      expect(f.wires).toHaveLength(1);
      expect(f.route.isConnected()).toBe(false);
      return;
    }
    const w = await reconnect();
    expect(
      restoredProjection(w).tasks[0]!.locations?.find(
        (l) => l.field === "dropoff",
      ),
    ).toBeUndefined();
  },
);

it.each(
  [1, 2].flatMap((generation) =>
    [
      "prepare_booking_cancellation",
      "prepare_customer_case",
      "prepare_refund",
      "prepare_callback",
      "prepare_booking_change",
    ].flatMap((name) =>
      (["wire", "direct", "independent"] as const).map((mode) => ({
        generation,
        name,
        mode,
      })),
    ),
  ),
)(
  "VA-R06 AK rejects binding collecting location task to non-booking tool (gen=$generation, $name, $mode)",
  async ({ generation, name, mode }) => {
    const { f, d, first, search, select, reconnect } = await locationCall();
    const loc = await select(await search("pickup", "Start"));
    const w = generation === 1 ? first : await reconnect();
    const response = generation === 1 ? "initial" : "resumed";
    const baseArgs = {
      ...(revisions.find((c) => c[0] === name)![1] as Record<string, unknown>),
    };
    if (name === "prepare_booking_change") {
      // Stop-less booking change must not repurpose a collecting location task.
      baseArgs.changes = {
        timing: {
          mode: "scheduled",
          pickup_at: new Date(Date.now() + 86_400_000).toISOString(),
          time_zone: "Asia/Taipei",
        },
      };
    }
    if (name === "prepare_callback") {
      vi.stubEnv(
        "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY",
        randomBytes(32).toString("base64"),
      );
      vi.stubEnv("VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION", "offline");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      baseArgs.contact_ref = await verifyCallbackContact((call) =>
        d.invoke(call, generation, "verify"),
      );
    }
    const args = {
      ...baseArgs,
      task_ref: mode === "independent" ? undefined : loc.task_ref,
    };
    const call = voiceToolExecutionRequestSchema.shape.toolCall.parse({
      name,
      args,
    });
    const outcome =
      mode === "direct"
        ? (await d.invoke(call, generation, "another")).outcome
        : (w.propose(response, "another", name, args),
          await tick(),
          w.outputs().find((p) => p[0] === "another")?.[1]);
    expect(outcome).toBe(mode === "independent" ? "ok" : "rejected");
    expect(f.route.isConnected()).toBe(true);
    expect(d.rows.size).toBe(mode === "independent" ? 1 : 0);
    expect(d.proposals.size).toBe(mode === "independent" ? 1 : 0);
    // Original collecting location remains usable for booking.
    const dropoff = await select(await search("dropoff", "End", loc.task_ref));
    w.propose(response, "book", "prepare_booking", {
      ...booking(loc.task_ref),
      pickup_location_ref: loc.location_ref,
      dropoff_location_ref: dropoff.location_ref,
    });
    await tick();
    expect(w.outputs().find((p) => p[0] === "book")).toEqual(["book", "ok"]);
  },
);

it.each(
  (
    [
      "prepare_booking",
      "prepare_booking_cancellation",
      "prepare_refund",
    ] as const
  ).flatMap((tool) =>
    (
      [
        "ok-gen1-no-snap",
        "reject-gen2-no-snap",
        "reject-gen1-with-snap",
      ] as const
    ).map((mode) => ({ tool, mode })),
  ),
)(
  "VA-R06 AL handles missing getDialogueSnapshotRestoration fail-closed ($tool, $mode)",
  async ({ tool, mode }) => {
    const f = await setup();
    const d = domain(f, {
      restore: false,
      latestSnapshot:
        mode === "reject-gen1-with-snap" ? { snapshotId: "snap-1" } : null,
    });
    const call = voiceToolExecutionRequestSchema.shape.toolCall.parse(
      tool === "prepare_booking"
        ? { name: "prepare_booking", args: booking("al-missing-restoration") }
        : tool === "prepare_booking_cancellation"
          ? {
              name: "prepare_booking_cancellation",
              args: {
                booking_ref: "order",
                reason: "cancel",
                task_ref: "al-missing-restoration",
              },
            }
          : {
              name: "prepare_refund",
              args: {
                booking_ref: "order",
                reason: "refund",
                task_ref: "al-missing-restoration",
              },
            },
    );
    const generation = mode === "reject-gen2-no-snap" ? 2 : 1;
    const res = await d.invoke(call, generation, "al-rest");
    expect(res.outcome).toBe(mode === "ok-gen1-no-snap" ? "ok" : "rejected");
  },
);

it.each([
  "ok-gen1-no-snap",
  "reject-gen1-regression",
  "reject-gen2",
  "reject-snapshot",
] as const)(
  "VA-R06 AL guards resolve_location sessionVersion across gen-1 no-snapshot vs gen-2/snapshot (%s)",
  async (mode) => {
    const f = await setup();
    const d = domain(f);
    if (mode === "reject-snapshot") {
      f.store.snapshot = {
        ...f.snapshot,
        session_version: 4,
      };
    } else {
      f.store.snapshot = null;
    }
    if (mode === "reject-gen1-regression") {
      f.session.session_version = 1;
    } else {
      f.session.session_version = 6;
    }
    const call: VoiceAgentToolCall = {
      name: "resolve_location",
      args: { mode: "search", field: "pickup", description: "Start" },
    };
    const run = () =>
      d.ports.executeToolCall(call, {
        claims: { ...d.claims, scopes: f.scopes.at(-1) ?? [] } as never,
        trustedContext: buildTrustedExecutionContext({
          ...d.claims,
          sessionVersion: mode === "reject-gen1-regression" ? 2 : 1,
          inputEpoch: f.session.input_epoch,
          providerConnectionGeneration: mode === "reject-gen2" ? 2 : 1,
          providerCallId: "al-loc",
        }),
        authorizedOrderIds: d.state.authorizedOrders,
        signal: f.access.signal,
        verifiedCallScope: {
          lineBindingId: "line",
          resourceScope: {
            brandId: "brand",
            runtimeMapping: { voiceAutoRefundMaxMinor: 100 },
          },
        },
      });
    if (mode === "ok-gen1-no-snap") {
      const searchRes = await run();
      expect(searchRes.outcome).toBe("needs_input");
      const selRes = await d.ports.executeToolCall(
        {
          name: "resolve_location",
          args: {
            mode: "select",
            field: "pickup",
            location_task_ref: String(searchRes.data.location_task_ref),
            expected_resolution_version: Number(
              searchRes.data.resolution_version,
            ),
            candidate_ref: String(
              (searchRes.data.candidates as { candidate_ref: string }[])[0]!
                .candidate_ref,
            ),
          },
        },
        {
          claims: { ...d.claims, scopes: f.scopes.at(-1) ?? [] } as never,
          trustedContext: buildTrustedExecutionContext({
            ...d.claims,
            sessionVersion: 1,
            inputEpoch: f.session.input_epoch,
            providerConnectionGeneration: 1,
            providerCallId: "al-loc-sel",
          }),
          authorizedOrderIds: d.state.authorizedOrders,
          signal: f.access.signal,
          verifiedCallScope: {
            lineBindingId: "line",
            resourceScope: {
              brandId: "brand",
              runtimeMapping: { voiceAutoRefundMaxMinor: 100 },
            },
          },
        },
      );
      expect(selRes.outcome).toBe("ok");
    } else {
      await expect(run()).rejects.toThrow("Location session changed");
    }
  },
);

it.each([
  "ok-gen1-no-snap-change",
  "ok-gen1-no-snap-callback-active",
  "ok-gen1-no-snap-callback-wait",
  "reject-gen1-regression",
  "reject-gen2-no-snap",
  "reject-gen1-with-snap",
] as const)(
  "VA-R06 AL guards savePreparedProposal stale sessionVersion (%s)",
  async (mode) => {
    const f = await setup("openai_realtime", admitted());
    const d = domain(f);
    f.store.snapshot = null;
    vi.stubEnv(
      "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY",
      randomBytes(32).toString("base64"),
    );
    vi.stubEnv("VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION", "offline");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });

    const invokeWithSessionVersion = (
      toolCall: VoiceAgentToolCall,
      trustedVersion: number,
      generation = 1,
    ) =>
      d.ports.executeToolCall(toolCall, {
        claims: { ...d.claims, scopes: f.scopes.at(-1) ?? [] } as never,
        trustedContext: buildTrustedExecutionContext({
          ...d.claims,
          sessionVersion: trustedVersion,
          inputEpoch: f.session.input_epoch,
          providerConnectionGeneration: generation,
          providerCallId: "al-sv",
          executionRef: `al-sv-${randomUUID()}`,
        }),
        authorizedOrderIds: d.state.authorizedOrders,
        signal: f.access.signal,
        verifiedCallScope: {
          lineBindingId: "line",
          resourceScope: {
            brandId: "brand",
            runtimeMapping: { voiceAutoRefundMaxMinor: 100 },
          },
        },
      });

    if (mode === "ok-gen1-no-snap-callback-active") {
      const contact_ref = await verifyCallbackContact((call) =>
        d.invoke(call, 1, "verify"),
      );
      f.session.session_version = 3;
      const firstCb = await invokeWithSessionVersion(
        {
          name: "prepare_callback",
          args: {
            contact_ref,
            callback_window: "tomorrow",
            pending_goal: "first",
          },
        },
        1,
      );
      expect(firstCb.outcome).toBe("ok");
      f.session.session_version = 5;
      const secondCb = await invokeWithSessionVersion(
        {
          name: "prepare_callback",
          args: {
            contact_ref,
            callback_window: "evening",
            pending_goal: "second",
          },
        },
        1,
      );
      expect(secondCb.outcome).toBe("ok");
      return;
    }

    if (mode === "ok-gen1-no-snap-callback-wait") {
      const contact_ref = await verifyCallbackContact((call) =>
        d.invoke(call, 1, "verify"),
      );
      await f.queue.enqueue({
        voiceSessionId: "voice",
        callId: "call",
        resourceScopeId: "scope",
        reason: "wait",
        summary: "support",
      });
      const active = await f.queue.findActiveForSession("voice");
      expect(active).toBeTruthy();
      d.state.session.conversationMode = "handoff_wait";
      f.session.conversation_mode = "handoff_wait";
      f.session.session_version = 4;
      const withoutReplace = await invokeWithSessionVersion(
        {
          name: "prepare_callback",
          args: {
            contact_ref,
            callback_window: "tomorrow",
            pending_goal: "wait-no-replace",
          },
        },
        1,
      );
      expect(withoutReplace.outcome).toBe("ok");
      const withReplace = await invokeWithSessionVersion(
        {
          name: "prepare_callback",
          args: {
            contact_ref,
            callback_window: "evening",
            pending_goal: "wait-replace",
            replace_handoff_ref: active!.handoffId,
          },
        },
        1,
      );
      expect(withReplace.outcome).toBe("ok");
      return;
    }

    if (mode === "reject-gen1-with-snap") {
      f.store.snapshot = {
        ...f.snapshot,
        session_version: 4,
        content: {
          ...f.snapshot.content,
          tasks: [],
        },
      };
    }
    f.session.session_version = mode === "reject-gen1-regression" ? 1 : 4;
    const res = await invokeWithSessionVersion(
      {
        name: "prepare_booking_change",
        args: { booking_ref: "order", changes: { passenger_count: 2 } },
      },
      mode === "reject-gen1-regression" ? 2 : 1,
      mode === "reject-gen2-no-snap" ? 2 : 1,
    );
    expect(res.outcome).toBe(
      mode === "ok-gen1-no-snap-change" ? "ok" : "rejected",
    );
  },
);

it.each([
  "ok-gen1-no-snap",
  "reject-gen2-no-snap",
  "reject-gen1-with-snap",
  "reject-claims-mismatch",
] as const)(
  "VA-R06 AL handles omitted trustedContext scope/routeProfileVersion safely (%s)",
  async (mode) => {
    const f = await setup();
    const d = domain(f);
    f.store.snapshot =
      mode === "reject-gen1-with-snap"
        ? {
            ...f.snapshot,
            session_version: f.session.session_version,
            content: { ...f.snapshot.content, tasks: [] },
          }
        : null;
    const res = await d.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          ...booking("al-omitted-ctx"),
          timing: { mode: "on_demand" },
        },
      },
      {
        claims: {
          ...d.claims,
          resourceScopeId:
            mode === "reject-claims-mismatch" ? "foreign-scope" : "scope",
          scopes: f.scopes.at(-1) ?? [],
        } as never,
        trustedContext: {
          voiceSessionId: "voice",
          executionRef: "exec-al-omitted",
          leaseEpoch: f.session.lease_epoch,
          sourceUtteranceRefs: ["utt-1"],
          inputEpoch: f.session.input_epoch,
          lastProcessedInputSequence: 1,
          sessionVersion: f.session.session_version,
          providerConnectionGeneration: mode === "reject-gen2-no-snap" ? 2 : 1,
        } as never,
        authorizedOrderIds: d.state.authorizedOrders,
        signal: f.access.signal,
        verifiedCallScope: {
          lineBindingId: "line",
          resourceScope: {
            brandId: "brand",
            runtimeMapping: { voiceAutoRefundMaxMinor: 100 },
          },
        },
      },
    );
    expect(res.outcome).toBe(mode === "ok-gen1-no-snap" ? "ok" : "rejected");
  },
);

it.each([1, 2] as const)(
  "VA-R06 AL gen-%i in-place booking correction without snapshot (VA-L01 shape)",
  async (generation) => {
    const f = await setup();
    const d = domain(f);
    f.store.snapshot = null;
    const taskRef = "corrected-time";
    const pickup = await d.invoke(
      {
        name: "resolve_location",
        args: {
          mode: "search",
          field: "pickup",
          description: "Start",
          task_ref: taskRef,
        },
      },
      1,
      "al-l01-p-search",
    );
    const pickupSel = await d.invoke(
      {
        name: "resolve_location",
        args: {
          mode: "select",
          field: "pickup",
          location_task_ref: String(pickup.data.location_task_ref),
          expected_resolution_version: Number(pickup.data.resolution_version),
          candidate_ref: String(
            (pickup.data.candidates as { candidate_ref: string }[])[0]!
              .candidate_ref,
          ),
        },
      },
      1,
      "al-l01-p-sel",
    );
    const dropoff = await d.invoke(
      {
        name: "resolve_location",
        args: {
          mode: "search",
          field: "dropoff",
          description: "End",
          task_ref: taskRef,
        },
      },
      1,
      "al-l01-d-search",
    );
    const dropoffSel = await d.invoke(
      {
        name: "resolve_location",
        args: {
          mode: "select",
          field: "dropoff",
          location_task_ref: String(dropoff.data.location_task_ref),
          expected_resolution_version: Number(dropoff.data.resolution_version),
          candidate_ref: String(
            (dropoff.data.candidates as { candidate_ref: string }[])[0]!
              .candidate_ref,
          ),
        },
      },
      1,
      "al-l01-d-sel",
    );
    const first = await d.invoke(
      {
        name: "prepare_booking",
        args: {
          task_ref: taskRef,
          pickup_location_ref: String(pickupSel.data.location_ref),
          dropoff_location_ref: String(dropoffSel.data.location_ref),
          timing: {
            mode: "scheduled",
            pickup_at: new Date(Date.now() + 3_600_000).toISOString(),
            time_zone: "Asia/Taipei",
          },
          passenger_count: 1,
        },
      },
      1,
      "al-l01-first",
    );
    expect(first.outcome).toBe("ok");
    const firstProp = d.proposals.get(String(first.data.proposal_ref))!;
    firstProp.status = "invalidated";

    const second = await d.invoke(
      {
        name: "prepare_booking",
        args: {
          task_ref: taskRef,
          pickup_location_ref: String(pickupSel.data.location_ref),
          dropoff_location_ref: String(dropoffSel.data.location_ref),
          timing: {
            mode: "scheduled",
            pickup_at: new Date(Date.now() + 7_200_000).toISOString(),
            time_zone: "Asia/Taipei",
          },
          passenger_count: 1,
        },
      },
      generation,
      "al-l01-second",
    );
    expect(second.outcome).toBe(generation === 1 ? "ok" : "rejected");
    if (generation === 1) {
      expect(second.data.operation_ref).toBe(first.data.operation_ref);
      expect(
        d.proposals.get(String(second.data.proposal_ref))?.proposalVersion,
      ).toBe(2);
    }
  },
);

it.each([
  "ok-gen1-fresh",
  "reject-gen1-reused-stops",
  "reject-gen2-fresh",
] as const)(
  "VA-R06 AL gen-1 multi-booking with fresh stops and identical on-demand route without snapshot (%s)",
  async (mode) => {
    const f = await setup();
    const d = domain(f);
    f.store.snapshot = null;
    const resolvePair = async (taskRef: string, tag: string) => {
      const pSearch = await d.invoke(
        {
          name: "resolve_location",
          args: {
            mode: "search",
            field: "pickup",
            description: "Start",
            task_ref: taskRef,
          },
        },
        1,
        `${tag}-ps`,
      );
      const pSel = await d.invoke(
        {
          name: "resolve_location",
          args: {
            mode: "select",
            field: "pickup",
            location_task_ref: String(pSearch.data.location_task_ref),
            expected_resolution_version: Number(
              pSearch.data.resolution_version,
            ),
            candidate_ref: String(
              (pSearch.data.candidates as { candidate_ref: string }[])[0]!
                .candidate_ref,
            ),
          },
        },
        1,
        `${tag}-pl`,
      );
      const dSearch = await d.invoke(
        {
          name: "resolve_location",
          args: {
            mode: "search",
            field: "dropoff",
            description: "End",
            task_ref: taskRef,
          },
        },
        1,
        `${tag}-ds`,
      );
      const dSel = await d.invoke(
        {
          name: "resolve_location",
          args: {
            mode: "select",
            field: "dropoff",
            location_task_ref: String(dSearch.data.location_task_ref),
            expected_resolution_version: Number(
              dSearch.data.resolution_version,
            ),
            candidate_ref: String(
              (dSearch.data.candidates as { candidate_ref: string }[])[0]!
                .candidate_ref,
            ),
          },
        },
        1,
        `${tag}-dl`,
      );
      return {
        pickupRef: String(pSel.data.location_ref),
        dropoffRef: String(dSel.data.location_ref),
      };
    };

    const stops1 = await resolvePair("original", "s1");
    const first = await d.invoke(
      {
        name: "prepare_booking",
        args: {
          task_ref: "original",
          pickup_location_ref: stops1.pickupRef,
          dropoff_location_ref: stops1.dropoffRef,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      1,
      "orig-prep",
    );
    expect(first.outcome).toBe("ok");
    await confirmProposal(f, d, String(first.data.proposal_ref));

    const stops2 = await resolvePair("replacement", "s2");
    const useStops = mode === "reject-gen1-reused-stops" ? stops1 : stops2;
    const second = await d.invoke(
      {
        name: "prepare_booking",
        args: {
          task_ref: "replacement",
          pickup_location_ref: useStops.pickupRef,
          dropoff_location_ref: useStops.dropoffRef,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      mode === "reject-gen2-fresh" ? 2 : 1,
      "repl-prep",
    );
    expect(second.outcome).toBe(mode === "ok-gen1-fresh" ? "ok" : "rejected");
    if (mode === "ok-gen1-fresh") {
      expect(second.data.operation_ref).not.toBe(first.data.operation_ref);
      expect(d.rows.size).toBe(2);
    }
  },
);

it.each([
  "ok-gen1-orphan-booking",
  "ok-gen1-orphan-change",
  "reject-gen1-explicit-mismatch",
  "reject-gen1-non-orphan",
  "reject-gen1-with-snap",
  "reject-gen2",
] as const)(
  "VA-R06 AL handles orphan seeded location_task without args.task_ref (%s)",
  async (mode) => {
    const f = await setup();
    const d = domain(f);
    f.store.snapshot =
      mode === "reject-gen1-with-snap"
        ? {
            ...f.snapshot,
            session_version: f.session.session_version,
            content: { ...f.snapshot.content, tasks: [] },
          }
        : null;
    const seedTask = "seed_task_ref";
    const seedDropoffTask =
      mode === "reject-gen1-non-orphan" ? seedTask : seedTask;
    const pSearch = await d.invoke(
      {
        name: "resolve_location",
        args: {
          mode: "search",
          field: "pickup",
          description: "Start",
          task_ref: seedTask,
        },
      },
      1,
      "seed-ps",
    );
    const pSel = await d.invoke(
      {
        name: "resolve_location",
        args: {
          mode: "select",
          field: "pickup",
          location_task_ref: String(pSearch.data.location_task_ref),
          expected_resolution_version: Number(pSearch.data.resolution_version),
          candidate_ref: String(
            (pSearch.data.candidates as { candidate_ref: string }[])[0]!
              .candidate_ref,
          ),
        },
      },
      1,
      "seed-pl",
    );
    const dSearch = await d.invoke(
      {
        name: "resolve_location",
        args: {
          mode: "search",
          field: "dropoff",
          description: "End",
          task_ref: seedDropoffTask,
        },
      },
      1,
      "seed-ds",
    );
    const dSel = await d.invoke(
      {
        name: "resolve_location",
        args: {
          mode: "select",
          field: "dropoff",
          location_task_ref: String(dSearch.data.location_task_ref),
          expected_resolution_version: Number(dSearch.data.resolution_version),
          candidate_ref: String(
            (dSearch.data.candidates as { candidate_ref: string }[])[0]!
              .candidate_ref,
          ),
        },
      },
      1,
      "seed-dl",
    );

    if (mode === "reject-gen1-non-orphan") {
      const ownerPrep = await d.invoke(
        {
          name: "prepare_booking",
          args: {
            task_ref: seedTask,
            pickup_location_ref: String(pSel.data.location_ref),
            dropoff_location_ref: String(dSel.data.location_ref),
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        },
        1,
        "owner-prep",
      );
      expect(ownerPrep.outcome).toBe("ok");
    }

    const generation = mode === "reject-gen2" ? 2 : 1;
    const call: VoiceAgentToolCall =
      mode === "ok-gen1-orphan-change"
        ? {
            name: "prepare_booking_change",
            args: {
              booking_ref: "order",
              changes: {
                pickup_location_ref: String(pSel.data.location_ref),
              },
            },
          }
        : {
            name: "prepare_booking",
            args: {
              ...(mode === "reject-gen1-explicit-mismatch"
                ? { task_ref: "different_task_ref" }
                : {}),
              pickup_location_ref: String(pSel.data.location_ref),
              dropoff_location_ref: String(dSel.data.location_ref),
              timing: { mode: "on_demand" },
              passenger_count: 1,
            },
          };

    const res = await d.invoke(call, generation, "orphan-attempt");
    const expectedOk =
      mode === "ok-gen1-orphan-booking" || mode === "ok-gen1-orphan-change";
    expect(res.outcome).toBe(expectedOk ? "ok" : "rejected");
  },
);

it.each([
  "ok-caller-admission-shape",
  "ok-r03-qualification-booking-shape",
  "ok-r03-qualification-change-shape",
  "reject-gen2-direct-seeded",
  "reject-gen1-with-snapshot",
  "reject-mismatched-resolved-location-ref",
  "reject-rejected-candidate-ref",
  "reject-selected-candidate-mismatch",
  "reject-missing-selected-candidate-id",
  "reject-empty-selected-candidate-id",
  "reject-nonempty-candidates-null-selected",
  "reject-nonempty-candidates-missing-location-ref",
  "reject-nonempty-candidates-mismatch",
  "reject-not-operationally-validated",
  "reject-nonpositive-resolution-version",
  "reject-expired-valid-until",
  "reject-reconcile-location-gen2",
] as const)(
  "VA-R06 AM handles direct-seeded voice.location_task rows safely (%s)",
  async (mode) => {
    const f = await setup();
    const useNoRestore =
      mode === "ok-r03-qualification-booking-shape" ||
      mode === "ok-r03-qualification-change-shape";
    const d = domain(f, useNoRestore ? { restore: false } : undefined);
    f.store.snapshot =
      mode === "reject-gen1-with-snapshot"
        ? {
            ...f.snapshot,
            session_version: f.session.session_version,
            content: { ...f.snapshot.content, tasks: [] },
          }
        : null;

    const taskRef = "seed_task_am";
    const pickupRef = "locref_am_pickup";
    const dropoffRef = "locref_am_dropoff";
    const future = new Date(Date.now() + 120_000).toISOString();
    const past = new Date(0).toISOString();

    const makeSeededRow = (
      field: "pickup" | "dropoff",
      locationRef: string,
    ) => {
      const callerShape = mode === "ok-caller-admission-shape";
      const selectedId = callerShape ? `sel_${field}` : `cand_${field}`;
      const baseResolved: Record<string, unknown> = {
        rawText: `Synthetic ${field}`,
        selectedCandidateId:
          mode === "reject-missing-selected-candidate-id"
            ? undefined
            : mode === "reject-empty-selected-candidate-id"
              ? ""
              : selectedId,
        entranceId: null,
        resolutionVersion: "provider:now",
        validUntil: mode === "reject-expired-valid-until" ? past : future,
        address: {
          address: `Synthetic ${field}`,
          normalizedAddress: `Synthetic ${field}`,
          lat: field === "pickup" ? 25.055 : 25.0375,
          lng: field === "pickup" ? 121.525 : 121.5637,
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
          resolvedAt: new Date().toISOString(),
        },
        ...(mode === "reject-mismatched-resolved-location-ref"
          ? { locationRef: "locref_other" }
          : {}),
      };

      const nonEmptyCandidates =
        mode === "reject-nonempty-candidates-null-selected" ||
        mode === "reject-nonempty-candidates-missing-location-ref" ||
        mode === "reject-nonempty-candidates-mismatch";

      const selectedCandidateRef =
        mode === "reject-nonempty-candidates-null-selected"
          ? null
          : mode === "reject-selected-candidate-mismatch"
            ? "wrong_selected_ref"
            : callerShape ||
                mode === "reject-rejected-candidate-ref" ||
                mode === "reject-nonempty-candidates-missing-location-ref" ||
                mode === "reject-nonempty-candidates-mismatch"
              ? selectedId
              : null;

      return {
        locationTaskRef: `loctask_am_${field}`,
        voiceSessionId: "voice",
        taskRef,
        field,
        resolutionVersion:
          mode === "reject-nonpositive-resolution-version" ? 0 : 1,
        resolutionState:
          mode === "reject-not-operationally-validated"
            ? "ambiguous"
            : "operationally_validated",
        currentClues: [],
        rejectedCandidateRefs:
          mode === "reject-rejected-candidate-ref" && selectedCandidateRef
            ? [selectedCandidateRef]
            : [],
        candidates: nonEmptyCandidates
          ? [
              {
                candidate_ref: selectedCandidateRef ?? "cand_ref_1",
                candidateId:
                  mode === "reject-nonempty-candidates-mismatch"
                    ? "different_candidate_id"
                    : selectedId,
              },
            ]
          : [],
        selectedCandidateRef,
        locationRef,
        locationKind: "street_address",
        operationalStatus: "eligible",
        pickupPlan: null,
        expiresAt: future,
        resolvedLocation: baseResolved,
      };
    };

    d.locations.set("loctask_am_pickup", makeSeededRow("pickup", pickupRef));
    d.locations.set("loctask_am_dropoff", makeSeededRow("dropoff", dropoffRef));

    if (mode === "reject-reconcile-location-gen2") {
      const state = new VoiceDialogueState();
      state.focusTask(taskRef, "booking");
      f.store.snapshot = {
        ...f.snapshot,
        session_version: f.session.session_version,
        content: {
          ...state.toSnapshotContent(),
          locationTaskRefs: ["loctask_am_pickup"],
        },
      };
      const reconcileRes = await f.store.execute!({
        toolCall: {
          name: "get_operation_status",
          args: { operation_ref: "loctask_am_pickup" },
        },
        trustedContext: buildTrustedExecutionContext({
          voiceSessionId: "voice",
          resourceScopeId: "scope",
          routeProfileVersion: 2,
          leaseEpoch: f.session.lease_epoch,
          sessionVersion: f.session.session_version,
          inputEpoch: f.session.input_epoch,
          providerConnectionGeneration: 2,
          providerCallId: "another",
          executionRef: "reconcile_location_" + randomUUID(),
        }),
      });
      expect(reconcileRes.outcome).toBe("rejected");
      expect(reconcileRes.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
      return;
    }

    const generation = mode === "reject-gen2-direct-seeded" ? 2 : 1;
    const call: VoiceAgentToolCall =
      mode === "ok-r03-qualification-change-shape"
        ? {
            name: "prepare_booking_change",
            args: {
              booking_ref: "order",
              changes: {
                pickup_location_ref: pickupRef,
                timing: {
                  mode: "scheduled",
                  pickup_at: new Date(Date.now() + 3_600_000).toISOString(),
                  time_zone: "Asia/Taipei",
                },
              },
            },
          }
        : {
            name: "prepare_booking",
            args: {
              ...(mode === "ok-caller-admission-shape"
                ? { task_ref: taskRef }
                : {}),
              pickup_location_ref: pickupRef,
              dropoff_location_ref: dropoffRef,
              timing: { mode: "on_demand" },
              passenger_count: 1,
            },
          };

    const res = await d.invoke(call, generation, "am-attempt");
    const expectedOk =
      mode === "ok-caller-admission-shape" ||
      mode === "ok-r03-qualification-booking-shape" ||
      mode === "ok-r03-qualification-change-shape";
    expect(res.outcome).toBe(expectedOk ? "ok" : "rejected");
    if (!expectedOk) {
      expect(res.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
    }
  },
);
