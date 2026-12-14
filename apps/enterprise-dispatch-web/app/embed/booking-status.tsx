import Link from "next/link";
import {
  BOOKING_STATUSES,
  isIso8601InstantWithTimezone,
  OWNED_ORDER_STATUSES,
  type BookingRecord,
  type OwnedOrderStatus,
  type TenantBookingApprovalState,
} from "@drts/contracts";
import { EmbedFrame, EmbedGate } from "@/components/ent-embed-screens";
import { ECard, EPill, ERow, entBtnStyle } from "@/components/ent-kit";
import {
  createEnterpriseDispatchSessionClient,
  formatEnterpriseBookingTime,
  getEnterpriseOrderStatusTone,
  isEnterpriseActiveTripStatus,
  type EnterpriseDispatchTenantClient,
} from "@/lib/api-client";
import { enterpriseThemeCompact as tc } from "@/lib/enterprise-theme";
import { getServerLocale } from "@/lib/server-locale";
import { t, type TranslationKey } from "@/lib/translations";
import { embedFailure, getEmbedAccess } from "./access.server";

export type BookingQuery = {
  bookingId?: string | string[];
  orderId?: string | string[];
};

function identifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value !== "." &&
    value !== ".."
  );
}

const approvalStates: Record<TenantBookingApprovalState, boolean> = {
  not_required: true,
  pending: true,
  approved: true,
  rejected: false,
  blocked: false,
  cancelled_by_re_evaluation: false,
};

function isEnterpriseBooking(record: BookingRecord, tenantId: string) {
  return (
    record?.tenantId === tenantId &&
    identifier(record.bookingId) &&
    identifier(record.orderId) &&
    record.partnerId === null &&
    record.partnerProgramId === null &&
    record.partnerEntrySlug === null &&
    !record.partnerBookingDetails &&
    record.serviceBucket === "business_dispatch" &&
    record.businessDispatchSubtype === "enterprise_dispatch" &&
    BOOKING_STATUSES.includes(record.status) &&
    OWNED_ORDER_STATUSES.includes(record.orderStatus) &&
    Object.hasOwn(approvalStates, record.approvalState) &&
    typeof record.pickup?.address === "string" &&
    typeof record.dropoff?.address === "string" &&
    typeof record.passenger?.name === "string"
  );
}

async function readEnterpriseBooking(
  client: EnterpriseDispatchTenantClient,
  tenantId: string,
  bookingId: string,
  orderId?: string,
) {
  const record = await client.getBooking(bookingId);
  return isEnterpriseBooking(record, tenantId) &&
    record.bookingId === bookingId &&
    (orderId === undefined || record.orderId === orderId)
    ? record
    : null;
}

const upcomingStatuses: OwnedOrderStatus[] = [
  "created",
  "recording_pending",
  "ready_for_dispatch",
  "preassigned",
  "assigned",
  "driver_accepted",
  "enroute_pickup",
  "arrived_pickup",
  "redispatch_required",
  "delayed_queue",
];

function isActiveBooking(record: BookingRecord) {
  return record.status === "active" && approvalStates[record.approvalState];
}

function isUpcoming(record: BookingRecord, now: number) {
  return (
    isActiveBooking(record) &&
    upcomingStatuses.includes(record.orderStatus) &&
    Date.parse(record.reservationWindowStart) >= now
  );
}

const dashboardLimit = 5;
const homeLimit = 3;

export async function upcoming(
  client: EnterpriseDispatchTenantClient,
  tenantId: string,
) {
  const dashboard = await client.getDashboardSummary();
  if (dashboard.tenantId !== tenantId) throw new Error("Mismatched dashboard");
  // The dashboard's five summaries include partner orders of the same
  // subtype. Only render fields from a verified, still upcoming booking.
  const records = await Promise.all(
    dashboard.upcomingBookings.map(async (item) => {
      if (
        item.serviceProduct !== "enterprise_dispatch" ||
        !identifier(item.bookingId) ||
        !identifier(item.orderId) ||
        !upcomingStatuses.includes(item.status)
      )
        return null;
      try {
        return await readEnterpriseBooking(
          client,
          tenantId,
          item.bookingId,
          item.orderId,
        );
      } catch (error) {
        if ((error as { statusCode?: number } | null)?.statusCode === 404)
          return null;
        throw error;
      }
    }),
  );
  const now = Date.now();
  const eligible = records.filter(
    (record): record is BookingRecord =>
      record !== null && isUpcoming(record, now),
  );
  // A full dashboard may have crowded out valid later bookings. Never
  // reintroduce a row whose detail was missing or failed verification.
  if (records.length >= dashboardLimit && eligible.length < homeLimit) {
    const seen = new Set(
      dashboard.upcomingBookings.map((row) => row.bookingId),
    );
    for await (const record of enterpriseBookings(
      client,
      tenantId,
      upcomingStatuses,
      new Date(now).toISOString(),
    )) {
      if (seen.has(record.bookingId) || !isUpcoming(record, now)) continue;
      seen.add(record.bookingId);
      eligible.push(record);
    }
  }
  return eligible
    .sort(
      (a, b) =>
        Date.parse(a.reservationWindowStart) -
        Date.parse(b.reservationWindowStart),
    )
    .slice(0, homeLimit);
}

