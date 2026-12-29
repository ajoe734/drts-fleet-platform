import { Injectable, Logger, Optional } from "@nestjs/common";

import type {
  DriverProfileRecord,
  UpdateDriverProfileCommand,
} from "@drts/contracts";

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

  async upsert(
    profile: DriverProfileRecord,
    patch?: UpdateDriverProfileCommand,
  ) {
    if (!this.isEnabled()) {
      return;
    }

    // Merge the normalized PATCH fields with the current row under its SQL
    // write lock, including when a different API replica has saved first.
    const fields: (keyof UpdateDriverProfileCommand)[] = [
      "name",
      "driverSurname",
      "phone",
      "email",
      "photoUrl",
      "emergencyContact",
      "bankAccount",
    ];
    const omitted = fields
      .filter((key) => patch && patch[key] === undefined)
      .map((key) => ` - '${key}'`)
      .join("");
    const record = patch
      ? `ops.phase1_driver_profiles.record || (EXCLUDED.record - 'deviceBindings'${omitted})`
      : "EXCLUDED.record";
    const result = await this.databaseService!.query<JsonRecordRow>(
      `
        INSERT INTO ops.phase1_driver_profiles (
          driver_id, updated_at, record
        ) VALUES ($1, $2, $3::jsonb)
        ON CONFLICT (driver_id) DO UPDATE SET
          updated_at = EXCLUDED.updated_at,
          record = ${record}
        RETURNING record
      `,
      [profile.driverId, profile.updatedAt, JSON.stringify(profile)],
    );
    return result?.rows[0]
      ? this.parseRecord<DriverProfileRecord>(
          result.rows[0].record,
          "ops.phase1_driver_profiles",
        )
      : profile;
  }

  async findByDriverId(driverId: string): Promise<DriverProfileRecord | null> {
    if (!this.isEnabled())
      throw new Error("Profile lookup requires a database.");
    const result = await this.databaseService!.query<JsonRecordRow>(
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
