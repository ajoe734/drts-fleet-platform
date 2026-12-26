// Synthetic file fixtures for D1 only. No sockets, subprocess media tools,
// credentials, hosted runs or D2 results. Mutations normally re-seal the
// changed file to exercise the media checks independently of the digest.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { verifyNoReturnEvidence } from "./no-return-evidence.mjs";

const hash = (data) => createHash("sha256").update(data).digest("hex");
const candidate = "087da476a1594412a99c144c5063897f8ea428ee";
const caller = "duplex media: timeout\n";
// Default 64-bit POSIX libCreate() output before #3850 sets log level 0.
const startup = [
  "os_core_unix.c !pjlib 2.17 for POSIX initialized",
  "sip_endpoint.c  .Creating endpoint instance...",
  "pjlib  .select() I/O Queue created (0x55ab1234cde0)",
  'sip_endpoint.c  .Module "mod-msg-print" registered',
  "sip_transport.c  .Transport manager created.",
  "pjsua_core.c  .PJSUA state changed: NULL --> CREATED",
].map((line) => {
  const at = line.indexOf(" ");
  return (
    "10:11:12.345 " + line.slice(0, at).padStart(22) + line.slice(at) + "\n"
  );
});
const peer = {
  pbx_channel_sha256: hash("test-channel"),
  bridge_sha256: hash("test-bridge"),
  external_media_sha256: hash("test-media"),
  cleanup: "verified",
};
const pcap = "sip-rtp.pcap";
const ingress = "pbx-ingress.wav";

function tone(hz) {
  return Array.from({ length: 160 }, (_, i) =>
    Math.round(10000 * Math.sin((2 * Math.PI * hz * i) / 8000)),
  );
}

function pcm(frame) {
  return Array.isArray(frame) ? frame : tone(frame);
}

function wav(...frames) {
  const samples = frames.flatMap(pcm);
  const bytes = Buffer.alloc(44 + samples.length * 2);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  samples.forEach((sample, i) => bytes.writeInt16LE(sample, 44 + i * 2));
  return bytes;
}

function payload(frame) {
  return Buffer.from(
    pcm(frame).map((sample) => {
      const biased = Math.abs(sample) + 132;
      const exp = Math.floor(Math.log2(biased)) - 7;
      return (
        (sample < 0 ? 127 : 255) ^ ((exp << 4) | ((biased >> (exp + 3)) & 15))
      );
    }),
  );
}

// Layout of a tcpdump classic PCAP record with a loopback Ethernet frame.
// The checks here concern the UDP bytes, not checksum offload.
function packet(ms, src, dst, data) {
  const bytes = Buffer.alloc(58 + data.length);
  bytes.writeUInt32LE(Math.floor(ms / 1000), 0);
  bytes.writeUInt32LE((ms % 1000) * 1000, 4);
  bytes.writeUInt32LE(bytes.length - 16, 8);
  bytes.writeUInt32LE(bytes.length - 16, 12);
  bytes.writeUInt16BE(0x0800, 28);
  bytes[30] = 0x45;
  bytes.writeUInt16BE(bytes.length - 30, 32);
  bytes[38] = 64;
  bytes[39] = 17;
  bytes.writeUInt32BE(0x7f000001, 42);
  bytes.writeUInt32BE(0x7f000001, 46);
  bytes.writeUInt16BE(src, 50);
  bytes.writeUInt16BE(dst, 52);
  bytes.writeUInt16BE(bytes.length - 50, 54);
  data.copy(bytes, 58);
  return bytes;
}

function sip(ms, method, status, sdp = "") {
  const start = status
    ? "SIP/2.0 " + status
    : method + " sip:media-spike@127.0.0.1:15060 SIP/2.0";
  const cseq = method === "BYE" ? 13 : 12;
  const msg = [
    start,
    "Call-ID: synthetic-dialog",
    "CSeq: " + cseq + " " + method,
    "",
    sdp,
  ].join("\r\n");
  return packet(
    ms,
    status ? 15060 : 15061,
    status ? 15061 : 15060,
    Buffer.from(msg),
  );
}

const silence = payload(0);
const first = payload(450);
function rtp(i, reverse = false) {
  const bytes = Buffer.alloc(172);
  bytes[0] = 0x80;
  bytes[1] = i === 0 ? 128 : 0;
  bytes.writeUInt16BE((65530 + i) & 65535, 2);
  bytes.writeUInt32BE((2 ** 32 - 640 + i * 160) >>> 0, 4);
  bytes.writeUInt32BE(reverse ? 42 : 41, 8);
  (reverse || i >= 30 ? silence : first).copy(bytes, 12);
  return packet(
    60 + i * 20,
    reverse ? 16012 : 16000,
    reverse ? 16000 : 16012,
    bytes,
  );
}

function trace(reverse = false) {
  const records = [
    sip(0, "INVITE", "", "m=audio 16000 RTP/AVP 0 101\r\n"),
    sip(20, "INVITE", "100 Trying"),
    sip(40, "INVITE", "200 OK", "m=audio 16012 RTP/AVP 0\r\n"),
    sip(50, "ACK"),
  ];
  for (let i = 0; i < 350; i++) {
    records.push(rtp(i));
    if (reverse) records.push(rtp(i, true));
  }
  records.push(sip(7060, "BYE"), sip(7080, "BYE", "200 OK"));
  return records;
}

function snapshot(dir) {
  return Object.fromEntries(
    readdirSync(dir).map((name) => [name, hash(readFileSync(join(dir, name)))]),
  );
}

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "no-return-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = {
    candidate_sha: candidate,
    ua_version: "2.17",
    pbx_package_sha256:
      "b189f9157e0137456a74d702137ed611ca8638d91e59261b8306c0c9d0768cae",
    pbx_package_manifest_sha256:
      "cb3b87b8a26b1fa97cabe87aedc0aa908b982b8509703ff7b04dd0babd128b68",
    timerfd_sha256:
      "6f23b7da49173766de39cfb99009ea89a4f59ba22091501624fef0b0b4d2ada9",
    mode: "no-return",
    peer_options: ["--no-return"],
    caller_status: 1,
    peer_status: 0,
    capture_status: 0,
    file_sha256: {},
  };
  function write(name, bytes) {
    writeFileSync(join(root, name), bytes);
    run.file_sha256[name] = hash(bytes);
  }
  function capture(records) {
    const header = Buffer.from(
      "d4c3b2a10200040000000000000000000000040001000000",
      "hex",
    );
    write(pcap, Buffer.concat([header, ...records]));
    write(
      "capture.log",
      "tcpdump: listening on lo, link-type EN10MB (Ethernet), snapshot length 262144 bytes\n" +
        records.length +
        " packets captured\n" +
        records.length * 2 +
        " packets received by filter\n0 packets dropped by kernel\n",
    );
  }
  const receipt = join(root, "runner.json");
  function invoke(text = JSON.stringify(run)) {
    writeFileSync(receipt, text);
    return spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./no-return-evidence.mjs", import.meta.url)),
        root,
        candidate,
        receipt,
      ],
      { encoding: "utf8", env: {}, timeout: 3000, killSignal: "SIGKILL" },
    );
  }
  write("caller.log", caller);
  write("peer.ready", "");
  write("peer.log", "");
  write("peer.json", JSON.stringify(peer));
  write("caller-first.wav", wav(...Array(30).fill(450)));
  write("caller-interrupt.wav", wav(...Array(30).fill(700)));
  write(ingress, wav(0, 450, 450, 450, 450, 450, 450, 0));
  capture(trace());
  return {
    root,
    run,
    write,
    capture,
    invoke,
    check: () => verifyNoReturnEvidence(root, candidate, run),
  };
}

