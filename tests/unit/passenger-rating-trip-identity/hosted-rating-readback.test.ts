import type { Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { PLATFORM_CURRENCY } from "@drts/contracts";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  accountSigningFixture,
  hostedPaymentEnabled,
  PaymentPostgresHarness,
} from "../pax-qa-20261009/payment-postgres-harness";
import {
  assignedRide,
  bookedRide,
  startRide,
  type BookingActor,
} from "../pax-booking-history-20261009/native-booking-actions-fixture";

vi.mock("@playwright/test", async () => {
  const { expect: vitestExpect } = await import("vitest");
  const playwrightExpect = (actual: unknown, message?: string) => {
    const base = vitestExpect(actual, message);
    return {
      toBe: (expected: unknown) => base.toBe(expected),
      toHaveLength: (expected: number) => base.toHaveLength(expected),
      toMatchObject: (expected: Record<string, unknown>) =>
        base.toMatchObject(expected),
      not: {
        toBe: (expected: unknown) => base.not.toBe(expected),
      },
      toBeVisible: async () => {
        const candidate = actual as {
          isVisible?: () => boolean;
          description?: string;
        };
        if (typeof candidate?.isVisible !== "function") {
          throw new Error(
            message ?? "Expected fake Playwright locator with isVisible()",
          );
        }
        if (!candidate.isVisible()) {
          throw new Error(
            message ??
              `Expected locator to be visible: ${candidate.description ?? "unknown"}`,
          );
        }
      },
    };
  };
  return { expect: playwrightExpect };
});

import {
  classifyRatingReadHttpResponse,
  parseRatingApiErrorCode,
  parseRatingDetailEnvelope,
  parseRatingListEnvelope,
  readHistoricalReadbackSamples,
  verifyHistoricalPlatformAdminReadback,
  verifyPlatformAdminOriginalTripReadback,
} from "../../e2e/pax-review-shared-order/rating-readback";

// This is the "existing authorized journey" readback proof for the hosted,
// production-schema half of PAX-RATING-SHARED-ORIGINAL-TRIP-READBACK-20261203:
// the same canonical trip identity that
// tests/unit/passenger-rating-trip-identity/rating-canonical-trip-lookup.test.ts
// exercises against an in-memory/SQLite stand-in, read back here through the
// real Postgres repository and the exact MultiTaxiService methods the
// Platform Admin /p5-ratings screens call
// (listPassengerRatingReviews/getPassengerRatingReview). Only runs where a
// real Postgres is available (GITHUB_ACTIONS CI); this task's own VM must
// not start product/database infrastructure, so this suite is a documented,
// explicit skip here and a real pass/fail in CI.
describe.skipIf(!hostedPaymentEnabled)(
  "PAX-RATING-SHARED-ORIGINAL-TRIP-READBACK-20261203: Platform Admin reads back one real completed trip by its canonical id",
  () => {
    const h = new PaymentPostgresHarness();
    const actors: BookingActor[] = [];
    const ownedServices: Array<{ onModuleDestroy(): Promise<void> | void }> =
      [];
    beforeAll(() => h.open(), 240000);
    beforeEach(async () => {
      accountSigningFixture();
      vi.stubEnv("REQUIRE_SMS_VERIFICATION", "false");
      vi.stubEnv("SCHEDULED_BOOKING_MIN_LEAD_TIME_MINUTES", "15");
      vi.stubEnv("MULTI_TAXI_DEFAULT_AUTHORIZATION_ID", "");
      vi.stubEnv("DRTS_INTERNAL_KEY", "");
      await h.reset();
    }, 30000);
    afterEach(async () => {
      for (const owned of ownedServices.splice(0))
        await owned.onModuleDestroy();
      for (const actor of actors.splice(0)) await actor.owned.onModuleDestroy();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }, 30000);
    afterAll(() => h.close(), 30000);
    const track = (actor: BookingActor) => {
      actors.push(actor);
      return actor;
    };

    // Call the real OwnedMobilityService.completeDriverTask with canonical
    // PLATFORM_CURRENCY ("TWD") so durable task_record.fare.currency matches
    // the multi_taxi_certificate completion event verified by
    // PaymentChargeSession.initialize (compare shared-order.hosted.test.ts).
    async function complete(actor: BookingActor, taskId: string) {
      return actor.owned.completeDriverTask(
        taskId,
        {
          completedAt: new Date().toISOString(),
          actualDistanceKm: 1.251,
          actualDurationSec: 60,
          fare: { amountMinor: 100, currency: PLATFORM_CURRENCY },
          proof: { photos: [] },
        },
        `hosted-rating-complete-${randomUUID()}`,
      );
    }

    async function completionEvent(orderId: string) {
      const row = await h.pool!.query(
        "SELECT payload FROM ops.driver_completion_outbox WHERE order_id=$1 AND effect_type='multi_taxi_certificate'",
        [orderId],
      );
      expect(row.rows).toHaveLength(1);
      return row.rows[0].payload.event;
    }

    it("lists and details a newly completed real trip by its canonical completed-task id, distinguishable from the dispatch assignment id, and also by order id/order number", async () => {
      const f = await bookedRide(h);
      track(f.actor);
      const assignment = await assignedRide(f.actor, f.orderId);
      expect(assignment.taskId).not.toBe(assignment.assignmentId);
      await startRide(f.actor, assignment.taskId);
      await complete(f.actor, assignment.taskId);
      await h.chargeService.onTripCompleted(await completionEvent(f.orderId));
      await h.chargeService.processOrder(f.orderId);
      expect((await h.state(f.orderId)).billing.status).toBe("captured");

      const services = await h.receiptServices();
      ownedServices.push(services.owned);
      await services.booking.rateRide(f.owner, f.orderId, {
        rideId: f.orderId,
        rating: 5,
      });

      const rows = (
        await h.pool!.query(
          "SELECT * FROM ops.passenger_trip_ratings WHERE order_id=$1",
          [f.orderId],
        )
      ).rows;
      expect(rows).toHaveLength(1);
      // A new rating stores the completed driver task, the trip id the E-04
      // receipt and Platform Admin both show; it is not the preceding
      // dispatch assignment id.
      expect(rows[0]).toMatchObject({
        order_id: f.orderId,
        trip_id: assignment.taskId,
        driver_id: f.actor.candidate.driverId,
        score: 5,
      });
      expect(rows[0].trip_id).not.toBe(assignment.assignmentId);

      const order = (await f.actor.repository.loadState()).orders.find(
        (candidate) => candidate.orderId === f.orderId,
      )!;

      const byTaskId = await services.multi.listPassengerRatingReviews({
        tripOrOrder: assignment.taskId,
      });
      expect(byTaskId.pageInfo.totalItems).toBe(1);
      expect(byTaskId.items).toHaveLength(1);
      expect(byTaskId.items[0]).toMatchObject({
        orderId: f.orderId,
        tripId: assignment.taskId,
        driverId: f.actor.candidate.driverId,
        score: 5,
      });
      const byTaskIdRow = byTaskId.items[0]!;
      expect(byTaskIdRow.tripId).not.toBe(assignment.assignmentId);
      const { ratingId } = byTaskIdRow;

      // The same real row is also reachable by its preceding dispatch
      // assignment id (the repository's tripOrOrder search joins
      // ops.phase1_driver_tasks on either column), but it is the same
      // ratingId, and the identity it reports back stays the completed
      // driver task id, never the assignment id.
      const byAssignmentId = await services.multi.listPassengerRatingReviews({
        tripOrOrder: assignment.assignmentId,
      });
      expect(byAssignmentId.pageInfo.totalItems).toBe(1);
      expect(byAssignmentId.items[0]).toMatchObject({
        ratingId,
        tripId: assignment.taskId,
      });

      const byOrderId = await services.multi.listPassengerRatingReviews({
        tripOrOrder: f.orderId,
      });
      expect(byOrderId.pageInfo.totalItems).toBe(1);
      expect(byOrderId.items[0]).toMatchObject({
        ratingId,
        tripId: assignment.taskId,
      });

      const byOrderNo = await services.multi.listPassengerRatingReviews({
        tripOrOrder: order.orderNo,
      });
      expect(byOrderNo.pageInfo.totalItems).toBe(1);
      expect(byOrderNo.items[0]).toMatchObject({
        ratingId,
        tripId: assignment.taskId,
      });

      const detail = await services.multi.getPassengerRatingReview(
        ratingId,
        false,
      );
      expect(detail.rating).toMatchObject({
        ratingId,
        orderId: f.orderId,
        tripId: assignment.taskId,
        driverId: f.actor.candidate.driverId,
        score: 5,
      });
      expect(detail.orderNo).toBe(order.orderNo);

      // Dual-role correlation: the same passenger's authority readback reports
      // the exact same ratingId, canonical tripId, driverId, and score.
      const passengerRide = await services.booking.getRide(f.owner, f.orderId);
      expect(passengerRide.rating).toMatchObject({
        ratingId,
        orderId: f.orderId,
        tripId: assignment.taskId,
        driverId: f.actor.candidate.driverId,
        score: 5,
      });
      expect(passengerRide.rating!.tripId).not.toBe(assignment.assignmentId);
    }, 45000);
  },
);

