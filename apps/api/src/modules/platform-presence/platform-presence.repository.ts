import { randomUUID } from "node:crypto";
import { Injectable, Optional } from "@nestjs/common";
import { driverAcceptanceLockKey } from "../driver-settings/driver-acceptance-lock";
import { DatabaseService } from "../../common/db";
import {
  parsePersistedSuppressionRow,
  type MatchingSuppressionScopeTarget,
  type PersistedDriverMatchingSuppression,
  type PersistedSuppressionRowInput,
} from "../incident/driver-ops-instruction";
import type {
  PlatformEligibility,
  PlatformCode,
  PlatformPresenceRecord,
  PlatformPresenceStatus,
} from "@drts/contracts";

export interface PresenceConcurrencyToken {
  bindingEpoch: string | null;
  rowVersion: number | null;
}

export interface BoundStatusUpdateInput {
  driverId: string;
  platformCode: PlatformCode;
  expectedAccountId: string;
  expectedToken?: PresenceConcurrencyToken | undefined;
  status: "online" | "offline" | "busy";
  tokenExpiresAt?: string | undefined;
  reauthRequired?: boolean | undefined;
  rejectIfBusy?: boolean | undefined;
  reauthCutoff: string;
  nowIso: string;
}

/**
 * JSONB merge that records, as `_reauthEventVersion`, the `_rowVersion` of the
 * write that first made re-auth required for a live driver, so exactly one write
 * can announce it. 0 marks a requirement that began while the driver was offline
 * and waits for the first live write. Column references read the row version the
 * UPDATE has locked, which keeps this true for concurrent writers.
 * `required` and `live` are SQL conditions describing the row after the write.
 */
function reauthEventSql(required: string, live: string) {
  return `|| CASE
             WHEN NOT (${required}) THEN '{}'::jsonb
             WHEN ${live} AND (
               NOT reauth_required OR record->>'_reauthEventVersion' = '0'
             ) THEN jsonb_build_object(
               '_reauthEventVersion', COALESCE((record->>'_rowVersion')::int, 0) + 1
             )
             WHEN NOT reauth_required
               THEN jsonb_build_object('_reauthEventVersion', 0)
             ELSE '{}'::jsonb
           END`;
}

const TOKEN_REQUIRES_REAUTH_SQL = `reauth_required OR (
               token_expires_at IS NOT NULL AND token_expires_at <= $4::timestamptz
             )`;

interface PresenceRow {
  driver_id: string;
  platform_code: string;
  account_id: string | null;
  online_status: string;
  eligibility: string;
  token_expires_at: Date | string | null;
  reauth_required: boolean;
  last_online_at: Date | string | null;
  last_offline_at: Date | string | null;
  last_heartbeat_at: Date | string | null;
  updated_at: Date | string;
  record: unknown;
}

@Injectable()
export class PlatformPresenceRepository {
  private readonly rowTokens = new WeakMap<
    PlatformPresenceRecord,
    PresenceConcurrencyToken
  >();

  private readonly reauthEventVersions = new WeakMap<
    PlatformPresenceRecord,
    number
  >();

  constructor(@Optional() private readonly db?: DatabaseService) {}

  /** Whether the write that returned `saved` began its re-auth requirement. */
  startedReauthEvent(saved: PlatformPresenceRecord): boolean {
    const version = this.reauthEventVersions.get(saved);
    return (
      version !== undefined && version === this.rowTokens.get(saved)?.rowVersion
    );
  }

  /** Whether the requirement in `saved` is still the open one in `latest`. */
  isSameReauthEvent(
    saved: PlatformPresenceRecord,
    latest: PlatformPresenceRecord,
  ): boolean {
    const version = this.reauthEventVersions.get(saved);
    return (
      version !== undefined &&
      version === this.reauthEventVersions.get(latest) &&
      saved.accountId === latest.accountId &&
      this.rowTokens.get(saved)?.bindingEpoch ===
        this.rowTokens.get(latest)?.bindingEpoch
    );
  }

