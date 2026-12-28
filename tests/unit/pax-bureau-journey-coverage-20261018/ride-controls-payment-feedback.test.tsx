// @vitest-environment jsdom
// Regression for actual-Root-current-B-retry-feedback-original-finding.json:
// same-order d9c8050d... had captured NT$105 and a sent rating, but
// ReviewRideControls kept showing the stale "等待行程付款狀態更新" queued
// message because it never read the retry-payment response body.
import {
  act,
  render as renderComponent,
  screen,
  fireEvent,
  waitFor,
  cleanup,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PassengerPaymentStatus,
  PassengerTripRatingRecord,
} from "@drts/contracts";
import { MultiTaxiService } from "../../../apps/api/src/modules/multi-taxi/multi-taxi.service";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import RideDetailPage from "../../../apps/passenger-app-web/app/rides/[id]/page";
import {
  REVIEW_PAYMENT_SYNC_INTERVAL_MS,
  REVIEW_RATING_CONFIRM_SYNC_TIMEOUT_MS,
  ReviewRideControls,
} from "../../../apps/passenger-app-web/components/review-demo/ride-controls";
import { PassengerLocaleProvider } from "../../../apps/passenger-app-web/lib/i18n";
import {
  observeRatingClick,
  verifyRatingEvidence,
} from "../../e2e/pax-bureau-acceptance/uc11-rating-evidence";
import { authority } from "../pax-live-tracking-20261017/fixture";

const reviewFlags = vi.hoisted(() => ({ review: true, trial: false }));

vi.mock(
  "../../../apps/passenger-app-web/components/review-demo/review-context",
  () => ({
    useReviewDemo: () => reviewFlags.review,
    useTrialMode: () => reviewFlags.trial,
  }),
);

const orderId = "d9c8050d-bfac-49c5-b718-3bf3c066d312";

function jsonResponse(data: unknown, ok = true, status = ok ? 200 : 500) {
  return {
    ok,
    status,
    json: async () => ({ data }),
  } as Response;
}

const uc11Frames = [
  "B-before-rating-click-pax",
  "B-captured-low-rating-case-pax",
].map((name) => ({ name, contentType: "image/png", body: Buffer.from(name) }));
const uc11Payments = {
  first: {
    order_id: orderId,
    payment_id: `pax-payment:${orderId}`,
    amount_minor: "8500",
    payment_status: "failed",
    attempt_count: 1,
  },
  second: {
    order_id: orderId,
    payment_id: `pax-payment:${orderId}`,
    amount_minor: 8500,
    payment_status: "captured",
    attempt_count: 2,
    score: 1,
  },
};

function uc11Post(count = 1, status: number | null = 201) {
  return {
    method: "POST" as const,
    path: `/api/passenger-app/rides/${orderId}/ratings`,
    count,
    status,
    otherRidePost: false,
  };
}

// The order-id <output> also carries an implicit "status" role, so disambiguate
// by tag rather than by role alone.
function retryMessageText(): string {
  const el = screen
    .getByTestId("review-order-id")
    .closest("section")
    ?.querySelector('p[role="status"]');
  if (!el) throw new Error("retry message element not found");
  return el.textContent ?? "";
}

