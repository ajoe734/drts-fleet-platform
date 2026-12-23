import { describe, expect, it, vi } from "vitest";

import { validVoicePbxPilotConfig } from "../../../infra/gcp/voice-pbx/fixtures/valid-pilot-config";
import {
  planVoicePbxFailover,
  type VoicePbxFailoverNode,
} from "../../../infra/gcp/voice-pbx/lib";

import type { AriClient } from "../../../apps/voice-media-worker/src/pbx/ari-client";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type {
  PbxWebSocketEvent,
  PbxWebSocketLike,
} from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
import { MediaWorkerServer } from "../../../apps/voice-media-worker/src/server/media-worker-server";

type SocketEvent = Parameters<PbxWebSocketLike["addEventListener"]>[0];

function makeGateway(hasPendingPersistence = () => false, drainTimeoutMs?: number) {
  const listeners = new Map<SocketEvent, (event: PbxWebSocketEvent) => void>();
  const fire = (event: SocketEvent, data?: string) => listeners.get(event)?.({ data });
  const socket: PbxWebSocketLike = {
    close: vi.fn(() => fire("close")),
    send: vi.fn(),
    addEventListener: (event, handler) => { listeners.set(event, handler); },
  };
  const hangupChannel = vi.fn(async () => {});
  const unexpectedAriCall = async () => { throw new Error("Unexpected fixture ARI operation"); };
  const ari: AriClient = {
    hangupChannel,
    answerChannel: unexpectedAriCall,
    createBridge: unexpectedAriCall,
    addChannelToBridge: unexpectedAriCall,
    removeChannelFromBridge: unexpectedAriCall,
    destroyBridge: unexpectedAriCall,
    createExternalMediaChannel: unexpectedAriCall,
  };
  const admitCall = vi.fn(async () => { throw new Error("Unexpected admission"); });
  const gateway = new PbxGateway(
    {
      stasisAppName: "fixture-voice",
      carrierEndpointName: "fixture-carrier",
      negotiatedFormat: "ulaw",
      ariHttpBaseUrl: "http://fixture-pbx.invalid",
      ariWsBaseUrl: "ws://fixture-pbx.invalid",
      ariUsername: "fixture-user",
      ariPassword: "fixture-password",
    },
    ari,
    { admitCall },
    () => { throw new Error("Unexpected ExternalMedia attachment"); },
    () => socket,
  );
  const worker = new MediaWorkerServer({
    voiceRuntimeProductionCapable: true,
    internalKey: "fixture-worker-key",
    drainTimeoutMs,
    pbxStatus: () => {
      const status = gateway.status;
      return { ...status, pendingCarrierWork: status.pendingCarrierWork || hasPendingPersistence() };
    },
    drainPbx: async (timeoutMs) => {
      const timedOut = await gateway.drain(timeoutMs, hasPendingPersistence);
      gateway.stop();
      return timedOut;
    },
  });
  function request(url: string, method = "GET", key = "fixture-worker-key") {
    let body: Record<string, unknown> | undefined;
    let text: string | undefined;
    const headers = new Map<string, string>();
    const response = {
      statusCode: 0,
      setHeader(key: string, value: string) { headers.set(key.toLowerCase(), value); },
      end(payload: string) {
        if (headers.get("content-type")?.startsWith("text/plain")) text = payload;
        else body = JSON.parse(payload);
      },
    };
    worker.httpServer.emit(
      "request", { method, url, headers: { "x-drts-internal-key": key } }, response,
    );
    return { status: response.statusCode, body, text, headers };
  }
  return { fire, gateway, worker, request, admitCall, hangupChannel };
}

