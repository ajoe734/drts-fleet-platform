import { CanvasCard, CanvasPageHeader } from "@drts/ui-web";
import { PortalPasswordLoginForm } from "@drts/ui-web/client";
import { buildFleetTheme } from "@/lib/fleet-portal-theme";
import { loginErrorMessage } from "@/lib/login-error-messages";
import { loginReturnPath } from "@/lib/login-return-path";
import { buildPortalAuthMessages } from "@/lib/portal-auth-messages";
import { getServerLocale } from "@/lib/server-locale";
import { t } from "@/lib/translations";

export const dynamic = "force-dynamic";

const th = buildFleetTheme();

export default async function FleetLoginPage({
  searchParams,
}: {
  searchParams?: Promise<{
    redirect_uri?: string;
    error?: string;
    session?: string;
  }>;
}) {
  const params = (await searchParams) ?? {};
  const locale = await getServerLocale();
  const retryInvitation = params.error === "INVITATION_LOGIN_RETRY";

  return (
    <main
      style={{
        minHeight: "100dvh",
        display: "grid",
        placeItems: "center",
        padding: 24,
        boxSizing: "border-box",
        background: th.bg,
        color: th.text,
        fontFamily: th.fontFamily,
      }}
    >
      <div style={{ width: "min(480px, 100%)" }}>
        <CanvasCard theme={th} style={{ padding: 28 }}>
          <CanvasPageHeader
            theme={th}
            title={t("login.title", locale)}
            subtitle={t("login.subtitle", locale)}
          />

          {params.session === "expired" && !params.error ? (
            <div
              role="status"
              style={{
                marginTop: 16,
                padding: "12px 16px",
                borderRadius: 8,
                background: th.warnBg,
                border: `1px solid ${th.warnBorder}`,
                color: th.warn,
                fontSize: 13,
                lineHeight: 1.5,
              }}
            >
              {t("login.sessionExpired", locale)}
            </div>
          ) : null}

          {params.error ? (
            <div
              role="alert"
              style={{
                marginTop: 16,
                padding: "12px 16px",
                borderRadius: 8,
                background: th.dangerBg,
                border: `1px solid ${th.dangerBorder}`,
                color: th.danger,
                fontSize: 13,
                lineHeight: 1.5,
              }}
            >
              <strong>{t("login.error.title", locale)}</strong>{" "}
              {loginErrorMessage(params.error, locale)}
            </div>
          ) : null}

          <form
            action="/api/auth/login"
            method="GET"
            style={{ marginTop: 24, display: "grid" }}
          >
            {retryInvitation ? (
              <input type="hidden" name="retry_invitation" value="1" />
            ) : (
              <input
                type="hidden"
                name="redirect_uri"
                value={loginReturnPath(params.redirect_uri)}
              />
            )}
            <button
              type="submit"
              style={{
                padding: "12px 18px",
                borderRadius: 6,
                background: th.accent,
                color: th.accentBg,
                border: "none",
                fontWeight: 700,
                fontSize: 14,
                cursor: "pointer",
              }}
            >
              {t(
                retryInvitation ? "login.retryInvitation" : "login.google",
                locale,
              )}
            </button>
          </form>

          {retryInvitation ? (
            <a
              href="/login"
              style={{
                display: "block",
                marginTop: 20,
                textAlign: "center",
                color: th.text,
              }}
            >
              {t("login.regular", locale)}
            </a>
          ) : (
            <div
              style={{
                marginTop: 20,
                paddingTop: 20,
                borderTop: `1px solid ${th.border}`,
              }}
            >
              <p
                style={{
                  fontSize: 12,
                  textTransform: "uppercase",
                  letterSpacing: "0.05em",
                  opacity: 0.7,
                }}
              >
                {t("login.password.divider", locale)}
              </p>
              <PortalPasswordLoginForm
                messages={buildPortalAuthMessages(locale)}
                endpoint="/api/auth/password-login"
                forgotPasswordHref="/forgot-password"
                successHref={loginReturnPath(params.redirect_uri)}
              />
            </div>
          )}

          <p
            style={{
              marginTop: 24,
              paddingTop: 16,
              borderTop: `1px solid ${th.border}`,
              fontSize: 12,
              color: th.textMuted,
              lineHeight: 1.6,
            }}
          >
            {t("login.securityNote", locale)}
          </p>
        </CanvasCard>
      </div>
    </main>
  );
}
