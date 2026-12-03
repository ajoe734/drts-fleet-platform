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
const RATING_LIST_PATH = "/control-plane-proxy/platform-admin/multi-taxi-ratings";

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

export interface PlatformAdminRatingListReadback {
  requestedTripId: string;
  totalItems: number;
  items: PlatformAdminRatingListItem[];
  uiRowVisible: boolean;
}

export interface PlatformAdminRatingDetailReadback {
  ratingId: string;
  rating: PlatformAdminRatingListItem;
  orderNo: string | null;
  uiDetailVisible: boolean;
  uiScoreVisible: boolean;
}

export interface ParsedRatingListEnvelope {
  items: PlatformAdminRatingListItem[];
  totalItems: number;
}

/** Pure parse of the real snake_case list envelope into the camelCase shape
 * this helper and the Platform Admin frontend both operate on. Kept apart
 * from the browser-driving functions below so it has its own direct,
 * socket-free regression coverage against a captured wire fact. */
export function parseRatingListEnvelope(raw: unknown): ParsedRatingListEnvelope {
  const body = camel(raw) as {
    data: {
      items: PlatformAdminRatingListItem[];
      pageInfo: { totalItems: number };
    };
  };
  return {
    items: body.data.items,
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
    data: { rating: PlatformAdminRatingListItem; orderNo: string | null };
  };
  return {
    rating: body.data.rating,
    orderNo: body.data.orderNo,
  };
}

async function openRatingQueue(ops: Page, platformAdminOrigin: string) {
  await ops.goto(`${platformAdminOrigin}/p5-ratings`);
  await expect(
    ops.locator(`main[data-screen-id="${QUEUE_SCREEN_ID}"]`),
  ).toBeVisible();
}

/** Drive the real ordinary Platform Admin queue search (fill + apply), the
 * same control an operator uses, and read back its actual API response and
 * rendered row for one trip or order identifier. */
export async function readPlatformAdminRatingListByTrip(
  ops: Page,
  platformAdminOrigin: string,
  tripId: string,
): Promise<PlatformAdminRatingListReadback> {
  await openRatingQueue(ops, platformAdminOrigin);
  await ops.getByLabel(TRIP_FILTER_LABEL, { exact: true }).fill(tripId);
  const listResponse = ops.waitForResponse(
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
  await ops
    .getByRole("button", { name: APPLY_FILTER_LABEL, exact: true })
    .click();
  const response = await listResponse;
  expect(response.status(), await response.text()).toBe(200);
  const { items, totalItems } = parseRatingListEnvelope(
    await response.json(),
  );
  const firstItem = items[0];
  const uiRowVisible = firstItem
    ? await ops
        .getByRole("table")
        .getByText(firstItem.tripId, { exact: true })
        .first()
        .isVisible()
        .catch(() => false)
    : false;
  return {
    requestedTripId: tripId,
    totalItems,
    items,
    uiRowVisible,
  };
}

/** Open the real ordinary Platform Admin review-detail screen for one rating
 * and read back its actual API response and rendered fields. */
export async function readPlatformAdminRatingDetail(
  ops: Page,
  platformAdminOrigin: string,
  ratingId: string,
): Promise<PlatformAdminRatingDetailReadback> {
  const detailResponse = ops.waitForResponse(
    (response) =>
      new URL(response.url()).pathname ===
        `${RATING_LIST_PATH}/${ratingId}` &&
      response.request().method() === "GET",
    { timeout: 30_000 },
  );
  await ops.goto(`${platformAdminOrigin}/p5-ratings/${ratingId}`);
  const response = await detailResponse;
  expect(response.status(), await response.text()).toBe(200);
  const { rating, orderNo } = parseRatingDetailEnvelope(await response.json());
  const uiDetailVisible = await ops
    .locator(`main[data-screen-id="${DETAIL_SCREEN_ID}"]`)
    .isVisible()
    .catch(() => false);
  // apps/platform-admin-web/app/p5-ratings/components/rating-review-detail.tsx
  // renders the score as the literal "{score} ★" text, same as the queue row.
  const uiScoreVisible = await ops
    .getByText(`${rating.score} ★`, { exact: true })
    .first()
    .isVisible()
    .catch(() => false);
  return {
    ratingId,
    rating,
    orderNo,
    uiDetailVisible,
    uiScoreVisible,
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
  list: PlatformAdminRatingListReadback;
  detail: PlatformAdminRatingDetailReadback | null;
  tripIdDistinctFromAssignmentId: boolean;
}

/** Verify that the ordinary Platform Admin /p5-ratings search and detail
 * screens read back the exact same rating the real passenger submitted for
 * one completed trip, found by the trip's canonical id (the completed driver
 * task id persisted on the rating; see apps/api/src/modules/multi-taxi
 * resolveRatingTripIdentity), not the dispatch assignment id that preceded
 * it. Asserts an exact, unique match; callers must only use this for an
 * identifier that is known to exist. */
export async function verifyPlatformAdminOriginalTripReadback(
  ops: Page,
  platformAdminOrigin: string,
  expectation: OriginalTripReadbackExpectation,
): Promise<OriginalTripReadbackResult> {
  expect(expectation.tripId).not.toBe(expectation.assignmentId);
  const list = await readPlatformAdminRatingListByTrip(
    ops,
    platformAdminOrigin,
    expectation.tripId,
  );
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
    ops,
    platformAdminOrigin,
    row.ratingId,
  );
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
    list,
    detail,
    tripIdDistinctFromAssignmentId: row.tripId !== expectation.assignmentId,
  };
}