test("replays the no-return files twice, preserves all bytes and reports offline diagnostics only", (t) => {
  const { root, check } = fixture(t);
  const before = snapshot(root);
  const report = check();
  assert.deepEqual(check(), report);
  assert.deepEqual(snapshot(root), before);
  assert.deepEqual(report.file_sha256, before);
  assert.equal(report.candidate_sha, candidate);
  assert.equal(report.evidence_class, "media_only_deterministic");
  assert.equal(report.hosted, "not_run");
  assert.equal(report.live_d2_passes, 0);
  assert.equal(report.ingress_first_markers, 6);
  assert.equal(report.trace.caller_to_pbx.first, 30);
  assert.equal(report.trace.caller_to_pbx.packets, 350);
  assert.equal(report.trace.pbx_to_caller.packets, 0);
  assert.deepEqual(report.pbx, peer);
  assert.equal(report.trace.call_id_sha256, hash("synthetic-dialog"));
  assert.doesNotMatch(
    JSON.stringify(report),
    /synthetic-dialog|127\.0\.0\.1|no-return-/,
  );
});

test("permits only digital silence on reverse PCMU with sequence and timestamp wrap", (t) => {
  const { capture, check } = fixture(t);
  const rows = trace(true);
  rows[5].fill(0x7f, 70);
  capture(rows);
  const { caller_to_pbx, pbx_to_caller } = check().trace;
  assert.equal(pbx_to_caller.packets, 350);
  assert.equal(caller_to_pbx.lastSeq, 343);
  assert.equal(pbx_to_caller.lastTs, 55200);
  assert.equal(pbx_to_caller.jitter, 0);
});

test("refuses the #3850 log-only success case, missing runner facts and empty files", (t) => {
  const { root, run, check, write } = fixture(t);
  assert.throws(() => verifyNoReturnEvidence(root, candidate), /candidate/);
  for (const name of Object.keys(run.file_sha256)) {
    const file = join(root, name);
    const saved = readFileSync(file);
    unlinkSync(file);
    assert.throws(check, /Missing/);
    if (saved.length) {
      write(name, "");
      assert.throws(check, /empty/);
    }
    write(name, saved);
  }
  for (const name of readdirSync(root)) {
    if (!["capture.log", "caller.log"].includes(name))
      unlinkSync(join(root, name));
  }
  write("capture.log", "0 packets dropped by kernel\n");
  assert.throws(check, /capture counters/);
});

test("rejects peer errors even with status 0 and cleanup verified", (t) => {
  const { check, write } = fixture(t);
  write("peer.log", "ARI cleanup failed for bridges\n");
  assert.throws(check, /peer.log/);
});

test("rejects conflicting baseline results and linked evidence", (t) => {
  const { root, write, check } = fixture(t);
  for (const name of ["ua.json", "ua-return.wav", "summary.json"]) {
    write(name, "stale");
    assert.throws(check, /baseline/);
    unlinkSync(join(root, name));
  }
  const file = join(root, ingress);
  const original = readFileSync(file);
  unlinkSync(file);
  write("copy.wav", original);
  symlinkSync("copy.wav", file);
  assert.throws(check, /invalid evidence/);
});

test("requires the authorized full candidate, actual UA version and every pin of the current package", (t) => {
  const { root, run, check } = fixture(t);
  check();
  // Both the 41-module package and the previous 45-module package were pinned
  // here before. Their timerfd module is the same file.
  for (const old of [
    {
      pbx_package_sha256:
        "77a9f65f480c41d05183e7b51cb77bfdb9313c67712ce746161cbbf42964baa7",
      pbx_package_manifest_sha256:
        "38b941471bc23900be82f14260be7a832360c8ea822aad417d6a07eb173dbdbb",
    },
    {
      pbx_package_sha256:
        "778615daaa40e3e26dbf7d85e758fb3d6e4b86496fb0458bcd998213c67e54b6",
      pbx_package_manifest_sha256:
        "be4d453789ac736f162260d6fea869b48a1819c2fe47137fa64c8c924a122958",
    },
  ]) {
    for (const [key, value] of Object.entries(old)) {
      for (const change of [old, { [key]: value }]) {
        assert.throws(
          () => verifyNoReturnEvidence(root, candidate, { ...run, ...change }),
          /Missing or wrong pbx_package/,
        );
      }
    }
  }
  for (const sha of ["", "0".repeat(40), "abcdef123", "A".repeat(40)]) {
    assert.throws(
      () => verifyNoReturnEvidence(root, sha, { ...run, candidate_sha: sha }),
      /candidate/,
    );
  }
  for (const [key, bad] of Object.entries({
    candidate_sha: "b".repeat(40),
    ua_version: "2.16",
    pbx_package_sha256: hash("old-package"),
    pbx_package_manifest_sha256: hash("other-build"),
    timerfd_sha256: hash("pthread"),
  })) {
    for (const value of [bad, undefined]) {
      assert.throws(
        () => verifyNoReturnEvidence(root, candidate, { ...run, [key]: value }),
        /Missing or wrong/,
      );
    }
  }
});

test("requires explicit suppression and exact numeric process statuses", (t) => {
  const { run, root } = fixture(t);
  for (const [key, bad] of Object.entries({
    caller_status: [0, 2, 124, 137, "1"],
    peer_status: [1, 124, "0"],
    capture_status: [1, 143, false],
    mode: ["baseline"],
    peer_options: [[], ["--no-return", "extra"], "--no-return"],
  })) {
    for (const value of [...bad, undefined]) {
      assert.throws(
        () => verifyNoReturnEvidence(root, candidate, { ...run, [key]: value }),
        /suppression|exit status/,
      );
    }
  }
});

