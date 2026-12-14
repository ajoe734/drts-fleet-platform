import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";

const expectedTests = 71;
// Match the standalone suite deadline, including all isolated CLI invocations.
const suiteTimeoutMs = 30_000;

test(
  `runs all ${expectedTests} offline SIP no-return evidence checks`,
  { timeout: suiteTimeoutMs + 5_000 },
  () => {
    // Keep the suite in the bounded process so a timeout leaves no test worker.
    const result = spawnSync(
      process.execPath,
      [
        "--test",
        "--experimental-test-isolation=none",
        "--test-reporter=tap",
        "no-return-evidence.test.mjs",
      ],
      {
        cwd: new URL(".", import.meta.url),
        env: {},
        encoding: "utf8",
        timeout: suiteTimeoutMs,
        killSignal: "SIGKILL",
      },
    );
    if (result.error) throw result.error;
    expect(result.status, result.stderr + result.stdout).toBe(0);

    // Node can exit successfully with skipped or TODO tests. Require both the
    // individual TAP results and the complete plan and counters.
    expect(result.stdout.match(/^(?:not )?ok \d+ - /gm)).toEqual(
      Array.from({ length: expectedTests }, (_, i) => `ok ${i + 1} - `),
    );
    expect(
      result.stdout.match(
        /^(?:1\.\.|# (?:tests|suites|pass|fail|cancelled|skipped|todo) ).*$/gm,
      ),
    ).toEqual([
      `1..${expectedTests}`,
      `# tests ${expectedTests}`,
      "# suites 0",
      `# pass ${expectedTests}`,
      "# fail 0",
      "# cancelled 0",
      "# skipped 0",
      "# todo 0",
    ]);
  },
);
