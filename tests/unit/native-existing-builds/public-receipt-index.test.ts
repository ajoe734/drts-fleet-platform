import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const load = createRequire(import.meta.url);
const lookup = load(
  "../../../operations/verification/native-existing-builds/lookup.cjs",
);
const { createPublicReceiptIndex } = load(
  "../../../operations/verification/native-existing-builds/public-receipt-index.cjs",
);

const SOURCE = "fe90a5812bbf9ee3f2c31f1f0c35b674d5fcf2b2";
const ANDROID_ID = "11111111-1111-4111-8111-111111111111";
const IOS_ID = "22222222-2222-4222-8222-222222222222";
const UDID = "abcdef01".repeat(5);
const SECRET = "fixture-credential-never-echo";
const TEXT = "private diagnostic 測試";
const URL = "https://expo.dev/private.apk?X-Goog-Signature=" + SECRET;
const ARTIFACTS = {
  ANDROID: {
    sizeBytes: 115174640,
    sha256: "45a5a1d5afa867fa278fcd60071898a1548425bd18709dc1a99e7dc24700ea59",
  },
  IOS: {
    sizeBytes: 16276811,
    sha256: "a3e151e306b3b3ecf179b63c7eb91c70173dbd45672c372ab7eb5491e04ee7fa",
  },
};

// Exercise the real receipt producer. Git, EAS, download and inspector results
// are synthetic. Only the public PD-01 comparison values match the target.
async function fixture(android = "FINISHED", ios = "FINISHED") {
  const project = lookup.EXPECTED_DRIVER_PROJECT;
  const receipt = await lookup.lookupExistingBuilds(
    {
      EXPO_TOKEN: SECRET,
      DRIVER_APP_EAS_PROJECT_ID: project.projectId,
      LOOKUP_ANDROID_BUILD_ID: ANDROID_ID,
      LOOKUP_IOS_BUILD_ID: IOS_ID,
      LOOKUP_EXPECTED_SOURCE_SHA: SOURCE,
    },
    {
      git: ([command]: string[]) =>
        command === "rev-parse" ? "c".repeat(40) : "commit",
      viewBuild: (id: string) => {
        const platform = id === ANDROID_ID ? "ANDROID" : "IOS";
        const status = platform === "ANDROID" ? android : ios;
        if (status === "DENIED")
          throw new Error("Entity Not Authorized " + TEXT);
        if (status === "NOT_FOUND") throw new Error("Build not found " + TEXT);
        return {
          id,
          platform,
          status,
          project: {
            id: project.projectId,
            slug: project.slug,
            ownerAccount: { name: project.ownerAccount },
          },
          appIdentifier: project.appIdentifier,
          buildProfile: "preview",
          distribution: "INTERNAL",
          appVersion: "0.1.0",
          appBuildVersion: "1",
          gitCommitHash: SOURCE,
          gitCommitMessage: TEXT,
          artifacts:
            status === "FINISHED" ? { applicationArchiveUrl: URL } : {},
          error:
            status === "ERRORED" ? { errorCode: TEXT, message: TEXT } : null,
        };
      },
      downloadToFile: (_url: string, file: string) => ({
        httpStatus: 200,
        ...(file.endsWith(".apk") ? ARTIFACTS.ANDROID : ARTIFACTS.IOS),
      }),
      inspectArchive: (platform: keyof typeof ARTIFACTS) => ({
        platform,
        app_identifier: project.appIdentifier,
        app_version: "0.1.0",
        app_build_version: "1",
        signature_verified: true,
        size_bytes: ARTIFACTS[platform].sizeBytes,
        sha256: ARTIFACTS[platform].sha256,
        provisioning_profile: { devices: [UDID] },
      }),
    },
  );
  // Simulate future fields, including unsafe data added after lookup redaction.
  return structuredClone({
    ...receipt,
    extra: {
      download: URL,
      token: SECRET,
      cert: "-----BEGIN PRIVATE KEY-----",
      [TEXT]: UDID,
    },
    controlledReceiptSha256: "d".repeat(64),
  });
}

function encode(receipt: unknown) {
  return Buffer.from(JSON.stringify(receipt, null, 2) + "\n");
}

