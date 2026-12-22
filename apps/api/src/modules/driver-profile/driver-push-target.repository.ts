import { createHash } from "node:crypto";

import { Injectable, Optional } from "@nestjs/common";
import type { QueryResultRow } from "pg";

import { DatabaseService } from "../../common/db";
import type {
  DriverPushDeviceInvalidationEvent,
  DriverPushDeviceTarget,
  DriverPushDeviceTargetResolver,
  DriverPushValidatedDeviceTarget,
} from "./driver-push.service";

export type DriverPushTargetPlatform = "ios" | "android";
export type DriverPushTargetProvider = "fcm_v1";
export type DriverPushTargetStatus = "active" | "revoked" | "invalidated";

export interface DriverPushTargetRegistrationRecord {
  targetId: string;
  driverId: string;
  bindingId: string;
  deviceId: string;
  platform: DriverPushTargetPlatform;
  provider: DriverPushTargetProvider;
  appId: string;
  appVersion: string;
  tokenSha256: string;
  status: DriverPushTargetStatus;
  statusReason: string | null;
  registeredAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
  invalidatedAt: string | null;
  updatedAt: string;
}

export interface RegisterDriverPushTargetPersistenceCommand {
  driverId: string;
  bindingId?: string;
  deviceId?: string;
  platform: DriverPushTargetPlatform;
  provider: DriverPushTargetProvider;
  appId: string;
  appVersion: string;
  token: string;
  idempotencyKey?: string;
}

export type DriverPushRegistrationConflictReason =
  | "idempotency_key_conflict"
  | "token_invalidated"
  | "token_stale_for_binding";

export class DriverPushRegistrationConflictError extends Error {
  readonly reason: DriverPushRegistrationConflictReason;

  constructor(reason: DriverPushRegistrationConflictReason) {
    super(`driver_push_registration_conflict:${reason}`);
    this.name = "DriverPushRegistrationConflictError";
    this.reason = reason;
  }
}

export interface RevokeDriverPushTargetPersistenceCommand {
  driverId: string;
  bindingId: string;
  reason?: string;
}

export interface RevokeDriverPushTargetResult {
  bindingId: string;
  deviceId: string;
  revoked: boolean;
  revokedTargetId: string | null;
  revokedAt: string | null;
}

export type DriverPushBindingRejectionReason =
  | "binding_not_found"
  | "cross_driver_binding"
  | "binding_revoked"
  | "device_mismatch"
  | "binding_ambiguous";

export class DriverPushBindingRejectionError extends Error {
  readonly reason: DriverPushBindingRejectionReason;

  constructor(reason: DriverPushBindingRejectionReason) {
    super(`driver_push_binding_rejected:${reason}`);
    this.name = "DriverPushBindingRejectionError";
    this.reason = reason;
  }
}

export class DriverPushTargetStorageUnavailableError extends Error {
  constructor() {
    super("driver_push_target_storage_unavailable");
    this.name = "DriverPushTargetStorageUnavailableError";
  }
}

/**
 * Raw PostgreSQL errors can include failing row contents (such as the push
 * token) inside `.message` or `.detail`. This wrapper preserves only the SQL
 * error code and drops all row-bearing fields.
 */
export class DriverPushTargetOperationError extends Error {
  readonly code: string | undefined;

  constructor(code?: string) {
    super("driver_push_target_operation_failed");
    this.name = "DriverPushTargetOperationError";
    this.code = code;
  }
}

type BindingAuthorityRow = QueryResultRow & {
  binding_id: string;
  driver_id: string;
  device_id: string;
  status: string;
  revoked_at: Date | string | null;
};

type SafeTargetRow = QueryResultRow & {
  target_id: string;
  driver_id: string;
  binding_id: string;
  device_id: string;
  platform: DriverPushTargetPlatform;
  provider: DriverPushTargetProvider;
  app_id: string;
  app_version: string;
  token_sha256: string;
  status: DriverPushTargetStatus;
  status_reason: string | null;
  registered_at: Date | string;
  last_seen_at: Date | string;
  revoked_at: Date | string | null;
  invalidated_at: Date | string | null;
  updated_at: Date | string;
};

