import { afterEach, describe, expect, it, vi } from "vitest";

import type { AriChannel } from "../../../apps/voice-media-worker/src/pbx/ari-events";
import { AriHttpClient } from "../../../apps/voice-media-worker/src/pbx/ari-http-client";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type {
  PbxWebSocketEvent,
  PbxWebSocketLike,
} from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";

// The formal PbxGateway, StasisCallController, PbxAgentLegs and AriHttpClient
// run here. Only the ARI HTTP replies, the ARI event stream, the media
// WebSockets and the Voice API are stand-ins.
//
// The PBX stand-in keeps the order seen on Asterisk 22.12.0: a server-mode
// WebSocket channel enters Stasis only after its media client has connected.

const APP = "fixture-voice";
const SESSION = "fixture-session";
const CARRIER: AriChannel = {
  id: "carrier-1",
  name: "PJSIP/fixture-trunk-00000001",
  creationtime: "2026-05-01T12:00:00Z",
};
const CARRIER_MEDIA = "carrier-media";
const RELAY_MEDIA = "agent-relay";
const CALLER_FRAME = new Uint8Array(160).fill(11);
const AGENT_FRAME = new Uint8Array(160).fill(22);

type SocketEvent = Parameters<PbxWebSocketLike["addEventListener"]>[0];

function socketStandIn() {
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
    open: () => listeners.get("open")?.({}),
    receive: (data: NonNullable<PbxWebSocketEvent["data"]>) =>
      listeners.get("message")?.({ data }),
    disconnect: () => listeners.get("close")?.({ code: 1006 }),
  };
}

interface PbxBehaviour {
  /** When the relay channel enters Stasis. */
  relayStart?: "on_media_connect" | "before_ari_reply" | "manual";
  relayStartChannel?: Partial<AriChannel>;
  relayGreeting?: Record<string, string> | "none";
  relayReply?: (relay: AriChannel) => unknown;
  relayReplyGate?: Promise<void>;
  foreignBridgeMember?: boolean;
}

