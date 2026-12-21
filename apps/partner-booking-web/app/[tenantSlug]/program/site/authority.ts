import type {
  PartnerChannelEntryRecord,
  PartnerEligibilityVerificationRecord,
} from "@drts/contracts";
import {
  createPartnerIngressHandoff,
  getPublicPartnerEntry,
  resolvePartnerSiteSession,
} from "@/lib/api-client";
import {
  readEmbedSessionCookie,
  writeEmbedSessionCookie,
} from "../../(authenticated)/_lib/partner-embed-session-cookie";
import { publicBookingDetails } from "../../(public)/public-entry";

type Entry = PartnerChannelEntryRecord;

export function programKind(entry: Entry) {
  switch (entry.businessDispatchSubtype) {
    case "credit_card_airport_transfer":
      return "card";
    case "insurance_replacement_vehicle":
      return "insurance";
    case "travel_agency_transfer":
      return "travel";
    default:
      return null;
  }
}

export function siteEnabled(entry: Entry) {
  const kind = programKind(entry);
  if (
    !kind ||
    entry.status !== "active" ||
    !entry.activeFlag ||
    entry.revokedAt ||
    !entry.tenantId.trim() ||
    !entry.partnerId.trim() ||
    !entry.programId.trim() ||
    entry.authMode !== "partner_api_key"
  )
    return false;

  const mode = entry.eligibilityMode;
  // The registry deliberately returns no contract for eligibilityMode=none.
  if (mode === "none") return kind !== "card" && !entry.eligibilityContract;
  const contract = entry.eligibilityContract;
  return !!(
    contract?.contractId?.trim() &&
    contract.adapterCode?.trim() &&
    contract.adapterVersion?.trim() &&
    contract.eligibilityMode === mode &&
    ((mode === "reference_required" &&
      contract.adapterKind === "issuer_reference_lookup") ||
      (kind === "card" &&
        mode === "bank_card_inline" &&
        contract.adapterKind === "issuer_card_lookup"))
  );
}

export async function loadSiteEntry(slug: string) {
  // Recheck the registry on actions, even during the shell's branding cache TTL.
  const entry = await getPublicPartnerEntry(slug).catch(() => null);
  return entry && publicBookingDetails(slug, entry) ? entry : null;
}

export function siteScope(entry: Entry) {
  const {
    tenantId,
    partnerId,
    programId,
    entrySlug,
    businessDispatchSubtype,
    programCode,
    eligibilityMode,
    eligibilityContract,
  } = entry;
  return JSON.stringify([
    tenantId,
    partnerId,
    programId,
    entrySlug,
    businessDispatchSubtype,
    programCode,
    eligibilityMode,
    eligibilityContract?.contractId,
    eligibilityContract?.adapterCode,
    eligibilityContract?.adapterVersion,
  ]);
}

export async function exchangeSiteIngress(
  slug: string,
  scope: string,
  issuerSession: string,
) {
  const entry = await loadSiteEntry(slug);
  if (
    !issuerSession.trim() ||
    !entry ||
    !siteEnabled(entry) ||
    siteScope(entry) !== scope
  )
    return false;
  // Only the API can consume and verify the issuer's single-use assertion.
  const handoff = await createPartnerIngressHandoff({
    entrySlug: slug,
    issuerSession,
    partnerUserRef: "",
  });
  const { identity } = handoff;
  if (
    !handoff.accessToken?.trim() ||
    handoff.tokenType !== "Bearer" ||
    handoff.partnerEntrySlug !== slug ||
    identity.partnerEntrySlug !== slug ||
    identity.realm !== "partner" ||
    identity.actorType !== "referral_passenger" ||
    !identity.actorId ||
    identity.actorId !== handoff.drtsPassengerId ||
    identity.tenantId !== entry.tenantId ||
    identity.partnerId !== entry.partnerId ||
    identity.partnerProgramId !== entry.programId
  )
    return false;
  await writeEmbedSessionCookie(slug, handoff.accessToken);
  return (await readEmbedSessionCookie(slug)) === handoff.accessToken;
}

export async function currentSiteSession(entry: Entry) {
  const token = await readEmbedSessionCookie(entry.entrySlug);
  return token && siteEnabled(entry)
    ? resolvePartnerSiteSession(token, entry)
    : null;
}

// Only these server-derived values are captured by the form's Server Actions.
// Re-read the cookie on each invocation so switching accounts invalidates old forms.
export type SiteContext = { slug: string; scope: string; actorId: string };

export async function resumeSiteSession(context: SiteContext) {
  const entry = await loadSiteEntry(context.slug);
  if (!entry || siteScope(entry) !== context.scope) return null;
  const session = await currentSiteSession(entry);
  return session?.identity.actorId === context.actorId ? session : null;
}

export function siteDecision(
  entry: Entry,
  record: PartnerEligibilityVerificationRecord,
) {
  if (
    !record.eligibilityVerificationId?.trim() ||
    record.tenantId !== entry.tenantId ||
    record.partnerId !== entry.partnerId ||
    record.partnerEntrySlug !== entry.entrySlug ||
    record.partnerProgramId !== entry.programId ||
    record.partnerProgramCode !== entry.programCode ||
    record.businessDispatchSubtype !== entry.businessDispatchSubtype ||
    (record.expiresAt !== null && !(Date.parse(record.expiresAt) > Date.now()))
  )
    return "failed";
  if (record.verificationStatus === "ineligible") return "ineligible";
  const contract = entry.eligibilityContract;
  if (
    record.verificationStatus !== "eligible" ||
    record.manualFallback?.required !== false ||
    (record.decisionSource !== "ops_manual_review" &&
      record.decisionSource !==
        (entry.eligibilityMode === "bank_card_inline"
          ? "issuer_realtime"
          : "issuer_reference_lookup")) ||
    !contract ||
    record.contractSnapshot?.contractId !== contract.contractId ||
    record.adapterCode !== contract.adapterCode ||
    record.adapterVersion !== contract.adapterVersion ||
    !record.issuerAuthorizationRef?.trim() ||
    (programKind(entry) === "card" &&
      (!record.cardProgramCode?.trim() || !record.benefitReference?.trim()))
  )
    return "manual_review";
  return "eligible";
}
