// Local COMPOSE only. Observe the isolated socket without changing either
// direction. The peer represents speech with markers, so even a byte-exact
// match is transport evidence only. No transcript or live credit is inferred.
import { randomUUID } from "node:crypto";
import {
  bookingInput,
  bookingLine,
  readIsolatedCall,
} from "./dispatch-isolation.mjs";
import { confirmedBooking } from "./booking-consent.mjs";
import { effectNames } from "./rejection-call.mjs";
import { REQUIRED_STAGE_IDS } from "./run-harness.mjs";
import { SMOKE_STEP_IDS, loadSmokePlan } from "./smoke-plan.mjs";
import {
  createComposeDispatchIsolationHook,
  assertDispatchIsolationAcceptance,
  assertDispatchIsolationPassed,
  expectedRunDatabaseName,
  withReadOnlyTransaction,
} from "../api-db/dispatch-isolation.mjs";
import {
  readConcurrentCall,
  reconcileLocalBatch,
  callerInterval,
} from "../api-db/concurrent-calls.mjs";
import {
  mkdirSync,
  rmSync,
  readFileSync,
  writeFileSync,
  lstatSync,
  realpathSync,
} from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  scopeShape,
  artifactRef,
  digestBytes,
  DETERMINISTIC,
  manifestSha256,
  VERSION,
} from "../evidence/format.mjs";
import { canonical, voice } from "../faults/isolated/provider-peer.mjs";
import { wholeRecords } from "../faults/isolated/media.mjs";
import { readCall, readUdpDatagrams } from "../rtp/pbx-capture.mjs";
import { decodeRtpPacket } from "../sip-to-llm-sim/sip-rtp-ua.mjs";

function need(value, code) {
  if (!value) throw Object.assign(new Error(code), { code });
}

// UA CLOCK_MONOTONIC and process.hrtime use the same kernel clock on this VM.
// performance.now() (used by the API execution observer) has a different origin.
export const monotonicMs = () => Number(process.hrtime.bigint() / 1000000n);

const prefix = "[APPLICATION_EVENT:confirmation_readback_request] ";
export function observeDuplexReadback() {
  let request;
  return {
    attach(collector) {
      let own = false;
      return {
        ...collector,
        hook(direction, data) {
          collector.hook(direction, data);
          if (direction !== "sent" && direction !== "message") return;
          const frame = JSON.parse(data);
          const text = frame.item?.content?.[0]?.text;
          if (
            direction === "sent" &&
            frame.type === "conversation.item.create" &&
            text?.startsWith(prefix)
          ) {
            const body = JSON.parse(text.slice(prefix.length));
            need(
              !request &&
                body.confirmation_id &&
                body.verbatim_only === true &&
                typeof body.authoritative_readback === "string" &&
                body.authoritative_readback,
              "ambiguous_readback",
            );
            own = true;
            request = {
              confirmation: body.confirmation_id,
              scriptSha256: digestBytes(body.authoritative_readback),
              chunks: [],
            };
          }
          if (!own || direction !== "message") return;
          if (frame.type === "response.created") {
            need(!request.id && frame.response.id, "ambiguous_readback");
            request.id = frame.response.id;
          } else if (frame.type === "response.output_audio.delta") {
            need(
              request.id && request.id === frame.response_id && !request.done,
              "readback_audio",
            );
            request.chunks.push(Buffer.from(frame.delta, "base64"));
          } else if (frame.type === "response.output_audio.done") {
            need(
              request.id && request.id === frame.response_id && !request.done,
              "readback_audio",
            );
            request.done = true;
          } else if (frame.type === "response.done") {
            need(
              request.done &&
                !request.completed &&
                frame.response.id === request.id &&
                frame.response.status === "completed",
              "readback_terminal",
            );
            request.completed = true;
          }
        },
      };
    },
    rendered(confirmation, notes) {
      const spoken = notes.filter((n) => n.type === "spoke");
      need(
        request?.completed &&
          request.confirmation === confirmation &&
          spoken.length === 1 &&
          spoken[0].prompt === "readback" &&
          spoken[0].responseId === request.id,
        "unbound_readback_audio",
      );
      const renderedPcmu = Buffer.concat(request.chunks);
      need(
        renderedPcmu.length && renderedPcmu.equals(spoken[0].audio),
        "readback_audio",
      );
      return { scriptSha256: request.scriptSha256, renderedPcmu };
    },
  };
}

// Take one continuous range on the negotiated PBX leg. Selecting only
// individually matching packets could hide an insertion, replay or gap.
export function contiguousPlayback(packets, audio) {
  const expected = canonical(audio);
  need(expected.length && expected.length % 160 === 0, "readback_audio");
  const bytes = canonical(Buffer.concat(packets.map((p) => p.payload)));
  const start = bytes.indexOf(expected);
  need(
    start >= 0 && start % 160 === 0 && bytes.lastIndexOf(expected) === start,
    "unheard_readback",
  );
  const received = packets.slice(start / 160, (start + expected.length) / 160);
  need(
    received.every(
      (p, i) =>
        p.payloadType === 0 &&
        p.payload.length === 160 &&
        p.ssrc === received[0].ssrc &&
        ((p.sequenceNumber - received[0].sequenceNumber) & 65535) === i &&
        (p.timestamp - received[0].timestamp) >>> 0 === 160 * i,
    ),
    "readback_sequence",
  );
  return received;
}

// Check the actual request and decision on the carrier, even on refusal.
// RTCP and RFC 4733 are not audio. A break inside a clip still fails the
// sequence/timestamp checks. No UA or API clock conversion is needed here.
export function checkTurns(packets, request, readback, decision, reply) {
  const leg = (direction) =>
    packets.filter((p) => p.direction === direction && p.payloadType === 0);
  const sent = leg("caller"),
    heard = leg("callee");
  const turns = [
    contiguousPlayback(sent, request),
    contiguousPlayback(heard, readback),
    contiguousPlayback(sent, decision),
  ];
  if (reply) turns.push(contiguousPlayback(heard, reply));
  for (let i = 1; i < turns.length; i++)
    need(turns[i - 1].at(-1).atUs < turns[i][0].atUs, "booking_turn_order");
  return turns[3];
}

function incomingPlayback(pcap, rtp) {
  const datagrams = readUdpDatagrams(wholeRecords(readFileSync(pcap)));
  const port = datagrams.find((d) => d.from === rtp)?.to;
  return datagrams
    .filter((d) => d.to === rtp && d.from === port)
    .map((d) => decodeRtpPacket(d.payload));
}

