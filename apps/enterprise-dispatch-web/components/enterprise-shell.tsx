"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { EAvatar, EIcon } from "@/components/ent-kit";
import type { EnterpriseShellSessionContext } from "@/lib/api-client";
import {
  enterpriseQuotaSummary,
  enterpriseTenant,
  getEnterpriseUser,
} from "@/lib/enterprise-fixtures";
import { enterpriseTheme as t } from "@/lib/enterprise-theme";
import { getRuntimeApiBaseUrl } from "@/lib/runtime-config";
import { useTranslation } from "@/lib/i18n";
import {
  formatEnterpriseQuotaDisplay,
  formatEnterpriseRoleLabel,
  resolveEnterpriseTenantMark,
  type TranslationKey,
} from "@/lib/translations";
import { resolveRuntimeHealth } from "@drts/ui-web";

function isActive(pathname: string, href: string) {
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(`${href}/`);
}

function topLinkStyle(active: boolean): CSSProperties {
  return {
    display: "inline-flex",
    alignItems: "center",
    padding: "7px 13px",
    borderRadius: 9,
    fontSize: 13.5,
    fontWeight: active ? 700 : 500,
    color: active ? t.primary : t.ink2,
    background: active ? t.primaryBg : "transparent",
    textDecoration: "none",
  };
}

// ── workspace top nav (S1) ───────────────────────────────────────────────────

type ApiHealthStatus = "checking" | "healthy" | "degraded" | "down" | "unknown";

type EnterpriseTr = (
  key: TranslationKey,
  params?: Record<string, string | number>,
) => string;

