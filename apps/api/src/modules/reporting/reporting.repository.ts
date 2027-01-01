import { Injectable, Logger, Optional } from "@nestjs/common";

import { COMPLAINT_STATISTICS_TIME_ZONE } from "@drts/contracts";
import type {
  ReferralMonthlyRatingQuery,
  ComplaintCaseRecord,
  DispatchAssignmentRecord,
  DispatchDailyRecord,
  DispatchJobRecord,
  DispatchableSupplySnapshotRecord,
  DispatchTraceLogRecord,
  DriverTaskRecord,
  OwnedOrderRecord,
  SixMonthOperationsSummary,
} from "@drts/contracts";

import { DatabaseService } from "../../common/db";
import type {
  ComplaintStatisticsSource,
  DispatchableSupplyMonthTotal,
} from "./operations-metrics";

const TAIPEI_DATE_FORMATTER = new Intl.DateTimeFormat("en", {
  timeZone: COMPLAINT_STATISTICS_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function toTaipeiDate(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const time = Date.parse(value);
  if (!Number.isFinite(time)) {
    const trimmed = value.trim();
    return /^\d{4}-\d{2}-\d{2}/.test(trimmed) ? trimmed.slice(0, 10) : null;
  }
  const parts = TAIPEI_DATE_FORMATTER.formatToParts(new Date(time));
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  return year && month && day ? `${year}-${month}-${day}` : null;
}

type DispatchDailyRecordRow = {
  service_date: string;
  order_id: string;
  order_no: string;
  order_source: string;
  tenant_id: string | null;
  partner_id: string | null;
  service_product_code: string;
  requested_at: string;
  reservation_time: string | null;
  pickup_address_snapshot: string;
  dropoff_address_snapshot: string | null;
  first_dispatch_at: string | null;
  first_assigned_at: string | null;
  final_driver_id: string | null;
  final_vehicle_id: string | null;
  final_plate_no: string | null;
  eta_seconds_at_assignment: number | null;
  arrived_pickup_at: string | null;
  trip_started_at: string | null;
  trip_completed_at: string | null;
  final_status: string;
  redispatch_count: number;
  cancellation_reason: string | null;
  complaint_count: number;
  generated_at: string;
};

type JsonRecordRow = {
  record: unknown;
};

type DispatchableSupplySnapshotRow = {
  snapshot_at: string;
  business_area: string;
  service_product_code: string;
  dispatchable_vehicle_count: number;
  available_driver_count: number;
  source_health: DispatchableSupplySnapshotRecord["sourceHealth"];
  generated_at: string;
};

type MonthlyOperationsSummaryRow = {
  period_month: string;
  business_area: string;
  service_product_code: string;
  demand_request_count: number;
  actual_dispatch_count: number;
  completed_trip_count: number;
  cancelled_order_count: number;
  average_dispatchable_vehicle_count: string | number;
  valid_snapshot_count: number;
  expected_snapshot_count: number;
  snapshot_coverage_rate: string | number;
  complaint_count: number;
  complaints_by_category: Record<string, number> | string;
  generated_at: string;
};

export type DailyDispatchRecordQuery = {
  serviceDate?: string;
  serviceDateFrom?: string;
  serviceDateTo?: string;
  orderId?: string;
  orderSource?: string;
  tenantId?: string;
  partnerId?: string;
  serviceProductCode?: string;
  finalStatus?: string;
};

export type DispatchableSupplySnapshotQuery = {
  snapshotAt?: string;
  snapshotAtFrom?: string;
  snapshotAtTo?: string;
  businessArea?: string;
  serviceProductCode?: string;
  sourceHealth?: DispatchableSupplySnapshotRecord["sourceHealth"];
};

/** First instant of a YYYY-MM month in Asia/Taipei (UTC+8, no DST). */
function taipeiMonthStart(periodMonth: string) {
  return `${periodMonth}-01T00:00:00+08:00`;
}

function nextMonth(periodMonth: string) {
  const [year, month] = periodMonth.split("-").map(Number) as [number, number];
  return month === 12
    ? `${year + 1}-01`
    : `${year}-${String(month + 1).padStart(2, "0")}`;
}

// Punctuality and monthly complaint statistics are derived when the window is
// previewed; the persisted monthly read model keeps its original columns.
export type MonthlyOperationsSummaryRecord = Omit<
  SixMonthOperationsSummary,
  | "from"
  | "to"
  | "businessArea"
  | "serviceProductCode"
  | "lateArrivalThresholdMinutes"
  | "onTimeTripCount"
  | "lateTripCount"
  | "noShowTripCount"
  | "punctualityUnknownTripCount"
  | "complaintCreatedLowRatingAutoCount"
  | "complaintCreatedManualCount"
  | "complaintClosedLowRatingAutoCount"
  | "complaintClosedManualCount"
  | "complaintOverdueLowRatingAutoCount"
  | "complaintOverdueManualCount"
  | "complaintStatisticsAsOf"
  | "drilldown"
> & {
  periodMonth: string;
  businessArea: string;
  serviceProductCode: string;
};

export type MonthlyOperationsSummaryQuery = {
  periodMonth?: string;
  periodMonthFrom?: string;
  periodMonthTo?: string;
  businessArea?: string;
  serviceProductCode?: string;
};

/**
 * The fields the daily and monthly dispatch reports calculate with. A stored
 * order carries several KB more (spatial audit, compliance, requirements) that
 * no report reads, so PostgreSQL sends only these. The record types below are
 * narrowed to the same lists: a calculation cannot use a field that is not
 * read here.
 */
const REPORT_ORDER_FIELDS = [
  "orderId",
  "orderNo",
  "orderSource",
  "tenantId",
  "partnerId",
  "businessDispatchSubtype",
  "serviceBucket",
  "dispatchSemantics",
  "reservationWindowStart",
  "createdAt",
  "status",
  "cancelReason",
  "pickup",
  "dropoff",
  "referralPassengerLifecycle",
] as const satisfies readonly (keyof OwnedOrderRecord)[];
const REPORT_DISPATCH_JOB_FIELDS = [
  "dispatchJobId",
  "orderId",
  "latestEtaMinutes",
  "createdAt",
  "updatedAt",
] as const satisfies readonly (keyof DispatchJobRecord)[];
const REPORT_DISPATCH_ASSIGNMENT_FIELDS = [
  "assignmentId",
  "dispatchJobId",
  "orderId",
  "driverId",
  "vehicleId",
  "createdAt",
  "updatedAt",
] as const satisfies readonly (keyof DispatchAssignmentRecord)[];
const REPORT_DRIVER_TASK_FIELDS = [
  "taskId",
  "orderId",
  "assignmentId",
  "status",
  "acceptedAt",
  "arrivedPickupAt",
  "startedAt",
  "completedAt",
] as const satisfies readonly (keyof DriverTaskRecord)[];
const REPORT_TRACE_LOG_FIELDS = [
  "orderId",
  "eventType",
  "details",
  "createdAt",
] as const satisfies readonly (keyof DispatchTraceLogRecord)[];

/**
 * Every trace event the reports calculate with: the three trip times and the
 * redispatch count. Other events are never read from PostgreSQL.
 */
export const REPORT_TRACE_EVENTS = {
  arrivedPickup: "driver.arrived_pickup",
  startedTrip: "driver.started_trip",
  completedTrip: "driver.completed_trip",
  redispatchRequired: "dispatch.redispatch_required",
} as const;

export type ReportOrderRecord = Pick<
  OwnedOrderRecord,
  (typeof REPORT_ORDER_FIELDS)[number]
>;
export type ReportDispatchJobRecord = Pick<
  DispatchJobRecord,
  (typeof REPORT_DISPATCH_JOB_FIELDS)[number]
>;
export type ReportDispatchAssignmentRecord = Pick<
  DispatchAssignmentRecord,
  (typeof REPORT_DISPATCH_ASSIGNMENT_FIELDS)[number]
>;
export type ReportDriverTaskRecord = Pick<
  DriverTaskRecord,
  (typeof REPORT_DRIVER_TASK_FIELDS)[number]
>;
export type ReportTraceLogRecord = Pick<
  DispatchTraceLogRecord,
  (typeof REPORT_TRACE_LOG_FIELDS)[number]
>;

export type DispatchDailyRecordSource = {
  orders: ReportOrderRecord[];
  dispatchJobs: ReportDispatchJobRecord[];
  dispatchAssignments: ReportDispatchAssignmentRecord[];
  driverTasks: ReportDriverTaskRecord[];
  dispatchTraceLogs: ReportTraceLogRecord[];
  complaintCases: ComplaintCaseRecord[];
};

type ReferralMonthlyRatingSource = {
  orders: OwnedOrderRecord[];
  driverTasks: DriverTaskRecord[];
  dispatchAssignments: DispatchAssignmentRecord[];
};

/** `nextAfterOrderId` is null on the last page. */
export type DispatchDailyRecordSourcePage = {
  source: DispatchDailyRecordSource;
  nextAfterOrderId: string | null;
};

/** Orders whose reporting source is held in memory at the same time. */
export const DAILY_DISPATCH_SOURCE_PAGE_SIZE = 200;

/**
 * Order times whose first ten characters are within one day of their Taipei
 * date: an ISO date that exists in every year, optionally with a time and an
 * offset below 15 hours. PostgreSQL skips an order by date only when its time
 * has this form. Everything else (missing, unparseable, 29 February, 24:00 and
 * other forms JavaScript reads in its own way) is always read and left to the
 * report's own date rule.
 */
const PLAIN_ORDER_TIME =
  /^\d{4}-((0[1-9]|1[0-2])-(0[1-9]|1\d|2[0-8])|(0[13-9]|1[0-2])-(29|30)|(0[13578]|1[02])-31)(T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-](0\d|1[0-4]):[0-5]\d)?)?$/;

