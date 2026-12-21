import assert from "node:assert/strict";
import { test } from "node:test";
import {
  artifactRef,
  digestBytes,
  manifestBytes,
} from "../evidence/format.mjs";
import {
  buildOfflinePlan,
  discoverOfflineFiles,
  verifyOfflineReport,
} from "./discovery.mjs";
import { verifyOfflineReceipt } from "./offline-receipt.mjs";
import {
  collectPythonTestIdentities,
  collectVitestTestIdentities,
} from "./offline-results.mjs";

const candidateSha = "ab".repeat(20);
const versions = { node: "v22.23.2", vitest: "4.1.4", python: "3.12.3" };

// Supply normalized reporter rows and canonical receipt bytes independently
// of discovery. Even an incomplete report has a valid artifact digest.
function verify(snapshot, control, rows) {
  const status = "passed";
  const report = {
    candidateSha,
    planSha256: snapshot.planSha256,
    status,
    files: rows.map(({ file }) => ({ file, status })),
    tests: rows.map((row) => ({ ...row, status })),
  };
  const bytes = manifestBytes({
    checkoutSha: candidateSha,
    workerSha: candidateSha,
    apiSha: candidateSha,
    schemaSha: candidateSha,
    versions,
    report,
  });
  const receipt = verifyOfflineReceipt(
    {
      ...control,
      candidateSha,
      checkoutSha: candidateSha,
      workerSha: candidateSha,
      apiSha: candidateSha,
      schemaSha: candidateSha,
      planSha256: snapshot.planSha256,
      missingModules: [],
      collectionVersions: versions,
      executionVersions: versions,
      artifact: artifactRef(digestBytes(bytes)),
    },
    bytes,
  );
  const result = verifyOfflineReport(snapshot, report);
  assert.deepEqual(receipt, {
    ...result,
    notFound: result.missing.tests.length,
    observed: { files: report.files, tests: report.tests },
  });
  return result;
}

for (const root of [
  "tests/e2e/voice-audio",
  "tests/fixtures/voice-audio-e2e",
]) {
  test(
    root +
      " counts dotted directories and Unicode suites in reports and receipts",
    () => {
      const trackedFiles = [
        root + "/ci/a.test.mjs",
        root + "/ci.v2/b.test.ts",
        root + "/ci/語音.test.mjs",
        root + "/ci/test_語音.py",
      ];
      const [plain, dotted, unicode, python] = trackedFiles;
      const vitest = {
        file: dotted,
        namePath: ["check"],
        testId: "1092417162_0_10",
      };
      const collectedTests = [
        { file: plain, namePath: ["check"] },
        ...collectVitestTestIdentities([
          {
            type: "module",
            relativeModuleId: dotted,
            children: {
              allTests: () => [
                { type: "test", name: "check", id: vitest.testId },
              ],
            },
          },
        ]),
        { file: unicode, namePath: ["check"] },
        ...collectPythonTestIdentities(python, ["test_語音.Call.test_a"]),
      ];
      const files = discoverOfflineFiles(trackedFiles);
      assert.deepEqual(files, [dotted, plain, python, unicode]);
      const reversed = discoverOfflineFiles(trackedFiles.toReversed());
      assert.deepEqual(reversed, files);
      const selection = {
        candidateSha,
        files,
        tests: collectedTests,
        missingModules: [],
      };
      const snapshot = buildOfflinePlan(selection);
      assert.deepEqual(
        buildOfflinePlan({
          ...selection,
          files: reversed,
          tests: collectedTests.toReversed(),
        }),
        snapshot,
      );
      assert.throws(
        () => buildOfflinePlan({ ...selection, tests: [collectedTests[0]] }),
        /file_set_mismatch/,
      );

      const control = { trackedFiles, collectedTests };
      const full = verify(snapshot, control, collectedTests.toReversed());
      assert.equal(full.offlinePassed, true);
      assert.equal(full.expected, 4);
      assert.equal(full.passed, 4);
      assert.equal(full.skipped, 0);

      const short = verify(snapshot, control, [collectedTests[0]]);
      assert.equal(short.offlinePassed, false);
      assert.equal(short.expected, 4);
      assert.equal(short.executed, 1);
      assert.equal(short.passed, 1);
      assert.deepEqual(short.issues, ["missing_file", "missing_test"]);
      assert.deepEqual(short.missing.files, [dotted, python, unicode]);
      assert.deepEqual(short.missing.tests, [
        vitest,
        collectedTests[3],
        collectedTests[2],
      ]);
    },
  );

  test(
    root + " keeps exact wrapper sources and excludes hosted and invalid paths",
    () => {
      const dir = root + "/音訊.v2/資料/";
      const source = dir + "語音.test.mjs";
      const wrapper = dir + "語音.node.test.ts";
      const other = dir + "檢查.test.ts";
      const paths = [
        wrapper,
        source,
        other,
        dir + "語音.hosted.test.ts",
        dir + "語音.hosted.test.mjs",
        dir + "語音.test.js",
        dir + ".test.ts",
        dir + "test_.py",
        dir + "test_a.py.bak",
        dir + "a.test.ts/notes.md",
        dir + "../escape.test.mjs",
        dir + "./other.test.ts",
        dir + "/empty.test.ts",
        dir + "bad\\name.test.ts",
        dir + "bad\0name.test.ts",
        dir + "bad\nname.test.ts",
        "/" + source,
        "./" + source,
        root + "-other/a.test.mjs",
        "tests/unit/語音.test.ts",
      ];
      for (const input of [paths, paths.toReversed()]) {
        assert.deepEqual(discoverOfflineFiles(input), [other, source]);
        assert.throws(
          () => discoverOfflineFiles([...input, source]),
          /duplicate_identity/,
        );
        assert.throws(
          () => discoverOfflineFiles([...input, wrapper]),
          /duplicate_identity/,
        );
        const withoutSource = input.filter((path) => path !== source);
        assert.throws(
          () =>
            discoverOfflineFiles([...withoutSource, root + "/語音.test.mjs"]),
          /missing_wrapped_suite/,
        );
      }
    },
  );
}