// Pure, socket-free regression: apps/api/src/common/snake-case.interceptor.ts
// serializes every production HTTP response as snake_case; the browser's
// ApiClient only converts it to camelCase in page JS after fetch
// (packages/api-client/src/index.ts deepToCamelCase). A Playwright network
// response captured directly, as readPlatformAdminRatingListByTrip and
// readPlatformAdminRatingDetail do, is still the raw snake_case wire body.
// Reading it as camelCase without converting would always read `undefined`
// fields here, so this fixes that bug at its exact boundary and runs
// locally without any DB, browser, or hosted environment.
describe("PAX-RATING-SHARED-ORIGINAL-TRIP-READBACK-20261203: rating-readback envelope parsing reads the real snake_case wire shape", () => {
  it("parses a synthetic snake_case list envelope into the camelCase fields the helper and UI rely on", () => {
    const wire = {
      success: true,
      data: {
        items: [
          {
            rating_id: "rating-wire-001",
            order_id: "order-wire-001",
            trip_id: "trip-wire-001",
            driver_id: "driver-wire-001",
            driver_display_name: "林怡君",
            score: 5,
            tags: ["clean_vehicle"],
            comment_excerpt: null,
            status: "active",
            submitted_at: "2026-11-19T12:24:10.000Z",
            updated_at: "2026-11-19T12:24:10.000Z",
          },
        ],
        page_info: {
          page: 1,
          page_size: 20,
          total_items: 1,
          total_pages: 1,
        },
        refresh: {
          generated_at: "2026-12-03T00:00:00.000Z",
          stale_after_ms: 300_000,
          stale: false,
        },
      },
      meta: { timestamp: "2026-12-03T00:00:00.000Z", request_id: "req-001" },
    };

    const { items, totalItems } = parseRatingListEnvelope(wire);

    expect(totalItems).toBe(1);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      ratingId: "rating-wire-001",
      orderId: "order-wire-001",
      tripId: "trip-wire-001",
      driverId: "driver-wire-001",
      score: 5,
      status: "active",
      submittedAt: "2026-11-19T12:24:10.000Z",
      updatedAt: "2026-11-19T12:24:10.000Z",
    });
    expect(Object.keys(items[0]!)).not.toContain("rating_id");
    // The real list row also carries driverDisplayName, tags and
    // commentExcerpt (apps/platform-admin-web/app/p5-ratings/rating-api.ts
    // parseReviewRow); this task's declared de-identified field set must not
    // leak them into attached evidence checkpoints.
    expect(Object.keys(items[0]!).sort()).toEqual(
      [
        "ratingId",
        "orderId",
        "tripId",
        "driverId",
        "score",
        "status",
        "submittedAt",
        "updatedAt",
      ].sort(),
    );
  });

  it("projects away undeclared fields (driverDisplayName, tags, commentExcerpt) from a real list row", () => {
    const wire = {
      success: true,
      data: {
        items: [
          {
            rating_id: "rating-wire-002",
            order_id: "order-wire-002",
            trip_id: "trip-wire-002",
            driver_id: "driver-wire-002",
            driver_display_name: "林怡君",
            score: 2,
            tags: ["late_arrival"],
            comment_excerpt: "司機遲到",
            status: "active",
            submitted_at: "2026-11-19T12:24:10.000Z",
            updated_at: "2026-11-19T12:24:10.000Z",
          },
        ],
        page_info: { page: 1, page_size: 20, total_items: 1, total_pages: 1 },
        refresh: {
          generated_at: "2026-12-03T00:00:00.000Z",
          stale_after_ms: 300_000,
          stale: false,
        },
      },
      meta: { timestamp: "2026-12-03T00:00:00.000Z", request_id: "req-003" },
    };

    const { items } = parseRatingListEnvelope(wire);
    expect(items[0]).not.toHaveProperty("driverDisplayName");
    expect(items[0]).not.toHaveProperty("tags");
    expect(items[0]).not.toHaveProperty("commentExcerpt");
  });

  it("parses a synthetic snake_case detail envelope into the camelCase fields the helper and UI rely on", () => {
    const wire = {
      success: true,
      data: {
        rating: {
          rating_id: "rating-wire-001",
          order_id: "order-wire-001",
          trip_id: "trip-wire-001",
          driver_id: "driver-wire-001",
          score: 5,
          tags: [],
          comment: null,
          status: "active",
          submitted_at: "2026-11-19T12:24:10.000Z",
          updated_at: "2026-11-19T12:24:10.000Z",
        },
        order_no: "DRTS-PAX-20261119-001",
        driver_display_name: "林怡君",
        passenger_subject_masked: "pas***001",
        driver_rating_summary: {
          driver_id: "driver-wire-001",
          display_state: "rated",
          average_rating: 4.5,
          rating_count: 2,
          last_rated_at: "2026-11-19T12:24:10.000Z",
          aggregate_version: 2,
          calculated_at: "2026-12-03T00:00:00.000Z",
        },
        moderation_history: [],
        available_actions: {
          invalidate: { enabled: true, disabled_reason: null },
        },
        refresh: {
          generated_at: "2026-12-03T00:00:00.000Z",
          stale_after_ms: 300_000,
          stale: false,
        },
      },
      meta: { timestamp: "2026-12-03T00:00:00.000Z", request_id: "req-002" },
    };

    const { rating, orderNo } = parseRatingDetailEnvelope(wire);

    expect(orderNo).toBe("DRTS-PAX-20261119-001");
    expect(rating).toMatchObject({
      ratingId: "rating-wire-001",
      orderId: "order-wire-001",
      tripId: "trip-wire-001",
      driverId: "driver-wire-001",
      score: 5,
    });
    expect(Object.keys(rating)).not.toContain("trip_id");
    // The real detail envelope's `rating` object also carries `tags` and
    // `comment`, and the envelope itself carries driverDisplayName and
    // passengerSubjectMasked alongside it; none of those are in this task's
    // declared de-identified PlatformAdminRatingListItem field set.
    expect(rating).not.toHaveProperty("tags");
    expect(rating).not.toHaveProperty("comment");
    expect(Object.keys(rating).sort()).toEqual(
      [
        "ratingId",
        "orderId",
        "tripId",
        "driverId",
        "score",
        "status",
        "submittedAt",
        "updatedAt",
      ].sort(),
    );
  });
});

