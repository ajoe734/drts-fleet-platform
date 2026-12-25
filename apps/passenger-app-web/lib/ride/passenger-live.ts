import { isIso8601InstantWithTimezone } from "@drts/contracts";
import type { PassengerLocale } from "../locale-config";

import type {
  ApiSuccessEnvelope,
  MultiTaxiElectronicReceipt,
  PassengerRideAuthorityView,
  PassengerRideSseEventEnvelope,
} from "@drts/contracts";

import type {
  PassengerCertificatePresentation,
  PassengerCertificateRow,
  PassengerPaymentPresentation,
  PassengerRideFixture,
  PassengerScreenId,
} from "@drts/passenger-client";

import { passengerClient } from "../../lib/client";

export class PassengerAuthorityError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
    this.name = "PassengerAuthorityError";
  }
}

function camelizeKeys(obj: any): any {
  if (Array.isArray(obj)) {
    return obj.map((v) => camelizeKeys(v));
  } else if (obj !== null && obj !== undefined && obj.constructor === Object) {
    return Object.keys(obj).reduce((result, key) => {
      const camelKey = key.replace(/([-_][a-z])/g, (group) =>
        group.toUpperCase().replace("-", "").replace("_", ""),
      );
      result[camelKey] = camelizeKeys(obj[key]);
      return result;
    }, {} as any);
  }
  return obj;
}

export async function fetchPassengerRideAuthority(
  idOrToken: string,
  isToken: boolean = false,
): Promise<PassengerRideAuthorityView> {
  if (isToken) {
    const response = await fetch(
      `/api/passenger-rides/${encodeURIComponent(idOrToken)}`,
      { cache: "no-store" },
    );
    const payload = camelizeKeys(await response.json()) as
      | ApiSuccessEnvelope<PassengerRideAuthorityView>
      | { error?: { code?: string } };
    if (!response.ok || !("data" in payload)) {
      throw new PassengerAuthorityError(
        response.status,
        "error" in payload
          ? payload.error?.code || "PASSENGER_AUTHORITY_REQUEST_FAILED"
          : "PASSENGER_AUTHORITY_REQUEST_FAILED",
      );
    }
    const data = (payload as any).data;
    return (data?.ride ? data.ride : data) as PassengerRideAuthorityView;
  } else {
    try {
      const res = await passengerClient.getRide(idOrToken);
      return res.ride;
    } catch (e: unknown) {
      const errCode =
        (e as any)?.code ||
        (e instanceof Error ? e.message : "PASSENGER_AUTHORITY_REQUEST_FAILED");
      const errStatus = (e as any)?.status || 500;
      throw new PassengerAuthorityError(errStatus, errCode);
    }
  }
}

