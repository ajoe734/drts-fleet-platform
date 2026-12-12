"use client";

import Link from "next/link";
import { resolveRuntimeHealth, type RuntimeHealthStatus } from "@drts/ui-web";
import {
  PLATFORM_ADMIN_ROUTE_REGISTRY,
  PlatformAdminAssistantProvider,
} from "@/components/assistant/route-context";
import { PlatformAssistantOverlay } from "@/components/assistant/platform-assistant-overlay";
import { BreakGlassBanner } from "@/components/break-glass-context";
import { usePathname } from "next/navigation";
import {
  Activity,
  AlertTriangle,
  Bell,
  Building2,
  ClipboardList,
  CreditCard,
  DollarSign,
  Flag,
  FlaskConical,
  Handshake,
  Languages,
  LayoutDashboard,
  MapPinned,
  Package,
  Power,
  Radio,
  Search,
  Shield,
  ShieldCheck,
  Star,
  Truck,
  Users,
  type LucideIcon,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useTranslation } from "@/lib/i18n";
import { usePlatformAdminAuthority } from "@/lib/platform-admin-authority";
import { getRuntimeApiBaseUrl } from "@/lib/runtime-config";
import { t as translate, type Locale } from "@/lib/translations";
import { getPlatformLabel } from "@/lib/localized-labels";

const SHELL_FONT =
  '"Inter", "Noto Sans TC", -apple-system, BlinkMacSystemFont, system-ui, sans-serif';
const SHELL_MONO =
  '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

const theme = {
  bg: "#F7F8FB",
  surface: "#FFFFFF",
  surfaceLo: "#F1F4F8",
  border: "#E5E8EE",
  borderStrong: "#C9D2DD",
  text: "#0B1220",
  textMuted: "#475569",
  textDim: "#6B7280",
  accent: "#4F46E5",
  accentHi: "#6366F1",
  accentBg: "#EEF2FF",
  accentBorder: "#C7D2FE",
  success: "#0F7B5A",
  successBg: "#E5F4ED",
  successBorder: "#A7D7C2",
  warn: "#A8590B",
  warnBg: "#FCEED6",
  warnBorder: "#F0CC95",
  danger: "#B42318",
  dangerBg: "#FEE4E2",
  dangerBorder: "#F8B3AC",
  neutralBg: "#F1F4F8",
  neutralBorder: "#CBD5E1",
} as const;

type AdminShellProps = {
  children: ReactNode;
  env?: string | undefined;
};

type SupplementalNavRouteKey =
  | "agencies"
  | "multi-taxi-certificates"
  | "p5-ratings"
  | "p5-fare-anomalies";

export type NavRoute = {
  key: keyof typeof PLATFORM_ADMIN_ROUTE_REGISTRY | SupplementalNavRouteKey;
  href?: string;
  icon: LucideIcon;
  section: string;
  labelKey: string;
  requiredScopes?: readonly string[];
};

type NavSection = {
  key: string;
  labelKey: string;
};

type ApiHealthStatus = RuntimeHealthStatus;

const sections: NavSection[] = [
  { key: "workspace", labelKey: "adminShell.section.workspace" },
  { key: "tenant", labelKey: "adminShell.section.tenant" },
  { key: "partner", labelKey: "adminShell.section.partner" },
  { key: "people", labelKey: "adminShell.section.people" },
  { key: "fleet", labelKey: "adminShell.section.fleet" },
  { key: "sandbox", labelKey: "adminShell.section.sandbox" },
  { key: "service-network", labelKey: "adminShell.section.serviceNetwork" },
  { key: "commerce", labelKey: "adminShell.section.commerce" },
  { key: "ops", labelKey: "adminShell.section.ops" },
];

