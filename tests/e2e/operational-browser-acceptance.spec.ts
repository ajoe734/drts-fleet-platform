import {
  PASSENGER_FEE_DISCLOSURE_VERSION,
  PASSENGER_FEE_CONTENT_HASH,
} from "@drts/contracts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import {
  expect,
  test,
  type APIResponse,
  type Locator,
  type Page,
} from "@playwright/test";
import { createOperationalEvidenceJournal } from "./operational-evidence-journal";
import {
  assertSafeOperationalDriverContactFixture,
  isOperationalDriverCreateSetup,
  runSetup,
  prepareOperationalReferralHandoff,
  observeOperationalReferralZeroOrders,
  OperationalReferralEvidenceError,
  type OperationalReferralSubject,
  runOperationalDocumentAcceptance,
  requiredOrigin,
  operationalRequestHeaders,
  fetchOperationalSurface,
  installOperationalBrowserHeaders,
  operationalBrowserResponseTimeout,
  finishOperationalBrowserRequests,
  prepareOperationalFleetSession,
  type DocumentAcceptanceManifest,
  type FleetApplicationSetup,
  type PreparedOperationalFleetSession,
  valueAtPath,
  materializeString,
  type HttpMethod,
  type TemplateVariables,
  type SetupRequest,
} from "./operational-document-upload";
type JourneyStep =
  | { kind: "referral-fees"; control: string }
  | { kind: "navigate"; path: string }
  | { kind: "click"; control: string }
  | { kind: "fill"; control: string; value: string };
type BrowserSession = {
  cookieName: string;
  tokenEnv: string;
  templateVariable: string;
};
type Readback = {
  url: string;
  idPath: string;
  statePath: string;
  expectedState: string | number | boolean;
};
type RequestOperation = {
  kind: "request";
  name: string;
  control: string;
  requestUrlIncludes: string;
  requestMethod: HttpMethod;
  responseKind: "json" | "download";
  before?: JourneyStep[];
  resultIdPath?: string;
  resultIdQueryParam?: string;
  resultPage?: {
    screen: "trip" | "cancelled";
    ready: string;
  };
  readback?: Readback;
  expectedContentTypeIncludes?: string;
};
type NavigationOperation = {
  kind: "navigation";
  name: string;
  control: string;
  before?: JourneyStep[];
  expectedPath: string;
  expectedQuery: Record<string, string>;
  readback?: Readback;
};
type IntentOperation = {
  kind: "intent";
  name: string;
  control: string;
  targetBaseUrlEnv: string;
  expectedPathPattern: string;
};
type AbsenceOperation = {
  kind: "absence";
  name: string;
  control: string;
};
type Operation =
  | RequestOperation
  | NavigationOperation
  | IntentOperation
  | AbsenceOperation;
type Journey = {
  id: string;
  surface: string;
  baseUrlEnv: string;
  route: string;
  actorScope: string;
  firstVisitConsentEvidence?: "privacy-fee-return-same-owner";
  firstVisitRefusalEvidence?: "fallback-inactive-same-subject-zero-orders";
  environmentVariables?: Record<string, string>;
  browserSession?: BrowserSession;
  setup?: SetupRequest[];
  operations: Operation[];
};
type RetiredSurface = { id: string; baseUrlEnv: string; path: string };
type Manifest = {
  version: number;
  candidateSha: string;
  fleetApplicationSetup: FleetApplicationSetup;
  journeys: Journey[];
  retiredSurfaces: RetiredSurface[];
  documentAcceptance: DocumentAcceptanceManifest;
};

const manifestPath =
  process.env.DRTS_OPERATIONAL_BROWSER_JOURNEYS_FILE ??
  path.join(
    process.cwd(),
    "tests/e2e/fixtures/operational-browser-journeys.json",
  );
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
const candidateSha = process.env.DRTS_CANDIDATE_SHA?.trim();
const evidenceDir =
  process.env.DRTS_OPERATIONAL_EVIDENCE_DIR ??
  path.join(process.cwd(), "test-results/operational-browser");
const evidenceJournal = createOperationalEvidenceJournal(
  evidenceDir,
  candidateSha,
  manifestPath,
);
const interactionTimeoutMs = 10_000;

function requiredEnvironmentValue(envName: string) {
  const value = process.env[envName]?.trim();
  if (!value) {
    throw new Error(
      `${envName} is required for this browser session's deployed candidate evidence.`,
    );
  }
  return value;
}

function record(entry: Record<string, unknown>) {
  const { workerIndex, testId, retry } = test.info();
  evidenceJournal.record({ ...entry, workerIndex, testId, retry });
}

function expectCandidateRevision(
  headers: Record<string, string>,
  evidenceLabel: string,
) {
  expect(
    headers["x-drts-candidate-sha"],
    `${evidenceLabel} must report the deployed immutable candidate SHA`,
  ).toBe(candidateSha);
}

function interpolatePath(
  template: string,
  resultId: unknown,
  variables: TemplateVariables,
) {
  const materialized = materializeString(template, variables);
  if (!materialized.includes("{resultId}")) return materialized;
  expect(
    resultId,
    `${materialized} requires a prior operation result ID`,
  ).toBeTruthy();
  return materialized
    .split("{resultId}")
    .join(encodeURIComponent(String(resultId)));
}

async function navigate(page: Page, origin: string, route: string) {
  return page.goto(new URL(route, origin).toString(), {
    waitUntil: "domcontentloaded",
  });
}

const hydrationTimeoutMs = 15_000;

/**
 * Every surface is a server-rendered Next.js page, so a control is visible
 * before React hydrates it. A fill or click that lands earlier only reaches
 * the static HTML: React then hydrates with its own state and the typed value
 * or the click is lost. deploy-dev 2026-11-12 filled the enterprise cost
 * center 130 ms after DOMContentLoaded, before the page chunk had loaded, and
 * the review link stayed disabled. React 19 tags each hydrated DOM node with
 * a `__reactProps$<key>` property, so wait for that on the control itself.
 * A control React never hydrates falls through after the timeout, which is
 * how every step behaved before this wait existed.
 */
