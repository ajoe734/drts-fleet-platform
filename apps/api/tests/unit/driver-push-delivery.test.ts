import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { NestFactory } from "@nestjs/core";
import type {
  DriverMatchingSuppression,
  DriverOpsInstruction,
  DriverTaskRecord,
  FirstPartyPushMessage,
  PlatformPresenceAdapterStatusRecord,
  PlatformPresenceRecord,
  UnifiedDriverTaskView,
} from "@drts/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleMetadataTokens } from "../../src/common/google-cloud/google-cloud-object-client";
import { FcmFirstPartyPushProvider } from "../../src/modules/multi-taxi/fcm-push.provider";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import type { DatabaseService } from "../../src/common/db";
import { DriverProfileModule } from "../../src/modules/driver-profile/driver-profile.module";
import { DriverProfileRepository } from "../../src/modules/driver-profile/driver-profile.repository";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import {
  DRIVER_PUSH_FCM_ENABLED_DEFAULT,
  DRIVER_PUSH_FCM_ENABLED_ENV,
  DRIVER_PUSH_FCM_PROJECT_ID_ENV,
  DRIVER_PUSH_PROVIDER,
  DRIVER_URGENT_PUSH_EVENT_BY_KIND,
  DRIVER_URGENT_PUSH_RESOURCE_TYPES,
  FcmDriverPushProvider,
  type DriverUrgentPushMessage,
} from "../../src/modules/driver-profile/driver-push.provider";
import {
  DriverPushService,
  evaluateUrgentDriverOpsInstruction,
  type DriverPushDeviceBindingAuthority,
  type DriverPushDeviceInvalidationEvent,
  type DriverPushDeviceTarget,
  type DriverPushDeviceTargetResolver,
  type DriverPushInstructionStateQuery,
  type DriverPushInstructionStateResolver,
  type DriverPushValidatedDeviceTarget,
  type SendDriverUrgentInstructionCommand,
} from "../../src/modules/driver-profile/driver-push.service";
import {
  deriveDriverOpsInstructions,
  mapPersistedSuppressionToPublic,
  type DeriveDriverOpsInstructionsInput,
  type PersistedDriverMatchingSuppression,
} from "../../src/modules/incident/driver-ops-instruction";
import { PlatformPresenceRepository } from "../../src/modules/platform-presence/platform-presence.repository";
import { PlatformPresenceService } from "../../src/modules/platform-presence/platform-presence.service";

const DRIVER_ID = "drv-demo-001";
const OTHER_DRIVER_ID = "drv-demo-002";
const BINDING_ID = "drvbind-urgent-001";
const DEVICE_ID = "ios-urgent-001";
const SECOND_BINDING_ID = "drvbind-urgent-002";
const SECOND_DEVICE_ID = "android-urgent-002";
const DEVICE_TOKEN = "synthetic-driver-fcm-device-token-secret-001";
const SECOND_DEVICE_TOKEN = "synthetic-driver-fcm-device-token-secret-002";
const ROTATED_DEVICE_TOKEN = "synthetic-driver-fcm-device-token-rotated-003";
const ACCESS_TOKEN = "synthetic-gcp-metadata-access-token-secret";
const SENSITIVE_INSTRUCTION_NOTE =
  "敏感個資不可外洩 phone=+886-912-555-777 email=driver.secret@example.com";
const FCM_MESSAGE_NAME = "projects/drts-driver-test/messages/urgent-msg-001";
const SECOND_FCM_MESSAGE_NAME =
  "projects/drts-driver-test/messages/urgent-msg-002";

const fcmError = (errorCode: string) => ({
  "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
  errorCode,
});

const badField = (field: string) => ({
  "@type": "type.googleapis.com/google.rpc.BadRequest",
  fieldViolations: [{ field }],
});

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeActiveTarget(
  overrides: Partial<DriverPushDeviceTarget> = {},
): DriverPushDeviceTarget {
  return {
    driverId: DRIVER_ID,
    bindingId: BINDING_ID,
    deviceId: DEVICE_ID,
    token: DEVICE_TOKEN,
    status: "active",
    platform: "ios",
    ...overrides,
  };
}

function makeActiveBindingAuthority(
  bindingId = BINDING_ID,
  deviceId = DEVICE_ID,
  overrides: Partial<DriverPushDeviceBindingAuthority> = {},
): DriverPushDeviceBindingAuthority {
  return {
    bindingId,
    deviceId,
    status: "active",
    revokedAt: null,
    ...overrides,
  };
}

function makeValidatedTarget(
  overrides: Partial<DriverPushDeviceTarget> = {},
  bindingOverrides: Partial<DriverPushDeviceBindingAuthority> = {},
): DriverPushValidatedDeviceTarget {
  const base = makeActiveTarget(overrides);
  return {
    ...base,
    binding:
      base.binding ??
      makeActiveBindingAuthority(
        base.bindingId,
        base.deviceId,
        bindingOverrides,
      ),
  };
}

function makeDriverProfileRecord(
  bindingStatus: "active" | "revoked" = "active",
  nowIso = new Date().toISOString(),
) {
  return {
    driverId: DRIVER_ID,
    name: "Driver Demo One",
    phone: "+886-912-000-001",
    email: "driver.one@example.com",
    photoUrl: null,
    emergencyContact: null,
    bankAccount: null,
    deviceBindings: [
      {
        bindingId: BINDING_ID,
        deviceId: DEVICE_ID,
        deviceLabel: "iPhone Driver Primary",
        status: bindingStatus,
        issuedAt: nowIso,
        refreshedAt: nowIso,
        revokedAt: bindingStatus === "revoked" ? nowIso : null,
      },
    ],
    updatedAt: nowIso,
  };
}

function makeIncidentHoldSuppression(
  overrides: Partial<DriverMatchingSuppression> = {},
): DriverMatchingSuppression {
  const nowMs = Date.now();
  return {
    suppressionId: "incident:inc-urgent-001",
    driverId: DRIVER_ID,
    platformCode: "uber",
    reason: "incident_hold",
    reasonMessage: SENSITIVE_INSTRUCTION_NOTE,
    status: "active",
    createdAt: new Date(nowMs - 5_000).toISOString(),
    releasedAt: null,
    createdByActorId: "ops-user-001",
    expiresAt: new Date(nowMs + 120_000).toISOString(),
    releaseAction: null,
    auditId: "audit-inc-001",
    ...overrides,
  };
}

function deriveIncidentHoldInstruction(
  overrides: Partial<DriverMatchingSuppression> = {},
): DriverOpsInstruction {
  const suppression = makeIncidentHoldSuppression(overrides);
  const [instruction] = deriveDriverOpsInstructions({
    driverId: suppression.driverId,
    suppressions: [suppression],
    nowIso: new Date().toISOString(),
  });
  if (!instruction) {
    throw new Error(
      "Expected deriveDriverOpsInstructions to yield instruction",
    );
  }
  return instruction;
}

function makeOnlinePresence(
  overrides: Partial<PlatformPresenceRecord> = {},
): PlatformPresenceRecord {
  const nowIso = new Date().toISOString();
  return {
    driverId: DRIVER_ID,
    platformCode: "uber",
    accountId: "acc-1",
    status: "online",
    eligibility: "eligible",
    tokenExpiresAt: null,
    bindingState: "reauth_required",
    reauthRequired: true,
    lastOnlineAt: nowIso,
    lastOfflineAt: null,
    lastHeartbeatAt: nowIso,
    updatedAt: nowIso,
    availableActions: [],
    ...overrides,
  };
}

function makeDerivedInstructionResolver(
  getSource: () => Omit<DeriveDriverOpsInstructionsInput, "driverId">,
  getDirectInstructions?: () => readonly DriverOpsInstruction[],
): DriverPushInstructionStateResolver {
  return {
    async resolveCurrentInstructionState(
      query: DriverPushInstructionStateQuery,
    ) {
      const source = getSource();
      const derived = deriveDriverOpsInstructions({
        driverId: query.driverId,
        ...source,
        nowIso: source.nowIso ?? new Date().toISOString(),
      });
      const direct = getDirectInstructions?.() ?? [];
      const found = [...derived, ...direct].find(
        (candidate) =>
          candidate.driverId === query.driverId &&
          candidate.instructionId === query.instructionId &&
          candidate.kind === query.kind,
      );
      return {
        instruction: found ?? null,
        presences: source.presences,
      };
    },
  };
}

function createHarness(options?: {
  bindPrimary?: boolean;
  bindSecondary?: boolean;
  omitProfileService?: boolean;
  targets?: DriverPushDeviceTarget[];
  targetResolver?: DriverPushDeviceTargetResolver | null;
  instructionSource?: Omit<DeriveDriverOpsInstructionsInput, "driverId">;
  directInstructions?: DriverOpsInstruction[];
  instructionResolver?: DriverPushInstructionStateResolver | null;
  metadataFetch?: typeof fetch;
  fcmFetch?: typeof fetch;
  deadlineMs?: number;
}) {
  const auditNotificationService = new AuditNotificationService();
  const driverProfileService = options?.omitProfileService
    ? undefined
    : new DriverProfileService(auditNotificationService);
  const issuedAt = new Date(Date.now() - 60_000).toISOString();
  if (driverProfileService && options?.bindPrimary !== false) {
    driverProfileService.recordDeviceBinding(DRIVER_ID, {
      bindingId: BINDING_ID,
      deviceId: DEVICE_ID,
      deviceLabel: "iPhone Driver Primary",
      status: "active",
      issuedAt,
      refreshedAt: issuedAt,
      revokedAt: null,
    });
  }
  if (driverProfileService && options?.bindSecondary) {
    driverProfileService.recordDeviceBinding(DRIVER_ID, {
      bindingId: SECOND_BINDING_ID,
      deviceId: SECOND_DEVICE_ID,
      deviceLabel: "Android Driver Secondary",
      status: "active",
      issuedAt,
      refreshedAt: issuedAt,
      revokedAt: null,
    });
  }

  let mutableTargets: DriverPushDeviceTarget[] = options?.targets ?? [
    makeActiveTarget(),
  ];
  const invalidateTarget = vi.fn(
    async (_event: DriverPushDeviceInvalidationEvent) => {},
  );
  const defaultTargetResolver: DriverPushDeviceTargetResolver = {
    async resolveActiveTargets(driverId) {
      return mutableTargets.filter((t) => t.driverId === driverId);
    },
    async findTargetForValidation(driverId, deviceId, bindingId) {
      const target = mutableTargets.find(
        (t) =>
          t.driverId === driverId &&
          t.deviceId === deviceId &&
          t.bindingId === bindingId,
      );
      if (!target) {
        return null;
      }
      const profile = driverProfileService?.findProfileForDriver(driverId);
      const profileBinding = profile?.deviceBindings.find(
        (b) => b.bindingId === bindingId && b.deviceId === deviceId,
      );
      return {
        ...target,
        binding:
          target.binding ??
          (profileBinding
            ? {
                bindingId: profileBinding.bindingId,
                deviceId: profileBinding.deviceId,
                status:
                  profileBinding.status === "active" ? "active" : "revoked",
                revokedAt: profileBinding.revokedAt,
              }
            : {
                bindingId,
                deviceId,
                status: "revoked",
                revokedAt: new Date().toISOString(),
              }),
      };
    },
    invalidateTarget,
  };

  const defaultSuppression = makeIncidentHoldSuppression();
  const [defaultInstruction] = deriveDriverOpsInstructions({
    driverId: defaultSuppression.driverId,
    suppressions: [defaultSuppression],
    nowIso: new Date().toISOString(),
  });
  let mutableInstructionSource: Omit<
    DeriveDriverOpsInstructionsInput,
    "driverId"
  > = options?.instructionSource ?? {
    suppressions: [defaultSuppression],
  };
  let mutableDirectInstructions: DriverOpsInstruction[] =
    options?.directInstructions ?? [];

  const defaultInstructionResolver = makeDerivedInstructionResolver(
    () => mutableInstructionSource,
    () => mutableDirectInstructions,
  );

  const resolvedTargetResolver =
    options?.targetResolver === null
      ? undefined
      : (options?.targetResolver ?? defaultTargetResolver);
  const resolvedInstructionResolver =
    options?.instructionResolver === null
      ? undefined
      : (options?.instructionResolver ?? defaultInstructionResolver);

  const metadataFetchStub = vi.fn<typeof fetch>(
    options?.metadataFetch ??
      (async () =>
        Response.json(
          {
            token_type: "Bearer",
            access_token: ACCESS_TOKEN,
            expires_in: 3600,
          },
          { headers: { "Metadata-Flavor": "Google" } },
        )),
  );
  const fcmFetchStub = vi.fn<typeof fetch>(
    options?.fcmFetch ??
      (async () => Response.json({ name: FCM_MESSAGE_NAME })),
  );

  const tokens = new GoogleMetadataTokens(metadataFetchStub);
  const provider = new FcmDriverPushProvider(
    tokens,
    fcmFetchStub,
    options?.deadlineMs,
  );
  const service = new DriverPushService(
    provider,
    driverProfileService,
    auditNotificationService,
    resolvedTargetResolver,
    resolvedInstructionResolver,
  );

  return {
    auditNotificationService,
    driverProfileService,
    metadataFetchStub,
    fcmFetchStub,
    provider,
    service,
    defaultInstruction: defaultInstruction!,
    invalidateTarget,
    setTargets(next: DriverPushDeviceTarget[]) {
      mutableTargets = next;
    },
    setInstructionSource(
      next: Omit<DeriveDriverOpsInstructionsInput, "driverId">,
    ) {
      mutableInstructionSource = next;
    },
    setDirectInstructions(next: DriverOpsInstruction[]) {
      mutableDirectInstructions = next;
    },
  };
}

function assertNoSensitiveLeaks(value: unknown) {
  const serialized = JSON.stringify(value);
  expect(serialized).not.toContain(DEVICE_TOKEN);
  expect(serialized).not.toContain(SECOND_DEVICE_TOKEN);
  expect(serialized).not.toContain(ROTATED_DEVICE_TOKEN);
  expect(serialized).not.toContain(ACCESS_TOKEN);
  expect(serialized).not.toContain("+886-912-555-777");
  expect(serialized).not.toContain("driver.secret@example.com");
  expect(serialized).not.toContain(SENSITIVE_INSTRUCTION_NOTE);
}