const routes: NavRoute[] = [
  {
    key: "home",
    icon: LayoutDashboard,
    section: "workspace",
    labelKey: "adminShell.route.home",
  },
  {
    key: "tenants",
    icon: Shield,
    section: "tenant",
    labelKey: "adminShell.route.tenants",
  },
  {
    key: "tenant-governance",
    icon: ShieldCheck,
    section: "tenant",
    labelKey: "adminShell.route.tenantGovernance",
  },
  {
    key: "partners",
    icon: Handshake,
    section: "partner",
    labelKey: "adminShell.route.partners",
  },
  {
    key: "users",
    icon: Users,
    section: "people",
    labelKey: "adminShell.route.users",
  },
  {
    key: "fleet",
    icon: Truck,
    section: "people",
    labelKey: "adminShell.route.fleet",
  },
  {
    key: "service-products",
    icon: Package,
    section: "commerce",
    labelKey: "adminShell.route.serviceProducts",
  },
  {
    key: "multi-taxi-authorizations",
    icon: ShieldCheck,
    section: "fleet",
    labelKey: "adminShell.route.multiTaxiAuthorizations",
  },
  {
    key: "multi-taxi-certificates",
    href: "/multi-taxi-certificates",
    icon: ShieldCheck,
    section: "fleet",
    labelKey: "adminShell.route.multiTaxiCertificates",
    requiredScopes: ["foundation:read"],
  },
  {
    key: "vehicle-eligibility",
    icon: Truck,
    section: "fleet",
    labelKey: "adminShell.route.vehicleEligibility",
  },
  {
    key: "fleet-partners",
    icon: Handshake,
    section: "fleet",
    labelKey: "adminShell.route.fleetPartners",
  },
  {
    key: "supply-review",
    icon: ClipboardList,
    section: "fleet",
    labelKey: "adminShell.route.supplyReview",
  },
  {
    key: "sandbox",
    icon: FlaskConical,
    section: "sandbox",
    labelKey: "adminShell.route.sandboxExperiments",
  },
  {
    key: "service-area-governance",
    icon: MapPinned,
    section: "service-network",
    labelKey: "adminShell.route.serviceAreaGovernance",
  },
  {
    key: "sandbox-suspend",
    icon: Power,
    section: "sandbox",
    labelKey: "adminShell.route.sandboxSuspend",
  },
  {
    key: "sandbox-compliance",
    icon: ShieldCheck,
    section: "sandbox",
    labelKey: "adminShell.route.sandboxCompliance",
  },
  {
    key: "sandbox-investigations",
    icon: Search,
    section: "sandbox",
    labelKey: "adminShell.route.sandboxInvestigations",
  },
  {
    key: "sandbox-evidence-exports",
    icon: Package,
    section: "sandbox",
    labelKey: "adminShell.route.sandboxEvidenceExports",
  },
  {
    key: "sandbox-legal-holds",
    icon: Shield,
    section: "sandbox",
    labelKey: "adminShell.route.sandboxLegalHolds",
  },
  {
    key: "sandbox-regulatory-reports",
    icon: ClipboardList,
    section: "sandbox",
    labelKey: "adminShell.route.sandboxRegulatoryReports",
  },
  {
    key: "p5-disclosure",
    icon: ShieldCheck,
    section: "fleet",
    labelKey: "adminShell.route.p5Disclosure",
  },
  {
    key: "p5-corrections",
    icon: ClipboardList,
    section: "fleet",
    labelKey: "adminShell.route.p5Corrections",
  },
  {
    key: "p5-records",
    icon: Package,
    section: "fleet",
    labelKey: "adminShell.route.p5Records",
  },
  {
    key: "p5-ratings",
    href: "/p5-ratings",
    icon: Star,
    section: "fleet",
    labelKey: "adminShell.route.p5Ratings",
    requiredScopes: ["multi_taxi_ratings:read"],
  },
  {
    key: "p5-fares",
    icon: DollarSign,
    section: "commerce",
    labelKey: "adminShell.route.p5Fares",
  },
  {
    key: "p5-fare-anomalies",
    href: "/p5-fare-anomalies",
    icon: AlertTriangle,
    section: "commerce",
    labelKey: "adminShell.route.p5FareAnomalies",
    requiredScopes: ["foundation:read"],
  },
  {
    key: "switchboard",
    icon: Radio,
    section: "commerce",
    labelKey: "adminShell.route.switchboard",
  },
  {
    key: "pricing",
    icon: DollarSign,
    section: "commerce",
    labelKey: "adminShell.route.pricing",
  },
  {
    key: "payments",
    icon: CreditCard,
    section: "commerce",
    labelKey: "adminShell.route.payments",
  },
  {
    key: "reimbursements",
    icon: CreditCard,
    section: "commerce",
    labelKey: "adminShell.route.reimbursements",
  },
  {
    key: "adapter-registry",
    icon: ShieldCheck,
    section: "commerce",
    labelKey: "adminShell.route.adapterRegistry",
  },
  {
    key: "health",
    icon: Activity,
    section: "ops",
    labelKey: "adminShell.route.health",
  },
  {
    key: "notices",
    icon: Bell,
    section: "ops",
    labelKey: "adminShell.route.notices",
  },
  {
    key: "audit",
    icon: ClipboardList,
    section: "ops",
    labelKey: "adminShell.route.audit",
  },
  {
    key: "agencies",
    href: "/agencies",
    icon: Building2,
    section: "ops",
    labelKey: "adminShell.route.agencies",
    requiredScopes: ["agency:directory:read"],
  },
  {
    key: "feature-flags",
    icon: Flag,
    section: "ops",
    labelKey: "adminShell.route.featureFlags",
  },
  {
    key: "voice-governance",
    icon: Radio,
    section: "ops",
    labelKey: "adminShell.route.voiceGovernance",
  },
];

