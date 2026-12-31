import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { composeNativeVoiceDuplexSessionFactory } from "../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition";
import { MEDIA_WEBSOCKET_CONNECTION_ID_VAR } from "../../../apps/voice-media-worker/src/pbx/external-media-protocol";
import { ExternalMediaSocket } from "../../../apps/voice-media-worker/src/pbx/external-media-socket";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type { PbxWebSocketEvent } from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
import type { VoiceMediaOutputFence } from "../../../apps/voice-media-worker/src/media/output-fence";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
  NativeVoiceTransportEvent,
  NativeVoiceTransportFactory,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import {
  DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
  OpenAiRealtimeDuplexSession,
} from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import type { OpenAiRealtimeGaServerEvent } from "../../../apps/voice-media-worker/src/providers/native-voice/types";
import { wavToMuLawCarrierFrames } from "../../../apps/voice-media-worker/src/server/native-booking-output";
import {
  createNativeConfirmationReadbackPlayer,
  createNativeDuplexConfirmationReadbackAudioPlayer,
  createNativeToolCallExecutor,
  createPbxConfirmationReadbackAudioPlayer,
} from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import { makeValidAsteriskWav } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import {
  attachNativeVoiceCallBridge,
  composeNativeVoiceRoute,
  createPbxNativeAttachGate,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import { attachPbxRecordingConsent } from "../../../apps/voice-media-worker/src/server/pbx-recording-consent";
import {
  type GetSessionResult,
  VoiceApiClient,
} from "../../../apps/voice-media-worker/src/server/voice-api-client";

// VOICE-R03-NATURAL-RECORDING-CONSENT-20261210: exercise server.ts's opening
// through beforeAttach. Only the subsequent business provider is observed here.
const sessionId = "r03-opening";
const scope = {
  voiceSessionId: sessionId,
  resourceScopeId: "22222222-2222-4222-8222-222222222222",
  routeProfileVersion: 2,
  leaseEpoch: 3,
};
const at = (ms: number) => new Date(Date.UTC(2026, 11, 10) + ms).toISOString();
const carrier = {
  application: "drts-voice",
  asterisk_id: "pbx-1",
  channel: {
    id: "inbound",
    name: "PJSIP/carrier-trunk-00000001",
    creationtime: at(0),
  },
};
const external = {
  id: "external",
  name: "WebSocket/conn-1/1",
  channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-1" },
};
const noticeAudio = Buffer.alloc(160, 0x42);
const audioSha256 = createHash("sha256").update(noticeAudio).digest("hex");
const gapFrame = Buffer.alloc(160, 0x11);
const playbackFrame = Buffer.alloc(160, 0x18);
const waitingFrame = Buffer.alloc(160, 0x22);
const freshFrame = Buffer.alloc(160, 0x33);
const wait = { timeout: 2_000, interval: 5 };
let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "r03-notice-bridge-"));
  await writeFile(join(directory, `${audioSha256}.ulaw`), noticeAudio);
});
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

class Wire extends EventEmitter {
  readonly sent: (string | Uint8Array)[] = [];
  // Requesting WebSocket close and receiving the peer's close event are distinct.
  close = vi.fn();
  addEventListener(type: string, listener: (event: PbxWebSocketEvent) => void) {
    this.on(type, listener);
  }
  send(data: string | Uint8Array) {
    this.sent.push(data);
  }
  receive(data: string | Uint8Array) {
    this.emit("message", { data });
  }
}

// Replace ARI I/O, admission and the PBX WebSocket transports.
// The controller correlates the actual Stasis legs, playback nonce and DTMF.
type AttachFixture = () => Promise<{ close(): void }>;

function setupGateway(
  media: Wire,
  armPairedRecording?: () => Promise<void>,
  attach?: AttachFixture,
) {
  const gateway: PbxGateway = new PbxGateway(
    {
      stasisAppName: carrier.application,
      carrierEndpointName: "carrier-trunk",
      negotiatedFormat: "ulaw",
      pairedRecording: !!armPairedRecording,
      ariHttpBaseUrl: "https://pbx.invalid",
      ariWsBaseUrl: "wss://pbx.invalid",
      ariUsername: "fixture",
      ariPassword: "fixture",
    },
    {
      ...(armPairedRecording && {
        verifyPairedRecordingBridge: async () => {},
        armPairedRecording,
        readPairedRecording: async () => {
          throw new Error("Unexpected active capture read");
        },
        readFinalPairedRecording: async () => {
          throw new Error("Unexpected final capture read");
        },
      }),
      answerChannel: async () => {},
      hangupChannel: async () => {},
      createBridge: async (id) => ({ id }),
      destroyBridge: async () => {},
      addChannelToBridge: async () => {},
      removeChannelFromBridge: async () => {},
      createExternalMediaChannel: async () => external,
      setChannelVariable: async (id, variable, value) =>
        gateway.controller.handleEvent({
          ...carrier,
          channel: { ...carrier.channel, id },
          type: "ChannelVarset",
          timestamp: at(1000),
          variable,
          value,
        }),
    },
    {
      admitCall: async () => ({
        sessionId,
        carrierLegId: "carrier-leg",
        callAuthorityToken: "admission",
        lineCapability: {
          token: "line",
          tokenType: "Bearer",
          expiresIn: 120,
          claims: {
            ...scope,
            iss: "fixture",
            aud: "voice-tool-gateway",
            iat: 1700000000,
            exp: 2100000000,
            servicePrincipalId: "worker",
            scopes: ["session_execute"],
          },
        },
        recordingEligible: true,
        recordingNotice: {
          audioSha256,
          format: "ulaw",
          expectedDigit: "1",
          consentEvidenceRef: "r03",
          disclosureTextVersion: "v1",
        },
      }),
    },
    () => media,
    () => new Wire(),
    armPairedRecording
      ? (id, leg, token, current) =>
          id === sessionId &&
          leg === "carrier-leg" &&
          token === "consented" &&
          current()
            ? (attach?.() ?? Promise.resolve({ close: vi.fn() }))
            : Promise.resolve(undefined)
      : undefined,
  );
  return gateway;
}

type Command = Parameters<VoiceApiClient["recordPbxRecordingEvidence"]>[2];

function setupApi(gateway: PbxGateway) {
  const session: GetSessionResult["session"] = {
    ...scope,
    controlOwner: "ai",
    dialogState: "greeting",
    mediaState: "active",
    sessionVersion: 1,
    lastAppliedControlSequence: 0,
    inputEpoch: 0,
    pendingInput: false,
  };
  const receipt = new EventEmitter();
  const commands: Command[] = [];
  const owners: GetSessionResult["session"]["controlOwner"][] = [];
  const unexpected: string[] = [];
  const activate = vi.spyOn(gateway, "activateAuthorizedRecording");
  const api = new VoiceApiClient(
    {
      baseUrl: "https://voice.invalid",
      onPbxRecordingAuthority: (id, token, signal) =>
        gateway.activateAuthorizedRecording(id, token, signal),
      async fetchImpl(input, init) {
        const path = new URL(String(input)).pathname;
        const base = `/callcenter/voice/sessions/${sessionId}`;
        if (init?.method === "GET" && path === base) {
          owners.push(session.controlOwner);
          return Response.json({ data: { session } });
        }
        if (
          init?.method !== "POST" ||
          path !== `${base}/pbx-recording-events`
        ) {
          unexpected.push(path);
          throw new Error(`Unexpected voice API request ${path}`);
        }
        const command: Command = JSON.parse(String(init.body));
        commands.push(command);
        if (command.eventType === "recording_notice_delivered") {
          // Let the HTTP reply arrive even if the worker has cancelled the request.
          await once(receipt, "release", {
            signal: AbortSignal.timeout(wait.timeout),
          });
        }
        // Acknowledge only the worker's own sequence. No recording authority,
        // speech evidence or business confirmation is supplied by this fixture.
        session.lastAppliedControlSequence = command.sequence;
        session.sessionVersion++;
        return Response.json({
          data: {
            applied: true,
            deduped: false,
            gap: false,
            appliedThroughSequence: command.sequence,
            session,
          },
        });
      },
    },
    { getToken: async () => "fixture-workload" },
  );
  return { api, session, owners, activate, commands, receipt, unexpected };
}

async function opening(first: "media.ready" | "call.media_attached") {
  const media = new Wire();
  const gateway = setupGateway(media);
  const http = setupApi(gateway);
  const notice = attachPbxRecordingConsent(gateway, http.api, directory);
  const gate = createPbxNativeAttachGate(http.api, notice);
  const turns: ReturnType<typeof gate>[] = [];
  const provider = new Wire();
  const env = {
    VOICE_NATIVE_ROUTE_ENABLED: "true",
    VOICE_NATIVE_REALTIME_API_KEY: "fixture",
  };
  const factory = composeNativeVoiceDuplexSessionFactory({
    env,
    transportFactory: () => provider,
  });
  if (!factory) throw new Error("Missing native session factory");
  const createDuplexSession = vi.fn(factory);
  const executeToolCall = vi.fn(createNativeToolCallExecutor(http.api));
  const bridge = attachNativeVoiceCallBridge(gateway, {
    decision: composeNativeVoiceRoute(env),
    beforeAttach: (...args) => {
      // Observe the actual promise so negative assertions wait for the bridge's
      // completion callback even when no provider connection is expected.
      const turn = gate(...args);
      turns.push(turn);
      return turn;
    },
    createDuplexSession,
    executeToolCall,
  });
  onTestFinished(() => {
    bridge.close();
    gateway.stop();
    media.emit("close", {});
    http.receipt.emit("release");
    http.activate.mockRestore();
  });

  const inbound: (string | Buffer)[] = [];
  gateway.on("media.ready", () => inbound.push("media.ready"));
  gateway.on("call.media_attached", () => inbound.push("call.media_attached"));
  gateway.on("audio.inbound", ({ chunk }) => inbound.push(Buffer.from(chunk)));
  const ari = gateway.controller;
  await ari.handleEvent({
    ...carrier,
    type: "StasisStart",
    args: ["100", "200"],
  });
  const attach = () =>
    ari.handleEvent({
      type: "StasisStart",
      application: carrier.application,
      args: [sessionId],
      channel: external,
    });
  const start = () =>
    media.receive(
      `MEDIA_START connection_id:conn-1 channel:${external.name} channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false`,
    );
  if (first === "media.ready") {
    start();
    media.receive(gapFrame);
  } else {
    await attach();
    // ExternalMediaSocket drops raw bytes before MEDIA_START. Exercise the
    // bridge's pending buffer directly at its gateway input in this order.
    gateway.emit("audio.inbound", { sessionId, chunk: gapFrame });
  }
  expect(inbound).toEqual([first, gapFrame]);
  expect(turns).toHaveLength(0);
  expect(createDuplexSession).not.toHaveBeenCalled();
  if (first === "media.ready") await attach();
  else start();

  const marker = await vi.waitUntil(
    () =>
      media.sent.find(
        (frame): frame is string =>
          typeof frame === "string" &&
          frame.startsWith("STOP_MEDIA_BUFFERING "),
      ),
    wait,
  );
  const markerId = marker.split(" ")[1];
  expect(media.sent.filter((frame) => typeof frame !== "string")).toEqual([
    noticeAudio,
  ]);
  media.receive(playbackFrame);
  media.receive(`MEDIA_BUFFERING_COMPLETED ${markerId}`);
  await vi.waitFor(
    () => expect(http.receipt.listenerCount("release")).toBe(1),
    wait,
  );
  const noticeId = `asterisk-recording-notice:${markerId}`;
  expect(http.commands).toMatchObject([
    {
      eventType: "recording_notice_delivered",
      sourceEventId: noticeId,
      sequence: 1,
      payload: { outcome: "completed", audioSha256 },
    },
  ]);
  media.receive(waitingFrame);
  expect(inbound).toEqual([
    first,
    gapFrame,
    first === "media.ready" ? "call.media_attached" : "media.ready",
    playbackFrame,
    waitingFrame,
  ]);
  expect(bridge.get(sessionId)).toBeUndefined();
  expect(createDuplexSession).not.toHaveBeenCalled();

  const tone = (digit: string, ms: number) =>
    ari.handleEvent({
      ...carrier,
      type: "ChannelDtmfReceived",
      timestamp: at(ms),
      duration_ms: 80,
      digit,
    });
  const repeatReady = () => {
    gateway.emit("media.ready", { sessionId });
    gateway.emit("call.media_attached", { sessionId });
    expect(turns).toHaveLength(1);
  };
  const finish = async () => {
    expect(turns).toHaveLength(1);
    expect(http.receipt.emit("release")).toBe(true);
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("PBX gate did not settle")),
        wait.timeout,
      );
    });
    await Promise.race([turns[0], deadline]).finally(() => clearTimeout(timer));
    expect(http.unexpected).toEqual([]);
    expect(http.activate).not.toHaveBeenCalled();
    expect(executeToolCall).not.toHaveBeenCalled();
  };
  const connectProvider = () => {
    provider.emit("open", {});
    provider.receive(
      JSON.stringify({
        type: "session.created",
        event_id: "created",
        session: { type: "realtime", id: "business" },
      }),
    );
    expect(bridge.get(sessionId)?.isConnected()).toBe(true);
  };
  const providerMessages = () =>
    provider.sent.map(
      (data) => JSON.parse(String(data)) as { type: string; audio?: string },
    );
  return {
    gateway,
    media,
    connectProvider,
    providerMessages,
    bridge,
    createDuplexSession,
    executeToolCall,
    http,
    noticeId,
    tone,
    repeatReady,
    finish,
  };
}

it.each(["media.ready", "call.media_attached"] as const)(
  "forwards only fresh caller audio to one business session with %s first",
  async (first) => {
    const call = await opening(first);
    call.repeatReady();
    await call.tone("1", 1200);
    await call.finish();
    expect(call.http.commands).toMatchObject([
      { eventType: "recording_notice_delivered" },
      { eventType: "recording_consent_received", payload: { digit: "1" } },
    ]);
    const route = call.bridge.get(sessionId);
    expect(route).toBeDefined();
    call.repeatReady();
    expect(call.bridge.get(sessionId)).toBe(route);
    expect(call.createDuplexSession).toHaveBeenCalledOnce();
    call.connectProvider();
    call.media.receive(freshFrame);
    expect(
      call
        .providerMessages()
        .filter((m) => m.type === "input_audio_buffer.append")
        .map((m) => m.audio),
    ).toEqual([freshFrame.toString("base64")]);
  },
);

it("keeps a carrier refusal out of recording activation and business confirmation", async () => {
  const call = await opening("media.ready");
  await call.tone("2", 1200);
  await call.tone("1", 1400);
  await call.finish();
  expect(call.http.commands).toHaveLength(2);
  expect(call.http.commands[1]).toEqual({
    eventType: "recording_consent_received",
    sourceEventId: expect.stringMatching(/^asterisk-dtmf:[a-f0-9]{64}$/),
    occurredAt: at(1200),
    sequence: 2,
    mediaEpoch: 0,
    payload: {
      noticeSourceEventId: call.noticeId,
      digit: "2",
      durationMs: 80,
      asteriskId: carrier.asterisk_id,
      timingSource: "provider",
      replay: false,
    },
  });
  call.connectProvider();
  expect(call.providerMessages().map((m) => m.type)).toEqual([
    "session.update",
  ]);
  expect(call.executeToolCall).not.toHaveBeenCalled();
  expect(call.http.activate).not.toHaveBeenCalled();
});

it("discards the pending attach after media.closed even if the API still reports AI ownership", async () => {
  const call = await opening("media.ready");
  await call.tone("1", 1200);
  call.media.emit("close", {});
  await call.finish();
  expect(call.http.commands).toHaveLength(1);
  expect(call.createDuplexSession).not.toHaveBeenCalled();
  expect(call.bridge.get(sessionId)).toBeUndefined();
});

it("rechecks ownership after the notice and blocks duplicate readiness after transfer", async () => {
  const call = await opening("call.media_attached");
  await call.tone("2", 1200);
  expect(call.http.owners.at(-1)).toBe("ai");
  call.http.session.controlOwner = "human";
  await call.finish();
  expect(call.http.owners.at(-1)).toBe("human");
  call.repeatReady();
  call.media.receive(freshFrame);
  expect(call.createDuplexSession).not.toHaveBeenCalled();
  expect(call.bridge.get(sessionId)).toBeUndefined();
});

it.each(["already closed", "close outstanding"] as const)(
  "does not create a business route after call.ended (socket %s)",
  async (socket) => {
    const call = await opening("media.ready");
    const ended = vi.fn();
    call.gateway.on("call.ended", ended);
    await call.gateway.controller.handleEvent({
      ...carrier,
      type: "StasisEnd",
      timestamp: at(1500),
    });
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ sessionId }));
    expect(call.media.close).toHaveBeenCalledOnce();
    // The API snapshot can still show AI ownership after ARI has ended the
    // call. A late close notification must not leave a window for attachment.
    if (socket === "already closed") call.media.emit("close", {});
    await call.finish();
    expect(call.http.commands).toHaveLength(1);
    expect(call.createDuplexSession.mock.calls).toHaveLength(0);
    expect(call.bridge.get(sessionId)).toBeUndefined();
  },
);

