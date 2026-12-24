import { randomUUID } from "node:crypto";

import type { AriClient } from "../pbx/ari-client";
import type { AriChannel, AriEvent } from "../pbx/ari-events";
import { AriHttpError } from "../pbx/ari-http-client";

export interface PbxAnsweredAgentLeg {
  readonly sessionId: string;
  readonly carrierChannelId: string;
  readonly agentChannelId: string;
}

export interface PbxPreparedAgentBridge {
  readonly bridgeId: string;
  readonly relayChannelId: string;
  readonly relayChannelName: string;
  readonly relayConnectionId: string;
  readonly ended: AbortSignal;
}

/** Opens the media WebSocket of a relay that ARI has just created. Asterisk
 * sends the relay's StasisStart only once that media is connected, so this is
 * called before the relay joins the bridge. `prepareBridge` resolves with this
 * same object after it has verified the bridge members; until then it is no
 * proof of a bridge. Returns false to refuse the relay. */
export type PbxAgentRelayConnector = (relay: PbxPreparedAgentBridge) => boolean;

export type PbxAgentDialResult =
  | { status: "answered"; leg: PbxAnsweredAgentLeg }
  | { status: "busy" | "no_answer" | "caller_ended" | "agent_ended" | "dial_in_progress" | "unavailable" };

type TerminalStatus = Exclude<PbxAgentDialResult["status"], "answered" | "dial_in_progress">;

interface Attempt {
  sessionId: string;
  agentChannelId: string;
  endpointName: string;
  isCurrent: () => boolean;
  notify: (channel: AriChannel | null) => void;
  cancellation: AbortController;
  terminal?: TerminalStatus;
  origination?: Promise<AriChannel>;
  origin?: AriChannel;
  staged?: {
    entered?: AriChannel;
    notifyEntry: (channel: AriChannel | null) => void;
    dialWrite?: Promise<void>;
    dialRequested: boolean;
    dialAcknowledged: boolean;
  };
  lease?: PbxAnsweredAgentLeg;
  cleanupLease?: () => void;
  cleanup?: Promise<void>;
  bridge?: AgentBridgeAttempt;
  claimed?: boolean;
}

interface AgentBridgeAttempt {
  id: string;
  ownsBridge: boolean;
  relayChannelId: string;
  relayAllocated: boolean;
  relay?: AriChannel;
  correlator: string;
  ended: AbortSignal;
  observeStart: (channel: AriChannel | null) => void;
  setup?: Promise<PbxPreparedAgentBridge | undefined>;
}

function sameChannel(first: AriChannel, second: AriChannel): boolean {
  return first.id === second.id && first.name === second.name &&
    first.creationtime === second.creationtime;
}

export interface PbxDurableAgentDial {
  channelId: string;
  recordOrigin(channel: AriChannel & { creationtime: string }, signal: AbortSignal): Promise<boolean>;
}

/** Owns the preallocated ARI channel for each authorized handoff attempt.
 * Getting an answered leg gives no authority to move the carrier or the media owner. */
export class PbxAgentLegs {
  private readonly attempts = new Map<string, Attempt>();
  private readonly bySession = new Map<string, Attempt>();
  private readonly byRelay = new Map<string, Attempt>();

  constructor(
    private readonly ari: AriClient,
    private readonly app: string,
  ) {}

