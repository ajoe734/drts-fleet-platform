import { paymentEvidence } from "./pax-review-shared-order/payment-binding";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import {
  expect,
  test,
  type Page,
  type Request,
  type Response,
  type TestInfo,
} from "@playwright/test";
import {
  authority,
  bind,
  camel,
  OPS,
  opsRead,
  PAX,
  sharedDev,
} from "./pax-review-shared-order/additional-journey";
import { recordOrderEvidence } from "./pax-review-shared-order/evidence";
import { createJourneyProgress } from "./pax-review-shared-order/progress";
import { signInOnReviewPage } from "./pax-review-shared-order/rehearsal-passenger";
import {
  createPlaywrightRideListFetcher,
  readAuthoritativeLinkedOrders,
} from "./pax-real-quote-linked-orders";

// Only public codes reachable through the existing Ops prepare call chain may
// leave the response boundary; validators can put persisted values in messages.
const PUBLIC_PREPARE_CODES = new Set([
  "review_supply_unavailable",
  "not_found",
  "NOT_FOUND",
  "CONFLICT",
  "VALIDATION_ERROR",
  "INVALID_ARGUMENT",
  "IAP_ASSERTION_INVALID",
  "IAP_AUDIENCE_MISMATCH",
  "IAP_SUBJECT_FORBIDDEN",
  "AMBIGUOUS_OPERATOR_MAPPING",
  "INVALID_DRIVER_PROFILE",
  "DRIVER_PROFILE_STORAGE_UNAVAILABLE",
  "VEHICLE_ELIGIBILITY_STORAGE_UNAVAILABLE",
  "DRIVER_ALREADY_EXISTS",
  "INVALID_VEHICLE_ELIGIBILITY_ITEM",
  "INVALID_VEHICLE_ELIGIBILITY_CAPABILITY",
  "INVALID_VEHICLE_LICENSE_TYPE",
  "INVALID_SUPPORTED_PRODUCTS",
  "INVALID_SERVICE_PRODUCT_TYPE",
  "INVALID_SEAT_COUNT",
  "INVALID_LUGGAGE_CAPACITY",
  "INVALID_CONDITIONALLY_ALLOWED",
  "INVALID_REQUIRED_DOCUMENTS",
  "INVALID_TRAINING_REQUIRED",
  "INVALID_PERMIT_REQUIRED",
  "INVALID_EFFECTIVE_RANGE",
  "INVALID_EFFECTIVE_TIMESTAMP",
  "SERVICE_PRODUCT_INACTIVE",
  "VEHICLE_NOT_ELIGIBLE_FOR_SERVICE_PRODUCT",
  "DRIVER_NOT_ELIGIBLE_FOR_SERVICE_PRODUCT",
  "TAXI_METER_REQUIRED",
  "AIRPORT_PERMIT_REQUIRED",
  "FIXED_FARE_NOT_ALLOWED",
  "FIELD_REQUIRED",
  "FIELD_INVALID",
  "INVALID_NUMBER",
  "INVALID_COORDINATE",
  "INTERNAL_SERVER_ERROR",
]);
// Accept only UUID-shaped public request traces; arbitrary IDs are not output.
const PUBLIC_PREPARE_TRACE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// Diagnostic only: the caller still asserts response.ok() and never retries.
async function opsPrepareDiagnostic(response: {
  status(): number;
  json(): Promise<unknown>;
}): Promise<string> {
  const status = response.status();
  let code = "unclassified";
  let reason = "unclassified";
  let trace = "unavailable";
  if (status >= 400) {
    try {
      const body: unknown = await response.json();
      if (
        body === null ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        !("error" in body)
      ) {
        reason = "non-api-envelope";
      } else {
        const error = body.error;
        if (
          typeof error !== "string" &&
          (error === null || typeof error !== "object" || Array.isArray(error))
        ) {
          reason = "non-api-envelope";
        } else {
          const fields =
            typeof error === "string"
              ? null
              : (error as {
                  code?: unknown;
                  message?: unknown;
                  details?: unknown;
                  trace_id?: unknown;
                  traceId?: unknown;
                });
          const candidate = fields ? fields.code : error;
          if (
            typeof candidate === "string" &&
            PUBLIC_PREPARE_CODES.has(candidate)
          ) {
            code = candidate;
            if (code === "review_supply_unavailable" && fields) {
              const message = fields.message;
              reason =
                message === "Rehearsal product storage is unavailable."
                  ? "product-storage"
                  : message === "Reservation product is unavailable."
                    ? "reservation-product"
                    : message ===
                        "Established rehearsal supply templates are unavailable."
                      ? "supply-templates"
                      : "review_supply_unavailable";
            } else if (code === "VEHICLE_NOT_ELIGIBLE_FOR_SERVICE_PRODUCT") {
              const details = fields?.details;
              const candidateReason =
                details !== null &&
                typeof details === "object" &&
                !Array.isArray(details) &&
                "reason" in details
                  ? details.reason
                  : undefined;
              reason =
                candidateReason === "inactive" ||
                candidateReason === "unsupported_product" ||
                candidateReason === "license_type" ||
                candidateReason === "business_dispatch_eligibility" ||
                candidateReason === "platform_forwarding_not_allowed"
                  ? candidateReason
                  : candidateReason === undefined
                    ? "missing-domain-reason"
                    : "unrecognized-domain-reason";
            }
          }
          if (fields) {
            const candidateTrace = [fields.trace_id, fields.traceId].find(
              (value) =>
                typeof value === "string" && PUBLIC_PREPARE_TRACE.test(value),
            );
            if (typeof candidateTrace === "string") trace = candidateTrace;
          }
        }
      }
    } catch {
      // Empty/HTML/unparseable response must not mask the original HTTP failure.
      reason = "non-json";
    }
  }
  return `Ops prepare status=${status} code=${code} reason=${reason} trace=${trace}`;
}