function isActiveTrip(record: BookingRecord) {
  return (
    isActiveBooking(record) && isEnterpriseActiveTripStatus(record.orderStatus)
  );
}

async function* enterpriseBookings(
  client: EnterpriseDispatchTenantClient,
  tenantId: string,
  orderStatus: OwnedOrderStatus[],
  dateFrom?: string,
) {
  for (let page = 1; ; page++) {
    const { items, pagination } = await client.queryBookings({
      bookingStatus: "active",
      orderStatus,
      ...(dateFrom ? { dateField: "reservationStart", dateFrom } : {}),
      serviceBucket: "business_dispatch",
      subtype: "enterprise_dispatch",
      page,
      pageSize: 100,
    });
    for (const record of items) {
      if (isEnterpriseBooking(record, tenantId)) yield record;
    }
    if (!items.length || !(page < pagination.totalPages)) return;
  }
}

// Trips already under way have no lower date bound.
export async function activeTrip(
  client: EnterpriseDispatchTenantClient,
  tenantId: string,
) {
  const now = Date.now();
  let nearest: BookingRecord | null = null;
  const statuses = OWNED_ORDER_STATUSES.filter(isEnterpriseActiveTripStatus);
  for await (const record of enterpriseBookings(client, tenantId, statuses)) {
    if (!isActiveTrip(record)) continue;
    if (record.orderStatus === "on_trip") return record;
    if (
      !nearest ||
      Math.abs(Date.parse(record.reservationWindowStart) - now) <
        Math.abs(Date.parse(nearest.reservationWindowStart) - now)
    )
      nearest = record;
  }
  return nearest;
}

