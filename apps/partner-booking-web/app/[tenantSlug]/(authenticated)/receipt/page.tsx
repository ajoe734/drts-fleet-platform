import { notFound, redirect } from "next/navigation";
import {
  PartnerAuthorityError,
  cancelPartnerBooking,
  createPartnerSessionFromAccessToken,
  getPartnerRouteContext,
} from "@/lib/api-client";
import {
  clearRejectedEmbedSessionCookie,
  loadPartnerEmbedBookingRecord,
  partnerReadValue,
  writeEmbedSessionCookie,
  type PartnerReadSearch,
} from "../_lib/partner-embed-session";
import {
  PartnerBookingRecord,
  PartnerBookingReadError,
} from "@/components/partner-booking-record";
import { PartnerPaymentReceipt } from "@/components/partner-payment-receipt";
import { getServerLocale } from "@/lib/server-locale";

type PageProps = {
  params: Promise<{ tenantSlug: string }>;
  searchParams?: Promise<PartnerReadSearch>;
};

export default async function PartnerReceiptPage({
  params,
  searchParams,
}: PageProps) {
  const { tenantSlug } = await params;
  const query = (await searchParams) ?? {};
  const locale = await getServerLocale();
  const partnerUserRef = partnerReadValue(query.partnerUserRef);
  const cancelError = partnerReadValue(query.cancelError);

  let record: Awaited<ReturnType<typeof loadPartnerEmbedBookingRecord>>;
  try {
    record = await loadPartnerEmbedBookingRecord(tenantSlug, query, true);
  } catch (error) {
    if (error instanceof PartnerAuthorityError) {
      if (error.code === "PARTNER_ENTRY_NOT_FOUND") notFound();
      if (error.code === "PARTNER_ENTRY_INACTIVE")
        redirect("/" + encodeURIComponent(tenantSlug) + "/inactive");
      return <PartnerBookingReadError locale={locale} code={error.code} />;
    }
    throw error;
  }

  // Captured by the server action below instead of re-minting a handoff
  // from (and re-burning) the single-use bank-issuer-signed issuerSession
  // the read above may have just consumed -- see partner-embed-session.ts.
  const sessionToken = record.sessionToken;

  async function cancelBooking(formData: FormData) {
    "use server";
    const bookingId = String(formData.get("bookingId") ?? "").trim();
    const nextQuery = new URLSearchParams();
    if (partnerUserRef) nextQuery.set("partnerUserRef", partnerUserRef);
    if (bookingId) nextQuery.set("bookingId", bookingId);
    const selfHref =
      "/" + encodeURIComponent(tenantSlug) + "/receipt?" + nextQuery;
    try {
      if (!bookingId) {
        throw new PartnerAuthorityError(
          400,
          "PARTNER_BOOKING_CANCEL_REFERENCE_REQUIRED",
          "A booking reference is required.",
        );
      }
      const { entry } = await getPartnerRouteContext(tenantSlug);
      if (!entry || entry.status !== "active" || !entry.activeFlag) {
        throw new PartnerAuthorityError(
          409,
          "PARTNER_ENTRY_INACTIVE",
          "Partner entry is unavailable.",
        );
      }
      const session = createPartnerSessionFromAccessToken(sessionToken, entry);
      try {
        await cancelPartnerBooking(
          session,
          bookingId,
          { reason: "partner_requested_cancel" },
          `partner-cancel:${entry.entrySlug}:${bookingId}:${partnerUserRef ?? ""}`,
        );
      } catch (error) {
        // Keep a valid session for the error reload after a business
        // rejection, but never renew an expired or unauthorized token.
        if (error instanceof PartnerAuthorityError) {
          if (error.status === 401) {
            await clearRejectedEmbedSessionCookie(
              entry.entrySlug,
              sessionToken,
            );
          } else if (error.status !== 403) {
            await writeEmbedSessionCookie(entry.entrySlug, sessionToken);
          }
        }
        throw error;
      }
      await writeEmbedSessionCookie(entry.entrySlug, sessionToken);
    } catch {
      redirect(selfHref + "&cancelError=1");
    }
    redirect(selfHref);
  }

  return (
    <>
      <PartnerBookingRecord
        booking={record.booking}
        principal={record.principal}
        order={record.order}
        entrySlug={record.entry.entrySlug}
        partnerUserRef={record.partnerUserRef}
        locale={locale}
        screen="receipt"
        cancelAction={cancelBooking}
        cancelError={cancelError}
      />
      {record.receipt ? (
        <PartnerPaymentReceipt
          receipt={record.receipt}
          locale={locale}
          tourIncluded={
            record.booking.businessDispatchSubtype === "travel_agency_transfer"
          }
        />
      ) : null}
    </>
  );
}
