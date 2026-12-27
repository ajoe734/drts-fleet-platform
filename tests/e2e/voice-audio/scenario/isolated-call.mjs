import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import { createCallSource, createRunClock } from "./call-source.mjs";
import { formalReply } from "./formal-wire.mjs";
import { formalHandoff, nativeBoundary, seatCall } from "./isolated-seat.mjs";
import {
  BYE_FIELDS,
  LEG_FIELDS,
  RTP_FIELDS,
  byesOf,
  decodeUlaw,
  isLoud,
  reportCall,
  reportFailedCall,
  rtpOf,
  seatLegsOf,
  tone,
} from "./seat-audio.mjs";
import { indexPlaybackAssets } from "./timeline.mjs";
import { createUaCaller } from "./ua-caller.mjs";
import {
  executeAndVerifyCase,
  verifyHandoffLifecycle,
} from "./verification.mjs";

// Drives executeCase with the real PJSUA2 caller and the pinned Asterisk inside
// run-isolated.sh. The assistant is a tone, and the Voice API and provider
// replies are stand-ins written below. This proves the SIP, bridge, RTP,
// playback and hangup wiring. It is not a provider call and not a case pass.
//
// Exit 0: every call did what is expected, both formal handoffs reached their
// media ACK, the caller and the seat UA then heard each other, and each formal
// handoff that had to fail did so cleanly. Exit 3: the calls are fine and one of
// the two formal handoffs did not reach its ACK. Any other status: a call failed.

const PBX = "127.0.0.1:18088";
const APP = "media-spike";
const LINE = "http://voice-api.stand-in/api/callcenter/voice";
const SESSION = "stand-in";
const CALLER_RTP = 16000;
const SEAT_SIP = 15071;
const SIP_PORTS = { pbx: 15060, caller: 15061, seat: SEAT_SIP };
const RTP_PORTS = { caller: CALLER_RTP, seat: 16004 };
const PROGRESS_MS = 3000;
const TWO_WAY_STEP = "evt_h08_two_way"; // VA-H08 stops here, whatever is heard.
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

