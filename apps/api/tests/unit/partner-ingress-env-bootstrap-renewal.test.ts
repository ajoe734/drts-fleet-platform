import { createHash } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import type {
  StoredPartnerIngressCredentialRecord,
  TenantPartnerState,
} from "../../src/modules/tenant-partner/tenant-partner.repository";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";

function hashSecret(plaintext: string) {
  return createHash("sha256").update(plaintext).digest("hex");
}

function createEmptyRepositoryState(): TenantPartnerState {
  return {
    notificationPreferences: [],
    webhookEndpoints: [],
    webhookDeliveries: [],
    slaProfiles: [],
    partnerEntries: [],
    partnerIngressCredentials: [],
    partnerEligibilityVerifications: [],
    approvalRules: [],
    approvalRequests: [],
    approvalDecisions: [],
    passengers: [],
    addresses: [],
    costCenters: [],
    quotaPolicies: [],
    quotaLedger: [],
    quotaMonthlySnapshots: [],
    userRoles: [],
    apiKeys: [],
  };
}

function createIngressTestRepository(initialState: TenantPartnerState) {
  let state = JSON.parse(JSON.stringify(initialState)) as TenantPartnerState;

  const persistChanges = vi.fn(async (changes: Partial<TenantPartnerState>) => {
    if (changes.partnerIngressCredentials) {
      const merged = new Map(
        state.partnerIngressCredentials.map((credential) => [
          credential.keyId,
          credential,
        ]),
      );
      for (const credential of changes.partnerIngressCredentials) {
        merged.set(credential.keyId, credential);
      }
      state = {
        ...state,
        partnerIngressCredentials: [...merged.values()],
      };
    }
    if (changes.partnerEntries) {
      const merged = new Map(
        state.partnerEntries.map((entry) => [entry.entrySlug, entry]),
      );
      for (const entry of changes.partnerEntries) {
        merged.set(entry.entrySlug, entry);
      }
      state = { ...state, partnerEntries: [...merged.values()] };
    }
  });

  return {
    isEnabled: vi.fn(() => false),
    loadState: vi.fn(
      async () => JSON.parse(JSON.stringify(state)) as TenantPartnerState,
    ),
    persistChanges,
    reportPersistenceFailure: vi.fn(),
    getState: () => JSON.parse(JSON.stringify(state)) as TenantPartnerState,
  };
}

function buildEnvBootstrapCredential(
  overrides: Partial<StoredPartnerIngressCredentialRecord> & {
    entrySlug: string;
    keyId: string;
    keyHash: string;
  },
): StoredPartnerIngressCredentialRecord {
  return {
    keyPrefix: "env_bootstrap",
    maskedSuffix: "configured",
    source: "env_bootstrap",
    createdAt: "2026-04-10T00:00:00.000Z",
    lastUsedAt: null,
    revokedAt: null,
    issuedBy: "system:env_bootstrap",
    revokedBy: null,
    rotationReason: null,
    revokeReason: null,
    ...overrides,
  } as StoredPartnerIngressCredentialRecord;
}

