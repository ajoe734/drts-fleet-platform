import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const load = createRequire(import.meta.url);
const { lookupExistingBuilds } = load(
  "../../../operations/verification/native-existing-builds/lookup.cjs",
);
const { createPublicReceiptIndex } = load(
  "../../../operations/verification/native-existing-builds/public-receipt-index.cjs",
);
const { verifyControlledReceiptBinding } = load(
  "../../../operations/verification/native-existing-builds/controlled-receipt-binding.cjs",
);

const ANDROID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const IOS = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PROJECT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const HEAD = "d".repeat(40);
const SOURCE = "fe90a5812bbf9ee3f2c31f1f0c35b674d5fcf2b2";
const EXPECTED = Object.freeze({
  androidBuildId: ANDROID,
  iosBuildId: IOS,
  reviewedHeadSha: HEAD,
});
const READBACK = "NATIVE-SIGNED-BUILD-READBACK-20261123";
const LIVE = "SR-LIVE-DRIVER-001";
const PRIVATE = "controlled-only 測試 https://example.invalid/?secret=fixture";
const DRIVER = "com.cctechsupport.drts.driver";
const PINS = {
  ANDROID: {
    sizeBytes: 115174640,
    sha256: "45a5a1d5afa867fa278fcd60071898a1548425bd18709dc1a99e7dc24700ea59",
  },
  IOS: {
    sizeBytes: 16276811,
    sha256: "a3e151e306b3b3ecf179b63c7eb91c70173dbd45672c372ab7eb5491e04ee7fa",
  },
};

// Use the producer's actual rows, summaries and downstream bindings. All Git,
// EAS, download and inspection results are synthetic.
async function fixture(android = "FINISHED", ios = "FINISHED") {
  const receipt = await lookupExistingBuilds(
    {
      EXPO_TOKEN: "synthetic-token",
      DRIVER_APP_EAS_PROJECT_ID: PROJECT,
      LOOKUP_ANDROID_BUILD_ID: ANDROID,
      LOOKUP_IOS_BUILD_ID: IOS,
      LOOKUP_EXPECTED_SOURCE_SHA: SOURCE,
    },
    {
      expectedProjectId: PROJECT,
      git: ([command]: string[]) => (command === "rev-parse" ? HEAD : "commit"),
      viewBuild: (id: string) => {
        const platform = id === ANDROID ? "ANDROID" : "IOS";
        const status = platform === "ANDROID" ? android : ios;
        if (status === "DENIED") throw new Error("Entity Not Authorized");
        if (status === "MISSING") throw new Error("Build not found");
        return {
          id,
          platform,
          status,
          project: { id: PROJECT, slug: "drts-driver-app" },
          appIdentifier: DRIVER,
          buildProfile: "preview",
          distribution: "INTERNAL",
          appVersion: "0.1.0",
          appBuildVersion: "1",
          gitCommitHash: SOURCE,
          artifacts:
            status === "FINISHED"
              ? { applicationArchiveUrl: "https://expo.dev/synthetic" }
              : {},
        };
      },
      downloadToFile: (_url: string, path: string) => ({
        httpStatus: 200,
        ...(path.endsWith(".apk") ? PINS.ANDROID : PINS.IOS),
      }),
      inspectArchive: (platform: keyof typeof PINS) => ({
        platform,
        app_identifier: DRIVER,
        app_version: "0.1.0",
        app_build_version: "1",
        signature_verified: true,
        size_bytes: PINS[platform].sizeBytes,
        sha256: PINS[platform].sha256,
      }),
    },
  );
  // Unexpected private fields must never cross the verifier boundary.
  return structuredClone({
    ...receipt,
    project: { ...receipt.project, expectedProjectId: PROJECT },
    diagnostic: PRIVATE,
  });
}

function encode(receipt: unknown) {
  return Buffer.from(JSON.stringify(receipt, null, 2) + "\n");
}

// Re-index each change to isolate checks the public projection cannot make.
function check(receipt: unknown, expected: unknown = EXPECTED) {
  const bytes = encode(receipt);
  return verifyControlledReceiptBinding(
    bytes,
    createPublicReceiptIndex(bytes),
    expected,
  );
}

