import { spawnSync } from "node:child_process";
import path from "node:path";
import { expect, test } from "vitest";

test("checks actual ELF parsing and rejects incomplete or incompatible staged packages", () => {
  const result = spawnSync(
    "python3",
    [path.join(__dirname, "test_elf_verifier.py"), "-v"],
    { encoding: "utf8", timeout: 150_000 },
  );
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 160_000);
