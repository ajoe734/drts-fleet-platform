import { createHash } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type {
  DriverOpsInstruction,
  DriverOpsInstructionKind,
} from "@drts/contracts";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import { DriverProfileService } from "./driver-profile.service";
import {
  DRIVER_PUSH_FCM_ENABLED_ENV,
  DRIVER_PUSH_PROVIDER,
  DRIVER_URGENT_PUSH_EVENT_BY_KIND,
  DRIVER_URGENT_PUSH_NOTIFICATION_BY_SEVERITY,
  type DriverPushProvider,
  type DriverPushProviderResult,
  type DriverUrgentInstructionKind,
  type DriverUrgentPushMessage,
} from "./driver-push.provider";

export const DRIVER_PUSH_TARGET_RESOLVER = Symbol(
  "DRIVER_PUSH_TARGET_RESOLVER",
);

const DEFAULT_URGENT_INSTRUCTION_TTL_SECONDS = 300;
const MIN_URGENT_INSTRUCTION_TTL_SECONDS = 1;
const MAX_URGENT_INSTRUCTION_TTL_SECONDS = 3600;
const MAX_DEVICE_TOKEN_LENGTH = 4096;
const DEVICE_TOKEN_PATTERN = /^[\x21-\x7e]+$/;

const URGENT_KIND_MAP: Record<
  DriverOpsInstructionKind,
  DriverUrgentInstructionKind | null
> = {
  none: null,
  lost_race: null,
  proof_required: null,
  incident_hold: "incident_hold",
  matching_suppressed: "matching_suppressed",
  reauth_required: "reauth_required",
  go_offline_required: "go_offline_required",
  manual_fallback_pending: "manual_fallback_pending",
  sync_failed: "sync_failed",
  cancelled_by_platform: "cancelled_by_platform",
  contact_ops: "contact_ops",
  device_rebind_required: "device_rebind_required",
};

export interface DriverPushDeviceTarget {
  driverId: string;
  bindingId: string;
  deviceId: string;
  token: string;
  status: "active" | "revoked" | "invalidated";
  platform?: "ios" | "android";
  tokenSha256?: string;
}

export interface DriverPushDeviceInvalidationEvent {
  driverId: string;
  bindingId: string;
  deviceId: string;
  tokenSha256: string;
  reason: "provider_invalid";
  errorCode: string;
}

export interface DriverPushDeviceTargetResolver {
  resolveActiveTargets(
    driverId: string,
    signal?: AbortSignal,
  ): Promise<readonly DriverPushDeviceTarget[]>;
  findTargetForValidation?(
    driverId: string,
    deviceId: string,
    bindingId: string,
    signal?: AbortSignal,
  ): Promise<DriverPushDeviceTarget | null>;
  invalidateTarget?(event: DriverPushDeviceInvalidationEvent): Promise<void>;
}

export interface SendDriverUrgentInstructionCommand {
  driverId: string;
  instruction: DriverOpsInstruction;
  targets?: readonly DriverPushDeviceTarget[];
  revalidateInstruction?: (
    instruction: DriverOpsInstruction,
    signal: AbortSignal,
  ) => Promise<boolean>;
  revalidateTarget?: (
    target: {
      driverId: string;
      bindingId: string;
      deviceId: string;
      tokenSha256: string;
    },
    signal: AbortSignal,
  ) => Promise<boolean>;
  onDeviceInvalidated?: (
    event: DriverPushDeviceInvalidationEvent,
  ) => Promise<void>;
  requestId?: string;
  defaultTtlSeconds?: number;
}

export type DriverPushDeliveryRejectionReason =
  | "configuration_blocked"
  | "credential_rejected"
  | "invalid_driver_identity"
  | "driver_identity_mismatch"
  | "instruction_not_eligible"
  | "instruction_not_yet_effective"
  | "instruction_expired"
  | "no_active_device"
  | "ineligible_before_send"
  | "provider_transient_error"
  | "provider_internal_error";

export type DriverPushDeviceOutcome = {
  deviceId: string;
  bindingId: string;
  kind:
    | DriverPushProviderResult["kind"]
    | "device_owner_mismatch"
    | "device_inactive"
    | "device_token_invalid"
    | "device_token_mismatch"
    | "device_binding_inactive";
  messageId: string | null;
  errorCode: string | null;
};

export interface DriverPushDeliveryResult {
  status: "accepted" | "rejected" | "blocked" | "failed";
  reason: DriverPushDeliveryRejectionReason | null;
  instructionId: string | null;
  driverId: string | null;
  event: DriverUrgentPushMessage["data"]["event"] | null;
  acceptedMessageIds: string[];
  outcomes: DriverPushDeviceOutcome[];
  invalidatedDevices: DriverPushDeviceInvalidationEvent[];
  retryAfterSeconds?: number;
}

