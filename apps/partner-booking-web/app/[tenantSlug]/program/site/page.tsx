import { AirportTransferSite } from "@/components/airport-transfer-site";
import { getServerLocale } from "@/lib/server-locale";
import { t } from "@/lib/translations";
import { loadSiteEntry, programKind } from "./authority";
import { siteContent, SiteLayout, type SiteSearch } from "./site";

export const dynamic = "force-dynamic";

type PageProps = {
  params: Promise<{ tenantSlug: string }>;
  searchParams?: Promise<SiteSearch>;
};

export default async function ProgramSiteFlowPage({
  params,
  searchParams,
}: PageProps) {
  const { tenantSlug } = await params;
  const locale = await getServerLocale();
  const entry = await loadSiteEntry(tenantSlug);
  if (!entry) return <p role="status">{t("site.closed", undefined, locale)}</p>;
  const content = await siteContent(entry, (await searchParams) ?? {}, locale);
  return (
    <SiteLayout entry={entry} surface="site" locale={locale}>
      {programKind(entry) === "card" ? (
        <AirportTransferSite mode="site" locale={locale}>
          {content}
        </AirportTransferSite>
      ) : (
        content
      )}
    </SiteLayout>
  );
}
