import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const load = createRequire(import.meta.url);
const cli = load.resolve(
  "../../../operations/verification/native-existing-builds/lookup.cjs",
);
const { EXPECTED_DRIVER_PROJECT, writeReceipt } = load(cli);
const rejected = {
  status: 1,
  stdout: "",
  stderr:
    "Existing Driver EAS build lookup failed (LOOKUP_FAILED); sensitive details withheld.\n",
};

describe("original lookup receipt", () => {
  let cwd: string;
  let file: string;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "private-origin-"));
    file = path.join(
      cwd,
      ".artifacts/native-existing-builds/driver-existing-builds-receipt.json",
    );
  });
  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

  // Only this test's executables are visible. No ambient Git, npx or credentials.
  function run(command: string, overrides: NodeJS.ProcessEnv = {}) {
    const output = path.join(cwd, "step-output");
    fs.writeFileSync(output, "");
    const result = spawnSync(process.execPath, [cli, command], {
      cwd,
      env: {
        PATH: cwd,
        TMPDIR: cwd,
        EXPO_TOKEN: "private-fixture-token",
        DRIVER_APP_EAS_PROJECT_ID: EXPECTED_DRIVER_PROJECT.projectId,
        LOOKUP_ANDROID_BUILD_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        LOOKUP_IOS_BUILD_ID: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        LOOKUP_EXPECTED_SOURCE_SHA: "d".repeat(40),
        GITHUB_SHA: "e".repeat(40),
        GITHUB_OUTPUT: output,
        ...overrides,
      },
      encoding: "utf8",
      timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    const { status, stdout, stderr } = result;
    return { status, stdout, stderr, output: fs.readFileSync(output, "utf8") };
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

  it("preserves the first CLI lookup and withholds the next step output", () => {
    const first = run("lookup");
    const bytes = fs.readFileSync(file);
    expect(JSON.parse(bytes.toString()).status).toBe("incomplete_or_failed");
    const second = run("lookup", { GITHUB_SHA: "f".repeat(40) });
    expect.soft(fs.readFileSync(file).equals(bytes)).toBe(true);
    expect.soft(second).toEqual({ ...rejected, output: "" });
    expect(first).toEqual({
      status: 1,
      stdout: "",
      stderr:
        "Existing Driver EAS build lookup finished with status=incomplete_or_failed; controlled receipt written.\n",
      output: "receipt_written=true\n",
    });
  });
});
