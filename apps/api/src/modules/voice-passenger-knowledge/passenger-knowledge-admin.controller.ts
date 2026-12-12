import { createHash } from "node:crypto";
import {
  Body,
  Controller,
  Get,
  Headers,
  Optional,
  Param,
  ParseIntPipe,
  Post,
  Query,
} from "@nestjs/common";

import {
  ApiRequestError,
  toApiSuccessEnvelope,
} from "../../common/api-envelope";
import {
  CurrentIdentity,
  RequireRealms,
  type BootstrapRequestIdentity,
} from "../../common/auth";
import { IdempotencyService } from "../../common/idempotency";

import { suggestColloquialAliases } from "./passenger-knowledge-alias-catalog";
import {
  PassengerKnowledgeRepository,
  type SubmitPassengerKnowledgeChunkInput,
} from "./passenger-knowledge.repository";
import {
  PASSENGER_KNOWLEDGE_VISIBILITY,
  type PassengerKnowledgeApprovalStatus,
} from "./passenger-knowledge.types";

const ALLOWED_APPROVAL_STATUSES = new Set<PassengerKnowledgeApprovalStatus>([
  "draft",
  "approved",
  "retired",
]);

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function resolveAdminActor(identity: BootstrapRequestIdentity | null): string {
  const actor =
    identity?.principalId?.trim() ||
    identity?.actorId?.trim() ||
    identity?.subject?.trim();
  if (!actor) {
    throw new ApiRequestError(
      401,
      "VOICE_KNOWLEDGE_ACTOR_REQUIRED",
      "Authenticated operator identity is required for knowledge governance.",
    );
  }
  return actor.slice(0, 100);
}

function normalizeOptionalScopeValue(
  value: string | null | undefined,
): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

@Controller("admin/voice/knowledge")
@RequireRealms("platform", "ops")
export class PassengerKnowledgeAdminController {
  constructor(
    private readonly repository: PassengerKnowledgeRepository,
    @Optional() private readonly idempotencyService?: IdempotencyService,
  ) {}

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

  @Get("documents")
  async listDocuments(
    @Query("tenantId") tenantId?: string,
    @Query("language") language?: string,
    @Query("approvalStatus") approvalStatus?: string,
    @Query("limit") rawLimit?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    let parsedStatus: PassengerKnowledgeApprovalStatus | undefined;
    if (approvalStatus?.trim()) {
      const candidate =
        approvalStatus.trim() as PassengerKnowledgeApprovalStatus;
      if (!ALLOWED_APPROVAL_STATUSES.has(candidate)) {
        throw new ApiRequestError(
          400,
          "VALIDATION_ERROR",
          "Invalid approvalStatus filter.",
        );
      }
      parsedStatus = candidate;
    }

    const parsedLimit =
      rawLimit !== undefined && rawLimit.trim() !== ""
        ? Number(rawLimit)
        : undefined;
    const items = await this.repository.listDocumentVersions({
      ...(tenantId?.trim() ? { tenantId: tenantId.trim() } : {}),
      ...(language?.trim() ? { language: language.trim() } : {}),
      ...(parsedStatus ? { approvalStatus: parsedStatus } : {}),
      ...(parsedLimit !== undefined && Number.isFinite(parsedLimit)
        ? { limit: parsedLimit }
        : {}),
    });

    return toApiSuccessEnvelope({ items }, requestId);
  }

