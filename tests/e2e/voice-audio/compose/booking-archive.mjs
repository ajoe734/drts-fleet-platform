import { constants } from "node:fs";
import {
  lstat,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { verifyUploadSummary } from "../ci/upload-summary.mjs";
import { digestBytes, LIVE, manifestSha256 } from "../evidence/format.mjs";
import { readBundle, verifyBundleArtifacts } from "../evidence/store.mjs";
import { runReport } from "../../../unit/voice-audio-report/run-report.mjs";

function requireMatch(ok) {
  if (!ok) throw new Error("invalid_booking_archive");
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
  requireMatch(Date.parse(attemptedAt) >= Date.parse(endedAt));
  requireMatch(
    observed.db.receipts.length === 1 && observed.dispatch.length === 1,
  );
  const [receipt] = observed.db.receipts;
  const [dispatch] = observed.dispatch;
  requireMatch(
    receipt.receiptIdHash === dispatch.receiptIdHash &&
      receipt.operationIdHash === dispatch.operationIdHash,
  );
  requireMatch(
    binding.callIdHash === correlation.callIdHash &&
      binding.workerSessionIdHash === correlation.workerSessionIdHash,
  );
  requireMatch(binding.reviewSha256 === manifestSha256(run.cases[0].review));
  requireMatch(
    binding.receiptSha256 === manifestSha256(receipt) &&
      binding.dispatchSha256 === manifestSha256(dispatch),
  );
  const verified = await verifyBundleArtifacts(bundle, pins, (uri) =>
    artifacts.get(uri),
  );
  requireMatch(
    verified.runSha256 === runSha256 &&
      verified.verifiedArtifactCount === artifacts.size,
  );
  const summary = await verifyUploadSummary(
    control,
    { ...identity, bundle },
    artifacts,
    upload,
  );
  requireMatch(summary.summaryVerified === true && summary.livePasses === 0);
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
      scopes[0].fullyAccepted === false &&
      scopes[0].attempts.length === 1 &&
      scopes[0].attempts[0].artifactsVerified === true,
  );
  await compare(directory, files);
  return Object.freeze({
    archiveVerified: true,
    artifactCount: files.size - 1,
    indexSha256: digestBytes(files.get("index.json")),
    liveAuthorized: false,
    livePasses: 0,
  });
}

// Only a private transport check. DEV-35 and release authorization remain separate.
export async function verifyBookingArchive(directory, source) {
  try {
    return await inspect(directory, await expectedFiles(privateSource(source)));
  } catch {
    throw new Error("invalid_booking_archive");
  }
}

export async function stageBookingArchive(parent, source) {
  let directory;
  try {
    const files = await expectedFiles(privateSource(source));
    await privateDirectory(parent);
    directory = await mkdtemp(join(parent, "booking-"));
    for (const [name, bytes] of files)
      await writeFile(join(directory, name), bytes, {
        flag: "wx",
        mode: 0o600,
      });
    return Object.freeze({ directory, ...(await inspect(directory, files)) });
  } catch {
    if (directory) {
      try {
        await rm(directory, { recursive: true, force: true });
      } catch {
        throw new Error("booking_archive_cleanup_failed");
      }
    }
    throw new Error("invalid_booking_archive");
  }
}
