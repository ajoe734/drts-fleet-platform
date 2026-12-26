import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

// The runner measures these three digests before staging. They must equal
// PINNED_PBX_PACKAGE in ../sip-ua-spike/verify_capture.py. test_spike.py checks it.
// The input WAVs are the exact outputs of #3850 audio.make_inputs.
const pins = {
  pbx_package_sha256:
    "b189f9157e0137456a74d702137ed611ca8638d91e59261b8306c0c9d0768cae",
  pbx_package_manifest_sha256:
    "cb3b87b8a26b1fa97cabe87aedc0aa908b982b8509703ff7b04dd0babd128b68",
  timerfd_sha256:
    "6f23b7da49173766de39cfb99009ea89a4f59ba22091501624fef0b0b4d2ada9",
};
const sources = {
  "caller-first.wav":
    "d5fff15d664054e5442d102f3c11a088a1f2b3ee50d6ac09f3e482edb17dee5f",
  "caller-interrupt.wav":
    "bf1261f9e3fc627eeb4c1418a67e0a84f11b187392b50e31c54dc751cff9f2f4",
};
const samples = 160;
const rate = 8000;
const minMarkers = 6;
const minFrameEnergy = samples * 500 ** 2;
// run-hosted.sh starts both process deadlines before the first INVITE.
const callerLimitUs = 23e6;
const peerLimitUs = 32e6;
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function requireEvidence(condition, reason) {
  if (!condition) throw new Error(reason);
}

function checkRunner(candidate, run) {
  requireEvidence(
    typeof candidate === "string" &&
      /^[a-f0-9]{40}$/.test(candidate) &&
      !/^0+$/.test(candidate) &&
      candidate === run?.candidate_sha,
    "Missing or wrong candidate SHA",
  );
  for (const [key, value] of Object.entries(pins)) {
    requireEvidence(run[key] === value, "Missing or wrong " + key);
  }
  requireEvidence(run.ua_version === "2.17", "Missing or wrong UA version");
  requireEvidence(
    run.mode === "no-return" &&
      Array.isArray(run.peer_options) &&
      run.peer_options.length === 1 &&
      run.peer_options[0] === "--no-return",
    "Missing peer suppression",
  );
  requireEvidence(
    run.caller_status === 1 &&
      run.peer_status === 0 &&
      run.capture_status === 0,
    "Unexpected or missing exit status",
  );
}

function readEvidence(path, limit, allowEmpty = false) {
  try {
    const file = lstatSync(path);
    if (
      file.isFile() &&
      file.nlink === 1 &&
      (allowEmpty || file.size > 0) &&
      file.size <= limit
    ) {
      return readFileSync(path);
    }
  } catch {
    // Keep private paths and file contents out of diagnostics.
  }
  throw new Error("Missing, empty or invalid evidence file");
}

function parseJson(data) {
  // The two evidence contracts use ASCII tokens with no embedded whitespace.
  // A normalized round trip exposes duplicate keys lost by JSON.parse.
  const text = data.toString("utf8");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Invalid evidence JSON");
  }
  requireEvidence(
    text.replace(/[ \n\r\t]/g, "") === JSON.stringify(parsed),
    "Ambiguous evidence JSON",
  );
  return parsed;
}

function cleanupEvidence(data) {
  const peer = parseJson(data);
  const keys = ["pbx_channel_sha256", "bridge_sha256", "external_media_sha256"];
  const hashes = keys.map((key) => peer?.[key]);
  requireEvidence(
    peer?.cleanup === "verified" &&
      new Set(hashes).size === keys.length &&
      hashes.every(
        (hash) =>
          typeof hash === "string" &&
          /^[a-f0-9]{64}$/.test(hash) &&
          !/^0+$/.test(hash) &&
          hash !== sha256(""),
      ),
    "Missing PBX cleanup or correlation",
  );
  requireEvidence(Object.keys(peer).length === 4, "Unexpected peer fields");
  return peer;
}

