import {
  CanvasBanner,
  CanvasCard,
  CanvasKPI,
  CanvasPageHeader,
  CanvasPill,
} from "@drts/ui-web";
import { buildFleetTheme } from "@/lib/fleet-portal-theme";
import { loadReferralUsage } from "@/lib/channel-portal-data.server";
import { DataSourceNotice } from "@/lib/fleet-portal-ui";
import { formatReferralPortalEvidence } from "@/lib/referral-portal-evidence";
import {
  ReferralTripLinesTable,
  ReferralUsageDailyTable,
  ReferralUsagePeriodsTable,
} from "@/components/referral-tables";
import { getServerLocale } from "@/lib/server-locale";
import { t } from "@/lib/translations";

export const dynamic = "force-dynamic";

export default async function ReferralUsagePage() {
  const locale = await getServerLocale();
  const theme = buildFleetTheme();
  const usage = await loadReferralUsage(locale);
  const evidenceMarker = formatReferralPortalEvidence(usage.evidence);
  const current = usage.periods[0] ?? null;

  if (usage.error) {
    return (
      <>
        <CanvasPageHeader
          theme={theme}
          title={t("referral.usage.title", locale)}
          subtitle={t("referral.usage.subtitle", locale)}
        />
        <div
          style={{
            padding: 24,
            display: "flex",
            flexDirection: "column",
            gap: 16,
          }}
        >
          <span hidden data-testid="drts-runtime-evidence">
            {evidenceMarker}
          </span>
          <CanvasCard theme={theme}>
            <CanvasBanner
              theme={theme}
              tone="danger"
              icon="warn"
              title={t("referral.error.usageTitle", locale)}
              body={t("referral.error.usageBody", locale)}
            />
          </CanvasCard>
        </div>
      </>
    );
  }

  return (
    <>
      <CanvasPageHeader
        theme={theme}
        title={t("referral.usage.title", locale)}
        subtitle={t("referral.usage.subtitle", locale)}
      />
      <div
        style={{
          padding: 24,
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        <span hidden>{evidenceMarker}</span>
        <DataSourceNotice
          theme={theme}
          source={usage.source}
          body={
            usage.demoMode
              ? t("referral.demoNotice", locale)
              : t("data.fixtureNotice", locale)
          }
          evidenceMarker={evidenceMarker}
        />
        {current && (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
              gap: 12,
            }}
          >
            <CanvasKPI
              theme={theme}
              label={t("referral.dashboard.kpi.activeUsers", locale)}
              value={current.activeUsers}
              sub={current.period}
            />
            <CanvasKPI
              theme={theme}
              label={t("referral.dashboard.kpi.trips", locale)}
              value={current.trips}
              sub={t("referral.usage.currentPeriod", locale)}
            />
            <CanvasKPI
              theme={theme}
              label={t("referral.usage.avgTripsPerUser", locale)}
              value={current.avgTripsPerUser}
              sub={t("referral.usage.currentPeriod", locale)}
            />
          </div>
        )}
        <CanvasCard
          theme={theme}
          title={t("referral.statements.usagePeriods", locale)}
          padding={0}
        >
          <ReferralUsagePeriodsTable rows={usage.periods} />
        </CanvasCard>
        <CanvasCard
          theme={theme}
          title={t("referral.usage.dailyUsage", locale)}
          subtitle={t("referral.usage.dailyUsageSub", locale)}
          padding={0}
          actions={
            <CanvasPill theme={theme} tone="neutral">
              {t("referral.usage.deidentified", locale)}
            </CanvasPill>
          }
        >
          <ReferralUsageDailyTable rows={usage.dailyRows} />
        </CanvasCard>
        <CanvasCard
          theme={theme}
          title={t("referral.usage.tripDetail", locale)}
          subtitle={t("referral.usage.tripDetailSub", locale)}
          padding={0}
        >
          <ReferralTripLinesTable rows={usage.tripRows} />
        </CanvasCard>
      </div>
    </>
  );
}