async function answeredHandoff(behaviour: PbxBehaviour = {}) {
  const { relayStart = "on_media_connect", relayGreeting = {} } = behaviour;
  const timeline: string[] = [];
  const deleted: string[] = [];
  const openedMedia: string[] = [];
  const members = new Map<string, Set<string>>();
  const sockets = new Map<string, ReturnType<typeof socketStandIn>>();
  const ariEvents = socketStandIn();
  let agent: AriChannel | undefined;
  let relay: AriChannel | undefined;
  let relayArgs: string[] = [];

  const event = (fields: Record<string, unknown>) =>
    ariEvents.receive(JSON.stringify({ application: APP, ...fields }));
  const startRelay = (channel = behaviour.relayStartChannel ?? {}) => {
    timeline.push("relay StasisStart");
    event({
      type: "StasisStart",
      channel: { ...relay, ...channel },
      args: relayArgs,
    });
  };

  const ari = new AriHttpClient({
    baseUrl: "http://ari.invalid",
    ariUsername: "fixture-user",
    ariPassword: "fixture-password",
    async fetchImpl(input, init) {
      const url = new URL(String(input));
      const path = url.pathname.replace("/ari", "");
      const query = url.searchParams;
      const done = () => new Response(null, { status: 204 });
      if (init?.method === "DELETE") {
        deleted.push(path);
        return done();
      }
      if (path === "/bridges") {
        const id = query.get("bridgeId")!;
        members.set(id, new Set());
        return Response.json({ id, bridge_type: "mixing" });
      }
      if (path.endsWith("/addChannel")) {
        const channel = query.get("channel")!;
        members.get(path.split("/")[2]!)?.add(channel);
        if (channel === agent?.id) timeline.push("agent joins bridge");
        if (channel === relay?.id) timeline.push("relay joins bridge");
        return done();
      }
      if (path === "/channels/externalMedia") {
        const data = query.get("data")!;
        const id = query.get("channelId") ?? "carrier-media-channel";
        if (data === SESSION) {
          return Response.json({
            id,
            name: `WebSocket/${CARRIER_MEDIA}/1`,
            channelvars: { MEDIA_WEBSOCKET_CONNECTION_ID: CARRIER_MEDIA },
          });
        }
        relayArgs = [data];
        relay = {
          id,
          name: `WebSocket/${RELAY_MEDIA}/2`,
          creationtime: "2026-05-01T12:00:02Z",
          channelvars: { MEDIA_WEBSOCKET_CONNECTION_ID: RELAY_MEDIA },
        };
        if (relayStart === "before_ari_reply") startRelay();
        await behaviour.relayReplyGate;
        timeline.push("relay ARI reply");
        return Response.json(behaviour.relayReply?.(relay) ?? relay);
      }
      if (init?.method === "POST" && query.has("endpoint")) {
        agent = {
          id: path.split("/").at(-1)!,
          name: `${query.get("endpoint")}-00000002`,
          creationtime: "2026-05-01T12:00:01Z",
          state: "Up",
        };
        return Response.json(agent);
      }
      if (init?.method === "GET" && path.startsWith("/bridges/")) {
        const id = path.split("/").at(-1)!;
        const channels = [...(members.get(id) ?? [])];
        if (behaviour.foreignBridgeMember) channels.push("foreign-member");
        return Response.json({ id, bridge_type: "mixing", channels });
      }
      if (init?.method === "GET") {
        const live = [
          agent,
          relay,
          { ...CARRIER, state: "Up" },
          { id: "carrier-media-channel", name: `WebSocket/${CARRIER_MEDIA}/1` },
        ].find((channel) => path === `/channels/${channel?.id}`);
        return live && !deleted.includes(path)
          ? Response.json(live)
          : new Response(null, { status: 404 });
      }
      return done(); // answer, variable
    },
  });

  const gateway = new PbxGateway(
    {
      stasisAppName: APP,
      carrierEndpointName: "fixture-trunk",
      negotiatedFormat: "ulaw",
      handoffAgentEndpointName: "fixture-agent",
      ariHttpBaseUrl: "http://ari.invalid",
      ariWsBaseUrl: "ws://ari.invalid",
      ariUsername: "fixture-user",
      ariPassword: "fixture-password",
    },
    ari,
    {
      admitCall: async () => ({
        sessionId: SESSION,
        callAuthorityToken: "fixture-token",
        lineCapability: { token: "fixture-line" } as never,
        recordingEligible: false,
        carrierLegId: "fixture-leg",
      }),
    },
    (address) => {
      const id = new URL(address).pathname.replace("/media/", "");
      const socket = socketStandIn();
      sockets.set(id, socket);
      openedMedia.push(id);
      if (id === RELAY_MEDIA) timeline.push("relay media connect");
      setImmediate(() => {
        socket.open();
        const isRelay = id === RELAY_MEDIA;
        if (!isRelay || relayGreeting !== "none") {
          const fields = {
            connection_id: id,
            channel: `WebSocket/${id}/${isRelay ? 2 : 1}`,
            channel_id: "1798052089.1",
            format: "ulaw",
            optimal_frame_size: "160",
            ptime: "20",
            passthrough: "false",
            unbuffered: "false",
            ...(isRelay && relayGreeting !== "none" ? relayGreeting : {}),
          };
          socket.receive(
            `MEDIA_START ${Object.entries(fields)
              .map(([name, value]) => `${name}:${value}`)
              .join(" ")}`,
          );
        }
        if (!isRelay) {
          event({
            type: "StasisStart",
            channel: {
              id: "carrier-media-channel",
              name: `WebSocket/${CARRIER_MEDIA}/1`,
            },
            args: [SESSION],
          });
        } else if (relayStart === "on_media_connect") startRelay();
      });
      return socket;
    },
    () => ariEvents,
    undefined,
    { verifyPbxHandoffOwner: async () => ({ sessionVersion: 2 }) },
  );
  const attached = new Promise((resolve) =>
    gateway.once("call.media_attached", resolve),
  );
  gateway.start();
  ariEvents.open();
  event({ type: "StasisStart", channel: CARRIER, args: ["fixture-did"] });
  await attached;

  // Only the 10 s lease ends an answered leg, so no case can pass by waiting.
  const dial = gateway.dialHumanHandoff(SESSION, new AbortController().signal);
  await vi.waitFor(() => expect(agent).toBeDefined());
  event({
    type: "StasisStart",
    channel: agent,
    args: ["drts-handoff", SESSION, agent!.id],
  });
  const answer = await dial;
  if (answer.status !== "answered") throw new Error("fixture agent no answer");

  const pbx = {
    gateway,
    leg: answer.leg,
    timeline,
    deleted,
    openedMedia,
    event,
    startRelay,
    carrierSocket: sockets.get(CARRIER_MEDIA)!,
    relaySocket: () => sockets.get(RELAY_MEDIA),
    relayId: () => relay!.id,
    /** The agent's own bridge is the last one created, after the caller's. */
    agentBridgeId: () => [...members.keys()].at(-1)!,
    joined: () => timeline.filter((step) => step.endsWith("joins bridge")),
    prepare: (signal = AbortSignal.timeout(1_500)) =>
      gateway.prepareHumanHandoffMedia(answer.leg, signal),
    activate: (prepared: NonNullable<Prepared>) =>
      gateway.activateHumanHandoffMedia(
        answer.leg,
        prepared,
        {
          handoffId: "fixture-handoff",
          agentId: "fixture-operator",
          expectedBridgeAttempt: 1,
          capabilityToken: "fixture-capability",
        },
        AbortSignal.timeout(1_500),
      ),
    talk() {
      sockets.get(CARRIER_MEDIA)?.receive(CALLER_FRAME);
      sockets.get(RELAY_MEDIA)?.receive(AGENT_FRAME);
    },
    /** Frames that one party sent and the other received. */
    exchanged: () => ({
      toAgent: audioSent(sockets.get(RELAY_MEDIA)),
      toCaller: audioSent(sockets.get(CARRIER_MEDIA)),
    }),
  };
  gateways.push(gateway);
  return pbx;
}