// #3850 calls libCreate before libInit disables logging. These are the
// ordered POSIX messages from pj_init and pjsua_create (2.17, select()).
const callerStartup = [
  ["os_core_unix.c", /^ !pjlib 2\.17 for POSIX initialized$/],
  ["sip_endpoint.c", /^ {2}\.Creating endpoint instance\.\.\.$/],
  ["pjlib", /^ {2}\.select\(\) I\/O Queue created \(0x[0-9a-f]{1,16}\)$/],
  ["sip_endpoint.c", /^ {2}\.Module "mod-msg-print" registered$/],
  ["sip_transport.c", /^ {2}\.Transport manager created\.$/],
  ["pjsua_core.c", /^ {2}\.PJSUA state changed: NULL --> CREATED$/],
];

function verifyCallerLog(log) {
  // C stdout can flush after Python stderr. Only a complete timeout line
  // and a prefix of the startup sequence may appear, in either order.
  const lines = log.toString("latin1").split("\n");
  const reason = "Wrong caller timeout";
  const timeout = "duplex media: timeout";
  requireEvidence(lines.pop() === "", reason);
  if (lines[0] === timeout) lines.shift();
  else requireEvidence(lines.pop() === timeout, reason);
  requireEvidence(lines.length <= callerStartup.length, reason);
  // pj_log right-aligns (or truncates) the sender to PJ_LOG_SENDER_WIDTH.
  const width = lines[0]?.startsWith("os_core_unix.c", 13) ? 14 : 22;
  for (const [i, line] of lines.entries()) {
    const [sender, message] = callerStartup[i];
    requireEvidence(
      /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3} /.test(line) &&
        line.slice(13, 13 + width) === sender.padStart(width).slice(0, width) &&
        message.test(line.slice(13 + width)),
      reason,
    );
  }
}

function captureCount(log) {
  const lines = log.toString("utf8").trimEnd().split("\n");
  const counts = lines.filter((line) => line.includes("captured"));
  const drops = lines.filter((line) => line.includes("dropped"));
  requireEvidence(
    lines.some((line) => line.startsWith("tcpdump: listening on lo,")) &&
      drops.length === 1 &&
      drops[0] === "0 packets dropped by kernel" &&
      counts.length === 1 &&
      /^[1-9]\d* packets captured$/.test(counts[0]),
    "Missing or inconsistent capture counters",
  );
  return Number.parseInt(counts[0], 10);
}

function basis(hz) {
  const phase = (i) => (2 * Math.PI * hz * i) / rate;
  return {
    cos: Float64Array.from({ length: samples }, (_, i) => Math.cos(phase(i))),
    sin: Float64Array.from({ length: samples }, (_, i) => Math.sin(phase(i))),
  };
}
const firstTone = basis(450);
const interruptTone = basis(700);
const returnTone = basis(950);

function projection(frame, { cos, sin }) {
  let real = 0,
    imag = 0;
  for (const [i, value] of frame.entries()) {
    real += value * cos[i];
    imag += value * sin[i];
  }
  return { real, imag };
}

// The 30-frame first clip can start or end anywhere in a packet. A partial
// 450 Hz tone is no longer orthogonal to the forbidden tones. Fit its phase
// and gain on each prefix and suffix, keeping the least squared error.
function withoutFirstTone(frame) {
  const { cos, sin } = firstTone;
  let best = { energy: 0, start: 0, end: 0 };
  for (const fromEnd of [false, true]) {
    let cc = 0,
      ss = 0,
      cs = 0,
      xc = 0,
      xs = 0;
    for (let n = 1; n <= samples; n++) {
      const i = fromEnd ? samples - n : n - 1;
      cc += cos[i] ** 2;
      ss += sin[i] ** 2;
      cs += cos[i] * sin[i];
      xc += frame[i] * cos[i];
      xs += frame[i] * sin[i];
      // Solve the two normal equations incrementally. A single sample
      // cannot determine both coefficients.
      if (n < 2) continue;
      const determinant = cc * ss - cs * cs;
      const a = (xc * ss - xs * cs) / determinant;
      const b = (xs * cc - xc * cs) / determinant;
      const energy = a * xc + b * xs;
      if (energy > best.energy) {
        const start = fromEnd ? samples - n : 0;
        best = { energy, start, end: start + n, a, b };
      }
    }
  }
  // Do not subtract an incidental, sub-threshold fit from a quiet mix.
  if (best.energy <= minFrameEnergy) return frame;
  const residual = Float64Array.from(frame);
  for (let i = best.start; i < best.end; i++)
    residual[i] -= best.a * cos[i] + best.b * sin[i];
  return residual;
}

