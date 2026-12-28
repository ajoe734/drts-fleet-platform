// One phone call through the real path: PJSUA2 caller, pinned PBX, formal Worker,
// API fault listener, API observer, formal API and PostgreSQL. It collects what
// each side observed on the run's clock and leaves the judging to run.mjs.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  classifyVoiceApiEndpoint,
  createApiObserverCore,
} from "../../../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import { createAriProbes } from "../../asterisk/ari-probes.mjs";
import { startAriRelay } from "../../asterisk/isolated/ari-relay.mjs";
import { readCapture } from "../../asterisk/isolated/capture.mjs";
import { ENTITY_ID } from "../../asterisk/isolated/staging.mjs";
import { runAsteriskLifecycle } from "../../asterisk/lifecycle.mjs";
import { artifactRef, digestBytes } from "../../evidence/format.mjs";
import { createUaCaller } from "../../scenario/ua-caller.mjs";
import { createApiFaultControls } from "../fault-api-controls.mjs";
import { startProviderPeer } from "./provider-peer.mjs";
import {
  API,
  APP,
  ENDPOINT,
  PORTS,
  ari,
  buildOf,
  exited,
  log,
  pbxDriver,
  stagePbx,
  startWorker,
  stop,
  text,
  until,
  wallClock,
} from "./stack.mjs";

const CAPTURE =
  "ip and src host 127.0.0.1 and dst host 127.0.0.1 and udp and (port 15060 or port 15061 or portrange 16000-16019)";
const json = (body) => {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
};

/**
 * @param context The run: `evidence`, `work`, `pbxPackage`, `candidateSha`,
 *   `fixture`, `clock`, `hashId`, `corpus`, `clips`, `script`, `identityOrigin`
 *   and `countOpenOffers(channelId)`.
 * @param scenario `active(call)` runs while the call is up. `decide(call,
 *   reply)` may hold a reply of the API. See createApiFaultControls.
 *   `withhold(call, exchange)` may keep a request from the API.
 */
