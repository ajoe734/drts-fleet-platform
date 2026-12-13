import { randomUUID } from "node:crypto";
import { Injectable, Optional } from "@nestjs/common";
import { DatabaseService } from "../../common/db";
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

  constructor(@Optional() private readonly db?: DatabaseService) {}

  getConcurrencyToken(
    record: PlatformPresenceRecord,
  ): PresenceConcurrencyToken | undefined {
    return this.rowTokens.get(record);
  }

  isEnabled() {
    return this.db?.isEnabled() ?? false;
  }

  async listByDriver(driverId: string): Promise<PlatformPresenceRecord[]> {
    if (!this.isEnabled()) return [];

    // A read failure must surface as an error, not as "no presence data":
    // a caller (bind/unbind/online/etc.) that silently treated it as an
    // empty result would misreport a bound driver as not_bound.
    const result = await this.db!.query<PresenceRow>(
      `SELECT driver_id, platform_code, account_id, online_status, eligibility,
              token_expires_at, reauth_required, last_online_at, last_offline_at,
              last_heartbeat_at, updated_at, record
       FROM ops.phase1_platform_presence
       WHERE driver_id = $1
       ORDER BY platform_code`,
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
    const jsonRecord = {
      ...record,
    };
    const result = await this.db!.query<PresenceRow>(
      `INSERT INTO ops.phase1_platform_presence (
         driver_id, platform_code, account_id, online_status, eligibility,
         token_expires_at, reauth_required, last_online_at, last_offline_at,
         last_heartbeat_at, updated_at, record
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), $11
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
   * Atomically updates status/heartbeat/expiry only while `expectedAccountId`
   * and `expectedToken.bindingEpoch` remain the currently bound binding.
   * Never updates `account_id`, so a delayed cross-instance write can never
   * resurrect an unbound account or overwrite a subsequent rebind of the same
   * accountId.
   */
  async updateWhileBound(
    record: PlatformPresenceRecord,
    expectedAccountId: string,
    expectedToken?: PresenceConcurrencyToken,
  ): Promise<PlatformPresenceRecord | null> {
    if (!this.isEnabled()) return record;

    const expectedBindingEpoch = expectedToken?.bindingEpoch ?? null;
    const jsonRecord = JSON.stringify({ ...record });
    const result = await this.db!.query<PresenceRow>(
      `UPDATE ops.phase1_platform_presence
       SET
         online_status = $4,
         eligibility = $5,
         token_expires_at = $6,
         reauth_required = $7,
         last_online_at = $8,
         last_offline_at = $9,
         last_heartbeat_at = $10,
         updated_at = NOW(),
         record = $11::jsonb || jsonb_build_object(
           '_bindingEpoch', $12::text,
           '_rowVersion', COALESCE((record->>'_rowVersion')::int, 0) + 1
         )
       WHERE driver_id = $1
         AND platform_code = $2
         AND account_id = $3
         AND account_id IS NOT NULL
         AND BTRIM(account_id) <> ''
         AND (record->>'_bindingEpoch' IS NOT DISTINCT FROM $12::text)
       RETURNING driver_id, platform_code, account_id, online_status, eligibility,
                 token_expires_at, reauth_required, last_online_at, last_offline_at,
                 last_heartbeat_at, updated_at, record`,
      [
        record.driverId,
        record.platformCode,
        expectedAccountId,
        record.status,
        record.eligibility,
        record.tokenExpiresAt ? new Date(record.tokenExpiresAt) : null,
        record.reauthRequired,
        record.lastOnlineAt ? new Date(record.lastOnlineAt) : null,
        record.lastOfflineAt ? new Date(record.lastOfflineAt) : null,
        record.lastHeartbeatAt ? new Date(record.lastHeartbeatAt) : null,
        jsonRecord,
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
         )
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
  ): Promise<PlatformPresenceRecord | null> {
    if (!this.isEnabled()) return record;

    const expectedBindingEpoch = expectedToken?.bindingEpoch ?? null;
    const jsonRecord = JSON.stringify({
      ...record,
      _bindingEpoch: null,
      _rowVersion: 0,
    });
    const result = await this.db!.query<PresenceRow>(
      `UPDATE ops.phase1_platform_presence
       SET
         account_id = NULL,
         online_status = $4,
         eligibility = $5,
         token_expires_at = NULL,
         reauth_required = false,
         last_online_at = $6,
         last_offline_at = $7,
         last_heartbeat_at = NULL,
         updated_at = NOW(),
         record = $8::jsonb
       WHERE driver_id = $1
         AND platform_code = $2
         AND account_id = $3
         AND account_id IS NOT NULL
         AND BTRIM(account_id) <> ''
         AND (record->>'_bindingEpoch' IS NOT DISTINCT FROM $9::text)
       RETURNING driver_id, platform_code, account_id, online_status, eligibility,
                 token_expires_at, reauth_required, last_online_at, last_offline_at,
                 last_heartbeat_at, updated_at, record`,
      [
        record.driverId,
        record.platformCode,
        expectedAccountId,
        record.status,
        record.eligibility,
        record.lastOnlineAt ? new Date(record.lastOnlineAt) : null,
        record.lastOfflineAt ? new Date(record.lastOfflineAt) : null,
        jsonRecord,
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
  async hasActiveIncidentHold(driverId: string): Promise<boolean> {
    if (!this.isEnabled()) return false;

    const result = await this.db!.query<{ held: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM ops.phase1_driver_matching_suppressions
         WHERE driver_id = $1
           AND active = true
           AND lifted_at IS NULL
           AND expires_at > NOW()
           AND reason_code <> 'DRIVER_ON_LEAVE'
       ) AS held`,
      [driverId],
    );
    return Boolean(result.rows[0]?.held);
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
    return mapped;
  }
}
