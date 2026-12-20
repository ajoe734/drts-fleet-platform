import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  artifactRef,
  digestBytes,
  manifestBytes,
} from "../evidence/format.mjs";
import {
  encodeWavPcm16,
  pcm16LeToUlaw,
  ulawToPcm16Le,
} from "../sip-to-llm-sim/audio-synth.mjs";
import { verifyMediaReceipt } from "./media-receipt.mjs";

const identity = {
  candidateSha: "a".repeat(40),
  checkoutSha: "a".repeat(40),
  workflowRunId: "2345",
  workflowRunAttempt: "2",
};
const ref = (bytes) => artifactRef(digestBytes(bytes));
function tone(hz) {
  const pcm = Buffer.alloc(320);
  for (let i = 0; i < 160; i++)
    pcm.writeInt16LE(
      Math.round(10000 * Math.sin((2 * Math.PI * hz * i) / 8000)),
      i * 2,
    );
  return pcm;
}
const first = pcm16LeToUlaw(tone(450));
const returned = pcm16LeToUlaw(tone(950));
const silence = pcm16LeToUlaw(tone(0));

// Synthetic classic PCAP, matching sip-ua-preflight/no-return-evidence.test.mjs.
// These records are only bytes on disk. No SIP or RTP transport is involved.
function datagram(ms, src, dst, data) {
  const record = Buffer.alloc(58 + data.length);
  record.writeUInt32LE(Math.floor(ms / 1000));
  record.writeUInt32LE((ms % 1000) * 1000, 4);
  for (const at of [8, 12]) record.writeUInt32LE(record.length - 16, at);
  record.writeUInt16BE(0x0800, 28);
  record[30] = 0x45;
  record.writeUInt16BE(record.length - 30, 32);
  record[38] = 64;
  record[39] = 17;
  for (const at of [42, 46]) record.writeUInt32BE(0x7f000001, at);
  record.writeUInt16BE(src, 50);
  record.writeUInt16BE(dst, 52);
  record.writeUInt16BE(record.length - 50, 54);
  record.set(data, 58);
  return record;
}

function signal(ms, method, answer = false) {
  const start = answer
    ? "SIP/2.0 200 OK"
    : method + " sip:media-spike@127.0.0.1:15060 SIP/2.0";
  const sdp =
    method === "INVITE"
      ? "m=audio " + (answer ? 16012 : 16000) + " RTP/AVP 0\r\n"
      : "";
  const data = [
    start,
    "Call-ID: private-synthetic",
    "CSeq: " + (method === "BYE" ? 2 : 1) + " " + method,
    "",
    sdp,
  ].join("\r\n");
  return datagram(
    ms,
    answer ? 15060 : 15061,
    answer ? 15061 : 15060,
    Buffer.from(data),
  );
}

function disabledTrace(reverse) {
  const records = [
    signal(0, "INVITE"),
    signal(40, "INVITE", true),
    signal(50, "ACK"),
  ];
  for (let i = 0; i < 350; i++) {
    const data = Buffer.alloc(172);
    data[0] = 0x80;
    data.writeUInt16BE(i, 2);
    data.writeUInt32BE(i * 160, 4);
    data.writeUInt32BE(41, 8);
    data.set(i < 30 ? first : silence, 12);
    records.push(datagram(60 + i * 20, 16000, 16012, data));
    if (i === 0 && reverse) {
      data.writeUInt32BE(42, 8);
      data.set(reverse, 12);
      records.push(datagram(61, 16012, 16000, data));
    }
  }
  records.push(signal(7060, "BYE"), signal(7080, "BYE", true));
  const header = Buffer.from(
    "d4c3b2a10200040000000000000000000000040001000000",
    "hex",
  );
  return {
    "sip-rtp.pcap": Buffer.concat([header, ...records]),
    "capture.log":
      "tcpdump: listening on lo, link-type EN10MB\n" +
      records.length +
      " packets captured\n0 packets dropped by kernel\n",
  };
}

