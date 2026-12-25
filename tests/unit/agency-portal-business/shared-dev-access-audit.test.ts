import crypto, { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import type { AgencyAccessLogRecord } from "@drts/contracts";
import {
  toApiErrorEnvelope,
  toApiSuccessEnvelope,
} from "../../../apps/api/src/common/api-envelope";
import { deepToSnakeCase } from "../../../apps/api/src/common/snake-case.interceptor";
import {
  AgencyAccessAuditService,
  classifyAgencyRoute,
  toSourceIpPrefix,
} from "../../../apps/api/src/modules/agency-access/agency-access-audit.service";
import { AgencyAccessLogRepository } from "../../../apps/api/src/modules/agency-access/agency-access-log.repository";
import { toMeta } from "../../../apps/api/src/modules/agency-access/agency-portal.controller";
import { ReportingFilingRepository } from "../../../apps/api/src/modules/reporting-filing/reporting-filing.repository";

const { launchMock, playwrightExpectMock } = vi.hoisted(() => {
  const expectFn = vi.fn((target: Record<string, unknown>) => ({
    toHaveAttribute: async (attr: string, expected: string) => {
      const actual = await (
        target.getAttribute as
          | ((a: string) => Promise<string | null>)
          | undefined
      )?.(attr);
      if (actual !== expected) {
        throw new Error(`expected attr "${actual}" to equal "${expected}"`);
      }
    },
    toHaveText: async (expected: string) => {
      const actual = (target.__text as (() => string | null) | undefined)?.();
      if (actual !== expected) {
        throw new Error(`expected text "${actual}" to equal "${expected}"`);
      }
    },
    toContainText: async (expected: string) => {
      const actual = (target.__text as (() => string | null) | undefined)?.();
      if (!actual || !actual.includes(expected)) {
        throw new Error(`expected text "${actual}" to contain "${expected}"`);
      }
    },
    toHaveCount: async (expected: number) => {
      const actual = (target.__count as (() => number) | undefined)?.();
      if (actual !== expected) {
        throw new Error(`expected count ${actual} to equal ${expected}`);
      }
    },
    toBeVisible: async () => {
      const count = (target.__count as (() => number) | undefined)?.();
      if (!count) throw new Error("element-not-visible");
    },
  })) as ReturnType<typeof vi.fn> & {
    poll: (
      fn: () => Promise<unknown>,
      opts?: { timeout?: number },
    ) => { toBe: (expected: unknown) => Promise<void> };
  };
  expectFn.poll = (fn: () => Promise<unknown>) => ({
    toBe: async (expected: unknown) => {
      for (let i = 0; i < 5; i++) {
        const val = await fn();
        if (val === expected) return;
      }
      throw new Error(`poll-expected-${String(expected)}`);
    },
  });
  return {
    launchMock: vi.fn(async () => ({ close: async () => {} })),
    playwrightExpectMock: expectFn,
  };
});

vi.mock("@nestjs/common", () => {
  const noopDecorator = () => () => {};
  class HttpException extends Error {
    private readonly response: unknown;
    private readonly statusCode: number;
    constructor(response: unknown, status: number) {
      super(typeof response === "string" ? response : "HttpException");
      this.response = response;
      this.statusCode = status;
    }
    getResponse() {
      return this.response;
    }
    getStatus() {
      return this.statusCode;
    }
  }
  class Logger {
    warn() {}
    log() {}
    error() {}
  }
  return {
    HttpException,
    HttpStatus: {
      BAD_REQUEST: 400,
      FORBIDDEN: 403,
      NOT_FOUND: 404,
      CONFLICT: 409,
      SERVICE_UNAVAILABLE: 503,
    },
    Injectable: noopDecorator,
    Controller: noopDecorator,
    Module: noopDecorator,
    Global: noopDecorator,
    Optional: noopDecorator,
    Get: noopDecorator,
    Post: noopDecorator,
    Body: noopDecorator,
    Headers: noopDecorator,
    Param: noopDecorator,
    Query: noopDecorator,
    Logger,
  };
});

vi.mock("@nestjs/throttler", () => ({
  Throttle: () => () => {},
  minutes: (m: number) => m * 60_000,
  seconds: (s: number) => s * 1000,
  hours: (h: number) => h * 3_600_000,
}));

vi.mock("rxjs", () => ({
  Observable: class Observable {},
}));

vi.mock("rxjs/operators", () => ({
  map: (fn: unknown) => fn,
}));

vi.mock("pg", () => ({
  Pool: class Pool {},
}));

vi.mock(
  "../../../apps/api/src/modules/agency-access/agency-portal.service",
  () => ({
    AgencyPortalService: class AgencyPortalService {},
  }),
);

vi.mock("../../../apps/api/src/common/auth", () => ({
  CurrentIdentity: () => () => {},
  RequireRealms: () => () => {},
  RequireScopes: () => () => {},
}));

vi.mock("@playwright/test", () => ({
  chromium: { launch: launchMock },
  expect: playwrightExpectMock,
}));

const auditModulePath =
  "../../e2e/agency-portal-business/shared-dev-access-audit.mjs";
const tripProbePath =
  "../../e2e/agency-portal-business/shared-dev-trip-record.mjs";

type RequestIdExtraction = {
  requestId: string | null;
  provenance: string;
  correlatable: boolean;
  mismatch?: boolean;
};

type RoleBinding = {
  role: "viewer" | "exporter";
  agencyId: string | null;
  principalId: string | null;
  membershipId: string | null;
  sessionId: string | null;
  roles: string[];
};

type AuditEvalResult = {
  status: "pass" | "pending" | "fail";
  reason?: string;
  auditStatus: string;
  persistenceStatus: string;
  viewerNoJobCreatedPersistence: Record<string, unknown>;
  correlatedOperationCount: number;
  totalOperationCount: number;
  operationResults: Array<Record<string, unknown>>;
};

const {
  AUDIT_EVIDENCE_ENV_VAR,
  assertNoSensitiveReceiptFields,
  buildExporterExportReceipt,
  buildViewerExportRefusalReceipt,
  evaluateAgencyAccessAuditEvidence,
  evaluatePlatformAdminAuditCheck,
  extractDeidentifiedRoleBinding,
  extractProvenRequestId,
  findSensitiveReceiptLeaks,
  normalizeAccessLogRecord,
  parseStrictIsoTimestampMs,
} = (await import(auditModulePath)) as {
  AUDIT_EVIDENCE_ENV_VAR: string;
  assertNoSensitiveReceiptFields: (value: unknown) => void;
  buildExporterExportReceipt: (
    args: Record<string, unknown>,
  ) => Record<string, unknown>;
  buildViewerExportRefusalReceipt: (
    args: Record<string, unknown>,
  ) => Record<string, unknown>;
  evaluateAgencyAccessAuditEvidence: (
    args: Record<string, unknown>,
  ) => AuditEvalResult;
  evaluatePlatformAdminAuditCheck: (
    cfg: Record<string, unknown>,
    observedContext: Record<string, unknown>,
    env?: Record<string, string | undefined>,
  ) => AuditEvalResult;
  extractDeidentifiedRoleBinding: (
    role: "viewer" | "exporter",
    identity: Record<string, unknown>,
  ) => RoleBinding | null;
  extractProvenRequestId: (
    args: Record<string, unknown>,
  ) => RequestIdExtraction;
  findSensitiveReceiptLeaks: (
    value: unknown,
  ) => Array<{ path: string; kind: string }>;
  normalizeAccessLogRecord: (raw: unknown) => {
    valid: boolean;
    reason?: string;
    record?: AgencyAccessLogRecord;
  };
  parseStrictIsoTimestampMs: (value: unknown) => number | null;
};

const {
  assertRecord,
  exportRecord,
  main: runTripRecordMain,
  readApiResponse,
  save: saveTripRecordReceipt,
  validateSingleFixture,
} = (await import(tripProbePath)) as {
  assertRecord: (
    row: Record<string, unknown>,
    fixture: Record<string, unknown>,
  ) => void;
  exportRecord: (
    page: unknown,
    role: "viewer" | "exporter",
    cfg: Record<string, unknown>,
    row: Record<string, unknown>,
    expectImpl?: unknown,
    roleBinding?: RoleBinding | null,
  ) => Promise<Record<string, unknown>>;
  main: () => Promise<void>;
  readApiResponse: (
    response: unknown,
    status?: number,
    opts?: { forwardedToApi?: boolean },
  ) => Promise<Record<string, unknown>>;
  save: (name: string, value: unknown) => void;
  validateSingleFixture: (
    fixture: Record<string, unknown>,
  ) => Record<string, unknown>;
};

const AGENCY_ID = "agency_1f1710fc6d5041e785f9ed529d2fcdd0";
const RUNTIME_SHA = "a".repeat(40);
const DEF_SHA = "b".repeat(40);
const OTHER_SHA = "c".repeat(40);
const WINDOW = {
  startedAt: "2026-11-20T04:00:00.000Z",
  finishedAt: "2026-11-20T04:05:00.000Z",
};
const VIEWER_BINDING: RoleBinding = {
  role: "viewer",
  agencyId: AGENCY_ID,
  principalId: "principal-viewer-synth",
  membershipId: "membership-viewer-synth",
  sessionId: "sess-viewer-synth",
  roles: ["agency_viewer"],
};
const EXPORTER_BINDING: RoleBinding = {
  role: "exporter",
  agencyId: AGENCY_ID,
  principalId: "principal-exporter-synth",
  membershipId: "membership-exporter-synth",
  sessionId: "sess-exporter-synth",
  roles: ["agency_exporter"],
};
const SCOPE = {
  recordId: "mtr_synth_01",
  orderId: "order_synth_01",
  tripId: "trip_synth_01",
};
const CSV_TEXT =
  "recordId,orderId,tripId,routeSource,collectedFareMinor,paymentStatus,tollMinor,retainUntil\r\n" +
  "mtr_synth_01,order_synth_01,trip_synth_01,driver_gps,25000,captured,0,2030-01-01T00:00:00Z\r\n";
const CSV_BYTES = Buffer.from(CSV_TEXT, "utf8");
const MANIFEST_HASH = createHash("sha256").update(CSV_BYTES).digest("hex");

function makeAuditRecord(
  overrides: Partial<AgencyAccessLogRecord> = {},
): AgencyAccessLogRecord {
  return {
    accessId: "acc-synth-1",
    occurredAt: "2026-11-20T04:01:00.000Z",
    agencyId: AGENCY_ID,
    principalId: EXPORTER_BINDING.principalId!,
    membershipId: EXPORTER_BINDING.membershipId!,
    sessionId: EXPORTER_BINDING.sessionId!,
    action: "export_preview",
    resourceType: "trip_record_export",
    routeKey: "agency:trip-records:export:preview",
    resourceId: null,
    filter: { ...SCOPE },
    rowCount: 0,
    totalCount: 1,
    outcome: "success",
    reasonCode: null,
    exportManifestHash: null,
    requestId: "req-synth-1",
    sourceIpPrefix: "198.51.100.0/24",
    userAgentHash: `sha256:${"1".repeat(64)}`,
    ...overrides,
  };
}

type SyntheticOperation = {
  operationKey: string;
  role: string;
  agencyId: string;
  action: string;
  resourceType: string;
  expectedOutcome: string;
  runtimeSha?: string | undefined;
  definitionSha?: string | undefined;
  expectedReasonCode?: string | null | undefined;
  denialLayer?: string | null | undefined;
  idempotentReplay?: boolean | undefined;
  expectedResourceId: string | null;
  expectedFilter?: Record<string, unknown> | undefined;
  expectedRowCount?: number | null | undefined;
  expectedTotalCount?: number | null | undefined;
  expectedManifestHash?: string | null | undefined;
  httpStatus: number;
  requestId: string | null;
  requestIdProvenance: string;
  observedAt?: string | null | undefined;
  [key: string]: unknown;
};

type SyntheticPersistenceQueryScope = {
  source: string;
  jobType: string;
  agencyId: string;
  actorScope?: string | undefined;
  requestedByActorId?: string | null | undefined;
  status?: string | undefined;
  statuses?: string[] | undefined;
  truncated?: boolean | string | undefined;
  complete?: boolean | string | undefined;
  [key: string]: unknown;
};

type SyntheticPersistenceJob = {
  jobId: string;
  agencyId: string;
  requestedByActorId?: string | null | undefined;
  requestedByPrincipalId?: string | null | undefined;
  requestId?: string | null | undefined;
  status?: string | undefined;
  createdAt?: string | undefined;
  updatedAt?: string | undefined;
  filters?: Record<string, unknown> | undefined;
  multiTaxiTripExport?: Record<string, unknown> | undefined;
  [key: string]: unknown;
};

function buildPositiveMatrix() {
  const operations: SyntheticOperation[] = [
    {
      operationKey: "viewer:export_preview",
      role: "viewer",
      agencyId: AGENCY_ID,
      action: "export_preview",
      resourceType: "trip_record_export",
      expectedOutcome: "denied",
      expectedReasonCode: "AUTH_SCOPE_DENIED",
      denialLayer: "guard",
      expectedResourceId: null,
      expectedFilter: {},
      httpStatus: 403,
      requestId: "req-v-preview",
      requestIdProvenance: "confirmed-x-request-id",
      observedAt: "2026-11-20T04:00:10.000Z",
    },
    {
      operationKey: "viewer:export_create",
      role: "viewer",
      agencyId: AGENCY_ID,
      action: "export_create",
      resourceType: "trip_record_export",
      expectedOutcome: "denied",
      expectedReasonCode: "AUTH_SCOPE_DENIED",
      denialLayer: "guard",
      expectedResourceId: null,
      expectedFilter: {},
      httpStatus: 403,
      requestId: "req-v-create",
      requestIdProvenance: "confirmed-x-request-id",
      observedAt: "2026-11-20T04:00:20.000Z",
    },
    {
      operationKey: "viewer:export_status",
      role: "viewer",
      agencyId: AGENCY_ID,
      action: "export_status",
      resourceType: "trip_record_export",
      expectedOutcome: "denied",
      expectedReasonCode: "AUTH_SCOPE_DENIED",
      denialLayer: "guard",
      expectedResourceId: null,
      expectedFilter: {},
      httpStatus: 403,
      requestId: "req-v-status",
      requestIdProvenance: "confirmed-x-request-id",
      observedAt: "2026-11-20T04:00:30.000Z",
    },
    {
      operationKey: "viewer:export_download",
      role: "viewer",
      agencyId: AGENCY_ID,
      action: "export_download",
      resourceType: "trip_record_export",
      expectedOutcome: "denied",
      expectedReasonCode: "AUTH_SCOPE_DENIED",
      denialLayer: "guard",
      expectedResourceId: null,
      expectedFilter: {},
      httpStatus: 403,
      requestId: "req-v-download",
      requestIdProvenance: "confirmed-x-request-id",
      observedAt: "2026-11-20T04:00:40.000Z",
    },
    {
      operationKey: "exporter:export_preview",
      role: "exporter",
      agencyId: AGENCY_ID,
      action: "export_preview",
      resourceType: "trip_record_export",
      expectedOutcome: "success",
      expectedResourceId: null,
      expectedFilter: SCOPE,
      expectedRowCount: 0,
      expectedTotalCount: 1,
      expectedManifestHash: null,
      httpStatus: 201,
      requestId: "req-e-preview",
      requestIdProvenance: "confirmed-x-request-id",
      observedAt: "2026-11-20T04:01:00.000Z",
    },
    {
      operationKey: "exporter:export_preview_error",
      role: "exporter",
      agencyId: AGENCY_ID,
      action: "export_preview",
      resourceType: "trip_record_export",
      expectedOutcome: "error",
      expectedReasonCode: "AGENCY_QUERY_INVALID",
      expectedResourceId: null,
      expectedFilter: { month: "2099-13" },
      httpStatus: 400,
      requestId: "req-e-preview-err",
      requestIdProvenance: "confirmed-x-request-id",
      observedAt: "2026-11-20T04:01:10.000Z",
    },
    {
      operationKey: "exporter:export_create",
      role: "exporter",
      agencyId: AGENCY_ID,
      action: "export_create",
      resourceType: "trip_record_export",
      expectedOutcome: "success",
      expectedResourceId: "JOB-synth-1",
      expectedFilter: SCOPE,
      idempotentReplay: false,
      expectedRowCount: 0,
      expectedTotalCount: 1,
      expectedManifestHash: null,
      httpStatus: 201,
      requestId: "req-e-create",
      requestIdProvenance: "confirmed-x-request-id",
      observedAt: "2026-11-20T04:01:20.000Z",
    },
    {
      operationKey: "exporter:export_create_conflict",
      role: "exporter",
      agencyId: AGENCY_ID,
      action: "export_create",
      resourceType: "trip_record_export",
      expectedOutcome: "error",
      expectedReasonCode: "MULTI_TAXI_EXPORT_IDEMPOTENCY_CONFLICT",
      expectedResourceId: null,
      expectedFilter: SCOPE,
      httpStatus: 409,
      requestId: "req-e-create-err",
      requestIdProvenance: "confirmed-x-request-id",
      observedAt: "2026-11-20T04:01:30.000Z",
    },
    {
      operationKey: "exporter:export_status",
      role: "exporter",
      agencyId: AGENCY_ID,
      action: "export_status",
      resourceType: "trip_record_export",
      expectedOutcome: "success",
      expectedResourceId: "JOB-synth-1",
      expectedFilter: {},
      expectedRowCount: 0,
      expectedTotalCount: 1,
      expectedManifestHash: null,
      httpStatus: 200,
      requestId: "req-e-status",
      requestIdProvenance: "confirmed-x-request-id",
      observedAt: "2026-11-20T04:01:40.000Z",
    },
    {
      operationKey: "exporter:export_status_denied",
      role: "exporter",
      agencyId: AGENCY_ID,
      action: "export_status",
      resourceType: "trip_record_export",
      expectedOutcome: "denied",
      expectedReasonCode: "MULTI_TAXI_EXPORT_JOB_NOT_FOUND",
      denialLayer: "service",
      expectedResourceId: "JOB-missing",
      expectedFilter: {},
      httpStatus: 404,
      requestId: "req-e-status-denied",
      requestIdProvenance: "confirmed-x-request-id",
      observedAt: "2026-11-20T04:01:45.000Z",
    },
    {
      operationKey: "exporter:export_download",
      role: "exporter",
      agencyId: AGENCY_ID,
      action: "export_download",
      resourceType: "trip_record_export",
      expectedOutcome: "success",
      expectedResourceId: "JOB-synth-1",
      expectedFilter: {},
      expectedRowCount: 1,
      expectedTotalCount: 1,
      expectedManifestHash: MANIFEST_HASH,
      httpStatus: 200,
      requestId: "req-e-download",
      requestIdProvenance: "confirmed-x-request-id",
      observedAt: "2026-11-20T04:01:50.000Z",
    },
    {
      operationKey: "exporter:export_download_denied",
      role: "exporter",
      agencyId: AGENCY_ID,
      action: "export_download",
      resourceType: "trip_record_export",
      expectedOutcome: "denied",
      expectedReasonCode: "MULTI_TAXI_EXPORT_JOB_NOT_FOUND",
      denialLayer: "service",
      expectedResourceId: "JOB-other-agency",
      expectedFilter: {},
      httpStatus: 404,
      requestId: "req-e-download-denied",
      requestIdProvenance: "confirmed-x-request-id",
      observedAt: "2026-11-20T04:01:55.000Z",
    },
  ];

  const records = [
    makeAuditRecord({
      accessId: "acc-v-1",
      occurredAt: "2026-11-20T04:00:09.800Z",
      principalId: VIEWER_BINDING.principalId!,
      membershipId: VIEWER_BINDING.membershipId!,
      sessionId: VIEWER_BINDING.sessionId!,
      action: "export_preview",
      routeKey: "agency:trip-records:export:POST",
      filter: {},
      rowCount: null,
      totalCount: null,
      outcome: "denied",
      reasonCode: "AUTH_SCOPE_DENIED",
      requestId: "req-v-preview",
    }),
    makeAuditRecord({
      accessId: "acc-v-2",
      occurredAt: "2026-11-20T04:00:19.800Z",
      principalId: VIEWER_BINDING.principalId!,
      membershipId: VIEWER_BINDING.membershipId!,
      sessionId: VIEWER_BINDING.sessionId!,
      action: "export_create",
      routeKey: "agency:trip-records:export:POST",
      filter: {},
      rowCount: null,
      totalCount: null,
      outcome: "denied",
      reasonCode: "AUTH_SCOPE_DENIED",
      requestId: "req-v-create",
    }),
    makeAuditRecord({
      accessId: "acc-v-3",
      occurredAt: "2026-11-20T04:00:29.800Z",
      principalId: VIEWER_BINDING.principalId!,
      membershipId: VIEWER_BINDING.membershipId!,
      sessionId: VIEWER_BINDING.sessionId!,
      action: "export_status",
      routeKey: "agency:trip-records:export:GET",
      filter: {},
      rowCount: null,
      totalCount: null,
      outcome: "denied",
      reasonCode: "AUTH_SCOPE_DENIED",
      requestId: "req-v-status",
    }),
    makeAuditRecord({
      accessId: "acc-v-4",
      occurredAt: "2026-11-20T04:00:39.800Z",
      principalId: VIEWER_BINDING.principalId!,
      membershipId: VIEWER_BINDING.membershipId!,
      sessionId: VIEWER_BINDING.sessionId!,
      action: "export_download",
      routeKey: "agency:trip-records:export:GET",
      filter: {},
      rowCount: null,
      totalCount: null,
      outcome: "denied",
      reasonCode: "AUTH_SCOPE_DENIED",
      requestId: "req-v-download",
    }),
    makeAuditRecord({
      accessId: "acc-e-1",
      occurredAt: "2026-11-20T04:00:59.800Z",
      action: "export_preview",
      routeKey: "agency:trip-records:export:preview",
      filter: { month: null, ...SCOPE },
      rowCount: 0,
      totalCount: 1,
      outcome: "success",
      reasonCode: null,
      requestId: "req-e-preview",
    }),
    makeAuditRecord({
      accessId: "acc-e-2",
      occurredAt: "2026-11-20T04:01:09.800Z",
      action: "export_preview",
      routeKey: "agency:trip-records:export:preview",
      filter: { month: "2099-13" },
      rowCount: null,
      totalCount: null,
      outcome: "error",
      reasonCode: "AGENCY_QUERY_INVALID",
      requestId: "req-e-preview-err",
    }),
    makeAuditRecord({
      accessId: "acc-e-3",
      occurredAt: "2026-11-20T04:01:19.800Z",
      action: "export_create",
      routeKey: "agency:trip-records:export:create",
      resourceId: "JOB-synth-1",
      filter: { ...SCOPE },
      rowCount: 0,
      totalCount: 1,
      outcome: "success",
      reasonCode: null,
      requestId: "req-e-create",
    }),
    makeAuditRecord({
      accessId: "acc-e-4",
      occurredAt: "2026-11-20T04:01:29.800Z",
      action: "export_create",
      routeKey: "agency:trip-records:export:create",
      resourceId: null,
      filter: { ...SCOPE },
      rowCount: null,
      totalCount: null,
      outcome: "error",
      reasonCode: "MULTI_TAXI_EXPORT_IDEMPOTENCY_CONFLICT",
      requestId: "req-e-create-err",
    }),
    makeAuditRecord({
      accessId: "acc-e-5",
      occurredAt: "2026-11-20T04:01:39.800Z",
      action: "export_status",
      routeKey: "agency:trip-records:export:status",
      resourceId: "JOB-synth-1",
      filter: {},
      rowCount: 0,
      totalCount: 1,
      outcome: "success",
      reasonCode: null,
      requestId: "req-e-status",
    }),
    makeAuditRecord({
      accessId: "acc-e-6",
      occurredAt: "2026-11-20T04:01:44.800Z",
      action: "export_status",
      routeKey: "agency:trip-records:export:status",
      resourceId: "JOB-missing",
      filter: {},
      rowCount: null,
      totalCount: null,
      outcome: "denied",
      reasonCode: "MULTI_TAXI_EXPORT_JOB_NOT_FOUND",
      requestId: "req-e-status-denied",
    }),
    makeAuditRecord({
      accessId: "acc-e-7",
      occurredAt: "2026-11-20T04:01:49.800Z",
      action: "export_download",
      routeKey: "agency:trip-records:export:download",
      resourceId: "JOB-synth-1",
      filter: {},
      rowCount: 1,
      totalCount: 1,
      outcome: "success",
      reasonCode: null,
      exportManifestHash: MANIFEST_HASH,
      requestId: "req-e-download",
    }),
    makeAuditRecord({
      accessId: "acc-e-8",
      occurredAt: "2026-11-20T04:01:54.800Z",
      action: "export_download",
      routeKey: "agency:trip-records:export:download",
      resourceId: "JOB-other-agency",
      filter: {},
      rowCount: null,
      totalCount: null,
      outcome: "denied",
      reasonCode: "MULTI_TAXI_EXPORT_JOB_NOT_FOUND",
      requestId: "req-e-download-denied",
    }),
  ];

  const queryScope: SyntheticPersistenceQueryScope = {
    source: "admin.phase1_report_jobs",
    jobType: "multi_taxi_trip_records",
    agencyId: AGENCY_ID,
    actorScope: "all-agency-actors",
  };
  const jobs: SyntheticPersistenceJob[] = [
    {
      jobId: "JOB-synth-1",
      agencyId: AGENCY_ID,
      requestedByActorId: EXPORTER_BINDING.principalId,
      requestId: "req-e-create",
    },
  ];

  return {
    expectedRuntimeSha: RUNTIME_SHA,
    expectedDefinitionSha: DEF_SHA,
    expectedAgencyId: AGENCY_ID,
    window: WINDOW,
    roleBindings: {
      viewer: VIEWER_BINDING,
      exporter: EXPORTER_BINDING,
    },
    operations,
    auditEvidence: {
      runtimeSha: RUNTIME_SHA,
      definitionSha: DEF_SHA,
      agencyId: AGENCY_ID,
      collectedAt: "2026-11-20T04:04:00.000Z",
      window: WINDOW,
      records,
    },
    persistenceEvidence: {
      runtimeSha: RUNTIME_SHA,
      definitionSha: DEF_SHA,
      agencyId: AGENCY_ID,
      collectedAt: "2026-11-20T04:04:10.000Z",
      window: WINDOW,
      queryScope,
      jobs,
    },
  };
}

function createExportPageStub({
  role,
  jobId = "JOB-synth-1",
  previewPayload,
  createPayload,
  viewerCreatePayload,
  statusPayloads,
  downloadInnerOverride,
  csvBytes = CSV_BYTES,
  manifestHash = MANIFEST_HASH,
}: {
  role: "viewer" | "exporter";
  jobId?: string;
  previewPayload?: Record<string, unknown>;
  createPayload?: Record<string, unknown>;
  viewerCreatePayload?: Record<string, unknown>;
  statusPayloads?: Array<Record<string, unknown>>;
  downloadInnerOverride?: Record<string, unknown>;
  csvBytes?: Buffer;
  manifestHash?: string;
}) {
  let currentUrl = new URL("https://fixture.invalid/");
  let purposeValue = "";
  let alertText: string | null = null;
  let codeCount = 0;
  let downloadHref: string | null = null;
  let statusCallCount = 0;
  let createClickedMs: number | null = null;
  const resolvers: Array<{
    predicate: (res: {
      url: () => string;
      request: () => { method: () => string };
    }) => boolean;
    resolve: (res: unknown) => void;
  }> = [];
  const downloadListeners: Array<(dl: unknown) => void> = [];

  const emitResponse = (
    pathname: string,
    method: string,
    status: number,
    payload: Record<string, unknown>,
  ) => {
    const res = {
      url: () => `https://fixture.invalid${pathname}`,
      status: () => status,
      headers: () => ({}),
      request: () => ({ method: () => method, headers: () => ({}) }),
      json: async () => payload,
    };
    const idx = resolvers.findIndex((r) => r.predicate(res));
    if (idx >= 0) {
      const [entry] = resolvers.splice(idx, 1);
      entry!.resolve(res);
    }
  };

  return {
    url: () => currentUrl.toString(),
    goto: async (target: string) => {
      currentUrl = new URL(target);
      return {
        status: () => 200,
        headers: () => ({ "x-drts-candidate-sha": RUNTIME_SHA }),
      };
    },
    waitForResponse: (
      predicate: (res: {
        url: () => string;
        request: () => { method: () => string };
      }) => boolean,
    ) =>
      new Promise((resolveFn) => {
        resolvers.push({ predicate, resolve: resolveFn });
      }),
    waitForEvent: (event: string) =>
      new Promise((resolveFn) => {
        if (event === "download") downloadListeners.push(resolveFn);
      }),
    locator: (selector: string) => {
      if (selector === "main") {
        return {
          getByRole: (r: string) =>
            r === "alert"
              ? {
                  __text: () => alertText,
                  __count: () => (alertText ? 1 : 0),
                }
              : { __count: () => 0 },
        };
      }
      if (selector === "main code") {
        return { __count: () => codeCount };
      }
      return { fill: async () => {}, click: async () => {} };
    },
    getByLabel: () => ({
      fill: async (val: string) => {
        purposeValue = val;
      },
    }),
    getByRole: (r: string, opts?: { name?: string }) => {
      if (r === "button") {
        if (opts?.name === "Preview Record Count") {
          return {
            click: async () => {
              if (role === "viewer") {
                alertText =
                  "This account lacks export permission (agency_exporter), or the requested data does not belong to this agency.";
                emitResponse(
                  "/api/agency/trip-records/export-jobs/preview",
                  "POST",
                  403,
                  {
                    error: {
                      code: "AUTH_SCOPE_DENIED",
                      message: "Forbidden",
                      trace_id: "trace-viewer-preview",
                    },
                  },
                );
              } else {
                emitResponse(
                  "/api/agency/trip-records/export-jobs/preview",
                  "POST",
                  201,
                  {
                    data: previewPayload ?? {
                      scope: {
                        record_id: SCOPE.recordId,
                        order_id: SCOPE.orderId,
                        trip_id: SCOPE.tripId,
                      },
                      record_count: 1,
                      format: "csv",
                      purpose_required: true,
                      previewed_at: new Date().toISOString(),
                    },
                    meta: { request_id: "random-bff-preview" },
                  },
                );
              }
            },
          };
        }
        if (opts?.name === "Create Export Job") {
          return {
            click: async () => {
              expect(purposeValue.trim().length).toBeGreaterThan(0);
              if (role === "viewer") {
                codeCount = 0;
                emitResponse(
                  "/api/agency/trip-records/export-jobs",
                  "POST",
                  403,
                  viewerCreatePayload ?? {
                    error: {
                      code: "AUTH_SCOPE_DENIED",
                      message: "Forbidden",
                      trace_id: "trace-viewer-create",
                    },
                  },
                );
              } else {
                createClickedMs = Date.now();
                emitResponse(
                  "/api/agency/trip-records/export-jobs",
                  "POST",
                  201,
                  {
                    data: createPayload ?? {
                      job_id: jobId,
                      status: "pending",
                      idempotent_replay: false,
                    },
                    meta: { request_id: "random-bff-create" },
                  },
                );
              }
            },
          };
        }
        if (opts?.name === "Refresh Status") {
          return {
            click: async () => {
              const nowMs = Date.now();
              const createdMs = createClickedMs ?? nowMs;
              const updatedMs = Math.max(nowMs, createdMs);
              const fallback = {
                job_id: jobId,
                status: "completed",
                scope: {
                  record_id: SCOPE.recordId,
                  order_id: SCOPE.orderId,
                  trip_id: SCOPE.tripId,
                },
                purpose:
                  "Authorized shared-dev synthetic same-trip R11 acceptance",
                record_count: 1,
                requested_by_actor_id: EXPORTER_BINDING.principalId,
                agency_id: AGENCY_ID,
                download_available: true,
                created_at: new Date(createdMs).toISOString(),
                updated_at: new Date(updatedMs).toISOString(),
              };
              const data =
                statusPayloads && statusPayloads.length > 0
                  ? (statusPayloads[
                      Math.min(statusCallCount, statusPayloads.length - 1)
                    ] ?? fallback)
                  : fallback;
              statusCallCount += 1;
              emitResponse(
                `/api/agency/trip-records/export-jobs/${jobId}`,
                "GET",
                200,
                {
                  data,
                  meta: { request_id: `random-bff-status-${statusCallCount}` },
                },
              );
            },
          };
        }
        if (opts?.name === "Get Download Link") {
          return {
            click: async () => {
              downloadHref =
                "https://storage.invalid/export.csv?X-Goog-Signature=signed-secret-sig";
              emitResponse(
                `/api/agency/trip-records/export-jobs/${jobId}/download`,
                "GET",
                200,
                {
                  data: {
                    job_id: jobId,
                    record_count: 1,
                    manifest_hash: manifestHash,
                    download: {
                      manifest_hash: manifestHash,
                      download_url: downloadHref,
                      ...(downloadInnerOverride ?? {}),
                    },
                  },
                  meta: { request_id: "random-bff-download" },
                },
              );
            },
          };
        }
      }
      if (r === "link") {
        return {
          getAttribute: async (attr: string) =>
            attr === "href" ? downloadHref : null,
          click: async () => {
            const listener = downloadListeners.shift();
            listener?.({
              failure: async () => null,
              createReadStream: async () => Readable.from([csvBytes]),
            });
          },
        };
      }
      return {};
    },
  };
}

describe("production request-id provenance vs extractProvenRequestId()", () => {
  it("accepts only a forwarded x-request-id echoed identically through AgencyPortalController and AgencyAccessAuditService", async () => {
    const repo = new AgencyAccessLogRepository();
    const audit = new AgencyAccessAuditService(repo);
    const sentId = "req-proven-001";
    const meta = toMeta({ "x-request-id": sentId });
    expect(meta.requestId).toBe(sentId);

    const envelope = deepToSnakeCase(
      toApiSuccessEnvelope({ recordCount: 1 }, meta.requestId ?? undefined),
    ) as Record<string, unknown>;
    const logged = await audit.recordOrDeny(
      {
        agencyId: AGENCY_ID,
        principalId: EXPORTER_BINDING.principalId!,
        membershipId: EXPORTER_BINDING.membershipId!,
        sessionId: EXPORTER_BINDING.sessionId!,
      },
      meta,
      {
        action: "export_preview",
        resourceType: "trip_record_export",
        routeKey: "agency:trip-records:export:preview",
        outcome: "success",
        rowCount: 0,
        totalCount: 1,
      },
    );
    expect(logged.requestId).toBe(sentId);
    expect(
      extractProvenRequestId({
        sentRequestId: sentId,
        forwardedToApi: true,
        responseEnvelope: envelope,
        status: 201,
      }),
    ).toEqual({
      requestId: sentId,
      provenance: "confirmed-x-request-id",
      correlatable: true,
    });
  });

  it("refuses unforwarded BFF responses, missing x-request-id random meta.request_id, error.trace_id, and mismatched IDs", async () => {
    const repo = new AgencyAccessLogRepository();
    const audit = new AgencyAccessAuditService(repo);
    const metaWithoutReqId = toMeta({});
    expect(metaWithoutReqId.requestId).toBeNull();

    // Production toApiSuccessEnvelope invents a random meta.request_id when
    // meta.requestId is null, while admin.agency_access_logs.request_id stays null.
    const randomSuccessEnvelope = deepToSnakeCase(
      toApiSuccessEnvelope(
        { ok: true },
        metaWithoutReqId.requestId ?? undefined,
      ),
    ) as { meta: { request_id: string } };
    expect(randomSuccessEnvelope.meta.request_id).toBeTruthy();

    await audit.recordGuardDenial(
      {
        authMode: "jwt_bearer",
        actorType: "agency_user",
        actorId: VIEWER_BINDING.principalId,
        principalId: VIEWER_BINDING.principalId,
        membershipId: VIEWER_BINDING.membershipId,
        sessionId: VIEWER_BINDING.sessionId,
        agencyId: AGENCY_ID,
        realm: "agency",
        tenantId: null,
        roleFamilies: ["agency"],
        roles: ["agency_viewer"],
        scopes: ["agency:trip_records:read"],
        requestId: null,
      },
      {
        method: "POST",
        url: "/api/agency/trip-records/export-jobs",
        routeKey:
          classifyAgencyRoute("POST", "/api/agency/trip-records/export-jobs")
            ?.action ?? "agency:trip-records:export:POST",
        headers: {},
      },
      "AUTH_SCOPE_DENIED",
    );
    const logs = await audit.list({ agencyId: AGENCY_ID });
    expect(logs.items[0]?.requestId).toBeNull();

    expect(
      extractProvenRequestId({
        sentRequestId: null,
        forwardedToApi: true,
        responseEnvelope: randomSuccessEnvelope,
        status: 200,
      }),
    ).toEqual({
      requestId: null,
      provenance: "unavailable-no-x-request-id-sent",
      correlatable: false,
    });

    const errEnvelope = deepToSnakeCase(
      toApiErrorEnvelope("AUTH_SCOPE_DENIED", "Forbidden"),
    ) as Record<string, unknown>;
    expect(
      extractProvenRequestId({
        sentRequestId: "req-browser-only",
        forwardedToApi: false,
        responseEnvelope: errEnvelope,
        status: 403,
      }),
    ).toEqual({
      requestId: null,
      provenance: "unavailable-bff-proxy-strips-x-request-id",
      correlatable: false,
    });

    expect(
      extractProvenRequestId({
        sentRequestId: "req-sent",
        forwardedToApi: true,
        responseEnvelope: { data: {}, meta: { request_id: "req-other" } },
        status: 200,
      }),
    ).toMatchObject({
      requestId: null,
      provenance: "mismatch-envelope-request-id",
      correlatable: false,
      mismatch: true,
    });
  });
});

describe("exportRecord() viewer refusal separation & exporter download safety", () => {
  it("separates viewer observed 403 refusal from pending persistence readback without jobCreated:false", async () => {
    const page = createExportPageStub({ role: "viewer" });
    const receipt = await exportRecord(
      page,
      "viewer",
      {
        origin: "https://fixture.invalid",
        runtimeSha: RUNTIME_SHA,
        fixture: { agencyId: AGENCY_ID, ...SCOPE },
      },
      { record_id: SCOPE.recordId },
      playwrightExpectMock,
    );
    expect("jobCreated" in receipt).toBe(false);
    expect(receipt.status).toBe("pending");
    expect(receipt.previewStatus).toBe(403);
    expect(receipt.createStatus).toBe(403);
    expect(receipt.observedRefusal).toMatchObject({
      status: "verified",
      preview: {
        httpStatus: 403,
        expectedOutcome: "denied",
        forbiddenAlertVerified: true,
      },
      create: {
        httpStatus: 403,
        expectedOutcome: "denied",
        uiJobIdDisplayed: false,
      },
    });
    expect(receipt.persistenceVerification).toMatchObject({
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
      reason: "authoritative-export-job-persistence-readback-unavailable",
    });
    expect(findSensitiveReceiptLeaks(receipt)).toEqual([]);

    const manualRefusal = buildViewerExportRefusalReceipt({
      agencyId: AGENCY_ID,
      scope: SCOPE,
      preview: {
        status: 403,
        errorCode: "AUTH_SCOPE_DENIED",
        requestIdInfo: {
          requestId: "req-p",
          provenance: "confirmed-x-request-id",
        },
        observedAt: "2026-11-20T04:00:00.000Z",
      },
      create: {
        status: 403,
        errorCode: "AUTH_SCOPE_DENIED",
        requestIdInfo: {
          requestId: "req-c",
          provenance: "confirmed-x-request-id",
        },
        observedAt: "2026-11-20T04:00:01.000Z",
      },
    });
    expect("jobCreated" in manualRefusal).toBe(false);
    expect(manualRefusal.persistenceVerification).toMatchObject({
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
    });
  });

  it("verifies exporter CSV bytes/manifest/count and excludes signed download_url from the receipt", async () => {
    const page = createExportPageStub({ role: "exporter" });
    const row = {
      record_id: SCOPE.recordId,
      order_id: SCOPE.orderId,
      trip_id: SCOPE.tripId,
      route: { source: "driver_gps" },
      collected_fare_minor: 25000,
      payment_status: "captured",
      toll_minor: 0,
      retain_until: "2030-01-01T00:00:00Z",
    };
    const receipt = await exportRecord(
      page,
      "exporter",
      {
        origin: "https://fixture.invalid",
        runtimeSha: RUNTIME_SHA,
        fixture: { agencyId: AGENCY_ID, ...SCOPE },
      },
      row,
      playwrightExpectMock,
      EXPORTER_BINDING,
    );
    expect(receipt).toMatchObject({
      role: "exporter",
      agencyId: AGENCY_ID,
      jobId: "JOB-synth-1",
      recordCount: 1,
      csvRows: 1,
      manifestHash: MANIFEST_HASH,
    });
    expect(Array.isArray(receipt.operations)).toBe(true);
    expect((receipt.operations as unknown[]).length).toBe(4);
    expect(JSON.stringify(receipt)).not.toContain("X-Goog-Signature");
    expect(JSON.stringify(receipt)).not.toContain("storage.invalid");
    expect(findSensitiveReceiptLeaks(receipt)).toEqual([]);
  });
});

describe("evaluateAgencyAccessAuditEvidence() positive & negative matrix", () => {
  it("passes on a complete same-SHA matrix across camelCase and snake_case wire records", () => {
    const positive = buildPositiveMatrix();
    const camelRes = evaluateAgencyAccessAuditEvidence(positive);
    expect(camelRes.status).toBe("pass");
    expect(camelRes.auditStatus).toBe("verified");
    expect(camelRes.persistenceStatus).toBe("verified");
    expect(camelRes.correlatedOperationCount).toBe(positive.operations.length);

    const snakeWireRecords = deepToSnakeCase(positive.auditEvidence.records);
    const snakeRes = evaluateAgencyAccessAuditEvidence({
      ...positive,
      auditEvidence: {
        ...positive.auditEvidence,
        records: snakeWireRecords,
      },
    });
    expect(snakeRes.status).toBe("pass");
    expect(snakeRes.correlatedOperationCount).toBe(positive.operations.length);
  });

  it("fails on cross-version SHAs (audit runtimeSha, audit definitionSha, persistence runtimeSha, operation runtimeSha)", () => {
    const base = buildPositiveMatrix();
    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        auditEvidence: { ...base.auditEvidence, runtimeSha: OTHER_SHA },
      }),
    ).toMatchObject({
      status: "fail",
      reason: "audit-evidence-runtime-sha-mismatch",
    });

    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        auditEvidence: { ...base.auditEvidence, definitionSha: OTHER_SHA },
      }),
    ).toMatchObject({
      status: "fail",
      reason: "audit-evidence-definition-sha-mismatch",
    });

    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        persistenceEvidence: {
          ...base.persistenceEvidence,
          runtimeSha: OTHER_SHA,
        },
      }),
    ).toMatchObject({
      status: "fail",
      reason: "persistence-evidence-runtime-sha-mismatch",
    });

    const opsWithBadSha: Array<Record<string, unknown>> = [...base.operations];
    opsWithBadSha[0] = { ...opsWithBadSha[0]!, runtimeSha: OTHER_SHA };
    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        operations: opsWithBadSha,
      }),
    ).toMatchObject({
      status: "fail",
      reason: "operation-runtime-sha-mismatch",
    });

    const auditWithoutSha = { ...base.auditEvidence } as Record<
      string,
      unknown
    >;
    delete auditWithoutSha.runtimeSha;
    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        auditEvidence: auditWithoutSha,
      }),
    ).toMatchObject({
      status: "fail",
      reason: "audit-evidence-runtime-sha-mismatch",
    });

    const persistenceWithoutSha = {
      ...base.persistenceEvidence,
    } as Record<string, unknown>;
    delete persistenceWithoutSha.runtimeSha;
    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        persistenceEvidence: persistenceWithoutSha,
      }),
    ).toMatchObject({
      status: "fail",
      reason: "persistence-evidence-runtime-sha-mismatch",
    });
  });

  it("fails on agency, role/principal, membership, session, window, routeKey, outcome, filter, count, and manifest mismatches", () => {
    const base = buildPositiveMatrix();
    const withMutatedFirstRecord = (patch: Partial<AgencyAccessLogRecord>) => {
      const records = [...base.auditEvidence.records];
      records[0] = { ...records[0]!, ...patch };
      return evaluateAgencyAccessAuditEvidence({
        ...base,
        auditEvidence: { ...base.auditEvidence, records },
      });
    };

    expect(withMutatedFirstRecord({ agencyId: "agency_other" }).reason).toBe(
      "audit-agency-mismatch",
    );
    expect(
      withMutatedFirstRecord({ principalId: EXPORTER_BINDING.principalId! })
        .reason,
    ).toBe("audit-principal-role-mismatch");
    expect(
      withMutatedFirstRecord({ membershipId: "wrong-membership" }).reason,
    ).toBe("audit-membership-mismatch");
    expect(withMutatedFirstRecord({ sessionId: "wrong-session" }).reason).toBe(
      "audit-session-mismatch",
    );
    expect(
      withMutatedFirstRecord({ occurredAt: "2026-11-20T05:00:00.000Z" }).reason,
    ).toBe("audit-occurred-at-outside-window");
    expect(
      withMutatedFirstRecord({ routeKey: "agency:trip-records:export:preview" })
        .reason,
    ).toBe("audit-route-key-mismatch");
    expect(
      withMutatedFirstRecord({ outcome: "success", reasonCode: null }).reason,
    ).toBe("audit-outcome-mismatch");
    expect(withMutatedFirstRecord({ rowCount: 1 }).reason).toBe(
      "audit-nonzero-row-count-on-failure",
    );
    expect(
      withMutatedFirstRecord({ filter: { recordId: "unexpected" } }).reason,
    ).toBe("audit-filter-mismatch");

    const exporterPreviewIndex = base.auditEvidence.records.findIndex(
      (r) => r.requestId === "req-e-preview",
    );
    const recordsWrongFilter = [...base.auditEvidence.records];
    recordsWrongFilter[exporterPreviewIndex] = {
      ...recordsWrongFilter[exporterPreviewIndex]!,
      filter: { recordId: "wrong" },
    };
    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        auditEvidence: { ...base.auditEvidence, records: recordsWrongFilter },
      }).reason,
    ).toBe("audit-filter-mismatch");

    const recordsWrongCount = [...base.auditEvidence.records];
    recordsWrongCount[exporterPreviewIndex] = {
      ...recordsWrongCount[exporterPreviewIndex]!,
      totalCount: 99,
    };
    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        auditEvidence: { ...base.auditEvidence, records: recordsWrongCount },
      }).reason,
    ).toBe("audit-count-mismatch");

    const downloadIdx = base.auditEvidence.records.findIndex(
      (r) => r.requestId === "req-e-download",
    );
    const recordsWrongManifest = [...base.auditEvidence.records];
    recordsWrongManifest[downloadIdx] = {
      ...recordsWrongManifest[downloadIdx]!,
      exportManifestHash: "f".repeat(64),
    };
    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        auditEvidence: { ...base.auditEvidence, records: recordsWrongManifest },
      }).reason,
    ).toBe("audit-manifest-hash-mismatch");

    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        auditEvidence: {
          ...base.auditEvidence,
          window: {
            startedAt: "2026-11-20T04:01:00.000Z",
            finishedAt: "2026-11-20T04:05:00.000Z",
          },
        },
      }),
    ).toMatchObject({
      status: "fail",
      reason: "audit-window-does-not-cover-probe",
    });

    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        persistenceEvidence: {
          ...base.persistenceEvidence,
          window: {
            startedAt: "2026-11-20T04:00:00.000Z",
            finishedAt: "2026-11-20T04:04:00.000Z",
          },
        },
      }),
    ).toMatchObject({
      status: "fail",
      reason: "persistence-window-does-not-cover-probe",
    });

    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        roleBindings: {
          viewer: {
            ...VIEWER_BINDING,
            roles: ["agency_viewer", "agency_exporter"],
          },
          exporter: EXPORTER_BINDING,
        },
      }).reason,
    ).toBe("invalid-viewer-role-binding");

    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        auditEvidence: {
          ...base.auditEvidence,
          window: {
            startedAt: "2026-11-20T04:01:00.000Z",
            finishedAt: "2026-11-20T04:05:00.000Z",
          },
        },
      }),
    ).toMatchObject({
      status: "fail",
      reason: "audit-window-does-not-cover-probe",
    });

    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        persistenceEvidence: {
          ...base.persistenceEvidence,
          window: {
            startedAt: "2026-11-20T04:00:00.000Z",
            finishedAt: "2026-11-20T04:04:00.000Z",
          },
        },
      }),
    ).toMatchObject({
      status: "fail",
      reason: "persistence-window-does-not-cover-probe",
    });

    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        roleBindings: {
          viewer: VIEWER_BINDING,
          exporter: {
            ...EXPORTER_BINDING,
            principalId: VIEWER_BINDING.principalId,
          },
        },
      }).reason,
    ).toBe("duplicate-role-principal-binding");
  });

  it("fails on duplicate accessId, duplicate audit requestId, duplicate operation requestId, and invalid contract records", () => {
    const base = buildPositiveMatrix();
    const dupAccess = [...base.auditEvidence.records];
    dupAccess[1] = { ...dupAccess[1]!, accessId: dupAccess[0]!.accessId };
    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        auditEvidence: { ...base.auditEvidence, records: dupAccess },
      }),
    ).toMatchObject({ status: "fail", reason: "duplicate-audit-access-id" });

    const dupReq = [...base.auditEvidence.records];
    dupReq[1] = { ...dupReq[1]!, requestId: dupReq[0]!.requestId };
    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        auditEvidence: { ...base.auditEvidence, records: dupReq },
      }),
    ).toMatchObject({
      status: "fail",
      reason: "duplicate-audit-record-for-request-id",
    });

    const dupOps = [...base.operations];
    dupOps[1] = { ...dupOps[1]!, requestId: dupOps[0]!.requestId };
    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        operations: dupOps,
      }),
    ).toMatchObject({
      status: "fail",
      reason: "duplicate-operation-request-id",
    });

    expect(
      normalizeAccessLogRecord({
        ...base.auditEvidence.records[0],
        action: "export_create",
        action_conflict: true,
        occurred_at: "not-an-iso",
      }),
    ).toEqual({ valid: false, reason: "invalid-access-log-contract" });
  });

  it("handles empty samples, missing evidence, missing requestId, and denied-log-without-persistence as pending/fail (never passing)", () => {
    const base = buildPositiveMatrix();

    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        operations: [],
        auditEvidence: null,
        persistenceEvidence: null,
      }),
    ).toMatchObject({
      status: "pending",
      reason: "no-observed-operations-to-correlate",
    });

    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        auditEvidence: { ...base.auditEvidence, records: [] },
      }),
    ).toMatchObject({
      status: "fail",
      reason: "audit-evidence-empty-records",
    });

    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        auditEvidence: null,
        persistenceEvidence: null,
      }),
    ).toMatchObject({
      status: "pending",
      reason: "platform-admin-audit-evidence-not-provided",
    });

    // Missing correlatable requestId must stay pending even if an audit log row
    // with requestId: null exists in the exact same time window.
    const opsMissingReq = base.operations.map((op, i) =>
      i === 0
        ? {
            ...op,
            requestId: null,
            requestIdProvenance: "unavailable-bff-proxy-strips-x-request-id",
          }
        : op,
    );
    const recsNullReq = base.auditEvidence.records.map((rec, i) =>
      i === 0 ? { ...rec, requestId: null } : rec,
    );
    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        operations: opsMissingReq,
        auditEvidence: { ...base.auditEvidence, records: recsNullReq },
      }),
    ).toMatchObject({
      status: "pending",
      reason: "correlatable-request-id-missing",
    });

    // Denied audit log alone NEVER proves no persistent job was created!
    const deniedOnlyNoPersistence = evaluateAgencyAccessAuditEvidence({
      ...base,
      persistenceEvidence: null,
    });
    expect(deniedOnlyNoPersistence.status).toBe("pending");
    expect(deniedOnlyNoPersistence.auditStatus).toBe("verified");
    expect(deniedOnlyNoPersistence.viewerNoJobCreatedPersistence).toMatchObject(
      {
        status: "pending",
        authoritativeNoJobCreatedVerified: false,
        reason: "denied-audit-log-alone-does-not-prove-no-persistent-job",
      },
    );
  });

  it("fails when a 403 refusal is followed by an actual persistent export job in the store", () => {
    const base = buildPositiveMatrix();
    const res = evaluateAgencyAccessAuditEvidence({
      ...base,
      persistenceEvidence: {
        ...base.persistenceEvidence,
        jobs: [
          ...base.persistenceEvidence.jobs,
          {
            jobId: "JOB-leaked-viewer",
            agencyId: AGENCY_ID,
            requestedByPrincipalId: VIEWER_BINDING.principalId,
            requestId: "req-v-create",
          },
        ],
      },
    });
    expect(res.status).toBe("fail");
    expect(res.reason).toBe("viewer-refusal-created-persistent-export-job");
    expect(res.viewerNoJobCreatedPersistence).toMatchObject({
      status: "fail",
      authoritativeNoJobCreatedVerified: false,
      unexpectedJobCount: 1,
      unexpectedJobIds: ["JOB-leaked-viewer"],
    });
  });

  it("rejects sensitive fields in inputs and receipts without echoing secret values", () => {
    const base = buildPositiveMatrix();
    const secretVal = "Bearer super-secret-jwt-token-value";
    const res = evaluateAgencyAccessAuditEvidence({
      ...base,
      roleBindings: {
        ...base.roleBindings,
        viewer: {
          ...VIEWER_BINDING,
          email: "agency-user@example.invalid",
          authorization: secretVal,
        },
      },
    });
    expect(res.status).toBe("fail");
    expect(res.reason).toBe("sensitive-field-detected-in-receipt");
    expect(JSON.stringify(res)).not.toContain("super-secret-jwt-token-value");
    expect(JSON.stringify(res)).not.toContain("agency-user@example.invalid");

    expect(() =>
      assertNoSensitiveReceiptFields({
        download_url: "https://bucket.invalid/x.csv?X-Goog-Signature=abc",
      }),
    ).toThrow("sensitive-field-detected-in-receipt");
    expect(() =>
      assertNoSensitiveReceiptFields({
        note: "198.51.100.42",
      }),
    ).toThrow("sensitive-field-detected-in-receipt");
    expect(() =>
      assertNoSensitiveReceiptFields({
        sourceIpPrefix: "198.51.100.0/24",
      }),
    ).not.toThrow();
    expect(
      extractDeidentifiedRoleBinding("viewer", {
        agency_id: AGENCY_ID,
        principal_id: "p1",
        membership_id: "m1",
        session_id: "s1",
        email: "hidden@example.invalid",
        roles: ["agency_viewer"],
      }),
    ).toEqual({
      role: "viewer",
      agencyId: AGENCY_ID,
      principalId: "p1",
      membershipId: "m1",
      sessionId: "s1",
      roles: ["agency_viewer"],
    });
  });

  it("Finding 1: enforces authoritative post-refusal persistence coverage, rejects shadowed actor attribution, and never verifies without viewer refusal", () => {
    const base = buildPositiveMatrix();

    // Positive viewer-scoped zero-jobs persistence readback -> pass & authoritativeNoJobCreatedVerified: true
    const zeroJobsComplete = evaluateAgencyAccessAuditEvidence({
      ...base,
      persistenceEvidence: {
        ...base.persistenceEvidence,
        queryScope: {
          source: "admin.phase1_report_jobs",
          jobType: "multi_taxi_trip_records",
          agencyId: AGENCY_ID,
          requestedByActorId: VIEWER_BINDING.principalId,
        },
        jobs: [],
      },
    });
    expect(zeroJobsComplete.status).toBe("pass");
    expect(zeroJobsComplete.persistenceStatus).toBe("verified");
    expect(zeroJobsComplete.viewerNoJobCreatedPersistence).toMatchObject({
      status: "verified",
      authoritativeNoJobCreatedVerified: true,
      inspectedJobCount: 0,
      viewerCreatedJobCount: 0,
    });

    // Stale collectedAt (day before probe or before viewer refusal) -> fail
    const staleDayBefore = evaluateAgencyAccessAuditEvidence({
      ...base,
      persistenceEvidence: {
        ...base.persistenceEvidence,
        collectedAt: "2026-11-19T04:04:10.000Z",
      },
    });
    expect(staleDayBefore.status).toBe("fail");
    expect(staleDayBefore.reason).toBe(
      "persistence-collected-at-before-refusal",
    );
    expect(
      staleDayBefore.viewerNoJobCreatedPersistence
        .authoritativeNoJobCreatedVerified,
    ).toBe(false);

    // Minimal { runtimeSha, agencyId, jobs: [] } without collectedAt/window/queryScope -> pending
    const minimalEmpty = evaluateAgencyAccessAuditEvidence({
      ...base,
      persistenceEvidence: {
        runtimeSha: RUNTIME_SHA,
        agencyId: AGENCY_ID,
        jobs: [],
      },
    });
    expect(minimalEmpty.status).toBe("pending");
    expect(minimalEmpty.persistenceStatus).toBe("pending");
    expect(
      minimalEmpty.viewerNoJobCreatedPersistence
        .authoritativeNoJobCreatedVerified,
    ).toBe(false);

    // Missing queryScope or incomplete viewer scope -> pending, untrusted/wrong -> fail
    const missingQueryScope = evaluateAgencyAccessAuditEvidence({
      ...base,
      persistenceEvidence: {
        runtimeSha: RUNTIME_SHA,
        agencyId: AGENCY_ID,
        collectedAt: "2026-11-20T04:04:10.000Z",
        window: WINDOW,
        jobs: [],
      },
    });
    expect(missingQueryScope.status).toBe("pending");
    expect(missingQueryScope.reason).toBe(
      "persistence-readback-query-scope-missing",
    );

    const wrongViewerQueryScope = evaluateAgencyAccessAuditEvidence({
      ...base,
      persistenceEvidence: {
        ...base.persistenceEvidence,
        queryScope: {
          source: "admin.phase1_report_jobs",
          jobType: "multi_taxi_trip_records",
          agencyId: AGENCY_ID,
          requestedByActorId: EXPORTER_BINDING.principalId,
        },
        jobs: [],
      },
    });
    expect(wrongViewerQueryScope.status).toBe("fail");
    expect(wrongViewerQueryScope.reason).toBe(
      "persistence-query-scope-viewer-mismatch",
    );

    // Shadowed requestedByActorId vs requestedByPrincipalId -> fail (no shadowing!)
    const shadowedAttribution = evaluateAgencyAccessAuditEvidence({
      ...base,
      persistenceEvidence: {
        ...base.persistenceEvidence,
        jobs: [
          {
            jobId: "JOB-shadow",
            agencyId: AGENCY_ID,
            requestedByActorId: VIEWER_BINDING.principalId,
            requestedByPrincipalId: EXPORTER_BINDING.principalId,
          },
        ],
      },
    });
    expect(shadowedAttribution.status).toBe("fail");
    expect(shadowedAttribution.reason).toBe(
      "persistence-job-attribution-conflict",
    );
    expect(
      shadowedAttribution.viewerNoJobCreatedPersistence
        .authoritativeNoJobCreatedVerified,
    ).toBe(false);

    // No viewer export_create refusal in operations -> never verified
    const noViewerCreateOps = base.operations.filter(
      (op) => !(op.role === "viewer" && op.action === "export_create"),
    );
    const noViewerCreateRecs = base.auditEvidence.records.filter(
      (rec) => rec.requestId !== "req-v-create",
    );
    const noViewerCreateRes = evaluateAgencyAccessAuditEvidence({
      ...base,
      operations: noViewerCreateOps,
      auditEvidence: {
        ...base.auditEvidence,
        records: noViewerCreateRecs,
      },
    });
    expect(noViewerCreateRes.persistenceStatus).toBe("not-applicable");
    expect(
      noViewerCreateRes.viewerNoJobCreatedPersistence
        .authoritativeNoJobCreatedVerified,
    ).toBe(false);
  });

  it("Finding 2: evaluatePlatformAdminAuditCheck never falls back to bundle operations/window/roleBindings when observed operations are empty", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "f2-no-fallback-"));
    try {
      const positive = buildPositiveMatrix();
      const bundlePath = join(tmpDir, "old-bundle.json");
      writeFileSync(
        bundlePath,
        JSON.stringify({
          window: positive.window,
          roleBindings: positive.roleBindings,
          operations: positive.operations,
          auditEvidence: positive.auditEvidence,
          persistenceEvidence: positive.persistenceEvidence,
        }),
      );

      // 12/14 probe with empty operations + 11/20 bundle -> must fail on window mismatch (never pass!)
      const staleWindowRes = evaluatePlatformAdminAuditCheck(
        {
          runtimeSha: RUNTIME_SHA,
          definitionSha: DEF_SHA,
          fixture: { agencyId: AGENCY_ID },
        },
        {
          window: {
            startedAt: "2026-12-14T07:00:00.000Z",
            finishedAt: "2026-12-14T07:05:00.000Z",
          },
          roleBindings: {},
          operations: [],
        },
        { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
      );
      expect(staleWindowRes.status).toBe("fail");
      expect(staleWindowRes.reason).toBe("audit-collected-at-before-probe");
      expect(staleWindowRes.correlatedOperationCount).toBe(0);

      const staleWindowNoCollectedAtPath = join(tmpDir, "old-window-only.json");
      writeFileSync(
        staleWindowNoCollectedAtPath,
        JSON.stringify({
          window: positive.window,
          roleBindings: positive.roleBindings,
          operations: positive.operations,
          auditEvidence: {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            agencyId: AGENCY_ID,
            window: positive.window,
            records: positive.auditEvidence.records,
          },
          persistenceEvidence: {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            agencyId: AGENCY_ID,
            jobs: [],
          },
        }),
      );
      const staleWindowOnlyRes = evaluatePlatformAdminAuditCheck(
        {
          runtimeSha: RUNTIME_SHA,
          definitionSha: DEF_SHA,
          fixture: { agencyId: AGENCY_ID },
        },
        {
          window: {
            startedAt: "2026-12-14T07:00:00.000Z",
            finishedAt: "2026-12-14T07:05:00.000Z",
          },
          roleBindings: {},
          operations: [],
        },
        { [AUDIT_EVIDENCE_ENV_VAR]: staleWindowNoCollectedAtPath },
      );
      expect(staleWindowOnlyRes.status).toBe("fail");
      expect(staleWindowOnlyRes.reason).toBe(
        "audit-window-does-not-cover-probe",
      );
      expect(staleWindowOnlyRes.correlatedOperationCount).toBe(0);

      // Even if bundle omits window/auditWindow, empty observed operations stays pending
      const noWindowBundlePath = join(tmpDir, "no-window-bundle.json");
      writeFileSync(
        noWindowBundlePath,
        JSON.stringify({
          window: positive.window,
          roleBindings: positive.roleBindings,
          operations: positive.operations,
          auditEvidence: {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            agencyId: AGENCY_ID,
            records: positive.auditEvidence.records,
          },
          persistenceEvidence: {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            agencyId: AGENCY_ID,
            jobs: [],
          },
        }),
      );
      const emptyObsRes = evaluatePlatformAdminAuditCheck(
        {
          runtimeSha: RUNTIME_SHA,
          definitionSha: DEF_SHA,
          fixture: { agencyId: AGENCY_ID },
        },
        {
          window: {
            startedAt: "2026-12-14T07:00:00.000Z",
            finishedAt: "2026-12-14T07:05:00.000Z",
          },
          roleBindings: {},
          operations: [],
        },
        { [AUDIT_EVIDENCE_ENV_VAR]: noWindowBundlePath },
      );
      expect(emptyObsRes.status).toBe("pending");
      expect(emptyObsRes.reason).toBe("no-observed-operations-to-correlate");
      expect(emptyObsRes.correlatedOperationCount).toBe(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Finding 3: enforces requestId provenance, complete role bindings, and non-fabricated BFF refusal reasons", async () => {
    const base = buildPositiveMatrix();

    // Unproven/contradictory requestIdProvenance -> fail
    const badProvOps = [...base.operations];
    badProvOps[1] = {
      ...badProvOps[1]!,
      requestIdProvenance: "unavailable-bff-proxy-strips-x-request-id",
    };
    const badProvRes = evaluateAgencyAccessAuditEvidence({
      ...base,
      operations: badProvOps,
    });
    expect(badProvRes.status).toBe("fail");
    expect(badProvRes.reason).toBe(
      "operation-request-id-provenance-contradiction",
    );

    // Missing requestIdProvenance on non-empty requestId -> pending (never verified)
    const missingProvOps = [...base.operations];
    const opWithoutProv = { ...missingProvOps[1]! } as Record<string, unknown>;
    delete opWithoutProv.requestIdProvenance;
    missingProvOps[1] = opWithoutProv as (typeof base.operations)[number];
    const missingProvRes = evaluateAgencyAccessAuditEvidence({
      ...base,
      operations: missingProvOps,
    });
    expect(missingProvRes.status).toBe("pending");
    expect(missingProvRes.reason).toBe(
      "operation-request-id-provenance-missing",
    );

    // Partial viewer binding (only principalId) -> pending (never 12/12 verified!)
    const partialBindingRes = evaluateAgencyAccessAuditEvidence({
      ...base,
      roleBindings: {
        viewer: { principalId: VIEWER_BINDING.principalId },
        exporter: EXPORTER_BINDING,
      },
    });
    expect(partialBindingRes.status).toBe("pending");
    expect(partialBindingRes.reason).toBe("role-binding-incomplete");
    expect(partialBindingRes.correlatedOperationCount).toBeLessThan(
      base.operations.length,
    );

    // BFF 403 { error: "CSRF_TOKEN_INVALID" } must not be backfilled as AUTH_SCOPE_DENIED
    const csrfResponse = await readApiResponse(
      {
        status: () => 403,
        headers: () => ({}),
        request: () => ({ headers: () => ({}) }),
        json: async () => ({ error: "CSRF_TOKEN_INVALID" }),
      },
      403,
    );
    expect(csrfResponse.errorCode).toBe("CSRF_TOKEN_INVALID");
    const csrfReceipt = buildViewerExportRefusalReceipt({
      agencyId: AGENCY_ID,
      scope: SCOPE,
      preview: csrfResponse,
      create: csrfResponse,
    });
    expect(csrfReceipt.status).toBe("fail");
    expect(csrfReceipt.reason).toBe("bff-proxy-denial-not-api-scope-refusal");
    expect(
      (csrfReceipt.observedRefusal as Record<string, unknown>).status,
    ).toBe("fail");
    expect(
      (csrfReceipt.operations as Array<Record<string, unknown>>)[0]
        ?.expectedReasonCode,
    ).toBe("CSRF_TOKEN_INVALID");
    expect(
      (csrfReceipt.operations as Array<Record<string, unknown>>)[0]
        ?.denialLayer,
    ).toBeUndefined();

    // Unobserved 403 error code -> null (never fabricated AUTH_SCOPE_DENIED)
    const blank403 = await readApiResponse(
      {
        status: () => 403,
        headers: () => ({}),
        request: () => ({ headers: () => ({}) }),
        json: async () => ({}),
      },
      403,
    );
    expect(blank403.errorCode).toBeNull();
    const blankReceipt = buildViewerExportRefusalReceipt({
      agencyId: AGENCY_ID,
      scope: SCOPE,
      preview: blank403,
      create: blank403,
    });
    expect(
      (blankReceipt.operations as Array<Record<string, unknown>>)[0]
        ?.expectedReasonCode,
    ).toBeNull();
  });

  it("Finding 4: enforces role-allowed outcomes, HTTP statuses, and non-skippable resource/filter/count/manifest expectations", () => {
    const base = buildPositiveMatrix();

    // Denied export_create with httpStatus: 201 -> fail
    const denied201Ops = [...base.operations];
    denied201Ops[1] = { ...denied201Ops[1]!, httpStatus: 201 };
    expect(
      evaluateAgencyAccessAuditEvidence({
        ...base,
        operations: denied201Ops,
      }),
    ).toMatchObject({
      status: "fail",
      reason: "operation-http-status-mismatch",
    });

    // Omitting expectedManifestHash / expectedRowCount / expectedTotalCount on export_download -> fail (never skipped!)
    const omittedDlBase = buildPositiveMatrix();
    const dlOp = { ...omittedDlBase.operations[10]! } as Record<
      string,
      unknown
    >;
    delete dlOp.expectedManifestHash;
    delete dlOp.expectedRowCount;
    delete dlOp.expectedTotalCount;
    omittedDlBase.operations[10] = dlOp as (typeof base.operations)[number];
    omittedDlBase.auditEvidence.records[10] = {
      ...omittedDlBase.auditEvidence.records[10]!,
      exportManifestHash: "f".repeat(64),
      rowCount: 77,
      totalCount: 77,
    };
    const omittedDlRes = evaluateAgencyAccessAuditEvidence(omittedDlBase);
    expect(omittedDlRes.status).toBe("fail");
    expect(omittedDlRes.correlatedOperationCount).toBe(0);

    // Viewer export_download with outcome success -> fail
    const viewerSuccessDl = buildPositiveMatrix();
    viewerSuccessDl.operations[10] = {
      ...viewerSuccessDl.operations[10]!,
      role: "viewer",
    };
    viewerSuccessDl.auditEvidence.records[10] = {
      ...viewerSuccessDl.auditEvidence.records[10]!,
      principalId: VIEWER_BINDING.principalId!,
      membershipId: VIEWER_BINDING.membershipId!,
      sessionId: VIEWER_BINDING.sessionId!,
    };
    expect(evaluateAgencyAccessAuditEvidence(viewerSuccessDl)).toMatchObject({
      status: "fail",
      reason: "viewer-export-action-must-be-denied",
    });
  });

  it("Finding 5: enforces typed receipt fields and never echoes sensitive markers across pass, fail, or pending receipts", () => {
    const marker = "SYNTHETIC_PHONE_MARKER";
    const base = buildPositiveMatrix();

    // Object operationKey with sensitive field on full matrix -> fail, zero echo
    const pollutedPass = buildPositiveMatrix();
    (pollutedPass.operations[0] as Record<string, unknown>).operationKey = {
      passengerPhone: marker,
    };
    const pollutedPassRes = evaluateAgencyAccessAuditEvidence(pollutedPass);
    expect(pollutedPassRes.status).toBe("fail");
    expect(pollutedPassRes.reason).toBe("sensitive-field-detected-in-receipt");
    expect(JSON.stringify(pollutedPassRes)).not.toContain("passengerPhone");
    expect(JSON.stringify(pollutedPassRes)).not.toContain(marker);

    // Object operationKey on pending-intended path (auditEvidence: null) -> fail, zero echo
    const pollutedPending = buildPositiveMatrix();
    (pollutedPending.operations[0] as Record<string, unknown>).operationKey = {
      passengerPhone: marker,
    };
    const pollutedPendingRes = evaluateAgencyAccessAuditEvidence({
      ...pollutedPending,
      auditEvidence: null,
      persistenceEvidence: null,
    });
    expect(pollutedPendingRes.status).toBe("fail");
    expect(JSON.stringify(pollutedPendingRes)).not.toContain("passengerPhone");
    expect(JSON.stringify(pollutedPendingRes)).not.toContain(marker);

    // Non-string operationKey without forbidden keyword still rejected cleanly by type/allowlist
    const objOpKey = buildPositiveMatrix();
    (objOpKey.operations[0] as Record<string, unknown>).operationKey = {
      nested: "arbitrary",
    };
    expect(evaluateAgencyAccessAuditEvidence(objOpKey)).toMatchObject({
      status: "fail",
      reason: "invalid-operation-key",
    });

    // Valid pass, pending, and fail receipts contain zero sensitive leaks
    expect(
      findSensitiveReceiptLeaks(evaluateAgencyAccessAuditEvidence(base)),
    ).toEqual([]);
    expect(
      findSensitiveReceiptLeaks(
        evaluateAgencyAccessAuditEvidence({
          ...base,
          auditEvidence: null,
          persistenceEvidence: null,
        }),
      ),
    ).toEqual([]);
    expect(
      findSensitiveReceiptLeaks(
        evaluateAgencyAccessAuditEvidence({
          ...base,
          expectedRuntimeSha: "not-a-sha",
        }),
      ),
    ).toEqual([]);
  });
});

describe("shared-dev-trip-record.mjs main() offline replay", () => {
  function runWithTripRecordSandbox(
    evidenceBundle: Record<string, unknown> | null,
    options?: {
      viewerCreatePayload?: Record<string, unknown>;
      exporterCreatePayload?: Record<string, unknown>;
      tripRowOverride?: Record<string, unknown>;
      detailRowOverride?: Record<string, unknown>;
      secondFixture?: {
        agencyId: string;
        recordId: string;
        orderId: string;
        tripId: string;
        serviceDate: string;
      };
      secondTripRowOverride?: Record<string, unknown>;
      secondDetailRowOverride?: Record<string, unknown>;
      failDetailRecordIds?: string[];
      statusPayloadOverride?: Record<string, unknown>;
      downloadInnerOverride?: Record<string, unknown>;
      foreignExportJob?: { agencyId: string; jobId: string };
      foreignExportResponse?: (path: string) => {
        status: number;
        payload: Record<string, unknown>;
      };
    },
  ) {
    const sandboxEvents: string[] = [];
    const originalCwd = process.cwd();
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const gitDir = resolve(
      originalCwd,
      execFileSync("git", ["rev-parse", "--git-dir"], {
        encoding: "utf8",
      }).trim(),
    );
    const tmpDir = mkdtempSync(join(tmpdir(), "agency-trip-record-replay-"));
    const savedEnv: Record<string, string | undefined> = {};
    const fixture = {
      agencyId: AGENCY_ID,
      recordId: SCOPE.recordId,
      orderId: SCOPE.orderId,
      tripId: SCOPE.tripId,
      serviceDate: "2026-11-20",
      ...(options?.secondFixture
        ? { secondFixture: options.secondFixture }
        : {}),
      ...(options?.foreignExportJob
        ? { foreignExportJob: options.foreignExportJob }
        : {}),
    };

    let evidencePath: string | undefined;
    if (evidenceBundle) {
      evidencePath = join(tmpDir, "audit-evidence.json");
      writeFileSync(
        evidencePath,
        JSON.stringify({
          ...evidenceBundle,
          auditEvidence: evidenceBundle.auditEvidence
            ? {
                ...(evidenceBundle.auditEvidence as Record<string, unknown>),
                runtimeSha:
                  (evidenceBundle.auditEvidence as Record<string, unknown>)
                    .runtimeSha ?? headSha,
                definitionSha:
                  (evidenceBundle.auditEvidence as Record<string, unknown>)
                    .definitionSha ?? headSha,
              }
            : null,
          persistenceEvidence: evidenceBundle.persistenceEvidence
            ? {
                ...(evidenceBundle.persistenceEvidence as Record<
                  string,
                  unknown
                >),
                runtimeSha:
                  (
                    evidenceBundle.persistenceEvidence as Record<
                      string,
                      unknown
                    >
                  ).runtimeSha ?? headSha,
                definitionSha:
                  (
                    evidenceBundle.persistenceEvidence as Record<
                      string,
                      unknown
                    >
                  ).definitionSha ?? headSha,
              }
            : null,
        }),
      );
    }

    const nextEnv: Record<string, string | undefined> = {
      GITHUB_ACTIONS: "true",
      GITHUB_SHA: headSha,
      EXPECTED_DEFINITION_SHA: headSha,
      EXPECTED_RUNTIME_SHA: headSha,
      DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
      DEV_GCP_REGION: "us-central1",
      AGENCY_SHARED_FIXTURE: JSON.stringify(fixture),
      GITHUB_RUN_ID: "9990003",
      GITHUB_RUN_ATTEMPT: "1",
      GIT_DIR: gitDir,
      OPS_DEV_TEST_INVITEE_EMAIL: "agency-synth@example.invalid",
      OPS_DEV_AGENCY_VIEWER_PASSWORD: "synth-viewer-password",
      OPS_DEV_AGENCY_EXPORTER_PASSWORD: "synth-exporter-password",
      AGENCY_ID_TOKEN: undefined,
      [AUDIT_EVIDENCE_ENV_VAR]: evidencePath,
    };

    mkdirSync(join(tmpDir, ".artifacts", "agency-shared"), { recursive: true });
    writeFileSync(
      join(tmpDir, ".artifacts", "agency-shared", "runtime-before.json"),
      JSON.stringify({
        definitionSha: headSha,
        runtimeSha: headSha,
        services: { agency: { origin: "https://fixture.invalid" } },
      }),
    );

    for (const [k, v] of Object.entries(nextEnv)) {
      savedEnv[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }

    const createRoleContextStub = () => {
      let activeRole: "viewer" | "exporter" = "viewer";
      let activeRecordId = SCOPE.recordId;
      let currentUrl = new URL("https://fixture.invalid/");
      let purposeValue = "";
      let alertText: string | null = null;
      let downloadHref: string | null = null;
      let createClickedMs: number | null = null;
      const resolvers: Array<{
        predicate: (res: {
          url: () => string;
          request: () => { method: () => string };
        }) => boolean;
        resolve: (res: unknown) => void;
      }> = [];
      const dlListeners: Array<(dl: unknown) => void> = [];

      const tripRow = {
        record_id: SCOPE.recordId,
        order_id: SCOPE.orderId,
        trip_id: SCOPE.tripId,
        order_no_masked: "ORD...01",
        plate_no_masked: "TDA...08",
        reserved_at: "2026-11-19T21:01:00.000Z",
        pickup_at: "2026-11-19T21:01:33.000Z",
        dropoff_at: "2026-11-19T21:03:21.000Z",
        route: { source: "driver_gps" },
        collected_fare_minor: 25000,
        currency: "TWD",
        payment_status: "captured",
        toll_minor: 0,
        retain_until: "2030-01-01T00:00:00Z",
        ...(options?.tripRowOverride ?? {}),
      };
      const secondFixture = options?.secondFixture ?? null;
      const secondTripRow = secondFixture
        ? {
            ...tripRow,
            record_id: secondFixture.recordId,
            order_id: secondFixture.orderId,
            trip_id: secondFixture.tripId,
            order_no_masked: "ORD...02",
            ...(options?.secondTripRowOverride ?? {}),
          }
        : null;
      const sandboxCsvBytes =
        tripRow.toll_minor === 0
          ? CSV_BYTES
          : Buffer.from(
              "recordId,orderId,tripId,routeSource,collectedFareMinor,paymentStatus,tollMinor,retainUntil\r\n" +
                `${tripRow.record_id},${tripRow.order_id},${tripRow.trip_id},${tripRow.route.source},${tripRow.collected_fare_minor},${tripRow.payment_status},${tripRow.toll_minor ?? ""},${tripRow.retain_until}\r\n`,
              "utf8",
            );
      const sandboxManifestHash =
        tripRow.toll_minor === 0
          ? MANIFEST_HASH
          : createHash("sha256").update(sandboxCsvBytes).digest("hex");
      const dailyRow = {
        service_date: "2026-11-20",
        order_no_masked: "ORD...01",
        service_product_code: "multi_taxi_direct",
        final_status: "completed",
        final_plate_no_masked: "TDA...08",
        trip_started_at: "2026-11-19T21:01:33.000Z",
        trip_completed_at: "2026-11-19T21:03:21.000Z",
      };

      const emit = (
        pathname: string,
        method: string,
        status: number,
        payload: Record<string, unknown>,
      ) => {
        const res = {
          url: () => `https://fixture.invalid${pathname}`,
          status: () => status,
          headers: () => ({}),
          request: () => ({ method: () => method, headers: () => ({}) }),
          json: async () => payload,
        };
        const idx = resolvers.findIndex((r) => r.predicate(res));
        if (idx >= 0) {
          const [entry] = resolvers.splice(idx, 1);
          entry!.resolve(res);
        }
      };

      const page = {
        url: () => currentUrl.toString(),
        goto: async (target: string) => {
          currentUrl = new URL(target);
          alertText = null;
          return {
            status: () => 200,
            headers: () => ({ "x-drts-candidate-sha": headSha }),
          };
        },
        reload: async () => ({
          status: () => 200,
          headers: () => ({ "x-drts-candidate-sha": headSha }),
        }),
        waitForURL: async (cond: string | ((u: URL) => boolean)) => {
          if (typeof cond === "string") currentUrl = new URL(cond);
        },
        waitForResponse: (
          predicate: (res: {
            url: () => string;
            request: () => { method: () => string };
          }) => boolean,
        ) =>
          new Promise((resolveFn) => {
            resolvers.push({ predicate, resolve: resolveFn });
          }),
        waitForEvent: (ev: string) =>
          new Promise((resolveFn) => {
            if (ev === "download") dlListeners.push(resolveFn);
          }),
        request: {
          get: async (target: string) => {
            const u = new URL(target);
            if (u.pathname === "/api/agency/trip-records") {
              const reqRecordId = u.searchParams.get("recordId");
              if (
                reqRecordId &&
                options?.failDetailRecordIds?.includes(reqRecordId)
              ) {
                throw new Error(
                  'page.goto: Timeout 60000ms exceeded.\nCall log:\n  - navigating to "https://fixture.invalid/trip-records"',
                );
              }
              const matchedRow =
                secondFixture &&
                secondTripRow &&
                reqRecordId === secondFixture.recordId
                  ? secondTripRow
                  : tripRow;
              return {
                status: () => 200,
                json: async () => ({ data: { total: 1, items: [matchedRow] } }),
              };
            }
            if (u.pathname === `/api/agency/trip-records/${SCOPE.recordId}`) {
              if (options?.failDetailRecordIds?.includes(SCOPE.recordId)) {
                throw new Error(
                  'page.goto: Timeout 60000ms exceeded.\nCall log:\n  - navigating to "https://fixture.invalid/trip-records"',
                );
              }
              return {
                status: () => 200,
                json: async () => ({
                  data: { ...tripRow, ...(options?.detailRowOverride ?? {}) },
                }),
              };
            }
            if (
              secondFixture &&
              secondTripRow &&
              u.pathname ===
                `/api/agency/trip-records/${secondFixture.recordId}`
            ) {
              if (
                options?.failDetailRecordIds?.includes(secondFixture.recordId)
              ) {
                throw new Error(
                  'page.goto: Timeout 60000ms exceeded.\nCall log:\n  - navigating to "https://fixture.invalid/trip-records"',
                );
              }
              return {
                status: () => 200,
                json: async () => ({
                  data: {
                    ...secondTripRow,
                    ...(options?.secondDetailRowOverride ?? {}),
                  },
                }),
              };
            }
            if (u.pathname === "/api/agency/reports/daily-dispatch-records") {
              return {
                status: () => 200,
                json: async () => ({
                  data: { page: 1, page_size: 1, total: 1, items: [dailyRow] },
                }),
              };
            }
            if (
              u.pathname.startsWith("/api/agency/trip-records/export-jobs/")
            ) {
              sandboxEvents.push(`${activeRole}:GET ${u.pathname}`);
              const response = options?.foreignExportResponse?.(u.pathname);
              if (response) {
                return {
                  status: () => response.status,
                  json: async () => response.payload,
                };
              }
            }
            return { status: () => 404, json: async () => ({}) };
          },
        },
        locator: (selector: string) => {
          if (selector === "html") {
            return { getAttribute: async () => "en" };
          }
          if (selector === 'input[type="email"]') {
            return {
              fill: async (email: string) => {
                activeRole = email.includes("+exporter@")
                  ? "exporter"
                  : "viewer";
              },
            };
          }
          if (selector === 'input[name="recordId"]') {
            return {
              fill: async (val: string) => {
                activeRecordId = val;
              },
            };
          }
          if (selector === 'button[type="submit"]') {
            return {
              click: async () => {
                if (currentUrl.pathname === "/login") {
                  currentUrl = new URL("https://fixture.invalid/");
                  emit("/api/auth/agency/password-login", "POST", 200, {
                    data: { ok: true },
                  });
                } else if (currentUrl.pathname === "/trip-records") {
                  currentUrl.searchParams.set("recordId", activeRecordId);
                } else if (currentUrl.pathname === "/reports/daily-dispatch") {
                  currentUrl.searchParams.set("serviceDateFrom", "2026-11-20");
                  currentUrl.searchParams.set("serviceDateTo", "2026-11-20");
                }
              },
            };
          }
          if (selector === "main tbody tr") {
            const cols = [
              "2026-11-20",
              "ORD...01",
              null,
              "multi_taxi_direct",
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              "11/20/2026, 05:03:21",
            ];
            return {
              __count: () => 1,
              nth: () => ({
                locator: () => ({
                  nth: (c: number) => ({
                    __text: () => cols[c] ?? null,
                  }),
                }),
              }),
            };
          }
          if (selector === "main dt") {
            const detailTarget =
              secondFixture &&
              secondTripRow &&
              currentUrl.pathname.endsWith(`/${secondFixture.recordId}`)
                ? secondTripRow
                : tripRow;
            return {
              filter: (opts: { hasText: RegExp }) => ({
                locator: () => {
                  const re = opts.hasText;
                  let text = "";
                  if (re.test("Record ID")) text = detailTarget.record_id;
                  else if (re.test("Order ID / Trip ID"))
                    text = `${detailTarget.order_id} / ${detailTarget.trip_id}`;
                  else if (re.test("Route Source (Provenance)"))
                    text = "Driver GPS trajectory";
                  else if (re.test("Collected Fare"))
                    text = "250 TWD (Captured (collected))";
                  else if (re.test("Generated At / Retained Until"))
                    text = "01/01/2030, 08:00:00";
                  return { __text: () => text };
                },
              }),
            };
          }
          if (selector === "main") {
            return {
              getByRole: (r: string) =>
                r === "alert"
                  ? {
                      __text: () => alertText,
                      __count: () => (alertText ? 1 : 0),
                    }
                  : { __count: () => 0 },
            };
          }
          if (selector === "main code") return { __count: () => 0 };
          if (selector.startsWith("main a[href=")) {
            return {
              click: async () => {
                const match = /^main a\[href="([^"]+)"\]$/.exec(selector);
                const targetPath = match
                  ? match[1]!
                  : `/trip-records/${activeRecordId}`;
                currentUrl = new URL(`https://fixture.invalid${targetPath}`);
              },
            };
          }
          return { fill: async () => {}, click: async () => {} };
        },
        getByLabel: () => ({
          fill: async (val: string) => {
            purposeValue = val;
          },
        }),
        getByRole: (r: string, opts?: { name?: string }) => {
          if (r === "button" && opts?.name === "Preview Record Count") {
            return {
              click: async () => {
                if (activeRole === "viewer") {
                  alertText =
                    "This account lacks export permission (agency_exporter), or the requested data does not belong to this agency.";
                  emit(
                    "/api/agency/trip-records/export-jobs/preview",
                    "POST",
                    403,
                    {
                      error: { code: "AUTH_SCOPE_DENIED", trace_id: "t1" },
                    },
                  );
                } else {
                  emit(
                    "/api/agency/trip-records/export-jobs/preview",
                    "POST",
                    201,
                    {
                      data: {
                        scope: {
                          record_id: SCOPE.recordId,
                          order_id: SCOPE.orderId,
                          trip_id: SCOPE.tripId,
                        },
                        record_count: 1,
                        format: "csv",
                        purpose_required: true,
                        previewed_at: new Date().toISOString(),
                      },
                    },
                  );
                }
              },
            };
          }
          if (r === "button" && opts?.name === "Create Export Job") {
            return {
              click: async () => {
                expect(purposeValue.trim().length).toBeGreaterThan(0);
                if (activeRole === "viewer") {
                  emit(
                    "/api/agency/trip-records/export-jobs",
                    "POST",
                    403,
                    options?.viewerCreatePayload ?? {
                      error: { code: "AUTH_SCOPE_DENIED", trace_id: "t2" },
                    },
                  );
                } else {
                  createClickedMs = Date.now();
                  emit("/api/agency/trip-records/export-jobs", "POST", 201, {
                    data: options?.exporterCreatePayload ?? {
                      job_id: "JOB-synth-1",
                      status: "pending",
                      idempotent_replay: false,
                    },
                  });
                }
              },
            };
          }
          if (r === "button" && opts?.name === "Refresh Status") {
            return {
              click: async () => {
                const nowMs = Date.now();
                const createdMs = createClickedMs ?? nowMs;
                const updatedMs = Math.max(nowMs, createdMs);
                emit(
                  "/api/agency/trip-records/export-jobs/JOB-synth-1",
                  "GET",
                  200,
                  {
                    data: {
                      job_id: "JOB-synth-1",
                      status: "completed",
                      scope: {
                        record_id: SCOPE.recordId,
                        order_id: SCOPE.orderId,
                        trip_id: SCOPE.tripId,
                      },
                      purpose:
                        "Authorized shared-dev synthetic same-trip R11 acceptance",
                      record_count: 1,
                      requested_by_actor_id: EXPORTER_BINDING.principalId,
                      agency_id: AGENCY_ID,
                      download_available: true,
                      created_at: new Date(createdMs).toISOString(),
                      updated_at: new Date(updatedMs).toISOString(),
                      ...(options?.statusPayloadOverride ?? {}),
                    },
                  },
                );
              },
            };
          }
          if (r === "button" && opts?.name === "Get Download Link") {
            return {
              click: async () => {
                downloadHref =
                  "https://storage.invalid/export.csv?X-Goog-Signature=signed-sig";
                emit(
                  "/api/agency/trip-records/export-jobs/JOB-synth-1/download",
                  "GET",
                  200,
                  {
                    data: {
                      job_id: "JOB-synth-1",
                      record_count: 1,
                      manifest_hash: sandboxManifestHash,
                      download: {
                        manifest_hash: sandboxManifestHash,
                        download_url: downloadHref,
                        ...(options?.downloadInnerOverride ?? {}),
                      },
                    },
                  },
                );
              },
            };
          }
          if (r === "link") {
            return {
              getAttribute: async () => downloadHref,
              click: async () => {
                const l = dlListeners.shift();
                l?.({
                  failure: async () => null,
                  createReadStream: async () =>
                    Readable.from([sandboxCsvBytes]),
                });
              },
            };
          }
          return {};
        },
      };

      return {
        setDefaultTimeout: () => {},
        setDefaultNavigationTimeout: () => {},
        newPage: async () => page,
        request: {
          get: async () => {
            const binding =
              activeRole === "viewer" ? VIEWER_BINDING : EXPORTER_BINDING;
            return {
              status: () => 200,
              json: async () => ({
                data: {
                  active: true,
                  identity: {
                    realm: "agency",
                    actor_type: "agency_user",
                    agency_id: AGENCY_ID,
                    principal_id: binding.principalId,
                    membership_id: binding.membershipId,
                    session_id: binding.sessionId,
                    roles: binding.roles,
                  },
                },
              }),
            };
          },
        },
        close: async () => {
          sandboxEvents.push(`${activeRole}:context-closed`);
        },
      };
    };

    launchMock.mockImplementationOnce(async () => ({
      newContext: async () => createRoleContextStub(),
      close: async () => {},
    }));

    return {
      run: async () => {
        let caughtError: Error | null = null;
        try {
          process.chdir(tmpDir);
          try {
            await runTripRecordMain();
          } catch (err) {
            caughtError = err as Error;
          }
          const raw = readFileSync(
            join(tmpDir, ".artifacts", "agency-shared", "trip-record.json"),
            "utf8",
          );
          return {
            caughtError,
            raw,
            sandboxEvents,
            parsed: JSON.parse(raw) as {
              status: string;
              pendingChecks?: string[];
              checks: Array<Record<string, unknown>>;
            },
          };
        } finally {
          process.chdir(originalCwd);
          for (const [k, v] of Object.entries(savedEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
          }
          rmSync(tmpDir, { recursive: true, force: true });
        }
      },
    };
  }

  it("keeps viewer refusal persistence and audit correlation pending (no jobCreated, no leaks) when audit evidence is absent", async () => {
    const { caughtError, raw, parsed } =
      await runWithTripRecordSandbox(null).run();
    expect(caughtError).toBeNull();
    expect(parsed.status).toBe("pending");
    const byCheck = new Map(parsed.checks.map((c) => [c.check as string, c]));
    const viewerExport = byCheck.get("viewer:R11-controlled-export")!;
    expect(viewerExport.status).toBe("pending");
    expect("jobCreated" in viewerExport).toBe(false);
    expect(viewerExport.persistenceVerification).toMatchObject({
      status: "pending",
      authoritativeNoJobCreatedVerified: false,
    });
    expect(byCheck.get("exporter:R11-controlled-export")?.status).toBe("pass");
    expect(byCheck.get("R11-access-audit-and-persistence")).toMatchObject({
      status: "pending",
      reason: "platform-admin-audit-evidence-not-provided",
    });
    expect(raw).not.toContain("agency-synth@example.invalid");
    expect(raw).not.toContain("synth-viewer-password");
    expect(raw).not.toContain("X-Goog-Signature");
    expect(findSensitiveReceiptLeaks(parsed)).toEqual([]);
  });

  const FOREIGN_JOB = {
    agencyId: "agency_synth_other",
    jobId: "JOB-synth-foreign",
  };
  const FOREIGN_STATUS_PATH = `/api/agency/trip-records/export-jobs/${FOREIGN_JOB.jobId}`;
  const FOREIGN_CHECKS = [
    "exporter:R11-non-owned-export-status-refusal",
    "exporter:R11-non-owned-export-download-refusal",
  ];
  const nonOwnedRefusal = () => ({
    status: 404,
    payload: { error: { code: "MULTI_TAXI_EXPORT_JOB_NOT_FOUND" } },
  });

  it("sends the exporter's non-owned status and download GETs once each before closing the context and hands both refusals to the audit check", async () => {
    const { caughtError, parsed, sandboxEvents } =
      await runWithTripRecordSandbox(null, {
        foreignExportJob: FOREIGN_JOB,
        foreignExportResponse: nonOwnedRefusal,
      }).run();
    expect(caughtError).toBeNull();
    expect(sandboxEvents).toEqual([
      "viewer:context-closed",
      `exporter:GET ${FOREIGN_STATUS_PATH}`,
      `exporter:GET ${FOREIGN_STATUS_PATH}/download`,
      "exporter:context-closed",
    ]);
    const byCheck = new Map(parsed.checks.map((c) => [c.check as string, c]));
    for (const label of FOREIGN_CHECKS) {
      expect(byCheck.get(label)).toMatchObject({
        status: "pass",
        claim: "non-owned-export-job-refused",
        foreignAgencyOwnership: {
          status: "not-verified",
          reason: "platform-side-readback-required",
        },
      });
    }
    const audit = byCheck.get("R11-access-audit-and-persistence")!;
    expect(audit.status).toBe("pending");
    expect(audit.operationResults).toEqual(
      expect.arrayContaining(
        ["export_status", "export_download"].map((action) => ({
          operationKey: `exporter:${action}_denied`,
          role: "exporter",
          action,
          status: "pending",
          reason: "platform-admin-audit-evidence-not-provided",
        })),
      ),
    );
    expect(parsed.status).toBe("pending");
    expect(findSensitiveReceiptLeaks(parsed)).toEqual([]);
  });

  it("keeps the non-owned checks pending without requests when no foreign job is given, and still probes download after a failed status refusal", async () => {
    const absent = await runWithTripRecordSandbox(null).run();
    expect(absent.caughtError).toBeNull();
    expect(absent.parsed.status).toBe("pending");
    expect(absent.parsed.pendingChecks).toEqual(
      expect.arrayContaining(FOREIGN_CHECKS),
    );
    expect(absent.sandboxEvents).toEqual([
      "viewer:context-closed",
      "exporter:context-closed",
    ]);

    const missingJob = await runWithTripRecordSandbox(null, {
      foreignExportJob: FOREIGN_JOB,
      foreignExportResponse: (path) =>
        path === FOREIGN_STATUS_PATH
          ? {
              status: 404,
              payload: { error: { code: "REPORT_JOB_NOT_FOUND" } },
            }
          : nonOwnedRefusal(),
    }).run();
    expect(missingJob.caughtError?.message).toBe("probe-has-failed-checks");
    expect(missingJob.parsed.status).toBe("fail");
    const results = new Map(
      missingJob.parsed.checks.map((c) => [c.check as string, c]),
    );
    const foreignStatusCheck = results.get(FOREIGN_CHECKS[0]!);
    expect(foreignStatusCheck).toEqual({
      check: FOREIGN_CHECKS[0],
      status: "fail",
      reason: "non-owned-export-job-does-not-exist",
      failureOrigin: "independent",
      startedOffsetMs: expect.any(Number),
      durationMs: expect.any(Number),
    });
    expect(Number.isFinite(foreignStatusCheck?.startedOffsetMs)).toBe(true);
    expect(
      foreignStatusCheck?.startedOffsetMs as number,
    ).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(foreignStatusCheck?.durationMs)).toBe(true);
    expect(foreignStatusCheck?.durationMs as number).toBeGreaterThanOrEqual(0);
    expect(results.get(FOREIGN_CHECKS[1]!)?.status).toBe("pass");
    // Only the observed refusal is reported to the audit evaluator.
    expect(
      (
        results.get("R11-access-audit-and-persistence")!
          .operationResults as Array<{ operationKey: string }>
      )
        .map((entry) => entry.operationKey)
        .filter((key) => key.endsWith("_denied")),
    ).toEqual(["exporter:export_download_denied"]);
  });

  it("marks daily dispatch cascading when detail refresh fails and independent when a row exists with incomplete correlation fields", async () => {
    const secondFixture = {
      agencyId: AGENCY_ID,
      recordId: "mtr_fixture_second",
      orderId: "order_fixture_second",
      tripId: "trip_fixture_second",
      serviceDate: "2026-11-20",
    };

    // Direction 1: detail refresh fails -> daily dispatch & controlled export cascade
    const cascaded = await runWithTripRecordSandbox(null, {
      secondFixture,
      failDetailRecordIds: [SCOPE.recordId, secondFixture.recordId],
    }).run();
    expect(cascaded.caughtError?.message).toBe("probe-has-failed-checks");
    expect(cascaded.parsed.status).toBe("fail");
    const cascadedByCheck = new Map(
      cascaded.parsed.checks.map((c) => [c.check as string, c]),
    );
    for (const role of ["viewer", "exporter"] as const) {
      expect(cascadedByCheck.get(`${role}:R11-detail-refresh`)).toMatchObject({
        status: "fail",
        reason: "navigation-timeout",
        failureOrigin: "independent",
      });
      expect(
        cascadedByCheck.get(`${role}:R11-detail-refresh`)?.cascadedFrom,
      ).toBeUndefined();

      expect(
        cascadedByCheck.get(`${role}:R13-dated-daily-dispatch`),
      ).toMatchObject({
        status: "fail",
        reason: "detail-prerequisite",
        failureOrigin: "cascading",
        cascadedFrom: [`${role}:R11-detail-refresh`],
      });
      expect(
        cascadedByCheck.get(`${role}:R11-controlled-export`),
      ).toMatchObject({
        status: "fail",
        reason: "detail-prerequisite",
        failureOrigin: "cascading",
        cascadedFrom: [`${role}:R11-detail-refresh`],
      });

      expect(
        cascadedByCheck.get(`${role}:R11-second-fixture-detail-refresh`),
      ).toMatchObject({
        status: "fail",
        reason: "navigation-timeout",
        failureOrigin: "independent",
      });
      expect(
        cascadedByCheck.get(`${role}:R11-second-fixture-detail-refresh`)
          ?.cascadedFrom,
      ).toBeUndefined();

      expect(
        cascadedByCheck.get(`${role}:R13-second-fixture-dated-daily-dispatch`),
      ).toMatchObject({
        status: "fail",
        reason: "second-detail-prerequisite",
        failureOrigin: "cascading",
        cascadedFrom: [`${role}:R11-second-fixture-detail-refresh`],
      });
    }

    // Direction 2: detail refresh passes with row missing correlation fields -> independent failure
    const incomplete = await runWithTripRecordSandbox(null, {
      secondFixture,
      detailRowOverride: { dropoff_at: null },
      secondDetailRowOverride: { dropoff_at: null },
    }).run();
    expect(incomplete.caughtError?.message).toBe("probe-has-failed-checks");
    expect(incomplete.parsed.status).toBe("fail");
    const incompleteByCheck = new Map(
      incomplete.parsed.checks.map((c) => [c.check as string, c]),
    );
    for (const role of ["viewer", "exporter"] as const) {
      expect(incompleteByCheck.get(`${role}:R11-detail-refresh`)?.status).toBe(
        "pass",
      );
      expect(
        incompleteByCheck.get(`${role}:R13-dated-daily-dispatch`),
      ).toMatchObject({
        status: "fail",
        reason: "daily-dispatch-trip-correlation-fields-required",
        failureOrigin: "independent",
      });
      expect(
        incompleteByCheck.get(`${role}:R13-dated-daily-dispatch`)?.cascadedFrom,
      ).toBeUndefined();

      expect(
        incompleteByCheck.get(`${role}:R11-second-fixture-detail-refresh`)
          ?.status,
      ).toBe("pass");
      expect(
        incompleteByCheck.get(
          `${role}:R13-second-fixture-dated-daily-dispatch`,
        ),
      ).toMatchObject({
        status: "fail",
        reason: "daily-dispatch-trip-correlation-fields-required",
        failureOrigin: "independent",
      });
      expect(
        incompleteByCheck.get(`${role}:R13-second-fixture-dated-daily-dispatch`)
          ?.cascadedFrom,
      ).toBeUndefined();
    }
  });

  it("fails main() when AGENCY_ACCESS_AUDIT_EVIDENCE_PATH reports a cross-SHA bundle or a viewer-created persistent job", async () => {
    const crossVersion = await runWithTripRecordSandbox({
      auditEvidence: {
        runtimeSha: OTHER_SHA,
        agencyId: AGENCY_ID,
        records: [],
      },
    }).run();
    expect(crossVersion.caughtError?.message).toBe("probe-has-failed-checks");
    expect(crossVersion.parsed.status).toBe("fail");
    const crossCheck = crossVersion.parsed.checks.find(
      (c) => c.check === "R11-access-audit-and-persistence",
    );
    expect(crossCheck).toMatchObject({
      status: "fail",
      reason: "audit-evidence-runtime-sha-mismatch",
    });

    const jobCreatedAfter403 = await runWithTripRecordSandbox({
      persistenceEvidence: {
        agencyId: AGENCY_ID,
        jobs: [
          {
            jobId: "JOB-unexpected-viewer",
            agencyId: AGENCY_ID,
            requestedByPrincipalId: VIEWER_BINDING.principalId,
          },
        ],
      },
    }).run();
    expect(jobCreatedAfter403.caughtError?.message).toBe(
      "probe-has-failed-checks",
    );
    expect(
      jobCreatedAfter403.parsed.checks.find(
        (c) => c.check === "R11-access-audit-and-persistence",
      ),
    ).toMatchObject({
      status: "fail",
      reason: "viewer-refusal-created-persistent-export-job",
    });
  });

  it("Round-4 Finding 4: fails main() with zero echo when viewer 403 contains data or exporter create 201 violates status/replay contract", async () => {
    const mainContradiction = await runWithTripRecordSandbox(null, {
      viewerCreatePayload: {
        error: { code: "AUTH_SCOPE_DENIED", trace_id: "t-v" },
        data: { job_id: "JOB-v", status: "pending", idempotent_replay: false },
      },
    }).run();
    expect(mainContradiction.caughtError?.message).toBe(
      "probe-has-failed-checks",
    );
    expect(mainContradiction.parsed.status).toBe("fail");
    expect(mainContradiction.raw).not.toContain("JOB-v");
    expect(mainContradiction.raw).not.toContain("jobCreated");
    const viewerCheck = mainContradiction.parsed.checks.find(
      (c) => c.check === "viewer:R11-controlled-export",
    );
    expect(viewerCheck).toMatchObject({
      status: "fail",
      reason: "api-error-envelope-unexpected-data",
    });

    const badExporterCreate = await runWithTripRecordSandbox(null, {
      exporterCreatePayload: {
        job_id: "JOB-synth-1",
        status: "INVALID",
      },
    }).run();
    expect(badExporterCreate.caughtError?.message).toBe(
      "probe-has-failed-checks",
    );
    expect(badExporterCreate.parsed.status).toBe("fail");
    const exporterCheck = badExporterCreate.parsed.checks.find(
      (c) => c.check === "exporter:R11-controlled-export",
    );
    expect(exporterCheck).toMatchObject({
      status: "fail",
      reason: "export-create-status-invalid",
    });
  });

  it("Round-6 Finding 1B & 5 (trip-record.mjs main()): rejects forbidden toll_minor polyline without echo and rejects invalid/future status timestamps", async () => {
    const polylineOnly = await runWithTripRecordSandbox(null, {
      detailRowOverride: {
        toll_minor: { encodedPolyline: "SYNTHETIC_POLYLINE_MARKER" },
      },
    }).run();
    expect(polylineOnly.caughtError?.message).toBe("probe-has-failed-checks");
    expect(polylineOnly.raw).not.toContain("SYNTHETIC_POLYLINE_MARKER");
    expect(polylineOnly.raw).not.toContain("encodedPolyline");
    const polylineViewerDetail = polylineOnly.parsed.checks.find(
      (c) => c.check === "viewer:R11-detail-refresh",
    );
    expect(polylineViewerDetail).toMatchObject({
      status: "fail",
      reason: "sensitive-field-detected-in-receipt",
    });

    const polylineWithFlatRefusal = await runWithTripRecordSandbox(null, {
      detailRowOverride: {
        toll_minor: { encodedPolyline: "SYNTHETIC_POLYLINE_MARKER" },
      },
      viewerCreatePayload: { error: "CSRF_TOKEN_INVALID" },
    }).run();
    expect(polylineWithFlatRefusal.caughtError?.message).toBe(
      "probe-has-failed-checks",
    );
    expect(polylineWithFlatRefusal.parsed.status).toBe("fail");
    expect(polylineWithFlatRefusal.raw).not.toContain(
      "SYNTHETIC_POLYLINE_MARKER",
    );
    expect(polylineWithFlatRefusal.raw).not.toContain("encodedPolyline");

    const nullTollPass = await runWithTripRecordSandbox(null, {
      tripRowOverride: { toll_minor: null },
    }).run();
    expect(nullTollPass.caughtError).toBeNull();
    expect(
      nullTollPass.parsed.checks.find(
        (c) => c.check === "viewer:R11-detail-refresh",
      ),
    ).toMatchObject({
      status: "pass",
      tollMinor: null,
    });

    const futureCreatedAt = await runWithTripRecordSandbox(null, {
      statusPayloadOverride: { created_at: "2099-11-20T04:01:20.000Z" },
    }).run();
    expect(futureCreatedAt.caughtError?.message).toBe(
      "probe-has-failed-checks",
    );
    expect(
      futureCreatedAt.parsed.checks.find(
        (c) => c.check === "exporter:R11-controlled-export",
      ),
    ).toMatchObject({
      status: "fail",
      reason: "export-job-updated-at-before-created-at",
    });

    const bothFutureTimestamps = await runWithTripRecordSandbox(null, {
      statusPayloadOverride: {
        created_at: "2099-11-20T04:01:20.000Z",
        updated_at: "2099-11-20T04:01:40.000Z",
      },
    }).run();
    expect(bothFutureTimestamps.caughtError?.message).toBe(
      "probe-has-failed-checks",
    );
    expect(
      bothFutureTimestamps.parsed.checks.find(
        (c) => c.check === "exporter:R11-controlled-export",
      ),
    ).toMatchObject({
      status: "fail",
      reason: "export-job-created-at-after-observed-at",
    });

    const missingTimestamps = await runWithTripRecordSandbox(null, {
      statusPayloadOverride: { created_at: undefined, updated_at: undefined },
    }).run();
    expect(missingTimestamps.caughtError?.message).toBe(
      "probe-has-failed-checks",
    );
    expect(
      missingTimestamps.parsed.checks.find(
        (c) => c.check === "exporter:R11-controlled-export",
      ),
    ).toMatchObject({
      status: "fail",
      reason: "export-job-created-at-invalid",
    });
  });

  it("Round-7 Findings 2, 3 & 6 (trip-record.mjs main()): rejects dirty pickup_at with zero echo, numeric/pre-request status timestamps on non-replay, and mismatched inner download.manifest_hash", async () => {
    const dirtyPickupOnly = await runWithTripRecordSandbox(null, {
      detailRowOverride: {
        pickup_at: "SYNTHETIC_MARKER 2026-11-19 21:01:33Z",
      },
    }).run();
    expect(dirtyPickupOnly.caughtError?.message).toBe(
      "probe-has-failed-checks",
    );
    expect(dirtyPickupOnly.parsed.status).toBe("fail");
    expect(dirtyPickupOnly.raw).not.toContain("SYNTHETIC_MARKER");
    expect(
      dirtyPickupOnly.parsed.checks.find(
        (c) => c.check === "viewer:R11-detail-refresh",
      ),
    ).toMatchObject({
      status: "fail",
      reason: "record-pickup-at-invalid",
    });

    const dirtyPickupWithFlatRefusal = await runWithTripRecordSandbox(null, {
      detailRowOverride: {
        pickup_at: "SYNTHETIC_MARKER 2026-11-19 21:01:33Z",
      },
      viewerCreatePayload: { error: "AUTH_SCOPE_DENIED" },
    }).run();
    expect(dirtyPickupWithFlatRefusal.caughtError?.message).toBe(
      "probe-has-failed-checks",
    );
    expect(dirtyPickupWithFlatRefusal.parsed.status).toBe("fail");
    expect(dirtyPickupWithFlatRefusal.raw).not.toContain("SYNTHETIC_MARKER");

    const numericStatusTimestamps = await runWithTripRecordSandbox(null, {
      statusPayloadOverride: { created_at: "1", updated_at: "2" },
    }).run();
    expect(numericStatusTimestamps.caughtError?.message).toBe(
      "probe-has-failed-checks",
    );
    expect(
      numericStatusTimestamps.parsed.checks.find(
        (c) => c.check === "exporter:R11-controlled-export",
      ),
    ).toMatchObject({
      status: "fail",
      reason: "export-job-created-at-invalid",
    });

    const preRequestNonReplay = await runWithTripRecordSandbox(null, {
      statusPayloadOverride: {
        created_at: "2000-01-01T00:00:00.000Z",
        updated_at: "2000-01-01T00:00:01.000Z",
      },
    }).run();
    expect(preRequestNonReplay.caughtError?.message).toBe(
      "probe-has-failed-checks",
    );
    expect(
      preRequestNonReplay.parsed.checks.find(
        (c) => c.check === "exporter:R11-controlled-export",
      ),
    ).toMatchObject({
      status: "fail",
      reason: "export-job-created-at-before-create-request",
    });

    const preRequestTrueReplay = await runWithTripRecordSandbox(null, {
      exporterCreatePayload: {
        job_id: "JOB-synth-1",
        status: "completed",
        idempotent_replay: true,
      },
      statusPayloadOverride: {
        created_at: "2000-01-01T00:00:00.000Z",
        updated_at: "2000-01-01T00:00:01.000Z",
      },
    }).run();
    expect(preRequestTrueReplay.caughtError).toBeNull();
    expect(
      preRequestTrueReplay.parsed.checks.find(
        (c) => c.check === "exporter:R11-controlled-export",
      ),
    ).toMatchObject({
      status: "pass",
      idempotentReplay: true,
    });

    const mismatchedInnerHash = await runWithTripRecordSandbox(null, {
      downloadInnerOverride: { manifest_hash: "d".repeat(64) },
    }).run();
    expect(mismatchedInnerHash.caughtError?.message).toBe(
      "probe-has-failed-checks",
    );
    expect(
      mismatchedInnerHash.parsed.checks.find(
        (c) => c.check === "exporter:R11-controlled-export",
      ),
    ).toMatchObject({
      status: "fail",
      reason: "download-manifest-hash-mismatch",
    });

    const missingInnerHash = await runWithTripRecordSandbox(null, {
      downloadInnerOverride: { manifest_hash: undefined },
    }).run();
    expect(missingInnerHash.caughtError?.message).toBe(
      "probe-has-failed-checks",
    );
    expect(
      missingInnerHash.parsed.checks.find(
        (c) => c.check === "exporter:R11-controlled-export",
      ),
    ).toMatchObject({
      status: "fail",
      reason: "download-inner-manifest-hash-invalid",
    });
  });

  it("evaluatePlatformAdminAuditCheck cleanly fails on unreadable evidence file", () => {
    const res = evaluatePlatformAdminAuditCheck(
      { runtimeSha: RUNTIME_SHA, fixture: { agencyId: AGENCY_ID } },
      {},
      { [AUDIT_EVIDENCE_ENV_VAR]: "/nonexistent/audit-bundle.json" },
    );
    expect(res).toMatchObject({
      status: "fail",
      reason: "audit-evidence-bundle-unreadable",
    });
  });
});

describe("PR #3942 Codex2 round-2 Findings 1-6 regressions", () => {
  it("Round-2 Finding 1: rejects fabricated 403 owner-mismatch and invalid HTTP/reason combinations while preserving 404/400/409 positives", () => {
    const ownerMismatch403 = buildPositiveMatrix();
    ownerMismatch403.operations[11] = {
      ...ownerMismatch403.operations[11]!,
      httpStatus: 403,
      expectedReasonCode: "MULTI_TAXI_EXPORT_OWNER_MISMATCH",
    };
    ownerMismatch403.auditEvidence.records[11] = {
      ...ownerMismatch403.auditEvidence.records[11]!,
      reasonCode: "MULTI_TAXI_EXPORT_OWNER_MISMATCH",
    };
    expect(evaluateAgencyAccessAuditEvidence(ownerMismatch403)).toMatchObject({
      status: "fail",
      reason: "unsupported-operation-reason-code",
    });

    const queryInvalid500 = buildPositiveMatrix();
    queryInvalid500.operations[5] = {
      ...queryInvalid500.operations[5]!,
      httpStatus: 500,
    };
    expect(evaluateAgencyAccessAuditEvidence(queryInvalid500)).toMatchObject({
      status: "fail",
      reason: "operation-http-status-mismatch",
    });

    const conflict400 = buildPositiveMatrix();
    conflict400.operations[7] = {
      ...conflict400.operations[7]!,
      httpStatus: 400,
    };
    expect(evaluateAgencyAccessAuditEvidence(conflict400)).toMatchObject({
      status: "fail",
      reason: "operation-http-status-mismatch",
    });

    // Cross-ownership 404 MULTI_TAXI_EXPORT_JOB_NOT_FOUND, 400 AGENCY_QUERY_INVALID, 409 conflict stay passing.
    expect(
      evaluateAgencyAccessAuditEvidence(buildPositiveMatrix()),
    ).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-2 Finding 2: enforces queryScope status coverage, boolean truncated/complete types, and job attribution matching", () => {
    const partialStatus = buildPositiveMatrix();
    partialStatus.persistenceEvidence = {
      ...partialStatus.persistenceEvidence,
      queryScope: {
        ...partialStatus.persistenceEvidence.queryScope,
        status: "completed",
      },
      jobs: [],
    };
    const partialRes = evaluateAgencyAccessAuditEvidence(partialStatus);
    expect(partialRes.status).toBe("pending");
    expect(partialRes.reason).toBe(
      "persistence-readback-status-scope-incomplete",
    );
    expect(
      partialRes.viewerNoJobCreatedPersistence
        .authoritativeNoJobCreatedVerified,
    ).toBe(false);

    const strTruncated = buildPositiveMatrix();
    strTruncated.persistenceEvidence = {
      ...strTruncated.persistenceEvidence,
      queryScope: {
        ...strTruncated.persistenceEvidence.queryScope,
        truncated: "true",
      },
      jobs: [],
    };
    const strTruncRes = evaluateAgencyAccessAuditEvidence(strTruncated);
    expect(strTruncRes.status).toBe("fail");
    expect(strTruncRes.reason).toBe("invalid-persistence-query-scope");
    expect(
      strTruncRes.viewerNoJobCreatedPersistence
        .authoritativeNoJobCreatedVerified,
    ).toBe(false);

    const viewerScopedWithExporterJob = buildPositiveMatrix();
    viewerScopedWithExporterJob.persistenceEvidence = {
      ...viewerScopedWithExporterJob.persistenceEvidence,
      queryScope: {
        source: "admin.phase1_report_jobs",
        jobType: "multi_taxi_trip_records",
        agencyId: AGENCY_ID,
        requestedByActorId: VIEWER_BINDING.principalId,
      },
    };
    expect(
      evaluateAgencyAccessAuditEvidence(viewerScopedWithExporterJob),
    ).toMatchObject({
      status: "fail",
      reason: "persistence-job-outside-query-scope",
    });

    const viewerZeroFourStatuses = buildPositiveMatrix();
    viewerZeroFourStatuses.persistenceEvidence = {
      ...viewerZeroFourStatuses.persistenceEvidence,
      queryScope: {
        source: "admin.phase1_report_jobs",
        jobType: "multi_taxi_trip_records",
        agencyId: AGENCY_ID,
        requestedByActorId: VIEWER_BINDING.principalId,
        statuses: ["pending", "running", "completed", "failed"],
      },
      jobs: [],
    };
    expect(
      evaluateAgencyAccessAuditEvidence(viewerZeroFourStatuses),
    ).toMatchObject({
      status: "pending",
      reason: "persistence-readback-status-scope-incomplete",
      viewerNoJobCreatedPersistence: {
        status: "pending",
        authoritativeNoJobCreatedVerified: false,
      },
    });

    const viewerZeroAllStatuses = buildPositiveMatrix();
    viewerZeroAllStatuses.persistenceEvidence = {
      ...viewerZeroAllStatuses.persistenceEvidence,
      queryScope: {
        source: "admin.phase1_report_jobs",
        jobType: "multi_taxi_trip_records",
        agencyId: AGENCY_ID,
        requestedByActorId: VIEWER_BINDING.principalId,
        statuses: [
          "pending",
          "queued",
          "running",
          "completed",
          "failed",
          "expired",
        ],
      },
      jobs: [],
    };
    expect(
      evaluateAgencyAccessAuditEvidence(viewerZeroAllStatuses),
    ).toMatchObject({
      status: "pass",
      viewerNoJobCreatedPersistence: {
        status: "verified",
        authoritativeNoJobCreatedVerified: true,
      },
    });
  });

  it("Round-2 Finding 3: distinguishes missing fields from explicit null, rejects pre-record collectedAt, and keeps all-null-requestId sample pending", () => {
    const auditBeforeRecord = buildPositiveMatrix();
    auditBeforeRecord.auditEvidence = {
      ...auditBeforeRecord.auditEvidence,
      collectedAt: auditBeforeRecord.window.startedAt,
    };
    expect(evaluateAgencyAccessAuditEvidence(auditBeforeRecord)).toMatchObject({
      status: "fail",
      reason: "audit-collected-at-before-record",
    });

    const persBeforeRefusalAudit = buildPositiveMatrix();
    persBeforeRefusalAudit.auditEvidence.records[1] = {
      ...persBeforeRefusalAudit.auditEvidence.records[1]!,
      occurredAt: "2026-11-20T04:00:22.000Z",
    };
    persBeforeRefusalAudit.persistenceEvidence = {
      ...persBeforeRefusalAudit.persistenceEvidence,
      collectedAt: "2026-11-20T04:00:21.000Z",
      jobs: [],
    };
    const persBeforeRes = evaluateAgencyAccessAuditEvidence(
      persBeforeRefusalAudit,
    );
    expect(persBeforeRes.status).toBe("fail");
    expect(persBeforeRes.reason).toBe(
      "persistence-collected-at-before-refusal",
    );
    expect(
      persBeforeRes.viewerNoJobCreatedPersistence
        .authoritativeNoJobCreatedVerified,
    ).toBe(false);

    const omittedFields = buildPositiveMatrix();
    const rec1 = { ...omittedFields.auditEvidence.records[1]! } as Record<
      string,
      unknown
    >;
    delete rec1.resourceId;
    delete rec1.rowCount;
    delete rec1.totalCount;
    delete rec1.exportManifestHash;
    omittedFields.auditEvidence.records[1] =
      rec1 as unknown as AgencyAccessLogRecord;
    expect(evaluateAgencyAccessAuditEvidence(omittedFields)).toMatchObject({
      status: "fail",
      reason: "invalid-access-log-contract",
    });

    const allNullReqIds = buildPositiveMatrix();
    allNullReqIds.auditEvidence.records =
      allNullReqIds.auditEvidence.records.map((rec) => ({
        ...rec,
        requestId: null,
      }));
    expect(evaluateAgencyAccessAuditEvidence(allNullReqIds)).toMatchObject({
      status: "pending",
      reason: "audit-records-missing-correlatable-request-id",
    });

    const allNullAgencyMismatch = buildPositiveMatrix();
    allNullAgencyMismatch.auditEvidence.records =
      allNullAgencyMismatch.auditEvidence.records.map((rec, idx) => ({
        ...rec,
        requestId: null,
        ...(idx === 0 ? { agencyId: "agency_other" } : {}),
      }));
    expect(
      evaluateAgencyAccessAuditEvidence(allNullAgencyMismatch),
    ).toMatchObject({
      status: "fail",
      reason: "audit-agency-mismatch",
    });
  });

  it("Round-2 Finding 4: rejects shared membershipId or non-null sessionId across distinct principals while allowing nullable sessionId", () => {
    const sharedMembership = buildPositiveMatrix();
    sharedMembership.roleBindings = {
      viewer: {
        ...VIEWER_BINDING,
        membershipId: EXPORTER_BINDING.membershipId,
      },
      exporter: EXPORTER_BINDING,
    };
    for (let i = 0; i < 4; i++) {
      sharedMembership.auditEvidence.records[i] = {
        ...sharedMembership.auditEvidence.records[i]!,
        membershipId: EXPORTER_BINDING.membershipId!,
      };
    }
    expect(evaluateAgencyAccessAuditEvidence(sharedMembership)).toMatchObject({
      status: "fail",
      reason: "duplicate-role-membership-binding",
    });

    const sharedSession = buildPositiveMatrix();
    sharedSession.roleBindings = {
      viewer: {
        ...VIEWER_BINDING,
        sessionId: EXPORTER_BINDING.sessionId,
      },
      exporter: EXPORTER_BINDING,
    };
    for (let i = 0; i < 4; i++) {
      sharedSession.auditEvidence.records[i] = {
        ...sharedSession.auditEvidence.records[i]!,
        sessionId: EXPORTER_BINDING.sessionId!,
      };
    }
    expect(evaluateAgencyAccessAuditEvidence(sharedSession)).toMatchObject({
      status: "fail",
      reason: "duplicate-role-session-binding",
    });

    const bothNullSession = buildPositiveMatrix();
    bothNullSession.roleBindings = {
      viewer: { ...VIEWER_BINDING, sessionId: null },
      exporter: { ...EXPORTER_BINDING, sessionId: null },
    };
    bothNullSession.auditEvidence.records =
      bothNullSession.auditEvidence.records.map((rec) => ({
        ...rec,
        sessionId: null,
      }));
    expect(evaluateAgencyAccessAuditEvidence(bothNullSession)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-2 Finding 5: exportRecord checks status job_id/actor/scope and records multi-poll status ops; buildViewerExportRefusalReceipt refuses empty synthesis", async () => {
    const row = {
      record_id: SCOPE.recordId,
      order_id: SCOPE.orderId,
      trip_id: SCOPE.tripId,
      route: { source: "driver_gps" },
      collected_fare_minor: 25000,
      payment_status: "captured",
      toll_minor: 0,
      retain_until: "2030-01-01T00:00:00Z",
    };
    const cfg = {
      origin: "https://fixture.invalid",
      runtimeSha: RUNTIME_SHA,
      fixture: { agencyId: AGENCY_ID, ...SCOPE },
    };

    const badJobIdPage = createExportPageStub({
      role: "exporter",
      statusPayloads: [
        {
          job_id: "JOB-other",
          status: "completed",
          scope: {
            record_id: SCOPE.recordId,
            order_id: SCOPE.orderId,
            trip_id: SCOPE.tripId,
          },
          record_count: 1,
          requested_by_actor_id: EXPORTER_BINDING.principalId,
          agency_id: AGENCY_ID,
          download_available: true,
        },
      ],
    });
    await expect(
      exportRecord(
        badJobIdPage,
        "exporter",
        cfg,
        row,
        playwrightExpectMock,
        EXPORTER_BINDING,
      ),
    ).rejects.toThrow("export-job-id-mismatch");

    const badActorPage = createExportPageStub({
      role: "exporter",
      statusPayloads: [
        {
          job_id: "JOB-synth-1",
          status: "completed",
          scope: {
            record_id: SCOPE.recordId,
            order_id: SCOPE.orderId,
            trip_id: SCOPE.tripId,
          },
          record_count: 1,
          requested_by_actor_id: VIEWER_BINDING.principalId,
          agency_id: AGENCY_ID,
          download_available: true,
        },
      ],
    });
    await expect(
      exportRecord(
        badActorPage,
        "exporter",
        cfg,
        row,
        playwrightExpectMock,
        EXPORTER_BINDING,
      ),
    ).rejects.toThrow("export-job-actor-mismatch");

    const badScopePage = createExportPageStub({
      role: "exporter",
      statusPayloads: [
        {
          job_id: "JOB-synth-1",
          status: "completed",
          scope: {
            record_id: "mtr_other",
            order_id: SCOPE.orderId,
            trip_id: SCOPE.tripId,
          },
          record_count: 1,
          requested_by_actor_id: EXPORTER_BINDING.principalId,
          agency_id: AGENCY_ID,
          download_available: true,
        },
      ],
    });
    await expect(
      exportRecord(
        badScopePage,
        "exporter",
        cfg,
        row,
        playwrightExpectMock,
        EXPORTER_BINDING,
      ),
    ).rejects.toThrow("export-job-scope-mismatch");

    const multiPollNow = Date.now();
    const multiPollPage = createExportPageStub({
      role: "exporter",
      statusPayloads: [
        {
          job_id: "JOB-synth-1",
          status: "pending",
          scope: {
            record_id: SCOPE.recordId,
            order_id: SCOPE.orderId,
            trip_id: SCOPE.tripId,
          },
          record_count: 1,
          requested_by_actor_id: EXPORTER_BINDING.principalId,
          agency_id: AGENCY_ID,
          download_available: false,
          created_at: new Date(multiPollNow).toISOString(),
          updated_at: new Date(multiPollNow + 50).toISOString(),
        },
        {
          job_id: "JOB-synth-1",
          status: "completed",
          scope: {
            record_id: SCOPE.recordId,
            order_id: SCOPE.orderId,
            trip_id: SCOPE.tripId,
          },
          record_count: 1,
          requested_by_actor_id: EXPORTER_BINDING.principalId,
          agency_id: AGENCY_ID,
          download_available: true,
          created_at: new Date(multiPollNow).toISOString(),
          updated_at: new Date(multiPollNow + 100).toISOString(),
        },
      ],
    });
    const multiPollReceipt = await exportRecord(
      multiPollPage,
      "exporter",
      cfg,
      row,
      playwrightExpectMock,
      EXPORTER_BINDING,
    );
    expect(
      (multiPollReceipt.operations as Array<Record<string, unknown>>).map(
        (op) => op.operationKey,
      ),
    ).toEqual([
      "exporter:export_preview",
      "exporter:export_create",
      "exporter:export_status:1",
      "exporter:export_status:2",
      "exporter:export_download",
    ]);

    expect(() =>
      buildViewerExportRefusalReceipt({ agencyId: AGENCY_ID }),
    ).toThrow("observed-viewer-refusal-required");

    const missingCodeRefusal = buildViewerExportRefusalReceipt({
      agencyId: AGENCY_ID,
      scope: SCOPE,
      preview: {
        status: 403,
        errorCode: null,
        requestIdInfo: {
          requestId: null,
          provenance: "unavailable-bff-proxy-strips-x-request-id",
        },
        observedAt: "2026-11-20T04:00:00.000Z",
      },
      create: {
        status: 403,
        errorCode: null,
        requestIdInfo: {
          requestId: null,
          provenance: "unavailable-bff-proxy-strips-x-request-id",
        },
        observedAt: "2026-11-20T04:00:01.000Z",
      },
    });
    expect(missingCodeRefusal.status).toBe("pending");
    expect(
      (missingCodeRefusal.observedRefusal as Record<string, unknown>).status,
    ).toBe("pending");
  });

  it("Round-2 Finding 6: rejects/strips synthetic IPv6 and driverLicenseNumber without echoing on pass, pending, or fail receipts", () => {
    for (const variant of [
      "positive",
      "nullAudit",
      "agencyMismatch",
    ] as const) {
      const m = buildPositiveMatrix();
      m.operations[0] = {
        ...m.operations[0]!,
        operationKey: "viewer:export_preview:2001:db8::1",
      };
      if (variant === "nullAudit") {
        (m as Record<string, unknown>).auditEvidence = null;
      } else if (variant === "agencyMismatch") {
        m.auditEvidence.records[0] = {
          ...m.auditEvidence.records[0]!,
          agencyId: "other",
        };
      }
      const res = evaluateAgencyAccessAuditEvidence(m);
      expect(res.status).toBe("fail");
      expect(res.reason).toBe("sensitive-field-detected-in-receipt");
      expect(JSON.stringify(res)).not.toContain("2001:db8::1");
    }

    for (const variant of [
      "positive",
      "nullAudit",
      "agencyMismatch",
    ] as const) {
      const m = buildPositiveMatrix();
      m.operations[0] = {
        ...m.operations[0]!,
        operationKey: "viewer:export_preview:ARBITRARY_LABEL_MARKER",
      };
      if (variant === "nullAudit") {
        (m as Record<string, unknown>).auditEvidence = null;
      } else if (variant === "agencyMismatch") {
        m.auditEvidence.records[0] = {
          ...m.auditEvidence.records[0]!,
          agencyId: "other",
        };
      }
      const res = evaluateAgencyAccessAuditEvidence(m);
      expect(res.status).toBe("fail");
      expect(res.reason).toBe("invalid-operation-key");
      expect(JSON.stringify(res)).not.toContain("ARBITRARY_LABEL_MARKER");
    }

    expect(() =>
      buildViewerExportRefusalReceipt({
        agencyId: AGENCY_ID,
        scope: {
          ...SCOPE,
          driverLicenseNumber: "SYNTHETIC_LICENSE_MARKER",
        } as unknown as Record<string, unknown>,
        preview: {
          status: 403,
          errorCode: "AUTH_SCOPE_DENIED",
          requestIdInfo: {
            requestId: "req-v-1",
            provenance: "confirmed-x-request-id",
          },
          observedAt: "2026-11-20T04:00:00.000Z",
        },
        create: {
          status: 403,
          errorCode: "AUTH_SCOPE_DENIED",
          requestIdInfo: {
            requestId: "req-v-2",
            provenance: "confirmed-x-request-id",
          },
          observedAt: "2026-11-20T04:00:01.000Z",
        },
      }),
    ).toThrow("sensitive-field-detected-in-receipt");

    expect(() =>
      buildExporterExportReceipt({
        agencyId: AGENCY_ID,
        jobId: "JOB-synth-1",
        scope: {
          ...SCOPE,
          driverLicenseNumber: "SYNTHETIC_LICENSE_MARKER",
        },
        operations: [
          {
            role: "exporter",
            action: "export_preview",
            resourceType: "trip_record_export",
            expectedOutcome: "success",
            agencyId: AGENCY_ID,
            driverLicenseNumber: "SYNTHETIC_LICENSE_MARKER",
          },
        ],
      }),
    ).toThrow("sensitive-field-detected-in-receipt");

    const strippedExtra = buildExporterExportReceipt({
      agencyId: AGENCY_ID,
      jobId: "JOB-synth-1",
      scope: {
        ...SCOPE,
        arbitraryExtraField: "SHOULD_NOT_ECHO",
      },
      operations: [
        {
          role: "exporter",
          action: "export_preview",
          resourceType: "trip_record_export",
          expectedOutcome: "success",
          agencyId: AGENCY_ID,
          arbitraryExtraField: "SHOULD_NOT_ECHO",
        },
      ],
    });
    expect(JSON.stringify(strippedExtra)).not.toContain("SHOULD_NOT_ECHO");
    expect(JSON.stringify(strippedExtra)).not.toContain("arbitraryExtraField");
  });

  it("Round-3 Finding 1: enforces persistent queued/expired statuses, duplicate jobId rejection, and explicit job createdAt window check", () => {
    const base = buildPositiveMatrix();
    const legalQueued = structuredClone(base);
    legalQueued.persistenceEvidence.collectedAt = "2026-11-20T04:01:25.000Z";
    legalQueued.persistenceEvidence.jobs[0] = {
      ...legalQueued.persistenceEvidence.jobs[0]!,
      status: "queued",
      createdAt: "2026-11-20T04:01:20.000Z",
    };
    expect(evaluateAgencyAccessAuditEvidence(legalQueued)).toMatchObject({
      status: "pass",
      viewerNoJobCreatedPersistence: {
        status: "verified",
        authoritativeNoJobCreatedVerified: true,
      },
    });

    const viewerQueued = structuredClone(base);
    viewerQueued.persistenceEvidence.jobs.push({
      jobId: "JOB-v-queued",
      agencyId: AGENCY_ID,
      requestedByActorId: VIEWER_BINDING.principalId,
      status: "queued",
      createdAt: "2026-11-20T04:00:20.000Z",
    });
    expect(evaluateAgencyAccessAuditEvidence(viewerQueued)).toMatchObject({
      status: "fail",
      reason: "viewer-refusal-created-persistent-export-job",
      viewerNoJobCreatedPersistence: {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
      },
    });

    const duplicateJob = structuredClone(base);
    duplicateJob.persistenceEvidence.jobs.push({
      ...duplicateJob.persistenceEvidence.jobs[0]!,
    });
    expect(evaluateAgencyAccessAuditEvidence(duplicateJob)).toMatchObject({
      status: "fail",
      reason: "duplicate-persistence-job-id",
      viewerNoJobCreatedPersistence: {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
      },
    });

    const outOfWindowJob = structuredClone(base);
    outOfWindowJob.persistenceEvidence.jobs[0] = {
      ...outOfWindowJob.persistenceEvidence.jobs[0]!,
      createdAt: "2026-11-19T04:01:00.000Z",
    };
    expect(evaluateAgencyAccessAuditEvidence(outOfWindowJob)).toMatchObject({
      status: "fail",
      reason: "persistence-job-outside-window",
      viewerNoJobCreatedPersistence: {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
      },
    });
  });

  it("Round-3 Finding 2: removes buildViewerExportRefusalReceipt persistenceResult trust bypass and blocks sensitive DOB fields", () => {
    const validRefusalInput = {
      agencyId: AGENCY_ID,
      scope: SCOPE,
      preview: {
        status: 403,
        errorCode: "AUTH_SCOPE_DENIED",
        requestIdInfo: {
          requestId: "req-p",
          provenance: "confirmed-x-request-id",
        },
        observedAt: "2026-11-20T04:00:00.000Z",
      },
      create: {
        status: 403,
        errorCode: "AUTH_SCOPE_DENIED",
        requestIdInfo: {
          requestId: "req-c",
          provenance: "confirmed-x-request-id",
        },
        observedAt: "2026-11-20T04:00:01.000Z",
      },
    };

    expect(() =>
      buildViewerExportRefusalReceipt({
        ...validRefusalInput,
        persistenceResult: {
          status: "verified",
          authoritativeNoJobCreatedVerified: false,
          driverDateOfBirth: "SYNTHETIC_MARKER",
        },
      } as unknown as Record<string, unknown>),
    ).toThrow("sensitive-field-detected-in-receipt");

    expect(() =>
      buildViewerExportRefusalReceipt({
        ...validRefusalInput,
        persistenceResult: {
          status: "verified",
          authoritativeNoJobCreatedVerified: true,
        },
      } as unknown as Record<string, unknown>),
    ).toThrow("viewer-refusal-persistence-override-not-allowed");
  });

  it("Round-3 Finding 3: enforces preview scope/contract, required status.download_available, and rejects conflicting filter aliases", async () => {
    const row = {
      record_id: SCOPE.recordId,
      order_id: SCOPE.orderId,
      trip_id: SCOPE.tripId,
      route: { source: "driver_gps" },
      collected_fare_minor: 25000,
      payment_status: "captured",
      toll_minor: 0,
      retain_until: "2030-01-01T00:00:00Z",
    };
    const cfg = {
      origin: "https://fixture.invalid",
      runtimeSha: RUNTIME_SHA,
      fixture: { agencyId: AGENCY_ID, ...SCOPE },
    };

    const badPreviewScopePage = createExportPageStub({
      role: "exporter",
      previewPayload: {
        scope: {
          record_id: "mtr_other",
          order_id: SCOPE.orderId,
          trip_id: SCOPE.tripId,
        },
        record_count: 1,
        format: "csv",
        purpose_required: true,
        previewed_at: "2026-11-20T04:01:00.000Z",
      },
    });
    await expect(
      exportRecord(
        badPreviewScopePage,
        "exporter",
        cfg,
        row,
        playwrightExpectMock,
        EXPORTER_BINDING,
      ),
    ).rejects.toThrow("export-preview-scope-mismatch");

    const missingPreviewScopePage = createExportPageStub({
      role: "exporter",
      previewPayload: {
        record_count: 1,
        format: "csv",
        purpose_required: true,
        previewed_at: "2026-11-20T04:01:00.000Z",
      },
    });
    await expect(
      exportRecord(
        missingPreviewScopePage,
        "exporter",
        cfg,
        row,
        playwrightExpectMock,
        EXPORTER_BINDING,
      ),
    ).rejects.toThrow("export-preview-scope-required");

    const missingDownloadAvailablePage = createExportPageStub({
      role: "exporter",
      statusPayloads: [
        {
          job_id: "JOB-synth-1",
          status: "completed",
          scope: {
            record_id: SCOPE.recordId,
            order_id: SCOPE.orderId,
            trip_id: SCOPE.tripId,
          },
          purpose: "Authorized shared-dev synthetic same-trip R11 acceptance",
          record_count: 1,
          requested_by_actor_id: EXPORTER_BINDING.principalId,
          agency_id: AGENCY_ID,
          created_at: "2026-11-20T04:01:20.000Z",
          updated_at: "2026-11-20T04:01:40.000Z",
        },
      ],
    });
    await expect(
      exportRecord(
        missingDownloadAvailablePage,
        "exporter",
        cfg,
        row,
        playwrightExpectMock,
        EXPORTER_BINDING,
      ),
    ).rejects.toThrow("export-job-download-available-required");

    const aliasConflict = buildPositiveMatrix();
    aliasConflict.operations[4] = {
      ...aliasConflict.operations[4]!,
      expectedFilter: {
        record_id: "other",
        ...aliasConflict.operations[4]!.expectedFilter,
      },
    };
    expect(evaluateAgencyAccessAuditEvidence(aliasConflict)).toMatchObject({
      status: "fail",
      reason: "invalid-operation-expected-filter",
    });

    const invalidNestedFilter = buildPositiveMatrix();
    invalidNestedFilter.operations[4] = {
      ...invalidNestedFilter.operations[4]!,
      expectedFilter: {
        ...invalidNestedFilter.operations[4]!.expectedFilter,
        nested: { bad: true },
      },
    };
    expect(
      evaluateAgencyAccessAuditEvidence(invalidNestedFilter),
    ).toMatchObject({
      status: "fail",
      reason: "invalid-operation-expected-filter",
    });
  });

  it("Round-3 Finding 4: keeps single uncorrelatable record pending while rejecting explicit requestId/reason mismatches and response-order skew", () => {
    const singleNullReqId = buildPositiveMatrix();
    singleNullReqId.auditEvidence.records[1] = {
      ...singleNullReqId.auditEvidence.records[1]!,
      requestId: null,
    };
    const singleNullRes = evaluateAgencyAccessAuditEvidence(singleNullReqId);
    expect(singleNullRes).toMatchObject({
      status: "pending",
      auditStatus: "pending",
      auditReason: "audit-records-missing-correlatable-request-id",
      correlatedOperationCount: 11,
      totalOperationCount: 12,
    });
    expect(
      (singleNullRes.operationResults as Array<Record<string, unknown>>)[1],
    ).toMatchObject({
      status: "pending",
      reason: "audit-records-missing-correlatable-request-id",
    });

    const wrongReqId = buildPositiveMatrix();
    wrongReqId.auditEvidence.records[1] = {
      ...wrongReqId.auditEvidence.records[1]!,
      requestId: "req-wrong",
    };
    expect(evaluateAgencyAccessAuditEvidence(wrongReqId)).toMatchObject({
      status: "fail",
      reason: "missing-audit-record-for-request-id",
    });

    const nullWithWrongReason = buildPositiveMatrix();
    nullWithWrongReason.auditEvidence.records[1] = {
      ...nullWithWrongReason.auditEvidence.records[1]!,
      requestId: null,
      reasonCode: "AUTH_REALM_DENIED",
    };
    expect(
      evaluateAgencyAccessAuditEvidence(nullWithWrongReason),
    ).toMatchObject({
      status: "fail",
      reason: "audit-reason-code-mismatch",
    });

    const occurredAfterObserved = buildPositiveMatrix();
    occurredAfterObserved.auditEvidence.records[1] = {
      ...occurredAfterObserved.auditEvidence.records[1]!,
      occurredAt: "2026-11-20T04:03:20.000Z",
    };
    expect(
      evaluateAgencyAccessAuditEvidence(occurredAfterObserved),
    ).toMatchObject({
      status: "fail",
      reason: "audit-occurred-at-after-operation-observed-at",
    });

    const occurredTooEarlyBeforeObserved = buildPositiveMatrix();
    occurredTooEarlyBeforeObserved.auditEvidence.records[10] = {
      ...occurredTooEarlyBeforeObserved.auditEvidence.records[10]!,
      occurredAt: "2026-11-20T04:00:05.000Z",
    };
    expect(
      evaluateAgencyAccessAuditEvidence(occurredTooEarlyBeforeObserved),
    ).toMatchObject({
      status: "fail",
      reason: "audit-occurred-at-before-operation-observed-at",
    });
  });

  it("Round-3 Finding 5: enforces same-job status/download recordCount consistency and fails when viewer has successful in-window export_create audit", () => {
    const mismatchedJobCount = buildPositiveMatrix();
    mismatchedJobCount.operations[8] = {
      ...mismatchedJobCount.operations[8]!,
      expectedTotalCount: 77,
    };
    mismatchedJobCount.auditEvidence.records[8] = {
      ...mismatchedJobCount.auditEvidence.records[8]!,
      totalCount: 77,
    };
    expect(evaluateAgencyAccessAuditEvidence(mismatchedJobCount)).toMatchObject(
      {
        status: "fail",
        reason: "operation-same-job-record-count-mismatch",
      },
    );

    const mismatchedExtraAuditCount = buildPositiveMatrix();
    mismatchedExtraAuditCount.auditEvidence.records.push(
      makeAuditRecord({
        accessId: "acc-e-status-extra",
        occurredAt: "2026-11-20T04:01:42.000Z",
        action: "export_status",
        routeKey: "agency:trip-records:export:status",
        resourceId: "JOB-synth-1",
        filter: {},
        rowCount: 0,
        totalCount: 77,
        outcome: "success",
        reasonCode: null,
        requestId: "req-e-status-extra",
      }),
    );
    expect(
      evaluateAgencyAccessAuditEvidence(mismatchedExtraAuditCount),
    ).toMatchObject({
      status: "fail",
      reason: "audit-same-job-record-count-mismatch",
    });

    const viewerCreatedInAudit = buildPositiveMatrix();
    viewerCreatedInAudit.auditEvidence.records.push({
      ...viewerCreatedInAudit.auditEvidence.records[6]!,
      accessId: "acc-v-create-ok",
      requestId: "req-v-create-ok",
      resourceId: "JOB-v",
      principalId: VIEWER_BINDING.principalId!,
      membershipId: VIEWER_BINDING.membershipId!,
      sessionId: VIEWER_BINDING.sessionId!,
    });
    expect(
      evaluateAgencyAccessAuditEvidence(viewerCreatedInAudit),
    ).toMatchObject({
      status: "fail",
      auditStatus: "fail",
      persistenceStatus: "fail",
      viewerNoJobCreatedPersistence: {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
        reason: "audit-records-contradict-no-viewer-job-created",
      },
    });
  });

  it("Round-3 Finding 6: supports formal 409 CONTROLLED_DOWNLOAD_CONTENT_MISMATCH on export_download and rejects HTTP mismatches", () => {
    const validDownloadMismatch = buildPositiveMatrix();
    validDownloadMismatch.operations[11] = {
      ...validDownloadMismatch.operations[11]!,
      operationKey: "exporter:export_download_error",
      expectedOutcome: "error",
      expectedReasonCode: "CONTROLLED_DOWNLOAD_CONTENT_MISMATCH",
      denialLayer: null,
      httpStatus: 409,
    };
    validDownloadMismatch.auditEvidence.records[11] = {
      ...validDownloadMismatch.auditEvidence.records[11]!,
      outcome: "error",
      reasonCode: "CONTROLLED_DOWNLOAD_CONTENT_MISMATCH",
    };
    expect(
      evaluateAgencyAccessAuditEvidence(validDownloadMismatch),
    ).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
      totalOperationCount: 12,
    });

    const badHttpStatusMismatch = structuredClone(validDownloadMismatch);
    badHttpStatusMismatch.operations[11] = {
      ...badHttpStatusMismatch.operations[11]!,
      httpStatus: 400,
    };
    expect(
      evaluateAgencyAccessAuditEvidence(badHttpStatusMismatch),
    ).toMatchObject({
      status: "fail",
      reason: "operation-http-status-mismatch",
    });
  });
});

describe("PR #3950 Codex round-4 Findings 1-6 regressions", () => {
  it("Finding 1: detects unmasked compressed IPv6 across pass/pending/fail and viewer requestId with zero echo, preserving ::/64 and normal IDs", () => {
    const rawIpv6 = "2001:db8:12:34::42";
    const base = buildPositiveMatrix();

    for (const mutate of [
      (d: ReturnType<typeof buildPositiveMatrix>) => {
        d.auditEvidence.records[0]!.accessId = rawIpv6;
      },
      (d: ReturnType<typeof buildPositiveMatrix>) => {
        d.auditEvidence.records[0]!.accessId = rawIpv6;
        (d as Record<string, unknown>).persistenceEvidence = null;
      },
      (d: ReturnType<typeof buildPositiveMatrix>) => {
        d.auditEvidence.records[0]!.accessId = rawIpv6;
        d.auditEvidence.records[0]!.outcome = "error";
      },
      (d: ReturnType<typeof buildPositiveMatrix>) => {
        d.auditEvidence.records[0]!.sourceIpPrefix = rawIpv6;
      },
    ]) {
      const sample = structuredClone(base);
      mutate(sample);
      expect(findSensitiveReceiptLeaks(sample).length).toBeGreaterThan(0);
      const res = evaluateAgencyAccessAuditEvidence(sample);
      expect(res).toMatchObject({
        status: "fail",
        reason: "sensitive-field-detected-in-receipt",
      });
      expect(JSON.stringify(res)).not.toContain(rawIpv6);
    }

    expect(() =>
      buildViewerExportRefusalReceipt({
        agencyId: AGENCY_ID,
        scope: SCOPE,
        preview: {
          status: 403,
          errorCode: "AUTH_SCOPE_DENIED",
          requestIdInfo: {
            requestId: rawIpv6,
            provenance: "confirmed-x-request-id",
          },
          observedAt: "2026-11-20T04:00:00.000Z",
        },
        create: {
          status: 403,
          errorCode: "AUTH_SCOPE_DENIED",
          requestIdInfo: {
            requestId: "req-c",
            provenance: "confirmed-x-request-id",
          },
          observedAt: "2026-11-20T04:00:01.000Z",
        },
      }),
    ).toThrow("sensitive-field-detected-in-receipt");

    const maskedIpv6 = structuredClone(base);
    maskedIpv6.auditEvidence.records[0]!.sourceIpPrefix = "2001:db8:12:34::/64";
    maskedIpv6.auditEvidence.records[1]!.sourceIpPrefix = "::/64";
    expect(findSensitiveReceiptLeaks(maskedIpv6)).toEqual([]);
    expect(evaluateAgencyAccessAuditEvidence(maskedIpv6)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Finding 2: rejects shadowed job recordCount, cross-owner same-job audit records, and late job createdAt while preserving unrelated jobs, replays, and same-owner sessions", () => {
    const base = buildPositiveMatrix();

    const metaConflict = structuredClone(base);
    metaConflict.persistenceEvidence.jobs[0]!.multiTaxiTripExport = {
      agencyId: AGENCY_ID,
      requestedByActorId: EXPORTER_BINDING.principalId,
      recordCount: 77,
    };
    expect(evaluateAgencyAccessAuditEvidence(metaConflict)).toMatchObject({
      status: "fail",
      reason: "persistence-job-record-count-mismatch",
    });

    const shadowedFlatCount = structuredClone(metaConflict);
    shadowedFlatCount.persistenceEvidence.jobs[0]!.recordCount = 1;
    expect(evaluateAgencyAccessAuditEvidence(shadowedFlatCount)).toMatchObject({
      status: "fail",
      reason: "persistence-job-record-count-conflict",
    });

    const shadowedNullCount = structuredClone(metaConflict);
    shadowedNullCount.persistenceEvidence.jobs[0]!.recordCount = null;
    expect(evaluateAgencyAccessAuditEvidence(shadowedNullCount)).toMatchObject({
      status: "fail",
      reason: "persistence-job-record-count-mismatch",
    });

    const otherOwnerAudit = structuredClone(base);
    otherOwnerAudit.auditEvidence.records.push({
      ...structuredClone(otherOwnerAudit.auditEvidence.records[10]!),
      accessId: "acc-other",
      requestId: "req-other",
      principalId: "other",
      membershipId: "other-m",
      sessionId: null,
    });
    expect(evaluateAgencyAccessAuditEvidence(otherOwnerAudit)).toMatchObject({
      status: "fail",
      reason: "audit-same-job-owner-mismatch",
    });

    const lateCreated = structuredClone(base);
    lateCreated.persistenceEvidence.jobs[0]!.createdAt =
      "2026-11-20T04:03:00.000Z";
    expect(evaluateAgencyAccessAuditEvidence(lateCreated)).toMatchObject({
      status: "fail",
      reason: "persistence-job-created-after-usage",
    });

    const positiveVariants = structuredClone(base);
    positiveVariants.persistenceEvidence.jobs[0]!.createdAt =
      "2026-11-20T04:01:19.500Z";
    positiveVariants.persistenceEvidence.jobs[0]!.multiTaxiTripExport = {
      agencyId: AGENCY_ID,
      requestedByActorId: EXPORTER_BINDING.principalId,
      recordCount: 1,
    };
    positiveVariants.persistenceEvidence.jobs.push({
      jobId: "JOB-unrelated-other",
      agencyId: AGENCY_ID,
      requestedByActorId: "principal-colleague",
      createdAt: "2026-11-20T04:03:00.000Z",
      requestId: "req-colleague",
    });
    positiveVariants.auditEvidence.records.push(
      makeAuditRecord({
        accessId: "acc-e-create-replay",
        occurredAt: "2026-11-20T04:01:25.000Z",
        action: "export_create",
        routeKey: "agency:trip-records:export:create",
        resourceId: "JOB-synth-1",
        filter: { ...SCOPE },
        rowCount: 0,
        totalCount: 1,
        outcome: "success",
        reasonCode: null,
        requestId: "req-e-create-replay",
      }),
      makeAuditRecord({
        accessId: "acc-e-download-second-sess",
        occurredAt: "2026-11-20T04:01:51.000Z",
        sessionId: null,
        action: "export_download",
        routeKey: "agency:trip-records:export:download",
        resourceId: "JOB-synth-1",
        filter: {},
        rowCount: 1,
        totalCount: 1,
        outcome: "success",
        reasonCode: null,
        exportManifestHash: MANIFEST_HASH,
        requestId: "req-e-download-2",
      }),
    );
    expect(evaluateAgencyAccessAuditEvidence(positiveVariants)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Finding 3: excludes pre-probe unrelated jobs and never reports refusal-created-job when no refusal was observed", () => {
    const base = buildPositiveMatrix();
    const withPreProbeJob = structuredClone(base);
    withPreProbeJob.persistenceEvidence.window = {
      ...withPreProbeJob.persistenceEvidence.window,
      startedAt: "2026-11-19T00:00:00.000Z",
    };
    withPreProbeJob.persistenceEvidence.jobs.push({
      jobId: "JOB-old",
      agencyId: AGENCY_ID,
      requestedByActorId: VIEWER_BINDING.principalId,
      createdAt: "2026-11-19T23:30:00.000Z",
      requestId: "unrelated-req",
    });
    expect(evaluateAgencyAccessAuditEvidence(withPreProbeJob)).toMatchObject({
      status: "pass",
      persistenceStatus: "verified",
      viewerNoJobCreatedPersistence: {
        status: "verified",
        authoritativeNoJobCreatedVerified: true,
      },
    });

    const zeroOpsWithOldJob = structuredClone(withPreProbeJob);
    zeroOpsWithOldJob.operations = [];
    (zeroOpsWithOldJob as Record<string, unknown>).auditEvidence = null;
    expect(evaluateAgencyAccessAuditEvidence(zeroOpsWithOldJob)).toMatchObject({
      status: "pending",
      persistenceStatus: "not-applicable",
      viewerNoJobCreatedPersistence: {
        status: "not-applicable",
        authoritativeNoJobCreatedVerified: false,
        reason: "no-viewer-export-create-refusal-observed",
      },
    });

    const zeroOpsWithInWindowViewerJob = structuredClone(zeroOpsWithOldJob);
    zeroOpsWithInWindowViewerJob.persistenceEvidence.jobs.push({
      jobId: "JOB-in-window-viewer",
      agencyId: AGENCY_ID,
      requestedByActorId: VIEWER_BINDING.principalId,
      createdAt: "2026-11-20T04:01:00.000Z",
      requestId: "unrelated-in-window",
    });
    expect(
      evaluateAgencyAccessAuditEvidence(zeroOpsWithInWindowViewerJob),
    ).toMatchObject({
      status: "fail",
      persistenceStatus: "fail",
      reason: "viewer-export-job-present-in-probe-window",
    });

    const refusalWithInWindowViewerJob = structuredClone(base);
    refusalWithInWindowViewerJob.persistenceEvidence.jobs.push({
      jobId: "JOB-in-window-viewer",
      agencyId: AGENCY_ID,
      requestedByActorId: VIEWER_BINDING.principalId,
      createdAt: "2026-11-20T04:01:00.000Z",
      requestId: "unrelated-in-window",
    });
    expect(
      evaluateAgencyAccessAuditEvidence(refusalWithInWindowViewerJob),
    ).toMatchObject({
      status: "fail",
      reason: "viewer-refusal-created-persistent-export-job",
    });
  });

  it("Finding 4: enforces export_create 201 status/idempotent_replay contract and rejects contradictory 403 data envelopes in exportRecord and trip-record main()", async () => {
    const cfg = {
      origin: "https://fixture.invalid",
      runtimeSha: RUNTIME_SHA,
      fixture: { agencyId: AGENCY_ID, ...SCOPE },
    };
    const row = {
      record_id: SCOPE.recordId,
      order_id: SCOPE.orderId,
      trip_id: SCOPE.tripId,
      route: { source: "driver_gps" },
      collected_fare_minor: 25000,
      payment_status: "captured",
      toll_minor: 0,
      retain_until: "2030-01-01T00:00:00Z",
    };

    for (const [badCreate, expectedErr] of [
      [{ job_id: "JOB-synth-1" }, "export-create-status-invalid"],
      [
        { job_id: "JOB-synth-1", status: "INVALID", idempotent_replay: false },
        "export-create-status-invalid",
      ],
      [
        { job_id: "JOB-synth-1", status: "queued", idempotent_replay: false },
        "export-create-status-invalid",
      ],
      [
        { job_id: "JOB-synth-1", status: "pending", idempotent_replay: "no" },
        "export-create-idempotent-replay-invalid",
      ],
      [
        {
          job_id: "JOB-synth-1",
          status: "completed",
          idempotent_replay: false,
        },
        "export-create-status-expected-pending",
      ],
    ] as Array<[Record<string, unknown>, string]>) {
      const page = createExportPageStub({
        role: "exporter",
        createPayload: badCreate,
      });
      await expect(
        exportRecord(
          page,
          "exporter",
          cfg,
          row,
          playwrightExpectMock,
          EXPORTER_BINDING,
        ),
      ).rejects.toThrow(expectedErr);
    }

    const replayReceipt = await exportRecord(
      createExportPageStub({
        role: "exporter",
        createPayload: {
          job_id: "JOB-synth-1",
          status: "running",
          idempotent_replay: true,
        },
      }),
      "exporter",
      cfg,
      row,
      playwrightExpectMock,
      EXPORTER_BINDING,
    );
    expect(replayReceipt).toMatchObject({
      role: "exporter",
      createStatus: "running",
      idempotentReplay: true,
    });
    expect(
      (replayReceipt.operations as Array<Record<string, unknown>>)[1],
    ).toMatchObject({
      action: "export_create",
      idempotentReplay: true,
    });

    const badViewerPage = createExportPageStub({
      role: "viewer",
      viewerCreatePayload: {
        error: { code: "AUTH_SCOPE_DENIED", trace_id: "t-v" },
        data: { job_id: "JOB-v", status: "pending", idempotent_replay: false },
      },
    });
    await expect(
      exportRecord(
        badViewerPage,
        "viewer",
        cfg,
        { record_id: SCOPE.recordId },
        playwrightExpectMock,
      ),
    ).rejects.toThrow("api-error-envelope-unexpected-data");

    expect(() =>
      buildViewerExportRefusalReceipt({
        agencyId: AGENCY_ID,
        scope: SCOPE,
        preview: {
          status: 403,
          errorCode: "AUTH_SCOPE_DENIED",
          requestIdInfo: {
            requestId: "req-p",
            provenance: "confirmed-x-request-id",
          },
          observedAt: "2026-11-20T04:00:00.000Z",
        },
        create: {
          status: 403,
          errorCode: "AUTH_SCOPE_DENIED",
          data: {
            job_id: "JOB-v",
            status: "pending",
            idempotent_replay: false,
          },
          requestIdInfo: {
            requestId: "req-c",
            provenance: "confirmed-x-request-id",
          },
          observedAt: "2026-11-20T04:00:01.000Z",
        },
      }),
    ).toThrow("api-error-envelope-unexpected-data");
  });

  it("Finding 5: supports formal 404 REPORT_JOB_NOT_FOUND and 503 REPORT_READ_FAILED on status/download while rejecting mismatches", () => {
    const base = buildPositiveMatrix();

    for (const [opIdx, recIdx] of [
      [9, 9],
      [11, 11],
    ] as const) {
      const notFound = structuredClone(base);
      notFound.operations[opIdx]!.expectedReasonCode = "REPORT_JOB_NOT_FOUND";
      notFound.auditEvidence.records[recIdx]!.reasonCode =
        "REPORT_JOB_NOT_FOUND";
      expect(evaluateAgencyAccessAuditEvidence(notFound)).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });

      const readFailed = structuredClone(base);
      const action = readFailed.operations[opIdx]!.action;
      readFailed.operations[opIdx] = {
        ...readFailed.operations[opIdx]!,
        operationKey: `exporter:${action}_error`,
        expectedOutcome: "error",
        expectedReasonCode: "REPORT_READ_FAILED",
        denialLayer: null,
        httpStatus: 503,
      };
      readFailed.auditEvidence.records[recIdx] = {
        ...readFailed.auditEvidence.records[recIdx]!,
        outcome: "error",
        reasonCode: "REPORT_READ_FAILED",
      };
      expect(evaluateAgencyAccessAuditEvidence(readFailed)).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });

      const badStatusOnReadFailed = structuredClone(readFailed);
      badStatusOnReadFailed.operations[opIdx]!.httpStatus = 500;
      expect(
        evaluateAgencyAccessAuditEvidence(badStatusOnReadFailed),
      ).toMatchObject({
        status: "fail",
        reason: "operation-http-status-mismatch",
      });

      const badStatusOnNotFound = structuredClone(notFound);
      badStatusOnNotFound.operations[opIdx]!.httpStatus = 403;
      expect(
        evaluateAgencyAccessAuditEvidence(badStatusOnNotFound),
      ).toMatchObject({
        status: "fail",
        reason: "operation-http-status-mismatch",
      });
    }
  });

  it("Finding 6: keeps missing operation observedAt pending while still failing explicit inversions and outcome mismatches", () => {
    const base = buildPositiveMatrix();

    const inverted = structuredClone(base);
    inverted.auditEvidence.records[4]!.occurredAt = "2026-11-20T04:03:20.000Z";
    expect(evaluateAgencyAccessAuditEvidence(inverted)).toMatchObject({
      status: "fail",
      reason: "audit-occurred-at-after-operation-observed-at",
    });

    const missingObservedAt = structuredClone(inverted);
    delete missingObservedAt.operations[4]!.observedAt;
    const pendingRes = evaluateAgencyAccessAuditEvidence(missingObservedAt);
    expect(pendingRes).toMatchObject({
      status: "pending",
      auditStatus: "pending",
      auditReason: "operation-observed-at-missing",
      correlatedOperationCount: 11,
      totalOperationCount: 12,
    });
    expect(
      (pendingRes.operationResults as Array<Record<string, unknown>>)[4],
    ).toMatchObject({
      status: "pending",
      reason: "operation-observed-at-missing",
    });

    const missingObsWithOutcomeMismatch = structuredClone(base);
    delete missingObsWithOutcomeMismatch.operations[4]!.observedAt;
    missingObsWithOutcomeMismatch.auditEvidence.records[4]!.outcome = "error";
    expect(
      evaluateAgencyAccessAuditEvidence(missingObsWithOutcomeMismatch),
    ).toMatchObject({
      status: "fail",
      reason: "audit-outcome-mismatch",
    });
  });
});

describe("Codex PR #3950 Round-5 findings 1-6 regressions", () => {
  it("Round-5 Finding 1: detects IPv6 dotted suffixes across pass/pending/fail with zero echo and rejects polyline/non-string requestId", () => {
    const dottedAddr = "2001:db8:12:34::42";
    const dottedAccessId = `req-${dottedAddr}.1`;
    for (const mutate of [
      (d: ReturnType<typeof buildPositiveMatrix>) => {
        d.auditEvidence.records[0]!.accessId = dottedAccessId;
      },
      (d: ReturnType<typeof buildPositiveMatrix>) => {
        d.auditEvidence.records[0]!.accessId = dottedAccessId;
        (d as Record<string, unknown>).persistenceEvidence = null;
      },
      (d: ReturnType<typeof buildPositiveMatrix>) => {
        d.auditEvidence.records[0]!.accessId = dottedAccessId;
        d.auditEvidence.records[0]!.outcome = "error";
      },
    ]) {
      const sample = structuredClone(buildPositiveMatrix());
      mutate(sample);
      expect(findSensitiveReceiptLeaks(sample).length).toBeGreaterThan(0);
      const res = evaluateAgencyAccessAuditEvidence(sample);
      expect(res).toMatchObject({
        status: "fail",
        reason: "sensitive-field-detected-in-receipt",
      });
      expect(JSON.stringify(res)).not.toContain(dottedAddr);
    }

    const preserved = structuredClone(buildPositiveMatrix());
    preserved.auditEvidence.records[0]!.sourceIpPrefix = "2001:db8:12:34::/64";
    preserved.auditEvidence.records[1]!.accessId = "acc-v-2";
    expect(findSensitiveReceiptLeaks(preserved)).toEqual([]);
    expect(evaluateAgencyAccessAuditEvidence(preserved)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    expect(() =>
      buildViewerExportRefusalReceipt({
        agencyId: AGENCY_ID,
        scope: SCOPE,
        preview: {
          status: 403,
          errorCode: "AUTH_SCOPE_DENIED",
          requestIdInfo: {
            requestId: "req-v-preview",
            provenance: "confirmed-x-request-id",
          },
          observedAt: "2026-11-20T04:00:00.000Z",
        },
        create: {
          status: 403,
          errorCode: "AUTH_SCOPE_DENIED",
          requestIdInfo: {
            requestId: { encodedPolyline: "SYNTHETIC_POLYLINE_MARKER" },
            provenance: "confirmed-x-request-id",
          },
          observedAt: "2026-11-20T04:00:01.000Z",
        },
      }),
    ).toThrow("sensitive-field-detected-in-receipt");

    expect(() =>
      buildViewerExportRefusalReceipt({
        agencyId: AGENCY_ID,
        scope: SCOPE,
        preview: {
          status: 403,
          errorCode: "AUTH_SCOPE_DENIED",
          requestIdInfo: {
            requestId: "req-v-preview",
            provenance: "confirmed-x-request-id",
          },
          observedAt: "2026-11-20T04:00:00.000Z",
        },
        create: {
          status: 403,
          errorCode: "AUTH_SCOPE_DENIED",
          requestIdInfo: {
            requestId: { unexpected: "obj" },
            provenance: "confirmed-x-request-id",
          },
          observedAt: "2026-11-20T04:00:01.000Z",
        },
      }),
    ).toThrow("invalid-request-id");
  });

  it("Round-5 Finding 2: enforces non-replay export_create count, persistence scope, and uniqueness while preserving idempotent replays", () => {
    const countMismatch = structuredClone(buildPositiveMatrix());
    countMismatch.operations[6]!.idempotentReplay = false;
    countMismatch.operations[6]!.expectedTotalCount = 77;
    countMismatch.auditEvidence.records[6]!.totalCount = 77;
    expect(evaluateAgencyAccessAuditEvidence(countMismatch)).toMatchObject({
      status: "fail",
      reason: "operation-same-job-record-count-mismatch",
    });

    const scopeMismatch = structuredClone(buildPositiveMatrix());
    scopeMismatch.operations[6]!.idempotentReplay = false;
    const job = scopeMismatch.persistenceEvidence.jobs[0]!;
    job.multiTaxiTripExport = {
      ...job,
      recordCount: 1,
      scope: {
        ...scopeMismatch.operations[6]!.expectedFilter,
        recordId: "mtr_other",
      },
    };
    expect(evaluateAgencyAccessAuditEvidence(scopeMismatch)).toMatchObject({
      status: "fail",
      reason: "persistence-job-scope-mismatch",
    });

    const duplicateNonReplay = structuredClone(buildPositiveMatrix());
    duplicateNonReplay.operations[6]!.idempotentReplay = false;
    duplicateNonReplay.operations.push({
      ...structuredClone(duplicateNonReplay.operations[6]!),
      requestId: "req-e-create-dup",
    });
    duplicateNonReplay.auditEvidence.records.push({
      ...structuredClone(duplicateNonReplay.auditEvidence.records[6]!),
      accessId: "acc-e-3-dup",
      requestId: "req-e-create-dup",
    });
    expect(evaluateAgencyAccessAuditEvidence(duplicateNonReplay)).toMatchObject(
      {
        status: "fail",
        reason: "duplicate-non-replay-export-create-for-job",
      },
    );

    const replayRecomputed = structuredClone(buildPositiveMatrix());
    replayRecomputed.operations[6]!.idempotentReplay = true;
    replayRecomputed.operations[6]!.expectedTotalCount = 77;
    replayRecomputed.auditEvidence.records[6]!.totalCount = 77;
    expect(evaluateAgencyAccessAuditEvidence(replayRecomputed)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-5 Finding 3: rejects missing newly-created job in complete readback and failed/queued status after download while preserving viewer-only and pre-download readbacks", () => {
    const missingNewJob = structuredClone(buildPositiveMatrix());
    missingNewJob.operations[6]!.idempotentReplay = false;
    missingNewJob.persistenceEvidence.queryScope.complete = true;
    missingNewJob.persistenceEvidence.jobs = [];
    expect(evaluateAgencyAccessAuditEvidence(missingNewJob)).toMatchObject({
      status: "fail",
      reason: "persistence-readback-missing-created-export-job",
      viewerNoJobCreatedPersistence: {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
      },
    });

    const failedAfterDownload = structuredClone(buildPositiveMatrix());
    failedAfterDownload.persistenceEvidence.jobs[0] = {
      ...failedAfterDownload.persistenceEvidence.jobs[0]!,
      status: "failed",
      createdAt: "2026-11-20T04:01:19.000Z",
      updatedAt: "2026-11-20T04:01:25.000Z",
    };
    expect(
      evaluateAgencyAccessAuditEvidence(failedAfterDownload),
    ).toMatchObject({
      status: "fail",
      reason: "persistence-job-status-contradicts-download",
    });

    const queuedAfterDownload = structuredClone(buildPositiveMatrix());
    queuedAfterDownload.persistenceEvidence.jobs[0]!.status = "queued";
    expect(
      evaluateAgencyAccessAuditEvidence(queuedAfterDownload),
    ).toMatchObject({
      status: "fail",
      reason: "persistence-job-status-contradicts-download",
    });

    const viewerOnlyZero = structuredClone(buildPositiveMatrix());
    viewerOnlyZero.operations[6]!.idempotentReplay = false;
    viewerOnlyZero.persistenceEvidence.queryScope = {
      source: "admin.phase1_report_jobs",
      jobType: "multi_taxi_trip_records",
      agencyId: AGENCY_ID,
      requestedByActorId: VIEWER_BINDING.principalId,
      complete: true,
    };
    viewerOnlyZero.persistenceEvidence.jobs = [];
    expect(evaluateAgencyAccessAuditEvidence(viewerOnlyZero)).toMatchObject({
      status: "pass",
      viewerNoJobCreatedPersistence: {
        status: "verified",
        authoritativeNoJobCreatedVerified: true,
      },
    });
  });

  it("Round-5 Finding 4: keeps missing viewer refusal observedAt pending when not inverted and fails when persistence window omits known refusal", () => {
    const missingObservedAt = structuredClone(buildPositiveMatrix());
    delete missingObservedAt.operations[1]!.observedAt;
    expect(evaluateAgencyAccessAuditEvidence(missingObservedAt)).toMatchObject({
      status: "pending",
      auditStatus: "pending",
      persistenceStatus: "pending",
      viewerNoJobCreatedPersistence: {
        status: "pending",
        reason: "persistence-refusal-timestamp-missing",
        authoritativeNoJobCreatedVerified: false,
      },
    });

    const nullObservedAt = structuredClone(buildPositiveMatrix());
    nullObservedAt.operations[1]!.observedAt = null;
    expect(evaluateAgencyAccessAuditEvidence(nullObservedAt)).toMatchObject({
      status: "pending",
      auditStatus: "pending",
      persistenceStatus: "pending",
    });

    const knownInversion = structuredClone(missingObservedAt);
    knownInversion.persistenceEvidence.collectedAt = "2026-11-20T04:00:10.000Z";
    expect(evaluateAgencyAccessAuditEvidence(knownInversion)).toMatchObject({
      status: "fail",
      persistenceStatus: "fail",
      viewerNoJobCreatedPersistence: {
        status: "fail",
        reason: "persistence-collected-at-before-refusal",
      },
    });

    const uncoveredRefusal = structuredClone(buildPositiveMatrix());
    uncoveredRefusal.operations[1]!.observedAt = "2026-11-20T04:00:01.000Z";
    uncoveredRefusal.auditEvidence.records[1]!.occurredAt =
      "2026-11-20T03:59:59.000Z";
    uncoveredRefusal.auditEvidence.window = {
      ...uncoveredRefusal.window,
      startedAt: "2026-11-20T03:59:50.000Z",
    };
    expect(evaluateAgencyAccessAuditEvidence(uncoveredRefusal)).toMatchObject({
      status: "fail",
      reason: "persistence-window-does-not-cover-refusal",
      viewerNoJobCreatedPersistence: {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
      },
    });

    uncoveredRefusal.persistenceEvidence.window = {
      ...uncoveredRefusal.window,
      startedAt: "2026-11-20T03:59:50.000Z",
    };
    expect(evaluateAgencyAccessAuditEvidence(uncoveredRefusal)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
      viewerNoJobCreatedPersistence: {
        status: "verified",
        authoritativeNoJobCreatedVerified: true,
      },
    });
  });

  it("Round-5 Finding 5: ignores post-window unrelated jobs/audits while failing in-window viewer jobs and refusal requestId matches", () => {
    const postWindowJob = structuredClone(buildPositiveMatrix());
    postWindowJob.persistenceEvidence.collectedAt = "2026-11-20T08:00:00.000Z";
    postWindowJob.persistenceEvidence.window = {
      ...postWindowJob.window,
      finishedAt: "2026-11-20T08:00:00.000Z",
    };
    postWindowJob.persistenceEvidence.jobs.push({
      jobId: "JOB-later",
      agencyId: AGENCY_ID,
      requestedByActorId: VIEWER_BINDING.principalId,
      createdAt: "2026-11-20T07:30:00.000Z",
      requestId: "unrelated-req",
    });
    expect(evaluateAgencyAccessAuditEvidence(postWindowJob)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    const noOpsPostWindow = structuredClone(postWindowJob);
    noOpsPostWindow.operations = [];
    (noOpsPostWindow as Record<string, unknown>).auditEvidence = null;
    expect(evaluateAgencyAccessAuditEvidence(noOpsPostWindow)).toMatchObject({
      status: "pending",
      persistenceStatus: "not-applicable",
    });

    const sameRefusalReqPostWindow = structuredClone(postWindowJob);
    sameRefusalReqPostWindow.persistenceEvidence.jobs.push({
      jobId: "JOB-later-same-req",
      agencyId: AGENCY_ID,
      requestedByActorId: VIEWER_BINDING.principalId,
      createdAt: "2026-11-20T07:30:00.000Z",
      requestId: sameRefusalReqPostWindow.operations[1]!.requestId,
    });
    expect(
      evaluateAgencyAccessAuditEvidence(sameRefusalReqPostWindow),
    ).toMatchObject({
      status: "fail",
      reason: "viewer-refusal-created-persistent-export-job",
    });

    const postWindowAuditCopy = structuredClone(buildPositiveMatrix());
    postWindowAuditCopy.auditEvidence.records.push({
      ...structuredClone(postWindowAuditCopy.auditEvidence.records[1]!),
      accessId: "acc-v-later",
      requestId: "req-v-later",
      occurredAt: "2026-11-20T07:00:00.000Z",
    });
    postWindowAuditCopy.auditEvidence.window = {
      ...postWindowAuditCopy.window,
      finishedAt: "2026-11-20T07:01:00.000Z",
    };
    postWindowAuditCopy.auditEvidence.collectedAt = "2026-11-20T07:01:00.000Z";
    expect(
      evaluateAgencyAccessAuditEvidence(postWindowAuditCopy),
    ).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-5 Finding 6: rejects flat proxy { error: AUTH_SCOPE_DENIED } in exportRecord while preserving nested API refusals", async () => {
    const expectImpl = (() => {
      const matcher = (target: Record<string, unknown>) => ({
        toHaveText: async (expected: string) => {
          const actual = (
            target.__text as (() => string | null) | undefined
          )?.();
          expect(actual).toBe(expected);
        },
        toHaveCount: async (expected: number) => {
          const actual = (target.__count as (() => number) | undefined)?.();
          expect(actual).toBe(expected);
        },
        toHaveAttribute: async () => {},
      });
      return matcher;
    })();

    const flatDeniedPage = createExportPageStub({
      role: "viewer",
      viewerCreatePayload: { error: "AUTH_SCOPE_DENIED" },
    });
    const flatReceipt = await exportRecord(
      flatDeniedPage,
      "viewer",
      {
        origin: "https://fixture.invalid",
        runtimeSha: RUNTIME_SHA,
        fixture: { agencyId: AGENCY_ID, ...SCOPE },
      },
      {},
      expectImpl,
    );
    expect(flatReceipt).toMatchObject({
      status: "fail",
      reason: "bff-proxy-denial-not-api-scope-refusal",
      observedRefusal: {
        status: "fail",
        reason: "bff-proxy-denial-not-api-scope-refusal",
        create: {
          errorCode: null,
        },
      },
    });
  });
});

describe("Codex PR #3950 Round-6 findings 1-6 regressions", () => {
  it("Round-6 Finding 1A: rejects embedded IPv4/IPv6 suffixes with zero echo across pass/pending/fail and allows formal IPv4-mapped ::ffff:198.51.100.0/24", () => {
    for (const badAccessId of [
      "req-198.51.100.42.1",
      "req-2001:db8:12:34::42:12345",
    ]) {
      const passVariant = structuredClone(buildPositiveMatrix());
      passVariant.auditEvidence.records[0]!.accessId = badAccessId;
      const passRes = evaluateAgencyAccessAuditEvidence(passVariant);
      expect(passRes).toMatchObject({
        status: "fail",
        reason: "sensitive-field-detected-in-receipt",
      });
      expect(JSON.stringify(passRes)).not.toContain(badAccessId);

      const pendingVariant = structuredClone(buildPositiveMatrix());
      pendingVariant.auditEvidence.records[0]!.accessId = badAccessId;
      (pendingVariant as Record<string, unknown>).persistenceEvidence = null;
      const pendingRes = evaluateAgencyAccessAuditEvidence(pendingVariant);
      expect(pendingRes).toMatchObject({
        status: "fail",
        reason: "sensitive-field-detected-in-receipt",
      });
      expect(JSON.stringify(pendingRes)).not.toContain(badAccessId);

      const failVariant = structuredClone(buildPositiveMatrix());
      failVariant.auditEvidence.records[0]!.accessId = badAccessId;
      failVariant.auditEvidence.records[0]!.outcome = "error";
      const failRes = evaluateAgencyAccessAuditEvidence(failVariant);
      expect(failRes).toMatchObject({
        status: "fail",
        reason: "sensitive-field-detected-in-receipt",
      });
      expect(JSON.stringify(failRes)).not.toContain(badAccessId);
    }

    const mappedPrefix = toSourceIpPrefix("::ffff:198.51.100.42");
    expect(mappedPrefix).toBe("::ffff:198.51.100.0/24");
    const mappedPositive = structuredClone(buildPositiveMatrix());
    mappedPositive.auditEvidence.records[0]!.sourceIpPrefix = mappedPrefix;
    expect(evaluateAgencyAccessAuditEvidence(mappedPositive)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    const unmaskedMapped = structuredClone(buildPositiveMatrix());
    unmaskedMapped.auditEvidence.records[0]!.sourceIpPrefix =
      "::ffff:198.51.100.42";
    const unmaskedMappedRes = evaluateAgencyAccessAuditEvidence(unmaskedMapped);
    expect(unmaskedMappedRes).toMatchObject({
      status: "fail",
      reason: "sensitive-field-detected-in-receipt",
    });
    expect(JSON.stringify(unmaskedMappedRes)).not.toContain("198.51.100.42");
  });

  it("Round-6 Finding 1B: assertRecord validates toll_minor as number | null and rejects non-numeric values", () => {
    const baseRow = {
      record_id: SCOPE.recordId,
      order_id: SCOPE.orderId,
      trip_id: SCOPE.tripId,
      reserved_at: "2026-11-19T21:01:00.000Z",
      pickup_at: "2026-11-19T21:01:33.000Z",
      dropoff_at: "2026-11-19T21:03:21.000Z",
      route: { source: "driver_gps" },
      collected_fare_minor: 25000,
      payment_status: "captured",
      toll_minor: 0,
      retain_until: "2030-01-01T00:00:00Z",
    };
    const fixture = {
      ...SCOPE,
      agencyId: AGENCY_ID,
      serviceDate: "2026-11-20",
    };

    expect(() => assertRecord(baseRow, fixture)).not.toThrow();
    expect(() =>
      assertRecord({ ...baseRow, toll_minor: null }, fixture),
    ).not.toThrow();
    expect(() =>
      assertRecord({ ...baseRow, toll_minor: "100" }, fixture),
    ).toThrow("record-toll-minor-invalid");
    expect(() =>
      assertRecord(
        {
          ...baseRow,
          toll_minor: { encodedPolyline: "SYNTHETIC_POLYLINE_MARKER" },
        },
        fixture,
      ),
    ).toThrow("sensitive-field-detected-in-receipt");
  });

  it("Round-6 Finding 2: requires explicit idempotentReplay on successful export_create and forbids it on refusals", () => {
    for (const mode of ["delete", "null"] as const) {
      const countReplayBypass = structuredClone(buildPositiveMatrix());
      if (mode === "delete")
        delete countReplayBypass.operations[6]!.idempotentReplay;
      else
        countReplayBypass.operations[6]!.idempotentReplay =
          null as unknown as boolean;
      countReplayBypass.operations[6]!.expectedTotalCount = 77;
      countReplayBypass.auditEvidence.records[6]!.totalCount = 77;
      const countRes = evaluateAgencyAccessAuditEvidence(countReplayBypass);
      expect(countRes).toMatchObject({
        status: "fail",
        reason: "operation-idempotent-replay-missing",
        persistenceStatus: "fail",
      });
      expect(
        countRes.viewerNoJobCreatedPersistence
          ?.authoritativeNoJobCreatedVerified,
      ).not.toBe(true);

      const emptyJobsBypass = structuredClone(buildPositiveMatrix());
      if (mode === "delete")
        delete emptyJobsBypass.operations[6]!.idempotentReplay;
      else
        emptyJobsBypass.operations[6]!.idempotentReplay =
          null as unknown as boolean;
      emptyJobsBypass.persistenceEvidence.queryScope.complete = true;
      emptyJobsBypass.persistenceEvidence.jobs = [];
      const emptyRes = evaluateAgencyAccessAuditEvidence(emptyJobsBypass);
      expect(emptyRes).toMatchObject({
        status: "fail",
        reason: "operation-idempotent-replay-missing",
        persistenceStatus: "fail",
      });
      expect(
        emptyRes.viewerNoJobCreatedPersistence
          ?.authoritativeNoJobCreatedVerified,
      ).not.toBe(true);
    }

    const refusalWithReplay = structuredClone(buildPositiveMatrix());
    refusalWithReplay.operations[1]!.idempotentReplay = true;
    expect(evaluateAgencyAccessAuditEvidence(refusalWithReplay)).toMatchObject({
      status: "fail",
      reason: "invalid-operation-idempotent-replay",
    });
  });

  it("Round-6 Finding 3: separates full persistence export scope equality from 64-char audit truncation", () => {
    for (const length of [65, 120]) {
      const fullScope = { ...SCOPE, recordId: "x".repeat(length) };
      const passFull = structuredClone(buildPositiveMatrix());
      passFull.operations[6]!.idempotentReplay = false;
      passFull.operations[6]!.expectedFilter = fullScope;
      passFull.auditEvidence.records[6]!.filter = {
        ...fullScope,
        recordId: fullScope.recordId.slice(0, 64),
      };
      passFull.persistenceEvidence.jobs[0]!.filters = fullScope;
      expect(evaluateAgencyAccessAuditEvidence(passFull)).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });

      const failTruncatedJob = structuredClone(passFull);
      failTruncatedJob.persistenceEvidence.jobs[0]!.filters = {
        ...failTruncatedJob.auditEvidence.records[6]!.filter,
      };
      expect(evaluateAgencyAccessAuditEvidence(failTruncatedJob)).toMatchObject(
        {
          status: "fail",
          reason: "persistence-job-scope-mismatch",
        },
      );

      const failMetaConflict = structuredClone(passFull);
      failMetaConflict.persistenceEvidence.jobs[0]!.multiTaxiTripExport = {
        agencyId: AGENCY_ID,
        requestedByActorId: EXPORTER_BINDING.principalId,
        scope: fullScope,
        recordCount: 1,
      };
      failMetaConflict.persistenceEvidence.jobs[0]!.filters = {
        ...failMetaConflict.auditEvidence.records[6]!.filter,
      };
      expect(evaluateAgencyAccessAuditEvidence(failMetaConflict)).toMatchObject(
        {
          status: "fail",
          reason: "persistence-job-scope-conflict",
        },
      );
    }

    const replayScopeDiff = structuredClone(buildPositiveMatrix());
    replayScopeDiff.operations[6]!.idempotentReplay = false;
    replayScopeDiff.operations[6]!.expectedFilter = {
      ...SCOPE,
      recordId: `${"x".repeat(64)}a`,
    };
    replayScopeDiff.operations.push({
      ...structuredClone(replayScopeDiff.operations[6]!),
      idempotentReplay: true,
      requestId: "req-e-create-replay-diff",
      expectedFilter: {
        ...SCOPE,
        recordId: `${"x".repeat(64)}b`,
      },
    });
    expect(evaluateAgencyAccessAuditEvidence(replayScopeDiff)).toMatchObject({
      status: "fail",
      reason: "operation-same-job-scope-mismatch",
    });
  });

  it("Round-6 Finding 4: rejects conflicting readback window aliases and enforces audit window coverage on returned records", () => {
    const conflictingPersistenceWin = structuredClone(buildPositiveMatrix());
    (
      conflictingPersistenceWin.persistenceEvidence as Record<string, unknown>
    ).window = {
      ...conflictingPersistenceWin.window,
      from: "2026-11-20T04:01:00.000Z",
      to: conflictingPersistenceWin.window.finishedAt,
    };
    expect(
      evaluateAgencyAccessAuditEvidence(conflictingPersistenceWin),
    ).toMatchObject({
      status: "fail",
      reason: "invalid-persistence-window",
      viewerNoJobCreatedPersistence: {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
      },
    });

    const conflictingAuditWin = structuredClone(buildPositiveMatrix());
    (conflictingAuditWin.auditEvidence as Record<string, unknown>).window = {
      ...conflictingAuditWin.window,
      from: "2026-11-20T04:01:00.000Z",
      to: conflictingAuditWin.window.finishedAt,
    };
    expect(
      evaluateAgencyAccessAuditEvidence(conflictingAuditWin),
    ).toMatchObject({
      status: "fail",
      reason: "invalid-audit-window",
    });

    const uncoveredAuditRecord = structuredClone(buildPositiveMatrix());
    uncoveredAuditRecord.operations[1]!.observedAt = "2026-11-20T04:00:01.000Z";
    uncoveredAuditRecord.auditEvidence.records[1]!.occurredAt =
      "2026-11-20T03:59:59.000Z";
    uncoveredAuditRecord.persistenceEvidence.window = {
      ...uncoveredAuditRecord.window,
      startedAt: "2026-11-20T03:59:50.000Z",
    };
    expect(
      evaluateAgencyAccessAuditEvidence(uncoveredAuditRecord),
    ).toMatchObject({
      status: "fail",
      reason: "audit-window-does-not-cover-record",
    });

    uncoveredAuditRecord.auditEvidence.window = {
      ...uncoveredAuditRecord.window,
      startedAt: "2026-11-20T03:59:50.000Z",
    };
    expect(
      evaluateAgencyAccessAuditEvidence(uncoveredAuditRecord),
    ).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-6 Finding 5: enforces status poll created_at/updated_at consistency across polls and download while allowing earlier-created replays", async () => {
    const expectImpl = (() => {
      const matcher = (target: Record<string, unknown>) => ({
        toHaveText: async (expected: string) => {
          const actual = (
            target.__text as (() => string | null) | undefined
          )?.();
          expect(actual).toBe(expected);
        },
        toHaveCount: async (expected: number) => {
          const actual = (target.__count as (() => number) | undefined)?.();
          expect(actual).toBe(expected);
        },
        toHaveAttribute: async () => {},
      });
      return Object.assign(matcher, {
        poll: playwrightExpectMock.poll,
      });
    })();

    const row = {
      record_id: SCOPE.recordId,
      order_id: SCOPE.orderId,
      trip_id: SCOPE.tripId,
      route: { source: "driver_gps" },
      collected_fare_minor: 25000,
      payment_status: "captured",
      toll_minor: 0,
      retain_until: "2030-01-01T00:00:00Z",
    };
    const cfg = {
      origin: "https://fixture.invalid",
      runtimeSha: RUNTIME_SHA,
      fixture: { agencyId: AGENCY_ID, ...SCOPE },
    };

    const pollNow = Date.now();
    const changedCreatedPage = createExportPageStub({
      role: "exporter",
      statusPayloads: [
        {
          job_id: "JOB-synth-1",
          status: "pending",
          scope: {
            record_id: SCOPE.recordId,
            order_id: SCOPE.orderId,
            trip_id: SCOPE.tripId,
          },
          record_count: 1,
          requested_by_actor_id: EXPORTER_BINDING.principalId,
          agency_id: AGENCY_ID,
          download_available: false,
          created_at: new Date(pollNow).toISOString(),
          updated_at: new Date(pollNow + 50).toISOString(),
        },
        {
          job_id: "JOB-synth-1",
          status: "completed",
          scope: {
            record_id: SCOPE.recordId,
            order_id: SCOPE.orderId,
            trip_id: SCOPE.tripId,
          },
          record_count: 1,
          requested_by_actor_id: EXPORTER_BINDING.principalId,
          agency_id: AGENCY_ID,
          download_available: true,
          created_at: new Date(pollNow + 1000).toISOString(),
          updated_at: new Date(pollNow + 1500).toISOString(),
        },
      ],
    });
    await expect(
      exportRecord(
        changedCreatedPage,
        "exporter",
        cfg,
        row,
        expectImpl,
        EXPORTER_BINDING,
      ),
    ).rejects.toThrow("export-job-created-at-changed-across-polls");

    const regressedUpdatedPage = createExportPageStub({
      role: "exporter",
      statusPayloads: [
        {
          job_id: "JOB-synth-1",
          status: "pending",
          scope: {
            record_id: SCOPE.recordId,
            order_id: SCOPE.orderId,
            trip_id: SCOPE.tripId,
          },
          record_count: 1,
          requested_by_actor_id: EXPORTER_BINDING.principalId,
          agency_id: AGENCY_ID,
          download_available: false,
          created_at: new Date(pollNow).toISOString(),
          updated_at: new Date(pollNow + 1000).toISOString(),
        },
        {
          job_id: "JOB-synth-1",
          status: "completed",
          scope: {
            record_id: SCOPE.recordId,
            order_id: SCOPE.orderId,
            trip_id: SCOPE.tripId,
          },
          record_count: 1,
          requested_by_actor_id: EXPORTER_BINDING.principalId,
          agency_id: AGENCY_ID,
          download_available: true,
          created_at: new Date(pollNow).toISOString(),
          updated_at: new Date(pollNow + 500).toISOString(),
        },
      ],
    });
    await expect(
      exportRecord(
        regressedUpdatedPage,
        "exporter",
        cfg,
        row,
        expectImpl,
        EXPORTER_BINDING,
      ),
    ).rejects.toThrow("export-job-updated-at-regressed-across-polls");

    const earlierReplayPage = createExportPageStub({
      role: "exporter",
      createPayload: {
        job_id: "JOB-synth-1",
        status: "completed",
        idempotent_replay: true,
      },
      statusPayloads: [
        {
          job_id: "JOB-synth-1",
          status: "completed",
          scope: {
            record_id: SCOPE.recordId,
            order_id: SCOPE.orderId,
            trip_id: SCOPE.tripId,
          },
          record_count: 1,
          requested_by_actor_id: EXPORTER_BINDING.principalId,
          agency_id: AGENCY_ID,
          download_available: true,
          created_at: "2026-11-20T03:00:00.000Z",
          updated_at: "2026-11-20T03:00:10.000Z",
        },
      ],
    });
    const replayReceipt = await exportRecord(
      earlierReplayPage,
      "exporter",
      cfg,
      row,
      expectImpl,
      EXPORTER_BINDING,
    );
    expect(replayReceipt).toMatchObject({
      jobId: "JOB-synth-1",
      idempotentReplay: true,
    });
  });

  it("Round-6 Finding 6: maps HTTP 500 INTERNAL_SERVER_ERROR to audit error/AGENCY_ACCESS_ERROR and rejects unmapped combinations", () => {
    const mapped500 = structuredClone(buildPositiveMatrix());
    mapped500.operations[7] = {
      ...mapped500.operations[7]!,
      operationKey: "exporter:export_create_error",
      expectedOutcome: "error",
      expectedReasonCode: "INTERNAL_SERVER_ERROR",
      httpStatus: 500,
      denialLayer: null,
    };
    mapped500.auditEvidence.records[7] = {
      ...mapped500.auditEvidence.records[7]!,
      outcome: "error",
      reasonCode: "AGENCY_ACCESS_ERROR",
    };
    expect(evaluateAgencyAccessAuditEvidence(mapped500)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    const bothAuditCode = structuredClone(mapped500);
    bothAuditCode.operations[7]!.expectedReasonCode = "AGENCY_ACCESS_ERROR";
    expect(evaluateAgencyAccessAuditEvidence(bothAuditCode)).toMatchObject({
      status: "fail",
      reason: "unsupported-operation-reason-code",
    });

    const bothFilterCode = structuredClone(mapped500);
    bothFilterCode.auditEvidence.records[7]!.reasonCode =
      "INTERNAL_SERVER_ERROR";
    expect(evaluateAgencyAccessAuditEvidence(bothFilterCode)).toMatchObject({
      status: "fail",
      reason: "audit-unsupported-reason-code",
    });

    const wrongHttp = structuredClone(mapped500);
    wrongHttp.operations[7]!.httpStatus = 400;
    expect(evaluateAgencyAccessAuditEvidence(wrongHttp)).toMatchObject({
      status: "fail",
      reason: "operation-http-status-mismatch",
    });
  });
});

describe("Codex PR #3950 Round-7 findings 1-6 regressions", () => {
  it("Round-7 Finding 1: rejects double-colon and letter-suffixed IPv6 across pass/pending/fail and requestId/jobId with zero echo, preserving /64 and ::ffff:198.51.100.0/24", () => {
    for (const badId of [
      "req-2001:db8:12:34::42::1",
      "req-2001:db8:12:34::42Z",
      "req-2001:db8:12:34::42fffff",
    ]) {
      const passVariant = structuredClone(buildPositiveMatrix());
      passVariant.auditEvidence.records[0]!.accessId = badId;
      const passRes = evaluateAgencyAccessAuditEvidence(passVariant);
      expect(passRes).toMatchObject({
        status: "fail",
        reason: "sensitive-field-detected-in-receipt",
      });
      expect(JSON.stringify(passRes)).not.toContain(badId);
      expect(JSON.stringify(passRes)).not.toContain("2001:db8:12:34");

      const pendingVariant = structuredClone(buildPositiveMatrix());
      pendingVariant.auditEvidence.records[0]!.accessId = badId;
      (pendingVariant as Record<string, unknown>).persistenceEvidence = null;
      const pendingRes = evaluateAgencyAccessAuditEvidence(pendingVariant);
      expect(pendingRes).toMatchObject({
        status: "fail",
        reason: "sensitive-field-detected-in-receipt",
      });
      expect(JSON.stringify(pendingRes)).not.toContain(badId);

      const failVariant = structuredClone(buildPositiveMatrix());
      failVariant.auditEvidence.records[0]!.accessId = badId;
      failVariant.auditEvidence.records[0]!.outcome = "error";
      const failRes = evaluateAgencyAccessAuditEvidence(failVariant);
      expect(failRes).toMatchObject({
        status: "fail",
        reason: "sensitive-field-detected-in-receipt",
      });
      expect(JSON.stringify(failRes)).not.toContain(badId);
    }

    const reqIdVariant = structuredClone(buildPositiveMatrix());
    reqIdVariant.operations[0]!.requestId = "req-2001:db8:12:34::42Z";
    reqIdVariant.auditEvidence.records[0]!.requestId =
      "req-2001:db8:12:34::42Z";
    const reqIdRes = evaluateAgencyAccessAuditEvidence(reqIdVariant);
    expect(reqIdRes).toMatchObject({
      status: "fail",
      reason: "sensitive-field-detected-in-receipt",
    });
    expect(JSON.stringify(reqIdRes)).not.toContain("2001:db8:12:34");

    const jobIdVariant = structuredClone(buildPositiveMatrix());
    jobIdVariant.persistenceEvidence.jobs[0]!.jobId =
      "JOB-2001:db8:12:34::42::1";
    const jobIdRes = evaluateAgencyAccessAuditEvidence(jobIdVariant);
    expect(jobIdRes).toMatchObject({
      status: "fail",
      reason: "sensitive-field-detected-in-receipt",
    });
    expect(JSON.stringify(jobIdRes)).not.toContain("2001:db8:12:34");

    const colonOnlyId = structuredClone(buildPositiveMatrix());
    colonOnlyId.auditEvidence.records[0]!.accessId = "acc:colon:1";
    expect(evaluateAgencyAccessAuditEvidence(colonOnlyId)).toMatchObject({
      status: "fail",
      reason: "invalid-access-log-contract",
    });

    const preserved = structuredClone(buildPositiveMatrix());
    preserved.auditEvidence.records[0]!.sourceIpPrefix = "2001:db8:12:34::/64";
    preserved.auditEvidence.records[1]!.sourceIpPrefix =
      "::ffff:198.51.100.0/24";
    expect(evaluateAgencyAccessAuditEvidence(preserved)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-7 Finding 2: enforces strict ISO timestamps with valid timezone/nullable fields and rejects injected markers", () => {
    expect(parseStrictIsoTimestampMs("2026-11-20T05:01:00+08:00")).toBe(
      Date.parse("2026-11-19T21:01:00.000Z"),
    );
    expect(
      parseStrictIsoTimestampMs("SYNTHETIC_MARKER 2026-11-19 21:01:33Z"),
    ).toBeNull();
    expect(parseStrictIsoTimestampMs("2026-02-30T00:00:00Z")).toBeNull();
    expect(parseStrictIsoTimestampMs("1")).toBeNull();

    const baseRow = {
      record_id: SCOPE.recordId,
      order_id: SCOPE.orderId,
      trip_id: SCOPE.tripId,
      reserved_at: "2026-11-20T05:01:00+08:00",
      pickup_at: null,
      dropoff_at: "2026-11-20T05:03:21.123+08:00",
      route: { source: "driver_gps" },
      collected_fare_minor: 25000,
      payment_status: "captured",
      toll_minor: 0,
      retain_until: "2030-01-01T00:00:00+08:00",
    };
    const fixture = {
      ...SCOPE,
      agencyId: AGENCY_ID,
      serviceDate: "2026-11-20",
    };
    expect(() => assertRecord(baseRow, fixture)).not.toThrow();
    expect(() =>
      assertRecord(
        {
          ...baseRow,
          pickup_at: "SYNTHETIC_MARKER 2026-11-19 21:01:33Z",
        },
        fixture,
      ),
    ).toThrow("record-pickup-at-invalid");
  });

  it("Round-7 Finding 3: enforces non-replay create causality and probe-window lower bound while preserving true replays", () => {
    const downloadBeforeCreate = structuredClone(buildPositiveMatrix());
    downloadBeforeCreate.operations[6]!.idempotentReplay = false;
    downloadBeforeCreate.operations[10]!.observedAt =
      "2026-11-20T04:00:50.000Z";
    downloadBeforeCreate.auditEvidence.records[10]!.occurredAt =
      "2026-11-20T04:00:49.800Z";
    expect(
      evaluateAgencyAccessAuditEvidence(downloadBeforeCreate),
    ).toMatchObject({
      status: "fail",
      reason: "operation-job-usage-before-create",
    });

    const auditOnlyDownloadBeforeCreate = structuredClone(
      buildPositiveMatrix(),
    );
    auditOnlyDownloadBeforeCreate.operations[6]!.idempotentReplay = false;
    delete auditOnlyDownloadBeforeCreate.operations[10]!.observedAt;
    auditOnlyDownloadBeforeCreate.auditEvidence.records[10]!.occurredAt =
      "2026-11-20T04:00:49.800Z";
    expect(
      evaluateAgencyAccessAuditEvidence(auditOnlyDownloadBeforeCreate),
    ).toMatchObject({
      status: "fail",
      reason: "audit-job-usage-before-create",
    });

    const preProbeNonReplay = structuredClone(buildPositiveMatrix());
    preProbeNonReplay.operations[6]!.idempotentReplay = false;
    preProbeNonReplay.persistenceEvidence.window = {
      ...preProbeNonReplay.window,
      startedAt: "2026-11-20T02:30:00.000Z",
    };
    preProbeNonReplay.persistenceEvidence.jobs[0]!.createdAt =
      "2026-11-20T03:00:00.000Z";
    preProbeNonReplay.persistenceEvidence.jobs[0]!.updatedAt =
      "2026-11-20T03:00:10.000Z";
    preProbeNonReplay.persistenceEvidence.jobs[0]!.status = "completed";
    expect(evaluateAgencyAccessAuditEvidence(preProbeNonReplay)).toMatchObject({
      status: "fail",
      reason: "persistence-job-created-before-probe-window",
    });

    const preProbeTrueReplay = structuredClone(preProbeNonReplay);
    preProbeTrueReplay.operations[6]!.idempotentReplay = true;
    expect(evaluateAgencyAccessAuditEvidence(preProbeTrueReplay)).toMatchObject(
      {
        status: "pass",
        correlatedOperationCount: 12,
      },
    );
  });

  it("Round-7 Finding 4: enforces export scope grammar/length/type equality on success & persistence while keeping error projection and 65/120-char positives", () => {
    const invalidMonth = structuredClone(buildPositiveMatrix());
    invalidMonth.operations[6]!.expectedFilter = { month: "2099-13" };
    invalidMonth.auditEvidence.records[6]!.filter = { month: "2099-13" };
    invalidMonth.persistenceEvidence.jobs[0]!.filters = { month: "2099-13" };
    expect(evaluateAgencyAccessAuditEvidence(invalidMonth)).toMatchObject({
      status: "fail",
      reason: "invalid-operation-expected-filter",
    });

    const unsupportedQ = structuredClone(buildPositiveMatrix());
    unsupportedQ.operations[6]!.expectedFilter = { q: "synth" };
    unsupportedQ.auditEvidence.records[6]!.filter = { q: "synth" };
    unsupportedQ.persistenceEvidence.jobs[0]!.filters = { q: "synth" };
    expect(evaluateAgencyAccessAuditEvidence(unsupportedQ)).toMatchObject({
      status: "fail",
      reason: "invalid-operation-expected-filter",
    });

    const overLong121 = structuredClone(buildPositiveMatrix());
    const id121 = "r".repeat(121);
    overLong121.operations[6]!.expectedFilter = { recordId: id121 };
    overLong121.auditEvidence.records[6]!.filter = {
      recordId: id121.slice(0, 64),
    };
    overLong121.persistenceEvidence.jobs[0]!.filters = { recordId: id121 };
    expect(evaluateAgencyAccessAuditEvidence(overLong121)).toMatchObject({
      status: "fail",
      reason: "invalid-operation-expected-filter",
    });

    const numericOrderId = structuredClone(buildPositiveMatrix());
    numericOrderId.operations[6]!.expectedFilter = { orderId: "1234" };
    numericOrderId.auditEvidence.records[6]!.filter = { orderId: "1234" };
    numericOrderId.persistenceEvidence.jobs[0]!.filters = { orderId: 1234 };
    expect(evaluateAgencyAccessAuditEvidence(numericOrderId)).toMatchObject({
      status: "fail",
      reason: "persistence-job-scope-mismatch",
    });

    const errorUnsupportedQ = structuredClone(buildPositiveMatrix());
    errorUnsupportedQ.operations[5]!.expectedReasonCode =
      "AGENCY_QUERY_PARAMETER_UNSUPPORTED";
    errorUnsupportedQ.operations[5]!.expectedFilter = { q: "synth" };
    errorUnsupportedQ.auditEvidence.records[5]!.reasonCode =
      "AGENCY_QUERY_PARAMETER_UNSUPPORTED";
    errorUnsupportedQ.auditEvidence.records[5]!.filter = {};
    expect(evaluateAgencyAccessAuditEvidence(errorUnsupportedQ)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-7 Finding 5: rejects conflicting/duplicate persistence job requestIds and same-owner post-download NOT_FOUND contradictions while preserving unrelated jobs and cross-owner 404s", () => {
    const conflictReqId = structuredClone(buildPositiveMatrix());
    conflictReqId.persistenceEvidence.jobs[0]!.requestId =
      conflictReqId.operations[7]!.requestId;
    expect(evaluateAgencyAccessAuditEvidence(conflictReqId)).toMatchObject({
      status: "fail",
      reason: "persistence-job-request-id-contradicts-operation",
    });

    const dupCreateReqId = structuredClone(buildPositiveMatrix());
    dupCreateReqId.persistenceEvidence.jobs.push({
      ...structuredClone(dupCreateReqId.persistenceEvidence.jobs[0]!),
      jobId: "JOB-other",
    });
    expect(evaluateAgencyAccessAuditEvidence(dupCreateReqId)).toMatchObject({
      status: "fail",
      reason: "duplicate-persistence-job-request-id",
    });

    const ownedJobNotFound = structuredClone(buildPositiveMatrix());
    ownedJobNotFound.operations[11]!.expectedResourceId =
      ownedJobNotFound.operations[6]!.expectedResourceId;
    ownedJobNotFound.auditEvidence.records[11]!.resourceId =
      ownedJobNotFound.operations[6]!.expectedResourceId;
    ownedJobNotFound.operations[11]!.observedAt = "2026-11-20T04:03:00.000Z";
    ownedJobNotFound.auditEvidence.records[11]!.occurredAt =
      "2026-11-20T04:02:59.800Z";
    expect(evaluateAgencyAccessAuditEvidence(ownedJobNotFound)).toMatchObject({
      status: "fail",
      reason: "operation-owned-job-not-found-contradiction",
    });

    const withoutReqIdAndUnrelated = structuredClone(buildPositiveMatrix());
    delete withoutReqIdAndUnrelated.persistenceEvidence.jobs[0]!.requestId;
    withoutReqIdAndUnrelated.persistenceEvidence.jobs.push({
      jobId: "JOB-unrelated",
      agencyId: AGENCY_ID,
      requestedByActorId: "principal-colleague",
    });
    expect(
      evaluateAgencyAccessAuditEvidence(withoutReqIdAndUnrelated),
    ).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-7 Finding 6: exportRecord validates inner download.manifest_hash alongside outer manifest_hash and CSV bytes with zero signed-URL echo", async () => {
    const expectImpl = (() => {
      const matcher = (target: Record<string, unknown>) => ({
        toHaveText: async (expected: string) => {
          const actual = (
            target.__text as (() => string | null) | undefined
          )?.();
          expect(actual).toBe(expected);
        },
        toHaveCount: async (expected: number) => {
          const actual = (target.__count as (() => number) | undefined)?.();
          expect(actual).toBe(expected);
        },
        toHaveAttribute: async () => {},
      });
      return Object.assign(matcher, {
        poll: playwrightExpectMock.poll,
      });
    })();
    const row = {
      record_id: SCOPE.recordId,
      order_id: SCOPE.orderId,
      trip_id: SCOPE.tripId,
      route: { source: "driver_gps" },
      collected_fare_minor: 25000,
      payment_status: "captured",
      toll_minor: 0,
      retain_until: "2030-01-01T00:00:00Z",
    };
    const cfg = {
      origin: "https://fixture.invalid",
      runtimeSha: RUNTIME_SHA,
      fixture: { agencyId: AGENCY_ID, ...SCOPE },
    };

    const mismatchPage = createExportPageStub({
      role: "exporter",
      downloadInnerOverride: { manifest_hash: "d".repeat(64) },
    });
    await expect(
      exportRecord(
        mismatchPage,
        "exporter",
        cfg,
        row,
        expectImpl,
        EXPORTER_BINDING,
      ),
    ).rejects.toThrow("download-manifest-hash-mismatch");

    const matchingPage = createExportPageStub({ role: "exporter" });
    const receipt = await exportRecord(
      matchingPage,
      "exporter",
      cfg,
      row,
      expectImpl,
      EXPORTER_BINDING,
    );
    expect(receipt).toMatchObject({
      jobId: "JOB-synth-1",
      manifestHash: MANIFEST_HASH,
    });
    expect(JSON.stringify(receipt)).not.toContain("X-Goog-Signature");
    expect(JSON.stringify(receipt)).not.toContain("storage.invalid");
  });

  it("Round-8 Finding 1: rejects persistence job requestId contradicting confirmed non-replay export_create while preserving omitted requestId, unrelated jobs, and older-job replays", () => {
    const unrelatedReq = structuredClone(buildPositiveMatrix());
    unrelatedReq.persistenceEvidence.jobs[0]!.requestId = "req-unrelated";
    expect(evaluateAgencyAccessAuditEvidence(unrelatedReq)).toMatchObject({
      status: "fail",
      reason: "persistence-job-request-id-contradicts-create",
    });

    const replayReqOnNewJob = structuredClone(buildPositiveMatrix());
    const tReplay = "2026-11-20T04:02:20.000Z";
    replayReqOnNewJob.operations.push({
      ...structuredClone(replayReqOnNewJob.operations[6]!),
      idempotentReplay: true,
      requestId: "req-replay",
      observedAt: tReplay,
    });
    replayReqOnNewJob.auditEvidence.records.push({
      ...structuredClone(replayReqOnNewJob.auditEvidence.records[6]!),
      accessId: "acc-replay",
      requestId: "req-replay",
      occurredAt: tReplay,
    });
    replayReqOnNewJob.persistenceEvidence.jobs[0]!.requestId = "req-replay";
    expect(evaluateAgencyAccessAuditEvidence(replayReqOnNewJob)).toMatchObject({
      status: "fail",
      reason: "persistence-job-request-id-contradicts-create",
    });

    const omittedReq = structuredClone(buildPositiveMatrix());
    delete omittedReq.persistenceEvidence.jobs[0]!.requestId;
    expect(evaluateAgencyAccessAuditEvidence(omittedReq)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    const unrelatedJob = structuredClone(buildPositiveMatrix());
    unrelatedJob.persistenceEvidence.jobs.push({
      jobId: "JOB-unrelated",
      agencyId: AGENCY_ID,
      requestedByActorId: "principal-colleague",
      requestId: "req-unrelated-job",
    });
    expect(evaluateAgencyAccessAuditEvidence(unrelatedJob)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    const olderJobReplay = structuredClone(buildPositiveMatrix());
    olderJobReplay.operations[6]!.idempotentReplay = true;
    olderJobReplay.persistenceEvidence.jobs[0]!.requestId = "req-prior-create";
    olderJobReplay.persistenceEvidence.jobs[0]!.createdAt =
      "2026-11-20T03:00:00.000Z";
    olderJobReplay.persistenceEvidence.window = {
      startedAt: "2026-11-20T02:59:00.000Z",
      finishedAt: WINDOW.finishedAt,
    };
    expect(evaluateAgencyAccessAuditEvidence(olderJobReplay)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-8 Finding 2: enforces causal timing between idempotent replay export_create and confirmed non-replay creation even when job.createdAt is omitted", () => {
    const earlyReplay = structuredClone(buildPositiveMatrix());
    const tEarly = "2026-11-20T04:00:20.000Z";
    delete earlyReplay.persistenceEvidence.jobs[0]!.createdAt;
    earlyReplay.operations.push({
      ...structuredClone(earlyReplay.operations[6]!),
      idempotentReplay: true,
      requestId: "req-replay",
      observedAt: tEarly,
    });
    earlyReplay.auditEvidence.records.push({
      ...structuredClone(earlyReplay.auditEvidence.records[6]!),
      accessId: "acc-replay",
      requestId: "req-replay",
      occurredAt: tEarly,
    });
    expect(evaluateAgencyAccessAuditEvidence(earlyReplay)).toMatchObject({
      status: "fail",
      reason: "operation-job-usage-before-create",
    });

    const earlyAuditReplay = structuredClone(buildPositiveMatrix());
    delete earlyAuditReplay.persistenceEvidence.jobs[0]!.createdAt;
    const replayOpWithoutObserved = {
      ...structuredClone(earlyAuditReplay.operations[6]!),
      idempotentReplay: true,
      requestId: "req-replay",
    };
    delete replayOpWithoutObserved.observedAt;
    earlyAuditReplay.operations.push(replayOpWithoutObserved);
    earlyAuditReplay.auditEvidence.records.push({
      ...structuredClone(earlyAuditReplay.auditEvidence.records[6]!),
      accessId: "acc-replay",
      requestId: "req-replay",
      occurredAt: tEarly,
    });
    expect(evaluateAgencyAccessAuditEvidence(earlyAuditReplay)).toMatchObject({
      status: "fail",
      reason: "audit-job-usage-before-create",
    });

    const validReplayAfter = structuredClone(buildPositiveMatrix());
    const tAfter = "2026-11-20T04:02:20.000Z";
    validReplayAfter.operations.push({
      ...structuredClone(validReplayAfter.operations[6]!),
      idempotentReplay: true,
      requestId: "req-replay",
      observedAt: tAfter,
    });
    validReplayAfter.auditEvidence.records.push({
      ...structuredClone(validReplayAfter.auditEvidence.records[6]!),
      accessId: "acc-replay",
      requestId: "req-replay",
      occurredAt: tAfter,
    });
    expect(evaluateAgencyAccessAuditEvidence(validReplayAfter)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 13,
    });

    const replayOnlyEarlier = structuredClone(buildPositiveMatrix());
    replayOnlyEarlier.operations[6]!.idempotentReplay = true;
    replayOnlyEarlier.persistenceEvidence.jobs[0]!.createdAt =
      "2026-11-20T03:00:00.000Z";
    replayOnlyEarlier.persistenceEvidence.window = {
      startedAt: "2026-11-20T02:59:00.000Z",
      finishedAt: WINDOW.finishedAt,
    };
    expect(evaluateAgencyAccessAuditEvidence(replayOnlyEarlier)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-8 Finding 3: enforces ownership and post-creation causality for 409 download errors while preserving owner NOT_READY and 503 read failures", () => {
    for (const code of [
      "MULTI_TAXI_EXPORT_NOT_READY",
      "CONTROLLED_DOWNLOAD_CONTENT_MISMATCH",
    ] as const) {
      const beforeCreateWithJobTimestamp = structuredClone(
        buildPositiveMatrix(),
      );
      beforeCreateWithJobTimestamp.persistenceEvidence.jobs[0]!.createdAt =
        "2026-11-20T04:01:19.000Z";
      beforeCreateWithJobTimestamp.operations[11]!.operationKey =
        "exporter:export_download_error";
      delete beforeCreateWithJobTimestamp.operations[11]!.denialLayer;
      beforeCreateWithJobTimestamp.operations[11]!.httpStatus = 409;
      beforeCreateWithJobTimestamp.operations[11]!.expectedOutcome = "error";
      beforeCreateWithJobTimestamp.operations[11]!.expectedReasonCode = code;
      beforeCreateWithJobTimestamp.operations[11]!.expectedResourceId =
        beforeCreateWithJobTimestamp.persistenceEvidence.jobs[0]!.jobId;
      beforeCreateWithJobTimestamp.operations[11]!.observedAt =
        "2026-11-20T04:00:30.000Z";
      beforeCreateWithJobTimestamp.auditEvidence.records[11]!.outcome = "error";
      beforeCreateWithJobTimestamp.auditEvidence.records[11]!.reasonCode = code;
      beforeCreateWithJobTimestamp.auditEvidence.records[11]!.resourceId =
        beforeCreateWithJobTimestamp.persistenceEvidence.jobs[0]!.jobId;
      beforeCreateWithJobTimestamp.auditEvidence.records[11]!.occurredAt =
        "2026-11-20T04:00:30.000Z";
      expect(
        evaluateAgencyAccessAuditEvidence(beforeCreateWithJobTimestamp),
      ).toMatchObject({
        status: "fail",
        reason: "operation-job-usage-before-create",
      });

      const beforeCreateWithoutJobTimestamp = structuredClone(
        beforeCreateWithJobTimestamp,
      );
      delete beforeCreateWithoutJobTimestamp.persistenceEvidence.jobs[0]!
        .createdAt;
      expect(
        evaluateAgencyAccessAuditEvidence(beforeCreateWithoutJobTimestamp),
      ).toMatchObject({
        status: "fail",
        reason: "operation-job-usage-before-create",
      });

      const colleagueJob = structuredClone(buildPositiveMatrix());
      colleagueJob.operations[11]!.operationKey =
        "exporter:export_download_error";
      delete colleagueJob.operations[11]!.denialLayer;
      colleagueJob.operations[11]!.httpStatus = 409;
      colleagueJob.operations[11]!.expectedOutcome = "error";
      colleagueJob.operations[11]!.expectedReasonCode = code;
      colleagueJob.operations[11]!.expectedResourceId = "JOB-other";
      colleagueJob.operations[11]!.observedAt = "2026-11-20T04:03:00.000Z";
      colleagueJob.auditEvidence.records[11]!.outcome = "error";
      colleagueJob.auditEvidence.records[11]!.reasonCode = code;
      colleagueJob.auditEvidence.records[11]!.resourceId = "JOB-other";
      colleagueJob.auditEvidence.records[11]!.occurredAt =
        "2026-11-20T04:03:00.000Z";
      colleagueJob.persistenceEvidence.jobs.push({
        jobId: "JOB-other",
        agencyId: AGENCY_ID,
        requestedByActorId: "principal-colleague",
        createdAt: "2026-11-20T04:00:40.000Z",
      });
      expect(evaluateAgencyAccessAuditEvidence(colleagueJob)).toMatchObject({
        status: "fail",
        reason: "persistence-exporter-job-principal-mismatch",
      });
    }

    const ownerNotReady = structuredClone(buildPositiveMatrix());
    ownerNotReady.persistenceEvidence.jobs[0]!.createdAt =
      "2026-11-20T04:01:19.000Z";
    ownerNotReady.operations[11]!.operationKey =
      "exporter:export_download_error";
    delete ownerNotReady.operations[11]!.denialLayer;
    ownerNotReady.operations[11]!.httpStatus = 409;
    ownerNotReady.operations[11]!.expectedOutcome = "error";
    ownerNotReady.operations[11]!.expectedReasonCode =
      "MULTI_TAXI_EXPORT_NOT_READY";
    ownerNotReady.operations[11]!.expectedResourceId =
      ownerNotReady.persistenceEvidence.jobs[0]!.jobId;
    ownerNotReady.operations[11]!.observedAt = "2026-11-20T04:01:25.000Z";
    ownerNotReady.auditEvidence.records[11]!.outcome = "error";
    ownerNotReady.auditEvidence.records[11]!.reasonCode =
      "MULTI_TAXI_EXPORT_NOT_READY";
    ownerNotReady.auditEvidence.records[11]!.resourceId =
      ownerNotReady.persistenceEvidence.jobs[0]!.jobId;
    ownerNotReady.auditEvidence.records[11]!.occurredAt =
      "2026-11-20T04:01:25.000Z";
    expect(evaluateAgencyAccessAuditEvidence(ownerNotReady)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    const readFailed503 = structuredClone(buildPositiveMatrix());
    readFailed503.operations[11]!.operationKey =
      "exporter:export_download_error";
    delete readFailed503.operations[11]!.denialLayer;
    readFailed503.operations[11]!.httpStatus = 503;
    readFailed503.operations[11]!.expectedOutcome = "error";
    readFailed503.operations[11]!.expectedReasonCode = "REPORT_READ_FAILED";
    readFailed503.operations[11]!.expectedResourceId = "JOB-other";
    readFailed503.operations[11]!.observedAt = "2026-11-20T04:00:30.000Z";
    readFailed503.auditEvidence.records[11]!.outcome = "error";
    readFailed503.auditEvidence.records[11]!.reasonCode = "REPORT_READ_FAILED";
    readFailed503.auditEvidence.records[11]!.resourceId = "JOB-other";
    readFailed503.auditEvidence.records[11]!.occurredAt =
      "2026-11-20T04:00:30.000Z";
    readFailed503.persistenceEvidence.jobs.push({
      jobId: "JOB-other",
      agencyId: AGENCY_ID,
      requestedByActorId: "principal-colleague",
      createdAt: "2026-11-20T04:00:40.000Z",
    });
    expect(evaluateAgencyAccessAuditEvidence(readFailed503)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-8 Finding 4: rejects forbidden null filter keys on successful operations while allowing 64-char audit truncation trailing spaces, legitimate audit null fields, and 400 forbidden-key errors", () => {
    for (const forbidden of [
      { q: null },
      { legalHold: null },
      { legal_hold: null },
    ]) {
      const badExportSuccess = structuredClone(buildPositiveMatrix());
      badExportSuccess.operations[6]!.expectedFilter = forbidden;
      badExportSuccess.auditEvidence.records[6]!.filter = {};
      expect(evaluateAgencyAccessAuditEvidence(badExportSuccess)).toMatchObject(
        {
          status: "fail",
          reason: "invalid-operation-expected-filter",
        },
      );
    }

    const badTripListSuccess = structuredClone(buildPositiveMatrix());
    badTripListSuccess.operations[4]!.action = "list";
    badTripListSuccess.operations[4]!.resourceType = "trip_record";
    badTripListSuccess.operations[4]!.operationKey = "exporter:list";
    badTripListSuccess.operations[4]!.httpStatus = 200;
    badTripListSuccess.operations[4]!.expectedRowCount = 1;
    badTripListSuccess.operations[4]!.expectedFilter = { q: null };
    badTripListSuccess.auditEvidence.records[4]!.action = "list";
    badTripListSuccess.auditEvidence.records[4]!.resourceType = "trip_record";
    badTripListSuccess.auditEvidence.records[4]!.routeKey =
      "agency:trip-records:list";
    badTripListSuccess.auditEvidence.records[4]!.rowCount = 1;
    badTripListSuccess.auditEvidence.records[4]!.filter = {};
    expect(evaluateAgencyAccessAuditEvidence(badTripListSuccess)).toMatchObject(
      {
        status: "fail",
        reason: "invalid-operation-expected-filter",
      },
    );

    const trailingSpaceAt64 = structuredClone(buildPositiveMatrix());
    const fullScopeWithSpace = { recordId: `${"x".repeat(63)} end` };
    trailingSpaceAt64.operations[6]!.expectedFilter = fullScopeWithSpace;
    trailingSpaceAt64.persistenceEvidence.jobs[0]!.filters = fullScopeWithSpace;
    trailingSpaceAt64.auditEvidence.records[6]!.filter = {
      month: null,
      reservedFrom: null,
      reservedTo: null,
      plateNo: null,
      orderNo: null,
      orderId: null,
      tripId: null,
      recordId: fullScopeWithSpace.recordId.slice(0, 64),
      legalHold: null,
      page: null,
      pageSize: null,
    };
    expect(evaluateAgencyAccessAuditEvidence(trailingSpaceAt64)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    const leadingSpaceAudit = structuredClone(trailingSpaceAt64);
    leadingSpaceAudit.auditEvidence.records[6]!.filter = {
      recordId: ` ${"x".repeat(63)}`,
    };
    expect(evaluateAgencyAccessAuditEvidence(leadingSpaceAudit)).toMatchObject({
      status: "fail",
      reason: "audit-filter-mismatch",
    });

    const shortTrailingSpaceAudit = structuredClone(buildPositiveMatrix());
    shortTrailingSpaceAudit.auditEvidence.records[6]!.filter = {
      recordId: "abc ",
    };
    expect(
      evaluateAgencyAccessAuditEvidence(shortTrailingSpaceAudit),
    ).toMatchObject({
      status: "fail",
      reason: "audit-filter-mismatch",
    });

    for (const forbidden of [{ q: null }, { legalHold: null }]) {
      const errReq = structuredClone(buildPositiveMatrix());
      errReq.operations[5]!.expectedReasonCode =
        "AGENCY_QUERY_PARAMETER_UNSUPPORTED";
      errReq.operations[5]!.expectedFilter = forbidden;
      errReq.auditEvidence.records[5]!.reasonCode =
        "AGENCY_QUERY_PARAMETER_UNSUPPORTED";
      errReq.auditEvidence.records[5]!.filter = {};
      expect(evaluateAgencyAccessAuditEvidence(errReq)).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }
  });

  it("Round-8 Finding 5: enforces sha256 userAgentHash format with zero echo while preserving null and snake_case hashes", () => {
    const mutateUserAgent = (
      matrix: ReturnType<typeof buildPositiveMatrix>,
      key: "userAgentHash" | "user_agent_hash",
      value: unknown,
    ) => {
      const rec = matrix.auditEvidence.records[0] as unknown as Record<
        string,
        unknown
      >;
      delete rec.userAgentHash;
      delete rec.user_agent_hash;
      rec[key] = value;
      return matrix;
    };

    const rawUaBaseline = mutateUserAgent(
      structuredClone(buildPositiveMatrix()),
      "userAgentHash",
      "Mozilla/5.0 (SYNTHETIC_MARKER)",
    );
    const resBaseline = evaluateAgencyAccessAuditEvidence(rawUaBaseline);
    expect(resBaseline).toMatchObject({
      status: "fail",
      reason: "invalid-user-agent-hash",
    });
    expect(JSON.stringify(resBaseline)).not.toContain("SYNTHETIC_MARKER");
    expect(JSON.stringify(resBaseline)).not.toContain("Mozilla");

    const rawUaPending = mutateUserAgent(
      structuredClone(buildPositiveMatrix()),
      "userAgentHash",
      "Mozilla/5.0 (SYNTHETIC_MARKER)",
    );
    rawUaPending.persistenceEvidence = null as never;
    const resPending = evaluateAgencyAccessAuditEvidence(rawUaPending);
    expect(resPending).toMatchObject({
      status: "fail",
      reason: "invalid-user-agent-hash",
    });
    expect(JSON.stringify(resPending)).not.toContain("SYNTHETIC_MARKER");

    const rawUaError = mutateUserAgent(
      structuredClone(buildPositiveMatrix()),
      "user_agent_hash",
      "Mozilla/5.0 (SYNTHETIC_MARKER)",
    );
    rawUaError.auditEvidence.records[0]!.outcome = "error";
    const resError = evaluateAgencyAccessAuditEvidence(rawUaError);
    expect(resError).toMatchObject({
      status: "fail",
      reason: "invalid-user-agent-hash",
    });
    expect(JSON.stringify(resError)).not.toContain("SYNTHETIC_MARKER");

    for (const invalidUa of [
      "",
      "   ",
      `sha256:${"A".repeat(64)}`,
      "a".repeat(64),
      `sha256:${"a".repeat(63)}`,
      ` sha256:${"a".repeat(64)}`,
    ]) {
      const bad = mutateUserAgent(
        structuredClone(buildPositiveMatrix()),
        "userAgentHash",
        invalidUa,
      );
      expect(evaluateAgencyAccessAuditEvidence(bad)).toMatchObject({
        status: "fail",
        reason: "invalid-user-agent-hash",
      });
    }

    expect(
      evaluateAgencyAccessAuditEvidence(
        mutateUserAgent(
          structuredClone(buildPositiveMatrix()),
          "userAgentHash",
          null,
        ),
      ),
    ).toMatchObject({ status: "pass", correlatedOperationCount: 12 });

    expect(
      evaluateAgencyAccessAuditEvidence(
        mutateUserAgent(
          structuredClone(buildPositiveMatrix()),
          "user_agent_hash",
          null,
        ),
      ),
    ).toMatchObject({ status: "pass", correlatedOperationCount: 12 });

    expect(
      evaluateAgencyAccessAuditEvidence(
        mutateUserAgent(
          structuredClone(buildPositiveMatrix()),
          "user_agent_hash",
          `sha256:${"a".repeat(64)}`,
        ),
      ),
    ).toMatchObject({ status: "pass", correlatedOperationCount: 12 });
  });

  it("Round-9 Finding 1: rejects forbidden export scope fields before receipt projection and in preview/status responses while preserving valid audit nulls, 64-char trailing spaces, error requests, and formal receipt evaluation", async () => {
    const base = buildPositiveMatrix();
    const o6 = base.operations[6]!;
    const j0 = base.persistenceEvidence.jobs[0]!;

    for (const forbidden of [
      { ...o6.expectedFilter, q: null },
      { ...o6.expectedFilter, legalHold: null },
      { ...o6.expectedFilter, legal_hold: null },
      { ...o6.expectedFilter, q: "not-allowed" },
      { ...o6.expectedFilter, legal_hold: "active" },
    ]) {
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: forbidden,
          operations: [
            base.operations[4]!,
            { ...o6, expectedFilter: forbidden },
            base.operations[8]!,
            base.operations[10]!,
          ],
        }),
      ).toThrow("invalid-export-scope");

      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: o6.expectedFilter,
          operations: [
            base.operations[4]!,
            { ...o6, expectedFilter: forbidden },
            base.operations[8]!,
            base.operations[10]!,
          ],
        }),
      ).toThrow("invalid-operation-expected-filter");

      expect(() =>
        buildViewerExportRefusalReceipt({
          agencyId: AGENCY_ID,
          scope: forbidden,
          preview: {
            status: 403,
            errorCode: "AUTH_SCOPE_DENIED",
            requestIdInfo: {
              requestId: "req-v-p",
              provenance: "confirmed-x-request-id",
            },
            observedAt: "2026-11-20T04:00:10.000Z",
          },
          create: {
            status: 403,
            errorCode: "AUTH_SCOPE_DENIED",
            requestIdInfo: {
              requestId: "req-v-c",
              provenance: "confirmed-x-request-id",
            },
            observedAt: "2026-11-20T04:00:20.000Z",
          },
        }),
      ).toThrow("invalid-export-scope");
    }

    // Valid receipt (including 64-char trailing space + error requests) flows cleanly into formal evaluator & platform admin check
    const fullScope64Space = { recordId: `${"x".repeat(63)} end` };
    const receiptWithTrailingSpace = buildExporterExportReceipt({
      agencyId: j0.agencyId,
      jobId: j0.jobId,
      scope: fullScope64Space,
      operations: [
        { ...base.operations[4]!, expectedFilter: fullScope64Space },
        {
          ...base.operations[5]!,
          expectedReasonCode: "AGENCY_QUERY_PARAMETER_UNSUPPORTED",
          expectedFilter: { q: null },
        },
        { ...base.operations[6]!, expectedFilter: fullScope64Space },
        base.operations[8]!,
        base.operations[10]!,
      ],
    });
    const receiptOps =
      receiptWithTrailingSpace.operations as SyntheticOperation[];
    const evalMatrix = structuredClone(base);
    evalMatrix.operations[4] = receiptOps[0]!;
    evalMatrix.operations[5] = receiptOps[1]!;
    evalMatrix.operations[6] = receiptOps[2]!;
    evalMatrix.operations[8] = receiptOps[3]!;
    evalMatrix.operations[10] = receiptOps[4]!;
    evalMatrix.auditEvidence.records[4]!.filter = {
      recordId: fullScope64Space.recordId.slice(0, 64),
      legalHold: null,
      page: null,
    };
    evalMatrix.auditEvidence.records[5]!.reasonCode =
      "AGENCY_QUERY_PARAMETER_UNSUPPORTED";
    evalMatrix.auditEvidence.records[5]!.filter = {};
    evalMatrix.auditEvidence.records[6]!.filter = {
      recordId: fullScope64Space.recordId.slice(0, 64),
      legalHold: null,
      page: null,
    };
    evalMatrix.persistenceEvidence.jobs[0]!.filters = fullScope64Space;
    expect(evaluateAgencyAccessAuditEvidence(evalMatrix)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    const tmpDir = mkdtempSync(join(tmpdir(), "r9-f1-bundle-"));
    try {
      const bundlePath = join(tmpDir, "bundle.json");
      writeFileSync(
        bundlePath,
        JSON.stringify({
          auditEvidence: evalMatrix.auditEvidence,
          persistenceEvidence: evalMatrix.persistenceEvidence,
        }),
      );
      const adminRes = evaluatePlatformAdminAuditCheck(
        {
          runtimeSha: RUNTIME_SHA,
          definitionSha: DEF_SHA,
          fixture: { agencyId: AGENCY_ID },
        },
        {
          window: evalMatrix.window,
          roleBindings: evalMatrix.roleBindings,
          operations: evalMatrix.operations,
        },
        { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
      );
      expect(adminRes).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    // Page regression: preview/status scopes with forbidden keys (including null) must reject
    const row = {
      record_id: SCOPE.recordId,
      order_id: SCOPE.orderId,
      trip_id: SCOPE.tripId,
      route: { source: "driver_gps" },
      collected_fare_minor: 25000,
      payment_status: "captured",
      toll_minor: 0,
      retain_until: "2030-01-01T00:00:00Z",
    };
    const cfg = {
      origin: "https://fixture.invalid",
      runtimeSha: RUNTIME_SHA,
      fixture: { agencyId: AGENCY_ID, ...SCOPE },
    };
    for (const extra of [
      { q: null },
      { legal_hold: null },
      { q: "not-allowed" },
      { legal_hold: "active" },
    ]) {
      const badPreviewPage = createExportPageStub({
        role: "exporter",
        previewPayload: {
          scope: {
            record_id: SCOPE.recordId,
            order_id: SCOPE.orderId,
            trip_id: SCOPE.tripId,
            ...extra,
          },
          record_count: 1,
          format: "csv",
          purpose_required: true,
          previewed_at: new Date().toISOString(),
        },
      });
      await expect(
        exportRecord(
          badPreviewPage,
          "exporter",
          cfg,
          row,
          playwrightExpectMock,
          EXPORTER_BINDING,
        ),
      ).rejects.toThrow("export-preview-scope-mismatch");

      const nowIso = new Date().toISOString();
      const badStatusPage = createExportPageStub({
        role: "exporter",
        statusPayloads: [
          {
            job_id: "JOB-synth-1",
            status: "completed",
            scope: {
              record_id: SCOPE.recordId,
              order_id: SCOPE.orderId,
              trip_id: SCOPE.tripId,
              ...extra,
            },
            purpose: "Authorized shared-dev synthetic same-trip R11 acceptance",
            record_count: 1,
            requested_by_actor_id: EXPORTER_BINDING.principalId,
            agency_id: AGENCY_ID,
            download_available: true,
            created_at: nowIso,
            updated_at: nowIso,
          },
        ],
      });
      await expect(
        exportRecord(
          badStatusPage,
          "exporter",
          cfg,
          row,
          playwrightExpectMock,
          EXPORTER_BINDING,
        ),
      ).rejects.toThrow("export-job-scope-mismatch");
    }
  });

  it("Round-9 Finding 2: fails complete readback missing non-replay export_create job when collectedAt is at or after correlated audit occurredAt even before observedAt, while preserving pre-create readbacks, viewer-only zero-job readbacks, and replays", () => {
    const missingAfterAudit = structuredClone(buildPositiveMatrix());
    missingAfterAudit.persistenceEvidence.queryScope.complete = true;
    missingAfterAudit.persistenceEvidence.jobs = [];
    missingAfterAudit.operations[6]!.observedAt = "2026-11-20T04:01:34.000Z";
    missingAfterAudit.auditEvidence.records[6]!.occurredAt =
      "2026-11-20T04:01:19.800Z";
    missingAfterAudit.persistenceEvidence.collectedAt =
      "2026-11-20T04:01:27.000Z";
    expect(evaluateAgencyAccessAuditEvidence(missingAfterAudit)).toMatchObject({
      status: "fail",
      reason: "persistence-readback-missing-created-export-job",
      viewerNoJobCreatedPersistence: {
        authoritativeNoJobCreatedVerified: false,
      },
    });

    const beforeCreate = structuredClone(missingAfterAudit);
    beforeCreate.persistenceEvidence.collectedAt = "2026-11-20T04:00:54.000Z";
    expect(evaluateAgencyAccessAuditEvidence(beforeCreate)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
      viewerNoJobCreatedPersistence: {
        status: "verified",
        authoritativeNoJobCreatedVerified: true,
      },
    });

    const viewerOnlyZero = structuredClone(missingAfterAudit);
    delete viewerOnlyZero.persistenceEvidence.queryScope.actorScope;
    viewerOnlyZero.persistenceEvidence.queryScope.requestedByActorId =
      VIEWER_BINDING.principalId;
    expect(evaluateAgencyAccessAuditEvidence(viewerOnlyZero)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
      viewerNoJobCreatedPersistence: {
        status: "verified",
        authoritativeNoJobCreatedVerified: true,
      },
    });

    const replayMissingFromFiltered = structuredClone(missingAfterAudit);
    replayMissingFromFiltered.operations[6]!.idempotentReplay = true;
    replayMissingFromFiltered.operations[6]!.expectedTotalCount = 1;
    expect(
      evaluateAgencyAccessAuditEvidence(replayMissingFromFiltered),
    ).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
      viewerNoJobCreatedPersistence: {
        status: "verified",
        authoritativeNoJobCreatedVerified: true,
      },
    });
  });

  it("Round-9 Finding 3: rejects 409 download state and timestamp contradictions across operations, audits, and persistence while preserving valid NOT_READY, post-completion mismatch, 503, and unrelated jobs", () => {
    const mismatchBeforeCompleted = structuredClone(buildPositiveMatrix());
    const jA = mismatchBeforeCompleted.persistenceEvidence.jobs[0]!;
    jA.status = "completed";
    jA.createdAt = "2026-11-20T04:01:19.000Z";
    jA.updatedAt = "2026-11-20T04:01:45.000Z";
    mismatchBeforeCompleted.operations[11]!.operationKey =
      "exporter:export_download_error";
    delete mismatchBeforeCompleted.operations[11]!.denialLayer;
    mismatchBeforeCompleted.operations[11]!.httpStatus = 409;
    mismatchBeforeCompleted.operations[11]!.expectedOutcome = "error";
    mismatchBeforeCompleted.operations[11]!.expectedReasonCode =
      "CONTROLLED_DOWNLOAD_CONTENT_MISMATCH";
    mismatchBeforeCompleted.operations[11]!.expectedResourceId = jA.jobId;
    mismatchBeforeCompleted.operations[11]!.observedAt =
      "2026-11-20T04:01:25.000Z";
    mismatchBeforeCompleted.auditEvidence.records[11]!.outcome = "error";
    mismatchBeforeCompleted.auditEvidence.records[11]!.reasonCode =
      "CONTROLLED_DOWNLOAD_CONTENT_MISMATCH";
    mismatchBeforeCompleted.auditEvidence.records[11]!.resourceId = jA.jobId;
    mismatchBeforeCompleted.auditEvidence.records[11]!.occurredAt =
      "2026-11-20T04:01:25.000Z";
    expect(
      evaluateAgencyAccessAuditEvidence(mismatchBeforeCompleted),
    ).toMatchObject({
      status: "fail",
      reason: "persistence-job-completed-after-download",
    });

    const notReadyAfterDownload = structuredClone(mismatchBeforeCompleted);
    notReadyAfterDownload.operations[11]!.expectedReasonCode =
      "MULTI_TAXI_EXPORT_NOT_READY";
    notReadyAfterDownload.operations[11]!.observedAt =
      "2026-11-20T04:03:00.000Z";
    notReadyAfterDownload.auditEvidence.records[11]!.reasonCode =
      "MULTI_TAXI_EXPORT_NOT_READY";
    notReadyAfterDownload.auditEvidence.records[11]!.occurredAt =
      "2026-11-20T04:03:00.000Z";
    expect(
      evaluateAgencyAccessAuditEvidence(notReadyAfterDownload),
    ).toMatchObject({
      status: "fail",
      reason: "operation-download-not-ready-after-completed",
    });

    const notReadyAuditAfterCompleted = structuredClone(notReadyAfterDownload);
    notReadyAuditAfterCompleted.operations[11]!.observedAt =
      "2026-11-20T04:01:58.000Z";
    notReadyAuditAfterCompleted.auditEvidence.records[11]!.occurredAt =
      "2026-11-20T04:01:58.000Z";
    expect(
      evaluateAgencyAccessAuditEvidence(notReadyAuditAfterCompleted),
    ).toMatchObject({
      status: "fail",
      reason: "audit-download-not-ready-after-completed",
    });

    for (const badStatus of ["failed", "queued"] as const) {
      const ownOtherMismatch = structuredClone(buildPositiveMatrix());
      ownOtherMismatch.operations[11]!.operationKey =
        "exporter:export_download_error";
      delete ownOtherMismatch.operations[11]!.denialLayer;
      ownOtherMismatch.operations[11]!.httpStatus = 409;
      ownOtherMismatch.operations[11]!.expectedOutcome = "error";
      ownOtherMismatch.operations[11]!.expectedReasonCode =
        "CONTROLLED_DOWNLOAD_CONTENT_MISMATCH";
      ownOtherMismatch.operations[11]!.expectedResourceId = "JOB-other";
      ownOtherMismatch.operations[11]!.observedAt = "2026-11-20T04:03:00.000Z";
      ownOtherMismatch.auditEvidence.records[11]!.outcome = "error";
      ownOtherMismatch.auditEvidence.records[11]!.reasonCode =
        "CONTROLLED_DOWNLOAD_CONTENT_MISMATCH";
      ownOtherMismatch.auditEvidence.records[11]!.resourceId = "JOB-other";
      ownOtherMismatch.auditEvidence.records[11]!.occurredAt =
        "2026-11-20T04:03:00.000Z";
      ownOtherMismatch.persistenceEvidence.jobs.push({
        jobId: "JOB-other",
        agencyId: AGENCY_ID,
        requestedByActorId: EXPORTER_BINDING.principalId,
        createdAt: "2026-11-20T04:00:40.000Z",
        updatedAt: "2026-11-20T04:01:20.000Z",
        status: badStatus,
      });
      expect(evaluateAgencyAccessAuditEvidence(ownOtherMismatch)).toMatchObject(
        {
          status: "fail",
          reason: "persistence-job-status-contradicts-download",
        },
      );
    }

    const updatedBeforeCreateOmitted = structuredClone(buildPositiveMatrix());
    updatedBeforeCreateOmitted.persistenceEvidence.jobs[0]!.status =
      "completed";
    updatedBeforeCreateOmitted.persistenceEvidence.jobs[0]!.updatedAt =
      "2026-11-20T04:00:12.000Z";
    expect(
      evaluateAgencyAccessAuditEvidence(updatedBeforeCreateOmitted),
    ).toMatchObject({
      status: "fail",
      reason: "persistence-job-updated-before-create-request",
    });

    const completedAfterSuccessDownload = structuredClone(
      buildPositiveMatrix(),
    );
    completedAfterSuccessDownload.persistenceEvidence.jobs[0]!.status =
      "completed";
    completedAfterSuccessDownload.persistenceEvidence.jobs[0]!.createdAt =
      "2026-11-20T04:01:19.000Z";
    completedAfterSuccessDownload.persistenceEvidence.jobs[0]!.updatedAt =
      "2026-11-20T04:03:00.000Z";
    expect(
      evaluateAgencyAccessAuditEvidence(completedAfterSuccessDownload),
    ).toMatchObject({
      status: "fail",
      reason: "persistence-job-completed-after-download",
    });

    // Preserved positives: NOT_READY before completion, CONTENT_MISMATCH after completion, 503, and unrelated jobs
    const validPreCompletionNotReady = structuredClone(mismatchBeforeCompleted);
    validPreCompletionNotReady.operations[11]!.expectedReasonCode =
      "MULTI_TAXI_EXPORT_NOT_READY";
    validPreCompletionNotReady.auditEvidence.records[11]!.reasonCode =
      "MULTI_TAXI_EXPORT_NOT_READY";
    expect(
      evaluateAgencyAccessAuditEvidence(validPreCompletionNotReady),
    ).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    const validPostCompletionMismatch = structuredClone(
      mismatchBeforeCompleted,
    );
    validPostCompletionMismatch.operations[11]!.observedAt =
      "2026-11-20T04:02:00.000Z";
    validPostCompletionMismatch.auditEvidence.records[11]!.occurredAt =
      "2026-11-20T04:02:00.000Z";
    expect(
      evaluateAgencyAccessAuditEvidence(validPostCompletionMismatch),
    ).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-9 Finding 4: enforces previewed_at bounds around the preview request and rejects status regressions while preserving duplicate polls, skipped states, and genuine replays", async () => {
    const row = {
      record_id: SCOPE.recordId,
      order_id: SCOPE.orderId,
      trip_id: SCOPE.tripId,
      route: { source: "driver_gps" },
      collected_fare_minor: 25000,
      payment_status: "captured",
      toll_minor: 0,
      retain_until: "2030-01-01T00:00:00Z",
    };
    const cfg = {
      origin: "https://fixture.invalid",
      runtimeSha: RUNTIME_SHA,
      fixture: { agencyId: AGENCY_ID, ...SCOPE },
    };
    const makeStatus = (
      status: "pending" | "running" | "completed",
      downloadAvailable: boolean,
      t: string,
    ) => ({
      job_id: "JOB-synth-1",
      status,
      scope: {
        record_id: SCOPE.recordId,
        order_id: SCOPE.orderId,
        trip_id: SCOPE.tripId,
      },
      purpose: "Authorized shared-dev synthetic same-trip R11 acceptance",
      record_count: 1,
      requested_by_actor_id: EXPORTER_BINDING.principalId,
      agency_id: AGENCY_ID,
      download_available: downloadAvailable,
      created_at: t,
      updated_at: t,
    });

    const pastPreviewPage = createExportPageStub({
      role: "exporter",
      previewPayload: {
        scope: {
          record_id: SCOPE.recordId,
          order_id: SCOPE.orderId,
          trip_id: SCOPE.tripId,
        },
        record_count: 1,
        format: "csv",
        purpose_required: true,
        previewed_at: "2000-01-01T00:00:00Z",
      },
    });
    await expect(
      exportRecord(
        pastPreviewPage,
        "exporter",
        cfg,
        row,
        playwrightExpectMock,
        EXPORTER_BINDING,
      ),
    ).rejects.toThrow("export-preview-timestamp-before-request");

    const futurePreviewPage = createExportPageStub({
      role: "exporter",
      previewPayload: {
        scope: {
          record_id: SCOPE.recordId,
          order_id: SCOPE.orderId,
          trip_id: SCOPE.tripId,
        },
        record_count: 1,
        format: "csv",
        purpose_required: true,
        previewed_at: "2099-01-01T00:00:00Z",
      },
    });
    await expect(
      exportRecord(
        futurePreviewPage,
        "exporter",
        cfg,
        row,
        playwrightExpectMock,
        EXPORTER_BINDING,
      ),
    ).rejects.toThrow("export-preview-timestamp-after-observed-at");

    const t0 = new Date().toISOString();
    const regressedPollsPage = createExportPageStub({
      role: "exporter",
      statusPayloads: [
        makeStatus("running", false, t0),
        makeStatus("pending", false, t0),
        makeStatus("completed", true, t0),
      ],
    });
    await expect(
      exportRecord(
        regressedPollsPage,
        "exporter",
        cfg,
        row,
        playwrightExpectMock,
        EXPORTER_BINDING,
      ),
    ).rejects.toThrow("export-job-status-regressed");

    const regressedReplayPage = createExportPageStub({
      role: "exporter",
      createPayload: {
        job_id: "JOB-synth-1",
        status: "completed",
        idempotent_replay: true,
      },
      statusPayloads: [
        makeStatus("pending", false, t0),
        makeStatus("completed", true, t0),
      ],
    });
    await expect(
      exportRecord(
        regressedReplayPage,
        "exporter",
        cfg,
        row,
        playwrightExpectMock,
        EXPORTER_BINDING,
      ),
    ).rejects.toThrow("export-job-status-regressed");

    // Preserved positives: duplicate polls, skipped states, and genuine replay
    const tDup = new Date().toISOString();
    const duplicatePollPage = createExportPageStub({
      role: "exporter",
      statusPayloads: [
        makeStatus("pending", false, tDup),
        makeStatus("pending", false, tDup),
        makeStatus("running", false, tDup),
        makeStatus("running", false, tDup),
        makeStatus("completed", true, tDup),
      ],
    });
    const dupReceipt = await exportRecord(
      duplicatePollPage,
      "exporter",
      cfg,
      row,
      playwrightExpectMock,
      EXPORTER_BINDING,
    );
    expect(dupReceipt).toMatchObject({
      jobId: "JOB-synth-1",
      manifestHash: MANIFEST_HASH,
    });

    const tReplay = new Date().toISOString();
    const validReplayPage = createExportPageStub({
      role: "exporter",
      createPayload: {
        job_id: "JOB-synth-1",
        status: "completed",
        idempotent_replay: true,
      },
      statusPayloads: [makeStatus("completed", true, tReplay)],
    });
    const replayReceipt = await exportRecord(
      validReplayPage,
      "exporter",
      cfg,
      row,
      playwrightExpectMock,
      EXPORTER_BINDING,
    );
    expect(replayReceipt).toMatchObject({
      jobId: "JOB-synth-1",
      idempotentReplay: true,
    });
  });

  it("Round-9 Finding 5: enforces sourceIpPrefix allowed formats with zero echo while preserving null, sha256, IPv4 /24, IPv6 /64, ::/64, ::ffff:198.51.100.0/24, and snake_case", () => {
    const mutateSourceIp = (
      matrix: ReturnType<typeof buildPositiveMatrix>,
      key: "sourceIpPrefix" | "source_ip_prefix",
      value: unknown,
    ) => {
      const rec = matrix.auditEvidence.records[0] as unknown as Record<
        string,
        unknown
      >;
      delete rec.sourceIpPrefix;
      delete rec.source_ip_prefix;
      rec[key] = value;
      return matrix;
    };

    for (const invalidVal of [
      "Mozilla/5.0 (SYNTHETIC_MARKER)",
      "SYNTHETIC_MARKER.example.invalid",
    ]) {
      const resBase = evaluateAgencyAccessAuditEvidence(
        mutateSourceIp(
          structuredClone(buildPositiveMatrix()),
          "sourceIpPrefix",
          invalidVal,
        ),
      );
      expect(resBase).toMatchObject({
        status: "fail",
        reason: "invalid-source-ip-prefix",
      });
      expect(JSON.stringify(resBase)).not.toContain("SYNTHETIC_MARKER");
      expect(JSON.stringify(resBase)).not.toContain("Mozilla");

      const pendingMatrix = mutateSourceIp(
        structuredClone(buildPositiveMatrix()),
        "sourceIpPrefix",
        invalidVal,
      );
      pendingMatrix.persistenceEvidence = null as never;
      const resPending = evaluateAgencyAccessAuditEvidence(pendingMatrix);
      expect(resPending).toMatchObject({
        status: "fail",
        reason: "invalid-source-ip-prefix",
      });
      expect(JSON.stringify(resPending)).not.toContain("SYNTHETIC_MARKER");

      const errMatrix = mutateSourceIp(
        structuredClone(buildPositiveMatrix()),
        "source_ip_prefix",
        invalidVal,
      );
      errMatrix.auditEvidence.records[0]!.outcome = "error";
      const resErr = evaluateAgencyAccessAuditEvidence(errMatrix);
      expect(resErr).toMatchObject({
        status: "fail",
        reason: "invalid-source-ip-prefix",
      });
      expect(JSON.stringify(resErr)).not.toContain("SYNTHETIC_MARKER");
    }

    for (const badFormat of [
      "",
      "   ",
      " 198.51.100.0/24",
      `sha256:${"A".repeat(64)}`,
      "999.51.100.0/24",
    ]) {
      expect(
        evaluateAgencyAccessAuditEvidence(
          mutateSourceIp(
            structuredClone(buildPositiveMatrix()),
            "sourceIpPrefix",
            badFormat,
          ),
        ),
      ).toMatchObject({ status: "fail", reason: "invalid-source-ip-prefix" });
    }

    for (const [key, validVal] of [
      ["sourceIpPrefix", null],
      ["source_ip_prefix", null],
      ["sourceIpPrefix", `sha256:${"a".repeat(64)}`],
      ["source_ip_prefix", `sha256:${"b".repeat(64)}`],
      ["sourceIpPrefix", "198.51.100.0/24"],
      ["sourceIpPrefix", "2001:db8:12:34::/64"],
      ["sourceIpPrefix", "::/64"],
      ["source_ip_prefix", "::ffff:198.51.100.0/24"],
    ] as const) {
      expect(
        evaluateAgencyAccessAuditEvidence(
          mutateSourceIp(structuredClone(buildPositiveMatrix()), key, validVal),
        ),
      ).toMatchObject({ status: "pass", correlatedOperationCount: 12 });
    }
  });

  it("Round-10 Finding 1: strips forbidden q free-text from error operation expectedFilter in receipts with zero echo while preserving auditable invalid-month, null q, and formal evaluation", () => {
    const runBoth = (matrix: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(matrix);
      const tmpDir = mkdtempSync(join(tmpdir(), "r10-f1-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: matrix.auditEvidence,
            persistenceEvidence: matrix.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          {
            window: matrix.window,
            roleBindings: matrix.roleBindings,
            operations: matrix.operations,
          },
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const freeTextQ = structuredClone(buildPositiveMatrix());
    const j0 = freeTextQ.persistenceEvidence.jobs[0]!;
    freeTextQ.operations[5]!.expectedFilter = {
      q: "SYNTHETIC_PASSENGER_NAME 0900000000",
    };
    freeTextQ.operations[5]!.expectedReasonCode =
      "AGENCY_QUERY_PARAMETER_UNSUPPORTED";
    freeTextQ.auditEvidence.records[5]!.reasonCode =
      "AGENCY_QUERY_PARAMETER_UNSUPPORTED";
    freeTextQ.auditEvidence.records[5]!.filter = {};

    const receipt = buildExporterExportReceipt({
      agencyId: j0.agencyId,
      jobId: j0.jobId,
      scope: freeTextQ.operations[6]!.expectedFilter,
      operations: [
        freeTextQ.operations[4]!,
        freeTextQ.operations[5]!,
        freeTextQ.operations[6]!,
        freeTextQ.operations[8]!,
        freeTextQ.operations[10]!,
      ],
    });
    const receiptJson = JSON.stringify(receipt);
    expect(receiptJson).not.toContain("SYNTHETIC_PASSENGER_NAME");
    expect(receiptJson).not.toContain("0900000000");
    expect(receiptJson).not.toContain('"q"');
    expect(findSensitiveReceiptLeaks(receipt)).toEqual([]);

    const receiptOps = receipt.operations as SyntheticOperation[];
    freeTextQ.operations[5] = receiptOps[1]!;
    const { direct, admin } = runBoth(freeTextQ);
    expect(direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
    expect(admin).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    // Preserves q: null and { month: "2099-13", q } with AGENCY_QUERY_PARAMETER_UNSUPPORTED while stripping q,
    // plus standalone { month: "2099-13" } with AGENCY_QUERY_INVALID
    for (const errCase of [
      {
        expectedFilter: { q: null },
        auditFilter: {},
        reasonCode: "AGENCY_QUERY_PARAMETER_UNSUPPORTED",
      },
      {
        expectedFilter: {
          month: "2099-13",
          q: "SYNTHETIC_PASSENGER_NAME 0900000000",
        },
        auditFilter: { month: "2099-13" },
        reasonCode: "AGENCY_QUERY_PARAMETER_UNSUPPORTED",
      },
      {
        expectedFilter: { month: "2099-13" },
        auditFilter: { month: "2099-13" },
        reasonCode: "AGENCY_QUERY_INVALID",
      },
    ]) {
      const m = structuredClone(buildPositiveMatrix());
      m.operations[5]!.expectedFilter = errCase.expectedFilter;
      m.operations[5]!.expectedReasonCode = errCase.reasonCode;
      m.auditEvidence.records[5]!.reasonCode = errCase.reasonCode;
      m.auditEvidence.records[5]!.filter = errCase.auditFilter;
      const rc = buildExporterExportReceipt({
        agencyId: j0.agencyId,
        jobId: j0.jobId,
        scope: m.operations[6]!.expectedFilter,
        operations: [
          m.operations[4]!,
          m.operations[5]!,
          m.operations[6]!,
          m.operations[8]!,
          m.operations[10]!,
        ],
      });
      expect(JSON.stringify(rc)).not.toContain("SYNTHETIC_PASSENGER_NAME");
      expect(JSON.stringify(rc)).not.toContain("0900000000");
      expect(JSON.stringify(rc)).not.toContain('"q"');
      m.operations[5] = (rc.operations as SyntheticOperation[])[1]!;
      expect(runBoth(m).direct).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
      expect(runBoth(m).admin).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }

    // Success operations still reject forbidden filter keys
    const base = buildPositiveMatrix();
    for (const forbidden of [
      { q: null },
      { legalHold: null },
      { q: "not-allowed" },
    ]) {
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: base.operations[6]!.expectedFilter,
          operations: [
            base.operations[4]!,
            { ...base.operations[6]!, expectedFilter: forbidden },
            base.operations[8]!,
            base.operations[10]!,
          ],
        }),
      ).toThrow("invalid-operation-expected-filter");
    }
  });

  it("Round-10 Finding 2: preserves explicit per-operation SHAs and missing expectedFilter through receipt projection while keeping same-SHA, empty scope, and unbound SHA passing", () => {
    const runViaReceipt = (
      mutate: (m: ReturnType<typeof buildPositiveMatrix>) => void,
      receiptScope?: Record<string, unknown>,
    ) => {
      const m = structuredClone(buildPositiveMatrix());
      mutate(m);
      const j0 = m.persistenceEvidence.jobs[0]!;
      const rc = buildExporterExportReceipt({
        agencyId: j0.agencyId,
        jobId: j0.jobId,
        scope: receiptScope ?? m.operations[6]!.expectedFilter ?? {},
        operations: [
          m.operations[4]!,
          m.operations[6]!,
          m.operations[8]!,
          m.operations[10]!,
        ],
      });
      const rcOps = rc.operations as SyntheticOperation[];
      m.operations[4] = rcOps[0]!;
      m.operations[6] = rcOps[1]!;
      m.operations[8] = rcOps[2]!;
      m.operations[10] = rcOps[3]!;
      const direct = evaluateAgencyAccessAuditEvidence(m);
      const tmpDir = mkdtempSync(join(tmpdir(), "r10-f2-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: m.auditEvidence,
            persistenceEvidence: m.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          {
            window: m.window,
            roleBindings: m.roleBindings,
            operations: m.operations,
          },
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const badRuntime = runViaReceipt((m) => {
      m.operations[6]!.runtimeSha = OTHER_SHA;
    });
    expect(badRuntime.direct).toMatchObject({
      status: "fail",
      reason: "operation-runtime-sha-mismatch",
    });
    expect(badRuntime.admin).toMatchObject({
      status: "fail",
      reason: "operation-runtime-sha-mismatch",
    });

    const badDef = runViaReceipt((m) => {
      m.operations[6]!.definitionSha = OTHER_SHA;
    });
    expect(badDef.direct).toMatchObject({
      status: "fail",
      reason: "operation-definition-sha-mismatch",
    });
    expect(badDef.admin).toMatchObject({
      status: "fail",
      reason: "operation-definition-sha-mismatch",
    });

    const missingFilter = runViaReceipt((m) => {
      delete m.operations[6]!.expectedFilter;
      m.auditEvidence.records[6]!.filter = {};
    }, SCOPE);
    expect(missingFilter.direct).toMatchObject({
      status: "fail",
      reason: "operation-expected-filter-missing",
    });
    expect(missingFilter.admin).toMatchObject({
      status: "fail",
      reason: "operation-expected-filter-missing",
    });

    const base = buildPositiveMatrix();
    expect(() =>
      buildExporterExportReceipt({
        agencyId: AGENCY_ID,
        jobId: "JOB-synth-1",
        scope: SCOPE,
        operations: [{ ...base.operations[6]!, runtimeSha: "not-a-sha" }],
      }),
    ).toThrow("invalid-operation-runtime-sha");
    expect(() =>
      buildExporterExportReceipt({
        agencyId: AGENCY_ID,
        jobId: "JOB-synth-1",
        scope: SCOPE,
        operations: [{ ...base.operations[6]!, definitionSha: "not-a-sha" }],
      }),
    ).toThrow("invalid-operation-definition-sha");

    const sameSha = runViaReceipt((m) => {
      m.operations[6]!.runtimeSha = RUNTIME_SHA;
      m.operations[6]!.definitionSha = DEF_SHA;
    });
    expect(sameSha.direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
    expect(sameSha.admin).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    const legalEmptyScope = runViaReceipt((m) => {
      m.operations[4]!.expectedFilter = {};
      m.operations[6]!.expectedFilter = {};
      m.auditEvidence.records[4]!.filter = {};
      m.auditEvidence.records[6]!.filter = {};
      m.persistenceEvidence.jobs[0]!.filters = {};
    }, {});
    expect(legalEmptyScope.direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
    expect(legalEmptyScope.admin).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-10 Finding 3: enforces persistence collectedAt upper bound when job is present without createdAt and checks complete readback for missing created job even without viewer refusal", () => {
    const runBoth = (m: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(m);
      const tmpDir = mkdtempSync(join(tmpdir(), "r10-f3-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: m.auditEvidence,
            persistenceEvidence: m.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          {
            window: m.window,
            roleBindings: m.roleBindings,
            operations: m.operations,
          },
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    // 3a: collectedAt at 04:00:45 with job present (no createdAt/updatedAt) fails
    const collectedBeforeNonReplay = structuredClone(buildPositiveMatrix());
    collectedBeforeNonReplay.persistenceEvidence.queryScope.complete = true;
    collectedBeforeNonReplay.persistenceEvidence.collectedAt =
      "2026-11-20T04:00:45.000Z";
    const f3a = runBoth(collectedBeforeNonReplay);
    expect(f3a.direct).toMatchObject({
      status: "fail",
      reason: "persistence-collected-at-before-job",
      viewerNoJobCreatedPersistence: {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
      },
    });
    expect(f3a.admin).toMatchObject({
      status: "fail",
      reason: "persistence-collected-at-before-job",
    });

    // Preserves pre-create empty readback and earlier true replay with job present
    const preCreateEmpty = structuredClone(buildPositiveMatrix());
    preCreateEmpty.persistenceEvidence.queryScope.complete = true;
    preCreateEmpty.persistenceEvidence.collectedAt = "2026-11-20T04:00:54.000Z";
    preCreateEmpty.persistenceEvidence.jobs = [];
    expect(runBoth(preCreateEmpty).direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    const trueReplayEarlyCollected = structuredClone(collectedBeforeNonReplay);
    trueReplayEarlyCollected.operations[6]!.idempotentReplay = true;
    expect(runBoth(trueReplayEarlyCollected).direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    // 3b: complete all-agency-actors readback missing created job fails even when viewer create / all viewer ops are omitted
    const missingNoViewerCreate = structuredClone(buildPositiveMatrix());
    missingNoViewerCreate.persistenceEvidence.queryScope.complete = true;
    missingNoViewerCreate.persistenceEvidence.jobs = [];
    missingNoViewerCreate.operations.splice(1, 1);
    missingNoViewerCreate.auditEvidence.records.splice(1, 1);
    const f3bNoCreate = runBoth(missingNoViewerCreate);
    expect(f3bNoCreate.direct).toMatchObject({
      status: "fail",
      reason: "persistence-readback-missing-created-export-job",
      viewerNoJobCreatedPersistence: {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
      },
    });
    expect(f3bNoCreate.admin).toMatchObject({
      status: "fail",
      reason: "persistence-readback-missing-created-export-job",
    });

    const missingNoViewerOps = structuredClone(buildPositiveMatrix());
    missingNoViewerOps.persistenceEvidence.queryScope.complete = true;
    missingNoViewerOps.persistenceEvidence.jobs = [];
    missingNoViewerOps.operations.splice(0, 4);
    missingNoViewerOps.auditEvidence.records.splice(0, 4);
    const f3bNoViewer = runBoth(missingNoViewerOps);
    expect(f3bNoViewer.direct).toMatchObject({
      status: "fail",
      reason: "persistence-readback-missing-created-export-job",
    });
    expect(f3bNoViewer.admin).toMatchObject({
      status: "fail",
      reason: "persistence-readback-missing-created-export-job",
    });

    // Preserves exporter-only without persistenceEvidence and viewer-only zero-job readbacks
    const exporterOnlyNoPersistence = structuredClone(missingNoViewerOps);
    (exporterOnlyNoPersistence as Record<string, unknown>).persistenceEvidence =
      null;
    expect(runBoth(exporterOnlyNoPersistence).direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 8,
      persistenceStatus: "not-applicable",
    });

    const exporterOnlyViewerScopedZero = structuredClone(missingNoViewerOps);
    delete exporterOnlyViewerScopedZero.persistenceEvidence.queryScope
      .actorScope;
    exporterOnlyViewerScopedZero.persistenceEvidence.queryScope.requestedByActorId =
      VIEWER_BINDING.principalId;
    expect(runBoth(exporterOnlyViewerScopedZero).direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 8,
      persistenceStatus: "not-applicable",
    });

    const fullViewerScopedZero = structuredClone(buildPositiveMatrix());
    fullViewerScopedZero.persistenceEvidence.queryScope.complete = true;
    delete fullViewerScopedZero.persistenceEvidence.queryScope.actorScope;
    fullViewerScopedZero.persistenceEvidence.queryScope.requestedByActorId =
      VIEWER_BINDING.principalId;
    fullViewerScopedZero.persistenceEvidence.jobs = [];
    expect(runBoth(fullViewerScopedZero).direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
      persistenceStatus: "verified",
    });
  });

  it("Round-10 Finding 4: rejects expired persistence job contradicted by subsequent status 200, download 200, or CONTENT_MISMATCH while preserving unrelated expired jobs, pre-download queued/running, and completed jobs", () => {
    const runBoth = (m: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(m);
      const tmpDir = mkdtempSync(join(tmpdir(), "r10-f4-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: m.auditEvidence,
            persistenceEvidence: m.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          {
            window: m.window,
            roleBindings: m.roleBindings,
            operations: m.operations,
          },
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const expiredBeforeDownload = structuredClone(buildPositiveMatrix());
    expiredBeforeDownload.persistenceEvidence.jobs[0] = {
      ...expiredBeforeDownload.persistenceEvidence.jobs[0]!,
      status: "expired",
      createdAt: "2026-11-20T04:01:19.000Z",
      updatedAt: "2026-11-20T04:01:21.000Z",
    };
    expiredBeforeDownload.persistenceEvidence.collectedAt =
      "2026-11-20T04:01:25.000Z";
    const f4Res = runBoth(expiredBeforeDownload);
    expect(f4Res.direct).toMatchObject({
      status: "fail",
      reason: "persistence-job-status-contradicts-download",
      viewerNoJobCreatedPersistence: {
        status: "fail",
        authoritativeNoJobCreatedVerified: false,
      },
    });
    expect(f4Res.admin).toMatchObject({
      status: "fail",
      reason: "persistence-job-status-contradicts-download",
    });

    const expiredNoUpdatedAt = structuredClone(expiredBeforeDownload);
    delete expiredNoUpdatedAt.persistenceEvidence.jobs[0]!.updatedAt;
    expect(runBoth(expiredNoUpdatedAt).direct).toMatchObject({
      status: "fail",
      reason: "persistence-job-status-contradicts-download",
    });

    // Expired job followed by 409 CONTROLLED_DOWNLOAD_CONTENT_MISMATCH
    const expiredContentMismatch = structuredClone(buildPositiveMatrix());
    expiredContentMismatch.operations[11] = {
      ...expiredContentMismatch.operations[11]!,
      operationKey: "exporter:export_download_error",
      expectedReasonCode: "CONTROLLED_DOWNLOAD_CONTENT_MISMATCH",
      expectedOutcome: "error",
      denialLayer: null,
      httpStatus: 409,
      expectedResourceId: "JOB-expired-other",
      observedAt: "2026-11-20T04:01:55.000Z",
    };
    expiredContentMismatch.auditEvidence.records[11] = {
      ...expiredContentMismatch.auditEvidence.records[11]!,
      outcome: "error",
      reasonCode: "CONTROLLED_DOWNLOAD_CONTENT_MISMATCH",
      resourceId: "JOB-expired-other",
      occurredAt: "2026-11-20T04:01:54.800Z",
    };
    expiredContentMismatch.persistenceEvidence.jobs.push({
      jobId: "JOB-expired-other",
      agencyId: AGENCY_ID,
      requestedByActorId: EXPORTER_BINDING.principalId,
      status: "expired",
      createdAt: "2026-11-20T04:01:19.000Z",
      updatedAt: "2026-11-20T04:01:21.000Z",
    });
    expect(runBoth(expiredContentMismatch).direct).toMatchObject({
      status: "fail",
      reason: "persistence-job-status-contradicts-download",
    });

    // Expired job followed by export_status 200 (even without download)
    const expiredBeforeStatus = structuredClone(expiredBeforeDownload);
    expiredBeforeStatus.operations.splice(10, 1);
    expiredBeforeStatus.auditEvidence.records.splice(10, 1);
    expect(runBoth(expiredBeforeStatus).direct).toMatchObject({
      status: "fail",
      reason: "persistence-job-expired-before-status",
    });

    // Positive regressions: unrelated expired job, pre-download queued/running, normal completed, expired after download
    const unrelatedExpired = structuredClone(buildPositiveMatrix());
    unrelatedExpired.persistenceEvidence.jobs.push({
      jobId: "JOB-unrelated-expired",
      agencyId: AGENCY_ID,
      requestedByActorId: EXPORTER_BINDING.principalId,
      status: "expired",
      createdAt: "2026-11-20T04:00:05.000Z",
      updatedAt: "2026-11-20T04:00:10.000Z",
    });
    expect(runBoth(unrelatedExpired).direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    const preDownloadRunning = structuredClone(buildPositiveMatrix());
    preDownloadRunning.persistenceEvidence.collectedAt =
      "2026-11-20T04:01:25.000Z";
    preDownloadRunning.persistenceEvidence.jobs[0] = {
      ...preDownloadRunning.persistenceEvidence.jobs[0]!,
      status: "running",
      createdAt: "2026-11-20T04:01:20.000Z",
      updatedAt: "2026-11-20T04:01:24.000Z",
    };
    expect(runBoth(preDownloadRunning).direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    const expiredAfterDownload = structuredClone(buildPositiveMatrix());
    expiredAfterDownload.persistenceEvidence.jobs[0] = {
      ...expiredAfterDownload.persistenceEvidence.jobs[0]!,
      status: "expired",
      createdAt: "2026-11-20T04:01:19.000Z",
      updatedAt: "2026-11-20T04:03:00.000Z",
    };
    expect(runBoth(expiredAfterDownload).direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-11 Finding 1: rejects unformatted/sensitive error filter values (phone and non-phone) before receipt output and in direct/admin evaluation while preserving formatted invalid month, exact IDs, legalHold, and zero-echo q", () => {
    const runBoth = (bundle: ReturnType<typeof buildPositiveMatrix>) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "r11-f1-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: bundle.auditEvidence,
            persistenceEvidence: bundle.persistenceEvidence,
          }),
        );
        const cfg = {
          runtimeSha: bundle.expectedRuntimeSha,
          definitionSha: bundle.expectedDefinitionSha,
          fixture: { agencyId: bundle.expectedAgencyId },
        };
        const env = { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath };
        return {
          direct: evaluateAgencyAccessAuditEvidence(bundle),
          admin: evaluatePlatformAdminAuditCheck(cfg, bundle, env),
        };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const phoneMarker = "SYNTHETIC_PASSENGER_NAME 0900000000";
    expect(
      findSensitiveReceiptLeaks({ expectedFilter: { month: phoneMarker } }),
    ).toEqual([{ path: "expectedFilter.month", kind: "phone-pattern" }]);

    for (const badCase of [
      {
        filter: { month: phoneMarker },
        reasonCode: "AGENCY_QUERY_INVALID",
        expectedErr: "sensitive-field-detected-in-receipt",
      },
      {
        filter: { legalHold: phoneMarker },
        reasonCode: "AGENCY_QUERY_PARAMETER_UNSUPPORTED",
        expectedErr: "sensitive-field-detected-in-receipt",
      },
      {
        filter: { month: "SYNTHETIC_PASSENGER_NAME" },
        reasonCode: "AGENCY_QUERY_INVALID",
        expectedErr: "invalid-operation-expected-filter",
      },
      {
        filter: { legalHold: "SYNTHETIC_PASSENGER_NAME" },
        reasonCode: "AGENCY_QUERY_PARAMETER_UNSUPPORTED",
        expectedErr: "invalid-operation-expected-filter",
      },
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      const j0 = d.persistenceEvidence.jobs[0]!;
      d.operations[5]!.expectedFilter = badCase.filter;
      d.operations[5]!.expectedReasonCode = badCase.reasonCode;
      d.auditEvidence.records[5]!.reasonCode = badCase.reasonCode;
      d.auditEvidence.records[5]!.filter = badCase.filter;

      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: d.operations[6]!.expectedFilter,
          operations: [
            d.operations[4]!,
            d.operations[5]!,
            d.operations[6]!,
            d.operations[8]!,
            d.operations[10]!,
          ],
        }),
      ).toThrow(badCase.expectedErr);

      const { direct, admin } = runBoth(d);
      expect(direct).toMatchObject({
        status: "fail",
        reason: badCase.expectedErr,
      });
      expect(admin).toMatchObject({
        status: "fail",
        reason: badCase.expectedErr,
      });
      expect(JSON.stringify(direct)).not.toContain("SYNTHETIC_PASSENGER_NAME");
      expect(JSON.stringify(direct)).not.toContain("0900000000");
      expect(JSON.stringify(admin)).not.toContain("SYNTHETIC_PASSENGER_NAME");
      expect(JSON.stringify(admin)).not.toContain("0900000000");
    }

    // Preserves formatted invalid month, exact IDs, legalHold, and zero-echo q
    for (const okCase of [
      {
        expectedFilter: { month: "2099-13" },
        auditFilter: { month: "2099-13" },
        reasonCode: "AGENCY_QUERY_INVALID",
      },
      {
        expectedFilter: {
          month: "2099-13",
          recordId: "mtr_synth_01",
          orderId: "order_synth_01",
          tripId: "trip_synth_01",
          plateNo: "ABC-1234",
        },
        auditFilter: {
          month: "2099-13",
          recordId: "mtr_synth_01",
          orderId: "order_synth_01",
          tripId: "trip_synth_01",
          plateNo: "ABC-1234",
        },
        reasonCode: "AGENCY_QUERY_INVALID",
      },
      {
        expectedFilter: { legalHold: "active" },
        auditFilter: { legalHold: "active" },
        reasonCode: "AGENCY_QUERY_PARAMETER_UNSUPPORTED",
      },
      {
        expectedFilter: { legalHold: null },
        auditFilter: { legalHold: null },
        reasonCode: "AGENCY_QUERY_PARAMETER_UNSUPPORTED",
      },
      {
        expectedFilter: { q: phoneMarker },
        auditFilter: {},
        reasonCode: "AGENCY_QUERY_PARAMETER_UNSUPPORTED",
      },
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      const j0 = d.persistenceEvidence.jobs[0]!;
      d.operations[5]!.expectedFilter = okCase.expectedFilter;
      d.operations[5]!.expectedReasonCode = okCase.reasonCode;
      d.auditEvidence.records[5]!.reasonCode = okCase.reasonCode;
      d.auditEvidence.records[5]!.filter = okCase.auditFilter;
      const rc = buildExporterExportReceipt({
        agencyId: j0.agencyId,
        jobId: j0.jobId,
        scope: d.operations[6]!.expectedFilter,
        operations: [
          d.operations[4]!,
          d.operations[5]!,
          d.operations[6]!,
          d.operations[8]!,
          d.operations[10]!,
        ],
      });
      const rcJson = JSON.stringify(rc);
      expect(rcJson).not.toContain("SYNTHETIC_PASSENGER_NAME");
      expect(rcJson).not.toContain("0900000000");
      expect(rcJson).not.toContain('"q"');
      expect(findSensitiveReceiptLeaks(rc)).toEqual([]);
      d.operations[5] = (rc.operations as SyntheticOperation[])[1]!;
      const { direct, admin } = runBoth(d);
      expect(direct).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
      expect(admin).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }
  });

  it("Round-11 Finding 2: enforces AGENCY_QUERY_PARAMETER_UNSUPPORTED whenever forbidden export keys (q or legalHold, including null) appear alongside invalid month before stripping q", () => {
    const runBoth = (bundle: ReturnType<typeof buildPositiveMatrix>) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "r11-f2-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: bundle.auditEvidence,
            persistenceEvidence: bundle.persistenceEvidence,
          }),
        );
        const cfg = {
          runtimeSha: bundle.expectedRuntimeSha,
          definitionSha: bundle.expectedDefinitionSha,
          fixture: { agencyId: bundle.expectedAgencyId },
        };
        const env = { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath };
        return {
          direct: evaluateAgencyAccessAuditEvidence(bundle),
          admin: evaluatePlatformAdminAuditCheck(cfg, bundle, env),
        };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    for (const mismatched of [
      {
        expectedFilter: {
          month: "2099-13",
          q: "SYNTHETIC_PASSENGER_NAME 0900000000",
        },
        auditFilter: { month: "2099-13" },
        expectedReceiptErr: "sensitive-field-detected-in-receipt",
        expectedDirectErr: "sensitive-field-detected-in-receipt",
      },
      {
        expectedFilter: { month: "2099-13", q: "synth" },
        auditFilter: { month: "2099-13" },
        expectedReceiptErr: "operation-filter-reason-code-mismatch",
        expectedDirectErr: "operation-filter-reason-code-mismatch",
      },
      {
        expectedFilter: { month: "2099-13", q: null },
        auditFilter: { month: "2099-13" },
        expectedReceiptErr: "operation-filter-reason-code-mismatch",
        expectedDirectErr: "operation-filter-reason-code-mismatch",
      },
      {
        expectedFilter: { month: "2099-13", legalHold: null },
        auditFilter: { month: "2099-13", legalHold: null },
        expectedReceiptErr: "operation-filter-reason-code-mismatch",
        expectedDirectErr: "operation-filter-reason-code-mismatch",
      },
      {
        expectedFilter: { month: "2099-13", legalHold: "active" },
        auditFilter: { month: "2099-13", legalHold: "active" },
        expectedReceiptErr: "operation-filter-reason-code-mismatch",
        expectedDirectErr: "operation-filter-reason-code-mismatch",
      },
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      const j0 = d.persistenceEvidence.jobs[0]!;
      d.operations[5]!.expectedFilter = mismatched.expectedFilter;
      d.operations[5]!.expectedReasonCode = "AGENCY_QUERY_INVALID";
      d.auditEvidence.records[5]!.reasonCode = "AGENCY_QUERY_INVALID";
      d.auditEvidence.records[5]!.filter = mismatched.auditFilter;

      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: d.operations[6]!.expectedFilter,
          operations: [
            d.operations[4]!,
            d.operations[5]!,
            d.operations[6]!,
            d.operations[8]!,
            d.operations[10]!,
          ],
        }),
      ).toThrow(mismatched.expectedReceiptErr);

      const { direct, admin } = runBoth(d);
      expect(direct).toMatchObject({
        status: "fail",
        reason: mismatched.expectedDirectErr,
      });
      expect(admin).toMatchObject({
        status: "fail",
        reason: mismatched.expectedDirectErr,
      });
      expect(JSON.stringify(direct)).not.toContain("SYNTHETIC_PASSENGER_NAME");
      expect(JSON.stringify(direct)).not.toContain("0900000000");
      expect(JSON.stringify(admin)).not.toContain("SYNTHETIC_PASSENGER_NAME");
      expect(JSON.stringify(admin)).not.toContain("0900000000");
    }

    // Preserves valid { month: "2099-13" } + AGENCY_QUERY_INVALID and forbidden keys + AGENCY_QUERY_PARAMETER_UNSUPPORTED
    for (const validCase of [
      {
        expectedFilter: { month: "2099-13" },
        auditFilter: { month: "2099-13" },
        reasonCode: "AGENCY_QUERY_INVALID",
      },
      {
        expectedFilter: {
          month: "2099-13",
          q: "SYNTHETIC_PASSENGER_NAME 0900000000",
        },
        auditFilter: { month: "2099-13" },
        reasonCode: "AGENCY_QUERY_PARAMETER_UNSUPPORTED",
      },
      {
        expectedFilter: { legalHold: null },
        auditFilter: { legalHold: null },
        reasonCode: "AGENCY_QUERY_PARAMETER_UNSUPPORTED",
      },
      {
        expectedFilter: { legalHold: "active" },
        auditFilter: { legalHold: "active" },
        reasonCode: "AGENCY_QUERY_PARAMETER_UNSUPPORTED",
      },
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      const j0 = d.persistenceEvidence.jobs[0]!;
      d.operations[5]!.expectedFilter = validCase.expectedFilter;
      d.operations[5]!.expectedReasonCode = validCase.reasonCode;
      d.auditEvidence.records[5]!.reasonCode = validCase.reasonCode;
      d.auditEvidence.records[5]!.filter = validCase.auditFilter;
      const rc = buildExporterExportReceipt({
        agencyId: j0.agencyId,
        jobId: j0.jobId,
        scope: d.operations[6]!.expectedFilter,
        operations: [
          d.operations[4]!,
          d.operations[5]!,
          d.operations[6]!,
          d.operations[8]!,
          d.operations[10]!,
        ],
      });
      expect(JSON.stringify(rc)).not.toContain("SYNTHETIC_PASSENGER_NAME");
      expect(JSON.stringify(rc)).not.toContain("0900000000");
      expect(JSON.stringify(rc)).not.toContain('"q"');
      d.operations[5] = (rc.operations as SyntheticOperation[])[1]!;
      const { direct, admin } = runBoth(d);
      expect(direct).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
      expect(admin).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }
  });

  it("Round-11 Finding 3: uses collectedAt as completion upper bound when updatedAt is omitted against later NOT_READY, and rejects expired persistence jobs mapped to later 201 replay while preserving valid running, pre-completion NOT_READY, completed replay, post-replay expiry, and unrelated expired jobs", () => {
    const runBoth = (bundle: ReturnType<typeof buildPositiveMatrix>) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "r11-f3-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: bundle.auditEvidence,
            persistenceEvidence: bundle.persistenceEvidence,
          }),
        );
        const cfg = {
          runtimeSha: bundle.expectedRuntimeSha,
          definitionSha: bundle.expectedDefinitionSha,
          fixture: { agencyId: bundle.expectedAgencyId },
        };
        const env = { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath };
        return {
          direct: evaluateAgencyAccessAuditEvidence(bundle),
          admin: evaluatePlatformAdminAuditCheck(cfg, bundle, env),
        };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    // 3a: completed without updatedAt collected at 04:01:25 contradicts 04:01:49 NOT_READY
    const completedNoUpdatedAt = structuredClone(buildPositiveMatrix());
    const j3a = completedNoUpdatedAt.persistenceEvidence.jobs[0]!;
    j3a.status = "completed";
    j3a.createdAt = "2026-11-20T04:01:19.000Z";
    delete j3a.updatedAt;
    completedNoUpdatedAt.persistenceEvidence.collectedAt =
      "2026-11-20T04:01:25.000Z";
    completedNoUpdatedAt.persistenceEvidence.queryScope.complete = true;
    completedNoUpdatedAt.operations[11]!.operationKey =
      "exporter:export_download_error";
    delete completedNoUpdatedAt.operations[11]!.denialLayer;
    completedNoUpdatedAt.operations[11]!.httpStatus = 409;
    completedNoUpdatedAt.operations[11]!.expectedOutcome = "error";
    completedNoUpdatedAt.operations[11]!.expectedReasonCode =
      "MULTI_TAXI_EXPORT_NOT_READY";
    completedNoUpdatedAt.operations[11]!.expectedResourceId = j3a.jobId;
    completedNoUpdatedAt.operations[11]!.observedAt =
      "2026-11-20T04:01:49.000Z";
    completedNoUpdatedAt.auditEvidence.records[11]!.outcome = "error";
    completedNoUpdatedAt.auditEvidence.records[11]!.reasonCode =
      "MULTI_TAXI_EXPORT_NOT_READY";
    completedNoUpdatedAt.auditEvidence.records[11]!.resourceId = j3a.jobId;
    completedNoUpdatedAt.auditEvidence.records[11]!.occurredAt =
      "2026-11-20T04:01:49.000Z";
    for (const res of Object.values(runBoth(completedNoUpdatedAt))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "persistence-job-completed-before-not-ready",
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: false,
        },
      });
    }

    // Preserves running at 04:01:25 before 04:01:49 NOT_READY
    const runningBeforeNotReady = structuredClone(completedNoUpdatedAt);
    runningBeforeNotReady.persistenceEvidence.jobs[0]!.status = "running";
    expect(runBoth(runningBeforeNotReady).direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    // Preserves NOT_READY at 04:01:25 when completed without updatedAt was collected later at 04:04:10
    const notReadyBeforeCompletedCollect =
      structuredClone(completedNoUpdatedAt);
    notReadyBeforeCompletedCollect.operations[11]!.observedAt =
      "2026-11-20T04:01:25.000Z";
    notReadyBeforeCompletedCollect.auditEvidence.records[11]!.occurredAt =
      "2026-11-20T04:01:25.000Z";
    notReadyBeforeCompletedCollect.persistenceEvidence.collectedAt =
      "2026-11-20T04:04:10.000Z";
    expect(runBoth(notReadyBeforeCompletedCollect).direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    // 3b: expired persistence job mapped to later 201 replay (with and without updatedAt)
    for (const omitUpdatedAt of [false, true]) {
      const expiredReplay = structuredClone(buildPositiveMatrix());
      const j3b = expiredReplay.persistenceEvidence.jobs[0]!;
      expiredReplay.operations[6]!.idempotentReplay = true;
      delete j3b.requestId;
      j3b.status = "expired";
      j3b.createdAt = "2026-11-20T04:00:01.000Z";
      if (!omitUpdatedAt) {
        j3b.updatedAt = "2026-11-20T04:00:05.000Z";
      }
      expiredReplay.persistenceEvidence.collectedAt =
        "2026-11-20T04:00:52.000Z";
      expiredReplay.operations.splice(8, 4);
      expiredReplay.auditEvidence.records.splice(8, 4);
      for (const res of Object.values(runBoth(expiredReplay))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "persistence-job-expired-before-create",
          viewerNoJobCreatedPersistence: {
            authoritativeNoJobCreatedVerified: false,
          },
        });
      }
    }

    // Preserves completed old job replay, job expiring after replay, and unrelated expired colleague job
    const completedOldReplay = structuredClone(buildPositiveMatrix());
    completedOldReplay.operations[6]!.idempotentReplay = true;
    delete completedOldReplay.persistenceEvidence.jobs[0]!.requestId;
    completedOldReplay.persistenceEvidence.jobs[0]!.status = "completed";
    completedOldReplay.persistenceEvidence.jobs[0]!.createdAt =
      "2026-11-20T04:00:01.000Z";
    completedOldReplay.persistenceEvidence.jobs[0]!.updatedAt =
      "2026-11-20T04:00:05.000Z";
    completedOldReplay.operations.splice(8, 4);
    completedOldReplay.auditEvidence.records.splice(8, 4);
    expect(runBoth(completedOldReplay).direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 8,
    });

    const expiredAfterReplay = structuredClone(completedOldReplay);
    expiredAfterReplay.persistenceEvidence.jobs[0]!.status = "expired";
    expiredAfterReplay.persistenceEvidence.jobs[0]!.updatedAt =
      "2026-11-20T04:02:00.000Z";
    expiredAfterReplay.persistenceEvidence.jobs.push({
      jobId: "JOB-colleague-expired",
      agencyId: AGENCY_ID,
      requestedByActorId: "principal-colleague",
      status: "expired",
      createdAt: "2026-11-20T04:00:01.000Z",
      updatedAt: "2026-11-20T04:00:05.000Z",
    });
    expect(runBoth(expiredAfterReplay).direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 8,
    });
  });

  it("Round-11 Finding 4: distinguishes REPORT_JOB_NOT_FOUND (missing row) from MULTI_TAXI_EXPORT_JOB_NOT_FOUND (cross-ownership) across status and download while preserving missing jobs, later jobs, cross-ownership 404, and 503", () => {
    const runBoth = (bundle: ReturnType<typeof buildPositiveMatrix>) => {
      const tmpDir = mkdtempSync(join(tmpdir(), "r11-f4-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: bundle.auditEvidence,
            persistenceEvidence: bundle.persistenceEvidence,
          }),
        );
        const cfg = {
          runtimeSha: bundle.expectedRuntimeSha,
          definitionSha: bundle.expectedDefinitionSha,
          fixture: { agencyId: bundle.expectedAgencyId },
        };
        const env = { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath };
        return {
          direct: evaluateAgencyAccessAuditEvidence(bundle),
          admin: evaluatePlatformAdminAuditCheck(cfg, bundle, env),
        };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    for (const i of [9, 11] as const) {
      for (const omitCreatedAt of [false, true]) {
        const d = structuredClone(buildPositiveMatrix());
        const j0 = d.persistenceEvidence.jobs[0]!;
        d.persistenceEvidence.queryScope.complete = true;
        d.persistenceEvidence.collectedAt = "2026-11-20T04:01:23.000Z";
        d.persistenceEvidence.jobs.push({
          jobId: d.operations[i]!.expectedResourceId!,
          agencyId: j0.agencyId,
          jobType: "multi_taxi_trip_records",
          requestedByActorId: "principal-colleague",
          ...(omitCreatedAt ? {} : { createdAt: "2026-11-20T04:00:50.000Z" }),
          status: "running",
        });
        d.operations[i]!.expectedReasonCode = "REPORT_JOB_NOT_FOUND";
        d.auditEvidence.records[i]!.reasonCode = "REPORT_JOB_NOT_FOUND";

        for (const res of Object.values(runBoth(d))) {
          expect(res).toMatchObject({
            status: "fail",
            reason: "persistence-report-job-not-found-contradiction",
            viewerNoJobCreatedPersistence: {
              authoritativeNoJobCreatedVerified: false,
            },
          });
        }
      }

      // Cross-ownership MULTI_TAXI_EXPORT_JOB_NOT_FOUND for the same colleague job passes
      const crossOwnerValid = structuredClone(buildPositiveMatrix());
      const j0 = crossOwnerValid.persistenceEvidence.jobs[0]!;
      crossOwnerValid.persistenceEvidence.queryScope.complete = true;
      crossOwnerValid.persistenceEvidence.collectedAt =
        "2026-11-20T04:01:23.000Z";
      crossOwnerValid.persistenceEvidence.jobs.push({
        jobId: crossOwnerValid.operations[i]!.expectedResourceId!,
        agencyId: j0.agencyId,
        jobType: "multi_taxi_trip_records",
        requestedByActorId: "principal-colleague",
        createdAt: "2026-11-20T04:00:50.000Z",
        status: "running",
      });
      expect(runBoth(crossOwnerValid).direct).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });

      // Colleague job created after REPORT_JOB_NOT_FOUND is preserved
      const createdAfterNotFound = structuredClone(crossOwnerValid);
      createdAfterNotFound.persistenceEvidence.jobs[1]!.createdAt =
        "2026-11-20T04:03:00.000Z";
      createdAfterNotFound.persistenceEvidence.collectedAt =
        "2026-11-20T04:04:10.000Z";
      createdAfterNotFound.operations[i]!.expectedReasonCode =
        "REPORT_JOB_NOT_FOUND";
      createdAfterNotFound.auditEvidence.records[i]!.reasonCode =
        "REPORT_JOB_NOT_FOUND";
      expect(runBoth(createdAfterNotFound).direct).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }

    // Genuine missing job with REPORT_JOB_NOT_FOUND and 503 REPORT_READ_FAILED are preserved
    const genuineMissing = structuredClone(buildPositiveMatrix());
    genuineMissing.operations[9]!.expectedReasonCode = "REPORT_JOB_NOT_FOUND";
    genuineMissing.auditEvidence.records[9]!.reasonCode =
      "REPORT_JOB_NOT_FOUND";
    expect(runBoth(genuineMissing).direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });

    const readFailed503 = structuredClone(buildPositiveMatrix());
    readFailed503.operations[11]!.operationKey =
      "exporter:export_download_error";
    delete readFailed503.operations[11]!.denialLayer;
    readFailed503.operations[11]!.httpStatus = 503;
    readFailed503.operations[11]!.expectedOutcome = "error";
    readFailed503.operations[11]!.expectedReasonCode = "REPORT_READ_FAILED";
    expect(readFailed503.operations[11]!.expectedReasonCode).toBe(
      "REPORT_READ_FAILED",
    );
    readFailed503.auditEvidence.records[11]!.outcome = "error";
    readFailed503.auditEvidence.records[11]!.reasonCode = "REPORT_READ_FAILED";
    expect(runBoth(readFailed503).direct).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-12 Finding 1A: rejects country-code and separator phone formats across success and error exact filters, receipts, and save() while preserving valid exact filters and 64-char truncation", () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r12-f1a-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const phoneSamples = [
      "SYNTHETIC_PASSENGER_NAME-0900.000.000",
      "SYNTHETIC_PASSENGER_NAME +886-900-000-000",
      "+886900000000",
      "886-900-000-000",
      "0900_000_000",
      "(0900) 000-000",
      "02-2345-6789",
    ];
    for (const marker of phoneSamples) {
      expect(
        findSensitiveReceiptLeaks({ expectedFilter: { orderId: marker } }),
      ).toEqual([{ path: "expectedFilter.orderId", kind: "phone-pattern" }]);

      // Error operation exact filter
      const errMatrix = structuredClone(buildPositiveMatrix());
      const j0 = errMatrix.persistenceEvidence.jobs[0]!;
      errMatrix.operations[5]!.expectedFilter = {
        month: "2099-13",
        orderId: marker,
      };
      errMatrix.auditEvidence.records[5]!.filter = {
        month: "2099-13",
        orderId: marker,
      };
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: errMatrix.operations[6]!.expectedFilter,
          operations: [
            errMatrix.operations[4]!,
            errMatrix.operations[5]!,
            errMatrix.operations[6]!,
            errMatrix.operations[8]!,
            errMatrix.operations[10]!,
          ],
        }),
      ).toThrow("sensitive-field-detected-in-receipt");

      const originalCwd = process.cwd();
      const saveTmp = mkdtempSync(join(tmpdir(), "r12-save-"));
      try {
        process.chdir(saveTmp);
        expect(() =>
          saveTripRecordReceipt("trip-record", {
            checks: [{ expectedFilter: { orderId: marker } }],
          }),
        ).toThrow("sensitive-field-detected-in-receipt");
      } finally {
        process.chdir(originalCwd);
        rmSync(saveTmp, { recursive: true, force: true });
      }

      for (const res of Object.values(runBoth(errMatrix))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "sensitive-field-detected-in-receipt",
        });
        expect(JSON.stringify(res)).not.toContain(marker);
      }

      // Success operation exact filter
      const okMatrix = structuredClone(buildPositiveMatrix());
      okMatrix.operations[4]!.expectedFilter = { orderId: marker };
      okMatrix.auditEvidence.records[4]!.filter = { orderId: marker };
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: okMatrix.operations[6]!.expectedFilter,
          operations: [
            okMatrix.operations[4]!,
            okMatrix.operations[5]!,
            okMatrix.operations[6]!,
            okMatrix.operations[8]!,
            okMatrix.operations[10]!,
          ],
        }),
      ).toThrow("sensitive-field-detected-in-receipt");
      for (const res of Object.values(runBoth(okMatrix))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "sensitive-field-detected-in-receipt",
        });
        expect(JSON.stringify(res)).not.toContain(marker);
      }
    }

    // Preserves legitimate exact values and 64-char truncation
    const valid64 = structuredClone(buildPositiveMatrix());
    const fullScope64 = { recordId: `${"x".repeat(63)} end` };
    valid64.operations[4]!.expectedFilter = fullScope64;
    valid64.operations[6]!.expectedFilter = fullScope64;
    valid64.auditEvidence.records[4]!.filter = {
      recordId: fullScope64.recordId.slice(0, 64),
    };
    valid64.auditEvidence.records[6]!.filter = {
      recordId: fullScope64.recordId.slice(0, 64),
    };
    valid64.persistenceEvidence.jobs[0]!.filters = fullScope64;
    const j0 = valid64.persistenceEvidence.jobs[0]!;
    const validRc = buildExporterExportReceipt({
      agencyId: j0.agencyId,
      jobId: j0.jobId,
      scope: fullScope64,
      operations: [4, 5, 6, 7, 8, 9, 10, 11].map(
        (idx) => valid64.operations[idx]!,
      ),
    });
    [4, 5, 6, 7, 8, 9, 10, 11].forEach((idx, k) => {
      valid64.operations[idx] = (validRc.operations as SyntheticOperation[])[
        k
      ]!;
    });
    for (const res of Object.values(runBoth(valid64))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }
  });

  it("Round-12 Finding 2: rejects explicit null or trailing-space inner multiTaxiTripExport ownership while preserving consistent metadata and compact projections", () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r12-f2-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const innerAgencyNull = structuredClone(buildPositiveMatrix());
    innerAgencyNull.persistenceEvidence.jobs[0]!.multiTaxiTripExport = {
      agencyId: null,
      requestedByActorId: EXPORTER_BINDING.principalId,
      scope: innerAgencyNull.operations[6]!.expectedFilter,
      recordCount: 1,
    };
    for (const res of Object.values(runBoth(innerAgencyNull))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "persistence-evidence-agency-mismatch",
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: false,
        },
      });
    }

    const innerActorNull = structuredClone(buildPositiveMatrix());
    innerActorNull.persistenceEvidence.jobs[0]!.multiTaxiTripExport = {
      agencyId: AGENCY_ID,
      requestedByActorId: null,
      scope: innerActorNull.operations[6]!.expectedFilter,
      recordCount: 1,
    };
    for (const res of Object.values(runBoth(innerActorNull))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "persistence-job-attribution-conflict",
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: false,
        },
      });
    }

    const innerActorSpace = structuredClone(buildPositiveMatrix());
    innerActorSpace.persistenceEvidence.jobs[0]!.multiTaxiTripExport = {
      agencyId: AGENCY_ID,
      requestedByActorId: `${EXPORTER_BINDING.principalId} `,
      scope: innerActorSpace.operations[6]!.expectedFilter,
      recordCount: 1,
    };
    for (const res of Object.values(runBoth(innerActorSpace))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "persistence-job-attribution-conflict",
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: false,
        },
      });
    }

    const metaNull = structuredClone(buildPositiveMatrix());
    metaNull.persistenceEvidence.jobs[0]!.multiTaxiTripExport =
      null as unknown as Record<string, unknown>;
    for (const res of Object.values(runBoth(metaNull))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "invalid-persistence-job-entry",
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: false,
        },
      });
    }

    // Preserves consistent multiTaxiTripExport and compact projection
    const consistent = structuredClone(buildPositiveMatrix());
    consistent.persistenceEvidence.jobs[0]!.multiTaxiTripExport = {
      agencyId: AGENCY_ID,
      requestedByActorId: EXPORTER_BINDING.principalId,
      scope: consistent.operations[6]!.expectedFilter,
      recordCount: 1,
    };
    for (const res of Object.values(runBoth(consistent))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: true,
        },
      });
    }
    for (const res of Object.values(
      runBoth(structuredClone(buildPositiveMatrix())),
    )) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }
  });

  it("Round-12 Finding 3: enforces reachable agency error codes and query-validation order before and after receipt while preserving forbidden-key priority and valid 409 conflicts", () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r12-f3-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    for (const unreachable of [
      "MULTI_TAXI_EXPORT_MONTH_INVALID",
      "MULTI_TAXI_EXPORT_DATE_INVALID",
      "MULTI_TAXI_EXPORT_DATE_RANGE_INVALID",
      "MULTI_TAXI_EXPORT_QUERY_TOO_LONG",
      "MULTI_TAXI_EXPORT_RECORD_COUNT_INVALID",
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      const j0 = d.persistenceEvidence.jobs[0]!;
      d.operations[5]!.expectedReasonCode = unreachable;
      d.auditEvidence.records[5]!.reasonCode = unreachable;
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: d.operations[6]!.expectedFilter,
          operations: [4, 5, 6, 7, 8, 9, 10, 11].map(
            (idx) => d.operations[idx]!,
          ),
        }),
      ).toThrow("unsupported-operation-reason-code");
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "unsupported-operation-reason-code",
        });
      }
    }

    for (const badFilter of [
      { month: "2099-13" },
      { reservedFrom: "2026-12-10", reservedTo: "2026-11-20" },
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      const j0 = d.persistenceEvidence.jobs[0]!;
      d.operations[7]!.expectedFilter = badFilter;
      d.auditEvidence.records[7]!.filter = badFilter;
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: d.operations[6]!.expectedFilter,
          operations: [4, 5, 6, 7, 8, 9, 10, 11].map(
            (idx) => d.operations[idx]!,
          ),
        }),
      ).toThrow("operation-filter-reason-code-mismatch");
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "operation-filter-reason-code-mismatch",
        });
      }
    }

    // Pure valid exact keys cannot fail with AGENCY_QUERY_INVALID
    const pureValidExact = structuredClone(buildPositiveMatrix());
    pureValidExact.operations[5]!.expectedFilter = {
      recordId: "mtr_synth_01",
      orderId: "order_synth_01",
    };
    pureValidExact.auditEvidence.records[5]!.filter = {
      recordId: "mtr_synth_01",
      orderId: "order_synth_01",
    };
    expect(() =>
      buildExporterExportReceipt({
        agencyId: pureValidExact.persistenceEvidence.jobs[0]!.agencyId,
        jobId: pureValidExact.persistenceEvidence.jobs[0]!.jobId,
        scope: pureValidExact.operations[6]!.expectedFilter,
        operations: [4, 5, 6, 7, 8, 9, 10, 11].map(
          (idx) => pureValidExact.operations[idx]!,
        ),
      }),
    ).toThrow("operation-filter-reason-code-mismatch");
    for (const res of Object.values(runBoth(pureValidExact))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "operation-filter-reason-code-mismatch",
      });
    }

    // Preserves valid exact keys + invalid month 400 and valid scope 409 conflict
    const validExactWithBadMonth = structuredClone(buildPositiveMatrix());
    validExactWithBadMonth.operations[5]!.expectedFilter = {
      month: "2099-13",
      recordId: "mtr_synth_01",
      orderId: "order_synth_01",
    };
    validExactWithBadMonth.auditEvidence.records[5]!.filter = {
      month: "2099-13",
      recordId: "mtr_synth_01",
      orderId: "order_synth_01",
    };
    const j0 = validExactWithBadMonth.persistenceEvidence.jobs[0]!;
    const rc = buildExporterExportReceipt({
      agencyId: j0.agencyId,
      jobId: j0.jobId,
      scope: validExactWithBadMonth.operations[6]!.expectedFilter,
      operations: [4, 5, 6, 7, 8, 9, 10, 11].map(
        (idx) => validExactWithBadMonth.operations[idx]!,
      ),
    });
    [4, 5, 6, 7, 8, 9, 10, 11].forEach((idx, k) => {
      validExactWithBadMonth.operations[idx] = (
        rc.operations as SyntheticOperation[]
      )[k]!;
    });
    for (const res of Object.values(runBoth(validExactWithBadMonth))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }
  });

  it("Round-12 Finding 4: rejects wrong types and auditable filter keys like page before receipt projection while preserving explicit null, empty scope, and unrelated extra-field stripping", () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r12-f4-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    for (const badCase of [
      {
        mutate: (d: ReturnType<typeof buildPositiveMatrix>) => {
          (d.operations[5] as Record<string, unknown>).expectedResourceId = 123;
        },
        err: "invalid-operation-expected-resource-id",
      },
      {
        mutate: (d: ReturnType<typeof buildPositiveMatrix>) => {
          (d.operations[5] as Record<string, unknown>).expectedRowCount = "1";
        },
        err: "invalid-operation-expected-counts",
      },
      {
        mutate: (d: ReturnType<typeof buildPositiveMatrix>) => {
          (d.operations[5] as Record<string, unknown>).expectedTotalCount = "1";
        },
        err: "invalid-operation-expected-counts",
      },
      {
        mutate: (d: ReturnType<typeof buildPositiveMatrix>) => {
          d.operations[4]!.expectedFilter = {
            ...d.operations[4]!.expectedFilter,
            page: 2,
          };
        },
        err: "invalid-operation-expected-filter",
      },
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      badCase.mutate(d);
      const j0 = d.persistenceEvidence.jobs[0]!;
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: d.operations[6]!.expectedFilter,
          operations: [4, 5, 6, 7, 8, 9, 10, 11].map(
            (idx) => d.operations[idx]!,
          ),
        }),
      ).toThrow(badCase.err);
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({ status: "fail", reason: badCase.err });
      }
    }

    // Preserves explicit null, empty scope {}, and stripping unrelated extra fields
    const okExtra = structuredClone(buildPositiveMatrix());
    const j0 = okExtra.persistenceEvidence.jobs[0]!;
    okExtra.operations[4]!.expectedFilter = {
      ...okExtra.operations[4]!.expectedFilter,
      page: null,
      arbitraryExtraField: "SHOULD_NOT_ECHO",
    };
    const rc = buildExporterExportReceipt({
      agencyId: j0.agencyId,
      jobId: j0.jobId,
      scope: {},
      operations: [4, 5, 6, 7, 8, 9, 10, 11].map(
        (idx) => okExtra.operations[idx]!,
      ),
    });
    expect(JSON.stringify(rc)).not.toContain("SHOULD_NOT_ECHO");
    [4, 5, 6, 7, 8, 9, 10, 11].forEach((idx, k) => {
      okExtra.operations[idx] = (rc.operations as SyntheticOperation[])[k]!;
    });
    for (const res of Object.values(runBoth(okExtra))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }
  });

  it("Round-12 Finding 5: rejects per-record audit and per-job persistence version SHA contradictions while preserving same-version and SHA-free native records", () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r12-f5-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    for (const shaCase of [
      {
        mutate: (d: ReturnType<typeof buildPositiveMatrix>) => {
          (
            d.auditEvidence.records[1] as unknown as Record<string, unknown>
          ).runtimeSha = OTHER_SHA;
        },
        reason: "audit-record-runtime-sha-mismatch",
      },
      {
        mutate: (d: ReturnType<typeof buildPositiveMatrix>) => {
          (
            d.auditEvidence.records[1] as unknown as Record<string, unknown>
          ).definitionSha = OTHER_SHA;
        },
        reason: "audit-record-definition-sha-mismatch",
      },
      {
        mutate: (d: ReturnType<typeof buildPositiveMatrix>) => {
          d.persistenceEvidence.jobs[0]!.runtimeSha = OTHER_SHA;
        },
        reason: "persistence-job-runtime-sha-mismatch",
      },
      {
        mutate: (d: ReturnType<typeof buildPositiveMatrix>) => {
          d.persistenceEvidence.jobs[0]!.definitionSha = OTHER_SHA;
        },
        reason: "persistence-job-definition-sha-mismatch",
      },
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      shaCase.mutate(d);
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({ status: "fail", reason: shaCase.reason });
      }
    }

    const sameShas = structuredClone(buildPositiveMatrix());
    const sameRec1 = sameShas.auditEvidence.records[1] as unknown as Record<
      string,
      unknown
    >;
    sameRec1.runtimeSha = RUNTIME_SHA;
    sameRec1.definitionSha = DEF_SHA;
    sameShas.persistenceEvidence.jobs[0]!.runtimeSha = RUNTIME_SHA;
    sameShas.persistenceEvidence.jobs[0]!.definitionSha = DEF_SHA;
    for (const res of Object.values(runBoth(sameShas))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }
  });

  it("Round-13 Finding 1: rejects Taiwan landline formats (concatenated, parenthesized, single/multi-separator) across filters, receipts, validateSingleFixture, exportRecord, and save() while preserving valid IDs and 64-char truncation", async () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r13-f1-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const landlineSamples = [
      "SYNTHETIC_PASSENGER_NAME-02-23456789",
      "03-1234567",
      "0223456789",
      "031234567",
      "(02)23456789",
      "(02) 2345-6789",
      "NAME(02)23456789",
      "(037) 123-456",
      "049-2345678",
      "(0836) 22345",
      "886-2-23456789",
      "00886-3-1234567",
    ];
    for (const marker of landlineSamples) {
      expect(
        findSensitiveReceiptLeaks({ expectedFilter: { orderId: marker } }),
      ).toEqual([{ path: "expectedFilter.orderId", kind: "phone-pattern" }]);

      // Success operation exact filter
      const okMatrix = structuredClone(buildPositiveMatrix());
      const j0 = okMatrix.persistenceEvidence.jobs[0]!;
      okMatrix.operations[4]!.expectedFilter = { orderId: marker };
      okMatrix.auditEvidence.records[4]!.filter = { orderId: marker };
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: okMatrix.operations[6]!.expectedFilter,
          operations: okMatrix.operations.slice(4),
        }),
      ).toThrow("sensitive-field-detected-in-receipt");
      for (const res of Object.values(runBoth(okMatrix))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "sensitive-field-detected-in-receipt",
        });
        expect(JSON.stringify(res)).not.toContain(marker);
      }

      // Error operation exact filter
      const errMatrix = structuredClone(buildPositiveMatrix());
      errMatrix.operations[5]!.expectedFilter = {
        month: "2099-13",
        orderId: marker,
      };
      errMatrix.auditEvidence.records[5]!.filter = {
        month: "2099-13",
        orderId: marker,
      };
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: errMatrix.operations[6]!.expectedFilter,
          operations: errMatrix.operations.slice(4),
        }),
      ).toThrow("sensitive-field-detected-in-receipt");
      for (const res of Object.values(runBoth(errMatrix))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "sensitive-field-detected-in-receipt",
        });
        expect(JSON.stringify(res)).not.toContain(marker);
      }

      const originalCwd = process.cwd();
      const saveTmp = mkdtempSync(join(tmpdir(), "r13-save-"));
      try {
        process.chdir(saveTmp);
        expect(() =>
          saveTripRecordReceipt("trip-record", {
            checks: [{ expectedFilter: { orderId: marker } }],
          }),
        ).toThrow("sensitive-field-detected-in-receipt");
      } finally {
        process.chdir(originalCwd);
        rmSync(saveTmp, { recursive: true, force: true });
      }
    }

    // validateSingleFixture and both viewer/exporter exportRecord reject landline markers
    const probeMarker = "SYNTHETIC_PASSENGER_NAME-02-23456789";
    expect(() =>
      validateSingleFixture({
        agencyId: AGENCY_ID,
        recordId: SCOPE.recordId,
        orderId: probeMarker,
        tripId: SCOPE.tripId,
        serviceDate: "2026-11-19",
      }),
    ).toThrow("sensitive-field-detected-in-receipt");

    const taintedFixture = {
      agencyId: AGENCY_ID,
      recordId: SCOPE.recordId,
      orderId: probeMarker,
      tripId: SCOPE.tripId,
    };
    await expect(
      exportRecord(
        createExportPageStub({ role: "viewer" }),
        "viewer",
        {
          origin: "https://fixture.invalid",
          runtimeSha: RUNTIME_SHA,
          fixture: taintedFixture,
        },
        { record_id: SCOPE.recordId },
        playwrightExpectMock,
      ),
    ).rejects.toThrow("sensitive-field-detected-in-receipt");

    const taintedCsvBytes = Buffer.from(
      "recordId,orderId,tripId,routeSource,collectedFareMinor,paymentStatus,tollMinor,retainUntil\r\n" +
        `${SCOPE.recordId},${probeMarker},${SCOPE.tripId},driver_gps,25000,captured,0,2030-01-01T00:00:00Z\r\n`,
      "utf8",
    );
    const taintedManifestHash = createHash("sha256")
      .update(taintedCsvBytes)
      .digest("hex");
    await expect(
      exportRecord(
        createExportPageStub({
          role: "exporter",
          previewPayload: {
            scope: {
              record_id: SCOPE.recordId,
              order_id: probeMarker,
              trip_id: SCOPE.tripId,
            },
            record_count: 1,
            format: "csv",
            purpose_required: true,
            previewed_at: new Date().toISOString(),
          },
          statusPayloads: [
            {
              job_id: "JOB-synth-1",
              status: "completed",
              scope: {
                record_id: SCOPE.recordId,
                order_id: probeMarker,
                trip_id: SCOPE.tripId,
              },
              purpose:
                "Authorized shared-dev synthetic same-trip R11 acceptance",
              record_count: 1,
              requested_by_actor_id: EXPORTER_BINDING.principalId,
              agency_id: AGENCY_ID,
              download_available: true,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          ],
          csvBytes: taintedCsvBytes,
          manifestHash: taintedManifestHash,
        }),
        "exporter",
        {
          origin: "https://fixture.invalid",
          runtimeSha: RUNTIME_SHA,
          fixture: taintedFixture,
        },
        {
          record_id: SCOPE.recordId,
          order_id: probeMarker,
          trip_id: SCOPE.tripId,
          route: { source: "driver_gps" },
          collected_fare_minor: 25000,
          payment_status: "captured",
          toll_minor: 0,
          retain_until: "2030-01-01T00:00:00Z",
        },
        playwrightExpectMock,
        EXPORTER_BINDING,
      ),
    ).rejects.toThrow("sensitive-field-detected-in-receipt");

    // Preserves legitimate non-phone IDs and 64-char truncation
    for (const safeId of [
      "order_synth_01",
      "mtr_20261119_01",
      "req-2026-04-01-001-01",
      "2026-04-01-00001",
      "ABC-1234",
    ]) {
      expect(
        findSensitiveReceiptLeaks({ expectedFilter: { orderId: safeId } }),
      ).toEqual([]);
    }
    const valid64 = structuredClone(buildPositiveMatrix());
    const fullScope64 = { recordId: `${"x".repeat(63)} end` };
    valid64.operations[4]!.expectedFilter = fullScope64;
    valid64.operations[6]!.expectedFilter = fullScope64;
    valid64.auditEvidence.records[4]!.filter = {
      recordId: fullScope64.recordId.slice(0, 64),
    };
    valid64.auditEvidence.records[6]!.filter = {
      recordId: fullScope64.recordId.slice(0, 64),
    };
    valid64.persistenceEvidence.jobs[0]!.filters = fullScope64;
    const j0 = valid64.persistenceEvidence.jobs[0]!;
    const validRc = buildExporterExportReceipt({
      agencyId: j0.agencyId,
      jobId: j0.jobId,
      scope: fullScope64,
      operations: valid64.operations.slice(4),
    });
    valid64.operations.splice(
      4,
      8,
      ...(validRc.operations as SyntheticOperation[]),
    );
    for (const res of Object.values(runBoth(valid64))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }
  });

  it("Round-13 Finding 2: validates and preserves snake_case runtime_sha/definition_sha in projectReceiptOperation while rejecting dual-key conflicts and preserving native/same-SHA baselines", () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r13-f2-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    // Single-key snake_case wrong SHA is preserved across receipt projection and fails both evaluators
    for (const mismatchCase of [
      { key: "runtime_sha", reason: "operation-runtime-sha-mismatch" },
      { key: "definition_sha", reason: "operation-definition-sha-mismatch" },
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      const j0 = d.persistenceEvidence.jobs[0]!;
      (d.operations[4] as unknown as Record<string, unknown>)[
        mismatchCase.key
      ] = OTHER_SHA;
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: mismatchCase.reason,
        });
      }
      const rc = buildExporterExportReceipt({
        agencyId: j0.agencyId,
        jobId: j0.jobId,
        scope: d.operations[6]!.expectedFilter,
        operations: d.operations.slice(4),
      });
      d.operations.splice(4, 8, ...(rc.operations as SyntheticOperation[]));
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: mismatchCase.reason,
        });
      }
    }

    // Dual-key conflicts and invalid types are rejected at projection and evaluation time
    for (const conflictCase of [
      {
        mutate: (op: Record<string, unknown>) => {
          op.runtimeSha = RUNTIME_SHA;
          op.runtime_sha = OTHER_SHA;
        },
        projErr: "invalid-operation-runtime-sha",
        evalReason: "operation-runtime-sha-mismatch",
      },
      {
        mutate: (op: Record<string, unknown>) => {
          op.definitionSha = DEF_SHA;
          op.definition_sha = OTHER_SHA;
        },
        projErr: "invalid-operation-definition-sha",
        evalReason: "operation-definition-sha-mismatch",
      },
      {
        mutate: (op: Record<string, unknown>) => {
          op.runtime_sha = null;
        },
        projErr: "invalid-operation-runtime-sha",
        evalReason: "operation-runtime-sha-mismatch",
      },
      {
        mutate: (op: Record<string, unknown>) => {
          op.definition_sha = 123;
        },
        projErr: "invalid-operation-definition-sha",
        evalReason: "operation-definition-sha-mismatch",
      },
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      const j0 = d.persistenceEvidence.jobs[0]!;
      conflictCase.mutate(
        d.operations[4] as unknown as Record<string, unknown>,
      );
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: conflictCase.evalReason,
        });
      }
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: d.operations[6]!.expectedFilter,
          operations: d.operations.slice(4),
        }),
      ).toThrow(conflictCase.projErr);
    }

    // Positive regressions: snake_case same-version, matching dual-key, and native without per-op SHA
    for (const setup of [
      (op: Record<string, unknown>) => {
        op.runtime_sha = RUNTIME_SHA;
        op.definition_sha = DEF_SHA;
      },
      (op: Record<string, unknown>) => {
        op.runtimeSha = RUNTIME_SHA;
        op.runtime_sha = RUNTIME_SHA;
        op.definitionSha = DEF_SHA;
        op.definition_sha = DEF_SHA;
      },
      () => {},
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      const j0 = d.persistenceEvidence.jobs[0]!;
      setup(d.operations[4] as unknown as Record<string, unknown>);
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "pass",
          correlatedOperationCount: 12,
        });
      }
      const rc = buildExporterExportReceipt({
        agencyId: j0.agencyId,
        jobId: j0.jobId,
        scope: d.operations[6]!.expectedFilter,
        operations: d.operations.slice(4),
      });
      d.operations.splice(4, 8, ...(rc.operations as SyntheticOperation[]));
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "pass",
          correlatedOperationCount: 12,
        });
      }
    }
  });

  it("Round-13 Finding 3: rejects explicit null scope, filters, and recordCount in multiTaxiTripExport and outer job fields while preserving compact omissions and consistent metadata", () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r13-f3-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const buildFullJobMatrix = () => {
      const d = structuredClone(buildPositiveMatrix());
      const j = d.persistenceEvidence.jobs[0]!;
      j.jobType = "multi_taxi_trip_records";
      j.status = "completed";
      j.filters = d.operations[6]!.expectedFilter;
      j.recordCount = 1;
      j.multiTaxiTripExport = {
        agencyId: j.agencyId,
        requestedByActorId: j.requestedByActorId,
        scope: d.operations[6]!.expectedFilter,
        recordCount: 1,
      };
      return d;
    };

    for (const mutateNull of [
      (j: Record<string, unknown>) => {
        (j.multiTaxiTripExport as Record<string, unknown>).recordCount = null;
      },
      (j: Record<string, unknown>) => {
        delete (j.multiTaxiTripExport as Record<string, unknown>).recordCount;
        (j.multiTaxiTripExport as Record<string, unknown>).record_count = null;
      },
      (j: Record<string, unknown>) => {
        (j.multiTaxiTripExport as Record<string, unknown>).scope = null;
      },
      (j: Record<string, unknown>) => {
        j.filters = null;
      },
      (j: Record<string, unknown>) => {
        j.recordCount = null;
      },
    ]) {
      const d = buildFullJobMatrix();
      mutateNull(
        d.persistenceEvidence.jobs[0] as unknown as Record<string, unknown>,
      );
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "invalid-persistence-job-entry",
          viewerNoJobCreatedPersistence: {
            authoritativeNoJobCreatedVerified: false,
          },
        });
      }
    }

    // Positive regressions: consistent full metadata, omitted inner scope/recordCount, and omitted multiTaxiTripExport
    for (const setup of [
      (d: ReturnType<typeof buildPositiveMatrix>) => d,
      (d: ReturnType<typeof buildPositiveMatrix>) => {
        const meta = d.persistenceEvidence.jobs[0]!
          .multiTaxiTripExport as Record<string, unknown>;
        delete meta.scope;
        delete meta.recordCount;
        return d;
      },
      () => structuredClone(buildPositiveMatrix()),
    ]) {
      const d = setup(buildFullJobMatrix());
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "pass",
          correlatedOperationCount: 12,
          viewerNoJobCreatedPersistence: {
            authoritativeNoJobCreatedVerified: true,
          },
        });
      }
    }
  });

  it("Round-13 Finding 4: requires non-echoing forbidden-key proof for AGENCY_QUERY_PARAMETER_UNSUPPORTED and aligns export query date checks with Date.parse while preserving legalHold/q zero-echo and true 400 errors", () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r13-f4-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    // 4a: AGENCY_QUERY_PARAMETER_UNSUPPORTED without forbidden key or stripped proof must fail
    for (const badFilter of [{ month: "2099-13" }, { month: "2026-11" }, {}]) {
      const d = structuredClone(buildPositiveMatrix());
      const j0 = d.persistenceEvidence.jobs[0]!;
      d.operations[5]!.expectedReasonCode =
        "AGENCY_QUERY_PARAMETER_UNSUPPORTED";
      d.operations[5]!.expectedFilter = badFilter;
      d.auditEvidence.records[5]!.reasonCode =
        "AGENCY_QUERY_PARAMETER_UNSUPPORTED";
      d.auditEvidence.records[5]!.filter = badFilter;
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "operation-filter-reason-code-mismatch",
        });
      }
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: d.operations[6]!.expectedFilter,
          operations: d.operations.slice(4),
        }),
      ).toThrow("operation-filter-reason-code-mismatch");
    }

    // Bogus strippedUnsupportedFilterParameter on non-unsupported error, success, or export_status must fail
    for (const bogusCase of [
      {
        idx: 5,
        mutate: (op: Record<string, unknown>) => {
          op.strippedUnsupportedFilterParameter = true;
        },
        projErr: "operation-filter-reason-code-mismatch",
        evalReason: "operation-filter-reason-code-mismatch",
      },
      {
        idx: 4,
        mutate: (op: Record<string, unknown>) => {
          op.strippedUnsupportedFilterParameter = true;
        },
        projErr: "invalid-operation-expected-filter",
        evalReason: "invalid-operation-expected-filter",
      },
      {
        idx: 8,
        mutate: (op: Record<string, unknown>) => {
          op.strippedUnsupportedFilterParameter = true;
        },
        projErr: "invalid-operation-expected-filter",
        evalReason: "invalid-operation-expected-filter",
      },
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      const j0 = d.persistenceEvidence.jobs[0]!;
      bogusCase.mutate(
        d.operations[bogusCase.idx] as unknown as Record<string, unknown>,
      );
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: bogusCase.evalReason,
        });
      }
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: d.operations[6]!.expectedFilter,
          operations: d.operations.slice(4),
        }),
      ).toThrow(bogusCase.projErr);
    }

    // 4a positive: q (including null/marker), month+q, legalHold:null/active pass with zero echo & idempotent re-projection
    for (const okUnsupported of [
      {
        expectedFilter: { q: "SYNTHETIC_PASSENGER_NAME" },
        auditFilter: {},
        preCheck: true,
      },
      {
        expectedFilter: { q: "SYNTHETIC_PASSENGER_NAME 0900000000" },
        auditFilter: {},
        preCheck: false,
      },
      {
        expectedFilter: {
          month: "2099-13",
          q: "SYNTHETIC_PASSENGER_NAME 0900000000",
        },
        auditFilter: { month: "2099-13" },
        preCheck: false,
      },
      {
        expectedFilter: { q: null },
        auditFilter: {},
        preCheck: true,
      },
      {
        expectedFilter: { legalHold: null },
        auditFilter: { legalHold: null },
        preCheck: true,
      },
      {
        expectedFilter: { legalHold: "active" },
        auditFilter: { legalHold: "active" },
        preCheck: true,
      },
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      const j0 = d.persistenceEvidence.jobs[0]!;
      d.operations[5]!.expectedReasonCode =
        "AGENCY_QUERY_PARAMETER_UNSUPPORTED";
      d.operations[5]!.expectedFilter = okUnsupported.expectedFilter;
      d.auditEvidence.records[5]!.reasonCode =
        "AGENCY_QUERY_PARAMETER_UNSUPPORTED";
      d.auditEvidence.records[5]!.filter = okUnsupported.auditFilter;
      if (okUnsupported.preCheck) {
        for (const res of Object.values(runBoth(d))) {
          expect(res).toMatchObject({
            status: "pass",
            correlatedOperationCount: 12,
          });
        }
      }
      const rc1 = buildExporterExportReceipt({
        agencyId: j0.agencyId,
        jobId: j0.jobId,
        scope: d.operations[6]!.expectedFilter,
        operations: d.operations.slice(4),
      });
      const rcJson = JSON.stringify(rc1);
      expect(rcJson).not.toContain("SYNTHETIC_PASSENGER_NAME");
      expect(rcJson).not.toContain("0900000000");
      expect(rcJson).not.toContain('"q"');
      expect(findSensitiveReceiptLeaks(rc1)).toEqual([]);

      const rc2 = buildExporterExportReceipt({
        agencyId: j0.agencyId,
        jobId: j0.jobId,
        scope: d.operations[6]!.expectedFilter,
        operations: rc1.operations as SyntheticOperation[],
      });
      expect(rc2).toEqual(rc1);

      d.operations.splice(4, 8, ...(rc1.operations as SyntheticOperation[]));
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "pass",
          correlatedOperationCount: 12,
        });
      }
    }

    // 4b: Date.parse-accepted dates like 2026-02-30 / 2026-04-31 cannot justify 400 AGENCY_QUERY_INVALID
    for (const dateAcceptedByApi of [
      { reservedFrom: "2026-02-30" },
      { reservedTo: "2026-04-31" },
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      const j0 = d.persistenceEvidence.jobs[0]!;
      d.operations[5]!.expectedFilter = dateAcceptedByApi;
      d.auditEvidence.records[5]!.filter = dateAcceptedByApi;
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "operation-filter-reason-code-mismatch",
        });
      }
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: d.operations[6]!.expectedFilter,
          operations: d.operations.slice(4),
        }),
      ).toThrow("operation-filter-reason-code-mismatch");
    }

    // 4b positive: true 400 AGENCY_QUERY_INVALID cases remain valid before and after projection
    for (const trueInvalid of [
      { reservedFrom: "2026-02-32" },
      { reservedFrom: "2026-12-10", reservedTo: "2026-11-20" },
      { month: "2099-13" },
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      const j0 = d.persistenceEvidence.jobs[0]!;
      d.operations[5]!.expectedFilter = trueInvalid;
      d.auditEvidence.records[5]!.filter = trueInvalid;
      const rc = buildExporterExportReceipt({
        agencyId: j0.agencyId,
        jobId: j0.jobId,
        scope: d.operations[6]!.expectedFilter,
        operations: d.operations.slice(4),
      });
      d.operations.splice(4, 8, ...(rc.operations as SyntheticOperation[]));
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "pass",
          correlatedOperationCount: 12,
        });
      }
    }
  });

  it("Round-14 Finding 1: rejects phone numbers with arbitrary separators and extensions across leaks/receipts/fixtures/exportRecord/save while preserving safe IDs, 64-char truncation and locale exceptions", async () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r14-f1-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const phoneWithSepAndExtMarkers = [
      "SYNTHETIC_PASSENGER_NAME-02-2345-6789x123",
      "SYNTHETIC_PASSENGER_NAME-02-23-45-67-89",
      "SYNTHETIC_PASSENGER_NAME-02-23-45-67-89 ext. 123",
      "SYNTHETIC_PASSENGER_NAME-(02) 23-45-67-89#45",
      "0912-34-56-78x12",
      "+886-2-23-45-67-89 ext 99",
      "886-2-23-45-67-89x123",
      "02-2345-6789分機123",
    ];
    for (const marker of phoneWithSepAndExtMarkers) {
      expect(
        findSensitiveReceiptLeaks({ expectedFilter: { orderId: marker } }),
      ).toEqual([{ path: "expectedFilter.orderId", kind: "phone-pattern" }]);

      const okMatrix = structuredClone(buildPositiveMatrix());
      const j0 = okMatrix.persistenceEvidence.jobs[0]!;
      okMatrix.operations[4]!.expectedFilter = { orderId: marker };
      okMatrix.auditEvidence.records[4]!.filter = { orderId: marker };
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: okMatrix.operations[6]!.expectedFilter,
          operations: okMatrix.operations.slice(4),
        }),
      ).toThrow("sensitive-field-detected-in-receipt");
      for (const res of Object.values(runBoth(okMatrix))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "sensitive-field-detected-in-receipt",
        });
        expect(JSON.stringify(res)).not.toContain(marker);
      }

      const errMatrix = structuredClone(buildPositiveMatrix());
      errMatrix.operations[5]!.expectedFilter = {
        month: "2099-13",
        orderId: marker,
      };
      errMatrix.auditEvidence.records[5]!.filter = {
        month: "2099-13",
        orderId: marker,
      };
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: errMatrix.operations[6]!.expectedFilter,
          operations: errMatrix.operations.slice(4),
        }),
      ).toThrow("sensitive-field-detected-in-receipt");
      for (const res of Object.values(runBoth(errMatrix))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "sensitive-field-detected-in-receipt",
        });
        expect(JSON.stringify(res)).not.toContain(marker);
      }

      const expectedFixtureErr = /^[A-Za-z0-9_.:-]+$/.test(marker)
        ? "sensitive-field-detected-in-receipt"
        : "fixture-id";
      expect(() =>
        validateSingleFixture({
          agencyId: AGENCY_ID,
          recordId: SCOPE.recordId,
          orderId: marker,
          tripId: SCOPE.tripId,
          serviceDate: "2026-11-19",
        }),
      ).toThrow(expectedFixtureErr);

      const originalCwd = process.cwd();
      const saveTmp = mkdtempSync(join(tmpdir(), "r14-save-"));
      try {
        process.chdir(saveTmp);
        expect(() =>
          saveTripRecordReceipt("trip-record", {
            checks: [{ expectedFilter: { orderId: marker } }],
          }),
        ).toThrow("sensitive-field-detected-in-receipt");
      } finally {
        process.chdir(originalCwd);
        rmSync(saveTmp, { recursive: true, force: true });
      }
    }

    for (const probeMarker of [
      "SYNTHETIC_PASSENGER_NAME-02-2345-6789x123",
      "SYNTHETIC_PASSENGER_NAME-02-23-45-67-89",
    ]) {
      const taintedFixture = {
        agencyId: AGENCY_ID,
        recordId: SCOPE.recordId,
        orderId: probeMarker,
        tripId: SCOPE.tripId,
      };
      await expect(
        exportRecord(
          createExportPageStub({ role: "viewer" }),
          "viewer",
          {
            origin: "https://fixture.invalid",
            runtimeSha: RUNTIME_SHA,
            fixture: taintedFixture,
          },
          { record_id: SCOPE.recordId },
          playwrightExpectMock,
        ),
      ).rejects.toThrow("sensitive-field-detected-in-receipt");

      const taintedCsvBytes = Buffer.from(
        "recordId,orderId,tripId,routeSource,collectedFareMinor,paymentStatus,tollMinor,retainUntil\r\n" +
          `${SCOPE.recordId},${probeMarker},${SCOPE.tripId},driver_gps,25000,captured,0,2030-01-01T00:00:00Z\r\n`,
        "utf8",
      );
      const taintedManifestHash = createHash("sha256")
        .update(taintedCsvBytes)
        .digest("hex");
      await expect(
        exportRecord(
          createExportPageStub({
            role: "exporter",
            previewPayload: {
              scope: {
                record_id: SCOPE.recordId,
                order_id: probeMarker,
                trip_id: SCOPE.tripId,
              },
              record_count: 1,
              format: "csv",
              purpose_required: true,
              previewed_at: new Date().toISOString(),
            },
            statusPayloads: [
              {
                job_id: "JOB-synth-1",
                status: "completed",
                scope: {
                  record_id: SCOPE.recordId,
                  order_id: probeMarker,
                  trip_id: SCOPE.tripId,
                },
                purpose:
                  "Authorized shared-dev synthetic same-trip R11 acceptance",
                record_count: 1,
                requested_by_actor_id: EXPORTER_BINDING.principalId,
                agency_id: AGENCY_ID,
                download_available: true,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
            ],
            csvBytes: taintedCsvBytes,
            manifestHash: taintedManifestHash,
          }),
          "exporter",
          {
            origin: "https://fixture.invalid",
            runtimeSha: RUNTIME_SHA,
            fixture: taintedFixture,
          },
          {
            record_id: SCOPE.recordId,
            order_id: probeMarker,
            trip_id: SCOPE.tripId,
            route: { source: "driver_gps" },
            collected_fare_minor: 25000,
            payment_status: "captured",
            toll_minor: 0,
            retain_until: "2030-01-01T00:00:00Z",
          },
          playwrightExpectMock,
          EXPORTER_BINDING,
        ),
      ).rejects.toThrow("sensitive-field-detected-in-receipt");
    }

    // Preserves legitimate non-phone IDs, 64-char truncation, and locale exceptions
    for (const safeId of [
      "order_synth_01",
      "mtr_20261119_01",
      "req-2026-04-01-001-01",
      "2026-04-01-00001",
      "req-2026-04-15-00001",
      "ABC-1234",
    ]) {
      expect(
        findSensitiveReceiptLeaks({ expectedFilter: { orderId: safeId } }),
      ).toEqual([]);
    }
    const valid64 = structuredClone(buildPositiveMatrix());
    const fullScope64 = { recordId: `${"x".repeat(63)} end` };
    valid64.operations[4]!.expectedFilter = fullScope64;
    valid64.operations[6]!.expectedFilter = fullScope64;
    valid64.auditEvidence.records[4]!.filter = {
      recordId: fullScope64.recordId.slice(0, 64),
    };
    valid64.auditEvidence.records[6]!.filter = {
      recordId: fullScope64.recordId.slice(0, 64),
    };
    valid64.persistenceEvidence.jobs[0]!.filters = fullScope64;
    const j0 = valid64.persistenceEvidence.jobs[0]!;
    const validRc = buildExporterExportReceipt({
      agencyId: j0.agencyId,
      jobId: j0.jobId,
      scope: fullScope64,
      operations: valid64.operations.slice(4),
    });
    valid64.operations.splice(
      4,
      8,
      ...(validRc.operations as SyntheticOperation[]),
    );
    for (const res of Object.values(runBoth(valid64))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }

    const localeCwd = process.cwd();
    const localeTmp = mkdtempSync(join(tmpdir(), "r14-locale-save-"));
    try {
      process.chdir(localeTmp);
      expect(() =>
        saveTripRecordReceipt("locale", {
          checks: [
            {
              check: "matrix:illegal-locale-cookie-fallback",
              cookieValue: "fr",
            },
            {
              check: "matrix:redirect-uri-bounce:tripExports",
              noSessionCookie: true,
            },
            {
              check: "matrix:invite-token-preserved-across-locale",
              token: "matrix-harness-placeholder-token",
              syntheticPlaceholderToken: true,
            },
          ],
        }),
      ).not.toThrow();
    } finally {
      process.chdir(localeCwd);
      rmSync(localeTmp, { recursive: true, force: true });
    }
  });

  it("Round-14 Finding 2: enforces persistent artifact/status/jobType consistency with authoritative download while preserving compact omission, pre-download snapshots and safe completed artifacts", () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r14-f2-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const buildCompletedJobMatrix = () => {
      const d = structuredClone(buildPositiveMatrix());
      const j = d.persistenceEvidence.jobs[0]!;
      j.jobType = "multi_taxi_trip_records";
      j.status = "completed";
      j.createdAt = "2026-11-20T04:01:19.500Z";
      j.updatedAt = "2026-11-20T04:01:24.000Z";
      j.filters = structuredClone(d.operations[6]!.expectedFilter);
      j.multiTaxiTripExport = {
        agencyId: j.agencyId,
        requestedByActorId: j.requestedByActorId,
        scope: structuredClone(j.filters),
        recordCount: 1,
      };
      return d;
    };

    for (const badCase of [
      {
        mutate: (j: Record<string, unknown>) => {
          j.artifact = null;
        },
        reason: "persistence-job-status-contradicts-download",
      },
      {
        mutate: (j: Record<string, unknown>) => {
          j.artifact = { artifactId: "artifact-synth" };
          j.status = null;
        },
        reason: "invalid-persistence-job-entry",
      },
      {
        mutate: (j: Record<string, unknown>) => {
          j.artifact = { artifactId: "artifact-synth" };
          j.jobType = null;
        },
        reason: "invalid-persistence-job-entry",
      },
      {
        mutate: (j: Record<string, unknown>) => {
          j.artifact = "bad-artifact";
        },
        reason: "invalid-persistence-job-entry",
      },
      {
        mutate: (j: Record<string, unknown>) => {
          j.artifact = {};
        },
        reason: "invalid-persistence-job-entry",
      },
      {
        mutate: (j: Record<string, unknown>) => {
          delete j.status;
          j.artifact = null;
        },
        reason: "persistence-job-status-contradicts-download",
      },
    ]) {
      const d = buildCompletedJobMatrix();
      badCase.mutate(
        d.persistenceEvidence.jobs[0] as unknown as Record<string, unknown>,
      );
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: badCase.reason,
          viewerNoJobCreatedPersistence: {
            authoritativeNoJobCreatedVerified: false,
          },
        });
      }
    }

    // Positive 1: compact omitted jobType/status/artifact
    for (const res of Object.values(runBoth(buildPositiveMatrix()))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: true,
        },
      });
    }

    // Positive 2: pre-download incomplete snapshot before 04:01:49.800 download
    const preDownload = buildCompletedJobMatrix();
    preDownload.persistenceEvidence.collectedAt = "2026-11-20T04:01:25.000Z";
    preDownload.persistenceEvidence.jobs[0]!.status = "pending";
    preDownload.persistenceEvidence.jobs[0]!.artifact = null;
    for (const res of Object.values(runBoth(preDownload))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: true,
        },
      });
    }

    // Positive 3: valid completed artifact with distinct logical sha256 passes and never leaks raw artifact fields
    const completedValid = buildCompletedJobMatrix();
    const logicalSha = "e".repeat(64);
    completedValid.persistenceEvidence.jobs[0]!.artifact = {
      artifactId: "artifact-synth",
      sha256: logicalSha,
      createdAt: "2026-11-20T04:01:24.000Z",
    };
    for (const res of Object.values(runBoth(completedValid))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: true,
        },
      });
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain("artifact-synth");
      expect(serialized).not.toContain(logicalSha);
    }
  });

  it("Round-14 Finding 3: enforces snake_case/camelCase job aliases and top-level persistence completeness/format while preserving native jobs without requestId and complete viewer zero-job readback", () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r14-f3-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    // Contradictory request_id with requestId kept -> fail
    const reqConflict = structuredClone(buildPositiveMatrix());
    reqConflict.persistenceEvidence.jobs[0]!.request_id =
      reqConflict.operations[1]!.requestId;
    for (const res of Object.values(runBoth(reqConflict))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "persistence-job-request-id-conflict",
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: false,
        },
      });
    }

    // request_id matching viewer refusal with requestId deleted -> fail
    const reqViewerRefusal = structuredClone(buildPositiveMatrix());
    delete reqViewerRefusal.persistenceEvidence.jobs[0]!.requestId;
    reqViewerRefusal.persistenceEvidence.jobs[0]!.request_id =
      reqViewerRefusal.operations[1]!.requestId;
    for (const res of Object.values(runBoth(reqViewerRefusal))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "viewer-refusal-created-persistent-export-job",
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: false,
        },
      });
    }

    // requested_by_actor_id conflicting with exporter -> fail
    const actorConflict = structuredClone(buildPositiveMatrix());
    actorConflict.persistenceEvidence.jobs[0]!.requested_by_actor_id =
      VIEWER_BINDING.principalId;
    for (const res of Object.values(runBoth(actorConflict))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "persistence-job-attribution-conflict",
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: false,
        },
      });
    }

    // Native job without requestId/request_id and consistent snake_case job fields pass
    const nativeJob = structuredClone(buildPositiveMatrix());
    delete nativeJob.persistenceEvidence.jobs[0]!.requestId;
    for (const res of Object.values(runBoth(nativeJob))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: true,
        },
      });
    }

    const snakeJob = structuredClone(buildPositiveMatrix());
    delete snakeJob.persistenceEvidence.jobs[0]!.requestId;
    delete snakeJob.persistenceEvidence.jobs[0]!.requestedByActorId;
    snakeJob.persistenceEvidence.jobs[0]!.request_id =
      snakeJob.operations[6]!.requestId;
    snakeJob.persistenceEvidence.jobs[0]!.requested_by_actor_id =
      EXPORTER_BINDING.principalId;
    for (const res of Object.values(runBoth(snakeJob))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: true,
        },
      });
    }

    const buildViewerZeroMatrix = () => {
      const d = structuredClone(buildPositiveMatrix());
      d.operations[6]!.idempotentReplay = false;
      delete d.persistenceEvidence.queryScope.actorScope;
      d.persistenceEvidence.queryScope.requestedByActorId =
        VIEWER_BINDING.principalId;
      d.persistenceEvidence.jobs = [];
      return d;
    };

    // Top-level truncated:true or complete:false -> pending
    for (const flag of [{ truncated: true }, { complete: false }]) {
      const d = buildViewerZeroMatrix();
      Object.assign(d.persistenceEvidence, flag);
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "pending",
          reason: "persistence-readback-truncated",
          viewerNoJobCreatedPersistence: {
            status: "pending",
            authoritativeNoJobCreatedVerified: false,
          },
        });
      }
    }

    // Unsupported top-level completeness format or unknown key -> fail
    for (const badTop of [
      { truncated: "true" },
      { hasMore: true },
      { truncated: true, complete: true },
    ]) {
      const d = buildViewerZeroMatrix();
      Object.assign(d.persistenceEvidence, badTop);
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "invalid-persistence-evidence-contract",
          viewerNoJobCreatedPersistence: {
            authoritativeNoJobCreatedVerified: false,
          },
        });
      }
    }

    // Cross-contradiction between top-level truncated and queryScope.complete -> fail
    const crossContradict = buildViewerZeroMatrix();
    (crossContradict.persistenceEvidence as Record<string, unknown>).truncated =
      true;
    crossContradict.persistenceEvidence.queryScope.complete = true;
    for (const res of Object.values(runBoth(crossContradict))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "invalid-persistence-query-scope",
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: false,
        },
      });
    }

    // Complete viewer-only zero jobs -> pass
    for (const okTop of [{}, { complete: true }, { truncated: false }]) {
      const d = buildViewerZeroMatrix();
      Object.assign(d.persistenceEvidence, okTop);
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "pass",
          correlatedOperationCount: 12,
          viewerNoJobCreatedPersistence: {
            authoritativeNoJobCreatedVerified: true,
          },
        });
      }
    }
  });

  it("Round-14 Finding 4: detects cross-source definitionSha conflicts even when expectedDefinitionSha is omitted while preserving single-runtime and consistent-SHA baselines", () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r14-f4-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            ...(d.expectedDefinitionSha !== undefined
              ? { definitionSha: d.expectedDefinitionSha }
              : {}),
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    // Case 1: expectedDefinitionSha omitted, persistenceEvidence.definitionSha != auditEvidence.definitionSha
    const pConflict = structuredClone(buildPositiveMatrix());
    delete (pConflict as Record<string, unknown>).expectedDefinitionSha;
    pConflict.persistenceEvidence.definitionSha = OTHER_SHA;
    for (const res of Object.values(runBoth(pConflict))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "persistence-evidence-definition-sha-mismatch",
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: false,
        },
      });
    }

    // Case 2: expectedDefinitionSha omitted, o[4].definition_sha != auditEvidence.definitionSha (direct and receipt-spliced)
    const opDirect = structuredClone(buildPositiveMatrix());
    delete (opDirect as Record<string, unknown>).expectedDefinitionSha;
    (opDirect.operations[4] as Record<string, unknown>).definition_sha =
      OTHER_SHA;
    for (const res of Object.values(runBoth(opDirect))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "audit-evidence-definition-sha-mismatch",
      });
    }
    const opReceipt = structuredClone(opDirect);
    const j0 = opReceipt.persistenceEvidence.jobs[0]!;
    const rc = buildExporterExportReceipt({
      agencyId: j0.agencyId,
      jobId: j0.jobId,
      scope: opReceipt.operations[6]!.expectedFilter,
      operations: opReceipt.operations.slice(4),
    });
    opReceipt.operations.splice(
      4,
      8,
      ...(rc.operations as SyntheticOperation[]),
    );
    for (const res of Object.values(runBoth(opReceipt))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "audit-evidence-definition-sha-mismatch",
      });
    }

    // Case 3: expectedDefinitionSha omitted, o[4].definition_sha != o[6].definitionSha
    const opVsOp = structuredClone(buildPositiveMatrix());
    delete (opVsOp as Record<string, unknown>).expectedDefinitionSha;
    (opVsOp.operations[4] as Record<string, unknown>).definition_sha =
      OTHER_SHA;
    opVsOp.operations[6]!.definitionSha = DEF_SHA;
    for (const res of Object.values(runBoth(opVsOp))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "operation-definition-sha-mismatch",
      });
    }

    // Case 4: container definitionSha omitted, r[0].definitionSha != p.jobs[0].definitionSha
    const recVsJob = structuredClone(buildPositiveMatrix());
    delete (recVsJob as Record<string, unknown>).expectedDefinitionSha;
    delete (recVsJob.auditEvidence as Record<string, unknown>).definitionSha;
    delete (recVsJob.persistenceEvidence as Record<string, unknown>)
      .definitionSha;
    (
      recVsJob.auditEvidence.records[0] as unknown as Record<string, unknown>
    ).definitionSha = DEF_SHA;
    recVsJob.persistenceEvidence.jobs[0]!.definitionSha = OTHER_SHA;
    for (const res of Object.values(runBoth(recVsJob))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "persistence-job-definition-sha-mismatch",
      });
    }

    // Case 5: explicit invalid definitionSha: null or non-SHA40 without expectedDefinitionSha
    for (const badDef of [null, "not-a-sha"]) {
      const badDefMatrix = structuredClone(buildPositiveMatrix());
      delete (badDefMatrix as Record<string, unknown>).expectedDefinitionSha;
      (
        badDefMatrix.persistenceEvidence as Record<string, unknown>
      ).definitionSha = badDef;
      for (const res of Object.values(runBoth(badDefMatrix))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "persistence-evidence-definition-sha-mismatch",
        });
      }
    }

    // Positive 1: pure single-runtime without any definitionSha
    const singleRuntime = structuredClone(buildPositiveMatrix());
    delete (singleRuntime as Record<string, unknown>).expectedDefinitionSha;
    delete (singleRuntime.auditEvidence as Record<string, unknown>)
      .definitionSha;
    delete (singleRuntime.persistenceEvidence as Record<string, unknown>)
      .definitionSha;
    for (const res of Object.values(runBoth(singleRuntime))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: true,
        },
      });
    }

    // Positive 2: omitted expectedDefinitionSha with consistent DEF_SHA across sources
    const consistentDef = structuredClone(buildPositiveMatrix());
    delete (consistentDef as Record<string, unknown>).expectedDefinitionSha;
    (consistentDef.operations[4] as Record<string, unknown>).definition_sha =
      DEF_SHA;
    for (const res of Object.values(runBoth(consistentDef))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: true,
        },
      });
    }
  });

  it("Round-15 Finding 1A: rejects a persistence job's unsupported raw `record` wrapper key so a hidden multiTaxiTripExport viewer attribution inside it cannot bypass the flat, cross-checked job contract", () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r15-f1a-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const wrapped = structuredClone(buildPositiveMatrix());
    const j = wrapped.persistenceEvidence.jobs[0] as unknown as Record<
      string,
      unknown
    >;
    j.status = "queued";
    j.record = {
      jobId: j.jobId,
      agencyId: j.agencyId,
      status: "queued",
      multiTaxiTripExport: {
        agencyId: j.agencyId,
        requestedByActorId: VIEWER_BINDING.principalId,
        scope: wrapped.operations[6]!.expectedFilter,
        recordCount: 1,
      },
    };
    for (const res of Object.values(runBoth(wrapped))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "invalid-persistence-job-entry",
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: false,
        },
      });
    }

    // Positive regression: the flat contract without a record wrapper still passes
    const flat = structuredClone(buildPositiveMatrix());
    for (const res of Object.values(runBoth(flat))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: true,
        },
      });
    }
  });

  it("Round-15 Finding 1B: treats explicit null complete/truncated (top-level or queryScope) as an unproven readback (pending), not an implicit complete readback, while preserving omitted-field and explicit true/false regressions", () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r15-f1b-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const buildViewerZeroMatrix = () => {
      const d = structuredClone(buildPositiveMatrix());
      d.operations[6]!.idempotentReplay = false;
      delete d.persistenceEvidence.queryScope.actorScope;
      d.persistenceEvidence.queryScope.requestedByActorId =
        VIEWER_BINDING.principalId;
      d.persistenceEvidence.jobs = [];
      return d;
    };

    // Explicit null at top level or queryScope level -> pending, not pass
    for (const nullCase of [
      () => {
        const d = buildViewerZeroMatrix();
        Object.assign(d.persistenceEvidence, { complete: null });
        return d;
      },
      () => {
        const d = buildViewerZeroMatrix();
        Object.assign(d.persistenceEvidence, { truncated: null });
        return d;
      },
      () => {
        const d = buildViewerZeroMatrix();
        Object.assign(d.persistenceEvidence.queryScope, { complete: null });
        return d;
      },
      () => {
        const d = buildViewerZeroMatrix();
        Object.assign(d.persistenceEvidence.queryScope, { truncated: null });
        return d;
      },
    ]) {
      const d = nullCase();
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "pending",
          reason: "persistence-readback-truncated",
          viewerNoJobCreatedPersistence: {
            status: "pending",
            authoritativeNoJobCreatedVerified: false,
          },
        });
      }
    }

    // Preserve existing pass/omitted regressions
    for (const okTop of [{}, { complete: true }, { truncated: false }]) {
      const d = buildViewerZeroMatrix();
      Object.assign(d.persistenceEvidence, okTop);
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "pass",
          correlatedOperationCount: 12,
          viewerNoJobCreatedPersistence: {
            authoritativeNoJobCreatedVerified: true,
          },
        });
      }
    }
  });

  it("Round-15 Finding 2: treats an audit log page shorter than its reported total (or explicitly truncated/incomplete) as an unproven readback (pending), not an implicit complete correlation, while preserving a fully merged duplicate failing and a complete unique page passing", () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r15-f2-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    // Page 1 of 12 records hiding a req-v-create duplicate on an unfetched
    // page 2 (total=13), or an explicit truncated/incomplete marker -> pending
    for (const incompleteFlag of [
      { total: 13 },
      { truncated: true },
      { complete: false },
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      Object.assign(
        d.auditEvidence as unknown as Record<string, unknown>,
        incompleteFlag,
      );
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "pending",
          reason: "audit-log-readback-truncated",
        });
      }
    }

    // Merging the hidden duplicate page-2 record into records[] still fails
    // as a genuine contradiction once total correctly reflects the full set.
    const merged = structuredClone(buildPositiveMatrix());
    const dup = {
      ...merged.auditEvidence.records[1]!,
      accessId: "acc-v-create-page2-dup",
      occurredAt: "2026-11-20T04:00:01.000Z",
    };
    merged.auditEvidence.records = [...merged.auditEvidence.records, dup];
    (merged.auditEvidence as unknown as Record<string, unknown>).total =
      merged.auditEvidence.records.length;
    for (const res of Object.values(runBoth(merged))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "duplicate-audit-record-for-request-id",
      });
    }

    // Unsupported completeness format or contradictory flags -> fail
    for (const badFlag of [
      { total: -1 },
      { total: "12" },
      { truncated: "true" },
      { truncated: true, complete: true },
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      Object.assign(
        d.auditEvidence as unknown as Record<string, unknown>,
        badFlag,
      );
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "invalid-audit-evidence-contract",
        });
      }
    }

    // Explicit complete/total-matching (or omitted) page still passes
    for (const okFlag of [
      {},
      { total: 12 },
      { complete: true },
      { truncated: false },
    ]) {
      const d = structuredClone(buildPositiveMatrix());
      Object.assign(
        d.auditEvidence as unknown as Record<string, unknown>,
        okFlag,
      );
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "pass",
          correlatedOperationCount: 12,
          viewerNoJobCreatedPersistence: {
            authoritativeNoJobCreatedVerified: true,
          },
        });
      }
    }
  });

  it("Round-15 Finding 3: rejects a TEL-labelled or date-tail-shaped landline across leaks/receipts while preserving safe date-prefixed IDs and 64-char truncation", () => {
    const phoneWithTelOrDateTailMarkers = [
      "SYNTHETIC_PASSENGER_NAME-TEL02-2345-6789",
      "SYNTHETIC_PASSENGER_NAME-Tel:02-2345-6789",
      "SYNTHETIC_PASSENGER_NAME-02-2026-11-20",
    ];
    for (const marker of phoneWithTelOrDateTailMarkers) {
      expect(
        findSensitiveReceiptLeaks({ expectedFilter: { orderId: marker } }),
      ).toEqual([{ path: "expectedFilter.orderId", kind: "phone-pattern" }]);

      const okMatrix = structuredClone(buildPositiveMatrix());
      const j0 = okMatrix.persistenceEvidence.jobs[0]!;
      okMatrix.operations[4]!.expectedFilter = { orderId: marker };
      okMatrix.auditEvidence.records[4]!.filter = { orderId: marker };
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: okMatrix.operations[6]!.expectedFilter,
          operations: okMatrix.operations.slice(4),
        }),
      ).toThrow("sensitive-field-detected-in-receipt");
      expect(evaluateAgencyAccessAuditEvidence(okMatrix)).toMatchObject({
        status: "fail",
        reason: "sensitive-field-detected-in-receipt",
      });
      expect(
        JSON.stringify(evaluateAgencyAccessAuditEvidence(okMatrix)),
      ).not.toContain(marker);
    }

    // Preserve safe date-prefixed IDs with no leading area-code-shaped digits
    for (const safeId of [
      "req-2026-04-01-001-01",
      "2026-04-01-00001",
      "req-2026-04-15-00001",
    ]) {
      expect(
        findSensitiveReceiptLeaks({ expectedFilter: { orderId: safeId } }),
      ).toEqual([]);
    }
  });

  it("Round-16 Finding 1: rejects a TEL-labelled mobile number and an international-country-code date-tail-shaped landline across leaks/receipts/fixtures/exportRecord/save while preserving safe date-prefixed IDs", async () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r16-f1-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const telMobileOrIntlDateTailMarkers = [
      "SYNTHETIC_PASSENGER_NAME-TEL0912-345-678",
      "SYNTHETIC_PASSENGER_NAME-886-2-2026-11-20",
    ];
    for (const marker of telMobileOrIntlDateTailMarkers) {
      expect(
        findSensitiveReceiptLeaks({ expectedFilter: { orderId: marker } }),
      ).toEqual([{ path: "expectedFilter.orderId", kind: "phone-pattern" }]);

      const okMatrix = structuredClone(buildPositiveMatrix());
      const j0 = okMatrix.persistenceEvidence.jobs[0]!;
      okMatrix.operations[4]!.expectedFilter = { orderId: marker };
      okMatrix.auditEvidence.records[4]!.filter = { orderId: marker };
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: okMatrix.operations[6]!.expectedFilter,
          operations: okMatrix.operations.slice(4),
        }),
      ).toThrow("sensitive-field-detected-in-receipt");
      for (const res of Object.values(runBoth(okMatrix))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "sensitive-field-detected-in-receipt",
        });
        expect(JSON.stringify(res)).not.toContain(marker);
      }

      const errMatrix = structuredClone(buildPositiveMatrix());
      errMatrix.operations[5]!.expectedFilter = {
        month: "2099-13",
        orderId: marker,
      };
      errMatrix.auditEvidence.records[5]!.filter = {
        month: "2099-13",
        orderId: marker,
      };
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: errMatrix.operations[6]!.expectedFilter,
          operations: errMatrix.operations.slice(4),
        }),
      ).toThrow("sensitive-field-detected-in-receipt");
      for (const res of Object.values(runBoth(errMatrix))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "sensitive-field-detected-in-receipt",
        });
        expect(JSON.stringify(res)).not.toContain(marker);
      }

      expect(() =>
        validateSingleFixture({
          agencyId: AGENCY_ID,
          recordId: SCOPE.recordId,
          orderId: marker,
          tripId: SCOPE.tripId,
          serviceDate: "2026-11-19",
        }),
      ).toThrow("sensitive-field-detected-in-receipt");

      const originalCwd = process.cwd();
      const saveTmp = mkdtempSync(join(tmpdir(), "r16-save-"));
      try {
        process.chdir(saveTmp);
        expect(() =>
          saveTripRecordReceipt("trip-record", {
            checks: [{ expectedFilter: { orderId: marker } }],
          }),
        ).toThrow("sensitive-field-detected-in-receipt");
      } finally {
        process.chdir(originalCwd);
        rmSync(saveTmp, { recursive: true, force: true });
      }
    }

    for (const probeMarker of telMobileOrIntlDateTailMarkers) {
      const taintedFixture = {
        agencyId: AGENCY_ID,
        recordId: SCOPE.recordId,
        orderId: probeMarker,
        tripId: SCOPE.tripId,
      };
      await expect(
        exportRecord(
          createExportPageStub({ role: "viewer" }),
          "viewer",
          {
            origin: "https://fixture.invalid",
            runtimeSha: RUNTIME_SHA,
            fixture: taintedFixture,
          },
          { record_id: SCOPE.recordId },
          playwrightExpectMock,
        ),
      ).rejects.toThrow("sensitive-field-detected-in-receipt");

      const taintedCsvBytes = Buffer.from(
        "recordId,orderId,tripId,routeSource,collectedFareMinor,paymentStatus,tollMinor,retainUntil\r\n" +
          `${SCOPE.recordId},${probeMarker},${SCOPE.tripId},driver_gps,25000,captured,0,2030-01-01T00:00:00Z\r\n`,
        "utf8",
      );
      const taintedManifestHash = createHash("sha256")
        .update(taintedCsvBytes)
        .digest("hex");
      await expect(
        exportRecord(
          createExportPageStub({
            role: "exporter",
            previewPayload: {
              scope: {
                record_id: SCOPE.recordId,
                order_id: probeMarker,
                trip_id: SCOPE.tripId,
              },
              record_count: 1,
              format: "csv",
              purpose_required: true,
              previewed_at: new Date().toISOString(),
            },
            statusPayloads: [
              {
                job_id: "JOB-synth-1",
                status: "completed",
                scope: {
                  record_id: SCOPE.recordId,
                  order_id: probeMarker,
                  trip_id: SCOPE.tripId,
                },
                purpose:
                  "Authorized shared-dev synthetic same-trip R11 acceptance",
                record_count: 1,
                requested_by_actor_id: EXPORTER_BINDING.principalId,
                agency_id: AGENCY_ID,
                download_available: true,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
            ],
            csvBytes: taintedCsvBytes,
            manifestHash: taintedManifestHash,
          }),
          "exporter",
          {
            origin: "https://fixture.invalid",
            runtimeSha: RUNTIME_SHA,
            fixture: taintedFixture,
          },
          {
            record_id: SCOPE.recordId,
            order_id: probeMarker,
            trip_id: SCOPE.tripId,
            route: { source: "driver_gps" },
            collected_fare_minor: 25000,
            payment_status: "captured",
            toll_minor: 0,
            retain_until: "2030-01-01T00:00:00Z",
          },
          playwrightExpectMock,
          EXPORTER_BINDING,
        ),
      ).rejects.toThrow("sensitive-field-detected-in-receipt");
    }

    // Preserve safe date-prefixed IDs with no phone or intl-country-code lead-in
    for (const safeId of [
      "order_synth_01",
      "req-2026-04-01-001-01",
      "2026-04-01-00001",
      "req-2026-04-15-00001",
    ]) {
      expect(
        findSensitiveReceiptLeaks({ expectedFilter: { orderId: safeId } }),
      ).toEqual([]);
    }
  });

  it("Round-16 Finding 2: treats a request-id missing from a short page of the real AgencyAccessLogRepository readback as pending, not a definite missing record, while still rejecting a total below the records actually read", async () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r16-f2-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const base = buildPositiveMatrix();
    const originalRecords = base.auditEvidence.records;
    const repo = new AgencyAccessLogRepository();
    vi.useFakeTimers();
    try {
      for (const { accessId, occurredAt, ...rest } of originalRecords) {
        void accessId;
        vi.setSystemTime(new Date(occurredAt));
        await repo.append(rest);
      }
    } finally {
      vi.useRealTimers();
    }

    // Page 1 of 2 (pageSize 11 of 12 total) omits only the oldest record
    // (req-v-preview); page 2 holds it exclusively.
    const page1 = await repo.list({
      agencyId: AGENCY_ID,
      page: 1,
      pageSize: 11,
    });
    const page2 = await repo.list({
      agencyId: AGENCY_ID,
      page: 2,
      pageSize: 11,
    });
    expect(page1.items).toHaveLength(11);
    expect(page2.items).toHaveLength(1);
    expect(page1.total).toBe(12);
    expect(page2.items[0]?.requestId).toBe("req-v-preview");
    expect(page1.items.some((rec) => rec.requestId === "req-v-preview")).toBe(
      false,
    );

    for (const shortPageAuditEvidence of [
      { records: page1.items, total: page1.total },
      { records: page1.items, total: page1.total, truncated: true },
      { records: page1.items, total: page1.total, complete: false },
    ]) {
      const d = structuredClone(base);
      const auditEvidence = d.auditEvidence as unknown as Record<
        string,
        unknown
      >;
      auditEvidence.records = shortPageAuditEvidence.records;
      auditEvidence.total = shortPageAuditEvidence.total;
      if (shortPageAuditEvidence.truncated !== undefined) {
        auditEvidence.truncated = shortPageAuditEvidence.truncated;
      }
      if (shortPageAuditEvidence.complete !== undefined) {
        auditEvidence.complete = shortPageAuditEvidence.complete;
      }
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "pending",
          reason: "audit-log-readback-truncated",
        });
      }
    }

    // Merging both pages recovers the full, correlatable 12 records.
    const merged = structuredClone(base);
    merged.auditEvidence.records = [...page1.items, ...page2.items];
    (merged.auditEvidence as unknown as Record<string, unknown>).total = 12;
    for (const res of Object.values(runBoth(merged))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }

    // A merge that duplicates an access id is still rejected.
    const mergedDuplicate = structuredClone(base);
    mergedDuplicate.auditEvidence.records = [
      ...page1.items,
      ...page2.items,
      page2.items[0]!,
    ];
    (
      mergedDuplicate.auditEvidence as unknown as Record<string, unknown>
    ).total = 13;
    for (const res of Object.values(runBoth(mergedDuplicate))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "duplicate-audit-access-id",
      });
    }

    // A declared total below the records actually read is a contract
    // violation, not a pass: `total` can never undercount this same page.
    const underclaimedTotal = structuredClone(base);
    underclaimedTotal.auditEvidence.records = [...page1.items, ...page2.items];
    (
      underclaimedTotal.auditEvidence as unknown as Record<string, unknown>
    ).total = 0;
    for (const res of Object.values(runBoth(underclaimedTotal))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "invalid-audit-evidence-contract",
      });
    }
  });

  it("Round-16 Finding 3: rejects a conflicting snake_case/camelCase role-identity alias before extraction and before projection, while preserving legitimate single-sourced identities and a nullable session", async () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r16-f3-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const base = buildPositiveMatrix();
    const exporterIdentity = {
      realm: "agency",
      actor_type: "agency_user",
      agency_id: AGENCY_ID,
      principal_id: EXPORTER_BINDING.principalId,
      membership_id: EXPORTER_BINDING.membershipId,
      session_id: EXPORTER_BINDING.sessionId,
      roles: EXPORTER_BINDING.roles,
    };

    // A legitimate, single-sourced identity still extracts cleanly.
    expect(
      extractDeidentifiedRoleBinding("exporter", exporterIdentity),
    ).toEqual({
      role: "exporter",
      agencyId: AGENCY_ID,
      principalId: EXPORTER_BINDING.principalId,
      membershipId: EXPORTER_BINDING.membershipId,
      sessionId: EXPORTER_BINDING.sessionId,
      roles: EXPORTER_BINDING.roles,
    });

    // A nullable/absent session is preserved as null, not rejected.
    const { session_id: omittedSessionId, ...identityWithoutSession } =
      exporterIdentity;
    void omittedSessionId;
    expect(
      extractDeidentifiedRoleBinding("exporter", identityWithoutSession),
    ).toMatchObject({ sessionId: null });

    // A single conflicting camelCase alias added alongside the correct
    // snake_case identity field must not silently vanish during extraction.
    for (const conflictingIdentity of [
      { ...exporterIdentity, principalId: VIEWER_BINDING.principalId },
      { ...exporterIdentity, membershipId: VIEWER_BINDING.membershipId },
      { ...exporterIdentity, sessionId: VIEWER_BINDING.sessionId },
      { ...exporterIdentity, agencyId: "agency_other" },
    ]) {
      expect(
        extractDeidentifiedRoleBinding("exporter", conflictingIdentity),
      ).toBeNull();

      const d = structuredClone(base);
      d.roleBindings.exporter = extractDeidentifiedRoleBinding(
        "exporter",
        conflictingIdentity,
      ) as unknown as (typeof d.roleBindings)["exporter"];
      for (const res of Object.values(runBoth(d))) {
        expect(res.status).not.toBe("pass");
      }
    }

    // A conflicting snake_case alias added directly onto an already-
    // extracted (camelCase) binding object must not vanish before the
    // role-binding is inspected/projected either.
    for (const conflictingBindingOverride of [
      { principal_id: VIEWER_BINDING.principalId },
      { membership_id: VIEWER_BINDING.membershipId },
      { session_id: VIEWER_BINDING.sessionId },
      { agency_id: "agency_other" },
    ]) {
      const d = structuredClone(base);
      d.roleBindings.exporter = {
        ...d.roleBindings.exporter,
        ...conflictingBindingOverride,
      };
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "invalid-exporter-role-binding",
        });
      }
    }

    // operations[6] (exporter:export_create) with a conflicting snake_case
    // alias is rejected both directly and through receipt projection.
    for (const conflictingOpOverride of [
      { agency_id: "agency_other" },
      {
        request_id_provenance: "unavailable-bff-proxy-strips-x-request-id",
      },
    ]) {
      const direct = structuredClone(base);
      direct.operations[6] = {
        ...direct.operations[6]!,
        ...conflictingOpOverride,
      };
      for (const res of Object.values(runBoth(direct))) {
        expect(res.status).toBe("fail");
      }

      const projected = structuredClone(base);
      const j0 = projected.persistenceEvidence.jobs[0]!;
      projected.operations[6] = {
        ...projected.operations[6]!,
        ...conflictingOpOverride,
      };
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: projected.operations[6]!.expectedFilter,
          operations: projected.operations.slice(4),
        }),
      ).toThrow();
    }
  });

  it("Round-16 Finding 4: allows a completed job's real-repository-readback csv format and compact omission while rejecting a wrong format, raw rows, and sensitive multiTaxiTripExport fields", async () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r16-f4-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const base = buildPositiveMatrix();
    const j0 = base.persistenceEvidence.jobs[0]!;
    const scope = structuredClone(base.operations[6]!.expectedFilter);

    // The real repository persists the full StoredReportJobRecord shape,
    // including purpose/idempotencyKey/rows that must never reach the
    // de-identified evaluator input.
    const storedDbRecord = {
      jobId: j0.jobId,
      jobType: "multi_taxi_trip_records",
      format: "csv",
      status: "completed",
      createdAt: "2026-11-20T04:01:19.500Z",
      updatedAt: "2026-11-20T04:01:24.000Z",
      filters: scope,
      rows: [],
      artifact: { artifactId: "ART-synthetic" },
      multiTaxiTripExport: {
        agencyId: j0.agencyId,
        purpose: "Authorized shared-dev synthetic same-trip R11 acceptance",
        idempotencyKey: "idem-synth-1",
        requestedByActorId: j0.requestedByActorId,
        scope,
        recordCount: 1,
      },
    };
    const query = vi.fn(async () => ({ rows: [{ record: storedDbRecord }] }));
    const database = { isEnabled: () => true, query };
    const repo = new ReportingFilingRepository(database as never);
    const loaded = (await repo.loadReportJob(j0.jobId)) as unknown as Record<
      string,
      unknown
    >;
    expect(loaded.format).toBe("csv");

    const buildDeidentifiedJob = (raw: Record<string, unknown>) => ({
      jobId: raw.jobId,
      jobType: raw.jobType,
      ...(raw.format !== undefined ? { format: raw.format } : {}),
      status: raw.status,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      filters: raw.filters,
      artifact: raw.artifact,
      multiTaxiTripExport: {
        agencyId: (raw.multiTaxiTripExport as Record<string, unknown>).agencyId,
        requestedByActorId: (raw.multiTaxiTripExport as Record<string, unknown>)
          .requestedByActorId,
        scope: (raw.multiTaxiTripExport as Record<string, unknown>).scope,
        recordCount: (raw.multiTaxiTripExport as Record<string, unknown>)
          .recordCount,
      },
    });

    // Positive: the correct csv format (as the real repository returns it)
    // must pass, not be rejected as an unmodeled/invalid job key.
    const withFormat = structuredClone(base);
    withFormat.persistenceEvidence.jobs = [
      buildDeidentifiedJob(
        loaded,
      ) as unknown as (typeof base.persistenceEvidence.jobs)[number],
    ];
    for (const res of Object.values(runBoth(withFormat))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: true,
        },
      });
    }

    // Positive: compact omission of format is still tolerated.
    const { format: omittedFormat, ...deidentifiedWithoutFormat } =
      buildDeidentifiedJob(loaded);
    void omittedFormat;
    const withoutFormat = structuredClone(base);
    withoutFormat.persistenceEvidence.jobs = [
      deidentifiedWithoutFormat as unknown as (typeof base.persistenceEvidence.jobs)[number],
    ];
    for (const res of Object.values(runBoth(withoutFormat))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: true,
        },
      });
    }

    // Negative: a wrong format value is still rejected.
    for (const wrongFormat of ["pdf", "xlsx", "zip", "", 1, null]) {
      const wrong = structuredClone(base);
      wrong.persistenceEvidence.jobs = [
        {
          ...buildDeidentifiedJob(loaded),
          format: wrongFormat,
        } as unknown as (typeof base.persistenceEvidence.jobs)[number],
      ];
      for (const res of Object.values(runBoth(wrong))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "invalid-persistence-job-entry",
        });
      }
    }

    // Negative: the raw stored record (undeidentified: rows, purpose,
    // idempotencyKey) must still be rejected outright, not tolerated.
    const rawLeak = structuredClone(base);
    rawLeak.persistenceEvidence.jobs = [
      loaded as unknown as (typeof base.persistenceEvidence.jobs)[number],
    ];
    for (const res of Object.values(runBoth(rawLeak))) {
      expect(res.status).toBe("fail");
      expect([
        "invalid-persistence-job-entry",
        "sensitive-field-detected-in-receipt",
      ]).toContain(res.reason);
    }
  });

  it("Round-15 Finding 4: rejects a persistence job's unmodeled raw `rows` field and explicit null createdAt/updatedAt as contract violations, not compact omissions, while preserving omitted timestamps and legitimate completed jobs", () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r15-f4-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    // Raw `rows` on a job is not part of the offline harness contract and
    // must not be silently accepted alongside a contradicting recordCount.
    const withRawRows = structuredClone(buildPositiveMatrix());
    (
      withRawRows.persistenceEvidence.jobs[0] as unknown as Record<
        string,
        unknown
      >
    ).rows = [];
    for (const res of Object.values(runBoth(withRawRows))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "invalid-persistence-job-entry",
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: false,
        },
      });
    }

    // admin.phase1_report_jobs.created_at/updated_at are NOT NULL (V0012):
    // explicit null must fail, not be treated like an omitted field.
    for (const nullField of ["createdAt", "updatedAt"] as const) {
      const d = structuredClone(buildPositiveMatrix());
      (d.persistenceEvidence.jobs[0] as unknown as Record<string, unknown>)[
        nullField
      ] = null;
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "invalid-persistence-job-entry",
          viewerNoJobCreatedPersistence: {
            authoritativeNoJobCreatedVerified: false,
          },
        });
      }
    }

    // Preserve: omitted createdAt/updatedAt (compact native job) still passes.
    const compactOmission = structuredClone(buildPositiveMatrix());
    delete (
      compactOmission.persistenceEvidence.jobs[0] as unknown as Record<
        string,
        unknown
      >
    ).createdAt;
    delete (
      compactOmission.persistenceEvidence.jobs[0] as unknown as Record<
        string,
        unknown
      >
    ).updatedAt;
    for (const res of Object.values(runBoth(compactOmission))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
        viewerNoJobCreatedPersistence: {
          authoritativeNoJobCreatedVerified: true,
        },
      });
    }
  });

  it("Round-15 Finding 5: rejects conflicting unrecognized snake_case aliases (operation request_id, audit agency_id/collected_at, role-binding principal_id) rather than silently extracting only the correct camelCase source", () => {
    // Operation-level request_id conflicting with the real requestId must
    // not be silently dropped by receipt projection.
    const opConflict = structuredClone(buildPositiveMatrix());
    (opConflict.operations[6] as Record<string, unknown>).request_id =
      opConflict.operations[1]!.requestId;
    expect(evaluateAgencyAccessAuditEvidence(opConflict)).toMatchObject({
      status: "fail",
      reason: "invalid-operation-request-id",
    });
    const j0c = opConflict.persistenceEvidence.jobs[0]!;
    expect(() =>
      buildExporterExportReceipt({
        agencyId: j0c.agencyId,
        jobId: j0c.jobId,
        scope: opConflict.operations[6]!.expectedFilter,
        operations: opConflict.operations.slice(4),
      }),
    ).toThrow("invalid-operation-request-id");

    // Audit-evidence-level agency_id conflicting with the real agencyId.
    const auditAgencyConflict = structuredClone(buildPositiveMatrix());
    (
      auditAgencyConflict.auditEvidence as unknown as Record<string, unknown>
    ).agency_id = "agency_other";
    expect(
      evaluateAgencyAccessAuditEvidence(auditAgencyConflict),
    ).toMatchObject({
      status: "fail",
      reason: "audit-evidence-agency-mismatch",
    });

    // Audit-evidence-level collected_at conflicting with the real collectedAt.
    const auditCollectedConflict = structuredClone(buildPositiveMatrix());
    (
      auditCollectedConflict.auditEvidence as unknown as Record<string, unknown>
    ).collected_at = "2026-11-19T04:04:00.000Z";
    expect(
      evaluateAgencyAccessAuditEvidence(auditCollectedConflict),
    ).toMatchObject({
      status: "fail",
      reason: "invalid-audit-collected-at",
    });

    // Exporter role-binding principal_id conflicting with viewer's principalId.
    const bindingConflict = structuredClone(buildPositiveMatrix());
    (
      bindingConflict.roleBindings.exporter as unknown as Record<
        string,
        unknown
      >
    ).principal_id = VIEWER_BINDING.principalId;
    expect(evaluateAgencyAccessAuditEvidence(bindingConflict)).toMatchObject({
      status: "fail",
      reason: "invalid-exporter-role-binding",
    });

    // Preserve: a consistent (non-conflicting) snake_case alias is harmless,
    // and the unmodified flat baseline still passes.
    const consistentAlias = structuredClone(buildPositiveMatrix());
    (
      consistentAlias.roleBindings.exporter as unknown as Record<
        string,
        unknown
      >
    ).principal_id = EXPORTER_BINDING.principalId;
    expect(evaluateAgencyAccessAuditEvidence(consistentAlias)).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
    expect(
      evaluateAgencyAccessAuditEvidence(structuredClone(buildPositiveMatrix())),
    ).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-17 Finding 1: rejects a MOBILE/Phone-labelled number across leaks/receipts/fixtures/exportRecord/save while preserving a safe date-prefixed id that could otherwise parse as a mobile shape", async () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r17-f1-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const mobileOrPhoneLabelMarkers = [
      "SYNTHETIC_PASSENGER_NAME-MOBILE0912-345-678",
      "SYNTHETIC_PASSENGER_NAME-Phone02-2345-6789",
    ];
    for (const marker of mobileOrPhoneLabelMarkers) {
      expect(
        findSensitiveReceiptLeaks({ expectedFilter: { orderId: marker } }),
      ).toEqual([{ path: "expectedFilter.orderId", kind: "phone-pattern" }]);

      const okMatrix = structuredClone(buildPositiveMatrix());
      const j0 = okMatrix.persistenceEvidence.jobs[0]!;
      okMatrix.operations[4]!.expectedFilter = { orderId: marker };
      okMatrix.auditEvidence.records[4]!.filter = { orderId: marker };
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: okMatrix.operations[6]!.expectedFilter,
          operations: okMatrix.operations.slice(4),
        }),
      ).toThrow("sensitive-field-detected-in-receipt");
      for (const res of Object.values(runBoth(okMatrix))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "sensitive-field-detected-in-receipt",
        });
        expect(JSON.stringify(res)).not.toContain(marker);
      }

      const errMatrix = structuredClone(buildPositiveMatrix());
      errMatrix.operations[5]!.expectedFilter = {
        month: "2099-13",
        orderId: marker,
      };
      errMatrix.auditEvidence.records[5]!.filter = {
        month: "2099-13",
        orderId: marker,
      };
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: errMatrix.operations[6]!.expectedFilter,
          operations: errMatrix.operations.slice(4),
        }),
      ).toThrow("sensitive-field-detected-in-receipt");
      for (const res of Object.values(runBoth(errMatrix))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "sensitive-field-detected-in-receipt",
        });
        expect(JSON.stringify(res)).not.toContain(marker);
      }

      expect(() =>
        validateSingleFixture({
          agencyId: AGENCY_ID,
          recordId: SCOPE.recordId,
          orderId: marker,
          tripId: SCOPE.tripId,
          serviceDate: "2026-11-19",
        }),
      ).toThrow("sensitive-field-detected-in-receipt");

      const originalCwd = process.cwd();
      const saveTmp = mkdtempSync(join(tmpdir(), "r17-save-"));
      try {
        process.chdir(saveTmp);
        expect(() =>
          saveTripRecordReceipt("trip-record", {
            checks: [{ expectedFilter: { orderId: marker } }],
          }),
        ).toThrow("sensitive-field-detected-in-receipt");
      } finally {
        process.chdir(originalCwd);
        rmSync(saveTmp, { recursive: true, force: true });
      }
    }

    for (const probeMarker of mobileOrPhoneLabelMarkers) {
      const taintedFixture = {
        agencyId: AGENCY_ID,
        recordId: SCOPE.recordId,
        orderId: probeMarker,
        tripId: SCOPE.tripId,
      };
      await expect(
        exportRecord(
          createExportPageStub({ role: "viewer" }),
          "viewer",
          {
            origin: "https://fixture.invalid",
            runtimeSha: RUNTIME_SHA,
            fixture: taintedFixture,
          },
          { record_id: SCOPE.recordId },
          playwrightExpectMock,
        ),
      ).rejects.toThrow("sensitive-field-detected-in-receipt");

      const taintedCsvBytes = Buffer.from(
        "recordId,orderId,tripId,routeSource,collectedFareMinor,paymentStatus,tollMinor,retainUntil\r\n" +
          `${SCOPE.recordId},${probeMarker},${SCOPE.tripId},driver_gps,25000,captured,0,2030-01-01T00:00:00Z\r\n`,
        "utf8",
      );
      const taintedManifestHash = createHash("sha256")
        .update(taintedCsvBytes)
        .digest("hex");
      await expect(
        exportRecord(
          createExportPageStub({
            role: "exporter",
            previewPayload: {
              scope: {
                record_id: SCOPE.recordId,
                order_id: probeMarker,
                trip_id: SCOPE.tripId,
              },
              record_count: 1,
              format: "csv",
              purpose_required: true,
              previewed_at: new Date().toISOString(),
            },
            statusPayloads: [
              {
                job_id: "JOB-synth-1",
                status: "completed",
                scope: {
                  record_id: SCOPE.recordId,
                  order_id: probeMarker,
                  trip_id: SCOPE.tripId,
                },
                purpose:
                  "Authorized shared-dev synthetic same-trip R11 acceptance",
                record_count: 1,
                requested_by_actor_id: EXPORTER_BINDING.principalId,
                agency_id: AGENCY_ID,
                download_available: true,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
            ],
            csvBytes: taintedCsvBytes,
            manifestHash: taintedManifestHash,
          }),
          "exporter",
          {
            origin: "https://fixture.invalid",
            runtimeSha: RUNTIME_SHA,
            fixture: taintedFixture,
          },
          {
            record_id: SCOPE.recordId,
            order_id: probeMarker,
            trip_id: SCOPE.tripId,
            route: { source: "driver_gps" },
            collected_fare_minor: 25000,
            payment_status: "captured",
            toll_minor: 0,
            retain_until: "2030-01-01T00:00:00Z",
          },
          playwrightExpectMock,
          EXPORTER_BINDING,
        ),
      ).rejects.toThrow("sensitive-field-detected-in-receipt");
    }

    // Preserve safe date-prefixed IDs, including one shaped like a date
    // whose "MM-01-NNNNNN" tail could otherwise parse as a mobile number.
    for (const safeId of [
      "order_synth_01",
      "req-2026-04-01-001-01",
      "2026-04-01-00001",
      "req-2026-04-15-00001",
      "2026-09-01-000001",
    ]) {
      expect(
        findSensitiveReceiptLeaks({ expectedFilter: { orderId: safeId } }),
      ).toEqual([]);
    }
  });

  it("Round-17 Finding 2: treats an unrelated record (no request id) found on an incomplete audit-log page as no proof of a mismatch, keeping the operation pending rather than attributing an unconnected record to it", async () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r17-f2-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const base = buildPositiveMatrix();
    const originalRecords = base.auditEvidence.records;
    const repo = new AgencyAccessLogRepository();
    vi.useFakeTimers();
    try {
      for (const { accessId, occurredAt, ...rest } of originalRecords) {
        void accessId;
        vi.setSystemTime(new Date(occurredAt));
        await repo.append(rest);
      }
      // An unrelated record sharing the viewer:export_preview denial's
      // role/action/resourceType/principalId, but with no request id and
      // occurring ~3 minutes after that operation's observedAt, lands on
      // the same page as a 13th, uncorrelated record.
      const {
        accessId: extraAccessId,
        occurredAt: extraOccurredAt,
        ...extraRest
      } = originalRecords[0]!;
      void extraAccessId;
      void extraOccurredAt;
      vi.setSystemTime(new Date("2026-11-20T04:03:00.000Z"));
      await repo.append({ ...extraRest, requestId: null });
    } finally {
      vi.useRealTimers();
    }

    const page1 = await repo.list({
      agencyId: AGENCY_ID,
      page: 1,
      pageSize: 12,
    });
    const page2 = await repo.list({
      agencyId: AGENCY_ID,
      page: 2,
      pageSize: 12,
    });
    expect(page1.items).toHaveLength(12);
    expect(page2.items).toHaveLength(1);
    expect(page1.total).toBe(13);
    expect(page2.items[0]?.requestId).toBe("req-v-preview");
    expect(page1.items.some((rec) => rec.requestId === "req-v-preview")).toBe(
      false,
    );
    expect(page1.items.some((rec) => rec.requestId === null)).toBe(true);

    // The short page (12 of 13) cannot prove req-v-preview's record is
    // absent, and the unrelated extra record found on this same
    // incomplete page must not be attributed to it as a definite mismatch.
    const shortPage = structuredClone(base);
    const shortPageAuditEvidence = shortPage.auditEvidence as unknown as Record<
      string,
      unknown
    >;
    shortPageAuditEvidence.records = page1.items;
    shortPageAuditEvidence.total = page1.total;
    for (const res of Object.values(runBoth(shortPage))) {
      expect(res).toMatchObject({
        status: "pending",
        reason: "audit-log-readback-truncated",
      });
    }

    // Merging both pages recovers all 12 correlatable operations; the
    // unrelated 13th record (no request id) is simply uncorrelated and
    // does not block the pass.
    const merged = structuredClone(base);
    merged.auditEvidence.records = [...page1.items, ...page2.items];
    (merged.auditEvidence as unknown as Record<string, unknown>).total = 13;
    for (const res of Object.values(runBoth(merged))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }

    // A merge that duplicates an access id is still rejected.
    const mergedDuplicate = structuredClone(base);
    mergedDuplicate.auditEvidence.records = [
      ...page1.items,
      ...page2.items,
      page2.items[0]!,
    ];
    (
      mergedDuplicate.auditEvidence as unknown as Record<string, unknown>
    ).total = 14;
    for (const res of Object.values(runBoth(mergedDuplicate))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "duplicate-audit-access-id",
      });
    }
  });

  it("Round-17 Finding 3: rejects a conflicting actor_id/actorId role-binding alias and operation-level agency_id/http_status/expected_outcome/observed_at/expected_manifest_hash aliases added directly onto an already-extracted binding or operation, before extraction, projection and validation can disagree", async () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r17-f3-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const base = buildPositiveMatrix();

    // A conflicting actor_id/actorId added directly onto an already-
    // extracted exporter binding (bypassing extractDeidentifiedRoleBinding
    // entirely) must still be rejected by inspectRoleBinding.
    for (const key of ["actor_id", "actorId"] as const) {
      const d = structuredClone(base);
      (d.roleBindings.exporter as unknown as Record<string, unknown>)[key] =
        VIEWER_BINDING.principalId;
      for (const res of Object.values(runBoth(d))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "invalid-exporter-role-binding",
        });
      }
    }

    // Deleting operations[6].agencyId and providing only the snake_case
    // agency_id alias must still be validated against expectedAgencyId,
    // not silently skipped as "omitted".
    const agencyIdOmitted = structuredClone(base);
    const op6AgencyOnly = {
      ...agencyIdOmitted.operations[6]!,
    } as Record<string, unknown>;
    delete op6AgencyOnly.agencyId;
    op6AgencyOnly.agency_id = "agency_other";
    agencyIdOmitted.operations[6] =
      op6AgencyOnly as unknown as (typeof agencyIdOmitted.operations)[number];
    for (const res of Object.values(runBoth(agencyIdOmitted))) {
      expect(res.status).toBe("fail");
    }

    // operations[6] (exporter:export_create) with a conflicting snake_case
    // http_status/expected_outcome/observed_at alongside the correct
    // camelCase value is rejected both directly and through projection.
    for (const conflictingOpOverride of [
      { http_status: 403 },
      { expected_outcome: "denied" },
      { observed_at: "2026-11-19T04:01:20.000Z" },
    ]) {
      const direct = structuredClone(base);
      direct.operations[6] = {
        ...direct.operations[6]!,
        ...conflictingOpOverride,
      };
      for (const res of Object.values(runBoth(direct))) {
        expect(res.status).toBe("fail");
      }

      const projected = structuredClone(base);
      const j0 = projected.persistenceEvidence.jobs[0]!;
      projected.operations[6] = {
        ...projected.operations[6]!,
        ...conflictingOpOverride,
      };
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: projected.operations[6]!.expectedFilter,
          operations: projected.operations.slice(4),
        }),
      ).toThrow();
    }

    // operations[10] (exporter:export_download) with a conflicting
    // snake_case expected_manifest_hash alongside the correct camelCase
    // expectedManifestHash is rejected both directly and through
    // projection.
    const manifestConflictDirect = structuredClone(base);
    manifestConflictDirect.operations[10] = {
      ...manifestConflictDirect.operations[10]!,
      expected_manifest_hash: "f".repeat(64),
    };
    for (const res of Object.values(runBoth(manifestConflictDirect))) {
      expect(res.status).toBe("fail");
    }
    const manifestConflictProjected = structuredClone(base);
    const j0Manifest = manifestConflictProjected.persistenceEvidence.jobs[0]!;
    manifestConflictProjected.operations[10] = {
      ...manifestConflictProjected.operations[10]!,
      expected_manifest_hash: "f".repeat(64),
    };
    expect(() =>
      buildExporterExportReceipt({
        agencyId: j0Manifest.agencyId,
        jobId: j0Manifest.jobId,
        scope: manifestConflictProjected.operations[10]!.expectedFilter,
        operations: manifestConflictProjected.operations.slice(4),
      }),
    ).toThrow();

    // Preserve the unmodified flat baseline passing.
    expect(
      evaluateAgencyAccessAuditEvidence(structuredClone(buildPositiveMatrix())),
    ).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-17 Finding 4: rejects a resourceId or exportManifestHash read back with trailing whitespace or an empty string instead of null, comparing the exact repository value rather than a trimmed/coerced one, while preserving an explicit null and the correct 64-char hash", async () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r17-f4-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const base = buildPositiveMatrix();
    const repo = new AgencyAccessLogRepository();
    // Random UUIDs can resemble phone numbers to the receipt scanner.
    // Keep the repository's named import in sync only during these appends.
    const uuid = vi.spyOn(crypto, "randomUUID");
    vi.useFakeTimers();
    try {
      syncBuiltinESMExports();
      for (const [
        index,
        { accessId, occurredAt, ...rest },
      ] of base.auditEvidence.records.entries()) {
        void accessId;
        const id =
          `abcdefab-cdef-4abc-8abc-abcdefabcde${index.toString(16)}` as const;
        uuid.mockReturnValueOnce(id);
        vi.setSystemTime(new Date(occurredAt));
        expect((await repo.append(rest)).accessId).toBe(id);
      }
    } finally {
      uuid.mockRestore();
      syncBuiltinESMExports();
      vi.useRealTimers();
    }
    const page = await repo.list({
      agencyId: AGENCY_ID,
      page: 1,
      pageSize: 12,
    });
    expect(page.items).toHaveLength(12);
    expect(page.total).toBe(12);

    const recV2 = page.items.find((rec) => rec.requestId === "req-v-create")!;
    const recE7 = page.items.find((rec) => rec.requestId === "req-e-download")!;
    expect(recV2.resourceId).toBeNull();
    expect(recE7.resourceId).toBe("JOB-synth-1");
    expect(recE7.exportManifestHash).toBe(MANIFEST_HASH);

    const mutations: Array<() => Record<string, unknown>> = [
      () => ({ ...recV2, resourceId: " " }),
      () => ({ ...recV2, exportManifestHash: "" }),
      () => ({ ...recE7, resourceId: "JOB-synth-1 " }),
      () => ({ ...recE7, exportManifestHash: `${MANIFEST_HASH} ` }),
    ];
    for (const mutate of mutations) {
      const mutated = mutate();
      const d = structuredClone(base);
      const auditEvidence = d.auditEvidence as unknown as Record<
        string,
        unknown
      >;
      auditEvidence.records = page.items.map((rec) =>
        rec.requestId === mutated.requestId ? mutated : rec,
      );
      auditEvidence.total = 12;
      for (const res of Object.values(runBoth(d))) {
        expect(res.status).not.toBe("pass");
      }
    }

    // Preserve: the genuine repository readback (explicit nulls and the
    // correct, exact 64-char hash) still passes.
    const clean = structuredClone(base);
    const cleanAuditEvidence = clean.auditEvidence as unknown as Record<
      string,
      unknown
    >;
    cleanAuditEvidence.records = page.items;
    cleanAuditEvidence.total = 12;
    for (const res of Object.values(runBoth(clean))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }
  });

  it("Round-18 Finding 1: rejects a TEL/MOBILE-labelled mobile number whose trailing 8 digits are also a date-shaped token across leaks/receipts/fixtures/exportRecord/save, distinguishing the mobile trunk digit from an independent date, while preserving safe date-prefixed ids", async () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r18-f1-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const dateTailMobileMarkers = [
      "SYNTHETIC_PASSENGER_NAME-TEL09-2026-11-20",
      "SYNTHETIC_PASSENGER_NAME-MOBILE09-2026-11-20",
      "SYNTHETIC_PASSENGER_NAME-TEL886-9-2026-11-20",
    ];
    for (const marker of dateTailMobileMarkers) {
      expect(
        findSensitiveReceiptLeaks({ expectedFilter: { orderId: marker } }),
      ).toEqual([{ path: "expectedFilter.orderId", kind: "phone-pattern" }]);

      const okMatrix = structuredClone(buildPositiveMatrix());
      const j0 = okMatrix.persistenceEvidence.jobs[0]!;
      okMatrix.operations[4]!.expectedFilter = { orderId: marker };
      okMatrix.auditEvidence.records[4]!.filter = { orderId: marker };
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: okMatrix.operations[6]!.expectedFilter,
          operations: okMatrix.operations.slice(4),
        }),
      ).toThrow("sensitive-field-detected-in-receipt");
      for (const res of Object.values(runBoth(okMatrix))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "sensitive-field-detected-in-receipt",
        });
        expect(JSON.stringify(res)).not.toContain(marker);
      }

      const errMatrix = structuredClone(buildPositiveMatrix());
      errMatrix.operations[5]!.expectedFilter = {
        month: "2099-13",
        orderId: marker,
      };
      errMatrix.auditEvidence.records[5]!.filter = {
        month: "2099-13",
        orderId: marker,
      };
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: errMatrix.operations[6]!.expectedFilter,
          operations: errMatrix.operations.slice(4),
        }),
      ).toThrow("sensitive-field-detected-in-receipt");
      for (const res of Object.values(runBoth(errMatrix))) {
        expect(res).toMatchObject({
          status: "fail",
          reason: "sensitive-field-detected-in-receipt",
        });
        expect(JSON.stringify(res)).not.toContain(marker);
      }

      expect(() =>
        validateSingleFixture({
          agencyId: AGENCY_ID,
          recordId: SCOPE.recordId,
          orderId: marker,
          tripId: SCOPE.tripId,
          serviceDate: "2026-11-19",
        }),
      ).toThrow("sensitive-field-detected-in-receipt");

      const originalCwd = process.cwd();
      const saveTmp = mkdtempSync(join(tmpdir(), "r18-save-"));
      try {
        process.chdir(saveTmp);
        expect(() =>
          saveTripRecordReceipt("trip-record", {
            checks: [{ expectedFilter: { orderId: marker } }],
          }),
        ).toThrow("sensitive-field-detected-in-receipt");
      } finally {
        process.chdir(originalCwd);
        rmSync(saveTmp, { recursive: true, force: true });
      }
    }

    for (const probeMarker of dateTailMobileMarkers) {
      const taintedFixture = {
        agencyId: AGENCY_ID,
        recordId: SCOPE.recordId,
        orderId: probeMarker,
        tripId: SCOPE.tripId,
      };
      await expect(
        exportRecord(
          createExportPageStub({ role: "viewer" }),
          "viewer",
          {
            origin: "https://fixture.invalid",
            runtimeSha: RUNTIME_SHA,
            fixture: taintedFixture,
          },
          { record_id: SCOPE.recordId },
          playwrightExpectMock,
        ),
      ).rejects.toThrow("sensitive-field-detected-in-receipt");

      const taintedCsvBytes = Buffer.from(
        "recordId,orderId,tripId,routeSource,collectedFareMinor,paymentStatus,tollMinor,retainUntil\r\n" +
          `${SCOPE.recordId},${probeMarker},${SCOPE.tripId},driver_gps,25000,captured,0,2030-01-01T00:00:00Z\r\n`,
        "utf8",
      );
      const taintedManifestHash = createHash("sha256")
        .update(taintedCsvBytes)
        .digest("hex");
      await expect(
        exportRecord(
          createExportPageStub({
            role: "exporter",
            previewPayload: {
              scope: {
                record_id: SCOPE.recordId,
                order_id: probeMarker,
                trip_id: SCOPE.tripId,
              },
              record_count: 1,
              format: "csv",
              purpose_required: true,
              previewed_at: new Date().toISOString(),
            },
            statusPayloads: [
              {
                job_id: "JOB-synth-1",
                status: "completed",
                scope: {
                  record_id: SCOPE.recordId,
                  order_id: probeMarker,
                  trip_id: SCOPE.tripId,
                },
                purpose:
                  "Authorized shared-dev synthetic same-trip R11 acceptance",
                record_count: 1,
                requested_by_actor_id: EXPORTER_BINDING.principalId,
                agency_id: AGENCY_ID,
                download_available: true,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
            ],
            csvBytes: taintedCsvBytes,
            manifestHash: taintedManifestHash,
          }),
          "exporter",
          {
            origin: "https://fixture.invalid",
            runtimeSha: RUNTIME_SHA,
            fixture: taintedFixture,
          },
          {
            record_id: SCOPE.recordId,
            order_id: probeMarker,
            trip_id: SCOPE.tripId,
            route: { source: "driver_gps" },
            collected_fare_minor: 25000,
            payment_status: "captured",
            toll_minor: 0,
            retain_until: "2030-01-01T00:00:00Z",
          },
          playwrightExpectMock,
          EXPORTER_BINDING,
        ),
      ).rejects.toThrow("sensitive-field-detected-in-receipt");
    }

    // Preserve safe date-prefixed IDs, none of which are preceded by a
    // landline area code or the mobile trunk digit.
    for (const safeId of [
      "order_synth_01",
      "req-2026-04-01-001-01",
      "2026-04-01-00001",
      "req-2026-04-15-00001",
      "2026-09-01-000001",
    ]) {
      expect(
        findSensitiveReceiptLeaks({ expectedFilter: { orderId: safeId } }),
      ).toEqual([]);
    }
  });

  it("Round-18 Finding 2: resolves a role binding's single-sourced snake_case sessionId (camelCase deleted) through the same dual-key path as every other identity field instead of reading it as absent, and rejects conflicting expected_* operation aliases added directly onto an already-correct operation before projection and validation can disagree", async () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r18-f2-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const base = buildPositiveMatrix();

    // Deleting the exporter binding's camelCase sessionId and setting only
    // the snake_case session_id directly (bypassing
    // extractDeidentifiedRoleBinding) to the viewer's own session must
    // still be seen as the same session, not read as absent.
    const dupSession = structuredClone(base);
    const exporterDup = {
      ...dupSession.roleBindings.exporter,
    } as Record<string, unknown>;
    delete exporterDup.sessionId;
    exporterDup.session_id = VIEWER_BINDING.sessionId;
    dupSession.roleBindings.exporter =
      exporterDup as unknown as (typeof dupSession.roleBindings)["exporter"];
    for (const res of Object.values(runBoth(dupSession))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "duplicate-role-session-binding",
      });
    }

    // The same bypass, set to an unrelated session value, must still be
    // compared against the audit record's real session rather than
    // silently treated as absent.
    const mismatchSession = structuredClone(base);
    const exporterMismatch = {
      ...mismatchSession.roleBindings.exporter,
    } as Record<string, unknown>;
    delete exporterMismatch.sessionId;
    exporterMismatch.session_id = "sess-other";
    mismatchSession.roleBindings.exporter =
      exporterMismatch as unknown as (typeof mismatchSession.roleBindings)["exporter"];
    for (const res of Object.values(runBoth(mismatchSession))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "audit-session-mismatch",
      });
    }

    // operations[6] (exporter:export_create) with a conflicting snake_case
    // expected_resource_id/expected_filter/expected_row_count/
    // expected_total_count/resource_type/idempotent_replay alias added
    // directly onto an already-correct camelCase operation is rejected
    // both directly and through receipt projection.
    for (const conflictingOpOverride of [
      { expected_resource_id: "JOB-other" },
      { expected_filter: { recordId: "mtr_other" } },
      { expected_row_count: 77 },
      { expected_total_count: 78 },
      { resource_type: "trip_record" },
      { idempotent_replay: true },
    ]) {
      const direct = structuredClone(base);
      direct.operations[6] = {
        ...direct.operations[6]!,
        ...conflictingOpOverride,
      };
      for (const res of Object.values(runBoth(direct))) {
        expect(res.status).toBe("fail");
      }

      const projected = structuredClone(base);
      const j0 = projected.persistenceEvidence.jobs[0]!;
      projected.operations[6] = {
        ...projected.operations[6]!,
        ...conflictingOpOverride,
      };
      expect(() =>
        buildExporterExportReceipt({
          agencyId: j0.agencyId,
          jobId: j0.jobId,
          scope: projected.operations[6]!.expectedFilter,
          operations: projected.operations.slice(4),
        }),
      ).toThrow();
    }

    // operations[5] (exporter:export_preview_error) with a conflicting
    // snake_case expected_reason_code alongside the correct camelCase
    // expectedReasonCode is rejected both directly and through projection.
    const reasonDirect = structuredClone(base);
    reasonDirect.operations[5] = {
      ...reasonDirect.operations[5]!,
      expected_reason_code: "AUTH_REALM_DENIED",
    };
    for (const res of Object.values(runBoth(reasonDirect))) {
      expect(res.status).toBe("fail");
    }
    const reasonProjected = structuredClone(base);
    const j0Reason = reasonProjected.persistenceEvidence.jobs[0]!;
    reasonProjected.operations[5] = {
      ...reasonProjected.operations[5]!,
      expected_reason_code: "AUTH_REALM_DENIED",
    };
    expect(() =>
      buildExporterExportReceipt({
        agencyId: j0Reason.agencyId,
        jobId: j0Reason.jobId,
        scope: reasonProjected.operations[6]!.expectedFilter,
        operations: reasonProjected.operations.slice(4),
      }),
    ).toThrow();

    // Preserve: a genuinely unrelated, unrecognized extra field is still
    // stripped/ignored rather than causing a failure.
    const unrelatedField = structuredClone(base);
    unrelatedField.operations[6] = {
      ...unrelatedField.operations[6]!,
      totallyUnrecognizedField: "whatever",
    };
    for (const res of Object.values(runBoth(unrelatedField))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }

    // Preserve the unmodified flat baseline passing.
    expect(
      evaluateAgencyAccessAuditEvidence(structuredClone(buildPositiveMatrix())),
    ).toMatchObject({
      status: "pass",
      correlatedOperationCount: 12,
    });
  });

  it("Round-18 Finding 3: rejects a requestId/sessionId/reasonCode read back with trailing whitespace, and an empty-string reasonCode instead of null, comparing the exact repository value rather than a trimmed/coerced one, while preserving the correct exact values", async () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r18-f3-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const base = buildPositiveMatrix();
    const repo = new AgencyAccessLogRepository();
    vi.useFakeTimers();
    try {
      for (const { accessId, occurredAt, ...rest } of base.auditEvidence
        .records) {
        void accessId;
        vi.setSystemTime(new Date(occurredAt));
        await repo.append(rest);
      }
    } finally {
      vi.useRealTimers();
    }
    const page = await repo.list({
      agencyId: AGENCY_ID,
      page: 1,
      pageSize: 12,
    });
    expect(page.items).toHaveLength(12);
    expect(page.total).toBe(12);

    const recVCreate = page.items.find(
      (rec) => rec.requestId === "req-v-create",
    )!;
    const recEDownload = page.items.find(
      (rec) => rec.requestId === "req-e-download",
    )!;
    const recECreate = page.items.find(
      (rec) => rec.requestId === "req-e-create",
    )!;
    expect(recECreate.reasonCode).toBeNull();

    const mutations: Array<() => Record<string, unknown>> = [
      () => ({ ...recVCreate, requestId: `${recVCreate.requestId} ` }),
      () => ({ ...recEDownload, sessionId: `${recEDownload.sessionId} ` }),
      () => ({ ...recVCreate, reasonCode: `${recVCreate.reasonCode} ` }),
      () => ({ ...recECreate, reasonCode: "" }),
    ];
    for (const mutate of mutations) {
      const mutated = mutate();
      const d = structuredClone(base);
      const auditEvidence = d.auditEvidence as unknown as Record<
        string,
        unknown
      >;
      auditEvidence.records = page.items.map((rec) =>
        rec.accessId === mutated.accessId ? mutated : rec,
      );
      auditEvidence.total = 12;
      for (const res of Object.values(runBoth(d))) {
        expect(res.status).not.toBe("pass");
      }
    }

    // Preserve: the genuine repository readback (exact values, including
    // the real null reasonCode on a successful export_create) still passes.
    const clean = structuredClone(base);
    const cleanAuditEvidence = clean.auditEvidence as unknown as Record<
      string,
      unknown
    >;
    cleanAuditEvidence.records = page.items;
    cleanAuditEvidence.total = 12;
    for (const res of Object.values(runBoth(clean))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }
  });

  it("Round-18 Finding 4: treats a page reporting a nonzero total (or explicitly marked complete:false/truncated:true) that returns zero records as an unproven readback (pending), not a definite absence, while preserving a genuinely complete zero-record page failing", async () => {
    const runBoth = (d: ReturnType<typeof buildPositiveMatrix>) => {
      const direct = evaluateAgencyAccessAuditEvidence(d);
      const tmpDir = mkdtempSync(join(tmpdir(), "r18-f4-"));
      try {
        const bundlePath = join(tmpDir, "bundle.json");
        writeFileSync(
          bundlePath,
          JSON.stringify({
            auditEvidence: d.auditEvidence,
            persistenceEvidence: d.persistenceEvidence,
          }),
        );
        const admin = evaluatePlatformAdminAuditCheck(
          {
            runtimeSha: RUNTIME_SHA,
            definitionSha: DEF_SHA,
            fixture: { agencyId: AGENCY_ID },
          },
          d,
          { [AUDIT_EVIDENCE_ENV_VAR]: bundlePath },
        );
        return { direct, admin };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const base = buildPositiveMatrix();
    const repo = new AgencyAccessLogRepository();
    vi.useFakeTimers();
    try {
      for (const { accessId, occurredAt, ...rest } of base.auditEvidence
        .records) {
        void accessId;
        vi.setSystemTime(new Date(occurredAt));
        await repo.append(rest);
      }
    } finally {
      vi.useRealTimers();
    }
    const page2 = await repo.list({
      agencyId: AGENCY_ID,
      page: 2,
      pageSize: 12,
    });
    expect(page2.items).toHaveLength(0);
    expect(page2.total).toBe(12);

    // A page that genuinely reports 12 total records elsewhere, but
    // returns zero of them here (the real repository's own page-2-of-1
    // readback), proves nothing about the 12 operations needing
    // correlation: pending, not an immediate fail.
    const incompleteByTotal = structuredClone(base);
    const auditEvidenceByTotal =
      incompleteByTotal.auditEvidence as unknown as Record<string, unknown>;
    auditEvidenceByTotal.records = page2.items;
    auditEvidenceByTotal.total = page2.total;
    for (const res of Object.values(runBoth(incompleteByTotal))) {
      expect(res).toMatchObject({
        status: "pending",
        reason: "audit-log-readback-truncated",
      });
    }

    // The same zero-record page, marked incomplete/truncated directly
    // instead of (or in addition to) a higher total, is pending too.
    for (const flagOverride of [{ complete: false }, { truncated: true }]) {
      const incompleteByFlag = structuredClone(base);
      const auditEvidenceByFlag =
        incompleteByFlag.auditEvidence as unknown as Record<string, unknown>;
      auditEvidenceByFlag.records = [];
      Object.assign(auditEvidenceByFlag, flagOverride);
      for (const res of Object.values(runBoth(incompleteByFlag))) {
        expect(res).toMatchObject({
          status: "pending",
          reason: "audit-log-readback-truncated",
        });
      }
    }

    // Preserve: a genuinely complete zero-record page (total: 0, not
    // truncated/incomplete) with real operations to correlate is still a
    // definite absence of audit evidence: fail.
    const genuinelyEmpty = structuredClone(base);
    const auditEvidenceEmpty =
      genuinelyEmpty.auditEvidence as unknown as Record<string, unknown>;
    auditEvidenceEmpty.records = [];
    auditEvidenceEmpty.total = 0;
    for (const res of Object.values(runBoth(genuinelyEmpty))) {
      expect(res).toMatchObject({
        status: "fail",
        reason: "audit-evidence-empty-records",
      });
    }

    // Preserve: the genuine, complete first-page repository readback
    // (12 of 12) still passes.
    const page1 = await repo.list({
      agencyId: AGENCY_ID,
      page: 1,
      pageSize: 12,
    });
    expect(page1.items).toHaveLength(12);
    const clean = structuredClone(base);
    const cleanAuditEvidence = clean.auditEvidence as unknown as Record<
      string,
      unknown
    >;
    cleanAuditEvidence.records = page1.items;
    cleanAuditEvidence.total = 12;
    for (const res of Object.values(runBoth(clean))) {
      expect(res).toMatchObject({
        status: "pass",
        correlatedOperationCount: 12,
      });
    }
  });
});
