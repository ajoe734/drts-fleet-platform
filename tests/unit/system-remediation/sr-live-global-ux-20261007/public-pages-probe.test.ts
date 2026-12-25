import {
  expect as playwrightExpect,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as browserChecks from "../../../e2e/system-remediation/sr-live-global-ux-20261007/browser-checks";
import type { Recipe } from "../../../e2e/system-remediation/sr-live-global-ux-20261007/model";
import {
  fenceContext,
  probeCases,
  runBatch,
  runChecks,
  sanitize,
  targets,
  type CaseRecord,
  type VersionRow,
} from "../../../e2e/system-remediation/sr-live-global-ux-20261007/public-pages-probe";

// Offline only. The same write fence is also proved in real Chromium against a
// local server by `public-pages-probe.ts fence-check`, which every live run
// repeats before it opens shared dev.
vi.mock(
  "../../../e2e/system-remediation/sr-live-global-ux-20261007/browser-checks",
  () => ({
    keyboardSteps: vi.fn(),
    measurePage: vi.fn(),
    measureKeyboard: vi.fn(),
    measureContrast: vi.fn(),
  }),
);
const checks = vi.mocked(browserChecks);

const sha = "a".repeat(40);
const otherSha = "b".repeat(40);
const apps = ["api", ...new Set(targets.map((target) => target.app))];
const versions = (value: string | null = sha): VersionRow[] =>
  apps.map((app) => ({ app, status: 200, sha: value }));
const passed = { status: "passed" } as const;
const recordFor = (
  c: (typeof probeCases)[number],
  change: Partial<CaseRecord> = {},
): CaseRecord => ({
  caseId: c.caseId,
  app: c.target.app,
  route: c.target.route,
  locale: c.locale,
  width: c.width,
  ready: true,
  error: null,
  httpStatus: 200,
  finalPath: c.target.finalPath,
  headerSha: sha,
  otherShas: [],
  checks: {
    state: c.target.recipeKey ? passed : { status: "n/a" },
    page: passed,
    keyboard: passed,
    contrast: passed,
  },
  facts: null,
  translationSourceError: null,
  consoleErrors: 0,
  consoleSamples: [],
  networkErrors: [],
  staleResponses: 0,
  blockedWrites: 0,
  observedAt: "2026-12-25T00:00:00.000Z",
  ...change,
});
const target = "tenant-login__en-US__390";
// Runs the whole batch; only the named case and the read-backs differ.
function batchWith(
  change: Partial<CaseRecord>,
  readings: VersionRow[][] = [versions(), versions()],
) {
  const probe = vi.fn(async (c: (typeof probeCases)[number]) =>
    recordFor(c, c.caseId === target ? change : {}),
  );
  const readVersions = vi.fn(async () => readings.shift()!);
  return {
    probe,
    result: runBatch({ expectedSha: sha, readVersions, probe }),
  };
}

describe("public page cases", () => {
  it("covers the same 15 routes, 2 locales and 3 widths as 2026-12-23", () => {
    expect(targets.map(({ app, route }) => `${app}${route}`).sort()).toEqual([
      "agency-portal-web/invite",
      "agency-portal-web/login",
      "agency-portal-web/login?error=AUTH_STATE_MISMATCH",
      "enterprise-dispatch-web/approval-pending",
      "enterprise-dispatch-web/approval-rejected",
      "enterprise-dispatch-web/auth-required",
      "enterprise-dispatch-web/degraded",
      "enterprise-dispatch-web/no-supply",
      "enterprise-dispatch-web/quota-blocked",
      "enterprise-dispatch-web/suspended",
      "fleet-partner-portal-web/login",
      "passenger-app-web/",
      "passenger-app-web/login",
      "referral-embed-web/embed/yuhe-residence",
      "tenant-console-web/login",
    ]);
    expect(probeCases).toHaveLength(90);
    expect(new Set(probeCases.map((c) => c.caseId)).size).toBe(90);
    for (const { id } of targets)
      expect(
        probeCases
          .filter((c) => c.target.id === id)
          .map((c) => `${c.locale} ${c.width}`),
      ).toEqual([
        "zh-TW 390",
        "zh-TW 768",
        "zh-TW 1440",
        "en-US 390",
        "en-US 768",
        "en-US 1440",
      ]);
    expect(targets.filter((t) => t.recipeKey)).toHaveLength(10);
  });
});

describe("write fence", () => {
  const origin = "https://page.example";
  async function fence() {
    const context = { route: vi.fn(), routeWebSocket: vi.fn() };
    const blocked = await fenceContext(
      context as unknown as BrowserContext,
      origin,
    );
    expect(context.route.mock.calls[0]![0]).toBe("**/*");
    const send = async (method: string, url: string, navigation = false) => {
      const route = {
        request: () => ({
          method: () => method,
          url: () => url,
          isNavigationRequest: () => navigation,
        }),
        abort: vi.fn(async () => "aborted"),
        continue: vi.fn(async () => "sent"),
      };
      return (await context.route.mock.calls[0]![1](route)) as string;
    };
    return { blocked, context, send };
  }

  it("stops and counts every write to any origin", async () => {
    const { blocked, send } = await fence();
    const writes = ["POST", "PUT", "PATCH", "DELETE", "post", "PROPFIND"];
    for (const method of writes) {
      expect(await send(method, `${origin}/api/x`)).toBe("aborted");
      expect(await send(method, "https://other.example/x")).toBe("aborted");
    }
    expect(await send("POST", `${origin}/login`, true)).toBe("aborted");
    expect(blocked.writes).toBe(writes.length * 2 + 1);
  });

  it("lets reads through uncounted and keeps navigation on the page's origin", async () => {
    const { blocked, send } = await fence();
    for (const method of ["GET", "HEAD", "OPTIONS"])
      expect(await send(method, "https://fonts.example/a.css")).toBe("sent");
    expect(await send("GET", `${origin}/login`, true)).toBe("sent");
    expect(await send("GET", "https://accounts.example/", true)).toBe(
      "aborted",
    );
    expect(blocked.writes).toBe(0);
  });

  it("closes and counts a WebSocket without connecting it", async () => {
    const { blocked, context } = await fence();
    const [pattern, handler] = context.routeWebSocket.mock.calls[0]!;
    expect(pattern.test("wss://any.example/socket")).toBe(true);
    const socket = { close: vi.fn(), connectToServer: vi.fn() };
    await handler(socket);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(socket.connectToServer).not.toHaveBeenCalled();
    expect(blocked.writes).toBe(1);
  });
});

describe("batch verdict", () => {
  it("counts a complete batch and keeps failed checks as results", async () => {
    const { probe, result } = batchWith({
      checks: {
        state: { status: "n/a" },
        page: passed,
        keyboard: { status: "failed" },
        contrast: passed,
      },
      consoleErrors: 2,
      staleResponses: 1,
      blockedWrites: 3,
    });
    const batch = await result;
    expect(batch).toMatchObject({ status: "complete", reasons: [] });
    expect(batch.totals).toEqual({
      cases: 90,
      ready: 90,
      state: 60,
      stateApplicable: 60,
      page: 90,
      keyboard: 89,
      contrast: 90,
      console: 89,
      stale: 89,
      blockedWrites: 89,
    });
    // A failed check is never rerun.
    expect(probe).toHaveBeenCalledTimes(90);
    expect(batch.records.map((r) => r.caseId)).toEqual(
      probeCases.map((c) => c.caseId),
    );
  });

  it.each<[string, Partial<CaseRecord>, string]>([
    ["page is not ready", { ready: false }, `page-not-ready: ${target}`],
    [
      "document carries no version",
      { headerSha: null },
      `version-unproven: ${target}`,
    ],
    [
      "checks did not run",
      {
        checks: {
          state: { status: "n/a" },
          page: passed,
          keyboard: { status: "not-run" },
          contrast: passed,
        },
      },
      `checks-not-run: ${target}`,
    ],
    [
      "case is missing, and another ran twice",
      { caseId: "tenant-login__en-US__768" },
      `case-missing: ${target}`,
    ],
    [
      "case is unknown",
      { caseId: "someone-else" },
      "case-duplicated-or-unknown",
    ],
  ])("has no totals when one %s", async (_name, change, reason) => {
    const batch = await batchWith(change).result;
    expect(batch.status).toBe("incomplete");
    expect(batch.reasons).toContain(reason);
    expect(batch.totals).toBeNull();
    expect(batch.firstPassTotals).toBeNull();
  });

  it("opens no page when any service starts on another version", async () => {
    const before = versions();
    before[3]!.sha = otherSha;
    const { probe, result } = batchWith({}, [before, versions()]);
    const batch = await result;
    expect(probe).not.toHaveBeenCalled();
    expect(batch).toMatchObject({ status: "incomplete", totals: null });
    expect(batch.reasons).toContain(`version-before: ${apps[3]}`);
  });

  it("is incomplete when a service is absent from the first read-back", async () => {
    const batch = await batchWith({}, [versions().slice(1), versions()]).result;
    expect(batch).toMatchObject({ status: "incomplete", totals: null });
    expect(batch.reasons).toContain("version-before: api");
  });

  it.each<[string, Partial<CaseRecord>, string | null]>([
    ["the closing read-back", {}, otherSha],
    ["the closing read-back losing its version", {}, null],
    ["one page's own responses", { otherShas: [otherSha] }, sha],
  ])(
    "voids the batch on a release seen in %s",
    async (_name, change, after) => {
      const batch = await batchWith(change, [versions(), versions(after)])
        .result;
      expect(batch).toMatchObject({ status: "void", totals: null });
      expect(batch.records).toHaveLength(90);
    },
  );

  it("reruns a transport failure once and keeps the first result", async () => {
    const attempts: CaseRecord[] = [];
    const batch = await runBatch({
      expectedSha: sha,
      readVersions: async () => versions(),
      probe: async (c) => {
        if (c.caseId !== target) return recordFor(c);
        attempts.push(
          recordFor(c, {
            networkErrors: ["net::ERR_NETWORK_CHANGED"],
            ...(attempts.length ? {} : { ready: false, consoleErrors: 4 }),
          }),
        );
        return attempts.at(-1)!;
      },
    });
    expect(attempts).toHaveLength(2);
    expect(batch.networkRetries).toEqual([attempts[0]]);
    expect(batch.totals).toMatchObject({ ready: 90, console: 90 });
    expect(batch.firstPassTotals).toMatchObject({ ready: 89, console: 89 });
  });
});

describe("measurement", () => {
  beforeEach(() => vi.resetAllMocks());
  const tab = (value: unknown = null) =>
    ({ evaluate: vi.fn(async () => value) }) as unknown as Page;
  const failedExpectation = () => playwrightExpect(1).toBe(2);

  it("takes every verdict from browser-checks.ts, in the harness order", async () => {
    checks.measurePage.mockResolvedValue({ overflow: 0 } as never);
    checks.measureKeyboard.mockResolvedValue([{}, {}] as never);
    checks.measureContrast.mockResolvedValue({ minimum: 7 } as never);
    expect(await runChecks(tab(), "en-US", ["a.b"], undefined)).toEqual({
      state: { status: "n/a" },
      page: { status: "passed", measured: { overflow: 0 } },
      keyboard: { status: "passed", measured: { tabStops: 2 } },
      contrast: { status: "passed", measured: { minimum: 7 } },
    });
    expect(checks.measurePage.mock.calls[0]!.slice(1)).toEqual([
      "en-US",
      ["a.b"],
    ]);
    const order = [
      checks.measurePage,
      checks.measureKeyboard,
      checks.measureContrast,
    ].map((check) => check.mock.invocationCallOrder[0]!);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("reports a failed expectation with the value the check had read", async () => {
    checks.measureKeyboard.mockImplementation(async (page) => {
      await page.evaluate(() => null);
      failedExpectation();
      return [];
    });
    const sample = { tag: "INPUT", indicator: false };
    const { keyboard } = await runChecks(tab(sample), "zh-TW", [], undefined);
    expect(keyboard).toMatchObject({ status: "failed", measured: sample });
  });

  it("does not report a broken measurement as a page defect", async () => {
    checks.measurePage.mockRejectedValue(new Error("page.evaluate: closed"));
    await expect(runChecks(tab(), "zh-TW", [], undefined)).rejects.toThrow(
      "page.evaluate: closed",
    );
  });

  it.each(["press", "type"])(
    "refuses a recipe with a %s step before touching the page",
    async (kind) => {
      const recipe = {
        steps: { "zh-TW": [], "en-US": [{ kind, key: "Enter", text: "x" }] },
      } as unknown as Recipe;
      await expect(runChecks(tab(), "en-US", [], recipe)).rejects.toThrow(
        "refuses a recipe",
      );
      expect(checks.keyboardSteps).not.toHaveBeenCalled();
      expect(checks.measurePage).not.toHaveBeenCalled();
    },
  );
});

describe("sanitize", () => {
  it("drops query strings, e-mail addresses and tokens", () => {
    expect(
      sanitize(
        "\u001b[31mGET https://a.example/cb?code=s3cret#x by who@mail.example eyJhbGci.eyJzdWIi.c2ln\n end",
      ),
    ).toBe("GET https://a.example/cb by [email] [token] end");
    expect(sanitize("x".repeat(900))).toHaveLength(300);
  });
});
