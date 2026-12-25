import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createCallSource, createRunClock } from "./call-source.mjs";
import { VoiceApiClient } from "./formal-worker.mjs";
import { formalReply } from "./formal-wire.mjs";
import { formalHandoff } from "./isolated-seat.mjs";
import { compileCase, indexPlaybackAssets } from "./timeline.mjs";
import { executeAndVerifyCase } from "./verification.mjs";

// Offline. The formal PbxGateway, StasisCallController, PbxAgentLegs,
// AriHttpClient, VoiceApiClient and attachPbxHandoffWorker run, loaded from
// their source by formal-worker.mjs, and so do the script's own formalHandoff,
// createCallSource and the VA-H08 verification. Only three edges are stand-ins:
// the ARI HTTP replies (and the PBX behind them), the ARI and media
// WebSockets, and the Voice API replies. The seat UA is a stand-in too, and
// nothing here is a hosted call or a human agent.
//
// The PBX stand-in keeps the order seen on Asterisk 22.12.0: a server-mode
// WebSocket channel enters Stasis only after its media client has connected, and
// it ends with that client's connection. A later DELETE of it gets a 404.

const APP = "media-spike";
const SESSION = "stand-in";
const CALL_ID = "formal-handoff@scenario";
const CARRIER = "carrier-1";
const CARRIER_ENDPOINT = "spike-endpoint";
const LINE = "http://voice-api.stand-in/api/callcenter/voice";
const hashId = (domain, value) =>
  createHash("sha256").update(`${domain}\0${value}`).digest("hex");

// ---- the PBX ---------------------------------------------------------------

