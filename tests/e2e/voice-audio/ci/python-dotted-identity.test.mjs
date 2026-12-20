import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import {
  buildOfflinePlan,
  discoverOfflineFiles,
  verifyOfflineReport,
} from "./discovery.mjs";
import {
  collectPythonTestIdentities,
  mapPythonTestResults,
} from "./offline-results.mjs";

const file = "tests/e2e/voice-audio/ci/test_dotted.py";
const candidateSha = "ab".repeat(20);
const names = ["test_a extra", "test_end.", "test_rate 1..5"];
const id = (name) => `__main__.Sample.${name}`;
const identity = (name) => ({ file, namePath: [id(name)] });

// Load the full class before execution. Only the separate execution process
// receives the requested subset/order and the behavior of the dotted cases.
function probe(methods, execute) {
  const script = `
import json, sys, unittest
methods, execute = json.loads(sys.argv[1])

class Sample(unittest.TestCase):
    def check_case(self):
        if execute["mode"] == "skip" and self._testMethodName == "test_end.":
            self.skipTest("skipped")
        if execute["mode"] == "fail" and self._testMethodName == "test_rate 1..5":
            self.fail("failed")

for name in methods:
    setattr(Sample, name, Sample.check_case)

class Result(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.successes = []
    def addSuccess(self, test):
        super().addSuccess(test)
        self.successes.append(test.id())

if execute is None:
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(Sample)
    print(json.dumps([case.id() for case in suite]))
else:
    result = Result()
    unittest.TestSuite(Sample(name) for name in execute["order"]).run(result)
    print(json.dumps(dict(testsRun=result.testsRun, successes=result.successes,
        skipped=[case.id() for case, _ in result.skipped],
        failures=[case.id() for case, _ in result.failures],
        wasSuccessful=result.wasSuccessful())))
`;
  return JSON.parse(
    execFileSync(
      "python3",
      ["-B", "-c", script, JSON.stringify([methods, execute])],
      {
        encoding: "utf8",
        timeout: 5000,
      },
    ),
  );
}

function run(order, mode = "pass", methods = names) {
  const testIds = probe(methods);
  assert.deepEqual(testIds, methods.map(id).sort());
  const tests = collectPythonTestIdentities(file, testIds);
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([file]),
    tests,
    missingModules: [],
  });
  assert.deepEqual(tests, methods.toSorted().map(identity));
  const outcome = probe(methods, { order, mode });
  assert.equal(outcome.testsRun, order.length);
  const mapped = mapPythonTestResults(file, testIds, outcome, "completed");
  const verdict = verifyOfflineReport(snapshot, {
    candidateSha,
    planSha256: snapshot.planSha256,
    status: outcome.wasSuccessful ? "passed" : "failed",
    ...mapped,
  });
  assert.equal(verdict.expected, methods.length);
  return { mapped, verdict };
}

test("the three loader IDs each earn credit once in a separate run", () => {
  const { mapped, verdict } = run(names);
  assert.deepEqual(
    mapped.tests,
    names.map((name) => ({
      ...identity(name),
      status: "passed",
    })),
  );
  assert.equal(verdict.offlinePassed, true);
  assert.equal(verdict.executed, 3);
  assert.equal(verdict.passed, 3);
  assert.deepEqual(verdict.issues, []);
});

test("single dots and absent trailing dots stay distinct from their neighbors", () => {
  const adjacent = [...names, "test_rate 1.5", "test_end"];
  const { verdict } = run(adjacent.toReversed(), "pass", adjacent);
  assert.equal(verdict.offlinePassed, true);
  assert.equal(verdict.passed, 5);
});

test("a successful subset leaves the exact dotted ID missing", () => {
  for (const omitted of names.slice(1)) {
    const { verdict } = run(names.filter((name) => name !== omitted));
    assert.equal(verdict.offlinePassed, false);
    assert.equal(verdict.executed, 2);
    assert.equal(verdict.passed, 2);
    assert.deepEqual(verdict.missing.tests, [identity(omitted)]);
    assert.deepEqual(verdict.issues, ["missing_test"]);
  }
});

test("repeating a dotted ID revokes its credit", () => {
  const { mapped, verdict } = run([...names, "test_end."]);
  assert.equal(mapped.tests.length, 4);
  assert.equal(verdict.offlinePassed, false);
  assert.equal(verdict.executed, 2);
  assert.equal(verdict.passed, 2);
  assert.deepEqual(verdict.issues, ["duplicate_test"]);
});

test("native skip and failure keep the affected ID and earn no credit", () => {
  for (const [mode, name, status] of [
    ["skip", "test_end.", "skipped"],
    ["fail", "test_rate 1..5", "failed"],
  ]) {
    const { mapped, verdict } = run(names, mode);
    assert.deepEqual(mapped.tests.at(-1), { ...identity(name), status });
    assert.equal(verdict.offlinePassed, false);
    assert.equal(verdict.passed, 2);
    assert.equal(verdict[status], 1);
    assert.deepEqual(verdict.missing.tests, []);
    assert.ok(verdict.issues.includes("test_not_passed"));
  }
});

test("blank Python IDs and empty plan segments remain invalid", () => {
  for (const blank of ["", " \t "]) {
    assert.throws(
      () => collectPythonTestIdentities(file, [blank]),
      /invalid_python_id/,
    );
    assert.throws(
      () =>
        mapPythonTestResults(
          file,
          [id(names[0])],
          { successes: [blank] },
          "completed",
        ),
      /invalid_python_id/,
    );
    assert.throws(
      () =>
        buildOfflinePlan({
          candidateSha,
          files: [file],
          tests: [{ file, namePath: ["Sample", blank] }],
          missingModules: [],
        }),
      /empty_value/,
    );
  }
});
