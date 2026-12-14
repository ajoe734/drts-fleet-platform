import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { Redirect } from "expo-router";
import {
  type DriverStatementRecord,
  type MoneyAmount,
  type PlatformEarningsByPlatformResponse,
  type PlatformEarningsItem,
  type PlatformEarningsSummary,
  type UiRefreshMetadata,
} from "@drts/contracts";

import {
  Banner,
  Btn,
  Card,
  PageHeader,
  Pill,
  Shell,
  driverCanvasTheme,
} from "@/components/canvas-primitives";
import { DriverRefreshMetadataBar } from "@/components/ops-instruction/driver-ops-instruction";
import { DriverStatementRow } from "@/components/earnings/driver-statement-row";
import * as driverApiClient from "@/lib/api-client";
import {
  formatDriverError,
  getDriverClient,
  isDriverIdentityProvisioned,
  registerProtectedCacheClearHandler,
} from "@/lib/api-client";
import {
  formatAmountNumber,
  formatMoney,
  formatSignedAmountNumber,
  getCurrencyLabel,
  sumMoneyAmounts,
} from "@/lib/money";
import {
  getDriverPlatformName,
  getDriverPlatformNames,
  isFleetOwnPlatformCode,
  isReferenceOnlyPlatformCode,
} from "@/lib/platform-display-name";
import { getDriverLocale } from "@/lib/driver-locale";
import {
  useDriverLocale,
  useDriverStringResources,
} from "@/lib/driver-locale-context";
import {
  driverMessage,
  localizeDriverText,
} from "@/lib/locale-presentation";
import { getDriverStringResources } from "@/lib/strings";
import { listDriverEarningsStatements } from "@/lib/driver-statement-actions";

type PeriodKey = "today" | "week" | "month";

const THEME = driverCanvasTheme;
const DEFAULT_CURRENCY = "TWD";

function toErrorMessage(error: unknown): string {
  return formatDriverError(error, driverMessage("m1431"));
}

function currentDriverId(): string | null {
  try {
    return typeof driverApiClient.getDriverId === "function"
      ? driverApiClient.getDriverId()
      : null;
  } catch {
    return null;
  }
}

function currentSessionEpoch(): number {
  try {
    return typeof driverApiClient.getDriverSessionEpoch === "function"
      ? driverApiClient.getDriverSessionEpoch()
      : 0;
  } catch {
    return 0;
  }
}

function sumPlatformAmounts(
  items: PlatformEarningsItem[],
  key: "grossEarning" | "serviceFee" | "subsidy" | "netAmount",
  predicate: (item: PlatformEarningsItem) => boolean = () => true,
  currency = DEFAULT_CURRENCY,
): MoneyAmount {
  return sumMoneyAmounts(
    items.filter(predicate).map((item) => item[key]),
    currency,
  );
}

function sumStatementAmounts(
  statements: DriverStatementRecord[],
  key: "grossEarning" | "serviceFee" | "subsidy" | "netAmount",
  predicate: (statement: DriverStatementRecord) => boolean = () => true,
): MoneyAmount {
  const currency =
    statements[0]?.netAmount.currency ??
    statements[0]?.grossEarning.currency ??
    DEFAULT_CURRENCY;

  return sumMoneyAmounts(
    statements.filter(predicate).map((statement) => statement[key]),
    currency,
  );
}

// Taiwan has a fixed UTC+8 offset (no daylight saving). The earnings API
// resolves today/week/month on the Asia/Taipei calendar, so the labels use the
// same calendar regardless of the device time zone.
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;

function getTaipeiCalendarDate(now: number) {
  const shifted = new Date(now + TAIPEI_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    weekday: shifted.getUTCDay(),
  };
}

function formatMonthDay(month: number, day: number) {
  return `${month}/${day}`;
}

function getEarningsPeriodSubtitle(period: PeriodKey) {
  const today = getTaipeiCalendarDate(Date.now());

  if (period === "today") {
    return driverMessage("m1779", [formatMonthDay(today.month, today.day)]);
  }

  if (period === "week") {
    // Monday through Sunday, matching the API's calendar week.
    const daysSinceMonday = (today.weekday + 6) % 7;
    const monday = new Date(
      Date.UTC(today.year, today.month - 1, today.day - daysSinceMonday),
    );
    const sunday = new Date(
      Date.UTC(today.year, today.month - 1, today.day - daysSinceMonday + 6),
    );
    return driverMessage("m1780", [
      formatMonthDay(monday.getUTCMonth() + 1, monday.getUTCDate()),
      formatMonthDay(sunday.getUTCMonth() + 1, sunday.getUTCDate()),
    ]);
  }

  return driverMessage("m1781", [today.year, today.month]);
}

