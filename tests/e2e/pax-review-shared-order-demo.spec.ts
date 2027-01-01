import {
  bindReviewCard,
  paymentEvidence,
  reviewProvider,
} from "./pax-review-shared-order/payment-binding";
import {
  expect,
  test,
  type BrowserContext,
  type Page,
  type TestInfo,
  type Response as BrowserResponse,
} from "@playwright/test";
import {
  finishNamedInterruptedTrip,
  INTERRUPTED_TRIP_20261222,
  trackInterruptedRehearsal,
} from "./pax-review-shared-order/interrupted-rehearsal-finalizer";
import type { ActionReceipt } from "@drts/contracts";
import { readFile } from "node:fs/promises";
import { recordOrderEvidence } from "./pax-review-shared-order/evidence";
import {
  verifyHistoricalPlatformAdminReadback,
  verifyPlatformAdminOriginalTripReadback,
} from "./pax-review-shared-order/rating-readback";
import { createJourneyProgress } from "./pax-review-shared-order/progress";
import {
  observeSharedOrderDriverTasks,
  sharedOrderDriverSession,
} from "./passenger-shared-order-observation";
import {
  signInBookablePassenger,
  signInOnReviewPage,
} from "./pax-review-shared-order/rehearsal-passenger";
import { roleBrowser } from "./pax-bureau-acceptance/role-browser";
import {
  observeRatingClick,
  observeRatingPost,
  ratingReadback,
  verifyRatingEvidence,
} from "./pax-bureau-acceptance/uc11-rating-evidence";
import {
  finish as finishExactAssignedTask,
  LIVE_TRIP_DURATION,
} from "./pax-review-shared-order/additional-journey";
import { bookingResponseDiagnostic } from "./pax-review-shared-order/booking-diagnostic";
import { dispatchResponseDiagnostic } from "./pax-review-shared-order/dispatch-diagnostic";
import {
  createDispatchInOrdinaryWorkspace,
  assignInOrdinaryWorkspace,
} from "./pax-review-shared-order/ordinary-ops-dispatch";
import {
  assertPassengerArrivedRideDom,
  assertPassengerAssignedRideDom,
  assertPassengerCompletedRideDom,
  assertPassengerOnTripRideDom,
  assertPassengerSearchingRideDom,
  verifyOriginalPassengerReceiptInBrowser,
  type ObservedPassengerDomState,
} from "./pax-review-shared-order/passenger-ride-and-receipt";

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

type JourneyStep = ReturnType<typeof createJourneyProgress>["step"];

const sharedDev = process.env.PAX_REVIEW_SHARED_DEV_SMOKE === "true";
const PAX = process.env.PAX_REVIEW_PASSENGER_ORIGIN || "http://localhost:3319";
const OPS = process.env.PAX_REVIEW_OPS_ORIGIN || "http://127.0.0.1:3202";
const PLATFORM_ADMIN =
  process.env.PAX_REVIEW_PLATFORM_ADMIN_ORIGIN ||
  (sharedDev ? "" : "http://127.0.0.1:3204");
const privateDriverOrigin = process.env.PAX_REVIEW_DRIVER_ORIGIN?.replace(
  /\/$/,
  "",
);
if (sharedDev && !privateDriverOrigin)
  throw new Error("Missing configured private Driver origin");
const DRIVER = sharedDev
  ? `${privateDriverOrigin}/review-driver`
  : "http://127.0.0.1:3101";
const camel = (value: any): any =>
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

// Playwright's APIRequestContext GETs share one keep-alive Node agent per
// worker, keyed by host:port. `connection: close` on *this* request cannot
// stop it from being handed a socket some *earlier* same-origin GET left in
// that agent's free-socket pool; Node's Agent.addRequest reuses whatever is
// free regardless of the new request's own headers. If that earlier read
// didn't also close its own connection, the pooled socket can go stale
// during later UI work and reset on reuse (read ECONNRESET, runs
// 50886658585, 50914340974) on a GET that has nothing to do with the one
// that pooled it. Every Ops control-plane-proxy GET goes through this
// helper so none of them ever leaves a reusable socket for a later one to
// inherit.
async function opsRequest(ops: Page, path: string) {
  return ops.request.get(`${OPS}${path}`, {
    headers: { connection: "close" },
    maxRetries: 0,
  });
}

async function authority(page: Page, id: string) {
  const response = await page.request.get(
    `${PAX}/api/passenger-app/rides/${id}`,
  );
  expect(response.status()).toBe(200);
  return camel(await response.json()).data.ride;
}

async function registerDriver(
  ops: Page,
  driver: Page,
  base: string,
  step: JourneyStep,
  driverId = "pax-review-driver-a",
) {
  const activationToken = await step("Ops invite driver device", async () => {
    await ops.getByLabel("演練司機", { exact: true }).selectOption(driverId);
    const invitation = ops.waitForResponse(
      (r) =>
        r.url().endsWith("/auth/driver/device/invite") &&
        r.request().method() === "POST",
    );
    await ops.getByRole("button", { name: "發出司機裝置啟用連結" }).click();
    const response = await invitation;
    expect(response.status()).toBeLessThan(300);
    const activationToken = camel(await response.json()).data.activationToken;
    expect(typeof activationToken).toBe("string");
    return activationToken;
  });
  const session = await step("Driver opens the activation link", async () => {
    const [registration] = await Promise.all([
      driver.waitForResponse(
        (r) =>
          r.url().endsWith("/auth/driver/device/register") &&
          r.request().method() === "POST",
      ),
      driver.goto(
        `${base}/driver-activate#token=${encodeURIComponent(activationToken)}`,
      ),
    ]);
    expect(registration.status()).toBeLessThan(300);
    await expect(driver).not.toHaveURL(/\/driver-activate/);
    return sharedOrderDriverSession(await registration.json(), driverId);
  });
  await step("Driver open jobs after registration", async () => {
    await driver.getByText("任務", { exact: true }).first().click();
    await expect(driver).toHaveURL(/\/jobs$/);
    await ops.getByRole("button", { name: "隱藏啟用連結" }).click();
  });
  return session;
}

/** The rehearsal phone comes from the run id (0900000000–0900000099) and each
 * run binds two cards, so a phone's third run would hit the five-card cap.
 * Remove earlier runs' cards through the ordinary UI before binding.
 *
 * A card that an unsettled ride still uses cannot be removed (409
 * pending_payment_block). An earlier run that failed mid-trip leaves such a
 * ride, and `gh run rerun` keeps the run id, so it draws the same phone: run
 * 51027807261 attempt 2 failed here after attempt 1 stopped on trip. Skip
 * those cards and remove an earlier one; any other refusal still fails. */
async function freeCardSlots(page: Page, needed: number) {
  await page.goto(`${PAX}/account/payment-methods`);
  const remove = page.getByRole("button", { name: "刪除", exact: true });
  await expect(
    remove.first().or(page.getByText("尚未設定付款卡片", { exact: true })),
  ).toBeVisible();
  // Refused cards stay at the end of the list because removal goes from the
  // last card backwards, so the next candidate is always `count - 1 - held`.
  let held = 0;
  let count = await remove.count();
  // Check the active profile before deleting any earlier rehearsal card.
  if (count > 5 - needed) await reviewProvider(page, PAX);
  while (count > 5 - needed && held < count) {
    await remove.nth(count - 1 - held).click();
    const removed = page.waitForResponse(
      (r) =>
        /\/payment-methods\/[^/]+$/.test(new URL(r.url()).pathname) &&
        r.request().method() === "DELETE",
    );
    await page.getByRole("button", { name: "確定刪除", exact: true }).click();
    const response = await removed;
    if (response.ok()) {
      count -= 1;
      await expect(remove).toHaveCount(count);
      continue;
    }
    const code = String(
      camel(await response.json().catch(() => ({}))).error?.code ?? "",
    );
    expect(`${response.status()} ${code}`, "Remove an earlier run's card").toBe(
      "409 pending_payment_block",
    );
    console.log(
      `[shared-order] card ${count - held} of ${count} is held by an unsettled ride; trying an earlier one`,
    );
    await page.getByRole("button", { name: "取消", exact: true }).click();
    await expect(remove).toHaveCount(count);
    held += 1;
  }
  expect(
    count,
    `Free ${needed} card slot(s): ${held} card(s) are held by unsettled rides`,
  ).toBeLessThanOrEqual(5 - needed);
}

async function bind(page: Page, scenario: "success" | "retry_once") {
  return bindReviewCard(page, PAX, scenario);
}

async function book(
  page: Page,
  paymentMethodId: string,
  unpaidRejection = false,
  accessible = false,
) {
  await page.goto(`${PAX}/`);
  const ack = page.getByRole("button", { name: "我已閱讀並同意", exact: true });
  // The plan header shows 建立乘車需求, or 費用與優惠說明 on the first-use
  // fee gate (附錄 E-19a). Settings load separately; wait for the actual
  // disclosure or form before deciding whether to agree.
  await expect(
    page.getByText(/^(建立乘車需求|費用與優惠說明)$/).first(),
  ).toBeVisible();
  await expect(
    ack.or(page.getByLabel("示範上車地點", { exact: true })),
  ).toBeVisible();
  if (await ack.isVisible()) await ack.click();
  await page
    .getByLabel("示範上車地點", { exact: true })
    .selectOption("review-banqiao");
  await page
    .getByLabel("示範下車地點", { exact: true })
    .selectOption("review-city-hall");
  // The review runtime explicitly selects the existing one-minute lead
  // configuration. Keep enough real margin for quote/confirmation and wait
  // until that scheduled instant before the actual Driver UI starts the trip.
  const localTime = await page.evaluate(() => {
    const date = new Date(Math.ceil((Date.now() + 120_000) / 60_000) * 60_000);
    const pad = (v: number) => String(v).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  });
  await page.getByLabel("預約時間", { exact: true }).fill(localTime);
  if (accessible) {
    await page.getByRole("checkbox", { name: "輪椅需求", exact: true }).check();
    const [quoted] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/passenger-app/quotes" &&
          response.request().method() === "POST",
      ),
      page.getByRole("button", { name: "試算車資", exact: true }).click(),
    ]);
    expect(quoted.ok()).toBe(true);
    expect(camel(quoted.request().postDataJSON()).serviceSelection).toEqual({
      accessible: true,
    });
    expect(camel(await quoted.json()).data.serviceSelection).toEqual({
      accessible: true,
    });
  } else {
    await page.getByRole("button", { name: "試算車資", exact: true }).click();
  }
  await expect(page.getByText(/NT\$ (85|105)/).first()).toBeVisible();
  // The existing confirmation sheet owns payment selection. Require the
  // newly bound method itself; selecting another card would change B's PSP case.
  // 附錄 E-19b shows the selected card as the 支付方式 row; the owned card list
  // opens from that row (it is already open while no card is selected).
  const choice = page.locator(`input[value="${paymentMethodId}"]`);
  if (!(await choice.isVisible()))
    await page.getByRole("button", { name: /^變更支付方式：/ }).click();
  await expect(choice).toBeVisible();
  await choice.check();
  await page.getByRole("checkbox", { name: "我已確認費用與優惠說明" }).check();
  const created = page.waitForResponse(
    (r) =>
      r.url().endsWith("/passenger-app/rides") &&
      r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "確認叫車", exact: true }).click();
  const response = await created;
  if (unpaidRejection) {
    expect(response.status()).toBe(409);
    expect((await response.json()).error.code).toBe("pending_payment_block");
    await expect(
      page.getByText("您有一筆行程扣款失敗，請結清後再繼續叫車。").first(),
    ).toBeVisible();
    return "";
  }
  expect(
    response.status(),
    await bookingResponseDiagnostic(response),
  ).toBeLessThan(300);
  const id = camel(await response.json()).data.ride.order.orderId as string;
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  await expect(page).toHaveURL(new RegExp(`/rides/${id}$`));
  await expect(page.getByTestId("review-order-id")).toHaveText(id);
  return id;
}