export async function requestPassengerRideAction<T>(
  idOrToken: string,
  action: "cancel" | "ratings" | "contact" | "complaints",
  body?: Record<string, unknown>,
  isToken: boolean = false,
  idempotencyKey?: string,
) {
  if (isToken) {
    if (action === "complaints") {
      throw new PassengerAuthorityError(
        404,
        "PASSENGER_TOKEN_COMPLAINTS_NOT_SUPPORTED",
      );
    }
    const response = await fetch(
      `/api/passenger-rides/${encodeURIComponent(idOrToken)}/${action}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {}),
      },
    );
    if (!response.ok) {
      throw new PassengerAuthorityError(
        response.status,
        "PASSENGER_ACTION_FAILED",
      );
    }
    const payload = await response.json();
    return (
      payload.data ? camelizeKeys(payload.data) : camelizeKeys(payload)
    ) as T;
  } else {
    if (action === "cancel") {
      return (await passengerClient.cancelRide(
        idOrToken,
        body as unknown as Parameters<typeof passengerClient.cancelRide>[1],
      )) as unknown as T;
    } else if (action === "ratings") {
      return (await passengerClient.rateRide(
        idOrToken,
        body as unknown as Parameters<typeof passengerClient.rateRide>[1],
      )) as unknown as T;
    } else if (action === "complaints") {
      return (await passengerClient.createComplaint(
        idOrToken,
        body as unknown as Parameters<
          typeof passengerClient.createComplaint
        >[1],
        idempotencyKey,
      )) as unknown as T;
    } else if (action === "contact") {
      return (await passengerClient.contactRide(idOrToken)) as unknown as T;
    }
    throw new PassengerAuthorityError(400, "INVALID_ACTION");
  }
}

export function subscribePassengerRideAuthority(
  idOrToken: string,
  onEvent: (event: PassengerRideSseEventEnvelope) => void,
  isToken: boolean = false,
  onStateChange?: (state: "connecting" | "connected" | "disconnected") => void,
) {
  const url = isToken
    ? `/api/passenger-rides/${encodeURIComponent(idOrToken)}/events`
    : `/api/passenger-app/rides/${encodeURIComponent(idOrToken)}/events`;
  const es = new EventSource(url);

  if (onStateChange) onStateChange("connecting");

  const PASSENGER_RIDE_SSE_EVENTS = [
    "assignment_disclosure_ready",
    "assignment_replaced",
    "driver_location_updated",
    "eta_changed",
    "driver_arrived",
    "trip_started",
    "trip_completed",
    "trip_cancelled",
    "receipt_ready",
  ] as const;

  let lastVersion = -1;

  const handleMsg = (msg: MessageEvent) => {
    try {
      const parsed = camelizeKeys(
        JSON.parse(msg.data),
      ) as PassengerRideSseEventEnvelope;
      if (
        typeof parsed.eventVersion !== "number" ||
        !Number.isFinite(parsed.eventVersion)
      ) {
        return; // invalid version
      }
      if (parsed.eventVersion <= lastVersion) {
        return; // replay/out-of-order rejected
      }
      lastVersion = parsed.eventVersion;
      onEvent(parsed);
    } catch (err) {
      console.error("SSE parse error", err);
    }
  };

  for (const eventName of PASSENGER_RIDE_SSE_EVENTS) {
    es.addEventListener(eventName, handleMsg);
  }

  es.onopen = () => {
    // eventVersion is allocated by the serving API process. A new connection
    // starts with a fresh authority snapshot and may land on a restarted peer.
    lastVersion = -1;
    if (onStateChange) onStateChange("connected");
  };

  es.onerror = (err) => {
    console.error("SSE error", err);
    if (onStateChange) onStateChange("disconnected");
    // Let browser's native EventSource reconnect.
  };

  return () => {
    es.close();
    if (onStateChange) onStateChange("disconnected");
  };
}

function resolveAccountArtifactUrl(
  candidate: unknown,
  orderId: string,
  format: "html" | "pdf",
): string | undefined {
  if (typeof candidate !== "string") return undefined;
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  const expectedPath = `/api/passenger-app/rides/${encodeURIComponent(orderId)}/receipt/artifacts/${format}`;
  if (trimmed === expectedPath) return expectedPath;
  try {
    const base =
      typeof window !== "undefined" && window.location?.origin
        ? window.location.origin
        : "https://passenger.local";
    const parsed = new URL(trimmed, base);
    if (
      parsed.origin === base &&
      parsed.pathname === expectedPath &&
      !parsed.search &&
      !parsed.hash
    ) {
      return expectedPath;
    }
  } catch {
    // ignore invalid URL
  }
  return undefined;
}

export async function fetchPassengerReceipt(
  idOrToken: string,
  isToken: boolean = false,
) {
  if (isToken) {
    const response = await fetch(
      `/api/passenger-rides/${encodeURIComponent(idOrToken)}/receipt`,
      { cache: "no-store" },
    );
    if (!response.ok) {
      throw new PassengerAuthorityError(
        response.status,
        "PASSENGER_RECEIPT_FAILED",
      );
    }
    const payload = camelizeKeys(await response.json());
    return ((payload as any)?.data || payload) as any;
  } else {
    try {
      const raw = await passengerClient.getReceipt(idOrToken);
      const rawData = camelizeKeys((raw as any)?.data || raw);
      if (!rawData || typeof rawData !== "object") {
        return rawData;
      }
      const initialHtmlUrl =
        resolveAccountArtifactUrl(rawData.htmlUrl, idOrToken, "html") ||
        resolveAccountArtifactUrl(rawData.receiptUrl, idOrToken, "html");
      let receiptUrl =
        initialHtmlUrl ||
        (typeof rawData.receiptUrl === "string" && rawData.receiptUrl.trim()
          ? rawData.receiptUrl.trim()
          : typeof rawData.htmlUrl === "string" && rawData.htmlUrl.trim()
            ? rawData.htmlUrl.trim()
            : "");
      let htmlUrl = initialHtmlUrl;
      let pdfUrl =
        resolveAccountArtifactUrl(rawData.pdfUrl, idOrToken, "pdf") ||
        resolveAccountArtifactUrl(rawData.record?.pdfUrl, idOrToken, "pdf");
      let record =
        rawData.record && typeof rawData.record === "object"
          ? { ...rawData.record }
          : undefined;
      let receiptId = rawData.receiptId || rawData.certificateId;
      let certificateId = rawData.certificateId || rawData.receiptId;
      let orderId = rawData.orderId || idOrToken;
      let receiptNo = rawData.receiptNo;
      let issuedAt = rawData.issuedAt;
      let amountMinor = rawData.amountMinor;
      let currency = rawData.currency;

      if (!record || !pdfUrl) {
        try {
          const [rideRes, dlRes] = await Promise.allSettled([
            passengerClient.getRide(idOrToken),
            fetch(
              `/api/passenger-app/rides/${encodeURIComponent(idOrToken)}/receipt/downloads`,
              { cache: "no-store" },
            ),
          ]);

          if (rideRes.status === "fulfilled" && rideRes.value?.ride?.receipt) {
            const official = rideRes.value.ride.receipt;
            if (official.receiptId) {
              receiptId = official.receiptId;
              if (!certificateId) certificateId = official.receiptId;
            }
            if (official.orderId) orderId = official.orderId;
            if (official.receiptNo) receiptNo = official.receiptNo;
            if (official.issuedAt) issuedAt = official.issuedAt;
            if (typeof official.amountMinor === "number")
              amountMinor = official.amountMinor;
            if (official.currency) currency = official.currency;
            if (official.record && typeof official.record === "object") {
              record = { ...official.record };
              const officialHtmlUrl = resolveAccountArtifactUrl(
                official.record.htmlUrl,
                idOrToken,
                "html",
              );
              const officialPdfUrl = resolveAccountArtifactUrl(
                official.record.pdfUrl,
                idOrToken,
                "pdf",
              );
              if (officialHtmlUrl && !htmlUrl) htmlUrl = officialHtmlUrl;
              if (officialHtmlUrl && !receiptUrl) receiptUrl = officialHtmlUrl;
              if (officialPdfUrl && !pdfUrl) pdfUrl = officialPdfUrl;
            }
          }

          if (dlRes.status === "fulfilled" && dlRes.value.ok) {
            const dlJson = camelizeKeys(
              await dlRes.value.json().catch(() => ({})),
            );
            const dlData =
              dlJson && typeof dlJson === "object"
                ? (dlJson as any).data || dlJson
                : {};
            const dlOrderId =
              typeof dlData.orderId === "string" && dlData.orderId.trim()
                ? dlData.orderId.trim()
                : undefined;
            if (!dlOrderId || dlOrderId === idOrToken) {
              if (
                typeof dlData.certificateId === "string" &&
                dlData.certificateId.trim()
              ) {
                certificateId = dlData.certificateId.trim();
                if (!receiptId) receiptId = certificateId;
              }
              if (dlOrderId) orderId = dlOrderId;
              const dlHtmlUrl =
                resolveAccountArtifactUrl(dlData.htmlUrl, idOrToken, "html") ||
                resolveAccountArtifactUrl(dlData.receiptUrl, idOrToken, "html");
              const dlPdfUrl = resolveAccountArtifactUrl(
                dlData.pdfUrl,
                idOrToken,
                "pdf",
              );
              if (dlHtmlUrl) {
                htmlUrl = dlHtmlUrl;
                if (!receiptUrl) receiptUrl = dlHtmlUrl;
              }
              if (dlPdfUrl) {
                pdfUrl = dlPdfUrl;
              }
            }
          }
        } catch {
          // fall through without fabricating
        }
      }

      const resolvedHtmlUrl =
        htmlUrl || resolveAccountArtifactUrl(receiptUrl, idOrToken, "html");
      if (record && typeof record === "object") {
        const nextRecord: Record<string, unknown> = { ...record };
        const existingRecordHtmlUrl = resolveAccountArtifactUrl(
          nextRecord.htmlUrl,
          idOrToken,
          "html",
        );
        const existingRecordPdfUrl = resolveAccountArtifactUrl(
          nextRecord.pdfUrl,
          idOrToken,
          "pdf",
        );
        if (resolvedHtmlUrl) {
          nextRecord.htmlUrl = resolvedHtmlUrl;
        } else if (existingRecordHtmlUrl) {
          nextRecord.htmlUrl = existingRecordHtmlUrl;
        } else {
          delete nextRecord.htmlUrl;
        }
        if (pdfUrl) {
          nextRecord.pdfUrl = pdfUrl;
        } else if (existingRecordPdfUrl) {
          nextRecord.pdfUrl = existingRecordPdfUrl;
          pdfUrl = existingRecordPdfUrl;
        } else {
          delete nextRecord.pdfUrl;
        }
        record = nextRecord;
      }

      return {
        ...(receiptId ? { receiptId } : {}),
        ...(certificateId ? { certificateId } : {}),
        ...(orderId ? { orderId } : {}),
        ...(receiptNo ? { receiptNo } : {}),
        ...(issuedAt ? { issuedAt } : {}),
        ...(typeof amountMinor === "number" ? { amountMinor } : {}),
        ...(currency ? { currency } : {}),
        receiptUrl: resolvedHtmlUrl || receiptUrl,
        htmlUrl: resolvedHtmlUrl || receiptUrl || undefined,
        ...(pdfUrl ? { pdfUrl } : {}),
        ...(record ? { record } : {}),
      };
    } catch (e: unknown) {
      const errCode =
        (e as any)?.code ||
        (e instanceof Error ? e.message : "PASSENGER_RECEIPT_FAILED");
      const errStatus = (e as any)?.status || 500;
      throw new PassengerAuthorityError(errStatus, errCode);
    }
  }
}

// Passenger copy for known fare-change rules; the server's display text is
// the fallback for rules this client does not know yet.
const FARE_CHANGE_RULE_TEXT: Record<string, string> = {
  multi_taxi_passenger_confirmation: "車資如需變更，會先向您說明並經您確認。",
};

const FARE_CHANGE_RULE_TEXT_EN: Record<string, string> = {
  multi_taxi_passenger_confirmation:
    "Any fare change will be explained and confirmed with you first.",
};

function liveText(locale: PassengerLocale, chinese: string, english: string) {
  return locale === "en-US" ? english : chinese;
}

function arrivalClock(
  calculatedAt: string,
  durationSeconds: number,
  locale: PassengerLocale,
): string | null {
  if (!isIso8601InstantWithTimezone(calculatedAt)) return null;
  const anchor = Date.parse(calculatedAt);
  const arrival = anchor + durationSeconds * 1000;
  if (
    !Number.isFinite(anchor) ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds < 0 ||
    !Number.isFinite(arrival)
  )
    return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone: "Asia/Taipei",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(arrival));
  } catch {
    return null;
  }
}

/**
 * Whole minutes until the driver reaches the pickup. The pickup ETA is only
 * shown while the driver is still on the way (arrival has its own 司機已抵達
 * state), so a rounded-down 0 is shown as 1 minute, never 「預計 0 分鐘抵達」.
 */
export function pickupEtaMinutes(minutes: number | null | undefined) {
  if (typeof minutes !== "number" || !Number.isFinite(minutes)) return null;
  return Math.max(1, Math.ceil(minutes));
}

export function mapPassengerRideAuthorityToFixture(
  rawView: PassengerRideAuthorityView,
  token: string,
  kind: "ride" | "fares" | "receipt" = "ride",
  quoteAnomalyCode?: string | null,
  locale: PassengerLocale = "zh-TW",
): PassengerRideFixture {
  const view = (rawView as any)?.ride || rawView;
  const assignment =
    view.order.status === "dispatch_timeout" ? null : view.assignment;
  const screenId = resolveScreenId(view, kind, quoteAnomalyCode);
  const showPickupEta = [
    "assigned",
    "driver_accepted",
    "enroute_pickup",
  ].includes(view.order.status);
  const pickupEta = view.tracking?.pickupEta;
  const pickupMinutes = pickupEta ? pickupEtaMinutes(pickupEta.minutes) : null;
  const pickupClock =
    pickupEta && pickupMinutes !== null
      ? arrivalClock(pickupEta.calculatedAt, pickupMinutes * 60, locale)
      : null;
  const pickupFresh =
    view.tracking?.locationFreshness === "fresh" &&
    Boolean(view.tracking.location);
  const canShowPickupEta =
    showPickupEta &&
    pickupFresh &&
    pickupClock !== null &&
    pickupMinutes !== null;
  const route = view.tracking?.dropoffRoute;
  const routeClock = route
    ? arrivalClock(route.generatedAt, route.remainingDurationSeconds, locale)
    : null;
  const gps = view.tracking?.location;
  const age = gps ? Date.now() - Date.parse(gps.recordedAt) : NaN;
  const routeAge = route ? Date.now() - Date.parse(route.generatedAt) : NaN;
  const canShowDropoffRoute =
    view.order.status === "on_trip" &&
    route?.leg === "dropoff" &&
    route.source === "geo_route" &&
    Boolean(route.provider) &&
    routeClock !== null &&
    view.tracking?.locationFreshness === "fresh" &&
    gps &&
    Number.isFinite(gps.lat) &&
    Math.abs(gps.lat) <= 90 &&
    Number.isFinite(gps.lng) &&
    Math.abs(gps.lng) <= 180 &&
    Number.isFinite(age) &&
    age >= -5_000 &&
    age < 60_000 &&
    Number.isFinite(routeAge) &&
    routeAge >= -5_000 &&
    routeAge < 60_000 &&
    typeof gps.accuracyM === "number" &&
    gps.accuracyM >= 0 &&
    gps.accuracyM <= 100 &&
    assignment?.assignmentId === route.assignmentId &&
    view.tracking.assignmentId === route.assignmentId &&
    assignment?.assignmentVersion === route.assignmentVersion &&
    Boolean(route.taskId) &&
    assignment?.driver?.driverId === view.tracking.driverId &&
    assignment?.vehicle?.vehicleId === view.tracking.vehicleId &&
    route.locationRecordedAt === gps.recordedAt &&
    route.origin?.lat === gps.lat &&
    route.origin?.lng === gps.lng &&
    route.destination?.lat === view.order.dropoff.lat &&
    route.destination?.lng === view.order.dropoff.lng &&
    Number.isFinite(route.remainingDistanceMeters) &&
    route.remainingDistanceMeters >= 0;
  const fareMinor = assignment?.routeFare?.estimatedFareMinor ?? null;
  const payableFareMinor = assignment?.routeFare?.payableFareMinor ?? null;
  const bookedQuote = view.bookingQuote;
  const bookedFareText = bookedQuote
    ? `${liveText(locale, "預估", "Estimated")} ${formatMoney(bookedQuote.estimatedMin * 100, locale)}${
        bookedQuote.estimatedMin === bookedQuote.estimatedMax
          ? ""
          : `–${formatMoney(bookedQuote.estimatedMax * 100, locale)}`
      }`
    : null;
  const distanceMeters =
    assignment?.routeFare?.estimatedDistanceMeters ??
    bookedQuote?.route.distanceMeters ??
    null;
  const durationSeconds =
    assignment?.routeFare?.estimatedDurationSeconds ??
    bookedQuote?.route.durationSeconds ??
    null;
  const payment = mapPassengerPayment(view.payment, locale);
  const certificate =
    kind === "receipt" || view.order?.status === "completed" || view.receipt
      ? mapPassengerCertificate(
          view.receipt,
          view.actions?.canReadReceipt || Boolean(view.receipt),
          locale,
        )
      : undefined;

  return {
    token,
    orderNo: view.order.orderNo,
    ...(view.order.serviceSelection
      ? { serviceSelection: view.order.serviceSelection }
      : {}),
    screenId,
    title:
      view.order.status === "cancelled"
        ? "Cancelled Ride"
        : screenTitle(screenId),
    status: statusLabel(view.order.status),
    ...(view.tracking !== undefined
      ? {
          tracking: ["cancelled", "completed", "dispatch_timeout"].includes(
            view.order.status,
          )
            ? null
            : view.tracking,
        }
      : {}),
    ...(quoteAnomalyCode && screenId === "A04" ? { quoteAnomalyCode } : {}),
    ...(view.order.status === "created"
      ? {
          statusSubline: liveText(
            locale,
            "系統正在安排可派車輛",
            "The system is arranging an available vehicle",
          ),
        }
      : {}),
    ...(view.order.status === "dispatch_timeout"
      ? {
          statusSubline: liveText(
            locale,
            "尚未有司機完成接單，請等待調度重新安排車輛，或取消行程。",
            "No driver has accepted yet. Wait for dispatch to arrange another vehicle, or cancel the ride.",
          ),
        }
      : {}),
    ...(view.order.requestedPickupAt
      ? {
          requestedPickupText: `${liveText(locale, "預約時間", "Reservation time")} ${formatDateTime(view.order.requestedPickupAt, locale)}`,
        }
      : {}),
    ...(view.order.status === "cancelled" && view.order.cancelledAt
      ? { cancelledAtText: formatDateTime(view.order.cancelledAt, locale) }
      : {}),
    ...(canShowPickupEta
      ? {
          etaMain:
            locale === "en-US"
              ? `Arriving in ${pickupMinutes} min`
              : `預計 ${pickupMinutes} 分鐘抵達`,
          etaSub:
            locale === "en-US"
              ? `Updated ${formatDateTime(pickupEta.calculatedAt, locale)} · Arriving around ${pickupClock}`
              : `更新於 ${formatDateTime(pickupEta.calculatedAt, locale)} · 約 ${pickupClock} 抵達`,
        }
      : canShowDropoffRoute
        ? {
            etaMain:
              locale === "en-US"
                ? `Arriving at destination around ${routeClock}`
                : `約 ${routeClock} 抵達目的地`,
            etaSub:
              locale === "en-US"
                ? `${(route.remainingDistanceMeters / 1000).toFixed(1)} km remaining · Updated ${formatDateTime(route.generatedAt, locale)}`
                : `剩餘 ${(route.remainingDistanceMeters / 1000).toFixed(1)} 公里 · 更新於 ${formatDateTime(route.generatedAt, locale)}`,
          }
        : {}),
    ...(distanceMeters === null
      ? {}
      : {
          routeDistanceKm:
            locale === "en-US"
              ? `About ${(distanceMeters / 1000).toFixed(1)} km`
              : `約 ${(distanceMeters / 1000).toFixed(1)} 公里`,
        }),
    ...(durationSeconds === null
      ? {}
      : {
          routeDurationMinutes:
            locale === "en-US"
              ? `About ${Math.ceil(durationSeconds / 60)} min`
              : `約 ${Math.ceil(durationSeconds / 60)} 分鐘`,
        }),
    routeFareMode: screenId === "A04" ? "anomaly" : "range",
    ...(view.order.status === "cancelled"
      ? {}
      : {
          routeFareText:
            screenId === "A04"
              ? liveText(
                  locale,
                  "目前無法取得正式報價",
                  "An official quote is currently unavailable",
                )
              : payableFareMinor !== null
                ? `${liveText(locale, "應付", "Payable")} ${formatMoney(payableFareMinor, locale)}`
                : fareMinor === null
                  ? (bookedFareText ??
                    liveText(
                      locale,
                      "依計費表實際金額收費",
                      "Charged according to the fare table",
                    ))
                  : `${liveText(locale, "預估", "Estimated")} ${formatMoney(fareMinor, locale)}`,
        }),
    ...(screenId === "A04"
      ? {
          routeFareHint: liveText(
            locale,
            "正式報價完成前不會為您確認訂單",
            "The order will not be confirmed before an official quote is available",
          ),
        }
      : view.order.status !== "cancelled" &&
          assignment?.routeFare?.fareChangeRuleDisplayText
        ? {
            routeFareHint:
              (locale === "en-US"
                ? FARE_CHANGE_RULE_TEXT_EN
                : FARE_CHANGE_RULE_TEXT)[
                assignment.routeFare.fareChangeRuleId ?? ""
              ] ?? assignment.routeFare.fareChangeRuleDisplayText,
          }
        : {}),
    pickupLabel:
      assignment?.routeFare?.pickup?.address ||
      view.order.pickup?.address ||
      "",
    dropoffLabel:
      assignment?.routeFare?.dropoff?.address ||
      view.order.dropoff?.address ||
      "",
    mapState: ["cancelled", "dispatch_timeout"].includes(view.order.status)
      ? "missing"
      : view.tracking !== undefined
        ? !view.tracking?.location ||
          view.tracking.locationFreshness === "missing"
          ? "missing"
          : view.tracking.locationFreshness === "fresh"
            ? "fresh"
            : "stale"
        : assignment?.eta.locationFreshness === "fresh"
          ? "fresh"
          : assignment
            ? "stale"
            : "missing",
    actionMode: view.actions.canContact
      ? "driver_contact_ready"
      : "support_only",
    ...(screenId === "A04"
      ? {
          banner: {
            tone: "warning" as const,
            title: liveText(
              locale,
              "請稍後重試或聯絡客服",
              "Try again later or contact support",
            ),
            detail: "quote_provider_unavailable",
          },
        }
      : {}),
    ...(screenId === "P5-12" || view.actions.canContact === false
      ? {
          contactSafetyNote: liveText(
            locale,
            "目前無法直接聯絡司機，請改聯絡客服協助轉達。",
            "The driver cannot be contacted directly right now. Contact support to relay your message.",
          ),
        }
      : {}),
    canCancel:
      view.order.status === "cancelled" ? false : view.actions.canCancel,
    canRate: view.order.status === "cancelled" ? false : view.actions.canRate,
    canContact:
      view.order.status === "cancelled" ? false : view.actions.canContact,
    canReadReceipt:
      view.order.status === "cancelled" ? false : view.actions.canReadReceipt,
    ...(view.order.status !== "cancelled" && view.actions.canCancel
      ? {
          cancelNote: liveText(
            locale,
            "取消條件依目前訂單狀態計算",
            "Cancellation conditions depend on the current order state",
          ),
          actionLabel: liveText(locale, "取消行程", "Cancel ride"),
        }
      : {}),
    seatbeltNotice: ["arrived_pickup", "on_trip"].includes(view.order.status),
    ...(payment ? { payment } : {}),
    ...(certificate ? { certificate } : {}),
    ...(view.order.status === "completed"
      ? {
          ratingSummary: view.rating
            ? {
                state: "rated",
                scoreText:
                  locale === "en-US"
                    ? `${view.rating.score} ${view.rating.score === 1 ? "star" : "stars"}`
                    : `${view.rating.score} 星`,
                countText: liveText(locale, "評價已送出", "Rating submitted"),
              }
            : {
                state: "unavailable",
                countText: liveText(
                  locale,
                  "感謝您的搭乘，請為本次服務評分",
                  "Thank you for riding. Please rate this service.",
                ),
                chips: [
                  "車內整潔",
                  "駕駛親切",
                  "路線順暢",
                  "準時到達",
                  "駕駛態度",
                  "車內氣味",
                  "繞路",
                  "遲到",
                  "駕駛違規",
                ],
              },
        }
      : {}),
    driver: {
      name: assignment?.driver?.displayName || "",
      vehicle: assignment?.vehicle
        ? `${assignment.vehicle.make} ${assignment.vehicle.model}`
        : "",
      plateNo: assignment?.vehicle?.plateNo || "",
      color: assignment?.vehicle?.color || "",
      registrationMaskedDisplay:
        assignment?.driver?.registrationMaskedDisplay || "",
      registrationEffectiveUntil:
        assignment?.driver?.registrationEffectiveUntil || "",
      ratingState: assignment?.rating?.displayState || "unavailable",
    },
    assignment,
    timeline: [],
  };
}

function mapPassengerPayment(
  payment: PassengerRideAuthorityView["payment"],
  locale: PassengerLocale,
): PassengerPaymentPresentation | undefined {
  if (!payment) return undefined;
  const presentations: Record<
    string,
    {
      label: string;
      detail: string;
      tone: "info" | "success" | "warning" | "danger";
    }
  > = {
    not_selected: {
      label: liveText(
        locale,
        "尚未選擇付款方式",
        "Payment method not selected",
      ),
      detail: liveText(
        locale,
        "目前尚無付款方式。",
        "No payment method is currently selected.",
      ),
      tone: "info",
    },
    authorized: {
      label: liveText(
        locale,
        "已授權，待完成扣款",
        "Authorized; charge pending",
      ),
      detail: liveText(
        locale,
        "付款方式已授權，將依行程結果完成扣款。",
        "The payment method is authorized. The charge will be completed according to the trip result.",
      ),
      tone: "warning",
    },
    captured: {
      label: liveText(locale, "付款完成", "Payment complete"),
      detail: liveText(
        locale,
        "款項已完成扣款。",
        "The payment has been charged.",
      ),
      tone: "success",
    },
    failed: {
      label: liveText(locale, "付款失敗", "Payment failed"),
      detail: liveText(
        locale,
        "目前未完成付款；此頁不會自行重試扣款。",
        "Payment is incomplete. This page will not retry the charge automatically.",
      ),
      tone: "danger",
    },
    refunded: {
      label: liveText(locale, "已退款", "Refunded"),
      detail: liveText(
        locale,
        "退款狀態已由付款服務確認。",
        "The payment service has confirmed the refund.",
      ),
      tone: "info",
    },
    manual_recovery: {
      label: liveText(
        locale,
        "請聯絡客服確認付款",
        "Contact support to confirm payment",
      ),
      detail: liveText(
        locale,
        "付款需要人工確認；此頁不會顯示為已付款。",
        "Payment needs manual confirmation. This page will not show it as paid.",
      ),
      tone: "warning",
    },
  };
  const presentation = presentations[payment.status] || {
    label: liveText(locale, "付款處理中", "Payment processing"),
    detail: liveText(
      locale,
      "正在確認交易結果。",
      "Confirming the transaction result.",
    ),
    tone: "info" as const,
  };
  return {
    status: payment.status,
    ...presentation,
    ...(payment.amount
      ? { amountText: formatMoney(payment.amount.amountMinor, locale) }
      : {}),
  };
}

export function mapPassengerCertificate(
  receipt: MultiTaxiElectronicReceipt | null,
  canReadReceipt: boolean,
  locale: PassengerLocale = "zh-TW",
): PassengerCertificatePresentation {
  if (!canReadReceipt) {
    return {
      state: "error",
      errorCode: "PASSENGER_RECEIPT_SCOPE_FORBIDDEN",
    };
  }
  if (!receipt) {
    return { state: "pending" };
  }

  const record = (receipt as any).record;
  if (!record || typeof record !== "object") {
    return {
      state: "pending",
      ...(receipt.receiptNo ? { receiptNo: receipt.receiptNo } : {}),
      ...("receiptUrl" in receipt &&
      typeof (receipt as any).receiptUrl === "string"
        ? { htmlUrl: (receipt as any).receiptUrl }
        : {}),
      ...("htmlUrl" in receipt && typeof (receipt as any).htmlUrl === "string"
        ? { htmlUrl: (receipt as any).htmlUrl }
        : {}),
      ...("pdfUrl" in receipt && typeof (receipt as any).pdfUrl === "string"
        ? { pdfUrl: (receipt as any).pdfUrl }
        : {}),
    };
  }
  const e04 = (record as any).e04Snapshot;
  if (
    !e04 ||
    !e04.fleetOperatorName ||
    !e04.driverSurname ||
    !e04.driverRegistrationMasked ||
    !e04.paymentMethodDisplay ||
    !e04.fareBreakdown ||
    typeof e04.fareBreakdown.startMinor !== "number" ||
    typeof e04.fareBreakdown.distanceMinor !== "number" ||
    typeof e04.fareBreakdown.delayMinor !== "number" ||
    typeof e04.fareBreakdown.nightMinor !== "number"
  ) {
    return {
      state: "error",
      receiptNo: receipt.receiptNo,
      errorCode: "PASSENGER_RECEIPT_LEGAL_FIELDS_MISSING",
    };
  }

  const plateNo = readText(record, "plateNo");
  const pickupAt = readDate(record, "pickupAt");
  const dropoffAt = readDate(record, "dropoffAt");
  const travelDurationSeconds = readNonNegativeNumber(
    record,
    "travelDurationSeconds",
  );
  const routeSummary = readText(record, "routeSummary");
  const distanceMeters = readNonNegativeNumber(record, "distanceMeters");
  const tollMinor = readNonNegativeNumber(record, "tollMinor");
  const consumerServicePhone = readText(record, "consumerServicePhone");
  const authorityComplaintPhone = readText(record, "authorityComplaintPhone");

  const htmlUrl = readText(record, "htmlUrl");
  const pdfUrl = readText(record, "pdfUrl");

  const fleetName = e04.fleetOperatorName || readText(record, "fleetName");
  const driverName = formatMaskedSurname(
    e04.driverSurname || readText(record, "driverName"),
  );
  const driverRegistrationNo =
    e04.driverRegistrationMasked || readText(record, "driverRegistrationNo");
  const paymentMethod =
    e04.paymentMethodDisplay || readText(record, "paymentMethod");

  const fareBaseMinor =
    e04.fareBreakdown?.startMinor ??
    readNonNegativeNumber(record, "fareBaseMinor");
  const fareDistanceMinor =
    e04.fareBreakdown?.distanceMinor ??
    readNonNegativeNumber(record, "fareDistanceMinor");
  const fareTimeMinor =
    e04.fareBreakdown?.delayMinor ??
    readNonNegativeNumber(record, "fareTimeMinor");
  const fareNightMinor =
    e04.fareBreakdown?.nightMinor ??
    readNonNegativeNumber(record, "fareNightMinor");

  if (
    !plateNo ||
    !pickupAt ||
    !dropoffAt ||
    travelDurationSeconds === null ||
    !routeSummary ||
    distanceMeters === null ||
    tollMinor === null ||
    !consumerServicePhone ||
    !authorityComplaintPhone
  ) {
    return {
      state: "error",
      receiptNo: receipt.receiptNo,
      errorCode: "PASSENGER_RECEIPT_LEGAL_FIELDS_MISSING",
    };
  }

  const fareParts: Array<[string, number | null | undefined]> = [
    [liveText(locale, "起程", "Base fare"), fareBaseMinor],
    [liveText(locale, "續程", "Distance fare"), fareDistanceMinor],
    [liveText(locale, "延滯計時", "Waiting time"), fareTimeMinor],
    [liveText(locale, "夜間加成", "Night surcharge"), fareNightMinor],
  ];
  const fareItems: PassengerCertificateRow[] = fareParts.flatMap(
    ([label, minor]) =>
      typeof minor === "number"
        ? [{ label, value: formatMoney(minor, locale), mono: true }]
        : [],
  );
  const fareTotalText = formatMoney(receipt.amountMinor, locale);

  // Row order and labels follow the operations plan's E-04 screen.
  const rows: PassengerCertificateRow[] = [
    ...(fleetName
      ? [
          {
            label: liveText(
              locale,
              "車隊／派遣業者",
              "Fleet / dispatch operator",
            ),
            value: fleetName,
          },
        ]
      : []),
    { label: liveText(locale, "車牌", "Plate"), value: plateNo, mono: true },
    ...(driverName
      ? [
          {
            label: liveText(locale, "駕駛", "Driver"),
            value: driverName,
            mono: true,
            ...(driverRegistrationNo
              ? {
                  secondary: `${liveText(locale, "執登證號", "Driver registration")} ${driverRegistrationNo}`,
                }
              : {}),
          },
        ]
      : []),
    {
      label: liveText(locale, "上車／下車時間", "Pickup / drop-off time"),
      value: formatTaipeiTimeRange(pickupAt, dropoffAt, " / ", locale),
      mono: true,
    },
    {
      label: liveText(locale, "起訖地點", "Pickup / drop-off locations"),
      value: routeSummary,
    },
    {
      label: liveText(locale, "行駛里程", "Distance traveled"),
      value:
        locale === "en-US"
          ? `${(distanceMeters / 1000).toFixed(1)} km`
          : `${(distanceMeters / 1000).toFixed(1)} 公里`,
      mono: true,
    },
    {
      label: liveText(locale, "行駛時間", "Travel time"),
      value: formatDuration(travelDurationSeconds, locale),
    },
    ...(fareItems.length > 0
      ? [
          {
            label: liveText(locale, "車資明細", "Fare breakdown"),
            value: "",
            items: fareItems,
          },
        ]
      : []),
    {
      label: liveText(locale, "通行費", "Tolls"),
      value: formatMoney(tollMinor, locale),
      mono: true,
    },
    {
      label: liveText(locale, "車資合計", "Total fare"),
      value: fareTotalText,
      mono: true,
      emphasis: true,
    },
    ...(paymentMethod
      ? [
          {
            label: liveText(locale, "支付方式", "Payment method"),
            value: paymentMethod,
            mono: true,
          },
        ]
      : []),
    {
      label: liveText(locale, "客服電話", "Support phone"),
      value: consumerServicePhone,
      mono: true,
    },
    {
      label: liveText(locale, "主管機關申訴電話", "Authority complaint phone"),
      value: authorityComplaintPhone,
      mono: true,
    },
  ];

  const result: PassengerCertificatePresentation = {
    state: "available",
    receiptNo: receipt.receiptNo,
    rows,
    trip: {
      timeRangeText: formatTaipeiTimeRange(pickupAt, dropoffAt, " – ", locale),
      plateNo,
      ...(driverName ? { driverName } : {}),
      fareTotalText,
    },
  };
  if (htmlUrl) result.htmlUrl = htmlUrl;
  if (pdfUrl) result.pdfUrl = pdfUrl;
  return result;
}

export const P5_QUOTE_ANOMALY_ERROR_CODES = [
  "P5_QUOTE_PROVIDER_UNAVAILABLE",
  "P5_QUOTE_OUT_OF_RANGE",
  "P5_ROUTE_SNAPSHOT_UNRESOLVED",
  "P5_FARE_POLICY_MISSING",
  "P5_FARE_CALCULATION_MISMATCH",
  "quote_provider_unavailable",
  "quote_out_of_range",
  "route_unresolved",
  "fare_policy_missing",
  "calculation_mismatch",
] as const;

function resolveScreenId(
  rawView: PassengerRideAuthorityView,
  kind: "ride" | "fares" | "receipt",
  quoteAnomalyCode?: string | null,
): PassengerScreenId {
  const view = (rawView as any)?.ride || rawView;
  if (!view || !view.order) return "P5-01";
  if (kind === "fares") return "A03";
  if (kind === "receipt") return "P5-10";
  if (view.order.status === "cancelled") {
    return "P5-01";
  }
  if (view.order.status === "completed") return view.rating ? "P5-09" : "P5-08";
  const effectiveAnomaly =
    quoteAnomalyCode ||
    (view as any).quoteAnomalyCode ||
    (view.order as any)?.fareQuoteAnomaly ||
    (view as any)?.fareQuoteAnomaly;

  if (
    effectiveAnomaly &&
    P5_QUOTE_ANOMALY_ERROR_CODES.includes(effectiveAnomaly as any)
  ) {
    return "A04";
  }
  if (view.receipt) return "P5-10";
  if (view.order.status === "on_trip") return "P5-07";
  if (view.order.status === "arrived_pickup") return "P5-06";
  if (view.order.status === "dispatch_timeout") return "P5-01";
  if (view.order.status === "redispatch_required") return "P5-04";
  if (!view.assignment) {
    if (
      ["assigned", "driver_accepted", "enroute_pickup"].includes(
        view.order.status,
      )
    )
      return "P5-11";
    return "P5-01";
  }

  if (view.actions?.canContact === false) return "P5-12";

  if (view.assignment.assignmentVersion > 1) return "P5-05";
  return view.assignment.rating?.displayState === "new_driver"
    ? "P5-03"
    : "P5-02";
}

export function screenTitle(screenId: PassengerScreenId) {
  const titles: Partial<Record<PassengerScreenId, string>> = {
    "P5-01": "Awaiting Assignment",
    "P5-02": "Driver En Route",
    "P5-03": "Assigned New Driver",
    "P5-05": "Redispatch Complete",
    "P5-06": "Driver Arrived",
    "P5-07": "Trip In Progress",
    "P5-08": "Rate Completed Trip",
    "P5-09": "Rating Submitted",
    "P5-10": "Electronic Ride Certificate",
    "P5-11": "Disclosure Unavailable",
    "P5-12": "Driver Contact Not Provisioned",
    A04: "Fare Quote Anomaly",
  };
  return titles[screenId] ?? "Passenger Ride";
}

function statusLabel(status: PassengerRideAuthorityView["order"]["status"]) {
  const labels: Partial<
    Record<PassengerRideAuthorityView["order"]["status"], string>
  > = {
    created: "正在安排車輛",
    ready_for_dispatch: "正在安排車輛",
    assigned: "車輛已指派",
    driver_accepted: "司機已接受行程",
    enroute_pickup: "司機正在前往",
    arrived_pickup: "司機已抵達",
    on_trip: "行程進行中",
    completed: "行程已完成",
    cancelled: "行程已取消",
    redispatch_required: "正在為您改派",
    dispatch_timeout: "派車逾時",
    exception_hold: "行程保留處理中",
  };
  return labels[status] ?? "行程狀態更新中";
}

function formatMoney(amountMinor: number, locale: PassengerLocale) {
  return `NT$ ${Math.round(amountMinor / 100).toLocaleString(locale)}`;
}

function formatDateTime(value: string, locale: PassengerLocale) {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

const taipeiDateTimeFormat = new Intl.DateTimeFormat("zh-TW", {
  timeZone: "Asia/Taipei",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function taipeiParts(value: string, locale: PassengerLocale) {
  const parts = taipeiDateTimeFormat.formatToParts(new Date(value));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === type)?.value ?? "";
  return {
    date:
      locale === "en-US"
        ? `${part("month")}/${part("day")}/${part("year")}`
        : `${part("year")}/${part("month")}/${part("day")}`,
    time: `${part("hour")}:${part("minute")}`,
  };
}

/** "2026/07/20 14:32 / 15:07" in Taiwan time; repeats the date only when it changes. */
function formatTaipeiTimeRange(
  start: string,
  end: string,
  separator: string,
  locale: PassengerLocale,
) {
  const from = taipeiParts(start, locale);
  const to = taipeiParts(end, locale);
  const until = from.date === to.date ? to.time : `${to.date} ${to.time}`;
  return `${from.date} ${from.time}${separator}${until}`;
}

/** Whole minutes, as the supplement's E-04 shows 行駛時間 (35 分鐘). */
function formatDuration(seconds: number, locale: PassengerLocale) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  return locale === "en-US" ? `${minutes} min` : `${minutes} 分鐘`;
}

function readText(record: Record<string, unknown>, key: string) {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

const ALREADY_MASKED_SUFFIXES = ["○○", "**", "＊＊"];

/** Fixed-length public redaction; not a claim about the real surname length. */
function formatMaskedSurname(surname: string | null): string | null {
  const trimmed = surname?.trim();
  if (!trimmed) return trimmed ?? null;
  return ALREADY_MASKED_SUFFIXES.some((suffix) => trimmed.endsWith(suffix))
    ? trimmed
    : `${trimmed}○○`;
}

function readDate(record: Record<string, unknown>, key: string) {
  const value = readText(record, key);
  return value && Number.isFinite(Date.parse(value)) ? value : null;
}

function readNonNegativeNumber(record: Record<string, unknown>, key: string) {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

export function createFareQuoteAnomalyFixture(
  token: string,
  errorCode: string = "P5_QUOTE_PROVIDER_UNAVAILABLE",
  locale: PassengerLocale = "zh-TW",
): PassengerRideFixture {
  const dummyView: PassengerRideAuthorityView = {
    order: {
      orderId: token,
      orderNo: token,
      status: "created",
      timingMode: "scheduled",
      requestedPickupAt: new Date().toISOString(),
      pickup: { address: "" },
      dropoff: { address: "" },
      cancelableUntil: null,
      cancelledAt: null,
      completedAt: null,
    },
    assignment: null,
    rating: null,
    payment: null,
    receipt: null,
    actions: {
      canCancel: false,
      canRate: false,
      canContact: true,
      canReadReceipt: false,
    },
  };
  return mapPassengerRideAuthorityToFixture(
    dummyView,
    token,
    "ride",
    errorCode,
    locale,
  );
}

export function retainFixtureQuoteAnomaly(
  fixture: PassengerRideFixture,
  errorCode: string = "P5_QUOTE_PROVIDER_UNAVAILABLE",
  locale: PassengerLocale = "zh-TW",
): PassengerRideFixture {
  return {
    ...fixture,
    screenId: "A04",
    title: screenTitle("A04"),
    routeFareMode: "anomaly",
    routeFareText: liveText(
      locale,
      "目前無法取得正式報價",
      "An official quote is currently unavailable",
    ),
    routeFareHint: liveText(
      locale,
      "正式報價完成前不會為您確認訂單",
      "The order will not be confirmed before an official quote is available",
    ),
    quoteAnomalyCode: errorCode,
    banner: {
      tone: "warning",
      title: liveText(
        locale,
        "請稍後重試或聯絡客服",
        "Try again later or contact support",
      ),
      detail: errorCode.toLowerCase(),
    },
  };
}
