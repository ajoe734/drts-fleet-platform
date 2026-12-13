import type { CSSProperties, ReactNode } from "react";
import {
  getProgramChromeVars,
  type PartnerProgramTheme,
} from "@/lib/program-theme";
import { t as translate, type Locale } from "@/lib/translations";

// The site recognizes legacy segments for inbound links. Only the banking-app
// embed renders reference screens. All site decisions come from the booking flow.
export const PARTNER_PROGRAM_SCREENS = [
  {
    id: "landing",
    segment: "landing",
    label: "入口",
    eyebrow: "PB_Landing",
    summary: "品牌入口 hero、額度餘額與服務選單。",
  },
  {
    id: "eligibility",
    segment: "eligibility",
    label: "資格確認",
    eyebrow: "PB_Eligibility",
    summary: "首次使用的權益確認與授權同意。",
  },
  {
    id: "insurance_policy",
    segment: "insurance_policy",
    label: "保單驗證",
    eyebrow: "PB_InsBlocked",
    summary: "保單未通過核驗，理賠代步仍維持封鎖。",
  },
  {
    id: "insurance_replacement_vehicle",
    segment: "insurance_replacement_vehicle",
    label: "代步車權益",
    eyebrow: "PB_InsBlocked",
    summary: "代步車型或保障窗未核定，無法建立代步行程。",
  },
  {
    id: "insurance_roster",
    segment: "insurance_roster",
    label: "乘客名單",
    eyebrow: "PB_InsBlocked",
    summary: "理賠案件乘客名單未對齊，需先修正保險名單資料。",
  },
  {
    id: "insurance_pending",
    segment: "insurance_pending",
    label: "理賠審核中",
    eyebrow: "PB_InsBlocked",
    summary: "理賠案件尚在審核流程，代步權益未開通。",
  },
  {
    id: "insurance_missing",
    segment: "insurance_missing",
    label: "查無案件",
    eyebrow: "PB_InsBlocked",
    summary: "保單或理賠參照查無對應案件，需重新確認資料。",
  },
  {
    id: "insurance_expired",
    segment: "insurance_expired",
    label: "保障已逾期",
    eyebrow: "PB_InsBlocked",
    summary: "代步保障期間已結束，本案無法再建立新行程。",
  },
  {
    id: "insurance_cancelled",
    segment: "insurance_cancelled",
    label: "案件已結案",
    eyebrow: "PB_InsBlocked",
    summary: "理賠案件已取消或結清，代步權益同步關閉。",
  },
  {
    id: "review",
    segment: "review",
    label: "下單前確認",
    eyebrow: "PB_Review",
    summary: "上下車、時間、服務與費用 / 額度彙整。",
  },
  {
    id: "success",
    segment: "success",
    label: "預約成功",
    eyebrow: "PB_Success",
    summary: "預約成立、訂單編號與後續指引。",
  },
  {
    id: "tracking",
    segment: "tracking",
    label: "行程追蹤",
    eyebrow: "PB_Tracking",
    summary: "駕駛資訊、即時位置與行程明細。",
  },
  {
    id: "error",
    segment: "error",
    label: "發生錯誤",
    eyebrow: "PB_Error",
    summary: "可重試的錯誤狀態與客服入口。",
  },
  {
    id: "manual_review",
    segment: "manual-review",
    label: "人工審查",
    eyebrow: "PB_ManualReview",
    summary: "資格送人工審查的等待狀態。",
  },
  {
    id: "embed_handoff",
    segment: "embed-handoff",
    label: translate("program.screen.embed_handoff.label"),
    eyebrow: "PB_EmbedHandoff",
    summary: translate("program.screen.embed_handoff.summary"),
  },
  {
    id: "embed_reauth",
    segment: "embed-reauth",
    label: translate("program.screen.embed_reauth.label"),
    eyebrow: "PB_EmbedReauth",
    summary: translate("program.screen.embed_reauth.summary"),
  },
  {
    id: "embed_unsupported",
    segment: "embed-unsupported",
    label: translate("program.screen.embed_unsupported.label"),
    eyebrow: "PB_EmbedUnsupported",
    summary: translate("program.screen.embed_unsupported.summary"),
  },
  {
    id: "embed_consent",
    segment: "embed-consent",
    label: translate("program.screen.embed_consent.label"),
    eyebrow: "PB_EmbedConsent",
    summary: translate("program.screen.embed_consent.summary"),
  },
  {
    id: "embed_fallback",
    segment: "embed-fallback",
    label: translate("program.screen.embed_fallback.label"),
    eyebrow: "PB_EmbedFallback",
    summary: translate("program.screen.embed_fallback.summary"),
  },
] as const;