export function resolveNavRouteHref(route: NavRoute): string {
  if (route.href) {
    return route.href;
  }
  return PLATFORM_ADMIN_ROUTE_REGISTRY[
    route.key as keyof typeof PLATFORM_ADMIN_ROUTE_REGISTRY
  ].href;
}

export function isNavRouteAuthorized(
  route: Pick<NavRoute, "requiredScopes">,
  scopes: readonly string[],
): boolean {
  if (!route.requiredScopes || route.requiredScopes.length === 0) {
    return true;
  }
  return route.requiredScopes.every((scope) => scopes.includes(scope));
}

function labelFor(locale: Locale, labelKey: string) {
  return translate(labelKey, locale);
}

function pathMatchesRoute(route: NavRoute, pathname: string) {
  const href = resolveNavRouteHref(route);
  if (href === "/") {
    return pathname === "/";
  }

  return pathname === href || pathname.startsWith(`${href}/`);
}

function getActiveRoute(pathname: string): NavRoute {
  const matchedRoutes = routes.filter((route) =>
    pathMatchesRoute(route, pathname),
  );
  if (matchedRoutes.length > 0) {
    return matchedRoutes.reduce((best, route) =>
      resolveNavRouteHref(route).length > resolveNavRouteHref(best).length
        ? route
        : best,
    );
  }

  const [homeRoute] = routes;
  if (!homeRoute) {
    throw new Error("Platform Admin routes are not configured.");
  }
  return homeRoute;
}

function getRefreshTier(pathname: string) {
  return pathname.startsWith("/audit")
    ? { code: "T6", cadence: "MANUAL", titleKey: "adminShell.refresh.manual" }
    : {
        code: "T4",
        cadence: "30s",
        titleKey: "adminShell.refresh.governance",
      };
}

function normalizeHealthStatus(
  value: unknown,
  responseOk: boolean,
): ApiHealthStatus {
  return resolveRuntimeHealth({ status: value, responseOk });
}

function formatCheckedAt(date: Date | null, locale: Locale) {
  if (!date) {
    return labelFor(locale, "adminShell.health.notChecked");
  }

  return date.toLocaleTimeString(locale === "zh" ? "zh-TW" : "en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function useApiHealth() {
  const [status, setStatus] = useState<ApiHealthStatus>("checking");
  const [lastCheckedAt, setLastCheckedAt] = useState<Date | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const apiBaseUrl = getRuntimeApiBaseUrl().replace(/\/$/, "");

    async function checkHealth() {
      try {
        const response = await fetch(`${apiBaseUrl}/health`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const body = await response.json().catch(() => null);
        setStatus(normalizeHealthStatus(body?.status, response.ok));
      } catch {
        if (!controller.signal.aborted) {
          setStatus("down");
        }
      } finally {
        if (!controller.signal.aborted) {
          setLastCheckedAt(new Date());
        }
      }
    }

    checkHealth();

    return () => controller.abort();
  }, []);

  return { status, lastCheckedAt };
}