async function pairedGateway(
  arm = async (): Promise<void> => {},
  attach?: AttachFixture,
) {
  const media = new Wire();
  const gateway = setupGateway(media, arm, attach);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  onTestFinished(() => {
    gateway.stop();
    vi.useRealTimers();
  });
  await gateway.controller.handleEvent({
    ...carrier,
    type: "StasisStart",
    args: ["100", "200"],
  });
  await gateway.controller.handleEvent({
    type: "StasisStart",
    application: carrier.application,
    args: [sessionId],
    channel: external,
  });
  media.receive(
    `MEDIA_START connection_id:conn-1 channel:${external.name} channel_id:${external.id} format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false`,
  );
  return { gateway, media };
}

function expectIdle(frames: Wire["sent"]) {
  expect(frames.length).toBeGreaterThan(0);
  const silence = new Uint8Array(160).fill(0xff);
  for (const frame of frames) expect(frame).toEqual(silence);
}

it.each(["armed", "failed", "cancelled"] as const)(
  "starts idle playout only after a current recording arm (%s)",
  async (outcome) => {
    const events = new EventEmitter();
    const entered = once(events, "arming");
    const arm = vi.fn(async () => {
      events.emit("arming");
      await once(events, "release");
      if (outcome === "failed") throw new Error("PBX rejected the arm");
    });
    const { gateway, media } = await pairedGateway(arm);
    await gateway.activateAuthorizedRecording(sessionId, "denied");
    expect(arm).not.toHaveBeenCalled();
    const controller = new AbortController();
    const activation = gateway.activateAuthorizedRecording(
      sessionId,
      "consented",
      controller.signal,
    );
    await entered;
    // The controller already has a capture ID while ARI is still pending.
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    vi.advanceTimersByTime(400);
    expect(media.sent).toEqual([]);
    if (outcome === "cancelled") controller.abort();
    events.emit("release");
    await activation;
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    expect(arm).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(400);
    if (outcome === "armed") {
      expectIdle(media.sent);
      expect(
        gateway.controller.bookingPlaybackContext(sessionId),
      ).toMatchObject({
        disclosureReady: false,
      });
    } else {
      expect(media.sent).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    }
  },
);

it.each(["armed", "failed"] as const)(
  "ignores reentry in the same turn as attachment resolution (%s)",
  async (outcome) => {
    const events = new EventEmitter();
    const attaching = once(events, "attaching");
    const arming = once(events, "arming");
    const attach = vi.fn(
      () =>
        new Promise<{ close(): void }>((resolve) => {
          events.once("attached", () => resolve({ close: vi.fn() }));
          events.emit("attaching");
        }),
    );
    const arm = vi.fn(async () => {
      events.emit("arming");
      await once(events, "release");
      if (outcome === "failed") throw new Error("PBX rejected the arm");
    });
    const { gateway, media } = await pairedGateway(arm, attach);
    const first = gateway.activateAuthorizedRecording(sessionId, "consented");
    await attaching;

    // Resolve the exact promise the controller awaits. Do not yield here.
    // The duplicate enters before the capture ID exists, but its continuation
    // can see that ID while the original ARI arm is still pending.
    events.emit("attached");
    const duplicate = gateway.activateAuthorizedRecording(
      sessionId,
      "consented",
    );
    await arming;
    vi.advanceTimersByTime(400);
    const earlyFrames = media.sent.length;
    const earlyTimers = vi.getTimerCount();
    events.emit("release");
    await Promise.all([first, duplicate]);
    vi.advanceTimersByTime(400);

    expect(attach).toHaveBeenCalledOnce();
    expect(arm).toHaveBeenCalledOnce();
    if (outcome === "failed") {
      expect(vi.getTimerCount()).toBe(0);
      expect(media.sent).toEqual([]);
    } else {
      expectIdle(media.sent);
      expect(vi.getTimerCount()).toBe(1);
    }
    expect(earlyFrames).toBe(0);
    expect(earlyTimers).toBe(0);
  },
);

it("requires actual speech and its own playback marker despite idle frames", async () => {
  const { gateway, media } = await pairedGateway();
  const inbound = vi.fn();
  gateway.on("audio.inbound", inbound);
  await gateway.activateAuthorizedRecording(sessionId, "consented");
  const fence = gateway.capturePlaybackFence(sessionId);
  const signal = new AbortController().signal;
  const before = media.sent.length;
  vi.advanceTimersByTime(240);
  expectIdle(media.sent.slice(before));
  await expect(
    gateway.awaitPlaybackBoundary(sessionId, fence, signal),
  ).rejects.toThrow("pbx_playback_boundary_audio_missing");
  expectIdle(media.sent);

  media.sent.length = 0;
  gateway.sendAudio(sessionId, noticeAudio);
  vi.advanceTimersByTime(240);
  expect(media.sent).toEqual([noticeAudio]);
  const completed = vi.fn();
  const boundary = gateway.awaitPlaybackBoundary(sessionId, fence, signal);
  void boundary.then(completed);
  expect(media.sent).toEqual([
    noticeAudio,
    "START_MEDIA_BUFFERING",
    expect.stringMatching(/^STOP_MEDIA_BUFFERING /),
  ]);
  const markerId = String(media.sent.at(-1)).split(" ")[1];
  media.receive(
    "MEDIA_BUFFERING_COMPLETED 11111111-1111-4111-8111-111111111111",
  );
  await vi.advanceTimersByTimeAsync(240);
  expectIdle(media.sent.slice(3));
  expect(completed).not.toHaveBeenCalled();
  media.receive(`MEDIA_BUFFERING_COMPLETED ${markerId}`);
  await expect(boundary).resolves.toEqual({
    connectionId: "conn-1",
    sessionId,
    markerId,
  });
  expect(inbound).not.toHaveBeenCalled();
});

it("refills immediately on barge-in but keeps speech first across XOFF/XON", async () => {
  const { gateway, media } = await pairedGateway();
  await gateway.activateAuthorizedRecording(sessionId, "consented");
  expectIdle(media.sent);
  media.sent.length = 0;
  gateway.flush(sessionId);
  expect(media.sent[0]).toBe("FLUSH_MEDIA");
  expectIdle(media.sent.slice(1));
  media.receive("MEDIA_XOFF");
  media.sent.length = 0;
  const transmitted = vi.fn();
  expect(gateway.sendAudio(sessionId, noticeAudio, transmitted)).toBe("queued");
  vi.advanceTimersByTime(500);
  expect(media.sent).toEqual([]);
  expect(transmitted).not.toHaveBeenCalled();
  media.receive("MEDIA_XON");
  expect(media.sent[0]).toEqual(noticeAudio);
  expectIdle(media.sent.slice(1));
  expect(transmitted).toHaveBeenCalledOnce();
});

it.each(["socket close", "stop"] as const)(
  "stops paired playout and releases its timer on %s",
  async (reason) => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    expectIdle(media.sent);
    media.sent.length = 0;
    if (reason === "socket close") {
      media.emit("close", {});
    } else {
      gateway.stop();
    }
    const sent = media.sent.slice();
    vi.advanceTimersByTime(500);
    expect(media.sent).toEqual(sent);
    expect(vi.getTimerCount()).toBe(0);
  },
);