test("rejects every other wait stage, partial matches and contradictory output", (t) => {
  const { write, check } = fixture(t);
  for (const text of [
    "timeout\n",
    "answer and audio: timeout\n",
    "disconnect: timeout\n",
    "cleanup: timeout\n",
    "duplex media: SIP dialog ended with status 503\n",
    "X" + caller,
    caller + "cleanup: timeout\n",
    caller + caller,
  ]) {
    write("caller.log", text);
    assert.throws(check, /Wrong caller timeout/);
  }
});

for (const [name, log] of [
  ["pj_init", startup[0] + caller],
  ["libCreate before timeout", startup.join("") + caller],
  ["buffered libCreate after timeout", caller + startup.join("")],
]) {
  test(`accepts PJSUA2 2.17 ${name} and hashes the entire caller log`, (t) => {
    const { root, write, invoke, check } = fixture(t);
    write("caller.log", log);
    const result = invoke();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      JSON.parse(result.stdout).file_sha256["caller.log"],
      hash(log),
    );
    const path = join(root, "caller.log");
    assert.equal(readFileSync(path, "utf8"), log);
    writeFileSync(path, caller);
    assert.throws(check, /SHA-256 for caller.log/);
  });
}

test("accepts the 14-column pj_log sender format including truncated sip_transport.c", (t) => {
  const { write, check } = fixture(t);
  const log = [
    "23:59:59.999 os_core_unix.c !pjlib 2.17 for POSIX initialized",
    "00:00:00.000 sip_endpoint.c  .Creating endpoint instance...",
    "00:00:00.001          pjlib  .select() I/O Queue created (0x123abc)",
    '00:00:00.001 sip_endpoint.c  .Module "mod-msg-print" registered',
    "00:00:00.001 sip_transport.  .Transport manager created.",
    "00:00:00.001   pjsua_core.c  .PJSUA state changed: NULL --> CREATED",
    caller,
  ].join("\n");
  write("caller.log", log);
  assert.equal(check().file_sha256["caller.log"], hash(log));
  write("caller.log", log.replace("sip_transport.", "sip_transport.c"));
  assert.throws(check, /Wrong caller timeout/);
});

test("rejects unexpected caller output even beside valid initialization and timeout lines", (t) => {
  const { write, check } = fixture(t);
  const init = startup.join("");
  for (const text of [
    init,
    init + caller.trimEnd(),
    init + caller + caller,
    caller + init + "cleanup: timeout\n",
    init + "PJSUA2 call or media operation failed\n" + caller,
    init + caller + "\n",
    init.replace("2.17", "2.17.1") + caller,
    init.replace("10:11", "25:61") + caller,
    init.replace("sip_endpoint.c", "unexpected.log") + caller,
    init.replace("0x55ab1234cde0", "error") + caller,
    init.replace("registered", "unregistered") + caller,
    init.replace("CREATED", "CREATED error") + caller,
    init + startup[0] + caller,
    init.replace(startup[1], "") + caller,
  ]) {
    write("caller.log", text);
    assert.throws(check, /Wrong caller timeout/);
  }
});

test("does not trust the receipt instead of hashing the actual files", (t) => {
  const { root, run, write, check } = fixture(t);
  for (const name of Object.keys(run.file_sha256)) {
    const path = join(root, name);
    const before = readFileSync(path);
    writeFileSync(path, Buffer.concat([before, Buffer.of(0)]));
    assert.throws(check, /SHA-256/);
    write(name, before);
    delete run.file_sha256[name];
    assert.throws(check, /SHA-256/);
    write(name, before);
  }
  write("caller-first.wav", wav(...Array(30).fill(700)));
  assert.throws(check, /SHA-256 for caller-first/);
});

test("requires verified cleanup and three distinct PBX correlation hashes", (t) => {
  const { write, check } = fixture(t);
  for (const key of Object.keys(peer)) {
    for (const bad of [undefined, "failed", hash(""), "0".repeat(64)]) {
      write("peer.json", JSON.stringify({ ...peer, [key]: bad }));
      assert.throws(check, /cleanup/);
    }
  }
  write(
    "peer.json",
    JSON.stringify({ ...peer, bridge_sha256: peer.external_media_sha256 }),
  );
  assert.throws(check, /cleanup/);
  write("peer.json", '{"cleanup":"failed",' + JSON.stringify(peer).slice(1));
  assert.throws(check, /Ambiguous/);
  write("peer.json", "{bad");
  assert.throws(check, /Invalid evidence JSON/);
});

test("rejects missing, inconsistent or nonzero capture counters", (t) => {
  const { root, write, check } = fixture(t);
  const log = readFileSync(join(root, "capture.log"), "utf8");
  for (const changed of [
    log.replace("on lo,", "on any,"),
    log.replace("0 packets dropped by kernel", ""),
    log.replace("0 packets dropped", "1 packet dropped"),
    log + "2 packets dropped by kernel\n",
    log + "0 packets dropped by kernel\n",
    log.replace("356 packets", "355 packets"),
  ]) {
    write("capture.log", changed);
    assert.throws(check, /capture counters|Capture count/);
  }
});

test("checks PCM16 mono framing and actual ingress even with a matching hash", (t) => {
  const { write, check } = fixture(t);
  const valid = wav(...Array(6).fill(450));
  const stereo = Buffer.from(valid);
  stereo.writeUInt16LE(2, 22);
  const rate = Buffer.from(valid);
  rate.writeUInt32LE(16000, 24);
  for (const bytes of [wav(), valid.subarray(0, -1), stereo, rate]) {
    write(ingress, bytes);
    assert.throws(check, /Invalid PBX ingress/);
  }
  for (const hz of [0, 550, 450]) {
    write(ingress, wav(...Array(5).fill(hz), 0));
    assert.throws(check, /Missing first caller WAV in PBX/);
  }
  for (const hz of [700, 950]) {
    write(ingress, wav(...Array(6).fill(450), hz));
    assert.throws(check, /second caller WAV|return marker/);
  }
});

test("rejects non-PCAP data, truncation, non-loopback or ambiguous flows", (t) => {
  const { root, write, capture, check } = fixture(t);
  const raw = readFileSync(join(root, pcap));
  for (const bytes of [
    Buffer.from("trace"),
    raw.subarray(0, -1),
    raw.subarray(0, 28),
  ]) {
    write(pcap, bytes);
    assert.throws(check, /PCAP/);
  }
  for (const change of [
    (p) => p.writeUInt32BE(0x7f000002, 42),
    (p) => p.writeUInt16BE(0x2000, 36),
    (p) => p.writeUInt16BE(16014, 52),
    (p) => p.writeUInt16BE(16001, 50),
  ]) {
    const rows = trace();
    change(rows[4]);
    capture(rows);
    assert.throws(check, /loopback UDP|Unexpected RTP/);
  }
});

