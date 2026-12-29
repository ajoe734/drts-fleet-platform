import { randomUUID } from "node:crypto";
import {
  Body,
  Controller,
  Get,
  Headers,
  Optional,
  Patch,
  Post,
} from "@nestjs/common";

import type {
  ActionReceipt,
  CreateDriverProfileCommand,
  DriverProfileRecord,
  UpdateDriverProfileCommand,
} from "@drts/contracts";

import { toActionReceipt } from "../../common/action-receipt";
import { toApiSuccessEnvelope } from "../../common/api-envelope";
import {
  CurrentIdentity,
  RequireRealms,
  RequireScopes,
} from "../../common/auth";
import type { BootstrapRequestIdentity } from "../../common/auth";
import { buildUiRefreshMetadata } from "../../common/ui-read-model";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import { resolveAuditLogActorType } from "../incident/driver-ops-instruction";
import { DriverProfileService } from "./driver-profile.service";

@RequireRealms("system", "driver")
@Controller("driver/profile")
export class DriverProfileController {
  constructor(
    private readonly driverProfileService: DriverProfileService,
    @Optional()
    private readonly auditNotificationService?: AuditNotificationService,
  ) {}

  private resolveActionReceipt(
    actionName: string,
    profile: DriverProfileRecord,
    identity: BootstrapRequestIdentity | null,
    resolvedRequestId: string,
    message: string,
  ): ActionReceipt | undefined {
    if (!this.auditNotificationService) {
      return undefined;
    }
    const existing = this.auditNotificationService
      .getAuditLogsSnapshot?.()
      ?.find(
        (entry) =>
          entry.requestId === resolvedRequestId &&
          entry.resourceId === profile.driverId,
      );
    const actorType = resolveAuditLogActorType(identity?.actorType);
    const auditLog =
      existing ??
      this.auditNotificationService.recordAuditLog({
        actorId: identity?.actorId ?? profile.driverId,
        actorType,
        tenantId: identity?.tenantId ?? null,
        moduleName: "driver_profile",
        actionName,
        resourceType: "driver_profile",
        resourceId: profile.driverId,
        requestId: resolvedRequestId,
        newValuesSummary: {
          driverId: profile.driverId,
          updatedAt: profile.updatedAt,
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

  @Get()
  @RequireScopes("driver:read")
  async getProfile(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const profile = await this.driverProfileService.readProfile(
      identity?.actorId,
    );
    return toApiSuccessEnvelope<DriverProfileRecord>(
      {
        ...profile,
        refresh: buildUiRefreshMetadata({ staleAfterMs: 30_000 }),
      },
      requestId,
    );
  }

  @Post()
  @RequireScopes("driver:write")
  async createProfile(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body() command: CreateDriverProfileCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    const resolvedRequestId = requestId?.trim() || randomUUID();
    const profile = await this.driverProfileService.createProfile(
      identity?.actorId,
      command,
      resolvedRequestId,
    );
    const actionReceipt = this.resolveActionReceipt(
      "create_driver_profile",
      profile,
      identity,
      resolvedRequestId,
      "Driver profile created.",
    );
    return toApiSuccessEnvelope<DriverProfileRecord>(
      actionReceipt ? { ...profile, actionReceipt } : profile,
      resolvedRequestId,
    );
  }

  @Patch()
  @RequireScopes("driver:write")
  async updateProfile(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body() command: UpdateDriverProfileCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    const resolvedRequestId = requestId?.trim() || randomUUID();
    const profile = await this.driverProfileService.updateProfile(
      identity?.actorId,
      command,
      resolvedRequestId,
    );
    const actionReceipt = this.resolveActionReceipt(
      "update_driver_profile",
      profile,
      identity,
      resolvedRequestId,
      "Driver profile updated.",
    );
    return toApiSuccessEnvelope<DriverProfileRecord>(
      actionReceipt ? { ...profile, actionReceipt } : profile,
      resolvedRequestId,
    );
  }
}
