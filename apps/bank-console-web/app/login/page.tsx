import Link from "next/link";
import {
  BANK_DEMO_TENANTS,
  getBankTenantName,
  getBankTenantShortName,
  resolveBankDemoTenant,
  resolveLocale,
} from "@/lib/demo-tenants";
import { type Locale, type TranslationKey, t } from "@/lib/translations";

const ACCOUNT_PERSONAS = [
  {
    key: "programAdmin",
    role: "bank_program_admin",
  },
  {
    key: "opsViewer",
    role: "bank_ops_viewer",
  },
  {
    key: "finance",
    role: "bank_finance",
  },
] as const;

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
    bank?: string | string[];
    locale?: string | string[];
    error?: string | string[];
  }>;
}) {
  const params = await searchParams;
  const locale = resolveLocale(params?.locale);
  const activeBank = resolveBankDemoTenant(params?.bank);
  const error = Array.isArray(params?.error) ? params.error[0] : params?.error;

  return (
    <div className="page-shell login-page">
      <section className="login-hero">
        <span className="eyebrow">{t("login.eyebrow", locale)}</span>
        <h1>{t("login.title", locale)}</h1>
        <p>{t("login.lead", locale)}</p>
        {error ? (
          <div className="callout-panel is-warning" role="alert">
            <strong>{loginErrorMessage(error, locale)}</strong>
          </div>
        ) : null}
        <div className="callout-panel">
          <strong>{t("login.signedOutNotice", locale)}</strong>
        </div>
      </section>

      <section className="surface-grid surface-grid-wide">
        <article className="surface-card">
          <span className="surface-kicker">
            {t("login.chooseBank", locale)}
          </span>
          <div className="login-bank-grid">
            {Object.values(BANK_DEMO_TENANTS).map((bank) => (
              <Link
                aria-current={
                  bank.code === activeBank.code ? "page" : undefined
                }
                className="login-bank-card"
                href={`/login?bank=${bank.code}&locale=${locale}`}
                key={bank.code}
              >
                <strong>{getBankTenantName(bank, locale)}</strong>
                <span>{bank.issuerCode}</span>
              </Link>
            ))}
          </div>
        </article>

        <article className="surface-card">
          <span className="surface-kicker">
            {t("login.chooseAccount", locale)}
          </span>
          <div className="login-account-grid">
            {ACCOUNT_PERSONAS.map((persona) => (
              <form action="/api/auth/login" method="POST" key={persona.key}>
                <input type="hidden" name="bank" value={activeBank.code} />
                <input type="hidden" name="locale" value={locale} />
                <input type="hidden" name="role" value={persona.role} />
                <button type="submit" className="login-account-card">
                  <span>{getBankTenantShortName(activeBank, locale)}</span>
                  <strong>{t(`login.${persona.key}`, locale)}</strong>
                  <small>{t("login.demoPersona", locale)}</small>
                  <em>{t("login.signIn", locale)}</em>
                </button>
              </form>
            ))}
          </div>
        </article>
      </section>

      <section className="callout-panel is-warning">
        <strong>{t("login.securityNoteTitle", locale)}</strong>
        <p>{t("login.securityNoteBody", locale)}</p>
      </section>
    </div>
  );
}
