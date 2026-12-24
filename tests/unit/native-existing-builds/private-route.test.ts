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
  vi,
} from "vitest";

const load = createRequire(import.meta.url);
// Use ESLint's declared YAML dependency without adding a workflow dependency.
const yaml = createRequire(load.resolve("eslint/package.json"))("js-yaml");

type Step = {
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};

const root = path.resolve(__dirname, "../../..");
const dir = path.join(root, "operations/verification/native-existing-builds");
const raw = fs.readFileSync(
  path.join(root, ".github/workflows/build-driver-ios.yml"),
  "utf8",
);
const workflow = yaml.load(raw);
const inputs: Record<string, unknown> = workflow.on.workflow_dispatch.inputs;
const job: { env: Record<string, string>; steps: Step[] } = workflow.jobs.build;
const only = (match: (step: Step) => boolean | undefined) => {
  const found = job.steps.filter(match);
  expect(found).toHaveLength(1);
  return found[0]!;
};
const guard = only((step) => step.run?.endsWith("lookup.cjs guard"));
const lookup = only((step) => step.run?.endsWith("lookup.cjs lookup"));
// seal-receipt.test.ts covers the other upload, the public index.
const upload = only((step) =>
  String(step.with?.path).endsWith("driver-existing-builds-receipt.cms"),
);

const android = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ios = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const token = "private-fixture-token";
const source = "fe90a5812bbf9ee3f2c31f1f0c35b674d5fcf2b2";
const head = "d".repeat(40);
const { EXPECTED_DRIVER_PROJECT, lookupExistingBuilds, writeReceipt } = load(
  path.join(dir, "lookup.cjs"),
);
const holdsId = (value: string | Buffer) =>
  value.includes(android) || value.includes(ios);

// Synthetic recipients, created for this run and deleted with it.
let keys: string;
const pem = (name: string) =>
  fs.readFileSync(path.join(keys, `${name}.crt`), "utf8");
beforeAll(() => {
  keys = fs.mkdtempSync(path.join(os.tmpdir(), "private-route-keys-"));
  for (const [name, algorithm] of [
    ["recipient", ["rsa:3072"]],
    ["other", ["rsa:3072"]],
    ["short", ["rsa:2048"]],
    ["curve", ["ec", "-pkeyopt", "ec_paramgen_curve:P-256"]],
  ] as const)
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-nodes", "-days", "30", "-subj", "/CN=recipient"],
        ...["-newkey", ...algorithm],
        ...["-keyout", path.join(keys, `${name}.key`)],
        ...["-out", path.join(keys, `${name}.crt`)],
      ],
      { stdio: "ignore" },
    );
}, 60_000);
afterAll(() => fs.rmSync(keys, { recursive: true, force: true }));

let cwd: string;
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "private-route-"));
});
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

// The values a release operator would configure. The retired inputs are here
// too, so a workflow that still reads them is caught with the same IDs.
const context = (): Record<string, Record<string, string>> => ({
  inputs: {
    mode: "lookup-existing",
    expected_source_sha: source,
    android_build_id: android,
    ios_build_id: ios,
  },
  secrets: {
    EXPO_TOKEN: token,
    DRIVER_LOOKUP_ANDROID_BUILD_ID: android,
    DRIVER_LOOKUP_IOS_BUILD_ID: ios,
  },
  vars: {
    DRIVER_APP_EAS_PROJECT_ID: EXPECTED_DRIVER_PROJECT.projectId,
    DRIVER_LOOKUP_RECIPIENT_CERTIFICATE: pem("recipient"),
  },
  github: { run_id: "5511223344", run_attempt: "1" },
});

/** Resolve `a.b || 'literal'` expressions as Actions does. Unset is empty. */
function resolve(values: Record<string, unknown> = {}, from = context()) {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      String(value).replace(/\$\{\{ (.+?) \}\}/g, (_, expression: string) => {
        for (const term of expression.split(" || ")) {
          const [scope = "", key = ""] = term.split(".");
          const found = /^'.*'$/.test(term)
            ? term.slice(1, -1)
            : from[scope]?.[key];
          if (found) return found;
        }
        return "";
      }),
    ]),
  );
}