// A single 20 ms overlay can straddle packets. Move the window back one
// sample at a time. At these exact bins, samples 160 positions apart have
// the same phase, so each step replaces just one contribution.
function hasForbiddenTone({ frame, residual, energy }, previous, tone) {
  let { real, imag } = projection(residual, tone);
  for (let i = samples - 1; i >= 0; i--) {
    if (
      energy > minFrameEnergy &&
      real ** 2 + imag ** 2 >= 0.35 * samples * minFrameEnergy
    )
      return true;
    if (!previous) break;
    const delta = previous.residual[i] - residual[i];
    real += delta * tone.cos[i];
    imag += delta * tone.sin[i];
    energy += previous.frame[i] ** 2 - frame[i] ** 2;
  }
  return false;
}

function markerDetector() {
  let previous;
  return function firstMarker(frame) {
    let energy = 0;
    for (const value of frame) {
      requireEvidence(Math.abs(value) < 32000, "Clipped audio frame");
      energy += value * value;
    }
    if (!energy) {
      previous = undefined;
      return 0;
    }
    const current = { frame, energy, residual: withoutFirstTone(frame) };
    requireEvidence(
      !hasForbiddenTone(current, previous, interruptTone),
      "Unexpected second caller WAV",
    );
    requireEvidence(
      !hasForbiddenTone(current, previous, returnTone),
      "Unexpected return marker",
    );
    previous = current;
    // Count only the original frames, with audio.has_tone's 70% share.
    // Half of a real tone's energy is in the negative frequency bin.
    if (energy <= minFrameEnergy) return 0;
    const { real, imag } = projection(frame, firstTone);
    return Number(real ** 2 + imag ** 2 >= 0.35 * samples * energy);
  };
}

function verifyIngress(wav) {
  // Python wave writes an uncompressed PCM header followed by one data chunk.
  requireEvidence(
    wav.length > 44 &&
      (wav.length - 44) % (2 * samples) === 0 &&
      wav.toString("latin1", 0, 4) === "RIFF" &&
      wav.readUInt32LE(4) === wav.length - 8 &&
      wav.toString("latin1", 8, 16) === "WAVEfmt " &&
      wav.readUInt32LE(16) === 16 &&
      wav.readUInt16LE(20) === 1 &&
      wav.readUInt16LE(22) === 1 &&
      wav.readUInt32LE(24) === rate &&
      wav.readUInt32LE(28) === rate * 2 &&
      wav.readUInt16LE(32) === 2 &&
      wav.readUInt16LE(34) === 16 &&
      wav.toString("latin1", 36, 40) === "data" &&
      wav.readUInt32LE(40) === wav.length - 44,
    "Invalid PBX ingress WAV",
  );
  let first = 0;
  const firstMarker = markerDetector();
  for (let at = 44; at < wav.length; at += 2 * samples) {
    const frame = new Int16Array(samples);
    for (let i = 0; i < samples; i++) frame[i] = wav.readInt16LE(at + 2 * i);
    first += firstMarker(frame);
  }
  requireEvidence(
    first >= minMarkers,
    "Missing first caller WAV in PBX ingress",
  );
  return first;
}

