import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { composeNativeVoiceDuplexSessionFactory } from "../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition";
import { MEDIA_WEBSOCKET_CONNECTION_ID_VAR } from "../../../apps/voice-media-worker/src/pbx/external-media-protocol";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type { PbxWebSocketEvent } from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
import { createNativeToolCallExecutor } from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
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
  readonly close = vi.fn();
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
function setupGateway(media: Wire) {
  const gateway: PbxGateway = new PbxGateway(
    {
      stasisAppName: carrier.application,
      carrierEndpointName: "carrier-trunk",
      negotiatedFormat: "ulaw",
      ariHttpBaseUrl: "https://pbx.invalid",
      ariWsBaseUrl: "wss://pbx.invalid",
      ariUsername: "fixture",
      ariPassword: "fixture",
    },
    {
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
