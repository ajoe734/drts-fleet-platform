import { createHash } from "node:crypto";
import { NestFactory } from "@nestjs/core";
import type {
  DriverMatchingSuppression,
  DriverOpsInstruction,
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
} from "../../src/modules/driver-profile/driver-push.service";
import { deriveDriverOpsInstructions } from "../../src/modules/incident/driver-ops-instruction";

const DRIVER_ID = "drv-demo-001";
const OTHER_DRIVER_ID = "drv-demo-002";
const BINDING_ID = "drvbind-urgent-001";
const DEVICE_ID = "ios-urgent-001";
const SECOND_BINDING_ID = "drvbind-urgent-002";
const SECOND_DEVICE_ID = "android-urgent-002";
const DEVICE_TOKEN = "synthetic-driver-fcm-device-token-secret-001";
const SECOND_DEVICE_TOKEN = "synthetic-driver-fcm-device-token-secret-002";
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

function deriveIncidentHoldInstruction(
  overrides: Partial<DriverMatchingSuppression> = {},
): DriverOpsInstruction {
  const nowMs = Date.now();
  const suppression: DriverMatchingSuppression = {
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
  const [instruction] = deriveDriverOpsInstructions({
    driverId: suppression.driverId,
    suppressions: [suppression],
    nowIso: new Date(nowMs).toISOString(),
  });
  if (!instruction) {
    throw new Error(
      "Expected deriveDriverOpsInstructions to yield instruction",
    );
  }
  return instruction;
}

function createHarness(options?: {
  bindPrimary?: boolean;
  bindSecondary?: boolean;
  targetResolver?: DriverPushDeviceTargetResolver;
  metadataFetch?: typeof fetch;
  fcmFetch?: typeof fetch;
  deadlineMs?: number;
}) {
  const auditNotificationService = new AuditNotificationService();
  const driverProfileService = new DriverProfileService(
    auditNotificationService,
  );
  const issuedAt = new Date(Date.now() - 60_000).toISOString();
  if (options?.bindPrimary !== false) {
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
  if (options?.bindSecondary) {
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
    options?.targetResolver,
  );

  return {
    auditNotificationService,
    driverProfileService,
    metadataFetchStub,
    fcmFetchStub,
    provider,
    service,
  };
}

function assertNoSensitiveLeaks(value: unknown) {
  const serialized = JSON.stringify(value);
  expect(serialized).not.toContain(DEVICE_TOKEN);
  expect(serialized).not.toContain(SECOND_DEVICE_TOKEN);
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
        const { service, metadataFetchStub, fcmFetchStub } = createHarness({
          targetResolver: { resolveActiveTargets },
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
        targets: [makeActiveTarget()],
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
          targets: [makeActiveTarget()],
        });

        expect(result).toMatchObject({
          status: "blocked",
          reason: "configuration_blocked",
        });
        expect(metadataFetchStub).not.toHaveBeenCalled();
        expect(fcmFetchStub).not.toHaveBeenCalled();
      },
    );

    it("fails closed when provider lacks validator or receives passenger event", async () => {
      const { provider, metadataFetchStub, fcmFetchStub } = createHarness();
      const now = Date.now();
      const validMessage: DriverUrgentPushMessage = {
        notification: { title: "t", body: "b" },
        data: {
          instruction_id: "inst-1",
          event: DRIVER_URGENT_PUSH_EVENT_BY_KIND.incident_hold,
          kind: "incident_hold",
          severity: "critical",
          effective_at: new Date(now - 1000).toISOString(),
          expires_at: new Date(now + 60_000).toISOString(),
        },
      };

      expect(
        await provider.send(
          validMessage,
          { deviceId: DEVICE_ID, token: DEVICE_TOKEN },
          undefined as never,
        ),
      ).toEqual({ kind: "configuration_blocked" });

      const disguisedPassengerMessage = {
        ...validMessage,
        data: {
          ...validMessage.data,
          event: "passenger.driver_arrived.v1" as never,
        },
      };
      expect(
        await provider.send(
          disguisedPassengerMessage,
          { deviceId: DEVICE_ID, token: DEVICE_TOKEN },
          async () => true,
        ),
      ).toEqual({ kind: "configuration_blocked" });

      expect(metadataFetchStub).not.toHaveBeenCalled();
      expect(fcmFetchStub).not.toHaveBeenCalled();
    });
  });

  describe("formal DriverOpsInstruction eligibility and payload contract", () => {
    it("delivers derived urgent instructions with allowlisted data, high priority, and safe static copy", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const {
        service,
        auditNotificationService,
        metadataFetchStub,
        fcmFetchStub,
      } = createHarness();

      const instruction = deriveIncidentHoldInstruction();
      const result = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction,
        targets: [makeActiveTarget()],
        requestId: "req-driver-push-001",
      });

      expect(result).toMatchObject({
        status: "accepted",
        reason: null,
        instructionId: instruction.instructionId,
        driverId: DRIVER_ID,
        event: "driver.ops_instruction.incident_hold.v1",
        acceptedMessageIds: [FCM_MESSAGE_NAME],
        invalidatedDevices: [],
      });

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
          "expires_at",
          "instruction_id",
          "kind",
          "platform_code",
          "severity",
        ].sort(),
      );
      expect(body.data.event).toBe("driver.ops_instruction.incident_hold.v1");
      expect(body.data.kind).toBe("incident_hold");
      expect(body.data.severity).toBe("critical");
      expect(JSON.stringify(body.notification)).not.toContain(
        SENSITIVE_INSTRUCTION_NOTE,
      );
      expect(JSON.stringify(body.data)).not.toContain(
        SENSITIVE_INSTRUCTION_NOTE,
      );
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

    it("hashes long instructionId values to stay within APNs/FCM 64-byte collapse ID limits", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const { service, fcmFetchStub } = createHarness();
      const longId = `inst:suppression:${"a".repeat(90)}`;
      const instruction: DriverOpsInstruction = {
        ...deriveIncidentHoldInstruction(),
        instructionId: longId,
      };

      const result = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction,
        targets: [makeActiveTarget()],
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

    it("accepts all 7 derived urgent kinds plus contact_ops and device_rebind_required", () => {
      const nowMs = Date.parse("2026-12-20T12:00:00.000Z");
      const nowIso = new Date(nowMs).toISOString();
      const presence: PlatformPresenceRecord = {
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
      };
      const adapterStatus: PlatformPresenceAdapterStatusRecord = {
        platformCode: "uber",
        status: "degraded",
        lastSyncAt: nowIso,
        blockingReason: "degraded",
      } as PlatformPresenceAdapterStatusRecord;
      const taskBase = {
        taskId: "task-urgent-1",
        orderId: "order-urgent-1",
        orderDomain: "forwarded",
        sourcePlatform: "uber",
        allowedActions: [],
        updatedAt: nowIso,
      } as unknown as UnifiedDriverTaskView;

      const derived = deriveDriverOpsInstructions({
        driverId: DRIVER_ID,
        nowIso,
        suppressions: [
          {
            suppressionId: "incident:inc-1",
            driverId: DRIVER_ID,
            platformCode: "uber",
            reason: "incident_hold",
            reasonMessage: "hold",
            status: "active",
            createdAt: nowIso,
            releasedAt: null,
            createdByActorId: "ops",
            expiresAt: new Date(nowMs + 60_000).toISOString(),
          },
          {
            suppressionId: "ops:ops-1",
            driverId: DRIVER_ID,
            platformCode: "uber",
            reason: "manual_ops_hold",
            reasonMessage: "suppressed",
            status: "active",
            createdAt: nowIso,
            releasedAt: null,
            createdByActorId: "ops",
            expiresAt: new Date(nowMs + 60_000).toISOString(),
          },
        ],
        presences: [presence],
        adapterStatuses: [adapterStatus],
        tasks: [
          {
            ...taskBase,
            taskId: "task-fb",
            requiresManualFallback: true,
            localStatus: "sync_failed",
          },
          {
            ...taskBase,
            taskId: "task-cancel",
            localStatus: "cancelled_by_platform",
          },
          {
            ...taskBase,
            taskId: "task-lost",
            localStatus: "lost_race",
          },
          {
            ...taskBase,
            taskId: "task-proof",
            localStatus: "proof_pending",
          },
        ],
      });

      const byKind = new Map(derived.map((item) => [item.kind, item]));
      for (const urgentKind of [
        "incident_hold",
        "matching_suppressed",
        "reauth_required",
        "go_offline_required",
        "manual_fallback_pending",
        "sync_failed",
        "cancelled_by_platform",
      ] as const) {
        const evalResult = evaluateUrgentDriverOpsInstruction(
          byKind.get(urgentKind),
          nowMs,
        );
        expect(evalResult.eligible).toBe(true);
        if (evalResult.eligible) {
          expect(evalResult.message.data.event).toBe(
            DRIVER_URGENT_PUSH_EVENT_BY_KIND[urgentKind],
          );
        }
      }

      for (const directUrgentKind of [
        "contact_ops",
        "device_rebind_required",
      ] as const) {
        const evalResult = evaluateUrgentDriverOpsInstruction(
          {
            instructionId: `inst:${directUrgentKind}:1`,
            kind: directUrgentKind,
            severity: "warning",
            title: "Direct",
            message: "Direct",
            driverId: DRIVER_ID,
            effectiveAt: nowIso,
            expiresAt: new Date(nowMs + 60_000).toISOString(),
            availableActions: [],
          },
          nowMs,
        );
        expect(evalResult.eligible).toBe(true);
      }

      expect(
        evaluateUrgentDriverOpsInstruction(byKind.get("lost_race"), nowMs),
      ).toEqual({ eligible: false, reason: "instruction_not_eligible" });
      expect(
        evaluateUrgentDriverOpsInstruction(byKind.get("proof_required"), nowMs),
      ).toEqual({ eligible: false, reason: "instruction_not_eligible" });
    });

    it("rejects non-urgent, info-severity, not-yet-effective, and expired instructions with zero IO", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const nowMs = Date.now();
      const { service, metadataFetchStub, fcmFetchStub } = createHarness();
      const base = deriveIncidentHoldInstruction();

      const cases: Array<[string, DriverOpsInstruction, string]> = [
        ["kind none", { ...base, kind: "none" }, "instruction_not_eligible"],
        [
          "severity info",
          { ...base, severity: "info" },
          "instruction_not_eligible",
        ],
        [
          "not yet effective",
          {
            ...base,
            effectiveAt: new Date(nowMs + 10_000).toISOString(),
            expiresAt: new Date(nowMs + 60_000).toISOString(),
          },
          "instruction_not_yet_effective",
        ],
        [
          "expired explicit expiresAt",
          {
            ...base,
            effectiveAt: new Date(nowMs - 10_000).toISOString(),
            expiresAt: new Date(nowMs - 1_000).toISOString(),
          },
          "instruction_expired",
        ],
        [
          "stale undated instruction beyond default TTL",
          {
            ...base,
            effectiveAt: new Date(nowMs - 301_000).toISOString(),
            expiresAt: null,
          },
          "instruction_expired",
        ],
      ];

      for (const [, instruction, expectedReason] of cases) {
        const result = await service.sendUrgentInstruction({
          driverId: DRIVER_ID,
          instruction,
          targets: [makeActiveTarget()],
        });
        expect(result).toMatchObject({
          status: "rejected",
          reason: expectedReason,
        });
      }

      expect(metadataFetchStub).not.toHaveBeenCalled();
      expect(fcmFetchStub).not.toHaveBeenCalled();
    });
  });

  describe("server-side identity and device ownership enforcement", () => {
    it("rejects blank or mismatched driver identity before any IO", async () => {
      const { service, metadataFetchStub, fcmFetchStub } = createHarness();
      const instruction = deriveIncidentHoldInstruction();

      expect(
        await service.sendUrgentInstruction({
          driverId: "   ",
          instruction,
          targets: [makeActiveTarget()],
        }),
      ).toMatchObject({
        status: "rejected",
        reason: "invalid_driver_identity",
      });

      expect(
        await service.sendUrgentInstruction({
          driverId: OTHER_DRIVER_ID,
          instruction,
          targets: [makeActiveTarget()],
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
        createHarness({ bindPrimary: true, bindSecondary: true });
      driverProfileService.recordDeviceBindingRevocation(
        DRIVER_ID,
        SECOND_BINDING_ID,
        new Date().toISOString(),
      );

      const instruction = deriveIncidentHoldInstruction();
      const result = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction,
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

      expect(result.status).toBe("rejected");
      expect(result.reason).toBe("no_active_device");
      expect(result.outcomes.map((o) => o.kind)).toEqual([
        "device_owner_mismatch",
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
        targets: [makeActiveTarget()],
      });

      await reachedMetadata.promise;
      driverProfileService.recordDeviceBindingRevocation(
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

    it("aborts send when target token rotates or instruction becomes invalid during validation", async () => {
      const { service, fcmFetchStub } = createHarness({
        targetResolver: {
          resolveActiveTargets: async () => [makeActiveTarget()],
          findTargetForValidation: async () =>
            makeActiveTarget({ token: "rotated-new-token-must-not-replace" }),
        },
      });

      const rotatedResult = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: deriveIncidentHoldInstruction(),
      });
      expect(rotatedResult).toMatchObject({
        status: "rejected",
        reason: "ineligible_before_send",
      });

      const revokedInstructionResult = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: deriveIncidentHoldInstruction(),
        targets: [makeActiveTarget()],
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
      const { service, fcmFetchStub } = createHarness();
      const instruction = deriveIncidentHoldInstruction({
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });

      const delivered = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction,
        targets: [makeActiveTarget()],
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
      const expiredDuringValidation = await service.sendUrgentInstruction({
        driverId: DRIVER_ID,
        instruction: deriveIncidentHoldInstruction({
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
        }),
        targets: [makeActiveTarget()],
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
        targets: [makeActiveTarget()],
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
          targets: [makeActiveTarget()],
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
        targets: [makeActiveTarget()],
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
          targets: [makeActiveTarget()],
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
      const invalidateTarget = vi.fn(async () => {});
      const { service, auditNotificationService } = createHarness({
        bindPrimary: true,
        bindSecondary: true,
        targetResolver: {
          resolveActiveTargets: async () => [
            makeActiveTarget(),
            makeActiveTarget({
              bindingId: SECOND_BINDING_ID,
              deviceId: SECOND_DEVICE_ID,
              token: SECOND_DEVICE_TOKEN,
              platform: "android",
            }),
          ],
          invalidateTarget,
        },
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
          targets: [makeActiveTarget()],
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
          targets: [makeActiveTarget()],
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
        targets: [makeActiveTarget()],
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
        targets: [makeActiveTarget()],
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
      "resolves DriverPushService and DRIVER_PUSH_PROVIDER with flag %s and zero HTTP",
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
          if (enabled !== "true") {
            const blocked = await pushService.sendUrgentInstruction({
              driverId: DRIVER_ID,
              instruction: deriveIncidentHoldInstruction(),
              targets: [makeActiveTarget()],
            });
            expect(blocked).toMatchObject({
              status: "blocked",
              reason: "configuration_blocked",
            });
          }
          expect(networkTrap).not.toHaveBeenCalled();
        } finally {
          await app.close();
        }
      },
    );
  });
});
