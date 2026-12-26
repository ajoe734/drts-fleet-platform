import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// @ts-expect-error -- TS7016: no declaration file for live-document-samples.mjs
import * as samplesModule from "../../../e2e/system-remediation/sr-live-doc-001/live-document-samples.mjs";

const { MAX_GENERATE_MS, MAX_WAIT_MS } = samplesModule;

// Use ESLint's declared YAML dependency without adding a workflow dependency
// (same approach as ci-integ-voice-r03-gate.test.ts).
const require = createRequire(import.meta.url);
const { load } = createRequire(require.resolve("eslint/package.json"))(
  "js-yaml",
) as { load: (text: string) => unknown };

type Step = {
  id?: string;
  name?: string;
  uses?: string;
  if?: string;
  run?: string;
  "continue-on-error"?: boolean;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};
type Case = { file: string; fullName: string; status: string };

const repoRoot = path.resolve(__dirname, "../../../..");
const {
  on: triggers,
  concurrency,
  jobs,
} = load(
  readFileSync(
    path.join(repoRoot, ".github/workflows/live-document-acceptance.yml"),
    "utf8",
  ),
) as {
  on: { workflow_dispatch: { inputs: Record<string, unknown> } };
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: {
    acceptance: {
      "timeout-minutes": number;
      env: Record<string, string>;
      steps: Step[];
    };
  };
};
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

describe("DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-4: document samples in the workflow", () => {
  const SAMPLE_KEYS = [
    "SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH",
    "SR_LIVE_DOC_LIVE_PLACARD_PATH",
    "SR_LIVE_DOC_LIVE_REPORT_PATH",
  ];
  const index = (id: string) => steps.findIndex((step) => step.id === id);

  it("finds the samples with the tenant session, before the cases, only for a live target", () => {
    const samples = steps[index("document_samples")]!;
    expect(samples.if).toBe(
      "${{ github.event.inputs.live_target_origin != '' }}",
    );
    // The registered origins come from repository variables, not from the
    // dispatch inputs: the script makes an invoice only when the two agree.
    expect(samples.env).toEqual({
      SR_LIVE_DOC_TENANT_SESSION_TOKEN:
        "${{ steps.tenant_session.outputs.token }}",
      DEV_CONTROL_PLANE_API_ORIGIN: "${{ vars.DEV_CONTROL_PLANE_API_ORIGIN }}",
      DEV_TENANT_CONSOLE_ORIGIN: "${{ vars.DEV_TENANT_CONSOLE_ORIGIN }}",
    });
    expect(jobs.acceptance.env).toMatchObject({
      DEV_GCP_PROJECT_ID: "${{ vars.DEV_GCP_PROJECT_ID }}",
      SR_LIVE_DOC_LIVE_API_ORIGIN: "${{ github.event.inputs.live_api_origin }}",
      SR_LIVE_DOC_LIVE_TENANT_CONSOLE_ORIGIN:
        "${{ github.event.inputs.live_tenant_console_origin }}",
    });
    // A failed step ends the run: no case runs on a missing sample.
    expect(samples["continue-on-error"]).not.toBe(true);
    expect(samples.run).toBe(
      "./node_modules/.bin/tsx tests/e2e/system-remediation/sr-live-doc-001/live-document-samples.mjs",
    );
    expect(index("document_samples")).toBe(index("harness") - 1);
    expect(index("tenant_session")).toBeLessThan(index("document_samples"));
  });

  it("has no manual document path left that could replace a sample", () => {
    expect(Object.keys(triggers.workflow_dispatch.inputs)).toEqual([
      "candidate_sha",
      "live_target_origin",
      "live_api_origin",
      "live_tenant_console_origin",
      "live_platform_admin_origin",
      "live_bank_code",
      "live_statement_path",
      "bank_login_source",
      "shared_dev_bank_check_origin",
    ]);
    // A step-level value would win over the one in GITHUB_ENV.
    for (const env of [jobs.acceptance.env, ...steps.map((step) => step.env)])
      for (const key of SAMPLE_KEYS) expect(env ?? {}).not.toHaveProperty(key);
  });

  it("allows for the longest wait and ends before the Google ID tokens expire", () => {
    const timeout = jobs.acceptance["timeout-minutes"];
    expect(timeout).toBeGreaterThanOrEqual(20 + MAX_WAIT_MS / 60_000);
    expect(timeout).toBeLessThan(60);
  });

  describe("run status", () => {
    const query = (sig: string) =>
      `?signed_at=2026-12-24T08%3A00%3A00.000Z&manifest_hash=ab&sig=${sig}&sig_v=1`;
    const invoice = `/downloads/tenant-invoice/invoice-1${query("a1".repeat(32))}`;
    const placard = `/downloads/placard/placard-1${query("b2".repeat(32))}`;
    // Signed again during the run, so its value is in no environment variable.
    const renewed = `/downloads/placard/placard-1${query("c3".repeat(32))}`;

    /** Runs the workflow's own status step over files that contain links. */
    function recordStatus(outcomes: Record<string, string>) {
      const root = mkdtempSync(path.join(tmpdir(), "live-doc-status-"));
      try {
        const dir = path.join(root, ".artifacts/live-document-acceptance");
        mkdirSync(dir, { recursive: true });
        const leak = [invoice, placard, renewed]
          .map((link) => `GET https://api.example.invalid/api${link} failed`)
          .join("\n");
        writeFileSync(path.join(dir, "execution-log.txt"), leak);
        for (const name of [
          "test-report.json",
          "evidence-runner-record.json",
          "shared-dev-artifact-roundtrip.json",
          "tenant-session.json",
        ])
          writeFileSync(path.join(dir, name), JSON.stringify({ note: leak }));
        const secondTenantDir = path.join(
          root,
          ".artifacts/shared-dev-second-tenant",
        );
        mkdirSync(secondTenantDir, { recursive: true });
        for (const name of ["receipt.json", "cleanup.json"])
          writeFileSync(
            path.join(secondTenantDir, name),
            JSON.stringify({ cleanup: { confirmed: true } }),
          );
        const status = steps.find((step) => step.name === "Record run status")!;
        const result = spawnSync("bash", ["-e", "-c", status.run!], {
          cwd: root,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            INSTALL_OUTCOME: "success",
            GATE_OUTCOME: "success",
            TENANT_SESSION_OUTCOME: "success",
            TENANT_SESSION_REVOKE_OUTCOME: "success",
            SECOND_TENANT_CLEANUP_OUTCOME: "success",
            LIVE_TARGET_SUPPLIED: "true",
            SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH: invoice,
            SR_LIVE_DOC_LIVE_PLACARD_PATH: placard,
            ...outcomes,
          },
          timeout: 10_000,
        });
        expect(result.stderr).toBe("");
        return Object.fromEntries(
          readdirSync(dir).map((name) => [
            name,
            readFileSync(path.join(dir, name), "utf8"),
          ]),
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }

    it("removes every signed link from the uploaded files", () => {
      const files = recordStatus({
        DOCUMENT_SAMPLES_OUTCOME: "success",
        HARNESS_OUTCOME: "success",
      });
      expect(Object.keys(files)).toHaveLength(6);
      for (const [name, content] of Object.entries(files)) {
        expect(content, name).not.toMatch(/sig=[0-9a-f]/);
        if (name === "run-status.json") continue;
        expect(content, name).not.toContain("tenant-invoice");
        expect(content, name).toContain("sig=[REDACTED]&sig_v=1 failed");
      }
      expect(JSON.parse(files["run-status.json"]!)).toMatchObject({
        status: "passed",
        document_samples_outcome: "success",
      });
    });

    it("is failed when the samples could not be found", () => {
      const files = recordStatus({
        DOCUMENT_SAMPLES_OUTCOME: "failure",
        HARNESS_OUTCOME: "skipped",
        GATE_OUTCOME: "failure",
      });
      expect(JSON.parse(files["run-status.json"]!)).toMatchObject({
        status: "failed",
        document_samples_outcome: "failure",
      });
    });
  });
});

describe("SR-LIVE-DOC-001-DEV-5: bank login source in the workflow", () => {
  const index = (id: string) => steps.findIndex((step) => step.id === id);

  it("must be chosen at dispatch, with stored cookies as the default", () => {
    expect(triggers.workflow_dispatch.inputs.bank_login_source).toMatchObject({
      required: true,
      type: "choice",
      options: ["stored_cookie", "shared_dev_demo_login"],
      default: "stored_cookie",
    });
    expect(jobs.acceptance.env.SR_LIVE_DOC_BANK_LOGIN_SOURCE).toBe(
      "${{ github.event.inputs.bank_login_source }}",
    );
  });

  it("settles the bank sessions before any other session, wait or case", () => {
    const login = steps[index("bank_login")]!;
    expect(login.if).toBe(
      "${{ github.event.inputs.live_target_origin != '' || github.event.inputs.bank_login_source == 'shared_dev_demo_login' }}",
    );
    expect(login.run).toBe(
      "./node_modules/.bin/tsx tests/e2e/system-remediation/sr-live-doc-001/live-document-runner.ts bank-login",
    );
    const order = [
      "id_token_target",
      "install",
      "bank_login",
      "id_token_tenant_session",
      "document_samples",
      "harness",
    ].map(index);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order[0]).toBeGreaterThan(-1);
    // No always() or failure() here, so a refused login skips the cases. The
    // gate still runs and finds no report.
    for (const step of steps.slice(index("bank_login"), index("gate")))
      expect(step.if ?? "").not.toMatch(/always|failure|cancelled/);
    expectRejected(
      runGate(null, { liveTarget: true }),
      "no test report was produced",
    );
  });
});

