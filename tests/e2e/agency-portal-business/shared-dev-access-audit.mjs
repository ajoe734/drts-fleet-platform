// De-identified agency access audit and persistence correlation verifier.
// Evaluates same-SHA AgencyAccessLogRecord evidence and authoritative export
// job persistence readback without secrets, network calls, or local servers.
import { readFileSync } from "node:fs";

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
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const SAFE_OP_KEY_RE = /^[A-Za-z0-9:_-]{1,120}$/;
const SAFE_TOKEN_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;
const SAFE_REASON_CODE_RE = /^[A-Z][A-Z0-9_]{1,99}$/;
const SAFE_ROUTE_KEY_RE = /^[A-Za-z0-9:_-]{1,120}$/;
const DEFAULT_WINDOW_SKEW_MS = 5000;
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
const EXPORT_ACTIONS = new Set([
  "export_preview",
  "export_create",
  "export_status",
  "export_download",
]);
const NOT_FOUND_REASON_CODES = new Set([
  "MULTI_TAXI_EXPORT_JOB_NOT_FOUND",
  "AGENCY_TRIP_RECORD_NOT_FOUND",
]);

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
  "nationalid",
  "address",
  "rawcsv",
  "csvcontent",
  "rawbody",
  "storagestate",
  "idempotencykey",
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
]);

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const BEARER_RE = /\bBearer\s+\S+/i;
const JWT_RE =
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/;
const SIGNED_QUERY_RE =
  /[?&](?:signature|sig|X-Goog-Signature|X-Goog-Credential|access_token)=/i;
const RAW_CSV_HEADER_RE = /\brecordId,orderId,tripId\b/;
const IPV4_RE =
  /(?<![\d.])((?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d))(?:\/(\d{1,2}))?(?![\d.])/g;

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

