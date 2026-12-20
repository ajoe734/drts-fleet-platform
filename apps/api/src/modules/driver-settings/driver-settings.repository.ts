import { Injectable, Logger, Optional } from "@nestjs/common";

import type {
  DriverSettings,
  UpdateDriverSettingsCommand,
} from "@drts/contracts";

import { DatabaseService } from "../../common/db";

type JsonRecordRow = {
  record: unknown;
};

@Injectable()
export class DriverSettingsRepository {
  private readonly logger = new Logger(DriverSettingsRepository.name);

  constructor(@Optional() private readonly databaseService?: DatabaseService) {}

  isEnabled() {
    return this.databaseService?.isEnabled() ?? false;
  }

  async loadAll(): Promise<DriverSettings[]> {
    if (!this.isEnabled()) {
      return [];
    }

    const result = await this.databaseService!.query<JsonRecordRow>(
      `
        SELECT record
        FROM ops.phase1_driver_settings
        ORDER BY updated_at DESC
      `,
    );

    return result.rows.map((row) =>
      this.parseRecord<DriverSettings>(
        row.record,
        "ops.phase1_driver_settings",
      ),
    );
  }

  async readForDispatch(
    driverIds: string[],
    tx?: Pick<DatabaseService, "query">,
  ) {
    if (!driverIds.length) return [];
    const result = await (tx ?? this.databaseService!).query<
      JsonRecordRow & { driver_id: string }
    >(
      `SELECT driver_id, record FROM ops.phase1_driver_settings
       WHERE driver_id = ANY($1::text[]) ${tx ? "FOR SHARE" : ""}`,
      [driverIds],
    );
    return result.rows.map((row) => {
      const settings = this.parseRecord<DriverSettings>(
        row.record,
        "ops.phase1_driver_settings",
      );
      if (settings.driverId !== row.driver_id)
        throw new Error("Driver settings owner mismatch");
      return settings;
    });
  }

  async upsert(settings: DriverSettings, patch?: UpdateDriverSettingsCommand) {
    if (!this.isEnabled()) {
      return;
    }

    // A stale worker saving e.g. language must never restore revoked consent.
    // Merge only explicitly patched columns from the JSON snapshot on conflict.
    const fields: (keyof UpdateDriverSettingsCommand)[] = [
      "language",
      "notificationsEnabled",
      "autoAcceptEnabled",
      "maxAcceptRadius",
      "preferredAreas",
      "autoAcceptByPlatform",
    ];
    const omitted = fields
      .filter((key) => patch && patch[key] === undefined)
      .map((key) => ` - '${key}'`)
      .join("");
    const result = await this.databaseService!.query<JsonRecordRow>(
      `
        INSERT INTO ops.phase1_driver_settings (
          driver_id, updated_at, record
        ) VALUES ($1, $2, $3::jsonb)
        ON CONFLICT (driver_id) DO UPDATE SET
          updated_at = EXCLUDED.updated_at,
          record = ops.phase1_driver_settings.record || (EXCLUDED.record${omitted})
        RETURNING record
      `,
      [settings.driverId, settings.updatedAt, JSON.stringify(settings)],
    );
    return result.rows[0]
      ? this.parseRecord<DriverSettings>(
          result.rows[0].record,
          "ops.phase1_driver_settings",
        )
      : settings;
  }

  reportPersistenceFailure(error: unknown, context: string) {
    const detail = error instanceof Error ? error.message : String(error);
    this.logger.warn(
      `Driver settings persistence skipped during ${context}: ${detail}`,
    );
  }

  private parseRecord<T>(record: unknown, source: string): T {
    const parsed = typeof record === "string" ? JSON.parse(record) : record;
    if (!parsed || typeof parsed !== "object") {
      throw new Error(`Invalid persisted record loaded from ${source}`);
    }
    return parsed as T;
  }
}