// Only EAS, the artifact download and the inspector are simulated. The steps,
// lookup.cjs and OpenSSL are real. No ambient Git, npx or credentials.
function hosted(outcome = "ERRORED", from = context()) {
  const bin = path.join(cwd, "bin");
  if (!fs.existsSync(bin)) {
    fs.mkdirSync(bin);
    fs.symlinkSync(path.join(root, "operations"), path.join(cwd, "operations"));
    fs.symlinkSync(process.execPath, path.join(bin, "node"));
    const openssl = execFileSync("sh", ["-c", "command -v openssl"], {
      encoding: "utf8",
    }).trim();
    fs.symlinkSync(openssl, path.join(bin, "openssl"));
    const executable = (name: string, body: string) =>
      fs.writeFileSync(
        path.join(bin, name),
        `#!${process.execPath}\n${body}\n`,
        { mode: 0o700 },
      );
    executable(
      "npx",
      `require("node:fs").appendFileSync("${cwd}/eas-calls", "call\\n");
const id = process.argv[5];
const outcome = process.env.OUTCOME;
if (outcome === "DENIED") {
  process.stderr.write("Entity Not Authorized: TurtleBuildEntity[" + id + "]");
  process.exit(1);
}
process.stdout.write(JSON.stringify({
  id: outcome === "MISMATCH" ? id.toUpperCase() : id,
  platform: id === process.env.LOOKUP_ANDROID_BUILD_ID ? "ANDROID" : "IOS",
  status: outcome,
  project: { id: process.env.DRIVER_APP_EAS_PROJECT_ID, slug: "drts-driver-app" },
  gitCommitHash: process.env.LOOKUP_EXPECTED_SOURCE_SHA,
  artifacts: { applicationArchiveUrl: "https://expo.dev/" + id },
}));`,
    );
    executable(
      "python3",
      `process.stdout.write(JSON.stringify({
  platform: process.argv[3], app_identifier: "com.cctechsupport.drts.driver",
  app_version: "0.1.0", app_build_version: "1", signature_verified: true,
}));`,
    );
    fs.writeFileSync(
      path.join(bin, "download.cjs"),
      `globalThis.fetch = async () => new Response("synthetic artifact");`,
    );
  }
  const output = path.join(cwd, "step-output");
  fs.writeFileSync(output, "");
  const run = (step: Step) => {
    const { status, stdout, stderr, error } = spawnSync(
      "/bin/sh",
      ["-c", step.run!],
      {
        cwd,
        encoding: "utf8",
        timeout: 20_000,
        env: {
          ...resolve(job.env, from),
          ...resolve(step.env, from),
          PATH: bin,
          TMPDIR: cwd,
          GITHUB_SHA: head,
          GITHUB_OUTPUT: output,
          NODE_OPTIONS: `--require=${path.join(bin, "download.cjs")}`,
          OUTCOME: outcome,
        },
      },
    );
    expect(error).toBeUndefined();
    return { status, stdout, stderr };
  };
  return {
    run,
    output: () => fs.readFileSync(output, "utf8"),
    easCalls: () => {
      const log = path.join(cwd, "eas-calls");
      return fs.existsSync(log)
        ? fs.readFileSync(log, "utf8").trim().split("\n").length
        : 0;
    },
  };
}

const artifact = () => path.join(cwd, String(upload.with!.path));

/** Every file a later step could still read, apart from the test's tools. */
const leftovers = () =>
  fs
    .readdirSync(cwd, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => !file.startsWith(path.join(cwd, "bin")));

const rejected = {
  status: 1,
  stdout: "",
  stderr:
    "Existing Driver EAS build lookup failed (LOOKUP_FAILED); sensitive details withheld.\n",
};