  getConcurrencyToken(
    record: PlatformPresenceRecord,
  ): PresenceConcurrencyToken | undefined {
    return this.rowTokens.get(record);
  }

  isEnabled() {
    return this.db?.isEnabled() ?? false;
  }

  async listByDriver(
    driverId: string,
    executor: Pick<DatabaseService, "query"> = this.db!,
    lock = false,
  ): Promise<PlatformPresenceRecord[]> {
    if (!this.isEnabled() && executor === this.db) return [];
    if (!executor) return [];

    // A read failure must surface as an error, not as "no presence data":
    // a caller (bind/unbind/online/etc.) that silently treated it as an
    // empty result would misreport a bound driver as not_bound.
    const result = await executor.query<PresenceRow>(
      `SELECT driver_id, platform_code, account_id, online_status, eligibility,
              token_expires_at, reauth_required, last_online_at, last_offline_at,
              last_heartbeat_at, updated_at, record
       FROM ops.phase1_platform_presence
       WHERE driver_id = $1
       ORDER BY platform_code${lock ? " FOR UPDATE" : ""}`,
      [driverId],
    );

    return result.rows.map((row) => this.mapRow(row));
  }

  async upsert(
    record: PlatformPresenceRecord,
  ): Promise<PlatformPresenceRecord> {
    if (!this.isEnabled()) return record;

    // A write failure must surface as an error, not as a quietly-accepted
    // success: a caller that swallowed this would report bind/unbind as
    // having worked when the transition never reached the database.
    // FOR SHARE cannot protect a missing row. Serialize the first busy
    // report in the INSERT itself, even when this is an autocommit write.
    const busy = record.status === "busy";
    const jsonRecord = {
      ...record,
    };
    const result = await this.db!.query<PresenceRow>(
      `INSERT INTO ops.phase1_platform_presence (
         driver_id, platform_code, account_id, online_status, eligibility,
         token_expires_at, reauth_required, last_online_at, last_offline_at,
         last_heartbeat_at, updated_at, record
       )
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), $11::jsonb
       ${busy ? "FROM pg_advisory_xact_lock(hashtextextended($12, 0))" : ""}
       ON CONFLICT (driver_id, platform_code)
       DO UPDATE SET
         account_id = EXCLUDED.account_id,
         online_status = EXCLUDED.online_status,
         eligibility = EXCLUDED.eligibility,
         token_expires_at = EXCLUDED.token_expires_at,
         reauth_required = EXCLUDED.reauth_required,
         last_online_at = EXCLUDED.last_online_at,
         last_offline_at = EXCLUDED.last_offline_at,
         last_heartbeat_at = EXCLUDED.last_heartbeat_at,
         updated_at = NOW(),
         record = EXCLUDED.record
       RETURNING driver_id, platform_code, account_id, online_status, eligibility,
                 token_expires_at, reauth_required, last_online_at, last_offline_at,
                 last_heartbeat_at, updated_at, record`,
      [
        record.driverId,
        record.platformCode,
        record.accountId,
        record.status,
        record.eligibility,
        record.tokenExpiresAt ? new Date(record.tokenExpiresAt) : null,
        record.reauthRequired,
        record.lastOnlineAt ? new Date(record.lastOnlineAt) : null,
        record.lastOfflineAt ? new Date(record.lastOfflineAt) : null,
        record.lastHeartbeatAt ? new Date(record.lastHeartbeatAt) : null,
        jsonRecord,
        ...(busy ? [driverAcceptanceLockKey(record.driverId)] : []),
      ],
    );

    const row = result.rows[0]!;
    return this.mapRow(row);
  }

