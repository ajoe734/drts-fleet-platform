import { notFound, redirect } from "next/navigation";
import {
  getPartnerRouteContext,
  PartnerAuthorityError,
} from "@/lib/api-client";

export async function loadPublicBookingEntry(tenantSlug: string) {
  const tenantPath = `/${encodeURIComponent(tenantSlug)}`;

  try {
    const { entry } = await getPartnerRouteContext(tenantSlug, {
      allowAuthorityOutage: true,
    });
    if (!entry) return null;
    if (entry.status !== "active" || !entry.activeFlag) {
      redirect(`${tenantPath}/inactive`);
    }
    return {
      tenantPath,
      displayName:
        entry.brandingMetadata?.displayName.trim() || entry.displayName,
      programCode: entry.programCode?.trim() || null,
      supportEmail: entry.brandingMetadata?.supportEmail?.trim() || null,
      supportPhone: entry.brandingMetadata?.supportPhone?.trim() || null,
    };
  } catch (error) {
    if (error instanceof PartnerAuthorityError) {
      if (error.code === "PARTNER_ENTRY_NOT_FOUND") notFound();
      if (error.code === "PARTNER_ENTRY_INACTIVE") {
        redirect(`${tenantPath}/inactive`);
      }
    }
    throw error;
  }
}