describe("UV-PBX-004: carrier readiness and drain", () => {
  it("reports liveness separately from ARI readiness and emits aggregate metrics on transport loss", () => {
    const { fire, gateway, request } = makeGateway();
    try {
      gateway.start();
      expect(request("/ready")).toMatchObject({
        status: 503, body: { reason: "pbx_event_stream_unavailable" },
      });
      fire("open");
      expect(request("/ready")).toMatchObject({ status: 200, body: { ready: true } });
      const exposition = request("/metrics/prometheus");
      expect(exposition.status).toBe(200);
      expect(exposition.headers.get("content-type")).toMatch(/^text\/plain; version=0\.0\.4/);
      expect(exposition.text).toBe(
        "# TYPE drts_voice_pbx_ari_connected gauge\ndrts_voice_pbx_ari_connected 1\n" +
        "# TYPE drts_voice_pbx_active_carrier_calls gauge\ndrts_voice_pbx_active_carrier_calls 0\n" +
        "# TYPE drts_voice_pbx_draining gauge\ndrts_voice_pbx_draining 0\n" +
        "# TYPE drts_voice_pbx_pending_carrier_work gauge\ndrts_voice_pbx_pending_carrier_work 0\n",
      );
      expect(request("/metrics").body?.pbx).toEqual({
        ariConnected: true, activeCarrierCalls: 0, draining: false, pendingCarrierWork: false,
      });

      fire("error");
      expect(request("/metrics/prometheus").text).toContain("drts_voice_pbx_ari_connected 0\n");
      expect(request("/health").status).toBe(200);
      expect(request("/ready").status).toBe(503);
      fire("open");
      expect(request("/ready").status).toBe(503);
      fire("close");
      fire("open");
      expect(request("/ready").status).toBe(503);
      expect(request("/metrics").body?.pbx).toMatchObject({ ariConnected: false });
      expect(JSON.stringify(request("/metrics").body)).not.toMatch(/fixture-(password|user|pbx)/);
    } finally {
      gateway.stop();
    }
  });

  it("applies the authenticated drain fence to incoming ARI carrier events", async () => {
    const { fire, gateway, worker, request, admitCall, hangupChannel } = makeGateway();
    gateway.start();
    fire("open");
    expect(request("/drain", "POST", "wrong-key").status).toBe(401);
    expect(request("/ready").status).toBe(200);
    expect(request("/drain", "POST").status).toBe(202);
    fire("message", JSON.stringify({
      type: "StasisStart",
      application: "fixture-voice",
      args: ["fixture-did"],
      channel: { id: "new-carrier", name: "PJSIP/fixture-carrier-new" },
    }));
    expect(request("/ready")).toMatchObject({ status: 503, body: { reason: "draining" } });
    expect(request("/metrics").body?.pbx).toMatchObject({ draining: true, activeCarrierCalls: 0 });
    expect(admitCall).not.toHaveBeenCalled();
    expect(hangupChannel).toHaveBeenCalledWith("new-carrier");
    await expect(worker.drain()).resolves.toMatchObject({ timedOut: false });
  });

  it("passes a new carrier event only to the ready secondary when primary drains", async () => {
    let primaryHasPendingWork = true;
    const primary = makeGateway(() => primaryHasPendingWork, 500);
    const secondary = makeGateway();
    const inbound = JSON.stringify({
      type: "StasisStart",
      application: "fixture-voice",
      args: ["fixture-did"],
      channel: { id: "secondary-new-call", name: "PJSIP/fixture-carrier-new" },
    });
    try {
      primary.gateway.start();
      secondary.gateway.start();
      primary.fire("open");
      expect(primary.request("/ready").status).toBe(200);
      expect(secondary.request("/ready").status).toBe(503);

      secondary.fire("open");
      expect(secondary.request("/ready").status).toBe(200);
      expect(primary.request("/drain", "POST").status).toBe(202);
      expect(primary.request("/ready").status).toBe(503);

      primary.fire("message", inbound);
      secondary.fire("message", inbound);

      expect(primary.admitCall).not.toHaveBeenCalled();
      expect(primary.hangupChannel).toHaveBeenCalledExactlyOnceWith("secondary-new-call");
      expect(secondary.admitCall).toHaveBeenCalledExactlyOnceWith({
        providerAccountId: "fixture-carrier",
        dnis: "fixture-did",
        providerCallId: "secondary-new-call",
      });
      // The fixture authority rejects admission without establishing live media.
      await vi.waitFor(() =>
        expect(secondary.hangupChannel).toHaveBeenCalledExactlyOnceWith("secondary-new-call"),
      );
      expect(secondary.request("/ready").status).toBe(200);
      primaryHasPendingWork = false;
      await expect(primary.worker.drain()).resolves.toMatchObject({ timedOut: false });
    } finally {
      primaryHasPendingWork = false;
      primary.gateway.stop();
      secondary.gateway.stop();
    }
  });

  it("recovers ARI readiness with bounded reconnect backoff, isolates stale sockets, and cancels scheduling on stop()", () => {
    vi.useFakeTimers();
    type SyntheticSocket = PbxWebSocketLike & {
      closed: boolean;
      fire: (event: SocketEvent, data?: string | Uint8Array) => void;
    };
    const ariSockets: SyntheticSocket[] = [];
    const makeSocket = (): SyntheticSocket => {
      const listeners = new Map<SocketEvent, ((event: PbxWebSocketEvent) => void)[]>();
      const socket: SyntheticSocket = {
        closed: false,
        send: vi.fn(),
        close: vi.fn(() => {
          if (socket.closed) return;
          socket.closed = true;
          socket.fire("close");
        }),
        addEventListener: (event, handler) => {
          const list = listeners.get(event) ?? [];
          list.push(handler);
          listeners.set(event, list);
        },
        fire: (event, data) => {
          for (const handler of [...(listeners.get(event) ?? [])]) {
            handler({ data });
          }
        },
      };
      return socket;
    };

    const unexpectedAriCall = async () => { throw new Error("Unexpected fixture ARI operation"); };
    const ari: AriClient = {
      hangupChannel: vi.fn(async () => {}),
      answerChannel: unexpectedAriCall,
      createBridge: unexpectedAriCall,
      addChannelToBridge: unexpectedAriCall,
      removeChannelFromBridge: unexpectedAriCall,
      destroyBridge: unexpectedAriCall,
      createExternalMediaChannel: unexpectedAriCall,
    };
    const gateway = new PbxGateway(
      {
        stasisAppName: "fixture-voice",
        carrierEndpointName: "fixture-carrier",
        negotiatedFormat: "ulaw",
        ariHttpBaseUrl: "http://fixture-pbx.invalid",
        ariWsBaseUrl: "ws://fixture-pbx.invalid",
        ariUsername: "fixture-user",
        ariPassword: "fixture-password",
      },
      ari,
      { admitCall: vi.fn(async () => { throw new Error("Unexpected admission"); }) },
      () => { throw new Error("Unexpected ExternalMedia attachment"); },
      () => {
        const socket = makeSocket();
        ariSockets.push(socket);
        return socket;
      },
    );
    const worker = new MediaWorkerServer({
      voiceRuntimeProductionCapable: true,
      internalKey: "fixture-worker-key",
      pbxStatus: () => gateway.status,
    });
    function request(url: string) {
      let body: Record<string, unknown> | undefined;
      const response = {
        statusCode: 0,
        setHeader() {},
        end(payload: string) { body = JSON.parse(payload); },
      };
      worker.httpServer.emit(
        "request", { method: "GET", url, headers: { "x-drts-internal-key": "fixture-worker-key" } }, response,
      );
      return { status: response.statusCode, body };
    }

    try {
      gateway.start();
      gateway.start();
      expect(ariSockets).toHaveLength(1);
      expect(request("/ready")).toMatchObject({ status: 503, body: { reason: "pbx_event_stream_unavailable" } });

      ariSockets[0]!.fire("open");
      expect(request("/ready")).toMatchObject({ status: 200, body: { ready: true } });

      // Transient transport error withdraws readiness immediately and schedules reconnect.
      ariSockets[0]!.fire("error");
      expect(request("/health").status).toBe(200);
      expect(request("/ready")).toMatchObject({ status: 503, body: { reason: "pbx_event_stream_unavailable" } });
      // Stale socket open/close must not restore readiness or spawn extra sockets.
      ariSockets[0]!.fire("open");
      ariSockets[0]!.fire("close");
      expect(request("/ready").status).toBe(503);
      expect(ariSockets).toHaveLength(1);

      vi.advanceTimersByTime(249);
      expect(ariSockets).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(ariSockets).toHaveLength(2);
      expect(request("/ready").status).toBe(503);

      // Failed reconnect before open doubles wait to 500ms.
      ariSockets[1]!.fire("close");
      vi.advanceTimersByTime(499);
      expect(ariSockets).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(ariSockets).toHaveLength(3);

      // Opening the replacement socket restores readiness and resets backoff to 250ms.
      ariSockets[2]!.fire("open");
      expect(request("/ready")).toMatchObject({ status: 200, body: { ready: true } });
      expect(request("/metrics").body?.pbx).toMatchObject({ ariConnected: true });

      // Late stale socket events cannot revoke readiness on the active replacement socket.
      ariSockets[0]!.fire("error");
      ariSockets[1]!.fire("close");
      expect(request("/ready")).toMatchObject({ status: 200, body: { ready: true } });

      // Subsequent close after a healthy open starts back at 250ms (reset verified).
      ariSockets[2]!.fire("close");
      expect(request("/ready").status).toBe(503);
      vi.advanceTimersByTime(249);
      expect(ariSockets).toHaveLength(3);
      vi.advanceTimersByTime(1);
      expect(ariSockets).toHaveLength(4);

      // stop() cancels pending reconnect timers and keeps readiness false permanently.
      ariSockets[3]!.fire("close");
      gateway.stop();
      vi.advanceTimersByTime(60_000);
      expect(ariSockets).toHaveLength(4);
      expect(request("/ready").status).toBe(503);
      expect(JSON.stringify(request("/metrics").body)).not.toMatch(/fixture-(password|user|pbx)/);
    } finally {
      gateway.stop();
      vi.useRealTimers();
    }
  });

  it("keeps active calls, ExternalMedia audio, and attached recordings intact across ARI reconnect without fabricating events", async () => {
    vi.useFakeTimers();
    type SyntheticSocket = PbxWebSocketLike & {
      closed: boolean;
      sent: (string | Uint8Array)[];
      fire: (event: SocketEvent, data?: string | Uint8Array) => void;
    };
    const ariSockets: SyntheticSocket[] = [];
    const mediaSockets: SyntheticSocket[] = [];
    const makeSocket = (): SyntheticSocket => {
      const listeners = new Map<SocketEvent, ((event: PbxWebSocketEvent) => void)[]>();
      const socket: SyntheticSocket = {
        closed: false,
        sent: [],
        send: vi.fn((payload) => { socket.sent.push(payload); }),
        close: vi.fn(() => {
          if (socket.closed) return;
          socket.closed = true;
          socket.fire("close");
        }),
        addEventListener: (event, handler) => {
          const list = listeners.get(event) ?? [];
          list.push(handler);
          listeners.set(event, list);
        },
        fire: (event, data) => {
          for (const handler of [...(listeners.get(event) ?? [])]) {
            handler({ data });
          }
        },
      };
      return socket;
    };

    const hangupChannel = vi.fn(async () => {});
    const stopRecording = vi.fn(async () => {});
    const recordingClose = vi.fn();
    let externalMediaChannelId = "em-1";
    const ari: AriClient = {
      answerChannel: vi.fn(async () => {}),
      hangupChannel,
      createBridge: vi.fn(async (id) => ({ id })),
      addChannelToBridge: vi.fn(async () => {}),
      removeChannelFromBridge: vi.fn(async () => {}),
      destroyBridge: vi.fn(async () => {}),
      createExternalMediaChannel: vi.fn(async (params) => {
        externalMediaChannelId = params.channelId ?? "em-1";
        return {
          id: externalMediaChannelId,
          name: "WebSocket/conn-em-1/1",
          channelvars: { MEDIA_WEBSOCKET_CONNECTION_ID: "conn-em-1" },
        };
      }),
      createSnoopChannel: vi.fn(async (params) => ({
        id: params.snoopId,
        name: `Snoop/${params.snoopId}`,
      })),
      recordChannel: vi.fn(async (_channelId, params) => ({ name: params.name })),
      stopRecording,
    };

    const gateway = new PbxGateway(
      {
        stasisAppName: "fixture-voice",
        carrierEndpointName: "fixture-carrier",
        negotiatedFormat: "ulaw",
        ariHttpBaseUrl: "http://fixture-pbx.invalid",
        ariWsBaseUrl: "ws://fixture-pbx.invalid",
        ariUsername: "fixture-user",
        ariPassword: "fixture-password",
      },
      ari,
      {
        admitCall: vi.fn(async () => ({
          sessionId: "session-live-1",
          carrierLegId: "leg-live-1",
          callAuthorityToken: "fixture-token-1",
          recordingEligible: true,
          lineCapability: {
            token: "fixture-line-capability-token",
            tokenType: "Bearer" as const,
            expiresIn: 120,
            claims: {
              iss: "fixture-issuer",
              aud: "voice-tool-gateway" as const,
              exp: 2100000000,
              iat: 1700000000,
              servicePrincipalId: "fixture-admitter",
              voiceSessionId: "session-live-1",
              resourceScopeId: "22222222-2222-4222-8222-222222222222",
              routeProfileVersion: 1,
              leaseEpoch: 0,
              scopes: ["session_execute" as const],
            },
          },
        })),
      },
      () => {
        const socket = makeSocket();
        mediaSockets.push(socket);
        return socket;
      },
      () => {
        const socket = makeSocket();
        ariSockets.push(socket);
        return socket;
      },
      async () => ({ close: recordingClose }),
    );

    const callEnded = vi.fn();
    const callRejected = vi.fn();
    const recordingCallEnded = vi.fn();
    const recordingArmed = vi.fn();
    const recordingSegmentReady = vi.fn();
    const recordingSegmentFailed = vi.fn();
    const mediaClosed = vi.fn();
    const audioInbound = vi.fn();
    gateway.on("call.ended", callEnded);
    gateway.on("call.rejected", callRejected);
    gateway.on("call.recording_call_ended", recordingCallEnded);
    gateway.on("call.recording_armed", recordingArmed);
    gateway.on("call.recording_segment_ready", recordingSegmentReady);
    gateway.on("call.recording_segment_failed", recordingSegmentFailed);
    gateway.on("media.closed", mediaClosed);
    gateway.on("audio.inbound", audioInbound);

    try {
      gateway.start();
      ariSockets[0]!.fire("open");

      // Admit a real carrier call and attach ExternalMedia + authorized directional recording.
      ariSockets[0]!.fire(
        "message",
        JSON.stringify({
          type: "StasisStart",
          application: "fixture-voice",
          args: ["fixture-did"],
          channel: { id: "chan-live-1", name: "PJSIP/fixture-carrier-live-1" },
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(mediaSockets).toHaveLength(1);
      ariSockets[0]!.fire(
        "message",
        JSON.stringify({
          type: "StasisStart",
          application: "fixture-voice",
          args: ["session-live-1"],
          channel: { id: externalMediaChannelId, name: "WebSocket/conn-em-1/1" },
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      mediaSockets[0]!.fire(
        "message",
        "MEDIA_START connection_id:conn-em-1 channel:WebSocket/conn-em-1/1 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
      );
      await vi.advanceTimersByTimeAsync(0);
      await gateway.activateAuthorizedRecording("session-live-1", "fixture-token-1");
      expect(recordingArmed).toHaveBeenCalledTimes(2);
      expect(gateway.status).toMatchObject({
        ariConnected: true,
        activeCarrierCalls: 1,
        pendingCarrierWork: true,
      });

      // Transient ARI disconnect occurs mid-call: call, media socket, and recording MUST stay alive.
      ariSockets[0]!.fire("error");
      expect(gateway.status).toMatchObject({
        ariConnected: false,
        activeCarrierCalls: 1,
        pendingCarrierWork: true,
      });
      expect(callEnded).not.toHaveBeenCalled();
      expect(callRejected).not.toHaveBeenCalled();
      expect(recordingCallEnded).not.toHaveBeenCalled();
      expect(recordingSegmentReady).not.toHaveBeenCalled();
      expect(recordingSegmentFailed).not.toHaveBeenCalled();
      expect(mediaClosed).not.toHaveBeenCalled();
      expect(recordingClose).not.toHaveBeenCalled();
      expect(stopRecording).not.toHaveBeenCalled();
      expect(hangupChannel).not.toHaveBeenCalled();
      expect(mediaSockets[0]!.closed).toBe(false);

      // Bidirectional ExternalMedia audio keeps flowing while ARI is reconnecting.
      const midOutageOutbound = new Uint8Array([1, 2, 3]);
      gateway.sendAudio("session-live-1", midOutageOutbound);
      expect(mediaSockets[0]!.sent).toContainEqual(midOutageOutbound);
      const midOutageInbound = new Uint8Array([4, 5, 6]);
      mediaSockets[0]!.fire("message", midOutageInbound);
      expect(audioInbound).toHaveBeenCalledWith({
        sessionId: "session-live-1",
        chunk: midOutageInbound,
      });

      // Reconnect succeeds after 250ms without fabricating any ARI hangup/recording events.
      await vi.advanceTimersByTimeAsync(250);
      expect(ariSockets).toHaveLength(2);
      ariSockets[1]!.fire("open");
      expect(gateway.status).toMatchObject({
        ariConnected: true,
        activeCarrierCalls: 1,
        pendingCarrierWork: true,
      });
      expect(callEnded).not.toHaveBeenCalled();
      expect(recordingCallEnded).not.toHaveBeenCalled();
      expect(recordingClose).not.toHaveBeenCalled();

      // A late StasisEnd injected on the retired socket is ignored.
      ariSockets[0]!.fire(
        "message",
        JSON.stringify({
          type: "StasisEnd",
          application: "fixture-voice",
          channel: { id: "chan-live-1", name: "PJSIP/fixture-carrier-live-1" },
          timestamp: "2026-12-03T16:20:00.000+0000",
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(callEnded).not.toHaveBeenCalled();
      expect(gateway.status.activeCarrierCalls).toBe(1);

      // Only a real StasisEnd delivered by the active replacement ARI socket ends the call.
      ariSockets[1]!.fire(
        "message",
        JSON.stringify({
          type: "StasisEnd",
          application: "fixture-voice",
          channel: { id: "chan-live-1", name: "PJSIP/fixture-carrier-live-1" },
          timestamp: "2026-12-03T16:21:00.000+0000",
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(callEnded).toHaveBeenCalledOnce();
      expect(recordingCallEnded).toHaveBeenCalledWith({
        sessionId: "session-live-1",
        endedAt: "2026-12-03T16:21:00.000Z",
      });
      expect(stopRecording).toHaveBeenCalledTimes(2);
      expect(recordingClose).not.toHaveBeenCalled();
      expect(gateway.status.activeCarrierCalls).toBe(0);
      // Recording attachment closes only after StasisCallController's real post-StasisEnd drain grace window.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(recordingClose).toHaveBeenCalledOnce();
    } finally {
      gateway.stop();
      vi.useRealTimers();
    }
  });

  it("reports a bounded carrier timeout once when authorized recording work cannot settle", async () => {
    const report = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { fire, gateway, worker, request } = makeGateway(() => true, 30);
    try {
      gateway.start();
      fire("open");
      expect(request("/drain", "POST").status).toBe(202);
      expect(request("/drain", "POST").status).toBe(202);
      expect(request("/metrics").body?.pbx).toMatchObject({ draining: true, pendingCarrierWork: true });
      expect(request("/metrics/prometheus").text).toContain("drts_voice_pbx_pending_carrier_work 1\n");
      await expect(worker.drain()).resolves.toMatchObject({ timedOut: true });
      expect(report).toHaveBeenCalledExactlyOnceWith(
        "[voice-media-worker] Graceful drain reached its deadline",
        { mediaTimedOut: false, pbxTimedOut: true },
      );
      expect(gateway.status.ariConnected).toBe(false);
    } finally {
      gateway.stop();
      report.mockRestore();
    }
  });
});


describe("UV-PBX-004: offline failover plan", () => {
  function nodes() {
    const primary: VoicePbxFailoverNode = {
      config: structuredClone(validVoicePbxPilotConfig),
      gatewayImage: `registry.invalid/voice-gateway@sha256:${"a".repeat(64)}`,
      rollbackImage: `registry.invalid/voice-gateway@sha256:${"b".repeat(64)}`,
    };
    const secondary = structuredClone(primary);
    secondary.config.gce.zone = "us-central1-b";
    secondary.config.gce.instanceName = "drts-voice-pbx-test-02";
    secondary.config.gce.staticIpName = "drts-voice-pbx-test-ip-02";
    secondary.config.gce.staticIpAddress = "192.0.2.11";
    secondary.config.gce.dnsRecordName = "voice-pbx-secondary.internal.example.com.";
    secondary.config.carrier.externalSignalingAddress = "192.0.2.11";
    secondary.config.carrier.externalMediaAddress = "192.0.2.11";
    return { primary, secondary };
  }

  it("produces two independent targets with pinned rollback images and no credentials", () => {
    const { primary, secondary } = nodes();
    const plan = planVoicePbxFailover(primary, secondary);
    expect(plan).toMatchObject({
      ok: true,
      primary: { zone: "us-central1-a", sipAddress: "192.0.2.10", rollbackImage: primary.rollbackImage },
      secondary: { zone: "us-central1-b", sipAddress: "192.0.2.11", rollbackImage: secondary.rollbackImage },
    });
    expect(JSON.stringify(plan)).not.toMatch(/secret|password|registerUsername/i);
  });

  it("rejects a same-zone or shared-address target, mismatched media, and mutable rollback", () => {
    const { primary, secondary } = nodes();
    secondary.config.gce.zone = primary.config.gce.zone;
    secondary.config.gce.staticIpName = primary.config.gce.staticIpName;
    secondary.config.carrier.externalMediaAddress = primary.config.carrier.externalMediaAddress;
    secondary.config.carrier.ptimeMs = 30;
    secondary.rollbackImage = "registry.invalid/voice-gateway:latest";
    expect(planVoicePbxFailover(primary, secondary)).toMatchObject({
      ok: false,
      errors: expect.arrayContaining([
        expect.stringContaining("different instance and zone"),
        expect.stringContaining("distinct static address and DNS"),
        expect.stringContaining("signaling or media address"),
        expect.stringContaining("ptime and DTMF must match"),
        expect.stringContaining("pinned by sha256 digest"),
      ]),
    });
  });

  it("allows an IP-only pair and rejects a shared DNS resource", () => {
    const { primary, secondary } = nodes();
    primary.config.gce.dnsRecordName = "pbx-shared.internal.example.com.";
    secondary.config.gce.dnsRecordName = "pbx-shared.internal.example.com.";
    expect(planVoicePbxFailover(primary, secondary)).toMatchObject({
      ok: false,
      errors: expect.arrayContaining([expect.stringContaining("distinct static address and DNS")]),
    });
    delete primary.config.gce.dnsRecordName;
    delete secondary.config.gce.dnsRecordName;
    delete primary.config.gce.dnsManagedZone;
    delete secondary.config.gce.dnsManagedZone;
    expect(planVoicePbxFailover(primary, secondary).ok).toBe(true);
  });
});