  /**
   * Atomically binds an account only when no account is currently bound on
   * this (driver_id, platform_code) row. Protects first-bind from racing with
   * another instance's bind or inheriting stale unbound rows, and assigns a
   * fresh binding epoch + row version so delayed writes from prior bindings
   * cannot mutate the newly bound account even if the same accountId returns.
   */
  async bindIfUnbound(
    record: PlatformPresenceRecord,
  ): Promise<PlatformPresenceRecord | null> {
    if (!this.isEnabled()) return record;

    const bindingEpoch = randomUUID();
    const rowVersion = 1;
    const jsonRecord = JSON.stringify({
      ...record,
      _bindingEpoch: bindingEpoch,
      _rowVersion: rowVersion,
    });
    const result = await this.db!.query<PresenceRow>(
      `INSERT INTO ops.phase1_platform_presence (
         driver_id, platform_code, account_id, online_status, eligibility,
         token_expires_at, reauth_required, last_online_at, last_offline_at,
         last_heartbeat_at, updated_at, record
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), $11::jsonb
       )
       ON CONFLICT (driver_id, platform_code)
       DO UPDATE SET
         account_id = EXCLUDED.account_id,
         online_status = EXCLUDED.online_status,
         eligibility = EXCLUDED.eligibility,
         token_expires_at = EXCLUDED.token_expires_at,
         reauth_required = EXCLUDED.reauth_required,
         last_online_at = EXCLUDED.last_online_at,
         last_offline_at = EXCLUDED.last_offline_at,
         last_heartbeat_at = EXCLUDED.last_heartbeat_at,
         updated_at = NOW(),
         record = EXCLUDED.record
       WHERE ops.phase1_platform_presence.account_id IS NULL
          OR BTRIM(ops.phase1_platform_presence.account_id) = ''
       RETURNING driver_id, platform_code, account_id, online_status, eligibility,
                 token_expires_at, reauth_required, last_online_at, last_offline_at,
                 last_heartbeat_at, updated_at, record`,
      [
        record.driverId,
        record.platformCode,
        record.accountId,
        record.status,
        record.eligibility,
        record.tokenExpiresAt ? new Date(record.tokenExpiresAt) : null,
        record.reauthRequired,
        record.lastOnlineAt ? new Date(record.lastOnlineAt) : null,
        record.lastOfflineAt ? new Date(record.lastOfflineAt) : null,
        record.lastHeartbeatAt ? new Date(record.lastHeartbeatAt) : null,
        jsonRecord,
      ],
    );

    const row = result.rows[0];
    return row ? this.mapRow(row) : null;
  }