export type UrgentInstructionEvaluation =
  | {
      eligible: true;
      message: DriverUrgentPushMessage;
      expiresAtMs: number;
    }
  | {
      eligible: false;
      reason:
        | "instruction_not_eligible"
        | "instruction_not_yet_effective"
        | "instruction_expired";
    };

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

function isValidDeviceToken(token: unknown): token is string {
  return (
    typeof token === "string" &&
    token.length > 0 &&
    token.length <= MAX_DEVICE_TOKEN_LENGTH &&
    DEVICE_TOKEN_PATTERN.test(token)
  );
}

function clampDefaultTtlSeconds(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_URGENT_INSTRUCTION_TTL_SECONDS;
  }
  return Math.min(
    MAX_URGENT_INSTRUCTION_TTL_SECONDS,
    Math.max(MIN_URGENT_INSTRUCTION_TTL_SECONDS, Math.floor(value)),
  );
}

/**
 * Pure server-side eligibility & wire-message builder for formal
 * `DriverOpsInstruction` records. Never maps driver instructions onto
 * passenger events and never copies free-form `instruction.message` text
 * onto push payloads.
 */
export function evaluateUrgentDriverOpsInstruction(
  instruction: DriverOpsInstruction | null | undefined,
  nowMs: number = Date.now(),
  defaultTtlSeconds: number = DEFAULT_URGENT_INSTRUCTION_TTL_SECONDS,
): UrgentInstructionEvaluation {
  if (!instruction || typeof instruction !== "object") {
    return { eligible: false, reason: "instruction_not_eligible" };
  }
  const instructionId = readNonBlankString(instruction.instructionId);
  const driverId = readNonBlankString(instruction.driverId);
  if (!instructionId || !driverId) {
    return { eligible: false, reason: "instruction_not_eligible" };
  }
  const urgentKind = URGENT_KIND_MAP[instruction.kind];
  if (!urgentKind) {
    return { eligible: false, reason: "instruction_not_eligible" };
  }
  if (
    instruction.severity !== "warning" &&
    instruction.severity !== "critical"
  ) {
    return { eligible: false, reason: "instruction_not_eligible" };
  }
  const effectiveAtRaw = readNonBlankString(instruction.effectiveAt);
  if (!effectiveAtRaw) {
    return { eligible: false, reason: "instruction_not_eligible" };
  }
  const effectiveAtMs = Date.parse(effectiveAtRaw);
  if (!Number.isFinite(effectiveAtMs)) {
    return { eligible: false, reason: "instruction_not_eligible" };
  }
  if (effectiveAtMs > nowMs) {
    return { eligible: false, reason: "instruction_not_yet_effective" };
  }

  let expiresAtMs: number;
  if (instruction.expiresAt !== undefined && instruction.expiresAt !== null) {
    const expiresAtRaw = readNonBlankString(instruction.expiresAt);
    if (!expiresAtRaw) {
      return { eligible: false, reason: "instruction_expired" };
    }
    const parsedExpiresMs = Date.parse(expiresAtRaw);
    if (
      !Number.isFinite(parsedExpiresMs) ||
      parsedExpiresMs <= effectiveAtMs ||
      parsedExpiresMs <= nowMs
    ) {
      return { eligible: false, reason: "instruction_expired" };
    }
    expiresAtMs = Math.min(
      parsedExpiresMs,
      nowMs + MAX_URGENT_INSTRUCTION_TTL_SECONDS * 1000,
    );
  } else {
    const ttlMs = clampDefaultTtlSeconds(defaultTtlSeconds) * 1000;
    expiresAtMs = effectiveAtMs + ttlMs;
    if (expiresAtMs <= nowMs) {
      return { eligible: false, reason: "instruction_expired" };
    }
  }

  const event = DRIVER_URGENT_PUSH_EVENT_BY_KIND[urgentKind];
  const notification =
    DRIVER_URGENT_PUSH_NOTIFICATION_BY_SEVERITY[instruction.severity];
  const platformCode = readNonBlankString(instruction.platformCode);
  const taskId = readNonBlankString(instruction.taskId);
  const orderId = readNonBlankString(instruction.orderId);

  const data: DriverUrgentPushMessage["data"] = {
    instruction_id: instructionId,
    event,
    kind: urgentKind,
    severity: instruction.severity,
    effective_at: new Date(effectiveAtMs).toISOString(),
    expires_at: new Date(expiresAtMs).toISOString(),
    ...(platformCode ? { platform_code: platformCode } : {}),
    ...(taskId ? { task_id: taskId } : {}),
    ...(orderId ? { order_id: orderId } : {}),
  };

  return {
    eligible: true,
    expiresAtMs,
    message: {
      notification: {
        title: notification.title,
        body: notification.body,
      },
      data,
    },
  };
}

