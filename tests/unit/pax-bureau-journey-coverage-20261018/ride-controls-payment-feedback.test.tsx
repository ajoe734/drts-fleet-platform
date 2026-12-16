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
import { ReviewRideControls } from "../../../apps/passenger-app-web/components/review-demo/ride-controls";
import { observeRatingClick } from "../../e2e/pax-bureau-acceptance/uc11-rating-evidence";
import { authority } from "../pax-live-tracking-20261017/fixture";

vi.mock(
  "../../../apps/passenger-app-web/components/review-demo/review-context",
  () => ({ useReviewDemo: () => true, useTrialMode: () => false }),
);

const orderId = "d9c8050d-bfac-49c5-b718-3bf3c066d312";

function jsonResponse(data: unknown, ok = true) {
  return {
    ok,
    json: async () => ({ data }),
  } as Response;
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
) {
  vi.useFakeTimers();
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
    status: "failed" as PassengerPaymentStatus,
    amount: { amountMinor, currency: "TWD" },
  };
  const findPassengerRating = vi.fn(
    async (): Promise<PassengerTripRatingRecord | null> => null,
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
          outer: retryMessageText(),
        });
        return ratingReply ?? jsonResponse({ score: 1 });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
  const page = await RideDetailPage({
    params: Promise.resolve({ id: orderId }),
    searchParams: Promise.resolve({}),
  });
  const view = renderComponent(page);
  await advance(0);
  expect(retryMessageText()).toBe("扣款失敗");
  expect(screen.getByText("目前無法評分")).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByText("依既有政策重試演練付款"));
  });
  expect(fetchMock).toHaveBeenCalledWith(
    reviewUrl + "/retry-payment",
    expect.objectContaining({ method: "POST" }),
  );
  expect(retryMessageText()).toBe(immediate ? "付款完成" : "扣款失敗");
  expect(record).toHaveBeenCalledTimes(1);
  payment.status = "captured";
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
      const reads = mode === "immediate" ? 1 : 2;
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
    expect(observer.firstConfirmation()).toEqual(observer.atClick());
    expect(observer.atConfirmation()).toEqual({ orderId, text: "付款完成" });
    expect(ratings).toMatchObject([{ outer: "正在確認付款狀態" }]);
    expect(record).toHaveBeenCalledTimes(3);
    await act(async () => {
      release(
        jsonResponse({
          ride: { order: { orderId }, payment: { status: "failed" } },
        }),
      );
    });
    expect(retryMessageText()).toBe("付款完成");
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
    expect(observer.firstConfirmation()).toEqual(observer.atClick());
    expect(observer.atConfirmation()).toEqual({ orderId, text: "付款完成" });
    expect(other.atClick()).toBeNull();
    expect(other.firstConfirmation()).toBeNull();
    expect(other.atConfirmation()).toBeNull();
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
    payment.status = "captured";
    await act(async () => release(jsonResponse({ score: 1 })));
    expect(ratings).toHaveLength(1);
    expect(observer.atClick()).toEqual({ orderId, text: "付款完成" });
    expect(observer.atConfirmation()).toEqual(observer.atClick());
    expect(observer.firstConfirmation()).toEqual({ orderId, text: "扣款失敗" });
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
    const { record, view } = await mountCompletedRide();
    const { pending, release } = heldRecord();
    record.mockReturnValue(pending);
    await advance(3000);
    expect(retryMessageText()).toBe("正在確認付款狀態");
    expect(await submitOneStar()).toBe("正在確認付款狀態");
    const other = "0b6f3c2e-6a51-4d0e-9b55-4a8f2f3c9d10";
    vi.mocked(global.fetch).mockResolvedValueOnce(
      jsonResponse({
        ride: { order: { orderId: other }, payment: { status: "authorized" } },
      }),
    );
    view.rerender(<ReviewRideControls orderId={other} />);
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
});
