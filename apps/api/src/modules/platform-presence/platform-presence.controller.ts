import { randomUUID } from "node:crypto";
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpStatus,
  Optional,
  Post,
  Query,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type {
  ActionReceipt,
  BindPlatformAccountCommand,
  PlatformPresenceRecord,
  PlatformPresenceSummary,
  RecordPlatformHeartbeatCommand,
  SetPlatformBusyCommand,
  SetPlatformOfflineCommand,
  SetPlatformOnlineCommand,
  UnbindPlatformAccountCommand,
} from "@drts/contracts";
import { toActionReceipt } from "../../common/action-receipt";
import {
  ApiRequestError,
  toApiSuccessEnvelope,
} from "../../common/api-envelope";
import {
  CurrentIdentity,
  RequireRealms,
  RequireScopes,
  isDriverIdentityMatching,
  normalizeDriverId,
} from "../../common/auth";
import type { BootstrapRequestIdentity } from "../../common/auth";
import { READ_HEAVY_RATE_LIMIT } from "../../common/throttling/rate-limit.constants";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import { resolveAuditLogActorType } from "../incident/driver-ops-instruction";
import { PlatformPresenceService } from "./platform-presence.service";

@Controller("platform-presence")
export class PlatformPresenceController {
  constructor(
    private readonly service: PlatformPresenceService,
    @Optional()
    private readonly auditNotificationService?: AuditNotificationService,
  ) {}

  private buildMutationReceipt(
    actionName: string,
    record: PlatformPresenceRecord,
    identity: BootstrapRequestIdentity | null,
    resolvedRequestId: string,
    message: string,
  ): ActionReceipt | undefined {
    if (!this.auditNotificationService) {
      return undefined;
    }
    const actorType = resolveAuditLogActorType(identity?.actorType);
    const auditLog = this.auditNotificationService.recordAuditLog({
      actorId: identity?.actorId ?? record.driverId,
      actorType,
      tenantId: identity?.tenantId ?? null,
      moduleName: "platform_presence",
      actionName,
      resourceType: "platform_presence",
      resourceId: `${record.driverId}:${record.platformCode}`,
      requestId: resolvedRequestId,
      newValuesSummary: {
        platformCode: record.platformCode,
        status: record.status,
        bindingState: record.bindingState ?? null,
      },
    });
    return {
      ...toActionReceipt({
        auditLog,
        actionId: resolvedRequestId,
        message,
      }),
      requestId: auditLog.requestId,
      actorId: auditLog.actorId,
      actorType: auditLog.actorType,
      tenantId: auditLog.tenantId,
      actionName,
      createdAt: auditLog.createdAt,
    };
  }

  private resolveDriverId(
    identity: BootstrapRequestIdentity | null,
    requestedDriverId?: string,
  ) {
    if (identity?.realm === "driver" || identity?.actorType === "driver_user") {
      const actorId = identity.actorId;
      if (!actorId) {
        throw new ApiRequestError(
          HttpStatus.UNAUTHORIZED,
          "DRIVER_IDENTITY_REQUIRED",
          "Driver identity actorId is required.",
        );
      }
      const normalizedDriverId = requestedDriverId?.trim();
      if (
        normalizedDriverId &&
        !isDriverIdentityMatching(actorId, normalizedDriverId)
      ) {
        throw new ApiRequestError(
          HttpStatus.FORBIDDEN,
          "DRIVER_IDENTITY_MISMATCH",
          "Driver identity may only access its own platform presence.",
          { actorId, requestedDriverId: normalizedDriverId },
        );
      }
      return normalizeDriverId(actorId)!;
    }

    const normalizedDriverId = requestedDriverId?.trim();
    if (normalizedDriverId) {
      return normalizedDriverId;
    }

    throw new ApiRequestError(
      HttpStatus.BAD_REQUEST,
      "DRIVER_ID_REQUIRED",
      "driverId query is required when the caller is not a driver bootstrap identity.",
    );
  }

