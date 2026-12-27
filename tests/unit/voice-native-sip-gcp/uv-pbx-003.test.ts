import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
  HandoffAudioCoordinator,
  type BridgeCallResult,
} from "../../../apps/voice-media-worker/src/handoff/handoff-audio-coordinator";
import {
  attachPbxHandoffWorker,
  type PbxHandoffCallbackPort,
} from "../../../apps/voice-media-worker/src/handoff/pbx-handoff-worker";
import { VoiceMediaOutputFence } from "../../../apps/voice-media-worker/src/media/output-fence";
import { AriHttpClient } from "../../../apps/voice-media-worker/src/pbx/ari-http-client";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type { AriChannel } from "../../../apps/voice-media-worker/src/pbx/ari-events";
import type {
  PbxWebSocketEvent,
  PbxWebSocketLike,
} from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
import type { PbxCallAdmission } from "../../../apps/voice-media-worker/src/pbx/stasis-call-controller";
import {
  attachNativeVoiceCallBridge,
  createPbxNativeAttachGate,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

import { VoiceHandoffQueueRepository } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { CallcenterService } from "../../../apps/api/src/modules/callcenter/callcenter.service";
import { CallcenterController } from "../../../apps/api/src/modules/callcenter/callcenter.controller";
import { CallcenterRepository } from "../../../apps/api/src/modules/callcenter/callcenter.repository";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { renderVoicePbxPilot } from "../../../infra/gcp/voice-pbx/lib";
import { validVoicePbxPilotConfig } from "../../../infra/gcp/voice-pbx/fixtures/valid-pilot-config";

function call(scopeId = "fixture-call") {
  const fence = new VoiceMediaOutputFence({
    sessionId: scopeId,
    scopeId,
    sink: { clear: vi.fn(), write: vi.fn() },
    maxBufferedAudioMs: 200,
    initialOwner: "ai",
    initialPrincipalId: "ai-worker",
  });
  const coordinator = new HandoffAudioCoordinator(fence, "handoff-coordinator");
  const isolated = coordinator.isolateAiAudio(fence.issueAccess("ai-worker")!);
  expect(isolated.coordinatorAccess).not.toBeNull();
  return { coordinator, fence, access: isolated.coordinatorAccess! };
}

function pendingAnswer() {
  let resolve!: (result: BridgeCallResult) => void;
  const result = new Promise<BridgeCallResult>((done) => {
    resolve = done;
  });
  return { result, resolve };
}

describe("UV-PBX-003 handoff audio ownership", () => {
  it.each([
    { accepted: true },
    { accepted: true, connected: false },
    { accepted: false, connected: true },
  ])(
    "retains coordinator ownership while the bridge is unconfirmed: %j",
    async (answer) => {
      const { coordinator, fence, access } = call();
      const result = await coordinator.bridgeToHuman(
        access,
        "agent",
        async () => answer,
      );
      expect(result).toMatchObject({
        status: "pending",
        error: "bridge_unconfirmed",
        humanAccess: null,
      });
      expect(fence.issueAccess("handoff-coordinator")?.owner).toBe("handoff");
      expect(fence.issueAccess("agent")).toBeNull();
    },
  );

  it("rejects a wrong call or a stale generation before any bridge side effect", async () => {
    const { coordinator, fence, access } = call();
    const otherCall = call();
    expect(otherCall.access).toEqual(access);
    const bridge = vi.fn(async () => ({ accepted: true, connected: true }));
    await expect(
      coordinator.bridgeToHuman(otherCall.access, "agent", bridge),
    ).resolves.toMatchObject({
      error: "coordinator_access_denied",
    });
    fence.localClear();
    await expect(
      coordinator.bridgeToHuman(access, "agent", bridge),
    ).resolves.toMatchObject({
      error: "coordinator_access_denied",
    });
    expect(bridge).not.toHaveBeenCalled();
  });

  it("handles a concurrent request and later replay without a second bridge call", async () => {
    const { coordinator, fence, access } = call();
    const answer = pendingAnswer();
    const bridge = vi.fn(() => answer.result);
    const attempt = coordinator.bridgeToHuman(access, "agent", bridge);
    await expect(
      coordinator.bridgeToHuman(access, "agent", bridge),
    ).resolves.toMatchObject({
      error: "bridge_in_progress",
    });
    answer.resolve({ accepted: true, connected: true });
    await expect(attempt).resolves.toMatchObject({
      status: "bridged",
      humanAccess: { owner: "human", principalId: "agent" },
    });
    await expect(
      coordinator.bridgeToHuman(access, "agent", bridge),
    ).resolves.toMatchObject({
      error: "coordinator_access_denied",
    });
    expect(bridge).toHaveBeenCalledTimes(1);
    expect(coordinator.getBridgeState()).toBe("bridged");
    expect(fence.issueAccess("handoff-coordinator")).toBeNull();
  });

  it("does not grant the agent leg if Asterisk reports a drop during the live identity read", async () => {
    const f = await pbxWithAdmittedCall();
    const read = pendingAnswer();
    f.deferGetChannel(read.result.then(() => {}));
    try {
      const result = f.gateway.dialHumanHandoff(
        f.sessionId,
        AbortSignal.timeout(2_000),
      );
      await vi.waitFor(() => expect(f.originRequests).toHaveLength(1));
      f.agentAnswer();
      await vi.waitFor(() => expect(f.reads).toHaveLength(1));
      const agent = f.agentSnapshot();
      f.event({ type: "ChannelDestroyed", channel: agent, cause: 16 });
      read.resolve({ accepted: true });
      await expect(result).resolves.toEqual({ status: "agent_ended" });
      expect(f.hangups).toContain(`/ari/channels/${agent.id}`);
    } finally {
      read.resolve({ accepted: true });
      f.gateway.stop();
    }
  });

  it("retires late answers after a drop and permits an explicit new attempt", async () => {
    const { coordinator, fence, access } = call();
    const answer = pendingAnswer();
    const oldAttempt = coordinator.bridgeToHuman(
      access,
      "agent-old",
      () => answer.result,
    );

    expect(coordinator.handleDrop(true, "callee_hangup").redispatchable).toBe(
      true,
    );
    const newAnswer = pendingAnswer();
    const retry = coordinator.bridgeToHuman(
      access,
      "agent-new",
      () => newAnswer.result,
    );
    answer.resolve({ accepted: true, connected: true });
    await expect(oldAttempt).resolves.toMatchObject({
      error: "bridge_attempt_retired",
    });
    expect(fence.issueAccess("agent-old")).toBeNull();

    newAnswer.resolve({ accepted: true, connected: true });
    await expect(retry).resolves.toMatchObject({
      status: "bridged",
      humanAccess: { owner: "human", principalId: "agent-new" },
    });
  });

  it("preserves the failed caller state when an answered event arrives after hangup", async () => {
    const { coordinator, fence, access } = call();
    const answer = pendingAnswer();
    const attempt = coordinator.bridgeToHuman(
      access,
      "agent",
      () => answer.result,
    );

    expect(coordinator.handleDrop(false, "caller_hangup").redispatchable).toBe(
      false,
    );
    answer.resolve({ accepted: true, connected: true });
    await expect(attempt).resolves.toMatchObject({
      error: "bridge_attempt_retired",
    });
    expect(coordinator.getBridgeState()).toBe("failed");
    expect(fence.issueAccess("agent")).toBeNull();
  });
});

type SocketEvent = Parameters<PbxWebSocketLike["addEventListener"]>[0];

function mockSocket() {
  const listeners = new Map<SocketEvent, (event: PbxWebSocketEvent) => void>();
  return {
    send: vi.fn(),
    close: vi.fn(),
    addEventListener(
      event: SocketEvent,
      listen: (event: PbxWebSocketEvent) => void,
    ) {
      listeners.set(event, listen);
    },
    open() {
      listeners.get("open")?.({});
    },
    receive(data: NonNullable<PbxWebSocketEvent["data"]>) {
      listeners.get("message")?.({ data });
    },
    disconnect() {
      listeners.get("close")?.({ code: 1006 });
    },
    fail() {
      listeners.get("error")?.({});
    },
  };
}

/** Every `AbortSignal.timeout` expires only when the test moves this clock. */
function controlDeadlines() {
  let now = 0;
  const pending = new Set<{ at: number; controller: AbortController }>();
  const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    pending.add({ at: now + ms, controller });
    return controller.signal;
  });
  return {
    advance(ms: number) {
      now += ms;
      for (const deadline of pending) {
        if (deadline.at > now) continue;
        pending.delete(deadline);
        deadline.controller.abort(new DOMException("expired", "TimeoutError"));
      }
    },
    restore: () => spy.mockRestore(),
  };
}

async function pbxWithAdmittedCall(
  handoffAgentEndpointName = "fixture-agent",
  pairedRecording = false,
  handoffOwnerVerifier?: Pick<VoiceApiClient, "verifyPbxHandoffOwner"> &
    Partial<Pick<VoiceApiClient, "reservePbxHandoff" | "completePbxHandoff">>,
  beforeCarrier?: (gateway: PbxGateway) => void,
  recovery?: {
    detached?: boolean;
    eventEntityId?: string;
    restartAtProbe?: number;
    startedAt?: string;
    nodeName?: string;
  },
) {
  const app = "fixture-voice";
  const entityId = "02:00:00:00:00:01";
  const startedAt = recovery?.startedAt ?? "2026-05-01T11:59:00.000Z";
  let instanceReads = 0;
  const sessionId = "fixture-admitted-call";
  const carrier = {
    id: "carrier-1",
    name: "PJSIP/fixture-trunk-00000001",
    creationtime: "2026-05-01T12:00:00Z",
  };
  const ariSocket = mockSocket();
  const mediaSocket = mockSocket();
  const relaySocket = mockSocket();
  const openedMedia: string[] = [];
  const hangups: string[] = [];
  const moves: Array<{ action: string; channel: string | null }> = [];
  const originRequests: URL[] = [];
  const dialRequests: URL[] = [];
  let stagedChannel = false;
  let rejectCreateReply = false;
  const clockRequests: URL[] = [];
  const reads: string[] = [];
  const readsAfterAgentHangup: string[] = [];
  let callerGone = false;
  const bridgeMembers = new Map<string, Set<string>>();
  const detachedChannelReplies = new Map<
    string,
    { status: number; state: string }
  >();
  const bridgeTypes = new Map<string, string>();
  let relay: AriChannel | undefined;
  let relayArgs: string[] = [];
  let extraBridgeMember = false;
  let agent: AriChannel | undefined;
  let currentAgent: AriChannel | undefined;
  let deferAllocation: Promise<void> | undefined;
  let deferOrigin: Promise<void> | undefined;
  let deferRead: Promise<void> | undefined;
  let deferAgentHangup: Promise<void> | undefined;
  let agentHangupFails = false;
  let deferRelayResponse: Promise<void> | undefined;
  let relaySocketError: Error | undefined;
  const agentSnapshot = () => {
    if (!agent) throw new Error("Fixture has no originated agent");
    return agent;
  };

  const ari = new AriHttpClient({
    baseUrl: "http://fixture.invalid",
    ariUsername: "fixture-user",
    ariPassword: "fixture-password",
    async fetchImpl(input, init) {
      const url = new URL(String(input));
      const path = url.pathname;
      const noContent = () => new Response(null, { status: 204 });
      if (init?.method === "GET" && path === "/ari/asterisk/info") {
        instanceReads++;
        const startup =
          recovery?.restartAtProbe !== undefined &&
          instanceReads >= recovery.restartAtProbe
            ? "2026-05-01T12:01:00.000Z"
            : startedAt;
        return Response.json({
          system: { entity_id: entityId },
          status: { startup_time: startup },
          ...(recovery?.nodeName
            ? { config: { name: recovery.nodeName } }
            : {}),
        });
      }
      if (
        init?.method === "POST" &&
        path === `/ari/channels/${carrier.id}/variable`
      ) {
        clockRequests.push(url);
        return noContent();
      }
      if (init?.method === "DELETE") {
        hangups.push(path);
        if (agent && path === `/ari/channels/${agent.id}`) {
          await deferAgentHangup;
          if (agentHangupFails) return new Response(null, { status: 503 });
          currentAgent = undefined;
        }
        return noContent();
      }
      if (path === "/ari/bridges") {
        const id = url.searchParams.get("bridgeId")!;
        bridgeMembers.set(id, new Set());
        bridgeTypes.set(id, url.searchParams.get("type")!);
        return Response.json({
          id,
          bridge_type: "mixing",
          technology: "softmix",
        });
      }
      if (path.includes("/addChannel") || path.includes("/removeChannel")) {
        const channel = url.searchParams.get("channel")!;
        const bridgeId = decodeURIComponent(path.split("/")[3]!);
        const members = bridgeMembers.get(bridgeId);
        moves.push({ action: path, channel });
        if (path.endsWith("/addChannel")) members?.add(channel);
        else members?.delete(channel);
        return noContent();
      }
      if (init?.method === "GET" && path.startsWith("/ari/bridges/")) {
        const id = decodeURIComponent(path.split("/").at(-1)!);
        const channels = [...(bridgeMembers.get(id) ?? [])];
        if (extraBridgeMember) channels.push("foreign-member");
        return Response.json({ id, bridge_type: "mixing", channels });
      }
      if (path.endsWith("/answer")) return noContent();
      if (path === "/ari/channels/externalMedia") {
        const data = url.searchParams.get("data");
        if (data?.startsWith("drts-agent-relay-")) {
          relayArgs = [data];
          relay = {
            id: url.searchParams.get("channelId")!,
            name: "WebSocket/agent-relay/2",
            creationtime: "2026-05-01T12:00:02Z",
            channelvars: { MEDIA_WEBSOCKET_CONNECTION_ID: "agent-relay" },
          };
          await deferRelayResponse;
          return Response.json(relay);
        }
        return Response.json({
          id: url.searchParams.get("channelId") ?? "media-1",
          name: "WebSocket/conn-1/1",
          channelvars: { MEDIA_WEBSOCKET_CONNECTION_ID: "conn-1" },
        });
      }
      if (init?.method === "POST" && path.endsWith("/dial")) {
        dialRequests.push(url);
        return noContent();
      }
      if (init?.method === "POST" && url.searchParams.has("endpoint")) {
        stagedChannel = path.endsWith("/create");
        originRequests.push(url);
        await deferAllocation;
        agent = {
          id: stagedChannel
            ? url.searchParams.get("channelId")!
            : decodeURIComponent(path.split("/").at(-1)!),
          creationtime: "2026-05-01T12:00:01Z",
          name: `${url.searchParams.get("endpoint")}-00000002`,
          state: "Down",
        };
        currentAgent = agent;
        if (stagedChannel)
          event({
            type: "StasisStart",
            channel: agent,
            args: ["drts-handoff", sessionId, agent.id],
          });
        await deferOrigin;
        return rejectCreateReply
          ? new Response(null, { status: 502 })
          : Response.json(agent);
      }
      if (
        init?.method === "GET" &&
        agent &&
        path === `/ari/channels/${agent.id}`
      ) {
        reads.push(agent.id);
        if (hangups.includes(path)) readsAfterAgentHangup.push(agent.id);
        await deferRead;
        return currentAgent
          ? Response.json(currentAgent)
          : new Response(null, { status: 404 });
      }
      if (
        init?.method === "GET" &&
        relay &&
        path === `/ari/channels/${relay.id}`
      )
        return Response.json(relay);
      if (init?.method === "GET" && path === `/ari/channels/${carrier.id}`)
        return callerGone
          ? new Response(null, { status: 404 })
          : Response.json({ ...carrier, state: "Up" });
      if (init?.method === "GET" && path.startsWith("/ari/channels/")) {
        const id = decodeURIComponent(path.split("/").at(-1)!);
        const offline = detachedChannelReplies.get(id);
        if (offline) {
          reads.push(id);
          return offline.status === 200
            ? Response.json({
                id,
                name: "PJSIP/assigned-agent-00000002",
                state: offline.state,
                creationtime: "2026-05-01T12:00:01Z",
              })
            : new Response(null, { status: offline.status });
        }
      }
      throw new Error(`Unexpected fixture request ${init?.method} ${path}`);
    },
  });
  const admitCall = vi.fn(
    async () =>
      ({
        sessionId,
        callAuthorityToken: "fixture-token",
        lineCapability: { token: "fixture-line" },
        recordingEligible: pairedRecording,
        carrierLegId: "fixture-durable-leg",
      }) as PbxCallAdmission,
  );
  const gateway = new PbxGateway(
    {
      stasisAppName: app,
      carrierEndpointName: "fixture-trunk",
      negotiatedFormat: "ulaw",
      handoffAgentEndpointName,
      pairedRecording,
      ...(recovery ? { recoverDetachedCarriers: true } : {}),
      ariHttpBaseUrl: "http://fixture.invalid",
      ariWsBaseUrl: "ws://fixture.invalid",
      ariUsername: "fixture-user",
      ariPassword: "fixture-password",
    },
    ari,
    { admitCall },
    (address) => {
      const path = new URL(address).pathname;
      openedMedia.push(path);
      if (path !== "/media/agent-relay") return mediaSocket;
      if (relaySocketError) throw relaySocketError;
      return relaySocket;
    },
    () => ariSocket,
    undefined,
    handoffOwnerVerifier,
  );
  gateway.start();
  ariSocket.open();
  beforeCarrier?.(gateway);

  function event(fields: Record<string, unknown>) {
    ariSocket.receive(JSON.stringify({ application: app, ...fields }));
  }
  function agentAnswer(fields: Record<string, unknown> = {}) {
    const observed = { ...agentSnapshot(), state: "Up" };
    currentAgent = observed;
    event({
      type: stagedChannel ? "ChannelStateChange" : "StasisStart",
      channel: observed,
      args: ["drts-handoff", sessionId, observed.id],
      ...fields,
    });
  }
  if (!recovery?.detached) {
    await gateway.controller.handleEvent({
      type: "StasisStart",
      application: app,
      channel: carrier,
      args: ["fixture-did"],
      ...(recovery ? { asterisk_id: recovery.eventEntityId ?? entityId } : {}),
    });
    await gateway.controller.handleEvent({
      type: "StasisStart",
      application: app,
      channel: { id: "media-1", name: "WebSocket/conn-1/1" },
      args: [sessionId],
    });
  }

  return {
    gateway,
    sessionId,
    carrier,
    admitCall,
    moves,
    originRequests,
    dialRequests,
    clockRequests,
    reads,
    readsAfterAgentHangup,
    hangups,
    bridgeMembers,
    bridgeTypes,
    mediaSocket,
    relaySocket,
    openedMedia,
    event,
    agentAnswer,
    agentSnapshot,
    setDetachedChannelReply(id: string, status: number, state = "Up") {
      detachedChannelReplies.set(id, { status, state });
    },
    loseCreateReply() {
      rejectCreateReply = true;
    },
    setCallerGone(gone: boolean) {
      callerGone = gone;
    },
    getInstanceReads() {
      return instanceReads;
    },
    endCarrier() {
      callerGone = true;
      event({ type: "StasisEnd", channel: carrier });
    },
    getRelay() {
      return relay;
    },
    relayStart(fields: Record<string, unknown> = {}) {
      if (!relay) throw new Error("fixture relay not created");
      event({
        type: "StasisStart",
        channel: relay,
        args: relayArgs,
        ...fields,
      });
    },
    addForeignBridgeMember() {
      extraBridgeMember = true;
    },
    getCurrentAgent() {
      return currentAgent;
    },
    setCurrent(channel: AriChannel | undefined) {
      currentAgent = channel;
    },
    deferAgentAllocation(until: Promise<void>) {
      deferAllocation = until;
    },
    deferOriginate(until: Promise<void>) {
      deferOrigin = until;
    },
    deferGetChannel(until: Promise<void>) {
      deferRead = until;
    },
    deferAgentHangup(until: Promise<void>) {
      deferAgentHangup = until;
    },
    rejectAgentHangup() {
      agentHangupFails = true;
    },
    deferAgentRelayResponse(until: Promise<void>) {
      deferRelayResponse = until;
    },
    setRelaySocketError(error: Error | undefined) {
      relaySocketError = error;
    },
  };
}

