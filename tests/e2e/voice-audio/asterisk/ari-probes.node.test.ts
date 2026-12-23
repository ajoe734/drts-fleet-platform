import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";

test("runs all 275 offline ARI probe checks", { timeout: 50_000 }, () => {
  // Keep the suite in the bounded process so a timeout leaves no test worker.
  const result = spawnSync(
    process.execPath,
    [
      "--test",
      "--experimental-test-isolation=none",
      "--test-reporter=tap",
      "ari-probes.test.mjs",
    ],
    {
      cwd: new URL(".", import.meta.url),
      env: {},
      encoding: "utf8",
      timeout: 45_000,
      killSignal: "SIGKILL",
    },
  );
  if (result.error) throw result.error;
  expect(result.status, result.stderr + result.stdout).toBe(0);

  // Node can exit successfully with skipped or TODO tests. Require both the
  // individual TAP results and the complete plan and counters.
  expect(result.stdout.match(/^(?:not )?ok \d+ - /gm)).toEqual(
    Array.from({ length: 275 }, (_, i) => `ok ${i + 1} - `),
  );
  expect(
    result.stdout.match(
      /^(?:1\.\.|# (?:tests|suites|pass|fail|cancelled|skipped|todo) ).*$/gm,
    ),
  ).toEqual([
    "1..275",
    "# tests 275",
    "# suites 0",
    "# pass 275",
    "# fail 0",
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
  ]);
});