describe("DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-5: shared-dev bank check in the workflow", () => {
  const index = (id: string) =>
    steps.findIndex((step) => step.id === id || step.name === id);

  function runStepScript(
    key: string,
    env: Record<string, string>,
    cwd?: string,
  ) {
    const step = steps[index(key)]!;
    const root = cwd ?? mkdtempSync(path.join(tmpdir(), "bank-check-wf-"));
    try {
      const result = spawnSync("bash", ["-e", "-c", step.run!], {
        cwd: root,
        encoding: "utf8",
        env: { PATH: process.env.PATH, ...env },
        timeout: 10_000,
      });
      return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        root,
      };
    } finally {
      if (!cwd) rmSync(root, { recursive: true, force: true });
    }
  }

  it("adds an optional shared_dev_bank_check_origin input and maps it to job env without adding bank cookie secrets", () => {
    expect(
      triggers.workflow_dispatch.inputs.shared_dev_bank_check_origin,
    ).toMatchObject({
      required: false,
    });
    expect(jobs.acceptance.env.SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN).toBe(
      "${{ github.event.inputs.shared_dev_bank_check_origin }}",
    );
    expect(jobs.acceptance.env.SR_LIVE_DOC_BANK_CHECK_EVIDENCE).toBe(
      "${{ github.workspace }}/.artifacts/live-document-acceptance/shared-dev-bank-check.json",
    );
    expect(jobs.acceptance.env).not.toHaveProperty(
      "SR_LIVE_DOC_LIVE_SESSION_COOKIE",
    );
    expect(jobs.acceptance.env).not.toHaveProperty(
      "SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER",
    );
  });

  it("rejects supplying both live_target_origin and shared_dev_bank_check_origin", () => {
    const validate = steps[index("validate_inputs")];
    expect(validate).toBeDefined();
    expect(index("validate_inputs")).toBe(
      index("Validate candidate_sha input") + 1,
    );

    const both = runStepScript("validate_inputs", {
      SR_LIVE_DOC_LIVE_TARGET_ORIGIN: "https://live.example.invalid",
      SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN: "https://dev.example.invalid",
    });
    expect(both.status).toBe(1);
    expect(both.stdout + both.stderr).toContain("mutually exclusive");

    for (const env of [
      {
        SR_LIVE_DOC_LIVE_TARGET_ORIGIN: "",
        SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN: "",
      },
      {
        SR_LIVE_DOC_LIVE_TARGET_ORIGIN: "https://live.example.invalid",
        SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN: "",
      },
      {
        SR_LIVE_DOC_LIVE_TARGET_ORIGIN: "",
        SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN: "https://dev.example.invalid",
      },
    ]) {
      const ok = runStepScript("validate_inputs", env);
      expect(ok.status).toBe(0);
    }
  });

  it("mints a Google ID token and writes the public key for shared_dev_bank_check_origin", () => {
    const authStep = steps[index("auth")]!;
    expect(authStep.if).toContain(
      "github.event.inputs.shared_dev_bank_check_origin != ''",
    );

    const sdkStep = steps[index("Set up Google Cloud SDK")]!;
    expect(sdkStep.if).toContain(
      "github.event.inputs.shared_dev_bank_check_origin != ''",
    );

    const mint = steps[index("id_token_bank_check")]!;
    expect(mint).toBeDefined();
    expect(mint.if).toBe(
      "${{ github.event.inputs.shared_dev_bank_check_origin != '' }}",
    );
    expect(mint.with).toMatchObject({
      token_format: "id_token",
      id_token_audience:
        "${{ github.event.inputs.shared_dev_bank_check_origin }}",
      create_credentials_file: false,
      export_environment_variables: false,
    });

    const inject = steps[index("Inject ID tokens into environment")]!;
    expect(inject.if).toContain(
      "github.event.inputs.shared_dev_bank_check_origin != ''",
    );
    expect(inject.run).toContain(
      "SR_LIVE_DOC_ID_TOKEN_BANK_CHECK=${{ steps.id_token_bank_check.outputs.id_token }}",
    );

    const apiToken = steps[index("id_token_api")]!;
    const platformToken = steps[index("id_token_platform")]!;
    expect(apiToken.if).toContain(
      "github.event.inputs.shared_dev_bank_check_origin == ''",
    );
    expect(platformToken.if).toContain(
      "github.event.inputs.shared_dev_bank_check_origin == ''",
    );

    const pubKey =
      steps[
        index(
          "Write live public key from secret (only when live acceptance is requested)",
        )
      ]!;
    expect(pubKey.if).toBe(
      "${{ github.event.inputs.live_target_origin != '' || github.event.inputs.shared_dev_bank_check_origin != '' }}",
    );
    const missingKey = runStepScript(
      "Write live public key from secret (only when live acceptance is requested)",
      {
        LIVE_PUBLIC_KEY_PEM: "",
        SR_LIVE_DOC_LIVE_PUBLIC_KEY_PATH: path.join(
          tmpdir(),
          "never-written.pem",
        ),
      },
    );
    expect(missingKey.status).toBe(1);
    expect(missingKey.stdout + missingKey.stderr).toContain(
      "SR_LIVE_DOC_LIVE_PUBLIC_KEY_PEM",
    );
  });

  it("runs shared_dev_bank_check without triggering roundtrip or populating live session cookies", () => {
    const bankCheck = steps[index("shared_dev_bank_check")]!;
    expect(bankCheck).toBeDefined();
    expect(bankCheck.if).toBe(
      "${{ github.event.inputs.shared_dev_bank_check_origin != '' }}",
    );
    expect(bankCheck.run).toBe(
      "./node_modules/.bin/tsx tests/e2e/system-remediation/sr-live-doc-001/shared-dev-bank-check.mjs",
    );
    expect(JSON.stringify(bankCheck)).not.toContain(
      "SR_LIVE_DOC_LIVE_SESSION_COOKIE",
    );

    const harness = steps[index("harness")]!;
    expect(JSON.stringify(harness)).not.toContain(
      "steps.shared_dev_bank_check",
    );

    const roundtrip = steps[index("shared_dev_roundtrip")]!;
    expect(roundtrip.if).toBe(
      "${{ github.event.inputs.shared_dev_bank_check_origin == '' && (github.event.inputs.live_api_origin || vars.DEV_CONTROL_PLANE_API_ORIGIN) != '' }}",
    );

    const status = steps[index("Record run status")]!;
    expect(status.env?.SHARED_DEV_ROUNDTRIP_ENABLED).toBe(
      "${{ github.event.inputs.shared_dev_bank_check_origin == '' && (github.event.inputs.live_api_origin || vars.DEV_CONTROL_PLANE_API_ORIGIN) != '' && 'true' || 'false' }}",
    );
    expect(status.env?.SHARED_DEV_BANK_CHECK_ENABLED).toBe(
      "${{ github.event.inputs.shared_dev_bank_check_origin != '' && 'true' || 'false' }}",
    );
    expect(status.env?.SR_LIVE_DOC_BANK_CHECK_SESSION_FINANCE).toBe(
      "${{ steps.shared_dev_bank_check.outputs.bank_finance }}",
    );
    expect(status.env?.SR_LIVE_DOC_BANK_CHECK_SESSION_VIEWER).toBe(
      "${{ steps.shared_dev_bank_check.outputs.bank_ops_viewer }}",
    );

    const upload = steps[index("Upload shared-dev bank check receipt")]!;
    expect(upload).toBeDefined();
    expect(upload.if).toBe(
      "${{ always() && github.event.inputs.shared_dev_bank_check_origin != '' }}",
    );
    expect(String(upload.with?.path ?? "")).toContain(
      ".artifacts/live-document-acceptance/shared-dev-bank-check.json",
    );
  });

  it("records mode=shared_dev_bank_check (never live_acceptance) and gates status on the bank check receipt", () => {
    const recordBankStatus = (
      outcomes: Record<string, string>,
      receipt?: Record<string, unknown>,
    ) => {
      const root = mkdtempSync(path.join(tmpdir(), "bank-check-status-"));
      try {
        const dir = path.join(root, ".artifacts/live-document-acceptance");
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, "test-report.json"), "{}");
        if (receipt) {
          writeFileSync(
            path.join(dir, "shared-dev-bank-check.json"),
            JSON.stringify(receipt),
          );
        }
        if (
          outcomes.LIVE_TARGET_SUPPLIED === "true" &&
          outcomes.VALIDATE_INPUTS_OUTCOME !== "failure"
        ) {
          const secondTenantDir = path.join(
            root,
            ".artifacts/shared-dev-second-tenant",
          );
          mkdirSync(secondTenantDir, { recursive: true });
          for (const name of ["receipt.json", "cleanup.json"])
            writeFileSync(
              path.join(secondTenantDir, name),
              JSON.stringify({ cleanup: { confirmed: true } }),
            );
        }
        const result = runStepScript(
          "Record run status",
          {
            INSTALL_OUTCOME: "success",
            HARNESS_OUTCOME: "success",
            GATE_OUTCOME: "success",
            TENANT_SESSION_OUTCOME: "skipped",
            TENANT_SESSION_REVOKE_OUTCOME: "skipped",
            SECOND_TENANT_CLEANUP_OUTCOME:
              outcomes.LIVE_TARGET_SUPPLIED === "true" &&
              outcomes.VALIDATE_INPUTS_OUTCOME !== "failure"
                ? "success"
                : "skipped",
            SHARED_DEV_ROUNDTRIP_ENABLED: "false",
            SHARED_DEV_ROUNDTRIP_OUTCOME: "skipped",
            SHARED_DEV_BANK_CHECK_ENABLED: "true",
            LIVE_TARGET_SUPPLIED: "false",
            VALIDATE_INPUTS_OUTCOME: "success",
            ...outcomes,
          },
          root,
        );
        expect(result.stderr).toBe("");
        return JSON.parse(
          readFileSync(path.join(dir, "run-status.json"), "utf8"),
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };

    expect(
      recordBankStatus(
        { SHARED_DEV_BANK_CHECK_OUTCOME: "success" },
        { status: "passed" },
      ),
    ).toMatchObject({
      mode: "shared_dev_bank_check",
      status: "passed",
      shared_dev_bank_check_enabled: true,
      shared_dev_bank_check_outcome: "success",
      shared_dev_bank_check_status: "passed",
      shared_dev_bank_check_evidence_present: true,
    });

    expect(
      recordBankStatus({ SHARED_DEV_BANK_CHECK_OUTCOME: "success" }),
    ).toMatchObject({
      mode: "shared_dev_bank_check",
      status: "failed",
      shared_dev_bank_check_evidence_present: false,
    });

    expect(
      recordBankStatus(
        { SHARED_DEV_BANK_CHECK_OUTCOME: "success" },
        { status: "failed" },
      ),
    ).toMatchObject({
      mode: "shared_dev_bank_check",
      status: "failed",
      shared_dev_bank_check_status: "failed",
    });

    expect(
      recordBankStatus(
        { SHARED_DEV_BANK_CHECK_OUTCOME: "failure" },
        { status: "failed" },
      ),
    ).toMatchObject({
      mode: "shared_dev_bank_check",
      status: "failed",
    });

    expect(
      recordBankStatus(
        {
          LIVE_TARGET_SUPPLIED: "true",
          SHARED_DEV_BANK_CHECK_ENABLED: "true",
          VALIDATE_INPUTS_OUTCOME: "failure",
          INSTALL_OUTCOME: "skipped",
          HARNESS_OUTCOME: "skipped",
          GATE_OUTCOME: "failure",
          SHARED_DEV_BANK_CHECK_OUTCOME: "skipped",
        },
        undefined,
      ),
    ).toMatchObject({
      mode: "rejected_inputs",
      status: "failed",
    });

    expect(
      recordBankStatus(
        {
          LIVE_TARGET_SUPPLIED: "true",
          SHARED_DEV_BANK_CHECK_ENABLED: "false",
          VALIDATE_INPUTS_OUTCOME: "success",
          SHARED_DEV_BANK_CHECK_OUTCOME: "skipped",
        },
        undefined,
      ),
    ).toMatchObject({
      mode: "live_acceptance",
      status: "passed",
    });
  });
});

