import Link from "next/link";
import { getServerLocale } from "@/lib/server-locale";
import { t } from "@/lib/translations";
import { loadPublicBookingEntry } from "./public-entry";

type PageProps = {
  params: Promise<{ tenantSlug: string }>;
};

export default async function PartnerLandingPage({ params }: PageProps) {
  const { tenantSlug } = await params;
  const locale = await getServerLocale();
  const entry = await loadPublicBookingEntry(tenantSlug);
  if (!entry) {
    return <p role="status">{t("public.unavailable", undefined, locale)}</p>;
  }

  return (
    <section className="grid gap-5">
      <header className="grid gap-2">
        <h1 className="text-2xl font-semibold">{entry.displayName}</h1>
        {entry.programCode ? (
          <p className="text-[color:var(--pbk-muted)]">
            {t("public.program", { code: entry.programCode }, locale)}
          </p>
        ) : null}
      </header>
      <section className="grid gap-2">
        <h2 className="text-lg font-semibold">
          {t("public.trips", undefined, locale)}
        </h2>
        <p>{t("public.tripsOriginalLink", undefined, locale)}</p>
      </section>
      <Link className="w-fit underline" href={`${entry.tenantPath}/help`}>
        {t("public.help", undefined, locale)}
      </Link>
    </section>
  );
}