// Public codes on the passenger BFF -> PassengerFare quote -> GeoService route
// call chain. Anything else stays "unclassified".
const PUBLIC_QUOTE_CODES = new Set([
  "CSRF_CHECK_FAILED",
  "PASSENGER_PROXY_PATH_NOT_ALLOWED",
  "PASSENGER_AUTHORITY_UNAVAILABLE",
  "REFRESH_FAILED",
  "AUTH_REQUIRED",
  "AUTH_REALM_DENIED",
  "AUTH_SCOPE_DENIED",
  "unauthorized",
  "invalid_grant",
  "validation_error",
  "unavailable",
  "VALIDATION_ERROR",
  "INVALID_COORDINATE",
  "GEO_PROVIDER_NOT_CONFIGURED",
  "GEO_PROVIDER_UNAVAILABLE",
  "GEO_PROVIDER_REJECTED",
  "GEO_PROVIDER_INVALID_RESPONSE",
  "GEO_ROUTE_INVALID_RESPONSE",
  "INTERNAL_SERVER_ERROR",
]);
// The route provider's own HTTP status separates a refused key (401/403) from a
// refused request (400/404); it is matched here, never copied through.
const PUBLIC_PROVIDER_STATUSES = new Set([
  400, 401, 403, 404, 408, 429, 500, 502, 503, 504,
]);

// Diagnostic only: the caller still requires HTTP 201 and never retries. Error
// messages, coordinates and the rest of the body never leave this function.
async function passengerQuoteDiagnostic(response: {
  status(): number;
  json(): Promise<unknown>;
}): Promise<string> {
  const status = response.status();
  let code = "unclassified";
  let reason = "unclassified";
  let trace = "unavailable";
  if (status !== 201) {
    try {
      const body = (await response.json()) as {
        error?:
          | string
          | {
              code?: unknown;
              details?: { http_status?: unknown; httpStatus?: unknown } | null;
              trace_id?: unknown;
              traceId?: unknown;
            }
          | null;
      } | null;
      const error = body?.error;
      if (!error) {
        // A platform 502 has no API envelope; the provider's 502 always does.
        reason = "non-api-envelope";
      } else {
        const fields = typeof error === "string" ? { code: error } : error;
        if (
          typeof fields.code === "string" &&
          PUBLIC_QUOTE_CODES.has(fields.code)
        )
          code = fields.code;
        const provider =
          fields.details?.http_status ?? fields.details?.httpStatus;
        if (
          typeof provider === "number" &&
          PUBLIC_PROVIDER_STATUSES.has(provider)
        )
          reason = `provider-http-${provider}`;
        const candidateTrace = fields.trace_id ?? fields.traceId;
        if (
          typeof candidateTrace === "string" &&
          PUBLIC_PREPARE_TRACE.test(candidateTrace)
        )
          trace = candidateTrace;
      }
    } catch {
      // An empty or HTML body must not replace the original HTTP failure.
      reason = "non-json";
    }
  }
  return `Passenger quote status=${status} code=${code} reason=${reason} trace=${trace}`;
}

const requireApi = createRequire(
  resolve(__dirname, "../../apps/api/package.json"),
);
const { Pool } = requireApi("pg") as typeof import("pg");
const TTL_MS = 15 * 60_000;
const ACTION_TIMEOUT_MS = 15_000;
// Poll interval while confirmCancelTarget waits for the cancel button to
// mount; it is charged against the same ACTION_TIMEOUT_MS deadline the
// subsequent click/dialog/response wait, not an additional budget of its
// own — see confirmCancelTarget and cancelRecoveredOrder below.
const CANCEL_TARGET_POLL_INTERVAL_MS = 200;
const NAVIGATION_TIMEOUT_MS = 30_000;
const CONFIRMATION_SUBSTEP_TIMEOUT_MS = 30_000;
const CONFIRMATION_TIMEOUT_MS = 120_000;

// Closed vocabulary only: never persist locator/error text, card IDs, response
// bodies or account data in the diagnostic journal.
type ConfirmationAction =
  | "inspect-payment-choice"
  | "open-payment-picker"
  | "payment-choice-visible"
  | "payment-choice-enabled"
  | "select-owned-payment"
  | "confirm-fees"
  | "booking-enabled"
  | "zero-browser-posts"
  | "zero-linked-orders"
  | "confirmation-screenshot";
type ConfirmationStage = {
  phase: "original" | "fresh";
  action: ConfirmationAction;
  state: "started" | "passed" | "failed";
};

function safeFailureCause(error: unknown) {
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  if (error && typeof error === "object" && "matcherResult" in error)
    return "assertion-failed";
  return "operation-failed";
}

