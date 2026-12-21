import { loadCaseMap } from "../case-map/case-map.mjs";
import {
  VERSION,
  check,
  commitSha,
  fixtureSha256,
  hash,
  list,
  manifestSha256,
  shape,
  slug,
} from "../evidence/format.mjs";

// Pin the merged mapping as context only. Its cases are never test results.
const caseMap = loadCaseMap();
check(caseMap.fixture.sha256 === fixtureSha256, "fixture", "digest_mismatch");
const context = {
  kind: "voice_audio_offline",
  evidenceVersion: VERSION,
  fixtureSha256,
  caseMapSha256: manifestSha256(caseMap),
};

const text = (value, path) =>
  check(typeof value === "string" && value.trim() !== "", path, "empty_value");
// Vitest's expanded it.each rows can have identical suite and leaf names.
// Keep the native task id as well as the unjoined title segments.
function testRow(fields) {
  const identity = { file: text, namePath: list(text, 1), ...fields };
  const named = shape(identity);
  const vitest = shape({ ...identity, testId: text });
  return (row, path) => {
    const validate =
      typeof row?.file === "string" && row.file.endsWith(".test.ts")
        ? vitest
        : named;
    validate(row, path);
    // A Python TestCase.id() is opaque. Accepting dotted segments as a
    // second spelling would give the same case two distinct test keys.
    if (row.file.endsWith(".py")) {
      check(row.namePath.length === 1, `${path}.namePath`, "invalid_list_size");
    }
  };
}
const testKey = ({ file, namePath, testId }) =>
  JSON.stringify([file, namePath, testId ?? null]);
const vitestKey = ({ file, testId }) => JSON.stringify([file, testId]);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const unique = (values, path) =>
  check(new Set(values).size === values.length, path, "duplicate_identity");

const roots = ["tests/e2e/voice-audio/", "tests/fixtures/voice-audio-e2e/"];

function isSuitePath(file) {
  const root = roots.find((prefix) => file.startsWith(prefix));
  if (!root || /[\\\p{Cc}]/u.test(file)) return false;

  // Keep Git's spelling for identity. Normalizing would alias distinct inputs.
  const parts = file.slice(root.length).split("/");
  if (parts.some((part) => !part || part === "." || part === ".."))
    return false;
  return /^(?:.+\.test\.(?:mjs|ts)|test_.+\.py)$/su.test(parts.at(-1));
}

// COMPOSE supplies repository-relative paths from the pinned tree, independent
// of collection. Only the source suites count, never their Vitest wrappers.
export function discoverOfflineFiles(trackedFiles) {
  list(text, 1, Number.MAX_SAFE_INTEGER)(trackedFiles, "trackedFiles");
  const files = trackedFiles.filter(isSuitePath);
  unique(files, "files");
  const offline = files.filter((file) => {
    if (/\.hosted\.test\.(?:ts|mjs)$/u.test(file)) return false;
    if (!file.endsWith(".node.test.ts")) return true;
    const source = file.replace(/\.node\.test\.ts$/u, ".test.mjs");
    check(files.includes(source), "files", "missing_wrapped_suite");
    return false;
  });
  check(offline.length > 0, "files", "no_offline_files");
  return offline.sort();
}

const selectionShape = shape({
  candidateSha: commitSha,
  files: list(text, 1),
  tests: list(testRow({}), 1, Number.MAX_SAFE_INTEGER),
  missingModules: list(slug),
});

// The expected names must come from pre-execution collection, including
// expanded parameterized cases. A row carrying a result is invalid here.
export function buildOfflinePlan(selection) {
  selectionShape(selection, "selection");
  const { candidateSha, files, tests, missingModules } = selection;
  check(
    candidateSha !== "0".repeat(40),
    "selection.candidateSha",
    "zero_candidate_sha",
  );
  const sortedFiles = discoverOfflineFiles(files);
  check(sortedFiles.length === files.length, "files", "non_offline_file");
  unique(tests.map(testKey), "tests");
  unique(tests.filter((row) => row.testId).map(vitestKey), "tests.testId");
  unique(missingModules, "missingModules");
  const covered = new Set(tests.map(({ file }) => file));
  check(
    covered.size === files.length && files.every((file) => covered.has(file)),
    "tests",
    "file_set_mismatch",
  );
  const plan = {
    ...context,
    candidateSha,
    files: sortedFiles,
    tests: structuredClone(tests).sort((a, b) =>
      compare(testKey(a), testKey(b)),
    ),
    missingModules: [...missingModules].sort(),
  };
  return { plan, planSha256: manifestSha256(plan) };
}

const reportShape = shape({
  candidateSha: commitSha,
  planSha256: hash,
  status: text,
  files: list(shape({ file: text, status: text })),
  tests: list(testRow({ status: text }), 0, Number.MAX_SAFE_INTEGER),
});

function reconcile(expected, actual, key, kind, issues) {
  const planned = new Map(expected.map((item) => [key(item), item]));
  const remaining = new Map(planned);
  const seen = new Set();
  const statuses = new Map();
  for (const row of actual) {
    const id = key(row);
    // Only an exact title match satisfies the plan. Every occurrence of a
    // native task ID in its file competes for the same credit, even a rename.
    if (!planned.has(id)) issues.add(`unexpected_${kind}`);
    const matched = remaining.delete(id);
    const identity = row.testId ? vitestKey(row) : id;
    if (seen.has(identity)) {
      issues.add(`duplicate_${kind}`);
      statuses.delete(identity);
    } else if (matched) {
      statuses.set(identity, row.status);
    }
    seen.add(identity);
    if (row.status !== "passed") issues.add(`${kind}_not_passed`);
  }
  if (remaining.size) issues.add(`missing_${kind}`);
  return { missing: [...remaining.values()], statuses };
}

export function verifyOfflineReport({ plan, planSha256 }, report) {
  // Also validate deserialized plans. Rehashing a shortened report cannot
  // replace the controller's independently retained pin.
  const { candidateSha, files, tests, missingModules } = plan;
  const canonical = buildOfflinePlan({
    candidateSha,
    files,
    tests,
    missingModules,
  });
  check(
    canonical.planSha256 === planSha256 && manifestSha256(plan) === planSha256,
    "plan",
    "digest_mismatch",
  );
  reportShape(report, "report");
  const issues = new Set();
  if (report.candidateSha !== candidateSha) issues.add("candidate_mismatch");
  if (report.planSha256 !== planSha256) issues.add("plan_mismatch");
  const matchesPlan = issues.size === 0;
  if (report.status !== "passed") issues.add("run_not_passed");
  const suites = reconcile(
    files.map((file) => ({ file })),
    matchesPlan ? report.files : [],
    (row) => row.file,
    "file",
    issues,
  );
  const cases = reconcile(
    tests,
    matchesPlan ? report.tests : [],
    testKey,
    "test",
    issues,
  );
  const totals = {
    expected: tests.length,
    executed: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    todo: 0,
    cancelled: 0,
  };
  for (const status of cases.statuses.values()) {
    if (status === "passed" || status === "failed") totals.executed++;
    if (status === "passed") totals.passed++;
    if (status === "failed") totals.failed++;
    if (status === "skipped") totals.skipped++;
    if (status === "todo") totals.todo++;
    if (status === "cancelled") totals.cancelled++;
  }
  return {
    offlinePassed: issues.size === 0,
    ...totals,
    missing: {
      modules: [...missingModules],
      files: suites.missing.map(({ file }) => file),
      tests: cases.missing,
    },
    issues: [...issues].sort(),
  };
}