describe("returning a fenced call to the AI", () => {
  it("clears old speech, fences both AI directions and clocks only the original carrier", async () => {
    const { gateway, media } = await pairedGateway();
    const inbound = vi.fn();
    gateway.on("audio.inbound", inbound);
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    const original = gateway.controller.bookingPlaybackContext(sessionId);
    const discarded = vi.fn();
    const sent = vi.fn();
    gateway.sendAudio(sessionId, Buffer.alloc(80, 1), sent, discarded);
    media.sent.length = 0;
    const retired = vi.spyOn(globalThis, "clearInterval");
    try {
      expect(gateway.fencePendingHumanHandoff(sessionId)).toBe(true);
      expect(retired).toHaveBeenCalledOnce();
    } finally {
      retired.mockRestore();
    }
    expect(media.sent.shift()).toBe("FLUSH_MEDIA");
    expectIdle(media.sent);
    media.sent.length = 0;
    expect(gateway.sendAudio(sessionId, noticeAudio, sent, discarded)).toBe("queued");
    media.receive(noticeAudio);
    expect(gateway.fencePendingHumanHandoff(sessionId)).toBe(true);
    expect(() => gateway.capturePlaybackFence(sessionId)).toThrow();
    expect(() => gateway.flush(sessionId)).toThrow();
    vi.advanceTimersByTime(400);
    expect(inbound).not.toHaveBeenCalled();
    expect(discarded).toHaveBeenCalledTimes(2);
    expect(sent).not.toHaveBeenCalled();
    expectIdle(media.sent);
    expect(media.sent).toHaveLength(20);
    expect(vi.getTimerCount()).toBe(1);
    expect(gateway.controller.bookingPlaybackContext(sessionId)).toEqual(original);
  });
  it("cannot re-open from an old tail discard or report a nested clear as complete", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    const outcomes: boolean[] = [];
    gateway.sendAudio(sessionId, Buffer.alloc(80, 3), vi.fn(), () => {
      outcomes.push(gateway.reopenWaitingCallAudio(sessionId));
      outcomes.push(gateway.fencePendingHumanHandoff(sessionId));
    });
    expect(gateway.fencePendingHumanHandoff(sessionId)).toBe(true);
    expect(outcomes).toEqual([false, false]);
    media.sent.length = 0;
    const dropped = vi.fn();
    gateway.sendAudio(sessionId, noticeAudio, vi.fn(), dropped);
    expect(dropped).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(400);
    expectIdle(media.sent);
    expect(media.sent).toHaveLength(20);
    expect(gateway.reopenWaitingCallAudio(sessionId)).toBe(true);
  });
  it("fails closed when a handoff clear fails, without sending a hangup", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    media.sent.length = 0;
    vi.spyOn(media, "send").mockImplementationOnce(() => { throw new Error("wire failure"); });
    expect(gateway.fencePendingHumanHandoff(sessionId)).toBe(false);
    expect(gateway.fencePendingHumanHandoff(sessionId)).toBe(false);
    expect(gateway.reopenWaitingCallAudio(sessionId)).toBe(false);
    const dropped = vi.fn();
    gateway.sendAudio(sessionId, noticeAudio, vi.fn(), dropped);
    expect(dropped).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(500);
    expect(media.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("never sends a hangup when the first idle frame after a handoff clear fails", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    media.sent.length = 0;
    const send = media.send.bind(media);
    const firstFrame = vi.fn();
    vi.spyOn(media, "send").mockImplementation((frame) => {
      if (frame instanceof Uint8Array) {
        firstFrame();
        throw new Error("first idle frame lost");
      }
      send(frame);
    });
    expect(gateway.fencePendingHumanHandoff(sessionId)).toBe(false);
    expect(firstFrame).toHaveBeenCalledOnce();
    expect(media.sent).toEqual(["FLUSH_MEDIA"]);
    expect(gateway.fencePendingHumanHandoff(sessionId)).toBe(false);
    expect(gateway.reopenWaitingCallAudio(sessionId)).toBe(false);
    const dropped = vi.fn();
    gateway.sendAudio(sessionId, noticeAudio, vi.fn(), dropped);
    expect(dropped).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(500);
    expect(firstFrame).toHaveBeenCalledOnce();
    expect(media.sent).toEqual(["FLUSH_MEDIA"]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("stops a refill immediately if XOFF arrives during the first carrier frame", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    media.sent.length = 0;
    const send = media.send.bind(media);
    vi.spyOn(media, "send").mockImplementation((frame) => {
      send(frame);
      if (frame instanceof Uint8Array && media.sent.length === 2) media.receive("MEDIA_XOFF");
    });
    expect(gateway.fencePendingHumanHandoff(sessionId)).toBe(true);
    vi.advanceTimersByTime(500);
    expect(media.sent.shift()).toBe("FLUSH_MEDIA");
    expectIdle(media.sent);
    expect(media.sent).toHaveLength(1);
    media.receive("MEDIA_XON");
    expectIdle(media.sent);
    expect(media.sent.length).toBeGreaterThan(1);
  });
  it("does not bill audio cleared by a synchronous speech callback to the new clock", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    const handoff = vi.fn(() => gateway.fencePendingHumanHandoff(sessionId));
    gateway.sendAudio(sessionId, Buffer.alloc(80, 4), handoff);
    gateway.sendAudio(sessionId, Buffer.alloc(3920, 5));
    expect(handoff).toHaveReturnedWith(true);
    media.sent.length = 0;
    vi.advanceTimersByTime(400);
    expectIdle(media.sent);
    expect(media.sent).toHaveLength(20);
  });
  it("does not start another timer on rollback and admits only fresh whole frames", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    expect(gateway.fencePendingHumanHandoff(sessionId)).toBe(true);
    vi.advanceTimersByTime(500);
    media.sent.length = 0;
    vi.advanceTimersByTime(500);
    expectIdle(media.sent);
    media.sent.length = 0;
    expect(gateway.reopenWaitingCallAudio(sessionId)).toBe(true);
    expect(media.sent).toEqual([]);
    vi.advanceTimersByTime(400);
    expectIdle(media.sent);
    expect(media.sent).toHaveLength(20);
    gateway.sendAudio(sessionId, Buffer.alloc(80, 1), vi.fn());
    gateway.sendAudio(sessionId, Buffer.alloc(80, 2), vi.fn());
    expect(media.sent.filter((x) => x instanceof Uint8Array && x[0] === 1 && x.length === 160)).toHaveLength(1);
    expect(gateway.reopenWaitingCallAudio(sessionId)).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
  });
  it("clocks the authorised carrier until its socket is closed during handoff", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    expect(gateway.fencePendingHumanHandoff(sessionId)).toBe(true);
    media.sent.length = 0;
    vi.advanceTimersByTime(500);
    expectIdle(media.sent);
    media.emit("close", {});
    media.sent.length = 0;
    gateway.reopenWaitingCallAudio(sessionId);
    vi.advanceTimersByTime(500);
    expect(media.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("does not start a clock for a call that never had an authorised one", async () => {
    const { gateway, media } = await pairedGateway();
    expect(gateway.fencePendingHumanHandoff(sessionId)).toBe(true);
    media.sent.length = 0;
    expect(gateway.reopenWaitingCallAudio(sessionId)).toBe(true);
    vi.advanceTimersByTime(500);
    expect(media.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it.each(["carrier", "media"] as const)(
  "stops idle playout on the destroyed %s leg before StasisEnd",
  async (leg) => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    expectIdle(media.sent);
    const context = gateway.controller.bookingPlaybackContext(sessionId);
    expect(context?.captureId).toBeTruthy();
    const destroyed = {
      type: "ChannelDestroyed" as const,
      application: carrier.application,
      channel: leg === "carrier" ? carrier.channel : external,
      cause: 16,
    };
    media.sent.length = 0;
    await gateway.controller.handleEvent({
      ...destroyed,
      channel: { ...destroyed.channel, id: "other-call" },
    });
    vi.advanceTimersByTime(200);
    expectIdle(media.sent);
    media.sent.length = 0;
    await gateway.controller.handleEvent(destroyed);
    vi.advanceTimersByTime(400);
    expect(media.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(gateway.controller.bookingPlaybackContext(sessionId)).toEqual(
      context,
    );
  },
);

it("keeps a destroyed bridge silent when a pending arm succeeds late", async () => {
  const events = new EventEmitter();
  const arming = once(events, "arming");
  const { gateway, media } = await pairedGateway(async () => {
    events.emit("arming");
    await once(events, "release");
  });
  const result = gateway.activateAuthorizedRecording(sessionId, "consented");
  await arming;
  await gateway.controller.handleEvent({
    type: "ChannelDestroyed",
    application: carrier.application,
    channel: external,
    cause: 16,
  });
  events.emit("release");
  await result;
  vi.advanceTimersByTime(400);
  expect(media.sent).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["carrier", "media"] as const)(
  "rejects late consent on a destroyed %s leg",
  async (leg) => {
    const attach = vi.fn(async () => ({ close: vi.fn() }));
    const arm = vi.fn(async () => {});
    const { gateway, media } = await pairedGateway(arm, attach);
    await gateway.controller.handleEvent({
      type: "ChannelDestroyed",
      application: carrier.application,
      channel: leg === "carrier" ? carrier.channel : external,
      cause: 16,
    });
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    expect([attach.mock.calls.length, arm.mock.calls.length]).toEqual([0, 0]);
    expect(
      gateway.controller.bookingPlaybackContext(sessionId),
    ).toBeUndefined();
    expect(
      gateway.controller.recordingNoticeContext(sessionId),
    ).toBeUndefined();
    expect(media.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("rejects late attachment after the media leg is destroyed", async () => {
  const close = vi.fn();
  const events = new EventEmitter();
  const attaching = once(events, "attaching");
  const arm = vi.fn(async () => {});
  const { gateway, media } = await pairedGateway(arm, async () => {
    events.emit("attaching");
    await once(events, "release");
    return { close };
  });
  const result = gateway.activateAuthorizedRecording(sessionId, "consented");
  await attaching;
  await gateway.controller.handleEvent({
    type: "ChannelDestroyed",
    application: carrier.application,
    channel: external,
    cause: 16,
  });
  events.emit("release");
  await result;
  expect(close).toHaveBeenCalledOnce();
  expect(arm).not.toHaveBeenCalled();
  expect(gateway.controller.bookingPlaybackContext(sessionId)).toBeUndefined();
  expect(media.sent).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

describe("paired silence after a PBX flush", () => {
  it("keeps the clock going during repeated clears but invalidates the local fence", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.flush(sessionId);
    expect(media.sent).toContain("FLUSH_MEDIA");
    media.sent.length = 0;
    const fence = gateway.capturePlaybackFence(sessionId);
    gateway.flush(sessionId);
    expect(gateway.isRecordingNoticeCurrent(sessionId, fence)).toBe(false);
    for (let i = 0; i < 40; i++) {
      vi.advanceTimersByTime(100);
      gateway.flush(sessionId);
    }
    expectIdle(media.sent);
    expect(media.sent.length).toBeLessThanOrEqual(202);
  });
  it("flushes every transmitted application chunk even if its bytes are silence", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.flush(sessionId);
    media.sent.length = 0;
    for (const frame of [noticeAudio, Buffer.alloc(160, 0xff), freshFrame]) {
      const sent = vi.fn();
      gateway.sendAudio(sessionId, frame, sent);
      expect(sent).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(220);
      gateway.flush(sessionId);
      gateway.flush(sessionId);
    }
    expect(media.sent.filter((x) => x === "FLUSH_MEDIA")).toHaveLength(3);
  });
  it("physically cancels a pending playback marker and ignores its late acknowledgement", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.flush(sessionId);
    const fence = gateway.capturePlaybackFence(sessionId);
    gateway.sendAudio(sessionId, noticeAudio);
    const pending = gateway.awaitPlaybackBoundary(
      sessionId,
      fence,
      new AbortController().signal,
    );
    const marker = String(media.sent.at(-1)).split(" ")[1];
    media.sent.length = 0;
    gateway.flush(sessionId);
    media.receive("MEDIA_BUFFERING_COMPLETED " + marker);
    await expect(pending).rejects.toThrow("pbx_playback_boundary_invalidated");
    expect(media.sent[0]).toEqual("FLUSH_MEDIA");
    expect(gateway.isRecordingNoticeCurrent(sessionId, fence)).toBe(false);
  });
  it("rejects a physical clear if the first paired refill closes the socket", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    media.sent.length = 0;
    vi.spyOn(media, "send").mockImplementation((frame) => {
      if (typeof frame !== "string") throw new Error("idle wire failure");
      media.sent.push(frame);
    });
    expect(() => gateway.flush(sessionId)).toThrow("pbx_media_flush_failed");
    expect(media.sent[0]).toBe("FLUSH_MEDIA");
    expect(media.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(() => gateway.flush(sessionId)).toThrow("pbx_media_flush_failed");
  });
  it("never treats a failed clear as proof of idle", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.flush(sessionId);
    gateway.sendAudio(sessionId, noticeAudio);
    media.sent.length = 0;
    const send = vi.spyOn(media, "send").mockImplementationOnce(() => {
      throw new Error("wire failure");
    });
    expect(() => gateway.flush(sessionId)).toThrow("wire failure");
    send.mockRestore();
    gateway.flush(sessionId);
    expect(media.sent[0]).toBe("FLUSH_MEDIA");
  });
  it("discards queued audio under XOFF and never skips a handoff clear", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.flush(sessionId);
    media.receive("MEDIA_XOFF");
    const discard = vi.fn(),
      sent = vi.fn();
    media.sent.length = 0;
    expect(gateway.sendAudio(sessionId, noticeAudio, sent, discard)).toBe(
      "queued",
    );
    gateway.flush(sessionId);
    expect(discard).toHaveBeenCalledOnce();
    expect(media.sent).toEqual(["FLUSH_MEDIA"]);
    media.receive("MEDIA_XON");
    expect(sent).not.toHaveBeenCalled();
    media.sent.length = 0;
    expect(gateway.fencePendingHumanHandoff(sessionId)).toBe(true);
    expect(media.sent.shift()).toBe("FLUSH_MEDIA");
    expectIdle(media.sent);
    media.sent.length = 0;
    vi.advanceTimersByTime(400);
    expectIdle(media.sent);
    expect(media.sent).toHaveLength(20);
  });
  it("does not acknowledge clears on detached sockets or on calls without authorized paired playout", async () => {
    const { gateway, media } = await pairedGateway();
    gateway.flush(sessionId);
    gateway.flush(sessionId);
    expect(media.sent).toEqual(["FLUSH_MEDIA", "FLUSH_MEDIA"]);
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.flush(sessionId);
    media.emit("close", {});
    expect(() => gateway.flush(sessionId)).toThrow();
  });
});

describe("sub-frame speech chunks on an authorized leg", () => {
  const speech = (n: number, v: number) => Buffer.alloc(n, v);
  const bytes = (sent: Wire["sent"]) =>
    sent.filter((x): x is Uint8Array => typeof x !== "string");
  const spoken = (sent: Wire["sent"]) =>
    bytes(sent).filter((x) => x.some((y) => y !== 0xff && y !== 0xd5));
  it("settles only after the whole frame is sent (80+80)", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.flush(sessionId);
    media.sent.length = 0;
    const a = vi.fn(), b = vi.fn();
    expect(gateway.sendAudio(sessionId, speech(80, 1), a)).toBe("queued");
    expect(a).not.toHaveBeenCalled();
    expect(spoken(media.sent)).toHaveLength(0);
    expect(gateway.sendAudio(sessionId, speech(80, 2), b)).toBeUndefined();
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
    const frames = spoken(media.sent);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toHaveLength(160);
    expect([...frames[0]!.subarray(0, 80)].every((x) => x === 1)).toBe(true);
    expect([...frames[0]!.subarray(80)].every((x) => x === 2)).toBe(true);
  });
  it("holds the unsent part of 240 bytes until the next 80 complete it", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.flush(sessionId);
    media.sent.length = 0;
    const a = vi.fn(), b = vi.fn();
    gateway.sendAudio(sessionId, speech(240, 1), a);
    expect(spoken(media.sent).map((x) => x.length)).toEqual([160]);
    expect(a).not.toHaveBeenCalled();
    gateway.sendAudio(sessionId, speech(80, 2), b);
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
    expect(spoken(media.sent).map((x) => x.length)).toEqual([160, 160]);
  });
  it("discards a half frame on interruption and never reports it sent", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.flush(sessionId);
    const sent = vi.fn(), dropped = vi.fn();
    gateway.sendAudio(sessionId, speech(80, 1), sent, dropped);
    gateway.flush(sessionId);
    expect(sent).not.toHaveBeenCalled();
    expect(dropped).toHaveBeenCalledOnce();
    media.sent.length = 0;
    gateway.sendAudio(sessionId, speech(160, 3), vi.fn());
    expect(spoken(media.sent).map((x) => x.every((y) => y === 3))).toEqual([true]);
    gateway.flush(sessionId);
    expect(sent).not.toHaveBeenCalled();
    expect(dropped).toHaveBeenCalledOnce();
  });
  it("keeps a frame tail queued under XOFF and settles it once on XON", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.flush(sessionId);
    media.receive("MEDIA_XOFF");
    media.sent.length = 0;
    const a = vi.fn();
    gateway.sendAudio(sessionId, speech(240, 1), a);
    expect(spoken(media.sent)).toHaveLength(0);
    media.receive("MEDIA_XON");
    expect(spoken(media.sent).map((x) => x.length)).toEqual([160]);
    expect(a).not.toHaveBeenCalled();
    gateway.endAudioSegment(sessionId, "discard");
    expect(a).not.toHaveBeenCalled();
  });
  it("discards cancelled segment audio queued under XOFF immediately without sending it on XON", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.flush(sessionId);
    media.receive("MEDIA_XOFF");
    const a = vi.fn(), dropped = vi.fn(), b = vi.fn();
    media.sent.length = 0;
    gateway.sendAudio(sessionId, speech(240, 1), a, dropped);
    gateway.endAudioSegment(sessionId, "discard");
    expect(dropped).toHaveBeenCalledOnce();
    expect(a).not.toHaveBeenCalled();
    expect(media.sent).toEqual([]);
    gateway.sendAudio(sessionId, speech(160, 2), b);
    expect(media.sent).toEqual([]);
    media.receive("MEDIA_XON");
    expect(a).not.toHaveBeenCalled();
    expect(dropped).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
    expect(spoken(media.sent).map((x) => [x.length, x[0]])).toEqual([[160, 2]]);
  });
  it("completes a finished response's tail with idle samples and settles once", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.flush(sessionId);
    media.sent.length = 0;
    const a = vi.fn();
    gateway.sendAudio(sessionId, speech(80, 1), a);
    gateway.endAudioSegment(sessionId, "complete");
    expect(a).toHaveBeenCalledOnce();
    expect(spoken(media.sent).map((x) => x.length)).toEqual([160]);
    gateway.endAudioSegment(sessionId, "complete");
    expect(a).toHaveBeenCalledOnce();
  });
  it("isolates a cancelled response's tail from the next response", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.flush(sessionId);
    media.sent.length = 0;
    const old = vi.fn(), dropped = vi.fn();
    gateway.sendAudio(sessionId, speech(80, 1), old, dropped);
    gateway.endAudioSegment(sessionId, "discard");
    expect(dropped).toHaveBeenCalledOnce();
    gateway.sendAudio(sessionId, speech(160, 2), vi.fn());
    const out = spoken(media.sent);
    expect(out).toHaveLength(1);
    expect(out[0]!.every((x) => x === 2)).toBe(true);
    expect(old).not.toHaveBeenCalled();
  });
  it("drops the local tail even when FLUSH_MEDIA throws", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.flush(sessionId);
    const old = vi.fn(), dropped = vi.fn();
    gateway.sendAudio(sessionId, speech(80, 1), old, dropped);
    const send = media.send;
    media.send = ((d: unknown) => {
      if (d === "FLUSH_MEDIA" || String(d).includes("FLUSH_MEDIA")) throw new Error("boom");
      return send.call(media, d as never);
    }) as typeof media.send;
    expect(() => gateway.flush(sessionId)).toThrow();
    media.send = send;
    expect(dropped).toHaveBeenCalledOnce();
    media.sent.length = 0;
    gateway.sendAudio(sessionId, speech(160, 2), vi.fn());
    const out = spoken(media.sent);
    expect(out.every((x) => x.every((y) => y === 2))).toBe(true);
  });
  it("drops a pending tail on flush so it never leaks into the next speech", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.sendAudio(sessionId, speech(80, 1), vi.fn());
    gateway.flush(sessionId);
    media.sent.length = 0;
    gateway.sendAudio(sessionId, speech(160, 3), vi.fn());
    const out = bytes(media.sent).filter((x) => x.some((y) => y === 3 || y === 1));
    expect(out).toHaveLength(1);
    expect(out[0]!.every((x) => x === 3)).toBe(true);
  });
});

describe("paired silence after a confirmed marker", () => {
  async function prompt(armed = true) {
    const { gateway, media } = await pairedGateway();
    if (armed)
      await gateway.activateAuthorizedRecording(sessionId, "consented");
    const fence = gateway.capturePlaybackFence(sessionId);
    gateway.sendAudio(sessionId, noticeAudio);
    const controller = new AbortController();
    const pending = gateway.awaitPlaybackBoundary(
      sessionId,
      fence,
      controller.signal,
    );
    expect(media.sent.at(-2)).toBe("START_MEDIA_BUFFERING");
    const marker = String(media.sent.at(-1)).split(" ")[1];
    const reply = () => media.receive("MEDIA_BUFFERING_COMPLETED " + marker);
    media.sent.length = 0;
    return { gateway, media, fence, controller, pending, reply };
  }

  it("keeps clock frames after a matching STOP but invalidates the local fence", async () => {
    const { gateway, media, fence, pending, reply } = await prompt();
    vi.advanceTimersByTime(400);
    expectIdle(media.sent);
    reply();
    await pending;
    expect(gateway.isRecordingNoticeCurrent(sessionId, fence)).toBe(true);
    media.sent.length = 0;
    gateway.flush(sessionId);
    expect(gateway.isRecordingNoticeCurrent(sessionId, fence)).toBe(false);
    vi.advanceTimersByTime(200);
    gateway.flush(sessionId);
    expectIdle(media.sent);
  });

  it.each(["before", "after"] as const)(
    "physically clears application silence sent %s the acknowledgement",
    async (when) => {
      const { gateway, media, pending, reply } = await prompt();
      const send = () => gateway.sendAudio(sessionId, Buffer.alloc(160, 0xff));
      if (when === "before") send();
      reply();
      await pending;
      if (when === "after") send();
      vi.advanceTimersByTime(400);
      reply();
      media.sent.length = 0;
      gateway.flush(sessionId);
      expect(media.sent[0]).toBe("FLUSH_MEDIA");
    },
  );

  it("requires a clear after an attempted write throws during marker flight", async () => {
    const { gateway, media, pending, reply } = await prompt();
    vi.spyOn(media, "send").mockImplementationOnce(() => {
      throw new Error("wire");
    });
    expect(() => gateway.sendAudio(sessionId, freshFrame)).toThrow("wire");
    reply();
    await expect(pending).rejects.toThrow("pbx_playback_boundary_invalidated");
    gateway.flush(sessionId);
    expect(media.sent[0]).toBe("FLUSH_MEDIA");
  });

  it.each(["abort", "mismatch", "xoff"] as const)(
    "requires a clear after %s even on a late reply",
    async (cause) => {
      const { gateway, media, pending, controller, reply } = await prompt();
      if (cause === "abort") controller.abort();
      if (cause === "mismatch")
        media.receive(
          "MEDIA_BUFFERING_COMPLETED 11111111-1111-4111-8111-111111111111",
        );
      if (cause === "xoff") {
        media.receive("MEDIA_XOFF");
        media.receive("MEDIA_XON");
      }
      media.sent.length = 0;
      gateway.flush(sessionId);
      reply();
      await expect(pending).rejects.toThrow(
        /pbx_playback_boundary_(invalidated|aborted)/,
      );
      expect(media.sent[0]).toBe("FLUSH_MEDIA");
    },
  );

  it("does not adopt a marker issued before paired recording was armed", async () => {
    const { gateway, media, pending, reply } = await prompt(false);
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    reply();
    await pending;
    media.sent.length = 0;
    gateway.flush(sessionId);
    expect(media.sent[0]).toBe("FLUSH_MEDIA");
  });

  it.each(["handoff", "xoff", "write failure"] as const)(
    "loses clearance on %s after acknowledgement",
    async (cause) => {
      const { gateway, media, pending, reply } = await prompt();
      reply();
      await pending;
      if (cause === "xoff") {
        media.receive("MEDIA_XOFF");
        media.receive("MEDIA_XON");
      }
      if (cause === "write failure") {
        vi.spyOn(media, "send").mockImplementationOnce(() => {
          throw new Error("wire");
        });
        expect(() => gateway.sendAudio(sessionId, freshFrame)).toThrow("wire");
      }
      media.sent.length = 0;
      if (cause === "handoff")
        expect(gateway.fencePendingHumanHandoff(sessionId)).toBe(true);
      else gateway.flush(sessionId);
      expect(media.sent[0]).toBe("FLUSH_MEDIA");
    },
  );
});

