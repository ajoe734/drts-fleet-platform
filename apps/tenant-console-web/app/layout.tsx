import { PlatformNoticeBanner } from "../components/platform-notice-banner";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { ApiClientError } from "@drts/api-client";
import {
  PLATFORM_TENANT_MODULES,
  type IdentityContext,
  type PlatformTenantModule,
  type TenantBillingProfile,
} from "@drts/contracts";
import { TenantShell } from "@/components/tenant-shell";
import {
  createTenantBearerClientFromSession,
  getTenantSession,
} from "@/lib/api-client";
import { LanguageProvider } from "@/lib/i18n";
import { RuntimeConfigScript } from "@/lib/runtime-config";
import { getServerLocale } from "@/lib/server-locale";
import { t } from "@/lib/translations";
import { normalizeServerRuntimeEnv } from "@drts/ui-web";
import "./globals.css";

export const metadata: Metadata = {
  title: t("app.title"),
  description: t("app.description"),
};

export const dynamic = "force-dynamic";

type ShellSessionContext = {
  signedIn: boolean;
  tenantName: string | null;
  tenantId: string | null;
  pendingBookingsCount: number | null;
  enabledModules: PlatformTenantModule[] | null;
};

const VALID_PLATFORM_TENANT_MODULES = new Set<string>(PLATFORM_TENANT_MODULES);

function extractEnabledModules(
  raw: unknown,
  resolvedTenantId: string | null,
): PlatformTenantModule[] | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const candidate = raw as {
    tenantId?: unknown;
    enabledModules?: unknown;
  };
  if (!Array.isArray(candidate.enabledModules)) {
    return null;
  }
  const payloadTenantId =
    typeof candidate.tenantId === "string" ? candidate.tenantId.trim() : "";
  if (resolvedTenantId && payloadTenantId !== resolvedTenantId) {
    return [];
  }
  const modules: PlatformTenantModule[] = [];
  for (const entry of candidate.enabledModules) {
    if (
      typeof entry === "string" &&
      VALID_PLATFORM_TENANT_MODULES.has(entry) &&
      !modules.includes(entry as PlatformTenantModule)
    ) {
      modules.push(entry as PlatformTenantModule);
    }
  }
  return modules;
}

function extractBillingProfile(
  raw:
    | TenantBillingProfile
    | { item?: TenantBillingProfile | null }
    | null
    | undefined,
): TenantBillingProfile | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  if ("item" in raw && raw.item && typeof raw.item === "object") {
    return raw.item;
  }
  return raw as TenantBillingProfile;
}

async function loadTenantShellContext(): Promise<ShellSessionContext> {
  const session = await getTenantSession();
  if (!session) {
    return {
      signedIn: false,
      tenantName: null,
      tenantId: null,
      pendingBookingsCount: null,
      enabledModules: [],
    };
  }

  const client = createTenantBearerClientFromSession(session);
  const [
    identityResult,
    billingProfileResult,
    bookingsResult,
    enabledModulesResult,
  ] = await Promise.allSettled([
    client.getIdentityContext() as Promise<IdentityContext>,
    client.getBillingProfile(),
    client.listTenantBookings(),
    client.getTenantEnabledModules(),
  ]);

  const identity =
    identityResult.status === "fulfilled" ? identityResult.value : null;
  const resolvedTenantId =
    (typeof identity?.tenantId === "string" && identity.tenantId.trim()) ||
    session.tenantId.trim() ||
    null;

  let tenantName: string | null = null;
  if (billingProfileResult.status === "fulfilled") {
    const profile = extractBillingProfile(billingProfileResult.value);
    const title =
      typeof profile?.invoiceTitle === "string"
        ? profile.invoiceTitle.trim()
        : "";
    const profileTenantId =
      typeof profile?.tenantId === "string" ? profile.tenantId.trim() : "";
    if (
      title &&
      (!profileTenantId ||
        !resolvedTenantId ||
        profileTenantId === resolvedTenantId)
    ) {
      tenantName = title;
    }
  }

  let pendingBookingsCount: number | null = null;
  if (
    bookingsResult.status === "fulfilled" &&
    Array.isArray(bookingsResult.value)
  ) {
    pendingBookingsCount = bookingsResult.value.filter(
      (booking) =>
        (!booking.tenantId ||
          !resolvedTenantId ||
          booking.tenantId === resolvedTenantId) &&
        booking.orderStatus !== "completed" &&
        booking.orderStatus !== "cancelled",
    ).length;
  }

  let enabledModules: PlatformTenantModule[] | null = null;
  if (enabledModulesResult.status === "fulfilled") {
    enabledModules = extractEnabledModules(
      enabledModulesResult.value,
      resolvedTenantId,
    );
  } else if (
    enabledModulesResult.reason instanceof ApiClientError &&
    (enabledModulesResult.reason.statusCode === 401 ||
      enabledModulesResult.reason.statusCode === 403)
  ) {
    enabledModules = [];
  }

  return {
    signedIn: true,
    tenantName,
    tenantId: resolvedTenantId,
    pendingBookingsCount,
    enabledModules,
  };
}

export default async function RootLayout({
  children,
}: {
  children: ReactNode;
}) {
  const [locale, shellContext] = await Promise.all([
    getServerLocale(),
    loadTenantShellContext(),
  ]);
  const env = normalizeServerRuntimeEnv(process.env.DRTS_ENV);

  return (
    <html lang={locale === "zh" ? "zh-Hant" : "en"}>
      <body>
        <RuntimeConfigScript env={env} />
        <LanguageProvider defaultLocale={locale}>
          <TenantShell
            env={env}
            tenantName={shellContext.tenantName}
            tenantId={shellContext.tenantId}
            pendingBookingsCount={shellContext.pendingBookingsCount}
            enabledModules={shellContext.enabledModules}
          >
            {/* Platform notices need a session; signed-out pages (login,
                password reset, invitation) would only get a 401 from the proxy. */}
            {shellContext.signedIn ? <PlatformNoticeBanner /> : null}
            {children}
          </TenantShell>
        </LanguageProvider>
      </body>
    </html>
  );
}