function readOptionalString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseIsoMs(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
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

function stringHasSensitivePattern(text) {
  if (EMAIL_RE.test(text)) return "email-pattern";
  if (BEARER_RE.test(text)) return "bearer-pattern";
  if (JWT_RE.test(text)) return "jwt-pattern";
  if (SIGNED_QUERY_RE.test(text)) return "signed-url-pattern";
  if (RAW_CSV_HEADER_RE.test(text)) return "raw-csv-pattern";
  if (hasUnmaskedIpv4(text)) return "unmasked-ipv4-pattern";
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
  const agencyId = readOptionalString(identity.agency_id ?? identity.agencyId);
  const principalId = readOptionalString(
    identity.principal_id ??
      identity.principalId ??
      identity.actor_id ??
      identity.actorId,
  );
  const membershipId = readOptionalString(
    identity.membership_id ?? identity.membershipId,
  );
  const sessionId = readOptionalString(
    identity.session_id ?? identity.sessionId,
  );
  const roles = (Array.isArray(identity.roles) ? identity.roles : []).filter(
    (entry) => typeof entry === "string" && /^agency_[a-z0-9_]+$/.test(entry),
  );
  const binding = {
    role,
    agencyId,
    principalId,
    membershipId,
    sessionId,
    roles,
  };
  assertNoSensitiveReceiptFields(binding);
  return binding;
}

function sanitizeFilterInput(filter) {
  if (!isPlainObject(filter)) return {};
  const out = {};
  for (const [k, v] of Object.entries(filter)) {
    if (
      v === null ||
      typeof v === "string" ||
      typeof v === "number" ||
      typeof v === "boolean"
    ) {
      out[snakeToCamel(k)] = v;
    }
  }
  return out;
}

export function buildViewerExportRefusalReceipt({
  agencyId,
  scope = {},
  preview,
  create,
  persistenceResult = null,
}) {
  if (typeof agencyId !== "string" || !SAFE_ID_RE.test(agencyId)) {
    throw new Error("invalid-agency-id");
  }
  const sanitizedScope = sanitizeFilterInput(scope);
  const previewReqId = isPlainObject(preview?.requestIdInfo)
    ? preview.requestIdInfo
    : {
        requestId: null,
        provenance: "unavailable-bff-proxy-strips-x-request-id",
      };
  const createReqId = isPlainObject(create?.requestIdInfo)
    ? create.requestIdInfo
    : {
        requestId: null,
        provenance: "unavailable-bff-proxy-strips-x-request-id",
      };
  if (
    typeof previewReqId.provenance !== "string" ||
    !ALL_REQUEST_ID_PROVENANCES.has(previewReqId.provenance) ||
    typeof createReqId.provenance !== "string" ||
    !ALL_REQUEST_ID_PROVENANCES.has(createReqId.provenance)
  ) {
    throw new Error("invalid-request-id-provenance");
  }

  const previewStatus = preview?.status ?? 403;
  const createStatus = create?.status ?? 403;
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

  const previewErrorCode = readOptionalString(preview?.errorCode);
  const createErrorCode = readOptionalString(create?.errorCode);
  if (
    (previewErrorCode !== null &&
      !SAFE_REASON_CODE_RE.test(previewErrorCode)) ||
    (createErrorCode !== null && !SAFE_REASON_CODE_RE.test(createErrorCode))
  ) {
    throw new Error("invalid-error-code");
  }

  const previewObservedAt =
    parseIsoMs(preview?.observedAt) !== null
      ? preview.observedAt
      : new Date().toISOString();
  const createObservedAt =
    parseIsoMs(create?.observedAt) !== null
      ? create.observedAt
      : new Date().toISOString();

  const bffProxyDenial =
    (previewErrorCode && BFF_PROXY_ERROR_CODES.has(previewErrorCode)) ||
    (createErrorCode && BFF_PROXY_ERROR_CODES.has(createErrorCode));

  const persistenceVerification = persistenceResult
    ? { ...persistenceResult }
    : {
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

  const status = bffProxyDenial
    ? "fail"
    : persistenceVerification.status === "fail"
      ? "fail"
      : persistenceVerification.status === "verified"
        ? "pass"
        : "pending";

  const receipt = {
    status,
    ...(bffProxyDenial
      ? { reason: "bff-proxy-denial-not-api-scope-refusal" }
      : {}),
    role: "viewer",
    agencyId,
    scope: sanitizedScope,
    previewStatus,
    createStatus,
    observedRefusal: {
      status: bffProxyDenial ? "fail" : "verified",
      ...(bffProxyDenial
        ? { reason: "bff-proxy-denial-not-api-scope-refusal" }
        : {}),
      preview: {
        action: "export_preview",
        resourceType: "trip_record_export",
        httpStatus: previewStatus,
        expectedOutcome: "denied",
        errorCode: previewErrorCode,
        observedAt: previewObservedAt,
        requestId: previewReqId.requestId ?? null,
        requestIdProvenance: previewReqId.provenance,
        forbiddenAlertVerified: true,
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
        uiJobIdDisplayed: false,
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
    scope: sanitizeFilterInput(scope),
    ...safeCsvFacts,
    operations: Array.isArray(operations) ? operations : [],
  };
  assertNoSensitiveReceiptFields(receipt);
  return receipt;
}

function readDualField(raw, camelKey, snakeKey) {
  const hasCamel = Object.prototype.hasOwnProperty.call(raw, camelKey);
  const hasSnake = Object.prototype.hasOwnProperty.call(raw, snakeKey);
  if (hasCamel && hasSnake) {
    if (JSON.stringify(raw[camelKey]) !== JSON.stringify(raw[snakeKey])) {
      return { conflict: true, value: undefined };
    }
    return { conflict: false, value: raw[camelKey] };
  }
  return {
    conflict: false,
    value: hasCamel ? raw[camelKey] : raw[snakeKey],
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

  for (const [camel, snake, required] of specs) {
    const res = readDualField(raw, camel, snake);
    if (res.conflict) {
      return { valid: false, reason: "invalid-access-log-contract" };
    }
    if (required && res.value === undefined) {
      return { valid: false, reason: "invalid-access-log-contract" };
    }
    fields[camel] = res.value === undefined ? null : res.value;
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
      fields[optStrKey] = readOptionalString(fields[optStrKey]);
    }
  }
  if (fields.reasonCode && !SAFE_REASON_CODE_RE.test(fields.reasonCode)) {
    return { valid: false, reason: "invalid-access-log-contract" };
  }
  if (fields.resourceId && !SAFE_TOKEN_ID_RE.test(fields.resourceId)) {
    return { valid: false, reason: "invalid-access-log-contract" };
  }
  if (
    fields.requestId &&
    (fields.requestId.length > 100 || !SAFE_TOKEN_ID_RE.test(fields.requestId))
  ) {
    return { valid: false, reason: "invalid-access-log-contract" };
  }
  if (fields.sourceIpPrefix && hasUnmaskedIpv4(fields.sourceIpPrefix)) {
    return { valid: false, reason: "sensitive-field-detected-in-receipt" };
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
      typeof fv !== "number" &&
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
  if (requireRuntimeSha || container.runtimeSha !== undefined) {
    if (
      typeof container.runtimeSha !== "string" ||
      container.runtimeSha !== expectedRuntimeSha
    ) {
      return `${prefix}-runtime-sha-mismatch`;
    }
  }
  if (expectedDefinitionSha && container.definitionSha !== undefined) {
    if (
      typeof container.definitionSha !== "string" ||
      container.definitionSha !== expectedDefinitionSha
    ) {
      return `${prefix}-definition-sha-mismatch`;
    }
  }
  return null;
}

function windowCovers(outerWindow, innerStartMs, innerEndMs) {
  if (!isPlainObject(outerWindow)) return false;
  const startKey = outerWindow.startedAt !== undefined ? "startedAt" : "from";
  const endKey = outerWindow.finishedAt !== undefined ? "finishedAt" : "to";
  const startMs = parseIsoMs(outerWindow[startKey]);
  const endMs = parseIsoMs(outerWindow[endKey]);
  if (startMs === null || endMs === null || startMs > endMs) return false;
  return startMs <= innerStartMs && endMs >= innerEndMs;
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
  if (binding.agencyId !== undefined && binding.agencyId !== null) {
    if (
      typeof binding.agencyId !== "string" ||
      !SAFE_ID_RE.test(binding.agencyId) ||
      binding.agencyId !== expectedAgencyId
    ) {
      return {
        state: "invalid",
        reason: `${roleName}-agency-binding-mismatch`,
        binding: null,
      };
    }
  }
  for (const idField of ["principalId", "membershipId", "sessionId"]) {
    if (
      binding[idField] !== undefined &&
      binding[idField] !== null &&
      !readOptionalString(binding[idField])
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

  const principalId = readOptionalString(binding.principalId);
  const membershipId = readOptionalString(binding.membershipId);
  const sessionId = readOptionalString(binding.sessionId);
  const hasAgency = binding.agencyId === expectedAgencyId;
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
    op.operationKey !== undefined &&
    op.operationKey !== null &&
    (typeof op.operationKey !== "string" ||
      !SAFE_OP_KEY_RE.test(op.operationKey))
  ) {
    return "invalid-operation-key";
  }
  if (op.agencyId !== undefined && op.agencyId !== null) {
    if (
      typeof op.agencyId !== "string" ||
      !SAFE_ID_RE.test(op.agencyId) ||
      op.agencyId !== expectedAgencyId
    ) {
      return "operation-agency-mismatch";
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
  const isGuardDenial =
    op.expectedOutcome === "denied" &&
    (op.denialLayer === "guard" ||
      isViewerExport ||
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
    } else if (NOT_FOUND_REASON_CODES.has(op.expectedReasonCode ?? "")) {
      if (op.httpStatus !== 404) return "operation-http-status-mismatch";
    } else if (op.httpStatus !== 403 && op.httpStatus !== 404) {
      return "operation-http-status-mismatch";
    }
  } else {
    if (op.httpStatus < 400 || op.httpStatus === 403 || op.httpStatus === 404) {
      return "operation-http-status-mismatch";
    }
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

  if (
    op.expectedFilter !== undefined &&
    op.expectedFilter !== null &&
    !isPlainObject(op.expectedFilter)
  ) {
    return "invalid-operation-expected-filter";
  }
  const mustHaveEmptyFilter =
    isGuardDenial ||
    op.action === "export_status" ||
    op.action === "export_download" ||
    op.action === "detail";
  if (mustHaveEmptyFilter) {
    if (op.expectedFilter != null) {
      const nonEmptyEntries = Object.entries(op.expectedFilter).filter(
        ([, v]) => v !== null && v !== undefined,
      );
      if (nonEmptyEntries.length > 0) {
        return "invalid-operation-expected-filter";
      }
    }
  } else if (!isPlainObject(op.expectedFilter)) {
    return "operation-expected-filter-missing";
  }

  if (op.expectedOutcome === "success") {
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

  if (op.observedAt !== undefined) {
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

function filtersMatch(actualFilter, expectedFilter, requireEmpty) {
  const actualEntries = Object.entries(actualFilter).filter(
    ([, v]) => v !== null && v !== undefined,
  );
  if (requireEmpty) {
    return actualEntries.length === 0;
  }
  if (expectedFilter == null) return true;
  const expectedNorm = sanitizeFilterInput(expectedFilter);
  const expectedEntries = Object.entries(expectedNorm).filter(
    ([, v]) => v !== null && v !== undefined,
  );
  const actualMap = new Map(actualEntries.map(([k, v]) => [k, String(v)]));
  if (actualMap.size !== expectedEntries.length) return false;
  for (const [k, v] of expectedEntries) {
    const expectedStr =
      typeof v === "string" && v.length > 64 ? v.slice(0, 64) : String(v);
    if (actualMap.get(k) !== expectedStr) return false;
  }
  return true;
}

function evaluateSingleOperationAudit(
  op,
  record,
  { expectedAgencyId, binding, startMs, endMs, skewMs },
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
    if (
      op.expectedReasonCode !== undefined &&
      op.expectedReasonCode !== null &&
      record.reasonCode !== op.expectedReasonCode
    ) {
      return "audit-reason-code-mismatch";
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
  if (!filtersMatch(record.filter, op.expectedFilter, mustHaveEmptyFilter)) {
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
  roleBindingInfo,
  operations,
  auditStatus,
}) {
  const viewerCreateDenials = operations.filter(
    (op) =>
      op.role === "viewer" &&
      op.action === "export_create" &&
      op.expectedOutcome === "denied",
  );
  const hasViewerCreateDenial = viewerCreateDenials.length > 0;
  if (!hasViewerCreateDenial && persistenceEvidence == null) {
    return {
      status: "not-applicable",
      authoritativeNoJobCreatedVerified: false,
      reason: "no-viewer-export-create-refusal-observed",
    };
  }
  if (persistenceEvidence == null) {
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
  const versionErr = checkVersionPair(
    persistenceEvidence,
    expectedRuntimeSha,
    expectedDefinitionSha,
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
  if (persistenceEvidence.agencyId !== expectedAgencyId) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-evidence-agency-mismatch",
    };
  }
  const hasCollectedAt =
    persistenceEvidence.collectedAt !== undefined &&
    persistenceEvidence.collectedAt !== null;
  const collectedAtMs = hasCollectedAt
    ? parseIsoMs(persistenceEvidence.collectedAt)
    : null;
  if (hasCollectedAt && collectedAtMs === null) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "invalid-persistence-collected-at",
    };
  }
  if (
    persistenceEvidence.window !== undefined &&
    persistenceEvidence.window !== null &&
    !windowCovers(persistenceEvidence.window, startMs, endMs)
  ) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-window-does-not-cover-probe",
    };
  }
  if (!Array.isArray(persistenceEvidence.jobs)) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "invalid-persistence-jobs-array",
    };
  }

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

  for (const job of persistenceEvidence.jobs) {
    if (!isPlainObject(job)) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-job-entry",
      };
    }
    if (typeof job.jobId !== "string" || !SAFE_TOKEN_ID_RE.test(job.jobId)) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-job-entry",
      };
    }
    const agencyValues = [
      job.agencyId,
      job.multiTaxiTripExport?.agencyId,
    ].filter((v) => v !== undefined && v !== null);
    if (
      agencyValues.length === 0 ||
      agencyValues.some((v) => v !== expectedAgencyId)
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-evidence-agency-mismatch",
      };
    }
    const rawPrincipalCandidates = [
      job.multiTaxiTripExport?.requestedByActorId,
      job.requestedByActorId,
      job.requestedByPrincipalId,
      job.actorId,
      job.principalId,
    ];
    const presentPrincipals = [];
    for (const candidate of rawPrincipalCandidates) {
      if (candidate === undefined || candidate === null) continue;
      const normalized = readOptionalString(candidate);
      if (!normalized) {
        return {
          status: "fail",
          authoritativeNoJobCreatedVerified: false,
          reason: "invalid-persistence-job-entry",
        };
      }
      presentPrincipals.push(normalized);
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
    const jobReqId = readOptionalString(job.requestId);
    if (
      (viewerPrincipalId && jobPrincipal === viewerPrincipalId) ||
      (jobReqId && viewerRefusalRequestIds.has(jobReqId))
    ) {
      unexpectedJobs.push(job.jobId);
    }
    const exporterCreateOps = operations.filter(
      (op) =>
        op.role === "exporter" &&
        op.action === "export_create" &&
        op.expectedOutcome === "success" &&
        op.expectedResourceId &&
        op.expectedResourceId === job.jobId,
    );
    if (
      exporterCreateOps.length > 0 &&
      exporterPrincipalId &&
      jobPrincipal !== exporterPrincipalId
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-exporter-job-principal-mismatch",
      };
    }
  }

  if (unexpectedJobs.length > 0) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "viewer-refusal-created-persistent-export-job",
      unexpectedJobCount: unexpectedJobs.length,
      unexpectedJobIds: unexpectedJobs,
    };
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

  const denialObservedMs = viewerCreateDenials.map((op) =>
    parseIsoMs(op.observedAt),
  );
  const allDenialsHaveObservedAt = denialObservedMs.every((ms) => ms !== null);
  const minCollectedAtMs = allDenialsHaveObservedAt
    ? Math.max(startMs, ...denialObservedMs)
    : endMs;
  if (collectedAtMs < minCollectedAtMs) {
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

  if (persistenceEvidence.queryScope == null) {
    return {
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-readback-query-scope-missing",
      missingEvidence: ["persistence-readback-query-scope"],
    };
  }
  if (!isPlainObject(persistenceEvidence.queryScope)) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "invalid-persistence-query-scope",
    };
  }

  const qs = persistenceEvidence.queryScope;
  if (qs.truncated === true || qs.complete === false) {
    return {
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-readback-truncated",
      missingEvidence: ["complete-persistence-readback"],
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
  if (
    typeof qs.source !== "string" ||
    !ALLOWED_PERSISTENCE_SOURCES.has(qs.source)
  ) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-query-scope-source-untrusted",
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
  if (qs.jobType !== PERSISTENCE_JOB_TYPE) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-query-scope-job-type-mismatch",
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
  if (qs.agencyId !== expectedAgencyId) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-query-scope-agency-mismatch",
    };
  }

  const hasActorScope = qs.actorScope != null;
  const hasRequestedActorId = qs.requestedByActorId != null;
  const hasRequestedActorIds = qs.requestedByActorIds != null;
  if (hasActorScope && qs.actorScope !== "all-agency-actors") {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-query-scope-viewer-mismatch",
    };
  }
  if (
    hasRequestedActorId &&
    (typeof qs.requestedByActorId !== "string" ||
      qs.requestedByActorId !== viewerPrincipalId)
  ) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "persistence-query-scope-viewer-mismatch",
    };
  }
  if (hasRequestedActorIds) {
    if (
      !Array.isArray(qs.requestedByActorIds) ||
      !qs.requestedByActorIds.every((id) => Boolean(readOptionalString(id))) ||
      !qs.requestedByActorIds.includes(viewerPrincipalId)
    ) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-query-scope-viewer-mismatch",
      };
    }
  }
  if (
    hasRequestedActorId &&
    hasRequestedActorIds &&
    !qs.requestedByActorIds.includes(qs.requestedByActorId)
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
  const startMs = parseIsoMs(window?.startedAt);
  const endMs = parseIsoMs(window?.finishedAt);
  if (startMs === null || endMs === null || startMs > endMs) {
    return buildFail("invalid-probe-window");
  }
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

  if (!Array.isArray(operations)) {
    return buildFail("invalid-operations-list");
  }
  const seenOpRequestIds = new Set();
  for (const op of operations) {
    const opErr = validateOperationExpectations(op, {
      expectedRuntimeSha,
      expectedDefinitionSha,
      expectedAgencyId,
      startMs,
      endMs,
      skewMs,
    });
    if (opErr) return buildFail(opErr);
    if (op.requestId !== null && op.requestId !== undefined) {
      if (seenOpRequestIds.has(op.requestId)) {
        return buildFail("duplicate-operation-request-id");
      }
      seenOpRequestIds.add(op.requestId);
    }
  }

  let auditStatus = "pending";
  let auditReason = null;
  let operationResults = [];

  if (auditEvidence == null) {
    if (operations.length === 0) {
      auditStatus = "pending";
      auditReason = "no-observed-operations-to-correlate";
    } else {
      auditStatus = "pending";
      auditReason = "platform-admin-audit-evidence-not-provided";
      operationResults = operations.map((op) => ({
        operationKey: op.operationKey ?? `${op.role}:${op.action}`,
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
      expectedDefinitionSha,
      "audit-evidence",
      { requireRuntimeSha: true },
    );
    if (auditVersionErr) {
      return buildFail(auditVersionErr);
    }
    if (
      auditEvidence.agencyId !== undefined &&
      auditEvidence.agencyId !== expectedAgencyId
    ) {
      return buildFail("audit-evidence-agency-mismatch");
    }
    if (
      auditEvidence.collectedAt !== undefined &&
      auditEvidence.collectedAt !== null
    ) {
      const auditCollectedMs = parseIsoMs(auditEvidence.collectedAt);
      if (auditCollectedMs === null) {
        return buildFail("invalid-audit-collected-at");
      }
      if (auditCollectedMs < startMs) {
        return buildFail("audit-collected-at-before-probe");
      }
    }
    if (
      auditEvidence.window !== undefined &&
      !windowCovers(auditEvidence.window, startMs, endMs)
    ) {
      return buildFail("audit-window-does-not-cover-probe");
    }
    if (!Array.isArray(auditEvidence.records)) {
      return buildFail("invalid-audit-records-array");
    }

    const normalizedRecords = [];
    const seenAccessIds = new Set();
    const byRequestId = new Map();

    for (const rawRecord of auditEvidence.records) {
      const normalized = normalizeAccessLogRecord(rawRecord);
      if (!normalized.valid) {
        return buildFail(normalized.reason);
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
    }

    if (operations.length === 0) {
      auditStatus = "pending";
      auditReason = "no-observed-operations-to-correlate";
    } else if (normalizedRecords.length === 0) {
      return buildFail("audit-evidence-empty-records");
    } else {
      let anyFailed = false;
      let firstFailReason = null;
      let anyPending = false;
      let firstPendingReason = null;

      for (const op of operations) {
        const opKey = op.operationKey ?? `${op.role}:${op.action}`;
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
            accessId: matches[0].accessId,
          });
        } else {
          operationResults.push({
            operationKey: opKey,
            role: op.role,
            action: op.action,
            status: "verified",
            accessId: matches[0].accessId,
            routeKey: matches[0].routeKey,
            outcome: matches[0].outcome,
          });
        }
      }

      if (anyFailed) {
        auditStatus = "fail";
        auditReason = firstFailReason;
      } else if (anyPending) {
        auditStatus = "pending";
        auditReason = firstPendingReason;
      } else {
        auditStatus = "verified";
      }
    }
  }

  const persistence = evaluatePersistenceEvidence({
    persistenceEvidence,
    expectedRuntimeSha,
    expectedDefinitionSha,
    expectedAgencyId,
    startMs,
    endMs,
    roleBindingInfo,
    operations,
    auditStatus,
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

  const observedOperations = Array.isArray(observedContext.operations)
    ? observedContext.operations
    : [];
  const observedRoleBindings = isPlainObject(observedContext.roleBindings)
    ? observedContext.roleBindings
    : {};

  return evaluateAgencyAccessAuditEvidence({
    expectedRuntimeSha: cfg?.runtimeSha,
    expectedDefinitionSha: cfg?.definitionSha ?? null,
    expectedAgencyId: cfg?.fixture?.agencyId,
    window: observedContext.window,
    roleBindings: observedRoleBindings,
    operations: observedOperations,
    auditEvidence: bundle?.auditEvidence ?? null,
    persistenceEvidence: bundle?.persistenceEvidence ?? null,
  });
}