const marker = canonical(voice("readback"));
export const readbackLimitMs = 17500;

// A failed line may have only the start of the marker. Report that prefix
// separately. Only completedPlayback can establish that the UA heard it.
export function readbackPrefix(packets) {
  const start = packets.findIndex(
    (p) =>
      p?.payloadType === 0 &&
      canonical(p.payload).equals(marker.subarray(0, 160)),
  );
  if (start < 0) return 0;
  const first = packets[start];
  let count = 0;
  while (count * 160 < marker.length) {
    const packet = packets[start + count];
    if (
      packet?.payloadType !== 0 ||
      packet.ssrc !== first.ssrc ||
      ((packet.sequenceNumber - first.sequenceNumber) & 65535) !== count ||
      (packet.timestamp - first.timestamp) >>> 0 !== count * 160 ||
      !canonical(packet.payload).equals(
        marker.subarray(count * 160, (count + 1) * 160),
      )
    )
      break;
    count++;
  }
  return count;
}

export function failedReadbackFrames(pcap, rtp) {
  try {
    return readbackPrefix(incomingPlayback(pcap, rtp));
  } catch {
    // Missing or incomplete capture. Preserve the original call failure.
    return null;
  }
}

export function requireBatchReadback({ readbackTiming, receivedFrames }) {
  need(
    receivedFrames === marker.length / 160 &&
      ["speechEndedMs", "ackMs", "awaitingMs"].every((key) => {
        const ms = readbackTiming?.[key];
        return Number.isSafeInteger(ms) && ms >= 0 && ms < readbackLimitMs;
      }),
    "incomplete_readback",
  );
}

export function completedPlayback({
  pcap,
  rtp = 16000,
  wire,
  notes,
  frames,
  slot,
  exchanges,
}) {
  const [present, ack, extra] = exchanges.filter(
    (e) =>
      e.session_id === slot.voice_session_id &&
      (e.name === "present_confirmation" || e.kind === "confirmation_readback"),
  );
  const [played, start, end] = frames
    .filter((f) =>
      ["played", "speech_started", "speech_ended"].includes(f.type),
    )
    .slice(-3);
  need(
    !extra &&
      played?.type === "played" &&
      start?.type === "speech_started" &&
      end?.type === "speech_ended" &&
      end.id === start.id &&
      present?.data?.data?.confirmation_id === slot.confirmation_id &&
      ack?.confirmation_id === slot.confirmation_id &&
      ack.data.armed === true,
    "unbound_readback",
  );
  const render = wire.rendered(slot.confirmation_id, notes);
  const incoming = incomingPlayback(pcap, rtp);
  const received = contiguousPlayback(incoming, render.renderedPcmu);
  // The marker is active right up to both edges. A UA frame straddling
  // either edge also records the PBX's idle samples. Require one whole
  // *observed*, sequential silence packet on each side. No padding of the
  // capture or WAV and no change to the marker count used by the refusal.
  const quiet = Buffer.alloc(160, 0xff);
  const reference = Buffer.concat([quiet, render.renderedPcmu, quiet]);
  const window = contiguousPlayback(incoming, reference);
  return {
    received,
    marker: render.renderedPcmu,
    observation: {
      phase: "completed",
      speechId: end.id,
      startedAtMs: start.atMs,
      audioSha256: end.audio.sha256,
      presentedAtMs: present.completedMs,
      // Only after playout does the Worker issue readback-completed.
      atMs: ack.requestedMs,
      armedAtMs: ack.completedMs,
      playbackGeneration:
        ack.data.playback_generation ?? ack.data.playbackGeneration,
      readback: {
        scriptSha256: render.scriptSha256,
        renderedPcmu: reference,
        playbackId: present.data.data.readback_playback_id,
        receivedPcmu: Buffer.concat(window.map((p) => p.payload)),
      },
    },
  };
}

export function replyComplete(frames, notes, offset, sha256) {
  const played = frames.filter(
    (f) => f.type === "played" && f.sha256 === sha256,
  );
  if (!played.length) return false;
  const speech = frames
    .slice(frames.indexOf(played[0]) + 1)
    .filter((f) =>
      ["played", "speech_started", "speech_ended"].includes(f.type),
    );
  const turn = notes.slice(offset);
  const result = turn.findIndex(
    (n) => n.type === "result" && n.call?.name === "respond_to_confirmation",
  );
  const spoken = turn.filter((n) => n.type === "spoke");
  need(
    played.length === 1 &&
      speech.length <= 2 &&
      spoken.length <= 1 &&
      (!spoken.length ||
        (result >= 0 &&
          turn.indexOf(spoken[0]) > result &&
          spoken[0].prompt === "booked")),
    "unexpected_booking_response",
  );
  if (speech.length < 2 || !spoken.length) return false;
  need(
    speech[0].type === "speech_started" &&
      speech[1].type === "speech_ended" &&
      speech[0].id === speech[1].id &&
      speech[0].atMs >= played[0].atMs &&
      speech[1].atMs > speech[0].atMs,
    "unexpected_booking_response",
  );
  return speech[1];
}

// The versioned recording store is removed with the Worker. Retain just
// the two tracks checked by readPairedRecording, never arbitrary objects.
export function saveRecording(directory, journal, objects, paired) {
  for (const direction of ["inbound", "outbound"]) {
    const segments = journal
      .filter((e) => e.kind === "segment" && e.payload.channel === direction)
      .map((e) => e.payload)
      .sort((a, b) => a.startMs - b.startMs);
    const pcm = Buffer.concat(
      segments.map((s) => {
        const versions = objects.filter(
          (o) => o.key === s.objectKey && o.versionId === s.objectVersion,
        );
        need(versions.length === 1, "recording_version");
        return versions[0].body;
      }),
    );
    need(
      pcm.length === paired.durationMs * 16 &&
        digestBytes(pcm) === paired[direction + "Sha256"],
      "recording_track",
    );
    writeFileSync(join(directory, direction + ".pcm"), pcm, {
      flag: "wx",
      mode: 0o600,
    });
  }
}

