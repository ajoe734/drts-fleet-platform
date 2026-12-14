// De-identified agency access audit and persistence correlation verifier.
// Evaluates same-SHA AgencyAccessLogRecord evidence and authoritative export
// job persistence readback without secrets, network calls, or local servers.
import { readFileSync } from "node:fs";
import { isIPv6 } from "node:net";

export const AUDIT_EVIDENCE_ENV_VAR = "AGENCY_ACCESS_AUDIT_EVIDENCE_PATH";

export const AGENCY_ACCESS_LOG_ACTIONS = [
  "list",
  "detail",
  "report_view",
  "export_preview",
  "export_create",
  "export_status",
  "export_download",
];

export const AGENCY_ACCESS_LOG_RESOURCE_TYPES = [
  "trip_record",
  "operations_summary",
  "monthly_operations_summary",
  "daily_dispatch_record",
  "complaint_monthly_statistics",
  "vehicle_qualification",
  "driver_qualification",
  "trip_record_export",
];

export const AGENCY_ACCESS_LOG_OUTCOMES = ["success", "denied", "error"];

export const ACTION_ROUTE_KEYS = {
  "export_preview:trip_record_export": {
    service: "agency:trip-records:export:preview",
    guard: "agency:trip-records:export:POST",
  },
  "export_create:trip_record_export": {
    service: "agency:trip-records:export:create",
    guard: "agency:trip-records:export:POST",
  },
  "export_status:trip_record_export": {
    service: "agency:trip-records:export:status",
    guard: "agency:trip-records:export:GET",
  },
  "export_download:trip_record_export": {
    service: "agency:trip-records:export:download",
    guard: "agency:trip-records:export:GET",
  },
  "list:trip_record": {
    service: "agency:trip-records:list",
    guard: "agency:trip-records:read:GET",
  },
  "detail:trip_record": {
    service: "agency:trip-records:detail",
    guard: "agency:trip-records:read:GET",
  },
  "list:daily_dispatch_record": {
    service: "agency:reports:daily-dispatch-records",
    guard: "agency:reports:read:GET",
  },
  "report_view:operations_summary": {
    service: "agency:reports:operations-summary",
    guard: "agency:reports:read:GET",
  },
  "report_view:monthly_operations_summary": {
    service: "agency:reports:monthly-operations-summaries",
    guard: "agency:reports:read:GET",
  },
  "report_view:complaint_monthly_statistics": {
    service: "agency:reports:complaint-monthly-statistics",
    guard: "agency:reports:read:GET",
  },
  "list:vehicle_qualification": {
    service: "agency:qualifications:vehicles",
    guard: "agency:qualifications:read:GET",
  },
  "list:driver_qualification": {
    service: "agency:qualifications:drivers",
    guard: "agency:qualifications:read:GET",
  },
};

const SHA40_RE = /^[a-f0-9]{40}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const USER_AGENT_HASH_RE = /^sha256:[a-f0-9]{64}$/;
const MASKED_IPV4_PREFIX_RE =
  /^(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.0\/24$/;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const SAFE_OP_KEY_RE = /^[A-Za-z0-9:_-]{1,120}$/;
const SAFE_TOKEN_ID_RE = /^[A-Za-z0-9._-]{1,200}$/;
const SAFE_REASON_CODE_RE = /^[A-Z][A-Z0-9_]{1,99}$/;
const SAFE_ROUTE_KEY_RE = /^[A-Za-z0-9:_-]{1,120}$/;
const DEFAULT_WINDOW_SKEW_MS = 5000;
const MAX_OPERATION_RESPONSE_LATENCY_MS = 15000;
const GUARD_DENIAL_CODES = new Set(["AUTH_SCOPE_DENIED", "AUTH_REALM_DENIED"]);
const ALLOWED_ROLES = new Set(["viewer", "exporter"]);
const ALLOWED_DENIAL_LAYERS = new Set(["guard", "service"]);
const CONFIRMED_REQUEST_ID_PROVENANCE = "confirmed-x-request-id";
const UNAVAILABLE_REQUEST_ID_PROVENANCES = new Set([
  "unavailable-bff-proxy-strips-x-request-id",
  "unavailable-no-x-request-id-sent",
]);
const INVALID_REQUEST_ID_PROVENANCES = new Set([
  "invalid-sent-x-request-id",
  "mismatch-response-header-request-id",
  "mismatch-envelope-request-id",
]);
const ALL_REQUEST_ID_PROVENANCES = new Set([
  CONFIRMED_REQUEST_ID_PROVENANCE,
  ...UNAVAILABLE_REQUEST_ID_PROVENANCES,
  ...INVALID_REQUEST_ID_PROVENANCES,
]);
const BFF_PROXY_ERROR_CODES = new Set([
  "CSRF_TOKEN_INVALID",
  "AGENCY_PATH_INVALID",
  "AUTHENTICATION_REQUIRED",
  "AGENCY_API_UNAVAILABLE",
]);
const ALLOWED_PERSISTENCE_SOURCES = new Set(["admin.phase1_report_jobs"]);
const PERSISTENCE_JOB_TYPE = "multi_taxi_trip_records";
const JOB_NOT_FOUND_REASON_CODES = new Set([
  "MULTI_TAXI_EXPORT_JOB_NOT_FOUND",
  "REPORT_JOB_NOT_FOUND",
]);
const DOWNLOAD_OWNED_JOB_ERROR_CODES = new Set([
  "MULTI_TAXI_EXPORT_NOT_READY",
  "CONTROLLED_DOWNLOAD_CONTENT_MISMATCH",
]);
// Persisted admin.phase1_report_jobs statuses (packages/contracts/src/index.ts:6263-6271).
// Distinct from API view statuses (queued is mapped to API pending on read).
const PERSISTENCE_REPORT_JOB_STATUSES = [
  "pending",
  "queued",
  "running",
  "completed",
  "failed",
  "expired",
];
// ReportJobRecord.format (packages/contracts/src/index.ts:6323-6332) is
// required on the real record; a multi-taxi trip export job is always
// rendered as csv (reporting-filing.service.ts hardcodes it on creation).
const PERSISTENCE_MULTI_TAXI_JOB_FORMAT = "csv";
const ALLOWED_PERSISTENCE_EVIDENCE_KEYS = new Set([
  "runtimeSha",
  "runtime_sha",
  "definitionSha",
  "definition_sha",
  "agencyId",
  "agency_id",
  "collectedAt",
  "collected_at",
  "window",
  "queryScope",
  "query_scope",
  "jobs",
  "truncated",
  "complete",
]);
const ALLOWED_PERSISTENCE_QUERY_SCOPE_KEYS = new Set([
  "source",
  "jobType",
  "agencyId",
  "actorScope",
  "requestedByActorId",
  "requestedByActorIds",
  "status",
  "statuses",
  "truncated",
  "complete",
]);
// Flat, normalized admin.phase1_report_jobs readback shape (packages/contracts
// ReportJobRecord fields). A raw `record`/`record_wrapper` jsonb column copy is
// not part of this offline harness contract and must be rejected, not silently
// ignored, so a job entry cannot smuggle attribution through an unchecked nested
// copy while the flat fields it is cross-checked against look consistent.
const ALLOWED_PERSISTENCE_JOB_KEYS = new Set([
  "jobId",
  "job_id",
  "jobType",
  "job_type",
  "status",
  "format",
  "createdAt",
  "created_at",
  "updatedAt",
  "updated_at",
  "artifact",
  "filters",
  "recordCount",
  "record_count",
  "requestId",
  "request_id",
  "requestedByActorId",
  "requested_by_actor_id",
  "requestedByPrincipalId",
  "requested_by_principal_id",
  "actorId",
  "actor_id",
  "principalId",
  "principal_id",
  "agencyId",
  "agency_id",
  "multiTaxiTripExport",
  "multi_taxi_trip_export",
  "runtimeSha",
  "runtime_sha",
  "definitionSha",
  "definition_sha",
]);
const ALLOWED_LOCALES = new Set(["zh", "en"]);
const ALLOWED_EXPORT_SCOPE_KEYS = new Set([
  "month",
  "reservedFrom",
  "reservedTo",
  "plateNo",
  "orderNo",
  "orderId",
  "tripId",
  "recordId",
]);
const FILTER_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const FILTER_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const TRIP_EXACT_FILTER_KEYS = new Set([
  "plateNo",
  "orderNo",
  "orderId",
  "tripId",
  "recordId",
]);
const TRIP_AUDIT_FILTER_KEYS = new Set([
  ...ALLOWED_EXPORT_SCOPE_KEYS,
  "legalHold",
  "page",
  "pageSize",
]);
const FORBIDDEN_EXPORT_SCOPE_KEYS = new Set(["q", "legalHold"]);
const FORBIDDEN_TRIP_LIST_KEYS = new Set(["q"]);
const FORBIDDEN_DAILY_DISPATCH_KEYS = new Set([
  "orderId",
  "tenantId",
  "partnerId",
]);
const ALLOWED_LEGAL_HOLD_VALUES = new Set(["all", "active", "none"]);

function isValidCalendarDate(value) {
  if (typeof value !== "string" || !FILTER_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d));
  return (
    utc.getUTCFullYear() === y &&
    utc.getUTCMonth() === m - 1 &&
    utc.getUTCDate() === d
  );
}

