import { notFound, redirect } from "next/navigation";
import {
  PartnerAuthorityError,
  cancelPartnerBooking,
  createPartnerIngressHandoff,
  createPartnerSessionFromIngressHandoff,
  getPartnerRouteContext,
} from "@/lib/api-client";
import {
  loadPartnerBookingRecord,
  partnerReadValue,
  type PartnerReadSearch,
} from "@/lib/partner-booking-read-model";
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
  const issuerSession = partnerReadValue(query.issuerSession);
  const cancelError = partnerReadValue(query.cancelError);

  async function cancelBooking(formData: FormData) {
    "use server";
    const bookingId = String(formData.get("bookingId") ?? "").trim();
    const nextQuery = new URLSearchParams();
    if (partnerUserRef) nextQuery.set("partnerUserRef", partnerUserRef);
    if (bookingId) nextQuery.set("bookingId", bookingId);
    const selfHref =
      "/" + encodeURIComponent(tenantSlug) + "/receipt?" + nextQuery;
    try {
      if (!bookingId || !partnerUserRef) {
        throw new PartnerAuthorityError(
          400,
          "PARTNER_BOOKING_CANCEL_REFERENCE_REQUIRED",
          "A booking reference and the original partner ingress identity are required.",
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
      const handoff = await createPartnerIngressHandoff({
        entrySlug: entry.entrySlug,
        partnerUserRef,
        ...(issuerSession ? { issuerSession } : {}),
      });
      const session = createPartnerSessionFromIngressHandoff(handoff, entry);
      await cancelPartnerBooking(
        session,
        bookingId,
        { reason: "partner_requested_cancel" },
        `partner-cancel:${entry.entrySlug}:${bookingId}:${partnerUserRef}`,
      );
    } catch {
      redirect(selfHref + "&cancelError=1");
    }
    redirect(selfHref);
  }

  try {
    const record = await loadPartnerBookingRecord(tenantSlug, query, true);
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
              record.booking.businessDispatchSubtype ===
              "travel_agency_transfer"
            }
          />
        ) : null}
      </>
    );
  } catch (error) {
    if (error instanceof PartnerAuthorityError) {
      if (error.code === "PARTNER_ENTRY_NOT_FOUND") notFound();
      if (error.code === "PARTNER_ENTRY_INACTIVE")
        redirect("/" + encodeURIComponent(tenantSlug) + "/inactive");
      return <PartnerBookingReadError locale={locale} code={error.code} />;
    }
    throw error;
  }
}
