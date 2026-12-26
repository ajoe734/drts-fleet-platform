import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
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
import { verifyCandidateReceipts } from "./candidate-receipts.mjs";
import { buildOfflinePlan, discoverOfflineFiles } from "./discovery.mjs";
import { verifyMediaReceipt } from "./media-receipt.mjs";
import {
  encodeOfflineReceipt,
  verifyOfflineReceipt,
} from "./offline-receipt.mjs";
import {
  collectNodeTestIdentities,
  collectVitestTestIdentities,
} from "./offline-results.mjs";
import { verifyPostgisReceipt } from "./postgis-receipt.mjs";

const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
after(() => {
  mock.restoreAll();
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
});

const candidateSha = "a".repeat(40);
const otherSha = "b".repeat(40);
const thirdSha = "c".repeat(40);
const leadingZeroSha = "0".repeat(39) + "a";
const zeroSha = "0".repeat(40);
const componentFields = ["workerSha", "apiSha", "schemaSha"];
const mediaRevisionFields = ["candidateSha", "checkoutSha", ...componentFields];
const postgisSourceRevisionFields = [
  "prHeadSha",
  "checkoutSha",
  ...componentFields,
];
const malformedValues = [
  undefined,
  null,
  "",
  " ",
  "A".repeat(40),
  "a".repeat(39),
  "a".repeat(41),
  "g".repeat(40),
  "c".repeat(64),
  `sha256:${"a".repeat(64)}`,
  123,
  {},
];
const ref = (bytes) => artifactRef(digestBytes(bytes));
const receiptSha256 =
  "439c9dd71e5f35aaa05d6c9e7f6adec5d4b40474cb543fd46746968188edc3d5";