test("ties SIP transaction, CSeq, Call-ID, SDP, direction and BYE response to this trace", (t) => {
  const { capture, check } = fixture(t);
  for (const change of [
    (rows) => rows.pop(),
    (rows) => rows.splice(3, 1),
    (rows) => rows[3].write("99 ACK", rows[3].indexOf("12 ACK")),
    (rows) => rows.at(-1).write("other", rows.at(-1).indexOf("synthetic")),
    (rows) => rows[0].write("bad", rows[0].indexOf("media-spike")),
    (rows) => rows[2].write("16021", rows[2].indexOf("16012")),
    (rows) => rows[2].writeUInt16BE(15061, 50),
  ]) {
    const rows = trace();
    change(rows);
    capture(rows);
    assert.throws(check, /SIP|RTP flow|PBX port/);
  }
});

test("rejects gaps, reorder, duplicate, timestamp, SSRC and codec drift in both directions", (t) => {
  const { capture, check } = fixture(t);
  for (const i of [12, 13]) {
    for (const change of [
      (rows) => rows.splice(i, 1),
      (rows) => rows[i].writeUInt16BE(65533, 60),
      (rows) => rows[i].writeUInt16BE(65532, 60),
      (rows) => rows[i].writeUInt32BE(1, 62),
      (rows) => rows[i].writeUInt32BE(0, 66),
      (rows) => rows[i].writeUInt8(8, 59),
    ]) {
      const rows = trace(true);
      change(rows);
      capture(rows);
      assert.throws(check, /RTP loss|PCMU/);
    }
  }
});

test("requires first markers on wire and rejects any second or return frame", (t) => {
  const { capture, check } = fixture(t);
  const silent = trace();
  for (const row of silent.slice(4, 34)) silence.copy(row, 70);
  capture(silent);
  assert.throws(check, /first caller WAV on wire/);
  for (const [position, hz] of [
    [80, 700],
    [80, 950],
    [81, 950],
    [81, 450],
    [81, 300],
  ]) {
    const rows = trace(true);
    payload(hz).copy(rows[position], 70);
    capture(rows);
    assert.throws(check, /second caller WAV|return marker|Return audio/);
  }
});

function expectRejected(invoke, reason) {
  const result = invoke();
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, reason);
}

// At 5010 ms the caller has sent 248 frames, through extended sequence
// 65530 + 247. The PBX reports on that stream, followed by its SDES chunk.
const rr = Buffer.from(
  "81c900070000002a0000002900000000000100f1000000000000000000000000" +
    "81ca00030000002a0103706278000000",
  "hex",
);
const sr = Buffer.from(
  "81c8000c0000002a83aa7e850000000000009c40000000c800007d00" +
    "0000002900000000000100f1000000000000000000000000" +
    "81ca00030000002a0103706278000000",
  "hex",
);

function withReport(data, { reverse = false, fromCaller = false } = {}) {
  const rows = trace(reverse);
  const ports = fromCaller ? [16001, 16013] : [16013, 16001];
  rows.splice(reverse ? 500 : 252, 0, packet(5010, ...ports, data));
  return rows;
}

// PJSUA2 2.17 builds one reception block even before receiving any RTP.
// These are synthetic caller packets for SSRC 41, not a hosted capture.
const callerSdes = "81ca0006000000290110506a54657374313233343536373839300000";
const callerBye = "81cb000100000029";
const callerRr = "81c9000700000029";
const emptyBlock = "00".repeat(24);
const initialRr = callerRr + emptyBlock + callerSdes;
// At 5010 ms the caller has sent 248 packets, 39680 octets.
const middleSr = "81c8000c0000002983aa7e8500000000000097e0000000f800009b00";
// At teardown the caller has sent 350 packets, 56000 octets. If present,
// silent reverse RTP from SSRC 42 has reached extended sequence 65879.
const finalSr = "81c8000c0000002983aa7e85000000000000d7a00000015e0000dac0";
const finalBlock = "0000002a0000000000010157000000000000000000000000";
const finalTail = finalBlock + callerSdes + callerBye;
const callerRtcp = (ms, hex) =>
  packet(ms, 16001, 16013, Buffer.from(hex, "hex"));

for (const reverse of [false, true]) {
  test(`accepts the empty PJSUA2 startup RR before ACK (silent return: ${reverse})`, (t) => {
    const { capture, invoke } = fixture(t);
    const rows = trace(reverse);
    rows.splice(3, 0, callerRtcp(45, initialRr));
    capture(rows);
    const result = invoke();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      JSON.parse(result.stdout).trace.pbx_to_caller.packets,
      reverse ? 350 : 0,
    );
  });
}

test("accepts an empty PJSUA2 SR block with no return RTP and checks its sender counts", (t) => {
  const { capture, invoke, check } = fixture(t);
  const data = Buffer.from(middleSr + emptyBlock + callerSdes, "hex");
  const seal = (report) => capture(withReport(report, { fromCaller: true }));
  seal(data);
  const result = invoke();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).captured_packets, 357);
  for (const n of [0, 249]) {
    const wrong = Buffer.from(data);
    wrong.writeUInt32BE(n, 20);
    wrong.writeUInt32BE(n * 160, 24);
    seal(wrong);
    assert.throws(check, /sender counts/);
  }
  // Before the first send the cached SR counters and TX count are both
  // zero, so the fixed caller emits RR, not a zero-count SR.
  const rows = trace();
  const beforeSend = Buffer.from(data);
  beforeSend.fill(0, 16, 28);
  rows.splice(3, 0, packet(45, 16001, 16013, beforeSend));
  capture(rows);
  assert.throws(check, /sender counts/);
});

test("limits the empty PJSUA2 block to a caller with no return RTP and validates every member", (t) => {
  const { capture, check } = fixture(t);
  const seal = (hex, reverse = false) =>
    capture(withReport(Buffer.from(hex, "hex"), { fromCaller: true, reverse }));
  seal("80c9000100000029" + callerSdes);
  assert.equal(check().trace.caller_to_pbx.packets, 350);
  seal(initialRr, true);
  assert.throws(check, /RTCP/);
  const rows = trace();
  rows.splice(
    3,
    0,
    packet(
      45,
      16013,
      16001,
      Buffer.from("81c900070000002a" + emptyBlock, "hex"),
    ),
  );
  capture(rows);
  assert.throws(check, /RTCP/);
  for (let i = 0; i < 24; i++) {
    const data = Buffer.from(initialRr, "hex");
    data[8 + i] = 1;
    seal(data.toString("hex"));
    assert.throws(check, /RTCP/);
  }
  for (const bad of [
    initialRr.replaceAll("00000029", "0000002b"),
    initialRr.replace("81ca000600000029", "81ca00060000002b"),
    initialRr.slice(0, -2),
    initialRr + "80cc000100000029",
  ]) {
    seal(bad);
    assert.throws(check, /RTCP/);
  }
});

