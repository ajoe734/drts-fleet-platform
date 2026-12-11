import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Use ESLint's declared YAML dependency without adding a workflow dependency
// (same approach as tests/unit/ci-airport-prepare-phase-attribution.test.ts).
const require = createRequire(import.meta.url);
const { load } = createRequire(require.resolve("eslint/package.json"))(
  "js-yaml",
) as { load: (text: string) => unknown };

type Step = {
  name?: string;
  run?: string;
  env?: Record<string, string>;
  if?: string;
  uses?: string;
  with?: Record<string, unknown>;
  [key: string]: unknown;
};
type Job = { steps: Step[]; [key: string]: unknown };

const repoRoot = path.resolve(__dirname, "../../..");
const { jobs } = load(
  readFileSync(path.join(repoRoot, ".github/workflows/ci-integ.yml"), "utf8"),
) as { jobs: Record<string, Job> };

const integration = jobs.integration!;
const stepNames = integration.steps.map((step) => step.name);

const dbqaUploadIndex = stepNames.indexOf(
  "Upload VCS-DBQA-001 PostgreSQL evidence",
);
const gateIndex = stepNames.indexOf(
  "Run VOICE-R03 real PostgreSQL regression suite (no-skip gate)",
);
const gateUploadIndex = stepNames.indexOf(
  "Upload VOICE-R03 PostgreSQL evidence",
);
const migrateIndex = stepNames.indexOf("Apply migrations");

function extractPyGate(run: string): string {
  const marker = "<<'PY_GATE'\n";
  const start = run.indexOf(marker);
  if (start === -1) {
    throw new Error("PY_GATE heredoc marker not found in run script");
  }
  const bodyStart = start + marker.length;
  const end = run.indexOf("\nPY_GATE", bodyStart);
  if (end === -1) {
    throw new Error("PY_GATE heredoc terminator not found in run script");
  }
  return run.slice(bodyStart, end);
}

function extractGlobPattern(run: string): string {
  const match = run.match(/files=\(([^)\n]+)\)/);
  if (!match || !match[1]) {
    throw new Error("files=(...) glob pattern not found in run script");
  }
  return match[1];
}

