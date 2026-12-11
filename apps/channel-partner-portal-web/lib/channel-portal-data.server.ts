import "server-only";

import type {
  MoneyAmount,
  PartnerChannelEntryRecord,
} from "@drts/contracts";

import { getServerReferralPartnerClient } from "./api-client.server";
import {
  FX_REFERRAL_DASHBOARD,
  FX_REFERRAL_STATEMENTS,
  FX_REFERRAL_USAGE_DAILY,
  FX_REFERRAL_USAGE_PERIODS,
  type ReferralDashboardFixture,
  type ReferralStatementLineView,
  type ReferralStatementView,
  type ReferralUsageDailyRow,
  type ReferralUsagePeriod,
} from "./referral-portal-fixtures";
import type {
  PartnerReferralDashboardRecord,
  PartnerReferralRevenuePeriodRecord,
  PartnerReferralUsagePeriodRecord,
  ReferralStatementLineRecord,
  ReferralStatementRecord,
  ReferralStatementStatus,
} from "./referral-portal-contracts";
import type {
  DataSource,
  ReferralPortalEvidence,
} from "./referral-portal-evidence";
import { getServerLocale } from "./server-locale";
import { t, type Locale } from "./translations";

const CHANNEL_PORTAL_DEMO_MODE_ENV = "DRTS_CHANNEL_PORTAL_DEMO_MODE";

export function isChannelPortalDemoModeEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const drtsEnv = env.DRTS_ENV?.trim().toLowerCase();
  if (drtsEnv === "production" || drtsEnv === "staging") {
    return false;
  }
  const flag = env[CHANNEL_PORTAL_DEMO_MODE_ENV]?.trim().toLowerCase();
  return flag === "true" || flag === "1" || flag === "demo";
}

async function resolveDataLocale(explicitLocale?: Locale): Promise<Locale> {
  if (explicitLocale) {
    return explicitLocale;
  }
  try {
    return await getServerLocale();
  } catch {
    return "zh";
  }
}

function describeApiError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return "Failed to load referral partner data from API.";
}

// --- shared formatters ------------------------------------------------------

function formatMoney(amount: MoneyAmount | null | undefined): string {
  if (!amount) {
    return "—";
  }
  const major = Math.round(amount.amountMinor / 100);
  const grouped = major.toLocaleString("en-US");
  return amount.currency === "TWD"
    ? `NT$ ${grouped}`
    : `${amount.currency} ${grouped}`;
}

// Statements display canonical integer minor units, unlike dashboard estimates.
function formatStatementMoney(amount: MoneyAmount | null | undefined): string {
  if (!amount) {
    return "—";
  }
  const major = amount.amountMinor / 100;
  const formatted = major.toLocaleString("en-US", {
    maximumFractionDigits: 2,
  });
  return amount.currency === "TWD"
    ? `NT$ ${formatted}`
    : `${amount.currency} ${formatted}`;
}

// --- referral channel-partner data layer ------------------------------------

type ReferralStatementLineWithOptionalFields = ReferralStatementLineRecord & {
  route?: string | null;
  routeLabel?: string | null;
  pickupLabel?: string | null;
  dropoffLabel?: string | null;
  originLabel?: string | null;
  destinationLabel?: string | null;
  pickupAddress?: string | null;
  dropoffAddress?: string | null;
  maskedRider?: string | null;
  riderRef?: string | null;
  riderLabel?: string | null;
  rider?: string | null;
};

function firstNonEmpty(
  ...candidates: Array<string | null | undefined>
): string | null {
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return null;
}

function mapReferralStatementStatus(
  status: ReferralStatementStatus,
): "published" | "paid" | "due" {
  return status;
}

function formatStatementLineDate(iso: string) {
  const match = iso.match(/^\d{4}-(\d{2}-\d{2})T(\d{2}:\d{2})/);
  return match ? `${match[1]} ${match[2]}` : iso;
}

function extractReferralRider(
  line: ReferralStatementLineWithOptionalFields,
): string | null {
  return firstNonEmpty(
    line.maskedRider,
    line.riderRef,
    line.riderLabel,
    line.rider,
  );
}

function extractReferralRoute(
  line: ReferralStatementLineWithOptionalFields,
): string | null {
  const direct = firstNonEmpty(line.route, line.routeLabel);
  if (direct) {
    return direct;
  }
  const pickup = firstNonEmpty(
    line.pickupLabel,
    line.originLabel,
    line.pickupAddress,
  );
  const dropoff = firstNonEmpty(
    line.dropoffLabel,
    line.destinationLabel,
    line.dropoffAddress,
  );
  if (pickup && dropoff) {
    return `${pickup} → ${dropoff}`;
  }
  return null;
}

