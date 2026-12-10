import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AdapterType,
  CredentialStatus,
  Environment,
  FinanceAuthorityMode,
  RolloutStatus,
  type PlatformAdapter,
} from "@drts/contracts";

// External mail/SMS notification delivery boundary (only used by password-reset
// delivery, never invoked by adapter registry init/list/get/update/register).
vi.mock(
  "../../src/modules/notification-delivery/notification-delivery.factory",
  () => ({
    createNotificationDeliveryServiceFromEnv: vi.fn(() => null),
  }),
);

import { ApiRequestError } from "../../src/common/api-envelope";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { PlatformAdminController } from "../../src/modules/platform-admin/platform-admin.controller";
import type {
  PersistPlatformAdminChanges,
  PlatformAdminRepository,
} from "../../src/modules/platform-admin/platform-admin.repository";
import { PlatformAdminService } from "../../src/modules/platform-admin/platform-admin.service";

const ENV_KEYS = [
  "DRTS_ENV",
  "APP_ENV",
  "NODE_ENV",
  "CI",
  "CONTROLLED_DOWNLOAD_SIGNING_SECRET",
  "PLATFORM_ADMIN_DEMO_ADAPTER_SEED_ENABLED",
] as const;

const TEST_CONTROLLED_DOWNLOAD_SIGNING_SECRET =
  "unit-test-controlled-download-signing-secret-v1";

const originalEnv: Record<(typeof ENV_KEYS)[number], string | undefined> = {
  DRTS_ENV: process.env.DRTS_ENV,
  APP_ENV: process.env.APP_ENV,
  NODE_ENV: process.env.NODE_ENV,
  CI: process.env.CI,
  CONTROLLED_DOWNLOAD_SIGNING_SECRET:
    process.env.CONTROLLED_DOWNLOAD_SIGNING_SECRET,
  PLATFORM_ADMIN_DEMO_ADAPTER_SEED_ENABLED:
    process.env.PLATFORM_ADMIN_DEMO_ADAPTER_SEED_ENABLED,
};

