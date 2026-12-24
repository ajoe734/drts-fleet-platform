import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

const load = createRequire(import.meta.url);
// Use ESLint's declared YAML dependency without adding a workflow dependency.
const yaml = createRequire(load.resolve("eslint/package.json"))("js-yaml");
const root = path.resolve(__dirname, "../../..");
const dir = path.join(root, "operations/verification/native-existing-builds");
const { EXPECTED_DRIVER_PROJECT } = load(path.join(dir, "lookup.cjs"));

type Step = { if?: string; uses?: string; with?: Record<string, unknown> };
const steps: Step[] = yaml.load(
  fs.readFileSync(
    path.join(root, ".github/workflows/build-driver-ios.yml"),
    "utf8",
  ),
).jobs.build.steps;
const uploads = steps.filter((step) =>
  step.uses?.startsWith("actions/upload-artifact"),
);

const android = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ios = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const source = "fe90a5812bbf9ee3f2c31f1f0c35b674d5fcf2b2";
const head = "d".repeat(40);
const pins = {
  ANDROID: {
    size: 115174640,
    sha256: "45a5a1d5afa867fa278fcd60071898a1548425bd18709dc1a99e7dc24700ea59",
  },
  IOS: {
    size: 16276811,
    sha256: "a3e151e306b3b3ecf179b63c7eb91c70173dbd45672c372ab7eb5491e04ee7fa",
  },
};
const out = ".artifacts/native-existing-builds";
const sealedFile = `${out}/driver-existing-builds-receipt.cms`;
const indexFile = `${out}/driver-existing-builds-index.json`;

let keys: string;
beforeAll(() => {
  keys = fs.mkdtempSync(path.join(os.tmpdir(), "seal-receipt-keys-"));
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-nodes", "-newkey", "rsa:3072", "-days", "30"],
      ...["-subj", "/CN=recipient", "-keyout", "key.pem", "-out", "cert.pem"],
    ],
    { cwd: keys, stdio: "ignore" },
  );
}, 30_000);
afterAll(() => fs.rmSync(keys, { recursive: true, force: true }));

let cwd: string;
let bin: string;
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "seal-receipt-"));
  bin = path.join(cwd, "bin");
  fs.mkdirSync(bin);
  const openssl = execFileSync("sh", ["-c", "command -v openssl"], {
    encoding: "utf8",
  }).trim();
  fs.symlinkSync(openssl, path.join(bin, "openssl"));
  const executable = (name: string, body: string) =>
    fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\n${body}\n`, {
      mode: 0o700,
    });
  executable(
    "npx",
    `const id = process.argv[5];
if (process.env.OUTCOME === "DENIED") {
  process.stderr.write("Entity Not Authorized: TurtleBuildEntity[" + id + "]");
  process.exit(1);
}
const platform = id === "${android}" ? "ANDROID" : "IOS";
process.stdout.write(JSON.stringify({
  id, platform, status: process.env.OUTCOME,
  project: { id: process.env.DRIVER_APP_EAS_PROJECT_ID, slug: "drts-driver-app" },
  buildProfile: "preview", distribution: "INTERNAL",
  appVersion: "0.1.0", appBuildVersion: "1", gitCommitHash: "${source}",
  artifacts: { applicationArchiveUrl: "https://expo.dev/" + platform },
}));`,
  );
  executable(
    "python3",
    `const [, , , platform, file] = process.argv;
process.stdout.write(JSON.stringify({
  platform, app_identifier: "com.cctechsupport.drts.driver",
  app_version: "0.1.0", app_build_version: "1", signature_verified: true,
  size_bytes: require("node:fs").statSync(file).size,
  sha256: ${JSON.stringify(pins)}[platform].sha256,
}));`,
  );
  // The pinned artifacts are private and no other bytes have their digests, so
  // the simulated download has the pinned sizes and reports the pinned digests.
  fs.writeFileSync(
    path.join(bin, "download.cjs"),
    `const crypto = require("node:crypto");
