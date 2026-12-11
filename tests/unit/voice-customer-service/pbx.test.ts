import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { VoiceCapabilityTokenEnvelope } from "@drts/contracts";

import {
  HandoffAudioCoordinator,
  type BridgeCallResult,
} from "../../../apps/voice-media-worker/src/handoff/handoff-audio-coordinator";
import { attachPbxHandoffWorker } from "../../../apps/voice-media-worker/src/handoff/pbx-handoff-worker";
import {
  PbxAgentLegs,
  type PbxAnsweredAgentLeg,
  type PbxPreparedAgentBridge,
} from "../../../apps/voice-media-worker/src/handoff/pbx-agent-leg";
import { VoiceMediaOutputFence } from "../../../apps/voice-media-worker/src/media/output-fence";
import type { AriClient } from "../../../apps/voice-media-worker/src/pbx/ari-client";
import type { AriChannel, AriEvent } from "../../../apps/voice-media-worker/src/pbx/ari-events";
import type { PbxHandoffReservation } from "../../../apps/voice-media-worker/src/server/voice-api-client";

/**
 * VCS-PBX-001: ARI 邊界 replay 測失敗/失聯/late reply；connected 不等於
 * reserve 或 DB owner。This file exercises the production ARI-boundary
 * state machines directly (`PbxAgentLegs`, `HandoffAudioCoordinator`,
 * `attachPbxHandoffWorker`'s `processHandoff`) against fake `AriClient`/
 * `VoiceApiClient`-shaped doubles -- only the real external boundary
 * (Asterisk's own ARI HTTP/event-stream, and apps/api's durable session/
 * handoff store) is ever mocked, never this package's own correlation or
 * fail-closed logic. `PbxGateway`/`StasisCallController`'s own ARI-wire
 * replay/recovery paths that call through these same two state machines
 * are already covered end-to-end against a real `AriHttpClient` fixture by
 * `tests/unit/voice-native-sip-gcp/uv-pbx-003.test.ts` (unchanged by this
 * task) -- this file does not duplicate that harness.
 */

const APP = "fixture-voice";
const SESSION_ID = "fixture-session";
const CARRIER_CHANNEL_ID = "carrier-1";

function fakeAri(overrides: Partial<AriClient> = {}): AriClient {
  return {
    answerChannel: vi.fn(async () => undefined),
    hangupChannel: vi.fn(async () => undefined),
    createBridge: vi.fn(async (id: string) => ({ id })),
    addChannelToBridge: vi.fn(async () => undefined),
    removeChannelFromBridge: vi.fn(async () => undefined),
    destroyBridge: vi.fn(async () => undefined),
    createExternalMediaChannel: vi.fn(async () => {
      throw new Error("fixture: createExternalMediaChannel not used by this suite");
    }),
    // `dial()` requires `getChannel` to exist on every code path (it
    // re-reads the channel live before granting a lease) -- a default
    // stub keeps every test below that in standard for that invariant.
    getChannel: vi.fn(async (id: string) => {
      throw new Error(`fixture: no getChannel stub configured for ${id}`);
    }),
    ...overrides,
  };
}

function agentChannel(id: string, endpointName: string, state = "Down"): AriChannel {
  return {
    id,
    name: `PJSIP/${endpointName}-aaaaaaaa`,
    creationtime: "2026-01-01T00:00:00.000Z",
    state,
  };
}

