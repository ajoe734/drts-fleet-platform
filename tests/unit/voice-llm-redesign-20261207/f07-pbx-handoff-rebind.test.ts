import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { VoiceCapabilityTokenEnvelope } from "@drts/contracts";
import { attachPbxHandoffWorker } from "../../../apps/voice-media-worker/src/handoff/pbx-handoff-worker";
import type { PbxAnsweredAgentLeg } from "../../../apps/voice-media-worker/src/handoff/pbx-agent-leg";
import type { AriChannel } from "../../../apps/voice-media-worker/src/pbx/ari-events";
import { AriHttpClient } from "../../../apps/voice-media-worker/src/pbx/ari-http-client";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type {
  PbxWebSocketEvent,
  PbxWebSocketLike,
} from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
import type { PbxHandoffReservation } from "../../../apps/voice-media-worker/src/server/voice-api-client";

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
  };
}

async function waitForAssertion(fn: () => void, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      fn();
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw lastError;
}

function makeCapabilityEnvelope(
  token: string,
  voiceSessionId: string,
  leaseEpoch: number,
): VoiceCapabilityTokenEnvelope {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    token,
    tokenType: "Bearer",
    expiresIn: 300,
    claims: {
      iss: "drts_voice_capability_issuer",
      aud: "voice-tool-gateway",
      exp: nowSec + 300,
      iat: nowSec,
      servicePrincipalId: "voice-worker-principal",
      voiceSessionId,
      resourceScopeId: "scope-1",
      routeProfileVersion: 1,
      leaseEpoch,
      scopes: ["session_execute"],
    },
  };
}