function getHeroLabel(period: PeriodKey) {
  if (period === "today") {
    return driverMessage("m1782");
  }

  if (period === "week") {
    return driverMessage("m1200");
  }

  return driverMessage("m1199");
}

// Only the fleet's own dispatch is 車隊結算. Any other code, including one the
// app does not know yet, is another platform whose own payout is final.
function isOtherPlatformItem(item: PlatformEarningsItem) {
  return !isFleetOwnPlatformCode(item.platformCode);
}

function isSettledOnOtherPlatform(item: PlatformEarningsItem) {
  return (
    isOtherPlatformItem(item) && !isReferenceOnlyPlatformCode(item.platformCode)
  );
}

function isEmptyBreakdown(item: PlatformEarningsItem) {
  return (
    item.grossEarning.amountMinor === 0 &&
    item.serviceFee.amountMinor === 0 &&
    item.subsidy.amountMinor === 0 &&
    item.netAmount.amountMinor === 0
  );
}

function BreakdownRow({
  item,
  displayName,
}: {
  item: PlatformEarningsByPlatformResponse["items"][number];
  displayName: string;
}) {
  useDriverLocale();
  const { driverStrings } = useDriverStringResources();
  const localizedDisplayName = localizeDriverText(displayName);
  const owned = !isOtherPlatformItem(item);
  const shadowOnly = isReferenceOnlyPlatformCode(item.platformCode);
  const forwarded = !owned;
  const empty = isEmptyBreakdown(item);
  const settlementLabel = owned
    ? driverStrings.earnings.sections.ownedSettlement
    : shadowOnly
      ? driverStrings.earnings.sections.referenceOnly
      : driverStrings.earnings.sections.platformSettlement;
  const markColor = forwarded ? THEME.warn : THEME.accentHi;
  const markBg = forwarded ? THEME.warnBg : THEME.accentBg;

  return (
    <View
      style={[
        styles.breakdownRow,
        {
          backgroundColor: THEME.surface,
          borderColor: THEME.border,
        },
        empty ? styles.breakdownRowEmpty : null,
      ]}
    >
      <View style={styles.breakdownTopRow}>
        <View style={[styles.platformMark, { backgroundColor: markBg }]}>
          <Text
            style={[
              styles.platformMarkText,
              { color: markColor, fontFamily: THEME.monoFamily },
            ]}
          >
            {Array.from(localizedDisplayName)[0]?.toUpperCase() ?? ""}
          </Text>
        </View>

        <View style={styles.breakdownMeta}>
          <View style={styles.breakdownNameRow}>
            <Text
              style={[
                styles.breakdownName,
                { color: THEME.text, fontFamily: THEME.fontFamily },
              ]}
            >
              {localizedDisplayName}
            </Text>
            {/* The fleet's own row is already named 車隊派單. */}
            {forwarded ? (
              <Pill theme={THEME} tone="warn">
                {driverStrings.platformPresence.external}
              </Pill>
            ) : null}
          </View>
          <Text
            style={[
              styles.breakdownSubline,
              { color: THEME.textMuted, fontFamily: THEME.fontFamily },
            ]}
          >
            {settlementLabel}
          </Text>
        </View>

        <View style={styles.breakdownValueWrap}>
          <Text
            style={[
              styles.breakdownValue,
              { color: THEME.text, fontFamily: THEME.monoFamily },
            ]}
          >
            {formatAmountNumber(item.netAmount, { zeroPlaceholder: "—" })}
          </Text>
          <Text
            style={[
              styles.breakdownCurrency,
              { color: THEME.textDim, fontFamily: THEME.fontFamily },
            ]}
          >
            {getCurrencyLabel(item.netAmount.currency)}
          </Text>
        </View>
      </View>

      <View
        style={[
          styles.breakdownDetailRow,
          {
            borderTopColor: THEME.border,
          },
        ]}
      >
        <Text
          style={[
            styles.breakdownDetailText,
            { color: THEME.textMuted, fontFamily: THEME.fontFamily },
          ]}
        >
          {driverMessage("m0232")}{" "}
          <Text
            style={[
              styles.breakdownDetailValue,
              { color: THEME.text, fontFamily: THEME.monoFamily },
            ]}
          >
            {formatAmountNumber(item.grossEarning)}
          </Text>
        </Text>
        <Text
          style={[
            styles.breakdownDetailText,
            { color: THEME.textMuted, fontFamily: THEME.fontFamily },
          ]}
        >
          {driverMessage("m0892")}{" "}
          <Text
            style={[
              styles.breakdownDetailValue,
              { color: THEME.text, fontFamily: THEME.monoFamily },
            ]}
          >
            {item.serviceFee.amountMinor === 0
              ? "0"
              : formatSignedAmountNumber({
                  ...item.serviceFee,
                  amountMinor: -Math.abs(item.serviceFee.amountMinor),
                })}
          </Text>
        </Text>
        <Text
          style={[
            styles.breakdownDetailText,
            { color: THEME.textMuted, fontFamily: THEME.fontFamily },
          ]}
        >
          {driverMessage("m1402")}{" "}
          <Text
            style={[
              styles.breakdownDetailValue,
              { color: THEME.text, fontFamily: THEME.monoFamily },
            ]}
          >
            {formatSignedAmountNumber(item.subsidy)}
          </Text>
        </Text>
      </View>
    </View>
  );
}