describe("VCS-PBX-001: ARI boundary replay -- PbxAgentLegs (pbx-agent-leg.ts)", () => {
  it("replays a real ARI cause code into a terminal busy/no_answer outcome and still cleans up the originated leg", async () => {
    const endpointName = "agents";
    let originated: AriChannel | undefined;
    const originateHandoffChannel = vi.fn(async (params: { channelId: string }) => {
      originated = agentChannel(params.channelId, endpointName);
      return originated;
    });
    const ari = fakeAri({ originateHandoffChannel });
    const legs = new PbxAgentLegs(ari, APP);

    const dial = legs.dial(SESSION_ID, CARRIER_CHANNEL_ID, endpointName, () => true, AbortSignal.timeout(2_000));
    await vi.waitFor(() => expect(originateHandoffChannel).toHaveBeenCalledTimes(1));
    // Asterisk's own cause number for "User busy" (causes.h, cause 17) --
    // delivered as a ChannelDestroyed ARI event, the real wire boundary.
    expect(legs.observe({ type: "ChannelDestroyed", application: APP, channel: originated!, cause: 17 } as AriEvent)).toBe(true);

    await expect(dial).resolves.toEqual({ status: "busy" });
    expect(ari.hangupChannel).toHaveBeenCalledWith(originated!.id);
  });

  it("ignores a late/duplicate answered event replayed after the attempt already resolved terminal", async () => {
    const endpointName = "agents";
    let originated: AriChannel | undefined;
    const originateHandoffChannel = vi.fn(async (params: { channelId: string }) => {
      originated = agentChannel(params.channelId, endpointName);
      return originated;
    });
    const ari = fakeAri({ originateHandoffChannel });
    const legs = new PbxAgentLegs(ari, APP);

    const dial = legs.dial(SESSION_ID, CARRIER_CHANNEL_ID, endpointName, () => true, AbortSignal.timeout(2_000));
    await vi.waitFor(() => expect(originateHandoffChannel).toHaveBeenCalledTimes(1));
    legs.observe({ type: "ChannelDestroyed", application: APP, channel: originated!, cause: 19 } as AriEvent);
    await expect(dial).resolves.toEqual({ status: "no_answer" });

    // A redelivered/late StasisStart for the exact same (already-retired)
    // channel must never flip a settled result -- and must not throw,
    // since the attempt bookkeeping for this channel id is already gone.
    expect(() =>
      legs.observe({
        type: "StasisStart",
        application: APP,
        args: ["drts-handoff", SESSION_ID, originated!.id],
        channel: { ...originated!, state: "Up" },
      } as AriEvent),
    ).not.toThrow();
  });

  it("rejects a concurrent dial for the same session as dial_in_progress without a second ARI origination", async () => {
    const endpointName = "agents";
    let originated: AriChannel | undefined;
    const originateHandoffChannel = vi.fn(async (params: { channelId: string }) => {
      originated = agentChannel(params.channelId, endpointName);
      return originated;
    });
    const ari = fakeAri({ originateHandoffChannel });
    const legs = new PbxAgentLegs(ari, APP);

    const first = legs.dial(SESSION_ID, CARRIER_CHANNEL_ID, endpointName, () => true, AbortSignal.timeout(2_000));
    const second = legs.dial(SESSION_ID, CARRIER_CHANNEL_ID, endpointName, () => true, AbortSignal.timeout(2_000));
    await expect(second).resolves.toEqual({ status: "dial_in_progress" });
    expect(originateHandoffChannel).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => expect(originated).toBeDefined());
    legs.observe({ type: "ChannelDestroyed", application: APP, channel: originated!, cause: 17 } as AriEvent);
    await expect(first).resolves.toEqual({ status: "busy" });
  });

  it("does not treat an answered leg as live ownership -- verify() requires a fresh ARI readback", async () => {
    const endpointName = "agents";
    let originated: AriChannel | undefined;
    const originateHandoffChannel = vi.fn(async (params: { channelId: string }) => {
      originated = agentChannel(params.channelId, endpointName);
      return originated;
    });
    let channelIsUp = true;
    const getChannel = vi.fn(async () => ({
      ...originated!,
      state: channelIsUp ? "Up" : "Down",
    }));
    const ari = fakeAri({ originateHandoffChannel, getChannel });
    const legs = new PbxAgentLegs(ari, APP);

    const dial = legs.dial(SESSION_ID, CARRIER_CHANNEL_ID, endpointName, () => true, AbortSignal.timeout(2_000));
    await vi.waitFor(() => expect(originateHandoffChannel).toHaveBeenCalledTimes(1));
    legs.observe({
      type: "StasisStart",
      application: APP,
      args: ["drts-handoff", SESSION_ID, originated!.id],
      channel: { ...originated!, state: "Up" },
    } as AriEvent);
    const result = await dial;
    expect(result.status).toBe("answered");
    const leg = (result as { status: "answered"; leg: PbxAnsweredAgentLeg }).leg;

    // The leg object alone ("connected") carries no ownership of its own --
    // a stale/hung-up carrier must be caught by re-reading Asterisk, not by
    // trusting the already-resolved dial outcome.
    await expect(legs.verify(leg, AbortSignal.timeout(1_000))).resolves.toBe(true);
    channelIsUp = false;
    await expect(legs.verify(leg, AbortSignal.timeout(1_000))).resolves.toBe(false);
  });

  it("resolves caller_ended and still reaps the in-flight origination when the caller drops mid-dial", async () => {
    const endpointName = "agents";
    let current = true;
    const originateHandoffChannel = vi.fn(
      async (params: { channelId: string }) =>
        new Promise<AriChannel>((resolve) => {
          setTimeout(() => resolve(agentChannel(params.channelId, endpointName)), 5);
        }),
    );
    const ari = fakeAri({ originateHandoffChannel });
    const legs = new PbxAgentLegs(ari, APP);

    const dial = legs.dial(SESSION_ID, CARRIER_CHANNEL_ID, endpointName, () => current, AbortSignal.timeout(2_000));
    current = false;
    await expect(dial).resolves.toEqual({ status: "caller_ended" });
    await vi.waitFor(() => expect(ari.hangupChannel).toHaveBeenCalledTimes(1));
  });
});