async function bookAndCheckPassengerRide(
  page: Page,
  paymentMethodId: string,
  options: { accessible?: boolean; info?: TestInfo } = {},
) {
  const orderId = await book(page, paymentMethodId, false, options.accessible);
  await assertPassengerSearchingRideDom(page, orderId, authority, options.info);
  return orderId;
}

async function opsRead(ops: Page, orderId: string) {
  await ops.getByLabel("訂單 UUID", { exact: true }).fill(orderId);
  await ops.getByRole("button", { name: "讀回同單", exact: true }).click();
  await expect(ops.getByTestId("ops-review-order-id")).toHaveText(orderId);
}

async function readCompletedByOps(ops: Page, orderId: string) {
  await opsRead(ops, orderId);
  await expect(ops.getByTestId("ops-review-order-status")).toHaveText(
    "completed",
  );
  const response = await opsRequest(
    ops,
    `/control-plane-proxy/orders/${orderId}`,
  );
  expect(response.status()).toBe(200);
  expect(camel(await response.json()).data).toMatchObject({
    orderId,
    status: "completed",
  });
}

async function submitLostItemForCompletedRide(
  pax: Page,
  ops: Page,
  orderId: string,
  info: TestInfo,
) {
  const description = "演練遺失物：藍色虛構雨傘（無真人失物）";
  const content = "同一趟已完成行程的遺失物演練，請依原客服流程處理。";
  await pax
    .getByRole("button", { name: "客訴與遺失物表單", exact: true })
    .click();
  await pax.getByRole("combobox").selectOption("lost_item");
  await pax.getByPlaceholder("遺失物描述", { exact: true }).fill(description);
  await pax
    .getByPlaceholder("請描述您的問題，如為遺失物請說明特徵...", {
      exact: true,
    })
    .fill(content);
  await pax.getByRole("checkbox", { name: /同意客服人員/ }).check();
  const submitted = pax.waitForResponse(
    (response) =>
      new URL(response.url()).pathname ===
        `/api/passenger-app/rides/${orderId}/complaints` &&
      response.request().method() === "POST",
  );
  await pax.getByRole("button", { name: "確認送出", exact: true }).click();
  const response = await submitted;
  expect(response.status()).toBeLessThan(300);
  const caseNo = camel(await response.json()).data.complaintId as string;
  expect(caseNo).toMatch(/^PAX-[0-9a-f-]{36}$/);
  await expect(pax.getByTestId("passenger-complaint-id")).toHaveText(caseNo);
  await expect(pax.getByTestId("passenger-complaint-ack")).toHaveAttribute(
    "data-order-id",
    orderId,
  );
  await expect(
    pax.getByText("我們已收到您的問題", { exact: true }),
  ).toBeVisible();
  await info.attach("A-lost-item-submitted-pax", {
    body: await pax.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
  const readback = await opsRequest(
    ops,
    `/control-plane-proxy/complaints/${caseNo}`,
  );
  expect(readback.status()).toBe(200);
  const complaint = camel(await readback.json()).data;
  expect(complaint).toMatchObject({
    caseNo,
    caseSource: "app",
    relatedOrderId: orderId,
    category: "lost_and_found",
    status: "new",
  });
  expect(complaint.description).toContain(description);
  expect(complaint.description).toContain(content);
  expect(complaint.description).toContain("同意客服聯繫：是");
  await ops.goto(`${OPS}/complaints/${caseNo}`);
  await expect(
    ops.locator(`a[href="/dispatch/${orderId}"]`).first(),
  ).toBeVisible();
  await expect(
    ops.getByText(description, { exact: false }).first(),
  ).toBeVisible();
  const timelineResponse = await opsRequest(
    ops,
    `/control-plane-proxy/complaints/${caseNo}/timeline`,
  );
  expect(timelineResponse.status()).toBe(200);
  const timeline = camel(await timelineResponse.json()).data.items;
  expect(timeline).toHaveLength(1);
  expect(timeline[0].action).toBe("case_created");
  await expect(ops.getByText("轉入合規佇列", { exact: true })).toHaveCount(0);
  const progress = ops.getByTestId("complaint-progress");
  await expect(progress.getByText("complete", { exact: true })).toHaveCount(1);
  await expect(progress.getByText("current", { exact: true })).toHaveCount(1);
  await expect(progress.getByText("upcoming", { exact: true })).toHaveCount(2);
  await info.attach("A-lost-item-case-ops", {
    body: await ops.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
  await info.attach("A-lost-item-same-order-case-facts", {
    body: JSON.stringify({
      orderId,
      caseNo,
      category: complaint.category,
      caseSource: complaint.caseSource,
      status: complaint.status,
      relatedOrderId: complaint.relatedOrderId,
      contactConsent: true,
      content,
      lostItemDescription: description,
      actualTimelineActions: timeline.map(
        (entry: { action: string }) => entry.action,
      ),
      actualProgress: { complete: 1, current: 1, upcoming: 2 },
      scope: "Passenger real form POST, Ops real case API and actual case page",
      resolvedOrReturned: false,
    }),
    contentType: "application/json",
  });
  const listTimelineRequest = ops.waitForResponse(
    (response) =>
      response.url().endsWith(`/complaints/${caseNo}/timeline`) &&
      response.request().method() === "GET",
  );
  await ops.goto(`${OPS}/complaints?caseNo=${encodeURIComponent(caseNo)}`);
  const listTimelineResponse = await listTimelineRequest;
  expect(listTimelineResponse.status()).toBe(200);
  const listTimeline = camel(await listTimelineResponse.json()).data.items;
  expect(listTimeline).toEqual(timeline);
  await expect(
    ops.locator(`a[href="/dispatch?orderId=${orderId}"]`).first(),
  ).toBeVisible();
  await expect(
    ops
      .getByTestId("complaint-list-activity")
      .getByText(timeline[0].note, { exact: true }),
  ).toBeVisible();
  await info.attach("A-lost-item-case-list-ops", {
    body: await ops.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
  await info.attach("A-lost-item-case-list-facts", {
    body: JSON.stringify({
      orderId,
      caseNo,
      timelineActions: listTimeline.map(
        (entry: { action: string }) => entry.action,
      ),
      displayedNote: timeline[0].note,
      scope: "ordinary complaints workspace, actual SDK/BFF timeline and DOM",
      resolvedOrReturned: false,
    }),
    contentType: "application/json",
  });
  const handlingNote = `演練處理備註：已核對同單 ${orderId}；真人聯繫另驗。`;
  await ops
    .getByTestId("complaint-list-actions")
    .getByRole("button", { name: "新增備註", exact: true })
    .click();
  await ops.getByLabel("調查備註", { exact: true }).fill(handlingNote);
  const noteRequest = ops.waitForResponse(
    (response) =>
      response.url().endsWith(`/complaints/${caseNo}/notes`) &&
      response.request().method() === "POST",
  );
  await ops.getByRole("button", { name: "確認", exact: true }).click();
  expect((await noteRequest).status()).toBeLessThan(300);
  await verifyRealCaseAudit(
    ops,
    await noteRequest,
    info,
    orderId,
    caseNo,
    "add_complaint_case_note",
    "add-note",
  );
  // Keep this page mounted: a reload would hide a stale workspace defect.
  await expect(
    ops
      .getByTestId("complaint-list-activity")
      .getByText(handlingNote, { exact: true }),
  ).toBeVisible();
  const updatedCaseResponse = await opsRequest(
    ops,
    `/control-plane-proxy/complaints/${caseNo}`,
  );
  expect(updatedCaseResponse.status()).toBe(200);
  const updatedCase = camel(await updatedCaseResponse.json()).data;
  expect(updatedCase).toMatchObject({
    caseNo,
    relatedOrderId: orderId,
    status: "under_investigation",
  });
  const updatedTimelineResponse = await opsRequest(
    ops,
    `/control-plane-proxy/complaints/${caseNo}/timeline`,
  );
  expect(updatedTimelineResponse.status()).toBe(200);
  const updatedTimeline = camel(await updatedTimelineResponse.json()).data
    .items;
  expect(
    updatedTimeline.map((entry: { action: string }) => entry.action),
  ).toEqual(["case_created", "case_note_added"]);
  expect(updatedTimeline[1].note).toBe(handlingNote);
  await info.attach("A-lost-item-case-list-after-note-ops", {
    body: await ops.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
  await info.attach("A-lost-item-case-list-after-note-facts", {
    body: JSON.stringify({
      orderId,
      caseNo,
      status: updatedCase.status,
      relatedOrderId: updatedCase.relatedOrderId,
      actualTimelineActions: updatedTimeline.map(
        (entry: { action: string }) => entry.action,
      ),
      displayedNote: handlingNote,
      samePageWithoutReload: true,
      resolvedOrReturned: false,
      scope: "real Ops note POST and same mounted ordinary case workspace",
    }),
    contentType: "application/json",
  });
  await completeInternalLostItemCase(ops, info, orderId, caseNo);
  await pax.getByRole("button", { name: "返回行程", exact: true }).click();
  await ops.goto(`${OPS}/review`);
  await readCompletedByOps(ops, orderId);
}

async function completeInternalLostItemCase(
  ops: Page,
  info: TestInfo,
  orderId: string,
  caseNo: string,
) {
  const assigneeId = "AGENT-OPS-002";
  const steps = [
    {
      action: "assign",
      label: "指派 / 重新指派",
      status: "assigned",
      event: "case_assigned",
      note: `演練指派：既有示範處理人核對同單 ${orderId}，未通知真人。`,
    },
    {
      action: "resolve",
      label: "結案處理",
      status: "resolved",
      event: "case_resolved",
      note: "演練處理完成：虛構雨傘案例；沒有真人聯絡或實物返還。",
    },
    {
      action: "close",
      label: "關閉案件",
      status: "closed",
      event: "case_closed",
      note: "關閉內部演練案件：未致電、未取回實物，不代表真實失物結案。",
    },
  ];
  const expectedEvents = ["case_created", "case_note_added"];
  const observed = [];
  for (const step of steps) {
    await ops
      .getByTestId("complaint-list-actions")
      .getByRole("button", { name: step.label, exact: true })
      .click();
    if (step.action === "assign") {
      await ops.getByLabel("負責人 ID", { exact: true }).fill(assigneeId);
      await ops.getByLabel("指派備註", { exact: true }).fill(step.note);
    } else {
      // Playwright includes option text in this implicit label's text.
      const resolutionField = ops.getByLabel("處理代碼");
      await expect(resolutionField).toBeVisible();
      await expect(
        resolutionField.locator('option[value="resolved_other"]'),
      ).toHaveCount(1);
      await resolutionField.selectOption("resolved_other");
      // Closing reuses the resolution note, which is also implicit label text.
      const closingNoteField = ops.getByLabel("結案備註");
      await expect(closingNoteField).toBeVisible();
      await closingNoteField.fill(step.note);
    }
    const write = ops.waitForResponse(
      (response) =>
        response.url().endsWith(`/complaints/${caseNo}/${step.action}`) &&
        response.request().method() === "POST",
    );
    await ops.getByRole("button", { name: "確認", exact: true }).click();
    expect((await write).status()).toBeLessThan(300);
    await verifyRealCaseAudit(
      ops,
      await write,
      info,
      orderId,
      caseNo,
      `${step.action}_complaint_case`,
      step.action,
    );
    // Do not navigate or reload: every action must update this same workspace.
    await expect(
      ops
        .getByTestId("complaint-list-activity")
        .getByText(step.note, { exact: true }),
    ).toBeVisible();
    const read = await opsRequest(
      ops,
      `/control-plane-proxy/complaints/${caseNo}`,
    );
    expect(read.status()).toBe(200);
    const record = camel(await read.json()).data;
    expect(record).toMatchObject({
      caseNo,
      relatedOrderId: orderId,
      assigneeId,
      status: step.status,
    });
    if (step.action !== "assign") {
      expect(record).toMatchObject({
        resolutionCode: "resolved_other",
        closingNote: step.note,
      });
    }
    const timelineResponse = await opsRequest(
      ops,
      `/control-plane-proxy/complaints/${caseNo}/timeline`,
    );
    expect(timelineResponse.status()).toBe(200);
    const timeline = camel(await timelineResponse.json()).data.items;
    expectedEvents.push(step.event);
    expect(timeline.map((entry: { action: string }) => entry.action)).toEqual(
      expectedEvents,
    );
    expect(timeline.at(-1).note).toBe(step.note);
    observed.push({ action: step.action, record, timeline });
    await info.attach(`A-lost-item-internal-case-${step.action}-facts`, {
      body: JSON.stringify({
        orderId,
        caseNo,
        action: step.action,
        status: record.status,
        assigneeId: record.assigneeId,
        timelineActions: timeline.map(
          (entry: { action: string }) => entry.action,
        ),
      }),
      contentType: "application/json",
    });
  }
  await expect(
    ops
      .getByTestId("complaint-list-actions")
      .getByRole("button", { name: "新增備註", exact: true }),
  ).toHaveCount(0);
  const exportResponse = await opsRequest(
    ops,
    `/control-plane-proxy/complaints/${caseNo}/export`,
  );
  expect(exportResponse.status()).toBe(200);
  const exported = camel(await exportResponse.json()).data;
  expect(exported.readyForAudit).toBe(true);
  expect(exported.complaintCase).toMatchObject({
    caseNo,
    relatedOrderId: orderId,
    status: "closed",
  });
  expect(
    exported.timeline.map((entry: { action: string }) => entry.action),
  ).toEqual(expectedEvents);
  await expect(ops.getByText("可生成審計封包", { exact: true })).toBeVisible();
  await expect(
    ops.locator(`a[href="/dispatch?orderId=${orderId}"]`).first(),
  ).toBeVisible();
  const explicitExport = ops.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname.endsWith(`/complaints/${caseNo}/export`) &&
      url.searchParams.get("action_receipt") === "true" &&
      response.request().method() === "GET"
    );
  });
  await ops
    .getByTestId("complaint-list-actions")
    .getByRole("button", { name: "匯出案件視圖", exact: true })
    .click();
  const exportReceipt = await verifyRealCaseAudit(
    ops,
    await explicitExport,
    info,
    orderId,
    caseNo,
    "export_complaint_case_view",
    "export",
  );
  await visitActualAuditDestination(ops, info, orderId, caseNo, exportReceipt);
  await info.attach("A-lost-item-internal-case-closed-ops", {
    body: await ops.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
  await info.attach("A-lost-item-internal-case-lifecycle-facts", {
    body: JSON.stringify({
      orderId,
      caseNo,
      observed,
      finalTimelineActions: expectedEvents,
      readyForAudit: exported.readyForAudit,
      samePageWithoutReload: true,
      internalStatus: "closed",
      humanContacted: false,
      physicalItemReturned: false,
      auditReceiptOrLinkVerified: true,
      auditDestinationPageRendered: true,
      scope:
        "real ordinary Ops forms and persisted API; external outcome is explicitly fictional",
    }),
    contentType: "application/json",
  });
}

async function verifyRealCaseAudit(
  ops: Page,
  response: BrowserResponse,
  info: TestInfo,
  orderId: string,
  caseNo: string,
  expectedAction: string,
  label: string,
): Promise<ActionReceipt> {
  expect(response.ok()).toBe(true);
  const envelope = camel(await response.json());
  const receipt = envelope.meta.actionReceipt as ActionReceipt;
  expect(receipt).toMatchObject({
    resourceType: "complaint_case",
    resourceId: caseNo,
    status: "completed",
  });
  expect(receipt.auditId).toMatch(
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
  );
  expect(receipt.actionId).toBeTruthy();
  let auditRecord: any;
  await expect
    .poll(async () => {
      const read = await opsRequest(
        ops,
        `/control-plane-proxy/audit?auditId=${encodeURIComponent(receipt.auditId)}`,
      );
      expect(read.status()).toBe(200);
      const records = camel(await read.json()).data.items;
      auditRecord = records.find(
        (record: { auditId: string }) => record.auditId === receipt.auditId,
      );
      return auditRecord?.auditId;
    })
    .toBe(receipt.auditId);
  expect(auditRecord).toMatchObject({
    auditId: receipt.auditId,
    requestId: receipt.actionId,
    moduleName: "complaint",
    actionName: expectedAction,
    resourceType: "complaint_case",
    resourceId: caseNo,
  });
  const target = new URL("/audit", PLATFORM_ADMIN);
  target.searchParams.set("auditId", receipt.auditId);
  target.searchParams.set("resourceType", "complaint_case");
  target.searchParams.set("resourceId", caseNo);
  await expect(ops.getByTestId("complaint-action-audit-link")).toHaveAttribute(
    "href",
    target.toString(),
  );
  await info.attach(`A-lost-item-real-audit-${label}-facts`, {
    body: JSON.stringify({
      orderId,
      caseNo,
      receipt,
      auditRecord: {
        auditId: auditRecord.auditId,
        requestId: auditRecord.requestId,
        actionName: auditRecord.actionName,
        resourceType: auditRecord.resourceType,
        resourceId: auditRecord.resourceId,
        createdAt: auditRecord.createdAt,
      },
      auditHref: target.toString(),
      actualBackendRead: true,
    }),
    contentType: "application/json",
  });
  return receipt;
}

async function visitActualAuditDestination(
  ops: Page,
  info: TestInfo,
  orderId: string,
  caseNo: string,
  receipt: ActionReceipt,
) {
  const request = ops.context().waitForEvent("response", {
    timeout: 30_000,
    predicate: (response) => {
      const url = new URL(response.url());
      return (
        url.origin === new URL(PLATFORM_ADMIN).origin &&
        url.pathname.endsWith("/control-plane-proxy/audit") &&
        url.searchParams.get("auditId") === receipt.auditId
      );
    },
  });
  const opened = ops.context().waitForEvent("page", { timeout: 30_000 });
  await ops.getByTestId("complaint-action-audit-link").click();
  const audit = await opened;
  try {
    const actualRead = await request;
    expect(actualRead.status()).toBe(200);
    const items = camel(await actualRead.json()).data.items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      auditId: receipt.auditId,
      resourceId: caseNo,
      actionName: "export_complaint_case_view",
      requestId: receipt.actionId,
    });
    await expect(audit).toHaveURL(
      (url) =>
        url.pathname === "/audit" &&
        url.searchParams.get("auditId") === receipt.auditId,
    );
    await expect(
      audit
        .getByRole("table")
        .getByText("export_complaint_case_view", { exact: true }),
    ).toBeVisible();
    await expect(audit.locator("body")).toContainText(receipt.auditId);
    await expect(audit.locator("body")).toContainText(caseNo);
    await info.attach("A-lost-item-audit-destination-ops", {
      body: await audit.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
    await info.attach("A-lost-item-audit-destination-facts", {
      body: JSON.stringify({
        orderId,
        caseNo,
        auditId: receipt.auditId,
        actionId: receipt.actionId,
        actualURL: audit.url(),
        actualPageRendered: true,
        actualOwningAppAPIRead: true,
        APIInstance: sharedDev ? "shared CloudRun" : "second real API instance",
      }),
      contentType: "application/json",
    });
  } finally {
    await audit.close();
  }
}

async function createDispatch(ops: Page, orderId: string, info?: TestInfo) {
  await opsRead(ops, orderId);
  if (info) {
    const facts = await createDispatchInOrdinaryWorkspace(
      ops,
      OPS,
      orderId,
      info,
    );
    await ops.goto(`${OPS}/review`);
    await opsRead(ops, orderId);
    await expect(ops.getByTestId("ops-review-job-id")).toHaveText(
      facts.dispatchJobId,
    );
    await expect(ops.locator(`a[href="/dispatch/${orderId}"]`)).toBeVisible();
    await info.attach("A-ordinary-Ops-create-dispatch-facts", {
      contentType: "application/json",
      body: JSON.stringify({
        ...facts,
        actualReviewDetailLinkUsesOriginalOrderId: true,
      }),
    });
    return;
  }
  const job = ops.waitForResponse(
    (r) =>
      r.url().endsWith(`/orders/${orderId}/dispatch`) &&
      r.request().method() === "POST",
  );
  await ops.getByRole("button", { name: "建立同單派遣", exact: true }).click();
  expect((await job).status()).toBeLessThan(300);
  await expect(ops.getByTestId("ops-review-job-id")).toBeVisible();
}

async function assign(
  ops: Page,
  driverId = "pax-review-driver-a",
  reassign = false,
) {
  const [result] = await Promise.all([
    ops.waitForResponse(
      (r) =>
        r
          .url()
          .endsWith(reassign ? "/dispatch/reassign" : "/dispatch/assign") &&
        r.request().method() === "POST",
    ),
    ops
      .getByRole("button", {
        name: `${reassign ? "改派" : "指派"} ${driverId}`,
        exact: true,
      })
      .click(),
  ]);
  expect(
    result.status(),
    await dispatchResponseDiagnostic(result, reassign),
  ).toBeLessThan(300);
  return camel(await result.json()).data;
}

async function readAssignedTripAndAccept(
  driver: Page,
  base: string,
  orderId: string,
  step: JourneyStep,
) {
  // These are ordinary UI operations, each with a finite wait. Keeping their
  // progress separate prevents an absent control or pending navigation from
  // consuming the entire three-order case without identifying the operation.
  await step("Driver navigate to assigned jobs", () =>
    driver.goto(`${base}/jobs`, { timeout: 30_000 }),
  );
  await step("Driver open current trip from jobs", () =>
    driver
      .getByText("開啟目前行程", { exact: true })
      .first()
      .click({ timeout: 30_000 }),
  );
  await step("Driver verify assigned trip UUID", async () => {
    await expect(driver).toHaveURL(
      (url) => url.pathname === new URL(`${base}/trip`).pathname,
    );
    await expect(
      driver.getByTestId(`driver-trip-order-${orderId}`),
    ).toBeVisible();
  });
  await step(
    "Driver submit acceptance and receive authority response",
    async () => {
      // Install the response listener before the click. Consume both promises
      // together so a failed click cannot leave a rejected listener unobserved.
      const [response] = await Promise.all([
        driver.waitForResponse(
          (r) =>
            /\/driver\/tasks\/[^/]+\/accept$/.test(r.url()) &&
            r.request().method() === "POST",
          { timeout: 30_000 },
        ),
        driver
          .getByRole("button", { name: "接受任務", exact: true })
          .first()
          .click({ timeout: 30_000 }),
      ]);
      expect(response.status()).toBeLessThan(300);
    },
  );
}

async function finish(
  driver: Page,
  base: string,
  pax: Page,
  orderId: string,
  ops: Page,
  step: JourneyStep,
  stale = false,
  ordinaryOpsInfo?: TestInfo,
) {
  const ordinaryTaskId = ordinaryOpsInfo
    ? await ops.locator("[data-ops-task-id]").getAttribute("data-ops-task-id")
    : null;
  if (ordinaryOpsInfo) expect(ordinaryTaskId).toMatch(/^[0-9a-f-]{36}$/);
  const observedOrdinaryStates: {
    status: string;
    taskId: string;
    observedAt: number;
  }[] = [];
  const observedPassengerStates: ObservedPassengerDomState[] = [];
  const ordinaryState = async (status: string) => {
    if (!ordinaryOpsInfo) return;
    // Stay on the original ordinary detail page: no goto, reload, direct
    // refresh, or response substitution between Driver actions and readback.
    expect(new URL(ops.url()).pathname).toBe(`/dispatch/${orderId}`);
    await expect(ops.locator(`[data-ops-order-id="${orderId}"]`)).toBeVisible();
    await expect(ops.getByText(orderId, { exact: true })).toBeVisible();
    await expect(
      ops.locator(
        `[data-ops-task-id="${ordinaryTaskId}"][data-ops-task-status="${status}"]`,
      ),
    ).toBeVisible({ timeout: 20_000 });
    observedOrdinaryStates.push({
      status,
      taskId: ordinaryTaskId!,
      observedAt: Date.now(),
    });
  };
  await step("Driver read assigned trip and accept", async () => {
    await assertPassengerAssignedRideDom(
      pax,
      orderId,
      "assigned",
      authority,
      observedPassengerStates,
      ordinaryOpsInfo,
    );
    await readAssignedTripAndAccept(driver, base, orderId, step);
    await ordinaryState("accepted");
    await assertPassengerAssignedRideDom(
      pax,
      orderId,
      "driver_accepted",
      authority,
      observedPassengerStates,
      ordinaryOpsInfo,
    );
    if (ordinaryOpsInfo)
      await ordinaryOpsInfo.attach("A-ordinary-Ops-driver-accepted-live-ops", {
        contentType: "image/png",
        body: await ops.screenshot({ fullPage: true }),
      });
  });
  for (const [label, action] of [
    ["前往接送點", "depart"],
    ["抵達上車點", "arrived_pickup"],
    ["開始行程", "start"],
  ] as const) {
    await step(`Driver ${action}`, async () => {
      if (action === "start") {
        const scheduledAt = Date.parse(
          (await authority(pax, orderId)).order.requestedPickupAt,
        );
        await expect
          .poll(() => Date.now(), { timeout: 180_000, intervals: [1000] })
          .toBeGreaterThanOrEqual(scheduledAt);
      }
      const response = driver.waitForResponse(
        (r) =>
          r.url().endsWith(`/${action}`) && r.request().method() === "POST",
      );
      await driver.getByRole("button", { name: label, exact: true }).click();
      expect((await response).status()).toBeLessThan(300);
      await ordinaryState(
        {
          depart: "enroute_pickup",
          arrived_pickup: "arrived_pickup",
          start: "on_trip",
        }[action],
      );
      if (action === "depart") {
        await assertPassengerAssignedRideDom(
          pax,
          orderId,
          "enroute_pickup",
          authority,
          observedPassengerStates,
          ordinaryOpsInfo,
        );
      } else if (action === "arrived_pickup") {
        await assertPassengerArrivedRideDom(
          pax,
          orderId,
          authority,
          observedPassengerStates,
          ordinaryOpsInfo,
        );
      } else {
        await assertPassengerOnTripRideDom(
          pax,
          orderId,
          authority,
          observedPassengerStates,
          ordinaryOpsInfo,
        );
      }
    });
  }
  await expect
    .poll(async () => (await authority(pax, orderId)).order.status)
    .toBe("on_trip");
  // The producer takes 8 real-time steps; no direct completion facts or fake
  // tracking authority are injected into either page or API.
  await step("Driver receives live tracked distance", () =>
    expect(driver.getByText(/0\.[2-9]\d km/).first()).toBeVisible({
      timeout: 40_000,
    }),
  );
  if (stale) {
    await step(
      "Driver pause until real GPS freshness expires and resume",
      async () => {
        const pausedAt = Date.now();
        await driver
          .getByRole("button", { name: "暫停模擬定位", exact: true })
          .click();
        await expect(
          driver.getByText(/已停止；等待真 freshness 過期/),
        ).toBeVisible();
        // The API calls a location stale 90s after the server last updated
        // it. With 105s it took 94-95s for publishes v2026.12.20.0 and
        // v2026.12.21.0, then still read "fresh" after 108s for v2026.12.22.0
        // (run 51027807261). 150s leaves room for a late in-flight upload and
        // slow polls. The log line records how long
        // it took and, on failure, the server's timestamps (never
        // coordinates: Actions logs are public), so a slow expiry can be told
        // apart from one that never comes.
        let last: Record<string, any> | undefined;
        const elapsed = () => Math.round((Date.now() - pausedAt) / 1000);
        try {
          await expect
            .poll(
              async () => {
                const response = await opsRequest(
                  ops,
                  `/control-plane-proxy/driver/tracking-status?driverId=pax-review-driver-a`,
                );
                expect(response.status()).toBe(200);
                last = camel(await response.json()).data;
                return last?.locationFreshness;
              },
              { timeout: 150_000, intervals: [5000] },
            )
            .toBe("stale");
          console.log(`[shared-order] GPS stale ${elapsed()}s after pause`);
        } catch (error) {
          console.log(
            `[shared-order] GPS still ${last?.locationFreshness} ${elapsed()}s after pause at ${new Date(pausedAt).toISOString()}: ${JSON.stringify(
              {
                locationRecordedAt: last?.currentLocation?.recordedAt ?? null,
                locationUpdatedAt: last?.currentLocation?.updatedAt ?? null,
                lastHeartbeatRecordedAt: last?.lastHeartbeatRecordedAt ?? null,
                lastHeartbeatReceivedAt: last?.lastHeartbeatReceivedAt ?? null,
                trackingState: last?.trackingState ?? null,
                appState: last?.appState ?? null,
              },
            )}`,
          );
          throw error;
        }
        await driver
          .getByRole("button", { name: "恢復模擬定位", exact: true })
          .click();
      },
    );
  }
  // Distance can reach this short route's threshold before twenty seconds.
  // Wait for the same live UI clock used by completion instead of submitting
  // facts that would fail the unchanged persisted-duration assertion below.
  await step(
    "Driver waits for live trip duration above twenty seconds",
    async () => {
      const duration = driver
        .getByText("時長", { exact: true })
        .locator("..")
        .getByText(LIVE_TRIP_DURATION);
      await expect
        .poll(
          async () => {
            const [hours, minutes, seconds] = (
              await duration.innerText()
            ).split(":");
            return (
              Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)
            );
          },
          { timeout: 30_000, intervals: [1000] },
        )
        .toBeGreaterThan(20);
    },
  );
  // Explicit simulated meter facts, consistent with this sub-1.25km route
  // and the approved engine's minimum, not the old local demo tariff.
  await step(
    "Driver meter input and complete with actual tracked facts",
    async () => {
      const bookedQuote = (await authority(pax, orderId)).bookingQuote;
      const minimum = bookedQuote.estimatedMin as number;
      const baseFare = bookedQuote.tariffSnapshot.baseFare as number;
      for (const [label, value] of [
        ["實際起步費", String(baseFare)],
        ["實際里程費", "0"],
        ["實際延滯費", "0"],
        ["實際夜間加成", String(minimum - baseFare)],
        ["實際車資總額", String(minimum)],
      ] as const) {
        const field = driver
          .getByText(label, { exact: true })
          .locator("../..")
          .getByRole("textbox");
        await field.fill(value);
      }
      await driver
        .getByRole("button", { name: "完成行程", exact: true })
        .click();
      const confirmComplete = driver.getByRole("button", {
        name: "確認完成",
        exact: true,
      });
      await expect(confirmComplete).toBeVisible();
      await expect(confirmComplete).toBeEnabled();
      const complete = driver.waitForResponse(
        (r) =>
          /\/driver\/tasks\/[^/]+\/complete$/.test(r.url()) &&
          r.request().method() === "POST",
      );
      await confirmComplete.click();
      const completed = await complete;
      expect(completed.status()).toBeLessThan(300);
      await expect
        .poll(async () => (await authority(pax, orderId)).order.status)
        .toBe("completed");
      await ordinaryState("completed");
      await assertPassengerCompletedRideDom(
        pax,
        orderId,
        authority,
        observedPassengerStates,
        ordinaryOpsInfo,
      );
      if (ordinaryOpsInfo) {
        const taskId = await ops
          .locator('[data-ops-task-status="completed"]')
          .getAttribute("data-ops-task-id");
        expect(taskId).toMatch(/^[0-9a-f-]{36}$/);
        expect(taskId).toBe(ordinaryTaskId);
        expect(observedOrdinaryStates.map((state) => state.status)).toEqual([
          "accepted",
          "enroute_pickup",
          "arrived_pickup",
          "on_trip",
          "completed",
        ]);
        await ordinaryOpsInfo.attach(
          "A-ordinary-Ops-driver-completed-live-ops",
          {
            contentType: "image/png",
            body: await ops.screenshot({ fullPage: true }),
          },
        );
        await ordinaryOpsInfo.attach("A-ordinary-Ops-live-Driver-state-facts", {
          contentType: "application/json",
          body: JSON.stringify({
            orderId,
            taskId,
            actualEntry: `/dispatch/${orderId}`,
            actualVisibleDriverStates: observedOrdinaryStates.map(
              (state) => state.status,
            ),
            actualObservedStates: observedOrdinaryStates,
            actualOriginalDetailPageRetainedBetweenDriverStates: true,
            actualManualNavigationOrReloadBetweenDriverStates: false,
            actualInternalNetworkMocks: false,
            actualClockAdvanced: false,
          }),
        });
      }
    },
  );
}

async function download(pax: Page, orderId: string, info: TestInfo) {
  await expect
    .poll(
      async () =>
        (await authority(pax, orderId)).receipt?.record?.e04Snapshot
          ?.fleetOperatorName,
    )
    .toBe("智行車隊");
  const ride = await authority(pax, orderId);
  const snapshot = ride.receipt.record.e04Snapshot;
  expect(ride.receipt.orderId).toBe(orderId);
  expect(snapshot.driverSurname).toBe("演練");
  expect(snapshot.driverRegistrationMasked).toMatch(/^[•*●Xx]{4,}900[12]$/);
  expect(snapshot.paymentMethodDisplay).toMatch(/••••[0-9]{4}$/);
  expect(snapshot.fareBreakdown).toEqual(
    ride.receipt.record.actualFareBreakdown,
  );
  for (const field of [
    "startMinor",
    "distanceMinor",
    "delayMinor",
    "nightMinor",
  ])
    expect(Number.isSafeInteger(snapshot.fareBreakdown[field])).toBe(true);
  // Read the normal passenger E04 API and actual receipt UI, as well as the
  // existing explicitly nonformal rehearsal record below.
  const downloads = await pax.request.get(
    `${PAX}/api/passenger-app/rides/${orderId}/receipt/downloads`,
  );
  expect(downloads.status()).toBe(200);
  const metadata = camel(await downloads.json()).data;
  expect(metadata.orderId).toBe(orderId);
  const e04 = await pax.request.get(`${PAX}${metadata.htmlUrl}`);
  expect(e04.status()).toBe(200);
  const e04Html = await e04.text();
  expect(e04Html).toContain(snapshot.fleetOperatorName);
  expect(e04Html).toContain(snapshot.driverRegistrationMasked);
  await info.attach(`same-order-${orderId}-e04`, {
    body: e04Html,
    contentType: "text/html",
  });
  await verifyOriginalPassengerReceiptInBrowser(
    pax,
    PAX,
    orderId,
    { ...ride.receipt, orderNo: ride.order.orderNo },
    metadata,
    info,
  );
  await pax.goto(`${PAX}/review/records/${orderId}`);
  const waiting = pax.waitForEvent("download");
  await pax.getByRole("button", { name: "下載演練紀錄 HTML" }).click();
  const downloaded = await waiting;
  const file = info.outputPath(`review-${orderId}.html`);
  await downloaded.saveAs(file);
  const html = await readFile(file, "utf8");
  expect(html).toContain(orderId);
  expect(html).toContain("非正式憑證");
  expect(html).toContain("新北");
  await info.attach(`same-order-${orderId}-document`, {
    path: file,
    contentType: "text/html",
  });
  await pax.goto(`${PAX}/rides/${orderId}`);
}

function assertCompletedFacts(rows: any[], orderId: string) {
  const completed = rows.filter((row) => row.started_at && row.completed_at);
  expect(completed.length).toBeGreaterThan(0);
  for (const row of completed) {
    expect(row.order_id).toBe(orderId);
    expect(Date.parse(row.started_at)).toBeGreaterThanOrEqual(
      Date.parse(row.requested_pickup_at),
    );
    expect(Date.parse(row.completed_at)).toBeGreaterThanOrEqual(
      Date.parse(row.started_at),
    );
    expect(Number(row.actual_distance_km)).toBeGreaterThan(0.2);
    expect(Number(row.actual_distance_km)).toBeLessThan(0.5);
    expect(Number(row.actual_duration_sec)).toBeGreaterThan(20);
    expect(Number(row.amount_minor)).toBeGreaterThanOrEqual(8500);
  }
}

const threeRoleJourney =
  "three new PG orders travel through real Passenger, Ops and Driver UIs, including retry/case, cancellation and exception controls";

// Playwright requires a destructured fixture argument even when only info is used.
// eslint-disable-next-line no-empty-pattern
test.beforeEach(async ({}, info) => {
  // Shared runs 53103444823 and 53127901739 entered the cancellation
  // step at 902.930s and 912.857s, including C's booking. Allow up to the
  // previous 960s for that work, then 150s for C and 30s for history.
  if (info.title === threeRoleJourney)
    info.setTimeout(sharedDev ? 960_000 + 150_000 + 30_000 : 960_000);
});

// Shared dev only, and first: until this trip ends, driver A cannot take the
// orders below (409 DISPATCH_RESOURCE_RESERVATION_CONFLICT, run 51300672200).
// Once the trip is over this case is a single Ops read; delete it and its
// constant after shared dev has recorded the completed readback.
if (sharedDev)
  test("the named interrupted rehearsal trip is completed on its original Driver screen before any new order", async ({
    browser,
  }, info) => {
    const progress = createJourneyProgress(
      info.outputPath("safe-progress.json"),
    );
    const contexts: BrowserContext[] = [];
    try {
      await finishNamedInterruptedTrip(
        INTERRUPTED_TRIP_20261222,
        {
          ops: await roleBrowser(browser, "ops", contexts, progress),
          newPage: (role) => roleBrowser(browser, role, contexts, progress),
          driverBase: DRIVER,
          step: progress.step,
        },
        info,
      );
    } finally {
      for (const context of contexts) await context.close();
    }
  });

test(threeRoleJourney, async ({ browser }, info) => {
  const publicPassenger =
    sharedDev && process.env.PAX_REVIEW_PUBLIC_PASSENGER === "true";
  const mountedDriverBase = sharedDev ? DRIVER : `${PAX}/review-driver`;
  const progress = createJourneyProgress(info.outputPath("safe-progress.json"));
  const step = progress.step;
  const cancellationStep: JourneyStep = (name, operation) =>
    step(name, () => test.step(name, operation, { timeout: 150_000 }));
  const contexts: BrowserContext[] = [];
  const newRole = async (role: "pax" | "ops" | "driver") => {
    const outerToken =
      role === "ops"
        ? process.env.PAX_REVIEW_OPS_ID_TOKEN
        : role === "driver" && sharedDev
          ? process.env.PAX_REVIEW_DRIVER_ID_TOKEN
          : role === "pax" && publicPassenger
            ? undefined
            : process.env.PAX_REVIEW_PASSENGER_ID_TOKEN;
    if (sharedDev && !(role === "pax" && publicPassenger) && !outerToken)
      throw new Error(
        `Missing existing private-service access credential for ${role}`,
      );
    const c = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      timezoneId: "Asia/Taipei",
      ...(outerToken
        ? {
            extraHTTPHeaders: {
              "X-Serverless-Authorization": `Bearer ${outerToken}`,
            },
          }
        : {}),
    });
    if (role === "ops" && sharedDev) {
      const platformToken = process.env.PAX_REVIEW_PLATFORM_ADMIN_ID_TOKEN;
      if (!PLATFORM_ADMIN || !platformToken)
        throw new Error(
          "Missing existing Platform Admin URL or private-service access credential",
        );
      await c.route(`${PLATFORM_ADMIN}/**`, (route) =>
        route.continue({
          headers: {
            ...route.request().headers(),
            "x-serverless-authorization": `Bearer ${platformToken}`,
          },
        }),
      );
    }
    contexts.push(c);
    return c.newPage();
  };
  const pax = await step("Passenger browser context", () => newRole("pax")),
    ops = await step("Ops browser context", () => newRole("ops"));
  let driver = await step("Driver browser context", () => newRole("driver"));
  let activeDriver = { page: driver, base: DRIVER };
  const finalizeInterruptedOrders = trackInterruptedRehearsal(pax, info, PAX);
  const requests: {
    role: string;
    method: string;
    path: string;
    status: number;
  }[] = [];
  const observe = (role: "pax" | "ops" | "driver", page: Page) =>
    page.on("response", (r) => {
      progress.response(role, r.request().method(), r.url(), r.status());
      const url = new URL(r.url());
      if (
        /\/(?:rides|orders|dispatch|driver\/tasks)(?:\/|$)/.test(
          url.pathname,
        ) &&
        !url.pathname.includes("auth")
      )
        requests.push({
          role,
          method: r.request().method(),
          path: url.pathname,
          status: r.status(),
        });
    });
  observe("pax", pax);
  observe("ops", ops);
  observe("driver", driver);
  try {
    await step("Ops prepare real persisted rehearsal supply", async () => {
      await ops.goto(`${OPS}/review`);
      const preparing = ops.waitForResponse(
        (r) =>
          new URL(r.url()).pathname.endsWith("/ops/review-demo/prepare") &&
          r.request().method() === "POST",
      );
      await ops.getByRole("button", { name: "準備虛構演練車司" }).click();
      const preparedResponse = await preparing;
      expect(
        preparedResponse.ok(),
        await opsPrepareDiagnostic(preparedResponse),
      ).toBe(true);
      await expect(
        ops.getByText("已準備兩組合成車司；未建立訂單、派遣或付款。"),
      ).toBeVisible();
    });
    await registerDriver(ops, driver, DRIVER, step);
    await step("Passenger genuine OTP login and account", async () => {
      let actualVerificationStatus = 0;
      await signInBookablePassenger(pax, 0, async (phone) => {
        await pax.goto(`${PAX}/login`);
        await expect(
          pax.getByLabel("同單審查演練", { exact: true }),
        ).toBeVisible();
        await pax
          .getByRole("button", { name: "手機號碼登入", exact: true })
          .click();
        await info.attach("ordinary-entry-phone-login-pax", {
          body: await pax.screenshot({ fullPage: true }),
          contentType: "image/png",
        });
        await pax.getByLabel("請輸入您的手機號碼", { exact: true }).fill(phone);
        const requestedOtp = pax.waitForResponse(
          (response) =>
            new URL(response.url()).pathname ===
              "/api/passenger-app/review-demo/otp" &&
            response.request().method() === "POST",
        );
        await pax
          .getByRole("button", { name: "取得驗證碼", exact: true })
          .click();
        const otpResponse = await requestedOtp;
        expect(
          otpResponse.ok(),
          `Rehearsal SMS HTTP${otpResponse.status()}`,
        ).toBe(true);
        // The page shows the external simulated inbox. Do not attach its code,
        // challenge, request bodies or screenshot to the exported evidence.
        const code =
          (await pax
            .getByLabel("模擬簡訊驗證碼", { exact: true })
            .textContent()) ?? "";
        expect(/^\d{6}$/.test(code)).toBe(true);
        await pax
          .getByRole("textbox", { name: "6 位數驗證碼 1", exact: true })
          .fill(code);
        const verification = pax.waitForResponse(
          (response) =>
            new URL(response.url()).pathname.endsWith("/auth/otp/verify") &&
            response.request().method() === "POST",
        );
        await pax.getByRole("button", { name: "驗證", exact: true }).click();
        actualVerificationStatus = (await verification).status();
        expect(actualVerificationStatus).toBe(201);
      });
      const accountResponse = await pax.request.get(
        `${PAX}/api/passenger-app/me`,
      );
      expect(accountResponse.ok()).toBe(true);
      const account = camel(await accountResponse.json()).data.account;
      const returningConsent =
        account.termsVersion === "review-terms-v1" &&
        account.privacyVersion === "review-privacy-v1";
      if (!returningConsent) {
        await expect(
          pax.getByText("歡迎加入，請同意服務條款", { exact: true }),
        ).toBeVisible();
        await expect(
          pax.getByRole("link", { name: "服務條款", exact: true }),
        ).toHaveAttribute("href", "/review/terms");
        await expect(
          pax.getByRole("link", { name: "隱私權政策", exact: true }),
        ).toHaveAttribute("href", "/review/terms");
        await pax.getByRole("checkbox").check();
        const persisted = pax.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === "/api/passenger-app/me" &&
            response.request().method() === "PATCH",
        );
        await pax.getByRole("button", { name: "繼續", exact: true }).click();
        expect((await persisted).ok()).toBe(true);
      }
      await expect(pax).toHaveURL(`${PAX}/`);
      const afterResponse = await pax.request.get(
        `${PAX}/api/passenger-app/me`,
      );
      expect(afterResponse.ok()).toBe(true);
      const after = camel(await afterResponse.json()).data.account;
      expect(after).toMatchObject({
        drtsPassengerId: account.drtsPassengerId,
        termsVersion: "review-terms-v1",
        privacyVersion: "review-privacy-v1",
      });
      await info.attach("ordinary-entry-login-complete-pax", {
        body: await pax.screenshot({ fullPage: true }),
        contentType: "image/png",
      });
      await info.attach("ordinary-entry-login-and-consent-facts", {
        body: JSON.stringify({
          entry: "/login",
          actualSMSDeliverySimulated: true,
          actualOrdinaryOtpVerificationStatus: actualVerificationStatus,
          actualOrdinaryConsentPromptPresented: !returningConsent,
          returningAccountConsentAlreadyCurrent: returningConsent,
          actualPersistedTermsVersion: after.termsVersion,
          actualPersistedPrivacyVersion: after.privacyVersion,
          actualPassengerId: after.drtsPassengerId,
          authLocalStorageSubstituteUsed: false,
          realSMSOrFormalServiceContractClaimed: false,
        }),
        contentType: "application/json",
      });
      expect(
        await pax.evaluate(() =>
          localStorage.getItem("drts.passenger.functional-demo.v1"),
        ),
      ).toBeNull();
    });
    await step("Passenger free card slots for this run", () =>
      freeCardSlots(pax, 2),
    );
    const firstMethod = await step("A bind a card for normal capture", () =>
      bind(pax, "success"),
    );
    const normal = await step("A Passenger book", () =>
      bookAndCheckPassengerRide(pax, firstMethod, { info }),
    );
    await step("A Ops create dispatch", () =>
      createDispatch(ops, normal, info),
    );
    let normalAssignment: Awaited<ReturnType<typeof assignInOrdinaryWorkspace>>;
    await step(
      "A Ops assign then reassign while Passenger offline",
      async () => {
        await assignInOrdinaryWorkspace(ops, OPS, normal, "b", false, info);
        await expect
          .poll(
            async () =>
              (await authority(pax, normal)).assignment?.driver.driverId,
          )
          .toBe("pax-review-driver-b");
        await pax.context().setOffline(true);
        normalAssignment = await assignInOrdinaryWorkspace(
          ops,
          OPS,
          normal,
          "a",
          true,
          info,
        );
        await pax.context().setOffline(false);
        await expect(
          pax.getByText("SIM-1001", { exact: false }).first(),
        ).toBeVisible();
      },
    );
    if (!sharedDev) {
      const cookie = (await pax.context().cookies()).find(
        (c) => c.name === "pax_session",
      );
      expect(cookie).toBeTruthy();
      const peer = await pax.request.get(
        `http://127.0.0.1:3002/api/passenger-app/rides/${normal}`,
        { headers: { Authorization: `Bearer ${cookie!.value}` } },
      );
      expect(peer.status()).toBe(200);
      expect(camel(await peer.json()).data.ride.order.orderId).toBe(normal);
    }
    await finish(driver, DRIVER, pax, normal, ops, step, true, info);
    await ops.goto(`${OPS}/review`);
    await opsRead(ops, normal);
    await step(
      "A captured payment, high rating, document and relational facts",
      async () => {
        await expect
          .poll(async () => (await authority(pax, normal)).payment?.status)
          .toBe("captured");
        await pax.getByRole("button", { name: "5 星", exact: true }).click();
        await pax
          .getByRole("button", { name: "送出評分", exact: true })
          .click();
        await expect
          .poll(async () => (await authority(pax, normal)).rating?.score)
          .toBe(5);
        await download(pax, normal, info);
        await readCompletedByOps(ops, normal);
        const normalFacts = await recordOrderEvidence(
          normal,
          "A-completed-high-rating",
          { pax, ops, driver },
          info,
        );
        assertCompletedFacts(normalFacts, normal);
        expect(
          normalFacts.some(
            (r) =>
              r.payment_status === "captured" &&
              r.score === 5 &&
              r.order_id === normal,
          ),
        ).toBe(true);
        await submitLostItemForCompletedRide(pax, ops, normal, info);
      },
    );
    await step("A Platform Admin exact original-trip readback", async () => {
      // Obtain the same synthetic passenger's own completed-ride proof
      // (E-04 receipt + rating) and confirm it already carries the exact
      // completed-task tripId, distinct from the dispatch assignmentId,
      // before asking Platform Admin to read the same identifier back.
      const rideA = await authority(pax, normal);
      expect(rideA.receipt.record.tripId).toBe(normalAssignment.taskId);
      expect(rideA.receipt.record.tripId).not.toBe(
        normalAssignment.assignmentId,
      );
      expect(rideA.rating).toMatchObject({
        tripId: normalAssignment.taskId,
        score: 5,
      });
      const result = await verifyPlatformAdminOriginalTripReadback(
        ops,
        PLATFORM_ADMIN,
        {
          tripId: normalAssignment.taskId,
          assignmentId: normalAssignment.assignmentId,
          orderId: normal,
          driverId: "pax-review-driver-a",
          score: 5,
        },
      );
      if (!result.gap) {
        expect(result.matchedRatingId).toBe(rideA.rating.ratingId);
        expect(result.tripId).toBe(rideA.rating.tripId);
        expect(result.matchedScore).toBe(rideA.rating.score);
      }
      await info.attach("A-platform-admin-original-trip-readback", {
        contentType: "application/json",
        body: JSON.stringify({
          ...result,
          passengerReceiptTripId: rideA.receipt.record.tripId,
          passengerRatingId: rideA.rating.ratingId,
          passengerRatingTripId: rideA.rating.tripId,
        }),
      });
    });

    const retryMethod = await step(
      "B bind a card for the scheduled retry",
      () => bind(pax, "retry_once"),
    );
    const retry = await step("B Passenger book", () =>
      bookAndCheckPassengerRide(pax, retryMethod),
    );
    expect(retry).not.toBe(normal);
    // Exercise the production mount and its real Driver BFF/SQLite/WASM headers.
    // Shared dev hosts it on private Ops; source CI keeps its private PAX mount.
    // Activating this device ends A's device session, so A must be finished.
    // Do it before the assignment: the driver has sixty seconds to accept from
    // then on, and in deploy run 52920803233 the activation took half of them.
    const mountedDriver = await newRole("driver");
    observe("driver", mountedDriver);
    activeDriver = { page: mountedDriver, base: mountedDriverBase };
    await registerDriver(ops, mountedDriver, mountedDriverBase, step);
    const retryAssignment = await step(
      "B Ops create dispatch and assign",
      async () => {
        await createDispatch(ops, retry);
        return assign(ops);
      },
    );
    await finish(mountedDriver, mountedDriverBase, pax, retry, ops, step);
    await step(
      "B failed payment, same-payment retry, low-rating CRM and document",
      async () => {
        await expect
          .poll(async () => (await authority(pax, retry)).payment?.status)
          .toBe("failed");
        expect((await authority(pax, retry)).actions.canRate).toBe(false);
        await readCompletedByOps(ops, retry);
        await expect(pax.getByText("付款失敗", { exact: true })).toBeVisible();
        const failedFacts = await recordOrderEvidence(
          retry,
          "B-first-capture-failed",
          { pax, ops, driver: mountedDriver },
          info,
        );
        expect(
          failedFacts.some(
            (r) => r.attempt_count === 1 && r.payment_status === "failed",
          ),
        ).toBe(true);
        // A fourth booking attempt is rejected by the real unpaid obligation
        // guard; only the three accepted journeys may create backend orders.
        expect(await book(pax, retryMethod, true)).toBe("");
        await pax.goto(`${PAX}/rides/${retry}`);
        await pax
          .getByRole("button", { name: "依既有政策重試演練付款" })
          .click();
        await expect
          .poll(async () => (await authority(pax, retry)).payment?.status, {
            timeout: 75_000,
            intervals: [2000],
          })
          .toBe("captured");
        await pax.getByRole("button", { name: "1 星", exact: true }).click();
        const contactSwitch = pax.getByRole("switch", {
          name: "需要客服與您聯繫嗎？",
        });
        await contactSwitch.check();
        await expect(contactSwitch).toBeChecked();
        const submit = pax.getByRole("button", {
          name: "送出評分",
          exact: true,
        });
        const samples = await submit.evaluateHandle(observeRatingClick, retry);
        let click = null;
        let confirmation = null;
        let post, retriedFacts;
        try {
          // Only the capture listener sees the click itself. Keep the adjacent
          // frame separate and never wait for a particular payment label.
          await info.attach("B-before-rating-click-pax", {
            body: await pax.screenshot({ fullPage: true }),
            contentType: "image/png",
          });
          const transport = observeRatingPost(pax, retry);
          try {
            await submit.click();
            click = await samples.evaluate((s) => s.atClick());
            // A visible marker ends sampling even if payment failed.
            await expect
              .poll(
                ratingReadback(
                  async () => (await authority(pax, retry)).rating?.score,
                  transport.awaitingResponse,
                  () =>
                    samples.evaluate(
                      (s) => s.firstConfirmation() !== undefined,
                    ),
                ),
              )
              .toBe(true);
            confirmation = await samples.evaluate(
              (s) => s.firstConfirmation() ?? null,
            );
            retriedFacts = await recordOrderEvidence(
              retry,
              "B-captured-low-rating-case",
              { pax, ops, driver: mountedDriver },
              info,
            );
          } finally {
            post = transport.stop();
            // A click or GET can throw after dispatch. Recover stored samples only.
            click ??= await samples
              .evaluate((s) => s.atClick())
              .catch(() => null);
            confirmation ??= await samples
              .evaluate((s) => s.firstConfirmation() ?? null)
              .catch(() => null);
            await info.attach("B-rating-submission", {
              body: JSON.stringify({
                orderId: retry,
                click,
                post,
                confirmation,
              }),
              contentType: "application/json",
            });
          }
        } finally {
          await samples
            .evaluate((s) => s.dispose())
            .finally(() => samples.dispose());
        }
        assertCompletedFacts(retriedFacts, retry);
        const row = retriedFacts.find((r) => r.complaint_case_no);
        verifyRatingEvidence(
          retry,
          { click, post, confirmation },
          { first: failedFacts.find((r) => r.payment_id), second: row },
          info.attachments,
        );
        expect(row?.attempt_count).toBe(2);
        expect(row?.payment_id).toBe(
          failedFacts.find((r) => r.payment_id)?.payment_id,
        );
        expect(row?.contact_requested).toBe(true);
        await ops.goto(`${OPS}/complaints/${row!.complaint_case_no}`);
        await expect(
          ops.getByText(row!.complaint_case_no, { exact: false }).first(),
        ).toBeVisible();
        await expect(
          ops.locator(`a[href="/dispatch/${retry}"]`).first(),
        ).toBeVisible();
        await ops.screenshot({
          path: info.outputPath("same-order-CRM-case.png"),
          fullPage: true,
        });
        await download(pax, retry, info);
      },
    );
    await step("B Platform Admin exact original-trip readback", async () => {
      const rideB = await authority(pax, retry);
      expect(rideB.receipt.record.tripId).toBe(retryAssignment.taskId);
      expect(rideB.receipt.record.tripId).not.toBe(
        retryAssignment.assignmentId,
      );
      expect(rideB.rating).toMatchObject({
        tripId: retryAssignment.taskId,
        score: 1,
      });
      const result = await verifyPlatformAdminOriginalTripReadback(
        ops,
        PLATFORM_ADMIN,
        {
          tripId: retryAssignment.taskId,
          assignmentId: retryAssignment.assignmentId,
          orderId: retry,
          driverId: "pax-review-driver-a",
          score: 1,
        },
      );
      if (!result.gap) {
        expect(result.matchedRatingId).toBe(rideB.rating.ratingId);
        expect(result.tripId).toBe(rideB.rating.tripId);
        expect(result.matchedScore).toBe(rideB.rating.score);
      }
      await info.attach("B-platform-admin-original-trip-readback", {
        contentType: "application/json",
        body: JSON.stringify({
          ...result,
          passengerReceiptTripId: rideB.receipt.record.tripId,
          passengerRatingId: rideB.rating.ratingId,
          passengerRatingTripId: rideB.rating.tripId,
        }),
      });
    });
    await step(
      "Platform Admin exact original-trip readback for a pre-existing historical order",
      async () => {
        const result = await verifyHistoricalPlatformAdminReadback(
          ops,
          PLATFORM_ADMIN,
        );
        await info.attach("historical-platform-admin-original-trip-readback", {
          contentType: "application/json",
          body: JSON.stringify(result),
        });
      },
    );

    await ops.goto(`${OPS}/review`);
    const cancelled = await step("C Passenger book", () =>
      bookAndCheckPassengerRide(pax, firstMethod),
    );
    expect(new Set([normal, retry, cancelled]).size).toBe(3);
    await cancellationStep(
      "C no supply, redispatch and cancellation across roles",
      async () => {
        await ops.getByRole("button", { name: "暫停演練供給" }).click();
        await createDispatch(ops, cancelled);
        await expect(ops.getByTestId("ops-review-order-status")).toHaveText(
          "redispatch_required",
        );
        // This is a reservation outside its confirmation window. The real
        // no-supply branch queues it for redispatch rather than escalating a
        // realtime order. Verify that authority and the empty candidate list.
        const queued = await opsRequest(
          ops,
          `/control-plane-proxy/orders/${cancelled}`,
        );
        expect(queued.status()).toBe(200);
        expect(camel(await queued.json()).data).toMatchObject({
          orderId: cancelled,
          status: "redispatch_required",
          dispatchSemantics: "reservation",
          reservationHoldStatus: "redispatch_queue",
        });
        const queuedJob = await ops
          .getByTestId("ops-review-job-id")
          .innerText();
        const noCandidates = await opsRequest(
          ops,
          `/control-plane-proxy/dispatch/tasks/${queuedJob}/candidates`,
        );
        expect(noCandidates.status()).toBe(200);
        expect(camel(await noCandidates.json()).data.items).toEqual([]);
        // Ops posts one work-state change per driver, in sequence, and
        // releases the controls even if a command fails. Observe both
        // acknowledgements separately from the page becoming usable.
        await step("C Ops restore both drivers' supply", async () => {
          const restored = ["pax-review-driver-a", "pax-review-driver-b"].map(
            async (driverId) => {
              const response = await ops.waitForResponse(
                (r) =>
                  new URL(r.url()).pathname ===
                    `/control-plane-proxy/regulatory-registry/drivers/${driverId}/work-state` &&
                  r.request().method() === "POST",
                { timeout: 30_000 },
              );
              expect(response.status(), `Restore ${driverId} supply`).toBe(201);
              const driver = camel(await response.json()).data;
              expect(
                driver?.driverId === driverId &&
                  driver.workState === "available",
                `Restore ${driverId} did not confirm availability`,
              ).toBe(true);
            },
          );
          await Promise.all([
            ...restored,
            ops
              .getByRole("button", { name: "恢復演練供給", exact: true })
              .click(),
          ]);
        });
        await step("C Ops enable driver selection and invitation", async () => {
          await expect(
            ops.getByLabel("演練司機", { exact: true }),
          ).toBeEnabled();
          await expect(
            ops.getByRole("button", {
              name: "發出司機裝置啟用連結",
              exact: true,
            }),
          ).toBeEnabled();
        });
        // B rebound the driver's account on another device. Open the new
        // activation link in a fresh context with no cached session, before
        // the assignment starts the driver's sixty seconds.
        driver = await newRole("driver");
        observe("driver", driver);
        activeDriver = { page: driver, base: DRIVER };
        const cancellationSession = await registerDriver(
          ops,
          driver,
          DRIVER,
          step,
        );
        await step(
          "C redispatch and load the same order's candidate",
          async () => {
            const [redispatch] = await Promise.all([
              ops.waitForResponse(
                (r) =>
                  r.url().endsWith(`/orders/${cancelled}/redispatch`) &&
                  r.request().method() === "POST",
              ),
              ops.getByRole("button", { name: "依原流程重新派遣" }).click(),
            ]);
            expect(redispatch.status()).toBe(201);
            // Ops load() reads the order, jobs and candidates in sequence.
            // The button is enabled only after that load finishes. Do not
            // start an assignment waiter while the list is still empty.
            await expect(
              ops.getByRole("button", {
                name: "指派 pax-review-driver-a",
                exact: true,
              }),
            ).toBeEnabled();
            await expect(ops.getByTestId("ops-review-order-id")).toHaveText(
              cancelled,
            );
          },
        );
        const cancelledAssignment = await step(
          "C Ops assign the loaded candidate",
          () => assign(ops),
        );
        const assignedRide = await authority(pax, cancelled);
        expect(assignedRide.order.orderId).toBe(cancelled);
        expect(assignedRide.assignment?.driver.driverId).toBe(
          "pax-review-driver-a",
        );
        await step("C Driver reads assigned task in jobs", () =>
          observeSharedOrderDriverTasks(
            driver,
            DRIVER,
            {
              taskId: cancelledAssignment.taskId,
              orderId: cancelled,
              driverId: "pax-review-driver-a",
              status: "pending_acceptance",
            },
            () => driver.goto(`${DRIVER}/jobs`, { timeout: 30_000 }),
            {
              screen: "jobs",
              runtime: sharedDev ? "shared" : "ci",
              session: cancellationSession,
            },
          ),
        );
        await driver
          .getByTestId(`driver-job-task-${cancelledAssignment.taskId}`)
          .click();
        // Trip no longer prints internal IDs; its route card carries them.
        const cancellationTrip = [
          driver.getByTestId(`driver-trip-task-${cancelledAssignment.taskId}`),
          driver.getByTestId(`driver-trip-order-${cancelled}`),
        ];
        await step(
          "C Driver shows assigned task and order before cancellation",
          async () => {
            for (const hook of cancellationTrip)
              await expect(hook).toBeVisible({ timeout: 30_000 });
          },
        );
        pax.on("dialog", (dialog) => void dialog.accept());
        // The cancelled ride can reach the page through its event stream or the
        // cancel response. Only a response that wins makes the page reload.
        const [cancellation] = await Promise.all([
          pax.waitForResponse(
            (r) =>
              new URL(r.url()).pathname.endsWith(
                `/rides/${cancelled}/cancel`,
              ) && r.request().method() === "POST",
          ),
          pax
            .getByRole("button", { name: "取消行程", exact: true })
            .first()
            .click(),
        ]);
        expect(cancellation.status()).toBe(201);
        expect(await cancellation.finished()).toBeNull();
        await expect
          .poll(async () => {
            const { order } = await authority(pax, cancelled);
            expect(order.orderId).toBe(cancelled);
            return order.status;
          })
          .toBe("cancelled");
        // The page can still reload just after showing the cancelled text. It
        // handles responses in order, so once it has read this later one, its own
        // reload is either under way, which the text assertion waits for, or will
        // not happen. The independent reload below then cannot collide with it.
        await pax.waitForFunction(
          async (url) => (await fetch(url, { cache: "no-store" })).json(),
          `/api/passenger-app/rides/${cancelled}`,
        );
        await expect(
          pax.getByText("此行程已取消", { exact: false }).first(),
        ).toBeVisible();
        await pax.reload();
        await expect(
          pax.getByText("此行程已取消", { exact: false }).first(),
        ).toBeVisible();
        await opsRead(ops, cancelled);
        await expect(ops.getByTestId("ops-review-order-status")).toHaveText(
          "cancelled",
        );
        await step("C Driver reload reads the same cancelled task", () =>
          observeSharedOrderDriverTasks(
            driver,
            DRIVER,
            {
              taskId: cancelledAssignment.taskId,
              orderId: cancelled,
              driverId: "pax-review-driver-a",
              status: "cancelled",
            },
            () => driver.reload({ timeout: 30_000 }),
            {
              screen: "trip",
              runtime: sharedDev ? "shared" : "ci",
              session: cancellationSession,
            },
          ),
        );
        await step(
          "C Driver shows the same task and order after cancellation",
          async () => {
            for (const hook of cancellationTrip)
              await expect(hook).toBeVisible({ timeout: 30_000 });
          },
        );
        await expect(driver.getByText(/已取消|平台取消/).first()).toBeVisible();
        for (const name of ["接受任務", "開始行程", "完成行程"]) {
          for (const button of await driver
            .getByRole("button", { name, exact: true })
            .all())
            await expect(button).toBeDisabled();
        }
        const cancelledFacts = await recordOrderEvidence(
          cancelled,
          "C-cancelled-history",
          { pax, ops, driver },
          info,
        );
        expect(cancelledFacts.length).toBeGreaterThan(0);
        expect(
          cancelledFacts.every(
            (r) =>
              r.order_id === cancelled &&
              r.payment_status !== "captured" &&
              r.rating_id == null,
          ),
          "Expected only the cancelled order without capture or rating",
        ).toBe(true);
      },
    );
    await step(
      "All three independent orders in refreshed Passenger history",
      async () => {
        const history = await pax.request.get(`${PAX}/api/passenger-app/rides`);
        expect(history.status()).toBe(200);
        const historyText = await history.text();
        for (const id of [normal, retry, cancelled])
          expect(historyText).toContain(id);
        await pax.goto(`${PAX}/rides`);
        await pax.reload();
        for (const id of [normal, retry, cancelled])
          await expect(pax.locator(`a[href="/rides/${id}"]`)).toBeVisible();
        await expect(
          pax
            .locator(`a[href="/rides/${cancelled}"]`)
            .getByText("乘客取消", { exact: true }),
        ).toBeVisible();
        await info.attach("history-after-refresh", {
          body: await pax.screenshot({ fullPage: true }),
          contentType: "image/png",
        });
        await info.attach("cross-role-safe-response-journal", {
          body: JSON.stringify(requests, null, 2),
          contentType: "application/json",
        });
      },
    );
  } catch (error) {
    // Only these post-registration Driver pages are safe to capture. Never
    // record onboarding, invitation fields, session storage or HTTP bodies.
    const { page: failedDriver, base: failedDriverBase } = activeDriver;
    const closed = failedDriver.isClosed();
    // A redirect outside jobs/trip used to leave no evidence at all. Project
    // only fixed route names, never the actual URL, query or page contents.
    const failedUrl = new URL(failedDriver.url());
    const driverBaseUrl = new URL(failedDriverBase);
    const route = ["jobs", "trip", "onboarding", ""].find(
      (name) =>
        failedUrl.origin === driverBaseUrl.origin &&
        failedUrl.pathname.replace(/\/$/, "") ===
          `${driverBaseUrl.pathname.replace(/\/$/, "")}/${name}`.replace(
            /\/$/,
            "",
          ),
    );
    const workspace = route === "jobs" || route === "trip";
    const queryPresent = Boolean(failedUrl.search || failedUrl.hash);
    const visible = async (label: string) =>
      workspace && !closed && !queryPresent
        ? failedDriver
            .getByText(label, { exact: true })
            .first()
            .isVisible()
            .catch(() => null)
        : null;
    const [loading, noTasks, filteredEmpty, openCurrentTrip] =
      await Promise.all([
        visible("載入任務中…"),
        visible("目前沒有任務"),
        visible("此篩選條件下沒有任務"),
        visible("開啟目前行程"),
      ]);
    const empty = noTasks || filteredEmpty;
    await info
      .attach("driver-failure-state", {
        body: JSON.stringify({
          route: route === "" ? "index" : (route ?? "other"),
          closed,
          queryPresent,
          loading,
          empty,
          openCurrentTrip,
        }),
        contentType: "application/json",
      })
      .catch(() => undefined);
    if (
      workspace &&
      !queryPresent &&
      !failedDriver.isClosed() &&
      failedDriver.url() === failedUrl.href
    ) {
      const screenshot = await failedDriver
        .screenshot({ fullPage: true, timeout: 5000 })
        .catch(() => null);
      if (screenshot)
        await info
          .attach("driver-assigned-trip-failure", {
            body: screenshot,
            contentType: "image/png",
          })
          .catch(() => undefined);
    }
    await finalizeInterruptedOrders({
      ops,
      drivers: [{ driverId: "pax-review-driver-a", ...activeDriver }],
      step,
    }).catch(() =>
      info
        .attach("interrupted-rehearsal-finalization-unavailable", {
          body: "Original journey remains failed; the original owner finalization could not finish.",
          contentType: "text/plain",
        })
        .catch(() => undefined),
    );
    await Promise.allSettled(contexts.map((c) => c.close()));
    throw error;
  }
  await Promise.all(contexts.map((c) => c.close()));
});

// External equipment/qualifications, SMS, GPS and meter values are explicitly
// synthetic. Booking, manual dispatch, device registration, Driver commands and
// persisted same-order readback use the existing real UI/API/PG paths.
test("a wheelchair booking keeps its UUID and requirement through ordinary Ops assignment to synthetic review b and real Driver completion with entered fare", async ({
  browser,
}, info) => {
  const progress = createJourneyProgress(info.outputPath("safe-progress.json"));
  const step = progress.step;
  const contexts: BrowserContext[] = [];
  const pax = await roleBrowser(browser, "pax", contexts, progress);
  const ops = await roleBrowser(browser, "ops", contexts, progress);
  const driver = await roleBrowser(browser, "driver", contexts, progress);
  const driverBase = sharedDev ? DRIVER : `${PAX}/review-driver`;
  const finalizeInterruptedOrders = trackInterruptedRehearsal(pax, info, PAX);
  let interrupted = false;
  try {
    await step(
      "Wheelchair prepare existing synthetic review supply",
      async () => {
        await ops.goto(`${OPS}/review`);
        const [prepared] = await Promise.all([
          ops.waitForResponse(
            (response) =>
              new URL(response.url()).pathname.endsWith(
                "/ops/review-demo/prepare",
              ) && response.request().method() === "POST",
          ),
          ops.getByRole("button", { name: "準備虛構演練車司" }).click(),
        ]);
        expect(prepared.ok(), await opsPrepareDiagnostic(prepared)).toBe(true);
        expect(camel(await prepared.json()).data).toMatchObject({
          simulated: true,
          supply: expect.arrayContaining([
            {
              driverId: "pax-review-driver-b",
              vehicleId: "pax-review-vehicle-b",
              plateNo: "SIM-2001",
            },
          ]),
        });
        await expect(
          ops.getByText("已準備兩組合成車司；未建立訂單、派遣或付款。"),
        ).toBeVisible();
      },
    );
    // Provision before assignment; keep the existing sixty-second acceptance
    // deadline and select the exact new task when opening Driver Trip.
    await registerDriver(ops, driver, driverBase, step, "pax-review-driver-b");
    await step("Wheelchair Passenger real OTP and consent", () =>
      signInOnReviewPage(pax, 25),
    );
    await step("Wheelchair free one card slot through normal UI", () =>
      freeCardSlots(pax, 1),
    );
    const method = await step(
      "Wheelchair bind via the active review provider",
      () => bind(pax, "success"),
    );
    const orderId = await step(
      "Wheelchair Passenger checks requirement, quotes and confirms the original order",
      () => bookAndCheckPassengerRide(pax, method, { accessible: true }),
    );
    const booked = await authority(pax, orderId);
    expect(booked.order).toMatchObject({
      orderId,
      serviceSelection: { accessible: true },
    });
    const fareSnapshotId = booked.bookingQuote.fareSnapshotId;
    expect(fareSnapshotId).toMatch(/^[0-9a-f-]{36}$/);
    await expect(
      pax.getByTestId("passenger-wheelchair-requirement"),
    ).toBeVisible();
    await step(
      "Wheelchair ordinary Ops creates a dispatch on the original UUID",
      () => createDispatchInOrdinaryWorkspace(ops, OPS, orderId, info),
    );
    await expect(ops.getByText("輪椅需求", { exact: true })).toBeVisible();
    const assigned = await step(
      "Wheelchair ordinary Ops manually assigns synthetic accessible review b",
      () => assignInOrdinaryWorkspace(ops, OPS, orderId, "b", false, info),
    );
    expect(assigned.actualPersistedTask).toMatchObject({
      orderId,
      driverId: "pax-review-driver-b",
      vehicleId: "pax-review-vehicle-b",
      serviceSelection: { accessible: true },
    });
    const assignedRide = await authority(pax, orderId);
    expect(assignedRide.assignment).toMatchObject({
      driver: { driverId: "pax-review-driver-b" },
      vehicle: { vehicleId: "pax-review-vehicle-b" },
    });
    await finishExactAssignedTask(
      driver,
      driverBase,
      pax,
      orderId,
      ops,
      step,
      false,
      assigned.taskId,
    );
    await expect(
      driver.getByTestId(`driver-trip-task-${assigned.taskId}`),
    ).toBeVisible();
    await expect(
      driver.getByTestId(`driver-trip-order-${orderId}`),
    ).toBeVisible();
    await expect(
      driver
        .getByTestId("driver-trip-authority")
        .getByText("輪椅需求", { exact: true }),
    ).toBeVisible();
    await step(
      "Wheelchair completed order, requirement and entered fare persist across Passenger reload and Ops reads",
      async () => {
        await expect
          .poll(async () => (await authority(pax, orderId)).payment?.status)
          .toBe("captured");
        await pax.reload();
        await expect(pax.getByTestId("review-order-id")).toHaveText(orderId);
        await expect(
          pax.getByTestId("passenger-wheelchair-requirement"),
        ).toBeVisible();
        const completed = await authority(pax, orderId);
        expect(completed.order).toMatchObject({
          orderId,
          status: "completed",
          serviceSelection: { accessible: true },
        });
        expect(completed.bookingQuote.fareSnapshotId).toBe(fareSnapshotId);
        const minimum = booked.bookingQuote.estimatedMin as number;
        const baseFare = booked.bookingQuote.tariffSnapshot.baseFare as number;
        const enteredFare = {
          startMinor: baseFare * 100,
          distanceMinor: 0,
          delayMinor: 0,
          nightMinor: (minimum - baseFare) * 100,
        };
        await expect
          .poll(
            async () =>
              (await authority(pax, orderId)).receipt?.record
                ?.actualFareBreakdown,
          )
          .toEqual(enteredFare);
        expect(completed.payment.amount.amountMinor).toBe(minimum * 100);
        const read = await opsRequest(
          ops,
          `/control-plane-proxy/orders/${orderId}`,
        );
        expect(read.status()).toBe(200);
        expect(camel(await read.json()).data).toMatchObject({
          orderId,
          status: "completed",
          serviceSelection: { accessible: true },
        });
        const tasks = await opsRequest(
          ops,
          `/control-plane-proxy/driver/tasks`,
        );
        expect(tasks.status()).toBe(200);
        const ownTasks = camel(await tasks.json()).data.items.filter(
          (task: any) => task.orderId === orderId,
        );
        expect(ownTasks).toHaveLength(1);
        expect(ownTasks[0]).toMatchObject({
          taskId: assigned.taskId,
          assignmentId: assigned.assignmentId,
          orderId,
          driverId: "pax-review-driver-b",
          vehicleId: "pax-review-vehicle-b",
          status: "completed",
          serviceSelection: { accessible: true },
          actualFareBreakdown: enteredFare,
          fare: { amountMinor: minimum * 100 },
        });
        assertCompletedFacts(
          await recordOrderEvidence(
            orderId,
            "wheelchair-review-b-human-Driver-completed",
            { pax, ops, driver },
            info,
          ),
          orderId,
        );
        await info.attach("wheelchair-review-b-same-order-facts", {
          contentType: "application/json",
          body: JSON.stringify({
            orderId,
            fareSnapshotId,
            taskId: assigned.taskId,
            assignmentId: assigned.assignmentId,
            driverId: "pax-review-driver-b",
            vehicleId: "pax-review-vehicle-b",
            enteredFare,
            enteredTotalMinor: minimum * 100,
            serviceSelection: completed.order.serviceSelection,
            ...paymentEvidence(pax),
            simulatedExternalFacts: [
              "vehicle equipment and qualifications",
              "SMS",
              ...(paymentEvidence(pax).paymentProvider === "fake"
                ? ["PSP"]
                : []),
              "GPS positions",
              "meter fare values",
            ],
            normalUIAndPersistedAPICommands: true,
            autoTrialAssignmentUsed: false,
            canonicalRegVehicleOrPhysicalAccessibilityClaimed: false,
          }),
        });
      },
    );
  } catch (error) {
    interrupted = true;
    throw error;
  } finally {
    if (interrupted)
      await finalizeInterruptedOrders({
        ops,
        drivers: [
          { driverId: "pax-review-driver-b", page: driver, base: driverBase },
        ],
        step,
      }).catch(() =>
        info
          .attach("wheelchair-interrupted-finalization-unavailable", {
            body: "Original wheelchair journey remains failed; its original-owner finalization could not finish.",
            contentType: "text/plain",
          })
          .catch(() => undefined),
      );
    for (const context of contexts) await context.close();
  }
});
