import { createHash } from "node:crypto";
import { NestFactory } from "@nestjs/core";
import type {
  DriverMatchingSuppression,
  DriverOpsInstruction,
  DriverTaskRecord,
  PlatformPresenceAdapterStatusRecord,
  PlatformPresenceRecord,
  UnifiedDriverTaskView,
} from "@drts/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleMetadataTokens } from "../../src/common/google-cloud/google-cloud-object-client";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverProfileModule } from "../../src/modules/driver-profile/driver-profile.module";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import {
  DRIVER_PUSH_FCM_ENABLED_DEFAULT,
  DRIVER_PUSH_FCM_ENABLED_ENV,
  DRIVER_PUSH_FCM_PROJECT_ID_ENV,
  DRIVER_PUSH_PROVIDER,
  DRIVER_URGENT_PUSH_EVENT_BY_KIND,
  FcmDriverPushProvider,
  type DriverUrgentPushMessage,
} from "../../src/modules/driver-profile/driver-push.provider";
import {
  DriverPushService,
  evaluateUrgentDriverOpsInstruction,
  type DriverPushDeviceInvalidationEvent,
  type DriverPushDeviceTarget,
  type DriverPushDeviceTargetResolver,
  type DriverPushInstructionStateQuery,
  type DriverPushInstructionStateResolver,
  type SendDriverUrgentInstructionCommand,
} from "../../src/modules/driver-profile/driver-push.service";
import {
  deriveDriverOpsInstructions,
  type DeriveDriverOpsInstructionsInput,
} from "../../src/modules/incident/driver-ops-instruction";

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
    async resolveCurrentInstructionState(query: DriverPushInstructionStateQuery) {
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

  let mutableTargets: DriverPushDeviceTarget[] =
    options?.targets ?? [makeActiveTarget()];
  const invalidateTarget = vi.fn(
    async (_event: DriverPushDeviceInvalidationEvent) => {},
  );
  const defaultTargetResolver: DriverPushDeviceTargetResolver = {
    async resolveActiveTargets(driverId) {
      return mutableTargets.filter((t) => t.driverId === driverId);
    },
    async findTargetForValidation(driverId, deviceId, bindingId) {
      return (
        mutableTargets.find(
          (t) =>
            t.driverId === driverId &&
            t.deviceId === deviceId &&
            t.bindingId === bindingId,
        ) ?? null
      );
    },
    invalidateTarget,
  };

  let mutableInstructionSource: Omit<
    DeriveDriverOpsInstructionsInput,
    "driverId"
  > = options?.instructionSource ?? {
    suppressions: [makeIncidentHoldSuppression()],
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
        const findTargetForValidation = vi.fn(async () => makeActiveTarget());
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
      const { service, metadataFetchStub, fcmFetchStub } = createHarness({
        targetResolver: { resolveActiveTargets, findTargetForValidation },
      });

      const commandWithSpoofedTargets = {
        driverId: DRIVER_ID,
        instruction: deriveIncidentHoldInstruction(),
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
          instruction: deriveIncidentHoldInstruction(),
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
        driverProfileService,
        fcmFetchStub,
        metadataFetchStub,
      } = createHarness({
        targetResolver: {
          resolveActiveTargets: async () => [makeActiveTarget()],
          findTargetForValidation: async () => {
            enteredValidation.resolve();
            await releaseValidation.promise;
            return makeActiveTarget();
          },
        },
      });

      const pending = service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: deriveIncidentHoldInstruction(),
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
      const { service, driverProfileService, metadataFetchStub, fcmFetchStub } =
        createHarness({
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
        instruction: deriveIncidentHoldInstruction(),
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
          instruction: derived.find(
            (d) => d.kind === "cancelled_by_platform",
          )!,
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
        ["kind none", { ...baseHold, kind: "none" }, "instruction_not_eligible"],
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
            suppressions: [
              { ...hold, status: "released", releasedAt: nowIso },
            ],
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
      const data = JSON.parse(
        String(fcmFetchStub.mock.calls[0]![1]?.body),
      ).message.data;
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
      const { service, fcmFetchStub, metadataFetchStub } = createHarness();
      const instruction = deriveIncidentHoldInstruction();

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
      const data = JSON.parse(
        String(fcmFetchStub.mock.calls[0]![1]?.body),
      ).message.data;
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
      const { service, driverProfileService, fcmFetchStub } = createHarness({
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
        instruction: deriveIncidentHoldInstruction(),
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
      const { service, fcmFetchStub } = createHarness();
      const revokedInstructionResult = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: deriveIncidentHoldInstruction(),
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
        instruction: deriveIncidentHoldInstruction(),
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
          instruction: deriveIncidentHoldInstruction(),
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
        instruction: deriveIncidentHoldInstruction(),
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
        const { service, auditNotificationService } = createHarness({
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
          instruction: deriveIncidentHoldInstruction(),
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
      const { service, auditNotificationService, invalidateTarget } =
        createHarness({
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
        instruction: deriveIncidentHoldInstruction(),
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
        instruction: deriveIncidentHoldInstruction(),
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
        instruction: deriveIncidentHoldInstruction(),
      });
      expect(oversizedResult).toMatchObject({
        status: "failed",
        reason: "provider_internal_error",
      });
      expect(cancel).toHaveBeenCalled();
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
