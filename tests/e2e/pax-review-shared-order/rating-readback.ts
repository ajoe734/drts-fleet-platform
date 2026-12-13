import { expect, type Page } from "@playwright/test";

// apps/api/src/common/snake-case.interceptor.ts serializes every HTTP
// response as snake_case on the wire; the browser's ApiClient only converts
// it to camelCase in page JS after fetch (packages/api-client/src/index.ts
// deepToCamelCase). A captured raw network response here is still
// snake_case, so convert it the same way the rest of this e2e suite does.
export const camel = (value: any): any =>
  Array.isArray(value)
    ? value.map(camel)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value).map(([key, entry]) => [
            key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
            camel(entry),
          ]),
        )
      : value;

// Platform Admin renders in zh by default (apps/platform-admin-web/lib/i18n.tsx
// LanguageContext default), and each role's browser context here is created
// fresh with no stored locale preference, so these literal labels match.
const TRIP_FILTER_LABEL = "行程或訂單";
const APPLY_FILTER_LABEL = "套用篩選";
const QUEUE_SCREEN_ID = "P5-RATE-UI-01";
const DETAIL_SCREEN_ID = "P5-RATE-UI-02";
// apps/platform-admin-web/lib/platform-admin-client-factory.ts rewrites the
// rating-api.ts paths (/api/platform-admin/...) onto this control-plane-proxy
// prefix whenever the runtime api base URL starts with /control-plane-proxy.
const RATING_LIST_PATH =
  "/control-plane-proxy/platform-admin/multi-taxi-ratings";

export interface PlatformAdminRatingListItem {
  ratingId: string;
  orderId: string;
  tripId: string;
  driverId: string;
  score: 1 | 2 | 3 | 4 | 5;
  status: string;
  submittedAt: string;
  updatedAt: string;
}

/** The exact de-identified field set this task is authorized to read back
 * and attach as evidence. Raw rows from the real API also carry
 * driverDisplayName, tags, commentExcerpt/comment and passengerSubjectMasked
 * (apps/platform-admin-web/app/p5-ratings/rating-api.ts parseReviewRow /
 * getRatingReview); projecting through this fixed key list, rather than
 * passing the raw parsed object through, keeps those out of the JSON
 * checkpoints this suite attaches to the test report. */
function projectRatingListItem(
  raw: Record<string, unknown>,
): PlatformAdminRatingListItem {
  return {
    ratingId: raw.ratingId as string,
    orderId: raw.orderId as string,
    tripId: raw.tripId as string,
    driverId: raw.driverId as string,
    score: raw.score as 1 | 2 | 3 | 4 | 5,
    status: raw.status as string,
    submittedAt: raw.submittedAt as string,
    updatedAt: raw.updatedAt as string,
  };
}

/** Exact, de-identified record of a 401/403 Platform Admin rating-read
 * response: the HTTP status and, where the real API's error envelope
 * (apps/api/src/common/api-envelope.ts toApiErrorEnvelope) carries one, its
 * error code. No message/details are kept, since those may echo back
 * caller-supplied identifiers. */
export interface RatingApiReadGap {
  status: number;
  code: string | null;
}

/** Only this runner's realm/account lacking read authorization is a
 * documented, authorized "pending gap"; any other non-200 (500, 404, a
 * malformed response, ...) is a real defect in this task's own synthetic
 * order or in the real API, and must fail the test like any other wrong
 * response, not be swallowed as a permission gap. Matches
 * apps/platform-admin-web/app/p5-ratings/rating-api.ts
 * classifyRatingReadFailure's unauthenticated/forbidden mapping. */
const SCOPE_GAP_STATUSES: ReadonlySet<number> = new Set([401, 403]);

// The real error envelope's `code` is a static protocol constant
// (apps/api/src/common/api-envelope.ts toApiErrorEnvelope callers only ever
// pass fixed literals like "FORBIDDEN"/"UNAUTHENTICATED"). Restricting to
// this shape, rather than accepting any string the wire sent, keeps a
// dynamic/identifying value some other non-conforming responder might put in
// `code` out of the de-identified evidence this suite attaches.
const STATIC_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Pure parse of a 401/403 response body's error code, tolerant of a body
 * that failed to parse as JSON (passed in as null) or that doesn't carry the
 * real API's `{ error: { code } }` shape. Returns null for anything that
 * isn't a static protocol-shaped code, rather than passing an arbitrary
 * string through into attached evidence. */