describe("DEV-41: native-voice-route segment boundaries and XOFF/readback safety", () => {
  async function attachRouteWithFakeDuplex() {
    const media = new Wire();
    const gateway = setupGateway(media, async () => {});
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    let emitEvent: ((event: unknown) => void) | undefined;
    const providerEvents: { type: string; audioEndMs?: number }[] = [];
    const bridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "test" },
      createDuplexSession: (_sessionId: string, fence: VoiceMediaOutputFence) => ({
        supportsInputTranscript: false,
        connect: async () => {
          emitEvent?.({ kind: "session_ready" });
        },
        close: () => {},
        terminate: () => {},
        isConnected: () => true,
        isTerminated: () => false,
        onEvent: (listener: (event: unknown) => void) => {
          emitEvent = listener;
          return () => {
            emitEvent = undefined;
          };
        },
        sendAudioFrame: () => {},
        commitInput: () => {},
        requestResponse: () => {},
        cancelResponse: () => {
          providerEvents.push({ type: "response.cancel" });
        },
        truncate: async (_itemId: string, audioEndMs: number) => {
          fence.localClear();
          providerEvents.push({ type: "conversation.item.truncate", audioEndMs });
        },
        submitToolResult: () => {},
      }),
    } as never);
    onTestFinished(() => {
      bridge.close();
      gateway.stop();
      vi.useRealTimers();
    });
    await gateway.controller.handleEvent({
      ...carrier,
      type: "StasisStart",
      args: ["100", "200"],
    });
    await gateway.controller.handleEvent({
      type: "StasisStart",
      application: carrier.application,
      args: [sessionId],
      channel: external,
    });
    media.receive(
      `MEDIA_START connection_id:conn-1 channel:${external.name} channel_id:${external.id} format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false`,
    );
    await Promise.resolve();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    const route = bridge.get(sessionId);
    expect(route).toBeDefined();
    return {
      gateway,
      media,
      route: route!,
      providerEvents,
      emit: (event: unknown) => emitEvent?.(event),
    };
  }

  const speechFrames = (sent: Wire["sent"], markerBytes: number[]) =>
    sent.filter(
      (x): x is Uint8Array =>
        typeof x !== "string" && x.some((b) => markerBytes.includes(b)),
    );

  it.each(["cancelled", "incomplete", "failed"] as const)(
    "discards an unsent partial tail on provider %s so it never bleeds into the next response",
    async (status) => {
      const { media, route, emit } = await attachRouteWithFakeDuplex();
      const start = media.sent.length;
      emit({ kind: "response_started", responseId: "resp-1" });
      emit({
        kind: "audio_output",
        responseId: "resp-1",
        itemId: "item-1",
        audio: new Uint8Array(80).fill(0x23),
      });
      expect(route.fence.getPlaybackTiming("resp-1")).toMatchObject({
        sentAudioMs: 0,
        queuedAudioMs: 10,
      });
      if (status === "cancelled") {
        emit({ kind: "cancelled", responseId: "resp-1" });
      } else {
        emit({ kind: "response_terminal", responseId: "resp-1", status });
      }
      expect(route.fence.getPlaybackTiming("resp-1")).toMatchObject({
        sentAudioMs: 0,
        queuedAudioMs: 0,
      });
      expect(speechFrames(media.sent.slice(start), [0x23])).toHaveLength(0);

      const nextStart = media.sent.length;
      emit({ kind: "response_started", responseId: "resp-2" });
      emit({
        kind: "audio_output",
        responseId: "resp-2",
        itemId: "item-2",
        audio: new Uint8Array(160).fill(0x44),
      });
      const next = speechFrames(media.sent.slice(nextStart), [0x23, 0x44]);
      expect(next).toHaveLength(1);
      expect(next[0]!.filter((b) => b === 0x23)).toHaveLength(0);
      expect(next[0]!.filter((b) => b === 0x44)).toHaveLength(160);
    },
  );

  it("pads a completed response's trailing partial frame with idle samples and settles as sent", async () => {
    const { media, route, emit } = await attachRouteWithFakeDuplex();
    const start = media.sent.length;
    emit({ kind: "response_started", responseId: "resp-ok" });
    emit({
      kind: "audio_output",
      responseId: "resp-ok",
      itemId: "item-ok",
      audio: new Uint8Array(80).fill(0x33),
    });
    expect(route.fence.getPlaybackTiming("resp-ok")).toMatchObject({
      sentAudioMs: 0,
      queuedAudioMs: 10,
    });
    emit({
      kind: "response_terminal",
      responseId: "resp-ok",
      status: "completed",
    });
    expect(route.fence.getPlaybackTiming("resp-ok")).toMatchObject({
      sentAudioMs: 10,
      queuedAudioMs: 0,
    });
    const out = speechFrames(media.sent.slice(start), [0x33]);
    expect(out).toHaveLength(1);
    expect(out[0]!.byteLength).toBe(160);
    expect([...out[0]!.subarray(0, 80)].every((b) => b === 0x33)).toBe(true);
    expect([...out[0]!.subarray(80)].every((b) => b === 0xff)).toBe(true);

    const nextStart = media.sent.length;
    emit({ kind: "response_started", responseId: "resp-2" });
    emit({
      kind: "audio_output",
      responseId: "resp-2",
      itemId: "item-2",
      audio: new Uint8Array(160).fill(0x44),
    });
    const next = speechFrames(media.sent.slice(nextStart), [0x33, 0x44]);
    expect(next).toHaveLength(1);
    expect(next[0]!.every((b) => b === 0x44)).toBe(true);
  });

  it("discards a partial tail when response_started replaces an active response without a terminal event", async () => {
    const { media, route, emit } = await attachRouteWithFakeDuplex();
    emit({ kind: "response_started", responseId: "resp-1" });
    emit({
      kind: "audio_output",
      responseId: "resp-1",
      itemId: "item-1",
      audio: new Uint8Array(80).fill(0x21),
    });
    const nextStart = media.sent.length;
    emit({ kind: "response_started", responseId: "resp-2" });
    expect(route.fence.getPlaybackTiming("resp-1")).toMatchObject({
      sentAudioMs: 0,
      queuedAudioMs: 0,
    });
    emit({
      kind: "audio_output",
      responseId: "resp-2",
      itemId: "item-2",
      audio: new Uint8Array(160).fill(0x52),
    });
    const out = speechFrames(media.sent.slice(nextStart), [0x21, 0x52]);
    expect(out).toHaveLength(1);
    expect(out[0]!.every((b) => b === 0x52)).toBe(true);
  });

  it("queues endAudioSegment('complete') behind XOFF and emits the padded frame on XON", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.flush(sessionId);
    const sent = vi.fn();
    gateway.sendAudio(sessionId, new Uint8Array(80).fill(0x11), sent);
    media.receive("MEDIA_XOFF");
    media.sent.length = 0;
    gateway.endAudioSegment(sessionId, "complete");
    expect(media.sent).toEqual([]);
    expect(sent).not.toHaveBeenCalled();
    media.receive("MEDIA_XON");
    expect(sent).toHaveBeenCalledOnce();
    const out = speechFrames(media.sent, [0x11]);
    expect(out).toHaveLength(1);
    expect(out[0]!.byteLength).toBe(160);
    expect([...out[0]!.subarray(0, 80)].every((b) => b === 0x11)).toBe(true);
    expect([...out[0]!.subarray(80)].every((b) => b === 0xff)).toBe(true);
  });

  it("never writes pad bytes during an active controlled playbackCapture", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    gateway.flush(sessionId);
    const dropped = vi.fn();
    gateway.sendAudio(sessionId, new Uint8Array(80).fill(0x12), vi.fn(), dropped);
    gateway.capturePlaybackFence(sessionId);
    media.sent.length = 0;
    gateway.endAudioSegment(sessionId, "complete");
    expect(dropped).toHaveBeenCalledOnce();
    expect(speechFrames(media.sent, [0x12])).toHaveLength(0);
  });

  it.each([
    [0, 1],
    [80, 1],
    [160, 1],
    [80, 199],
    [80, 200],
    [80, 201],
    [0, 201],
  ] as const)(
    "isolates cancelled XOFF carry/queued audio (paused=%i, next=%i) with zero mixed or stale wire bytes",
    async (oldPausedBytes, nextFrames) => {
      const { media, route, emit } = await attachRouteWithFakeDuplex();
      emit({ kind: "response_started", responseId: "resp-1" });
      emit({
        kind: "audio_output",
        responseId: "resp-1",
        itemId: "item-1",
        audio: new Uint8Array(80).fill(0x23),
      });
      media.receive("MEDIA_XOFF");
      if (oldPausedBytes > 0) {
        emit({
          kind: "audio_output",
          responseId: "resp-1",
          itemId: "item-1",
          audio: new Uint8Array(oldPausedBytes).fill(0x23),
        });
      }
      emit({ kind: "cancelled", responseId: "resp-1" });
      expect(route.fence.getPlaybackTiming("resp-1")).toMatchObject({
        sentAudioMs: 0,
        queuedAudioMs: 0,
      });

      const beforeResume = media.sent.length;
      emit({ kind: "response_started", responseId: "resp-2" });
      for (let i = 0; i < nextFrames; i++) {
        emit({
          kind: "audio_output",
          responseId: "resp-2",
          itemId: "item-2",
          audio: new Uint8Array(160).fill(0x44),
        });
      }
      expect(media.sent.length).toBe(beforeResume);
      expect(route.fence.getPlaybackTiming("resp-1")).toMatchObject({
        sentAudioMs: 0,
        queuedAudioMs: 0,
      });

      media.receive("MEDIA_XON");
      const out = speechFrames(media.sent.slice(beforeResume), [0x23, 0x44]);
      const expectedFrames = Math.min(nextFrames, 200);
      expect(out).toHaveLength(expectedFrames);
      for (const frame of out) {
        expect(frame.byteLength).toBe(160);
        expect(frame.filter((b) => b === 0x23)).toHaveLength(0);
        expect(frame.filter((b) => b === 0x44)).toHaveLength(160);
      }
      expect(route.fence.getPlaybackTiming("resp-1")).toMatchObject({
        sentAudioMs: 0,
        queuedAudioMs: 0,
      });
      expect(route.fence.getPlaybackTiming("resp-2")).toMatchObject({
        sentAudioMs: expectedFrames * 20,
        queuedAudioMs: 0,
      });
    },
  );

  it.each([false, true] as const)(
    "preserves a previously completed segment when a later response is discarded under XOFF (preXoffCarry=%s)",
    async (preXoffCarry) => {
      const { gateway, media } = await pairedGateway();
      await gateway.activateAuthorizedRecording(sessionId, "consented");
      gateway.flush(sessionId);
      const r0Sent = vi.fn(),
        r0Drop = vi.fn();
      const r1Sent = vi.fn(),
        r1Drop = vi.fn();
      const r2Sent = vi.fn(),
        r2Drop = vi.fn();
      if (preXoffCarry) {
        gateway.sendAudio(sessionId, new Uint8Array(80).fill(0x10), r0Sent, r0Drop);
      }
      media.receive("MEDIA_XOFF");
      media.sent.length = 0;
      if (!preXoffCarry) {
        gateway.sendAudio(sessionId, new Uint8Array(80).fill(0x10), r0Sent, r0Drop);
      }
      gateway.endAudioSegment(sessionId, "complete");
      gateway.endAudioSegment(sessionId, "complete");
      gateway.sendAudio(sessionId, new Uint8Array(80).fill(0x20), r1Sent, r1Drop);
      gateway.endAudioSegment(sessionId, "discard");
      expect(r1Drop).toHaveBeenCalledOnce();
      expect(r0Sent).not.toHaveBeenCalled();
      expect(r0Drop).not.toHaveBeenCalled();
      gateway.sendAudio(sessionId, new Uint8Array(160).fill(0x30), r2Sent, r2Drop);
      expect(media.sent).toEqual([]);

      media.receive("MEDIA_XON");
      expect(r0Sent).toHaveBeenCalledOnce();
      expect(r0Drop).not.toHaveBeenCalled();
      expect(r1Sent).not.toHaveBeenCalled();
      expect(r1Drop).toHaveBeenCalledOnce();
      expect(r2Sent).toHaveBeenCalledOnce();
      expect(r2Drop).not.toHaveBeenCalled();
      const out = speechFrames(media.sent, [0x10, 0x20, 0x30]);
      expect(out).toHaveLength(2);
      expect([...out[0]!.subarray(0, 80)].every((b) => b === 0x10)).toBe(true);
      expect([...out[0]!.subarray(80)].every((b) => b === 0xff)).toBe(true);
      expect(out[1]!.every((b) => b === 0x30)).toBe(true);
    },
  );

  it.each([199, 200, 201] as const)(
    "keeps bounded eviction frame- and boundary-safe over completed carry under XOFF (nextFrames=%i)",
    async (nextFrames) => {
      const { gateway, media } = await pairedGateway();
      await gateway.activateAuthorizedRecording(sessionId, "consented");
      gateway.flush(sessionId);
      const r0Sent = vi.fn(),
        r0Drop = vi.fn();
      gateway.sendAudio(sessionId, new Uint8Array(80).fill(0x15), r0Sent, r0Drop);
      media.receive("MEDIA_XOFF");
      media.sent.length = 0;
      gateway.endAudioSegment(sessionId, "complete");
      const nextCallbacks = Array.from({ length: nextFrames }, () => ({
        sent: vi.fn(),
        drop: vi.fn(),
      }));
      for (const cb of nextCallbacks) {
        gateway.sendAudio(sessionId, new Uint8Array(160).fill(0x55), cb.sent, cb.drop);
      }
      expect(media.sent).toEqual([]);
      media.receive("MEDIA_XON");
      const out = speechFrames(media.sent, [0x15, 0x55]);
      for (const frame of out) {
        expect(frame.byteLength).toBe(160);
        const oldCount = frame.filter((b) => b === 0x15).length;
        const newCount = frame.filter((b) => b === 0x55).length;
        expect(oldCount === 0 || newCount === 0).toBe(true);
      }
      if (nextFrames < 200) {
        expect(r0Sent).toHaveBeenCalledOnce();
        expect(r0Drop).not.toHaveBeenCalled();
        expect(out[0]!.filter((b) => b === 0x15)).toHaveLength(80);
        expect(out[0]!.filter((b) => b === 0xff)).toHaveLength(80);
        expect(out).toHaveLength(1 + nextFrames);
      } else {
        expect(r0Sent).not.toHaveBeenCalled();
        expect(r0Drop).toHaveBeenCalledOnce();
        expect(out).toHaveLength(200);
        expect(out.every((frame) => frame.every((b) => b === 0x55))).toBe(true);
      }
      expect(r0Sent.mock.calls.length + r0Drop.mock.calls.length).toBe(1);
      for (const cb of nextCallbacks) {
        expect(cb.sent.mock.calls.length + cb.drop.mock.calls.length).toBe(1);
      }
    },
  );

  it("discards prior response tail and queued audio on response_started replacement under XOFF", async () => {
    const { media, route, emit } = await attachRouteWithFakeDuplex();
    emit({ kind: "response_started", responseId: "resp-1" });
    emit({
      kind: "audio_output",
      responseId: "resp-1",
      itemId: "item-1",
      audio: new Uint8Array(80).fill(0x21),
    });
    media.receive("MEDIA_XOFF");
    emit({
      kind: "audio_output",
      responseId: "resp-1",
      itemId: "item-1",
      audio: new Uint8Array(80).fill(0x21),
    });
    const nextStart = media.sent.length;
    emit({ kind: "response_started", responseId: "resp-2" });
    expect(route.fence.getPlaybackTiming("resp-1")).toMatchObject({
      sentAudioMs: 0,
      queuedAudioMs: 0,
    });
    emit({
      kind: "audio_output",
      responseId: "resp-2",
      itemId: "item-2",
      audio: new Uint8Array(160).fill(0x52),
    });
    expect(media.sent.slice(nextStart)).toEqual([]);
    media.receive("MEDIA_XON");
    const out = speechFrames(media.sent.slice(nextStart), [0x21, 0x52]);
    expect(out).toHaveLength(1);
    expect(out[0]!.every((b) => b === 0x52)).toBe(true);
  });

  it("ignores endAudioSegment while human handoff fence owns the leg", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    expect(gateway.fencePendingHumanHandoff(sessionId)).toBe(true);
    media.sent.length = 0;
    gateway.endAudioSegment(sessionId, "complete");
    gateway.endAudioSegment(sessionId, "discard");
    expect(media.sent).toEqual([]);
  });

  it.each([
    [[80]],
    [[160, 80]],
    [[240]],
    [[240, 80]],
    [[80, 80]],
    [[80, 160]],
    [[40, 240]],
    [[3200, 80]],
    [[3280]],
    [[160, 3120]],
  ] as const)(
    "accounts exact G.711 speech prefix vs unsent tail across split %j on barge-in without claiming heard audio",
    async (chunks) => {
      const { media, route, providerEvents, emit } =
        await attachRouteWithFakeDuplex();
      const start = media.sent.length;
      emit({ kind: "response_started", responseId: "resp-1" });
      for (const n of chunks) {
        emit({
          kind: "audio_output",
          responseId: "resp-1",
          itemId: "item-1",
          audio: new Uint8Array(n).fill(0x23),
        });
      }
      const totalBytes = chunks.reduce((sum, n) => sum + n, 0);
      const expectedSpeechBytes = totalBytes - (totalBytes % 160);
      const expectedSentMs = expectedSpeechBytes / 8;
      const expectedQueuedMs = (totalBytes % 160) / 8;
      const wireSpeechBefore = speechFrames(media.sent.slice(start), [0x23]).reduce(
        (sum, frame) => sum + frame.filter((b) => b === 0x23).length,
        0,
      );
      expect(wireSpeechBefore).toBe(expectedSpeechBytes);
      expect(route.fence.getPlaybackTiming("resp-1")).toMatchObject({
        generatedAudioMs: totalBytes / 8,
        sentAudioMs: expectedSentMs,
        queuedAudioMs: expectedQueuedMs,
        confirmedAudioMs: null,
      });

      media.receive(new Uint8Array(160).fill(0));
      await Promise.resolve();
      await Promise.resolve();
      expect(route.fence.getPlaybackTiming("resp-1")).toMatchObject({
        generatedAudioMs: totalBytes / 8,
        sentAudioMs: expectedSentMs,
        queuedAudioMs: 0,
        confirmedAudioMs: null,
        outcome: "cleared",
      });
      expect(media.sent.slice(start).includes("FLUSH_MEDIA")).toBe(true);
      const truncate = providerEvents.find(
        (e) => e.type === "conversation.item.truncate",
      );
      if (expectedSentMs > 0) {
        expect(truncate).toEqual({
          type: "conversation.item.truncate",
          audioEndMs: expectedSentMs,
        });
      } else {
        expect(truncate).toBeUndefined();
      }
    },
  );

  it.each(["barge-in", "hangup", "handoff", "reopen"] as const)(
    "accounts XOFF -> 240B -> XON accurately on %s and preserves confirmedAudioMs=null",
    async (action) => {
      const { gateway, media, route, emit } = await attachRouteWithFakeDuplex();
      const start = media.sent.length;
      emit({ kind: "response_started", responseId: "resp-1" });
      media.receive("MEDIA_XOFF");
      emit({
        kind: "audio_output",
        responseId: "resp-1",
        itemId: "item-1",
        audio: new Uint8Array(240).fill(0x2a),
      });
      expect(route.fence.getPlaybackTiming("resp-1")).toMatchObject({
        sentAudioMs: 0,
        queuedAudioMs: 30,
        confirmedAudioMs: null,
      });
      media.receive("MEDIA_XON");
      expect(route.fence.getPlaybackTiming("resp-1")).toMatchObject({
        sentAudioMs: 20,
        queuedAudioMs: 10,
        confirmedAudioMs: null,
      });
      if (action === "barge-in") {
        media.receive(new Uint8Array(160).fill(0));
      } else if (action === "hangup") {
        media.emit("close", { code: 1000 });
      } else {
        expect(gateway.fencePendingHumanHandoff(sessionId)).toBe(true);
      }
      expect(route.fence.getPlaybackTiming("resp-1")).toMatchObject({
        sentAudioMs: 20,
        queuedAudioMs: 0,
        confirmedAudioMs: null,
      });
      const wireBytes = speechFrames(media.sent.slice(start), [0x2a]).reduce(
        (sum, frame) => sum + frame.filter((b) => b === 0x2a).length,
        0,
      );
      expect(wireBytes).toBe(160);
      if (action === "reopen") {
        expect(gateway.reopenWaitingCallAudio(sessionId)).toBe(true);
        emit({ kind: "response_started", responseId: "resp-2" });
        emit({
          kind: "audio_output",
          responseId: "resp-2",
          itemId: "item-2",
          audio: new Uint8Array(240).fill(0x2b),
        });
        expect(route.fence.getPlaybackTiming("resp-2")).toMatchObject({
          sentAudioMs: 20,
          queuedAudioMs: 10,
          confirmedAudioMs: null,
        });
      }
    },
  );

  it("never counts trailing idle padding as sent speech or confirmedAudioMs on complete", async () => {
    const { media, route, emit } = await attachRouteWithFakeDuplex();
    const start = media.sent.length;
    emit({ kind: "response_started", responseId: "resp-pad" });
    emit({
      kind: "audio_output",
      responseId: "resp-pad",
      itemId: "item-pad",
      audio: new Uint8Array(80).fill(0x3a),
    });
    emit({
      kind: "response_terminal",
      responseId: "resp-pad",
      status: "completed",
    });
    const out = speechFrames(media.sent.slice(start), [0x3a]);
    expect(out).toHaveLength(1);
    expect(out[0]!.byteLength).toBe(160);
    expect(route.fence.getPlaybackTiming("resp-pad")).toMatchObject({
      generatedAudioMs: 10,
      sentAudioMs: 10,
      queuedAudioMs: 0,
      confirmedAudioMs: null,
    });
  });
});

