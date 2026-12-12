import {
  createPartnerIngressHandoff,
  createPartnerSessionFromAccessToken,
  createPartnerSessionFromIngressHandoff,
  getPartnerConfirmation,
  getPartnerPrincipalReadback,
  getPartnerReceipt,
  getPartnerRouteContext,
  getPartnerTrip,
  PartnerAuthorityError,
  type PartnerRouteContext,
  type PartnerSessionRecord,
} from "@/lib/api-client";
import {
  partnerReadValue,
  type PartnerReadSearch,
} from "@/lib/partner-booking-read-model";
import {
  readEmbedSessionCookie,
  writeEmbedSessionCookie,
} from "./partner-embed-session-cookie";

export { partnerReadValue, type PartnerReadSearch };

async function resolvePartnerEmbedSession(
  entrySlug: string,
  partnerUserRef: string | null,
  issuerSession: string | null,
): Promise<{ context: PartnerRouteContext; session: PartnerSessionRecord }> {
  const context = await getPartnerRouteContext(entrySlug);
  const entry = context.entry;
  if (!entry || entry.status !== "active" || !entry.activeFlag) {
    throw new PartnerAuthorityError(
      409,
      "PARTNER_ENTRY_INACTIVE",
      "Partner entry is unavailable.",
    );
  }
  // A fresh signed ingress is authoritative for account switching and
  // recovery from an expired/revoked cookie. Reuse the cookie only on
  // subsequent navigation without issuerSession; never fall back to it
  // when the API rejects a newly supplied signature.
  const cookieToken = await readEmbedSessionCookie(entrySlug);
  if (cookieToken && !issuerSession) {
    return {
      context,
      session: createPartnerSessionFromAccessToken(cookieToken, entry),
    };
  }
  if (!partnerUserRef && !issuerSession) {
    throw new PartnerAuthorityError(
      400,
      "PARTNER_USER_REF_REQUIRED",
      "The original partner ingress identity is required.",
    );
  }
  const handoff = await createPartnerIngressHandoff({
    entrySlug: entry.entrySlug,
    partnerUserRef: partnerUserRef ?? "",
    ...(issuerSession ? { issuerSession } : {}),
  });
  return {
    context,
    session: createPartnerSessionFromIngressHandoff(handoff, entry),
  };
}

/** Same read/validation shape as lib/partner-booking-read-model.ts's
 * loadPartnerBookingRecord, extended to resolve its session from either the
 * fresh single-use issuerSession, or the HttpOnly embed-session cookie
 * on navigation without a new signed ingress, and to hand the resulting accessToken back so a "use
 * server" cancel action on the same page can reuse it (and persist it to
 * the cookie) instead of minting its own handoff. */
export async function loadPartnerEmbedBookingRecord(
  entrySlug: string,
  query: PartnerReadSearch,
  includeReceipt = false,
) {
  const partnerUserRef = partnerReadValue(query.partnerUserRef);
  const issuerSession = partnerReadValue(query.issuerSession);
  const bookingId = partnerReadValue(query.bookingId);
  const orderId = partnerReadValue(query.orderId);
  if (!bookingId && !orderId)
    throw new PartnerAuthorityError(
      400,
      "PARTNER_BOOKING_REFERENCE_REQUIRED",
      "A booking or order reference is required.",
    );
  const { context, session } = await resolvePartnerEmbedSession(
    entrySlug,
    partnerUserRef,
    issuerSession,
  );
  let order =
    orderId && !bookingId ? await getPartnerTrip(session, orderId) : null;
  const actualBookingId = bookingId ?? order?.bookingId;
  if (!actualBookingId)
    throw new PartnerAuthorityError(
      404,
      "BOOKING_NOT_FOUND",
      "Booking was not found.",
    );
  const booking = await getPartnerConfirmation(session, actualBookingId);
  order = order ?? (await getPartnerTrip(session, booking.orderId));
  if (
    booking.bookingId !== actualBookingId ||
    order.orderId !== booking.orderId ||
    order.bookingId !== booking.bookingId ||
    (order.progress && order.progress.orderId !== order.orderId) ||
    (orderId && orderId !== order.orderId)
  )
    throw new PartnerAuthorityError(
      409,
      "PARTNER_BOOKING_READBACK_MISMATCH",
      "Booking and order references do not match.",
    );
  const receipt = includeReceipt
    ? await getPartnerReceipt(session, order.orderId)
    : null;
  if (
    includeReceipt &&
    (!receipt ||
      receipt.orderId !== order.orderId ||
      receipt.bookingId !== booking.bookingId)
  )
    throw new PartnerAuthorityError(
      409,
      "PARTNER_BOOKING_READBACK_MISMATCH",
      "Receipt, booking and order references do not match.",
    );
  const principal = await getPartnerPrincipalReadback(session);
  return {
    entry: context.entry!,
    brand: context.brand,
    booking,
    order,
    receipt,
    principal,
    partnerUserRef: partnerUserRef ?? "",
    // Session/key never leaves this server helper except as this opaque
    // Bearer accessToken, which a same-page cancel action may reuse and
    // persist via writeEmbedSessionCookie -- never via a query string/href.
    sessionToken: session.accessToken,
  };
}

export { clearRejectedEmbedSessionCookie } from "./partner-embed-session-cookie";
export { writeEmbedSessionCookie };