export type PartnerProgramScreenId =
  (typeof PARTNER_PROGRAM_SCREENS)[number]["id"];

type ProgramScreenMeta = (typeof PARTNER_PROGRAM_SCREENS)[number];
type ProgramScreenCopy = {
  label: string;
  summary: string;
};
export type PartnerProgramSurfaceKind = "site" | "embed";

const screenById = Object.fromEntries(
  PARTNER_PROGRAM_SCREENS.map((screen) => [screen.id, screen]),
) as Record<PartnerProgramScreenId, ProgramScreenMeta>;

const screenBySegment = Object.fromEntries(
  PARTNER_PROGRAM_SCREENS.map((screen) => [screen.segment, screen]),
) as Record<string, ProgramScreenMeta>;

export function listProgramScreens(): ReadonlyArray<ProgramScreenMeta> {
  return PARTNER_PROGRAM_SCREENS;
}

const INSURANCE_ONLY_SCREEN_IDS = new Set<PartnerProgramScreenId>([
  "insurance_policy",
  "insurance_replacement_vehicle",
  "insurance_roster",
  "insurance_pending",
  "insurance_missing",
  "insurance_expired",
  "insurance_cancelled",
]);

const CARD_ONLY_SCREEN_IDS = new Set<PartnerProgramScreenId>([
  "embed_handoff",
  "embed_reauth",
  "embed_unsupported",
  "embed_consent",
  "embed_fallback",
]);

export function listProgramScreensForTheme(
  theme: PartnerProgramTheme,
  surface: PartnerProgramSurfaceKind = "site",
): ReadonlyArray<ProgramScreenMeta> {
  if (surface === "embed") {
    if (theme.kind !== "card") {
      return [];
    }
    return PARTNER_PROGRAM_SCREENS.filter((screen) =>
      CARD_ONLY_SCREEN_IDS.has(screen.id),
    );
  }

  if (theme.kind === "insurance") {
    return PARTNER_PROGRAM_SCREENS.filter(
      (screen) => !CARD_ONLY_SCREEN_IDS.has(screen.id),
    );
  }
  if (theme.kind === "card") {
    return PARTNER_PROGRAM_SCREENS.filter(
      (screen) =>
        !INSURANCE_ONLY_SCREEN_IDS.has(screen.id) &&
        !CARD_ONLY_SCREEN_IDS.has(screen.id),
    );
  }
  return PARTNER_PROGRAM_SCREENS.filter(
    (screen) =>
      !INSURANCE_ONLY_SCREEN_IDS.has(screen.id) &&
      !CARD_ONLY_SCREEN_IDS.has(screen.id),
  );
}

export function isPartnerProgramScreenId(
  value: string,
): value is PartnerProgramScreenId {
  return value in screenById;
}

export function getProgramScreenMeta(
  screen: PartnerProgramScreenId,
): ProgramScreenMeta {
  return screenById[screen];
}

function getProgramScreenCopy(
  screen: PartnerProgramScreenId,
  locale: Locale,
): ProgramScreenCopy {
  return {
    label: translate(`program.screen.${screen}.label`, undefined, locale),
    summary: translate(`program.screen.${screen}.summary`, undefined, locale),
  };
}

/** Resolve a URL segment (e.g. `manual-review`) to a screen id. */
export function resolveProgramScreenSegment(
  segment: string,
): PartnerProgramScreenId | undefined {
  return screenBySegment[segment]?.id;
}

export function getProgramScreenHref(
  basePath: string,
  screen: PartnerProgramScreenId,
): string {
  return `${basePath}/${getProgramScreenMeta(screen).segment}`;
}

