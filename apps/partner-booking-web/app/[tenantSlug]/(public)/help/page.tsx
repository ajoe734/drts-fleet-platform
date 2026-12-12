import Link from "next/link";
import { getServerLocale } from "@/lib/server-locale";
import { t } from "@/lib/translations";
import { loadPublicBookingEntry } from "../public-entry";

type PageProps = {
  params: Promise<{ tenantSlug: string }>;
};

export default async function PartnerHelpPage({ params }: PageProps) {
  const { tenantSlug } = await params;
  const locale = await getServerLocale();
  const entry = await loadPublicBookingEntry(tenantSlug);
  if (!entry) {
    return <p role="status">{t("public.unavailable", undefined, locale)}</p>;
  }

  const { supportPhone, supportEmail } = entry;
  const dialNumber = supportPhone?.replace(/[\s().-]/g, "") ?? "";
  const mailAddress = supportEmail
    ? encodeURIComponent(supportEmail).replace("%40", "@")
    : "";

  return (
    <section className="grid gap-5">
      <header className="grid gap-2">
        <h1 className="text-2xl font-semibold">
          {t("public.help", undefined, locale)}
        </h1>
        <p className="text-[color:var(--pbk-muted)]">{entry.displayName}</p>
      </header>
      {supportPhone || supportEmail ? (
        <address className="grid gap-2 not-italic">
          {supportPhone ? (
            /^\+?\d+$/.test(dialNumber) ? (
              <a className="w-fit underline" href={`tel:${dialNumber}`}>
                {supportPhone}
              </a>
            ) : (
              <span>{supportPhone}</span>
            )
          ) : null}
          {supportEmail ? (
            <a className="w-fit underline" href={`mailto:${mailAddress}`}>
              {supportEmail}
            </a>
          ) : null}
        </address>
      ) : (
        <p>{t("public.helpNoContact", undefined, locale)}</p>
      )}
      <Link className="w-fit underline" href={entry.tenantPath}>
        {t("public.home", undefined, locale)}
      </Link>
    </section>
  );
}