function mapReferralLine(
  line: ReferralStatementLineWithOptionalFields,
  locale: Locale,
): ReferralStatementLineView {
  const notProvided = t("referral.field.notProvided", locale);
  return {
    trip: line.tripId,
    date: formatStatementLineDate(line.completedAt),
    route: extractReferralRoute(line) ?? notProvided,
    rider: extractReferralRider(line) ?? notProvided,
    fare: formatStatementMoney(line.fare),
    share: formatStatementMoney(line.shareAmount),
  };
}

function mapReferralStatement(
  record: ReferralStatementRecord,
  locale: Locale,
): ReferralStatementView {
  return {
    id: record.statementId,
    period: record.period,
    trips: record.totals.tripCount.toLocaleString("en-US"),
    activeUsers: record.totals.activeRiderCount.toLocaleString("en-US"),
    gmv: formatStatementMoney(record.totals.gmv),
    share: formatStatementMoney(record.totals.shareTotal),
    status: mapReferralStatementStatus(record.status),
    issued: record.generatedAt.slice(0, 10),
    artifactId: record.artifactRef.artifactId,
    artifactHash: record.artifactRef.manifestHash,
    direction: "DRTS → Partner",
    lines: record.lines.map((line) => mapReferralLine(line, locale)),
  };
}

function buildReferralDailyUsage(
  lines: ReferralStatementLineWithOptionalFields[],
): ReferralUsageDailyRow[] {
  const grouped = new Map<
    string,
    { trips: number; gmvMinor: number; currency: string; users: Set<string> }
  >();

  for (const line of lines) {
    const day = line.completedAt.slice(0, 10);
    const current = grouped.get(day) ?? {
      trips: 0,
      gmvMinor: 0,
      currency: line.fare.currency || "TWD",
      users: new Set<string>(),
    };
    current.trips += 1;
    current.gmvMinor += line.fare.amountMinor;
    const rider = extractReferralRider(line);
    if (rider) {
      current.users.add(rider);
    }
    grouped.set(day, current);
  }

  return [...grouped.entries()]
    .sort((left, right) => right[0].localeCompare(left[0]))
    .slice(0, 5)
    .map(([day, value]) => ({
      day,
      users:
        value.users.size > 0 ? value.users.size.toLocaleString("en-US") : "—",
      trips: value.trips.toLocaleString("en-US"),
      gmv: formatMoney({
        currency: value.currency,
        amountMinor: value.gmvMinor,
      }),
    }));
}

export interface ReferralDashboardView {
  summary: ReferralDashboardFixture | null;
  periods: ReferralUsagePeriod[];
  source: DataSource;
  error: string | null;
  demoMode: boolean;
  evidence: ReferralPortalEvidence;
}

function mapReferralDashboard(
  summary: PartnerReferralDashboardRecord,
): ReferralDashboardFixture {
  return {
    period: summary.period,
    activeUsers: summary.activeUserCount.toLocaleString("en-US"),
    trips: summary.tripCount.toLocaleString("en-US"),
    gmv: formatMoney(summary.gmv),
    estimatedShare: formatMoney(summary.estimatedShareAmount),
    statementId: summary.statementId,
    statementStatus: mapReferralStatementStatus(summary.statementStatus),
    latestStatementPeriod: summary.latestStatementPeriod,
    pendingStatementCount:
      summary.pendingStatementCount.toLocaleString("en-US"),
  };
}

function mapReferralUsagePeriod(
  item: PartnerReferralUsagePeriodRecord,
): ReferralUsagePeriod {
  const avg =
    item.activeUserCount > 0 ? item.tripCount / item.activeUserCount : 0;
  return {
    period: item.period,
    activeUsers: item.activeUserCount.toLocaleString("en-US"),
    trips: item.tripCount.toLocaleString("en-US"),
    gmv: formatMoney(item.gmv),
    avgTripsPerUser: avg.toFixed(1),
  };
}