function ulaw(byte) {
  const code = byte ^ 255;
  const magnitude = (((code & 15) << 3) + 132) << ((code >> 4) & 7);
  return code & 128 ? 132 - magnitude : magnitude - 132;
}

// Read the original tcpdump -i lo -s 0 output, never a detached list of
// claimed markers. Restrict parsing to Linux classic PCAP, Ethernet, IPv4/UDP.
function* datagrams(pcap) {
  requireEvidence(
    pcap.length >= 24 &&
      pcap.readUInt32LE(0) === 0xa1b2c3d4 &&
      pcap.readUInt16LE(4) === 2 &&
      pcap.readUInt16LE(6) === 4 &&
      pcap.readUInt32LE(20) === 1,
    "Unsupported PCAP header",
  );
  let previous = 0;
  for (let offset = 24; offset < pcap.length; ) {
    requireEvidence(offset + 16 <= pcap.length, "Truncated PCAP record");
    const usec = pcap.readUInt32LE(offset + 4);
    const time = pcap.readUInt32LE(offset) * 1e6 + usec;
    const length = pcap.readUInt32LE(offset + 8);
    requireEvidence(
      usec < 1e6 &&
        time >= previous &&
        length === pcap.readUInt32LE(offset + 12) &&
        length >= 42 &&
        length <= pcap.readUInt32LE(16) &&
        offset + 16 + length <= pcap.length,
      "Invalid PCAP timestamp or packet length",
    );
    previous = time;
    offset += 16;
    const packet = pcap.subarray(offset, offset + length);
    offset += length;
    requireEvidence(
      packet.readUInt16BE(12) === 0x0800 &&
        packet[14] === 0x45 &&
        packet.readUInt16BE(16) === length - 14 &&
        !(packet.readUInt16BE(20) & 0x3fff) &&
        packet[23] === 17 &&
        packet.readUInt32BE(26) === 0x7f000001 &&
        packet.readUInt32BE(30) === 0x7f000001 &&
        packet.readUInt16BE(38) === length - 34,
      "Expected complete loopback UDP",
    );
    yield {
      time,
      src: packet.readUInt16BE(34),
      dst: packet.readUInt16BE(36),
      data: packet.subarray(42),
    };
  }
}

function signal(dialog, { src, dst, data, time }) {
  const [headers, body = ""] = data.toString("latin1").split("\r\n\r\n");
  const [start, ...lines] = headers.split("\r\n");
  const ids = lines.filter((line) => /^(?:Call-ID|i):/i.test(line));
  const sequences = lines.filter((line) => /^CSeq:/i.test(line));
  const id = ids[0]?.split(":").slice(1).join(":").trim();
  const seq = /^CSeq:\s*(\d+)\s+(INVITE|ACK|BYE)$/i.exec(sequences[0]);
  requireEvidence(
    ids.length === 1 &&
      id &&
      sequences.length === 1 &&
      seq &&
      Number(seq[1]) < 2 ** 31,
    "Missing or ambiguous SIP headers",
  );
  const [, number, method] = seq;
  dialog.id ??= sha256(id);
  requireEvidence(dialog.id === sha256(id), "Multiple SIP dialogs");
  const status = /^SIP\/2\.0 (\d{3}) /.exec(start)?.[1];
  requireEvidence(
    status
      ? src === 15060 && dst === 15061
      : src === 15061 &&
          dst === 15060 &&
          start.startsWith(method + " ") &&
          start.endsWith(" SIP/2.0"),
    "Unexpected SIP direction or method",
  );
  if (method === "INVITE" && status?.startsWith("1")) {
    requireEvidence(
      dialog.step === 1 && number === dialog.inviteSeq,
      "Unexpected provisional response",
    );
    return;
  }
  const expected = ["INVITE", "INVITE 200", "ACK", "BYE", "BYE 200"];
  requireEvidence(
    expected[dialog.step] === (status ? method + " " + status : method),
    "Unexpected SIP transaction",
  );
  if (method === "INVITE") {
    const media = body.split("\r\n").filter((line) => line.startsWith("m="));
    const audio = /^m=audio (\d+) RTP\/AVP 0(?: \d+)*$/.exec(media[0]);
    requireEvidence(media.length === 1 && audio, "Invalid SDP audio profile");
    if (!status) {
      requireEvidence(
        start === "INVITE sip:media-spike@127.0.0.1:15060 SIP/2.0" &&
          audio[1] === "16000",
        "Unexpected SIP target or caller port",
      );
      dialog.inviteSeq = number;
      dialog.times.invite = time;
    } else {
      dialog.times.answer = time;
      dialog.port = Number(audio[1]);
      requireEvidence(
        dialog.port >= 16010 && dialog.port <= 16019,
        "Unexpected PBX port",
      );
    }
  }
  if (method === "ACK") dialog.times.ack = time;
  if (method === "BYE" && status) dialog.times.byeOk = time;
  if (method === "BYE" && !status) {
    requireEvidence(
      Number(number) > Number(dialog.inviteSeq),
      "Invalid BYE CSeq",
    );
    dialog.times.bye = time;
    dialog.byeSeq = number;
  }
  requireEvidence(
    number === (method === "BYE" ? dialog.byeSeq : dialog.inviteSeq),
    "SIP CSeq mismatch",
  );
  dialog.step++;
}