export async function runCall(context, name, scenario) {
  const { clock, corpus, fixture, hashId } = context;
  const directory = `${context.evidence}/${name}`;
  mkdirSync(directory, { mode: 0o700 });
  mkdirSync(`${directory}/artifacts`, { mode: 0o700 });
  const stage = `${context.work}/${name}`;
  const password = await stagePbx(stage, context.pbxPackage, fixture);
  const runNamespaceHash = hashId("run", randomUUID());
  const startedAt = new Date().toISOString();
  const startedAtMs = Date.parse(startedAt);
  const abort = new AbortController();
  const children = {};
  const store = (bytes) => {
    const digest = digestBytes(bytes);
    writeFileSync(`${directory}/artifacts/${digest}`, bytes, { mode: 0o600 });
    return artifactRef(digest);
  };

  // Observations hold raw IDs and stay in memory. run.mjs keeps their hashes.
  const call = {
    name,
    clock,
    callId: `${randomUUID()}@fault`,
    ari: [],
    api: [],
    provider: [],
    duplex: [],
    peer: [],
    ua: [],
    gaps: [],
    until: (what, test, timeoutMs = 20_000) => until(what, test, timeoutMs, 10),
  };
  call.callIdHash = hashId("call", call.callId);
  call.pcapPath = `${directory}/sip-rtp.pcap`;

  // Whatever was started ends with the call, however far it got.
  const closers = [];
  try {
    return await holdCall();
  } finally {
    for (const close of closers.reverse()) await close();
    scenario.finished?.(call);
  }

  async function holdCall() {
    let toProbes = () => {};
    let interruptProbes = () => {};
    let workers = 0;
    let takeovers = 0;
    let replacedStreams = 0;
    const relay = await startAriRelay({
      port: PORTS.relay,
      target: PORTS.ari,
      onEvent: (frame) => {
        const event = { ...JSON.parse(frame), atMs: clock.now() };
        call.ari.push(event);
        // The PBX moves the application from one stream to the next at once, and
        // the relay reads both. So a planned takeover loses no event.
        if (event.type === "ApplicationReplaced" && takeovers < workers - 1)
          takeovers++;
        else toProbes(frame);
      },
      onGap: (reason) => {
        if (reason === "pbx_closed" && replacedStreams < takeovers)
          return void replacedStreams++;
        call.gaps.push(reason);
        interruptProbes();
      },
      onMediaText: () => {},
    });
    closers.push(relay.close);
    const peer = await startProviderPeer({
      port: PORTS.provider,
      clips: context.clips,
      script: context.script,
      now: clock.now,
      onNote: (note) => call.peer.push(note),
    });
    closers.push(peer.close);
    call.cutProvider = peer.cut;

    const channelIds = (prefix) =>
      call.ari
        .filter(
          ({ type, channel }) =>
            type === "StasisStart" && channel.name.startsWith(prefix),
        )
        .map(({ channel }) => channel.id);
    call.channelId = () => channelIds(`PJSIP/${ENDPOINT}-`)[0];

    // ---- API side ---------------------------------------------------------------
    const observer = createApiObserverCore({
      upstreamBaseUrl: `${API}/api`,
      expectedCandidateSha: context.candidateSha,
    });
    const sessions = new Map();
    const { listener, api_timeout } = createApiFaultControls({
      clock,
      hashId,
      callIdHash: (sessionIdHash) => sessions.get(sessionIdHash),
      decide: async (reply) => scenario.decide?.(call, reply),
      decisionTimeoutMs: 5000,
      async handleRequest(request) {
        const { pathname } = new URL(request.url, API);
        const exchange = {
          ...classifyVoiceApiEndpoint(request.method, pathname),
          method: request.method,
          pathname,
          sentAtMs: clock.now(),
          request: json(request.body),
          // For a resend of the very same request. Never written anywhere.
          raw: request,
        };
        call.api.push(exchange);
        if (await scenario.withhold?.(call, exchange))
          throw new Error("This request never reached the API");
        const reply = await observer.handleRequest(request);
        exchange.atMs = clock.now();
        exchange.statusCode = reply.statusCode;
        exchange.reply = json(reply.body);
        if (exchange.kind === "pbx_admission") {
          const started = call.ari.find(
            ({ type, channel }) =>
              type === "StasisStart" &&
              channel.id === exchange.request?.providerCallId,
          );
          const accepted = exchange.reply?.data;
          // Bound by the PBX's own SIP Call-ID of the channel that was admitted.
          if (accepted?.session_id && started)
            sessions.set(
              hashId("session", accepted.session_id),
              hashId("call", started.channel.protocol_id),
            );
        }
        return reply;
      },
    });
    call.controls = { api_timeout };
    const server = createServer(listener);
    server.listen(PORTS.observer, "127.0.0.1");
    await once(server, "listening");
    closers.push(async () => {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    });
    const admitted = () =>
      call.api.find(({ kind, reply }) => kind === "pbx_admission" && reply);
    call.admission = () => admitted()?.reply.data;
    call.admissionRequest = () => admitted()?.request;
    call.takeovers = () => takeovers;

    // ---- Worker and caller --------------------------------------------------------
    call.startWorker = () => {
      const child = startWorker({
        logPath: `${directory}/worker-${++workers}.log`,
        password,
        identityOrigin: context.identityOrigin,
        onReport: ({ type, atUs, ...fields }) => {
          const observed = { atMs: clock.fromMonotonicUs(atUs), ...fields };
          if (type === "provider") call.provider.push(observed);
          else call.duplex.push(observed);
        },
      });
      closers.push(() => stop(child));
      return child;
    };
    const ua = createUaCaller({
      directory,
      playbackAssets: corpus.playbackAssets,
      assetRoot: corpus.assetRoot,
      clock,
      onFrame: (frame) => call.ua.push(frame),
    });
    call.play = (clip) =>
      ua.play({ transcoded_sha256: corpus.sha256(clip), overlays: [] });
    call.hangup = () => ua.hangup();
    call.uaSaw = (type) => call.ua.find((frame) => frame.type === type);

    async function endCall() {
      ua.hangup();
      const { code, stderr } = await ua.exited;
      writeFileSync(`${directory}/ua.log`, stderr, { mode: 0o600 });
      if (code !== 0) throw new Error("The UA failed. See ua.log");
      await delay(300); // tcpdump reads the last packets before it is stopped.
      await stop(children.capture);
      call.pcap = readFileSync(call.pcapPath);
      const captured = readCapture(call.pcap);
      if (captured.callId !== call.callId)
        throw new Error("UA and capture disagree on the Call-ID");
      const side = ({ counters, ssrc }) => ({
        ...counters,
        ssrcHash: hashId("ssrc", String(ssrc ?? "none")),
      });
      call.capture = {
        inviteMs: captured.inviteMs - startedAtMs,
        answeredMs: captured.answeredMs - startedAtMs,
        endedMs: captured.endedMs - startedAtMs,
        hangupCause: captured.hangupCause,
        uaToPbx: side(captured.uaToPbx),
        pbxToUa: side(captured.pbxToUa),
      };
      call.trace = store(Buffer.from(JSON.stringify(call.capture)));
      return {
        sip: {
          callIdHash: hashId("call", captured.callId),
          source: "sip_ua",
          inviteMs: call.capture.inviteMs,
          answeredMs: call.capture.answeredMs,
          answerStatus: 200, // readCall accepts no other answer.
          endedMs: call.capture.endedMs,
          hangupCause: captured.hangupCause,
          trace: call.trace,
        },
      };
    }

    const settle = async (count, timeoutMs = 8000) => {
      const deadline = performance.now() + timeoutMs;
      for (;;) {
        const value = await count();
        if (value === 0 || performance.now() >= deadline) return value;
        await delay(100);
      }
    };
    const request = (options) => ari(password, options);
    const { probes } = createAriProbes({
      runNamespaceHash,
      startedAt,
      application: APP,
      callerEndpoint: ENDPOINT,
      request,
      subscribe: (onMessage, onInterrupted) => {
        toProbes = onMessage;
        interruptProbes = onInterrupted;
      },
      clock: wallClock,
      hashId,
      storeArtifact: async (bytes) => void store(bytes),
      requestTimeoutMs: 10_000,
      counters: {
        openProviderSessions: () => settle(async () => peer.open()),
        async orphanedFixtures() {
          const running = [children.capture].filter((child) => !exited(child));
          const sockets = await text("ss", [
            "-Hnua",
            "sport = :15061 or sport = :16000 or sport = :16001",
          ]);
          return running.length + sockets.split("\n").filter(Boolean).length;
        },
        orphanedOffers: () =>
          settle(() => context.countOpenOffers(call.channelId())),
        async orphanedRecordings({ signal }) {
          const { status, body } = await request({
            method: "GET",
            path: "/recordings/stored",
            signal,
          });
          if (status !== 200) throw new Error("Unreadable recordings");
          const files = readdirSync(`${stage}/spool`, {
            recursive: true,
            withFileTypes: true,
          });
          return body.length + files.filter((entry) => entry.isFile()).length;
        },
      },
    });

    let failure;
    call.lifecycle = await runAsteriskLifecycle({
      isolation: {
        environment: "isolated_hosted",
        runNamespaceHash,
        candidateSha: context.candidateSha,
      },
      build: buildOf(runNamespaceHash),
      driver: pbxDriver(stage, `${directory}/pbx-console.log`),
      readyTimeoutMs: 40_000,
      stopTimeoutMs: 15_000,
      signal: abort.signal,
      probes: {
        ...probes,
        probeRtpCounters: async ({ callIdHash }) => {
          const side = ({
            packets,
            payloadBytes,
            lostPackets,
            jitterUs,
            ssrcHash,
          }) => ({ packets, payloadBytes, lostPackets, jitterUs, ssrcHash });
          return {
            runNamespaceHash,
            callIdHash,
            channelIdHash: hashId("channel", call.channelId()),
            externalMediaIdHash: hashId("channel", channelIds("WebSocket/")[0]),
            uaToPbx: side(call.capture.uaToPbx),
            pbxToUa: side(call.capture.pbxToUa),
            trace: call.trace,
          };
        },
      },
      ua: {
        async startCall() {
          call.worker = call.startWorker();
          let subscribed = false;
          void relay.connected.then(() => (subscribed = true));
          await until(
            "the Worker subscribes to ARI",
            () => {
              if (exited(call.worker))
                throw new Error("The Worker exited during startup");
              return subscribed;
            },
            30_000,
          );
          const captureLog = `${directory}/capture.log`;
          const output = log(captureLog);
          children.capture = spawn(
            "tcpdump",
            [
              ..."-n -U --immediate-mode -B 32768 -s 0 -i lo -w".split(" "),
              call.pcapPath,
              CAPTURE,
            ],
            { stdio: ["ignore", output, output] },
          );
          closers.push(() => stop(children.capture));
          await until(
            "the packet capture",
            () => readFileSync(captureLog, "utf8").includes("listening on lo"),
            5000,
          );
          ua.dial(call.callId);
          await call.until("the call is answered", () => {
            if (call.uaSaw("closed") && !call.uaSaw("answered"))
              throw new Error("The UA ended before the answer");
            return call.uaSaw("answered");
          });
          return { callIdHash: call.callIdHash, handle: { name } };
        },
        hangupCall: endCall,
        abortCall: endCall,
      },
      async onCallActive() {
        const started = call.ari.find(({ type }) => type === "StasisStart");
        if (started?.asterisk_id !== ENTITY_ID)
          throw new Error("Unexpected PBX entity ID");
        try {
          await scenario.active(call);
        } catch (error) {
          failure = error; // The lifecycle would report only its own code.
        }
      },
    });
    call.endedAtMs = clock.now();
    if (failure) throw failure;
    return call;
  }
}