describe("VCS-PBX-001: ARI boundary replay -- HandoffAudioCoordinator (handoff-audio-coordinator.ts)", () => {
  function newCoordinator() {
    const fence = new VoiceMediaOutputFence({
      sessionId: SESSION_ID,
      scopeId: SESSION_ID,
      sink: { clear: vi.fn(), write: vi.fn() },
      maxBufferedAudioMs: 200,
      initialOwner: "ai",
      initialPrincipalId: "ai-worker",
    });
    const coordinator = new HandoffAudioCoordinator(fence, "handoff-coordinator");
    const isolated = coordinator.isolateAiAudio(fence.issueAccess("ai-worker")!);
    return { coordinator, fence, access: isolated.coordinatorAccess! };
  }

  it("never reports bridged from a CTI reply that only accepted the request -- connected is a separate fact", async () => {
    const { coordinator, access } = newCoordinator();
    const result = await coordinator.bridgeToHuman(access, "agent", async () => ({
      accepted: true,
      connected: false,
    }));
    expect(result).toMatchObject({ status: "pending", error: "bridge_unconfirmed", humanAccess: null });
    expect(coordinator.getBridgeState()).toBe("pending");
  });

  it("treats a lost/late CTI bridge reply as pending (not failed-forever) and clears the attempt for a retry", async () => {
    const { coordinator, access } = newCoordinator();
    const flaky = vi.fn(async (): Promise<BridgeCallResult> => {
      throw new Error("carrier reply lost in transit");
    });
    const first = await coordinator.bridgeToHuman(access, "agent", flaky);
    expect(first).toMatchObject({ status: "pending", error: "carrier reply lost in transit" });

    const retry = await coordinator.bridgeToHuman(access, "agent", async () => ({
      accepted: true,
      connected: true,
    }));
    expect(retry).toMatchObject({ status: "bridged" });
    expect(flaky).toHaveBeenCalledTimes(1);
  });

  it("rejects a concurrent replay of the same bridge attempt instead of issuing a second CTI bridge call", async () => {
    const { coordinator, access } = newCoordinator();
    let settle!: (result: BridgeCallResult) => void;
    const pending = new Promise<BridgeCallResult>((resolve) => {
      settle = resolve;
    });
    const bridge = vi.fn(() => pending);
    const inFlight = coordinator.bridgeToHuman(access, "agent", bridge);
    await expect(coordinator.bridgeToHuman(access, "agent", bridge)).resolves.toMatchObject({
      error: "bridge_in_progress",
    });
    settle({ accepted: true, connected: true });
    await expect(inFlight).resolves.toMatchObject({ status: "bridged" });
    expect(bridge).toHaveBeenCalledTimes(1);
  });

  it("distinguishes a redispatchable agent drop from an unrecoverable caller drop -- a bridged leg is not DB ownership", async () => {
    const { coordinator, access } = newCoordinator();
    await coordinator.bridgeToHuman(access, "agent", async () => ({ accepted: true, connected: true }));

    expect(coordinator.handleDrop(true, "callee_hangup")).toMatchObject({
      callerStillConnected: true,
      redispatchable: true,
    });
    expect(coordinator.getBridgeState()).toBe("idle");
  });

  it("marks a caller drop as not redispatchable and clears local audio ownership", async () => {
    const { coordinator, access } = newCoordinator();
    await coordinator.bridgeToHuman(access, "agent", async () => ({ accepted: true, connected: true }));

    expect(coordinator.handleDrop(false, "caller_hangup")).toMatchObject({
      callerStillConnected: false,
      redispatchable: false,
    });
    expect(coordinator.getBridgeState()).toBe("failed");
  });
});