  /**
   * Atomically updates only the columns owned by an online/offline/busy
   * transition while `expectedAccountId` and `expectedToken.bindingEpoch`
   * remain the currently bound binding. Never overwrites `account_id` or
   * `eligibility`, and only updates `token_expires_at` when an explicit new
   * expiry was supplied; otherwise preserves existing `token_expires_at` and
   * evaluates `reauth_required` monotonically in SQL so delayed cross-instance
   * writes cannot clear a newer `reauth_required` or restore an old expiry.
   */
  async updateStatusWhileBound(
    input: BoundStatusUpdateInput,
  ): Promise<PlatformPresenceRecord | null> {
    if (!this.isEnabled()) return null;

    const expectedBindingEpoch = input.expectedToken?.bindingEpoch ?? null;
    const nowDate = new Date(input.nowIso);
    const busyGuardClause = input.rejectIfBusy
      ? "\n           AND online_status <> 'busy'"
      : "";

    if (input.status === "online" && input.tokenExpiresAt !== undefined) {
      const result = await this.db!.query<PresenceRow>(
        `UPDATE ops.phase1_platform_presence
         SET
           online_status = 'online',
           token_expires_at = $4::timestamptz,
           reauth_required = $5::boolean,
           last_online_at = $6::timestamptz,
           last_heartbeat_at = $6::timestamptz,
           updated_at = NOW(),
           record = COALESCE(record, '{}'::jsonb) || jsonb_build_object(
             'status', 'online',
             'tokenExpiresAt', $7::text,
             'reauthRequired', $5::boolean,
             'lastOnlineAt', $8::text,
             'lastHeartbeatAt', $8::text,
             'updatedAt', $8::text,
             '_rowVersion', COALESCE((record->>'_rowVersion')::int, 0) + 1
           ) ${reauthEventSql("$5::boolean", "true")}
         WHERE driver_id = $1
           AND platform_code = $2
           AND account_id = $3
           AND account_id IS NOT NULL
           AND BTRIM(account_id) <> ''
           AND (record->>'_bindingEpoch' IS NOT DISTINCT FROM $9::text)${busyGuardClause}
         RETURNING driver_id, platform_code, account_id, online_status, eligibility,
                   token_expires_at, reauth_required, last_online_at, last_offline_at,
                   last_heartbeat_at, updated_at, record`,
        [
          input.driverId,
          input.platformCode,
          input.expectedAccountId,
          new Date(input.tokenExpiresAt),
          Boolean(input.reauthRequired),
          nowDate,
          input.tokenExpiresAt,
          input.nowIso,
          expectedBindingEpoch,
        ],
      );
      const row = result.rows[0];
      return row ? this.mapRow(row) : null;
    }

    if (input.status === "online") {
      const result = await this.db!.query<PresenceRow>(
        `UPDATE ops.phase1_platform_presence
         SET
           online_status = 'online',
           reauth_required = (
             reauth_required OR (
               token_expires_at IS NOT NULL AND token_expires_at <= $4::timestamptz
             )
           ),
           last_online_at = $5::timestamptz,
           last_heartbeat_at = $5::timestamptz,
           updated_at = NOW(),
           record = COALESCE(record, '{}'::jsonb) || jsonb_build_object(
             'status', 'online',
             'reauthRequired', (
               reauth_required OR (
                 token_expires_at IS NOT NULL AND token_expires_at <= $4::timestamptz
               )
             ),
             'lastOnlineAt', $6::text,
             'lastHeartbeatAt', $6::text,
             'updatedAt', $6::text,
             '_rowVersion', COALESCE((record->>'_rowVersion')::int, 0) + 1
           ) ${reauthEventSql(TOKEN_REQUIRES_REAUTH_SQL, "true")}
         WHERE driver_id = $1
           AND platform_code = $2
           AND account_id = $3
           AND account_id IS NOT NULL
           AND BTRIM(account_id) <> ''
           AND (record->>'_bindingEpoch' IS NOT DISTINCT FROM $7::text)${busyGuardClause}
         RETURNING driver_id, platform_code, account_id, online_status, eligibility,
                   token_expires_at, reauth_required, last_online_at, last_offline_at,
                   last_heartbeat_at, updated_at, record`,
        [
          input.driverId,
          input.platformCode,
          input.expectedAccountId,
          new Date(input.reauthCutoff),
          nowDate,
          input.nowIso,
          expectedBindingEpoch,
        ],
      );
      const row = result.rows[0];
      return row ? this.mapRow(row) : null;
    }

    if (input.status === "offline") {
      const result = await this.db!.query<PresenceRow>(
        `UPDATE ops.phase1_platform_presence
         SET
           online_status = 'offline',
           reauth_required = (
             reauth_required OR (
               token_expires_at IS NOT NULL AND token_expires_at <= $4::timestamptz
             )
           ),
           last_offline_at = $5::timestamptz,
           updated_at = NOW(),
           record = COALESCE(record, '{}'::jsonb) || jsonb_build_object(
             'status', 'offline',
             'reauthRequired', (
               reauth_required OR (
                 token_expires_at IS NOT NULL AND token_expires_at <= $4::timestamptz
               )
             ),
             'lastOfflineAt', $6::text,
             'updatedAt', $6::text,
             '_rowVersion', COALESCE((record->>'_rowVersion')::int, 0) + 1
           ) ${reauthEventSql(TOKEN_REQUIRES_REAUTH_SQL, "false")}
         WHERE driver_id = $1
           AND platform_code = $2
           AND account_id = $3
           AND account_id IS NOT NULL
           AND BTRIM(account_id) <> ''
           AND (record->>'_bindingEpoch' IS NOT DISTINCT FROM $7::text)${busyGuardClause}
         RETURNING driver_id, platform_code, account_id, online_status, eligibility,
                   token_expires_at, reauth_required, last_online_at, last_offline_at,
                   last_heartbeat_at, updated_at, record`,
        [
          input.driverId,
          input.platformCode,
          input.expectedAccountId,
          new Date(input.reauthCutoff),
          nowDate,
          input.nowIso,
          expectedBindingEpoch,
        ],
      );
      const row = result.rows[0];
      return row ? this.mapRow(row) : null;
    }

    const result = await this.db!.query<PresenceRow>(
      `UPDATE ops.phase1_platform_presence
       SET
         online_status = 'busy',
         reauth_required = (
           reauth_required OR (
             token_expires_at IS NOT NULL AND token_expires_at <= $4::timestamptz
           )
         ),
         last_online_at = COALESCE(last_online_at, $5::timestamptz),
         last_heartbeat_at = $5::timestamptz,
         updated_at = NOW(),
         record = COALESCE(record, '{}'::jsonb) || jsonb_build_object(
           'status', 'busy',
           'reauthRequired', (
             reauth_required OR (
               token_expires_at IS NOT NULL AND token_expires_at <= $4::timestamptz
             )
           ),
           'lastOnlineAt', COALESCE(record->>'lastOnlineAt', $6::text),
           'lastHeartbeatAt', $6::text,
           'updatedAt', $6::text,
           '_rowVersion', COALESCE((record->>'_rowVersion')::int, 0) + 1
         ) ${reauthEventSql(TOKEN_REQUIRES_REAUTH_SQL, "true")}
       WHERE driver_id = $1
         AND platform_code = $2
         AND account_id = $3
         AND account_id IS NOT NULL
         AND BTRIM(account_id) <> ''
         AND (record->>'_bindingEpoch' IS NOT DISTINCT FROM $7::text)
       RETURNING driver_id, platform_code, account_id, online_status, eligibility,
                 token_expires_at, reauth_required, last_online_at, last_offline_at,
                 last_heartbeat_at, updated_at, record`,
      [
        input.driverId,
        input.platformCode,
        input.expectedAccountId,
        new Date(input.reauthCutoff),
        nowDate,
        input.nowIso,
        expectedBindingEpoch,
      ],
    );
    const row = result.rows[0];
    return row ? this.mapRow(row) : null;
  }

