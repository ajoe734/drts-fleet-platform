import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

  it("changes shared settings only through the four known routes", () => {
    const routes = harness.flatMap(([name, source]) =>
      [
        ...source.matchAll(
          /["'`][^"'`\s]*(?:service-products|service-area\/)[^"'`\s]*["'`]/g,
        ),
      ].map(([route]) => `${name} ${route.slice(1, -1)}`),
    );
    // Every other mention goes through these three names.
    expect(routes.sort()).toEqual([
      "supply.ts /api/admin/service-products",
      "supply.ts /api/service-area/admin/service-areas",
      "supply.ts /api/service-area/definitions",
      "supply.ts /api/service-area/evaluate",
    ]);
    const using = (pattern: RegExp) =>
      harness.flatMap(([name, source]) =>
        [...source.matchAll(pattern)].map(([found]) => `${name} ${found}`),
      );
    // Added by the journey, taken back only by cleanup.
    expect(using(/\/(?:publish|retire)`/g).sort()).toEqual([
      "cleanup.ts /retire`",
      "supply.ts /publish`",
    ]);
    expect(using(/stop-polic|runtime-polic/g)).toEqual([]);
  });
});

/**
 * The real runtime-check.py with a fake `gcloud`. These tests are not a Python
 * file: tools/ci/check_test_coverage.py counts only ci.yml and ci-integ.yml.
 */
