import { Injectable, Optional } from "@nestjs/common";
import { DatabaseService } from "../../common/db";
import type {
  PlatformEligibility,
  PlatformCode,
  PlatformPresenceRecord,
  PlatformPresenceStatus,
} from "@drts/contracts";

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
  constructor(@Optional() private readonly db?: DatabaseService) {}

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
   * another instance's bind or inheriting stale unbound rows.
   */
  async bindIfUnbound(
    record: PlatformPresenceRecord,
  ): Promise<PlatformPresenceRecord | null> {
    if (!this.isEnabled()) return record;

    const jsonRecord = { ...record };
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
   * remains the currently bound account. Never updates `account_id`, so a
   * delayed cross-instance online/offline/busy/heartbeat write can never
   * resurrect a concurrently unbound account.
   */
  async updateWhileBound(
    record: PlatformPresenceRecord,
    expectedAccountId: string,
  ): Promise<PlatformPresenceRecord | null> {
    if (!this.isEnabled()) return record;

    const jsonRecord = { ...record };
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
         record = $11
       WHERE driver_id = $1
         AND platform_code = $2
         AND account_id = $3
         AND account_id IS NOT NULL
         AND BTRIM(account_id) <> ''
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
      ],
    );

    const row = result.rows[0];
    return row ? this.mapRow(row) : null;
  }

  /**
   * Atomically clears a bound account only if `expectedAccountId` is still
   * bound, forcing the row offline with cleared token/heartbeat fields.
   */
  async unbindBoundAccount(
    record: PlatformPresenceRecord,
    expectedAccountId: string,
  ): Promise<PlatformPresenceRecord | null> {
    if (!this.isEnabled()) return record;

    const jsonRecord = { ...record };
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
         record = $8
       WHERE driver_id = $1
         AND platform_code = $2
         AND account_id = $3
         AND account_id IS NOT NULL
         AND BTRIM(account_id) <> ''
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

    return {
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
  }
}