function capabilityEnvelope(
  token: string,
  overrides: Partial<VoiceCapabilityTokenEnvelope["claims"]> = {},
): VoiceCapabilityTokenEnvelope {
  return {
    token,
    tokenType: "Bearer",
    expiresIn: 60,
    claims: {
      iss: "voice-media-worker",
      aud: "voice-tool-gateway",
      exp: Math.floor(Date.now() / 1000) + 60,
      servicePrincipalId: "voice-media-worker",
      voiceSessionId: "11111111-1111-1111-1111-111111111111",
      resourceScopeId: "22222222-2222-2222-2222-222222222222",
      routeProfileVersion: 1,
      leaseEpoch: 1,
      scopes: ["session_execute"],
      ...overrides,
    },
  };
}

function baseSession(overrides: Record<string, unknown> = {}) {
  return {
    voiceSessionId: SESSION_ID,
    resourceScopeId: "scope-1",
    routeProfileVersion: 1,
    leaseEpoch: 1,
    sessionVersion: 1,
    controlOwner: "coordinator" as const,
    dialogState: "handoff_pending" as const,
    mediaState: "active" as const,
    ...overrides,
  };
}

const fixtureReservation: PbxHandoffReservation = Object.freeze({
  voiceSessionId: SESSION_ID,
  carrierChannelId: CARRIER_CHANNEL_ID,
  handoffId: "handoff-1",
  agentId: "agent-1",
  endpointName: "agents",
  expectedBridgeAttempt: 1,
  expectedSessionVersion: 1,
  leaseEpoch: 1,
});

const fixtureLeg: PbxAnsweredAgentLeg = Object.freeze({
  sessionId: SESSION_ID,
  carrierChannelId: CARRIER_CHANNEL_ID,
  agentChannelId: "agent-channel-1",
});

const fixturePrepared: PbxPreparedAgentBridge = Object.freeze({
  bridgeId: "bridge-1",
  relayChannelId: "relay-1",
  relayChannelName: "WebSocket/relay-1/1",
  relayConnectionId: "conn-1",
  ended: new AbortController().signal,
});

type FakeGateway = Parameters<typeof attachPbxHandoffWorker>[0];
type FakeApi = Parameters<typeof attachPbxHandoffWorker>[1];