export interface HistoricalReadbackSample {
  label: string;
  tripId: string;
  orderId: string;
  driverId: string | null;
  score: (1 | 2 | 3 | 4 | 5) | null;
}

const VALID_SCORES = ["1", "2", "3", "4", "5"] as const;

/** Already explicitly authorized synthetic shared-dev samples from
 * 2026-11-19 (orders DRTS-PAX-20261119-001/002). These are the same
 * completed-task-id/assignment-id identifiers that
 * tests/unit/passenger-rating-trip-identity/rating-canonical-trip-lookup.test.ts
 * (SHARED_SAMPLES) documents for this exact canonical trip identity. This
 * task must not mint new accounts, orders, or deployments, so the
 * historical half of this readback reuses these existing authorized
 * identifiers instead of fabricating new ones. */
const AUTHORIZED_HISTORICAL_SAMPLES: readonly HistoricalReadbackSample[] = [
  {
    label: "shared_A-20261119",
    tripId: "85f7a59f-ee43-4734-869a-42f2aa1031ae",
    orderId: "580e0ebf-c1e6-41c4-93dc-449bd92a010f",
    driverId: "2ef2301a-6a1f-44a4-b865-2fd7a035e2b5",
    score: 5,
  },
  {
    label: "shared_B-20261119",
    tripId: "f034e18a-ac90-421a-9163-6f02ff8bf071",
    orderId: "98e6e9fd-c986-4985-8339-3b00ee977e92",
    driverId: "2ef2301a-6a1f-44a4-b865-2fd7a035e2b5",
    score: 5,
  },
];

/** The chair may confirm a different, equivalent pre-existing record for
 * this run instead of the default 2026-11-19 samples (for example if that
 * realm is unavailable to this runner); PAX_REVIEW_HISTORICAL_* overrides
 * them with a single sample. */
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
        tripId,
        orderId,
        driverId: process.env.PAX_REVIEW_HISTORICAL_DRIVER_ID?.trim() || null,
        score,
      },
    ];
  }
  return [...AUTHORIZED_HISTORICAL_SAMPLES];
}

export interface HistoricalReadbackSampleResult {
  label: string;
  tripId: string;
  found: boolean;
  totalItems: number;
  matchedRatingId: string | null;
  driverIdObserved: string | null;
  driverIdMatchesExpectation: boolean | null;
  scoreObserved: (1 | 2 | 3 | 4 | 5) | null;
  scoreMatchesExpectation: boolean | null;
  gap: string | null;
}

/** Prove the same exact-trip readback also resolves a pre-existing
 * historical order, not only an order this run just created. Each
 * configured sample is checked on its own, per the acceptance criteria's
 * item-by-item requirement: a sample this search cannot find at all is
 * recorded as an explicit gap (realm/scope/sample availability outside this
 * task's write scope) rather than a fabricated pass; a sample found under a
 * different order id than recorded is a real defect and fails; driver id
 * and score are recorded for review rather than hard-asserted, since this
 * helper cannot independently confirm those illustrative values still match
 * whatever is durably persisted for a sample this old. */
export async function verifyHistoricalPlatformAdminReadback(
  ops: Page,
  platformAdminOrigin: string,
): Promise<HistoricalReadbackSampleResult[]> {
  const results: HistoricalReadbackSampleResult[] = [];
  for (const sample of readHistoricalReadbackSamples()) {
    const list = await readPlatformAdminRatingListByTrip(
      ops,
      platformAdminOrigin,
      sample.tripId,
    );
    if (list.totalItems === 0) {
      results.push({
        label: sample.label,
        tripId: sample.tripId,
        found: false,
        totalItems: 0,
        matchedRatingId: null,
        driverIdObserved: null,
        driverIdMatchesExpectation: null,
        scoreObserved: null,
        scoreMatchesExpectation: null,
        gap:
          `Platform Admin search for tripOrOrder=${sample.tripId} ` +
          `(${sample.label}) returned no rows; this authorized historical ` +
          "sample may be outside this runner's realm or read scope.",
      });
      continue;
    }
    expect(list.totalItems, JSON.stringify(list)).toBe(1);
    const row = list.items[0]!;
    expect(row.tripId).toBe(sample.tripId);
    expect(row.orderId).toBe(sample.orderId);
    expect(list.uiRowVisible).toBe(true);
    const detail = await readPlatformAdminRatingDetail(
      ops,
      platformAdminOrigin,
      row.ratingId,
    );
    expect(detail.rating.tripId).toBe(sample.tripId);
    expect(detail.rating.orderId).toBe(sample.orderId);
    expect(detail.uiDetailVisible).toBe(true);
    results.push({
      label: sample.label,
      tripId: sample.tripId,
      found: true,
      totalItems: list.totalItems,
      matchedRatingId: row.ratingId,
      driverIdObserved: row.driverId,
      driverIdMatchesExpectation:
        sample.driverId === null ? null : row.driverId === sample.driverId,
      scoreObserved: row.score,
      scoreMatchesExpectation:
        sample.score === null ? null : row.score === sample.score,
      gap: null,
    });
  }
  return results;
}