test("accepts the PJSUA2 stop SR and destroy RR, each with SDES and BYE", (t) => {
  const { capture, invoke, run } = fixture(t);
  const rows = trace(true);
  rows.splice(
    -2,
    0,
    callerRtcp(7051, finalSr + finalTail),
    callerRtcp(7052, callerRr + finalTail),
  );
  capture(rows);
  assert.equal(
    run.file_sha256[pcap],
    "351ac7cb5fa043f9e623f0fe396b82870fbe20d6c71ff17ff6b24c72f9c59540",
  );
  const result = invoke();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).captured_packets, 708);
});

// The last two words of the reception block are LSR and DLSR, before SDES.
function referencing(report, lsr, delayMs) {
  const data = Buffer.from(report);
  const offset = data[1] === 200 ? 44 : 24;
  data.writeUInt32BE(lsr, offset);
  data.writeUInt32BE(Math.floor((delayMs * 65536) / 1000), offset + 4);
  return data;
}

const callerSenderReport = middleSr + emptyBlock + callerSdes;
for (const [reason, at, lsr, delayMs] of [
  ["missing caller SR", null, 0x7e850000, 10],
  ["future caller SR", 5011, 0x7e850000, 10],
  ["wrong LSR", 5000, 0x7e840000, 10],
  ["excessive DLSR", 5000, 0x7e850000, 60010],
  ["unmatched LSR even with zero delay", null, 0x7e850000, 0],
  ["delay without a corresponding SR", 5000, 0, 10],
]) {
  test(`rejects a PBX RR with ${reason} in a resealed PCAP`, (t) => {
    const { capture, invoke, run } = fixture(t);
    const rows = withReport(referencing(rr, lsr, delayMs));
    if (at !== null)
      rows.splice(at < 5010 ? 252 : 253, 0, callerRtcp(at, callerSenderReport));
    capture(rows);
    if (at === null && delayMs === 10)
      assert.equal(
        run.file_sha256[pcap],
        "799689d6e5e7b7357172f59bb879db30e7b5b4af6b17310881c7a5677c36b544",
      );
    expectRejected(invoke, /RTCP.*(LSR|SR reference)/);
  });
}

test("accepts a PBX RR referencing the prior empty-block caller SR across RTP wrap", (t) => {
  const { capture, invoke } = fixture(t);
  const rows = withReport(referencing(rr, 0x7e850000, 10));
  rows.splice(252, 0, callerRtcp(5000, callerSenderReport));
  capture(rows);
  const result = invoke();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).captured_packets, 358);
});

test("ties a PBX SR reception block to the caller SR, even with identical sender timestamps", (t) => {
  const { capture, invoke } = fixture(t);
  const rows = withReport(referencing(sr, 0x7e850000, 10), { reverse: true });
  // A previous PBX SR and the current SR both have that NTP timestamp.
  // Neither can stand in for an SR from the caller.
  rows.splice(500, 0, packet(5000, 16013, 16001, sr));
  capture(rows);
  expectRejected(invoke, /RTCP.*LSR/);
  const noBlock = middleSr.replace("81c8000c", "80c80006") + callerSdes;
  rows[500] = callerRtcp(5000, noBlock);
  capture(rows);
  const result = invoke();
  assert.equal(result.status, 0, result.stderr);
});

test("matches all 32 LSR bits and allows quantization and scheduling on the capture clock", (t) => {
  const { capture, check } = fixture(t);
  const data = Buffer.from(callerSenderReport, "hex");
  for (const lsr of [0xffffabcd, 0x00001234, 0]) {
    data.writeUInt32BE(lsr, 10);
    for (const delayMs of [0, 10, 11]) {
      const rows = withReport(referencing(rr, lsr, delayMs));
      rows.splice(252, 0, packet(5000, 16001, 16013, data));
      capture(rows);
      assert.equal(check().captured_packets, 358);
    }
    const rows = withReport(referencing(rr, lsr + 1, 10));
    rows.splice(252, 0, packet(5000, 16001, 16013, data));
    capture(rows);
    assert.throws(check, /RTCP.*LSR/);
  }
});

function closing(ms, delayMs, header = callerRr) {
  const report = Buffer.from(header + finalTail, "hex");
  return packet(ms, 16001, 16013, referencing(report, 0x7e850000, delayMs));
}

for (const header of [callerRr, finalSr]) {
  const type = header === callerRr ? "RR" : "SR";
  test(`requires the PBX SR referenced by the caller's closing ${type} and RR`, (t) => {
    const { capture, invoke, run } = fixture(t);
    const pbx = Buffer.from(sr);
    if (header === finalSr) {
      pbx.writeUInt32BE(248, 20);
      pbx.writeUInt32BE(39680, 24);
    }
    const rows = withReport(pbx, { reverse: true });
    rows.splice(-2, 0, closing(7051, 2041, header), closing(7052, 2042));
    capture(rows);
    const result = invoke();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).captured_packets, 709);
    rows.splice(500, 1);
    capture(rows);
    if (header === callerRr)
      assert.equal(
        run.file_sha256[pcap],
        "b9bc686caeff5964961053170183444e8521d22207ffe003ec30c83c7eaeae16",
      );
    expectRejected(invoke, /RTCP.*LSR/);
  });
}

test("bounds DLSR independently on both closing reports even if it increases", (t) => {
  const { capture, invoke } = fixture(t);
  for (const reports of [
    [closing(7051, 2041, finalSr), closing(7052, 62042)],
    [closing(7051, 62041, finalSr)],
  ]) {
    const rows = withReport(sr, { reverse: true });
    rows.splice(-2, 0, ...reports);
    capture(rows);
    expectRejected(invoke, /RTCP.*DLSR/);
  }
});

test("rejects a caller SR referencing a different or later PBX SR", (t) => {
  const { capture, invoke } = fixture(t);
  const pbx = Buffer.from(sr);
  pbx.writeUInt32BE(0x7e850001, 10);
  const rows = withReport(pbx, { reverse: true });
  rows.splice(-2, 0, closing(7051, 0, finalSr));
  capture(rows);
  expectRejected(invoke, /RTCP.*LSR/);
  rows.splice(-2, 0, packet(7052, 16013, 16001, sr));
  capture(rows);
  expectRejected(invoke, /RTCP.*LSR/);
});