function isApiAcceptedDateFilter(value) {
  return (
    typeof value === "string" &&
    FILTER_DATE_RE.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00.000Z`))
  );
}

function isValidTripQueryValue(
  key,
  value,
  { allowAuditTruncation = false } = {},
) {
  if (typeof value !== "string" || !value) {
    return false;
  }
  if (stringHasSensitivePattern(value) !== null) {
    return false;
  }
  if (allowAuditTruncation && TRIP_EXACT_FILTER_KEYS.has(key)) {
    if (value.trimStart() !== value) return false;
    if (value.length > 64) return false;
    if (value.length < 64 && value.trimEnd() !== value) return false;
    return true;
  }
  if (value.trim() !== value) {
    return false;
  }
  if (key === "month") {
    return FILTER_MONTH_RE.test(value);
  }
  if (key === "reservedFrom" || key === "reservedTo") {
    return isValidCalendarDate(value);
  }
  if (TRIP_EXACT_FILTER_KEYS.has(key)) {
    return value.length <= 120;
  }
  return false;
}

function isValidExportScopeObject(
  normFilter,
  { allowAuditTruncation = false } = {},
) {
  if (!isPlainObject(normFilter)) return false;
  let reservedFrom = null;
  let reservedTo = null;
  for (const [k, v] of Object.entries(normFilter)) {
    if (v === undefined) continue;
    if (v === null) {
      if (allowAuditTruncation) {
        if (!TRIP_AUDIT_FILTER_KEYS.has(k)) return false;
      } else if (FORBIDDEN_EXPORT_SCOPE_KEYS.has(k)) {
        return false;
      }
      continue;
    }
    if (!ALLOWED_EXPORT_SCOPE_KEYS.has(k)) return false;
    if (!isValidTripQueryValue(k, v, { allowAuditTruncation })) return false;
    if (k === "reservedFrom") reservedFrom = v;
    if (k === "reservedTo") reservedTo = v;
  }
  if (reservedFrom && reservedTo && reservedFrom > reservedTo) return false;
  return true;
}

function isValidTripRecordListFilter(normFilter) {
  if (!isPlainObject(normFilter)) return false;
  let reservedFrom = null;
  let reservedTo = null;
  for (const [k, v] of Object.entries(normFilter)) {
    if (v === undefined) continue;
    if (v === null) {
      if (FORBIDDEN_TRIP_LIST_KEYS.has(k)) return false;
      continue;
    }
    if (!TRIP_AUDIT_FILTER_KEYS.has(k)) return false;
    if (k === "legalHold") {
      if (typeof v !== "string" || !ALLOWED_LEGAL_HOLD_VALUES.has(v)) {
        return false;
      }
      continue;
    }
    if (k === "page" || k === "pageSize") {
      const validPage =
        (typeof v === "number" && Number.isSafeInteger(v) && v >= 1) ||
        (typeof v === "string" && /^[1-9]\d*$/.test(v));
      if (!validPage) return false;
      continue;
    }
    if (!isValidTripQueryValue(k, v)) return false;
    if (k === "reservedFrom") reservedFrom = v;
    if (k === "reservedTo") reservedTo = v;
  }
  if (reservedFrom && reservedTo && reservedFrom > reservedTo) return false;
  return true;
}
const EXPORT_ACTIONS = new Set([
  "export_preview",
  "export_create",
  "export_status",
  "export_download",
]);
const FAILURE_REASON_CONTRACTS = {
  AUTH_SCOPE_DENIED: {
    outcome: "denied",
    denialLayer: "guard",
    httpStatuses: [403],
    actions: AGENCY_ACCESS_LOG_ACTIONS,
  },
  AUTH_REALM_DENIED: {
    outcome: "denied",
    denialLayer: "guard",
    httpStatuses: [403],
    actions: AGENCY_ACCESS_LOG_ACTIONS,
  },
  AGENCY_ACCESS_INACTIVE: {
    outcome: "denied",
    denialLayer: "service",
    httpStatuses: [403],
    actions: AGENCY_ACCESS_LOG_ACTIONS,
  },
  MULTI_TAXI_EXPORT_JOB_NOT_FOUND: {
    outcome: "denied",
    denialLayer: "service",
    httpStatuses: [404],
    actions: ["export_status", "export_download"],
  },
  REPORT_JOB_NOT_FOUND: {
    outcome: "denied",
    denialLayer: "service",
    httpStatuses: [404],
    actions: ["export_status", "export_download"],
  },
  REPORT_READ_FAILED: {
    outcome: "error",
    denialLayer: null,
    httpStatuses: [503],
    actions: ["export_status", "export_download"],
  },
  AGENCY_TRIP_RECORD_NOT_FOUND: {
    outcome: "denied",
    denialLayer: "service",
    httpStatuses: [404],
    actions: ["detail"],
  },
  AGENCY_QUERY_INVALID: {
    outcome: "error",
    denialLayer: null,
    httpStatuses: [400],
    actions: ["list", "report_view", "export_preview", "export_create"],
  },
  AGENCY_QUERY_PARAMETER_UNSUPPORTED: {
    outcome: "error",
    denialLayer: null,
    httpStatuses: [400],
    actions: ["list", "report_view", "export_preview", "export_create"],
  },
  AGENCY_REPORT_WINDOW_TOO_LARGE: {
    outcome: "error",
    denialLayer: null,
    httpStatuses: [400],
    actions: ["list", "report_view"],
  },
  MULTI_TAXI_EXPORT_IDEMPOTENCY_CONFLICT: {
    outcome: "error",
    denialLayer: null,
    httpStatuses: [409],
    actions: ["export_create"],
  },
  MULTI_TAXI_EXPORT_NOT_READY: {
    outcome: "error",
    denialLayer: null,
    httpStatuses: [409],
    actions: ["export_download"],
  },
  CONTROLLED_DOWNLOAD_CONTENT_MISMATCH: {
    outcome: "error",
    denialLayer: null,
    httpStatuses: [409],
    actions: ["export_download"],
  },
  MULTI_TAXI_EXPORT_FIELD_REQUIRED: {
    outcome: "error",
    denialLayer: null,
    httpStatuses: [400],
    actions: ["export_create"],
  },
  MULTI_TAXI_EXPORT_FIELD_TOO_LONG: {
    outcome: "error",
    denialLayer: null,
    httpStatuses: [400],
    actions: ["export_create"],
  },
  INTERNAL_SERVER_ERROR: {
    outcome: "error",
    denialLayer: null,
    httpStatuses: [500],
    actions: AGENCY_ACCESS_LOG_ACTIONS,
    auditReasonCode: "AGENCY_ACCESS_ERROR",
  },
};

const AUDIT_FAILURE_REASON_CONTRACTS = Object.fromEntries(
  Object.entries(FAILURE_REASON_CONTRACTS).map(([opCode, contract]) => [
    contract.auditReasonCode ?? opCode,
    { ...contract, operationReasonCode: opCode },
  ]),
);

const SAFE_SENSITIVE_LIKE_KEYS = new Set(["sourceipprefix", "useragenthash"]);
const FORBIDDEN_KEY_SUBSTRINGS = [
  "password",
  "passwd",
  "secret",
  "cookie",
  "authorization",
  "apikey",
  "signedurl",
  "downloadurl",
  "email",
  "phone",
  "mobile",
  "passenger",
  "driverlicense",
  "licensenumber",
  "passport",
  "residentid",
  "taxid",
  "nationalid",
  "dateofbirth",
  "birthdate",
  "address",
  "rawcsv",
  "csvcontent",
  "rawbody",
  "storagestate",
  "idempotencykey",
  "polyline",
];

const FORBIDDEN_NORMALIZED_KEYS = new Set([
  "authorization",
  "xserverlessauthorization",
  "xdrtsgoogleidtoken",
  "cookie",
  "cookies",
  "setcookie",
  "password",
  "secret",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "csrftoken",
  "bearertoken",
  "apikey",
  "signedurl",
  "downloadurl",
  "signature",
  "email",
  "phone",
  "mobile",
  "passengername",
  "drivername",
  "fullname",
  "nationalid",
  "address",
  "pickupaddress",
  "dropoffaddress",
  "sourceip",
  "clientip",
  "useragent",
  "csv",
  "csvcontent",
  "rawcsv",
  "rawbody",
  "headers",
  "storagestate",
  "trace",
  "screenshot",
  "idempotencykey",
  "purpose",
  "dob",
  "polyline",
  "encodedpolyline",
  "routepolyline",
]);

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const BEARER_RE = /\bBearer\s+\S+/i;
const JWT_RE =
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/;
const SIGNED_QUERY_RE =
  /[?&](?:signature|sig|X-Goog-Signature|X-Goog-Credential|access_token)=/i;
const RAW_CSV_HEADER_RE = /\brecordId,orderId,tripId\b/;
const PHONE_SEP_OR_PAREN = "[\\s._()/-]*";
const PHONE_EXT_SUFFIX =
  "(?:[\\s._/-]*(?:\\([\\s._/-]*(?:ext\\.?|x|#|分機|轉)[\\s.:_/-]*\\d{1,8}[\\s._/-]*\\)|(?:ext\\.?|x|#|分機|轉)[\\s.:_/-]*\\d{1,8}))?";
const PHONE_END_BOUNDARY = `${PHONE_EXT_SUFFIX}(?![0-9A-Za-z])`;
// Excludes a date token from phone-digit masking when it is immediately
// preceded by what looks like a landline area code or the mobile trunk
// digit, plus separator, in either local form (the "02-" in
// "02-2026-11-20", the "09-" in "09-2026-11-20") or international form
// (the "886-2-" in "886-2-2026-11-20", the "886-9-" in
// "886-9-2026-11-20"): all of these shapes are plausible real phone
// numbers (landline area codes 02-08, or the mobile trunk digit 9 in
// "09"/"886-9") whose trailing 8 digits happen to parse as a calendar
// date, so they must stay intact for TAIWAN_LANDLINE_RE/TAIWAN_MOBILE_RE
// to still see all of their digits. A bare date with no such lead-in
// (e.g. "2026-04-01-00001") is still masked.
const ISO_DATE_TOKEN_RE =
  /(?<![0-9])(?<!0[2-9][\s._()/-]{0,4})(?<!(?:00)?886[\s._()/-]{0,4}0?[2-9][\s._()/-]{0,4})(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?![0-9])/g;
// A phone-type label (TEL/MOBILE/PHONE, any case via the "i" flag below)
// immediately preceding the digits also counts as a start boundary, so a
// labelled number is not missed just because the label itself is alnum
// (e.g. "MOBILE0912-345-678", "Phone02-2345-6789").
const PHONE_LABEL_LEAD_IN = "(?:TEL|MOBILE|PHONE)[.:]?";
const PHONE_START_BOUNDARY = `(?:(?<![0-9A-Za-z])|(?<=${PHONE_LABEL_LEAD_IN}))`;
const TAIWAN_MOBILE_RE = new RegExp(
  `(?:${PHONE_START_BOUNDARY}(?:(?:00)?886${PHONE_SEP_OR_PAREN}0?9|09)|\\(09)(?:${PHONE_SEP_OR_PAREN}\\d){8}${PHONE_END_BOUNDARY}`,
  "i",
);
const INTL_PHONE_RE = new RegExp(
  `\\+[1-9]\\d{0,2}(?:${PHONE_SEP_OR_PAREN}\\d){7,13}${PHONE_END_BOUNDARY}`,
  "i",
);
const TAIWAN_LANDLINE_RE = new RegExp(
  `(?:${PHONE_START_BOUNDARY}(?:00)?886${PHONE_SEP_OR_PAREN}(?:(?:\\(0?[2-8]\\)|0?[2-8])(?:${PHONE_SEP_OR_PAREN}\\d){7,8}|(?:\\(0?(?:37|82|89)\\)|0?(?:37|82|89))(?:${PHONE_SEP_OR_PAREN}\\d){6}|(?:\\(0?49\\)|0?49)(?:${PHONE_SEP_OR_PAREN}\\d){7}|(?:\\(0?(?:826|836)\\)|0?(?:826|836))(?:${PHONE_SEP_OR_PAREN}\\d){5})|(?:(?:\\(0[2-8]\\)|${PHONE_START_BOUNDARY}0[2-8])(?:${PHONE_SEP_OR_PAREN}\\d){7,8}|(?:\\(0(?:37|82|89)\\)|${PHONE_START_BOUNDARY}0(?:37|82|89))(?:${PHONE_SEP_OR_PAREN}\\d){6}|(?:\\(049\\)|${PHONE_START_BOUNDARY}049)(?:${PHONE_SEP_OR_PAREN}\\d){7}|(?:\\(0(?:826|836)\\)|${PHONE_START_BOUNDARY}0(?:826|836))(?:${PHONE_SEP_OR_PAREN}\\d){5}))${PHONE_END_BOUNDARY}`,
  "i",
);
const TAIWAN_NATIONAL_ID_RE = /(?<![0-9A-Za-z])[A-Z][12]\d{8}(?![0-9A-Za-z])/;
const IPV4_RE =
  /(?<!\d)((?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d))(?:\/(\d{1,2}))?(?!\d)/g;
const IPV6_TOKEN_RE =
  /(?<![0-9A-Fa-f])[0-9A-Fa-f:]+(?:\.[0-9]{1,3}){0,4}(?:\/\d{1,3})?(?![0-9A-Fa-f])/g;

function normalizeKey(key) {
  return String(key)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function snakeToCamel(key) {
  return String(key).replace(/_([a-z0-9])/g, (_m, letter) =>
    letter.toUpperCase(),
  );
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Resolves a single logical field from a set of candidate alias keys
// (snake_case, camelCase, or other recognized names), rejecting the field
// outright when two or more present keys disagree rather than silently
// preferring whichever alias happens to be checked first.
function resolveConflictFreeAlias(identity, keys) {
  let value = null;
  let sawKey = false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(identity, key)) continue;
    const candidate = readOptionalString(identity[key]);
    if (candidate === null) continue;
    if (sawKey && candidate !== value) {
      return { conflict: true, value: null };
    }
    value = candidate;
    sawKey = true;
  }
  return { conflict: false, value };
}

function readOptionalString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export function parseStrictIsoTimestampMs(value) {
  if (typeof value !== "string") return null;
  const match = STRICT_ISO_TIMESTAMP_RE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function parseIsoMs(value) {
  return parseStrictIsoTimestampMs(value);
}

function readHeaderCaseInsensitive(headers, name) {
  if (!isPlainObject(headers)) return null;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return readOptionalString(v[0]);
      return readOptionalString(v);
    }
  }
  return null;
}

function hasUnmaskedIpv4(text) {
  IPV4_RE.lastIndex = 0;
  let match;
  while ((match = IPV4_RE.exec(text)) !== null) {
    const ip = match[1];
    const cidr = match[2];
    const lastOctet = ip.split(".")[3];
    if (cidr === "24" && lastOctet === "0") continue;
    return true;
  }
  return false;
}

function isMaskedIpv6Prefix(addr, cidr) {
  const ipv4MappedMatch = addr.match(
    /^(::ffff:|0{1,4}:0{1,4}:0{1,4}:0{1,4}:0{1,4}:ffff:)((?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.0)$/i,
  );
  if (ipv4MappedMatch && (cidr === "24" || cidr === "120") && isIPv6(addr)) {
    return true;
  }
  if (cidr !== "64" || addr.includes(".")) return false;
  if (!isIPv6(addr)) return false;
  const parts = addr.split("::");
  if (parts.length > 2) return false;
  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  if (parts.length === 1 && left.length !== 8) return false;
  if (parts.length === 2 && left.length + right.length > 7) return false;
  const missing = 8 - left.length - right.length;
  const groups = [...left, ...Array(missing).fill("0"), ...right].map((g) =>
    Number.parseInt(g, 16),
  );
  if (groups.length !== 8 || groups.some((n) => !Number.isInteger(n))) {
    return false;
  }
  return (
    groups[4] === 0 && groups[5] === 0 && groups[6] === 0 && groups[7] === 0
  );
}

function trimOuterSingleColons(value) {
  let out = value;
  if (out.startsWith(":") && !out.startsWith("::")) out = out.slice(1);
  if (out.endsWith(":") && !out.endsWith("::")) out = out.slice(0, -1);
  return out;
}

function isUnmaskedIpv6Candidate(rawAddr, cidr) {
  const addr = trimOuterSingleColons(rawAddr);
  if ((addr.match(/:/g)?.length ?? 0) < 2) return false;
  if (isIPv6(addr)) {
    return !isMaskedIpv6Prefix(addr, cidr);
  }
  if (addr.includes(".")) {
    const beforeDot = trimOuterSingleColons(addr.slice(0, addr.indexOf(".")));
    if (
      (beforeDot.match(/:/g)?.length ?? 0) >= 2 &&
      isIPv6(beforeDot) &&
      !isMaskedIpv6Prefix(beforeDot, undefined)
    ) {
      return true;
    }
  }
  const lastColon = addr.lastIndexOf(":");
  if (lastColon >= 0) {
    const tail = addr.slice(lastColon + 1);
    if (tail.length > 4 && /^[0-9A-Fa-f]+$/.test(tail)) {
      const prefix = addr.slice(0, lastColon + 1);
      for (let len = 4; len >= 1; len--) {
        const candidate = prefix + tail.slice(0, len);
        if (isIPv6(candidate) && !isMaskedIpv6Prefix(candidate, undefined)) {
          return true;
        }
      }
    }
  }
  return false;
}

function hasUnmaskedIpv6(text) {
  IPV6_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = IPV6_TOKEN_RE.exec(text)) !== null) {
    const token = match[0];
    if ((token.match(/:/g)?.length ?? 0) < 2) continue;
    const slashIdx = token.indexOf("/");
    const rawAddr = slashIdx >= 0 ? token.slice(0, slashIdx) : token;
    const cidr = slashIdx >= 0 ? token.slice(slashIdx + 1) : undefined;
    const addr = trimOuterSingleColons(rawAddr);
    if ((addr.match(/:/g)?.length ?? 0) < 2) continue;
    if (isIPv6(addr) && isMaskedIpv6Prefix(addr, cidr)) {
      continue;
    }
    if (isUnmaskedIpv6Candidate(rawAddr, cidr)) {
      return true;
    }
    const colonRuns = [];
    for (let i = 0; i < addr.length; ) {
      if (addr[i] !== ":") {
        i++;
        continue;
      }
      let j = i;
      while (j < addr.length && addr[j] === ":") j++;
      colonRuns.push({ start: i, end: j });
      i = j;
    }
    const startSet = new Set([0]);
    const endSet = new Set([addr.length]);
    for (const run of colonRuns) {
      startSet.add(run.end);
      endSet.add(run.start);
      if (run.end - run.start >= 2) {
        startSet.add(run.start);
        endSet.add(run.start + 2);
      }
    }
    const allStarts = [...startSet].sort((a, b) => a - b);
    const allEnds = [...endSet].sort((a, b) => a - b);
    const starts = allStarts.length > 20 ? allStarts.slice(0, 10) : allStarts;
    const ends = allEnds.length > 20 ? allEnds.slice(-10) : allEnds;
    for (const start of starts) {
      for (const end of ends) {
        if (end <= start) continue;
        if (start === 0 && end === addr.length) continue;
        const slice = addr.slice(start, end);
        if ((slice.match(/:/g)?.length ?? 0) < 2) continue;
        const sliceCidr = end === addr.length ? cidr : undefined;
        if (isUnmaskedIpv6Candidate(slice, sliceCidr)) {
          return true;
        }
      }
    }
  }
  return false;
}

function isValidSourceIpPrefix(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.trim() !== value
  ) {
    return false;
  }
  if (USER_AGENT_HASH_RE.test(value)) {
    return true;
  }
  if (MASKED_IPV4_PREFIX_RE.test(value)) {
    return true;
  }
  const slashIdx = value.indexOf("/");
  if (slashIdx > 0 && value.indexOf("/", slashIdx + 1) === -1) {
    const addr = value.slice(0, slashIdx);
    const cidr = value.slice(slashIdx + 1);
    if (isMaskedIpv6Prefix(addr, cidr)) {
      return true;
    }
  }
  return false;
}

function toSafeReceiptIdentifier(value, { maxLength = 120 } = {}) {
  const normalized = readOptionalString(value);
  if (!normalized || normalized.length > maxLength) return null;
  if (!SAFE_TOKEN_ID_RE.test(normalized)) return null;
  if (stringHasSensitivePattern(normalized) !== null) return null;
  return normalized;
}

function hasPhoneNumberPattern(text) {
  // Excluding date-shaped tokens before testing applies uniformly to every
  // phone pattern, not just the landline one: a safe date-prefixed id like
  // "2026-09-01-000001" would otherwise parse its "09-01-000001" tail as a
  // mobile number shape.
  const dateExcludedCandidate = text.replace(ISO_DATE_TOKEN_RE, " ");
  if (
    TAIWAN_MOBILE_RE.test(dateExcludedCandidate) ||
    INTL_PHONE_RE.test(dateExcludedCandidate)
  ) {
    return true;
  }
  return TAIWAN_LANDLINE_RE.test(dateExcludedCandidate);
}

function stringHasSensitivePattern(text) {
  if (EMAIL_RE.test(text)) return "email-pattern";
  if (BEARER_RE.test(text)) return "bearer-pattern";
  if (JWT_RE.test(text)) return "jwt-pattern";
  if (SIGNED_QUERY_RE.test(text)) return "signed-url-pattern";
  if (RAW_CSV_HEADER_RE.test(text)) return "raw-csv-pattern";
  if (hasPhoneNumberPattern(text)) {
    return "phone-pattern";
  }
  if (TAIWAN_NATIONAL_ID_RE.test(text)) {
    return "national-id-pattern";
  }
  if (hasUnmaskedIpv4(text)) return "unmasked-ipv4-pattern";
  if (hasUnmaskedIpv6(text)) return "unmasked-ipv6-pattern";
  return null;
}

export function findSensitiveReceiptLeaks(value) {
  const leaks = [];
  const seen = new WeakSet();
  const walk = (node, path) => {
    if (node == null) return;
    if (typeof node === "string") {
      const pattern = stringHasSensitivePattern(node);
      if (pattern) leaks.push({ path, kind: pattern });
      return;
    }
    if (typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], `${path}[${i}]`);
      }
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      const nextPath = path ? `${path}.${k}` : k;
      const normalized = normalizeKey(k);
      const isForbiddenKey =
        FORBIDDEN_NORMALIZED_KEYS.has(normalized) ||
        (!SAFE_SENSITIVE_LIKE_KEYS.has(normalized) &&
          FORBIDDEN_KEY_SUBSTRINGS.some((sub) => normalized.includes(sub)));
      if (isForbiddenKey) {
        leaks.push({ path: nextPath, kind: "forbidden-key" });
      }
      walk(v, nextPath);
    }
  };
  walk(value, "");
  return leaks;
}

export function assertNoSensitiveReceiptFields(value) {
  const leaks = findSensitiveReceiptLeaks(value);
  if (leaks.length > 0) {
    throw new Error("sensitive-field-detected-in-receipt");
  }
}

export function hasSensitiveStringPattern(value) {
  const seen = new WeakSet();
  const walk = (node) => {
    if (node == null) return false;
    if (typeof node === "string") {
      return stringHasSensitivePattern(node) !== null;
    }
    if (typeof node !== "object") return false;
    if (seen.has(node)) return false;
    seen.add(node);
    const values = Array.isArray(node) ? node : Object.values(node);
    return values.some((entry) => walk(entry));
  };
  return walk(value);
}

/**
 * Only an x-request-id that was actually sent to apps/api (not stripped by the
 * BFF proxy) and not contradicted by response headers or a 2xx meta.request_id
 * is provably identical to admin.agency_access_logs.request_id.
 * Never adopts error.trace_id or an unrequested random meta.request_id.
 */
export function extractProvenRequestId({
  sentRequestId = null,
  forwardedToApi = false,
  responseHeaders = {},
  responseEnvelope = null,
  status = 200,
} = {}) {
  if (!forwardedToApi) {
    return {
      requestId: null,
      provenance: "unavailable-bff-proxy-strips-x-request-id",
      correlatable: false,
    };
  }
  if (sentRequestId == null) {
    return {
      requestId: null,
      provenance: "unavailable-no-x-request-id-sent",
      correlatable: false,
    };
  }
  if (typeof sentRequestId !== "string") {
    return {
      requestId: null,
      provenance: "invalid-sent-x-request-id",
      correlatable: false,
    };
  }
  const trimmed = sentRequestId.trim();
  if (!trimmed) {
    return {
      requestId: null,
      provenance: "unavailable-no-x-request-id-sent",
      correlatable: false,
    };
  }
  if (trimmed.length > 100 || /\s/.test(trimmed)) {
    return {
      requestId: null,
      provenance: "invalid-sent-x-request-id",
      correlatable: false,
    };
  }
  const headerReqId = readHeaderCaseInsensitive(
    responseHeaders,
    "x-request-id",
  );
  if (headerReqId && headerReqId !== trimmed) {
    return {
      requestId: null,
      provenance: "mismatch-response-header-request-id",
      correlatable: false,
      mismatch: true,
    };
  }
  if (status >= 200 && status < 300 && isPlainObject(responseEnvelope?.meta)) {
    const metaSnake = readOptionalString(responseEnvelope.meta.request_id);
    const metaCamel = readOptionalString(responseEnvelope.meta.requestId);
    if (
      (metaSnake && metaSnake !== trimmed) ||
      (metaCamel && metaCamel !== trimmed)
    ) {
      return {
        requestId: null,
        provenance: "mismatch-envelope-request-id",
        correlatable: false,
        mismatch: true,
      };
    }
  }
  return {
    requestId: trimmed,
    provenance: "confirmed-x-request-id",
    correlatable: true,
  };
}

export function extractDeidentifiedRoleBinding(role, identity) {
  if (!isPlainObject(identity)) return null;
  const agencyIdRes = readDualField(identity, "agencyId", "agency_id");
  const membershipIdRes = readDualField(
    identity,
    "membershipId",
    "membership_id",
  );
  const sessionIdRes = readDualField(identity, "sessionId", "session_id");
  // principalId additionally accepts actor_id/actorId (RequestIdentity
  // shape), so a plain dual-field check cannot see a conflict between e.g.
  // principal_id and actorId; resolve all four aliases together instead.
  const principalIdResolved = resolveConflictFreeAlias(identity, [
    "principal_id",
    "principalId",
    "actor_id",
    "actorId",
  ]);
  if (
    agencyIdRes.conflict ||
    membershipIdRes.conflict ||
    sessionIdRes.conflict ||
    principalIdResolved.conflict
  ) {
    return null;
  }
  const roles = (Array.isArray(identity.roles) ? identity.roles : []).filter(
    (entry) => typeof entry === "string" && /^agency_[a-z0-9_]+$/.test(entry),
  );
  const binding = {
    role,
    agencyId: readOptionalString(agencyIdRes.value),
    principalId: principalIdResolved.value,
    membershipId: readOptionalString(membershipIdRes.value),
    sessionId: readOptionalString(sessionIdRes.value),
    roles,
  };
  assertNoSensitiveReceiptFields(binding);
  return binding;
}

function normalizeFilterObject(filter) {
  if (!isPlainObject(filter)) {
    return { valid: false, value: null };
  }
  const out = {};
  for (const [k, v] of Object.entries(filter)) {
    if (v === undefined) continue;
    const validPrimitive =
      v === null ||
      typeof v === "string" ||
      (typeof v === "number" && Number.isFinite(v)) ||
      typeof v === "boolean";
    if (!validPrimitive) {
      return { valid: false, value: null };
    }
    const camel = snakeToCamel(k);
    if (Object.prototype.hasOwnProperty.call(out, camel) && out[camel] !== v) {
      return { valid: false, value: null };
    }
    out[camel] = v;
  }
  return { valid: true, value: out };
}

function projectExportScope(scope) {
  if (scope == null) return {};
  const normalized = normalizeFilterObject(scope);
  if (!normalized.valid) {
    throw new Error("invalid-export-scope");
  }
  const out = {};
  let reservedFrom = null;
  let reservedTo = null;
  for (const [k, v] of Object.entries(normalized.value)) {
    if (v === undefined) continue;
    if (FORBIDDEN_EXPORT_SCOPE_KEYS.has(k)) {
      throw new Error("invalid-export-scope");
    }
    if (!ALLOWED_EXPORT_SCOPE_KEYS.has(k)) {
      if (TRIP_AUDIT_FILTER_KEYS.has(k) && v !== null) {
        throw new Error("invalid-export-scope");
      }
      continue;
    }
    if (v !== null) {
      if (typeof v === "string" && stringHasSensitivePattern(v) !== null) {
        throw new Error("sensitive-field-detected-in-receipt");
      }
      if (!isValidTripQueryValue(k, v)) {
        throw new Error("invalid-export-scope");
      }
      if (k === "reservedFrom") reservedFrom = v;
      if (k === "reservedTo") reservedTo = v;
    }
    out[k] = v;
  }
  if (reservedFrom && reservedTo && reservedFrom > reservedTo) {
    throw new Error("invalid-export-scope");
  }
  return out;
}

const DAILY_DISPATCH_ALLOWED_FILTER_KEYS = new Set([
  "serviceDate",
  "serviceDateFrom",
  "serviceDateTo",
  "page",
  "pageSize",
]);
const REPORT_SUMMARY_AUDIT_FILTER_KEYS = new Set([
  "periodMonthFrom",
  "periodMonthTo",
  "from",
  "to",
  "businessArea",
  "serviceProductCode",
]);
const COMPLAINT_STATS_AUDIT_FILTER_KEYS = new Set([
  "periodMonthFrom",
  "periodMonthTo",
]);
const QUALIFICATION_AUDIT_FILTER_KEYS = new Set([
  "status",
  "windowDays",
  "page",
  "pageSize",
]);
const FORMATTED_MONTH_LIKE_RE = /^\d{4}-\d{2}$/;
const FORMATTED_MONTH_OR_DATE_LIKE_RE = /^\d{4}-\d{2}(?:-\d{2})?$/;
const FORMATTED_DATE_LIKE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FORMATTED_INT_STRING_RE = /^-?\d{1,10}$/;
const SAFE_EXACT_FILTER_TOKEN_RE = /^[A-Za-z0-9._:*-]{1,256}$/;

function forbiddenFilterKeysForOperation(op) {
  if (
    (op.action === "export_preview" || op.action === "export_create") &&
    op.resourceType === "trip_record_export"
  ) {
    return FORBIDDEN_EXPORT_SCOPE_KEYS;
  }
  if (op.action === "list" && op.resourceType === "trip_record") {
    return FORBIDDEN_TRIP_LIST_KEYS;
  }
  if (op.action === "list" && op.resourceType === "daily_dispatch_record") {
    return FORBIDDEN_DAILY_DISPATCH_KEYS;
  }
  return null;
}

function hasPresentForbiddenFilterKey(normalizedFilter, forbiddenKeys) {
  if (!forbiddenKeys || !isPlainObject(normalizedFilter)) {
    return false;
  }
  return Object.entries(normalizedFilter).some(
    ([k, v]) => v !== undefined && forbiddenKeys.has(k),
  );
}

function hasStrippableForbiddenKeyForOperation(op) {
  const forbiddenKeys = forbiddenFilterKeysForOperation(op);
  if (!forbiddenKeys) return false;
  const auditableKeys = auditableFilterKeysForResource(op.resourceType);
  for (const key of forbiddenKeys) {
    if (!auditableKeys || !auditableKeys.has(key)) {
      return true;
    }
  }
  return false;
}

function hasPresentStrippableForbiddenFilterKey(normalizedFilter, op) {
  const forbiddenKeys = forbiddenFilterKeysForOperation(op);
  if (!forbiddenKeys || !isPlainObject(normalizedFilter)) {
    return false;
  }
  const auditableKeys = auditableFilterKeysForResource(op.resourceType);
  return Object.entries(normalizedFilter).some(
    ([k, v]) =>
      v !== undefined &&
      forbiddenKeys.has(k) &&
      (!auditableKeys || !auditableKeys.has(k)),
  );
}

function hasInvalidExportScopeForAgencyQuery(normFilter) {
  if (!isPlainObject(normFilter)) return false;
  let reservedFrom = null;
  let reservedTo = null;
  for (const [k, v] of Object.entries(normFilter)) {
    if (v === undefined || v === null) continue;
    if (k === "month") {
      if (
        typeof v === "string" &&
        v.trim().length > 0 &&
        !FILTER_MONTH_RE.test(v.trim())
      ) {
        return true;
      }
    } else if (k === "reservedFrom" || k === "reservedTo") {
      if (typeof v === "string" && v.trim().length > 0) {
        const trimmed = v.trim();
        if (!isApiAcceptedDateFilter(trimmed)) {
          return true;
        }
        if (k === "reservedFrom") reservedFrom = trimmed;
        if (k === "reservedTo") reservedTo = trimmed;
      }
    } else if (TRIP_EXACT_FILTER_KEYS.has(k)) {
      if (typeof v === "string" && v.trim().length > 120) {
        return true;
      }
    }
  }
  if (reservedFrom && reservedTo && reservedFrom > reservedTo) {
    return true;
  }
  return false;
}

function hasExportErrorFilterReasonMismatch(
  op,
  normFilter,
  reasonCode,
  {
    allowUnvalidatedEmpty = false,
    ignoreNullForbidden = false,
    provenUnsupportedParam = false,
    allowUnprovenUnsupportedParam = false,
  } = {},
) {
  if (
    !(
      (op.action === "export_preview" || op.action === "export_create") &&
      op.resourceType === "trip_record_export"
    )
  ) {
    return false;
  }
  const forbiddenKeys = forbiddenFilterKeysForOperation(op);
  const hasForbidden =
    forbiddenKeys && isPlainObject(normFilter)
      ? Object.entries(normFilter).some(
          ([k, v]) =>
            v !== undefined &&
            forbiddenKeys.has(k) &&
            (!ignoreNullForbidden || v !== null),
        )
      : false;
  const provenForbidden =
    hasForbidden ||
    (provenUnsupportedParam && hasStrippableForbiddenKeyForOperation(op));
  if (
    provenForbidden &&
    reasonCode != null &&
    reasonCode !== "AGENCY_QUERY_PARAMETER_UNSUPPORTED"
  ) {
    return true;
  }
  if (
    !allowUnprovenUnsupportedParam &&
    reasonCode === "AGENCY_QUERY_PARAMETER_UNSUPPORTED" &&
    !provenForbidden
  ) {
    return true;
  }
  const hasInvalidScope = hasInvalidExportScopeForAgencyQuery(normFilter);
  if (
    !provenForbidden &&
    hasInvalidScope &&
    reasonCode != null &&
    reasonCode !== "AGENCY_QUERY_INVALID"
  ) {
    return true;
  }
  if (
    !allowUnvalidatedEmpty &&
    reasonCode === "AGENCY_QUERY_INVALID" &&
    !hasInvalidScope
  ) {
    return true;
  }
  return false;
}

function isSafeAuditableErrorFilterValue(key, value) {
  if (value === null) {
    return true;
  }
  if (key === "month" || key === "periodMonthFrom" || key === "periodMonthTo") {
    return typeof value === "string" && FORMATTED_MONTH_LIKE_RE.test(value);
  }
  if (key === "from" || key === "to") {
    return (
      typeof value === "string" && FORMATTED_MONTH_OR_DATE_LIKE_RE.test(value)
    );
  }
  if (
    key === "reservedFrom" ||
    key === "reservedTo" ||
    key === "serviceDate" ||
    key === "serviceDateFrom" ||
    key === "serviceDateTo"
  ) {
    return typeof value === "string" && FORMATTED_DATE_LIKE_RE.test(value);
  }
  if (key === "legalHold") {
    return typeof value === "string" && ALLOWED_LEGAL_HOLD_VALUES.has(value);
  }
  if (key === "page" || key === "pageSize" || key === "windowDays") {
    return (
      (typeof value === "number" && Number.isSafeInteger(value)) ||
      (typeof value === "string" && FORMATTED_INT_STRING_RE.test(value))
    );
  }
  if (
    TRIP_EXACT_FILTER_KEYS.has(key) ||
    key === "businessArea" ||
    key === "serviceProductCode" ||
    key === "status" ||
    key === "finalStatus"
  ) {
    return (
      typeof value === "string" &&
      SAFE_EXACT_FILTER_TOKEN_RE.test(value) &&
      stringHasSensitivePattern(value) === null
    );
  }
  return false;
}

function stripStrippableErrorFilterForPrecheck(op) {
  if (
    !isPlainObject(op) ||
    op.expectedOutcome !== "error" ||
    op.expectedReasonCode !== "AGENCY_QUERY_PARAMETER_UNSUPPORTED" ||
    !isPlainObject(op.expectedFilter)
  ) {
    return op;
  }
  const forbiddenKeys = forbiddenFilterKeysForOperation(op);
  if (!forbiddenKeys) {
    return op;
  }
  const auditableKeys = auditableFilterKeysForResource(op.resourceType);
  const copy = {};
  for (const [k, v] of Object.entries(op.expectedFilter)) {
    const camel = snakeToCamel(k);
    if (
      forbiddenKeys.has(camel) &&
      (!auditableKeys || !auditableKeys.has(camel))
    ) {
      continue;
    }
    copy[k] = v;
  }
  return {
    ...op,
    expectedFilter: copy,
  };
}

function auditableFilterKeysForResource(resourceType) {
  if (resourceType === "trip_record_export" || resourceType === "trip_record") {
    return TRIP_AUDIT_FILTER_KEYS;
  }
  if (resourceType === "daily_dispatch_record") {
    return DAILY_DISPATCH_ALLOWED_FILTER_KEYS;
  }
  if (
    resourceType === "operations_summary" ||
    resourceType === "monthly_operations_summary"
  ) {
    return REPORT_SUMMARY_AUDIT_FILTER_KEYS;
  }
  if (resourceType === "complaint_monthly_statistics") {
    return COMPLAINT_STATS_AUDIT_FILTER_KEYS;
  }
  if (
    resourceType === "vehicle_qualification" ||
    resourceType === "driver_qualification"
  ) {
    return QUALIFICATION_AUDIT_FILTER_KEYS;
  }
  return null;
}

function projectOperationExpectedFilter(op) {
  const isGuardDenial =
    op.denialLayer === "guard" ||
    (op.expectedOutcome === "denied" &&
      GUARD_DENIAL_CODES.has(op.expectedReasonCode ?? ""));
  const mustHaveEmptyFilter =
    isGuardDenial ||
    op.action === "export_status" ||
    op.action === "export_download" ||
    op.action === "detail";
  if (
    op.strippedUnsupportedFilterParameter !== undefined &&
    op.strippedUnsupportedFilterParameter !== null &&
    typeof op.strippedUnsupportedFilterParameter !== "boolean"
  ) {
    throw new Error("invalid-operation-expected-filter");
  }
  if (
    op.strippedUnsupportedFilterParameter === true &&
    (mustHaveEmptyFilter ||
      op.expectedOutcome !== "error" ||
      !hasStrippableForbiddenKeyForOperation(op))
  ) {
    throw new Error("invalid-operation-expected-filter");
  }
  if (op.expectedFilter === undefined || op.expectedFilter === null) {
    return undefined;
  }
  const normalized = normalizeFilterObject(op.expectedFilter);
  if (!normalized.valid) {
    throw new Error("invalid-operation-expected-filter");
  }
  if (op.expectedOutcome === "success") {
    if (mustHaveEmptyFilter) {
      for (const [k, v] of Object.entries(normalized.value)) {
        if (v === undefined) continue;
        if (FORBIDDEN_EXPORT_SCOPE_KEYS.has(k) || v !== null) {
          throw new Error("invalid-operation-expected-filter");
        }
      }
      return {};
    }
    if (
      (op.action === "export_preview" || op.action === "export_create") &&
      op.resourceType === "trip_record_export"
    ) {
      try {
        return projectExportScope(normalized.value);
      } catch (err) {
        if (
          err instanceof Error &&
          err.message === "sensitive-field-detected-in-receipt"
        ) {
          throw err;
        }
        throw new Error("invalid-operation-expected-filter");
      }
    }
    if (op.action === "list" && op.resourceType === "trip_record") {
      const filtered = {};
      for (const [k, v] of Object.entries(normalized.value)) {
        if (v === undefined) continue;
        if (FORBIDDEN_TRIP_LIST_KEYS.has(k)) {
          throw new Error("invalid-operation-expected-filter");
        }
        if (TRIP_AUDIT_FILTER_KEYS.has(k)) {
          filtered[k] = v;
        }
      }
      if (!isValidTripRecordListFilter(filtered)) {
        throw new Error("invalid-operation-expected-filter");
      }
      return filtered;
    }
    if (op.action === "list" && op.resourceType === "daily_dispatch_record") {
      const filtered = {};
      for (const [k, v] of Object.entries(normalized.value)) {
        if (v === undefined) continue;
        if (FORBIDDEN_DAILY_DISPATCH_KEYS.has(k)) {
          throw new Error("invalid-operation-expected-filter");
        }
        if (DAILY_DISPATCH_ALLOWED_FILTER_KEYS.has(k)) {
          filtered[k] = v;
        }
      }
      return filtered;
    }
  }
  if (mustHaveEmptyFilter) {
    for (const [, v] of Object.entries(normalized.value)) {
      if (v !== undefined && v !== null) {
        throw new Error("invalid-operation-expected-filter");
      }
    }
    return {};
  }
  const auditableKeys = auditableFilterKeysForResource(op.resourceType);
  if (!auditableKeys) {
    return {};
  }
  if (op.expectedOutcome === "error") {
    if (
      hasExportErrorFilterReasonMismatch(
        op,
        normalized.value,
        op.expectedReasonCode,
        {
          provenUnsupportedParam:
            op.strippedUnsupportedFilterParameter === true,
        },
      )
    ) {
      throw new Error("operation-filter-reason-code-mismatch");
    }
    const forbiddenKeys = forbiddenFilterKeysForOperation(op);
    const provenForbidden =
      hasPresentForbiddenFilterKey(normalized.value, forbiddenKeys) ||
      (op.strippedUnsupportedFilterParameter === true &&
        hasStrippableForbiddenKeyForOperation(op));
    if (
      provenForbidden &&
      op.expectedReasonCode !== "AGENCY_QUERY_PARAMETER_UNSUPPORTED"
    ) {
      throw new Error("operation-filter-reason-code-mismatch");
    }
    if (
      forbiddenKeys &&
      op.expectedReasonCode === "AGENCY_QUERY_PARAMETER_UNSUPPORTED" &&
      !provenForbidden
    ) {
      throw new Error("operation-filter-reason-code-mismatch");
    }
  }
  const out = {};
  for (const [k, v] of Object.entries(normalized.value)) {
    if (v === undefined) continue;
    if (auditableKeys.has(k)) {
      if (typeof v === "string" && stringHasSensitivePattern(v) !== null) {
        throw new Error("sensitive-field-detected-in-receipt");
      }
      if (!isSafeAuditableErrorFilterValue(k, v)) {
        throw new Error("invalid-operation-expected-filter");
      }
      out[k] = v;
    }
  }
  return out;
}

function deriveReceiptOperationLabel(op) {
  const locale =
    typeof op.locale === "string" && ALLOWED_LOCALES.has(op.locale)
      ? op.locale
      : null;
  if (locale && op.action === "export_preview") {
    if (op.role === "viewer" && op.expectedOutcome === "denied") {
      return `viewer:tripExports-forbidden:${locale}`;
    }
    if (
      op.role === "exporter" &&
      op.expectedOutcome === "success" &&
      op.expectedTotalCount === 0
    ) {
      return `exporter:tripExports-empty:${locale}`;
    }
    if (op.role === "exporter" && op.expectedOutcome === "error") {
      return `exporter:tripExports-error:${locale}`;
    }
  }
  if (locale) {
    return `${op.role}:${op.action}:${locale}`;
  }
  if (Number.isSafeInteger(op.pollIndex) && op.pollIndex > 0) {
    return `${op.role}:${op.action}:${op.pollIndex}`;
  }
  if (op.expectedOutcome === "denied" && op.role === "exporter") {
    return `${op.role}:${op.action}_denied`;
  }
  if (op.expectedOutcome === "error") {
    return op.expectedReasonCode === "MULTI_TAXI_EXPORT_IDEMPOTENCY_CONFLICT"
      ? `${op.role}:${op.action}_conflict`
      : `${op.role}:${op.action}_error`;
  }
  return `${op.role}:${op.action}`;
}

function allowedOperationKeysFor(op) {
  const keys = new Set([
    deriveReceiptOperationLabel(op),
    `${op.role}:${op.action}`,
  ]);
  if (Number.isSafeInteger(op.pollIndex) && op.pollIndex > 0) {
    keys.add(`${op.role}:${op.action}:${op.pollIndex}`);
  }
  if (typeof op.locale === "string" && ALLOWED_LOCALES.has(op.locale)) {
    keys.add(`${op.role}:${op.action}:${op.locale}`);
    if (op.action === "export_preview") {
      if (op.role === "viewer" && op.expectedOutcome === "denied") {
        keys.add(`viewer:tripExports-forbidden:${op.locale}`);
      } else if (
        op.role === "exporter" &&
        op.expectedOutcome === "success" &&
        op.expectedTotalCount === 0
      ) {
        keys.add(`exporter:tripExports-empty:${op.locale}`);
      } else if (op.role === "exporter" && op.expectedOutcome === "error") {
        keys.add(`exporter:tripExports-error:${op.locale}`);
      }
    }
  }
  if (op.expectedOutcome === "denied") {
    keys.add(`${op.role}:${op.action}_denied`);
    keys.add(`${op.role}:${op.action}:denied`);
  }
  if (op.expectedOutcome === "error") {
    keys.add(`${op.role}:${op.action}_error`);
    keys.add(`${op.role}:${op.action}:error`);
    keys.add(`${op.role}:${op.action}_conflict`);
  }
  return keys;
}

function projectReceiptOperation(op) {
  if (!isPlainObject(op)) {
    throw new Error("invalid-operation-entry");
  }
  if (typeof op.role !== "string" || !ALLOWED_ROLES.has(op.role)) {
    throw new Error("invalid-operation-role");
  }
  if (typeof op.agencyId !== "string" || !SAFE_ID_RE.test(op.agencyId)) {
    throw new Error("invalid-agency-id");
  }
  if (readDualField(op, "agencyId", "agency_id").conflict) {
    throw new Error("invalid-agency-id");
  }
  if (!AGENCY_ACCESS_LOG_ACTIONS.includes(op.action)) {
    throw new Error("invalid-operation-action");
  }
  if (!AGENCY_ACCESS_LOG_RESOURCE_TYPES.includes(op.resourceType)) {
    throw new Error("invalid-operation-resource-type");
  }
  if (!AGENCY_ACCESS_LOG_OUTCOMES.includes(op.expectedOutcome)) {
    throw new Error("invalid-operation-outcome");
  }
  if (
    op.locale !== undefined &&
    op.locale !== null &&
    (typeof op.locale !== "string" || !ALLOWED_LOCALES.has(op.locale))
  ) {
    throw new Error("invalid-operation-locale");
  }
  if (
    op.pollIndex !== undefined &&
    op.pollIndex !== null &&
    (!Number.isSafeInteger(op.pollIndex) ||
      op.pollIndex < 1 ||
      op.pollIndex > 1000)
  ) {
    throw new Error("invalid-operation-poll-index");
  }
  if (op.expectedReasonCode !== undefined && op.expectedReasonCode !== null) {
    if (
      typeof op.expectedReasonCode !== "string" ||
      !SAFE_REASON_CODE_RE.test(op.expectedReasonCode)
    ) {
      throw new Error("invalid-error-code");
    }
    if (op.expectedOutcome === "success") {
      throw new Error("invalid-operation-reason-code");
    }
    if (!FAILURE_REASON_CONTRACTS[op.expectedReasonCode]) {
      throw new Error("unsupported-operation-reason-code");
    }
  }
  if (op.expectedResourceId !== undefined && op.expectedResourceId !== null) {
    if (
      typeof op.expectedResourceId !== "string" ||
      !SAFE_TOKEN_ID_RE.test(op.expectedResourceId)
    ) {
      throw new Error("invalid-operation-expected-resource-id");
    }
  }
  if (op.expectedRowCount !== undefined && op.expectedRowCount !== null) {
    if (!Number.isSafeInteger(op.expectedRowCount) || op.expectedRowCount < 0) {
      throw new Error("invalid-operation-expected-counts");
    }
  }
  if (op.expectedTotalCount !== undefined && op.expectedTotalCount !== null) {
    if (
      !Number.isSafeInteger(op.expectedTotalCount) ||
      op.expectedTotalCount < 0
    ) {
      throw new Error("invalid-operation-expected-counts");
    }
  }
  if (op.httpStatus !== undefined && op.httpStatus !== null) {
    if (
      !Number.isSafeInteger(op.httpStatus) ||
      op.httpStatus < 100 ||
      op.httpStatus > 599
    ) {
      throw new Error("invalid-operation-http-status");
    }
  }
  if (op.requestIdProvenance !== undefined && op.requestIdProvenance !== null) {
    if (
      typeof op.requestIdProvenance !== "string" ||
      !ALL_REQUEST_ID_PROVENANCES.has(op.requestIdProvenance)
    ) {
      throw new Error("invalid-operation-request-id-provenance");
    }
  }
  if (
    readDualField(op, "requestIdProvenance", "request_id_provenance").conflict
  ) {
    throw new Error("invalid-operation-request-id-provenance");
  }
  if (op.observedAt !== undefined && op.observedAt !== null) {
    if (parseIsoMs(op.observedAt) === null) {
      throw new Error("invalid-observed-at");
    }
  }
  if (readDualField(op, "observedAt", "observed_at").conflict) {
    throw new Error("invalid-observed-at");
  }
  if (readDualField(op, "expectedOutcome", "expected_outcome").conflict) {
    throw new Error("invalid-operation-outcome");
  }
  if (readDualField(op, "httpStatus", "http_status").conflict) {
    throw new Error("invalid-operation-http-status");
  }
  if (
    readDualField(op, "expectedManifestHash", "expected_manifest_hash").conflict
  ) {
    throw new Error("invalid-manifest-hash");
  }
  if (readDualField(op, "resourceType", "resource_type").conflict) {
    throw new Error("invalid-operation-resource-type");
  }
  if (
    readDualField(op, "expectedReasonCode", "expected_reason_code").conflict
  ) {
    throw new Error("invalid-error-code");
  }
  if (
    readDualField(op, "expectedResourceId", "expected_resource_id").conflict
  ) {
    throw new Error("invalid-operation-expected-resource-id");
  }
  if (readDualField(op, "expectedRowCount", "expected_row_count").conflict) {
    throw new Error("invalid-operation-expected-counts");
  }
  if (
    readDualField(op, "expectedTotalCount", "expected_total_count").conflict
  ) {
    throw new Error("invalid-operation-expected-counts");
  }
  if (readDualField(op, "idempotentReplay", "idempotent_replay").conflict) {
    throw new Error("invalid-operation-idempotent-replay");
  }
  if (readDualField(op, "expectedFilter", "expected_filter").conflict) {
    throw new Error("invalid-operation-expected-filter");
  }
  if (
    op.denialLayer !== undefined &&
    op.denialLayer !== null &&
    (typeof op.denialLayer !== "string" ||
      !ALLOWED_DENIAL_LAYERS.has(op.denialLayer))
  ) {
    throw new Error("invalid-denial-layer");
  }
  if (
    op.expectedManifestHash !== undefined &&
    op.expectedManifestHash !== null &&
    (typeof op.expectedManifestHash !== "string" ||
      !SHA256_RE.test(op.expectedManifestHash))
  ) {
    throw new Error("invalid-manifest-hash");
  }
  if (
    op.operationKey !== undefined &&
    op.operationKey !== null &&
    (typeof op.operationKey !== "string" ||
      !allowedOperationKeysFor(op).has(op.operationKey))
  ) {
    throw new Error("invalid-operation-key");
  }
  if (op.idempotentReplay !== undefined && op.idempotentReplay !== null) {
    if (
      op.action !== "export_create" ||
      op.expectedOutcome !== "success" ||
      typeof op.idempotentReplay !== "boolean"
    ) {
      throw new Error("invalid-operation-idempotent-replay");
    }
  }
  const resolveProjectedOperationSha = (camelKey, snakeKey, invalidCode) => {
    const hasCamel = Object.prototype.hasOwnProperty.call(op, camelKey);
    const hasSnake = Object.prototype.hasOwnProperty.call(op, snakeKey);
    if (hasCamel && hasSnake && op[camelKey] !== op[snakeKey]) {
      throw new Error(invalidCode);
    }
    const rawVal = hasCamel
      ? op[camelKey]
      : hasSnake
        ? op[snakeKey]
        : undefined;
    if (rawVal !== undefined) {
      if (typeof rawVal !== "string" || !SHA40_RE.test(rawVal)) {
        throw new Error(invalidCode);
      }
      return rawVal;
    }
    return undefined;
  };
  const projectedRuntimeSha = resolveProjectedOperationSha(
    "runtimeSha",
    "runtime_sha",
    "invalid-operation-runtime-sha",
  );
  const projectedDefinitionSha = resolveProjectedOperationSha(
    "definitionSha",
    "definition_sha",
    "invalid-operation-definition-sha",
  );
  let projectedRequestId = null;
  if (
    Object.prototype.hasOwnProperty.call(op, "request_id") &&
    op.request_id !== op.requestId
  ) {
    throw new Error("invalid-operation-request-id");
  }
  if (op.requestId !== undefined && op.requestId !== null) {
    if (
      typeof op.requestId !== "string" ||
      op.requestId.trim() !== op.requestId ||
      op.requestId.length === 0 ||
      op.requestId.length > 100 ||
      !SAFE_TOKEN_ID_RE.test(op.requestId)
    ) {
      throw new Error("invalid-operation-request-id");
    }
    projectedRequestId = op.requestId;
  }
  const rawFilterNorm =
    op.expectedFilter !== undefined && op.expectedFilter !== null
      ? normalizeFilterObject(op.expectedFilter)
      : null;
  const preserveStrippedUnsupportedProof =
    op.expectedOutcome === "error" &&
    op.expectedReasonCode === "AGENCY_QUERY_PARAMETER_UNSUPPORTED" &&
    ((rawFilterNorm?.valid &&
      hasPresentStrippableForbiddenFilterKey(rawFilterNorm.value, op)) ||
      (op.strippedUnsupportedFilterParameter === true &&
        hasStrippableForbiddenKeyForOperation(op)));
  const projectedExpectedFilter = projectOperationExpectedFilter(op);
  const projected = {
    operationKey: deriveReceiptOperationLabel(op),
    role: op.role,
    agencyId: op.agencyId,
    action: op.action,
    resourceType: op.resourceType,
    expectedOutcome: op.expectedOutcome,
    ...(projectedRuntimeSha !== undefined
      ? { runtimeSha: projectedRuntimeSha }
      : {}),
    ...(projectedDefinitionSha !== undefined
      ? { definitionSha: projectedDefinitionSha }
      : {}),
    ...(op.action === "export_create" &&
    op.expectedOutcome === "success" &&
    typeof op.idempotentReplay === "boolean"
      ? { idempotentReplay: op.idempotentReplay }
      : {}),
    ...(op.expectedReasonCode !== undefined
      ? { expectedReasonCode: readOptionalString(op.expectedReasonCode) }
      : {}),
    ...(op.denialLayer !== undefined && op.denialLayer !== null
      ? { denialLayer: op.denialLayer }
      : {}),
    expectedResourceId: op.expectedResourceId ?? null,
    ...(projectedExpectedFilter !== undefined
      ? { expectedFilter: projectedExpectedFilter }
      : {}),
    ...(preserveStrippedUnsupportedProof
      ? { strippedUnsupportedFilterParameter: true }
      : {}),
    ...(Number.isSafeInteger(op.expectedRowCount) ||
    op.expectedRowCount === null
      ? { expectedRowCount: op.expectedRowCount }
      : {}),
    ...(Number.isSafeInteger(op.expectedTotalCount) ||
    op.expectedTotalCount === null
      ? { expectedTotalCount: op.expectedTotalCount }
      : {}),
    ...(typeof op.expectedManifestHash === "string" ||
    op.expectedManifestHash === null
      ? { expectedManifestHash: op.expectedManifestHash }
      : {}),
    ...(Number.isSafeInteger(op.httpStatus)
      ? { httpStatus: op.httpStatus }
      : {}),
    requestId: projectedRequestId,
    ...(typeof op.requestIdProvenance === "string" &&
    ALL_REQUEST_ID_PROVENANCES.has(op.requestIdProvenance)
      ? { requestIdProvenance: op.requestIdProvenance }
      : {}),
    ...(parseIsoMs(op.observedAt) !== null
      ? { observedAt: op.observedAt }
      : {}),
    ...(typeof op.locale === "string" && ALLOWED_LOCALES.has(op.locale)
      ? { locale: op.locale }
      : {}),
    ...(Number.isSafeInteger(op.pollIndex) && op.pollIndex > 0
      ? { pollIndex: op.pollIndex }
      : {}),
  };
  return projected;
}

export function classifyViewerRefusalErrorCode(errorCode, options = {}) {
  const normalized = readOptionalString(errorCode);
  if (normalized == null) {
    return {
      status: "pending",
      reason: "viewer-refusal-error-code-missing",
      projectedErrorCode: null,
    };
  }
  if (BFF_PROXY_ERROR_CODES.has(normalized)) {
    return {
      status: "fail",
      reason: "bff-proxy-denial-not-api-scope-refusal",
      projectedErrorCode: normalized,
    };
  }
  const isFlatProxyEnvelope =
    options?.errorEnvelopeFormat === "flat-proxy-error-string" ||
    (options?.errorEnvelopeFormat == null &&
      typeof options?.envelope?.error === "string");
  if (isFlatProxyEnvelope) {
    const isKnownCode =
      GUARD_DENIAL_CODES.has(normalized) ||
      Object.prototype.hasOwnProperty.call(
        FAILURE_REASON_CONTRACTS,
        normalized,
      );
    return {
      status: "fail",
      reason: isKnownCode
        ? "bff-proxy-denial-not-api-scope-refusal"
        : "unexpected-viewer-refusal-error-code",
      projectedErrorCode: null,
    };
  }
  if (GUARD_DENIAL_CODES.has(normalized)) {
    return {
      status: "verified",
      reason: null,
      projectedErrorCode: normalized,
    };
  }
  const isKnownContractCode = Object.prototype.hasOwnProperty.call(
    FAILURE_REASON_CONTRACTS,
    normalized,
  );
  return {
    status: "fail",
    reason: "unexpected-viewer-refusal-error-code",
    projectedErrorCode: isKnownContractCode ? normalized : null,
  };
}

function validateReceiptRequestIdInfo(reqInfo) {
  if (
    !isPlainObject(reqInfo) ||
    typeof reqInfo.provenance !== "string" ||
    !ALL_REQUEST_ID_PROVENANCES.has(reqInfo.provenance)
  ) {
    throw new Error("invalid-request-id-provenance");
  }
  const rawReqId = reqInfo.requestId;
  if (rawReqId !== undefined && rawReqId !== null) {
    if (
      typeof rawReqId !== "string" ||
      rawReqId.trim() !== rawReqId ||
      rawReqId.length === 0 ||
      rawReqId.length > 100 ||
      !SAFE_TOKEN_ID_RE.test(rawReqId)
    ) {
      throw new Error("invalid-request-id");
    }
  }
  const requestId = rawReqId ?? null;
  if (
    requestId !== null &&
    (UNAVAILABLE_REQUEST_ID_PROVENANCES.has(reqInfo.provenance) ||
      INVALID_REQUEST_ID_PROVENANCES.has(reqInfo.provenance))
  ) {
    throw new Error("operation-request-id-provenance-contradiction");
  }
  if (
    requestId === null &&
    reqInfo.provenance === CONFIRMED_REQUEST_ID_PROVENANCE
  ) {
    throw new Error("operation-request-id-provenance-contradiction");
  }
  return { requestId, provenance: reqInfo.provenance };
}

export function buildViewerExportRefusalReceipt(input = {}) {
  if (!isPlainObject(input)) {
    throw new Error("observed-viewer-refusal-required");
  }
  assertNoSensitiveReceiptFields(input);
  if (
    Object.prototype.hasOwnProperty.call(input, "persistenceResult") &&
    input.persistenceResult !== undefined
  ) {
    throw new Error("viewer-refusal-persistence-override-not-allowed");
  }
  const { agencyId, scope = {}, preview, create } = input;
  if (typeof agencyId !== "string" || !SAFE_ID_RE.test(agencyId)) {
    throw new Error("invalid-agency-id");
  }
  if (!isPlainObject(preview) || !isPlainObject(create)) {
    throw new Error("observed-viewer-refusal-required");
  }
  const hasUnexpectedErrorData = (entry) =>
    (entry.data !== undefined && entry.data !== null) ||
    (isPlainObject(entry.envelope) && entry.envelope.data !== undefined);
  if (hasUnexpectedErrorData(preview) || hasUnexpectedErrorData(create)) {
    throw new Error("api-error-envelope-unexpected-data");
  }
  const sanitizedScope = projectExportScope(scope);
  const previewReqId = validateReceiptRequestIdInfo(preview.requestIdInfo);
  const createReqId = validateReceiptRequestIdInfo(create.requestIdInfo);

  const previewStatus = preview.status;
  const createStatus = create.status;
  if (
    !Number.isSafeInteger(previewStatus) ||
    previewStatus < 100 ||
    previewStatus > 599 ||
    !Number.isSafeInteger(createStatus) ||
    createStatus < 100 ||
    createStatus > 599
  ) {
    throw new Error("invalid-http-status");
  }

  const rawPreviewErrorCode = readOptionalString(preview.errorCode);
  const rawCreateErrorCode = readOptionalString(create.errorCode);
  if (
    (rawPreviewErrorCode !== null &&
      !SAFE_REASON_CODE_RE.test(rawPreviewErrorCode)) ||
    (rawCreateErrorCode !== null &&
      !SAFE_REASON_CODE_RE.test(rawCreateErrorCode))
  ) {
    throw new Error("invalid-error-code");
  }

  if (
    parseIsoMs(preview.observedAt) === null ||
    parseIsoMs(create.observedAt) === null
  ) {
    throw new Error("invalid-observed-at");
  }
  const previewObservedAt = preview.observedAt;
  const createObservedAt = create.observedAt;

  const previewVerdict = classifyViewerRefusalErrorCode(rawPreviewErrorCode, {
    errorEnvelopeFormat: preview.errorEnvelopeFormat,
    envelope: preview.envelope,
  });
  const createVerdict = classifyViewerRefusalErrorCode(rawCreateErrorCode, {
    errorEnvelopeFormat: create.errorEnvelopeFormat,
    envelope: create.envelope,
  });
  const bffProxyDenial =
    previewVerdict.reason === "bff-proxy-denial-not-api-scope-refusal" ||
    createVerdict.reason === "bff-proxy-denial-not-api-scope-refusal";
  const unexpectedCode =
    previewVerdict.reason === "unexpected-viewer-refusal-error-code" ||
    createVerdict.reason === "unexpected-viewer-refusal-error-code";
  const non403Status = previewStatus !== 403 || createStatus !== 403;
  const missingCode =
    previewVerdict.status === "pending" || createVerdict.status === "pending";

  const observedRefusalStatus =
    bffProxyDenial || non403Status || unexpectedCode
      ? "fail"
      : missingCode
        ? "pending"
        : "verified";
  const observedRefusalReason = bffProxyDenial
    ? "bff-proxy-denial-not-api-scope-refusal"
    : non403Status
      ? "viewer-refusal-http-status-not-403"
      : unexpectedCode
        ? "unexpected-viewer-refusal-error-code"
        : missingCode
          ? "viewer-refusal-error-code-missing"
          : null;

  const previewErrorCode = previewVerdict.projectedErrorCode;
  const createErrorCode = createVerdict.projectedErrorCode;

  const persistenceVerification = {
    status: "pending",
    authoritativeNoJobCreatedVerified: false,
    reason: "authoritative-export-job-persistence-readback-unavailable",
    missingEvidence: ["authoritative-export-job-store-readback"],
  };

  const operations = [
    {
      operationKey: "viewer:export_preview",
      role: "viewer",
      agencyId,
      action: "export_preview",
      resourceType: "trip_record_export",
      expectedOutcome: "denied",
      expectedReasonCode: previewErrorCode,
      denialLayer:
        previewErrorCode && GUARD_DENIAL_CODES.has(previewErrorCode)
          ? "guard"
          : undefined,
      expectedResourceId: null,
      expectedFilter: {},
      expectedRowCount: null,
      expectedTotalCount: null,
      expectedManifestHash: null,
      httpStatus: previewStatus,
      requestId: previewReqId.requestId ?? null,
      requestIdProvenance: previewReqId.provenance,
      observedAt: previewObservedAt,
    },
    {
      operationKey: "viewer:export_create",
      role: "viewer",
      agencyId,
      action: "export_create",
      resourceType: "trip_record_export",
      expectedOutcome: "denied",
      expectedReasonCode: createErrorCode,
      denialLayer:
        createErrorCode && GUARD_DENIAL_CODES.has(createErrorCode)
          ? "guard"
          : undefined,
      expectedResourceId: null,
      expectedFilter: {},
      expectedRowCount: null,
      expectedTotalCount: null,
      expectedManifestHash: null,
      httpStatus: createStatus,
      requestId: createReqId.requestId ?? null,
      requestIdProvenance: createReqId.provenance,
      observedAt: createObservedAt,
    },
  ];

  const status = observedRefusalStatus === "fail" ? "fail" : "pending";
  const topReason = observedRefusalReason ?? persistenceVerification.reason;

  const receipt = {
    status,
    ...(topReason ? { reason: topReason } : {}),
    role: "viewer",
    agencyId,
    scope: sanitizedScope,
    previewStatus,
    createStatus,
    observedRefusal: {
      status: observedRefusalStatus,
      ...(observedRefusalReason ? { reason: observedRefusalReason } : {}),
      preview: {
        action: "export_preview",
        resourceType: "trip_record_export",
        httpStatus: previewStatus,
        expectedOutcome: "denied",
        errorCode: previewErrorCode,
        observedAt: previewObservedAt,
        requestId: previewReqId.requestId ?? null,
        requestIdProvenance: previewReqId.provenance,
        forbiddenAlertVerified: preview.forbiddenAlertVerified === true,
      },
      create: {
        action: "export_create",
        resourceType: "trip_record_export",
        httpStatus: createStatus,
        expectedOutcome: "denied",
        errorCode: createErrorCode,
        observedAt: createObservedAt,
        requestId: createReqId.requestId ?? null,
        requestIdProvenance: createReqId.provenance,
        uiJobIdDisplayed:
          typeof create.uiJobIdDisplayed === "boolean"
            ? create.uiJobIdDisplayed
            : null,
      },
    },
    persistenceVerification,
    operations,
  };
  assertNoSensitiveReceiptFields(receipt);
  return receipt;
}

export function buildExporterExportReceipt({
  agencyId,
  jobId,
  recordCount = 1,
  scope = {},
  createStatus,
  idempotentReplay,
  csvFacts = {},
  operations = [],
}) {
  if (typeof agencyId !== "string" || !SAFE_ID_RE.test(agencyId)) {
    throw new Error("invalid-agency-id");
  }
  if (typeof jobId !== "string" || !SAFE_TOKEN_ID_RE.test(jobId)) {
    throw new Error("invalid-job-id");
  }
  if (!Number.isSafeInteger(recordCount) || recordCount < 0) {
    throw new Error("invalid-record-count");
  }
  if (
    createStatus !== undefined &&
    (typeof createStatus !== "string" ||
      !["pending", "running", "completed", "failed"].includes(createStatus))
  ) {
    throw new Error("invalid-export-create-status");
  }
  if (idempotentReplay !== undefined && typeof idempotentReplay !== "boolean") {
    throw new Error("invalid-export-create-idempotent-replay");
  }
  if (!Array.isArray(operations)) {
    throw new Error("invalid-operations-list");
  }
  assertNoSensitiveReceiptFields({
    agencyId,
    jobId,
    scope,
    createStatus,
    idempotentReplay,
    csvFacts,
    operations: operations.map(stripStrippableErrorFilterForPrecheck),
  });
  const safeCsvFacts = {};
  if (isPlainObject(csvFacts)) {
    if (Number.isSafeInteger(csvFacts.csvBytes) && csvFacts.csvBytes >= 0) {
      safeCsvFacts.csvBytes = csvFacts.csvBytes;
    }
    if (
      typeof csvFacts.csvSha256 === "string" &&
      SHA256_RE.test(csvFacts.csvSha256)
    ) {
      safeCsvFacts.csvSha256 = csvFacts.csvSha256;
    }
    if (
      typeof csvFacts.manifestHash === "string" &&
      SHA256_RE.test(csvFacts.manifestHash)
    ) {
      safeCsvFacts.manifestHash = csvFacts.manifestHash;
    }
    if (Number.isSafeInteger(csvFacts.csvRows) && csvFacts.csvRows >= 0) {
      safeCsvFacts.csvRows = csvFacts.csvRows;
    }
    if (
      Array.isArray(csvFacts.verifiedColumns) &&
      csvFacts.verifiedColumns.every(
        (col) => typeof col === "string" && SAFE_ID_RE.test(col),
      )
    ) {
      safeCsvFacts.verifiedColumns = [...csvFacts.verifiedColumns];
    }
  }
  const receipt = {
    role: "exporter",
    agencyId,
    jobId,
    recordCount,
    scope: projectExportScope(scope),
    ...(createStatus !== undefined ? { createStatus } : {}),
    ...(idempotentReplay !== undefined ? { idempotentReplay } : {}),
    ...safeCsvFacts,
    operations: operations.map(projectReceiptOperation),
  };
  assertNoSensitiveReceiptFields(receipt);
  return receipt;
}

function readDualField(raw, camelKey, snakeKey) {
  const hasCamel = Object.prototype.hasOwnProperty.call(raw, camelKey);
  const hasSnake = Object.prototype.hasOwnProperty.call(raw, snakeKey);
  if (hasCamel && hasSnake) {
    if (JSON.stringify(raw[camelKey]) !== JSON.stringify(raw[snakeKey])) {
      return { conflict: true, present: true, value: undefined };
    }
    return { conflict: false, present: true, value: raw[camelKey] };
  }
  if (hasCamel) {
    return { conflict: false, present: true, value: raw[camelKey] };
  }
  if (hasSnake) {
    return { conflict: false, present: true, value: raw[snakeKey] };
  }
  return {
    conflict: false,
    present: false,
    value: undefined,
  };
}

export function normalizeAccessLogRecord(raw) {
  if (!isPlainObject(raw)) {
    return { valid: false, reason: "invalid-access-log-contract" };
  }
  const fields = {};
  const specs = [
    ["accessId", "access_id", true],
    ["occurredAt", "occurred_at", true],
    ["agencyId", "agency_id", true],
    ["principalId", "principal_id", true],
    ["membershipId", "membership_id", true],
    ["sessionId", "session_id", false],
    ["action", "action", true],
    ["resourceType", "resource_type", true],
    ["routeKey", "route_key", true],
    ["resourceId", "resource_id", false],
    ["filter", "filter", true],
    ["rowCount", "row_count", false],
    ["totalCount", "total_count", false],
    ["outcome", "outcome", true],
    ["reasonCode", "reason_code", false],
    ["exportManifestHash", "export_manifest_hash", false],
    ["requestId", "request_id", false],
    ["sourceIpPrefix", "source_ip_prefix", false],
    ["userAgentHash", "user_agent_hash", false],
  ];

  for (const [camel, snake] of specs) {
    const res = readDualField(raw, camel, snake);
    if (res.conflict || !res.present || res.value === undefined) {
      return { valid: false, reason: "invalid-access-log-contract" };
    }
    fields[camel] = res.value;
  }

  for (const strKey of [
    "accessId",
    "agencyId",
    "principalId",
    "membershipId",
    "routeKey",
  ]) {
    if (!readOptionalString(fields[strKey])) {
      return { valid: false, reason: "invalid-access-log-contract" };
    }
  }
  if (
    !SAFE_TOKEN_ID_RE.test(fields.accessId) ||
    fields.accessId.length > 120 ||
    !SAFE_ID_RE.test(fields.agencyId) ||
    !SAFE_ROUTE_KEY_RE.test(fields.routeKey)
  ) {
    return { valid: false, reason: "invalid-access-log-contract" };
  }
  if (parseIsoMs(fields.occurredAt) === null) {
    return { valid: false, reason: "invalid-access-log-contract" };
  }
  if (!AGENCY_ACCESS_LOG_ACTIONS.includes(fields.action)) {
    return { valid: false, reason: "invalid-access-log-contract" };
  }
  if (!AGENCY_ACCESS_LOG_RESOURCE_TYPES.includes(fields.resourceType)) {
    return { valid: false, reason: "invalid-access-log-contract" };
  }
  if (!AGENCY_ACCESS_LOG_OUTCOMES.includes(fields.outcome)) {
    return { valid: false, reason: "invalid-access-log-contract" };
  }
  for (const optStrKey of [
    "sessionId",
    "resourceId",
    "reasonCode",
    "exportManifestHash",
    "requestId",
    "sourceIpPrefix",
    "userAgentHash",
  ]) {
    if (fields[optStrKey] !== null && typeof fields[optStrKey] !== "string") {
      return { valid: false, reason: "invalid-access-log-contract" };
    }
    if (typeof fields[optStrKey] === "string") {
      if (optStrKey === "userAgentHash") {
        if (!USER_AGENT_HASH_RE.test(fields.userAgentHash)) {
          return { valid: false, reason: "invalid-user-agent-hash" };
        }
      } else if (optStrKey === "sourceIpPrefix") {
        if (
          hasUnmaskedIpv4(fields.sourceIpPrefix) ||
          hasUnmaskedIpv6(fields.sourceIpPrefix)
        ) {
          return {
            valid: false,
            reason: "sensitive-field-detected-in-receipt",
          };
        }
        if (!isValidSourceIpPrefix(fields.sourceIpPrefix)) {
          return { valid: false, reason: "invalid-source-ip-prefix" };
        }
      } else if (
        optStrKey === "resourceId" ||
        optStrKey === "exportManifestHash" ||
        optStrKey === "reasonCode" ||
        optStrKey === "requestId" ||
        optStrKey === "sessionId"
      ) {
        // These are compared byte-for-byte against the repository's own
        // readback: resourceId/exportManifestHash anchor the record/job
        // identity and the exported bytes' manifest hash, while
        // requestId/sessionId/reasonCode are the relational keys used to
        // correlate a record to an operation. Trimming whitespace or
        // folding an empty string into null would let a corrupted or
        // truncated readback silently pass as a legitimate, differently
        // shaped, or omitted value instead of being rejected as malformed
        // below. Keep the raw string exactly as read back.
      } else {
        fields[optStrKey] = readOptionalString(fields[optStrKey]);
      }
    }
  }
  if (
    fields.reasonCode !== null &&
    !SAFE_REASON_CODE_RE.test(fields.reasonCode)
  ) {
    return { valid: false, reason: "invalid-access-log-contract" };
  }
  if (fields.resourceId !== null && !SAFE_TOKEN_ID_RE.test(fields.resourceId)) {
    return { valid: false, reason: "invalid-access-log-contract" };
  }
  if (
    fields.exportManifestHash !== null &&
    !SHA256_RE.test(fields.exportManifestHash)
  ) {
    return { valid: false, reason: "invalid-access-log-contract" };
  }
  if (
    fields.requestId !== null &&
    (fields.requestId.length > 100 || !SAFE_TOKEN_ID_RE.test(fields.requestId))
  ) {
    return { valid: false, reason: "invalid-access-log-contract" };
  }
  if (
    fields.sessionId !== null &&
    (fields.sessionId.length > 200 || !SAFE_TOKEN_ID_RE.test(fields.sessionId))
  ) {
    return { valid: false, reason: "invalid-access-log-contract" };
  }
  for (const numKey of ["rowCount", "totalCount"]) {
    if (
      fields[numKey] !== null &&
      (!Number.isSafeInteger(fields[numKey]) || fields[numKey] < 0)
    ) {
      return { valid: false, reason: "invalid-access-log-contract" };
    }
  }
  if (!isPlainObject(fields.filter)) {
    return { valid: false, reason: "invalid-access-log-contract" };
  }
  const normalizedFilter = {};
  for (const [fk, fv] of Object.entries(fields.filter)) {
    if (
      fv !== null &&
      typeof fv !== "string" &&
      (typeof fv !== "number" || !Number.isFinite(fv)) &&
      typeof fv !== "boolean"
    ) {
      return { valid: false, reason: "invalid-access-log-contract" };
    }
    const camelFk = snakeToCamel(fk);
    if (
      Object.prototype.hasOwnProperty.call(normalizedFilter, camelFk) &&
      normalizedFilter[camelFk] !== fv
    ) {
      return { valid: false, reason: "invalid-access-log-contract" };
    }
    normalizedFilter[camelFk] = fv;
  }
  fields.filter = normalizedFilter;
  if (findSensitiveReceiptLeaks(fields).length > 0) {
    return { valid: false, reason: "sensitive-field-detected-in-receipt" };
  }
  return { valid: true, record: fields };
}

function checkVersionPair(
  container,
  expectedRuntimeSha,
  expectedDefinitionSha,
  prefix,
  { requireRuntimeSha = false } = {},
) {
  const runtimeRes = readDualField(container, "runtimeSha", "runtime_sha");
  if (runtimeRes.conflict) {
    return `${prefix}-runtime-sha-mismatch`;
  }
  if (
    requireRuntimeSha ||
    (runtimeRes.present && runtimeRes.value !== undefined)
  ) {
    if (
      typeof runtimeRes.value !== "string" ||
      runtimeRes.value !== expectedRuntimeSha
    ) {
      return `${prefix}-runtime-sha-mismatch`;
    }
  }
  const defRes = readDualField(container, "definitionSha", "definition_sha");
  if (defRes.conflict) {
    return `${prefix}-definition-sha-mismatch`;
  }
  if (defRes.present && defRes.value !== undefined) {
    if (typeof defRes.value !== "string" || !SHA40_RE.test(defRes.value)) {
      return `${prefix}-definition-sha-mismatch`;
    }
    if (expectedDefinitionSha && defRes.value !== expectedDefinitionSha) {
      return `${prefix}-definition-sha-mismatch`;
    }
  }
  return null;
}

function readValidatedDefinitionSha(container) {
  if (!isPlainObject(container)) return null;
  const defRes = readDualField(container, "definitionSha", "definition_sha");
  if (
    !defRes.conflict &&
    defRes.present &&
    typeof defRes.value === "string" &&
    SHA40_RE.test(defRes.value)
  ) {
    return defRes.value;
  }
  return null;
}

const WINDOW_START_KEYS = ["startedAt", "started_at", "from"];
const WINDOW_END_KEYS = ["finishedAt", "finished_at", "to"];
const ALLOWED_WINDOW_KEYS = new Set([...WINDOW_START_KEYS, ...WINDOW_END_KEYS]);

function parseWindowBounds(win) {
  if (!isPlainObject(win)) return { valid: false, reason: "invalid" };
  for (const [key, value] of Object.entries(win)) {
    if (value !== undefined && !ALLOWED_WINDOW_KEYS.has(key)) {
      return { valid: false, reason: "invalid" };
    }
  }
  const startTimes = [];
  for (const key of WINDOW_START_KEYS) {
    if (win[key] === undefined) continue;
    const ms = parseIsoMs(win[key]);
    if (ms === null) return { valid: false, reason: "invalid" };
    startTimes.push(ms);
  }
  const endTimes = [];
  for (const key of WINDOW_END_KEYS) {
    if (win[key] === undefined) continue;
    const ms = parseIsoMs(win[key]);
    if (ms === null) return { valid: false, reason: "invalid" };
    endTimes.push(ms);
  }
  if (startTimes.length === 0 || endTimes.length === 0) {
    return { valid: false, reason: "invalid" };
  }
  const startMs = startTimes[0];
  if (startTimes.some((ms) => ms !== startMs)) {
    return { valid: false, reason: "conflict" };
  }
  const endMs = endTimes[0];
  if (endTimes.some((ms) => ms !== endMs)) {
    return { valid: false, reason: "conflict" };
  }
  if (startMs > endMs) {
    return { valid: false, reason: "invalid" };
  }
  return { valid: true, startMs, endMs };
}

function inspectRoleBinding(roleName, binding, expectedAgencyId) {
  if (binding == null) {
    return { state: "missing", reason: "role-binding-missing", binding: null };
  }
  if (!isPlainObject(binding)) {
    return {
      state: "invalid",
      reason: `invalid-${roleName}-role-binding`,
      binding: null,
    };
  }
  if (
    binding.role !== undefined &&
    binding.role !== null &&
    binding.role !== roleName
  ) {
    return {
      state: "invalid",
      reason: `invalid-${roleName}-role-binding`,
      binding: null,
    };
  }
  // Resolve every identity field through its dual-key alias up front,
  // rather than reading the camelCase property directly: a binding
  // mutated to carry only a snake_case alias (e.g. deleting sessionId and
  // setting session_id directly, bypassing extractDeidentifiedRoleBinding)
  // must still be seen, not silently read as absent just because the
  // camelCase key is missing.
  const agencyIdRes = readDualField(binding, "agencyId", "agency_id");
  const membershipIdRes = readDualField(
    binding,
    "membershipId",
    "membership_id",
  );
  const sessionIdRes = readDualField(binding, "sessionId", "session_id");
  const principalIdResolved = resolveConflictFreeAlias(binding, [
    "principal_id",
    "principalId",
    "actor_id",
    "actorId",
  ]);
  if (
    agencyIdRes.conflict ||
    membershipIdRes.conflict ||
    sessionIdRes.conflict ||
    principalIdResolved.conflict
  ) {
    return {
      state: "invalid",
      reason: `invalid-${roleName}-role-binding`,
      binding: null,
    };
  }
  const resolvedAgencyId = agencyIdRes.value;
  const resolvedMembershipId = membershipIdRes.value;
  const resolvedSessionId = sessionIdRes.value;
  const resolvedPrincipalId = principalIdResolved.value;

  if (resolvedAgencyId !== undefined && resolvedAgencyId !== null) {
    if (
      typeof resolvedAgencyId !== "string" ||
      !SAFE_ID_RE.test(resolvedAgencyId) ||
      resolvedAgencyId !== expectedAgencyId
    ) {
      return {
        state: "invalid",
        reason: `${roleName}-agency-binding-mismatch`,
        binding: null,
      };
    }
  }
  for (const idValue of [
    resolvedPrincipalId,
    resolvedMembershipId,
    resolvedSessionId,
  ]) {
    if (
      idValue !== undefined &&
      idValue !== null &&
      !readOptionalString(idValue)
    ) {
      return {
        state: "invalid",
        reason: `invalid-${roleName}-role-binding`,
        binding: null,
      };
    }
  }
  if (binding.roles !== undefined && binding.roles !== null) {
    if (
      !Array.isArray(binding.roles) ||
      !binding.roles.every(
        (entry) =>
          typeof entry === "string" && /^agency_[a-z0-9_]+$/.test(entry),
      )
    ) {
      return {
        state: "invalid",
        reason: `invalid-${roleName}-role-binding`,
        binding: null,
      };
    }
    if (roleName === "viewer") {
      if (
        !binding.roles.includes("agency_viewer") ||
        binding.roles.includes("agency_exporter")
      ) {
        return {
          state: "invalid",
          reason: "invalid-viewer-role-binding",
          binding: null,
        };
      }
    } else if (!binding.roles.includes("agency_exporter")) {
      return {
        state: "invalid",
        reason: "invalid-exporter-role-binding",
        binding: null,
      };
    }
  }

  const principalId = readOptionalString(resolvedPrincipalId);
  const membershipId = readOptionalString(resolvedMembershipId);
  const sessionId = readOptionalString(resolvedSessionId);
  const hasAgency = resolvedAgencyId === expectedAgencyId;
  const hasRoles = Array.isArray(binding.roles);
  if (!hasAgency || !principalId || !membershipId || !hasRoles) {
    return {
      state: "incomplete",
      reason: "role-binding-incomplete",
      binding: {
        role: roleName,
        agencyId: hasAgency ? expectedAgencyId : null,
        principalId,
        membershipId,
        sessionId,
        roles: hasRoles ? binding.roles : null,
      },
    };
  }
  return {
    state: "valid",
    reason: null,
    binding: {
      role: roleName,
      agencyId: expectedAgencyId,
      principalId,
      membershipId,
      sessionId,
      roles: binding.roles,
    },
  };
}

function validateOperationExpectations(
  op,
  {
    expectedRuntimeSha,
    expectedDefinitionSha,
    expectedAgencyId,
    startMs,
    endMs,
    skewMs,
  },
) {
  if (!isPlainObject(op)) return "invalid-operation-entry";
  const opVersionErr = checkVersionPair(
    op,
    expectedRuntimeSha,
    expectedDefinitionSha,
    "operation",
  );
  if (opVersionErr) return opVersionErr;

  if (typeof op.role !== "string" || !ALLOWED_ROLES.has(op.role)) {
    return "invalid-operation-role";
  }
  if (
    op.locale !== undefined &&
    op.locale !== null &&
    (typeof op.locale !== "string" || !ALLOWED_LOCALES.has(op.locale))
  ) {
    return "invalid-operation-locale";
  }
  if (
    op.pollIndex !== undefined &&
    op.pollIndex !== null &&
    (!Number.isSafeInteger(op.pollIndex) ||
      op.pollIndex < 1 ||
      op.pollIndex > 1000)
  ) {
    return "invalid-operation-poll-index";
  }
  {
    // Resolve agencyId from either alias so a snake_case-only value (with
    // no camelCase present to anchor the earlier value-check) still gets
    // validated against expectedAgencyId instead of being silently
    // skipped.
    const opAgencyIdRes = readDualField(op, "agencyId", "agency_id");
    if (opAgencyIdRes.conflict) {
      return "operation-agency-mismatch";
    }
    if (opAgencyIdRes.present && opAgencyIdRes.value !== null) {
      if (
        typeof opAgencyIdRes.value !== "string" ||
        !SAFE_ID_RE.test(opAgencyIdRes.value) ||
        opAgencyIdRes.value !== expectedAgencyId
      ) {
        return "operation-agency-mismatch";
      }
    }
  }
  if (!AGENCY_ACCESS_LOG_ACTIONS.includes(op.action)) {
    return "invalid-operation-action";
  }
  if (!AGENCY_ACCESS_LOG_RESOURCE_TYPES.includes(op.resourceType)) {
    return "invalid-operation-resource-type";
  }
  if (!ACTION_ROUTE_KEYS[`${op.action}:${op.resourceType}`]) {
    return "invalid-operation-action-resource-pair";
  }
  if (!AGENCY_ACCESS_LOG_OUTCOMES.includes(op.expectedOutcome)) {
    return "invalid-operation-outcome";
  }
  if (
    op.role === "viewer" &&
    EXPORT_ACTIONS.has(op.action) &&
    op.expectedOutcome !== "denied"
  ) {
    return "viewer-export-action-must-be-denied";
  }
  if (op.denialLayer !== undefined && op.denialLayer !== null) {
    if (
      typeof op.denialLayer !== "string" ||
      !ALLOWED_DENIAL_LAYERS.has(op.denialLayer) ||
      op.expectedOutcome !== "denied"
    ) {
      return "invalid-operation-denial-layer";
    }
  }
  if (op.expectedReasonCode !== undefined && op.expectedReasonCode !== null) {
    if (
      typeof op.expectedReasonCode !== "string" ||
      !SAFE_REASON_CODE_RE.test(op.expectedReasonCode) ||
      op.expectedOutcome === "success"
    ) {
      return "invalid-operation-reason-code";
    }
  }
  if (op.action === "export_create" && op.expectedOutcome === "success") {
    if (op.idempotentReplay === undefined || op.idempotentReplay === null) {
      return "operation-idempotent-replay-missing";
    }
    if (typeof op.idempotentReplay !== "boolean") {
      return "invalid-operation-idempotent-replay";
    }
  } else if (
    op.idempotentReplay !== undefined &&
    op.idempotentReplay !== null
  ) {
    return "invalid-operation-idempotent-replay";
  }
  if (op.httpStatus === undefined || op.httpStatus === null) {
    return "operation-http-status-missing";
  }
  if (
    !Number.isSafeInteger(op.httpStatus) ||
    op.httpStatus < 100 ||
    op.httpStatus > 599
  ) {
    return "invalid-operation-http-status";
  }

  const isViewerExport = op.role === "viewer" && EXPORT_ACTIONS.has(op.action);
  const reasonContract =
    op.expectedReasonCode != null
      ? (FAILURE_REASON_CONTRACTS[op.expectedReasonCode] ?? null)
      : null;
  if (op.expectedOutcome !== "success" && op.expectedReasonCode != null) {
    if (!reasonContract) {
      return "unsupported-operation-reason-code";
    }
    if (!reasonContract.actions.includes(op.action)) {
      return "operation-reason-code-action-mismatch";
    }
    if (reasonContract.outcome !== op.expectedOutcome) {
      return "operation-reason-code-outcome-mismatch";
    }
    if (isViewerExport && reasonContract.denialLayer !== "guard") {
      return "viewer-export-denial-must-be-guard";
    }
    if (
      op.denialLayer != null &&
      reasonContract.denialLayer != null &&
      op.denialLayer !== reasonContract.denialLayer
    ) {
      return "operation-denial-layer-mismatch";
    }
    if (!reasonContract.httpStatuses.includes(op.httpStatus)) {
      return "operation-http-status-mismatch";
    }
  }

  const isGuardDenial =
    op.expectedOutcome === "denied" &&
    (op.denialLayer === "guard" ||
      isViewerExport ||
      reasonContract?.denialLayer === "guard" ||
      GUARD_DENIAL_CODES.has(op.expectedReasonCode ?? ""));

  if (op.expectedOutcome === "success") {
    const expectedHttp =
      op.action === "export_preview" || op.action === "export_create"
        ? 201
        : 200;
    if (op.httpStatus !== expectedHttp) {
      return "operation-http-status-mismatch";
    }
  } else if (op.expectedOutcome === "denied") {
    if (isGuardDenial) {
      if (op.httpStatus !== 403) return "operation-http-status-mismatch";
    } else if (op.denialLayer === "service") {
      if (op.httpStatus !== 403 && op.httpStatus !== 404) {
        return "operation-http-status-mismatch";
      }
    } else if (op.httpStatus !== 403 && op.httpStatus !== 404) {
      return "operation-http-status-mismatch";
    }
  } else {
    if (![400, 409, 500, 503].includes(op.httpStatus)) {
      return "operation-http-status-mismatch";
    }
  }

  if (
    op.operationKey !== undefined &&
    op.operationKey !== null &&
    (typeof op.operationKey !== "string" ||
      !SAFE_OP_KEY_RE.test(op.operationKey) ||
      !allowedOperationKeysFor(op).has(op.operationKey))
  ) {
    return "invalid-operation-key";
  }

  const requiresResourceId =
    !isGuardDenial &&
    ((op.action === "export_create" && op.expectedOutcome === "success") ||
      op.action === "export_status" ||
      op.action === "export_download" ||
      op.action === "detail");
  if (requiresResourceId) {
    if (op.expectedResourceId == null) {
      return "operation-expected-resource-id-missing";
    }
    if (
      typeof op.expectedResourceId !== "string" ||
      !SAFE_TOKEN_ID_RE.test(op.expectedResourceId)
    ) {
      return "invalid-operation-expected-resource-id";
    }
  } else if (
    op.expectedResourceId !== undefined &&
    op.expectedResourceId !== null
  ) {
    return "invalid-operation-expected-resource-id";
  }

  let normalizedExpectedFilter = null;
  if (op.expectedFilter !== undefined && op.expectedFilter !== null) {
    const parsedFilter = normalizeFilterObject(op.expectedFilter);
    if (!parsedFilter.valid) {
      return "invalid-operation-expected-filter";
    }
    normalizedExpectedFilter = parsedFilter.value;
  }
  const mustHaveEmptyFilter =
    isGuardDenial ||
    op.action === "export_status" ||
    op.action === "export_download" ||
    op.action === "detail";
  if (mustHaveEmptyFilter) {
    if (normalizedExpectedFilter !== null) {
      const nonEmptyEntries = Object.entries(normalizedExpectedFilter).filter(
        ([, v]) => v !== null && v !== undefined,
      );
      if (nonEmptyEntries.length > 0) {
        return "invalid-operation-expected-filter";
      }
    }
  } else if (normalizedExpectedFilter === null) {
    return "operation-expected-filter-missing";
  }
  if (
    op.strippedUnsupportedFilterParameter !== undefined &&
    op.strippedUnsupportedFilterParameter !== null &&
    typeof op.strippedUnsupportedFilterParameter !== "boolean"
  ) {
    return "invalid-operation-expected-filter";
  }
  if (
    op.strippedUnsupportedFilterParameter === true &&
    (mustHaveEmptyFilter ||
      op.expectedOutcome !== "error" ||
      !hasStrippableForbiddenKeyForOperation(op))
  ) {
    return "invalid-operation-expected-filter";
  }

  if (op.expectedOutcome === "success") {
    if (!mustHaveEmptyFilter) {
      if (
        (op.action === "export_preview" || op.action === "export_create") &&
        op.resourceType === "trip_record_export" &&
        !isValidExportScopeObject(normalizedExpectedFilter)
      ) {
        return "invalid-operation-expected-filter";
      }
      if (
        op.action === "list" &&
        op.resourceType === "trip_record" &&
        !isValidTripRecordListFilter(normalizedExpectedFilter)
      ) {
        return "invalid-operation-expected-filter";
      }
      if (
        op.action === "list" &&
        op.resourceType === "daily_dispatch_record" &&
        Object.entries(normalizedExpectedFilter).some(
          ([k, v]) => v !== undefined && FORBIDDEN_DAILY_DISPATCH_KEYS.has(k),
        )
      ) {
        return "invalid-operation-expected-filter";
      }
    }
    if (op.expectedRowCount === undefined || op.expectedRowCount === null) {
      return "operation-expected-row-count-missing";
    }
    if (!Number.isSafeInteger(op.expectedRowCount) || op.expectedRowCount < 0) {
      return "invalid-operation-expected-counts";
    }
    if (
      (op.action === "export_preview" ||
        op.action === "export_create" ||
        op.action === "export_status") &&
      op.expectedRowCount !== 0
    ) {
      return "invalid-operation-expected-counts";
    }
    if (op.action === "detail" && op.expectedRowCount !== 1) {
      return "invalid-operation-expected-counts";
    }

    const requiresTotalCount =
      EXPORT_ACTIONS.has(op.action) || op.action === "list";
    if (requiresTotalCount) {
      if (
        op.expectedTotalCount === undefined ||
        op.expectedTotalCount === null
      ) {
        return "operation-expected-total-count-missing";
      }
      if (
        !Number.isSafeInteger(op.expectedTotalCount) ||
        op.expectedTotalCount < 0
      ) {
        return "invalid-operation-expected-counts";
      }
      if (
        op.action === "export_download" &&
        op.expectedTotalCount !== op.expectedRowCount
      ) {
        return "invalid-operation-expected-counts";
      }
    } else if (
      op.action === "detail" &&
      op.expectedTotalCount !== undefined &&
      op.expectedTotalCount !== null
    ) {
      return "invalid-operation-expected-counts";
    } else if (
      op.expectedTotalCount !== undefined &&
      op.expectedTotalCount !== null &&
      (!Number.isSafeInteger(op.expectedTotalCount) ||
        op.expectedTotalCount < 0)
    ) {
      return "invalid-operation-expected-counts";
    }

    if (op.action === "export_download") {
      if (
        op.expectedManifestHash === undefined ||
        op.expectedManifestHash === null
      ) {
        return "operation-expected-manifest-hash-missing";
      }
      if (
        typeof op.expectedManifestHash !== "string" ||
        !SHA256_RE.test(op.expectedManifestHash)
      ) {
        return "invalid-operation-expected-manifest-hash";
      }
    } else if (
      op.expectedManifestHash !== undefined &&
      op.expectedManifestHash !== null
    ) {
      return "invalid-operation-expected-manifest-hash";
    }
  } else {
    if (!mustHaveEmptyFilter) {
      if (
        op.expectedOutcome === "error" &&
        hasExportErrorFilterReasonMismatch(
          op,
          normalizedExpectedFilter,
          op.expectedReasonCode,
          {
            provenUnsupportedParam:
              op.strippedUnsupportedFilterParameter === true,
          },
        )
      ) {
        return "operation-filter-reason-code-mismatch";
      }
      const forbiddenKeys = forbiddenFilterKeysForOperation(op);
      const provenForbidden =
        hasPresentForbiddenFilterKey(normalizedExpectedFilter, forbiddenKeys) ||
        (op.strippedUnsupportedFilterParameter === true &&
          hasStrippableForbiddenKeyForOperation(op));
      if (
        op.expectedOutcome === "error" &&
        provenForbidden &&
        op.expectedReasonCode != null &&
        op.expectedReasonCode !== "AGENCY_QUERY_PARAMETER_UNSUPPORTED"
      ) {
        return "operation-filter-reason-code-mismatch";
      }
      if (
        op.expectedOutcome === "error" &&
        forbiddenKeys &&
        op.expectedReasonCode === "AGENCY_QUERY_PARAMETER_UNSUPPORTED" &&
        !provenForbidden
      ) {
        return "operation-filter-reason-code-mismatch";
      }
      const auditableKeys = auditableFilterKeysForResource(op.resourceType);
      if (auditableKeys) {
        for (const [k, v] of Object.entries(normalizedExpectedFilter)) {
          if (v === undefined) continue;
          if (auditableKeys.has(k) && !isSafeAuditableErrorFilterValue(k, v)) {
            return "invalid-operation-expected-filter";
          }
        }
      }
    }
    if (
      (op.expectedRowCount !== undefined && op.expectedRowCount !== null) ||
      (op.expectedTotalCount !== undefined && op.expectedTotalCount !== null)
    ) {
      return "invalid-operation-expected-counts";
    }
    if (
      op.expectedManifestHash !== undefined &&
      op.expectedManifestHash !== null
    ) {
      return "invalid-operation-expected-manifest-hash";
    }
  }

  if (op.observedAt !== undefined && op.observedAt !== null) {
    const obsMs = parseIsoMs(op.observedAt);
    if (obsMs === null || obsMs < startMs - skewMs || obsMs > endMs + skewMs) {
      return "operation-observed-at-outside-window";
    }
  }

  if (op.requestIdProvenance !== undefined && op.requestIdProvenance !== null) {
    if (
      typeof op.requestIdProvenance !== "string" ||
      !ALL_REQUEST_ID_PROVENANCES.has(op.requestIdProvenance)
    ) {
      return "invalid-operation-request-id-provenance";
    }
    if (INVALID_REQUEST_ID_PROVENANCES.has(op.requestIdProvenance)) {
      return "operation-request-id-provenance-invalid";
    }
  }
  if (
    readDualField(op, "requestIdProvenance", "request_id_provenance").conflict
  ) {
    return "invalid-operation-request-id-provenance";
  }

  if (
    Object.prototype.hasOwnProperty.call(op, "request_id") &&
    op.request_id !== op.requestId
  ) {
    return "invalid-operation-request-id";
  }
  if (op.requestId !== null && op.requestId !== undefined) {
    if (
      typeof op.requestId !== "string" ||
      !op.requestId.trim() ||
      op.requestId.length > 100 ||
      !SAFE_TOKEN_ID_RE.test(op.requestId)
    ) {
      return "invalid-operation-request-id";
    }
    if (
      op.requestIdProvenance &&
      UNAVAILABLE_REQUEST_ID_PROVENANCES.has(op.requestIdProvenance)
    ) {
      return "operation-request-id-provenance-contradiction";
    }
  } else if (op.requestIdProvenance === CONFIRMED_REQUEST_ID_PROVENANCE) {
    return "operation-request-id-provenance-contradiction";
  }

  // A conflicting snake_case alias sitting alongside the already-validated
  // camelCase field (expectedOutcome/httpStatus/observedAt/
  // expectedManifestHash) must not vanish before this evaluator, the
  // projection in projectReceiptOperation, and inspectRoleBinding's own
  // alias checks above all agree on the same single source of truth.
  if (readDualField(op, "expectedOutcome", "expected_outcome").conflict) {
    return "invalid-operation-outcome";
  }
  if (readDualField(op, "httpStatus", "http_status").conflict) {
    return "invalid-operation-http-status";
  }
  if (readDualField(op, "observedAt", "observed_at").conflict) {
    return "operation-observed-at-conflict";
  }
  if (
    readDualField(op, "expectedManifestHash", "expected_manifest_hash").conflict
  ) {
    return "invalid-operation-expected-manifest-hash";
  }
  if (readDualField(op, "resourceType", "resource_type").conflict) {
    return "invalid-operation-resource-type";
  }
  if (
    readDualField(op, "expectedReasonCode", "expected_reason_code").conflict
  ) {
    return "invalid-operation-reason-code";
  }
  if (
    readDualField(op, "expectedResourceId", "expected_resource_id").conflict
  ) {
    return "invalid-operation-expected-resource-id";
  }
  if (readDualField(op, "expectedRowCount", "expected_row_count").conflict) {
    return "invalid-operation-expected-counts";
  }
  if (
    readDualField(op, "expectedTotalCount", "expected_total_count").conflict
  ) {
    return "invalid-operation-expected-counts";
  }
  if (readDualField(op, "idempotentReplay", "idempotent_replay").conflict) {
    return "invalid-operation-idempotent-replay";
  }
  if (readDualField(op, "expectedFilter", "expected_filter").conflict) {
    return "invalid-operation-expected-filter";
  }

  return null;
}

function expectedRouteKeysForOperation(op) {
  const key = `${op.action}:${op.resourceType}`;
  const entry = ACTION_ROUTE_KEYS[key];
  if (!entry) return [];
  if (op.expectedOutcome === "denied") {
    if (op.role === "viewer" && EXPORT_ACTIONS.has(op.action)) {
      return [entry.guard];
    }
    if (op.denialLayer === "guard") return [entry.guard];
    if (op.denialLayer === "service") return [entry.service];
    if (
      op.expectedReasonCode &&
      GUARD_DENIAL_CODES.has(op.expectedReasonCode)
    ) {
      return [entry.guard];
    }
    return [entry.service, entry.guard];
  }
  return [entry.service];
}

function scopesEqualExact(leftScope, rightScope) {
  const leftNorm = normalizeFilterObject(leftScope);
  const rightNorm = normalizeFilterObject(rightScope);
  if (!leftNorm.valid || !rightNorm.valid) return false;
  const leftEntries = Object.entries(leftNorm.value).filter(
    ([, v]) => v !== null && v !== undefined,
  );
  const rightEntries = Object.entries(rightNorm.value).filter(
    ([, v]) => v !== null && v !== undefined,
  );
  if (leftEntries.length !== rightEntries.length) return false;
  const leftMap = new Map(leftEntries);
  for (const [k, v] of rightEntries) {
    if (!leftMap.has(k) || leftMap.get(k) !== v) return false;
  }
  return true;
}

function auditFilterMatchesScope(
  actualAuditFilter,
  expectedFullScope,
  requireEmpty,
  { resourceType = null, expectedOutcome = null } = {},
) {
  const actualEntries = Object.entries(actualAuditFilter).filter(
    ([, v]) => v !== null && v !== undefined,
  );
  if (requireEmpty) {
    return actualEntries.length === 0;
  }
  if (expectedOutcome !== null && expectedOutcome !== "success") {
    const auditableKeys = auditableFilterKeysForResource(resourceType);
    if (auditableKeys) {
      for (const [k, v] of actualEntries) {
        if (auditableKeys.has(k) && !isSafeAuditableErrorFilterValue(k, v)) {
          return false;
        }
      }
    }
  }
  const isTripFilter =
    resourceType === "trip_record_export" || resourceType === "trip_record";
  if (isTripFilter) {
    for (const [k, v] of Object.entries(actualAuditFilter)) {
      if (v === undefined) continue;
      if (!TRIP_AUDIT_FILTER_KEYS.has(k)) {
        return false;
      }
    }
    for (const [, v] of actualEntries) {
      if (
        typeof v !== "string" ||
        v.length === 0 ||
        v.length > 64 ||
        v.trimStart() !== v ||
        (v.length < 64 && v.trimEnd() !== v)
      ) {
        return false;
      }
    }
  }
  if (expectedFullScope == null) return true;
  const expectedNorm = normalizeFilterObject(expectedFullScope);
  if (!expectedNorm.valid) return false;
  const expectedEntries = [];
  for (const [k, v] of Object.entries(expectedNorm.value)) {
    if (v === null || v === undefined) continue;
    if (isTripFilter && !TRIP_AUDIT_FILTER_KEYS.has(k)) continue;
    let projectedStr = null;
    if (typeof v === "number") {
      projectedStr = String(v).slice(0, 64);
    } else if (typeof v === "string") {
      const trimmed = v.trim();
      projectedStr = trimmed ? trimmed.slice(0, 64) : null;
    } else if (!isTripFilter) {
      projectedStr = String(v).slice(0, 64);
    }
    if (!projectedStr) continue;
    expectedEntries.push([k, projectedStr]);
  }
  const actualMap = new Map(
    actualEntries.map(([k, v]) => [k, isTripFilter ? v : String(v)]),
  );
  if (actualMap.size !== expectedEntries.length) return false;
  for (const [k, projectedStr] of expectedEntries) {
    if (actualMap.get(k) !== projectedStr) return false;
  }
  return true;
}

function evaluateSingleOperationAudit(
  op,
  record,
  {
    expectedAgencyId,
    binding,
    startMs,
    endMs,
    skewMs,
    auditCollectedMs = null,
    auditWindowBounds = null,
  },
) {
  if (record.agencyId !== expectedAgencyId) {
    return "audit-agency-mismatch";
  }
  if (record.principalId !== binding.principalId) {
    return "audit-principal-role-mismatch";
  }
  if (binding.membershipId && record.membershipId !== binding.membershipId) {
    return "audit-membership-mismatch";
  }
  if (binding.sessionId && record.sessionId !== binding.sessionId) {
    return "audit-session-mismatch";
  }
  const occurredMs = parseIsoMs(record.occurredAt);
  if (
    occurredMs === null ||
    occurredMs < startMs - skewMs ||
    occurredMs > endMs + skewMs
  ) {
    return "audit-occurred-at-outside-window";
  }
  if (
    auditWindowBounds !== null &&
    (occurredMs < auditWindowBounds.startMs ||
      occurredMs > auditWindowBounds.endMs)
  ) {
    return "audit-window-does-not-cover-record";
  }
  if (auditCollectedMs !== null && auditCollectedMs < occurredMs) {
    return "audit-collected-at-before-record";
  }
  if (op.observedAt !== undefined && op.observedAt !== null) {
    const observedMs = parseIsoMs(op.observedAt);
    if (observedMs !== null) {
      if (occurredMs > observedMs + skewMs) {
        return "audit-occurred-at-after-operation-observed-at";
      }
      if (
        occurredMs <
        observedMs - (skewMs + MAX_OPERATION_RESPONSE_LATENCY_MS)
      ) {
        return "audit-occurred-at-before-operation-observed-at";
      }
    }
  }
  if (record.action !== op.action) {
    return "audit-action-mismatch";
  }
  if (record.resourceType !== op.resourceType) {
    return "audit-resource-type-mismatch";
  }
  const allowedRoutes = expectedRouteKeysForOperation(op);
  if (!allowedRoutes.includes(record.routeKey)) {
    return "audit-route-key-mismatch";
  }
  if (record.outcome !== op.expectedOutcome) {
    return "audit-outcome-mismatch";
  }

  const isViewerExport = op.role === "viewer" && EXPORT_ACTIONS.has(op.action);
  const isGuardDenial =
    op.expectedOutcome === "denied" &&
    (op.denialLayer === "guard" ||
      isViewerExport ||
      GUARD_DENIAL_CODES.has(record.reasonCode ?? "") ||
      GUARD_DENIAL_CODES.has(op.expectedReasonCode ?? ""));

  if (isViewerExport) {
    if (
      record.outcome !== "denied" ||
      !GUARD_DENIAL_CODES.has(record.reasonCode ?? "")
    ) {
      return "audit-outcome-mismatch";
    }
  }

  if (op.expectedOutcome === "success") {
    if (record.reasonCode !== null) {
      return "audit-unexpected-reason-code-on-success";
    }
  } else {
    if (!record.reasonCode) {
      return "audit-reason-code-mismatch";
    }
    const recContract = AUDIT_FAILURE_REASON_CONTRACTS[record.reasonCode];
    if (!recContract) {
      return "audit-unsupported-reason-code";
    }
    if (!recContract.actions.includes(record.action)) {
      return "audit-reason-code-action-mismatch";
    }
    if (recContract.outcome !== record.outcome) {
      return "audit-outcome-mismatch";
    }
    if (!recContract.httpStatuses.includes(op.httpStatus)) {
      return "audit-http-status-mismatch";
    }
    const routeEntry =
      ACTION_ROUTE_KEYS[`${record.action}:${record.resourceType}`];
    if (
      routeEntry &&
      recContract.denialLayer === "guard" &&
      record.routeKey !== routeEntry.guard
    ) {
      return "audit-route-key-mismatch";
    }
    if (
      routeEntry &&
      recContract.denialLayer === "service" &&
      record.routeKey !== routeEntry.service
    ) {
      return "audit-route-key-mismatch";
    }
    if (op.expectedReasonCode !== undefined && op.expectedReasonCode !== null) {
      const opContract = FAILURE_REASON_CONTRACTS[op.expectedReasonCode];
      const expectedAuditReasonCode =
        opContract?.auditReasonCode ?? op.expectedReasonCode;
      if (record.reasonCode !== expectedAuditReasonCode) {
        return "audit-reason-code-mismatch";
      }
    }
  }

  const expectedResourceId = isGuardDenial
    ? null
    : (op.expectedResourceId ?? null);
  if (record.resourceId !== expectedResourceId) {
    return "audit-resource-id-mismatch";
  }

  const mustHaveEmptyFilter =
    isGuardDenial ||
    op.action === "export_status" ||
    op.action === "export_download" ||
    op.action === "detail";
  if (!mustHaveEmptyFilter && !isPlainObject(op.expectedFilter)) {
    return "audit-filter-mismatch";
  }
  if (
    !mustHaveEmptyFilter &&
    op.expectedOutcome === "error" &&
    record.outcome === "error"
  ) {
    const forbiddenKeys = forbiddenFilterKeysForOperation(op);
    const parsedOpFilter = normalizeFilterObject(op.expectedFilter);
    const provenOpForbidden = parsedOpFilter.valid
      ? hasPresentForbiddenFilterKey(parsedOpFilter.value, forbiddenKeys) ||
        (op.strippedUnsupportedFilterParameter === true &&
          hasStrippableForbiddenKeyForOperation(op))
      : false;
    if (
      parsedOpFilter.valid &&
      (hasExportErrorFilterReasonMismatch(
        op,
        parsedOpFilter.value,
        record.reasonCode,
        {
          provenUnsupportedParam:
            op.strippedUnsupportedFilterParameter === true,
        },
      ) ||
        (provenOpForbidden &&
          record.reasonCode !== "AGENCY_QUERY_PARAMETER_UNSUPPORTED") ||
        (forbiddenKeys &&
          record.reasonCode === "AGENCY_QUERY_PARAMETER_UNSUPPORTED" &&
          !provenOpForbidden))
    ) {
      return "audit-filter-reason-code-mismatch";
    }
    if (
      hasExportErrorFilterReasonMismatch(op, record.filter, record.reasonCode, {
        allowUnvalidatedEmpty: true,
        ignoreNullForbidden: true,
        provenUnsupportedParam: provenOpForbidden,
        allowUnprovenUnsupportedParam: true,
      })
    ) {
      return "audit-filter-reason-code-mismatch";
    }
    if (
      (op.action === "export_preview" || op.action === "export_create") &&
      op.resourceType === "trip_record_export" &&
      record.filter.legalHold !== undefined &&
      record.filter.legalHold !== null &&
      record.reasonCode !== "AGENCY_QUERY_PARAMETER_UNSUPPORTED"
    ) {
      return "audit-filter-reason-code-mismatch";
    }
  }
  if (
    !auditFilterMatchesScope(
      record.filter,
      op.expectedFilter,
      mustHaveEmptyFilter,
      { resourceType: op.resourceType, expectedOutcome: op.expectedOutcome },
    )
  ) {
    return "audit-filter-mismatch";
  }

  if (op.expectedOutcome !== "success") {
    if (record.rowCount !== null) {
      return "audit-nonzero-row-count-on-failure";
    }
    if (record.totalCount !== null) {
      return "audit-total-count-on-failure";
    }
    if (record.exportManifestHash !== null) {
      return "audit-unexpected-manifest-hash";
    }
  } else {
    if (
      !Number.isSafeInteger(op.expectedRowCount) ||
      record.rowCount !== op.expectedRowCount
    ) {
      return "audit-count-mismatch";
    }
    if (op.action === "detail") {
      if (record.totalCount !== null) {
        return "audit-count-mismatch";
      }
    } else if (op.action === "report_view") {
      if (
        op.expectedTotalCount !== undefined &&
        record.totalCount !== op.expectedTotalCount
      ) {
        return "audit-count-mismatch";
      }
    } else if (
      !Number.isSafeInteger(op.expectedTotalCount) ||
      record.totalCount !== op.expectedTotalCount
    ) {
      return "audit-count-mismatch";
    }
    if (op.action === "export_download") {
      if (
        typeof op.expectedManifestHash !== "string" ||
        !SHA256_RE.test(op.expectedManifestHash) ||
        !record.exportManifestHash ||
        !SHA256_RE.test(record.exportManifestHash) ||
        record.exportManifestHash !== op.expectedManifestHash
      ) {
        return "audit-manifest-hash-mismatch";
      }
    } else if (record.exportManifestHash !== null) {
      return "audit-unexpected-manifest-hash";
    }
  }
  return null;
}

function evaluatePersistenceEvidence({
  persistenceEvidence,
  expectedRuntimeSha,
  expectedDefinitionSha,
  expectedAgencyId,
  startMs,
  endMs,
  skewMs = DEFAULT_WINDOW_SKEW_MS,
  roleBindingInfo,
  operations,
  auditStatus,
  correlatedViewerCreateAuditRecords = [],
  correlatedViewerSuccessfulCreateAuditRecords = [],
  expectedJobRecordCounts = new Map(),
  expectedJobScopes = new Map(),
  expectedJobAuditScopes = new Map(),
  expectedJobOwners = new Map(),
  expectedJobEarliestMs = new Map(),
  downloadedJobIds = new Set(),
  expectedJobDownloadMs = new Map(),
  opJobCompletedDownloadLatestMs = new Map(),
  auditJobCompletedDownloadLatestMs = new Map(),
  opJobStatusSuccessLatestMs = new Map(),
  auditJobStatusSuccessLatestMs = new Map(),
  opJobCreateSuccessLatestMs = new Map(),
  auditJobCreateSuccessLatestMs = new Map(),
  opJobNotReadyLatestMs = new Map(),
  auditJobNotReadyLatestMs = new Map(),
  nonReplayCreatedJobs = new Map(),
  operationByRequestId = new Map(),
  auditRecordByRequestId = new Map(),
  ownedJobNotFoundDeniedOps = [],
  ownedJobNotFoundDeniedAudits = [],
}) {
  const viewerCreateDenials = operations.filter(
    (op) =>
      op.role === "viewer" &&
      op.action === "export_create" &&
      op.expectedOutcome === "denied",
  );
  const hasViewerCreateDenial = viewerCreateDenials.length > 0;
  const buildAuditContradictionFail = () => {
    const auditJobIds = [
      ...new Set(
        correlatedViewerSuccessfulCreateAuditRecords
          .map((rec) =>
            toSafeReceiptIdentifier(rec.resourceId, { maxLength: 120 }),
          )
          .filter(Boolean),
      ),
    ];
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "audit-records-contradict-no-viewer-job-created",
      ...(auditJobIds.length > 0 ? { unexpectedJobIds: auditJobIds } : {}),
    };
  };
  if (!hasViewerCreateDenial && persistenceEvidence == null) {
    if (correlatedViewerSuccessfulCreateAuditRecords.length > 0) {
      return buildAuditContradictionFail();
    }
    return {
      status: "not-applicable",
      authoritativeNoJobCreatedVerified: false,
      reason: "no-viewer-export-create-refusal-observed",
    };
  }
  if (persistenceEvidence == null) {
    if (correlatedViewerSuccessfulCreateAuditRecords.length > 0) {
      return buildAuditContradictionFail();
    }
    return {
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
      reason:
        auditStatus === "verified"
          ? "denied-audit-log-alone-does-not-prove-no-persistent-job"
          : "authoritative-export-job-persistence-readback-unavailable",
      missingEvidence: ["authoritative-export-job-store-readback"],
    };
  }
  if (!isPlainObject(persistenceEvidence)) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "invalid-persistence-evidence-contract",
    };
  }
  for (const [k, v] of Object.entries(persistenceEvidence)) {
    if (
      v !== undefined &&
      v !== null &&
      !ALLOWED_PERSISTENCE_EVIDENCE_KEYS.has(k)
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-evidence-contract",
      };
    }
  }
  if (
    (persistenceEvidence.truncated !== undefined &&
      persistenceEvidence.truncated !== null &&
      typeof persistenceEvidence.truncated !== "boolean") ||
    (persistenceEvidence.complete !== undefined &&
      persistenceEvidence.complete !== null &&
      typeof persistenceEvidence.complete !== "boolean") ||
    (typeof persistenceEvidence.truncated === "boolean" &&
      typeof persistenceEvidence.complete === "boolean" &&
      persistenceEvidence.truncated === persistenceEvidence.complete)
  ) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "invalid-persistence-evidence-contract",
    };
  }
  let effectivePersistenceDefinitionSha = expectedDefinitionSha ?? null;
  const versionErr = checkVersionPair(
    persistenceEvidence,
    expectedRuntimeSha,
    effectivePersistenceDefinitionSha,
    "persistence-evidence",
    { requireRuntimeSha: true },
  );
  if (versionErr) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: versionErr,
    };
  }
  if (effectivePersistenceDefinitionSha === null) {
    effectivePersistenceDefinitionSha =
      readValidatedDefinitionSha(persistenceEvidence);
  }
  const persistenceAgencyRes = readDualField(
    persistenceEvidence,
    "agencyId",
    "agency_id",
  );
  if (
    persistenceAgencyRes.conflict ||
    !persistenceAgencyRes.present ||
    persistenceAgencyRes.value !== expectedAgencyId
  ) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-evidence-agency-mismatch",
    };
  }
  const persistenceCollectedAtRes = readDualField(
    persistenceEvidence,
    "collectedAt",
    "collected_at",
  );
  if (persistenceCollectedAtRes.conflict) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "invalid-persistence-collected-at",
    };
  }
  const hasCollectedAt =
    persistenceCollectedAtRes.present &&
    persistenceCollectedAtRes.value !== undefined &&
    persistenceCollectedAtRes.value !== null;
  const collectedAtMs = hasCollectedAt
    ? parseIsoMs(persistenceCollectedAtRes.value)
    : null;
  if (hasCollectedAt && collectedAtMs === null) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "invalid-persistence-collected-at",
    };
  }
  const queryScopeRes = readDualField(
    persistenceEvidence,
    "queryScope",
    "query_scope",
  );
  if (queryScopeRes.conflict) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "invalid-persistence-query-scope",
    };
  }
  const rawQueryScope = queryScopeRes.present ? queryScopeRes.value : undefined;
  let persistenceWindowBounds = null;
  if (
    persistenceEvidence.window !== undefined &&
    persistenceEvidence.window !== null
  ) {
    const parsedWin = parseWindowBounds(persistenceEvidence.window);
    if (!parsedWin.valid) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason:
          parsedWin.reason === "conflict"
            ? "invalid-persistence-window"
            : "persistence-window-does-not-cover-probe",
      };
    }
    if (parsedWin.startMs > startMs || parsedWin.endMs < endMs) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-window-does-not-cover-probe",
      };
    }
    persistenceWindowBounds = {
      startMs: parsedWin.startMs,
      endMs: parsedWin.endMs,
    };
  }
  if (!Array.isArray(persistenceEvidence.jobs)) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "invalid-persistence-jobs-array",
    };
  }

  const denialObservedMs = viewerCreateDenials.map((op) =>
    parseIsoMs(op.observedAt),
  );
  const knownDenialObservedMs = denialObservedMs.filter((ms) => ms !== null);
  const auditRefusalMs = correlatedViewerCreateAuditRecords
    .map((rec) => parseIsoMs(rec.occurredAt))
    .filter((ms) => ms !== null);
  const knownRefusalMs = [...knownDenialObservedMs, ...auditRefusalMs];
  const allDenialsHaveObservedAt = denialObservedMs.every((ms) => ms !== null);
  const knownMinCollectedAtMs = Math.max(startMs, ...knownRefusalMs);

  const viewerPrincipalId =
    roleBindingInfo.viewer?.binding?.principalId ?? null;
  const exporterPrincipalId =
    roleBindingInfo.exporter?.binding?.principalId ?? null;
  const viewerRefusalRequestIds = new Set(
    viewerCreateDenials
      .filter(
        (op) => typeof op.requestId === "string" && op.requestId.length > 0,
      )
      .map((op) => op.requestId),
  );
  const unexpectedJobs = [];
  const parsedJobs = [];
  const seenJobIds = new Set();
  const seenJobRequestIds = new Map();

  for (const job of persistenceEvidence.jobs) {
    if (!isPlainObject(job)) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-job-entry",
      };
    }
    for (const [jk, jv] of Object.entries(job)) {
      if (
        jv !== undefined &&
        jv !== null &&
        !ALLOWED_PERSISTENCE_JOB_KEYS.has(jk)
      ) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "invalid-persistence-job-entry",
        };
      }
    }
    const jobVersionErr = checkVersionPair(
      job,
      expectedRuntimeSha,
      effectivePersistenceDefinitionSha,
      "persistence-job",
    );
    if (jobVersionErr) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: jobVersionErr,
      };
    }
    if (effectivePersistenceDefinitionSha === null) {
      effectivePersistenceDefinitionSha = readValidatedDefinitionSha(job);
    }
    const jobIdRes = readDualField(job, "jobId", "job_id");
    if (
      jobIdRes.conflict ||
      !jobIdRes.present ||
      typeof jobIdRes.value !== "string" ||
      !SAFE_TOKEN_ID_RE.test(jobIdRes.value)
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-job-entry",
      };
    }
    const jobId = jobIdRes.value;
    if (seenJobIds.has(jobId)) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "duplicate-persistence-job-id",
      };
    }
    seenJobIds.add(jobId);
    const jobTypeRes = readDualField(job, "jobType", "job_type");
    if (jobTypeRes.conflict) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-job-entry",
      };
    }
    if (jobTypeRes.present && jobTypeRes.value !== undefined) {
      if (jobTypeRes.value === null || typeof jobTypeRes.value !== "string") {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "invalid-persistence-job-entry",
        };
      }
      if (jobTypeRes.value !== PERSISTENCE_JOB_TYPE) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-job-outside-query-scope",
        };
      }
    }
    if (
      job.status !== undefined &&
      (typeof job.status !== "string" ||
        !PERSISTENCE_REPORT_JOB_STATUSES.includes(job.status))
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-job-entry",
      };
    }
    if (
      job.format !== undefined &&
      job.format !== PERSISTENCE_MULTI_TAXI_JOB_FORMAT
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-job-entry",
      };
    }
    const createdAtRes = readDualField(job, "createdAt", "created_at");
    if (
      createdAtRes.conflict ||
      (createdAtRes.present && createdAtRes.value === null)
    ) {
      // admin.phase1_report_jobs.created_at is NOT NULL (V0012); an explicit
      // null is a contract violation, not a compact omission to tolerate.
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-job-entry",
      };
    }
    let createdMs = null;
    if (
      createdAtRes.present &&
      createdAtRes.value !== undefined &&
      createdAtRes.value !== null
    ) {
      createdMs = parseIsoMs(createdAtRes.value);
      if (createdMs === null) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "invalid-persistence-job-entry",
        };
      }
      if (collectedAtMs !== null && collectedAtMs < createdMs) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-collected-at-before-job",
        };
      }
      if (
        persistenceWindowBounds !== null &&
        (createdMs < persistenceWindowBounds.startMs ||
          createdMs > persistenceWindowBounds.endMs)
      ) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-job-outside-window",
        };
      }
    }
    const updatedAtRes = readDualField(job, "updatedAt", "updated_at");
    if (
      updatedAtRes.conflict ||
      (updatedAtRes.present && updatedAtRes.value === null)
    ) {
      // admin.phase1_report_jobs.updated_at is NOT NULL (V0012); same as
      // createdAt above, explicit null is a contract violation.
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-job-entry",
      };
    }
    let updatedMs = null;
    if (
      updatedAtRes.present &&
      updatedAtRes.value !== undefined &&
      updatedAtRes.value !== null
    ) {
      updatedMs = parseIsoMs(updatedAtRes.value);
      if (updatedMs === null || (createdMs !== null && updatedMs < createdMs)) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "invalid-persistence-job-entry",
        };
      }
      if (collectedAtMs !== null && collectedAtMs < updatedMs) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-collected-at-before-job",
        };
      }
    }
    const hasExplicitArtifact =
      Object.prototype.hasOwnProperty.call(job, "artifact") &&
      job.artifact !== undefined;
    if (hasExplicitArtifact) {
      if (job.artifact === null) {
        if (downloadedJobIds.has(jobId)) {
          const earliestDownloadMs = expectedJobDownloadMs.get(jobId) ?? null;
          if (job.status === "completed") {
            return {
              status: "fail",
              authoritativeNoJobCreatedVerified: false,
              reason: "persistence-job-status-contradicts-download",
            };
          }
          if (
            (job.status === "pending" ||
              job.status === "queued" ||
              job.status === "running" ||
              job.status === undefined) &&
            earliestDownloadMs !== null &&
            ((collectedAtMs !== null && collectedAtMs >= earliestDownloadMs) ||
              (updatedMs !== null && updatedMs >= earliestDownloadMs))
          ) {
            return {
              status: "fail",
              authoritativeNoJobCreatedVerified: false,
              reason: "persistence-job-status-contradicts-download",
            };
          }
        }
      } else {
        if (!isPlainObject(job.artifact)) {
          return {
            status: "fail",
            authoritativeNoJobCreatedVerified: false,
            reason: "invalid-persistence-job-entry",
          };
        }
        const artifactIdRes = readDualField(
          job.artifact,
          "artifactId",
          "artifact_id",
        );
        if (
          artifactIdRes.conflict ||
          !artifactIdRes.present ||
          typeof artifactIdRes.value !== "string" ||
          artifactIdRes.value.trim() !== artifactIdRes.value ||
          artifactIdRes.value.length === 0 ||
          artifactIdRes.value.length > 200
        ) {
          return {
            status: "fail",
            authoritativeNoJobCreatedVerified: false,
            reason: "invalid-persistence-job-entry",
          };
        }
        const artifactCreatedRes = readDualField(
          job.artifact,
          "createdAt",
          "created_at",
        );
        if (artifactCreatedRes.conflict) {
          return {
            status: "fail",
            authoritativeNoJobCreatedVerified: false,
            reason: "invalid-persistence-job-entry",
          };
        }
        if (
          artifactCreatedRes.present &&
          artifactCreatedRes.value !== undefined
        ) {
          if (artifactCreatedRes.value === null) {
            return {
              status: "fail",
              authoritativeNoJobCreatedVerified: false,
              reason: "invalid-persistence-job-entry",
            };
          }
          const artifactCreatedMs = parseIsoMs(artifactCreatedRes.value);
          if (artifactCreatedMs === null) {
            return {
              status: "fail",
              authoritativeNoJobCreatedVerified: false,
              reason: "invalid-persistence-job-entry",
            };
          }
          if (collectedAtMs !== null && artifactCreatedMs > collectedAtMs) {
            return {
              status: "fail",
              authoritativeNoJobCreatedVerified: false,
              reason: "persistence-collected-at-before-job",
            };
          }
          if (downloadedJobIds.has(jobId)) {
            const earliestDownloadMs = expectedJobDownloadMs.get(jobId) ?? null;
            if (
              earliestDownloadMs !== null &&
              artifactCreatedMs > earliestDownloadMs + skewMs
            ) {
              return {
                status: "fail",
                authoritativeNoJobCreatedVerified: false,
                reason: "persistence-job-completed-after-download",
              };
            }
          }
        }
      }
    }
    if (downloadedJobIds.has(jobId) && job.status != null) {
      const earliestDownloadMs = expectedJobDownloadMs.get(jobId) ?? null;
      if (job.status === "failed") {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-job-status-contradicts-download",
        };
      }
      if (
        job.status === "pending" ||
        job.status === "queued" ||
        job.status === "running"
      ) {
        if (
          earliestDownloadMs !== null &&
          ((collectedAtMs !== null && collectedAtMs >= earliestDownloadMs) ||
            (updatedMs !== null && updatedMs >= earliestDownloadMs))
        ) {
          return {
            status: "fail",
            authoritativeNoJobCreatedVerified: false,
            reason: "persistence-job-status-contradicts-download",
          };
        }
      }
      if (
        job.status === "completed" &&
        updatedMs !== null &&
        earliestDownloadMs !== null &&
        updatedMs > earliestDownloadMs + skewMs
      ) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-job-completed-after-download",
        };
      }
    }
    if (job.status === "expired") {
      const expiredAtMs =
        updatedMs !== null && collectedAtMs !== null
          ? Math.min(updatedMs, collectedAtMs)
          : (updatedMs ?? collectedAtMs);
      if (expiredAtMs !== null) {
        const latestAuditDownloadMs =
          auditJobCompletedDownloadLatestMs.get(jobId) ?? null;
        const latestOpDownloadMs =
          opJobCompletedDownloadLatestMs.get(jobId) ?? null;
        if (
          (latestAuditDownloadMs !== null &&
            latestAuditDownloadMs > expiredAtMs + skewMs) ||
          (latestOpDownloadMs !== null &&
            latestOpDownloadMs >
              expiredAtMs + skewMs + MAX_OPERATION_RESPONSE_LATENCY_MS)
        ) {
          return {
            status: "fail",
            authoritativeNoJobCreatedVerified: false,
            reason: "persistence-job-status-contradicts-download",
          };
        }
        const latestAuditStatusMs =
          auditJobStatusSuccessLatestMs.get(jobId) ?? null;
        const latestOpStatusMs = opJobStatusSuccessLatestMs.get(jobId) ?? null;
        if (
          (latestAuditStatusMs !== null &&
            latestAuditStatusMs > expiredAtMs + skewMs) ||
          (latestOpStatusMs !== null &&
            latestOpStatusMs >
              expiredAtMs + skewMs + MAX_OPERATION_RESPONSE_LATENCY_MS)
        ) {
          return {
            status: "fail",
            authoritativeNoJobCreatedVerified: false,
            reason: "persistence-job-expired-before-status",
          };
        }
        const latestAuditCreateMs =
          auditJobCreateSuccessLatestMs.get(jobId) ?? null;
        const latestOpCreateMs = opJobCreateSuccessLatestMs.get(jobId) ?? null;
        if (
          (latestAuditCreateMs !== null &&
            latestAuditCreateMs > expiredAtMs + skewMs) ||
          (latestOpCreateMs !== null &&
            latestOpCreateMs >
              expiredAtMs + skewMs + MAX_OPERATION_RESPONSE_LATENCY_MS)
        ) {
          return {
            status: "fail",
            authoritativeNoJobCreatedVerified: false,
            reason: "persistence-job-expired-before-create",
          };
        }
      }
    }
    if (job.status === "completed") {
      const completedByMs =
        updatedMs !== null && collectedAtMs !== null
          ? Math.min(updatedMs, collectedAtMs)
          : (updatedMs ?? collectedAtMs);
      if (completedByMs !== null) {
        const latestNotReadyAuditMs =
          auditJobNotReadyLatestMs.get(jobId) ?? null;
        const latestNotReadyOpMs = opJobNotReadyLatestMs.get(jobId) ?? null;
        if (
          (latestNotReadyAuditMs !== null &&
            latestNotReadyAuditMs > completedByMs + skewMs) ||
          (latestNotReadyOpMs !== null &&
            latestNotReadyOpMs >
              completedByMs + skewMs + MAX_OPERATION_RESPONSE_LATENCY_MS)
        ) {
          return {
            status: "fail",
            authoritativeNoJobCreatedVerified: false,
            reason: "persistence-job-completed-before-not-ready",
          };
        }
      }
    }
    const metaRes = readDualField(
      job,
      "multiTaxiTripExport",
      "multi_taxi_trip_export",
    );
    if (
      metaRes.conflict ||
      (metaRes.present &&
        metaRes.value !== undefined &&
        !isPlainObject(metaRes.value))
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-job-entry",
      };
    }
    const jobMeta =
      metaRes.present && metaRes.value !== undefined ? metaRes.value : null;
    if (jobMeta) {
      const metaVersionErr = checkVersionPair(
        jobMeta,
        expectedRuntimeSha,
        effectivePersistenceDefinitionSha,
        "persistence-job",
      );
      if (metaVersionErr) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: metaVersionErr,
        };
      }
      if (effectivePersistenceDefinitionSha === null) {
        effectivePersistenceDefinitionSha = readValidatedDefinitionSha(jobMeta);
      }
    }
    let normMetaScope = null;
    if (jobMeta?.scope !== undefined) {
      const parsedMetaScope = normalizeFilterObject(jobMeta.scope);
      if (!parsedMetaScope.valid) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "invalid-persistence-job-entry",
        };
      }
      normMetaScope = parsedMetaScope.value;
    }
    let normJobFilters = null;
    if (job.filters !== undefined) {
      const parsedJobFilters = normalizeFilterObject(job.filters);
      if (!parsedJobFilters.valid) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "invalid-persistence-job-entry",
        };
      }
      normJobFilters = parsedJobFilters.value;
    }
    if (
      normMetaScope !== null &&
      normJobFilters !== null &&
      !scopesEqualExact(normMetaScope, normJobFilters)
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-job-scope-conflict",
      };
    }
    const jobScope = normMetaScope ?? normJobFilters;
    if (
      jobScope !== null &&
      expectedJobScopes.has(jobId) &&
      !scopesEqualExact(jobScope, expectedJobScopes.get(jobId))
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-job-scope-mismatch",
      };
    }
    if (
      (normMetaScope !== null && !isValidExportScopeObject(normMetaScope)) ||
      (normJobFilters !== null && !isValidExportScopeObject(normJobFilters))
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-job-entry",
      };
    }
    if (
      jobScope !== null &&
      expectedJobAuditScopes.has(jobId) &&
      !auditFilterMatchesScope(
        expectedJobAuditScopes.get(jobId),
        jobScope,
        false,
        { resourceType: "trip_record_export" },
      )
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-job-scope-mismatch",
      };
    }
    const metaCountCandidates = [jobMeta?.recordCount, jobMeta?.record_count];
    const outerCountCandidates = [job.recordCount, job.record_count];
    const presentCounts = [];
    let hasExplicitNullOuterCount = false;
    for (const candidate of metaCountCandidates) {
      if (candidate === undefined) continue;
      if (
        candidate === null ||
        !Number.isSafeInteger(candidate) ||
        candidate < 0
      ) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "invalid-persistence-job-entry",
        };
      }
      presentCounts.push(candidate);
    }
    for (const candidate of outerCountCandidates) {
      if (candidate === undefined) continue;
      if (candidate === null) {
        hasExplicitNullOuterCount = true;
        continue;
      }
      if (!Number.isSafeInteger(candidate) || candidate < 0) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "invalid-persistence-job-entry",
        };
      }
      presentCounts.push(candidate);
    }
    const uniqueCounts = [...new Set(presentCounts)];
    if (uniqueCounts.length > 1) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-job-record-count-conflict",
      };
    }
    if (
      uniqueCounts.length === 1 &&
      expectedJobRecordCounts.has(jobId) &&
      expectedJobRecordCounts.get(jobId) !== uniqueCounts[0]
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-job-record-count-mismatch",
      };
    }
    if (hasExplicitNullOuterCount) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-job-entry",
      };
    }
    if (
      createdMs !== null &&
      expectedJobEarliestMs.has(jobId) &&
      createdMs > expectedJobEarliestMs.get(jobId) + skewMs
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-job-created-after-usage",
      };
    }
    if (createdMs !== null && nonReplayCreatedJobs.has(jobId)) {
      if (createdMs < startMs - skewMs) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-job-created-before-probe-window",
        };
      }
      const createInfo = nonReplayCreatedJobs.get(jobId);
      if (
        (createInfo.auditOccurredMs !== null &&
          createdMs <
            createInfo.auditOccurredMs -
              (skewMs + MAX_OPERATION_RESPONSE_LATENCY_MS)) ||
        (createInfo.observedMs !== null &&
          createdMs <
            createInfo.observedMs -
              (skewMs + MAX_OPERATION_RESPONSE_LATENCY_MS))
      ) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-job-created-before-create-request",
        };
      }
    }
    if (updatedMs !== null && nonReplayCreatedJobs.has(jobId)) {
      if (updatedMs < startMs - skewMs) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-job-updated-before-probe-window",
        };
      }
      const createInfo = nonReplayCreatedJobs.get(jobId);
      if (
        (createInfo.auditOccurredMs !== null &&
          updatedMs <
            createInfo.auditOccurredMs -
              (skewMs + MAX_OPERATION_RESPONSE_LATENCY_MS)) ||
        (createInfo.observedMs !== null &&
          updatedMs <
            createInfo.observedMs -
              (skewMs + MAX_OPERATION_RESPONSE_LATENCY_MS))
      ) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-job-updated-before-create-request",
        };
      }
    }
    if (
      collectedAtMs !== null &&
      nonReplayCreatedJobs.has(jobId) &&
      !(hasViewerCreateDenial && collectedAtMs < knownMinCollectedAtMs)
    ) {
      if (collectedAtMs < startMs - skewMs) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-collected-at-before-job",
        };
      }
      const createInfo = nonReplayCreatedJobs.get(jobId);
      if (
        (createInfo.auditOccurredMs !== null &&
          collectedAtMs <
            createInfo.auditOccurredMs -
              (skewMs + MAX_OPERATION_RESPONSE_LATENCY_MS)) ||
        (createInfo.observedMs !== null &&
          collectedAtMs <
            createInfo.observedMs -
              (skewMs + MAX_OPERATION_RESPONSE_LATENCY_MS))
      ) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-collected-at-before-job",
        };
      }
    }
    const rawAgencyCandidates = [
      job.agencyId,
      job.agency_id,
      jobMeta?.agencyId,
      jobMeta?.agency_id,
    ];
    let presentAgencyCount = 0;
    for (const agencyVal of rawAgencyCandidates) {
      if (agencyVal === undefined) continue;
      presentAgencyCount++;
      if (
        agencyVal === null ||
        typeof agencyVal !== "string" ||
        agencyVal !== expectedAgencyId
      ) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-evidence-agency-mismatch",
        };
      }
    }
    if (presentAgencyCount === 0) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-evidence-agency-mismatch",
      };
    }
    const rawPrincipalCandidates = [
      jobMeta?.requestedByActorId,
      jobMeta?.requested_by_actor_id,
      jobMeta?.requestedByPrincipalId,
      jobMeta?.requested_by_principal_id,
      jobMeta?.actorId,
      jobMeta?.actor_id,
      jobMeta?.principalId,
      jobMeta?.principal_id,
      job.requestedByActorId,
      job.requested_by_actor_id,
      job.requestedByPrincipalId,
      job.requested_by_principal_id,
      job.actorId,
      job.actor_id,
      job.principalId,
      job.principal_id,
    ];
    const presentPrincipals = [];
    for (const candidate of rawPrincipalCandidates) {
      if (candidate === undefined) continue;
      if (candidate === null) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-job-attribution-conflict",
        };
      }
      if (typeof candidate !== "string" || candidate.length === 0) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "invalid-persistence-job-entry",
        };
      }
      if (candidate.trim() !== candidate) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-job-attribution-conflict",
        };
      }
      presentPrincipals.push(candidate);
    }
    const uniquePrincipals = [...new Set(presentPrincipals)];
    if (uniquePrincipals.length === 0) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-job-attribution-missing",
      };
    }
    if (uniquePrincipals.length > 1) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-job-attribution-conflict",
      };
    }
    const jobPrincipal = uniquePrincipals[0];
    parsedJobs.push({
      jobId,
      principalId: jobPrincipal,
      status: job.status ?? null,
      createdMs,
      updatedMs,
    });
    const outerReqRes = readDualField(job, "requestId", "request_id");
    const innerReqRes = jobMeta
      ? readDualField(jobMeta, "requestId", "request_id")
      : { conflict: false, present: false, value: undefined };
    if (outerReqRes.conflict || innerReqRes.conflict) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-job-request-id-conflict",
      };
    }
    if (
      outerReqRes.present &&
      outerReqRes.value !== undefined &&
      innerReqRes.present &&
      innerReqRes.value !== undefined &&
      JSON.stringify(outerReqRes.value) !== JSON.stringify(innerReqRes.value)
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-job-request-id-conflict",
      };
    }
    const rawJobReqId =
      outerReqRes.present && outerReqRes.value !== undefined
        ? outerReqRes.value
        : innerReqRes.present && innerReqRes.value !== undefined
          ? innerReqRes.value
          : null;
    let jobReqId = null;
    if (rawJobReqId !== null) {
      if (
        typeof rawJobReqId !== "string" ||
        rawJobReqId.trim() !== rawJobReqId ||
        rawJobReqId.length === 0 ||
        rawJobReqId.length > 100 ||
        !SAFE_TOKEN_ID_RE.test(rawJobReqId)
      ) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "invalid-persistence-job-entry",
        };
      }
      jobReqId = rawJobReqId;
    }
    const matchesViewerRefusalReq = Boolean(
      jobReqId && viewerRefusalRequestIds.has(jobReqId),
    );
    const isOutsideProbeWindow =
      createdMs !== null &&
      (createdMs < startMs - skewMs || createdMs > endMs + skewMs);
    if (
      matchesViewerRefusalReq ||
      (viewerPrincipalId &&
        jobPrincipal === viewerPrincipalId &&
        !isOutsideProbeWindow)
    ) {
      unexpectedJobs.push(jobId);
    }
    if (jobReqId && !matchesViewerRefusalReq) {
      if (seenJobRequestIds.has(jobReqId)) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "duplicate-persistence-job-request-id",
        };
      }
      seenJobRequestIds.set(jobReqId, jobId);
      if (operationByRequestId.has(jobReqId)) {
        const matchedOp = operationByRequestId.get(jobReqId);
        if (
          matchedOp.action !== "export_create" ||
          matchedOp.expectedOutcome !== "success"
        ) {
          return {
            status: "fail",
            authoritativeNoJobCreatedVerified: false,
            reason: "persistence-job-request-id-contradicts-operation",
          };
        }
        if (
          matchedOp.expectedResourceId &&
          matchedOp.expectedResourceId !== jobId
        ) {
          return {
            status: "fail",
            authoritativeNoJobCreatedVerified: false,
            reason: "persistence-job-request-id-job-id-mismatch",
          };
        }
        const matchedOpPrincipal =
          roleBindingInfo[matchedOp.role]?.binding?.principalId ?? null;
        if (matchedOpPrincipal && matchedOpPrincipal !== jobPrincipal) {
          return {
            status: "fail",
            authoritativeNoJobCreatedVerified: false,
            reason: "persistence-exporter-job-principal-mismatch",
          };
        }
      }
      if (auditRecordByRequestId.has(jobReqId)) {
        const matchedRec = auditRecordByRequestId.get(jobReqId);
        if (
          matchedRec.action !== "export_create" ||
          matchedRec.outcome !== "success"
        ) {
          return {
            status: "fail",
            authoritativeNoJobCreatedVerified: false,
            reason: "persistence-job-request-id-contradicts-audit",
          };
        }
        if (matchedRec.resourceId && matchedRec.resourceId !== jobId) {
          return {
            status: "fail",
            authoritativeNoJobCreatedVerified: false,
            reason: "persistence-job-request-id-job-id-mismatch",
          };
        }
        if (
          matchedRec.principalId !== jobPrincipal ||
          matchedRec.agencyId !== expectedAgencyId
        ) {
          return {
            status: "fail",
            authoritativeNoJobCreatedVerified: false,
            reason: "persistence-exporter-job-principal-mismatch",
          };
        }
      }
      const nonReplayCreateInfo = nonReplayCreatedJobs.get(jobId);
      if (
        nonReplayCreateInfo?.requestId &&
        jobReqId !== nonReplayCreateInfo.requestId
      ) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-job-request-id-contradicts-create",
        };
      }
    }
    const exporterCreateOps = operations.filter(
      (op) =>
        op.role === "exporter" &&
        op.action === "export_create" &&
        op.expectedOutcome === "success" &&
        op.expectedResourceId &&
        op.expectedResourceId === jobId,
    );
    const expectedOwner = expectedJobOwners.get(jobId);
    if (
      (exporterCreateOps.length > 0 &&
        exporterPrincipalId &&
        jobPrincipal !== exporterPrincipalId) ||
      (expectedOwner &&
        (expectedOwner.principalId !== jobPrincipal ||
          expectedOwner.agencyId !== expectedAgencyId))
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-exporter-job-principal-mismatch",
      };
    }
  }

  for (const parsedJob of parsedJobs) {
    for (const denied of [
      ...ownedJobNotFoundDeniedOps.map((item) => ({ ...item, source: "op" })),
      ...ownedJobNotFoundDeniedAudits.map((item) => ({
        ...item,
        source: "audit",
      })),
    ]) {
      if (denied.jobId !== parsedJob.jobId) {
        continue;
      }
      if (
        denied.agencyId === expectedAgencyId &&
        denied.principalId === parsedJob.principalId &&
        (parsedJob.createdMs === null ||
          denied.ms === null ||
          denied.ms >= parsedJob.createdMs - skewMs)
      ) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-owned-job-not-found-contradiction",
        };
      }
      if (denied.reasonCode === "REPORT_JOB_NOT_FOUND") {
        const jobExistedByMs = [
          parsedJob.createdMs,
          parsedJob.updatedMs,
          collectedAtMs,
        ]
          .filter((ms) => ms !== null)
          .reduce((min, ms) => (min === null || ms < min ? ms : min), null);
        const existedBeforeDenial =
          (parsedJob.createdMs !== null &&
            (denied.ms === null ||
              denied.ms >= parsedJob.createdMs - skewMs)) ||
          (parsedJob.createdMs === null &&
            jobExistedByMs !== null &&
            denied.ms !== null &&
            denied.ms >
              jobExistedByMs +
                skewMs +
                (denied.source === "op"
                  ? MAX_OPERATION_RESPONSE_LATENCY_MS
                  : 0));
        if (existedBeforeDenial) {
          return {
            status: "fail",
            authoritativeNoJobCreatedVerified: false,
            reason: "persistence-report-job-not-found-contradiction",
          };
        }
      }
    }
  }

  if (unexpectedJobs.length > 0) {
    const safeUnexpectedJobIds = unexpectedJobs
      .map((id) => toSafeReceiptIdentifier(id, { maxLength: 120 }))
      .filter(Boolean);
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: hasViewerCreateDenial
        ? "viewer-refusal-created-persistent-export-job"
        : "viewer-export-job-present-in-probe-window",
      unexpectedJobCount: unexpectedJobs.length,
      ...(safeUnexpectedJobIds.length > 0
        ? { unexpectedJobIds: safeUnexpectedJobIds }
        : {}),
    };
  }

  if (correlatedViewerSuccessfulCreateAuditRecords.length > 0) {
    return buildAuditContradictionFail();
  }

  let qs = null;
  let hasSingleStatus = false;
  let hasStatusesList = false;
  let hasActorScope = false;
  let hasRequestedActorId = false;
  let hasRequestedActorIds = false;
  const findMissingNonReplayCreatedJob = (activeQs) => {
    for (const [jobId, info] of nonReplayCreatedJobs.entries()) {
      if (seenJobIds.has(jobId)) continue;
      const ownerPrincipal =
        info.ownerPrincipalId ??
        expectedJobOwners.get(jobId)?.principalId ??
        null;
      const queryCoversOwner =
        activeQs.actorScope === "all-agency-actors" ||
        (hasRequestedActorId &&
          ownerPrincipal !== null &&
          activeQs.requestedByActorId === ownerPrincipal) ||
        (hasRequestedActorIds &&
          ownerPrincipal !== null &&
          activeQs.requestedByActorIds.includes(ownerPrincipal));
      if (!queryCoversOwner) continue;
      const commitUpperBounds = [info.auditOccurredMs, info.observedMs].filter(
        (ms) => ms !== null,
      );
      const createCommittedMs =
        commitUpperBounds.length > 0 ? Math.min(...commitUpperBounds) : endMs;
      const createEventMs = info.auditOccurredMs ?? info.observedMs ?? startMs;
      if (
        collectedAtMs >= createCommittedMs &&
        persistenceWindowBounds !== null &&
        createEventMs >= persistenceWindowBounds.startMs &&
        createEventMs <= persistenceWindowBounds.endMs
      ) {
        const safeMissingJobId = toSafeReceiptIdentifier(jobId, {
          maxLength: 120,
        });
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "persistence-readback-missing-created-export-job",
          ...(safeMissingJobId ? { missingJobIds: [safeMissingJobId] } : {}),
        };
      }
    }
    return null;
  };

  if (rawQueryScope != null) {
    if (!isPlainObject(rawQueryScope)) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-query-scope",
      };
    }

    qs = rawQueryScope;
    for (const [k, v] of Object.entries(qs)) {
      if (
        v !== undefined &&
        v !== null &&
        !ALLOWED_PERSISTENCE_QUERY_SCOPE_KEYS.has(k)
      ) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "invalid-persistence-query-scope",
        };
      }
    }
    if (
      qs.truncated !== undefined &&
      qs.truncated !== null &&
      typeof qs.truncated !== "boolean"
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-query-scope",
      };
    }
    if (
      qs.complete !== undefined &&
      qs.complete !== null &&
      typeof qs.complete !== "boolean"
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-query-scope",
      };
    }
    if (
      typeof qs.truncated === "boolean" &&
      typeof qs.complete === "boolean" &&
      qs.truncated === qs.complete
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-query-scope",
      };
    }
    if (
      (typeof persistenceEvidence.truncated === "boolean" &&
        typeof qs.truncated === "boolean" &&
        persistenceEvidence.truncated !== qs.truncated) ||
      (typeof persistenceEvidence.complete === "boolean" &&
        typeof qs.complete === "boolean" &&
        persistenceEvidence.complete !== qs.complete) ||
      (typeof persistenceEvidence.truncated === "boolean" &&
        typeof qs.complete === "boolean" &&
        persistenceEvidence.truncated === qs.complete) ||
      (typeof persistenceEvidence.complete === "boolean" &&
        typeof qs.truncated === "boolean" &&
        persistenceEvidence.complete === qs.truncated)
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-query-scope",
      };
    }

    hasSingleStatus = qs.status !== undefined && qs.status !== null;
    hasStatusesList = qs.statuses !== undefined && qs.statuses !== null;
    if (hasSingleStatus) {
      if (
        typeof qs.status !== "string" ||
        (qs.status !== "all" &&
          !PERSISTENCE_REPORT_JOB_STATUSES.includes(qs.status))
      ) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "invalid-persistence-query-scope",
        };
      }
    }
    if (hasStatusesList) {
      if (
        !Array.isArray(qs.statuses) ||
        qs.statuses.length === 0 ||
        !qs.statuses.every(
          (entry) =>
            typeof entry === "string" &&
            PERSISTENCE_REPORT_JOB_STATUSES.includes(entry),
        )
      ) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "invalid-persistence-query-scope",
        };
      }
    }
    if (hasSingleStatus && hasStatusesList) {
      const uniqueStatuses = new Set(qs.statuses);
      const contradicts =
        qs.status === "all"
          ? uniqueStatuses.size < PERSISTENCE_REPORT_JOB_STATUSES.length
          : uniqueStatuses.size !== 1 || !uniqueStatuses.has(qs.status);
      if (contradicts) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "invalid-persistence-query-scope",
        };
      }
    }
    if (
      hasSingleStatus &&
      qs.status !== "all" &&
      parsedJobs.some((e) => e.status !== null && e.status !== qs.status)
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-job-outside-query-scope",
      };
    }
    if (
      hasStatusesList &&
      parsedJobs.some(
        (e) => e.status !== null && !qs.statuses.includes(e.status),
      )
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-job-outside-query-scope",
      };
    }

    if (
      qs.source != null &&
      (typeof qs.source !== "string" ||
        !ALLOWED_PERSISTENCE_SOURCES.has(qs.source))
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-query-scope-source-untrusted",
      };
    }
    if (qs.jobType != null && qs.jobType !== PERSISTENCE_JOB_TYPE) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-query-scope-job-type-mismatch",
      };
    }
    if (qs.agencyId != null && qs.agencyId !== expectedAgencyId) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-query-scope-agency-mismatch",
      };
    }

    hasActorScope = qs.actorScope != null;
    hasRequestedActorId = qs.requestedByActorId != null;
    hasRequestedActorIds = qs.requestedByActorIds != null;
    if (hasActorScope && (hasRequestedActorId || hasRequestedActorIds)) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-query-scope",
      };
    }
    if (hasActorScope && qs.actorScope !== "all-agency-actors") {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: hasViewerCreateDenial
          ? "persistence-query-scope-viewer-mismatch"
          : "invalid-persistence-query-scope",
      };
    }
    if (hasRequestedActorId && typeof qs.requestedByActorId !== "string") {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: hasViewerCreateDenial
          ? "persistence-query-scope-viewer-mismatch"
          : "invalid-persistence-query-scope",
      };
    }
    if (
      hasRequestedActorIds &&
      (!Array.isArray(qs.requestedByActorIds) ||
        !qs.requestedByActorIds.every((id) => Boolean(readOptionalString(id))))
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: hasViewerCreateDenial
          ? "persistence-query-scope-viewer-mismatch"
          : "invalid-persistence-query-scope",
      };
    }
    if (
      hasRequestedActorId &&
      hasRequestedActorIds &&
      !qs.requestedByActorIds.includes(qs.requestedByActorId)
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: hasViewerCreateDenial
          ? "persistence-query-scope-viewer-mismatch"
          : "invalid-persistence-query-scope",
      };
    }
    if (
      hasRequestedActorId &&
      parsedJobs.some((entry) => entry.principalId !== qs.requestedByActorId)
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-job-outside-query-scope",
      };
    }
    if (
      hasRequestedActorIds &&
      parsedJobs.some(
        (entry) => !qs.requestedByActorIds.includes(entry.principalId),
      )
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-job-outside-query-scope",
      };
    }

    const isReadbackIncompletePreViewer =
      persistenceEvidence.truncated === true ||
      persistenceEvidence.complete === false ||
      qs.truncated === true ||
      qs.complete === false;

    if (!hasViewerCreateDenial) {
      const isExplicitCompleteReadbackScope =
        !isReadbackIncompletePreViewer &&
        collectedAtMs !== null &&
        persistenceWindowBounds !== null &&
        (qs.complete === true ||
          qs.truncated === false ||
          persistenceEvidence.complete === true ||
          persistenceEvidence.truncated === false) &&
        (!hasSingleStatus || qs.status === "all") &&
        (!hasStatusesList ||
          PERSISTENCE_REPORT_JOB_STATUSES.every((status) =>
            qs.statuses.includes(status),
          )) &&
        qs.source != null &&
        qs.jobType === PERSISTENCE_JOB_TYPE &&
        qs.agencyId === expectedAgencyId &&
        (hasActorScope || hasRequestedActorId || hasRequestedActorIds);
      if (isExplicitCompleteReadbackScope) {
        const missingCreated = findMissingNonReplayCreatedJob(qs);
        if (missingCreated) return missingCreated;
      }
    }
  }

  if (!hasViewerCreateDenial) {
    return {
      status: "not-applicable",
      authoritativeNoJobCreatedVerified: false,
      reason: "no-viewer-export-create-refusal-observed",
      inspectedJobCount: persistenceEvidence.jobs.length,
    };
  }

  if (roleBindingInfo.viewer.state !== "valid") {
    return {
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
      reason:
        roleBindingInfo.viewer.state === "missing"
          ? "viewer-principal-binding-missing"
          : "viewer-role-binding-incomplete",
      missingEvidence: ["viewer-role-binding"],
    };
  }

  if (!hasCollectedAt) {
    return {
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-readback-collected-at-missing",
      missingEvidence: ["persistence-readback-collected-at"],
    };
  }

  if (collectedAtMs < knownMinCollectedAtMs) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-collected-at-before-refusal",
    };
  }

  if (persistenceEvidence.window == null) {
    return {
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-readback-window-missing",
      missingEvidence: ["persistence-readback-window"],
    };
  }
  if (
    persistenceWindowBounds !== null &&
    knownRefusalMs.some(
      (ms) =>
        ms < persistenceWindowBounds.startMs ||
        ms > persistenceWindowBounds.endMs,
    )
  ) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-window-does-not-cover-refusal",
    };
  }
  if (!allDenialsHaveObservedAt) {
    return {
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-refusal-timestamp-missing",
      missingEvidence: ["viewer-refusal-observed-at"],
    };
  }

  if (qs == null) {
    return {
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-readback-query-scope-missing",
      missingEvidence: ["persistence-readback-query-scope"],
    };
  }

  const hasExplicitNullCompleteness =
    (Object.prototype.hasOwnProperty.call(persistenceEvidence, "truncated") &&
      persistenceEvidence.truncated === null) ||
    (Object.prototype.hasOwnProperty.call(persistenceEvidence, "complete") &&
      persistenceEvidence.complete === null) ||
    (Object.prototype.hasOwnProperty.call(qs, "truncated") &&
      qs.truncated === null) ||
    (Object.prototype.hasOwnProperty.call(qs, "complete") &&
      qs.complete === null);

  const isReadbackIncomplete =
    persistenceEvidence.truncated === true ||
    persistenceEvidence.complete === false ||
    qs.truncated === true ||
    qs.complete === false ||
    hasExplicitNullCompleteness;

  if (isReadbackIncomplete) {
    return {
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-readback-truncated",
      missingEvidence: ["complete-persistence-readback"],
    };
  }

  if (
    (hasSingleStatus && qs.status !== "all") ||
    (hasStatusesList &&
      !PERSISTENCE_REPORT_JOB_STATUSES.every((status) =>
        qs.statuses.includes(status),
      ))
  ) {
    return {
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-readback-status-scope-incomplete",
      missingEvidence: ["all-export-job-statuses-readback"],
    };
  }

  if (qs.source == null) {
    return {
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-readback-query-scope-incomplete",
      missingEvidence: ["persistence-query-scope-source"],
    };
  }
  if (qs.jobType == null) {
    return {
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-readback-query-scope-incomplete",
      missingEvidence: ["persistence-query-scope-job-type"],
    };
  }
  if (qs.agencyId == null) {
    return {
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-readback-query-scope-incomplete",
      missingEvidence: ["persistence-query-scope-agency"],
    };
  }

  if (hasRequestedActorId && qs.requestedByActorId !== viewerPrincipalId) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-query-scope-viewer-mismatch",
    };
  }
  if (
    hasRequestedActorIds &&
    !qs.requestedByActorIds.includes(viewerPrincipalId)
  ) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-query-scope-viewer-mismatch",
    };
  }
  if (!hasActorScope && !hasRequestedActorId && !hasRequestedActorIds) {
    return {
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-readback-viewer-scope-missing",
      missingEvidence: ["persistence-query-scope-viewer"],
    };
  }

  const missingCreated = findMissingNonReplayCreatedJob(qs);
  if (missingCreated) return missingCreated;

  return {
    status: "verified",
    authoritativeNoJobCreatedVerified: true,
    inspectedJobCount: persistenceEvidence.jobs.length,
    viewerCreatedJobCount: 0,
  };
}

export function evaluateAgencyAccessAuditEvidence({
  expectedRuntimeSha,
  expectedDefinitionSha = null,
  expectedAgencyId,
  window,
  roleBindings = {},
  operations = [],
  auditEvidence = null,
  persistenceEvidence = null,
  clockSkewMs = DEFAULT_WINDOW_SKEW_MS,
} = {}) {
  const buildFail = (reason, extra = {}) => {
    const safeRuntimeSha =
      typeof expectedRuntimeSha === "string" &&
      SHA40_RE.test(expectedRuntimeSha)
        ? expectedRuntimeSha
        : null;
    const safeAgencyId =
      typeof expectedAgencyId === "string" && SAFE_ID_RE.test(expectedAgencyId)
        ? expectedAgencyId
        : null;
    const out = {
      status: "fail",
      reason,
      expectedRuntimeSha: safeRuntimeSha,
      expectedAgencyId: safeAgencyId,
      auditStatus: "fail",
      persistenceStatus: "fail",
      correlatedOperationCount: 0,
      totalOperationCount: Array.isArray(operations) ? operations.length : 0,
      operationResults: [],
      ...extra,
    };
    assertNoSensitiveReceiptFields(out);
    return out;
  };

  if (
    findSensitiveReceiptLeaks({
      expectedRuntimeSha,
      expectedDefinitionSha,
      expectedAgencyId,
      window,
      roleBindings,
      operations,
      auditEvidence,
      persistenceEvidence,
    }).length > 0
  ) {
    return buildFail("sensitive-field-detected-in-receipt");
  }

  if (
    typeof expectedRuntimeSha !== "string" ||
    !SHA40_RE.test(expectedRuntimeSha)
  ) {
    return buildFail("invalid-expected-runtime-sha");
  }
  if (
    expectedDefinitionSha != null &&
    (typeof expectedDefinitionSha !== "string" ||
      !SHA40_RE.test(expectedDefinitionSha))
  ) {
    return buildFail("invalid-expected-definition-sha");
  }
  if (
    typeof expectedAgencyId !== "string" ||
    !SAFE_ID_RE.test(expectedAgencyId)
  ) {
    return buildFail("invalid-expected-agency-id");
  }
  const parsedProbeWindow = parseWindowBounds(window);
  if (
    !parsedProbeWindow.valid ||
    window?.startedAt === undefined ||
    window?.finishedAt === undefined
  ) {
    return buildFail("invalid-probe-window");
  }
  const { startMs, endMs } = parsedProbeWindow;
  const skewMs =
    Number.isFinite(clockSkewMs) && clockSkewMs >= 0
      ? clockSkewMs
      : DEFAULT_WINDOW_SKEW_MS;

  if (!isPlainObject(roleBindings)) {
    return buildFail("invalid-role-bindings");
  }
  const roleBindingInfo = {
    viewer: inspectRoleBinding("viewer", roleBindings.viewer, expectedAgencyId),
    exporter: inspectRoleBinding(
      "exporter",
      roleBindings.exporter,
      expectedAgencyId,
    ),
  };
  for (const roleName of ["viewer", "exporter"]) {
    if (roleBindingInfo[roleName].state === "invalid") {
      return buildFail(roleBindingInfo[roleName].reason);
    }
  }
  if (
    roleBindingInfo.viewer.binding?.principalId &&
    roleBindingInfo.exporter.binding?.principalId &&
    roleBindingInfo.viewer.binding.principalId ===
      roleBindingInfo.exporter.binding.principalId
  ) {
    return buildFail("duplicate-role-principal-binding");
  }
  if (
    roleBindingInfo.viewer.binding?.membershipId &&
    roleBindingInfo.exporter.binding?.membershipId &&
    roleBindingInfo.viewer.binding.membershipId ===
      roleBindingInfo.exporter.binding.membershipId
  ) {
    return buildFail("duplicate-role-membership-binding");
  }
  if (
    roleBindingInfo.viewer.binding?.sessionId &&
    roleBindingInfo.exporter.binding?.sessionId &&
    roleBindingInfo.viewer.binding.sessionId ===
      roleBindingInfo.exporter.binding.sessionId
  ) {
    return buildFail("duplicate-role-session-binding");
  }

  if (!Array.isArray(operations)) {
    return buildFail("invalid-operations-list");
  }
  const seenOpRequestIds = new Set();
  const operationByRequestId = new Map();
  const opJobCounts = new Map();
  const opJobScopes = new Map();
  const opJobManifests = new Map();
  const expectedJobOwners = new Map();
  const expectedJobEarliestMs = new Map();
  const expectedJobEarliestSuccessMs = new Map();
  const expectedJobUsageObservedMs = new Map();
  const expectedJobReplayObservedMs = new Map();
  const ownedJobNotFoundDeniedOps = [];
  const nonReplayCreateJobIds = new Set();
  const nonReplayCreateRequestIds = new Set();
  const replayCreateRequestIds = new Set();
  const nonReplayCreatedJobs = new Map();
  const downloadedJobIds = new Set();
  const expectedJobDownloadMs = new Map();
  const opJobCompletedDownloadEarliestMs = new Map();
  const auditJobCompletedDownloadEarliestMs = new Map();
  const opJobCompletedDownloadLatestMs = new Map();
  const auditJobCompletedDownloadLatestMs = new Map();
  const opJobStatusSuccessLatestMs = new Map();
  const auditJobStatusSuccessLatestMs = new Map();
  const opJobCreateSuccessLatestMs = new Map();
  const auditJobCreateSuccessLatestMs = new Map();
  const opJobNotReadyLatestMs = new Map();
  const auditJobNotReadyLatestMs = new Map();
  const recordMinMap = (map, jobId, ms) => {
    if (typeof jobId !== "string" || ms === null || !Number.isFinite(ms))
      return;
    const prev = map.get(jobId);
    if (prev === undefined || ms < prev) {
      map.set(jobId, ms);
    }
  };
  const recordMaxMap = (map, jobId, ms) => {
    if (typeof jobId !== "string" || ms === null || !Number.isFinite(ms))
      return;
    const prev = map.get(jobId);
    if (prev === undefined || ms > prev) {
      map.set(jobId, ms);
    }
  };
  const recordJobEarliestMs = (jobId, ms) =>
    recordMinMap(expectedJobEarliestMs, jobId, ms);
  const recordJobEarliestSuccessMs = (jobId, ms) =>
    recordMinMap(expectedJobEarliestSuccessMs, jobId, ms);
  const recordJobUsageObservedMs = (jobId, ms) =>
    recordMinMap(expectedJobUsageObservedMs, jobId, ms);
  const recordJobReplayObservedMs = (jobId, ms) =>
    recordMinMap(expectedJobReplayObservedMs, jobId, ms);
  const recordJobDownloadMs = (jobId, ms) =>
    recordMinMap(expectedJobDownloadMs, jobId, ms);
  let resolvedDefinitionSha = expectedDefinitionSha ?? null;
  for (const op of operations) {
    const opErr = validateOperationExpectations(op, {
      expectedRuntimeSha,
      expectedDefinitionSha: resolvedDefinitionSha,
      expectedAgencyId,
      startMs,
      endMs,
      skewMs,
    });
    if (opErr) return buildFail(opErr);
    if (resolvedDefinitionSha === null) {
      resolvedDefinitionSha = readValidatedDefinitionSha(op);
    }
    if (op.requestId !== null && op.requestId !== undefined) {
      if (seenOpRequestIds.has(op.requestId)) {
        return buildFail("duplicate-operation-request-id");
      }
      seenOpRequestIds.add(op.requestId);
      operationByRequestId.set(op.requestId, op);
    }
    if (
      op.expectedOutcome === "denied" &&
      op.resourceType === "trip_record_export" &&
      (op.action === "export_status" || op.action === "export_download") &&
      JOB_NOT_FOUND_REASON_CODES.has(op.expectedReasonCode ?? "") &&
      typeof op.expectedResourceId === "string"
    ) {
      ownedJobNotFoundDeniedOps.push({
        agencyId: expectedAgencyId,
        principalId: roleBindingInfo[op.role]?.binding?.principalId ?? null,
        jobId: op.expectedResourceId,
        reasonCode: op.expectedReasonCode ?? null,
        ms:
          op.observedAt !== undefined && op.observedAt !== null
            ? parseIsoMs(op.observedAt)
            : null,
      });
    }
    if (
      op.expectedOutcome === "error" &&
      op.resourceType === "trip_record_export" &&
      op.action === "export_download" &&
      DOWNLOAD_OWNED_JOB_ERROR_CODES.has(op.expectedReasonCode ?? "") &&
      typeof op.expectedResourceId === "string"
    ) {
      const obsMs =
        op.observedAt !== undefined && op.observedAt !== null
          ? parseIsoMs(op.observedAt)
          : null;
      if (obsMs !== null) {
        recordJobEarliestMs(op.expectedResourceId, obsMs);
        recordJobEarliestSuccessMs(op.expectedResourceId, obsMs);
        recordJobUsageObservedMs(op.expectedResourceId, obsMs);
      }
      if (op.expectedReasonCode === "CONTROLLED_DOWNLOAD_CONTENT_MISMATCH") {
        downloadedJobIds.add(op.expectedResourceId);
        if (obsMs !== null) {
          recordJobDownloadMs(op.expectedResourceId, obsMs);
          recordMinMap(
            opJobCompletedDownloadEarliestMs,
            op.expectedResourceId,
            obsMs,
          );
          recordMaxMap(
            opJobCompletedDownloadLatestMs,
            op.expectedResourceId,
            obsMs,
          );
        }
      } else if (op.expectedReasonCode === "MULTI_TAXI_EXPORT_NOT_READY") {
        if (obsMs !== null) {
          recordMaxMap(opJobNotReadyLatestMs, op.expectedResourceId, obsMs);
        }
      }
      const opPrincipalId = roleBindingInfo[op.role]?.binding?.principalId;
      if (opPrincipalId) {
        const owner = {
          agencyId: expectedAgencyId,
          principalId: opPrincipalId,
        };
        const prevOwner = expectedJobOwners.get(op.expectedResourceId);
        if (prevOwner) {
          if (
            prevOwner.principalId !== owner.principalId ||
            prevOwner.agencyId !== owner.agencyId
          ) {
            return buildFail("operation-same-job-owner-mismatch");
          }
        } else {
          expectedJobOwners.set(op.expectedResourceId, owner);
        }
      }
    }
    if (
      op.expectedOutcome === "success" &&
      op.resourceType === "trip_record_export" &&
      (op.action === "export_create" ||
        op.action === "export_status" ||
        op.action === "export_download") &&
      typeof op.expectedResourceId === "string"
    ) {
      if (op.observedAt !== undefined && op.observedAt !== null) {
        const obsMs = parseIsoMs(op.observedAt);
        recordJobEarliestMs(op.expectedResourceId, obsMs);
        recordJobEarliestSuccessMs(op.expectedResourceId, obsMs);
      }
      const opPrincipalId = roleBindingInfo[op.role]?.binding?.principalId;
      if (opPrincipalId) {
        const owner = {
          agencyId: expectedAgencyId,
          principalId: opPrincipalId,
        };
        const prevOwner = expectedJobOwners.get(op.expectedResourceId);
        if (prevOwner) {
          if (
            prevOwner.principalId !== owner.principalId ||
            prevOwner.agencyId !== owner.agencyId
          ) {
            return buildFail("operation-same-job-owner-mismatch");
          }
        } else {
          expectedJobOwners.set(op.expectedResourceId, owner);
        }
      }
      if (op.action === "export_create") {
        if (op.observedAt !== undefined && op.observedAt !== null) {
          recordMaxMap(
            opJobCreateSuccessLatestMs,
            op.expectedResourceId,
            parseIsoMs(op.observedAt),
          );
        }
        const normOpScope = normalizeFilterObject(op.expectedFilter);
        if (!normOpScope.valid) {
          return buildFail("invalid-operation-expected-filter");
        }
        if (opJobScopes.has(op.expectedResourceId)) {
          if (
            !scopesEqualExact(
              normOpScope.value,
              opJobScopes.get(op.expectedResourceId),
            )
          ) {
            return buildFail("operation-same-job-scope-mismatch");
          }
        } else {
          opJobScopes.set(op.expectedResourceId, normOpScope.value);
        }
        if (op.idempotentReplay === false) {
          if (nonReplayCreateJobIds.has(op.expectedResourceId)) {
            return buildFail("duplicate-non-replay-export-create-for-job");
          }
          nonReplayCreateJobIds.add(op.expectedResourceId);
          if (typeof op.requestId === "string" && op.requestId.length > 0) {
            nonReplayCreateRequestIds.add(op.requestId);
          }
          nonReplayCreatedJobs.set(op.expectedResourceId, {
            observedMs:
              op.observedAt !== undefined && op.observedAt !== null
                ? parseIsoMs(op.observedAt)
                : null,
            auditOccurredMs: null,
            ownerPrincipalId: opPrincipalId ?? null,
            requestId:
              typeof op.requestId === "string" && op.requestId.length > 0
                ? op.requestId
                : null,
          });
          if (opJobCounts.has(op.expectedResourceId)) {
            if (
              opJobCounts.get(op.expectedResourceId) !== op.expectedTotalCount
            ) {
              return buildFail("operation-same-job-record-count-mismatch");
            }
          } else {
            opJobCounts.set(op.expectedResourceId, op.expectedTotalCount);
          }
        } else if (op.idempotentReplay === true) {
          if (typeof op.requestId === "string" && op.requestId.length > 0) {
            replayCreateRequestIds.add(op.requestId);
          }
          if (op.observedAt !== undefined && op.observedAt !== null) {
            recordJobReplayObservedMs(
              op.expectedResourceId,
              parseIsoMs(op.observedAt),
            );
          }
        }
      }
      if (op.action === "export_status" || op.action === "export_download") {
        if (op.observedAt !== undefined && op.observedAt !== null) {
          const usageObsMs = parseIsoMs(op.observedAt);
          recordJobUsageObservedMs(op.expectedResourceId, usageObsMs);
          if (op.action === "export_status") {
            recordMaxMap(
              opJobStatusSuccessLatestMs,
              op.expectedResourceId,
              usageObsMs,
            );
          }
        }
        if (opJobCounts.has(op.expectedResourceId)) {
          if (
            opJobCounts.get(op.expectedResourceId) !== op.expectedTotalCount
          ) {
            return buildFail("operation-same-job-record-count-mismatch");
          }
        } else {
          opJobCounts.set(op.expectedResourceId, op.expectedTotalCount);
        }
        if (op.action === "export_download") {
          downloadedJobIds.add(op.expectedResourceId);
          if (op.observedAt !== undefined && op.observedAt !== null) {
            const dlObsMs = parseIsoMs(op.observedAt);
            recordJobDownloadMs(op.expectedResourceId, dlObsMs);
            recordMinMap(
              opJobCompletedDownloadEarliestMs,
              op.expectedResourceId,
              dlObsMs,
            );
            recordMaxMap(
              opJobCompletedDownloadLatestMs,
              op.expectedResourceId,
              dlObsMs,
            );
          }
          if (opJobManifests.has(op.expectedResourceId)) {
            if (
              opJobManifests.get(op.expectedResourceId) !==
              op.expectedManifestHash
            ) {
              return buildFail("operation-same-job-manifest-hash-mismatch");
            }
          } else {
            opJobManifests.set(op.expectedResourceId, op.expectedManifestHash);
          }
        }
      }
    }
  }

  for (const [jobId, createInfo] of nonReplayCreatedJobs.entries()) {
    if (
      createInfo.observedMs !== null &&
      expectedJobUsageObservedMs.has(jobId) &&
      expectedJobUsageObservedMs.get(jobId) < createInfo.observedMs
    ) {
      return buildFail("operation-job-usage-before-create");
    }
    if (
      createInfo.observedMs !== null &&
      expectedJobReplayObservedMs.has(jobId) &&
      expectedJobReplayObservedMs.get(jobId) <
        createInfo.observedMs - (skewMs + MAX_OPERATION_RESPONSE_LATENCY_MS)
    ) {
      return buildFail("operation-job-usage-before-create");
    }
  }
  for (const [jobId, notReadyOpMs] of opJobNotReadyLatestMs.entries()) {
    if (
      opJobCompletedDownloadEarliestMs.has(jobId) &&
      notReadyOpMs >
        opJobCompletedDownloadEarliestMs.get(jobId) +
          skewMs +
          MAX_OPERATION_RESPONSE_LATENCY_MS
    ) {
      return buildFail("operation-download-not-ready-after-completed");
    }
  }
  for (const denied of ownedJobNotFoundDeniedOps) {
    if (!denied.principalId) continue;
    const owner = expectedJobOwners.get(denied.jobId);
    if (!owner) continue;
    const earliestSuccess =
      expectedJobEarliestSuccessMs.get(denied.jobId) ?? null;
    const afterSuccess =
      earliestSuccess === null ||
      denied.ms === null ||
      denied.ms >= earliestSuccess - skewMs;
    if (
      owner.agencyId === denied.agencyId &&
      owner.principalId === denied.principalId &&
      afterSuccess
    ) {
      return buildFail("operation-owned-job-not-found-contradiction");
    }
    if (denied.reasonCode === "REPORT_JOB_NOT_FOUND" && afterSuccess) {
      return buildFail("operation-report-job-not-found-contradiction");
    }
  }

  let auditStatus = "pending";
  let auditReason = null;
  let operationResults = [];
  let correlatedViewerCreateAuditRecords = [];
  let correlatedViewerSuccessfulCreateAuditRecords = [];
  const auditRecordByRequestId = new Map();
  const ownedJobNotFoundDeniedAudits = [];
  const expectedJobRecordCounts = new Map(opJobCounts);
  const expectedJobScopes = new Map(opJobScopes);
  const expectedJobAuditScopes = new Map();

  if (auditEvidence == null) {
    if (operations.length === 0) {
      auditStatus = "pending";
      auditReason = "no-observed-operations-to-correlate";
    } else {
      auditStatus = "pending";
      auditReason = "platform-admin-audit-evidence-not-provided";
      operationResults = operations.map((op) => ({
        operationKey: deriveReceiptOperationLabel(op),
        role: op.role,
        action: op.action,
        status: "pending",
        reason: "platform-admin-audit-evidence-not-provided",
      }));
    }
  } else {
    if (!isPlainObject(auditEvidence)) {
      return buildFail("invalid-audit-evidence-contract");
    }
    const auditVersionErr = checkVersionPair(
      auditEvidence,
      expectedRuntimeSha,
      resolvedDefinitionSha,
      "audit-evidence",
      { requireRuntimeSha: true },
    );
    if (auditVersionErr) {
      return buildFail(auditVersionErr);
    }
    if (resolvedDefinitionSha === null) {
      resolvedDefinitionSha = readValidatedDefinitionSha(auditEvidence);
    }
    if (
      auditEvidence.agencyId !== undefined &&
      auditEvidence.agencyId !== expectedAgencyId
    ) {
      return buildFail("audit-evidence-agency-mismatch");
    }
    if (
      Object.prototype.hasOwnProperty.call(auditEvidence, "agency_id") &&
      auditEvidence.agency_id !== auditEvidence.agencyId
    ) {
      return buildFail("audit-evidence-agency-mismatch");
    }
    let auditCollectedMs = null;
    if (
      Object.prototype.hasOwnProperty.call(auditEvidence, "collected_at") &&
      auditEvidence.collected_at !== auditEvidence.collectedAt
    ) {
      return buildFail("invalid-audit-collected-at");
    }
    if (
      auditEvidence.collectedAt !== undefined &&
      auditEvidence.collectedAt !== null
    ) {
      auditCollectedMs = parseIsoMs(auditEvidence.collectedAt);
      if (auditCollectedMs === null) {
        return buildFail("invalid-audit-collected-at");
      }
      if (auditCollectedMs < startMs) {
        return buildFail("audit-collected-at-before-probe");
      }
    }
    let auditWindowBounds = null;
    if (auditEvidence.window !== undefined) {
      const parsedAuditWin = parseWindowBounds(auditEvidence.window);
      if (!parsedAuditWin.valid) {
        return buildFail(
          parsedAuditWin.reason === "conflict"
            ? "invalid-audit-window"
            : "audit-window-does-not-cover-probe",
        );
      }
      if (parsedAuditWin.startMs > startMs || parsedAuditWin.endMs < endMs) {
        return buildFail("audit-window-does-not-cover-probe");
      }
      auditWindowBounds = {
        startMs: parsedAuditWin.startMs,
        endMs: parsedAuditWin.endMs,
      };
    }
    if (!Array.isArray(auditEvidence.records)) {
      return buildFail("invalid-audit-records-array");
    }
    // AgencyPage<AgencyAccessLogRecord> (packages/contracts/src/index.ts:8259-8264)
    // paginates the access log; a page short of `total` cannot prove a unique
    // request-id correlation or the absence of a duplicate on another page.
    if (
      auditEvidence.truncated !== undefined &&
      typeof auditEvidence.truncated !== "boolean"
    ) {
      return buildFail("invalid-audit-evidence-contract");
    }
    if (
      auditEvidence.complete !== undefined &&
      typeof auditEvidence.complete !== "boolean"
    ) {
      return buildFail("invalid-audit-evidence-contract");
    }
    if (
      typeof auditEvidence.truncated === "boolean" &&
      typeof auditEvidence.complete === "boolean" &&
      auditEvidence.truncated === auditEvidence.complete
    ) {
      return buildFail("invalid-audit-evidence-contract");
    }
    if (
      auditEvidence.total !== undefined &&
      (!Number.isSafeInteger(auditEvidence.total) || auditEvidence.total < 0)
    ) {
      return buildFail("invalid-audit-evidence-contract");
    }
    // `total` is the page's pre-pagination count; it can never be lower than
    // the number of records this same page actually returned.
    if (
      typeof auditEvidence.total === "number" &&
      auditEvidence.total < auditEvidence.records.length
    ) {
      return buildFail("invalid-audit-evidence-contract");
    }
    const isAuditReadbackIncomplete =
      auditEvidence.truncated === true ||
      auditEvidence.complete === false ||
      (typeof auditEvidence.total === "number" &&
        auditEvidence.total > auditEvidence.records.length);

    const normalizedRecords = [];
    const seenAccessIds = new Set();
    const byRequestId = new Map();

    for (const rawRecord of auditEvidence.records) {
      const normalized = normalizeAccessLogRecord(rawRecord);
      if (!normalized.valid) {
        return buildFail(normalized.reason);
      }
      const recordVersionErr = checkVersionPair(
        rawRecord,
        expectedRuntimeSha,
        resolvedDefinitionSha,
        "audit-record",
      );
      if (recordVersionErr) {
        return buildFail(recordVersionErr);
      }
      if (resolvedDefinitionSha === null) {
        resolvedDefinitionSha = readValidatedDefinitionSha(rawRecord);
      }
      const rec = normalized.record;
      if (seenAccessIds.has(rec.accessId)) {
        return buildFail("duplicate-audit-access-id");
      }
      seenAccessIds.add(rec.accessId);

      normalizedRecords.push(rec);
      if (rec.requestId) {
        const list = byRequestId.get(rec.requestId) ?? [];
        list.push(rec);
        byRequestId.set(rec.requestId, list);
      }
      if (
        rec.outcome === "denied" &&
        rec.resourceType === "trip_record_export" &&
        (rec.action === "export_status" || rec.action === "export_download") &&
        JOB_NOT_FOUND_REASON_CODES.has(rec.reasonCode ?? "") &&
        typeof rec.resourceId === "string"
      ) {
        ownedJobNotFoundDeniedAudits.push({
          agencyId: rec.agencyId,
          principalId: rec.principalId,
          jobId: rec.resourceId,
          reasonCode: rec.reasonCode ?? null,
          ms: parseIsoMs(rec.occurredAt),
        });
      }
    }
    for (const [reqId, recs] of byRequestId.entries()) {
      if (recs.length === 1) {
        auditRecordByRequestId.set(reqId, recs[0]);
      }
    }

    const findCrossPrincipalIdentityConflict = () => {
      const membershipToPrincipal = new Map();
      const sessionToPrincipal = new Map();
      const sessionToMembership = new Map();
      for (const roleName of ["viewer", "exporter"]) {
        const b = roleBindingInfo[roleName]?.binding;
        if (b?.principalId && b?.membershipId) {
          membershipToPrincipal.set(b.membershipId, b.principalId);
        }
        if (b?.principalId && b?.sessionId) {
          sessionToPrincipal.set(b.sessionId, b.principalId);
          if (b.membershipId) {
            sessionToMembership.set(b.sessionId, b.membershipId);
          }
        }
      }
      for (const rec of normalizedRecords) {
        const prevMembershipPrincipal = membershipToPrincipal.get(
          rec.membershipId,
        );
        if (
          prevMembershipPrincipal &&
          prevMembershipPrincipal !== rec.principalId
        ) {
          return "audit-membership-principal-conflict";
        }
        membershipToPrincipal.set(rec.membershipId, rec.principalId);
        if (rec.sessionId) {
          const prevSessPrincipal = sessionToPrincipal.get(rec.sessionId);
          if (prevSessPrincipal && prevSessPrincipal !== rec.principalId) {
            return "audit-session-principal-conflict";
          }
          sessionToPrincipal.set(rec.sessionId, rec.principalId);
          const prevSessMembership = sessionToMembership.get(rec.sessionId);
          if (prevSessMembership && prevSessMembership !== rec.membershipId) {
            return "audit-session-principal-conflict";
          }
          sessionToMembership.set(rec.sessionId, rec.membershipId);
        }
      }
      return null;
    };

    const uncorrelatableRecords = normalizedRecords.filter(
      (rec) => rec.requestId === null,
    );
    const findSameJobAuditConflict = () => {
      const recordCounts = new Map();
      const recordScopes = new Map();
      const recordManifests = new Map();
      const auditJobUsageOccurredMs = new Map();
      const auditJobReplayOccurredMs = new Map();
      for (const rec of normalizedRecords) {
        if (
          rec.outcome === "error" &&
          rec.resourceType === "trip_record_export" &&
          rec.action === "export_download" &&
          DOWNLOAD_OWNED_JOB_ERROR_CODES.has(rec.reasonCode ?? "") &&
          typeof rec.resourceId === "string"
        ) {
          const prevOwner = expectedJobOwners.get(rec.resourceId);
          if (prevOwner) {
            if (
              prevOwner.principalId !== rec.principalId ||
              prevOwner.agencyId !== rec.agencyId
            ) {
              return "audit-same-job-owner-mismatch";
            }
          } else {
            expectedJobOwners.set(rec.resourceId, {
              agencyId: rec.agencyId,
              principalId: rec.principalId,
            });
          }
          const recOccurredMs = parseIsoMs(rec.occurredAt);
          recordJobEarliestMs(rec.resourceId, recOccurredMs);
          recordJobEarliestSuccessMs(rec.resourceId, recOccurredMs);
          if (rec.agencyId === expectedAgencyId && recOccurredMs !== null) {
            const prevUsage = auditJobUsageOccurredMs.get(rec.resourceId);
            if (prevUsage === undefined || recOccurredMs < prevUsage) {
              auditJobUsageOccurredMs.set(rec.resourceId, recOccurredMs);
            }
            if (rec.reasonCode === "CONTROLLED_DOWNLOAD_CONTENT_MISMATCH") {
              downloadedJobIds.add(rec.resourceId);
              recordJobDownloadMs(rec.resourceId, recOccurredMs);
              recordMinMap(
                auditJobCompletedDownloadEarliestMs,
                rec.resourceId,
                recOccurredMs,
              );
              recordMaxMap(
                auditJobCompletedDownloadLatestMs,
                rec.resourceId,
                recOccurredMs,
              );
            } else if (rec.reasonCode === "MULTI_TAXI_EXPORT_NOT_READY") {
              recordMaxMap(
                auditJobNotReadyLatestMs,
                rec.resourceId,
                recOccurredMs,
              );
            }
          }
          continue;
        }
        if (
          rec.outcome !== "success" ||
          rec.resourceType !== "trip_record_export" ||
          (rec.action !== "export_create" &&
            rec.action !== "export_status" &&
            rec.action !== "export_download") ||
          typeof rec.resourceId !== "string"
        ) {
          continue;
        }
        const prevOwner = expectedJobOwners.get(rec.resourceId);
        if (prevOwner) {
          if (
            prevOwner.principalId !== rec.principalId ||
            prevOwner.agencyId !== rec.agencyId
          ) {
            return "audit-same-job-owner-mismatch";
          }
        } else {
          expectedJobOwners.set(rec.resourceId, {
            agencyId: rec.agencyId,
            principalId: rec.principalId,
          });
        }
        const recOccurredMs = parseIsoMs(rec.occurredAt);
        recordJobEarliestMs(rec.resourceId, recOccurredMs);
        recordJobEarliestSuccessMs(rec.resourceId, recOccurredMs);
        if (
          rec.agencyId === expectedAgencyId &&
          (rec.action === "export_status" || rec.action === "export_download")
        ) {
          if (recOccurredMs !== null) {
            const prevUsage = auditJobUsageOccurredMs.get(rec.resourceId);
            if (prevUsage === undefined || recOccurredMs < prevUsage) {
              auditJobUsageOccurredMs.set(rec.resourceId, recOccurredMs);
            }
            if (rec.action === "export_status") {
              recordMaxMap(
                auditJobStatusSuccessLatestMs,
                rec.resourceId,
                recOccurredMs,
              );
            }
          }
        }
        if (rec.action === "export_create") {
          if (rec.agencyId === expectedAgencyId && recOccurredMs !== null) {
            recordMaxMap(
              auditJobCreateSuccessLatestMs,
              rec.resourceId,
              recOccurredMs,
            );
          }
          const normRecFilter = normalizeFilterObject(rec.filter);
          if (
            !normRecFilter.valid ||
            !isValidExportScopeObject(normRecFilter.value, {
              allowAuditTruncation: true,
            })
          ) {
            return "audit-same-job-scope-mismatch";
          }
          if (recordScopes.has(rec.resourceId)) {
            if (
              !scopesEqualExact(
                normRecFilter.value,
                recordScopes.get(rec.resourceId),
              )
            ) {
              return "audit-same-job-scope-mismatch";
            }
          } else {
            recordScopes.set(rec.resourceId, normRecFilter.value);
          }
          if (
            rec.agencyId === expectedAgencyId &&
            opJobScopes.has(rec.resourceId) &&
            !auditFilterMatchesScope(
              normRecFilter.value,
              opJobScopes.get(rec.resourceId),
              false,
              { resourceType: "trip_record_export" },
            )
          ) {
            return "audit-same-job-scope-mismatch";
          }
          if (
            rec.agencyId === expectedAgencyId &&
            !expectedJobAuditScopes.has(rec.resourceId)
          ) {
            expectedJobAuditScopes.set(rec.resourceId, normRecFilter.value);
          }
          if (
            !(rec.requestId && nonReplayCreateRequestIds.has(rec.requestId))
          ) {
            const createdInfo = nonReplayCreatedJobs.get(rec.resourceId);
            const isKnownReplayAudit =
              rec.agencyId === expectedAgencyId &&
              recOccurredMs !== null &&
              ((rec.requestId && replayCreateRequestIds.has(rec.requestId)) ||
                (createdInfo?.requestId &&
                  rec.requestId !== createdInfo.requestId));
            if (isKnownReplayAudit) {
              const prevReplay = auditJobReplayOccurredMs.get(rec.resourceId);
              if (prevReplay === undefined || recOccurredMs < prevReplay) {
                auditJobReplayOccurredMs.set(rec.resourceId, recOccurredMs);
              }
            }
            continue;
          }
          const createdInfo = nonReplayCreatedJobs.get(rec.resourceId);
          if (createdInfo) {
            createdInfo.auditOccurredMs = parseIsoMs(rec.occurredAt);
          }
        }
        if (!Number.isSafeInteger(rec.totalCount)) {
          return "audit-same-job-record-count-mismatch";
        }
        if (recordCounts.has(rec.resourceId)) {
          if (recordCounts.get(rec.resourceId) !== rec.totalCount) {
            return "audit-same-job-record-count-mismatch";
          }
        } else {
          recordCounts.set(rec.resourceId, rec.totalCount);
        }
        if (
          rec.agencyId === expectedAgencyId &&
          opJobCounts.has(rec.resourceId) &&
          opJobCounts.get(rec.resourceId) !== rec.totalCount
        ) {
          return "audit-same-job-record-count-mismatch";
        }
        if (rec.agencyId === expectedAgencyId) {
          expectedJobRecordCounts.set(rec.resourceId, rec.totalCount);
        }
        if (rec.action === "export_download") {
          if (rec.agencyId === expectedAgencyId) {
            downloadedJobIds.add(rec.resourceId);
            recordJobDownloadMs(rec.resourceId, recOccurredMs);
            recordMinMap(
              auditJobCompletedDownloadEarliestMs,
              rec.resourceId,
              recOccurredMs,
            );
            recordMaxMap(
              auditJobCompletedDownloadLatestMs,
              rec.resourceId,
              recOccurredMs,
            );
          }
          if (
            rec.rowCount !== rec.totalCount ||
            typeof rec.exportManifestHash !== "string" ||
            !SHA256_RE.test(rec.exportManifestHash)
          ) {
            return "audit-same-job-manifest-hash-mismatch";
          }
          if (recordManifests.has(rec.resourceId)) {
            if (
              recordManifests.get(rec.resourceId) !== rec.exportManifestHash
            ) {
              return "audit-same-job-manifest-hash-mismatch";
            }
          } else {
            recordManifests.set(rec.resourceId, rec.exportManifestHash);
          }
        }
      }
      for (const [jobId, createInfo] of nonReplayCreatedJobs.entries()) {
        if (auditJobUsageOccurredMs.has(jobId)) {
          const usageMs = auditJobUsageOccurredMs.get(jobId);
          if (
            createInfo.auditOccurredMs !== null &&
            usageMs < createInfo.auditOccurredMs - skewMs
          ) {
            return "audit-job-usage-before-create";
          }
          if (
            createInfo.auditOccurredMs === null &&
            createInfo.observedMs !== null &&
            usageMs <
              createInfo.observedMs -
                (skewMs + MAX_OPERATION_RESPONSE_LATENCY_MS)
          ) {
            return "audit-job-usage-before-create";
          }
        }
        if (auditJobReplayOccurredMs.has(jobId)) {
          const replayMs = auditJobReplayOccurredMs.get(jobId);
          if (
            createInfo.auditOccurredMs !== null &&
            replayMs <
              createInfo.auditOccurredMs -
                (skewMs + MAX_OPERATION_RESPONSE_LATENCY_MS)
          ) {
            return "audit-job-usage-before-create";
          }
          if (
            createInfo.auditOccurredMs === null &&
            createInfo.observedMs !== null &&
            replayMs <
              createInfo.observedMs -
                (skewMs + MAX_OPERATION_RESPONSE_LATENCY_MS)
          ) {
            return "audit-job-usage-before-create";
          }
        }
        if (
          createInfo.auditOccurredMs !== null &&
          expectedJobReplayObservedMs.has(jobId) &&
          expectedJobReplayObservedMs.get(jobId) <
            createInfo.auditOccurredMs -
              (skewMs + MAX_OPERATION_RESPONSE_LATENCY_MS)
        ) {
          return "audit-job-usage-before-create";
        }
      }
      for (const denied of ownedJobNotFoundDeniedAudits) {
        const owner = expectedJobOwners.get(denied.jobId);
        if (!owner) continue;
        const earliestSuccess =
          expectedJobEarliestSuccessMs.get(denied.jobId) ?? null;
        const afterSuccess =
          earliestSuccess === null ||
          denied.ms === null ||
          denied.ms >= earliestSuccess - skewMs;
        if (
          owner.agencyId === denied.agencyId &&
          owner.principalId === denied.principalId &&
          afterSuccess
        ) {
          return "audit-owned-job-not-found-contradiction";
        }
        if (denied.reasonCode === "REPORT_JOB_NOT_FOUND" && afterSuccess) {
          return "audit-report-job-not-found-contradiction";
        }
      }
      for (const [
        jobId,
        notReadyAuditMs,
      ] of auditJobNotReadyLatestMs.entries()) {
        if (
          (auditJobCompletedDownloadEarliestMs.has(jobId) &&
            notReadyAuditMs >
              auditJobCompletedDownloadEarliestMs.get(jobId) + skewMs) ||
          (opJobCompletedDownloadEarliestMs.has(jobId) &&
            notReadyAuditMs >
              opJobCompletedDownloadEarliestMs.get(jobId) + skewMs)
        ) {
          return "audit-download-not-ready-after-completed";
        }
      }
      return null;
    };

    const recordInProbeWindow = (rec) => {
      const ms = parseIsoMs(rec.occurredAt);
      return ms !== null && ms >= startMs - skewMs && ms <= endMs + skewMs;
    };

    const viewerCreateDenialOps = operations.filter(
      (op) =>
        op.role === "viewer" &&
        op.action === "export_create" &&
        op.expectedOutcome === "denied",
    );
    const viewerCreateReqIds = new Set(
      viewerCreateDenialOps
        .filter(
          (op) => typeof op.requestId === "string" && op.requestId.length > 0,
        )
        .map((op) => op.requestId),
    );
    const hasUnidentifiedViewerCreateDenial = viewerCreateDenialOps.some(
      (op) => typeof op.requestId !== "string" || op.requestId.length === 0,
    );
    const viewerExportReqIds = new Set(
      operations
        .filter(
          (op) =>
            op.role === "viewer" &&
            EXPORT_ACTIONS.has(op.action) &&
            typeof op.requestId === "string" &&
            op.requestId.length > 0,
        )
        .map((op) => op.requestId),
    );
    const viewerPrincipal =
      roleBindingInfo.viewer?.binding?.principalId ?? null;
    correlatedViewerCreateAuditRecords = normalizedRecords.filter(
      (rec) =>
        (rec.requestId && viewerCreateReqIds.has(rec.requestId)) ||
        (viewerPrincipal &&
          rec.agencyId === expectedAgencyId &&
          rec.principalId === viewerPrincipal &&
          rec.action === "export_create" &&
          rec.outcome === "denied" &&
          recordInProbeWindow(rec) &&
          (hasUnidentifiedViewerCreateDenial || rec.requestId === null)),
    );
    const viewerSuccessfulExportAuditRecords = normalizedRecords.filter(
      (rec) =>
        rec.outcome === "success" &&
        ((rec.requestId && viewerExportReqIds.has(rec.requestId)) ||
          (rec.agencyId === expectedAgencyId &&
            viewerPrincipal &&
            rec.principalId === viewerPrincipal &&
            EXPORT_ACTIONS.has(rec.action) &&
            recordInProbeWindow(rec))),
    );
    correlatedViewerSuccessfulCreateAuditRecords =
      viewerSuccessfulExportAuditRecords.filter(
        (rec) => rec.action === "export_create",
      );

    if (operations.length === 0) {
      const identityConflict = findCrossPrincipalIdentityConflict();
      if (identityConflict) {
        return buildFail(identityConflict);
      }
      if (normalizedRecords.some((rec) => rec.agencyId !== expectedAgencyId)) {
        return buildFail("audit-agency-mismatch");
      }
      if (
        auditCollectedMs !== null &&
        normalizedRecords.some((rec) => {
          const ms = parseIsoMs(rec.occurredAt);
          return ms !== null && auditCollectedMs < ms;
        })
      ) {
        return buildFail("audit-collected-at-before-record");
      }
      if (
        auditWindowBounds !== null &&
        normalizedRecords.some((rec) => {
          const ms = parseIsoMs(rec.occurredAt);
          return (
            ms === null ||
            ms < auditWindowBounds.startMs ||
            ms > auditWindowBounds.endMs
          );
        })
      ) {
        return buildFail("audit-window-does-not-cover-record");
      }
      const sameJobConflict = findSameJobAuditConflict();
      if (sameJobConflict) {
        return buildFail(sameJobConflict);
      }
      if (viewerSuccessfulExportAuditRecords.length > 0) {
        auditStatus = "fail";
        auditReason =
          correlatedViewerSuccessfulCreateAuditRecords.length > 0
            ? "viewer-export-create-succeeded-in-audit-window"
            : "viewer-export-action-succeeded-in-audit-window";
      } else {
        auditStatus = "pending";
        auditReason = "no-observed-operations-to-correlate";
      }
    } else if (normalizedRecords.length === 0 && !isAuditReadbackIncomplete) {
      // A confirmed-complete page (not truncated, and total not greater
      // than the records returned) that still has zero records while real
      // operations need correlating is a genuine absence of audit
      // evidence: fail. A page known to be incomplete (total greater than
      // the records this page returned, or explicitly truncated/
      // incomplete) proves nothing either way about those operations, so
      // it falls through to the per-operation loop below, where an empty
      // byRequestId map on an incomplete readback already resolves each
      // operation to "pending" via the isAuditReadbackIncomplete branch.
      return buildFail("audit-evidence-empty-records");
    } else {
      let anyFailed = false;
      let firstFailReason = null;
      let anyPending = false;
      let firstPendingReason = null;
      const allRecordsUncorrelatable = byRequestId.size === 0;

      for (const op of operations) {
        const opKey = deriveReceiptOperationLabel(op);
        if (!op.requestId) {
          anyPending = true;
          firstPendingReason ??= "correlatable-request-id-missing";
          operationResults.push({
            operationKey: opKey,
            role: op.role,
            action: op.action,
            status: "pending",
            reason: "correlatable-request-id-missing",
          });
          continue;
        }
        if (op.requestIdProvenance !== CONFIRMED_REQUEST_ID_PROVENANCE) {
          anyPending = true;
          firstPendingReason ??= "operation-request-id-provenance-missing";
          operationResults.push({
            operationKey: opKey,
            role: op.role,
            action: op.action,
            status: "pending",
            reason: "operation-request-id-provenance-missing",
          });
          continue;
        }
        const bindingEntry = roleBindingInfo[op.role];
        if (!bindingEntry || bindingEntry.state !== "valid") {
          const reason = bindingEntry?.reason ?? "role-binding-missing";
          anyPending = true;
          firstPendingReason ??= reason;
          operationResults.push({
            operationKey: opKey,
            role: op.role,
            action: op.action,
            status: "pending",
            reason,
          });
          continue;
        }
        if (op.expectedOutcome !== "success" && !op.expectedReasonCode) {
          anyPending = true;
          firstPendingReason ??= "operation-expected-reason-code-missing";
          operationResults.push({
            operationKey: opKey,
            role: op.role,
            action: op.action,
            status: "pending",
            reason: "operation-expected-reason-code-missing",
          });
          continue;
        }
        const matches = byRequestId.get(op.requestId) ?? [];
        if (matches.length === 0) {
          // A page short of `total` (or explicitly marked truncated/
          // incomplete) cannot prove this request-id's record is absent,
          // and an unrelated record found elsewhere on that same
          // incomplete readback cannot be reliably attributed to this
          // operation either: it may simply be an unconnected record,
          // while the real one sits on a page this readback never
          // included. Check incompleteness before considering any
          // uncorrelated candidate as a definite match or mismatch.
          if (isAuditReadbackIncomplete) {
            anyPending = true;
            firstPendingReason ??= "audit-log-readback-truncated";
            operationResults.push({
              operationKey: opKey,
              role: op.role,
              action: op.action,
              status: "pending",
              reason: "audit-log-readback-truncated",
            });
            continue;
          }
          if (uncorrelatableRecords.length > 0) {
            const candidates = uncorrelatableRecords.filter(
              (rec) =>
                rec.action === op.action &&
                rec.resourceType === op.resourceType &&
                rec.principalId === bindingEntry.binding.principalId,
            );
            const candidateResults = candidates.map((rec) => ({
              rec,
              mismatchReason: evaluateSingleOperationAudit(op, rec, {
                expectedAgencyId,
                binding: bindingEntry.binding,
                startMs,
                endMs,
                skewMs,
                auditCollectedMs,
                auditWindowBounds,
              }),
            }));
            const compatible = candidateResults.find(
              (entry) => entry.mismatchReason === null,
            );
            if (compatible) {
              anyPending = true;
              firstPendingReason ??=
                "audit-records-missing-correlatable-request-id";
              operationResults.push({
                operationKey: opKey,
                role: op.role,
                action: op.action,
                status: "pending",
                reason: "audit-records-missing-correlatable-request-id",
              });
              continue;
            }
            if (candidateResults.length > 0) {
              const preferred =
                candidateResults.find(
                  (entry) => entry.rec.outcome === op.expectedOutcome,
                ) ?? candidateResults[0];
              anyFailed = true;
              firstFailReason ??= preferred.mismatchReason;
              const safePreferredAccessId = toSafeReceiptIdentifier(
                preferred.rec.accessId,
                { maxLength: 120 },
              );
              operationResults.push({
                operationKey: opKey,
                role: op.role,
                action: op.action,
                status: "fail",
                reason: preferred.mismatchReason,
                ...(safePreferredAccessId
                  ? { accessId: safePreferredAccessId }
                  : {}),
              });
              continue;
            }
            if (allRecordsUncorrelatable) {
              anyPending = true;
              firstPendingReason ??=
                "audit-records-missing-correlatable-request-id";
              operationResults.push({
                operationKey: opKey,
                role: op.role,
                action: op.action,
                status: "pending",
                reason: "audit-records-missing-correlatable-request-id",
              });
              continue;
            }
          }
          anyFailed = true;
          firstFailReason ??= "missing-audit-record-for-request-id";
          operationResults.push({
            operationKey: opKey,
            role: op.role,
            action: op.action,
            status: "fail",
            reason: "missing-audit-record-for-request-id",
          });
          continue;
        }
        if (matches.length > 1) {
          anyFailed = true;
          firstFailReason ??= "duplicate-audit-record-for-request-id";
          operationResults.push({
            operationKey: opKey,
            role: op.role,
            action: op.action,
            status: "fail",
            reason: "duplicate-audit-record-for-request-id",
          });
          continue;
        }
        const mismatchReason = evaluateSingleOperationAudit(op, matches[0], {
          expectedAgencyId,
          binding: bindingEntry.binding,
          startMs,
          endMs,
          skewMs,
          auditCollectedMs,
          auditWindowBounds,
        });
        const safeAccessId = toSafeReceiptIdentifier(matches[0].accessId, {
          maxLength: 120,
        });
        if (mismatchReason) {
          anyFailed = true;
          firstFailReason ??= mismatchReason;
          operationResults.push({
            operationKey: opKey,
            role: op.role,
            action: op.action,
            status: "fail",
            reason: mismatchReason,
            ...(safeAccessId ? { accessId: safeAccessId } : {}),
          });
        } else if (op.observedAt === undefined || op.observedAt === null) {
          anyPending = true;
          firstPendingReason ??= "operation-observed-at-missing";
          operationResults.push({
            operationKey: opKey,
            role: op.role,
            action: op.action,
            status: "pending",
            reason: "operation-observed-at-missing",
            ...(safeAccessId ? { accessId: safeAccessId } : {}),
          });
        } else {
          operationResults.push({
            operationKey: opKey,
            role: op.role,
            action: op.action,
            status: "verified",
            ...(safeAccessId ? { accessId: safeAccessId } : {}),
            routeKey: matches[0].routeKey,
            outcome: matches[0].outcome,
          });
        }
      }

      if (anyFailed) {
        auditStatus = "fail";
        auditReason = firstFailReason;
      } else {
        const identityConflict = findCrossPrincipalIdentityConflict();
        if (identityConflict) {
          return buildFail(identityConflict);
        }
        if (
          normalizedRecords.some((rec) => rec.agencyId !== expectedAgencyId)
        ) {
          return buildFail("audit-agency-mismatch");
        }
        if (
          auditCollectedMs !== null &&
          normalizedRecords.some((rec) => {
            const ms = parseIsoMs(rec.occurredAt);
            return ms !== null && auditCollectedMs < ms;
          })
        ) {
          return buildFail("audit-collected-at-before-record");
        }
        if (auditCollectedMs !== null) {
          for (const op of operations) {
            if (op.observedAt !== undefined && op.observedAt !== null) {
              const obsMs = parseIsoMs(op.observedAt);
              if (obsMs !== null && auditCollectedMs < obsMs) {
                return buildFail("audit-collected-at-before-operation");
              }
            }
          }
        }
        if (
          auditWindowBounds !== null &&
          normalizedRecords.some((rec) => {
            const ms = parseIsoMs(rec.occurredAt);
            return (
              ms === null ||
              ms < auditWindowBounds.startMs ||
              ms > auditWindowBounds.endMs
            );
          })
        ) {
          return buildFail("audit-window-does-not-cover-record");
        }
        const sameJobConflict = findSameJobAuditConflict();
        if (sameJobConflict) {
          return buildFail(sameJobConflict);
        }
        if (viewerSuccessfulExportAuditRecords.length > 0) {
          auditStatus = "fail";
          auditReason =
            correlatedViewerSuccessfulCreateAuditRecords.length > 0
              ? "viewer-export-create-succeeded-in-audit-window"
              : "viewer-export-action-succeeded-in-audit-window";
        } else if (isAuditReadbackIncomplete) {
          auditStatus = "pending";
          auditReason = "audit-log-readback-truncated";
        } else if (anyPending) {
          auditStatus = "pending";
          auditReason = firstPendingReason;
        } else if (auditCollectedMs === null) {
          auditStatus = "pending";
          auditReason = "audit-collected-at-missing";
        } else {
          auditStatus = "verified";
        }
      }
    }
  }

  const persistence = evaluatePersistenceEvidence({
    persistenceEvidence,
    expectedRuntimeSha,
    expectedDefinitionSha: resolvedDefinitionSha,
    expectedAgencyId,
    startMs,
    endMs,
    skewMs,
    roleBindingInfo,
    operations,
    auditStatus,
    correlatedViewerCreateAuditRecords,
    correlatedViewerSuccessfulCreateAuditRecords,
    expectedJobRecordCounts,
    expectedJobScopes,
    expectedJobAuditScopes,
    expectedJobOwners,
    expectedJobEarliestMs,
    downloadedJobIds,
    expectedJobDownloadMs,
    opJobCompletedDownloadLatestMs,
    auditJobCompletedDownloadLatestMs,
    opJobStatusSuccessLatestMs,
    auditJobStatusSuccessLatestMs,
    opJobCreateSuccessLatestMs,
    auditJobCreateSuccessLatestMs,
    opJobNotReadyLatestMs,
    auditJobNotReadyLatestMs,
    nonReplayCreatedJobs,
    operationByRequestId,
    auditRecordByRequestId,
    ownedJobNotFoundDeniedOps,
    ownedJobNotFoundDeniedAudits,
  });

  const finalStatus =
    auditStatus === "fail" || persistence.status === "fail"
      ? "fail"
      : auditStatus === "pending" || persistence.status === "pending"
        ? "pending"
        : "pass";

  const finalReason =
    finalStatus === "fail"
      ? auditStatus === "fail"
        ? auditReason
        : persistence.reason
      : finalStatus === "pending"
        ? auditStatus === "pending"
          ? auditReason
          : persistence.reason
        : null;

  const result = {
    status: finalStatus,
    ...(finalReason ? { reason: finalReason } : {}),
    expectedRuntimeSha,
    ...(expectedDefinitionSha ? { expectedDefinitionSha } : {}),
    expectedAgencyId,
    auditStatus,
    ...(auditReason ? { auditReason } : {}),
    persistenceStatus: persistence.status,
    viewerNoJobCreatedPersistence: persistence,
    correlatedOperationCount: operationResults.filter(
      (item) => item.status === "verified",
    ).length,
    totalOperationCount: operations.length,
    operationResults,
  };
  assertNoSensitiveReceiptFields(result);
  return result;
}

export function loadAgencyAccessAuditEvidenceFromEnv(env = process.env) {
  const path = readOptionalString(env?.[AUDIT_EVIDENCE_ENV_VAR]);
  if (!path) return { provided: false, bundle: null, error: null };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!isPlainObject(parsed)) {
      return {
        provided: true,
        bundle: null,
        error: "audit-evidence-bundle-unreadable",
      };
    }
    return { provided: true, bundle: parsed, error: null };
  } catch {
    return {
      provided: true,
      bundle: null,
      error: "audit-evidence-bundle-unreadable",
    };
  }
}

export function evaluatePlatformAdminAuditCheck(
  cfg,
  observedContext = {},
  env = process.env,
) {
  const safeRuntimeSha =
    typeof cfg?.runtimeSha === "string" && SHA40_RE.test(cfg.runtimeSha)
      ? cfg.runtimeSha
      : null;
  const safeAgencyId =
    typeof cfg?.fixture?.agencyId === "string" &&
    SAFE_ID_RE.test(cfg.fixture.agencyId)
      ? cfg.fixture.agencyId
      : null;

  const loaded = loadAgencyAccessAuditEvidenceFromEnv(env);
  if (loaded.error) {
    return {
      status: "fail",
      reason: loaded.error,
      expectedRuntimeSha: safeRuntimeSha,
      expectedAgencyId: safeAgencyId,
      auditStatus: "fail",
      persistenceStatus: "fail",
      correlatedOperationCount: 0,
      totalOperationCount: Array.isArray(observedContext.operations)
        ? observedContext.operations.length
        : 0,
      operationResults: [],
    };
  }
  const bundle = loaded.bundle;
  if (bundle != null && findSensitiveReceiptLeaks(bundle).length > 0) {
    return {
      status: "fail",
      reason: "sensitive-field-detected-in-receipt",
      expectedRuntimeSha: safeRuntimeSha,
      expectedAgencyId: safeAgencyId,
      auditStatus: "fail",
      persistenceStatus: "fail",
      correlatedOperationCount: 0,
      totalOperationCount: Array.isArray(observedContext.operations)
        ? observedContext.operations.length
        : 0,
      operationResults: [],
    };
  }

  if (bundle != null && safeRuntimeSha !== null) {
    const bundleVersionErr = checkVersionPair(
      bundle,
      safeRuntimeSha,
      cfg?.definitionSha ?? null,
      "audit-evidence-bundle",
    );
    if (bundleVersionErr) {
      return {
        status: "fail",
        reason: bundleVersionErr,
        expectedRuntimeSha: safeRuntimeSha,
        expectedAgencyId: safeAgencyId,
        auditStatus: "fail",
        persistenceStatus: "fail",
        correlatedOperationCount: 0,
        totalOperationCount: Array.isArray(observedContext.operations)
          ? observedContext.operations.length
          : 0,
        operationResults: [],
      };
    }
  }

  const observedOperations = Array.isArray(observedContext.operations)
    ? observedContext.operations
    : [];
  const observedRoleBindings = isPlainObject(observedContext.roleBindings)
    ? observedContext.roleBindings
    : {};

  const evaluation = evaluateAgencyAccessAuditEvidence({
    expectedRuntimeSha: cfg?.runtimeSha,
    expectedDefinitionSha: cfg?.definitionSha ?? null,
    expectedAgencyId: cfg?.fixture?.agencyId,
    window: observedContext.window,
    roleBindings: observedRoleBindings,
    operations: observedOperations,
    auditEvidence: bundle?.auditEvidence ?? null,
    persistenceEvidence: bundle?.persistenceEvidence ?? null,
  });
  const bundleDefSha =
    cfg?.definitionSha == null ? readValidatedDefinitionSha(bundle) : null;
  if (evaluation.status !== "fail" && bundleDefSha !== null) {
    const bundleScopedCheck = evaluateAgencyAccessAuditEvidence({
      expectedRuntimeSha: cfg?.runtimeSha,
      expectedDefinitionSha: bundleDefSha,
      expectedAgencyId: cfg?.fixture?.agencyId,
      window: observedContext.window,
      roleBindings: observedRoleBindings,
      operations: observedOperations,
      auditEvidence: bundle?.auditEvidence ?? null,
      persistenceEvidence: bundle?.persistenceEvidence ?? null,
    });
    if (bundleScopedCheck.status === "fail") {
      return bundleScopedCheck;
    }
  }
  return evaluation;
}