function buildDemoDashboardSummary(
  normalizedPeriod?: string,
): ReferralDashboardFixture {
  const foundStatement = normalizedPeriod
    ? FX_REFERRAL_STATEMENTS.find((item) => item.period === normalizedPeriod)
    : null;
  const foundUsage = normalizedPeriod
    ? FX_REFERRAL_USAGE_PERIODS.find((item) => item.period === normalizedPeriod)
    : null;

  if (foundStatement) {
    return {
      period: foundStatement.period,
      activeUsers: foundStatement.activeUsers,
      trips: foundStatement.trips,
      gmv: foundStatement.gmv,
      estimatedShare: foundStatement.share,
      statementId: foundStatement.id,
      statementStatus: foundStatement.status,
      latestStatementPeriod: FX_REFERRAL_DASHBOARD.period,
      pendingStatementCount: FX_REFERRAL_DASHBOARD.pendingStatementCount,
    };
  }
  if (foundUsage) {
    return {
      period: foundUsage.period,
      activeUsers: foundUsage.activeUsers,
      trips: foundUsage.trips,
      gmv: foundUsage.gmv,
      estimatedShare: "—",
      statementId: `referral-statement-${foundUsage.period}`,
      statementStatus: "due",
      latestStatementPeriod: FX_REFERRAL_DASHBOARD.period,
      pendingStatementCount: "1",
    };
  }
  if (normalizedPeriod) {
    return {
      period: normalizedPeriod,
      activeUsers: "0",
      trips: "0",
      gmv: "NT$ 0",
      estimatedShare: "NT$ 0",
      statementId: `referral-statement-${normalizedPeriod}`,
      statementStatus: "due",
      latestStatementPeriod: FX_REFERRAL_DASHBOARD.period,
      pendingStatementCount: "0",
    };
  }
  return FX_REFERRAL_DASHBOARD;
}

export async function loadReferralDashboard(
  period?: string,
): Promise<ReferralDashboardView> {
  const { client, requestEvidence } = await getServerReferralPartnerClient();
  const normalizedPeriod = period?.trim();
  const dashboardPath = normalizedPeriod
    ? `/api/partner/referral/dashboard?periodMonth=${encodeURIComponent(normalizedPeriod)}`
    : "/api/partner/referral/dashboard";

  try {
    const [summary, usageResponse] = await Promise.all([
      client.get<PartnerReferralDashboardRecord>(dashboardPath),
      client.get<{ items: PartnerReferralUsagePeriodRecord[] }>(
        "/api/partner/referral/usage",
      ),
    ]);
    return {
      summary: mapReferralDashboard(summary),
      periods: usageResponse.items.map(mapReferralUsagePeriod),
      source: "live",
      error: null,
      demoMode: false,
      evidence: { ...requestEvidence, source: "live" },
    };
  } catch (error) {
    if (isChannelPortalDemoModeEnabled()) {
      return {
        summary: buildDemoDashboardSummary(normalizedPeriod),
        periods: FX_REFERRAL_USAGE_PERIODS,
        source: "fallback",
        error: null,
        demoMode: true,
        evidence: { ...requestEvidence, source: "fallback" },
      };
    }

    return {
      summary: null,
      periods: [],
      source: "fallback",
      error: describeApiError(error),
      demoMode: false,
      evidence: { ...requestEvidence, source: "fallback" },
    };
  }
}

export interface ReferralUsageView {
  periods: ReferralUsagePeriod[];
  dailyRows: ReferralUsageDailyRow[];
  tripRows: ReferralStatementLineView[];
  source: DataSource;
  error: string | null;
  demoMode: boolean;
  evidence: ReferralPortalEvidence;
}

export async function loadReferralUsage(
  explicitLocale?: Locale,
): Promise<ReferralUsageView> {
  const [{ client, requestEvidence }, locale] = await Promise.all([
    getServerReferralPartnerClient(),
    resolveDataLocale(explicitLocale),
  ]);
  try {
    const [usageResponse, statementResponse] = await Promise.all([
      client.get<{ items: PartnerReferralUsagePeriodRecord[] }>(
        "/api/partner/referral/usage",
      ),
      client.get<{ items: ReferralStatementRecord[] }>(
        "/api/partner/referral/statements",
      ),
    ]);
    const periods = usageResponse.items.map(mapReferralUsagePeriod);
    const currentStatement = statementResponse.items[0];
    if (!currentStatement) {
      return {
        periods,
        dailyRows: [],
        tripRows: [],
        source: "live",
        error: null,
        demoMode: false,
        evidence: { ...requestEvidence, source: "live" },
      };
    }
    const mappedStatement = mapReferralStatement(currentStatement, locale);
    return {
      periods,
      dailyRows: buildReferralDailyUsage(currentStatement.lines),
      tripRows: mappedStatement.lines,
      source: "live",
      error: null,
      demoMode: false,
      evidence: { ...requestEvidence, source: "live" },
    };
  } catch (error) {
    if (isChannelPortalDemoModeEnabled()) {
      return {
        periods: FX_REFERRAL_USAGE_PERIODS,
        dailyRows: FX_REFERRAL_USAGE_DAILY,
        tripRows: FX_REFERRAL_STATEMENTS[0]?.lines ?? [],
        source: "fallback",
        error: null,
        demoMode: true,
        evidence: { ...requestEvidence, source: "fallback" },
      };
    }

    return {
      periods: [],
      dailyRows: [],
      tripRows: [],
      source: "fallback",
      error: describeApiError(error),
      demoMode: false,
      evidence: { ...requestEvidence, source: "fallback" },
    };
  }
}