describe("UV-PBX-003: authorized agent leg through ARI HTTP and event stream", () => {
  it("requires the reserved answered agent and a fresh read, even when the answer precedes the originate receipt", async () => {
    const f = await pbxWithAdmittedCall();
    const origin = pendingAnswer();
    f.deferOriginate(origin.result.then(() => {}));
    const signal = AbortSignal.timeout(2_000);
    try {
      const movesBeforeDial = f.moves.length;
      const result = f.gateway.dialHumanHandoff(f.sessionId, signal);
      await vi.waitFor(() => expect(f.originRequests).toHaveLength(1));
      const agent = f.agentSnapshot();
      expect(f.originRequests[0]!.searchParams.get("endpoint")).toBe(
        "PJSIP/fixture-agent",
      );
      expect(f.originRequests[0]!.searchParams.get("originator")).toBe(
        f.carrier.id,
      );
      expect(f.originRequests[0]!.searchParams.get("appArgs")).toBe(
        `drts-handoff,${f.sessionId},${agent.id}`,
      );
      await expect(
        f.gateway.dialHumanHandoff(f.sessionId, signal),
      ).resolves.toEqual({ status: "dial_in_progress" });

      f.agentAnswer({ args: ["drts-handoff", "wrong-call", agent.id] });
      f.agentAnswer({ application: "wrong-application" });
      f.agentAnswer({
        channel: {
          ...agent,
          state: "Up",
          name: "PJSIP/fixture-agent-other-00000002",
        },
      });
      f.agentAnswer({ channel: { ...agent, state: "Ringing" } });
      f.agentAnswer({
        channel: { ...agent, state: "Up", id: "unreserved-agent" },
      });
      expect(f.reads).toEqual([]);
      f.agentAnswer();
      origin.resolve({ accepted: true, connected: true });

      const answered = await result;
      expect(answered).toMatchObject({
        status: "answered",
        leg: { sessionId: f.sessionId, agentChannelId: agent.id },
      });
      expect(f.moves).toHaveLength(movesBeforeDial);
      expect(f.admitCall).toHaveBeenCalledOnce();
      if (answered.status !== "answered")
        throw new Error("fixture expected the answered leg");
      await expect(
        f.gateway.verifyHumanHandoffLeg({ ...answered.leg }, signal),
      ).resolves.toBe(false);
      await expect(
        f.gateway.verifyHumanHandoffLeg(answered.leg, signal),
      ).resolves.toBe(true);
      f.setCurrent({
        ...agent,
        state: "Up",
        creationtime: "2026-05-01T12:00:02Z",
      });
      await expect(
        f.gateway.verifyHumanHandoffLeg(answered.leg, signal),
      ).resolves.toBe(false);
      await f.gateway.discardHumanHandoffLeg(answered.leg);
      expect(f.hangups).toContain(`/ari/channels/${agent.id}`);
    } finally {
      origin.resolve({ accepted: true, connected: true });
      f.gateway.stop();
    }
  });

  it.each([
    [17, "busy"],
    [19, "no_answer"],
  ] as const)(
    "handles terminal ARI cause %s without moving the caller",
    async (cause, status) => {
      const f = await pbxWithAdmittedCall();
      const signal = AbortSignal.timeout(2_000);
      try {
        const moves = f.moves.length;
        const result = f.gateway.dialHumanHandoff(f.sessionId, signal);
        await vi.waitFor(() => expect(f.originRequests).toHaveLength(1));
        const agent = f.agentSnapshot();
        f.event({ type: "ChannelDestroyed", channel: agent, cause });
        f.agentAnswer();
        await expect(result).resolves.toEqual({ status });
        expect(f.moves).toHaveLength(moves);
        expect(f.reads).toEqual([]);
        expect(f.hangups).not.toContain(`/ari/channels/${f.carrier.id}`);
      } finally {
        f.gateway.stop();
      }
    },
  );

  it("retires the attempt when the caller drops, even if the agent answers afterward", async () => {
    const f = await pbxWithAdmittedCall();
    const signal = AbortSignal.timeout(2_000);
    try {
      const result = f.gateway.dialHumanHandoff(f.sessionId, signal);
      await vi.waitFor(() => expect(f.originRequests).toHaveLength(1));
      await f.gateway.controller.handleEvent({
        type: "StasisEnd",
        application: "fixture-voice",
        channel: f.carrier,
      });
      f.agentAnswer();
      await expect(result).resolves.toEqual({ status: "caller_ended" });
      expect(f.reads).toEqual([]);
      expect(f.hangups).toContain(`/ari/channels/${f.agentSnapshot().id}`);
      await expect(
        f.gateway.dialHumanHandoff(f.sessionId, signal),
      ).resolves.toEqual({ status: "caller_ended" });
      expect(f.originRequests).toHaveLength(1);
    } finally {
      f.gateway.stop();
    }
  });

  it("cleans up an agent allocated by an ARI originate still in flight when the caller dropped", async () => {
    const f = await pbxWithAdmittedCall();
    const allocation = pendingAnswer();
    f.deferAgentAllocation(allocation.result.then(() => {}));
    try {
      const result = f.gateway.dialHumanHandoff(
        f.sessionId,
        AbortSignal.timeout(2_000),
      );
      await vi.waitFor(() => expect(f.originRequests).toHaveLength(1));
      const ended = f.gateway.controller.handleEvent({
        type: "StasisEnd",
        application: "fixture-voice",
        channel: f.carrier,
      });
      await vi.waitFor(() =>
        expect(f.hangups).toContain(`/ari/channels/${f.carrier.id}`),
      );
      expect(f.getCurrentAgent()).toBeUndefined();

      // Asterisk can accept a request it already received even after the HTTP
      // caller cancels. The agent is still ringing and emits no StasisStart.
      allocation.resolve({ accepted: true, connected: false });
      await expect(result).resolves.toEqual({ status: "caller_ended" });
      await ended;
      expect(f.getCurrentAgent()).toBeUndefined();
      expect(f.reads).toEqual([]);
      expect(
        f.hangups.filter(
          (path) => path === `/ari/channels/${f.agentSnapshot().id}`,
        ),
      ).toHaveLength(1);
    } finally {
      allocation.resolve({ accepted: true, connected: false });
      f.gateway.stop();
    }
  });

  it.each([false, true])(
    "stages only the correlated agent and relay with foreign bridge member=%s",
    async (foreignMember) => {
      const f = await pbxWithAdmittedCall("fixture-agent", true);
      const signal = AbortSignal.timeout(2_000);
      try {
        const dial = f.gateway.dialHumanHandoff(f.sessionId, signal);
        await vi.waitFor(() => expect(f.originRequests).toHaveLength(1));
        f.agentAnswer();
        const answer = await dial;
        if (answer.status !== "answered")
          throw new Error("fixture expected the answered leg");
        const beforeBridge = [...f.moves];
        const carrierBridge = [...f.bridgeTypes.entries()].find(
          ([, type]) => type === "drts_paired",
        )?.[0];
        expect(carrierBridge).toBeDefined();
        expect([...f.bridgeMembers.get(carrierBridge!)!]).toEqual([
          f.carrier.id,
          "media-1",
        ]);
        await expect(
          f.gateway.prepareHumanHandoffBridge({ ...answer.leg }, signal),
        ).resolves.toBeUndefined();
        expect(f.getRelay()).toBeUndefined();
        if (foreignMember) f.addForeignBridgeMember();

        const prepared = f.gateway.prepareHumanHandoffBridge(
          answer.leg,
          signal,
        );
        await vi.waitFor(() => expect(f.getRelay()).toBeDefined());
        const relay = f.getRelay()!;
        f.relayStart({ application: "wrong-application" });
        f.relayStart({ args: ["another-agent-relay"] });
        expect(f.moves).toEqual(beforeBridge);
        f.relayStart();

        const receipt = await prepared;
        if (foreignMember) {
          expect(receipt).toBeUndefined();
          expect(f.hangups).toContain(
            `/ari/channels/${answer.leg.agentChannelId}`,
          );
          expect(f.hangups).toContain(`/ari/channels/${relay.id}`);
        } else {
          expect(receipt).toMatchObject({
            relayChannelId: relay.id,
            relayConnectionId: "agent-relay",
          });
          expect([...f.bridgeMembers.get(receipt!.bridgeId)!]).toEqual([
            answer.leg.agentChannelId,
            relay.id,
          ]);
          await f.gateway.discardHumanHandoffLeg(answer.leg);
          expect(f.hangups).toContain(`/ari/bridges/${receipt!.bridgeId}`);
          expect(f.hangups).toContain(`/ari/channels/${relay.id}`);
        }
        expect(
          f.moves.slice(beforeBridge.length).map(({ channel }) => channel),
        ).toEqual([answer.leg.agentChannelId, relay.id]);
        expect(f.hangups).not.toContain(`/ari/channels/${f.carrier.id}`);
        expect(f.hangups).not.toContain(`/ari/bridges/${carrierBridge}`);
        expect([...f.bridgeMembers.get(carrierBridge!)!]).toEqual([
          f.carrier.id,
          "media-1",
        ]);
      } finally {
        f.gateway.stop();
      }
    },
  );

  it("cleans up the staged relay when the carrier ends before ExternalMedia creation completes", async () => {
    const f = await pbxWithAdmittedCall();
    const externalMedia = pendingAnswer();
    f.deferAgentRelayResponse(externalMedia.result.then(() => {}));
    const signal = AbortSignal.timeout(2_000);
    try {
      const dial = f.gateway.dialHumanHandoff(f.sessionId, signal);
      await vi.waitFor(() => expect(f.originRequests).toHaveLength(1));
      f.agentAnswer();
      const answer = await dial;
      if (answer.status !== "answered")
        throw new Error("fixture expected the answered leg");
      const prepare = f.gateway.prepareHumanHandoffBridge(answer.leg, signal);
      await vi.waitFor(() => expect(f.getRelay()).toBeDefined());
      const relay = f.getRelay()!;
      f.relayStart(); // Asterisk can emit StasisStart before returning the REST response.
      const ended = f.gateway.controller.handleEvent({
        type: "StasisEnd",
        application: "fixture-voice",
        channel: f.carrier,
      });
      await vi.waitFor(() =>
        expect(f.hangups).toContain(`/ari/channels/${f.carrier.id}`),
      );
      const relayPath = `/ari/channels/${relay.id}`;
      expect(f.hangups).not.toContain(relayPath);
      externalMedia.resolve({ accepted: true, connected: false });
      await expect(prepare).resolves.toBeUndefined();
      await ended;
      expect(f.hangups.filter((path) => path === relayPath)).toHaveLength(1);
      expect(f.moves.some(({ channel }) => channel === relay.id)).toBe(false);
    } finally {
      externalMedia.resolve({ accepted: true, connected: false });
      f.gateway.stop();
    }
  });

  it.each([
    "correct",
    "wrong-channel",
    "wrong-connection",
    "wrong-codec",
    "changed-membership",
    "carrier-closed",
  ] as const)(
    "holds relay binary audio until ownership transfer and checks the real greeting (%s)",
    async (scenario) => {
      const f = await pbxWithAdmittedCall("fixture-agent", true);
      const signal = AbortSignal.timeout(2_000);
      const heardByNativeRoute = vi.fn();
      f.gateway.on("audio.inbound", heardByNativeRoute);
      try {
        const dial = f.gateway.dialHumanHandoff(f.sessionId, signal);
        await vi.waitFor(() => expect(f.originRequests).toHaveLength(1));
        f.agentAnswer();
        const answer = await dial;
        if (answer.status !== "answered")
          throw new Error("fixture expected the answered leg");
        await expect(
          f.gateway.prepareHumanHandoffMedia(answer.leg, signal),
        ).resolves.toBeUndefined();
        expect(f.getRelay()).toBeUndefined();

        f.mediaSocket.receive(
          "MEDIA_START connection_id:conn-1 channel:WebSocket/conn-1/1 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
        );
        const preparation = f.gateway.prepareHumanHandoffMedia(
          answer.leg,
          signal,
        );
        await vi.waitFor(() => expect(f.getRelay()).toBeDefined());
        f.relayStart();
        await vi.waitFor(() =>
          expect(f.openedMedia).toEqual([
            "/media/conn-1",
            "/media/agent-relay",
          ]),
        );

        const id = scenario === "wrong-connection" ? "conn-1" : "agent-relay";
        const channel =
          scenario === "wrong-channel"
            ? "WebSocket/conn-1/1"
            : "WebSocket/agent-relay/2";
        const codec = scenario === "wrong-codec" ? "alaw" : "ulaw";
        const greeting = `MEDIA_START connection_id:${id} channel:${channel} channel_id:1798052089.1 format:${codec} optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false`;
        if (scenario === "changed-membership") f.addForeignBridgeMember();
        const preTransferAudio = new Uint8Array([1, 2, 3]);
        f.relaySocket.receive(preTransferAudio);
        expect(heardByNativeRoute).not.toHaveBeenCalled();
        if (scenario === "carrier-closed") f.mediaSocket.disconnect();
        f.relaySocket.receive(greeting);

        const prepared = await preparation;
        if (scenario === "correct") {
          expect(prepared).toMatchObject({ relayConnectionId: "agent-relay" });
          f.relaySocket.receive(preTransferAudio);
          expect(heardByNativeRoute).not.toHaveBeenCalled();
          expect(f.mediaSocket.send).not.toHaveBeenCalled();
          f.relaySocket.receive(greeting); // Replay retires the exact prepared media.
          await vi.waitFor(() => expect(prepared?.ended.aborted).toBe(true));
        } else {
          expect(prepared).toBeUndefined();
        }
        await vi.waitFor(() =>
          expect(f.hangups).toContain(`/ari/channels/${f.getRelay()?.id}`),
        );
        expect(f.relaySocket.close).toHaveBeenCalledOnce();
        expect(f.mediaSocket.close).not.toHaveBeenCalled();
        f.mediaSocket.receive(preTransferAudio);
        if (scenario === "carrier-closed")
          expect(heardByNativeRoute).not.toHaveBeenCalled();
        else
          expect(heardByNativeRoute).toHaveBeenCalledWith({
            sessionId: f.sessionId,
            chunk: preTransferAudio,
          });
      } finally {
        f.gateway.stop();
      }
    },
  );

  // Asterisk 22.12.0 starts the relay in Stasis only after its media connects,
  // so a relay that never connects sends no greeting and no StasisStart.
  it.each([
    "cannot be created",
    "is refused and closed",
    "only reports an error", // All that Node 22 reports for a refused connection.
    "never opens",
  ] as const)(
    "leaves nothing behind when the relay's media connection %s",
    async (cause) => {
      const deadlines = controlDeadlines();
      const signal = new AbortController().signal; // Only the Worker gives up.
      const handoffApi = {
        verifyPbxHandoffOwner: vi.fn(),
        reservePbxHandoff: async (
          voiceSessionId: string,
          _token: string,
          carrierChannelId: string,
          _signal?: AbortSignal,
          agentChannelId?: string,
        ) => ({
          reservation: {
            voiceSessionId,
            carrierChannelId,
            handoffId: "handoff-1",
            agentId: "operator-1",
            ...(agentChannelId ? { agentChannelId } : {}),
            endpointName: "reserved-agent",
            expectedBridgeAttempt: 1,
            expectedSessionVersion: 1,
            leaseEpoch: 1,
          },
        }),
        recordPbxDialOrigin: async () => ({ recorded: true as const }),
      };
      const f = await pbxWithAdmittedCall("fixture-agent", false, handoffApi);
      const aiInput = vi.fn();
      f.gateway.on("audio.inbound", aiInput);
      const callerFrame = new Uint8Array(160).fill(11);
      const agentFrame = new Uint8Array(160).fill(22);
      const talk = () => {
        f.mediaSocket.receive(callerFrame);
        f.relaySocket.receive(agentFrame);
      };
      const audioSentTo = (socket: typeof f.relaySocket) =>
        socket.send.mock.calls
          .flat()
          .filter((data) => typeof data !== "string");
      const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
      const answeredLeg = async () => {
        const dials = f.dialRequests.length;
        const dial = f.gateway.reserveAndDialHumanHandoff(
          f.sessionId,
          { capabilityToken: "coordinator-scope", leaseEpoch: 1 },
          signal,
        );
        await vi.waitFor(() => expect(f.dialRequests).toHaveLength(dials + 1));
        f.agentAnswer();
        const answer = await dial;
        if (answer.status !== "answered")
          throw new Error("fixture expected the answered leg");
        return answer.leg;
      };
      try {
        f.mediaSocket.receive(
          "MEDIA_START connection_id:conn-1 channel:WebSocket/conn-1/1 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
        );
        const leg = await answeredLeg();
        const moves = [...f.moves];
        if (cause === "cannot be created")
          f.setRelaySocketError(new Error("fixture socket not created"));
        const settled = vi.fn();
        void f.gateway.prepareHumanHandoffMedia(leg, signal).then(settled);
        await vi.waitFor(() =>
          expect(f.openedMedia).toEqual([
            "/media/conn-1",
            "/media/agent-relay",
          ]),
        );
        talk();

        if (cause === "is refused and closed") {
          f.relaySocket.fail();
          f.relaySocket.disconnect();
        } else if (cause === "only reports an error") {
          f.relaySocket.fail();
        } else if (cause === "never opens") {
          // Node 22 cannot send yet, and reports an error from within close().
          f.relaySocket.send.mockImplementationOnce(() => {
            throw new Error("fixture socket is still connecting");
          });
          f.relaySocket.close.mockImplementationOnce(f.relaySocket.fail);
          deadlines.advance(7_999);
          await nextTurn();
          expect(settled).not.toHaveBeenCalled();
          expect(f.hangups).toEqual([]);
          deadlines.advance(1);
        }
        await vi.waitFor(() =>
          expect(settled).toHaveBeenCalledExactlyOnceWith(undefined),
        );

        const agentBridgeId = [...f.bridgeMembers.keys()].at(-1);
        expect([...f.hangups].sort()).toEqual(
          [
            `/ari/channels/${leg.agentChannelId}`,
            `/ari/channels/${f.getRelay()?.id}`,
            `/ari/bridges/${agentBridgeId}`,
          ].sort(),
        );
        if (cause === "never opens")
          expect(f.relaySocket.close).toHaveBeenCalledOnce();

        f.relayStart(); // A late event cannot revive the retired attempt.
        talk();
        await nextTurn();
        expect(f.moves).toEqual(moves);
        expect(audioSentTo(f.relaySocket)).toEqual([]);
        expect(audioSentTo(f.mediaSocket)).toEqual([]);
        // The caller stayed with the AI throughout and nobody heard the agent.
        expect(aiInput.mock.calls.map(([input]) => input.chunk)).toEqual([
          callerFrame,
          callerFrame,
        ]);

        // The same call and connection id work again, so the Worker kept no
        // record of the failed relay.
        f.setRelaySocketError(undefined);
        const retry = f.gateway.prepareHumanHandoffMedia(
          await answeredLeg(),
          signal,
        );
        await vi.waitFor(() => expect(f.openedMedia).toHaveLength(3));
        f.relaySocket.receive(
          "MEDIA_START connection_id:agent-relay channel:WebSocket/agent-relay/2 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
        );
        f.relayStart();
        await expect(retry).resolves.toMatchObject({
          relayConnectionId: "agent-relay",
        });
      } finally {
        f.gateway.stop();
        deadlines.restore();
      }
    },
  );

  it.each(["approved", "denied", "bridge-changed"] as const)(
    "routes audio only with current authority and bridge (%s)",
    async (scenario) => {
      const approved = scenario !== "denied";
      const approval = pendingAnswer();
      const fetchImpl = vi.fn(
        async (_: RequestInfo | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          expect(headers.get("authorization")).toBe("Bearer verified-workload");
          expect(headers.get("x-drts-voice-capability")).toBe(
            "Bearer human-session-capability",
          );
          expect(JSON.parse(String(init?.body))).toEqual({
            agentId: "operator-1",
            expectedBridgeAttempt: 2,
            carrierChannelId: "carrier-1",
          });
          await approval.result;
          return approved
            ? Response.json({ success: true, data: { session_version: 9 } })
            : Response.json(
                { error: { code: "VOICE_SESSION_NOT_OWNER" } },
                { status: 409 },
              );
        },
      );
      const api = new VoiceApiClient(
        { baseUrl: "http://fixture.invalid", fetchImpl },
        { getToken: async () => "verified-workload" },
      );
      const f = await pbxWithAdmittedCall("fixture-agent", true, api);
      const dialScope = new AbortController();
      const signal = AbortSignal.timeout(2_000);
      const binding = {
        handoffId: "handoff-1",
        agentId: "operator-1",
        expectedBridgeAttempt: 2,
        capabilityToken: "human-session-capability",
      };
      const aiInput = vi.fn();
      f.gateway.on("audio.inbound", aiInput);
      try {
        const dial = f.gateway.dialHumanHandoff(f.sessionId, dialScope.signal);
        await vi.waitFor(() => expect(f.originRequests).toHaveLength(1));
        f.agentAnswer();
        const answer = await dial;
        if (answer.status !== "answered")
          throw new Error("fixture expected an answered agent");
        f.mediaSocket.receive(
          "MEDIA_START connection_id:conn-1 channel:WebSocket/conn-1/1 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
        );
        const preparation = f.gateway.prepareHumanHandoffMedia(
          answer.leg,
          signal,
        );
        await vi.waitFor(() => expect(f.getRelay()).toBeDefined());
        f.relayStart();
        await vi.waitFor(() =>
          expect(f.openedMedia).toContain("/media/agent-relay"),
        );
        f.relaySocket.receive(
          "MEDIA_START connection_id:agent-relay channel:WebSocket/agent-relay/2 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
        );
        const prepared = await preparation;
        if (!prepared) throw new Error("fixture expected verified relay media");

        const callerFrame = new Uint8Array(160).fill(11);
        const agentFrame = new Uint8Array(160).fill(22);
        const staleAiFrame = new Uint8Array(160).fill(33);
        const discarded = vi.fn();
        f.mediaSocket.receive("MEDIA_XOFF");
        expect(
          f.gateway.sendAudio(f.sessionId, staleAiFrame, undefined, discarded),
        ).toBe("queued");
        await expect(
          f.gateway.activateHumanHandoffMedia(
            answer.leg,
            { ...prepared },
            binding,
            signal,
          ),
        ).resolves.toBeUndefined();
        expect(fetchImpl).not.toHaveBeenCalled();

        const activated = f.gateway.activateHumanHandoffMedia(
          answer.leg,
          prepared,
          binding,
          signal,
        );
        await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
        await expect(
          f.gateway.activateHumanHandoffMedia(
            answer.leg,
            prepared,
            binding,
            signal,
          ),
        ).resolves.toBeUndefined();
        expect(discarded).toHaveBeenCalledOnce();
        expect(f.mediaSocket.send).toHaveBeenCalledExactlyOnceWith(
          "FLUSH_MEDIA",
        );
        f.mediaSocket.receive("MEDIA_XON");
        f.mediaSocket.receive(callerFrame);
        f.relaySocket.receive(agentFrame);
        expect(aiInput).not.toHaveBeenCalled();
        expect(f.relaySocket.send).not.toHaveBeenCalled();
        expect(f.mediaSocket.send).not.toHaveBeenCalledWith(agentFrame);
        if (scenario === "bridge-changed") f.addForeignBridgeMember();
        approval.resolve({ accepted: approved });
        const owner = await activated;
        f.mediaSocket.receive(callerFrame);
        f.relaySocket.receive(agentFrame);
        expect(aiInput).not.toHaveBeenCalled();
        expect(f.gateway.sendAudio(f.sessionId, staleAiFrame)).toBe("queued");
        expect(f.mediaSocket.send).not.toHaveBeenCalledWith(staleAiFrame);

        if (scenario === "approved") {
          expect(owner).toEqual({ sessionVersion: 9 });
          expect(f.relaySocket.send).toHaveBeenCalledExactlyOnceWith(
            callerFrame,
          );
          expect(f.mediaSocket.send).toHaveBeenLastCalledWith(agentFrame);
          f.mediaSocket.receive(new Uint8Array([7, 8]));
          f.relaySocket.receive(new Uint8Array([9]));
          expect(f.relaySocket.send).toHaveBeenCalledOnce();
          expect(f.mediaSocket.send).toHaveBeenLastCalledWith(agentFrame);
          expect(() => f.gateway.flush(f.sessionId)).toThrow();
          dialScope.abort();
          expect(prepared.ended.aborted).toBe(false);
          f.event({ type: "StasisEnd", channel: f.agentSnapshot() });
          await vi.waitFor(() => expect(prepared.ended.aborted).toBe(true));
          expect(f.mediaSocket.send).toHaveBeenLastCalledWith("FLUSH_MEDIA");
          f.mediaSocket.receive(callerFrame);
          f.relaySocket.receive(agentFrame);
          expect(
            f.relaySocket.send.mock.calls.filter(
              ([chunk]) => chunk instanceof Uint8Array,
            ),
          ).toHaveLength(1);
          expect(aiInput).not.toHaveBeenCalled();
        } else {
          expect(owner).toBeUndefined();
          expect(f.mediaSocket.send).not.toHaveBeenCalledWith(agentFrame);
          expect(f.relaySocket.send).not.toHaveBeenCalledWith(callerFrame);
          await vi.waitFor(() => expect(prepared.ended.aborted).toBe(true));
        }
        expect(f.hangups).not.toContain("/ari/channels/carrier-1");
        const relayPath = `/ari/channels/${prepared.relayChannelId}`;
        await vi.waitFor(() =>
          expect(f.hangups.filter((path) => path === relayPath)).toHaveLength(
            1,
          ),
        );
      } finally {
        approval.resolve({ accepted: approved });
        f.gateway.stop();
      }
    },
  );

  it("releases an answered agent if the handoff owner abandons the request", async () => {
    const f = await pbxWithAdmittedCall();
    const controller = new AbortController();
    try {
      const result = f.gateway.dialHumanHandoff(f.sessionId, controller.signal);
      await vi.waitFor(() => expect(f.originRequests).toHaveLength(1));
      f.agentAnswer();
      const answer = await result;
      if (answer.status !== "answered")
        throw new Error("fixture expected an answered agent");
      controller.abort();
      await vi.waitFor(() =>
        expect(f.hangups).toContain(
          `/ari/channels/${answer.leg.agentChannelId}`,
        ),
      );
      await expect(
        f.gateway.verifyHumanHandoffLeg(answer.leg, AbortSignal.timeout(1_000)),
      ).resolves.toBe(false);
    } finally {
      f.gateway.stop();
    }
  });

  it("refuses an unapproved URI as an agent target", async () => {
    const f = await pbxWithAdmittedCall("guest@somewhere.invalid");
    try {
      await expect(
        f.gateway.dialHumanHandoff(f.sessionId, AbortSignal.timeout(1_000)),
      ).resolves.toEqual({ status: "unavailable" });
      expect(f.originRequests).toEqual([]);
    } finally {
      f.gateway.stop();
    }
  });

  it.each([
    "valid",
    "foreign-carrier",
    "stale-lease",
    "invalid-endpoint",
    "unassigned",
  ] as const)(
    "dials only the SIP endpoint returned for this reservation (%s)",
    async (scenario) => {
      const reservation = {
        handoffId: "handoff-protected",
        voiceSessionId: "fixture-admitted-call",
        carrierChannelId:
          scenario === "foreign-carrier" ? "another-carrier" : "carrier-1",
        agentId: "agent-from-api",
        endpointName:
          scenario === "invalid-endpoint"
            ? "external@sip.invalid"
            : "reserved-agent",
        leaseEpoch: scenario === "stale-lease" ? 2 : 3,
        expectedBridgeAttempt: 2,
        expectedSessionVersion: 8,
      };
      const fetchImpl = vi.fn(
        async (request: RequestInfo | URL, init?: RequestInit) => {
          const path = new URL(String(request)).pathname;
          const headers = new Headers(init?.headers);
          expect(headers.get("authorization")).toBe("Bearer workload-token");
          expect(headers.get("x-drts-voice-capability")).toBe(
            "Bearer coordinator-scope",
          );
          const body = JSON.parse(String(init?.body));
          if (path.endsWith("/pbx-dial-origin")) {
            expect(body).toMatchObject({
              expectedBridgeAttempt: 2,
              expectedSessionVersion: 8,
              agentId: "agent-from-api",
              proof: {
                carrierChannelId: "carrier-1",
                endpointName: "reserved-agent",
              },
            });
            return Response.json({ success: true, data: { recorded: true } });
          }
          if (
            path.endsWith("/pbx-completion") ||
            path.endsWith("/pbx-completion-prepare")
          ) {
            expect(path).toMatch(
              /^\/callcenter\/voice\/sessions\/fixture-admitted-call\/handoffs\/handoff-protected\/pbx-completion(?:-prepare)?$/,
            );
            expect(body).toMatchObject({
              expectedBridgeAttempt: 2,
              expectedSessionVersion: 8,
              agentId: "agent-from-api",
              proof: {
                carrierChannelId: "carrier-1",
                endpointName: "reserved-agent",
              },
            });
            const data = path.endsWith("-prepare")
              ? { prepared: true }
              : { session_version: 9, lease_epoch: 4 };
            return Response.json({ success: true, data });
          }
          expect(path).toBe(
            "/callcenter/voice/sessions/fixture-admitted-call/pbx-handoff-reservation",
          );
          expect(body).toEqual({
            carrierChannelId: "carrier-1",
            agentChannelId: expect.any(String),
          });
          return Response.json({
            success: true,
            data: {
              reservation:
                scenario === "unassigned"
                  ? null
                  : { ...reservation, agentChannelId: body.agentChannelId },
            },
          });
        },
      );
      const api = new VoiceApiClient(
        { baseUrl: "http://fixture.invalid", fetchImpl },
        { getToken: async () => "workload-token" },
      );
      const f = await pbxWithAdmittedCall("legacy-endpoint", false, api);
      try {
        const dial = f.gateway.reserveAndDialHumanHandoff(
          f.sessionId,
          { capabilityToken: "coordinator-scope", leaseEpoch: 3 },
          AbortSignal.timeout(2_000),
        );
        if (scenario === "valid") {
          await vi.waitFor(() => expect(f.originRequests).toHaveLength(1));
          expect(f.originRequests[0]?.searchParams.get("endpoint")).toBe(
            "PJSIP/reserved-agent",
          );
          await vi.waitFor(() => expect(f.dialRequests).toHaveLength(1));
          expect(f.dialRequests[0]?.searchParams.get("caller")).toBe(
            "carrier-1",
          );
          const agent = f.agentSnapshot();
          f.agentAnswer({
            channel: {
              ...agent,
              state: "Up",
              name: "PJSIP/legacy-endpoint-00000002",
            },
          });
          expect(f.reads).toEqual([]);
          f.agentAnswer();
          const answer = await dial;
          expect(answer).toMatchObject({ status: "answered", reservation });
          if (answer.status !== "answered")
            throw new Error("fixture expected reserved answer");
          f.mediaSocket.receive(
            "MEDIA_START connection_id:conn-1 channel:WebSocket/conn-1/1 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
          );
          const preparation = f.gateway.prepareHumanHandoffMedia(
            answer.leg,
            AbortSignal.timeout(2_000),
          );
          await vi.waitFor(() => expect(f.getRelay()).toBeDefined());
          f.relayStart();
          await vi.waitFor(() =>
            expect(f.openedMedia).toContain("/media/agent-relay"),
          );
          f.relaySocket.receive(
            "MEDIA_START connection_id:agent-relay channel:WebSocket/agent-relay/2 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
          );
          const prepared = await preparation;
          if (!prepared) throw new Error("fixture expected prepared relay");
          const complete = () =>
            f.gateway.completeReservedHumanHandoff(
              answer.leg,
              prepared,
              "coordinator-scope",
              AbortSignal.timeout(2_000),
            );
          await expect(complete()).resolves.toEqual({
            sessionVersion: 9,
            leaseEpoch: 4,
          });
          expect(f.mediaSocket.send).toHaveBeenCalledExactlyOnceWith(
            "FLUSH_MEDIA",
          );
          await expect(complete()).resolves.toEqual({
            sessionVersion: 9,
            leaseEpoch: 4,
          });
          expect(fetchImpl).toHaveBeenCalledTimes(4);
        } else {
          await expect(dial).resolves.toMatchObject({
            status: scenario === "unassigned" ? "unassigned" : "unavailable",
          });
          expect(f.originRequests).toHaveLength(0);
          expect(fetchImpl).toHaveBeenCalledOnce();
        }
      } finally {
        f.gateway.stop();
      }
    },
  );
});