describe("DEV-41/DEV-42: stale media socket isolation and PbxGateway.stop() delegation", () => {
  it("isolates late close, error, and binary events from a superseded socket on same-session re-entry", () => {
    const sockets: Wire[] = [];
    const gateway = new PbxGateway(
      {
        stasisAppName: "drts-voice",
        carrierEndpointName: "carrier-trunk",
        negotiatedFormat: "ulaw",
        ariHttpBaseUrl: "http://pbx.local:8088",
        ariWsBaseUrl: "ws://pbx.local:8088",
        ariUsername: "ari",
        ariPassword: "secret",
      },
      {
        getChannelVariable: async () => ({ value: "conn-1" }),
        listChannels: async () => [],
        createBridge: async () => ({ id: "b1", technology: "softmix" }),
        addChannelToBridge: async () => {},
        removeChannelFromBridge: async () => {},
        destroyBridge: async () => {},
        answerChannel: async () => {},
        hangupChannel: async () => {},
        createExternalMediaChannel: async () => ({ id: "em-1", name: "WebSocket/conn-1/1" }),
      } as never,
      {
        admitInboundCall: async () => ({ accepted: false, reason: "test" }),
        terminateCall: async () => {},
      } as never,
      () => {
        const ws = new Wire();
        sockets.push(ws);
        return ws as never;
      },
      () => new Wire() as never,
    );
    onTestFinished(() => gateway.stop());

    const mediaClosed = vi.fn();
    const audioInbound = vi.fn();
    gateway.on("media.closed", mediaClosed);
    gateway.on("audio.inbound", audioInbound);

    const open = (
      gateway as unknown as {
        openMediaSocket: (sid: string, cid: string) => void;
      }
    ).openMediaSocket.bind(gateway);
    const handle = vi
      .spyOn(gateway.controller, "handleExternalMediaTextFrame")
      .mockImplementation((cid) => ({
        kind: "media_start",
        sessionId: "sess-reentry",
        optimalFrameSize: 160,
        connectionId: cid,
      }) as never);

    open("sess-reentry", "conn-1");
    sockets[0]!.receive("MEDIA_START conn-1");
    open("sess-reentry", "conn-2");
    sockets[1]!.receive("MEDIA_START conn-2");

    expect(sockets[0]!.close).toHaveBeenCalledOnce();
    expect(mediaClosed).not.toHaveBeenCalled();

    // Late callbacks on the retired transport must be isolated.
    sockets[0]!.emit("error", new Error("late error"));
    sockets[0]!.emit("close", { code: 1000 });
    sockets[0]!.receive(new Uint8Array(160).fill(0x77));
    expect(mediaClosed).not.toHaveBeenCalled();
    expect(audioInbound).not.toHaveBeenCalled();

    const discarded = vi.fn();
    expect(
      gateway.sendAudio(
        "sess-reentry",
        new Uint8Array(160).fill(0x88),
        undefined,
        discarded,
      ),
    ).toBeUndefined();
    expect(discarded).not.toHaveBeenCalled();
    expect(
      sockets[1]!.sent.some(
        (x) => typeof x !== "string" && x.every((b) => b === 0x88),
      ),
    ).toBe(true);
    handle.mockRestore();
  });

  it("invokes onClosed at most once across error+close and drains queued audio immediately on close()", () => {
    const ws = new Wire();
    // Simulate a transport whose close() does not emit a "close" event.
    ws.close = vi.fn();
    const onClosed = vi.fn();
    const onInboundAudio = vi.fn();
    const socket = new ExternalMediaSocket(
      "conn-once",
      ws as never,
      {
        handleExternalMediaTextFrame: () => ({
          kind: "media_start",
          sessionId: "sess-once",
          optimalFrameSize: 160,
        }),
      } as never,
      { onClosed, onInboundAudio },
    );
    const dropped = vi.fn();
    expect(socket.sendAudio(new Uint8Array(160).fill(1), undefined, dropped)).toBe(
      "queued",
    );
    socket.close();
    expect(dropped).toHaveBeenCalledOnce();

    // Same contract when error is followed by close on an unclosed socket.
    const ws2 = new Wire();
    const onClosed2 = vi.fn();
    const onInbound2 = vi.fn();
    const socket2 = new ExternalMediaSocket(
      "conn-err",
      ws2 as never,
      {
        handleExternalMediaTextFrame: () => ({
          kind: "media_start",
          sessionId: "sess-err",
          optimalFrameSize: 160,
        }),
      } as never,
      { onClosed: onClosed2, onInboundAudio: onInbound2 },
    );
    const dropped2 = vi.fn();
    socket2.sendAudio(new Uint8Array(160).fill(2), undefined, dropped2);
    ws2.emit("error", new Error("boom"));
    ws2.emit("close", { code: 1006 });
    ws2.receive(new Uint8Array(160).fill(3));
    expect(onClosed2).toHaveBeenCalledOnce();
    expect(dropped2).toHaveBeenCalledOnce();
    expect(onInbound2).not.toHaveBeenCalled();
  });

  it("calls controller.stop() from PbxGateway.stop() when present and succeeds when absent", async () => {
    const { gateway } = await pairedGateway();
    const stopSpy = vi.fn();
    const stoppable = gateway.controller as unknown as { stop?: () => void };
    stoppable.stop = stopSpy;
    gateway.stop();
    expect(stopSpy).toHaveBeenCalledOnce();
    delete stoppable.stop;
    expect(() => gateway.stop()).not.toThrow();
  });
});