/**
 * Default-off delivery service for urgent driver `DriverOpsInstruction` push
 * notifications. Validates driver identity, instruction eligibility/freshness,
 * and active device binding ownership both before credential IO and again
 * inside the provider's late pre-send validation hook.
 */
@Injectable()
export class DriverPushService {
  constructor(
    @Inject(DRIVER_PUSH_PROVIDER)
    private readonly provider: DriverPushProvider,
    @Optional()
    @Inject(DriverProfileService)
    private readonly driverProfileService?: DriverProfileService,
    @Optional()
    @Inject(AuditNotificationService)
    private readonly auditNotificationService?: AuditNotificationService,
    @Optional()
    @Inject(DRIVER_PUSH_TARGET_RESOLVER)
    private readonly targetResolver?: DriverPushDeviceTargetResolver,
  ) {}

  isEnabled(): boolean {
    return (
      process.env[DRIVER_PUSH_FCM_ENABLED_ENV] === "true" &&
      this.provider.isConfigured()
    );
  }

  async sendUrgentInstruction(
    command: SendDriverUrgentInstructionCommand,
  ): Promise<DriverPushDeliveryResult> {
    const rawInstructionId = readNonBlankString(
      command?.instruction?.instructionId,
    );
    const driverId = readNonBlankString(command?.driverId);

    if (!this.isEnabled()) {
      const result: DriverPushDeliveryResult = {
        status: "blocked",
        reason: "configuration_blocked",
        instructionId: rawInstructionId,
        driverId,
        event: null,
        acceptedMessageIds: [],
        outcomes: [],
        invalidatedDevices: [],
      };
      this.recordAudit(result, command?.requestId);
      return result;
    }

    const instructionDriverId = readNonBlankString(
      command?.instruction?.driverId,
    );
    if (!driverId || !instructionDriverId) {
      const result: DriverPushDeliveryResult = {
        status: "rejected",
        reason: "invalid_driver_identity",
        instructionId: rawInstructionId,
        driverId,
        event: null,
        acceptedMessageIds: [],
        outcomes: [],
        invalidatedDevices: [],
      };
      this.recordAudit(result, command?.requestId);
      return result;
    }

    if (instructionDriverId !== driverId) {
      const result: DriverPushDeliveryResult = {
        status: "rejected",
        reason: "driver_identity_mismatch",
        instructionId: rawInstructionId,
        driverId,
        event: null,
        acceptedMessageIds: [],
        outcomes: [],
        invalidatedDevices: [],
      };
      this.recordAudit(result, command?.requestId);
      return result;
    }

    const evaluation = evaluateUrgentDriverOpsInstruction(
      command.instruction,
      Date.now(),
      command.defaultTtlSeconds,
    );
    if (!evaluation.eligible) {
      const result: DriverPushDeliveryResult = {
        status: "rejected",
        reason: evaluation.reason,
        instructionId: rawInstructionId,
        driverId,
        event: null,
        acceptedMessageIds: [],
        outcomes: [],
        invalidatedDevices: [],
      };
      this.recordAudit(result, command?.requestId);
      return result;
    }

    const { message: wireMessage } = evaluation;
    await this.driverProfileService?.prepareProfileAuthority(driverId);
    const candidateTargets =
      command.targets ??
      (await this.targetResolver?.resolveActiveTargets(driverId)) ??
      [];

    const outcomes: DriverPushDeviceOutcome[] = [];
    const invalidatedDevices: DriverPushDeviceInvalidationEvent[] = [];
    const acceptedMessageIds: string[] = [];
    const seenTargets = new Set<string>();
    const eligibleTargets: Array<{
      deviceId: string;
      bindingId: string;
      token: string;
      tokenSha256: string;
    }> = [];

    for (const target of candidateTargets) {
      const targetDriverId = readNonBlankString(target?.driverId);
      const bindingId = readNonBlankString(target?.bindingId) ?? "";
      const deviceId = readNonBlankString(target?.deviceId) ?? "";
      if (targetDriverId !== driverId) {
        outcomes.push({
          deviceId,
          bindingId,
          kind: "device_owner_mismatch",
          messageId: null,
          errorCode: null,
        });
        continue;
      }
      if (target.status !== "active") {
        outcomes.push({
          deviceId,
          bindingId,
          kind: "device_inactive",
          messageId: null,
          errorCode: null,
        });
        continue;
      }
      if (!deviceId || !bindingId || !isValidDeviceToken(target.token)) {
        outcomes.push({
          deviceId,
          bindingId,
          kind: "device_token_invalid",
          messageId: null,
          errorCode: null,
        });
        continue;
      }
      const tokenSha256 = sha256Hex(target.token);
      if (
        target.tokenSha256 !== undefined &&
        target.tokenSha256 !== tokenSha256
      ) {
        outcomes.push({
          deviceId,
          bindingId,
          kind: "device_token_mismatch",
          messageId: null,
          errorCode: null,
        });
        continue;
      }
      if (!this.hasActiveProfileBinding(driverId, bindingId, deviceId)) {
        outcomes.push({
          deviceId,
          bindingId,
          kind: "device_binding_inactive",
          messageId: null,
          errorCode: null,
        });
        continue;
      }
      const dedupeKey = `${deviceId}:${tokenSha256}`;
      if (seenTargets.has(dedupeKey)) {
        continue;
      }
      seenTargets.add(dedupeKey);
      eligibleTargets.push({
        deviceId,
        bindingId,
        token: target.token,
        tokenSha256,
      });
    }

    let blockedReason: "credential_rejected" | "configuration_blocked" | null =
      null;
    let transient = false;
    let internalError = false;
    let expired = false;
    let ineligibleBeforeSend = false;
    let maxRetryAfterSeconds = 0;

    for (const target of eligibleTargets) {
      if (Date.parse(wireMessage.data.expires_at) <= Date.now()) {
        expired = true;
        outcomes.push({
          deviceId: target.deviceId,
          bindingId: target.bindingId,
          kind: "expired",
          messageId: null,
          errorCode: null,
        });
        break;
      }

      const result = await this.provider.send(
        wireMessage,
        { deviceId: target.deviceId, token: target.token },
        async (signal) => {
          signal.throwIfAborted();
          if (!this.isEnabled()) {
            return false;
          }
          const latestEvaluation = evaluateUrgentDriverOpsInstruction(
            command.instruction,
            Date.now(),
            command.defaultTtlSeconds,
          );
          if (!latestEvaluation.eligible) {
            return false;
          }
          if (command.revalidateInstruction) {
            const instructionValid = await command.revalidateInstruction(
              command.instruction,
              signal,
            );
            signal.throwIfAborted();
            if (!instructionValid) {
              return false;
            }
          }
          if (this.driverProfileService) {
            await this.driverProfileService.prepareProfileAuthority(driverId);
            signal.throwIfAborted();
            if (
              !this.hasActiveProfileBinding(
                driverId,
                target.bindingId,
                target.deviceId,
              )
            ) {
              return false;
            }
          }
          if (command.revalidateTarget) {
            const targetValid = await command.revalidateTarget(
              {
                driverId,
                bindingId: target.bindingId,
                deviceId: target.deviceId,
                tokenSha256: target.tokenSha256,
              },
              signal,
            );
            signal.throwIfAborted();
            if (!targetValid) {
              return false;
            }
          } else if (this.targetResolver?.findTargetForValidation) {
            const currentTarget =
              await this.targetResolver.findTargetForValidation(
                driverId,
                target.deviceId,
                target.bindingId,
                signal,
              );
            signal.throwIfAborted();
            if (
              !currentTarget ||
              currentTarget.driverId.trim() !== driverId ||
              currentTarget.bindingId.trim() !== target.bindingId ||
              currentTarget.deviceId.trim() !== target.deviceId ||
              currentTarget.status !== "active" ||
              !isValidDeviceToken(currentTarget.token) ||
              currentTarget.token !== target.token ||
              (currentTarget.tokenSha256 !== undefined &&
                currentTarget.tokenSha256 !== target.tokenSha256)
            ) {
              return false;
            }
          }
          return true;
        },
      );

      outcomes.push({
        deviceId: target.deviceId,
        bindingId: target.bindingId,
        kind: result.kind,
        messageId: result.kind === "accepted" ? result.messageId : null,
        errorCode: "errorCode" in result ? (result.errorCode ?? null) : null,
      });

      if (result.kind === "accepted") {
        acceptedMessageIds.push(result.messageId);
      } else if (result.kind === "invalid") {
        const event: DriverPushDeviceInvalidationEvent = {
          driverId,
          bindingId: target.bindingId,
          deviceId: target.deviceId,
          tokenSha256: target.tokenSha256,
          reason: "provider_invalid",
          errorCode: result.errorCode ?? "INVALID_ARGUMENT",
        };
        invalidatedDevices.push(event);
        await command.onDeviceInvalidated?.(event);
        await this.targetResolver?.invalidateTarget?.(event);
      } else if (
        result.kind === "credential_rejected" ||
        result.kind === "configuration_blocked"
      ) {
        blockedReason = result.kind;
      } else if (result.kind === "transient") {
        transient = true;
        if (result.retryAfterSeconds !== undefined) {
          maxRetryAfterSeconds = Math.max(
            maxRetryAfterSeconds,
            result.retryAfterSeconds,
          );
        }
      } else if (result.kind === "internal_error") {
        internalError = true;
      } else if (result.kind === "ineligible") {
        ineligibleBeforeSend = true;
      } else if (result.kind === "expired") {
        expired = true;
        break;
      }
    }

    let deliveryResult: DriverPushDeliveryResult;
    if (acceptedMessageIds.length > 0) {
      deliveryResult = {
        status: "accepted",
        reason: null,
        instructionId: wireMessage.data.instruction_id,
        driverId,
        event: wireMessage.data.event,
        acceptedMessageIds,
        outcomes,
        invalidatedDevices,
      };
    } else if (blockedReason) {
      deliveryResult = {
        status: "blocked",
        reason: blockedReason,
        instructionId: wireMessage.data.instruction_id,
        driverId,
        event: wireMessage.data.event,
        acceptedMessageIds,
        outcomes,
        invalidatedDevices,
      };
    } else if (expired) {
      deliveryResult = {
        status: "rejected",
        reason: "instruction_expired",
        instructionId: wireMessage.data.instruction_id,
        driverId,
        event: wireMessage.data.event,
        acceptedMessageIds,
        outcomes,
        invalidatedDevices,
      };
    } else if (transient) {
      deliveryResult = {
        status: "failed",
        reason: "provider_transient_error",
        instructionId: wireMessage.data.instruction_id,
        driverId,
        event: wireMessage.data.event,
        acceptedMessageIds,
        outcomes,
        invalidatedDevices,
        ...(maxRetryAfterSeconds > 0
          ? { retryAfterSeconds: maxRetryAfterSeconds }
          : {}),
      };
    } else if (internalError) {
      deliveryResult = {
        status: "failed",
        reason: "provider_internal_error",
        instructionId: wireMessage.data.instruction_id,
        driverId,
        event: wireMessage.data.event,
        acceptedMessageIds,
        outcomes,
        invalidatedDevices,
      };
    } else if (ineligibleBeforeSend) {
      deliveryResult = {
        status: "rejected",
        reason: "ineligible_before_send",
        instructionId: wireMessage.data.instruction_id,
        driverId,
        event: wireMessage.data.event,
        acceptedMessageIds,
        outcomes,
        invalidatedDevices,
      };
    } else {
      deliveryResult = {
        status: "rejected",
        reason: "no_active_device",
        instructionId: wireMessage.data.instruction_id,
        driverId,
        event: wireMessage.data.event,
        acceptedMessageIds,
        outcomes,
        invalidatedDevices,
      };
    }

    this.recordAudit(deliveryResult, command.requestId);
    return deliveryResult;
  }