export function parseRatingApiErrorCode(raw: unknown): string | null {
  if (raw === null || typeof raw !== "object") return null;
  const body = camel(raw) as { error?: { code?: unknown } };
  const code = body.error?.code;
  return typeof code === "string" && STATIC_ERROR_CODE_PATTERN.test(code)
    ? code
    : null;
}

export type RatingReadHttpDisposition =
  | { kind: "ok" }
  | { kind: "scope_gap"; failure: RatingApiReadGap }
  | {
      kind: "unexpected_error";
      failure: RatingApiReadGap;
      safeMessage: string;
    };

/** Pure split between 200 success, 401/403 authorized scope gaps, and any
 * other non-200 failure (500, 404, 400, ...). Non-200 failure diagnostics
 * include only the HTTP status and a static protocol-shaped error code — never
 * raw response text, message, details, or caller/persisted identifiers. */
export function classifyRatingReadHttpResponse(
  operation: "list" | "detail",
  status: number,
  rawBody: unknown,
): RatingReadHttpDisposition {
  if (status === 200) {
    return { kind: "ok" };
  }
  const code = parseRatingApiErrorCode(rawBody);
  const failure: RatingApiReadGap = { status, code };
  if (SCOPE_GAP_STATUSES.has(status)) {
    return { kind: "scope_gap", failure };
  }
  return {
    kind: "unexpected_error",
    failure,
    safeMessage:
      `Unexpected Platform Admin rating ${operation} HTTP ${status}` +
      (code ? ` (${code})` : ""),
  };
}

export interface PlatformAdminRatingListReadback {
  requestedTripId: string;
  totalItems: number;
  items: PlatformAdminRatingListItem[];
  uiRowVisible: boolean;
  /** Set instead of asserting a match when the real API answered this exact
   * request with 401 or 403 (for example this runner's realm/account
   * lacking multi_taxi_ratings:read scope); null on an ordinary 200 read.
   * Any other non-200 status fails the read immediately instead, since it
   * is not an authorized gap. */
  readFailure: RatingApiReadGap | null;
}

export interface PlatformAdminRatingDetailReadback {
  ratingId: string;
  rating: PlatformAdminRatingListItem | null;
  orderNo: string | null;
  uiDetailVisible: boolean;
  uiScoreVisible: boolean;
  /** See PlatformAdminRatingListReadback.readFailure. */
  readFailure: RatingApiReadGap | null;
}

export interface ParsedRatingListEnvelope {
  items: PlatformAdminRatingListItem[];
  totalItems: number;
}

/** Pure parse of the real snake_case list envelope into the camelCase,
 * de-identified shape this helper and the Platform Admin frontend both
 * operate on. Kept apart from the browser-driving functions below so it has
 * its own direct, socket-free regression coverage against a captured wire
 * fact. Only valid for a 200 envelope; callers must check status first. */
export function parseRatingListEnvelope(
  raw: unknown,
): ParsedRatingListEnvelope {
  const body = camel(raw) as {
    data: {
      items: Record<string, unknown>[];
      pageInfo: { totalItems: number };
    };
  };
  return {
    items: body.data.items.map(projectRatingListItem),
    totalItems: body.data.pageInfo.totalItems,
  };
}

export interface ParsedRatingDetailEnvelope {
  rating: PlatformAdminRatingListItem;
  orderNo: string | null;
}

/** Pure parse of the real snake_case detail envelope; see
 * parseRatingListEnvelope. */
export function parseRatingDetailEnvelope(
  raw: unknown,
): ParsedRatingDetailEnvelope {
  const body = camel(raw) as {
    data: { rating: Record<string, unknown>; orderNo: string | null };
  };
  return {
    rating: projectRatingListItem(body.data.rating),
    orderNo: body.data.orderNo,
  };
}

async function openRatingQueue(page: Page, platformAdminOrigin: string) {
  await page.goto(`${platformAdminOrigin}/p5-ratings`);
  await expect(
    page.locator(`main[data-screen-id="${QUEUE_SCREEN_ID}"]`),
  ).toBeVisible();
}

/** Drive the real ordinary Platform Admin queue search (fill + apply), the
 * same control an operator uses, and read back its actual API response and
 * rendered row for one trip or order identifier.
 *
 * `page` must be a dedicated page (not the caller's primary ops tab): see
 * verifyPlatformAdminOriginalTripReadback / verifyHistoricalPlatformAdminReadback. */