describe("DEV-41: leg invalidation, carrier-frame XOFF cap, and rejected generatedAudioMs", () => {
  async function attachBoundRoute(options?: {
    maxBufferedAudioMs?: number;
    removeDelayMs?: number;
  }) {
    const media = new Wire();
    const gateway: PbxGateway = new PbxGateway(
      {
        stasisAppName: carrier.application,
        carrierEndpointName: "carrier-trunk",
        negotiatedFormat: "ulaw",
        pairedRecording: true,
        ariHttpBaseUrl: "https://pbx.invalid",
        ariWsBaseUrl: "wss://pbx.invalid",
        ariUsername: "fixture",
        ariPassword: "fixture",
      },
      {
        verifyPairedRecordingBridge: async () => {},
        armPairedRecording: async () => {},
        readPairedRecording: async () => {
          throw new Error("Unexpected active capture read");
        },
        readFinalPairedRecording: async () => {
          throw new Error("Unexpected final capture read");
        },
        answerChannel: async () => {},
        hangupChannel: async () => {},
        createBridge: async (id) => ({ id }),
        destroyBridge: async () => {},
        addChannelToBridge: async () => {},
        removeChannelFromBridge: async () => {
          if (options?.removeDelayMs) {
            await new Promise<void>((r) =>
              setTimeout(r, options.removeDelayMs),
            );
          }
        },
        createExternalMediaChannel: async () => external,
        setChannelVariable: async (id, variable, value) =>
          gateway.controller.handleEvent({
            ...carrier,
            channel: { ...carrier.channel, id },
            type: "ChannelVarset",
            timestamp: at(1000),
            variable,
            value,
          }),
      },
      {
        admitCall: async () => ({
          sessionId,
          carrierLegId: "carrier-leg",
          callAuthorityToken: "admission",
          lineCapability: {
            token: "line",
            tokenType: "Bearer",
            expiresIn: 120,
            claims: {
              ...scope,
              iss: "fixture",
              aud: "voice-tool-gateway",
              iat: 1700000000,
              exp: 2100000000,
              servicePrincipalId: "worker",
              scopes: ["session_execute"],
            },
          },
          recordingEligible: true,
          recordingNotice: {
            audioSha256,
            format: "ulaw",
            expectedDigit: "1",
            consentEvidenceRef: "r03",
            disclosureTextVersion: "v1",
          },
        }),
      },
      () => media,
      () => new Wire(),
      (id, leg, token, current) =>
        id === sessionId &&
        leg === "carrier-leg" &&
        token === "consented" &&
        current()
          ? Promise.resolve({ close: vi.fn() })
          : Promise.resolve(undefined),
    );
    let emitEvent: ((event: unknown) => void) | undefined;
    const bridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "test" },
      ...(options?.maxBufferedAudioMs !== undefined
        ? { maxBufferedAudioMs: options.maxBufferedAudioMs }
        : {}),
      createDuplexSession: () => ({
        supportsInputTranscript: false,
        connect: async () => {
          emitEvent?.({ kind: "session_ready" });
        },
        close: () => {},
        terminate: () => {},
        isConnected: () => true,
        isTerminated: () => false,
        onEvent: (listener: (event: unknown) => void) => {
          emitEvent = listener;
          return () => {
            emitEvent = undefined;
          };
        },
        sendAudioFrame: () => {},
        commitInput: () => {},
        requestResponse: () => {},
        cancelResponse: () => {},
        truncate: async () => {},
        submitToolResult: () => {},
      }),
    } as never);
    onTestFinished(() => {
      bridge.close();
      gateway.stop();
    });
    await gateway.controller.handleEvent({
      ...carrier,
      type: "StasisStart",
      args: ["100", "200"],
    });
    await gateway.controller.handleEvent({
      type: "StasisStart",
      application: carrier.application,
      args: [sessionId],
      channel: external,
    });
    media.receive(
      `MEDIA_START connection_id:conn-1 channel:${external.name} channel_id:${external.id} format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false`,
    );
    await Promise.resolve();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    const route = bridge.get(sessionId)!;
    return {
      gateway,
      media,
      route,
      emit: (event: unknown) => emitEvent?.(event),
    };
  }

  const speechBytesOf = (
    sent: Wire["sent"],
    markerByte: number,
  ): { wireSizes: number[]; speechBytes: number } => {
    const written = sent.filter(
      (x): x is Uint8Array => typeof x !== "string" && x.includes(markerByte),
    );
    return {
      wireSizes: written.map((x) => x.length),
      speechBytes: written.reduce(
        (sum, x) => sum + x.filter((b) => b === markerByte).length,
        0,
      ),
    };
  };

  it.each(
    (["foreign", "carrier", "media", "end"] as const).flatMap((leg) =>
      (["pad", "xon", "delayed"] as const).map((mode) => [leg, mode] as const),
    ),
  )(
    "blocks stale speech and releases queued audio immediately after leg=%s mode=%s",
    async (leg, mode) => {
      const { gateway, media, route, emit } = await attachBoundRoute({
        removeDelayMs: leg === "end" ? 70 : 0,
      });
      emit({ kind: "response_started", responseId: "response-1" });
      if (mode !== "pad") media.receive("MEDIA_XOFF");
      emit({
        kind: "audio_output",
        responseId: "response-1",
        itemId: "item-1",
        audio: new Uint8Array(mode === "pad" ? 80 : 240).fill(0x23),
      });
      expect(route.fence.getPlaybackTiming("response-1")?.sentAudioMs).toBe(0);
      const boundary = media.sent.length;
      const end =
        leg === "end"
          ? gateway.controller.handleEvent({
              ...carrier,
              type: "StasisEnd",
              timestamp: at(2300),
            })
          : undefined;
      if (!end) {
        await gateway.controller.handleEvent({
          type: "ChannelDestroyed",
          application: carrier.application,
          channel:
            leg === "foreign"
              ? { ...external, id: "foreign" }
              : leg === "media"
                ? external
                : carrier.channel,
          cause: 16,
        });
      }
      if (mode === "delayed") {
        await new Promise<void>((r) => setTimeout(r, 95));
      }
      const valid = gateway.controller.isMediaConnectionCurrent(
        sessionId,
        "conn-1",
      );
      expect(valid).toBe(leg === "foreign");
      if (mode === "pad") {
        emit({
          kind: "response_terminal",
          responseId: "response-1",
          status: "completed",
        });
      } else {
        media.receive("MEDIA_XON");
      }
      if (end) await end;
      const written = speechBytesOf(media.sent.slice(boundary), 0x23);
      const timing = route.fence.getPlaybackTiming("response-1");
      if (valid) {
        expect(written.speechBytes).toBe(mode === "pad" ? 80 : 160);
      } else {
        expect(written.speechBytes).toBe(0);
        expect(timing).toMatchObject({
          sentAudioMs: 0,
          queuedAudioMs: 0,
          confirmedAudioMs: null,
        });
      }
    },
  );

  it.each(
    (["foreign", "carrier", "media"] as const).flatMap((leg) =>
      (["before", "after"] as const).map((stage) => [leg, stage] as const),
    ),
  )(
    "rejects readback completion when bound leg=%s is destroyed stage=%s",
    async (leg, stage) => {
      const { gateway, media } = await attachBoundRoute();
      const start = media.sent.length;
      const acks: { valid: boolean }[] = [];
      const player = createNativeConfirmationReadbackPlayer({
        voiceApiClient: {
          getSession: async () => ({ session: scope }),
          issueCapability: async () => ({ token: "fixture" }),
          markConfirmationReadbackCompleted: async (
            _id: string,
            _token: string,
            confirmationId: string,
            input: { playbackSequence: number; playbackGeneration: number },
          ) => {
            acks.push({
              valid: gateway.controller.isMediaConnectionCurrent(
                sessionId,
                "conn-1",
              ),
            });
            return { armed: true, confirmationId, ...input };
          },
        } as never,
        playAudio: createPbxConfirmationReadbackAudioPlayer(
          gateway,
          async () => makeValidAsteriskWav(320),
        ),
      });
      const destroy = async () =>
        gateway.controller.handleEvent({
          type: "ChannelDestroyed",
          application: carrier.application,
          channel:
            leg === "foreign"
              ? { ...external, id: "foreign" }
              : leg === "media"
                ? external
                : carrier.channel,
          cause: 16,
        });
      const begin = () =>
        player(
          sessionId,
          {
            tool: "present_confirmation",
            outcome: "ok",
            data: {
              confirmation_id: "confirm-fixture",
              authoritative_readback: "行程摘要",
            },
            correlation_ref: "probe",
          },
          AbortSignal.timeout(1000),
        );
      gateway.flush(sessionId);
      if (stage === "before") await destroy();
      const read = begin();
      await new Promise<void>((r) => setTimeout(r, 15));
      const markerFrame = media.sent
        .slice(start)
        .find(
          (x): x is string =>
            typeof x === "string" && x.startsWith("STOP_MEDIA_BUFFERING "),
        );
      if (stage === "after") await destroy();
      await new Promise<void>((r) => setTimeout(r, 100));
      if (markerFrame) {
        media.receive(`MEDIA_BUFFERING_COMPLETED ${markerFrame.split(" ")[1]}`);
      }
      const played = await read;
      if (leg === "foreign") {
        expect(played).toBe(true);
        expect(acks).toEqual([{ valid: true }]);
      } else {
        expect(played).toBe(false);
        expect(acks).toEqual([]);
      }
    },
  );

  it.each([
    [180, 160],
    [180, 240],
    [180, 320],
    [180, 80],
    [200, 160],
    [200, 3200],
    [300, 160],
    [300, 240],
    [300, 320],
    [300, 480],
    [300, 3200],
    [300, 80],
  ] as const)(
    "retains newest 200 carrier frames under XOFF regardless of chunk size (frames=%i, bytesPerDelta=%i)",
    async (count, bytes) => {
      const { media, route, emit } = await attachBoundRoute();
      const start = media.sent.length;
      const sample = Buffer.from(
        Array.from({ length: count * 160 }, (_, i) => 1 + (Math.floor(i / 160) % 124)),
      );
      emit({ kind: "response_started", responseId: "response-1" });
      media.receive("MEDIA_XOFF");
      for (let pos = 0; pos < sample.length; pos += bytes) {
        emit({
          kind: "audio_output",
          responseId: "response-1",
          itemId: "item-1",
          audio: new Uint8Array(sample.subarray(pos, pos + bytes)),
        });
      }
      expect(route.fence.getPlaybackTiming("response-1")?.sentAudioMs).toBe(0);
      expect(media.sent.length).toBe(start);
      media.receive("MEDIA_XON");
      const speech = media.sent
        .slice(start)
        .filter((x): x is Uint8Array => typeof x !== "string" && x.some((c) => c !== 0xff));
      const wire = Buffer.concat(speech);
      const expected = sample.subarray(Math.max(0, sample.length - 200 * 160));
      expect(wire.equals(expected)).toBe(true);
      expect(route.fence.getPlaybackTiming("response-1")).toMatchObject({
        sentAudioMs: (expected.length / 160) * 20,
        queuedAudioMs: 0,
        confirmedAudioMs: null,
      });
    },
  );

  it.each(
    ([40, 10_000] as const).flatMap((budget) =>
      ([[160, 80], [240], [3280], [3200, 80]] as const).map(
        (tail) => [budget, tail] as const,
      ),
    ),
  )(
    "counts full provider delta in generatedAudioMs even after capacity rejection (budget=%i, tail=%j)",
    async (budget, tail) => {
      const { media, route, emit } = await attachBoundRoute({
        maxBufferedAudioMs: budget,
      });
      const start = media.sent.length;
      const initial = budget === 40 ? [160, 160] : new Array<number>(25).fill(3200);
      const deltas = [...initial, ...tail];
      const expectedGenerated = deltas.reduce((a, b) => a + b, 0) / 8;
      emit({ kind: "response_started", responseId: "response-1" });
      media.receive("MEDIA_XOFF");
      for (const n of deltas) {
        emit({
          kind: "audio_output",
          responseId: "response-1",
          itemId: "item-1",
          audio: new Uint8Array(n).fill(0x23),
        });
      }
      const before = route.fence.getPlaybackTiming("response-1")!;
      expect(before.generatedAudioMs).toBe(expectedGenerated);
      expect(before.queuedAudioMs).toBeLessThanOrEqual(budget);
      expect(before.sentAudioMs).toBe(0);
      if (budget === 40) expect(before.queuedAudioMs).toBe(40);
      media.receive("MEDIA_XON");
      const after = route.fence.getPlaybackTiming("response-1")!;
      const speechFrames = media.sent
        .slice(start)
        .filter((x): x is Uint8Array => typeof x !== "string" && x.includes(0x23));
      const frames = speechFrames.reduce((a, b) => a + b.length, 0) / 160;
      expect(after.generatedAudioMs).toBe(expectedGenerated);
      // Under the 10s budget, the 200-frame XOFF queue cap evicts older frames
      // and frees capacity, so the trailing 80B (10ms) half-frame is admitted
      // and stays in frameCarry after XON.
      expect(after.queuedAudioMs).toBe(budget === 40 ? 0 : 10);
      expect(after.confirmedAudioMs).toBeNull();
      expect(after.sentAudioMs).toBe(frames * 20);
      if (budget === 40) expect(after.sentAudioMs).toBe(40);
    },
  );

  it("never admits a trailing sub-frame piece after an earlier piece is rejected for partial remaining budget", async () => {
    const { media, route, emit } = await attachBoundRoute({
      maxBufferedAudioMs: 40,
    });
    const start = media.sent.length;
    emit({ kind: "response_started", responseId: "response-1" });
    media.receive("MEDIA_XOFF");
    // 240B = 30ms admitted (160B + 80B); completing the segment resets carry
    // alignment to 0 while leaving 30ms queued (10ms budget left).
    emit({
      kind: "audio_output",
      responseId: "response-1",
      itemId: "item-1",
      audio: new Uint8Array(240).fill(0x21),
    });
    emit({
      kind: "response_terminal",
      responseId: "response-1",
      status: "completed",
    });
    // Next response sends 240B, which splits into [160 (20ms), 80 (10ms)]:
    // 160B exceeds remaining 10ms budget; the 80B tail MUST NOT slip into
    // queued/sent, while generatedAudioMs includes all 30ms.
    emit({ kind: "response_started", responseId: "response-2" });
    emit({
      kind: "audio_output",
      responseId: "response-2",
      itemId: "item-2",
      audio: new Uint8Array(240).fill(0x22),
    });
    expect(route.fence.getPlaybackTiming("response-1")).toMatchObject({
      generatedAudioMs: 30,
      sentAudioMs: 0,
      queuedAudioMs: 30,
      confirmedAudioMs: null,
    });
    expect(route.fence.getPlaybackTiming("response-2")).toMatchObject({
      generatedAudioMs: 30,
      sentAudioMs: 0,
      queuedAudioMs: 0,
      confirmedAudioMs: null,
    });
    media.receive("MEDIA_XON");
    expect(route.fence.getPlaybackTiming("response-1")).toMatchObject({
      generatedAudioMs: 30,
      sentAudioMs: 30,
      queuedAudioMs: 0,
      confirmedAudioMs: null,
    });
    expect(route.fence.getPlaybackTiming("response-2")).toMatchObject({
      generatedAudioMs: 30,
      sentAudioMs: 0,
      queuedAudioMs: 0,
      confirmedAudioMs: null,
    });
    const leaked = media.sent
      .slice(start)
      .filter((x): x is Uint8Array => typeof x !== "string" && x.includes(0x22));
    expect(leaked).toEqual([]);
  });
});

describe("releasePlaybackFence revokes only abandoned playback reservations", () => {
  it.each([false, true] as const)(
    "restores reframing and paired idle clock on the same live leg (sentAudio=%s)",
    async (withAudio) => {
      const { gateway, media } = await pairedGateway();
      await gateway.activateAuthorizedRecording(sessionId, "consented");
      const captureId =
        gateway.controller.bookingPlaybackContext(sessionId)?.captureId;
      expect(captureId).toBeTruthy();

      const fence = gateway.capturePlaybackFence(sessionId);
      expect(gateway.getOutboundFrameLayout(sessionId)).toBeUndefined();
      media.sent.length = 0;

      if (withAudio) {
        gateway.sendAudio(sessionId, new Uint8Array(160).fill(0x12));
        vi.advanceTimersByTime(400);
        // Controlled readback sent audio with no STOP marker yet: idle clock stays suppressed.
        expect(
          media.sent.filter(
            (x): x is Uint8Array =>
              typeof x !== "string" && x.length === 160 && x[0] === 0xff,
          ),
        ).toEqual([]);
      }

      const beforeRelease = media.sent.length;
      gateway.releasePlaybackFence(sessionId, fence);

      expect(gateway.isRecordingNoticeCurrent(sessionId, fence)).toBe(false);
      await expect(
        gateway.awaitPlaybackBoundary(
          sessionId,
          fence,
          new AbortController().signal,
        ),
      ).rejects.toThrow("pbx_playback_fence_stale");
      expect(gateway.getOutboundFrameLayout(sessionId)).toEqual({
        frameSize: 160,
        pendingTailBytes: 0,
      });
      const controlFrames = media.sent
        .slice(beforeRelease)
        .filter((x): x is string => typeof x === "string");
      expect(controlFrames).toEqual([]);

      const idleMark = media.sent.length;
      vi.advanceTimersByTime(400);
      expectIdle(media.sent.slice(idleMark));

      const speech80Mark = media.sent.length;
      for (let i = 0; i < 4; i++) {
        gateway.sendAudio(sessionId, new Uint8Array(80).fill(0x23));
      }
      const speech80 = media.sent
        .slice(speech80Mark)
        .filter((x): x is Uint8Array => typeof x !== "string" && x[0] === 0x23);
      expect(speech80.map((frame) => frame.length)).toEqual([160, 160]);
      const post80IdleMark = media.sent.length;
      vi.advanceTimersByTime(400);
      expectIdle(media.sent.slice(post80IdleMark));

      const speech160Mark = media.sent.length;
      for (let i = 0; i < 2; i++) {
        gateway.sendAudio(sessionId, new Uint8Array(160).fill(0x24));
      }
      const speech160 = media.sent
        .slice(speech160Mark)
        .filter((x): x is Uint8Array => typeof x !== "string" && x[0] === 0x24);
      expect(speech160.map((frame) => frame.length)).toEqual([160, 160]);
      const post160IdleMark = media.sent.length;
      vi.advanceTimersByTime(400);
      expectIdle(media.sent.slice(post160IdleMark));

      expect(
        gateway.controller.bookingPlaybackContext(sessionId)?.captureId,
      ).toBe(captureId);
      expect(
        gateway.controller.isMediaConnectionCurrent(sessionId, "conn-1"),
      ).toBe(true);
    },
  );

  it("ignores late cleanup and forged fence copies without disturbing a newer readback", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");

    const fence1 = gateway.capturePlaybackFence(sessionId);
    const fence2 = gateway.capturePlaybackFence(sessionId);
    expect(gateway.isRecordingNoticeCurrent(sessionId, fence1)).toBe(false);
    expect(gateway.isRecordingNoticeCurrent(sessionId, fence2)).toBe(true);

    // Late release of superseded fence1 and forged shallow copy of fence2 are no-ops.
    gateway.releasePlaybackFence(sessionId, fence1);
    gateway.releasePlaybackFence(sessionId, { ...fence2 });
    expect(gateway.isRecordingNoticeCurrent(sessionId, fence2)).toBe(true);
    expect(gateway.getOutboundFrameLayout(sessionId)).toBeUndefined();

    media.sent.length = 0;
    gateway.sendAudio(sessionId, noticeAudio);
    const pending = gateway.awaitPlaybackBoundary(
      sessionId,
      fence2,
      new AbortController().signal,
    );
    const markerId = String(media.sent.at(-1)).split(" ")[1];
    media.receive(`MEDIA_BUFFERING_COMPLETED ${markerId}`);
    await expect(pending).resolves.toMatchObject({
      sessionId,
      connectionId: "conn-1",
      markerId,
    });

    // Late cleanup after completion must keep fence2 current and paired playout intact.
    gateway.releasePlaybackFence(sessionId, fence2);
    expect(gateway.isRecordingNoticeCurrent(sessionId, fence2)).toBe(true);
    expect(gateway.getOutboundFrameLayout(sessionId)).toEqual({
      frameSize: 160,
      pendingTailBytes: 0,
    });
    const idleMark = media.sent.length;
    vi.advanceTimersByTime(400);
    expectIdle(media.sent.slice(idleMark));
  });

  it("cannot resume AI playback under XOFF, human handoff, close, or leg invalidation", async () => {
    // Under MEDIA_XOFF
    const xoff = await pairedGateway();
    await xoff.gateway.activateAuthorizedRecording(sessionId, "consented");
    const xoffFence = xoff.gateway.capturePlaybackFence(sessionId);
    xoff.media.receive("MEDIA_XOFF");
    xoff.media.sent.length = 0;
    expect(() =>
      xoff.gateway.releasePlaybackFence(sessionId, xoffFence),
    ).not.toThrow();
    vi.advanceTimersByTime(400);
    expect(xoff.media.sent).toEqual([]);

    // During human handoff fence
    const handoff = await pairedGateway();
    await handoff.gateway.activateAuthorizedRecording(sessionId, "consented");
    const handoffFence = handoff.gateway.capturePlaybackFence(sessionId);
    expect(handoff.gateway.fencePendingHumanHandoff(sessionId)).toBe(true);
    handoff.media.sent.length = 0;
    expect(() =>
      handoff.gateway.releasePlaybackFence(sessionId, handoffFence),
    ).not.toThrow();
    expect(handoff.media.sent).toEqual([]);
    vi.advanceTimersByTime(400);
    expectIdle(handoff.media.sent);
    expect(handoff.media.sent).toHaveLength(20);
    expect(handoff.gateway.isRecordingNoticeCurrent(sessionId, handoffFence)).toBe(false);

    // After socket close
    const closed = await pairedGateway();
    await closed.gateway.activateAuthorizedRecording(sessionId, "consented");
    const closedFence = closed.gateway.capturePlaybackFence(sessionId);
    closed.media.emit("close");
    closed.media.sent.length = 0;
    expect(() =>
      closed.gateway.releasePlaybackFence(sessionId, closedFence),
    ).not.toThrow();
    expect(closed.media.sent).toEqual([]);

    // After leg invalidation (ChannelDestroyed)
    const destroyed = await pairedGateway();
    await destroyed.gateway.activateAuthorizedRecording(sessionId, "consented");
    const destroyedFence = destroyed.gateway.capturePlaybackFence(sessionId);
    await destroyed.gateway.controller.handleEvent({
      type: "ChannelDestroyed",
      application: carrier.application,
      channel: carrier.channel,
      cause: 16,
    });
    destroyed.media.sent.length = 0;
    expect(() =>
      destroyed.gateway.releasePlaybackFence(sessionId, destroyedFence),
    ).not.toThrow();
    vi.advanceTimersByTime(400);
    expect(destroyed.media.sent).toEqual([]);
  });
});

