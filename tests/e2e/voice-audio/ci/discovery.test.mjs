import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { VERSION, manifestSha256 } from "../evidence/format.mjs";
import {
  buildOfflinePlan,
  discoverOfflineFiles,
  verifyOfflineReport,
} from "./discovery.mjs";

const root = "tests/e2e/voice-audio";
const mapping = root + "/case-map/case-map.test.mjs";
const provider = root + "/provider/native-tool-events.test.ts";
const candidateSha = "ab".repeat(20);

// Reduced collection and reporter fixtures. The repeated title and two task
// ids reproduce the real it.each collision in native-tool-events.test.ts.
const title = "rejects an invalid atMs (%p) rather than silently accepting it";
const suite = "projectNativeToolEvidenceEvent";
function selection() {
  return {
    candidateSha,
    files: [provider, mapping],
    tests: [
      { file: provider, testId: "1092417162_0_10", namePath: [suite, title] },
      { file: provider, testId: "1092417162_0_11", namePath: [suite, title] },
      { file: mapping, namePath: ["rejects invalid audio reference"] },
    ],
    missingModules: ["SCENARIO", "RTP"],
  };
}
const expected = buildOfflinePlan(selection());
function report() {
  return {
    status: "passed",
    candidateSha,
    planSha256: expected.planSha256,
    files: [
      { file: mapping, status: "passed" },
      { file: provider, status: "passed" },
    ],
    tests: [
      {
        file: provider,
        namePath: [suite, title],
        testId: "1092417162_0_11",
        status: "passed",
      },
      {
        file: mapping,
        namePath: ["rejects invalid audio reference"],
        status: "passed",
      },
      {
        file: provider,
        namePath: [suite, title],
        testId: "1092417162_0_10",
        status: "passed",
      },
    ],
  };
}

function rejectsReport(mutate, ...issues) {
  const actual = report();
  mutate(actual);
  const result = verifyOfflineReport(expected, actual);
  assert.equal(result.offlinePassed, false);
  assert.deepEqual(result.issues, issues);
  assert.equal(result.expected, 3);
  return result;
}

test("discovers merged suites and corpus without double-counting wrappers or hosted PG", () => {
  const paths = [root, "tests/fixtures/voice-audio-e2e"].flatMap((dir) =>
    readdirSync(new URL("../../../../" + dir, import.meta.url), {
      recursive: true,
    }).map((path) => dir + "/" + path),
  );
  const files = discoverOfflineFiles(paths);
  assert.deepEqual(discoverOfflineFiles(paths.toReversed()), files);
  for (const path of [
    mapping,
    provider,
    root + "/api-db/dispatch.test.ts",
    root + "/evidence/evidence.test.mjs",
    root + "/sip-ua-preflight/config.test.mjs",
    root + "/sip-ua-spike/test_spike.py",
    "tests/fixtures/voice-audio-e2e/corpus.test.mjs",
  ])
    assert.ok(files.includes(path), path);
  assert.ok(!files.some((file) => /\.(hosted|node)\.test\.ts$/u.test(file)));
  assert.throws(
    () => discoverOfflineFiles([mapping, mapping]),
    /duplicate_identity/,
  );
  assert.throws(
    () =>
      discoverOfflineFiles([
        mapping,
        root + "/sip-ua-preflight/config.node.test.ts",
      ]),
    /missing_wrapped_suite/,
  );
  assert.throws(
    () =>
      discoverOfflineFiles([
        root + "/api-db/fixture.hosted.test.ts",
        "tests/unit/a.test.ts",
      ]),
    /no_offline_files/,
  );
});

test("pins CASE-MAP and evidence v2 without awarding formal cases, independent of input order or mutation", () => {
  const source = selection();
  const original = structuredClone(source);
  const snapshot = buildOfflinePlan(source);
  assert.deepEqual(source, original);
  source.files.reverse();
  source.tests.reverse();
  source.missingModules.reverse();
  assert.deepEqual(buildOfflinePlan(source), snapshot);
  source.tests[0].namePath.pop();
  source.files.pop();
  source.missingModules.pop();
  assert.deepEqual(snapshot, expected);
  const map = loadCaseMap();
  assert.equal(snapshot.plan.caseMapSha256, manifestSha256(map));
  assert.equal(snapshot.plan.fixtureSha256, map.fixture.sha256);
  assert.equal(snapshot.plan.evidenceVersion, VERSION);
  assert.equal(snapshot.planSha256, manifestSha256(snapshot.plan));
  assert.equal(snapshot.plan.kind, "voice_audio_offline");
  assert.ok(map.cases.every((row) => row.harness_status === "not_run"));
});

test("rejects empty, incomplete, duplicate, unqualified or result-derived expectations", () => {
  for (const mutate of [
    (s) => (s.files = []),
    (s) => (s.tests = []),
    (s) => s.tests.pop(),
    (s) => s.files.pop(),
    (s) => s.files.push(mapping),
    (s) => s.tests.push(s.tests[0]),
    (s) => (s.tests[0].namePath = []),
    (s) => (s.tests[1].namePath = [" "]),
    (s) => delete s.tests[0].testId,
    (s) => s.tests.push({ ...s.tests[0], namePath: ["other"] }),
    (s) => (s.tests = report().tests),
    (s) => (s.candidateSha = "ab12345"),
    (s) => delete s.missingModules,
    (s) => s.files.push(root + "/api-db/fixture.hosted.test.ts"),
  ]) {
    const input = selection();
    mutate(input);
    assert.throws(() => buildOfflinePlan(input), { name: "EvidenceError" });
  }
});

