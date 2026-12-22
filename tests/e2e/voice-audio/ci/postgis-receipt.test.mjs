import assert from "node:assert/strict";
import { test } from "node:test";
import { artifactRef, digestBytes } from "../evidence/format.mjs";
import { verifyPostgisReceipt } from "./postgis-receipt.mjs";

// Actual sanitized output of test_hosted_report_and_receipt_gate in
// tools/ci/test_voice_audio_pr_checks.py, including its final newline.
const original = `{
  "sourceSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "workflowRunId": "123",
  "workflowRunAttempt": "1",
  "job": "voice-audio-d1",
  "passed": 1,
  "receiptSha256": "439c9dd71e5f35aaa05d6c9e7f6adec5d4b40474cb543fd46746968188edc3d5",
  "schema": {
    "postgres": "16.13",
    "postgis": "3.4.4",
    "migrationCount": 2,
    "migrationSha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  }
}
`;
const sha = "a".repeat(40);
const otherSha = "b".repeat(40);
const artifactSha256 =
  "a5e2574647cba09c5f4ea43a17c38a147b80a7ec006a6a54a3763c60a2c2e0a9";
const receiptSha256 =
  "439c9dd71e5f35aaa05d6c9e7f6adec5d4b40474cb543fd46746968188edc3d5";