function createFakeReadbackDuplexSession(options: {
  onRequestResponse?: (emit: (event: NativeVoiceDuplexEvent) => void) => void;
}) {
  const listeners = new Set<(event: NativeVoiceDuplexEvent) => void>();
  let connected = false;
  let terminated = false;
  const emit = (event: NativeVoiceDuplexEvent) => {
    for (const listener of listeners) listener(event);
  };
  const session: NativeAudioDuplexSession = {
    candidateId: "fake-readback",
    supportsInputTranscript: false,
    connect: async () => {
      connected = true;
      emit({ kind: "session_ready", sessionId: "isolated-rb" });
    },
    reconnect: async () => undefined,
    sendAudioFrame: () => undefined,
    commitInput: () => undefined,
    clearInput: () => undefined,
    requestResponse: () => {
      options.onRequestResponse?.(emit);
    },
    appendApplicationEvent: () => undefined,
    cancelResponse: () => undefined,
    truncate: async (itemId, audioEndMs) => ({
      itemId,
      audioEndMs,
      truncatedAt: new Date(0).toISOString(),
      reason: "caller_barge_in",
    }),
    terminate: () => {
      terminated = true;
      connected = false;
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isConnected: () => connected,
    isTerminated: () => terminated,
  };
  return { session, emit };
}

function assertRecoveredReframingAndIdle(
  gateway: PbxGateway,
  media: Wire,
  captureId: string | undefined,
) {
  expect(gateway.controller.bookingPlaybackContext(sessionId)?.captureId).toBe(
    captureId,
  );
  expect(gateway.controller.isMediaConnectionCurrent(sessionId, "conn-1")).toBe(
    true,
  );
  expect(gateway.getOutboundFrameLayout(sessionId)).toEqual({
    frameSize: 160,
    pendingTailBytes: 0,
  });

  const speech80Mark = media.sent.length;
  for (let i = 0; i < 4; i++) {
    gateway.sendAudio(sessionId, new Uint8Array(80).fill(0x23));
  }
  const speech80 = media.sent
    .slice(speech80Mark)
    .filter((x): x is Uint8Array => typeof x !== "string" && x[0] === 0x23);
  expect(speech80.map((frame) => frame.length)).toEqual([160, 160]);
  const post80IdleMark = media.sent.length;
  vi.advanceTimersByTime(400);
  expectIdle(media.sent.slice(post80IdleMark));

  const speech160Mark = media.sent.length;
  for (let i = 0; i < 2; i++) {
    gateway.sendAudio(sessionId, new Uint8Array(160).fill(0x24));
  }
  const speech160 = media.sent
    .slice(speech160Mark)
    .filter((x): x is Uint8Array => typeof x !== "string" && x[0] === 0x24);
  expect(speech160.map((frame) => frame.length)).toEqual([160, 160]);
  const post160IdleMark = media.sent.length;
  vi.advanceTimersByTime(400);
  expectIdle(media.sent.slice(post160IdleMark));
}

describe("readback audio players release abandoned playback fences on failure or abort", () => {
  it.each(["empty", "failed", "cancelled", "error", "aborted"] as const)(
    "createNativeDuplexConfirmationReadbackAudioPlayer releases fence and recovers reframing/idle on %s",
    async (mode) => {
      const { gateway, media } = await pairedGateway();
      await gateway.activateAuthorizedRecording(sessionId, "consented");
      const captureId =
        gateway.controller.bookingPlaybackContext(sessionId)?.captureId;
      expect(captureId).toBeTruthy();

      const abortController = new AbortController();
      let emitRef: ((event: NativeVoiceDuplexEvent) => void) | undefined;
      const player = createNativeDuplexConfirmationReadbackAudioPlayer(
        gateway,
        () => {
          const fake = createFakeReadbackDuplexSession({
            onRequestResponse: (emit) => {
              emitRef = emit;
              if (mode === "empty") {
                emit({
                  kind: "response_terminal",
                  responseId: "resp-rb",
                  status: "completed",
                });
              } else if (mode === "failed") {
                emit({
                  kind: "response_terminal",
                  responseId: "resp-rb",
                  status: "failed",
                });
              } else if (mode === "cancelled") {
                emit({ kind: "cancelled", responseId: "resp-rb" });
              } else if (mode === "error") {
                emit({
                  kind: "error",
                  code: "provider_error",
                  message: "synthetic failure",
                });
              }
            },
          });
          return fake.session;
        },
      );

      media.sent.length = 0;
      const playPromise = player(
        {
          sessionId,
          confirmationId: `conf-${mode}`,
          text: "請確認行程摘要",
          result: {
            tool: "present_confirmation",
            outcome: "ok",
            data: {},
            correlation_ref: "exec-1",
          },
        },
        abortController.signal,
      );
      if (mode === "aborted") {
        await vi.waitFor(() => expect(emitRef).toBeDefined());
        abortController.abort();
      }

      await expect(playPromise).resolves.toBe(false);
      expect(
        media.sent.filter(
          (x): x is string =>
            typeof x === "string" &&
            (x.startsWith("START_MEDIA_BUFFERING") ||
              x.startsWith("STOP_MEDIA_BUFFERING")),
        ),
      ).toEqual([]);
      assertRecoveredReframingAndIdle(gateway, media, captureId);
    },
  );

  it("createNativeDuplexConfirmationReadbackAudioPlayer success control completes with matching STOP and recovers reframing/idle", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    const captureId =
      gateway.controller.bookingPlaybackContext(sessionId)?.captureId;
    expect(captureId).toBeTruthy();

    const player = createNativeDuplexConfirmationReadbackAudioPlayer(
      gateway,
      () =>
        createFakeReadbackDuplexSession({
          onRequestResponse: (emit) => {
            emit({
              kind: "audio_output",
              responseId: "resp-rb",
              itemId: "item-rb",
              outputIndex: 0,
              contentIndex: 0,
              sequence: 1,
              audio: new Uint8Array(160).fill(0x12),
            });
            emit({
              kind: "response_terminal",
              responseId: "resp-rb",
              status: "completed",
            });
          },
        }).session,
    );

    media.sent.length = 0;
    const playPromise = player(
      {
        sessionId,
        confirmationId: "conf-ok",
        text: "請確認行程摘要",
        result: {
          tool: "present_confirmation",
          outcome: "ok",
          data: {},
          correlation_ref: "exec-ok",
        },
      },
      new AbortController().signal,
    );
    let stop: string | undefined;
    await vi.waitFor(() => {
      stop = media.sent.find(
        (x): x is string =>
          typeof x === "string" && x.startsWith("STOP_MEDIA_BUFFERING "),
      );
      expect(stop).toBeDefined();
    });
    const markerId = stop!.split(" ")[1];
    media.receive(`MEDIA_BUFFERING_COMPLETED ${markerId}`);

    await expect(playPromise).resolves.toBe(true);
    assertRecoveredReframingAndIdle(gateway, media, captureId);
  });

  it("createNativeDuplexConfirmationReadbackAudioPlayer late cleanup does not disrupt a newer readback fence", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");
    const captureId =
      gateway.controller.bookingPlaybackContext(sessionId)?.captureId;
    expect(captureId).toBeTruthy();

    const emits: Array<(event: NativeVoiceDuplexEvent) => void> = [];
    const player = createNativeDuplexConfirmationReadbackAudioPlayer(
      gateway,
      () =>
        createFakeReadbackDuplexSession({
          onRequestResponse: (emit) => {
            emits.push(emit);
          },
        }).session,
    );

    media.sent.length = 0;
    const rb1 = player(
      {
        sessionId,
        confirmationId: "conf-1",
        text: "第一段摘要",
        result: {
          tool: "present_confirmation",
          outcome: "ok",
          data: {},
          correlation_ref: "exec-1",
        },
      },
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(emits.length).toBe(1));
    expect(gateway.getOutboundFrameLayout(sessionId)).toBeUndefined();

    // Second readback captures fence2, superseding fence1.
    const rb2 = player(
      {
        sessionId,
        confirmationId: "conf-2",
        text: "第二段摘要",
        result: {
          tool: "present_confirmation",
          outcome: "ok",
          data: {},
          correlation_ref: "exec-2",
        },
      },
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(emits.length).toBe(2));

    // Late failure of readback 1 calls releasePlaybackFence(sessionId, fence1);
    // fence2 must remain active and complete cleanly.
    emits[0]!({
      kind: "response_terminal",
      responseId: "resp-1",
      status: "failed",
    });
    await expect(rb1).resolves.toBe(false);
    expect(gateway.getOutboundFrameLayout(sessionId)).toBeUndefined();

    emits[1]!({
      kind: "audio_output",
      responseId: "resp-2",
      itemId: "item-2",
      outputIndex: 0,
      contentIndex: 0,
      sequence: 1,
      audio: new Uint8Array(160).fill(0x13),
    });
    emits[1]!({
      kind: "response_terminal",
      responseId: "resp-2",
      status: "completed",
    });
    let stop: string | undefined;
    await vi.waitFor(() => {
      stop = media.sent.find(
        (x): x is string =>
          typeof x === "string" && x.startsWith("STOP_MEDIA_BUFFERING "),
      );
      expect(stop).toBeDefined();
    });
    media.receive(`MEDIA_BUFFERING_COMPLETED ${stop!.split(" ")[1]}`);
    await expect(rb2).resolves.toBe(true);
    assertRecoveredReframingAndIdle(gateway, media, captureId);
  });

  it("createPbxConfirmationReadbackAudioPlayer releases fence on mid-send abort and boundary abort, and preserves a newer fence on late cleanup", async () => {
    const wav = makeValidAsteriskWav(160);

    // Mid-send abort (socket enters XOFF after frame 1, holding frame 2 queued).
    {
      const twoFrameWav = makeValidAsteriskWav(320);
      const { gateway, media } = await pairedGateway();
      await gateway.activateAuthorizedRecording(sessionId, "consented");
      const captureId =
        gateway.controller.bookingPlaybackContext(sessionId)?.captureId;
      const player = createPbxConfirmationReadbackAudioPlayer(
        gateway,
        async () => twoFrameWav,
      );
      const abort = new AbortController();
      media.sent.length = 0;

      const playing = player(
        {
          sessionId,
          confirmationId: "conf-wav-send-abort",
          text: "請確認行程摘要",
          result: {
            tool: "present_confirmation",
            outcome: "ok",
            data: {},
            correlation_ref: "exec-wav-1",
          },
        },
        abort.signal,
        () => {
          // Pause the leg after frame 1 so frame 2 waits in the queue mid-send.
          media.receive("MEDIA_XOFF");
          queueMicrotask(() => abort.abort());
        },
      );
      await expect(playing).resolves.toBe(false);
      media.receive("MEDIA_XON");
      expect(
        media.sent.filter(
          (x): x is string =>
            typeof x === "string" && x.startsWith("STOP_MEDIA_BUFFERING"),
        ),
      ).toEqual([]);
      assertRecoveredReframingAndIdle(gateway, media, captureId);
    }

    // Abort during awaitPlaybackBoundary.
    {
      const { gateway, media } = await pairedGateway();
      await gateway.activateAuthorizedRecording(sessionId, "consented");
      const captureId =
        gateway.controller.bookingPlaybackContext(sessionId)?.captureId;
      const player = createPbxConfirmationReadbackAudioPlayer(
        gateway,
        async () => wav,
      );
      const abort = new AbortController();
      media.sent.length = 0;

      const playing = player(
        {
          sessionId,
          confirmationId: "conf-wav-boundary-abort",
          text: "請確認行程摘要",
          result: {
            tool: "present_confirmation",
            outcome: "ok",
            data: {},
            correlation_ref: "exec-wav-2",
          },
        },
        abort.signal,
      );
      await vi.waitFor(() =>
        expect(
          media.sent.some(
            (x): x is string =>
              typeof x === "string" && x.startsWith("STOP_MEDIA_BUFFERING "),
          ),
        ).toBe(true),
      );
      abort.abort();
      await expect(playing).resolves.toBe(false);
      assertRecoveredReframingAndIdle(gateway, media, captureId);
    }

    // Newer fence survives late cleanup of superseded WAV readback.
    {
      const { gateway, media } = await pairedGateway();
      await gateway.activateAuthorizedRecording(sessionId, "consented");
      const captureId =
        gateway.controller.bookingPlaybackContext(sessionId)?.captureId;
      const heldPlayerGateway = {
        sendAudio: () => "queued" as const,
        capturePlaybackFence: (id: string) => gateway.capturePlaybackFence(id),
        releasePlaybackFence: (
          id: string,
          fence: ReturnType<PbxGateway["capturePlaybackFence"]>,
        ) => gateway.releasePlaybackFence(id, fence),
        awaitPlaybackBoundary: (
          id: string,
          fence: ReturnType<PbxGateway["capturePlaybackFence"]>,
          sig: AbortSignal,
        ) => gateway.awaitPlaybackBoundary(id, fence, sig),
        isRecordingNoticeCurrent: (
          id: string,
          fence: ReturnType<PbxGateway["capturePlaybackFence"]>,
        ) => gateway.isRecordingNoticeCurrent(id, fence),
      };
      const player = createPbxConfirmationReadbackAudioPlayer(
        heldPlayerGateway,
        async () => wav,
      );
      const abort1 = new AbortController();
      media.sent.length = 0;

      const rb1 = player(
        {
          sessionId,
          confirmationId: "conf-wav-old",
          text: "舊摘要",
          result: {
            tool: "present_confirmation",
            outcome: "ok",
            data: {},
            correlation_ref: "exec-wav-old",
          },
        },
        abort1.signal,
      );
      await vi.waitFor(() =>
        expect(gateway.getOutboundFrameLayout(sessionId)).toBeUndefined(),
      );

      const fence2 = gateway.capturePlaybackFence(sessionId);
      abort1.abort();
      await expect(rb1).resolves.toBe(false);
      expect(gateway.isRecordingNoticeCurrent(sessionId, fence2)).toBe(true);
      expect(gateway.getOutboundFrameLayout(sessionId)).toBeUndefined();

      media.sent.length = 0;
      gateway.sendAudio(sessionId, new Uint8Array(160).fill(0x16));
      const boundary = gateway.awaitPlaybackBoundary(
        sessionId,
        fence2,
        new AbortController().signal,
      );
      const markerId = String(media.sent.at(-1)).split(" ")[1];
      media.receive(`MEDIA_BUFFERING_COMPLETED ${markerId}`);
      await expect(boundary).resolves.toMatchObject({
        sessionId,
        connectionId: "conn-1",
        markerId,
      });
      assertRecoveredReframingAndIdle(gateway, media, captureId);
    }
  });
});