function rejects(run: () => unknown, message: string) {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty("message", message);
    expect(error).not.toHaveProperty("cause");
    expect(JSON.stringify(error)).toBe("{}");
    return;
  }
  expect.fail("Expected " + message);
}

describe("controlled PD-01 receipt binding", () => {
  it("binds by platform, preserves bytes and returns only a digest and fixed states", async () => {
    const receipt = await fixture();
    receipt.builds.reverse();
    const bytes = encode(receipt);
    const index = createPublicReceiptIndex(bytes);
    const result = verifyControlledReceiptBinding(bytes, index, EXPECTED);
    expect(result).toStrictEqual({
      status: "binding_matched",
      reason: null,
      controlledReceiptSha256: createHash("sha256").update(bytes).digest("hex"),
      builds: [
        { platform: "ANDROID", status: "artifact_indexed" },
        { platform: "IOS", status: "artifact_indexed" },
      ],
    });
    expect(bytes).toEqual(encode(receipt));
    expect(index).toStrictEqual(createPublicReceiptIndex(bytes));
    expect(check(receipt)).toStrictEqual(result);
  });

  it("requires an independently supplied pair of distinct UUIDs and a separate full reviewed SHA", async () => {
    const receipt = await fixture();
    for (const expected of [
      null,
      {},
      { ...EXPECTED, androidBuildId: [ANDROID] },
      { ...EXPECTED, iosBuildId: PRIVATE },
      { ...EXPECTED, iosBuildId: ANDROID },
      { ...EXPECTED, reviewedHeadSha: SOURCE },
      { ...EXPECTED, reviewedHeadSha: HEAD.slice(0, 12) },
      { ...EXPECTED, reviewedHeadSha: [HEAD] },
    ])
      rejects(() => check(receipt, expected), "INVALID_EXPECTATIONS");

    expect(
      check(receipt, { ...EXPECTED, androidBuildId: IOS, iosBuildId: ANDROID }),
    ).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
    expect(
      check(receipt, { ...EXPECTED, reviewedHeadSha: "e".repeat(40) }),
    ).toMatchObject({ status: "blocked", reason: "execution_mismatch" });
  });

  it.each([0, 1])(
    "checks both IDs and both execution fields for slot %i",
    async (slot) => {
      const receipt = await fixture();
      const row = receipt.builds[slot];
      const other = receipt.builds[1 - slot];
      const metadata = row.metadataComparison;
      for (const field of [row, metadata]) {
        const original = field.id;
        for (const id of [other.id, undefined, PRIVATE]) {
          field.id = id;
          expect(check(receipt)).toMatchObject({
            status: "blocked",
            reason: "identity_mismatch",
          });
        }
        field.id = original;
      }
      for (const field of [receipt, metadata.sourceRevision]) {
        for (const sha of [undefined, SOURCE, "e".repeat(40)]) {
          field.checkedOutHeadSha = sha;
          expect(check(receipt)).toMatchObject({
            status: "blocked",
            reason: "execution_mismatch",
          });
        }
        field.checkedOutHeadSha = HEAD;
      }
      metadata.sourceRevision.matchesCurrentCheckoutHead = true;
      expect(check(receipt)).toMatchObject({
        status: "blocked",
        reason: "execution_mismatch",
      });
    },
  );

  it("rejects even a consistent swap of both ID records and both target lists", async () => {
    const receipt = await fixture();
    for (const row of receipt.builds) {
      row.metadataComparison.id = row.id =
        row.platform === "ANDROID" ? IOS : ANDROID;
    }
    for (const card of [READBACK, LIVE])
      receipt.downstreamCardBindings[card].targetBuildIds.reverse();
    const bytes = encode(receipt);
    expect(createPublicReceiptIndex(bytes).status).toBe("pair_indexed");
    expect(check(receipt)).toMatchObject({
      status: "blocked",
      reason: "identity_mismatch",
    });
  });

  it.each([READBACK, LIVE])(
    "requires the exact ordered targets and key for %s",
    async (card) => {
      const receipt = await fixture();
      const bindings = receipt.downstreamCardBindings;
      const original = bindings[card];
      for (const targetBuildIds of [
        [IOS, ANDROID],
        [ANDROID, ANDROID],
        [ANDROID],
        [ANDROID, IOS, PRIVATE],
        undefined,
      ]) {
        bindings[card] = { ...original, targetBuildIds };
        expect(check(receipt)).toMatchObject({
          status: "blocked",
          reason: "downstream_mismatch",
        });
      }
      bindings[card] = { ...original, requiredAcceptanceKey: PRIVATE };
      expect(check(receipt)).toMatchObject({
        status: "blocked",
        reason: "downstream_mismatch",
      });
      delete bindings[card];
      expect(check(receipt)).toMatchObject({
        status: "blocked",
        reason: "downstream_mismatch",
      });
    },
  );

  it.each([
    [READBACK, { terminalStateReadBack: false }],
    [READBACK, { signedArtifactsVerified: false }],
    [READBACK, { status: "terminal_build_error_observed" }],
    [LIVE, { nativeBuildCandidateVerified: false }],
    [LIVE, { physicalDeviceLifecycleGatesIncluded: true }],
    [LIVE, { remainingOriginalCardGates: [] }],
  ] as const)(
    "rejects contradictory flags or gates on %s for %j",
    async (card, patch) => {
      const receipt = await fixture();
      Object.assign(receipt.downstreamCardBindings[card], patch);
      expect(check(receipt)).toMatchObject({
        status: "blocked",
        reason: "downstream_mismatch",
      });
    },
  );

  it.each([
    [
      "ERRORED",
      "FINISHED",
      "build_errored",
      "artifact_indexed",
      "build_errored",
    ],
    [
      "FINISHED",
      "ERRORED",
      "artifact_indexed",
      "build_errored",
      "build_errored",
    ],
    [
      "CANCELED",
      "IN_QUEUE",
      "build_canceled",
      "not_finished",
      "incomplete_or_failed",
    ],
    [
      "DENIED",
      "FINISHED",
      "blocked_cli_view_failed",
      "skipped_after_authorization_denial",
      "authorization_denied",
    ],
    [
      "MISSING",
      "FINISHED",
      "blocked_cli_view_failed",
      "artifact_indexed",
      "incomplete_or_failed",
    ],
  ])(
    "retains %s / %s without disclosing private fields or granting acceptance",
    async (android, ios, first, second, reason) => {
      const receipt = await fixture(android, ios);
      for (const row of receipt.builds) {
        if (row.cliFailure) row.cliFailure.classification = PRIVATE;
        row.artifactReadback.reason = PRIVATE;
      }
      expect(check(receipt)).toStrictEqual({
        status: "blocked",
        reason,
        controlledReceiptSha256: createHash("sha256")
          .update(encode(receipt))
          .digest("hex"),
        builds: [
          { platform: "ANDROID", status: first },
          { platform: "IOS", status: second },
        ],
      });
      receipt.downstreamCardBindings[LIVE].nativeBuildCandidateVerified = true;
      expect(check(receipt)).toMatchObject({
        status: "blocked",
        reason: "downstream_mismatch",
      });
    },
  );

  it("refuses inconsistent summaries even with valid artifacts or positive bindings", async () => {
    const receipt = await fixture();
    for (const patch of [
      { status: "incomplete_or_failed" },
      { awaitingOperatorAction: true },
    ])
      expect(check({ ...receipt, ...patch })).toMatchObject({
        status: "blocked",
        reason: "inconsistent_readback",
      });
    const denied = await fixture("DENIED");
    denied.builds[1].id = ANDROID;
    expect(check(denied)).toMatchObject({
      status: "blocked",
      reason: "identity_mismatch",
    });
    const failed = await fixture("ERRORED");
    failed.status = receipt.status;
    failed.downstreamCardBindings = receipt.downstreamCardBindings;
    expect(check(failed)).toMatchObject({
      status: "blocked",
      reason: "inconsistent_readback",
      builds: [{ status: "build_errored" }, { status: "artifact_indexed" }],
    });
  });

  it("rejects a finished row with contradictory source, error or retry evidence", async () => {
    const receipt = await fixture();
    const row = receipt.builds[0];
    const metadata = row.metadataComparison;
    for (const [field, patch] of [
      [metadata.sourceRevision, { commitHashValid: false }],
      [metadata.terminalState, { error: { message: PRIVATE } }],
      [row, { retryPerformed: true }],
      [row, { alternateIdentityUsed: true }],
      [row, { cliFailure: PRIVATE }],
    ]) {
      const original = { ...field };
      Object.assign(field, patch);
      expect(check(receipt)).toMatchObject({
        status: "blocked",
        reason: "inconsistent_readback",
      });
      Object.assign(field, original);
    }
  });

  it.each([0, 1])(
    "never upgrades missing, duplicate or mismatched evidence in slot %i",
    async (slot) => {
      const receipt = await fixture();
      const row = receipt.builds[slot];
      row.metadataComparison.sourceRevision.gitCommitHash = HEAD;
      rejects(() => check(receipt), "UNEXPECTED_SOURCE");
      row.metadataComparison.sourceRevision.gitCommitHash = SOURCE;
      row.artifactReadback.sha256 = row.artifactReadback.inspection.sha256 =
        "0".repeat(64);
      rejects(() => check(receipt), "INVALID_ARTIFACT");
      delete row.artifactReadback;
      expect(check(receipt).builds[slot].status).toBe("missing_artifact");
      receipt.builds.splice(slot, 1);
      const missing = check(receipt);
      expect(missing).toMatchObject({
        status: "blocked",
        reason: "missing_evidence",
      });
      expect(missing.builds[slot].status).toBe("missing_build");
      receipt.builds.push(receipt.builds[0]);
      rejects(() => check(receipt), "INVALID_PLATFORM");
    },
  );

  it("binds the entire retained index to exact bytes, even for a failure or a private-only change", async () => {
    for (const receipt of [await fixture(), await fixture("ERRORED")]) {
      const bytes = encode(receipt);
      const index = createPublicReceiptIndex(bytes);
      for (const replaced of [
        bytes.subarray(0, -1),
        encode({ ...receipt, diagnostic: "changed" }),
      ]) {
        rejects(
          () => verifyControlledReceiptBinding(replaced, index, EXPECTED),
          "PUBLIC_INDEX_MISMATCH",
        );
      }
      for (const invalid of [
        undefined,
        { ...index, controlledReceiptSha256: PRIVATE },
        { ...index, builds: [] },
      ])
        rejects(
          () => verifyControlledReceiptBinding(bytes, invalid, EXPECTED),
          "PUBLIC_INDEX_MISMATCH",
        );
    }
  });

  it("emits fixed errors for invalid input, including malformed UTF-8 and private JSON fragments", async () => {
    for (const bytes of [PRIVATE, Buffer.from(PRIVATE), Buffer.from([0xff])])
      rejects(
        () => verifyControlledReceiptBinding(bytes, {}, EXPECTED),
        "INVALID_LOOKUP_RECEIPT",
      );
    const receipt = await fixture();
    receipt.expectedSourceSha = HEAD;
    rejects(() => check(receipt), "UNEXPECTED_SOURCE");
  });

  it("does not forward exceptions from caller-provided inputs", async () => {
    const bytes = encode(await fixture());
    const index = createPublicReceiptIndex(bytes);
    const unreadable = {
      get androidBuildId() {
        throw new Error(PRIVATE);
      },
    };
    rejects(
      () => verifyControlledReceiptBinding(bytes, index, unreadable),
      "INVALID_EXPECTATIONS",
    );
    const badIndex = {
      ...index,
      get builds() {
        throw new Error(PRIVATE);
      },
    };
    rejects(
      () => verifyControlledReceiptBinding(bytes, badIndex, EXPECTED),
      "PUBLIC_INDEX_MISMATCH",
    );
  });

  it("hashes the actual Buffer even if its valueOf points at an earlier original", async () => {
    const original = encode(await fixture());
    const retained = createPublicReceiptIndex(original);
    const replaced = original.subarray(0, -1);
    replaced.valueOf = () => original;
    rejects(
      () => verifyControlledReceiptBinding(replaced, retained, EXPECTED),
      "PUBLIC_INDEX_MISMATCH",
    );
  });
});
