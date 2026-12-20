import {
  check,
  commitSha,
  controlledArtifact,
  hash,
  manifestBytes,
  shape,
} from "../evidence/format.mjs";
import { verifyArtifactBytes } from "../evidence/store.mjs";
import {
  buildOfflinePlan,
  discoverOfflineFiles,
  verifyOfflineReport,
} from "./discovery.mjs";
import {
  assertRunnerVersion,
  mapNodeTestResults,
  mapPythonTestResults,
  mapVitestTestResults,
} from "./offline-results.mjs";

// Once flattened, Node and Python both use { file, namePath }. Check the
// producing adapter against the file while that distinction is still known.
function fromRunner(result, suffix) {
  for (const { file } of result.files) {
    check(
      typeof file === "string" && file.endsWith(suffix),
      "files",
      "runner_file_mismatch",
    );
  }
  return result;
}

// Capture live reporter objects while their methods are still available.
// Preserve every occurrence, including repeated files and native task ids.
export function encodeOfflineReceipt(
  { candidateSha, checkoutSha, planSha256, versions, status },
  { node, vitest, python },
) {
  const results = [
    fromRunner(
      mapNodeTestResults(node.events, node.files, node.options),
      ".test.mjs",
    ),
    fromRunner(
      mapVitestTestResults(vitest.modules, vitest.options),
      ".test.ts",
    ),
    ...python.map(({ file, testIds, outcome, processOutcome }) =>
      fromRunner(
        mapPythonTestResults(file, testIds, outcome, processOutcome),
        ".py",
      ),
    ),
  ];
  return manifestBytes({
    checkoutSha,
    versions,
    report: {
      candidateSha,
      planSha256,
      status,
      files: results.flatMap((result) => result.files),
      tests: results.flatMap((result) => result.tests),
    },
  });
}

const supplied = (value, path) =>
  check(value !== undefined, path, "missing_input");
const version = (value, path) =>
  check(
    typeof value === "string" && value.trim() !== "",
    path,
    "missing_version",
  );
const versions = shape({ node: version, vitest: version, python: version });
const controlShape = shape({
  candidateSha: commitSha,
  checkoutSha: commitSha,
  trackedFiles: supplied,
  collectedTests: supplied,
  missingModules: supplied,
  planSha256: hash,
  collectionVersions: versions,
  executionVersions: versions,
  artifact: controlledArtifact,
});
const receiptShape = shape({
  checkoutSha: commitSha,
  versions,
  report: supplied,
});

function readReceipt(reference, bytes) {
  // Hash and parse the same snapshot. Never accept a separately decoded
  // report alongside a valid but unrelated artifact.
  check(bytes instanceof Uint8Array, "artifact", "expected_bytes");
  const snapshot = Buffer.from(bytes);
  verifyArtifactBytes(reference, snapshot);
  let receipt;
  try {
    receipt = JSON.parse(snapshot.toString("utf8"));
  } catch {
    check(false, "artifact", "invalid_manifest_json");
  }
  receiptShape(receipt, "receipt");
  check(
    snapshot.equals(manifestBytes(receipt)),
    "artifact",
    "noncanonical_manifest_file",
  );
  return receipt;
}

// Only the controller retains the original pins, pre-run identities and
// independent measurements. A provenance error aborts before scoring.
export function verifyOfflineReceipt(control, bytes) {
  controlShape(control, "control");
  const { candidateSha, checkoutSha, collectionVersions, executionVersions } =
    control;
  check(
    candidateSha !== "0".repeat(40) && candidateSha === checkoutSha,
    "control",
    "candidate_mismatch",
  );
  const snapshot = buildOfflinePlan({
    candidateSha,
    files: discoverOfflineFiles(control.trackedFiles),
    tests: control.collectedTests,
    missingModules: control.missingModules,
  });
  check(snapshot.planSha256 === control.planSha256, "plan", "digest_mismatch");

  const receipt = readReceipt(control.artifact, bytes);
  check(receipt.checkoutSha === checkoutSha, "receipt", "checkout_mismatch");
  for (const runner of ["node", "vitest", "python"]) {
    assertRunnerVersion(
      runner,
      collectionVersions[runner],
      executionVersions[runner],
    );
    assertRunnerVersion(
      runner,
      executionVersions[runner],
      receipt.versions[runner],
    );
  }

  const result = verifyOfflineReport(snapshot, receipt.report);
  return {
    ...result,
    notFound: result.missing.tests.length,
    observed: { files: receipt.report.files, tests: receipt.report.tests },
  };
}
