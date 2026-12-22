import "reflect-metadata";
import { createHash, randomUUID } from "node:crypto";
import { MODULE_METADATA } from "@nestjs/common/constants";
import { NestFactory } from "@nestjs/core";
import type {
  DriverOpsInstruction,
  DriverProfileRecord,
} from "@drts/contracts";
import {
  Query,
  type PoolClient,
  type QueryResult,
  type QueryResultRow,
} from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BootstrapRequestIdentity } from "../../src/common/auth";
import { DatabaseService } from "../../src/common/db";
import { GoogleMetadataTokens } from "../../src/common/google-cloud/google-cloud-object-client";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverProfileModule } from "../../src/modules/driver-profile/driver-profile.module";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import {
  DRIVER_PUSH_FCM_ENABLED_DEFAULT,
  DRIVER_PUSH_FCM_ENABLED_ENV,
  DRIVER_PUSH_FCM_PROJECT_ID_ENV,
  FcmDriverPushProvider,
} from "../../src/modules/driver-profile/driver-push.provider";
import { DriverPushRegistrationController } from "../../src/modules/driver-profile/driver-push-registration.controller";
import { DriverPushRegistrationService } from "../../src/modules/driver-profile/driver-push-registration.service";
import {
  DriverPushTargetOperationError,
  DriverPushTargetRepository,
} from "../../src/modules/driver-profile/driver-push-target.repository";
import {
  DRIVER_PUSH_TARGET_RESOLVER,
  DriverPushService,
} from "../../src/modules/driver-profile/driver-push.service";

const DRIVER_ID = "drv-demo-001";
const OTHER_DRIVER_ID = "drv-demo-002";
const BINDING_1 = "drvbind-res-001";
const BINDING_2 = "drvbind-res-002";
const DEVICE_1 = "ios-res-001";
const DEVICE_2 = "android-res-002";
const TOKEN_1 = "synthetic-res-fcm-token-001";
const TOKEN_2 = "synthetic-res-fcm-token-002";
const ACCESS_TOKEN = "synthetic-gcp-metadata-token";
const FCM_PROJECT_ID = "drts-driver-test";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeIdentity(
  driverId = DRIVER_ID,
  sessionId = BINDING_1,
): BootstrapRequestIdentity {
  return {
    authMode: "jwt_bearer",
    actorType: "driver_user",
    actorId: driverId,
    realm: "driver",
    tenantId: null,
    roleFamilies: ["driver"],
    roles: ["driver_user"],
    scopes: ["driver:read", "driver:write", "dispatch:read"],
    sessionId,
    requestId: "req-res-001",
  };
}

function makeIncidentHoldInstruction(
  driverId = DRIVER_ID,
): DriverOpsInstruction {
  const nowMs = Date.now();
  return {
    instructionId: `inst-hold-${driverId}`,
    driverId,
    kind: "incident_hold",
    severity: "critical",
    message: "do-not-leak-message",
    effectiveAt: new Date(nowMs - 10_000).toISOString(),
    expiresAt: new Date(nowMs + 120_000).toISOString(),
    platformCode: null,
    taskId: null,
    orderId: null,
    link: null,
  };
}

interface FakeBindingRow {
  binding_id: string;
  driver_id: string;
  device_id: string;
  status: "active" | "revoked";
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

interface FakeTargetRow {
  target_id: string;
  driver_id: string;
  binding_id: string;
  device_id: string;
  platform: "ios" | "android";
  provider: "fcm_v1";
  app_id: string;
  app_version: string;
  token: string;
  token_sha256: string;
  status: "active" | "revoked" | "invalidated";
  status_reason: string | null;
  registered_at: string;
  last_seen_at: string;
  revoked_at: string | null;
  invalidated_at: string | null;
  created_at: string;
  updated_at: string;
}

interface FakeRegistrationRequestRow {
  driver_id: string;
  binding_id: string;
  request_id: string;
  request_fingerprint: string;
  target_id: string;
  provider: "fcm_v1";
  token_sha256: string;
  created_at: string;
}

function assertContiguousPgParameters(
  rawSql: string,
  values: readonly unknown[] = [],
): void {
  let parsed: { text?: string; types?: readonly (number | undefined)[] } = {};
  let boundValues: readonly unknown[] = [];
  const query = new Query(rawSql, [...values]);
  const submitError = query.submit({
    parsedStatements: {},
    stream: {},
    parse(message: { text?: string; types?: readonly (number | undefined)[] }) {
      parsed = message;
    },
    bind(message: { values?: readonly unknown[] }) {
      boundValues = message.values ?? [];
    },
    describe() {},
    execute() {},
    sync() {},
    flush() {},
    query() {},
  } as unknown as Parameters<Query["submit"]>[0]);
  if (submitError) {
    throw submitError;
  }
  const strippedSql = (parsed.text ?? rawSql)
    .replace(/--[^\n]*/g, "")
    .replace(/'(?:''|[^'])*'/g, "''");
  const referenced = new Set<number>();
  for (const match of strippedSql.matchAll(/\$(\d+)\b/g)) {
    referenced.add(Number(match[1]));
  }
  const missing: number[] = [];
  for (let i = 1; i <= boundValues.length; i += 1) {
    if (!referenced.has(i) && parsed.types?.[i - 1] === undefined) {
      missing.push(i);
    }
  }
  const outOfRange = [...referenced]
    .filter((index) => index < 1 || index > boundValues.length)
    .sort((a, b) => a - b);
  if (missing.length > 0 || outOfRange.length > 0) {
    throw Object.assign(
      new Error(
        `Non-contiguous pg parameters: bound=${boundValues.length} referenced=[${[...referenced].sort((a, b) => a - b).join(",")}] missing=[${missing.join(",")}] outOfRange=[${outOfRange.join(",")}]`,
      ),
      { code: "42P18" },
    );
  }
}

function createResolutionMockDb(initialBindings: FakeBindingRow[]) {
  const bindings = initialBindings.map((b) => ({ ...b }));
  let targets: FakeTargetRow[] = [];
  let registrationRequests: FakeRegistrationRequestRow[] = [];
  let lockChain: Promise<void> = Promise.resolve();
  let seq = 0;

  function nextNow(): string {
    seq += 1;
    return new Date(Date.parse("2026-12-21T06:10:00.000Z") + seq).toISOString();
  }

  function projectSafe(row: FakeTargetRow) {
    return {
      target_id: row.target_id,
      driver_id: row.driver_id,
      binding_id: row.binding_id,
      device_id: row.device_id,
      platform: row.platform,
      provider: row.provider,
      app_id: row.app_id,
      app_version: row.app_version,
      token_sha256: row.token_sha256,
      status: row.status,
      status_reason: row.status_reason,
      registered_at: row.registered_at,
      last_seen_at: row.last_seen_at,
      revoked_at: row.revoked_at,
      invalidated_at: row.invalidated_at,
      updated_at: row.updated_at,
    };
  }

  function projectDelivery(row: FakeTargetRow, binding: FakeBindingRow) {
    return {
      driver_id: row.driver_id,
      binding_id: row.binding_id,
      device_id: row.device_id,
      token: row.token,
      token_sha256: row.token_sha256,
      status: row.status,
      platform: row.platform,
      binding_status: binding.status,
      binding_revoked_at: binding.revoked_at,
    };
  }

  function execSql(
    rawSql: string,
    values: readonly unknown[] = [],
  ): QueryResult<QueryResultRow> {
    assertContiguousPgParameters(rawSql, values);
    const sql = rawSql.replace(/\s+/g, " ").trim();

    if (sql.includes("FROM iam.driver_device_bindings WHERE binding_id = $1")) {
      const bindingId = values[0] as string;
      const match = bindings.find((b) => b.binding_id === bindingId);
      return {
        command: "SELECT",
        oid: 0,
        fields: [],
        rowCount: match ? 1 : 0,
        rows: match ? [{ ...match }] : [],
      };
    }

    if (
      sql.includes(
        "FROM iam.driver_push_registration_requests r JOIN iam.driver_push_device_targets t",
      )
    ) {
      const [driverId, requestId] = values as [string, string];
      const req = registrationRequests.find(
        (r) => r.driver_id === driverId && r.request_id === requestId,
      );
      if (!req) {
        return { command: "SELECT", oid: 0, fields: [], rowCount: 0, rows: [] };
      }
      const target = targets.find((t) => t.target_id === req.target_id);
      if (!target) {
        return { command: "SELECT", oid: 0, fields: [], rowCount: 0, rows: [] };
      }
      return {
        command: "SELECT",
        oid: 0,
        fields: [],
        rowCount: 1,
        rows: [
          {
            ...projectSafe(target),
            request_fingerprint: req.request_fingerprint,
          },
        ],
      };
    }

    if (
      sql.includes(
        "SELECT status, status_reason FROM iam.driver_push_device_targets",
      )
    ) {
      const [
        provider,
        tokenSha,
        hasExplicitKey,
        driverId,
        deviceId,
        bindingId,
      ] = values as [string, string, boolean, string, string, string];
      const hasCurrentCustody = targets.some(
        (current) =>
          current.provider === provider &&
          current.token_sha256 === tokenSha &&
          current.driver_id === driverId &&
          current.device_id === deviceId &&
          (current.status === "active" ||
            (hasExplicitKey &&
              current.status === "revoked" &&
              current.status_reason === "driver_unregistered" &&
              !targets.some(
                (other) =>
                  other.provider === provider &&
                  other.token_sha256 === tokenSha &&
                  other.status === "active" &&
                  (other.driver_id !== driverId ||
                    other.device_id !== deviceId),
              ))),
      );
      const hasEstablishedAlternative = targets.some(
        (established) =>
          established.provider === provider &&
          established.driver_id === driverId &&
          established.device_id === deviceId &&
          established.token_sha256 !== tokenSha &&
          ((established.binding_id === bindingId &&
            (established.status === "active" ||
              established.status === "invalidated" ||
              (established.status === "revoked" &&
                (established.status_reason === "driver_unregistered" ||
                  established.status_reason === "token_rebound" ||
                  established.status_reason === "token_rotated")))) ||
            established.status === "active" ||
            (established.status === "revoked" &&
              established.status_reason === "driver_unregistered")),
      );
      const hasOtherActiveBindingHolder = targets.some(
        (other) =>
          other.provider === provider &&
          other.token_sha256 === tokenSha &&
          (other.status === "active" ||
            (other.status === "revoked" &&
              other.status_reason === "driver_unregistered")) &&
          (other.driver_id !== driverId || other.device_id !== deviceId) &&
          bindings.some(
            (b) =>
              b.driver_id === other.driver_id &&
              b.device_id === other.device_id &&
              b.status === "active" &&
              b.revoked_at === null,
          ),
      );
      const isPriorRevokedBinding = (priorBindingId: string) =>
        bindings.some(
          (b) =>
            b.binding_id === priorBindingId &&
            (b.status !== "active" || b.revoked_at !== null),
        );
      const isSplitSlotHistoryCandidate = (t: (typeof targets)[number]) =>
        (t.status === "revoked" &&
          (t.status_reason === "token_rebound" ||
            t.status_reason === "binding_superseded")) ||
        ((t.status === "active" ||
          (t.status === "revoked" &&
            t.status_reason === "driver_unregistered")) &&
          isPriorRevokedBinding(t.binding_id));
      const matches = targets
        .filter(
          (t) =>
            t.provider === provider &&
            t.token_sha256 === tokenSha &&
            (t.status === "invalidated" ||
              t.status_reason === "token_rotated" ||
              ((t.driver_id === driverId || t.device_id === deviceId) &&
                isSplitSlotHistoryCandidate(t) &&
                !hasCurrentCustody &&
                ((t.driver_id === driverId && t.device_id === deviceId) ||
                  hasEstablishedAlternative ||
                  hasOtherActiveBindingHolder)) ||
              (t.driver_id === driverId &&
                t.device_id === deviceId &&
                t.status === "revoked" &&
                t.status_reason === "driver_unregistered" &&
                !hasExplicitKey)),
        )
        .sort(
          (a, b) =>
            (a.status === "invalidated" ? 0 : 1) -
            (b.status === "invalidated" ? 0 : 1),
        );
      const match = matches[0];
      return {
        command: "SELECT",
        oid: 0,
        fields: [],
        rowCount: match ? 1 : 0,
        rows: match
          ? [{ status: match.status, status_reason: match.status_reason }]
          : [],
      };
    }

    if (sql.startsWith("INSERT INTO iam.driver_push_registration_requests")) {
      const [
        driverId,
        bindingId,
        requestId,
        requestFingerprint,
        targetId,
        provider,
        tokenSha,
      ] = values as [string, string, string, string, string, "fcm_v1", string];
      if (
        registrationRequests.some(
          (r) => r.driver_id === driverId && r.request_id === requestId,
        )
      ) {
        throw Object.assign(new Error("duplicate registration request"), {
          code: "23505",
        });
      }
      registrationRequests.push({
        driver_id: driverId,
        binding_id: bindingId,
        request_id: requestId,
        request_fingerprint: requestFingerprint,
        target_id: targetId,
        provider,
        token_sha256: tokenSha,
        created_at: nextNow(),
      });
      return { command: "INSERT", oid: 0, fields: [], rowCount: 1, rows: [] };
    }

    if (
      sql.startsWith("UPDATE iam.driver_push_device_targets SET platform = $2")
    ) {
      const [targetId, platform, appId, appVersion] = values as [
        string,
        "ios" | "android",
        string,
        string,
      ];
      const target = targets.find(
        (t) => t.target_id === targetId && t.status === "active",
      );
      if (!target) {
        return { command: "UPDATE", oid: 0, fields: [], rowCount: 0, rows: [] };
      }
      const now = nextNow();
      target.platform = platform;
      target.app_id = appId;
      target.app_version = appVersion;
      target.last_seen_at = now;
      target.updated_at = now;
      return {
        command: "UPDATE",
        oid: 0,
        fields: [],
        rowCount: 1,
        rows: [projectSafe(target)],
      };
    }

    if (
      sql.includes(
        "FROM iam.driver_push_device_targets WHERE binding_id = $1 AND status = 'active'",
      )
    ) {
      const bindingId = values[0] as string;
      const matches = targets
        .filter((t) => t.binding_id === bindingId && t.status === "active")
        .map(projectSafe);
      return {
        command: "SELECT",
        oid: 0,
        fields: [],
        rowCount: matches.length,
        rows: matches,
      };
    }

    if (sql.includes("AND token_sha256 <> $4")) {
      const [driverId, deviceId, provider, tokenSha] = values as [
        string,
        string,
        string,
        string,
      ];
      const now = nextNow();
      for (const t of targets) {
        if (
          t.driver_id === driverId &&
          t.device_id === deviceId &&
          t.provider === provider &&
          t.token_sha256 !== tokenSha &&
          (t.status === "active" ||
            (t.status === "revoked" &&
              t.status_reason === "driver_unregistered"))
        ) {
          t.status = "revoked";
          t.status_reason = "token_rotated";
          t.revoked_at ??= now;
          t.updated_at = now;
        }
      }
      return { command: "UPDATE", oid: 0, fields: [], rowCount: 0, rows: [] };
    }

    if (sql.includes("status_reason = 'binding_superseded'")) {
      const [provider, tokenSha, driverId, deviceId] = values as [
        string,
        string,
        string,
        string,
      ];
      const now = nextNow();
      let count = 0;
      for (const t of targets) {
        const isPriorRevoked = bindings.some(
          (b) =>
            b.binding_id === t.binding_id &&
            (b.status !== "active" || b.revoked_at !== null),
        );
        if (
          isPriorRevoked &&
          t.provider === provider &&
          t.token_sha256 !== tokenSha &&
          (t.driver_id === driverId || t.device_id === deviceId) &&
          !(t.driver_id === driverId && t.device_id === deviceId) &&
          (t.status === "active" ||
            (t.status === "revoked" &&
              t.status_reason === "driver_unregistered"))
        ) {
          t.status = "revoked";
          t.status_reason = "binding_superseded";
          t.revoked_at ??= now;
          t.updated_at = now;
          count += 1;
        }
      }
      return {
        command: "UPDATE",
        oid: 0,
        fields: [],
        rowCount: count,
        rows: [],
      };
    }

    if (sql.includes("AND (driver_id <> $3 OR device_id <> $4)")) {
      const [provider, tokenSha, driverId, deviceId] = values as [
        string,
        string,
        string,
        string,
      ];
      for (const t of targets) {
        if (
          t.provider === provider &&
          t.token_sha256 === tokenSha &&
          (t.driver_id !== driverId || t.device_id !== deviceId) &&
          t.status === "revoked" &&
          t.status_reason === "driver_unregistered"
        ) {
          t.status_reason = "token_rebound";
          t.updated_at = nextNow();
        }
      }
      return { command: "UPDATE", oid: 0, fields: [], rowCount: 0, rows: [] };
    }

    if (sql.includes("status_reason = 'token_rotated'")) {
      const bindingId = values[0] as string;
      const now = nextNow();
      for (const t of targets) {
        if (t.binding_id === bindingId && t.status === "active") {
          t.status = "revoked";
          t.status_reason = "token_rotated";
          t.revoked_at = now;
          t.updated_at = now;
        }
      }
      return { command: "UPDATE", oid: 0, fields: [], rowCount: 0, rows: [] };
    }

    if (sql.includes("status_reason = 'token_rebound'")) {
      const [provider, tokenSha] = values as [string, string];
      const now = nextNow();
      for (const t of targets) {
        if (
          t.provider === provider &&
          t.token_sha256 === tokenSha &&
          t.status === "active"
        ) {
          t.status = "revoked";
          t.status_reason = "token_rebound";
          t.revoked_at = now;
          t.updated_at = now;
        }
      }
      return { command: "UPDATE", oid: 0, fields: [], rowCount: 0, rows: [] };
    }

    if (sql.startsWith("INSERT INTO iam.driver_push_device_targets")) {
      const [
        driverId,
        bindingId,
        deviceId,
        platform,
        provider,
        appId,
        appVersion,
        token,
        tokenSha,
      ] = values as [
        string,
        string,
        string,
        "ios" | "android",
        "fcm_v1",
        string,
        string,
        string,
        string,
      ];
      const now = nextNow();
      const row: FakeTargetRow = {
        target_id: randomUUID(),
        driver_id: driverId,
        binding_id: bindingId,
        device_id: deviceId,
        platform,
        provider,
        app_id: appId,
        app_version: appVersion,
        token,
        token_sha256: tokenSha,
        status: "active",
        status_reason: null,
        registered_at: now,
        last_seen_at: now,
        revoked_at: null,
        invalidated_at: null,
        created_at: now,
        updated_at: now,
      };
      targets.push(row);
      return {
        command: "INSERT",
        oid: 0,
        fields: [],
        rowCount: 1,
        rows: [projectSafe(row)],
      };
    }

    if (
      sql.startsWith(
        "UPDATE iam.driver_push_device_targets SET status = 'revoked', status_reason = $3",
      )
    ) {
      const [driverId, bindingId, reason] = values as [string, string, string];
      const now = nextNow();
      const updated: QueryResultRow[] = [];
      for (const t of targets) {
        if (
          t.driver_id === driverId &&
          t.binding_id === bindingId &&
          t.status === "active"
        ) {
          t.status = "revoked";
          t.status_reason = reason;
          t.revoked_at = now;
          t.updated_at = now;
          updated.push({
            target_id: t.target_id,
            binding_id: t.binding_id,
            device_id: t.device_id,
            revoked_at: now,
          });
        }
      }
      return {
        command: "UPDATE",
        oid: 0,
        fields: [],
        rowCount: updated.length,
        rows: updated,
      };
    }

    if (sql.includes("SET status = 'invalidated'")) {
      const [driverId, bindingId, deviceId, tokenSha, statusReason] =
        values as [string, string, string, string, string];
      const originProviders = new Set(
        targets
          .filter(
            (o) =>
              o.driver_id === driverId &&
              o.binding_id === bindingId &&
              o.device_id === deviceId &&
              o.token_sha256 === tokenSha,
          )
          .map((o) => o.provider),
      );
      const now = nextNow();
      let count = 0;
      for (const t of targets) {
        if (
          originProviders.has(t.provider) &&
          t.token_sha256 === tokenSha &&
          t.status !== "invalidated" &&
          t.invalidated_at === null &&
          ((t.driver_id === driverId &&
            t.binding_id === bindingId &&
            t.device_id === deviceId) ||
            t.status === "active")
        ) {
          t.status = "invalidated";
          t.status_reason = statusReason;
          t.invalidated_at = now;
          t.updated_at = now;
          count += 1;
        }
      }
      return {
        command: "UPDATE",
        oid: 0,
        fields: [],
        rowCount: count,
        rows: [],
      };
    }

    if (sql.includes("AND t.device_id = $2 AND t.binding_id = $3")) {
      const [driverId, deviceId, bindingId] = values as [
        string,
        string,
        string,
      ];
      for (const t of targets) {
        if (
          t.driver_id === driverId &&
          t.device_id === deviceId &&
          t.binding_id === bindingId &&
          t.status === "active" &&
          t.revoked_at === null &&
          t.invalidated_at === null
        ) {
          const b = bindings.find(
            (row) =>
              row.binding_id === t.binding_id &&
              row.driver_id === t.driver_id &&
              row.device_id === t.device_id &&
              row.status === "active" &&
              row.revoked_at === null,
          );
          if (b) {
            return {
              command: "SELECT",
              oid: 0,
              fields: [],
              rowCount: 1,
              rows: [projectDelivery(t, b)],
            };
          }
        }
      }
      return { command: "SELECT", oid: 0, fields: [], rowCount: 0, rows: [] };
    }

    if (sql.includes("FROM iam.driver_push_device_targets t JOIN")) {
      const driverId = values[0] as string;
      const rows = targets.flatMap((t) => {
        const b = bindings.find(
          (row) =>
            row.binding_id === t.binding_id &&
            row.driver_id === t.driver_id &&
            row.device_id === t.device_id &&
            row.status === "active" &&
            row.revoked_at === null,
        );
        if (
          !b ||
          t.driver_id !== driverId ||
          t.status !== "active" ||
          t.revoked_at !== null ||
          t.invalidated_at !== null
        ) {
          return [];
        }
        return [projectDelivery(t, b)];
      });
      return {
        command: "SELECT",
        oid: 0,
        fields: [],
        rowCount: rows.length,
        rows,
      };
    }

    throw new Error(`Unhandled resolution mock SQL: ${sql}`);
  }

  const database = {
    isEnabled: () => true,
    query: vi.fn(async (sql: string, values?: readonly unknown[]) =>
      execSql(sql, values),
    ),
    connect: vi.fn(async () => {
      let releaseLock: (() => void) | null = null;
      let snapshot: FakeTargetRow[] | null = null;
      let requestSnapshot: FakeRegistrationRequestRow[] | null = null;
      const client = {
        query: vi.fn(async (rawSql: string, values?: readonly unknown[]) => {
          const sql = rawSql.replace(/\s+/g, " ").trim();
          if (sql === "BEGIN") {
            return {
              command: "BEGIN",
              oid: 0,
              fields: [],
              rowCount: 0,
              rows: [],
            };
          }
          if (sql.startsWith("SELECT pg_advisory_xact_lock")) {
            const prev = lockChain;
            let done!: () => void;
            lockChain = new Promise<void>((resolve) => {
              done = resolve;
            });
            await prev;
            releaseLock = done;
            snapshot = targets.map((t) => ({ ...t }));
            requestSnapshot = registrationRequests.map((r) => ({ ...r }));
            return {
              command: "SELECT",
              oid: 0,
              fields: [],
              rowCount: 1,
              rows: [{ pg_advisory_xact_lock: "" }],
            };
          }
          if (sql === "COMMIT") {
            snapshot = null;
            requestSnapshot = null;
            releaseLock?.();
            releaseLock = null;
            return {
              command: "COMMIT",
              oid: 0,
              fields: [],
              rowCount: 0,
              rows: [],
            };
          }
          if (sql === "ROLLBACK") {
            if (snapshot) {
              targets = snapshot;
              snapshot = null;
            }
            if (requestSnapshot) {
              registrationRequests = requestSnapshot;
              requestSnapshot = null;
            }
            releaseLock?.();
            releaseLock = null;
            return {
              command: "ROLLBACK",
              oid: 0,
              fields: [],
              rowCount: 0,
              rows: [],
            };
          }
          return execSql(rawSql, values);
        }),
        release: vi.fn(() => {
          releaseLock?.();
          releaseLock = null;
        }),
      };
      return client as unknown as PoolClient;
    }),
  } as unknown as DatabaseService;

  return {
    database,
    getTargets: () => targets.map((t) => ({ ...t })),
    revokeBinding: (bindingId: string) => {
      const b = bindings.find((row) => row.binding_id === bindingId);
      if (b) {
        b.status = "revoked";
        b.revoked_at = nextNow();
        b.updated_at = b.revoked_at;
      }
    },
    addBinding: (binding: FakeBindingRow) => bindings.push({ ...binding }),
  };
}