async function waitForHydration(control: Locator) {
  await control
    .evaluate(
      (element, timeoutMs) =>
        new Promise<boolean>((resolve) => {
          const deadline = Date.now() + timeoutMs;
          const check = () => {
            if (
              Object.keys(element).some((key) =>
                key.startsWith("__reactProps$"),
              )
            ) {
              resolve(true);
            } else if (Date.now() > deadline) {
              resolve(false);
            } else {
              setTimeout(check, 50);
            }
          };
          check();
        }),
      hydrationTimeoutMs,
    )
    .catch(() => false);
}

function interpolateOperationValue(
  value: string,
  resultId: unknown,
  variables: TemplateVariables,
) {
  const materialized = materializeString(value, variables);
  if (!materialized.includes("{resultId}")) return materialized;
  expect(
    resultId,
    `${value} requires a prior operation result ID`,
  ).toBeTruthy();
  return materialized.split("{resultId}").join(String(resultId));
}

async function assertReadback(
  page: Page,
  origin: string,
  journey: Journey,
  operationName: string,
  requestUrl: string,
  resultId: unknown,
  readback: Readback,
  variables: TemplateVariables,
  expectedQuoteId?: string,
) {
  const readbackPath = interpolatePath(readback.url, resultId, variables);
  const readbackUrl = new URL(readbackPath, origin).toString();
  const readbackHeaders = operationalRequestHeaders(
    journey.baseUrlEnv,
    readbackUrl,
  );
  const readbackResponse = await fetchOperationalSurface(
    page.context().request,
    journey.baseUrlEnv,
    readbackUrl,
    {
      headers: readbackHeaders,
    },
  );
  expect(
    readbackResponse.ok(),
    `${journey.id}/${operationName} readback`,
  ).toBeTruthy();
  expectCandidateRevision(
    readbackResponse.headers(),
    `${journey.id}/${operationName} readback`,
  );
  const readbackBody = (await readbackResponse.json()) as unknown;
  if (journey.surface === "referral")
    expect(valueAtPath(readbackBody, "ok")).toBe(true);
  expect(valueAtPath(readbackBody, readback.idPath)).toBe(resultId);
  if (expectedQuoteId !== undefined)
    expect(
      valueAtPath(readbackBody, "data.quote.quoteId") === expectedQuoteId,
      "History must identify the booking made with this quote",
    ).toBe(true);
  const readbackState = valueAtPath(readbackBody, readback.statePath);
  expect(readbackState, `${journey.id}/${operationName} readback state`).toBe(
    readback.expectedState,
  );
  record({
    kind: "mutation-readback",
    journey: journey.id,
    surface: journey.surface,
    actorScope: journey.actorScope,
    operation: operationName,
    requestUrl,
    resultId,
    readbackUrl: readbackResponse.url(),
    readbackState,
  });
}

async function assertControlAbsent(
  page: Page,
  journey: Journey,
  operation: AbsenceOperation,
) {
  await expect(
    page.locator(operation.control),
    `${journey.id}/${operation.name} must not be offered`,
  ).toHaveCount(0);
  record({
    kind: "control-absence",
    journey: journey.id,
    surface: journey.surface,
    actorScope: journey.actorScope,
    operation: operation.name,
    control: operation.control,
  });
}

// The trip page already has orderId before cancellation. Only the selected
// order on the destination screen can establish that navigation has finished.
function matchesResultPage(
  url: URL,
  origin: string,
  journey: Journey,
  operation: RequestOperation,
  previousId: unknown,
  variables: TemplateVariables,
) {
  const ids = url.searchParams.getAll(operation.resultIdQueryParam!);
  const single = (key: string, value: string) =>
    url.searchParams.getAll(key).length === 1 &&
    url.searchParams.get(key) === value;
  return (
    url.origin === new URL(origin).origin &&
    url.pathname === new URL(journey.route, origin).pathname &&
    single("state", "handoff") &&
    single("screen", operation.resultPage!.screen) &&
    single("entryHost", String(variables.referralEntryHost)) &&
    ids.length === 1 &&
    !!ids[0]?.trim() &&
    (operation.resultPage!.screen === "trip" || ids[0] === previousId)
  );
}

async function runMutation(
  page: Page,
  origin: string,
  journey: Journey,
  operation: RequestOperation,
  control: Locator,
  previousId: unknown,
  variables: TemplateVariables,
) {
  const label = `${journey.id}/${operation.name}`;
  const timeout = operationalBrowserResponseTimeout(page, interactionTimeoutMs);
  const path = interpolatePath(
    operation.requestUrlIncludes,
    previousId,
    variables,
  );
  const destination = operation.resultPage;
  const param = operation.resultIdQueryParam;
  const source = param ? new URL(page.url()) : undefined;
  if (param && !destination) throw new Error(`${label} missing result page`);
  if (param && source && destination?.screen === "cancelled") {
    expect(source.searchParams.getAll("screen")).toEqual(["trip"]);
    const ids = source.searchParams.getAll(param);
    expect(
      ids.length === 1 && ids[0] === previousId,
      "Cancel the trip just created",
    ).toBe(true);
  }
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === operation.requestMethod &&
      (destination
        ? response.url() === new URL(path, origin).href
        : response.url().includes(path)),
    { timeout },
  );
  // Chromium can discard a fetch body as soon as location.assign commits.
  // For referral use the resulting page plus authenticated history. For
  // non-navigating responses keep reading JSON before awaiting the click.
  const [response, body] = await Promise.all([
    responsePromise.then((response) => {
      expect(response.ok(), `${label} response`).toBeTruthy();
      expectCandidateRevision(response.headers(), `${label} response`);
      return response;
    }),
    param
      ? null
      : responsePromise.then((response) => response.json() as Promise<unknown>),
    control.click({ noWaitAfter: true, timeout: interactionTimeoutMs }),
  ]);
  let resultId: unknown;
  let quoteId: string | undefined;
  if (param && destination) {
    if (destination.screen === "trip") {
      let submitted: unknown;
      try {
        submitted = response.request().postDataJSON()?.quoteId;
      } catch {
        // The booking payload also contains the passenger's addresses.
        throw new Error("Invalid booking payload");
      }
      if (typeof submitted !== "string" || !submitted.trim())
        throw new Error("Booking did not submit a quote ID");
      quoteId = submitted;
    }
    const matches = (url: URL) =>
      url.href !== source?.href &&
      matchesResultPage(url, origin, journey, operation, previousId, variables);
    await page.waitForURL(matches, { timeout, waitUntil: "domcontentloaded" });
    // The cancelled title also renders before history arrives. Require the
    // cancellation-time row, which only a loaded cancelled trip can render.
    await expect(page.locator(destination.ready), `${label} ready`).toBeVisible(
      { timeout },
    );
    const target = new URL(page.url());
    expect(matches(target), `${label} result location`).toBe(true);
    resultId = target.searchParams.get(param);
  } else {
    resultId = valueAtPath(body, operation.resultIdPath!);
  }
  expect(resultId, `${label} result ID`).toBeTruthy();
  await assertReadback(
    page,
    origin,
    journey,
    operation.name,
    response.url(),
    resultId,
    operation.readback!,
    variables,
    quoteId,
  );
  return resultId;
}

