import {
  Body,
  Controller,
  Get,
  Headers,
  HttpStatus,
  Post,
  Query,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type {
  BindPlatformAccountCommand,
  PlatformPresenceSummary,
  RecordPlatformHeartbeatCommand,
  SetPlatformBusyCommand,
  SetPlatformOfflineCommand,
  SetPlatformOnlineCommand,
  UnbindPlatformAccountCommand,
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
} from "../../common/auth";
import type { BootstrapRequestIdentity } from "../../common/auth";
import { READ_HEAVY_RATE_LIMIT } from "../../common/throttling/rate-limit.constants";
import { PlatformPresenceService } from "./platform-presence.service";

@Controller("platform-presence")
export class PlatformPresenceController {
  constructor(private readonly service: PlatformPresenceService) {}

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

    const rec = await this.service.bindAccount(
      driverId,
      body.platformCode,
      body.accountId ?? null,
      { enforceDriverSelfService: this.isDriverCaller(identity) },
    );
    return toApiSuccessEnvelope(rec, requestId);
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
    return toApiSuccessEnvelope(rec, requestId);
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
    return toApiSuccessEnvelope(rec, requestId);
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

    const rec = await this.service.setOffline(driverId, body.platformCode, {
      ...(body.expectedAccountId !== undefined
        ? { expectedAccountId: body.expectedAccountId }
        : {}),
      ...(body.expectedBindingEpoch !== undefined
        ? { expectedBindingEpoch: body.expectedBindingEpoch }
        : {}),
      enforceDriverSelfService: this.isDriverCaller(identity),
    });
    return toApiSuccessEnvelope(rec, requestId);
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

    const rec = await this.service.setBusy(driverId, body.platformCode);
    return toApiSuccessEnvelope(rec, requestId);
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

    const rec = await this.service.recordHeartbeat(driverId, body.platformCode);
    return toApiSuccessEnvelope(rec, requestId);
  }
}
