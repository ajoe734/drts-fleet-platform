import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import * as util from "node:util";

import {
  Query,
  type PoolClient,
  type QueryResult,
  type QueryResultRow,
} from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../../src/common/api-envelope";
import {
  resolveRouteAuthPolicy,
  type BootstrapRequestIdentity,
} from "../../src/common/auth";
import { DatabaseService } from "../../src/common/db";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverPushRegistrationController } from "../../src/modules/driver-profile/driver-push-registration.controller";
import { DriverPushRegistrationService } from "../../src/modules/driver-profile/driver-push-registration.service";
import {
  DriverPushTargetOperationError,
  DriverPushTargetRepository,
  type DriverPushTargetRegistrationRecord,
} from "../../src/modules/driver-profile/driver-push-target.repository";

const DRIVER_A = "drv-push-reg-001";
const DRIVER_B = "drv-push-reg-002";
const BINDING_A1 = "drvbind-push-a1";
const BINDING_A2 = "drvbind-push-a2";
const BINDING_A_REVOKED = "drvbind-push-a-revoked";
const BINDING_B1 = "drvbind-push-b1";
const DEVICE_A1 = "ios-push-a1";
const DEVICE_A2 = "android-push-a2";
const DEVICE_B1 = "ios-push-b1";
const TOKEN_1 = "synthetic-driver-push-token-alpha-001";
const TOKEN_2 = "synthetic-driver-push-token-beta-002";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeIdentity(
  overrides: Partial<BootstrapRequestIdentity> = {},
): BootstrapRequestIdentity {
  return {
    authMode: "jwt_bearer",
    actorType: "driver_user",
    actorId: DRIVER_A,
    realm: "driver",
    tenantId: null,
    roleFamilies: ["driver"],
    roles: ["driver_user"],
    scopes: ["driver:read", "driver:write", "dispatch:read"],
    sessionId: BINDING_A1,
    requestId: "req-test-001",
    ...overrides,
  };
}