  async dial(
    sessionId: string,
    carrierChannelId: string,
    endpointName: string,
    isCurrent: () => boolean,
    signal: AbortSignal,
    timeoutSeconds = 20,
    durability?: PbxDurableAgentDial,
  ): Promise<PbxAgentDialResult> {
    const { createHandoffChannel, dialHandoffChannel, originateHandoffChannel } = this.ari;
    if ((durability ? !createHandoffChannel || !dialHandoffChannel : !originateHandoffChannel) || !this.ari.getChannel ||
        !isCurrent() || signal.aborted ||
        !Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 60) {
      return { status: !isCurrent() ? "caller_ended" : "unavailable" };
    }
    if (this.bySession.has(sessionId)) return { status: "dial_in_progress" };

    const agentChannelId = durability?.channelId ?? randomUUID();
    let notify!: Attempt["notify"];
    const observation = new Promise<AriChannel | null>((resolve) => { notify = resolve; });
    const attempt: Attempt = {
      sessionId, agentChannelId, endpointName, isCurrent, notify, cancellation: new AbortController(),
    };
    let entry: Promise<AriChannel | null> | undefined;
    if (durability) {
      let notifyEntry!: (channel: AriChannel | null) => void;
      entry = new Promise((resolve) => { notifyEntry = resolve; });
      attempt.staged = { notifyEntry, dialRequested: false, dialAcknowledged: false };
    }
    this.attempts.set(agentChannelId, attempt);
    this.bySession.set(sessionId, attempt);
    const ringTimeout = AbortSignal.timeout(timeoutSeconds * 1_000);
    const deadline = AbortSignal.any([signal, ringTimeout, attempt.cancellation.signal]);
    const stop = () => {
      const ringExpired = ringTimeout.aborted && (!attempt.staged || attempt.staged.dialAcknowledged);
      attempt.terminal ??= !isCurrent() ? "caller_ended" : ringExpired ? "no_answer" : "unavailable";
      attempt.notify(null);
      attempt.staged?.notifyEntry(null);
    };
    deadline.addEventListener("abort", stop, { once: true });
    try {
      const channel = {
        channelId: agentChannelId,
        endpoint: `PJSIP/${endpointName}`,
        app: this.app,
        appArgs: ["drts-handoff", sessionId, agentChannelId],
        originator: carrierChannelId,
      };
      if (durability && createHandoffChannel && dialHandoffChannel && attempt.staged) {
        if (deadline.aborted || !isCurrent()) {
          return { status: attempt.terminal ?? "unavailable" };
        }
        attempt.origination = createHandoffChannel.call(this.ari, channel, AbortSignal.timeout(8_000));
        const origin = await attempt.origination;
        if (!this.matchesEndpoint(attempt, origin) || typeof origin.creationtime !== "string" ||
            (origin.state !== "Down" && origin.state !== "Reserved")) {
          return { status: "unavailable" };
        }
        attempt.origin = origin;
        const entered = await entry;
        if (!entered || !sameChannel(entered, origin) || deadline.aborted || !isCurrent() ||
            !await durability.recordOrigin({ ...origin, creationtime: origin.creationtime }, deadline) ||
            deadline.aborted || !isCurrent()) return { status: attempt.terminal ?? "unavailable" };
        attempt.staged.dialRequested = true;
        attempt.staged.dialWrite = dialHandoffChannel.call(
          this.ari, agentChannelId, carrierChannelId, timeoutSeconds, AbortSignal.timeout(8_000),
        );
        await attempt.staged.dialWrite;
        attempt.staged.dialAcknowledged = true;
      } else if (originateHandoffChannel) {
        // For direct legacy callers, retain the original single ARI request.
        attempt.origination = originateHandoffChannel.call(this.ari, { ...channel, timeoutSeconds }, AbortSignal.timeout(8_000));
        const origin = await attempt.origination;
        if (!this.matchesEndpoint(attempt, origin)) return { status: "unavailable" };
        attempt.origin = origin;
      }
      const origin = attempt.origin;
      if (!origin) return { status: "unavailable" };
      const answered = await observation;
      if (!answered || attempt.terminal) return { status: attempt.terminal ?? "unavailable" };
      if (!sameChannel(origin, answered)) return { status: "unavailable" };
      const current = await this.ari.getChannel(agentChannelId, deadline);
      if (!isCurrent()) return { status: "caller_ended" };
      if (attempt.terminal) return { status: attempt.terminal };
      if (deadline.aborted || current.state !== "Up" || !sameChannel(origin, current)) {
        return { status: "unavailable" };
      }

      const leg = Object.freeze({ sessionId, carrierChannelId, agentChannelId });
      attempt.lease = leg;
      // Keep an answered but unclaimed agent from staying on the line
      // after the initiating route has been cancelled or gone away.
      const leaseDeadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      const onLeaseExpired = () => { void this.release(attempt); };
      leaseDeadline.addEventListener("abort", onLeaseExpired, { once: true });
      attempt.cleanupLease = () => leaseDeadline.removeEventListener("abort", onLeaseExpired);
      return { status: "answered", leg };
    } catch {
      return { status: attempt.terminal ?? (!isCurrent() ? "caller_ended" : "unavailable") };
    } finally {
      deadline.removeEventListener("abort", stop);
      if (!attempt.lease) await this.release(attempt);
    }
  }

