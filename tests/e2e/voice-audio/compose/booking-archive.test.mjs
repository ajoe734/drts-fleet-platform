import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  digestBytes,
  manifestBytes,
  manifestSha256,
} from "../evidence/format.mjs";
import { buildUploadSummary } from "../ci/upload-summary.mjs";
import { publishBundle } from "../evidence/store.mjs";
import {
  stageBookingArchive,
  verifyBookingArchive,
} from "./booking-archive.mjs";

for (const scenario of [
  "manifest missing",
  "redirected run directory",
  "invalid manifest",
  "cleanup failed",
  "URI as bytes",
]) {
  test(
    "reject " + scenario + " without publishing or exposing diagnostics",
    async (t) => {
      const parent = await mkdtemp(join(tmpdir(), "archive-deny-"));
      t.after(() => rm(parent, { recursive: true, force: true }));
      const publication = join(parent, "publication");
      await mkdir(publication, { mode: 0o700 });
      for (const name of ["cases", "plans", "runs"]) {
        const path = join(publication, name);
        if (name === "runs" && scenario === "redirected run directory")
          await symlink(join(publication, "plans"), path);
        else await mkdir(path, { mode: 0o700 });
      }
      const bytes = Buffer.from("private-invalid-manifest");
      const runSha256 = digestBytes(bytes);
      if (scenario === "invalid manifest")
        await writeFile(join(publication, "runs", runSha256 + ".json"), bytes, {
          mode: 0o600,
        });
      const artifacts = new Map();
      if (scenario === "URI as bytes")
        artifacts.set("test", "private-file-name");
      const source = {
        publication,
        artifacts,
        control: {
          runSha256,
          conclusion: "success",
          cleanupConclusion:
            scenario === "cleanup failed" ? "failure" : "success",
        },
      };
      const expected = { message: "invalid_booking_archive" };
      await assert.rejects(stageBookingArchive(parent, source), expected);
      await assert.rejects(verifyBookingArchive(publication, source), expected);
      assert.deepEqual(await readdir(parent), ["publication"]);
    },
  );
}

