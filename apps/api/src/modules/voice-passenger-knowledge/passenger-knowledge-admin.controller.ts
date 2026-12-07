import { createHash } from "node:crypto";
import {
  Body,
  Controller,
  Get,
  Headers,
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

function resolveAdminActor(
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
  constructor(private readonly repository: PassengerKnowledgeRepository) {}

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
      createdBy?: string;
      chunks?: Array<{
        ordinal?: number;
        heading?: string | null;
        body?: string;
        aliases?: string[];
      }>;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    if (
      body.visibility !== undefined &&
      body.visibility.trim() !== PASSENGER_KNOWLEDGE_VISIBILITY
    ) {
      throw new ApiRequestError(
        400,
        "PASSENGER_KNOWLEDGE_VISIBILITY_FORBIDDEN",
        "Passenger knowledge corpus only permits visibility='passenger'.",
      );
    }

    const tenantId = body.tenantId?.trim() ?? "";
    const language = body.language?.trim() ?? "";
    const title = body.title?.trim() ?? "";
    const sourceUri =
      body.sourceUri?.trim() ||
      `drts://passenger-knowledge/${tenantId || "tenant"}/${Date.now()}`;
    const effectiveFromRaw = body.effectiveFrom?.trim() ?? "";
    const effectiveToRaw = normalizeOptionalScopeValue(body.effectiveTo);

    if (!tenantId || !language || !title || !effectiveFromRaw) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "tenantId, language, title, and effectiveFrom are required.",
      );
    }
    const effectiveFromDate = new Date(effectiveFromRaw);
    if (Number.isNaN(effectiveFromDate.getTime())) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "effectiveFrom must be a valid ISO-8601 timestamp.",
      );
    }
    let effectiveToIso: string | null = null;
    if (effectiveToRaw !== null) {
      const effectiveToDate = new Date(effectiveToRaw);
      if (
        Number.isNaN(effectiveToDate.getTime()) ||
        effectiveToDate.getTime() <= effectiveFromDate.getTime()
      ) {
        throw new ApiRequestError(
          400,
          "VALIDATION_ERROR",
          "effectiveTo must be a valid ISO-8601 timestamp after effectiveFrom.",
        );
      }
      effectiveToIso = effectiveToDate.toISOString();
    }

    if (!Array.isArray(body.chunks) || body.chunks.length === 0) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "At least one non-empty chunk is required.",
      );
    }

    const chunks: SubmitPassengerKnowledgeChunkInput[] = body.chunks.map(
      (chunk, idx) => {
        const chunkBody = chunk.body?.trim() ?? "";
        if (!chunkBody) {
          throw new ApiRequestError(
            400,
            "VALIDATION_ERROR",
            `Chunk #${idx + 1} body must not be empty.`,
          );
        }
        const heading = normalizeOptionalScopeValue(chunk.heading);
        const aliases = Array.from(
          new Set(
            (chunk.aliases ?? [])
              .map((a) => a.trim())
              .filter((a) => a.length > 0),
          ),
        );
        const ordinal =
          typeof chunk.ordinal === "number" &&
          Number.isSafeInteger(chunk.ordinal)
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

    const createdBy = resolveAdminActor(identity, body.createdBy);
    const contentHash = sha256Hex(
      JSON.stringify({
        tenantId,
        lineId: normalizeOptionalScopeValue(body.lineId),
        serviceAreaId: normalizeOptionalScopeValue(body.serviceAreaId),
        productCode: normalizeOptionalScopeValue(body.productCode),
        language,
        title,
        effectiveFrom: effectiveFromDate.toISOString(),
        effectiveTo: effectiveToIso,
        chunks: chunks.map((c) => c.contentHash),
      }),
    );

    const created = await this.repository.submitDocumentVersion({
      ...(body.documentId?.trim()
        ? { documentId: body.documentId.trim() }
        : {}),
      sourceUri,
      sourceHash: body.sourceHash?.trim() || contentHash,
      contentHash,
      tenantId,
      lineId: normalizeOptionalScopeValue(body.lineId),
      serviceAreaId: normalizeOptionalScopeValue(body.serviceAreaId),
      productCode: normalizeOptionalScopeValue(body.productCode),
      language,
      title,
      effectiveFrom: effectiveFromDate.toISOString(),
      effectiveTo: effectiveToIso,
      createdBy,
      chunks,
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
      overrideFourEyesReason?: string;
      actorId?: string;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    const actor = resolveAdminActor(identity, body?.actorId);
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

    const overrideReason = body?.overrideFourEyesReason?.trim();
    if (detail.document.createdBy === actor) {
      if (!overrideReason || identity?.realm !== "platform") {
        throw new ApiRequestError(
          403,
          "PASSENGER_KNOWLEDGE_FOUR_EYES_REQUIRED",
          "Approval requires a reviewer different from the submitter unless platform realm provides overrideFourEyesReason.",
        );
      }
    }

    await this.repository.approveDocumentVersion(
      documentId,
      version,
      actor,
      overrideReason ?? body?.reason?.trim(),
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
    @Body() body: { reason?: string; actorId?: string },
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
    const actor = resolveAdminActor(identity, body?.actorId);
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
    @Body() body: { reason?: string; actorId?: string },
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
    const actor = resolveAdminActor(identity, body?.actorId);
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
  suggestAliases(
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