type RegistrationReplayRow = SafeTargetRow & {
  request_fingerprint: string;
};

type StaleTokenHistoryRow = QueryResultRow & {
  status: DriverPushTargetStatus;
  status_reason: string | null;
};

type DeliveryTargetRow = QueryResultRow & {
  driver_id: string;
  binding_id: string;
  device_id: string;
  token: string;
  token_sha256: string;
  status: DriverPushTargetStatus;
  platform: DriverPushTargetPlatform;
  binding_status: "active" | "revoked";
  binding_revoked_at: Date | string | null;
};

type RevokedTargetRow = QueryResultRow & {
  target_id: string;
  binding_id: string;
  device_id: string;
  revoked_at: Date | string;
};

const WRITE_ADVISORY_LOCK_KEY = "iam.driver_push_device_targets:write";
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SAFE_TARGET_COLUMNS = `
  target_id, driver_id, binding_id, device_id, platform, provider,
  app_id, app_version, token_sha256, status, status_reason,
  registered_at, last_seen_at, revoked_at, invalidated_at, updated_at
`;

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toIsoOrNull(value: Date | string | null): string | null {
  return value === null ? null : toIso(value);
}

function readNonBlankString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function computeRegistrationFingerprint(input: {
  driverId: string;
  bindingId: string;
  deviceId: string;
  platform: DriverPushTargetPlatform;
  provider: DriverPushTargetProvider;
  appId: string;
  appVersion: string;
  tokenSha256: string;
}): string {
  return sha256Hex(
    JSON.stringify([
      input.driverId,
      input.bindingId,
      input.deviceId,
      input.platform,
      input.provider,
      input.appId,
      input.appVersion,
      input.tokenSha256,
    ]),
  );
}

function sanitizeErrorCode(value: unknown): string {
  if (typeof value !== "string") {
    return "INVALID_ARGUMENT";
  }
  const sanitized = value
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_:-]/g, "")
    .slice(0, 64);
  return sanitized.length > 0 ? sanitized : "INVALID_ARGUMENT";
}

function toSafeOperationError(error: unknown): DriverPushTargetOperationError {
  const rawCode =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  const code = typeof rawCode === "string" ? rawCode : undefined;
  return new DriverPushTargetOperationError(code);
}

function createAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error(
    typeof reason === "string" && reason.length > 0
      ? reason
      : "Operation aborted",
  );
  error.name = "AbortError";
  return error;
}