describe("driver urgent FCM push delivery", () => {
  beforeEach(() => {
    vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
    vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, "drts-driver-test");
    vi.stubEnv("PASSENGER_PUSH_FIRST_PARTY_ENABLED", undefined);
    vi.stubEnv("PASSENGER_PUSH_FCM_PROJECT_ID", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe("default-off flag and passenger isolation", () => {
    it("exports default false constant", () => {
      expect(DRIVER_PUSH_FCM_ENABLED_DEFAULT).toBe(false);
    });

    it.each([undefined, "false", "", "1", "TRUE"])(
      "blocks all IO when DRIVER_PUSH_FCM_ENABLED is %s",
      async (flag) => {
        vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, flag);
        const resolveActiveTargets = vi.fn(async () => [makeActiveTarget()]);
        const findTargetForValidation = vi.fn(async () =>
          makeValidatedTarget(),
        );
        const { service, metadataFetchStub, fcmFetchStub } = createHarness({
          targetResolver: { resolveActiveTargets, findTargetForValidation },
        });

        expect(service.isEnabled()).toBe(false);
        const result = await service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: deriveIncidentHoldInstruction(),
        });

        expect(result).toMatchObject({
          status: "blocked",
          reason: "configuration_blocked",
          acceptedMessageIds: [],
        });
        expect(resolveActiveTargets).not.toHaveBeenCalled();
        expect(findTargetForValidation).not.toHaveBeenCalled();
        expect(metadataFetchStub).not.toHaveBeenCalled();
        expect(fcmFetchStub).not.toHaveBeenCalled();
      },
    );

    it("does not enable driver push when only passenger push flags are enabled", async () => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, undefined);
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, undefined);
      vi.stubEnv("PASSENGER_PUSH_FIRST_PARTY_ENABLED", "true");
      vi.stubEnv("PASSENGER_PUSH_FCM_PROJECT_ID", "pax-project-001");

      const { service, provider, metadataFetchStub, fcmFetchStub } =
        createHarness();

      expect(provider.isConfigured()).toBe(false);
      expect(service.isEnabled()).toBe(false);
      const result = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: deriveIncidentHoldInstruction(),
      });

      expect(result).toMatchObject({
        status: "blocked",
        reason: "configuration_blocked",
      });
      expect(metadataFetchStub).not.toHaveBeenCalled();
      expect(fcmFetchStub).not.toHaveBeenCalled();
    });

    it.each([undefined, "", " ", "bad_project!", "proj/with/slash"])(
      "blocks all IO when DRIVER_PUSH_FCM_PROJECT_ID is %s",
      async (projectId) => {
        vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, projectId);
        const { service, provider, metadataFetchStub, fcmFetchStub } =
          createHarness();

        expect(provider.isConfigured()).toBe(false);
        const result = await service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: deriveIncidentHoldInstruction(),
        });

        expect(result).toMatchObject({
          status: "blocked",
          reason: "configuration_blocked",
        });
        expect(metadataFetchStub).not.toHaveBeenCalled();
        expect(fcmFetchStub).not.toHaveBeenCalled();
      },
    );

    it("fails closed when provider lacks validator, receives passenger event, misses IDs, or gets disallowed kind/severity", async () => {
      const { provider, metadataFetchStub, fcmFetchStub } = createHarness();
      const now = Date.now();
      const validMessage: DriverUrgentPushMessage = {
        notification: { title: "t", body: "b" },
        data: {
          event_id: "evt:0123456789abcdef0123456789abcdef",
          resource_type: "driver_matching_suppression",
          resource_id: "incident:inc-1",
          instruction_id: "inst:suppression:incident:inc-1",
          event: DRIVER_URGENT_PUSH_EVENT_BY_KIND.incident_hold,
          kind: "incident_hold",
          severity: "critical",
          effective_at: new Date(now - 1000).toISOString(),
          expires_at: new Date(now + 60_000).toISOString(),
        },
      };

      const badCases: Array<[DriverUrgentPushMessage, unknown]> = [
        [validMessage, undefined],
        [
          {
            ...validMessage,
            data: {
              ...validMessage.data,
              event: "passenger.driver_arrived.v1" as never,
            },
          },
          async () => true,
        ],
        [
          {
            ...validMessage,
            data: { ...validMessage.data, event_id: "bad event id" },
          },
          async () => true,
        ],
        [
          {
            ...validMessage,
            data: {
              ...validMessage.data,
              resource_type: "arbitrary_table" as never,
            },
          },
          async () => true,
        ],
        [
          {
            ...validMessage,
            data: { ...validMessage.data, resource_id: "   " },
          },
          async () => true,
        ],
        [
          {
            ...validMessage,
            data: {
              ...validMessage.data,
              kind: "sync_failed" as never,
              event: "driver.ops_instruction.sync_failed.v1" as never,
              severity: "warning",
            },
          },
          async () => true,
        ],
        [
          {
            ...validMessage,
            data: {
              ...validMessage.data,
              kind: "contact_ops",
              event: DRIVER_URGENT_PUSH_EVENT_BY_KIND.contact_ops,
              severity: "warning",
            },
          },
          async () => true,
        ],
      ];

      for (const [msg, validator] of badCases) {
        expect(
          await provider.send(
            msg,
            { deviceId: DEVICE_ID, token: DEVICE_TOKEN },
            validator as never,
          ),
        ).toEqual({ kind: "configuration_blocked" });
      }

      expect(metadataFetchStub).not.toHaveBeenCalled();
      expect(fcmFetchStub).not.toHaveBeenCalled();
    });
  });

  describe("R1 authoritative device ownership and late pre-send validation", () => {
    it("R1-1: ignores caller-supplied targets even when resolver returns empty", async () => {
      const resolveActiveTargets = vi.fn(async () => []);
      const findTargetForValidation = vi.fn(async () => null);
      const { service, defaultInstruction, metadataFetchStub, fcmFetchStub } =
        createHarness({
          targetResolver: { resolveActiveTargets, findTargetForValidation },
        });

      const commandWithSpoofedTargets = {
        driverId: DRIVER_ID,
        instruction: defaultInstruction,
        targets: [makeActiveTarget()],
      } as unknown as SendDriverUrgentInstructionCommand;

      const result = await service.sendUrgentInstruction(
        commandWithSpoofedTargets,
      );

      expect(result).toMatchObject({
        status: "rejected",
        reason: "no_active_device",
        acceptedMessageIds: [],
      });
      expect(resolveActiveTargets).toHaveBeenCalledTimes(1);
      expect(findTargetForValidation).not.toHaveBeenCalled();
      expect(metadataFetchStub).not.toHaveBeenCalled();
      expect(fcmFetchStub).not.toHaveBeenCalled();
    });

    it("R1-2a: fails closed when resolver lacks required findTargetForValidation", async () => {
      const resolveActiveTargets = vi.fn(async () => [makeActiveTarget()]);
      const incompleteResolver = {
        resolveActiveTargets,
      } as unknown as DriverPushDeviceTargetResolver;
      const { service, metadataFetchStub, fcmFetchStub } = createHarness({
        targetResolver: incompleteResolver,
      });

      const result = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: deriveIncidentHoldInstruction(),
      });

      expect(result).toMatchObject({
        status: "blocked",
        reason: "device_authority_unavailable",
        acceptedMessageIds: [],
      });
      expect(resolveActiveTargets).not.toHaveBeenCalled();
      expect(metadataFetchStub).not.toHaveBeenCalled();
      expect(fcmFetchStub).not.toHaveBeenCalled();
    });

    it("R1-2b: aborts with zero POST when token rotates or invalidates during metadata fetch", async () => {
      for (const mutated of [
        makeActiveTarget({ token: ROTATED_DEVICE_TOKEN }),
        makeActiveTarget({ status: "invalidated" }),
      ]) {
        const harness = createHarness({
          metadataFetch: async () => {
            harness.setTargets([mutated]);
            return Response.json(
              {
                token_type: "Bearer",
                access_token: ACCESS_TOKEN,
                expires_in: 3600,
              },
              { headers: { "Metadata-Flavor": "Google" } },
            );
          },
        });

        const result = await harness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: harness.defaultInstruction,
        });

        expect(result).toMatchObject({
          status: "rejected",
          reason: "ineligible_before_send",
          acceptedMessageIds: [],
        });
        expect(harness.fcmFetchStub).not.toHaveBeenCalled();
      }
    });

    it("R1-3: aborts with zero POST when binding is revoked while findTargetForValidation is awaiting", async () => {
      const enteredValidation = deferred<void>();
      const releaseValidation = deferred<void>();
      const {
        service,
        defaultInstruction,
        driverProfileService,
        fcmFetchStub,
        metadataFetchStub,
      } = createHarness({
        targetResolver: {
          resolveActiveTargets: async () => [makeActiveTarget()],
          findTargetForValidation: async () => {
            enteredValidation.resolve();
            await releaseValidation.promise;
            return makeValidatedTarget();
          },
        },
      });

      const pending = service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: defaultInstruction,
      });

      await enteredValidation.promise;
      driverProfileService!.recordDeviceBindingRevocation(
        DRIVER_ID,
        BINDING_ID,
        new Date().toISOString(),
      );
      releaseValidation.resolve();

      const result = await pending;
      expect(result).toMatchObject({
        status: "rejected",
        reason: "ineligible_before_send",
        acceptedMessageIds: [],
      });
      expect(metadataFetchStub).toHaveBeenCalledTimes(1);
      expect(fcmFetchStub).not.toHaveBeenCalled();
    });

    it("R1-4: fails closed when DriverProfileService or targetResolver is missing", async () => {
      const missingProfile = createHarness({ omitProfileService: true });
      expect(
        await missingProfile.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: deriveIncidentHoldInstruction(),
        }),
      ).toMatchObject({
        status: "blocked",
        reason: "device_authority_unavailable",
      });
      expect(missingProfile.metadataFetchStub).not.toHaveBeenCalled();
      expect(missingProfile.fcmFetchStub).not.toHaveBeenCalled();

      const missingResolver = createHarness({ targetResolver: null });
      expect(
        await missingResolver.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: deriveIncidentHoldInstruction(),
        }),
      ).toMatchObject({
        status: "blocked",
        reason: "device_authority_unavailable",
      });
      expect(missingResolver.metadataFetchStub).not.toHaveBeenCalled();
      expect(missingResolver.fcmFetchStub).not.toHaveBeenCalled();
    });

    it("rejects blank or mismatched driver identity before any IO", async () => {
      const { service, metadataFetchStub, fcmFetchStub } = createHarness();
      const instruction = deriveIncidentHoldInstruction();

      expect(
        await service.sendUrgentInstruction({
          driverId: "   ",
          instruction,
        }),
      ).toMatchObject({
        status: "rejected",
        reason: "invalid_driver_identity",
      });

      expect(
        await service.sendUrgentInstruction({
          driverId: OTHER_DRIVER_ID,
          instruction,
        }),
      ).toMatchObject({
        status: "rejected",
        reason: "driver_identity_mismatch",
      });

      expect(metadataFetchStub).not.toHaveBeenCalled();
      expect(fcmFetchStub).not.toHaveBeenCalled();
    });

    it("rejects cross-driver, inactive, unbound, revoked, malformed, and hash-mismatched targets with zero IO", async () => {
      const {
        service,
        defaultInstruction,
        driverProfileService,
        metadataFetchStub,
        fcmFetchStub,
      } = createHarness({
        bindPrimary: true,
        bindSecondary: true,
        targets: [
          makeActiveTarget({
            driverId: OTHER_DRIVER_ID,
            deviceId: "other-dev",
          }),
          makeActiveTarget({ status: "revoked", deviceId: "revoked-dev" }),
          makeActiveTarget({
            bindingId: "drvbind-unbound",
            deviceId: "unbound-dev",
          }),
          makeActiveTarget({
            bindingId: SECOND_BINDING_ID,
            deviceId: SECOND_DEVICE_ID,
          }),
          makeActiveTarget({ token: "bad token with spaces" }),
          makeActiveTarget({ tokenSha256: "0".repeat(64) }),
        ],
      });
      driverProfileService!.recordDeviceBindingRevocation(
        DRIVER_ID,
        SECOND_BINDING_ID,
        new Date().toISOString(),
      );

      const result = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: defaultInstruction,
      });

      expect(result.status).toBe("rejected");
      expect(result.reason).toBe("no_active_device");
      expect(result.outcomes.map((o) => o.kind)).toEqual([
        "device_inactive",
        "device_binding_inactive",
        "device_binding_inactive",
        "device_token_invalid",
        "device_token_mismatch",
      ]);
      expect(metadataFetchStub).not.toHaveBeenCalled();
      expect(fcmFetchStub).not.toHaveBeenCalled();
    });
  });

  describe("R2 urgent instruction eligibility aligned with amendment §4 L129-142", () => {
    it("delivers lost_race (info), owned proof_required (warning), forwarded proof_required, cancelled_by_platform, and online reauth_required", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const nowIso = new Date().toISOString();

      const forwardedBase = {
        orderId: "order-urgent-1",
        orderDomain: "forwarded",
        sourcePlatform: "uber",
        allowedActions: [],
        updatedAt: nowIso,
      } as unknown as UnifiedDriverTaskView;

      const ownedProofTask: DriverTaskRecord = {
        taskId: "task-owned-proof-1",
        orderId: "order-owned-proof-1",
        driverId: DRIVER_ID,
        sourcePlatform: null,
        status: "proof_pending",
        acceptedAt: nowIso,
        startedAt: nowIso,
      } as DriverTaskRecord;

      const onlinePresence = makeOnlinePresence({ status: "online" });
      const busyPresence = makeOnlinePresence({
        platformCode: "line-taxi",
        status: "busy",
      });

      const source: Omit<DeriveDriverOpsInstructionsInput, "driverId"> = {
        nowIso,
        presences: [onlinePresence, busyPresence],
        tasks: [
          { ...forwardedBase, taskId: "task-lost", localStatus: "lost_race" },
          {
            ...forwardedBase,
            taskId: "task-fwd-proof",
            localStatus: "proof_pending",
          },
          {
            ...forwardedBase,
            taskId: "task-cancel",
            localStatus: "cancelled_by_platform",
          },
        ],
        ownedTasks: [ownedProofTask],
      };

      const derived = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        ...source,
      });

      const cases: Array<{
        instruction: DriverOpsInstruction;
        expectedEvent: string;
        expectedResourceType: string;
        expectedResourceId: string;
        expectedTitle: string;
      }> = [
        {
          instruction: derived.find((d) => d.kind === "lost_race")!,
          expectedEvent: "driver.ops_instruction.lost_race.v1",
          expectedResourceType: "driver_task",
          expectedResourceId: "task-lost",
          expectedTitle: "即時任務狀態更新",
        },
        {
          instruction: derived.find(
            (d) =>
              d.kind === "proof_required" && d.taskId === "task-owned-proof-1",
          )!,
          expectedEvent: "driver.ops_instruction.proof_required.v1",
          expectedResourceType: "driver_task",
          expectedResourceId: "task-owned-proof-1",
          expectedTitle: "重要營運指示",
        },
        {
          instruction: derived.find(
            (d) => d.kind === "proof_required" && d.taskId === "task-fwd-proof",
          )!,
          expectedEvent: "driver.ops_instruction.proof_required.v1",
          expectedResourceType: "driver_task",
          expectedResourceId: "task-fwd-proof",
          expectedTitle: "重要營運指示",
        },
        {
          instruction: derived.find((d) => d.kind === "cancelled_by_platform")!,
          expectedEvent: "driver.ops_instruction.cancelled_by_platform.v1",
          expectedResourceType: "driver_task",
          expectedResourceId: "task-cancel",
          expectedTitle: "重要營運指示",
        },
        {
          instruction: derived.find(
            (d) => d.kind === "reauth_required" && d.platformCode === "uber",
          )!,
          expectedEvent: "driver.ops_instruction.reauth_required.v1",
          expectedResourceType: "driver_platform_presence",
          expectedResourceId: "platform:uber",
          expectedTitle: "重要營運指示",
        },
        {
          instruction: derived.find(
            (d) =>
              d.kind === "reauth_required" && d.platformCode === "line-taxi",
          )!,
          expectedEvent: "driver.ops_instruction.reauth_required.v1",
          expectedResourceType: "driver_platform_presence",
          expectedResourceId: "platform:line-taxi",
          expectedTitle: "重要營運指示",
        },
      ];

      const { service, fcmFetchStub, auditNotificationService } = createHarness(
        { instructionSource: source },
      );

      for (const c of cases) {
        expect(c.instruction).toBeDefined();
        const result = await service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: c.instruction,
        });
        expect(result).toMatchObject({
          status: "accepted",
          reason: null,
          event: c.expectedEvent,
          resourceType: c.expectedResourceType,
          resourceId: c.expectedResourceId,
        });
        expect(result.eventId).toMatch(/^evt:[0-9a-f]{32}$/);
        const payload = JSON.parse(
          String(fcmFetchStub.mock.calls.at(-1)![1]?.body),
        ).message;
        expect(payload.notification.title).toBe(c.expectedTitle);
        expect(payload.data.event_id).toBe(result.eventId);
        expect(payload.data.resource_type).toBe(c.expectedResourceType);
        expect(payload.data.resource_id).toBe(c.expectedResourceId);
        assertNoSensitiveLeaks(result);
      }

      expect(fcmFetchStub).toHaveBeenCalledTimes(cases.length);
      assertNoSensitiveLeaks(auditNotificationService.listAuditLogs());
    });

    it("delivers critical high-priority Ops instructions including incident_hold, contact_ops, and device_rebind_required", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const directCritical: DriverOpsInstruction[] = [
        "contact_ops",
        "device_rebind_required",
        "matching_suppressed",
        "go_offline_required",
        "manual_fallback_pending",
      ].map((kind) => ({
        instructionId: `inst:${kind}:crit-1`,
        kind: kind as DriverOpsInstruction["kind"],
        severity: "critical",
        title: "Critical Ops",
        message: SENSITIVE_INSTRUCTION_NOTE,
        driverId: DRIVER_ID,
        effectiveAt: nowIso,
        expiresAt: new Date(nowMs + 60_000).toISOString(),
        availableActions: [],
      }));

      const { service, fcmFetchStub } = createHarness({
        instructionSource: { suppressions: [makeIncidentHoldSuppression()] },
        directInstructions: directCritical,
      });

      const all = [deriveIncidentHoldInstruction(), ...directCritical];
      for (const instruction of all) {
        const result = await service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction,
        });
        expect(result.status).toBe("accepted");
      }
      expect(fcmFetchStub).toHaveBeenCalledTimes(all.length);
    });

    it("rejects offline reauth_required, sync_failed, routine warnings, missing task scope, not-yet-effective, and expired instructions with zero IO", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const offlinePresence = makeOnlinePresence({
        status: "offline",
        eligibility: "ineligible",
      });
      const degradedOnlinePresence = makeOnlinePresence({
        platformCode: "line-taxi",
        status: "online",
        bindingState: "degraded",
        reauthRequired: false,
      });
      const adapterStatus: PlatformPresenceAdapterStatusRecord = {
        platformCode: "line-taxi",
        status: "degraded",
        lastSyncAt: nowIso,
        blockingReason: "degraded",
      };
      const baseSource: Omit<DeriveDriverOpsInstructionsInput, "driverId"> = {
        nowIso,
        presences: [offlinePresence, degradedOnlinePresence],
        adapterStatuses: [adapterStatus],
        suppressions: [
          makeIncidentHoldSuppression(),
          makeIncidentHoldSuppression({
            suppressionId: "ops:ops-1",
            reason: "manual_ops_hold",
          }),
        ],
        tasks: [
          {
            taskId: "task-sync-1",
            orderId: "order-sync-1",
            orderDomain: "forwarded",
            sourcePlatform: "uber",
            localStatus: "sync_failed",
            requiresManualFallback: true,
            allowedActions: [],
            updatedAt: nowIso,
          } as unknown as UnifiedDriverTaskView,
        ],
      };
      const derived = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        ...baseSource,
      });
      const baseHold = deriveIncidentHoldInstruction();

      const cases: Array<[string, DriverOpsInstruction, string]> = [
        [
          "offline reauth_required",
          derived.find((d) => d.kind === "reauth_required")!,
          "instruction_not_eligible",
        ],
        [
          "sync_failed warning",
          derived.find((d) => d.kind === "sync_failed")!,
          "instruction_not_eligible",
        ],
        [
          "sync_failed critical",
          {
            ...derived.find((d) => d.kind === "sync_failed")!,
            severity: "critical",
          },
          "instruction_not_eligible",
        ],
        [
          "routine warning matching_suppressed",
          derived.find((d) => d.kind === "matching_suppressed")!,
          "instruction_not_eligible",
        ],
        [
          "routine warning go_offline_required",
          derived.find((d) => d.kind === "go_offline_required")!,
          "instruction_not_eligible",
        ],
        [
          "routine warning manual_fallback_pending",
          derived.find((d) => d.kind === "manual_fallback_pending")!,
          "instruction_not_eligible",
        ],
        [
          "routine warning contact_ops",
          {
            ...baseHold,
            instructionId: "inst:contact_ops:warn",
            kind: "contact_ops",
            severity: "warning",
          },
          "instruction_not_eligible",
        ],
        [
          "routine warning device_rebind_required",
          {
            ...baseHold,
            instructionId: "inst:device_rebind_required:warn",
            kind: "device_rebind_required",
            severity: "warning",
          },
          "instruction_not_eligible",
        ],
        [
          "lost_race without taskId/orderId",
          {
            ...baseHold,
            instructionId: "inst:lost_race:no-res",
            kind: "lost_race",
            severity: "info",
            taskId: null,
            orderId: null,
          },
          "instruction_not_eligible",
        ],
        [
          "kind none",
          { ...baseHold, kind: "none" },
          "instruction_not_eligible",
        ],
        [
          "incident_hold info severity",
          { ...baseHold, severity: "info" },
          "instruction_not_eligible",
        ],
        [
          "not yet effective",
          {
            ...baseHold,
            effectiveAt: new Date(nowMs + 10_000).toISOString(),
            expiresAt: new Date(nowMs + 60_000).toISOString(),
          },
          "instruction_not_yet_effective",
        ],
        [
          "expired explicit expiresAt",
          {
            ...baseHold,
            effectiveAt: new Date(nowMs - 10_000).toISOString(),
            expiresAt: new Date(nowMs - 1_000).toISOString(),
          },
          "instruction_expired",
        ],
        [
          "stale undated instruction beyond default TTL",
          {
            ...baseHold,
            effectiveAt: new Date(nowMs - 301_000).toISOString(),
            expiresAt: null,
          },
          "instruction_expired",
        ],
      ];

      const {
        service,
        metadataFetchStub,
        fcmFetchStub,
        setDirectInstructions,
        setInstructionSource,
      } = createHarness({
        instructionSource: baseSource,
      });

      for (const [label, instruction, expectedReason] of cases) {
        expect(instruction, label).toBeDefined();
        if (
          label === "not yet effective" ||
          label === "expired explicit expiresAt" ||
          label === "stale undated instruction beyond default TTL"
        ) {
          setInstructionSource({});
          setDirectInstructions([instruction]);
        } else {
          setInstructionSource(baseSource);
          setDirectInstructions([]);
        }
        const result = await service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction,
        });
        expect(result, label).toMatchObject({
          status: "rejected",
          reason: expectedReason,
        });
      }

      expect(
        evaluateUrgentDriverOpsInstruction(
          derived.find((d) => d.kind === "reauth_required")!,
          { nowMs },
        ),
      ).toEqual({ eligible: false, reason: "instruction_not_eligible" });

      expect(metadataFetchStub).not.toHaveBeenCalled();
      expect(fcmFetchStub).not.toHaveBeenCalled();
    });

    it("fails closed when instruction authority is missing", async () => {
      const { service, metadataFetchStub, fcmFetchStub } = createHarness({
        instructionResolver: null,
      });
      const result = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: deriveIncidentHoldInstruction(),
      });
      expect(result).toMatchObject({
        status: "blocked",
        reason: "instruction_authority_unavailable",
      });
      expect(metadataFetchStub).not.toHaveBeenCalled();
      expect(fcmFetchStub).not.toHaveBeenCalled();
    });

    it("aborts with zero POST when reauth presence goes offline, proof task completes, or hold is released during metadata fetch", async () => {
      const nowIso = new Date().toISOString();

      // 1. reauth_required flips online -> offline
      const online = makeOnlinePresence({ status: "online" });
      const [reauthInst] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        nowIso,
        presences: [online],
      });
      const reauthHarness = createHarness({
        instructionSource: { nowIso, presences: [online] },
        metadataFetch: async () => {
          reauthHarness.setInstructionSource({
            nowIso,
            presences: [{ ...online, status: "offline" }],
          });
          return Response.json(
            {
              token_type: "Bearer",
              access_token: ACCESS_TOKEN,
              expires_in: 3600,
            },
            { headers: { "Metadata-Flavor": "Google" } },
          );
        },
      });
      expect(
        await reauthHarness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: reauthInst!,
        }),
      ).toMatchObject({ status: "rejected", reason: "ineligible_before_send" });
      expect(reauthHarness.fcmFetchStub).not.toHaveBeenCalled();

      // 2. owned proof_pending completes before POST
      const ownedTask = {
        taskId: "task-owned-proof-2",
        orderId: "order-owned-proof-2",
        driverId: DRIVER_ID,
        sourcePlatform: null,
        status: "proof_pending",
        acceptedAt: nowIso,
        startedAt: nowIso,
      } as DriverTaskRecord;
      const [proofInst] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        nowIso,
        ownedTasks: [ownedTask],
      });
      const proofHarness = createHarness({
        instructionSource: { nowIso, ownedTasks: [ownedTask] },
        metadataFetch: async () => {
          proofHarness.setInstructionSource({
            nowIso,
            ownedTasks: [{ ...ownedTask, status: "completed" }],
          });
          return Response.json(
            {
              token_type: "Bearer",
              access_token: ACCESS_TOKEN,
              expires_in: 3600,
            },
            { headers: { "Metadata-Flavor": "Google" } },
          );
        },
      });
      expect(
        await proofHarness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: proofInst!,
        }),
      ).toMatchObject({ status: "rejected", reason: "ineligible_before_send" });
      expect(proofHarness.fcmFetchStub).not.toHaveBeenCalled();

      // 3. incident_hold suppression released before POST
      const hold = makeIncidentHoldSuppression();
      const [holdInst] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        nowIso,
        suppressions: [hold],
      });
      const holdHarness = createHarness({
        instructionSource: { nowIso, suppressions: [hold] },
        metadataFetch: async () => {
          holdHarness.setInstructionSource({
            nowIso,
            suppressions: [{ ...hold, status: "released", releasedAt: nowIso }],
          });
          return Response.json(
            {
              token_type: "Bearer",
              access_token: ACCESS_TOKEN,
              expires_in: 3600,
            },
            { headers: { "Metadata-Flavor": "Google" } },
          );
        },
      });
      expect(
        await holdHarness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: holdInst!,
        }),
      ).toMatchObject({ status: "rejected", reason: "ineligible_before_send" });
      expect(holdHarness.fcmFetchStub).not.toHaveBeenCalled();
    });

    it("rejects reauth_required when authority omits or has offline presences even if caller injects presences", async () => {
      const nowIso = new Date().toISOString();
      const online = makeOnlinePresence({ status: "online" });
      const [reauthInst] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        nowIso,
        presences: [online],
      });

      const omittedAuthority = createHarness({
        instructionSource: { nowIso, presences: [online] },
        instructionResolver: {
          resolveCurrentInstructionState: async () => ({
            instruction: reauthInst!,
          }),
        },
      });
      const omittedResult =
        await omittedAuthority.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: reauthInst!,
          presences: [online],
        } as unknown as SendDriverUrgentInstructionCommand);
      expect(omittedResult).toMatchObject({
        status: "rejected",
        reason: "instruction_not_eligible",
      });
      expect(omittedAuthority.metadataFetchStub).not.toHaveBeenCalled();
      expect(omittedAuthority.fcmFetchStub).not.toHaveBeenCalled();

      const offlineAuthority = createHarness({
        instructionSource: {
          nowIso,
          presences: [{ ...online, status: "offline" }],
        },
      });
      const offlineResult =
        await offlineAuthority.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: reauthInst!,
          presences: [online],
        } as unknown as SendDriverUrgentInstructionCommand);
      expect(offlineResult).toMatchObject({
        status: "rejected",
        reason: "instruction_not_eligible",
      });
      expect(offlineAuthority.metadataFetchStub).not.toHaveBeenCalled();
      expect(offlineAuthority.fcmFetchStub).not.toHaveBeenCalled();
    });

    it("aborts with zero POST when severity downgrades or expiry shortens during metadata fetch", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const baseProof: DriverOpsInstruction = {
        instructionId: "inst:task:task-proof-change:proof_required",
        kind: "proof_required",
        severity: "critical",
        title: "Completion proof required",
        message: SENSITIVE_INSTRUCTION_NOTE,
        driverId: DRIVER_ID,
        taskId: "task-proof-change",
        orderId: "order-proof-change",
        effectiveAt: nowIso,
        expiresAt: new Date(nowMs + 120_000).toISOString(),
        availableActions: [],
      };

      let latestProof: DriverOpsInstruction = baseProof;
      const downgradeHarness = createHarness({
        instructionResolver: {
          resolveCurrentInstructionState: async () => ({
            instruction: latestProof,
          }),
        },
        metadataFetch: async () => {
          latestProof = { ...baseProof, severity: "warning" };
          return Response.json(
            {
              token_type: "Bearer",
              access_token: ACCESS_TOKEN,
              expires_in: 3600,
            },
            { headers: { "Metadata-Flavor": "Google" } },
          );
        },
      });
      expect(
        await downgradeHarness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: baseProof,
        }),
      ).toMatchObject({
        status: "rejected",
        reason: "ineligible_before_send",
      });
      expect(downgradeHarness.fcmFetchStub).not.toHaveBeenCalled();

      let latestExpiryProof: DriverOpsInstruction = baseProof;
      const shortenedExpiryHarness = createHarness({
        instructionResolver: {
          resolveCurrentInstructionState: async () => ({
            instruction: latestExpiryProof,
          }),
        },
        metadataFetch: async () => {
          latestExpiryProof = {
            ...baseProof,
            expiresAt: new Date(nowMs + 30_000).toISOString(),
          };
          return Response.json(
            {
              token_type: "Bearer",
              access_token: ACCESS_TOKEN,
              expires_in: 3600,
            },
            { headers: { "Metadata-Flavor": "Google" } },
          );
        },
      });
      expect(
        await shortenedExpiryHarness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: baseProof,
        }),
      ).toMatchObject({
        status: "rejected",
        reason: "ineligible_before_send",
      });
      expect(shortenedExpiryHarness.fcmFetchStub).not.toHaveBeenCalled();
    });
  });

  describe("R3 payload event_id and resource identifiers", () => {
    it("includes event_id, resource_type, and resource_id for driver-wide incident_hold without platformCode/taskId/orderId", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const suppression = makeIncidentHoldSuppression({ platformCode: null });
      const {
        service,
        auditNotificationService,
        metadataFetchStub,
        fcmFetchStub,
      } = createHarness({
        instructionSource: { suppressions: [suppression] },
      });

      const instruction = deriveIncidentHoldInstruction({ platformCode: null });
      const result = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction,
        requestId: "req-driver-push-001",
      });

      expect(result).toMatchObject({
        status: "accepted",
        reason: null,
        instructionId: instruction.instructionId,
        resourceType: "driver_matching_suppression",
        resourceId: "incident:inc-urgent-001",
        driverId: DRIVER_ID,
        event: "driver.ops_instruction.incident_hold.v1",
        acceptedMessageIds: [FCM_MESSAGE_NAME],
        invalidatedDevices: [],
      });
      expect(result.eventId).toMatch(/^evt:[0-9a-f]{32}$/);

      expect(metadataFetchStub).toHaveBeenCalledTimes(1);
      expect(fcmFetchStub).toHaveBeenCalledTimes(1);
      const [url, init] = fcmFetchStub.mock.calls[0]!;
      expect(url).toBe(
        "https://fcm.googleapis.com/v1/projects/drts-driver-test/messages:send",
      );
      expect(init?.redirect).toBe("error");
      expect(init?.method).toBe("POST");

      const body = JSON.parse(String(init?.body)).message;
      expect(body.token).toBe(DEVICE_TOKEN);
      expect(body.notification).toEqual({
        title: "緊急營運指示",
        body: "系統已發出緊急營運指示，請立即開啟司機 App 確認",
      });
      expect(Object.keys(body.data).sort()).toEqual(
        [
          "effective_at",
          "event",
          "event_id",
          "expires_at",
          "instruction_id",
          "kind",
          "resource_id",
          "resource_type",
          "severity",
        ].sort(),
      );
      expect(body.data.event_id).toBe(result.eventId);
      expect(body.data.resource_type).toBe("driver_matching_suppression");
      expect(body.data.resource_id).toBe("incident:inc-urgent-001");
      expect(body.android).toEqual({
        priority: "high",
        ttl: "120s",
        collapse_key: instruction.instructionId,
      });
      expect(body.apns.headers).toEqual({
        "apns-priority": "10",
        "apns-expiration": String(
          Math.floor(Date.parse(instruction.expiresAt!) / 1000),
        ),
        "apns-collapse-id": instruction.instructionId,
      });

      assertNoSensitiveLeaks(result);
      assertNoSensitiveLeaks(auditNotificationService.listAuditLogs());
    });

    it("falls back to driver_ops_instruction resource for direct critical contact_ops without task/order/platform", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const nowIso = new Date().toISOString();
      const contactOps: DriverOpsInstruction = {
        instructionId: "inst:contact_ops:99",
        kind: "contact_ops",
        severity: "critical",
        title: "Contact Ops",
        message: SENSITIVE_INSTRUCTION_NOTE,
        driverId: DRIVER_ID,
        effectiveAt: nowIso,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        availableActions: [],
      };
      const { service, fcmFetchStub } = createHarness({
        instructionSource: {},
        directInstructions: [contactOps],
      });
      const result = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: contactOps,
      });
      expect(result).toMatchObject({
        status: "accepted",
        resourceType: "driver_ops_instruction",
        resourceId: "inst:contact_ops:99",
      });
      const data = JSON.parse(String(fcmFetchStub.mock.calls[0]![1]?.body))
        .message.data;
      expect(data.event_id).toMatch(/^evt:[0-9a-f]{32}$/);
      expect(data.resource_type).toBe("driver_ops_instruction");
      expect(data.resource_id).toBe("inst:contact_ops:99");
      assertNoSensitiveLeaks(data);
    });

    it("generates distinct event_id values when the same instructionId recurs at different times", () => {
      const nowMs = Date.parse("2026-12-20T12:00:00.000Z");
      const t1 = new Date(nowMs - 10_000).toISOString();
      const t2 = new Date(nowMs - 1_000).toISOString();
      const p1 = makeOnlinePresence({ updatedAt: t1, lastOnlineAt: t1 });
      const p2 = makeOnlinePresence({ updatedAt: t2, lastOnlineAt: t2 });
      const [i1] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        nowIso: t1,
        presences: [p1],
      });
      const [i2] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        nowIso: t2,
        presences: [p2],
      });

      const e1 = evaluateUrgentDriverOpsInstruction(i1, {
        nowMs,
        presences: [p1],
      });
      const e2 = evaluateUrgentDriverOpsInstruction(i2, {
        nowMs,
        presences: [p2],
      });

      expect(e1.eligible).toBe(true);
      expect(e2.eligible).toBe(true);
      if (e1.eligible && e2.eligible) {
        expect(e1.message.data.instruction_id).toBe(
          e2.message.data.instruction_id,
        );
        expect(e1.message.data.resource_type).toBe("driver_platform_presence");
        expect(e1.message.data.resource_id).toBe("platform:uber");
        expect(e1.message.data.event_id).not.toBe(e2.message.data.event_id);
      }
    });

    it("preserves safe explicit eventId and rejects unsafe eventId with zero IO", async () => {
      const { service, defaultInstruction, fcmFetchStub, metadataFetchStub } =
        createHarness();
      const instruction = defaultInstruction;

      const rejected = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction,
        eventId: "bad event id with spaces",
      });
      expect(rejected).toMatchObject({
        status: "rejected",
        reason: "instruction_not_eligible",
      });
      expect(metadataFetchStub).not.toHaveBeenCalled();
      expect(fcmFetchStub).not.toHaveBeenCalled();

      const accepted = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction,
        eventId: "evt-explicit-001",
      });
      expect(accepted).toMatchObject({
        status: "accepted",
        eventId: "evt-explicit-001",
      });
      const data = JSON.parse(String(fcmFetchStub.mock.calls[0]![1]?.body))
        .message.data;
      expect(data.event_id).toBe("evt-explicit-001");
    });

    it("hashes long instructionId values to stay within APNs/FCM 64-byte collapse ID limits", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const longId = `inst:suppression:${"a".repeat(90)}`;
      const longInstruction: DriverOpsInstruction = {
        ...deriveIncidentHoldInstruction(),
        instructionId: longId,
      };
      const { service, fcmFetchStub } = createHarness({
        instructionSource: {},
        directInstructions: [longInstruction],
      });

      const result = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: longInstruction,
      });

      expect(result.status).toBe("accepted");
      const body = JSON.parse(
        String(fcmFetchStub.mock.calls[0]![1]?.body),
      ).message;
      expect(body.android.collapse_key.length).toBeLessThanOrEqual(64);
      expect(body.apns.headers["apns-collapse-id"]).toBe(
        body.android.collapse_key,
      );
      expect(body.android.collapse_key).toMatch(/^inst:[0-9a-f]{59}$/);
    });
  });

  describe("late pre-send revalidation and cloud deadline", () => {
    it("aborts send when device binding is revoked while waiting on metadata token", async () => {
      const reachedMetadata = deferred<void>();
      const releaseMetadata = deferred<void>();
      const {
        service,
        defaultInstruction,
        driverProfileService,
        fcmFetchStub,
      } = createHarness({
        metadataFetch: async () => {
          reachedMetadata.resolve();
          await releaseMetadata.promise;
          return Response.json(
            {
              token_type: "Bearer",
              access_token: ACCESS_TOKEN,
              expires_in: 3600,
            },
            { headers: { "Metadata-Flavor": "Google" } },
          );
        },
      });

      const pending = service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: defaultInstruction,
      });

      await reachedMetadata.promise;
      driverProfileService!.recordDeviceBindingRevocation(
        DRIVER_ID,
        BINDING_ID,
        new Date().toISOString(),
      );
      releaseMetadata.resolve();

      const result = await pending;
      expect(result).toMatchObject({
        status: "rejected",
        reason: "ineligible_before_send",
        acceptedMessageIds: [],
      });
      expect(result.outcomes[0]?.kind).toBe("ineligible");
      expect(fcmFetchStub).not.toHaveBeenCalled();
    });

    it("aborts send when revalidateInstruction returns false", async () => {
      const { service, defaultInstruction, fcmFetchStub } = createHarness();
      const revokedInstructionResult = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: defaultInstruction,
        revalidateInstruction: async () => false,
      });
      expect(revokedInstructionResult).toMatchObject({
        status: "rejected",
        reason: "ineligible_before_send",
      });
      expect(fcmFetchStub).not.toHaveBeenCalled();
    });

    it("deducts validation time from TTL and rejects if expired during validation", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const suppression60 = makeIncidentHoldSuppression({
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      const { service, fcmFetchStub, setInstructionSource } = createHarness({
        instructionSource: { suppressions: [suppression60] },
      });
      const instruction60 = deriveIncidentHoldInstruction({
        expiresAt: suppression60.expiresAt ?? null,
      });

      const delivered = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: instruction60,
        revalidateInstruction: async () => {
          vi.setSystemTime(Date.now() + 7_000);
          return true;
        },
      });
      expect(delivered.status).toBe("accepted");
      const body = JSON.parse(
        String(fcmFetchStub.mock.calls[0]![1]?.body),
      ).message;
      expect(body.android.ttl).toBe("53s");

      fcmFetchStub.mockClear();
      const suppression30 = makeIncidentHoldSuppression({
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      });
      setInstructionSource({ suppressions: [suppression30] });
      const instruction30 = deriveIncidentHoldInstruction({
        expiresAt: suppression30.expiresAt ?? null,
      });

      const expiredDuringValidation = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: instruction30,
        revalidateInstruction: async () => {
          vi.setSystemTime(Date.now() + 31_000);
          return true;
        },
      });
      expect(expiredDuringValidation).toMatchObject({
        status: "rejected",
        reason: "instruction_expired",
      });
      expect(fcmFetchStub).not.toHaveBeenCalled();
    });

    it("bounds stalled metadata, validation, and FCM POST at deadline without leaking tokens", async () => {
      vi.useFakeTimers();
      const stalledMetadata = deferred<Response>();
      const metadataHarness = createHarness({
        metadataFetch: () => stalledMetadata.promise,
      });
      const validateSpy = vi.fn(async () => true);
      const pendingMetadata = metadataHarness.service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: metadataHarness.defaultInstruction,
        revalidateInstruction: validateSpy,
      });
      await vi.advanceTimersByTimeAsync(10_001);
      const metadataTimeoutResult = await pendingMetadata;
      expect(metadataTimeoutResult).toMatchObject({
        status: "failed",
        reason: "provider_transient_error",
      });
      stalledMetadata.resolve(
        Response.json(
          {
            token_type: "Bearer",
            access_token: ACCESS_TOKEN,
            expires_in: 3600,
          },
          { headers: { "Metadata-Flavor": "Google" } },
        ),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(validateSpy).not.toHaveBeenCalled();
      expect(metadataHarness.fcmFetchStub).not.toHaveBeenCalled();

      const stalledValidation = deferred<boolean>();
      const validationHarness = createHarness();
      const pendingValidation = validationHarness.service.sendUrgentInstruction(
        {
          driverId: DRIVER_ID,
          instruction: validationHarness.defaultInstruction,
          revalidateInstruction: () => stalledValidation.promise,
        },
      );
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await pendingValidation).toMatchObject({
        status: "failed",
        reason: "provider_transient_error",
      });
      stalledValidation.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(validationHarness.fcmFetchStub).not.toHaveBeenCalled();

      const postHarness = createHarness({
        fcmFetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new Error(`aborted ${DEVICE_TOKEN} ${ACCESS_TOKEN}`));
            });
          }),
      });
      const pendingPost = postHarness.service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: postHarness.defaultInstruction,
      });
      await vi.advanceTimersByTimeAsync(10_001);
      const postResult = await pendingPost;
      expect(postResult).toMatchObject({
        status: "failed",
        reason: "provider_transient_error",
      });
      expect(postResult.outcomes[0]?.errorCode).toBe("TRANSPORT_ERROR");
      assertNoSensitiveLeaks(postResult);
      assertNoSensitiveLeaks(
        postHarness.auditNotificationService.listAuditLogs(),
      );
    });
  });

  describe("FCM error classification and invalid device handling", () => {
    it.each([
      [
        404,
        "NOT_FOUND",
        [fcmError("UNREGISTERED")],
        "invalid",
        "rejected",
        "no_active_device",
      ],
      [
        404,
        "NOT_FOUND",
        [],
        "configuration_blocked",
        "blocked",
        "configuration_blocked",
      ],
      [
        400,
        "INVALID_ARGUMENT",
        [fcmError("INVALID_ARGUMENT")],
        "invalid",
        "rejected",
        "no_active_device",
      ],
      [
        400,
        "INVALID_ARGUMENT",
        [badField("message.token")],
        "invalid",
        "rejected",
        "no_active_device",
      ],
      [
        400,
        "INVALID_ARGUMENT",
        [badField("message.data")],
        "configuration_blocked",
        "blocked",
        "configuration_blocked",
      ],
      [
        403,
        "PERMISSION_DENIED",
        [fcmError("SENDER_ID_MISMATCH")],
        "invalid",
        "rejected",
        "no_active_device",
      ],
      [
        403,
        "PERMISSION_DENIED",
        [],
        "credential_rejected",
        "blocked",
        "credential_rejected",
      ],
      [
        401,
        "UNAUTHENTICATED",
        [],
        "credential_rejected",
        "blocked",
        "credential_rejected",
      ],
      [
        401,
        "UNAUTHENTICATED",
        [fcmError("THIRD_PARTY_AUTH_ERROR")],
        "credential_rejected",
        "blocked",
        "credential_rejected",
      ],
      [
        429,
        "RESOURCE_EXHAUSTED",
        [fcmError("QUOTA_EXCEEDED")],
        "transient",
        "failed",
        "provider_transient_error",
      ],
      [500, "INTERNAL", [], "transient", "failed", "provider_transient_error"],
      [
        503,
        "UNAVAILABLE",
        [],
        "transient",
        "failed",
        "provider_transient_error",
      ],
    ])(
      "classifies HTTP %s %s %j as %s without leaking sensitive values",
      async (
        status,
        code,
        details,
        expectedKind,
        expectedStatus,
        expectedReason,
      ) => {
        const invalidated: DriverPushDeviceInvalidationEvent[] = [];
        const { service, defaultInstruction, auditNotificationService } =
          createHarness({
            fcmFetch: async () =>
              Response.json(
                {
                  error: {
                    status: code,
                    message: `${DEVICE_TOKEN} ${ACCESS_TOKEN}`,
                    details,
                  },
                },
                { status: status as number },
              ),
          });

        const result = await service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: defaultInstruction,
          onDeviceInvalidated: async (event) => {
            invalidated.push(event);
          },
        });

        expect(result.status).toBe(expectedStatus);
        expect(result.reason).toBe(expectedReason);
        expect(result.outcomes[0]?.kind).toBe(expectedKind);
        if (expectedKind === "invalid") {
          expect(invalidated).toHaveLength(1);
          expect(invalidated[0]).toMatchObject({
            driverId: DRIVER_ID,
            bindingId: BINDING_ID,
            deviceId: DEVICE_ID,
            tokenSha256: sha256Hex(DEVICE_TOKEN),
            reason: "provider_invalid",
          });
          assertNoSensitiveLeaks(invalidated);
        } else {
          expect(invalidated).toHaveLength(0);
        }
        assertNoSensitiveLeaks(result);
        assertNoSensitiveLeaks(auditNotificationService.listAuditLogs());
      },
    );

    it("delivers to valid second device while invalidating unregistered first device", async () => {
      const {
        service,
        defaultInstruction,
        auditNotificationService,
        invalidateTarget,
      } = createHarness({
        bindPrimary: true,
        bindSecondary: true,
        targets: [
          makeActiveTarget(),
          makeActiveTarget({
            bindingId: SECOND_BINDING_ID,
            deviceId: SECOND_DEVICE_ID,
            token: SECOND_DEVICE_TOKEN,
            platform: "android",
          }),
        ],
        fcmFetch: async (_url, init) => {
          const parsed = JSON.parse(String(init?.body));
          if (parsed.message.token === DEVICE_TOKEN) {
            return Response.json(
              {
                error: {
                  status: "NOT_FOUND",
                  details: [fcmError("UNREGISTERED")],
                },
              },
              { status: 404 },
            );
          }
          return Response.json({ name: SECOND_FCM_MESSAGE_NAME });
        },
      });

      const result = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: defaultInstruction,
      });

      expect(result).toMatchObject({
        status: "accepted",
        reason: null,
        acceptedMessageIds: [SECOND_FCM_MESSAGE_NAME],
      });
      expect(invalidateTarget).toHaveBeenCalledTimes(1);
      expect(result.invalidatedDevices).toEqual([
        {
          driverId: DRIVER_ID,
          bindingId: BINDING_ID,
          deviceId: DEVICE_ID,
          tokenSha256: sha256Hex(DEVICE_TOKEN),
          reason: "provider_invalid",
          errorCode: "UNREGISTERED",
        },
      ]);
      assertNoSensitiveLeaks(result);
      assertNoSensitiveLeaks(auditNotificationService.listAuditLogs());
    });

    it("enforces minimum Retry-After for 429 and parses Retry-After for 503", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const rateLimited = createHarness({
        fcmFetch: async () =>
          Response.json({}, { status: 429, headers: { "Retry-After": "12" } }),
      });
      expect(
        await rateLimited.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: deriveIncidentHoldInstruction(),
        }),
      ).toMatchObject({
        status: "failed",
        reason: "provider_transient_error",
        retryAfterSeconds: 60,
      });

      const dateRetry = createHarness({
        fcmFetch: async () =>
          Response.json(
            {},
            {
              status: 503,
              headers: { "Retry-After": "Sun, 20 Dec 2026 12:02:00 GMT" },
            },
          ),
      });
      expect(
        await dateRetry.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: deriveIncidentHoldInstruction(),
        }),
      ).toMatchObject({
        status: "failed",
        reason: "provider_transient_error",
        retryAfterSeconds: 120,
      });
    });

    it("rejects malformed 200 ACK and cancels oversized responses", async () => {
      const malformed = createHarness({
        fcmFetch: async () => Response.json({ name: `bad-${DEVICE_TOKEN}` }),
      });
      const malformedResult = await malformed.service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: malformed.defaultInstruction,
      });
      expect(malformedResult).toMatchObject({
        status: "failed",
        reason: "provider_internal_error",
      });
      assertNoSensitiveLeaks(malformedResult);

      const cancel = vi.fn();
      const oversized = createHarness({
        fcmFetch: async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(17_000));
              },
              cancel,
            }),
          ),
      });
      const oversizedResult = await oversized.service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: oversized.defaultInstruction,
      });
      expect(oversizedResult).toMatchObject({
        status: "failed",
        reason: "provider_internal_error",
      });
      expect(cancel).toHaveBeenCalled();
    });

    it("rejects 200 ACK that echoes accessToken without leaking sensitive values", async () => {
      const echoed = createHarness({
        fcmFetch: async () =>
          Response.json({
            name: `projects/drts-driver-test/messages/${ACCESS_TOKEN}`,
          }),
      });
      const result = await echoed.service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: echoed.defaultInstruction,
      });
      expect(result).toMatchObject({
        status: "failed",
        reason: "provider_internal_error",
      });
      assertNoSensitiveLeaks(result);
      assertNoSensitiveLeaks(echoed.auditNotificationService.listAuditLogs());
    });
  });

  describe("R3 no-task/no-order device_rebind_required identification", () => {
    it("emits driver_ops_instruction resource and distinct event_id across recurrences", async () => {
      const nowMs = Date.parse("2026-12-20T12:00:00.000Z");
      const first: DriverOpsInstruction = {
        instructionId: "inst:device_rebind_required:drv-demo-001",
        kind: "device_rebind_required",
        severity: "critical",
        title: "Device rebind required",
        message: SENSITIVE_INSTRUCTION_NOTE,
        driverId: DRIVER_ID,
        effectiveAt: new Date(nowMs - 10_000).toISOString(),
        expiresAt: new Date(nowMs + 120_000).toISOString(),
        availableActions: [],
      };
      const second: DriverOpsInstruction = {
        ...first,
        effectiveAt: new Date(nowMs - 1_000).toISOString(),
        expiresAt: new Date(nowMs + 180_000).toISOString(),
      };
      const e1 = evaluateUrgentDriverOpsInstruction(first, { nowMs });
      const e2 = evaluateUrgentDriverOpsInstruction(second, { nowMs });
      expect(e1.eligible).toBe(true);
      expect(e2.eligible).toBe(true);
      if (e1.eligible && e2.eligible) {
        expect(e1.message.data.resource_type).toBe("driver_ops_instruction");
        expect(e1.message.data.resource_id).toBe(first.instructionId);
        expect(e1.message.data.event_id).toMatch(/^evt:[0-9a-f]{32}$/);
        expect(e2.message.data.event_id).toMatch(/^evt:[0-9a-f]{32}$/);
        expect(e1.message.data.event_id).not.toBe(e2.message.data.event_id);
        expect(e1.message.data.task_id).toBeUndefined();
        expect(e1.message.data.order_id).toBeUndefined();
      }
    });
  });

  describe("R4 shared FCM v1 transport parity and single entry point", () => {
    it("routes both passenger and driver providers exclusively through fcm-v1-transport", () => {
      const apiSrcRoot = path.resolve(__dirname, "../../src");
      const passengerSource = readFileSync(
        path.join(apiSrcRoot, "modules/multi-taxi/fcm-push.provider.ts"),
        "utf8",
      );
      const driverSource = readFileSync(
        path.join(apiSrcRoot, "modules/driver-profile/driver-push.provider.ts"),
        "utf8",
      );

      for (const source of [passengerSource, driverSource]) {
        expect(source).toContain("sendFcmV1Message");
        expect(source).toContain("../../common/google-cloud/fcm-v1-transport");
        expect(source).not.toContain("fcm.googleapis.com/v1/");
        expect(source).not.toContain("readCloudBody");
        expect(source).not.toContain("withCloudDeadline");
        expect(source).not.toContain("class LateValidationFailure");
        expect(source).not.toContain("SAFE_CODES");
      }
    });

    it("keeps provider flags isolated while classifying every FCM error identically", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const nowMs = Date.now();
      const expiresAt = new Date(nowMs + 60_000).toISOString();

      const passengerMessage: FirstPartyPushMessage = {
        notification: { title: "乘車通知", body: "請查看最新乘車資訊" },
        data: {
          notification_id: "n-parity-1",
          event: "passenger.eta_changed.v1",
          ride_ref: "r-parity-1",
          event_sequence: "1",
          expires_at: expiresAt,
        },
      };
      const driverEval = evaluateUrgentDriverOpsInstruction(
        deriveIncidentHoldInstruction({ expiresAt }),
        { nowMs },
      );
      expect(driverEval.eligible).toBe(true);
      const driverMessage = driverEval.eligible
        ? driverEval.message
        : ({} as DriverUrgentPushMessage);

      vi.stubEnv("PASSENGER_PUSH_FIRST_PARTY_ENABLED", "true");
      vi.stubEnv("PASSENGER_PUSH_FCM_PROJECT_ID", "pax-parity-proj");
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "false");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, "drv-parity-proj");

      const isolatedPassenger = new FcmFirstPartyPushProvider(
        { accessToken: vi.fn(), identityToken: vi.fn() },
        vi.fn(),
      );
      const isolatedDriver = new FcmDriverPushProvider(
        { accessToken: vi.fn(), identityToken: vi.fn() },
        vi.fn(),
      );
      expect(isolatedPassenger.isConfigured()).toBe(true);
      expect(isolatedDriver.isConfigured()).toBe(false);

      vi.stubEnv("PASSENGER_PUSH_FIRST_PARTY_ENABLED", "false");
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      expect(isolatedPassenger.isConfigured()).toBe(false);
      expect(isolatedDriver.isConfigured()).toBe(true);

      vi.stubEnv("PASSENGER_PUSH_FIRST_PARTY_ENABLED", "true");
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");

      const responses: Array<() => Response> = [
        () =>
          Response.json(
            {
              error: {
                status: "NOT_FOUND",
                message: `${DEVICE_TOKEN} ${ACCESS_TOKEN}`,
                details: [fcmError("UNREGISTERED")],
              },
            },
            { status: 404 },
          ),
        () =>
          Response.json(
            {
              error: {
                status: "INVALID_ARGUMENT",
                details: [fcmError("INVALID_ARGUMENT")],
              },
            },
            { status: 400 },
          ),
        () =>
          Response.json(
            {
              error: {
                status: "INVALID_ARGUMENT",
                details: [badField("message.token")],
              },
            },
            { status: 400 },
          ),
        () =>
          Response.json(
            {
              error: {
                status: "INVALID_ARGUMENT",
                details: [badField("message.data")],
              },
            },
            { status: 400 },
          ),
        () =>
          Response.json(
            {
              error: {
                status: "PERMISSION_DENIED",
                details: [fcmError("SENDER_ID_MISMATCH")],
              },
            },
            { status: 403 },
          ),
        () =>
          Response.json(
            { error: { status: "PERMISSION_DENIED", details: [] } },
            { status: 403 },
          ),
        () =>
          Response.json(
            { error: { status: "UNAUTHENTICATED", details: [] } },
            { status: 401 },
          ),
        () =>
          Response.json(
            {
              error: {
                status: "UNAUTHENTICATED",
                details: [fcmError("THIRD_PARTY_AUTH_ERROR")],
              },
            },
            { status: 401 },
          ),
        () =>
          Response.json(
            { error: { status: "RESOURCE_EXHAUSTED", details: [] } },
            { status: 429, headers: { "Retry-After": "10" } },
          ),
        () =>
          Response.json(
            { error: { status: "UNAVAILABLE", details: [] } },
            {
              status: 503,
              headers: { "Retry-After": "Sun, 20 Dec 2026 12:03:00 GMT" },
            },
          ),
        () => Response.json({ name: `bad-${ACCESS_TOKEN}` }),
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(17_000));
              },
            }),
          ),
      ];

      for (const makeResponse of responses) {
        const tokens = {
          accessToken: vi.fn(async () => ACCESS_TOKEN),
          identityToken: vi.fn(),
        };
        const paxProvider = new FcmFirstPartyPushProvider(
          tokens,
          vi.fn(async () => makeResponse()),
        );
        const drvProvider = new FcmDriverPushProvider(
          tokens,
          vi.fn(async () => makeResponse()),
        );
        const target = { deviceId: DEVICE_ID, token: DEVICE_TOKEN };
        const paxResult = await paxProvider.send(
          passengerMessage,
          target,
          async () => true,
        );
        const drvResult = await drvProvider.send(
          driverMessage,
          target,
          async () => true,
        );
        expect(drvResult).toEqual(paxResult);
        assertNoSensitiveLeaks(paxResult);
        assertNoSensitiveLeaks(drvResult);
      }
    });

    it("propagates late-validation domain errors unchanged across FcmDriverPushProvider", async () => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, "drv-parity-proj");
      const domainError = new Error("authority_fence_lost");
      const fcmFetch = vi.fn();
      const provider = new FcmDriverPushProvider(
        {
          accessToken: vi.fn(async () => ACCESS_TOKEN),
          identityToken: vi.fn(),
        },
        fcmFetch,
      );
      const evaluation = evaluateUrgentDriverOpsInstruction(
        deriveIncidentHoldInstruction(),
        { nowMs: Date.now() },
      );
      expect(evaluation.eligible).toBe(true);
      await expect(
        provider.send(
          evaluation.eligible
            ? evaluation.message
            : ({} as DriverUrgentPushMessage),
          { deviceId: DEVICE_ID, token: DEVICE_TOKEN },
          async () => {
            throw domainError;
          },
        ),
      ).rejects.toBe(domainError);
      expect(fcmFetch).not.toHaveBeenCalled();
    });

    it("aborts stalled response body read at deadline with TRANSPORT_ERROR and zero leaks", async () => {
      vi.useFakeTimers();
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, "drv-parity-proj");
      const cancel = vi.fn(async () => undefined);
      const provider = new FcmDriverPushProvider(
        {
          accessToken: vi.fn(async () => ACCESS_TOKEN),
          identityToken: vi.fn(),
        },
        vi.fn(
          async () =>
            new Response(
              new ReadableStream({
                pull() {
                  return new Promise(() => undefined);
                },
                cancel,
              }),
              { status: 200 },
            ),
        ),
      );
      const evaluation = evaluateUrgentDriverOpsInstruction(
        deriveIncidentHoldInstruction(),
        { nowMs: Date.now() },
      );
      expect(evaluation.eligible).toBe(true);
      const pending = provider.send(
        evaluation.eligible
          ? evaluation.message
          : ({} as DriverUrgentPushMessage),
        { deviceId: DEVICE_ID, token: DEVICE_TOKEN },
        async () => true,
      );
      await vi.advanceTimersByTimeAsync(10_001);
      const result = await pending;
      expect(result).toEqual({
        kind: "transient",
        errorCode: "TRANSPORT_ERROR",
      });
      expect(cancel).toHaveBeenCalled();
      assertNoSensitiveLeaks(result);
    });
  });

  describe("Round 2 regressions (R1b, R2a, R2b, R3a, R3b)", () => {
    it("R1b: enforces single final combined binding+token authority check with zero post-await DB queries", async () => {
      for (const scenario of [
        "control_unchanged",
        "rotate_during_final_db_read",
        "invalidate_during_final_db_read",
        "final_read_revoked_binding",
        "omitted_binding_authority",
      ] as const) {
        const nowMs = Date.now();
        const hold = makeIncidentHoldSuppression({
          createdAt: new Date(nowMs - 5_000).toISOString(),
          expiresAt: new Date(nowMs + 120_000).toISOString(),
        });
        const [instruction] = deriveDriverOpsInstructions({
          driverId: DRIVER_ID,
          suppressions: [hold],
          nowIso: new Date(nowMs).toISOString(),
        });

        let currentTarget: DriverPushDeviceTarget = makeActiveTarget();
        let dbReads = 0;
        let dbReadsAfterFindResolved = 0;
        let findResolved = false;

        const db = {
          isEnabled: () => true,
          query: async () => {
            dbReads += 1;
            if (findResolved) {
              dbReadsAfterFindResolved += 1;
            }
            if (scenario === "final_read_revoked_binding" && dbReads >= 2) {
              return {
                rows: [
                  {
                    record: makeDriverProfileRecord(
                      "revoked",
                      new Date(nowMs).toISOString(),
                    ),
                  },
                ],
              };
            }
            if (scenario === "rotate_during_final_db_read" && dbReads === 2) {
              currentTarget = makeActiveTarget({ token: ROTATED_DEVICE_TOKEN });
            }
            if (
              scenario === "invalidate_during_final_db_read" &&
              dbReads === 2
            ) {
              currentTarget = makeActiveTarget({ status: "invalidated" });
            }
            return {
              rows: [
                {
                  record: makeDriverProfileRecord(
                    "active",
                    new Date(nowMs).toISOString(),
                  ),
                },
              ],
            };
          },
        } as unknown as DatabaseService;

        const profileRepo = new DriverProfileRepository(db);
        const auditService = new AuditNotificationService();
        const profileService = new DriverProfileService(
          auditService,
          profileRepo,
        );
        const metadataFetchStub = vi.fn<typeof fetch>(async () =>
          Response.json(
            {
              token_type: "Bearer",
              access_token: ACCESS_TOKEN,
              expires_in: 3600,
            },
            { headers: { "Metadata-Flavor": "Google" } },
          ),
        );
        const fcmFetchStub = vi.fn<typeof fetch>(async () =>
          Response.json({ name: FCM_MESSAGE_NAME }),
        );
        const service = new DriverPushService(
          new FcmDriverPushProvider(
            new GoogleMetadataTokens(metadataFetchStub),
            fcmFetchStub,
          ),
          profileService,
          auditService,
          {
            resolveActiveTargets: async () => [currentTarget],
            findTargetForValidation: async () => {
              // Single combined DB-backed lookup reading profile binding + device token together.
              await profileService.prepareProfileAuthority(DRIVER_ID);
              const profile = profileService.findProfileForDriver(DRIVER_ID);
              const binding = profile?.deviceBindings.find(
                (entry) =>
                  entry.bindingId === BINDING_ID &&
                  entry.deviceId === DEVICE_ID,
              );
              findResolved = true;
              if (scenario === "omitted_binding_authority") {
                return {
                  ...currentTarget,
                } as unknown as DriverPushValidatedDeviceTarget;
              }
              if (!binding) {
                return null;
              }
              return {
                ...currentTarget,
                binding: {
                  bindingId: binding.bindingId,
                  deviceId: binding.deviceId,
                  status: binding.status === "active" ? "active" : "revoked",
                  revokedAt: binding.revokedAt,
                },
              };
            },
          },
          {
            resolveCurrentInstructionState: async () => ({
              instruction: instruction!,
            }),
          },
        );

        const result = await service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: instruction!,
        });

        expect(dbReadsAfterFindResolved, scenario).toBe(0);
        expect(metadataFetchStub, scenario).toHaveBeenCalledTimes(1);
        if (scenario === "control_unchanged") {
          expect(result, scenario).toMatchObject({
            status: "accepted",
            reason: null,
          });
          expect(fcmFetchStub, scenario).toHaveBeenCalledTimes(1);
        } else {
          expect(result, scenario).toMatchObject({
            status: "rejected",
            reason: "ineligible_before_send",
            acceptedMessageIds: [],
          });
          expect(fcmFetchStub, scenario).not.toHaveBeenCalled();
        }
      }
    });

    it("R2a: delivers owned proof_required regardless of trip age while honoring eventOccurredAt and explicit expiry", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      for (const minutesAgo of [1, 10, 70]) {
        const ownedTask = {
          taskId: `task-owned-age-${minutesAgo}m`,
          orderId: `order-owned-age-${minutesAgo}m`,
          driverId: DRIVER_ID,
          sourcePlatform: null,
          status: "proof_pending",
          acceptedAt: new Date(nowMs - minutesAgo * 60_000).toISOString(),
          startedAt: new Date(nowMs - minutesAgo * 60_000).toISOString(),
        } as DriverTaskRecord;
        const [instruction] = deriveDriverOpsInstructions({
          driverId: DRIVER_ID,
          ownedTasks: [ownedTask],
          nowIso,
        });
        const harness = createHarness({
          instructionSource: { nowIso, ownedTasks: [ownedTask] },
        });
        const result = await harness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: instruction!,
        });
        expect(result, `started ${minutesAgo}m ago`).toMatchObject({
          status: "accepted",
          reason: null,
          resourceType: "driver_task",
          resourceId: ownedTask.taskId,
        });
        expect(harness.fcmFetchStub).toHaveBeenCalledTimes(1);
      }

      const oldTask = {
        taskId: "task-owned-occ-70m",
        orderId: "order-owned-occ-70m",
        driverId: DRIVER_ID,
        sourcePlatform: null,
        status: "proof_pending",
        acceptedAt: new Date(nowMs - 70 * 60_000).toISOString(),
        startedAt: new Date(nowMs - 70 * 60_000).toISOString(),
      } as DriverTaskRecord;
      const [oldProofInst] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        ownedTasks: [oldTask],
        nowIso,
      });

      const occCases = [
        {
          label: "fresh eventOccurredAt 10s ago",
          eventOccurredAt: new Date(nowMs - 10_000).toISOString(),
          status: "accepted",
          reason: null,
          posts: 1,
        },
        {
          label: "stale eventOccurredAt 10m ago",
          eventOccurredAt: new Date(nowMs - 600_000).toISOString(),
          status: "rejected",
          reason: "instruction_expired",
          posts: 0,
        },
        {
          label: "future eventOccurredAt 10s ahead",
          eventOccurredAt: new Date(nowMs + 10_000).toISOString(),
          status: "rejected",
          reason: "instruction_not_yet_effective",
          posts: 0,
        },
      ] as const;

      for (const c of occCases) {
        const harness = createHarness({
          instructionResolver: {
            resolveCurrentInstructionState: async () => ({
              instruction: oldProofInst!,
              eventOccurredAt: c.eventOccurredAt,
            }),
          },
        });
        const res = await harness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: oldProofInst!,
        });
        expect(res, c.label).toMatchObject({
          status: c.status,
          reason: c.reason,
        });
        expect(harness.fcmFetchStub, c.label).toHaveBeenCalledTimes(c.posts);
      }

      // Explicit expired expiresAt on proof_required stays rejected with zero HTTP.
      const expiredProof: DriverOpsInstruction = {
        ...oldProofInst!,
        expiresAt: new Date(nowMs - 1_000).toISOString(),
      };
      const expiredHarness = createHarness({
        instructionResolver: {
          resolveCurrentInstructionState: async () => ({
            instruction: expiredProof,
          }),
        },
      });
      expect(
        await expiredHarness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: expiredProof,
        }),
      ).toMatchObject({ status: "rejected", reason: "instruction_expired" });
      expect(expiredHarness.metadataFetchStub).not.toHaveBeenCalled();
      expect(expiredHarness.fcmFetchStub).not.toHaveBeenCalled();

      // Already completed owned task stays rejected with zero HTTP.
      const completedHarness = createHarness({
        instructionSource: {
          nowIso,
          ownedTasks: [{ ...oldTask, status: "completed" }],
        },
      });
      expect(
        await completedHarness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: oldProofInst!,
        }),
      ).toMatchObject({
        status: "rejected",
        reason: "instruction_not_eligible",
      });
      expect(completedHarness.metadataFetchStub).not.toHaveBeenCalled();
      expect(completedHarness.fcmFetchStub).not.toHaveBeenCalled();

      // Completing during metadata fetch aborts with zero POST.
      const completingHarness = createHarness({
        instructionSource: { nowIso, ownedTasks: [oldTask] },
        metadataFetch: async () => {
          completingHarness.setInstructionSource({
            nowIso,
            ownedTasks: [{ ...oldTask, status: "completed" }],
          });
          return Response.json(
            {
              token_type: "Bearer",
              access_token: ACCESS_TOKEN,
              expires_in: 3600,
            },
            { headers: { "Metadata-Flavor": "Google" } },
          );
        },
      });
      expect(
        await completingHarness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: oldProofInst!,
        }),
      ).toMatchObject({
        status: "rejected",
        reason: "ineligible_before_send",
      });
      expect(completingHarness.fcmFetchStub).not.toHaveBeenCalled();
    });

    it("R2b: enforces live heartbeat liveness via PlatformPresenceRepository + PlatformPresenceService.summary for reauth_required", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const scenarios = [
        {
          label: "online fresh 30s heartbeat",
          onlineStatus: "online" as const,
          initialHb: new Date(nowMs - 30_000).toISOString(),
          mutatedHb: undefined as string | null | undefined,
          expectedBlock: null,
          status: "accepted",
          reason: null,
          metaCalls: 1,
          posts: 1,
        },
        {
          label: "busy fresh 30s heartbeat",
          onlineStatus: "busy" as const,
          initialHb: new Date(nowMs - 30_000).toISOString(),
          mutatedHb: undefined as string | null | undefined,
          expectedBlock: "busy",
          status: "accepted",
          reason: null,
          metaCalls: 1,
          posts: 1,
        },
        {
          label: "online stale 360s heartbeat",
          onlineStatus: "online" as const,
          initialHb: new Date(nowMs - 360_000).toISOString(),
          mutatedHb: undefined as string | null | undefined,
          expectedBlock: "heartbeat_expired",
          status: "rejected",
          reason: "instruction_not_eligible",
          metaCalls: 0,
          posts: 0,
        },
        {
          label: "online null heartbeat",
          onlineStatus: "online" as const,
          initialHb: null,
          mutatedHb: undefined as string | null | undefined,
          expectedBlock: "heartbeat_expired",
          status: "rejected",
          reason: "instruction_not_eligible",
          metaCalls: 0,
          posts: 0,
        },
        {
          label: "heartbeat expires 30s -> 360s during metadata fetch",
          onlineStatus: "online" as const,
          initialHb: new Date(nowMs - 30_000).toISOString(),
          mutatedHb: new Date(nowMs - 360_000).toISOString(),
          expectedBlock: null,
          status: "rejected",
          reason: "ineligible_before_send",
          metaCalls: 1,
          posts: 0,
        },
        {
          label: "heartbeat clears 30s -> null during metadata fetch",
          onlineStatus: "online" as const,
          initialHb: new Date(nowMs - 30_000).toISOString(),
          mutatedHb: null,
          expectedBlock: null,
          status: "rejected",
          reason: "ineligible_before_send",
          metaCalls: 1,
          posts: 0,
        },
      ];

      for (const s of scenarios) {
        let currentHb: string | null = s.initialHb;
        const db = {
          isEnabled: () => true,
          query: async (sql: string) => {
            if (sql.includes("phase1_platform_presence")) {
              return {
                rows: [
                  {
                    driver_id: DRIVER_ID,
                    platform_code: "uber",
                    account_id: "acc-uber-1",
                    online_status: s.onlineStatus,
                    eligibility: "eligible",
                    token_expires_at: null,
                    reauth_required: false,
                    last_online_at: new Date(nowMs - 600_000).toISOString(),
                    last_offline_at: null,
                    last_heartbeat_at: currentHb,
                    updated_at: nowIso,
                    record: {},
                  },
                ],
              };
            }
            return { rows: [] };
          },
        } as unknown as DatabaseService;

        const presenceRepo = new PlatformPresenceRepository(db);
        const presenceService = new PlatformPresenceService(presenceRepo);
        const initialSummary = await presenceService.summary(DRIVER_ID);
        expect(initialSummary.ownedDispatchBlock?.reason ?? null, s.label).toBe(
          s.expectedBlock,
        );

        const task = {
          taskId: "task-reauth-live-1",
          orderId: "order-reauth-live-1",
          orderDomain: "forwarded",
          sourcePlatform: "uber",
          requiresReauth: true,
          allowedActions: [],
          updatedAt: nowIso,
        } as unknown as UnifiedDriverTaskView;

        const [reauthInst] = deriveDriverOpsInstructions({
          driverId: DRIVER_ID,
          presences: initialSummary.presences,
          tasks: [task],
          nowIso,
        });

        const harness = createHarness({
          instructionResolver: {
            resolveCurrentInstructionState: async () => {
              const summary = await presenceService.summary(DRIVER_ID);
              const [derived] = deriveDriverOpsInstructions({
                driverId: DRIVER_ID,
                presences: summary.presences,
                tasks: [task],
                nowIso,
              });
              return {
                instruction: derived ?? null,
                presences: summary.presences,
              };
            },
          },
          metadataFetch: async () => {
            if (s.mutatedHb !== undefined) {
              currentHb = s.mutatedHb;
            }
            return Response.json(
              {
                token_type: "Bearer",
                access_token: ACCESS_TOKEN,
                expires_in: 3600,
              },
              { headers: { "Metadata-Flavor": "Google" } },
            );
          },
        });

        const res = await harness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: reauthInst!,
        });
        expect(res, s.label).toMatchObject({
          status: s.status,
          reason: s.reason,
        });
        expect(harness.metadataFetchStub, s.label).toHaveBeenCalledTimes(
          s.metaCalls,
        );
        expect(harness.fcmFetchStub, s.label).toHaveBeenCalledTimes(s.posts);
      }
    });

    it("R3a: binds both lookups to exact event version, expiry, and resource scope without extending stale events", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const nowMs = Date.now();
      const oldTs = new Date(nowMs - 360_000).toISOString();
      const freshMidTs = new Date(nowMs - 60_000).toISOString();
      const newTs = new Date(nowMs - 2_000).toISOString();

      const onlineNow = makeOnlinePresence({
        updatedAt: newTs,
        lastOnlineAt: newTs,
        lastHeartbeatAt: new Date(nowMs - 10_000).toISOString(),
      });
      const [oldReauth] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        presences: [
          makeOnlinePresence({
            updatedAt: oldTs,
            lastOnlineAt: oldTs,
            lastHeartbeatAt: oldTs,
          }),
        ],
        nowIso: oldTs,
      });
      const [midReauth] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        presences: [
          makeOnlinePresence({
            updatedAt: freshMidTs,
            lastOnlineAt: freshMidTs,
            lastHeartbeatAt: new Date(nowMs - 10_000).toISOString(),
          }),
        ],
        nowIso: freshMidTs,
      });
      const [newReauth] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        presences: [onlineNow],
        nowIso: newTs,
      });

      const reauthHarness = createHarness({
        instructionResolver: {
          resolveCurrentInstructionState: async () => ({
            instruction: newReauth!,
            presences: [onlineNow],
          }),
        },
      });
      expect(
        await reauthHarness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: oldReauth!,
          eventId: "evt-old",
        }),
      ).toMatchObject({ status: "rejected", reason: "instruction_expired" });
      expect(reauthHarness.metadataFetchStub).not.toHaveBeenCalled();
      expect(reauthHarness.fcmFetchStub).not.toHaveBeenCalled();

      expect(
        await reauthHarness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: midReauth!,
          eventId: "evt-mid",
        }),
      ).toMatchObject({
        status: "rejected",
        reason: "instruction_not_eligible",
      });
      expect(reauthHarness.metadataFetchStub).not.toHaveBeenCalled();
      expect(reauthHarness.fcmFetchStub).not.toHaveBeenCalled();

      expect(
        await reauthHarness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: newReauth!,
          eventId: "evt-new",
        }),
      ).toMatchObject({ status: "accepted", eventId: "evt-new" });
      expect(reauthHarness.fcmFetchStub).toHaveBeenCalledTimes(1);

      // Explicitly expired hold cannot borrow a fresh hold with the same instructionId.
      const [expiredHold] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        suppressions: [
          makeIncidentHoldSuppression({
            createdAt: new Date(nowMs - 120_000).toISOString(),
            expiresAt: new Date(nowMs - 10_000).toISOString(),
          }),
        ],
        nowIso: new Date(nowMs).toISOString(),
      });
      const [extendedHold] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        suppressions: [
          makeIncidentHoldSuppression({
            createdAt: new Date(nowMs - 5_000).toISOString(),
            expiresAt: new Date(nowMs + 120_000).toISOString(),
          }),
        ],
        nowIso: new Date(nowMs).toISOString(),
      });
      const [freshHold] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        suppressions: [
          makeIncidentHoldSuppression({
            createdAt: new Date(nowMs - 5_000).toISOString(),
            expiresAt: new Date(nowMs + 60_000).toISOString(),
          }),
        ],
        nowIso: new Date(nowMs).toISOString(),
      });
      const holdHarness = createHarness({
        instructionResolver: {
          resolveCurrentInstructionState: async () => ({
            instruction: extendedHold!,
          }),
        },
      });
      expect(
        await holdHarness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: expiredHold!,
          eventId: "evt-old-hold",
        }),
      ).toMatchObject({ status: "rejected", reason: "instruction_expired" });
      expect(
        await holdHarness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: freshHold!,
        }),
      ).toMatchObject({
        status: "rejected",
        reason: "instruction_not_eligible",
      });
      expect(holdHarness.fcmFetchStub).not.toHaveBeenCalled();

      // Resource scope mismatch rejected with zero HTTP.
      const scopedHarness = createHarness({
        instructionResolver: {
          resolveCurrentInstructionState: async () => ({
            instruction: { ...extendedHold!, taskId: "task-other-scope" },
          }),
        },
      });
      expect(
        await scopedHarness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: extendedHold!,
        }),
      ).toMatchObject({
        status: "rejected",
        reason: "instruction_not_eligible",
      });
      expect(scopedHarness.metadataFetchStub).not.toHaveBeenCalled();

      // Version swap during metadata fetch aborts with zero POST.
      let activeVersion = extendedHold!;
      const swapHarness = createHarness({
        instructionResolver: {
          resolveCurrentInstructionState: async () => ({
            instruction: activeVersion,
          }),
        },
        metadataFetch: async () => {
          activeVersion = {
            ...extendedHold!,
            effectiveAt: new Date(nowMs - 1_000).toISOString(),
          };
          return Response.json(
            {
              token_type: "Bearer",
              access_token: ACCESS_TOKEN,
              expires_in: 3600,
            },
            { headers: { "Metadata-Flavor": "Google" } },
          );
        },
      });
      expect(
        await swapHarness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: extendedHold!,
        }),
      ).toMatchObject({
        status: "rejected",
        reason: "ineligible_before_send",
      });
      expect(swapHarness.fcmFetchStub).not.toHaveBeenCalled();
    });

    it("R3b: keeps event_id stable across retries of a 24h incident_hold while changing on genuine reissue", async () => {
      vi.useFakeTimers();
      const baseMs = Date.parse("2026-12-20T12:00:00.000Z");
      vi.setSystemTime(baseMs);
      const baseIso = new Date(baseMs).toISOString();

      const persisted: PersistedDriverMatchingSuppression = {
        sourceKey: "inc-24h-retry",
        driverId: DRIVER_ID,
        active: true,
        reasonCode: "incident",
        expiresAt: new Date(baseMs + 24 * 60 * 60 * 1000).toISOString(),
        liftedAt: null,
        updatedAt: baseIso,
        createdAt: baseIso,
        createdByActorId: "ops-1",
        auditId: "audit-24h-retry",
        reasonMessage: SENSITIVE_INSTRUCTION_NOTE,
      };
      const pub = mapPersistedSuppressionToPublic(persisted, {
        nowMs: baseMs,
        audience: "driver",
      });
      const [inst] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        suppressions: [pub],
        nowIso: baseIso,
      });

      const eval1 = evaluateUrgentDriverOpsInstruction(inst, { nowMs: baseMs });
      const eval2 = evaluateUrgentDriverOpsInstruction(inst, {
        nowMs: baseMs + 1_000,
      });
      expect(eval1.eligible).toBe(true);
      expect(eval2.eligible).toBe(true);
      if (eval1.eligible && eval2.eligible) {
        expect(eval1.message.data.event_id).toBe(eval2.message.data.event_id);
        expect(eval2.message.data.expires_at).not.toBe(
          eval1.message.data.expires_at,
        );
      }

      const harness = createHarness({
        instructionResolver: {
          resolveCurrentInstructionState: async () => ({
            instruction: inst!,
          }),
        },
      });
      const send1 = await harness.service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: inst!,
      });
      vi.setSystemTime(baseMs + 1_000);
      const send2 = await harness.service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: inst!,
      });
      expect(send1.status).toBe("accepted");
      expect(send2.status).toBe("accepted");
      expect(send1.eventId).toBe(send2.eventId);
      const payload1 = JSON.parse(
        String(harness.fcmFetchStub.mock.calls[0]![1]?.body),
      ).message.data;
      const payload2 = JSON.parse(
        String(harness.fcmFetchStub.mock.calls[1]![1]?.body),
      ).message.data;
      expect(payload1.event_id).toBe(payload2.event_id);

      // Genuine reissue (new createdAt/expiresAt) produces a distinct event_id.
      const reissued = mapPersistedSuppressionToPublic(
        {
          ...persisted,
          createdAt: new Date(baseMs + 5_000).toISOString(),
          updatedAt: new Date(baseMs + 5_000).toISOString(),
          expiresAt: new Date(
            baseMs + 5_000 + 24 * 60 * 60 * 1000,
          ).toISOString(),
        },
        { nowMs: baseMs + 5_000, audience: "driver" },
      );
      const [reissuedInst] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        suppressions: [reissued],
        nowIso: new Date(baseMs + 5_000).toISOString(),
      });
      const evalReissued = evaluateUrgentDriverOpsInstruction(reissuedInst, {
        nowMs: baseMs + 5_000,
      });
      expect(evalReissued.eligible).toBe(true);
      if (eval1.eligible && evalReissued.eligible) {
        expect(evalReissued.message.data.event_id).not.toBe(
          eval1.message.data.event_id,
        );
      }

      // Undated proof_required retry stays stable; distinct eventOccurredAt changes event_id.
      const proofInst: DriverOpsInstruction = {
        instructionId: "inst:task:task-proof-id:proof_required",
        kind: "proof_required",
        severity: "warning",
        title: "Completion proof required",
        message: SENSITIVE_INSTRUCTION_NOTE,
        driverId: DRIVER_ID,
        taskId: "task-proof-id",
        orderId: "order-proof-id",
        effectiveAt: new Date(baseMs - 600_000).toISOString(),
        availableActions: [],
      };
      const proofRetry1 = evaluateUrgentDriverOpsInstruction(proofInst, {
        nowMs: baseMs,
      });
      const proofRetry2 = evaluateUrgentDriverOpsInstruction(proofInst, {
        nowMs: baseMs + 1_000,
      });
      const proofOcc1 = evaluateUrgentDriverOpsInstruction(proofInst, {
        nowMs: baseMs,
        eventOccurredAt: new Date(baseMs - 10_000).toISOString(),
      });
      const proofOcc2 = evaluateUrgentDriverOpsInstruction(proofInst, {
        nowMs: baseMs,
        eventOccurredAt: new Date(baseMs - 5_000).toISOString(),
      });
      expect(proofRetry1.eligible && proofRetry2.eligible).toBe(true);
      expect(proofOcc1.eligible && proofOcc2.eligible).toBe(true);
      if (
        proofRetry1.eligible &&
        proofRetry2.eligible &&
        proofOcc1.eligible &&
        proofOcc2.eligible
      ) {
        expect(proofRetry1.message.data.event_id).toBe(
          proofRetry2.message.data.event_id,
        );
        expect(proofOcc1.message.data.event_id).not.toBe(
          proofOcc2.message.data.event_id,
        );
      }
    });
  });

  describe("R5 multi-target pre-credential and instruction-wide invalidation guards", () => {
    function makeTwoTargetList(): DriverPushDeviceTarget[] {
      return [
        makeActiveTarget(),
        makeActiveTarget({
          bindingId: SECOND_BINDING_ID,
          deviceId: SECOND_DEVICE_ID,
          token: SECOND_DEVICE_TOKEN,
          platform: "android",
        }),
      ];
    }

    function makeTracedHoldResolver(
      hold: DriverMatchingSuppression,
      trace: string[],
    ): DriverPushInstructionStateResolver {
      return {
        async resolveCurrentInstructionState(query) {
          trace.push(`read:${hold.status}`);
          const derived = deriveDriverOpsInstructions({
            driverId: query.driverId,
            suppressions: [hold],
            nowIso: new Date().toISOString(),
          });
          const found = derived.find(
            (candidate) =>
              candidate.driverId === query.driverId &&
              candidate.instructionId === query.instructionId &&
              candidate.kind === query.kind,
          );
          return { instruction: found ?? null };
        },
      };
    }

    function makeMetadataResponse() {
      return Response.json(
        {
          token_type: "Bearer",
          access_token: ACCESS_TOKEN,
          expires_in: 3600,
        },
        { headers: { "Metadata-Flavor": "Google" } },
      );
    }

    it("R5-1a: stops after device 1 with 1 metadata fetch and 0 POST when incident_hold is released during metadata 1", async () => {
      const hold = makeIncidentHoldSuppression();
      const [instruction] = deriveDriverOpsInstructions({
        driverId: hold.driverId,
        suppressions: [hold],
        nowIso: new Date().toISOString(),
      });
      const trace: string[] = [];
      let metadataCalls = 0;

      const {
        service,
        metadataFetchStub,
        fcmFetchStub,
        auditNotificationService,
      } = createHarness({
        bindPrimary: true,
        bindSecondary: true,
        targets: makeTwoTargetList(),
        instructionResolver: makeTracedHoldResolver(hold, trace),
        metadataFetch: async () => {
          metadataCalls += 1;
          trace.push(`metadata:${metadataCalls}`);
          if (metadataCalls === 1) {
            hold.status = "released";
            hold.releasedAt = new Date().toISOString();
          }
          return makeMetadataResponse();
        },
      });

      const result = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: instruction!,
      });

      expect(result).toMatchObject({
        status: "rejected",
        reason: "ineligible_before_send",
        acceptedMessageIds: [],
      });
      expect(metadataFetchStub).toHaveBeenCalledTimes(1);
      expect(fcmFetchStub).not.toHaveBeenCalled();
      expect(
        result.outcomes.map((outcome) => ({
          deviceId: outcome.deviceId,
          kind: outcome.kind,
        })),
      ).toEqual([{ deviceId: DEVICE_ID, kind: "ineligible" }]);
      expect(trace).toEqual(["read:active", "metadata:1", "read:released"]);
      assertNoSensitiveLeaks(result);
      assertNoSensitiveLeaks(auditNotificationService.listAuditLogs());
    });

    it("R5-1b: keeps rejected/ineligible_before_send without calling throwing metadata 2 after hold release", async () => {
      const hold = makeIncidentHoldSuppression();
      const [instruction] = deriveDriverOpsInstructions({
        driverId: hold.driverId,
        suppressions: [hold],
        nowIso: new Date().toISOString(),
      });
      const trace: string[] = [];
      let metadataCalls = 0;

      const {
        service,
        metadataFetchStub,
        fcmFetchStub,
        auditNotificationService,
      } = createHarness({
        bindPrimary: true,
        bindSecondary: true,
        targets: makeTwoTargetList(),
        instructionResolver: makeTracedHoldResolver(hold, trace),
        metadataFetch: async () => {
          metadataCalls += 1;
          trace.push(`metadata:${metadataCalls}`);
          if (metadataCalls === 1) {
            hold.status = "released";
            hold.releasedAt = new Date().toISOString();
            return makeMetadataResponse();
          }
          throw new Error("metadata-unavailable");
        },
      });

      const result = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: instruction!,
      });

      expect(result).toMatchObject({
        status: "rejected",
        reason: "ineligible_before_send",
        acceptedMessageIds: [],
      });
      expect(metadataFetchStub).toHaveBeenCalledTimes(1);
      expect(fcmFetchStub).not.toHaveBeenCalled();
      expect(
        result.outcomes.map((outcome) => ({
          deviceId: outcome.deviceId,
          kind: outcome.kind,
        })),
      ).toEqual([{ deviceId: DEVICE_ID, kind: "ineligible" }]);
      expect(trace).toEqual(["read:active", "metadata:1", "read:released"]);
      assertNoSensitiveLeaks(result);
      assertNoSensitiveLeaks(auditNotificationService.listAuditLogs());
    });

    it("R5-1c: does not let device 1 transient error overwrite instruction release detected before device 2 metadata", async () => {
      const hold = makeIncidentHoldSuppression();
      const [instruction] = deriveDriverOpsInstructions({
        driverId: hold.driverId,
        suppressions: [hold],
        nowIso: new Date().toISOString(),
      });
      const trace: string[] = [];
      let metadataCalls = 0;

      const { service, metadataFetchStub, fcmFetchStub } = createHarness({
        bindPrimary: true,
        bindSecondary: true,
        targets: makeTwoTargetList(),
        instructionResolver: makeTracedHoldResolver(hold, trace),
        metadataFetch: async () => {
          metadataCalls += 1;
          trace.push(`metadata:${metadataCalls}`);
          return makeMetadataResponse();
        },
        fcmFetch: async () => {
          hold.status = "released";
          hold.releasedAt = new Date().toISOString();
          return Response.json(
            { error: { status: "UNAVAILABLE" } },
            { status: 503 },
          );
        },
      });

      const result = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: instruction!,
      });

      expect(result).toMatchObject({
        status: "rejected",
        reason: "ineligible_before_send",
        acceptedMessageIds: [],
      });
      expect(metadataFetchStub).toHaveBeenCalledTimes(1);
      expect(fcmFetchStub).toHaveBeenCalledTimes(1);
      expect(
        result.outcomes.map((outcome) => ({
          deviceId: outcome.deviceId,
          kind: outcome.kind,
        })),
      ).toEqual([
        { deviceId: DEVICE_ID, kind: "transient" },
        { deviceId: SECOND_DEVICE_ID, kind: "ineligible" },
      ]);
      expect(trace).toEqual([
        "read:active",
        "metadata:1",
        "read:active",
        "read:released",
      ]);
    });

    it("R5-2a: skips metadata 2 when device 2 binding is revoked during device 1 FCM POST while control sends both", async () => {
      const control = createHarness({
        bindPrimary: true,
        bindSecondary: true,
        targets: makeTwoTargetList(),
        fcmFetch: async (_url, init) => {
          const parsed = JSON.parse(String(init?.body));
          return Response.json({
            name:
              parsed.message.token === DEVICE_TOKEN
                ? FCM_MESSAGE_NAME
                : SECOND_FCM_MESSAGE_NAME,
          });
        },
      });
      const controlResult = await control.service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: control.defaultInstruction,
      });
      expect(controlResult).toMatchObject({
        status: "accepted",
        reason: null,
        acceptedMessageIds: [FCM_MESSAGE_NAME, SECOND_FCM_MESSAGE_NAME],
      });
      expect(control.metadataFetchStub).toHaveBeenCalledTimes(2);
      expect(control.fcmFetchStub).toHaveBeenCalledTimes(2);

      const {
        service,
        defaultInstruction,
        driverProfileService,
        metadataFetchStub,
        fcmFetchStub,
      } = createHarness({
        bindPrimary: true,
        bindSecondary: true,
        targets: makeTwoTargetList(),
        fcmFetch: async (_url, init) => {
          const parsed = JSON.parse(String(init?.body));
          if (parsed.message.token === DEVICE_TOKEN) {
            driverProfileService!.recordDeviceBindingRevocation(
              DRIVER_ID,
              SECOND_BINDING_ID,
              new Date().toISOString(),
            );
            return Response.json({ name: FCM_MESSAGE_NAME });
          }
          return Response.json({ name: SECOND_FCM_MESSAGE_NAME });
        },
      });

      const result = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: defaultInstruction,
      });

      expect(result).toMatchObject({
        status: "accepted",
        reason: null,
        acceptedMessageIds: [FCM_MESSAGE_NAME],
      });
      expect(metadataFetchStub).toHaveBeenCalledTimes(1);
      expect(fcmFetchStub).toHaveBeenCalledTimes(1);
      expect(
        result.outcomes.map((outcome) => ({
          deviceId: outcome.deviceId,
          kind: outcome.kind,
        })),
      ).toEqual([
        { deviceId: DEVICE_ID, kind: "accepted" },
        { deviceId: SECOND_DEVICE_ID, kind: "ineligible" },
      ]);
    });

    it.each(["revoked", "rotated"] as const)(
      "R5-2b: skips metadata 2 when device 2 target is %s in resolver during device 1 FCM POST",
      async (mutation) => {
        const initialTargets = makeTwoTargetList();
        const harness = createHarness({
          bindPrimary: true,
          bindSecondary: true,
          targets: initialTargets,
          fcmFetch: async (_url, init) => {
            const parsed = JSON.parse(String(init?.body));
            if (parsed.message.token === DEVICE_TOKEN) {
              harness.setTargets([
                initialTargets[0]!,
                makeActiveTarget({
                  bindingId: SECOND_BINDING_ID,
                  deviceId: SECOND_DEVICE_ID,
                  platform: "android",
                  status: mutation === "revoked" ? "revoked" : "active",
                  token:
                    mutation === "rotated"
                      ? ROTATED_DEVICE_TOKEN
                      : SECOND_DEVICE_TOKEN,
                }),
              ]);
              return Response.json({ name: FCM_MESSAGE_NAME });
            }
            return Response.json({ name: SECOND_FCM_MESSAGE_NAME });
          },
        });

        const result = await harness.service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction: harness.defaultInstruction,
        });

        expect(result).toMatchObject({
          status: "accepted",
          reason: null,
          acceptedMessageIds: [FCM_MESSAGE_NAME],
        });
        expect(harness.metadataFetchStub).toHaveBeenCalledTimes(1);
        expect(harness.fcmFetchStub).toHaveBeenCalledTimes(1);
        expect(
          result.outcomes.map((outcome) => ({
            deviceId: outcome.deviceId,
            kind: outcome.kind,
          })),
        ).toEqual([
          { deviceId: DEVICE_ID, kind: "accepted" },
          { deviceId: SECOND_DEVICE_ID, kind: "ineligible" },
        ]);
      },
    );

    it("R5-3: still delivers to device 2 when only device 1 is revoked, and preserves late check before POST 2", async () => {
      let metadataCallsA = 0;
      const singleInvalid = createHarness({
        bindPrimary: true,
        bindSecondary: true,
        targets: makeTwoTargetList(),
        metadataFetch: async () => {
          metadataCallsA += 1;
          if (metadataCallsA === 1) {
            singleInvalid.driverProfileService!.recordDeviceBindingRevocation(
              DRIVER_ID,
              BINDING_ID,
              new Date().toISOString(),
            );
          }
          return makeMetadataResponse();
        },
        fcmFetch: async (_url, init) => {
          const parsed = JSON.parse(String(init?.body));
          expect(parsed.message.token).toBe(SECOND_DEVICE_TOKEN);
          return Response.json({ name: SECOND_FCM_MESSAGE_NAME });
        },
      });
      const resultA = await singleInvalid.service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: singleInvalid.defaultInstruction,
      });
      expect(resultA).toMatchObject({
        status: "accepted",
        reason: null,
        acceptedMessageIds: [SECOND_FCM_MESSAGE_NAME],
      });
      expect(singleInvalid.metadataFetchStub).toHaveBeenCalledTimes(2);
      expect(singleInvalid.fcmFetchStub).toHaveBeenCalledTimes(1);
      expect(
        resultA.outcomes.map((outcome) => ({
          deviceId: outcome.deviceId,
          kind: outcome.kind,
        })),
      ).toEqual([
        { deviceId: DEVICE_ID, kind: "ineligible" },
        { deviceId: SECOND_DEVICE_ID, kind: "accepted" },
      ]);

      let metadataCallsB = 0;
      const bothLateInvalid = createHarness({
        bindPrimary: true,
        bindSecondary: true,
        targets: makeTwoTargetList(),
        metadataFetch: async () => {
          metadataCallsB += 1;
          if (metadataCallsB === 1) {
            bothLateInvalid.driverProfileService!.recordDeviceBindingRevocation(
              DRIVER_ID,
              BINDING_ID,
              new Date().toISOString(),
            );
          } else if (metadataCallsB === 2) {
            bothLateInvalid.driverProfileService!.recordDeviceBindingRevocation(
              DRIVER_ID,
              SECOND_BINDING_ID,
              new Date().toISOString(),
            );
          }
          return makeMetadataResponse();
        },
      });
      const resultB = await bothLateInvalid.service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: bothLateInvalid.defaultInstruction,
      });
      expect(resultB).toMatchObject({
        status: "rejected",
        reason: "ineligible_before_send",
        acceptedMessageIds: [],
      });
      expect(bothLateInvalid.metadataFetchStub).toHaveBeenCalledTimes(2);
      expect(bothLateInvalid.fcmFetchStub).not.toHaveBeenCalled();
    });

    it("R5-4: preserves device 1 accepted receipt without fetching metadata 2 when hold is released during device 1 FCM POST", async () => {
      const hold = makeIncidentHoldSuppression();
      const [instruction] = deriveDriverOpsInstructions({
        driverId: hold.driverId,
        suppressions: [hold],
        nowIso: new Date().toISOString(),
      });
      const trace: string[] = [];
      let metadataCalls = 0;

      const { service, metadataFetchStub, fcmFetchStub } = createHarness({
        bindPrimary: true,
        bindSecondary: true,
        targets: makeTwoTargetList(),
        instructionResolver: makeTracedHoldResolver(hold, trace),
        metadataFetch: async () => {
          metadataCalls += 1;
          trace.push(`metadata:${metadataCalls}`);
          return makeMetadataResponse();
        },
        fcmFetch: async () => {
          hold.status = "released";
          hold.releasedAt = new Date().toISOString();
          return Response.json({ name: FCM_MESSAGE_NAME });
        },
      });

      const result = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: instruction!,
      });

      expect(result).toMatchObject({
        status: "accepted",
        reason: null,
        acceptedMessageIds: [FCM_MESSAGE_NAME],
      });
      expect(metadataFetchStub).toHaveBeenCalledTimes(1);
      expect(fcmFetchStub).toHaveBeenCalledTimes(1);
      expect(
        result.outcomes.map((outcome) => ({
          deviceId: outcome.deviceId,
          kind: outcome.kind,
        })),
      ).toEqual([
        { deviceId: DEVICE_ID, kind: "accepted" },
        { deviceId: SECOND_DEVICE_ID, kind: "ineligible" },
      ]);
      expect(trace).toEqual([
        "read:active",
        "metadata:1",
        "read:active",
        "read:released",
      ]);
    });
  });

  describe("R6 bounded deadline and abortable signal for secondary-target pre-credential validation", () => {
    function makeTwoTargetList(): DriverPushDeviceTarget[] {
      return [
        makeActiveTarget(),
        makeActiveTarget({
          bindingId: SECOND_BINDING_ID,
          deviceId: SECOND_DEVICE_ID,
          token: SECOND_DEVICE_TOKEN,
          platform: "android",
        }),
      ];
    }

    function makeMetadataResponse() {
      return Response.json(
        {
          token_type: "Bearer",
          access_token: ACCESS_TOKEN,
          expires_in: 3600,
        },
        { headers: { "Metadata-Flavor": "Google" } },
      );
    }

    function makeHoldFixture() {
      const hold = makeIncidentHoldSuppression({
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      });
      const [instruction] = deriveDriverOpsInstructions({
        driverId: hold.driverId,
        suppressions: [hold],
        nowIso: new Date().toISOString(),
      });
      return { hold, instruction: instruction! };
    }

    function makeFcmAckFetch() {
      return async (_url: string | URL | Request, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body));
        return Response.json({
          name:
            parsed.message.token === DEVICE_TOKEN
              ? FCM_MESSAGE_NAME
              : SECOND_FCM_MESSAGE_NAME,
        });
      };
    }

    it.each([
      "revalidateInstruction_2nd",
      "findTargetForValidation_2nd",
      "resolveCurrentInstructionState_3rd",
    ] as const)(
      "R6-1: times out stalled %s even when ignoring signal, preserves device 1 ACK, and ignores late resolve",
      async (stallPoint) => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
        const { hold, instruction } = makeHoldFixture();

        let revalidateCalls = 0;
        let findTargetCalls = 0;
        let resolveInstructionCalls = 0;
        let capturedSignal: AbortSignal | undefined;

        const stalledRevalidate = deferred<boolean>();
        const stalledTarget =
          deferred<DriverPushValidatedDeviceTarget | null>();
        const stalledInstruction = deferred<{
          instruction: DriverOpsInstruction | null;
        } | null>();

        const targets = makeTwoTargetList();
        const {
          service,
          driverProfileService,
          metadataFetchStub,
          fcmFetchStub,
          auditNotificationService,
        } = createHarness({
          bindPrimary: true,
          bindSecondary: true,
          targets,
          metadataFetch: async () => makeMetadataResponse(),
          fcmFetch: makeFcmAckFetch(),
          instructionResolver: {
            async resolveCurrentInstructionState(query, signal) {
              resolveInstructionCalls += 1;
              if (
                stallPoint === "resolveCurrentInstructionState_3rd" &&
                resolveInstructionCalls === 3
              ) {
                capturedSignal = signal;
                return stalledInstruction.promise;
              }
              const derived = deriveDriverOpsInstructions({
                driverId: query.driverId,
                suppressions: [hold],
                nowIso: new Date().toISOString(),
              });
              const found = derived.find(
                (candidate) =>
                  candidate.driverId === query.driverId &&
                  candidate.instructionId === query.instructionId &&
                  candidate.kind === query.kind,
              );
              return { instruction: found ?? null };
            },
          },
          targetResolver: {
            async resolveActiveTargets(driverId) {
              return targets.filter((t) => t.driverId === driverId);
            },
            async findTargetForValidation(
              driverId,
              deviceId,
              bindingId,
              signal,
            ) {
              findTargetCalls += 1;
              if (
                stallPoint === "findTargetForValidation_2nd" &&
                findTargetCalls === 2
              ) {
                capturedSignal = signal;
                return stalledTarget.promise;
              }
              const target = targets.find(
                (t) =>
                  t.driverId === driverId &&
                  t.deviceId === deviceId &&
                  t.bindingId === bindingId,
              );
              if (!target) {
                return null;
              }
              const profile =
                driverProfileService?.findProfileForDriver(driverId);
              const profileBinding = profile?.deviceBindings.find(
                (b) => b.bindingId === bindingId && b.deviceId === deviceId,
              );
              return {
                ...target,
                binding: profileBinding
                  ? {
                      bindingId: profileBinding.bindingId,
                      deviceId: profileBinding.deviceId,
                      status:
                        profileBinding.status === "active"
                          ? "active"
                          : "revoked",
                      revokedAt: profileBinding.revokedAt,
                    }
                  : {
                      bindingId,
                      deviceId,
                      status: "revoked",
                      revokedAt: new Date().toISOString(),
                    },
              };
            },
          },
        });

        let settled = false;
        const pending = service
          .sendUrgentInstruction({
            driverId: DRIVER_ID,
            instruction,
            revalidateInstruction: async (_inst, signal) => {
              revalidateCalls += 1;
              if (
                stallPoint === "revalidateInstruction_2nd" &&
                revalidateCalls === 2
              ) {
                capturedSignal = signal;
                return stalledRevalidate.promise;
              }
              return true;
            },
          })
          .finally(() => {
            settled = true;
          });

        const releaseStalled = () => {
          stalledRevalidate.resolve(true);
          stalledTarget.resolve(
            makeValidatedTarget({
              bindingId: SECOND_BINDING_ID,
              deviceId: SECOND_DEVICE_ID,
              token: SECOND_DEVICE_TOKEN,
              platform: "android",
            }),
          );
          stalledInstruction.resolve({ instruction });
        };

        try {
          await vi.advanceTimersByTimeAsync(10_001);
          expect(settled).toBe(true);
          expect(capturedSignal).toBeInstanceOf(AbortSignal);
          expect(capturedSignal?.aborted).toBe(true);

          const result = await pending;
          expect(result).toMatchObject({
            status: "accepted",
            reason: null,
            acceptedMessageIds: [FCM_MESSAGE_NAME],
          });
          expect(
            result.outcomes.map((outcome) => ({
              deviceId: outcome.deviceId,
              kind: outcome.kind,
              errorCode: outcome.errorCode,
            })),
          ).toEqual([
            { deviceId: DEVICE_ID, kind: "accepted", errorCode: null },
            {
              deviceId: SECOND_DEVICE_ID,
              kind: "transient",
              errorCode: "TRANSPORT_ERROR",
            },
          ]);
          expect(metadataFetchStub).toHaveBeenCalledTimes(1);
          expect(fcmFetchStub).toHaveBeenCalledTimes(1);

          releaseStalled();
          await vi.advanceTimersByTimeAsync(0);
          expect(metadataFetchStub).toHaveBeenCalledTimes(1);
          expect(fcmFetchStub).toHaveBeenCalledTimes(1);
          assertNoSensitiveLeaks(result);
          assertNoSensitiveLeaks(auditNotificationService.listAuditLogs());
        } finally {
          releaseStalled();
          await vi.advanceTimersByTimeAsync(0);
          await pending.catch(() => {});
        }
      },
    );

    it("R6-2: classifies timeout as failed/provider_transient_error when no device succeeded and matches single-target timeout", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const { hold, instruction } = makeHoldFixture();

      // Sub-case A: device 1 returns FCM 503 transient, device 2 stalls on revalidateInstruction #2.
      let revalidateCallsA = 0;
      let signalA: AbortSignal | undefined;
      const stalledA = deferred<boolean>();
      const harnessA = createHarness({
        bindPrimary: true,
        bindSecondary: true,
        targets: makeTwoTargetList(),
        instructionSource: { suppressions: [hold] },
        metadataFetch: async () => makeMetadataResponse(),
        fcmFetch: async () =>
          Response.json({ error: { status: "UNAVAILABLE" } }, { status: 503 }),
      });
      let settledA = false;
      const pendingA = harnessA.service
        .sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction,
          revalidateInstruction: async (_inst, signal) => {
            revalidateCallsA += 1;
            if (revalidateCallsA === 2) {
              signalA = signal;
              return stalledA.promise;
            }
            return true;
          },
        })
        .finally(() => {
          settledA = true;
        });

      try {
        await vi.advanceTimersByTimeAsync(10_001);
        expect(settledA).toBe(true);
        expect(signalA).toBeInstanceOf(AbortSignal);
        expect(signalA?.aborted).toBe(true);
        const resultA = await pendingA;
        expect(resultA).toMatchObject({
          status: "failed",
          reason: "provider_transient_error",
          acceptedMessageIds: [],
        });
        expect(
          resultA.outcomes.map((outcome) => ({
            deviceId: outcome.deviceId,
            kind: outcome.kind,
            errorCode: outcome.errorCode,
          })),
        ).toEqual([
          { deviceId: DEVICE_ID, kind: "transient", errorCode: "UNAVAILABLE" },
          {
            deviceId: SECOND_DEVICE_ID,
            kind: "transient",
            errorCode: "TRANSPORT_ERROR",
          },
        ]);
        expect(harnessA.metadataFetchStub).toHaveBeenCalledTimes(1);
        expect(harnessA.fcmFetchStub).toHaveBeenCalledTimes(1);

        stalledA.resolve(true);
        await vi.advanceTimersByTimeAsync(0);
        expect(harnessA.metadataFetchStub).toHaveBeenCalledTimes(1);
        expect(harnessA.fcmFetchStub).toHaveBeenCalledTimes(1);
      } finally {
        stalledA.resolve(true);
        await vi.advanceTimersByTimeAsync(0);
        await pendingA.catch(() => {});
      }

      // Sub-case B: device 1 revoked during metadata 1 (ineligible), device 2 stalls on revalidateInstruction #2.
      let metadataCallsB = 0;
      let revalidateCallsB = 0;
      let signalB: AbortSignal | undefined;
      const stalledB = deferred<boolean>();
      const harnessB = createHarness({
        bindPrimary: true,
        bindSecondary: true,
        targets: makeTwoTargetList(),
        instructionSource: { suppressions: [hold] },
        metadataFetch: async () => {
          metadataCallsB += 1;
          if (metadataCallsB === 1) {
            harnessB.driverProfileService!.recordDeviceBindingRevocation(
              DRIVER_ID,
              BINDING_ID,
              new Date().toISOString(),
            );
          }
          return makeMetadataResponse();
        },
        fcmFetch: makeFcmAckFetch(),
      });
      let settledB = false;
      const pendingB = harnessB.service
        .sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction,
          revalidateInstruction: async (_inst, signal) => {
            revalidateCallsB += 1;
            if (revalidateCallsB === 2) {
              signalB = signal;
              return stalledB.promise;
            }
            return true;
          },
        })
        .finally(() => {
          settledB = true;
        });

      try {
        await vi.advanceTimersByTimeAsync(10_001);
        expect(settledB).toBe(true);
        expect(signalB).toBeInstanceOf(AbortSignal);
        expect(signalB?.aborted).toBe(true);
        const resultB = await pendingB;
        expect(resultB).toMatchObject({
          status: "failed",
          reason: "provider_transient_error",
          acceptedMessageIds: [],
        });
        expect(
          resultB.outcomes.map((outcome) => ({
            deviceId: outcome.deviceId,
            kind: outcome.kind,
            errorCode: outcome.errorCode,
          })),
        ).toEqual([
          { deviceId: DEVICE_ID, kind: "ineligible", errorCode: null },
          {
            deviceId: SECOND_DEVICE_ID,
            kind: "transient",
            errorCode: "TRANSPORT_ERROR",
          },
        ]);
        expect(harnessB.metadataFetchStub).toHaveBeenCalledTimes(1);
        expect(harnessB.fcmFetchStub).not.toHaveBeenCalled();

        stalledB.resolve(true);
        await vi.advanceTimersByTimeAsync(0);
        expect(harnessB.metadataFetchStub).toHaveBeenCalledTimes(1);
        expect(harnessB.fcmFetchStub).not.toHaveBeenCalled();
      } finally {
        stalledB.resolve(true);
        await vi.advanceTimersByTimeAsync(0);
        await pendingB.catch(() => {});
      }

      // Single-target control: revalidateInstruction #1 stalls.
      let singleSignal: AbortSignal | undefined;
      const stalledSingle = deferred<boolean>();
      const singleHarness = createHarness({
        instructionSource: { suppressions: [hold] },
        metadataFetch: async () => makeMetadataResponse(),
        fcmFetch: makeFcmAckFetch(),
      });
      let singleSettled = false;
      const pendingSingle = singleHarness.service
        .sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction,
          revalidateInstruction: async (_inst, signal) => {
            singleSignal = signal;
            return stalledSingle.promise;
          },
        })
        .finally(() => {
          singleSettled = true;
        });

      try {
        await vi.advanceTimersByTimeAsync(10_001);
        expect(singleSettled).toBe(true);
        expect(singleSignal).toBeInstanceOf(AbortSignal);
        expect(singleSignal?.aborted).toBe(true);
        expect(await pendingSingle).toMatchObject({
          status: "failed",
          reason: "provider_transient_error",
          acceptedMessageIds: [],
        });
        expect(singleHarness.fcmFetchStub).not.toHaveBeenCalled();
      } finally {
        stalledSingle.resolve(true);
        await vi.advanceTimersByTimeAsync(0);
        await pendingSingle.catch(() => {});
      }
    });

    it("R6-3: passes live signals in normal two-target sends, propagates domain errors, and preserves R1b final merged query", async () => {
      const { hold, instruction } = makeHoldFixture();
      const targets = makeTwoTargetList();
      const observedSignals: Record<
        string,
        { isSignal: boolean; aborted: boolean }
      > = {};

      let resolveCalls = 0;
      let findCalls = 0;
      let revalidateCalls = 0;

      const normalHarness = createHarness({
        bindPrimary: true,
        bindSecondary: true,
        targets,
        metadataFetch: async () => makeMetadataResponse(),
        fcmFetch: makeFcmAckFetch(),
        instructionResolver: {
          async resolveCurrentInstructionState(query, signal) {
            resolveCalls += 1;
            if (resolveCalls === 3) {
              observedSignals.resolve_3 = {
                isSignal: signal instanceof AbortSignal,
                aborted: Boolean(signal?.aborted),
              };
            }
            const derived = deriveDriverOpsInstructions({
              driverId: query.driverId,
              suppressions: [hold],
              nowIso: new Date().toISOString(),
            });
            return {
              instruction:
                derived.find(
                  (c) =>
                    c.driverId === query.driverId &&
                    c.instructionId === query.instructionId &&
                    c.kind === query.kind,
                ) ?? null,
            };
          },
        },
        targetResolver: {
          async resolveActiveTargets(driverId) {
            return targets.filter((t) => t.driverId === driverId);
          },
          async findTargetForValidation(driverId, deviceId, bindingId, signal) {
            findCalls += 1;
            if (findCalls === 2) {
              observedSignals.find_2 = {
                isSignal: signal instanceof AbortSignal,
                aborted: Boolean(signal?.aborted),
              };
            }
            const target = targets.find(
              (t) =>
                t.driverId === driverId &&
                t.deviceId === deviceId &&
                t.bindingId === bindingId,
            );
            return target
              ? {
                  ...target,
                  binding: makeActiveBindingAuthority(bindingId, deviceId),
                }
              : null;
          },
        },
      });

      const normalResult = await normalHarness.service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction,
        revalidateInstruction: async (_inst, signal) => {
          revalidateCalls += 1;
          if (revalidateCalls === 2) {
            observedSignals.revalidate_2 = {
              isSignal: signal instanceof AbortSignal,
              aborted: signal.aborted,
            };
          }
          return true;
        },
      });

      expect(normalResult).toMatchObject({
        status: "accepted",
        reason: null,
        acceptedMessageIds: [FCM_MESSAGE_NAME, SECOND_FCM_MESSAGE_NAME],
      });
      expect(normalHarness.metadataFetchStub).toHaveBeenCalledTimes(2);
      expect(normalHarness.fcmFetchStub).toHaveBeenCalledTimes(2);
      expect(observedSignals).toEqual({
        resolve_3: { isSignal: true, aborted: false },
        revalidate_2: { isSignal: true, aborted: false },
        find_2: { isSignal: true, aborted: false },
      });

      // Domain errors propagate unchanged from all three secondary validation steps.
      for (const failPoint of [
        "revalidateInstruction_2nd",
        "findTargetForValidation_2nd",
        "resolveCurrentInstructionState_3rd",
      ] as const) {
        const domainError = new Error("DOMAIN_FENCE_LOST");
        let rCalls = 0;
        let fCalls = 0;
        let iCalls = 0;
        const errHarness = createHarness({
          bindPrimary: true,
          bindSecondary: true,
          targets,
          metadataFetch: async () => makeMetadataResponse(),
          fcmFetch: makeFcmAckFetch(),
          instructionResolver: {
            async resolveCurrentInstructionState(query) {
              iCalls += 1;
              if (
                failPoint === "resolveCurrentInstructionState_3rd" &&
                iCalls === 3
              ) {
                throw domainError;
              }
              const derived = deriveDriverOpsInstructions({
                driverId: query.driverId,
                suppressions: [hold],
                nowIso: new Date().toISOString(),
              });
              return {
                instruction:
                  derived.find(
                    (c) =>
                      c.driverId === query.driverId &&
                      c.instructionId === query.instructionId &&
                      c.kind === query.kind,
                  ) ?? null,
              };
            },
          },
          targetResolver: {
            async resolveActiveTargets(driverId) {
              return targets.filter((t) => t.driverId === driverId);
            },
            async findTargetForValidation(driverId, deviceId, bindingId) {
              fCalls += 1;
              if (failPoint === "findTargetForValidation_2nd" && fCalls === 2) {
                throw domainError;
              }
              const target = targets.find(
                (t) =>
                  t.driverId === driverId &&
                  t.deviceId === deviceId &&
                  t.bindingId === bindingId,
              );
              return target
                ? {
                    ...target,
                    binding: makeActiveBindingAuthority(bindingId, deviceId),
                  }
                : null;
            },
          },
        });

        await expect(
          errHarness.service.sendUrgentInstruction({
            driverId: DRIVER_ID,
            instruction,
            revalidateInstruction: async () => {
              rCalls += 1;
              if (failPoint === "revalidateInstruction_2nd" && rCalls === 2) {
                throw domainError;
              }
              return true;
            },
          }),
          failPoint,
        ).rejects.toBe(domainError);
        expect(errHarness.metadataFetchStub, failPoint).toHaveBeenCalledTimes(
          1,
        );
        expect(errHarness.fcmFetchStub, failPoint).toHaveBeenCalledTimes(1);
      }

      // R1b preserved: target 2 revoked during metadata 2 is still blocked by final merged findTargetForValidation.
      let metaLateCalls = 0;
      const lateRevokeSignals: boolean[] = [];
      const lateHarness = createHarness({
        bindPrimary: true,
        bindSecondary: true,
        targets,
        instructionSource: { suppressions: [hold] },
        metadataFetch: async () => {
          metaLateCalls += 1;
          if (metaLateCalls === 2) {
            lateHarness.driverProfileService!.recordDeviceBindingRevocation(
              DRIVER_ID,
              SECOND_BINDING_ID,
              new Date().toISOString(),
            );
          }
          return makeMetadataResponse();
        },
        fcmFetch: makeFcmAckFetch(),
        targetResolver: {
          async resolveActiveTargets(driverId) {
            return targets.filter((t) => t.driverId === driverId);
          },
          async findTargetForValidation(driverId, deviceId, bindingId, signal) {
            lateRevokeSignals.push(signal instanceof AbortSignal);
            const target = targets.find(
              (t) =>
                t.driverId === driverId &&
                t.deviceId === deviceId &&
                t.bindingId === bindingId,
            );
            if (!target) {
              return null;
            }
            const profile =
              lateHarness.driverProfileService?.findProfileForDriver(driverId);
            const profileBinding = profile?.deviceBindings.find(
              (b) => b.bindingId === bindingId && b.deviceId === deviceId,
            );
            return {
              ...target,
              binding: profileBinding
                ? {
                    bindingId: profileBinding.bindingId,
                    deviceId: profileBinding.deviceId,
                    status:
                      profileBinding.status === "active" ? "active" : "revoked",
                    revokedAt: profileBinding.revokedAt,
                  }
                : {
                    bindingId,
                    deviceId,
                    status: "revoked",
                    revokedAt: new Date().toISOString(),
                  },
            };
          },
        },
      });

      const lateResult = await lateHarness.service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction,
      });
      expect(lateResult).toMatchObject({
        status: "accepted",
        reason: null,
        acceptedMessageIds: [FCM_MESSAGE_NAME],
      });
      expect(lateHarness.metadataFetchStub).toHaveBeenCalledTimes(2);
      expect(lateHarness.fcmFetchStub).toHaveBeenCalledTimes(1);
      expect(
        lateResult.outcomes.map((o) => ({
          deviceId: o.deviceId,
          kind: o.kind,
        })),
      ).toEqual([
        { deviceId: DEVICE_ID, kind: "accepted" },
        { deviceId: SECOND_DEVICE_ID, kind: "ineligible" },
      ]);
      expect(lateRevokeSignals).toEqual([true, true, true]);
    });
  });

  describe("R7 first-target reauth_required synchronous heartbeat guard before metadata", () => {
    function makeReauthPresenceSetup(
      heartbeatAgeMs: number,
      nowMs: number,
      nowIso: string,
    ) {
      const lastHeartbeatAt = new Date(nowMs - heartbeatAgeMs).toISOString();
      const db = {
        isEnabled: () => true,
        query: async (sql: string) => {
          if (sql.includes("phase1_platform_presence")) {
            return {
              rows: [
                {
                  driver_id: DRIVER_ID,
                  platform_code: "uber",
                  account_id: "acc-uber-1",
                  online_status: "online",
                  eligibility: "eligible",
                  token_expires_at: null,
                  reauth_required: false,
                  last_online_at: new Date(nowMs - 600_000).toISOString(),
                  last_offline_at: null,
                  last_heartbeat_at: lastHeartbeatAt,
                  updated_at: nowIso,
                  record: {},
                },
              ],
            };
          }
          return { rows: [] };
        },
      } as unknown as DatabaseService;

      const presenceRepo = new PlatformPresenceRepository(db);
      const presenceService = new PlatformPresenceService(presenceRepo);
      const task = {
        taskId: "task-reauth-r7-1",
        orderId: "order-reauth-r7-1",
        orderDomain: "forwarded",
        sourcePlatform: "uber",
        requiresReauth: true,
        allowedActions: [],
        updatedAt: new Date(nowMs - 5_000).toISOString(),
      } as unknown as UnifiedDriverTaskView;

      return { presenceService, task };
    }

    function delayMs(ms: number): Promise<void> {
      return new Promise((resolve) => {
        setTimeout(resolve, ms);
      });
    }

    it("R7-1: blocks metadata and POST when reauth_required heartbeat naturally expires during resolveActiveTargets without mutating DB", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const { presenceService, task } = makeReauthPresenceSetup(
        299_000,
        nowMs,
        nowIso,
      );

      const initialSummary = await presenceService.summary(DRIVER_ID);
      expect(initialSummary.ownedDispatchBlock?.reason ?? null).toBeNull();
      const [reauthInst] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        presences: initialSummary.presences,
        tasks: [task],
        nowIso,
      });

      let summaryBeforeReturnBlock: string | null = null;
      let instructionResolveCalls = 0;
      const targets = [makeActiveTarget()];

      const harness = createHarness({
        instructionResolver: {
          resolveCurrentInstructionState: async () => {
            instructionResolveCalls += 1;
            const summary = await presenceService.summary(DRIVER_ID);
            const [derived] = deriveDriverOpsInstructions({
              driverId: DRIVER_ID,
              presences: summary.presences,
              tasks: [task],
              nowIso: new Date().toISOString(),
            });
            return {
              instruction: derived ?? null,
              presences: summary.presences,
            };
          },
        },
        targetResolver: {
          async resolveActiveTargets(driverId) {
            await delayMs(1_200);
            const summaryAfterDelay = await presenceService.summary(driverId);
            summaryBeforeReturnBlock =
              summaryAfterDelay.ownedDispatchBlock?.reason ?? null;
            return targets.filter((t) => t.driverId === driverId);
          },
          async findTargetForValidation(driverId, deviceId, bindingId) {
            const target = targets.find(
              (t) =>
                t.driverId === driverId &&
                t.deviceId === deviceId &&
                t.bindingId === bindingId,
            );
            return target
              ? {
                  ...target,
                  binding: makeActiveBindingAuthority(bindingId, deviceId),
                }
              : null;
          },
        },
      });

      const pending = harness.service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: reauthInst!,
      });
      await vi.advanceTimersByTimeAsync(1_200);
      const result = await pending;

      expect(summaryBeforeReturnBlock).toBe("heartbeat_expired");
      expect(result).toMatchObject({
        status: "rejected",
        reason: "ineligible_before_send",
        acceptedMessageIds: [],
      });
      expect(result.outcomes).toEqual([
        {
          deviceId: DEVICE_ID,
          bindingId: BINDING_ID,
          kind: "ineligible",
          messageId: null,
          errorCode: null,
        },
      ]);
      expect(harness.metadataFetchStub).not.toHaveBeenCalled();
      expect(harness.fcmFetchStub).not.toHaveBeenCalled();
      expect(instructionResolveCalls).toBe(1);
      assertNoSensitiveLeaks(result);
      assertNoSensitiveLeaks(harness.auditNotificationService.listAuditLogs());
    });

    it("R7-2: accepts fresh 30s reauth_required heartbeat after the same 1200ms resolveActiveTargets delay", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const { presenceService, task } = makeReauthPresenceSetup(
        30_000,
        nowMs,
        nowIso,
      );

      const initialSummary = await presenceService.summary(DRIVER_ID);
      expect(initialSummary.ownedDispatchBlock?.reason ?? null).toBeNull();
      const [reauthInst] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        presences: initialSummary.presences,
        tasks: [task],
        nowIso,
      });

      const targets = [makeActiveTarget()];
      const harness = createHarness({
        instructionResolver: {
          resolveCurrentInstructionState: async () => {
            const summary = await presenceService.summary(DRIVER_ID);
            const [derived] = deriveDriverOpsInstructions({
              driverId: DRIVER_ID,
              presences: summary.presences,
              tasks: [task],
              nowIso: new Date().toISOString(),
            });
            return {
              instruction: derived ?? null,
              presences: summary.presences,
            };
          },
        },
        targetResolver: {
          async resolveActiveTargets(driverId) {
            await delayMs(1_200);
            return targets.filter((t) => t.driverId === driverId);
          },
          async findTargetForValidation(driverId, deviceId, bindingId) {
            const target = targets.find(
              (t) =>
                t.driverId === driverId &&
                t.deviceId === deviceId &&
                t.bindingId === bindingId,
            );
            return target
              ? {
                  ...target,
                  binding: makeActiveBindingAuthority(bindingId, deviceId),
                }
              : null;
          },
        },
      });

      const pending = harness.service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: reauthInst!,
      });
      await vi.advanceTimersByTimeAsync(1_200);
      const result = await pending;

      expect(result).toMatchObject({
        status: "accepted",
        reason: null,
        acceptedMessageIds: [FCM_MESSAGE_NAME],
      });
      expect(harness.metadataFetchStub).toHaveBeenCalledTimes(1);
      expect(harness.fcmFetchStub).toHaveBeenCalledTimes(1);
    });

    it("R7-3: preserves POST pre-send revalidation when heartbeat naturally expires during metadata fetch", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const { presenceService, task } = makeReauthPresenceSetup(
        299_000,
        nowMs,
        nowIso,
      );

      const initialSummary = await presenceService.summary(DRIVER_ID);
      const [reauthInst] = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        presences: initialSummary.presences,
        tasks: [task],
        nowIso,
      });

      const targets = [makeActiveTarget()];
      const harness = createHarness({
        instructionResolver: {
          resolveCurrentInstructionState: async () => {
            const summary = await presenceService.summary(DRIVER_ID);
            const [derived] = deriveDriverOpsInstructions({
              driverId: DRIVER_ID,
              presences: summary.presences,
              tasks: [task],
              nowIso: new Date().toISOString(),
            });
            return {
              instruction: derived ?? null,
              presences: summary.presences,
            };
          },
        },
        targetResolver: {
          async resolveActiveTargets(driverId) {
            await delayMs(200);
            return targets.filter((t) => t.driverId === driverId);
          },
          async findTargetForValidation(driverId, deviceId, bindingId) {
            const target = targets.find(
              (t) =>
                t.driverId === driverId &&
                t.deviceId === deviceId &&
                t.bindingId === bindingId,
            );
            return target
              ? {
                  ...target,
                  binding: makeActiveBindingAuthority(bindingId, deviceId),
                }
              : null;
          },
        },
        metadataFetch: async () => {
          await delayMs(1_000);
          return Response.json(
            {
              token_type: "Bearer",
              access_token: ACCESS_TOKEN,
              expires_in: 3600,
            },
            { headers: { "Metadata-Flavor": "Google" } },
          );
        },
      });

      const pending = harness.service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: reauthInst!,
      });
      await vi.advanceTimersByTimeAsync(200);
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await pending;

      expect(result).toMatchObject({
        status: "rejected",
        reason: "ineligible_before_send",
        acceptedMessageIds: [],
      });
      expect(harness.metadataFetchStub).toHaveBeenCalledTimes(1);
      expect(harness.fcmFetchStub).not.toHaveBeenCalled();
    });
  });

  describe("DriverProfileModule NestJS composition", () => {
    it.each([undefined, "false", "true"])(
      "resolves DriverPushService and DRIVER_PUSH_PROVIDER with flag %s and fails closed with zero HTTP",
      async (enabled) => {
        vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, enabled);
        vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, "drts-driver-test");
        vi.stubEnv("DATABASE_URL", undefined);
        const networkTrap = vi.fn(() => {
          throw new Error("Unexpected network access during composition");
        });
        vi.stubGlobal("fetch", networkTrap);

        const app = await NestFactory.createApplicationContext(
          DriverProfileModule,
          { logger: false, abortOnError: false },
        );
        try {
          const provider = app.get(DRIVER_PUSH_PROVIDER);
          const pushService = app.get(DriverPushService);
          expect(provider).toBeInstanceOf(FcmDriverPushProvider);
          expect(pushService).toBeInstanceOf(DriverPushService);
          expect(provider.isConfigured()).toBe(enabled === "true");
          expect(pushService.isEnabled()).toBe(enabled === "true");

          const result = await pushService.sendUrgentInstruction({
            driverId: DRIVER_ID,
            instruction: deriveIncidentHoldInstruction(),
          });
          expect(result).toMatchObject({
            status: "blocked",
            reason:
              enabled === "true"
                ? "device_authority_unavailable"
                : "configuration_blocked",
          });
          expect(networkTrap).not.toHaveBeenCalled();
        } finally {
          await app.close();
        }
      },
    );
  });
});

