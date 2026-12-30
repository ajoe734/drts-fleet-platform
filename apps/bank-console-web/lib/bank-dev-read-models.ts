import "server-only";

import type {
  AuditLogRecord,
  IssuerContractStatusRecord,
  OwnedOrderRecord,
  TenantProgramUsageRecord,
  TenantServiceProgramRecord,
} from "@drts/contracts";

import { bankApiGetList } from "./server-bank-api";
import type { BankUserIdentity } from "./bank-user-identity";
export type { BankUserRow } from "./users-data";
import {
  type BookingDetailRecord,
  type BookingDirection,
  type BookingListItem,
  type BookingProgram,
  type BookingState,
  type BookingTimelineEvent,
} from "./bookings";
import { type BankRole } from "./home-data";
import { settlementStatements, type StatementStatus } from "./statements";
export type BankConsoleRole =
  | "bank_program_admin"
  | "bank_ops_viewer"
  | "bank_finance";

type ApiSettlementStatementRecord = {
  statement_id?: string;
  statementId?: string;
  tenant_id?: string;
  tenantId?: string;
  period: string;
  period_start?: string;
  periodStart?: string;
  period_end?: string;
  periodEnd?: string;
  status: StatementStatus;
  lines?: Array<{
    trip_id?: string;
    tripId?: string;
    completed_at?: string;
    completedAt?: string;
    fare?: { amount_minor?: number; amountMinor?: number; currency?: string };
    subsidised_amount?: {
      amount_minor?: number;
      amountMinor?: number;
      currency?: string;
    };
    subsidisedAmount?: {
      amount_minor?: number;
      amountMinor?: number;
      currency?: string;
    };
    paid_amount?: {
      amount_minor?: number;
      amountMinor?: number;
      currency?: string;
    };
    paidAmount?: {
      amount_minor?: number;
      amountMinor?: number;
      currency?: string;
    };
    benefit_reference?: string;
    benefitReference?: string;
    issuer_authorization_ref?: string;
    issuerAuthorizationRef?: string;
    cardholder_ref_masked?: string;
    cardholderRefMasked?: string;
    disputed?: boolean;
    dispute_issue_id?: string | null;
    disputeIssueId?: string | null;
    dispute_status?: string | null;
    disputeStatus?: string | null;
    dispute_summary?: string | null;
    disputeSummary?: string | null;
  }>;
  totals?: {
    trip_count?: number;
    tripCount?: number;
    fare_total?: {
      amount_minor?: number;
      amountMinor?: number;
      currency?: string;
    };
    fareTotal?: {
      amount_minor?: number;
      amountMinor?: number;
      currency?: string;
    };
    subsidised_total?: {
      amount_minor?: number;
      amountMinor?: number;
      currency?: string;
    };
    subsidisedTotal?: {
      amount_minor?: number;
      amountMinor?: number;
      currency?: string;
    };
    paid_total?: {
      amount_minor?: number;
      amountMinor?: number;
      currency?: string;
    };
    paidTotal?: {
      amount_minor?: number;
      amountMinor?: number;
      currency?: string;
    };
    issuer_payable?: {
      amount_minor?: number;
      amountMinor?: number;
      currency?: string;
    };
    issuerPayable?: {
      amount_minor?: number;
      amountMinor?: number;
      currency?: string;
    };
  };
  artifact_ref?: {
    artifact_id?: string;
    artifactId?: string;
    kind?: "settlement_statement";
    manifest_hash?: string;
    manifestHash?: string;
    available?: boolean;
    content_type?: string | null;
    contentType?: string | null;
    filename?: string | null;
    signed_at?: string | null;
    signedAt?: string | null;
    expires_at?: string | null;
    expiresAt?: string | null;
    expired?: boolean;
  } | null;
  artifactRef?: {
    artifact_id?: string;
    artifactId?: string;
    kind?: "settlement_statement";
    manifest_hash?: string;
    manifestHash?: string;
    available?: boolean;
    content_type?: string | null;
    contentType?: string | null;
    filename?: string | null;
    signed_at?: string | null;
    signedAt?: string | null;
    expires_at?: string | null;
    expiresAt?: string | null;
    expired?: boolean;
  } | null;
  generated_at?: string;
  generatedAt?: string;
  issued_at?: string;
  issuedAt?: string;
  due_at?: string;
  dueAt?: string;
};

export type BankLoadState<T> = {
  data: T;
  degradedMessage: string | null;
};

