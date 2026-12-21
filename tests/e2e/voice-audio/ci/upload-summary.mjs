import { scanObjectForDeniedPatterns } from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  VERSION,
  check,
  commitSha,
  hash,
  integer,
  manifestBytes,
  oneOf,
  shape,
} from "../evidence/format.mjs";
import { verifyBundleArtifacts } from "../evidence/store.mjs";

const ZERO_SHA = "0".repeat(40);
const revisionKeys = Object.freeze([
  "candidateSha",
  "checkoutSha",
  "workerSha",
  "apiSha",
  "schemaSha",
]);
const identifier = (value, path) =>
  check(
    typeof value === "string" && /^[1-9][0-9]*$/u.test(value),
    path,
    "invalid_id",
  );
const identity = {
  candidateSha: commitSha,
  checkoutSha: commitSha,
  workerSha: commitSha,
  apiSha: commitSha,
  schemaSha: commitSha,
  workflowRunId: identifier,
  workflowRunAttempt: identifier,
};
const conclusion = oneOf(
  "success",
  "failure",
  "cancelled",
  "timed_out",
  "skipped",
);
const controlShape = shape({
  ...identity,
  pins: shape({ scopeSha256: hash, planSha256: hash }),
  runSha256: hash,
  retentionDays: integer(1, 7),
  conclusion,
  cleanupConclusion: oneOf("success"),
});
const supplied = (value, path) =>
  check(value !== undefined, path, "missing_input");
const sourceShape = shape({
  ...identity,
  bundle: shape({ run: supplied, plan: supplied, cases: supplied }),
});

const noCredit = Object.freeze({ liveAuthorized: false, livePasses: 0 });

async function prepare(control, source, artifacts, compare, proposed) {
  let reason = "invalid_control";
  let originalConclusion = null;
  try {
    const locked = structuredClone(control);
    conclusion(locked.conclusion, "conclusion");
    originalConclusion = locked.conclusion;
    controlShape(locked, "control");
    const {
      candidateSha,
      checkoutSha,
      workerSha,
      apiSha,
      schemaSha,
      workflowRunId,
      workflowRunAttempt,
      retentionDays,
      pins,
      runSha256,
    } = locked;

    reason = "source_mismatch";
    const observed = structuredClone(source);
    sourceShape(observed, "source");
    const { bundle } = observed;
    check(
      candidateSha !== ZERO_SHA &&
        revisionKeys.every((key) => locked[key] === candidateSha) &&
        Object.keys(identity).every((key) => observed[key] === locked[key]) &&
        bundle.run.scope.candidateSha === candidateSha,
      "source",
      reason,
    );

    // Compare the proposal as supplied, even if its owner edits it during
    // asynchronous resolution. Missing proposals never enter the build path.
    reason = "upload_mismatch";
    const proposedBytes = compare ? manifestBytes(proposed) : null;

    reason = "artifact_unverified";
    // Only the controller's staged bytes. Never fetch a URI, invoke a supplied
    // resolver or take an attestation from the proposed upload.
    const verified = await verifyBundleArtifacts(bundle, pins, (uri) => {
      const bytes = Map.prototype.get.call(artifacts, uri);
      check(bytes instanceof Uint8Array, "artifact", "expected_bytes");
      return Buffer.from(bytes);
    });
    check(
      verified.runSha256 === runSha256 &&
        verified.verifiedArtifactCount === artifacts.size,
      "artifact",
      reason,
    );

    reason = "privacy_denied";
    const { pass, fail, blocked, not_run } = verified.counts;
    const summary = {
      evidenceVersion: VERSION,
      candidateSha,
      checkoutSha,
      workerSha,
      apiSha,
      schemaSha,
      workflowRunId,
      workflowRunAttempt,
      retentionDays,
      originalConclusion,
      runSha256,
      scopeSha256: verified.scopeSha256,
      planSha256: verified.planSha256,
      evidenceClass: verified.evidenceClass,
      verifiedArtifactCount: verified.verifiedArtifactCount,
      denominator: verified.denominator,
      counts: { pass, fail, blocked, not_run },
      ...noCredit,
    };
    const upload = Object.freeze({
      name: `voice-audio-${candidateSha}-${workflowRunId}-${workflowRunAttempt}`,
      retentionDays,
      json: manifestBytes(summary).toString("utf8"),
    });
    check(
      scanObjectForDeniedPatterns({ summary, upload }).ok,
      "upload",
      reason,
    );

    // Exact comparison also rejects duplicate JSON keys and a renamed or
    // extended envelope. Return only our immutable reconstruction.
    if (compare) {
      reason = "upload_mismatch";
      check(manifestBytes(upload).equals(proposedBytes), "upload", reason);
    }
    return { ...noCredit, originalConclusion, summaryVerified: true, upload };
  } catch {
    return { ...noCredit, originalConclusion, summaryVerified: false, reason };
  }
}

export function buildUploadSummary(control, source, artifacts) {
  return prepare(control, source, artifacts, false);
}

export function verifyUploadSummary(control, source, artifacts, proposed) {
  return prepare(control, source, artifacts, true, proposed);
}