  @Get("documents/:documentId/versions/:version")
  async getDocumentVersion(
    @Param("documentId") documentId: string,
    @Param("version", ParseIntPipe) version: number,
    @Headers("x-request-id") requestId?: string,
  ) {
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new ApiRequestError(400, "VALIDATION_ERROR", "Invalid version.");
    }
    const detail = await this.repository.getDocumentVersionDetail(
      documentId,
      version,
    );
    if (!detail) {
      throw new ApiRequestError(
        404,
        "PASSENGER_KNOWLEDGE_NOT_FOUND",
        `Passenger knowledge document ${documentId} v${version} was not found.`,
      );
    }
    return toApiSuccessEnvelope(detail, requestId);
  }

  @Post("documents")
  async submitDocument(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Body()
    body: {
      documentId?: string;
      sourceUri?: string;
      sourceHash?: string;
      tenantId?: string;
      lineId?: string | null;
      serviceAreaId?: string | null;
      productCode?: string | null;
      language?: string;
      visibility?: string;
      title?: string;
      effectiveFrom?: string;
      effectiveTo?: string | null;
      chunks?: Array<{
        ordinal?: number;
        heading?: string | null;
        body?: string;
        aliases?: string[];
      }>;
    },
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    if (
      body?.visibility !== undefined &&
      body.visibility.trim() !== PASSENGER_KNOWLEDGE_VISIBILITY
    ) {
      throw new ApiRequestError(
        400,
        "PASSENGER_KNOWLEDGE_VISIBILITY_FORBIDDEN",
        "Passenger knowledge corpus only accepts visibility='passenger'.",
      );
    }

    const tenantId = body?.tenantId?.trim() ?? "";
    const language = body?.language?.trim() ?? "";
    const title = body?.title?.trim() ?? "";
    if (!tenantId || !language || !title) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "tenantId, language, and title are required.",
      );
    }

    const rawChunks = Array.isArray(body?.chunks) ? body.chunks : [];
    if (rawChunks.length === 0) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "At least one content chunk is required.",
      );
    }

    const chunks: SubmitPassengerKnowledgeChunkInput[] = rawChunks.map(
      (chunk, idx) => {
        const chunkBody = chunk?.body?.trim() ?? "";
        if (!chunkBody) {
          throw new ApiRequestError(
            400,
            "VALIDATION_ERROR",
            `Chunk at index ${idx} must have a non-empty body.`,
          );
        }
        const heading = normalizeOptionalScopeValue(chunk.heading);
        const aliases = Array.from(
          new Set(
            (chunk.aliases ?? [])
              .map((alias) => String(alias).trim())
              .filter((alias) => alias.length > 0),
          ),
        );
        const ordinal =
          typeof chunk.ordinal === "number" &&
          Number.isSafeInteger(chunk.ordinal) &&
          chunk.ordinal >= 1
            ? chunk.ordinal
            : idx + 1;
        return {
          ordinal,
          heading,
          body: chunkBody,
          aliases,
          contentHash: sha256Hex(
            JSON.stringify({ ordinal, heading, body: chunkBody, aliases }),
          ),
        };
      },
    );

    const effectiveFromDate = body?.effectiveFrom?.trim()
      ? new Date(body.effectiveFrom.trim())
      : new Date();
    if (Number.isNaN(effectiveFromDate.getTime())) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "effectiveFrom must be a valid ISO timestamp.",
      );
    }

    let effectiveToIso: string | null = null;
    if (body?.effectiveTo?.trim()) {
      const effectiveToDate = new Date(body.effectiveTo.trim());
      if (
        Number.isNaN(effectiveToDate.getTime()) ||
        effectiveToDate.getTime() <= effectiveFromDate.getTime()
      ) {
        throw new ApiRequestError(
          400,
          "VALIDATION_ERROR",
          "effectiveTo must be a valid ISO timestamp strictly after effectiveFrom.",
        );
      }
      effectiveToIso = effectiveToDate.toISOString();
    }

    const createdBy = resolveAdminActor(identity);
    const sourceUri =
      body?.sourceUri?.trim() ||
      `admin://voice-knowledge/${encodeURIComponent(tenantId)}/${encodeURIComponent(title)}`;
    const contentHash = sha256Hex(
      JSON.stringify({
        tenantId,
        lineId: normalizeOptionalScopeValue(body?.lineId),
        serviceAreaId: normalizeOptionalScopeValue(body?.serviceAreaId),
        productCode: normalizeOptionalScopeValue(body?.productCode),
        language,
        title,
        effectiveFrom: effectiveFromDate.toISOString(),
        effectiveTo: effectiveToIso,
        chunks: chunks.map((c) => c.contentHash),
      }),
    );

    const submissionInput = {
      ...(body?.documentId?.trim()
        ? { documentId: body.documentId.trim() }
        : {}),
      sourceUri,
      sourceHash: body?.sourceHash?.trim() || contentHash,
      contentHash,
      tenantId,
      lineId: normalizeOptionalScopeValue(body?.lineId),
      serviceAreaId: normalizeOptionalScopeValue(body?.serviceAreaId),
      productCode: normalizeOptionalScopeValue(body?.productCode),
      language,
      title,
      effectiveFrom: effectiveFromDate.toISOString(),
      effectiveTo: effectiveToIso,
      createdBy,
      chunks,
    };

    const created = await this.executeWithOptionalIdempotency({
      scope: "voice-knowledge:submit-document",
      idempotencyKey,
      payload: submissionInput,
      execute: () => this.repository.submitDocumentVersion(submissionInput),
    });

    return toApiSuccessEnvelope(created, requestId);
  }

  @Post("documents/:documentId/versions/:version/approve")
  async approveDocument(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Param("documentId") documentId: string,
    @Param("version", ParseIntPipe) version: number,
    @Body()
    body: {
      reason?: string;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const actor = resolveAdminActor(identity);
    const detail = await this.repository.getDocumentVersionDetail(
      documentId,
      version,
    );
    if (!detail) {
      throw new ApiRequestError(
        404,
        "PASSENGER_KNOWLEDGE_NOT_FOUND",
        `Passenger knowledge document ${documentId} v${version} was not found.`,
      );
    }

    // Strict four-eyes rule: the submitter may never self-approve their own version.
    if (detail.document.createdBy === actor) {
      throw new ApiRequestError(
        403,
        "PASSENGER_KNOWLEDGE_FOUR_EYES_REQUIRED",
        "Four-eyes approval required: the submitter cannot approve their own knowledge document version.",
      );
    }

    await this.repository.approveDocumentVersion(
      documentId,
      version,
      actor,
      body?.reason?.trim(),
    );
    return toApiSuccessEnvelope(
      { documentId, version, status: "approved", approvedBy: actor },
      requestId,
    );
  }

  @Post("documents/:documentId/versions/:version/reject")
  async rejectDocument(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Param("documentId") documentId: string,
    @Param("version", ParseIntPipe) version: number,
    @Body() body: { reason?: string },
    @Headers("x-request-id") requestId?: string,
  ) {
    const reason = body?.reason?.trim();
    if (!reason) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "A non-empty reason is required to reject a knowledge document.",
      );
    }
    const actor = resolveAdminActor(identity);
    await this.repository.rejectDocumentVersion(
      documentId,
      version,
      actor,
      reason,
    );
    return toApiSuccessEnvelope(
      { documentId, version, status: "draft", action: "rejected", actor },
      requestId,
    );
  }

  @Post("documents/:documentId/versions/:version/retire")
  async retireDocument(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Param("documentId") documentId: string,
    @Param("version", ParseIntPipe) version: number,
    @Body() body: { reason?: string },
    @Headers("x-request-id") requestId?: string,
  ) {
    const reason = body?.reason?.trim();
    if (!reason) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "A non-empty reason is required to retire a knowledge document.",
      );
    }
    const actor = resolveAdminActor(identity);
    await this.repository.retireDocumentVersion(
      documentId,
      version,
      actor,
      reason,
    );
    return toApiSuccessEnvelope(
      { documentId, version, status: "retired", actor },
      requestId,
    );
  }

  @Post("aliases/suggest")
  previewColloquialAliases(
    @Body()
    body: {
      heading?: string | null;
      body?: string;
      existingAliases?: string[];
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const text = body?.body?.trim() ?? "";
    if (!text) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "body text is required to suggest colloquial aliases.",
      );
    }
    const suggestions = suggestColloquialAliases({
      heading: body.heading,
      body: text,
      existingAliases: body.existingAliases,
    });
    return toApiSuccessEnvelope({ suggestions }, requestId);
  }
}