describe("F07: PBX handoff worker & gateway rebind after handoff_wait takeover", () => {
  it("rebinds reservation, issues fresh epoch-2 coordinator token, completes, activates, and records media-ack", async () => {
    const gateway = new EventEmitter() as EventEmitter &
      Parameters<typeof attachPbxHandoffWorker>[0];
    const leg: PbxAnsweredAgentLeg = {
      sessionId: "vs-f07-1",
      carrierChannelId: "carrier-1",
      agentChannelId: "agent-chan-1",
    };
    const initialReservation: PbxHandoffReservation = {
      voiceSessionId: "vs-f07-1",
      carrierChannelId: "carrier-1",
      handoffId: "ho-1",
      agentId: "agent-lin",
      endpointName: "PJSIP/agent-lin",
      expectedBridgeAttempt: 1,
      expectedSessionVersion: 4,
      leaseEpoch: 1,
    };
    const prepared = {
      relayConnectionId: "relay-1",
      relayBridgeId: "relay-bridge-1",
      ended: new AbortController().signal,
    };

    const rebindCalls: Array<Record<string, unknown>> = [];
    const bindRecoveryTokens: string[] = [];
    const completedWithTokens: string[] = [];
    const activatedBindings: Array<Record<string, unknown>> = [];

    gateway.fencePendingHumanHandoff = vi.fn(() => true);
    gateway.recoverDetachedPbxHandoff = vi.fn(async () => "finished" as const);
    gateway.bindPbxCarrierRecovery = vi.fn(async (_sid, token) => {
      bindRecoveryTokens.push(token);
    });
    gateway.reserveAndDialHumanHandoff = vi.fn(async () => ({
      status: "answered" as const,
      leg,
      reservation: initialReservation,
    }));
    gateway.rebindReservedHumanHandoff = vi.fn((_leg, update) => {
      rebindCalls.push(update);
      return {
        ...initialReservation,
        leaseEpoch: update.leaseEpoch ?? initialReservation.leaseEpoch,
        expectedSessionVersion:
          update.expectedSessionVersion ??
          initialReservation.expectedSessionVersion,
        expectedBridgeAttempt:
          update.expectedBridgeAttempt ??
          initialReservation.expectedBridgeAttempt,
      };
    });
    gateway.prepareHumanHandoffMedia = vi.fn(async () => prepared as never);
    gateway.completeReservedHumanHandoff = vi.fn(
      async (_leg, _prepared, token) => {
        completedWithTokens.push(token);
        return { sessionVersion: 6, leaseEpoch: 3 };
      },
    );
    gateway.activateHumanHandoffMedia = vi.fn(
      async (_leg, _prepared, binding) => {
        activatedBindings.push(binding as unknown as Record<string, unknown>);
        return { sessionVersion: 6 };
      },
    );
    gateway.discardHumanHandoffLeg = vi.fn(async () => undefined);
    gateway.collectHandoffCallbackConsent = vi.fn(async () => undefined);

    const issuedEpochs: number[] = [];
    const ackCalls: Array<{ token: string; body: unknown }> = [];
    const api: Parameters<typeof attachPbxHandoffWorker>[1] = {
      getSession: vi.fn(async () => ({
        session: {
          voiceSessionId: "vs-f07-1",
          resourceScopeId: "scope-1",
          routeProfileVersion: 1,
          leaseEpoch: 1,
          controlOwner: "ai",
          dialogState: "handoff_wait",
          mediaState: "active",
          sessionVersion: 4,
          confirmationState: "none",
          inputEpoch: 1,
          lastAppliedControlSequence: 0,
        },
      })) as unknown as Parameters<typeof attachPbxHandoffWorker>[1]["getSession"],
      issueCapability: vi.fn(async ({ leaseEpoch }) => {
        issuedEpochs.push(leaseEpoch);
        return makeCapabilityEnvelope(
          `tok-epoch-${leaseEpoch}`,
          "vs-f07-1",
          leaseEpoch,
        );
      }),
      beginPbxHandoffTakeover: vi.fn(async () => ({
        reboundLeaseEpoch: 2,
        session: {
          voiceSessionId: "vs-f07-1",
          leaseEpoch: 2,
          sessionVersion: 5,
          controlOwner: "coordinator",
          dialogState: "handoff_pending",
        },
        handoff: {
          handoffId: "ho-1",
          bridgeAttempts: 2,
          reboundLeaseEpoch: 2,
          handoffStatus: "connecting",
        },
      })),
      reportPbxDialFailure: vi.fn(async () => ({ status: "unanswered" as const })),
      recordPbxMediaAck: vi.fn(async (_sid, _hid, token, body) => {
        ackCalls.push({ token, body });
        return { session: {}, handoff: {} };
      }),
    };

    const stop = attachPbxHandoffWorker(gateway, api);
    try {
      gateway.emit("call.media_attached", { sessionId: "vs-f07-1" });
      gateway.emit("media.ready", { sessionId: "vs-f07-1" });

      await waitForAssertion(() => {
        expect(ackCalls).toHaveLength(1);
      });

      expect(issuedEpochs).toEqual([1, 2, 3]);
      expect(bindRecoveryTokens).toEqual(["tok-epoch-1", "tok-epoch-2"]);
      expect(rebindCalls).toEqual([
        {
          leaseEpoch: 2,
          expectedSessionVersion: 5,
          expectedBridgeAttempt: 2,
        },
      ]);
      expect(completedWithTokens).toEqual(["tok-epoch-2"]);
      expect(activatedBindings).toEqual([
        {
          handoffId: "ho-1",
          agentId: "agent-lin",
          expectedBridgeAttempt: 2,
          capabilityToken: "tok-epoch-3",
        },
      ]);
      expect(ackCalls).toEqual([
        { token: "tok-epoch-3", body: { mediaAckVersion: 1 } },
      ]);
      expect(gateway.discardHumanHandoffLeg).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("reports setup_failed using rebound reservation and rebound epoch-2 token when prepareHumanHandoffMedia fails", async () => {
    const gateway = new EventEmitter() as EventEmitter &
      Parameters<typeof attachPbxHandoffWorker>[0];
    const leg: PbxAnsweredAgentLeg = {
      sessionId: "vs-f07-2",
      carrierChannelId: "carrier-2",
      agentChannelId: "agent-chan-2",
    };
    const initialReservation: PbxHandoffReservation = {
      voiceSessionId: "vs-f07-2",
      carrierChannelId: "carrier-2",
      handoffId: "ho-2",
      agentId: "agent-wu",
      endpointName: "PJSIP/agent-wu",
      expectedBridgeAttempt: 1,
      expectedSessionVersion: 4,
      leaseEpoch: 1,
    };

    gateway.fencePendingHumanHandoff = vi.fn(() => true);
    gateway.recoverDetachedPbxHandoff = vi.fn(async () => "finished" as const);
    gateway.bindPbxCarrierRecovery = vi.fn(async () => undefined);
    gateway.reserveAndDialHumanHandoff = vi.fn(async () => ({
      status: "answered" as const,
      leg,
      reservation: initialReservation,
    }));
    gateway.rebindReservedHumanHandoff = vi.fn((_leg, update) => ({
      ...initialReservation,
      leaseEpoch: update.leaseEpoch ?? initialReservation.leaseEpoch,
      expectedSessionVersion:
        update.expectedSessionVersion ??
        initialReservation.expectedSessionVersion,
      expectedBridgeAttempt:
        update.expectedBridgeAttempt ??
        initialReservation.expectedBridgeAttempt,
    }));
    gateway.prepareHumanHandoffMedia = vi.fn(async () => undefined);
    gateway.completeReservedHumanHandoff = vi.fn(async () => undefined);
    gateway.activateHumanHandoffMedia = vi.fn(async () => undefined);
    gateway.discardHumanHandoffLeg = vi.fn(async () => undefined);
    gateway.collectHandoffCallbackConsent = vi.fn(async () => undefined);

    const failureCalls: Array<{
      reservation: PbxHandoffReservation;
      token: string;
      reason: string;
    }> = [];
    const api: Parameters<typeof attachPbxHandoffWorker>[1] = {
      getSession: vi.fn(async () => ({
        session: {
          voiceSessionId: "vs-f07-2",
          resourceScopeId: "scope-2",
          routeProfileVersion: 1,
          leaseEpoch: 1,
          controlOwner: "ai",
          dialogState: "handoff_wait",
          mediaState: "active",
          sessionVersion: 4,
          confirmationState: "none",
          inputEpoch: 1,
          lastAppliedControlSequence: 0,
        },
      })) as unknown as Parameters<typeof attachPbxHandoffWorker>[1]["getSession"],
      issueCapability: vi.fn(async ({ leaseEpoch }) =>
        makeCapabilityEnvelope(
          `tok-epoch-${leaseEpoch}`,
          "vs-f07-2",
          leaseEpoch,
        ),
      ),
      beginPbxHandoffTakeover: vi.fn(async () => ({
        reboundLeaseEpoch: 2,
        session: {
          voiceSessionId: "vs-f07-2",
          leaseEpoch: 2,
          sessionVersion: 5,
        },
        handoff: {
          handoffId: "ho-2",
          bridgeAttempts: 2,
        },
      })),
      reportPbxDialFailure: vi.fn(async (reservation, token, reason) => {
        failureCalls.push({ reservation, token, reason });
        return { status: "unanswered" as const };
      }),
    };

    const stop = attachPbxHandoffWorker(gateway, api);
    try {
      gateway.emit("call.media_attached", { sessionId: "vs-f07-2" });
      gateway.emit("media.ready", { sessionId: "vs-f07-2" });

      await waitForAssertion(() => {
        expect(failureCalls).toHaveLength(1);
      });

      expect(failureCalls[0]).toEqual({
        reservation: {
          ...initialReservation,
          leaseEpoch: 2,
          expectedSessionVersion: 5,
          expectedBridgeAttempt: 2,
        },
        token: "tok-epoch-2",
        reason: "setup_failed",
      });
      expect(gateway.discardHumanHandoffLeg).toHaveBeenCalledWith(leg);
    } finally {
      stop();
    }
  });

  it("real PbxGateway.rebindReservedHumanHandoff updates reservedAnswers so completeReservedHumanHandoff submits post-takeover attempt/version and passes epoch check", async () => {
    const app = "drts-voice";
    const sessionId = "vs-real-1";
    const carrier = {
      id: "carrier-1",
      name: "PJSIP/carrier-trunk-0001",
      creationtime: "2026-12-08T09:00:00Z",
    };
    const ariSocket = mockSocket();
    const mediaSocket = mockSocket();
    const relaySocket = mockSocket();
    const openedMedia: string[] = [];
    const bridgeMembers = new Map<string, Set<string>>();
    let agent: AriChannel | undefined;
    let relay: AriChannel | undefined;
    let relayArgs: string[] = [];

    const ari = new AriHttpClient({
      baseUrl: "http://ari.invalid",
      ariUsername: "u",
      ariPassword: "p",
      async fetchImpl(input, init) {
        const url = new URL(String(input));
        const path = url.pathname;
        const noContent = () => new Response(null, { status: 204 });
        if (init?.method === "GET" && path === "/ari/asterisk/info") {
          return Response.json({
            system: { entity_id: "02:00:00:00:00:01" },
            status: { startup_time: "2026-12-08T08:59:00.000Z" },
          });
        }
        if (init?.method === "POST" && path === `/ari/channels/${carrier.id}/variable`) {
          return noContent();
        }
        if (init?.method === "DELETE") {
          return noContent();
        }
        if (path === "/ari/bridges") {
          const id = url.searchParams.get("bridgeId")!;
          bridgeMembers.set(id, new Set());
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
          if (path.endsWith("/addChannel")) members?.add(channel);
          else members?.delete(channel);
          return noContent();
        }
        if (init?.method === "GET" && path.startsWith("/ari/bridges/")) {
          const id = decodeURIComponent(path.split("/").at(-1)!);
          return Response.json({
            id,
            bridge_type: "mixing",
            channels: [...(bridgeMembers.get(id) ?? [])],
          });
        }
        if (path.endsWith("/answer")) return noContent();
        if (path === "/ari/channels/externalMedia") {
          const data = url.searchParams.get("data");
          if (data?.startsWith("drts-agent-relay-")) {
            relayArgs = [data];
            relay = {
              id: url.searchParams.get("channelId")!,
              name: "WebSocket/agent-relay/2",
              creationtime: "2026-12-08T09:00:02Z",
              channelvars: { MEDIA_WEBSOCKET_CONNECTION_ID: "agent-relay" },
            };
            return Response.json(relay);
          }
          return Response.json({
            id: url.searchParams.get("channelId") ?? "media-1",
            name: "WebSocket/conn-1/1",
            channelvars: { MEDIA_WEBSOCKET_CONNECTION_ID: "conn-1" },
          });
        }
        if (init?.method === "POST" && path.endsWith("/dial")) {
          return noContent();
        }
        if (init?.method === "POST" && url.searchParams.has("endpoint")) {
          agent = {
            id: url.searchParams.get("channelId")!,
            creationtime: "2026-12-08T09:00:01Z",
            name: `${url.searchParams.get("endpoint")}-00000002`,
            state: "Down",
          };
          ariSocket.receive(
            JSON.stringify({
              application: app,
              type: "StasisStart",
              channel: agent,
              args: ["drts-handoff", sessionId, agent.id],
            }),
          );
          return Response.json(agent);
        }
        if (init?.method === "GET" && agent && path === `/ari/channels/${agent.id}`) {
          return Response.json({ ...agent, state: "Up" });
        }
        if (init?.method === "GET" && relay && path === `/ari/channels/${relay.id}`) {
          return Response.json(relay);
        }
        if (init?.method === "GET" && path === `/ari/channels/${carrier.id}`) {
          return Response.json({ ...carrier, state: "Up" });
        }
        throw new Error(`Unexpected fixture ARI request ${init?.method} ${path}`);
      },
    });

    const prepareCalls: Array<{ token: string; command: Record<string, unknown> }> = [];
    const completeCalls: Array<{ token: string; command: Record<string, unknown> }> = [];
    const readCommittedCheck = vi.fn();

    const handoffApi = {
      reservePbxHandoff: vi.fn(
        async (
          sid: string,
          _token: string,
          carrierChannelId: string,
          _signal: AbortSignal,
          agentChannelId?: string,
        ) => ({
          reservation: {
            voiceSessionId: sid,
            carrierChannelId,
            handoffId: "ho-real-1",
            agentId: "agent-lin",
            agentChannelId,
            endpointName: "agent-lin",
            expectedBridgeAttempt: 1,
            expectedSessionVersion: 4,
            leaseEpoch: 1,
          },
        }),
      ),
      recordPbxDialOrigin: vi.fn(async () => ({ recorded: true })),
      preparePbxHandoffCompletion: vi.fn(
        async (_sid, _hid, token: string, command: Record<string, unknown>) => {
          prepareCalls.push({ token, command });
          return { prepared: true };
        },
      ),
      completePbxHandoff: vi.fn(
        async (_sid, _hid, token: string, command: Record<string, unknown>) => {
          completeCalls.push({ token, command });
          return { sessionVersion: 6, leaseEpoch: 3 };
        },
      ),
      verifyPbxHandoffOwner: vi.fn(async () => ({ sessionVersion: 6 })),
      getSession: readCommittedCheck,
      issueCapability: vi.fn(),
    };

    const gateway = new PbxGateway(
      {
        stasisAppName: app,
        carrierEndpointName: "carrier-trunk",
        negotiatedFormat: "ulaw",
        handoffAgentEndpointName: "agent-lin",
        ariHttpBaseUrl: "http://ari.invalid",
        ariWsBaseUrl: "ws://ari.invalid",
        ariUsername: "u",
        ariPassword: "p",
      },
      ari,
      {
        admitCall: vi.fn(async () => ({
          sessionId,
          callAuthorityToken: "call-auth-1",
          lineCapability: makeCapabilityEnvelope("line-cap-1", sessionId, 1),
          recordingEligible: false,
          carrierLegId: "durable-leg-1",
        })),
      },
      (address) => {
        const path = new URL(address).pathname;
        openedMedia.push(path);
        return path === "/media/agent-relay" ? relaySocket : mediaSocket;
      },
      () => ariSocket,
      undefined,
      handoffApi as unknown as ConstructorParameters<typeof PbxGateway>[6],
    );

    gateway.start();
    ariSocket.open();

    await gateway.controller.handleEvent({
      type: "StasisStart",
      application: app,
      channel: carrier,
      args: ["did-1"],
    });
    await gateway.controller.handleEvent({
      type: "StasisStart",
      application: app,
      channel: { id: "media-1", name: "WebSocket/conn-1/1" },
      args: [sessionId],
    });
    mediaSocket.open();
    mediaSocket.receive(
      "MEDIA_START connection_id:conn-1 channel:WebSocket/conn-1/1 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
    );

    const signal = new AbortController().signal;
    const dialPromise = gateway.reserveAndDialHumanHandoff(
      sessionId,
      { capabilityToken: "tok-epoch-1", leaseEpoch: 1 },
      signal,
    );

    await waitForAssertion(() => {
      expect(agent).toBeDefined();
    });

    ariSocket.receive(
      JSON.stringify({
        application: app,
        type: "ChannelStateChange",
        channel: { ...agent!, state: "Up" },
        args: ["drts-handoff", sessionId, agent!.id],
      }),
    );

    const dialResult = await dialPromise;
    expect(dialResult.status).toBe("answered");
    if (dialResult.status !== "answered") {
      throw new Error("Expected answered dial result");
    }

    const rebound = gateway.rebindReservedHumanHandoff(dialResult.leg, {
      leaseEpoch: 2,
      expectedSessionVersion: 5,
      expectedBridgeAttempt: 2,
    });
    expect(rebound).toMatchObject({
      leaseEpoch: 2,
      expectedSessionVersion: 5,
      expectedBridgeAttempt: 2,
    });

    const prepPromise = gateway.prepareHumanHandoffMedia(dialResult.leg, signal);
    await waitForAssertion(() => {
      expect(relay).toBeDefined();
    });
    ariSocket.receive(
      JSON.stringify({
        application: app,
        type: "StasisStart",
        channel: relay!,
        args: relayArgs,
      }),
    );
    await waitForAssertion(() => {
      expect(openedMedia).toContain("/media/agent-relay");
    });
    relaySocket.open();
    relaySocket.receive(
      "MEDIA_START connection_id:agent-relay channel:WebSocket/agent-relay/2 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
    );

    const prepared = await prepPromise;
    expect(prepared).toBeDefined();

    const completion = await gateway.completeReservedHumanHandoff(
      dialResult.leg,
      prepared!,
      "tok-epoch-2",
      signal,
    );
    expect(completion).toEqual({ sessionVersion: 6, leaseEpoch: 3 });
    expect(prepareCalls[0]?.token).toBe("tok-epoch-2");
    expect(prepareCalls[0]?.command).toMatchObject({
      expectedBridgeAttempt: 2,
      expectedSessionVersion: 5,
      agentId: "agent-lin",
    });
    expect(completeCalls[0]?.token).toBe("tok-epoch-2");
    expect(completeCalls[0]?.command).toMatchObject({
      expectedBridgeAttempt: 2,
      expectedSessionVersion: 5,
      agentId: "agent-lin",
    });
    // Passed primary completion epoch check (6 === 5+1, 3 === 2+1) without needing recovery fallback
    expect(readCommittedCheck).not.toHaveBeenCalled();

    const activation = await gateway.activateHumanHandoffMedia(
      dialResult.leg,
      prepared!,
      {
        handoffId: "ho-real-1",
        agentId: "agent-lin",
        expectedBridgeAttempt: 2,
        capabilityToken: "tok-epoch-3",
      },
      signal,
    );
    expect(activation).toEqual({ sessionVersion: 6 });

    gateway.stop();
  });

  it("preserves legacy handoff_pending path without calling beginPbxHandoffTakeover", async () => {
    const gateway = new EventEmitter() as EventEmitter &
      Parameters<typeof attachPbxHandoffWorker>[0];
    const leg: PbxAnsweredAgentLeg = {
      sessionId: "vs-f07-legacy",
      carrierChannelId: "carrier-leg",
      agentChannelId: "agent-chan-leg",
    };
    const reservation: PbxHandoffReservation = {
      voiceSessionId: "vs-f07-legacy",
      carrierChannelId: "carrier-leg",
      handoffId: "ho-leg",
      agentId: "agent-chen",
      endpointName: "PJSIP/agent-chen",
      expectedBridgeAttempt: 1,
      expectedSessionVersion: 2,
      leaseEpoch: 2,
    };

    gateway.fencePendingHumanHandoff = vi.fn(() => true);
    gateway.recoverDetachedPbxHandoff = vi.fn(async () => "finished" as const);
    gateway.bindPbxCarrierRecovery = vi.fn(async () => undefined);
    gateway.reserveAndDialHumanHandoff = vi.fn(async () => ({
      status: "answered" as const,
      leg,
      reservation,
    }));
    gateway.rebindReservedHumanHandoff = vi.fn();
    gateway.prepareHumanHandoffMedia = vi.fn(async () => ({
      relayConnectionId: "relay-leg",
      relayBridgeId: "relay-bridge-leg",
      ended: new AbortController().signal,
    }) as never);
    gateway.completeReservedHumanHandoff = vi.fn(async () => ({
      sessionVersion: 3,
      leaseEpoch: 3,
    }));
    gateway.activateHumanHandoffMedia = vi.fn(async () => ({
      sessionVersion: 3,
    }));
    gateway.discardHumanHandoffLeg = vi.fn(async () => undefined);
    gateway.collectHandoffCallbackConsent = vi.fn(async () => undefined);

    const beginTakeover = vi.fn();
    const ackCalls: unknown[] = [];
    const api: Parameters<typeof attachPbxHandoffWorker>[1] = {
      getSession: vi.fn(async () => ({
        session: {
          voiceSessionId: "vs-f07-legacy",
          resourceScopeId: "scope-leg",
          routeProfileVersion: 1,
          leaseEpoch: 2,
          controlOwner: "coordinator",
          dialogState: "handoff_pending",
          mediaState: "active",
          sessionVersion: 2,
          confirmationState: "none",
          inputEpoch: 1,
          lastAppliedControlSequence: 0,
        },
      })) as unknown as Parameters<typeof attachPbxHandoffWorker>[1]["getSession"],
      issueCapability: vi.fn(async ({ leaseEpoch }) =>
        makeCapabilityEnvelope(
          `tok-leg-${leaseEpoch}`,
          "vs-f07-legacy",
          leaseEpoch,
        ),
      ),
      beginPbxHandoffTakeover: beginTakeover,
      reportPbxDialFailure: vi.fn(async () => ({ status: "unanswered" as const })),
      recordPbxMediaAck: vi.fn(async (_sid, _hid, _tok, body) => {
        ackCalls.push(body);
        return { session: {}, handoff: {} };
      }),
    };

    const stop = attachPbxHandoffWorker(gateway, api);
    try {
      gateway.emit("call.media_attached", { sessionId: "vs-f07-legacy" });
      gateway.emit("media.ready", { sessionId: "vs-f07-legacy" });

      await waitForAssertion(() => {
        expect(ackCalls).toHaveLength(1);
      });

      expect(beginTakeover).not.toHaveBeenCalled();
      expect(gateway.rebindReservedHumanHandoff).not.toHaveBeenCalled();
      expect(gateway.completeReservedHumanHandoff).toHaveBeenCalledWith(
        leg,
        expect.anything(),
        "tok-leg-2",
        expect.any(AbortSignal),
      );
    } finally {
      stop();
    }
  });
});