  observe(event: AriEvent): boolean {
    if (
      event.type !== "StasisStart" && event.type !== "StasisEnd" &&
      event.type !== "ChannelHangupRequest" && event.type !== "ChannelDestroyed" && event.type !== "ChannelStateChange"
    ) return false;
    const relayAttempt = this.byRelay.get(event.channel.id);
    if (relayAttempt?.bridge) {
      const bridge = relayAttempt.bridge;
      if (event.application !== this.app || !event.channel.name.startsWith("WebSocket/") ||
          (bridge.relay && !sameChannel(bridge.relay, event.channel))) return true;
      if (event.type === "StasisStart") {
        if (Array.isArray(event.args) && event.args.length === 1 && event.args[0] === bridge.correlator) {
          bridge.observeStart(event.channel);
        }
      } else if (event.type !== "ChannelStateChange") {
        relayAttempt.terminal ??= "agent_ended";
        void this.release(relayAttempt);
      }
      return true;
    }
    const attempt = this.attempts.get(event.channel.id);
    if (!attempt) return false;
    if (event.application !== this.app || !this.matchesEndpoint(attempt, event.channel) ||
        (attempt.origin && !sameChannel(attempt.origin, event.channel))) return true;

    if (event.type === "StasisStart") {
      if (Array.isArray(event.args) && event.args.length === 3 &&
          event.args[0] === "drts-handoff" && event.args[1] === attempt.sessionId &&
          event.args[2] === attempt.agentChannelId && attempt.isCurrent() && !attempt.terminal) {
        if (attempt.staged && !attempt.staged.dialRequested &&
            (event.channel.state === "Down" || event.channel.state === "Reserved")) {
          attempt.staged.entered = event.channel;
          attempt.staged.notifyEntry(event.channel);
        } else if (!attempt.staged && event.channel.state === "Up") {
          attempt.notify(event.channel);
        }
      }
    } else if (event.type === "ChannelStateChange") {
      if (event.channel.state === "Up" && attempt.staged?.dialRequested && attempt.staged.entered &&
          sameChannel(attempt.staged.entered, event.channel) && attempt.isCurrent() && !attempt.terminal) {
        attempt.notify(event.channel);
      }
    } else {
      const cause = event.type === "StasisEnd" || (attempt.staged && !attempt.staged.dialRequested) ? undefined : event.cause;
      // Asterisk cause numbers from include/asterisk/causes.h.
      attempt.terminal ??= cause === 17 ? "busy" : cause === 18 || cause === 19 ? "no_answer" : "agent_ended";
      attempt.cancellation.abort(attempt.terminal);
      if (attempt.lease) void this.release(attempt);
    }
    return true;
  }

  async verify(leg: PbxAnsweredAgentLeg, signal: AbortSignal): Promise<boolean> {
    const attempt = this.bySession.get(leg.sessionId);
    if (!attempt || attempt.lease !== leg || !attempt.origin || attempt.cleanup ||
        attempt.terminal || !attempt.isCurrent() || !this.ari.getChannel) return false;
    try {
      const current = await this.ari.getChannel(leg.agentChannelId, signal);
      return this.bySession.get(leg.sessionId) === attempt && !attempt.cleanup &&
        !attempt.terminal && attempt.isCurrent() && !signal.aborted &&
        current.state === "Up" && sameChannel(attempt.origin, current);
    } catch {
      return false;
    }
  }