// Reuse the frozen evidence fixture without modifying the 86-case corpus or
// exporting a test-only builder from the production evidence code.
test("signed same-run snapshot rejects mixed evidence", async (t) => {
  const url = new URL("../evidence/evidence.test.mjs", import.meta.url);
  const fixture = (await readFile(url, "utf8"))
    .split('test("live booking binds bidirectional audio')[0]
    .replace(
      /from "(\.{1,2}\/[^"\n]+)"/gu,
      (_, relative) => `from "${new URL(relative, url).href}"`,
    );
  const { example, artifactBytes } = await import(
    `data:text/javascript;base64,${Buffer.from(
      fixture + "\nexport {example,artifactBytes};\n",
    ).toString("base64")}`
  );
  const sandbox = await mkdtemp(join(tmpdir(), "archive-signed-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const parent = join(sandbox, "parent");
  await mkdir(parent, { mode: 0o700 });
  const publication = join(parent, "publication");
  await mkdir(publication, { mode: 0o700 });
  const { bundle, pins } = example();
  const { run, cases } = bundle;
  const { runSha256 } = await publishBundle(publication, bundle, pins);
  const artifacts = new Map(artifactBytes);
  const refs = new Set();
  const visit = (value) => {
    if (!value || typeof value !== "object") return;
    if (Object.hasOwn(value, "uri")) {
      refs.add(value.uri);
      return;
    }
    Object.values(value).forEach(visit);
  };
  visit(bundle);
  for (const uri of artifacts.keys()) if (!refs.has(uri)) artifacts.delete(uri);
  const candidateSha = run.scope.candidateSha;
  const identity = Object.fromEntries(
    ["candidateSha", "checkoutSha", "workerSha", "apiSha", "schemaSha"].map(
      (name) => [name, candidateSha],
    ),
  );
  Object.assign(identity, { workflowRunId: "123", workflowRunAttempt: "1" });
  const control = {
    ...identity,
    pins,
    runSha256,
    retentionDays: 7,
    conclusion: "success",
    cleanupConclusion: "success",
  };
  const upload = (
    await buildUploadSummary(control, { ...identity, bundle }, artifacts)
  ).upload;
  assert.ok(upload);
  const { execution } = cases[0];
  const { correlation, observed } = execution;
  const raw = {
    runId: "synthetic-run",
    callId: "synthetic-call",
    sessionId: "synthetic-session",
    receiptId: "synthetic-receipt",
    workId: "synthetic-work",
  };
  const binding = {
    ...raw,
    runIdHash: run.runIdHash,
    receiptIdHash: observed.db.receipts[0].receiptIdHash,
    operationIdHash: observed.db.receipts[0].operationIdHash,
    orderIdHash: observed.db.receipts[0].entityIdHash,
    workIdHash: observed.dispatch[0].outboxWorkIdHash,
    callIdHash: correlation.callIdHash,
    workerSessionIdHash: correlation.workerSessionIdHash,
    runIdSha256: digestBytes(Buffer.from(raw.runId)),
    callSha256: digestBytes(Buffer.from(raw.callId)),
    sessionSha256: digestBytes(Buffer.from(raw.sessionId)),
    receiptIdSha256: digestBytes(Buffer.from(raw.receiptId)),
    workSha256: digestBytes(Buffer.from(raw.workId)),
    receiptSha256: manifestSha256(observed.db.receipts[0]),
    dispatchSha256: manifestSha256(observed.dispatch[0]),
    reviewSha256: manifestSha256(run.cases[0].review),
    semanticReviewsSha256: manifestSha256(cases[0].semanticReviews),
    collectorIdHash: execution.collectorIdHash,
  };
  // Interface fixture ONLY; production must use DEV-35's native check.
  const proofBytes = new Map([
    ["pcap_sha256", Buffer.from("synthetic private PCAP")],
    ["ua_sha256", Buffer.from("synthetic private UA WAV")],
    ...[
      "native_frames",
      "worker_playout",
      "api_observation",
      "db_readback",
      "dispatch_readback",
    ].map((field) => [field, Buffer.from(`private synthetic ${field}`)]),
  ]);
  const returnProof = {
    status: "verified",
    statement: "order_created_dispatch_pending",
    caseResult: null,
    livePasses: 0,
    evidence: {
      candidateSha,
      run_sha256: binding.runIdSha256,
      call_sha256: binding.callSha256,
      session_sha256: binding.sessionSha256,
      receipt_sha256: binding.receiptIdSha256,
      work_sha256: binding.workSha256,
      dispatch_at_speech: "pending",
      task_after_hangup: "pending_acceptance",
      booking_status: "created",
      pcap_sha256: digestBytes(proofBytes.get("pcap_sha256")),
      ua_sha256: digestBytes(proofBytes.get("ua_sha256")),
      api_ms: 100,
      speech_start_ms: 200,
      speech_end_ms: 300,
      before_ms: 150,
      after_ms: 350,
      ...Object.fromEntries(
        [
          "caller_sha256",
          "callee_sha256",
          "connection_sha256",
          "native_sha256",
          "sent_sha256",
          "result_sha256",
          "receipt_event_sha256",
          "dispatch_sha256",
          "job_sha256",
          "task_sha256",
          "assignment_sha256",
        ].map((field) => [field, digestBytes(Buffer.from(field))]),
      ),
    },
  };
  const attemptedAt = "2026-12-12T12:00:02.000Z";
  const proofManifestSha256 = manifestSha256(
    [...proofBytes].map(([field, bytes]) => ({
      field,
      sha256: digestBytes(bytes),
    })),
  );
  const claims = {
    controller: {
      control,
      identity,
      profile: run.scope.profile,
      attemptedAt,
      runSha256,
      returnSha256: manifestSha256(returnProof),
      proofManifestSha256,
    },
    collector: {
      runSha256,
      caseSha256: manifestSha256(cases[0]),
      executionSha256: manifestSha256(execution),
      binding,
      returnSha256: manifestSha256(returnProof),
      proofManifestSha256,
    },
    reviewer: {
      runSha256,
      caseSha256: manifestSha256(cases[0]),
      reviewSha256: binding.reviewSha256,
      semanticReviewsSha256: binding.semanticReviewsSha256,
      proofManifestSha256,
    },
  };
  const keys = Object.fromEntries(
    Object.keys(claims).map((role) => [role, generateKeyPairSync("ed25519")]),
  );
  const trustedKeys = Object.fromEntries(
    Object.entries(keys).map(([role, pair]) => [
      role,
      pair.publicKey.export({ type: "spki", format: "pem" }),
    ]),
  );
  const signatures = Object.fromEntries(
    Object.entries(keys).map(([role, pair]) => [
      role,
      sign(null, manifestBytes(claims[role]), pair.privateKey).toString(
        "base64",
      ),
    ]),
  );
  const source = {
    publication,
    control,
    identity,
    profile: run.scope.profile,
    attemptedAt,
    binding,
    returnProof,
    proofBytes,
    signatures,
    upload,
    artifacts,
  };
  const snapshot = await stageBookingArchive(parent, source, trustedKeys);
  assert.equal(snapshot.livePasses, 0);
  assert.equal(snapshot.artifactCount, 41);
  assert.equal(snapshot.artifactCount, artifacts.size);
  assert.deepEqual(
    await stageBookingArchive(parent, source, trustedKeys),
    snapshot,
  );
  assert.equal(
    (await verifyBookingArchive(snapshot.directory, source, trustedKeys))
      .indexSha256,
    snapshot.indexSha256,
  );
  // Start validation with the signed run, then change the caller-owned object
  // before the first await resumes. Both path escape and an alternate in-parent
  // name must still deduplicate against the verified run's existing snapshot.
  for (const changedRunSha of ["/../../escaped", "f".repeat(64)]) {
    const mutable = { ...source, control: { ...control } };
    const inFlight = stageBookingArchive(parent, mutable, trustedKeys);
    mutable.control.runSha256 = changedRunSha;
    assert.deepEqual(await inFlight, snapshot);
    assert.deepEqual(await readdir(sandbox), ["parent"]);
    assert.deepEqual(
      (await readdir(parent)).sort(),
      [`booking-${runSha256}`, "publication"].sort(),
    );
  }
  for (const [name, delta, keysForCase = trustedKeys] of [
    ["no trust", {}, null],
    ["cross-call", { binding: { ...binding, callIdHash: "0".repeat(64) } }],
    [
      "cross-session",
      { binding: { ...binding, sessionSha256: "0".repeat(64) } },
    ],
    [
      "different receipt",
      { binding: { ...binding, receiptSha256: "0".repeat(64) } },
    ],
    ["cross-work", { binding: { ...binding, workIdHash: "0".repeat(64) } }],
    ["no DEV-35", { returnProof: { ...returnProof, status: "blocked" } }],
    [
      "wrong PCAP",
      {
        proofBytes: new Map([
          ["pcap_sha256", Buffer.from("another call")],
          ...proofBytes,
          ["pcap_sha256", Buffer.from("another call")],
        ]),
      },
    ],
    [
      "missing UA",
      { proofBytes: new Map([["pcap_sha256", proofBytes.get("pcap_sha256")]]) },
    ],
    ["missing review", { artifacts: new Map([...artifacts].slice(1)) }],
    [
      "extra bytes",
      { artifacts: new Map([...artifacts, ["extra", Buffer.of(1)]]) },
    ],
    [
      "failed cleanup",
      { control: { ...control, cleanupConclusion: "failure" } },
    ],
    ["wrong profile", { profile: "wrong" }],
    [
      "wrong plan",
      {
        control: { ...control, pins: { ...pins, planSha256: "0".repeat(64) } },
      },
    ],
    [
      "wrong candidate",
      { identity: { ...identity, candidateSha: "f".repeat(40) } },
    ],
    [
      "different dispatch",
      { binding: { ...binding, dispatchSha256: "0".repeat(64) } },
    ],
    [
      "wrong signature",
      { signatures: { ...signatures, reviewer: signatures.collector } },
    ],
  ]) {
    await assert.rejects(
      stageBookingArchive(parent, { ...source, ...delta }, keysForCase),
      { message: "invalid_booking_archive" },
      name,
    );
    assert.equal((await readdir(parent)).length, 2);
  }
  const index = join(snapshot.directory, "index.json");
  const indexBytes = await readFile(index);
  const reportIndex = JSON.parse(indexBytes);
  const first = reportIndex.artifacts[0];
  const file = join(snapshot.directory, first.file);
  const fileBytes = await readFile(file);
  const outside = join(parent, "outside");
  const { rename, link, unlink, chmod } = await import("node:fs/promises");
  for (const [name, mutate, restore] of [
    [
      "changed index",
      () => writeFile(index, Buffer.concat([indexBytes, Buffer.of(32)])),
      () => writeFile(index, indexBytes),
    ],
    [
      "index escapes directory",
      () => {
        const changed = structuredClone(reportIndex);
        changed.artifacts[0].file = "../outside";
        return writeFile(index, JSON.stringify(changed));
      },
      () => writeFile(index, indexBytes),
    ],
    [
      "duplicate mapping",
      () => {
        const changed = structuredClone(reportIndex);
        changed.artifacts.push(changed.artifacts[0]);
        return writeFile(index, JSON.stringify(changed));
      },
      () => writeFile(index, indexBytes),
    ],
    [
      "wrong run",
      () => {
        const changed = structuredClone(reportIndex);
        changed.audioAttempts[0].runSha256 = "0".repeat(64);
        return writeFile(index, JSON.stringify(changed));
      },
      () => writeFile(index, indexBytes),
    ],
    [
      "corrupt WAV",
      () => writeFile(file, Buffer.of(99)),
      () => writeFile(file, fileBytes),
    ],
    ["missing file", () => rename(file, outside), () => rename(outside, file)],
    ["outside hardlink", () => link(file, outside), () => unlink(outside)],
    [
      "outside symlink",
      async () => {
        await rename(file, outside);
        await symlink(outside, file);
      },
      async () => {
        await unlink(file);
        await rename(outside, file);
      },
    ],
    ["public file", () => chmod(file, 0o644), () => chmod(file, 0o600)],
  ]) {
    await mutate();
    try {
      await assert.rejects(
        verifyBookingArchive(snapshot.directory, source, trustedKeys),
        { message: "invalid_booking_archive" },
        name,
      );
    } finally {
      await restore();
    }
  }
  assert.equal(
    (await verifyBookingArchive(snapshot.directory, source, trustedKeys))
      .indexSha256,
    snapshot.indexSha256,
  );
});
