import type { Metadata } from "next";
import type { ReactNode } from "react";
import { headers } from "next/headers";
import { FleetPortalShell } from "@/components/fleet-portal-shell";
import { isFleetPublicEntryPagePath } from "@/lib/fleet-portal-entry-paths";
import { buildFleetPortalNav, isHostPortalPath } from "@/lib/fleet-portal-nav";
import { loadNavBadges } from "@/lib/fleet-portal-data.server";
import { LanguageProvider } from "@/lib/i18n";
import { RuntimeConfigScript } from "@/lib/runtime-config";
import { getServerLocale } from "@/lib/server-locale";
import { t } from "@/lib/translations";
import { normalizeServerRuntimeEnv } from "@drts/ui-web";

import "./globals.css";

export const metadata: Metadata = {
  title: "Fleet Partner Portal",
  description:
    "Partner-facing self-service portal for fleet partners: drivers, vehicles, trips, revenue share, statements, documents, training, cases, and quality metrics.",
};

export const dynamic = "force-dynamic";

const SUPPLY_SUBMISSION_DETAIL_PREFIX = "/supply/submissions/";

function isSupplySubmissionDetailPath(
  pathname: string | null | undefined,
): boolean {
  if (!pathname || !pathname.startsWith(SUPPLY_SUBMISSION_DETAIL_PREFIX)) {
    return false;
  }
  const submissionId = pathname.slice(SUPPLY_SUBMISSION_DETAIL_PREFIX.length);
  if (
    submissionId.length === 0 ||
    submissionId.includes("/") ||
    submissionId.includes("?") ||
    submissionId.includes("#")
  ) {
    return false;
  }
  return (
    submissionId !== "." &&
    submissionId !== ".." &&
    submissionId.trim().length > 0
  );
}

export default async function RootLayout({
  children,
}: {
  children: ReactNode;
}) {
  const locale = await getServerLocale();
  const requestHeaders = await headers();
  const requestPathname = requestHeaders.get("x-drts-fleet-pathname");
  // Public account-entry pages (/login, /invite, /forgot-password,
  // /reset-password) stand alone: no portal chrome or nav-badge API reads
  // for a visitor who has no session yet.
  if (isFleetPublicEntryPagePath(requestPathname)) {
    return (
      <html lang={locale}>
        <body style={{ margin: 0, minHeight: "100dvh" }}>
          <RuntimeConfigScript />
          <LanguageProvider defaultLocale={locale}>{children}</LanguageProvider>
        </body>
      </html>
    );
  }
  const hostOnly =
    isHostPortalPath(requestPathname ?? "") ||
    Boolean(
      requestHeaders.get("x-host-partner-id")?.trim() ||
      process.env.DRTS_HOST_PARTNER_ID?.trim(),
    );
  const env = normalizeServerRuntimeEnv(process.env.DRTS_ENV);
  // Supply submission detail pages (/supply/submissions/<id>) load only the
  // single requested submission. Skip nav-badge aggregation here so opening
  // a renewal detail does not pull the full-fleet submissions list, drivers,
  // and cases payloads while keeping full portal navigation intact.
  const navBadges =
    hostOnly || isSupplySubmissionDetailPath(requestPathname)
      ? undefined
      : await loadNavBadges();
  // The document demo ("文件示範 · SIMULATION") is a scoped, clearly-labelled
  // local simulation (see app/demo). Require an explicit opt-in in a known
  // non-production tier; absent or invalid deployment configuration hides it.
  const fleetNav = hostOnly
    ? []
    : buildFleetPortalNav(locale, navBadges, {
        demoEnabled:
          process.env.FLEET_DOCUMENT_DEMO_ENABLED === "true" &&
          env !== "production" &&
          env !== "unknown",
      });

  return (
    <html lang={locale}>
      <body style={{ margin: 0, minHeight: "100dvh", overflow: "hidden" }}>
        <RuntimeConfigScript />
        <LanguageProvider defaultLocale={locale}>
          <FleetPortalShell
            fleetNav={fleetNav}
            hostOnly={hostOnly}
            fleetBrandLabel={t("app.name", locale)}
            fleetBrandSubLabel={t("app.sub", locale)}
            fleetBrandMark={t("app.brandMark", locale)}
            searchPlaceholder={t("common.search", locale)}
            env={env}
          >
            {children}
          </FleetPortalShell>
        </LanguageProvider>
      </body>
    </html>
  );
}