function createDeliveryHarness(
  options: {
    onBeforeTokenFetch?: () => Promise<void> | void;
    fcmStatus?: number;
    fcmBody?: Record<string, unknown>;
  } = {},
) {
  const mockDb = createResolutionMockDb([
    {
      binding_id: BINDING_1,
      driver_id: DRIVER_ID,
      device_id: DEVICE_1,
      status: "active",
      revoked_at: null,
      created_at: "2026-12-20T00:00:00.000Z",
      updated_at: "2026-12-20T00:00:00.000Z",
    },
    {
      binding_id: BINDING_2,
      driver_id: OTHER_DRIVER_ID,
      device_id: DEVICE_2,
      status: "active",
      revoked_at: null,
      created_at: "2026-12-20T00:00:00.000Z",
      updated_at: "2026-12-20T00:00:00.000Z",
    },
  ]);

  const auditService = new AuditNotificationService();
  const profileService = new DriverProfileService(auditService);
  profileService.recordDeviceBinding(DRIVER_ID, {
    bindingId: BINDING_1,
    deviceId: DEVICE_1,
    deviceLabel: "Driver iOS",
    status: "active",
    issuedAt: "2026-12-20T00:00:00.000Z",
    refreshedAt: "2026-12-20T00:00:00.000Z",
    revokedAt: null,
  });
  profileService.recordDeviceBinding(OTHER_DRIVER_ID, {
    bindingId: BINDING_2,
    deviceId: DEVICE_2,
    deviceLabel: "Driver Android",
    status: "active",
    issuedAt: "2026-12-20T00:00:00.000Z",
    refreshedAt: "2026-12-20T00:00:00.000Z",
    revokedAt: null,
  });

  const repository = new DriverPushTargetRepository(mockDb.database);
  const regService = new DriverPushRegistrationService(
    repository,
    auditService,
  );
  const controller = new DriverPushRegistrationController(regService);

  const sentTokens: string[] = [];
  let nextFcmResponse: { status: number; body: Record<string, unknown> } = {
    status: options.fcmStatus ?? 200,
    body: options.fcmBody ?? {
      name: `projects/${FCM_PROJECT_ID}/messages/msg-1`,
    },
  };

  const fcmFetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body)) as {
      message: { token: string };
    };
    sentTokens.push(parsed.message.token);
    return new Response(JSON.stringify(nextFcmResponse.body), {
      status: nextFcmResponse.status,
      headers: { "content-type": "application/json" },
    });
  });

  const tokenProvider = {
    accessToken: vi.fn(async () => {
      await options.onBeforeTokenFetch?.();
      return ACCESS_TOKEN;
    }),
    identityToken: vi.fn(),
  };

  const provider = new FcmDriverPushProvider(
    tokenProvider as unknown as GoogleMetadataTokens,
    fcmFetch as unknown as typeof fetch,
  );
  const pushService = new DriverPushService(
    provider,
    profileService,
    auditService,
    repository,
  );

  return {
    mockDb,
    repository,
    profileService,
    controller,
    pushService,
    fcmFetch,
    tokenProvider,
    sentTokens,
    setNextFcmResponse: (status: number, body: Record<string, unknown>) => {
      nextFcmResponse = { status, body };
    },
  };
}

function addThirdBindingHarness() {
  const mockDb = createResolutionMockDb([
    {
      binding_id: BINDING_1,
      driver_id: DRIVER_ID,
      device_id: DEVICE_1,
      status: "active",
      revoked_at: null,
      created_at: "2026-12-20T00:00:00.000Z",
      updated_at: "2026-12-20T00:00:00.000Z",
    },
    {
      binding_id: BINDING_2,
      driver_id: OTHER_DRIVER_ID,
      device_id: DEVICE_2,
      status: "active",
      revoked_at: null,
      created_at: "2026-12-20T00:00:00.000Z",
      updated_at: "2026-12-20T00:00:00.000Z",
    },
    {
      binding_id: "drvbind-res-003",
      driver_id: "drv-demo-003",
      device_id: "ios-res-003",
      status: "active",
      revoked_at: null,
      created_at: "2026-12-20T00:00:00.000Z",
      updated_at: "2026-12-20T00:00:00.000Z",
    },
  ]);
  const repository = new DriverPushTargetRepository(mockDb.database);
  const regService = new DriverPushRegistrationService(repository);
  const controller = new DriverPushRegistrationController(regService);
  return { mockDb, repository, controller };
}