function AdminHealthFooter({
  locale,
  setLocale,
}: {
  locale: Locale;
  setLocale: (locale: Locale) => void;
}) {
  const { status, lastCheckedAt } = useApiHealth();
  const statusCopy = {
    checking: {
      label: labelFor(locale, "adminShell.health.checking"),
      short: "checking",
      fg: theme.textMuted,
      bg: theme.neutralBg,
      border: theme.neutralBorder,
    },
    unknown: {
      label: labelFor(locale, "adminShell.health.unknown"),
      short: "unknown",
      fg: theme.textMuted,
      bg: theme.neutralBg,
      border: theme.neutralBorder,
    },
    healthy: {
      label: labelFor(locale, "adminShell.health.healthy"),
      short: "healthy",
      fg: theme.success,
      bg: theme.successBg,
      border: theme.successBorder,
    },
    degraded: {
      label: labelFor(locale, "adminShell.health.degraded"),
      short: "degraded",
      fg: theme.warn,
      bg: theme.warnBg,
      border: theme.warnBorder,
    },
    down: {
      label: labelFor(locale, "adminShell.health.down"),
      short: "down",
      fg: theme.danger,
      bg: theme.dangerBg,
      border: theme.dangerBorder,
    },
  } satisfies Record<
    ApiHealthStatus,
    { label: string; short: string; fg: string; bg: string; border: string }
  >;
  const current = statusCopy[status];

  return (
    <div style={footerStyle}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          padding: "5px 8px",
          borderRadius: 6,
          border: `1px solid ${current.border}`,
          background: current.bg,
          color: current.fg,
          fontSize: 11,
          fontWeight: 700,
        }}
      >
        <span
          style={{
            width: 6,
            height: 6,
            borderRadius: 3,
            background: current.fg,
            flexShrink: 0,
          }}
        />
        <span style={{ flex: 1 }}>{current.label}</span>
        <span style={{ fontFamily: SHELL_MONO, opacity: 0.75 }}>
          {current.short}
        </span>
      </div>
      <div style={footerMetaStyle}>
        <span>{labelFor(locale, "adminShell.health.lastChecked")}</span>
        <span style={{ fontFamily: SHELL_MONO }}>
          {formatCheckedAt(lastCheckedAt, locale)}
        </span>
      </div>
      <button
        type="button"
        onClick={() => setLocale(locale === "en" ? "zh" : "en")}
        title={getPlatformLabel(locale, "switchLanguage")}
        style={languageButtonStyle}
      >
        <Languages size={13} />
        <span>
          {locale === "en"
            ? labelFor(locale, "adminShell.language.zh")
            : labelFor(locale, "adminShell.language.en")}
        </span>
      </button>
    </div>
  );
}

function SidebarNavItem({
  route,
  active,
  locale,
}: {
  route: NavRoute;
  active: boolean;
  locale: Locale;
}) {
  const Icon = route.icon;
  const href = resolveNavRouteHref(route);
  const label = labelFor(locale, route.labelKey);

  return (
    <Link
      href={href}
      title={label}
      aria-current={active ? "page" : undefined}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 9,
        minHeight: 30,
        padding: "6px 9px",
        borderRadius: 7,
        color: active ? theme.accent : theme.text,
        background: active ? theme.accentBg : "transparent",
        border: active
          ? `1px solid ${theme.accentBorder}`
          : "1px solid transparent",
        fontSize: 12.5,
        fontWeight: active ? 700 : 500,
        textDecoration: "none",
      }}
    >
      <Icon size={15} strokeWidth={active ? 2 : 1.7} />
      <span
        style={{
          flex: 1,
          minWidth: 0,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {label}
      </span>
    </Link>
  );
}

function Sidebar({
  activeRoute,
  locale,
  setLocale,
  scopes,
}: {
  activeRoute: NavRoute;
  locale: Locale;
  setLocale: (locale: Locale) => void;
  scopes: readonly string[];
}) {
  const authorizedRoutes = useMemo(
    () => routes.filter((route) => isNavRouteAuthorized(route, scopes)),
    [scopes],
  );

  return (
    <aside style={sidebarStyle}>
      <div style={brandStyle}>
        <div style={brandMarkStyle}>D</div>
        <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
          <div style={brandNameStyle}>DRTS</div>
          <div style={brandSubStyle}>
            {labelFor(locale, "adminShell.brand.sub")}
          </div>
        </div>
      </div>
      <nav
        aria-label={labelFor(locale, "adminShell.nav.aria")}
        style={navStyle}
      >
        {sections.map((section) => {
          const sectionRoutes = authorizedRoutes.filter(
            (route) => route.section === section.key,
          );
          if (sectionRoutes.length === 0) {
            return null;
          }
          return (
            <div key={section.key} style={{ display: "grid", gap: 1 }}>
              <div style={sectionTitleStyle}>
                {labelFor(locale, section.labelKey)}
              </div>
              {sectionRoutes.map((route) => (
                <SidebarNavItem
                  key={route.key}
                  route={route}
                  active={route.key === activeRoute.key}
                  locale={locale}
                />
              ))}
            </div>
          );
        })}
      </nav>
      <AdminHealthFooter locale={locale} setLocale={setLocale} />
    </aside>
  );
}

