import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Use ESLint's declared YAML dependency without adding a workflow dependency
// (same approach as ci-integ-voice-r03-gate.test.ts).
const require = createRequire(import.meta.url);
const { load } = createRequire(require.resolve("eslint/package.json"))(
  "js-yaml",
) as { load: (text: string) => unknown };

type Step = {
  id?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
};
type Case = { file: string; fullName: string; status: string };

const repoRoot = path.resolve(__dirname, "../../../..");
const { jobs } = load(
  readFileSync(
    path.join(repoRoot, ".github/workflows/live-document-acceptance.yml"),
    "utf8",
  ),
) as { jobs: { acceptance: { steps: Step[] } } };
const steps = jobs.acceptance.steps;
const gate = steps.find((step) => step.id === "gate")!;

const UNIT_FILE =
  "tests/unit/system-remediation/sr-live-doc-001/live-document-runner.test.ts";
const LIVE_FILE =
  "tests/e2e/system-remediation/sr-live-doc-001/live-document-acceptance.test.ts";

// Case names come from the real suite, so renaming, adding or removing a live
// case there without updating the workflow gate fails this file.
const liveSource = readFileSync(path.join(repoRoot, LIVE_FILE), "utf8");
const rootSuite = liveSource.match(/^describe\("([^"]+)"/m)![1]!;
const liveSuite = liveSource.match(/describe\("(Live storage[^"]+)"/)![1]!;
const LIVE_NAMES = [
  ...liveSource.matchAll(/it\.runIf\([^\n]*\)\(\s*"([^"]+)"/g),
].map((match) => `${rootSuite} ${liveSuite} ${match[1]}`);

function offlineCases(file: string, count: number): Case[] {
  return Array.from({ length: count }, (_, index) => ({
    file,
    fullName: `${rootSuite} runner validation ${index}`,
    status: "passed",
  }));
}

const OFFLINE = [
  ...offlineCases(LIVE_FILE, 15),
  ...offlineCases(UNIT_FILE, 47),
];

function live(status: string): Case[] {
  return LIVE_NAMES.map((fullName) => ({ file: LIVE_FILE, fullName, status }));
}

// Same counters and success rule as vitest 4.1.4's JSON reporter: a skip or a
// todo leaves success true, and a todo is not counted in numPendingTests.
function vitestReport(cases: Case[], root: string) {
  const count = (status: string) =>
    cases.filter((entry) => entry.status === status).length;
  return {
    numTotalTests: cases.length,
    numPassedTests: count("passed"),
    numFailedTests: count("failed"),
    numPendingTests: count("skipped") + count("pending"),
    numTodoTests: count("todo"),
    success: count("failed") === 0,
    testResults: [...new Set(cases.map((entry) => entry.file))].map((file) => ({
      name: path.join(root, file),
      assertionResults: cases
        .filter((entry) => entry.file === file)
        .map(({ fullName, status }) => ({ fullName, status })),
    })),
  };
}

/** Runs the workflow's gate step as written; `null` means no report exists. */
function runGate(
  cases: Case[] | null,
  { liveTarget = false, overrides = {} } = {},
) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "live-doc-gate-")));
  try {
    if (cases) {
      const evidenceDir = path.join(
        root,
        ".artifacts/live-document-acceptance",
      );
      mkdirSync(evidenceDir, { recursive: true });
      writeFileSync(
        path.join(evidenceDir, "test-report.json"),
        JSON.stringify({ ...vitestReport(cases, root), ...overrides }),
      );
    }
    const result = spawnSync("bash", ["-e", "-c", gate.run!], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        LIVE_TARGET_SUPPLIED: String(liveTarget),
      },
      timeout: 10_000,
    });
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function expectRejected(
  result: ReturnType<typeof runGate>,
  ...messages: string[]
) {
  expect(result.status, result.stdout).toBe(1);
  for (const message of messages) expect(result.stderr).toContain(message);
}

