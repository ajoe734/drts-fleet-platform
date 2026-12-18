import { HttpStatus, Injectable, Logger, Optional } from "@nestjs/common";
import { DatabaseService } from "../../common/db";
import { ApiRequestError } from "../../common/api-envelope";
import { DEFAULT_PRODUCT_TIMEZONE } from "@drts/contracts";
import type { MoneyAmount, PlatformCode } from "@drts/contracts";

export interface PlatformEarningsAggregateRow {
  platform_code: string;
  currency_code: string;
  gross_minor: number;
  fee_minor: number;
  subsidy_minor: number;
  net_minor: number;
}

export interface PlatformEarningsAggregateItem {
  platformCode: PlatformCode;
  grossEarning: MoneyAmount;
  serviceFee: MoneyAmount;
  subsidy: MoneyAmount;
  netAmount: MoneyAmount;
}

// USER calendar definition (2026-10-16; task UAT records immutable authority):
// week is the complete current Asia/Taipei Monday-through-Sunday calendar week.
// V0018 stores period_date as DATE: inclusive Monday..Sunday is equivalent to
// Monday 00:00 inclusive through next Monday 00:00 exclusive in that timezone.
// Today/month retain their existing complete calendar-date bounds.
export const PLATFORM_EARNINGS_TIMEZONE = DEFAULT_PRODUCT_TIMEZONE;
export const PLATFORM_EARNINGS_PERIODS = ["today", "week", "month"] as const;
export type PlatformEarningsPeriod = (typeof PLATFORM_EARNINGS_PERIODS)[number];
export interface PlatformEarningsPeriodRange {
  period: PlatformEarningsPeriod;
  startDate: string;
  endDate: string;
  timeZone: string;
}

function extractCalendarDatePartsInTimeZone(
  referenceDate: Date,
  timeZone: string,
): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(referenceDate);

  const year = Number(parts.find((part) => part.type === "year")?.value);
  const month = Number(parts.find((part) => part.type === "month")?.value);
  const day = Number(parts.find((part) => part.type === "day")?.value);

  if (
    !Number.isFinite(year) ||
    !Number.isFinite(month) ||
    !Number.isFinite(day)
  ) {
    throw new Error(`Unable to derive calendar date in timezone ${timeZone}`);
  }

  return { year, month, day };
}