describe("DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-6: standalone bank check runs from reviewed tool version", () => {
  const EXPECTED_REF_EXPR =
    "${{ (github.event.inputs.live_target_origin != '' || github.event.inputs.shared_dev_bank_check_origin != '') && github.sha || github.event.inputs.candidate_sha || github.sha }}";
  const BANK_CHECK_SCRIPT =
    "tests/e2e/system-remediation/sr-live-doc-001/shared-dev-bank-check.mjs";
  const VERIFY_ARTIFACT_PATH =
    "tests/unit/system-remediation/sr-bank-003/verify_artifact.py";

  const stepIndex = (predicate: (step: Step) => boolean) =>
    steps.findIndex(predicate);
  const checkoutStep = steps.find(
    (step) => step.uses === "actions/checkout@v4",
  )!;
  const validateInputsStep = steps.find(
    (step) => step.id === "validate_inputs",
  )!;
  const verifyCheckoutStep = steps.find(
    (step) =>
      step.id === "verify_checkout" || step.name?.startsWith("Verify checkout"),
  )!;
  const statusStep = steps.find((step) => step.name === "Record run status")!;

  function runGit(cwd: string, args: string[]): string {
    const res = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
    });
    if (res.status !== 0) {
      throw new Error(
        `git ${args.join(" ")} failed (exit ${res.status}): ${res.stderr || res.stdout}`,
      );
    }
    return res.stdout.trim();
  }

  function createTempGitFixture() {
    const root = realpathSync(
      mkdtempSync(path.join(tmpdir(), "bank-check-tool-")),
    );
    const originDir = path.join(root, "origin.git");
    const work = path.join(root, "work");
    const verifyArtifactBody =
      "#!/usr/bin/env python3\n# fixture verify_artifact.py\nprint('ok')\n";
    const verifyArtifactSha256 = createHash("sha256")
      .update(verifyArtifactBody)
      .digest("hex");

    try {
      mkdirSync(originDir, { recursive: true });
      runGit(originDir, ["init", "--bare"]);

      mkdirSync(work, { recursive: true });
      runGit(work, ["init", "-b", "dev"]);
      runGit(work, ["config", "user.name", "Test Bot"]);
      runGit(work, ["config", "user.email", "test@example.invalid"]);
      runGit(work, ["remote", "add", "origin", originDir]);

      // Commit A: deployed candidate SHA (lacks shared-dev-bank-check.mjs).
      mkdirSync(path.join(work, path.dirname(VERIFY_ARTIFACT_PATH)), {
        recursive: true,
      });
      writeFileSync(path.join(work, VERIFY_ARTIFACT_PATH), verifyArtifactBody);
      runGit(work, ["add", "."]);
      runGit(work, ["commit", "-m", "deployed base without bank check"]);
      const deployedSha = runGit(work, ["rev-parse", "HEAD"]);

      // Commit B: reviewed tool SHA on origin/dev (contains shared-dev-bank-check.mjs).
      mkdirSync(path.join(work, path.dirname(BANK_CHECK_SCRIPT)), {
        recursive: true,
      });
      writeFileSync(
        path.join(work, BANK_CHECK_SCRIPT),
        "export async function runSharedDevBankCheck() { return 0; }\n",
      );
      runGit(work, ["add", "."]);
      runGit(work, ["commit", "-m", "add shared-dev-bank-check.mjs"]);
      const toolSha = runGit(work, ["rev-parse", "HEAD"]);
      runGit(work, ["push", "origin", "dev"]);

      // Commit C: unmerged commit branched off A (NOT in origin/dev history).
      runGit(work, ["checkout", "-b", "unmerged", deployedSha]);
      mkdirSync(path.join(work, path.dirname(BANK_CHECK_SCRIPT)), {
        recursive: true,
      });
      writeFileSync(
        path.join(work, BANK_CHECK_SCRIPT),
        "export async function runSharedDevBankCheck() { return 0; } // unmerged\n",
      );
      runGit(work, ["add", "."]);
      runGit(work, ["commit", "-m", "unmerged bank check commit"]);
      const unmergedToolSha = runGit(work, ["rev-parse", "HEAD"]);

      runGit(work, ["fetch", "origin"]);
      runGit(work, ["checkout", "--detach", deployedSha]);

      return {
        root,
        work,
        deployedSha,
        toolSha,
        unmergedToolSha,
        verifyArtifactSha256,
        cleanup: () => rmSync(root, { recursive: true, force: true }),
      };
    } catch (error) {
      rmSync(root, { recursive: true, force: true });
      throw error;
    }
  }

  function resolveCheckoutRef(
    refExpr: string,
    values: {
      liveTargetOrigin?: string;
      sharedDevBankCheckOrigin: string;
      candidateSha: string;
      githubSha: string;
    },
  ): string {
    const inner = refExpr
      .trim()
      .replace(/^\$\{\{\s*/, "")
      .replace(/\s*\}\}$/, "");
    const expr = new Function("github", `return ${inner};`) as (github: {
      sha: string;
      event: {
        inputs: {
          live_target_origin: string;
          shared_dev_bank_check_origin: string;
          candidate_sha: string;
        };
      };
    }) => string;
    return expr({
      sha: values.githubSha,
      event: {
        inputs: {
          live_target_origin: values.liveTargetOrigin ?? "",
          shared_dev_bank_check_origin: values.sharedDevBankCheckOrigin,
          candidate_sha: values.candidateSha,
        },
      },
    });
  }

  function runVerifyCheckout(cwd: string, env: Record<string, string>) {
    const result = spawnSync("bash", ["-e", "-c", verifyCheckoutStep.run!], {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH, ...env },
      timeout: 10_000,
    });
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  function runRecordStatus(
    cwd: string,
    env: Record<string, string>,
    receipt?: Record<string, unknown>,
    secondTenant?: {
      receipt?: Record<string, unknown>;
      cleanup?: Record<string, unknown>;
    },
  ) {
    const evidenceDir = path.join(cwd, ".artifacts/live-document-acceptance");
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(path.join(evidenceDir, "test-report.json"), "{}");
    if (receipt) {
      writeFileSync(
        path.join(evidenceDir, "shared-dev-bank-check.json"),
        JSON.stringify(receipt),
      );
    }
    const secondTenantDir = path.join(
      cwd,
      ".artifacts/shared-dev-second-tenant",
    );
    if (secondTenant?.receipt) {
      mkdirSync(secondTenantDir, { recursive: true });
      writeFileSync(
        path.join(secondTenantDir, "receipt.json"),
        JSON.stringify(secondTenant.receipt),
      );
    }
    if (secondTenant?.cleanup) {
      mkdirSync(secondTenantDir, { recursive: true });
      writeFileSync(
        path.join(secondTenantDir, "cleanup.json"),
        JSON.stringify(secondTenant.cleanup),
      );
    }
    const result = spawnSync("bash", ["-e", "-c", statusStep.run!], {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH, ...env },
      timeout: 10_000,
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    return JSON.parse(
      readFileSync(path.join(evidenceDir, "run-status.json"), "utf8"),
    );
  }

  it("checks out github.sha (with shared-dev-bank-check.mjs) when targeting a deployed SHA that lacks the script", () => {
    const fixture = createTempGitFixture();
    try {
      const refExpr = String(checkoutStep.with?.ref ?? "");
      const refToCheckout = resolveCheckoutRef(refExpr, {
        sharedDevBankCheckOrigin: "https://bank.example.invalid",
        candidateSha: fixture.deployedSha,
        githubSha: fixture.toolSha,
      });
      runGit(fixture.work, ["checkout", "--detach", refToCheckout]);

      expect(
        existsSync(path.join(fixture.work, BANK_CHECK_SCRIPT)),
        `checkout resolved ${refToCheckout}, which does not contain ${BANK_CHECK_SCRIPT}`,
      ).toBe(true);

      const verify = runVerifyCheckout(fixture.work, {
        CANDIDATE_SHA: fixture.deployedSha,
        WORKFLOW_SHA: fixture.toolSha,
        SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN:
          "https://bank.example.invalid",
      });
      expect(verify.stdout + verify.stderr).toContain("origin/dev");
      expect(verify.status, verify.stdout + verify.stderr).toBe(0);
    } finally {
      fixture.cleanup();
    }
  });

  it("uses the exact tool-version checkout expression, places verify_checkout before auth, and adds no dispatch toggle", () => {
    expect(checkoutStep.uses).toBe("actions/checkout@v4");
    expect(checkoutStep.with?.["fetch-depth"]).toBe(0);
    const refExpr = String(checkoutStep.with?.ref ?? "");
    expect(refExpr).toBe(EXPECTED_REF_EXPR);

    expect(
      resolveCheckoutRef(refExpr, {
        sharedDevBankCheckOrigin: "https://bank.example.invalid",
        candidateSha: "a".repeat(40),
        githubSha: "b".repeat(40),
      }),
    ).toBe("b".repeat(40));
    expect(
      resolveCheckoutRef(refExpr, {
        sharedDevBankCheckOrigin: "",
        candidateSha: "a".repeat(40),
        githubSha: "b".repeat(40),
      }),
    ).toBe("a".repeat(40));
    expect(
      resolveCheckoutRef(refExpr, {
        sharedDevBankCheckOrigin: "",
        candidateSha: "c".repeat(40),
        githubSha: "b".repeat(40),
      }),
    ).toBe("c".repeat(40));
    expect(
      resolveCheckoutRef(refExpr, {
        sharedDevBankCheckOrigin: "",
        candidateSha: "",
        githubSha: "b".repeat(40),
      }),
    ).toBe("b".repeat(40));

    expect(verifyCheckoutStep.id).toBe("verify_checkout");
    expect(validateInputsStep?.id).toBe("validate_inputs");
    expect(verifyCheckoutStep["continue-on-error"]).not.toBe(true);
    expect(jobs.acceptance.env.WORKFLOW_SHA).toBe("${{ github.sha }}");
    expect(jobs.acceptance.env.CANDIDATE_SHA).toBe(
      "${{ github.event.inputs.candidate_sha || github.sha }}",
    );
    expect(statusStep.env?.VERIFY_CHECKOUT_OUTCOME).toBe(
      "${{ steps.verify_checkout.outcome }}",
    );
    expect(statusStep.env?.VALIDATE_INPUTS_OUTCOME).toBe(
      "${{ steps.validate_inputs.outcome }}",
    );
    const checkoutIdx = stepIndex(
      (step) => step.uses === "actions/checkout@v4",
    );
    const verifyIdx = stepIndex((step) => step.id === "verify_checkout");
    const authIdx = stepIndex((step) => step.id === "auth");
    expect(verifyIdx).toBe(checkoutIdx + 1);
    expect(verifyIdx).toBeLessThan(authIdx);

    expect(Object.keys(triggers.workflow_dispatch.inputs)).toHaveLength(9);
  });

  it("rejects mismatched HEAD, unmerged tool SHA, missing origin/dev ref, and invalid WORKFLOW_SHA in bank-check mode", () => {
    const fixture = createTempGitFixture();
    try {
      const bankEnv = (workflowSha: string) => ({
        CANDIDATE_SHA: fixture.deployedSha,
        WORKFLOW_SHA: workflowSha,
        SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN:
          "https://bank.example.invalid",
      });

      // HEAD != WORKFLOW_SHA
      runGit(fixture.work, ["checkout", "--detach", fixture.deployedSha]);
      const mismatch = runVerifyCheckout(
        fixture.work,
        bankEnv(fixture.toolSha),
      );
      expect(mismatch.status).toBe(1);

      // Invalid WORKFLOW_SHA
      const invalidSha = runVerifyCheckout(fixture.work, bankEnv("not-a-sha"));
      expect(invalidSha.status).toBe(1);

      // WORKFLOW_SHA not in origin/dev history
      runGit(fixture.work, ["checkout", "--detach", fixture.unmergedToolSha]);
      const unmerged = runVerifyCheckout(
        fixture.work,
        bankEnv(fixture.unmergedToolSha),
      );
      expect(unmerged.status).toBe(1);
      expect(unmerged.stdout + unmerged.stderr).toContain("origin/dev");

      // Missing refs/remotes/origin/dev
      runGit(fixture.work, ["update-ref", "-d", "refs/remotes/origin/dev"]);
      runGit(fixture.work, ["checkout", "--detach", fixture.toolSha]);
      const missingRef = runVerifyCheckout(
        fixture.work,
        bankEnv(fixture.toolSha),
      );
      expect(missingRef.status).toBe(1);
      expect(missingRef.stdout + missingRef.stderr).toContain("origin/dev");
    } finally {
      fixture.cleanup();
    }
  });

  it("keeps non-bank-check checkout verification bound to CANDIDATE_SHA without requiring origin/dev ancestry", () => {
    const fixture = createTempGitFixture();
    try {
      // Matches deployedSha even when WORKFLOW_SHA differs.
      runGit(fixture.work, ["checkout", "--detach", fixture.deployedSha]);
      const matching = runVerifyCheckout(fixture.work, {
        CANDIDATE_SHA: fixture.deployedSha,
        WORKFLOW_SHA: fixture.toolSha,
        SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN: "",
      });
      expect(matching.status, matching.stdout + matching.stderr).toBe(0);

      // Unmerged candidate SHA still works in non-bank-check modes.
      runGit(fixture.work, ["checkout", "--detach", fixture.unmergedToolSha]);
      const unmergedCandidate = runVerifyCheckout(fixture.work, {
        CANDIDATE_SHA: fixture.unmergedToolSha,
        WORKFLOW_SHA: fixture.unmergedToolSha,
        SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN: "",
      });
      expect(
        unmergedCandidate.status,
        unmergedCandidate.stdout + unmergedCandidate.stderr,
      ).toBe(0);

      // Rejects HEAD != CANDIDATE_SHA.
      runGit(fixture.work, ["checkout", "--detach", fixture.toolSha]);
      const mismatched = runVerifyCheckout(fixture.work, {
        CANDIDATE_SHA: fixture.deployedSha,
        WORKFLOW_SHA: fixture.toolSha,
        SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN: "",
      });
      expect(mismatched.status).toBe(1);
    } finally {
      fixture.cleanup();
    }
  });

  it("separates candidate_sha, tool_sha, offline_tests_subject, and verify_artifact_sha256 in run-status.json", () => {
    const fixture = createTempGitFixture();
    try {
      // Bank check mode: offline tests belong to tool_version, not candidate_sha.
      runGit(fixture.work, ["checkout", "--detach", fixture.toolSha]);
      const bankStatus = runRecordStatus(
        fixture.work,
        {
          CANDIDATE_SHA: fixture.deployedSha,
          WORKFLOW_SHA: fixture.toolSha,
          VALIDATE_INPUTS_OUTCOME: "success",
          VERIFY_CHECKOUT_OUTCOME: "success",
          INSTALL_OUTCOME: "success",
          HARNESS_OUTCOME: "success",
          GATE_OUTCOME: "success",
          TENANT_SESSION_OUTCOME: "skipped",
          TENANT_SESSION_REVOKE_OUTCOME: "skipped",
          SHARED_DEV_ROUNDTRIP_ENABLED: "false",
          SHARED_DEV_ROUNDTRIP_OUTCOME: "skipped",
          SHARED_DEV_BANK_CHECK_ENABLED: "true",
          SHARED_DEV_BANK_CHECK_OUTCOME: "success",
          LIVE_TARGET_SUPPLIED: "false",
        },
        { status: "passed" },
      );
      expect(bankStatus).toMatchObject({
        candidate_sha: fixture.deployedSha,
        workflow_sha: fixture.toolSha,
        tool_sha: fixture.toolSha,
        checkout_target: "workflow_sha",
        checked_out_sha: fixture.toolSha,
        offline_tests_subject: "tool_version",
        offline_tests_sha: fixture.toolSha,
        verify_artifact_path: VERIFY_ARTIFACT_PATH,
        verify_artifact_sha256: fixture.verifyArtifactSha256,
        verify_checkout_outcome: "success",
        mode: "shared_dev_bank_check",
        status: "passed",
      });

      // Runner-validation mode: offline tests belong to candidate_version.
      runGit(fixture.work, ["checkout", "--detach", fixture.deployedSha]);
      const validationStatus = runRecordStatus(fixture.work, {
        CANDIDATE_SHA: fixture.deployedSha,
        WORKFLOW_SHA: fixture.toolSha,
        VALIDATE_INPUTS_OUTCOME: "success",
        VERIFY_CHECKOUT_OUTCOME: "success",
        INSTALL_OUTCOME: "success",
        HARNESS_OUTCOME: "success",
        GATE_OUTCOME: "success",
        TENANT_SESSION_OUTCOME: "skipped",
        TENANT_SESSION_REVOKE_OUTCOME: "skipped",
        SHARED_DEV_ROUNDTRIP_ENABLED: "false",
        SHARED_DEV_ROUNDTRIP_OUTCOME: "skipped",
        SHARED_DEV_BANK_CHECK_ENABLED: "false",
        SHARED_DEV_BANK_CHECK_OUTCOME: "skipped",
        LIVE_TARGET_SUPPLIED: "false",
      });
      expect(validationStatus).toMatchObject({
        candidate_sha: fixture.deployedSha,
        workflow_sha: fixture.toolSha,
        tool_sha: fixture.deployedSha,
        checkout_target: "candidate_sha",
        checked_out_sha: fixture.deployedSha,
        offline_tests_subject: "candidate_version",
        offline_tests_sha: fixture.deployedSha,
        verify_artifact_path: VERIFY_ARTIFACT_PATH,
        verify_artifact_sha256: fixture.verifyArtifactSha256,
        verify_checkout_outcome: "success",
        mode: "runner_validation",
        status: "passed",
      });

      // Live acceptance mode: checks out reviewed tool SHA on origin/dev and
      // keeps candidate_sha separate from tool_sha and offline test attribution.
      runGit(fixture.work, ["checkout", "--detach", fixture.toolSha]);
      const liveStatus = runRecordStatus(
        fixture.work,
        {
          CANDIDATE_SHA: fixture.deployedSha,
          WORKFLOW_SHA: fixture.toolSha,
          VALIDATE_INPUTS_OUTCOME: "success",
          VERIFY_CHECKOUT_OUTCOME: "success",
          INSTALL_OUTCOME: "success",
          HARNESS_OUTCOME: "success",
          GATE_OUTCOME: "success",
          TENANT_SESSION_OUTCOME: "skipped",
          TENANT_SESSION_REVOKE_OUTCOME: "skipped",
          SECOND_TENANT_CLEANUP_OUTCOME: "success",
          SHARED_DEV_ROUNDTRIP_ENABLED: "false",
          SHARED_DEV_ROUNDTRIP_OUTCOME: "skipped",
          SHARED_DEV_BANK_CHECK_ENABLED: "false",
          SHARED_DEV_BANK_CHECK_OUTCOME: "skipped",
          LIVE_TARGET_SUPPLIED: "true",
        },
        undefined,
        {
          receipt: { cleanup: { confirmed: true } },
          cleanup: { cleanup: { confirmed: true } },
        },
      );
      expect(liveStatus).toMatchObject({
        candidate_sha: fixture.deployedSha,
        workflow_sha: fixture.toolSha,
        tool_sha: fixture.toolSha,
        checkout_target: "workflow_sha",
        checked_out_sha: fixture.toolSha,
        offline_tests_subject: "tool_version",
        offline_tests_sha: fixture.toolSha,
        verify_artifact_path: VERIFY_ARTIFACT_PATH,
        verify_artifact_sha256: fixture.verifyArtifactSha256,
        verify_checkout_outcome: "success",
        second_tenant_cleanup_outcome: "success",
        second_tenant_receipt_present: true,
        second_tenant_receipt_cleanup_confirmed: true,
        second_tenant_cleanup_evidence_present: true,
        second_tenant_cleanup_confirmed: true,
        mode: "live_acceptance",
        status: "passed",
      });

      // verify_checkout failure produces status=failed (never not_run).
      const failedVerify = runRecordStatus(fixture.work, {
        CANDIDATE_SHA: fixture.deployedSha,
        WORKFLOW_SHA: fixture.toolSha,
        VALIDATE_INPUTS_OUTCOME: "success",
        VERIFY_CHECKOUT_OUTCOME: "failure",
        INSTALL_OUTCOME: "skipped",
        HARNESS_OUTCOME: "skipped",
        GATE_OUTCOME: "failure",
        TENANT_SESSION_OUTCOME: "skipped",
        TENANT_SESSION_REVOKE_OUTCOME: "skipped",
        SHARED_DEV_ROUNDTRIP_ENABLED: "false",
        SHARED_DEV_ROUNDTRIP_OUTCOME: "skipped",
        SHARED_DEV_BANK_CHECK_ENABLED: "true",
        SHARED_DEV_BANK_CHECK_OUTCOME: "skipped",
        LIVE_TARGET_SUPPLIED: "false",
      });
      expect(failedVerify).toMatchObject({
        status: "failed",
        verify_checkout_outcome: "failure",
      });

      // rejected_inputs leaves checkout_target and offline_tests_* null.
      const rejected = runRecordStatus(fixture.work, {
        CANDIDATE_SHA: fixture.deployedSha,
        WORKFLOW_SHA: fixture.toolSha,
        VALIDATE_INPUTS_OUTCOME: "failure",
        VERIFY_CHECKOUT_OUTCOME: "skipped",
        INSTALL_OUTCOME: "skipped",
        HARNESS_OUTCOME: "skipped",
        GATE_OUTCOME: "failure",
        TENANT_SESSION_OUTCOME: "skipped",
        TENANT_SESSION_REVOKE_OUTCOME: "skipped",
        SHARED_DEV_ROUNDTRIP_ENABLED: "false",
        SHARED_DEV_ROUNDTRIP_OUTCOME: "skipped",
        SHARED_DEV_BANK_CHECK_ENABLED: "true",
        SHARED_DEV_BANK_CHECK_OUTCOME: "skipped",
        LIVE_TARGET_SUPPLIED: "true",
      });
      expect(rejected).toMatchObject({
        mode: "rejected_inputs",
        status: "failed",
        workflow_sha: fixture.toolSha,
        tool_sha: null,
        checkout_target: null,
        offline_tests_subject: null,
        offline_tests_sha: null,
      });
    } finally {
      fixture.cleanup();
    }
  });

  describe("SR-LIVE-DOC-001-DEV-7: live mode tool checkout, concurrency, time budget, and cleanup", () => {
    function resolveConcurrencyGroup(values: {
      liveTargetOrigin: string;
      candidateSha: string;
      githubSha: string;
    }): string {
      const inner = concurrency.group
        .trim()
        .replace(/^\$\{\{\s*/, "")
        .replace(/\s*\}\}$/, "");
      const format = (template: string, ...args: string[]) =>
        template.replace(/\{(\d+)\}/g, (_, i) => args[Number(i)] ?? "");
      const fn = new Function("github", "format", `return ${inner};`) as (
        github: {
          sha: string;
          event: {
            inputs: { live_target_origin: string; candidate_sha: string };
          };
        },
        fmt: typeof format,
      ) => string;
      return fn(
        {
          sha: values.githubSha,
          event: {
            inputs: {
              live_target_origin: values.liveTargetOrigin,
              candidate_sha: values.candidateSha,
            },
          },
        },
        format,
      );
    }

    it("checks out github.sha in live mode and rejects unmerged tool commits, missing origin/dev, mismatched HEAD, and invalid WORKFLOW_SHA", () => {
      const fixture = createTempGitFixture();
      try {
        const refExpr = String(checkoutStep.with?.ref ?? "");
        expect(
          resolveCheckoutRef(refExpr, {
            liveTargetOrigin: "https://bank.example.invalid",
            sharedDevBankCheckOrigin: "",
            candidateSha: fixture.deployedSha,
            githubSha: fixture.toolSha,
          }),
        ).toBe(fixture.toolSha);

        const liveEnv = (workflowSha: string) => ({
          CANDIDATE_SHA: fixture.deployedSha,
          WORKFLOW_SHA: workflowSha,
          SR_LIVE_DOC_LIVE_TARGET_ORIGIN: "https://bank.example.invalid",
          SR_LIVE_DOC_SHARED_DEV_BANK_CHECK_ORIGIN: "",
        });

        runGit(fixture.work, ["checkout", "--detach", fixture.toolSha]);
        expect(
          runVerifyCheckout(fixture.work, liveEnv(fixture.toolSha)).status,
        ).toBe(0);

        runGit(fixture.work, ["checkout", "--detach", fixture.deployedSha]);
        expect(
          runVerifyCheckout(fixture.work, liveEnv(fixture.toolSha)).status,
        ).toBe(1);
        expect(
          runVerifyCheckout(fixture.work, liveEnv("not-a-sha")).status,
        ).toBe(1);

        runGit(fixture.work, ["checkout", "--detach", fixture.unmergedToolSha]);
        const unmerged = runVerifyCheckout(
          fixture.work,
          liveEnv(fixture.unmergedToolSha),
        );
        expect(unmerged.status).toBe(1);
        expect(unmerged.stdout + unmerged.stderr).toContain("origin/dev");

        runGit(fixture.work, ["update-ref", "-d", "refs/remotes/origin/dev"]);
        runGit(fixture.work, ["checkout", "--detach", fixture.toolSha]);
        const missingRef = runVerifyCheckout(
          fixture.work,
          liveEnv(fixture.toolSha),
        );
        expect(missingRef.status).toBe(1);
        expect(missingRef.stdout + missingRef.stderr).toContain("origin/dev");
      } finally {
        fixture.cleanup();
      }
    });

    it("shares the password-journey concurrency group in live mode without cancelling in progress, and keeps per-SHA isolation otherwise", () => {
      const passwordJourney = load(
        readFileSync(
          path.join(
            repoRoot,
            ".github/workflows/shared-dev-password-journey.yml",
          ),
          "utf8",
        ),
      ) as { concurrency: { group: string; "cancel-in-progress": boolean } };

      expect(concurrency["cancel-in-progress"]).toBe(false);
      expect(passwordJourney.concurrency["cancel-in-progress"]).toBe(false);
      expect(
        resolveConcurrencyGroup({
          liveTargetOrigin: "https://bank.example.invalid",
          candidateSha: "a".repeat(40),
          githubSha: "b".repeat(40),
        }),
      ).toBe(passwordJourney.concurrency.group);
      expect(
        resolveConcurrencyGroup({
          liveTargetOrigin: "",
          candidateSha: "a".repeat(40),
          githubSha: "b".repeat(40),
        }),
      ).toBe(`live-document-acceptance-${"a".repeat(40)}`);
      expect(
        resolveConcurrencyGroup({
          liveTargetOrigin: "",
          candidateSha: "",
          githubSha: "b".repeat(40),
        }),
      ).toBe(`live-document-acceptance-${"b".repeat(40)}`);
    });

    it("keeps the full wait + second-tenant + test + cleanup budget inside job timeout and Google ID token lifetime", () => {
      const harness = steps.find((step) => step.id === "harness")!;
      const limitSeconds = Number(
        harness.env?.SECOND_TENANT_TIME_LIMIT_SECONDS,
      );
      const timeoutMinutes = jobs.acceptance["timeout-minutes"];
      const waitMinutes = MAX_WAIT_MS / 60_000;
      // One request, of at most a minute, may still run at the limit.
      const generateMinutes = MAX_GENERATE_MS / 60_000 + 1;

      expect(limitSeconds).toBe(480);
      expect(limitSeconds).toBeLessThan(1800);
      expect(limitSeconds).toBeLessThan((timeoutMinutes - waitMinutes) * 60);
      // prep (4m) + invoice (3m) + wait (20m) + second-tenant setup (7m) + limit (8m) + cleanup (4m) = 46m
      expect(
        4 + generateMinutes + waitMinutes + 7 + limitSeconds / 60 + 4,
      ).toBeLessThanOrEqual(timeoutMinutes);
      expect(timeoutMinutes).toBeLessThan(60);
    });

    it("always runs second_tenant_cleanup in live mode and fails run status when cleanup is not confirmed", () => {
      const cleanupStep = steps.find(
        (step) => step.id === "second_tenant_cleanup",
      )!;
      expect(cleanupStep).toBeDefined();
      expect(cleanupStep.if).toBe(
        "${{ always() && github.event.inputs.live_target_origin != '' && steps.install.outcome == 'success' }}",
      );
      expect(cleanupStep["continue-on-error"]).not.toBe(true);
      expect(cleanupStep.run).toContain(
        "tests/e2e/shared-dev-second-tenant/second-tenant-session.ts",
      );
      expect(cleanupStep.run).toContain("cleanup");
      expect(
        stepIndex((s) => s.id === "second_tenant_cleanup"),
      ).toBeGreaterThan(stepIndex((s) => s.id === "gate"));
      expect(stepIndex((s) => s.id === "second_tenant_cleanup")).toBeLessThan(
        stepIndex((s) => s.id === "tenant_session_revoke"),
      );

      const fixture = createTempGitFixture();
      try {
        runGit(fixture.work, ["checkout", "--detach", fixture.toolSha]);
        const baseLiveEnv = {
          CANDIDATE_SHA: fixture.deployedSha,
          WORKFLOW_SHA: fixture.toolSha,
          VALIDATE_INPUTS_OUTCOME: "success",
          VERIFY_CHECKOUT_OUTCOME: "success",
          INSTALL_OUTCOME: "success",
          HARNESS_OUTCOME: "success",
          GATE_OUTCOME: "success",
          TENANT_SESSION_OUTCOME: "skipped",
          TENANT_SESSION_REVOKE_OUTCOME: "skipped",
          SHARED_DEV_ROUNDTRIP_ENABLED: "false",
          SHARED_DEV_ROUNDTRIP_OUTCOME: "skipped",
          SHARED_DEV_BANK_CHECK_ENABLED: "false",
          SHARED_DEV_BANK_CHECK_OUTCOME: "skipped",
          LIVE_TARGET_SUPPLIED: "true",
        };
        const cases: [
          string,
          string,
          {
            receipt?: Record<string, unknown>;
            cleanup?: Record<string, unknown>;
          },
        ][] = [
          [
            "cleanup step failed",
            "failure",
            {
              receipt: { cleanup: { confirmed: true } },
              cleanup: { cleanup: { confirmed: true } },
            },
          ],
          [
            "cleanup step cancelled",
            "cancelled",
            {
              receipt: { cleanup: { confirmed: true } },
              cleanup: { cleanup: { confirmed: true } },
            },
          ],
          [
            "cleanup step skipped",
            "skipped",
            {
              receipt: { cleanup: { confirmed: true } },
              cleanup: { cleanup: { confirmed: true } },
            },
          ],
          [
            "run receipt missing",
            "success",
            { cleanup: { cleanup: { confirmed: true } } },
          ],
          [
            "run receipt unconfirmed",
            "success",
            {
              receipt: { cleanup: { confirmed: false } },
              cleanup: { cleanup: { confirmed: true } },
            },
          ],
          [
            "cleanup receipt missing",
            "success",
            { receipt: { cleanup: { confirmed: true } } },
          ],
          [
            "cleanup receipt unconfirmed",
            "success",
            {
              receipt: { cleanup: { confirmed: true } },
              cleanup: { cleanup: { confirmed: false } },
            },
          ],
        ];
        for (const [label, outcome, files] of cases) {
          const cwd = mkdtempSync(path.join(tmpdir(), "live-cleanup-gate-"));
          try {
            const status = runRecordStatus(
              cwd,
              { ...baseLiveEnv, SECOND_TENANT_CLEANUP_OUTCOME: outcome },
              undefined,
              files,
            );
            expect(status.status, label).toBe("failed");
          } finally {
            rmSync(cwd, { recursive: true, force: true });
          }
        }
      } finally {
        fixture.cleanup();
      }
    });
  });
});
