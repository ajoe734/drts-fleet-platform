import { createPublicKey, verify as verifySignature } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { verifyUploadSummary } from "../ci/upload-summary.mjs";
import {
  digestBytes,
  LIVE,
  manifestBytes,
  manifestSha256,
} from "../evidence/format.mjs";
import { readBundle, verifyBundleArtifacts } from "../evidence/store.mjs";
import { runReport } from "../../../unit/voice-audio-report/run-report.mjs";

const PROOF_FIELDS = Object.freeze([
  "pcap_sha256",
  "ua_sha256",
  "native_frames",
  "worker_playout",
  "api_observation",
  "db_readback",
  "dispatch_readback",
]);

function requireMatch(ok) {
  if (!ok) throw new Error("invalid_booking_archive");
}

// Keys are supplied by the trusted controller, NOT by the candidate, the
// collector payload or the review receipt. Three different authorities must
// attest to exactly the bytes being archived. An unsigned JSON boolean or a
// caller-supplied callback cannot turn a missing observation into a pass.
function authenticate(authorities, signatures, claims) {
  requireMatch(
    authorities &&
      signatures &&
      ["controller", "collector", "reviewer"].every(
        (role) =>
          typeof authorities[role] === "string" &&
          typeof signatures[role] === "string" &&
          /^[A-Za-z0-9+/]+={0,2}$/u.test(signatures[role]),
      ),
  );
  const keys = ["controller", "collector", "reviewer"].map((role) => {
    const key = createPublicKey(authorities[role]);
    requireMatch(key.asymmetricKeyType === "ed25519");
    return key.export({ type: "spki", format: "der" }).toString("hex");
  });
  requireMatch(new Set(keys).size === 3);
  for (const role of ["controller", "collector", "reviewer"]) {
    const signature = Buffer.from(signatures[role], "base64");
    requireMatch(
      signature.length === 64 &&
        signature.toString("base64") === signatures[role] &&
        verifySignature(
          null,
          manifestBytes(claims[role]),
          authorities[role],
          signature,
        ),
    );
  }
}

async function privateDirectory(path) {
  requireMatch(
    typeof path === "string" &&
      resolve(path) === path &&
      (await realpath(path)) === path,
  );
  const stat = await lstat(path);
  requireMatch(
    stat.isDirectory() &&
      stat.uid === process.getuid() &&
      (stat.mode & 0o7777) === 0o700,
  );
}

// Controller-owned, stationary input. Never open a URI or a path supplied by an index.
function privateSource(source) {
  const copy = structuredClone(source);
  requireMatch(copy.artifacts instanceof Map);
  for (const [uri, bytes] of copy.artifacts) {
    requireMatch(bytes instanceof Uint8Array);
    copy.artifacts.set(uri, Buffer.from(bytes));
  }
  return copy;
}

