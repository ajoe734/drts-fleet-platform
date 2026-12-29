import { Injectable, Logger, Optional } from "@nestjs/common";
import type { PoolClient } from "pg";

import type {
  DriverProfileEmergencyContact,
  DriverProfileRecord,
  UpdateDriverProfileCommand,
} from "@drts/contracts";

export type DriverProfileUpdatePatch = Omit<
  UpdateDriverProfileCommand,
  "emergencyContact"
> & {
  emergencyContact?: Partial<DriverProfileEmergencyContact> | null;
};

export type DriverProfileUpsertPatch =
  | DriverProfileUpdatePatch
  | { deviceBindingsOnly: true };

export type DriverProfileQueryExecutor = {
  query<T extends { [key: string]: unknown }>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: T[] }>;
};

export type DriverProfileUpsertResult = {
  previous: DriverProfileRecord | null;
  record: DriverProfileRecord;
};

import { DatabaseService } from "../../common/db";

type JsonRecordRow = {
  record: unknown;
};

@Injectable()
export class DriverProfileRepository {
  private readonly logger = new Logger(DriverProfileRepository.name);

  constructor(@Optional() private readonly databaseService?: DatabaseService) {}

  isEnabled() {
    return this.databaseService?.isEnabled() ?? false;
  }

  getActiveTransactionToken(): object | undefined {
    return this.databaseService?.getActiveTransactionClient?.();
  }

  hasActiveTransaction() {
    return Boolean(this.getActiveTransactionToken());
  }

  async loadAll(): Promise<DriverProfileRecord[]> {
    if (!this.isEnabled()) {
      return [];
    }

    const result = await this.databaseService!.query<JsonRecordRow>(
      `
        SELECT record
        FROM ops.phase1_driver_profiles
        ORDER BY updated_at DESC
      `,
    );

    return result.rows.map((row) =>
      this.parseRecord<DriverProfileRecord>(
        row.record,
        "ops.phase1_driver_profiles",
      ),
    );
  }

  async create(
    profile: DriverProfileRecord,
  ): Promise<DriverProfileRecord | null> {
    if (!this.isEnabled()) {
      return null;
    }

    const runCreate = async (executor: Pick<DatabaseService, "query">) => {
      const result = await executor.query<JsonRecordRow>(
        `
          INSERT INTO ops.phase1_driver_profiles (
            driver_id, updated_at, record
          ) VALUES ($1, $2, $3::jsonb)
          ON CONFLICT (driver_id) DO NOTHING
          RETURNING record
        `,
        [profile.driverId, profile.updatedAt, JSON.stringify(profile)],
      );
      if (result?.rowCount === 0) {
        return null;
      }
      return result?.rows[0]
        ? this.parseRecord<DriverProfileRecord>(
            result.rows[0].record,
            "ops.phase1_driver_profiles",
          )
        : profile;
    };

    if (typeof this.databaseService?.withTransaction === "function") {
      return this.databaseService.withTransaction(async (client) => {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [`ops.phase1_driver_profiles:${profile.driverId}`],
        );
        return runCreate(client);
      });
    }