function runGate(
  report: unknown,
  expectedFiles: string[],
): { status: number | null; stdout: string; stderr: string } {
  const gateStep = integration.steps[gateIndex]!;
  const pyCode = extractPyGate(gateStep.run as string);
  const dir = mkdtempSync(path.join(tmpdir(), "voice-r03-gate-"));
  try {
    const evidenceDir = path.join(dir, ".artifacts/voice-r03-postgres");
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(path.join(dir, "gate.py"), pyCode);
    writeFileSync(
      path.join(evidenceDir, "expected-files.txt"),
      expectedFiles.map((file) => `${file}\n`).join(""),
    );
    writeFileSync(
      path.join(evidenceDir, "postgres-results.json"),
      JSON.stringify(report),
    );
    const result = spawnSync("python3", ["gate.py"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 10_000,
    });
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const FILE_A =
  "tests/integration/voice-customer-service/r03-confirm-tx-dispatch.integration.test.ts";
const FILE_B =
  "tests/integration/voice-customer-service/r03-sms-booking-result.integration.test.ts";

function passedSuite(name: string, count: number) {
  return {
    name,
    assertionResults: Array.from({ length: count }, () => ({
      status: "passed",
    })),
  };
}

describe("VOICE-R03-PG-REGRESSION-CI-GATE-20261211: ci-integ.yml wiring", () => {
  it("inserts the new R03 no-skip gate right after VCS-DBQA-001 evidence and before Apply migrations, touching nothing else", () => {
    expect(dbqaUploadIndex).toBeGreaterThan(-1);
    expect(gateIndex).toBe(dbqaUploadIndex + 1);
    expect(gateUploadIndex).toBe(gateIndex + 1);
    expect(migrateIndex).toBe(gateUploadIndex + 1);

    expect(stepNames).toContain(
      "Run VCS-COMPOSE-001 voice customer-service hosted cutover suite",
    );
    expect(stepNames).toContain(
      "Run VCS-DBQA-001 real PostgreSQL V0147 acceptance suite",
    );
    expect(stepNames).toContain("Run integration tests");
  });

  it("sets UV_BOOKING_TEST_DATABASE_URL and runs the real R03 glob serially with a JSON reporter into .artifacts/voice-r03-postgres", () => {
    const step = integration.steps[gateIndex]!;
    expect(step.env).toEqual({
      UV_BOOKING_TEST_DATABASE_URL:
        "postgresql://postgres:postgres@localhost:5432/postgres",
    });
    const run = step.run as string;
    expect(run).toContain(
      "files=(tests/integration/voice-customer-service/*r03-*.integration.test.ts)",
    );
    expect(run).toContain("--no-file-parallelism --maxConcurrency=1");
    expect(run).toContain(
      "--outputFile.json=.artifacts/voice-r03-postgres/postgres-results.json",
    );
    expect(run).toContain("exit 1");
  });

  it("uploads the R03 PostgreSQL evidence artifact unconditionally and fails the job if nothing was produced", () => {
    const step = integration.steps[gateUploadIndex]!;
    expect(step.if).toBe("always()");
    expect(step.uses).toBe("actions/upload-artifact@v4");
    expect(step.with).toEqual({
      name: "voice-r03-postgres-${{ github.sha }}",
      path: ".artifacts/voice-r03-postgres",
      "include-hidden-files": true,
      "if-no-files-found": "error",
      "retention-days": 14,
    });
  });

  it("the glob pattern in the actual workflow includes the baseline R03 regression files on disk without blocking future R03 files", () => {
    const globPattern = extractGlobPattern(
      integration.steps[gateIndex]!.run as string,
    );
    const result = spawnSync(
      "bash",
      [
        "-c",
        `shopt -s nullglob; files=(${globPattern}); printf '%s\\n' "\${files[@]}"`,
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    const found = result.stdout.split("\n").filter(Boolean).sort();
    expect(found).toEqual(expect.arrayContaining([FILE_A, FILE_B]));
    for (const file of found) {
      expect(file).toMatch(
        /^tests\/integration\/voice-customer-service\/[^/]*r03-[^/]*\.integration\.test\.ts$/,
      );
    }
    expect(found).not.toContain(
      "tests/integration/voice-customer-service/compose.integration.test.ts",
    );
    expect(found).not.toContain(
      "tests/integration/voice-customer-service/dbqa-v0147.integration.test.ts",
    );
  });

  it("the workflow glob collects both r03-* and voice-r03-* filenames while ignoring non-R03 suites", () => {
    const globPattern = extractGlobPattern(
      integration.steps[gateIndex]!.run as string,
    );
    const dir = mkdtempSync(path.join(tmpdir(), "voice-r03-glob-"));
    try {
      const suiteDir = path.join(
        dir,
        "tests/integration/voice-customer-service",
      );
      mkdirSync(suiteDir, { recursive: true });
      const futureVoiceR03 =
        "tests/integration/voice-customer-service/voice-r03-future-regression.integration.test.ts";
      for (const rel of [
        FILE_A,
        FILE_B,
        futureVoiceR03,
        "tests/integration/voice-customer-service/compose.integration.test.ts",
        "tests/integration/voice-customer-service/dbqa-v0147.integration.test.ts",
      ]) {
        writeFileSync(path.join(dir, rel), "// fixture\n");
      }
      const result = spawnSync(
        "bash",
        [
          "-c",
          `shopt -s nullglob; files=(${globPattern}); printf '%s\\n' "\${files[@]}"`,
        ],
        { cwd: dir, encoding: "utf8" },
      );
      expect(result.status).toBe(0);
      const found = result.stdout.split("\n").filter(Boolean).sort();
      expect(found).toEqual([FILE_A, FILE_B, futureVoiceR03].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("VOICE-R03-PG-REGRESSION-CI-GATE-20261211: extracted no-skip gate script", () => {
  it("passes when every expected file ran with only passed assertions and no pending tests", () => {
    const result = runGate(
      {
        numTotalTests: 8,
        numPendingTests: 0,
        success: true,
        testResults: [
          passedSuite(`/home/runner/work/repo/repo/${FILE_A}`, 5),
          passedSuite(`/home/runner/work/repo/repo/${FILE_B}`, 3),
        ],
      },
      [FILE_A, FILE_B],
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("2 file(s) executed");
    expect(result.stdout).toContain(`${FILE_A}: 5 passed`);
    expect(result.stdout).toContain(`${FILE_B}: 3 passed`);
  });

  it("fails when the expected file glob is empty", () => {
    const result = runGate(
      { numTotalTests: 0, numPendingTests: 0, success: true, testResults: [] },
      [],
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("expected file list is empty");
  });

  it("fails when a file is entirely absent from testResults (never actually executed)", () => {
    const result = runGate(
      {
        numTotalTests: 5,
        numPendingTests: 0,
        success: true,
        testResults: [passedSuite(`/home/runner/work/repo/repo/${FILE_A}`, 5)],
      },
      [FILE_A, FILE_B],
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("file list mismatch");
    expect(result.stderr).toContain(FILE_B);
  });

  it("fails when a matched file ran zero tests", () => {
    const result = runGate(
      {
        numTotalTests: 5,
        numPendingTests: 0,
        success: true,
        testResults: [
          passedSuite(`/home/runner/work/repo/repo/${FILE_A}`, 5),
          {
            name: `/home/runner/work/repo/repo/${FILE_B}`,
            assertionResults: [],
          },
        ],
      },
      [FILE_A, FILE_B],
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("ran zero tests");
  });

  it("fails when any case in a matched file is skipped, pending or failed", () => {
    const result = runGate(
      {
        numTotalTests: 6,
        numPendingTests: 0,
        success: true,
        testResults: [
          passedSuite(`/home/runner/work/repo/repo/${FILE_A}`, 5),
          {
            name: `/home/runner/work/repo/repo/${FILE_B}`,
            assertionResults: [{ status: "passed" }, { status: "skipped" }],
          },
        ],
      },
      [FILE_A, FILE_B],
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("non-passed case status");
  });

  it("fails when numPendingTests is nonzero even if success is reported true", () => {
    const result = runGate(
      {
        numTotalTests: 8,
        numPendingTests: 1,
        success: true,
        testResults: [
          passedSuite(`/home/runner/work/repo/repo/${FILE_A}`, 5),
          passedSuite(`/home/runner/work/repo/repo/${FILE_B}`, 3),
        ],
      },
      [FILE_A, FILE_B],
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("pending=1");
  });

  it("fails when success is false even if counts look complete", () => {
    const result = runGate(
      {
        numTotalTests: 8,
        numPendingTests: 0,
        success: false,
        testResults: [
          passedSuite(`/home/runner/work/repo/repo/${FILE_A}`, 5),
          passedSuite(`/home/runner/work/repo/repo/${FILE_B}`, 3),
        ],
      },
      [FILE_A, FILE_B],
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("success=False");
  });
});