  /** Stage a private agent/relay bridge while the carrier and its recording
   * peer remain in the original bridge. Audio relay activation is separate. */
  async prepareBridge(
    leg: PbxAnsweredAgentLeg,
    format: string,
    signal: AbortSignal,
    connectRelay: PbxAgentRelayConnector,
  ): Promise<PbxPreparedAgentBridge | undefined> {
    const attempt = this.bySession.get(leg.sessionId);
    if (!attempt || attempt.lease !== leg || attempt.bridge || attempt.cleanup ||
        !this.ari.verifyHandoffBridge || signal.aborted) return;

    let observeStart!: AgentBridgeAttempt["observeStart"];
    const started = new Promise<AriChannel | null>((resolve) => { observeStart = resolve; });
    const bridge: AgentBridgeAttempt = {
      id: randomUUID(), ownsBridge: false, relayChannelId: randomUUID(), relayAllocated: false,
      correlator: `drts-agent-relay-${leg.agentChannelId}`, ended: attempt.cancellation.signal, observeStart,
    };
    attempt.bridge = bridge;
    this.byRelay.set(bridge.relayChannelId, attempt);
    const deadline = AbortSignal.any([signal, attempt.cancellation.signal, AbortSignal.timeout(8_000)]);
    const stop = () => observeStart(null);
    deadline.addEventListener("abort", stop, { once: true });
    bridge.setup = this.setupBridge(leg, format, bridge, started, deadline, connectRelay);
    const prepared = await bridge.setup;
    deadline.removeEventListener("abort", stop);
    if (!prepared || attempt.cleanup || deadline.aborted) {
      await this.release(attempt);
      return;
    }
    return prepared;
  }

  async verifyPreparedBridge(
    leg: PbxAnsweredAgentLeg,
    prepared: PbxPreparedAgentBridge,
    signal: AbortSignal,
  ): Promise<boolean> {
    const attempt = this.bySession.get(leg.sessionId);
    const bridge = attempt?.bridge;
    if (!attempt || attempt.lease !== leg || !bridge?.relay || attempt.cleanup ||
        prepared !== await bridge.setup) return false;
    return this.verifyBridgeMembers(leg, bridge.id, bridge.relay, signal);
  }