function RefreshTierBadge({ pathname }: { pathname: string }) {
  const tier = getRefreshTier(pathname);

  return (
    <div title={labelFor("en", tier.titleKey)} style={refreshBadgeStyle}>
      <span style={freshDotStyle} />
      <span style={{ letterSpacing: 0.4 }}>{tier.code}</span>
      <span>{tier.cadence}</span>
    </div>
  );
}

function SearchBox({ locale }: { locale: Locale }) {
  return (
    <div
      aria-label={labelFor(locale, "adminShell.search.aria")}
      style={searchBoxStyle}
    >
      <Search size={13} />
      <span style={searchTextStyle}>
        {labelFor(locale, "adminShell.search.placeholder")}
      </span>
    </div>
  );
}

function resolveAdminEnvLabel(env: string | undefined, locale: Locale): string {
  const normalized = env ? env.trim().toLowerCase() : "";
  if (normalized === "production" || normalized === "prod") {
    return labelFor(locale, "adminShell.environment.production");
  }
  if (normalized === "staging" || normalized === "stage") {
    return labelFor(locale, "adminShell.environment.staging");
  }
  if (normalized === "preview") {
    return labelFor(locale, "adminShell.environment.preview");
  }
  if (normalized === "sandbox") {
    return labelFor(locale, "adminShell.environment.sandbox");
  }
  if (normalized === "development" || normalized === "dev") {
    return labelFor(locale, "adminShell.environment.dev");
  }
  if (normalized === "test" || normalized === "mock") {
    return labelFor(locale, "adminShell.environment.mock");
  }
  if (normalized === "unknown") {
    return labelFor(locale, "adminShell.environment.unknown");
  }
  return labelFor(locale, "adminShell.environment.unknown");
}

function IdentityChip({
  locale,
  env,
}: {
  locale: Locale;
  env?: string | undefined;
}) {
  const envLabel = resolveAdminEnvLabel(env, locale);
  return (
    <div style={identityChipStyle} data-testid="platform-admin-identity">
      <div style={realmChipStyle}>
        <span style={accentDotStyle} />
        {labelFor(locale, "adminShell.realm")}
      </div>
      <div
        style={envChipStyle}
        data-testid="platform-admin-env-chip"
        data-environment={env ?? "unknown"}
      >
        <span style={envDotStyle} />
        {envLabel}
      </div>
      <div style={actorChipStyle}>
        <div style={actorAvatarStyle}>PA</div>
        <span style={actorNameStyle}>
          {labelFor(locale, "adminShell.identity.actor")}
        </span>
      </div>
    </div>
  );
}

function Topbar({
  activeRoute,
  pathname,
  locale,
  env,
}: {
  activeRoute: NavRoute;
  pathname: string;
  locale: Locale;
  env?: string | undefined;
}) {
  const activeSection = sections.find(
    (section) => section.key === activeRoute.section,
  );
  const activeHref = resolveNavRouteHref(activeRoute);
  const hasDetailCrumb =
    activeHref !== "/" &&
    pathname !== activeHref &&
    pathname.startsWith(`${activeHref}/`);
  const breadcrumbs = [
    activeSection
      ? labelFor(locale, activeSection.labelKey)
      : labelFor(locale, "adminShell.brand.sub"),
    labelFor(locale, activeRoute.labelKey),
    ...(hasDetailCrumb
      ? [labelFor(locale, "adminShell.breadcrumb.detail")]
      : []),
  ];

  return (
    <header style={topbarStyle}>
      <div style={breadcrumbStyle}>
        {breadcrumbs.map((crumb, index) => (
          <span key={`${crumb}-${index}`} style={breadcrumbItemStyle}>
            {index > 0 ? <span style={breadcrumbChevronStyle}>›</span> : null}
            <span
              style={{
                color:
                  index === breadcrumbs.length - 1
                    ? theme.text
                    : theme.textMuted,
                fontWeight: index === breadcrumbs.length - 1 ? 700 : 500,
              }}
            >
              {crumb}
            </span>
          </span>
        ))}
      </div>
      <RefreshTierBadge pathname={pathname} />
      <SearchBox locale={locale} />
      <span style={kbdStyle}>⌘K</span>
      <button
        type="button"
        title={labelFor(locale, "adminShell.notifications")}
        style={iconButtonStyle}
      >
        <Bell size={15} />
      </button>
      <IdentityChip locale={locale} env={env} />
    </header>
  );
}