type ScreenTone = "neutral" | "primary" | "accent" | "success" | "danger";
type CardEmbedScreenId = Extract<
  PartnerProgramScreenId,
  | "embed_handoff"
  | "embed_reauth"
  | "embed_unsupported"
  | "embed_consent"
  | "embed_fallback"
>;

function getLocalizedProgramTheme(
  theme: PartnerProgramTheme,
  locale: Locale,
): PartnerProgramTheme {
  if (locale === "zh") {
    return theme;
  }

  const copy: Record<
    PartnerProgramTheme["kind"],
    Pick<
      PartnerProgramTheme,
      | "issuerName"
      | "programLabel"
      | "programName"
      | "landingSubtitle"
      | "benefitNoun"
      | "ctaLabel"
    >
  > = {
    card: {
      issuerName: theme.issuerLabel + " Bank",
      programLabel: "Credit-card airport transfer",
      programName: "Cardholder airport concierge",
      landingSubtitle: "Exclusive airport transfer benefit",
      benefitNoun: "included rides",
      ctaLabel: "Book airport transfer",
    },
    insurance: {
      issuerName: "Tailspin Insurance",
      programLabel: "Insurance replacement mobility",
      programName: "Claim replacement ride",
      landingSubtitle: "Replacement mobility during claim handling",
      benefitNoun: "claim allowance",
      ctaLabel: "Request replacement ride",
    },
    travel: {
      issuerName: "AdventureWorks Travel",
      programLabel: "Travel agency group transfer",
      programName: "Group transfer",
      landingSubtitle: "Airport and hotel transfer for tour groups",
      benefitNoun: "group seats",
      ctaLabel: "Confirm seats and book",
    },
  };

  return {
    ...theme,
    ...copy[theme.kind],
    hotline: {
      ...theme.hotline,
      label: "Hotline",
      note: "Partner support desk",
    },
  };
}

function toneStyle(
  theme: PartnerProgramTheme,
  tone: ScreenTone,
): CSSProperties {
  switch (tone) {
    case "success":
      return {
        color: "#166534",
        background: "#f0fdf4",
        border: "1px solid #bbf7d0",
      };
    case "danger":
      return {
        color: "#b91c1c",
        background: "#fef2f2",
        border: "1px solid #fecaca",
      };
    case "accent":
      return {
        color: theme.primaryDark,
        background: theme.surface.bg,
        border: `1px solid ${theme.surface.border}`,
      };
    case "primary":
      return {
        color: theme.primary,
        background: theme.surface.bg,
        border: `1px solid ${theme.surface.border}`,
      };
    default:
      return {
        color: "#56657f",
        background: "#f1f3f8",
        border: "1px solid #dde3ec",
      };
  }
}

function Card({
  title,
  children,
  style,
}: {
  title?: string;
  children: ReactNode;
  style?: CSSProperties;
}) {
  return (
    <section
      style={{
        borderRadius: "16px",
        border: "1px solid #e5e7eb",
        background: "#ffffff",
        overflow: "hidden",
        ...style,
      }}
    >
      {title ? (
        <header
          style={{
            padding: "12px 16px 10px",
            borderBottom: "1px solid #f1f3f8",
            fontSize: "13px",
            fontWeight: 700,
            color: "#0e1424",
          }}
        >
          {title}
        </header>
      ) : null}
      <div style={{ padding: "16px" }}>{children}</div>
    </section>
  );
}

function Row({
  label,
  value,
  mono,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div
      style={{
        display: "flex",
        justifyContent: "space-between",
        gap: "12px",
        padding: "8px 0",
        borderBottom: "1px dashed #f1f3f8",
        fontSize: "13px",
      }}
    >
      <span style={{ color: "#56657f" }}>{label}</span>
      <span
        style={{
          color: "#0e1424",
          fontFamily: mono
            ? '"JetBrains Mono", ui-monospace, monospace'
            : "inherit",
          fontWeight: mono ? 600 : 500,
          textAlign: "right",
        }}
      >
        {value}
      </span>
    </div>
  );
}