  async claimPreparedBridge(
    leg: PbxAnsweredAgentLeg,
    prepared: PbxPreparedAgentBridge,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!await this.verifyPreparedBridge(leg, prepared, signal)) return false;
    const attempt = this.bySession.get(leg.sessionId);
    if (!attempt || attempt.lease !== leg || attempt.claimed || attempt.cleanup || signal.aborted) return false;
    attempt.claimed = true;
    attempt.cleanupLease?.();
    return true;
  }

  private async verifyBridgeMembers(
    leg: PbxAnsweredAgentLeg,
    bridgeId: string,
    relay: AriChannel,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!this.ari.verifyHandoffBridge || !this.ari.getChannel || signal.aborted) return false;
    try {
      await this.ari.verifyHandoffBridge(bridgeId, leg.agentChannelId, relay.id, signal);
      const [liveRelay, liveAgent] = await Promise.all([
        this.ari.getChannel(relay.id, signal),
        this.verify(leg, signal),
      ]);
      return liveAgent && !signal.aborted && sameChannel(relay, liveRelay);
    } catch {
      return false;
    }
  }

  private async setupBridge(
    leg: PbxAnsweredAgentLeg,
    format: string,
    bridge: AgentBridgeAttempt,
    started: Promise<AriChannel | null>,
    signal: AbortSignal,
    connectRelay: PbxAgentRelayConnector,
  ): Promise<PbxPreparedAgentBridge | undefined> {
    try {
      if (!this.ari.verifyHandoffBridge || !this.ari.getChannel || !await this.verify(leg, signal)) return;
      bridge.ownsBridge = true;
      const created = await this.ari.createBridge(bridge.id);
      if (created.id !== bridge.id || signal.aborted) return;

      bridge.relayAllocated = true;
      const relay = await this.ari.createExternalMediaChannel({
        app: this.app, format, encapsulation: "none", transport: "websocket",
        connectionType: "server", data: bridge.correlator, channelId: bridge.relayChannelId,
      });
      const connectionId = relay.channelvars?.MEDIA_WEBSOCKET_CONNECTION_ID;
      if (relay.id !== bridge.relayChannelId || !relay.name.startsWith("WebSocket/") ||
          typeof relay.creationtime !== "string" || !Number.isFinite(Date.parse(relay.creationtime)) ||
          typeof connectionId !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(connectionId)) return;
      bridge.relay = relay;
      const prepared: PbxPreparedAgentBridge = Object.freeze({
        bridgeId: bridge.id, relayChannelId: relay.id, relayChannelName: relay.name,
        relayConnectionId: connectionId, ended: bridge.ended,
      });
      if (signal.aborted || !connectRelay(prepared)) return;
      const eventChannel = await started;
      if (!eventChannel || !sameChannel(relay, eventChannel) || signal.aborted) return;
      await this.ari.addChannelToBridge(bridge.id, leg.agentChannelId);
      if (signal.aborted) return;
      await this.ari.addChannelToBridge(bridge.id, relay.id);
      return await this.verifyBridgeMembers(leg, bridge.id, relay, signal) ? prepared : undefined;
    } catch (error) {
      if (error instanceof AriHttpError && error.status === 409 && !bridge.relayAllocated) {
        bridge.ownsBridge = false;
      }
      return;
    }
  }

  async cancelSession(sessionId: string): Promise<void> {
    const attempt = this.bySession.get(sessionId);
    if (!attempt) return;
    attempt.terminal = "caller_ended";
    attempt.cancellation.abort(attempt.terminal);
    await this.release(attempt);
  }

  cancelAll(): void {
    for (const attempt of this.bySession.values()) void this.release(attempt);
  }

  async discard(leg: PbxAnsweredAgentLeg): Promise<void> {
    const attempt = this.bySession.get(leg.sessionId);
    if (attempt?.lease === leg) await this.release(attempt);
  }

  private matchesEndpoint(attempt: Attempt, channel: AriChannel): boolean {
    const prefix = `PJSIP/${attempt.endpointName}-`;
    return channel.id === attempt.agentChannelId &&
      channel.name.startsWith(prefix) && /^[a-f0-9]{8}$/.test(channel.name.slice(prefix.length)) &&
      typeof channel.creationtime === "string" && Number.isFinite(Date.parse(channel.creationtime));
  }

  private async release(attempt: Attempt): Promise<void> {
    if (this.attempts.get(attempt.agentChannelId) !== attempt) return;
    // Register cleanup before abort listeners can re-enter release through the relay socket.
    attempt.cleanup ??= Promise.resolve().then(() => this.hangupAfterOrigination(attempt));
    await attempt.cleanup;
  }

  private async hangupAfterOrigination(attempt: Attempt): Promise<void> {
    attempt.cleanupLease?.();
    attempt.cancellation.abort(attempt.terminal);
    try {
      await attempt.origination?.catch(() => {
        // A failed response does not prove that the channel was never created.
      });
      await attempt.staged?.dialWrite?.catch(() => undefined);
      await attempt.bridge?.setup;
      const cleanup = attempt.origination ? [this.ari.hangupChannel(attempt.agentChannelId)] : [];
      if (attempt.bridge?.relayAllocated) cleanup.push(this.ari.hangupChannel(attempt.bridge.relayChannelId));
      if (attempt.bridge?.ownsBridge) cleanup.push(this.ari.destroyBridge(attempt.bridge.id));
      await Promise.allSettled(cleanup);
    } finally {
      if (attempt.bridge) this.byRelay.delete(attempt.bridge.relayChannelId);
      this.attempts.delete(attempt.agentChannelId);
      this.bySession.delete(attempt.sessionId);
    }
  }
}