it("retains the recording notice and native attachment for a newly admitted AI-owned carrier", async () => {
  const api = new VoiceApiClient(
    {
      baseUrl: "http://fixture.invalid",
      fetchImpl: async () =>
        Response.json({
          success: true,
          data: {
            session: {
              voice_session_id: "fixture-session",
              control_owner: "ai",
              dialog_state: "opening",
              media_state: "connecting",
              lease_epoch: 0,
            },
          },
        }),
    },
    { getToken: async () => "workload-token" },
  );
  const notice = vi.fn(async () => {});
  await expect(
    createPbxNativeAttachGate(api, notice)("fixture-session"),
  ).resolves.toBeUndefined();
  expect(notice).toHaveBeenCalledExactlyOnceWith("fixture-session");
  await expect(
    createPbxNativeAttachGate(api, notice)("different-session"),
  ).resolves.toBe("blocked");
  expect(notice).toHaveBeenCalledOnce();
});

it("checks ownership again when an opening notice races with a human takeover", async () => {
  let owner = "ai";
  const api = new VoiceApiClient(
    {
      baseUrl: "http://fixture.invalid",
      fetchImpl: async () =>
        Response.json({
          success: true,
          data: {
            session: {
              voice_session_id: "fixture-session",
              control_owner: owner,
              dialog_state: "opening",
              media_state: "active",
              lease_epoch: 1,
            },
          },
        }),
    },
    { getToken: async () => "workload-token" },
  );
  const notice = vi.fn(async () => {
    owner = "human";
  });
  await expect(
    createPbxNativeAttachGate(api, notice)("fixture-session"),
  ).resolves.toBe("blocked");
  expect(notice).toHaveBeenCalledExactlyOnceWith("fixture-session");
});

it("renders the same PBX node name for a repeat plan and distinct names for failover nodes", () => {
  const copy = structuredClone(validVoicePbxPilotConfig);
  const sibling = structuredClone(validVoicePbxPilotConfig);
  sibling.gce.zone = `${validVoicePbxPilotConfig.gce.region}-${validVoicePbxPilotConfig.gce.zone.endsWith("-b") ? "c" : "b"}`;
  const first = renderVoicePbxPilot(validVoicePbxPilotConfig);
  const repeat = renderVoicePbxPilot(copy);
  const different = renderVoicePbxPilot(sibling);
  expect(first.ok && repeat.ok && different.ok).toBe(true);
  const option = first.files?.["asterisk-node-options.conf"];
  expect(option).toContain("[options](+)");
  expect(option).toMatch(/^systemname = drts-pbx-[0-9a-f]{10}$/m);
  expect(repeat.files?.["asterisk-node-options.conf"]).toBe(option);
  expect(different.files?.["asterisk-node-options.conf"]).not.toBe(option);
});

it.each(["same-instance", "different-event-node"] as const)(
  "binds the waiting carrier only when the event and HTTP identify the same instance (%s)",
  async (scenario) => {
    const bindings: unknown[] = [];
    const operations: string[] = [];
    const proof = {
      carrierChannelId: "carrier-1",
      carrierLegId: "fixture-durable-leg",
      channelCreatedAt: "2026-05-01T12:00:00.000Z",
      instance: {
        entityId: "02:00:00:00:00:01",
        startedAt: "2026-05-01T11:59:00.000Z",
      },
    };
    const api = new VoiceApiClient(
      {
        baseUrl: "http://fixture.invalid",
        async fetchImpl(request, init) {
          const path = new URL(String(request)).pathname;
          const operation = path.split("/").at(-1)!;
          operations.push(operation);
          const response = (data: unknown) =>
            Response.json({ success: true, data });
          if (operation === "fixture-admitted-call")
            return response({
              session: {
                voice_session_id: "fixture-admitted-call",
                control_owner: "coordinator",
                dialog_state: "handoff_pending",
                media_state: "active",
                lease_epoch: 3,
                route_profile_version: 7,
                resource_scope_id: "scope-1",
              },
            });
          if (operation === "capabilities")
            return response({ token: "bound-lease" });
          if (
            path.endsWith(
              "/sessions/fixture-admitted-call/pbx-carrier-recovery",
            )
          ) {
            expect(
              new Headers(init?.headers).get("x-drts-voice-capability"),
            ).toBe("Bearer bound-lease");
            bindings.push(JSON.parse(String(init?.body)));
            return response({ bound: true });
          }
          if (operation === "pbx-handoff-reservation")
            return response({ reservation: null });
          if (operation === "pbx-carrier-recovery")
            return response({ candidates: [], next_handoff_id: null });
          if (operation === "pbx-handoff-recovery")
            return response({ binding: null });
          throw new Error(`Unexpected operation ${operation}`);
        },
      },
      { getToken: async () => "workload-token" },
    );
    let detach = () => {};
    const f = await pbxWithAdmittedCall(
      "unused",
      false,
      api,
      (gateway) => {
        detach = attachPbxHandoffWorker(gateway, api);
      },
      {
        eventEntityId:
          scenario === "different-event-node"
            ? "02:00:00:00:00:02"
            : proof.instance.entityId,
      },
    );
    try {
      f.mediaSocket.receive(
        "MEDIA_START connection_id:conn-1 channel:WebSocket/conn-1/1 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
      );
      await vi.waitFor(() =>
        expect(operations).toContain("pbx-handoff-reservation"),
      );
      expect(bindings).toEqual(scenario === "same-instance" ? [proof] : []);
      expect(f.originRequests).toHaveLength(0);
    } finally {
      detach();
      f.gateway.stop();
    }
  },
);

it.each([
  "ended",
  "ended-human-owned",
  "still-live",
  "different-boot",
  "restart-during-read",
  "named-restart",
  "different-node",
  "restart-channel-present",
  "earlier-boot",
] as const)(
  "recovers a call without media reattachment only from its matching Asterisk boot (%s)",
  async (scenario) => {
    const proof = {
      carrierChannelId: "carrier-1",
      carrierLegId: "fixture-durable-leg",
      channelCreatedAt: "2026-05-01T12:00:00.000Z",
      instance: {
        entityId: "02:00:00:00:00:01",
        startedAt: "2026-05-01T11:59:00.000Z",
      },
    };
    const namedRestart = [
      "named-restart",
      "different-node",
      "restart-channel-present",
      "earlier-boot",
    ].some((kind) => kind === scenario);
    const original = namedRestart
      ? {
          ...proof,
          instance: { ...proof.instance, nodeName: "drts-pbx-0123456789" },
        }
      : proof;
    const instance = namedRestart
      ? {
          ...original.instance,
          startedAt:
            scenario === "earlier-boot"
              ? "2026-05-01T11:58:00.000Z"
              : "2026-05-01T12:01:00.000Z",
          nodeName:
            scenario === "different-node"
              ? "drts-pbx-abcdef1234"
              : "drts-pbx-0123456789",
        }
      : proof.instance;
    const operations: string[] = [];
    const decisions: unknown[] = [];
    const api = new VoiceApiClient(
      {
        baseUrl: "http://fixture.invalid",
        async fetchImpl(request, init) {
          const operation = new URL(String(request)).pathname
            .split("/")
            .at(-1)!;
          const headers = new Headers(init?.headers);
          operations.push(operation);
          expect(headers.get("authorization")).toBe("Bearer workload-token");
          const response = (data: unknown) =>
            Response.json({ success: true, data });
          if (operation === "pbx-carrier-recovery") {
            expect(JSON.parse(String(init?.body))).toEqual({
              instance,
              afterHandoffId: null,
            });
            return response({
              candidates: [
                {
                  voiceSessionId: "fixture-admitted-call",
                  proof:
                    scenario === "different-boot"
                      ? {
                          ...proof,
                          instance: {
                            ...proof.instance,
                            startedAt: "2026-05-01T11:58:00.000Z",
                          },
                        }
                      : original,
                },
              ],
              next_handoff_id: null,
            });
          }
          if (operation === "fixture-admitted-call")
            return response({
              session: {
                voiceSessionId: "fixture-admitted-call",
                controlOwner:
                  scenario === "ended-human-owned" ? "human" : "coordinator",
                dialogState:
                  scenario === "ended-human-owned"
                    ? "human_controlled"
                    : "handoff_pending",
                mediaState: "active",
                leaseEpoch: scenario === "ended-human-owned" ? 4 : 3,
                routeProfileVersion: 7,
                resourceScopeId: "scope-1",
              },
            });
          if (operation === "capabilities")
            return response({ token: "recovery-lease" });
          if (operation === "pbx-handoff-carrier-close") {
            expect(headers.get("x-drts-voice-capability")).toBe(
              "Bearer recovery-lease",
            );
            decisions.push(JSON.parse(String(init?.body)));
            return response({ sessionClosed: true });
          }
          throw new Error(`Unexpected operation ${operation}`);
        },
      },
      { getToken: async () => "workload-token" },
    );
    const f = await pbxWithAdmittedCall("unused", false, api, undefined, {
      detached: true,
      startedAt: instance.startedAt,
      ...("nodeName" in instance
        ? { nodeName: instance.nodeName as string }
        : {}),
      ...(scenario === "restart-during-read" ? { restartAtProbe: 3 } : {}),
    });
    try {
      f.setCallerGone(
        scenario !== "still-live" && scenario !== "restart-channel-present",
      );
      await vi.waitFor(() =>
        expect(operations).toContain("pbx-carrier-recovery"),
      );
      await vi.waitFor(() =>
        expect(f.gateway.status.pendingCarrierWork).toBe(false),
      );
      if (
        scenario === "ended" ||
        scenario === "ended-human-owned" ||
        scenario === "named-restart"
      ) {
        expect(decisions).toEqual([
          {
            carrierChannelId: "carrier-1",
            carrierLegId: "fixture-durable-leg",
            occurredAt: expect.any(String),
            recovery: original,
            observedInstance: instance,
          },
        ]);
      } else {
        expect(decisions).toEqual([]);
      }
      expect(f.admitCall).not.toHaveBeenCalled();
      expect(f.openedMedia).toEqual([]);
      expect(f.hangups).toEqual([]);
    } finally {
      f.gateway.stop();
    }
  },
);