  /**
   * Atomically updates only heartbeat timestamp and live reauth flag while
   * both `_bindingEpoch` and `_rowVersion` match the snapshot read before
   * writing. Never writes `online_status`, `eligibility`, `token_expires_at`,
   * `last_online_at`, or `last_offline_at`, so a delayed heartbeat can neither
   * restore pre-offline/pre-unbind state nor revert a concurrent rebind.
   */
  async updateHeartbeatWhileBound(input: {
    driverId: string;
    platformCode: PlatformCode;
    expectedAccountId: string;
    expectedToken?: PresenceConcurrencyToken | undefined;
    heartbeatAt: string;
    reauthRequired: boolean;
  }): Promise<PlatformPresenceRecord | null> {
    if (!this.isEnabled()) return null;

    const expectedBindingEpoch = input.expectedToken?.bindingEpoch ?? null;
    const expectedRowVersion =
      input.expectedToken?.rowVersion != null
        ? String(input.expectedToken.rowVersion)
        : null;
    const result = await this.db!.query<PresenceRow>(
      `UPDATE ops.phase1_platform_presence
       SET
         last_heartbeat_at = $4,
         reauth_required = (reauth_required OR $5),
         updated_at = NOW(),
         record = record || jsonb_build_object(
           'lastHeartbeatAt', $6::text,
           'reauthRequired', (reauth_required OR $5),
           'updatedAt', $6::text,
           '_rowVersion', COALESCE((record->>'_rowVersion')::int, 0) + 1
         ) ${reauthEventSql("reauth_required OR $5", "online_status <> 'offline'")}
       WHERE driver_id = $1
         AND platform_code = $2
         AND account_id = $3
         AND account_id IS NOT NULL
         AND BTRIM(account_id) <> ''
         AND (record->>'_bindingEpoch' IS NOT DISTINCT FROM $7::text)
         AND (record->>'_rowVersion' IS NOT DISTINCT FROM $8::text)
       RETURNING driver_id, platform_code, account_id, online_status, eligibility,
                 token_expires_at, reauth_required, last_online_at, last_offline_at,
                 last_heartbeat_at, updated_at, record`,
      [
        input.driverId,
        input.platformCode,
        input.expectedAccountId,
        new Date(input.heartbeatAt),
        input.reauthRequired,
        input.heartbeatAt,
        expectedBindingEpoch,
        expectedRowVersion,
      ],
    );

    const row = result.rows[0];
    return row ? this.mapRow(row) : null;
  }