describe("runtime check", { timeout: 60_000 }, () => {
  const SHA = "a".repeat(40);
  const OTHER = "b".repeat(40);
  const LEAD = "SCHEDULED_BOOKING_MIN_LEAD_TIME_MINUTES";
  const NAMES = {
    api: "drts-dev-api",
    admin: "drts-dev-platform-admin-web",
    ops: "drts-dev-ops-console-web",
    partner: "drts-dev-partner-booking-web",
    tenant: "drts-dev-tenant-console-web",
  };
  type Service = ReturnType<typeof service>;
  const service = (
    name: string,
    {
      sha = SHA,
      revision = "00001",
      env = {},
    }: { sha?: string; revision?: string; env?: Record<string, string> } = {},
  ) => ({
    spec: {
      template: {
        spec: {
          containers: [
            {
              env: Object.entries({
                DRTS_CANDIDATE_SHA: sha,
                FAKE_SECRET: "fake-secret-value",
                ...env,
              }).map(([key, value]) => ({ name: key, value })),
            },
          ],
        },
      },
    },
    status: {
      latestReadyRevisionName: `${name}-${revision}`,
      latestCreatedRevisionName: `${name}-${revision}`,
      traffic: [
        { revisionName: `${name}-${revision}`, percent: 100 },
        { revisionName: `${name}-00000`, tag: "old" },
      ] as { revisionName: string; percent?: number; tag?: string }[],
      url: `https://${name}-fake-uc.a.run.app`,
    },
  });
  const deployed = (): Record<string, Service> => ({
    ...Object.fromEntries(
      Object.values(NAMES).map((name) => [name, service(name)]),
    ),
    [NAMES.api]: service(NAMES.api, { env: { [LEAD]: "1" } }),
  });

  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "noncore-runtime-"));
    mkdirSync(join(directory, "bin"));
    writeFileSync(
      join(directory, "bin/gcloud"),
      `#!/bin/sh
echo "$*" >> "${directory}/calls"
cat "${directory}/$4.json" 2>/dev/null || { echo fake-secret-value >&2; exit 1; }
`,
      { mode: 0o755 },
    );
  });
  afterEach(() => rmSync(directory, { recursive: true }));

  const check = (
    phase: "before" | "after",
    services: Record<string, unknown> = deployed(),
    env: Record<string, string> = {},
  ) => {
    for (const name of Object.values(NAMES)) {
      rmSync(join(directory, `${name}.json`), { force: true });
      if (services[name])
        writeFileSync(
          join(directory, `${name}.json`),
          JSON.stringify(services[name]),
        );
    }
    const result = spawnSync(
      "python3",
      ["-B", join(HARNESS, "runtime-check.py"), "--phase", phase],
      {
        cwd: directory,
        encoding: "utf8",
        timeout: 30_000,
        env: {
          PATH: `${join(directory, "bin")}:${process.env.PATH}`,
          EXPECTED_RUNTIME_SHA: SHA,
          DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
          DEV_GCP_REGION: "us-central1",
          GITHUB_OUTPUT: join(directory, "output"),
          ...env,
        },
      },
    );
    // A fixed reason, never a stack trace or service metadata.
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain("fake-secret-value");
    return { status: result.status, log: result.stdout.trim().split("\n") };
  };
  const saved = (phase: string) =>
    JSON.parse(
      readFileSync(
        join(
          directory,
          `.artifacts/shared-dev-noncore-journey/runtime-${phase}.json`,
        ),
        "utf8",
      ),
    );

  it("binds the five services this journey uses", () => {
    expect(check("before")).toEqual({
      status: 0,
      log: [`[noncore] runtime before matches ${SHA}`],
    });
    expect(Object.keys(saved("before"))).toEqual(Object.keys(NAMES));
    expect(saved("before").partner).toEqual({
      service: NAMES.partner,
      revision: `${NAMES.partner}-00001`,
      sha: SHA,
      origin: `https://${NAMES.partner}-fake-uc.a.run.app`,
    });
    expect(
      readFileSync(join(directory, "output"), "utf8").trim().split("\n"),
    ).toEqual([
      ...Object.entries(NAMES).map(
        ([role, name]) => `${role}_origin=https://${name}-fake-uc.a.run.app`,
      ),
      "lead_minutes=1",
    ]);
    // It only reads.
    expect(
      readFileSync(join(directory, "calls"), "utf8").trim().split("\n"),
    ).toEqual(
      Object.values(NAMES).map(
        (name) =>
          `run services describe ${name} --project=drts-dev-devcc-20260825 --region=us-central1 --format=json`,
      ),
    );
  });

  it("passes again when nothing changed", () => {
    check("before");
    expect(check("after").status).toBe(0);
    expect(saved("after")).toEqual(saved("before"));
  });

  it.each(Object.entries(NAMES))(
    "stops before the run when %s serves another version",
    (role, name) => {
      expect(
        check("before", {
          ...deployed(),
          [name]: service(name, { sha: OTHER }),
        }),
      ).toEqual({ status: 1, log: [`[noncore] ${role}: SHA_DIFFERS`] });
      expect(existsSync(join(directory, "output"))).toBe(false);
    },
  );

  it.each([
    [
      "another version",
      { sha: OTHER, revision: "00002" },
      ["[noncore] ops: SHA_DIFFERS", "[noncore] ops: CHANGED_DURING_RUN"],
    ],
    [
      "another revision of the same version",
      { revision: "00002" },
      ["[noncore] ops: CHANGED_DURING_RUN"],
    ],
  ])("records %s after the run and fails", (_name, change, log) => {
    check("before");
    expect(
      check("after", {
        ...deployed(),
        [NAMES.ops]: service(NAMES.ops, change),
      }),
    ).toEqual({ status: 1, log });
    expect(saved("after").ops.revision).toBe(`${NAMES.ops}-00002`);
  });

  it("needs the first snapshot after the run", () => {
    expect(check("after")).toEqual({
      status: 1,
      log: ["[noncore] run: BEFORE_SNAPSHOT_MISSING"],
    });
  });

  it("uses the API's default lead time and refuses a bad one", () => {
    check("before", { ...deployed(), [NAMES.api]: service(NAMES.api) });
    expect(readFileSync(join(directory, "output"), "utf8")).toContain(
      "lead_minutes=15\n",
    );
    expect(
      check("before", {
        ...deployed(),
        [NAMES.api]: service(NAMES.api, { env: { [LEAD]: "one" } }),
      }).log,
    ).toEqual(["[noncore] api: LEAD_TIME_INVALID"]);
  });

  const url = (address: string) => (value: Service) => {
    value.status.url = address;
  };
  it.each<[string, string, (value: Service) => unknown]>([
    [
      "ROLLOUT_NOT_STABLE",
      "a newer revision",
      (value) => (value.status.latestCreatedRevisionName = "newer"),
    ],
    [
      "TRAFFIC_ON_OTHER_REVISION",
      "split traffic",
      (value) =>
        (value.status.traffic = [
          { revisionName: value.status.latestReadyRevisionName, percent: 90 },
          { revisionName: "other", percent: 10 },
        ]),
    ],
    [
      "TRAFFIC_NOT_COMPLETE",
      "partial traffic",
      (value) => (value.status.traffic[0]!.percent = 90),
    ],
    [
      "TRAFFIC_NOT_COMPLETE",
      "no traffic",
      (value) => delete (value.status as Partial<Service["status"]>).traffic,
    ],
    ["ORIGIN_INVALID", "plain HTTP", url("http://api-fake.a.run.app")],
    ["ORIGIN_INVALID", "another host", url("https://api.example.test")],
    ["ORIGIN_INVALID", "a user name", url("https://user@api-fake.a.run.app")],
    ["ORIGIN_INVALID", "a port", url("https://api-fake.a.run.app:8443")],
    ["ORIGIN_INVALID", "a path", url("https://api-fake.a.run.app/path")],
    ["ORIGIN_INVALID", "a query", url("https://api-fake.a.run.app?x=1")],
  ])("reports %s for %s", (code, _name, change) => {
    const services = deployed();
    change(services[NAMES.api]!);
    expect(check("before", services)).toEqual({
      status: 1,
      log: [`[noncore] api: ${code}`],
    });
  });

  it("refuses a service it cannot read", () => {
    const services = deployed();
    delete services[NAMES.tenant];
    expect(check("before", services)).toEqual({
      status: 1,
      log: [`[noncore] ${NAMES.tenant}: METADATA_UNAVAILABLE`],
    });
  });

  it.each([
    ["EXPECTED_RUNTIME_SHA", "a".repeat(39), "FULL_RUNTIME_SHA_REQUIRED"],
    ["EXPECTED_RUNTIME_SHA", "", "FULL_RUNTIME_SHA_REQUIRED"],
    ["DEV_GCP_PROJECT_ID", "drts-prod", "FIXED_DEV_TARGET_REQUIRED"],
    ["DEV_GCP_REGION", "asia-east1", "FIXED_DEV_TARGET_REQUIRED"],
  ])("asks nothing with %s=%s", (name, value, code) => {
    expect(check("before", deployed(), { [name]: value })).toEqual({
      status: 1,
      log: [`[noncore] run: ${code}`],
    });
    expect(existsSync(join(directory, "calls"))).toBe(false);
  });
});
