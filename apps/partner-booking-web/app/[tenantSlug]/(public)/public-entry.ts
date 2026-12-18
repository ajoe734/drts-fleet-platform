import { notFound, redirect } from "next/navigation";
import {
  getPartnerRouteContext,
  PartnerAuthorityError,
  type PartnerRouteContext,
} from "@/lib/api-client";

export function isMissingPublicEntry(error: unknown) {
  return (
    error instanceof PartnerAuthorityError &&
    (error.code === "PARTNER_ENTRY_NOT_FOUND" ||
      error.code === "PARTNER_ENTRY_REVOKED" ||
      (error.status === 404 && error.code === "NOT_FOUND"))
  );
}

// Brand templates supply colors, but also contain example issuer and card data.
// Only use the matching, active registry entry for public text and contacts.
export function publicBookingDetails(
  tenantSlug: string,
  entry: PartnerRouteContext["entry"],
) {
  if (
    !entry ||
    entry.entrySlug !== tenantSlug ||
    entry.status !== "active" ||
    !entry.activeFlag
  ) {
    return null;
  }
  const branding = entry.brandingMetadata;
  const displayName = branding?.displayName.trim() || entry.displayName.trim();
  if (!displayName) return null;

  return {
    displayName,
    tenantPath: `/${encodeURIComponent(tenantSlug)}`,
    programCode: entry.programCode?.trim() || null,
    supportEmail: branding?.supportEmail?.trim() || null,
    supportPhone: branding?.supportPhone?.trim() || null,
  };
}

export async function loadPublicBookingEntry(tenantSlug: string) {
  const inactivePath = `/${encodeURIComponent(tenantSlug)}/inactive`;
  const { entry } = await getPartnerRouteContext(tenantSlug, {
    allowAuthorityOutage: true,
  }).catch((error: unknown) => {
    if (isMissingPublicEntry(error)) notFound();
    if (
      error instanceof PartnerAuthorityError &&
      error.code === "PARTNER_ENTRY_INACTIVE"
    ) {
      redirect(inactivePath);
    }
    throw error;
  });
  if (
    entry?.entrySlug === tenantSlug &&
    (entry.status !== "active" || !entry.activeFlag)
  ) {
    redirect(inactivePath);
  }
  return publicBookingDetails(tenantSlug, entry);
}