  /**
   * Atomically clears a bound account only if `expectedAccountId` and
   * `expectedToken.bindingEpoch` are still bound, forcing the row offline
   * with cleared token/heartbeat fields.
   */
  async unbindBoundAccount(
    record: PlatformPresenceRecord,
    expectedAccountId: string,
    expectedToken?: PresenceConcurrencyToken,
    options?: { rejectIfBusy?: boolean | undefined },
  ): Promise<PlatformPresenceRecord | null> {
    if (!this.isEnabled()) return record;

    const expectedBindingEpoch = expectedToken?.bindingEpoch ?? null;
    const offlineAtIso = record.lastOfflineAt ?? record.updatedAt;
    const busyGuardClause = options?.rejectIfBusy
      ? "\n           AND online_status <> 'busy'"
      : "";
    const result = await this.db!.query<PresenceRow>(
      `UPDATE ops.phase1_platform_presence
       SET
         account_id = NULL,
         online_status = $4::text,
         eligibility = $5::text,
         token_expires_at = NULL,
         reauth_required = false,
         last_offline_at = $6::timestamptz,
         last_heartbeat_at = NULL,
         updated_at = NOW(),
         record = COALESCE(record, '{}'::jsonb) || jsonb_build_object(
           'accountId', NULL,
           'status', $4::text,
           'eligibility', $5::text,
           'tokenExpiresAt', NULL,
           'reauthRequired', false,
           'lastOfflineAt', $7::text,
           'lastHeartbeatAt', NULL,
           'updatedAt', $8::text,
           '_bindingEpoch', NULL,
           '_rowVersion', 0
         )
       WHERE driver_id = $1
         AND platform_code = $2
         AND account_id = $3
         AND account_id IS NOT NULL
         AND BTRIM(account_id) <> ''
         AND (record->>'_bindingEpoch' IS NOT DISTINCT FROM $9::text)${busyGuardClause}
       RETURNING driver_id, platform_code, account_id, online_status, eligibility,
                 token_expires_at, reauth_required, last_online_at, last_offline_at,
                 last_heartbeat_at, updated_at, record`,
      [
        record.driverId,
        record.platformCode,
        expectedAccountId,
        record.status,
        record.eligibility,
        offlineAtIso ? new Date(offlineAtIso) : null,
        offlineAtIso,
        record.updatedAt,
        expectedBindingEpoch,
      ],
    );

    const row = result.rows[0];
    return row ? this.mapRow(row) : null;
  }

