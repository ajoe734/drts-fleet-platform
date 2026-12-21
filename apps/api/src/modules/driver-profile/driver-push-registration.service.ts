import { HttpStatus, Injectable, Optional } from "@nestjs/common";

import { ApiRequestError } from "../../common/api-envelope";
import {
  normalizeDriverId,
  type BootstrapRequestIdentity,
} from "../../common/auth";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import { resolveAuditLogActorType } from "../incident/driver-ops-instruction";
import {
  DriverPushBindingRejectionError,
  DriverPushRegistrationConflictError,
  DriverPushTargetOperationError,
  DriverPushTargetRepository,
  DriverPushTargetStorageUnavailableError,
  type DriverPushTargetPlatform,
  type DriverPushTargetProvider,
  type DriverPushTargetRegistrationRecord,
  type RevokeDriverPushTargetResult,
} from "./driver-push-target.repository";

const DEMO_DRIVER_ALIASES: Record<string, string> = {
  "demo-driver": "drv-demo-001",
  "driver-demo-001": "drv-demo-001",
};

const MAX_DEVICE_TOKEN_LENGTH = 4096;
const MAX_APP_ID_LENGTH = 150;
const MAX_APP_VERSION_LENGTH = 50;
const MAX_BINDING_ID_LENGTH = 100;
const MAX_DEVICE_ID_LENGTH = 255;
const MAX_IDEMPOTENCY_KEY_LENGTH = 255;
const DEVICE_TOKEN_PATTERN = /^[\x21-\x7e]+$/;

interface ParsedRegisterCommand {
  platform: DriverPushTargetPlatform;
  provider: DriverPushTargetProvider;
  token: string;
  appId: string;
  appVersion: string;
  bindingId?: string;
  deviceId?: string;
}

const REGISTER_FIELDS: Record<string, keyof ParsedRegisterCommand> = {
  platform: "platform",
  provider: "provider",
  token: "token",
  appId: "appId",
  app_id: "appId",
  appVersion: "appVersion",
  app_version: "appVersion",
  bindingId: "bindingId",
  binding_id: "bindingId",
  deviceId: "deviceId",
  device_id: "deviceId",
};

function invalidCommand(
  message = "Invalid driver push device registration command.",
): never {
  throw new ApiRequestError(
    HttpStatus.BAD_REQUEST,
    "VALIDATION_ERROR",
    message,
  );
}

function parseBoundedText(
  value: string,
  field: string,
  maxLength: number,
): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) {
    invalidCommand(`Invalid ${field} field.`);
  }
  return trimmed;
}

function parseRegisterCommand(body: unknown): ParsedRegisterCommand {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    invalidCommand();
  }
  const normalized: Partial<Record<keyof ParsedRegisterCommand, string>> = {};
  for (const [key, item] of Object.entries(body)) {
    const canonical = Object.prototype.hasOwnProperty.call(REGISTER_FIELDS, key)
      ? REGISTER_FIELDS[key]
      : undefined;
    if (
      !canonical ||
      canonical in normalized ||
      typeof item !== "string" ||
      item.trim().length === 0
    ) {
      invalidCommand();
    }
    normalized[canonical] = item;
  }

  const platform = normalized.platform?.trim();
  if (platform !== "ios" && platform !== "android") {
    invalidCommand("platform must be 'ios' or 'android'.");
  }

  const provider =
    normalized.provider !== undefined ? normalized.provider.trim() : "fcm_v1";
  if (provider !== "fcm_v1") {
    invalidCommand("provider must be 'fcm_v1'.");
  }

  const token = normalized.token;
  if (
    !token ||
    token.length > MAX_DEVICE_TOKEN_LENGTH ||
    !DEVICE_TOKEN_PATTERN.test(token)
  ) {
    invalidCommand("Invalid push device token format.");
  }

  if (!normalized.appId || !normalized.appVersion) {
    invalidCommand("appId and appVersion are required.");
  }

  const result: ParsedRegisterCommand = {
    platform,
    provider,
    token,
    appId: parseBoundedText(normalized.appId, "appId", MAX_APP_ID_LENGTH),
    appVersion: parseBoundedText(
      normalized.appVersion,
      "appVersion",
      MAX_APP_VERSION_LENGTH,
    ),
  };
  if (normalized.bindingId !== undefined) {
    result.bindingId = parseBoundedText(
      normalized.bindingId,
      "bindingId",
      MAX_BINDING_ID_LENGTH,
    );
  }
  if (normalized.deviceId !== undefined) {
    result.deviceId = parseBoundedText(
      normalized.deviceId,
      "deviceId",
      MAX_DEVICE_ID_LENGTH,
    );
  }
  return result;
}