export async function readPlatformAdminRatingListByTrip(
  page: Page,
  platformAdminOrigin: string,
  tripId: string,
): Promise<PlatformAdminRatingListReadback> {
  await openRatingQueue(page, platformAdminOrigin);
  await page.getByLabel(TRIP_FILTER_LABEL, { exact: true }).fill(tripId);
  const listResponse = page.waitForResponse(
    (response) => {
      const url = new URL(response.url());
      return (
        url.pathname === RATING_LIST_PATH &&
        url.searchParams.get("tripOrOrder") === tripId &&
        response.request().method() === "GET"
      );
    },
    { timeout: 30_000 },
  );
  await page
    .getByRole("button", { name: APPLY_FILTER_LABEL, exact: true })
    .click();
  const response = await listResponse;
  if (response.status() !== 200) {
    const disposition = classifyRatingReadHttpResponse(
      "list",
      response.status(),
      await response.json().catch(() => null),
    );
    if (disposition.kind === "scope_gap") {
      return {
        requestedTripId: tripId,
        totalItems: 0,
        items: [],
        uiRowVisible: false,
        readFailure: disposition.failure,
      };
    }
    expect(
      response.status(),
      disposition.kind === "unexpected_error"
        ? disposition.safeMessage
        : `Unexpected Platform Admin rating list HTTP ${response.status()}`,
    ).toBe(200);
  }
  const { items, totalItems } = parseRatingListEnvelope(await response.json());
  const firstItem = items[0];
  let uiRowVisible = false;
  if (firstItem) {
    const row = page
      .getByRole("table")
      .locator("tr", { hasText: firstItem.tripId })
      .filter({ hasText: firstItem.orderId })
      .filter({ hasText: firstItem.driverId })
      .filter({ hasText: `${firstItem.score} ★` });
    try {
      await expect(row.first()).toBeVisible({ timeout: 10_000 });
      uiRowVisible = true;
    } catch {
      uiRowVisible = false;
    }
  }
  return {
    requestedTripId: tripId,
    totalItems,
    items,
    uiRowVisible,
    readFailure: null,
  };
}

/** Open the real ordinary Platform Admin review-detail screen for one rating
 * and read back its actual API response and rendered fields.
 *
 * `page` must be a dedicated page (not the caller's primary ops tab): see
 * verifyPlatformAdminOriginalTripReadback / verifyHistoricalPlatformAdminReadback. */
export async function readPlatformAdminRatingDetail(
  page: Page,
  platformAdminOrigin: string,
  ratingId: string,
): Promise<PlatformAdminRatingDetailReadback> {
  const encodedRatingId = encodeURIComponent(ratingId);
  const detailResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname ===
        `${RATING_LIST_PATH}/${encodedRatingId}` &&
      response.request().method() === "GET",
    { timeout: 30_000 },
  );
  await page.goto(`${platformAdminOrigin}/p5-ratings/${encodedRatingId}`);
  const response = await detailResponse;
  if (response.status() !== 200) {
    const disposition = classifyRatingReadHttpResponse(
      "detail",
      response.status(),
      await response.json().catch(() => null),
    );
    if (disposition.kind === "scope_gap") {
      return {
        ratingId,
        rating: null,
        orderNo: null,
        uiDetailVisible: false,
        uiScoreVisible: false,
        readFailure: disposition.failure,
      };
    }
    expect(
      response.status(),
      disposition.kind === "unexpected_error"
        ? disposition.safeMessage
        : `Unexpected Platform Admin rating detail HTTP ${response.status()}`,
    ).toBe(200);
  }
  const { rating, orderNo } = parseRatingDetailEnvelope(await response.json());
  const main = page.locator(`main[data-screen-id="${DETAIL_SCREEN_ID}"]`);
  // apps/platform-admin-web/app/p5-ratings/components/rating-review-detail.tsx
  // keeps rendering this main element through loading/error states, so its
  // mere presence doesn't prove the real detail loaded; wait for the actual
  // rendered facts (ratingId, tripId, orderNo ?? orderId, driverId) instead,
  // with Playwright's own auto-waiting rather than a single synchronous
  // isVisible().
  let uiDetailVisible = false;
  try {
    await expect(
      main.getByText(rating.ratingId, { exact: true }).first(),
    ).toBeVisible({
      timeout: 10_000,
    });
    await expect(
      main.getByText(rating.tripId, { exact: true }).first(),
    ).toBeVisible({
      timeout: 10_000,
    });
    await expect(
      main.getByText(orderNo ?? rating.orderId, { exact: true }).first(),
    ).toBeVisible({ timeout: 10_000 });
    await expect(
      main.getByText(rating.driverId, { exact: true }).first(),
    ).toBeVisible({ timeout: 10_000 });
    uiDetailVisible = true;
  } catch {
    uiDetailVisible = false;
  }
  // apps/platform-admin-web/app/p5-ratings/components/rating-review-detail.tsx
  // renders the score as the literal "{score} ★" text, same as the queue row.
  let uiScoreVisible = false;
  try {
    await expect(
      main.getByText(`${rating.score} ★`, { exact: true }).first(),
    ).toBeVisible({ timeout: 10_000 });
    uiScoreVisible = true;
  } catch {
    uiScoreVisible = false;
  }
  return {
    ratingId,
    rating,
    orderNo,
    uiDetailVisible,
    uiScoreVisible,
    readFailure: null,
  };
}