export function AdminShell({ children, env }: AdminShellProps) {
  const rawPathname = usePathname();
  const pathname = rawPathname || "/";
  const { locale, setLocale } = useTranslation();
  const authority = usePlatformAdminAuthority();
  const activeRoute = useMemo(() => getActiveRoute(pathname), [pathname]);

  return (
    <PlatformAdminAssistantProvider>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          height: "100dvh",
          overflow: "hidden",
        }}
      >
        <BreakGlassBanner />
        <div style={shellStyle}>
          <Sidebar
            activeRoute={activeRoute}
            locale={locale}
            setLocale={setLocale}
            scopes={authority.scopes}
          />
          <Topbar
            activeRoute={activeRoute}
            pathname={pathname}
            locale={locale}
            env={env}
          />
          <main style={mainStyle}>{children}</main>
          <PlatformAssistantOverlay />
        </div>
      </div>
    </PlatformAdminAssistantProvider>
  );
}

const shellStyle: CSSProperties = {
  width: "100%",
  height: "100dvh",
  display: "grid",
  gridTemplateColumns: "224px minmax(0, 1fr)",
  gridTemplateRows: "46px minmax(0, 1fr)",
  overflow: "hidden",
  background: theme.bg,
  color: theme.text,
  fontFamily: SHELL_FONT,
  fontSize: 13,
};

const sidebarStyle: CSSProperties = {
  gridRow: "1 / 3",
  background: theme.surface,
  borderRight: `1px solid ${theme.border}`,
  display: "flex",
  flexDirection: "column",
  overflow: "hidden",
};

const brandStyle: CSSProperties = {
  height: 46,
  padding: "12px 14px",
  display: "flex",
  alignItems: "center",
  gap: 10,
  borderBottom: `1px solid ${theme.border}`,
};

const brandMarkStyle: CSSProperties = {
  width: 24,
  height: 24,
  borderRadius: 7,
  background: `linear-gradient(135deg, ${theme.accent}, ${theme.accentHi})`,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  color: "#fff",
  fontWeight: 800,
  fontSize: 12,
  letterSpacing: -0.4,
};

const brandNameStyle: CSSProperties = {
  fontSize: 12.5,
  fontWeight: 800,
  color: theme.text,
  lineHeight: 1.1,
  letterSpacing: -0.2,
};

const brandSubStyle: CSSProperties = {
  fontSize: 10,
  color: theme.textMuted,
  letterSpacing: 0.3,
  lineHeight: 1.1,
  textTransform: "uppercase",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
};

const navStyle: CSSProperties = {
  flex: 1,
  padding: "8px 6px",
  overflow: "auto",
  display: "flex",
  flexDirection: "column",
  gap: 1,
};

const sectionTitleStyle: CSSProperties = {
  margin: "8px 8px 4px",
  fontSize: 10,
  fontWeight: 700,
  letterSpacing: 0.6,
  color: theme.textDim,
  textTransform: "uppercase",
};

const footerStyle: CSSProperties = {
  padding: "8px 10px 10px",
  borderTop: `1px solid ${theme.border}`,
  display: "flex",
  flexDirection: "column",
  gap: 6,
};

const footerMetaStyle: CSSProperties = {
  fontSize: 10,
  color: theme.textDim,
  display: "flex",
  justifyContent: "space-between",
  padding: "0 2px",
};

const languageButtonStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 6,
  width: "100%",
  padding: "6px 8px",
  borderRadius: 6,
  border: `1px solid ${theme.accentBorder}`,
  background: theme.accentBg,
  color: theme.accent,
  fontSize: 11,
  fontWeight: 800,
  cursor: "pointer",
};

