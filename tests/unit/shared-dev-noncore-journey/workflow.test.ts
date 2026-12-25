import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import config from "../../../playwright.shared-dev-noncore-journey.config";

const load = createRequire(import.meta.url);
// ESLint's declared YAML dependency; no new one for a workflow test.
const yaml = createRequire(load.resolve("eslint/package.json"))("js-yaml") as {
  load: (text: string) => unknown;
};
const root = resolve(__dirname, "../../..");
const text = readFileSync(
  join(root, ".github/workflows/shared-dev-noncore-journey-acceptance.yml"),
  "utf8",
);
type Step = {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
  "timeout-minutes"?: number;
};
type Job = {
  if?: string;
  needs?: string;
  steps: Step[];
  env?: Record<string, string>;
  permissions?: Record<string, string>;
  concurrency?: Record<string, unknown>;
};
// js-yaml reads the bare key `on` as the string "on" (YAML 1.2).
const workflow = yaml.load(text) as {
  on: {
    pull_request: { paths: string[] };
    workflow_dispatch: {
      inputs: Record<string, { required: boolean; default?: string }>;
    };
  };
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
};
const offline = workflow.jobs.offline!;
const shared = workflow.jobs["shared-dev"]!;
const step = (match: string | RegExp) => {
  const index = shared.steps.findIndex((item) =>
    typeof match === "string"
      ? item.id === match
      : match.test(`${item.uses ?? ""} ${item.run ?? ""}`),
  );
  expect(index, String(match)).toBeGreaterThanOrEqual(0);
  return { index, ...shared.steps[index]! };
};
const HARNESS = join(root, "tests/e2e/shared-dev-noncore-journey");
const harness = readdirSync(HARNESS)
  .filter((name) => /\.(ts|py)$/.test(name))
  .map((name) => [name, readFileSync(join(HARNESS, name), "utf8")] as const);

describe("triggers", () => {
  it("runs only the offline tests for a pull request", () => {
    expect(Object.keys(workflow.on).sort()).toEqual([
      "pull_request",
      "workflow_dispatch",
    ]);
    expect(Object.keys(workflow.jobs)).toEqual(["offline", "shared-dev"]);
    expect(shared.if).toBe("github.event_name == 'workflow_dispatch'");
    expect(shared.needs).toBe("offline");
    // No credential can reach the job that a pull request starts.
    expect(JSON.stringify(offline)).not.toMatch(
      /secrets\.|vars\.|id-token|auth@/,
    );
    expect(offline.permissions).toBeUndefined();
    expect(workflow.permissions).toEqual({ contents: "read" });
  });

  it("runs every offline test file", () => {
    const commands = offline.steps.map((item) => item.run ?? "").join("\n");
    expect(commands).toContain(
      "vitest run --reporter=default tests/unit/shared-dev-noncore-journey",
    );
    expect(commands).toContain(
      "unittest discover -s tests/unit/shared-dev-noncore-journey -p 'test_*.py'",
    );
    expect(commands).toContain("--list");
    expect(workflow.on.pull_request.paths).toEqual(
      expect.arrayContaining([
        ".github/workflows/shared-dev-noncore-journey-acceptance.yml",
        "tests/e2e/shared-dev-noncore-journey/**",
        "tests/unit/shared-dev-noncore-journey/**",
      ]),
    );
  });

  it("needs both full SHAs by hand, without a default", () => {
    const { inputs } = workflow.on.workflow_dispatch;
    expect(Object.keys(inputs)).toEqual([
      "definition_sha",
      "expected_runtime_sha",
    ]);
    for (const input of Object.values(inputs)) {
      expect(input.required).toBe(true);
      expect(input.default).toBeUndefined();
    }
  });

  it("refuses a short SHA, another checkout or another target", () => {
    const script = shared.steps[0]!.run!;
    const valid = {
      EXPECTED_DEFINITION_SHA: "a".repeat(40),
      EXPECTED_RUNTIME_SHA: "b".repeat(40),
      GITHUB_SHA: "a".repeat(40),
      DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
      DEV_GCP_REGION: "us-central1",
      RUNNER_TEMP: "/tmp",
      GITHUB_ENV: "/dev/null",
    };
    const status = (change: Partial<typeof valid>) =>
      spawnSync("bash", ["-c", script], {
        env: { PATH: process.env.PATH!, ...valid, ...change },
      }).status;
    expect(status({})).toBe(0);
    for (const change of [
      { EXPECTED_RUNTIME_SHA: "b".repeat(39) },
      { EXPECTED_RUNTIME_SHA: "latest" },
      { EXPECTED_RUNTIME_SHA: "" },
      { EXPECTED_DEFINITION_SHA: "abc1234", GITHUB_SHA: "abc1234" },
      { GITHUB_SHA: "c".repeat(40) },
      { DEV_GCP_PROJECT_ID: "drts-prod" },
      { DEV_GCP_REGION: "asia-east1" },
    ])
      expect(status(change), JSON.stringify(change)).not.toBe(0);
  });
});