function Button({
  theme,
  label,
  href,
  primary,
}: {
  theme: PartnerProgramTheme;
  label: string;
  href?: string;
  primary?: boolean;
}) {
  const style: CSSProperties = {
    width: "100%",
    minHeight: "46px",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: "12px",
    border: primary ? `1px solid ${theme.primary}` : "1px solid #d2d8e2",
    background: primary ? theme.primary : "#ffffff",
    color: primary ? "#ffffff" : "#0e1424",
    fontSize: "14px",
    fontWeight: 700,
    textDecoration: "none",
  };
  if (href) {
    return (
      <a href={href} style={style}>
        {label}
      </a>
    );
  }
  return <div style={style}>{label}</div>;
}

function Chip({
  theme,
  tone,
  label,
}: {
  theme: PartnerProgramTheme;
  tone: ScreenTone;
  label: string;
}) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        padding: "4px 9px",
        borderRadius: "999px",
        fontSize: "11px",
        fontWeight: 700,
        ...toneStyle(theme, tone),
      }}
    >
      {label}
    </span>
  );
}

function EmbedStateIcon({
  kind,
  theme,
}: {
  kind: "shield" | "clock" | "blocked" | "link";
  theme: PartnerProgramTheme;
}) {
  if (kind === "shield") {
    return (
      <svg
        width="28"
        height="28"
        viewBox="0 0 24 24"
        fill="none"
        stroke={theme.primary}
        strokeWidth="2"
      >
        <path d="M12 2l8 4v6c0 5-3.5 8-8 10-4.5-2-8-5-8-10V6z" />
        <path d="M9 12l2 2 4-4" />
      </svg>
    );
  }
  if (kind === "clock") {
    return (
      <svg
        width="28"
        height="28"
        viewBox="0 0 24 24"
        fill="none"
        stroke="#b45309"
        strokeWidth="2"
      >
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </svg>
    );
  }
  if (kind === "blocked") {
    return (
      <svg
        width="28"
        height="28"
        viewBox="0 0 24 24"
        fill="none"
        stroke="#b42318"
        strokeWidth="2"
      >
        <circle cx="12" cy="12" r="9" />
        <path d="M6 6l12 12" />
      </svg>
    );
  }
  return (
    <svg
      width="28"
      height="28"
      viewBox="0 0 24 24"
      fill="none"
      stroke="#56657f"
      strokeWidth="2"
    >
      <path d="M10 14L21 3M21 3h-6M21 3v6" />
      <path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5" />
    </svg>
  );
}

function EmbedChrome({
  theme,
  locale,
  host,
  state,
  children,
  footer,
}: {
  theme: PartnerProgramTheme;
  locale: Locale;
  host?: string;
  state: "live" | "warn" | "err" | "neutral";
  children: ReactNode;
  footer?: ReactNode;
}) {
  const dot =
    state === "live"
      ? "#16a34a"
      : state === "warn"
        ? "#d97706"
        : state === "err"
          ? "#dc2626"
          : "#94a3b8";

  return (
    <div
      style={{
        borderRadius: "18px",
        overflow: "hidden",
        border: "1px solid #d8dee8",
        background: "#eef1f7",
      }}
    >
      <div
        style={{
          background: theme.primaryDark,
          color: "#ffffff",
          padding: "10px 14px 11px",
          display: "flex",
          alignItems: "center",
          gap: "9px",
        }}
      >
        <div
          style={{
            width: "28px",
            height: "28px",
            borderRadius: "999px",
            background: "rgba(255,255,255,.14)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
          >
            <path d="M15 6l-6 6 6 6" />
          </svg>
        </div>
        <div style={{ flex: 1, lineHeight: 1.2 }}>
          <div style={{ fontSize: "13.5px", fontWeight: 700 }}>
            {translate("program.embed.chrome.title", undefined, locale)}
          </div>
          <div style={{ fontSize: "10px", opacity: 0.72 }}>
            {translate(
              "program.embed.chrome.subtitle",
              { issuer: theme.issuerName },
              locale,
            )}
          </div>
        </div>
        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "4px",
            fontSize: "9.5px",
            fontFamily: '"JetBrains Mono", ui-monospace, monospace',
            opacity: 0.72,
            background: "rgba(255,255,255,.1)",
            padding: "4px 8px",
            borderRadius: "999px",
          }}
        >
          <svg
            width="10"
            height="10"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
          >
            <rect x="4" y="11" width="16" height="9" rx="2" />
            <path d="M8 11V8a4 4 0 0 1 8 0v3" />
          </svg>
          {host ?? theme.host}
        </div>
      </div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "6px",
          padding: "6px 14px",
          background: "#ffffff",
          borderBottom: "1px solid #e8ecf3",
          fontSize: "10.5px",
          color: "#56657f",
        }}
      >
        <span
          style={{
            width: "6px",
            height: "6px",
            borderRadius: "999px",
            background: dot,
          }}
        />
        <span
          style={{ fontFamily: '"JetBrains Mono", ui-monospace, monospace' }}
        >
          {translate("program.embed.chrome.webview", undefined, locale)}
        </span>
        <span style={{ color: "#9ca3af" }}>
          {translate(
            "program.embed.chrome.embeddedIn",
            { issuer: theme.issuerLabel },
            locale,
          )}
        </span>
      </div>
      <div style={{ display: "grid", gap: "12px", padding: "16px" }}>
        {children}
      </div>
      {footer ? (
        <div
          style={{
            display: "grid",
            gap: "10px",
            padding: "0 16px 16px",
            background: "#eef1f7",
          }}
        >
          {footer}
        </div>
      ) : null}
    </div>
  );
}