describe("DRIVER-PUSH-NOTIFICATION-CODE-20261209-DEV-13 task offer provider contract", () => {
  const offerMessage = (
    overrides: Record<string, unknown> = {},
  ): DriverUrgentPushMessage =>
    ({
      notification: { title: "ignored", body: "ignored" },
      data: {
        event_id: "evt:offer-001",
        resource_type: "driver_task",
        resource_id: "task-offer-001",
        instruction_id: "task_offer:assign-001",
        event: "driver.task.offered.v1",
        kind: "task_offered",
        severity: "critical",
        effective_at: new Date(Date.now() - 1_000).toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        task_id: "task-offer-001",
        order_id: "order-offer-001",
        ...overrides,
      },
    }) as DriverUrgentPushMessage;

  const makeProvider = () => {
    const posts: any[] = [];
    const provider = new FcmDriverPushProvider(
      new GoogleMetadataTokens(
        vi.fn<typeof fetch>(async () =>
          Response.json(
            {
              access_token: ACCESS_TOKEN,
              token_type: "Bearer",
              expires_in: 3600,
            },
            { headers: { "Metadata-Flavor": "Google" } },
          ),
        ),
      ),
      vi.fn<typeof fetch>(async (_url, init) => {
        posts.push(JSON.parse(String(init?.body)));
        return Response.json({ name: "projects/drts-driver-test/messages/m1" });
      }),
    );
    return { provider, posts };
  };

  beforeEach(() => {
    vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
    vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, "drts-driver-test");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps the four existing urgent event names untouched", () => {
    expect(Object.values(DRIVER_URGENT_PUSH_EVENT_BY_KIND)).not.toContain(
      "driver.task.offered.v1",
    );
  });

  it("posts a task offer with fixed copy and a high-priority envelope", async () => {
    const { provider, posts } = makeProvider();
    const result = await provider.send(
      offerMessage(),
      { deviceId: "dev-1", token: "token-abc" },
      async () => true,
    );
    expect(result.kind).toBe("accepted");
    expect(posts[0].message.notification).toEqual({
      title: "新任務通知",
      body: "您有一筆新任務待接單，請開啟司機 App 確認",
    });
    expect(posts[0].message.data.event).toBe("driver.task.offered.v1");
    expect(posts[0].message.android.priority).toBe("high");
  });

  it.each<[string, Record<string, unknown>]>([
    ["wrong event name", { event: "driver.task.offered.v2" }],
    ["non-critical severity", { severity: "warning" }],
    ["wrong resource type", { resource_type: "order" }],
  ])("refuses a task offer with %s", async (_label, overrides) => {
    const { provider, posts } = makeProvider();
    const result = await provider.send(
      offerMessage(overrides),
      { deviceId: "dev-1", token: "token-abc" },
      async () => true,
    );
    expect(result.kind).toBe("configuration_blocked");
    expect(posts).toHaveLength(0);
  });
});