export default function EarningsScreen() {
  useDriverLocale();
  const { driverEarningsPeriodOptions, driverStrings } =
    useDriverStringResources();
  const [summary, setSummary] = useState<PlatformEarningsSummary | null>(null);
  const [refreshMetadata, setRefreshMetadata] =
    useState<UiRefreshMetadata | null>(null);
  const [platformItems, setPlatformItems] = useState<
    PlatformEarningsByPlatformResponse["items"]
  >([]);
  const [statements, setStatements] = useState<DriverStatementRecord[]>([]);
  const [statementError, setStatementError] = useState<
    string | (() => string) | null
  >(null);
  const [selectedPeriod, setSelectedPeriod] = useState<PeriodKey>("today");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [earningsEnabled, setEarningsEnabled] = useState(true);
  const [error, setError] = useState<string | (() => string) | null>(null);

  const isProvisioned = isDriverIdentityProvisioned();
  const activeDriverId = isProvisioned ? currentDriverId() : null;
  const activeSessionEpoch = isProvisioned ? currentSessionEpoch() : 0;
  const mountedRef = useRef(true);
  const selectedPeriodRef = useRef<PeriodKey>(selectedPeriod);
  selectedPeriodRef.current = selectedPeriod;
  const loadSeqRef = useRef(0);
  const cacheClearGenerationRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    const unregister = registerProtectedCacheClearHandler(() => {
      loadSeqRef.current += 1;
      cacheClearGenerationRef.current += 1;
      setSummary(null);
      setRefreshMetadata(null);
      setPlatformItems([]);
      setStatements([]);
      setStatementError(null);
      setError(null);
      setLoading(false);
      setRefreshing(false);
    });
    return () => {
      mountedRef.current = false;
      unregister();
    };
  }, []);

  const loadDashboard = async (period: PeriodKey) => {
    if (!isDriverIdentityProvisioned()) {
      setSummary(null);
      setRefreshMetadata(null);
      setPlatformItems([]);
      setStatements([]);
      setStatementError(null);
      setError(null);
      return;
    }

    const requestSeq = ++loadSeqRef.current;
    const requestClearGen = cacheClearGenerationRef.current;
    const requestDriverId = currentDriverId();
    const requestSessionEpoch = currentSessionEpoch();
    const isCurrentRequest = () =>
      mountedRef.current &&
      isDriverIdentityProvisioned() &&
      loadSeqRef.current === requestSeq &&
      cacheClearGenerationRef.current === requestClearGen &&
      currentDriverId() === requestDriverId &&
      currentSessionEpoch() === requestSessionEpoch &&
      selectedPeriodRef.current === period;

    const client = getDriverClient();

    try {
      const requests: [
        Promise<PlatformEarningsSummary & { refresh?: UiRefreshMetadata }>,
        Promise<
          PlatformEarningsByPlatformResponse & { refresh?: UiRefreshMetadata }
        >,
        Promise<{
          rows: DriverStatementRecord[];
          error: string | (() => string) | null;
        }>,
      ] = [
        client.getPlatformEarningsSummary(),
        client.getPlatformEarningsByPlatform(period),
        // A statement read failure has its own retry state and does not hide
        // the independently available platform earnings.
        listDriverEarningsStatements(client).then(
          (rows) => ({ rows, error: null }),
          (readError: unknown) => ({
            rows: [] as DriverStatementRecord[],
            error: () =>
              formatDriverError(
                readError,
                getDriverStringResources(getDriverLocale()).driverStrings
                  .earnings.statement.listError,
              ),
          }),
        ),
      ];
      const [summaryResponse, byPlatformResponse, statementResult] =
        await Promise.all(requests);

      if (!isCurrentRequest()) {
        return;
      }

      setSummary(summaryResponse);
      setRefreshMetadata(
        summaryResponse.refresh ?? byPlatformResponse.refresh ?? null,
      );
      setPlatformItems(byPlatformResponse.items);
      setStatements(
        [...statementResult.rows].sort((left, right) =>
          right.updatedAt.localeCompare(left.updatedAt),
        ),
      );
      setStatementError(() => statementResult.error);
      setError(null);
    } catch (nextError) {
      if (!isCurrentRequest()) {
        return;
      }
      setSummary(null);
      setRefreshMetadata(null);
      setPlatformItems([]);
      setStatements([]);
      setStatementError(null);
      setError(() => () => toErrorMessage(nextError));
    }
  };

  useEffect(() => {
    if (!isProvisioned) {
      setLoading(false);
      setRefreshing(false);
      return;
    }

    let cancelled = false;
    const effectClearGen = cacheClearGenerationRef.current;
    const effectDriverId = currentDriverId();
    const effectSessionEpoch = currentSessionEpoch();
    const effectPeriod = selectedPeriod;
    const isCurrentEffect = () =>
      !cancelled &&
      mountedRef.current &&
      isDriverIdentityProvisioned() &&
      cacheClearGenerationRef.current === effectClearGen &&
      currentDriverId() === effectDriverId &&
      currentSessionEpoch() === effectSessionEpoch &&
      selectedPeriodRef.current === effectPeriod;

    const client = getDriverClient();

    client
      .isFeatureEnabled("driver-app.earnings")
      .then((enabled) => {
        if (!isCurrentEffect()) {
          return undefined;
        }
        setEarningsEnabled(enabled);
        if (enabled) {
          return loadDashboard(effectPeriod);
        }
        return undefined;
      })
      .catch(() => {
        if (!isCurrentEffect()) {
          return undefined;
        }
        return loadDashboard(effectPeriod);
      })
      .finally(() => {
        if (
          cancelled ||
          !mountedRef.current ||
          cacheClearGenerationRef.current !== effectClearGen ||
          currentDriverId() !== effectDriverId ||
          currentSessionEpoch() !== effectSessionEpoch
        ) {
          return;
        }
        setLoading(false);
        setRefreshing(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isProvisioned, selectedPeriod, activeDriverId, activeSessionEpoch]);

  const onRefresh = async () => {
    const refreshClearGen = cacheClearGenerationRef.current;
    const refreshDriverId = currentDriverId();
    const refreshSessionEpoch = currentSessionEpoch();
    setRefreshing(true);
    await loadDashboard(selectedPeriod);
    if (
      mountedRef.current &&
      cacheClearGenerationRef.current === refreshClearGen &&
      currentDriverId() === refreshDriverId &&
      currentSessionEpoch() === refreshSessionEpoch
    ) {
      setRefreshing(false);
    }
  };

  const handleSelectPeriod = (period: PeriodKey) => {
    if (period === selectedPeriod || refreshing) {
      return;
    }

    setRefreshing(true);
    setSelectedPeriod(period);
  };

  if (!isProvisioned) {
    return <Redirect href="/onboarding" />;
  }

  if (loading) {
    return (
      <Shell theme={THEME} contentContainerStyle={styles.loadingShellContent}>
        <PageHeader
          theme={THEME}
          title={driverStrings.earnings.title}
          subtitle={driverStrings.earnings.loadingSubtitle}
        />
        <View style={styles.loadingCard}>
          <ActivityIndicator size="large" color={THEME.accent} />
          <Text
            style={[
              styles.loadingLabel,
              { color: THEME.textMuted, fontFamily: THEME.fontFamily },
            ]}
          >
            {driverMessage("m1458")}
          </Text>
        </View>
      </Shell>
    );
  }

  if (!earningsEnabled) {
    return (
      <Shell theme={THEME} contentContainerStyle={styles.shellContent}>
        <PageHeader
          theme={THEME}
          title={driverStrings.earnings.title}
          subtitle={driverMessage("m0618")}
        />
        <Banner
          theme={THEME}
          tone="info"
          title={driverMessage("m0620")}
          body={driverMessage("m0630")}
          icon={<Ionicons name="wallet-outline" size={16} color={THEME.info} />}
        />
      </Shell>
    );
  }

  const baseCurrency =
    platformItems[0]?.netAmount.currency ??
    statements[0]?.netAmount.currency ??
    summary?.totalNet.currency ??
    DEFAULT_CURRENCY;
  const currencyLabel = getCurrencyLabel(baseCurrency);
  const grossAmount = sumPlatformAmounts(
    platformItems,
    "grossEarning",
    () => true,
    baseCurrency,
  );
  const feeAmount = sumPlatformAmounts(
    platformItems,
    "serviceFee",
    () => true,
    baseCurrency,
  );
  const netAmount = sumPlatformAmounts(
    platformItems,
    "netAmount",
    () => true,
    baseCurrency,
  );
  const forwardedPlatformAmount = sumPlatformAmounts(
    platformItems,
    "netAmount",
    isSettledOnOtherPlatform,
    baseCurrency,
  );
  const pendingPayoutAmount = sumStatementAmounts(
    statements,
    "netAmount",
    (statement) => statement.payoutStatus !== "paid",
  );
  const hasPeriodEarnings = platformItems.length > 0;
  const hasAnyData = hasPeriodEarnings || statements.length > 0;
  const hasOtherPlatforms = platformItems.some(isOtherPlatformItem);
  const platformNames = getDriverPlatformNames(
    platformItems.map((item) => item.platformCode),
  );
  // Unpaid statements are owed regardless of the selected period, so their
  // total stays visible even when this period has no income yet.
  const hasPendingPayout = pendingPayoutAmount.amountMinor > 0;

  if (error && !hasAnyData) {
    return (
      <Shell theme={THEME} contentContainerStyle={styles.shellContent}>
        <PageHeader
          theme={THEME}
          title={driverStrings.earnings.title}
          subtitle={driverMessage("m0619")}
          actions={
            <Btn
              theme={THEME}
              variant="secondary"
              size="sm"
              icon={<Ionicons name="refresh" size={13} color={THEME.text} />}
              onPress={() => void onRefresh()}
            >
              {driverStrings.common.retry}
            </Btn>
          }
        />
        <Banner
          theme={THEME}
          tone="danger"
          title={driverMessage("m0619")}
          body={localizeDriverText(error)}
          icon={<Ionicons name="alert-circle" size={16} color={THEME.danger} />}
        />
      </Shell>
    );
  }

  return (
    <Shell theme={THEME} contentContainerStyle={styles.shellContent}>
      <PageHeader
        theme={THEME}
        title={driverStrings.earnings.title}
        subtitle={getEarningsPeriodSubtitle(selectedPeriod)}
        actions={
          <Btn
            theme={THEME}
            variant="ghost"
            size="xs"
            icon={<Ionicons name="refresh" size={13} color={THEME.textMuted} />}
            onPress={() => void onRefresh()}
            disabled={refreshing}
          >
            {refreshing ? driverMessage("m0583") : driverStrings.common.refresh}
          </Btn>
        }
      />

      <DriverRefreshMetadataBar refresh={refreshMetadata} />

      {error ? (
        <Banner
          theme={THEME}
          tone="warn"
          title={driverMessage("m1426")}
          body={localizeDriverText(error)}
          icon={
            <Ionicons name="warning-outline" size={16} color={THEME.warn} />
          }
        />
      ) : null}

      <View style={styles.periodStrip}>
        <Text
          style={[
            styles.periodLabel,
            { color: THEME.textMuted, fontFamily: THEME.fontFamily },
          ]}
        >
          {driverStrings.earnings.periodEyebrow}
        </Text>
        <View style={styles.periodButtons}>
          {driverEarningsPeriodOptions.map((option) => {
            const active = option.value === selectedPeriod;
            return (
              <Btn
                key={option.value}
                theme={THEME}
                variant={active ? "primary" : "secondary"}
                size="sm"
                disabled={refreshing && !active}
                onPress={() => handleSelectPeriod(option.value as PeriodKey)}
              >
                {option.label}
              </Btn>
            );
          })}
        </View>
      </View>

      {hasPeriodEarnings ? (
        <>
          <Card theme={THEME} padding={18} style={styles.heroCard}>
            <Text
              style={[
                styles.heroEyebrow,
                { color: THEME.textMuted, fontFamily: THEME.fontFamily },
              ]}
            >
              {getHeroLabel(selectedPeriod)}
            </Text>

            <View style={styles.heroValueRow}>
              <Text
                style={[
                  styles.heroValue,
                  { color: THEME.text, fontFamily: THEME.monoFamily },
                ]}
              >
                {formatAmountNumber(netAmount)}
              </Text>
              <Text
                style={[
                  styles.heroUnit,
                  { color: THEME.textMuted, fontFamily: THEME.fontFamily },
                ]}
              >
                {currencyLabel}
              </Text>
            </View>

            <View
              style={[
                styles.heroMetricRow,
                {
                  borderTopColor: THEME.border,
                },
              ]}
            >
              <View style={styles.heroMetricItem}>
                <Text
                  style={[
                    styles.heroMetricLabel,
                    { color: THEME.textMuted, fontFamily: THEME.fontFamily },
                  ]}
                >
                  {driverStrings.earnings.metrics.gross}
                </Text>
                <Text
                  style={[
                    styles.heroMetricValue,
                    { color: THEME.text, fontFamily: THEME.monoFamily },
                  ]}
                >
                  {formatAmountNumber(grossAmount)}
                </Text>
              </View>
              <View style={styles.heroMetricItem}>
                <Text
                  style={[
                    styles.heroMetricLabel,
                    { color: THEME.textMuted, fontFamily: THEME.fontFamily },
                  ]}
                >
                  {driverStrings.earnings.metrics.serviceFee}
                </Text>
                <Text
                  style={[
                    styles.heroMetricValue,
                    { color: THEME.danger, fontFamily: THEME.monoFamily },
                  ]}
                >
                  {feeAmount.amountMinor === 0
                    ? "0"
                    : formatSignedAmountNumber({
                        ...feeAmount,
                        amountMinor: -Math.abs(feeAmount.amountMinor),
                      })}
                </Text>
              </View>
              <View style={styles.heroMetricItem}>
                <Text
                  style={[
                    styles.heroMetricLabel,
                    { color: THEME.textMuted, fontFamily: THEME.fontFamily },
                  ]}
                >
                  {driverStrings.earnings.metrics.external}
                </Text>
                <Text
                  style={[
                    styles.heroMetricValue,
                    { color: THEME.warn, fontFamily: THEME.monoFamily },
                  ]}
                >
                  {formatAmountNumber(forwardedPlatformAmount)}
                </Text>
              </View>
            </View>
          </Card>

          <Card
            theme={THEME}
            title={driverStrings.earnings.sections.platformBreakdown}
            subtitle={
              hasOtherPlatforms
                ? driverStrings.earnings.sections.platformNote
                : undefined
            }
            padding={14}
          >
            <View style={styles.breakdownList}>
              {platformItems.map((item) => (
                <BreakdownRow
                  key={item.platformCode}
                  item={item}
                  displayName={
                    platformNames.get(item.platformCode) ??
                    getDriverPlatformName(item.platformCode)
                  }
                />
              ))}
            </View>
          </Card>
        </>
      ) : (
        <Card theme={THEME} padding={18}>
          <Text
            style={[
              styles.emptyPeriodText,
              { color: THEME.text, fontFamily: THEME.fontFamily },
            ]}
          >
            {driverStrings.earnings.emptyPeriod}
          </Text>
        </Card>
      )}

      {hasPendingPayout ? (
        <Card theme={THEME} padding={14}>
          <View
            style={styles.pendingPayoutRow}
            testID="earnings-pending-payout"
          >
            <Text
              style={[
                styles.pendingPayoutLabel,
                { color: THEME.textMuted, fontFamily: THEME.fontFamily },
              ]}
            >
              {driverStrings.earnings.metrics.pendingPayout}
            </Text>
            <Text
              style={[
                styles.pendingPayoutValue,
                { color: THEME.warn, fontFamily: THEME.monoFamily },
              ]}
            >
              {formatMoney(pendingPayoutAmount)}
            </Text>
          </View>
        </Card>
      ) : null}

      {statements.length > 0 || statementError ? (
        <Card
          theme={THEME}
          title={driverStrings.earnings.sections.monthlyStatements}
          padding={0}
        >
          {statements.length > 0 ? (
            <View>
              {statements.map((statement, index) => (
                <DriverStatementRow
                  key={statement.statementId}
                  statement={statement}
                  last={index === statements.length - 1}
                  onLoaded={(record) =>
                    setStatements((rows) =>
                      rows.map((row) =>
                        row.statementId === record.statementId ? record : row,
                      ),
                    )
                  }
                />
              ))}
            </View>
          ) : (
            <View style={styles.statementEmpty}>
              <Banner
                theme={THEME}
                tone="warn"
                title={driverStrings.earnings.statement.errorTitle}
                body={localizeDriverText(statementError)}
              />
              <Btn
                theme={THEME}
                disabled={refreshing}
                onPress={() => void onRefresh()}
              >
                {driverStrings.earnings.statement.listRetry}
              </Btn>
            </View>
          )}
        </Card>
      ) : null}
    </Shell>
  );
}

const styles = StyleSheet.create({
  shellContent: {
    paddingBottom: 28,
    gap: 14,
  },
  loadingShellContent: {
    flexGrow: 1,
    justifyContent: "center",
    gap: 16,
  },
  loadingCard: {
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
    minHeight: 180,
  },
  loadingLabel: {
    fontSize: 14,
  },
  periodStrip: {
    gap: 8,
  },
  periodLabel: {
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 0.5,
    textTransform: "uppercase",
  },
  periodButtons: {
    flexDirection: "row",
    gap: 8,
    flexWrap: "wrap",
  },
  heroCard: {
    borderRadius: 14,
  },
  heroEyebrow: {
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 0.6,
    textTransform: "uppercase",
  },
  heroValueRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 6,
    flexWrap: "wrap",
    marginTop: 4,
  },
  heroValue: {
    fontSize: 38,
    lineHeight: 40,
    fontWeight: "700",
    letterSpacing: -1,
  },
  heroUnit: {
    fontSize: 14,
    fontWeight: "500",
    marginBottom: 5,
  },
  heroMetricRow: {
    flexDirection: "row",
    gap: 14,
    marginTop: 14,
    paddingTop: 14,
    borderTopWidth: 1,
  },
  heroMetricItem: {
    flex: 1,
    gap: 4,
  },
  heroMetricLabel: {
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 0.5,
    textTransform: "uppercase",
  },
  heroMetricValue: {
    fontSize: 16,
    lineHeight: 20,
    fontWeight: "700",
    letterSpacing: -0.2,
  },
  breakdownList: {
    gap: 10,
  },
  breakdownRow: {
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 10,
  },
  breakdownRowEmpty: {
    opacity: 0.65,
  },
  breakdownTopRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  platformMark: {
    width: 40,
    height: 40,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  platformMarkText: {
    fontSize: 12.5,
    fontWeight: "800",
    letterSpacing: 0.5,
  },
  breakdownMeta: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  breakdownNameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexWrap: "wrap",
  },
  breakdownName: {
    flexShrink: 1,
    fontSize: 15,
    fontWeight: "700",
  },
  breakdownSubline: {
    fontSize: 11.5,
    lineHeight: 16,
  },
  breakdownValueWrap: {
    alignItems: "flex-end",
    gap: 2,
  },
  breakdownValue: {
    fontSize: 18,
    lineHeight: 21,
    fontWeight: "700",
    letterSpacing: -0.3,
  },
  breakdownCurrency: {
    fontSize: 10.5,
    lineHeight: 12,
    fontWeight: "600",
  },
  breakdownDetailRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingTop: 10,
    borderTopWidth: 1,
    borderStyle: "dashed",
    flexWrap: "wrap",
  },
  breakdownDetailText: {
    fontSize: 11,
    lineHeight: 15,
  },
  breakdownDetailValue: {
    fontSize: 11.5,
    lineHeight: 15,
    fontWeight: "700",
  },
  statementEmpty: {
    paddingHorizontal: 14,
    paddingVertical: 18,
    gap: 6,
  },
  pendingPayoutRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  pendingPayoutLabel: {
    fontSize: 13,
    fontWeight: "700",
  },
  pendingPayoutValue: {
    fontSize: 16,
    lineHeight: 20,
    fontWeight: "700",
  },
  emptyPeriodText: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: "600",
  },
});