it.each([
  "confirmed",
  "reply-lost",
  "still-present",
  "foreign-generation",
  "stale-event",
  "human-owned",
] as const)(
  "closes a waiting handoff using the original carrier's verified end (%s)",
  async (scenario) => {
    const sessionId = "fixture-admitted-call";
    const occurredAt = "2026-05-01T12:00:03.000Z";
    let closed = false;
    const commands: unknown[] = [];
    const operations: string[] = [];
    const api = new VoiceApiClient(
      {
        baseUrl: "http://fixture.invalid",
        async fetchImpl(request, init) {
          const operation = new URL(String(request)).pathname
            .split("/")
            .at(-1)!;
          operations.push(operation);
          const headers = new Headers(init?.headers);
          expect(headers.get("authorization")).toBe("Bearer workload-token");
          const response = (data: unknown) =>
            Response.json({ success: true, data });
          if (operation === sessionId)
            return response({
              session: {
                voice_session_id: sessionId,
                control_owner:
                  scenario === "human-owned" ? "human" : "coordinator",
                dialog_state: closed
                  ? "closed"
                  : scenario === "human-owned"
                    ? "human_controlled"
                    : "handoff_pending",
                media_state: closed ? "ended" : "active",
                lease_epoch: 3,
                route_profile_version: 7,
                resource_scope_id: "scope-1",
              },
            });
          if (operation === "capabilities") {
            expect(JSON.parse(String(init?.body))).toMatchObject({
              voiceSessionId: sessionId,
              leaseEpoch: 3,
            });
            return response({ token: "pending-lease" });
          }
          if (operation === "pbx-handoff-carrier-close") {
            expect(headers.get("x-drts-voice-capability")).toBe(
              "Bearer pending-lease",
            );
            commands.push(JSON.parse(String(init?.body)));
            closed = true;
            return scenario === "reply-lost"
              ? new Response(null, { status: 502 })
              : response({ session_closed: true });
          }
          throw new Error(`Unexpected API operation ${operation}`);
        },
      },
      { getToken: async () => "workload-token" },
    );
    const f = await pbxWithAdmittedCall("unused", false, api);
    try {
      f.mediaSocket.receive(
        "MEDIA_START connection_id:conn-1 channel:WebSocket/conn-1/1 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
      );
      await vi.waitFor(() =>
        expect(f.gateway.controller.getHandoffCarrierChannel(sessionId)).toBe(
          "carrier-1",
        ),
      );
      f.setCallerGone(scenario !== "still-present");
      const channel =
        scenario === "foreign-generation"
          ? { ...f.carrier, creationtime: "2026-05-01T12:00:01Z" }
          : f.carrier;
      const timestamp =
        scenario === "stale-event" ? "2026-05-01T11:59:59Z" : occurredAt;
      await f.gateway.controller.handleEvent({
        type: "StasisEnd",
        application: "fixture-voice",
        channel,
        timestamp,
      });
      if (scenario === "foreign-generation" || scenario === "stale-event") {
        expect(f.gateway.status.activeCarrierCalls).toBe(1);
        expect(operations).toEqual([]);
      } else {
        expect(f.gateway.status.activeCarrierCalls).toBe(0);
        await vi.waitFor(
          () => expect(f.gateway.status.pendingCarrierWork).toBe(false),
          { timeout: 1_500 },
        );
      }
      if (scenario === "confirmed" || scenario === "reply-lost") {
        expect(commands).toEqual([
          {
            carrierChannelId: "carrier-1",
            carrierLegId: "fixture-durable-leg",
            occurredAt,
          },
        ]);
        expect(
          operations.filter((operation) => operation === sessionId),
        ).toHaveLength(scenario === "reply-lost" ? 2 : 1);
      } else {
        expect(commands).toEqual([]);
      }
      expect(f.originRequests).toHaveLength(0);
      expect(f.dialRequests).toHaveLength(0);
    } finally {
      f.gateway.stop();
    }
  },
);

it.each([
  "agent-gone",
  "agent-still-up",
  "ari-unreachable",
  "different-carrier",
  "disconnected",
  "prepared-agent-gone",
  "prepared-agent-still-up",
  "prepared-completion-won",
  "originated-agent-gone",
  "originated-agent-still-up",
  "planned-not-created",
  "planned-created",
  "planned-unexpected-up",
] as const)(
  "recovers a detached handoff only from current durable evidence on the admitted carrier (%s)",
  async (scenario) => {
    const sessionId = "fixture-admitted-call";
    const proof = {
      carrierChannelId:
        scenario === "different-carrier" ? "other-carrier" : "carrier-1",
      agentChannelId: "11111111-1111-4111-8111-111111111111",
      relayChannelId: "22222222-2222-4222-8222-222222222222",
      bridgeId: "33333333-3333-4333-8333-333333333333",
      endpointName: "assigned-agent",
    };
    const writes: unknown[] = [];
    const dialFailures: unknown[] = [];
    const calls: string[] = [];
    const originated = scenario.startsWith("originated-");
    const planned = scenario.startsWith("planned-");
    let human = !scenario.startsWith("prepared-") && !originated && !planned;
    const planProof = {
      carrierChannelId: proof.carrierChannelId,
      agentChannelId: proof.agentChannelId,
      endpointName: proof.endpointName,
    };
    const dialProof = {
      carrierChannelId: proof.carrierChannelId,
      agentChannelId: proof.agentChannelId,
      endpointName: proof.endpointName,
      channelName: "PJSIP/assigned-agent-00000002",
      channelCreatedAt: "2026-05-01T12:00:01Z",
    };
    let retired = false;
    const pendingRead = pendingAnswer();
    const api = new VoiceApiClient(
      {
        baseUrl: "http://fixture.invalid",
        async fetchImpl(request, init) {
          const operation = new URL(String(request)).pathname
            .split("/")
            .at(-1)!;
          calls.push(operation);
          const headers = new Headers(init?.headers);
          expect(headers.get("authorization")).toBe("Bearer workload-token");
          const response = (data: unknown) =>
            Response.json({ success: true, data });
          if (operation === sessionId)
            return response({
              session: {
                voice_session_id: sessionId,
                control_owner: human ? "human" : "coordinator",
                dialog_state: human ? "human_controlled" : "handoff_pending",
                media_state: "active",
                lease_epoch: human ? 4 : 3,
                route_profile_version: 7,
                resource_scope_id: "scope-1",
                session_version: human ? 9 : 8,
              },
            });
          if (operation === "capabilities") {
            expect(JSON.parse(String(init?.body))).toMatchObject({
              voiceSessionId: sessionId,
              leaseEpoch: human ? 4 : 3,
            });
            return response({
              token: human
                ? "resumed-human-lease"
                : "resumed-coordinator-lease",
            });
          }
          expect(headers.get("x-drts-voice-capability")).toBe(
            human
              ? "Bearer resumed-human-lease"
              : "Bearer resumed-coordinator-lease",
          );
          if (operation === "pbx-handoff-reservation")
            return response({ reservation: null });
          if (operation === "pbx-handoff-recovery") {
            expect(JSON.parse(String(init?.body))).toEqual({
              carrierChannelId: "carrier-1",
            });
            if (scenario === "disconnected") await pendingRead.result;
            return response({
              binding: retired
                ? null
                : {
                    voiceSessionId: sessionId,
                    handoffId: "handoff-1",
                    agentId: "operator-1",
                    expectedBridgeAttempt: 2,
                    leaseEpoch: human ? 4 : 3,
                    sessionVersion: human ? 9 : 8,
                    state: human
                      ? "connected"
                      : originated
                        ? "originated"
                        : planned
                          ? "planned"
                          : "prepared",
                    proof: originated ? dialProof : planned ? planProof : proof,
                  },
            });
          }
          if (operation === "pbx-dial-failure") {
            expect(f.hangups).not.toContain(
              `/ari/channels/${proof.agentChannelId}`,
            );
            dialFailures.push(JSON.parse(String(init?.body)));
            if (scenario === "prepared-completion-won") {
              human = true;
              return new Response(null, { status: 409 });
            }
            retired = true;
            return response({ status: "unanswered" });
          }
          if (operation === "pbx-drop") {
            writes.push(JSON.parse(String(init?.body)));
            return response({ redispatched: true, session_closed: false });
          }
          throw new Error(`Unexpected API operation ${operation}`);
        },
      },
      { getToken: async () => "workload-token" },
    );
    let detach = () => {};
    const createDuplexSession = vi.fn(() => {
      throw new Error("Human-owned attachment opened the AI provider");
    });
    const notice = vi.fn(async () => {});
    const f = await pbxWithAdmittedCall(
      "unused-legacy",
      true,
      api,
      (gateway) => {
        const bridge = attachNativeVoiceCallBridge(gateway, {
          decision: { enabled: true, reason: "" },
          beforeAttach: createPbxNativeAttachGate(api, notice),
          createDuplexSession,
        });
        const removeWorker = attachPbxHandoffWorker(gateway, api);
        detach = () => {
          bridge.close();
          removeWorker();
        };
      },
    );
    try {
      const agentExists =
        scenario.endsWith("still-up") ||
        scenario === "planned-created" ||
        scenario === "planned-unexpected-up";
      f.setDetachedChannelReply(
        proof.agentChannelId,
        agentExists ? 200 : scenario === "ari-unreachable" ? 503 : 404,
        scenario === "planned-created" ? "Down" : "Up",
      );
      f.mediaSocket.receive(
        "MEDIA_START connection_id:conn-1 channel:WebSocket/conn-1/1 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
      );
      await vi.waitFor(() => expect(calls).toContain("pbx-handoff-recovery"));
      if (scenario === "disconnected") {
        f.endCarrier();
        await vi.waitFor(() => expect(f.mediaSocket.close).toHaveBeenCalled());
        pendingRead.resolve({ accepted: true });
      } else if (scenario !== "different-carrier") {
        await vi.waitFor(() => expect(f.reads).toContain(proof.agentChannelId));
      }
      if (
        scenario === "prepared-agent-gone" ||
        scenario === "prepared-completion-won" ||
        scenario === "originated-agent-gone" ||
        scenario === "planned-not-created" ||
        scenario === "planned-created"
      ) {
        const evidence = planned
          ? { planned: { sessionVersion: 8, proof: planProof } }
          : originated
            ? { originated: { sessionVersion: 8, proof: dialProof } }
            : { prepared: { sessionVersion: 8, proof } };
        await vi.waitFor(() =>
          expect(dialFailures).toEqual([
            {
              agentId: "operator-1",
              expectedBridgeAttempt: 2,
              carrierChannelId: "carrier-1",
              reason: "agent_ended",
              ...evidence,
            },
          ]),
        );
      } else {
        expect(dialFailures).toEqual([]);
      }
      if (scenario === "agent-gone" || scenario === "prepared-completion-won") {
        await vi.waitFor(
          () =>
            expect(writes).toEqual([
              {
                agentId: "operator-1",
                expectedBridgeAttempt: 2,
                leg: "agent",
                proof,
              },
            ]),
          { timeout: 4_000 },
        );
      } else {
        expect(writes).toEqual([]);
      }
      expect(calls).not.toContain("pbx-completion-prepare");
      expect(calls).not.toContain("pbx-completion");
      expect(f.originRequests).toHaveLength(0);
      expect(calls).not.toContain("pbx-dial-origin");
      expect(f.openedMedia).not.toContain("/media/agent-relay");
      expect(createDuplexSession).not.toHaveBeenCalled();
      expect(notice).not.toHaveBeenCalled();
      if (scenario === "planned-created") {
        await vi.waitFor(() =>
          expect(f.hangups).toContain(`/ari/channels/${proof.agentChannelId}`),
        );
      } else {
        expect(f.hangups).not.toContain(
          `/ari/channels/${proof.agentChannelId}`,
        );
      }
      expect(f.dialRequests).toHaveLength(0);
      expect(f.gateway.sendAudio(sessionId, new Uint8Array(160))).toBe(
        "queued",
      );
    } finally {
      pendingRead.resolve({ accepted: true });
      detach();
      f.gateway.stop();
    }
  },
);

it.each([
  "answered",
  "busy",
  "busy-release-unconfirmed",
  "no_answer",
  "reservation-reply-lost",
  "create-reply-lost",
  "created-before-dial-destroyed",
  "origin-reply-lost",
  "preparation-reply-lost",
  "completion-reply-lost",
  "completion-readback-lag",
  "completion-late-after-release",
  "completion-late-agent-unconfirmed",
  "completion-late-caller-ended",
  "completion-late-foreign-proof",
  "completion-no-commit",
  "completion-wins-retirement",
  "retirement-reply-lost",
  "agent-drop",
  "agent-drop-reply-lost",
  "relay-drop",
  "relay-upstream-unconfirmed",
  "caller-drop",
] as const)(
  "drives a claimed operator's call through normal PBX events (%s)",
  async (scenario) => {
    const calls: string[] = [];
    const failures: string[] = [];
    const drops: string[] = [];
    let committedProof: unknown;
    const preparations: unknown[] = [];
    const originReceipts: unknown[] = [];
    let reservedChannelId: string | undefined;
    let completionReads = 0;
    let owner = "coordinator";
    let leaseEpoch = 3;
    const sessionId = "fixture-admitted-call";
    const retireAttempt =
      scenario === "completion-no-commit" ||
      scenario === "completion-wins-retirement" ||
      scenario === "retirement-reply-lost";
    let retired = false;
    const lateCompletion =
      scenario === "completion-late-after-release" ||
      scenario === "completion-late-agent-unconfirmed" ||
      scenario === "completion-late-caller-ended" ||
      scenario === "completion-late-foreign-proof";
    const api = new VoiceApiClient(
      {
        baseUrl: "http://fixture.invalid",
        async fetchImpl(request, init) {
          const path = new URL(String(request)).pathname;
          const operation = path.split("/").at(-1)!;
          calls.push(operation);
          const headers = new Headers(init?.headers);
          expect(headers.get("authorization")).toBe("Bearer workload-token");
          const response = (data: unknown) =>
            Response.json({ success: true, data });
          if (operation === sessionId) {
            if (committedProof !== undefined) completionReads++;
            if (
              scenario === "completion-late-caller-ended" &&
              completionReads === 1
            )
              f.endCarrier();
            if (scenario === "completion-readback-lag" && completionReads === 2)
              return new Response(null, { status: 503 });
            const stale =
              (scenario === "completion-readback-lag" &&
                completionReads === 1) ||
              (lateCompletion && completionReads > 0 && completionReads <= 3);
            return response({
              session: {
                voice_session_id: sessionId,
                control_owner: stale ? "coordinator" : owner,
                dialog_state:
                  !stale && owner === "human"
                    ? "human_controlled"
                    : "handoff_pending",
                media_state: "active",
                lease_epoch: stale ? 3 : leaseEpoch,
                route_profile_version: 7,
                resource_scope_id: "scope-1",
                session_version: stale || owner !== "human" ? 8 : 9,
              },
            });
          }
          if (operation === "capabilities") {
            const requestBody = JSON.parse(String(init?.body));
            expect(requestBody).toMatchObject({
              voiceSessionId: sessionId,
              resourceScopeId: "scope-1",
              scopes: ["session_execute"],
            });
            return response({ token: `session-${requestBody.leaseEpoch}` });
          }
          if (operation === "pbx-handoff-reservation") {
            if (leaseEpoch === 5) {
              expect(headers.get("x-drts-voice-capability")).toBe(
                "Bearer session-5",
              );
              return response({ reservation: null });
            }
            expect(headers.get("x-drts-voice-capability")).toBe(
              "Bearer session-3",
            );
            if (retired) return response({ reservation: null });
            const body = JSON.parse(String(init?.body));
            expect(body).toEqual({
              carrierChannelId: "carrier-1",
              agentChannelId: expect.any(String),
            });
            if (scenario === "reservation-reply-lost") {
              if (reservedChannelId) return response({ reservation: null });
              reservedChannelId = body.agentChannelId as string;
              f.setDetachedChannelReply(reservedChannelId, 404);
              return new Response(null, { status: 502 });
            }
            reservedChannelId = body.agentChannelId as string;
            return response({
              reservation: {
                voice_session_id: sessionId,
                carrier_channel_id: "carrier-1",
                handoff_id: "handoff-1",
                agent_id: "operator-1",
                endpoint_name: "assigned-agent",
                lease_epoch: 3,
                expected_session_version: 8,
                expected_bridge_attempt: 2,
                agent_channel_id: reservedChannelId,
              },
            });
          }
          if (operation === "pbx-dial-origin") {
            expect(headers.get("x-drts-voice-capability")).toBe(
              "Bearer session-3",
            );
            const body = JSON.parse(String(init?.body));
            expect(f.dialRequests).toHaveLength(0);
            const { id, name, creationtime } = f.agentSnapshot();
            expect(id).toBe(reservedChannelId);
            expect(body).toEqual({
              expectedBridgeAttempt: 2,
              expectedSessionVersion: 8,
              agentId: "operator-1",
              proof: {
                carrierChannelId: "carrier-1",
                agentChannelId: id,
                endpointName: "assigned-agent",
                channelName: name,
                channelCreatedAt: creationtime,
              },
            });
            originReceipts.push(body);
            if (scenario === "created-before-dial-destroyed") {
              f.event({
                type: "ChannelDestroyed",
                channel: f.agentSnapshot(),
                cause: 17,
              });
            }
            if (scenario === "origin-reply-lost" && originReceipts.length === 1)
              return new Response(null, { status: 502 });
            return response({ recorded: true });
          }
          if (operation === "pbx-handoff-recovery") {
            if (scenario === "busy-release-unconfirmed" || retired)
              return response({ binding: null });
            if (scenario === "reservation-reply-lost")
              return response({
                binding: {
                  voiceSessionId: sessionId,
                  handoffId: "handoff-1",
                  agentId: "operator-1",
                  expectedBridgeAttempt: 2,
                  leaseEpoch: 3,
                  sessionVersion: 8,
                  state: "planned",
                  proof: {
                    carrierChannelId: "carrier-1",
                    agentChannelId: reservedChannelId,
                    endpointName: "assigned-agent",
                  },
                },
              });
          }
          if (operation === "pbx-completion-prepare") {
            expect(headers.get("x-drts-voice-capability")).toBe(
              "Bearer session-3",
            );
            const body = JSON.parse(String(init?.body));
            expect(originReceipts).toHaveLength(
              scenario === "origin-reply-lost" ? 2 : 1,
            );
            preparations.push(body);
            if (
              scenario === "preparation-reply-lost" &&
              preparations.length === 1
            )
              return new Response(null, { status: 502 });
            return response({ prepared: true });
          }
          if (operation === "pbx-completion") {
            expect(headers.get("x-drts-voice-capability")).toBe(
              "Bearer session-3",
            );
            const body = JSON.parse(String(init?.body));
            expect(preparations).toEqual(
              scenario === "preparation-reply-lost" ? [body, body] : [body],
            );
            committedProof = body.proof;
            if (retireAttempt) return new Response(null, { status: 502 });
            owner = "human";
            leaseEpoch = 4;
            if (
              lateCompletion ||
              scenario === "completion-reply-lost" ||
              scenario === "completion-readback-lag"
            )
              return new Response(null, { status: 502 });
            return response({ session_version: 9, lease_epoch: 4 });
          }
          if (operation === "pbx-drop") {
            expect(headers.get("x-drts-voice-capability")).toBe(
              "Bearer session-4",
            );
            const { leg, proof, agentId, expectedBridgeAttempt } = JSON.parse(
              String(init?.body),
            );
            expect(proof).toMatchObject({
              carrierChannelId: "carrier-1",
              endpointName: "assigned-agent",
            });
            expect(agentId).toBe("operator-1");
            expect(expectedBridgeAttempt).toBe(2);
            drops.push(leg);
            if ((lateCompletion || retireAttempt) && leg === "agent") {
              expect(f.getCurrentAgent()).toBeUndefined();
              owner = "coordinator";
              leaseEpoch = 5;
            }
            if (scenario === "agent-drop-reply-lost") {
              owner = "coordinator";
              leaseEpoch = 5;
              return new Response(null, { status: 502 });
            }
            return response({
              redispatched: leg === "agent",
              session_closed: leg === "caller",
            });
          }
          if (operation === "pbx-drop-receipt") {
            expect(scenario).toBe("agent-drop-reply-lost");
            expect(headers.get("x-drts-voice-capability")).toBe(
              "Bearer session-5",
            );
            expect(JSON.parse(String(init?.body))).toEqual({
              agentId: "operator-1",
              expectedBridgeAttempt: 2,
              priorLeaseEpoch: 4,
              proof: committedProof,
            });
            return response({ redispatched: true });
          }
          if (operation === "pbx-dial-failure") {
            expect(headers.get("x-drts-voice-capability")).toBe(
              "Bearer session-3",
            );
            const body = JSON.parse(String(init?.body));
            if (scenario === "reservation-reply-lost") {
              expect(body).toEqual({
                carrierChannelId: "carrier-1",
                agentId: "operator-1",
                expectedBridgeAttempt: 2,
                reason: "agent_ended",
                planned: {
                  sessionVersion: 8,
                  proof: {
                    carrierChannelId: "carrier-1",
                    agentChannelId: reservedChannelId,
                    endpointName: "assigned-agent",
                  },
                },
              });
              retired = true;
              failures.push(body.reason);
              return response({ status: "unanswered" });
            }
            expect(body).toEqual({
              carrierChannelId: "carrier-1",
              agentId: "operator-1",
              expectedBridgeAttempt: 2,
              reason:
                retireAttempt || scenario === "created-before-dial-destroyed"
                  ? "agent_ended"
                  : scenario === "create-reply-lost"
                    ? "unavailable"
                    : scenario,
              ...(retireAttempt
                ? { prepared: { proof: committedProof, sessionVersion: 8 } }
                : {}),
            });
            failures.push(body.reason);
            if (retireAttempt) {
              expect(f.getCurrentAgent()).toBeUndefined();
              if (scenario === "completion-wins-retirement") {
                owner = "human";
                leaseEpoch = 4;
                return new Response(null, { status: 409 });
              }
              retired = true;
              if (scenario === "retirement-reply-lost" && failures.length === 1)
                return new Response(null, { status: 502 });
            }
            if (scenario === "busy" && failures.length === 1) {
              return Response.json(
                { error: { code: "VOICE_API_UNREACHABLE" } },
                { status: 503 },
              );
            }
            return response({ status: "unanswered" });
          }
          if (operation === "verify") {
            expect(headers.get("x-drts-voice-capability")).toBe(
              "Bearer session-4",
            );
            if (
              lateCompletion ||
              retireAttempt ||
              scenario === "completion-reply-lost" ||
              scenario === "completion-readback-lag"
            ) {
              expect(JSON.parse(String(init?.body)).proof).toEqual(
                committedProof,
              );
            }
            if (scenario === "completion-late-foreign-proof")
              return new Response(null, { status: 409 });
            return response({ session_version: 9 });
          }
          throw new Error(`Unexpected fixture operation ${path}`);
        },
      },
      { getToken: async () => "workload-token" },
    );
    let detach = () => {};
    const f = await pbxWithAdmittedCall(
      "unused-legacy",
      true,
      api,
      (gateway) => {
        detach = attachPbxHandoffWorker(gateway, api);
      },
    );
    try {
      expect(calls).toEqual([]);
      if (scenario === "create-reply-lost") f.loseCreateReply();
      f.mediaSocket.receive(
        "MEDIA_START connection_id:conn-1 channel:WebSocket/conn-1/1 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
      );
      if (scenario === "reservation-reply-lost") {
        await vi.waitFor(() => expect(failures).toEqual(["agent_ended"]), {
          timeout: 4_000,
        });
        expect(f.originRequests).toHaveLength(0);
        expect(f.dialRequests).toHaveLength(0);
        expect(calls).not.toContain("pbx-completion");
        return;
      }
      await vi.waitFor(() => expect(f.originRequests).toHaveLength(1));
      expect(f.originRequests[0]?.searchParams.get("endpoint")).toBe(
        "PJSIP/assigned-agent",
      );
      expect(f.mediaSocket.send).toHaveBeenCalledExactlyOnceWith("FLUSH_MEDIA");
      expect(f.gateway.sendAudio(sessionId, new Uint8Array(160))).toBe(
        "queued",
      );
      if (
        scenario === "create-reply-lost" ||
        scenario === "created-before-dial-destroyed"
      ) {
        const createReplyLost = scenario === "create-reply-lost";
        await vi.waitFor(() =>
          expect(failures).toEqual([
            createReplyLost ? "unavailable" : "agent_ended",
          ]),
        );
        expect(f.dialRequests).toHaveLength(0);
        expect(originReceipts).toHaveLength(createReplyLost ? 0 : 1);
        expect(calls).not.toContain("pbx-completion");
        return;
      }
      await vi.waitFor(() => expect(f.dialRequests).toHaveLength(1));
      if (scenario === "busy-release-unconfirmed") {
        f.rejectAgentHangup();
        f.event({
          type: "ChannelDestroyed",
          channel: f.agentSnapshot(),
          cause: 17,
        });
        await vi.waitFor(() => expect(calls).toContain("pbx-handoff-recovery"));
        expect(f.getCurrentAgent()?.id).toBe(f.agentSnapshot().id);
        expect(failures).toEqual([]);
        expect(calls).not.toContain("pbx-completion");
        expect(f.originRequests).toHaveLength(1);
        return;
      }
      if (scenario === "busy" || scenario === "no_answer") {
        f.event({
          type: "ChannelDestroyed",
          channel: f.agentSnapshot(),
          cause: scenario === "busy" ? 17 : 19,
        });
        await vi.waitFor(() =>
          expect(failures).toEqual(
            scenario === "busy" ? ["busy", "busy"] : ["no_answer"],
          ),
        );
        expect(calls).not.toContain("pbx-completion");
        expect(calls).not.toContain("verify");
        expect(f.getRelay()).toBeUndefined();
        return;
      }
      f.agentAnswer();
      await vi.waitFor(() => expect(f.getRelay()).toBeDefined());
      f.relayStart();
      await vi.waitFor(() =>
        expect(f.openedMedia).toContain("/media/agent-relay"),
      );
      const recovered = vi.fn();
      if (lateCompletion || retireAttempt)
        f.gateway.on("handoff.redispatched", recovered);
      const attemptRetired = vi.fn();
      f.gateway.on("handoff.attempt_retired", attemptRetired);
      if (scenario === "completion-late-agent-unconfirmed")
        f.rejectAgentHangup();
      f.relaySocket.receive(
        "MEDIA_START connection_id:agent-relay channel:WebSocket/agent-relay/2 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
      );
      if (lateCompletion || retireAttempt) {
        await vi.waitFor(() =>
          expect(f.relaySocket.close).toHaveBeenCalledOnce(),
        );
        if (retireAttempt) {
          if (scenario === "completion-wins-retirement") {
            await vi.waitFor(
              () =>
                expect(recovered).toHaveBeenCalledExactlyOnceWith({
                  sessionId,
                }),
              { timeout: 4_000 },
            );
            expect(drops).toEqual(["agent"]);
            expect(attemptRetired).not.toHaveBeenCalled();
            expect(retired).toBe(false);
          } else {
            await vi.waitFor(
              () =>
                expect(attemptRetired).toHaveBeenCalledExactlyOnceWith({
                  sessionId,
                }),
              { timeout: 4_000 },
            );
            expect(drops).toEqual([]);
            expect(recovered).not.toHaveBeenCalled();
            expect(retired).toBe(true);
          }
          expect(failures).toEqual(
            scenario === "retirement-reply-lost"
              ? ["agent_ended", "agent_ended"]
              : ["agent_ended"],
          );
          await vi.waitFor(() =>
            expect(
              calls.filter((entry) => entry === "pbx-handoff-reservation"),
            ).toHaveLength(2),
          );
          expect(f.originRequests).toHaveLength(1);
        } else if (scenario === "completion-late-after-release") {
          await vi.waitFor(
            () =>
              expect(recovered).toHaveBeenCalledExactlyOnceWith({ sessionId }),
            { timeout: 2_500 },
          );
          expect(drops).toEqual(["agent"]);
          expect(calls.filter((entry) => entry === "verify")).toHaveLength(1);
        } else if (scenario === "completion-late-caller-ended") {
          await vi.waitFor(() => expect(drops).toEqual(["caller"]), {
            timeout: 2_500,
          });
          expect(recovered).not.toHaveBeenCalled();
          expect(calls.filter((entry) => entry === "verify")).toHaveLength(1);
        } else if (scenario === "completion-late-foreign-proof") {
          await vi.waitFor(
            () =>
              expect(calls.filter((entry) => entry === "verify")).toHaveLength(
                6,
              ),
            { timeout: 4_000 },
          );
          expect(failures).toEqual([]);
          expect(drops).toEqual([]);
          expect(recovered).not.toHaveBeenCalled();
        } else {
          await vi.waitFor(() =>
            expect(f.readsAfterAgentHangup).toHaveLength(1),
          );
          expect(f.getCurrentAgent()).toBeDefined();
          expect(drops).toEqual([]);
          expect(recovered).not.toHaveBeenCalled();
        }
        expect(
          calls.filter((entry) => entry === "pbx-completion"),
        ).toHaveLength(1);
        if (scenario !== "completion-late-caller-ended")
          expect(f.hangups).not.toContain("/ari/channels/carrier-1");
        const afterRelease = new Uint8Array(160).fill(31);
        f.mediaSocket.receive(afterRelease);
        f.relaySocket.receive(afterRelease);
        expect(f.relaySocket.send).not.toHaveBeenCalledWith(afterRelease);
        expect(f.mediaSocket.send).not.toHaveBeenCalledWith(afterRelease);
        return;
      }
      const order = [
        sessionId,
        "capabilities",
        "pbx-handoff-reservation",
        "pbx-dial-origin",
      ];
      if (scenario === "origin-reply-lost") order.push("pbx-dial-origin");
      order.push("pbx-completion-prepare");
      if (scenario === "preparation-reply-lost")
        order.push("pbx-completion-prepare");
      order.push("pbx-completion");
      if (scenario === "completion-reply-lost")
        order.push(sessionId, "capabilities", "verify");
      if (scenario === "completion-readback-lag")
        order.push(sessionId, sessionId, sessionId, "capabilities", "verify");
      order.push("capabilities", "verify", "pbx-media-ack");
      await vi.waitFor(() => expect(calls).toEqual(order));
      const callerAudio = new Uint8Array(160).fill(15);
      const agentAudio = new Uint8Array(160).fill(25);
      f.mediaSocket.receive(callerAudio);
      f.relaySocket.receive(agentAudio);
      expect(f.relaySocket.send).toHaveBeenCalledWith(callerAudio);
      expect(f.mediaSocket.send).toHaveBeenLastCalledWith(agentAudio);
      f.gateway.emit("call.media_attached", { sessionId });
      f.gateway.emit("media.ready", { sessionId });
      expect(calls).toEqual(order);
      if (scenario === "agent-drop" || scenario === "agent-drop-reply-lost") {
        const redispatch = vi.fn();
        f.gateway.on("handoff.redispatched", redispatch);
        f.event({ type: "StasisEnd", channel: f.agentSnapshot() });
        await vi.waitFor(() =>
          expect(redispatch).toHaveBeenCalledExactlyOnceWith({ sessionId }),
        );
        expect(drops).toEqual(["agent"]);
        if (scenario === "agent-drop-reply-lost") {
          expect(
            calls.filter((entry) => entry === "pbx-drop-receipt"),
          ).toHaveLength(1);
        }
        expect(f.hangups).not.toContain("/ari/channels/carrier-1");
      } else if (scenario === "relay-drop") {
        const cleanup = pendingAnswer();
        f.deferAgentHangup(cleanup.result.then(() => {}));
        const redispatch = vi.fn();
        f.gateway.on("handoff.redispatched", redispatch);
        try {
          f.relaySocket.disconnect();
          await vi.waitFor(() =>
            expect(f.hangups).toContain(
              `/ari/channels/${f.agentSnapshot().id}`,
            ),
          );
          expect(drops).toEqual([]);
          f.event({ type: "StasisEnd", channel: f.agentSnapshot() });
        } finally {
          cleanup.resolve({ accepted: true, connected: true });
        }
        await vi.waitFor(() =>
          expect(redispatch).toHaveBeenCalledExactlyOnceWith({ sessionId }),
        );
        expect(drops).toEqual(["agent"]);
        expect(f.hangups).not.toContain("/ari/channels/carrier-1");
      } else if (scenario === "relay-upstream-unconfirmed") {
        const readCount = f.reads.length;
        f.rejectAgentHangup();
        f.relaySocket.disconnect();
        await vi.waitFor(() =>
          expect(f.reads.length).toBeGreaterThan(readCount),
        );
        expect(drops).toEqual([]);
        expect(f.hangups).not.toContain("/ari/channels/carrier-1");
      } else if (scenario === "caller-drop") {
        f.event({ type: "StasisEnd", channel: f.carrier });
        await vi.waitFor(() => expect(drops).toEqual(["caller"]));
      }
    } finally {
      detach();
      f.gateway.stop();
    }
  },
);