function mapRepositoryError(error: unknown): never {
  if (error instanceof DriverPushTargetStorageUnavailableError) {
    throw new ApiRequestError(
      HttpStatus.SERVICE_UNAVAILABLE,
      "DRIVER_PUSH_STORAGE_UNAVAILABLE",
      "Driver push target storage is unavailable.",
    );
  }
  if (error instanceof DriverPushBindingRejectionError) {
    switch (error.reason) {
      case "cross_driver_binding":
        throw new ApiRequestError(
          HttpStatus.FORBIDDEN,
          "DRIVER_DEVICE_BINDING_FORBIDDEN",
          "Device binding does not belong to the authenticated driver.",
        );
      case "binding_revoked":
      case "binding_not_found":
        throw new ApiRequestError(
          HttpStatus.FORBIDDEN,
          "DRIVER_DEVICE_BINDING_INACTIVE",
          "An active driver device binding is required.",
        );
      case "device_mismatch":
        throw new ApiRequestError(
          HttpStatus.FORBIDDEN,
          "DRIVER_DEVICE_BINDING_MISMATCH",
          "Provided deviceId does not match the authorized device binding.",
        );
      case "binding_ambiguous":
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "DRIVER_DEVICE_BINDING_AMBIGUOUS",
          "Multiple active bindings matched this device; provide bindingId.",
        );
    }
  }
  if (error instanceof DriverPushRegistrationConflictError) {
    switch (error.reason) {
      case "idempotency_key_conflict":
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "DRIVER_PUSH_REQUEST_CONFLICT",
          "Request idempotency key was already used for a different push registration payload.",
        );
      case "token_invalidated":
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "DRIVER_PUSH_TOKEN_STALE",
          "Push device token was already invalidated by the push provider.",
        );
      case "token_stale_for_binding":
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "DRIVER_PUSH_TOKEN_STALE",
          "Push device token was already superseded for this device binding.",
        );
    }
  }
  if (error instanceof DriverPushTargetOperationError) {
    throw new ApiRequestError(
      HttpStatus.INTERNAL_SERVER_ERROR,
      "DRIVER_PUSH_STORAGE_ERROR",
      "Failed to persist driver push device target.",
    );
  }
  throw error;
}

@Injectable()
export class DriverPushRegistrationService {
  constructor(
    private readonly repository: DriverPushTargetRepository,
    @Optional()
    private readonly auditNotificationService?: AuditNotificationService,
  ) {}

