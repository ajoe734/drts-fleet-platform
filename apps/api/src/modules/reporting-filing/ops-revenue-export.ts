import { createHash } from "node:crypto";
import type {
  OpsRevenueExportDescriptor,
  OpsRevenueExportQuery,
  OpsRevenueRow,
} from "@drts/contracts";
import {
  opsRevenueExportFields,
  opsRevenueSnapshotPayload,
} from "@drts/contracts";
import { ApiRequestError } from "../../common/api-envelope";
import type { BootstrapRequestIdentity } from "../../common/auth";
import { toCsv } from "../../common/csv";

export function describeOpsRevenueExport(
  identity: BootstrapRequestIdentity | null,
): OpsRevenueExportDescriptor {
  const enabled =
    identity?.realm === "ops" &&
    identity.actorType === "ops_user" &&
    !!identity.actorId?.trim() &&
    identity.tenantId == null &&
    identity.partnerId == null &&
    Array.isArray(identity.roles) &&
    !identity.roles.includes("ops_observer") &&
    (identity.roles.includes("ops_finance_reviewer") ||
      identity.roles.includes("ops_manager"));

  return enabled
    ? { action: "export", riskLevel: "medium", enabled }
    : {
        action: "export",
        riskLevel: "medium",
        enabled: false,
        disabledReasonCode: "ops_revenue_role_required",
      };
}

const dayMs = 86_400_000;
const fields = new Set([
  "period",
  "serviceBucket",
  "vehicleId",
  "referenceMs",
  "startMs",
  "endMs",
  "snapshot",
]);

/** Reject ambiguous or partial filters instead of silently widening a download. */
export function parseOpsRevenueExportQuery(
  query: Record<string, unknown>,
): OpsRevenueExportQuery {
  const { period, serviceBucket, vehicleId, snapshot } = query;
  const instant = (value: unknown) =>
    typeof value === "string" && /^\d{13}$/.test(value) ? Number(value) : NaN;
  const referenceMs = instant(query.referenceMs);
  const startMs = instant(query.startMs);
  const endMs = instant(query.endMs);
  // The dashboard supplies local calendar bounds. Its midnight can differ
  // from the API host's, and calendar subtraction may span a DST transition.
  const todayMs = period === "yesterday" ? endMs : endMs - dayMs;
  const days = period === "7d" ? 7 : period === "30d" ? 30 : 1;
  if (
    Object.keys(query).some((key) => !fields.has(key)) ||
    (period !== "today" &&
      period !== "yesterday" &&
      period !== "7d" &&
      period !== "30d") ||
    (serviceBucket !== "all" &&
      serviceBucket !== "standard_taxi" &&
      serviceBucket !== "business_dispatch") ||
    typeof vehicleId !== "string" ||
    !vehicleId ||
    vehicleId.trim() !== vehicleId ||
    typeof snapshot !== "string" ||
    !/^[a-f0-9]{64}$/.test(snapshot) ||
    ![referenceMs, startMs, endMs].every(Number.isFinite) ||
    referenceMs < todayMs ||
    referenceMs >= todayMs + dayMs + 3_600_000 ||
    Math.abs(endMs - startMs - days * dayMs) > (days === 1 ? 0 : 3_600_000)
  ) {
    throw new ApiRequestError(
      400,
      "OPS_REVENUE_INVALID_FILTERS",
      "Invalid revenue export filters.",
    );
  }
  return {
    period,
    serviceBucket,
    vehicleId,
    referenceMs,
    startMs,
    endMs,
    snapshot,
  };
}

export function renderOpsRevenueCsv(rows: OpsRevenueRow[], snapshot: string) {
  if (
    createHash("sha256")
      .update(opsRevenueSnapshotPayload(rows))
      .digest("hex") !== snapshot
  ) {
    throw new ApiRequestError(
      409,
      "OPS_REVENUE_CHANGED",
      "Revenue changed. Refresh the page before exporting.",
    );
  }
  const csv = toCsv([
    [
      "completedAt",
      "tenantId",
      "orderId",
      "taskId",
      "vehicleId",
      "serviceBucket",
      "channel",
      "fare",
      "currency",
      "fareSource",
    ],
    ...rows.map((row) => {
      const fields = opsRevenueExportFields(row);
      const minor = fields[7];
      // Decimal display units, without rounding a large integer via floating point.
      const fare =
        minor == null
          ? null
          : Math.floor(minor / 100) +
            "." +
            String(minor % 100).padStart(2, "0");
      return [...fields.slice(0, 7), fare, fields[8], fields[9]];
    }),
  ]);
  return Buffer.from(csv, "utf8");
}