  private isDriverCaller(identity: BootstrapRequestIdentity | null): boolean {
    return identity?.realm === "driver" || identity?.actorType === "driver_user";
  }

  private hasWriteScope(identity: BootstrapRequestIdentity | null): boolean {
    if (!identity) {
      return false;
    }
    if (
      !this.isDriverCaller(identity) &&
      identity.realm !== "system" &&
      identity.actorType !== "system"
    ) {
      return false;
    }
    const scopes = Array.isArray(identity.scopes) ? identity.scopes : [];
    return (
      scopes.includes("driver:write") ||
      scopes.includes("driver:*") ||
      scopes.includes("*")
    );
  }

  private assertWritePermission(
    identity: BootstrapRequestIdentity | null,
  ): void {
    if (!this.hasWriteScope(identity)) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "DRIVER_WRITE_FORBIDDEN",
        "Caller lacks driver:write permission for platform presence mutations.",
      );
    }
  }

  @Get()
  @RequireRealms("system", "platform", "ops", "driver")
  @RequireScopes("driver:read")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getSummary(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Query("driverId") requestedDriverId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const driverId = this.resolveDriverId(identity, requestedDriverId);

    // The bindable-catalog overlay (a synthesized `not_bound` row for a
    // platform the driver has never touched) is a Driver App self-service
    // affordance only: ops/system/platform callers must see only real
    // active/bound presences, not synthesized rows or post-unbind offline
    // rows without an accountId (which fallback logic that checks
    // `presences.length` would treat as a bound account).
    const summary = this.isDriverCaller(identity)
      ? await this.service.summaryWithBindableCatalog(driverId, {
          canWrite: this.hasWriteScope(identity),
        })
      : await this.service.summaryForNonDriver(driverId);
    return toApiSuccessEnvelope<PlatformPresenceSummary>(summary, requestId);
  }

  @Post("bind")
  @RequireRealms("system", "driver")
  @RequireScopes("driver:write")
  async bindAccount(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body() body: BindPlatformAccountCommand,
    @Query("driverId") requestedDriverId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    this.assertWritePermission(identity);
    const driverId = this.resolveDriverId(identity, requestedDriverId);
    const resolvedRequestId = requestId?.trim() || randomUUID();

    const rec = await this.service.bindAccount(
      driverId,
      body.platformCode,
      body.accountId ?? null,
      { enforceDriverSelfService: this.isDriverCaller(identity) },
    );
    const actionReceipt = this.buildMutationReceipt(
      "bind_platform_account",
      rec,
      identity,
      resolvedRequestId,
      `Platform ${rec.platformCode} bound.`,
    );
    return toApiSuccessEnvelope(
      actionReceipt ? { ...rec, actionReceipt } : rec,
      resolvedRequestId,
    );
  }

  @Post("unbind")
  @RequireRealms("system", "driver")
  @RequireScopes("driver:write")
  async unbindAccount(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body() body: UnbindPlatformAccountCommand,
    @Query("driverId") requestedDriverId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    this.assertWritePermission(identity);
    const driverId = this.resolveDriverId(identity, requestedDriverId);
    const resolvedRequestId = requestId?.trim() || randomUUID();

    const rec = await this.service.unbindAccount(driverId, body.platformCode, {
      ...(body.expectedAccountId !== undefined
        ? { expectedAccountId: body.expectedAccountId }
        : {}),
      ...(body.expectedBindingEpoch !== undefined
        ? { expectedBindingEpoch: body.expectedBindingEpoch }
        : {}),
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
      enforceDriverSelfService: this.isDriverCaller(identity),
    });
    const actionReceipt = this.buildMutationReceipt(
      "unbind_platform_account",
      rec,
      identity,
      resolvedRequestId,
      `Platform ${rec.platformCode} unbound.`,
    );
    return toApiSuccessEnvelope(
      actionReceipt ? { ...rec, actionReceipt } : rec,
      resolvedRequestId,
    );
  }

  @Post("online")
  @RequireRealms("system", "driver")
  @RequireScopes("driver:write")
  async setOnline(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body() body: SetPlatformOnlineCommand,
    @Query("driverId") requestedDriverId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    this.assertWritePermission(identity);
    const driverId = this.resolveDriverId(identity, requestedDriverId);
    const resolvedRequestId = requestId?.trim() || randomUUID();

    const rec = await this.service.setOnline(
      driverId,
      body.platformCode,
      body.tokenExpiresAt,
      {
        ...(body.expectedAccountId !== undefined
          ? { expectedAccountId: body.expectedAccountId }
          : {}),
        ...(body.expectedBindingEpoch !== undefined
          ? { expectedBindingEpoch: body.expectedBindingEpoch }
          : {}),
        enforceDriverSelfService: this.isDriverCaller(identity),
      },
    );
    const actionReceipt = this.buildMutationReceipt(
      "set_platform_online",
      rec,
      identity,
      resolvedRequestId,
      `Platform ${rec.platformCode} set online.`,
    );
    return toApiSuccessEnvelope(
      actionReceipt ? { ...rec, actionReceipt } : rec,
      resolvedRequestId,
    );
  }

  @Post("offline")
  @RequireRealms("system", "driver")
  @RequireScopes("driver:write")
  async setOffline(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body() body: SetPlatformOfflineCommand,
    @Query("driverId") requestedDriverId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    this.assertWritePermission(identity);
    const driverId = this.resolveDriverId(identity, requestedDriverId);
    const resolvedRequestId = requestId?.trim() || randomUUID();

    const rec = await this.service.setOffline(driverId, body.platformCode, {
      ...(body.expectedAccountId !== undefined
        ? { expectedAccountId: body.expectedAccountId }
        : {}),
      ...(body.expectedBindingEpoch !== undefined
        ? { expectedBindingEpoch: body.expectedBindingEpoch }
        : {}),
      enforceDriverSelfService: this.isDriverCaller(identity),
    });
    const actionReceipt = this.buildMutationReceipt(
      "set_platform_offline",
      rec,
      identity,
      resolvedRequestId,
      `Platform ${rec.platformCode} set offline.`,
    );
    return toApiSuccessEnvelope(
      actionReceipt ? { ...rec, actionReceipt } : rec,
      resolvedRequestId,
    );
  }

  @Post("busy")
  @RequireRealms("system", "driver")
  @RequireScopes("driver:write")
  async setBusy(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body() body: SetPlatformBusyCommand,
    @Query("driverId") requestedDriverId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    this.assertWritePermission(identity);
    const driverId = this.resolveDriverId(identity, requestedDriverId);
    const resolvedRequestId = requestId?.trim() || randomUUID();

    const rec = await this.service.setBusy(driverId, body.platformCode);
    const actionReceipt = this.buildMutationReceipt(
      "set_platform_busy",
      rec,
      identity,
      resolvedRequestId,
      `Platform ${rec.platformCode} set busy.`,
    );
    return toApiSuccessEnvelope(
      actionReceipt ? { ...rec, actionReceipt } : rec,
      resolvedRequestId,
    );
  }

  @Post("heartbeat")
  @RequireRealms("system", "driver")
  @RequireScopes("driver:write")
  async recordHeartbeat(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body() body: RecordPlatformHeartbeatCommand,
    @Query("driverId") requestedDriverId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    this.assertWritePermission(identity);
    const driverId = this.resolveDriverId(identity, requestedDriverId);
    const resolvedRequestId = requestId?.trim() || randomUUID();

    const rec = await this.service.recordHeartbeat(driverId, body.platformCode);
    if (!rec) {
      return toApiSuccessEnvelope(rec, resolvedRequestId);
    }
    const actionReceipt = this.buildMutationReceipt(
      "record_platform_heartbeat",
      rec,
      identity,
      resolvedRequestId,
      `Platform ${rec.platformCode} heartbeat recorded.`,
    );
    return toApiSuccessEnvelope(
      actionReceipt ? { ...rec, actionReceipt } : rec,
      resolvedRequestId,
    );
  }
}
