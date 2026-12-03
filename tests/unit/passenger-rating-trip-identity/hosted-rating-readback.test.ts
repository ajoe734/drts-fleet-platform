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
import {
  classifyRatingReadHttpResponse,
  parseRatingApiErrorCode,
  parseRatingDetailEnvelope,
  parseRatingListEnvelope,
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