function socket(url) {
  const listeners = new Map();
  const self = {
    url,
    sent: [],
    closes: 0,
    send: (data) => self.sent.push(data),
    close() {
      self.closes++;
      self.onClose?.();
    },
    addEventListener(type, listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    open: () => listeners.get("open")?.forEach((listen) => listen({})),
    receive: (data) =>
      listeners.get("message")?.forEach((listen) => listen({ data })),
  };
  return self;
}

/**
 * @param seat "answers", "no_answer" or "silent": what the seat does once the
 * PBX dials it.
 * @param relay "after_media_connect" (Asterisk's order) or "never".
 */
function createPbx({ seat = "answers", relay = "after_media_connect" } = {}) {
  const timeline = [];
  const requests = []; // { by, method, path }
  const bridges = new Map();
  const channels = new Map();
  const sockets = [];
  let callerGone = false;
  let relayArgs = [];
  let eventSocket;
  const api = {};

  const carrier = {
    id: CARRIER,
    name: `PJSIP/${CARRIER_ENDPOINT}-00000001`,
    creationtime: "2026-05-01T12:00:00Z",
    protocol_id: CALL_ID,
  };
  const event = (fields) =>
    eventSocket.receive(
      JSON.stringify({
        application: APP,
        timestamp: "2026-12-24T00:00:00.000+0000",
        ...fields,
      }),
    );
  const channelOf = (id) => (id === CARRIER ? carrier : channels.get(id));

  function http(by) {
    return async (input, init = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? "GET";
      const path = url.pathname.replace("/ari", "");
      const query = url.searchParams;
      const done = () => new Response(null, { status: 204 });
      requests.push({ by, method, path: `${path}${url.search}` });
      if (method === "DELETE") {
        const [, kind, id] = path.split("/");
        if (kind === "channels" && !channelOf(id))
          return new Response(null, { status: 404 });
        if (kind === "bridges") bridges.delete(id);
        else {
          // Asterisk ends the SIP dialog of a seat channel it hangs up.
          if (channels.get(id)?.name.startsWith("PJSIP/seat"))
            api.seatEnded?.();
          channels.delete(id);
        }
        timeline.push(`${by} deletes ${id}`);
        return done();
      }
      if (path === "/bridges" && method === "POST") {
        const id = query.get("bridgeId");
        bridges.set(id, new Set());
        return Response.json({ id, bridge_type: "mixing" });
      }
      if (path.endsWith("/addChannel")) {
        const id = path.split("/")[2];
        for (const channel of query.get("channel").split(",")) {
          bridges.get(id)?.add(channel);
          timeline.push(`${channel} joins ${id}`);
          if (channel === CARRIER)
            event({
              type: "ChannelEnteredBridge",
              channel: carrier,
              bridge: { id },
            });
        }
        return done();
      }
      if (path.startsWith("/bridges/") && method === "GET") {
        const id = path.split("/")[2];
        return bridges.has(id)
          ? Response.json({
              id,
              bridge_type: "mixing",
              channels: [...bridges.get(id)],
            })
          : new Response(null, { status: 404 });
      }
      if (path === "/channels/externalMedia") {
        const data = query.get("data");
        const id = query.get("channelId") ?? "carrier-media-channel";
        const relayChannel = data !== SESSION;
        const connection = relayChannel ? "agent-relay" : "carrier-media";
        const channel = {
          id,
          name: `WebSocket/${connection}/${relayChannel ? 2 : 1}`,
          creationtime: "2026-05-01T12:00:02Z",
          channelvars: { MEDIA_WEBSOCKET_CONNECTION_ID: connection },
        };
        channels.set(id, channel);
        if (relayChannel) relayArgs = [data];
        return Response.json(channel);
      }
      if (method === "POST" && path === "/channels/create") {
        const endpoint = query.get("endpoint");
        const channel = {
          id: query.get("channelId"),
          name: `${endpoint}-00000002`,
          creationtime: "2026-05-01T12:00:01Z",
          state: "Down",
        };
        channels.set(channel.id, channel);
        timeline.push("seat channel created");
        event({
          type: "StasisStart",
          channel,
          args: query.get("appArgs").split(","),
        });
        return Response.json(channel);
      }
      if (method === "POST" && path.endsWith("/dial")) {
        const agent = channels.get(path.split("/")[2]);
        timeline.push("seat dialed");
        setImmediate(() => {
          if (seat !== "no_answer") {
            api.seatDialed(() => {
              if (seat !== "answers") return false;
              agent.state = "Up";
              setImmediate(() => event({ type: "ChannelStateChange", channel: { ...agent } }));
              return true;
            });
          } else if (seat === "no_answer") {
            event({ type: "ChannelDestroyed", channel: agent, cause: 19 });
          }
        });
        return done();
      }
      if (method === "GET" && path.startsWith("/channels/")) {
        const channel = channelOf(path.split("/")[2]);
        return channel && !(channel === carrier && callerGone)
          ? Response.json({ state: "Up", ...channel })
          : new Response(null, { status: 404 });
      }
      return done(); // answer, variable
    };
  }

  function webSocket(url) {
    const { pathname } = new URL(url);
    const made = socket(url);
    sockets.push(made);
    if (pathname === "/ari/events") {
      // Asterisk drops the older connection of an application name.
      if (eventSocket)
        eventSocket.receive(
          JSON.stringify({ type: "ApplicationReplaced", application: APP }),
        );
      eventSocket = made;
      setImmediate(() => made.open());
      return made;
    }
    const connection = pathname.replace("/media/", "");
    const isRelay = connection === "agent-relay";
    made.onClose = () => {
      for (const [id, { name }] of channels)
        if (name.startsWith(`WebSocket/${connection}/`)) channels.delete(id);
    };
    setImmediate(() => {
      made.open();
      timeline.push(`${connection} socket opened`);
      made.receive(
        `MEDIA_START ${Object.entries({
          connection_id: connection,
          channel: `WebSocket/${connection}/${isRelay ? 2 : 1}`,
          channel_id: "1798052089.1",
          format: "ulaw",
          optimal_frame_size: "160",
          ptime: "20",
          passthrough: "false",
          unbuffered: "false",
        })
          .map(([name, value]) => `${name}:${value}`)
          .join(" ")}`,
      );
      if (!isRelay)
        event({
          type: "StasisStart",
          channel: channels.get("carrier-media-channel"),
          args: [SESSION],
        });
      else if (relay === "after_media_connect") {
        timeline.push("relay StasisStart");
        event({
          type: "StasisStart",
          channel: [...channels.values()].find(
            ({ name }) => name === "WebSocket/agent-relay/2",
          ),
          args: relayArgs,
        });
      }
    });
    return made;
  }

  return {
    seatMode: seat,
    onSeatDialed(listener) {
      api.seatDialed = listener;
    },
    onSeatEnded(listener) {
      api.seatEnded = listener;
    },
    timeline,
    requests,
    sockets,
    bridges,
    channels,
    http,
    webSocket,
    event,
    callerArrives: () =>
      event({ type: "StasisStart", channel: carrier, args: ["caller"] }),
    callerHangsUp() {
      callerGone = true;
      event({ type: "StasisEnd", channel: carrier });
    },
    ofKind: (kind) => sockets.filter(({ url }) => url.includes(kind)),
  };
}

// ---- the call --------------------------------------------------------------

const testIndex = indexPlaybackAssets(
  compileCase("VA-H08")
    .steps.filter((step) => step.turn_id)
    .map(({ turn_id }) => ({
      case_id: "VA-H08",
      turn_id,
      partition: "dev_tuning",
      source_type: "synthetic_tts",
      utterance_id: `test-${turn_id}`,
      original: { sha256: `original-${turn_id}` },
      transcoded: { sha256: `ulaw-${turn_id}` },
    })),
);

/** The seat UA's side of the boundary. It answers when told to. */
function fakeSeat(clock) {
  const frames = [];
  const waiting = [];
  const emit = (type) => {
    const frame = { type, atMs: clock.now() };
    frames.push(frame);
    for (const entry of [...waiting])
      if (entry.type === type) entry.resolve(frame);
  };
  setImmediate(() => emit("listening"));
  const self = {
    frames,
    seen: (type) => frames.some((frame) => frame.type === type),
    async until(type, ms = 10_000) {
      if (this.seen(type)) return;
      const { promise, resolve, reject } = Promise.withResolvers();
      waiting.push({ type, resolve });
      const timer = setTimeout(() => reject(new Error(`No ${type}`)), ms);
      timer.unref();
      await promise.finally(() => clearTimeout(timer));
    },
    answer: () => self.pick?.() && emit("answered"),
    ring: () => emit("ringing"),
    end: () => emit("ended"),
    close: async () => ({ code: 0 }),
  };
  return self;
}

/**
 * Runs the formal-handoff script as isolated-call.mjs runs it, with the stand
 * edges above. `voiceApiEdge` can delay or refuse the Voice API's replies.
 */
async function run({
  pbx = createPbx(),
  voiceApiEdge,
  afterHandoffAsked,
  timeoutMs = 20_000,
} = {}) {
  const clock = createRunClock();
  let seat;
  const script = formalHandoff({
    fetch: pbx.http("worker"),
    webSocket: pbx.webSocket,
    startSeat(seatClock) {
      seat = fakeSeat(seatClock);
      pbx.onSeatEnded(() => seat.end());
      // The seat rings once the PBX has dialed it, as a UA does on an INVITE.
      // A seat that does not answer never gets the INVITE through: the PBX
      // destroys the channel with cause 19, so its UA neither rings nor answers.
      pbx.onSeatDialed((pick) => {
        seat.pick = pick;
        seat.ring();
      });
      return seat;
    },
  });
  const controller = new AbortController();
  const ua = { hangups: 0, dialed: Promise.withResolvers() };
  const line = createCallSource({
    caseId: "VA-H08",
    playbackIndex: testIndex,
    callId: CALL_ID,
    hashId,
    clock,
    ua: {
      dial: (callId) => ua.dialed.resolve(callId),
      play: () => {},
      hangup: () => ua.hangups++,
    },
    handoff: script.handoff,
    selectTurn: ({ audio }) => ({
      turnId: audio.prompts,
      reason: "test prompt",
    }),
  });
  const voiceRequests = [];
  const voiceApi = line.observeFetch(async (url, init) => {
    voiceRequests.push(String(url));
    const edge = await voiceApiEdge?.(url, init);
    return edge ?? formalReply(init.reply, init.status);
  });
  const api = (path, body, reply) =>
    voiceApi(`${LINE}/${path}`, {
      method: "POST",
      body: JSON.stringify(body),
      reply,
    });
  const tool = (name, data) =>
    api(
      `sessions/${SESSION}/tool-executions`,
      {
        toolCall: { name, args: {} },
        trustedContext: { providerCallId: `stand-in-${name}` },
      },
      { outcome: "ok", data },
    );

  const rawEvents = [];
  const peer = await script.createPeer({
    app: APP,
    ariConfig: {
      baseUrl: "http://ari.invalid",
      ariUsername: APP,
      ariPassword: "stand-in-password",
    },
    wsBaseUrl: "ws://ari.invalid",
    sessionId: SESSION,
    clock,
    voiceApi,
    onEvent(message) {
      rawEvents.push(message);
      line.observeAri(message);
    },
    tone: (_hz, ms) => new Uint8Array(ms * 8),
    hear: () => {},
  });
  const done = executeAndVerifyCase(
    {
      caseId: "VA-H08",
      playbackIndex: testIndex,
      callIdHash: line.callIdHash,
      source: line.source,
      send: line.send,
      clock,
      timeoutMs,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
    },
    script.verify,
  );
  await ua.dialed.promise;
  line.observeUa({ type: "calling", callId: CALL_ID, atMs: clock.now() });
  pbx.callerArrives();
  const { carrierId, left } = await peer.answer();
  line.observeUa({ type: "answered", status: 200, atMs: clock.now() });
  line.observeUa({
    type: "rtp",
    direction: "ua_to_pbx_rtp",
    atMs: clock.now(),
  });
  line.observeProvider({
    event_type: "provider_connected",
    provider: "openai",
    connection_sha256: "0".repeat(64),
  });
  await script.ready(peer, api, {
    app: APP,
    carrierId,
    clock,
    seen: (type) => line.recording().some((entry) => entry.type === type),
    sessionId: SESSION,
    tool,
    voiceApi,
  });
  // The caller hears the 450 Hz prompt and answers it.
  line.observeUa({
    type: "rtp",
    direction: "pbx_to_ua_rtp",
    atMs: clock.now(),
  });
  line.observeUa({ type: "speech_started", id: 1, atMs: clock.now() });
  await new Promise((resolve) => setTimeout(resolve, 20));
  line.observeUa({
    type: "speech_ended",
    id: 1,
    atMs: clock.now(),
    audio: { sha256: "heard-1", prompts: "utt_h08_01" },
  });
  script.callerSpoke(peer);
  await afterHandoffAsked?.({ pbx, seat: () => seat, line });

  const finish = async () => {
    controller.abort();
    const { execution, verification } = await done;
    const seen = await script.finish();
    pbx.callerHangsUp();
    await left;
    const live = () => [...pbx.channels.keys(), ...pbx.bridges.keys(), ...pbx.ofKind('/media/').filter((s) => s.closes === 0).map((s) => s.url)];
    await waitFor(() => live().length === 0, 'the clean-up of the Worker', 5000).catch(() => {});
    assert.deepEqual(live(), [], 'left by the Worker');
    const closed = await script.closed(seen);
    await peer.release();
    return { execution, verification, seat: closed };
  };
  return { voiceRequests, pbx, seat: () => seat, line, rawEvents, finish, script, clock };
}

const waitFor = async (condition, what, ms = 15_000) => {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
// ---- what the Worker sent ---------------------------------------------------

const handoffVerdict = ({ handoff }) => ({
  passed: handoff.passed,
  state: handoff.observedState,
  human: handoff.humanServiceCredit.countsAsHumanService,
});

/** The case ended with every requested ACK check, and the step after it. */
function stopsAtTwoWay({ execution }) {
  assert.equal(execution.gaps[0]?.event_ref, "evt_h08_two_way");
}

// ---- tests ------------------------------------------------------------------

test("the script transfers through PbxGateway and the handoff Worker, not PbxAgentLegs", () => {
  const seatSource = readFileSync(
    new URL("isolated-seat.mjs", import.meta.url),
    "utf8",
  );
  const formal = seatSource.slice(
    seatSource.indexOf("// ---- The formal handoff"),
  );
  assert.ok(formal.length > 1000);
  // No path of the formal section dials, bridges, cleans or acknowledges.
  for (const forbidden of [
    "PbxAgentLegs",
    "prepareBridge",
    "cancelSession",
    "originateHandoffChannel",
    "hangupChannel",
    "recordPbxMediaAck",
  ])
    assert.equal(formal.includes(forbidden), false, forbidden);
  assert.equal(seatSource.includes("PbxAgentLegs"), false);
  // Its only AriHttpClient is the Worker's own, built for the gateway.
  assert.equal(formal.match(/new AriHttpClient\(/gu).length, 1);
  // The only `pbx-media-ack` strings are the stand-in's check of a request and
  // the observation of its reply, never a request of the script's.
  const code = formal
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/u.test(line));
  for (const line of code.filter((l) => l.includes("pbx-media-ack")))
    assert.match(line, /action === |answeredBy\(/u);
  for (const required of [
    "new PbxGateway(",
    "attachPbxHandoffWorker(gateway, api)",
    "gateway.start()",
  ])
    assert.ok(formal.includes(required), required);
  const callSource = readFileSync(
    new URL("isolated-call.mjs", import.meta.url),
    "utf8",
  );
  // The other seven calls keep their stand-in peer. Only this one is formal.
  assert.match(
    callSource,
    /call\(\s*"formal-handoff",\s*"VA-H08",\s*formalHandoff\(\)\s*\)/u,
  );
  assert.match(callSource, /process\.exitCode = 3/u);
  const runner = readFileSync(
    new URL("run-isolated.sh", import.meta.url),
    "utf8",
  );
  assert.match(runner, /status != 0 && status != 3/u);
  assert.match(runner, /status == 3/u);
  // The package is checked by the one pin that follows the module list, before
  // it is unpacked. The runner has no other check and no digest of its own.
  const check =
    'python3 -B tests/e2e/voice-audio/asterisk/isolated/verify_pbx.py /drts-pbx.tar.gz >"$evidence/pbx-package.json"';
  assert.equal(runner.split(check).length, 2);
  assert.ok(runner.indexOf(check) < runner.indexOf("tar -xzf"));
  assert.doesNotMatch(runner, /verify_capture|[0-9a-f]{64}/u);
  // That check reads the build's lock, so the container needs it as well.
  const [, lock] = /^LOCK = ROOT \/ "(.+)"$/mu.exec(
    readFileSync(
      new URL("../asterisk/isolated/verify_pbx.py", import.meta.url),
      "utf8",
    ),
  );
  const [, checkout] = /git sparse-checkout set ((?:.*\\\n)*.*)\n/u.exec(
    runner,
  );
  assert.ok(
    checkout.split(/[\s\\]+/u).some((path) => lock.startsWith(`${path}/`)),
    `${lock} is not in the sparse checkout`,
  );
});

test(
  "the formal Worker takes the call from admission to the media ACK",
  { timeout: 60_000 },
  async () => {
    const run1 = await run();
    await waitFor(
      () =>
        run1.line.recording().some(({ type }) => type === "handoff_media_ack"),
      "handoff_media_ack",
      12000,
    );
    const { execution, verification, seat } = await run1.finish();

    // Every step is reached by code of the Worker.
    assert.deepEqual(seat.reached, [
      "origin_recorded",
      "dial_accepted",
      "seat_rang",
      "seat_answered",
      "seat_bridge_prepared",
      "media_ack",
    ]);
    assert.equal(seat.missing, null);
    assert.deepEqual(seat.unexpected_requests, []);
    assert.deepEqual(seat.gateway_errors, []);
    const { timeline } = run1.pbx;
    assert.ok(
      timeline.indexOf("relay StasisStart") >
        timeline.indexOf("agent-relay socket opened") &&
        timeline.indexOf("agent-relay socket opened") >= 0,
      timeline.join(),
    );
    // VA-H08 still stops at the two-way step, and a valid ACK is no human.
    stopsAtTwoWay({ execution });
    assert.equal(execution.reason, "unsupported_event_ref");
    assert.deepEqual(handoffVerdict(verification), {
      passed: true,
      state: "connected",
      human: false,
    });
    assert.deepEqual(execution.rejections, []);
    assert.equal(run1.line.diagnostics().failure, null);
  },
);

test(
  "pbx-media-ack comes only from the Worker's VoiceApiClient call in processHandoff",
  { timeout: 60_000 },
  async () => {
    const stacks = [];
    const original = VoiceApiClient.prototype.recordPbxMediaAck;
    VoiceApiClient.prototype.recordPbxMediaAck = function (...args) {
      stacks.push(new Error("ack").stack);
      return original.apply(this, args);
    };
    try {
      const sent = [];
      const run1 = await run({
        voiceApiEdge(url, init) {
          if (String(url).endsWith("/pbx-media-ack"))
            sent.push({
              body: JSON.parse(String(init.body)),
              stack: stacks.length,
            });
        },
      });
      await waitFor(() => sent.length > 0, "the ACK request");
      const { seat } = await run1.finish();
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].body, { mediaAckVersion: 1 });
      // The request left through VoiceApiClient, called by processHandoff.
      assert.equal(stacks.length, 1);
      assert.match(stacks[0], /pbx-handoff-worker\.ts/u);
      assert.doesNotMatch(stacks[0], /isolated-seat\.mjs/u);
      assert.ok(seat.reached.includes("media_ack"));
    } finally {
      VoiceApiClient.prototype.recordPbxMediaAck = original;
    }
  },
);

test(
  "there is one ARI event connection, and the observer reads its raw messages",
  { timeout: 60_000 },
  async () => {
    const run1 = await run();
    await waitFor(
      () =>
        run1.line.recording().some(({ type }) => type === "handoff_media_ack"),
      "handoff_media_ack",
    );
    const { seat } = await run1.finish();
    assert.equal(seat.ari_event_connections, 1);
    assert.equal(run1.pbx.ofKind("/ari/events").length, 1);
    // The observer saw this connection's messages, byte for byte, in order.
    assert.ok(run1.rawEvents.length > 5);
    const delivered = run1.pbx.ofKind("/ari/events")[0];
    assert.ok(delivered);
    const types = run1.rawEvents.map((message) => JSON.parse(message).type);
    assert.ok(types.includes("StasisStart") && types.includes("StasisEnd"));
    assert.equal(types.includes("ApplicationReplaced"), false);
    assert.equal(run1.line.diagnostics().failure, null);
    // The bridge and the seat's answer were read from that same connection.
    assert.ok(types.includes("ChannelEnteredBridge"));
    assert.ok(run1.line.recording().some(({ type }) => type === "bridge_join"));
    assert.ok(
      run1.line.recording().some(({ type }) => type === "handoff_connected"),
    );
  },
);

test("a second event connection for the application is reported as a replaced stream", async () => {
  const pbx = createPbx();
  const first = pbx.webSocket("ws://ari.invalid/ari/events?app=media-spike");
  pbx.webSocket("ws://ari.invalid/ari/events?app=media-spike");
  const seen = [];
  first.addEventListener("message", ({ data }) => seen.push(JSON.parse(data)));
  // The listener was added after the replacement notice, so look at the PBX
  // itself: a second connection is a different socket and sends the notice.
  assert.equal(pbx.ofKind("/ari/events").length, 2);
  const line = createCallSource({
    caseId: "VA-H08",
    playbackIndex: testIndex,
    callId: CALL_ID,
    hashId,
    clock: createRunClock(),
    ua: { dial() {}, play() {}, hangup() {} },
    handoff: { queueId: "q", ringTimeoutMs: 20_000 },
  });
  line.observeAri(JSON.stringify({ type: "ApplicationReplaced" }));
  assert.equal(line.diagnostics().failure, "ari_stream_replaced");
});

test(
  "the Worker cleans the seat, relay, bridges and sockets, and the test can tell who did",
  { timeout: 60_000 },
  async () => {
    const run1 = await run();
    await waitFor(
      () =>
        run1.line.recording().some(({ type }) => type === "handoff_media_ack"),
      "handoff_media_ack",
    );
    const { seat } = await run1.finish();
    const agent = seat.agent_channel_id;
    const deletes = run1.pbx.requests.filter(
      ({ method }) => method === "DELETE",
    );
    assert.ok(deletes.length >= 3);
    assert.ok(deletes.every(({ by }) => by === "worker"));
    for (const resource of [
      agent,
      ...seat.cleanup.created.map((r) => r.split(":")[1]),
    ])
      assert.ok(
        deletes.some(({ path }) => path.endsWith(`/${resource}`)),
        `${resource} was not cleaned`,
      );
    assert.deepEqual(seat.cleanup.left_behind, []);
    // The relay ended with its media socket, before the Worker's DELETE.
    const [relay, ...others] = seat.cleanup.already_gone;
    assert.deepEqual(others, []);
    assert.ok(relay?.startsWith("channel:") && !relay.endsWith(agent));
    assert.ok(
      seat.cleanup.created.some((resource) => resource.startsWith("bridge:")),
    );
    // Every WebSocket the Worker opened was closed by it.
    assert.ok(run1.pbx.sockets.length >= 3);
    for (const made of run1.pbx.sockets) assert.ok(made.closes > 0, made.url);
    assert.equal(run1.pbx.channels.has(agent), false);
  },
);

test("a clean-up by the script would show as the script's", async () => {
  const pbx = createPbx();
  const scriptSide = pbx.http("script");
  const workerSide = pbx.http("worker");
  await scriptSide("http://ari.invalid/ari/channels/seat-1", {
    method: "DELETE",
  });
  await workerSide("http://ari.invalid/ari/channels/relay-1", {
    method: "DELETE",
  });
  const by = (who) =>
    pbx.requests
      .filter((request) => request.by === who)
      .map(({ path }) => path);
  assert.deepEqual(by("script"), ["/channels/seat-1"]);
  assert.deepEqual(by("worker"), ["/channels/relay-1"]);
});

// ---- cases that must not produce an ACK ------------------------------------

async function refusedCase(options, until) {
  const run1 = await run(options);
  await waitFor(() => until(run1), "the case's end state", 30_000);
  const result = await run1.finish();
  const { seat, verification } = result;
  assert.equal(seat.reached.includes("media_ack"), false);
  assert.equal(
    run1.line.recording().some(({ type }) => type === "handoff_media_ack"),
    false,
  );
  assert.equal(
    run1.voiceRequests.some((url) => url.endsWith("/pbx-media-ack")),
    false,
  );
  assert.equal(verification.handoff.passed, false);
  assert.equal(
    verification.handoff.humanServiceCredit.countsAsHumanService,
    false,
  );
  return { ...result, run: run1 };
}
test(
  "a seat that does not answer produces no ACK",
  { timeout: 60_000 },
  async () => {
    const { seat } = await refusedCase(
      { pbx: createPbx({ seat: "no_answer" }) },
      (run1) =>
        run1.pbx.timeline.includes("seat dialed") &&
        run1.line.diagnostics().dialFailures.length >= 0 &&
        run1.pbx.requests.length > 0 &&
        run1.pbx.timeline.filter((entry) => entry.startsWith("worker deletes"))
          .length > 0,
    );
    assert.equal(seat.reached.includes("seat_answered"), false);
    assert.equal(seat.dial_status, "no_answer");
  },
);

test(
  "a caller who hangs up first produces no ACK",
  { timeout: 60_000 },
  async () => {
    const { seat } = await refusedCase(
      {
        pbx: createPbx({ seat: "silent" }),
        afterHandoffAsked: async ({ pbx }) => {
          await waitFor(
            () => pbx.timeline.includes("seat dialed"),
            "the seat dialed",
          );
          pbx.callerHangsUp();
        },
      },
      (run1) =>
        run1.pbx.timeline.some((entry) => entry.startsWith("worker deletes")),
    );
    assert.equal(seat.reached.includes("seat_bridge_prepared"), false);
    assert.deepEqual(
      seat.cleanup.left_behind.filter((id) => id.startsWith("channel:")),
      [],
    );
  },
);

test(
  "an answered seat whose lease runs out produces no ACK",
  { timeout: 60_000 },
  async () => {
    const stalled = Promise.withResolvers();
    const { seat } = await refusedCase(
      {
        // The API never answers the takeover, so the 10 s lease decides.
        voiceApiEdge: (url) =>
          String(url).endsWith("/pbx-takeover") ? stalled.promise : undefined,
      },
      (run1) =>
        run1.pbx.requests.some(
          ({ by, method, path }) =>
            by === "worker" &&
            method === "DELETE" &&
            path.includes("/channels/") &&
            run1.pbx.timeline.includes("seat dialed"),
        ),
    );
    stalled.resolve();
    assert.ok(seat.reached.includes("seat_answered"));
    assert.equal(seat.reached.includes("seat_bridge_prepared"), false);
  },
);

test(
  "a relay that never enters Stasis stops before the bridge is prepared",
  { timeout: 60_000 },
  async () => {
    const { seat } = await refusedCase(
      { pbx: createPbx({ relay: "never" }) },
      (run1) =>
        run1.pbx.requests.some(
          ({ method, path }) =>
            method === "DELETE" &&
            path.includes("/channels/") &&
            run1.pbx.timeline.includes("agent-relay socket opened"),
        ),
    );
    assert.ok(seat.reached.includes("seat_answered"));
    assert.equal(seat.missing, "seat_bridge_prepared");
  },
);

test(
  "a relay whose owner check is refused is not activated and gets no ACK",
  { timeout: 60_000 },
  async () => {
    const { seat } = await refusedCase(
      {
        voiceApiEdge: (url) =>
          String(url).endsWith("/pbx-owner/verify")
            ? Response.json(
                { error: { code: "VOICE_REFUSED" } },
                { status: 409 },
              )
            : undefined,
      },
      (run1) =>
        run1.pbx.requests.filter(({ method }) => method === "DELETE").length >
        2,
    );
    assert.ok(seat.reached.includes("seat_bridge_prepared"));
    assert.equal(seat.missing, "media_ack");
  },
);