async function linkedOrders(pax: Page, snapshotId: string) {
  if (!sharedDev) {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const result = await pool.query(
        "SELECT order_id::text FROM passenger.booking_histories WHERE fare_snapshot_id=$1 ORDER BY order_id",
        [snapshotId],
      );
      return result.rows.map((row: { order_id: string }) => row.order_id);
    } finally {
      await pool.end();
    }
  }
  return readAuthoritativeLinkedOrders(
    createPlaywrightRideListFetcher(
      pax.request,
      `${PAX}/api/passenger-app/rides`,
      camel,
    ),
    snapshotId,
  );
}

type CancelCleanupOutcome = "cancel-passed" | "already-cancelled";

// A step that throws after the browser's own cancel click already reached the
// backend (e.g. the response arrived after this step's own wait budget) still
// leaves `cancelled` false. Re-posting a cancel for that same order would only
// ever get rejected by the backend, so check the authoritative status first
// instead of re-submitting a cancel the order has already received. The
// check must confirm the *same* orderId is cancelled: a misread or wrong-order
// authority response must never be read as "nothing left to do" here, and
// must never cause this helper to touch any order other than the one passed
// in, so a readback failure always still attempts the real cancel for it.
function isConfirmedCancelled(
  orderId: string,
  snapshot: { order: { orderId?: string; status: string } },
) {
  return (
    snapshot.order.orderId === orderId && snapshot.order.status === "cancelled"
  );
}

// A readback that throws (non-200, unparseable body, network failure) proves
// nothing about this order's status. It must never be treated as "already
// cancelled" — that would skip the real cancel attempt below entirely. Only a
// readback that actually resolves and names this exact orderId as cancelled
// may short-circuit the cleanup.
async function tryConfirmedCancelled(
  pax: Page,
  orderId: string,
): Promise<boolean> {
  try {
    return isConfirmedCancelled(orderId, await authority(pax, orderId));
  } catch {
    return false;
  }
}

export async function cleanupUnfinishedCancel(
  pax: Page,
  orderId: string,
  info: Pick<TestInfo, "attach">,
  trace?: SameOrderCancelTrace,
): Promise<CancelCleanupOutcome> {
  try {
    if (await tryConfirmedCancelled(pax, orderId)) return "already-cancelled";
    const response = await pax.request.post(
      `${PAX}/api/passenger-app/rides/${orderId}/cancel`,
      {
        headers: { Origin: new URL(PAX).origin },
        data: { reason: "quote_expiry_acceptance_own_order_cleanup" },
      },
    );
    await info.attach("quote-expiry-own-created-order-cleanup", {
      contentType: "application/json",
      body: JSON.stringify({
        orderId,
        actualCancelHTTPStatus: response.status(),
      }),
    });
    if (response.status() === 201) return "cancel-passed";
    // The browser's own cancel attempt can still land between the read above
    // and this re-post, so the backend correctly refuses a second cancel with
    // a conflict. Only a confirmed same-order cancelled status may read that as
    // success; a failed or inconclusive recheck must fall through to the
    // genuine-failure assertion below, same as any other non-201 response.
    if (await tryConfirmedCancelled(pax, orderId)) return "already-cancelled";
    expect(response.status()).toBe(201);
    return "cancel-passed";
  } finally {
    // A trace started before the original cancel attempt gave up stays alive
    // through this cleanup call on purpose: the real backend can still answer
    // that same POST after our own wait budget elapsed, and this is the last
    // point in the journey where that late answer is still observable before
    // the page/context closes. Recording it here must never feed back into
    // which outcome this function returns above — it is evidence attached
    // after the fact, not a basis for skipping or retrying the cancel.
    if (trace) {
      await info.attach(
        "quote-expiry-recovered-cancel-late-observation-diagnostic",
        {
          contentType: "application/json",
          body: JSON.stringify({
            sameOrderRequestSeenAtMs: trace.requestSeenAtMs,
            sameOrderRequestFailedAtMs: trace.requestFailedAtMs,
            sameOrderResponseSeenAtMs: trace.responseSeenAtMs,
            sameOrderResponseStatus: trace.responseStatus,
          }),
        },
      );
      trace.detach();
    }
  }
}

export type SameOrderCancelTrace = {
  readonly requestSeenAtMs: number | null;
  readonly requestFailedAtMs: number | null;
  readonly responseSeenAtMs: number | null;
  readonly responseStatus: number | null;
  detach: () => void;
};

