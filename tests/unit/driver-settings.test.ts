import { describe, expect, it } from "vitest";

import { AuditNotificationService } from "../../apps/api/src/modules/audit-notification/audit-notification.service";
import { DriverSettingsRepository } from "../../apps/api/src/modules/driver-settings/driver-settings.repository";
import { DriverSettingsService } from "../../apps/api/src/modules/driver-settings/driver-settings.service";

function createService() {
  const auditService = new AuditNotificationService();
  const repository = new DriverSettingsRepository();
  const service = new DriverSettingsService(auditService, repository);

  return { auditService, repository, service };
}

describe("driver settings service", () => {
  it("returns default settings with zh-TW language for a new driver with no persisted row", () => {
    const { service } = createService();

    const settings = service.getSettings("driver-new-001");

    expect(settings.driverId).toBe("driver-new-001");
    expect(settings.language).toBe("zh-TW");
    expect(settings.notificationsEnabled).toBe(true);
    expect(settings.autoAcceptEnabled).toBe(false);
    expect(settings.maxAcceptRadius).toBeNull();
    expect(settings.preferredAreas).toEqual([]);
    expect(service.listAll()).toEqual([]);
  });

  it("preserves an explicitly saved en preference across reads, partial updates, and reload while unpersisted drivers default to zh-TW", async () => {
    const persistedRows = new Map<
      string,
      { updatedAt: string; record: string }
    >();
    const fakeDb = {
      isEnabled: () => true,
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes("INSERT INTO ops.phase1_driver_settings")) {
          const [driverId, updatedAt, record] = params as [
            string,
            string,
            string,
          ];
          persistedRows.set(driverId, { updatedAt, record });
          return { rows: [] };
        }
        if (sql.includes("FROM ops.phase1_driver_settings")) {
          const rows = [...persistedRows.values()]
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .map((row) => ({ record: row.record }));
          return { rows };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    };

    const repository = new DriverSettingsRepository(fakeDb as never);
    const service = new DriverSettingsService(
      new AuditNotificationService(),
      repository,
    );
    await service.onModuleInit();

    expect(service.getSettings("driver-en-001").language).toBe("zh-TW");

    const saved = await service.updateSettings("driver-en-001", {
      language: "en",
    });
    expect(saved.language).toBe("en");
    expect(service.getSettings("driver-en-001").language).toBe("en");

    const partiallyUpdated = await service.updateSettings("driver-en-001", {
      maxAcceptRadius: 12,
    });
    expect(partiallyUpdated.language).toBe("en");
    expect(partiallyUpdated.maxAcceptRadius).toBe(12);

    const reloaded = new DriverSettingsService(
      new AuditNotificationService(),
      repository,
    );
    await reloaded.onModuleInit();

    expect(reloaded.getSettings("driver-en-001")).toMatchObject({
      driverId: "driver-en-001",
      language: "en",
      maxAcceptRadius: 12,
    });
    expect(reloaded.getSettings("driver-unpersisted-002").language).toBe(
      "zh-TW",
    );
  });

  it("updates driver settings", async () => {
    const { auditService, service } = createService();

    const updated = await service.updateSettings("driver-001", {
      language: "zh-TW",
      notificationsEnabled: false,
      autoAcceptEnabled: true,
      maxAcceptRadius: 15,
      preferredAreas: ["downtown", "airport"],
    });

    expect(updated.language).toBe("zh-TW");
    expect(updated.notificationsEnabled).toBe(false);
    expect(updated.autoAcceptEnabled).toBe(true);
    expect(updated.maxAcceptRadius).toBe(15);
    expect(updated.preferredAreas).toEqual(["downtown", "airport"]);
    expect(updated.updatedAt).toBeDefined();

    expect(auditService.listAuditLogs()[0]?.actionName).toBe(
      "update_driver_settings",
    );
  });

  it("persists updated settings across calls", async () => {
    const { service } = createService();

    await service.updateSettings("driver-002", {
      language: "ja",
      maxAcceptRadius: 20,
    });

    const retrieved = service.getSettings("driver-002");
    expect(retrieved.language).toBe("ja");
    expect(retrieved.maxAcceptRadius).toBe(20);
  });

  it("lists all driver settings", async () => {
    const { service } = createService();

    await service.updateSettings("driver-a", { language: "en" });
    await service.updateSettings("driver-b", { language: "ko" });

    const all = service.listAll();
    expect(all.length).toBeGreaterThanOrEqual(2);
  });

  it("partially updates only provided fields", async () => {
    const { service } = createService();

    await service.updateSettings("driver-partial", {
      language: "fr",
      notificationsEnabled: true,
      autoAcceptEnabled: false,
    });

    await service.updateSettings("driver-partial", {
      language: "de",
    });

    const settings = service.getSettings("driver-partial");
    expect(settings.language).toBe("de");
    // Other fields should remain unchanged
    expect(settings.notificationsEnabled).toBe(true);
    expect(settings.autoAcceptEnabled).toBe(false);
  });
});