type FirstReferralVisit = {
  visitKey: string; // SHA-256 of the server-issued, owner-bound recoveryScope; not a credential.
  recoveryScope: string; // RAM only; compared against authenticated session readbacks.
  handoffId: string; // RAM only; never journal this identifier.
  entryHost: string;
  subject?: OperationalReferralSubject; // Issued subject + canonical entry, RAM only.
  fee?: {
    disclosureVersion: string;
    contentHash: string;
    acknowledgedAt: string;
  };
};

function referralSession(
  body: unknown,
  visit: FirstReferralVisit,
  active: boolean,
) {
  const root = body as {
    ok?: unknown;
    session?: {
      handoffId?: unknown;
      recoveryScope?: unknown;
      partnerEntrySlug?: unknown;
      entryHost?: unknown;
      identityActive?: unknown;
      consent?: { grantedAt?: string | null; bundleVersion?: string };
    };
    data?: {
      active?: unknown;
      session?: { recoveryScope?: unknown };
      identity?: {
        recovery_scope?: unknown;
        handoff_id?: unknown;
        entry_host?: unknown;
        partner_entry_slug?: unknown;
        identity_active?: unknown;
      };
    };
  } | null;
  const session = root?.session;
  expect(root?.ok).toBe(true);
  expect(
    session?.handoffId === visit.handoffId,
    "same referral handoffId",
  ).toBe(true);
  expect(
    session?.recoveryScope === visit.recoveryScope,
    "same referral recoveryScope",
  ).toBe(true);
  expect(session?.partnerEntrySlug).toBe("yuhe-residence");
  expect(
    session?.entryHost === visit.entryHost,
    "same referral entryHost",
  ).toBe(true);
  expect(session?.identityActive).toBe(active);
  expect(
    session?.consent?.grantedAt === null,
    "initial privacy consent must be absent",
  ).toBe(!active);
  if (!active)
    expect(
      session?.consent?.bundleVersion === null,
      "inactive bundle must be absent",
    ).toBe(true);
  if (active) {
    expect(root?.data?.active).toBe(true);
    expect(root?.data?.identity?.recovery_scope).toBe(visit.recoveryScope);
    expect(root?.data?.identity?.handoff_id).toBe(visit.handoffId);
    expect(root?.data?.identity?.partner_entry_slug).toBe("yuhe-residence");
    expect(root?.data?.identity?.entry_host).toBe(visit.entryHost);
    expect(root?.data?.identity?.identity_active).toBe(true);
    expect(root?.data?.session?.recoveryScope).toBe(visit.recoveryScope);
    expect(typeof session?.consent?.grantedAt).toBe("string");
    expect(
      Number.isFinite(Date.parse(String(session?.consent?.grantedAt))),
    ).toBe(true);
  }
  return {
    identityActive: active,
    privacyGranted: active,
    consentBundleVersion: active ? session?.consent?.bundleVersion : null,
  };
}

function referralFee(body: unknown) {
  const root = body as { ok?: unknown; data?: Record<string, unknown> } | null;
  expect(root?.ok).toBe(true);
  const data = root?.data;
  expect(data?.disclosureVersion).toBe(PASSENGER_FEE_DISCLOSURE_VERSION);
  expect(data?.contentHash).toBe(PASSENGER_FEE_CONTENT_HASH);
  expect(
    data?.acknowledgedAt === null ||
      (typeof data?.acknowledgedAt === "string" &&
        Number.isFinite(Date.parse(data.acknowledgedAt))),
  ).toBe(true);
  // Explicit allowlist: do not spread upstream additions into the journal.
  return {
    disclosureVersion: data!.disclosureVersion as string,
    contentHash: data!.contentHash as string,
    acknowledgedAt: data!.acknowledgedAt as string | null,
  };
}

