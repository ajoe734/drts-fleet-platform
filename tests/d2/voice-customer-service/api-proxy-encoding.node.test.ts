import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";

test("runs all 8 API proxy encoding checks", { timeout: 20_000 }, () => {
  // Keep the suite in the bounded process so a timeout leaves no test worker.
  const result = spawnSync(
    process.execPath,
    [
      "--test",
      "--experimental-test-isolation=none",
      "--test-reporter=tap",
      "api-proxy-encoding.test.mjs",
    ],
    {
      cwd: new URL(".", import.meta.url),
      env: {},
      encoding: "utf8",
      timeout: 15_000,
      killSignal: "SIGKILL",
    },
  );
  if (result.error) throw result.error;
  expect(result.status, result.stderr + result.stdout).toBe(0);

  // Node can exit successfully with skipped or TODO tests. Require the
  // complete plan and counters.
  expect(
    result.stdout.match(
      /^(?:1\.\.|# (?:tests|suites|pass|fail|cancelled|skipped|todo) ).*$/gm,
    ),
  ).toEqual([
    "1..8",
    "# tests 8",
    "# suites 0",
    "# pass 8",
    "# fail 0",
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
  ]);
});