function rtp(stream, { data, time }, firstMarker) {
  requireEvidence(
    data.length === 12 + samples && data[0] === 0x80 && (data[1] & 127) === 0,
    "Expected 160-byte PCMU RTP",
  );
  const ssrc = data.readUInt32BE(8);
  const seq = data.readUInt16BE(2);
  const timestamp = data.readUInt32BE(4);
  if (stream.packets) {
    requireEvidence(
      stream.ssrc === ssrc &&
        seq === ((stream.lastSeq + 1) & 65535) &&
        timestamp === (stream.lastTs + samples) >>> 0,
      "RTP loss, reorder, duplicate or stream change",
    );
    const delta = Math.abs((time - stream.lastTime) / 1000 - 20);
    stream.jitter += (delta - stream.jitter) / 16;
  } else {
    Object.assign(stream, {
      ssrc,
      firstSeq: seq,
      firstTs: timestamp,
      firstTime: time,
    });
  }
  Object.assign(stream, { lastSeq: seq, lastTs: timestamp, lastTime: time });
  stream.packets++;
  const frame = Int16Array.from(data.subarray(12), ulaw);
  if (firstMarker) stream.first += firstMarker(frame);
  else
    requireEvidence(
      frame.every((sample) => sample === 0),
      "Return audio on wire",
    );
}

