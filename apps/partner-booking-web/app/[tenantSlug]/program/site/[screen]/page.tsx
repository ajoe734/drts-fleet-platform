import { notFound } from "next/navigation";
import { getProgramTheme } from "@/lib/program-theme";
import {
  listProgramScreensForTheme,
  resolveProgramScreenSegment,
} from "@/lib/program-screens";
import { getServerLocale } from "@/lib/server-locale";
import { t } from "@/lib/translations";
import { loadSiteEntry, programKind } from "../authority";
import { siteContent, SiteLayout, type SiteSearch } from "../site";

export const dynamic = "force-dynamic";

type PageProps = {
  params: Promise<{ tenantSlug: string; screen: string }>;
  searchParams?: Promise<SiteSearch>;
};

export default async function ProgramSiteScreenPage({
  params,
  searchParams,
}: PageProps) {
  const { tenantSlug, screen: screenSegment } = await params;
  const locale = await getServerLocale();
  const screen = resolveProgramScreenSegment(screenSegment);
  if (!screen) notFound();
  const entry = await loadSiteEntry(tenantSlug);
  const kind = entry && programKind(entry);
  if (!entry || !kind)
    return <p role="status">{t("site.closed", undefined, locale)}</p>;
  const theme = getProgramTheme(kind);
  if (
    !listProgramScreensForTheme(theme, "site").some(
      (item) => item.id === screen,
    )
  )
    notFound();

  // Legacy URLs describe a step, never a decision or evidence of a booking.
  const blocked =
    screen.startsWith("insurance_") ||
    screen === "manual_review" ||
    screen === "error";
  return (
    <SiteLayout entry={entry} locale={locale} surface="site">
      {blocked ? (
        <aside role="status" data-program-state={screen}>
          <h2 className="font-semibold">
            {t(
              "site.guidance",
              {
                topic: t(
                  "program.screen." + screen + ".label",
                  undefined,
                  locale,
                ),
              },
              locale,
            )}
          </h2>
          <p>{t("site.noDecision", undefined, locale)}</p>
        </aside>
      ) : (
        await siteContent(entry, (await searchParams) ?? {}, locale)
      )}
    </SiteLayout>
  );
}
