import {
  Body,
  Controller,
  Get,
  Headers,
  Optional,
  Param,
  Patch,
  Post,
  Query,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import {
  EVIDENCE_RETENTION_FAMILIES,
  type AuditLogRecord,
  type EvidenceRetentionFamily,
} from "@drts/contracts";

import {
  ApiRequestError,
  toApiSuccessEnvelope,
} from "../../common/api-envelope";
import {
  CurrentIdentity,
  RequireRealms,
  type BootstrapRequestIdentity,
} from "../../common/auth";
import { DatabaseService } from "../../common/db";
import { VOICE_OPS_RATE_LIMIT } from "../../common/throttling/rate-limit.constants";
import { IdempotencyService } from "../../common/idempotency";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";

import {
  VoicePolicyService,
  isRuntimeEnforcedKillSwitchScope,
  resolveActiveVoiceRouteProfileTarget,
  type KillSwitchScope,
} from "./voice-policy.service";
import {
  VoiceRetentionService,
  type LegalHoldReasonCode,
} from "./voice-retention.service";

const VALID_RETENTION_FAMILIES = new Set<string>(EVIDENCE_RETENTION_FAMILIES);

const VALID_LEGAL_HOLD_REASONS = new Set<LegalHoldReasonCode>([
  "complaint_escalation",
  "regulatory_inquiry",
  "settlement_dispute",
  "internal_investigation",
  "other",
]);

function resolveActor(identity: BootstrapRequestIdentity | null): string {
  const actor =
    identity?.principalId?.trim() ||
    identity?.actorId?.trim() ||
    identity?.subject?.trim();
  if (!actor) {
    throw new ApiRequestError(
      401,
      "VOICE_GOVERNANCE_ACTOR_REQUIRED",
      "Authenticated operator identity is required.",
    );
  }
  return actor.slice(0, 100);
}

function resolveActorType(
  identity: BootstrapRequestIdentity | null,
): AuditLogRecord["actorType"] {
  if (identity?.realm === "ops") return "ops_user";
  if (identity?.realm === "platform") return "platform_admin";
  return "system";
}

function assertObjectOrUndefined(
  value: unknown,
  fieldName: string,
): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ApiRequestError(
      400,
      "VALIDATION_ERROR",
      `${fieldName} must be a JSON object.`,
    );
  }
  return value as Record<string, unknown>;
}

@Controller("admin/voice/governance")
@RequireRealms("platform", "ops")
@Throttle(VOICE_OPS_RATE_LIMIT)
export class VoiceGovernanceController {
  constructor(
    private readonly policyService: VoicePolicyService,
    private readonly retentionService: VoiceRetentionService,
    @Optional() private readonly databaseService?: DatabaseService,
    @Optional() private readonly idempotencyService?: IdempotencyService,
    @Optional()
    private readonly auditNotificationService?: AuditNotificationService,
  ) {}

  private requireDb(): DatabaseService {
    if (!this.databaseService?.isEnabled()) {
      throw new ApiRequestError(
        503,
        "VOICE_GOVERNANCE_DB_UNAVAILABLE",
        "Voice governance database is unavailable.",
      );
    }
    return this.databaseService;
  }

  private async recordGovernanceAudit(input: {
    identity: BootstrapRequestIdentity | null;
    actorId: string;
    actionName: string;
    resourceType: string;
    resourceId: string;
    newValuesSummary: Record<string, unknown>;
    requestId?: string | undefined;
  }): Promise<void> {
    if (!this.auditNotificationService) return;
    await this.auditNotificationService.recordAuditLogAsync({
      actorId: input.actorId,
      actorType: resolveActorType(input.identity),
      tenantId: null,
      moduleName: "voice-governance",
      actionName: input.actionName,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      newValuesSummary: input.newValuesSummary,
      ...(input.requestId ? { requestId: input.requestId } : {}),
    });
  }