export type BankStatement = {
  period: string;
  statementNo: string;
  programLabel: string;
  issuedAt: string;
  dueAt: string;
  status: StatementStatus;
  totalFareAmount: number;
  totalSubsidisedAmount: number;
  totalPaidAmount: number;
  totalIssuerPayableAmount: number;
  totalTrips: number;
  signedArtifactHref: string;
  artifactAvailable: boolean;
  artifactContentType: string | null;
  artifactFilename: string | null;
  artifactManifestHash: string | null;
  artifactExpiresAt: string | null;
  artifactExpired: boolean;
  trips: Array<{
    tripId: string;
    tripDate: string;
    orderNo: string;
    routeLabel: string;
    fareAmount: number;
    subsidisedAmount: number;
    paidAmount: number;
    benefitReferenceMasked: string;
    cardholderReferenceMasked: string;
    cardReferenceMasked: string;
    artifactDownloadHref: string;
    disputeHref: string;
    disputed: boolean;
    disputeIssueId: string | null;
    disputeStatus: string | null;
    disputeSummary: string | null;
  }>;
};

export type BankAuditRow = {
  id: string;
  timestamp: string;
  period: string;
  type:
    | "eligibility_decision"
    | "dispatch_assignment"
    | "settlement_close"
    | "access";
  actor: "bank_ops_viewer" | "bank_program_admin" | "bank_finance" | "system";
  actorHandle: string;
  subjectMasked: string;
  reasonCode:
    | "ELIGIBLE_APPROVED"
    | "MANUAL_REVIEW_REQUIRED"
    | "DRIVER_ASSIGNED"
    | "STATEMENT_PUBLISHED"
    | "ACCESS_GRANTED"
    | "ACCESS_DENIED";
  summary: string;
  relatedEntity: {
    kind: "booking" | "statement";
    href: string;
    label: string;
  };
};

export type BankHomeOrderTallies = {
  total: number;
  reserved: number;
  live: number;
  completed: number;
  cancelled: number;
};

function apiMoneyToNumber(
  value?: { amount_minor?: number; amountMinor?: number } | null,
) {
  if (!value) {
    return 0;
  }
  const minor = value.amountMinor ?? value.amount_minor ?? 0;
  return minor / 100;
}

function maskCompact(value: string | null | undefined) {
  if (!value) {
    return "••••";
  }
  const compact = value.replace(/\s+/g, "");
  if (compact.length <= 4) {
    return "••••";
  }
  return `${compact.slice(0, 2)}••••${compact.slice(-2)}`;
}

function maskSegmented(value: string | null | undefined) {
  if (!value) {
    return "••••";
  }
  const parts = value.split("-");
  if (parts.length >= 3) {
    return `${parts[0]}-••••-${parts.at(-1)}`;
  }
  return maskCompact(value);
}

export function getTaipeiDateString(date: Date | string = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(typeof date === "string" ? new Date(date) : date);
}

