import type { PassengerRideAuthorityView } from "@drts/contracts";

export interface PassengerReviewRecord {
  notice: string;
  ride: PassengerRideAuthorityView;
  trip: {
    taskId?: string;
    actualDistanceKm?: number;
    actualDurationSec?: number;
    startedAt?: string;
    completedAt?: string;
  } | null;
  consent?: {
    contactRequested: boolean;
    complaintCaseNo: string | null;
  } | null;
  charge: {
    paymentId: string;
    status: string;
    attemptCount: number;
    retryAt: string | null;
    lastErrorCode: string | null;
  } | null;
}

/** A separate rehearsal document, built from account-owned API facts. It never
 * presents simulated payment, qualification or location as operational proof.
 */
export function renderPassengerReviewRecord(
  record: PassengerReviewRecord,
  locale: "zh-TW" | "en-US" = "zh-TW",
): string {
  const english = locale === "en-US";
  const label = (zh: string, en: string) => (english ? en : zh);
  const escape = (value: unknown) =>
    String(value ?? label("未提供", "Not provided")).replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c]!,
    );
  const { ride, trip, charge } = record;
  const fields: [string, unknown][] = [
    [label("訂單 UUID", "Order UUID"), ride.order.orderId],
    [label("訂單狀態", "Order status"), ride.order.status],
    [label("起點", "Pickup"), ride.order.pickup.address],
    [label("終點", "Destination"), ride.order.dropoff.address],
    [label("預約時間", "Scheduled pickup time"), ride.order.requestedPickupAt],
    [label("開始時間", "Trip start time"), trip?.startedAt],
    [label("完成時間", "Trip completion time"), ride.order.completedAt],
    [label("取消時間", "Cancellation time"), ride.order.cancelledAt],
    [
      label("車牌（模擬）", "Vehicle plate (SIM)"),
      ride.assignment?.vehicle.plateNo,
    ],
    [
      label("里程公里（模擬定位）", "Distance in km (SIM location)"),
      trip?.actualDistanceKm,
    ],
    [label("時長秒", "Duration in seconds"), trip?.actualDurationSec],
    [
      label("原報價下限 TWD", "Original quote minimum TWD"),
      ride.bookingQuote?.estimatedMin,
    ],
    [
      label("原報價上限 TWD", "Original quote maximum TWD"),
      ride.bookingQuote?.estimatedMax,
    ],
    [
      label("原報價 ID", "Original quote ID"),
      ride.bookingQuote?.fareSnapshotId,
    ],
    [label("費率版本", "Fare version"), ride.bookingQuote?.fareVersion],
    [
      label("付款狀態（模擬 PSP）", "Payment status (SIM PSP)"),
      ride.payment?.status ?? label("未扣款", "Not charged"),
    ],
    [
      label("付款金額 TWD", "Payment amount TWD"),
      ride.payment?.amount ? ride.payment.amount.amountMinor / 100 : null,
    ],
    [label("付款 ID", "Payment ID"), charge?.paymentId],
    [label("扣款次數", "Charge attempts"), charge?.attemptCount ?? 0],
    [label("評價", "Rating"), ride.rating?.score],
  ];
  return `<!doctype html><html lang="${locale}"><meta charset="utf-8"><title>${label("演練紀錄", "Rehearsal record")} ${escape(ride.order.orderId)}</title><h1>${label("演練紀錄・非正式憑證", "Rehearsal record — not an official receipt")}</h1><p>${escape(record.notice)}</p><p>${label("未實際出車、扣款、通知真人或開立正式報帳憑證。演練採 1 分鐘預約前置設定，開始時間不得早於預約時間；報價與車資依真實日夜間費率及時間計算。", "No vehicle was dispatched, no payment was charged, no real person was notified, and no official expense receipt was issued. The rehearsal uses a 1-minute advance-booking setting; the trip cannot start before the scheduled pickup. Quotes and fares use the actual day/night tariff and timing calculations.")}</p><dl>${fields.map(([label, value]) => `<dt>${escape(label)}</dt><dd>${escape(value)}</dd>`).join("")}</dl></html>`;
}