export interface OriginalTripReadbackExpectation {
  /** The canonical rating trip id: the completed driver task id, not the
   * dispatch assignment id that preceded it. */
  tripId: string;
  /** The dispatch assignment id for the same trip; must differ from tripId. */
  assignmentId: string;
  orderId: string;
  driverId: string;
  score: 1 | 2 | 3 | 4 | 5;
}

export interface OriginalTripReadbackResult {
  tripId: string;
  found: boolean;
  totalItems: number;
  matchedRatingId: string | null;
  matchedScore: (1 | 2 | 3 | 4 | 5) | null;
  list: PlatformAdminRatingListReadback;
  detail: PlatformAdminRatingDetailReadback | null;
  tripIdDistinctFromAssignmentId: boolean;
  /** Set, instead of asserting a match, when this runner's Platform Admin
   * read came back 401/403 (for example missing multi_taxi_ratings:read
   * scope for this realm/account). Any other non-200 status is a real
   * defect in the synthetic order this run just created and fails the step
   * directly instead of reaching this field. */
  gap: string | null;
}

function readGapMessage(tripId: string, failure: RatingApiReadGap): string {
  return (
    `Platform Admin read for tripOrOrder=${tripId} returned HTTP ${failure.status}` +
    (failure.code ? ` (${failure.code})` : "") +
    "; this runner may lack multi_taxi_ratings:read scope or realm access."
  );
}

/** Verify that the ordinary Platform Admin /p5-ratings search and detail
 * screens read back the exact same rating the real passenger submitted for
 * one completed trip, found by the trip's canonical id (the completed driver
 * task id persisted on the rating; see apps/api/src/modules/multi-taxi
 * resolveRatingTripIdentity), not the dispatch assignment id that preceded
 * it. Asserts an exact, unique match; callers must only use this for an
 * identifier that is known to exist.
 *
 * Drives a dedicated page opened from `ops`'s own browser context (same
 * session/cookies) rather than navigating `ops` itself, so the caller's own
 * ops tab stays on whatever ordinary-workspace screen it was already on
 * (compare visitActualAuditDestination in the demo spec, which does the
 * same for its own Platform Admin audit tab). */