/**
 * The calendar date a query bound stands for, moved by `days`; null when the
 * bound is no calendar date. Such a bound does not narrow the SQL read, and
 * the report still compares it as before.
 */
function shiftedCalendarDate(
  value: string | undefined,
  days: number,
): string | null {
  const date = value?.slice(0, 10) ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (
    !Number.isFinite(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== date
  ) {
    return null;
  }
  parsed.setUTCDate(parsed.getUTCDate() + days);
  const shifted = parsed.toISOString().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(shifted) ? shifted : null;
}

@Injectable()
export class ReportingRepository {
  private readonly logger = new Logger(ReportingRepository.name);

  constructor(@Optional() private readonly databaseService?: DatabaseService) {}

  isEnabled() {
    return this.databaseService?.isEnabled() ?? false;
  }

  async upsertDailyDispatchRecords(records: readonly DispatchDailyRecord[]) {
    if (!this.isEnabled() || records.length === 0) {
      return;
    }

    const deduplicatedByOrderId = new Map<string, DispatchDailyRecord>();
    for (const record of records) {
      const targetServiceDate =
        toTaipeiDate(record.reservationTime ?? record.requestedAt) ??
        this.normalizeServiceDate(record.serviceDate);
      const normalizedRecord: DispatchDailyRecord =
        record.serviceDate !== targetServiceDate
          ? { ...record, serviceDate: targetServiceDate }
          : record;
      const prior = deduplicatedByOrderId.get(record.orderId);
      if (!prior || prior.generatedAt <= normalizedRecord.generatedAt) {
        deduplicatedByOrderId.set(record.orderId, normalizedRecord);
      }
    }

    for (const record of deduplicatedByOrderId.values()) {
      await this.upsertSingleDailyDispatchRecord(record);
    }
  }

  private async upsertSingleDailyDispatchRecord(record: DispatchDailyRecord) {
    const targetServiceDate =
      toTaipeiDate(record.reservationTime ?? record.requestedAt) ??
      this.normalizeServiceDate(record.serviceDate);
    const rekeyExistingToTaipeiDaySql = `
      INSERT INTO reporting.dispatch_daily_records (
        service_date,
        order_id,
        order_no,
        order_source,
        tenant_id,
        partner_id,
        service_product_code,
        requested_at,
        reservation_time,
        pickup_address_snapshot,
        dropoff_address_snapshot,
        first_dispatch_at,
        first_assigned_at,
        final_driver_id,
        final_vehicle_id,
        final_plate_no,
        eta_seconds_at_assignment,
        arrived_pickup_at,
        trip_started_at,
        trip_completed_at,
        final_status,
        redispatch_count,
        cancellation_reason,
        complaint_count,
        generated_at
      )
      SELECT
        (
          COALESCE(existing.reservation_time, existing.requested_at)
          AT TIME ZONE 'Asia/Taipei'
        )::date AS service_date,
        existing.order_id,
        existing.order_no,
        existing.order_source,
        existing.tenant_id,
        existing.partner_id,
        existing.service_product_code,
        existing.requested_at,
        existing.reservation_time,
        existing.pickup_address_snapshot,
        existing.dropoff_address_snapshot,
        existing.first_dispatch_at,
        existing.first_assigned_at,
        existing.final_driver_id,
        existing.final_vehicle_id,
        existing.final_plate_no,
        existing.eta_seconds_at_assignment,
        existing.arrived_pickup_at,
        existing.trip_started_at,
        existing.trip_completed_at,
        existing.final_status,
        existing.redispatch_count,
        existing.cancellation_reason,
        existing.complaint_count,
        existing.generated_at
      FROM (
        SELECT *
        FROM reporting.dispatch_daily_records
        WHERE order_id = $1
        ORDER BY generated_at DESC, service_date DESC
        LIMIT 1
      ) existing
      WHERE existing.service_date <> (
        COALESCE(existing.reservation_time, existing.requested_at)
        AT TIME ZONE 'Asia/Taipei'
      )::date
      ON CONFLICT (service_date, order_id) DO UPDATE SET
        order_no = EXCLUDED.order_no,
        order_source = EXCLUDED.order_source,
        tenant_id = EXCLUDED.tenant_id,
        partner_id = EXCLUDED.partner_id,
        service_product_code = EXCLUDED.service_product_code,
        requested_at = EXCLUDED.requested_at,
        reservation_time = EXCLUDED.reservation_time,
        pickup_address_snapshot = EXCLUDED.pickup_address_snapshot,
        dropoff_address_snapshot = EXCLUDED.dropoff_address_snapshot,
        first_dispatch_at = EXCLUDED.first_dispatch_at,
        first_assigned_at = EXCLUDED.first_assigned_at,
        final_driver_id = EXCLUDED.final_driver_id,
        final_vehicle_id = EXCLUDED.final_vehicle_id,
        final_plate_no = EXCLUDED.final_plate_no,
        eta_seconds_at_assignment = EXCLUDED.eta_seconds_at_assignment,
        arrived_pickup_at = EXCLUDED.arrived_pickup_at,
        trip_started_at = EXCLUDED.trip_started_at,
        trip_completed_at = EXCLUDED.trip_completed_at,
        final_status = EXCLUDED.final_status,
        redispatch_count = EXCLUDED.redispatch_count,
        cancellation_reason = EXCLUDED.cancellation_reason,
        complaint_count = EXCLUDED.complaint_count,
        generated_at = EXCLUDED.generated_at
      WHERE reporting.dispatch_daily_records.generated_at <= EXCLUDED.generated_at
    `;
    const rekeyExistingToTaipeiDayValues = [record.orderId];
    const upsertSql = `
      INSERT INTO reporting.dispatch_daily_records (
        service_date,
        order_id,
        order_no,
        order_source,
        tenant_id,
        partner_id,
        service_product_code,
        requested_at,
        reservation_time,
        pickup_address_snapshot,
        dropoff_address_snapshot,
        first_dispatch_at,
        first_assigned_at,
        final_driver_id,
        final_vehicle_id,
        final_plate_no,
        eta_seconds_at_assignment,
        arrived_pickup_at,
        trip_started_at,
        trip_completed_at,
        final_status,
        redispatch_count,
        cancellation_reason,
        complaint_count,
        generated_at
      )
      SELECT
        $1::date, $2, $3, $4, $5, $6, $7, $8, $9, $10,
        $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
        $21, $22, $23, $24, $25::timestamptz
      WHERE NOT EXISTS (
        SELECT 1
        FROM reporting.dispatch_daily_records existing
        WHERE existing.order_id = $2
          AND existing.service_date = (
            COALESCE(existing.reservation_time, existing.requested_at)
            AT TIME ZONE 'Asia/Taipei'
          )::date
          AND existing.generated_at > $25::timestamptz
      )
      ON CONFLICT (service_date, order_id) DO UPDATE SET
        order_no = EXCLUDED.order_no,
        order_source = EXCLUDED.order_source,
        tenant_id = EXCLUDED.tenant_id,
        partner_id = EXCLUDED.partner_id,
        service_product_code = EXCLUDED.service_product_code,
        requested_at = EXCLUDED.requested_at,
        reservation_time = EXCLUDED.reservation_time,
        pickup_address_snapshot = EXCLUDED.pickup_address_snapshot,
        dropoff_address_snapshot = EXCLUDED.dropoff_address_snapshot,
        first_dispatch_at = EXCLUDED.first_dispatch_at,
        first_assigned_at = EXCLUDED.first_assigned_at,
        final_driver_id = EXCLUDED.final_driver_id,
        final_vehicle_id = EXCLUDED.final_vehicle_id,
        final_plate_no = EXCLUDED.final_plate_no,
        eta_seconds_at_assignment = EXCLUDED.eta_seconds_at_assignment,
        arrived_pickup_at = EXCLUDED.arrived_pickup_at,
        trip_started_at = EXCLUDED.trip_started_at,
        trip_completed_at = EXCLUDED.trip_completed_at,
        final_status = EXCLUDED.final_status,
        redispatch_count = EXCLUDED.redispatch_count,
        cancellation_reason = EXCLUDED.cancellation_reason,
        complaint_count = EXCLUDED.complaint_count,
        generated_at = EXCLUDED.generated_at
      WHERE reporting.dispatch_daily_records.generated_at <= EXCLUDED.generated_at
    `;
    const upsertValues = [
      targetServiceDate,
      record.orderId,
      record.orderNo,
      record.orderSource,
      record.tenantId,
      record.partnerId,
      record.serviceProductCode,
      record.requestedAt,
      record.reservationTime,
      record.pickupAddressSnapshot,
      record.dropoffAddressSnapshot,
      record.firstDispatchAt,
      record.firstAssignedAt,
      record.finalDriverId,
      record.finalVehicleId,
      record.finalPlateNo,
      record.etaSecondsAtAssignment,
      record.arrivedPickupAt,
      record.tripStartedAt,
      record.tripCompletedAt,
      record.finalStatus,
      record.redispatchCount,
      record.cancellationReason,
      record.complaintCount,
      record.generatedAt,
    ];
    const deleteStaleDaysSql = `
      DELETE FROM reporting.dispatch_daily_records
      WHERE order_id = $1
        AND service_date <> $2::date
        AND (
          service_date <> (
            COALESCE(reservation_time, requested_at)
            AT TIME ZONE 'Asia/Taipei'
          )::date
          OR generated_at <= $3::timestamptz
        )
    `;
    const deleteStaleDaysValues = [
      record.orderId,
      targetServiceDate,
      record.generatedAt,
    ];

    if (typeof this.databaseService?.connect === "function") {
      const client = await this.databaseService.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [`reporting.dispatch_daily_records:${record.orderId}`],
        );
        await client.query(
          rekeyExistingToTaipeiDaySql,
          rekeyExistingToTaipeiDayValues,
        );
        await client.query(upsertSql, upsertValues);
        await client.query(deleteStaleDaysSql, deleteStaleDaysValues);
        await client.query("COMMIT");
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          /* Keep the original persistence failure. */
        }
        throw error;
      } finally {
        client.release();
      }
      return;
    }

    await this.databaseService!.query(
      rekeyExistingToTaipeiDaySql,
      rekeyExistingToTaipeiDayValues,
    );
    await this.databaseService!.query(upsertSql, upsertValues);
    await this.databaseService!.query(
      deleteStaleDaysSql,
      deleteStaleDaysValues,
    );
  }

  async upsertDispatchableSupplySnapshots(
    records: readonly DispatchableSupplySnapshotRecord[],
  ) {
    if (!this.isEnabled() || records.length === 0) {
      return;
    }

    await Promise.all(
      records.map((record) =>
        this.databaseService!.query(
          `
            INSERT INTO reporting.dispatchable_supply_snapshots (
              snapshot_at,
              business_area,
              service_product_code,
              dispatchable_vehicle_count,
              available_driver_count,
              source_health,
              generated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
            ON CONFLICT (snapshot_at, business_area, service_product_code)
            DO UPDATE SET
              dispatchable_vehicle_count = EXCLUDED.dispatchable_vehicle_count,
              available_driver_count = EXCLUDED.available_driver_count,
              source_health = EXCLUDED.source_health,
              generated_at = EXCLUDED.generated_at
          `,
          [
            record.snapshotAt,
            record.businessArea,
            record.serviceProductCode,
            record.dispatchableVehicleCount,
            record.availableDriverCount,
            record.sourceHealth,
            record.generatedAt,
          ],
        ),
      ),
    );
  }

  async upsertMonthlyOperationsSummaries(
    records: readonly MonthlyOperationsSummaryRecord[],
    execute?: (sql: string, values: unknown[]) => Promise<unknown>,
  ) {
    if (!this.isEnabled() || records.length === 0) {
      return;
    }

    await Promise.all(
      records.map((record) =>
        (
          execute ??
          ((sql: string, values: unknown[]) =>
            this.databaseService!.query(sql, values))
        )(
          `
            INSERT INTO reporting.monthly_operations_summaries (
              period_month,
              business_area,
              service_product_code,
              demand_request_count,
              actual_dispatch_count,
              completed_trip_count,
              cancelled_order_count,
              average_dispatchable_vehicle_count,
              valid_snapshot_count,
              expected_snapshot_count,
              snapshot_coverage_rate,
              complaint_count,
              complaints_by_category,
              generated_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
              $11, $12, $13::jsonb, $14
            )
            ON CONFLICT (period_month, business_area, service_product_code)
            DO UPDATE SET
              demand_request_count = EXCLUDED.demand_request_count,
              actual_dispatch_count = EXCLUDED.actual_dispatch_count,
              completed_trip_count = EXCLUDED.completed_trip_count,
              cancelled_order_count = EXCLUDED.cancelled_order_count,
              average_dispatchable_vehicle_count =
                EXCLUDED.average_dispatchable_vehicle_count,
              valid_snapshot_count = EXCLUDED.valid_snapshot_count,
              expected_snapshot_count = EXCLUDED.expected_snapshot_count,
              snapshot_coverage_rate = EXCLUDED.snapshot_coverage_rate,
              complaint_count = EXCLUDED.complaint_count,
              complaints_by_category = EXCLUDED.complaints_by_category,
              generated_at = EXCLUDED.generated_at
          `,
          [
            record.periodMonth,
            record.businessArea,
            record.serviceProductCode,
            record.demandRequestCount,
            record.actualDispatchCount,
            record.completedTripCount,
            record.cancelledOrderCount,
            record.averageDispatchableVehicleCount,
            record.validSnapshotCount,
            record.expectedSnapshotCount,
            record.snapshotCoverageRate,
            record.complaintCount,
            JSON.stringify(record.complaintsByCategory),
            record.generatedAt,
          ],
        ),
      ),
    );
  }

  /** One SQL statement: committed order + task/assignment attribution share MVCC. */
  async loadReferralMonthlyRatingSource(
    query: ReferralMonthlyRatingQuery,
    fromInclusive: string,
    toExclusive: string,
  ): Promise<ReferralMonthlyRatingSource> {
    if (!this.isEnabled()) {
      throw new Error(
        "Canonical Referral monthly rating storage is unavailable.",
      );
    }
    const result = await this.databaseService!.query<JsonRecordRow>(
      `
        WITH selected_orders AS (
          SELECT o.order_id, o.record
          FROM ops.phase1_owned_orders o
          WHERE o.status = 'completed'
            AND o.record #> '{referralPassengerLifecycle,rating}' IS NOT NULL
            AND ((o.record #>> '{referralPassengerLifecycle,rating,submittedAt}')::timestamptz AT TIME ZONE 'Asia/Taipei')::date >= $1::date
            AND ((o.record #>> '{referralPassengerLifecycle,rating,submittedAt}')::timestamptz AT TIME ZONE 'Asia/Taipei')::date < $2::date
            AND ($3::text IS NULL OR o.record ->> 'tenantId' = $3::text)
            AND ($4::text IS NULL OR o.record ->> 'partnerId' = $4::text)
            AND ($5::text IS NULL OR o.record ->> 'partnerProgramId' = $5::text)
            AND ($6::text IS NULL OR o.record ->> 'partnerEntrySlug' = $6::text)
        )
        SELECT jsonb_build_object(
          'orders', coalesce((SELECT jsonb_agg(record ORDER BY order_id) FROM selected_orders), '[]'::jsonb),
          'driverTasks', coalesce((SELECT jsonb_agg(t.record ORDER BY t.task_id) FROM ops.phase1_driver_tasks t JOIN selected_orders o ON o.order_id = t.order_id), '[]'::jsonb),
          'dispatchAssignments', coalesce((SELECT jsonb_agg(a.record ORDER BY a.assignment_id) FROM ops.phase1_dispatch_assignments a JOIN selected_orders o ON o.order_id = a.order_id), '[]'::jsonb)
        ) AS record
      `,
      [
        fromInclusive,
        toExclusive,
        query.tenantId ?? null,
        query.partnerId ?? null,
        query.partnerProgramId ?? null,
        query.entrySlug ?? null,
      ],
    );
    const record = this.parseRecord<ReferralMonthlyRatingSource>(
      result.rows[0]?.record,
      "referral_monthly_rating_source",
    );
    if (
      !Array.isArray(record.orders) ||
      !Array.isArray(record.driverTasks) ||
      !Array.isArray(record.dispatchAssignments)
    ) {
      throw new Error("Invalid canonical Referral monthly rating source.");
    }
    return record;
  }

  async replaceMonthlyOperationsSummaries(
    records: readonly MonthlyOperationsSummaryRecord[],
    periods: readonly string[],
    query: MonthlyOperationsSummaryQuery = {},
  ) {
    if (!this.isEnabled() || periods.length === 0) return;
    const values: unknown[] = [[...periods]];
    const where = ["period_month = ANY($1::text[])"];
    if (query.businessArea) {
      values.push(query.businessArea);
      where.push("business_area = $" + values.length);
    }
    if (query.serviceProductCode) {
      values.push(query.serviceProductCode);
      where.push("service_product_code = $" + values.length);
    }
    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      // Serialize replacement writers of this derived read model. Readers keep
      // the previous committed report until the complete replacement commits.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["reporting.monthly_operations_summaries:rebuild"],
      );
      await client.query(
        `DELETE FROM reporting.monthly_operations_summaries WHERE ${where.join(" AND ")}`,
        values,
      );
      await this.upsertMonthlyOperationsSummaries(records, (sql, bound) =>
        client.query(sql, bound),
      );
      await client.query("COMMIT");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* Keep the original rebuild failure. */
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Orders with their dispatch, trip and complaint records. Without `orderIds`
   * it is the monthly reports' source: every order, because a complaint filed
   * in the window may belong to a trip outside it. Only the calculated fields
   * and trace events are read.
   */
  async loadDailyDispatchRecordSource(
    orderIds?: readonly string[],
  ): Promise<DispatchDailyRecordSource> {
    if (!this.isEnabled() || orderIds?.length === 0) {
      return {
        orders: [],
        dispatchJobs: [],
        dispatchAssignments: [],
        driverTasks: [],
        dispatchTraceLogs: [],
        complaintCases: [],
      };
    }

    const ids = orderIds ? [orderIds] : [];
    const ofOrders = orderIds
      ? "WHERE source.order_id = ANY($1::varchar[])"
      : "";
    const newestFirst =
      "ORDER BY source.updated_at DESC, source.created_at DESC";
    const [
      orders,
      dispatchJobs,
      dispatchAssignments,
      driverTasks,
      dispatchTraceLogs,
      complaintCases,
    ] = await Promise.all([
      this.readReportRecords<ReportOrderRecord>(
        "ops.phase1_owned_orders",
        REPORT_ORDER_FIELDS,
        `${ofOrders} ${newestFirst}`,
        ids,
      ),
      this.readReportRecords<ReportDispatchJobRecord>(
        "ops.phase1_dispatch_jobs",
        REPORT_DISPATCH_JOB_FIELDS,
        `${ofOrders} ${newestFirst}`,
        ids,
      ),
      this.readReportRecords<ReportDispatchAssignmentRecord>(
        "ops.phase1_dispatch_assignments",
        REPORT_DISPATCH_ASSIGNMENT_FIELDS,
        `${ofOrders} ${newestFirst}`,
        ids,
      ),
      this.readReportRecords<ReportDriverTaskRecord>(
        "ops.phase1_driver_tasks",
        REPORT_DRIVER_TASK_FIELDS,
        `${ofOrders} ${newestFirst}`,
        ids,
      ),
      this.readReportRecords<ReportTraceLogRecord>(
        "ops.phase1_dispatch_trace_logs",
        REPORT_TRACE_LOG_FIELDS,
        `WHERE source.event_type = ANY($1::varchar[])
         ${orderIds ? "AND source.order_id = ANY($2::varchar[])" : ""}
         ORDER BY source.created_at DESC`,
        [Object.values(REPORT_TRACE_EVENTS), ...ids],
      ),
      this.readReportRecords<ComplaintCaseRecord>(
        "crm.phase1_complaint_cases",
        null,
        `${orderIds ? "WHERE source.record ->> 'relatedOrderId' = ANY($1::text[])" : ""}
         ${newestFirst}`,
        ids,
      ),
    ]);
    return {
      orders,
      dispatchJobs,
      dispatchAssignments,
      driverTasks,
      dispatchTraceLogs,
      complaintCases,
    };
  }

  /**
   * One page of the daily report's source: the orders the query can match, in
   * order-id sequence after `afterOrderId`, with the records of exactly those
   * orders. The caller finishes a page before asking for the next, so an
   * unfiltered report never holds every order at once.
   */
  async loadDailyDispatchRecordSourcePage(
    query: DailyDispatchRecordQuery,
    afterOrderId: string | null,
  ): Promise<DispatchDailyRecordSourcePage> {
    const orderIds = await this.selectDailyReportOrderIds(query, afterOrderId);
    return {
      source: await this.loadDailyDispatchRecordSource(orderIds),
      nextAfterOrderId:
        orderIds.length === DAILY_DISPATCH_SOURCE_PAGE_SIZE
          ? orderIds.at(-1)!
          : null,
    };
  }

  /** Only the date and order conditions: order source and product are compared
   * after the report's own conversion, together with the exact date rule. */
  private async selectDailyReportOrderIds(
    query: DailyDispatchRecordQuery,
    afterOrderId: string | null,
  ): Promise<string[]> {
    const values: unknown[] = [];
    const bind = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };
    const where: string[] = [];
    if (afterOrderId !== null) {
      where.push(`source.order_id > ${bind(afterOrderId)}`);
    }
    if (query.orderId) {
      where.push(`source.order_id = ${bind(query.orderId)}`);
    }
    // One day wider on both sides: the report's own rule compares the Taipei
    // date and also rewrites rows stored under the former UTC date.
    const dateBounds = [
      [">=", shiftedCalendarDate(query.serviceDate, -1)],
      ["<=", shiftedCalendarDate(query.serviceDate, 1)],
      [">=", shiftedCalendarDate(query.serviceDateFrom, -1)],
      ["<=", shiftedCalendarDate(query.serviceDateTo, 1)],
    ].filter(([, date]) => date !== null);
    // OFFSET 0 keeps the order time a computed column, so each record is
    // decompressed for it once and not once per condition.
    let orderTime = "";
    if (dateBounds.length > 0) {
      orderTime = `
        CROSS JOIN LATERAL (
          SELECT COALESCE(
            source.record ->> 'reservationWindowStart',
            source.record ->> 'createdAt'
          ) AS starts_at
          OFFSET 0
        ) AS service`;
      const inRange = dateBounds.map(
        ([operator, date]) =>
          `left(service.starts_at, 10) COLLATE "C" ${operator} ${bind(date)}`,
      );
      where.push(
        `((service.starts_at ~ ${bind(PLAIN_ORDER_TIME.source)}) IS NOT TRUE
          OR (${inRange.join(" AND ")}))`,
      );
    }
    const result = await this.databaseService!.query<{ order_id: string }>(
      `
        SELECT source.order_id
        FROM ops.phase1_owned_orders AS source ${orderTime}
        ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY source.order_id
        LIMIT ${DAILY_DISPATCH_SOURCE_PAGE_SIZE}
      `,
      values,
    );
    return result.rows.map((row) => row.order_id);
  }

  /**
   * Stored records of one table, reduced by PostgreSQL to `fields` (null: the
   * whole record). A field the record does not have stays absent.
   */
  private async readReportRecords<T>(
    table: string,
    fields: readonly string[] | null,
    clauses: string,
    values: readonly unknown[] = [],
  ): Promise<T[]> {
    const from = fields
      ? `SELECT report.record FROM ${table} AS source
         CROSS JOIN LATERAL (
           SELECT jsonb_object_agg(field.key, field.value) AS record
           FROM jsonb_each(source.record) AS field
           WHERE field.key = ANY($${values.length + 1}::text[])
         ) AS report`
      : `SELECT source.record FROM ${table} AS source`;
    const result = await this.databaseService!.query<JsonRecordRow>(
      `${from} ${clauses}`,
      fields ? [...values, fields] : values,
    );
    return result.rows.map((row) => this.parseRecord<T>(row.record, table));
  }

  /**
   * Closure events and low-rating provenance for the monthly complaint
   * statistics. A low-rating case is one linked by an original rating writer:
   * passenger account / ride-token rating consents or a Referral rating.
   */
  async loadComplaintStatisticsSource(): Promise<ComplaintStatisticsSource> {
    if (!this.isEnabled()) {
      return { closures: [], lowRatingCaseNos: [] };
    }
    const result = await this.databaseService!.query<JsonRecordRow>(
      `
        SELECT jsonb_build_object(
          'closures', coalesce((
            SELECT jsonb_agg(
              jsonb_build_object(
                'caseNo', t.case_no,
                'closedAt', coalesce(t.record ->> 'createdAt', to_jsonb(t.created_at) #>> '{}')
              )
              ORDER BY t.created_at, t.entry_id
            )
            FROM crm.phase1_complaint_timelines t
            WHERE t.action = 'case_closed'
          ), '[]'::jsonb),
          'lowRatingCaseNos', coalesce((
            SELECT jsonb_agg(DISTINCT s.case_no ORDER BY s.case_no)
            FROM (
              SELECT complaint_case_no AS case_no
              FROM passenger.rating_consents
              WHERE complaint_case_no IS NOT NULL
              UNION
              SELECT complaint_case_no AS case_no
              FROM ops.passenger_ride_rating_consents
              WHERE complaint_case_no IS NOT NULL
              UNION
              SELECT o.record #>> '{referralPassengerLifecycle,rating,complaintCaseNo}' AS case_no
              FROM ops.phase1_owned_orders o
              WHERE o.record #>> '{referralPassengerLifecycle,rating,complaintCaseNo}' IS NOT NULL
            ) s
          ), '[]'::jsonb)
        ) AS record
      `,
    );
    const record = this.parseRecord<ComplaintStatisticsSource>(
      result.rows[0]?.record,
      "complaint_statistics_source",
    );
    if (
      !Array.isArray(record.closures) ||
      !Array.isArray(record.lowRatingCaseNos)
    ) {
      throw new Error("Invalid canonical complaint statistics source.");
    }
    return record;
  }

  async listDailyDispatchRecords(
    query: DailyDispatchRecordQuery = {},
  ): Promise<DispatchDailyRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }

    const whereClauses: string[] = [];
    const values: unknown[] = [];
    const bind = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };

    if (query.orderId) {
      whereClauses.push(`order_id = ${bind(query.orderId)}`);
    }
    if (query.orderSource) {
      whereClauses.push(`order_source = ${bind(query.orderSource)}`);
    }
    if (query.tenantId) {
      whereClauses.push(`tenant_id = ${bind(query.tenantId)}`);
    }
    if (query.partnerId) {
      whereClauses.push(`partner_id = ${bind(query.partnerId)}`);
    }
    if (query.serviceProductCode) {
      whereClauses.push(
        `service_product_code = ${bind(query.serviceProductCode)}`,
      );
    }

    // Every row of an order with a row in range, whichever day it is stored
    // under: the reconciliation below compares all rows of one order.
    const stored = (operator: string, bound: string) =>
      `(ranged.service_date ${operator} ${bound} OR (
          COALESCE(ranged.reservation_time, ranged.requested_at)
          AT TIME ZONE 'Asia/Taipei'
        )::date ${operator} ${bound})`;
    const dateClauses = [
      ["=", shiftedCalendarDate(query.serviceDate, 0)],
      [">=", shiftedCalendarDate(query.serviceDateFrom, 0)],
      ["<=", shiftedCalendarDate(query.serviceDateTo, 0)],
    ].flatMap(([operator, date]) =>
      date ? [stored(operator!, `${bind(date)}::date`)] : [],
    );
    if (dateClauses.length > 0) {
      whereClauses.push(`order_id IN (
          SELECT ranged.order_id
          FROM reporting.dispatch_daily_records AS ranged
          WHERE ${dateClauses.join(" AND ")}
        )`);
    }

    const where =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
    const result = await this.databaseService!.query<DispatchDailyRecordRow>(
      `
        SELECT
          service_date,
          order_id,
          order_no,
          order_source,
          tenant_id,
          partner_id,
          service_product_code,
          requested_at,
          reservation_time,
          pickup_address_snapshot,
          dropoff_address_snapshot,
          first_dispatch_at,
          first_assigned_at,
          final_driver_id,
          final_vehicle_id,
          final_plate_no,
          eta_seconds_at_assignment,
          arrived_pickup_at,
          trip_started_at,
          trip_completed_at,
          final_status,
          redispatch_count,
          cancellation_reason,
          complaint_count,
          generated_at
        FROM reporting.dispatch_daily_records
        ${where}
        ORDER BY service_date DESC, requested_at DESC, order_id DESC
      `,
      values,
    );

    const matchesQueryRow = (candidate: DispatchDailyRecord) =>
      this.matchesDateBounds(candidate, query) &&
      (!query.finalStatus || candidate.finalStatus === query.finalStatus);

    const mappedRows = result.rows.map((row) => this.mapRow(row));
    const recordsToReconcileByOrderId = new Map<string, DispatchDailyRecord>();
    const orderIdsWithMiskeyedRow = new Set<string>();
    const orderIdsSeen = new Set<string>();
    const orderIdsWithDuplicateRows = new Set<string>();
    const orderIdsTouchingQuery = new Set<string>();

    for (const record of mappedRows) {
      if (orderIdsSeen.has(record.orderId)) {
        orderIdsWithDuplicateRows.add(record.orderId);
      }
      orderIdsSeen.add(record.orderId);

      const expectedServiceDate =
        toTaipeiDate(record.reservationTime ?? record.requestedAt) ??
        record.serviceDate;
      if (record.serviceDate !== expectedServiceDate) {
        orderIdsWithMiskeyedRow.add(record.orderId);
      }

      const corrected: DispatchDailyRecord =
        record.serviceDate !== expectedServiceDate
          ? { ...record, serviceDate: expectedServiceDate }
          : record;
      if (matchesQueryRow(record) || matchesQueryRow(corrected)) {
        orderIdsTouchingQuery.add(record.orderId);
      }

      const existing = recordsToReconcileByOrderId.get(record.orderId);
      if (
        !existing ||
        existing.generatedAt < corrected.generatedAt ||
        (existing.generatedAt === corrected.generatedAt &&
          record.serviceDate === expectedServiceDate)
      ) {
        recordsToReconcileByOrderId.set(record.orderId, corrected);
      }
    }

    const dirtyOrderIds = new Set<string>(
      [...orderIdsWithMiskeyedRow, ...orderIdsWithDuplicateRows].filter(
        (orderId) => orderIdsTouchingQuery.has(orderId),
      ),
    );
    if (dirtyOrderIds.size > 0) {
      const dirtyRecords = Array.from(dirtyOrderIds)
        .map((orderId) => recordsToReconcileByOrderId.get(orderId))
        .filter((record): record is DispatchDailyRecord => Boolean(record));
      await this.upsertDailyDispatchRecords(dirtyRecords);
    }

    return Array.from(recordsToReconcileByOrderId.values())
      .filter(matchesQueryRow)
      .sort(
        (left, right) =>
          right.serviceDate.localeCompare(left.serviceDate) ||
          right.requestedAt.localeCompare(left.requestedAt) ||
          right.orderId.localeCompare(left.orderId),
      );
  }

  async listDispatchableSupplySnapshots(
    query: DispatchableSupplySnapshotQuery = {},
  ): Promise<DispatchableSupplySnapshotRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }

    const whereClauses: string[] = [];
    const values: unknown[] = [];
    const bind = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };

    if (query.snapshotAt) {
      whereClauses.push(`snapshot_at = ${bind(query.snapshotAt)}`);
    } else {
      if (query.snapshotAtFrom) {
        whereClauses.push(`snapshot_at >= ${bind(query.snapshotAtFrom)}`);
      }
      if (query.snapshotAtTo) {
        whereClauses.push(`snapshot_at <= ${bind(query.snapshotAtTo)}`);
      }
    }
    if (query.businessArea) {
      whereClauses.push(`business_area = ${bind(query.businessArea)}`);
    }
    if (query.serviceProductCode) {
      whereClauses.push(
        `service_product_code = ${bind(query.serviceProductCode)}`,
      );
    }
    if (query.sourceHealth) {
      whereClauses.push(`source_health = ${bind(query.sourceHealth)}`);
    }

    const where =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
    const result =
      await this.databaseService!.query<DispatchableSupplySnapshotRow>(
        `
          SELECT
            snapshot_at,
            business_area,
            service_product_code,
            dispatchable_vehicle_count,
            available_driver_count,
            source_health,
            generated_at
          FROM reporting.dispatchable_supply_snapshots
          ${where}
          ORDER BY snapshot_at DESC, business_area ASC, service_product_code ASC
        `,
        values,
      );

    return result.rows.map((row) => this.mapSnapshotRow(row));
  }

  /**
   * Per-month supply totals for the monthly operations summary, aggregated in
   * PostgreSQL. The summary only needs counts and sums per Taipei month, area
   * and product; loading every 15-minute snapshot row instead took several
   * seconds per report read once the table held about a hundred thousand rows.
   * `periods` are contiguous YYYY-MM months in ascending order.
   */
  async summarizeDispatchableSupplySnapshotsByMonth(
    periods: readonly string[],
    filter: { businessArea?: string; serviceProductCode?: string } = {},
  ): Promise<DispatchableSupplyMonthTotal[]> {
    if (!this.isEnabled() || periods.length === 0) {
      return [];
    }

    const values: unknown[] = [
      taipeiMonthStart(periods[0]!),
      taipeiMonthStart(nextMonth(periods[periods.length - 1]!)),
      [...periods],
    ];
    const bind = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };
    const filters: string[] = [];
    if (filter.businessArea) {
      filters.push(`AND business_area = ${bind(filter.businessArea)}`);
    }
    if (filter.serviceProductCode) {
      filters.push(
        `AND service_product_code = ${bind(filter.serviceProductCode)}`,
      );
    }

    const result = await this.databaseService!.query<{
      period_month: string;
      business_area: string;
      service_product_code: string;
      snapshot_count: number | string;
      valid_snapshot_count: number | string;
      dispatchable_vehicle_sum: number | string;
    }>(
      `
        SELECT
          period_month,
          business_area,
          service_product_code,
          count(*)::integer AS snapshot_count,
          count(*) FILTER (WHERE source_health = 'complete')::integer
            AS valid_snapshot_count,
          COALESCE(
            sum(dispatchable_vehicle_count)
              FILTER (WHERE source_health = 'complete'),
            0
          )::bigint AS dispatchable_vehicle_sum
        FROM (
          SELECT
            to_char(snapshot_at AT TIME ZONE 'Asia/Taipei', 'YYYY-MM')
              AS period_month,
            business_area,
            service_product_code,
            dispatchable_vehicle_count,
            source_health
          FROM reporting.dispatchable_supply_snapshots
          WHERE snapshot_at >= $1::timestamptz
            AND snapshot_at < $2::timestamptz
            ${filters.join("\n            ")}
        ) AS snapshots
        WHERE period_month = ANY($3::text[])
        GROUP BY period_month, business_area, service_product_code
        ORDER BY period_month, business_area, service_product_code
      `,
      values,
    );

    return result.rows.map((row) => ({
      periodMonth: row.period_month,
      businessArea: row.business_area,
      serviceProductCode: row.service_product_code,
      snapshotCount: Number(row.snapshot_count),
      validSnapshotCount: Number(row.valid_snapshot_count),
      dispatchableVehicleSum: Number(row.dispatchable_vehicle_sum),
    }));
  }

  async listMonthlyOperationsSummaries(
    query: MonthlyOperationsSummaryQuery = {},
  ): Promise<MonthlyOperationsSummaryRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }

    const whereClauses: string[] = [];
    const values: unknown[] = [];
    const bind = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };

    if (query.periodMonth) {
      whereClauses.push(`period_month = ${bind(query.periodMonth)}`);
    } else {
      if (query.periodMonthFrom) {
        whereClauses.push(`period_month >= ${bind(query.periodMonthFrom)}`);
      }
      if (query.periodMonthTo) {
        whereClauses.push(`period_month <= ${bind(query.periodMonthTo)}`);
      }
    }
    if (query.businessArea) {
      whereClauses.push(`business_area = ${bind(query.businessArea)}`);
    }
    if (query.serviceProductCode) {
      whereClauses.push(
        `service_product_code = ${bind(query.serviceProductCode)}`,
      );
    }

    const where =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
    const result =
      await this.databaseService!.query<MonthlyOperationsSummaryRow>(
        `
          SELECT
            period_month,
            business_area,
            service_product_code,
            demand_request_count,
            actual_dispatch_count,
            completed_trip_count,
            cancelled_order_count,
            average_dispatchable_vehicle_count,
            valid_snapshot_count,
            expected_snapshot_count,
            snapshot_coverage_rate,
            complaint_count,
            complaints_by_category,
            generated_at
          FROM reporting.monthly_operations_summaries
          ${where}
          ORDER BY period_month DESC, business_area ASC, service_product_code ASC
        `,
        values,
      );

    return result.rows.map((row) => this.mapMonthlySummaryRow(row));
  }

  reportPersistenceFailure(error: unknown, context: string) {
    const detail = error instanceof Error ? error.message : String(error);
    this.logger.warn(
      `Reporting persistence skipped during ${context}: ${detail}`,
    );
  }

  private matchesDateBounds(
    record: DispatchDailyRecord,
    query: DailyDispatchRecordQuery,
  ) {
    if (query.serviceDate && record.serviceDate !== query.serviceDate) {
      return false;
    }
    if (query.serviceDateFrom && record.serviceDate < query.serviceDateFrom) {
      return false;
    }
    if (query.serviceDateTo && record.serviceDate > query.serviceDateTo) {
      return false;
    }
    return true;
  }

  private normalizeServiceDate(value: string | Date): string {
    if (value instanceof Date) {
      const year = String(value.getFullYear()).padStart(4, "0");
      const month = String(value.getMonth() + 1).padStart(2, "0");
      const day = String(value.getDate()).padStart(2, "0");
      return `${year}-${month}-${day}`;
    }
    return String(value).slice(0, 10);
  }

  private mapRow(row: DispatchDailyRecordRow): DispatchDailyRecord {
    return {
      serviceDate: this.normalizeServiceDate(row.service_date),
      orderId: row.order_id,
      orderNo: row.order_no,
      orderSource: row.order_source,
      tenantId: row.tenant_id,
      partnerId: row.partner_id,
      serviceProductCode: row.service_product_code,
      requestedAt: this.toIsoString(row.requested_at),
      reservationTime: this.toOptionalIsoString(row.reservation_time),
      pickupAddressSnapshot: row.pickup_address_snapshot,
      dropoffAddressSnapshot: row.dropoff_address_snapshot,
      firstDispatchAt: this.toOptionalIsoString(row.first_dispatch_at),
      firstAssignedAt: this.toOptionalIsoString(row.first_assigned_at),
      finalDriverId: row.final_driver_id,
      finalVehicleId: row.final_vehicle_id,
      finalPlateNo: row.final_plate_no,
      etaSecondsAtAssignment: row.eta_seconds_at_assignment,
      arrivedPickupAt: this.toOptionalIsoString(row.arrived_pickup_at),
      tripStartedAt: this.toOptionalIsoString(row.trip_started_at),
      tripCompletedAt: this.toOptionalIsoString(row.trip_completed_at),
      finalStatus: row.final_status,
      redispatchCount: row.redispatch_count,
      cancellationReason: row.cancellation_reason,
      complaintCount: row.complaint_count,
      generatedAt: this.toIsoString(row.generated_at),
    };
  }

  private mapSnapshotRow(
    row: DispatchableSupplySnapshotRow,
  ): DispatchableSupplySnapshotRecord {
    return {
      snapshotAt: this.toIsoString(row.snapshot_at),
      businessArea: row.business_area,
      serviceProductCode: row.service_product_code,
      dispatchableVehicleCount: row.dispatchable_vehicle_count,
      availableDriverCount: row.available_driver_count,
      sourceHealth: row.source_health,
      generatedAt: this.toIsoString(row.generated_at),
    };
  }

  private mapMonthlySummaryRow(
    row: MonthlyOperationsSummaryRow,
  ): MonthlyOperationsSummaryRecord {
    const complaintsByCategory =
      typeof row.complaints_by_category === "string"
        ? (JSON.parse(row.complaints_by_category) as Record<string, number>)
        : row.complaints_by_category;

    return {
      periodMonth: row.period_month,
      businessArea: row.business_area,
      serviceProductCode: row.service_product_code,
      demandRequestCount: row.demand_request_count,
      actualDispatchCount: row.actual_dispatch_count,
      completedTripCount: row.completed_trip_count,
      cancelledOrderCount: row.cancelled_order_count,
      averageDispatchableVehicleCount: Number(
        row.average_dispatchable_vehicle_count,
      ),
      validSnapshotCount: row.valid_snapshot_count,
      expectedSnapshotCount: row.expected_snapshot_count,
      snapshotCoverageRate: Number(row.snapshot_coverage_rate),
      complaintCount: row.complaint_count,
      complaintsByCategory,
      generatedAt: this.toIsoString(row.generated_at),
    };
  }

  private toIsoString(value: string | Date): string {
    return value instanceof Date ? value.toISOString() : value;
  }

  private toOptionalIsoString(value: string | Date | null): string | null {
    if (value === null) {
      return null;
    }

    return this.toIsoString(value);
  }

  private parseRecord<T>(record: unknown, source: string): T {
    if (!record || typeof record !== "object") {
      throw new Error(`Invalid persisted record loaded from ${source}`);
    }

    return record as T;
  }
}
