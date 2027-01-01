import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import {
  defineConfig,
  type Page,
  type PlaywrightTestConfig,
  type TestInfo,
} from "@playwright/test";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordOrderEvidence } from "../e2e/pax-review-shared-order/evidence";

const REPO_ROOT = resolve(__dirname, "../..");
const ADDITIONAL_CONFIG_PATH =
  "playwright.pax-review-additional-branches.config.ts";
const ADDITIONAL_SPEC_PATH = "tests/e2e/pax-review-additional-branches.spec.ts";

// Run 51982401430 / job 160779233476 (commit 84ef2d6ccd39, artifact 17934183565).
// Exact timestamps from .local/release-continuation-20261226/passenger/run-51982401430-additional-timings.json.
const RUN_51982401430_START_MS = Date.parse("2026-12-26T20:31:38.2039772Z");
const RUN_51982401430_G_CANCEL_ENTRY_MS =
  Date.parse("2026-12-26T20:42:47.5999595Z") +
  36_457 -
  RUN_51982401430_START_MS; // 705_853 ms
const RUN_51982401430_G_TIMEOUT_AT_MS =
  Date.parse("2026-12-26T20:43:38.2437949Z") - RUN_51982401430_START_MS; // 720_040 ms
const ORDER_G_ID = "15867c79-5d50-44ad-a412-4b966945ea4a";
const MIN_CANCEL_AND_READBACK_RESERVE_MS = 150_000;
const MAX_BOUNDED_SHARED_TIMEOUT_MS = 1_200_000;
const ISOLATED_DEFAULT_TIMEOUT_MS = 720_000;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

