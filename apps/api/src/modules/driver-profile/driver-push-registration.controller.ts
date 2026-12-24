import { randomUUID } from "node:crypto";
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Post,
} from "@nestjs/common";

import { toApiSuccessEnvelope } from "../../common/api-envelope";
import {
  CurrentIdentity,
  RequireRealms,
  RequireScopes,
  type BootstrapRequestIdentity,
} from "../../common/auth";
import { DriverPushRegistrationService } from "./driver-push-registration.service";

@RequireRealms("driver")
@Controller("driver/profile/push-devices")
export class DriverPushRegistrationController {
  constructor(
    private readonly registrationService: DriverPushRegistrationService,
  ) {}

  @Post()
  @RequireScopes("driver:write")
  async registerPushDevice(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body() body: unknown,
    @Headers("x-request-id") requestId?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    const trimmedRequestId = requestId?.trim() || undefined;
    const trimmedIdempotencyKey = idempotencyKey?.trim() || undefined;
    const resolvedRequestId = trimmedRequestId ?? randomUUID();
    const effectiveIdempotencyKey =
      trimmedIdempotencyKey ?? trimmedRequestId ?? null;
    const registered = await this.registrationService.registerPushTarget(
      identity,
      body,
      resolvedRequestId,
      effectiveIdempotencyKey,
    );
    return toApiSuccessEnvelope(registered, resolvedRequestId);
  }

  @Delete(":bindingId")
  @RequireScopes("driver:write")
  async unregisterPushDevice(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Param("bindingId") bindingId: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const resolvedRequestId = requestId?.trim() || randomUUID();
    const result = await this.registrationService.unregisterDevice(
      identity,
      bindingId,
      resolvedRequestId,
    );
    return toApiSuccessEnvelope(result, resolvedRequestId);
  }

  @Get()
  @RequireScopes("driver:read")
  async listPushDevices(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const resolvedRequestId = requestId?.trim() || randomUUID();
    const result = await this.registrationService.listActiveDevices(identity);
    return toApiSuccessEnvelope(result, resolvedRequestId);
  }
}