function fakeGateway(overrides: Partial<Record<keyof FakeGateway, unknown>> = {}) {
  const emitter = new EventEmitter();
  const base = {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    fencePendingHumanHandoff: vi.fn(() => true),
    recoverDetachedPbxHandoff: vi.fn(async () => "wait" as const),
    bindPbxCarrierRecovery: vi.fn(async () => undefined),
    reserveAndDialHumanHandoff: vi.fn(async () => ({ status: "unassigned" }) as const),
    prepareHumanHandoffMedia: vi.fn(async () => undefined),
    completeReservedHumanHandoff: vi.fn(async () => undefined),
    activateHumanHandoffMedia: vi.fn(async () => undefined),
    discardHumanHandoffLeg: vi.fn(async () => undefined),
    collectHandoffCallbackConsent: vi.fn(async () => undefined),
    ...overrides,
  };
  return { gateway: base as unknown as FakeGateway, emitter };
}

function fakeApi(overrides: Partial<Record<keyof FakeApi, unknown>> = {}) {
  const base = {
    getSession: vi.fn(async () => ({ session: baseSession() })),
    issueCapability: vi.fn(async () => capabilityEnvelope("coordinator-token")),
    reportPbxDialFailure: vi.fn(async () => ({ status: "unanswered" }) as const),
    ...overrides,
  };
  return base as unknown as FakeApi;
}

async function admitAndDetach(
  gateway: FakeGateway,
  emitter: EventEmitter,
  api: FakeApi,
  assertion: () => void,
) {
  const detach = attachPbxHandoffWorker(gateway, api);
  try {
    emitter.emit("call.media_attached", { sessionId: SESSION_ID });
    emitter.emit("media.ready", { sessionId: SESSION_ID });
    await vi.waitFor(assertion);
  } finally {
    detach();
  }
}