function makeRegisterBody(overrides: Record<string, unknown> = {}) {
  return {
    platform: "ios",
    provider: "fcm_v1",
    appId: "tw.smarttransport.driver",
    appVersion: "1.2.3",
    token: TOKEN_1,
    ...overrides,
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

function createSqlMockDatabase(initialBindings: FakeBindingRow[]) {
  const bindings = initialBindings.map((row) => ({ ...row }));
  let targets: FakeTargetRow[] = [];
  let registrationRequests: FakeRegistrationRequestRow[] = [];
  let lockChain: Promise<void> = Promise.resolve();
  let seq = 0;

  function nextNow(): string {
    seq += 1;
    return new Date(Date.parse("2026-12-21T06:00:00.000Z") + seq).toISOString();
  }

  function cloneTarget(row: FakeTargetRow): FakeTargetRow {
    return { ...row };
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

    if (sql.includes("FROM iam.driver_device_bindings WHERE device_id = $1")) {
      const deviceId = values[0] as string;
      const matches = bindings
        .filter((b) => b.device_id === deviceId)
        .sort(
          (a, b) =>
            b.updated_at.localeCompare(a.updated_at) ||
            b.created_at.localeCompare(a.created_at) ||
            b.binding_id.localeCompare(a.binding_id),
        )
        .map((b) => ({ ...b }));
      return {
        command: "SELECT",
        oid: 0,
        fields: [],
        rowCount: matches.length,
        rows: matches,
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
      let count = 0;
      for (const target of targets) {
        if (target.binding_id === bindingId && target.status === "active") {
          target.status = "revoked";
          target.status_reason = "token_rotated";
          target.revoked_at = now;
          target.updated_at = now;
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

    if (sql.includes("status_reason = 'token_rebound'")) {
      const [provider, tokenSha] = values as [string, string];
      const now = nextNow();
      let count = 0;
      for (const target of targets) {
        if (
          target.provider === provider &&
          target.token_sha256 === tokenSha &&
          target.status === "active"
        ) {
          target.status = "revoked";
          target.status_reason = "token_rebound";
          target.revoked_at = now;
          target.updated_at = now;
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
      if (
        targets.some((t) => t.binding_id === bindingId && t.status === "active")
      ) {
        throw Object.assign(new Error(`duplicate active binding ${token}`), {
          code: "23505",
          detail: `Key (binding_id)=(${bindingId}) token=(${token})`,
        });
      }
      if (
        targets.some(
          (t) =>
            t.provider === provider &&
            t.token_sha256 === tokenSha &&
            t.status === "active",
        )
      ) {
        throw Object.assign(new Error(`duplicate active token ${token}`), {
          code: "23505",
          detail: `Key (provider, token_sha256) token=(${token})`,
        });
      }
      const now = nextNow();
      const inserted: FakeTargetRow = {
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
      targets.push(inserted);
      return {
        command: "INSERT",
        oid: 0,
        fields: [],
        rowCount: 1,
        rows: [projectSafe(inserted)],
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
      for (const target of targets) {
        if (
          target.driver_id === driverId &&
          target.binding_id === bindingId &&
          target.status === "active"
        ) {
          target.status = "revoked";
          target.status_reason = reason;
          target.revoked_at = now;
          target.updated_at = now;
          updated.push({
            target_id: target.target_id,
            binding_id: target.binding_id,
            device_id: target.device_id,
            revoked_at: target.revoked_at,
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

    if (sql.includes("FROM iam.driver_push_device_targets t JOIN")) {
      const driverId = values[0] as string;
      const rows = targets
        .filter((t) => {
          const binding = bindings.find(
            (b) =>
              b.binding_id === t.binding_id &&
              b.driver_id === t.driver_id &&
              b.device_id === t.device_id,
          );
          return (
            t.driver_id === driverId &&
            t.status === "active" &&
            t.revoked_at === null &&
            t.invalidated_at === null &&
            binding !== undefined &&
            binding.status === "active" &&
            binding.revoked_at === null
          );
        })
        .sort(
          (a, b) =>
            b.updated_at.localeCompare(a.updated_at) ||
            b.registered_at.localeCompare(a.registered_at) ||
            b.target_id.localeCompare(a.target_id),
        )
        .map(projectSafe);
      return {
        command: "SELECT",
        oid: 0,
        fields: [],
        rowCount: rows.length,
        rows,
      };
    }

    throw new Error(`Unhandled mock SQL: ${sql}`);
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
            snapshot = targets.map(cloneTarget);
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
    getTargets: () => targets.map(cloneTarget),
    revokeBinding: (bindingId: string) => {
      const b = bindings.find((row) => row.binding_id === bindingId);
      if (b) {
        b.status = "revoked";
        b.revoked_at = nextNow();
        b.updated_at = b.revoked_at;
      }
    },
  };
}

function makeBindingRow(
  overrides: Partial<FakeBindingRow> = {},
): FakeBindingRow {
  return {
    binding_id: BINDING_A1,
    driver_id: DRIVER_A,
    device_id: DEVICE_A1,
    status: "active",
    revoked_at: null,
    created_at: "2026-12-20T00:00:00.000Z",
    updated_at: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

function createHarness(
  initialBindings: FakeBindingRow[] = [
    makeBindingRow(),
    makeBindingRow({
      binding_id: BINDING_A2,
      driver_id: DRIVER_A,
      device_id: DEVICE_A2,
    }),
    makeBindingRow({
      binding_id: BINDING_A_REVOKED,
      driver_id: DRIVER_A,
      device_id: "ios-revoked-001",
      status: "revoked",
      revoked_at: "2026-12-20T12:00:00.000Z",
    }),
    makeBindingRow({
      binding_id: BINDING_B1,
      driver_id: DRIVER_B,
      device_id: DEVICE_B1,
    }),
  ],
) {
  const mockDb = createSqlMockDatabase(initialBindings);
  const repository = new DriverPushTargetRepository(mockDb.database);
  const auditService = new AuditNotificationService();
  const auditSpy = vi.spyOn(auditService, "recordAuditLog");
  const service = new DriverPushRegistrationService(repository, auditService);
  const controller = new DriverPushRegistrationController(service);
  return { mockDb, repository, auditService, auditSpy, service, controller };
}

async function expectApiError(
  promise: Promise<unknown>,
  status: number,
  code: string,
) {
  try {
    await promise;
    throw new Error(`Expected ApiRequestError(${status}, ${code})`);
  } catch (error) {
    expect(error).toBeInstanceOf(ApiRequestError);
    const apiErr = error as ApiRequestError;
    expect(apiErr.getStatus()).toBe(status);
    expect(apiErr.code).toBe(code);
  }
}

describe("Driver push registration controller/service/repository (offline)", () => {
  it("aligns POST, DELETE, and GET routes with existing auth.policy.ts driver/profile/* rules", () => {
    const postPolicy = resolveRouteAuthPolicy(
      "POST",
      "/api/driver/profile/push-devices",
    );
    expect(postPolicy).toMatchObject({
      requiredScopes: ["driver:write"],
      allowedRealms: ["system", "driver"],
    });
    const deletePolicy = resolveRouteAuthPolicy(
      "DELETE",
      `/api/driver/profile/push-devices/${BINDING_A1}`,
    );
    expect(deletePolicy).toMatchObject({
      requiredScopes: ["driver:write"],
      allowedRealms: ["system", "driver"],
    });
    const getPolicy = resolveRouteAuthPolicy(
      "GET",
      "/api/driver/profile/push-devices",
    );
    expect(getPolicy).toMatchObject({
      requiredScopes: ["driver:read"],
      allowedRealms: ["system", "driver"],
    });
  });

  it("rejects unauthenticated and non-driver-user identities", async () => {
    const { controller, mockDb } = createHarness();

    await expectApiError(
      controller.registerPushDevice(null, makeRegisterBody()),
      401,
      "AUTH_REQUIRED",
    );

    for (const realm of [
      "system",
      "ops",
      "platform",
      "tenant",
      "agency",
    ] as const) {
      await expectApiError(
        controller.registerPushDevice(
          makeIdentity({ realm, actorType: "system" }),
          makeRegisterBody(),
        ),
        403,
        "DRIVER_REALM_REQUIRED",
      );
    }

    await expectApiError(
      controller.registerPushDevice(
        makeIdentity({ realm: "driver", actorType: "ops_user" }),
        makeRegisterBody(),
      ),
      403,
      "DRIVER_REALM_REQUIRED",
    );

    expect(mockDb.getTargets()).toHaveLength(0);
  });

  it("rejects invalid payloads, caller-supplied driverId, duplicate alias keys, and malformed tokens", async () => {
    const { controller, mockDb } = createHarness();
    const identity = makeIdentity();

    const invalidBodies: unknown[] = [
      null,
      [],
      makeRegisterBody({ driverId: DRIVER_B }),
      makeRegisterBody({ driver_id: DRIVER_B }),
      makeRegisterBody({ unknownField: "value" }),
      makeRegisterBody({ appId: "a", app_id: "b" }),
      makeRegisterBody({ platform: "web" }),
      makeRegisterBody({ provider: "apns" }),
      makeRegisterBody({ token: "" }),
      makeRegisterBody({ token: "has space inside" }),
      makeRegisterBody({ token: "x".repeat(4097) }),
      makeRegisterBody({ appId: "   " }),
      makeRegisterBody({ appVersion: "" }),
    ];

    for (const body of invalidBodies) {
      await expectApiError(
        controller.registerPushDevice(identity, body),
        400,
        "VALIDATION_ERROR",
      );
    }

    await expectApiError(
      controller.registerPushDevice(
        makeIdentity({ sessionId: null }),
        makeRegisterBody(),
      ),
      400,
      "VALIDATION_ERROR",
    );

    expect(mockDb.getTargets()).toHaveLength(0);
  });

  it("rejects cross-session, cross-driver, revoked, device-mismatched, and unknown bindings", async () => {
    const { controller, mockDb } = createHarness();

    await expectApiError(
      controller.registerPushDevice(
        makeIdentity({ sessionId: BINDING_A1 }),
        makeRegisterBody({ bindingId: BINDING_A2 }),
      ),
      403,
      "DRIVER_DEVICE_BINDING_FORBIDDEN",
    );

    await expectApiError(
      controller.registerPushDevice(
        makeIdentity({ actorId: DRIVER_A, sessionId: BINDING_B1 }),
        makeRegisterBody(),
      ),
      403,
      "DRIVER_DEVICE_BINDING_FORBIDDEN",
    );

    await expectApiError(
      controller.registerPushDevice(
        makeIdentity({ actorId: DRIVER_A, sessionId: BINDING_A_REVOKED }),
        makeRegisterBody(),
      ),
      403,
      "DRIVER_DEVICE_BINDING_INACTIVE",
    );

    await expectApiError(
      controller.registerPushDevice(
        makeIdentity({ actorId: DRIVER_A, sessionId: "drvbind-missing" }),
        makeRegisterBody(),
      ),
      403,
      "DRIVER_DEVICE_BINDING_INACTIVE",
    );

    await expectApiError(
      controller.registerPushDevice(
        makeIdentity({ actorId: DRIVER_A, sessionId: BINDING_A1 }),
        makeRegisterBody({ deviceId: DEVICE_A2 }),
      ),
      403,
      "DRIVER_DEVICE_BINDING_MISMATCH",
    );

    await expectApiError(
      controller.registerPushDevice(
        makeIdentity({ actorId: DRIVER_A, sessionId: "bootstrap:drv-a" }),
        makeRegisterBody({ deviceId: DEVICE_B1 }),
      ),
      403,
      "DRIVER_DEVICE_BINDING_FORBIDDEN",
    );

    expect(mockDb.getTargets()).toHaveLength(0);
  });

  it("fails closed with 503 when database storage is disabled", async () => {
    const disabledDb = {
      isEnabled: () => false,
    } as unknown as DatabaseService;
    const repo = new DriverPushTargetRepository(disabledDb);
    const service = new DriverPushRegistrationService(repo);
    const controller = new DriverPushRegistrationController(service);

    await expectApiError(
      controller.registerPushDevice(makeIdentity(), makeRegisterBody()),
      503,
      "DRIVER_PUSH_STORAGE_UNAVAILABLE",
    );
    await expectApiError(
      controller.unregisterPushDevice(makeIdentity(), BINDING_A1),
      503,
      "DRIVER_PUSH_STORAGE_UNAVAILABLE",
    );
    await expectApiError(
      controller.listPushDevices(makeIdentity()),
      503,
      "DRIVER_PUSH_STORAGE_UNAVAILABLE",
    );
  });

  it("registers idempotently, rotates tokens, rebinds across drivers, revokes idempotently, and never leaks raw tokens", async () => {
    const { controller, mockDb, auditSpy } = createHarness();

    const first = await controller.registerPushDevice(
      makeIdentity({ actorId: DRIVER_A, sessionId: BINDING_A1 }),
      makeRegisterBody({ appVersion: "1.0.0", token: TOKEN_1 }),
      "req-reg-1",
    );
    expect(first.data).toMatchObject({
      driverId: DRIVER_A,
      bindingId: BINDING_A1,
      deviceId: DEVICE_A1,
      platform: "ios",
      provider: "fcm_v1",
      appVersion: "1.0.0",
      tokenSha256: sha256(TOKEN_1),
      status: "active",
      revokedAt: null,
      invalidatedAt: null,
    });
    expect("token" in first.data).toBe(false);
    expect(JSON.stringify(first)).not.toContain(TOKEN_1);

    // Idempotent replay with same token updates metadata in place without revoking or inserting.
    const replay = await controller.registerPushDevice(
      makeIdentity({ actorId: DRIVER_A, sessionId: BINDING_A1 }),
      makeRegisterBody({ appVersion: "1.1.0", token: TOKEN_1 }),
      "req-reg-2",
    );
    expect(replay.data.targetId).toBe(first.data.targetId);
    expect(replay.data.appVersion).toBe("1.1.0");
    expect(mockDb.getTargets()).toHaveLength(1);

    // Rotate token on same binding -> prior row revoked ('token_rotated'), new row active.
    const rotated = await controller.registerPushDevice(
      makeIdentity({ actorId: DRIVER_A, sessionId: BINDING_A1 }),
      makeRegisterBody({ appVersion: "1.2.0", token: TOKEN_2 }),
      "req-reg-3",
    );
    expect(rotated.data.targetId).not.toBe(first.data.targetId);
    expect(rotated.data.tokenSha256).toBe(sha256(TOKEN_2));
    const afterRotate = mockDb.getTargets();
    expect(afterRotate).toHaveLength(2);
    expect(
      afterRotate.find((t) => t.target_id === first.data.targetId),
    ).toMatchObject({
      status: "revoked",
      status_reason: "token_rotated",
    });

    // Rebind TOKEN_2 to DRIVER_B's active binding -> DRIVER_A's row revoked ('token_rebound').
    const rebound = await controller.registerPushDevice(
      makeIdentity({ actorId: DRIVER_B, sessionId: BINDING_B1 }),
      makeRegisterBody({ platform: "ios", token: TOKEN_2 }),
      "req-reg-4",
    );
    expect(rebound.data.driverId).toBe(DRIVER_B);
    expect(rebound.data.bindingId).toBe(BINDING_B1);
    expect(
      mockDb.getTargets().find((t) => t.target_id === rotated.data.targetId),
    ).toMatchObject({
      status: "revoked",
      status_reason: "token_rebound",
    });

    // List only returns active safe metadata for DRIVER_B, never raw token.
    const listedB = await controller.listPushDevices(
      makeIdentity({ actorId: DRIVER_B, sessionId: BINDING_B1 }),
    );
    expect(listedB.data.items).toHaveLength(1);
    expect(listedB.data.items[0]!.targetId).toBe(rebound.data.targetId);
    expect(JSON.stringify(listedB)).not.toContain(TOKEN_2);

    const listedA = await controller.listPushDevices(
      makeIdentity({ actorId: DRIVER_A, sessionId: BINDING_A1 }),
    );
    expect(listedA.data.items).toHaveLength(0);

    // Cross-driver and cross-session DELETE are forbidden.
    await expectApiError(
      controller.unregisterPushDevice(
        makeIdentity({ actorId: DRIVER_A, sessionId: BINDING_A1 }),
        BINDING_B1,
      ),
      403,
      "DRIVER_DEVICE_BINDING_FORBIDDEN",
    );

    // Idempotent DELETE by owner.
    const del1 = await controller.unregisterPushDevice(
      makeIdentity({ actorId: DRIVER_B, sessionId: BINDING_B1 }),
      BINDING_B1,
      "req-del-1",
    );
    expect(del1.data.revoked).toBe(true);
    expect(del1.data.revokedTargetId).toBe(rebound.data.targetId);

    const del2 = await controller.unregisterPushDevice(
      makeIdentity({ actorId: DRIVER_B, sessionId: BINDING_B1 }),
      BINDING_B1,
      "req-del-2",
    );
    expect(del2.data.revoked).toBe(false);
    expect(del2.data.revokedTargetId).toBeNull();

    // Verify audit logs never contain raw tokens.
    const serializedAudit = JSON.stringify(auditSpy.mock.calls);
    expect(serializedAudit).not.toContain(TOKEN_1);
    expect(serializedAudit).not.toContain(TOKEN_2);
  });

  it("deduplicates request replays, blocks metadata downgrades, rejects payload conflicts, and supports Idempotency-Key header", async () => {
    const { controller, mockDb } = createHarness();
    const identity = makeIdentity({ actorId: DRIVER_A, sessionId: BINDING_A1 });

    // Immediate retry with same x-request-id returns the exact same active target without duplicating rows.
    const first = await controller.registerPushDevice(
      identity,
      makeRegisterBody({ appVersion: "1.0.0", token: TOKEN_1 }),
      "req-idem-1",
    );
    const immediateRetry = await controller.registerPushDevice(
      identity,
      makeRegisterBody({ appVersion: "1.0.0", token: TOKEN_1 }),
      "req-idem-1",
    );
    expect(immediateRetry.data.targetId).toBe(first.data.targetId);
    expect(immediateRetry.data.status).toBe("active");
    expect(mockDb.getTargets()).toHaveLength(1);

    // Update metadata via a new requestId, then replay req-idem-1 -> must NOT downgrade appVersion.
    const upgraded = await controller.registerPushDevice(
      identity,
      makeRegisterBody({ appVersion: "1.1.0", token: TOKEN_1 }),
      "req-idem-2",
    );
    expect(upgraded.data.targetId).toBe(first.data.targetId);
    expect(upgraded.data.appVersion).toBe("1.1.0");

    const delayedReplay = await controller.registerPushDevice(
      identity,
      makeRegisterBody({ appVersion: "1.0.0", token: TOKEN_1 }),
      "req-idem-1",
    );
    expect(delayedReplay.data.targetId).toBe(first.data.targetId);
    expect(delayedReplay.data.appVersion).toBe("1.1.0");
    expect(mockDb.getTargets()[0]?.app_version).toBe("1.1.0");

    // Reusing req-idem-1 with different payload fails with 409 DRIVER_PUSH_REQUEST_CONFLICT.
    await expectApiError(
      controller.registerPushDevice(
        identity,
        makeRegisterBody({ appVersion: "2.0.0", token: TOKEN_1 }),
        "req-idem-1",
      ),
      409,
      "DRIVER_PUSH_REQUEST_CONFLICT",
    );
    await expectApiError(
      controller.registerPushDevice(
        identity,
        makeRegisterBody({ appVersion: "1.0.0", token: TOKEN_2 }),
        "req-idem-1",
      ),
      409,
      "DRIVER_PUSH_REQUEST_CONFLICT",
    );
    await expectApiError(
      controller.registerPushDevice(
        identity,
        makeRegisterBody({
          platform: "android",
          appVersion: "1.0.0",
          token: TOKEN_1,
        }),
        "req-idem-1",
      ),
      409,
      "DRIVER_PUSH_REQUEST_CONFLICT",
    );
    expect(mockDb.getTargets()[0]?.app_version).toBe("1.1.0");

    // Explicit Idempotency-Key deduplicates & conflicts independently of x-request-id.
    const keyed1 = await controller.registerPushDevice(
      identity,
      makeRegisterBody({ appVersion: "1.2.0", token: TOKEN_2 }),
      "req-trace-a",
      "idem-header-1",
    );
    const keyed2 = await controller.registerPushDevice(
      identity,
      makeRegisterBody({ appVersion: "1.2.0", token: TOKEN_2 }),
      "req-trace-b",
      "idem-header-1",
    );
    expect(keyed2.data.targetId).toBe(keyed1.data.targetId);
    await expectApiError(
      controller.registerPushDevice(
        identity,
        makeRegisterBody({ appVersion: "1.3.0", token: TOKEN_2 }),
        "req-trace-c",
        "idem-header-1",
      ),
      409,
      "DRIVER_PUSH_REQUEST_CONFLICT",
    );

    // Oversized Idempotency-Key / x-request-id rejected with 400 VALIDATION_ERROR.
    await expectApiError(
      controller.registerPushDevice(
        identity,
        makeRegisterBody({ appVersion: "1.2.0", token: TOKEN_2 }),
        "req-too-long",
        "k".repeat(256),
      ),
      400,
      "VALIDATION_ERROR",
    );

    // Concurrent identical requests with same requestId serialize cleanly to one active row.
    const { controller: concController, mockDb: concDb } = createHarness();
    const [c1, c2] = await Promise.all([
      concController.registerPushDevice(
        identity,
        makeRegisterBody({ appVersion: "1.0.0", token: TOKEN_1 }),
        "req-conc-1",
      ),
      concController.registerPushDevice(
        identity,
        makeRegisterBody({ appVersion: "1.0.0", token: TOKEN_1 }),
        "req-conc-1",
      ),
    ]);
    expect(c1.data.targetId).toBe(c2.data.targetId);
    expect(concDb.getTargets()).toHaveLength(1);
  });

  it("sanitizes PostgreSQL errors and keeps repository/service/controller free of logger/console calls", async () => {
    const failingDb = {
      isEnabled: () => true,
      connect: vi.fn().mockResolvedValue({
        query: vi.fn(async (sql: string) => {
          if (
            sql.includes(
              "SELECT binding_id, driver_id, device_id, status, revoked_at",
            )
          ) {
            return { rows: [makeBindingRow()] };
          }
          if (sql.includes("INSERT INTO iam.driver_push_device_targets")) {
            throw Object.assign(new Error(`Failing token=${TOKEN_1}`), {
              code: "23514",
              detail: `Failing row contains (${TOKEN_1})`,
              hint: TOKEN_1,
            });
          }
          return { rows: [] };
        }),
        release: vi.fn(),
      }),
    } as unknown as DatabaseService;

    const repo = new DriverPushTargetRepository(failingDb);
    try {
      await repo.registerTarget({
        driverId: DRIVER_A,
        bindingId: BINDING_A1,
        platform: "ios",
        provider: "fcm_v1",
        appId: "tw.smarttransport.driver",
        appVersion: "1.0.0",
        token: TOKEN_1,
      });
      throw new Error("Expected DriverPushTargetOperationError");
    } catch (error) {
      expect(error).toBeInstanceOf(DriverPushTargetOperationError);
      expect((error as DriverPushTargetOperationError).code).toBe("23514");
      expect(util.inspect(error, { showHidden: true, depth: 5 })).not.toContain(
        TOKEN_1,
      );
    }

    const moduleDir = path.resolve(
      __dirname,
      "../../src/modules/driver-profile",
    );
    for (const file of [
      "driver-push-target.repository.ts",
      "driver-push-registration.service.ts",
      "driver-push-registration.controller.ts",
    ]) {
      const source = readFileSync(path.join(moduleDir, file), "utf8");
      expect(source).not.toMatch(/\bconsole\./);
      expect(source).not.toMatch(/\bLogger\b/);
    }
  });

  it("verifies V0152 migration stays separate from V0078 auth tables and uses a unique version", () => {
    const migrationsDir = path.resolve(
      __dirname,
      "../../../../infra/migrations",
    );
    const files = readdirSync(migrationsDir).filter((f) =>
      /^V\d+__.*\.sql$/.test(f),
    );
    const versions = files.map((f) => f.split("__")[0]);
    expect(new Set(versions).size).toBe(versions.length);

    const v0152 = readFileSync(
      path.join(migrationsDir, "V0152__driver_push_device_targets.sql"),
      "utf8",
    );
    expect(v0152).toContain(
      "CREATE TABLE IF NOT EXISTS iam.driver_push_device_targets",
    );
    expect(v0152).toContain(
      "REFERENCES iam.driver_device_bindings(binding_id) ON DELETE CASCADE",
    );
    expect(v0152).not.toMatch(/ALTER\s+TABLE\s+iam\.driver_device_bindings/i);
    expect(v0152).not.toMatch(/ALTER\s+TABLE\s+iam\.driver_refresh_families/i);
    expect(v0152).toContain("uq_driver_push_device_targets_active_binding");
    expect(v0152).toContain("uq_driver_push_device_targets_active_token");
    expect(v0152).toContain("idx_driver_push_device_targets_token_history");
    expect(v0152).toContain(
      "CREATE TABLE IF NOT EXISTS iam.driver_push_registration_requests",
    );
    expect(v0152).toContain("idx_driver_push_registration_requests_target");
  });
});

// Real PostgreSQL verification against migrated V0078 + V0152 schema.
// Executed in hosted CI `product_api_unit`; skipped locally per AGENTS.md VM restriction.
describe.skipIf(!process.env.DATABASE_URL)(
  "Driver push registration against real PostgreSQL (V0078 + V0152)",
  () => {
    const databases: DatabaseService[] = [];
    const trackedBindingIds: string[] = [];
    const trackedDriverIds: string[] = [];

    function freshId(prefix: string) {
      return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    }

    async function seedBinding(
      db: DatabaseService,
      params: {
        bindingId: string;
        driverId: string;
        deviceId: string;
        status: "active" | "revoked";
      },
    ) {
      trackedBindingIds.push(params.bindingId);
      trackedDriverIds.push(params.driverId);
      const now = new Date().toISOString();
      const revokedAt = params.status === "revoked" ? now : null;
      await db.query(
        `
          INSERT INTO iam.driver_device_bindings (
            binding_id, driver_id, device_id, device_label, status,
            issued_at, refreshed_at, revoked_at, rebound_from_binding_id,
            created_at, updated_at, record
          ) VALUES (
            $1, $2, $3, $4, $5,
            $6::timestamptz, $6::timestamptz, $7::timestamptz, NULL,
            $6::timestamptz, $6::timestamptz, $8::jsonb
          )
        `,
        [
          params.bindingId,
          params.driverId,
          params.deviceId,
          "CI Test Device",
          params.status,
          now,
          revokedAt,
          JSON.stringify({
            bindingId: params.bindingId,
            driverId: params.driverId,
            deviceId: params.deviceId,
            status: params.status,
            revokedAt,
          }),
        ],
      );
    }

    afterEach(async () => {
      const db = databases.pop();
      try {
        if (db) {
          if (trackedDriverIds.length > 0) {
            await db.query(
              "DELETE FROM iam.driver_push_registration_requests WHERE driver_id = ANY($1::text[])",
              [trackedDriverIds],
            );
            await db.query(
              "DELETE FROM iam.driver_push_device_targets WHERE driver_id = ANY($1::text[])",
              [trackedDriverIds],
            );
          }
          if (trackedBindingIds.length > 0) {
            await db.query(
              "DELETE FROM iam.driver_device_bindings WHERE binding_id = ANY($1::text[])",
              [trackedBindingIds],
            );
          }
        }
      } finally {
        trackedDriverIds.length = 0;
        trackedBindingIds.length = 0;
        if (db) {
          await db.onModuleDestroy();
        }
      }
    });

    it("enforces binding ownership, idempotency, rotation, rebind, concurrent writes, and idempotent DELETE", async () => {
      const db = new DatabaseService();
      databases.push(db);
      const repo = new DriverPushTargetRepository(db);
      const audit = new AuditNotificationService();
      const service = new DriverPushRegistrationService(repo, audit);
      const controller = new DriverPushRegistrationController(service);

      const drvA = freshId("drv_a");
      const drvB = freshId("drv_b");
      const bindA = freshId("drvbind_a");
      const bindARev = freshId("drvbind_arev");
      const bindB = freshId("drvbind_b");
      const devA = freshId("dev_a");
      const devB = freshId("dev_b");
      const tok1 = `ci-synthetic-tok-1-${randomUUID()}`;
      const tok2 = `ci-synthetic-tok-2-${randomUUID()}`;

      await seedBinding(db, {
        bindingId: bindA,
        driverId: drvA,
        deviceId: devA,
        status: "active",
      });
      await seedBinding(db, {
        bindingId: bindARev,
        driverId: drvA,
        deviceId: freshId("dev_rev"),
        status: "revoked",
      });
      await seedBinding(db, {
        bindingId: bindB,
        driverId: drvB,
        deviceId: devB,
        status: "active",
      });

      await expectApiError(
        controller.registerPushDevice(
          makeIdentity({ actorId: drvA, sessionId: bindB }),
          makeRegisterBody({ token: tok1 }),
        ),
        403,
        "DRIVER_DEVICE_BINDING_FORBIDDEN",
      );
      await expectApiError(
        controller.registerPushDevice(
          makeIdentity({ actorId: drvA, sessionId: bindARev }),
          makeRegisterBody({ token: tok1 }),
        ),
        403,
        "DRIVER_DEVICE_BINDING_INACTIVE",
      );

      // Concurrent identical registrations serialize cleanly to one active row.
      const [c1, c2] = await Promise.all([
        controller.registerPushDevice(
          makeIdentity({ actorId: drvA, sessionId: bindA }),
          makeRegisterBody({ appVersion: "1.0.0", token: tok1 }),
        ),
        controller.registerPushDevice(
          makeIdentity({ actorId: drvA, sessionId: bindA }),
          makeRegisterBody({ appVersion: "1.0.1", token: tok1 }),
        ),
      ]);
      expect(c1.data.targetId).toBe(c2.data.targetId);
      expect("token" in c1.data).toBe(false);

      // Rotate tok1 -> tok2 on drvA.
      const rotated = await controller.registerPushDevice(
        makeIdentity({ actorId: drvA, sessionId: bindA }),
        makeRegisterBody({ appVersion: "2.0.0", token: tok2 }),
      );
      expect(rotated.data.targetId).not.toBe(c1.data.targetId);

      // Rebind tok2 to drvB.
      const rebound = await controller.registerPushDevice(
        makeIdentity({ actorId: drvB, sessionId: bindB }),
        makeRegisterBody({ token: tok2 }),
      );
      expect(rebound.data.driverId).toBe(drvB);

      const rows = await db.query<{
        target_id: string;
        status: string;
        status_reason: string | null;
      }>(
        "SELECT target_id, status, status_reason FROM iam.driver_push_device_targets WHERE driver_id = ANY($1::text[])",
        [[drvA, drvB]],
      );
      const byId = new Map<
        string,
        { target_id: string; status: string; status_reason: string | null }
      >(rows.rows.map((row) => [row.target_id, row]));
      expect(byId.get(c1.data.targetId)?.status).toBe("revoked");
      expect(byId.get(c1.data.targetId)?.status_reason).toBe("token_rotated");
      expect(byId.get(rotated.data.targetId)?.status).toBe("revoked");
      expect(byId.get(rotated.data.targetId)?.status_reason).toBe(
        "token_rebound",
      );
      expect(byId.get(rebound.data.targetId)?.status).toBe("active");

      const del1 = await controller.unregisterPushDevice(
        makeIdentity({ actorId: drvB, sessionId: bindB }),
        bindB,
      );
      const del2 = await controller.unregisterPushDevice(
        makeIdentity({ actorId: drvB, sessionId: bindB }),
        bindB,
      );
      expect(del1.data.revoked).toBe(true);
      expect(del2.data.revoked).toBe(false);

      const listB: { data: { items: DriverPushTargetRegistrationRecord[] } } =
        await controller.listPushDevices(
          makeIdentity({ actorId: drvB, sessionId: bindB }),
        );
      expect(listB.data.items).toHaveLength(0);

      // Idempotent request replay & conflict checks against real PG ledger.
      const tokIdem = `ci-synthetic-tok-idem-${randomUUID()}`;
      const idem1 = await controller.registerPushDevice(
        makeIdentity({ actorId: drvA, sessionId: bindA }),
        makeRegisterBody({ appVersion: "1.0.0", token: tokIdem }),
        "pg-req-idem-1",
      );
      const idem1Retry = await controller.registerPushDevice(
        makeIdentity({ actorId: drvA, sessionId: bindA }),
        makeRegisterBody({ appVersion: "1.0.0", token: tokIdem }),
        "pg-req-idem-1",
      );
      expect(idem1Retry.data.targetId).toBe(idem1.data.targetId);
      await expectApiError(
        controller.registerPushDevice(
          makeIdentity({ actorId: drvA, sessionId: bindA }),
          makeRegisterBody({ appVersion: "1.1.0", token: tokIdem }),
          "pg-req-idem-1",
        ),
        409,
        "DRIVER_PUSH_REQUEST_CONFLICT",
      );

      // Rotate tokIdem -> tok3, then replay pg-req-idem-1 and retry tokIdem with new requestId.
      const tok3 = `ci-synthetic-tok-3-${randomUUID()}`;
      await controller.registerPushDevice(
        makeIdentity({ actorId: drvA, sessionId: bindA }),
        makeRegisterBody({ appVersion: "2.0.0", token: tok3 }),
        "pg-req-idem-2",
      );
      const staleReplay = await controller.registerPushDevice(
        makeIdentity({ actorId: drvA, sessionId: bindA }),
        makeRegisterBody({ appVersion: "1.0.0", token: tokIdem }),
        "pg-req-idem-1",
      );
      expect(staleReplay.data.targetId).toBe(idem1.data.targetId);
      expect(staleReplay.data.status).toBe("revoked");
      expect(staleReplay.data.statusReason).toBe("token_rotated");
      await expectApiError(
        controller.registerPushDevice(
          makeIdentity({ actorId: drvA, sessionId: bindA }),
          makeRegisterBody({ appVersion: "1.0.0", token: tokIdem }),
          "pg-req-stale-new",
        ),
        409,
        "DRIVER_PUSH_TOKEN_STALE",
      );
      // Delayed replay of pg-req-idem-2 after DELETE must not reactivate tok3.
      await controller.unregisterPushDevice(
        makeIdentity({ actorId: drvA, sessionId: bindA }),
        bindA,
      );
      const delReplay = await controller.registerPushDevice(
        makeIdentity({ actorId: drvA, sessionId: bindA }),
        makeRegisterBody({ appVersion: "2.0.0", token: tok3 }),
        "pg-req-idem-2",
      );
      expect(delReplay.data.status).toBe("revoked");
      expect(delReplay.data.statusReason).toBe("driver_unregistered");
    });
  },
);
