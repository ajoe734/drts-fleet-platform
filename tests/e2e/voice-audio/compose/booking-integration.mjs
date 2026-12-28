// Local COMPOSE only. Observe the isolated socket without changing either
// direction. The peer represents speech with markers, so even a byte-exact
// match is transport evidence only. No transcript or live credit is inferred.
import { readFileSync, writeFileSync, lstatSync, realpathSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  artifactRef,
  digestBytes,
  DETERMINISTIC,
  manifestSha256,
  VERSION,
} from "../evidence/format.mjs";
import { canonical } from "../faults/isolated/provider-peer.mjs";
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

export function completedPlayback({
  pcap,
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
  const datagrams = readUdpDatagrams(wholeRecords(readFileSync(pcap)));
  const port = datagrams.find((d) => d.from === 16000)?.to;
  const incoming = datagrams
    .filter((d) => d.to === 16000 && d.from === port)
    .map((d) => decodeRtpPacket(d.payload));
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