describe("releasePlaybackFence discards queued frames owned by the released fence only", () => {
  it("drops queued frame 501 once on release, keeps other segments, and preserves physical flush failure reporting", () => {
    const media = new Wire();
    let failFlush = false;
    const origSend = media.send.bind(media);
    media.send = (data: string | Uint8Array) => {
      media.sent.push(data);
      if (failFlush && data === "FLUSH_MEDIA") {
        throw new Error("simulated transport failure");
      }
      void origSend;
    };
    const socket = new ExternalMediaSocket(
      "conn-1",
      media,
      {
        handleExternalMediaTextFrame: (_cid, text) => {
          if (text.startsWith("MEDIA_START ")) {
            return {
              kind: "media_start",
              sessionId,
              optimalFrameSize: 160,
              format: "ulaw",
            };
          }
          if (text === "MEDIA_XOFF") return { kind: "xoff" };
          if (text === "MEDIA_XON") return { kind: "xon" };
          return { kind: "rejected", reason: "unexpected" };
        },
      },
      { isConnectionCurrent: () => true },
    );
    onTestFinished(() => socket.close());
    media.receive(
      `MEDIA_START connection_id:conn-1 channel:${external.name} channel_id:${external.id} format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false`,
    );
    socket.startPairedPlayout("ulaw", () => true);

    const fence1 = socket.capturePlaybackFence();
    const speechFrame = (marker: number) =>
      new Uint8Array(160).fill(marker).fill(0xaa, 0, 1);

    // Send until readbackMustWait() holds the next fenced frame in the queue.
    const queuedFrame = speechFrame(0x55);
    const queuedSent = vi.fn();
    const queuedDrop = vi.fn();
    let held = false;
    for (let i = 0; i < 600; i++) {
      const status = socket.sendAudio(
        i === 599 ? queuedFrame : speechFrame(0x11),
        i === 599 ? queuedSent : undefined,
        i === 599 ? queuedDrop : undefined,
        fence1,
      );
      if (status === "queued") {
        held = true;
        // Re-record callbacks on the first actually held frame.
        if (i !== 599) {
          const nextStatus = socket.sendAudio(
            queuedFrame,
            queuedSent,
            queuedDrop,
            fence1,
          );
          expect(nextStatus).toBe("queued");
        }
        break;
      }
    }
    expect(held).toBe(true);

    // Queue an untagged other-segment frame behind fence1's queued frame.
    const otherFrame = speechFrame(0x33);
    const otherSent = vi.fn();
    const otherDrop = vi.fn();
    expect(socket.sendAudio(otherFrame, otherSent, otherDrop)).toBe("queued");

    const mark = media.sent.length;
    socket.releasePlaybackFence(fence1);
    const afterRelease = media.sent.slice(mark);

    expect(queuedSent).not.toHaveBeenCalled();
    expect(queuedDrop).toHaveBeenCalledTimes(1);
    expect(otherSent).toHaveBeenCalledTimes(1);
    expect(otherDrop).not.toHaveBeenCalled();
    expect(
      afterRelease.some(
        (x) =>
          typeof x !== "string" &&
          x.byteLength === 160 &&
          Buffer.from(x).equals(queuedFrame),
      ),
    ).toBe(false);
    expect(
      afterRelease.some(
        (x) =>
          typeof x !== "string" &&
          x.byteLength === 160 &&
          Buffer.from(x).equals(otherFrame),
      ),
    ).toBe(true);
    expect(afterRelease).not.toContain("FLUSH_MEDIA");

    // Late write with released fence or forged copy is discarded once without touching wire.
    const lateMark = media.sent.length;
    const lateDrop = vi.fn();
    const forgedDrop = vi.fn();
    expect(socket.sendAudio(queuedFrame, vi.fn(), lateDrop, fence1)).toBe(
      "queued",
    );
    expect(
      socket.sendAudio(queuedFrame, vi.fn(), forgedDrop, { ...fence1 }),
    ).toBe("queued");
    expect(lateDrop).toHaveBeenCalledTimes(1);
    expect(forgedDrop).toHaveBeenCalledTimes(1);
    expect(media.sent.slice(lateMark)).toEqual([]);

    // Subsequent physical flush still sends FLUSH_MEDIA (and throws on failure)
    // without double-settling fence1's already-discarded frame.
    failFlush = true;
    const flushMark = media.sent.length;
    expect(() => socket.flush()).toThrow("simulated transport failure");
    expect(media.sent.slice(flushMark)).toContain("FLUSH_MEDIA");
    expect(queuedDrop).toHaveBeenCalledTimes(1);
  });

  it("discards fenced queued frames under MEDIA_XOFF without emitting wire frames and preserves untagged audio for MEDIA_XON", async () => {
    const { gateway, media } = await pairedGateway();
    await gateway.activateAuthorizedRecording(sessionId, "consented");

    const fence = gateway.capturePlaybackFence(sessionId);
    media.receive("MEDIA_XOFF");

    const fencedFrame = new Uint8Array(160).fill(0x44);
    const fencedSent = vi.fn();
    const fencedDrop = vi.fn();
    expect(
      gateway.sendAudio(sessionId, fencedFrame, fencedSent, fencedDrop, fence),
    ).toBe("queued");

    const otherFrame = new Uint8Array(160).fill(0x22);
    const otherSent = vi.fn();
    const otherDrop = vi.fn();
    expect(
      gateway.sendAudio(sessionId, otherFrame, otherSent, otherDrop),
    ).toBe("queued");

    media.sent.length = 0;
    // Note: MEDIA_XOFF already cleared playbackCapture, so releasePlaybackFence
    // must still evict fence's queued frame while emitting nothing under XOFF.
    gateway.releasePlaybackFence(sessionId, fence);
    expect(fencedSent).not.toHaveBeenCalled();
    expect(fencedDrop).toHaveBeenCalledTimes(1);
    expect(otherSent).not.toHaveBeenCalled();
    expect(otherDrop).not.toHaveBeenCalled();
    expect(media.sent).toEqual([]);

    media.receive("MEDIA_XON");
    expect(fencedSent).not.toHaveBeenCalled();
    expect(fencedDrop).toHaveBeenCalledTimes(1);
    expect(otherSent).toHaveBeenCalledTimes(1);
    expect(otherDrop).not.toHaveBeenCalled();
    const speech = media.sent.filter(
      (x): x is Uint8Array => typeof x !== "string" && x[0] !== 0xff,
    );
    expect(speech).toHaveLength(1);
    expect(Buffer.from(speech[0]!)).toEqual(Buffer.from(otherFrame));
  });

  it("preserves a newer fence's queued frames when late cleanup releases an older fence", () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "performance"],
    });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const media = new Wire();
    const socket = new ExternalMediaSocket(
      "conn-1",
      media,
      {
        handleExternalMediaTextFrame: (_cid, text) => {
          if (text.startsWith("MEDIA_START ")) {
            return {
              kind: "media_start",
              sessionId,
              optimalFrameSize: 160,
              format: "ulaw",
            };
          }
          if (text === "MEDIA_XOFF") return { kind: "xoff" };
          if (text === "MEDIA_XON") return { kind: "xon" };
          return { kind: "rejected", reason: "unexpected" };
        },
      },
      { isConnectionCurrent: () => true },
    );
    onTestFinished(() => socket.close());
    media.receive(
      `MEDIA_START connection_id:conn-1 channel:${external.name} channel_id:${external.id} format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false`,
    );

    const fence1 = socket.capturePlaybackFence();
    const fence2 = socket.capturePlaybackFence();
    const f2Frame = new Uint8Array(160).fill(0x66);
    const f2Sent = vi.fn();
    const f2Drop = vi.fn();

    // Fill until readbackMustWait() holds a frame owned by fence2.
    let held = false;
    for (let i = 0; i < 600; i++) {
      const status = socket.sendAudio(
        new Uint8Array(160).fill(0x11),
        undefined,
        undefined,
        fence2,
      );
      if (status === "queued") {
        held = true;
        break;
      }
    }
    expect(held).toBe(true);
    expect(socket.sendAudio(f2Frame, f2Sent, f2Drop, fence2)).toBe("queued");

    // Releasing superseded fence1 or a forged copy of fence2 must not touch fence2.
    socket.releasePlaybackFence(fence1);
    socket.releasePlaybackFence({ ...fence2 });
    expect(socket.isPlaybackFenceCurrent(fence2)).toBe(true);
    expect(f2Drop).not.toHaveBeenCalled();

    // Once the readback refill timer runs, fence2's queued frame transmits normally.
    vi.advanceTimersByTime(2_000);
    expect(f2Sent).toHaveBeenCalledTimes(1);
    expect(f2Drop).not.toHaveBeenCalled();
  });
});

class ReadbackFakeTransport implements NativeVoiceTransportLike {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;

  readyState: number = ReadbackFakeTransport.CONNECTING;
  readonly sent: Array<Uint8Array | string> = [];
  private readonly listeners: Record<
    string,
    Array<(event: NativeVoiceTransportEvent) => void>
  > = {};
  private readonly buffered: Record<string, NativeVoiceTransportEvent[]> = {};

  constructor(
    readonly url: string,
    readonly headers: Readonly<Record<string, string>>,
  ) {}

  send(data: Uint8Array | string): void {
    if (this.readyState !== ReadbackFakeTransport.OPEN) {
      throw new Error(
        `Cannot send: transport is not OPEN (readyState=${this.readyState}).`,
      );
    }
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === ReadbackFakeTransport.CLOSED) return;
    this.readyState = ReadbackFakeTransport.CLOSED;
    this.fire("close", {});
  }

  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: NativeVoiceTransportEvent) => void,
  ): void {
    (this.listeners[type] ??= []).push(listener);
    const queued = this.buffered[type];
    if (queued?.length) {
      this.buffered[type] = [];
      for (const event of queued) listener(event);
    }
  }

  open(): void {
    this.readyState = ReadbackFakeTransport.OPEN;
    this.fire("open", {});
  }

  serverEvent(event: OpenAiRealtimeGaServerEvent): void {
    this.fire("message", { data: JSON.stringify(event) });
  }

  fire(type: string, event: NativeVoiceTransportEvent): void {
    const list = this.listeners[type];
    if (list?.length) {
      for (const listener of list) listener(event);
    } else {
      (this.buffered[type] ??= []).push(event);
    }
  }

  sentClientEvents(): Array<Record<string, unknown>> {
    return this.sent.map((entry) =>
      JSON.parse(
        typeof entry === "string" ? entry : Buffer.from(entry).toString("utf8"),
      ),
    );
  }
}

describe("long confirmation readback barge-in sends zero stale queued bytes for both players", () => {
  const cases = (["duplex", "wav"] as const).flatMap((mode) =>
    (
      [
        [100, false, false],
        [600, true, false],
        [600, false, false],
        [1200, false, false],
        [600, false, true],
      ] as const
    ).map(([frameCount, xoff, failFlush]) => ({
      mode,
      frameCount,
      xoff,
      failFlush,
    })),
  );

  it.each(cases)(
    "mode=$mode frames=$frameCount xoff=$xoff failFlush=$failFlush",
    async ({ mode, frameCount, xoff, failFlush }) => {
      const waitFor = (ms: number) =>
        new Promise<void>((resolve) => setTimeout(resolve, ms));
      const until = async (predicate: () => boolean) => {
        for (let i = 0; i < 100 && !predicate(); i++) await waitFor(5);
        expect(predicate()).toBe(true);
      };

      const sentRecords: Array<{
        data: string | Uint8Array;
        aborted: boolean | undefined;
      }> = [];
      let readbackSignal: AbortSignal | undefined;
      let shouldFailFlush = false;
      const media = new Wire();
      media.send = (data: string | Uint8Array) => {
        sentRecords.push({ data, aborted: readbackSignal?.aborted });
        media.sent.push(data);
        if (shouldFailFlush && data === "FLUSH_MEDIA") {
          throw new Error("simulated transport failure");
        }
      };

      const gateway = setupGateway(
        media,
        async () => undefined,
        async () => ({ close: () => undefined }),
      );
      const transports: ReadbackFakeTransport[] = [];
      const createDuplexSession = (
        _sid: string,
        fence: VoiceMediaOutputFence,
      ) => {
        const transportFactory: NativeVoiceTransportFactory = (
          url,
          headers,
        ) => {
          const transport = new ReadbackFakeTransport(url, headers);
          transports.push(transport);
          return transport;
        };
        return new OpenAiRealtimeDuplexSession(
          transportFactory,
          "wss://api.openai.test/v1/realtime?model=test",
          "test-token",
          DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
          { fence },
        );
      };

      const acks: string[] = [];
      const voiceApiClient = {
        getSession: async () => ({ session: { ...scope, mode: "active" } }),
        issueCapability: async () => ({ token: "fixture" }),
        executeToolCall: async (
          _id: string,
          _token: string,
          req: { trustedContext: { executionRef: string } },
        ) => ({
          tool: "present_confirmation",
          outcome: "ok",
          data: {
            proposal_ref: "prop_wire_1",
            confirmation_id: "confirm-fixture",
            readback_playback_id: "rb1",
            authoritative_readback: "行程摘要",
            confirmation_state: "readback_playing",
          },
          correlation_ref: req.trustedContext.executionRef,
        }),
        markConfirmationReadbackCompleted: async (
          id: string,
          _token: string,
          confirmationId: string,
          input: Record<string, unknown>,
        ) => {
          acks.push(id);
          return { armed: true, confirmationId, ...input };
        },
      };

      const bytes = frameCount * 160;
      const wav = makeValidAsteriskWav(bytes);
      const frames = wavToMuLawCarrierFrames(wav)!;
      expect(frames.length).toBe(frameCount);

      const playAudio =
        mode === "duplex"
          ? createNativeDuplexConfirmationReadbackAudioPlayer(
              gateway,
              createDuplexSession,
            )
          : createPbxConfirmationReadbackAudioPlayer(
              gateway,
              async () => wav,
            );
      const play = createNativeConfirmationReadbackPlayer({
        voiceApiClient: voiceApiClient as never,
        playAudio,
      });
      const bridge = attachNativeVoiceCallBridge(gateway, {
        decision: { enabled: true, reason: "" },
        createDuplexSession,
        executeToolCall: createNativeToolCallExecutor(voiceApiClient as never),
        playConfirmationReadback: (id, result, signal, meta) => {
          readbackSignal = signal;
          return play(id, result, signal, meta);
        },
      });
      try {
        await gateway.controller.handleEvent({
          ...carrier,
          type: "StasisStart",
          args: ["100", "200"],
        });
        await gateway.controller.handleEvent({
          type: "StasisStart",
          application: carrier.application,
          args: [sessionId],
          channel: external,
        });
        media.receive(
          `MEDIA_START connection_id:conn-1 channel:${external.name} channel_id:${external.id} format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false`,
        );
        const provider = transports[0]!;
        provider.open();
        await Promise.resolve();
        provider.serverEvent({
          event_id: "evt-ready",
          type: "session.created",
          session: { type: "realtime", id: "simulated" },
        });
        await gateway.activateAuthorizedRecording(sessionId, "consented");
        expect(
          gateway.controller.bookingPlaybackContext(sessionId)?.captureId,
        ).toBeTruthy();

        const fence = gateway.capturePlaybackFence(sessionId);
        gateway.sendAudio(sessionId, noticeAudio);
        const pending = gateway.awaitPlaybackBoundary(
          sessionId,
          fence,
          new AbortController().signal,
        );
        const marker = String(sentRecords.at(-1)!.data).split(" ")[1];
        await waitFor(180);
        media.receive(`MEDIA_BUFFERING_COMPLETED ${marker}`);
        await pending;
        expect(gateway.isRecordingNoticeCurrent(sessionId, fence)).toBe(true);

        const start = sentRecords.length;
        const capture =
          gateway.controller.bookingPlaybackContext(sessionId)?.captureId;
        const done = (
          wire: ReadbackFakeTransport,
          id: string,
          status: "completed" | "failed" = "completed",
        ) =>
          wire.serverEvent({
            type: "response.done",
            event_id: `end-${id}`,
            response: { id, status, output: [] },
          });
        provider.serverEvent({
          event_id: "evt_resp_created_resp_call_1",
          type: "response.created",
          response: { id: "resp_call_1", status: "in_progress" },
        });
        provider.serverEvent({
          type: "response.function_call_arguments.done",
          event_id: "evt-present",
          response_id: "resp_call_1",
          item_id: "item_fc_1",
          output_index: 0,
          call_id: "call_present_1",
          name: "present_confirmation",
          arguments: JSON.stringify({ proposal_ref: "prop_wire_1" }),
        });
        done(provider, "resp_call_1");

        if (mode === "duplex") {
          await until(() => transports.length === 2);
          const isolated = transports[1]!;
          isolated.open();
          await Promise.resolve();
          isolated.serverEvent({
            event_id: "ready2",
            type: "session.created",
            session: { type: "realtime", id: "isolated" },
          });
          await until(() =>
            isolated.sentClientEvents().some((x) => x.type === "response.create"),
          );
          isolated.serverEvent({
            event_id: "evt_resp_created_resp_readback",
            type: "response.created",
            response: { id: "resp_readback", status: "in_progress" },
          });
          for (let i = 0; i < frames.length; i += 10) {
            isolated.serverEvent({
              event_id: `rb-delta-${i}`,
              type: "response.output_audio.delta",
              response_id: "resp_readback",
              item_id: "item-reading",
              output_index: 0,
              content_index: 0,
              delta: Buffer.concat(frames.slice(i, i + 10)).toString("base64"),
            });
          }
          done(isolated, "resp_readback");
        }

        const isSpeech = (x: { data: string | Uint8Array }) =>
          typeof x.data !== "string" && x.data.some((b) => b !== 0xff);
        const speech = () => sentRecords.slice(start).filter(isSpeech);
        await until(() => speech().length > 0);
        const before = speech().length;
        const stopped = sentRecords
          .slice(start)
          .some(
            (x) =>
              typeof x.data === "string" &&
              x.data.startsWith("STOP_MEDIA_BUFFERING "),
          );
        expect(stopped).toBe(before === frames.length);
        expect(
          speech().every(
            (x, i) => !x.aborted && Buffer.from(x.data).equals(frames[i]!),
          ),
        ).toBe(true);

        const routeFence = bridge.get(sessionId)?.fence;
        expect(routeFence).toBeDefined();
        const clearSpy = vi.spyOn(routeFence!, "localClear");

        if (xoff) media.receive("MEDIA_XOFF");
        const mark = sentRecords.length;
        shouldFailFlush = failFlush;
        media.receive(Uint8Array.from({ length: 160 }, (_, i) => (i % 2 ? 0 : 128)));
        if (xoff) media.receive("MEDIA_XON");
        await waitFor(60);

        const wire = sentRecords.slice(mark);
        const stale = wire.filter(isSpeech);
        const interrupted = provider
          .sentClientEvents()
          .some((x) => JSON.stringify(x).includes("confirmation_readback_interrupted"));

        expect(interrupted).toBe(true);
        expect(acks).toEqual([]);
        expect(stale).toEqual([]);
        expect(wire.filter((x) => x.aborted === true && isSpeech(x))).toEqual(
          [],
        );
        expect(wire.findIndex((x) => x.data === "FLUSH_MEDIA")).toBe(0);
        expect(gateway.getOutboundFrameLayout(sessionId)).toEqual({
          frameSize: 160,
          pendingTailBytes: 0,
        });
        expect(
          gateway.controller.bookingPlaybackContext(sessionId)?.captureId,
        ).toBe(capture);
        expect(clearSpy).toHaveBeenCalled();
        expect(clearSpy.mock.results[0]?.value.result).toBe(
          failFlush ? "unknown" : "cleared",
        );
        shouldFailFlush = false;
      } finally {
        bridge.close();
        gateway.stop();
      }
    },
  );
});