describe("VCS-PBX-001: ARI boundary replay -- attachPbxHandoffWorker orchestration (pbx-handoff-worker.ts)", () => {
  it("recovers an unassigned reservation as pending, never as connected -- lost contact before any DB owner exists", async () => {
    const { gateway, emitter } = fakeGateway({
      reserveAndDialHumanHandoff: vi.fn(async () => ({ status: "unassigned" }) as const),
    });
    const api = fakeApi();

    await admitAndDetach(gateway, emitter, api, () => {
      expect(gateway.recoverDetachedPbxHandoff).toHaveBeenCalledWith(
        SESSION_ID,
        expect.objectContaining({ state: "pending" }),
        expect.anything(),
      );
    });
  });

  it("replays the identical dial-failure report after lost replies before treating it as unanswered", async () => {
    const reportPbxDialFailure = vi
      .fn()
      .mockRejectedValueOnce(new Error("reply lost"))
      .mockRejectedValueOnce(new Error("reply lost again"))
      .mockResolvedValueOnce({ status: "unanswered" as const });
    const { gateway, emitter } = fakeGateway({
      reserveAndDialHumanHandoff: vi.fn(async () => ({ status: "busy", reservation: fixtureReservation }) as const),
    });
    const api = fakeApi({ reportPbxDialFailure });

    await admitAndDetach(gateway, emitter, api, () => {
      expect(reportPbxDialFailure).toHaveBeenCalledTimes(3);
    });
    for (const call of reportPbxDialFailure.mock.calls) {
      expect(call[0]).toBe(fixtureReservation);
      expect(call[2]).toBe("busy");
    }
  });

  it("discards a media-bridged (connected) leg instead of finishing when the durable completion is inconclusive", async () => {
    const { gateway, emitter } = fakeGateway({
      reserveAndDialHumanHandoff: vi.fn(async () => ({
        status: "answered",
        leg: fixtureLeg,
        reservation: fixtureReservation,
      })),
      prepareHumanHandoffMedia: vi.fn(async () => fixturePrepared),
      // The ARI bridge itself is already "connected" by this point, but the
      // durable completion write to apps/api never confirmed (lost/late
      // reply) -- this must NOT be treated as the human agent becoming the
      // DB owner of the session.
      completeReservedHumanHandoff: vi.fn(async () => undefined),
    });
    const api = fakeApi();

    await admitAndDetach(gateway, emitter, api, () => {
      expect(gateway.discardHumanHandoffLeg).toHaveBeenCalledWith(fixtureLeg);
    });
    expect(gateway.activateHumanHandoffMedia).not.toHaveBeenCalled();
  });

  it("only proceeds for a human-owned session once the durable dialog/media state actually confirms it", async () => {
    const { gateway, emitter } = fakeGateway();
    const api = fakeApi({
      getSession: vi.fn(async () => ({
        session: baseSession({ controlOwner: "human", dialogState: "connecting", mediaState: "active" }),
      })),
    });

    await admitAndDetach(gateway, emitter, api, () => {
      expect(api.getSession).toHaveBeenCalled();
    });
    // A raw controlOwner === "human" read is not enough on its own -- the
    // worker must not fence/recover until the durable dialog state agrees.
    expect(gateway.fencePendingHumanHandoff).not.toHaveBeenCalled();
    expect(gateway.recoverDetachedPbxHandoff).not.toHaveBeenCalled();
  });

  it("recovers a genuinely connected human-owned session once dialog/media state both confirm it", async () => {
    const { gateway, emitter } = fakeGateway();
    const api = fakeApi({
      getSession: vi.fn(async () => ({
        session: baseSession({ controlOwner: "human", dialogState: "human_controlled", mediaState: "active" }),
      })),
    });

    await admitAndDetach(gateway, emitter, api, () => {
      expect(gateway.recoverDetachedPbxHandoff).toHaveBeenCalledWith(
        SESSION_ID,
        expect.objectContaining({ state: "connected" }),
        expect.anything(),
      );
    });
  });

  // Audit(VOICE-LLM-VERIFY-20261208, PR #3631) F07: reproduces the
  // `handoff_wait` vs. PBX reservation/lease conflict from the worker side.
  // Confirmed by reading current source (dev-based, same logic as the
  // audited SHA, last touched by d8a7397ab #3625): apps/api's
  // voice-handoff.service.ts `reservePbxHandoff` (L~1902-1913) still throws
  // VOICE_SESSION_NOT_OWNER unless `dialogState === "handoff_pending"`, and
  // pbx-gateway.ts `reserveAndDialHumanHandoff` (L~559-572) swallows that
  // throw into `{ status: "unavailable" }`. The fix for that guard belongs
  // to VCS-HANDOFF-001/VCS-COMPOSE-001 (apps/api + the shared VoiceApiClient
  // are out of this task's write_scopes); this suite only pins down the
  // resulting worker-visible symptom.
  it("F07 -- a handoff_wait session cannot progress past wait while the API still rejects its reservation as a non-owner", async () => {
    const reserveAndDialHumanHandoff = vi.fn(async () => ({ status: "unavailable" }) as const);
    const { gateway, emitter } = fakeGateway({ reserveAndDialHumanHandoff });
    const api = fakeApi({
      getSession: vi.fn(async () => ({
        session: baseSession({ controlOwner: "ai", dialogState: "handoff_wait" }),
      })),
    });

    await admitAndDetach(gateway, emitter, api, () => {
      expect(reserveAndDialHumanHandoff).toHaveBeenCalled();
    });
    // handoff_wait is a queuing state, not an answered one -- a rejected
    // reservation must never be fenced, recovered, or treated as connected.
    expect(gateway.fencePendingHumanHandoff).not.toHaveBeenCalled();
    expect(gateway.recoverDetachedPbxHandoff).not.toHaveBeenCalled();
    expect(gateway.activateHumanHandoffMedia).not.toHaveBeenCalled();
  });

  // Audit(VOICE-LLM-VERIFY-20261208, PR #3631) F07, second half: even past
  // the guard above, `beginPbxHandoffTakeover` rebinds the durable session
  // to a new lease epoch (apps/api voice-handoff.service.ts L~1137-1150,
  // `reboundLeaseEpoch = session.leaseEpoch + 1`) but this worker discards
  // that response and keeps authenticating the completion write with the
  // pre-takeover coordinator capability -- confirmed by reading
  // pbx-handoff-worker.ts's `processHandoff`: `coordinator` is issued once
  // for `session.leaseEpoch` before `reserveAndDialHumanHandoff`, and the
  // `beginPbxHandoffTakeover` result is never used to re-issue it before
  // `completeReservedHumanHandoff`. The real gateway resolves `undefined`
  // from a stale-lease completion exactly like any other lost/rejected
  // write (pbx-gateway.ts `completeReservedHumanHandoff`, catch-all return),
  // so this models that realistic rejection rather than inventing a new
  // failure shape.
  it("F07 -- after beginPbxHandoffTakeover rebinds the lease, completion is still authenticated with the stale pre-takeover capability and the answered leg is discarded", async () => {
    const issueCapability = vi.fn(async (binding: { leaseEpoch: number }) =>
      capabilityEnvelope(`coordinator-token-epoch-${binding.leaseEpoch}`, { leaseEpoch: binding.leaseEpoch }),
    );
    const beginPbxHandoffTakeover = vi.fn(async () => ({ session: { leaseEpoch: 2 }, handoff: {} }));
    const completeReservedHumanHandoff = vi.fn(async (_leg: unknown, _prepared: unknown, capabilityToken: string) => {
      expect(capabilityToken).toBe("coordinator-token-epoch-1");
      return undefined;
    });
    const { gateway, emitter } = fakeGateway({
      reserveAndDialHumanHandoff: vi.fn(async () => ({
        status: "answered",
        leg: fixtureLeg,
        reservation: fixtureReservation,
      })),
      prepareHumanHandoffMedia: vi.fn(async () => fixturePrepared),
      completeReservedHumanHandoff,
    });
    const api = fakeApi({
      issueCapability,
      getSession: vi.fn(async () => ({
        session: baseSession({ controlOwner: "ai", dialogState: "handoff_wait" }),
      })),
      beginPbxHandoffTakeover,
    });

    await admitAndDetach(gateway, emitter, api, () => {
      expect(completeReservedHumanHandoff).toHaveBeenCalled();
    });
    expect(beginPbxHandoffTakeover).toHaveBeenCalledTimes(1);
    // The agent really did answer the phone on the ARI side, but the
    // stale-capability completion failure makes the worker tear that leg
    // down instead of forwarding it -- the human never actually connects.
    expect(gateway.discardHumanHandoffLeg).toHaveBeenCalledWith(fixtureLeg);
    expect(gateway.activateHumanHandoffMedia).not.toHaveBeenCalled();
  });
});

