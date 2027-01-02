// Read-only measurement of the shared-dev pages that need no sign-in: 15 routes
// x 2 locales x 3 widths, the same 90 cases as the 2026-12-23 run. Rerun it
// after each release, from the repository root:
//
//   pnpm exec tsx <this file> <full deployed SHA> <new result file>
//   pnpm exec tsx <this file> fence-check      (local server only, no shared dev)
//
// Exit code: 0 every check passed, 1 checks failed or need follow-up, 2 no usable
// result. It never signs in, clicks, types or submits, and it does not replace
// the signed-in acceptance in global-ux.spec.ts.
import {
  chromium,
  expect,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { stripVTControlCharacters } from "node:util";
import {
  contrastStatus,
  keyboardSteps,
  measureContrast,
  measureKeyboard,
  measurePage,
} from "./browser-checks";
import { assertNonSecretBytes } from "./guards";
import {
  fullSha,
  hash,
  inventoryAt,
  translationKeysForCase,
  translationSourceAt,
} from "./inventory";
import { locales, widths, type Locale, type Recipe } from "./model";
import { scaffoldPlan } from "./runner";

const toolDir = "tests/e2e/system-remediation/sr-live-global-ux-20261007";
const originOf = (app: string) =>
  `https://drts-dev-${app}-r6ykdme3wa-uc.a.run.app`;

export type Target = {
  id: string;
  app: string;
  route: string;
  finalPath: string;
  // Present when scaffoldPlan() can prove the page state from the deployed source.
  recipeKey?: string;
};
const enterpriseGate = (kind: string): Target => ({
  id: `ent-${kind}`,
  app: "enterprise-dispatch-web",
  route: `/${kind}`,
  finalPath: `/${kind}`,
  recipeKey: `enterprise-dispatch-web:/${kind}|tenant_admin|default`,
});
const publicPage = (
  id: string,
  app: string,
  route: string,
  extra: Partial<Target> = {},
): Target => ({ id, app, route, finalPath: route, ...extra });
export const targets: readonly Target[] = [
  enterpriseGate("auth-required"),
  enterpriseGate("suspended"),
  enterpriseGate("approval-pending"),
  enterpriseGate("approval-rejected"),
  enterpriseGate("quota-blocked"),
  enterpriseGate("no-supply"),
  enterpriseGate("degraded"),
  publicPage("agency-login", "agency-portal-web", "/login", {
    recipeKey: "agency-portal-web:/login|agency_viewer|default",
  }),
  publicPage(
    "agency-login-error",
    "agency-portal-web",
    "/login?error=AUTH_STATE_MISMATCH",
    { recipeKey: "agency-portal-web:/login|agency_viewer|error" },
  ),
  publicPage("agency-invite", "agency-portal-web", "/invite", {
    recipeKey: "agency-portal-web:/invite|agency_viewer|error",
  }),
  publicPage("tenant-login", "tenant-console-web", "/login"),
  publicPage("fleet-login", "fleet-partner-portal-web", "/login"),
  publicPage("pax-home", "passenger-app-web", "/", { finalPath: "/login" }),
  publicPage("pax-login", "passenger-app-web", "/login"),
  publicPage("referral-yuhe", "referral-embed-web", "/embed/yuhe-residence"),
];

export type ProbeCase = {
  caseId: string;
  target: Target;
  locale: Locale;
  width: number;
};
export const probeCases: readonly ProbeCase[] = targets.flatMap((target) =>
  locales.flatMap((locale) =>
    widths.map((width) => ({
      caseId: `${target.id}__${locale}__${width}`,
      target,
      locale,
      width,
    })),
  ),
);

export type Check = {
  status: "passed" | "failed" | "n/a" | "not-run";
  error?: string;
  measured?: unknown;
  located?: unknown;
};
const checkNames = ["state", "page", "keyboard", "contrast"] as const;
type Contrast = Awaited<ReturnType<typeof measureContrast>>;
type ContrastCheck =
  | { status: "not-run" }
  | { status: Contrast["status"]; measured: Contrast; located?: unknown };
export type Checks = {
  state: Check;
  page: Check;
  keyboard: Check;
  contrast: ContrastCheck;
};
export type CaseRecord = {
  caseId: string;
  app: string;
  route: string;
  locale: Locale;
  width: number;
  ready: boolean;
  error: string | null;
  httpStatus: number;
  finalPath: string | null;
  headerSha: string | null;
  otherShas: string[];
  checks: Checks;
  facts: unknown;
  translationSourceError: string | null;
  consoleErrors: number;
  consoleSamples: string[];
  networkErrors: string[];
  staleResponses: number;
  blockedWrites: number;
  observedAt: string;
};
export type VersionRow = { app: string; status: number; sha: string | null };

const versionApps = ["api", ...new Set(targets.map((target) => target.app))];

export function totalsOf(records: readonly CaseRecord[]) {
  const count = (test: (record: CaseRecord) => boolean) =>
    records.filter(test).length;
  const passed = (name: Exclude<keyof Checks, "contrast">) =>
    count((record) => record.checks[name].status === "passed");
  const contrast = { passed: 0, failed: 0, partial: 0, unmeasured: 0 };
  const samples = { measured: 0, unmeasured: 0, failed: 0 };
  for (const record of records) {
    const check = record.checks.contrast;
    if (check.status === "not-run") continue;
    const result = check.measured;
    const status =
      check.status === "passed" ? contrastStatus(result) : check.status;
    contrast[status]++;
    samples.measured += result.measured;
    samples.unmeasured += result.unmeasured;
    samples.failed += result.failed;
  }
  return {
    cases: records.length,
    ready: count((record) => record.ready),
    state: passed("state"),
    stateApplicable: count((record) => record.checks.state.status !== "n/a"),
    page: passed("page"),
    keyboard: passed("keyboard"),
    contrast: contrast.passed,
    contrastFailed: contrast.failed,
    contrastPartial: contrast.partial,
    contrastUnmeasured: contrast.unmeasured,
    contrastSamples: samples,
    console: count((record) => record.consoleErrors === 0),
    stale: count((record) => record.staleResponses === 0),
    blockedWrites: count((record) => record.blockedWrites === 0),
  };
}

// Totals exist only for a complete batch, so a partial one cannot be quoted.
export function judgeBatch(batch: {
  expectedSha: string;
  before: readonly VersionRow[];
  after: readonly VersionRow[];
  records: readonly CaseRecord[];
  networkRetries: readonly CaseRecord[];
}) {
  const { expectedSha, before, after, records, networkRetries } = batch;
  const incomplete: string[] = [];
  const changed: string[] = [];
  const mismatches = (rows: readonly VersionRow[]) =>
    versionApps.filter(
      (app) =>
        !rows.some((row) => row.app === app && row.sha === expectedSha) ||
        rows.some((row) => row.app === app && row.sha !== expectedSha),
    );
  for (const app of mismatches(before))
    incomplete.push(`version-before: ${app}`);
  for (const app of mismatches(after)) changed.push(`version-after: ${app}`);
  for (const record of [...networkRetries, ...records]) {
    if (record.otherShas.length)
      changed.push(`version-during: ${record.caseId}`);
  }
  for (const record of records) {
    if (record.headerSha !== expectedSha)
      incomplete.push(`version-unproven: ${record.caseId}`);
    if (!record.ready) incomplete.push(`page-not-ready: ${record.caseId}`);
    if (checkNames.some((name) => record.checks[name].status === "not-run"))
      incomplete.push(`checks-not-run: ${record.caseId}`);
  }
  const expected = probeCases.map((c) => c.caseId);
  const seen = records.map((record) => record.caseId);
  for (const caseId of expected)
    if (!seen.includes(caseId)) incomplete.push(`case-missing: ${caseId}`);
  if (
    seen.length !== new Set(seen).size ||
    seen.some((caseId) => !expected.includes(caseId))
  )
    incomplete.push("case-duplicated-or-unknown");
  const status =
    changed.length && !mismatches(before).length
      ? ("void" as const)
      : changed.length || incomplete.length
        ? ("incomplete" as const)
        : ("complete" as const);
  const firstPass = records.map(
    (record) =>
      networkRetries.find((first) => first.caseId === record.caseId) ?? record,
  );
  return {
    status,
    reasons: [...changed, ...incomplete],
    totals: status === "complete" ? totalsOf(records) : null,
    // What the numbers were before any network-failure rerun replaced a case.
    firstPassTotals: status === "complete" ? totalsOf(firstPass) : null,
  };
}

export async function runBatch(deps: {
  expectedSha: string;
  readVersions: () => Promise<VersionRow[]>;
  probe: (c: ProbeCase) => Promise<CaseRecord>;
}) {
  const { expectedSha } = deps;
  const before = await deps.readVersions();
  const records: CaseRecord[] = [];
  const networkRetries: CaseRecord[] = [];
  if (before.every((row) => row.sha === expectedSha)) {
    const queue = [...probeCases];
    const worker = async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        let record = await deps.probe(c);
        // One rerun, only for a transport failure. A failed check is a result.
        if (record.networkErrors.length) {
          networkRetries.push(record);
          record = await deps.probe(c);
        }
        records.push(record);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  }
  const after = await deps.readVersions();
  const order = probeCases.map((c) => c.caseId);
  records.sort((a, b) => order.indexOf(a.caseId) - order.indexOf(b.caseId));
  const result = { expectedSha, before, after, records, networkRetries };
  return { ...judgeBatch(result), ...result };
}

// Every request that could write, to any origin, stops here and is counted.
export async function fenceContext(context: BrowserContext, origin: string) {
  const blocked = { writes: 0 };
  await context.route("**/*", (route) => {
    const request = route.request();
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method().toUpperCase())) {
      blocked.writes++;
      return route.abort("blockedbyclient");
    }
    if (
      request.isNavigationRequest() &&
      new URL(request.url()).origin !== origin
    )
      return route.abort("blockedbyclient");
    return route.continue();
  });
  // Never connected to the server: a socket can carry writes after its GET.
  await context.routeWebSocket(/.*/, async (socket) => {
    blocked.writes++;
    await socket.close();
  });
  return blocked;
}

