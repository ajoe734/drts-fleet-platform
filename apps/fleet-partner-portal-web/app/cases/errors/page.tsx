import Link from "next/link";
import {
  CanvasCard,
  CanvasPageHeader,
  CanvasIcon,
} from "@drts/ui-web";
import { buildFleetTheme } from "@/lib/fleet-portal-theme";
import { getServerLocale } from "@/lib/server-locale";
import { t, type Locale } from "@/lib/translations";

export const dynamic = "force-dynamic";

function caseErrors(locale: Locale) {
  return [
    {
      code: "CASE_NOT_FLEET_SCOPED",
      when: t("cases.errors.caseNotFleetScoped.when", locale),
      fix: t("cases.errors.caseNotFleetScoped.fix", locale),
    },
    {
      code: "CASE_PLATFORM_OWNED",
      when: t("cases.errors.casePlatformOwned.when", locale),
      fix: t("cases.errors.casePlatformOwned.fix", locale),
    },
    {
      code: "CASE_CLOSED_NO_REPLY",
      when: t("cases.errors.caseClosedNoReply.when", locale),
      fix: t("cases.errors.caseClosedNoReply.fix", locale),
    },
    {
      code: "CASE_REPLY_SUBMIT_FAILED",
      when: t("cases.errors.caseReplySubmitFailed.when", locale),
      fix: t("cases.errors.caseReplySubmitFailed.fix", locale),
    },
    {
      code: "CASE_REPLY_DUPLICATE",
      when: t("cases.errors.caseReplyDuplicate.when", locale),
      fix: t("cases.errors.caseReplyDuplicate.fix", locale),
    },
    {
      code: "CASE_ATTACHMENT_UPLOAD_FAILED",
      when: t("cases.errors.caseAttachmentUploadFailed.when", locale),
      fix: t("cases.errors.caseAttachmentUploadFailed.fix", locale),
    },
    {
      code: "CASE_ATTACHMENT_TOO_LARGE",
      when: t("cases.errors.caseAttachmentTooLarge.when", locale),
      fix: t("cases.errors.caseAttachmentTooLarge.fix", locale),
    },
  ];
}

export default async function FleetCaseErrorsPage() {
  const locale = await getServerLocale();
  const theme = buildFleetTheme();

  return (
    <>
      <div
        style={{
          padding: "16px 24px 0",
          fontSize: 12,
          color: theme.textMuted,
          display: "flex",
          gap: 6,
          alignItems: "center",
        }}
      >
        <Link
          href="/cases"
          style={{ color: theme.accent, textDecoration: "none" }}
        >
          {t("cases.title", locale)}
        </Link>
        <span style={{ color: theme.textDim }}>/</span>
        <span style={{ color: theme.text }}>
          {t("cases.errors.breadcrumb", locale)}
        </span>
      </div>

      <CanvasPageHeader
        theme={theme}
        title={t("cases.errors.title", locale)}
        subtitle={t("cases.errors.subtitle", locale)}
      />

      <div
        style={{
          padding: 24,
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <Link
            href="/cases"
            style={{
              color: theme.accent,
              fontSize: 13,
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              textDecoration: "none",
            }}
          >
            {t("cases.backToIncidentsList", locale)}
          </Link>
          <span style={{ color: theme.textDim }}>|</span>
          <Link
            href="/cases/access-states"
            style={{
              color: theme.textMuted,
              fontSize: 12,
              textDecoration: "none",
            }}
          >
            {t("cases.viewAccessStates", locale)}
          </Link>
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: 12,
          }}
        >
          {caseErrors(locale).map(({ code, when, fix }) => (
            <CanvasCard theme={theme} key={code} padding={14}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  marginBottom: 7,
                }}
              >
                <CanvasIcon
                  name="warn"
                  size={15}
                  style={{ color: theme.danger }}
                />
                <code
                  style={{
                    fontSize: 12,
                    fontFamily: theme.monoFamily,
                    color: theme.danger,
                    fontWeight: 600,
                  }}
                >
                  {code}
                </code>
              </div>
              <div
                style={{
                  fontSize: 12.5,
                  color: theme.text,
                  marginBottom: 4,
                }}
              >
                {when}
              </div>
              <div
                style={{
                  fontSize: 12,
                  color: theme.textMuted,
                  display: "flex",
                  alignItems: "center",
                  gap: 5,
                }}
              >
                <CanvasIcon name="arrow" size={12} />
                {fix}
              </div>
            </CanvasCard>
          ))}
        </div>
      </div>
    </>
  );
}