type Pbx = Awaited<ReturnType<typeof answeredHandoff>>;
type Prepared = Awaited<ReturnType<PbxGateway["prepareHumanHandoffMedia"]>>;

const audioSent = (socket?: ReturnType<typeof socketStandIn>) =>
  (socket?.send.mock.calls ?? [])
    .map(([data]) => data)
    .filter((data) => data instanceof Uint8Array);

const gateways: PbxGateway[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const gateway of gateways.splice(0)) gateway.stop();
});

const hangUpAgent = (pbx: Pbx): void =>
  pbx.event({
    type: "ChannelDestroyed",
    cause: 16,
    channel: {
      id: pbx.leg.agentChannelId,
      name: "PJSIP/fixture-agent-00000002",
      creationtime: "2026-05-01T12:00:01Z",
    },
  });

const SILENT = { toAgent: [], toCaller: [] };

/** The refused attempt leaves nothing behind, and the caller keeps their leg. */
async function expectRefused(pbx: Pbx, prepared: Prepared) {
  expect(prepared).toBeUndefined();
  for (const owned of [
    `/channels/${pbx.leg.agentChannelId}`,
    `/channels/${pbx.relayId()}`,
    `/bridges/${pbx.agentBridgeId()}`,
  ])
    expect(pbx.deleted.filter((path) => path === owned)).toEqual([owned]);
  const joinedBefore = pbx.joined();
  if (pbx.relaySocket())
    expect(pbx.relaySocket()!.close).toHaveBeenCalledOnce();
  pbx.startRelay(); // A late event cannot revive the retired attempt.
  pbx.talk();
  await new Promise((resolve) => setImmediate(resolve));
  expect(pbx.joined()).toEqual(joinedBefore);
  expect(pbx.exchanged()).toEqual(SILENT);
  await expect(
    pbx.gateway.verifyHumanHandoffLeg(pbx.leg, AbortSignal.timeout(500)),
  ).resolves.toBe(false);
}