describe("VCS-PBX-001: write_scopes boundary -- no new HTTP client or audio entry point", () => {
  const WRITE_SCOPE_FILES = [
    "apps/voice-media-worker/src/pbx/pbx-gateway.ts",
    "apps/voice-media-worker/src/pbx/stasis-call-controller.ts",
    "apps/voice-media-worker/src/handoff/pbx-handoff-worker.ts",
    "apps/voice-media-worker/src/handoff/handoff-audio-coordinator.ts",
    "apps/voice-media-worker/src/handoff/pbx-agent-leg.ts",
  ];
  const REPO_ROOT = path.resolve(__dirname, "../../..");

  it("never constructs a second HTTP client or raw socket server beside the shared VoiceApiClient/ARI wiring", () => {
    const forbidden: RegExp[] = [
      /\bfetch\(/,
      /\bnew\s+XMLHttpRequest\b/,
      /\baxios\b/,
      /\bhttp\.request\(/,
      /\bhttps\.request\(/,
      /\bnew\s+VoiceApiClient\(/,
      /\bdgram\.createSocket\(/,
      /\bnet\.createServer\(/,
      /\bnew\s+WebSocket\(/,
      /\bws\.Server\b/,
    ];
    for (const file of WRITE_SCOPE_FILES) {
      const content = readFileSync(path.join(REPO_ROOT, file), "utf8");
      for (const pattern of forbidden) {
        expect(
          pattern.test(content),
          `${file} must not match ${pattern} -- composition owns the one shared VoiceApiClient/ARI entry point`,
        ).toBe(false);
      }
    }
  });
});
