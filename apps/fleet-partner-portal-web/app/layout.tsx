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

export default async function RootLayout({
  children,
}: {
  children: ReactNode;
}) {
  const locale = await getServerLocale();
  const requestHeaders = await headers();
  // Public account-entry pages (/login, /invite, /forgot-password,
  // /reset-password) stand alone: no portal chrome or nav-badge API reads
  // for a visitor who has no session yet.
  if (isFleetPublicEntryPagePath(requestHeaders.get("x-drts-fleet-pathname"))) {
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
    isHostPortalPath(requestHeaders.get("x-drts-fleet-pathname") ?? "") ||
    Boolean(
      requestHeaders.get("x-host-partner-id")?.trim() ||
      process.env.DRTS_HOST_PARTNER_ID?.trim(),
    );
  const env = normalizeServerRuntimeEnv(process.env.DRTS_ENV);
  // The document demo ("文件示範 · SIMULATION") is a scoped, clearly-labelled
  // local simulation (see app/demo). Require an explicit opt-in in a known
  // non-production tier; absent or invalid deployment configuration hides it.
  const fleetNav = hostOnly
    ? []
    : buildFleetPortalNav(locale, await loadNavBadges(), {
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
