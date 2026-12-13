// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createHash } = require("node:crypto");

// PD-01 (#3789), 2026-12-01 Driver preview pair. Never take these pins from
// the receipt. Even a device identifier could look like a valid Git SHA.
const SOURCE = "fe90a5812bbf9ee3f2c31f1f0c35b674d5fcf2b2";
const DRIVER = "com.cctechsupport.drts.driver";
const TARGETS = [
  {
    platform: "ANDROID",
    sizeBytes: 115174640,
    sha256: "45a5a1d5afa867fa278fcd60071898a1548425bd18709dc1a99e7dc24700ea59",
  },
  {
    platform: "IOS",
    sizeBytes: 16276811,
    sha256: "a3e151e306b3b3ecf179b63c7eb91c70173dbd45672c372ab7eb5491e04ee7fa",
  },
];

/**
 * @param {(typeof TARGETS)[number]} target
 * @param {Record<string, any> | undefined} build Untrusted parsed lookup row.
 */
function indexBuild(target, build) {
  const { platform, sizeBytes, sha256 } = target;
  /** @param {string} status @param {string | null} [sourceSha] */
  const unavailable = (status, sourceSha = null) => ({
    platform,
    status,
    sourceSha,
    sizeBytes: null,
    sha256: null,
  });
  if (!build) return unavailable("missing_build");

  const metadata = build.metadataComparison;
  const artifact = build.artifactReadback;
  if (
    artifact?.status !== "verified" &&
    (artifact?.sha256 != null || artifact?.sizeBytes != null)
  ) {
    throw new Error("INVALID_ARTIFACT");
  }
  if (build.readbackStatus !== "observed") {
    if (metadata != null || (artifact && artifact.status !== "not_available")) {
      throw new Error("INVALID_LOOKUP_RECEIPT");
    }
    switch (build.readbackStatus) {
      case "blocked_cli_view_failed":
        return unavailable("blocked_cli_view_failed");
      case "skipped_after_authorization_denial":
        return unavailable("skipped_after_authorization_denial");
      default:
        throw new Error("INVALID_LOOKUP_RECEIPT");
    }
  }

  if (metadata?.platform !== platform) throw new Error("INVALID_PLATFORM");
  const source = metadata.sourceRevision;
  if (
    source?.expectedSourceSha !== SOURCE ||
    source.gitCommitHash !== SOURCE ||
    source.matchesExpectedSourceSha !== true
  ) {
    throw new Error("UNEXPECTED_SOURCE");
  }

  const terminal = metadata.terminalState;
  if (terminal?.status !== "FINISHED") {
    const errored = terminal?.status === "ERRORED";
    if (
      terminal?.isFinished !== false ||
      artifact?.status !==
        (errored ? "build_errored_no_artifact" : "not_finished_no_artifact")
    ) {
      throw new Error("INVALID_LOOKUP_RECEIPT");
    }
    if (errored) return unavailable("build_errored", SOURCE);
    if (terminal.status === "CANCELED")
      return unavailable("build_canceled", SOURCE);
    return unavailable("not_finished", SOURCE);
  }
  if (artifact == null || artifact.status === "not_available") {
    return unavailable("missing_artifact", SOURCE);
  }

  const identity = artifact.packagedIdentity;
  const inspection = artifact.inspection;
  if (
    terminal.isFinished !== true ||
    terminal.isTerminal !== true ||
    terminal.isErrored !== false ||
    metadata.project?.matchesConfiguredProjectId !== true ||
    metadata.project?.matchesExpectedSlug !== true ||
    metadata.profileAndDistribution?.buildProfile !== "preview" ||
    metadata.profileAndDistribution.distribution !== "INTERNAL" ||
    metadata.profileAndDistribution.isForIosSimulator !== false ||
    metadata.appIdentity?.matchesExpectedIfPresent !== true ||
    metadata.version?.appVersion !== "0.1.0" ||
    metadata.version.appBuildVersion !== "1" ||
    identity?.appIdentifier !== DRIVER ||
    identity.appVersion !== "0.1.0" ||
    identity.appBuildVersion !== "1" ||
    identity.matchesExpectedDriverIdentifier !== true
  ) {
    throw new Error("UNEXPECTED_BUILD_SCOPE");
  }
  if (
    artifact.status !== "verified" ||
    artifact.sizeBytes !== sizeBytes ||
    artifact.sha256 !== sha256 ||
    inspection?.platform !== platform ||
    inspection.size_bytes !== sizeBytes ||
    inspection.sha256 !== sha256 ||
    inspection.app_identifier !== identity.appIdentifier ||
    inspection.app_version !== identity.appVersion ||
    inspection.app_build_version !== identity.appBuildVersion ||
    inspection.signature_verified !== true
  ) {
    throw new Error("INVALID_ARTIFACT");
  }
  return {
    platform,
    status: "artifact_indexed",
    sourceSha: SOURCE,
    sizeBytes,
    sha256,
  };
}

/**
 * Project a controlled receipt without I/O.
 * @param {Buffer} receiptBytes Exact UTF-8 bytes from lookup.cjs writeReceipt.
 */
function createPublicReceiptIndex(receiptBytes) {
  let receipt;
  try {
    if (!Buffer.isBuffer(receiptBytes)) throw new Error();
    receipt = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(receiptBytes),
    );
  } catch {
    // JSON.parse diagnostics can include fragments of the private input.
    throw new Error("INVALID_LOOKUP_RECEIPT");
  }
  if (
    receipt?.schemaVersion !== 1 ||
    receipt.taskId !== "NATIVE-EXISTING-EAS-HOSTED-BUILD-LOOKUP-20261123" ||
    receipt.mode !== "lookup-existing" ||
    receipt.project?.slug !== "drts-driver-app" ||
    receipt.project.appIdentifier !== DRIVER ||
    !Array.isArray(receipt.builds) ||
    ![
      "verified_finished_and_signed",
      "verified_terminal_with_build_error",
      "blocked_unauthorized_awaiting_operator",
      "incomplete_or_failed",
    ].includes(receipt.status)
  ) {
    throw new Error("INVALID_LOOKUP_RECEIPT");
  }
  if (receipt.expectedSourceSha !== SOURCE)
    throw new Error("UNEXPECTED_SOURCE");

  const byPlatform = new Map();
  for (const build of receipt.builds) {
    const platform = build?.platform;
    if (
      !TARGETS.some((target) => target.platform === platform) ||
      byPlatform.has(platform)
    ) {
      throw new Error("INVALID_PLATFORM");
    }
    byPlatform.set(platform, build);
  }
  const builds = TARGETS.map((target) =>
    indexBuild(target, byPlatform.get(target.platform)),
  );
  const complete =
    receipt.status === "verified_finished_and_signed" &&
    receipt.awaitingOperatorAction === false &&
    builds.every((build) => build.status === "artifact_indexed");
  return {
    schemaVersion: 1,
    expectedSourceSha: SOURCE,
    controlledReceiptSha256: createHash("sha256")
      .update(receiptBytes)
      .digest("hex"),
    status: complete ? "pair_indexed" : "blocked",
    builds,
  };
}

module.exports = { createPublicReceiptIndex };
