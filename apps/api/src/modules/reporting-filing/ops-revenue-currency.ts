import type { OpsRevenueRow } from "./ops-revenue-selection";

export interface OpsRevenueCurrencyIntegrity {
  rowCount: number;
  validFareCount: number;
  missingFareCount: number;
  currencies: readonly string[];
  isMixedCurrency: boolean;
  singleCurrency: string | null;
}

// A blank/whitespace-only currency or a non-safe-integer/negative
// amountMinor (NaN, fractional, negative) is a malformed fare, not a 0
// actual-revenue fare, which is legitimate and must stay valid.
function hasValidFare(
  fare: OpsRevenueRow["fare"],
): fare is OpsRevenueRow["fare"] & { currency: string; amountMinor: number } {
  return (
    fare != null &&
    typeof fare.currency === "string" &&
    fare.currency.trim().length > 0 &&
    Number.isSafeInteger(fare.amountMinor) &&
    fare.amountMinor >= 0
  );
}

/**
 * Reads only rows already produced by `selectOpsRevenueRows` /
 * `selectScopedOpsRevenueRows` — it does not re-run tenant scoping,
 * period/service filtering, or fare-source resolution, and it never
 * converts or sums `fare.amountMinor`. `singleCurrency` is populated only
 * when every row carries a valid fare in the same currency; it is null for
 * an empty row set, for mixed currencies, and whenever any row lacks a
 * valid fare/currency, so callers can never read it as a total safe to use
 * as-is.
 */
export function checkOpsRevenueCurrencyIntegrity(
  rows: readonly OpsRevenueRow[],
): OpsRevenueCurrencyIntegrity {
  const currencySet = new Set<string>();
  let validFareCount = 0;
  let missingFareCount = 0;

  for (const row of rows) {
    const fare = row?.fare;
    if (hasValidFare(fare)) {
      validFareCount++;
      currencySet.add(fare.currency);
    } else {
      missingFareCount++;
    }
  }

  const currencies = Array.from(currencySet).sort();
  const isMixedCurrency = currencies.length > 1;
  const singleCurrency =
    currencies.length === 1 && missingFareCount === 0
      ? (currencies[0] ?? null)
      : null;

  return {
    rowCount: rows.length,
    validFareCount,
    missingFareCount,
    currencies,
    isMixedCurrency,
    singleCurrency,
  };
}