test("allows only the delay since the same PBX SR to advance between PJSUA2 closing RRs", (t) => {
  const { capture, check } = fixture(t);
  const rows = withReport(sr, { reverse: true });
  rows.splice(-2, 0, closing(7051, 2041), closing(7052, 2042));
  capture(rows);
  assert.equal(check().trace.pbx_to_caller.packets, 350);
  for (const offset of [20, 24, 28]) {
    const wrong = closing(7052, 2042);
    wrong.writeUInt32BE(1, 58 + offset);
    rows[rows.length - 3] = wrong;
    capture(rows);
    assert.throws(check, /RTCP after BYE/);
  }
});

for (const reverse of [false, true]) {
  test(`checks PJSUA2 from libCreate through two BYEs and SIP cleanup (silent return: ${reverse})`, (t) => {
    const { capture, invoke, write, run } = fixture(t);
    const block = reverse ? finalBlock : emptyBlock;
    const tail = block + callerSdes + callerBye;
    const middle = reverse ? block.replace("00010157", "000100f1") : emptyBlock;
    const rows = withReport(
      Buffer.from(middleSr + middle + callerSdes, "hex"),
      { fromCaller: true, reverse },
    );
    rows.splice(3, 0, callerRtcp(45, initialRr), callerRtcp(46, initialRr));
    rows.splice(
      -2,
      0,
      callerRtcp(7051, finalSr + tail),
      callerRtcp(7052, callerRr + tail),
    );
    capture(rows);
    write("caller.log", caller + startup.join(""));
    const result = invoke();
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report.file_sha256, run.file_sha256);
    assert.equal(report.captured_packets, rows.length);
    assert.equal(report.trace.caller_to_pbx.packets, 350);
    assert.equal(report.trace.pbx_to_caller.packets, reverse ? 350 : 0);
    assert.deepEqual(report.pbx, peer);
    assert.equal(report.hosted, "not_run");
    assert.equal(report.live_d2_passes, 0);
  });
}

test("rejects conflicting or incomplete PJSUA2 teardown reports and RTCP after the second BYE", (t) => {
  const { capture, check } = fixture(t);
  const stop = finalSr + finalTail;
  const destroy = callerRr + finalTail;
  const seal = (...reports) => {
    const rows = trace(true);
    rows.splice(-2, 0, ...reports.map((hex, i) => callerRtcp(7051 + i, hex)));
    capture(rows);
  };
  for (const bad of [
    callerBye,
    callerRr + finalBlock,
    destroy.slice(0, -callerBye.length),
    callerRr + finalBlock + callerBye,
    destroy.replace("00000029", "0000002b"),
    destroy.replace("0000002a", "0000002b"),
    destroy.replace("00010157", "00010156"),
    destroy.replace("0000002a00000000", "0000002a00000001"),
    destroy.replace("506a54", "506a55"),
    destroy.slice(0, -2) + "2b",
    destroy + callerBye,
    destroy + "ff",
    stop.replace("0000015e0000dac0", "0000015f0000db60"),
    stop,
  ]) {
    seal(stop, bad);
    assert.throws(check, /RTCP/);
  }
  for (const bad of [
    [callerBye, destroy],
    [stop + destroy],
    [stop, destroy, destroy],
    [stop.replace("0000015e0000dac0", "0000015d0000da20"), destroy],
  ]) {
    seal(...bad);
    assert.throws(check, /RTCP/);
  }
});

test("keeps RTP closed after either PJSUA2 BYE and forbids repeated PBX BYEs", (t) => {
  const { capture, check } = fixture(t);
  const end = callerRr + finalTail;
  for (const count of [1, 2]) {
    const rows = trace(true);
    rows.splice(-2, 0, ...Array(count).fill(callerRtcp(7051, end)), rtp(350));
    capture(rows);
    assert.throws(check, /RTP after RTCP BYE/);
  }
  const rows = trace(true);
  const pbxEnd = Buffer.concat([rr, Buffer.from("81cb00010000002a", "hex")]);
  rows.splice(
    -2,
    0,
    packet(7051, 16013, 16001, pbxEnd),
    packet(7052, 16013, 16001, pbxEnd),
  );
  capture(rows);
  assert.throws(check, /RTCP/);
});

test("accepts the PBX zero-loss RTCP report across caller sequence wrap", (t) => {
  const { capture, invoke } = fixture(t);
  capture(withReport(rr));
  const result = invoke();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).captured_packets, 357);
});

test("rejects RTCP reception loss despite a continuous capture and zero kernel drops", (t) => {
  const { capture, invoke } = fixture(t);
  const lost = Buffer.from(rr);
  lost.writeUInt32BE(0x01000001, 12);
  capture(withReport(lost));
  expectRejected(invoke, /RTCP.*loss/);
});

test("rejects an RTCP sender report of 200 PBX packets with no return RTP", (t) => {
  const { capture, invoke } = fixture(t);
  capture(withReport(sr));
  expectRejected(invoke, /RTCP.*sender counts/);
});

test("checks RTCP sender counts and reception blocks in both directions with silent return", (t) => {
  const { capture, check } = fixture(t);
  for (const fromCaller of [false, true]) {
    const report = Buffer.from(sr);
    if (fromCaller) {
      report.writeUInt32BE(41, 4);
      report.writeUInt32BE(42, 28);
      report.writeUInt32BE(41, 56);
    }
    const seal = (bytes) =>
      capture(withReport(bytes, { reverse: true, fromCaller }));
    seal(report);
    assert.equal(check().trace.pbx_to_caller.packets, 350);
    for (const [offset, value, error] of [
      [4, 99, /RTCP SSRC/],
      [24, 31999, /sender counts/],
      [28, 99, /report source/],
      [32, 1, /RTCP.*loss/],
      [32, 0x01000000, /RTCP.*loss/],
      [32, 0x00ffffff, /RTCP.*loss/],
      [36, 65529, /extended sequence/],
      [36, 65778, /extended sequence/],
    ]) {
      const bad = Buffer.from(report);
      bad.writeUInt32BE(value, offset);
      seal(bad);
      assert.throws(check, error);
    }
    const future = Buffer.from(report);
    future.writeUInt32BE(249, 20);
    future.writeUInt32BE(249 * 160, 24);
    seal(future);
    assert.throws(check, /sender counts/);
  }
});