async function prepareFirstReferralVisit(
  page: Page,
  origin: string,
  entryHost: string,
): Promise<FirstReferralVisit> {
  try {
    const issued = await prepareOperationalReferralHandoff(
      "yuhe-residence",
      entryHost,
    );
    const exchange = await page
      .context()
      .request.post(new URL("/api/referral/session", origin).toString(), {
        data: {
          action: "exchange",
          artifact: issued.artifact,
          entrySlug: "yuhe-residence",
          entryHost,
        },
        maxRedirects: 0,
      });
    expect(exchange.status()).toBe(200);
    expectCandidateRevision(exchange.headers(), "referral single-use exchange");
    const body = await exchange.json();
    expect(
      body?.nextPath ===
        "/embed/yuhe-residence?state=consent&entryHost=" +
          encodeURIComponent(entryHost),
    ).toBe(true);
    const scope = body?.session?.recoveryScope;
    expect(typeof scope === "string" && /^[a-f0-9]{64}$/.test(scope)).toBe(
      true,
    );
    const visit: FirstReferralVisit = {
      recoveryScope: scope,
      handoffId: issued.handoffId,
      entryHost,
      visitKey: createHash("sha256").update(scope).digest("hex"),
      subject: issued.subject,
    };
    referralSession(body, visit, false);
    record({
      kind: "referral-first-handoff-exchanged",
      visitKey: visit.visitKey,
      status: 200,
      path: "/api/referral/session",
      issuerPath: "/api/partner/ingress/referral-embed-handoff",
      issuerStatus: 201,
      entryPath: "/api/partner/entries/yuhe-residence",
      entryStatus: 200,
      identityActive: false,
    });
    return visit;
  } catch (error) {
    if (error instanceof OperationalReferralEvidenceError) throw error;
    throw new Error("Referral legal first-visit handoff/exchange failed");
  }
}

async function observeReferralRefusal(
  page: Page,
  origin: string,
  visit: FirstReferralVisit,
) {
  const writes: string[] = [];
  let phase = "before-refusal Ops authority/count";
  const observe = (request: import("@playwright/test").Request) => {
    const url = new URL(request.url());
    if (
      url.origin === new URL(origin).origin &&
      request.method() === "POST" &&
      url.pathname.startsWith("/api/referral/")
    )
      writes.push(url.pathname);
  };
  // Observe before click and keep observing through readback/after0/return to
  // consent. No grant, fees, quote or booking POST belongs in this interval.
  page.on("request", observe);
  try {
    expect(
      visit.subject?.entrySlug === "yuhe-residence" &&
        visit.subject.entryHost === visit.entryHost,
    ).toBe(true);
    const before = await observeOperationalReferralZeroOrders(
      visit.subject!,
      "before-refusal",
    );
    record({ ...before, visitKey: visit.visitKey });
    const control = page.getByRole("link", { name: "暫不使用", exact: true });
    phase = "visible refusal and fallback";
    await expect(control).toBeVisible();
    const isFallback = (url: URL) =>
      url.origin === new URL(origin).origin &&
      url.pathname === "/embed/yuhe-residence" &&
      url.searchParams.get("state") === "fallback" &&
      url.searchParams.get("entryHost") === visit.entryHost;
    const navigation = page.waitForURL(isFallback, {
      timeout: interactionTimeoutMs,
    });
    void navigation.catch(() => {});
    await control.click({ noWaitAfter: true });
    await navigation;
    // Next Link may have prefetched its RSC response. Read the reached route
    // independently rather than requiring a second navigation network event.
    expect(isFallback(new URL(page.url()))).toBe(true);
    const fallback = await page.request.get(page.url(), { maxRedirects: 0 });
    expect(fallback.status()).toBe(200);
    expectCandidateRevision(fallback.headers(), "referral refusal fallback");
    phase = "inactive active-route rejection";
    const active = await page.request.get(
      new URL("/api/referral/active", origin).toString(),
      { maxRedirects: 0 },
    );
    expect(active.status()).toBe(401);
    expectCandidateRevision(active.headers(), "referral inactive active route");
    const rejected = await active.json();
    expect(
      rejected?.ok === false &&
        rejected?.error?.code === "REFERRAL_SESSION_REQUIRED",
    ).toBe(true);
    // Existing development endpoint reads the signed inactive cookie FIRST.
    // No cookie clearing, new context, second issuance or artifact replay.
    phase = "same-subject inactive readback";
    const read = await page
      .context()
      .request.post(new URL("/api/referral/session", origin).toString(), {
        data: {
          action: "demo-bootstrap",
          entrySlug: "yuhe-residence",
          entryHost: visit.entryHost,
        },
        maxRedirects: 0,
      });
    expect(read.status()).toBe(200);
    expectCandidateRevision(
      read.headers(),
      "referral same-subject inactive readback",
    );
    const readBody = await read.json();
    expect(
      readBody?.nextPath ===
        "/embed/yuhe-residence?state=consent&entryHost=" +
          encodeURIComponent(visit.entryHost),
    ).toBe(true);
    const inactive = referralSession(readBody, visit, false);
    record({
      kind: "referral-first-refusal-inactive-readback",
      visitKey: visit.visitKey,
      path: "/api/referral/session",
      status: 200,
      ...inactive,
    });
    phase = "after-refusal Ops authority/count";
    const after = await observeOperationalReferralZeroOrders(
      visit.subject!,
      "after-refusal",
    );
    expect(after.subjectKey).toBe(before.subjectKey);
    record({ ...after, visitKey: visit.visitKey });
    phase = "return to original consent control without writes";
    const returned = await navigate(
      page,
      origin,
      "/embed/yuhe-residence?state=consent&entryHost=" +
        encodeURIComponent(visit.entryHost),
    );
    expect(returned?.status()).toBe(200);
    expectCandidateRevision(
      returned?.headers() ?? {},
      "referral refusal return to consent",
    );
    await expect(
      page.locator(
        "form[action='/api/referral/session'] button[type='submit']",
      ),
    ).toBeVisible();
    expect(
      writes.length,
      "refusal interval must contain no browser referral POST",
    ).toBe(0);
    record({
      kind: "referral-first-refusal",
      visitKey: visit.visitKey,
      path: "/embed/yuhe-residence",
      status: 200,
      state: "fallback",
      activePath: "/api/referral/active",
      activeStatus: 401,
      activeError: "REFERRAL_SESSION_REQUIRED",
      grantConsentPosts: 0,
      bookingPosts: 0,
      semantics: "navigation-only-no-server-refusal-record",
    });
  } catch (error) {
    // Never attach a response body, subject, cookie, artifact or assertion diff.
    if (error instanceof OperationalReferralEvidenceError) throw error;
    throw new Error(`Referral same-subject refusal evidence failed: ${phase}`);
  } finally {
    page.off("request", observe);
  }
}