export async function verifyPlatformAdminOriginalTripReadback(
  ops: Page,
  platformAdminOrigin: string,
  expectation: OriginalTripReadbackExpectation,
): Promise<OriginalTripReadbackResult> {
  expect(expectation.tripId).not.toBe(expectation.assignmentId);
  const page = await ops.context().newPage();
  try {
    const list = await readPlatformAdminRatingListByTrip(
      page,
      platformAdminOrigin,
      expectation.tripId,
    );
    if (list.readFailure) {
      return {
        tripId: expectation.tripId,
        found: false,
        totalItems: 0,
        matchedRatingId: null,
        matchedScore: null,
        list,
        detail: null,
        tripIdDistinctFromAssignmentId: false,
        gap: readGapMessage(expectation.tripId, list.readFailure),
      };
    }
    expect(list.totalItems, JSON.stringify(list)).toBe(1);
    expect(list.items).toHaveLength(1);
    const row = list.items[0]!;
    expect(row).toMatchObject({
      tripId: expectation.tripId,
      orderId: expectation.orderId,
      driverId: expectation.driverId,
      score: expectation.score,
    });
    expect(row.tripId).not.toBe(expectation.assignmentId);
    expect(list.uiRowVisible).toBe(true);
    const detail = await readPlatformAdminRatingDetail(
      page,
      platformAdminOrigin,
      row.ratingId,
    );
    if (detail.readFailure) {
      return {
        tripId: expectation.tripId,
        found: true,
        totalItems: list.totalItems,
        matchedRatingId: row.ratingId,
        matchedScore: row.score,
        list,
        detail,
        tripIdDistinctFromAssignmentId: row.tripId !== expectation.assignmentId,
        gap: readGapMessage(row.ratingId, detail.readFailure),
      };
    }
    expect(detail.rating).toMatchObject({
      ratingId: row.ratingId,
      tripId: expectation.tripId,
      orderId: expectation.orderId,
      driverId: expectation.driverId,
      score: expectation.score,
    });
    expect(detail.uiDetailVisible).toBe(true);
    expect(detail.uiScoreVisible).toBe(true);
    return {
      tripId: expectation.tripId,
      found: true,
      totalItems: list.totalItems,
      matchedRatingId: row.ratingId,
      matchedScore: row.score,
      list,
      detail,
      tripIdDistinctFromAssignmentId: row.tripId !== expectation.assignmentId,
      gap: null,
    };
  } finally {
    await page.close();
  }
}

export type HistoricalReadbackSampleSource =
  | "authorized_default"
  | "single_override";

export interface HistoricalReadbackSample {
  label: string;
  sampleSource: HistoricalReadbackSampleSource;
  tripId: string;
  orderId: string;
  ratingId?: string | null;
  driverId: string | null;
  score: (1 | 2 | 3 | 4 | 5) | null;
}

const VALID_SCORES = ["1", "2", "3", "4", "5"] as const;

/** Already explicitly authorized synthetic shared-dev samples from the
 * 2026-11-19 shared-dev operational run 44610538859 (commit 134df5cc4a43,
 * artifact 14576401033):
 * - shared_A-20261119: order 580e0ebf-c1e6-41c4-93dc-449bd92a010f, initially
 *   assigned to pax-review-driver-b then reassigned to and completed by
 *   pax-review-driver-a (assignment 6c7e412a-2ae4-4fd6-946b-a55f9563c35b,
 *   completed driver task / E-04 trip 85f7a59f-ee43-4734-869a-42f2aa1031ae),
 *   rated 5 stars.
 * - shared_B-20261119: order 98e6e9fd-c986-4985-8339-3b00ee977e92
 *   (O-4afd07d5-daab-445b-ae56-8f570b29bddc), assigned to and completed by
 *   pax-review-driver-a (assignment 59ac5668-5e3c-4685-9393-ab1b7e60feaa,
 *   completed driver task / E-04 trip f034e18a-ac90-421a-9163-6f02ff8bf071),
 *   rated 1 star (rating 8336e413-296c-43da-8fe6-e71a7924f760, low-rating
 *   contact_requested=true).
 * This task must not mint new accounts, orders, or deployments, so the
 * historical half of this readback reuses these existing authorized
 * identifiers and exact original completed-driver / score / rating facts. */
const AUTHORIZED_HISTORICAL_SAMPLES: readonly HistoricalReadbackSample[] = [
  {
    label: "shared_A-20261119",
    sampleSource: "authorized_default",
    tripId: "85f7a59f-ee43-4734-869a-42f2aa1031ae",
    orderId: "580e0ebf-c1e6-41c4-93dc-449bd92a010f",
    ratingId: null,
    driverId: "pax-review-driver-a",
    score: 5,
  },
  {
    label: "shared_B-20261119",
    sampleSource: "authorized_default",
    tripId: "f034e18a-ac90-421a-9163-6f02ff8bf071",
    orderId: "98e6e9fd-c986-4985-8339-3b00ee977e92",
    ratingId: "8336e413-296c-43da-8fe6-e71a7924f760",
    driverId: "pax-review-driver-a",
    score: 1,
  },
];

/** The chair may confirm a different, equivalent pre-existing record for
 * this run instead of the default 2026-11-19 samples (for example if that
 * realm is unavailable to this runner); PAX_REVIEW_HISTORICAL_* overrides
 * them with a single diagnosable sample (marked sampleSource="single_override",
 * never counted as verifying both authorized default samples). */