describe("dev partner ingress: env_bootstrap credential renewal", () => {
  const originalDrtsEnv = process.env.DRTS_ENV;

  afterEach(() => {
    if (originalDrtsEnv === undefined) {
      delete process.env.DRTS_ENV;
    } else {
      process.env.DRTS_ENV = originalDrtsEnv;
    }
  });

  it("renews an expired env_bootstrap credential in non-strict environments when the mounted key still matches", async () => {
    delete process.env.DRTS_ENV;
    const plaintextKey = "pk_test_alpha_ingress_secret_renewal";
    const keyHash = hashSecret(plaintextKey);
    const persistedState = createEmptyRepositoryState();
    persistedState.partnerIngressCredentials = [
      buildEnvBootstrapCredential({
        keyId: "partner-key-alpha-demo",
        entrySlug: "bank-demo-alpha-airport",
        expiresAt: "2026-09-01T00:00:00.000Z",
        keyHash,
      }),
    ];
    const repository = createIngressTestRepository(persistedState);
    const service = new TenantPartnerService(
      new AuditNotificationService(),
      repository as never,
      undefined,
      [
        {
          entrySlug: "bank-demo-alpha-airport",
          keyId: "partner-key-alpha-demo",
          apiKeyHash: keyHash,
        },
      ],
    );
    await service.onModuleInit();

    const resolution = service.authenticatePartnerBootstrap(
      {
        entrySlug: "bank-demo-alpha-airport",
        apiKey: plaintextKey,
      },
      "req-env-bootstrap-renew-001",
    );

    expect(resolution.identity.actorId).toBe("partner-key-alpha-demo");

    const credentials = service.listPlatformPartnerIngressCredentials(
      "bank-demo-alpha-airport",
    );
    expect(credentials).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          keyId: "partner-key-alpha-demo",
          status: "active",
        }),
      ]),
    );
    const renewed = credentials.find(
      (credential) => credential.keyId === "partner-key-alpha-demo",
    );
    expect(Date.parse(renewed!.expiresAt as string)).toBeGreaterThan(
      Date.now(),
    );

    await vi.waitFor(() => {
      expect(repository.persistChanges).toHaveBeenCalledWith(
        expect.objectContaining({
          partnerIngressCredentials: expect.arrayContaining([
            expect.objectContaining({
              keyId: "partner-key-alpha-demo",
              status: "active",
            }),
          ]),
        }),
      );
    });
  });

  it("does not renew an env_bootstrap credential in strict (staging/production) environments", async () => {
    const plaintextKey = "pk_test_strict_ingress_secret";
    const keyHash = hashSecret(plaintextKey);
    const localSeedService = new TenantPartnerService(
      new AuditNotificationService(),
    );
    const strictEntry = {
      ...localSeedService.getPartnerEntry("acme"),
      tenantId: "tenant-acme-strict-live",
    };
    const persistedState = createEmptyRepositoryState();
    persistedState.partnerEntries = [strictEntry];
    persistedState.partnerIngressCredentials = [
      buildEnvBootstrapCredential({
        keyId: "partner-key-acme-dev",
        entrySlug: "acme",
        expiresAt: "2026-09-01T00:00:00.000Z",
        keyHash,
      }),
    ];
    process.env.DRTS_ENV = "staging";
    const repository = createIngressTestRepository(persistedState);
    const service = new TenantPartnerService(
      new AuditNotificationService(),
      repository as never,
      undefined,
      [
        {
          entrySlug: "acme",
          keyId: "partner-key-acme-dev",
          apiKeyHash: keyHash,
        },
      ],
    );
    await service.onModuleInit();

    expect(() =>
      service.authenticatePartnerBootstrap(
        {
          entrySlug: "acme",
          apiKey: plaintextKey,
        },
        "req-env-bootstrap-strict-001",
      ),
    ).toThrowError(
      expect.objectContaining({
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "PARTNER_API_KEY_EXPIRED",
          }),
        }),
      }),
    );
  });

  it("does not renew an env_bootstrap credential whose hash no longer matches the mounted secret", async () => {
    delete process.env.DRTS_ENV;
    const storedPlaintextKey = "pk_test_rotated_out_secret";
    const storedKeyHash = hashSecret(storedPlaintextKey);
    const mountedKeyHash = hashSecret("pk_test_currently_mounted_secret");
    const persistedState = createEmptyRepositoryState();
    persistedState.partnerIngressCredentials = [
      buildEnvBootstrapCredential({
        keyId: "partner-key-alpha-demo",
        entrySlug: "bank-demo-alpha-airport",
        expiresAt: "2026-09-01T00:00:00.000Z",
        keyHash: storedKeyHash,
      }),
    ];
    const repository = createIngressTestRepository(persistedState);
    const service = new TenantPartnerService(
      new AuditNotificationService(),
      repository as never,
      undefined,
      [
        {
          entrySlug: "bank-demo-alpha-airport",
          keyId: "partner-key-alpha-demo",
          apiKeyHash: mountedKeyHash,
        },
      ],
    );
    await service.onModuleInit();

    const credentials = service.listPlatformPartnerIngressCredentials(
      "bank-demo-alpha-airport",
    );
    expect(credentials).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          keyId: "partner-key-alpha-demo",
          status: "expired",
          expiresAt: "2026-09-01T00:00:00.000Z",
        }),
      ]),
    );
  });

  it("does not renew an explicitly revoked env_bootstrap credential", async () => {
    delete process.env.DRTS_ENV;
    const plaintextKey = "pk_test_revoked_secret";
    const keyHash = hashSecret(plaintextKey);
    const persistedState = createEmptyRepositoryState();
    persistedState.partnerIngressCredentials = [
      buildEnvBootstrapCredential({
        keyId: "partner-key-alpha-demo",
        entrySlug: "bank-demo-alpha-airport",
        expiresAt: "2026-09-01T00:00:00.000Z",
        keyHash,
        revokedAt: "2026-08-15T00:00:00.000Z",
        revokedBy: "platform_admin:ops",
        revokeReason: "security_incident",
      }),
    ];
    const repository = createIngressTestRepository(persistedState);
    const service = new TenantPartnerService(
      new AuditNotificationService(),
      repository as never,
      undefined,
      [
        {
          entrySlug: "bank-demo-alpha-airport",
          keyId: "partner-key-alpha-demo",
          apiKeyHash: keyHash,
        },
      ],
    );
    await service.onModuleInit();

    const credentials = service.listPlatformPartnerIngressCredentials(
      "bank-demo-alpha-airport",
    );
    expect(credentials).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          keyId: "partner-key-alpha-demo",
          status: "revoked",
        }),
      ]),
    );
  });

  it("does not renew platform-issued (non env_bootstrap) partner ingress credentials", async () => {
    delete process.env.DRTS_ENV;
    const service = new TenantPartnerService(new AuditNotificationService());
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-08-02T08:00:00.000Z"));
      const issued = await service.issuePlatformPartnerIngressCredential(
        "bank-demo-alpha-airport",
        {
          rotationReason: "short_lived",
          expiresAt: "2026-08-02T09:00:00.000Z",
        },
        "req-platform-issued-001",
      );

      vi.setSystemTime(new Date("2026-08-02T10:00:00.000Z"));

      expect(() =>
        service.authenticatePartnerBootstrap(
          {
            entrySlug: "bank-demo-alpha-airport",
            apiKey: issued.plaintextKey,
          },
          "req-platform-issued-002",
        ),
      ).toThrowError(
        expect.objectContaining({
          response: expect.objectContaining({
            error: expect.objectContaining({
              code: "PARTNER_API_KEY_EXPIRED",
            }),
          }),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("succeeds issuing a partner ingress handoff for an entry whose env_bootstrap credential had expired", async () => {
    delete process.env.DRTS_ENV;
    const plaintextKey = "pk_test_handoff_renewal_secret";
    const keyHash = hashSecret(plaintextKey);
    const persistedState = createEmptyRepositoryState();
    persistedState.partnerIngressCredentials = [
      buildEnvBootstrapCredential({
        keyId: "partner-key-acme-dev",
        entrySlug: "acme",
        expiresAt: "2026-09-01T00:00:00.000Z",
        keyHash,
      }),
    ];
    const repository = createIngressTestRepository(persistedState);
    const service = new TenantPartnerService(
      new AuditNotificationService(),
      repository as never,
      undefined,
      [
        {
          entrySlug: "acme",
          keyId: "partner-key-acme-dev",
          apiKeyHash: keyHash,
        },
      ],
    );
    await service.onModuleInit();

    await expect(
      service.issuePartnerIngressHandoff(
        {
          entrySlug: "acme",
          partnerUserRef: "acme-user-handoff-001",
        },
        "req-acme-handoff-renewal-001",
        { allowInternalBootstrap: true },
      ),
    ).resolves.toMatchObject({
      partnerEntry: { entrySlug: "acme" },
      identity: {
        partnerEntrySlug: "acme",
      },
    });
  });
});