// A response for this exact cancelPath can keep arriving from the real
// backend after this attempt's own wait budget has already given up — the
// browser does not stop listening just because our JS-side wait did. The
// three events below each prove only what the browser itself observed for
// this exact request: `request` fires once the browser dispatches it — proof
// only that the browser attempted to send it, never that the backend
// received or processed it; `response` fires once the browser receives an
// HTTP response — proof the backend did answer, with whatever status;
// `requestfailed` fires on a client-observed failure (aborted, network
// error, etc.) and must not be read as proof the backend explicitly rejected
// the request, nor as proof it never reached the backend — it only means the
// browser itself never got back a usable response. Starting this trace
// before the attempt and keeping it alive across the attempt and the
// cleanup call that follows it is the only way to observe these without
// inferring anything from timing alone.
export function traceSameOrderCancelTraffic(
  pax: Page,
  orderId: string,
): SameOrderCancelTrace {
  const cancelPath = `/api/passenger-app/rides/${orderId}/cancel`;
  const matches = (url: string, method: string) =>
    new URL(url).pathname === cancelPath && method === "POST";
  const state: {
    requestSeenAtMs: number | null;
    requestFailedAtMs: number | null;
    responseSeenAtMs: number | null;
    responseStatus: number | null;
  } = {
    requestSeenAtMs: null,
    requestFailedAtMs: null,
    responseSeenAtMs: null,
    responseStatus: null,
  };
  const onRequest = (request: Request) => {
    if (
      state.requestSeenAtMs === null &&
      matches(request.url(), request.method())
    )
      state.requestSeenAtMs = Date.now();
  };
  const onRequestFailed = (request: Request) => {
    if (
      state.requestFailedAtMs === null &&
      matches(request.url(), request.method())
    )
      state.requestFailedAtMs = Date.now();
  };
  const onResponse = (response: Response) => {
    if (
      state.responseSeenAtMs === null &&
      matches(response.url(), response.request().method())
    ) {
      state.responseSeenAtMs = Date.now();
      state.responseStatus = response.status();
    }
  };
  pax.on("request", onRequest);
  pax.on("requestfailed", onRequestFailed);
  pax.on("response", onResponse);
  return {
    get requestSeenAtMs() {
      return state.requestSeenAtMs;
    },
    get requestFailedAtMs() {
      return state.requestFailedAtMs;
    },
    get responseSeenAtMs() {
      return state.responseSeenAtMs;
    },
    get responseStatus() {
      return state.responseStatus;
    },
    detach: () => {
      pax.off("request", onRequest);
      pax.off("requestfailed", onRequestFailed);
      pax.off("response", onResponse);
    },
  };
}

// Closed vocabulary only: this is attached verbatim, so it must never carry
// the actual URL or the actual order id the page happened to show.
type CancelTargetMatch =
  | "matched"
  | "page-mismatch"
  | "ambiguous-buttons"
  | "budget-expired";

// The 取消行程 button only ever appears on an order's own /rides/{orderId}
// page (ReviewRideControls renders `review-order-id` from that exact route
// param, apps/passenger-app-web/components/review-demo/ride-controls.tsx).
// If the browser is actually showing some other existing order's page when
// this journey means to cancel the order it just created, clicking the lone
// button there would cancel that *other* order instead, then this attempt
// would still time out waiting for its own orderId's response. This check
// must run, and must pass, before any click or dialog accept below — a
// mismatch (wrong page, or more than one matching button) must fail closed
// without touching the button, the dialog, or any other order.
//
// The cancel button itself only mounts once PassengerRidePage finishes its
// own ride-authority fetch (components/ride/passenger-ride-page.tsx); right
// after booking, the page can still be rendering its loading state, so a
// single immediate count() can observe a transient 0 that has nothing to do
// with a wrong page or an actual UI regression. That transient 0 must not be
// read as "ambiguous-buttons" — it must keep waiting, within the same budget
// click() itself would otherwise spend, until the button renders or the
// budget runs out. Once at least one button is observed, the result is
// treated as final: a stable multi-button render or a confirmed wrong page
// is a real mismatch, not something more waiting would resolve.
//
// `deadlineAtMs` is the single wall-clock deadline the caller already
// started counting against before calling in here — not a fresh budget of
// our own. Every wait below (the poll loop, and the readback of
// review-order-id, which can itself block on its own element appearing) is
// capped at whatever is left of that same deadline, computed from
// `Date.now()` at the point each wait starts. If nothing is left by the time
// we would otherwise wait, we stop and report "budget-expired" without
// touching the button, the page, or any order — the caller must not click or
// confirm anything once this happens.
async function confirmCancelTarget(
  pax: Page,
  orderId: string,
  deadlineAtMs: number,
): Promise<{ match: CancelTargetMatch; targetButtonCount: number }> {
  const button = pax.getByRole("button", { name: "取消行程", exact: true });
  let targetButtonCount = await button.count();
  while (targetButtonCount === 0) {
    const remainingMs = deadlineAtMs - Date.now();
    if (remainingMs <= 0) return { match: "budget-expired", targetButtonCount };
    await pax.waitForTimeout(
      Math.min(CANCEL_TARGET_POLL_INTERVAL_MS, remainingMs),
    );
    targetButtonCount = await button.count();
  }
  if (targetButtonCount !== 1)
    return { match: "ambiguous-buttons", targetButtonCount };
  const expectedPath = `/rides/${encodeURIComponent(orderId)}`;
  if (new URL(pax.url()).pathname !== expectedPath)
    return { match: "page-mismatch", targetButtonCount };
  const remainingForReadback = deadlineAtMs - Date.now();
  if (remainingForReadback <= 0)
    return { match: "budget-expired", targetButtonCount };
  const shown = await pax
    .getByTestId("review-order-id")
    .textContent({ timeout: remainingForReadback });
  if (shown !== orderId) return { match: "page-mismatch", targetButtonCount };
  return { match: "matched", targetButtonCount };
}

type CancelAttemptDiagnostic = {
  targetButtonCount: number;
  targetMatch: CancelTargetMatch;
  dialogSeenAtMs: number | null;
};