function TokenRow({
  label,
  code,
  value,
  ok,
}: {
  label: string;
  code: string;
  value: string;
  ok: boolean;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: "10px",
        padding: "9px 0",
        borderBottom: "1px dashed #f1f3f8",
      }}
    >
      <div
        style={{
          width: "18px",
          height: "18px",
          borderRadius: "999px",
          background: ok ? "#f0fdf4" : "#fef2f2",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        {ok ? (
          <svg
            width="11"
            height="11"
            viewBox="0 0 24 24"
            fill="none"
            stroke="#15803d"
            strokeWidth="3"
          >
            <path d="M5 12l5 5L20 7" />
          </svg>
        ) : (
          <svg
            width="11"
            height="11"
            viewBox="0 0 24 24"
            fill="none"
            stroke="#dc2626"
            strokeWidth="3"
          >
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        )}
      </div>
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: "12.5px", color: "#0e1424", fontWeight: 500 }}>
          {label}
        </div>
        <div
          style={{
            fontFamily: '"JetBrains Mono", ui-monospace, monospace',
            fontSize: "9.5px",
            color: "#9ca3af",
          }}
        >
          {code}
        </div>
      </div>
      <span
        style={{
          fontSize: "12px",
          fontFamily: '"JetBrains Mono", ui-monospace, monospace',
          color: ok ? "#0e1424" : "#dc2626",
        }}
      >
        {value}
      </span>
    </div>
  );
}

