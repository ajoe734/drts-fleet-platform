import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import { createCallSource, createRunClock } from "./call-source.mjs";
import { formalReply } from "./formal-wire.mjs";
import { formalHandoff, seatCall } from "./isolated-seat.mjs";
import { indexPlaybackAssets } from "./timeline.mjs";
import { createUaCaller } from "./ua-caller.mjs";
import { executeAndVerifyCase } from "./verification.mjs";

// Drives executeCase with the real PJSUA2 caller and the pinned Asterisk inside
// run-isolated.sh. The assistant is a tone, and the Voice API and provider
// replies are stand-ins written below. This proves the SIP, bridge, RTP,
// playback and hangup wiring. It is not a provider call and not a case pass.
//
// Exit 0: every call did what is expected and the formal handoff reached its
// media ACK. Exit 3: the calls are fine and the formal handoff did not. Any
// other status: a call failed.

const PBX = "127.0.0.1:18088";
const APP = "media-spike";
const LINE = "http://voice-api.stand-in/api/callcenter/voice";
const SESSION = "stand-in";
const CALLER_RTP = 16000;
const SEAT_SIP = 15071;
const PROGRESS_MS = 3000;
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

// ---- G.711 mu-law tones and levels ----------------------------------------

function toUlaw(sample) {
  const biased = Math.min(Math.abs(sample), 32635) + 132;
  const exponent = 31 - Math.clz32(biased) - 7;
  const mantissa = (biased >> (exponent + 3)) & 15;
  return ~((sample < 0 ? 128 : 0) | (exponent << 4) | mantissa) & 255;
}
function fromUlaw(byte) {
  const code = ~byte & 255;
  const magnitude = (((code & 15) << 3) + 132) << ((code >> 4) & 7);
  return code & 128 ? 132 - magnitude : magnitude - 132;
}
const tone = (hz, ms) =>
  Buffer.from(
    Array.from({ length: ms * 8 }, (_, i) =>
      toUlaw(Math.round(9000 * Math.sin((2 * Math.PI * hz * i) / 8000))),
    ),
  );
const isLoud = (ulaw) =>
  Math.sqrt(
    ulaw.reduce((sum, byte) => sum + fromUlaw(byte) ** 2, 0) / ulaw.length,
  ) >= 300;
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
 * the first seven calls use it. The formal handoff has no such stand-in: the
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
      ...["-r", file, "-d", decodeAs, "-Y", filter, "-T", "fields"],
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

// ---- One call ---------------------------------------------------------------

async function call(name, caseId, script) {
  const directory = join(evidence, name);
  mkdirSync(directory, { mode: 0o700 });
  const stopCapture = await startCapture(join(directory, "call.pcap"));
  const clock = createRunClock();
  let line;
  let peer;
  const ua = createUaCaller({
    directory,
    playbackAssets,
    assetRoot,
    clock,
    onFrame(frame) {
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
        timeoutMs: 15_000,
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
      seen: (type) => line.recording().some((event) => event.type === type),
      sessionId: SESSION,
      tool: (name, data) => tool(api, name, {}, { outcome: "ok", data }),
      voiceApi,
    });
    const { execution: result, verification } = await done;
    await ua.spoken();
    let seat = await script.finish?.();
    ua.hangup();
    const exit = await ua.exited;
    assert(exit.code === 0, `${name}: the UA failed: ${exit.stderr}`);
    await left;
    // What the caller's hangup left to clean up is the Worker's to clean.
    if (script.closed) seat = await script.closed(seat);
    await stopCapture();
    const pcap = join(directory, "call.pcap");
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
  // The formal PbxGateway and handoff Worker admit, bridge and transfer this
  // call. This one decides the exit status.
  await call("formal-handoff", "VA-H08", formalHandoff()),
];
const formal = calls.at(-1);
const formalReached = formal.seat.missing === null && formal.handoff.passed;

writeFileSync(
  join(evidence, "summary.json"),
  `${JSON.stringify(
    {
      candidate_sha: VOICE_SPIKE_CANDIDATE_SHA,
      evidence: "isolated_media_with_stand_in_api_and_provider",
      live_provider_calls: 0,
      human_agents: 0,
      formal_handoff: {
        status: formalReached ? "media_ack_observed" : "blocked",
        reached: formal.seat.reached,
        missing: formal.seat.missing,
        dial_status: formal.seat.dial_status,
        ari_event_connections: formal.seat.ari_event_connections,
        cleanup: formal.seat.cleanup,
        seat_sip: formal.seat.sip,
      },
      calls,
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
assert(
  formal.seat.ari_event_connections === 1 &&
    formal.seat.unexpected_requests.length === 0 &&
    formal.seat.cleanup.left_behind.length === 0,
  `formal-handoff: ${JSON.stringify(formal.seat)}`,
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
assert(
  calls.every(({ handoff }) => !handoff?.counts_as_human_service),
  "A seat UA was counted as a human agent",
);
console.log(
  "Seat UA by single originate (UA and observation only): answered, unanswered and withdrawn as expected",
);
if (!formalReached) {
  console.log(
    `Formal handoff BLOCKED before ${formal.seat.missing}. Reached: ${formal.seat.reached.join(", ") || "nothing"}`,
  );
  process.exitCode = 3;
}