async function awaitWithAbortSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    void promise.catch(() => undefined);
    throw createAbortError(signal);
  }
  let onAbort!: () => void;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      void promise.catch(() => undefined);
      reject(createAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function mapSafeTargetRow(
  row: SafeTargetRow,
): DriverPushTargetRegistrationRecord {
  return {
    targetId: row.target_id,
    driverId: row.driver_id,
    bindingId: row.binding_id,
    deviceId: row.device_id,
    platform: row.platform,
    provider: row.provider,
    appId: row.app_id,
    appVersion: row.app_version,
    tokenSha256: row.token_sha256,
    status: row.status,
    statusReason: row.status_reason,
    registeredAt: toIso(row.registered_at),
    lastSeenAt: toIso(row.last_seen_at),
    revokedAt: toIsoOrNull(row.revoked_at),
    invalidatedAt: toIsoOrNull(row.invalidated_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapDeliveryTargetRow(
  row: DeliveryTargetRow,
): DriverPushValidatedDeviceTarget {
  return {
    driverId: row.driver_id,
    bindingId: row.binding_id,
    deviceId: row.device_id,
    token: row.token,
    tokenSha256: row.token_sha256,
    status: row.status,
    platform: row.platform,
    binding: {
      bindingId: row.binding_id,
      deviceId: row.device_id,
      status: row.binding_status,
      revokedAt: toIsoOrNull(row.binding_revoked_at),
    },
  };
}

function isRowBindingActive(row: BindingAuthorityRow): boolean {
  return row.status === "active" && row.revoked_at === null;
}

/**
 * Authoritative PostgreSQL persistence and `DriverPushDeviceTargetResolver`
 * implementation for `iam.driver_push_device_targets` (V0152).
 *
 * Strictly separated from V0078 authentication credentials
 * (`iam.driver_device_bindings` / `iam.driver_refresh_families`), carries no
 * in-memory fallback, and never surfaces raw push tokens outside delivery
 * resolution.
 */
@Injectable()
export class DriverPushTargetRepository implements DriverPushDeviceTargetResolver {
  constructor(@Optional() private readonly databaseService?: DatabaseService) {}

  isEnabled(): boolean {
    return this.databaseService?.isEnabled() ?? false;
  }

  private assertEnabled(): void {
    if (!this.isEnabled()) {
      throw new DriverPushTargetStorageUnavailableError();
    }
  }

  async registerTarget(
    command: RegisterDriverPushTargetPersistenceCommand,
  ): Promise<DriverPushTargetRegistrationRecord> {
    this.assertEnabled();

    const tokenSha256 = sha256Hex(command.token);
    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [WRITE_ADVISORY_LOCK_KEY],
      );

      let binding: BindingAuthorityRow;
      if (command.bindingId) {
        const bindingResult = await client.query<BindingAuthorityRow>(
          `
            SELECT binding_id, driver_id, device_id, status, revoked_at
            FROM iam.driver_device_bindings
            WHERE binding_id = $1
            LIMIT 1
            FOR SHARE
          `,
          [command.bindingId],
        );
        const row = bindingResult.rows[0];
        if (!row) {
          throw new DriverPushBindingRejectionError("binding_not_found");
        }
        if (row.driver_id !== command.driverId) {
          throw new DriverPushBindingRejectionError("cross_driver_binding");
        }
        if (!isRowBindingActive(row)) {
          throw new DriverPushBindingRejectionError("binding_revoked");
        }
        if (command.deviceId && row.device_id !== command.deviceId) {
          throw new DriverPushBindingRejectionError("device_mismatch");
        }
        binding = row;
      } else if (command.deviceId) {
        const bindingResult = await client.query<BindingAuthorityRow>(
          `
            SELECT binding_id, driver_id, device_id, status, revoked_at
            FROM iam.driver_device_bindings
            WHERE device_id = $1
            ORDER BY updated_at DESC, created_at DESC, binding_id DESC
            FOR SHARE
          `,
          [command.deviceId],
        );
        const rows = bindingResult.rows;
        const activeRows = rows.filter(isRowBindingActive);
        const ownActiveRows = activeRows.filter(
          (row) => row.driver_id === command.driverId,
        );
        if (ownActiveRows.length === 0) {
          if (activeRows.some((row) => row.driver_id !== command.driverId)) {
            throw new DriverPushBindingRejectionError("cross_driver_binding");
          }
          if (rows.some((row) => row.driver_id === command.driverId)) {
            throw new DriverPushBindingRejectionError("binding_revoked");
          }
          if (rows.some((row) => row.driver_id !== command.driverId)) {
            throw new DriverPushBindingRejectionError("cross_driver_binding");
          }
          throw new DriverPushBindingRejectionError("binding_not_found");
        }
        if (ownActiveRows.length > 1) {
          throw new DriverPushBindingRejectionError("binding_ambiguous");
        }
        binding = ownActiveRows[0]!;
      } else {
        throw new DriverPushBindingRejectionError("binding_not_found");
      }

      const idempotencyKey = readNonBlankString(command.idempotencyKey);
      const requestFingerprint = computeRegistrationFingerprint({
        driverId: binding.driver_id,
        bindingId: binding.binding_id,
        deviceId: binding.device_id,
        platform: command.platform,
        provider: command.provider,
        appId: command.appId,
        appVersion: command.appVersion,
        tokenSha256,
      });

      if (idempotencyKey) {
        const replayResult = await client.query<RegistrationReplayRow>(
          `
            SELECT
              t.target_id, t.driver_id, t.binding_id, t.device_id, t.platform,
              t.provider, t.app_id, t.app_version, t.token_sha256, t.status,
              t.status_reason, t.registered_at, t.last_seen_at, t.revoked_at,
              t.invalidated_at, t.updated_at, r.request_fingerprint
            FROM iam.driver_push_registration_requests r
            JOIN iam.driver_push_device_targets t
              ON t.target_id = r.target_id
            WHERE r.driver_id = $1 AND r.request_id = $2
            LIMIT 1
          `,
          [binding.driver_id, idempotencyKey],
        );
        const replayRow = replayResult.rows[0];
        if (replayRow) {
          if (replayRow.request_fingerprint !== requestFingerprint) {
            throw new DriverPushRegistrationConflictError(
              "idempotency_key_conflict",
            );
          }
          await client.query("COMMIT");
          return mapSafeTargetRow(replayRow);
        }
      }

      // A headerless POST has no durable request identity: after DELETE, an
      // identical delayed POST is indistinguishable from a new registration.
      // Require an explicit fresh idempotency key to re-enable the same
      // token anywhere in this driver/device's own binding history (not just
      // the literal current binding_id: a single rebind straight from the
      // deleted binding to a replacement binding must not bypass this by
      // virtue of the delete having landed on the *prior* binding_id). A
      // token rebound between bindings of the same driver/device can be
      // explicitly re-enabled after DELETE, even across
      // more than one intervening rebind, as long as no *other* driver/device
      // has since held the token. For split-slot rebinds where a prior
      // `token_rebound` row (or an untouched row on a revoked prior binding)
      // shares either driver_id or device_id (but not both), reject replays
      // when this driver/device already established a different target or
      // while another active binding holds (or explicitly unregistered) the
      // token, without globally killing a still-valid transferred token so
      // the other active binding can perform its first legitimate handoff
      // regardless of POST arrival order.
      // `token_rotated` is a permanent death marker and is checked globally.
      // Validate history before mutating any row in the transaction.
      const staleResult = await client.query<StaleTokenHistoryRow>(
        `
          SELECT status, status_reason
          FROM iam.driver_push_device_targets AS history
          WHERE provider = $1
            AND token_sha256 = $2
            AND (
              status = 'invalidated'
              OR status_reason = 'token_rotated'
              OR (
                (history.driver_id = $4 OR history.device_id = $5)
                AND (
                  (history.status = 'revoked' AND history.status_reason IN ('token_rebound', 'binding_superseded'))
                  OR (
                    (
                      history.status = 'active'
                      OR (
                        history.status = 'revoked'
                        AND history.status_reason = 'driver_unregistered'
                      )
                    )
                    AND EXISTS (
                      SELECT 1
                      FROM iam.driver_device_bindings prior_binding
                      WHERE prior_binding.binding_id = history.binding_id
                        AND (
                          prior_binding.status <> 'active'
                          OR prior_binding.revoked_at IS NOT NULL
                        )
                    )
                  )
                )
                AND NOT EXISTS (
                  SELECT 1 FROM iam.driver_push_device_targets current_target
                  WHERE current_target.provider = $1
                    AND current_target.token_sha256 = $2
                    AND current_target.driver_id = $4
                    AND current_target.device_id = $5
                    AND (
                      current_target.status = 'active'
                      OR (
                        $3 = true
                        AND current_target.status = 'revoked'
                        AND current_target.status_reason = 'driver_unregistered'
                        AND NOT EXISTS (
                          SELECT 1 FROM iam.driver_push_device_targets other_holder
                          WHERE other_holder.provider = $1
                            AND other_holder.token_sha256 = $2
                            AND other_holder.status = 'active'
                            AND (other_holder.driver_id <> $4 OR other_holder.device_id <> $5)
                        )
                      )
                    )
                )
                AND (
                  (history.driver_id = $4 AND history.device_id = $5)
                  OR EXISTS (
                    SELECT 1 FROM iam.driver_push_device_targets established_target
                    WHERE established_target.provider = $1
                      AND established_target.driver_id = $4
                      AND established_target.device_id = $5
                      AND established_target.token_sha256 <> $2
                      AND (
                        (
                          established_target.binding_id = $6
                          AND (
                            established_target.status IN ('active', 'invalidated')
                            OR (
                              established_target.status = 'revoked'
                              AND established_target.status_reason IN ('driver_unregistered', 'token_rebound', 'token_rotated')
                            )
                          )
                        )
                        OR established_target.status = 'active'
                        OR (
                          established_target.status = 'revoked'
                          AND established_target.status_reason = 'driver_unregistered'
                        )
                      )
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM iam.driver_push_device_targets other_holder
                    JOIN iam.driver_device_bindings other_binding
                      ON other_binding.driver_id = other_holder.driver_id
                     AND other_binding.device_id = other_holder.device_id
                    WHERE other_holder.provider = $1
                      AND other_holder.token_sha256 = $2
                      AND (
                        other_holder.status = 'active'
                        OR (
                          other_holder.status = 'revoked'
                          AND other_holder.status_reason = 'driver_unregistered'
                        )
                      )
                      AND (other_holder.driver_id <> $4 OR other_holder.device_id <> $5)
                      AND other_binding.status = 'active'
                      AND other_binding.revoked_at IS NULL
                  )
                )
              )
              OR (
                driver_id = $4
                AND device_id = $5
                AND status = 'revoked'
                AND status_reason = 'driver_unregistered'
                AND $3 = false
              )
            )
          ORDER BY CASE WHEN status = 'invalidated' THEN 0 ELSE 1 END
          LIMIT 1
        `,
        [
          command.provider,
          tokenSha256,
          Boolean(idempotencyKey),
          binding.driver_id,
          binding.device_id,
          binding.binding_id,
        ],
      );
      const staleRow = staleResult.rows[0];
      if (staleRow) {
        throw new DriverPushRegistrationConflictError(
          staleRow.status === "invalidated"
            ? "token_invalidated"
            : "token_stale_for_binding",
        );
      }

      const existingResult = await client.query<SafeTargetRow>(
        `
          SELECT ${SAFE_TARGET_COLUMNS}
          FROM iam.driver_push_device_targets
          WHERE binding_id = $1 AND status = 'active'
          FOR UPDATE
        `,
        [binding.binding_id],
      );
      const existingRow = existingResult.rows[0];

      let resultRow: SafeTargetRow;
      if (
        existingRow &&
        existingRow.driver_id === binding.driver_id &&
        existingRow.device_id === binding.device_id &&
        existingRow.provider === command.provider &&
        existingRow.token_sha256 === tokenSha256
      ) {
        const updatedResult = await client.query<SafeTargetRow>(
          `
            UPDATE iam.driver_push_device_targets
            SET platform = $2,
                app_id = $3,
                app_version = $4,
                last_seen_at = now(),
                updated_at = now()
            WHERE target_id = $1 AND status = 'active'
            RETURNING ${SAFE_TARGET_COLUMNS}
          `,
          [
            existingRow.target_id,
            command.platform,
            command.appId,
            command.appVersion,
          ],
        );
        resultRow = updatedResult.rows[0]!;
      } else {
        // The global write lock serializes this marker with registration and
        // DELETE. Do not infer event order from now(): waiting transactions
        // may have started before acquiring the advisory lock.
        await client.query(
          `
            UPDATE iam.driver_push_device_targets
            SET status = 'revoked',
                status_reason = 'token_rotated',
                revoked_at = COALESCE(revoked_at, now()),
                updated_at = now()
            WHERE driver_id = $1 AND device_id = $2 AND provider = $3
              AND token_sha256 <> $4
              AND (status = 'active' OR (status = 'revoked' AND status_reason = 'driver_unregistered'))
          `,
          [binding.driver_id, binding.device_id, command.provider, tokenSha256],
        );
        // Mark stale rows on revoked prior bindings that share only one slot
        // (driver_id or device_id) with this binding as `binding_superseded`
        // rather than globally `token_rotated`. This prevents an old round's
        // untouched or deleted row from acting as `current_target` or
        // `established_target` on a future roundtrip (e.g. A -> B -> A) while
        // still allowing a reversed-order first handoff on the other active slot.
        await client.query(
          `
            UPDATE iam.driver_push_device_targets AS t
            SET status = 'revoked',
                status_reason = 'binding_superseded',
                revoked_at = COALESCE(t.revoked_at, now()),
                updated_at = now()
            FROM iam.driver_device_bindings AS prior
            WHERE prior.binding_id = t.binding_id
              AND (prior.status <> 'active' OR prior.revoked_at IS NOT NULL)
              AND t.provider = $1
              AND t.token_sha256 <> $2
              AND (t.driver_id = $3 OR t.device_id = $4)
              AND NOT (t.driver_id = $3 AND t.device_id = $4)
              AND (
                t.status = 'active'
                OR (
                  t.status = 'revoked'
                  AND t.status_reason = 'driver_unregistered'
                )
              )
          `,
          [command.provider, tokenSha256, binding.driver_id, binding.device_id],
        );
        // A deleted target cannot regain its token after another driver/device
        // takes ownership, even if that later holder has also deleted it.
        await client.query(
          `
            UPDATE iam.driver_push_device_targets
            SET status_reason = 'token_rebound', updated_at = now()
            WHERE provider = $1 AND token_sha256 = $2
              AND (driver_id <> $3 OR device_id <> $4)
              AND status = 'revoked' AND status_reason = 'driver_unregistered'
          `,
          [command.provider, tokenSha256, binding.driver_id, binding.device_id],
        );
        await client.query(
          `
            UPDATE iam.driver_push_device_targets
            SET status = 'revoked',
                status_reason = 'token_rotated',
                revoked_at = now(),
                updated_at = now()
            WHERE binding_id = $1 AND status = 'active'
          `,
          [binding.binding_id],
        );

        await client.query(
          `
            UPDATE iam.driver_push_device_targets
            SET status = 'revoked',
                status_reason = 'token_rebound',
                revoked_at = now(),
                updated_at = now()
            WHERE provider = $1 AND token_sha256 = $2 AND status = 'active'
          `,
          [command.provider, tokenSha256],
        );

        const insertedResult = await client.query<SafeTargetRow>(
          `
            INSERT INTO iam.driver_push_device_targets (
              driver_id, binding_id, device_id, platform, provider,
              app_id, app_version, token, token_sha256, status,
              registered_at, last_seen_at
            ) VALUES (
              $1, $2, $3, $4, $5,
              $6, $7, $8, $9, 'active',
              now(), now()
            )
            RETURNING ${SAFE_TARGET_COLUMNS}
          `,
          [
            binding.driver_id,
            binding.binding_id,
            binding.device_id,
            command.platform,
            command.provider,
            command.appId,
            command.appVersion,
            command.token,
            tokenSha256,
          ],
        );
        resultRow = insertedResult.rows[0]!;
      }

      if (idempotencyKey) {
        await client.query(
          `
            INSERT INTO iam.driver_push_registration_requests (
              driver_id, binding_id, request_id, request_fingerprint,
              target_id, provider, token_sha256
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
          `,
          [
            binding.driver_id,
            binding.binding_id,
            idempotencyKey,
            requestFingerprint,
            resultRow.target_id,
            command.provider,
            tokenSha256,
          ],
        );
      }

      await client.query("COMMIT");
      return mapSafeTargetRow(resultRow);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (
        error instanceof DriverPushBindingRejectionError ||
        error instanceof DriverPushRegistrationConflictError
      ) {
        throw error;
      }
      throw toSafeOperationError(error);
    } finally {
      client.release();
    }
  }

  async revokeTargetForBinding(
    command: RevokeDriverPushTargetPersistenceCommand,
  ): Promise<RevokeDriverPushTargetResult> {
    this.assertEnabled();

    const reason = readNonBlankString(command.reason) ?? "driver_unregistered";
    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [WRITE_ADVISORY_LOCK_KEY],
      );

      const bindingResult = await client.query<BindingAuthorityRow>(
        `
          SELECT binding_id, driver_id, device_id, status, revoked_at
          FROM iam.driver_device_bindings
          WHERE binding_id = $1
          LIMIT 1
          FOR SHARE
        `,
        [command.bindingId],
      );
      const binding = bindingResult.rows[0];
      if (!binding) {
        throw new DriverPushBindingRejectionError("binding_not_found");
      }
      if (binding.driver_id !== command.driverId) {
        throw new DriverPushBindingRejectionError("cross_driver_binding");
      }

      const revokedResult = await client.query<RevokedTargetRow>(
        `
          UPDATE iam.driver_push_device_targets
          SET status = 'revoked',
              status_reason = $3,
              revoked_at = now(),
              updated_at = now()
          WHERE driver_id = $1 AND binding_id = $2 AND status = 'active'
          RETURNING target_id, binding_id, device_id, revoked_at
        `,
        [binding.driver_id, binding.binding_id, reason],
      );
      const revokedRow = revokedResult.rows[0];

      await client.query("COMMIT");
      return {
        bindingId: binding.binding_id,
        deviceId: binding.device_id,
        revoked: Boolean(revokedRow),
        revokedTargetId: revokedRow?.target_id ?? null,
        revokedAt: revokedRow ? toIso(revokedRow.revoked_at) : null,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (error instanceof DriverPushBindingRejectionError) {
        throw error;
      }
      throw toSafeOperationError(error);
    } finally {
      client.release();
    }
  }

  async listActiveTargetsForDriver(
    driverId: string,
  ): Promise<DriverPushTargetRegistrationRecord[]> {
    const normalizedDriverId = readNonBlankString(driverId);
    if (!normalizedDriverId) {
      return [];
    }
    this.assertEnabled();

    try {
      const result = await this.databaseService!.query<SafeTargetRow>(
        `
          SELECT
            t.target_id, t.driver_id, t.binding_id, t.device_id, t.platform,
            t.provider, t.app_id, t.app_version, t.token_sha256, t.status,
            t.status_reason, t.registered_at, t.last_seen_at, t.revoked_at,
            t.invalidated_at, t.updated_at
          FROM iam.driver_push_device_targets t
          JOIN iam.driver_device_bindings b
            ON b.binding_id = t.binding_id
           AND b.driver_id = t.driver_id
           AND b.device_id = t.device_id
          WHERE t.driver_id = $1
            AND t.status = 'active'
            AND t.revoked_at IS NULL
            AND t.invalidated_at IS NULL
            AND b.status = 'active'
            AND b.revoked_at IS NULL
          ORDER BY t.updated_at DESC, t.registered_at DESC, t.target_id DESC
        `,
        [normalizedDriverId],
      );
      return result.rows.map(mapSafeTargetRow);
    } catch (error) {
      throw toSafeOperationError(error);
    }
  }

  async resolveActiveTargets(
    driverId: string,
    signal?: AbortSignal,
  ): Promise<readonly DriverPushDeviceTarget[]> {
    signal?.throwIfAborted();
    const normalizedDriverId = readNonBlankString(driverId);
    if (!normalizedDriverId) {
      return [];
    }
    this.assertEnabled();

    try {
      const result = await awaitWithAbortSignal(
        this.databaseService!.query<DeliveryTargetRow>(
          `
            SELECT
              t.driver_id, t.binding_id, t.device_id, t.token, t.token_sha256,
              t.status, t.platform, b.status AS binding_status,
              b.revoked_at AS binding_revoked_at
            FROM iam.driver_push_device_targets t
            JOIN iam.driver_device_bindings b
              ON b.binding_id = t.binding_id
             AND b.driver_id = t.driver_id
             AND b.device_id = t.device_id
            WHERE t.driver_id = $1
              AND t.status = 'active'
              AND t.revoked_at IS NULL
              AND t.invalidated_at IS NULL
              AND b.status = 'active'
              AND b.revoked_at IS NULL
            ORDER BY t.updated_at DESC, t.registered_at DESC, t.target_id DESC
          `,
          [normalizedDriverId],
        ),
        signal,
      );
      signal?.throwIfAborted();
      return result.rows.map(mapDeliveryTargetRow);
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      throw toSafeOperationError(error);
    }
  }

  async findTargetForValidation(
    driverId: string,
    deviceId: string,
    bindingId: string,
    signal?: AbortSignal,
  ): Promise<DriverPushValidatedDeviceTarget | null> {
    signal?.throwIfAborted();
    const normalizedDriverId = readNonBlankString(driverId);
    const normalizedDeviceId = readNonBlankString(deviceId);
    const normalizedBindingId = readNonBlankString(bindingId);
    if (!normalizedDriverId || !normalizedDeviceId || !normalizedBindingId) {
      return null;
    }
    this.assertEnabled();

    try {
      const result = await awaitWithAbortSignal(
        this.databaseService!.query<DeliveryTargetRow>(
          `
            SELECT
              t.driver_id, t.binding_id, t.device_id, t.token, t.token_sha256,
              t.status, t.platform, b.status AS binding_status,
              b.revoked_at AS binding_revoked_at
            FROM iam.driver_push_device_targets t
            JOIN iam.driver_device_bindings b
              ON b.binding_id = t.binding_id
             AND b.driver_id = t.driver_id
             AND b.device_id = t.device_id
            WHERE t.driver_id = $1
              AND t.device_id = $2
              AND t.binding_id = $3
              AND t.status = 'active'
              AND t.revoked_at IS NULL
              AND t.invalidated_at IS NULL
              AND b.status = 'active'
              AND b.revoked_at IS NULL
            LIMIT 1
          `,
          [normalizedDriverId, normalizedDeviceId, normalizedBindingId],
        ),
        signal,
      );
      signal?.throwIfAborted();
      const row = result.rows[0];
      return row ? mapDeliveryTargetRow(row) : null;
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      throw toSafeOperationError(error);
    }
  }

  async invalidateTarget(
    event: DriverPushDeviceInvalidationEvent,
  ): Promise<void> {
    const driverId = readNonBlankString(event?.driverId);
    const bindingId = readNonBlankString(event?.bindingId);
    const deviceId = readNonBlankString(event?.deviceId);
    const tokenSha256 =
      typeof event?.tokenSha256 === "string"
        ? event.tokenSha256.trim().toLowerCase()
        : "";
    if (
      !driverId ||
      !bindingId ||
      !deviceId ||
      !SHA256_HEX_PATTERN.test(tokenSha256)
    ) {
      return;
    }
    this.assertEnabled();

    const statusReason = `provider_invalid:${sanitizeErrorCode(event.errorCode)}`;
    const client = await this.databaseService!.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [WRITE_ADVISORY_LOCK_KEY],
      );
      // Verify the invalidation event matches an existing target row for the
      // same (driver_id, binding_id, device_id, provider, token_sha256) before
      // persisting. If the origin row was interleaved with DELETE or a
      // same-token rebind, mark both the origin row and any currently active
      // row holding that exact token as invalidated so it cannot be re-enabled
      // or delivered again, without touching distinct tokens or letting an
      // unmatched event invalidate another binding.
      await client.query(
        `
          UPDATE iam.driver_push_device_targets AS target
          SET status = 'invalidated',
              status_reason = $5,
              invalidated_at = now(),
              updated_at = now()
          WHERE target.token_sha256 = $4
            AND target.status <> 'invalidated'
            AND target.invalidated_at IS NULL
            AND (
              (
                target.driver_id = $1
                AND target.binding_id = $2
                AND target.device_id = $3
              )
              OR target.status = 'active'
            )
            AND EXISTS (
              SELECT 1
              FROM iam.driver_push_device_targets AS origin
              WHERE origin.driver_id = $1
                AND origin.binding_id = $2
                AND origin.device_id = $3
                AND origin.provider = target.provider
                AND origin.token_sha256 = $4
            )
        `,
        [driverId, bindingId, deviceId, tokenSha256, statusReason],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw toSafeOperationError(error);
    } finally {
      client.release();
    }
  }
}
