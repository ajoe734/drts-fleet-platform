import {
  EvidenceError,
  check,
  commitSha,
  controlledArtifact,
  hash,
  list,
  oneOf,
  positive,
  shape,
} from "../evidence/format.mjs";
import { verifyArtifactBytes } from "../evidence/store.mjs";

const job = "voice-audio-d1";
const profile = "D1_real_db";
const ZERO_SHA = "0".repeat(40);
const revisionKeys = Object.freeze([
  "candidateSha",
  "checkoutSha",
  "workerSha",
  "apiSha",
  "schemaSha",
]);
const sourceRevisionKeys = Object.freeze([
  "prHeadSha",
  "checkoutSha",
  "workerSha",
  "apiSha",
  "schemaSha",
]);
const componentRevisions = {
  checkoutSha: commitSha,
  workerSha: commitSha,
  apiSha: commitSha,
  schemaSha: commitSha,
};
const identifier = (value, path) =>
  check(
    typeof value === "string" && /^[1-9][0-9]*$/u.test(value),
    path,
    "invalid_id",
  );
const attempt = {
  workflowRunId: identifier,
  workflowRunAttempt: identifier,
};
const version = (pattern) => (value, path) =>
  check(
    typeof value === "string" && pattern.test(value),
    path,
    "invalid_version",
  );

// The controller retains these pins independently of the later download.
// Engine series follow the service image postgis/postgis:16-3.4 in ci.yml.
const pins = shape({
  candidateSha: commitSha,
  ...componentRevisions,
  ...attempt,
  artifactId: identifier,
  artifact: controlledArtifact,
  receiptSha256: hash,
  schema: shape({
    postgres: version(/^16\.[0-9]+$/u),
    postgis: version(/^3\.4\.[0-9]+$/u),
    migrationCount: positive,
    migrationSha256: hash,
  }),
});

const file = shape({
  name: oneOf("voice-audio-d1.json"),
  bytes: (value, path) =>
    check(value instanceof Uint8Array, path, "expected_bytes"),
});
const upload = shape({
  id: identifier,
  name: (value, path) => check(typeof value === "string", path, "missing_name"),
  expired: oneOf(false),
  files: list(file, 1, 1),
});
const sourceJob = shape({
  ...attempt,
  job: oneOf(job),
  conclusion: oneOf("success"),
});
const sourceRun = shape({
  ...attempt,
  event: oneOf("pull_request"),
  workflow: oneOf(".github/workflows/ci.yml"),
  prHeadSha: commitSha,
  ...componentRevisions,
  conclusion: oneOf("success"),
  jobs: list(sourceJob, 1, 1),
  artifacts: list(upload, 1, 1),
});

// ci.yml writes json.dumps(evidence, indent=2) + LF. Every allowed string
// is ASCII. Reconstructing the exact file also excludes duplicate JSON keys,
// rounded numeric literals, raw fixture fields and extra assertions.
function expectedBytes(control) {
  const { postgres, postgis, migrationCount, migrationSha256 } = control.schema;
  const evidence = {
    sourceSha: control.candidateSha,
    workflowRunId: control.workflowRunId,
    workflowRunAttempt: control.workflowRunAttempt,
    job,
    passed: 1,
    receiptSha256: control.receiptSha256,
    schema: { postgres, postgis, migrationCount, migrationSha256 },
  };
  return Buffer.from(JSON.stringify(evidence, null, 2) + "\n");
}

// Both inputs come from the controller. Preserve all matching job, artifact
// and archive member occurrences. Never infer the source from this process.
export function verifyPostgisReceipt(control, source) {
  try {
    pins(control, "control");
    sourceRun(source, "source");
    const {
      candidateSha,
      checkoutSha,
      workerSha,
      apiSha,
      schemaSha,
      workflowRunId,
      workflowRunAttempt,
      artifactId,
    } = control;
    check(
      candidateSha !== ZERO_SHA &&
        revisionKeys.every((key) => control[key] === candidateSha),
      "control",
      "candidate_mismatch",
    );
    check(
      sourceRevisionKeys.every((key) => source[key] === candidateSha),
      "source",
      "candidate_mismatch",
    );
    const [execution] = source.jobs;
    check(
      source.workflowRunId === workflowRunId &&
        source.workflowRunAttempt === workflowRunAttempt &&
        execution.workflowRunId === workflowRunId &&
        execution.workflowRunAttempt === workflowRunAttempt,
      "source",
      "attempt_mismatch",
    );
    const [artifact] = source.artifacts;
    check(
      artifact.id === artifactId &&
        artifact.name ===
          `${job}-${candidateSha}-${workflowRunId}-${workflowRunAttempt}`,
      "source.artifacts",
      "artifact_mismatch",
    );
    const snapshot = Buffer.from(artifact.files[0].bytes);
    verifyArtifactBytes(control.artifact, snapshot);
    check(
      snapshot.equals(expectedBytes(control)),
      "artifact",
      "receipt_mismatch",
    );
    return {
      profile,
      realDbPassed: true,
      passed: 1,
      candidateSha,
      checkoutSha,
      workerSha,
      apiSha,
      schemaSha,
      workflowRunId,
      workflowRunAttempt,
      artifactId,
      artifactSha256: control.artifact.sha256,
      receiptSha256: control.receiptSha256,
      schema: { ...control.schema },
    };
  } catch (error) {
    const known = error instanceof EvidenceError;
    return {
      profile,
      realDbPassed: false,
      passed: 0,
      path: known ? error.path : "input",
      reason: known ? error.code : "invalid_input",
    };
  }
}