  private async executeWithOptionalIdempotency<T>(options: {
    scope: string;
    idempotencyKey?: string | undefined;
    payload: unknown;
    execute: () => Promise<T>;
  }): Promise<T> {
    if (!this.idempotencyService) {
      return options.execute();
    }
    const result = await this.idempotencyService.execute<T>({
      scope: options.scope,
      idempotencyKey: options.idempotencyKey,
      payload: options.payload,
      required: false,
      execute: async () => ({
        data: await options.execute(),
        statusCode: 200,
      }),
    });
    return result.data;
  }

  @Get("kill-switches")
  async listKillSwitches(@Headers("x-request-id") requestId?: string) {
    const db = this.requireDb();
    const items = await this.policyService.listKillSwitchesDurable(db);
    return toApiSuccessEnvelope(
      {
        items,
        supportedScopes: ["global", "brand", "line"],
      },
      requestId,
    );
  }

  @Post("kill-switches")
  async setKillSwitch(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body()
    body: {
      scope?: string;
      scopeId?: string;
      active?: boolean;
      reason?: string;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const scope = body?.scope?.trim() as KillSwitchScope | undefined;
    if (!scope) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "scope must be one of global, brand, or line.",
      );
    }
    if (!isRuntimeEnforcedKillSwitchScope(scope)) {
      throw new ApiRequestError(
        400,
        "VOICE_KILL_SWITCH_SCOPE_NOT_RUNTIME_ENFORCED",
        `Kill switch scope '${scope}' has no production voice runtime reader and is not writable. Supported scopes: global, brand, line.`,
      );
    }
    if (typeof body?.active !== "boolean") {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "active must be a boolean.",
      );
    }
    const actorId = resolveActor(identity);
    const db = this.requireDb();
    const record = await this.policyService.setKillSwitchDurable(db, {
      scope,
      scopeId: body.scopeId,
      active: body.active,
      reason: body.reason ?? "",
      actorId,
    });
    await this.recordGovernanceAudit({
      identity,
      actorId,
      actionName: "voice_kill_switch_updated",
      resourceType: "voice_kill_switch",
      resourceId: record.flagKey,
      requestId,
      newValuesSummary: {
        flagKey: record.flagKey,
        scope: record.scope,
        scopeId: record.scopeId,
        active: record.active,
      },
    });
    return toApiSuccessEnvelope(record, requestId);
  }

  @Get("lines")
  async listLines(@Headers("x-request-id") requestId?: string) {
    const db = this.requireDb();
    const items = await this.policyService.listLineBindingsDurable(db);
    return toApiSuccessEnvelope({ items }, requestId);
  }

  @Post("lines")
  async upsertLine(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body()
    body: {
      providerAccountId?: string;
      dnis?: string;
      brandId?: string;
      operatingProfileId?: string;
      queueId?: string | null;
      enabled?: boolean;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const actorId = resolveActor(identity);
    const db = this.requireDb();
    const item = await this.policyService.upsertLineBindingDurable(db, {
      providerAccountId: body?.providerAccountId ?? "",
      dnis: body?.dnis ?? "",
      brandId: body?.brandId ?? "",
      operatingProfileId: body?.operatingProfileId ?? "",
      queueId: body?.queueId ?? null,
      enabled: body?.enabled ?? true,
    });
    await this.recordGovernanceAudit({
      identity,
      actorId,
      actionName: "voice_line_binding_upserted",
      resourceType: "voice_line_binding",
      resourceId: item.lineBindingId,
      requestId,
      newValuesSummary: {
        lineBindingId: item.lineBindingId,
        providerAccountId: item.providerAccountId,
        brandId: item.brandId,
        operatingProfileId: item.operatingProfileId,
        enabled: item.enabled,
        version: item.version,
      },
    });
    return toApiSuccessEnvelope(item, requestId);
  }

  @Patch("lines/:lineBindingId")
  async toggleLine(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Param("lineBindingId") lineBindingId: string,
    @Body() body: { enabled?: boolean },
    @Headers("x-request-id") requestId?: string,
  ) {
    if (typeof body?.enabled !== "boolean") {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "enabled must be a boolean.",
      );
    }
    const actorId = resolveActor(identity);
    const db = this.requireDb();
    const item = await this.policyService.setLineBindingEnabledDurable(
      db,
      lineBindingId,
      body.enabled,
    );
    if (!item) {
      throw new ApiRequestError(
        404,
        "VOICE_LINE_BINDING_NOT_FOUND",
        `Voice line binding ${lineBindingId} was not found.`,
      );
    }
    await this.recordGovernanceAudit({
      identity,
      actorId,
      actionName: "voice_line_binding_toggled",
      resourceType: "voice_line_binding",
      resourceId: item.lineBindingId,
      requestId,
      newValuesSummary: {
        lineBindingId: item.lineBindingId,
        enabled: item.enabled,
        version: item.version,
      },
    });
    return toApiSuccessEnvelope(item, requestId);
  }

  @Get("resource-scopes")
  async listResourceScopes(@Headers("x-request-id") requestId?: string) {
    const db = this.requireDb();
    const items = await this.policyService.listResourceScopesDurable(db);
    return toApiSuccessEnvelope({ items, readOnly: true }, requestId);
  }

  @Get("route-profiles")
  async listRouteProfiles(@Headers("x-request-id") requestId?: string) {
    const db = this.requireDb();
    const items = await this.policyService.listRouteProfilesDurable(db);
    const target = resolveActiveVoiceRouteProfileTarget();
    const published = items.some(
      (item) =>
        item.profileId === target.profileId && item.version === target.version,
    );
    return toApiSuccessEnvelope(
      {
        items,
        activeRuntimeTarget: {
          ...target,
          published,
          readOnlySelector: true,
        },
      },
      requestId,
    );
  }

  @Post("route-profiles")
  async publishRouteProfile(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body()
    body: {
      profileId?: string;
      version?: number;
      models?: Record<string, unknown>;
      languages?: string[];
      retryPolicy?: Record<string, unknown>;
      capabilities?: Record<string, unknown>;
      recordingPolicy?: Record<string, unknown>;
      humanFallback?: Record<string, unknown>;
    },
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const actorId = resolveActor(identity);
    const db = this.requireDb();
    const profilePayload = {
      profileId: body?.profileId?.trim() ?? "",
      version: Number(body?.version),
      models: assertObjectOrUndefined(body?.models, "models"),
      languages: Array.isArray(body?.languages) ? body.languages : [],
      retryPolicy: assertObjectOrUndefined(body?.retryPolicy, "retryPolicy"),
      capabilities: assertObjectOrUndefined(body?.capabilities, "capabilities"),
      recordingPolicy: assertObjectOrUndefined(
        body?.recordingPolicy,
        "recordingPolicy",
      ),
      humanFallback: assertObjectOrUndefined(
        body?.humanFallback,
        "humanFallback",
      ),
    };

    const record = await this.executeWithOptionalIdempotency({
      scope: "voice-governance:publish-route-profile",
      idempotencyKey,
      payload: profilePayload,
      execute: async () => {
        const published = await this.policyService.publishRouteProfileDurable(
          db,
          profilePayload,
        );
        await this.recordGovernanceAudit({
          identity,
          actorId,
          actionName: "voice_route_profile_published",
          resourceType: "voice_route_profile",
          resourceId: `${published.profileId}:v${published.version}`,
          requestId,
          newValuesSummary: {
            profileId: published.profileId,
            version: published.version,
            languages: published.languages,
          },
        });
        return published;
      },
    });
    return toApiSuccessEnvelope(record, requestId);
  }

  @Get("retention/policies")
  getRetentionPolicies(@Headers("x-request-id") requestId?: string) {
    const catalog = this.retentionService.getPolicyCatalog();
    return toApiSuccessEnvelope(catalog, requestId);
  }

  @Get("legal-holds")
  async listLegalHolds(
    @Query("status") status?: string,
    @Query("evidenceFamily") evidenceFamily?: string,
    @Query("caseNumber") caseNumber?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    if (status !== undefined && status !== "active" && status !== "released") {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "status filter must be 'active' or 'released'.",
      );
    }
    const items = await this.retentionService.listLegalHoldsDurable({
      ...(status ? { status } : {}),
      ...(evidenceFamily?.trim()
        ? { evidenceFamily: evidenceFamily.trim() }
        : {}),
      ...(caseNumber?.trim() ? { caseNumber: caseNumber.trim() } : {}),
    });
    return toApiSuccessEnvelope({ items }, requestId);
  }

  @Post("legal-holds")
  async placeLegalHold(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body()
    body: {
      caseNumber?: string;
      evidenceFamily?: string;
      subjectRef?: string;
      reasonCode?: string;
      notes?: string;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const evidenceFamily = body?.evidenceFamily?.trim() ?? "";
    const reasonCode = body?.reasonCode?.trim() as
      | LegalHoldReasonCode
      | undefined;
    if (!VALID_RETENTION_FAMILIES.has(evidenceFamily)) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "Unsupported evidenceFamily.",
      );
    }
    if (!reasonCode || !VALID_LEGAL_HOLD_REASONS.has(reasonCode)) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "Unsupported legal hold reasonCode.",
      );
    }
    const placedBy = resolveActor(identity);
    const hold = await this.retentionService.placeLegalHoldDurable({
      caseNumber: body?.caseNumber ?? "",
      evidenceFamily: evidenceFamily as EvidenceRetentionFamily,
      subjectRef: body?.subjectRef ?? "",
      reasonCode,
      placedBy,
      actorType: resolveActorType(identity),
      notes: body?.notes,
      requestId,
    });
    return toApiSuccessEnvelope(hold, requestId);
  }

  @Post("legal-holds/:holdId/release")
  async releaseLegalHold(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Param("holdId") holdId: string,
    @Body() body: { notes?: string },
    @Headers("x-request-id") requestId?: string,
  ) {
    if (identity?.realm !== "platform") {
      throw new ApiRequestError(
        403,
        "LEGAL_HOLD_RELEASE_FORBIDDEN",
        "Only platform realm operators may release a legal hold.",
      );
    }
    const releasedBy = resolveActor(identity);
    const hold = await this.retentionService.releaseLegalHoldDurable({
      holdId,
      releasedBy,
      releasedByRole: "platform_admin",
      actorType: resolveActorType(identity),
      notes: body?.notes,
      requestId,
    });
    return toApiSuccessEnvelope(hold, requestId);
  }

  @Get("retention/executions")
  async listRetentionExecutions(
    @Query("limit") rawLimit?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const limit =
      rawLimit !== undefined && rawLimit.trim() !== ""
        ? Number(rawLimit)
        : undefined;
    const items = await this.retentionService.listRetentionExecutionsDurable(
      limit !== undefined && Number.isFinite(limit) ? limit : 50,
    );
    return toApiSuccessEnvelope({ items }, requestId);
  }

  @Post("retention/sweep")
  async runRetentionSweep(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body()
    body: {
      family?: string;
      mode?: string;
    },
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const family = body?.family?.trim() ?? "";
    if (!VALID_RETENTION_FAMILIES.has(family)) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "Unsupported retention evidence family.",
      );
    }
    const mode = body?.mode === "apply" ? "apply" : "dry-run";
    if (mode === "apply" && identity?.realm !== "platform") {
      throw new ApiRequestError(
        403,
        "RETENTION_APPLY_FORBIDDEN",
        "Only platform realm operators may execute mode='apply' retention purges.",
      );
    }
    const operatorId = resolveActor(identity);
    const report = await this.executeWithOptionalIdempotency({
      scope: "voice-governance:retention-sweep",
      idempotencyKey,
      payload: { family, mode, operatorId },
      execute: () =>
        this.retentionService.runRetentionSweepDurable({
          family: family as EvidenceRetentionFamily,
          mode,
          operatorId,
          actorType: resolveActorType(identity),
          requestId,
        }),
    });
    return toApiSuccessEnvelope(report, requestId);
  }

  @Get("audit")
  listGovernanceAudit(
    @Query("limit") rawLimit?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const limit =
      rawLimit !== undefined && rawLimit.trim() !== "" ? Number(rawLimit) : 50;
    const items = this.retentionService.listGovernanceAuditRecords(
      Number.isFinite(limit) ? limit : 50,
    );
    return toApiSuccessEnvelope({ items }, requestId);
  }
}