function formatUtcCalendarDate(utcDate: Date): string {
  const year = String(utcDate.getUTCFullYear()).padStart(4, "0");
  const month = String(utcDate.getUTCMonth() + 1).padStart(2, "0");
  const day = String(utcDate.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function resolvePlatformEarningsPeriodRange(
  period?: string | null,
  referenceDate: Date = new Date(),
): PlatformEarningsPeriodRange | null {
  const timeZone = PLATFORM_EARNINGS_TIMEZONE;
  if (period === undefined || period === null) {
    return null;
  }

  const normalized = typeof period === "string" ? period.trim() : "";
  if (
    !normalized ||
    !(PLATFORM_EARNINGS_PERIODS as readonly string[]).includes(normalized)
  ) {
    const message = `Invalid earnings period "${period}". Expected one of: ${PLATFORM_EARNINGS_PERIODS.join(", ")}.`;
    const error = new ApiRequestError(
      HttpStatus.BAD_REQUEST,
      "INVALID_EARNINGS_PERIOD",
      message,
      {
        period,
        allowedPeriods: [...PLATFORM_EARNINGS_PERIODS],
      },
      false,
    );
    throw error;
  }

  const validPeriod = normalized as PlatformEarningsPeriod;
  const { year, month, day } = extractCalendarDatePartsInTimeZone(
    referenceDate,
    timeZone,
  );
  const anchorUtc = new Date(Date.UTC(year, month - 1, day));
  const todayIso = formatUtcCalendarDate(anchorUtc);

  if (validPeriod === "today") {
    return {
      period: "today",
      startDate: todayIso,
      endDate: todayIso,
      timeZone,
    };
  }

  if (validPeriod === "week") {
    const utcDayOfWeek = anchorUtc.getUTCDay();
    const daysSinceMonday = (utcDayOfWeek + 6) % 7;
    const weekStartUtc = new Date(
      Date.UTC(year, month - 1, day - daysSinceMonday),
    );
    const weekEndUtc = new Date(
      Date.UTC(year, month - 1, day - daysSinceMonday + 6),
    );
    return {
      period: "week",
      startDate: formatUtcCalendarDate(weekStartUtc),
      endDate: formatUtcCalendarDate(weekEndUtc),
      timeZone,
    };
  }

  const monthStartUtc = new Date(Date.UTC(year, month - 1, 1));
  const monthEndUtc = new Date(Date.UTC(year, month, 0));
  return {
    period: "month",
    startDate: formatUtcCalendarDate(monthStartUtc),
    endDate: formatUtcCalendarDate(monthEndUtc),
    timeZone,
  };
}

// Non-UUID identities the driver-earnings demo/fallback seed recognizes
// (see PlatformEarningsService's PLATFORM_EARNINGS_SEED/DEMO_DRIVER_ALIASES).
// ops.phase1_platform_earnings_ledger.driver_id is a strict uuid column, so
// handing one of these literal strings to Postgres throws 22P02
// (invalid_text_representation). They are known, verified identities (not
// arbitrary caller input), so the query binds SQL NULL for $1 instead: the
// comparison `driver_id = NULL` is valid for a uuid column and simply never
// matches, yielding zero rows through the normal success path rather than a
// database error. The service's existing seeded in-memory fallback then
// supplies this driver's breakdown. Any other identity (including a genuine
// UUID, or an unrecognized non-UUID string) is passed through unchanged, so
// real lookups and genuine SQL/connectivity failures are not masked and no
// identity is ever substituted with another driver's data.
const KNOWN_DEMO_DRIVER_IDENTITIES: ReadonlySet<string> = new Set([
  "drv-demo-001",
  "drv-demo-002",
  "demo-driver",
  "driver-demo-001",
]);

@Injectable()
export class PlatformEarningsRepository {
  private readonly logger = new Logger(PlatformEarningsRepository.name);

  constructor(@Optional() private readonly db?: DatabaseService) {}

  isEnabled() {
    return this.db?.isEnabled() ?? false;
  }

  async aggregateByDriver(
    driverId: string,
    period?: string,
    referenceDate?: Date,
  ): Promise<PlatformEarningsAggregateItem[]> {
    const range = resolvePlatformEarningsPeriodRange(period, referenceDate);
    if (!this.isEnabled()) return [];
    const queryDriverId: string | null = KNOWN_DEMO_DRIVER_IDENTITIES.has(
      driverId,
    )
      ? null
      : driverId;
    try {
      const result = await this.db!.query<PlatformEarningsAggregateRow>(
        `SELECT platform_code,
                COALESCE(currency_code, 'TWD') AS currency_code,
                SUM(gross_minor)   AS gross_minor,
                SUM(fee_minor)     AS fee_minor,
                SUM(subsidy_minor) AS subsidy_minor,
                SUM(net_minor)     AS net_minor
         FROM ops.phase1_platform_earnings_ledger
         WHERE driver_id = $1
         ${range ? "AND period_date >= $2::date AND period_date <= $3::date" : ""}
         GROUP BY platform_code, currency_code
         ORDER BY platform_code`,
        range
          ? [queryDriverId, range.startDate, range.endDate]
          : [queryDriverId],
      );

      return result.rows.map((row) => ({
        platformCode: row.platform_code as PlatformCode,
        grossEarning: {
          currency: row.currency_code,
          amountMinor: Number(row.gross_minor ?? 0),
        },
        serviceFee: {
          currency: row.currency_code,
          amountMinor: Number(row.fee_minor ?? 0),
        },
        subsidy: {
          currency: row.currency_code,
          amountMinor: Number(row.subsidy_minor ?? 0),
        },
        netAmount: {
          currency: row.currency_code,
          amountMinor: Number(row.net_minor ?? 0),
        },
      }));
    } catch (err) {
      this.logger.warn(
        `Failed to aggregate platform earnings for ${driverId}: ${err}`,
      );
      throw new ApiRequestError(
        HttpStatus.SERVICE_UNAVAILABLE,
        "PLATFORM_EARNINGS_READ_UNAVAILABLE",
        "Platform earnings canonical read is currently unavailable.",
        undefined,
        true,
      );
    }
  }
}