describe("DRIVER-PUSH-NOTIFICATION-CODE-20261209-DEV-14 SOS acknowledgment provider contract", () => {
  const sosMessage = (
    overrides: Record<string, unknown> = {},
  ): DriverUrgentPushMessage =>
    ({
      notification: {
        title: SENSITIVE_INSTRUCTION_NOTE,
        body: SENSITIVE_INSTRUCTION_NOTE,
      },
      data: {
        event_id: "evt:sos-001",
        resource_type: "driver_sos_event",
        resource_id: "sos-event-001",
        instruction_id: "sos_ack:sos-event-001",
        event: "driver.sos.acknowledged.v1",
        kind: "sos_acknowledged",
        severity: "critical",
        effective_at: new Date(Date.now() - 1_000).toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        acknowledged_by: "ops-actor-secret",
        ...overrides,
      },
    }) as DriverUrgentPushMessage;

  const send = async (message: DriverUrgentPushMessage) => {
    const posts: any[] = [];
    const provider = new FcmDriverPushProvider(
      new GoogleMetadataTokens(async () =>
        Response.json(
          {
            access_token: ACCESS_TOKEN,
            token_type: "Bearer",
            expires_in: 3600,
          },
          { headers: { "Metadata-Flavor": "Google" } },
        ),
      ),
      async (_url, init) => {
        posts.push(JSON.parse(String(init?.body)));
        return Response.json({ name: "projects/drts-driver-test/messages/m1" });
      },
    );
    const result = await provider.send(
      message,
      { deviceId: "dev-1", token: "token-abc" },
      async () => true,
    );
    return { kind: result.kind, posts };
  };

  beforeEach(() => {
    vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
    vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, "drts-driver-test");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("posts fixed copy and drops fields that are not allowlisted", async () => {
    const { kind, posts } = await send(sosMessage());
    expect(kind).toBe("accepted");
    expect(posts[0].message.notification).toEqual({
      title: "值班人員已認領 SOS",
      body: "值班人員已認領您的 SOS 通報，請開啟司機 App 查看最新狀態",
    });
    expect(posts[0].message.data.resource_type).toBe("driver_sos_event");
    expect(JSON.stringify(posts)).not.toContain("ops-actor-secret");
    expect(JSON.stringify(posts)).not.toContain(SENSITIVE_INSTRUCTION_NOTE);
  });

  it.each<[string, Record<string, unknown>]>([
    ["another version", { event: "driver.sos.acknowledged.v2" }],
    ["the task offer event", { event: "driver.task.offered.v1" }],
    ["non-critical severity", { severity: "warning" }],
    ["another resource type", { resource_type: "driver_task" }],
    ["an unknown kind", { kind: "sos_resolved" }],
    ["an inherited property name as kind", { kind: "constructor" }],
  ])("refuses an SOS acknowledgment with %s", async (_label, overrides) => {
    const { kind, posts } = await send(sosMessage(overrides));
    expect(kind).toBe("configuration_blocked");
    expect(posts).toHaveLength(0);
  });

  it("does not open the SOS resource type to the existing kinds", async () => {
    expect(DRIVER_URGENT_PUSH_RESOURCE_TYPES).not.toContain("driver_sos_event");
    const existing = [
      ...Object.entries(DRIVER_URGENT_PUSH_EVENT_BY_KIND),
      ["task_offered", "driver.task.offered.v1"],
    ];
    for (const [kind, event] of existing) {
      expect(event).not.toBe("driver.sos.acknowledged.v1");
      const refused = await send(sosMessage({ kind, event }));
      expect([kind, refused.kind]).toEqual([kind, "configuration_blocked"]);
      // Control: the same message passes with the kind's own resource type.
      const allowed = await send(
        sosMessage({ kind, event, resource_type: "driver_task" }),
      );
      expect([kind, allowed.kind]).toEqual([kind, "accepted"]);
    }
  });
});
