import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";

test("checks offline source pins, ELF parsing and staged package compatibility", () => {
  const result = spawnSync(
    "python3",
    [
      "-B",
      "-m",
      "unittest",
      "discover",
      "-s",
      __dirname,
      "-p",
      "test_*.py",
      "-v",
    ],
    { encoding: "utf8", timeout: 150_000 },
  );
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 160_000);