describe("private route for the hosted Driver lookup", () => {
  it("gives the build IDs to the guard and lookup steps only", () => {
    // No retired input and no built-in ID.
    expect.soft(Object.keys(inputs)).not.toContain("android_build_id");
    expect.soft(Object.keys(inputs)).not.toContain("ios_build_id");
    expect
      .soft(raw.match(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi))
      .toBeNull();
    // The job environment reaches every step of every mode.
    expect
      .soft(Object.entries(resolve(job.env)).filter(([, v]) => holdsId(v)))
      .toEqual([]);
    const { steps, ...shared } = job;
    expect.soft(JSON.stringify(shared)).not.toContain("DRIVER_LOOKUP_");
    expect(
      steps.filter((step) => JSON.stringify(step).includes("DRIVER_LOOKUP_")),
    ).toEqual([guard, lookup]);
    for (const step of [guard, lookup]) {
      expect(step.if).toBe("${{ inputs.mode == 'lookup-existing' }}");
      // Only the secrets context is masked in the public log.
      expect(step.env).toEqual({
        LOOKUP_ANDROID_BUILD_ID:
          "${{ secrets.DRIVER_LOOKUP_ANDROID_BUILD_ID }}",
        LOOKUP_IOS_BUILD_ID: "${{ secrets.DRIVER_LOOKUP_IOS_BUILD_ID }}",
        LOOKUP_EXPECTED_SOURCE_SHA: "${{ inputs.expected_source_sha }}",
        LOOKUP_RECIPIENT_CERTIFICATE:
          "${{ vars.DRIVER_LOOKUP_RECIPIENT_CERTIFICATE }}",
      });
    }
  });

  // The synthetic artifact is not the pinned one, so no case exports an index.
  it.each([
    ["FINISHED", 1, "verified_finished_and_signed", 2],
    ["ERRORED", 1, "verified_terminal_with_build_error", 2],
    ["IN_QUEUE", 1, "incomplete_or_failed", 2],
    ["DENIED", 1, "blocked_unauthorized_awaiting_operator", 1],
  ])(
    "uploads only a sealed receipt after a %s lookup",
    (outcome, status, summary, calls) => {
      const { run, output, easCalls } = hosted(outcome);
      const checked = run(guard);
      expect(checked).toMatchObject({ status: 0, stderr: "" });
      expect(easCalls()).toBe(0);
      const result = run(lookup);
      expect(result.status).toBe(status);
      expect(easCalls()).toBe(calls);

      expect(upload.if).toContain(
        `steps.${lookup.id}.outputs.receipt_written == 'true'`,
      );
      expect(output()).toBe("receipt_written=true\n");
      const sealed = fs.readFileSync(artifact());
      expect(holdsId(sealed), "plaintext artifact").toBe(false);
      expect(sealed.includes("schemaVersion")).toBe(false);
      for (const text of [
        checked.stdout,
        result.stdout,
        result.stderr,
        output(),
        ...Object.values(resolve(upload.with)),
      ])
        expect(holdsId(text)).toBe(false);
      // Later steps share the workspace, so no plaintext may stay behind.
      expect(
        leftovers().filter((file) => holdsId(fs.readFileSync(file))),
      ).toEqual([]);

      const opened = open(artifact(), "recipient");
      expect(opened.status).toBe(0);
      const receipt = JSON.parse(opened.bytes!.toString());
      expect(receipt.status).toBe(summary);
      expect(receipt.builds.map((build: { id: string }) => build.id)).toEqual([
        android,
        ios,
      ]);
      const original = path.join(cwd, "original.json");
      writeReceipt(receipt, original);
      expect(opened.bytes!.equals(fs.readFileSync(original))).toBe(true);
    },
    30_000,
  );

  it("withholds a rejected EAS answer that repeats an ID", () => {
    const { run, output, easCalls } = hosted("MISMATCH");
    expect(run(lookup)).toEqual(rejected);
    expect(easCalls()).toBe(1);
    expect(output()).toBe("");
    expect(fs.existsSync(artifact())).toBe(false);
  });

  it.each([
    ["secrets", "DRIVER_LOOKUP_ANDROID_BUILD_ID", "android_build_id"],
    ["secrets", "DRIVER_LOOKUP_IOS_BUILD_ID", "ios_build_id"],
    ["vars", "DRIVER_LOOKUP_RECIPIENT_CERTIFICATE", ""],
    ["inputs", "expected_source_sha", ""],
  ] as const)(
    "never calls EAS when %s.%s is missing",
    (scope, name, retired) => {
      for (const value of [undefined, "", " \n", "private-invalid"]) {
        const from = context();
        delete from.inputs![retired];
        if (value === undefined) delete from[scope]![name];
        else from[scope]![name] = value;
        const { run, output, easCalls } = hosted("ERRORED", from);
        for (const step of [guard, lookup]) {
          expect.soft(run(step), String(value)).toEqual(rejected);
          expect.soft(easCalls(), String(value)).toBe(0);
        }
        expect(output()).toBe("");
        expect(fs.existsSync(artifact())).toBe(false);
      }
    },
    30_000,
  );

  it("accepts one current RSA certificate of at least 3072 bits", () => {
    const { readRecipient } = load(path.join(dir, "receipt-seal.cjs"));
    const good = pem("recipient");
    expect(readRecipient(good + "\n")).toBe(good.trim());
    const key = fs.readFileSync(path.join(keys, "recipient.key"), "utf8");
    for (const value of [
      good + pem("other"),
      good + key,
      key,
      good.replace(/\n[^\n]{20}/, "\n"),
      pem("short"),
      pem("curve"),
    ])
      expect(() => readRecipient(value)).toThrow(/^INVALID_RECIPIENT$/);
    const day = 86_400_000;
    try {
      for (const offset of [-day, 31 * day]) {
        vi.setSystemTime(Date.now() + offset);
        expect(() => readRecipient(good)).toThrow(/^INVALID_RECIPIENT$/);
        vi.useRealTimers();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

/** Run the README's decryption command exactly as the operator would. */
function open(sealed: string, key: string, existing?: string) {
  const readme = fs.readFileSync(path.join(dir, "README.md"), "utf8");
  const command = [...readme.matchAll(/```sh\n([\s\S]*?)```/g)]
    .map((match) => match[1]!)
    .find((block) => block.includes("openssl cms -decrypt"));
  expect(command, "README decryption command").toBeDefined();
  const file = path.join(fs.mkdtempSync(path.join(cwd, "open-")), "r.json");
  if (existing !== undefined) fs.writeFileSync(file, existing);
  const { status } = spawnSync("/bin/sh", ["-c", command!], {
    cwd,
    timeout: 20_000,
    env: {
      PATH: process.env.PATH,
      PD01_SEALED_FILE: sealed,
      PD01_RECIPIENT_KEY_FILE: path.join(keys, `${key}.key`),
      PD01_RECEIPT_FILE: file,
    },
  });
  const left = fs.readdirSync(path.dirname(file));
  expect(left).toEqual(status === 0 || existing ? ["r.json"] : []);
  return { status, file, bytes: status === 0 ? fs.readFileSync(file) : null };
}

describe("sealed PD-01 receipt", () => {
  const driver = EXPECTED_DRIVER_PROJECT.appIdentifier;
  const pins = {
    ANDROID: {
      sizeBytes: 115174640,
      sha256:
        "45a5a1d5afa867fa278fcd60071898a1548425bd18709dc1a99e7dc24700ea59",
    },
    IOS: {
      sizeBytes: 16276811,
      sha256:
        "a3e151e306b3b3ecf179b63c7eb91c70173dbd45672c372ab7eb5491e04ee7fa",
    },
  };
  let original: Buffer;
  let sealed: string;

  beforeEach(async () => {
    const receipt = await lookupExistingBuilds(
      {
        EXPO_TOKEN: token,
        DRIVER_APP_EAS_PROJECT_ID: EXPECTED_DRIVER_PROJECT.projectId,
        LOOKUP_ANDROID_BUILD_ID: android,
        LOOKUP_IOS_BUILD_ID: ios,
        LOOKUP_EXPECTED_SOURCE_SHA: source,
      },
      {
        git: ([command]: string[]) => (command === "rev-parse" ? head : ""),
        viewBuild: (id: string) => ({
          id,
          platform: id === android ? "ANDROID" : "IOS",
          status: "FINISHED",
          project: {
            id: EXPECTED_DRIVER_PROJECT.projectId,
            slug: "drts-driver-app",
          },
          buildProfile: "preview",
          distribution: "INTERNAL",
          appVersion: "0.1.0",
          appBuildVersion: "1",
          gitCommitHash: source,
          gitCommitMessage: "synthetic 測試\r\n",
          artifacts: { applicationArchiveUrl: "https://expo.dev/synthetic" },
        }),
        downloadToFile: (_url: string, file: string) => ({
          httpStatus: 200,
          ...(file.endsWith(".apk") ? pins.ANDROID : pins.IOS),
        }),
        inspectArchive: (platform: keyof typeof pins) => ({
          platform,
          app_identifier: driver,
          app_version: "0.1.0",
          app_build_version: "1",
          signature_verified: true,
          size_bytes: pins[platform].sizeBytes,
          sha256: pins[platform].sha256,
        }),
      },
    );
    const file = path.join(cwd, "original.json");
    writeReceipt(receipt, file);
    original = fs.readFileSync(file);
    const { sealReceipt } = load(path.join(dir, "receipt-seal.cjs"));
    sealed = path.join(cwd, "sealed.cms");
    fs.writeFileSync(sealed, sealReceipt(original, pem("recipient")));
  });

  it("returns the original bytes to receipt-cli export and verify", () => {
    const { status, file, bytes } = open(sealed, "recipient");
    expect(status).toBe(0);
    expect(bytes!.equals(original)).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);

    const index = path.join(cwd, "index.json");
    const expectations = path.join(cwd, "expectations.json");
    fs.writeFileSync(
      expectations,
      JSON.stringify({
        androidBuildId: android,
        iosBuildId: ios,
        reviewedHeadSha: head,
      }),
    );
    for (const command of ["export", "verify"])
      execFileSync(
        process.execPath,
        [path.join(dir, "receipt-cli.cjs"), command],
        {
          env: {
            PD01_RECEIPT_FILE: file,
            PD01_INDEX_FILE: index,
            PD01_EXPECTATIONS_FILE: expectations,
          },
        },
      );
    const published = fs.readFileSync(index);
    expect(JSON.parse(published.toString()).controlledReceiptSha256).toBe(
      createHash("sha256").update(original).digest("hex"),
    );
    expect(holdsId(published)).toBe(false);
  });

  it("does not replace an existing original", () => {
    const { status, file } = open(sealed, "recipient", "retained");
    expect(status).not.toBe(0);
    expect(fs.readFileSync(file, "utf8")).toBe("retained");
  });

  it("rejects the wrong key and any altered ciphertext", () => {
    expect(open(sealed, "other").status).not.toBe(0);
    const bytes = fs.readFileSync(sealed);
    const altered = path.join(cwd, "altered.cms");
    const at = (fraction: number) => Math.floor((bytes.length - 1) * fraction);
    // The final offsets hit the authentication tag, after all the content.
    for (const offset of [...[0, 0.02, 0.05, 0.1, 0.5, 0.9].map(at), at(1)]) {
      const copy = Buffer.from(bytes);
      copy[offset]! ^= 1;
      fs.writeFileSync(altered, copy);
      expect(open(altered, "recipient").status, `offset ${offset}`).not.toBe(0);
    }
    fs.writeFileSync(altered, bytes.subarray(0, -20));
    expect(open(altered, "recipient").status).not.toBe(0);
  }, 30_000);
});