describe("ReviewRideControls retry-payment feedback", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows the authoritative captured status, not a stale queued message", async () => {
    const fetchMock = vi
      .spyOn(global, "fetch")
      .mockResolvedValue(jsonResponse({ payment: { status: "captured" } }));
    renderComponent(<ReviewRideControls orderId={orderId} />);
    fireEvent.click(screen.getByText("依既有政策重試演練付款"));
    await waitFor(() => expect(retryMessageText()).toBe("付款完成"));
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/passenger-app/review-demo/rides/${orderId}/retry-payment`,
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("shows the authorized-but-not-captured status when the policy has not captured yet", async () => {
    vi.spyOn(global, "fetch").mockResolvedValue(
      jsonResponse({ payment: { status: "authorized" } }),
    );
    renderComponent(<ReviewRideControls orderId={orderId} />);
    fireEvent.click(screen.getByText("依既有政策重試演練付款"));
    await waitFor(() =>
      expect(retryMessageText()).toBe("付款已授權，尚未扣款"),
    );
  });

  it("shows manual-recovery status instead of implying success", async () => {
    vi.spyOn(global, "fetch").mockResolvedValue(
      jsonResponse({ payment: { status: "manual_recovery" } }),
    );
    renderComponent(<ReviewRideControls orderId={orderId} />);
    fireEvent.click(screen.getByText("依既有政策重試演練付款"));
    await waitFor(() => expect(retryMessageText()).toBe("款項待客服處理"));
  });

  it("keeps the existing failure message when the retry call itself fails", async () => {
    vi.spyOn(global, "fetch").mockResolvedValue(jsonResponse(null, false));
    renderComponent(<ReviewRideControls orderId={orderId} />);
    fireEvent.click(screen.getByText("依既有政策重試演練付款"));
    await waitFor(() =>
      expect(retryMessageText()).toBe(
        "補繳未完成，請確認登入與付款配置後重試。",
      ),
    );
  });
});

// UC11, #3946. Keep the real canRate decision, three-second event stream,
// client, mapper and both siblings on the ride page. Only persistence, the
// payment outcome, review mode and HTTP/EventSource transport are fixtures.
async function mountCompletedRide(
  immediate = false,
  ratingReply?: Promise<Response>,
  options?: {
    initialLocale?: "zh-TW" | "en-US";
    review?: boolean;
    trial?: boolean;
    initialPaymentStatus?: PassengerPaymentStatus;
    alreadyRated?: boolean;
  },
) {
  vi.useFakeTimers();
  reviewFlags.review = options?.review ?? true;
  reviewFlags.trial = options?.trial ?? false;
  const { order, assignment } = authority("completed");
  const amountMinor = 8500;
  const owned = new OwnedMobilityService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  vi.spyOn(owned, "resolvePersistedOrder").mockResolvedValue({
    ...order,
    orderId,
    runtimeProfileCode: "multi_taxi_direct",
    reservationWindowStart: order.requestedPickupAt,
  } as never);
  vi.spyOn(
    owned,
    "resolvePersistedPassengerAssignmentDisclosure",
  ).mockResolvedValue({
    ...assignment!,
    orderId,
    routeFare: {
      ...assignment!.routeFare,
      orderId,
      estimatedFareMinor: amountMinor,
      payableFareMinor: amountMinor,
    },
  });
  const payment = {
    status: (options?.initialPaymentStatus ??
      "failed") as PassengerPaymentStatus,
    amount: { amountMinor, currency: "TWD" },
  };
  const now = new Date().toISOString();
  const ratedRecord: PassengerTripRatingRecord = {
    ratingId: "rating",
    orderId,
    tripId: "trip",
    driverId: "ETA-DRIVER",
    passengerSubjectRef: "passenger",
    score: 1,
    tags: [],
    comment: null,
    status: "active",
    submittedAt: now,
    updatedAt: now,
  };
  const findPassengerRating = vi.fn(
    async (): Promise<PassengerTripRatingRecord | null> =>
      options?.alreadyRated ? ratedRecord : null,
  );
  const service = new MultiTaxiService(owned, {
    isEnabled: () => true,
    findPassengerRating,
    findBookedPassengerQuote: async () => null,
    findPassengerPayment: async () => ({ ...payment }),
    findElectronicReceipt: async () => null,
    findPassengerRatingWindow: async () => ({
      withinWindow: true,
      completedAt: order.completedAt,
      taskId: "trip",
      assignmentId: assignment!.assignmentId,
      driverId: assignment!.driver.driverId,
    }),
  } as never);
  const getRide = () => service.getPassengerRideById(orderId, "passenger");
  const rideUrl = `/api/passenger-app/rides/${orderId}`;
  const reviewUrl = `/api/passenger-app/review-demo/rides/${orderId}`;
  const streams: string[] = [];
  class RideEvents extends EventTarget {
    private subscription = service
      .streamTrustedPassengerEvents(orderId, "passenger")
      .subscribe(({ type, data }) =>
        this.dispatchEvent(
          new MessageEvent(type!, { data: JSON.stringify(data) }),
        ),
      );
    constructor(url: string) {
      super();
      streams.push(url);
    }
    close() {
      this.subscription.unsubscribe();
    }
  }
  vi.stubGlobal("EventSource", RideEvents);
  const record = vi.fn(async () => jsonResponse({ ride: await getRide() }));
  const ratings: unknown[] = [];
  const fetchMock = vi
    .spyOn(global, "fetch")
    .mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === rideUrl) return jsonResponse({ ride: await getRide() });
      if (url === reviewUrl + "/record") return record();
      if (url === reviewUrl + "/retry-payment" && init?.method === "POST") {
        if (immediate) payment.status = "captured";
        return jsonResponse(await getRide());
      }
      if (url === rideUrl + "/ratings" && init?.method === "POST") {
        ratings.push({
          body: JSON.parse(String(init.body)),
          outer:
            reviewFlags.review && !reviewFlags.trial
              ? retryMessageText()
              : null,
        });
        return ratingReply ?? jsonResponse({ score: 1 }, true, 201);
      }
      throw new Error(`unexpected fetch ${url}`);
    });
  const page = await RideDetailPage({
    params: Promise.resolve({ id: orderId }),
    searchParams: Promise.resolve({}),
  });
  const view = renderComponent(
    options?.initialLocale ? (
      <PassengerLocaleProvider initialLocale={options.initialLocale}>
        {page}
      </PassengerLocaleProvider>
    ) : (
      page
    ),
  );
  await advance(0);
  if (
    reviewFlags.review &&
    !reviewFlags.trial &&
    !options?.alreadyRated &&
    options?.initialPaymentStatus === undefined
  ) {
    expect(retryMessageText()).toBe(
      options?.initialLocale === "en-US" ? "Payment failed" : "扣款失敗",
    );
    expect(
      screen.getByText(
        options?.initialLocale === "en-US"
          ? "Rating is currently unavailable"
          : "目前無法評分",
      ),
    ).toBeTruthy();
    await act(async () => {
      fireEvent.click(
        screen.getByText(
          options?.initialLocale === "en-US"
            ? "Retry rehearsal payment under the existing policy"
            : "依既有政策重試演練付款",
        ),
      );
    });
    expect(fetchMock).toHaveBeenCalledWith(
      reviewUrl + "/retry-payment",
      expect.objectContaining({ method: "POST" }),
    );
    expect(retryMessageText()).toBe(
      immediate
        ? options?.initialLocale === "en-US"
          ? "Payment complete"
          : "付款完成"
        : options?.initialLocale === "en-US"
          ? "Payment failed"
          : "扣款失敗",
    );
    expect(record).toHaveBeenCalledTimes(1);
    payment.status = "captured";
  }
  return { payment, record, ratings, streams, view, findPassengerRating };
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function submitOneStar() {
  fireEvent.click(screen.getByLabelText("1 星"));
  await act(async () => {
    fireEvent.click(screen.getByText("送出評分"));
  });
  expect(screen.getByText("評分已送出")).toBeTruthy();
  return retryMessageText();
}

function heldRecord() {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

describe("UC11 payment feedback before the first scheduled read", () => {
  // jsdom has no layout engine. Supply only the two missing browser primitives
  // for the capture listener. Visibility in Chromium still needs hosted proof.
  beforeEach(() => {
    Object.defineProperties(HTMLElement.prototype, {
      innerText: {
        configurable: true,
        get(this: HTMLElement) {
          return this.textContent;
        },
      },
      checkVisibility: {
        configurable: true,
        value(this: HTMLElement) {
          return this.isConnected && !this.closest("[hidden]");
        },
      },
    });
    return () => {
      Reflect.deleteProperty(HTMLElement.prototype, "innerText");
      Reflect.deleteProperty(HTMLElement.prototype, "checkVisibility");
    };
  });

  afterEach(() => {
    reviewFlags.review = true;
    reviewFlags.trial = false;
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(["immediate", "delayed"])(
    "shows %s capture when rating opens, at POST and at confirmation",
    async (mode) => {
      const { record, ratings, streams, payment } = await mountCompletedRide(
        mode === "immediate",
      );
      await advance(3000);
      expect(screen.getByText("送出評分")).toBeTruthy();
      const available = retryMessageText();
      const observer = observeRatingClick(
        screen.getByText("送出評分"),
        orderId,
      );
      expect(observer.atClick()).toBeNull();
      expect(observer.atConfirmation()).toBeNull();
      const submitted = await submitOneStar();
      expect(observer.atClick()).toEqual({ orderId, text: "付款完成" });
      expect(observer.atConfirmation()).toEqual(observer.atClick());
      expect(observer.firstConfirmation()).toEqual(observer.atClick());
      expect({ available, ratings, submitted }).toEqual({
        available: "付款完成",
        ratings: [
          {
            body: {
              rideId: orderId,
              rating: 1,
              tags: [],
              comments: "",
              contactRequested: true,
            },
            outer: "付款完成",
          },
        ],
        submitted: "付款完成",
      });
      expect(streams).toEqual([`/api/passenger-app/rides/${orderId}/events`]);
      const reads = mode === "immediate" ? 2 : 3;
      expect(record).toHaveBeenCalledTimes(reads);
      payment.status = "refunded";
      await advance(6999);
      expect(record).toHaveBeenCalledTimes(reads);
      await advance(1);
      expect(retryMessageText()).toBe("已退款");
      await advance(20000);
      expect(record).toHaveBeenCalledTimes(reads + 1);
    },
  );

  it("rechecks on confirmation if the first read failed, without deriving payment from a rating", async () => {
    const { record } = await mountCompletedRide();
    record.mockResolvedValueOnce(jsonResponse(null, false));
    await advance(3000);
    expect(retryMessageText()).toBe("扣款失敗");
    expect(record).toHaveBeenCalledTimes(2);
    record.mockResolvedValueOnce(
      jsonResponse({
        ride: { order: { orderId }, payment: { status: "manual_recovery" } },
      }),
    );
    expect(await submitOneStar()).toBe("款項待客服處理");
    expect(record).toHaveBeenCalledTimes(3);
  });

  it("uses the confirmation read before an older response arrives and rejects that late failure", async () => {
    const { record, ratings } = await mountCompletedRide();
    const { pending, release } = heldRecord();
    record.mockReturnValueOnce(pending);
    await advance(3000);
    const observer = observeRatingClick(screen.getByText("送出評分"), orderId);
    expect(await submitOneStar()).toBe("付款完成");
    expect(observer.atClick()).toEqual({ orderId, text: "正在確認付款狀態" });
    expect(observer.firstConfirmation()).toEqual({
      orderId,
      text: "付款完成",
    });
    expect(observer.atConfirmation()).toEqual({ orderId, text: "付款完成" });
    expect(ratings).toMatchObject([{ outer: "正在確認付款狀態" }]);
    expect(record).toHaveBeenCalledTimes(3);
    expect(() =>
      verifyRatingEvidence(
        orderId,
        {
          click: observer.atClick(),
          confirmation: observer.firstConfirmation() ?? null,
          post: uc11Post(ratings.length, 201),
        },
        uc11Payments,
        uc11Frames,
      ),
    ).not.toThrow();
    await act(async () => {
      release(
        jsonResponse({
          ride: { order: { orderId }, payment: { status: "failed" } },
        }),
      );
    });
    expect(retryMessageText()).toBe("付款完成");
    observer.dispose();
  });

  it("preserves a failed click even when confirmation immediately recovers", async () => {
    const { record, ratings } = await mountCompletedRide();
    record.mockResolvedValueOnce(jsonResponse(null, false));
    await advance(3000);
    const button = screen.getByText("送出評分");
    const observer = observeRatingClick(button, orderId);
    const other = observeRatingClick(
      button,
      "0b6f3c2e-6a51-4d0e-9b55-4a8f2f3c9d10",
    );
    expect(await submitOneStar()).toBe("付款完成");
    expect(ratings).toMatchObject([{ outer: "扣款失敗" }]);
    expect(observer.atClick()).toEqual({ orderId, text: "扣款失敗" });
    expect(observer.firstConfirmation()).toEqual({
      orderId,
      text: "付款完成",
    });
    expect(observer.atConfirmation()).toEqual({ orderId, text: "付款完成" });
    expect(() =>
      verifyRatingEvidence(
        orderId,
        {
          click: observer.atClick(),
          confirmation: observer.firstConfirmation() ?? null,
          post: uc11Post(ratings.length, 201),
        },
        uc11Payments,
        uc11Frames,
      ),
    ).toThrow("UC11");
    expect(other.atClick()).toBeNull();
    expect(other.firstConfirmation()).toBeNull();
    expect(other.atConfirmation()).toBeNull();
    observer.dispose();
    other.dispose();
  });

  it("does not substitute the ride status or hidden text for a missing visible payment", async () => {
    const { ratings } = await mountCompletedRide(true);
    await advance(3000);
    const status = screen
      .getByTestId("review-order-id")
      .closest("section")!
      .querySelector<HTMLElement>('p[role="status"]')!;
    const observer = observeRatingClick(screen.getByText("送出評分"), orderId);
    status.hidden = true;
    await submitOneStar();
    expect(ratings).toHaveLength(1);
    expect(observer.atClick()).toBeNull();
    status.hidden = false;
    expect(observer.atConfirmation()).toEqual({ orderId, text: "付款完成" });
    expect(observer.firstConfirmation()).toBeNull();
    status.textContent = "unexpected private value";
    expect(observer.atConfirmation()).toBeNull();
    status.remove();
    expect(observer.atConfirmation()).toBeNull();
  });

  it("locks a failure at confirmation even when the next read recovers", async () => {
    const { pending, release } = heldRecord();
    const { payment, ratings } = await mountCompletedRide(true, pending);
    await advance(3000);
    fireEvent.click(screen.getByLabelText("1 星"));
    const button = screen.getByText("送出評分");
    const observer = observeRatingClick(button, orderId);
    fireEvent.click(button);
    payment.status = "failed";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(retryMessageText()).toBe("扣款失敗");
    expect(observer.firstConfirmation()).toBeUndefined();
    // Keep payment failed while confirmation sync runs so firstConfirmation locks failure.
    await act(async () => release(jsonResponse({ score: 1 }, true, 201)));
    expect(ratings).toHaveLength(1);
    expect(observer.atClick()).toEqual({ orderId, text: "付款完成" });
    expect(observer.firstConfirmation()).toEqual({ orderId, text: "扣款失敗" });
    payment.status = "captured";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(observer.atConfirmation()).toEqual(observer.atClick());
    expect(observer.firstConfirmation()).toEqual({ orderId, text: "扣款失敗" });
    expect(() =>
      verifyRatingEvidence(
        orderId,
        {
          click: observer.atClick(),
          confirmation: observer.firstConfirmation() ?? null,
          post: uc11Post(ratings.length, 201),
        },
        uc11Payments,
        uc11Frames,
      ),
    ).toThrow("UC11");
    observer.dispose();
  });

  it("stops watching when the marker never arrives before disposal", async () => {
    const { pending, release } = heldRecord();
    const { ratings } = await mountCompletedRide(true, pending);
    await advance(3000);
    fireEvent.click(screen.getByLabelText("1 星"));
    const button = screen.getByText("送出評分");
    const observer = observeRatingClick(button, orderId);
    fireEvent.click(button);
    await advance(1000);
    expect(observer.firstConfirmation()).toBeUndefined();
    observer.dispose();
    await act(async () => release(jsonResponse({ score: 1 })));
    expect(ratings).toHaveLength(1);
    expect(observer.atConfirmation()).toEqual({ orderId, text: "付款完成" });
    expect(observer.firstConfirmation()).toBeUndefined();
  });

  it("rechecks if the stream goes directly to an already rated ride", async () => {
    const { record, findPassengerRating } = await mountCompletedRide();
    const now = new Date().toISOString();
    findPassengerRating.mockResolvedValue({
      ratingId: "rating",
      orderId,
      tripId: "trip",
      driverId: "ETA-DRIVER",
      passengerSubjectRef: "passenger",
      score: 1,
      tags: [],
      comment: null,
      status: "active",
      submittedAt: now,
      updatedAt: now,
    });
    await advance(3000);
    expect(screen.getByText("感謝您的評價")).toBeTruthy();
    expect(retryMessageText()).toBe("付款完成");
    expect(record).toHaveBeenCalledTimes(2);
  });

  it("does not claim success while the same-order read is pending or let it overwrite another order", async () => {
    const { record, ratings, view } = await mountCompletedRide();
    const { pending, release } = heldRecord();
    record.mockReturnValue(pending);
    await advance(3000);
    expect(retryMessageText()).toBe("正在確認付款狀態");
    const submitButton = screen.getByText("送出評分") as HTMLButtonElement;
    const observer = observeRatingClick(submitButton, orderId);
    fireEvent.click(screen.getByLabelText("1 星"));
    await act(async () => {
      fireEvent.click(submitButton);
    });
    expect(submitButton.disabled).toBe(true);
    await advance(REVIEW_RATING_CONFIRM_SYNC_TIMEOUT_MS - 1);
    expect(screen.queryByText("評分已送出")).toBeNull();
    expect(retryMessageText()).toBe("正在確認付款狀態");
    fireEvent.click(submitButton);
    expect(ratings).toHaveLength(1);
    await advance(1);
    expect(screen.getByText("評分已送出")).toBeTruthy();
    expect(retryMessageText()).toBe("正在確認付款狀態");
    expect(observer.firstConfirmation()).toEqual({
      orderId,
      text: "正在確認付款狀態",
    });
    expect(() =>
      verifyRatingEvidence(
        orderId,
        {
          click: observer.atClick(),
          confirmation: observer.firstConfirmation() ?? null,
          post: uc11Post(ratings.length, 201),
        },
        uc11Payments,
        uc11Frames,
      ),
    ).toThrow("UC11");
    observer.dispose();
    const other = "0b6f3c2e-6a51-4d0e-9b55-4a8f2f3c9d10";
    vi.mocked(global.fetch).mockResolvedValueOnce(
      jsonResponse({
        ride: { order: { orderId: other }, payment: { status: "authorized" } },
      }),
    );
    view.rerender(<ReviewRideControls key={other} orderId={other} />);
    await advance(0);
    expect(retryMessageText()).toBe("付款已授權，尚未扣款");
    await act(async () => {
      release(
        jsonResponse({
          ride: { order: { orderId }, payment: { status: "captured" } },
        }),
      );
    });
    expect(retryMessageText()).toBe("付款已授權，尚未扣款");
  });

  it("coalesces concurrent SSE P5-09 confirmation with in-flight POST confirmation sync", async () => {
    const { record, ratings, findPassengerRating } = await mountCompletedRide();
    const heldSecond = heldRecord();
    const heldConfirm = heldRecord();
    record
      .mockReturnValueOnce(heldSecond.pending)
      .mockReturnValueOnce(heldConfirm.pending);
    await advance(3000);
    const submitButton = screen.getByText("送出評分");
    const observer = observeRatingClick(submitButton, orderId);
    fireEvent.click(screen.getByLabelText("1 星"));
    await act(async () => {
      fireEvent.click(submitButton);
    });
    expect(record).toHaveBeenCalledTimes(3);
    const now = new Date().toISOString();
    findPassengerRating.mockResolvedValue({
      ratingId: "rating",
      orderId,
      tripId: "trip",
      driverId: "ETA-DRIVER",
      passengerSubjectRef: "passenger",
      score: 1,
      tags: [],
      comment: null,
      status: "active",
      submittedAt: now,
      updatedAt: now,
    });
    // Advance past next 3s SSE tick while confirmation /record is still pending.
    await advance(3000);
    expect(record).toHaveBeenCalledTimes(3);
    expect(screen.queryByText("感謝您的評價")).toBeNull();
    expect(screen.queryByText("評分已送出")).toBeNull();
    await act(async () => {
      heldConfirm.release(
        jsonResponse({
          ride: { order: { orderId }, payment: { status: "captured" } },
        }),
      );
    });
    expect(screen.getByText("感謝您的評價")).toBeTruthy();
    expect(observer.firstConfirmation()).toEqual({
      orderId,
      text: "付款完成",
    });
    expect(ratings).toHaveLength(1);
    expect(() =>
      verifyRatingEvidence(
        orderId,
        {
          click: observer.atClick(),
          confirmation: observer.firstConfirmation() ?? null,
          post: uc11Post(ratings.length, 201),
        },
        uc11Payments,
        uc11Frames,
      ),
    ).not.toThrow();
    observer.dispose();
    await act(async () => {
      heldSecond.release(
        jsonResponse({
          ride: { order: { orderId }, payment: { status: "failed" } },
        }),
      );
    });
    expect(retryMessageText()).toBe("付款完成");
  });

  it("reveals the last failure when the confirmation /record fails (HTTP 500 or throw)", async () => {
    for (const mode of ["http500", "throw"] as const) {
      const { record, ratings } = await mountCompletedRide();
      const heldSecond = heldRecord();
      record.mockReturnValueOnce(heldSecond.pending);
      if (mode === "http500") {
        record.mockResolvedValueOnce(jsonResponse(null, false, 500));
      } else {
        record.mockRejectedValueOnce(new Error("network down"));
      }
      await advance(3000);
      const observer = observeRatingClick(
        screen.getByText("送出評分"),
        orderId,
      );
      expect(await submitOneStar()).toBe("扣款失敗");
      expect(observer.firstConfirmation()).toEqual({
        orderId,
        text: "扣款失敗",
      });
      expect(() =>
        verifyRatingEvidence(
          orderId,
          {
            click: observer.atClick(),
            confirmation: observer.firstConfirmation() ?? null,
            post: uc11Post(ratings.length, 201),
          },
          uc11Payments,
          uc11Frames,
        ),
      ).toThrow("UC11");
      observer.dispose();
      await act(async () => {
        heldSecond.release(
          jsonResponse({
            ride: { order: { orderId }, payment: { status: "failed" } },
          }),
        );
      });
      cleanup();
      vi.unstubAllGlobals();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it.each([
    ["authorized", "付款已授權，尚未扣款"],
    ["manual_recovery", "款項待客服處理"],
    ["refunded", "已退款"],
  ] as const)(
    "does not claim captured when confirmation /record returns %s",
    async (status, label) => {
      const { record, ratings } = await mountCompletedRide();
      const heldSecond = heldRecord();
      record.mockReturnValueOnce(heldSecond.pending).mockResolvedValueOnce(
        jsonResponse({
          ride: { order: { orderId }, payment: { status } },
        }),
      );
      await advance(3000);
      const observer = observeRatingClick(
        screen.getByText("送出評分"),
        orderId,
      );
      expect(await submitOneStar()).toBe(label);
      expect(observer.firstConfirmation()).toEqual({ orderId, text: label });
      expect(() =>
        verifyRatingEvidence(
          orderId,
          {
            click: observer.atClick(),
            confirmation: observer.firstConfirmation() ?? null,
            post: uc11Post(ratings.length, 201),
          },
          uc11Payments,
          uc11Frames,
        ),
      ).toThrow("UC11");
      observer.dispose();
      await act(async () => {
        heldSecond.release(
          jsonResponse({
            ride: { order: { orderId }, payment: { status: "failed" } },
          }),
        );
      });
    },
  );

  it("ignores a cross-order captured response on confirmation /record", async () => {
    const other = "0b6f3c2e-6a51-4d0e-9b55-4a8f2f3c9d10";
    const { record, ratings } = await mountCompletedRide();
    const heldSecond = heldRecord();
    record.mockReturnValueOnce(heldSecond.pending).mockResolvedValueOnce(
      jsonResponse({
        ride: { order: { orderId: other }, payment: { status: "captured" } },
      }),
    );
    await advance(3000);
    const observer = observeRatingClick(screen.getByText("送出評分"), orderId);
    expect(await submitOneStar()).toBe("扣款失敗");
    expect(observer.firstConfirmation()).toEqual({ orderId, text: "扣款失敗" });
    expect(() =>
      verifyRatingEvidence(
        orderId,
        {
          click: observer.atClick(),
          confirmation: observer.firstConfirmation() ?? null,
          post: uc11Post(ratings.length, 201),
        },
        uc11Payments,
        uc11Frames,
      ),
    ).toThrow("UC11");
    observer.dispose();
    await act(async () => {
      heldSecond.release(
        jsonResponse({
          ride: { order: { orderId }, payment: { status: "failed" } },
        }),
      );
    });
  });

  it("clears checking when confirmation read resolves even if a newer background poll is still in flight", async () => {
    const { record, ratings } = await mountCompletedRide();
    const heldSecond = heldRecord();
    const heldConfirm = heldRecord();
    const heldPoll = heldRecord();
    record
      .mockReturnValueOnce(heldSecond.pending)
      .mockReturnValueOnce(heldConfirm.pending)
      .mockReturnValueOnce(heldPoll.pending);
    await advance(3000);
    const submitButton = screen.getByText("送出評分");
    const observer = observeRatingClick(submitButton, orderId);
    fireEvent.click(screen.getByLabelText("1 星"));
    await act(async () => {
      fireEvent.click(submitButton);
    });
    expect(record).toHaveBeenCalledTimes(3);
    // Background 10s poll starts (seq 4) while confirmation read (seq 3) is in flight.
    await advance(REVIEW_PAYMENT_SYNC_INTERVAL_MS - 6000);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(record).toHaveBeenCalledTimes(4);
    await act(async () => {
      heldConfirm.release(
        jsonResponse({
          ride: { order: { orderId }, payment: { status: "captured" } },
        }),
      );
    });
    expect(screen.getByText("評分已送出")).toBeTruthy();
    expect(retryMessageText()).toBe("付款完成");
    expect(observer.firstConfirmation()).toEqual({
      orderId,
      text: "付款完成",
    });
    expect(() =>
      verifyRatingEvidence(
        orderId,
        {
          click: observer.atClick(),
          confirmation: observer.firstConfirmation() ?? null,
          post: uc11Post(ratings.length, 201),
        },
        uc11Payments,
        uc11Frames,
      ),
    ).not.toThrow();
    observer.dispose();
    await act(async () => {
      heldPoll.release(
        jsonResponse({
          ride: { order: { orderId }, payment: { status: "captured" } },
        }),
      );
      heldSecond.release(
        jsonResponse({
          ride: { order: { orderId }, payment: { status: "failed" } },
        }),
      );
    });
  });

  it("coordinates delayed 2nd /record in en-US and does not re-read on locale switch", async () => {
    const { record, ratings } = await mountCompletedRide(false, undefined, {
      initialLocale: "en-US",
    });
    const heldSecond = heldRecord();
    record.mockReturnValueOnce(heldSecond.pending);
    await advance(3000);
    expect(retryMessageText()).toBe("Checking payment status");
    fireEvent.click(screen.getByLabelText("1 star"));
    await act(async () => {
      fireEvent.click(screen.getByText("Submit rating"));
    });
    expect(screen.getByText("Rating submitted")).toBeTruthy();
    expect(retryMessageText()).toBe("Payment complete");
    expect(ratings).toMatchObject([{ outer: "Checking payment status" }]);
    expect(record).toHaveBeenCalledTimes(3);
    fireEvent.click(
      screen.getByRole("button", { name: /Switch to Traditional Chinese/i }),
    );
    expect(retryMessageText()).toBe("付款完成");
    expect(record).toHaveBeenCalledTimes(3);
    await act(async () => {
      heldSecond.release(
        jsonResponse({
          ride: { order: { orderId }, payment: { status: "failed" } },
        }),
      );
    });
  });

  it.each([
    ["ordinary passenger", { review: false, trial: false }],
    ["trial mode", { review: true, trial: true }],
  ] as const)(
    "submits rating once with zero /record calls in %s",
    async (_label, flags) => {
      const { record, ratings } = await mountCompletedRide(true, undefined, {
        ...flags,
        initialPaymentStatus: "captured",
      });
      fireEvent.click(screen.getByLabelText("1 星"));
      await act(async () => {
        fireEvent.click(screen.getByText("送出評分"));
      });
      expect(screen.getByText("評分已送出")).toBeTruthy();
      expect(ratings).toHaveLength(1);
      expect(record).toHaveBeenCalledTimes(0);
    },
  );

  it.each([
    ["already-ratable P5-08", false],
    ["already-rated P5-09", true],
  ] as const)(
    "reads /record exactly once on direct mount/refresh for %s",
    async (_label, alreadyRated) => {
      const { record } = await mountCompletedRide(true, undefined, {
        initialPaymentStatus: "captured",
        alreadyRated,
      });
      await advance(3000);
      expect(retryMessageText()).toBe("付款完成");
      expect(record).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["initial-record", "immediate-retry"] as const)(
    "re-reads same-order authority on confirmation when cached captured is refunded before POST 201 (%s)",
    async (source) => {
      const pendingRating = heldRecord();
      const { payment, record, ratings } =
        source === "initial-record"
          ? await mountCompletedRide(false, pendingRating.pending, {
              initialPaymentStatus: "captured",
            })
          : await mountCompletedRide(true, pendingRating.pending);
      if (source === "immediate-retry") {
        await advance(3000);
      }
      expect(retryMessageText()).toBe("付款完成");
      expect(record).toHaveBeenCalledTimes(1);
      const submitButton = screen.getByText("送出評分") as HTMLButtonElement;
      const observer = observeRatingClick(submitButton, orderId);
      fireEvent.click(screen.getByLabelText("1 星"));
      await act(async () => {
        fireEvent.click(submitButton);
      });
      expect(observer.atClick()).toEqual({ orderId, text: "付款完成" });
      expect(ratings).toHaveLength(1);
      expect(submitButton.disabled).toBe(true);
      payment.status = "refunded";
      fireEvent.click(submitButton);
      expect(ratings).toHaveLength(1);
      await act(async () => {
        pendingRating.release(jsonResponse({ score: 1 }, true, 201));
      });
      expect(screen.getByText("評分已送出")).toBeTruthy();
      expect(retryMessageText()).toBe("已退款");
      expect(observer.firstConfirmation()).toEqual({
        orderId,
        text: "已退款",
      });
      expect(ratings).toHaveLength(1);
      expect(record).toHaveBeenCalledTimes(2);
      expect(() =>
        verifyRatingEvidence(
          orderId,
          {
            click: observer.atClick(),
            confirmation: observer.firstConfirmation() ?? null,
            post: uc11Post(ratings.length, 201),
          },
          uc11Payments,
          uc11Frames,
        ),
      ).toThrow("UC11");
      await advance(20000);
      expect(record).toHaveBeenCalledTimes(2);
      observer.dispose();
    },
  );

  it("re-reads same-order authority before SSE P5-09 confirmation when cached captured is refunded", async () => {
    const pendingRating = heldRecord();
    const { payment, record, ratings, findPassengerRating } =
      await mountCompletedRide(true, pendingRating.pending);
    await advance(3000);
    expect(retryMessageText()).toBe("付款完成");
    expect(record).toHaveBeenCalledTimes(1);
    const submitButton = screen.getByText("送出評分") as HTMLButtonElement;
    const observer = observeRatingClick(submitButton, orderId);
    fireEvent.click(screen.getByLabelText("1 星"));
    await act(async () => {
      fireEvent.click(submitButton);
    });
    expect(observer.atClick()).toEqual({ orderId, text: "付款完成" });
    expect(ratings).toHaveLength(1);
    expect(submitButton.disabled).toBe(true);
    payment.status = "refunded";
    const now = new Date().toISOString();
    findPassengerRating.mockResolvedValue({
      ratingId: "rating",
      orderId,
      tripId: "trip",
      driverId: "ETA-DRIVER",
      passengerSubjectRef: "passenger",
      score: 1,
      tags: [],
      comment: null,
      status: "active",
      submittedAt: now,
      updatedAt: now,
    });
    await advance(3000);
    expect(screen.getByText("感謝您的評價")).toBeTruthy();
    expect(retryMessageText()).toBe("已退款");
    expect(observer.firstConfirmation()).toEqual({ orderId, text: "已退款" });
    expect(ratings).toHaveLength(1);
    expect(record).toHaveBeenCalledTimes(2);
    expect(() =>
      verifyRatingEvidence(
        orderId,
        {
          click: observer.atClick(),
          confirmation: observer.firstConfirmation() ?? null,
          post: uc11Post(ratings.length, 201),
        },
        uc11Payments,
        uc11Frames,
      ),
    ).toThrow("UC11");
    await act(async () => {
      pendingRating.release(jsonResponse({ score: 1 }, true, 201));
    });
    expect(ratings).toHaveLength(1);
    expect(retryMessageText()).toBe("已退款");
    expect(observer.firstConfirmation()).toEqual({ orderId, text: "已退款" });
    observer.dispose();
  });

  it.each(["http500", "throw", "cross-order"] as const)(
    "does not reuse cached captured when confirmation /record fails (%s)",
    async (mode) => {
      const other = "0b6f3c2e-6a51-4d0e-9b55-4a8f2f3c9d10";
      const { record, ratings } = await mountCompletedRide(true);
      await advance(3000);
      expect(retryMessageText()).toBe("付款完成");
      if (mode === "http500") {
        record.mockResolvedValueOnce(jsonResponse(null, false, 500));
      } else if (mode === "throw") {
        record.mockRejectedValueOnce(new Error("network down"));
      } else {
        record.mockResolvedValueOnce(
          jsonResponse({
            ride: {
              order: { orderId: other },
              payment: { status: "captured" },
            },
          }),
        );
      }
      const observer = observeRatingClick(
        screen.getByText("送出評分"),
        orderId,
      );
      expect(await submitOneStar()).toBe("目前無法確認付款狀態");
      expect(observer.firstConfirmation()).toEqual({
        orderId,
        text: "目前無法確認付款狀態",
      });
      expect(ratings).toHaveLength(1);
      expect(() =>
        verifyRatingEvidence(
          orderId,
          {
            click: observer.atClick(),
            confirmation: observer.firstConfirmation() ?? null,
            post: uc11Post(ratings.length, 201),
          },
          uc11Payments,
          uc11Frames,
        ),
      ).toThrow("UC11");
      observer.dispose();
    },
  );

  it("does not reuse cached captured when confirmation /record times out and preserves one POST", async () => {
    const { record, ratings } = await mountCompletedRide(true);
    await advance(3000);
    expect(retryMessageText()).toBe("付款完成");
    const heldConfirm = heldRecord();
    record.mockReturnValueOnce(heldConfirm.pending);
    const submitButton = screen.getByText("送出評分") as HTMLButtonElement;
    const observer = observeRatingClick(submitButton, orderId);
    fireEvent.click(screen.getByLabelText("1 星"));
    await act(async () => {
      fireEvent.click(submitButton);
    });
    expect(submitButton.disabled).toBe(true);
    expect(ratings).toHaveLength(1);
    await advance(REVIEW_RATING_CONFIRM_SYNC_TIMEOUT_MS - 1);
    expect(screen.queryByText("評分已送出")).toBeNull();
    expect(retryMessageText()).toBe("正在確認付款狀態");
    fireEvent.click(submitButton);
    expect(ratings).toHaveLength(1);
    await advance(1);
    expect(screen.getByText("評分已送出")).toBeTruthy();
    expect(retryMessageText()).toBe("正在確認付款狀態");
    expect(observer.firstConfirmation()).toEqual({
      orderId,
      text: "正在確認付款狀態",
    });
    expect(() =>
      verifyRatingEvidence(
        orderId,
        {
          click: observer.atClick(),
          confirmation: observer.firstConfirmation() ?? null,
          post: uc11Post(ratings.length, 201),
        },
        uc11Payments,
        uc11Frames,
      ),
    ).toThrow("UC11");
    await act(async () => {
      heldConfirm.release(
        jsonResponse({
          ride: { order: { orderId }, payment: { status: "refunded" } },
        }),
      );
    });
    expect(retryMessageText()).toBe("已退款");
    expect(observer.firstConfirmation()).toEqual({
      orderId,
      text: "正在確認付款狀態",
    });
    observer.dispose();
  });
});
