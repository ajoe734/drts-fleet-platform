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
const DEFAULT_WINDOW_SKEW_MS = 5000;
const GUARD_DENIAL_CODES = new Set(["AUTH_SCOPE_DENIED", "AUTH_REALM_DENIED"]);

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
      if (FORBIDDEN_NORMALIZED_KEYS.has(normalizeKey(k))) {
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
  const sanitizedScope = sanitizeFilterInput(scope);
  const previewReqId = preview?.requestIdInfo ?? {
    requestId: null,
    provenance: "unavailable-bff-proxy-strips-x-request-id",
  };
  const createReqId = create?.requestIdInfo ?? {
    requestId: null,
    provenance: "unavailable-bff-proxy-strips-x-request-id",
  };
  const previewObservedAt = preview?.observedAt ?? new Date().toISOString();
  const createObservedAt = create?.observedAt ?? new Date().toISOString();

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
      expectedReasonCode: preview?.errorCode ?? "AUTH_SCOPE_DENIED",
      denialLayer:
        preview?.errorCode && GUARD_DENIAL_CODES.has(preview.errorCode)
          ? "guard"
          : undefined,
      expectedResourceId: null,
      expectedFilter: sanitizedScope,
      expectedRowCount: null,
      expectedTotalCount: null,
      expectedManifestHash: null,
      httpStatus: preview?.status ?? 403,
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
      expectedReasonCode: create?.errorCode ?? "AUTH_SCOPE_DENIED",
      denialLayer:
        create?.errorCode && GUARD_DENIAL_CODES.has(create.errorCode)
          ? "guard"
          : undefined,
      expectedResourceId: null,
      expectedFilter: sanitizedScope,
      expectedRowCount: null,
      expectedTotalCount: null,
      expectedManifestHash: null,
      httpStatus: create?.status ?? 403,
      requestId: createReqId.requestId ?? null,
      requestIdProvenance: createReqId.provenance,
      observedAt: createObservedAt,
    },
  ];

  const status =
    persistenceVerification.status === "fail"
      ? "fail"
      : persistenceVerification.status === "verified"
        ? "pass"
        : "pending";

  const receipt = {
    status,
    role: "viewer",
    agencyId,
    previewStatus: preview?.status ?? 403,
    createStatus: create?.status ?? 403,
    observedRefusal: {
      status: "verified",
      preview: {
        action: "export_preview",
        resourceType: "trip_record_export",
        httpStatus: preview?.status ?? 403,
        expectedOutcome: "denied",
        errorCode: preview?.errorCode ?? null,
        observedAt: previewObservedAt,
        requestId: previewReqId.requestId ?? null,
        requestIdProvenance: previewReqId.provenance,
        forbiddenAlertVerified: true,
      },
      create: {
        action: "export_create",
        resourceType: "trip_record_export",
        httpStatus: create?.status ?? 403,
        expectedOutcome: "denied",
        errorCode: create?.errorCode ?? null,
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
  csvFacts,
  operations = [],
}) {
  const receipt = {
    role: "exporter",
    agencyId,
    jobId,
    recordCount,
    scope: sanitizeFilterInput(scope),
    ...csvFacts,
    operations,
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
  if (!isPlainObject(outerWindow)) return true;
  const startKey = outerWindow.startedAt !== undefined ? "startedAt" : "from";
  const endKey = outerWindow.finishedAt !== undefined ? "finishedAt" : "to";
  const startMs = parseIsoMs(outerWindow[startKey]);
  const endMs = parseIsoMs(outerWindow[endKey]);
  if (startMs === null || endMs === null || startMs > endMs) return false;
  return startMs <= innerStartMs && endMs >= innerEndMs;
}

function expectedRouteKeysForOperation(op) {
  const key = `${op.action}:${op.resourceType}`;
  const entry = ACTION_ROUTE_KEYS[key];
  if (!entry) return [];
  if (op.expectedOutcome === "denied") {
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

  const isGuardDenial =
    op.expectedOutcome === "denied" &&
    (op.denialLayer === "guard" ||
      GUARD_DENIAL_CODES.has(record.reasonCode ?? "") ||
      GUARD_DENIAL_CODES.has(op.expectedReasonCode ?? ""));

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
    : op.expectedResourceId !== undefined
      ? op.expectedResourceId
      : undefined;
  if (
    expectedResourceId !== undefined &&
    record.resourceId !== expectedResourceId
  ) {
    return "audit-resource-id-mismatch";
  }

  const mustHaveEmptyFilter =
    isGuardDenial ||
    op.action === "export_status" ||
    op.action === "export_download" ||
    op.action === "detail";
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
      op.expectedRowCount !== undefined &&
      record.rowCount !== op.expectedRowCount
    ) {
      return "audit-count-mismatch";
    }
    if (
      op.expectedTotalCount !== undefined &&
      record.totalCount !== op.expectedTotalCount
    ) {
      return "audit-count-mismatch";
    }
    if (op.action === "export_download") {
      if (
        !record.exportManifestHash ||
        !SHA256_RE.test(record.exportManifestHash)
      ) {
        return "audit-manifest-hash-mismatch";
      }
      if (
        op.expectedManifestHash &&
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
  roleBindings,
  operations,
  auditStatus,
}) {
  const hasViewerCreateDenial = operations.some(
    (op) =>
      op.role === "viewer" &&
      op.action === "export_create" &&
      op.expectedOutcome === "denied",
  );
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
  if (
    persistenceEvidence.collectedAt !== undefined &&
    parseIsoMs(persistenceEvidence.collectedAt) === null
  ) {
    return {
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      reason: "invalid-persistence-collected-at",
    };
  }
  if (
    persistenceEvidence.window !== undefined &&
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

  const viewerPrincipalId = roleBindings.viewer?.principalId ?? null;
  if (hasViewerCreateDenial && !viewerPrincipalId) {
    return {
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
      reason: "viewer-principal-binding-missing",
    };
  }

  const viewerRefusalRequestIds = new Set(
    operations
      .filter(
        (op) =>
          op.role === "viewer" &&
          op.action === "export_create" &&
          op.expectedOutcome === "denied" &&
          typeof op.requestId === "string" &&
          op.requestId.length > 0,
      )
      .map((op) => op.requestId),
  );
  const exporterPrincipalId = roleBindings.exporter?.principalId ?? null;
  const unexpectedJobs = [];

  for (const job of persistenceEvidence.jobs) {
    if (!isPlainObject(job)) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "invalid-persistence-job-entry",
      };
    }
    if (job.agencyId !== expectedAgencyId) {
      return {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "persistence-evidence-agency-mismatch",
      };
    }
    const jobPrincipal = readOptionalString(
      job.requestedByPrincipalId ??
        job.requestedByActorId ??
        job.principalId ??
        job.actorId,
    );
    const jobReqId = readOptionalString(job.requestId);
    if (
      (viewerPrincipalId && jobPrincipal === viewerPrincipalId) ||
      (jobReqId && viewerRefusalRequestIds.has(jobReqId))
    ) {
      unexpectedJobs.push(readOptionalString(job.jobId) ?? "unknown-job");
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
      jobPrincipal &&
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
    const out = {
      status: "fail",
      reason,
      expectedRuntimeSha:
        typeof expectedRuntimeSha === "string" ? expectedRuntimeSha : null,
      expectedAgencyId:
        typeof expectedAgencyId === "string" ? expectedAgencyId : null,
      auditStatus: "fail",
      persistenceStatus: "fail",
      operationResults: [],
      ...extra,
    };
    assertNoSensitiveReceiptFields(out);
    return out;
  };

  if (
    findSensitiveReceiptLeaks({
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
  if (!readOptionalString(expectedAgencyId)) {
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
  for (const roleName of ["viewer", "exporter"]) {
    const b = roleBindings[roleName];
    if (!b) continue;
    if (!isPlainObject(b)) return buildFail(`invalid-${roleName}-role-binding`);
    if (b.agencyId && b.agencyId !== expectedAgencyId) {
      return buildFail(`${roleName}-agency-binding-mismatch`);
    }
    if (Array.isArray(b.roles)) {
      if (roleName === "viewer") {
        if (
          !b.roles.includes("agency_viewer") ||
          b.roles.includes("agency_exporter")
        ) {
          return buildFail("invalid-viewer-role-binding");
        }
      } else if (!b.roles.includes("agency_exporter")) {
        return buildFail("invalid-exporter-role-binding");
      }
    }
  }
  if (
    roleBindings.viewer?.principalId &&
    roleBindings.exporter?.principalId &&
    roleBindings.viewer.principalId === roleBindings.exporter.principalId
  ) {
    return buildFail("duplicate-role-principal-binding");
  }

  if (!Array.isArray(operations)) {
    return buildFail("invalid-operations-list");
  }
  const seenOpRequestIds = new Set();
  for (const op of operations) {
    if (!isPlainObject(op)) return buildFail("invalid-operation-entry");
    const opVersionErr = checkVersionPair(
      op,
      expectedRuntimeSha,
      expectedDefinitionSha,
      "operation",
    );
    if (opVersionErr) return buildFail(opVersionErr);
    if (op.agencyId && op.agencyId !== expectedAgencyId) {
      return buildFail("operation-agency-mismatch");
    }
    if (!AGENCY_ACCESS_LOG_ACTIONS.includes(op.action)) {
      return buildFail("invalid-operation-action");
    }
    if (!AGENCY_ACCESS_LOG_RESOURCE_TYPES.includes(op.resourceType)) {
      return buildFail("invalid-operation-resource-type");
    }
    if (!AGENCY_ACCESS_LOG_OUTCOMES.includes(op.expectedOutcome)) {
      return buildFail("invalid-operation-outcome");
    }
    if (op.observedAt !== undefined) {
      const obsMs = parseIsoMs(op.observedAt);
      if (
        obsMs === null ||
        obsMs < startMs - skewMs ||
        obsMs > endMs + skewMs
      ) {
        return buildFail("operation-observed-at-outside-window");
      }
    }
    if (op.requestId !== null && op.requestId !== undefined) {
      if (typeof op.requestId !== "string" || !op.requestId.trim()) {
        return buildFail("invalid-operation-request-id");
      }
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
      parseIsoMs(auditEvidence.collectedAt) === null
    ) {
      return buildFail("invalid-audit-collected-at");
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
        const binding = roleBindings[op.role];
        if (!binding?.principalId) {
          anyPending = true;
          firstPendingReason ??= "role-principal-binding-missing";
          operationResults.push({
            operationKey: opKey,
            role: op.role,
            action: op.action,
            status: "pending",
            reason: "role-principal-binding-missing",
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
          binding,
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
    roleBindings,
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
  const loaded = loadAgencyAccessAuditEvidenceFromEnv(env);
  if (loaded.error) {
    return {
      status: "fail",
      reason: loaded.error,
      expectedRuntimeSha: cfg?.runtimeSha ?? null,
      expectedAgencyId: cfg?.fixture?.agencyId ?? null,
    };
  }
  const bundle = loaded.bundle;
  const observedOperations = Array.isArray(observedContext.operations)
    ? observedContext.operations
    : [];
  const useBundleFallback = observedOperations.length === 0 && bundle != null;

  const effectiveWindow =
    useBundleFallback && isPlainObject(bundle.window)
      ? bundle.window
      : observedContext.window;
  const effectiveRoleBindings =
    useBundleFallback && isPlainObject(bundle.roleBindings)
      ? bundle.roleBindings
      : observedContext.roleBindings;
  const effectiveOperations =
    useBundleFallback && Array.isArray(bundle.operations)
      ? bundle.operations
      : observedOperations;

  return evaluateAgencyAccessAuditEvidence({
    expectedRuntimeSha: cfg?.runtimeSha,
    expectedDefinitionSha: cfg?.definitionSha ?? null,
    expectedAgencyId: cfg?.fixture?.agencyId,
    window: effectiveWindow,
    roleBindings: effectiveRoleBindings,
    operations: effectiveOperations,
    auditEvidence: bundle?.auditEvidence ?? null,
    persistenceEvidence: bundle?.persistenceEvidence ?? null,
  });
}