export function readHistoricalReadbackSamples(): HistoricalReadbackSample[] {
  const tripId = process.env.PAX_REVIEW_HISTORICAL_TRIP_ID?.trim();
  const orderId = process.env.PAX_REVIEW_HISTORICAL_ORDER_ID?.trim();
  if (tripId && orderId) {
    const rawScore = process.env.PAX_REVIEW_HISTORICAL_SCORE?.trim();
    const score = (
      rawScore && (VALID_SCORES as readonly string[]).includes(rawScore)
        ? Number(rawScore)
        : null
    ) as (1 | 2 | 3 | 4 | 5) | null;
    return [
      {
        label: "chair-confirmed-equivalent-record",
        sampleSource: "single_override",
        tripId,
        orderId,
        ratingId: process.env.PAX_REVIEW_HISTORICAL_RATING_ID?.trim() || null,
        driverId: process.env.PAX_REVIEW_HISTORICAL_DRIVER_ID?.trim() || null,
        score,
      },
    ];
  }
  return [...AUTHORIZED_HISTORICAL_SAMPLES];
}

export interface HistoricalReadbackSampleResult {
  label: string;
  sampleSource: HistoricalReadbackSampleSource;
  configuredSampleCount: number;
  authorizedDefaultSampleCount: number;
  tripId: string;
  found: boolean;
  totalItems: number;
  matchedRatingId: string | null;
  driverIdObserved: string | null;
  detailDriverIdObserved: string | null;
  driverIdMatchesExpectation: boolean | null;
  scoreObserved: (1 | 2 | 3 | 4 | 5) | null;
  detailScoreObserved: (1 | 2 | 3 | 4 | 5) | null;
  scoreMatchesExpectation: boolean | null;
  listAndDetailConsistent: boolean;
  verified: boolean;
  gap: string | null;
}

/** Prove the same exact-trip readback also resolves pre-existing historical
 * orders, not only orders this run just created. Every configured sample is
 * checked item-by-item (both authorized 2026-11-19 defaults, or a single
 * chair-authorized override marked sampleSource="single_override"):
 * - 401/403 responses or 0-row lookups are recorded as explicit, de-identified
 *   pending gaps (verified=false) rather than fabricated passes; other non-200
 *   statuses fail immediately via readPlatformAdminRatingListByTrip /
 *   readPlatformAdminRatingDetail.
 * - List and detail ratingId, orderId, canonical tripId, driverId, and score
 *   must all agree with each other (and render visibly on the queue and detail
 *   UI); any discrepancy fails with a concrete, de-identified safe failure.
 * - Any non-null authorized expectation for driverId or score must match both
 *   list and detail; mismatches fail with a concrete safe failure rather than
 *   returning gap=null. Null expectations remain unchecked
 *   (driverIdMatchesExpectation / scoreMatchesExpectation = null,
 *   verified = false, explicit gap) without fabricating a pass. */
