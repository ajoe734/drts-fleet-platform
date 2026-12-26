"use client";
import type { CSSProperties } from "react";
import { PASSENGER_SUPPORT_PHONE } from "@drts/passenger-client";
import { CORE_FOREGROUNDS } from "@drts/ui-tokens";
import {
  PLAN,
  PlanLink,
  PlanScreen,
} from "../../components/booking/plan-screen";
import { AuthAlert, P5, P5Card, P5Icon } from "../../components/auth/ui";
import { usePassengerAuth } from "../../lib/i18n";
import { loginPath } from "../../lib/auth/return-path";

const headingStyle: CSSProperties = {
  margin: 0,
  fontSize: 14,
  fontWeight: 700,
  color: P5.ink,
};

const listStyle: CSSProperties = {
  margin: 0,
  paddingLeft: 20,
  display: "flex",
  flexDirection: "column",
  gap: 8,
  fontSize: 13.5,
  lineHeight: 1.6,
  color: P5.ink,
};

const iconListStyle: CSSProperties = {
  margin: 0,
  padding: 0,
  listStyle: "none",
  display: "flex",
  flexDirection: "column",
  gap: 10,
  fontSize: 13.5,
  lineHeight: 1.6,
  color: P5.ink,
};

const iconRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "flex-start",
  gap: 8,
};

const clearedItems = [
  "accountDeletionClearedProfile",
  "accountDeletionClearedLogins",
  "accountDeletionClearedSessions",
  "accountDeletionClearedAppLocal",
] as const;

const retainedItems = [
  "accountDeletionRetainedAccount",
  "accountDeletionRetainedTrips",
  "accountDeletionRetainedPayments",
  "accountDeletionRetainedComplaints",
  "accountDeletionRetainedAuthPush",
] as const;

/** Public account-deletion instructions and entry links; makes no account API calls. */
export default function AccountDeletionPage() {
  const { t } = usePassengerAuth();

  return (
    <PlanScreen
      title={t("delete")}
      right={t("accountDeletionPublicBadge")}
      url="/account-deletion"
    >
      <div style={PLAN.inset}>
        <h1
          style={{
            margin: "0 0 6px",
            fontSize: 18,
            fontWeight: 800,
            color: P5.ink,
          }}
        >
          {t("accountDeletionHeading")}
        </h1>
        <p
          style={{
            margin: 0,
            fontSize: 13.5,
            lineHeight: 1.6,
            color: P5.mut,
          }}
        >
          {t("accountDeletionIntro")}
        </p>
      </div>

      <div style={PLAN.inset}>
        <AuthAlert kind="warn">{t("deleteWarning")}</AuthAlert>
      </div>

      <P5Card
        title={
          <h2 style={headingStyle}>{t("accountDeletionAppStepsTitle")}</h2>
        }
      >
        <ol style={listStyle}>
          <li>{t("accountDeletionAppStep1")}</li>
          <li>{t("accountDeletionAppStep2")}</li>
          <li>{t("accountDeletionAppStep3")}</li>
        </ol>
      </P5Card>

      <P5Card
        title={
          <h2 style={headingStyle}>{t("accountDeletionWebStepsTitle")}</h2>
        }
      >
        <ol style={listStyle}>
          <li>{t("accountDeletionWebStep1")}</li>
          <li>{t("accountDeletionWebStep2")}</li>
          <li>{t("accountDeletionWebStep3")}</li>
        </ol>
        <div
          aria-label={t("accountDeletionActionsTitle")}
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 8,
            marginTop: 12,
          }}
        >
          <a
            href={loginPath("account")}
            style={{
              ...PLAN.linkButton,
              background: P5.brand,
              borderColor: P5.brand,
              color: CORE_FOREGROUNDS.foregroundInvert,
            }}
          >
            {t("accountDeletionGoLogin")}
          </a>
          <a href="/account" style={PLAN.linkButton}>
            {t("accountDeletionGoAccount")}
          </a>
        </div>
      </P5Card>

      <P5Card
        title={<h2 style={headingStyle}>{t("accountDeletionClearedTitle")}</h2>}
      >
        <ul style={iconListStyle}>
          {clearedItems.map((key) => (
            <li key={key} style={iconRowStyle}>
              <P5Icon
                name="x"
                size={16}
                style={{ color: P5.danger, marginTop: 3 }}
              />
              <span>{t(key)}</span>
            </li>
          ))}
        </ul>
      </P5Card>

      <P5Card
        title={
          <h2 style={headingStyle}>{t("accountDeletionRetainedTitle")}</h2>
        }
      >
        <ul style={iconListStyle}>
          {retainedItems.map((key) => (
            <li key={key} style={iconRowStyle}>
              <P5Icon
                name="shield"
                size={16}
                style={{ color: P5.brand, marginTop: 3 }}
              />
              <span>{t(key)}</span>
            </li>
          ))}
        </ul>
        <p
          style={{
            margin: "12px 0 0",
            padding: "10px 12px",
            borderRadius: 10,
            background: P5.brandBg,
            color: P5.ink,
            fontSize: 12.5,
            lineHeight: 1.6,
          }}
        >
          {t("accountDeletionRetentionPeriodNote")}
        </p>
      </P5Card>

      <P5Card
        title={<h2 style={headingStyle}>{t("accountDeletionUnpaidTitle")}</h2>}
      >
        <AuthAlert kind="danger">{t("debt")}</AuthAlert>
        <p
          style={{
            margin: "10px 0 8px",
            fontSize: 13.5,
            lineHeight: 1.6,
            color: P5.ink,
          }}
        >
          {t("accountDeletionUnpaidDetail")}
        </p>
        <ul style={listStyle}>
          <li>{t("accountDeletionUnpaidStep1")}</li>
          <li>{t("accountDeletionUnpaidStep2")}</li>
        </ul>
        <div style={{ marginTop: 12 }}>
          <PlanLink href="/account/payment-methods">{t("payments")}</PlanLink>
        </div>
        <p style={{ ...PLAN.muted, margin: "12px 0 8px", fontSize: 12.5 }}>
          {t("accountDeletionSupportHint")}
        </p>
        <a
          href={`tel:${PASSENGER_SUPPORT_PHONE}`}
          style={{ ...PLAN.linkButton, gap: 6 }}
        >
          <P5Icon name="phone" size={15} />
          <span>{`${t("accountDeletionSupportCall")} ${PASSENGER_SUPPORT_PHONE}`}</span>
        </a>
      </P5Card>

      <div style={{ margin: "4px 14px 12px", textAlign: "center" }}>
        <a href="/" style={{ ...PLAN.link, color: P5.mut, fontWeight: 600 }}>
          {t("home")}
        </a>
      </div>
    </PlanScreen>
  );
}