const pins = Object.values(${JSON.stringify(pins)});
const { createHash } = crypto;
crypto.createHash = (name) => {
  const hash = createHash(name);
  let size = 0;
  return {
    update(data) { size += data.length; hash.update(data); return this; },
    digest: (encoding) =>
      pins.find((pin) => pin.size === size)?.sha256 ?? hash.digest(encoding),
  };
};
globalThis.fetch = async (url) => ({
  ok: true, status: 200,
  body: (function* () {
    let left = ${JSON.stringify(pins)}[url.split("/").pop()].size;
    if (process.env.OTHER_ARTIFACT) left -= 1;
    for (; left > 0; left -= 1048576) yield Buffer.alloc(Math.min(left, 1048576));
  })(),
});`,
  );
});
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

// EAS, the download and the inspector are simulated. lookup.cjs, receipt-cli.cjs
// and OpenSSL are real. No ambient Git, npx or credentials.
function lookup(overrides: Record<string, string> = {}) {
  const output = path.join(cwd, "step-output");
  fs.writeFileSync(output, "");
  const { status, stdout, stderr, error } = spawnSync(
    process.execPath,
    [path.join(dir, "lookup.cjs"), "lookup"],
    {
      cwd,
      encoding: "utf8",
      timeout: 20_000,
      env: {
        PATH: bin,
        TMPDIR: cwd,
        NODE_OPTIONS: `--require=${path.join(bin, "download.cjs")}`,
        EXPO_TOKEN: "private-fixture-token",
        DRIVER_APP_EAS_PROJECT_ID: EXPECTED_DRIVER_PROJECT.projectId,
        LOOKUP_ANDROID_BUILD_ID: android,
        LOOKUP_IOS_BUILD_ID: ios,
        LOOKUP_EXPECTED_SOURCE_SHA: source,
        LOOKUP_RECIPIENT_CERTIFICATE: fs.readFileSync(
          path.join(keys, "cert.pem"),
          "utf8",
        ),
        GITHUB_SHA: head,
        GITHUB_OUTPUT: output,
        OUTCOME: "FINISHED",
        ...overrides,
      },
    },
  );
  expect(error).toBeUndefined();
  return { status, stdout, stderr, output: fs.readFileSync(output, "utf8") };
}

const open = () =>
  execFileSync("openssl", [
    ...["cms", "-decrypt", "-binary", "-inform", "DER"],
    ...["-in", path.join(cwd, sealedFile)],
    ...["-inkey", path.join(keys, "key.pem")],
  ]);

/** Every file a later step could read, apart from the test's own tools. */
const files = () =>
  fs
    .readdirSync(cwd, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(cwd, path.join(entry.parentPath, entry.name)))
    .filter((file) => !file.startsWith("bin/"))
    .sort();

function expectNoIds(result: ReturnType<typeof lookup>) {
  const contents = files().map((file) => fs.readFileSync(path.join(cwd, file)));
  for (const text of [result.stdout, result.stderr, ...contents])
    for (const id of [android, ios]) expect(text.includes(id)).toBe(false);
}

const unindexed = (status: string) => ({
  status: 1,
  stdout: "",
  stderr: `Existing Driver EAS build lookup finished with status=${status}; sealed receipt written, no public index.\n`,
  output: "receipt_written=true\n",
});

describe("public index from the hosted Driver lookup", () => {
  it("is uploaded beside the sealed receipt, only after a successful lookup", () => {
    expect(uploads.map((step) => step.with!.path)).toEqual([
      sealedFile,
      indexFile,
    ]);
    // Without a status function, Actions also requires every earlier step to
    // have succeeded. The sealed receipt is uploaded after a failure as well.
    expect(uploads[1]!.if).toBe("${{ inputs.mode == 'lookup-existing' }}");
    expect(uploads[0]!.if).toContain("always()");
    expect(uploads[1]!.with).toMatchObject({
      name: "driver-eas-existing-builds-index-${{ github.run_id }}-${{ github.run_attempt }}",
      "include-hidden-files": true,
      "if-no-files-found": "error",
    });
  });

  it("matches receipt-cli export of the decrypted original and passes verify", () => {
    const result = lookup();
    expect(result).toEqual({
      status: 0,
      stdout: "",
      stderr: "",
      output: "receipt_written=true\n",
    });
    expect(files()).toEqual([indexFile, sealedFile, "step-output"]);
    expectNoIds(result);

    const original = open();
    const published = fs.readFileSync(path.join(cwd, indexFile));
    expect(JSON.parse(published.toString())).toMatchObject({
      status: "pair_indexed",
      controlledReceiptSha256: createHash("sha256")
        .update(original)
        .digest("hex"),
    });

    // Release control repeats the export and verifies against the hosted index.
    const controlled = (name: string, data: string | Buffer) => {
      const file = path.join(cwd, name);
      fs.writeFileSync(file, data);
      return file;
    };
    const receipt = controlled("original.json", original);
    const expectations = controlled(
      "expectations.json",
      JSON.stringify({
        androidBuildId: android,
        iosBuildId: ios,
        reviewedHeadSha: head,
      }),
    );
    const cli = (command: string, index: string) =>
      execFileSync(
        process.execPath,
        [path.join(dir, "receipt-cli.cjs"), command],
        {
          env: {
            PD01_RECEIPT_FILE: receipt,
            PD01_INDEX_FILE: index,
            PD01_EXPECTATIONS_FILE: expectations,
          },
        },
      );
    const repeated = path.join(cwd, "repeated.json");
    cli("export", repeated);
    expect(fs.readFileSync(repeated).equals(published)).toBe(true);
    cli("verify", path.join(cwd, indexFile));
  }, 30_000);

  it.each([
    ["other artifact", "verified_finished_and_signed", { OTHER_ARTIFACT: "1" }],
    [
      "build error",
      "verified_terminal_with_build_error",
      { OUTCOME: "ERRORED" },
    ],
    ["unfinished build", "incomplete_or_failed", { OUTCOME: "IN_QUEUE" }],
    ["denial", "blocked_unauthorized_awaiting_operator", { OUTCOME: "DENIED" }],
  ])(
    "keeps only the sealed failure receipt and fails after %s",
    (_name, status, overrides) => {
      const result = lookup(overrides as Record<string, string>);
      expect(result).toEqual(unindexed(status));
      expect(files()).toEqual([sealedFile, "step-output"]);
      expectNoIds(result);
      expect(JSON.parse(open().toString()).status).toBe(status);
    },
    30_000,
  );

  it("fails without replacing an index that this run did not write", () => {
    fs.mkdirSync(path.join(cwd, out), { recursive: true });
    fs.writeFileSync(path.join(cwd, indexFile), "retained");
    expect(lookup()).toEqual(unindexed("verified_finished_and_signed"));
    expect(fs.readFileSync(path.join(cwd, indexFile), "utf8")).toBe("retained");
    expect(files()).toEqual([indexFile, sealedFile, "step-output"]);
  }, 30_000);
});