async function observeReferralPrivacyConsent(
  page: Page,
  origin: string,
  visit: FirstReferralVisit,
  control: Locator,
  navigation: Promise<void>,
) {
  const url = new URL("/api/referral/session", origin).toString();
  const submitted = page.waitForResponse(
    (response) =>
      response.url() === url && response.request().method() === "POST",
  );
  void navigation.catch(() => {}); // Consume a navigation failure if POST rejects first.
  await control.click({ noWaitAfter: true });
  const post = await submitted;
  // The native form completes POST with a 303 GET destination, not JSON consent.
  expect(post.status()).toBe(303);
  expectCandidateRevision(post.headers(), "referral privacy POST");
  record({
    kind: "referral-first-privacy-post",
    visitKey: visit.visitKey,
    status: post.status(),
    path: "/api/referral/session",
    outcome: "native-form-redirect",
  });
  await navigation;
  const read = await page.request.get(url, { maxRedirects: 0 });
  expect(read.status()).toBe(200);
  expectCandidateRevision(read.headers(), "referral privacy canonical GET");
  const state = referralSession(await read.json(), visit, true);
  record({
    kind: "referral-first-privacy-readback",
    visitKey: visit.visitKey,
    status: read.status(),
    path: "/api/referral/session",
    ...state,
  });
}

async function observeReferralReturn(
  page: Page,
  origin: string,
  visit: FirstReferralVisit,
) {
  expect(
    visit.fee,
    "first fee POST and canonical GET must precede return",
  ).toBeDefined();
  // Same Playwright context, signed session cookie and owner-bound canonical
  // readback. Reject any new bootstrap/consent/fee write during return.
  const unexpectedWrites: string[] = [];
  const watchReturn = (request: import("@playwright/test").Request) => {
    const url = new URL(request.url());
    if (
      request.method() === "POST" &&
      url.origin === new URL(origin).origin &&
      ["/api/referral/session", "/api/referral/fees"].includes(url.pathname)
    )
      unexpectedWrites.push(url.pathname);
  };
  page.on("request", watchReturn);
  try {
    const routeResponse = await navigate(
      page,
      origin,
      "/embed/yuhe-residence?state=handoff&screen=book&entryHost=" +
        encodeURIComponent(visit.entryHost),
    );
    expect(routeResponse?.status()).toBe(200);
    expectCandidateRevision(
      routeResponse?.headers() ?? {},
      "referral return route",
    );
    const sessionResponse = await page.request.get(
      new URL("/api/referral/session", origin).toString(),
      { maxRedirects: 0 },
    );
    expect(sessionResponse.status()).toBe(200);
    expectCandidateRevision(
      sessionResponse.headers(),
      "referral returning session GET",
    );
    const state = referralSession(await sessionResponse.json(), visit, true);
    const read = await page.request.get(
      new URL("/api/referral/fees", origin).toString(),
      { maxRedirects: 0 },
    );
    expect(read.status()).toBe(200);
    expectCandidateRevision(read.headers(), "referral returning fee GET");
    const persisted = referralFee(await read.json());
    expect(persisted).toEqual(visit.fee);
    expect(
      unexpectedWrites,
      "return must not re-bootstrap or re-acknowledge",
    ).toEqual([]);
    record({
      kind: "referral-same-owner-return",
      visitKey: visit.visitKey,
      sessionStatus: sessionResponse.status(),
      feeStatus: read.status(),
      sessionPath: "/api/referral/session",
      feePath: "/api/referral/fees",
      ...state,
      ...persisted,
    });
  } finally {
    page.off("request", watchReturn);
  }
}

async function runSteps(
  page: Page,
  origin: string,
  steps: JourneyStep[],
  lastResultId: unknown,
  variables: TemplateVariables,
  visit?: FirstReferralVisit,
) {
  for (const step of steps) {
    if (step.kind === "referral-fees") {
      const url = new URL("/api/referral/fees", origin).toString();
      const response = await page.request.get(url, { maxRedirects: 0 });
      expect(response.status()).toBe(200);
      expectCandidateRevision(response.headers(), "referral fee initial GET");
      const initial = referralFee(await response.json());
      expect(
        initial.acknowledgedAt,
        "returning fee consent is not first consent",
      ).toBeNull();
      expect(
        visit,
        "first-visit fee proof needs the setup owner",
      ).toBeDefined();
      record({
        kind: "referral-first-fee-initial",
        visitKey: visit!.visitKey,
        status: response.status(),
        path: "/api/referral/fees",
        ...initial,
      });
      const submitted = page.waitForResponse(
        (item) => item.url() === url && item.request().method() === "POST",
      );
      const control = page.locator(step.control);
      await expect(control).toBeVisible();
      await control.click();
      const post = await submitted;
      expect(post.status()).toBe(200);
      expectCandidateRevision(post.headers(), "referral fee first POST");
      const ack = referralFee(await post.json());
      expect(ack.acknowledgedAt).not.toBeNull();
      record({
        kind: "referral-first-fee-post",
        visitKey: visit!.visitKey,
        status: post.status(),
        path: "/api/referral/fees",
        ...ack,
      });
      const read = await page.request.get(url, { maxRedirects: 0 });
      expect(read.status()).toBe(200);
      expectCandidateRevision(read.headers(), "referral fee canonical GET");
      const persisted = referralFee(await read.json());
      expect(persisted).toEqual(ack);
      visit!.fee = { ...ack, acknowledgedAt: ack.acknowledgedAt! };
      record({
        kind: "referral-first-fee-readback",
        visitKey: visit!.visitKey,
        status: read.status(),
        path: "/api/referral/fees",
        ...persisted,
      });
      continue;
    }
    if (step.kind === "navigate") {
      await navigate(
        page,
        origin,
        interpolatePath(step.path, lastResultId, variables),
      );
      continue;
    }

    const control = page.locator(step.control).first();
    await expect(control, `${step.control} must be visible`).toBeVisible({
      timeout: interactionTimeoutMs,
    });
    await waitForHydration(control);
    if (step.kind === "fill") {
      const value = materializeString(step.value, variables);
      await control.fill(value);
      await expect(
        control,
        `${step.control} must keep the filled value`,
      ).toHaveValue(value);
    } else {
      await control.click();
    }
  }
}