it("lets an existing caller verify the agent during drain and waits for that agent cleanup", async () => {
  const f = await pbxWithAdmittedCall();
  const cleanup = pendingAnswer();
  f.deferAgentHangup(cleanup.result.then(() => {}));
  const signal = AbortSignal.timeout(2_000);
  const drained = f.gateway.drain(2_000, () => false);
  try {
    const dial = f.gateway.dialHumanHandoff(f.sessionId, signal);
    await vi.waitFor(() => expect(f.originRequests).toHaveLength(1));
    f.agentAnswer();
    const answered = await dial;
    expect(answered.status).toBe("answered");
    const callerEnded = f.gateway.controller.handleEvent({
      type: "StasisEnd",
      application: "fixture-voice",
      channel: f.carrier,
    });
    await vi.waitFor(() =>
      expect(f.hangups).toContain(`/ari/channels/${f.agentSnapshot().id}`),
    );
    expect(f.gateway.status).toMatchObject({
      draining: true,
      activeCarrierCalls: 0,
      pendingCarrierWork: true,
    });
    const probe = {};
    expect(await Promise.race([drained, Promise.resolve(probe)])).toBe(probe);
    cleanup.resolve({ accepted: true });
    await callerEnded;
    await expect(drained).resolves.toBe(false);
  } finally {
    cleanup.resolve({ accepted: true });
    await drained;
    f.gateway.stop();
  }
});

it.each([
  "accepted",
  "declined",
  "foreign-and-early-only",
  "damaged-prompt",
  "unconfirmed-dial-failure",
] as const)(
  "collects callback consent only from verified post-prompt input (%s)",
  async (scenario) => {
    // "foreign-and-early-only" lets the real (unmocked) 12s post-playback
    // answer window elapse on its own; needs headroom past vitest's default
    // 5s test timeout.
    const sessionId = "fixture-admitted-call";
    const audio = new Uint8Array(160).fill(11);
    const digest = createHash("sha256").update(audio).digest("hex");
    let reported = false;
    let reports = 0;
    const callbacks = {
      getPrompt: vi.fn<PbxHandoffCallbackPort["getPrompt"]>(
        async (reservation, token) => {
          expect(reported).toBe(true);
          expect(reservation).toMatchObject({
            voiceSessionId: sessionId,
            handoffId: "handoff-callback",
            expectedBridgeAttempt: 2,
          });
          expect(token).toBe("coordinator-capability");
          if (
            scenario === "accepted" &&
            callbacks.getPrompt.mock.calls.length === 1
          )
            throw new Error("lost fixture offer");
          return {
            offerId: "callback-offer-1",
            format: "ulaw",
            audio,
            audioSha256:
              scenario === "damaged-prompt" ? "0".repeat(64) : digest,
          };
        },
      ),
      submitConsent: vi.fn<PbxHandoffCallbackPort["submitConsent"]>(
        async () => {
          if (callbacks.submitConsent.mock.calls.length === 1)
            throw new Error("lost fixture receipt");
        },
      ),
    };
    const api = new VoiceApiClient(
      {
        baseUrl: "http://fixture.invalid",
        async fetchImpl(input, init) {
          const operation = new URL(String(input)).pathname.split("/").at(-1);
          const response = (data: unknown) =>
            Response.json({ success: true, data });
          if (operation === sessionId)
            return response({
              session: {
                voiceSessionId: sessionId,
                controlOwner: "coordinator",
                dialogState: "handoff_pending",
                mediaState: "active",
                leaseEpoch: 3,
                routeProfileVersion: 7,
                resourceScopeId: "scope-1",
              },
            });
          if (operation === "capabilities")
            return response({ token: "coordinator-capability" });
          if (operation === "pbx-handoff-reservation")
            return response({
              reservation: {
                voiceSessionId: sessionId,
                carrierChannelId: "carrier-1",
                handoffId: "handoff-callback",
                agentId: "operator-1",
                endpointName: "assigned-agent",
                leaseEpoch: 3,
                expectedSessionVersion: 8,
                expectedBridgeAttempt: 2,
                agentChannelId: JSON.parse(String(init?.body)).agentChannelId,
              },
            });
          if (operation === "pbx-dial-origin")
            return response({ recorded: true });
          if (operation === "pbx-dial-failure") {
            expect(JSON.parse(String(init?.body)).reason).toBe("no_answer");
            reports += 1;
            if (scenario === "unconfirmed-dial-failure")
              return new Response(null, { status: 502 });
            reported = true;
            return response({ status: "unanswered" });
          }
          throw new Error(`Unexpected fixture operation ${operation}`);
        },
      },
      { getToken: async () => "fixture-worker" },
    );
    let detach = () => {};
    const f = await pbxWithAdmittedCall("unused", false, api, (gateway) => {
      detach = attachPbxHandoffWorker(gateway, api, callbacks);
    });
    try {
      f.mediaSocket.receive(
        "MEDIA_START connection_id:conn-1 channel:WebSocket/conn-1/1 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
      );
      await vi.waitFor(() => expect(f.dialRequests).toHaveLength(1));
      f.event({
        type: "ChannelDestroyed",
        channel: f.agentSnapshot(),
        cause: 19,
      });
      if (scenario === "unconfirmed-dial-failure") {
        await vi.waitFor(() => expect(reports).toBe(3));
        expect(callbacks.getPrompt).not.toHaveBeenCalled();
        return;
      }
      await vi.waitFor(() =>
        expect(callbacks.getPrompt).toHaveBeenCalledTimes(
          scenario === "accepted" ? 2 : 1,
        ),
      );
      const sentMarker = () =>
        f.mediaSocket.send.mock.calls
          .map(([chunk]) => chunk)
          .find(
            (chunk): chunk is string =>
              typeof chunk === "string" &&
              chunk.startsWith("STOP_MEDIA_BUFFERING "),
          );
      if (scenario === "damaged-prompt") {
        expect(sentMarker()).toBeUndefined();
        expect(f.mediaSocket.send).not.toHaveBeenCalledWith(audio);
        return;
      }
      await vi.waitFor(() => expect(sentMarker()).toBeDefined());
      const markerId = sentMarker()!.split(" ")[1];
      const sendDigit = (
        digit: string,
        timestamp: string,
        channel: AriChannel = f.carrier,
        asteriskId = "fixture-pbx",
      ) =>
        f.event({
          type: "ChannelDtmfReceived",
          channel,
          digit,
          timestamp,
          duration_ms: 40,
          asterisk_id: asteriskId,
        });
      sendDigit("1", "2026-05-01T12:00:02.000Z");
      f.mediaSocket.receive(
        "MEDIA_BUFFERING_COMPLETED 99999999-9999-4999-8999-999999999999",
      );
      expect(f.clockRequests).toHaveLength(0);
      f.mediaSocket.receive(`MEDIA_BUFFERING_COMPLETED ${markerId}`);
      await vi.waitFor(() => expect(f.clockRequests).toHaveLength(1));
      const request = f.clockRequests[0]!;
      f.event({
        type: "ChannelVarset",
        channel: f.carrier,
        asterisk_id: "fixture-pbx",
        timestamp: "2026-05-01T12:00:03.000Z",
        variable: request.searchParams.get("variable"),
        value: request.searchParams.get("value"),
      });
      sendDigit("1", "2026-05-01T12:00:03.010Z");
      sendDigit("1", "2026-05-01T12:00:03.100Z", f.agentSnapshot());
      sendDigit(
        "1",
        "2026-05-01T12:00:03.150Z",
        f.carrier,
        "fixture-other-pbx",
      );
      if (scenario === "accepted") {
        sendDigit("1", "2026-05-01T12:00:03.200Z");
        await vi.waitFor(() =>
          expect(callbacks.submitConsent).toHaveBeenCalledTimes(2),
        );
        const [reservation, token, proof] =
          callbacks.submitConsent.mock.calls[0]!;
        expect(callbacks.submitConsent.mock.calls[1]?.slice(0, 3)).toEqual([
          reservation,
          token,
          proof,
        ]);
        expect(proof).toMatchObject({
          offerId: "callback-offer-1",
          audioSha256: digest,
          playback: {
            markerId,
            carrierLegId: "fixture-durable-leg",
            occurredAt: "2026-05-01T12:00:03.000Z",
          },
          input: {
            digit: "1",
            occurredAt: "2026-05-01T12:00:03.200Z",
            asteriskId: "fixture-pbx",
          },
        });
        return;
      }
      if (scenario === "declined") {
        sendDigit("2", "2026-05-01T12:00:03.200Z");
        sendDigit("1", "2026-05-01T12:00:03.250Z");
        await vi.waitFor(() =>
          expect(f.gateway.listenerCount("call.carrier_dtmf")).toBe(0),
        );
      } else {
        // Only wrong-leg/foreign/early digits were ever sent (lines above);
        // none of them count toward consent, so the real 12s post-playback
        // answer window must expire on its own -- forcing a media disconnect
        // here would prove nothing about the timeout path itself.
        await Promise.resolve();
        expect(callbacks.submitConsent).not.toHaveBeenCalled();
        await vi.waitFor(
          () => expect(f.gateway.listenerCount("call.carrier_dtmf")).toBe(0),
          { timeout: 15_000, interval: 100 },
        );
      }
      expect(callbacks.submitConsent).not.toHaveBeenCalled();
    } finally {
      detach();
      f.gateway.stop();
    }
  },
  20_000,
);

