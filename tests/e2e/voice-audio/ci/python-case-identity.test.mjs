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
function probe(phase, names, mode) {
  const script = `
import json, sys, unittest

phase, mode, *names = sys.argv[1:]

class Sample(unittest.TestCase):
    def tearDown(self):
        if mode == "teardown":
            raise RuntimeError("case cleanup")
    @classmethod
    def tearDownClass(cls):
        if mode == "fixture":
            raise RuntimeError("fixture")

def passing(self):
    pass

def extra(self):
    if mode in ("skip", "teardown"):
        with self.subTest(pair=(1, (2, 3))):
            self.skipTest("skip")
    if mode == "fail":
        with self.subTest(msg="m (x)", pair=(1, (2, 3))):
            self.fail("failure")
        with self.subTest(i=2):
            self.skipTest("also skipped")
    if mode == "error":
        with self.subTest("message only"):
            raise RuntimeError("error")

setattr(Sample, "test_a", passing)
setattr(Sample, "test_a extra", extra)
setattr(Sample, "test_a extra (pair=(1, (2, 3)))", passing)

class Result(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.started = []
        self.successes = []
        self.events = {"failures": [], "errors": [], "skipped": []}
    def startTest(self, test):
        super().startTest(test)
        self.started.append(test.id())
        self.offsets = {k: len(getattr(self, k)) for k in self.events}
    def addSuccess(self, test):
        super().addSuccess(test)
        self.successes.append(test.id())
    def stopTest(self, test):
        for key, start in self.offsets.items():
            for item, _ in getattr(self, key)[start:]:
                event = dict(id=item.id(), run=len(self.started)-1)
                if isinstance(item, unittest.case._SubTest):
                    if item.test_case is not test:
                        raise ValueError("wrong parent")
                    event["parentId"] = item.test_case.id()
                elif item is not test:
                    raise ValueError("unknown test")
                self.events[key].append(event)
        super().stopTest(test)

if phase == "collect":
    suite = unittest.TestLoader().loadTestsFromTestCase(Sample)
    print(json.dumps([t.id() for t in suite if t._testMethodName in names]))
else:
    result = Result()
    unittest.TestSuite(Sample(name) for name in names).run(result)
    for key in ("errors", "skipped"):
        for item, _ in getattr(result, key):
            if isinstance(item, unittest.suite._ErrorHolder):
                result.events[key].append(dict(fixtureId=item.id()))
    print(json.dumps(dict(started=result.started, successes=result.successes,
        testsRun=result.testsRun, wasSuccessful=result.wasSuccessful(), **result.events)))
`;
  return JSON.parse(
    execFileSync("python3", ["-B", "-c", script, phase, mode, ...names], {
      encoding: "utf8",
      timeout: 5000,
    }),
  );
}

function run(collected, executed, mode = "pass") {
  const testIds = probe("collect", collected, mode);
  assert.deepEqual(testIds, collected.map(id).sort());
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles([file]),
    tests: collectPythonTestIdentities(file, testIds),
    missingModules: [],
  });
  const outcome = probe("execute", executed, mode);
  assert.equal(outcome.testsRun, executed.length);
  const mapped = mapPythonTestResults(file, testIds, outcome, "completed");
  const verdict = verifyOfflineReport(snapshot, {
    candidateSha,
    planSha256: snapshot.planSha256,
    status: outcome.wasSuccessful ? "passed" : "failed",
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

test("a subtest and a direct case with identical display ids have distinct native owners", () => {
  const lookalike = long + " (pair=(1, (2, 3)))";
  const names = [short, long, lookalike];
  for (const order of [names, names.toReversed()]) {
    const { outcome, mapped, verdict } = run(names, order, "skip");
    assert.equal(outcome.skipped[0].id, id(lookalike));
    assert.ok(outcome.successes.includes(id(lookalike)));
    assert.deepEqual(mapped.tests, [
      ...order
        .filter((name) => name !== long)
        .map((name) => ({ ...identity(name), status: "passed" })),
      { ...identity(long), status: "skipped" },
    ]);
    assert.equal(verdict.offlinePassed, false);
    assert.equal(verdict.passed, 2);
    assert.equal(verdict.skipped, 1);
    assert.deepEqual(verdict.missing.tests, []);
    assert.deepEqual(verdict.issues, ["file_not_passed", "test_not_passed"]);
  }
});

test("nested parameters, messages and multiple outcomes fold only within the native run", () => {
  for (const mode of ["fail", "error"]) {
    const { outcome, mapped, verdict } = run(
      [short, long],
      [long, short],
      mode,
    );
    if (mode === "fail") {
      assert.equal(
        outcome.failures[0].id,
        id(long) + " [m (x)] (pair=(1, (2, 3)))",
      );
      assert.equal(outcome.skipped.length, 1);
    } else {
      assert.equal(outcome.errors[0].id, id(long) + " [message only]");
    }
    assert.deepEqual(mapped.tests, [
      { ...identity(short), status: "passed" },
      { ...identity(long), status: "failed" },
    ]);
    assert.equal(verdict.offlinePassed, false);
    assert.equal(verdict.failed, 1);
    assert.equal(verdict.passed, 1);
    assert.deepEqual(verdict.missing.tests, []);
  }
});

test("a direct cleanup error and a skipped subtest share one execution", () => {
  const { mapped, verdict } = run([long], [long], "teardown");
  assert.deepEqual(mapped.tests, [{ ...identity(long), status: "failed" }]);
  assert.equal(verdict.offlinePassed, false);
  assert.equal(verdict.failed, 1);
  assert.equal(verdict.skipped, 0);
});

test("duplicate direct runs and duplicate subtest-bearing runs both lose credit", () => {
  for (const mode of ["pass", "fail"]) {
    const { mapped, verdict } = run([long], [long, long], mode);
    assert.equal(mapped.tests.length, 2);
    assert.equal(verdict.offlinePassed, false);
    assert.ok(verdict.issues.includes("duplicate_test"));
    assert.equal(verdict.executed, 0);
    assert.equal(verdict.passed, 0);
  }
});

test("a fixture error fails the file without adding a case", () => {
  const { outcome, mapped, verdict } = run([long], [long], "fixture");
  assert.deepEqual(outcome.errors, [
    { fixtureId: "tearDownClass (__main__.Sample)" },
  ]);
  assert.deepEqual(mapped.tests, [{ ...identity(long), status: "passed" }]);
  assert.deepEqual(mapped.files, [{ file, status: "failed" }]);
  assert.equal(verdict.offlinePassed, false);
  assert.ok(verdict.issues.includes("file_not_passed"));
});

test("conflicting parent evidence cannot give credit to a shorter prefix", () => {
  const { outcome } = run([short, long], [long, short], "skip");
  const [event] = outcome.skipped;
  for (const invalid of [
    { skipped: [{ id: event.id, run: event.run }] },
    { skipped: [{ ...event, parentId: id(short) }] },
    { skipped: [{ ...event, id: id(short) + " (i=1)" }] },
    { skipped: [{ ...event, run: 1 }] },
    { started: undefined },
    { started: [id(long), id(long)] },
    { started: [...outcome.started, id(long)] },
    { successes: [event] },
  ]) {
    assert.throws(
      () =>
        mapPythonTestResults(
          file,
          [id(short), id(long)],
          { ...outcome, ...invalid },
          "completed",
        ),
      { name: "EvidenceError" },
    );
  }
});