describe("DOC-LIVE-RUNNER-UPGRADE-20261005-DEV: live document acceptance gate", () => {
  it("always runs after the harness and takes live mode from live_target_origin only", () => {
    expect(steps.indexOf(gate)).toBe(
      steps.findIndex((step) => step.id === "harness") + 1,
    );
    expect(gate.if).toBe("always()");
    expect(gate.env).toEqual({
      LIVE_TARGET_SUPPLIED:
        "${{ github.event.inputs.live_target_origin != '' && 'true' || 'false' }}",
    });
    expect(new Set(LIVE_NAMES).size).toBe(5);
  });

  describe("without live_target_origin", () => {
    it("allows exactly the five named live cases to be skipped", () => {
      const result = runGate([...OFFLINE, ...live("skipped")]);
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("62 passed, 5 of 5 live cases skipped");
    });

    it("allows fewer skips when live_api_origin alone runs some live cases", () => {
      const cases = [
        ...live("skipped").slice(0, 3),
        ...live("passed").slice(3),
      ];
      const result = runGate([...OFFLINE, ...cases]);
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("64 passed, 3 of 5 live cases skipped");
    });

    it("rejects one unknown skip on top of the five live cases", () => {
      const unknown = {
        file: UNIT_FILE,
        fullName: "unknown",
        status: "skipped",
      };
      expectRejected(
        runGate([...OFFLINE, ...live("skipped"), unknown]),
        `skipped: ${UNIT_FILE} > unknown`,
      );
    });

    it("rejects a skipped case that has a live case's name but is in another file", () => {
      const impostor = { ...live("skipped")[0]!, file: UNIT_FILE };
      expectRejected(
        runGate([...OFFLINE, ...live("skipped"), impostor]),
        `skipped: ${UNIT_FILE} > ${LIVE_NAMES[0]}`,
      );
    });

    it.each(["todo", "pending"])("rejects an extra %s case", (status) => {
      const extra = { file: LIVE_FILE, fullName: "extra", status };
      expectRejected(
        runGate([...OFFLINE, ...live("skipped"), extra]),
        `${status}: ${LIVE_FILE} > extra`,
      );
    });

    it("rejects a live case turned into a todo", () => {
      const [first, ...rest] = live("skipped");
      expectRejected(
        runGate([...OFFLINE, { ...first!, status: "todo" }, ...rest]),
        `todo: ${LIVE_FILE} > ${LIVE_NAMES[0]}`,
      );
    });

    it("rejects a live case missing from the report", () => {
      expectRejected(
        runGate([...OFFLINE, ...live("skipped").slice(1)]),
        `live case reported 0 times, expected once: ${LIVE_NAMES[0]}`,
      );
    });
  });

  describe("with live_target_origin", () => {
    it("accepts all five live cases passing", () => {
      const result = runGate([...OFFLINE, ...live("passed")], {
        liveTarget: true,
      });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("67 passed, 0 of 5 live cases skipped");
    });

    describe.each(LIVE_NAMES.map((name, index) => ({ name, index })))(
      "live case $index",
      ({ name, index }) => {
        const target = live("passed")[index]!;
        const others = live("passed").filter(
          (entry) => entry.fullName !== name,
        );

        it("rejects it when missing", () => {
          expectRejected(
            runGate([...OFFLINE, ...others], { liveTarget: true }),
            `live case reported 0 times, expected once: ${name}`,
          );
        });

        it("rejects it when skipped", () => {
          expectRejected(
            runGate([...OFFLINE, ...others, { ...target, status: "skipped" }], {
              liveTarget: true,
            }),
            `skipped: ${LIVE_FILE} > ${name}`,
          );
        });

        it("rejects it when renamed", () => {
          expectRejected(
            runGate(
              [...OFFLINE, ...others, { ...target, fullName: `${name} v2` }],
              { liveTarget: true },
            ),
            `live case reported 0 times, expected once: ${name}`,
          );
        });

        it("rejects it when duplicated", () => {
          expectRejected(
            runGate([...OFFLINE, ...others, target, target], {
              liveTarget: true,
            }),
            `live case reported 2 times, expected once: ${name}`,
          );
        });
      },
    );
  });

  describe.each([false, true])(
    "with live target supplied = %s",
    (liveTarget) => {
      const liveCases = live(liveTarget ? "passed" : "skipped");

      it("rejects a missing report", () => {
        expectRejected(
          runGate(null, { liveTarget }),
          "no test report was produced",
        );
      });

      it("rejects success=false even when every case looks complete", () => {
        expectRejected(
          runGate([...OFFLINE, ...liveCases], {
            liveTarget,
            overrides: { success: false },
          }),
          "success=False",
        );
      });

      it("rejects a failed case even when success is reported true", () => {
        const failed = {
          file: UNIT_FILE,
          fullName: "broken",
          status: "failed",
        };
        expectRejected(
          runGate([...OFFLINE, ...liveCases, failed], {
            liveTarget,
            overrides: { success: true },
          }),
          `failed: ${UNIT_FILE} > broken`,
        );
      });

      it.each([
        [UNIT_FILE, "tests/unit/system-remediation/sr-live-doc-001/"],
        [LIVE_FILE, "tests/e2e/system-remediation/sr-live-doc-001/"],
      ])("rejects a report without runner validation from %s", (file, dir) => {
        const offline = OFFLINE.filter((entry) => entry.file !== file);
        expectRejected(
          runGate([...offline, ...liveCases], { liveTarget }),
          `no runner-validation case passed in ${dir}`,
        );
      });
    },
  );
});
