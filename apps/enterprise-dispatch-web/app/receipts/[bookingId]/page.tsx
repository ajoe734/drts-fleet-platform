import { ApiClientError } from "@drts/api-client";
import type { BookingRecord } from "@drts/contracts";
import { cookies } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  EBanner,
  EBtnContent,
  ECard,
  EIcon,
  ERow,
  entBtnStyle,
} from "@/components/ent-kit";
import { EntPageHead } from "@/components/enterprise-shell";
import { EnterpriseGatePage } from "@/components/enterprise-state-page";
import {
  createEnterpriseDispatchSessionClient,
  ENTERPRISE_DISPATCH_CANCELLATION_REASON,
  formatEnterpriseBookingTime,
  type EnterpriseBookingReceipt,
} from "@/lib/api-client";
import { formatEnterpriseMoney } from "@/lib/enterprise-booking-draft";
import {
  ENTERPRISE_TENANT_SESSION_COOKIE,
  verifyEnterpriseTenantSession,
} from "@/lib/enterprise-session.server";
import { enterpriseTheme as t } from "@/lib/enterprise-theme";
import { getServerLocale } from "@/lib/server-locale";
import { type TranslationKey, t as translate } from "@/lib/translations";

export default async function ReceiptPage({
  params,
}: {
  params: Promise<{ bookingId: string }>;
}) {
  const { bookingId } = await params;
  const locale = await getServerLocale();
  const tr = (key: TranslationKey, params2?: Record<string, string | number>) =>
    translate(key, params2, locale);
  const cookieStore = await cookies();
  const { session, status } = await verifyEnterpriseTenantSession(
    cookieStore.get(ENTERPRISE_TENANT_SESSION_COOKIE)?.value,
  );
  if (!session) {
    if (status === 403) {
      return <EnterpriseGatePage kind="suspended" />;
    }
    return (
      <EnterpriseGatePage
        kind={status === 503 ? "degraded" : "auth-required"}
      />
    );
  }

  const client = createEnterpriseDispatchSessionClient(session);
  let booking: BookingRecord;
  try {
    booking = await client.getBooking(bookingId);
  } catch (error) {
    if (error instanceof ApiClientError) {
      if (error.statusCode === 401) {
        return <EnterpriseGatePage kind="auth-required" />;
      }
      if (error.statusCode === 403 || error.statusCode === 404) {
        notFound();
      }
    }
    return <EnterpriseGatePage kind="degraded" />;
  }
  if (
    !booking ||
    booking.bookingId !== bookingId ||
    booking.tenantId !== session.tenantId
  ) {
    notFound();
  }

  const completed = booking.status === "completed";
  let tripOutcome: TranslationKey = "receipt.incomplete";
  let unavailableExplanation: TranslationKey = "receipt.unavailable.incomplete";
  if (completed) {
    tripOutcome = "receipt.completed";
    unavailableExplanation = "receipt.banner.body";
  } else if (booking.status === "cancelled") {
    tripOutcome = "status.order.cancelled";
    unavailableExplanation = "receipt.unavailable.cancelled";
    if (booking.approvalState === "rejected") {
      unavailableExplanation = "receipt.unavailable.approvalRejected";
    } else if (booking.orderId) {
      const order = await client.getOrder(booking.orderId).catch(() => null);
      if (
        order?.tenantId === session.tenantId &&
        order.bookingId === bookingId &&
        order.orderId === booking.orderId &&
        order.status === "cancelled"
      ) {
        switch (order.cancelReason) {
          case ENTERPRISE_DISPATCH_CANCELLATION_REASON:
            unavailableExplanation =
              "receipt.unavailable.enterpriseDispatchCancelled";
            break;
          case "no_supply_cancelled":
            unavailableExplanation = "receipt.unavailable.noSupplyCancelled";
            break;
          case "booking_approval_rejected":
            unavailableExplanation = "receipt.unavailable.approvalRejected";
            break;
        }
      }
    }
  } else if (booking.orderStatus === "proof_pending") {
    tripOutcome = "receipt.proofPending";
    unavailableExplanation = "receipt.unavailable.proofPending";
  } else if (booking.orderStatus) {
    tripOutcome = `status.order.${booking.orderStatus}`;
  }

  let receipt: EnterpriseBookingReceipt | null = null;
  if (completed) {
    try {
      const record = await client.getBookingReceipt(bookingId);
      if (
        record?.bookingId === bookingId &&
        record.orderId === booking.orderId &&
        record.tenantId === session.tenantId
      ) {
        receipt = record;
      }
    } catch (error) {
      if (error instanceof ApiClientError && error.statusCode === 401) {
        return <EnterpriseGatePage kind="auth-required" />;
      }
      if (
        !(error instanceof ApiClientError) ||
        ![403, 404, 409].includes(error.statusCode)
      ) {
        unavailableExplanation = "receipt.readUnavailable";
      }
    }
  }

  return (
    <>
      <EntPageHead
        back={
          <Link href={`/bookings/${encodeURIComponent(booking.bookingId)}`}>
            {tr("receipt.back")}
          </Link>
        }
        title={tr("receipt.title", { id: booking.bookingId })}
        sub={tr("receipt.subtitle")}
      />
      <div style={{ maxWidth: 600, margin: "0 auto" }}>
        <ECard t={t} accent={completed ? t.success : t.muted}>
          <div style={{ textAlign: "center", padding: "8px 0 6px" }}>
            <div
              style={{
                width: 60,
                height: 60,
                borderRadius: 30,
                margin: "0 auto 14px",
                background: completed ? t.successBg : t.surfaceLo,
                color: completed ? t.success : t.muted,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <EIcon
                name={completed ? "check" : "info"}
                size={28}
                stroke={2.4}
              />
            </div>
            <h2 style={{ fontSize: 19, fontWeight: 800, margin: "0 0 4px" }}>
              {tr(tripOutcome)}
            </h2>
          </div>
          <div
            style={{
              marginTop: 16,
              background: t.surfaceLo,
              border: "1px solid " + t.line,
              borderRadius: 12,
              padding: "4px 16px",
            }}
          >
            <ERow
              t={t}
              k={tr("receipt.passenger")}
              v={booking.passenger.name}
            />
            <ERow
              t={t}
              k={tr("detail.bookedBy")}
              v={booking.bookedBy?.name || "—"}
            />
            <ERow
              t={t}
              k={tr("receipt.route")}
              v={`${booking.pickup.address} → ${booking.dropoff.address}`}
            />
            <ERow
              t={t}
              k={tr(receipt ? "receipt.completedAt" : "detail.time")}
              v={formatEnterpriseBookingTime(
                receipt?.completedAt ?? booking.reservationWindowStart,
              )}
              mono
            />
            <ERow
              t={t}
              k={tr("receipt.costCenter")}
              v={booking.costCenter || "—"}
              mono
              last={!receipt}
            />
            {receipt && (
              <ERow
                t={t}
                k={tr("receipt.fare")}
                v={formatEnterpriseMoney(receipt.actualFare, locale)}
                mono
                last
              />
            )}
          </div>
          {receipt ? (
            <p style={{ color: t.muted, fontSize: 13 }}>
              {tr("receipt.expenseNote")}
            </p>
          ) : (
            <EBanner
              t={t}
              tone="info"
              icon="building"
              style={{ marginTop: 14 }}
              title={tr("receipt.banner.title")}
              body={tr(unavailableExplanation)}
            />
          )}
          <div style={{ marginTop: 16, display: "flex", gap: 10 }}>
            {receipt && (
              <a
                href={`/receipts/${encodeURIComponent(bookingId)}/download`}
                style={entBtnStyle(t, { variant: "primary", block: true })}
              >
                <EBtnContent>{tr("receipt.download")}</EBtnContent>
              </a>
            )}
            <Link
              href="/bookings"
              style={entBtnStyle(t, { variant: "default", block: true })}
            >
              <EBtnContent iconR="arrow">
                {tr("receipt.backHistory")}
              </EBtnContent>
            </Link>
          </div>
        </ECard>
      </div>
    </>
  );
}
