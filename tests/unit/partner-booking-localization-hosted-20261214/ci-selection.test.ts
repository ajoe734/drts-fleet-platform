import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type {
  FullConfig,
  Suite,
  TestCase,
  TestError,
} from "@playwright/test/reporter";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { load } = createRequire(require.resolve("eslint/package.json"))(
  "js-yaml",
);
type Step = { run?: string; env?: Record<string, string>; if?: string };
type Job = { env: Record<string, string>; steps: Step[] };
const workflow = load(
  readFileSync(".github/workflows/ci-integ.yml", "utf8"),
) as {
  env: Record<string, string>;
  jobs: Record<string, Job>;
};
const job = workflow.jobs["ui-route-e2e"]!;
const configFile = "playwright.partner-booking-surfaces.config.ts";
const localization = "partner-booking-localization";
const step = job.steps.find((s) => s.run?.includes(configFile))!;
const loadSurfaces = async () =>
  (await import("../../../playwright.partner-booking-surfaces.config")).default;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

beforeEach(() => {
  for (const key of [
    "DRTS_DEV_PARTNER_BOOKING_BASE_URL",
    "DRTS_DEV_PARTNER_BOOKING_OUTAGE_BASE_URL",
    "PARTNER_BOOKING_BASE_URL",
    "PARTNER_BOOKING_SKIP_WEBSERVER",
    "PARTNER_BOOKING_ROUTE_REGISTRY",
    "ROUTE_SUITE_API_PORT",
  ]) {
    vi.stubEnv(key, undefined);
  }
  for (const [key, value] of Object.entries({
    ...workflow.env,
    ...job.env,
    ...step.env,
  })) {
    vi.stubEnv(key, String(value));
  }
});