  private hasActiveProfileBinding(
    driverId: string,
    bindingId: string,
    deviceId: string,
  ): boolean {
    if (!this.driverProfileService) {
      return true;
    }
    const profile = this.driverProfileService.findProfileForDriver(driverId);
    if (!profile) {
      return false;
    }
    return profile.deviceBindings.some(
      (binding) =>
        binding.bindingId === bindingId &&
        binding.deviceId === deviceId &&
        binding.status === "active" &&
        binding.revokedAt === null,
    );
  }

  private recordAudit(result: DriverPushDeliveryResult, requestId?: string) {
    if (!this.auditNotificationService) {
      return;
    }
    const auditInput = {
      actorId: result.driverId ?? "system",
      actorType: "system" as const,
      tenantId: null,
      moduleName: "driver-profile",
      actionName: "send_driver_urgent_push",
      resourceType: "driver_ops_instruction",
      resourceId: result.instructionId ?? "unknown",
      newValuesSummary: {
        status: result.status,
        reason: result.reason,
        driverId: result.driverId,
        event: result.event,
        acceptedCount: result.acceptedMessageIds.length,
        invalidatedDeviceCount: result.invalidatedDevices.length,
        outcomes: result.outcomes.map((outcome) => ({
          deviceId: outcome.deviceId,
          bindingId: outcome.bindingId,
          kind: outcome.kind,
          errorCode: outcome.errorCode,
        })),
      },
      ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
    };
    this.auditNotificationService.recordAuditLog(auditInput);
  }
}