function normalizeHealthStatus(
  value: unknown,
  responseOk: boolean,
): ApiHealthStatus {
  return resolveRuntimeHealth({ status: value, responseOk });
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

function formatCheckedAt(date: Date | null, locale: "en" | "zh") {
  if (!date) {
    return null;
  }

  return date.toLocaleTimeString(locale === "zh" ? "zh-TW" : "en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function resolveEnterpriseEnvLabel(
  env: string | undefined,
  locale: "zh" | "en",
  tr: EnterpriseTr,
): string {
  const normalized = env ? env.trim().toLowerCase() : "";
  if (normalized === "production" || normalized === "prod") {
    return tr("shell.env.production");
  }
  if (normalized === "staging" || normalized === "stage") {
    return tr("shell.env.staging");
  }
  if (normalized === "preview") {
    return tr("shell.env.preview");
  }
  if (normalized === "sandbox") {
    return tr("shell.env.sandbox");
  }
  if (normalized === "development" || normalized === "dev") {
    return tr("shell.env.dev");
  }
  if (normalized === "test" || normalized === "mock") {
    return tr("shell.env.mock");
  }
  if (normalized === "unknown") {
    return tr("shell.env.unknown");
  }
  return tr("shell.env.unknown");
}

function EnterpriseShellControls({
  locale,
  setLocale,
  tr,
  env,
}: {
  locale: "en" | "zh";
  setLocale: (locale: "en" | "zh") => void;
  tr: EnterpriseTr;
  env?: string | undefined;
}) {
  const { status, lastCheckedAt } = useApiHealth();
  const envLabel = resolveEnterpriseEnvLabel(env, locale, tr);
  const statusCopy = {
    checking: {
      label: tr("shell.health.checking"),
      fg: t.muted,
      bg: t.surface,
      border: t.line,
    },
    healthy: {
      label: tr("shell.health.healthy"),
      fg: t.success,
      bg: "rgba(20,184,166,.12)",
      border: "rgba(20,184,166,.28)",
    },
    degraded: {
      label: tr("shell.health.degraded"),
      fg: t.warn,
      bg: "rgba(245,158,11,.12)",
      border: "rgba(245,158,11,.32)",
    },
    down: {
      label: tr("shell.health.down"),
      fg: t.danger,
      bg: "rgba(239,68,68,.12)",
      border: "rgba(239,68,68,.32)",
    },
    unknown: {
      label: tr("shell.health.unknown"),
      fg: t.muted,
      bg: t.surface,
      border: t.line,
    },
  } satisfies Record<
    ApiHealthStatus,
    { label: string; fg: string; bg: string; border: string }
  >;
  const current = statusCopy[status];
  const checkedAt = formatCheckedAt(lastCheckedAt, locale);

  return (
    <div style={controlGroupStyle}>
      <div
        data-testid="enterprise-env-chip"
        data-environment={env ?? "unknown"}
        style={{
          ...healthPillStyle,
          color: t.ink2,
          background: t.surface,
          borderColor: t.line,
        }}
      >
        <span>{envLabel}</span>
      </div>
      <div
        aria-label={current.label}
        title={`${current.label}${
          checkedAt ? ` · ${tr("shell.health.lastChecked")} ${checkedAt}` : ""
        }`}
        style={{
          ...healthPillStyle,
          color: current.fg,
          background: current.bg,
          borderColor: current.border,
        }}
      >
        <span style={{ ...healthDotStyle, background: current.fg }} />
        <span>{current.label}</span>
      </div>
      <button
        type="button"
        title={tr("shell.language.switch")}
        aria-label={tr("shell.language.switch")}
        style={languageButtonStyle}
        onClick={() => setLocale(locale === "en" ? "zh" : "en")}
      >
        <span aria-hidden="true">{tr("shell.language.icon")}</span>
        <span>
          {locale === "en" ? tr("shell.language.zh") : tr("shell.language.en")}
        </span>
      </button>
    </div>
  );
}

export function EnterpriseShell({
  children,
  env,
  sessionContext,
  demoMode = false,
}: {
  children: ReactNode;
  env?: string | undefined;
  sessionContext?: EnterpriseShellSessionContext | null | undefined;
  demoMode?: boolean | undefined;
}) {
  const { t: tr, locale, setLocale } = useTranslation();
  const pathname = usePathname() ?? "/";
  const useDemoFixture = demoMode && !sessionContext;
  const sessionStatus = useDemoFixture
    ? "authenticated"
    : (sessionContext?.status ?? "unauthenticated");
  const quotaStatus = useDemoFixture
    ? "ready"
    : (sessionContext?.quota.status ?? "unavailable");

  const resolvedTenantDisplay = useDemoFixture
    ? enterpriseTenant.name
    : sessionStatus === "authenticated"
      ? sessionContext?.tenantName?.trim() ||
        sessionContext?.tenantId?.trim() ||
        tr("shell.tenant.unknown")
      : sessionStatus === "error"
        ? tr("shell.tenant.error")
        : tr("shell.tenant.unknown");

  const resolvedTenantMark = useDemoFixture
    ? resolveEnterpriseTenantMark(enterpriseTenant.name, "?")
    : sessionStatus === "authenticated"
      ? resolveEnterpriseTenantMark(
          sessionContext?.tenantName || sessionContext?.tenantId,
          "?",
        )
      : sessionStatus === "error"
        ? "!"
        : "?";

  const demoUser = useDemoFixture ? getEnterpriseUser(locale) : null;
  const resolvedUserName = demoUser
    ? demoUser.name
    : sessionStatus === "authenticated"
      ? sessionContext?.userName?.trim() || tr("shell.user.unknown")
      : sessionStatus === "error"
        ? tr("shell.user.error")
        : tr("shell.user.unauthenticated");

  const resolvedUserRole = demoUser
    ? demoUser.role
    : sessionStatus === "authenticated"
      ? (formatEnterpriseRoleLabel(sessionContext?.userRole, locale) ??
        tr("shell.role.unknown"))
      : sessionStatus === "error"
        ? tr("shell.user.errorSub")
        : tr("shell.user.unauthenticatedSub");

  const resolvedQuotaLabel = useDemoFixture
    ? enterpriseQuotaSummary.rides
    : formatEnterpriseQuotaDisplay(sessionContext?.quota ?? null, locale);

  const navItems = [
    { key: "home", href: "/", label: tr("shell.nav.home") },
    { key: "bookings", href: "/bookings", label: tr("shell.nav.bookings") },
    { key: "trip", href: "/trip", label: tr("shell.nav.trip") },
    { key: "help", href: "/help", label: tr("shell.nav.help") },
  ];

  return (
    <div
      data-testid="enterprise-shell"
      data-environment={env ?? "unknown"}
      data-session-status={sessionStatus}
      data-quota-status={quotaStatus}
      style={{
        minHeight: "100dvh",
        display: "flex",
        flexDirection: "column",
        background: t.bg,
        color: t.ink,
        fontFamily: t.sans,
      }}
    >
      <header
        style={{
          position: "sticky",
          top: 0,
          zIndex: 20,
          flexShrink: 0,
          borderBottom: `1px solid ${t.line}`,
          background: t.dark ? "rgba(14,19,32,.86)" : "rgba(255,255,255,.86)",
          backdropFilter: "blur(12px)",
        }}
      >
        <div
          style={{
            maxWidth: 1180,
            margin: "0 auto",
            padding: "0 26px",
            minHeight: 60,
            display: "flex",
            alignItems: "center",
            gap: 26,
            flexWrap: "wrap",
          }}
        >
          <div
            data-testid="enterprise-shell-tenant"
            style={{ display: "inline-flex", alignItems: "center", gap: 11 }}
          >
            <span
              style={{
                width: 34,
                height: 34,
                borderRadius: 9,
                background: `linear-gradient(150deg, ${t.primary}, ${t.primaryHi})`,
                color: "#fff",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 15,
                fontWeight: 800,
              }}
            >
              {resolvedTenantMark}
            </span>
            <span style={{ lineHeight: 1.15 }}>
              <span
                style={{ display: "block", fontSize: 14.5, fontWeight: 700 }}
              >
                {resolvedTenantDisplay}
              </span>
              <span
                style={{ display: "block", fontSize: 10.5, color: t.muted }}
              >
                {tr("shell.tenantSubtitle")}
              </span>
            </span>
          </div>

          <nav style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
            {navItems.map((item) => (
              <Link
                key={item.key}
                href={item.href}
                style={topLinkStyle(isActive(pathname, item.href))}
              >
                {item.label}
              </Link>
            ))}
          </nav>

          <div
            style={{
              marginLeft: "auto",
              display: "inline-flex",
              alignItems: "center",
              gap: 12,
            }}
          >
            <EnterpriseShellControls
              locale={locale}
              setLocale={setLocale}
              tr={tr}
              env={env}
            />
            <span
              data-testid="enterprise-shell-quota"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 7,
                padding: "6px 12px",
                borderRadius: 999,
                border: `1px solid ${
                  quotaStatus === "error" ? "rgba(239,68,68,.32)" : t.line
                }`,
                background:
                  quotaStatus === "error" ? "rgba(239,68,68,.08)" : t.surface,
                fontSize: 12,
                color: quotaStatus === "error" ? t.danger : t.ink2,
              }}
            >
              <EIcon
                name="bolt"
                size={13}
                style={{
                  color: quotaStatus === "error" ? t.danger : t.primary,
                }}
              />
              {tr("shell.quota")}
              <strong style={{ fontFamily: t.mono }}>
                {resolvedQuotaLabel}
              </strong>
            </span>
            <span
              data-testid="enterprise-shell-user"
              style={{ display: "inline-flex", alignItems: "center", gap: 8 }}
            >
              <EAvatar
                t={t}
                name={
                  sessionStatus === "authenticated" ? resolvedUserName : "?"
                }
                size={30}
              />
              <span style={{ lineHeight: 1.15 }}>
                <span
                  style={{ display: "block", fontSize: 12.5, fontWeight: 600 }}
                >
                  {resolvedUserName}
                </span>
                <span
                  style={{ display: "block", fontSize: 10.5, color: t.muted }}
                >
                  {resolvedUserRole}
                </span>
              </span>
            </span>
          </div>
        </div>
      </header>

      <main
        style={{
          flex: 1,
          width: "100%",
          maxWidth: 1180,
          margin: "0 auto",
          padding: "26px",
          boxSizing: "border-box",
        }}
      >
        {children}
      </main>

      <footer
        style={{
          width: "100%",
          maxWidth: 1180,
          margin: "0 auto",
          padding: "8px 26px 40px",
          display: "flex",
          justifyContent: "space-between",
          gap: 16,
          flexWrap: "wrap",
          fontSize: 11,
          color: t.ink2,
          boxSizing: "border-box",
        }}
      >
        <span>
          © 2026 {resolvedTenantDisplay} · {tr("shell.footer.product")}
        </span>
        <span>
          {tr("shell.footer.operatedBy", { operator: tr("shell.operator") })}
        </span>
      </footer>
    </div>
  );
}

const controlGroupStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 8,
  flexWrap: "wrap",
  minWidth: 0,
};

const healthPillStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  border: "1px solid",
  borderRadius: 999,
  padding: "6px 10px",
  fontSize: 11,
  fontWeight: 800,
  whiteSpace: "nowrap",
};

const healthDotStyle: CSSProperties = {
  width: 6,
  height: 6,
  borderRadius: 999,
  flexShrink: 0,
};

const languageButtonStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  border: `1px solid ${t.line}`,
  borderRadius: 999,
  background: t.surface,
  color: t.ink,
  padding: "6px 10px",
  fontSize: 11,
  fontWeight: 800,
  cursor: "pointer",
};

// page header inside a web shell
export function EntPageHead({
  title,
  sub,
  back,
  actions,
  meta,
}: {
  title: ReactNode;
  sub?: ReactNode;
  back?: ReactNode;
  actions?: ReactNode;
  meta?: ReactNode;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 16,
        marginBottom: 20,
      }}
    >
      <div style={{ flex: 1 }}>
        {back && (
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              fontSize: 12,
              color: t.muted,
              marginBottom: 8,
            }}
          >
            <EIcon
              name="chevR"
              size={13}
              style={{ transform: "rotate(180deg)" }}
            />
            {back}
          </div>
        )}
        <h1
          style={{
            fontSize: 25,
            fontWeight: 800,
            letterSpacing: -0.5,
            margin: 0,
            color: t.ink,
          }}
        >
          {title}
        </h1>
        {sub && (
          <p
            style={{
              fontSize: 14,
              color: t.muted,
              margin: "6px 0 0",
              lineHeight: 1.5,
            }}
          >
            {sub}
          </p>
        )}
        {meta && (
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 8,
              marginTop: 12,
            }}
          >
            {meta}
          </div>
        )}
      </div>
      {actions && (
        <div style={{ display: "flex", gap: 10, flexShrink: 0 }}>{actions}</div>
      )}
    </div>
  );
}