async function expectedFiles({
  publication,
  control,
  identity,
  profile,
  attemptedAt,
  binding,
  upload,
  artifacts,
  proofBytes,
  returnProof,
  signatures,
  authorities,
}) {
  const { runSha256, pins, candidateSha } = control;
  requireMatch(
    control.cleanupConclusion === "success" && control.conclusion === "success",
  );
  for (const kind of ["", "runs", "plans", "cases"])
    await privateDirectory(join(publication, kind));
  const { run, plan, cases } = await readBundle(publication, runSha256, pins);
  const bundle = { run, plan, cases };
  requireMatch(
    run.scope.candidateSha === candidateSha && run.scope.profile === profile,
  );
  requireMatch(
    cases.length === 1 &&
      cases[0].caseId === "VA-B01" &&
      cases[0].status === "pass" &&
      cases[0].evidenceLabel === LIVE,
  );
  const { observed, correlation, endedAt } = cases[0].execution;
  requireMatch(
    typeof attemptedAt === "string" &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(attemptedAt) &&
      Number.isFinite(Date.parse(attemptedAt)) &&
      new Date(attemptedAt).toISOString() === attemptedAt &&
      Date.parse(attemptedAt) >= Date.parse(endedAt),
  );
  requireMatch(
    observed.db.receipts.length === 1 && observed.dispatch.length === 1,
  );
  const [receipt] = observed.db.receipts;
  const [dispatch] = observed.dispatch;
  requireMatch(
    receipt.receiptIdHash === dispatch.receiptIdHash &&
      receipt.operationIdHash === dispatch.operationIdHash &&
      receipt.entityIdHash === dispatch.orderIdHash &&
      dispatch.source === "formal_dispatch" &&
      observed.db.source === "formal_postgres_postgis" &&
      observed.db.workerSessionIdHash === correlation.workerSessionIdHash &&
      observed.sip.callIdHash === correlation.callIdHash &&
      observed.ari.callIdHash === correlation.callIdHash &&
      observed.worker.callIdHash === correlation.callIdHash &&
      observed.worker.sessionIdHash === correlation.workerSessionIdHash &&
      observed.media.callIdHash === correlation.callIdHash,
  );
  // DEV-35 only yields 'verified' after the native, PBX, UA, API and DB
  // observations and independent recognition agree. Its diagnostic and
  // simulation branches MUST NOT be promoted by the archive.
  requireMatch(
    returnProof?.status === "verified" &&
      returnProof.statement === "order_created_dispatch_pending" &&
      returnProof.caseResult === null &&
      returnProof.livePasses === 0 &&
      returnProof.evidence?.candidateSha === candidateSha &&
      returnProof.evidence?.run_sha256 === binding.runIdSha256 &&
      returnProof.evidence?.call_sha256 === binding.callSha256 &&
      returnProof.evidence?.session_sha256 === binding.sessionSha256 &&
      returnProof.evidence?.receipt_sha256 === binding.receiptIdSha256 &&
      returnProof.evidence?.work_sha256 === binding.workSha256 &&
      ["pending", "leased"].includes(
        returnProof.evidence?.dispatch_at_speech,
      ) &&
      returnProof.evidence?.task_after_hangup === "pending_acceptance" &&
      returnProof.evidence?.booking_status === "created" &&
      [
        "pcap_sha256",
        "ua_sha256",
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
      ].every((field) => /^[a-f0-9]{64}$/u.test(returnProof.evidence[field])) &&
      [
        "api_ms",
        "speech_start_ms",
        "speech_end_ms",
        "before_ms",
        "after_ms",
      ].every(
        (field) =>
          Number.isSafeInteger(returnProof.evidence[field]) &&
          returnProof.evidence[field] >= 0,
      ) &&
      returnProof.evidence.speech_start_ms <
        returnProof.evidence.speech_end_ms &&
      returnProof.evidence.before_ms <= returnProof.evidence.after_ms,
  );
  requireMatch(
    binding.runIdHash === run.runIdHash &&
      binding.callIdHash === correlation.callIdHash &&
      binding.workerSessionIdHash === correlation.workerSessionIdHash &&
      binding.receiptIdHash === receipt.receiptIdHash &&
      binding.operationIdHash === receipt.operationIdHash &&
      binding.orderIdHash === receipt.entityIdHash &&
      binding.workIdHash === dispatch.outboxWorkIdHash &&
      binding.runIdSha256 === digestBytes(Buffer.from(binding.runId)) &&
      binding.callSha256 === digestBytes(Buffer.from(binding.callId)) &&
      binding.sessionSha256 === digestBytes(Buffer.from(binding.sessionId)) &&
      binding.receiptIdSha256 === digestBytes(Buffer.from(binding.receiptId)) &&
      binding.workSha256 === digestBytes(Buffer.from(binding.workId)) &&
      binding.runIdSha256 === returnProof.evidence.run_sha256 &&
      binding.callSha256 === returnProof.evidence.call_sha256 &&
      binding.sessionSha256 === returnProof.evidence.session_sha256,
  );
  requireMatch(
    run.cases[0].review?.verdict === "approved" &&
      run.cases[0].review?.reviewedCaseSha256 === manifestSha256(cases[0]) &&
      binding.reviewSha256 === manifestSha256(run.cases[0].review) &&
      binding.semanticReviewsSha256 ===
        manifestSha256(cases[0].semanticReviews) &&
      binding.collectorIdHash === cases[0].execution.collectorIdHash,
  );
  requireMatch(
    binding.receiptSha256 === manifestSha256(receipt) &&
      binding.dispatchSha256 === manifestSha256(dispatch),
  );
  // Require a closed private set of the return-check inputs, not just the
  // outcome it reports. The collector and reviewer both attest the exact
  // original bytes. These files never enter the public upload or report map.
  requireMatch(
    proofBytes instanceof Map && proofBytes.size === PROOF_FIELDS.length,
  );
  const proofFiles = new Map();
  const proofManifest = [];
  for (const field of PROOF_FIELDS) {
    const bytes = Map.prototype.get.call(proofBytes, field);
    requireMatch(bytes instanceof Uint8Array && bytes.length > 0);
    const sha256 = digestBytes(bytes);
    if (field.endsWith("_sha256"))
      requireMatch(sha256 === returnProof.evidence[field]);
    const file = `${sha256}.proof`;
    requireMatch(!proofFiles.has(file));
    proofFiles.set(file, Buffer.from(bytes));
    proofManifest.push({ field, sha256 });
  }
  const proofManifestSha256 = manifestSha256(proofManifest);
  const claims = {
    controller: {
      control,
      identity,
      profile,
      attemptedAt,
      runSha256,
      returnSha256: manifestSha256(returnProof),
      proofManifestSha256,
    },
    collector: {
      runSha256,
      caseSha256: manifestSha256(cases[0]),
      executionSha256: manifestSha256(cases[0].execution),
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
  authenticate(authorities, signatures, claims);
  const verified = await verifyBundleArtifacts(bundle, pins, (uri) =>
    Map.prototype.get.call(artifacts, uri),
  );
  requireMatch(
    verified.runSha256 === runSha256 &&
      verified.verifiedArtifactCount === artifacts.size &&
      verified.scopeSha256 === pins.scopeSha256 &&
      verified.planSha256 === pins.planSha256,
  );
  const summary = await verifyUploadSummary(
    control,
    { ...identity, bundle },
    artifacts,
    upload,
  );
  requireMatch(summary.summaryVerified === true && summary.livePasses === 0);
  requireMatch(proofFiles.size === PROOF_FIELDS.length);
  const index = {
    version: 1,
    audioAttempts: [
      { candidateSha, profile, attemptedAt, pins, runSha256, bundle },
    ],
    artifacts: [],
  };
  const files = new Map();
  for (const [immutable_ref, bytes] of artifacts) {
    const sha256 = digestBytes(bytes);
    const file = sha256 + ".bin";
    requireMatch(!files.has(file));
    files.set(file, bytes);
    index.artifacts.push({ immutable_ref, sha256, file });
  }
  index.artifacts.sort((a, b) => (a.sha256 < b.sha256 ? -1 : 1));
  for (const [name, bytes] of proofFiles) {
    requireMatch(!files.has(name));
    files.set(name, bytes);
  }
  files.set("index.json", Buffer.from(JSON.stringify(index)));
  return files;
}

async function compare(directory, files) {
  await privateDirectory(directory);
  requireMatch((await readdir(directory)).length === files.size);
  for (const [name, expected] of files) {
    const path = join(directory, name);
    const info = await lstat(path);
    requireMatch(info.isFile() && info.nlink === 1);
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      requireMatch(
        stat.isFile() &&
          stat.dev === info.dev &&
          stat.ino === info.ino &&
          stat.nlink === 1 &&
          stat.uid === process.getuid() &&
          (stat.mode & 0o7777) === 0o600 &&
          stat.size === expected.length,
      );
      requireMatch((await file.readFile()).equals(expected));
    } finally {
      await file.close();
    }
  }
}

async function inspect(directory, files) {
  await compare(directory, files);
  const report = await runReport([directory]);
  requireMatch(report.status === 0);
  const result = JSON.parse(report.stdout);
  const scopes = result.cases.find((c) => c.caseId === "VA-B01").byScope;
  requireMatch(
    result.denominator === 86 &&
      result.liveAuthorized === false &&
      result.livePasses === 0,
  );
  requireMatch(
    scopes.length === 1 &&
      scopes[0].attempts.length === 1 &&
      scopes[0].attempts[0].artifactsVerified === true,
  );
  await compare(directory, files);
  return Object.freeze({
    archiveVerified: true,
    artifactCount: files.size - 1 - PROOF_FIELDS.length,
    indexSha256: digestBytes(files.get("index.json")),
    liveAuthorized: false,
    livePasses: 0,
  });
}

// Only a private transport check. DEV-35 and release authorization remain separate.
export async function verifyBookingArchive(directory, source, trustedKeys) {
  try {
    return await inspect(
      directory,
      await expectedFiles({
        ...privateSource(source),
        authorities: structuredClone(trustedKeys),
      }),
    );
  } catch {
    throw new Error("invalid_booking_archive");
  }
}

export async function stageBookingArchive(parent, source, trustedKeys) {
  let directory;
  let published;
  try {
    // Capture the control and evidence together before the first await. In
    // particular, never read the caller's mutable runSha256 after validating
    // its snapshot: it also determines the published path and dedup key.
    const snapshot = privateSource(source);
    const files = await expectedFiles({
      ...snapshot,
      authorities: structuredClone(trustedKeys),
    });
    await privateDirectory(parent);
    // readBundle validates the snapped runSha256 as a 64-hex manifest digest.
    // Retrying this run rechecks the bytes and the formal report; a different
    // attempt cannot overwrite or count the same run a second time.
    const destination = join(parent, `booking-${snapshot.control.runSha256}`);
    try {
      await lstat(destination);
      return Object.freeze({
        directory: destination,
        ...(await inspect(destination, files)),
      });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    directory = await mkdtemp(join(parent, ".booking-staging-"));
    for (const [name, bytes] of files)
      await writeFile(join(directory, name), bytes, {
        flag: "wx",
        mode: 0o600,
      });
    await inspect(directory, files);
    await rename(directory, destination);
    directory = undefined;
    published = destination;
    const result = await inspect(destination, files);
    published = undefined;
    return Object.freeze({ directory: destination, ...result });
  } catch {
    if (directory || published) {
      try {
        await rm(directory ?? published, { recursive: true, force: true });
      } catch {
        throw new Error("booking_archive_cleanup_failed");
      }
    }
    throw new Error("invalid_booking_archive");
  }
}