describe("agent relay media connects before its StasisStart", () => {
  it("bridges the agent when the PBX starts the relay only after its media connects", async () => {
    const pbx = await answeredHandoff();
    const preparing = new AbortController();
    const prepared = await pbx.prepare(preparing.signal);

    expect(prepared).toMatchObject({
      relayChannelId: pbx.relayId(),
      relayConnectionId: RELAY_MEDIA,
    });
    expect(pbx.timeline).toEqual([
      "relay ARI reply",
      "relay media connect",
      "relay StasisStart",
      "agent joins bridge",
      "relay joins bridge",
    ]);

    // Prepared is not yet permission to forward anybody's voice.
    pbx.talk();
    expect(pbx.exchanged()).toEqual(SILENT);
    await expect(pbx.activate(prepared!)).resolves.toEqual({
      sessionVersion: 2,
    });
    preparing.abort(); // It bounds preparation, not the connected call.
    pbx.talk();
    expect(pbx.exchanged()).toEqual({
      toAgent: [CALLER_FRAME],
      toCaller: [AGENT_FRAME],
    });
    expect(pbx.deleted).toEqual([]);

    hangUpAgent(pbx);
    await vi.waitFor(() =>
      expect(pbx.relaySocket()!.close).toHaveBeenCalledOnce(),
    );
    pbx.talk();
    expect(pbx.exchanged().toCaller).toEqual([AGENT_FRAME]);
  });

  it("opens the relay media on the ARI reply and joins nobody until a late StasisStart", async () => {
    const pbx = await answeredHandoff({ relayStart: "manual" });
    const settled = vi.fn();
    const preparation = pbx.prepare();
    void preparation.then(settled);
    await vi.waitFor(() => expect(pbx.relaySocket()).toBeDefined());
    // Let the accepted greeting arrive well ahead of the StasisStart.
    await new Promise((resolve) => setTimeout(resolve, 50));
    pbx.talk();
    expect(pbx.timeline).toEqual(["relay ARI reply", "relay media connect"]);
    expect(settled).not.toHaveBeenCalled();
    expect(pbx.exchanged()).toEqual(SILENT);

    pbx.startRelay();
    pbx.startRelay();
    await expect(preparation).resolves.toBeDefined();
    pbx.startRelay();
    await new Promise((resolve) => setImmediate(resolve));
    expect(pbx.joined()).toEqual(["agent joins bridge", "relay joins bridge"]);
  });

  it("bridges once when StasisStart arrives before the ARI reply", async () => {
    const pbx = await answeredHandoff({ relayStart: "before_ari_reply" });
    await expect(pbx.prepare()).resolves.toBeDefined();
    expect(pbx.timeline).toEqual([
      "relay StasisStart",
      "relay ARI reply",
      "relay media connect",
      "agent joins bridge",
      "relay joins bridge",
    ]);
    pbx.startRelay();
    await new Promise((resolve) => setImmediate(resolve));
    expect(pbx.joined()).toHaveLength(2);
  });

  it("does not report ready while the relay greeting is still missing", async () => {
    const pbx = await answeredHandoff({ relayGreeting: "none" });
    const preparation = pbx.prepare(AbortSignal.timeout(300));
    await vi.waitFor(() => expect(pbx.joined()).toHaveLength(2));
    await expectRefused(pbx, await preparation);
  });

  it.each([
    ["connection id", { connection_id: "another-relay" }],
    ["channel", { channel: `WebSocket/${CARRIER_MEDIA}/1` }],
    ["codec", { format: "alaw" }],
    ["frame size", { optimal_frame_size: "80" }],
  ])("refuses a relay greeting with the wrong %s", async (_, relayGreeting) => {
    // A valid StasisStart follows, so only the greeting can refuse the relay.
    const pbx = await answeredHandoff({ relayGreeting });
    const prepared = await pbx.prepare(new AbortController().signal);
    expect(pbx.timeline.slice(-2)).toEqual([
      "relay media connect",
      "relay StasisStart",
    ]);
    await expectRefused(pbx, prepared);
    expect(pbx.joined()).toEqual([]);
    expect(pbx.deleted).not.toContain(`/channels/${CARRIER.id}`);
  });

  it("refuses a bridge that holds anybody but the agent and the relay", async () => {
    const pbx = await answeredHandoff({ foreignBridgeMember: true });
    await expectRefused(pbx, await pbx.prepare());
    expect(pbx.joined()).toHaveLength(2);
  });

  it.each([
    ["name", { name: "WebSocket/another-relay/9" }],
    ["creation time", { creationtime: "2026-05-01T12:09:00Z" }],
  ])(
    "refuses a StasisStart whose channel %s differs from the ARI reply",
    async (_, relayStartChannel) => {
      const pbx = await answeredHandoff({ relayStartChannel });
      await expectRefused(pbx, await pbx.prepare(AbortSignal.timeout(300)));
      expect(pbx.timeline).toContain("relay media connect");
      expect(pbx.joined()).toEqual([]);

      const early = await answeredHandoff({
        relayStart: "before_ari_reply",
        relayStartChannel,
      });
      await expectRefused(
        early,
        await early.prepare(new AbortController().signal),
      );
      expect(early.joined()).toEqual([]);
    },
  );

  it.each([
    [
      "the caller hangs up",
      (pbx: Pbx): void => pbx.event({ type: "StasisEnd", channel: CARRIER }),
    ],
    [
      "the caller's media drops",
      (pbx: Pbx): void => pbx.carrierSocket.disconnect(),
    ],
    ["the agent hangs up", hangUpAgent],
    [
      "the relay media drops",
      (pbx: Pbx): void => pbx.relaySocket()!.disconnect(),
    ],
    [
      "the handoff is discarded",
      (pbx: Pbx): void => void pbx.gateway.discardHumanHandoffLeg(pbx.leg),
    ],
  ] as const)(
    "refuses the bridge when %s before StasisStart",
    async (cause, end) => {
      const pbx = await answeredHandoff({ relayStart: "manual" });
      const preparation = pbx.prepare();
      await vi.waitFor(() => expect(pbx.relaySocket()).toBeDefined());
      end(pbx);
      const prepared = await preparation;
      expect(prepared).toBeUndefined();
      expect(pbx.joined()).toEqual([]);
      expect(pbx.deleted).toContain(`/channels/${pbx.leg.agentChannelId}`);
      expect(pbx.deleted).toContain(`/channels/${pbx.relayId()}`);
      expect(pbx.deleted).toContain(`/bridges/${pbx.agentBridgeId()}`);
      if (cause !== "the relay media drops")
        expect(pbx.relaySocket()!.close).toHaveBeenCalledOnce();
      pbx.startRelay();
      pbx.talk();
      await new Promise((resolve) => setImmediate(resolve));
      expect(pbx.joined()).toEqual([]);
      expect(pbx.exchanged()).toEqual(SILENT);
    },
  );

  it("gives up on its own deadline when StasisStart never comes", async () => {
    const pbx = await answeredHandoff({ relayStart: "manual" });
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      timeout(ms === 8_000 ? 200 : ms),
    );
    await expectRefused(pbx, await pbx.prepare(new AbortController().signal));
    expect(pbx.timeline).toContain("relay media connect");
    expect(pbx.joined()).toEqual([]);
  });

  it.each([
    [
      "no connection id",
      (relay: AriChannel) => ({ ...relay, channelvars: {} }),
    ],
    ["another channel id", (relay: AriChannel) => ({ ...relay, id: "other" })],
    [
      "the caller's own connection id",
      (relay: AriChannel) => ({
        ...relay,
        channelvars: { MEDIA_WEBSOCKET_CONNECTION_ID: CARRIER_MEDIA },
      }),
    ],
  ])(
    "never opens relay media when ARI replies with %s",
    async (_, relayReply) => {
      const pbx = await answeredHandoff({ relayStart: "manual", relayReply });
      await expectRefused(pbx, await pbx.prepare());
      expect(pbx.openedMedia).toEqual([CARRIER_MEDIA]);
      expect(pbx.joined()).toEqual([]);
      expect(pbx.carrierSocket.close).not.toHaveBeenCalled();
    },
  );

  it("never opens relay media when the caller left before the ARI reply", async () => {
    let reply!: () => void;
    const pbx = await answeredHandoff({
      relayStart: "before_ari_reply",
      relayReplyGate: new Promise((resolve) => (reply = resolve)),
    });
    const preparation = pbx.prepare();
    await vi.waitFor(() => expect(pbx.timeline).toContain("relay StasisStart"));
    pbx.event({ type: "StasisEnd", channel: CARRIER });
    await new Promise((resolve) => setImmediate(resolve));
    reply();
    await expect(preparation).resolves.toBeUndefined();
    expect(pbx.openedMedia).toEqual([CARRIER_MEDIA]);
    expect(pbx.joined()).toEqual([]);
    expect(pbx.deleted).toContain(`/channels/${pbx.relayId()}`);
    expect(pbx.deleted).toContain(`/bridges/${pbx.agentBridgeId()}`);
  });
});
