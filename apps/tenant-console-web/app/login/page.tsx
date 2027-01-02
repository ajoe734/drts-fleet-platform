import { redirect } from "next/navigation";
import {
  CanvasCard,
  CanvasPageHeader,
  CanvasPill,
  buildCanvasTheme,
} from "@drts/ui-web";
import { REALM_COLORS } from "@drts/ui-tokens";
import { getTenantSession } from "@/lib/api-client";
import { sanitizeReturnPath } from "@/lib/auth/session";
import { getServerLocale } from "@/lib/server-locale";
import { type Locale, type TranslationKey, t } from "@/lib/translations";
import { PortalLoginFormSection } from "@/components/portal-login-form";

export const dynamic = "force-dynamic";

const th = buildCanvasTheme({
  surface: "tenant",
  dark: true,
  density: "compact",
});

const LOGIN_ERROR_KEYS: Record<string, TranslationKey> = {
  AUTH_STATE_MISMATCH: "login.error.stateMismatch",
  AUTH_STATE_EXPIRED: "login.error.stateExpired",
  AUTH_LOGIN_CANCELLED: "login.error.cancelled",
  AUTH_CALLBACK_UNAVAILABLE: "login.error.unavailable",
  AUTH_SESSION_EXCHANGE_DENIED: "login.error.exchangeDenied",
};

function loginErrorMessage(error: string, locale: Locale): string {
  // `error` comes from the URL, so only the codes listed above may match.
  const key = Object.hasOwn(LOGIN_ERROR_KEYS, error)
    ? LOGIN_ERROR_KEYS[error]
    : undefined;
  return t(key ?? "login.error.default", locale);
}

export default async function LoginPage({
  searchParams,
}: {
  searchParams?: Promise<{
    redirect_uri?: string;
    return_url?: string;
    error?: string | string[];
  }>;
}) {
  const session = await getTenantSession();
  const params = (await searchParams) ?? {};
  const rawRedirectUri = params.redirect_uri || params.return_url || "/";
  const sanitizedRedirect = sanitizeReturnPath(rawRedirectUri);

  if (session) {
    redirect(sanitizedRedirect);
  }

  const locale = await getServerLocale();
  const tenantColors = REALM_COLORS.tenant.dark;
  const error = Array.isArray(params.error) ? params.error[0] : params.error;

  return (
    <main
      style={{
        minHeight: "100dvh",
        display: "grid",
        placeItems: "center",
        padding: 24,
        background: th.bg,
        color: th.text,
        fontFamily: '"Inter", "Noto Sans TC", system-ui, sans-serif',
      }}
    >
      <style>{`#tenant_id:focus-visible { outline: 2px solid ${tenantColors.fg}; outline-offset: 2px; }`}</style>
      <div style={{ width: "min(520px, 100%)", display: "grid", gap: 20 }}>
        <CanvasCard theme={th} style={{ padding: 28 }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              marginBottom: 16,
            }}
          >
            <CanvasPill
              theme={th}
              tone="neutral"
              style={{
                background: tenantColors.bg,
                color: tenantColors.fg,
                borderColor: tenantColors.border,
                fontWeight: 700,
              }}
            >
              {t("login.realm.tenant", locale)}
            </CanvasPill>
          </div>

          <CanvasPageHeader
            theme={th}
            title={t("login.title", locale)}
            subtitle={t("login.subtitle", locale)}
          />

          {error ? (
            <div
              role="alert"
              style={{
                marginTop: 16,
                padding: "12px 16px",
                borderRadius: 8,
                background: "rgba(248, 113, 113, 0.12)",
                border: "1px solid rgba(252, 165, 165, 0.34)",
                color: "#FCA5A5",
                fontSize: 13,
                lineHeight: 1.5,
              }}
            >
              {loginErrorMessage(error, locale)}
            </div>
          ) : null}

          <form
            action="/api/auth/tenant/login"
            method="GET"
            style={{ marginTop: 24, display: "grid", gap: 16 }}
          >
            <input
              type="hidden"
              name="redirect_uri"
              value={sanitizedRedirect}
            />

            <div style={{ display: "grid", gap: 6 }}>
              <label
                htmlFor="tenant_id"
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: th.textMuted,
                  textTransform: "uppercase",
                  letterSpacing: "0.05em",
                }}
              >
                {t("login.tenantIdLabel", locale)}
              </label>
              <input
                id="tenant_id"
                name="tenant_id"
                type="text"
                placeholder={t("login.tenantIdPlaceholder", locale)}
                style={{
                  background: th.surfaceLo,
                  border: `1px solid ${th.border}`,
                  borderRadius: 6,
                  padding: "10px 12px",
                  color: th.text,
                  fontSize: 13,
                }}
              />
            </div>

            <button
              type="submit"
              style={{
                marginTop: 8,
                padding: "12px 18px",
                borderRadius: 6,
                background: tenantColors.fg,
                color: "#0F2A28",
                border: "none",
                fontWeight: 700,
                fontSize: 14,
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
                transition: "opacity 0.15s ease",
              }}
            >
              {t("login.submit", locale)}
            </button>
          </form>

          <PortalLoginFormSection
            locale={locale}
            redirectUri={sanitizedRedirect}
          />

          <div
            style={{
              marginTop: 24,
              paddingTop: 16,
              borderTop: `1px solid ${th.border}`,
              fontSize: 12,
              color: th.textMuted,
              lineHeight: 1.6,
            }}
          >
            <p>{t("login.securityNote", locale)}</p>
          </div>
        </CanvasCard>
      </div>
    </main>
  );
}
