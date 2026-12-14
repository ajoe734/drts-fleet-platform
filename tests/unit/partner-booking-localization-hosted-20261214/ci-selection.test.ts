import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { FullConfig, Suite, TestError } from "@playwright/test/reporter";
import { afterEach, describe, expect, it, vi } from "vitest";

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

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

function useRouteEnvironment() {
  for (const key of [
    "DRTS_DEV_PARTNER_BOOKING_BASE_URL",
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
}

describe("ui-route-e2e partner booking", () => {
  it("collects the partner smoke and both surface projects at the hosted entry", async () => {
    useRouteEnvironment();
    expect(step.if).toBeUndefined();
    const commands = job.steps.flatMap((s) => s.run?.split("\n") ?? []);
    expect(commands.filter((line) => line.includes(configFile))).toEqual([
      `pnpm exec playwright test -c ${configFile}`,
    ]);

    // Playwright's collection API loads the real specs and applies project
    // filters. It never calls global setup, webServer or a test body.
    const playwright = createRequire(require.resolve("@playwright/test"));
    const { TestRunner } = playwright("playwright/lib/runner/testRunner");
    const { resolveConfigLocation } = playwright(
      "playwright/lib/common/configLoader",
    );
    const runner = new TestRunner(resolveConfigLocation(configFile), {});
    const errors: TestError[] = [];
    const tests: ReturnType<Suite["allTests"]> = [];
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
      expect(path.basename(test.location.file)).toBe(
        "tenant-localization.spec.ts",
      );
      expect(test.titlePath()).toContain("partner booking localization smoke");
      expect(test.expectedStatus).toBe("passed");
    }
    const titles = smoke.map((test) => test.title);
    expect(titles).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^en .*card/),
        expect.stringMatching(/^en insurance /),
        expect.stringMatching(/^en travel /),
      ]),
    );
    for (const name of ["healthy", "outage"]) {
      const files = project(name).map((test) =>
        path.basename(test.location.file),
      );
      expect(
        files.filter((file) => file === "partner-booking-surfaces.spec.ts")
          .length,
      ).toBeGreaterThanOrEqual(8);
      expect(
        files.filter((file) => file === "partner-map-booking-ui.spec.ts"),
      ).toHaveLength(5);
    }
  }, 30_000);
});