function checkBookingRun(scope, entry, booking, dispatch, decision) {
  const run = digestBytes(entry.runId);
  const [request, answer] = booking.caller;
  need(
    scope.provider === "deterministic" &&
      scope.evidenceClass === DETERMINISTIC &&
      scope.profile === entry.profile &&
      scope.candidateSha === entry.candidateSha &&
      entry.status === "blocked" &&
      entry.liveAuthorized === false &&
      entry.livePasses === 0 &&
      entry.firstFailure === null &&
      isDeepStrictEqual(booking.cleanup, [
        "fulfilled",
        "fulfilled",
        "fulfilled",
      ]) &&
      !entry.unsettledStepId &&
      entry.lateArrivals.length === 0 &&
      isDeepStrictEqual(
        entry.cleanup,
        ["provider", "worker", "asterisk", "api_db"].map((id) => ({
          id,
          status: "released",
        })),
      ),
    "unclean_booking_run",
  );
  need(
    [booking, dispatch].every(
      (x) =>
        x.run === run &&
        x.namespace === scope.runNamespaceHash &&
        x.candidateSha === scope.candidateSha,
    ) &&
      booking.playbackSource === "deterministic_peer_marker" &&
      booking.liveAuthorized === false &&
      booking.livePasses === 0 &&
      booking.decision === decision,
    "cross_run_booking",
  );
  need(
    booking.caller.length === 2 &&
      request.branch === "request" &&
      answer.branch === decision &&
      booking.caller.every(
        (r, i) =>
          r.status === "sent" &&
          r.simulation === false &&
          r.call_sha256 === booking.call &&
          r.channel_sha256 === booking.channel &&
          r.session_sha256 === booking.session &&
          r.db_call_sha256 === booking.apiCall &&
          r.transcoded_sha256 === booking.clips[i],
      ) &&
      answer.played_sha256 === request.transcoded_sha256 &&
      answer.confirmation_sha256 === booking.confirmation &&
      answer.proposal_sha256 === booking.proposal &&
      /^[a-f0-9]{64}$/u.test(answer.rendered_sha256) &&
      answer.received_sha256 === answer.rendered_sha256 &&
      request.at_ms <= answer.presented_ms &&
      answer.presented_ms <= answer.started_ms &&
      answer.started_ms < answer.completed_ms &&
      answer.completed_ms <= answer.armed_ms &&
      answer.armed_ms <= answer.at_ms &&
      answer.ended_ms > answer.started_ms &&
      answer.ended_ms <= answer.at_ms,
    "cross_run_caller",
  );
}

export function checkRefusalRun(scope, entry, bytes, dispatch) {
  const booking = JSON.parse(bytes);
  checkBookingRun(scope, entry, booking, dispatch, "reject");
  need(
    digestBytes(bytes) === dispatch.bookingSha256 &&
      booking.caller[1].source_turn_id === "utt_c12_01" &&
      !booking.reply &&
      !booking.returnProof,
    "cross_run_refusal",
  );
  return booking;
}

export function checkSameBooking(scope, entry, booking, dispatch) {
  checkBookingRun(scope, entry, booking, dispatch, "confirm");
  const proof = booking.returnProof;
  const t = proof?.transport;
  need(
    booking.caller[1].speech_id !== booking.reply.id &&
      proof?.status === "blocked" &&
      proof.caseResult === null &&
      proof.livePasses === 0 &&
      proof.reason === "transport_only" &&
      proof.missing.includes("independent_recognition") &&
      t?.candidateSha === scope.candidateSha &&
      t.run_sha256 === booking.run &&
      t.call_sha256 === booking.call &&
      t.session_sha256 === booking.session &&
      t.confirmation_sha256 === booking.confirmation &&
      t.order_sha256 === booking.order &&
      t.proposal_sha256 === booking.proposal &&
      dispatch.offer.proposal_sha256 === booking.proposal &&
      t.pcap_sha256 === booking.pcap &&
      t.caller_sha256 === booking.uaToPbx.sha256 &&
      t.callee_sha256 === booking.pbxToUa.sha256 &&
      t.ua_sha256 === booking.reply.sha256 &&
      t.api_ms < t.speech_start_ms &&
      t.speech_start_ms < t.speech_end_ms &&
      t.speech_end_ms * 1000 < t.bye_us,
    "cross_run_return",
  );
}

