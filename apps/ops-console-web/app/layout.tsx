import { PlatformNoticeBanner } from "../components/platform-notice-banner";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import type { IdentityContext } from "@drts/contracts";
import { RuntimeConfigScript } from "@/lib/runtime-config";
import { getServerOpsClient } from "@/lib/api-client.server";
import { LanguageProvider } from "@/lib/i18n";
import { getServerLocale } from "@/lib/server-locale";
import { t } from "@/lib/translations";
import { buildOpsShellNav } from "@/lib/ops-shell-nav";
import { OpsShell } from "@/components/ops-shell";
import {
  OpsAssistantContextProvider,
  OpsAssistantWidget,
} from "@/components/ops-assistant";
import {
  resolveOpsAssistantIdentity,
  seedOpsAssistantHealth,
} from "@/lib/ops-assistant-context.server";
import { normalizeServerRuntimeEnv } from "@drts/ui-web";

import "./globals.css";

export const metadata: Metadata = {
  title: t("app.metadata.title", "en"),
  description: t("app.metadata.description", "en"),
};

export const dynamic = "force-dynamic";

export default async function RootLayout({
  children,
}: {
  children: ReactNode;
}) {
  const [client, locale] = await Promise.all([
    getServerOpsClient(),
    getServerLocale(),
  ]);
  const session = await client
    .get<{
      active?: boolean;
      identity?: IdentityContext | null;
    }>("/api/auth/session")
    .catch(() => null);
  const identity =
    session?.active === true && session.identity ? session.identity : null;
  const nav = buildOpsShellNav(locale, identity?.roles ?? []);
  const assistantIdentity = resolveOpsAssistantIdentity(identity);
  const assistantHealth = seedOpsAssistantHealth();

  const envRaw = process.env.DRTS_ENV;
  const envNormalized = normalizeServerRuntimeEnv(envRaw);
  const envLabel =
    envNormalized === "production"
      ? t("app.environment.production", locale)
      : envNormalized === "staging"
        ? t("app.environment.staging", locale)
        : envNormalized === "preview"
          ? t("app.environment.preview", locale)
          : envNormalized === "development"
            ? t("app.environment.dev", locale)
            : envNormalized === "test"
              ? t("app.environment.mock", locale)
              : t("app.environment.unknown", locale);

  return (
    <html lang={locale}>
      <body style={{ margin: 0 }}>
        <RuntimeConfigScript />
        <LanguageProvider defaultLocale={locale}>
          <OpsAssistantContextProvider
            identity={assistantIdentity}
            initialHealth={assistantHealth}
          >
            <OpsShell
              nav={nav}
              brandLabel={t("app.name", locale)}
              brandSubLabel={t("app.sub", locale)}
              searchPlaceholder={t("common.search", locale)}
              avatarLabel={t("app.avatarLabel", locale)}
              versionLabel={t("app.versionLabel", locale)}
              env={envLabel}
            >
              <PlatformNoticeBanner />
              {children}
            </OpsShell>
            <OpsAssistantWidget />
          </OpsAssistantContextProvider>
        </LanguageProvider>
      </body>
    </html>
  );
}