const [evidence] = process.argv.slice(2);
const { VOICE_SPIKE_ARI_PASSWORD, VOICE_SPIKE_CANDIDATE_SHA } = process.env;
const authorization = `Basic ${Buffer.from(
  `${APP}:${VOICE_SPIKE_ARI_PASSWORD}`,
).toString("base64")}`;
const assetRoot = new URL(
  "../../../fixtures/voice-audio-e2e/",
  import.meta.url,
);
const { playbackAssets } = await validateCorpus(
  JSON.parse(readFileSync(new URL("manifest.json", assetRoot), "utf8")),
  { assetRoot },
);
const playbackIndex = indexPlaybackAssets(playbackAssets);
const hashId = createCorrelationHasher(randomBytes(32));
const { cases } = JSON.parse(
  readFileSync(
    new URL(
      "../../../fixtures/voice-customer-service/cases-86.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const effectsOf = (caseId) =>
  cases.find(({ case_id }) => case_id === caseId).expected_effects;
// What the caller says to the seat. No step of VA-H08 plays this clip.
const { transcoded: talk } = playbackAssets.find(
  ({ turn_id }) => turn_id === "utt_c04_01",
);
const talkClip = {
  sha256: talk.sha256,
  ms: talk.duration_ms,
  pcm: decodeUlaw(readFileSync(new URL(talk.location, assetRoot))),
};

// Zero crossings are enough to tell the two prompt tones apart.
function pitch(wavPath) {
  const pcm = readFileSync(wavPath).subarray(44);
  let crossings = 0;
  for (let i = 2; i + 1 < pcm.length; i += 2)
    if (pcm.readInt16LE(i - 2) < 0 !== pcm.readInt16LE(i) < 0) crossings++;
  return (crossings * 8000) / pcm.length;
}

// ---- Asterisk ---------------------------------------------------------------

async function ari(method, path, query = {}) {
  const url = new URL(`http://${PBX}/ari/${path}`);
  for (const [key, value] of Object.entries(query))
    url.searchParams.set(key, value);
  const response = await fetch(url, {
    method,
    headers: { authorization },
    signal: AbortSignal.timeout(2000),
  });
  if (response.status === 404 && method === "DELETE") return null;
  assert(
    response.ok,
    `ARI ${method} ${path.split("/")[0]}: ${response.status}`,
  );
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}
/** What the PBX holds while the caller is still on the line. */
async function inventory(carrierId) {
  const [channels, bridges] = await Promise.all([
    ari("GET", "channels"),
    ari("GET", "bridges"),
  ]);
  return {
    channels: channels.map(({ id, name, state }) => ({
      name,
      state,
      caller: id === carrierId,
    })),
    bridges: bridges.map(({ channels: members }) => members.length),
  };
}
/** What the PBX still holds once it has had time to let go of a call. */
async function remains() {
  const deadline = AbortSignal.timeout(5000);
  for (;;) {
    const [channels, bridges] = await Promise.all([
      ari("GET", "channels"),
      ari("GET", "bridges"),
    ]);
    const left = { channels: channels.length, bridges: bridges.length };
    if (left.channels + left.bridges === 0 || deadline.aborted) return left;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
const opened = (socket) =>
  new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("socket failed")), {
      once: true,
    });
  });

/** Calls `onCallerSpeechEnded` after each stretch of caller speech on the wire. */
function createListener(onCallerSpeechEnded) {
  function listen({ data }) {
    if (typeof data === "string") return;
    const bytes = Buffer.from(data);
    for (let at = 0; at < bytes.length; at += 160) {
      const loud = isLoud(bytes.subarray(at, at + 160));
      listen.quiet = loud ? 0 : listen.quiet + 1;
      listen.speaking ||= loud;
      if (listen.speaking && listen.quiet === 35) {
        listen.speaking = false;
        onCallerSpeechEnded();
      }
    }
  }
  listen.quiet = 0;
  listen.speaking = false;
  return listen;
}

/**
 * Answers one call and carries both directions of its assistant audio. Only
 * the first seven calls use it. A formal handoff has no such stand-in: the
 * Worker's PbxGateway answers it (see formalHandoff in isolated-seat.mjs).
 */
async function createPeer(onEvent, onCallerSpeechEnded) {
  const events = new WebSocket(`ws://${PBX}/ari/events?app=${APP}`, {
    headers: { authorization },
  });
  const waiting = [];
  events.addEventListener("message", ({ data }) => {
    onEvent(data);
    const event = JSON.parse(data);
    for (const entry of [...waiting])
      if (entry.matches(event)) {
        waiting.splice(waiting.indexOf(entry), 1);
        entry.resolve(event);
      }
  });
  await opened(events);
  const until = (matches) => {
    const { promise, resolve } = Promise.withResolvers();
    waiting.push({ matches, resolve });
    return promise;
  };
  const started = (id) => (event) =>
    event.type === "StasisStart" && (!id || event.channel.id === id);
  const mediaId = randomUUID();
  const bridgeId = randomUUID();
  let media;
  let carrierId;

  const listen = createListener(onCallerSpeechEnded);

  return {
    async answer() {
      const { channel } = await until(started());
      carrierId = channel.id;
      const left = until(
        (event) => event.type === "StasisEnd" && event.channel.id === carrierId,
      );
      await ari("POST", "bridges", { bridgeId, type: "mixing,proxy_media" });
      const mediaStarted = until(started(mediaId));
      await ari("POST", "channels/externalMedia", {
        channelId: mediaId,
        app: APP,
        external_host: "INCOMING",
        connection_type: "server",
        transport: "websocket",
        encapsulation: "none",
        format: "ulaw",
        transport_data: "f(json)",
      });
      const { value } = await ari("GET", `channels/${mediaId}/variable`, {
        variable: "MEDIA_WEBSOCKET_CONNECTION_ID",
      });
      media = new WebSocket(`ws://${PBX}/media/${value}`, "media");
      media.binaryType = "arraybuffer";
      media.addEventListener("message", listen);
      await opened(media);
      await mediaStarted;
      await ari("POST", `bridges/${bridgeId}/addChannel`, {
        channel: `${carrierId},${mediaId}`,
      });
      await ari("POST", `channels/${encodeURIComponent(carrierId)}/answer`);
      return { carrierId, left };
    },
    say: (hz, ms) => media.send(tone(hz, ms)),
    drop: () => ari("DELETE", `channels/${encodeURIComponent(carrierId)}`),
    async release() {
      await ari("DELETE", `channels/${mediaId}`);
      await ari("DELETE", `bridges/${bridgeId}`);
      media?.close();
      events.close();
    },
  };
}

// ---- Independent RTP capture ------------------------------------------------

async function startCapture(file) {
  const options = ["-n", "-U", "--immediate-mode", "-B", "32768", "-s", "0"];
  const child = spawn("tcpdump", [...options, "-i", "lo", "-w", file, "udp"], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  const { promise, resolve } = Promise.withResolvers();
  child.on("close", resolve);
  // tcpdump announces that it is listening on stderr.
  await new Promise((ready) => child.stderr.once("data", ready));
  return () => {
    child.kill("SIGTERM");
    return promise;
  };
}

/** The chosen fields of each captured packet that matches the filter. */
function captured(file, decodeAs, filter, fields) {
  const rows = execFileSync(
    "tshark",
    [
      ...["-r", file, "-Y", filter, "-T", "fields"],
      ...[decodeAs].flat().flatMap((port) => ["-d", port]),
      ...fields.flatMap((field) => ["-e", field]),
    ],
    {
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  return rows
    .split("\n")
    .filter(Boolean)
    .map((row) => row.split("\t"));
}

/** SIP between the PBX and the seat, for example ["INVITE", "180", "200"]. */
const seatSip = (file) =>
  captured(file, `udp.port==${SEAT_SIP},sip`, `sip && udp.port==${SEAT_SIP}`, [
    "sip.Method",
    "sip.Status-Code",
  ]).map(([method, status]) => method || status);

/** What the PBX and both UAs sent each other in a formal call. */
function talkOnTheWire(file, toRunMs) {
  const sip = Object.values(SIP_PORTS).map((port) => `udp.port==${port},sip`);
  return {
    rtp: rtpOf(
      captured(
        file,
        "udp.port==16000-16019,rtp",
        `rtp.p_type==0 && (udp.port==${RTP_PORTS.caller} || udp.port==${RTP_PORTS.seat})`,
        RTP_FIELDS,
      ),
      RTP_PORTS,
      toRunMs,
    ),
    byes: byesOf(
      captured(file, sip, 'sip.CSeq.method=="BYE"', BYE_FIELDS),
      SIP_PORTS,
      toRunMs,
    ),
    legs: seatLegsOf(
      captured(file, sip, `sip && udp.port==${SEAT_SIP}`, LEG_FIELDS),
      SIP_PORTS,
      toRunMs,
    ),
  };
}

/** When each side began to be loud again after at least 300 ms of quiet. */
function speechOnTheWire(file) {
  const rows = captured(
    file,
    "udp.port==16000-16019,rtp",
    `rtp.p_type==0 && udp.port==${CALLER_RTP}`,
    ["frame.time_epoch", "udp.dstport", "rtp.payload"],
  );
  const packets = { caller: 0, assistant: 0 };
  const starts = { caller: [], assistant: [] };
  const last = {};
  for (const [at, port, payload = ""] of rows) {
    const from = Number(port) === CALLER_RTP ? "assistant" : "caller";
    packets[from]++;
    if (!isLoud(Buffer.from(payload.replaceAll(":", ""), "hex"))) continue;
    const atMs = Number(at) * 1000;
    if (!(atMs - last[from] < 300)) starts[from].push(atMs);
    last[from] = atMs;
  }
  return { packets, starts };
}

/**
 * What a formal call shows about the seat: the two-way talk after an ACK, how a
 * handoff failed, or both when the second attempt got through.
 */
function reportSeat({ script, seat, recording, remaining, pcap, startedAt }) {
  const { rtp, byes, legs } = talkOnTheWire(
    pcap,
    (epochMs) => epochMs - startedAt,
  );
  const conduct = script.conduct();
  const attempt = script.attempt();
  const attemptHash = (number) =>
    hashId("handoff_attempt", `${conduct.handoffId}/${number}`);
  const [first, second] = [attemptHash(1), attemptHash(2)];
  const twoWay =
    seat.talk &&
    reportCall({
      first: script.first,
      seat,
      attempt,
      recording: seat.failure
        ? recording.filter(({ attemptIdHash }) => attemptIdHash !== first)
        : recording,
      hashId,
      clip: talkClip,
      rtp,
      byes,
      remaining,
    });
  // The case stops with the first attempt, so the second one is judged here.
  const lifecycle =
    twoWay &&
    seat.failure &&
    verifyHandoffLifecycle({
      events: recording,
      callIdHash: recording[0].callIdHash,
      attemptIdHash: second,
      expectedOutcome: "connected",
      caseId: "VA-H08",
    });
  const connected = lifecycle && {
    ...twoWay,
    passed:
      twoWay.passed && lifecycle.passed && twoWay.attempt_id_hash === second,
    bridge_attempt: attempt.completion?.bridgeAttempt ?? null,
    lifecycle_reasons: lifecycle.reasons,
  };
  return {
    twoWay: connected ?? twoWay,
    failed:
      seat.failure &&
      reportFailedCall({
        path: script.path,
        seat,
        conduct,
        clip: talkClip,
        rtp,
        byes,
        legs,
        remaining,
        effectsOf,
        connected,
      }),
  };
}

// ---- One call ---------------------------------------------------------------

async function call(name, caseId, script) {
  const directory = join(evidence, name);
  mkdirSync(directory, { mode: 0o700 });
  const stopCapture = await startCapture(join(directory, "call.pcap"));
  const clock = createRunClock();
  const startedAt = Date.now() - clock.now(); // The capture has epoch time.
  let line;
  let peer;
  const ua = createUaCaller({
    directory,
    playbackAssets,
    assetRoot,
    clock,
    onFrame(frame) {
      // What follows the ACK is no part of the case. The script keeps it apart.
      if (script.overheard?.(frame)) return;
      line.observeUa(frame);
      if (frame.type === "speech_ended") script.heard?.(frame.id, peer, api);
    },
  });
  line = createCallSource({
    caseId,
    playbackIndex,
    callId: `${randomUUID()}@scenario`,
    hashId,
    clock,
    ua,
    handoff: script.handoff,
    // The prompt tone decides, not the position in the case.
    selectTurn({ audio }) {
      const hz = pitch(audio.path);
      const [turnId] =
        Object.entries(script.prompts ?? {}).find(
          ([, prompt]) => Math.abs(prompt - hz) < 20,
        ) ?? [];
      return { turnId, reason: `heard ${Math.round(hz)} Hz` };
    },
  });
  // Stand-in replies through the API's own serializer. No API or provider runs.
  const voiceApi = line.observeFetch(async (_url, { reply, status }) =>
    formalReply(reply, status),
  );
  const api = (path, body, reply) =>
    voiceApi(`${LINE}/${path}`, {
      method: "POST",
      body: JSON.stringify(body),
      reply,
    });
  const onEvent = (message) => line.observeAri(message);
  const onCallerSpeechEnded = () => script.callerSpoke?.(peer);
  peer = await (script.createPeer
    ? script.createPeer({
        app: APP,
        directory,
        ariConfig: {
          baseUrl: `http://${PBX}`,
          ariUsername: APP,
          ariPassword: VOICE_SPIKE_ARI_PASSWORD,
        },
        wsBaseUrl: `ws://${PBX}`,
        sessionId: SESSION,
        clock,
        voiceApi,
        onEvent,
        tone,
        hear: createListener(onCallerSpeechEnded),
      })
    : createPeer(onEvent, onCallerSpeechEnded));
  try {
    const done = executeAndVerifyCase(
      {
        caseId,
        playbackIndex,
        callIdHash: line.callIdHash,
        source: line.source,
        send: line.send,
        clock,
        timeoutMs: script.caseStepMs ?? 15_000,
        signal: AbortSignal.timeout(60_000),
      },
      script.verify,
    );
    const { carrierId, left } = await peer.answer();
    // A script that supplies its own peer has the Worker admit the call.
    if (!script.createPeer)
      await api(
        "pbx/admissions",
        { providerCallId: carrierId },
        { sessionId: SESSION, epoch: 1, expiresIn: 60 },
      );
    line.observeProvider({
      event_type: "provider_connected",
      provider: "openai",
      connection_sha256: "0".repeat(64),
    });
    await script.ready(peer, api, {
      app: APP,
      ariConfig: {
        baseUrl: `http://${PBX}`,
        ariUsername: APP,
        ariPassword: VOICE_SPIKE_ARI_PASSWORD,
      },
      carrierId,
      clock,
      inventory: () => inventory(carrierId),
      seen: (type) => line.recording().some((event) => event.type === type),
      sessionId: SESSION,
      tool: (name, data) => tool(api, name, {}, { outcome: "ok", data }),
      voiceApi,
    });
    const { execution: result, verification } = await done;
    await ua.spoken();
    let seat = await script.finish?.(ua, talkClip);
    ua.hangup();
    const exit = await ua.exited;
    assert(exit.code === 0, `${name}: the UA failed: ${exit.stderr}`);
    await left;
    // What the caller's hangup left to clean up is the Worker's to clean.
    if (script.closed) seat = await script.closed(seat);
    // The Worker still runs, so this is what it cleaned up for this one call.
    const judged = Boolean(seat?.talk || seat?.failure);
    const remaining = judged && (await remains());
    await stopCapture();
    const pcap = join(directory, "call.pcap");
    const { twoWay, failed } = judged
      ? reportSeat({
          script,
          seat,
          recording: line.recording(),
          remaining,
          pcap,
          startedAt,
        })
      : {};
    const { packets, starts } = speechOnTheWire(pcap);
    const [answeredAt] = starts.caller;
    const askedAt = starts.assistant.findLast((at) => at < answeredAt);
    const summary = {
      name,
      case_id: caseId,
      reason: result.reason,
      gaps: result.gaps,
      rejections: result.rejections.map(({ code }) => code),
      commands: result.commands.map(({ type, media }) => ({
        type,
        turn_id: media?.turn_id,
        clip_sha256: media?.transcoded_sha256,
      })),
      events: line
        .recording()
        .map(({ type, atMs, sourceAtMs }) => ({ type, atMs, sourceAtMs })),
      media_waits: result.mediaWaits,
      diagnostics: line.diagnostics(),
      rtp_packets: packets,
      caller_after_assistant_ms: Math.round((answeredAt - askedAt) * 10) / 10,
      ...(seat && {
        seat: { ...seat, sip: seatSip(pcap) },
        ...(twoWay && { two_way: twoWay }),
        ...(failed && { failed_handoff: failed }),
        handoff: {
          passed: verification.handoff.passed,
          observed_state: verification.handoff.observedState,
          reasons: verification.handoff.reasons,
          counts_as_human_service:
            verification.handoff.humanServiceCredit.countsAsHumanService,
          // The seat really was called on a channel of its own.
          connected_on_seat_channel: line
            .recording()
            .filter(({ type }) => type === "handoff_connected")
            .map(
              ({ agentChannelIdHash }) =>
                agentChannelIdHash === hashId("channel", seat.agent_channel_id),
            ),
        },
      }),
    };
    writeFileSync(
      join(directory, "result.json"),
      `${JSON.stringify({ summary, recording: line.recording() }, null, 2)}\n`,
      { flag: "wx" },
    );
    return summary;
  } finally {
    ua.hangup();
    await stopCapture();
    await peer.release();
  }
}

const tool = (api, name, args, result) =>
  api(
    "sessions/stand-in/tool-executions",
    {
      toolCall: { name, args },
      trustedContext: { providerCallId: `stand-in-${name}` },
    },
    result,
  );
const present = (api) =>
  tool(
    api,
    "present_confirmation",
    {},
    {
      outcome: "ok",
      data: {
        confirmation_id: "stand-in-confirmation",
        readback_playback_id: "stand-in-readback",
        proposal_ref: "stand-in-proposal",
        proposal_version: 1,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    },
  );
const prompts = { utt_g01_01: 450, utt_g01_02: 700 };
const calls = [
  await call("two-turns", "VA-G01", {
    prompts,
    ready: (peer) => peer.say(450, 900),
    callerSpoke: (peer) => peer.say(700, 900),
  }),
  await call("barge-in", "VA-C04", {
    async ready(peer, api) {
      await present(api);
      peer.say(450, 3200);
    },
  }),
  // A 700 Hz readback is heard and confirmed. The caller must then recognise the
  // 450 Hz progress report before it ends. No receipt is made up for the last
  // step, so this case has to stop there.
  await call("progress-interruption", "VA-R05", {
    prompts: { utt_r05_01: 450 },
    async ready(peer, api) {
      await present(api);
      peer.say(700, 900);
    },
    async heard(id, peer, api) {
      if (id !== 1) return;
      const playback = { playbackSequence: 1, playbackGeneration: 1 };
      await api(
        "sessions/stand-in/confirmations/stand-in-confirmation/readback-completed",
        playback,
        { armed: true, confirmationId: "stand-in-confirmation", ...playback },
      );
      await tool(
        api,
        "respond_to_confirmation",
        { proposal_ref: "stand-in-proposal", decision: "confirm" },
        {
          outcome: "pending",
          data: {
            operation_ref: "stand-in-operation",
            receipt_status: "unknown",
          },
        },
      );
      peer.say(450, PROGRESS_MS);
    },
  }),
  await call("far-end-drop", "VA-G01", {
    prompts,
    ready: (peer) => peer.say(450, 900),
    callerSpoke: (peer) => peer.drop(),
  }),
  // One originate request each. These show the seat UA and the observation.
  await call("seat-answers", "VA-H08", seatCall("connected")),
  await call("seat-does-not-answer", "VA-H08", seatCall("no_answer")),
  await call("handoff-withdrawn", "VA-H08", seatCall("withdrawn")),
  // The formal PbxGateway and handoff Worker admit, bridge and transfer these
  // calls. They decide the exit status. The caller hangs up the first one.
  await call("formal-handoff", "VA-H08", formalHandoff()),
  await call(
    "formal-handoff-seat-hangs-up",
    "VA-H08",
    formalHandoff(nativeBoundary(), { first: "seat" }),
  ),
];
const formalCalls = calls.slice(-2);
const [formal] = formalCalls;
// The same Worker, and handoffs that must not connect: why the case stops, and
// what its verification then sees. Only the second attempt gets through.
const failedCalls = [];
for (const [name, path, reason, state] of [
  ["formal-no-answer", "no_answer", "no_answer", "expired"],
  ["formal-second-attempt", "second_attempt", "no_answer", "expired"],
  ["formal-relay-lost", "relay_lost", "event_timeout", "wait"],
  ["formal-withdrawn", "withdrawn", "handoff_withdrawn", "cancelled"],
  [
    "formal-withdrawn-then-answered",
    "withdrawn_answered",
    "handoff_withdrawn",
    "cancelled",
  ],
])
  failedCalls.push({
    item: await call(name, "VA-H08", formalHandoff(nativeBoundary(), { path })),
    reason,
    state,
  });
const reachedAck = ({ seat, handoff }) =>
  seat.missing === null && handoff.passed;
const formalReached = formalCalls.every(reachedAck);

writeFileSync(
  join(evidence, "summary.json"),
  `${JSON.stringify(
    {
      candidate_sha: VOICE_SPIKE_CANDIDATE_SHA,
      evidence: "isolated_media_with_stand_in_api_and_provider",
      live_provider_calls: 0,
      human_agents: 0,
      formal_handoff: {
        status: reachedAck(formal) ? "media_ack_observed" : "blocked",
        reached: formal.seat.reached,
        missing: formal.seat.missing,
        dial_status: formal.seat.dial_status,
        ari_event_connections: formal.seat.ari_event_connections,
        cleanup: formal.seat.cleanup,
        seat_sip: formal.seat.sip,
      },
      // Heard by a seat UA behind a stand-in Voice API. It is no D3 evidence,
      // and it does not finish VA-H08.
      two_way_audio: {
        seat: "simulator",
        voice_api: "stand_in",
        human_agents: 0,
        case_completed: false,
        unsupported_step: TWO_WAY_STEP,
        calls: formalCalls.map(({ name, two_way: report }) => ({
          name,
          passed: report?.passed ?? false,
          reasons: report
            ? [
                ...report.audio.reasons,
                ...report.connection_reasons,
                ...report.hangup.reasons,
              ]
            : ["no_media_ack"],
          seat_recording_sha256:
            report?.audio.seat_heard.recording_sha256 ?? null,
          caller_recording_sha256:
            report?.audio.caller_heard.recording_sha256 ?? null,
          callerToAgentPackets: report?.audio.callerToAgentPackets ?? 0,
          agentToCallerPackets: report?.audio.agentToCallerPackets ?? 0,
        })),
      },
      // The same seat UA and stand-in. No row says that a VA-H case passed, and
      // `met: false` is a difference from cases-86.json that has to be reported.
      failed_handoffs: {
        seat: "simulator",
        voice_api: "stand_in",
        human_agents: 0,
        cases_passed: 0,
        calls: failedCalls.map(
          ({ item: { name, failed_handoff: report } }) => ({
            name,
            passed: report.passed,
            reasons: report.reasons,
            seat_legs: report.seat_legs,
            withdrawal_to_leg_end_seconds: report.withdrawal_to_leg_end_seconds,
            broken_relay_to_leg_end_seconds:
              report.broken_relay_to_leg_end_seconds,
            ai_audio_after_takeover_ms: report.ai_audio_after_takeover_ms,
            seat_recording_sha256: report.seat_recording_sha256,
            caller_recording_sha256: report.caller_recording_sha256,
            ai_recording_sha256: report.ai_recording_sha256,
            expectations: report.expectations,
          }),
        ),
      },
      calls: [...calls, ...failedCalls.map(({ item }) => item)],
    },
    null,
    2,
  )}\n`,
  { flag: "wx" },
);

const STAGES =
  "sip_invite,sip_answer,bridge_join,rtp_first_frame,session_ready";
function expectCall(item, reason, clips) {
  assert(
    item.reason === reason &&
      item.commands.length === clips &&
      item.rejections.length === 0,
    `${item.name}: ${item.reason} ${JSON.stringify(item.diagnostics)}`,
  );
  const stages = item.events.slice(0, 5).map(({ type }) => type);
  assert(stages.join() === STAGES, `${item.name}: ${stages}`);
}
const [turns, bargeIn, progress, dropped, answers, silent, withdrawn] = calls;
expectCall(turns, "steps_complete", 2);
expectCall(bargeIn, "steps_complete", 1);
expectCall(progress, "event_timeout", 1);
expectCall(dropped, "call_ended", 1);
expectCall(answers, "event_timeout", 1);
expectCall(silent, "no_answer", 1);
expectCall(withdrawn, "handoff_withdrawn", 1);
assert(
  progress.gaps[0].target?.type === "receipt_committed" &&
    progress.diagnostics.turnChoices.at(-1).turnId === "utt_r05_01",
  `${progress.name}: ${JSON.stringify(progress)}`,
);
for (const { name, commands, diagnostics } of calls)
  assert(
    !diagnostics.failure &&
      diagnostics.played.map(({ sha256 }) => sha256).join() ===
        commands.map(({ clip_sha256 }) => clip_sha256).join(),
    `${name}: ${JSON.stringify(diagnostics)}`,
  );
// The jitter buffers sit between the wire and what the caller hears, so the
// wire shows the case's 1150 ms plus their delay, never less.
const wireMs = bargeIn.caller_after_assistant_ms;
assert(wireMs >= 1150 && wireMs <= 1350, `barge-in on the wire: ${wireMs} ms`);
// The first snapshot holds 500 ms, and the report is still audible after it.
const overMs = progress.caller_after_assistant_ms;
assert(overMs >= 500 && overMs < PROGRESS_MS, `R05 on the wire: ${overMs} ms`);
console.log(`Barge-in on the wire after ${wireMs} ms, R05 after ${overMs} ms`);

// One application name has one event connection, and it is the Worker's. A
// second one would have replaced it. The Worker leaves nothing of its own.
for (const { name, seat } of [
  ...formalCalls,
  ...failedCalls.map(({ item }) => item),
])
  assert(
    seat.ari_event_connections === 1 &&
      seat.unexpected_requests.length === 0 &&
      seat.cleanup.left_behind.length === 0,
    `${name}: ${JSON.stringify(seat)}`,
  );
// A seat that answered is not connected: nobody reported the media ACK.
for (const [{ name, seat, handoff }, state, reasons, sip, connected] of [
  [
    answers,
    "expired",
    ["missing_bridge_media_ack", "handoff_state_mismatch"],
    ["INVITE", "180", "200"],
    [true],
  ],
  [silent, "expired", [], ["INVITE", "180", "CANCEL", "487"], []],
  [withdrawn, "cancelled", [], ["INVITE", "180", "CANCEL", "487"], []],
])
  assert(
    handoff.observed_state === state &&
      handoff.reasons.join() === reasons.join() &&
      handoff.connected_on_seat_channel.join() === connected.join() &&
      sip.every((message) => seat.sip.includes(message)) &&
      seat.exit.code === 0,
    `${name}: ${JSON.stringify({ seat, handoff })}`,
  );
for (const { item, reason, state } of failedCalls) {
  const { name, seat, handoff, two_way: second, failed_handoff: report } = item;
  assert(
    item.reason === reason &&
      item.rejections.length === 0 &&
      !item.diagnostics.failure &&
      handoff.observed_state === state &&
      seat.exit.code === 0,
    `${name}: ${item.reason} ${JSON.stringify({ handoff, seat, diagnostics: item.diagnostics })}`,
  );
  assert(
    report.passed && (report.path !== "second_attempt" || second?.passed),
    `${name}: ${JSON.stringify({ reasons: report.reasons, second, legs: report.seat_legs })}`,
  );
  const { withdrawal_to_leg_end_seconds: after } = report;
  console.log(
    `${name}: as clean as it has to be${after === null ? "" : `, seat leg ended ${after} s after the withdrawal`}`,
  );
  for (const { case_id, effect, part, observed, met } of report.expectations)
    if (met === false)
      console.log(
        `  DIFFERS from ${case_id} ${effect} (${part}). Here: ${observed}`,
      );
}
assert(
  [...calls, ...failedCalls.map(({ item }) => item)].every(
    ({ handoff }) => !handoff?.counts_as_human_service,
  ),
  "A seat UA was counted as a human agent",
);
console.log(
  "Seat UA by single originate (UA and observation only): answered, unanswered and withdrawn as expected",
);
for (const item of formalCalls.filter(reachedAck)) {
  const { name, two_way: report, seat, reason, gaps } = item;
  // Both heard each other, and the case still stops before its two-way step:
  // that one needs a person at the seat and the agent's screen.
  assert(
    reason === "unsupported_event_ref" && gaps[0]?.event_ref === TWO_WAY_STEP,
    `${name}: ${reason} ${JSON.stringify(gaps)}`,
  );
  assert(
    report?.passed &&
      seat.exit.code === 0 &&
      seat.talk.caller_still_there &&
      seat.talk.caller_played.map(({ sha256 }) => sha256).join() ===
        talkClip.sha256,
    `${name}: ${JSON.stringify({ report, talk: seat.talk })}`,
  );
  console.log(
    `${name}: caller to seat ${report.audio.callerToAgentPackets} packets, seat to caller ${report.audio.agentToCallerPackets}, ${report.first_to_hang_up} hung up first`,
  );
}
if (!formalReached) {
  for (const { name, seat } of formalCalls.filter((item) => !reachedAck(item)))
    console.log(
      `${name} BLOCKED before ${seat.missing}. Reached: ${seat.reached.join(", ") || "nothing"}`,
    );
  process.exitCode = 3;
}