// Pure, socket-free regression for the 401/403 scope-gap path: per
// prompt_zh, if this runner's realm/account lacks multi_taxi_ratings:read
// scope, the readback helpers must record the exact de-identified
// status/error code as a pending gap instead of throwing before any evidence
// is attached. Only 401/403 are an authorized gap, matching
// apps/platform-admin-web/app/p5-ratings/rating-api.ts
// classifyRatingReadFailure's unauthenticated/forbidden mapping; any other
// non-200 (500, a malformed response, ...) is a real defect, not a
// permission gap, and must keep failing the read. parseRatingApiErrorCode is
// the pure boundary of the gap path's de-identified evidence (reading the
// real API's apps/api/src/common/api-envelope.ts toApiErrorEnvelope shape
// off a captured error response body).
describe("PAX-RATING-SHARED-ORIGINAL-TRIP-READBACK-20261203: 401/403 scope gaps vs 500/non-200 safe HTTP error handling", () => {
  it("extracts the de-identified error code from a real snake_case 403 error envelope", () => {
    const wire = {
      error: {
        code: "RATING_SCOPE_FORBIDDEN",
        message: "This account is not authorized to read ratings.",
        details: { requiredScope: "multi_taxi_ratings:read" },
        retryable: false,
        trace_id: "trace-001",
      },
    };
    expect(parseRatingApiErrorCode(wire)).toBe("RATING_SCOPE_FORBIDDEN");
  });

  it("extracts the de-identified error code from a real snake_case 401 error envelope", () => {
    const wire = {
      error: {
        code: "UNAUTHENTICATED",
        message: "No active session.",
        retryable: false,
        trace_id: "trace-002",
      },
    };
    expect(parseRatingApiErrorCode(wire)).toBe("UNAUTHENTICATED");
  });

  it("extracts a 500 error envelope's code too (the pure parser doesn't itself decide gap-vs-defect)", () => {
    const wire = {
      error: {
        code: "INTERNAL_ERROR",
        message: "Unexpected failure.",
        retryable: true,
        trace_id: "trace-003",
      },
    };
    expect(parseRatingApiErrorCode(wire)).toBe("INTERNAL_ERROR");
  });

  it("rejects a non-static-shaped code (lowercase, punctuation, or overly long) instead of passing it through", () => {
    expect(
      parseRatingApiErrorCode({ error: { code: "forbidden" } }),
    ).toBeNull();
    expect(
      parseRatingApiErrorCode({
        error: { code: "Rating rating-wire-001 is forbidden for pas***001" },
      }),
    ).toBeNull();
    expect(
      parseRatingApiErrorCode({ error: { code: "FORBIDDEN!" } }),
    ).toBeNull();
    expect(
      parseRatingApiErrorCode({ error: { code: "A".repeat(65) } }),
    ).toBeNull();
  });

  it("returns null, rather than throwing, for a body that failed to parse or doesn't carry an error code", () => {
    expect(parseRatingApiErrorCode(null)).toBeNull();
    expect(parseRatingApiErrorCode(undefined)).toBeNull();
    expect(parseRatingApiErrorCode("not json")).toBeNull();
    expect(parseRatingApiErrorCode({})).toBeNull();
    expect(parseRatingApiErrorCode({ error: {} })).toBeNull();
  });

  it("routes 200 to ok, 401/403 to scope_gap, and 500/404 to unexpected_error with only safe status/code", () => {
    expect(classifyRatingReadHttpResponse("list", 200, null)).toEqual({
      kind: "ok",
    });

    expect(
      classifyRatingReadHttpResponse("list", 401, {
        error: {
          code: "UNAUTHENTICATED",
          message: "No active session for passenger@example.com",
        },
      }),
    ).toEqual({
      kind: "scope_gap",
      failure: { status: 401, code: "UNAUTHENTICATED" },
    });

    expect(
      classifyRatingReadHttpResponse("detail", 403, {
        error: {
          code: "RATING_SCOPE_FORBIDDEN",
          message: "Missing scope",
          details: { subject: "pas***001" },
        },
      }),
    ).toEqual({
      kind: "scope_gap",
      failure: { status: 403, code: "RATING_SCOPE_FORBIDDEN" },
    });

    const serverError = classifyRatingReadHttpResponse("list", 500, {
      error: {
        code: "INTERNAL_ERROR",
        message: "DB error for phone 0912345678 and driver 林怡君",
        details: { rawSql: "SELECT ..." },
      },
    });
    expect(serverError).toEqual({
      kind: "unexpected_error",
      failure: { status: 500, code: "INTERNAL_ERROR" },
      safeMessage:
        "Unexpected Platform Admin rating list HTTP 500 (INTERNAL_ERROR)",
    });
    if (serverError.kind === "unexpected_error") {
      expect(serverError.safeMessage).not.toContain("0912345678");
      expect(serverError.safeMessage).not.toContain("林怡君");
      expect(serverError.safeMessage).not.toContain("SELECT");
    }

    const unsafeCodeError = classifyRatingReadHttpResponse("detail", 502, {
      error: {
        code: "upstream-error-for-pas***001",
        message: "Bad gateway with raw body",
      },
    });
    expect(unsafeCodeError).toEqual({
      kind: "unexpected_error",
      failure: { status: 502, code: null },
      safeMessage: "Unexpected Platform Admin rating detail HTTP 502",
    });

    const nonJson404 = classifyRatingReadHttpResponse("detail", 404, null);
    expect(nonJson404).toEqual({
      kind: "unexpected_error",
      failure: { status: 404, code: null },
      safeMessage: "Unexpected Platform Admin rating detail HTTP 404",
    });
  });
});