function renderScreen(
  rawTheme: PartnerProgramTheme,
  screen: PartnerProgramScreenId,
  basePath: string,
  locale: Locale,
): ReactNode {
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(key, params, locale);
  const theme = getLocalizedProgramTheme(rawTheme, locale);
  const s = (zh: string, en: string) => (locale === "zh" ? zh : en);
  const siteBasePath = basePath.endsWith("/embed")
    ? `${basePath.slice(0, -"/embed".length)}/site`
    : basePath;
  const reviewHref = getProgramScreenHref(siteBasePath, "review");
  const landingHref = getProgramScreenHref(siteBasePath, "landing");
  if (CARD_ONLY_SCREEN_IDS.has(screen) && theme.kind === "card") {
    const embedScreen = screen as CardEmbedScreenId;
    const officialSite = `https://${theme.host}`;

    if (embedScreen === "embed_handoff") {
      return (
        <EmbedChrome
          theme={theme}
          locale={locale}
          state="live"
          footer={
            <Button
              theme={theme}
              label={t("program.embed.handoff.cta")}
              href={reviewHref}
              primary
            />
          }
        >
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: "10px",
              padding: "10px 0 2px",
            }}
          >
            <div
              style={{
                width: "56px",
                height: "56px",
                borderRadius: "999px",
                background: `${theme.primary}14`,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <EmbedStateIcon kind="shield" theme={theme} />
            </div>
            <div style={{ fontSize: "16px", fontWeight: 700 }}>
              {t("program.embed.handoff.title")}
            </div>
            <Chip
              theme={theme}
              tone="success"
              label={t("program.embed.handoff.badge")}
            />
          </div>
          <Card title={t("program.embed.handoff.cardTitle")}>
            <TokenRow
              label={t("program.embed.handoff.signature")}
              code="issuer_signature"
              value="valid"
              ok
            />
            <TokenRow
              label={t("program.embed.handoff.identity")}
              code="cardholder_resolved"
              value={t("program.demo.rider.card")}
              ok
            />
            <TokenRow
              label={t("program.embed.handoff.token")}
              code="ref_token"
              value="tok_••••_9F2"
              ok
            />
            <div style={{ marginTop: "4px" }}>
              <Row
                label={t("program.embed.handoff.benefit")}
                value={t("program.embed.handoff.benefitValue")}
              />
            </div>
          </Card>
          <Card
            style={{
              borderColor: theme.surface.border,
              background: theme.surface.bg,
            }}
          >
            <div
              style={{ fontSize: "11.5px", color: "#0e1424", lineHeight: 1.5 }}
            >
              {t("program.embed.handoff.note")}
            </div>
          </Card>
        </EmbedChrome>
      );
    }

    if (embedScreen === "embed_reauth") {
      return (
        <EmbedChrome
          theme={theme}
          locale={locale}
          state="warn"
          footer={
            <>
              <Button
                theme={theme}
                label={t("program.embed.reauth.primary")}
                href={landingHref}
                primary
              />
              <Button
                theme={theme}
                label={t("program.embed.reauth.secondary")}
                href={landingHref}
              />
            </>
          }
        >
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: "10px",
              padding: "10px 0 2px",
            }}
          >
            <div
              style={{
                width: "56px",
                height: "56px",
                borderRadius: "999px",
                background: "#fffbeb",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <EmbedStateIcon kind="clock" theme={theme} />
            </div>
            <div style={{ fontSize: "16px", fontWeight: 700 }}>
              {t("program.embed.reauth.title")}
            </div>
            <Chip
              theme={theme}
              tone="accent"
              label={t("program.embed.reauth.badge")}
            />
          </div>
          <Card title={t("program.embed.reauth.cardTitle")}>
            <TokenRow
              label={t("program.embed.reauth.session")}
              code="issuer_session"
              value="expired"
              ok={false}
            />
            <TokenRow
              label={t("program.embed.reauth.token")}
              code="ref_token"
              value="stale"
              ok={false}
            />
          </Card>
          <Card style={{ borderColor: theme.surface.border }}>
            <div
              style={{ fontSize: "12.5px", color: "#0e1424", lineHeight: 1.6 }}
            >
              {t("program.embed.reauth.message", { issuer: theme.issuerName })}
            </div>
          </Card>
        </EmbedChrome>
      );
    }

    if (embedScreen === "embed_unsupported") {
      return (
        <EmbedChrome
          theme={theme}
          locale={locale}
          host="unknown-host.example"
          state="err"
          footer={
            <Button
              theme={theme}
              label={t("program.embed.unsupported.primary")}
              href={officialSite}
              primary
            />
          }
        >
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: "10px",
              padding: "10px 0 2px",
            }}
          >
            <div
              style={{
                width: "56px",
                height: "56px",
                borderRadius: "999px",
                background: "#fee4e2",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <EmbedStateIcon kind="blocked" theme={theme} />
            </div>
            <div style={{ fontSize: "16px", fontWeight: 700 }}>
              {t("program.embed.unsupported.title")}
            </div>
            <Chip
              theme={theme}
              tone="danger"
              label={t("program.embed.unsupported.badge")}
            />
          </div>
          <Card title={t("program.embed.unsupported.reasonTitle")}>
            <div
              style={{ fontSize: "13px", color: "#0e1424", lineHeight: 1.6 }}
            >
              {t("program.embed.unsupported.reason")}
            </div>
          </Card>
          <Card title={t("program.embed.unsupported.detectTitle")}>
            <TokenRow
              label={t("program.embed.unsupported.host")}
              code="origin_host"
              value={s("未授權", "Unauthorized")}
              ok={false}
            />
            <TokenRow
              label={t("program.embed.unsupported.signature")}
              code="issuer_signature"
              value={s("缺少", "Missing")}
              ok={false}
            />
          </Card>
          <div
            style={{ fontSize: "11.5px", color: "#56657f", lineHeight: 1.55 }}
          >
            {t("program.embed.unsupported.note", { issuer: theme.issuerName })}
          </div>
        </EmbedChrome>
      );
    }

    if (embedScreen === "embed_consent") {
      const scopes = [
        {
          title: t("program.embed.consent.scope.identity.title"),
          body: t("program.embed.consent.scope.identity.body"),
          code: "identity.read",
        },
        {
          title: t("program.embed.consent.scope.trip.title"),
          body: t("program.embed.consent.scope.trip.body"),
          code: "trip.share",
        },
        {
          title: t("program.embed.consent.scope.billing.title"),
          body: t("program.embed.consent.scope.billing.body"),
          code: "billing.link",
        },
      ] as const;

      return (
        <EmbedChrome
          theme={theme}
          locale={locale}
          state="live"
          footer={
            <>
              <Button
                theme={theme}
                label={t("program.embed.consent.primary")}
                href={reviewHref}
                primary
              />
              <Button
                theme={theme}
                label={t("program.embed.consent.secondary")}
                href={landingHref}
              />
            </>
          }
        >
          <div style={{ padding: "6px 0 2px" }}>
            <div style={{ fontSize: "17px", fontWeight: 700 }}>
              {t("program.embed.consent.title")}
            </div>
            <div
              style={{ fontSize: "12.5px", color: "#56657f", marginTop: "4px" }}
            >
              {t("program.embed.consent.subtitle")}
            </div>
          </div>
          <Card>
            {scopes.map((scope, index) => (
              <div
                key={scope.code}
                style={{
                  display: "flex",
                  gap: "12px",
                  padding: "11px 0",
                  borderBottom:
                    index < scopes.length - 1
                      ? "1px dashed #f1f3f8"
                      : "1px solid transparent",
                }}
              >
                <div
                  style={{
                    width: "20px",
                    height: "20px",
                    borderRadius: "5px",
                    background: theme.primary,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                    marginTop: "1px",
                  }}
                >
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="#ffffff"
                    strokeWidth="3"
                  >
                    <path d="M5 12l5 5L20 7" />
                  </svg>
                </div>
                <div style={{ flex: 1 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "7px",
                    }}
                  >
                    <span style={{ fontSize: "13px", fontWeight: 600 }}>
                      {scope.title}
                    </span>
                    <span
                      style={{
                        fontFamily: '"JetBrains Mono", ui-monospace, monospace',
                        fontSize: "9.5px",
                        color: "#9ca3af",
                      }}
                    >
                      {scope.code}
                    </span>
                  </div>
                  <div
                    style={{
                      fontSize: "11.5px",
                      color: "#56657f",
                      marginTop: "2px",
                    }}
                  >
                    {scope.body}
                  </div>
                </div>
              </div>
            ))}
          </Card>
          <Card
            style={{
              borderColor: theme.surface.border,
              background: theme.surface.bg,
            }}
          >
            <div
              style={{ fontSize: "11.5px", color: "#0e1424", lineHeight: 1.5 }}
            >
              {t("program.embed.consent.note", { issuer: theme.issuerName })}
            </div>
          </Card>
        </EmbedChrome>
      );
    }

    return (
      <EmbedChrome
        theme={theme}
        locale={locale}
        state="neutral"
        footer={
          <>
            <Button
              theme={theme}
              label={t("program.embed.fallback.primary")}
              href={officialSite}
              primary
            />
            <Button
              theme={theme}
              label={t("program.embed.fallback.secondary")}
              href={landingHref}
            />
          </>
        }
      >
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: "10px",
            padding: "10px 0 2px",
          }}
        >
          <div
            style={{
              width: "56px",
              height: "56px",
              borderRadius: "999px",
              background: "#f1f3f8",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <EmbedStateIcon kind="link" theme={theme} />
          </div>
          <div style={{ fontSize: "16px", fontWeight: 700 }}>
            {t("program.embed.fallback.title")}
          </div>
          <Chip
            theme={theme}
            tone="neutral"
            label={t("program.embed.fallback.badge")}
          />
        </div>
        <Card title={t("program.embed.fallback.nextTitle")}>
          <div style={{ fontSize: "13px", color: "#0e1424", lineHeight: 1.6 }}>
            {t("program.embed.fallback.nextBody")}
          </div>
        </Card>
        <Card>
          <Row
            label={t("program.embed.fallback.site")}
            value={theme.host}
            mono
          />
          <Row
            label={t("program.embed.fallback.method")}
            value={t("program.embed.fallback.methodValue")}
          />
          <Row
            label={t("program.embed.fallback.security")}
            value={t("program.embed.fallback.securityValue")}
          />
        </Card>
      </EmbedChrome>
    );
  }

  return null;
}

