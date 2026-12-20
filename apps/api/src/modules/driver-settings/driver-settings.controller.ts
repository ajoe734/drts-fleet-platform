import {
  Body,
  Controller,
  Get,
  Headers,
  HttpStatus,
  Param,
  Patch,
} from "@nestjs/common";

import type {
  DriverSettings,
  UpdateDriverSettingsCommand,
} from "@drts/contracts";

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
  type BootstrapRequestIdentity,
} from "../../common/auth";
import { DriverSettingsService } from "./driver-settings.service";

@Controller("driver-settings")
export class DriverSettingsController {
  constructor(private readonly driverSettingsService: DriverSettingsService) {}

  @Get()
  @RequireRealms("system", "platform", "ops", "driver")
  @RequireScopes("driver:read")
  listAll(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Headers("x-request-id") requestId?: string,
  ) {
    if (identity?.realm === "driver") {
      const driverId = normalizeDriverId(identity.actorId);
      if (!driverId) return toApiSuccessEnvelope({ items: [] }, requestId);
      return this.readDriverSettings(driverId, (settings) =>
        toApiSuccessEnvelope({ items: [settings] }, requestId),
      );
    }
    return toApiSuccessEnvelope(
      { items: this.driverSettingsService.listAll() },
      requestId,
    );
  }

  @Get(":driverId")
  @RequireRealms("system", "platform", "ops", "driver")
  @RequireScopes("driver:read")
  getSettings(
    @Param("driverId") driverId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Headers("x-request-id") requestId?: string,
  ) {
    if (
      identity?.realm === "driver" &&
      !isDriverIdentityMatching(identity.actorId, driverId)
    ) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "DRIVER_SETTINGS_NOT_FOUND",
        "Driver settings not found.",
        { driverId },
      );
    }
    return this.readDriverSettings(driverId, (settings) =>
      toApiSuccessEnvelope(settings, requestId),
    );
  }

  private readDriverSettings<T>(
    driverId: string,
    project: (settings: DriverSettings) => T,
  ) {
    const settings = this.driverSettingsService.readForDriver(driverId);
    return settings instanceof Promise
      ? settings.then(project)
      : project(settings);
  }

  @Patch(":driverId")
  @RequireRealms("system", "driver")
  @RequireScopes("driver:write")
  updateSettings(
    @Param("driverId") driverId: string,
    @Body() command: UpdateDriverSettingsCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Headers("x-request-id") requestId?: string,
  ) {
    if (
      identity?.realm === "driver" &&
      !isDriverIdentityMatching(identity.actorId, driverId)
    ) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "DRIVER_SETTINGS_NOT_FOUND",
        "Driver settings not found.",
        { driverId },
      );
    }
    if (
      command.autoAcceptByPlatform?.owned === true &&
      identity?.realm !== "driver"
    ) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "DRIVER_CONSENT_REQUIRED",
        "Only the driver can opt in.",
      );
    }
    return this.driverSettingsService
      .updateSettings(driverId, command, requestId)
      .then((settings) => toApiSuccessEnvelope(settings, requestId));
  }
}