// ── compact embed shell (S2) — fills the host webview viewport ────────────────
export function EnterpriseEmbedShell({
  children,
  host,
  tenantName,
  demoMode = false,
  state = "live",
  footer,
}: {
  children: ReactNode;
  host?: string | undefined;
  tenantName?: string | undefined;
  demoMode?: boolean | undefined;
  state?: "live" | "warn" | "err" | "neutral";
  footer?: ReactNode;
}) {
  const { t: tr } = useTranslation();
  const resolvedTenantName =
    tenantName?.trim() ||
    (demoMode ? enterpriseTenant.name : tr("shell.tenant.unknown"));
  const resolvedHost =
    host?.trim() ||
    (demoMode ? enterpriseTenant.appHost : tr("shell.embed.unknownHost"));
  const dotC =
    state === "live"
      ? t.success
      : state === "warn"
        ? t.warn
        : state === "err"
          ? t.danger
          : t.faint;

  return (
    <div
      style={{
        minHeight: "100vh",
        display: "flex",
        flexDirection: "column",
        background: t.bg,
        color: t.ink,
        fontFamily: t.sans,
      }}
    >
      {/* host app status bar */}
      <div
        style={{
          height: 44,
          flexShrink: 0,
          background: t.dark ? "#0B0F1A" : t.primaryHi,
          color: "#fff",
          display: "flex",
          alignItems: "flex-end",
          justifyContent: "space-between",
          padding: "0 22px 6px",
          fontSize: 12.5,
          fontWeight: 600,
        }}
      >
        <span>9:41</span>
        <span
          style={{
            display: "inline-flex",
            gap: 5,
            alignItems: "center",
            opacity: 0.9,
          }}
        >
          <EIcon name="bolt" size={12} />
          <EIcon name="shield" size={12} />
        </span>
      </div>

      {/* host app chrome */}
      <div
        style={{
          flexShrink: 0,
          background: t.dark ? "#0B0F1A" : t.primaryHi,
          color: "#fff",
          padding: "4px 12px 12px",
          display: "flex",
          alignItems: "center",
          gap: 10,
        }}
      >
        <button
          type="button"
          style={{
            width: 30,
            height: 30,
            borderRadius: 15,
            background: "rgba(255,255,255,.16)",
            border: "none",
            color: "#fff",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            cursor: "pointer",
          }}
        >
          <EIcon
            name="chevR"
            size={16}
            style={{ transform: "rotate(180deg)" }}
          />
        </button>
        <div style={{ flex: 1, lineHeight: 1.2 }}>
          <div style={{ fontSize: 14.5, fontWeight: 700 }}>
            {tr("shell.embed.title")}
          </div>
          <div style={{ fontSize: 10, opacity: 0.74 }}>
            {tr("shell.embed.subtitle", { tenant: resolvedTenantName })}
          </div>
        </div>
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            fontSize: 9.5,
            fontFamily: t.mono,
            opacity: 0.75,
            background: "rgba(255,255,255,.12)",
            padding: "4px 8px",
            borderRadius: 999,
          }}
        >
          <EIcon name="lock" size={10} />
          {resolvedHost}
        </span>
      </div>

      {/* webview surface badge */}
      <div
        style={{
          flexShrink: 0,
          display: "flex",
          alignItems: "center",
          gap: 6,
          padding: "6px 14px",
          background: t.surface,
          borderBottom: `1px solid ${t.line}`,
          fontSize: 10.5,
          color: t.muted,
        }}
      >
        <span
          style={{ width: 6, height: 6, borderRadius: 3, background: dotC }}
        />
        <span style={{ fontFamily: t.mono }}>webview</span>
        <span style={{ color: t.muted }}>
          {tr("shell.embed.status", { tenant: resolvedTenantName })}
        </span>
      </div>

      <div style={{ flex: 1, overflow: "auto" }}>{children}</div>

      {footer && (
        <div
          style={{
            flexShrink: 0,
            borderTop: `1px solid ${t.line}`,
            background: t.surface,
            padding: 14,
            display: "flex",
            flexDirection: "column",
            gap: 9,
          }}
        >
          {footer}
        </div>
      )}
    </div>
  );
}