describe("ui-route-e2e partner booking", () => {
  it("collects the partner smoke and both surface projects at the hosted entry", async () => {
    expect(step.if).toBeUndefined();
    const commands = job.steps.flatMap((s) => s.run?.split("\n") ?? []);
    expect(
      commands.filter((line) =>
        /partner-booking-surfaces|tenant-localization/.test(line),
      ),
    ).toEqual([`pnpm exec playwright test -c ${configFile}`]);

    // Playwright's collection API loads the real specs and applies project
    // filters. It never calls global setup, webServer or a test body.
    const playwright = createRequire(require.resolve("@playwright/test"));
    const { TestRunner } = playwright("playwright/lib/runner/testRunner");
    const { resolveConfigLocation } = playwright(
      "playwright/lib/common/configLoader",
    );
    const runner = new TestRunner(resolveConfigLocation(configFile), {});
    const errors: TestError[] = [];
    const tests: TestCase[] = [];
    const result = await runner.listTests(
      {
        onBegin(_config: FullConfig, suite: Suite) {
          tests.push(...suite.allTests());
        },
        onError(error: TestError) {
          errors.push(error);
        },
      },
      {},
    );
    expect(errors).toEqual([]);
    expect(result.status).toBe("passed");
    const project = (name: string) =>
      tests.filter((test) => test.parent.project()?.name === name);
    const smoke = project(localization);
    expect(smoke).toHaveLength(6);
    for (const test of smoke) {
      expect(test.parent.project()?.use.baseURL).toBe("http://127.0.0.1:3307");
      expect(path.basename(test.location.file)).toBe(
        "tenant-localization.spec.ts",
      );
      expect(test.titlePath()).toContain("partner booking localization smoke");
      expect(test.expectedStatus).toBe("passed");
    }
    const titles = smoke.map((test) => test.title);
    expect(titles).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^zh routes /),
        expect.stringMatching(/^en locale /),
        expect.stringMatching(/^en embed /),
        expect.stringMatching(
          /^en (program site landing .*card|card landing )/,
        ),
        expect.stringMatching(
          /^en insurance (blocked state|insurance_policy) /,
        ),
        expect.stringMatching(/^en travel review /),
      ]),
    );
    // #3873 adds public branding coverage alongside the new guidance cases.
    const surfaceCount = titles.some((title) =>
      title.startsWith("en card landing "),
    )
      ? 9
      : 8;
    for (const name of ["healthy", "outage"]) {
      const files = project(name).map((test) =>
        path.basename(test.location.file),
      );
      expect(
        files.filter((file) => file === "partner-booking-surfaces.spec.ts"),
      ).toHaveLength(surfaceCount);
      expect(
        files.filter((file) => file === "partner-map-booking-ui.spec.ts"),
      ).toHaveLength(5);
    }
  }, 30_000);

  it("uses the seeded route API for localization and preserves both map sites", async () => {
    expect(new URL(job.env.DATABASE_URL!)).toMatchObject({
      hostname: "localhost",
      pathname: "/drts_route_suite",
    });
    const setup = job.steps.map((s) => s.run).join("\n");
    expect(setup).toMatch(
      /pnpm --filter @drts\/api build.*CREATE DATABASE drts_route_suite;.*pnpm db:migrate\npnpm db:seed.*playwright\.partner-booking-surfaces/s,
    );
    vi.stubEnv("ROUTE_SUITE_API_PORT", "3611");
    const { default: routes } =
      await import("../../../playwright.deterministic-route-suite.config");
    const config = await loadSurfaces();
    expect(config.projects?.map((p) => [p.name, p.use?.baseURL])).toEqual([
      ["healthy", "http://127.0.0.1:3007"],
      ["outage", "http://127.0.0.1:3008"],
      [localization, "http://127.0.0.1:3307"],
    ]);
    const servers = [config.webServer].flat();
    const api = [routes.webServer].flat()[0];
    expect(api).toMatchObject({
      url: "http://127.0.0.1:3611/health",
      command: expect.stringMatching(
        /API_PORT=3611 AUTH_MODE=test .*pnpm --filter @drts\/api start$/,
      ),
      reuseExistingServer: false,
    });
    expect(servers).toContainEqual(api);
    const command = (port: number) =>
      servers.find((s) => s?.url === `http://127.0.0.1:${port}`)?.command;
    expect(command(3007)).toContain("DRTS_API_URL=http://127.0.0.1:3901 ");
    expect(command(3008)).toContain(
      "DRTS_API_URL=http://127.0.0.1:3901/outage ",
    );
    expect(command(3307)).toContain("DRTS_API_URL=http://127.0.0.1:3611 ");
    expect(command(3307)).toContain("DRTS_NEXT_DIST_DIR=.next-registry ");
    expect(command(3307)).not.toContain("next dev");
    // NEXT_PUBLIC_API_URL is inlined by the build, so it must be exported first.
    expect(command(3307)).toMatch(
      /export .*NEXT_PUBLIC_API_URL=\/control-plane-proxy .*&& pnpm exec next build --webpack && pnpm exec next start --hostname 127\.0\.0\.1 --port 3307$/,
    );
  });

  it("keeps localization off the default mock", async () => {
    vi.stubEnv("PARTNER_BOOKING_ROUTE_REGISTRY", undefined);
    const config = await loadSurfaces();
    expect(config.projects?.map((p) => p.name)).toEqual(["healthy", "outage"]);
    expect(config.webServer).toHaveLength(3);
  });

  it.each([
    ["PARTNER_BOOKING_SKIP_WEBSERVER", "1", "http://127.0.0.1:3007"],
    [
      "PARTNER_BOOKING_BASE_URL",
      "https://partner.example",
      "https://partner.example",
    ],
  ])(
    "preserves prepared sites via %s outside the isolated run",
    async (key, value, baseURL) => {
      vi.stubEnv(key, value);
      await expect(loadSurfaces()).rejects.toThrow("requires local servers");
      vi.resetModules();
      vi.stubEnv("PARTNER_BOOKING_ROUTE_REGISTRY", undefined);
      const config = await loadSurfaces();
      expect(config.webServer).toBeUndefined();
      expect(
        config.projects?.find((p) => p.name === localization)?.use?.baseURL,
      ).toBe(baseURL);
    },
  );

  it.each([
    undefined,
    "postgresql://shared.example/drts_route_suite",
    "postgresql://localhost/other",
  ])("rejects a missing or unrelated route database (%s)", async (database) => {
    vi.stubEnv("DATABASE_URL", database);
    await expect(loadSurfaces()).rejects.toThrow("seeded route database");
  });

  it("rejects skipped or missing localization results without counting map skips", async () => {
    const { reporter } = await loadSurfaces();
    const report =
      Array.isArray(reporter) && reporter.find(([name]) => name === "json");
    expect(report).toBeTruthy();
    const check = job.steps.find((s) => s.run?.includes("jq -e"))!;
    expect(check.if).toBeUndefined();
    const [, filter, outputFile] = check.run!.match(
      /^jq -e '([^']+)' (\S+)\s*$/,
    )!;
    expect(report).toEqual(["json", { outputFile }]);
    const checkResults = (statuses: string[], projectName = localization) => {
      const specs = statuses.map((status, i) => ({
        title: `smoke ${i}`,
        tests: [{ projectName, results: [{ status }] }],
      }));
      const suites = [
        { title: "partner booking localization smoke", specs },
        {
          title: "partner map booking UI",
          specs: [
            {
              title: "map",
              tests: [
                { projectName: "outage", results: [{ status: "skipped" }] },
              ],
            },
          ],
        },
      ];
      return spawnSync("jq", ["-e", filter!], {
        input: JSON.stringify({ suites: [{ suites }] }),
        timeout: 5_000,
      }).status;
    };
    const passed = Array<string>(6).fill("passed");
    expect(checkResults(passed)).toBe(0);
    expect(checkResults(passed, "healthy")).toBe(1);
    expect(checkResults(passed.slice(1))).toBe(1);
    expect(checkResults([...passed.slice(1), "skipped"])).toBe(1);
    expect(checkResults([...passed.slice(1), "failed"])).toBe(1);
  });
});
