import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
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
const cli = load.resolve(
  "../../../operations/verification/native-existing-builds/lookup.cjs",
);
const { EXPECTED_DRIVER_PROJECT, writeReceipt } = load(cli);
const execute = promisify(execFile);
const rejected = {
  status: 1,
  stdout: "",
  stderr:
    "Existing Driver EAS build lookup failed (LOOKUP_FAILED); sensitive details withheld.\n",
  output: "",
};

describe("original lookup receipt", () => {
  let cwd: string;
  let file: string;
  let keys: string;
  let openssl: string;

  beforeAll(() => {
    keys = fs.mkdtempSync(path.join(os.tmpdir(), "private-origin-keys-"));
    openssl = execFileSync("sh", ["-c", "command -v openssl"], {
      encoding: "utf8",
    }).trim();
    execFileSync(
      openssl,
      [
        ...["req", "-x509", "-nodes", "-newkey", "rsa:3072", "-days", "30"],
        ...["-subj", "/CN=recipient", "-keyout", "key.pem", "-out", "cert.pem"],
      ],
      { cwd: keys, stdio: "ignore" },
    );
  }, 30_000);
  afterAll(() => fs.rmSync(keys, { recursive: true, force: true }));

  const opened = () =>
    execFileSync(
      openssl,
      [
        ...["cms", "-decrypt", "-binary", "-inform", "DER", "-in", file],
        ...["-inkey", path.join(keys, "key.pem")],
      ],
      { encoding: "utf8" },
    );

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "private-origin-"));
    file = path.join(
      cwd,
      ".artifacts/native-existing-builds/driver-existing-builds-receipt.cms",
    );
    fs.symlinkSync(openssl, path.join(cwd, "openssl"));
  });
  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

  // Only this test's executables are visible. No ambient Git, npx or credentials.
  async function run(command: string, overrides: NodeJS.ProcessEnv = {}) {
    const output = path.join(cwd, randomUUID());
    fs.writeFileSync(output, "");
    const result = await execute(process.execPath, [cli, command], {
      cwd,
      env: {
        PATH: cwd,
        TMPDIR: cwd,
        EXPO_TOKEN: "private-fixture-token",
        DRIVER_APP_EAS_PROJECT_ID: EXPECTED_DRIVER_PROJECT.projectId,
        LOOKUP_ANDROID_BUILD_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        LOOKUP_IOS_BUILD_ID: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        LOOKUP_EXPECTED_SOURCE_SHA: "d".repeat(40),
        LOOKUP_RECIPIENT_CERTIFICATE: fs.readFileSync(
          path.join(keys, "cert.pem"),
          "utf8",
        ),
        GITHUB_SHA: "e".repeat(40),
        GITHUB_OUTPUT: output,
        ...overrides,
      },
      encoding: "utf8",
      timeout: 5000,
    }).then(
      ({ stdout, stderr }) => ({ status: 0, stdout, stderr }),
      (error) => {
        if (error.code !== 1) throw error;
        return { status: 1, stdout: error.stdout, stderr: error.stderr };
      },
    );
    return { ...result, output: fs.readFileSync(output, "utf8") };
  }

  it("preserves the first writeReceipt byte for byte", () => {
    const first = { diagnostic: "private fixture 測試" };
    writeReceipt(first, file);
    const bytes = fs.readFileSync(file);
    expect(bytes.toString()).toBe(JSON.stringify(first, null, 2) + "\n");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect.soft(() => writeReceipt({ diagnostic: "second" }, file)).toThrow();
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
  });

  it("preserves the first CLI lookup and withholds the next step output", async () => {
    const first = await run("lookup");
    const bytes = fs.readFileSync(file);
    expect(JSON.parse(opened()).status).toBe("incomplete_or_failed");
    const second = await run("lookup", { GITHUB_SHA: "f".repeat(40) });
    expect.soft(fs.readFileSync(file).equals(bytes)).toBe(true);
    expect.soft(second).toEqual(rejected);
    expect(first).toEqual({
      status: 1,
      stdout: "",
      stderr:
        "Existing Driver EAS build lookup finished with status=incomplete_or_failed; sealed receipt written, no public index.\n",
      output: "receipt_written=true\n",
    });
  });

  it.each(["hard", "symbolic", "dangling"])(
    "refuses a %s link without changing the entry or its target",
    async (kind) => {
      const target = path.join(cwd, "private-target");
      const bytes = Buffer.from([0xff, 0, 0x0a]);
      if (kind !== "dangling") fs.writeFileSync(target, bytes);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (kind === "hard") fs.linkSync(target, file);
      else fs.symlinkSync(target, file);
      const entry = fs.lstatSync(file);
      expect(() => writeReceipt({ diagnostic: "second" }, file)).toThrow();
      expect(await run("lookup")).toEqual(rejected);
      expect(fs.lstatSync(file).ino).toBe(entry.ino);
      if (kind !== "hard") expect(fs.readlinkSync(file)).toBe(target);
      if (kind === "dangling") expect(fs.existsSync(target)).toBe(false);
      else expect(fs.readFileSync(target)).toEqual(bytes);
    },
  );

  it("never signals an older receipt on guard or lookup rejection", async () => {
    writeReceipt({ diagnostic: "old" }, file);
    const bytes = fs.readFileSync(file);
    for (const command of ["guard", "lookup"]) {
      expect(
        await run(command, { LOOKUP_IOS_BUILD_ID: "private-invalid" }),
      ).toEqual(rejected);
    }
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it.each(["throw", "truncate"])(
    "withholds the fixed file and output on a partial write (%s)",
    async (fault) => {
      // Inject a disk fault only at the actual receipt write in the child.
      const preload = path.join(cwd, "disk-fault.cjs");
      fs.writeFileSync(
        preload,
        `
const fs = require("node:fs");
const write = fs.writeFileSync;
fs.writeFileSync = (file, data, options) => {
  if (Buffer.isBuffer(data) && String(file).includes("/.receipt-")) {
    write(file, data.subarray(0, 8), options);
    write("fault-observed", "partial");
    if (process.env.FAULT === "throw") throw Error(process.env.EXPO_TOKEN);
    return;
  }
  return write(file, data, options);
};
`,
      );
      expect(
        await run("lookup", {
          NODE_OPTIONS: `--require=${preload}`,
          FAULT: fault,
        }),
      ).toEqual(rejected);
      expect(fs.readFileSync(path.join(cwd, "fault-observed"), "utf8")).toBe(
        "partial",
      );
      expect(fs.readdirSync(path.dirname(file))).toEqual([]);
    },
  );

  it("signals a complete authorization failure without exposing the CLI diagnostic", async () => {
    fs.writeFileSync(
      path.join(cwd, "npx"),
      `#!${process.execPath}
process.stderr.write("Entity Not Authorized " + process.env.EXPO_TOKEN);
process.exitCode = 1;
`,
      { mode: 0o700 },
    );
    expect(await run("lookup")).toEqual({
      status: 1,
      stdout: "",
      stderr:
        "Existing Driver EAS build lookup finished with status=blocked_unauthorized_awaiting_operator; sealed receipt written, no public index.\n",
      output: "receipt_written=true\n",
    });
    const original = opened();
    expect(original).not.toContain("private-fixture-token");
    expect(JSON.parse(original)).toMatchObject({
      status: "blocked_unauthorized_awaiting_operator",
      builds: [
        { readbackStatus: "blocked_cli_view_failed" },
        { readbackStatus: "skipped_after_authorization_denial" },
      ],
    });
  });

  it("publishes and signals exactly one complete receipt across concurrent CLI processes", async () => {
    fs.writeFileSync(
      path.join(cwd, "npx"),
      `#!${process.execPath}
if (process.env.GITHUB_OUTPUT) process.exit(1);
const id = process.argv[5];
process.stdout.write(JSON.stringify({
  id, platform: id === process.env.LOOKUP_ANDROID_BUILD_ID ? "ANDROID" : "IOS",
  status: "ERRORED",
}));
`,
      { mode: 0o700 },
    );
    const shas = ["1", "2", "3", "4"].map((digit) => digit.repeat(40));
    const results = await Promise.all(
      shas.map((sha) => run("lookup", { GITHUB_SHA: sha })),
    );
    const receipt = JSON.parse(opened());
    expect(receipt.status).toBe("verified_terminal_with_build_error");
    expect(receipt.builds).toHaveLength(2);
    expect(shas).toContain(receipt.checkedOutHeadSha);
    expect(results).toEqual(
      shas.map((sha) =>
        sha === receipt.checkedOutHeadSha
          ? {
              status: 1,
              stdout: "",
              stderr:
                "Existing Driver EAS build lookup finished with status=verified_terminal_with_build_error; sealed receipt written, no public index.\n",
              output: "receipt_written=true\n",
            }
          : rejected,
      ),
    );
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
  });
});