// confirmCancelTarget above is the only guard against clicking or confirming
// a cancel for whatever order the page actually shows instead of orderId; it
// must run before any click or dialog wait. `targetButtonCount` alone only
// guards a future UI regression (more than one matching button rendered) —
// it does not by itself prove the browser is even on this order's page. The
// recorded request/requestfailed/response timing below cannot prove what
// happened at the backend: a `request` event only shows the browser itself
// dispatched this exact POST, not that the backend received or processed
// it; a `requestfailed` event only shows the browser observed a client-side
// failure for that request, not that the backend explicitly rejected it —
// the backend may never have seen it, or may already have accepted it
// before the client-side failure was raised. A bare TimeoutError here
// cannot tell any of these apart by itself, and none of these events may be
// read as proof of anything beyond what the browser itself observed. When
// the caller passes its own `trace` (because it plans to keep observing
// through a subsequent cleanup call), this function attaches but does not
// detach it — that stays the caller's responsibility; without one, this
// function is fully self-contained as before.
//
// `deadlineAtMs` is set once, here, at the top — the single wall-clock
// budget for the whole attempt. confirmCancelTarget's own wait (the button
// mounting) is charged against this same deadline, not a fresh one, and
// whatever remains after it returns is what the dialog wait, the response
// wait, and the click itself are each explicitly capped at via Playwright's
// own `timeout` option — never left to fall back to the page's default
// timeout, which would silently grant a second full ACTION_TIMEOUT_MS on
// top of whatever confirmCancelTarget already spent. If the budget is
// already gone by the time confirmCancelTarget returns a match, this throws
// before touching the button or the dialog at all — a `timeout: 0` passed
// to any of these Playwright calls would mean "wait forever", not "already
// out of time", so a non-positive remainder must never reach them.
export async function cancelRecoveredOrder(
  pax: Page,
  orderId: string,
  info: Pick<TestInfo, "attach">,
  trace?: SameOrderCancelTrace,
) {
  const cancelPath = `/api/passenger-app/rides/${orderId}/cancel`;
  const ownTrace = trace ?? traceSameOrderCancelTraffic(pax, orderId);
  const deadlineAtMs = Date.now() + ACTION_TIMEOUT_MS;
  const diagnostic: CancelAttemptDiagnostic = {
    targetButtonCount: 0,
    targetMatch: "page-mismatch",
    dialogSeenAtMs: null,
  };
  try {
    const target = await confirmCancelTarget(pax, orderId, deadlineAtMs);
    diagnostic.targetButtonCount = target.targetButtonCount;
    diagnostic.targetMatch = target.match;
    if (diagnostic.targetMatch !== "matched")
      throw new Error(
        `cancelRecoveredOrder refused to act: target check=${diagnostic.targetMatch}`,
      );
    const remainingMs = deadlineAtMs - Date.now();
    if (remainingMs <= 0)
      throw new Error(
        "cancelRecoveredOrder refused to act: target check=budget-expired",
      );
    const dialog = pax
      .waitForEvent("dialog", { timeout: remainingMs })
      .then(async (value) => {
        expect(value.type()).toBe("confirm");
        expect(value.message()).toBe("確定要取消這趟行程嗎？");
        diagnostic.dialogSeenAtMs = Date.now();
        await value.accept();
      });
    const [response] = await Promise.all([
      pax.waitForResponse(
        (value) =>
          new URL(value.url()).pathname === cancelPath &&
          value.request().method() === "POST",
        { timeout: remainingMs },
      ),
      dialog,
      pax
        .getByRole("button", { name: "取消行程", exact: true })
        .first()
        .click({ timeout: remainingMs }),
    ]);
    return response;
  } finally {
    await info.attach("quote-expiry-recovered-cancel-attempt-diagnostic", {
      contentType: "application/json",
      body: JSON.stringify({
        targetButtonCount: diagnostic.targetButtonCount,
        targetMatch: diagnostic.targetMatch,
        dialogSeenAtMs: diagnostic.dialogSeenAtMs,
        sameOrderRequestSeenAtMs: ownTrace.requestSeenAtMs,
        sameOrderRequestFailedAtMs: ownTrace.requestFailedAtMs,
        sameOrderResponseSeenAtMs: ownTrace.responseSeenAtMs,
        sameOrderResponseStatus: ownTrace.responseStatus,
      }),
    });
    if (!trace) ownTrace.detach();
  }
}

// A readback that happens to show *some* order cancelled proves nothing: it
// must name this exact orderId before the journey trusts it as proof this
// order was cancelled. A DB/proxy bug that returns a different, already-
// cancelled order's row for this orderId must fail here, not read as success.
export async function confirmSameOrderCancelled(pax: Page, orderId: string) {
  const ride = await authority(pax, orderId);
  expect(
    ride.order.orderId,
    "authority readback must report this same orderId before its cancelled status can be trusted",
  ).toBe(orderId);
  expect(ride.order.status).toBe("cancelled");
}