test("ties RTCP to the observed media and rejects regressing reports or RTP after BYE", (t) => {
  const { capture, check } = fixture(t);
  capture(withReport(rr, { fromCaller: true }));
  assert.throws(check, /report source/);
  const stranger = Buffer.from(rr.subarray(0, 32));
  stranger.writeUInt32BE(99, 4);
  capture(withReport(stranger, { reverse: true }));
  assert.throws(check, /RTCP SSRC differs from RTP/);
  for (const offset of [20, 36]) {
    const rows = withReport(sr, { reverse: true });
    const earlier = Buffer.from(sr);
    earlier.writeUInt32BE(earlier.readUInt32BE(offset) - 1, offset);
    if (offset === 20) earlier.writeUInt32BE(199 * 160, 24);
    rows.splice(501, 0, packet(5011, 16013, 16001, earlier));
    capture(rows);
    assert.throws(check, /sender counts|extended sequence/);
  }
  const bye = Buffer.from("81cb00010000002a", "hex");
  capture(withReport(Buffer.concat([rr, bye])));
  assert.equal(check().trace.pbx_to_caller.packets, 0);
  capture(withReport(bye, { reverse: true }));
  assert.throws(check, /RTP after RTCP BYE/);
});

test("checks every RTCP compound member and rejects unreadable or conflicting data", (t) => {
  const { capture, check } = fixture(t);
  const lost = Buffer.from(rr);
  lost.writeUInt32BE(1, 12);
  capture(withReport(Buffer.concat([rr, lost])));
  assert.throws(check, /RTCP.*loss/);
  for (const invalid of [
    rr.subarray(0, 8),
    rr.subarray(0, -1),
    Buffer.concat([rr, Buffer.of(0)]),
    Buffer.concat([rr, Buffer.from("80cc00010000002a", "hex")]),
  ]) {
    capture(withReport(invalid));
    assert.throws(check, /RTCP/);
  }
  for (const [offset, value] of [
    [0, 0xa1], // padding
    [0, 0x80], // hidden report block
    [0, 0x82], // missing block
    [3, 0], // invalid length
    [32, 1], // SDES version
    [39, 41], // SDES SSRC
    [41, 50], // truncated SDES item
  ]) {
    const bad = Buffer.from(rr);
    bad[offset] = value;
    capture(withReport(bad));
    assert.throws(check, /RTCP/);
  }
});

for (const hz of [700, 950]) {
  test(`rejects clipped ${hz} Hz on caller RTP alone after rehashing the PCAP`, (t) => {
    const { capture, invoke } = fixture(t);
    const rows = trace();
    for (const row of rows.slice(34, 64)) {
      payload(hz).copy(row, 70);
      row[70] = 0x80; // PCMU decodes to +32124
    }
    capture(rows);
    expectRejected(invoke, /Clipped/);
  });

  test(`rejects clipped ${hz} Hz in ingress alone after rehashing the WAV`, (t) => {
    const { write, invoke } = fixture(t);
    const bytes = wav(...Array(30).fill(450), ...Array(30).fill(hz));
    for (let i = 30; i < 60; i++) bytes.writeInt16LE(32124, 44 + 320 * i);
    write(ingress, bytes);
    expectRejected(invoke, /Clipped/);
  });
}

// Mix before PCMU encoding. Neither of the equal-strength tones dominates
// the frame, and both are well below clipping even when added together.
const interrupt = tone(700);
const mixed = tone(950).map((value, i) => value + interrupt[i]);
for (const side of ["caller RTP", "ingress", "both"]) {
  test(`rejects mixed 700 and 950 Hz on ${side} with matching hashes`, (t) => {
    const { capture, write, invoke } = fixture(t);
    if (side !== "ingress") {
      const rows = trace();
      for (const row of rows.slice(34, 64)) payload(mixed).copy(row, 70);
      capture(rows);
    }
    if (side !== "caller RTP") {
      write(
        ingress,
        wav(
          ...Array(30).fill(450),
          ...Array(30).fill(mixed),
          ...Array(290).fill(0),
        ),
      );
    }
    expectRejected(invoke, /second caller WAV|return marker/);
  });
}

for (const hz of [700, 950]) {
  test(`rejects a quieter ${hz} Hz marker mixed into dominant 450 Hz`, (t) => {
    const { capture, write, invoke } = fixture(t);
    const quieter = tone(hz);
    const frame = tone(450).map(
      (value, i) => value + Math.round(quieter[i] / 10),
    );
    const rows = trace();
    payload(frame).copy(rows[4], 70);
    capture(rows);
    expectRejected(invoke, /second caller WAV|return marker/);
    capture(trace());
    write(ingress, wav(...Array(6).fill(450), frame));
    expectRejected(invoke, /second caller WAV|return marker/);
  });
}

// #3850 collect_media receives whole PCMU frames, but the 30-frame clip
// need not start on a packet boundary. Mix before encoding and derive the
// synthetic peer's WAV from the wire bytes, including both partial frames.
function shiftedClip(fx, side, offset, markerStart, hz = 700) {
  const data = Array(350 * 160).fill(0);
  const clip = tone(450);
  for (let i = 0; i < 30 * 160; i++) data[offset + i] = clip[i % 160];
  if (markerStart !== undefined) {
    tone(hz).forEach((value, i) => {
      // Python round(y / 10) rounds ties to the even integer.
      const scaled = value / 10;
      data[markerStart + i] +=
        Math.abs(scaled % 1) === 0.5
          ? 2 * Math.round(scaled / 2)
          : Math.round(scaled);
    });
  }
  const wire = payload(data);
  if (side !== "ingress") {
    const rows = trace();
    for (let i = 0; i < 350; i++)
      wire.copy(rows[4 + i], 70, i * 160, (i + 1) * 160);
    fx.capture(rows);
  }
  if (side !== "caller RTP") {
    const decoded = Array.from(wire, (byte) => {
      const exponent = 7 - ((byte >> 4) & 7);
      const magnitude = (132 + 8 * (15 - (byte & 15))) * 2 ** exponent - 132;
      return byte >= 128 ? magnitude : -magnitude;
    });
    fx.write(ingress, wav(decoded));
  }
}

for (const side of ["caller RTP", "ingress", "both"]) {
  test(`accepts a clean 48-sample offset on ${side} with matching hashes`, (t) => {
    const fx = fixture(t);
    shiftedClip(fx, side, 48);
    if (side !== "caller RTP")
      assert.equal(
        fx.run.file_sha256[ingress],
        "d0545d9f589b0ffffc652b1699156c83ac26f2769f32c1517bb63443345b0bd1",
      );
    const result = fx.invoke();
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ingress_first_markers, side === "caller RTP" ? 6 : 29);
    assert.equal(
      report.trace.caller_to_pbx.first,
      side === "ingress" ? 30 : 29,
    );
  });

  test(`rejects 700 Hz at the trailing edge of a 21-sample offset on ${side}`, (t) => {
    const fx = fixture(t);
    shiftedClip(fx, side, 21, 30 * 160);
    if (side !== "caller RTP")
      assert.equal(
        fx.run.file_sha256[ingress],
        "8fadcfd539cd83a33ec9a664eb6c206ccce052159af1858cf41f97aabfb3dfac",
      );
    expectRejected(fx.invoke, /second caller WAV/);
  });
}

