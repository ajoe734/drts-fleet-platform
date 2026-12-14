import type { Metadata } from "next";
import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { TenantShell } from "@/components/tenant-shell";
import { getPartnerRouteContext } from "@/lib/api-client";
import { getServerLocale } from "@/lib/server-locale";
import { t } from "@/lib/translations";
import {
  isMissingPublicEntry,
  publicBookingDetails,
} from "./(public)/public-entry";

type LayoutProps = {
  children: ReactNode;
  params: Promise<{ tenantSlug: string }>;
};

async function loadTenantShell(tenantSlug: string) {
  try {
    const { brand, entry, provenance } = await getPartnerRouteContext(
      tenantSlug,
      {
        allowInactive: true,
        allowAuthorityOutage: true,
      },
    );
    return {
      brand,
      details: publicBookingDetails(tenantSlug, entry),
      provenance,
    };
  } catch (error) {
    if (isMissingPublicEntry(error)) return null;
    throw error;
  }
}

export async function generateMetadata({
  params,
}: Pick<LayoutProps, "params">): Promise<Metadata> {
  const { tenantSlug } = await params;
  const locale = await getServerLocale();
  const details = (await loadTenantShell(tenantSlug))?.details;
  const title = t("app.title", undefined, locale);
  return {
    title: details ? `${details.displayName} · ${title}` : title,
    description: details?.programCode
      ? t("public.program", { code: details.programCode }, locale)
      : t("app.description", undefined, locale),
  };
}

export default async function TenantLayout({ children, params }: LayoutProps) {
  const { tenantSlug } = await params;
  const shell = await loadTenantShell(tenantSlug);
  if (!shell) notFound();
  const locale = await getServerLocale();
  return (
    <TenantShell {...shell} locale={locale}>
      {children}
    </TenantShell>
  );
}
