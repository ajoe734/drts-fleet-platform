import Link from "next/link";
import { EmbedFrame, EmbedGate } from "@/components/ent-embed-screens";
import { ECard, entBtnStyle } from "@/components/ent-kit";
import {
  createEnterpriseDispatchSessionClient,
  formatEnterpriseBookingTime,
} from "@/lib/api-client";
import { enterpriseThemeCompact as tc } from "@/lib/enterprise-theme";
import { getServerLocale } from "@/lib/server-locale";
import { t, type TranslationKey } from "@/lib/translations";
import { embedFailure, getEmbedAccess } from "../access.server";
import { activeTrip, upcoming } from "../booking-status";

export default async function EmbedHomePage() {
  const locale = await getServerLocale();
  const access = await getEmbedAccess();
  if (access.kind !== "handoff-ok")
    return <EmbedGate locale={locale} kind={access.kind} />;
  const { session, host } = access;
  const tr = (key: TranslationKey) => t(key, undefined, locale);
  const client = createEnterpriseDispatchSessionClient(session);
  let bookings, active;
  try {
    bookings = await upcoming(client, session.tenantId);
    active = await activeTrip(client, session.tenantId);
  } catch (error) {
    return <EmbedGate locale={locale} kind={embedFailure(error)} />;
  }
  return (
    <EmbedFrame
      locale={locale}
      host={host}
      tenant={session.tenantName ?? session.tenantId}
    >
      <h1 style={{ fontSize: 20, margin: "4px 0" }}>
        {session.displayName ??
          session.actorId ??
          session.tenantName ??
          session.tenantId}
      </h1>
      {access.canBook ? (
        <Link
          href="/embed/new"
          style={entBtnStyle(tc, { variant: "primary", block: true })}
        >
          {tr("home.cta.create")}
        </Link>
      ) : (
        <p>{tr("embed.readOnly")}</p>
      )}
      {active && (
        <Link
          href={`/embed/trip?bookingId=${encodeURIComponent(active.bookingId)}`}
          style={entBtnStyle(tc, { block: true })}
        >
          {tr("home.activeTrip.cta")}
        </Link>
      )}
      <ECard t={tc} title={tr("home.upcoming.title")}>
        {!bookings.length ? (
          <p>{tr("home.upcoming.empty")}</p>
        ) : (
          bookings.slice(0, 3).map((item) => (
            <Link
              key={item.bookingId}
              href={`/embed/booking/${encodeURIComponent(item.bookingId)}`}
              style={{
                display: "grid",
                gap: 6,
                padding: "12px 0",
                borderTop: "1px solid " + tc.lineSoft,
                textDecoration: "none",
              }}
            >
              <strong>
                {item.pickup.address} → {item.dropoff.address}
              </strong>
              <span style={{ fontSize: 13, color: tc.ink2 }}>
                {formatEnterpriseBookingTime(item.reservationWindowStart)} ·{" "}
                {tr(`status.order.${item.orderStatus}`)}
              </span>
            </Link>
          ))
        )}
      </ECard>
      <Link href="/" style={entBtnStyle(tc, { variant: "ghost", block: true })}>
        {tr("embed.fallbackToWeb.action.primary")}
      </Link>
    </EmbedFrame>
  );
}