export function formatPeriodDate(period: string, end = false) {
  const [yearPart, monthPart] = (period || "").split("-");
  const year = Number(yearPart);
  const month = Number(monthPart);
  if (!year || !month || Number.isNaN(year) || Number.isNaN(month)) {
    return "";
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  if (!end) {
    return `${year}-${pad(month)}-01T00:00:00+08:00`;
  }
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${pad(month)}-${pad(lastDay)}T23:59:59+08:00`;
}

export function deriveStatementDates(
  periodOrRecord:
    | string
    | {
        period?: string;
        issued_at?: string;
        issuedAt?: string;
        due_at?: string;
        dueAt?: string;
        generated_at?: string;
        generatedAt?: string;
      },
  rawIssuedAt?: string,
  rawDueAt?: string,
): { issuedAt: string; dueAt: string } {
  const period =
    typeof periodOrRecord === "string"
      ? periodOrRecord
      : periodOrRecord?.period || "2026-03";
  const effectiveIssuedAt =
    rawIssuedAt ??
    (typeof periodOrRecord === "object"
      ? (periodOrRecord.issuedAt ?? periodOrRecord.issued_at)
      : undefined);
  const effectiveDueAt =
    rawDueAt ??
    (typeof periodOrRecord === "object"
      ? (periodOrRecord.dueAt ?? periodOrRecord.due_at)
      : undefined);

  // Check if there is an exact seed statement record for this period
  const seed = settlementStatements.find((s) => s.period === period);

  const immutablePeriodStart = formatPeriodDate(period, false);
  const immutablePeriodEnd = formatPeriodDate(period, true);

  let issuedAt = effectiveIssuedAt || seed?.issuedAt;
  let dueAt = effectiveDueAt || seed?.dueAt;

  // generatedAt is refreshed by every settlement GET, including within the
  // same period. It is response metadata, never an immutable issue date.
  // Retain the existing seed/month-boundary fallback and ordering guard.
  if (!issuedAt) {
    issuedAt = immutablePeriodStart;
  }

  if (!dueAt) {
    dueAt = immutablePeriodEnd;
  }

  // Guard: issuedAt must never be later than dueAt
  if (new Date(issuedAt).getTime() > new Date(dueAt).getTime()) {
    issuedAt = immutablePeriodStart;
    dueAt = immutablePeriodEnd;
  }

  return { issuedAt, dueAt };
}

function mapBookingState(status: OwnedOrderRecord["status"]): BookingState {
  switch (status) {
    case "completed":
      return "completed";
    case "cancelled":
      return "cancelled";
    case "driver_accepted":
    case "enroute_pickup":
    case "arrived_pickup":
    case "on_trip":
    case "proof_pending":
      return "en_route";
    default:
      return "assigned";
  }
}

function mapDirection(order: OwnedOrderRecord): BookingDirection {
  if (order.direction === "pickup") {
    return "inbound";
  }
  return "outbound";
}

function mapBookingPrograms(
  programs: TenantServiceProgramRecord[],
): BookingProgram[] {
  return programs.map((program) => ({
    code: program.programId,
    label: program.displayName,
  }));
}

function mapHomeOrderBucket(
  status: OwnedOrderRecord["status"],
): keyof BankHomeOrderTallies {
  switch (status) {
    case "completed":
      return "completed";
    case "cancelled":
      return "cancelled";
    case "driver_accepted":
    case "enroute_pickup":
    case "arrived_pickup":
    case "on_trip":
    case "proof_pending":
      return "live";
    default:
      return "reserved";
  }
}

function buildProgramNameMap(
  programs: TenantServiceProgramRecord[],
  usage: TenantProgramUsageRecord[],
) {
  const map = new Map<string, string>();
  for (const program of programs) {
    map.set(program.programId, program.displayName);
  }
  for (const record of usage) {
    if (!map.has(record.programId)) {
      map.set(record.programId, record.programCode);
    }
  }
  return map;
}

function mapBookingListItem(
  order: OwnedOrderRecord,
  programNameMap: Map<string, string>,
): BookingListItem {
  const programId = order.partnerProgramId ?? "unknown-program";
  return {
    orderId: order.orderId,
    orderNo: order.orderNo,
    cardholderRefMasked: maskCompact(
      order.passenger.phone || order.passenger.name || order.orderId,
    ),
    programCode: programId,
    programLabel: programNameMap.get(programId) ?? programId,
    direction: mapDirection(order),
    flightNo: order.flightNo ?? "—",
    terminal: order.terminal ?? "—",
    pickupLabel: order.pickup.maskedAddress ?? order.pickup.address,
    dropoffLabel: order.dropoff.maskedAddress ?? order.dropoff.address,
    scheduledAt: order.reservationWindowStart ?? order.createdAt,
    state: mapBookingState(order.status),
    benefitReferenceMasked: maskSegmented(order.benefitReference),
  };
}

function buildTimeline(order: OwnedOrderRecord): BookingTimelineEvent[] {
  const events: BookingTimelineEvent[] = [
    {
      occurredAt: order.createdAt,
      title: "建立預約",
      actor: "system.booking",
      actorRealm: "system",
      detail: "訂單已建立並進入發卡行唯讀視角。",
    },
  ];

  if (
    order.approvalState === "approved" ||
    order.approvalState === "not_required"
  ) {
    events.push({
      occurredAt: order.updatedAt,
      title: "資格審批通過",
      actor: "system.eligibility",
      actorRealm: "system",
      detail: "資格與配額檢查已完成。",
    });
  }

  events.push({
    occurredAt: order.updatedAt,
    title:
      mapBookingState(order.status) === "completed"
        ? "已完成"
        : mapBookingState(order.status) === "cancelled"
          ? "已取消"
          : mapBookingState(order.status) === "en_route"
            ? "行程進行中"
            : "已指派",
    actor: "dispatch.runtime",
    actorRealm: "ops",
    detail: `目前狀態：${order.status}`,
    current: true,
  });

  return events;
}

function mapBookingDetail(
  order: OwnedOrderRecord,
  programNameMap: Map<string, string>,
): BookingDetailRecord {
  const base = mapBookingListItem(order, programNameMap);
  return {
    ...base,
    authorizationReferenceMasked: maskSegmented(order.issuerAuthorizationRef),
    flightDelayToleranceLabel: "依 DRTS 即時航班監控為準",
    greetingLabel: order.notes?.includes("greet") ? "是" : "否",
    quotaImpactLabel: order.benefitReference ? "扣 1 趟" : "未扣權益",
    quotaPolicyLabel: "發卡行方案配額依 DRTS/API 當期計算",
    driverReferenceMasked: "DRV-••••",
    vehicleReferenceMasked: "VEH-••••",
    opsLink: {
      state: "forbidden",
      href: "/ops/dispatch",
    },
    timeline: buildTimeline(order),
  };
}

function mapAuditType(record: AuditLogRecord): BankAuditRow["type"] {
  if (record.moduleName.includes("settlement")) return "settlement_close";
  if (record.moduleName.includes("dispatch")) return "dispatch_assignment";
  if (
    record.moduleName.includes("tenant") ||
    record.moduleName.includes("eligibility")
  ) {
    return "eligibility_decision";
  }
  return "access";
}

function mapAuditActor(record: AuditLogRecord): BankAuditRow["actor"] {
  if (record.actorType === "system") return "system";
  if (record.actorId?.includes("finance")) return "bank_finance";
  if (record.actorId?.includes("ops")) return "bank_ops_viewer";
  return "bank_program_admin";
}

function mapAuditReason(record: AuditLogRecord): BankAuditRow["reasonCode"] {
  const action = record.actionName.toLowerCase();
  if (action.includes("publish") || action.includes("statement")) {
    return "STATEMENT_PUBLISHED";
  }
  if (action.includes("assign") || action.includes("dispatch")) {
    return "DRIVER_ASSIGNED";
  }
  if (action.includes("deny") || action.includes("forbid")) {
    return "ACCESS_DENIED";
  }
  if (action.includes("access") || action.includes("download")) {
    return "ACCESS_GRANTED";
  }
  if (action.includes("review") || action.includes("hold")) {
    return "MANUAL_REVIEW_REQUIRED";
  }
  return "ELIGIBLE_APPROVED";
}

function mapAuditEntity(record: AuditLogRecord) {
  if (record.moduleName.includes("settlement")) {
    const label = record.resourceId?.slice(-7) ?? "statement";
    return {
      kind: "statement" as const,
      href: `/statements/${label}`,
      label,
    };
  }
  return {
    kind: "booking" as const,
    href: `/bookings/${record.resourceId ?? ""}`,
    label: record.resourceId ?? "booking",
  };
}

// The scoped contract and order endpoints use snake_case JSON (including nested
// records). Normalize keys only at this read boundary; keep values such as SLA
// metric enums, nulls and zero measurements intact and accept existing
// camelCase data.
function normalizeWireKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizeWireKeys);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [
        key.replace(/_([a-z])/g, (_match, letter: string) =>
          letter.toUpperCase(),
        ),
        normalizeWireKeys(nested),
      ]),
    );
  }
  return value;
}

// Only the audit page reads the tenant audit trail. Every read of it also
// records two evidence-access entries in that same trail, so loading it with
// every page filled the recent window with the console's own page views
// (shared dev, 2026-11-03). No page reads the tenant users here; user
// management has its own verified read (loadBankUsersData).
async function loadCoreBankData(
  tenantId: string,
  role: BankConsoleRole,
  { audit: includeAudit = false }: { audit?: boolean } = {},
) {
  const actorId = `bank-console:${tenantId}:${role}`;
  const [
    programsResult,
    usageResult,
    ordersResult,
    contractsResult,
    statementsResult,
    auditResult,
  ] = await Promise.allSettled([
    bankApiGetList<TenantServiceProgramRecord>(
      "api/tenant/service-programs",
      tenantId,
      actorId,
      role,
    ),
    bankApiGetList<TenantProgramUsageRecord>(
      "api/tenant/program-usage",
      tenantId,
      actorId,
      role,
    ),
    bankApiGetList<unknown>(
      "api/tenant/orders?serviceProduct=credit_card_airport_transfer",
      tenantId,
      actorId,
      role,
    ),
    bankApiGetList<unknown>("api/tenant/contracts", tenantId, actorId, role),
    bankApiGetList<ApiSettlementStatementRecord>(
      "api/tenant/settlement-statements",
      tenantId,
      actorId,
      role,
    ),
    includeAudit
      ? bankApiGetList<AuditLogRecord>(
          "api/tenant/audit",
          tenantId,
          actorId,
          role,
        )
      : Promise.resolve([] as AuditLogRecord[]),
  ]);

  const failures: string[] = [];
  if (programsResult.status === "rejected") failures.push("service-programs");
  if (usageResult.status === "rejected") failures.push("program-usage");
  if (ordersResult.status === "rejected") failures.push("orders");
  if (contractsResult.status === "rejected") failures.push("contracts");
  if (statementsResult.status === "rejected")
    failures.push("settlement-statements");
  if (auditResult.status === "rejected") failures.push("audit");

  const programs =
    programsResult.status === "fulfilled" ? programsResult.value : [];
  const usage = usageResult.status === "fulfilled" ? usageResult.value : [];
  const orders =
    ordersResult.status === "fulfilled"
      ? ordersResult.value.map(
          (record) => normalizeWireKeys(record) as OwnedOrderRecord,
        )
      : [];
  const contracts =
    contractsResult.status === "fulfilled"
      ? contractsResult.value.map(
          (record) =>
            normalizeWireKeys(record) as IssuerContractStatusRecord,
        )
      : [];
  const statements =
    statementsResult.status === "fulfilled" ? statementsResult.value : [];
  const audit = auditResult.status === "fulfilled" ? auditResult.value : [];

  const degradedMessage =
    failures.length > 0
      ? `Partially degraded: endpoints unavailable (${failures.join(", ")}).`
      : null;

  return {
    programs,
    usage,
    orders,
    contracts,
    statements,
    audit,
    degradedMessage,
    usageAvailable: usageResult.status === "fulfilled",
    ordersAvailable: ordersResult.status === "fulfilled",
    contractsAvailable: contractsResult.status === "fulfilled",
    statementsAvailable: statementsResult.status === "fulfilled",
  };
}

export function mapStatementsFromApi(
  statements: ApiSettlementStatementRecord[],
  defaultProgramLabel: string,
): BankStatement[] {
  return statements.map((statement) => {
    const period = statement.period;
    const statementNo =
      statement.statement_id ??
      statement.statementId ??
      `settlement-statement-${period}`;
    const rawIssuedAt = statement.issued_at ?? statement.issuedAt;
    const rawDueAt = statement.due_at ?? statement.dueAt;
    const { issuedAt, dueAt } = deriveStatementDates(
      period,
      rawIssuedAt,
      rawDueAt,
    );
    const totals = statement.totals;
    const fareTotal = totals?.fare_total ?? totals?.fareTotal;
    const subsidisedTotal = totals?.subsidised_total ?? totals?.subsidisedTotal;
    const paidTotal = totals?.paid_total ?? totals?.paidTotal;
    const issuerPayable = totals?.issuer_payable ?? totals?.issuerPayable;
    const tripCount =
      totals?.trip_count ?? totals?.tripCount ?? statement.lines?.length ?? 0;

    const rawArtifactRef = statement.artifact_ref ?? statement.artifactRef;
    const artifactRef =
      rawArtifactRef && typeof rawArtifactRef === "object"
        ? rawArtifactRef
        : null;
    const artifactId =
      artifactRef?.artifact_id ?? artifactRef?.artifactId ?? statementNo;
    const artifactManifestHash =
      artifactRef?.manifest_hash ?? artifactRef?.manifestHash ?? null;

    const lines = statement.lines ?? [];
    const rawContentType =
      artifactRef?.content_type ?? artifactRef?.contentType ?? null;
    const parsedContentType =
      typeof rawContentType === "string" && rawContentType.trim().length > 0
        ? rawContentType.trim()
        : null;
    const rawFilename = artifactRef?.filename ?? null;
    const parsedFilename =
      typeof rawFilename === "string" && rawFilename.trim().length > 0
        ? rawFilename.trim()
        : null;
    const hasConfirmedPdfContentType =
      parsedContentType !== null &&
      parsedContentType.toLowerCase().split(";")[0]?.trim() ===
        "application/pdf";
    const hasConfirmedPdfFilename =
      parsedFilename !== null &&
      parsedFilename.toLowerCase().endsWith(".pdf");
    const artifactAvailable =
      artifactRef?.available === true &&
      hasConfirmedPdfContentType &&
      hasConfirmedPdfFilename;
    const artifactContentType = artifactAvailable ? parsedContentType : null;
    const artifactFilename = artifactAvailable ? parsedFilename : null;
    const artifactExpiresAt =
      artifactRef?.expires_at ?? artifactRef?.expiresAt ?? null;
    const parsedArtifactExpiresAt = artifactExpiresAt
      ? Date.parse(artifactExpiresAt)
      : Number.NaN;
    const artifactExpired =
      artifactRef?.expired === true ||
      (!Number.isNaN(parsedArtifactExpiresAt) &&
        parsedArtifactExpiresAt <= Date.now());
    const trips = lines.map((line) => {
      const tripId = line.trip_id ?? line.tripId ?? "trip";
      const tripDate = line.completed_at ?? line.completedAt ?? issuedAt;
      const subsidised = line.subsidised_amount ?? line.subsidisedAmount;
      const paid = line.paid_amount ?? line.paidAmount;
      const benefitRef = line.benefit_reference ?? line.benefitReference;
      const cardholderRef =
        line.cardholder_ref_masked ?? line.cardholderRefMasked;
      const disputeIssueId =
        line.dispute_issue_id ?? line.disputeIssueId ?? null;
      const disputeStatus = line.dispute_status ?? line.disputeStatus ?? null;
      const disputeSummary =
        line.dispute_summary ?? line.disputeSummary ?? null;
      const disputed =
        line.disputed !== undefined
          ? Boolean(line.disputed)
          : Boolean(disputeIssueId && disputeStatus !== "resolved");

      return {
        tripId,
        tripDate,
        orderNo: tripId,
        routeLabel: "依 API trip readback",
        fareAmount: apiMoneyToNumber(line.fare),
        subsidisedAmount: apiMoneyToNumber(subsidised),
        paidAmount: apiMoneyToNumber(paid),
        benefitReferenceMasked: maskSegmented(benefitRef),
        cardholderReferenceMasked: maskCompact(cardholderRef),
        cardReferenceMasked: "••••",
        artifactDownloadHref: `/artifacts/trips/${tripId}.pdf`,
        disputeHref: `/statements/${period}?dispute=${tripId}`,
        disputed,
        disputeIssueId,
        disputeStatus,
        disputeSummary,
      };
    });

    return {
      period,
      statementNo,
      programLabel: defaultProgramLabel,
      issuedAt,
      dueAt,
      status: statement.status,
      totalFareAmount: apiMoneyToNumber(fareTotal),
      totalSubsidisedAmount: apiMoneyToNumber(subsidisedTotal),
      totalPaidAmount: apiMoneyToNumber(paidTotal),
      totalIssuerPayableAmount: apiMoneyToNumber(
        issuerPayable || subsidisedTotal,
      ),
      totalTrips: tripCount,
      signedArtifactHref: `/artifacts/statements/${artifactId}.pdf`,
      artifactAvailable,
      artifactContentType,
      artifactFilename,
      artifactManifestHash,
      artifactExpiresAt,
      artifactExpired,
      trips,
    };
  });
}

export async function loadBankBookingsData(
  tenantId: string,
  role: BankConsoleRole,
): Promise<
  BankLoadState<{
    bookings: BookingListItem[];
    programs: BookingProgram[];
    periods: string[];
    detailById: Map<string, BookingDetailRecord>;
  }>
> {
  try {
    const core = await loadCoreBankData(tenantId, role);
    const programNameMap = buildProgramNameMap(core.programs, core.usage);
    const bookings = core.orders.map((order) =>
      mapBookingListItem(order, programNameMap),
    );
    const detailById = new Map(
      core.orders.map((order) => [
        order.orderId,
        mapBookingDetail(order, programNameMap),
      ]),
    );
    const periods = [
      ...new Set(
        core.orders.map((order) =>
          (order.reservationWindowStart ?? order.createdAt).slice(0, 7),
        ),
      ),
    ].sort((left, right) => right.localeCompare(left));

    // Fail closed: an upstream denial or outage (403/503/timeout, folded into
    // core.degradedMessage by loadCoreBankData) must never be papered over
    // with the static ACME demo fixture — that would leak another tenant's
    // financial rows into this tenant's degraded response. Only a genuinely
    // successful, genuinely empty upstream response yields an empty list.
    const effectiveBookings = bookings;
    const effectivePrograms =
      core.programs.length > 0 ? mapBookingPrograms(core.programs) : [];
    const effectivePeriods = periods;
    const effectiveDetailById = detailById;

    return {
      data: {
        bookings: effectiveBookings,
        programs: effectivePrograms,
        periods: effectivePeriods,
        detailById: effectiveDetailById,
      },
      degradedMessage: core.degradedMessage,
    };
  } catch (error) {
    return {
      data: {
        bookings: [],
        programs: [],
        periods: [],
        detailById: new Map(),
      },
      degradedMessage:
        error instanceof Error ? error.message : "Failed to load bookings.",
    };
  }
}

export async function loadBankContractsData(
  tenantId: string,
  role: BankConsoleRole,
): Promise<BankLoadState<{ contracts: IssuerContractStatusRecord[] }>> {
  try {
    const core = await loadCoreBankData(tenantId, role);
    // Fail closed: see loadBankBookingsData — an upstream denial/outage must
    // not be masked with the static demo contract fixture.
    return {
      data: { contracts: core.contracts },
      degradedMessage: core.degradedMessage,
    };
  } catch (error) {
    return {
      data: { contracts: [] },
      degradedMessage:
        error instanceof Error ? error.message : "Failed to load contracts.",
    };
  }
}

export async function loadBankStatementsData(
  tenantId: string,
  role: BankConsoleRole,
): Promise<BankLoadState<{ statements: BankStatement[] }>> {
  try {
    // Statements need only the program usage (for the default label) and the
    // statements. Reading the whole bank read model made every statement page
    // and download wait on, and fail with, the slowest of seven endpoints
    // (shared dev, 2026-11-03: the tenant audit list).
    const actorId = `bank-console:${tenantId}:${role}`;
    const [usageResult, statementsResult] = await Promise.allSettled([
      bankApiGetList<TenantProgramUsageRecord>(
        "api/tenant/program-usage",
        tenantId,
        actorId,
        role,
      ),
      bankApiGetList<ApiSettlementStatementRecord>(
        "api/tenant/settlement-statements",
        tenantId,
        actorId,
        role,
      ),
    ]);
    const failures: string[] = [];
    if (usageResult.status === "rejected") failures.push("program-usage");
    if (statementsResult.status === "rejected")
      failures.push("settlement-statements");
    const usage = usageResult.status === "fulfilled" ? usageResult.value : [];
    const statements =
      statementsResult.status === "fulfilled" ? statementsResult.value : [];
    const defaultProgramLabel =
      usage[0]?.programCode ?? "Airport transfer settlement";
    const mapped = mapStatementsFromApi(statements, defaultProgramLabel);
    // Fail closed: see loadBankBookingsData — an upstream denial/outage on
    // settlement-statements must never fall back to the static ACME seed
    // fixture, or a Contoso (or any non-ACME) session would receive another
    // tenant's real settlement amounts inside a "degraded" response that
    // looks like legitimate data to both the HTML pages and the CSV/download
    // routes built on top of this loader.
    return {
      data: { statements: mapped },
      degradedMessage:
        failures.length > 0
          ? `Partially degraded: endpoints unavailable (${failures.join(", ")}).`
          : null,
    };
  } catch (error) {
    return {
      data: { statements: [] },
      degradedMessage:
        error instanceof Error ? error.message : "Failed to load statements.",
    };
  }
}

export type BankProgram = {
  id: string;
  name: string;
  definition: TenantServiceProgramRecord | null;
  usage: TenantProgramUsageRecord[];
};

export type BankProgramsData = BankLoadState<{
  programs: BankProgram[];
  programsAvailable: boolean;
  usageAvailable: boolean;
}>;

// These two API records are flat. The HTTP interceptor returns snake_case;
// in-process adapters can still return the TypeScript camelCase contract.
function normalizeBankProgramRecord<T>(record: Record<string, unknown>): T {
  const normalized = Object.fromEntries(
    Object.entries(record).map(([key, value]) => [
      key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
      value,
    ]),
  );
  if (typeof normalized.programId !== "string" || !normalized.programId) {
    throw new Error("Program response is missing programId.");
  }
  return normalized as T;
}

export async function loadBankProgramsData(
  tenantId: string,
  role: BankConsoleRole,
): Promise<BankProgramsData> {
  const actorId = `bank-console:${tenantId}:${role}`;
  const [definitions, usage] = await Promise.allSettled([
    bankApiGetList<Record<string, unknown>>(
      "api/tenant/service-programs",
      tenantId,
      actorId,
      role,
    ).then((records) =>
      records.map(normalizeBankProgramRecord<TenantServiceProgramRecord>),
    ),
    bankApiGetList<Record<string, unknown>>(
      "api/tenant/program-usage",
      tenantId,
      actorId,
      role,
    ).then((records) =>
      records.map(normalizeBankProgramRecord<TenantProgramUsageRecord>),
    ),
  ]);
  const byId = new Map<string, BankProgram>();
  if (definitions.status === "fulfilled") {
    for (const definition of definitions.value) {
      // The tenant catalog also includes enterprise dispatch and other partner
      // products. This issuer surface only covers airport card benefits.
      if (
        definition.programType !== "credit_card_airport_transfer" &&
        definition.programType !== "card_benefit_airport"
      ) {
        continue;
      }
      byId.set(definition.programId, {
        id: definition.programId,
        name: definition.displayName,
        definition,
        usage: [],
      });
    }
  }
  if (usage.status === "fulfilled") {
    for (const record of usage.value) {
      const program = byId.get(record.programId) ?? {
        id: record.programId,
        name: record.programCode,
        definition: null,
        usage: [],
      };
      program.usage.push(record);
      byId.set(record.programId, program);
    }
  }
  const unavailable = [
    definitions.status === "rejected" ? "service-programs" : null,
    usage.status === "rejected" ? "program-usage" : null,
  ].filter(Boolean);
  return {
    data: {
      programs: [...byId.values()],
      programsAvailable: definitions.status === "fulfilled",
      usageAvailable: usage.status === "fulfilled",
    },
    degradedMessage: unavailable.length
      ? `Program data unavailable: ${unavailable.join(", ")}.`
      : null,
  };
}

// User management reads only through the verified tenant bearer, independently
// of the legacy demo read aggregation used by the other Bank pages.
export async function loadBankUsersData(identity: BankUserIdentity) {
  const { loadBankUserDirectory } = await import("./bank-user-mutations");
  return loadBankUserDirectory(identity);
}

export async function loadBankAuditData(
  tenantId: string,
  role: BankConsoleRole,
): Promise<BankLoadState<{ records: BankAuditRow[] }>> {
  try {
    const core = await loadCoreBankData(tenantId, role, { audit: true });
    return {
      data: {
        records: core.audit.map((record) => ({
          id: record.auditId,
          timestamp: record.createdAt,
          period: (record.createdAt || "").slice(0, 7),
          type: mapAuditType(record),
          actor: mapAuditActor(record),
          actorHandle: record.actorId ?? "system",
          subjectMasked: maskCompact(record.resourceId ?? record.requestId),
          reasonCode: mapAuditReason(record),
          summary: `${record.moduleName}.${record.actionName}`,
          relatedEntity: mapAuditEntity(record),
        })),
      },
      degradedMessage: core.degradedMessage,
    };
  } catch (error) {
    return {
      data: { records: [] },
      degradedMessage:
        error instanceof Error ? error.message : "Failed to load audit.",
    };
  }
}

// A failed source leaves its list empty, exactly like a successful empty
// answer. The *Available flags tell the two apart, so the home page never has
// to present an unknown figure as a measured zero.
export async function loadBankHomeSnapshot(
  tenantId: string,
  role: BankConsoleRole,
): Promise<
  BankLoadState<{
    period: string;
    todayLabel: string;
    orders: BookingListItem[];
    ordersAvailable: boolean;
    tallies: BankHomeOrderTallies;
    usage: TenantProgramUsageRecord[];
    usageAvailable: boolean;
    contracts: IssuerContractStatusRecord[];
    contractsAvailable: boolean;
    statements: BankStatement[];
    statementsAvailable: boolean;
  }>
> {
  const todayLabel = getTaipeiDateString();
  const currentPeriod = todayLabel.slice(0, 7);

  try {
    const core = await loadCoreBankData(tenantId, role);
    const programNameMap = buildProgramNameMap(core.programs, core.usage);
    const mappedBookings = core.orders.map((order) =>
      mapBookingListItem(order, programNameMap),
    );
    const defaultProgramLabel =
      core.usage[0]?.programCode ?? "Airport transfer settlement";
    const mappedStatements = mapStatementsFromApi(
      core.statements,
      defaultProgramLabel,
    );

    // Fail closed: see loadBankBookingsData — an upstream denial/outage on
    // any of the underlying endpoints must not be masked with static demo
    // fixtures on the home snapshot (which is where per-tenant settlement
    // totals and order tallies first render).
    const effectiveOrders = mappedBookings;
    const effectiveContracts = core.contracts;
    const effectiveStatements = mappedStatements;

    const tallies = core.orders.reduce<BankHomeOrderTallies>(
      (sum, order) => {
        sum.total += 1;
        sum[mapHomeOrderBucket(order.status)] += 1;
        return sum;
      },
      {
        total: 0,
        reserved: 0,
        live: 0,
        completed: 0,
        cancelled: 0,
      },
    );

    const effectiveUsage = core.usage;

    const period =
      core.usage[0]?.period ??
      effectiveStatements[0]?.period ??
      core.contracts[0]?.periodAttainment?.period ??
      currentPeriod;

    return {
      data: {
        period,
        todayLabel,
        orders: effectiveOrders,
        ordersAvailable: core.ordersAvailable,
        tallies,
        usage: effectiveUsage,
        usageAvailable: core.usageAvailable,
        contracts: effectiveContracts,
        contractsAvailable: core.contractsAvailable,
        statements: effectiveStatements,
        statementsAvailable: core.statementsAvailable,
      },
      degradedMessage: core.degradedMessage,
    };
  } catch (error) {
    return {
      data: {
        period: currentPeriod,
        todayLabel,
        orders: [],
        ordersAvailable: false,
        tallies: { total: 0, reserved: 0, live: 0, completed: 0, cancelled: 0 },
        usage: [],
        usageAvailable: false,
        contracts: [],
        contractsAvailable: false,
        statements: [],
        statementsAvailable: false,
      },
      degradedMessage:
        error instanceof Error ? error.message : "Failed to load home data.",
    };
  }
}

export function toHomeRole(role: BankConsoleRole): BankRole {
  if (role === "bank_finance") return "finance";
  if (role === "bank_ops_viewer") return "ops";
  return "admin";
}