// Read from the worktree by default, or from an older commit via git-show so
// the exact same regression probe proves the old SHA fails without resetting.
function readSource(relativePath: string): string {
  const ref = process.env.PAX_ADDITIONAL_BRANCHES_SOURCE_REF;
  if (ref) {
    return execFileSync("git", ["show", `${ref}:${relativePath}`], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
  }
  return readFileSync(resolve(REPO_ROOT, relativePath), "utf8");
}

async function loadBaseSharedOrderConfig(
  sharedDevValue: string | undefined,
): Promise<PlaywrightTestConfig> {
  vi.resetModules();
  vi.stubEnv("GITHUB_ACTIONS", "true");
  vi.stubEnv("PAX_REVIEW_SHARED_DEV_SMOKE", sharedDevValue ?? "");
  const mod = await import("../../playwright.pax-review-shared-order.config");
  return mod.default;
}

async function loadAdditionalConfig(
  sharedDevValue: string | undefined,
): Promise<PlaywrightTestConfig> {
  const base = await loadBaseSharedOrderConfig(sharedDevValue);
  const source = readSource(ADDITIONAL_CONFIG_PATH);
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const env: Record<string, string | undefined> = {
    GITHUB_ACTIONS: "true",
    ...(sharedDevValue !== undefined
      ? { PAX_REVIEW_SHARED_DEV_SMOKE: sharedDevValue }
      : {}),
  };
  const exportsObj: { default?: PlaywrightTestConfig } = {};
  const moduleObj = { exports: exportsObj };
  runInNewContext(
    compiled,
    {
      exports: exportsObj,
      module: moduleObj,
      process: { env },
      require: (id: string) => {
        if (id === "@playwright/test") return { defineConfig };
        if (id === "./playwright.pax-review-shared-order.config") {
          return { default: base, __esModule: true };
        }
        throw new Error(`Unexpected config import: ${id}`);
      },
    },
    { timeout: 1000 },
  );
  if (!moduleObj.exports.default) {
    throw new Error("Additional branches config did not export default");
  }
  return moduleObj.exports.default;
}

async function evaluateAdditionalSpecTimeout(sharedDev: boolean): Promise<{
  effectiveTimeoutMs: number;
  setTimeoutCalls: number[];
}> {
  const source = readSource(ADDITIONAL_SPEC_PATH);
  const parsed = ts.createSourceFile(
    ADDITIONAL_SPEC_PATH,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const script = ts.createPrinter().printFile(
    ts.factory.updateSourceFile(
      parsed,
      parsed.statements.filter(
        (statement) => !ts.isImportDeclaration(statement),
      ),
    ),
  );
  const compiled = ts.transpileModule(script, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  let effectiveTimeoutMs = ISOLATED_DEFAULT_TIMEOUT_MS;
  const setTimeoutCalls: number[] = [];
  const cases: Array<{
    name: string;
    execute: (...args: unknown[]) => Promise<unknown>;
  }> = [];
  const hooks: Array<(...args: unknown[]) => Promise<unknown>> = [];
  const register = Object.assign(
    (name: string, execute: (...args: unknown[]) => Promise<unknown>) =>
      cases.push({ name, execute }),
    {
      beforeEach: (hook: (...args: unknown[]) => Promise<unknown>) =>
        hooks.push(hook),
    },
  );
  runInNewContext(
    compiled,
    {
      exports: {},
      sharedDev,
      process: {
        env: {
          PAX_REVIEW_DRIVER_ORIGIN: "https://driver.example",
          PAX_REVIEW_PASSENGER_ID_TOKEN: "fixture-passenger-token",
        },
      },
      test: register,
      createJourneyProgress: () => ({
        step: async (_name: string, operation: () => Promise<unknown>) =>
          operation(),
        response: () => undefined,
      }),
      trackInterruptedRehearsal: () => async () => undefined,
    },
    { timeout: 1000 },
  );

  expect(cases).toHaveLength(1);
  const boundary = new Error("Stop before browser I/O");
  const info = {
    title: cases[0]!.name,
    outputPath: () => "unused-no-file-written",
    setTimeout: (value: number) => {
      effectiveTimeoutMs = value;
      setTimeoutCalls.push(value);
    },
  };
  for (const hook of hooks) {
    await hook({}, info);
  }
  await expect(
    cases[0]!.execute(
      {
        browser: {
          newContext: async () => {
            throw boundary;
          },
        },
      },
      info,
    ),
  ).rejects.toBe(boundary);

  return { effectiveTimeoutMs, setTimeoutCalls };
}

function createDeadlineBoundFixture(
  budgetMs: number,
  initialElapsedMs: number,
  recordStatus = 200,
) {
  let elapsedMs = initialElapsedMs;
  const requests: string[] = [];
  const attachments: string[] = [];

  const checkDeadline = (operation: string) => {
    if (elapsedMs >= budgetMs) {
      throw new Error(`${operation}: Request context disposed`);
    }
  };

  const makePage = () =>
    ({
      request: {
        get: vi.fn(async (url: string) => {
          checkDeadline("apiRequestContext.get");
          requests.push(url);
          elapsedMs += 3_000;
          return {
            ok: () => recordStatus >= 200 && recordStatus < 300,
            status: () => recordStatus,
            json: async () => ({
              data: {
                ride: {
                  order: {
                    order_id: ORDER_G_ID,
                    requested_pickup_at: "2026-12-26T20:42:00.000Z",
                  },
                  payment: null,
                  rating: null,
                },
                charge: null,
                trip: null,
                consent: null,
              },
            }),
          };
        }),
      },
      screenshot: vi.fn(async () => {
        checkDeadline("page.screenshot");
        elapsedMs += 3_000;
        return Buffer.from("synthetic-png");
      }),
    }) as unknown as Page;

  const info = {
    attach: vi.fn(async (name: string) => {
      attachments.push(name);
    }),
  } as unknown as TestInfo;

  return {
    pax: makePage(),
    ops: makePage(),
    info,
    requests,
    attachments,
    getElapsedMs: () => elapsedMs,
  };
}

describe("pax-review-additional-branches bounded shared-dev budget", () => {
  it("reserves a bounded cancellation and readback budget only in shared-dev mode at run 51982401430 timings", async () => {
    expect(RUN_51982401430_G_CANCEL_ENTRY_MS).toBe(705_853);
    expect(RUN_51982401430_G_TIMEOUT_AT_MS).toBe(720_040);

    const config = await loadAdditionalConfig("true");
    const spec = await evaluateAdditionalSpecTimeout(true);

    expect(config.timeout).toBe(1_080_000);
    expect(spec.setTimeoutCalls).toEqual([1_080_000]);
    expect(spec.effectiveTimeoutMs).toBe(config.timeout);
    expect(config.timeout!).toBeGreaterThan(ISOLATED_DEFAULT_TIMEOUT_MS);
    expect(config.timeout!).toBeLessThanOrEqual(MAX_BOUNDED_SHARED_TIMEOUT_MS);

    expect(
      config.timeout! - RUN_51982401430_G_CANCEL_ENTRY_MS,
    ).toBeGreaterThanOrEqual(MIN_CANCEL_AND_READBACK_RESERVE_MS);
    expect(
      config.timeout! - RUN_51982401430_G_TIMEOUT_AT_MS,
    ).toBeGreaterThanOrEqual(MIN_CANCEL_AND_READBACK_RESERVE_MS);

    expect(config.expect?.timeout).toBe(30_000);
    expect(config.webServer).toEqual([]);
    expect(config.testMatch).toEqual(
      /pax-review-additional-branches\.spec\.ts/,
    );
  });

  it("lets real recordOrderEvidence complete order G readback at 720,040ms under the shared-dev budget", async () => {
    const config = await loadAdditionalConfig("true");
    const spec = await evaluateAdditionalSpecTimeout(true);
    const budgetMs = Math.min(config.timeout!, spec.effectiveTimeoutMs);

    vi.stubEnv("PAX_REVIEW_SHARED_DEV_SMOKE", "true");
    vi.stubEnv("PAX_REVIEW_PASSENGER_ORIGIN", "https://passenger.example");

    // Start at G cancel entry (705,853ms) and advance 14,187ms for cancel POST
    // 201 + Passenger UI + Ops readback, arriving at evidence.ts:19 at 720,040ms.
    const elapsedAtRecordReadback = RUN_51982401430_G_CANCEL_ENTRY_MS + 14_187;
    expect(elapsedAtRecordReadback).toBe(RUN_51982401430_G_TIMEOUT_AT_MS);

    const fixture = createDeadlineBoundFixture(
      budgetMs,
      elapsedAtRecordReadback,
    );
    const rows = await recordOrderEvidence(
      ORDER_G_ID,
      "G-rejected-redispatched-then-cancelled",
      { pax: fixture.pax, ops: fixture.ops },
      fixture.info,
    );

    expect(fixture.requests).toEqual([
      `https://passenger.example/api/passenger-app/review-demo/rides/${ORDER_G_ID}/record`,
    ]);
    expect(fixture.attachments).toEqual([
      "G-rejected-redispatched-then-cancelled-shared-dev-owned-API-facts",
      "G-rejected-redispatched-then-cancelled-pax",
      "G-rejected-redispatched-then-cancelled-ops",
    ]);
    expect(rows).toEqual([
      expect.objectContaining({
        order_id: ORDER_G_ID,
        payment_id: undefined,
        rating_id: undefined,
      }),
    ]);
    expect(fixture.getElapsedMs()).toBeLessThan(budgetMs);
  });

  it("fails closed when the bounded shared-dev budget is exceeded or record readback returns HTTP 500", async () => {
    const config = await loadAdditionalConfig("true");
    const budgetMs = config.timeout!;

    vi.stubEnv("PAX_REVIEW_SHARED_DEV_SMOKE", "true");
    vi.stubEnv("PAX_REVIEW_PASSENGER_ORIGIN", "https://passenger.example");

    const expired = createDeadlineBoundFixture(budgetMs, budgetMs);
    await expect(
      recordOrderEvidence(
        ORDER_G_ID,
        "G-rejected-redispatched-then-cancelled",
        { pax: expired.pax, ops: expired.ops },
        expired.info,
      ),
    ).rejects.toThrow("Request context disposed");
    expect(expired.attachments).toEqual([]);

    const serverError = createDeadlineBoundFixture(
      budgetMs,
      RUN_51982401430_G_CANCEL_ENTRY_MS,
      500,
    );
    await expect(
      recordOrderEvidence(
        ORDER_G_ID,
        "G-rejected-redispatched-then-cancelled",
        { pax: serverError.pax, ops: serverError.ops },
        serverError.info,
      ),
    ).rejects.toThrow("Shared-dev owned record failed: 500");
    expect(serverError.attachments).toEqual([]);
  });

  it.each([undefined, "false"])(
    "preserves the 720s isolated default when PAX_REVIEW_SHARED_DEV_SMOKE=%s",
    async (mode) => {
      const config = await loadAdditionalConfig(mode);
      const spec = await evaluateAdditionalSpecTimeout(false);

      expect(config.timeout).toBe(ISOLATED_DEFAULT_TIMEOUT_MS);
      expect(spec.effectiveTimeoutMs).toBe(ISOLATED_DEFAULT_TIMEOUT_MS);
      expect(spec.setTimeoutCalls).toEqual([]);
      expect(config.expect?.timeout).toBe(30_000);
      expect(Array.isArray(config.webServer)).toBe(true);
      expect((config.webServer as unknown[]).length).toBe(6);
    },
  );

  it("leaves other Playwright suite timeouts unchanged", async () => {
    for (const mode of ["false", "true"]) {
      vi.resetModules();
      vi.stubEnv("GITHUB_ACTIONS", "true");
      vi.stubEnv("PAX_REVIEW_SHARED_DEV_SMOKE", mode);
      const sharedOrder = (
        await import("../../playwright.pax-review-shared-order.config")
      ).default;
      expect(sharedOrder.timeout).toBe(720_000);
      expect(sharedOrder.expect?.timeout).toBe(30_000);

      vi.resetModules();
      vi.stubEnv("GITHUB_ACTIONS", "true");
      vi.stubEnv("PAX_REVIEW_SHARED_DEV_SMOKE", mode);
      const bureau = (
        await import("../../playwright.pax-bureau-acceptance.config")
      ).default;
      expect(bureau.timeout).toBe(300_000);
    }

    vi.resetModules();
    vi.stubEnv("GITHUB_ACTIONS", "true");
    vi.stubEnv("PAX_REVIEW_SHARED_DEV_SMOKE", "false");
    const noncore = (
      await import("../../playwright.pax-review-noncore-shared-order.config")
    ).default;
    expect(noncore.timeout).toBe(720_000);

    vi.resetModules();
    vi.stubEnv("GITHUB_ACTIONS", "true");
    vi.stubEnv("PAX_REVIEW_SHARED_DEV_SMOKE", "false");
    const airport = (
      await import("../../playwright.pax-review-airport-shared-order.config")
    ).default;
    expect(airport.timeout).toBe(720_000);
  });

  it("retains all five branches, the literal test title, and interrupted finalization", () => {
    const source = readSource(ADDITIONAL_SPEC_PATH);
    const ast = ts.createSourceFile(
      ADDITIONAL_SPEC_PATH,
      source,
      ts.ScriptTarget.Latest,
      true,
    );
    const calls = new Set<string>();
    let literalTestTitle = "";
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const exprText = node.expression.getText(ast);
        calls.add(exprText);
        if (
          exprText === "test" &&
          node.arguments[0] &&
          ts.isStringLiteral(node.arguments[0])
        ) {
          literalTestTitle = node.arguments[0].text;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);

    expect(literalTestTitle.startsWith("additional real orders")).toBe(true);
    for (const requiredCall of [
      "arrivedCancellationJourney",
      "standardAddressJourney",
      "ownedRejectionJourney",
      "trackInterruptedRehearsal",
      "finalizeInterruptedOrders",
    ]) {
      expect(calls.has(requiredCall), `Missing ${requiredCall}`).toBe(true);
    }
  });
});