export function ProgramBookingFlow({
  theme,
  screen,
  basePath,
  locale,
  surface,
}: {
  theme: PartnerProgramTheme;
  screen: PartnerProgramScreenId;
  basePath: string;
  locale: Locale;
  surface: "embed";
}) {
  const localizedTheme = getLocalizedProgramTheme(theme, locale);
  const visibleScreens = listProgramScreensForTheme(localizedTheme, surface);
  const activeCopy = getProgramScreenCopy(screen, locale);

  return (
    <div
      style={{
        ...getProgramChromeVars(theme),
        display: "grid",
        gap: "18px",
        background: theme.chrome.pageBackground,
        color: theme.chrome.pageForeground,
        borderRadius: "20px",
        padding: "20px",
        border: `1px solid ${theme.chrome.panelBorder}`,
      }}
      data-program-kind={theme.kind}
      data-program-surface={surface}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: "8px",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <div
          style={{
            fontSize: "12px",
            letterSpacing: "0.14em",
            textTransform: "uppercase",
            color: theme.primary,
            fontWeight: 800,
          }}
        >
          {localizedTheme.programLabel}
        </div>
        <Chip
          theme={theme}
          tone="primary"
          label={`program: ${theme.kind} · ${surface}`}
        />
      </div>

      <nav style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
        {visibleScreens.map((meta) => {
          const isActive = meta.id === screen;
          const copy = getProgramScreenCopy(meta.id, locale);
          return (
            <a
              key={meta.id}
              href={getProgramScreenHref(basePath, meta.id)}
              style={{
                textDecoration: "none",
                display: "grid",
                gap: "2px",
                minWidth: "104px",
                padding: "8px 12px",
                borderRadius: "12px",
                border: isActive
                  ? `1px solid ${theme.primary}`
                  : "1px solid rgba(15, 23, 42, 0.10)",
                background: isActive ? theme.surface.bg : "#ffffff",
                color: "#0e1424",
              }}
            >
              <span
                style={{
                  fontSize: "10px",
                  fontWeight: 700,
                  letterSpacing: "0.06em",
                  color: isActive ? theme.primary : "#64748b",
                }}
              >
                {meta.eyebrow}
              </span>
              <span style={{ fontSize: "13px", fontWeight: 800 }}>
                {copy.label}
              </span>
            </a>
          );
        })}
      </nav>

      <div
        style={{
          fontSize: "13px",
          lineHeight: 1.6,
          color: theme.chrome.pageMuted,
        }}
      >
        {activeCopy.summary}
      </div>

      <div
        style={{
          display: "grid",
          gap: "12px",
          maxWidth: "420px",
          width: "100%",
        }}
      >
        {renderScreen(localizedTheme, screen, basePath, locale)}
      </div>
    </div>
  );
}
