import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const load = createRequire(import.meta.url);
const dir = "../../../operations/verification/native-existing-builds/";
const cli = load.resolve(dir + "receipt-cli.cjs");
const { lookupExistingBuilds, writeReceipt } = load(dir + "lookup.cjs");
const { createPublicReceiptIndex } = load(dir + "public-receipt-index.cjs");

const expected = {
  androidBuildId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  iosBuildId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  reviewedHeadSha: "d".repeat(40),
};
const project = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const source = "fe90a5812bbf9ee3f2c31f1f0c35b674d5fcf2b2";
const driver = "com.cctechsupport.drts.driver";
const diagnostic = "private fixture 測試";
const artifacts = {
  ANDROID: {
    sizeBytes: 115174640,
    sha256: "45a5a1d5afa867fa278fcd60071898a1548425bd18709dc1a99e7dc24700ea59",
  },
  IOS: {
    sizeBytes: 16276811,
    sha256: "a3e151e306b3b3ecf179b63c7eb91c70173dbd45672c372ab7eb5491e04ee7fa",
  },
};

// Only Git, build views, downloads and inspection results are simulated.
async function fixture(pair = expected) {
  const receipt = await lookupExistingBuilds(
    {
      EXPO_TOKEN: "synthetic-only",
      DRIVER_APP_EAS_PROJECT_ID: project,
      LOOKUP_ANDROID_BUILD_ID: pair.androidBuildId,
      LOOKUP_IOS_BUILD_ID: pair.iosBuildId,
      LOOKUP_EXPECTED_SOURCE_SHA: source,
    },
    {
      expectedProjectId: project,
      git: ([command]: string[]) =>
        command === "rev-parse" ? pair.reviewedHeadSha : "commit",
      viewBuild: (id: string) => ({
        id,
        platform: id === pair.androidBuildId ? "ANDROID" : "IOS",
        status: "FINISHED",
        project: { id: project, slug: "drts-driver-app" },
        appIdentifier: driver,
        buildProfile: "preview",
        distribution: "INTERNAL",
        appVersion: "0.1.0",
        appBuildVersion: "1",
        gitCommitHash: source,
        artifacts: { applicationArchiveUrl: "https://expo.dev/synthetic" },
      }),
      downloadToFile: (_url: string, file: string) => ({
        httpStatus: 200,
        ...(file.endsWith(".apk") ? artifacts.ANDROID : artifacts.IOS),
      }),
      inspectArchive: (platform: keyof typeof artifacts) => ({
        platform,
        app_identifier: driver,
        app_version: "0.1.0",
        app_build_version: "1",
        signature_verified: true,
        size_bytes: artifacts[platform].sizeBytes,
        sha256: artifacts[platform].sha256,
      }),
    },
  );
  return {
    ...receipt,
    project: { ...receipt.project, expectedProjectId: project },
    diagnostic,
  };
}

const success = { status: 0, stdout: "", stderr: "" };
const failure = { status: 1, stdout: "", stderr: "RECEIPT_FAILED\n" };

