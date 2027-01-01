import {
  expect as playwrightExpect,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { JSDOM } from "jsdom";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as browserChecks from "../../../e2e/system-remediation/sr-live-global-ux-20261007/browser-checks";
import {
  gate,
  newCaseRow,
} from "../../../e2e/system-remediation/sr-live-global-ux-20261007/guards";
import { hash } from "../../../e2e/system-remediation/sr-live-global-ux-20261007/inventory";
import {
  automatedChecks,
  cases,
  manualChecks,
  recipeKey,
  type CaseEvidence,
  type Inventory,
  type ManualEvidence,
  type Recipe,
} from "../../../e2e/system-remediation/sr-live-global-ux-20261007/model";
import {
  buildCaseSummary,
  readJson,
  writeJson,
} from "../../../e2e/system-remediation/sr-live-global-ux-20261007/runner";
import {
  batchPassed,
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
  async (importOriginal) => {
    const actual = await importOriginal<typeof browserChecks>();
    return {
      ...actual,
      keyboardSteps: vi.fn(),
      measurePage: vi.fn(),
      measureKeyboard: vi.fn(),
      measureContrast: vi.fn(actual.measureContrast),
    };
  },
);
const checks = vi.mocked(browserChecks);

const sha = "a".repeat(40);
const otherSha = "b".repeat(40);
const apps = ["api", ...new Set(targets.map((target) => target.app))];
const versions = (value: string | null = sha): VersionRow[] =>
  apps.map((app) => ({ app, status: 200, sha: value }));
const passed = { status: "passed" } as const;
const solid = {
  measured: 1,
  unmeasured: 0,
  failed: 0,
  minimum: 7,
  reasons: {},
  failures: [],
  status: "passed" as const,
  followUp: null,
};
const contrastPass = { ...passed, measured: solid };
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
    contrast: contrastPass,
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
        contrast: contrastPass,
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
      contrastFailed: 0,
      contrastUnmeasured: 0,
      contrastPartial: 0,
      contrastSamples: { measured: 90, unmeasured: 0, failed: 0 },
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
          contrast: contrastPass,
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
  beforeEach(() => {
    vi.resetAllMocks();
    checks.measureContrast.mockResolvedValue(solid);
  });
  const tab = (value: unknown = null) =>
    ({ evaluate: vi.fn(async () => value) }) as unknown as Page;
  const failedExpectation = () => playwrightExpect(1).toBe(2);

  it("takes every verdict from browser-checks.ts, in the harness order", async () => {
    checks.measurePage.mockResolvedValue({ overflow: 0 } as never);
    checks.measureKeyboard.mockResolvedValue([{}, {}] as never);
    checks.measureContrast.mockResolvedValue(solid);
    expect(await runChecks(tab(), "en-US", ["a.b"], undefined)).toEqual({
      state: { status: "n/a" },
      page: { status: "passed", measured: { overflow: 0 } },
      keyboard: { status: "passed", measured: { tabStops: 2 } },
      contrast: contrastPass,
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

describe("solid-text probe through the public batch and signed-in acceptance", () => {
  // jsdom supplies CSS values. Supply missing layout and browser defaults,
  // then execute the production evaluate callbacks in the isolated window.
  async function withPage<T>(body: string, run: (page: Page) => Promise<T>) {
    const { window } = new JSDOM(
      `<style>
      * { opacity: 1; filter: none; mix-blend-mode: normal; background-image: none }
      body { color: black; background-color: white }
    </style><body>${body}</body>`,
      { runScripts: "outside-only" },
    );
    window.HTMLElement.prototype.getClientRects = () =>
      [new window.DOMRect(0, 0, 90, 18)] as unknown as DOMRectList;
    window.HTMLElement.prototype.checkVisibility = function () {
      return !this.closest("details:not([open])") || this.tagName === "SUMMARY";
    };
    const tab = {
      evaluate: async (callback: (arg: never) => unknown, arg?: unknown) =>
        window.eval(`(${callback.toString()})(${JSON.stringify(arg)})`),
    } as unknown as Page;
    vi.resetAllMocks();
    checks.measureKeyboard.mockResolvedValue([]);
    try {
      return await run(tab);
    } finally {
      window.close();
    }
  }
  const measure = (body: string) =>
    withPage(body, (tab) => runChecks(tab, "en-US", [], undefined));

  const gradient =
    '<p style="background-image: linear-gradient(white, black)">manual</p>';
  const good = '<p style="color: black">readable</p>';
  const low = '<p style="color: silver">low</p>';

  it.each([
    [gradient, "unmeasured", 0, 1, 0],
    [gradient + good, "partial", 1, 1, 0],
    [good, "passed", 1, 0, 0],
    [low, "failed", 1, 0, 1],
    [gradient + low, "failed", 1, 1, 1],
    ["", "unmeasured", 0, 0, 0],
  ] as const)(
    "counts %s as %s",
    async (body, status, measured, unmeasured, failed) => {
      const checks = await measure(body);
      const result = checks.contrast;
      expect(result).toMatchObject({
        status,
        measured: {
          measured,
          unmeasured,
          failed,
          minimum: measured ? expect.any(Number) : null,
          followUp: unmeasured || !measured ? "pixel-or-manual" : null,
          reasons: unmeasured
            ? { "background-image": 1 }
            : measured
              ? {}
              : { "no-visible-text": 1 },
        },
      });
      if (failed)
        expect(result).toMatchObject({
          located: [{ text: "low", threshold: 4.5 }],
        });
      else expect(result).not.toHaveProperty("located");
      const { probe, result: batchResult } = batchWith({ checks });
      const batch = await batchResult;
      expect(probe).toHaveBeenCalledTimes(90);
      expect(batch.totals).toMatchObject({
        cases: 90,
        contrast: status === "passed" ? 90 : 89,
        contrastFailed: failed,
        contrastPartial: Number(status === "partial"),
        contrastUnmeasured: Number(status === "unmeasured"),
        contrastSamples: { measured: 89 + measured, unmeasured, failed },
      });
      expect(batch.firstPassTotals).toEqual(batch.totals);
      expect(batchPassed(batch.totals!)).toBe(status === "passed");
    },
  );

  describe("signed-in spec with the strict evidence gate", () => {
    // Exercise the registered Playwright callback and the real gate offline.
    // Only the browser transport, identity response, other page checks and
    // unrelated cases are fixtures. Both probes evaluate the same DOM.
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    let root: string;
    const app = "enterprise-dispatch-web";
    const origin = "https://fixture.run.app";
    const route = "/bookings";
    const role = "tenant_admin";
    let binding: { harnessSha: string; runId: string; planHash: string };
    const source = `apps/${app}/app${route}/page.tsx`;
    const inventory: Inventory = {
      runtimeSha: head,
      surfaces: [
        { app, roles: [role], service: "fixture", roleSource: "policy.ts" },
      ],
      screens: [
        {
          id: app + ":" + route,
          app,
          route,
          roles: [role],
          source,
          sourceCommit: head,
          sourceBlob: sha,
          design: "unverified",
        },
      ],
      excluded: {},
    };
    const all = cases(inventory);
    const first = all[0]!;
    const recipe: Recipe = {
      route,
      finalPath: route,
      ready: "h1",
      expectedStatus: 200,
      stateProof: {
        selector: "h1",
        text: { "zh-TW": "預約", "en-US": "Bookings" },
        source,
      },
      steps: { "zh-TW": [], "en-US": [] },
      formats: { "zh-TW": [], "en-US": [] },
      mask: [],
    };
    const artifact = Buffer.from("fixture");
    const file = (name: string) => join(root, name + ".json");
    const response = {
      status: () => 200,
      headers: () => ({ "x-drts-candidate-sha": inventory.runtimeSha }),
      json: async () => ({
        data: { identity: { actor_id: "fixture", roles: [role] } },
      }),
    };
    const heading = {
      toBeVisible: () => {},
      toHaveText: (text: string) => expect(text).toBe("預約"),
    };
    type Run = (fixtures: {
      browser: { newContext: () => Promise<unknown> };
    }) => Promise<void>;
    let run: Run;
    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), "ux-contrast-"));
      writeJson(file("inventory"), inventory);
      writeJson(file("deployment-before"), { services: [{ app, origin }] });
      writeJson(file("plan"), { recipes: { [recipeKey(first)]: recipe } });
      binding = {
        harnessSha: head,
        runId: "1/1",
        planHash: hash(readFileSync(file("plan"))),
      };
      writeJson(file("binding"), binding);
      writeJson(file("sessions"), [
        {
          app,
          role,
          kind: "authorized-isolation",
          identity: {
            path: "/api/auth/session",
            expectedSubject: "fixture",
            subjectPath: "data.identity.actor_id",
            rolePath: "data.identity.roles",
          },
        },
      ]);
      const expiry = Buffer.from(
        JSON.stringify({ exp: Date.now() / 1000 + 3600 }),
      ).toString("base64url");
      writeJson(file("tokens"), { [origin]: `fixture.${expiry}.fixture` });
      vi.stubEnv("GLOBAL_UX_OUTPUT", root);
      vi.stubEnv("GLOBAL_UX_ARTIFACT_ROOT", root);
      vi.stubEnv("GLOBAL_UX_CASE_SET", undefined);
      for (const name of ["plan", "sessions", "tokens"])
        vi.stubEnv("GLOBAL_UX_" + name.toUpperCase(), file(name));
      vi.resetModules();
      vi.doMock("@playwright/test", () => ({
        test: (id: string, fn: Run) => {
          if (id === first.id) run = fn;
        },
        expect: (value: unknown) =>
          value === heading ? heading : expect(value),
      }));
      await import("../../../e2e/system-remediation/sr-live-global-ux-20261007/global-ux.spec");

      expect(run).toBeTypeOf("function");
    });

    afterAll(() => {
      vi.doUnmock("@playwright/test");
      vi.unstubAllEnvs();
      vi.resetModules();
      rmSync(root, { recursive: true, force: true });
    });

    function evidence(row: CaseEvidence) {
      const rows: CaseEvidence[] = all.map((c) =>
        c.id === row.id
          ? row
          : {
              ...newCaseRow(c, inventory, binding),
              status: "passed",
              checks: [...automatedChecks],
              sessionKind: "authorized-isolation",
              screenshot: "fixture.png",
              screenshotHash: hash(artifact),
            },
      );
      const manual: ManualEvidence[] = all.map(({ id }) => ({
        id,
        runtimeSha: inventory.runtimeSha,
        ...binding,
        checks: manualChecks.map((check) => ({
          check,
          status: "passed",
          tester: "tester",
          tool: "fixture",
          procedure: "fixture",
          artifact: "manual.txt",
          sha256: hash(artifact),
          sourceRef: source,
        })),
      }));
      const accept = () =>
        gate(inventory, rows, manual, binding, () => artifact);
      return { accept, manual, summary: buildCaseSummary(inventory, rows) };
    }

    const id = hash(first.id);
    const exercise = async (body: string, reason?: string) => {
      const invocation = withPage(body, async (tab) =>
        run({
          browser: {
            newContext: async () => ({
              request: { get: async () => response },
              addCookies: async () => {},
              addInitScript: async () => {},
              route: async () => {},
              close: async () => {},
              newPage: async () => ({
                ...tab,
                on: () => {},
                goto: async () => response,
                url: () => origin + route,
                locator: () => heading,
                screenshot: async () => artifact,
              }),
            }),
          },
        }),
      );
      if (reason) await expect(invocation).rejects.toThrow(reason);
      else await invocation;
      const row = readJson<CaseEvidence>(file("cases/" + id));
      expect(row.id).toBe(first.id);
      const measurement = readJson(file("measurements/" + id));
      return { row, measurement, ...evidence(row) };
    };

    it("rejects low contrast even with full manual evidence", async () => {
      const { row, measurement, accept } = await exercise(
        gradient + low,
        "contrast",
      );
      expect(measurement).toMatchObject({
        contrast: { status: "failed", failed: 1 },
      });
      expect(row).toMatchObject({ status: "failed", reason: "contrast" });
      expect(accept).toThrow("case not passed");
    });

    it("blocks zero samples and retains the screenshot for follow-up", async () => {
      const reason = "contrast-unmeasured-pixel-or-manual-evidence-missing";
      const { row, measurement, accept } = await exercise(gradient, reason);
      expect(measurement).toMatchObject({
        contrast: {
          status: "unmeasured",
          measured: 0,
          minimum: null,
          followUp: "pixel-or-manual",
        },
      });
      expect(row).toMatchObject({
        status: "blocked",
        reason,
        screenshotHash: hash(artifact),
      });
      expect(accept).toThrow("case not passed");
    });

    it("accepts complete measurements with full evidence", async () => {
      const { measurement, accept } = await exercise(good);
      expect(measurement).toMatchObject({ contrast: { status: "passed" } });
      expect(accept().status).toBe("passed");
    });

    it("finishes the browser step for partial coverage but requires this case's manual contrast evidence", async () => {
      const { row, measurement, accept, manual, summary } = await exercise(
        gradient + good,
      );
      expect(measurement).toMatchObject({
        contrast: {
          status: "partial",
          measured: 1,
          unmeasured: 1,
          failed: 0,
          reasons: { "background-image": 1 },
          followUp: "pixel-or-manual",
        },
        manual: "pending",
      });
      expect(row.status).toBe("passed");
      expect(row.checks).toContain("contrast-solid-text");
      expect(summary.liveAcceptance).toBe("pending-gate");
      expect(accept().status).toBe("passed");
      const required = manual[0]!.checks.find((c) => c.check === "contrast")!;
      required.sha256 = hash("another artifact");
      expect(accept).toThrow("manual artifact missing/corrupt");
      required.sha256 = hash(artifact);
      for (const status of ["failed", "blocked", "not_applicable"] as const) {
        required.status = status;
        expect(accept).toThrow("unverified manual/design evidence");
      }
      manual[0]!.checks = manual[0]!.checks.filter((c) => c !== required);
      expect(accept).toThrow("manual gate omitted");
    });
  });

  it("rechecks an old zero-sample pass in both sets of totals", async () => {
    const checks = recordFor(probeCases[0]!).checks;
    checks.contrast = {
      status: "passed",
      measured: { ...solid, measured: 0, unmeasured: 12, minimum: 21 },
    };
    const batch = await batchWith({ checks }).result;
    expect(batch.totals).toMatchObject({
      contrast: 89,
      contrastUnmeasured: 1,
      contrastFailed: 0,
    });
    expect(batch.firstPassTotals).toEqual(batch.totals);
    expect(batchPassed(batch.totals!)).toBe(false);
  });

  it("uses the large-text threshold and stops background lookup at an opaque card", async () => {
    const { contrast } =
      await measure(`<div style="background-image:linear-gradient(white,black)">
      <section style="background-color:white;color:rgb(130,130,130)">
        <p style="font-size:24px">large</p><p style="font-size:19px;font-weight:700">bold</p>
        <p style="font-size:18px">small</p>
        <details><summary>summary</summary><span>hidden</span></details>
      </section></div>`);
    expect(contrast).toMatchObject({
      status: "failed",
      measured: { measured: 4, failed: 2, unmeasured: 0 },
      located: [{ text: "small" }, { text: "summary" }],
    });
  });

  it("retains alpha and group effects for pixel or manual follow-up", async () => {
    const { contrast } = await measure(`<div style="opacity:0.5">${good}</div>
      <p style="background-color:rgba(10,20,30,.5)">alpha</p>
      <p style="color:rgba(0,0,0,.2)">faint</p>
      <div style="filter:blur(2px)">${good}</div>`);
    expect(contrast).toMatchObject({
      status: "unmeasured",
      measured: {
        failed: 0,
        minimum: null,
        reasons: {
          opacity: 1,
          "background-color": 1,
          foreground: 1,
          filter: 1,
        },
      },
    });
  });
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
