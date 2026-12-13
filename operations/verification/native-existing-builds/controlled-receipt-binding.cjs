/* eslint-disable @typescript-eslint/no-require-imports -- standalone CommonJS verifier */
const { isDeepStrictEqual } = require("node:util");
const { createPublicReceiptIndex } = require("./public-receipt-index.cjs");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;

/**
 * @typedef {{androidBuildId: string, iosBuildId: string, reviewedHeadSha: string}} Expected
 * @typedef {ReturnType<typeof createPublicReceiptIndex>} PublicIndex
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
 * Compare the two projections written by lookupExistingBuilds. In particular,
 * terminalStateReadBack means *observed*, even for a queued build.
 * @param {Record<string, any>} receipt
 * @param {PublicIndex} index
 * @param {Expected} expected
 */
function bindingFailure(receipt, index, expected) {
  const { androidBuildId, iosBuildId, reviewedHeadSha } = expected;
  if (receipt.checkedOutHeadSha !== reviewedHeadSha)
    return "execution_mismatch";

  let allObserved = true;
  let denied = false;
  for (const build of receipt.builds) {
    // The index has already rejected unknown and repeated platforms.
    const id = build.platform === "ANDROID" ? androidBuildId : iosBuildId;
    if (build.id !== id) return "identity_mismatch";
    if (build.retryPerformed !== false || build.alternateIdentityUsed !== false)
      return "inconsistent_readback";
    if (build.readbackStatus !== "observed") {
      allObserved = false;
      if (build.readbackStatus === "blocked_cli_view_failed") {
        if (typeof build.cliFailure?.isAuthorizationDenial !== "boolean")
          return "inconsistent_readback";
        denied ||= build.cliFailure.isAuthorizationDenial;
      }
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
      terminal.isErrored !== (terminal.status === "ERRORED") ||
      terminal.isTerminal !==
        ["FINISHED", "ERRORED", "CANCELED"].includes(terminal.status)
    )
      return "inconsistent_readback";
  }

  const statuses = index.builds.map((build) => build.status);
  if (
    statuses.includes("missing_build") ||
    statuses.includes("missing_artifact")
  )
    return "missing_evidence";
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

  const targetBuildIds = [androidBuildId, iosBuildId];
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
  // Use the same snapshot for the public projection and the private fields.
  if (!Buffer.isBuffer(receiptBytes)) throw new Error("INVALID_LOOKUP_RECEIPT");
  const bytes = Buffer.from(receiptBytes);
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
  const reason = bindingFailure(receipt, index, inputs);
  return {
    status: reason === null ? "binding_matched" : "blocked",
    reason,
    controlledReceiptSha256: index.controlledReceiptSha256,
    builds: index.builds.map(({ platform, status }) => ({ platform, status })),
  };
}

module.exports = { verifyControlledReceiptBinding };