export interface ReferralRevenueView {
  rows: PartnerReferralRevenuePeriodRecord[];
  source: DataSource;
  error: string | null;
  demoMode: boolean;
  evidence: ReferralPortalEvidence;
}

export async function loadReferralRevenue(): Promise<ReferralRevenueView> {
  const { client, requestEvidence } = await getServerReferralPartnerClient();
  try {
    const response = await client.get<{
      items: PartnerReferralRevenuePeriodRecord[];
    }>("/api/partner/referral/revenue");
    return {
      rows: response.items,
      source: "live",
      error: null,
      demoMode: false,
      evidence: { ...requestEvidence, source: "live" },
    };
  } catch (error) {
    return {
      rows: [],
      source: "fallback",
      error: describeApiError(error),
      demoMode: false,
      evidence: { ...requestEvidence, source: "fallback" },
    };
  }
}

export interface ReferralStatementsView {
  rows: ReferralStatementView[];
  source: DataSource;
  error: string | null;
  demoMode: boolean;
  evidence: ReferralPortalEvidence;
}

export async function loadReferralStatements(
  explicitLocale?: Locale,
): Promise<ReferralStatementsView> {
  const [{ client, requestEvidence }, locale] = await Promise.all([
    getServerReferralPartnerClient(),
    resolveDataLocale(explicitLocale),
  ]);
  try {
    const response = await client.get<{ items: ReferralStatementRecord[] }>(
      "/api/partner/referral/statements",
    );
    return {
      rows: response.items.map((item) => mapReferralStatement(item, locale)),
      source: "live",
      error: null,
      demoMode: false,
      evidence: { ...requestEvidence, source: "live" },
    };
  } catch (error) {
    if (isChannelPortalDemoModeEnabled()) {
      return {
        rows: FX_REFERRAL_STATEMENTS,
        source: "fallback",
        error: null,
        demoMode: true,
        evidence: { ...requestEvidence, source: "fallback" },
      };
    }

    return {
      rows: [],
      source: "fallback",
      error: describeApiError(error),
      demoMode: false,
      evidence: { ...requestEvidence, source: "fallback" },
    };
  }
}

export interface ReferralStatementDetailView {
  statement: ReferralStatementView | null;
  source: DataSource;
  error: string | null;
  demoMode: boolean;
  evidence: ReferralPortalEvidence;
}

export async function loadReferralStatementDetail(
  period: string,
  explicitLocale?: Locale,
): Promise<ReferralStatementDetailView> {
  const [{ client, requestEvidence }, locale] = await Promise.all([
    getServerReferralPartnerClient(),
    resolveDataLocale(explicitLocale),
  ]);
  try {
    const statement = await client.get<ReferralStatementRecord>(
      `/api/partner/referral/statements/${encodeURIComponent(period)}`,
    );
    return {
      statement: mapReferralStatement(statement, locale),
      source: "live",
      error: null,
      demoMode: false,
      evidence: { ...requestEvidence, source: "live" },
    };
  } catch (error) {
    if (isChannelPortalDemoModeEnabled()) {
      return {
        statement:
          FX_REFERRAL_STATEMENTS.find((item) => item.period === period) ?? null,
        source: "fallback",
        error: null,
        demoMode: true,
        evidence: { ...requestEvidence, source: "fallback" },
      };
    }

    return {
      statement: null,
      source: "fallback",
      error: describeApiError(error),
      demoMode: false,
      evidence: { ...requestEvidence, source: "fallback" },
    };
  }
}

export interface ReferralEntryConfigView {
  entry: PartnerChannelEntryRecord | null;
  source: DataSource;
  error: string | null;
  evidence: ReferralPortalEvidence;
}

// Read-only preview of the partner's formal channel entry binding. The entry
// record comes from the public `/api/partner/entries/:entrySlug` endpoint
// (the same canonical registry the referral embed resolves at booking time),
// so this view never needs a demo fixture of its own.
export async function loadReferralEntryConfig(): Promise<ReferralEntryConfigView> {
  const { client, partnerEntrySlug, requestEvidence } =
    await getServerReferralPartnerClient();
  try {
    const entry = await client.getPartnerEntry(partnerEntrySlug);
    return {
      entry,
      source: "live",
      error: null,
      evidence: { ...requestEvidence, source: "live" },
    };
  } catch (error) {
    return {
      entry: null,
      source: "fallback",
      error: describeApiError(error),
      evidence: { ...requestEvidence, source: "fallback" },
    };
  }
}