describe("offline PD-01 receipt CLI", () => {
  let cwd: string;
  let original: string;
  let index: string;
  let mapping: string;

  beforeEach(async () => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "private-pd01-"));
    original = path.join(cwd, "original.json");
    index = path.join(cwd, "retained.json");
    mapping = path.join(cwd, "expectations.json");
    writeReceipt(await fixture(), original);
    fs.writeFileSync(mapping, JSON.stringify(expected));
  });
  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

  // Each variant gets its own input. Only raw or malformed bytes bypass the writer.
  function variant(value: unknown) {
    const file = path.join(cwd, randomUUID());
    if (typeof value === "string" || Buffer.isBuffer(value)) {
      fs.writeFileSync(file, value, { flag: "wx", mode: 0o600 });
    } else {
      writeReceipt(value, file);
    }
    return file;
  }

  function run(args: string[], overrides: NodeJS.ProcessEnv = {}) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd,
      env: {
        PATH: cwd,
        PD01_RECEIPT_FILE: original,
        PD01_INDEX_FILE: index,
        PD01_EXPECTATIONS_FILE: args[0] === "verify" ? mapping : undefined,
        ...overrides,
      },
      encoding: "utf8",
      timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    const { status, stdout, stderr } = result;
    return { status, stdout, stderr };
  }

  it("exports only the existing projection and independently verifies exact bytes", () => {
    const bytes = fs.readFileSync(original);
    expect(run(["export"])).toEqual(success);
    const retained = fs.readFileSync(index, "utf8");
    expect(retained).toBe(
      JSON.stringify(createPublicReceiptIndex(bytes)) + "\n",
    );
    expect(JSON.parse(retained).controlledReceiptSha256).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    expect(fs.statSync(index).mode & 0o077).toBe(0);
    expect(run(["verify"])).toEqual(success);
    expect(fs.readFileSync(original)).toEqual(bytes);
    expect(fs.readFileSync(index, "utf8")).toBe(retained);
    expect(fs.readFileSync(mapping, "utf8")).toBe(JSON.stringify(expected));
    expect(fs.readdirSync(cwd).sort()).toEqual([
      "expectations.json",
      "original.json",
      "retained.json",
    ]);
  });

  it("keeps noncanonical whitespace and private fields in the digest alone", () => {
    const receipt = JSON.parse(fs.readFileSync(original, "utf8"));
    receipt.privateUrl = "https://example.invalid/controlled?secret=fixture";
    const bytes = Buffer.from(JSON.stringify(receipt) + "\r\n");
    original = variant(bytes);
    expect(run(["export"])).toEqual(success);
    const retained = fs.readFileSync(index, "utf8");
    expect(JSON.parse(retained)).toStrictEqual(createPublicReceiptIndex(bytes));
    for (const value of [
      ...Object.values(expected),
      project,
      diagnostic,
      receipt.privateUrl,
    ])
      expect(retained).not.toContain(value);
    expect(run(["verify"])).toEqual(success);
    expect(fs.readFileSync(original)).toEqual(bytes);
  });

  it("never truncates the original, its aliases or an existing index", () => {
    const bytes = fs.readFileSync(original);
    expect(run(["export"], { PD01_INDEX_FILE: original })).toEqual(failure);
    fs.linkSync(original, index);
    expect(run(["export"])).toEqual(failure);
    fs.unlinkSync(index);
    fs.symlinkSync(original, index);
    expect(run(["export"])).toEqual(failure);
    expect(fs.readFileSync(original)).toEqual(bytes);
    fs.unlinkSync(index);
    expect(run(["export"])).toEqual(success);
    const retained = fs.readFileSync(index);
    original = variant(bytes.toString() + "\n");
    expect(run(["export"])).toEqual(failure);
    expect(fs.readFileSync(index)).toEqual(retained);
  });

  it("refuses wrong sources, missing platforms and missing artifacts before creating an index", () => {
    const receipt = JSON.parse(fs.readFileSync(original, "utf8"));
    const row = receipt.builds[0];
    row.metadataComparison.sourceRevision.gitCommitHash =
      expected.reviewedHeadSha;
    original = variant(receipt);
    expect(run(["export"])).toEqual(failure);
    expect(fs.existsSync(index)).toBe(false);
    row.metadataComparison.sourceRevision.gitCommitHash = source;
    delete row.artifactReadback;
    original = variant(receipt);
    expect(run(["export"])).toEqual(failure);
    expect(fs.existsSync(index)).toBe(false);
    receipt.builds.shift();
    original = variant(receipt);
    expect(run(["export"])).toEqual(failure);
    expect(fs.existsSync(index)).toBe(false);
  });

  it("rejects an already retained blocked index without rewriting it", () => {
    const receipt = JSON.parse(fs.readFileSync(original, "utf8"));
    receipt.builds.pop();
    original = variant(receipt);
    const blocked = createPublicReceiptIndex(fs.readFileSync(original));
    expect(blocked.status).toBe("blocked");
    const retained = JSON.stringify(blocked);
    fs.writeFileSync(index, retained);
    expect(run(["verify"])).toEqual(failure);
    expect(fs.readFileSync(index, "utf8")).toBe(retained);
  });

  it("rejects a coordinated platform ID swap even with a matching retained index", async () => {
    original = variant(
      await fixture({
        ...expected,
        androidBuildId: expected.iosBuildId,
        iosBuildId: expected.androidBuildId,
      }),
    );
    expect(run(["export"])).toEqual(success);
    expect(run(["verify"])).toEqual(failure);
  });

  it("requires an independent, complete mapping and reviewed execution SHA", () => {
    const receipt = JSON.parse(fs.readFileSync(original, "utf8"));
    original = variant({ ...receipt, ...expected });
    expect(run(["export"])).toEqual(success);
    expect(run(["verify"], { PD01_EXPECTATIONS_FILE: original })).toEqual(
      failure,
    );
    for (const change of [
      { androidBuildId: undefined },
      { iosBuildId: undefined },
      { reviewedHeadSha: undefined },
      { reviewedHeadSha: "e".repeat(40) },
    ]) {
      fs.writeFileSync(mapping, JSON.stringify({ ...expected, ...change }));
      expect(run(["verify"])).toEqual(failure);
    }
  });

  it("requires the entire retained index and never replaces it after a byte change", () => {
    const bytes = fs.readFileSync(original, "utf8");
    expect(run(["export"])).toEqual(success);
    const retained = fs.readFileSync(index, "utf8");
    for (const changed of [
      bytes.slice(0, -1),
      bytes.replace(diagnostic, "changed"),
    ]) {
      expect(run(["verify"], { PD01_RECEIPT_FILE: variant(changed) })).toEqual(
        failure,
      );
      expect(fs.readFileSync(index, "utf8")).toBe(retained);
    }
    expect(fs.readFileSync(original, "utf8")).toBe(bytes);
    const altered = JSON.stringify({ ...JSON.parse(retained), builds: [] });
    fs.writeFileSync(index, altered);
    expect(run(["verify"])).toEqual(failure);
    expect(fs.readFileSync(index, "utf8")).toBe(altered);
  });

  it("does not generate a missing baseline or fall back to ambient input", () => {
    expect(run(["verify"])).toEqual(failure);
    expect(fs.existsSync(index)).toBe(false);
    expect(run(["export"], { PD01_INDEX_FILE: undefined })).toEqual(failure);
    expect(run(["export"], { PD01_RECEIPT_FILE: undefined })).toEqual(failure);
    expect(run(["export"])).toEqual(success);
    for (const name of [
      "PD01_INDEX_FILE",
      "PD01_RECEIPT_FILE",
      "PD01_EXPECTATIONS_FILE",
    ]) {
      expect(run(["verify"], { [name]: undefined })).toEqual(failure);
      expect(run(["verify"], { [name]: path.join(cwd, diagnostic) })).toEqual(
        failure,
      );
    }
  });

  it("withholds malformed bytes, JSON fragments and filesystem diagnostics", () => {
    expect(run(["export"])).toEqual(success);
    for (const input of [
      "PD01_RECEIPT_FILE",
      "PD01_INDEX_FILE",
      "PD01_EXPECTATIONS_FILE",
    ]) {
      for (const invalid of [Buffer.from([0xff]), diagnostic, ""]) {
        expect(run(["verify"], { [input]: variant(invalid) })).toEqual(failure);
      }
    }
    fs.unlinkSync(index);
    original = variant(diagnostic);
    expect(run(["export"])).toEqual(failure);
    expect(fs.existsSync(index)).toBe(false);
  });

  it("accepts only one command and no positional data", () => {
    for (const args of [[], ["unknown"], ["export", "--extra"]])
      expect(run(args)).toEqual(failure);
    expect(fs.existsSync(index)).toBe(false);
    expect(run(["export"])).toEqual(success);
    expect(run(["verify", "--extra"])).toEqual(failure);
  });
});