function setEnv(
  overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
) {
  const effective: Partial<
    Record<(typeof ENV_KEYS)[number], string | undefined>
  > = {
    CONTROLLED_DOWNLOAD_SIGNING_SECRET: TEST_CONTROLLED_DOWNLOAD_SIGNING_SECRET,
    ...overrides,
  };
  for (const key of ENV_KEYS) {
    if (key in effective) {
      const value = effective[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

function buildRealPartnerAdapter(
  overrides: Partial<PlatformAdapter> = {},
): PlatformAdapter {
  return {
    id: "taiwan-dispatch-partner-01",
    platformCode: "TWDISP" as PlatformAdapter["platformCode"],
    name: "Taiwan Dispatch Partner",
    description: "Actual registered partner adapter.",
    version: "1.0.0",
    environment: Environment.PRODUCTION,
    rolloutStage: Environment.PRODUCTION,
    adapterType: AdapterType.EXTERNAL_REST,
    isForwarded: true,
    config: { isEnabled: true },
    rolloutStatus: RolloutStatus.IN_PROGRESS,
    credentialStatus: CredentialStatus.VALID,
    webhookStatus: {
      url: "https://dispatch.partner.example.tw/webhooks/drts",
      isEnabled: true,
      lastEventTimestamp: null,
      lastStatus: "UNKNOWN",
    },
    healthStatus: {
      lastCheckTimestamp: null,
      status: "HEALTHY",
      message: null,
    },
    policies: {
      serviceBuckets: ["standard"],
      maxCandidates: 3,
      acceptTimeoutSeconds: 30,
      manualFallbackThresholdSeconds: 90,
      financeAuthorityMode: FinanceAuthorityMode.EXTERNAL,
    },
    featureFlags: {
      driverSafeActions: true,
      proofRequired: false,
      manualFallback: true,
    },
    supportedActions: [
      { name: "accept", description: "Accept forwarded order." },
    ],
    revision: 1,
    credentialExpiry: {
      reference: "kms://projects/drts/locations/tw/keyRings/twdisp-v1",
      expiresAt: "2027-06-01T00:00:00.000Z",
    },
    lastMutationAudit: null,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
    ...overrides,
  };
}

function buildLegacyCityRideSeedRow(
  overrides: Partial<PlatformAdapter> = {},
): PlatformAdapter {
  return {
    id: "cityride-forwarder",
    platformCode: "CITY" as PlatformAdapter["platformCode"],
    name: "CityRide Forwarded Orders",
    description:
      "External forwarded-order source with platform-owned fare authority.",
    version: "1.0.0",
    environment: Environment.PRODUCTION,
    rolloutStage: Environment.PRODUCTION,
    adapterType: AdapterType.EXTERNAL_COMBINED,
    isForwarded: true,
    config: { isEnabled: true },
    rolloutStatus: RolloutStatus.COMPLETED,
    credentialStatus: CredentialStatus.VALID,
    webhookStatus: {
      url: "https://cityride.example.com/webhooks/drts",
      isEnabled: true,
      lastEventTimestamp: "2026-09-10T07:45:00.000Z",
      lastStatus: "SUCCESS",
      lastStatusCode: "200",
    },
    healthStatus: {
      lastCheckTimestamp: "2026-09-10T08:00:00.000Z",
      status: "HEALTHY",
      message: null,
    },
    policies: {
      serviceBuckets: ["standard", "accessible"],
      maxCandidates: 3,
      acceptTimeoutSeconds: 25,
      manualFallbackThresholdSeconds: 90,
      financeAuthorityMode: FinanceAuthorityMode.EXTERNAL,
    },
    featureFlags: {
      driverSafeActions: true,
      proofRequired: true,
      manualFallback: true,
    },
    supportedActions: [
      { name: "accept", description: "Forward acceptance to CityRide." },
    ],
    revision: 1,
    credentialExpiry: {
      reference: "cityride-oauth-client-2026-09",
      expiresAt: "2026-09-17T00:00:00.000Z",
    },
    lastMutationAudit: null,
    createdAt: "2026-05-08T00:00:00.000Z",
    updatedAt: "2026-05-08T00:00:00.000Z",
    ...overrides,
  };
}

function createInMemoryAdapterRepository(
  initialAdapters: readonly PlatformAdapter[] = [],
) {
  const store = new Map<string, PlatformAdapter>(
    initialAdapters.map((adapter) => [
      adapter.id,
      JSON.parse(JSON.stringify(adapter)) as PlatformAdapter,
    ]),
  );

  const repository = {
    isEnabled: () => true,
    loadState: vi.fn(async () => ({
      platformTenants: [],
      publicInfoVersions: [],
      placardVersions: [],
      platformAdapters: Array.from(store.values()).map(
        (adapter) => JSON.parse(JSON.stringify(adapter)) as PlatformAdapter,
      ),
    })),
    persistChanges: vi.fn(async (changes: PersistPlatformAdminChanges) => {
      for (const adapter of changes.platformAdapters ?? []) {
        store.set(
          adapter.id,
          JSON.parse(JSON.stringify(adapter)) as PlatformAdapter,
        );
      }
    }),
    registerAdapter: vi.fn(async (adapter: PlatformAdapter) => {
      store.set(
        adapter.id,
        JSON.parse(JSON.stringify(adapter)) as PlatformAdapter,
      );
    }),
    mutateAdapterWithAudit: vi.fn(
      async (
        adapterId: string,
        _expectedRevision: number,
        updatedRecord: PlatformAdapter,
      ) => {
        store.set(
          adapterId,
          JSON.parse(JSON.stringify(updatedRecord)) as PlatformAdapter,
        );
      },
    ),
    reportPersistenceFailure: vi.fn(),
  };

  return {
    store,
    repository: repository as unknown as PlatformAdminRepository,
    spies: repository,
  };
}

describe("PLATFORM-ADMIN-FICTIONAL-ADAPTER-SEED-20261209 adapter seed gating", () => {
  it("does not seed or persist fictional adapters on strict production startup", async () => {
    setEnv({
      DRTS_ENV: "production",
      NODE_ENV: "production",
      PLATFORM_ADMIN_DEMO_ADAPTER_SEED_ENABLED: undefined,
    });

    const { store, repository, spies } = createInMemoryAdapterRepository();
    const service = new PlatformAdminService(
      new AuditNotificationService(),
      repository,
    );
    const controller = new PlatformAdminController(service);

    await service.onModuleInit();

    expect(spies.reportPersistenceFailure).not.toHaveBeenCalled();
    expect(service.listPlatformAdapters()).toEqual([]);
    expect(service.getPlatformAdapter("cityride-forwarder")).toBeUndefined();
    expect(() => controller.getPlatformAdapter("cityride-forwarder")).toThrow(
      ApiRequestError,
    );
    expect(() =>
      service.getPlatformAdapterCredentialExpiryWarning("cityride-forwarder"),
    ).toThrow(ApiRequestError);
    expect(store.size).toBe(0);
    expect(spies.persistChanges).not.toHaveBeenCalledWith(
      expect.objectContaining({ platformAdapters: expect.anything() }),
    );
  });

  it("fails closed in staging and production even when PLATFORM_ADMIN_DEMO_ADAPTER_SEED_ENABLED=true", async () => {
    for (const envName of ["staging", "production"] as const) {
      setEnv({
        DRTS_ENV: envName,
        NODE_ENV: "production",
        PLATFORM_ADMIN_DEMO_ADAPTER_SEED_ENABLED: "true",
      });

      const { store, repository, spies } = createInMemoryAdapterRepository();
      const service = new PlatformAdminService(
        new AuditNotificationService(),
        repository,
      );
      await service.onModuleInit();

      expect(spies.reportPersistenceFailure).not.toHaveBeenCalled();
      expect(service.listPlatformAdapters()).toEqual([]);
      expect(store.size).toBe(0);
      expect(spies.persistChanges).not.toHaveBeenCalledWith(
        expect.objectContaining({ platformAdapters: expect.anything() }),
      );
    }
  });

  it("treats NODE_ENV=production without DRTS_ENV as strict and seeds no fictional adapters", async () => {
    setEnv({
      DRTS_ENV: undefined,
      APP_ENV: undefined,
      NODE_ENV: "production",
      PLATFORM_ADMIN_DEMO_ADAPTER_SEED_ENABLED: undefined,
    });

    const { store, repository, spies } = createInMemoryAdapterRepository();
    const service = new PlatformAdminService(
      new AuditNotificationService(),
      repository,
    );
    await service.onModuleInit();

    expect(spies.reportPersistenceFailure).not.toHaveBeenCalled();
    expect(service.listPlatformAdapters()).toEqual([]);
    expect(store.size).toBe(0);
  });

  it("does not seed fictional adapters on non-demo dev startup and only exposes actually registered adapters", async () => {
    // Matches deploy-dev.yml shared-dev runtime shape: NODE_ENV=production + DRTS_ENV=development
    setEnv({
      DRTS_ENV: "development",
      NODE_ENV: "production",
      PLATFORM_ADMIN_DEMO_ADAPTER_SEED_ENABLED: undefined,
    });

    const { store, repository, spies } = createInMemoryAdapterRepository();
    const service = new PlatformAdminService(
      new AuditNotificationService(),
      repository,
    );
    await service.onModuleInit();

    expect(spies.reportPersistenceFailure).not.toHaveBeenCalled();
    expect(service.listPlatformAdapters()).toEqual([]);
    expect(store.size).toBe(0);
    expect(spies.persistChanges).not.toHaveBeenCalledWith(
      expect.objectContaining({ platformAdapters: expect.anything() }),
    );

    const realAdapter = buildRealPartnerAdapter();
    await service.registerPlatformAdapter(
      realAdapter,
      "req-register-real",
      "platform-admin-001",
    );

    expect(service.listPlatformAdapters().map((a) => a.id)).toEqual([
      realAdapter.id,
    ]);
    expect(store.has("cityride-forwarder")).toBe(false);
    expect(store.has(realAdapter.id)).toBe(true);

    const reloaded = new PlatformAdminService(
      new AuditNotificationService(),
      repository,
    );
    await reloaded.onModuleInit();

    expect(reloaded.listPlatformAdapters().map((a) => a.id)).toEqual([
      realAdapter.id,
    ]);
    expect(reloaded.getPlatformAdapter("cityride-forwarder")).toBeUndefined();
  });

  it("recognizes and hides pre-existing fictional CityRide seed rows in existing dev and strict DBs without requiring a migration", async () => {
    const legacyCityRide = buildLegacyCityRideSeedRow();
    const legacyCityRideCloneByUrl = buildLegacyCityRideSeedRow({
      id: "legacy-cityride-copy",
      name: "Copied CityRide Seed",
    });
    const realAdapter = buildRealPartnerAdapter();

    for (const envConfig of [
      {
        DRTS_ENV: "development",
        NODE_ENV: "production",
        PLATFORM_ADMIN_DEMO_ADAPTER_SEED_ENABLED: undefined,
      },
      {
        DRTS_ENV: "production",
        NODE_ENV: "production",
        PLATFORM_ADMIN_DEMO_ADAPTER_SEED_ENABLED: undefined,
      },
    ]) {
      setEnv(envConfig);
      const { repository, spies } = createInMemoryAdapterRepository([
        legacyCityRide,
        legacyCityRideCloneByUrl,
        realAdapter,
      ]);

      const service = new PlatformAdminService(
        new AuditNotificationService(),
        repository,
      );
      await service.onModuleInit();

      expect(spies.reportPersistenceFailure).not.toHaveBeenCalled();
      expect(service.listPlatformAdapters().map((a) => a.id)).toEqual([
        realAdapter.id,
      ]);
      expect(service.getPlatformAdapter("cityride-forwarder")).toBeUndefined();
      expect(
        service.getPlatformAdapter("legacy-cityride-copy"),
      ).toBeUndefined();
      expect(() =>
        service.getPlatformAdapterCredentialExpiryWarning("cityride-forwarder"),
      ).toThrow(ApiRequestError);
      await expect(
        service.updatePlatformAdapter("cityride-forwarder", {
          config: { isEnabled: false },
        }),
      ).resolves.toBeUndefined();
    }
  });

  it("returns an empty catalog without re-seeding when existing dev DB only contains the legacy CityRide seed row", async () => {
    setEnv({
      DRTS_ENV: "development",
      NODE_ENV: "production",
      PLATFORM_ADMIN_DEMO_ADAPTER_SEED_ENABLED: undefined,
    });

    const { repository, spies } = createInMemoryAdapterRepository([
      buildLegacyCityRideSeedRow(),
    ]);
    const service = new PlatformAdminService(
      new AuditNotificationService(),
      repository,
    );
    await service.onModuleInit();

    expect(spies.reportPersistenceFailure).not.toHaveBeenCalled();
    expect(service.listPlatformAdapters()).toEqual([]);
    expect(spies.persistChanges).not.toHaveBeenCalledWith(
      expect.objectContaining({ platformAdapters: expect.anything() }),
    );
  });

  it("allows explicit demo adapter seeding in development only when PLATFORM_ADMIN_DEMO_ADAPTER_SEED_ENABLED=true", async () => {
    setEnv({
      DRTS_ENV: "development",
      NODE_ENV: "development",
      PLATFORM_ADMIN_DEMO_ADAPTER_SEED_ENABLED: "true",
    });

    const { store, repository, spies } = createInMemoryAdapterRepository();
    const service = new PlatformAdminService(
      new AuditNotificationService(),
      repository,
    );
    await service.onModuleInit();

    expect(spies.reportPersistenceFailure).not.toHaveBeenCalled();
    expect(service.listPlatformAdapters().map((a) => a.id)).toContain(
      "cityride-forwarder",
    );
    expect(store.has("cityride-forwarder")).toBe(true);
  });

  it("preserves default test fixture seeding in NODE_ENV=test and supports explicit opt-out", async () => {
    setEnv({
      DRTS_ENV: undefined,
      APP_ENV: undefined,
      NODE_ENV: "test",
      PLATFORM_ADMIN_DEMO_ADAPTER_SEED_ENABLED: undefined,
    });

    const defaultTestService = new PlatformAdminService(
      new AuditNotificationService(),
    );
    await defaultTestService.onModuleInit();
    expect(
      defaultTestService.listPlatformAdapters().map((a) => a.id),
    ).toContain("owned-dispatch");

    setEnv({
      DRTS_ENV: undefined,
      APP_ENV: undefined,
      NODE_ENV: "test",
      PLATFORM_ADMIN_DEMO_ADAPTER_SEED_ENABLED: "false",
    });

    const optOutService = new PlatformAdminService(
      new AuditNotificationService(),
    );
    await optOutService.onModuleInit();
    expect(optOutService.listPlatformAdapters()).toEqual([]);
  });

  it("stays empty and fails closed if repository loadState fails during strict or non-demo dev startup", async () => {
    for (const envName of ["production", "development"] as const) {
      setEnv({
        DRTS_ENV: envName,
        NODE_ENV: "production",
        PLATFORM_ADMIN_DEMO_ADAPTER_SEED_ENABLED: undefined,
      });

      const repository = {
        isEnabled: () => true,
        loadState: vi.fn().mockRejectedValue(new Error("db connection lost")),
        persistChanges: vi.fn(),
        reportPersistenceFailure: vi.fn(),
      } as unknown as PlatformAdminRepository;

      const service = new PlatformAdminService(
        new AuditNotificationService(),
        repository,
      );
      await service.onModuleInit();

      expect(service.listPlatformAdapters()).toEqual([]);
      expect(service.getPlatformAdapter("cityride-forwarder")).toBeUndefined();
    }
  });
});