// One RTP source per endpoint. Counters describe a prefix at report time,
// not the final totals. PCMU here carries exactly one octet per sample.
function rtcpReport(packet, sender, peer, count, time) {
  const sr = packet[1] === 200;
  const start = sr ? 28 : 8;
  requireEvidence(
    count <= 1 && packet.length === start + 24 * count,
    "Invalid RTCP report length or block count",
  );
  if (sr) {
    const packets = packet.readUInt32BE(20);
    // PJSUA2 compares TX packets with its cached SR (initially zero).
    // Without new transmissions it builds an RR instead.
    const previous = sender.sent ?? 0;
    requireEvidence(
      (sender.isCaller ? packets > previous : packets >= previous) &&
        packets <= sender.rtp.packets &&
        (packets > 0 || !sender.rtp.packets) &&
        packet.readUInt32BE(24) === packets * samples,
      "Inconsistent RTCP sender counts",
    );
    sender.sent = packets;
    // Index the middle 32 NTP bits by source, even for an SR with no
    // reception data. Only SRs already seen in PCAP order can be cited.
    sender.srTimes.set(packet.readUInt32BE(10), time);
  }
  if (!count) return;
  const block = packet.subarray(start);
  if (sender.stop)
    requireEvidence(
      sameReception(sender.stop.block, block),
      "Unexpected RTCP after BYE",
    );
  // pjmedia_rtcp_build_rtcp keeps count=1 in both RR and SR before
  // the first incoming RTP. Only that caller block can be entirely zero.
  if (block.every((byte) => byte === 0)) {
    requireEvidence(
      sender.isCaller && !peer.rtp.packets,
      "Unexpected empty RTCP report block",
    );
    return;
  }
  requireEvidence(
    block.readUInt32BE(0) === peer.rtp.ssrc,
    "Unknown RTCP report source",
  );
  // Both the fraction lost and the signed 24-bit cumulative loss must be zero.
  requireEvidence(block.readUInt32BE(4) === 0, "RTCP reports loss");
  const highest = block.readUInt32BE(8);
  requireEvidence(
    highest >= (sender.highest ?? peer.rtp.firstSeq) &&
      highest < peer.rtp.firstSeq + peer.rtp.packets,
    "Inconsistent RTCP extended sequence",
  );
  sender.highest = highest;

  const lsr = block.readUInt32BE(16);
  const dlsr = block.readUInt32BE(20);
  if (lsr === 0 && dlsr === 0) return;
  // pjmedia clears both fields for a zero LSR. Asterisk can time an
  // actual SR whose middle NTP bits happen to be zero.
  const srTime = peer.srTimes.get(lsr);
  requireEvidence(
    srTime !== undefined && (lsr !== 0 || !sender.isCaller),
    "Missing or inconsistent RTCP LSR",
  );
  // DLSR runs from receipt to report generation, inside the interval
  // between the two loopback captures. Allow one 20 ms scheduling period
  // and round up to the next 1/65536 second tick.
  const maxDelay = Math.ceil(((time - srTime + 20_000) * 65536) / 1e6);
  requireEvidence(dlsr <= maxDelay, "Excessive RTCP DLSR");
}

// Parse the single SDES chunk or BYE reason through its word boundary.
// Never treat unparsed trailing bytes as harmless compound report metadata.
function rtcpMetadata(packet, count) {
  requireEvidence(count === 1, "Invalid RTCP source count");
  let at = 8;
  if (packet[1] === 202) {
    while (at + 1 < packet.length && packet[at]) at += 2 + packet[at + 1];
    requireEvidence(packet[at] === 0, "Invalid RTCP SDES");
    at++;
  } else if (at < packet.length) {
    at += 1 + packet[at];
  }
  requireEvidence(
    at <= packet.length &&
      packet.length - at < 4 &&
      packet.subarray(at).every((byte) => byte === 0),
    "Invalid RTCP metadata length or alignment",
  );
}

function sameReception(previous, current) {
  // SSRC, loss, sequence, jitter and last SR must agree. Only the delay
  // since an actual last SR can advance between the two calls.
  return (
    current.equals(previous) ||
    (current.readUInt32BE(16) !== 0 &&
      current.subarray(0, 20).equals(previous.subarray(0, 20)) &&
      current.readUInt32BE(20) > previous.readUInt32BE(20))
  );
}

// pjsua_aud_stop_stream sends BYE, then pjmedia_stream_destroy sends
// another. Both contain a report, the same CNAME and a reasonless BYE.
// With no intervening sends the second report must be RR, never SR.
function rtcpBye(sender, report, sdes, bye) {
  const pjmediaBye =
    sender.isCaller &&
    report?.[0] === 0x81 &&
    sdes?.[8] === 1 &&
    sdes[9] > 0 &&
    sdes[10 + sdes[9]] === 0 &&
    bye.length === 8;
  if (sender.bye) {
    const stop = sender.stop;
    requireEvidence(
      pjmediaBye && stop && report[1] === 201 && sdes.equals(stop.sdes),
      "Unexpected RTCP after BYE",
    );
    sender.stop = undefined;
  } else if (pjmediaBye) {
    requireEvidence(
      report[1] === 201 || sender.sent === sender.rtp.packets,
      "Inconsistent final RTCP sender counts",
    );
    sender.stop = { block: report.subarray(-24), sdes };
  }
  sender.bye = true;
}