describe("UV-PBX-003: durable confirmation uses one repository transaction", () => {
  function transactionFixture(
    failQueueUpdate = false,
    connected = false,
    assigned = false,
    bridgeAttempts = 2,
  ) {
    const time = "2026-05-01T12:00:00Z";
    let session = {
      voice_session_id: "session-1",
      call_id: "call-1",
      provider_call_id: "carrier-1",
      route_profile_version: 7,
      resource_scope_id: "scope-1",
      dialog_state: connected ? "human_controlled" : "handoff_pending",
      control_owner: connected ? "human" : "handoff",
      media_state: "active",
      session_version: 8,
      lease_epoch: 3,
      created_at: time,
      updated_at: time,
      recording_state: "pending",
      last_applied_control_sequence: 5,
      provider_account_id: "fixture-pbx",
      input_epoch: 1,
    };
    let handoff = {
      handoff_id: "handoff-1",
      voice_session_id: session.voice_session_id,
      call_id: session.call_id,
      resource_scope_id: session.resource_scope_id,
      agent_id: "agent-1" as string | null,
      bridge_attempts: bridgeAttempts,
      queue_status: connected
        ? "connected"
        : assigned
          ? "assigned"
          : "bridging",
      summary: null as unknown,
      last_error: null as string | null,
      enqueued_at: time,
      updated_at: time,
      redispatch_count: 0,
    };
    let pendingSession = { ...session };
    let pendingHandoff = { ...handoff };
    let open = false;
    let closeEvents = 0;
    let recordingWork = 0;
    let pendingCloseEvents = 0;
    let pendingRecordingWork = 0;
    let carrierEndedAt: string | null = null;
    let pendingCarrierEndedAt: string | null = null;
    const carrierLegId = "77777777-7777-4777-8777-777777777777";
    const ledger: string[] = [];
    const client = {
      release: vi.fn(),
      query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
        const text = sql.trim();
        if (text === "BEGIN") {
          open = true;
          pendingSession = { ...session };
          pendingHandoff = { ...handoff };
          pendingCloseEvents = closeEvents;
          pendingRecordingWork = recordingWork;
          pendingCarrierEndedAt = carrierEndedAt;
          ledger.push("begin");
          return { rows: [] };
        }
        if (!open)
          throw new Error("Transaction query issued outside BEGIN/COMMIT");
        if (text.startsWith("SET LOCAL")) return { rows: [] };
        if (text.startsWith("SELECT * FROM voice.handoff")) {
          expect(text).toMatch(/FOR UPDATE$/);
          ledger.push("lock handoff");
          return { rows: [pendingHandoff] };
        }
        if (text.startsWith("SELECT * FROM voice.session")) {
          if (text.endsWith("FOR UPDATE")) ledger.push("lock session");
          else {
            expect(
              ledger.at(-1) === "read carrier leg"
                ? ledger.at(-2)
                : ledger.at(-1),
            ).toBe("lock session");
            ledger.push("read locked session");
          }
          return { rows: [pendingSession] };
        }
        if (text.startsWith("SELECT leg_id FROM voice.call_leg")) {
          expect(values).toEqual(["session-1", "fixture-pbx", "carrier-1"]);
          ledger.push("read carrier leg");
          return {
            rows: pendingCarrierEndedAt ? [] : [{ leg_id: carrierLegId }],
          };
        }
        if (text.startsWith("UPDATE crm.phase1_call_sessions c")) {
          expect(values).toEqual(["call-1", "session-1", carrierLegId]);
          expect(pendingCarrierEndedAt).toBeTruthy();
          return { rows: [] };
        }
        if (text.startsWith("UPDATE voice.call_leg")) {
          expect(text).toContain(
            "AND leg_role = 'inbound_carrier' AND ended_at IS NULL",
          );
          expect(values.slice(0, 4)).toEqual([
            carrierLegId,
            "session-1",
            "fixture-pbx",
            "carrier-1",
          ]);
          expect(pendingCarrierEndedAt).toBeNull();
          pendingCarrierEndedAt = String(values[4]);
          ledger.push("end carrier leg");
          return { rows: [{ leg_id: carrierLegId }] };
        }
        if (text.startsWith("SELECT s.call_id, scope.brand_id")) {
          return {
            rows: [
              {
                call_id: "call-1",
                brand_id: "fixture-brand",
                bound_order_id: null,
              },
            ],
          };
        }
        if (text.startsWith("SELECT * FROM voice.resource_scope")) {
          ledger.push("read resource scope");
          return {
            rows: [
              {
                scope_id: "scope-1",
                brand_id: "fixture-brand",
                status: "active",
              },
            ],
          };
        }
        if (text.startsWith("SELECT se.media_epoch"))
          return { rows: [{ epoch: 2 }] };
        if (text.startsWith("INSERT INTO voice.session_event")) {
          expect(values[10]).toBe("call.ended");
          expect(values[1]).toBe(pendingCarrierEndedAt ? carrierLegId : null);
          ledger.push("queue close event");
          pendingCloseEvents++;
          return { rows: [] };
        }
        if (text.startsWith("INSERT INTO voice.work_item")) {
          expect(values[1]).toBe("finalize_recording:ai:session-1");
          ledger.push("queue recording work");
          pendingRecordingWork++;
          return { rows: [] };
        }
        if (text.startsWith("UPDATE voice.session")) {
          ledger.push("update session");
          if (values[2] === "closed") {
            expect(values.slice(0, 6)).toEqual([
              "session-1",
              pendingSession.session_version,
              "closed",
              "ended",
              null,
              null,
            ]);
            pendingSession = {
              ...pendingSession,
              dialog_state: "closed",
              media_state: "ended",
              session_version: pendingSession.session_version + 1,
            };
          } else if (values[2] === "handoff_pending") {
            expect(values.slice(0, 6)).toEqual([
              "session-1",
              9,
              "handoff_pending",
              null,
              "coordinator",
              5,
            ]);
            pendingSession = {
              ...pendingSession,
              control_owner: "coordinator",
              dialog_state: "handoff_pending",
              session_version: 10,
              lease_epoch: 5,
            };
          } else {
            expect(values.slice(0, 6)).toEqual([
              "session-1",
              8,
              "human_controlled",
              null,
              "human",
              4,
            ]);
            pendingSession = {
              ...pendingSession,
              control_owner: "human",
              dialog_state: "human_controlled",
              session_version: 9,
              lease_epoch: 4,
            };
          }
          return { rows: [pendingSession] };
        }
        if (text.startsWith("UPDATE voice.handoff")) {
          ledger.push("update handoff");
          if (values[2] === "queued") {
            expect(values.slice(0, 4)).toEqual([
              "handoff-1",
              "queued",
              "queued",
              null,
            ]);
            pendingHandoff = {
              ...pendingHandoff,
              queue_status: "queued",
              agent_id: null,
              redispatch_count: 1,
              summary: JSON.parse(String(values[8])),
            };
            return { rows: [pendingHandoff] };
          }
          if (values[2] === "unanswered") {
            expect(values.slice(0, 4)).toEqual([
              "handoff-1",
              "queued",
              "unanswered",
              "agent-1",
            ]);
            pendingHandoff = {
              ...pendingHandoff,
              queue_status: "unanswered",
              last_error: String(values[7]),
            };
            return { rows: [pendingHandoff] };
          }
          if (values[2] === "bridging") {
            expect(values.slice(0, 4)).toEqual([
              "handoff-1",
              "claimed",
              "bridging",
              "agent-1",
            ]);
            expect(values[6]).toBe(
              pendingHandoff.bridge_attempts +
                (pendingHandoff.queue_status === "assigned" ? 1 : 0),
            );
            pendingHandoff = {
              ...pendingHandoff,
              queue_status: "bridging",
              bridge_attempts: Number(values[6]),
              summary: JSON.parse(String(values[8])),
            };
            return { rows: [pendingHandoff] };
          }
          const callerDropped = values[2] === "caller_dropped";
          expect(values.slice(0, 4)).toEqual(
            callerDropped
              ? ["handoff-1", "abandoned", "caller_dropped", "agent-1"]
              : ["handoff-1", "active", "connected", "agent-1"],
          );
          if (failQueueUpdate) throw new Error("fixture queue write failed");
          pendingHandoff = {
            ...pendingHandoff,
            queue_status: callerDropped ? "caller_dropped" : "connected",
            summary: JSON.parse(String(values[8])),
          };
          return { rows: [pendingHandoff] };
        }
        if (text === "COMMIT") {
          ledger.push("commit");
          session = pendingSession;
          handoff = pendingHandoff;
          closeEvents = pendingCloseEvents;
          recordingWork = pendingRecordingWork;
          carrierEndedAt = pendingCarrierEndedAt;
          open = false;
          return { rows: [] };
        }
        if (text === "ROLLBACK") {
          ledger.push("rollback");
          open = false;
          return { rows: [] };
        }
        throw new Error(`Unrecognized fixture query: ${sql}`);
      }),
    };
    const database = {
      isEnabled: () => true,
      connect: vi.fn(async () => client),
      query: vi.fn((sql: string, values: readonly unknown[]) => {
        if (sql.includes("SELECT handoff.* FROM voice.handoff AS handoff")) {
          expect(sql).toContain(
            "s.voice_session_id = handoff.voice_session_id AND s.call_id = handoff.call_id",
          );
          expect(sql).toContain(
            "s.dialog_state = 'closed' OR s.media_state = 'ended'",
          );
          return {
            rows:
              session.dialog_state === "closed" ||
              session.media_state === "ended"
                ? []
                : [handoff],
          };
        }
        if (sql.includes("SELECT h.* FROM voice.handoff AS h")) {
          expect(sql).toContain("s.dialog_state = 'handoff_pending'");
          expect(sql).toContain("LIMIT 25");
          const stored = (
            handoff.summary as {
              pbxCarrierRecovery?: {
                principalId: string;
                proof: {
                  channelCreatedAt: string;
                  instance: {
                    entityId: string;
                    startedAt: string;
                    nodeName?: string;
                  };
                };
              };
            } | null
          )?.pbxCarrierRecovery;
          const [principal, entity, startedAt, after, nodeName] = values;
          const original = stored?.proof.instance;
          const sameBoot =
            original?.startedAt === startedAt &&
            (!original?.nodeName || original.nodeName === nodeName);
          const newerBoot =
            typeof startedAt === "string" &&
            original?.nodeName &&
            original.nodeName === nodeName &&
            stored !== undefined &&
            stored.proof.channelCreatedAt < startedAt;
          return {
            rows:
              stored?.principalId === principal &&
              original?.entityId === entity &&
              (sameBoot || newerBoot) &&
              after === null &&
              session.media_state === "active"
                ? [handoff]
                : [],
          };
        }
        if (
          sql.includes("WHERE voice_session_id") &&
          values[0] === session.voice_session_id
        ) {
          return {
            rows: handoff.queue_status === "caller_dropped" ? [] : [handoff],
          };
        }
        throw new Error("Unexpected standalone database query");
      }),
    };
    const sessions = new VoiceSessionRepository(database as never);
    const queueRepository = new VoiceHandoffQueueRepository(database as never);
    const queue = new VoiceHandoffQueueService(queueRepository);
    const recordCallMetricFromSession = vi.fn(() => {
      expect(open).toBe(false);
      ledger.push("report metrics after commit");
    });
    const closeService = new VoiceSessionService(sessions, undefined, {
      recordCallMetricFromSession,
    } as never);
    const service = new VoiceHandoffService(
      sessions,
      closeService,
      new VoiceBookingRepository(database as never),
      queue,
    );
    const command = {
      voiceSessionId: "session-1",
      handoffId: "handoff-1",
      agentId: "agent-1",
      resourceScopeId: "scope-1",
      expectedBridgeAttempt: 2,
      expectedSessionVersion: 8,
      expectedLeaseEpoch: 3,
    };
    return {
      client,
      database,
      service,
      command,
      ledger,
      queueRepository,
      recordCallMetricFromSession,
      carrierEndedAt: () => carrierEndedAt,
      markLegacySessionEnded: () => {
        session = { ...session, media_state: "ended", dialog_state: "closed" };
      },
      closed: () => ({
        media: session.media_state,
        closeEvents,
        recordingWork,
        queue: handoff.queue_status,
      }),
      persisted: () => ({
        owner: session.control_owner,
        status: handoff.queue_status,
      }),
      handoffSummary: () => handoff.summary,
      handoffError: () => handoff.last_error,
      advanceSessionVersion: () => {
        session = { ...session, session_version: session.session_version + 1 };
      },
    };
  }

  it("rejects a previous attempt or a different agent before writing, then commits and replays idempotently", async () => {
    const f = transactionFixture();
    await expect(
      f.service.completeHandoffToHuman({
        ...f.command,
        expectedBridgeAttempt: 1,
      }),
    ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
    await expect(
      f.service.completeHandoffToHuman({
        ...f.command,
        agentId: "other-agent",
      }),
    ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
    expect(f.persisted()).toEqual({ owner: "handoff", status: "bridging" });
    expect(f.ledger).not.toContain("update session");

    const result = await f.service.completeHandoffToHuman(f.command);
    expect(result).toMatchObject({
      controlOwner: "human",
      sessionVersion: 9,
      leaseEpoch: 4,
    });
    expect(f.ledger.slice(-6)).toEqual([
      "begin",
      "lock handoff",
      "lock session",
      "update session",
      "update handoff",
      "commit",
    ]);
    expect(f.persisted()).toEqual({ owner: "human", status: "connected" });
    await expect(f.service.completeHandoffToHuman(f.command)).resolves.toEqual(
      result,
    );
    expect(f.ledger.slice(-4)).toEqual([
      "begin",
      "lock handoff",
      "lock session",
      "commit",
    ]);
    expect(f.database.query).not.toHaveBeenCalled();
    expect(f.client.release).toHaveBeenCalledTimes(4);
  });

  it.each([
    [
      "resource scope",
      { resourceScopeId: "other-scope" },
      "VOICE_HANDOFF_IDENTITY_MISMATCH",
    ],
    ["lease epoch", { expectedLeaseEpoch: 2 }, "VOICE_SESSION_NOT_OWNER"],
    ["session revision", { expectedSessionVersion: 7 }, "VOICE_DRAFT_STALE"],
  ] as const)(
    "leaves both rows intact when the %s differs",
    async (_dimension, change, code) => {
      const f = transactionFixture();
      await expect(
        f.service.completeHandoffToHuman({ ...f.command, ...change }),
      ).rejects.toMatchObject({ code });
      expect(f.ledger).toEqual([
        "begin",
        "lock handoff",
        "lock session",
        "rollback",
      ]);
      expect(f.persisted()).toEqual({ owner: "handoff", status: "bridging" });
      expect(f.database.query).not.toHaveBeenCalled();
    },
  );
  it("rolls back the session-owner write when the queue write fails", async () => {
    const f = transactionFixture(true);
    await expect(f.service.completeHandoffToHuman(f.command)).rejects.toThrow(
      "fixture queue write failed",
    );
    expect(f.ledger).toEqual([
      "begin",
      "lock handoff",
      "lock session",
      "update session",
      "update handoff",
      "rollback",
    ]);
    expect(f.persisted()).toEqual({ owner: "handoff", status: "bridging" });
    expect(f.database.query).not.toHaveBeenCalled();
    expect(f.client.release).toHaveBeenCalledOnce();
  });

  it("requires the current capability, session, agent and carrier before authorizing media", async () => {
    const f = transactionFixture();
    const command = {
      agentId: "agent-1",
      carrierChannelId: "carrier-1",
      expectedBridgeAttempt: 2,
    };
    const workload = {
      actorType: "system",
      principalId: "media-worker",
      scopes: ["voice:capability:issue"],
    } as NonNullable<
      Parameters<VoiceBookingController["verifyPbxHandoffOwner"]>[2]
    >;
    let leaseEpoch = 3;
    let servicePrincipalId = "media-worker";
    const authenticate = vi.fn(
      async ({ authorization }: { authorization: string }) => {
        expect(authorization).toBe("Bearer scoped-fixture");
        return {
          voiceSessionId: "session-1",
          resourceScopeId: "scope-1",
          routeProfileVersion: 7,
          scopes: ["session_execute"],
          servicePrincipalId,
          leaseEpoch,
        };
      },
    );
    const controller = new VoiceBookingController(
      {} as never,
      {} as never,
      undefined,
      undefined,
      { authenticate } as never,
      undefined,
      undefined,
      undefined,
      f.service,
    );
    await expect(
      controller.verifyPbxHandoffOwner(
        "session-1",
        "handoff-1",
        null,
        "Bearer scoped-fixture",
        command,
      ),
    ).rejects.toMatchObject({ code: "VOICE_SCOPE_DENIED" });
    expect(authenticate).not.toHaveBeenCalled();
    await expect(
      controller.verifyPbxHandoffOwner(
        "session-1",
        "handoff-1",
        workload,
        "Bearer scoped-fixture",
        command,
      ),
    ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
    expect(f.ledger).not.toContain("update handoff");

    await f.service.completeHandoffToHuman(f.command);
    await expect(
      controller.verifyPbxHandoffOwner(
        "session-1",
        "handoff-1",
        workload,
        "Bearer scoped-fixture",
        command,
      ),
    ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
    leaseEpoch = 4;
    for (const wrong of [
      { carrierChannelId: "other-carrier" },
      { agentId: "other-agent" },
      { expectedBridgeAttempt: 1 },
    ]) {
      await expect(
        controller.verifyPbxHandoffOwner(
          "session-1",
          "handoff-1",
          workload,
          "Bearer scoped-fixture",
          { ...command, ...wrong },
        ),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
    }
    servicePrincipalId = "other-agent-workload";
    await expect(
      controller.verifyPbxHandoffOwner(
        "session-1",
        "handoff-1",
        workload,
        "Bearer scoped-fixture",
        command,
      ),
    ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
    servicePrincipalId = "media-worker";

    const fetchImpl = vi.fn(
      async (request: RequestInfo | URL, init?: RequestInit) => {
        expect(new URL(String(request)).pathname).toBe(
          "/callcenter/voice/sessions/session-1/handoffs/handoff-1/pbx-owner/verify",
        );
        expect(init?.method).toBe("POST");
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe("Bearer system-fixture");
        const result = await controller.verifyPbxHandoffOwner(
          "session-1",
          "handoff-1",
          workload,
          headers.get("x-drts-voice-capability") ?? "",
          JSON.parse(String(init?.body)),
        );
        return Response.json(result);
      },
    );
    const client = new VoiceApiClient(
      { baseUrl: "http://fixture.invalid", fetchImpl },
      { getToken: async () => "system-fixture" },
    );
    await expect(
      client.verifyPbxHandoffOwner(
        "session-1",
        "handoff-1",
        "scoped-fixture",
        command,
        AbortSignal.timeout(2_000),
      ),
    ).resolves.toEqual({ sessionVersion: 9 });
    expect(f.ledger.slice(-4)).toEqual([
      "begin",
      "lock handoff",
      "lock session",
      "commit",
    ]);
    expect(f.ledger.filter((event) => event === "update handoff")).toHaveLength(
      1,
    );
  });

  it("reserves only the configured endpoint of the claimed operator for the exact carrier", async () => {
    const f = transactionFixture(false, false, true);
    const workload = {
      actorType: "system",
      principalId: "media-worker",
      scopes: ["voice:capability:issue"],
    } as NonNullable<
      Parameters<VoiceBookingController["reservePbxHandoff"]>[1]
    >;
    const authenticate = vi.fn(
      async ({ authorization }: { authorization: string }) => {
        expect(authorization).toBe("Bearer scoped-fixture");
        return {
          voiceSessionId: "session-1",
          resourceScopeId: "scope-1",
          routeProfileVersion: 7,
          scopes: ["session_execute"],
          servicePrincipalId: "media-worker",
          leaseEpoch: 3,
        };
      },
    );
    const controller = new VoiceBookingController(
      {} as never,
      {} as never,
      undefined,
      undefined,
      { authenticate } as never,
      undefined,
      undefined,
      undefined,
      f.service,
    );
    const mapping = {
      brandId: "fixture-brand",
      operatorId: "agent-1",
      endpointName: "agent-sip-1",
    };
    const body = {
      carrierChannelId: "carrier-1",
      agentId: "body-agent",
      endpointName: "body-endpoint",
    };
    try {
      vi.stubEnv(
        "VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS",
        JSON.stringify([mapping, { ...mapping, operatorId: "other-agent" }]),
      );
      const ambiguous = await controller.reservePbxHandoff(
        "session-1",
        workload,
        "Bearer scoped-fixture",
        body,
      );
      expect(ambiguous.data).toEqual({ reservation: null });
      expect(f.persisted().status).toBe("assigned");

      vi.stubEnv(
        "VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS",
        JSON.stringify([mapping]),
      );
      await expect(
        controller.reservePbxHandoff(
          "session-1",
          workload,
          "Bearer scoped-fixture",
          {
            carrierChannelId: "other-carrier",
          },
        ),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
      expect(f.persisted().status).toBe("assigned");

      const fetchImpl = vi.fn(
        async (request: RequestInfo | URL, init?: RequestInit) => {
          expect(new URL(String(request)).pathname).toBe(
            "/callcenter/voice/sessions/session-1/pbx-handoff-reservation",
          );
          const headers = new Headers(init?.headers);
          expect(headers.get("authorization")).toBe("Bearer system-fixture");
          return Response.json(
            await controller.reservePbxHandoff(
              "session-1",
              workload,
              headers.get("x-drts-voice-capability") ?? "",
              JSON.parse(String(init?.body)),
            ),
          );
        },
      );
      const client = new VoiceApiClient(
        { baseUrl: "http://fixture.invalid", fetchImpl },
        { getToken: async () => "system-fixture" },
      );
      await expect(
        client.reservePbxHandoff(
          "session-1",
          "scoped-fixture",
          "carrier-1",
          AbortSignal.timeout(2_000),
        ),
      ).resolves.toEqual({
        reservation: {
          handoffId: "handoff-1",
          voiceSessionId: "session-1",
          carrierChannelId: "carrier-1",
          agentId: "agent-1",
          endpointName: "agent-sip-1",
          expectedBridgeAttempt: 3,
          expectedSessionVersion: 8,
          leaseEpoch: 3,
        },
      });
      expect(f.persisted()).toEqual({ owner: "handoff", status: "bridging" });
      const duplicate = await controller.reservePbxHandoff(
        "session-1",
        workload,
        "Bearer scoped-fixture",
        body,
      );
      expect(duplicate.data).toEqual({ reservation: null });
      expect(
        f.ledger.filter((event) => event === "update handoff"),
      ).toHaveLength(1);
      expect(f.ledger).not.toContain("update session");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("commits the protected, exact PBX proof together with the new human owner", async () => {
    const f = transactionFixture();
    const workload = {
      actorType: "system",
      principalId: "media-worker",
      scopes: ["voice:capability:issue"],
    } as NonNullable<
      Parameters<VoiceBookingController["completePbxHandoff"]>[2]
    >;
    let leaseEpoch = 3;
    const authenticate = vi.fn(async () => ({
      voiceSessionId: "session-1",
      resourceScopeId: "scope-1",
      routeProfileVersion: 7,
      scopes: ["session_execute"],
      servicePrincipalId: "media-worker",
      leaseEpoch,
    }));
    const controller = new VoiceBookingController(
      {} as never,
      {} as never,
      undefined,
      undefined,
      { authenticate } as never,
      undefined,
      undefined,
      undefined,
      f.service,
    );
    const proof = {
      carrierChannelId: "carrier-1",
      endpointName: "agent-sip-1",
      agentChannelId: "11111111-1111-4111-8111-111111111111",
      relayChannelId: "22222222-2222-4222-8222-222222222222",
      bridgeId: "33333333-3333-4333-8333-333333333333",
    };
    const command = {
      agentId: "agent-1",
      expectedBridgeAttempt: 2,
      expectedSessionVersion: 8,
      proof,
    };
    const submit = (body: typeof command) =>
      controller.completePbxHandoff(
        "session-1",
        "handoff-1",
        workload,
        "Bearer coordinator-fixture",
        body,
      );
    try {
      vi.stubEnv(
        "VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS",
        JSON.stringify([
          {
            brandId: "fixture-brand",
            operatorId: "agent-1",
            endpointName: "agent-sip-1",
          },
        ]),
      );
      await expect(
        submit({
          ...command,
          proof: { ...proof, relayChannelId: proof.agentChannelId },
        }),
      ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
      await expect(
        submit({ ...command, proof: { ...proof, endpointName: "other" } }),
      ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
      await expect(submit(command)).rejects.toMatchObject({
        code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
      });
      expect(f.persisted()).toEqual({ owner: "handoff", status: "bridging" });
      expect(f.ledger).not.toContain("update session");
      await expect(
        controller.preparePbxHandoffCompletion(
          "session-1",
          "handoff-1",
          workload,
          "Bearer coordinator-fixture",
          command,
        ),
      ).resolves.toMatchObject({ data: { prepared: true } });
      expect(f.handoffSummary()).toMatchObject({
        pbxPreparedBridge: { bridgeAttempt: 2, proof },
      });
      await expect(
        submit({
          ...command,
          proof: { ...proof, bridgeId: "44444444-4444-4444-8444-444444444444" },
        }),
      ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
      expect(f.ledger).not.toContain("update session");
      await expect(submit(command)).resolves.toMatchObject({
        data: { sessionVersion: 9, leaseEpoch: 4 },
      });
      expect(f.persisted()).toEqual({ owner: "human", status: "connected" });
      expect(f.handoffSummary()).toMatchObject({ pbxBridge: proof });
      expect(f.ledger.slice(-7)).toEqual([
        "begin",
        "lock handoff",
        "lock session",
        "read resource scope",
        "update session",
        "update handoff",
        "commit",
      ]);
      await expect(
        submit({
          ...command,
          proof: { ...proof, bridgeId: "44444444-4444-4444-8444-444444444444" },
        }),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
      expect(f.handoffSummary()).toMatchObject({ pbxBridge: proof });
      const loadConnected = (
        identity = workload,
        carrierChannelId = "carrier-1",
      ) =>
        controller.readRecoverablePbxHandoff(
          "session-1",
          identity,
          "Bearer human-fixture",
          { carrierChannelId },
        );
      await expect(loadConnected()).resolves.toMatchObject({
        data: { binding: null },
      });
      leaseEpoch = 4;
      await expect(
        loadConnected({ ...workload, principalId: "other-workload" }),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
      await expect(
        loadConnected(workload, "other-carrier"),
      ).resolves.toMatchObject({ data: { binding: null } });
      await expect(loadConnected()).resolves.toMatchObject({
        data: {
          binding: {
            voiceSessionId: "session-1",
            handoffId: "handoff-1",
            agentId: "agent-1",
            expectedBridgeAttempt: 2,
            leaseEpoch: 4,
            sessionVersion: 9,
            state: "connected",
            proof,
          },
        },
      });
      expect(f.ledger.slice(-4)).toEqual([
        "begin",
        "lock handoff",
        "lock session",
        "commit",
      ]);
      const verify = (bridgeProof?: typeof proof) =>
        controller.verifyPbxHandoffOwner(
          "session-1",
          "handoff-1",
          workload,
          "Bearer human-fixture",
          {
            agentId: "agent-1",
            expectedBridgeAttempt: 2,
            carrierChannelId: "carrier-1",
            ...(bridgeProof ? { proof: bridgeProof } : {}),
          },
        );
      await expect(verify()).rejects.toMatchObject({
        code: "VOICE_SESSION_NOT_OWNER",
      });
      await expect(
        verify({ ...proof, bridgeId: "44444444-4444-4444-8444-444444444444" }),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
      await expect(verify(proof)).resolves.toMatchObject({
        data: { sessionVersion: 9 },
      });
      const report = (dropProof: typeof proof) =>
        controller.reportPbxHandoffDrop(
          "session-1",
          "handoff-1",
          workload,
          "Bearer human-fixture",
          {
            agentId: "agent-1",
            expectedBridgeAttempt: 2,
            leg: "agent",
            proof: dropProof,
          },
        );
      await expect(
        report({ ...proof, bridgeId: "44444444-4444-4444-8444-444444444444" }),
      ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
      await expect(report(proof)).resolves.toMatchObject({
        data: { redispatched: true, sessionClosed: false },
      });
      expect(f.persisted()).toEqual({ owner: "coordinator", status: "queued" });
      expect(f.ledger.slice(-6)).toEqual([
        "begin",
        "lock handoff",
        "lock session",
        "update session",
        "update handoff",
        "commit",
      ]);
      const receipt = (
        input: Parameters<VoiceBookingController["verifyPbxAgentDrop"]>[4],
      ) =>
        controller.verifyPbxAgentDrop(
          "session-1",
          "handoff-1",
          workload,
          "Bearer coordinator-fixture",
          input,
        );
      const binding = {
        agentId: "agent-1",
        expectedBridgeAttempt: 2,
        priorLeaseEpoch: 4,
        proof,
      };
      await expect(receipt(binding)).rejects.toMatchObject({
        code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
      });
      leaseEpoch = 5;
      for (const wrong of [
        { agentId: "another-agent" },
        { expectedBridgeAttempt: 1 },
        {
          proof: { ...proof, bridgeId: "44444444-4444-4444-8444-444444444444" },
        },
      ]) {
        await expect(receipt({ ...binding, ...wrong })).rejects.toMatchObject({
          code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
        });
      }
      await expect(receipt(binding)).resolves.toMatchObject({
        data: { redispatched: true },
      });
      expect(f.ledger.slice(-4)).toEqual([
        "begin",
        "lock handoff",
        "lock session",
        "commit",
      ]);
      expect(
        f.ledger.filter((entry) => entry === "update handoff"),
      ).toHaveLength(3);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("records a failed reserved dial once and rejects a different or stale outcome", async () => {
    const f = transactionFixture();
    const workload = {
      actorType: "system",
      principalId: "media-worker",
      scopes: ["voice:capability:issue"],
    } as NonNullable<
      Parameters<VoiceBookingController["reportPbxDialFailure"]>[2]
    >;
    const authenticate = vi.fn(async () => ({
      voiceSessionId: "session-1",
      resourceScopeId: "scope-1",
      routeProfileVersion: 7,
      scopes: ["session_execute"],
      servicePrincipalId: "media-worker",
      leaseEpoch: 3,
    }));
    const controller = new VoiceBookingController(
      {} as never,
      {} as never,
      undefined,
      undefined,
      { authenticate } as never,
      undefined,
      undefined,
      undefined,
      f.service,
    );
    const command = {
      agentId: "agent-1",
      carrierChannelId: "carrier-1",
      expectedBridgeAttempt: 2,
      reason: "busy" as const,
    };
    const submit = (
      body: Parameters<VoiceBookingController["reportPbxDialFailure"]>[4],
    ) =>
      controller.reportPbxDialFailure(
        "session-1",
        "handoff-1",
        workload,
        "Bearer coordinator-fixture",
        body,
      );
    await expect(
      submit({ ...command, expectedBridgeAttempt: 1 }),
    ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
    await expect(submit(command)).resolves.toMatchObject({
      data: { status: "unanswered" },
    });
    expect(f.handoffError()).toBe("pbx_dial:busy");
    expect(f.persisted()).toEqual({ owner: "handoff", status: "unanswered" });
    await expect(submit(command)).resolves.toMatchObject({
      data: { status: "unanswered" },
    });
    expect(f.ledger.slice(-4)).toEqual([
      "begin",
      "lock handoff",
      "lock session",
      "commit",
    ]);
    await expect(
      submit({ ...command, reason: "no_answer" }),
    ).rejects.toMatchObject({ code: "VOICE_HANDOFF_INVALID_STATE" });
    expect(f.ledger.filter((event) => event === "update handoff")).toHaveLength(
      1,
    );
    expect(f.ledger).not.toContain("update session");
  });

  it.each([
    "retire-plan",
    "retire-origin",
    "retire",
    "retire-after-input",
    "complete",
  ] as const)(
    "preserves the exact channel for the original attempt (%s)",
    async (outcome) => {
      const f = transactionFixture(false, false, true, 1);
      const workload = {
        actorType: "system",
        principalId: "media-worker",
        scopes: ["voice:capability:issue"],
      } as NonNullable<
        Parameters<VoiceBookingController["reportPbxDialFailure"]>[2]
      >;
      let leaseEpoch = 3;
      const authenticate = vi.fn(async () => ({
        voiceSessionId: "session-1",
        resourceScopeId: "scope-1",
        routeProfileVersion: 7,
        scopes: ["session_execute"],
        servicePrincipalId: "media-worker",
        leaseEpoch,
      }));
      const controller = new VoiceBookingController(
        {} as never,
        {} as never,
        undefined,
        undefined,
        { authenticate } as never,
        undefined,
        undefined,
        undefined,
        f.service,
      );
      const proof = {
        carrierChannelId: "carrier-1",
        endpointName: "agent-sip-1",
        agentChannelId: "11111111-1111-4111-8111-111111111111",
        relayChannelId: "22222222-2222-4222-8222-222222222222",
        bridgeId: "33333333-3333-4333-8333-333333333333",
      };
      const wrong = {
        ...proof,
        bridgeId: "44444444-4444-4444-8444-444444444444",
      };
      const origin = {
        carrierChannelId: proof.carrierChannelId,
        agentChannelId: proof.agentChannelId,
        endpointName: proof.endpointName,
        channelName: "PJSIP/agent-sip-1-00000002",
        channelCreatedAt: "2026-05-01T12:00:01Z",
      };
      const command = {
        agentId: "agent-1",
        expectedBridgeAttempt: 2,
        expectedSessionVersion: 8,
        proof,
      };
      const args = [
        "session-1",
        "handoff-1",
        workload,
        "Bearer scoped-fixture",
      ] as const;
      const read = () =>
        controller.readRecoverablePbxHandoff(
          "session-1",
          workload,
          "Bearer scoped-fixture",
          {
            carrierChannelId: "carrier-1",
          },
        );
      const dialFailure = {
        agentId: "agent-1",
        expectedBridgeAttempt: 2,
        carrierChannelId: "carrier-1",
        reason: "agent_ended" as const,
      };
      const retire = () =>
        controller.reportPbxDialFailure(...args, {
          ...dialFailure,
          prepared: { sessionVersion: 8, proof },
        });
      try {
        vi.stubEnv(
          "VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS",
          JSON.stringify([
            {
              brandId: "fixture-brand",
              operatorId: "agent-1",
              endpointName: "agent-sip-1",
            },
          ]),
        );
        await expect(read()).resolves.toMatchObject({
          data: { binding: null },
        });
        const plan = {
          carrierChannelId: proof.carrierChannelId,
          agentChannelId: proof.agentChannelId,
          endpointName: proof.endpointName,
        };
        await expect(
          controller.reservePbxHandoff(
            "session-1",
            workload,
            "Bearer scoped-fixture",
            {
              carrierChannelId: proof.carrierChannelId,
              agentChannelId: proof.agentChannelId,
            },
          ),
        ).resolves.toMatchObject({
          data: {
            reservation: {
              expectedBridgeAttempt: 2,
              agentChannelId: proof.agentChannelId,
            },
          },
        });
        await expect(read()).resolves.toMatchObject({
          data: {
            binding: {
              state: "planned",
              sessionVersion: 8,
              leaseEpoch: 3,
              proof: plan,
            },
          },
        });
        expect(
          f.ledger.filter((event) => event === "update handoff"),
        ).toHaveLength(1);
        await expect(
          controller.preparePbxHandoffCompletion(...args, command),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        const retirePlan = () =>
          controller.reportPbxDialFailure(...args, {
            ...dialFailure,
            planned: { sessionVersion: 8, proof: plan },
          });
        if (outcome === "retire-plan") {
          await expect(retirePlan()).resolves.toMatchObject({
            data: { status: "unanswered" },
          });
          await expect(retirePlan()).resolves.toMatchObject({
            data: { status: "unanswered" },
          });
          await expect(
            controller.recordPbxDialOrigin(...args, {
              ...command,
              proof: origin,
            }),
          ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
          expect(
            f.ledger.filter((event) => event === "update handoff"),
          ).toHaveLength(2);
          return;
        }
        await expect(
          controller.recordPbxDialOrigin(...args, {
            ...command,
            proof: origin,
          }),
        ).resolves.toMatchObject({ data: { recorded: true } });
        await expect(
          controller.recordPbxDialOrigin(...args, {
            ...command,
            proof: origin,
          }),
        ).resolves.toMatchObject({ data: { recorded: true } });
        await expect(
          controller.recordPbxDialOrigin(...args, {
            ...command,
            proof: { ...origin, channelName: "PJSIP/foreign-00000002" },
          }),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(
          controller.recordPbxDialOrigin(...args, {
            ...command,
            proof: { ...origin, agentChannelId: wrong.bridgeId },
          }),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(
          controller.preparePbxHandoffCompletion(...args, {
            ...command,
            proof: { ...proof, agentChannelId: wrong.bridgeId },
          }),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(
          controller.completePbxHandoff(...args, command),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(read()).resolves.toMatchObject({
          data: {
            binding: {
              state: "originated",
              sessionVersion: 8,
              leaseEpoch: 3,
              proof: origin,
            },
          },
        });
        expect(
          f.ledger.filter((event) => event === "update handoff"),
        ).toHaveLength(2);
        await expect(retirePlan()).rejects.toMatchObject({
          code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
        });
        if (outcome === "retire-origin") {
          const originated = { sessionVersion: 8, proof: origin };
          await expect(
            controller.reportPbxDialFailure(...args, {
              ...dialFailure,
              originated: { ...originated, sessionVersion: 7 },
            }),
          ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
          await expect(
            controller.reportPbxDialFailure(...args, {
              ...dialFailure,
              originated,
            }),
          ).resolves.toMatchObject({ data: { status: "unanswered" } });
          await expect(
            controller.reportPbxDialFailure(...args, {
              ...dialFailure,
              originated,
            }),
          ).resolves.toMatchObject({ data: { status: "unanswered" } });
          await expect(
            controller.completePbxHandoff(...args, command),
          ).rejects.toMatchObject({ code: "VOICE_HANDOFF_INVALID_STATE" });
          expect(
            f.ledger.filter((event) => event === "update handoff"),
          ).toHaveLength(3);
          expect(f.ledger).not.toContain("update session");
          return;
        }
        await expect(
          controller.preparePbxHandoffCompletion(...args, {
            ...command,
            expectedSessionVersion: 7,
          }),
        ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
        await expect(
          controller.preparePbxHandoffCompletion(...args, command),
        ).resolves.toMatchObject({ data: { prepared: true } });
        await expect(
          controller.preparePbxHandoffCompletion(...args, command),
        ).resolves.toMatchObject({ data: { prepared: true } });
        expect(
          f.ledger.filter((event) => event === "update handoff"),
        ).toHaveLength(3);
        expect(f.persisted()).toEqual({ owner: "handoff", status: "bridging" });
        expect(f.ledger).not.toContain("update session");
        await expect(
          controller.preparePbxHandoffCompletion(...args, {
            ...command,
            proof: wrong,
          }),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(
          controller.completePbxHandoff(...args, { ...command, proof: wrong }),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(
          f.service.completeHandoffToHuman(f.command),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(
          controller.reportPbxDialFailure(...args, dialFailure),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(
          controller.reportPbxDialFailure(...args, {
            ...dialFailure,
            prepared: { sessionVersion: 8, proof: wrong },
          }),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(read()).resolves.toMatchObject({
          data: {
            binding: {
              state: "prepared",
              sessionVersion: 8,
              leaseEpoch: 3,
              proof,
            },
          },
        });
        expect(f.ledger.slice(-4)).toEqual([
          "begin",
          "lock handoff",
          "lock session",
          "commit",
        ]);
        if (outcome !== "complete") {
          if (outcome === "retire-after-input") {
            f.advanceSessionVersion();
            await expect(read()).resolves.toMatchObject({
              data: {
                binding: {
                  state: "prepared",
                  sessionVersion: 8,
                  leaseEpoch: 3,
                  proof,
                },
              },
            });
            await expect(
              controller.reportPbxDialFailure(...args, {
                ...dialFailure,
                prepared: { sessionVersion: 9, proof },
              }),
            ).rejects.toMatchObject({
              code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
            });
          }
          await expect(retire()).resolves.toMatchObject({
            data: { status: "unanswered" },
          });
          await expect(retire()).resolves.toMatchObject({
            data: { status: "unanswered" },
          });
          await expect(
            controller.completePbxHandoff(...args, command),
          ).rejects.toMatchObject({ code: "VOICE_HANDOFF_INVALID_STATE" });
          await expect(read()).resolves.toMatchObject({
            data: { binding: null },
          });
          expect(f.persisted()).toEqual({
            owner: "handoff",
            status: "unanswered",
          });
          expect(f.ledger).not.toContain("update session");
        } else {
          await expect(
            controller.completePbxHandoff(...args, command),
          ).resolves.toMatchObject({
            data: { sessionVersion: 9, leaseEpoch: 4 },
          });
          await expect(retire()).rejects.toMatchObject({
            code: "VOICE_SESSION_NOT_OWNER",
          });
          expect(f.persisted()).toEqual({
            owner: "human",
            status: "connected",
          });
          await expect(read()).resolves.toMatchObject({
            data: { binding: null },
          });
          leaseEpoch = 4;
          await expect(read()).resolves.toMatchObject({
            data: {
              binding: {
                state: "connected",
                sessionVersion: 9,
                leaseEpoch: 4,
                proof,
              },
            },
          });
        }
        expect(
          f.ledger.filter((event) => event === "update handoff"),
        ).toHaveLength(4);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([false, true])(
    "allows only one final transition for the reserved attempt (completion first=%s)",
    async (completionFirst) => {
      const f = transactionFixture();
      const retire = () =>
        f.service.reportPbxDialFailure({
          handoffId: "handoff-1",
          voiceSessionId: "session-1",
          carrierChannelId: "carrier-1",
          resourceScopeId: "scope-1",
          routeProfileVersion: 7,
          leaseEpoch: 3,
          agentId: "agent-1",
          expectedBridgeAttempt: 2,
          reason: "agent_ended",
        });
      const complete = () => f.service.completeHandoffToHuman(f.command);
      if (completionFirst) {
        await expect(complete()).resolves.toMatchObject({
          controlOwner: "human",
          leaseEpoch: 4,
        });
        await expect(retire()).rejects.toMatchObject({
          code: "VOICE_SESSION_NOT_OWNER",
        });
        expect(f.persisted()).toEqual({ owner: "human", status: "connected" });
      } else {
        await expect(retire()).resolves.toBeUndefined();
        await expect(complete()).rejects.toMatchObject({
          code: "VOICE_HANDOFF_INVALID_STATE",
        });
        await expect(retire()).resolves.toBeUndefined();
        expect(f.persisted()).toEqual({
          owner: "handoff",
          status: "unanswered",
        });
        expect(f.handoffError()).toBe("pbx_dial:agent_ended");
        expect(f.ledger).not.toContain("update session");
      }
      expect(
        f.ledger.filter((event) => event === "update handoff"),
      ).toHaveLength(1);
    },
  );

  it.each([
    "waiting",
    "human-owned",
    "after-pbx-reboot",
    "operator-local-drop",
  ] as const)(
    "closes persisted carriers only for the original instance and workload (%s)",
    async (state) => {
      const f = transactionFixture();
      let leaseEpoch = 3;
      const workload = {
        actorType: "system",
        principalId: "media-worker",
        scopes: ["voice:capability:issue"],
      } as NonNullable<
        Parameters<VoiceBookingController["bindPbxCarrierRecovery"]>[1]
      >;
      const authenticate = vi.fn(async () => ({
        voiceSessionId: "session-1",
        resourceScopeId: "scope-1",
        routeProfileVersion: 7,
        scopes: ["session_execute"],
        servicePrincipalId: "media-worker",
        leaseEpoch,
      }));
      const controller = new VoiceBookingController(
        {} as never,
        {} as never,
        undefined,
        undefined,
        { authenticate } as never,
        undefined,
        undefined,
        undefined,
        f.service,
      );
      const proof = {
        carrierChannelId: "carrier-1",
        carrierLegId: "77777777-7777-4777-8777-777777777777",
        channelCreatedAt: "2026-05-01T12:00:00.000Z",
        instance: {
          entityId: "02:00:00:00:00:01",
          startedAt: "2026-05-01T11:59:00.000Z",
          ...(state === "after-pbx-reboot"
            ? { nodeName: "drts-pbx-0123456789" }
            : {}),
        },
      };
      const changed = {
        ...proof,
        instance: { ...proof.instance, startedAt: "2026-05-01T11:58:00.000Z" },
      };
      const bind = (input: typeof proof) =>
        controller.bindPbxCarrierRecovery(
          "session-1",
          workload,
          "Bearer scoped-fixture",
          input,
        );
      const payload = {
        carrierChannelId: proof.carrierChannelId,
        carrierLegId: proof.carrierLegId,
        occurredAt: "2026-05-01T12:01:00Z",
      };
      const close = (
        recovery: typeof proof,
        observedInstance?: typeof proof.instance,
      ) =>
        controller.closePbxHandoffCarrier(
          "session-1",
          workload,
          "Bearer scoped-fixture",
          {
            ...payload,
            recovery,
            ...(observedInstance ? { observedInstance } : {}),
          },
        );
      await expect(
        bind({
          ...proof,
          carrierLegId: "88888888-8888-4888-8888-888888888888",
        }),
      ).resolves.toMatchObject({ data: { bound: false } });
      await expect(close(proof)).rejects.toMatchObject({
        code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
      });
      await expect(bind(proof)).resolves.toMatchObject({
        data: { bound: true },
      });
      await expect(bind(proof)).resolves.toMatchObject({
        data: { bound: true },
      });
      await expect(bind(changed)).resolves.toMatchObject({
        data: { bound: false },
      });
      expect(
        f.ledger.filter((event) => event === "update handoff"),
      ).toHaveLength(1);
      const list = (identity = workload, instance = proof.instance) =>
        controller.queryPbxCarrierRecovery(identity, { instance });
      await expect(list()).resolves.toMatchObject({
        data: {
          candidates: [{ voiceSessionId: "session-1", proof }],
          nextHandoffId: null,
        },
      });
      await expect(list(workload, changed.instance)).resolves.toMatchObject({
        data: { candidates: [] },
      });
      await expect(
        list({ ...workload, principalId: "other-workload" }),
      ).resolves.toMatchObject({ data: { candidates: [] } });
      await expect(list({ ...workload, scopes: [] })).rejects.toMatchObject({
        code: "VOICE_SCOPE_DENIED",
      });
      const bridgeProof = {
        carrierChannelId: "carrier-1",
        endpointName: "agent-sip-1",
        agentChannelId: "11111111-1111-4111-8111-111111111111",
        relayChannelId: "22222222-2222-4222-8222-222222222222",
        bridgeId: "33333333-3333-4333-8333-333333333333",
      };
      const committed =
        state === "human-owned" || state === "operator-local-drop";
      if (committed) {
        vi.stubEnv(
          "VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS",
          JSON.stringify([
            {
              brandId: "fixture-brand",
              operatorId: "agent-1",
              endpointName: "agent-sip-1",
            },
          ]),
        );
        try {
          const completion = {
            ...f.command,
            pbx: { routeProfileVersion: 7, proof: bridgeProof },
          };
          await expect(
            f.service.preparePbxHandoffCompletion(completion),
          ).resolves.toEqual({ prepared: true });
          await expect(
            f.service.completeHandoffToHuman(completion),
          ).resolves.toMatchObject({ controlOwner: "human", leaseEpoch: 4 });
        } finally {
          vi.unstubAllEnvs();
        }
        leaseEpoch = 4;
      }
      await expect(close(changed)).rejects.toMatchObject({
        code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
      });
      expect(f.closed()).toEqual({
        media: "active",
        closeEvents: 0,
        recordingWork: 0,
        queue: committed ? "connected" : "bridging",
      });
      expect(f.carrierEndedAt()).toBeNull();
      if (state === "after-pbx-reboot") {
        const later = {
          ...proof.instance,
          startedAt: "2026-05-01T12:00:30.000Z",
        };
        const otherNode = { ...later, nodeName: "drts-pbx-abcdef1234" };
        await expect(list(workload, otherNode)).resolves.toMatchObject({
          data: { candidates: [] },
        });
        await expect(list(workload, later)).resolves.toMatchObject({
          data: { candidates: [{ voiceSessionId: "session-1", proof }] },
        });
        await expect(close(proof, otherNode)).rejects.toMatchObject({
          code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
        });
        await expect(close(proof, changed.instance)).rejects.toMatchObject({
          code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
        });
        await expect(close(proof, later)).resolves.toMatchObject({
          data: { sessionClosed: true },
        });
      } else if (state === "operator-local-drop") {
        await expect(
          controller.reportPbxHandoffDrop(
            "session-1",
            "handoff-1",
            workload,
            "Bearer scoped-fixture",
            {
              agentId: "agent-1",
              expectedBridgeAttempt: 2,
              leg: "caller",
              proof: bridgeProof,
            },
          ),
        ).resolves.toMatchObject({ data: { sessionClosed: true } });
      } else {
        await expect(close(proof)).resolves.toMatchObject({
          data: { sessionClosed: true },
        });
      }
      expect(f.carrierEndedAt()).toEqual(expect.any(String));
      expect(f.closed()).toEqual({
        media: "ended",
        closeEvents: 1,
        recordingWork: 1,
        queue: "caller_dropped",
      });
    },
  );

  it("excludes legacy handoffs when their canonical voice session is already ended", async () => {
    const f = transactionFixture();
    await expect(f.queueRepository.listOpen()).resolves.toHaveLength(1);
    await expect(
      f.queueRepository.findOpenByCallId("call-1"),
    ).resolves.toMatchObject({ handoffId: "handoff-1" });
    f.markLegacySessionEnded();
    await expect(f.queueRepository.listOpen()).resolves.toEqual([]);
    await expect(
      f.queueRepository.findOpenByCallId("call-1"),
    ).resolves.toBeNull();
    expect(f.persisted().status).toBe("bridging");
    expect(f.ledger).not.toContain("update handoff");
  });

  it.each([false, true])(
    "closes the pending carrier and records the same transaction (queue error=%s)",
    async (rejectQueueWrite) => {
      const f = transactionFixture(rejectQueueWrite);
      const workload = {
        actorType: "system",
        principalId: "media-worker",
        scopes: ["voice:capability:issue"],
      } as NonNullable<
        Parameters<VoiceBookingController["closePbxHandoffCarrier"]>[1]
      >;
      let leaseEpoch = 3;
      const authenticate = vi.fn(async () => ({
        voiceSessionId: "session-1",
        resourceScopeId: "scope-1",
        routeProfileVersion: 7,
        scopes: ["session_execute"],
        servicePrincipalId: "media-worker",
        leaseEpoch,
      }));
      const controller = new VoiceBookingController(
        {} as never,
        {} as never,
        undefined,
        undefined,
        { authenticate } as never,
        undefined,
        undefined,
        undefined,
        f.service,
      );
      const binding = {
        carrierChannelId: "carrier-1",
        carrierLegId: "77777777-7777-4777-8777-777777777777",
        occurredAt: "2026-05-01T12:00:03Z",
      };
      const close = (body = binding) =>
        controller.closePbxHandoffCarrier(
          "session-1",
          workload,
          "Bearer scoped-fixture",
          body,
        );
      await expect(
        close({ ...binding, carrierChannelId: "other" }),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
      await expect(
        close({
          ...binding,
          carrierLegId: "88888888-8888-4888-8888-888888888888",
        }),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
      leaseEpoch = 2;
      await expect(close()).rejects.toMatchObject({
        code: "VOICE_SESSION_NOT_OWNER",
      });
      expect(f.closed()).toEqual({
        media: "active",
        closeEvents: 0,
        recordingWork: 0,
        queue: "bridging",
      });
      leaseEpoch = 3;
      if (rejectQueueWrite) {
        await expect(close()).rejects.toThrow("fixture queue write failed");
        expect(f.closed()).toEqual({
          media: "active",
          closeEvents: 0,
          recordingWork: 0,
          queue: "bridging",
        });
        expect(f.carrierEndedAt()).toBeNull();
        expect(f.ledger).toContain("end carrier leg");
        expect(f.recordCallMetricFromSession).not.toHaveBeenCalled();
      } else {
        await expect(close()).resolves.toMatchObject({
          data: { sessionClosed: true },
        });
        await expect(close()).resolves.toMatchObject({
          data: { sessionClosed: false },
        });
        expect(f.closed()).toEqual({
          media: "ended",
          closeEvents: 1,
          recordingWork: 1,
          queue: "caller_dropped",
        });
        expect(f.carrierEndedAt()).toBe("2026-05-01T12:00:03.000Z");
        expect(f.recordCallMetricFromSession).toHaveBeenCalledOnce();
      }
    },
  );

  it.each([false, true])(
    "writes caller close, recording work and queue together (queue error=%s)",
    async (fail) => {
      const f = transactionFixture(fail, true);
      const drop = {
        ...f.command,
        callerStillConnected: false,
        hangupReason: "caller_hangup" as const,
      };
      const active = {
        media: "active",
        closeEvents: 0,
        recordingWork: 0,
        queue: "connected",
      };
      const ended = {
        media: "ended",
        closeEvents: 1,
        recordingWork: 1,
        queue: "caller_dropped",
      };
      const prefix = [
        "begin",
        "lock handoff",
        "lock session",
        "read locked session",
        "queue close event",
        "update session",
        "queue recording work",
        "update handoff",
      ];
      if (fail) {
        await expect(f.service.handlePostBridgeDrop(drop)).rejects.toThrow(
          "fixture queue write failed",
        );
        expect(f.closed()).toEqual(active);
        expect(f.ledger).toEqual([...prefix, "rollback"]);
        expect(f.recordCallMetricFromSession).not.toHaveBeenCalled();
      } else {
        const result = await f.service.handlePostBridgeDrop(drop);
        expect(result).toEqual({
          callerStillConnected: false,
          redispatched: false,
          sessionClosed: true,
        });
        expect(f.closed()).toEqual(ended);
        expect(f.ledger).toEqual([
          ...prefix,
          "commit",
          "report metrics after commit",
        ]);
        await expect(f.service.handlePostBridgeDrop(drop)).resolves.toEqual(
          result,
        );
        expect(f.closed()).toEqual(ended);
        expect(f.ledger.slice(-4)).toEqual([
          "begin",
          "lock handoff",
          "lock session",
          "commit",
        ]);
        expect(f.recordCallMetricFromSession).toHaveBeenCalledOnce();
      }
      expect(f.database.query).not.toHaveBeenCalled();
    },
  );
});

describe("UV-PBX-003: operator claim protects the current bridge attempt", () => {
  const handoff = {
    handoffId: "handoff-1",
    callId: "call-1",
    voiceSessionId: "session-1",
    resourceScopeId: "scope-1",
    reason: "transfer",
  };

  it("allows one concurrent operator claim and preserves the winner through repeated requests", async () => {
    const queue = new VoiceHandoffQueueService();
    await queue.enqueue(handoff);
    const [first, second] = await Promise.allSettled([
      queue.claimSession({ callId: handoff.callId, operatorId: "agent-a" }),
      queue.claimSession({ callId: handoff.callId, operatorId: "agent-b" }),
    ]);
    expect(first).toMatchObject({
      status: "fulfilled",
      value: { assignedAgentId: "agent-a" },
    });
    expect(second).toMatchObject({
      status: "rejected",
      reason: { code: "VOICE_HANDOFF_ALREADY_ASSIGNED" },
    });
    const cti = { requestTransfer: vi.fn(async () => ({ accepted: true })) };
    await queue.requestBridge(handoff.handoffId, cti as never, "fixture");
    await queue.requestBridge(handoff.handoffId, cti as never, "fixture");
    const replay = await queue.enqueue({
      ...handoff,
      reason: "repeated handoff",
      target: "new-queue",
    });
    expect(replay).toMatchObject({
      assignedAgentId: "agent-a",
      status: "bridging",
      bridgeAttempts: 1,
      target: "ops-default-queue",
    });
    const connected = await queue.confirmBridge(handoff.handoffId);
    await expect(
      queue.requestBridge(handoff.handoffId, cti as never, "fixture"),
    ).resolves.toEqual(connected);
    await expect(
      queue.claimSession({ callId: handoff.callId, operatorId: "agent-a" }),
    ).resolves.toEqual(connected);
    await expect(
      queue.claimSession({ callId: handoff.callId, operatorId: "agent-b" }),
    ).rejects.toMatchObject({
      code: "VOICE_HANDOFF_ALREADY_ASSIGNED",
    });
    expect(cti.requestTransfer).toHaveBeenCalledOnce();
  });

  it("permits a new operator once the previous bridge attempt ended unanswered", async () => {
    const queue = new VoiceHandoffQueueService();
    await queue.enqueue(handoff);
    await queue.assignAgent(handoff.handoffId, "agent-a");
    await queue.requestBridge(handoff.handoffId);
    await queue.handleUnanswered(handoff.handoffId);
    await expect(
      queue.claimSession({ callId: handoff.callId, operatorId: "agent-b" }),
    ).resolves.toMatchObject({
      assignedAgentId: "agent-b",
      status: "assigned",
      bridgeAttempts: 1,
    });
    await expect(queue.requestBridge(handoff.handoffId)).resolves.toMatchObject(
      { bridgeAttempts: 2 },
    );
  });

  it("does not publish a competing takeover through the callcenter service", async () => {
    const queue = new VoiceHandoffQueueService();
    const callcenter = new CallcenterService(
      new AuditNotificationService(),
      undefined,
      undefined,
      undefined,
      queue,
    );
    const session = callcenter.openCallSession({
      callType: "booking",
      callerPhone: "0912000111",
      agentId: "initial",
    });
    await queue.enqueue({ ...handoff, callId: session.callId });
    await expect(
      callcenter.takeoverAiCallSession(session.callId, {
        operatorId: "agent-a",
      }),
    ).resolves.toMatchObject({ agentId: "agent-a" });
    await queue.requestBridge(handoff.handoffId);
    await expect(
      callcenter.takeoverAiCallSession(session.callId, {
        operatorId: "agent-b",
      }),
    ).rejects.toMatchObject({ code: "VOICE_HANDOFF_ALREADY_ASSIGNED" });
    expect(callcenter.getCallSession(session.callId)).toMatchObject({
      agentId: "agent-a",
    });
    expect(await queue.getHandoffItem(handoff.handoffId)).toMatchObject({
      assignedAgentId: "agent-a",
      status: "bridging",
      bridgeAttempts: 1,
    });
  });

  it("allows confirmBridge after an operator claim while rejecting unclaimed queued items", async () => {
    const queue = new VoiceHandoffQueueService();
    await queue.enqueue(handoff);
    await expect(queue.confirmBridge(handoff.handoffId)).rejects.toMatchObject({
      code: "VOICE_HANDOFF_INVALID_STATE",
    });
    const claimed = await queue.claimSession({
      callId: handoff.callId,
      operatorId: "OPS-7",
    });
    expect(claimed).toMatchObject({
      status: "assigned",
      assignedAgentId: "OPS-7",
    });
    const connected = await queue.confirmBridge(handoff.handoffId);
    expect(connected).toMatchObject({
      status: "connected",
      assignedAgentId: "OPS-7",
    });
    await expect(queue.confirmBridge(handoff.handoffId)).resolves.toEqual(
      connected,
    );
  });
});

describe("UV-PBX-003: authenticated takeover updates the cold API instance atomically", () => {
  it.each([false, true])(
    "binds the operator and the call-center row (projection failure=%s)",
    async (failWrite) => {
      const seeded = new CallcenterService(
        new AuditNotificationService(),
      ).openCallSession({
        callType: "booking",
        callerPhone: "0912000111",
        agentId: "old-projection",
      });
      let session = { ...seeded, sourceChannel: "voice_agent" };
      let handoff = {
        handoff_id: "handoff-1",
        voice_session_id: "session-1",
        call_id: session.callId,
        resource_scope_id: "scope-1",
        queue_status: "queued",
        agent_id: null as string | null,
        enqueued_at: "2026-05-01T12:00:00Z",
        updated_at: "2026-05-01T12:00:00Z",
        bridge_attempts: 0,
      };
      let pendingSession = { ...session };
      let pendingHandoff = { ...handoff };
      const ledger: string[] = [];
      const query = vi.fn(
        async (sql: string, values: readonly unknown[] = []) => {
          const text = sql.trim();
          if (text === "BEGIN") ledger.push("begin");
          else if (text === "COMMIT") {
            session = pendingSession;
            handoff = pendingHandoff;
            ledger.push("commit");
          } else if (text === "ROLLBACK") {
            pendingHandoff = handoff;
            pendingSession = session;
            ledger.push("rollback");
          } else if (text.startsWith("SELECT pg_advisory_xact_lock")) {
            ledger.push("lock call");
          } else if (
            text.startsWith("SELECT record FROM crm.phase1_call_sessions")
          ) {
            expect(text).toMatch(/FOR UPDATE$/);
            ledger.push("read call");
            return { rows: [{ record: pendingSession }] };
          } else if (text.startsWith("SELECT * FROM voice.session")) {
            ledger.push("read voice session");
            return {
              rows: [
                {
                  call_id: session.callId,
                  resource_scope_id: "scope-1",
                  created_at: "2026-05-01T12:00:00Z",
                  updated_at: "2026-05-01T12:00:00Z",
                },
              ],
            };
          } else if (text.startsWith("SELECT * FROM voice.resource_scope")) {
            ledger.push("read voice scope");
            return {
              rows: [
                {
                  scope_id: "scope-1",
                  brand_id: "fixture-brand",
                  status: "active",
                },
              ],
            };
          } else if (
            text.startsWith("SELECT handoff.* FROM voice.handoff AS handoff")
          ) {
            expect(text).toContain(
              "AND (s.dialog_state = 'closed' OR s.media_state = 'ended')",
            );
            ledger.push("find queue item");
            return { rows: [pendingHandoff] };
          } else if (text.startsWith("SELECT * FROM voice.handoff")) {
            expect(text).toMatch(/FOR UPDATE$/);
            ledger.push("lock queue item");
            return { rows: [pendingHandoff] };
          } else if (text.startsWith("UPDATE voice.handoff")) {
            ledger.push("write queue item");
            expect(values.slice(0, 4)).toEqual([
              "handoff-1",
              "claimed",
              "assigned",
              "authenticated-agent",
            ]);
            pendingHandoff = {
              ...pendingHandoff,
              queue_status: "assigned",
              agent_id: "authenticated-agent",
            };
            return { rows: [pendingHandoff] };
          } else if (text.startsWith("INSERT INTO crm.phase1_call_sessions")) {
            ledger.push("write call");
            if (failWrite) throw new Error("fixture call persistence failed");
            pendingSession = JSON.parse(String(values[4]));
          } else if (!text.startsWith("SET LOCAL")) {
            throw new Error(`Unexpected transaction query: ${text}`);
          }
          return { rows: [] };
        },
      );
      const database = {
        isEnabled: () => true,
        connect: vi.fn(async () => ({ query, release: vi.fn() })),
        query: vi.fn(() => {
          throw new Error("Unexpected standalone database query");
        }),
      };
      const calls = new CallcenterRepository(database as never);
      const queue = new VoiceHandoffQueueService(
        new VoiceHandoffQueueRepository(database as never),
      );
      const service = new CallcenterService(
        new AuditNotificationService(),
        calls,
        new VoiceBookingRepository(database as never),
        undefined,
        queue,
      );
      const controller = new CallcenterController(
        service,
        {} as never,
        {} as never,
        {} as never,
      );
      const identity: BootstrapRequestIdentity = {
        authMode: "jwt_bearer",
        realm: "ops",
        actorType: "ops_user",
        actorId: "authenticated-agent",
        tenantId: "fixture-brand",
        scopes: ["callcenter:write"],
        roles: [],
        roleFamilies: ["ops"],
        requestId: null,
      };
      const body = { operatorId: "body-agent", reason: "takeover" };
      await expect(
        controller.takeoverAiCallSession(
          session.callId,
          { ...identity, scopes: [] },
          body,
        ),
      ).rejects.toMatchObject({ code: "CALLCENTER_TAKEOVER_FORBIDDEN" });
      await expect(
        controller.takeoverAiCallSession(
          session.callId,
          { ...identity, actorType: "ops_observer" },
          body,
        ),
      ).rejects.toMatchObject({ code: "CALLCENTER_TAKEOVER_FORBIDDEN" });
      await expect(
        controller.takeoverAiCallSession(
          session.callId,
          { ...identity, realm: "platform", actorType: "platform_admin" },
          body,
        ),
      ).rejects.toMatchObject({ code: "CALLCENTER_TAKEOVER_FORBIDDEN" });
      await expect(
        controller.takeoverAiCallSession(
          session.callId,
          { ...identity, realm: "system", actorType: "system" },
          body,
        ),
      ).rejects.toMatchObject({ code: "CALLCENTER_TAKEOVER_FORBIDDEN" });
      expect(database.connect).not.toHaveBeenCalled();
      await expect(
        controller.takeoverAiCallSession(
          session.callId,
          { ...identity, tenantId: "other-brand" },
          body,
        ),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED_BRAND" });
      expect(ledger.splice(0)).toEqual([
        "begin",
        "lock call",
        "read call",
        "read voice session",
        "read voice scope",
        "rollback",
      ]);

      const result = controller.takeoverAiCallSession(
        session.callId,
        identity,
        body,
      );
      if (failWrite) {
        await expect(result).rejects.toThrow("fixture call persistence failed");
        expect(handoff.agent_id).toBeNull();
        expect(session.agentId).toBe("old-projection");
      } else {
        await expect(result).resolves.toMatchObject({
          data: { agentId: "authenticated-agent" },
        });
        expect(handoff.agent_id).toBe("authenticated-agent");
        expect(session.agentId).toBe("authenticated-agent");
      }
      expect(ledger).toEqual([
        "begin",
        "lock call",
        "read call",
        "read voice session",
        "read voice scope",
        "find queue item",
        "lock queue item",
        "write queue item",
        "write call",
        failWrite ? "rollback" : "commit",
      ]);
      expect(database.connect).toHaveBeenCalledTimes(2);
      expect(database.query).not.toHaveBeenCalled();
    },
  );
});