test("a real fifteen-minute quote expires without booking, then requotes and cancels one real order", async ({
  browser,
}, info) => {
  const progress = createJourneyProgress(info.outputPath("safe-progress.json"));
  const step = progress.step;
  const confirmation: {
    stages: ConfirmationStage[];
    failure?: {
      phase: "original" | "fresh";
      action: ConfirmationAction;
      cause: ReturnType<typeof safeFailureCause>;
    };
    cleanup: (
      | "cancel-passed"
      | "cancel-failed"
      | "already-cancelled"
      | "close-passed"
      | "close-failed"
    )[];
  } = { stages: [], cleanup: [] };
  const saveConfirmation = () =>
    writeFileSync(
      info.outputPath("safe-confirmation-progress.json"),
      JSON.stringify(confirmation, null, 2),
    );
  async function confirmationStep<T>(
    phase: "original" | "fresh",
    action: ConfirmationAction,
    operation: () => Promise<T>,
  ): Promise<T> {
    const stage: ConfirmationStage = { phase, action, state: "started" };
    confirmation.stages.push(stage);
    saveConfirmation();
    try {
      const value = await step(`Confirmation ${phase}: ${action}`, () =>
        test.step(action, operation, {
          timeout: CONFIRMATION_SUBSTEP_TIMEOUT_MS,
        }),
      );
      stage.state = "passed";
      return value;
    } catch (error) {
      stage.state = "failed";
      confirmation.failure ??= {
        phase,
        action,
        cause: safeFailureCause(error),
      };
      throw error;
    } finally {
      saveConfirmation();
    }
  }
  const pages: Record<string, Page> = {};
  let cleanupError: unknown;
  let orderId = "";
  let cancelled = false;
  let sameOrderCancelTrace: SameOrderCancelTrace | undefined;
  let browserRidePOSTCount = 0;
  const publicPassenger = process.env.PAX_REVIEW_PUBLIC_PASSENGER === "true";
  const role = async (name: "pax" | "ops") => {
    const token =
      name === "pax" && publicPassenger
        ? undefined
        : process.env[
            name === "pax"
              ? "PAX_REVIEW_PASSENGER_ID_TOKEN"
              : "PAX_REVIEW_OPS_ID_TOKEN"
          ];
    if (sharedDev && !(name === "pax" && publicPassenger) && !token)
      throw new Error(`Missing existing credential for ${name}`);
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      timezoneId: "Asia/Taipei",
      ...(token
        ? {
            extraHTTPHeaders: {
              "X-Serverless-Authorization": `Bearer ${token}`,
            },
          }
        : {}),
    });
    // These are manually created contexts, so test.use actionTimeout alone
    // does not configure them. This also bounds context.request API calls.
    context.setDefaultTimeout(ACTION_TIMEOUT_MS);
    context.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    const page = await context.newPage();
    pages[name] = page;
    page.on("response", (response) =>
      progress.response(
        name,
        response.request().method(),
        response.url(),
        response.status(),
      ),
    );
    if (name === "pax")
      page.on("request", (request) => {
        if (
          new URL(request.url()).pathname === "/api/passenger-app/rides" &&
          request.method() === "POST"
        )
          browserRidePOSTCount++;
      });
    return page;
  };
  const pax = await step("Expiry Passenger context", () => role("pax"));
  const ops = await step("Expiry Ops context", () => role("ops"));
  try {
    await step(
      "Prepare existing synthetic external supply through the original Ops page",
      async () => {
        await ops.goto(`${OPS}/review`);
        const requested = ops.waitForResponse(
          (response) =>
            new URL(response.url()).pathname.endsWith(
              "/ops/review-demo/prepare",
            ) && response.request().method() === "POST",
        );
        await ops.getByRole("button", { name: "準備虛構演練車司" }).click();
        const response = await requested;
        expect(response.ok(), await opsPrepareDiagnostic(response)).toBe(true);
      },
    );
    await step("Expiry Passenger logs in through actual OTP endpoints", () =>
      signInOnReviewPage(pax, 77),
    );
    const paymentMethodId = await step(
      "Bind the active review provider through the original payment UI",
      () => bind(pax, "success"),
    );
    const scheduledAt = await step(
      "Original form selects two points and a time beyond the real expiry",
      async () => {
        await pax.goto(`${PAX}/`);
        const agree = pax.getByRole("button", {
          name: "我已閱讀並同意",
          exact: true,
        });
        await expect(
          agree.or(pax.getByLabel("示範上車地點", { exact: true })),
        ).toBeVisible();
        if (await agree.isVisible()) await agree.click();
        await pax
          .getByLabel("示範上車地點", { exact: true })
          .selectOption("review-banqiao");
        await pax
          .getByLabel("示範下車地點", { exact: true })
          .selectOption("review-city-hall");
        const value = await pax.evaluate(() => {
          const date = new Date(
            Math.ceil((Date.now() + 60 * 60_000) / 60_000) * 60_000,
          );
          const pad = (v: number) => String(v).padStart(2, "0");
          return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
        });
        await pax.getByLabel("預約時間", { exact: true }).fill(value);
        return value;
      },
    );
    async function quote() {
      const sentAtMs = Date.now();
      const requested = pax.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/passenger-app/quotes" &&
          response.request().method() === "POST",
      );
      await pax.getByRole("button", { name: "試算車資", exact: true }).click();
      const response = await requested;
      expect(response.status(), await passengerQuoteDiagnostic(response)).toBe(
        201,
      );
      const data = camel(await response.json()).data;
      expect(data.serviceAreaResult).toBe("serviceable");
      expect(data.fareSnapshotId).toMatch(/^[0-9a-f-]{36}$/);
      const expiresAtMs = Date.parse(data.expiresAt);
      expect(expiresAtMs - sentAtMs).toBeGreaterThan(TTL_MS - 15_000);
      expect(expiresAtMs - sentAtMs).toBeLessThan(TTL_MS + 15_000);
      await expect(
        pax.getByLabel("我已確認費用與優惠說明", { exact: true }),
      ).toBeVisible();
      return {
        snapshotId: data.fareSnapshotId as string,
        expiresAt: data.expiresAt as string,
        expiresAtMs,
        sentAtMs,
        command: response.request().postDataJSON(),
      };
    }
    const first = await step(
      "Original quote has the unchanged real fifteen-minute expiry",
      quote,
    );
    async function prepareConfirmation(phase: "original" | "fresh") {
      // 附錄 E-19b: the owned card list opens from the 支付方式 row.
      const choice = pax.locator(`input[value="${paymentMethodId}"]`);
      if (
        !(await confirmationStep(phase, "inspect-payment-choice", () =>
          choice.isVisible(),
        ))
      )
        await confirmationStep(phase, "open-payment-picker", () =>
          pax.getByRole("button", { name: /^變更支付方式：/ }).click(),
        );
      await confirmationStep(phase, "payment-choice-visible", () =>
        expect(choice).toBeVisible(),
      );
      await confirmationStep(phase, "payment-choice-enabled", () =>
        expect(choice).toBeEnabled(),
      );
      await confirmationStep(phase, "select-owned-payment", () =>
        choice.check(),
      );
      await confirmationStep(phase, "confirm-fees", () =>
        pax.getByLabel("我已確認費用與優惠說明", { exact: true }).check(),
      );
      await confirmationStep(phase, "booking-enabled", () =>
        expect(
          pax.getByRole("button", { name: "確認叫車", exact: true }),
        ).toBeEnabled(),
      );
    }
    await test.step(
      "Original confirmation preparation budget",
      () =>
        step(
          "Original confirmation is prepared but never submitted",
          async () => {
            await prepareConfirmation("original");
            await confirmationStep(
              "original",
              "zero-browser-posts",
              async () => {
                expect(browserRidePOSTCount).toBe(0);
              },
            );
            await confirmationStep(
              "original",
              "zero-linked-orders",
              async () => {
                expect(await linkedOrders(pax, first.snapshotId)).toEqual([]);
              },
            );
            await confirmationStep(
              "original",
              "confirmation-screenshot",
              async () => {
                await info.attach("quote-expiry-original-confirmation-pax", {
                  body: await pax.screenshot({
                    fullPage: true,
                    timeout: ACTION_TIMEOUT_MS,
                  }),
                  contentType: "image/png",
                });
              },
            );
          },
        ),
      { timeout: CONFIRMATION_TIMEOUT_MS },
    );
    const expiredAtMs = await step(
      "Real clocks reach expiry and the original page invalidates the unsent quote",
      async () => {
        await expect
          .poll(() => Date.now(), {
            timeout: TTL_MS + 30_000,
            intervals: [1000],
          })
          .toBeGreaterThan(first.expiresAtMs + 1000);
        await expect(
          pax.getByText("費率試算已過期，請重新試算。", { exact: true }),
        ).toBeVisible();
        await expect(
          pax.getByRole("button", { name: "確認叫車", exact: true }),
        ).toHaveCount(0);
        await expect(
          pax.getByLabel("我已確認費用與優惠說明", { exact: true }),
        ).toHaveCount(0);
        await expect(pax.getByLabel("預約時間", { exact: true })).toHaveValue(
          scheduledAt,
        );
        await expect(
          pax.getByLabel("示範上車地點", { exact: true }),
        ).toHaveValue("review-banqiao");
        await expect(
          pax.getByLabel("示範下車地點", { exact: true }),
        ).toHaveValue("review-city-hall");
        expect(Date.now() - first.sentAtMs).toBeGreaterThanOrEqual(TTL_MS);
        expect(browserRidePOSTCount).toBe(0);
        expect(await linkedOrders(pax, first.snapshotId)).toEqual([]);
        await info.attach("quote-expiry-expired-original-form-pax", {
          body: await pax.screenshot({ fullPage: true }),
          contentType: "image/png",
        });
        return Date.now();
      },
    );
    const refusal = await step(
      "Actual backend refuses an expired snapshot without committing an order",
      async () => {
        const response = await pax.request.post(
          `${PAX}/api/passenger-app/rides`,
          {
            headers: {
              Origin: new URL(PAX).origin,
              "x-request-id": randomUUID(),
            },
            data: {
              scheduledAt: first.command.scheduledAt,
              origin: {
                lat: first.command.originLat,
                lng: first.command.originLng,
              },
              destination: {
                lat: first.command.destinationLat,
                lng: first.command.destinationLng,
              },
              paymentMethodId,
              fareSnapshotId: first.snapshotId,
              passengerConfirmedAt: new Date().toISOString(),
            },
          },
        );
        expect(response.status()).toBe(400);
        const data = await response.json();
        expect(data.error.code).toBe("FARE_QUOTE_EXPIRED");
        expect(await linkedOrders(pax, first.snapshotId)).toEqual([]);
        return {
          actualHTTPStatus: response.status(),
          actualErrorCode: data.error.code as string,
          actualDirectExpiredCreatePOSTCount: 1,
        };
      },
    );
    const fresh = await step(
      "Original form requotes the retained route and clears the prior fee confirmation",
      async () => {
        const data = await quote();
        expect(data.snapshotId).not.toBe(first.snapshotId);
        expect(data.command).toEqual(first.command);
        await expect(
          pax.getByLabel("我已確認費用與優惠說明", { exact: true }),
        ).not.toBeChecked();
        await expect(
          pax.getByRole("button", { name: "確認叫車", exact: true }),
        ).toBeDisabled();
        await expect(
          pax.getByText("費率試算已過期，請重新試算。", { exact: true }),
        ).toHaveCount(0);
        await info.attach("quote-expiry-fresh-confirmation-pax", {
          body: await pax.screenshot({ fullPage: true }),
          contentType: "image/png",
        });
        return data;
      },
    );
    await step(
      "Original confirmation books one real order using only the new snapshot",
      async () => {
        await prepareConfirmation("fresh");
        const requested = pax.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === "/api/passenger-app/rides" &&
            response.request().method() === "POST",
        );
        await pax
          .getByRole("button", { name: "確認叫車", exact: true })
          .click();
        const response = await requested;
        expect(response.status()).toBe(201);
        expect(response.request().postDataJSON().fareSnapshotId).toBe(
          fresh.snapshotId,
        );
        orderId = camel(await response.json()).data.ride.order.orderId;
        expect(orderId).toMatch(/^[0-9a-f-]{36}$/);
        await expect(pax.getByTestId("review-order-id")).toHaveText(orderId);
        expect(browserRidePOSTCount).toBe(1);
        expect(await linkedOrders(pax, first.snapshotId)).toEqual([]);
        expect(await linkedOrders(pax, fresh.snapshotId)).toEqual([orderId]);
        await opsRead(ops, orderId);
      },
    );
    await step(
      "Passenger cancels the recovered order and Ops reads the same UUID",
      async () => {
        sameOrderCancelTrace = traceSameOrderCancelTraffic(pax, orderId);
        const response = await cancelRecoveredOrder(
          pax,
          orderId,
          info,
          sameOrderCancelTrace,
        );
        expect(response.status()).toBe(201);
        await confirmSameOrderCancelled(pax, orderId);
        cancelled = true;
        sameOrderCancelTrace.detach();
        sameOrderCancelTrace = undefined;
        await opsRead(ops, orderId);
        await expect(ops.getByTestId("ops-review-order-status")).toHaveText(
          "cancelled",
        );
        const rows = await recordOrderEvidence(
          orderId,
          "quote-expiry-recovered-cancelled",
          { pax, ops },
          info,
        );
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) {
          expect(row.order_id).toBe(orderId);
          expect(row.payment_id ?? null).toBeNull();
          expect(row.rating_id ?? null).toBeNull();
          if (!sharedDev) expect(row.fare_snapshot_id).toBe(fresh.snapshotId);
        }
        expect(await linkedOrders(pax, first.snapshotId)).toEqual([]);
        expect(await linkedOrders(pax, fresh.snapshotId)).toEqual([orderId]);
      },
    );
    await info.attach(
      "quote-expiry-real-time-refusal-requote-and-same-order-facts",
      {
        contentType: "application/json",
        body: JSON.stringify({
          candidateSha: process.env.PAX_QUOTE_EXPIRY_SOURCE_SHA,
          orderId,
          unchangedQuoteTTLms: TTL_MS,
          firstQuoteId: first.snapshotId,
          firstRequestedAtMs: first.sentAtMs,
          actualFirstExpiresAt: first.expiresAt,
          actualExpiryObservedAtMs: expiredAtMs,
          actualElapsedSinceFirstRequestMs: expiredAtMs - first.sentAtMs,
          freshQuoteId: fresh.snapshotId,
          actualFreshExpiresAt: fresh.expiresAt,
          actualOriginalDraftPreserved: true,
          actualPriorFeeConfirmationReset: true,
          actualBrowserRidePOSTCountDuringWait: 0,
          actualSuccessfulBrowserRidePOSTCount: browserRidePOSTCount,
          refusal,
          actualExpiredQuoteLinkedOrders: await linkedOrders(
            pax,
            first.snapshotId,
          ),
          actualFreshQuoteLinkedOrders: await linkedOrders(
            pax,
            fresh.snapshotId,
          ),
          actualRecoveredOrderCancelledReadByPassengerAndOps: cancelled,
          actualInternalNetworkMocks: false,
          actualClockAdvanced: false,
          actualBackendExpiryConfigurationChanged: false,
          externalSMSSimulated: true,
          ...paymentEvidence(pax),
        }),
      },
    );
  } catch (error) {
    // A parent preparation deadline can interrupt a child before its catch.
    // Persist that last safe operation before any cancellation/context close.
    const active = [...confirmation.stages]
      .reverse()
      .find((stage) => stage.state === "started");
    if (active) {
      active.state = "failed";
      confirmation.failure ??= {
        phase: active.phase,
        action: active.action,
        cause: safeFailureCause(error),
      };
    }
    saveConfirmation();
    throw error;
  } finally {
    try {
      if (orderId && !cancelled) {
        confirmation.cleanup.push(
          await cleanupUnfinishedCancel(
            pax,
            orderId,
            info,
            sameOrderCancelTrace,
          ),
        );
      }
    } catch (error) {
      cleanupError = error;
      confirmation.cleanup.push("cancel-failed");
    }
    const closed = await Promise.allSettled(
      Object.values(pages).map((page) => page.context().close()),
    );
    for (const result of closed) {
      confirmation.cleanup.push(
        result.status === "fulfilled" ? "close-passed" : "close-failed",
      );
      if (result.status === "rejected") cleanupError ??= result.reason;
    }
    saveConfirmation();
  }
  // A rethrown action failure bypasses this statement after all pages close.
  // Cleanup errors still fail an otherwise successful journey.
  if (cleanupError) throw cleanupError;
});
