import Link from "next/link";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import type { PartnerChannelEntryRecord } from "@drts/contracts";
import { t, type Locale } from "@/lib/translations";
import { getPartnerProgramLabel } from "@/lib/partner-booking-form";
import {
  currentSiteSession,
  exchangeSiteIngress,
  programKind,
  siteEnabled,
  siteScope,
} from "./authority";
import { prepareBooking } from "./booking";
import { SiteEligibility } from "./site-eligibility";

export type SiteSearch = {
  [key: string]: string | string[] | undefined;
  issuerSession?: string | string[];
  signInFailed?: string | string[];
};

export async function siteContent(
  entry: PartnerChannelEntryRecord,
  query: SiteSearch,
  locale: Locale,
) {
  if (!siteEnabled(entry))
    return <p role="status">{t("site.closed", undefined, locale)}</p>;
  const slug = entry.entrySlug;
  const scope = siteScope(entry);
  const signIn = <p role="status">{t("site.signIn", undefined, locale)}</p>;
  if (query.issuerSession !== undefined) {
    // Never consume a single-use assertion in a GET, prefetch or layout.
    const assertion =
      typeof query.issuerSession === "string" ? query.issuerSession.trim() : "";
    if (!assertion) return signIn;
    async function signInAction() {
      "use server";
      const ok = await exchangeSiteIngress(slug, scope, assertion).catch(
        () => false,
      );
      redirect(
        "/" +
          encodeURIComponent(slug) +
          "/program/site" +
          (ok ? "" : "?signInFailed=1"),
      );
    }
    return (
      <form action={signInAction}>
        <button
          type="submit"
          className="rounded-lg border px-5 py-3 font-semibold"
        >
          {t("site.continue", undefined, locale)}
        </button>
      </form>
    );
  }
  if (query.signInFailed !== undefined) return signIn;
  const session = await currentSiteSession(entry);
  const actorId = session?.identity.actorId;
  if (!actorId) return signIn;
  const context = { slug, scope, actorId };
  async function verifyAction(value: string) {
    "use server";
    return prepareBooking(context, locale, value).catch(
      () => ({ status: "failed" }) as const,
    );
  }
  return (
    <SiteEligibility
      mode={entry.eligibilityMode}
      locale={locale}
      verifyAction={verifyAction}
    />
  );
}

export function SiteLayout({
  entry,
  surface,
  locale,
  children,
}: {
  entry: PartnerChannelEntryRecord;
  surface: "site";
  locale: Locale;
  children: ReactNode;
}) {
  const kind = programKind(entry);
  return (
    <section
      className="grid gap-6"
      data-program-surface={surface}
      data-program-kind={kind ?? "unavailable"}
    >
      <header className="grid gap-2">
        <p className="text-sm font-semibold text-[color:var(--pbk-accent)]">
          {entry.brandingMetadata?.displayName?.trim() || entry.displayName}
        </p>
        {kind && (
          <h1 className="text-2xl font-semibold">
            {getPartnerProgramLabel(entry.businessDispatchSubtype, locale)}
          </h1>
        )}
      </header>
      {children}
      <Link
        className="w-fit underline"
        href={"/" + encodeURIComponent(entry.entrySlug) + "/help"}
      >
        {t("public.help", undefined, locale)}
      </Link>
    </section>
  );
}