function rtcp({ data, time }, sender, peer) {
  requireEvidence(data.length >= 8, "Truncated RTCP datagram");
  let report, sdes;
  for (let at = 0; at < data.length; ) {
    requireEvidence(
      at + 8 <= data.length && (data[at] & 0xe0) === 0x80,
      "Invalid RTCP header or padding",
    );
    const length = (data.readUInt16BE(at + 2) + 1) * 4;
    requireEvidence(
      length >= 8 && at + length <= data.length,
      "Invalid RTCP length",
    );
    const packet = data.subarray(at, at + length);
    const count = packet[0] & 31;
    const type = packet[1];
    const ssrc = packet.readUInt32BE(4);
    sender.ssrc ??= ssrc;
    requireEvidence(sender.ssrc === ssrc, "Inconsistent RTCP SSRC");
    if (type === 200 || type === 201) {
      rtcpReport(packet, sender, peer, count, time);
      requireEvidence(at === 0, "Unexpected RTCP report order");
      report = packet;
    } else {
      requireEvidence(
        (type === 202 && report && !sdes) || type === 203,
        "Unexpected RTCP packet",
      );
      rtcpMetadata(packet, count);
      if (type === 203) {
        requireEvidence(at + length === data.length, "RTCP data after BYE");
        rtcpBye(sender, report, sdes, packet);
        return;
      }
      sdes = packet;
    }
    at += length;
  }
  requireEvidence(!sender.bye, "Missing closing RTCP BYE");
}

function verifyTiming({ invite, answer, ack, bye, byeOk }, sent) {
  // caller.wait polls libHandleEvents(20). Allow 500 ms for scheduling and
  // setup between stages, without extending the outer process deadlines.
  const slackUs = 500_000;
  requireEvidence(byeOk - invite < callerLimitUs, "Exceeded caller timeout");
  requireEvidence(ack - invite <= 8e6 + slackUs, "Late SIP answer");
  requireEvidence(ack - answer <= slackUs, "Late SIP ACK");
  // The no-return wait must expire. noVad keeps the caller clock running
  // after the 30-frame clip until the finally block sends BYE.
  requireEvidence(bye - ack <= 7e6 + slackUs, "Excessive duplex wait");
  requireEvidence(
    bye - ack >= 7e6 &&
      sent.packets >= 350 &&
      sent.lastTime - sent.firstTime >= 6.9e6,
    "Incomplete duplex wait",
  );
  requireEvidence(byeOk - bye <= 2e6 + slackUs, "Late SIP cleanup");
}

function verifyTrace(pcap, count) {
  const dialog = { step: 0, times: {} };
  const sent = { packets: 0, first: 0, jitter: 0 };
  const returned = { packets: 0, jitter: 0 };
  const caller = {
    isCaller: true,
    rtp: sent,
    firstMarker: markerDetector(),
    srTimes: new Map(),
  };
  const pbx = { rtp: returned, srTimes: new Map() };
  let records = 0;
  for (const packet of datagrams(pcap)) {
    records++;
    const { src, dst, time } = packet;
    if (src === 15060 || dst === 15060) {
      signal(dialog, packet);
      continue;
    }
    const port = dialog.port;
    // tcpdump includes adjacent RTCP ports. Never discard an RTP packet
    // merely because the payload looks like a control report.
    if (
      (src === 16001 && dst === port + 1) ||
      (src === port + 1 && dst === 16001)
    ) {
      // RTCP can outlast the SIP dialog, but not the sender or capture.
      const limit = src === 16001 ? callerLimitUs : peerLimitUs;
      requireEvidence(
        time - dialog.times.invite < limit,
        "RTCP beyond process timeout",
      );
      if (src === 16001) rtcp(packet, caller, pbx);
      else rtcp(packet, pbx, caller);
      continue;
    }
    const outgoing = src === 16000 && dst === port;
    requireEvidence(
      dialog.step === 3 &&
        time > dialog.times.ack &&
        (outgoing || (src === port && dst === 16000)),
      "Unexpected RTP flow or call window",
    );
    const sender = outgoing ? caller : pbx;
    requireEvidence(!sender.bye, "RTP after RTCP BYE");
    rtp(sender.rtp, packet, sender.firstMarker);
  }
  requireEvidence(
    records === count && dialog.step === 5,
    "Capture count or SIP teardown mismatch",
  );
  requireEvidence(sent.first >= minMarkers, "Missing first caller WAV on wire");
  // An endpoint may send its first RTCP before RTP, or only send RR.
  for (const source of [caller, pbx]) {
    requireEvidence(
      !source.rtp.packets ||
        source.ssrc === undefined ||
        source.ssrc === source.rtp.ssrc,
      "RTCP SSRC differs from RTP",
    );
  }
  requireEvidence(
    sent.ssrc !== (pbx.ssrc ?? returned.ssrc),
    "Ambiguous RTP/RTCP SSRC",
  );
  verifyTiming(dialog.times, sent);
  return {
    call_id_sha256: dialog.id,
    sip_times_us: dialog.times,
    caller_to_pbx: sent,
    pbx_to_caller: returned,
  };
}