test("keeps clean first-marker counts across sample offsets and a whole frame of silence", (t) => {
  const fx = fixture(t);
  for (const [offset, expected] of [
    [0, 30],
    [16, 30],
    [21, 30],
    [80, 29],
    [160, 30],
  ]) {
    shiftedClip(fx, "both", offset);
    const report = fx.check();
    assert.equal(report.ingress_first_markers, expected);
    assert.equal(report.trace.caller_to_pbx.first, expected);
  }
});

for (const side of ["caller RTP", "ingress"]) {
  test(`checks both edges and adjacent frames for single-frame overlays on ${side}`, (t) => {
    const fx = fixture(t);
    for (const hz of [700, 950]) {
      for (const frame of [0, 29, 30, 31]) {
        shiftedClip(fx, side, 21, frame * 160, hz);
        assert.throws(
          fx.check,
          hz === 700 ? /second caller WAV/ : /return marker/,
        );
      }
    }
  });

  test(`rejects a quiet 20 ms marker straddling two frames on ${side}`, (t) => {
    const fx = fixture(t);
    for (const hz of [700, 950]) {
      for (const offset of [70, 80, 90]) {
        // A full tone beginning immediately after the shifted first clip.
        shiftedClip(fx, side, offset, 30 * 160 + offset, hz);
        assert.throws(
          fx.check,
          hz === 700 ? /second caller WAV/ : /return marker/,
        );
      }
    }
  });

  test(`keeps low-level 700 + 950 Hz above the forbidden threshold on ${side}`, (t) => {
    const fx = fixture(t);
    const quiet = mixed.map((sample) => Math.round(sample * 0.06));
    if (side === "caller RTP") {
      const rows = trace();
      payload(quiet).copy(rows[34], 70);
      fx.capture(rows);
    } else {
      fx.write(ingress, wav(...Array(6).fill(450), quiet));
    }
    assert.throws(fx.check, /second caller WAV|return marker/);
  });
}

test("checks both clipping limits even on the last sample after valid first markers", (t) => {
  const { write, capture, check } = fixture(t);
  const bytes = wav(...Array(6).fill(450), 0);
  for (const sign of [1, -1]) {
    bytes.writeInt16LE(sign * 31999, bytes.length - 2);
    write(ingress, bytes);
    assert.equal(check().ingress_first_markers, 6);
    bytes.writeInt16LE(sign * 32000, bytes.length - 2);
    write(ingress, bytes);
    assert.throws(check, /Clipped/);
  }
  write(ingress, wav(...Array(6).fill(450)));
  const rows = trace();
  const last = rows.at(-3);
  last[last.length - 1] = 0x00; // PCMU decodes to -32124
  capture(rows);
  assert.throws(check, /Clipped/);
});

test("refuses a short capture with a plausible log, clean teardown and valid first clip", (t) => {
  const { capture, check } = fixture(t);
  const rows = trace();
  rows.splice(34, 320);
  capture(rows);
  assert.throws(check, /Incomplete duplex wait/);
  rows.splice(-2, 2, sip(800, "BYE"), sip(820, "BYE", "200 OK"));
  capture(rows);
  assert.throws(check, /Incomplete duplex wait/);
});

function delay(rows, start, seconds) {
  for (const row of rows.slice(start))
    row.writeUInt32LE(row.readUInt32LE(0) + seconds, 0);
}

for (const [stage, start, seconds, reason] of [
  ["answer", 2, 10, /answer/],
  ["answer", 2, 30, /caller timeout/],
  ["ACK", 3, 2, /ACK/],
  ["media", -2, 2, /duplex wait/],
  ["cleanup", -1, 3, /cleanup/],
  ["cleanup", -1, 60, /caller timeout/],
]) {
  test(`rejects an extra ${seconds}s before ${stage} completion with a valid timeout log`, (t) => {
    const { capture, invoke } = fixture(t);
    const rows = trace();
    delay(rows, start, seconds);
    capture(rows);
    expectRejected(invoke, reason);
  });
}

test("rejects RTCP beyond each process timeout even after normal SIP teardown", (t) => {
  const { capture, invoke } = fixture(t);
  for (const [ms, src, dst, ssrc] of [
    [24000, 16001, 16013, 41],
    [33000, 16013, 16001, 42],
  ]) {
    const bye = Buffer.of(0x81, 203, 0, 1, 0, 0, 0, ssrc);
    capture([...trace(), packet(ms, src, dst, bye)]);
    expectRejected(invoke, /RTCP.*timeout/);
  }
});

test("allows delayed answer, event scheduling and cleanup on a nonzero PCAP clock", (t) => {
  const { capture, invoke } = fixture(t);
  const rows = trace();
  delay(rows, 2, 7);
  rows.splice(-2, 2, sip(14250, "BYE"), sip(16050, "BYE", "200 OK"));
  delay(rows, 0, 1700000000);
  capture(rows);
  const result = invoke();
  assert.equal(result.status, 0, result.stderr);
  const start = 1700000000 * 1e6;
  assert.deepEqual(JSON.parse(result.stdout).trace.sip_times_us, {
    invite: start,
    answer: start + 7040000,
    ack: start + 7050000,
    bye: start + 14250000,
    byeOk: start + 16050000,
  });
});

test("keeps the seven-second minimum and bounds media and cleanup scheduling slack", (t) => {
  const { capture, check } = fixture(t);
  const rows = trace();
  for (const [bye, end, reason] of [
    [7049, 7080, /Incomplete duplex wait/],
    [7050, 7080],
    [7550, 10050],
    [7551, 10050, /Excessive duplex wait/],
    [7550, 10051, /cleanup/],
  ]) {
    rows.splice(-2, 2, sip(bye, "BYE"), sip(end, "BYE", "200 OK"));
    capture(rows);
    if (reason) assert.throws(check, reason);
    else assert.equal(check().trace.caller_to_pbx.packets, 350);
  }
});

test("the command uses the same verifier and fails closed without leaking file content", (t) => {
  const { invoke, run, check, write } = fixture(t);
  const ok = invoke();
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), check());
  const conflict = invoke(
    '{"caller_status":124,' + JSON.stringify(run).slice(1),
  );
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /Ambiguous/);
  write("caller.log", caller + "private-test-data");
  const failed = invoke();
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  assert.match(failed.stderr, /Wrong caller timeout/);
  assert.doesNotMatch(
    failed.stderr,
    /private-test-data|synthetic-dialog|no-return-/,
  );
});