function tone(hz) {
  const pcm = Buffer.alloc(320);
  for (let i = 0; i < 160; i++) {
    pcm.writeInt16LE(
      Math.round(10000 * Math.sin((2 * Math.PI * hz * i) / 8000)),
      i * 2,
    );
  }
  return pcm;
}
const first = pcm16LeToUlaw(tone(450));
const returned = pcm16LeToUlaw(tone(950));
const silence = pcm16LeToUlaw(tone(0));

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
    : `${method} sip:media-spike@127.0.0.1:15060 SIP/2.0`;
  const sdp =
    method === "INVITE"
      ? `m=audio ${answer ? 16012 : 16000} RTP/AVP 0\r\n`
      : "";
  const data = [
    start,
    "Call-ID: private-synthetic",
    `CSeq: ${method === "BYE" ? 2 : 1} ${method}`,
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

function mediaIdentity(sha = candidateSha, overrides = {}) {
  return {
    candidateSha: sha,
    checkoutSha: sha,
    workerSha: sha,
    apiSha: sha,
    schemaSha: sha,
    workflowRunId: "2345",
    workflowRunAttempt: "2",
    ...overrides,
  };
}

function mediaFixture(t, { sha = candidateSha, reverse } = {}) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "media-receipt-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const identity = mediaIdentity(sha);
  const runner = {
    candidate_sha: sha,
    ua_version: "2.17",
    pbx_package_sha256:
      "af58d3a6495c52f5813d5ce3239bc6f3d7f96c76540bdbe08ce6f3e35f760d50",
    pbx_package_manifest_sha256:
      "3826ccaffac334748d5b4fee3b3b3cbbef274ab9512118e5b3c49afe937803c0",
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
  return { identity, control, receipts, packets, seal };
}

function postgisJson({
  sha = candidateSha,
  workflowRunId = "123",
  workflowRunAttempt = "1",
  migrationSha256 = "c".repeat(64),
  postgres = "16.13",
  postgis = "3.4.4",
  migrationCount = 2,
  receiptHash = receiptSha256,
} = {}) {
  return (
    JSON.stringify(
      {
        sourceSha: sha,
        workflowRunId,
        workflowRunAttempt,
        job: "voice-audio-d1",
        passed: 1,
        receiptSha256: receiptHash,
        schema: { postgres, postgis, migrationCount, migrationSha256 },
      },
      null,
      2,
    ) + "\n"
  );
}

function postgisFixture({
  sha = candidateSha,
  workflowRunId = "123",
  workflowRunAttempt = "1",
  artifactId = "456",
  migrationSha256 = "c".repeat(64),
} = {}) {
  const bytes = Buffer.from(
    postgisJson({ sha, workflowRunId, workflowRunAttempt, migrationSha256 }),
  );
  const schema = {
    postgres: "16.13",
    postgis: "3.4.4",
    migrationCount: 2,
    migrationSha256,
  };
  const control = {
    candidateSha: sha,
    checkoutSha: sha,
    workerSha: sha,
    apiSha: sha,
    schemaSha: sha,
    workflowRunId,
    workflowRunAttempt,
    artifactId,
    artifact: ref(bytes),
    receiptSha256,
    schema,
  };
  const job = {
    workflowRunId,
    workflowRunAttempt,
    job: "voice-audio-d1",
    conclusion: "success",
  };
  const file = { name: "voice-audio-d1.json", bytes };
  const upload = {
    id: artifactId,
    name: `voice-audio-d1-${sha}-${workflowRunId}-${workflowRunAttempt}`,
    expired: false,
    files: [file],
  };
  const source = {
    workflowRunId,
    workflowRunAttempt,
    event: "pull_request",
    workflow: ".github/workflows/ci.yml",
    prHeadSha: sha,
    checkoutSha: sha,
    workerSha: sha,
    apiSha: sha,
    schemaSha: sha,
    conclusion: "success",
    jobs: [job],
    artifacts: [upload],
  };
  return { control, source, job, upload, file, bytes };
}

function stagePostgis(input, text) {
  input.file.bytes = Buffer.from(text);
  input.control.artifact = ref(input.file.bytes);
}

function expectMediaDenied(result, positiveReason, negativeReason) {
  assert.equal(result.profile, "media_only_deterministic");
  assert.equal(result.liveAuthorized, false);
  assert.equal(result.livePasses, 0);
  assert.equal(result.mediaPassed, false);
  assert.equal(result.returnAudio.status, "failed");
  assert.equal(result.noReturn.status, "failed");
  if (positiveReason) assert.equal(result.returnAudio.reason, positiveReason);
  if (negativeReason) assert.equal(result.noReturn.reason, negativeReason);
  assert.doesNotMatch(
    JSON.stringify(result),
    /private-synthetic|media-receipt-|caller.log|payload|runner/,
  );
}

function expectPostgisDenied(result, path, reason) {
  assert.equal(result.profile, "D1_real_db");
  assert.equal(result.realDbPassed, false);
  assert.equal(result.passed, 0);
  assert.ok(result.path && result.reason);
  if (path) assert.equal(result.path, path);
  if (reason) assert.equal(result.reason, reason);
}

test("same-candidate full 5-SHA provenance passes both media and PostGIS diagnostics", (t) => {
  for (const sha of [candidateSha, leadingZeroSha]) {
    const media = mediaFixture(t, { sha });
    for (const row of media.receipts) {
      const parsed = JSON.parse(row.bytes.toString("utf8"));
      for (const field of mediaRevisionFields) {
        assert.equal(parsed[field], sha);
      }
    }
    const mediaResult = verifyMediaReceipt(media.control, media.receipts);
    assert.deepEqual(mediaResult, {
      ...media.identity,
      profile: "media_only_deterministic",
      liveAuthorized: false,
      livePasses: 0,
      mediaPassed: true,
      returnAudio: {
        status: "passed",
        artifactSha256: media.control.returnAudio.artifact.sha256,
      },
      noReturn: {
        status: "passed",
        artifactSha256: media.control.noReturn.artifact.sha256,
      },
    });
    assert.doesNotMatch(
      JSON.stringify(mediaResult),
      /private-synthetic|media-receipt-|caller.log|payload|runner/,
    );

    const migrationSha256 = "c".repeat(64);
    const pg = postgisFixture({ sha, migrationSha256 });
    const artifactDoc = JSON.parse(pg.bytes.toString("utf8"));
    assert.equal(artifactDoc.sourceSha, sha);
    assert.equal(Object.hasOwn(artifactDoc, "workerSha"), false);
    assert.equal(Object.hasOwn(artifactDoc, "apiSha"), false);
    assert.equal(Object.hasOwn(artifactDoc, "schemaSha"), false);
    assert.equal(artifactDoc.schema.migrationSha256, migrationSha256);

    const pgResult = verifyPostgisReceipt(pg.control, pg.source);
    assert.deepEqual(pgResult, {
      profile: "D1_real_db",
      realDbPassed: true,
      passed: 1,
      candidateSha: sha,
      checkoutSha: sha,
      workerSha: sha,
      apiSha: sha,
      schemaSha: sha,
      workflowRunId: "123",
      workflowRunAttempt: "1",
      artifactId: "456",
      artifactSha256: digestBytes(pg.bytes),
      receiptSha256,
      schema: pg.control.schema,
    });
  }
});

test("legacy missing component SHAs, malformed values, migrationSha256-as-schemaSha and nested wrappers fail closed", (t) => {
  // Media: legacy 4-field control (missing workerSha/apiSha/schemaSha)
  const media = mediaFixture(t);
  const legacyControl = { ...media.control };
  for (const field of componentFields) delete legacyControl[field];
  expectMediaDenied(
    verifyMediaReceipt(legacyControl, media.receipts),
    "invalid_format",
    "invalid_format",
  );
  expectMediaDenied(
    verifyMediaReceipt(legacyControl, []),
    "invalid_format",
    "invalid_format",
  );
  expectMediaDenied(
    verifyMediaReceipt(legacyControl, [
      { kind: "returnAudio", conclusion: "skipped" },
      { kind: "noReturn", conclusion: "skipped" },
    ]),
    "invalid_format",
    "invalid_format",
  );
  // Nested componentRevisions wrapper rejected
  expectMediaDenied(
    verifyMediaReceipt(
      {
        ...media.control,
        componentRevisions: {
          workerSha: candidateSha,
          apiSha: candidateSha,
          schemaSha: candidateSha,
        },
      },
      media.receipts,
    ),
    "unknown_field",
    "unknown_field",
  );

  // Media: legacy 4-field receipts (re-pinned) fail with receipt_mismatch
  for (const [index, kind] of ["returnAudio", "noReturn"].entries()) {
    const legacy = mediaFixture(t);
    const body =
      index === 0
        ? { packets: legacy.packets }
        : { runner: legacy.control.noReturn.runner };
    const oldIdentity = { ...legacy.identity };
    for (const field of componentFields) delete oldIdentity[field];
    legacy.receipts[index].bytes = manifestBytes({
      ...oldIdentity,
      kind,
      ...body,
    });
    legacy.control[kind].artifact = ref(legacy.receipts[index].bytes);
    const result = verifyMediaReceipt(legacy.control, legacy.receipts);
    assert.equal(result.mediaPassed, false);
    assert.equal(result.liveAuthorized, false);
    assert.equal(result.livePasses, 0);
    assert.equal(result[kind].status, "failed");
    assert.equal(result[kind].reason, "receipt_mismatch");
  }

  // Media: per-field omission & malformed values in control and receipts
  for (const field of mediaRevisionFields) {
    const omitted = { ...media.control };
    delete omitted[field];
    expectMediaDenied(
      verifyMediaReceipt(omitted, media.receipts),
      "invalid_format",
      "invalid_format",
    );
    for (const badValue of malformedValues) {
      expectMediaDenied(
        verifyMediaReceipt(
          { ...media.control, [field]: badValue },
          media.receipts,
        ),
        "invalid_format",
        "invalid_format",
      );
    }
    for (const [index, kind] of ["returnAudio", "noReturn"].entries()) {
      const m = mediaFixture(t);
      const doc = JSON.parse(m.receipts[index].bytes.toString("utf8"));
      delete doc[field];
      m.receipts[index].bytes = manifestBytes(doc);
      m.control[kind].artifact = ref(m.receipts[index].bytes);
      const result = verifyMediaReceipt(m.control, m.receipts);
      assert.equal(result.mediaPassed, false);
      assert.equal(result[kind].status, "failed");
      assert.equal(result[kind].reason, "receipt_mismatch");
    }
  }

  // PostGIS: legacy control (no checkoutSha/workerSha/apiSha/schemaSha) and
  // legacy source (no workerSha/apiSha/schemaSha), individually and together
  const pg = postgisFixture();
  const legacyPgControl = { ...pg.control };
  for (const field of ["checkoutSha", ...componentFields]) {
    delete legacyPgControl[field];
  }
  const legacyPgSource = { ...pg.source };
  for (const field of componentFields) delete legacyPgSource[field];
  expectPostgisDenied(
    verifyPostgisReceipt(legacyPgControl, legacyPgSource),
    undefined,
    "invalid_format",
  );
  expectPostgisDenied(
    verifyPostgisReceipt(legacyPgControl, pg.source),
    undefined,
    "invalid_format",
  );
  expectPostgisDenied(
    verifyPostgisReceipt(pg.control, legacyPgSource),
    undefined,
    "invalid_format",
  );

  // PostGIS: per-field omission and malformed values on control & source
  for (const field of mediaRevisionFields) {
    const omittedControl = { ...pg.control };
    delete omittedControl[field];
    expectPostgisDenied(
      verifyPostgisReceipt(omittedControl, pg.source),
      `control.${field}`,
      "invalid_format",
    );
    for (const badValue of malformedValues) {
      expectPostgisDenied(
        verifyPostgisReceipt({ ...pg.control, [field]: badValue }, pg.source),
        `control.${field}`,
        "invalid_format",
      );
    }
  }
  for (const field of postgisSourceRevisionFields) {
    const omittedSource = { ...pg.source };
    delete omittedSource[field];
    expectPostgisDenied(
      verifyPostgisReceipt(pg.control, omittedSource),
      `source.${field}`,
      "invalid_format",
    );
    for (const badValue of malformedValues) {
      expectPostgisDenied(
        verifyPostgisReceipt(pg.control, { ...pg.source, [field]: badValue }),
        `source.${field}`,
        "invalid_format",
      );
    }
  }

  // PostGIS: migrationSha256 (64-hex or 40-hex prefix) cannot substitute for schemaSha
  const migrationSha256 = pg.control.schema.migrationSha256;
  expectPostgisDenied(
    verifyPostgisReceipt(
      { ...pg.control, schemaSha: migrationSha256 },
      pg.source,
    ),
    "control.schemaSha",
    "invalid_format",
  );
  expectPostgisDenied(
    verifyPostgisReceipt(pg.control, {
      ...pg.source,
      schemaSha: migrationSha256,
    }),
    "source.schemaSha",
    "invalid_format",
  );
  expectPostgisDenied(
    verifyPostgisReceipt(
      { ...pg.control, schemaSha: migrationSha256.slice(0, 40) },
      pg.source,
    ),
    "control",
    "candidate_mismatch",
  );
  expectPostgisDenied(
    verifyPostgisReceipt(pg.control, {
      ...pg.source,
      schemaSha: migrationSha256.slice(0, 40),
    }),
    "source",
    "candidate_mismatch",
  );

  // PostGIS: nested componentRevisions rejected on control & source
  const nested = {
    componentRevisions: {
      workerSha: candidateSha,
      apiSha: candidateSha,
      schemaSha: candidateSha,
    },
  };
  expectPostgisDenied(
    verifyPostgisReceipt({ ...pg.control, ...nested }, pg.source),
    "control",
    "unknown_field",
  );
  expectPostgisDenied(
    verifyPostgisReceipt(pg.control, { ...pg.source, ...nested }),
    "source",
    "unknown_field",
  );

  // PostGIS: injecting component SHAs into existing voice-audio-d1.json fails
  for (const field of componentFields) {
    const mutated = postgisFixture();
    const doc = JSON.parse(mutated.bytes.toString("utf8"));
    doc[field] = candidateSha;
    stagePostgis(mutated, JSON.stringify(doc, null, 2) + "\n");
    expectPostgisDenied(
      verifyPostgisReceipt(mutated.control, mutated.source),
      "artifact",
      "receipt_mismatch",
    );
  }
});

test("rejects all-zero SHAs per field and across internally consistent bundles", (t) => {
  // Media: per-field zero SHA on control and on re-pinned receipts
  const media = mediaFixture(t);
  for (const field of mediaRevisionFields) {
    expectMediaDenied(
      verifyMediaReceipt(
        { ...media.control, [field]: zeroSha },
        media.receipts,
      ),
      "candidate_mismatch",
      "candidate_mismatch",
    );
    for (const [index, kind] of ["returnAudio", "noReturn"].entries()) {
      const m = mediaFixture(t);
      m.seal(index, { [field]: zeroSha });
      const result = verifyMediaReceipt(m.control, m.receipts);
      assert.equal(result.mediaPassed, false);
      assert.equal(result[kind].status, "failed");
      assert.equal(result[kind].reason, "receipt_mismatch");
    }
  }
  const zeroMedia = mediaFixture(t, { sha: zeroSha });
  expectMediaDenied(
    verifyMediaReceipt(zeroMedia.control, zeroMedia.receipts),
    "candidate_mismatch",
    "candidate_mismatch",
  );

  // PostGIS: per-field zero SHA on control, on source, on both, and all-zero bundle
  const pg = postgisFixture();
  for (const field of mediaRevisionFields) {
    expectPostgisDenied(
      verifyPostgisReceipt({ ...pg.control, [field]: zeroSha }, pg.source),
      "control",
      "candidate_mismatch",
    );
  }
  for (const field of postgisSourceRevisionFields) {
    expectPostgisDenied(
      verifyPostgisReceipt(pg.control, { ...pg.source, [field]: zeroSha }),
      "source",
      "candidate_mismatch",
    );
  }
  for (const field of componentFields) {
    expectPostgisDenied(
      verifyPostgisReceipt(
        { ...pg.control, [field]: zeroSha },
        { ...pg.source, [field]: zeroSha },
      ),
      "control",
      "candidate_mismatch",
    );
  }
  const zeroPg = postgisFixture({ sha: zeroSha });
  expectPostgisDenied(
    verifyPostgisReceipt(zeroPg.control, zeroPg.source),
    "control",
    "candidate_mismatch",
  );
});

test("rejects per-field drift, mixed multi-component drift and duplicate JSON keys", (t) => {
  const media = mediaFixture(t);
  for (const field of mediaRevisionFields) {
    expectMediaDenied(
      verifyMediaReceipt(
        { ...media.control, [field]: otherSha },
        media.receipts,
      ),
      "candidate_mismatch",
      "candidate_mismatch",
    );
    for (const [index, kind] of ["returnAudio", "noReturn"].entries()) {
      const m = mediaFixture(t);
      m.seal(index, { [field]: otherSha });
      const result = verifyMediaReceipt(m.control, m.receipts);
      assert.equal(result.mediaPassed, false);
      assert.equal(result[kind].status, "failed");
      assert.equal(result[kind].reason, "receipt_mismatch");
    }
  }
  const mixedMediaDrift = {
    workerSha: otherSha,
    apiSha: thirdSha,
    schemaSha: candidateSha,
  };
  expectMediaDenied(
    verifyMediaReceipt(
      { ...media.control, ...mixedMediaDrift },
      media.receipts,
    ),
    "candidate_mismatch",
    "candidate_mismatch",
  );
  for (const [index, kind] of ["returnAudio", "noReturn"].entries()) {
    for (const field of componentFields) {
      const m = mediaFixture(t);
      const original = m.receipts[index].bytes.toString("utf8");
      m.receipts[index].bytes = Buffer.from(
        `{"${field}":"${otherSha}",${original.slice(1)}`,
      );
      m.control[kind].artifact = ref(m.receipts[index].bytes);
      const result = verifyMediaReceipt(m.control, m.receipts);
      assert.equal(result.mediaPassed, false);
      assert.equal(result[kind].status, "failed");
      assert.equal(result[kind].reason, "receipt_mismatch");
    }
  }

  const pg = postgisFixture();
  for (const field of mediaRevisionFields) {
    expectPostgisDenied(
      verifyPostgisReceipt({ ...pg.control, [field]: otherSha }, pg.source),
      "control",
      "candidate_mismatch",
    );
  }
  for (const field of postgisSourceRevisionFields) {
    expectPostgisDenied(
      verifyPostgisReceipt(pg.control, { ...pg.source, [field]: otherSha }),
      "source",
      "candidate_mismatch",
    );
  }
  for (const field of ["checkoutSha", ...componentFields]) {
    expectPostgisDenied(
      verifyPostgisReceipt(
        { ...pg.control, [field]: otherSha },
        { ...pg.source, [field]: otherSha },
      ),
      "control",
      "candidate_mismatch",
    );
  }
  const mixedPgDrift = {
    workerSha: otherSha,
    apiSha: thirdSha,
    schemaSha: candidateSha,
  };
  expectPostgisDenied(
    verifyPostgisReceipt(
      { ...pg.control, ...mixedPgDrift },
      { ...pg.source, ...mixedPgDrift },
    ),
    "control",
    "candidate_mismatch",
  );
  for (const field of componentFields) {
    const dup = postgisFixture();
    const text = dup.bytes.toString("utf8");
    stagePostgis(dup, text.replace("{", `{\n  "${field}": "${otherSha}",`));
    expectPostgisDenied(
      verifyPostgisReceipt(dup.control, dup.source),
      "artifact",
      "receipt_mismatch",
    );
  }
});

test("rejects cross-candidate substitution while keeping artifact, run, attempt, schema and media checks", (t) => {
  // Media: candidate A vs B
  const mediaA = mediaFixture(t, { sha: candidateSha });
  const mediaB = mediaFixture(t, { sha: otherSha });
  assert.equal(
    verifyMediaReceipt(mediaA.control, mediaA.receipts).mediaPassed,
    true,
  );
  assert.equal(
    verifyMediaReceipt(mediaB.control, mediaB.receipts).mediaPassed,
    true,
  );

  for (const [index, kind] of ["returnAudio", "noReturn"].entries()) {
    // Original pin rejects B's receipt bytes
    const swapped = mediaFixture(t, { sha: candidateSha });
    swapped.receipts[index].bytes = mediaB.receipts[index].bytes;
    let result = verifyMediaReceipt(swapped.control, swapped.receipts);
    assert.equal(result.mediaPassed, false);
    assert.equal(result[kind].reason, "artifact_digest_mismatch");
    // Re-pinned digest still rejects B's receipt identity
    swapped.control[kind].artifact = ref(swapped.receipts[index].bytes);
    result = verifyMediaReceipt(swapped.control, swapped.receipts);
    assert.equal(result.mediaPassed, false);
    assert.equal(result[kind].reason, "receipt_mismatch");
    // Raw trailing byte tampering rejected
    const tampered = mediaFixture(t, { sha: candidateSha });
    tampered.receipts[index].bytes = Buffer.concat([
      tampered.receipts[index].bytes,
      Buffer.from(" "),
    ]);
    result = verifyMediaReceipt(tampered.control, tampered.receipts);
    assert.equal(result.mediaPassed, false);
    assert.equal(result[kind].reason, "artifact_digest_mismatch");
  }

  // Media: runner candidate_sha mismatch, run/attempt mismatch, silent callee,
  // reverse audio in noReturn PCAP, skipped/not_found remain distinct with 0 live
  const badRunner = mediaFixture(t, { sha: candidateSha });
  badRunner.control.noReturn.runner.candidate_sha = otherSha;
  badRunner.seal(1);
  assert.equal(
    verifyMediaReceipt(badRunner.control, badRunner.receipts).noReturn.status,
    "failed",
  );
  expectMediaDenied(
    verifyMediaReceipt(
      { ...mediaA.control, workflowRunId: "9999" },
      mediaA.receipts,
    ),
  );
  expectMediaDenied(
    verifyMediaReceipt(
      { ...mediaA.control, workflowRunAttempt: "3" },
      mediaA.receipts,
    ),
  );
  const silentCallee = mediaFixture(t, { sha: candidateSha });
  silentCallee.seal(0, {
    packets: [
      silentCallee.packets[0],
      { ...silentCallee.packets[1], payload: [...silence] },
    ],
  });
  const silentResult = verifyMediaReceipt(
    silentCallee.control,
    silentCallee.receipts,
  );
  assert.equal(silentResult.mediaPassed, false);
  assert.equal(silentResult.returnAudio.status, "failed");
  assert.equal(silentResult.noReturn.status, "passed");
  assert.equal(silentResult.liveAuthorized, false);
  assert.equal(silentResult.livePasses, 0);

  const wireReturn = mediaFixture(t, { sha: candidateSha, reverse: returned });
  const wireResult = verifyMediaReceipt(
    wireReturn.control,
    wireReturn.receipts,
  );
  assert.equal(wireResult.mediaPassed, false);
  assert.equal(wireResult.returnAudio.status, "passed");
  assert.equal(wireResult.noReturn.status, "failed");
  assert.equal(wireResult.liveAuthorized, false);
  assert.equal(wireResult.livePasses, 0);

  const partial = verifyMediaReceipt(mediaA.control, [
    { kind: "noReturn", conclusion: "skipped" },
  ]);
  assert.equal(partial.returnAudio.status, "not_found");
  assert.equal(partial.noReturn.status, "skipped");
  assert.equal(partial.mediaPassed, false);
  assert.equal(partial.liveAuthorized, false);
  assert.equal(partial.livePasses, 0);

  // PostGIS: candidate A vs B
  const pgA = postgisFixture({ sha: candidateSha });
  const pgB = postgisFixture({ sha: otherSha });
  assert.equal(
    verifyPostgisReceipt(pgA.control, pgA.source).realDbPassed,
    true,
  );
  assert.equal(
    verifyPostgisReceipt(pgB.control, pgB.source).realDbPassed,
    true,
  );

  expectPostgisDenied(
    verifyPostgisReceipt(pgA.control, pgB.source),
    "source",
    "candidate_mismatch",
  );
  const swappedPg = postgisFixture({ sha: candidateSha });
  swappedPg.file.bytes = pgB.bytes;
  expectPostgisDenied(
    verifyPostgisReceipt(swappedPg.control, swappedPg.source),
    "artifact",
    "artifact_digest_mismatch",
  );
  swappedPg.control.artifact = ref(swappedPg.file.bytes);
  expectPostgisDenied(
    verifyPostgisReceipt(swappedPg.control, swappedPg.source),
    "artifact",
    "receipt_mismatch",
  );

  // PostGIS: rerun attempt, trailing byte, receiptSha256, schema, expired, failed job
  const wrongAttempt = postgisFixture();
  wrongAttempt.control.workflowRunAttempt = "2";
  expectPostgisDenied(
    verifyPostgisReceipt(wrongAttempt.control, wrongAttempt.source),
    "source",
    "attempt_mismatch",
  );
  const trailingSpace = postgisFixture();
  trailingSpace.file.bytes = Buffer.concat([
    trailingSpace.file.bytes,
    Buffer.from(" "),
  ]);
  expectPostgisDenied(
    verifyPostgisReceipt(trailingSpace.control, trailingSpace.source),
    "artifact",
    "artifact_digest_mismatch",
  );
  const badReceiptHash = postgisFixture();
  badReceiptHash.control.receiptSha256 = "f".repeat(64);
  expectPostgisDenied(
    verifyPostgisReceipt(badReceiptHash.control, badReceiptHash.source),
    "artifact",
    "receipt_mismatch",
  );
  const badMigration = postgisFixture();
  stagePostgis(badMigration, postgisJson({ migrationSha256: "d".repeat(64) }));
  expectPostgisDenied(
    verifyPostgisReceipt(badMigration.control, badMigration.source),
    "artifact",
    "receipt_mismatch",
  );
  const expired = postgisFixture();
  expired.upload.expired = true;
  expectPostgisDenied(verifyPostgisReceipt(expired.control, expired.source));
  const failedJob = postgisFixture();
  failedJob.job.conclusion = "failure";
  expectPostgisDenied(
    verifyPostgisReceipt(failedJob.control, failedJob.source),
  );
});

const suite = "tests/e2e/voice-audio";
const nodeFile = `${suite}/ci/sample.test.mjs`;
const vitestFile = `${suite}/provider/sample.test.ts`;

function vitestModule(state) {
  const module = { type: "module", relativeModuleId: vitestFile };
  const row = {
    type: "test",
    id: "1_0",
    name: "one",
    parent: module,
    options: {},
    result: () => ({ state }),
  };
  return {
    ...module,
    state: () => "passed",
    children: { allTests: () => [row] },
  };
}

function offlineFixture({ sha = candidateSha, state = "passed" } = {}) {
  const cwd = "/checkout";
  const file = `${cwd}/${nodeFile}`;
  const trackedFiles = [nodeFile, vitestFile];
  const collectedTests = [
    ...collectNodeTestIdentities(
      [{ file, children: [{ type: "test", name: "check" }] }],
      [nodeFile],
      { cwd },
    ),
    ...collectVitestTestIdentities([vitestModule("pending")]),
  ];
  const missingModules = ["COMPOSE"];
  const { planSha256 } = buildOfflinePlan({
    candidateSha: sha,
    files: discoverOfflineFiles(trackedFiles),
    tests: collectedTests,
    missingModules,
  });
  const revisions = {
    candidateSha: sha,
    checkoutSha: sha,
    workerSha: sha,
    apiSha: sha,
    schemaSha: sha,
  };
  const versions = { node: "v22.23.2", vitest: "4.1.4", python: "3.12.3" };
  const data = { file, name: "check", nesting: 0 };
  const bytes = encodeOfflineReceipt(
    { ...revisions, planSha256, versions, status: "passed" },
    {
      node: {
        files: [nodeFile],
        options: { cwd },
        events: [
          { type: "test:enqueue", data: { ...data, type: "test" } },
          { type: "test:start", data },
          { type: "test:pass", data: { ...data, details: { type: "test" } } },
          { type: "test:summary", data: { file, success: true } },
        ],
      },
      vitest: { modules: [vitestModule(state)] },
      python: [],
    },
  );
  const control = {
    ...revisions,
    trackedFiles,
    collectedTests,
    missingModules,
    planSha256,
    collectionVersions: versions,
    executionVersions: versions,
    artifact: ref(bytes),
  };
  return { control, bytes };
}

// The arguments each verifier takes, all of one commit.
function laneInputs(t, sha = candidateSha) {
  const media = mediaFixture(t, { sha });
  const pg = postgisFixture({ sha });
  return {
    offline: offlineFixture({ sha }),
    postgis: { control: pg.control, source: pg.source },
    media: { control: media.control, receipts: media.receipts },
  };
}
const laneNames = ["offline", "postgis", "media"];

test("one candidate's offline, PostGIS and media receipts pass together with zero live credit", (t) => {
  const result = verifyCandidateReceipts(candidateSha, laneInputs(t));
  assert.equal(result.candidateSha, candidateSha);
  assert.equal(result.allPassed, true);
  assert.equal(result.liveAuthorized, false);
  assert.equal(result.livePasses, 0);
  for (const name of laneNames) assert.equal(result[name].passed, true, name);
  assert.equal(result.offline.result.passed, 2);
  assert.equal(Object.hasOwn(result.offline.result, "observed"), false);
  // Separate runs keep their own identity.
  assert.equal(result.postgis.result.workflowRunId, "123");
  assert.equal(result.media.result.workflowRunId, "2345");
});

test("a lane that passes alone for another commit cannot complete this candidate", (t) => {
  for (const name of laneNames) {
    const other = laneInputs(t, otherSha)[name];
    const alone = {
      offline: () => verifyOfflineReceipt(other.control, other.bytes),
      postgis: () => verifyPostgisReceipt(other.control, other.source),
      media: () => verifyMediaReceipt(other.control, other.receipts),
    }[name]();
    const passed =
      alone.offlinePassed ?? alone.realDbPassed ?? alone.mediaPassed;
    assert.equal(passed, true, name);

    const inputs = { ...laneInputs(t), [name]: other };
    const result = verifyCandidateReceipts(candidateSha, inputs);
    assert.equal(result.allPassed, false, name);
    assert.deepEqual(result[name], {
      passed: false,
      reason: "candidate_mismatch",
    });
    for (const rest of laneNames.filter((lane) => lane !== name))
      assert.equal(result[rest].passed, true, rest);

    // Relabelling its control does not help. The receipt still differs.
    const relabelled = { ...inputs[name], control: { ...other.control } };
    for (const field of mediaRevisionFields)
      relabelled.control[field] = candidateSha;
    const second = verifyCandidateReceipts(candidateSha, {
      ...inputs,
      [name]: relabelled,
    });
    assert.equal(second.allPassed, false, name);
    assert.equal(second[name].passed, false, name);
  }
});

test("absent, skipped, component-drifted and malformed lanes stay separate and never pass", (t) => {
  const inputs = laneInputs(t);
  for (const name of laneNames) {
    const { [name]: absent, ...rest } = inputs;
    assert.ok(absent);
    const result = verifyCandidateReceipts(candidateSha, rest);
    assert.equal(result.allPassed, false, name);
    assert.deepEqual(result[name], { passed: false, reason: "not_found" });

    const drifted = {
      ...inputs[name],
      control: { ...inputs[name].control, workerSha: otherSha },
    };
    for (const value of [drifted, null, {}, { control: null }]) {
      const denied = verifyCandidateReceipts(candidateSha, {
        ...inputs,
        [name]: value,
      });
      assert.equal(denied.allPassed, false, name);
      assert.equal(denied[name].passed, false, name);
      assert.notEqual(denied[name].reason, "not_found", name);
    }
  }

  const skipped = verifyCandidateReceipts(candidateSha, {
    ...inputs,
    offline: offlineFixture({ state: "skipped" }),
  });
  assert.equal(skipped.allPassed, false);
  assert.equal(skipped.offline.reason, "not_passed");
  const { expected, passed, failed, skipped: count } = skipped.offline.result;
  assert.deepEqual([expected, passed, failed, count], [2, 1, 0, 1]);

  assert.throws(
    () => verifyCandidateReceipts(candidateSha, { ...inputs, live: {} }),
    { path: "receipts", code: "unknown_lane" },
  );
  for (const sha of [...malformedValues, zeroSha])
    assert.throws(() => verifyCandidateReceipts(sha, inputs), {
      path: "candidateSha",
    });
});