function fixture(t, reverse) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "media-receipt-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const runner = {
    candidate_sha: identity.candidateSha,
    ua_version: "2.17",
    pbx_package_sha256:
      "77a9f65f480c41d05183e7b51cb77bfdb9313c67712ce746161cbbf42964baa7",
    pbx_package_manifest_sha256:
      "38b941471bc23900be82f14260be7a832360c8ea822aad417d6a07eb173dbdbb",
    timerfd_sha256:
      "6f23b7da49173766de39cfb99009ea89a4f59ba22091501624fef0b0b4d2ada9",
    mode: "no-return",
    peer_options: ["--no-return"],
    caller_status: 1,
    peer_status: 0,
    capture_status: 0,
    file_sha256: {},
  };
  const wav = (hz, count) =>
    encodeWavPcm16(Buffer.concat(Array(count).fill(tone(hz))));
  const files = {
    ...disabledTrace(reverse),
    "caller.log": "duplex media: timeout\n",
    "peer.log": "",
    "peer.ready": "",
    "peer.json": JSON.stringify({
      cleanup: "verified",
      pbx_channel_sha256: digestBytes("channel"),
      bridge_sha256: digestBytes("bridge"),
      external_media_sha256: digestBytes("media"),
    }),
    "caller-first.wav": wav(450, 30),
    "caller-interrupt.wav": wav(700, 30),
    "pbx-ingress.wav": wav(450, 6),
  };
  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(join(directory, name), bytes);
    runner.file_sha256[name] = digestBytes(bytes);
  }
  const packets = [first, returned].map((payload, i) => ({
    direction: i ? "callee" : "caller",
    ssrc: i + 1,
    payloadType: 0,
    sequenceNumber: 1,
    timestamp: 0,
    arrivalMs: i * 20,
    payload: [...payload],
  }));
  const control = {
    ...identity,
    returnAudio: {
      callerWav: ref(encodeWavPcm16(ulawToPcm16Le(first))),
      calleeWav: ref(encodeWavPcm16(ulawToPcm16Le(returned))),
    },
    noReturn: { directory, runner },
  };
  const receipts = ["returnAudio", "noReturn"].map((kind) => ({
    kind,
    conclusion: "success",
  }));
  // Re-pin changed inputs to test semantics separately from byte integrity.
  function seal(index, changes = {}) {
    const row = receipts[index];
    const body = index === 0 ? { packets } : { runner };
    row.bytes = manifestBytes({
      ...identity,
      kind: row.kind,
      ...body,
      ...changes,
    });
    control[row.kind].artifact = ref(row.bytes);
  }
  seal(0);
  seal(1);
  const verify = () => verifyMediaReceipt(control, receipts);
  return { control, receipts, packets, seal, verify };
}

function expectPair(result, positive, negative) {
  assert.equal(result.profile, "media_only_deterministic");
  assert.equal(result.livePasses, 0);
  assert.equal(result.liveAuthorized, false);
  assert.equal(result.returnAudio.status, positive);
  assert.equal(result.noReturn.status, negative);
  assert.equal(
    result.mediaPassed,
    positive === "passed" && negative === "passed",
  );
  assert.doesNotMatch(
    JSON.stringify(result),
    /private-synthetic|media-receipt-|caller.log|payload|runner/,
  );
}

test("verified duplex audio and suppressed return give only offline media credit", (t) => {
  const { control, receipts, verify } = fixture(t);
  const result = verify();
  expectPair(result, "passed", "passed");
  assert.deepEqual(result, {
    ...identity,
    profile: "media_only_deterministic",
    liveAuthorized: false,
    livePasses: 0,
    mediaPassed: true,
    returnAudio: {
      status: "passed",
      artifactSha256: control.returnAudio.artifact.sha256,
    },
    noReturn: {
      status: "passed",
      artifactSha256: control.noReturn.artifact.sha256,
    },
  });
  receipts.reverse();
  receipts[0].bytes = new Uint8Array(receipts[0].bytes);
  assert.deepEqual(verify(), result);
});

test("a digitally silent reverse frame also satisfies the no-return contract", (t) => {
  expectPair(fixture(t, silence).verify(), "passed", "passed");
});

test("actual return in a rehashed disabled PCAP defeats the timeout log", (t) => {
  expectPair(fixture(t, returned).verify(), "passed", "failed");
});