async function installBrowserSession(
  page: Page,
  journey: Journey,
  origin: string,
  variables: TemplateVariables,
) {
  const session = journey.browserSession;
  if (!session) {
    return;
  }

  const token = requiredEnvironmentValue(session.tokenEnv);
  variables[session.templateVariable] = token;
  await page.context().addCookies([
    {
      name: session.cookieName,
      value: token,
      url: origin,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  record({
    kind: "browser-session",
    journey: journey.id,
    surface: journey.surface,
    actorScope: journey.actorScope,
    tokenSource: session.tokenEnv,
  });
}

function installEnvironmentVariables(
  journey: Journey,
  variables: TemplateVariables,
) {
  for (const [name, envName] of Object.entries(
    journey.environmentVariables ?? {},
  )) {
    variables[name] = requiredEnvironmentValue(envName);
  }
}

let fleetSession: PreparedOperationalFleetSession | undefined;
test.afterEach(async ({ page }) => {
  await finishOperationalBrowserRequests(page);
});
test.beforeAll(async () => {
  fleetSession = await prepareOperationalFleetSession(
    manifest.fleetApplicationSetup,
  );
  record({ kind: "fleet-application-session", ...fleetSession.metadata });
});

test.afterAll(async () => {
  try {
    await fleetSession?.cleanup();
    if (fleetSession)
      record({
        kind: "fleet-application-session-cleanup",
        ...fleetSession.metadata,
        outcome:
          fleetSession.metadata.source === "provided-session"
            ? "provided-session-preserved"
            : "own-session-key-entry-revoked",
      });
  } catch (error) {
    if (fleetSession)
      record({
        kind: "fleet-application-session-cleanup",
        ...fleetSession.metadata,
        outcome: "failed",
      });
    throw error;
  } finally {
    evidenceJournal.flush();
  }
});

test("requires a single immutable candidate SHA and complete formal journey manifest", () => {
  expect(
    candidateSha,
    "DRTS_CANDIDATE_SHA is mandatory; URL-only smoke is not release evidence.",
  ).toMatch(/^[0-9a-f]{7,64}$/i);
  expect(manifest.version).toBe(2);
  expect(
    manifest.candidateSha,
    "candidate manifest must bind its executable operations to one SHA",
  ).toBe(candidateSha);
  expect(
    manifest.journeys
      .filter((journey) => journey.firstVisitConsentEvidence)
      .map(({ id, firstVisitConsentEvidence }) => [
        id,
        firstVisitConsentEvidence,
      ]),
  ).toEqual([
    ["referral-create-read-cancel-receipt", "privacy-fee-return-same-owner"],
  ]);
  expect(
    manifest.journeys
      .filter((journey) => journey.firstVisitRefusalEvidence)
      .map(({ id, firstVisitRefusalEvidence }) => [
        id,
        firstVisitRefusalEvidence,
      ]),
  ).toEqual([
    [
      "referral-create-read-cancel-receipt",
      "fallback-inactive-same-subject-zero-orders",
    ],
  ]);
  expect(manifest.journeys.map(({ id }) => id)).toEqual([
    "referral-create-read-cancel-receipt",
    "enterprise-create-read-update-cancel",
    "fleet-submit-read-withdraw-resubmit",
    "admin-review-approve-readback",
    "tenant-ops-dispatch-intent",
    "bank-statement-download",
    "channel-statement-download",
  ]);

  for (const journey of manifest.journeys) {
    expect(journey.actorScope, `${journey.id} actor scope`).not.toEqual("");
    if (journey.browserSession) {
      expect(journey.browserSession.cookieName).not.toEqual("");
      expect(journey.browserSession.tokenEnv).not.toEqual("");
      expect(journey.browserSession.templateVariable).not.toEqual("");
    }
    expect(
      journey.operations.length,
      `${journey.id} operations`,
    ).toBeGreaterThan(0);
    for (const operation of journey.operations) {
      expect(operation.name, `${journey.id} operation name`).not.toEqual("");
      expect(operation.control, `${journey.id} operation control`).not.toEqual(
        "",
      );
      if (operation.kind === "intent") {
        expect(operation.targetBaseUrlEnv).not.toEqual("");
        expect(operation.expectedPathPattern).not.toEqual("");
        continue;
      }

      if (operation.kind === "absence") {
        continue;
      }

      if (operation.kind === "navigation") {
        expect(operation.expectedPath).not.toEqual("");
        expect(Object.keys(operation.expectedQuery).length).toBeGreaterThan(0);
        if (operation.readback) {
          expect(operation.readback.url).not.toEqual("");
          expect(operation.readback.idPath).not.toEqual("");
          expect(operation.readback.statePath).not.toEqual("");
          expect(operation.readback.expectedState).not.toBeUndefined();
        }
        continue;
      }

      expect(operation.requestUrlIncludes).not.toEqual("");
      expect(operation.requestMethod).not.toEqual("");
      if (operation.responseKind === "download") {
        expect(operation.expectedContentTypeIncludes).not.toEqual("");
        continue;
      }

      expect(operation.resultIdPath).toBeTruthy();
      if (operation.resultIdQueryParam) {
        expect(journey.surface).toBe("referral");
        expect(operation.resultIdQueryParam).toBe("orderId");
        expect(operation.resultPage?.screen).toBe(
          operation.name === "create" ? "trip" : "cancelled",
        );
        expect(operation.resultPage?.ready).toBeTruthy();
      }
      expect(operation.readback).toBeDefined();
      expect(operation.readback?.url).not.toEqual("");
      expect(operation.readback?.idPath).not.toEqual("");
      expect(operation.readback?.statePath).not.toEqual("");
      expect(operation.readback?.expectedState).not.toBeUndefined();
    }
  }

  expect(manifest.documentAcceptance).toBeDefined();
  expect(manifest.documentAcceptance.id).toBe(
    "c125-document-storage-scan-readback-role-matrix",
  );
  expect(manifest.documentAcceptance.baseUrlEnv).toBe(
    "DRTS_DEV_FLEET_PARTNER_PORTAL_BASE_URL",
  );
  expect(manifest.documentAcceptance.setup.length).toBeGreaterThan(0);

  const driverSetupPaths: Array<{ id: string; body: unknown }> = [];
  for (const journey of manifest.journeys) {
    for (const step of journey.setup ?? []) {
      if (
        (!step.kind || step.kind === "http") &&
        isOperationalDriverCreateSetup(step.method, step.path)
      ) {
        driverSetupPaths.push({ id: journey.id, body: step.body });
      }
    }
  }
  for (const step of manifest.documentAcceptance.setup) {
    if (
      (!step.kind || step.kind === "http") &&
      isOperationalDriverCreateSetup(step.method, step.path)
    ) {
      driverSetupPaths.push({
        id: manifest.documentAcceptance.id,
        body: step.body,
      });
    }
  }
  expect(driverSetupPaths.map(({ id }) => id)).toEqual([
    "fleet-submit-read-withdraw-resubmit",
    "admin-review-approve-readback",
    "c125-document-storage-scan-readback-role-matrix",
  ]);
  for (const entry of driverSetupPaths) {
    assertSafeOperationalDriverContactFixture(
      entry.body,
      `${entry.id} manifest driver setup`,
    );
  }
});

// Signed handoff/session traffic must never enter trace request snapshots.
// The synchronous allowlisted journal remains the durable referral evidence.
const journeyTests = {
  standard: test,
  private: test.extend({ trace: "off", screenshot: "off" }),
};
for (const journey of manifest.journeys) {
  const test = journey.firstVisitRefusalEvidence
    ? journeyTests.private
    : journeyTests.standard;
  test(`${journey.id} executes its declared operational contract`, async ({
    page,
  }) => {
    const origin = requiredOrigin(journey.baseUrlEnv);
    const variables: TemplateVariables = {
      runId: `${journey.id}-${Date.now().toString(36)}`,
    };
    installEnvironmentVariables(journey, variables);
    const io = await installOperationalBrowserHeaders(page, journey.baseUrlEnv);
    io?.recordPhases(record);
    await installBrowserSession(page, journey, origin, variables);
    const visit = journey.firstVisitRefusalEvidence
      ? await prepareFirstReferralVisit(
          page,
          origin,
          String(variables.referralEntryHost),
        )
      : undefined;
    // Normal setup now reads the already exchanged signed session. It must not
    // issue another random Demo identity or silently replace our known subject.
    let bootstrap: APIResponse | undefined;
    const request = page.context().request;
    const setupRequest = visit
      ? new Proxy(request, {
          get(target, key) {
            if (key === "fetch")
              return async (...args: Parameters<typeof target.fetch>) => {
                const response = await target.fetch(...args);
                if (
                  args[0] ===
                    new URL("/api/referral/session", origin).toString() &&
                  args[1]?.method === "POST"
                )
                  bootstrap = response;
                return response;
              };
            const value: unknown = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          },
        })
      : request;
    await runSetup({ request: setupRequest, record }, journey, variables);
    if (visit) {
      expect(
        bootstrap,
        "normal setup must read the exchanged session",
      ).toBeDefined();
      expect(bootstrap!.status()).toBe(200);
      expectCandidateRevision(
        bootstrap!.headers(),
        "referral existing Demo session",
      );
      const state = referralSession(await bootstrap!.json(), visit, false);
      record({
        kind: "referral-first-privacy-initial",
        visitKey: visit.visitKey,
        status: bootstrap!.status(),
        path: "/api/referral/session",
        ...state,
      });
    }
    await navigate(
      page,
      origin,
      interpolatePath(journey.route, null, variables),
    );
    if (visit) {
      await expect(
        page.locator(
          "form[action='/api/referral/session'] button[type='submit']",
        ),
      ).toBeVisible();
      const preConsent = await page.request.get(
        new URL("/api/referral/session", origin).toString(),
        { maxRedirects: 0 },
      );
      expect(preConsent.status()).toBe(401);
      expectCandidateRevision(
        preConsent.headers(),
        "referral unconsented session GET",
      );
      record({
        kind: "referral-first-privacy-inactive-read",
        visitKey: visit.visitKey,
        status: preConsent.status(),
        path: "/api/referral/session",
      });
    }

    if (visit) await observeReferralRefusal(page, origin, visit);

    let lastResultId: unknown = null;
    for (const operation of journey.operations) {
      if (operation.kind === "intent") {
        const control = page.locator(operation.control).first();
        await expect(
          control,
          `${journey.id}/${operation.name} control`,
        ).toBeVisible({
          timeout: interactionTimeoutMs,
        });
        const href = await control.getAttribute("href");
        expect(href, `${journey.id}/${operation.name} target`).toBeTruthy();
        const target = new URL(href as string, origin);
        expect(
          target.origin,
          `${journey.id}/${operation.name} target origin`,
        ).toBe(new URL(requiredOrigin(operation.targetBaseUrlEnv)).origin);
        expect(
          target.pathname,
          `${journey.id}/${operation.name} target path`,
        ).toMatch(new RegExp(operation.expectedPathPattern));
        record({
          kind: "cross-app-intent",
          journey: journey.id,
          surface: journey.surface,
          actorScope: journey.actorScope,
          operation: operation.name,
          target: target.toString(),
        });
        continue;
      }

      if (operation.kind === "absence") {
        await assertControlAbsent(page, journey, operation);
        continue;
      }

      await runSteps(
        page,
        origin,
        operation.before ?? [],
        lastResultId,
        variables,
        visit,
      );
      const activeControl = page.locator(operation.control).first();
      await expect(
        activeControl,
        `${journey.id}/${operation.name} control after preconditions`,
      ).toBeVisible({ timeout: interactionTimeoutMs });
      await waitForHydration(activeControl);

      if (operation.kind === "navigation") {
        const expectedQuery = Object.fromEntries(
          Object.entries(operation.expectedQuery).map(([key, value]) => [
            key,
            interpolateOperationValue(value, lastResultId, variables),
          ]),
        );
        const navigation = page.waitForURL(
          (url) => {
            if (
              url.origin !== new URL(origin).origin ||
              url.pathname !== operation.expectedPath
            ) {
              return false;
            }
            return Object.entries(expectedQuery).every(
              ([key, value]) => url.searchParams.get(key) === value,
            );
          },
          { timeout: interactionTimeoutMs },
        );
        if (visit && operation.name === "explicit-consent")
          await observeReferralPrivacyConsent(
            page,
            origin,
            visit,
            activeControl,
            navigation,
          );
        else {
          await activeControl.click({ noWaitAfter: true });
          await navigation;
        }
        // URL convergence plus authority readback is the contract. Some target
        // screens keep background requests open and never become network-idle.
        const target = page.url();
        if (operation.readback) {
          await assertReadback(
            page,
            origin,
            journey,
            operation.name,
            target,
            lastResultId,
            operation.readback,
            variables,
          );
        }
        record({
          kind: "navigation",
          journey: journey.id,
          surface: journey.surface,
          actorScope: journey.actorScope,
          operation: operation.name,
          target,
        });
        continue;
      }

      if (operation.responseKind === "download") {
        const downloadPromise = page.waitForEvent("download", {
          timeout: interactionTimeoutMs,
        });
        await activeControl.click({ noWaitAfter: true });
        const download = await downloadPromise;
        expect(
          await download.failure(),
          `${journey.id}/${operation.name} download failure`,
        ).toBeNull();
        expect(
          (await download.createReadStream()) !== null,
          `${journey.id}/${operation.name} artifact stream`,
        ).toBeTruthy();

        const downloadUrl = download.url();
        const downloadHeaders = operationalRequestHeaders(
          journey.baseUrlEnv,
          downloadUrl,
        );
        const downloadResponse = await fetchOperationalSurface(
          page.context().request,
          journey.baseUrlEnv,
          downloadUrl,
          {
            headers: downloadHeaders,
          },
        );
        expect(
          downloadResponse.ok(),
          `${journey.id}/${operation.name} download response ok`,
        ).toBeTruthy();
        expectCandidateRevision(
          downloadResponse.headers(),
          `${journey.id}/${operation.name} download candidate revision`,
        );
        expect(
          downloadResponse.headers()["content-type"] ?? "",
          `${journey.id}/${operation.name} content type`,
        ).toContain(operation.expectedContentTypeIncludes as string);
        expect(
          downloadResponse.headers()["content-disposition"] ?? "",
          `${journey.id}/${operation.name} attachment`,
        ).toContain("attachment");

        record({
          kind: "download",
          journey: journey.id,
          surface: journey.surface,
          actorScope: journey.actorScope,
          operation: operation.name,
          requestUrl: downloadUrl,
          contentType: downloadResponse.headers()["content-type"],
        });
        continue;
      }

      lastResultId = await runMutation(
        page,
        origin,
        journey,
        operation,
        activeControl,
        lastResultId,
        variables,
      );
    }

    if (visit) await observeReferralReturn(page, origin, visit);
  });
}

test("c125-document-storage-scan-readback-role-matrix executes its declared document contract", async ({
  request,
}) => {
  const variables: TemplateVariables = {
    runId: `${manifest.documentAcceptance.id}-${Date.now().toString(36)}`,
  };
  await runOperationalDocumentAcceptance(
    { request, record },
    manifest.documentAcceptance,
    variables,
  );
});

for (const journey of manifest.journeys) {
  test(`${journey.id} route serves the candidate without fixture fallback`, async ({
    page,
  }) => {
    const origin = requiredOrigin(journey.baseUrlEnv);
    const variables: TemplateVariables = {
      runId: `${journey.id}-route-${Date.now().toString(36)}`,
    };
    installEnvironmentVariables(journey, variables);
    const io = await installOperationalBrowserHeaders(page, journey.baseUrlEnv);
    io?.recordPhases(record);
    await installBrowserSession(page, journey, origin, variables);
    await runSetup(
      { request: page.context().request, record },
      journey,
      variables,
    );
    const response = await page.goto(
      new URL(
        interpolatePath(journey.route, null, variables),
        origin,
      ).toString(),
      {
        waitUntil: "domcontentloaded",
      },
    );
    expect(response?.status(), `${journey.id} route`).toBeLessThan(400);
    expectCandidateRevision(response?.headers() ?? {}, `${journey.id} route`);
    await expect(
      page.locator("body"),
      `${journey.id} must not substitute a plausible fixture`,
    ).not.toContainText(
      /design sample data|preview fixture mode|fixture mode|demo fallback/i,
    );
    record({
      kind: "route",
      journey: journey.id,
      surface: journey.surface,
      url: page.url(),
      actorScope: journey.actorScope,
    });
  });
}

test("retired Concierge remains unreachable", async ({ request }) => {
  for (const retired of manifest.retiredSurfaces) {
    const response = await request.get(
      new URL(retired.path, requiredOrigin(retired.baseUrlEnv)).toString(),
    );
    expect(response.status(), `${retired.id} must remain retired`).toBe(404);
    record({
      kind: "retired-surface",
      surface: retired.id,
      url: response.url(),
      status: response.status(),
    });
  }
});