describe("shared run", () => {
  it("does not overlap other runs that change supply", () => {
    expect(shared.concurrency).toEqual({
      group: "shared-dev-owned-referral-business-journey",
      "cancel-in-progress": false,
    });
  });

  it("checks deployment and version before the first credential", () => {
    const order = [
      step(/deployment-guard\.py/).index,
      step("runtime_before").index,
      ...["api", "admin", "ops", "partner", "tenant"].map(
        (role) => step(`${role}_token`).index,
      ),
      step("journey").index,
      step("cleanup").index,
      step(/runtime-check\.py --phase after/).index,
      step("receipt").index,
      step(/rm -rf .*noncore-journey/).index,
      step(/upload-artifact/).index,
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("cleans up, checks the version again and decides after any journey", () => {
    for (const [match, condition] of [
      ["cleanup", "always() && steps.journey.outcome != 'skipped'"],
      [
        /runtime-check\.py --phase after/,
        "always() && steps.runtime_before.outcome == 'success'",
      ],
      ["receipt", "always() && steps.runtime_before.outcome != 'skipped'"],
      [/rm -rf .*noncore-journey/, "always()"],
      [/upload-artifact/, "always() && steps.receipt.outcome != 'skipped'"],
    ] as const)
      expect(step(match).if).toBe(condition);
    expect(text).not.toContain("continue-on-error");
  });

  it("leaves the browser time to stop itself, and cleanup a valid token", () => {
    const limit = Number(
      harness
        .find(([name]) => name === "noncore-journey.spec.ts")![1]
        .match(/JOURNEY_LIMIT = (\d+) \* MINUTE/)![1],
    );
    const test = config.timeout! / 60_000;
    const journey = step("journey")["timeout-minutes"]!;
    const cleanup = step("cleanup")["timeout-minutes"]!;
    expect(limit).toBeLessThan(test);
    expect(test).toBeLessThan(journey);
    // Google ID tokens live one hour.
    expect(journey + cleanup).toBeLessThan(60);
    expect(config.retries).toBe(0);
    expect(config.workers).toBe(1);
  });

  it("masks journey output and records no page", () => {
    const { run } = step("journey");
    expect(run).toContain("set -o pipefail");
    expect(run).toContain("register-masks.py");
    expect(config.reporter).toEqual([["line"]]);
    expect(config.use).toMatchObject({
      trace: "off",
      screenshot: "off",
      video: "off",
    });
  });

  it("uploads only the five result files, never the private ledger", () => {
    const upload = step(/upload-artifact/).with!;
    expect(upload.path!.trim().split(/\s+/)).toEqual(
      ["runtime-before", "runtime-after", "journey", "cleanup", "receipt"].map(
        (name) => `.artifacts/shared-dev-noncore-journey/${name}.json`,
      ),
    );
    expect(shared.steps[0]!.run).toContain(
      "NONCORE_LEDGER_PATH=$RUNNER_TEMP/noncore-journey/ledger.json",
    );
  });

  it("gives the journey and cleanup every variable they require", () => {
    const provided = (id: string) => [
      ...Object.keys(shared.env!),
      ...Object.keys(step(id).env!),
      "NONCORE_LEDGER_PATH",
    ];
    const sites = ["API", "ADMIN", "OPS", "PARTNER", "TENANT"].flatMap(
      (role) => [`NONCORE_${role}_ORIGIN`, `NONCORE_${role}_ID_TOKEN`],
    );
    const spec = harness.find(([name]) => name.endsWith(".spec.ts"))![1];
    const read = [...spec.matchAll(/required\("([A-Z_]+)"\)/g)].map(
      (match) => match[1]!,
    );
    expect(read.length).toBeGreaterThan(5);
    expect(provided("journey")).toEqual(
      expect.arrayContaining([...sites, ...read, "EXPECTED_RUNTIME_SHA"]),
    );
    expect(provided("cleanup")).toEqual(expect.arrayContaining(sites));
    // cleanup must not need the version: a deployment may have replaced it.
    expect(harness.find(([name]) => name === "cleanup.ts")![1]).toContain(
      'clientFromEnvironment(guard, "cleanup")',
    );
  });
});

describe("harness source", () => {
  it("has the five expected files", () => {
    expect(harness.map(([name]) => name).sort()).toEqual([
      "cleanup.ts",
      "evidence.ts",
      "noncore-journey.spec.ts",
      "runtime-check.py",
      "supply.ts",
    ]);
  });

  it.each(harness)(
    "%s has no database and no local address",
    (_name, source) => {
      const found = (pattern: RegExp) => source.match(pattern)?.[0] ?? null;
      expect(
        found(
          /DATABASE_URL|\bpg\b|postgres|\.query\(|\bSELECT\b|\bUPDATE \w+ SET\b|prisma/,
        ),
      ).toBeNull();
      expect(found(/localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]/)).toBeNull();
      expect(found(/http:\/\//)).toBeNull();
    },
  );

  it.each(harness)("%s never changes a product or an area", (_name, source) => {
    // Both routes may be named once, as the plain read in requirePrerequisites.
    for (const route of source.matchAll(
      /["'`][^"'`]*(service-products|service-area\/[a-z-]+)[^"'`]*["'`]/g,
    ))
      expect([
        '"/api/admin/service-products"',
        '"/api/service-area/definitions"',
        '"/api/service-area/evaluate"',
      ]).toContain(route[0]);
    expect(source).not.toMatch(/\/activate\b|\/publish\b/);
  });
});