  // Active, unlifted, unexpired matching suppression for this driver that
  // is NOT the driver-leave authority's own signal (reason_code
  // 'DRIVER_ON_LEAVE', written by DriverLeaveRepository.upsertMatchingSuppression
  // and surfaced as "suspended" via DriverLeaveService instead). Anything
  // else in this table -- ops/incident/SOS-triggered holds -- maps to the
  // distinct "incident_hold" binding state.
  async hasActiveIncidentHold(
    driverId: string,
    target?: MatchingSuppressionScopeTarget,
    executor: Pick<DatabaseService, "query"> = this.db!,
  ): Promise<boolean> {
    if (!this.isEnabled() && executor === this.db) return false;
    if (!executor) return false;

    const platformCode = target?.platformCode?.trim().toLowerCase() || null;
    const serviceBucket = target?.serviceBucket?.trim().toLowerCase() || null;

    const result = await executor.query<{ held: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM ops.phase1_driver_matching_suppressions
         WHERE driver_id = $1
           AND active = true
           AND lifted_at IS NULL
           AND expires_at > NOW()
           AND reason_code <> 'DRIVER_ON_LEAVE'
           AND (
             COALESCE(
               NULLIF(BTRIM(record->>'effectiveStart'), ''),
               NULLIF(BTRIM(record->>'startsAt'), '')
             ) IS NULL
             OR COALESCE(
               NULLIF(BTRIM(record->>'effectiveStart'), ''),
               NULLIF(BTRIM(record->>'startsAt'), '')
             )::timestamptz <= NOW()
           )
           AND (
             NULLIF(BTRIM(COALESCE(record->>'platformCode', '')), '') IS NULL
             OR ($2::text IS NOT NULL AND LOWER(BTRIM(COALESCE(record->>'platformCode', ''))) = $2::text)
           )
           AND (
             NULLIF(BTRIM(COALESCE(record->>'serviceBucket', '')), '') IS NULL
             OR ($3::text IS NOT NULL AND LOWER(BTRIM(COALESCE(record->>'serviceBucket', ''))) = $3::text)
           )
       ) AS held`,
      [driverId, platformCode, serviceBucket],
    );
    return Boolean(result.rows[0]?.held);
  }

  async listDriverMatchingSuppressions(
    driverId: string,
    executor: Pick<DatabaseService, "query"> = this.db!,
  ): Promise<PersistedDriverMatchingSuppression[]> {
    if (!this.isEnabled() && executor === this.db) return [];
    if (!executor) return [];

    const result = await executor.query<PersistedSuppressionRowInput>(
      `SELECT source_incident_id, driver_id, active, reason_code, expires_at, lifted_at, updated_at, record
       FROM ops.phase1_driver_matching_suppressions
       WHERE driver_id = $1
       ORDER BY updated_at DESC`,
      [driverId],
    );
    return result.rows
      .map((row) => parsePersistedSuppressionRow(row))
      .filter(
        (item): item is PersistedDriverMatchingSuppression => item !== null,
      );
  }

  private mapRow(row: PresenceRow): PlatformPresenceRecord {
    const toIso = (v: Date | string | null): string | null =>
      v == null
        ? null
        : v instanceof Date
          ? v.toISOString()
          : new Date(v).toISOString();

    const mapped: PlatformPresenceRecord = {
      driverId: row.driver_id,
      platformCode: row.platform_code as PlatformCode,
      accountId: row.account_id,
      status: (row.online_status as PlatformPresenceStatus) ?? "offline",
      eligibility: (row.eligibility as PlatformEligibility) ?? "pending",
      tokenExpiresAt: toIso(row.token_expires_at),
      reauthRequired: row.reauth_required,
      lastOnlineAt: toIso(row.last_online_at),
      lastOfflineAt: toIso(row.last_offline_at),
      lastHeartbeatAt: toIso(row.last_heartbeat_at),
      updatedAt: toIso(row.updated_at)!,
    };

    const rawRecord =
      typeof row.record === "string"
        ? (() => {
            try {
              return JSON.parse(row.record) as Record<string, unknown>;
            } catch {
              return null;
            }
          })()
        : row.record && typeof row.record === "object"
          ? (row.record as Record<string, unknown>)
          : null;

    const bindingEpoch =
      rawRecord &&
      typeof rawRecord._bindingEpoch === "string" &&
      rawRecord._bindingEpoch.trim()
        ? rawRecord._bindingEpoch
        : null;
    const rawVersion = rawRecord?._rowVersion;
    const rowVersion =
      typeof rawVersion === "number" && Number.isFinite(rawVersion)
        ? rawVersion
        : typeof rawVersion === "string" && /^\d+$/.test(rawVersion)
          ? Number(rawVersion)
          : null;

    this.rowTokens.set(mapped, { bindingEpoch, rowVersion });
    const reauthEventVersion = rawRecord?._reauthEventVersion;
    // The marker outlives a renewed token, so it only counts while required.
    if (mapped.reauthRequired && typeof reauthEventVersion === "number") {
      this.reauthEventVersions.set(mapped, reauthEventVersion);
    }
    return mapped;
  }
}
