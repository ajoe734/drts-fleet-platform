import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
} from "@nestjs/common";
import {
  EVIDENCE_RETENTION_FAMILIES,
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

import { VoiceBookingRepository } from "./voice-booking.repository";
import {
  VoicePolicyService,
  type KillSwitchScope,
} from "./voice-policy.service";
import {
  VoiceRetentionService,
  type LegalHoldReasonCode,
} from "./voice-retention.service";

const VALID_KILL_SWITCH_SCOPES = new Set<KillSwitchScope>([
  "global",
  "brand",
  "line",
  "language",
]);

const VALID_RETENTION_FAMILIES = new Set<string>(EVIDENCE_RETENTION_FAMILIES);

const VALID_LEGAL_HOLD_REASONS = new Set<LegalHoldReasonCode>([
  "complaint_escalation",
  "regulatory_inquiry",
  "settlement_dispute",
  "internal_investigation",
  "other",
]);

function resolveActor(
  identity: BootstrapRequestIdentity | null,
  fallbackActor?: string,
): string {
  const actor =
    identity?.principalId?.trim() ||
    identity?.actorId?.trim() ||
    identity?.subject?.trim() ||
    fallbackActor?.trim();
  if (!actor) {
    throw new ApiRequestError(
      401,
      "VOICE_GOVERNANCE_ACTOR_REQUIRED",
      "Authenticated operator identity is required.",
    );
  }
  return actor.slice(0, 100);
}

@Controller("admin/voice/governance")
@RequireRealms("platform", "ops")
export class VoiceGovernanceController {
  constructor(
    private readonly repository: VoiceBookingRepository,
    private readonly policyService: VoicePolicyService,
    private readonly retentionService: VoiceRetentionService,
  ) {}

  private requireDbRepository(): VoiceBookingRepository {
    if (!this.repository.isEnabled()) {
      throw new ApiRequestError(
        503,
        "VOICE_GOVERNANCE_DB_UNAVAILABLE",
        "Voice governance database is unavailable.",
      );
    }
    return this.repository;
  }

  @Get("kill-switches")
  async listKillSwitches(@Headers("x-request-id") requestId?: string) {
    const repo = this.requireDbRepository();
    const items = await this.policyService.listKillSwitchesDurable(repo);
    return toApiSuccessEnvelope({ items }, requestId);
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
      actorId?: string;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const scope = body?.scope?.trim() as KillSwitchScope | undefined;
    if (!scope || !VALID_KILL_SWITCH_SCOPES.has(scope)) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "scope must be one of global, brand, line, or language.",
      );
    }
    if (typeof body?.active !== "boolean") {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "active must be a boolean.",
      );
    }
    const actorId = resolveActor(identity, body?.actorId);
    const repo = this.requireDbRepository();
    const record = await this.policyService.setKillSwitchDurable(repo, {
      scope,
      scopeId: body.scopeId,
      active: body.active,
      reason: body.reason ?? "",
      actorId,
    });
    return toApiSuccessEnvelope(record, requestId);
  }

  @Get("lines")
  async listLines(@Headers("x-request-id") requestId?: string) {
    const repo = this.requireDbRepository();
    const items = await repo.listLineBindings();
    return toApiSuccessEnvelope({ items }, requestId);
  }

  @Post("lines")
  async upsertLine(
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
    const providerAccountId = body?.providerAccountId?.trim() ?? "";
    const dnis = body?.dnis?.trim() ?? "";
    const brandId = body?.brandId?.trim() ?? "";
    const operatingProfileId = body?.operatingProfileId?.trim() ?? "";
    if (!providerAccountId || !dnis || !brandId || !operatingProfileId) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "providerAccountId, dnis, brandId, and operatingProfileId are required.",
      );
    }
    const repo = this.requireDbRepository();
    const item = await repo.upsertLineBinding({
      providerAccountId,
      dnis,
      brandId,
      operatingProfileId,
      queueId: body?.queueId?.trim() || null,
      enabled: body?.enabled ?? true,
    });
    return toApiSuccessEnvelope(item, requestId);
  }

  @Patch("lines/:lineBindingId")
  async toggleLine(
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
    const repo = this.requireDbRepository();
    const item = await repo.setLineBindingEnabled(lineBindingId, body.enabled);
    if (!item) {
      throw new ApiRequestError(
        404,
        "VOICE_LINE_BINDING_NOT_FOUND",
        `Voice line binding ${lineBindingId} was not found.`,
      );
    }
    return toApiSuccessEnvelope(item, requestId);
  }

  @Get("resource-scopes")
  async listResourceScopes(@Headers("x-request-id") requestId?: string) {
    const repo = this.requireDbRepository();
    const items = await repo.listResourceScopes();
    return toApiSuccessEnvelope({ items }, requestId);
  }

  @Get("route-profiles")
  async listRouteProfiles(@Headers("x-request-id") requestId?: string) {
    const repo = this.requireDbRepository();
    const items = await repo.listRouteProfiles();
    return toApiSuccessEnvelope({ items }, requestId);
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
      actorId?: string;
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
    const placedBy = resolveActor(identity, body?.actorId);
    const hold = await this.retentionService.placeLegalHoldDurable({
      caseNumber: body?.caseNumber ?? "",
      evidenceFamily: evidenceFamily as EvidenceRetentionFamily,
      subjectRef: body?.subjectRef ?? "",
      reasonCode,
      placedBy,
      notes: body?.notes,
    });
    return toApiSuccessEnvelope(hold, requestId);
  }

  @Post("legal-holds/:holdId/release")
  async releaseLegalHold(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Param("holdId") holdId: string,
    @Body() body: { notes?: string; actorId?: string },
    @Headers("x-request-id") requestId?: string,
  ) {
    if (identity?.realm !== "platform") {
      throw new ApiRequestError(
        403,
        "LEGAL_HOLD_RELEASE_FORBIDDEN",
        "Only platform realm operators may release a legal hold.",
      );
    }
    const releasedBy = resolveActor(identity, body?.actorId);
    const hold = await this.retentionService.releaseLegalHoldDurable({
      holdId,
      releasedBy,
      releasedByRole: "platform_admin",
      notes: body?.notes,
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
      actorId?: string;
    },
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
    const operatorId = resolveActor(identity, body?.actorId);
    const report = await this.retentionService.runRetentionSweepDurable({
      family: family as EvidenceRetentionFamily,
      mode,
      operatorId,
    });
    return toApiSuccessEnvelope(report, requestId);
  }
}