const topbarStyle: CSSProperties = {
  gridColumn: 2,
  gridRow: 1,
  borderBottom: `1px solid ${theme.border}`,
  background: theme.surface,
  display: "flex",
  alignItems: "center",
  gap: 10,
  height: 46,
  padding: "0 12px",
  minWidth: 0,
};

const breadcrumbStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  minWidth: 0,
  flex: 1,
  overflow: "hidden",
};

const breadcrumbItemStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  minWidth: 0,
  flexShrink: 0,
  fontSize: 12.5,
  whiteSpace: "nowrap",
};

const breadcrumbChevronStyle: CSSProperties = {
  color: theme.textDim,
  fontSize: 15,
  lineHeight: 1,
};

const refreshBadgeStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  padding: "4px 8px",
  borderRadius: 6,
  background: theme.successBg,
  border: `1px solid ${theme.successBorder}`,
  fontSize: 10.5,
  fontWeight: 700,
  color: theme.success,
  fontFamily: SHELL_MONO,
  flexShrink: 0,
};

const freshDotStyle: CSSProperties = {
  width: 5,
  height: 5,
  borderRadius: 2.5,
  background: theme.success,
  flexShrink: 0,
};

const searchBoxStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 7,
  width: 240,
  minWidth: 160,
  padding: "5px 10px",
  borderRadius: 7,
  background: theme.surfaceLo,
  border: `1px solid ${theme.border}`,
  color: theme.textMuted,
  flexShrink: 1,
};

const searchTextStyle: CSSProperties = {
  fontSize: 11.5,
  color: theme.textDim,
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
};

const kbdStyle: CSSProperties = {
  fontFamily: SHELL_MONO,
  fontSize: 10.5,
  padding: "2px 6px",
  borderRadius: 5,
  border: `1px solid ${theme.border}`,
  background: theme.surfaceLo,
  color: theme.textMuted,
  fontWeight: 700,
  flexShrink: 0,
};

const iconButtonStyle: CSSProperties = {
  width: 28,
  height: 28,
  borderRadius: 7,
  background: "transparent",
  border: "1px solid transparent",
  color: theme.textMuted,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  cursor: "pointer",
  padding: 0,
  flexShrink: 0,
};

const identityChipStyle: CSSProperties = {
  display: "flex",
  alignItems: "stretch",
  gap: 1,
  background: theme.surfaceLo,
  border: `1px solid ${theme.border}`,
  borderRadius: 7,
  overflow: "hidden",
  height: 28,
  flexShrink: 0,
};

const realmChipStyle: CSSProperties = {
  padding: "0 8px",
  display: "flex",
  alignItems: "center",
  gap: 4,
  background: theme.accentBg,
  color: theme.accent,
  fontSize: 10.5,
  fontWeight: 800,
  letterSpacing: 0.4,
  textTransform: "uppercase",
};

const envChipStyle: CSSProperties = {
  padding: "0 8px",
  display: "flex",
  alignItems: "center",
  gap: 4,
  color: theme.success,
  fontSize: 10.5,
  fontWeight: 800,
  letterSpacing: 0.4,
  textTransform: "uppercase",
  fontFamily: SHELL_MONO,
};

const actorChipStyle: CSSProperties = {
  padding: "0 8px 0 6px",
  display: "flex",
  alignItems: "center",
  gap: 6,
  borderLeft: `1px solid ${theme.border}`,
};

const accentDotStyle: CSSProperties = {
  width: 4,
  height: 4,
  borderRadius: 2,
  background: theme.accent,
};

const envDotStyle: CSSProperties = {
  width: 4,
  height: 4,
  borderRadius: 2,
  background: theme.success,
};

const actorAvatarStyle: CSSProperties = {
  width: 18,
  height: 18,
  borderRadius: 9,
  background: theme.accentBg,
  color: theme.accent,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  fontSize: 9.5,
  fontWeight: 800,
  border: `1px solid ${theme.accentBorder}`,
};

const actorNameStyle: CSSProperties = {
  fontSize: 11.5,
  color: theme.text,
  fontWeight: 600,
  whiteSpace: "nowrap",
};

const mainStyle: CSSProperties = {
  gridColumn: 2,
  gridRow: 2,
  overflow: "auto",
  background: theme.bg,
  color: theme.text,
  minWidth: 0,
};