export async function verifyHistoricalPlatformAdminReadback(
  ops: Page,
  platformAdminOrigin: string,
): Promise<HistoricalReadbackSampleResult[]> {
  const samples = readHistoricalReadbackSamples();
  const configuredSampleCount = samples.length;
  const authorizedDefaultSampleCount = AUTHORIZED_HISTORICAL_SAMPLES.length;
  const results: HistoricalReadbackSampleResult[] = [];
  const failures: string[] = [];
  const page = await ops.context().newPage();
  try {
    for (const sample of samples) {
      const list = await readPlatformAdminRatingListByTrip(
        page,
        platformAdminOrigin,
        sample.tripId,
      );
      if (list.readFailure) {
        results.push({
          label: sample.label,
          sampleSource: sample.sampleSource,
          configuredSampleCount,
          authorizedDefaultSampleCount,
          tripId: sample.tripId,
          found: false,
          totalItems: 0,
          matchedRatingId: null,
          driverIdObserved: null,
          detailDriverIdObserved: null,
          driverIdMatchesExpectation: null,
          scoreObserved: null,
          detailScoreObserved: null,
          scoreMatchesExpectation: null,
          listAndDetailConsistent: false,
          verified: false,
          gap: `${readGapMessage(sample.tripId, list.readFailure)} (${sample.label}).`,
        });
        continue;
      }
      if (list.totalItems === 0 && list.items.length === 0) {
        results.push({
          label: sample.label,
          sampleSource: sample.sampleSource,
          configuredSampleCount,
          authorizedDefaultSampleCount,
          tripId: sample.tripId,
          found: false,
          totalItems: 0,
          matchedRatingId: null,
          driverIdObserved: null,
          detailDriverIdObserved: null,
          driverIdMatchesExpectation: null,
          scoreObserved: null,
          detailScoreObserved: null,
          scoreMatchesExpectation: null,
          listAndDetailConsistent: false,
          verified: false,
          gap:
            `Platform Admin search for tripOrOrder=${sample.tripId} ` +
            `(${sample.label}) returned no rows; this authorized historical ` +
            "sample may be outside this runner's realm or read scope.",
        });
        continue;
      }

      const sampleFailures: string[] = [];
      if (list.totalItems !== 1 || list.items.length !== 1) {
        sampleFailures.push(
          `[${sample.label}] expected 1 rating list row for tripId=${sample.tripId}, got totalItems=${list.totalItems}, items=${list.items.length}`,
        );
        failures.push(...sampleFailures);
        continue;
      }

      const row = list.items[0]!;
      if (!row.ratingId) {
        sampleFailures.push(
          `[${sample.label}] list ratingId missing for tripId=${sample.tripId}`,
        );
        failures.push(...sampleFailures);
        continue;
      }
      if (row.tripId !== sample.tripId) {
        sampleFailures.push(
          `[${sample.label}] list tripId mismatch: expected=${sample.tripId}, list=${row.tripId}`,
        );
      }
      if (row.orderId !== sample.orderId) {
        sampleFailures.push(
          `[${sample.label}] list orderId mismatch: expected=${sample.orderId}, list=${row.orderId}`,
        );
      }
      if (!list.uiRowVisible) {
        sampleFailures.push(
          `[${sample.label}] queue row UI not visible for tripId=${row.tripId}, orderId=${row.orderId}, driverId=${row.driverId}, score=${row.score}`,
        );
      }

      const detail = await readPlatformAdminRatingDetail(
        page,
        platformAdminOrigin,
        row.ratingId,
      );
      if (detail.readFailure) {
        const expectedRatingId = sample.ratingId ?? null;
        if (expectedRatingId !== null && row.ratingId !== expectedRatingId) {
          sampleFailures.push(
            `[${sample.label}] expected ratingId mismatch: expected=${expectedRatingId}, list=${row.ratingId}, detail=unavailable(HTTP ${detail.readFailure.status})`,
          );
        }
        const listDriverMatches =
          sample.driverId === null ? null : row.driverId === sample.driverId;
        const listScoreMatches =
          sample.score === null ? null : row.score === sample.score;
        if (listDriverMatches === false) {
          sampleFailures.push(
            `[${sample.label}] expected driverId mismatch: expected=${sample.driverId}, list=${row.driverId}, detail=unavailable(HTTP ${detail.readFailure.status})`,
          );
        }
        if (listScoreMatches === false) {
          sampleFailures.push(
            `[${sample.label}] expected score mismatch: expected=${sample.score}, list=${row.score}, detail=unavailable(HTTP ${detail.readFailure.status})`,
          );
        }
        if (sampleFailures.length > 0) {
          failures.push(...sampleFailures);
          continue;
        }
        results.push({
          label: sample.label,
          sampleSource: sample.sampleSource,
          configuredSampleCount,
          authorizedDefaultSampleCount,
          tripId: sample.tripId,
          found: true,
          totalItems: list.totalItems,
          matchedRatingId: row.ratingId,
          driverIdObserved: row.driverId,
          detailDriverIdObserved: null,
          driverIdMatchesExpectation: listDriverMatches,
          scoreObserved: row.score,
          detailScoreObserved: null,
          scoreMatchesExpectation: listScoreMatches,
          listAndDetailConsistent: false,
          verified: false,
          gap: `${readGapMessage(row.ratingId, detail.readFailure)} (${sample.label}).`,
        });
        continue;
      }

      const detailRating = detail.rating;
      if (!detailRating) {
        sampleFailures.push(
          `[${sample.label}] detail rating payload missing for ratingId=${row.ratingId}`,
        );
        failures.push(...sampleFailures);
        continue;
      }

      if (detailRating.ratingId !== row.ratingId) {
        sampleFailures.push(
          `[${sample.label}] list/detail ratingId mismatch: list=${row.ratingId}, detail=${detailRating.ratingId}`,
        );
      }
      const expectedRatingId = sample.ratingId ?? null;
      if (
        expectedRatingId !== null &&
        (row.ratingId !== expectedRatingId ||
          detailRating.ratingId !== expectedRatingId)
      ) {
        sampleFailures.push(
          `[${sample.label}] expected ratingId mismatch: expected=${expectedRatingId}, list=${row.ratingId}, detail=${detailRating.ratingId}`,
        );
      }
      if (
        detailRating.tripId !== sample.tripId ||
        detailRating.tripId !== row.tripId
      ) {
        sampleFailures.push(
          `[${sample.label}] list/detail tripId mismatch: expected=${sample.tripId}, list=${row.tripId}, detail=${detailRating.tripId}`,
        );
      }
      if (
        detailRating.orderId !== sample.orderId ||
        detailRating.orderId !== row.orderId
      ) {
        sampleFailures.push(
          `[${sample.label}] list/detail orderId mismatch: expected=${sample.orderId}, list=${row.orderId}, detail=${detailRating.orderId}`,
        );
      }
      if (detailRating.driverId !== row.driverId) {
        sampleFailures.push(
          `[${sample.label}] list/detail driverId mismatch: list=${row.driverId}, detail=${detailRating.driverId}`,
        );
      }
      if (detailRating.score !== row.score) {
        sampleFailures.push(
          `[${sample.label}] list/detail score mismatch: list=${row.score}, detail=${detailRating.score}`,
        );
      }
      if (!detail.uiDetailVisible) {
        sampleFailures.push(
          `[${sample.label}] detail UI not visible for ratingId=${detailRating.ratingId}, tripId=${detailRating.tripId}, driverId=${detailRating.driverId}`,
        );
      }
      if (!detail.uiScoreVisible) {
        sampleFailures.push(
          `[${sample.label}] detail score UI not visible for ratingId=${detailRating.ratingId}, score=${detailRating.score}`,
        );
      }

      const driverIdMatchesExpectation =
        sample.driverId === null
          ? null
          : row.driverId === sample.driverId &&
            detailRating.driverId === sample.driverId;
      const scoreMatchesExpectation =
        sample.score === null
          ? null
          : row.score === sample.score && detailRating.score === sample.score;

      if (driverIdMatchesExpectation === false) {
        sampleFailures.push(
          `[${sample.label}] expected driverId mismatch: expected=${sample.driverId}, list=${row.driverId}, detail=${detailRating.driverId}`,
        );
      }
      if (scoreMatchesExpectation === false) {
        sampleFailures.push(
          `[${sample.label}] expected score mismatch: expected=${sample.score}, list=${row.score}, detail=${detailRating.score}`,
        );
      }

      if (sampleFailures.length > 0) {
        failures.push(...sampleFailures);
        continue;
      }

      const uncheckedFields: string[] = [];
      if (sample.driverId === null) uncheckedFields.push("driverId");
      if (sample.score === null) uncheckedFields.push("score");
      const verified =
        driverIdMatchesExpectation === true && scoreMatchesExpectation === true;
      const gap =
        uncheckedFields.length > 0
          ? `Expected ${uncheckedFields.join(" and ")} not configured (null) for ${sample.label}; list and detail matched each other, but expectation verification remains unchecked.`
          : null;

      results.push({
        label: sample.label,
        sampleSource: sample.sampleSource,
        configuredSampleCount,
        authorizedDefaultSampleCount,
        tripId: sample.tripId,
        found: true,
        totalItems: list.totalItems,
        matchedRatingId: row.ratingId,
        driverIdObserved: row.driverId,
        detailDriverIdObserved: detailRating.driverId,
        driverIdMatchesExpectation,
        scoreObserved: row.score,
        detailScoreObserved: detailRating.score,
        scoreMatchesExpectation,
        listAndDetailConsistent: true,
        verified,
        gap,
      });
    }

    if (failures.length > 0) {
      const summary = failures.join("; ");
      expect(
        summary,
        `Historical Platform Admin rating readback failed: ${summary}`,
      ).toBe("");
    }
  } finally {
    await page.close();
  }
  return results;
}