  private requireDriverContext(identity: BootstrapRequestIdentity | null): {
    driverId: string;
    sessionBindingId: string | null;
    tenantId: string | null;
  } {
    if (!identity) {
      throw new ApiRequestError(
        HttpStatus.UNAUTHORIZED,
        "AUTH_REQUIRED",
        "Authenticated driver session is required.",
      );
    }
    if (identity.realm !== "driver" || identity.actorType !== "driver_user") {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "DRIVER_REALM_REQUIRED",
        "Driver push registration requires an authenticated driver session.",
      );
    }
    const normalized = normalizeDriverId(identity.actorId);
    const driverId = normalized
      ? (DEMO_DRIVER_ALIASES[normalized] ?? normalized)
      : null;
    if (!driverId) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "DRIVER_REALM_REQUIRED",
        "Driver push registration requires an authenticated driver session.",
      );
    }
    const rawSessionId =
      typeof identity.sessionId === "string" ? identity.sessionId.trim() : "";
    const sessionBindingId =
      rawSessionId.length > 0 && !rawSessionId.startsWith("bootstrap:")
        ? rawSessionId
        : null;
    return {
      driverId,
      sessionBindingId,
      tenantId: identity.tenantId ?? null,
    };
  }

  async registerPushTarget(
    identity: BootstrapRequestIdentity | null,
    body: unknown,
    requestId?: string,
    idempotencyKey?: string | null,
  ): Promise<DriverPushTargetRegistrationRecord> {
    const { driverId, sessionBindingId, tenantId } =
      this.requireDriverContext(identity);
    const parsed = parseRegisterCommand(body);

    let effectiveIdempotencyKey: string | undefined;
    if (idempotencyKey === null) {
      effectiveIdempotencyKey = undefined;
    } else if (typeof idempotencyKey === "string") {
      const trimmed = idempotencyKey.trim();
      if (trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
        invalidCommand("Invalid idempotencyKey header.");
      }
      effectiveIdempotencyKey = trimmed || undefined;
    } else {
      const trimmed = requestId?.trim() ?? "";
      if (trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
        invalidCommand("Invalid requestId header.");
      }
      effectiveIdempotencyKey = trimmed || undefined;
    }

    let effectiveBindingId: string | undefined;
    if (sessionBindingId) {
      if (parsed.bindingId && parsed.bindingId !== sessionBindingId) {
        throw new ApiRequestError(
          HttpStatus.FORBIDDEN,
          "DRIVER_DEVICE_BINDING_FORBIDDEN",
          "Cannot register a push token for a different device binding.",
        );
      }
      effectiveBindingId = sessionBindingId;
    } else {
      if (!parsed.bindingId && !parsed.deviceId) {
        invalidCommand("An active device bindingId or deviceId is required.");
      }
      effectiveBindingId = parsed.bindingId;
    }

    let record: DriverPushTargetRegistrationRecord;
    try {
      record = await this.repository.registerTarget({
        driverId,
        ...(effectiveBindingId ? { bindingId: effectiveBindingId } : {}),
        ...(parsed.deviceId ? { deviceId: parsed.deviceId } : {}),
        ...(effectiveIdempotencyKey
          ? { idempotencyKey: effectiveIdempotencyKey }
          : {}),
        platform: parsed.platform,
        provider: parsed.provider,
        appId: parsed.appId,
        appVersion: parsed.appVersion,
        token: parsed.token,
      });
    } catch (error) {
      mapRepositoryError(error);
    }

    this.recordSafeAudit({
      driverId,
      actorType: identity?.actorType,
      tenantId,
      actionName: "register_driver_push_target",
      resourceId: record.bindingId,
      requestId,
      summary: {
        driverId: record.driverId,
        bindingId: record.bindingId,
        deviceId: record.deviceId,
        platform: record.platform,
        provider: record.provider,
        status: record.status,
        tokenSha256Prefix: record.tokenSha256.slice(0, 8),
      },
    });

    return record;
  }

  async unregisterDevice(
    identity: BootstrapRequestIdentity | null,
    bindingIdParam: string,
    requestId?: string,
  ): Promise<RevokeDriverPushTargetResult> {
    const { driverId, sessionBindingId, tenantId } =
      this.requireDriverContext(identity);
    const bindingId =
      typeof bindingIdParam === "string" ? bindingIdParam.trim() : "";
    if (!bindingId || bindingId.length > MAX_BINDING_ID_LENGTH) {
      invalidCommand("Invalid bindingId parameter.");
    }
    if (sessionBindingId && bindingId !== sessionBindingId) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "DRIVER_DEVICE_BINDING_FORBIDDEN",
        "Cannot unregister a push token for a different device binding.",
      );
    }

    let result: RevokeDriverPushTargetResult;
    try {
      result = await this.repository.revokeTargetForBinding({
        driverId,
        bindingId,
        reason: "driver_unregistered",
      });
    } catch (error) {
      if (
        error instanceof DriverPushBindingRejectionError &&
        error.reason === "binding_not_found"
      ) {
        throw new ApiRequestError(
          HttpStatus.NOT_FOUND,
          "DRIVER_DEVICE_BINDING_NOT_FOUND",
          "Driver device binding was not found.",
        );
      }
      mapRepositoryError(error);
    }

    this.recordSafeAudit({
      driverId,
      actorType: identity?.actorType,
      tenantId,
      actionName: "unregister_driver_push_target",
      resourceId: result.bindingId,
      requestId,
      summary: {
        driverId,
        bindingId: result.bindingId,
        deviceId: result.deviceId,
        revoked: result.revoked,
        revokedAt: result.revokedAt,
      },
    });

    return result;
  }

  async listActiveDevices(
    identity: BootstrapRequestIdentity | null,
  ): Promise<{ items: DriverPushTargetRegistrationRecord[] }> {
    const { driverId } = this.requireDriverContext(identity);
    try {
      const items = await this.repository.listActiveTargetsForDriver(driverId);
      return { items };
    } catch (error) {
      mapRepositoryError(error);
    }
  }

  private recordSafeAudit(input: {
    driverId: string;
    actorType?: string | null | undefined;
    tenantId: string | null;
    actionName: string;
    resourceId: string;
    requestId?: string | undefined;
    summary: Record<string, unknown>;
  }): void {
    if (!this.auditNotificationService) {
      return;
    }
    const trimmedRequestId = input.requestId?.trim();
    this.auditNotificationService.recordAuditLog({
      actorId: input.driverId,
      actorType: resolveAuditLogActorType(input.actorType),
      tenantId: input.tenantId,
      moduleName: "driver-profile",
      actionName: input.actionName,
      resourceType: "driver_push_device_target",
      resourceId: input.resourceId,
      newValuesSummary: input.summary,
      ...(trimmedRequestId ? { requestId: trimmedRequestId } : {}),
    });
  }
}