export async function renderBookingStatus(
  screen: "submitted" | "booking" | "trip",
  query: BookingQuery,
) {
  const locale = await getServerLocale();
  const tr = (key: TranslationKey) => t(key, undefined, locale);
  const access = await getEmbedAccess();
  if (access.kind !== "handoff-ok")
    return <EmbedGate kind={access.kind} locale={locale} />;
  const { session, host } = access;
  const client = createEnterpriseDispatchSessionClient(session);
  let { bookingId, orderId } = query;
  let booking: BookingRecord | null = null;
  let message: TranslationKey = "submitted.status.missingId";
  try {
    if (screen === "trip" && bookingId === undefined) {
      const active = await activeTrip(client, session.tenantId);
      bookingId = active?.bookingId;
      orderId = active?.orderId;
      message = "trip.empty.title";
    }
    if (
      identifier(bookingId) &&
      (orderId === undefined || identifier(orderId))
    ) {
      const record = await readEnterpriseBooking(
        client,
        session.tenantId,
        bookingId,
        orderId,
      );
      if (!record) {
        message = "bookingLifecycle.detail.notFound.title";
      } else if (screen === "trip" && !isActiveTrip(record)) {
        message = "trip.empty.title";
      } else booking = record;
    }
  } catch (error) {
    const status = (error as { statusCode?: number } | null)?.statusCode;
    const reason = embedFailure(error);
    if (reason !== "degraded")
      return <EmbedGate kind={reason} locale={locale} />;
    message =
      status === 404
        ? "bookingLifecycle.detail.notFound.title"
        : "submitted.status.readUnavailable";
  }

  const detail = booking
    ? `/embed/booking/${encodeURIComponent(booking.bookingId)}`
    : "";
  const status = booking?.orderStatus;
  const showDeadline = screen === "booking" && booking?.status === "active";
  const received =
    screen === "submitted" &&
    booking &&
    booking.status === "active" &&
    approvalStates[booking.approvalState] &&
    status !== "cancelled" &&
    status !== "dispatch_failed" &&
    status !== "no_supply" &&
    status !== "dispatch_timeout";
  return (
    <EmbedFrame
      locale={locale}
      host={host}
      tenant={session.tenantName ?? session.tenantId}
    >
      {booking && status ? (
        <>
          <div data-booking-status={status}>
            <h1 style={{ fontSize: 21, margin: "4px 0 10px" }}>
              {tr(
                received
                  ? "submitted.title"
                  : screen === "trip"
                    ? "trip.title"
                    : "embed.readback",
              )}
            </h1>
            <EPill t={tc} tone={getEnterpriseOrderStatusTone(status)} dot>
              {tr(`status.order.${status}`)}
            </EPill>
            {screen === "trip" && (
              <p style={{ margin: "8px 0 0", fontSize: 14 }}>
                {tr("trip.etaUnavailable")} ·{" "}
                {tr("trip.driverContactUnavailable")}
              </p>
            )}
            {received && <p>{tr("submitted.banner.body")}</p>}
          </div>
          <ECard t={tc} title={tr("submitted.card.summary")}>
            <ERow
              t={tc}
              k={tr("submitted.summary.bookingId")}
              v={booking.bookingId}
              mono
            />
            <ERow
              t={tc}
              k={tr("submitted.summary.orderId")}
              v={booking.orderId}
              mono
            />
            <ERow
              t={tc}
              k={tr("detail.approval")}
              v={tr(`submitted.approval.${booking.approvalState}`)}
              strong
            />
            <ERow
              t={tc}
              k={tr("new.field.costCenter")}
              v={booking.costCenter || "—"}
            />
            <ERow
              t={tc}
              k={tr("new.field.passenger")}
              v={booking.passenger.name}
            />
            <ERow
              t={tc}
              k={tr("new.field.bookedBy")}
              v={booking.bookedBy?.name || "—"}
            />
            <ERow
              t={tc}
              k={tr("new.field.pickup")}
              v={booking.pickup.address}
            />
            <ERow
              t={tc}
              k={tr("new.field.dropoff")}
              v={booking.dropoff.address}
            />
            <ERow
              t={tc}
              k={tr("new.field.window")}
              v={formatEnterpriseBookingTime(booking.reservationWindowStart)}
              last={!showDeadline}
            />
            {showDeadline && (
              <ERow
                t={tc}
                k={tr("embed.cancellationDeadline")}
                v={
                  booking.cancelableUntil &&
                  isIso8601InstantWithTimezone(booking.cancelableUntil) ? (
                    <time dateTime={booking.cancelableUntil}>
                      {formatEnterpriseBookingTime(booking.cancelableUntil)}
                    </time>
                  ) : (
                    tr("embed.deadlineUnavailable")
                  )
                }
                last
              />
            )}
          </ECard>
          {screen === "trip" && (
            <ECard t={tc} title={tr("trip.contactSupport")}>
              {tr("embed.tripHelp")}
            </ECard>
          )}
          {screen !== "booking" && (
            <Link
              href={detail}
              style={entBtnStyle(tc, { variant: "primary", block: true })}
            >
              {tr("trip.detail")}
            </Link>
          )}
          {screen === "booking" && isActiveTrip(booking) && (
            <Link
              href={`/embed/trip?bookingId=${encodeURIComponent(booking.bookingId)}`}
              style={entBtnStyle(tc, { variant: "primary", block: true })}
            >
              {tr("home.activeTrip.cta")}
            </Link>
          )}
        </>
      ) : (
        <ECard t={tc} accent={tc.warn}>
          <h1 style={{ fontSize: 20 }}>
            {tr(
              message === "trip.empty.title"
                ? message
                : "submitted.status.unconfirmed",
            )}
          </h1>
          <p role="status">
            {tr(message === "trip.empty.title" ? "trip.empty.body" : message)}
          </p>
        </ECard>
      )}
      {/* A full document read avoids reusing router-cached order state. */}
      <form method="get">
        {identifier(bookingId) && (
          <input type="hidden" name="bookingId" value={bookingId} />
        )}
        {identifier(orderId) && (
          <input type="hidden" name="orderId" value={orderId} />
        )}
        <button style={entBtnStyle(tc, { block: true })} type="submit">
          {tr("submitted.refresh")}
        </button>
      </form>
      <Link
        href="/embed/home"
        style={entBtnStyle(tc, { variant: "ghost", block: true })}
      >
        {tr("home.cta.backHome")}
      </Link>
    </EmbedFrame>
  );
}
