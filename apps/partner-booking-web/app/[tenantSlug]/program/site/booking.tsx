import { PartnerBookingForm } from "@/components/partner-booking-form";
import {
  getPartnerEligibility,
  resolvePartnerBrand,
  verifyPartnerEligibility,
} from "@/lib/api-client";
import {
  createDefaultPartnerBookingDraft,
  type PartnerAirportMapRequest,
  type PartnerBookingActionResult,
  type PartnerBookingSubmission,
} from "@/lib/partner-booking-form";
import {
  readPartnerAirportMap,
  submitPartnerProgramBooking,
} from "@/lib/submit-partner-booking";
import { t, type Locale } from "@/lib/translations";
import { resumeSiteSession, siteDecision, type SiteContext } from "./authority";

// The action that verified eligibility creates the booking form. Its inline
// Server Actions capture the decision and subject, never a browser-provided ID.
export async function prepareBooking(
  context: SiteContext,
  locale: Locale,
  value: string,
) {
  const session = await resumeSiteSession(context);
  if (!session) return { status: "failed" } as const;
  const entry = session.partnerEntry;
  const { entrySlug, eligibilityMode, businessDispatchSubtype, programCode } =
    entry;
  let verificationId: string | null = null;
  let cardProgram: string | null = null;
  if (eligibilityMode !== "none") {
    const code = value.trim();
    if (
      !code ||
      (eligibilityMode === "bank_card_inline" && !/^\d{4}$/.test(code))
    )
      return { status: "failed" } as const;
    const record = await verifyPartnerEligibility(
      session,
      eligibilityMode === "bank_card_inline"
        ? { cardLast4: code }
        : { referenceToken: code },
    );
    const status = siteDecision(entry, record);
    if (status !== "eligible") return { status } as const;
    verificationId = record.eligibilityVerificationId;
    if (businessDispatchSubtype === "credit_card_airport_transfer")
      cardProgram = record.cardProgramCode;
  }

  async function submitBooking(
    submission: PartnerBookingSubmission,
  ): Promise<PartnerBookingActionResult> {
    "use server";
    const reject = (errorCode: string): PartnerBookingActionResult => ({
      ok: false,
      errorCode,
      errorMessage: t("eligibility.verify.failed", undefined, locale),
    });
    const current = await resumeSiteSession(context);
    if (!current) return reject("PARTNER_SESSION_UNAVAILABLE");
    if (
      submission.eligibilityVerificationId !== undefined &&
      submission.eligibilityVerificationId !== verificationId
    )
      return reject("ELIGIBILITY_VERIFICATION_MISMATCH");
    if (verificationId) {
      const latest = await getPartnerEligibility(current, verificationId).catch(
        () => null,
      );
      if (
        !latest ||
        latest.eligibilityVerificationId !== verificationId ||
        siteDecision(current.partnerEntry, latest) !== "eligible" ||
        (cardProgram &&
          (latest.cardProgramCode !== cardProgram ||
            submission.draft.cardTier !== cardProgram))
      )
        return reject("ELIGIBILITY_NOT_APPROVED");
    }
    return submitPartnerProgramBooking({
      tenantSlug: context.slug,
      partnerUserRef: null,
      referenceToken: null,
      siteSession: current,
      eligibilityVerificationId: verificationId,
      submission,
      locale,
    });
  }

  async function readMap(request: PartnerAirportMapRequest) {
    "use server";
    const current = await resumeSiteSession(context);
    if (!current)
      return { ok: false, errorCode: "PARTNER_SESSION_UNAVAILABLE" } as const;
    return readPartnerAirportMap({
      tenantSlug: context.slug,
      partnerUserRef: null,
      siteSession: current,
      request,
      locale,
    });
  }

  const draft = createDefaultPartnerBookingDraft();
  draft.cardTier = cardProgram ?? "";
  for (const key of [
    "reservationWindowStart",
    "reservationWindowEnd",
    "replacementStart",
    "replacementEnd",
  ] as const)
    draft[key] = new Date(draft[key]).toISOString();

  return {
    status: "ready",
    form: (
      <PartnerBookingForm
        brand={resolvePartnerBrand(entry)}
        entry={{
          entrySlug,
          eligibilityMode,
          businessDispatchSubtype,
          programCode,
        }}
        eligibilityVerificationId={verificationId}
        initialDraft={draft}
        submitBookingAction={submitBooking}
        {...(businessDispatchSubtype === "credit_card_airport_transfer"
          ? { readMapAction: readMap }
          : {})}
      />
    ),
  } as const;
}