// The caller supplies a trusted runner record independently of the private
// directory. run-hosted.sh currently keeps several of these values only in RAM.
export function verifyNoReturnEvidence(directory, candidate, run) {
  checkRunner(candidate, run);
  let names;
  try {
    if (
      typeof directory === "string" &&
      realpathSync(directory) === directory
    ) {
      names = readdirSync(directory);
    }
  } catch {
    // Report only the missing artifact type.
  }
  requireEvidence(names, "Missing private run directory");
  requireEvidence(
    !["ua.json", "ua-return.wav", "summary.json"].some((name) =>
      names.includes(name),
    ),
    "Contradictory baseline artifacts",
  );

  const hashes = {};
  function read(name, limit = 16384, allowEmpty = false) {
    requireEvidence(names.includes(name), "Missing " + name);
    const data = readEvidence(join(directory, name), limit, allowEmpty);
    hashes[name] = sha256(data);
    requireEvidence(
      run.file_sha256?.[name] === hashes[name] &&
        (!sources[name] || sources[name] === hashes[name]),
      "Missing or wrong SHA-256 for " + name,
    );
    return data;
  }
  verifyCallerLog(read("caller.log"));
  const count = captureCount(read("capture.log"));
  // peer.ready is created by touch(). A successful peer emits no output.
  for (const name of ["peer.ready", "peer.log"]) {
    requireEvidence(
      read(name, 16384, true).length === 0,
      "Unexpected content in " + name,
    );
  }
  const pbx = cleanupEvidence(read("peer.json"));
  for (const name of Object.keys(sources)) read(name);
  const ingress = verifyIngress(read("pbx-ingress.wav", 1024 * 1024));
  const trace = verifyTrace(read("sip-rtp.pcap", 50 * 1024 * 1024), count);
  return {
    evidence_class: "media_only_deterministic",
    verification: "offline_no_return",
    hosted: "not_run",
    live_d2_passes: 0,
    candidate_sha: candidate,
    ua_version: run.ua_version,
    caller_status: run.caller_status,
    peer_status: run.peer_status,
    capture_status: run.capture_status,
    captured_packets: count,
    kernel_drops: 0,
    ...pins,
    file_sha256: hashes,
    ingress_first_markers: ingress,
    trace,
    pbx,
  };
}

if (import.meta.main) {
  try {
    const [, , directory, candidate, receipt] = process.argv;
    requireEvidence(
      process.argv.length === 5,
      "Expected RUN_DIR CANDIDATE_SHA RUNNER_RECORD",
    );
    const run = parseJson(readEvidence(receipt, 16384));
    console.log(
      JSON.stringify(verifyNoReturnEvidence(directory, candidate, run)),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