function fixture() {
  const control = {
    candidateSha: sha,
    checkoutSha: sha,
    workerSha: sha,
    apiSha: sha,
    schemaSha: sha,
    workflowRunId: "123",
    workflowRunAttempt: "1",
    artifactId: "456",
    artifact: artifactRef(artifactSha256),
    receiptSha256,
    schema: {
      postgres: "16.13",
      postgis: "3.4.4",
      migrationCount: 2,
      migrationSha256: "c".repeat(64),
    },
  };
  const job = {
    workflowRunId: "123",
    workflowRunAttempt: "1",
    job: "voice-audio-d1",
    conclusion: "success",
  };
  const file = { name: "voice-audio-d1.json", bytes: Buffer.from(original) };
  const upload = {
    id: "456",
    name: `voice-audio-d1-${sha}-123-1`,
    expired: false,
    files: [file],
  };
  const source = {
    workflowRunId: "123",
    workflowRunAttempt: "1",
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
  return { control, source, job, upload, file };
}

function denied({ control, source }, reason) {
  const result = verifyPostgisReceipt(control, source);
  assert.equal(result.realDbPassed, false);
  assert.equal(result.passed, 0);
  assert.equal(result.profile, "D1_real_db");
  assert.ok(result.reason && result.path);
  if (reason) assert.equal(result.reason, reason);
  return result;
}

// Give malformed evidence its own correct file digest so that semantic
// checks must reject it even when transport integrity is intact.
function stage(input, text) {
  input.file.bytes = Buffer.from(text);
  input.control.artifact = artifactRef(digestBytes(input.file.bytes));
}

test("the CI producer's single sanitized assertion matches both independent digests", () => {
  const { control, source, file } = fixture();
  assert.notEqual(receiptSha256, artifactSha256);
  for (const bytes of [file.bytes, new Uint8Array(file.bytes)]) {
    file.bytes = bytes;
    assert.deepEqual(verifyPostgisReceipt(control, source), {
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
      artifactSha256,
      receiptSha256,
      schema: control.schema,
    });
  }
});

test("same head and run: an intact old attempt cannot stand in for the rerun", () => {
  const input = fixture();
  const { control, source, job, upload } = input;
  control.workflowRunAttempt = "2";
  denied(input, "attempt_mismatch");
  source.workflowRunAttempt = "2";
  denied(input, "attempt_mismatch");
  job.workflowRunAttempt = "2";
  denied(input, "artifact_mismatch");
  upload.name = `voice-audio-d1-${sha}-123-2`;
  control.artifactId = upload.id = "457";
  denied(input, "receipt_mismatch");
  stage(
    input,
    original.replace('"workflowRunAttempt": "1"', '"workflowRunAttempt": "2"'),
  );
  assert.equal(verifyPostgisReceipt(control, source).realDbPassed, true);
});

test("same artifact name and id: changed bytes fail even with identical JSON values", () => {
  const input = fixture();
  input.file.bytes = Buffer.from(original + " ");
  denied(input, "artifact_digest_mismatch");
  input.file.bytes = Buffer.from(original.replace("16.13", "16.14"));
  denied(input, "artifact_digest_mismatch");
  input.control.artifact = artifactRef(receiptSha256);
  input.file.bytes = Buffer.from(original);
  denied(input, "artifact_digest_mismatch");
});

test("independent PR, checkout, workflow, job, run and artifact identities must match", () => {
  for (const [target, changes] of Object.entries({
    control: {
      candidateSha: otherSha,
      checkoutSha: otherSha,
      workerSha: otherSha,
      apiSha: otherSha,
      schemaSha: otherSha,
      workflowRunId: "124",
      artifactId: "457",
    },
    source: {
      event: "workflow_dispatch",
      workflow: ".github/workflows/other.yml",
      prHeadSha: otherSha,
      checkoutSha: otherSha,
      workerSha: otherSha,
      apiSha: otherSha,
      schemaSha: otherSha,
      workflowRunId: "124",
      workflowRunAttempt: "2",
    },
    job: {
      job: "smoke-acceptance",
      workflowRunId: "124",
      workflowRunAttempt: "2",
    },
    upload: { id: "457", name: `voice-audio-d1-${sha}-124-1`, expired: true },
    file: { name: "other.json", bytes: original },
  })) {
    for (const [key, value] of Object.entries(changes)) {
      const input = fixture();
      input[target][key] = value;
      denied(input);
    }
  }
  const input = fixture();
  input.control.candidateSha =
    input.control.checkoutSha =
    input.control.workerSha =
    input.control.apiSha =
    input.control.schemaSha =
    input.source.prHeadSha =
    input.source.checkoutSha =
    input.source.workerSha =
    input.source.apiSha =
    input.source.schemaSha =
      "0".repeat(40);
  denied(input, "candidate_mismatch");
});

test("no implicit pins or successful defaults when proof is missing", () => {
  for (const target of ["control", "source", "job", "upload", "file"]) {
    for (const key of Object.keys(fixture()[target])) {
      const input = fixture();
      delete input[target][key];
      assert.ok(denied(input).path.endsWith("." + key));
    }
  }
  for (const key of Object.keys(fixture().control.schema)) {
    const input = fixture();
    delete input.control.schema[key];
    assert.equal(denied(input).path, "control.schema." + key);
  }
  for (const target of ["control", "source"]) {
    const input = fixture();
    input[target] = undefined;
    denied(input);
  }
});

test("empty and duplicate job, upload or archive member lists never earn credit", () => {
  for (const [target, key] of [
    ["source", "jobs"],
    ["source", "artifacts"],
    ["upload", "files"],
  ]) {
    const input = fixture();
    const rows = input[target][key];
    rows.push(rows[0]);
    denied(input, "invalid_list_size");
    rows.length = 0;
    denied(input, "invalid_list_size");
  }
});

test("failed, skipped, cancelled and unfinished source runs or jobs override a valid file", () => {
  for (const target of ["source", "job"]) {
    for (const value of [
      "failure",
      "skipped",
      "cancelled",
      "timed_out",
      "neutral",
      null,
    ]) {
      const input = fixture();
      input[target].conclusion = value;
      denied(input);
    }
  }
});

test("invalid identifiers and controlled references fail before scoring", () => {
  for (const key of ["workflowRunId", "workflowRunAttempt", "artifactId"]) {
    for (const value of ["", "0", "01", "-1", "1.0", 1, true]) {
      const input = fixture();
      input.control[key] = value;
      denied(input, "invalid_id");
    }
  }
  const input = fixture();
  input.control.artifact.uri = artifactRef(receiptSha256).uri;
  denied(input, "invalid_controlled_reference");
});

test("even matching file digests cannot validate a different assertion or schema", () => {
  for (const [key, value] of Object.entries({
    sourceSha: otherSha,
    workflowRunId: "124",
    workflowRunAttempt: 1,
    job: "other",
    receiptSha256: artifactSha256,
    postgres: "16.14",
    postgis: "3.4.5",
    migrationCount: 3,
    migrationSha256: "b".repeat(64),
    bookingReadbackSha256: "private-value",
  })) {
    const input = fixture();
    const evidence = JSON.parse(original);
    const target = Object.hasOwn(evidence.schema, key)
      ? evidence.schema
      : evidence;
    target[key] = value;
    stage(input, JSON.stringify(evidence, null, 2) + "\n");
    const result = denied(input, "receipt_mismatch");
    assert.ok(!JSON.stringify(result).includes("private-value"));
    delete target[key];
    stage(input, JSON.stringify(evidence, null, 2) + "\n");
    if (key !== "bookingReadbackSha256") denied(input, "receipt_mismatch");
  }
});

test("invalid engine versions, migration counts and digests fail even when pinned", () => {
  for (const [key, values] of Object.entries({
    postgres: ["16", "15.1", "16.13 (Debian)", "16.x"],
    postgis: ["3", "3.5.1", "3.4.x", null],
    migrationCount: [0, -1, 0.5, true, "2", Number.MAX_SAFE_INTEGER + 1],
    migrationSha256: ["a".repeat(63), "G".repeat(64)],
    receiptSha256: ["", "A".repeat(64)],
  })) {
    for (const value of values) {
      const input = fixture();
      const evidence = JSON.parse(original);
      if (key === "receiptSha256") {
        input.control[key] = evidence[key] = value;
      } else {
        input.control.schema[key] = evidence.schema[key] = value;
      }
      stage(input, JSON.stringify(evidence, null, 2) + "\n");
      denied(input);
    }
  }
});

test("missing, zero, extra, non-integer and duplicate assertions are never one pass", () => {
  for (const text of [
    "",
    "{}",
    original + original,
    original.replace('  "passed": 1,\n', ""),
    ...[
      "0",
      "2",
      "-1",
      "true",
      '"1"',
      "1.00000000000000001",
      '0, "passed": 1',
    ].map((count) => original.replace('"passed": 1', '"passed": ' + count)),
  ]) {
    const input = fixture();
    stage(input, text);
    denied(input, "receipt_mismatch");
  }
});