// tsx compiles with keepNames, so functions handed to page.evaluate() call a
// helper that exists only in Node. As a string this shim is not compiled itself.
const evaluateShim = { content: "globalThis.__name = (value) => value;" };

// Real Chromium against a local server: without the fence every write arrives,
// with it none does. The live run refuses to start unless this holds.
export async function checkFence(browser: Browser) {
  const received: string[] = [];
  const server = createServer((request, response) => {
    received.push(request.method ?? "");
    response.setHeader("content-type", "text/html");
    response.end("<!doctype html><title>fence</title>");
  });
  server.on("upgrade", (_request, socket) => {
    received.push("WEBSOCKET");
    socket.destroy();
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  const attempt = async (fenced: boolean) => {
    received.length = 0;
    const context = await browser.newContext({ serviceWorkers: "block" });
    try {
      await context.addInitScript(evaluateShim);
      const blocked = fenced ? await fenceContext(context, origin) : null;
      const tab = await context.newPage();
      await tab.goto(origin);
      const attempted = await tab.evaluate(async (otherOrigin) => {
        const quiet = (request: Promise<unknown>) => request.catch(() => null);
        for (const method of ["POST", "PUT", "PATCH", "DELETE"])
          await quiet(fetch("/write", { method }));
        await quiet(
          fetch(`${otherOrigin}/write`, { method: "POST", mode: "no-cors" }),
        );
        await quiet(
          new Promise((resolve) => {
            const xhr = new XMLHttpRequest();
            xhr.onloadend = resolve;
            xhr.open("POST", "/write");
            xhr.send("x");
          }),
        );
        navigator.sendBeacon("/write", "x");
        const frame = document.createElement("iframe");
        frame.name = "fence";
        const form = document.createElement("form");
        form.method = "post";
        form.action = "/write";
        form.target = "fence";
        document.body.append(frame, form);
        form.submit();
        new WebSocket(`ws://${location.host}/write`);
        await quiet(fetch("/read"));
        return 9;
      }, `http://localhost:${port}`);
      await tab.waitForTimeout(500);
      return {
        attempted,
        blocked: blocked?.writes ?? 0,
        reached: received.filter((method) => method !== "GET").length,
        reads: received.filter((method) => method === "GET").length,
      };
    } finally {
      await context.close();
    }
  };
  try {
    const open = await attempt(false);
    const fenced = await attempt(true);
    return {
      ok:
        open.reached === open.attempted &&
        fenced.reached === 0 &&
        fenced.blocked === fenced.attempted &&
        fenced.reads >= 2,
      open,
      fenced,
    };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

export const sanitize = (text: string) =>
  stripVTControlCharacters(text)
    .replace(/(https?:\/\/[^\s"'?#]+)[?#][^\s"']*/g, "$1")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
    .replace(/\beyJ[\w-]+(?:\.[\w-]+)+/g, "[token]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
const message = (error: unknown) =>
  sanitize(error instanceof Error ? error.message : String(error));

const networkFailure =
  /net::ERR_(?:NETWORK_CHANGED|INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|TIMED_OUT|CONNECTION_[A-Z_]+|SOCKET_NOT_CONNECTED|EMPTY_RESPONSE)/;

// Page and keyboard assertions throw without their measured values. Keep what its
// own page.evaluate() returned instead of measuring a second time here.
function recording(target: Page) {
  let last: unknown;
  const proxy = new Proxy(target, {
    get(_, key) {
      if (key === "evaluate")
        return async (...args: Parameters<Page["evaluate"]>) =>
          (last = await target.evaluate(...args));
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { page: proxy, last: () => last };
}

async function runCheck(
  tab: Page,
  run: (page: Page) => Promise<unknown>,
  locate: (measured: unknown) => Promise<unknown> = async () => undefined,
): Promise<Check> {
  const recorded = recording(tab);
  try {
    return { status: "passed", measured: await run(recorded.page) };
  } catch (error) {
    // Only an expect() failure is a finding. Anything else is a broken
    // measurement and must not be reported as a defect of the page.
    if (!(error instanceof Error && "matcherResult" in error)) throw error;
    const measured = recorded.last();
    return {
      status: "failed",
      error: message(error),
      measured,
      located: await locate(measured),
    };
  }
}

export async function runChecks(
  tab: Page,
  locale: Locale,
  translationKeys: string[],
  recipe: Recipe | undefined,
): Promise<Checks> {
  if (
    recipe?.steps[locale].some(
      ({ kind }) => kind === "press" || kind === "type",
    )
  )
    throw new Error("public probe refuses a recipe that presses or types");
  // Same order as global-ux.spec.ts and the 2026-12-23 run.
  return {
    state: recipe
      ? await runCheck(tab, async (page) => {
          await keyboardSteps(page, recipe.steps[locale]);
          await expect(page.locator(recipe.stateProof.selector)).toHaveText(
            recipe.stateProof.text[locale],
          );
        })
      : { status: "n/a" },
    page: await runCheck(
      tab,
      (page) => measurePage(page, locale, translationKeys),
      async () => ({ outermostControls: await outermostControls(tab) }),
    ),
    keyboard: await runCheck(
      tab,
      async (page) => ({ tabStops: (await measureKeyboard(page)).length }),
      () => focusedElement(tab),
    ),
    contrast: await checkContrast(tab),
  };
}

// The helpers below only describe elements for a failed check. They hold no
// thresholds and cannot change a verdict.
const pageFacts = (tab: Page) =>
  tab.evaluate(() => ({
    lang: document.documentElement.lang,
    title: document.title,
    mainCount: document.querySelectorAll("main, [role=main]").length,
    h1Count: document.querySelectorAll("h1, [role=heading][aria-level='1']")
      .length,
    h1Text:
      document
        .querySelector("h1, [role=heading][aria-level='1']")
        ?.textContent?.trim() ?? null,
  }));

const outermostControls = (tab: Page) =>
  tab.evaluate(() =>
    [
      ...document.querySelectorAll<HTMLElement>(
        "input, select, textarea, button, a[href]",
      ),
    ]
      .map((el) => {
        const box = el.getBoundingClientRect();
        return {
          tag: el.tagName,
          text: (el.innerText || el.getAttribute("aria-label") || "").trim(),
          left: Math.round(box.left),
          right: Math.round(box.right),
          viewport: innerWidth,
        };
      })
      .sort(
        (a, b) =>
          Math.max(-b.left, b.right - b.viewport) -
          Math.max(-a.left, a.right - a.viewport),
      )
      .slice(0, 3),
  );

const focusedElement = (tab: Page) =>
  tab.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el) return null;
    const style = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    return {
      tag: el.tagName,
      type: el.getAttribute("type"),
      text: (el.innerText || el.getAttribute("aria-label") || "").trim(),
      outline: `${style.outlineWidth}/${style.outlineStyle}/${style.outlineColor}`,
      boxShadow: style.boxShadow,
      left: Math.round(box.left),
      right: Math.round(box.right),
      top: Math.round(box.top),
      bottom: Math.round(box.bottom),
      viewport: `${innerWidth}x${innerHeight}`,
    };
  });

async function checkContrast(tab: Page): Promise<ContrastCheck> {
  const measured = await measureContrast(tab);
  const { failures } = measured;
  const status = contrastStatus(measured);
  if (status !== "failed") return { status, measured };
  // Only the public probe can report text. Describe the original failing
  // samples without hiding nodes or re-measuring a different page.
  const located = await tab.evaluate((failures) => {
    const elements = document.querySelectorAll<HTMLElement>("body *");
    return failures.map(({ index, ratio, threshold }) => {
      const el = elements[index];
      if (!el) return { index, ratio, threshold };
      const { color, fontSize, fontWeight } = getComputedStyle(el);
      return {
        tag: el.tagName,
        text: el.textContent?.trim() ?? "",
        color,
        fontSize,
        fontWeight,
        ratio,
        threshold,
      };
    });
  }, failures);
  return { status, measured, located };
}

export async function waitForStableLayout(tab: Page) {
  // The passenger demo banner can arrive after the redirect and push the
  // whole login form down. Wait for fonts and stable geometry on the final page.
  await tab.evaluate(() => document.fonts.ready.then(() => undefined));
  let previous = "";
  await expect
    .poll(
      async () => {
        const layout = await tab.evaluate(() =>
          JSON.stringify([
            document.body.scrollHeight,
            ...[...document.querySelectorAll("main, h1, aside, button")].map(
              (el) => {
                const { x, y, width, height } = el.getBoundingClientRect();
                return [x, y, width, height];
              },
            ),
          ]),
        );
        const stable = layout === previous;
        previous = layout;
        return stable;
      },
      { intervals: [300], timeout: 5_000 },
    )
    .toBe(true);
}

async function probeCase(
  browser: Browser,
  expectedSha: string,
  c: ProbeCase,
  recipe: Recipe | undefined,
  translationKeys: () => string[],
): Promise<CaseRecord> {
  const { target, locale, width } = c;
  const origin = originOf(target.app);
  const shortLocale = locale === "zh-TW" ? "zh" : "en";
  const notRun = { status: "not-run" } as const;
  const record: CaseRecord = {
    caseId: c.caseId,
    app: target.app,
    route: target.route,
    locale,
    width,
    ready: false,
    error: null,
    httpStatus: 0,
    finalPath: null,
    headerSha: null,
    otherShas: [],
    checks: { state: notRun, page: notRun, keyboard: notRun, contrast: notRun },
    facts: null,
    translationSourceError: null,
    consoleErrors: 0,
    consoleSamples: [],
    networkErrors: [],
    staleResponses: 0,
    blockedWrites: 0,
    observedAt: new Date().toISOString(),
  };
  let keys: string[] = [];
  try {
    keys = translationKeys();
  } catch (error) {
    record.translationSourceError = message(error);
  }
  const context = await browser.newContext({
    locale,
    timezoneId: "Asia/Taipei",
    viewport: { width, height: width === 390 ? 844 : 960 },
    serviceWorkers: "block",
  });
  const blocked = await fenceContext(context, origin);
  try {
    await context.addInitScript(evaluateShim);
    await context.addCookies([
      {
        name: "drts-locale-v2",
        value: shortLocale,
        url: origin,
        secure: true,
        sameSite: "Lax",
      },
    ]);
    await context.addInitScript(
      ({ origin, shortLocale }) => {
        if (location.origin === origin)
          localStorage.setItem("drts-locale-v2", shortLocale);
      },
      { origin, shortLocale },
    );
    const tab = await context.newPage();
    const consoleError = (text: string) => {
      record.consoleErrors++;
      if (record.consoleSamples.length < 5) record.consoleSamples.push(text);
    };
    tab.on("pageerror", (error) => consoleError(`pageerror: ${error.message}`));
    tab.on("console", (entry) => {
      if (entry.type() !== "error") return;
      const { url } = entry.location();
      const at = URL.canParse(url) ? new URL(url).pathname : "";
      consoleError(`${entry.text()} ${at}`);
    });
    tab.on("requestfailed", (request) => {
      const reason = request.failure()?.errorText ?? "";
      if (networkFailure.test(reason)) record.networkErrors.push(reason);
    });
    tab.on("response", (response) => {
      if (
        new URL(response.url()).origin !== origin ||
        !["document", "fetch", "xhr"].includes(
          response.request().resourceType(),
        )
      )
        return;
      const sha = response.headers()["x-drts-candidate-sha"];
      if (sha === expectedSha) return;
      record.staleResponses++;
      if (sha && !record.otherShas.includes(sha)) record.otherShas.push(sha);
    });
    const response = await tab.goto(new URL(target.route, origin).href, {
      waitUntil: "domcontentloaded",
    });
    record.httpStatus = response?.status() ?? 0;
    record.headerSha = response?.headers()["x-drts-candidate-sha"] ?? null;
    await tab
      .waitForLoadState("networkidle", { timeout: 5_000 })
      .catch(() => {});
    assert.equal(record.httpStatus, 200, "document status");
    assert.equal(record.headerSha, expectedSha, "document version");
    await tab.waitForURL(
      (url) =>
        url.origin === origin && url.pathname + url.search === target.finalPath,
      { timeout: 8_000 },
    );
    record.finalPath = target.finalPath;
    await expect(tab.locator(recipe?.ready ?? "main, h1").first()).toBeVisible({
      timeout: 8_000,
    });
    await waitForStableLayout(tab);
    record.facts = await pageFacts(tab);
    record.checks = await runChecks(tab, locale, keys, recipe);
    record.ready = true;
  } catch (error) {
    record.error = message(error);
    if (networkFailure.test(record.error))
      record.networkErrors.push(record.error);
  } finally {
    record.blockedWrites = blocked.writes;
    await context.close();
  }
  return record;
}

async function readVersions(): Promise<VersionRow[]> {
  return Promise.all(
    versionApps.map(async (app) => {
      const route =
        targets.find((target) => target.app === app)?.route ?? "/api/health";
      const response = await fetch(new URL(route, originOf(app)), {
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
      await response.body?.cancel();
      return {
        app,
        status: response.status,
        sha: response.headers.get("x-drts-candidate-sha"),
      };
    }),
  );
}

export function batchPassed(totals: ReturnType<typeof totalsOf>) {
  const { cases, stateApplicable, state, contrastSamples } = totals;
  return (
    cases === probeCases.length &&
    state === stateApplicable &&
    contrastSamples.measured >= cases &&
    contrastSamples.failed === 0 &&
    contrastSamples.unmeasured === 0 &&
    [
      totals.ready,
      totals.page,
      totals.keyboard,
      totals.contrast,
      totals.console,
      totals.stale,
      totals.blockedWrites,
    ].every((value) => value === cases)
  );
}

async function main(expectedSha = "", resultFile = "") {
  const browser = await chromium.launch();
  try {
    const fence = await checkFence(browser);
    console.log("write fence:", JSON.stringify(fence));
    assert(fence.ok, "write fence does not hold; nothing was measured");
    if (expectedSha === "fence-check") return 0;
    assert(fullSha(expectedSha) && resultFile, "usage: <full SHA> <new file>");
    const { recipes } = scaffoldPlan(inventoryAt(expectedSha));
    const sources = new Map(
      targets.map(({ app }) => [app, translationSourceAt(expectedSha, app)]),
    );
    for (const { recipeKey } of targets)
      assert(!recipeKey || recipes[recipeKey], `no recipe for ${recipeKey}`);
    const startedAt = new Date().toISOString();
    const batch = await runBatch({
      expectedSha,
      readVersions,
      probe: (c) =>
        probeCase(
          browser,
          expectedSha,
          c,
          c.target.recipeKey ? recipes[c.target.recipeKey] : undefined,
          () => translationKeysForCase(sources.get(c.target.app), c.locale),
        ),
    });
    const git = (...args: string[]) =>
      execFileSync("git", args, { encoding: "utf8" }).trim();
    const files = [
      "public-pages-probe",
      "browser-checks",
      "inventory",
      "runner",
    ];
    const text = JSON.stringify(
      {
        startedAt,
        finishedAt: new Date().toISOString(),
        browser: browser.version(),
        harnessSha: git("rev-parse", "HEAD"),
        toolBlobs: Object.fromEntries(
          files.map((file) => [
            file,
            git("hash-object", `${toolDir}/${file}.ts`),
          ]),
        ),
        fence,
        ...batch,
      },
      (_key, value: unknown) =>
        typeof value === "string" ? sanitize(value) : value,
      2,
    );
    assertNonSecretBytes(Buffer.from(text), "public page results");
    // "wx": an earlier result is evidence and is never overwritten.
    writeFileSync(resultFile, text + "\n", { mode: 0o600, flag: "wx" });
    console.log(`${resultFile} sha256=${hash(text + "\n")}`);
    console.log(batch.status, JSON.stringify(batch.totals));
    for (const reason of batch.reasons) console.log(`  ${reason}`);
    if (!batch.totals) return 2;
    for (const { app, route } of targets) {
      const rows = batch.records.filter(
        (r) => r.app === app && r.route === route,
      );
      console.log(`${app}${route}`, JSON.stringify(totalsOf(rows)));
    }
    return batchPassed(batch.totals) ? 0 : 1;
  } finally {
    await browser.close();
  }
}

// Import-safe for unit tests, like runner.ts.
if (process.argv[1]?.endsWith("/public-pages-probe.ts"))
  void main(process.argv[2], process.argv[3]).then(
    (code) => (process.exitCode = code),
    (error: unknown) => {
      console.error(message(error));
      process.exitCode = 2;
    },
  );