test("matching collection rows cannot admit a noncanonical path into the plan", () => {
  for (const file of [
    root + "/ci.v2/../語音.test.mjs",
    root + "/ci.v2//語音.test.mjs",
    root + "/ci.v2/語音.hosted.test.mjs",
    root + "-other/ci.v2/語音.test.mjs",
  ]) {
    const input = selection();
    input.files.push(file);
    input.tests.push({ file, namePath: ["check"] });
    assert.throws(() => buildOfflinePlan(input), /non_offline_file/);
  }
});

test("a complete reordered report passes offline with outstanding modules intact", () => {
  const actual = report();
  const before = structuredClone(actual);
  assert.deepEqual(verifyOfflineReport(structuredClone(expected), actual), {
    offlinePassed: true,
    expected: 3,
    executed: 3,
    passed: 3,
    failed: 0,
    skipped: 0,
    todo: 0,
    cancelled: 0,
    missing: { modules: ["RTP", "SCENARIO"], files: [], tests: [] },
    issues: [],
  });
  assert.deepEqual(actual, before);
});

test("file receipts are checked even when every individual result passes", () => {
  const missing = rejectsReport((r) => r.files.pop(), "missing_file");
  assert.deepEqual(missing.missing.files, [provider]);
  rejectsReport(
    (r) => (r.files[1] = r.files[0]),
    "duplicate_file",
    "missing_file",
  );
  rejectsReport(
    (r) => r.files.push({ file: "other", status: "passed" }),
    "unexpected_file",
  );
  rejectsReport((r) => (r.files[0].status = "failed"), "file_not_passed");
  rejectsReport((r) => (r.status = "cancelled"), "run_not_passed");
});

test("empty and shortened reports never reduce the independent denominator", () => {
  const empty = rejectsReport(
    (r) => {
      r.files = [];
      r.tests = [];
    },
    "missing_file",
    "missing_test",
  );
  assert.equal(empty.executed, 0);
  assert.deepEqual(empty.missing.tests, expected.plan.tests);
  const short = rejectsReport((r) => r.tests.pop(), "missing_test");
  assert.equal(short.executed, 2);
  assert.equal(short.passed, 2);
  assert.deepEqual(short.missing.tests, [selection().tests[0]]);
});

test("a same-count substitution with an identical title cannot hide a missing task id", () => {
  const result = rejectsReport(
    (r) => (r.tests[2] = r.tests[0]),
    "duplicate_test",
    "missing_test",
  );
  assert.deepEqual(result.missing.tests, [selection().tests[0]]);
  assert.equal(result.passed, 1);
  rejectsReport((r) => r.tests.push(r.tests[0]), "duplicate_test");
});

test("file, ancestor segments, leaf and task id all participate in identity", () => {
  for (const mutate of [
    (r) => (r.tests[0].namePath = [title]),
    (r) => (r.tests[0].namePath = [suite + " " + title]),
    (r) => (r.tests[0].namePath[1] = "unknown"),
    (r) => (r.tests[0].testId = "1092417162_0_12"),
    (r) => (r.tests[1].file = root + "/evidence/evidence.test.mjs"),
  ])
    rejectsReport(mutate, "missing_test", "unexpected_test");
  rejectsReport(
    (r) => r.tests.push({ ...r.tests[1], namePath: ["extra"] }),
    "unexpected_test",
  );
});

for (const status of [
  "skipped",
  "skip",
  "todo",
  "cancelled",
  "failed",
  "not_run",
  "unknown",
]) {
  test("a passing file and run cannot override a test marked " + status, () => {
    const result = rejectsReport(
      (r) => (r.tests[0].status = status),
      "test_not_passed",
    );
    assert.equal(result.executed, status === "failed" ? 3 : 2);
    assert.equal(result.passed, 2);
    assert.equal(result.skipped, Number(status === "skipped"));
    assert.equal(result.todo, Number(status === "todo"));
    assert.equal(result.cancelled, Number(status === "cancelled"));
    assert.equal(result.failed, Number(status === "failed"));
  });
}

test("foreign candidates and rehashed subsets earn no credit against the original pin", () => {
  const wrong = rejectsReport(
    (r) => (r.candidateSha = "cd".repeat(20)),
    "candidate_mismatch",
    "missing_file",
    "missing_test",
  );
  assert.equal(wrong.passed, 0);
  const other = selection();
  other.tests.shift();
  const subset = buildOfflinePlan(other);
  const stale = rejectsReport(
    (r) => {
      r.tests.pop();
      r.planSha256 = subset.planSha256;
    },
    "missing_file",
    "missing_test",
    "plan_mismatch",
  );
  assert.equal(stale.executed, 0);
  const changed = structuredClone(expected);
  changed.plan.missingModules.pop();
  assert.throws(
    () => verifyOfflineReport(changed, report()),
    /digest_mismatch/,
  );
});

test("rejects malformed or contradictory reports, including aggregate-only results", () => {
  for (const mutate of [
    (r) => delete r.tests,
    (r) => delete r.files,
    (r) => delete r.tests[0].status,
    (r) => (r.tests[0].skip = true),
    (r) => (r.tests[1].status = true),
    (r) => (r.planSha256 = "bad"),
    (r) => (r.success = true),
  ]) {
    const actual = report();
    mutate(actual);
    assert.throws(() => verifyOfflineReport(expected, actual), {
      name: "EvidenceError",
    });
  }
});