function expectSafe(value: string) {
  for (const marker of [
    ANDROID_ID,
    IOS_ID,
    SECRET,
    UDID,
    TEXT,
    "https:",
    "PRIVATE KEY",
    "X-Goog",
    "targetBuildIds",
    "downstreamCardBindings",
    "signedArtifactsVerified",
  ]) {
    expect(value).not.toContain(marker);
  }
}

function expectRejected(bytes: Buffer, message: string) {
  try {
    createPublicReceiptIndex(bytes);
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty("message", message);
    expectSafe(String(error) + JSON.stringify(error));
    expect(error).not.toHaveProperty("cause");
    return;
  }
  expect.fail("Expected rejection with " + message);
}

describe("PD-01 public lookup receipt index", () => {
  it("emits only pinned fields in platform order and hashes the unmodified original bytes", async () => {
    const receipt = await fixture();
    receipt.builds.reverse();
    const bytes = encode(receipt);
    const index = createPublicReceiptIndex(bytes);
    expect(index).toStrictEqual({
      schemaVersion: 1,
      expectedSourceSha: SOURCE,
      controlledReceiptSha256: createHash("sha256").update(bytes).digest("hex"),
      status: "pair_indexed",
      builds: [
        {
          platform: "ANDROID",
          status: "artifact_indexed",
          sourceSha: SOURCE,
          ...ARTIFACTS.ANDROID,
        },
        {
          platform: "IOS",
          status: "artifact_indexed",
          sourceSha: SOURCE,
          ...ARTIFACTS.IOS,
        },
      ],
    });
    expectSafe(JSON.stringify(index));
    expect(bytes).toEqual(encode(receipt));
    expect(createPublicReceiptIndex(bytes)).toStrictEqual(index);
    const compact = Buffer.from(JSON.stringify(receipt));
    expect(createPublicReceiptIndex(compact).controlledReceiptSha256).not.toBe(
      index.controlledReceiptSha256,
    );
  });

  it.each([
    ["ERRORED", "ERRORED", "build_errored", "build_errored"],
    ["CANCELED", "IN_QUEUE", "build_canceled", "not_finished"],
    [TEXT, "IN_PROGRESS", "not_finished", "not_finished"],
    [
      "DENIED",
      "FINISHED",
      "blocked_cli_view_failed",
      "skipped_after_authorization_denial",
    ],
    [
      "NOT_FOUND",
      "DENIED",
      "blocked_cli_view_failed",
      "blocked_cli_view_failed",
    ],
    ["FINISHED", "ERRORED", "artifact_indexed", "build_errored"],
    ["ERRORED", "FINISHED", "build_errored", "artifact_indexed"],
  ])(
    "keeps %s / %s blocked without echoing reasons or claiming a pair",
    async (android, ios, first, second) => {
      const receipt = await fixture(android, ios);
      for (const build of receipt.builds) {
        build.artifactReadback.reason = URL + TEXT;
        if (build.cliFailure) build.cliFailure.classification = SECRET;
      }
      const bytes = encode(receipt);
      const index = createPublicReceiptIndex(bytes);
      expect(index).toMatchObject({
        status: "blocked",
        controlledReceiptSha256: createHash("sha256")
          .update(bytes)
          .digest("hex"),
      });
      expectSafe(JSON.stringify(index));
      for (const [i, status] of [first, second].entries()) {
        const platform = i === 0 ? "ANDROID" : "IOS";
        expect(index.builds[i]).toStrictEqual({
          platform,
          status,
          sourceSha:
            receipt.builds[i].readbackStatus === "observed" ? SOURCE : null,
          ...(status === "artifact_indexed"
            ? ARTIFACTS[platform]
            : { sizeBytes: null, sha256: null }),
        });
      }
    },
  );

  it("never upgrades a blocked lookup or treats an unobserved source as evidence", async () => {
    const receipt = await fixture();
    receipt.status = "incomplete_or_failed";
    expect(createPublicReceiptIndex(encode(receipt)).status).toBe("blocked");
    const failed = await fixture("ERRORED", "CANCELED");
    failed.builds[1].metadataComparison.sourceRevision.gitCommitHash = UDID;
    expectRejected(encode(failed), "UNEXPECTED_SOURCE");
    const denied = await fixture("DENIED");
    denied.builds[0].readbackStatus = TEXT;
    expectRejected(encode(denied), "INVALID_LOOKUP_RECEIPT");
  });

  it.each([0, 1])(
    "keeps a missing build or artifact in slot %i blocked despite a success summary",
    async (i) => {
      const receipt = await fixture();
      delete receipt.builds[i].artifactReadback;
      const missingArtifact = createPublicReceiptIndex(encode(receipt));
      expect(missingArtifact.status).toBe("blocked");
      expect(missingArtifact.builds[i]).toMatchObject({
        status: "missing_artifact",
        sourceSha: SOURCE,
        sizeBytes: null,
        sha256: null,
      });
      receipt.builds.splice(i, 1);
      const missingBuild = createPublicReceiptIndex(encode(receipt));
      expect(missingBuild.status).toBe("blocked");
      expect(missingBuild.builds[i]).toMatchObject({
        status: "missing_build",
        sourceSha: null,
        sizeBytes: null,
        sha256: null,
      });
    },
  );

  it("rejects malformed JSON, non-UTF-8 and unsupported envelopes with fixed errors", async () => {
    expectRejected(Buffer.from(TEXT + URL), "INVALID_LOOKUP_RECEIPT");
    const receipt = await fixture();
    const invalidUtf8 = encode(receipt);
    invalidUtf8[invalidUtf8.indexOf(TEXT)] = 0xff;
    expectRejected(invalidUtf8, "INVALID_LOOKUP_RECEIPT");
    for (const patch of [
      { schemaVersion: 2 },
      { taskId: SECRET },
      { mode: URL },
      { status: TEXT },
      { builds: {} },
    ]) {
      expectRejected(
        encode({ ...receipt, ...patch }),
        "INVALID_LOOKUP_RECEIPT",
      );
    }
    expectRejected(
      encode({ ...receipt, expectedSourceSha: UDID }),
      "UNEXPECTED_SOURCE",
    );
  });

  it.each([0, 1])(
    "rejects duplicate, unknown and mismatched platforms and source substitutions at %i",
    async (i) => {
      const receipt = await fixture();
      const build = receipt.builds[i];
      const metadata = build.metadataComparison;
      for (const patch of [
        { gitCommitHash: UDID },
        { expectedSourceSha: UDID },
        { gitCommitHash: URL },
        { matchesExpectedSourceSha: false },
      ]) {
        const changed = structuredClone(receipt);
        Object.assign(
          changed.builds[i].metadataComparison.sourceRevision,
          patch,
        );
        expectRejected(encode(changed), "UNEXPECTED_SOURCE");
      }
      metadata.platform = receipt.builds[1 - i].platform;
      expectRejected(encode(receipt), "INVALID_PLATFORM");
      build.platform = metadata.platform;
      expectRejected(encode(receipt), "INVALID_PLATFORM");
      build.platform = SECRET;
      expectRejected(encode(receipt), "INVALID_PLATFORM");
    },
  );

  it.each([0, 1])(
    "rejects malformed, mismatched and unverified artifact evidence at %i",
    async (i) => {
      const receipt = await fixture();
      const artifact = receipt.builds[i].artifactReadback;
      for (const sha256 of [
        null,
        URL,
        "a".repeat(63),
        "a".repeat(64),
        [artifact.sha256],
      ]) {
        const changed = structuredClone(receipt);
        changed.builds[i].artifactReadback.sha256 = sha256;
        changed.builds[i].artifactReadback.inspection.sha256 = sha256;
        expectRejected(encode(changed), "INVALID_ARTIFACT");
      }
      for (const sizeBytes of [
        0,
        -1,
        1.5,
        artifact.sizeBytes + 1,
        String(artifact.sizeBytes),
      ]) {
        const changed = structuredClone(receipt);
        changed.builds[i].artifactReadback.sizeBytes = sizeBytes;
        expectRejected(encode(changed), "INVALID_ARTIFACT");
      }
      for (const patch of [
        { platform: SECRET },
        { sha256: TEXT },
        { size_bytes: 0 },
        { signature_verified: false },
      ]) {
        const changed = structuredClone(receipt);
        Object.assign(changed.builds[i].artifactReadback.inspection, patch);
        expectRejected(encode(changed), "INVALID_ARTIFACT");
      }
      receipt.builds[i].metadataComparison.profileAndDistribution.buildProfile =
        SECRET;
      expectRejected(encode(receipt), "UNEXPECTED_BUILD_SCOPE");
    },
  );
});