describe("DriverPushTargetRepository & DriverProfileModule resolution (offline)", () => {
  beforeEach(() => {
    vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
    vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, FCM_PROJECT_ID);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("wires DriverPushRegistrationController and DRIVER_PUSH_TARGET_RESOLVER inside DriverProfileModule", async () => {
    expect(DRIVER_PUSH_FCM_ENABLED_DEFAULT).toBe(false);
    vi.stubEnv("DATABASE_URL", "postgresql://stub:stub@127.0.0.1:1/stub");

    const app = await NestFactory.createApplicationContext(
      DriverProfileModule,
      { logger: false, abortOnError: false },
    );
    try {
      const resolver = app.get(DRIVER_PUSH_TARGET_RESOLVER);
      expect(resolver).toBeInstanceOf(DriverPushTargetRepository);

      const controllers =
        (Reflect.getMetadata(
          MODULE_METADATA.CONTROLLERS,
          DriverProfileModule,
        ) as Array<new (...args: unknown[]) => unknown>) ?? [];
      const paths = controllers.map(
        (ctrl) => Reflect.getMetadata("path", ctrl) as string,
      );
      expect(paths).toContain("driver/profile/push-devices");
    } finally {
      await app.close();
    }

    // Without DATABASE_URL, resolver stays undefined (no in-memory fallback).
    vi.stubEnv("DATABASE_URL", undefined);
    const appNoDb = await NestFactory.createApplicationContext(
      DriverProfileModule,
      { logger: false, abortOnError: false },
    );
    try {
      expect(appNoDb.get(DRIVER_PUSH_TARGET_RESOLVER)).toBeUndefined();
    } finally {
      await appNoDb.close();
    }
  });

  it("keeps default-off flag closed with zero fetch calls even when targets exist", async () => {
    vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, undefined);
    const harness = createDeliveryHarness();

    await harness.controller.registerPushDevice(makeIdentity(), {
      platform: "ios",
      provider: "fcm_v1",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    });

    const instruction = makeIncidentHoldInstruction();
    const result = await harness.pushService.sendUrgentInstruction({
      driverId: DRIVER_ID,
      instruction,
      resolveLatestInstruction: async () => ({ instruction }),
    });

    expect(result).toMatchObject({
      status: "blocked",
      reason: "configuration_blocked",
    });
    expect(harness.fcmFetch).not.toHaveBeenCalled();
    expect(harness.tokenProvider.accessToken).not.toHaveBeenCalled();
  });

  it("delivers only to current active token after rotation and blocks after DELETE or binding revocation", async () => {
    const harness = createDeliveryHarness();
    const identity = makeIdentity();

    await harness.controller.registerPushDevice(identity, {
      platform: "ios",
      provider: "fcm_v1",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    });
    await harness.controller.registerPushDevice(identity, {
      platform: "ios",
      provider: "fcm_v1",
      appId: "tw.smarttransport.driver",
      appVersion: "1.1.0",
      token: TOKEN_2,
    });

    const instruction = makeIncidentHoldInstruction();
    const send1 = await harness.pushService.sendUrgentInstruction({
      driverId: DRIVER_ID,
      instruction,
      resolveLatestInstruction: async () => ({ instruction }),
    });
    expect(send1.status).toBe("accepted");
    expect(harness.sentTokens).toEqual([TOKEN_2]);

    // Unregistering via DELETE prevents subsequent resolution and delivery.
    await harness.controller.unregisterPushDevice(identity, BINDING_1);
    const send2 = await harness.pushService.sendUrgentInstruction({
      driverId: DRIVER_ID,
      instruction,
      resolveLatestInstruction: async () => ({ instruction }),
    });
    expect(send2).toMatchObject({
      status: "rejected",
      reason: "no_active_device",
    });
    expect(harness.sentTokens).toEqual([TOKEN_2]);

    // A new registration after DELETE must carry a fresh explicit intent key.
    await harness.controller.registerPushDevice(
      identity,
      {
        platform: "ios",
        provider: "fcm_v1",
        appId: "tw.smarttransport.driver",
        appVersion: "1.2.0",
        token: TOKEN_2,
      },
      "fresh-after-delete",
    );
    harness.mockDb.revokeBinding(BINDING_1);
    expect(await harness.repository.resolveActiveTargets(DRIVER_ID)).toEqual(
      [],
    );
    expect(
      await harness.repository.findTargetForValidation(
        DRIVER_ID,
        DEVICE_1,
        BINDING_1,
      ),
    ).toBeNull();

    const send3 = await harness.pushService.sendUrgentInstruction({
      driverId: DRIVER_ID,
      instruction,
      resolveLatestInstruction: async () => ({ instruction }),
    });
    expect(send3).toMatchObject({
      status: "rejected",
      reason: "no_active_device",
    });
    expect(harness.sentTokens).toEqual([TOKEN_2]);
  });

  it("aborts delivery with zero FCM POST when token rotates or binding revokes during metadata fetch", async () => {
    let rotateDuringFetch = true;
    const harness = createDeliveryHarness({
      onBeforeTokenFetch: async () => {
        if (rotateDuringFetch) {
          rotateDuringFetch = false;
          await harness.controller.registerPushDevice(makeIdentity(), {
            platform: "ios",
            provider: "fcm_v1",
            appId: "tw.smarttransport.driver",
            appVersion: "2.0.0",
            token: TOKEN_2,
          });
        }
      },
    });

    await harness.controller.registerPushDevice(makeIdentity(), {
      platform: "ios",
      provider: "fcm_v1",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    });

    const instruction = makeIncidentHoldInstruction();
    const result = await harness.pushService.sendUrgentInstruction({
      driverId: DRIVER_ID,
      instruction,
      resolveLatestInstruction: async () => ({ instruction }),
    });

    expect(result).toMatchObject({
      status: "rejected",
      reason: "ineligible_before_send",
      acceptedMessageIds: [],
    });
    expect(harness.fcmFetch).not.toHaveBeenCalled();

    // Binding revoked during metadata fetch also aborts with zero FCM POST.
    let revokeDuringFetch = true;
    const harness2 = createDeliveryHarness({
      onBeforeTokenFetch: () => {
        if (revokeDuringFetch) {
          revokeDuringFetch = false;
          harness2.mockDb.revokeBinding(BINDING_1);
        }
      },
    });
    await harness2.controller.registerPushDevice(makeIdentity(), {
      platform: "ios",
      provider: "fcm_v1",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    });
    const res2 = await harness2.pushService.sendUrgentInstruction({
      driverId: DRIVER_ID,
      instruction,
      resolveLatestInstruction: async () => ({ instruction }),
    });
    expect(res2).toMatchObject({
      status: "rejected",
      reason: "ineligible_before_send",
    });
    expect(harness2.fcmFetch).not.toHaveBeenCalled();
  });

  it("preserves newer active token when a delayed provider_invalid receipt arrives for an old token", async () => {
    const harness = createDeliveryHarness();
    const identity = makeIdentity();

    await harness.controller.registerPushDevice(identity, {
      platform: "ios",
      provider: "fcm_v1",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    });
    await harness.controller.registerPushDevice(identity, {
      platform: "ios",
      provider: "fcm_v1",
      appId: "tw.smarttransport.driver",
      appVersion: "1.1.0",
      token: TOKEN_2,
    });

    // Delayed invalidation for TOKEN_1 must not affect active TOKEN_2.
    await harness.repository.invalidateTarget({
      driverId: DRIVER_ID,
      bindingId: BINDING_1,
      deviceId: DEVICE_1,
      tokenSha256: sha256(TOKEN_1),
      reason: "provider_invalid",
      errorCode: "UNREGISTERED",
    });

    const active = await harness.repository.resolveActiveTargets(DRIVER_ID);
    expect(active).toHaveLength(1);
    expect(active[0]!.tokenSha256).toBe(sha256(TOKEN_2));

    // Active UNREGISTERED response invalidates TOKEN_2 and blocks subsequent send.
    harness.setNextFcmResponse(404, {
      error: {
        status: "NOT_FOUND",
        details: [
          {
            "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
            errorCode: "UNREGISTERED",
          },
        ],
      },
    });
    const instruction = makeIncidentHoldInstruction();
    const invalidatedSend = await harness.pushService.sendUrgentInstruction({
      driverId: DRIVER_ID,
      instruction,
      resolveLatestInstruction: async () => ({ instruction }),
    });
    expect(invalidatedSend.invalidatedDevices).toHaveLength(1);
    expect(invalidatedSend.invalidatedDevices[0]!.tokenSha256).toBe(
      sha256(TOKEN_2),
    );
    expect(await harness.repository.resolveActiveTargets(DRIVER_ID)).toEqual(
      [],
    );
  });

  it("does not restore rotated old token when the original POST is replayed", async () => {
    const harness = createDeliveryHarness();
    const identity = makeIdentity();
    const firstBody = {
      platform: "ios",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };

    const first = await harness.controller.registerPushDevice(
      identity,
      firstBody,
      "req-1",
    );
    await harness.controller.registerPushDevice(
      identity,
      {
        platform: "ios",
        appId: "tw.smarttransport.driver",
        appVersion: "1.0.0",
        token: TOKEN_2,
      },
      "req-2",
    );

    const beforeReplay =
      await harness.repository.resolveActiveTargets(DRIVER_ID);
    expect(beforeReplay.map((t) => t.tokenSha256)).toEqual([sha256(TOKEN_2)]);

    const replayed = await harness.controller.registerPushDevice(
      identity,
      firstBody,
      "req-1",
    );
    expect(replayed.data.targetId).toBe(first.data.targetId);
    expect(replayed.data.status).toBe("revoked");
    expect(replayed.data.statusReason).toBe("token_rotated");

    const afterReplay =
      await harness.repository.resolveActiveTargets(DRIVER_ID);
    expect(afterReplay.map((t) => t.tokenSha256)).toEqual([sha256(TOKEN_2)]);

    const instruction = makeIncidentHoldInstruction();
    const result = await harness.pushService.sendUrgentInstruction({
      driverId: DRIVER_ID,
      instruction,
      resolveLatestInstruction: async () => ({ instruction }),
    });
    expect(result.status).toBe("accepted");
    expect(harness.sentTokens).toEqual([TOKEN_2]);
    expect(harness.sentTokens).not.toContain(TOKEN_1);
  });

  it("does not restore invalidated token when the original POST is replayed", async () => {
    const harness = createDeliveryHarness();
    const identity = makeIdentity();
    const firstBody = {
      platform: "ios",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };

    const first = await harness.controller.registerPushDevice(
      identity,
      firstBody,
      "req-1",
    );
    await harness.repository.invalidateTarget({
      driverId: DRIVER_ID,
      bindingId: BINDING_1,
      deviceId: DEVICE_1,
      tokenSha256: sha256(TOKEN_1),
      reason: "provider_invalid",
      errorCode: "UNREGISTERED",
    });

    expect(await harness.repository.resolveActiveTargets(DRIVER_ID)).toEqual(
      [],
    );

    const replayed = await harness.controller.registerPushDevice(
      identity,
      firstBody,
      "req-1",
    );
    expect(replayed.data.targetId).toBe(first.data.targetId);
    expect(replayed.data.status).toBe("invalidated");

    expect(await harness.repository.resolveActiveTargets(DRIVER_ID)).toEqual(
      [],
    );

    const instruction = makeIncidentHoldInstruction();
    const result = await harness.pushService.sendUrgentInstruction({
      driverId: DRIVER_ID,
      instruction,
      resolveLatestInstruction: async () => ({ instruction }),
    });
    expect(result).toMatchObject({
      status: "rejected",
      reason: "no_active_device",
    });
    expect(harness.sentTokens).not.toContain(TOKEN_1);
    expect(harness.sentTokens).toEqual([]);
  });

  it("does not hijack rebound token back to previous driver when old POST is replayed", async () => {
    const harness = createDeliveryHarness();
    const identityA = makeIdentity(DRIVER_ID, BINDING_1);
    const identityB = makeIdentity(OTHER_DRIVER_ID, BINDING_2);
    const firstBody = {
      platform: "ios",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };

    const first = await harness.controller.registerPushDevice(
      identityA,
      firstBody,
      "req-1",
    );
    await harness.controller.registerPushDevice(identityB, firstBody, "req-2");

    expect(await harness.repository.resolveActiveTargets(DRIVER_ID)).toEqual(
      [],
    );
    const driverBTargetsBefore =
      await harness.repository.resolveActiveTargets(OTHER_DRIVER_ID);
    expect(driverBTargetsBefore.map((t) => t.tokenSha256)).toEqual([
      sha256(TOKEN_1),
    ]);

    const replayed = await harness.controller.registerPushDevice(
      identityA,
      firstBody,
      "req-1",
    );
    expect(replayed.data.targetId).toBe(first.data.targetId);
    expect(replayed.data.status).toBe("revoked");
    expect(replayed.data.statusReason).toBe("token_rebound");

    expect(await harness.repository.resolveActiveTargets(DRIVER_ID)).toEqual(
      [],
    );
    const driverBTargetsAfter =
      await harness.repository.resolveActiveTargets(OTHER_DRIVER_ID);
    expect(driverBTargetsAfter.map((t) => t.tokenSha256)).toEqual([
      sha256(TOKEN_1),
    ]);

    const instruction = makeIncidentHoldInstruction(DRIVER_ID);
    const result = await harness.pushService.sendUrgentInstruction({
      driverId: DRIVER_ID,
      instruction,
      resolveLatestInstruction: async () => ({ instruction }),
    });
    expect(result).toMatchObject({
      status: "rejected",
      reason: "no_active_device",
    });
    expect(harness.sentTokens).not.toContain(TOKEN_1);
    expect(harness.sentTokens).toEqual([]);
  });

  it("rejects stale tokens with 409 even with new or omitted requestId after rotation, invalidation, or rebind", async () => {
    // (a) After rotation on same binding.
    const hRotate = createDeliveryHarness();
    const idA = makeIdentity(DRIVER_ID, BINDING_1);
    const body1 = {
      platform: "ios",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };
    await hRotate.controller.registerPushDevice(idA, body1, "req-rot-1");
    await hRotate.controller.registerPushDevice(
      idA,
      { ...body1, token: TOKEN_2 },
      "req-rot-2",
    );
    await expect(
      hRotate.controller.registerPushDevice(idA, body1, "req-rot-new"),
    ).rejects.toMatchObject({
      code: "DRIVER_PUSH_TOKEN_STALE",
    });
    await expect(
      hRotate.controller.registerPushDevice(idA, body1),
    ).rejects.toMatchObject({
      code: "DRIVER_PUSH_TOKEN_STALE",
    });
    expect(
      (await hRotate.repository.resolveActiveTargets(DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_2)]);

    // (b) After provider invalidation: rejected for original AND another driver.
    const hInv = createDeliveryHarness();
    const idB = makeIdentity(OTHER_DRIVER_ID, BINDING_2);
    await hInv.controller.registerPushDevice(idA, body1, "req-inv-1");
    await hInv.repository.invalidateTarget({
      driverId: DRIVER_ID,
      bindingId: BINDING_1,
      deviceId: DEVICE_1,
      tokenSha256: sha256(TOKEN_1),
      reason: "provider_invalid",
      errorCode: "UNREGISTERED",
    });
    await expect(
      hInv.controller.registerPushDevice(idA, body1, "req-inv-new"),
    ).rejects.toMatchObject({
      code: "DRIVER_PUSH_TOKEN_STALE",
    });
    await expect(
      hInv.controller.registerPushDevice(idB, body1, "req-inv-other"),
    ).rejects.toMatchObject({
      code: "DRIVER_PUSH_TOKEN_STALE",
    });
    expect(await hInv.repository.resolveActiveTargets(DRIVER_ID)).toEqual([]);
    expect(await hInv.repository.resolveActiveTargets(OTHER_DRIVER_ID)).toEqual(
      [],
    );

    // (c) After rebind to B: A cannot reclaim with a new requestId,
    // while legitimate rebind to a fresh binding C still succeeds.
    const hRebind = addThirdBindingHarness();
    const idC = makeIdentity("drv-demo-003", "drvbind-res-003");
    await hRebind.controller.registerPushDevice(idA, body1, "req-reb-1");
    await hRebind.controller.registerPushDevice(idB, body1, "req-reb-2");
    await expect(
      hRebind.controller.registerPushDevice(idA, body1, "req-reb-stale"),
    ).rejects.toMatchObject({
      code: "DRIVER_PUSH_TOKEN_STALE",
    });
    expect(
      (await hRebind.repository.resolveActiveTargets(OTHER_DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_1)]);

    const reboundToC = await hRebind.controller.registerPushDevice(
      idC,
      body1,
      "req-reb-3",
    );
    expect(reboundToC.data.driverId).toBe("drv-demo-003");
    expect(
      await hRebind.repository.resolveActiveTargets(OTHER_DRIVER_ID),
    ).toEqual([]);
    expect(
      (await hRebind.repository.resolveActiveTargets("drv-demo-003")).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_1)]);
  });

  it("blocks delayed replay after DELETE while permitting a fresh re-registration", async () => {
    const harness = createDeliveryHarness();
    const identity = makeIdentity();
    const body1 = {
      platform: "ios",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };

    const first = await harness.controller.registerPushDevice(
      identity,
      body1,
      "req-del-reg-1",
    );
    await harness.controller.unregisterPushDevice(identity, BINDING_1);
    expect(await harness.repository.resolveActiveTargets(DRIVER_ID)).toEqual(
      [],
    );

    const replayed = await harness.controller.registerPushDevice(
      identity,
      body1,
      "req-del-reg-1",
    );
    expect(replayed.data.targetId).toBe(first.data.targetId);
    expect(replayed.data.status).toBe("revoked");
    expect(replayed.data.statusReason).toBe("driver_unregistered");
    expect(await harness.repository.resolveActiveTargets(DRIVER_ID)).toEqual(
      [],
    );

    const fresh = await harness.controller.registerPushDevice(
      identity,
      body1,
      "req-del-reg-2",
    );
    expect(fresh.data.targetId).not.toBe(first.data.targetId);
    expect(fresh.data.status).toBe("active");
    expect(
      (await harness.repository.resolveActiveTargets(DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_1)]);
  });

  for (const scenario of ["delete", "rotate", "rebind"] as const) {
    it(`rejects headerless delayed POST after DELETE (${scenario}) without restoring A's old token`, async () => {
      const h = createDeliveryHarness();
      const idA = makeIdentity();
      const body = {
        platform: "ios",
        appId: "tw.smarttransport.driver",
        appVersion: "1.0.0",
        token: TOKEN_1,
      };
      await h.controller.registerPushDevice(idA, body);
      await h.controller.unregisterPushDevice(idA, BINDING_1);
      if (scenario === "rotate") {
        // A distinct token is a fresh registration even without a request key.
        await h.controller.registerPushDevice(idA, { ...body, token: TOKEN_2 });
      } else if (scenario === "rebind") {
        await h.controller.registerPushDevice(
          makeIdentity(OTHER_DRIVER_ID, BINDING_2),
          body,
        );
      }
      const beforeA = await h.repository.resolveActiveTargets(DRIVER_ID);
      const beforeB = await h.repository.resolveActiveTargets(OTHER_DRIVER_ID);
      expect(beforeA.map((t) => t.tokenSha256)).toEqual(
        scenario === "rotate" ? [sha256(TOKEN_2)] : [],
      );
      expect(beforeB.map((t) => t.tokenSha256)).toEqual(
        scenario === "rebind" ? [sha256(TOKEN_1)] : [],
      );
      await expect(
        h.controller.registerPushDevice(idA, body),
      ).rejects.toMatchObject({
        code: "DRIVER_PUSH_TOKEN_STALE",
      });
      expect(await h.repository.resolveActiveTargets(DRIVER_ID)).toEqual(
        beforeA,
      );
      expect(await h.repository.resolveActiveTargets(OTHER_DRIVER_ID)).toEqual(
        beforeB,
      );
      const instruction = makeIncidentHoldInstruction();
      const result = await h.pushService.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction,
        resolveLatestInstruction: async () => ({ instruction }),
      });
      if (scenario === "rotate") {
        expect(result.status).toBe("accepted");
        expect(h.sentTokens).toEqual([TOKEN_2]);
      } else {
        expect(result).toMatchObject({
          status: "rejected",
          reason: "no_active_device",
        });
        expect(h.sentTokens).toEqual([]);
      }
      expect(h.sentTokens).not.toContain(TOKEN_1);
    });
  }

  async function replaceBinding(
    h: ReturnType<typeof createDeliveryHarness>,
    newBindingId: string,
  ) {
    h.mockDb.revokeBinding(BINDING_1);
    h.profileService.recordDeviceBindingRevocation(
      DRIVER_ID,
      BINDING_1,
      new Date().toISOString(),
    );
    const now = new Date().toISOString();
    h.mockDb.addBinding({
      binding_id: newBindingId,
      driver_id: DRIVER_ID,
      device_id: DEVICE_1,
      status: "active",
      revoked_at: null,
      created_at: now,
      updated_at: now,
    });
    h.profileService.recordDeviceBinding(DRIVER_ID, {
      bindingId: newBindingId,
      deviceId: DEVICE_1,
      deviceLabel: "Replacement",
      status: "active",
      issuedAt: now,
      refreshedAt: now,
      revokedAt: null,
    });
    return makeIdentity(DRIVER_ID, newBindingId);
  }

  it.each(["headerless", "keyed", "deleted"])(
    "rejects an older same-device token on replacement binding (%s)",
    async (scenario) => {
      const h = createDeliveryHarness();
      const body = {
        platform: "ios",
        appId: "tw.smarttransport.driver",
        appVersion: "1.0.0",
        token: TOKEN_1,
      };
      const oldIdentity = makeIdentity();
      await h.controller.registerPushDevice(oldIdentity, body);
      if (scenario === "deleted") {
        await h.controller.unregisterPushDevice(oldIdentity, BINDING_1);
      }
      const newIdentity = await replaceBinding(h, `drvbind-direct-${scenario}`);
      await h.controller.registerPushDevice(newIdentity, {
        ...body,
        token: TOKEN_2,
      });
      expect(
        (await h.repository.resolveActiveTargets(DRIVER_ID)).map(
          (t) => t.tokenSha256,
        ),
      ).toEqual([sha256(TOKEN_2)]);
      await expect(
        h.controller.registerPushDevice(
          newIdentity,
          body,
          scenario === "keyed" ? "fresh-req" : undefined,
          scenario === "keyed" ? "fresh-key" : undefined,
        ),
      ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
      expect(
        (await h.repository.resolveActiveTargets(DRIVER_ID)).map(
          (t) => t.tokenSha256,
        ),
      ).toEqual([sha256(TOKEN_2)]);
      const current = await h.controller.registerPushDevice(
        newIdentity,
        { ...body, token: TOKEN_2 },
        "retry-req",
        "retry-key",
      );
      expect(current.data.status).toBe("active");
      const instruction = makeIncidentHoldInstruction();
      expect(
        (
          await h.pushService.sendUrgentInstruction({
            driverId: DRIVER_ID,
            instruction,
            resolveLatestInstruction: async () => ({ instruction }),
          })
        ).status,
      ).toBe("accepted");
      expect(h.sentTokens).toEqual([TOKEN_2]);
    },
  );

  it("permits explicit re-registration after same-device transfer and DELETE", async () => {
    const h = createDeliveryHarness();
    const body = {
      platform: "ios",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };
    const oldIdentity = makeIdentity();
    await h.controller.registerPushDevice(oldIdentity, body);
    await h.controller.registerPushDevice(oldIdentity, {
      ...body,
      token: TOKEN_2,
    });
    const newBindingId = "drvbind-reenable";
    const newIdentity = await replaceBinding(h, newBindingId);
    await h.controller.registerPushDevice(newIdentity, {
      ...body,
      token: TOKEN_2,
    });
    expect(
      (await h.controller.unregisterPushDevice(newIdentity, newBindingId)).data
        .revoked,
    ).toBe(true);
    expect(await h.repository.resolveActiveTargets(DRIVER_ID)).toEqual([]);
    await expect(
      h.controller.registerPushDevice(newIdentity, { ...body, token: TOKEN_2 }),
    ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
    const current = await h.controller.registerPushDevice(
      newIdentity,
      { ...body, token: TOKEN_2 },
      "fresh-req",
      "fresh-key",
    );
    expect(current.data.status).toBe("active");
    const instruction = makeIncidentHoldInstruction();
    expect(
      (
        await h.pushService.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction,
          resolveLatestInstruction: async () => ({ instruction }),
        })
      ).status,
    ).toBe("accepted");
    expect(h.sentTokens).toEqual([TOKEN_2]);
  });

  it("transfers the same token without a key and re-enables it only with a new key after DELETE", async () => {
    const h = createDeliveryHarness();
    const body = {
      platform: "ios",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };
    await h.controller.registerPushDevice(makeIdentity(), body);
    const newBinding = "drvbind-same-token";
    const identity = await replaceBinding(h, newBinding);
    expect(
      (await h.controller.registerPushDevice(identity, body)).data.status,
    ).toBe("active");
    expect(
      (await h.controller.unregisterPushDevice(identity, newBinding)).data
        .revoked,
    ).toBe(true);
    await expect(
      h.controller.registerPushDevice(identity, body),
    ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
    expect(
      (
        await h.controller.registerPushDevice(
          identity,
          body,
          "new-intent",
          "new-intent-key",
        )
      ).data.status,
    ).toBe("active");
    expect(
      (await h.repository.resolveActiveTargets(DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_1)]);
  });

  it("does not let a prior owner reclaim a deleted rebound after another driver used it", async () => {
    const h = createDeliveryHarness();
    const body = {
      platform: "ios",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };
    const oldIdentity = makeIdentity();
    const otherIdentity = makeIdentity(OTHER_DRIVER_ID, BINDING_2);
    await h.controller.registerPushDevice(oldIdentity, body);
    const newBinding = "drvbind-cross-holder";
    const identity = await replaceBinding(h, newBinding);
    await h.controller.registerPushDevice(identity, body);
    await h.controller.unregisterPushDevice(identity, newBinding);
    await h.controller.registerPushDevice(otherIdentity, body);
    await h.controller.unregisterPushDevice(otherIdentity, BINDING_2);
    await expect(
      h.controller.registerPushDevice(identity, body, "new-request", "new-key"),
    ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
    expect(await h.repository.resolveActiveTargets(DRIVER_ID)).toEqual([]);
  });

  it("rejects a rotated token after the same driver/device gets a new V0078 binding", async () => {
    const h = createDeliveryHarness();
    const oldIdentity = makeIdentity();
    const body = {
      platform: "ios",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };
    await h.controller.registerPushDevice(oldIdentity, body);
    await h.controller.registerPushDevice(oldIdentity, {
      ...body,
      token: TOKEN_2,
    });
    h.mockDb.revokeBinding(BINDING_1);
    h.profileService.recordDeviceBindingRevocation(
      DRIVER_ID,
      BINDING_1,
      new Date().toISOString(),
    );
    const newBindingId = "drvbind-res-replaced";
    const now = new Date().toISOString();
    h.mockDb.addBinding({
      binding_id: newBindingId,
      driver_id: DRIVER_ID,
      device_id: DEVICE_1,
      status: "active",
      revoked_at: null,
      created_at: now,
      updated_at: now,
    });
    h.profileService.recordDeviceBinding(DRIVER_ID, {
      bindingId: newBindingId,
      deviceId: DEVICE_1,
      deviceLabel: "Driver iOS replacement",
      status: "active",
      issuedAt: now,
      refreshedAt: now,
      revokedAt: null,
    });
    const newIdentity = makeIdentity(DRIVER_ID, newBindingId);
    // The still-current token transfers to the new binding without a key.
    const moved = await h.controller.registerPushDevice(newIdentity, {
      ...body,
      token: TOKEN_2,
    });
    expect(moved.data.status).toBe("active");
    const before = await h.repository.resolveActiveTargets(DRIVER_ID);
    expect(before.map((target) => target.tokenSha256)).toEqual([
      sha256(TOKEN_2),
    ]);
    for (const key of [undefined, "fresh-old-token"]) {
      await expect(
        h.controller.registerPushDevice(newIdentity, body, key),
      ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
      expect(await h.repository.resolveActiveTargets(DRIVER_ID)).toEqual(
        before,
      );
    }
    // A fresh request key cannot become unusable merely because an old
    // token attempted to replace the current target.
    const current = await h.controller.registerPushDevice(
      newIdentity,
      { ...body, token: TOKEN_2 },
      "fresh-current-token",
    );
    expect(current.data.status).toBe("active");
    const instruction = makeIncidentHoldInstruction();
    const delivery = await h.pushService.sendUrgentInstruction({
      driverId: DRIVER_ID,
      instruction,
      resolveLatestInstruction: async () => ({ instruction }),
    });
    expect(delivery.status).toBe("accepted");
    expect(h.sentTokens).toEqual([TOKEN_2]);
  });

  it("rejects a rotated token resurrected by a different driver taking over the device", async () => {
    const h = createDeliveryHarness();
    const idA = makeIdentity();
    const body = {
      platform: "ios",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };
    await h.controller.registerPushDevice(idA, body);
    await h.controller.registerPushDevice(idA, { ...body, token: TOKEN_2 });
    h.mockDb.revokeBinding(BINDING_1);
    h.profileService.recordDeviceBindingRevocation(
      DRIVER_ID,
      BINDING_1,
      new Date().toISOString(),
    );
    const newBindingId = "drvbind-account-switch";
    const now = new Date().toISOString();
    h.mockDb.addBinding({
      binding_id: newBindingId,
      driver_id: OTHER_DRIVER_ID,
      device_id: DEVICE_1,
      status: "active",
      revoked_at: null,
      created_at: now,
      updated_at: now,
    });
    h.profileService.recordDeviceBinding(OTHER_DRIVER_ID, {
      bindingId: newBindingId,
      deviceId: DEVICE_1,
      deviceLabel: "Reassigned to another driver",
      status: "active",
      issuedAt: now,
      refreshedAt: now,
      revokedAt: null,
    });
    const idB = makeIdentity(OTHER_DRIVER_ID, newBindingId);

    const registered = await h.controller.registerPushDevice(idB, {
      ...body,
      token: TOKEN_2,
    });
    expect(registered.data.status).toBe("active");
    expect(
      (await h.repository.resolveActiveTargets(OTHER_DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_2)]);

    for (const key of [undefined, "replay-key"] as const) {
      await expect(
        h.controller.registerPushDevice(idB, body, key, key),
      ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
    }
    expect(
      (await h.repository.resolveActiveTargets(OTHER_DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_2)]);
    expect(await h.repository.resolveActiveTargets(DRIVER_ID)).toEqual([]);

    const current = await h.controller.registerPushDevice(
      idB,
      { ...body, token: TOKEN_2 },
      "retry-current-req",
      "retry-current-key",
    );
    expect(current.data.status).toBe("active");
    const instruction = makeIncidentHoldInstruction(OTHER_DRIVER_ID);
    const delivery = await h.pushService.sendUrgentInstruction({
      driverId: OTHER_DRIVER_ID,
      instruction,
      resolveLatestInstruction: async () => ({ instruction }),
    });
    expect(delivery.status).toBe("accepted");
    expect(h.sentTokens).toEqual([TOKEN_2]);
    expect(h.sentTokens).not.toContain(TOKEN_1);
  });

  it("rejects a rotated token resurrected on a replacement device for the same driver", async () => {
    const h = createDeliveryHarness();
    const idA = makeIdentity();
    const body = {
      platform: "ios",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };
    await h.controller.registerPushDevice(idA, body);
    await h.controller.registerPushDevice(idA, { ...body, token: TOKEN_2 });
    h.mockDb.revokeBinding(BINDING_1);
    h.profileService.recordDeviceBindingRevocation(
      DRIVER_ID,
      BINDING_1,
      new Date().toISOString(),
    );
    const replacementDeviceId = "ios-res-replacement-999";
    const newBindingId = "drvbind-device-switch";
    const now = new Date().toISOString();
    h.mockDb.addBinding({
      binding_id: newBindingId,
      driver_id: DRIVER_ID,
      device_id: replacementDeviceId,
      status: "active",
      revoked_at: null,
      created_at: now,
      updated_at: now,
    });
    h.profileService.recordDeviceBinding(DRIVER_ID, {
      bindingId: newBindingId,
      deviceId: replacementDeviceId,
      deviceLabel: "Driver iOS replacement device",
      status: "active",
      issuedAt: now,
      refreshedAt: now,
      revokedAt: null,
    });
    const idAReplacement = makeIdentity(DRIVER_ID, newBindingId);

    const registered = await h.controller.registerPushDevice(idAReplacement, {
      ...body,
      token: TOKEN_2,
    });
    expect(registered.data.status).toBe("active");
    expect(
      (await h.repository.resolveActiveTargets(DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_2)]);

    for (const key of [undefined, "replay-key"] as const) {
      await expect(
        h.controller.registerPushDevice(idAReplacement, body, key, key),
      ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
    }
    expect(
      (await h.repository.resolveActiveTargets(DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_2)]);

    const current = await h.controller.registerPushDevice(
      idAReplacement,
      { ...body, token: TOKEN_2 },
      "retry-current-req",
      "retry-current-key",
    );
    expect(current.data.status).toBe("active");
    const instruction = makeIncidentHoldInstruction();
    const delivery = await h.pushService.sendUrgentInstruction({
      driverId: DRIVER_ID,
      instruction,
      resolveLatestInstruction: async () => ({ instruction }),
    });
    expect(delivery.status).toBe("accepted");
    expect(h.sentTokens).toEqual([TOKEN_2]);
    expect(h.sentTokens).not.toContain(TOKEN_1);
  });

  it("permits an explicit re-registration after two consecutive same-device rebinds", async () => {
    const h = createDeliveryHarness();
    const body = {
      platform: "ios",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };
    const b1Identity = makeIdentity();
    await h.controller.registerPushDevice(b1Identity, body);

    const b2BindingId = "drvbind-chain-b2";
    const b2Identity = await replaceBinding(h, b2BindingId);
    await h.controller.registerPushDevice(b2Identity, body);
    expect(
      (await h.controller.unregisterPushDevice(b2Identity, b2BindingId)).data
        .revoked,
    ).toBe(true);
    expect(await h.repository.resolveActiveTargets(DRIVER_ID)).toEqual([]);

    h.mockDb.revokeBinding(b2BindingId);
    h.profileService.recordDeviceBindingRevocation(
      DRIVER_ID,
      b2BindingId,
      new Date().toISOString(),
    );
    const b3BindingId = "drvbind-chain-b3";
    const now = new Date().toISOString();
    h.mockDb.addBinding({
      binding_id: b3BindingId,
      driver_id: DRIVER_ID,
      device_id: DEVICE_1,
      status: "active",
      revoked_at: null,
      created_at: now,
      updated_at: now,
    });
    h.profileService.recordDeviceBinding(DRIVER_ID, {
      bindingId: b3BindingId,
      deviceId: DEVICE_1,
      deviceLabel: "Driver iOS third binding",
      status: "active",
      issuedAt: now,
      refreshedAt: now,
      revokedAt: null,
    });
    const b3Identity = makeIdentity(DRIVER_ID, b3BindingId);

    await expect(
      h.controller.registerPushDevice(b3Identity, body),
    ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });

    const current = await h.controller.registerPushDevice(
      b3Identity,
      body,
      "fresh-req",
      "fresh-key",
    );
    expect(current.data.status).toBe("active");
    expect(
      (await h.repository.resolveActiveTargets(DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_1)]);

    const instruction = makeIncidentHoldInstruction();
    const delivery = await h.pushService.sendUrgentInstruction({
      driverId: DRIVER_ID,
      instruction,
      resolveLatestInstruction: async () => ({ instruction }),
    });
    expect(delivery.status).toBe("accepted");
    expect(h.sentTokens).toEqual([TOKEN_1]);

    await expect(
      h.controller.registerPushDevice(
        b3Identity,
        body,
        "second-req",
        "second-key",
      ),
    ).resolves.toMatchObject({ data: { status: "active" } });
  });

  it.each([
    ["A's registration left active", false],
    ["A's registration deleted first", true],
  ] as const)(
    "rejects a direct replay of a superseded token when a different driver takes over the device without an intervening rotation (%s)",
    async (_label, deleteFirst) => {
      const h = createDeliveryHarness();
      const idA = makeIdentity();
      const body = {
        platform: "ios",
        appId: "tw.smarttransport.driver",
        appVersion: "1.0.0",
        token: TOKEN_1,
      };
      await h.controller.registerPushDevice(idA, body);
      if (deleteFirst) {
        await h.controller.unregisterPushDevice(idA, BINDING_1);
      }
      h.mockDb.revokeBinding(BINDING_1);
      h.profileService.recordDeviceBindingRevocation(
        DRIVER_ID,
        BINDING_1,
        new Date().toISOString(),
      );
      const newBindingId = `drvbind-direct-account-switch-${deleteFirst}`;
      const now = new Date().toISOString();
      h.mockDb.addBinding({
        binding_id: newBindingId,
        driver_id: OTHER_DRIVER_ID,
        device_id: DEVICE_1,
        status: "active",
        revoked_at: null,
        created_at: now,
        updated_at: now,
      });
      h.profileService.recordDeviceBinding(OTHER_DRIVER_ID, {
        bindingId: newBindingId,
        deviceId: DEVICE_1,
        deviceLabel: "Reassigned to another driver (direct)",
        status: "active",
        issuedAt: now,
        refreshedAt: now,
        revokedAt: null,
      });
      const idB = makeIdentity(OTHER_DRIVER_ID, newBindingId);

      const registered = await h.controller.registerPushDevice(idB, {
        ...body,
        token: TOKEN_2,
      });
      expect(registered.data.status).toBe("active");
      expect(
        (await h.repository.resolveActiveTargets(OTHER_DRIVER_ID)).map(
          (t) => t.tokenSha256,
        ),
      ).toEqual([sha256(TOKEN_2)]);
      expect(await h.repository.resolveActiveTargets(DRIVER_ID)).toEqual([]);

      for (const [requestId, key] of [
        [undefined, undefined],
        ["fresh-direct-switch-req", "fresh-direct-switch-key"],
      ] as const) {
        await expect(
          h.controller.registerPushDevice(idB, body, requestId, key),
        ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
        expect(
          (await h.repository.resolveActiveTargets(OTHER_DRIVER_ID)).map(
            (t) => t.tokenSha256,
          ),
        ).toEqual([sha256(TOKEN_2)]);
      }

      const retried = await h.controller.registerPushDevice(
        idB,
        { ...body, token: TOKEN_2 },
        "retry-direct-switch-req",
        "retry-direct-switch-key",
      );
      expect(retried.data.status).toBe("active");
      const instruction = makeIncidentHoldInstruction(OTHER_DRIVER_ID);
      const delivery = await h.pushService.sendUrgentInstruction({
        driverId: OTHER_DRIVER_ID,
        instruction,
        resolveLatestInstruction: async () => ({ instruction }),
      });
      expect(delivery.status).toBe("accepted");
      expect(h.sentTokens).toEqual([TOKEN_2]);
      expect(h.sentTokens).not.toContain(TOKEN_1);
    },
  );

  it.each([
    ["A's registration left active", false],
    ["A's registration deleted first", true],
  ] as const)(
    "rejects a direct replay of a superseded token when the same driver takes over on a replacement device without an intervening rotation (%s)",
    async (_label, deleteFirst) => {
      const h = createDeliveryHarness();
      const idA = makeIdentity();
      const body = {
        platform: "ios",
        appId: "tw.smarttransport.driver",
        appVersion: "1.0.0",
        token: TOKEN_1,
      };
      await h.controller.registerPushDevice(idA, body);
      if (deleteFirst) {
        await h.controller.unregisterPushDevice(idA, BINDING_1);
      }
      h.mockDb.revokeBinding(BINDING_1);
      h.profileService.recordDeviceBindingRevocation(
        DRIVER_ID,
        BINDING_1,
        new Date().toISOString(),
      );
      const replacementDeviceId = `ios-res-direct-replacement-${deleteFirst}`;
      const newBindingId = `drvbind-direct-device-switch-${deleteFirst}`;
      const now = new Date().toISOString();
      h.mockDb.addBinding({
        binding_id: newBindingId,
        driver_id: DRIVER_ID,
        device_id: replacementDeviceId,
        status: "active",
        revoked_at: null,
        created_at: now,
        updated_at: now,
      });
      h.profileService.recordDeviceBinding(DRIVER_ID, {
        bindingId: newBindingId,
        deviceId: replacementDeviceId,
        deviceLabel: "Driver iOS direct replacement device",
        status: "active",
        issuedAt: now,
        refreshedAt: now,
        revokedAt: null,
      });
      const idAReplacement = makeIdentity(DRIVER_ID, newBindingId);

      const registered = await h.controller.registerPushDevice(idAReplacement, {
        ...body,
        token: TOKEN_2,
      });
      expect(registered.data.status).toBe("active");
      expect(
        (await h.repository.resolveActiveTargets(DRIVER_ID)).map(
          (t) => t.tokenSha256,
        ),
      ).toEqual([sha256(TOKEN_2)]);

      for (const [requestId, key] of [
        [undefined, undefined],
        ["fresh-direct-device-switch-req", "fresh-direct-device-switch-key"],
      ] as const) {
        await expect(
          h.controller.registerPushDevice(idAReplacement, body, requestId, key),
        ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
        expect(
          (await h.repository.resolveActiveTargets(DRIVER_ID)).map(
            (t) => t.tokenSha256,
          ),
        ).toEqual([sha256(TOKEN_2)]);
      }

      const retried = await h.controller.registerPushDevice(
        idAReplacement,
        { ...body, token: TOKEN_2 },
        "retry-direct-device-switch-req",
        "retry-direct-device-switch-key",
      );
      expect(retried.data.status).toBe("active");
      const instruction = makeIncidentHoldInstruction();
      const delivery = await h.pushService.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction,
        resolveLatestInstruction: async () => ({ instruction }),
      });
      expect(delivery.status).toBe("accepted");
      expect(h.sentTokens).toEqual([TOKEN_2]);
      expect(h.sentTokens).not.toContain(TOKEN_1);
    },
  );

  it("rejects a headerless resend after a single same-device rebind whose DELETE landed on the superseded binding", async () => {
    const h = createDeliveryHarness();
    const body = {
      platform: "ios",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };
    const b1Identity = makeIdentity();
    await h.controller.registerPushDevice(b1Identity, body);
    expect(
      (await h.controller.unregisterPushDevice(b1Identity, BINDING_1)).data
        .revoked,
    ).toBe(true);
    expect(await h.repository.resolveActiveTargets(DRIVER_ID)).toEqual([]);

    const b2Identity = await replaceBinding(
      h,
      "drvbind-single-rebind-after-delete",
    );

    await expect(
      h.controller.registerPushDevice(b2Identity, body),
    ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
    expect(await h.repository.resolveActiveTargets(DRIVER_ID)).toEqual([]);

    const current = await h.controller.registerPushDevice(
      b2Identity,
      body,
      "single-rebind-fresh-req",
      "single-rebind-fresh-key",
    );
    expect(current.data.status).toBe("active");
    expect(
      (await h.repository.resolveActiveTargets(DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_1)]);

    const instruction = makeIncidentHoldInstruction();
    const delivery = await h.pushService.sendUrgentInstruction({
      driverId: DRIVER_ID,
      instruction,
      resolveLatestInstruction: async () => ({ instruction }),
    });
    expect(delivery.status).toBe("accepted");
    expect(h.sentTokens).toEqual([TOKEN_1]);
  });

  it.each(["headerless", "fresh-key", "delete-first"] as const)(
    "rejects a transferred old token replayed on the other split slot (%s, two devices)",
    async (mode) => {
      const h = createDeliveryHarness();
      const d3 = "ios-res-replacement-999";
      const body1 = {
        platform: "ios",
        appId: "tw.smarttransport.driver",
        appVersion: "1.0.0",
        token: TOKEN_1,
      };
      const body2 = {
        ...body1,
        token: TOKEN_2,
      };

      const initialA = makeIdentity(DRIVER_ID, BINDING_1);
      await h.controller.registerPushDevice(initialA, body1);
      if (mode === "delete-first") {
        expect(
          (await h.controller.unregisterPushDevice(initialA, BINDING_1)).data
            .revoked,
        ).toBe(true);
      }

      const now = new Date().toISOString();
      h.mockDb.revokeBinding(BINDING_1);
      h.profileService.recordDeviceBindingRevocation(DRIVER_ID, BINDING_1, now);
      h.mockDb.revokeBinding(BINDING_2);
      h.profileService.recordDeviceBindingRevocation(
        OTHER_DRIVER_ID,
        BINDING_2,
        now,
      );

      const bindingBOnD1 = "drvbind-b-on-d1";
      const bindingAOnD3 = "drvbind-a-on-d3";
      h.mockDb.addBinding({
        binding_id: bindingBOnD1,
        driver_id: OTHER_DRIVER_ID,
        device_id: DEVICE_1,
        status: "active",
        revoked_at: null,
        created_at: now,
        updated_at: now,
      });
      h.profileService.recordDeviceBinding(OTHER_DRIVER_ID, {
        bindingId: bindingBOnD1,
        deviceId: DEVICE_1,
        deviceLabel: "Driver B on D1",
        status: "active",
        issuedAt: now,
        refreshedAt: now,
        revokedAt: null,
      });
      h.mockDb.addBinding({
        binding_id: bindingAOnD3,
        driver_id: DRIVER_ID,
        device_id: d3,
        status: "active",
        revoked_at: null,
        created_at: now,
        updated_at: now,
      });
      h.profileService.recordDeviceBinding(DRIVER_ID, {
        bindingId: bindingAOnD3,
        deviceId: d3,
        deviceLabel: "Driver A on D3",
        status: "active",
        issuedAt: now,
        refreshedAt: now,
        revokedAt: null,
      });

      const identityB = makeIdentity(OTHER_DRIVER_ID, bindingBOnD1);
      const identityA = makeIdentity(DRIVER_ID, bindingAOnD3);
      await h.controller.registerPushDevice(identityB, body1);
      await h.controller.registerPushDevice(identityA, body2);

      const beforeA = await h.repository.resolveActiveTargets(DRIVER_ID);
      const beforeB = await h.repository.resolveActiveTargets(OTHER_DRIVER_ID);
      expect(beforeA.map((t) => t.tokenSha256)).toEqual([sha256(TOKEN_2)]);
      expect(beforeB.map((t) => t.tokenSha256)).toEqual([sha256(TOKEN_1)]);

      const staleKey =
        mode === "fresh-key" ? "two-devices-stale-fresh-key" : undefined;
      await expect(
        h.controller.registerPushDevice(identityA, body1, staleKey, staleKey),
      ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });

      expect(await h.repository.resolveActiveTargets(DRIVER_ID)).toEqual(
        beforeA,
      );
      expect(await h.repository.resolveActiveTargets(OTHER_DRIVER_ID)).toEqual(
        beforeB,
      );

      const instruction = makeIncidentHoldInstruction(DRIVER_ID);
      const delivery = await h.pushService.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction,
        resolveLatestInstruction: async () => ({ instruction }),
      });
      expect(delivery.status).toBe("accepted");
      expect(h.sentTokens).toEqual([TOKEN_2]);
      expect(h.sentTokens).not.toContain(TOKEN_1);

      const retryA = await h.controller.registerPushDevice(
        identityA,
        body2,
        `two-devices-retry-a-${mode}`,
        `two-devices-retry-a-${mode}`,
      );
      expect(retryA.data.status).toBe("active");
      const retryB = await h.controller.registerPushDevice(
        identityB,
        body1,
        `two-devices-retry-b-${mode}`,
        `two-devices-retry-b-${mode}`,
      );
      expect(retryB.data.status).toBe("active");
    },
  );

  it.each(["headerless", "fresh-key", "delete-first"] as const)(
    "rejects a transferred old token replayed on the other split slot (%s, inverse)",
    async (mode) => {
      const h = createDeliveryHarness();
      const d3 = "ios-res-replacement-999";
      const body1 = {
        platform: "ios",
        appId: "tw.smarttransport.driver",
        appVersion: "1.0.0",
        token: TOKEN_1,
      };
      const body2 = {
        ...body1,
        token: TOKEN_2,
      };

      const initialA = makeIdentity(DRIVER_ID, BINDING_1);
      await h.controller.registerPushDevice(initialA, body1);
      if (mode === "delete-first") {
        expect(
          (await h.controller.unregisterPushDevice(initialA, BINDING_1)).data
            .revoked,
        ).toBe(true);
      }

      const now = new Date().toISOString();
      h.mockDb.revokeBinding(BINDING_1);
      h.profileService.recordDeviceBindingRevocation(DRIVER_ID, BINDING_1, now);
      h.mockDb.revokeBinding(BINDING_2);
      h.profileService.recordDeviceBindingRevocation(
        OTHER_DRIVER_ID,
        BINDING_2,
        now,
      );

      const bindingBOnD1 = "drvbind-b-on-d1";
      const bindingAOnD3 = "drvbind-a-on-d3";
      h.mockDb.addBinding({
        binding_id: bindingBOnD1,
        driver_id: OTHER_DRIVER_ID,
        device_id: DEVICE_1,
        status: "active",
        revoked_at: null,
        created_at: now,
        updated_at: now,
      });
      h.profileService.recordDeviceBinding(OTHER_DRIVER_ID, {
        bindingId: bindingBOnD1,
        deviceId: DEVICE_1,
        deviceLabel: "Driver B on D1",
        status: "active",
        issuedAt: now,
        refreshedAt: now,
        revokedAt: null,
      });
      h.mockDb.addBinding({
        binding_id: bindingAOnD3,
        driver_id: DRIVER_ID,
        device_id: d3,
        status: "active",
        revoked_at: null,
        created_at: now,
        updated_at: now,
      });
      h.profileService.recordDeviceBinding(DRIVER_ID, {
        bindingId: bindingAOnD3,
        deviceId: d3,
        deviceLabel: "Driver A on D3",
        status: "active",
        issuedAt: now,
        refreshedAt: now,
        revokedAt: null,
      });

      const identityA = makeIdentity(DRIVER_ID, bindingAOnD3);
      const identityB = makeIdentity(OTHER_DRIVER_ID, bindingBOnD1);
      await h.controller.registerPushDevice(identityA, body1);
      await h.controller.registerPushDevice(identityB, body2);

      const beforeA = await h.repository.resolveActiveTargets(DRIVER_ID);
      const beforeB = await h.repository.resolveActiveTargets(OTHER_DRIVER_ID);
      expect(beforeA.map((t) => t.tokenSha256)).toEqual([sha256(TOKEN_1)]);
      expect(beforeB.map((t) => t.tokenSha256)).toEqual([sha256(TOKEN_2)]);

      const staleKey =
        mode === "fresh-key" ? "inverse-stale-fresh-key" : undefined;
      await expect(
        h.controller.registerPushDevice(identityB, body1, staleKey, staleKey),
      ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });

      expect(await h.repository.resolveActiveTargets(DRIVER_ID)).toEqual(
        beforeA,
      );
      expect(await h.repository.resolveActiveTargets(OTHER_DRIVER_ID)).toEqual(
        beforeB,
      );

      const instruction = makeIncidentHoldInstruction(OTHER_DRIVER_ID);
      const delivery = await h.pushService.sendUrgentInstruction({
        driverId: OTHER_DRIVER_ID,
        instruction,
        resolveLatestInstruction: async () => ({ instruction }),
      });
      expect(delivery.status).toBe("accepted");
      expect(h.sentTokens).toEqual([TOKEN_2]);
      expect(h.sentTokens).not.toContain(TOKEN_1);

      const retryB = await h.controller.registerPushDevice(
        identityB,
        body2,
        `inverse-retry-b-${mode}`,
        `inverse-retry-b-${mode}`,
      );
      expect(retryB.data.status).toBe("active");
      const retryA = await h.controller.registerPushDevice(
        identityA,
        body1,
        `inverse-retry-a-${mode}`,
        `inverse-retry-a-${mode}`,
      );
      expect(retryA.data.status).toBe("active");
    },
  );

  it("guards a transferred old token pre-T2 and post-DELETE while preserving valid handoffs to unrelated holders and active-holder renewal", async () => {
    const setupTwoDevices = async () => {
      const h = createDeliveryHarness();
      const d3 = "ios-res-replacement-999";
      const body1 = {
        platform: "ios",
        appId: "tw.smarttransport.driver",
        appVersion: "1.0.0",
        token: TOKEN_1,
      };
      const body2 = {
        ...body1,
        token: TOKEN_2,
      };
      await h.controller.registerPushDevice(
        makeIdentity(DRIVER_ID, BINDING_1),
        body1,
      );
      const now = new Date().toISOString();
      h.mockDb.revokeBinding(BINDING_1);
      h.profileService.recordDeviceBindingRevocation(DRIVER_ID, BINDING_1, now);
      h.mockDb.revokeBinding(BINDING_2);
      h.profileService.recordDeviceBindingRevocation(
        OTHER_DRIVER_ID,
        BINDING_2,
        now,
      );
      const bindingBOnD1 = "drvbind-b-on-d1";
      const bindingAOnD3 = "drvbind-a-on-d3";
      h.mockDb.addBinding({
        binding_id: bindingBOnD1,
        driver_id: OTHER_DRIVER_ID,
        device_id: DEVICE_1,
        status: "active",
        revoked_at: null,
        created_at: now,
        updated_at: now,
      });
      h.profileService.recordDeviceBinding(OTHER_DRIVER_ID, {
        bindingId: bindingBOnD1,
        deviceId: DEVICE_1,
        deviceLabel: "Driver B on D1",
        status: "active",
        issuedAt: now,
        refreshedAt: now,
        revokedAt: null,
      });
      h.mockDb.addBinding({
        binding_id: bindingAOnD3,
        driver_id: DRIVER_ID,
        device_id: d3,
        status: "active",
        revoked_at: null,
        created_at: now,
        updated_at: now,
      });
      h.profileService.recordDeviceBinding(DRIVER_ID, {
        bindingId: bindingAOnD3,
        deviceId: d3,
        deviceLabel: "Driver A on D3",
        status: "active",
        issuedAt: now,
        refreshedAt: now,
        revokedAt: null,
      });
      return {
        h,
        now,
        body1,
        body2,
        bindingBOnD1,
        bindingAOnD3,
        identityA: makeIdentity(DRIVER_ID, bindingAOnD3),
        identityB: makeIdentity(OTHER_DRIVER_ID, bindingBOnD1),
      };
    };

    // 1. Pre-T2 active-holder protection + post-rejection unrelated C on D4.
    const s1 = await setupTwoDevices();
    await s1.h.controller.registerPushDevice(s1.identityB, s1.body1);
    await expect(
      s1.h.controller.registerPushDevice(s1.identityA, s1.body1),
    ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
    expect(
      (await s1.h.repository.resolveActiveTargets(OTHER_DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_1)]);

    await s1.h.controller.registerPushDevice(s1.identityA, s1.body2);
    await expect(
      s1.h.controller.registerPushDevice(s1.identityA, s1.body1),
    ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
    const driverC = "drv-push-third";
    const bindingCOnD4 = "drvbind-c-on-d4";
    const deviceD4 = "ios-res-third-444";
    s1.h.mockDb.addBinding({
      binding_id: bindingCOnD4,
      driver_id: driverC,
      device_id: deviceD4,
      status: "active",
      revoked_at: null,
      created_at: s1.now,
      updated_at: s1.now,
    });
    s1.h.profileService.recordDeviceBinding(driverC, {
      bindingId: bindingCOnD4,
      deviceId: deviceD4,
      deviceLabel: "Driver C on D4",
      status: "active",
      issuedAt: s1.now,
      refreshedAt: s1.now,
      revokedAt: null,
    });
    const cOnD4 = await s1.h.controller.registerPushDevice(
      makeIdentity(driverC, bindingCOnD4),
      s1.body1,
    );
    expect(cOnD4.data.status).toBe("active");
    expect(
      (await s1.h.repository.resolveActiveTargets(DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_2)]);

    // 2. Post-DELETE replacement protection (A/D3 already established T2).
    const s2 = await setupTwoDevices();
    await s2.h.controller.registerPushDevice(s2.identityB, s2.body1);
    await s2.h.controller.registerPushDevice(s2.identityA, s2.body2);
    expect(
      (
        await s2.h.controller.unregisterPushDevice(
          s2.identityB,
          s2.bindingBOnD1,
        )
      ).data.revoked,
    ).toBe(true);
    await expect(
      s2.h.controller.registerPushDevice(s2.identityA, s2.body1),
    ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
    expect(
      (await s2.h.repository.resolveActiveTargets(DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_2)]);

    // 3. Unrelated holder C taking over D1 after B/D1 is revoked.
    const s3 = await setupTwoDevices();
    await s3.h.controller.registerPushDevice(s3.identityB, s3.body1);
    await s3.h.controller.registerPushDevice(s3.identityA, s3.body2);
    s3.h.mockDb.revokeBinding(s3.bindingBOnD1);
    s3.h.profileService.recordDeviceBindingRevocation(
      OTHER_DRIVER_ID,
      s3.bindingBOnD1,
      s3.now,
    );
    const bindingCOnD1 = "drvbind-c-on-d1";
    s3.h.mockDb.addBinding({
      binding_id: bindingCOnD1,
      driver_id: driverC,
      device_id: DEVICE_1,
      status: "active",
      revoked_at: null,
      created_at: s3.now,
      updated_at: s3.now,
    });
    s3.h.profileService.recordDeviceBinding(driverC, {
      bindingId: bindingCOnD1,
      deviceId: DEVICE_1,
      deviceLabel: "Driver C on D1",
      status: "active",
      issuedAt: s3.now,
      refreshedAt: s3.now,
      revokedAt: null,
    });
    const cOnD1 = await s3.h.controller.registerPushDevice(
      makeIdentity(driverC, bindingCOnD1),
      s3.body1,
    );
    expect(cOnD1.data.status).toBe("active");
    expect(
      (await s3.h.repository.resolveActiveTargets(DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_2)]);

    // 4. Same-device binding renewal + DELETE + fresh-key re-registration for active T1 holder B/D1.
    const s4 = await setupTwoDevices();
    await s4.h.controller.registerPushDevice(s4.identityB, s4.body1);
    await s4.h.controller.registerPushDevice(s4.identityA, s4.body2);
    s4.h.mockDb.revokeBinding(s4.bindingBOnD1);
    s4.h.profileService.recordDeviceBindingRevocation(
      OTHER_DRIVER_ID,
      s4.bindingBOnD1,
      s4.now,
    );
    const bindingBOnD1V2 = "drvbind-b-on-d1-v2";
    s4.h.mockDb.addBinding({
      binding_id: bindingBOnD1V2,
      driver_id: OTHER_DRIVER_ID,
      device_id: DEVICE_1,
      status: "active",
      revoked_at: null,
      created_at: s4.now,
      updated_at: s4.now,
    });
    s4.h.profileService.recordDeviceBinding(OTHER_DRIVER_ID, {
      bindingId: bindingBOnD1V2,
      deviceId: DEVICE_1,
      deviceLabel: "Driver B on D1 v2",
      status: "active",
      issuedAt: s4.now,
      refreshedAt: s4.now,
      revokedAt: null,
    });
    const identityBV2 = makeIdentity(OTHER_DRIVER_ID, bindingBOnD1V2);
    expect(
      (await s4.h.controller.registerPushDevice(identityBV2, s4.body1)).data
        .status,
    ).toBe("active");
    expect(
      (await s4.h.controller.unregisterPushDevice(identityBV2, bindingBOnD1V2))
        .data.revoked,
    ).toBe(true);
    await expect(
      s4.h.controller.registerPushDevice(identityBV2, s4.body1),
    ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
    expect(
      (
        await s4.h.controller.registerPushDevice(
          identityBV2,
          s4.body1,
          "b-d1-v2-reenable",
          "b-d1-v2-reenable",
        )
      ).data.status,
    ).toBe("active");
    expect(
      (await s4.h.repository.resolveActiveTargets(DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_2)]);
  });

  const setupSplitSlotTwoDevices = async () => {
    const h = createDeliveryHarness();
    const d3 = "ios-res-replacement-999";
    const body1 = {
      platform: "ios",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };
    const body2 = {
      ...body1,
      token: TOKEN_2,
    };
    await h.controller.registerPushDevice(
      makeIdentity(DRIVER_ID, BINDING_1),
      body1,
    );
    const now = new Date().toISOString();
    h.mockDb.revokeBinding(BINDING_1);
    h.profileService.recordDeviceBindingRevocation(DRIVER_ID, BINDING_1, now);
    h.mockDb.revokeBinding(BINDING_2);
    h.profileService.recordDeviceBindingRevocation(
      OTHER_DRIVER_ID,
      BINDING_2,
      now,
    );
    const bindingBOnD1 = "drvbind-b-on-d1";
    const bindingAOnD3 = "drvbind-a-on-d3";
    h.mockDb.addBinding({
      binding_id: bindingBOnD1,
      driver_id: OTHER_DRIVER_ID,
      device_id: DEVICE_1,
      status: "active",
      revoked_at: null,
      created_at: now,
      updated_at: now,
    });
    h.profileService.recordDeviceBinding(OTHER_DRIVER_ID, {
      bindingId: bindingBOnD1,
      deviceId: DEVICE_1,
      deviceLabel: "Driver B on D1",
      status: "active",
      issuedAt: now,
      refreshedAt: now,
      revokedAt: null,
    });
    h.mockDb.addBinding({
      binding_id: bindingAOnD3,
      driver_id: DRIVER_ID,
      device_id: d3,
      status: "active",
      revoked_at: null,
      created_at: now,
      updated_at: now,
    });
    h.profileService.recordDeviceBinding(DRIVER_ID, {
      bindingId: bindingAOnD3,
      deviceId: d3,
      deviceLabel: "Driver A on D3",
      status: "active",
      issuedAt: now,
      refreshedAt: now,
      revokedAt: null,
    });
    return {
      h,
      now,
      d3,
      body1,
      body2,
      bindingBOnD1,
      bindingAOnD3,
      identityA: makeIdentity(DRIVER_ID, bindingAOnD3),
      identityB: makeIdentity(OTHER_DRIVER_ID, bindingBOnD1),
    };
  };

  it.each([
    ["two-devices", "headerless"],
    ["two-devices", "fresh-key"],
    ["inverse", "headerless"],
    ["inverse", "fresh-key"],
  ] as const)(
    "rejects a deleted transferred token replayed on the other split slot before T2 (%s, %s) while allowing holder resume and subsequent handoff",
    async (direction, mode) => {
      const s = await setupSplitSlotTwoDevices();
      const holder = direction === "two-devices" ? s.identityB : s.identityA;
      const rival = direction === "two-devices" ? s.identityA : s.identityB;
      const holderBindingId =
        direction === "two-devices" ? s.bindingBOnD1 : s.bindingAOnD3;
      const holderDriverId =
        direction === "two-devices" ? OTHER_DRIVER_ID : DRIVER_ID;
      const rivalDriverId =
        direction === "two-devices" ? DRIVER_ID : OTHER_DRIVER_ID;
      const holderDeviceId = direction === "two-devices" ? DEVICE_1 : s.d3;

      await s.h.controller.registerPushDevice(holder, s.body1);
      expect(
        (await s.h.controller.unregisterPushDevice(holder, holderBindingId))
          .data.revoked,
      ).toBe(true);

      const staleKey = mode === "fresh-key" ? "stale-key" : undefined;
      await expect(
        s.h.controller.registerPushDevice(rival, s.body1, staleKey, staleKey),
      ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });

      expect(await s.h.repository.resolveActiveTargets(rivalDriverId)).toEqual(
        [],
      );
      expect(await s.h.repository.resolveActiveTargets(holderDriverId)).toEqual(
        [],
      );

      const rivalInstruction = makeIncidentHoldInstruction(rivalDriverId);
      const rivalDelivery = await s.h.pushService.sendUrgentInstruction({
        driverId: rivalDriverId,
        instruction: rivalInstruction,
        resolveLatestInstruction: async () => ({
          instruction: rivalInstruction,
        }),
      });
      expect(rivalDelivery).toMatchObject({
        status: "rejected",
        reason: "no_active_device",
      });
      expect(s.h.sentTokens).toEqual([]);

      await expect(
        s.h.controller.registerPushDevice(holder, s.body1),
      ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });

      const resumed = await s.h.controller.registerPushDevice(
        holder,
        s.body1,
        "holder-resume",
        "holder-resume",
      );
      expect(resumed.data.status).toBe("active");

      const holderInstruction = makeIncidentHoldInstruction(holderDriverId);
      const holderDelivery = await s.h.pushService.sendUrgentInstruction({
        driverId: holderDriverId,
        instruction: holderInstruction,
        resolveLatestInstruction: async () => ({
          instruction: holderInstruction,
        }),
      });
      expect(holderDelivery.status).toBe("accepted");
      expect(s.h.sentTokens).toEqual([TOKEN_1]);

      // Legitimate subsequent handoff after holder DELETE and V0078 revocation.
      expect(
        (await s.h.controller.unregisterPushDevice(holder, holderBindingId))
          .data.revoked,
      ).toBe(true);
      s.h.mockDb.revokeBinding(holderBindingId);
      s.h.profileService.recordDeviceBindingRevocation(
        holderDriverId,
        holderBindingId,
        s.now,
      );
      const driverC = "drv-push-subsequent";
      const bindingC = `drvbind-c-subsequent-${direction}-${mode}`;
      s.h.mockDb.addBinding({
        binding_id: bindingC,
        driver_id: driverC,
        device_id: holderDeviceId,
        status: "active",
        revoked_at: null,
        created_at: s.now,
        updated_at: s.now,
      });
      s.h.profileService.recordDeviceBinding(driverC, {
        bindingId: bindingC,
        deviceId: holderDeviceId,
        deviceLabel: "Driver C subsequent handoff",
        status: "active",
        issuedAt: s.now,
        refreshedAt: s.now,
        revokedAt: null,
      });
      const subsequent = await s.h.controller.registerPushDevice(
        makeIdentity(driverC, bindingC),
        s.body1,
      );
      expect(subsequent.data.status).toBe("active");
      await expect(
        s.h.controller.registerPushDevice(
          rival,
          s.body1,
          "rival-after-subsequent",
          "rival-after-subsequent",
        ),
      ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
    },
  );

  it.each([
    ["two-devices", "headerless"],
    ["two-devices", "new-intent"],
    ["inverse", "headerless"],
    ["inverse", "new-intent"],
  ] as const)(
    "permits first legitimate split-slot handoff of T1 after the other split slot registers T2 first (%s, %s)",
    async (direction, mode) => {
      const s = await setupSplitSlotTwoDevices();
      const holder = direction === "two-devices" ? s.identityB : s.identityA;
      const rival = direction === "two-devices" ? s.identityA : s.identityB;
      const holderDriverId =
        direction === "two-devices" ? OTHER_DRIVER_ID : DRIVER_ID;
      const rivalDriverId =
        direction === "two-devices" ? DRIVER_ID : OTHER_DRIVER_ID;

      await s.h.controller.registerPushDevice(rival, s.body2);

      // Rival already established T2, so rival replaying T1 must still be rejected.
      await expect(
        s.h.controller.registerPushDevice(rival, s.body1),
      ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
      await expect(
        s.h.controller.registerPushDevice(
          rival,
          s.body1,
          "pre-holder-stale",
          "pre-holder-stale",
        ),
      ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
      expect(
        (await s.h.repository.resolveActiveTargets(rivalDriverId)).map(
          (t) => t.tokenSha256,
        ),
      ).toEqual([sha256(TOKEN_2)]);

      const holderKey = mode === "new-intent" ? "new-intent" : undefined;
      const registered = await s.h.controller.registerPushDevice(
        holder,
        s.body1,
        holderKey,
        holderKey,
      );
      expect(registered.data.status).toBe("active");

      expect(
        (await s.h.repository.resolveActiveTargets(holderDriverId)).map(
          (t) => t.tokenSha256,
        ),
      ).toEqual([sha256(TOKEN_1)]);
      expect(
        (await s.h.repository.resolveActiveTargets(rivalDriverId)).map(
          (t) => t.tokenSha256,
        ),
      ).toEqual([sha256(TOKEN_2)]);

      const holderInstruction = makeIncidentHoldInstruction(holderDriverId);
      const delivery = await s.h.pushService.sendUrgentInstruction({
        driverId: holderDriverId,
        instruction: holderInstruction,
        resolveLatestInstruction: async () => ({
          instruction: holderInstruction,
        }),
      });
      expect(delivery.status).toBe("accepted");
      expect(s.h.sentTokens).toEqual([TOKEN_1]);

      const retried = await s.h.controller.registerPushDevice(
        holder,
        s.body1,
        "retry-holder",
        "retry-holder",
      );
      expect(retried.data.status).toBe("active");

      await expect(
        s.h.controller.registerPushDevice(
          rival,
          s.body1,
          "post-holder-stale",
          "post-holder-stale",
        ),
      ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
      expect(
        (await s.h.repository.resolveActiveTargets(holderDriverId)).map(
          (t) => t.tokenSha256,
        ),
      ).toEqual([sha256(TOKEN_1)]);
      expect(
        (await s.h.repository.resolveActiveTargets(rivalDriverId)).map(
          (t) => t.tokenSha256,
        ),
      ).toEqual([sha256(TOKEN_2)]);
    },
  );

  const setupD1Roundtrip = async (
    variant: "base" | "b-takes-t1-first" | "a-t1-invalidated" | "no-a-t1",
  ) => {
    const h = createDeliveryHarness();
    const body1 = {
      platform: "ios" as const,
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };
    const body2 = {
      ...body1,
      token: TOKEN_2,
    };
    if (variant !== "no-a-t1") {
      await h.controller.registerPushDevice(
        makeIdentity(DRIVER_ID, BINDING_1),
        body1,
      );
      if (variant === "a-t1-invalidated") {
        await h.repository.invalidateTarget({
          driverId: DRIVER_ID,
          bindingId: BINDING_1,
          deviceId: DEVICE_1,
          tokenSha256: sha256(TOKEN_1),
          reason: "provider_invalid",
          errorCode: "UNREGISTERED",
        });
      }
    }

    const now = new Date().toISOString();
    h.mockDb.revokeBinding(BINDING_1);
    h.profileService.recordDeviceBindingRevocation(DRIVER_ID, BINDING_1, now);
    h.mockDb.revokeBinding(BINDING_2);
    h.profileService.recordDeviceBindingRevocation(
      OTHER_DRIVER_ID,
      BINDING_2,
      now,
    );

    const bindingBOnD1 = "drvbind-b-d1";
    h.mockDb.addBinding({
      binding_id: bindingBOnD1,
      driver_id: OTHER_DRIVER_ID,
      device_id: DEVICE_1,
      status: "active",
      revoked_at: null,
      created_at: now,
      updated_at: now,
    });
    h.profileService.recordDeviceBinding(OTHER_DRIVER_ID, {
      bindingId: bindingBOnD1,
      deviceId: DEVICE_1,
      deviceLabel: "Driver B on D1",
      status: "active",
      issuedAt: now,
      refreshedAt: now,
      revokedAt: null,
    });
    const identityB = makeIdentity(OTHER_DRIVER_ID, bindingBOnD1);
    if (variant === "b-takes-t1-first") {
      await h.controller.registerPushDevice(identityB, body1);
    }
    await h.controller.registerPushDevice(identityB, body2);

    const revokedBAt = new Date().toISOString();
    h.mockDb.revokeBinding(bindingBOnD1);
    h.profileService.recordDeviceBindingRevocation(
      OTHER_DRIVER_ID,
      bindingBOnD1,
      revokedBAt,
    );

    const bindingAOnD1V2 = "drvbind-a-d1-v2";
    h.mockDb.addBinding({
      binding_id: bindingAOnD1V2,
      driver_id: DRIVER_ID,
      device_id: DEVICE_1,
      status: "active",
      revoked_at: null,
      created_at: revokedBAt,
      updated_at: revokedBAt,
    });
    h.profileService.recordDeviceBinding(DRIVER_ID, {
      bindingId: bindingAOnD1V2,
      deviceId: DEVICE_1,
      deviceLabel: "Driver A on D1 v2",
      status: "active",
      issuedAt: revokedBAt,
      refreshedAt: revokedBAt,
      revokedAt: null,
    });

    return {
      h,
      body1,
      body2,
      bindingBOnD1,
      bindingAOnD1V2,
      identityA2: makeIdentity(DRIVER_ID, bindingAOnD1V2),
    };
  };

  it.each(["headerless", "fresh-key"] as const)(
    "allows D1 roundtrip A->B->A first registration of current T2 and rejects old T1 (%s)",
    async (mode) => {
      for (const variant of [
        "base",
        "b-takes-t1-first",
        "a-t1-invalidated",
      ] as const) {
        const s = await setupD1Roundtrip(variant);
        const firstT2 =
          mode === "headerless"
            ? await s.h.controller.registerPushDevice(s.identityA2, s.body2)
            : await s.h.controller.registerPushDevice(
                s.identityA2,
                s.body2,
                `fresh-${variant}`,
                `fresh-${variant}`,
              );
        expect(firstT2.data.status).toBe("active");

        const retryT2 = await s.h.controller.registerPushDevice(
          s.identityA2,
          s.body2,
          `retry-${variant}`,
          `retry-${variant}`,
        );
        expect(retryT2.data.status).toBe("active");

        await expect(
          s.h.controller.registerPushDevice(
            s.identityA2,
            s.body1,
            `old-${variant}`,
            `old-${variant}`,
          ),
        ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
        await expect(
          s.h.controller.registerPushDevice(s.identityA2, s.body1),
        ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });

        const instruction = makeIncidentHoldInstruction(DRIVER_ID);
        const delivery = await s.h.pushService.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction,
          resolveLatestInstruction: async () => ({ instruction }),
        });
        expect(delivery.status).toBe("accepted");
        expect(s.h.sentTokens).toEqual([TOKEN_2]);
      }

      // Pre-T2 old T1 replay guard on base roundtrip.
      const preT2 = await setupD1Roundtrip("base");
      await expect(
        preT2.h.controller.registerPushDevice(preT2.identityA2, preT2.body1),
      ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
      await expect(
        preT2.h.controller.registerPushDevice(
          preT2.identityA2,
          preT2.body1,
          "pre-t2-old",
          "pre-t2-old",
        ),
      ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
      const postGuardT2 =
        mode === "headerless"
          ? await preT2.h.controller.registerPushDevice(
              preT2.identityA2,
              preT2.body2,
            )
          : await preT2.h.controller.registerPushDevice(
              preT2.identityA2,
              preT2.body2,
              "post-guard-fresh",
              "post-guard-fresh",
            );
      expect(postGuardT2.data.status).toBe("active");
      const postGuardInstruction = makeIncidentHoldInstruction(DRIVER_ID);
      const postGuardDelivery = await preT2.h.pushService.sendUrgentInstruction(
        {
          driverId: DRIVER_ID,
          instruction: postGuardInstruction,
          resolveLatestInstruction: async () => ({
            instruction: postGuardInstruction,
          }),
        },
      );
      expect(postGuardDelivery.status).toBe("accepted");
      expect(preT2.h.sentTokens).toEqual([TOKEN_2]);

      // Positive control: omit initial A T1 and T1 replay.
      const control = await setupD1Roundtrip("no-a-t1");
      const controlT2 =
        mode === "headerless"
          ? await control.h.controller.registerPushDevice(
              control.identityA2,
              control.body2,
            )
          : await control.h.controller.registerPushDevice(
              control.identityA2,
              control.body2,
              "control-fresh",
              "control-fresh",
            );
      expect(controlT2.data.status).toBe("active");
      const controlInstruction = makeIncidentHoldInstruction(DRIVER_ID);
      const controlDelivery = await control.h.pushService.sendUrgentInstruction(
        {
          driverId: DRIVER_ID,
          instruction: controlInstruction,
          resolveLatestInstruction: async () => ({
            instruction: controlInstruction,
          }),
        },
      );
      expect(controlDelivery.status).toBe("accepted");
      expect(control.h.sentTokens).toEqual([TOKEN_2]);
    },
  );

  it.each(["delete", "rebind"] as const)(
    "persists UNREGISTERED invalidation when interleaved with %s and blocks re-registration or resend",
    async (interleave) => {
      const h = createDeliveryHarness();
      const idA = makeIdentity(DRIVER_ID, BINDING_1);
      const idB = makeIdentity(OTHER_DRIVER_ID, BINDING_2);
      const body1 = {
        platform: "ios" as const,
        appId: "tw.smarttransport.driver",
        appVersion: "1.0.0",
        token: TOKEN_1,
      };
      const body2 = {
        ...body1,
        token: TOKEN_2,
      };
      await h.controller.registerPushDevice(idA, body1, "first", "first");
      h.setNextFcmResponse(404, {
        error: {
          status: "NOT_FOUND",
          details: [
            {
              "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
              errorCode: "UNREGISTERED",
            },
          ],
        },
      });

      const instructionA = makeIncidentHoldInstruction(DRIVER_ID);
      const firstSend = await h.pushService.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: instructionA,
        resolveLatestInstruction: async () => ({ instruction: instructionA }),
        onDeviceInvalidated: async () => {
          if (interleave === "delete") {
            await h.controller.unregisterPushDevice(idA, BINDING_1);
          } else {
            await h.controller.registerPushDevice(
              idB,
              body1,
              "transfer",
              "transfer",
            );
          }
        },
      });

      expect(firstSend.invalidatedDevices).toHaveLength(1);
      expect(firstSend.invalidatedDevices[0]).toMatchObject({
        tokenSha256: sha256(TOKEN_1),
        errorCode: "UNREGISTERED",
      });
      const sendsAfterInvalidation = h.sentTokens.length;

      expect(await h.repository.resolveActiveTargets(DRIVER_ID)).toEqual([]);
      if (interleave === "rebind") {
        expect(
          await h.repository.resolveActiveTargets(OTHER_DRIVER_ID),
        ).toEqual([]);
      }

      const targetIdentity = interleave === "delete" ? idA : idB;
      const targetDriverId =
        interleave === "delete" ? DRIVER_ID : OTHER_DRIVER_ID;
      await expect(
        h.controller.registerPushDevice(
          targetIdentity,
          body1,
          "retry",
          "retry",
        ),
      ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });

      const retryInstruction = makeIncidentHoldInstruction(targetDriverId);
      const secondSend = await h.pushService.sendUrgentInstruction({
        driverId: targetDriverId,
        instruction: retryInstruction,
        resolveLatestInstruction: async () => ({
          instruction: retryInstruction,
        }),
      });
      expect(secondSend.status).toBe("rejected");
      expect(secondSend.reason).toBe("no_active_device");
      expect(h.sentTokens.length).toBe(sendsAfterInvalidation);

      // Registering a distinct fresh token T2 on the target driver remains allowed.
      h.setNextFcmResponse(200, {
        name: `projects/${FCM_PROJECT_ID}/messages/msg-t2`,
      });
      const freshT2 = await h.controller.registerPushDevice(
        targetIdentity,
        body2,
        "fresh-t2",
        "fresh-t2",
      );
      expect(freshT2.data.status).toBe("active");
      const t2Instruction = makeIncidentHoldInstruction(targetDriverId);
      const t2Send = await h.pushService.sendUrgentInstruction({
        driverId: targetDriverId,
        instruction: t2Instruction,
        resolveLatestInstruction: async () => ({ instruction: t2Instruction }),
      });
      expect(t2Send.status).toBe("accepted");
      expect(h.sentTokens.slice(sendsAfterInvalidation)).toEqual([TOKEN_2]);
    },
  );

  it("does not allow an unmatched invalidateTarget event to invalidate another binding's active token and preserves rotated T2 during interleaved UNREGISTERED for T1", async () => {
    // Safety control 1: unmatched origin event cannot harm B's active T1.
    const h1 = createDeliveryHarness();
    const idB = makeIdentity(OTHER_DRIVER_ID, BINDING_2);
    const body1 = {
      platform: "ios" as const,
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };
    await h1.controller.registerPushDevice(idB, body1, "b-first", "b-first");
    await h1.repository.invalidateTarget({
      driverId: DRIVER_ID,
      bindingId: BINDING_1,
      deviceId: DEVICE_1,
      tokenSha256: sha256(TOKEN_1),
      reason: "provider_invalid",
      errorCode: "UNREGISTERED",
    });
    expect(
      (await h1.repository.resolveActiveTargets(OTHER_DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_1)]);
    const instructionB = makeIncidentHoldInstruction(OTHER_DRIVER_ID);
    const deliveryB = await h1.pushService.sendUrgentInstruction({
      driverId: OTHER_DRIVER_ID,
      instruction: instructionB,
      resolveLatestInstruction: async () => ({ instruction: instructionB }),
    });
    expect(deliveryB.status).toBe("accepted");
    expect(h1.sentTokens).toEqual([TOKEN_1]);

    // Safety control 2: interleaved rotation to T2 survives UNREGISTERED for T1.
    const h2 = createDeliveryHarness();
    const idA = makeIdentity(DRIVER_ID, BINDING_1);
    const body2 = {
      ...body1,
      token: TOKEN_2,
    };
    await h2.controller.registerPushDevice(idA, body1, "a-first", "a-first");
    h2.setNextFcmResponse(404, {
      error: {
        status: "NOT_FOUND",
        details: [
          {
            "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
            errorCode: "UNREGISTERED",
          },
        ],
      },
    });
    const instructionA = makeIncidentHoldInstruction(DRIVER_ID);
    const firstSend = await h2.pushService.sendUrgentInstruction({
      driverId: DRIVER_ID,
      instruction: instructionA,
      resolveLatestInstruction: async () => ({ instruction: instructionA }),
      onDeviceInvalidated: async () => {
        await h2.controller.registerPushDevice(idA, body2, "rotate", "rotate");
      },
    });
    expect(firstSend.invalidatedDevices).toHaveLength(1);
    expect(firstSend.invalidatedDevices[0]!.tokenSha256).toBe(sha256(TOKEN_1));
    await expect(
      h2.controller.registerPushDevice(idA, body1, "retry-t1", "retry-t1"),
    ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
    expect(
      (await h2.repository.resolveActiveTargets(DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_2)]);
    h2.setNextFcmResponse(200, {
      name: `projects/${FCM_PROJECT_ID}/messages/msg-a-t2`,
    });
    const afterRotateCount = h2.sentTokens.length;
    const secondSend = await h2.pushService.sendUrgentInstruction({
      driverId: DRIVER_ID,
      instruction: instructionA,
      resolveLatestInstruction: async () => ({ instruction: instructionA }),
    });
    expect(secondSend.status).toBe("accepted");
    expect(h2.sentTokens.slice(afterRotateCount)).toEqual([TOKEN_2]);
  });

  it("serializes a headerless POST racing with DELETE without resurrecting its token", async () => {
    const h = createDeliveryHarness();
    const idA = makeIdentity();
    const body = {
      platform: "ios",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };
    await h.controller.registerPushDevice(idA, body);
    const [replay, removal] = await Promise.allSettled([
      h.controller.registerPushDevice(idA, body),
      h.controller.unregisterPushDevice(idA, BINDING_1),
    ]);
    expect(removal.status).toBe("fulfilled");
    expect(["fulfilled", "rejected"]).toContain(replay.status);
    expect(await h.repository.resolveActiveTargets(DRIVER_ID)).toEqual([]);
    await expect(
      h.controller.registerPushDevice(idA, body),
    ).rejects.toMatchObject({
      code: "DRIVER_PUSH_TOKEN_STALE",
    });
  });

  it("handles AbortSignal cancellation and sanitizes resolver query errors", async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error("cancelled"));
    const harness = createDeliveryHarness();

    await expect(
      harness.repository.resolveActiveTargets(DRIVER_ID, preAborted.signal),
    ).rejects.toThrow("cancelled");
    await expect(
      harness.repository.findTargetForValidation(
        DRIVER_ID,
        DEVICE_1,
        BINDING_1,
        preAborted.signal,
      ),
    ).rejects.toThrow("cancelled");

    const failingDb = {
      isEnabled: () => true,
      query: vi.fn(async () => {
        throw Object.assign(new Error(`db leak ${TOKEN_1}`), {
          code: "57014",
          detail: TOKEN_1,
        });
      }),
    } as unknown as DatabaseService;
    const repo = new DriverPushTargetRepository(failingDb);
    await expect(repo.resolveActiveTargets(DRIVER_ID)).rejects.toBeInstanceOf(
      DriverPushTargetOperationError,
    );
  });

  it("emits contiguous pg wire-protocol parameters across registration, retry, rebind, revoke, resolution, and invalidation", async () => {
    const h = createDeliveryHarness();
    const idA = makeIdentity();
    const body = {
      platform: "ios",
      appId: "tw.smarttransport.driver",
      appVersion: "1.0.0",
      token: TOKEN_1,
    };

    const firstHeaderless = await h.controller.registerPushDevice(idA, body);
    expect(firstHeaderless.data.status).toBe("active");

    const keyedFirst = await h.controller.registerPushDevice(
      idA,
      { ...body, appVersion: "1.0.1" },
      "pg-param-req",
      "pg-param-key",
    );
    expect(keyedFirst.data.status).toBe("active");

    const keyedReplay = await h.controller.registerPushDevice(
      idA,
      { ...body, appVersion: "1.0.1" },
      "pg-param-req",
      "pg-param-key",
    );
    expect(keyedReplay.data.targetId).toBe(keyedFirst.data.targetId);

    const rotated = await h.controller.registerPushDevice(idA, {
      ...body,
      token: TOKEN_2,
    });
    expect(rotated.data.status).toBe("active");

    const nextBindingId = "drvbind-pg-param-next";
    await replaceBinding(h, nextBindingId);
    const idNext = makeIdentity(DRIVER_ID, nextBindingId);
    const rebound = await h.controller.registerPushDevice(idNext, {
      ...body,
      token: TOKEN_2,
    });
    expect(rebound.data.status).toBe("active");

    expect(
      (await h.repository.resolveActiveTargets(DRIVER_ID)).map(
        (t) => t.tokenSha256,
      ),
    ).toEqual([sha256(TOKEN_2)]);
    expect(
      await h.repository.findTargetForValidation(
        DRIVER_ID,
        DEVICE_1,
        nextBindingId,
      ),
    ).not.toBeNull();

    await h.repository.invalidateTarget({
      driverId: DRIVER_ID,
      bindingId: nextBindingId,
      deviceId: DEVICE_1,
      tokenSha256: sha256(TOKEN_2),
      reason: "provider_invalid",
      errorCode: "UNREGISTERED",
    });

    const freshToken = "synthetic-res-fcm-token-003";
    await h.controller.registerPushDevice(idNext, {
      ...body,
      token: freshToken,
    });
    expect(
      (await h.controller.unregisterPushDevice(idNext, nextBindingId)).data
        .revoked,
    ).toBe(true);

    const dbMocks = h.mockDb.database as unknown as {
      query: { mock: { calls: Array<[string, (readonly unknown[])?]> } };
      connect: {
        mock: {
          results: Array<{
            value: Promise<{
              query: {
                mock: { calls: Array<[string, (readonly unknown[])?]> };
              };
            }>;
          }>;
        };
      };
    };
    let checked = 0;
    for (const [sql, values] of dbMocks.query.mock.calls) {
      assertContiguousPgParameters(sql, values ?? []);
      checked += 1;
    }
    for (const result of dbMocks.connect.mock.results) {
      const client = await result.value;
      for (const [sql, values] of client.query.mock.calls) {
        assertContiguousPgParameters(sql, values ?? []);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });
});

// Real PostgreSQL verification against migrated V0078 + V0152 + ops.phase1_driver_profiles.
// Executed in hosted CI `product_api_unit`; skipped locally per AGENTS.md VM restriction.
describe.skipIf(!process.env.DATABASE_URL)(
  "DriverProfileModule end-to-end target resolution against real PostgreSQL",
  () => {
    const trackedDriverIds: string[] = [];
    const trackedBindingIds: string[] = [];

    function freshId(prefix: string) {
      return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    }

    async function seedBindingAndProfile(
      db: DatabaseService,
      params: { driverId: string; bindingId: string; deviceId: string },
    ) {
      trackedDriverIds.push(params.driverId);
      trackedBindingIds.push(params.bindingId);
      const now = new Date().toISOString();
      await db.query(
        `
          INSERT INTO iam.driver_device_bindings (
            binding_id, driver_id, device_id, device_label, status,
            issued_at, refreshed_at, revoked_at, rebound_from_binding_id,
            created_at, updated_at, record
          ) VALUES (
            $1, $2, $3, 'CI Push Device', 'active',
            $4::timestamptz, $4::timestamptz, NULL, NULL,
            $4::timestamptz, $4::timestamptz, $5::jsonb
          )
        `,
        [
          params.bindingId,
          params.driverId,
          params.deviceId,
          now,
          JSON.stringify({
            bindingId: params.bindingId,
            driverId: params.driverId,
            deviceId: params.deviceId,
            status: "active",
            revokedAt: null,
          }),
        ],
      );
      const profile: DriverProfileRecord = {
        driverId: params.driverId,
        name: "CI Push Driver",
        phone: null,
        email: null,
        photoUrl: null,
        emergencyContact: null,
        bankAccount: null,
        deviceBindings: [
          {
            bindingId: params.bindingId,
            deviceId: params.deviceId,
            deviceLabel: "CI Push Device",
            status: "active",
            issuedAt: now,
            refreshedAt: now,
            revokedAt: null,
          },
        ],
        updatedAt: now,
      };
      await db.query(
        `
          INSERT INTO ops.phase1_driver_profiles (driver_id, updated_at, record)
          VALUES ($1, $2::timestamptz, $3::jsonb)
          ON CONFLICT (driver_id) DO UPDATE SET
            updated_at = EXCLUDED.updated_at,
            record = EXCLUDED.record
        `,
        [params.driverId, now, JSON.stringify(profile)],
      );
    }

    afterEach(async () => {
      vi.unstubAllEnvs();
      const db = new DatabaseService();
      try {
        if (trackedDriverIds.length > 0) {
          await db.query(
            "DELETE FROM iam.driver_push_registration_requests WHERE driver_id = ANY($1::text[])",
            [trackedDriverIds],
          );
          await db.query(
            "DELETE FROM iam.driver_push_device_targets WHERE driver_id = ANY($1::text[])",
            [trackedDriverIds],
          );
          await db.query(
            "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
            [trackedDriverIds],
          );
        }
        if (trackedBindingIds.length > 0) {
          await db.query(
            "DELETE FROM iam.driver_device_bindings WHERE binding_id = ANY($1::text[])",
            [trackedBindingIds],
          );
        }
      } finally {
        trackedDriverIds.length = 0;
        trackedBindingIds.length = 0;
        await db.onModuleDestroy();
      }
    });

    it("boots DriverProfileModule with real PG resolver, blocks delayed invalidation, and honors binding revocation", async () => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, FCM_PROJECT_ID);

      const app = await NestFactory.createApplicationContext(
        DriverProfileModule,
        { logger: false, abortOnError: false },
      );
      try {
        const db = app.get(DatabaseService);
        const resolver = app.get(DRIVER_PUSH_TARGET_RESOLVER);
        expect(resolver).toBeInstanceOf(DriverPushTargetRepository);
        const repo = app.get(DriverPushTargetRepository);
        const controller = app.get(DriverPushRegistrationController);
        const profileService = app.get(DriverProfileService);

        const driverId = freshId("drv_pg");
        const bindingId = freshId("drvbind_pg");
        const deviceId = freshId("dev_pg");
        const tokOld = `ci-pg-old-${randomUUID()}`;
        const tokNew = `ci-pg-new-${randomUUID()}`;

        await seedBindingAndProfile(db, { driverId, bindingId, deviceId });
        const identity = makeIdentity(driverId, bindingId);

        await controller.registerPushDevice(identity, {
          platform: "android",
          provider: "fcm_v1",
          appId: "tw.smarttransport.driver",
          appVersion: "1.0.0",
          token: tokOld,
        });
        await controller.registerPushDevice(identity, {
          platform: "android",
          provider: "fcm_v1",
          appId: "tw.smarttransport.driver",
          appVersion: "1.1.0",
          token: tokNew,
        });

        // Delayed invalidation for old token must leave new token active.
        await repo.invalidateTarget({
          driverId,
          bindingId,
          deviceId,
          tokenSha256: sha256(tokOld),
          reason: "provider_invalid",
          errorCode: "UNREGISTERED",
        });

        const sentTokens: string[] = [];
        const stubProvider = new FcmDriverPushProvider(
          {
            accessToken: vi.fn(async () => ACCESS_TOKEN),
            identityToken: vi.fn(),
          } as unknown as GoogleMetadataTokens,
          vi.fn(async (_url: string | URL, init?: RequestInit) => {
            const payload = JSON.parse(String(init?.body)) as {
              message: { token: string };
            };
            sentTokens.push(payload.message.token);
            return new Response(
              JSON.stringify({
                name: `projects/${FCM_PROJECT_ID}/messages/pg-1`,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }) as unknown as typeof fetch,
        );

        const pushService = new DriverPushService(
          stubProvider,
          profileService,
          undefined,
          resolver,
        );
        const instruction = makeIncidentHoldInstruction(driverId);
        const result = await pushService.sendUrgentInstruction({
          driverId,
          instruction,
          resolveLatestInstruction: async () => ({ instruction }),
        });
        expect(result.status).toBe("accepted");
        expect(sentTokens).toEqual([tokNew]);

        // Revoking the binding in V0078 immediately removes the target from resolution.
        await db.query(
          "UPDATE iam.driver_device_bindings SET status = 'revoked', revoked_at = now() WHERE binding_id = $1",
          [bindingId],
        );
        expect(await repo.resolveActiveTargets(driverId)).toEqual([]);
        expect(
          await repo.findTargetForValidation(driverId, deviceId, bindingId),
        ).toBeNull();
      } finally {
        await app.close();
      }
    });

    it("blocks delayed POST replay after rotation, invalidation, and cross-driver rebind on real PostgreSQL", async () => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, FCM_PROJECT_ID);

      const app = await NestFactory.createApplicationContext(
        DriverProfileModule,
        { logger: false, abortOnError: false },
      );
      try {
        const db = app.get(DatabaseService);
        const resolver = app.get(DRIVER_PUSH_TARGET_RESOLVER);
        const repo = app.get(DriverPushTargetRepository);
        const controller = app.get(DriverPushRegistrationController);
        const profileService = app.get(DriverProfileService);

        const makeStubPushService = (sentTokens: string[]) =>
          new DriverPushService(
            new FcmDriverPushProvider(
              {
                accessToken: vi.fn(async () => ACCESS_TOKEN),
                identityToken: vi.fn(),
              } as unknown as GoogleMetadataTokens,
              vi.fn(async (_url: string | URL, init?: RequestInit) => {
                const payload = JSON.parse(String(init?.body)) as {
                  message: { token: string };
                };
                sentTokens.push(payload.message.token);
                return new Response(
                  JSON.stringify({
                    name: `projects/${FCM_PROJECT_ID}/messages/pg-replay`,
                  }),
                  {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  },
                );
              }) as unknown as typeof fetch,
            ),
            profileService,
            undefined,
            resolver,
          );

        // 1. Rotation replay
        const drvRot = freshId("drv_pg_rot");
        const bindRot = freshId("drvbind_pg_rot");
        const devRot = freshId("dev_pg_rot");
        const tokRot1 = `ci-pg-rot-1-${randomUUID()}`;
        const tokRot2 = `ci-pg-rot-2-${randomUUID()}`;
        await seedBindingAndProfile(db, {
          driverId: drvRot,
          bindingId: bindRot,
          deviceId: devRot,
        });
        const idRot = makeIdentity(drvRot, bindRot);
        const bodyRot1 = {
          platform: "ios",
          appId: "tw.smarttransport.driver",
          appVersion: "1.0.0",
          token: tokRot1,
        };
        const rotFirst = await controller.registerPushDevice(
          idRot,
          bodyRot1,
          "req-1",
        );
        await controller.registerPushDevice(
          idRot,
          { ...bodyRot1, token: tokRot2 },
          "req-2",
        );
        const rotReplay = await controller.registerPushDevice(
          idRot,
          bodyRot1,
          "req-1",
        );
        expect(rotReplay.data.targetId).toBe(rotFirst.data.targetId);
        expect(rotReplay.data.status).toBe("revoked");
        expect(rotReplay.data.statusReason).toBe("token_rotated");
        await expect(
          controller.registerPushDevice(idRot, bodyRot1, "req-new"),
        ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
        const rotSent: string[] = [];
        const rotInst = makeIncidentHoldInstruction(drvRot);
        const rotSendRes = await makeStubPushService(
          rotSent,
        ).sendUrgentInstruction({
          driverId: drvRot,
          instruction: rotInst,
          resolveLatestInstruction: async () => ({ instruction: rotInst }),
        });
        expect(rotSendRes.status).toBe("accepted");
        expect(rotSent).toEqual([tokRot2]);

        // 2. Provider invalidation replay
        const drvInv = freshId("drv_pg_inv");
        const bindInv = freshId("drvbind_pg_inv");
        const devInv = freshId("dev_pg_inv");
        const tokInv = `ci-pg-inv-${randomUUID()}`;
        await seedBindingAndProfile(db, {
          driverId: drvInv,
          bindingId: bindInv,
          deviceId: devInv,
        });
        const idInv = makeIdentity(drvInv, bindInv);
        const bodyInv = {
          platform: "ios",
          appId: "tw.smarttransport.driver",
          appVersion: "1.0.0",
          token: tokInv,
        };
        const invFirst = await controller.registerPushDevice(
          idInv,
          bodyInv,
          "req-1",
        );
        await repo.invalidateTarget({
          driverId: drvInv,
          bindingId: bindInv,
          deviceId: devInv,
          tokenSha256: sha256(tokInv),
          reason: "provider_invalid",
          errorCode: "UNREGISTERED",
        });
        const invReplay = await controller.registerPushDevice(
          idInv,
          bodyInv,
          "req-1",
        );
        expect(invReplay.data.targetId).toBe(invFirst.data.targetId);
        expect(invReplay.data.status).toBe("invalidated");
        await expect(
          controller.registerPushDevice(idInv, bodyInv, "req-new"),
        ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
        const invSent: string[] = [];
        const invInst = makeIncidentHoldInstruction(drvInv);
        const invSendRes = await makeStubPushService(
          invSent,
        ).sendUrgentInstruction({
          driverId: drvInv,
          instruction: invInst,
          resolveLatestInstruction: async () => ({ instruction: invInst }),
        });
        expect(invSendRes).toMatchObject({
          status: "rejected",
          reason: "no_active_device",
        });
        expect(invSent).toEqual([]);

        // 3. Cross-driver rebind replay
        const drvA = freshId("drv_pg_a");
        const bindA = freshId("drvbind_pg_a");
        const devA = freshId("dev_pg_a");
        const drvB = freshId("drv_pg_b");
        const bindB = freshId("drvbind_pg_b");
        const devB = freshId("dev_pg_b");
        const tokShared = `ci-pg-shared-${randomUUID()}`;
        await seedBindingAndProfile(db, {
          driverId: drvA,
          bindingId: bindA,
          deviceId: devA,
        });
        await seedBindingAndProfile(db, {
          driverId: drvB,
          bindingId: bindB,
          deviceId: devB,
        });
        const idA = makeIdentity(drvA, bindA);
        const idB = makeIdentity(drvB, bindB);
        const bodyShared = {
          platform: "ios",
          appId: "tw.smarttransport.driver",
          appVersion: "1.0.0",
          token: tokShared,
        };
        const rebFirst = await controller.registerPushDevice(
          idA,
          bodyShared,
          "req-1",
        );
        await controller.registerPushDevice(idB, bodyShared, "req-2");
        const rebReplay = await controller.registerPushDevice(
          idA,
          bodyShared,
          "req-1",
        );
        expect(rebReplay.data.targetId).toBe(rebFirst.data.targetId);
        expect(rebReplay.data.status).toBe("revoked");
        expect(rebReplay.data.statusReason).toBe("token_rebound");
        await expect(
          controller.registerPushDevice(idA, bodyShared, "req-new"),
        ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
        expect(await repo.resolveActiveTargets(drvA)).toEqual([]);
        expect(
          (await repo.resolveActiveTargets(drvB)).map((t) => t.tokenSha256),
        ).toEqual([sha256(tokShared)]);
        const rebSent: string[] = [];
        const rebInst = makeIncidentHoldInstruction(drvA);
        const rebSendRes = await makeStubPushService(
          rebSent,
        ).sendUrgentInstruction({
          driverId: drvA,
          instruction: rebInst,
          resolveLatestInstruction: async () => ({ instruction: rebInst }),
        });
        expect(rebSendRes).toMatchObject({
          status: "rejected",
          reason: "no_active_device",
        });
        expect(rebSent).toEqual([]);
      } finally {
        await app.close();
      }
    });

    it("preserves replacement token against direct old POST and re-enables a transferred token after DELETE on real PostgreSQL", async () => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, FCM_PROJECT_ID);
      const app = await NestFactory.createApplicationContext(
        DriverProfileModule,
        { logger: false, abortOnError: false },
      );
      try {
        const db = app.get(DatabaseService);
        const repo = app.get(DriverPushTargetRepository);
        const controller = app.get(DriverPushRegistrationController);
        const profile = app.get(DriverProfileService);
        for (const scenario of [
          "headerless",
          "keyed",
          "deleted",
          "reenable",
          "transfer",
        ] as const) {
          const driverId = freshId("drv_pg_direct");
          const deviceId = freshId("dev_pg_direct");
          const oldBinding = freshId("drvbind_pg_direct_old");
          const newBinding = freshId("drvbind_pg_direct_new");
          const oldToken = `ci-direct-old-${randomUUID()}`;
          const newToken = `ci-direct-new-${randomUUID()}`;
          const body = {
            platform: "ios",
            appId: "tw.smarttransport.driver",
            appVersion: "1.0.0",
            token: oldToken,
          };
          await seedBindingAndProfile(db, {
            driverId,
            bindingId: oldBinding,
            deviceId,
          });
          const oldIdentity = makeIdentity(driverId, oldBinding);
          await controller.registerPushDevice(oldIdentity, body);
          if (scenario === "reenable")
            await controller.registerPushDevice(oldIdentity, {
              ...body,
              token: newToken,
            });
          if (scenario === "deleted")
            await controller.unregisterPushDevice(oldIdentity, oldBinding);
          const now = new Date().toISOString();
          await db.query(
            "UPDATE iam.driver_device_bindings SET status = 'revoked', revoked_at = $2 WHERE binding_id = $1",
            [oldBinding, now],
          );
          profile.recordDeviceBindingRevocation(driverId, oldBinding, now);
          await profile.prepareProfileAuthority(driverId);
          await seedBindingAndProfile(db, {
            driverId,
            bindingId: newBinding,
            deviceId,
          });
          profile.recordDeviceBinding(driverId, {
            bindingId: newBinding,
            deviceId,
            deviceLabel: "PG replacement",
            status: "active",
            issuedAt: now,
            refreshedAt: now,
            revokedAt: null,
          });
          await profile.prepareProfileAuthority(driverId);
          const identity = makeIdentity(driverId, newBinding);
          const selectedToken = scenario === "transfer" ? oldToken : newToken;
          await controller.registerPushDevice(identity, {
            ...body,
            token: selectedToken,
          });
          expect(
            (await repo.resolveActiveTargets(driverId)).map(
              (t) => t.tokenSha256,
            ),
          ).toEqual([sha256(selectedToken)]);
          if (scenario === "reenable" || scenario === "transfer") {
            expect(
              (await controller.unregisterPushDevice(identity, newBinding)).data
                .revoked,
            ).toBe(true);
            expect(await repo.resolveActiveTargets(driverId)).toEqual([]);
            await expect(
              controller.registerPushDevice(identity, {
                ...body,
                token: selectedToken,
              }),
            ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
          } else {
            await expect(
              controller.registerPushDevice(
                identity,
                body,
                scenario === "keyed" ? "pg-fresh-req" : undefined,
                scenario === "keyed" ? "pg-fresh-key" : undefined,
              ),
            ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
            expect(
              (await repo.resolveActiveTargets(driverId)).map(
                (t) => t.tokenSha256,
              ),
            ).toEqual([sha256(newToken)]);
          }
          expect(
            (
              await controller.registerPushDevice(
                identity,
                { ...body, token: selectedToken },
                "pg-retry-req",
                "pg-retry-key",
              )
            ).data.status,
          ).toBe("active");
          const sentTokens: string[] = [];
          const push = new DriverPushService(
            new FcmDriverPushProvider(
              {
                accessToken: vi.fn(async () => ACCESS_TOKEN),
                identityToken: vi.fn(),
              } as unknown as GoogleMetadataTokens,
              vi.fn(async (_url: string | URL, init?: RequestInit) => {
                sentTokens.push(
                  (
                    JSON.parse(String(init?.body)) as {
                      message: { token: string };
                    }
                  ).message.token,
                );
                return new Response(
                  JSON.stringify({
                    name: `projects/${FCM_PROJECT_ID}/messages/direct`,
                  }),
                  {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  },
                );
              }) as unknown as typeof fetch,
            ),
            profile,
            undefined,
            repo,
          );
          const instruction = makeIncidentHoldInstruction(driverId);
          expect(
            (
              await push.sendUrgentInstruction({
                driverId,
                instruction,
                resolveLatestInstruction: async () => ({ instruction }),
              })
            ).status,
          ).toBe("accepted");
          expect(sentTokens).toEqual([selectedToken]);
          if (scenario === "transfer") {
            const otherDriver = freshId("drv_pg_other_holder");
            const otherBinding = freshId("drvbind_pg_other_holder");
            await seedBindingAndProfile(db, {
              driverId: otherDriver,
              bindingId: otherBinding,
              deviceId: freshId("dev_pg_other_holder"),
            });
            const otherIdentity = makeIdentity(otherDriver, otherBinding);
            await controller.registerPushDevice(otherIdentity, body);
            await controller.unregisterPushDevice(otherIdentity, otherBinding);
            await expect(
              controller.registerPushDevice(
                identity,
                body,
                "pg-old-holder-req",
                "pg-old-holder-key",
              ),
            ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
            expect(await repo.resolveActiveTargets(driverId)).toEqual([]);
          }
        }
      } finally {
        await app.close();
      }
    });

    it("rejects an old rotated token across same-device V0078 binding replacement on real PostgreSQL", async () => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, FCM_PROJECT_ID);
      const app = await NestFactory.createApplicationContext(
        DriverProfileModule,
        { logger: false, abortOnError: false },
      );
      try {
        const db = app.get(DatabaseService);
        const repo = app.get(DriverPushTargetRepository);
        const controller = app.get(DriverPushRegistrationController);
        const profileService = app.get(DriverProfileService);
        const driverId = freshId("drv_pg_replace");
        const oldBinding = freshId("drvbind_pg_old");
        const newBinding = freshId("drvbind_pg_new");
        const deviceId = freshId("dev_pg_replace");
        const oldToken = `ci-pg-replaced-old-${randomUUID()}`;
        const currentToken = `ci-pg-replaced-new-${randomUUID()}`;
        const body = {
          platform: "ios",
          appId: "tw.smarttransport.driver",
          appVersion: "1.0.0",
          token: oldToken,
        };
        await seedBindingAndProfile(db, {
          driverId,
          bindingId: oldBinding,
          deviceId,
        });
        const oldIdentity = makeIdentity(driverId, oldBinding);
        await controller.registerPushDevice(oldIdentity, body);
        await controller.registerPushDevice(oldIdentity, {
          ...body,
          token: currentToken,
        });
        const revokedAt = new Date().toISOString();
        await db.query(
          "UPDATE iam.driver_device_bindings SET status = 'revoked', revoked_at = $2 WHERE binding_id = $1",
          [oldBinding, revokedAt],
        );
        profileService.recordDeviceBindingRevocation(
          driverId,
          oldBinding,
          revokedAt,
        );
        await profileService.prepareProfileAuthority(driverId);
        await seedBindingAndProfile(db, {
          driverId,
          bindingId: newBinding,
          deviceId,
        });
        profileService.recordDeviceBinding(driverId, {
          bindingId: newBinding,
          deviceId,
          deviceLabel: "CI replacement device",
          status: "active",
          issuedAt: revokedAt,
          refreshedAt: revokedAt,
          revokedAt: null,
        });
        await profileService.prepareProfileAuthority(driverId);
        const newIdentity = makeIdentity(driverId, newBinding);
        await controller.registerPushDevice(newIdentity, {
          ...body,
          token: currentToken,
        });
        const before = await repo.resolveActiveTargets(driverId);
        expect(before.map((target) => target.tokenSha256)).toEqual([
          sha256(currentToken),
        ]);
        for (const key of [undefined, "pg-fresh-old"]) {
          await expect(
            controller.registerPushDevice(newIdentity, body, key),
          ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
          expect(await repo.resolveActiveTargets(driverId)).toEqual(before);
        }
        const current = await controller.registerPushDevice(
          newIdentity,
          { ...body, token: currentToken },
          "pg-fresh-current",
        );
        expect(current.data.status).toBe("active");
        const sentTokens: string[] = [];
        const push = new DriverPushService(
          new FcmDriverPushProvider(
            {
              accessToken: vi.fn(async () => ACCESS_TOKEN),
              identityToken: vi.fn(),
            } as unknown as GoogleMetadataTokens,
            vi.fn(async (_url: string | URL, init?: RequestInit) => {
              const payload = JSON.parse(String(init?.body)) as {
                message: { token: string };
              };
              sentTokens.push(payload.message.token);
              return new Response(
                JSON.stringify({
                  name: `projects/${FCM_PROJECT_ID}/messages/pg-replaced`,
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }) as unknown as typeof fetch,
          ),
          profileService,
          undefined,
          repo,
        );
        const instruction = makeIncidentHoldInstruction(driverId);
        const delivery = await push.sendUrgentInstruction({
          driverId,
          instruction,
          resolveLatestInstruction: async () => ({ instruction }),
        });
        expect(delivery.status).toBe("accepted");
        expect(sentTokens).toEqual([currentToken]);
      } finally {
        await app.close();
      }
    });

    it("rejects headerless delayed POST after DELETE on real PostgreSQL without displacing current owners", async () => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, FCM_PROJECT_ID);
      const app = await NestFactory.createApplicationContext(
        DriverProfileModule,
        {
          logger: false,
          abortOnError: false,
        },
      );
      try {
        const db = app.get(DatabaseService);
        const controller = app.get(DriverPushRegistrationController);
        const repo = app.get(DriverPushTargetRepository);
        const profileService = app.get(DriverProfileService);
        for (const scenario of ["delete", "rotate", "rebind"] as const) {
          const driverA = freshId("drv_del_a");
          const driverB = freshId("drv_del_b");
          const bindingA = freshId("drvbind_del_a");
          const bindingB = freshId("drvbind_del_b");
          const deviceA = freshId("dev_del_a");
          const deviceB = freshId("dev_del_b");
          const token1 = `ci-pg-del-1-${randomUUID()}`;
          const token2 = `ci-pg-del-2-${randomUUID()}`;
          await seedBindingAndProfile(db, {
            driverId: driverA,
            bindingId: bindingA,
            deviceId: deviceA,
          });
          await seedBindingAndProfile(db, {
            driverId: driverB,
            bindingId: bindingB,
            deviceId: deviceB,
          });
          const identityA = makeIdentity(driverA, bindingA);
          const body = {
            platform: "ios",
            appId: "tw.smarttransport.driver",
            appVersion: "1.0.0",
            token: token1,
          };
          await controller.registerPushDevice(identityA, body);
          await controller.unregisterPushDevice(identityA, bindingA);
          if (scenario === "rotate") {
            await controller.registerPushDevice(identityA, {
              ...body,
              token: token2,
            });
          } else if (scenario === "rebind") {
            // A genuinely new binding remains eligible even without a header.
            await controller.registerPushDevice(
              makeIdentity(driverB, bindingB),
              body,
            );
          }
          const beforeA = await repo.resolveActiveTargets(driverA);
          const beforeB = await repo.resolveActiveTargets(driverB);
          expect(beforeA.map((target) => target.tokenSha256)).toEqual(
            scenario === "rotate" ? [sha256(token2)] : [],
          );
          expect(beforeB.map((target) => target.tokenSha256)).toEqual(
            scenario === "rebind" ? [sha256(token1)] : [],
          );
          await expect(
            controller.registerPushDevice(identityA, body),
          ).rejects.toMatchObject({
            code: "DRIVER_PUSH_TOKEN_STALE",
          });
          expect(await repo.resolveActiveTargets(driverA)).toEqual(beforeA);
          expect(await repo.resolveActiveTargets(driverB)).toEqual(beforeB);

          const sentTokens: string[] = [];
          const push = new DriverPushService(
            new FcmDriverPushProvider(
              {
                accessToken: vi.fn(async () => ACCESS_TOKEN),
                identityToken: vi.fn(),
              } as unknown as GoogleMetadataTokens,
              vi.fn(async (_url: string | URL, init?: RequestInit) => {
                const payload = JSON.parse(String(init?.body)) as {
                  message: { token: string };
                };
                sentTokens.push(payload.message.token);
                return new Response(
                  JSON.stringify({
                    name: `projects/${FCM_PROJECT_ID}/messages/pg-del`,
                  }),
                  {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  },
                );
              }) as unknown as typeof fetch,
            ),
            profileService,
            undefined,
            repo,
          );
          const instruction = makeIncidentHoldInstruction(driverA);
          const result = await push.sendUrgentInstruction({
            driverId: driverA,
            instruction,
            resolveLatestInstruction: async () => ({ instruction }),
          });
          if (scenario === "rotate") {
            expect(result.status).toBe("accepted");
            expect(sentTokens).toEqual([token2]);
          } else {
            expect(result).toMatchObject({
              status: "rejected",
              reason: "no_active_device",
            });
            expect(sentTokens).toEqual([]);
          }
          expect(sentTokens).not.toContain(token1);
        }

        const driverRace = freshId("drv_del_race");
        const bindingRace = freshId("drvbind_del_race");
        const deviceRace = freshId("dev_del_race");
        await seedBindingAndProfile(db, {
          driverId: driverRace,
          bindingId: bindingRace,
          deviceId: deviceRace,
        });
        const identityRace = makeIdentity(driverRace, bindingRace);
        const raceBody = {
          platform: "ios",
          appId: "tw.smarttransport.driver",
          appVersion: "1.0.0",
          token: `ci-pg-del-race-${randomUUID()}`,
        };
        await controller.registerPushDevice(identityRace, raceBody);
        const [replay, removal] = await Promise.allSettled([
          controller.registerPushDevice(identityRace, raceBody),
          controller.unregisterPushDevice(identityRace, bindingRace),
        ]);
        expect(removal.status).toBe("fulfilled");
        expect(["fulfilled", "rejected"]).toContain(replay.status);
        expect(await repo.resolveActiveTargets(driverRace)).toEqual([]);
        await expect(
          controller.registerPushDevice(identityRace, raceBody),
        ).rejects.toMatchObject({
          code: "DRIVER_PUSH_TOKEN_STALE",
        });
      } finally {
        await app.close();
      }
    });

    it("rejects a rotated token resurrected by a new driver or device claiming the slot on real PostgreSQL", async () => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, FCM_PROJECT_ID);
      const app = await NestFactory.createApplicationContext(
        DriverProfileModule,
        { logger: false, abortOnError: false },
      );
      try {
        const db = app.get(DatabaseService);
        const repo = app.get(DriverPushTargetRepository);
        const controller = app.get(DriverPushRegistrationController);
        const profileService = app.get(DriverProfileService);

        for (const scenario of ["account-switch", "device-switch"] as const) {
          const driverA = freshId("drv_pg_rot_old");
          const bindingA = freshId("drvbind_pg_rot_old");
          const deviceA = freshId("dev_pg_rot_old");
          const tokOld = `ci-pg-rot-old-${randomUUID()}`;
          const tokCurrent = `ci-pg-rot-current-${randomUUID()}`;
          await seedBindingAndProfile(db, {
            driverId: driverA,
            bindingId: bindingA,
            deviceId: deviceA,
          });
          const identityA = makeIdentity(driverA, bindingA);
          const body = {
            platform: "ios",
            appId: "tw.smarttransport.driver",
            appVersion: "1.0.0",
            token: tokOld,
          };
          await controller.registerPushDevice(identityA, body);
          await controller.registerPushDevice(identityA, {
            ...body,
            token: tokCurrent,
          });

          const revokedAt = new Date().toISOString();
          await db.query(
            "UPDATE iam.driver_device_bindings SET status = 'revoked', revoked_at = $2 WHERE binding_id = $1",
            [bindingA, revokedAt],
          );
          profileService.recordDeviceBindingRevocation(
            driverA,
            bindingA,
            revokedAt,
          );
          await profileService.prepareProfileAuthority(driverA);

          const newDriverId =
            scenario === "account-switch" ? freshId("drv_pg_rot_new") : driverA;
          const newDeviceId =
            scenario === "device-switch" ? freshId("dev_pg_rot_new") : deviceA;
          const newBinding = freshId("drvbind_pg_rot_new");
          await seedBindingAndProfile(db, {
            driverId: newDriverId,
            bindingId: newBinding,
            deviceId: newDeviceId,
          });
          await profileService.prepareProfileAuthority(newDriverId);
          const newIdentity = makeIdentity(newDriverId, newBinding);

          const moved = await controller.registerPushDevice(newIdentity, {
            ...body,
            token: tokCurrent,
          });
          expect(moved.data.status).toBe("active");
          const before = await repo.resolveActiveTargets(newDriverId);
          expect(before.map((target) => target.tokenSha256)).toEqual([
            sha256(tokCurrent),
          ]);

          for (const key of [undefined, "pg-rot-replay-key"]) {
            await expect(
              controller.registerPushDevice(newIdentity, body, key, key),
            ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
            expect(await repo.resolveActiveTargets(newDriverId)).toEqual(
              before,
            );
          }
          if (scenario === "account-switch") {
            expect(await repo.resolveActiveTargets(driverA)).toEqual([]);
          }

          const current = await controller.registerPushDevice(
            newIdentity,
            { ...body, token: tokCurrent },
            "pg-rot-retry-req",
            "pg-rot-retry-key",
          );
          expect(current.data.status).toBe("active");

          const sentTokens: string[] = [];
          const push = new DriverPushService(
            new FcmDriverPushProvider(
              {
                accessToken: vi.fn(async () => ACCESS_TOKEN),
                identityToken: vi.fn(),
              } as unknown as GoogleMetadataTokens,
              vi.fn(async (_url: string | URL, init?: RequestInit) => {
                const payload = JSON.parse(String(init?.body)) as {
                  message: { token: string };
                };
                sentTokens.push(payload.message.token);
                return new Response(
                  JSON.stringify({
                    name: `projects/${FCM_PROJECT_ID}/messages/pg-rot-new-holder`,
                  }),
                  {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  },
                );
              }) as unknown as typeof fetch,
            ),
            profileService,
            undefined,
            repo,
          );
          const instruction = makeIncidentHoldInstruction(newDriverId);
          const delivery = await push.sendUrgentInstruction({
            driverId: newDriverId,
            instruction,
            resolveLatestInstruction: async () => ({ instruction }),
          });
          expect(delivery.status).toBe("accepted");
          expect(sentTokens).toEqual([tokCurrent]);
          expect(sentTokens).not.toContain(tokOld);
        }
      } finally {
        await app.close();
      }
    });

    it("permits an explicit re-registration after two consecutive same-device rebinds on real PostgreSQL", async () => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, FCM_PROJECT_ID);
      const app = await NestFactory.createApplicationContext(
        DriverProfileModule,
        { logger: false, abortOnError: false },
      );
      try {
        const db = app.get(DatabaseService);
        const repo = app.get(DriverPushTargetRepository);
        const controller = app.get(DriverPushRegistrationController);
        const profileService = app.get(DriverProfileService);

        const driverId = freshId("drv_pg_chain");
        const deviceId = freshId("dev_pg_chain");
        const b1 = freshId("drvbind_pg_chain_b1");
        const b2 = freshId("drvbind_pg_chain_b2");
        const b3 = freshId("drvbind_pg_chain_b3");
        const token = `ci-pg-chain-${randomUUID()}`;
        const body = {
          platform: "ios",
          appId: "tw.smarttransport.driver",
          appVersion: "1.0.0",
          token,
        };

        await seedBindingAndProfile(db, { driverId, bindingId: b1, deviceId });
        const identityB1 = makeIdentity(driverId, b1);
        await controller.registerPushDevice(identityB1, body);

        let revokedAt = new Date().toISOString();
        await db.query(
          "UPDATE iam.driver_device_bindings SET status = 'revoked', revoked_at = $2 WHERE binding_id = $1",
          [b1, revokedAt],
        );
        profileService.recordDeviceBindingRevocation(driverId, b1, revokedAt);
        await profileService.prepareProfileAuthority(driverId);
        await seedBindingAndProfile(db, { driverId, bindingId: b2, deviceId });
        await profileService.prepareProfileAuthority(driverId);
        const identityB2 = makeIdentity(driverId, b2);
        await controller.registerPushDevice(identityB2, body);
        expect(
          (await controller.unregisterPushDevice(identityB2, b2)).data.revoked,
        ).toBe(true);
        expect(await repo.resolveActiveTargets(driverId)).toEqual([]);

        revokedAt = new Date().toISOString();
        await db.query(
          "UPDATE iam.driver_device_bindings SET status = 'revoked', revoked_at = $2 WHERE binding_id = $1",
          [b2, revokedAt],
        );
        profileService.recordDeviceBindingRevocation(driverId, b2, revokedAt);
        await profileService.prepareProfileAuthority(driverId);
        await seedBindingAndProfile(db, { driverId, bindingId: b3, deviceId });
        await profileService.prepareProfileAuthority(driverId);
        const identityB3 = makeIdentity(driverId, b3);

        await expect(
          controller.registerPushDevice(identityB3, body),
        ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });

        const current = await controller.registerPushDevice(
          identityB3,
          body,
          "pg-chain-fresh-req",
          "pg-chain-fresh-key",
        );
        expect(current.data.status).toBe("active");
        expect(
          (await repo.resolveActiveTargets(driverId)).map((t) => t.tokenSha256),
        ).toEqual([sha256(token)]);

        const sentTokens: string[] = [];
        const push = new DriverPushService(
          new FcmDriverPushProvider(
            {
              accessToken: vi.fn(async () => ACCESS_TOKEN),
              identityToken: vi.fn(),
            } as unknown as GoogleMetadataTokens,
            vi.fn(async (_url: string | URL, init?: RequestInit) => {
              const payload = JSON.parse(String(init?.body)) as {
                message: { token: string };
              };
              sentTokens.push(payload.message.token);
              return new Response(
                JSON.stringify({
                  name: `projects/${FCM_PROJECT_ID}/messages/pg-chain`,
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }) as unknown as typeof fetch,
          ),
          profileService,
          undefined,
          repo,
        );
        const instruction = makeIncidentHoldInstruction(driverId);
        const delivery = await push.sendUrgentInstruction({
          driverId,
          instruction,
          resolveLatestInstruction: async () => ({ instruction }),
        });
        expect(delivery.status).toBe("accepted");
        expect(sentTokens).toEqual([token]);
      } finally {
        await app.close();
      }
    });

    it("rejects a direct replay of a superseded token when a new driver or device claims the slot without an intervening rotation on real PostgreSQL", async () => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, FCM_PROJECT_ID);
      const app = await NestFactory.createApplicationContext(
        DriverProfileModule,
        { logger: false, abortOnError: false },
      );
      try {
        const db = app.get(DatabaseService);
        const repo = app.get(DriverPushTargetRepository);
        const controller = app.get(DriverPushRegistrationController);
        const profileService = app.get(DriverProfileService);

        for (const scenario of ["account-switch", "device-switch"] as const) {
          for (const deleteFirst of [false, true]) {
            const driverA = freshId("drv_pg_direct_old");
            const bindingA = freshId("drvbind_pg_direct_old");
            const deviceA = freshId("dev_pg_direct_old");
            const tokOld = `ci-pg-direct-old-${randomUUID()}`;
            const tokCurrent = `ci-pg-direct-current-${randomUUID()}`;
            await seedBindingAndProfile(db, {
              driverId: driverA,
              bindingId: bindingA,
              deviceId: deviceA,
            });
            const identityA = makeIdentity(driverA, bindingA);
            const body = {
              platform: "ios",
              appId: "tw.smarttransport.driver",
              appVersion: "1.0.0",
              token: tokOld,
            };
            await controller.registerPushDevice(identityA, body);
            if (deleteFirst) {
              await controller.unregisterPushDevice(identityA, bindingA);
            }

            const revokedAt = new Date().toISOString();
            await db.query(
              "UPDATE iam.driver_device_bindings SET status = 'revoked', revoked_at = $2 WHERE binding_id = $1",
              [bindingA, revokedAt],
            );
            profileService.recordDeviceBindingRevocation(
              driverA,
              bindingA,
              revokedAt,
            );
            await profileService.prepareProfileAuthority(driverA);

            const newDriverId =
              scenario === "account-switch"
                ? freshId("drv_pg_direct_new")
                : driverA;
            const newDeviceId =
              scenario === "device-switch"
                ? freshId("dev_pg_direct_new")
                : deviceA;
            const newBinding = freshId("drvbind_pg_direct_new");
            await seedBindingAndProfile(db, {
              driverId: newDriverId,
              bindingId: newBinding,
              deviceId: newDeviceId,
            });
            await profileService.prepareProfileAuthority(newDriverId);
            const newIdentity = makeIdentity(newDriverId, newBinding);

            const moved = await controller.registerPushDevice(newIdentity, {
              ...body,
              token: tokCurrent,
            });
            expect(moved.data.status).toBe("active");
            const before = await repo.resolveActiveTargets(newDriverId);
            expect(before.map((target) => target.tokenSha256)).toEqual([
              sha256(tokCurrent),
            ]);
            if (scenario === "account-switch") {
              expect(await repo.resolveActiveTargets(driverA)).toEqual([]);
            }

            for (const key of [undefined, "pg-direct-replay-key"]) {
              await expect(
                controller.registerPushDevice(newIdentity, body, key, key),
              ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
              expect(await repo.resolveActiveTargets(newDriverId)).toEqual(
                before,
              );
            }

            const current = await controller.registerPushDevice(
              newIdentity,
              { ...body, token: tokCurrent },
              "pg-direct-retry-req",
              "pg-direct-retry-key",
            );
            expect(current.data.status).toBe("active");

            const sentTokens: string[] = [];
            const push = new DriverPushService(
              new FcmDriverPushProvider(
                {
                  accessToken: vi.fn(async () => ACCESS_TOKEN),
                  identityToken: vi.fn(),
                } as unknown as GoogleMetadataTokens,
                vi.fn(async (_url: string | URL, init?: RequestInit) => {
                  const payload = JSON.parse(String(init?.body)) as {
                    message: { token: string };
                  };
                  sentTokens.push(payload.message.token);
                  return new Response(
                    JSON.stringify({
                      name: `projects/${FCM_PROJECT_ID}/messages/pg-direct-new-holder`,
                    }),
                    {
                      status: 200,
                      headers: { "content-type": "application/json" },
                    },
                  );
                }) as unknown as typeof fetch,
              ),
              profileService,
              undefined,
              repo,
            );
            const instruction = makeIncidentHoldInstruction(newDriverId);
            const delivery = await push.sendUrgentInstruction({
              driverId: newDriverId,
              instruction,
              resolveLatestInstruction: async () => ({ instruction }),
            });
            expect(delivery.status).toBe("accepted");
            expect(sentTokens).toEqual([tokCurrent]);
            expect(sentTokens).not.toContain(tokOld);
          }
        }
      } finally {
        await app.close();
      }
    });

    it("rejects a headerless resend after a single same-device rebind whose DELETE landed on the superseded binding on real PostgreSQL", async () => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, FCM_PROJECT_ID);
      const app = await NestFactory.createApplicationContext(
        DriverProfileModule,
        { logger: false, abortOnError: false },
      );
      try {
        const db = app.get(DatabaseService);
        const repo = app.get(DriverPushTargetRepository);
        const controller = app.get(DriverPushRegistrationController);
        const profileService = app.get(DriverProfileService);

        const driverId = freshId("drv_pg_single_rebind");
        const deviceId = freshId("dev_pg_single_rebind");
        const b1 = freshId("drvbind_pg_single_rebind_b1");
        const b2 = freshId("drvbind_pg_single_rebind_b2");
        const token = `ci-pg-single-rebind-${randomUUID()}`;
        const body = {
          platform: "ios",
          appId: "tw.smarttransport.driver",
          appVersion: "1.0.0",
          token,
        };

        await seedBindingAndProfile(db, { driverId, bindingId: b1, deviceId });
        const identityB1 = makeIdentity(driverId, b1);
        await controller.registerPushDevice(identityB1, body);
        expect(
          (await controller.unregisterPushDevice(identityB1, b1)).data.revoked,
        ).toBe(true);
        expect(await repo.resolveActiveTargets(driverId)).toEqual([]);

        const revokedAt = new Date().toISOString();
        await db.query(
          "UPDATE iam.driver_device_bindings SET status = 'revoked', revoked_at = $2 WHERE binding_id = $1",
          [b1, revokedAt],
        );
        profileService.recordDeviceBindingRevocation(driverId, b1, revokedAt);
        await profileService.prepareProfileAuthority(driverId);
        await seedBindingAndProfile(db, { driverId, bindingId: b2, deviceId });
        await profileService.prepareProfileAuthority(driverId);
        const identityB2 = makeIdentity(driverId, b2);

        await expect(
          controller.registerPushDevice(identityB2, body),
        ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
        expect(await repo.resolveActiveTargets(driverId)).toEqual([]);

        const current = await controller.registerPushDevice(
          identityB2,
          body,
          "pg-single-rebind-fresh-req",
          "pg-single-rebind-fresh-key",
        );
        expect(current.data.status).toBe("active");
        expect(
          (await repo.resolveActiveTargets(driverId)).map((t) => t.tokenSha256),
        ).toEqual([sha256(token)]);

        const sentTokens: string[] = [];
        const push = new DriverPushService(
          new FcmDriverPushProvider(
            {
              accessToken: vi.fn(async () => ACCESS_TOKEN),
              identityToken: vi.fn(),
            } as unknown as GoogleMetadataTokens,
            vi.fn(async (_url: string | URL, init?: RequestInit) => {
              const payload = JSON.parse(String(init?.body)) as {
                message: { token: string };
              };
              sentTokens.push(payload.message.token);
              return new Response(
                JSON.stringify({
                  name: `projects/${FCM_PROJECT_ID}/messages/pg-single-rebind`,
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }) as unknown as typeof fetch,
          ),
          profileService,
          undefined,
          repo,
        );
        const instruction = makeIncidentHoldInstruction(driverId);
        const delivery = await push.sendUrgentInstruction({
          driverId,
          instruction,
          resolveLatestInstruction: async () => ({ instruction }),
        });
        expect(delivery.status).toBe("accepted");
        expect(sentTokens).toEqual([token]);
      } finally {
        await app.close();
      }
    });

    it("rejects a transferred old token replayed on the other split slot in both directions while keeping valid transfers on real PostgreSQL", async () => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, FCM_PROJECT_ID);
      const app = await NestFactory.createApplicationContext(
        DriverProfileModule,
        { logger: false, abortOnError: false },
      );
      try {
        const db = app.get(DatabaseService);
        const repo = app.get(DriverPushTargetRepository);
        const controller = app.get(DriverPushRegistrationController);
        const profileService = app.get(DriverProfileService);

        const makeStubPush = (sentTokens: string[]) =>
          new DriverPushService(
            new FcmDriverPushProvider(
              {
                accessToken: vi.fn(async () => ACCESS_TOKEN),
                identityToken: vi.fn(),
              } as unknown as GoogleMetadataTokens,
              vi.fn(async (_url: string | URL, init?: RequestInit) => {
                const payload = JSON.parse(String(init?.body)) as {
                  message: { token: string };
                };
                sentTokens.push(payload.message.token);
                return new Response(
                  JSON.stringify({
                    name: `projects/${FCM_PROJECT_ID}/messages/pg-split-slot`,
                  }),
                  {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  },
                );
              }) as unknown as typeof fetch,
            ),
            profileService,
            undefined,
            repo,
          );

        const setupSplit = async () => {
          const driverA = freshId("drv_pg_split_a");
          const driverB = freshId("drv_pg_split_b");
          const bindingA1 = freshId("drvbind_pg_split_a1");
          const bindingB2 = freshId("drvbind_pg_split_b2");
          const bindingBOnD1 = freshId("drvbind_pg_split_bd1");
          const bindingAOnD3 = freshId("drvbind_pg_split_ad3");
          const deviceD1 = freshId("dev_pg_split_d1");
          const deviceD2 = freshId("dev_pg_split_d2");
          const deviceD3 = freshId("dev_pg_split_d3");
          const tok1 = `ci-pg-split-1-${randomUUID()}`;
          const tok2 = `ci-pg-split-2-${randomUUID()}`;
          const body1 = {
            platform: "ios",
            appId: "tw.smarttransport.driver",
            appVersion: "1.0.0",
            token: tok1,
          };
          const body2 = { ...body1, token: tok2 };

          await seedBindingAndProfile(db, {
            driverId: driverA,
            bindingId: bindingA1,
            deviceId: deviceD1,
          });
          await profileService.prepareProfileAuthority(driverA);
          await seedBindingAndProfile(db, {
            driverId: driverB,
            bindingId: bindingB2,
            deviceId: deviceD2,
          });
          await profileService.prepareProfileAuthority(driverB);

          return {
            driverA,
            driverB,
            bindingA1,
            bindingB2,
            bindingBOnD1,
            bindingAOnD3,
            deviceD1,
            deviceD3,
            tok1,
            tok2,
            body1,
            body2,
          };
        };

        const rebindSplit = async (
          ctx: Awaited<ReturnType<typeof setupSplit>>,
        ) => {
          const revokedAt = new Date().toISOString();
          await db.query(
            "UPDATE iam.driver_device_bindings SET status = 'revoked', revoked_at = $2 WHERE binding_id = ANY($1::text[])",
            [[ctx.bindingA1, ctx.bindingB2], revokedAt],
          );
          profileService.recordDeviceBindingRevocation(
            ctx.driverA,
            ctx.bindingA1,
            revokedAt,
          );
          await profileService.prepareProfileAuthority(ctx.driverA);
          profileService.recordDeviceBindingRevocation(
            ctx.driverB,
            ctx.bindingB2,
            revokedAt,
          );
          await profileService.prepareProfileAuthority(ctx.driverB);

          await seedBindingAndProfile(db, {
            driverId: ctx.driverB,
            bindingId: ctx.bindingBOnD1,
            deviceId: ctx.deviceD1,
          });
          await profileService.prepareProfileAuthority(ctx.driverB);
          await seedBindingAndProfile(db, {
            driverId: ctx.driverA,
            bindingId: ctx.bindingAOnD3,
            deviceId: ctx.deviceD3,
          });
          await profileService.prepareProfileAuthority(ctx.driverA);

          return {
            identityA: makeIdentity(ctx.driverA, ctx.bindingAOnD3),
            identityB: makeIdentity(ctx.driverB, ctx.bindingBOnD1),
          };
        };

        for (const direction of ["two-devices", "inverse"] as const) {
          for (const mode of [
            "headerless",
            "fresh-key",
            "delete-first",
          ] as const) {
            const ctx = await setupSplit();
            const initialA = makeIdentity(ctx.driverA, ctx.bindingA1);
            await controller.registerPushDevice(initialA, ctx.body1);
            if (mode === "delete-first") {
              expect(
                (await controller.unregisterPushDevice(initialA, ctx.bindingA1))
                  .data.revoked,
              ).toBe(true);
            }

            const { identityA, identityB } = await rebindSplit(ctx);
            const t1Holder =
              direction === "two-devices" ? identityB : identityA;
            const t2Holder =
              direction === "two-devices" ? identityA : identityB;
            const t1Driver =
              direction === "two-devices" ? ctx.driverB : ctx.driverA;
            const t2Driver =
              direction === "two-devices" ? ctx.driverA : ctx.driverB;

            await controller.registerPushDevice(t1Holder, ctx.body1);
            await controller.registerPushDevice(t2Holder, ctx.body2);

            const beforeT1 = await repo.resolveActiveTargets(t1Driver);
            const beforeT2 = await repo.resolveActiveTargets(t2Driver);
            expect(beforeT1.map((t) => t.tokenSha256)).toEqual([
              sha256(ctx.tok1),
            ]);
            expect(beforeT2.map((t) => t.tokenSha256)).toEqual([
              sha256(ctx.tok2),
            ]);

            const staleKey =
              mode === "fresh-key"
                ? `pg-split-stale-${direction}-${randomUUID()}`
                : undefined;
            await expect(
              controller.registerPushDevice(
                t2Holder,
                ctx.body1,
                staleKey,
                staleKey,
              ),
            ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });

            expect(await repo.resolveActiveTargets(t1Driver)).toEqual(beforeT1);
            expect(await repo.resolveActiveTargets(t2Driver)).toEqual(beforeT2);

            const sentTokens: string[] = [];
            const instruction = makeIncidentHoldInstruction(t2Driver);
            const delivery = await makeStubPush(
              sentTokens,
            ).sendUrgentInstruction({
              driverId: t2Driver,
              instruction,
              resolveLatestInstruction: async () => ({ instruction }),
            });
            expect(delivery.status).toBe("accepted");
            expect(sentTokens).toEqual([ctx.tok2]);
            expect(sentTokens).not.toContain(ctx.tok1);

            const retryT2Key = `pg-split-retry-t2-${randomUUID()}`;
            expect(
              (
                await controller.registerPushDevice(
                  t2Holder,
                  ctx.body2,
                  retryT2Key,
                  retryT2Key,
                )
              ).data.status,
            ).toBe("active");
            const retryT1Key = `pg-split-retry-t1-${randomUUID()}`;
            expect(
              (
                await controller.registerPushDevice(
                  t1Holder,
                  ctx.body1,
                  retryT1Key,
                  retryT1Key,
                )
              ).data.status,
            ).toBe("active");
          }
        }

        // Positive control 1: unrelated holder C on D4 after stale rejection.
        const pos1 = await setupSplit();
        await controller.registerPushDevice(
          makeIdentity(pos1.driverA, pos1.bindingA1),
          pos1.body1,
        );
        const pos1Ids = await rebindSplit(pos1);
        await controller.registerPushDevice(pos1Ids.identityB, pos1.body1);
        await controller.registerPushDevice(pos1Ids.identityA, pos1.body2);
        await expect(
          controller.registerPushDevice(pos1Ids.identityA, pos1.body1),
        ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
        const driverC1 = freshId("drv_pg_split_c1");
        const bindingC1 = freshId("drvbind_pg_split_c1");
        await seedBindingAndProfile(db, {
          driverId: driverC1,
          bindingId: bindingC1,
          deviceId: freshId("dev_pg_split_d4"),
        });
        await profileService.prepareProfileAuthority(driverC1);
        expect(
          (
            await controller.registerPushDevice(
              makeIdentity(driverC1, bindingC1),
              pos1.body1,
            )
          ).data.status,
        ).toBe("active");
        expect(
          (await repo.resolveActiveTargets(pos1.driverA)).map(
            (t) => t.tokenSha256,
          ),
        ).toEqual([sha256(pos1.tok2)]);

        // Positive control 2: unrelated holder C taking over D1 after B/D1 revoked.
        const pos2 = await setupSplit();
        await controller.registerPushDevice(
          makeIdentity(pos2.driverA, pos2.bindingA1),
          pos2.body1,
        );
        const pos2Ids = await rebindSplit(pos2);
        await controller.registerPushDevice(pos2Ids.identityB, pos2.body1);
        await controller.registerPushDevice(pos2Ids.identityA, pos2.body2);
        const pos2RevokedAt = new Date().toISOString();
        await db.query(
          "UPDATE iam.driver_device_bindings SET status = 'revoked', revoked_at = $2 WHERE binding_id = $1",
          [pos2.bindingBOnD1, pos2RevokedAt],
        );
        profileService.recordDeviceBindingRevocation(
          pos2.driverB,
          pos2.bindingBOnD1,
          pos2RevokedAt,
        );
        await profileService.prepareProfileAuthority(pos2.driverB);
        const driverC2 = freshId("drv_pg_split_c2");
        const bindingC2 = freshId("drvbind_pg_split_c2");
        await seedBindingAndProfile(db, {
          driverId: driverC2,
          bindingId: bindingC2,
          deviceId: pos2.deviceD1,
        });
        await profileService.prepareProfileAuthority(driverC2);
        expect(
          (
            await controller.registerPushDevice(
              makeIdentity(driverC2, bindingC2),
              pos2.body1,
            )
          ).data.status,
        ).toBe("active");
        expect(
          (await repo.resolveActiveTargets(pos2.driverA)).map(
            (t) => t.tokenSha256,
          ),
        ).toEqual([sha256(pos2.tok2)]);

        // Positive control 3: active holder B/D1 rebinds on D1, DELETEs, rejects headerless, re-enables with fresh key.
        const pos3 = await setupSplit();
        await controller.registerPushDevice(
          makeIdentity(pos3.driverA, pos3.bindingA1),
          pos3.body1,
        );
        const pos3Ids = await rebindSplit(pos3);
        await controller.registerPushDevice(pos3Ids.identityB, pos3.body1);
        await controller.registerPushDevice(pos3Ids.identityA, pos3.body2);
        const pos3RevokedAt = new Date().toISOString();
        await db.query(
          "UPDATE iam.driver_device_bindings SET status = 'revoked', revoked_at = $2 WHERE binding_id = $1",
          [pos3.bindingBOnD1, pos3RevokedAt],
        );
        profileService.recordDeviceBindingRevocation(
          pos3.driverB,
          pos3.bindingBOnD1,
          pos3RevokedAt,
        );
        await profileService.prepareProfileAuthority(pos3.driverB);
        const bindingBV2 = freshId("drvbind_pg_split_bd1_v2");
        await seedBindingAndProfile(db, {
          driverId: pos3.driverB,
          bindingId: bindingBV2,
          deviceId: pos3.deviceD1,
        });
        await profileService.prepareProfileAuthority(pos3.driverB);
        const identityBV2 = makeIdentity(pos3.driverB, bindingBV2);
        expect(
          (await controller.registerPushDevice(identityBV2, pos3.body1)).data
            .status,
        ).toBe("active");
        expect(
          (await controller.unregisterPushDevice(identityBV2, bindingBV2)).data
            .revoked,
        ).toBe(true);
        await expect(
          controller.registerPushDevice(identityBV2, pos3.body1),
        ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
        const reenableKey = `pg-split-bd1-reenable-${randomUUID()}`;
        expect(
          (
            await controller.registerPushDevice(
              identityBV2,
              pos3.body1,
              reenableKey,
              reenableKey,
            )
          ).data.status,
        ).toBe("active");
        expect(
          (await repo.resolveActiveTargets(pos3.driverA)).map(
            (t) => t.tokenSha256,
          ),
        ).toEqual([sha256(pos3.tok2)]);
      } finally {
        await app.close();
      }
    });

    it("blocks pre-T2 replay after holder DELETE and allows reversed-order split-slot handoff in both directions on real PostgreSQL", async () => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, FCM_PROJECT_ID);
      const app = await NestFactory.createApplicationContext(
        DriverProfileModule,
        { logger: false, abortOnError: false },
      );
      try {
        const db = app.get(DatabaseService);
        const repo = app.get(DriverPushTargetRepository);
        const controller = app.get(DriverPushRegistrationController);
        const profileService = app.get(DriverProfileService);

        const makeStubPush = (sentTokens: string[]) =>
          new DriverPushService(
            new FcmDriverPushProvider(
              {
                accessToken: vi.fn(async () => ACCESS_TOKEN),
                identityToken: vi.fn(),
              } as unknown as GoogleMetadataTokens,
              vi.fn(async (_url: string | URL, init?: RequestInit) => {
                const payload = JSON.parse(String(init?.body)) as {
                  message: { token: string };
                };
                sentTokens.push(payload.message.token);
                return new Response(
                  JSON.stringify({
                    name: `projects/${FCM_PROJECT_ID}/messages/pg-split-timing`,
                  }),
                  {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  },
                );
              }) as unknown as typeof fetch,
            ),
            profileService,
            undefined,
            repo,
          );

        const setupSplit = async () => {
          const driverA = freshId("drv_pg_split_t_a");
          const driverB = freshId("drv_pg_split_t_b");
          const bindingA1 = freshId("drvbind_pg_split_t_a1");
          const bindingB2 = freshId("drvbind_pg_split_t_b2");
          const bindingBOnD1 = freshId("drvbind_pg_split_t_bd1");
          const bindingAOnD3 = freshId("drvbind_pg_split_t_ad3");
          const deviceD1 = freshId("dev_pg_split_t_d1");
          const deviceD2 = freshId("dev_pg_split_t_d2");
          const deviceD3 = freshId("dev_pg_split_t_d3");
          const tok1 = `ci-pg-split-t1-${randomUUID()}`;
          const tok2 = `ci-pg-split-t2-${randomUUID()}`;
          const body1 = {
            platform: "ios",
            appId: "tw.smarttransport.driver",
            appVersion: "1.0.0",
            token: tok1,
          };
          const body2 = { ...body1, token: tok2 };

          await seedBindingAndProfile(db, {
            driverId: driverA,
            bindingId: bindingA1,
            deviceId: deviceD1,
          });
          await profileService.prepareProfileAuthority(driverA);
          await seedBindingAndProfile(db, {
            driverId: driverB,
            bindingId: bindingB2,
            deviceId: deviceD2,
          });
          await profileService.prepareProfileAuthority(driverB);

          await controller.registerPushDevice(
            makeIdentity(driverA, bindingA1),
            body1,
          );

          const revokedAt = new Date().toISOString();
          await db.query(
            "UPDATE iam.driver_device_bindings SET status = 'revoked', revoked_at = $2 WHERE binding_id = ANY($1::text[])",
            [[bindingA1, bindingB2], revokedAt],
          );
          profileService.recordDeviceBindingRevocation(
            driverA,
            bindingA1,
            revokedAt,
          );
          await profileService.prepareProfileAuthority(driverA);
          profileService.recordDeviceBindingRevocation(
            driverB,
            bindingB2,
            revokedAt,
          );
          await profileService.prepareProfileAuthority(driverB);

          await seedBindingAndProfile(db, {
            driverId: driverB,
            bindingId: bindingBOnD1,
            deviceId: deviceD1,
          });
          await profileService.prepareProfileAuthority(driverB);
          await seedBindingAndProfile(db, {
            driverId: driverA,
            bindingId: bindingAOnD3,
            deviceId: deviceD3,
          });
          await profileService.prepareProfileAuthority(driverA);

          return {
            driverA,
            driverB,
            bindingBOnD1,
            bindingAOnD3,
            deviceD1,
            deviceD3,
            tok1,
            tok2,
            body1,
            body2,
            identityA: makeIdentity(driverA, bindingAOnD3),
            identityB: makeIdentity(driverB, bindingBOnD1),
          };
        };

        for (const direction of ["two-devices", "inverse"] as const) {
          // P1 #1: H cancels push before R registers T2.
          for (const mode of ["headerless", "fresh-key"] as const) {
            const ctx = await setupSplit();
            const holder =
              direction === "two-devices" ? ctx.identityB : ctx.identityA;
            const rival =
              direction === "two-devices" ? ctx.identityA : ctx.identityB;
            const holderBindingId =
              direction === "two-devices" ? ctx.bindingBOnD1 : ctx.bindingAOnD3;
            const holderDriverId =
              direction === "two-devices" ? ctx.driverB : ctx.driverA;
            const rivalDriverId =
              direction === "two-devices" ? ctx.driverA : ctx.driverB;
            const holderDeviceId =
              direction === "two-devices" ? ctx.deviceD1 : ctx.deviceD3;

            await controller.registerPushDevice(holder, ctx.body1);
            expect(
              (await controller.unregisterPushDevice(holder, holderBindingId))
                .data.revoked,
            ).toBe(true);

            const staleKey =
              mode === "fresh-key"
                ? `pg-split-pre-t2-stale-${randomUUID()}`
                : undefined;
            await expect(
              controller.registerPushDevice(
                rival,
                ctx.body1,
                staleKey,
                staleKey,
              ),
            ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });

            expect(await repo.resolveActiveTargets(rivalDriverId)).toEqual([]);
            expect(await repo.resolveActiveTargets(holderDriverId)).toEqual([]);

            const rivalSent: string[] = [];
            const rivalInstruction = makeIncidentHoldInstruction(rivalDriverId);
            const rivalDelivery = await makeStubPush(
              rivalSent,
            ).sendUrgentInstruction({
              driverId: rivalDriverId,
              instruction: rivalInstruction,
              resolveLatestInstruction: async () => ({
                instruction: rivalInstruction,
              }),
            });
            expect(rivalDelivery).toMatchObject({
              status: "rejected",
              reason: "no_active_device",
            });
            expect(rivalSent).toEqual([]);

            await expect(
              controller.registerPushDevice(holder, ctx.body1),
            ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });

            const resumeKey = `pg-split-holder-resume-${randomUUID()}`;
            expect(
              (
                await controller.registerPushDevice(
                  holder,
                  ctx.body1,
                  resumeKey,
                  resumeKey,
                )
              ).data.status,
            ).toBe("active");

            const holderSent: string[] = [];
            const holderInstruction =
              makeIncidentHoldInstruction(holderDriverId);
            const holderDelivery = await makeStubPush(
              holderSent,
            ).sendUrgentInstruction({
              driverId: holderDriverId,
              instruction: holderInstruction,
              resolveLatestInstruction: async () => ({
                instruction: holderInstruction,
              }),
            });
            expect(holderDelivery.status).toBe("accepted");
            expect(holderSent).toEqual([ctx.tok1]);

            // Legitimate subsequent handoff after holder DELETE and V0078 revocation.
            expect(
              (await controller.unregisterPushDevice(holder, holderBindingId))
                .data.revoked,
            ).toBe(true);
            const revokeHolderAt = new Date().toISOString();
            await db.query(
              "UPDATE iam.driver_device_bindings SET status = 'revoked', revoked_at = $2 WHERE binding_id = $1",
              [holderBindingId, revokeHolderAt],
            );
            profileService.recordDeviceBindingRevocation(
              holderDriverId,
              holderBindingId,
              revokeHolderAt,
            );
            await profileService.prepareProfileAuthority(holderDriverId);
            const driverC = freshId("drv_pg_split_t_c");
            const bindingC = freshId("drvbind_pg_split_t_c");
            await seedBindingAndProfile(db, {
              driverId: driverC,
              bindingId: bindingC,
              deviceId: holderDeviceId,
            });
            await profileService.prepareProfileAuthority(driverC);
            expect(
              (
                await controller.registerPushDevice(
                  makeIdentity(driverC, bindingC),
                  ctx.body1,
                )
              ).data.status,
            ).toBe("active");
            const rivalAfterKey = `pg-split-rival-after-c-${randomUUID()}`;
            await expect(
              controller.registerPushDevice(
                rival,
                ctx.body1,
                rivalAfterKey,
                rivalAfterKey,
              ),
            ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
          }

          // P1 #2: R registers T2 before H performs its first legitimate handoff of T1.
          for (const mode of ["headerless", "new-intent"] as const) {
            const ctx = await setupSplit();
            const holder =
              direction === "two-devices" ? ctx.identityB : ctx.identityA;
            const rival =
              direction === "two-devices" ? ctx.identityA : ctx.identityB;
            const holderDriverId =
              direction === "two-devices" ? ctx.driverB : ctx.driverA;
            const rivalDriverId =
              direction === "two-devices" ? ctx.driverA : ctx.driverB;

            await controller.registerPushDevice(rival, ctx.body2);

            await expect(
              controller.registerPushDevice(rival, ctx.body1),
            ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
            const preHolderStaleKey = `pg-split-pre-holder-stale-${randomUUID()}`;
            await expect(
              controller.registerPushDevice(
                rival,
                ctx.body1,
                preHolderStaleKey,
                preHolderStaleKey,
              ),
            ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
            expect(
              (await repo.resolveActiveTargets(rivalDriverId)).map(
                (t) => t.tokenSha256,
              ),
            ).toEqual([sha256(ctx.tok2)]);

            const holderKey =
              mode === "new-intent"
                ? `pg-split-new-intent-${randomUUID()}`
                : undefined;
            expect(
              (
                await controller.registerPushDevice(
                  holder,
                  ctx.body1,
                  holderKey,
                  holderKey,
                )
              ).data.status,
            ).toBe("active");

            expect(
              (await repo.resolveActiveTargets(holderDriverId)).map(
                (t) => t.tokenSha256,
              ),
            ).toEqual([sha256(ctx.tok1)]);
            expect(
              (await repo.resolveActiveTargets(rivalDriverId)).map(
                (t) => t.tokenSha256,
              ),
            ).toEqual([sha256(ctx.tok2)]);

            const holderSent: string[] = [];
            const holderInstruction =
              makeIncidentHoldInstruction(holderDriverId);
            const delivery = await makeStubPush(
              holderSent,
            ).sendUrgentInstruction({
              driverId: holderDriverId,
              instruction: holderInstruction,
              resolveLatestInstruction: async () => ({
                instruction: holderInstruction,
              }),
            });
            expect(delivery.status).toBe("accepted");
            expect(holderSent).toEqual([ctx.tok1]);

            const retryKey = `pg-split-retry-holder-${randomUUID()}`;
            expect(
              (
                await controller.registerPushDevice(
                  holder,
                  ctx.body1,
                  retryKey,
                  retryKey,
                )
              ).data.status,
            ).toBe("active");

            const postHolderStaleKey = `pg-split-post-holder-stale-${randomUUID()}`;
            await expect(
              controller.registerPushDevice(
                rival,
                ctx.body1,
                postHolderStaleKey,
                postHolderStaleKey,
              ),
            ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
            expect(
              (await repo.resolveActiveTargets(holderDriverId)).map(
                (t) => t.tokenSha256,
              ),
            ).toEqual([sha256(ctx.tok1)]);
            expect(
              (await repo.resolveActiveTargets(rivalDriverId)).map(
                (t) => t.tokenSha256,
              ),
            ).toEqual([sha256(ctx.tok2)]);
          }
        }
      } finally {
        await app.close();
      }
    });

    it("allows D1 roundtrip A->B->A first registration of current T2 and rejects old T1 on real PostgreSQL", async () => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, FCM_PROJECT_ID);
      const app = await NestFactory.createApplicationContext(
        DriverProfileModule,
        { logger: false, abortOnError: false },
      );
      try {
        const db = app.get(DatabaseService);
        const repo = app.get(DriverPushTargetRepository);
        const controller = app.get(DriverPushRegistrationController);
        const profileService = app.get(DriverProfileService);

        const makeStubPush = (sentTokens: string[]) =>
          new DriverPushService(
            new FcmDriverPushProvider(
              {
                accessToken: vi.fn(async () => ACCESS_TOKEN),
                identityToken: vi.fn(),
              } as unknown as GoogleMetadataTokens,
              vi.fn(async (_url: string | URL, init?: RequestInit) => {
                const payload = JSON.parse(String(init?.body)) as {
                  message: { token: string };
                };
                sentTokens.push(payload.message.token);
                return new Response(
                  JSON.stringify({
                    name: `projects/${FCM_PROJECT_ID}/messages/pg-roundtrip-${sentTokens.length}`,
                  }),
                  {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  },
                );
              }) as unknown as typeof fetch,
            ),
            profileService,
            undefined,
            repo,
          );

        const revokeBinding = async (driverId: string, bindingId: string) => {
          const revokedAt = new Date().toISOString();
          await db.query(
            "UPDATE iam.driver_device_bindings SET status = 'revoked', revoked_at = $2 WHERE binding_id = $1",
            [bindingId, revokedAt],
          );
          profileService.recordDeviceBindingRevocation(
            driverId,
            bindingId,
            revokedAt,
          );
          await profileService.prepareProfileAuthority(driverId);
        };

        for (const variant of [
          "base",
          "b-takes-t1-first",
          "a-t1-invalidated",
          "pre-t2-guard",
        ] as const) {
          for (const mode of ["headerless", "fresh-key"] as const) {
            const driverA = freshId("drv_pg_rt_a");
            const driverB = freshId("drv_pg_rt_b");
            const deviceD1 = freshId("dev_pg_rt_d1");
            const bA1 = freshId("drvbind_pg_rt_a1");
            const bB1 = freshId("drvbind_pg_rt_b1");
            const bA2 = freshId("drvbind_pg_rt_a2");
            const tok1 = `ci-pg-rt-t1-${randomUUID()}`;
            const tok2 = `ci-pg-rt-t2-${randomUUID()}`;
            const body1 = {
              platform: "ios" as const,
              appId: "tw.smarttransport.driver",
              appVersion: "1.0.0",
              token: tok1,
            };
            const body2 = { ...body1, token: tok2 };

            await seedBindingAndProfile(db, {
              driverId: driverA,
              bindingId: bA1,
              deviceId: deviceD1,
            });
            await profileService.prepareProfileAuthority(driverA);
            await controller.registerPushDevice(
              makeIdentity(driverA, bA1),
              body1,
            );
            if (variant === "a-t1-invalidated") {
              await repo.invalidateTarget({
                driverId: driverA,
                bindingId: bA1,
                deviceId: deviceD1,
                tokenSha256: sha256(tok1),
                reason: "provider_invalid",
                errorCode: "UNREGISTERED",
              });
            }

            await revokeBinding(driverA, bA1);
            await seedBindingAndProfile(db, {
              driverId: driverB,
              bindingId: bB1,
              deviceId: deviceD1,
            });
            await profileService.prepareProfileAuthority(driverB);
            const idB1 = makeIdentity(driverB, bB1);
            if (variant === "b-takes-t1-first") {
              await controller.registerPushDevice(idB1, body1);
            }
            await controller.registerPushDevice(idB1, body2);

            await revokeBinding(driverB, bB1);
            await seedBindingAndProfile(db, {
              driverId: driverA,
              bindingId: bA2,
              deviceId: deviceD1,
            });
            await profileService.prepareProfileAuthority(driverA);
            const idA2 = makeIdentity(driverA, bA2);

            if (variant === "pre-t2-guard") {
              await expect(
                controller.registerPushDevice(idA2, body1),
              ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
              const oldKey = `pg-rt-pre-t2-old-${randomUUID()}`;
              await expect(
                controller.registerPushDevice(idA2, body1, oldKey, oldKey),
              ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
            }

            const firstT2 =
              mode === "headerless"
                ? await controller.registerPushDevice(idA2, body2)
                : await controller.registerPushDevice(
                    idA2,
                    body2,
                    `pg-rt-fresh-${randomUUID()}`,
                    `pg-rt-fresh-${randomUUID()}`,
                  );
            expect(firstT2.data.status).toBe("active");

            const retryKey = `pg-rt-retry-${randomUUID()}`;
            expect(
              (
                await controller.registerPushDevice(
                  idA2,
                  body2,
                  retryKey,
                  retryKey,
                )
              ).data.status,
            ).toBe("active");

            const oldKey = `pg-rt-old-${randomUUID()}`;
            await expect(
              controller.registerPushDevice(idA2, body1, oldKey, oldKey),
            ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
            await expect(
              controller.registerPushDevice(idA2, body1),
            ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });

            const sentTokens: string[] = [];
            const instruction = makeIncidentHoldInstruction(driverA);
            const delivery = await makeStubPush(
              sentTokens,
            ).sendUrgentInstruction({
              driverId: driverA,
              instruction,
              resolveLatestInstruction: async () => ({ instruction }),
            });
            expect(delivery.status).toBe("accepted");
            expect(sentTokens).toEqual([tok2]);
          }
        }
      } finally {
        await app.close();
      }
    });

    it("persists UNREGISTERED invalidation across interleaved DELETE or same-token rebind without harming unmatched bindings or T2 on real PostgreSQL", async () => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, FCM_PROJECT_ID);
      const app = await NestFactory.createApplicationContext(
        DriverProfileModule,
        { logger: false, abortOnError: false },
      );
      try {
        const db = app.get(DatabaseService);
        const repo = app.get(DriverPushTargetRepository);
        const controller = app.get(DriverPushRegistrationController);
        const profileService = app.get(DriverProfileService);

        const makePushWithResponse = (
          sentTokens: string[],
          getResponse: () => { status: number; body: Record<string, unknown> },
        ) =>
          new DriverPushService(
            new FcmDriverPushProvider(
              {
                accessToken: vi.fn(async () => ACCESS_TOKEN),
                identityToken: vi.fn(),
              } as unknown as GoogleMetadataTokens,
              vi.fn(async (_url: string | URL, init?: RequestInit) => {
                const payload = JSON.parse(String(init?.body)) as {
                  message: { token: string };
                };
                sentTokens.push(payload.message.token);
                const next = getResponse();
                return new Response(JSON.stringify(next.body), {
                  status: next.status,
                  headers: { "content-type": "application/json" },
                });
              }) as unknown as typeof fetch,
            ),
            profileService,
            undefined,
            repo,
          );

        const unregisteredBody = {
          error: {
            status: "NOT_FOUND",
            details: [
              {
                "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                errorCode: "UNREGISTERED",
              },
            ],
          },
        };

        for (const interleave of ["delete", "rebind", "rotate-t2"] as const) {
          const driverA = freshId("drv_pg_unreg_a");
          const driverB = freshId("drv_pg_unreg_b");
          const deviceA = freshId("dev_pg_unreg_a");
          const deviceB = freshId("dev_pg_unreg_b");
          const bA = freshId("drvbind_pg_unreg_a");
          const bB = freshId("drvbind_pg_unreg_b");
          const tok1 = `ci-pg-unreg-t1-${randomUUID()}`;
          const tok2 = `ci-pg-unreg-t2-${randomUUID()}`;
          const body1 = {
            platform: "ios" as const,
            appId: "tw.smarttransport.driver",
            appVersion: "1.0.0",
            token: tok1,
          };
          const body2 = { ...body1, token: tok2 };

          await seedBindingAndProfile(db, {
            driverId: driverA,
            bindingId: bA,
            deviceId: deviceA,
          });
          await profileService.prepareProfileAuthority(driverA);
          await seedBindingAndProfile(db, {
            driverId: driverB,
            bindingId: bB,
            deviceId: deviceB,
          });
          await profileService.prepareProfileAuthority(driverB);
          const idA = makeIdentity(driverA, bA);
          const idB = makeIdentity(driverB, bB);

          await controller.registerPushDevice(
            idA,
            body1,
            `pg-first-${randomUUID()}`,
            `pg-first-${randomUUID()}`,
          );

          const sentTokens: string[] = [];
          let nextResponse = { status: 404, body: unregisteredBody };
          const push = makePushWithResponse(sentTokens, () => nextResponse);
          const instA = makeIncidentHoldInstruction(driverA);
          const firstSend = await push.sendUrgentInstruction({
            driverId: driverA,
            instruction: instA,
            resolveLatestInstruction: async () => ({ instruction: instA }),
            onDeviceInvalidated: async () => {
              if (interleave === "delete") {
                await controller.unregisterPushDevice(idA, bA);
              } else if (interleave === "rebind") {
                await controller.registerPushDevice(
                  idB,
                  body1,
                  `pg-transfer-${randomUUID()}`,
                  `pg-transfer-${randomUUID()}`,
                );
              } else {
                await controller.registerPushDevice(
                  idA,
                  body2,
                  `pg-rotate-${randomUUID()}`,
                  `pg-rotate-${randomUUID()}`,
                );
              }
            },
          });
          expect(firstSend.invalidatedDevices).toHaveLength(1);
          expect(firstSend.invalidatedDevices[0]).toMatchObject({
            tokenSha256: sha256(tok1),
            errorCode: "UNREGISTERED",
          });
          const afterCount = sentTokens.length;

          if (interleave === "rotate-t2") {
            await expect(
              controller.registerPushDevice(
                idA,
                body1,
                `pg-retry-t1-${randomUUID()}`,
                `pg-retry-t1-${randomUUID()}`,
              ),
            ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
            expect(
              (await repo.resolveActiveTargets(driverA)).map(
                (t) => t.tokenSha256,
              ),
            ).toEqual([sha256(tok2)]);
            nextResponse = {
              status: 200,
              body: { name: `projects/${FCM_PROJECT_ID}/messages/pg-rot-ok` },
            };
            const sendT2 = await push.sendUrgentInstruction({
              driverId: driverA,
              instruction: instA,
              resolveLatestInstruction: async () => ({ instruction: instA }),
            });
            expect(sendT2.status).toBe("accepted");
            expect(sentTokens.slice(afterCount)).toEqual([tok2]);
          } else {
            expect(await repo.resolveActiveTargets(driverA)).toEqual([]);
            const targetId = interleave === "delete" ? idA : idB;
            const targetDriver = interleave === "delete" ? driverA : driverB;
            if (interleave === "rebind") {
              expect(await repo.resolveActiveTargets(driverB)).toEqual([]);
            }
            await expect(
              controller.registerPushDevice(
                targetId,
                body1,
                `pg-retry-${randomUUID()}`,
                `pg-retry-${randomUUID()}`,
              ),
            ).rejects.toMatchObject({ code: "DRIVER_PUSH_TOKEN_STALE" });
            const retryInst = makeIncidentHoldInstruction(targetDriver);
            const secondSend = await push.sendUrgentInstruction({
              driverId: targetDriver,
              instruction: retryInst,
              resolveLatestInstruction: async () => ({
                instruction: retryInst,
              }),
            });
            expect(secondSend.status).toBe("rejected");
            expect(secondSend.reason).toBe("no_active_device");
            expect(sentTokens.length).toBe(afterCount);

            nextResponse = {
              status: 200,
              body: { name: `projects/${FCM_PROJECT_ID}/messages/pg-t2-ok` },
            };
            expect(
              (
                await controller.registerPushDevice(
                  targetId,
                  body2,
                  `pg-t2-${randomUUID()}`,
                  `pg-t2-${randomUUID()}`,
                )
              ).data.status,
            ).toBe("active");
            const t2Inst = makeIncidentHoldInstruction(targetDriver);
            const t2Send = await push.sendUrgentInstruction({
              driverId: targetDriver,
              instruction: t2Inst,
              resolveLatestInstruction: async () => ({ instruction: t2Inst }),
            });
            expect(t2Send.status).toBe("accepted");
            expect(sentTokens.slice(afterCount)).toEqual([tok2]);
          }
        }

        // Unmatched invalidateTarget event must not harm another binding's active token.
        const driverX = freshId("drv_pg_unmatch_x");
        const bX = freshId("drvbind_pg_unmatch_x");
        const devX = freshId("dev_pg_unmatch_x");
        const tokX = `ci-pg-unmatch-${randomUUID()}`;
        await seedBindingAndProfile(db, {
          driverId: driverX,
          bindingId: bX,
          deviceId: devX,
        });
        await profileService.prepareProfileAuthority(driverX);
        await controller.registerPushDevice(makeIdentity(driverX, bX), {
          platform: "ios",
          appId: "tw.smarttransport.driver",
          appVersion: "1.0.0",
          token: tokX,
        });
        await repo.invalidateTarget({
          driverId: freshId("drv_pg_unmatch_other"),
          bindingId: freshId("drvbind_pg_unmatch_other"),
          deviceId: freshId("dev_pg_unmatch_other"),
          tokenSha256: sha256(tokX),
          reason: "provider_invalid",
          errorCode: "UNREGISTERED",
        });
        expect(
          (await repo.resolveActiveTargets(driverX)).map((t) => t.tokenSha256),
        ).toEqual([sha256(tokX)]);
      } finally {
        await app.close();
      }
    });
  },
);
