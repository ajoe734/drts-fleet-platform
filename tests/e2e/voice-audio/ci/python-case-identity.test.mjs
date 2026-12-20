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

const file = "tests/e2e/voice-audio/ci/test_identity.py";
const candidateSha = "ab".repeat(20);
const short = "test_a";
const long = "test_a extra";
const id = (name) => `__main__.Sample.${name}`;
const identity = (name) => ({ file, namePath: ["__main__", "Sample", name] });

// Collection and execution use fresh interpreters. The execution suite can
// omit, repeat or replace cases without changing the loader's snapshot.
function probe(phase, names) {
  const script = `
import json, sys, unittest

class Sample(unittest.TestCase):
    pass

def passing(self):
    pass

setattr(Sample, "test_a", passing)
setattr(Sample, "test_a extra", passing)

class Result(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.successes = []
    def addSuccess(self, test):
        super().addSuccess(test)
        self.successes.append(test.id())

phase, *names = sys.argv[1:]
if phase == "collect":
    suite = unittest.TestLoader().loadTestsFromTestCase(Sample)
    print(json.dumps([t.id() for t in suite if t._testMethodName in names]))
else:
    result = Result()
    unittest.TestSuite(Sample(name) for name in names).run(result)
    print(json.dumps(dict(successes=result.successes, testsRun=result.testsRun)))
`;
  return JSON.parse(
    execFileSync("python3", ["-B", "-c", script, phase, ...names], {
      encoding: "utf8",
      timeout: 5000,
    }),
  );
}

function run(collected, executed) {
  const testIds = probe("collect", collected);
  assert.deepEqual(testIds, collected.map(id).sort());
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([file]),
    tests: collectPythonTestIdentities(file, testIds),
    missingModules: [],
  });
  const outcome = probe("execute", executed);
  assert.equal(outcome.testsRun, executed.length);
  const mapped = mapPythonTestResults(file, testIds, outcome, "completed");
  const verdict = verifyOfflineReport(snapshot, {
    candidateSha,
    planSha256: snapshot.planSha256,
    status: "passed",
    ...mapped,
  });
  return { outcome, mapped, verdict };
}

test("only running test_a extra cannot satisfy a test_a plan", () => {
  const { outcome, mapped, verdict } = run([short], [long]);
  assert.deepEqual(outcome.successes, [id(long)]);
  assert.equal(
    verdict.offlinePassed,
    false,
    JSON.stringify({ mapped, verdict }),
  );
  assert.deepEqual(mapped.tests, [{ ...identity(long), status: "passed" }]);
  assert.deepEqual(verdict.missing.tests, [identity(short)]);
  assert.deepEqual(verdict.issues, ["missing_test", "unexpected_test"]);
  assert.equal(verdict.executed, 0);
  assert.equal(verdict.passed, 0);
});

test("direct cases keep their complete ids separately and in either order", () => {
  for (const names of [[short], [long], [short, long], [long, short]]) {
    const { outcome, mapped, verdict } = run(names, names);
    assert.deepEqual(outcome.successes, names.map(id));
    assert.deepEqual(
      mapped.tests,
      names.map((name) => ({ ...identity(name), status: "passed" })),
    );
    assert.equal(verdict.offlinePassed, true);
    assert.deepEqual(verdict.issues, []);
    assert.equal(verdict.expected, names.length);
    assert.equal(verdict.executed, names.length);
    assert.equal(verdict.passed, names.length);
  }
});
