import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { cookies } from "next/headers";
import { EnterpriseAppFrame } from "@/components/enterprise-app-frame";
import {
  ENTERPRISE_TENANT_SESSION_COOKIE,
  loadEnterpriseShellSessionContext,
} from "@/lib/enterprise-session.server";
import { LanguageProvider } from "@/lib/i18n";
import { RuntimeConfigScript } from "@/lib/runtime-config";
import { getServerLocale } from "@/lib/server-locale";
import { t } from "@/lib/translations";
import { normalizeServerRuntimeEnv } from "@drts/ui-web";
import "./globals.css";

export const dynamic = "force-dynamic";

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
};

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getServerLocale();

  return {
    title: t("app.title", undefined, locale),
    description: t("app.description", undefined, locale),
  };
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: ReactNode;
}>) {
  const locale = await getServerLocale();
  const env = normalizeServerRuntimeEnv(process.env.DRTS_ENV);
  const cookieStore = await cookies();
  const sessionContext = await loadEnterpriseShellSessionContext(
    cookieStore.get(ENTERPRISE_TENANT_SESSION_COOKIE)?.value,
  );

  return (
    <html lang={locale === "zh" ? "zh-Hant" : "en"}>
      <body>
        <RuntimeConfigScript />
        <LanguageProvider defaultLocale={locale}>
          <EnterpriseAppFrame env={env} sessionContext={sessionContext}>
            {children}
          </EnterpriseAppFrame>
        </LanguageProvider>
      </body>
    </html>
  );
}
