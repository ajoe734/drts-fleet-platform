import { randomUUID } from "node:crypto";
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from "@nestjs/common";
import {
  createSubsidyDraftSchema,
  updateSubsidyDraftSchema,
  publishSubsidyRuleSchema,
} from "@drts/contracts";
import {
  ApiRequestError,
  toApiSuccessEnvelope,
} from "../../common/api-envelope";
import {
  CurrentIdentity,
  type BootstrapRequestIdentity,
} from "../../common/auth";
import {
  applyIdempotentResponseHeaders,
  type PassthroughResponseLike,
} from "../../common/idempotency-http";
import { SubsidyRuleRepository } from "./subsidy-rule.repository";

function requireAdmin(identity: BootstrapRequestIdentity | null) {
  const actor = identity?.actorId?.trim();
  if (
    !actor ||
    identity?.realm !== "platform" ||
    identity.actorType !== "platform_admin"
  ) {
    throw new ApiRequestError(
      403,
      "SUBSIDY_ADMIN_REQUIRED",
      "An authenticated platform administrator is required.",
    );
  }
  return actor;
}

function positiveId(value: string) {
  if (
    typeof value !== "string" ||
    !/^[1-9]\d*$/.test(value) ||
    Number(value) > 2147483647
  ) {
    throw new ApiRequestError(
      400,
      "SUBSIDY_INVALID_VERSION",
      "A positive version and revision are required.",
    );
  }
  return Number(value);
}

function validated<T>(
  result: { success: true; data: T } | { success: false },
): T {
  if (!result.success) {
    throw new ApiRequestError(
      400,
      "SUBSIDY_INVALID_COMMAND",
      "Invalid subsidy rule command.",
    );
  }
  return result.data;
}

// BootstrapAuthGuard applies the platform-admin realm and foundation:read/write
// policy to this prefix. No identity or policy parameters come from the body.
@Controller("platform-admin/subsidy-rules")
export class SubsidyRuleController {
  constructor(private readonly rules: SubsidyRuleRepository) {}

  @Get()
  async list(@Headers("x-request-id") requestId?: string) {
    return toApiSuccessEnvelope({ items: await this.rules.list() }, requestId);
  }

  @Get("versions")
  async versions(@Headers("x-request-id") requestId?: string) {
    return toApiSuccessEnvelope(
      { items: await this.rules.list(true) },
      requestId,
    );
  }

  @Post()
  async create(
    @Body() body: unknown,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Res({ passthrough: true }) response: PassthroughResponseLike,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const actor = requireAdmin(identity);
    const command = validated(createSubsidyDraftSchema.safeParse(body));
    const result = await this.rules.create(command, actor, idempotencyKey);
    applyIdempotentResponseHeaders(response, result);
    return toApiSuccessEnvelope(result.data, requestId);
  }

  @Patch(":version")
  async update(
    @Param("version") version: string,
    @Body() body: unknown,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Res({ passthrough: true }) response: PassthroughResponseLike,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const actor = requireAdmin(identity);
    const command = validated(updateSubsidyDraftSchema.safeParse(body));
    const result = await this.rules.update(
      positiveId(version),
      command,
      actor,
      idempotencyKey,
    );
    applyIdempotentResponseHeaders(response, result);
    return toApiSuccessEnvelope(result.data, requestId);
  }

  @Delete(":version")
  async delete(
    @Param("version") version: string,
    @Query("revision") revision: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.rules.delete(positiveId(version), positiveId(revision)),
      requestId,
    );
  }

  @Post(":version/publish")
  async publish(
    @Param("version") version: string,
    @Body() body: unknown,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Res({ passthrough: true }) response: PassthroughResponseLike,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const actor = requireAdmin(identity);
    const command = validated(publishSubsidyRuleSchema.safeParse(body));
    const trace = requestId || identity?.requestId || randomUUID();
    const result = await this.rules.publish(
      positiveId(version),
      command,
      actor,
      idempotencyKey,
      trace,
    );
    applyIdempotentResponseHeaders(response, result);
    return toApiSuccessEnvelope(result.data, trace);
  }
}