// Socket-free positive/negative controls exercising the ACTUAL Playwright
// readback helpers (verifyHistoricalPlatformAdminReadback,
// verifyPlatformAdminOriginalTripReadback, readPlatformAdminRatingListByTrip,
// readPlatformAdminRatingDetail, readHistoricalReadbackSamples) with in-process
// HTTP + DOM locator doubles. No server, browser, DB, or socket is opened.
describe("PAX-HISTORICAL-RATING-DETAIL-DRIVER-PROOF-20261203: actual helper socket-free positive/negative controls", () => {
  const ORIGIN = "https://platform-admin.invalid";
  const PROXY = "/control-plane-proxy/platform-admin/multi-taxi-ratings";
  const PII_DRIVER_NAME = "林怡君";
  const PII_COMMENT = "秘密乘客備註0912345678";
  const PII_PASSENGER_MASKED = "pas***999";

  interface WireRatingRow {
    rating_id: string;
    order_id: string;
    trip_id: string;
    driver_id: string;
    driver_display_name: string;
    score: 1 | 2 | 3 | 4 | 5;
    tags: string[];
    comment_excerpt?: string | null;
    comment?: string | null;
    status: string;
    submitted_at: string;
    updated_at: string;
  }

  interface MockHttpReply {
    status: number;
    body: unknown;
    uiRowText?: string | null;
    uiDetailTexts?: string[] | null;
  }

  function makeWireRow(overrides: Partial<WireRatingRow> = {}): WireRatingRow {
    return {
      rating_id: "synthetic-rating-001",
      order_id: "synthetic-order-001",
      trip_id: "synthetic-completed-task-001",
      driver_id: "synthetic-original-driver",
      driver_display_name: PII_DRIVER_NAME,
      score: 5,
      tags: ["clean_vehicle"],
      comment_excerpt: PII_COMMENT,
      comment: PII_COMMENT,
      status: "active",
      submitted_at: "2026-11-19T12:24:10.000Z",
      updated_at: "2026-11-19T12:24:10.000Z",
      ...overrides,
    };
  }

  function listOk(
    items: WireRatingRow[],
    options: { totalItems?: number; uiRowText?: string | null } = {},
  ): MockHttpReply {
    const first = items[0];
    const defaultRowText = first
      ? `${first.score} ★ ${first.driver_display_name} ${first.driver_id} ${first.trip_id} ${first.order_id}`
      : "";
    return {
      status: 200,
      body: {
        success: true,
        data: {
          items,
          page_info: {
            page: 1,
            page_size: 20,
            total_items: options.totalItems ?? items.length,
            total_pages: items.length > 0 ? 1 : 0,
          },
        },
      },
      uiRowText:
        options.uiRowText !== undefined ? options.uiRowText : defaultRowText,
    };
  }

  function detailOk(
    rating: WireRatingRow,
    options: {
      orderNo?: string | null;
      uiDetailTexts?: string[] | null;
    } = {},
  ): MockHttpReply {
    const orderNo =
      options.orderNo !== undefined
        ? options.orderNo
        : "DRTS-PAX-20261119-SYNTH";
    const defaultTexts = [
      rating.rating_id,
      rating.trip_id,
      orderNo ?? rating.order_id,
      rating.driver_id,
      `${rating.score} ★`,
    ];
    return {
      status: 200,
      body: {
        success: true,
        data: {
          rating,
          order_no: orderNo,
          driver_display_name: rating.driver_display_name,
          passenger_subject_masked: PII_PASSENGER_MASKED,
        },
      },
      uiDetailTexts:
        options.uiDetailTexts !== undefined
          ? options.uiDetailTexts
          : defaultTexts,
    };
  }

  function makeFakeOpsHarness(handlers: {
    onList: (tripOrOrder: string) => MockHttpReply;
    onDetail?: (ratingId: string) => MockHttpReply;
  }) {
    const requests: Array<{ kind: "list" | "detail"; target: string }> = [];
    let opsNavigated = false;
    let dedicatedPageOpened = false;
    let dedicatedPageClosed = false;
    let currentScreen: "queue" | "detail" | null = null;
    let currentSearch = "";
    let renderedQueueRowText = "";
    let renderedDetailTexts: string[] = [];

    function makeTextLocator(text: string, pool: () => string[]) {
      const locator = {
        description: `text(${text})`,
        isVisible: () => pool().includes(text),
        first: () => locator,
      };
      return locator;
    }

    function makeRowLocator(requiredSubstrings: string[]) {
      const locator = {
        description: `row(${requiredSubstrings.join(" & ")})`,
        isVisible: () =>
          currentScreen === "queue" &&
          renderedQueueRowText.length > 0 &&
          requiredSubstrings.every((sub) => renderedQueueRowText.includes(sub)),
        filter: ({ hasText }: { hasText: string }) =>
          makeRowLocator([...requiredSubstrings, hasText]),
        first: () => locator,
      };
      return locator;
    }

    let pendingListReply: MockHttpReply | null = null;
    let pendingDetailReply: { ratingId: string; reply: MockHttpReply } | null =
      null;

    const dedicatedPage = {
      goto: async (url: string) => {
        if (url === `${ORIGIN}/p5-ratings`) {
          currentScreen = "queue";
          renderedQueueRowText = "";
          return;
        }
        const detailPrefix = `${ORIGIN}/p5-ratings/`;
        if (url.startsWith(detailPrefix)) {
          currentScreen = "detail";
          const ratingId = decodeURIComponent(url.slice(detailPrefix.length));
          const reply = handlers.onDetail
            ? handlers.onDetail(ratingId)
            : { status: 404, body: null };
          pendingDetailReply = { ratingId, reply };
          renderedDetailTexts =
            reply.status === 200 ? (reply.uiDetailTexts ?? []) : [];
          return;
        }
        throw new Error(`Unexpected navigation URL: ${url}`);
      },
      locator: (selector: string) => {
        if (selector === 'main[data-screen-id="P5-RATE-UI-01"]') {
          return {
            description: selector,
            isVisible: () => currentScreen === "queue",
          };
        }
        if (selector === 'main[data-screen-id="P5-RATE-UI-02"]') {
          return {
            description: selector,
            isVisible: () => currentScreen === "detail",
            getByText: (text: string) =>
              makeTextLocator(text, () => renderedDetailTexts),
          };
        }
        throw new Error(`Unexpected locator selector: ${selector}`);
      },
      getByLabel: (label: string) => {
        expect(label).toBe("行程或訂單");
        return {
          fill: async (value: string) => {
            currentSearch = value;
          },
        };
      },
      getByRole: (role: string, options?: { name?: string }) => {
        if (role === "button") {
          expect(options?.name).toBe("套用篩選");
          return {
            click: async () => {
              const reply = handlers.onList(currentSearch);
              pendingListReply = reply;
              renderedQueueRowText =
                reply.status === 200 ? (reply.uiRowText ?? "") : "";
            },
          };
        }
        if (role === "table") {
          return {
            locator: (tag: string, opts?: { hasText?: string }) => {
              expect(tag).toBe("tr");
              return makeRowLocator(opts?.hasText ? [opts.hasText] : []);
            },
          };
        }
        throw new Error(`Unexpected getByRole(${role})`);
      },
      waitForResponse: async (
        predicate: (response: {
          url: () => string;
          status: () => number;
          request: () => { method: () => string };
          json: () => Promise<unknown>;
        }) => boolean,
      ) => {
        // Queue list response is prepared during click() which runs right after
        // waitForResponse() is called; wait a microtask so click() populates
        // pendingListReply or goto() populates pendingDetailReply.
        await Promise.resolve();
        await Promise.resolve();
        if (pendingListReply !== null) {
          const reply = pendingListReply;
          pendingListReply = null;
          const response = {
            url: () =>
              `${ORIGIN}${PROXY}?tripOrOrder=${encodeURIComponent(currentSearch)}`,
            status: () => reply.status,
            request: () => ({ method: () => "GET" }),
            json: async () => {
              if (reply.body === null) throw new Error("non-json body");
              return reply.body;
            },
          };
          expect(predicate(response)).toBe(true);
          requests.push({ kind: "list", target: currentSearch });
          return response;
        }
        if (pendingDetailReply !== null) {
          const { ratingId, reply } = pendingDetailReply;
          pendingDetailReply = null;
          const response = {
            url: () => `${ORIGIN}${PROXY}/${encodeURIComponent(ratingId)}`,
            status: () => reply.status,
            request: () => ({ method: () => "GET" }),
            json: async () => {
              if (reply.body === null) throw new Error("non-json body");
              return reply.body;
            },
          };
          expect(predicate(response)).toBe(true);
          requests.push({ kind: "detail", target: ratingId });
          return response;
        }
        throw new Error("No pending list or detail reply was triggered");
      },
      close: async () => {
        dedicatedPageClosed = true;
      },
    };

    const ops = {
      goto: async () => {
        opsNavigated = true;
      },
      context: () => ({
        newPage: async () => {
          dedicatedPageOpened = true;
          return dedicatedPage;
        },
      }),
    } as unknown as Page;

    return {
      ops,
      requests,
      state: () => ({
        opsNavigated,
        dedicatedPageOpened,
        dedicatedPageClosed,
      }),
    };
  }

  function clearHistoricalOverrideEnv() {
    vi.stubEnv("PAX_REVIEW_HISTORICAL_TRIP_ID", "");
    vi.stubEnv("PAX_REVIEW_HISTORICAL_ORDER_ID", "");
    vi.stubEnv("PAX_REVIEW_HISTORICAL_RATING_ID", "");
    vi.stubEnv("PAX_REVIEW_HISTORICAL_DRIVER_ID", "");
    vi.stubEnv("PAX_REVIEW_HISTORICAL_SCORE", "");
  }

  beforeEach(() => {
    clearHistoricalOverrideEnv();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("verifies a single authorized override when list, detail, UI, driverId, and score all match, while marking sampleSource=single_override (cannot pose as 2 defaults)", async () => {
    const fixture = makeWireRow();
    vi.stubEnv("PAX_REVIEW_HISTORICAL_TRIP_ID", fixture.trip_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_ORDER_ID", fixture.order_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_DRIVER_ID", fixture.driver_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_SCORE", String(fixture.score));

    const harness = makeFakeOpsHarness({
      onList: () => listOk([fixture]),
      onDetail: () => detailOk(fixture),
    });

    const results = await verifyHistoricalPlatformAdminReadback(
      harness.ops,
      ORIGIN,
    );

    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      label: "chair-confirmed-equivalent-record",
      sampleSource: "single_override",
      configuredSampleCount: 1,
      authorizedDefaultSampleCount: 2,
      tripId: fixture.trip_id,
      found: true,
      totalItems: 1,
      matchedRatingId: fixture.rating_id,
      driverIdObserved: fixture.driver_id,
      detailDriverIdObserved: fixture.driver_id,
      driverIdMatchesExpectation: true,
      scoreObserved: 5,
      detailScoreObserved: 5,
      scoreMatchesExpectation: true,
      listAndDetailConsistent: true,
      verified: true,
      gap: null,
    });
    expect(harness.requests).toEqual([
      { kind: "list", target: fixture.trip_id },
      { kind: "detail", target: fixture.rating_id },
    ]);
    expect(harness.state()).toEqual({
      opsNavigated: false,
      dedicatedPageOpened: true,
      dedicatedPageClosed: true,
    });
    const serialized = JSON.stringify(results);
    expect(serialized).not.toContain(PII_DRIVER_NAME);
    expect(serialized).not.toContain(PII_COMMENT);
    expect(serialized).not.toContain(PII_PASSENGER_MASKED);
  });

  it("verifies both merged 2026-11-19 authorized default samples item-by-item when no override is configured", async () => {
    const defaults = readHistoricalReadbackSamples();
    expect(defaults).toEqual([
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
    ]);

    const byTrip = new Map<string, WireRatingRow>();
    const byRating = new Map<string, WireRatingRow>();
    defaults.forEach((sample, index) => {
      const row = makeWireRow({
        rating_id: sample.ratingId ?? `rating-default-${index + 1}`,
        trip_id: sample.tripId,
        order_id: sample.orderId,
        driver_id: sample.driverId!,
        score: sample.score!,
      });
      byTrip.set(sample.tripId, row);
      byRating.set(row.rating_id, row);
    });

    const harness = makeFakeOpsHarness({
      onList: (trip) => listOk([byTrip.get(trip)!]),
      onDetail: (ratingId) => detailOk(byRating.get(ratingId)!),
    });

    const results = await verifyHistoricalPlatformAdminReadback(
      harness.ops,
      ORIGIN,
    );

    expect(results).toHaveLength(2);
    for (const receipt of results) {
      expect(receipt.sampleSource).toBe("authorized_default");
      expect(receipt.configuredSampleCount).toBe(2);
      expect(receipt.authorizedDefaultSampleCount).toBe(2);
      expect(receipt.found).toBe(true);
      expect(receipt.driverIdObserved).toBe("pax-review-driver-a");
      expect(receipt.detailDriverIdObserved).toBe("pax-review-driver-a");
      expect(receipt.listAndDetailConsistent).toBe(true);
      expect(receipt.driverIdMatchesExpectation).toBe(true);
      expect(receipt.scoreMatchesExpectation).toBe(true);
      expect(receipt.verified).toBe(true);
      expect(receipt.gap).toBeNull();
    }
    expect(results[0]!.scoreObserved).toBe(5);
    expect(results[1]!.matchedRatingId).toBe(
      "8336e413-296c-43da-8fe6-e71a7924f760",
    );
    expect(results[1]!.scoreObserved).toBe(1);
    expect(harness.requests).toEqual([
      { kind: "list", target: defaults[0]!.tripId },
      { kind: "detail", target: "rating-default-1" },
      { kind: "list", target: defaults[1]!.tripId },
      { kind: "detail", target: "8336e413-296c-43da-8fe6-e71a7924f760" },
    ]);
    expect(harness.state().dedicatedPageClosed).toBe(true);
  });

  it("rejects wrong original owner (pre-reassignment driver-b / placeholder UUID), wrong score, or wrong known ratingId on the 2026-11-19 authorized defaults", async () => {
    const defaults = readHistoricalReadbackSamples();
    const realA = makeWireRow({
      rating_id: "observed-shared-a-rating-id",
      trip_id: defaults[0]!.tripId,
      order_id: defaults[0]!.orderId,
      driver_id: "pax-review-driver-a",
      score: 5,
    });
    const realB = makeWireRow({
      rating_id: "8336e413-296c-43da-8fe6-e71a7924f760",
      trip_id: defaults[1]!.tripId,
      order_id: defaults[1]!.orderId,
      driver_id: "pax-review-driver-a",
      score: 1,
    });

    // 1. Pre-reassignment driver pax-review-driver-b on shared_A fails
    const driverBOnA = makeWireRow({
      ...realA,
      driver_id: "pax-review-driver-b",
    });
    const reassignedMismatchHarness = makeFakeOpsHarness({
      onList: (trip) => listOk([trip === realA.trip_id ? driverBOnA : realB]),
      onDetail: (ratingId) =>
        detailOk(ratingId === realA.rating_id ? driverBOnA : realB),
    });
    await expect(
      verifyHistoricalPlatformAdminReadback(
        reassignedMismatchHarness.ops,
        ORIGIN,
      ),
    ).rejects.toThrow(
      "[shared_A-20261119] expected driverId mismatch: expected=pax-review-driver-a, list=pax-review-driver-b, detail=pax-review-driver-b",
    );
    expect(reassignedMismatchHarness.state().dedicatedPageClosed).toBe(true);

    // 2. Wrong ratingId on shared_B fails even if list and detail agree with each other
    const wrongRatingB = makeWireRow({
      ...realB,
      rating_id: "c6ca4b9c-c3b0-4012-8b9f-73a1cc8f1210",
    });
    const wrongRatingHarness = makeFakeOpsHarness({
      onList: (trip) => listOk([trip === realA.trip_id ? realA : wrongRatingB]),
      onDetail: (ratingId) =>
        detailOk(ratingId === realA.rating_id ? realA : wrongRatingB),
    });
    await expect(
      verifyHistoricalPlatformAdminReadback(wrongRatingHarness.ops, ORIGIN),
    ).rejects.toThrow(
      "[shared_B-20261119] expected ratingId mismatch: expected=8336e413-296c-43da-8fe6-e71a7924f760, list=c6ca4b9c-c3b0-4012-8b9f-73a1cc8f1210, detail=c6ca4b9c-c3b0-4012-8b9f-73a1cc8f1210",
    );
    expect(wrongRatingHarness.state().dedicatedPageClosed).toBe(true);

    // 3. Wrong score (5 instead of 1) on shared_B fails
    const wrongScoreB = makeWireRow({ ...realB, score: 5 });
    const wrongScoreHarness = makeFakeOpsHarness({
      onList: (trip) => listOk([trip === realA.trip_id ? realA : wrongScoreB]),
      onDetail: (ratingId) =>
        detailOk(ratingId === realA.rating_id ? realA : wrongScoreB),
    });
    await expect(
      verifyHistoricalPlatformAdminReadback(wrongScoreHarness.ops, ORIGIN),
    ).rejects.toThrow(
      "[shared_B-20261119] expected score mismatch: expected=1, list=5, detail=5",
    );
    expect(wrongScoreHarness.state().dedicatedPageClosed).toBe(true);

    // 4. Detail 403 does not mask a known ratingId mismatch on shared_B
    const wrongRatingDetail403Harness = makeFakeOpsHarness({
      onList: (trip) => listOk([trip === realA.trip_id ? realA : wrongRatingB]),
      onDetail: (ratingId) =>
        ratingId === realA.rating_id
          ? detailOk(realA)
          : {
              status: 403,
              body: { error: { code: "RATING_SCOPE_FORBIDDEN" } },
            },
    });
    await expect(
      verifyHistoricalPlatformAdminReadback(
        wrongRatingDetail403Harness.ops,
        ORIGIN,
      ),
    ).rejects.toThrow("[shared_B-20261119] expected ratingId mismatch");
    expect(wrongRatingDetail403Harness.state().dedicatedPageClosed).toBe(true);
  });

  it("fails with a safe concrete error when detail swaps in a different driver than list (fixes a7067a2d0f98 replay defect)", async () => {
    const fixture = makeWireRow();
    const swappedDetail = makeWireRow({ driver_id: "synthetic-other-driver" });
    vi.stubEnv("PAX_REVIEW_HISTORICAL_TRIP_ID", fixture.trip_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_ORDER_ID", fixture.order_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_DRIVER_ID", fixture.driver_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_SCORE", String(fixture.score));

    const harness = makeFakeOpsHarness({
      onList: () => listOk([fixture]),
      onDetail: () => detailOk(swappedDetail),
    });

    let caught: unknown = null;
    try {
      await verifyHistoricalPlatformAdminReadback(harness.ops, ORIGIN);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = String(caught);
    expect(message).toContain("list/detail driverId mismatch");
    expect(message).toContain("synthetic-original-driver");
    expect(message).toContain("synthetic-other-driver");
    expect(message).not.toContain(PII_DRIVER_NAME);
    expect(message).not.toContain(PII_COMMENT);
    expect(message).not.toContain(PII_PASSENGER_MASKED);
    expect(harness.requests).toEqual([
      { kind: "list", target: fixture.trip_id },
      { kind: "detail", target: fixture.rating_id },
    ]);
    expect(harness.state().dedicatedPageClosed).toBe(true);
  });

  it("fails with a safe concrete error when both list and detail return a wrong known driver or wrong known score (never returns gap=null)", async () => {
    const fixture = makeWireRow();
    vi.stubEnv("PAX_REVIEW_HISTORICAL_TRIP_ID", fixture.trip_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_ORDER_ID", fixture.order_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_DRIVER_ID", fixture.driver_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_SCORE", String(fixture.score));

    // Wrong expected driver in both list and detail
    const wrongDriverRow = makeWireRow({ driver_id: "synthetic-other-driver" });
    const driverHarness = makeFakeOpsHarness({
      onList: () => listOk([wrongDriverRow]),
      onDetail: () => detailOk(wrongDriverRow),
    });
    let driverError: unknown = null;
    try {
      await verifyHistoricalPlatformAdminReadback(driverHarness.ops, ORIGIN);
    } catch (error) {
      driverError = error;
    }
    expect(driverError).toBeInstanceOf(Error);
    expect(String(driverError)).toContain("expected driverId mismatch");
    expect(String(driverError)).toContain("synthetic-original-driver");
    expect(String(driverError)).toContain("synthetic-other-driver");
    expect(String(driverError)).not.toContain(PII_DRIVER_NAME);
    expect(driverHarness.state().dedicatedPageClosed).toBe(true);

    // Wrong expected score in both list and detail
    const wrongScoreRow = makeWireRow({ score: 2 });
    const scoreHarness = makeFakeOpsHarness({
      onList: () => listOk([wrongScoreRow]),
      onDetail: () => detailOk(wrongScoreRow),
    });
    let scoreError: unknown = null;
    try {
      await verifyHistoricalPlatformAdminReadback(scoreHarness.ops, ORIGIN);
    } catch (error) {
      scoreError = error;
    }
    expect(scoreError).toBeInstanceOf(Error);
    expect(String(scoreError)).toContain("expected score mismatch");
    expect(String(scoreError)).toContain("expected=5");
    expect(String(scoreError)).toContain("list=2, detail=2");
    expect(String(scoreError)).not.toContain(PII_COMMENT);
    expect(scoreHarness.state().dedicatedPageClosed).toBe(true);
  });

  it("fails when detail swaps ratingId, orderId, tripId (e.g. assignmentId), or score compared to list", async () => {
    const fixture = makeWireRow();
    vi.stubEnv("PAX_REVIEW_HISTORICAL_TRIP_ID", fixture.trip_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_ORDER_ID", fixture.order_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_DRIVER_ID", fixture.driver_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_SCORE", String(fixture.score));

    const mutations: Array<{
      label: string;
      patch: Partial<WireRatingRow>;
      expectedText: string;
    }> = [
      {
        label: "ratingId",
        patch: { rating_id: "synthetic-other-rating" },
        expectedText: "list/detail ratingId mismatch",
      },
      {
        label: "orderId",
        patch: { order_id: "synthetic-other-order" },
        expectedText: "list/detail orderId mismatch",
      },
      {
        label: "tripId",
        patch: { trip_id: "synthetic-assignment-id" },
        expectedText: "list/detail tripId mismatch",
      },
      {
        label: "score",
        patch: { score: 3 },
        expectedText: "list/detail score mismatch",
      },
    ];

    for (const mutation of mutations) {
      const harness = makeFakeOpsHarness({
        onList: () => listOk([fixture]),
        onDetail: () => detailOk(makeWireRow(mutation.patch)),
      });
      let caught: unknown = null;
      try {
        await verifyHistoricalPlatformAdminReadback(harness.ops, ORIGIN);
      } catch (error) {
        caught = error;
      }
      expect(caught, `expected failure for ${mutation.label}`).toBeInstanceOf(
        Error,
      );
      expect(String(caught)).toContain(mutation.expectedText);
      expect(harness.state().dedicatedPageClosed).toBe(true);
    }
  });

  it("keeps null expectations unchecked (verified=false with explicit gap) when list and detail match, but still fails if detail swaps driver", async () => {
    const fixture = makeWireRow();
    vi.stubEnv("PAX_REVIEW_HISTORICAL_TRIP_ID", fixture.trip_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_ORDER_ID", fixture.order_id);
    // driverId and score deliberately unset -> null expectations

    const consistentHarness = makeFakeOpsHarness({
      onList: () => listOk([fixture]),
      onDetail: () => detailOk(fixture),
    });
    const results = await verifyHistoricalPlatformAdminReadback(
      consistentHarness.ops,
      ORIGIN,
    );
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      label: "chair-confirmed-equivalent-record",
      sampleSource: "single_override",
      configuredSampleCount: 1,
      authorizedDefaultSampleCount: 2,
      found: true,
      driverIdObserved: fixture.driver_id,
      detailDriverIdObserved: fixture.driver_id,
      driverIdMatchesExpectation: null,
      scoreObserved: 5,
      detailScoreObserved: 5,
      scoreMatchesExpectation: null,
      listAndDetailConsistent: true,
      verified: false,
    });
    expect(results[0]!.gap).toContain("not configured (null)");
    expect(consistentHarness.state().dedicatedPageClosed).toBe(true);

    // Even when expectation is null, list/detail driver mismatch MUST fail.
    const swappedHarness = makeFakeOpsHarness({
      onList: () => listOk([fixture]),
      onDetail: () =>
        detailOk(makeWireRow({ driver_id: "synthetic-other-driver" })),
    });
    await expect(
      verifyHistoricalPlatformAdminReadback(swappedHarness.ops, ORIGIN),
    ).rejects.toThrow("list/detail driverId mismatch");
    expect(swappedHarness.state().dedicatedPageClosed).toBe(true);
  });

  it("checks both authorized default samples item-by-item before failing when sample 1 mismatches and sample 2 mismatches or has 0 rows", async () => {
    const defaults = readHistoricalReadbackSamples();
    const wrongA = makeWireRow({
      rating_id: "rating-a",
      trip_id: defaults[0]!.tripId,
      order_id: defaults[0]!.orderId,
      driver_id: "wrong-driver-a",
      score: 5,
    });
    const wrongB = makeWireRow({
      rating_id: defaults[1]!.ratingId!,
      trip_id: defaults[1]!.tripId,
      order_id: defaults[1]!.orderId,
      driver_id: defaults[1]!.driverId!,
      score: 5,
    });

    const harness = makeFakeOpsHarness({
      onList: (trip) =>
        listOk([trip === defaults[0]!.tripId ? wrongA : wrongB]),
      onDetail: (ratingId) =>
        detailOk(ratingId === "rating-a" ? wrongA : wrongB),
    });

    let caught: unknown = null;
    try {
      await verifyHistoricalPlatformAdminReadback(harness.ops, ORIGIN);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = String(caught);
    expect(message).toContain("[shared_A-20261119] expected driverId mismatch");
    expect(message).toContain("[shared_B-20261119] expected score mismatch");
    // Both samples must have been queried item-by-item.
    expect(harness.requests).toEqual([
      { kind: "list", target: defaults[0]!.tripId },
      { kind: "detail", target: "rating-a" },
      { kind: "list", target: defaults[1]!.tripId },
      { kind: "detail", target: defaults[1]!.ratingId! },
    ]);
    expect(harness.state().dedicatedPageClosed).toBe(true);
  });

  it("preserves zero-row, 401/403 scope-gap, and 500 immediate-failure splits for historical readback", async () => {
    // 1. Zero rows on both authorized defaults -> 2 gap receipts, no throw
    const zeroHarness = makeFakeOpsHarness({
      onList: () => listOk([]),
    });
    const zeroResults = await verifyHistoricalPlatformAdminReadback(
      zeroHarness.ops,
      ORIGIN,
    );
    expect(zeroResults).toHaveLength(2);
    for (const receipt of zeroResults) {
      expect(receipt.found).toBe(false);
      expect(receipt.verified).toBe(false);
      expect(receipt.listAndDetailConsistent).toBe(false);
      expect(receipt.driverIdMatchesExpectation).toBeNull();
      expect(receipt.scoreMatchesExpectation).toBeNull();
      expect(receipt.gap).toContain("returned no rows");
    }
    expect(zeroHarness.state().dedicatedPageClosed).toBe(true);

    // 2. List 403 scope gap -> recorded de-identified gap, no throw
    const forbiddenHarness = makeFakeOpsHarness({
      onList: () => ({
        status: 403,
        body: {
          error: {
            code: "RATING_SCOPE_FORBIDDEN",
            message: `Forbidden for ${PII_DRIVER_NAME}`,
          },
        },
      }),
    });
    const forbiddenResults = await verifyHistoricalPlatformAdminReadback(
      forbiddenHarness.ops,
      ORIGIN,
    );
    expect(forbiddenResults).toHaveLength(2);
    for (const receipt of forbiddenResults) {
      expect(receipt.found).toBe(false);
      expect(receipt.verified).toBe(false);
      expect(receipt.gap).toContain("HTTP 403 (RATING_SCOPE_FORBIDDEN)");
      expect(receipt.gap).not.toContain(PII_DRIVER_NAME);
    }

    // 3. Detail 401 scope gap on matching list row -> recorded gap, verified=false
    const fixture = makeWireRow();
    vi.stubEnv("PAX_REVIEW_HISTORICAL_TRIP_ID", fixture.trip_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_ORDER_ID", fixture.order_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_DRIVER_ID", fixture.driver_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_SCORE", String(fixture.score));
    const detail401Harness = makeFakeOpsHarness({
      onList: () => listOk([fixture]),
      onDetail: () => ({
        status: 401,
        body: { error: { code: "UNAUTHENTICATED", message: "No session" } },
      }),
    });
    const detail401Results = await verifyHistoricalPlatformAdminReadback(
      detail401Harness.ops,
      ORIGIN,
    );
    expect(detail401Results).toHaveLength(1);
    expect(detail401Results[0]).toMatchObject({
      found: true,
      driverIdObserved: fixture.driver_id,
      detailDriverIdObserved: null,
      driverIdMatchesExpectation: true,
      scoreObserved: 5,
      detailScoreObserved: null,
      scoreMatchesExpectation: true,
      listAndDetailConsistent: false,
      verified: false,
    });
    expect(detail401Results[0]!.gap).toContain("HTTP 401 (UNAUTHENTICATED)");

    // 4. Detail 403 does NOT mask an already-wrong list driver expectation
    const wrongListDetail403Harness = makeFakeOpsHarness({
      onList: () =>
        listOk([makeWireRow({ driver_id: "synthetic-other-driver" })]),
      onDetail: () => ({
        status: 403,
        body: { error: { code: "RATING_SCOPE_FORBIDDEN" } },
      }),
    });
    await expect(
      verifyHistoricalPlatformAdminReadback(
        wrongListDetail403Harness.ops,
        ORIGIN,
      ),
    ).rejects.toThrow("expected driverId mismatch");

    // 5. Unexpected HTTP 500 fails immediately with safe status/code only
    const server500Harness = makeFakeOpsHarness({
      onList: () => ({
        status: 500,
        body: {
          error: {
            code: "INTERNAL_ERROR",
            message: `Database leak ${PII_COMMENT}`,
          },
        },
      }),
    });
    let error500: unknown = null;
    try {
      await verifyHistoricalPlatformAdminReadback(server500Harness.ops, ORIGIN);
    } catch (error) {
      error500 = error;
    }
    expect(error500).toBeInstanceOf(Error);
    expect(String(error500)).toContain(
      "Unexpected Platform Admin rating list HTTP 500 (INTERNAL_ERROR)",
    );
    expect(String(error500)).not.toContain(PII_COMMENT);
    expect(server500Harness.state().dedicatedPageClosed).toBe(true);
  });

  it("fails when the Platform Admin detail UI omits rendering the driverId", async () => {
    const fixture = makeWireRow();
    vi.stubEnv("PAX_REVIEW_HISTORICAL_TRIP_ID", fixture.trip_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_ORDER_ID", fixture.order_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_DRIVER_ID", fixture.driver_id);
    vi.stubEnv("PAX_REVIEW_HISTORICAL_SCORE", String(fixture.score));

    const harness = makeFakeOpsHarness({
      onList: () => listOk([fixture]),
      onDetail: () =>
        detailOk(fixture, {
          // Omit fixture.driver_id from rendered detail DOM
          uiDetailTexts: [
            fixture.rating_id,
            fixture.trip_id,
            "DRTS-PAX-20261119-SYNTH",
            `${fixture.score} ★`,
          ],
        }),
    });

    await expect(
      verifyHistoricalPlatformAdminReadback(harness.ops, ORIGIN),
    ).rejects.toThrow("detail UI not visible");
    expect(harness.state().dedicatedPageClosed).toBe(true);
  });

  it("preserves new-trip verifyPlatformAdminOriginalTripReadback regression (success, detail driver mismatch, 403 scope gap, 500 error)", async () => {
    const expectation = {
      tripId: "completed-task-new-001",
      assignmentId: "dispatch-assignment-new-001",
      orderId: "order-new-001",
      driverId: "pax-review-driver-a",
      score: 5 as const,
    };
    const row = makeWireRow({
      rating_id: "rating-new-001",
      trip_id: expectation.tripId,
      order_id: expectation.orderId,
      driver_id: expectation.driverId,
      score: expectation.score,
    });

    // Happy path
    const okHarness = makeFakeOpsHarness({
      onList: () => listOk([row]),
      onDetail: () => detailOk(row),
    });
    const okResult = await verifyPlatformAdminOriginalTripReadback(
      okHarness.ops,
      ORIGIN,
      expectation,
    );
    expect(okResult).toMatchObject({
      tripId: expectation.tripId,
      found: true,
      totalItems: 1,
      matchedRatingId: "rating-new-001",
      matchedScore: 5,
      tripIdDistinctFromAssignmentId: true,
      gap: null,
    });
    expect(okResult.list.uiRowVisible).toBe(true);
    expect(okResult.detail?.uiDetailVisible).toBe(true);
    expect(okResult.detail?.uiScoreVisible).toBe(true);
    expect(okHarness.state()).toEqual({
      opsNavigated: false,
      dedicatedPageOpened: true,
      dedicatedPageClosed: true,
    });
    expect(JSON.stringify(okResult)).not.toContain(PII_DRIVER_NAME);
    expect(JSON.stringify(okResult)).not.toContain(PII_COMMENT);

    // Detail driver mismatch fails
    const swappedHarness = makeFakeOpsHarness({
      onList: () => listOk([row]),
      onDetail: () => detailOk(makeWireRow({ ...row, driver_id: "other-drv" })),
    });
    await expect(
      verifyPlatformAdminOriginalTripReadback(
        swappedHarness.ops,
        ORIGIN,
        expectation,
      ),
    ).rejects.toThrow();
    expect(swappedHarness.state().dedicatedPageClosed).toBe(true);

    // 403 returns explicit scope gap without throwing
    const gapHarness = makeFakeOpsHarness({
      onList: () => ({
        status: 403,
        body: { error: { code: "RATING_SCOPE_FORBIDDEN" } },
      }),
    });
    const gapResult = await verifyPlatformAdminOriginalTripReadback(
      gapHarness.ops,
      ORIGIN,
      expectation,
    );
    expect(gapResult.found).toBe(false);
    expect(gapResult.gap).toContain("HTTP 403 (RATING_SCOPE_FORBIDDEN)");
    expect(gapHarness.state().dedicatedPageClosed).toBe(true);

    // 500 fails immediately with safe diagnostic
    const err500Harness = makeFakeOpsHarness({
      onList: () => ({
        status: 500,
        body: { error: { code: "INTERNAL_ERROR", message: PII_COMMENT } },
      }),
    });
    let err500: unknown = null;
    try {
      await verifyPlatformAdminOriginalTripReadback(
        err500Harness.ops,
        ORIGIN,
        expectation,
      );
    } catch (error) {
      err500 = error;
    }
    expect(err500).toBeInstanceOf(Error);
    expect(String(err500)).toContain(
      "Unexpected Platform Admin rating list HTTP 500 (INTERNAL_ERROR)",
    );
    expect(String(err500)).not.toContain(PII_COMMENT);
    expect(err500Harness.state().dedicatedPageClosed).toBe(true);
  });
});