// Keep the technical snapshot separate from DEV-36's signed LIVE store.
// The runner calls this only after the entry point and both controls have
// finished cleanup. The manifest reader and 86-case report verify the bytes.
export async function archiveDiagnostic(parent, directory, scope, entry, pbx) {
  const { publishBundle, readBundle } = await import("../evidence/store.mjs");
  const { runReport } =
    await import("../../../unit/voice-audio-report/run-report.mjs");
  const { confirmedBooking, readBookingCapture } =
    await import("./booking-consent.mjs");
  const files = new Map();
  const add = (name, bytes, expected) => {
    const sha = digestBytes(bytes);
    need(!files.has(name) && (!expected || sha === expected), "archive_digest");
    files.set(name, bytes);
    return artifactRef(sha);
  };
  const load = (name, expected) => {
    if (name !== "dispatch.json")
      need(/^[a-f0-9]{64}$/u.test(expected), "archive_digest");
    const path = join(directory, name);
    const stat = lstatSync(path);
    need(
      realpathSync(path) === path &&
        stat.isFile() &&
        stat.nlink === 1 &&
        stat.uid === process.getuid() &&
        stat.size > 0 &&
        stat.size < 16 * 1024 * 1024,
      "archive_source",
    );
    return add(name, readFileSync(path), expected);
  };
  const dispatchRef = load("dispatch.json");
  const dispatch = JSON.parse(files.get("dispatch.json"));
  const bookingRef = load("booking.json", dispatch.bookingSha256);
  const booking = JSON.parse(files.get("booking.json"));
  need(confirmedBooking(booking, dispatch), "archive_booking");
  checkSameBooking(scope, entry, booking, dispatch);
  const capture = load("booking.pcap", booking.pcap);
  const media = readBookingCapture(files.get("booking.pcap"));
  need(
    digestBytes(media.callId) === booking.call &&
      media.event.digit === booking.consent.digit &&
      media.event.durationMs === booking.consent.durationMs,
    "archive_dialog",
  );
  const [request, answer] = booking.caller;
  const heard = (id, hash) => {
    need(Number.isSafeInteger(id) && id > 0, "archive_speech");
    return load("heard-" + id + ".wav", hash);
  };
  const tracks = ["uaToPbx", "pbxToUa"].map((k) => {
    need(digestBytes(media[k].wav) === booking[k].sha256, "archive_track");
    return load("booking-" + k + ".wav", booking[k].sha256);
  });
  const recorded = ["inbound", "outbound"].map((k) =>
    load(k + ".pcm", booking.paired[k + "Sha256"]),
  );
  const corpus = new URL("../../../fixtures/voice-audio-e2e/", import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL("manifest.json", corpus)));
  need(manifestSha256(manifest) === scope.corpusSha256, "archive_corpus");
  const inputs = [request, answer].flatMap((row, i) => {
    const id = ["utt_b01_01", "utt_b01_02"][i];
    const source = manifest.utterances.find(
      (t) => t.case_id === "VA-B01" && t.turn_id === id,
    );
    return ["original", "transcoded"].map((k) => {
      need(row[k + "_sha256"] === source[k].sha256, "archive_clip");
      return add(
        id + (k === "original" ? ".wav" : ".pcmu"),
        readFileSync(new URL(source[k].location, corpus)),
        source[k].sha256,
      );
    });
  });
  const markers = [
    load("readback.pcmu", booking.readbackSha256),
    load("reply.pcmu", booking.reply.pcmuSha256),
  ];
  const marker = files.get("readback.pcmu");
  const reply = checkTurns(
    readCall(files.get("booking.pcap")).packets,
    files.get("utt_b01_01.pcmu"),
    marker,
    files.get("utt_b01_02.pcmu"),
    files.get("reply.pcmu"),
  );
  need(
    marker.length === booking.receivedFrames * 160 &&
      reply.length === booking.reply.frames &&
      reply[0].atUs >= (booking.returnProof.transport.api_ms + 2) * 1000 &&
      reply.at(-1).atUs < booking.returnProof.transport.speech_end_ms * 1000,
    "archive_playback",
  );
  add("modules.json", pbx, scope.pbxModuleManifest.sha256);
  const executionRef = add(
    "vm.json",
    Buffer.from(
      JSON.stringify({
        environment: "isolated development VM",
        run: booking.run,
        candidateSha: entry.candidateSha,
        smokePlanSha256: entry.smokePlanSha256,
        results: entry.results,
        cleanup: entry.cleanup,
        liveAuthorized: false,
        livePasses: 0,
      }),
    ),
  );
  const { runIdHash, collectorIdHash, correlation } = booking.identity;
  const plan = {
    version: VERSION,
    cases: [
      {
        caseId: "VA-B01",
        audioSource: "synthetic_tts",
        tools: [
          "resolve_location",
          "prepare_booking",
          "present_confirmation",
          "respond_to_confirmation",
        ].map((name) => ({ name, outcome: "succeeded" })),
        geo: true,
        dispatch: "assignment",
        handoff: "none",
        minIndependentRaters: 1,
      },
    ],
  };
  const pins = {
    scopeSha256: manifestSha256(scope),
    planSha256: manifestSha256(plan),
  };
  const endedAt = new Date().toISOString();
  // These are file verification checkpoints. No synthetic speech is marked
  // as a semantic pass. SIP times come from the capture itself.
  const atMs = Date.parse(endedAt) - media.inviteMs;
  const checkpoint = (stage, trace) => ({ stage, atMs, result: "pass", trace });
  const record = {
    version: VERSION,
    scopeSha256: pins.scopeSha256,
    runIdHash,
    caseId: "VA-B01",
    status: "blocked",
    blocker: {
      stage: "DIALOGUE_SEMANTICS",
      reason: "missing_evidence",
      unblockEvidence: bookingRef,
    },
    execution: {
      startedAt: new Date(media.inviteMs).toISOString(),
      endedAt,
      collectorIdHash,
      correlation,
      hostedExecution: executionRef,
      observed: {
        sip: {
          source: "sip_ua",
          callIdHash: correlation.callIdHash,
          inviteMs: 0,
          answeredMs: media.answeredMs - media.inviteMs,
          answerStatus: 200,
          endedMs: media.endedMs - media.inviteMs,
          hangupCause: media.hangupCause,
          trace: capture,
        },
      },
      checkpoints: [
        ...inputs.map((ref) => checkpoint("RTP_INGRESS", ref)),
        ...[
          ...tracks,
          ...markers,
          ...recorded,
          heard(answer.speech_id, answer.heard_sha256),
          heard(booking.reply.id, booking.reply.sha256),
        ].map((ref) => checkpoint("PBX_MEDIA", ref)),
        checkpoint("TRANSACTION_RECEIPT", bookingRef),
        checkpoint("DISPATCH", dispatchRef),
      ],
    },
  };
  const run = {
    version: VERSION,
    runIdHash,
    scope,
    planSha256: pins.planSha256,
    cases: [{ caseId: record.caseId, caseSha256: manifestSha256(record) }],
  };
  const staging = await mkdtemp(join(parent, ".diagnostic-"));
  try {
    const store = join(staging, "manifests");
    const { runSha256 } = await publishBundle(
      store,
      { run, plan, cases: [record] },
      pins,
    );
    const stored = await readBundle(store, runSha256, pins);
    const bundle = { run: stored.run, plan: stored.plan, cases: stored.cases };
    const artifacts = [];
    const write = (name, bytes) =>
      writeFile(join(staging, name), bytes, { flag: "wx", mode: 0o600 });
    for (const [file, bytes] of files) {
      const sha256 = digestBytes(bytes);
      artifacts.push({ file, sha256, immutable_ref: artifactRef(sha256).uri });
      await write(file, bytes);
    }
    const index = {
      version: 1,
      artifacts,
      audioAttempts: [
        {
          bundle,
          pins,
          runSha256,
          attemptedAt: endedAt,
          profile: scope.profile,
          candidateSha: scope.candidateSha,
        },
      ],
    };
    await write("index.json", JSON.stringify(index));
    const report = await runReport([staging]);
    need(report.status === 0, "diagnostic_report");
    const result = JSON.parse(report.stdout);
    const scopes = result.cases.find((c) => c.caseId === "VA-B01").byScope;
    const attempt = scopes[0]?.attempts[0];
    need(
      result.denominator === 86 &&
        result.liveAuthorized === false &&
        result.livePasses === 0 &&
        scopes.length === 1 &&
        scopes[0].attempts.length === 1 &&
        attempt.artifactsVerified === true &&
        attempt.runIdHash === runIdHash &&
        attempt.formalStatus === "blocked" &&
        attempt.blockerStage === "DIALOGUE_SEMANTICS",
      "diagnostic_status",
    );
    await write("report.json", report.stdout);
    await rename(staging, join(parent, "diagnostic"));
    return {
      runSha256,
      files: files.size,
      reportSha256: digestBytes(report.stdout),
      liveAuthorized: false,
      livePasses: 0,
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

const key = (x) => typeof x === "string" && /^[0-9a-f]{64}$/u.test(x);
const id = (x) =>
  typeof x === "string" &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(x);

export function batchLine(candidateSha, slot) {
  need(Number.isInteger(slot) && slot >= 0 && slot < 3, "wrong_line");
  return String(BigInt(bookingLine(candidateSha)) + BigInt(slot));
}

// Keep each migrated database open until the entire batch has been read.
// Only preparation is serial. No caller may dial before the last callback.
export async function withBatchDatabases(create, environment, use, size) {
  outcomesFor(size);
  const open = (runs) =>
    runs.length === size
      ? use(...runs)
      : create(environment, (run) => open([...runs, run]));
  return open([]);
}

const readbackFields = [
  "confirmationId",
  "proposalId",
  "intentId",
  "proposalRef",
  "operationRef",
  "playbackId",
];
const playbackFields = ["playbackSequence", "playbackGeneration"];
function readbackDigest(pin) {
  need(
    id(pin?.sessionId) &&
      id(pin.confirmationId) &&
      readbackFields.every(
        (k) => typeof pin[k] === "string" && pin[k].trim().length > 0,
      ) &&
      playbackFields.every(
        (k) => Number.isSafeInteger(pin[k]) && pin[k] >= 0,
      ) &&
      Object.keys(pin).length === 9,
    "invalid_presentation",
  );
  return Object.freeze(
    Object.fromEntries([
      ...readbackFields.map((k) => [k + "Sha256", digestBytes(pin[k])]),
      ...playbackFields.map((k) => [k, pin[k]]),
    ]),
  );
}
function pinFile(folder, slot) {
  need(
    Number.isInteger(slot) && slot >= 0 && slot < 3,
    "wrong_presentation_slot",
  );
  return join(folder, "playback-" + slot + ".private.json");
}
export function saveBatchPresentation(
  batch,
  slot,
  callId,
  armed,
  presentation,
) {
  const { batchId, namespace, clockId, folder } = batch;
  const proposal = presentation?.proposal;
  need(
    batchClock() === clockId &&
      key(namespace) &&
      id(batchId) &&
      batch.lines[slot]?.input?.callBinding === callId &&
      typeof callId === "string" &&
      id(armed?.session) &&
      proposal?.voiceSessionId === armed.session &&
      proposal.status === "awaiting_confirmation" &&
      presentation.playbackSequence === armed.sequence &&
      presentation.playbackGeneration === armed.generation,
    "crossed_presentation",
  );
  const pin = Object.freeze({
    sessionId: armed.session,
    confirmationId: armed.confirmation,
    proposalId: proposal.proposalId,
    intentId: proposal.intentId,
    proposalRef: proposal.proposalRef,
    operationRef: proposal.operationRef,
    playbackId: presentation.playbackId,
    playbackSequence: armed.sequence,
    playbackGeneration: armed.generation,
  });
  const proof = readbackDigest(pin);
  writeFileSync(
    pinFile(folder, slot),
    JSON.stringify({
      batchId,
      namespace,
      clockId,
      slot,
      binding: digestBytes(callId),
      pin,
    }),
    { mode: 0o600, flag: "wx" },
  );
  return proof;
}

export function readBatchPresentation(
  { batchId, namespace, clockId, folder },
  slot,
  callBinding,
  booking,
) {
  const row = JSON.parse(readFileSync(pinFile(folder, slot), "utf8"));
  need(
    row.batchId === batchId &&
      row.clockId === clockId &&
      clockId === batchClock() &&
      row.namespace === namespace &&
      row.slot === slot &&
      row.binding === digestBytes(callBinding) &&
      row.binding === booking.call,
    "crossed_presentation",
  );
  const pin = Object.freeze(row.pin);
  const proof = readbackDigest(pin);
  need(
    booking.session === digestBytes(pin.sessionId) &&
      booking.confirmation === proof.confirmationIdSha256 &&
      booking.proposal === proof.proposalRefSha256 &&
      isDeepStrictEqual(proof, booking.presentation),
    "changed_presentation",
  );
  return { pin, proof };
}

// The ordinary diagnostic owns two independent calls. This opt-in diagnostic
// additionally drives two and three concurrent callers on the same Worker.
// It never uses a public telephone network or a live model.
function outcomesFor(size) {
  need(size === 2 || size === 3, "wrong_size");
  return size === 2
    ? ["consent", "refusal"]
    : ["refusal", "consent", "consent"];
}
const batchClock = () =>
  digestBytes(readFileSync("/proc/sys/kernel/random/boot_id"));
const batchFolder = (environment, batchId) => {
  need(id(batchId) && environment.VOICE_COMPOSE_WORK, "invalid_batch");
  return join(environment.VOICE_COMPOSE_WORK, ".batch-" + batchId);
};
export function readBookingBatch(environment, namespace, revision) {
  const text = environment.VOICE_COMPOSE_PRIVATE_BATCH;
  if (!text) return;
  need(
    environment.VOICE_COMPOSE_LOCAL_CONCURRENT === "1" &&
      environment.VOICE_AUDIO_HOSTED_PG === "1" &&
      !environment.VOICE_COMPOSE_DISPATCH_PAIR &&
      !environment.VOICE_COMPOSE_REJECTION_DIAGNOSTIC &&
      !environment.VOICE_COMPOSE_FAULT &&
      key(namespace) &&
      typeof revision === "string" &&
      /^[0-9a-f]{40}$/u.test(revision) &&
      revision === environment.VOICE_ISOLATED_CANDIDATE_SHA,
    "invalid_batch",
  );
  const { batchId, clockId, inputs } = JSON.parse(text);
  need(
    id(batchId) && batchClock() === clockId && Array.isArray(inputs),
    "invalid_batch",
  );
  const sides = outcomesFor(inputs.length);
  const lines = inputs.map((wire, slot) => {
    need(typeof wire === "string", "bad_input");
    const expectedOutcome = sides[slot];
    const descriptor = JSON.parse(wire);
    const { fixture, callBinding, identity } = descriptor;
    need(
      descriptor.candidateSha === revision &&
        descriptor.namespace === namespace &&
        descriptor.expectedOutcome === expectedOutcome &&
        id(fixture?.runId) &&
        id(fixture.scopeId) &&
        fixture.scopeId === fixture.tenantId &&
        id(fixture.lineBindingId) &&
        fixture.providerAccountId === "spike-endpoint" &&
        fixture.dnis === batchLine(revision, slot) &&
        typeof callBinding === "string" &&
        callBinding.endsWith("@compose") &&
        id(callBinding.slice(0, -8)) &&
        key(identity?.databaseOidSha256) &&
        identity.databaseNameSha256 ===
          digestBytes(expectedRunDatabaseName(fixture.runId)) &&
        identity.callBindingSha256 === digestBytes(callBinding),
      "bad_input",
    );
    const suffix = fixture.runId.replaceAll("-", "");
    need(
      fixture.brandId === "voice-audio-" + suffix &&
        fixture.driverId === "audio-driver-" + suffix &&
        fixture.vehicleId === "audio-vehicle-" + suffix,
      "wrong_supply",
    );
    const input = Object.freeze({
      fixture: Object.freeze(fixture),
      callBinding,
      identity: Object.freeze(identity),
    });
    return { input, slot, expectedOutcome };
  });
  for (const keyOf of [
    (l) => l.input.callBinding,
    (l) => l.input.fixture.runId,
    (l) => l.input.fixture.scopeId,
    (l) => l.input.fixture.lineBindingId,
    (l) => l.input.identity.databaseOidSha256,
  ]) {
    need(
      new Set(lines.map(keyOf)).size === lines.length,
      "repeated_booking_input",
    );
  }
  return {
    lines,
    folder: batchFolder(environment, batchId),
    batchId,
    clockId,
    namespace,
  };
}

// Only the short-lived private folder shared with the parent receives raw
// SIP lifecycle identifiers. The diagnostic receipt contains digests.
export function saveBatchEvents(batch, events, inventory) {
  const { folder, batchId, clockId, namespace } = batch;
  need(
    clockId === batchClock() &&
      events.length === batch.lines.length &&
      events.every(
        (frames, i) =>
          callerInterval(frames).callBindingSha256 ===
          digestBytes(batch.lines[i].input.callBinding),
      ),
    "ua_identity",
  );
  writeFileSync(
    join(folder, "events.json"),
    JSON.stringify({ batchId, clockId, namespace, events, inventory }),
    { flag: "wx", mode: 0o600 },
  );
}

const singleHashes = [
  "runIdSha256",
  "scopeIdSha256",
  "driverIdSha256",
  "vehicleIdSha256",
  "databaseNameSha256",
  "databaseOidSha256",
  "callBindingSha256",
  "allowlistSha256",
];
export function batchCleanup(before, after, pbx) {
  need(
    isDeepStrictEqual(before, after) &&
      Array.isArray(before?.sockets) &&
      Array.isArray(before.databases) &&
      Array.isArray(before.work) &&
      Array.isArray(before.containers) &&
      Array.isArray(before.processes),
    "cleanup_incomplete",
  );
  const cleanup = {
    channels: pbx?.channels,
    calls: pbx?.calls,
    bridges: pbx?.bridges,
    testDatabases: after.databases.filter((v) => !before.databases.includes(v))
      .length,
    listeners: after.sockets.filter((v) => !before.sockets.includes(v)).length,
  };
  need(
    Object.values(cleanup).every((n) => n === 0),
    "cleanup_incomplete",
  );
  return cleanup;
}

function releasedLocalRun(report, candidateSha) {
  return Boolean(
    report?.candidateSha === candidateSha &&
    report.profile === "media_only_deterministic" &&
    report.unsettledStepId === null &&
    report.lateArrivals?.length === 0 &&
    report.smokePlanSha256 === manifestSha256(loadSmokePlan()) &&
    report.livePasses === 0 &&
    report.liveAuthorized === false &&
    isDeepStrictEqual(
      report.stages?.map((s) => s.id),
      REQUIRED_STAGE_IDS,
    ) &&
    report.stages.every((s) => s.status === "acquired") &&
    isDeepStrictEqual(
      report.cleanup?.map((s) => s.id),
      REQUIRED_STAGE_IDS.toReversed(),
    ) &&
    report.cleanup.every((s) => s.status === "released") &&
    id(report.runId),
  );
}

// Reproduce observed booking failures in fresh local namespaces only after
// both controls fully released their stages. It can never earn a pass.
export function canReproduceBookingFailure(positive, refusal, candidateSha) {
  const controls = [positive, refusal];
  return (
    controls.every((r) => releasedLocalRun(r, candidateSha)) &&
    positive.runId !== refusal.runId &&
    controls.some((r) => r.firstFailure) &&
    controls.every((r) => {
      if (r.firstFailure === null) {
        const passCount = r === positive ? 3 : 1;
        const reasons =
          r === positive ? [] : ["booking_rejected", "missing_booking_receipt"];
        return (
          r.exitCode === 2 &&
          r.status === "blocked" &&
          r.results?.failed?.length === 0 &&
          r.results?.not_run?.length === 0 &&
          isDeepStrictEqual(
            r.results.passed?.map((s) => s.id),
            SMOKE_STEP_IDS.slice(0, passCount),
          ) &&
          isDeepStrictEqual(
            r.results.blocked,
            SMOKE_STEP_IDS.slice(passCount).map((id, i) => ({
              id,
              reason: reasons[i] ?? "live_not_authorized",
            })),
          )
        );
      }
      return (
        r.status === "failed" &&
        r.exitCode === 1 &&
        r.firstFailure?.phase === "call" &&
        r.firstFailure.stepId === "booking_happy_path" &&
        r.firstFailure.reason === "call_rejected" &&
        (r.firstFailure.error?.code === "readback_timeout" ||
          r.firstFailure.error?.code === "business_session" ||
          (r === positive &&
            r.firstFailure.error?.code === "booking_return_speech_window")) &&
        isDeepStrictEqual(r.results?.blocked, []) &&
        isDeepStrictEqual(
          r.results?.not_run,
          SMOKE_STEP_IDS.slice(2).map((id) => ({ id, reason: null })),
        ) &&
        isDeepStrictEqual(
          r.results?.passed?.map((s) => s.id),
          ["sip_basic"],
        ) &&
        isDeepStrictEqual(r.results?.failed, [
          { id: "booking_happy_path", reason: "call_rejected" },
        ])
      );
    })
  );
}

export function batchEntry(report, candidateSha) {
  const steps = SMOKE_STEP_IDS;
  need(
    releasedLocalRun(report, candidateSha) &&
      report.status === "blocked" &&
      report.exitCode === 2 &&
      report.firstFailure === null &&
      report.results?.failed?.length === 0 &&
      report.results?.not_run?.length === 0 &&
      isDeepStrictEqual(
        report.results?.passed?.map((s) => s.id),
        steps.slice(0, 3),
      ) &&
      isDeepStrictEqual(
        report.results?.blocked,
        steps.slice(3).map((id) => ({ id, reason: "live_not_authorized" })),
      ),
    "incomplete_batch",
  );
}

async function readBatchObservation(
  side,
  logs,
  events,
  effects,
  privateBatch,
  slot,
  scope,
  entry,
) {
  const { fixture, run, hook, callBinding, pre, expectedOutcome } = side;
  const bytes = readFileSync(join(logs, "booking.json"));
  const booking = JSON.parse(bytes);
  const dispatch = JSON.parse(readFileSync(join(logs, "dispatch.json")));
  need(dispatch.bookingSha256 === digestBytes(bytes), "changed_booking");
  requireBatchReadback(booking);
  const consent = expectedOutcome === "consent";
  if (consent) {
    need(confirmedBooking(booking, dispatch), "missing_dispatch");
    checkSameBooking(scope, entry, booking, dispatch);
  } else {
    checkRefusalRun(scope, entry, bytes, dispatch);
    need(
      booking.apiStatus >= 200 &&
        booking.apiStatus < 300 &&
        booking.decisionStatus === "rejected" &&
        booking.answer === "utt_c12_01" &&
        booking.booking === "blocked" &&
        booking.rejected?.state === "invalidated" &&
        booking.rejected.decision === "reject" &&
        dispatch.call === booking.call &&
        dispatch.session === booking.session &&
        dispatch.result?.status === "blocked" &&
        dispatch.result.reason === "missing_booking_receipt" &&
        !dispatch.offer &&
        isDeepStrictEqual(booking.rejected, dispatch.rejected) &&
        effectNames.every(
          (k) =>
            booking.before?.[k] === 0 &&
            booking.afterAnswer?.[k] === 0 &&
            booking.rejected.effects?.[k] === 0 &&
            booking.effects?.[k] === 0,
        ),
      "unverified_refusal",
    );
  }
  const { pin, proof } = readBatchPresentation(
    privateBatch,
    slot,
    callBinding,
    booking,
  );
  need(
    booking.position?.driverIdSha256 === pre.driverIdSha256 &&
      booking.position.inRadius === true,
    "wrong_driver",
  );
  // Check the real caller event, positive order owner and outbound offer
  // before crediting even one concurrent call.
  const { call, db } = await withReadOnlyTransaction(
    run.database,
    async (database) => {
      const scoped = { ...run, database };
      const call = await readIsolatedCall({
        source: { fixture, run: scoped, callBinding },
        expectedOutcome,
        booking,
        dispatch,
      });
      const db = await readConcurrentCall(database, effects, pin);
      return { call, db };
    },
  );
  const post = await hook.afterHangup({
    call,
    expectedOutcome,
    throwOnFailure: true,
  });
  need(
    post.counts.callLegs === 1 && db.closed === true && call.crmClosed === true,
    "incomplete_call_close",
  );
  if (consent) assertDispatchIsolationAcceptance(post);
  else assertDispatchIsolationPassed(post);
  const observed = {
    ...proof,
    callBindingSha256: booking.call,
    callIdSha256: booking.apiCall,
    voiceSessionIdSha256: booking.session,
    providerCallIdSha256: booking.channel,
    recordingVerified:
      isDeepStrictEqual(booking.paired, dispatch.paired) &&
      booking.paired?.durationMs > 0 &&
      [
        "captureSha256",
        "manifestSha256",
        "versionSha256",
        "inboundSha256",
        "outboundSha256",
      ].every((k) => key(booking.paired[k])),
    recordingIdSha256: booking.recordingIdSha256,
    assignmentIdSha256: dispatch.offer?.assignment_sha256 ?? null,
    taskIdSha256: dispatch.offer?.task_sha256 ?? null,
    manifestSha256: booking.paired?.manifestSha256,
    orderIdSha256: booking.order ?? null,
    dispatchJobIdSha256: dispatch.offer?.job_sha256 ?? null,
    decision:
      booking.decision === "confirm"
        ? "consent"
        : booking.decision === "reject"
          ? "refusal"
          : null,
  };
  need(
    key(booking.recordingRefSha256) &&
      booking.recordingRefSha256 === dispatch.recordingRefSha256 &&
      key(booking.closure) &&
      booking.closure === dispatch.closure,
    "recording_mismatch",
  );
  return { pre, post, caller: events, observed, db };
}

export async function withBookingBatch(
  { scope, product, environment, policy, inventory, size },
  invoke,
) {
  const outcomes = outcomesFor(size);
  const { candidateSha, runNamespaceHash: namespace } = scope;
  need(
    environment.VOICE_COMPOSE_LOCAL_CONCURRENT === "1" &&
      environment.VOICE_AUDIO_HOSTED_PG === "1" &&
      environment.VOICE_ISOLATED_CANDIDATE_SHA === candidateSha &&
      scope.evidenceClass === DETERMINISTIC &&
      scope.provider === "deterministic" &&
      scope.costCeilingUsdMicros === 0 &&
      key(namespace),
    "invalid_batch",
  );
  const { withVoiceAudioDatabase, seedVoiceAudioRun } = product;
  const { effects } = product.loadCallModules();
  const batchId = randomUUID(),
    clockId = batchClock();
  const folder = batchFolder(environment, batchId);
  const before = await inventory();
  const { plan, observations, pbx, entry } = await withBatchDatabases(
    withVoiceAudioDatabase,
    environment,
    async (...runs) => {
      mkdirSync(folder, { mode: 0o700 });
      try {
        const lines = [];
        for (const [slot, run] of runs.entries()) {
          need(
            key(scope.migrationSha256) &&
              run.schema.migrationSha256 === scope.migrationSha256 &&
              isDeepStrictEqual(run.schema, runs[0].schema),
            "wrong_schema",
          );
          const fixture = Object.freeze(
            await seedVoiceAudioRun(run, policy(), {
              providerAccountId: "spike-endpoint",
              isolatedDnis: batchLine(candidateSha, slot),
            }),
          );
          lines.push({
            run,
            fixture,
            callBinding: randomUUID() + "@compose",
            expectedOutcome: outcomes[slot],
          });
        }
        for (const [slot, side] of lines.entries()) {
          const { run, fixture, callBinding } = side;
          const count = await effects(run);
          need(
            effectNames.every((k) => count[k] === 0),
            "precall_not_blank",
          );
          const hook = createComposeDispatchIsolationHook({
            candidateSha,
            run,
            fixture,
            otherFixture: lines[(slot + 1) % size].fixture,
            allowlistPath: join(folder, "dispatch-" + slot + ".private.json"),
          });
          const pre = await hook.beforeCall({ callBinding });
          const { databaseNameSha256, databaseOidSha256, callBindingSha256 } =
            pre;
          Object.assign(side, {
            hook,
            pre,
            identity: {
              databaseNameSha256,
              databaseOidSha256,
              callBindingSha256,
            },
          });
        }
        for (const k of singleHashes) {
          need(
            lines.every((l) => key(l.pre[k])) &&
              new Set(lines.map((l) => l.pre[k])).size === size,
            "reused_caller",
          );
        }
        const calls = lines.map(({ pre, expectedOutcome }) =>
          Object.freeze({ ...pre, outcome: expectedOutcome }),
        );
        const plan = Object.freeze({
          batchId,
          clockId,
          candidateSha,
          multiplier: size / 2,
          calls: Object.freeze(calls),
        });
        const inputs = lines.map((source) =>
          bookingInput({
            source,
            candidateSha,
            namespace,
            expectedOutcome: source.expectedOutcome,
          }),
        );
        const wire = JSON.stringify({ batchId, clockId, inputs });
        readBookingBatch(
          { ...environment, VOICE_COMPOSE_PRIVATE_BATCH: wire },
          namespace,
          candidateSha,
        );
        const entry = await invoke(wire);
        batchEntry(entry, candidateSha);
        const readback = JSON.parse(readFileSync(join(folder, "events.json")));
        need(
          readback.clockId === clockId &&
            readback.batchId === batchId &&
            readback.namespace === namespace &&
            readback.events?.length === size,
          "wrong_batch",
        );
        const observe = async () => {
          const observations = [];
          for (const [slot, side] of lines.entries()) {
            const logs = join(
              environment.VOICE_COMPOSE_LOGS,
              "call-" + entry.runId,
              "line-" + slot,
            );
            const observed = await readBatchObservation(
              side,
              logs,
              readback.events[slot],
              effects,
              { batchId, namespace, clockId, folder },
              slot,
              scope,
              entry,
            );
            observations.push({ ...observed, batchId, clockId });
          }
          return observations;
        };
        const observations = await observe();
        need(
          isDeepStrictEqual(observations, await observe()),
          "changed_before_cleanup",
        );
        return { plan, observations, entry, pbx: readback.inventory };
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
    size,
  );
  const cleanup = batchCleanup(before, await inventory(), pbx);
  const verified = observations.map((o) => ({ ...o, cleanup }));
  const totals = reconcileLocalBatch(plan, verified);
  for (const field of [
    "assignmentIdSha256",
    "taskIdSha256",
    "manifestSha256",
    "confirmationIdSha256",
    "intentIdSha256",
    "proposalIdSha256",
  ]) {
    const values = verified
      .map((o) => o.observed[field])
      .filter((v) => v !== null);
    need(
      values.every(key) && new Set(values).size === values.length,
      "reused_observation",
    );
  }
  return {
    entry,
    totals,
    namespace,
    scopeSha256: manifestSha256(scope),
    calls: verified.map(({ caller, ...call }) => ({
      ...call,
      window: callerInterval(caller),
      lifecycle: caller.map(({ type, at_us, status }) => ({
        type,
        at_us,
        status,
      })),
    })),
  };
}

// The namespace is the only scope field allowed to vary. Freeze both
// requests before either call group can acquire an API or a PBX.
export function batchScopes(measured, namespaces) {
  scopeShape(measured, "batch");
  need(
    namespaces.length === 2 &&
      new Set([measured.runNamespaceHash, ...namespaces]).size === 3 &&
      namespaces.every(key) &&
      measured.provider === "deterministic" &&
      measured.environment === "isolated_hosted" &&
      measured.evidenceClass === DETERMINISTIC &&
      measured.costCeilingUsdMicros === 0 &&
      measured.profile === "media_only_deterministic" &&
      measured.region === "offline" &&
      !measured.executionAuthorization &&
      !measured.budgetReservation,
    "unmeasured_batch",
  );
  return Object.freeze(
    namespaces.map((runNamespaceHash) =>
      Object.freeze({ ...measured, runNamespaceHash }),
    ),
  );
}

export function verifyBatchPair(scopes, results) {
  need(scopes.length === 2 && results.length === 2, "missing_batch");
  const seen = new Set();
  const unique = (name, value) => {
    need(value && !seen.has(name + value), "reused_batch_identity");
    seen.add(name + value);
  };
  const { runNamespaceHash: first, ...reference } = scopes[0];
  need(key(first), "invalid_batch");
  for (const [i, scope] of scopes.entries()) {
    const { runNamespaceHash, ...other } = scope;
    scopeShape(scope, "batch");
    const { entry, totals, calls, namespace, scopeSha256 } = results[i];
    batchEntry(entry, scope.candidateSha);
    need(
      isDeepStrictEqual(reference, other) &&
        key(namespace) &&
        namespace === runNamespaceHash &&
        scopeSha256 === manifestSha256(scope) &&
        totals.candidateSha === scope.candidateSha &&
        totals.clockId === results[0].totals.clockId &&
        totals.target === i + 2 &&
        totals.consent === i + 1 &&
        totals.refusal === 1 &&
        totals.overlapUs > 0 &&
        totals.livePasses === 0 &&
        calls.length === totals.target,
      "batch_mismatch",
    );
    need(
      calls.filter((c) => c.observed.decision === "consent").length ===
        totals.consent &&
        calls.filter((c) => c.observed.decision === "refusal").length === 1 &&
        effectNames.every((k) => totals.totals[k] === totals.consent),
      "batch_mismatch",
    );
    unique("namespace", namespace);
    unique("run", entry.runId);
    unique("batch", totals.batchId);
    for (const call of calls) {
      for (const k of singleHashes) unique(k, call.pre[k]);
      for (const k of [
        "callIdSha256",
        "voiceSessionIdSha256",
        "recordingIdSha256",
        "confirmationIdSha256",
        "proposalIdSha256",
        "intentIdSha256",
        "manifestSha256",
      ])
        unique(k, call.observed[k]);
      if (call.observed.decision === "consent")
        for (const k of [
          "orderIdSha256",
          "dispatchJobIdSha256",
          "assignmentIdSha256",
          "taskIdSha256",
        ])
          unique(k, call.observed[k]);
    }
  }
  return true;
}
