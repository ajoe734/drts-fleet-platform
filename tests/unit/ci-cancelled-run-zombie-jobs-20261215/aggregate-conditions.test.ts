import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Use ESLint's declared YAML dependency without adding a workflow dependency
// (same approach as tests/unit/ci-airport-prepare-phase-attribution.test.ts).
const require = createRequire(import.meta.url);
const { load } = createRequire(require.resolve("eslint/package.json"))(
  "js-yaml",
) as { load: (text: string) => unknown };

type Job = { if?: string; needs?: string[]; [key: string]: unknown };

const repoRoot = path.resolve(__dirname, "../../..");
function jobsOf(file: string): Record<string, Job> {
  const text = readFileSync(
    path.join(repoRoot, ".github/workflows", file),
    "utf8",
  );
  return (load(text) as { jobs: Record<string, Job> }).jobs;
}

const integ = jobsOf("ci-integ.yml");
const ci = jobsOf("ci.yml");

describe("aggregate job conditions after a cancelled run", () => {
  // An `always()` job is still scheduled after a newer push cancels the run.
  // It then waits for a runner and keeps the cancelled run in its concurrency
  // group, so the PR's new run stays "pending" behind it.
  it.each(["unit", "e2e"])(
    "ci-integ.yml %s is skipped when the run is cancelled",
    (name) => {
      expect(integ[name]?.if).toBe("${{ !cancelled() }}");
    },
  );

  // GitHub reports a skipped job as a passing check. Required checks must keep
  // running in a cancelled run, so they fail there instead of passing.
  it("required ci-integ still runs, and fails, in a cancelled run", () => {
    expect(integ["ci-integ"]?.if).toBe("always()");
    expect(integ["ci-integ"]?.needs).toEqual(
      expect.arrayContaining(["unit", "e2e"]),
    );
  });

  it("required Smoke acceptance still runs in a cancelled run", () => {
    expect(ci["smoke-acceptance"]?.if).toBe("always()");
  });
});