    return runCreate(this.databaseService!);
  }

  async upsert(
    profile: DriverProfileRecord,
    patch?: DriverProfileUpsertPatch,
  ) {
    if (patch && "deviceBindingsOnly" in patch && patch.deviceBindingsOnly) {
      return this.upsertDeviceBindings(profile);
    }
    const saved = await this.upsertWithPrevious(profile, patch);
    return saved?.record;
  }

  private async upsertDeviceBindings(
    profile: DriverProfileRecord,
  ): Promise<DriverProfileRecord | undefined> {
    if (!this.isEnabled()) {
      return undefined;
    }

    // Device-binding writes must run as a single atomic SQL statement without
    // opening a nested SAVEPOINT/withTransaction or querying a prior snapshot,
    // so queued device writes cannot leak savepoints onto pooled connections.
    const sql = `
        INSERT INTO ops.phase1_driver_profiles (
          driver_id, updated_at, record
        ) VALUES ($1, $2, $3::jsonb)
        ON CONFLICT (driver_id) DO UPDATE SET
          updated_at = EXCLUDED.updated_at,
          record = ops.phase1_driver_profiles.record || jsonb_build_object('deviceBindings', EXCLUDED.record->'deviceBindings', 'updatedAt', EXCLUDED.record->'updatedAt')
        RETURNING record
      `;
    const result = await this.databaseService!.query<JsonRecordRow>(sql, [
      profile.driverId,
      profile.updatedAt,
      JSON.stringify(profile),
    ]);
    return result?.rows[0]
      ? this.parseRecord<DriverProfileRecord>(
          result.rows[0].record,
          "ops.phase1_driver_profiles",
        )
      : profile;
  }

  async upsertWithPrevious(
    profile: DriverProfileRecord,
    patch?: DriverProfileUpsertPatch,
  ): Promise<DriverProfileUpsertResult | undefined> {
    if (!this.isEnabled()) {
      return undefined;
    }

    if (patch && "deviceBindingsOnly" in patch && patch.deviceBindingsOnly) {
      const record = await this.upsertDeviceBindings(profile);
      return record ? { previous: null, record } : undefined;
    }

    let updatedAtSql = "EXCLUDED.updated_at";
    let recordSql = "EXCLUDED.record";

    if (patch) {
      const profilePatch = patch as DriverProfileUpdatePatch;
      // Merge the normalized PATCH fields with the current row under its SQL
      // write lock, including when a different API replica has saved first.
      const ecPatch = profilePatch.emergencyContact;
      const isPartialEmergencyContact =
        ecPatch !== undefined &&
        ecPatch !== null &&
        typeof ecPatch === "object" &&
        (ecPatch.name === undefined ||
          ecPatch.phone === undefined ||
          ecPatch.relationship === undefined);

      if (isPartialEmergencyContact) {
        const topLevelFields: (keyof Omit<
          DriverProfileUpdatePatch,
          "emergencyContact"
        >)[] = [
          "name",
          "driverSurname",
          "phone",
          "email",
          "photoUrl",
          "bankAccount",
        ];
        const omittedTopLevel = topLevelFields
          .filter((key) => profilePatch[key] === undefined)
          .map((key) => ` - '${key}'`)
          .join("");
        const omittedEc = (["name", "phone", "relationship"] as const)
          .filter((key) => ecPatch[key] === undefined)
          .map((key) => ` - '${key}'`)
          .join("");
        const topMerge = `ops.phase1_driver_profiles.record || (EXCLUDED.record - 'deviceBindings' - 'emergencyContact'${omittedTopLevel})`;
        const mergedEc = `(ops.phase1_driver_profiles.record->'emergencyContact') || ((EXCLUDED.record->'emergencyContact')${omittedEc})`;

        if (ecPatch.name === undefined || ecPatch.phone === undefined) {
          updatedAtSql = `CASE WHEN jsonb_typeof(ops.phase1_driver_profiles.record->'emergencyContact') = 'object' THEN EXCLUDED.updated_at ELSE ops.phase1_driver_profiles.updated_at END`;
          recordSql = `CASE WHEN jsonb_typeof(ops.phase1_driver_profiles.record->'emergencyContact') = 'object' THEN (${topMerge}) || jsonb_build_object('emergencyContact', ${mergedEc}) ELSE ops.phase1_driver_profiles.record END`;
        } else {
          const clearedFallbackEc =
            ecPatch.relationship === undefined
              ? `((EXCLUDED.record->'emergencyContact') || '{"relationship":null}'::jsonb)`
              : `EXCLUDED.record->'emergencyContact'`;
          recordSql = `(${topMerge}) || jsonb_build_object('emergencyContact', CASE WHEN jsonb_typeof(ops.phase1_driver_profiles.record->'emergencyContact') = 'object' THEN ${mergedEc} ELSE ${clearedFallbackEc} END)`;
        }
      } else {
        const fields: (keyof DriverProfileUpdatePatch)[] = [
          "name",
          "driverSurname",
          "phone",
          "email",
          "photoUrl",
          "emergencyContact",
          "bankAccount",
        ];
        const omitted = fields
          .filter((key) => profilePatch[key] === undefined)
          .map((key) => ` - '${key}'`)
          .join("");
        recordSql = `ops.phase1_driver_profiles.record || (EXCLUDED.record - 'deviceBindings'${omitted})`;
      }
    }

    const sql = `
        INSERT INTO ops.phase1_driver_profiles (
          driver_id, updated_at, record
        ) VALUES ($1, $2, $3::jsonb)
        ON CONFLICT (driver_id) DO UPDATE SET
          updated_at = ${updatedAtSql},
          record = ${recordSql}
        RETURNING record
      `;
    const params = [
      profile.driverId,
      profile.updatedAt,
      JSON.stringify(profile),
    ];

    if (typeof this.databaseService?.withTransaction === "function") {
      return this.databaseService.withTransaction(async (client) => {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [`ops.phase1_driver_profiles:${profile.driverId}`],
        );
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const prevResult = await client.query<JsonRecordRow>(
            "SELECT record FROM ops.phase1_driver_profiles WHERE driver_id = $1 FOR UPDATE",
            [profile.driverId],
          );
          if (prevResult.rows[0]) {
            const previous = this.parseRecord<DriverProfileRecord>(
              prevResult.rows[0].record,
              "ops.phase1_driver_profiles",
            );
            const result = await client.query<JsonRecordRow>(sql, params);
            const record = result?.rows[0]
              ? this.parseRecord<DriverProfileRecord>(
                  result.rows[0].record,
                  "ops.phase1_driver_profiles",
                )
              : profile;
            return { previous, record };
          }
          const insertResult = await client.query<JsonRecordRow>(
            `
              INSERT INTO ops.phase1_driver_profiles (
                driver_id, updated_at, record
              ) VALUES ($1, $2, $3::jsonb)
              ON CONFLICT (driver_id) DO NOTHING
              RETURNING record
            `,
            params,
          );
          if (insertResult?.rows[0]) {
            const record = this.parseRecord<DriverProfileRecord>(
              insertResult.rows[0].record,
              "ops.phase1_driver_profiles",
            );
            return { previous: null, record };
          }
          if (insertResult?.rowCount !== 0) {
            return { previous: null, record: profile };
          }
        }
        throw new Error(
          `Failed to lock or insert ops.phase1_driver_profiles for driver ${profile.driverId}`,
        );
      });
    }

    const result = await this.databaseService!.query<JsonRecordRow>(
      sql,
      params,
    );
    const record = result?.rows[0]
      ? this.parseRecord<DriverProfileRecord>(
          result.rows[0].record,
          "ops.phase1_driver_profiles",
        )
      : profile;
    return { previous: null, record };
  }

  async findByDriverId(
    driverId: string,
    executor?:
      | PoolClient
      | Pick<DatabaseService, "query">
      | DriverProfileQueryExecutor,
  ): Promise<DriverProfileRecord | null> {
    if (!this.isEnabled())
      throw new Error("Profile lookup requires a database.");
    const runner = executor ?? this.databaseService!;
    const result = await runner.query<JsonRecordRow>(
      "SELECT record FROM ops.phase1_driver_profiles WHERE driver_id = $1",
      [driverId],
    );
    return result.rows[0]
      ? this.parseRecord<DriverProfileRecord>(
          result.rows[0].record,
          "ops.phase1_driver_profiles",
        )
      : null;
  }

  reportPersistenceFailure(error: unknown, context: string) {
    const detail = error instanceof Error ? error.message : String(error);
    this.logger.warn(
      `Driver profile persistence skipped during ${context}: ${detail}`,
    );
  }

  private parseRecord<T>(record: unknown, source: string): T {
    if (!record || typeof record !== "object") {
      throw new Error(`Invalid persisted record loaded from ${source}`);
    }

    return record as T;
  }
}
