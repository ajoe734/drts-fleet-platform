import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";

test(
  "runs all 54 offline in-call observation checks",
  { timeout: 20_000 },
  () => {
    // Keep the suite in the bounded process so a timeout leaves no test worker.
    const result = spawnSync(
      process.execPath,
      [
        "--test",
        "--experimental-test-isolation=none",
        "--test-reporter=tap",
        "in-call-observation.test.mjs",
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

    // Node can exit successfully with skipped or TODO tests. Require both the
    // individual TAP results and the complete plan and counters.
    expect(result.stdout.match(/^(?:not )?ok \d+ - /gm)).toEqual(
      Array.from({ length: 54 }, (_, i) => `ok ${i + 1} - `),
    );
    expect(
      result.stdout.match(
        /^(?:1\.\.|# (?:tests|suites|pass|fail|cancelled|skipped|todo) ).*$/gm,
      ),
    ).toEqual([
      "1..54",
      "# tests 54",
      "# suites 0",
      "# pass 54",
      "# fail 0",
      "# cancelled 0",
      "# skipped 0",
      "# todo 0",
    ]);
  },
);
