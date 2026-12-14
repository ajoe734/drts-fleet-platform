/* eslint-disable @typescript-eslint/no-require-imports -- standalone CommonJS verifier */
const { isDeepStrictEqual } = require("node:util");
const { createPublicReceiptIndex } = require("./public-receipt-index.cjs");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;

/**
 * @typedef {{androidBuildId: string, iosBuildId: string, reviewedHeadSha: string}} Expected
 * @typedef {ReturnType<typeof createPublicReceiptIndex>} PublicIndex
 * @typedef {{builds: Record<string, any>[]} & Record<string, any>} LookupReceipt
 */

/**
 * Read each expectation once. A caller's property access errors can contain
 * the same private data as the receipt itself.
 * @param {Expected} expected
 * @param {string} sourceSha
 */
function readExpectations(expected, sourceSha) {
  try {
    const { androidBuildId, iosBuildId, reviewedHeadSha } = expected;
    if (
      typeof androidBuildId === "string" &&
      UUID.test(androidBuildId) &&
      typeof iosBuildId === "string" &&
      UUID.test(iosBuildId) &&
      androidBuildId !== iosBuildId &&
      typeof reviewedHeadSha === "string" &&
      SHA.test(reviewedHeadSha) &&
      reviewedHeadSha !== sourceSha
    )
      return { androidBuildId, iosBuildId, reviewedHeadSha };
  } catch {
    // Use the same fixed error as a malformed value.
  }
  throw new Error("INVALID_EXPECTATIONS");
}

/**
 * @param {LookupReceipt} receipt
 * @param {Expected} expected
 */
function checkRows(receipt, expected) {
  const { androidBuildId, iosBuildId, reviewedHeadSha } = expected;
  if (receipt.checkedOutHeadSha !== reviewedHeadSha)
    return "execution_mismatch";

  for (const build of receipt.builds) {
    // The index has already rejected unknown and repeated platforms.
    const id = build.platform === "ANDROID" ? androidBuildId : iosBuildId;
    if (build.id !== id) return "identity_mismatch";
    if (build.retryPerformed !== false || build.alternateIdentityUsed !== false)
      return "inconsistent_readback";
    if (build.readbackStatus !== "observed") {
      if (
        build.readbackStatus === "blocked_cli_view_failed" &&
        typeof build.cliFailure?.isAuthorizationDenial !== "boolean"
      )
        return "inconsistent_readback";
      continue;
    }

    const metadata = build.metadataComparison;
    if (metadata.id !== id) return "identity_mismatch";
    const source = metadata.sourceRevision;
    if (
      source.checkedOutHeadSha !== reviewedHeadSha ||
      source.matchesCurrentCheckoutHead !== false
    )
      return "execution_mismatch";
    const terminal = metadata.terminalState;
    if (
      build.cliFailure !== null ||
      source.commitHashValid !== true ||
      (terminal.isFinished && terminal.error !== null) ||
      terminal.isErrored !== (terminal.status === "ERRORED") ||
      terminal.isTerminal !==
        ["FINISHED", "ERRORED", "CANCELED"].includes(terminal.status)
    )
      return "inconsistent_readback";
  }
  return null;
}

/**
 * Compare the two projections written by lookupExistingBuilds. In particular,
 * terminalStateReadBack means *observed*, even for a queued build.
 * @param {LookupReceipt} receipt
 * @param {PublicIndex} index
 * @param {Expected} expected
 */
function checkBindings(receipt, index, expected) {
  const statuses = index.builds.map((build) => build.status);
  if (
    statuses.includes("missing_build") ||
    statuses.includes("missing_artifact")
  )
    return "missing_evidence";
  const allObserved = receipt.builds.every(
    (build) => build.readbackStatus === "observed",
  );
  const denied = receipt.builds.some(
    (build) =>
      build.readbackStatus === "blocked_cli_view_failed" &&
      build.cliFailure.isAuthorizationDenial,
  );
  const signed = statuses.every((status) => status === "artifact_indexed");
  const errored = allObserved && statuses.includes("build_errored");
  const status = signed
    ? "verified_finished_and_signed"
    : errored
      ? "verified_terminal_with_build_error"
      : denied
        ? "blocked_unauthorized_awaiting_operator"
        : "incomplete_or_failed";
  if (receipt.status !== status || receipt.awaitingOperatorAction !== denied)
    return "inconsistent_readback";

  const targetBuildIds = [expected.androidBuildId, expected.iosBuildId];
  const bindings = receipt.downstreamCardBindings;
  if (
    !isDeepStrictEqual(bindings?.["NATIVE-SIGNED-BUILD-READBACK-20261123"], {
      requiredAcceptanceKey:
        "actual_eas_builds_read_back_with_artifact_identity",
      targetBuildIds,
      terminalStateReadBack: allObserved,
      signedArtifactsVerified: signed,
      status: signed
        ? "satisfied_by_hosted_eas_readback"
        : errored
          ? "terminal_build_error_observed"
          : denied
            ? "blocked_existing_github_identity_unauthorized"
            : "pending_or_incomplete",
    }) ||
    !isDeepStrictEqual(bindings?.["SR-LIVE-DRIVER-001"], {
      requiredAcceptanceKey: "native_build_candidate",
      targetBuildIds,
      nativeBuildCandidateVerified: signed,
      physicalDeviceLifecycleGatesIncluded: false,
      remainingOriginalCardGates: [
        "authorized_android_ios_devices",
        "background_offline_sos_evidence",
        "live_candidate_sha",
      ],
    })
  )
    return "downstream_mismatch";

  if (denied) return "authorization_denied";
  if (errored) return "build_errored";
  return index.status === "pair_indexed" ? null : "incomplete_or_failed";
}

/**
 * Check a retained PD-01 index against the original bytes and independent,
 * private expectations. No caller-supplied values belong in diagnostics.
 * @param {Buffer} receiptBytes
 * @param {PublicIndex} retainedIndex
 * @param {Expected} expected
 */
function verifyControlledReceiptBinding(receiptBytes, retainedIndex, expected) {
  // Copy the view's exact bytes once, without invoking valueOf on the input.
  let bytes;
  try {
    if (!Buffer.isBuffer(receiptBytes)) throw new Error();
    bytes = Buffer.copyBytesFrom(receiptBytes);
  } catch {
    throw new Error("INVALID_LOOKUP_RECEIPT");
  }
  const index = createPublicReceiptIndex(bytes);
  const receipt = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  );
  let matchesIndex;
  try {
    matchesIndex = isDeepStrictEqual(index, retainedIndex);
  } catch {
    matchesIndex = false;
  }
  if (!matchesIndex) throw new Error("PUBLIC_INDEX_MISMATCH");

  const inputs = readExpectations(expected, index.expectedSourceSha);
  const reason =
    checkRows(receipt, inputs) ?? checkBindings(receipt, index, inputs);
  return {
    status: reason === null ? "binding_matched" : "blocked",
    reason,
    controlledReceiptSha256: index.controlledReceiptSha256,
    builds: index.builds.map(({ platform, status }) => ({ platform, status })),
  };
}

module.exports = { verifyControlledReceiptBinding };
