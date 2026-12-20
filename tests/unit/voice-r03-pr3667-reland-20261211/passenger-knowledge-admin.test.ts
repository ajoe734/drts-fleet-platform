import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";

const apiRequire = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { Reflector } = apiRequire("@nestjs/core");

import {
  AUTH_ALLOWED_REALMS_KEY,
  BootstrapAuthGuard,
  type BootstrapRequestIdentity,
} from "../../../apps/api/src/common/auth";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { PassengerKnowledgeAdminController } from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-admin.controller";
import {
  COLLOQUIAL_ALIAS_RULES,
  suggestColloquialAliases,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-alias-catalog";
import { PassengerKnowledgeRepository } from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.repository";
import {
  PassengerKnowledgeRetrievalService,
  retrievePassengerKnowledge,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-retrieval.service";
import type {
  PassengerKnowledgeApprovalStatus,
  PassengerKnowledgeAuditAction,
  PassengerKnowledgeCandidate,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.types";

function makeIdentity(
  realm: BootstrapRequestIdentity["realm"],
  actorId: string,
): BootstrapRequestIdentity {
  return {
    authMode: "bootstrap_headers",
    actorType: realm === "platform" ? "platform_admin" : "ops_user",
    actorId,
    principalId: actorId,
    realm,
    tenantId: null,
    roleFamilies: [],
    roles: [],
    scopes: [],
    requestId: "req-rag-001",
  };
}

const opsAuthor = makeIdentity("ops", "ops-author-1");
const platformAuthor = makeIdentity("platform", "platform-author-1");
const platformReviewer = makeIdentity("platform", "platform-reviewer-2");

/**
 * In-process stateful DB double mirroring V0145 passenger_knowledge.* tables
 * so the real PassengerKnowledgeAdminController and PassengerKnowledgeRepository
 * execute end-to-end without bypassing repository logic.
 */
function createKnowledgeDbHarness() {
  const versions = new Map<
    string,
    {
      document_id: string;
      version: number;
      source_uri: string;
      source_hash: string;
      content_hash: string;
      tenant_id: string;
      line_id: string | null;
      service_area_id: string | null;
      product_code: string | null;
      language: string;
      visibility: "passenger";
      title: string;
      effective_from: string;
      effective_to: string | null;
      created_at: Date;
      created_by: string;
    }
  >();

  const chunks: Array<{
    chunk_id: string;
    document_id: string;
    version: number;
    ordinal: number;
    heading: string | null;
    body: string;
    aliases: string[];
    content_hash: string;
  }> = [];

  const audits: Array<{
    audit_id: string;
    document_id: string;
    version: number;
    action: PassengerKnowledgeAuditAction;
    actor: string;
    reason: string | null;
    occurred_at: Date;
    sequence: number;
  }> = [];
  let seq = 0;

  const latestStatus = (
    documentId: string,
    version: number,
  ): {
    approval_status: PassengerKnowledgeApprovalStatus;
    last_action: PassengerKnowledgeAuditAction;
    last_reason: string | null;
    last_reviewed_at: Date;
    approved_by: string | null;
    approved_at: Date | null;
  } | null => {
    const matching = audits
      .filter((a) => a.document_id === documentId && a.version === version)
      .sort((a, b) => b.sequence - a.sequence);
    const latest = matching[0];
    if (!latest) return null;
    const latestApproval = matching.find((a) => a.action === "approved");
    const approval_status: PassengerKnowledgeApprovalStatus =
      latest.action === "approved"
        ? "approved"
        : latest.action === "retired"
          ? "retired"
          : "draft";
    return {
      approval_status,
      last_action: latest.action,
      last_reason: latest.reason,
      last_reviewed_at: latest.occurred_at,
      approved_by: latestApproval?.actor ?? null,
      approved_at: latestApproval?.occurred_at ?? null,
    };
  };

  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    const text = sql.replace(/\s+/g, " ").trim();

    if (text.includes("COALESCE(MAX(version), 0) + 1 AS next_version")) {
      const docId = String(values[0]);
      const maxVer = Array.from(versions.values())
        .filter((v) => v.document_id === docId)
        .reduce((acc, v) => Math.max(acc, v.version), 0);
      return { rows: [{ next_version: maxVer + 1 }], rowCount: 1 };
    }

    if (text.startsWith("INSERT INTO passenger_knowledge.document_version")) {
      const [
        document_id,
        version,
        source_uri,
        source_hash,
        content_hash,
        tenant_id,
        line_id,
        service_area_id,
        product_code,
        language,
        title,
        effective_from,
        effective_to,
        created_by,
      ] = values as [
        string,
        number,
        string,
        string,
        string,
        string,
        string | null,
        string | null,
        string | null,
        string,
        string,
        string,
        string | null,
        string,
      ];
      versions.set(`${document_id}:${version}`, {
        document_id,
        version,
        source_uri,
        source_hash,
        content_hash,
        tenant_id,
        line_id,
        service_area_id,
        product_code,
        language,
        visibility: "passenger",
        title,
        effective_from,
        effective_to,
        created_at: new Date(),
        created_by,
      });
      return { rows: [], rowCount: 1 };
    }

    if (text.startsWith("INSERT INTO passenger_knowledge.chunk")) {
      const [
        document_id,
        version,
        ordinal,
        heading,
        body,
        aliases,
        content_hash,
      ] = values as [
        string,
        number,
        number,
        string | null,
        string,
        string[],
        string,
      ];
      chunks.push({
        chunk_id: randomUUID(),
        document_id,
        version,
        ordinal,
        heading,
        body,
        aliases: [...aliases],
        content_hash,
      });
      return { rows: [], rowCount: 1 };
    }

    if (text.startsWith("INSERT INTO passenger_knowledge.document_audit")) {
      if (text.includes("'submitted'")) {
        audits.push({
          audit_id: randomUUID(),
          document_id: String(values[0]),
          version: Number(values[1]),
          action: "submitted",
          actor: String(values[2]),
          reason: null,
          occurred_at: new Date(),
          sequence: ++seq,
        });
      } else {
        audits.push({
          audit_id: randomUUID(),
          document_id: String(values[0]),
          version: Number(values[1]),
          action: values[2] as PassengerKnowledgeAuditAction,
          actor: String(values[3]),
          reason: (values[4] as string | null) ?? null,
          occurred_at: new Date(),
          sequence: ++seq,
        });
      }
      return { rows: [], rowCount: 1 };
    }

    if (text.startsWith("SELECT 1 FROM passenger_knowledge.document_version")) {
      return { rows: [{ "?column?": 1 }], rowCount: 1 };
    }

    if (
      text.includes(
        "SELECT approval_status FROM passenger_knowledge.document_version_status",
      )
    ) {
      const st = latestStatus(String(values[0]), Number(values[1]));
      return {
        rows: st ? [{ approval_status: st.approval_status }] : [],
        rowCount: st ? 1 : 0,
      };
    }

    if (text.includes("WHERE dv.document_id = $1 AND dv.version = $2")) {
      const ver = versions.get(`${values[0]}:${values[1]}`);
      if (!ver) return { rows: [], rowCount: 0 };
      const st = latestStatus(ver.document_id, ver.version);
      if (!st) return { rows: [], rowCount: 0 };
      return { rows: [{ ...ver, ...st }], rowCount: 1 };
    }

    if (
      text.includes("FROM passenger_knowledge.chunk WHERE document_id = $1")
    ) {
      const rows = chunks
        .filter((c) => c.document_id === values[0] && c.version === values[1])
        .sort((a, b) => a.ordinal - b.ordinal);
      return { rows, rowCount: rows.length };
    }

    if (
      text.includes(
        "FROM passenger_knowledge.document_audit WHERE document_id = $1",
      )
    ) {
      const rows = audits
        .filter((a) => a.document_id === values[0] && a.version === values[1])
        .sort((a, b) => a.sequence - b.sequence);
      return { rows, rowCount: rows.length };
    }

    if (text.includes("COALESCE(chunk_counts.chunk_count, 0) AS chunk_count")) {
      const rows = Array.from(versions.values())
        .map((ver) => {
          const st = latestStatus(ver.document_id, ver.version);
          if (!st) return null;
          const chunk_count = chunks.filter(
            (c) =>
              c.document_id === ver.document_id && c.version === ver.version,
          ).length;
          return { ...ver, ...st, chunk_count };
        })
        .filter((r): r is NonNullable<typeof r> => Boolean(r));
      return { rows, rowCount: rows.length };
    }

    throw new Error(`Unexpected SQL in knowledge harness: ${text}`);
  });

  const dbService = {
    isEnabled: () => true,
    query,
    withTransaction: async <T>(work: (client: PoolClient) => Promise<T>) =>
      work({ query } as unknown as PoolClient),
  } as unknown as DatabaseService;

  const repository = new PassengerKnowledgeRepository(dbService);
  const controller = new PassengerKnowledgeAdminController(repository);
  const retrieval = new PassengerKnowledgeRetrievalService(repository);

  const buildApprovedCandidates = (): PassengerKnowledgeCandidate[] => {
    const out: PassengerKnowledgeCandidate[] = [];
    for (const ver of versions.values()) {
      const st = latestStatus(ver.document_id, ver.version);
      if (!st || st.approval_status !== "approved") continue;
      for (const c of chunks.filter(
        (ch) =>
          ch.document_id === ver.document_id && ch.version === ver.version,
      )) {
        out.push({
          document: {
            documentId: ver.document_id,
            version: ver.version,
            sourceUri: ver.source_uri,
            sourceHash: ver.source_hash,
            contentHash: ver.content_hash,
            tenantId: ver.tenant_id,
            lineId: ver.line_id,
            serviceAreaId: ver.service_area_id,
            productCode: ver.product_code,
            language: ver.language,
            visibility: "passenger",
            title: ver.title,
            effectiveFrom: ver.effective_from,
            effectiveTo: ver.effective_to,
            approvalStatus: st.approval_status,
            approvedBy: st.approved_by,
            approvedAt: st.approved_at?.toISOString() ?? null,
            lastReviewedAt: st.last_reviewed_at.toISOString(),
            createdAt: ver.created_at.toISOString(),
            createdBy: ver.created_by,
          },
          chunk: {
            chunkId: c.chunk_id,
            documentId: c.document_id,
            version: c.version,
            ordinal: c.ordinal,
            heading: c.heading,
            body: c.body,
            aliases: c.aliases,
            contentHash: c.content_hash,
          },
        });
      }
    }
    return out;
  };

  return { controller, repository, retrieval, buildApprovedCandidates };
}

describe("VOICE-R03-PR3667 PassengerKnowledgeAdminController & Colloquial Alias Catalog", () => {
  it("enforces @RequireRealms('platform', 'ops') and blocks non-platform/ops realms via BootstrapAuthGuard", () => {
    const allowedRealms = Reflect.getMetadata(
      AUTH_ALLOWED_REALMS_KEY,
      PassengerKnowledgeAdminController,
    );
    expect(allowedRealms).toEqual(["platform", "ops"]);

    const guard = new BootstrapAuthGuard(new Reflector());
    type GuardExecutionContext = Parameters<
      BootstrapAuthGuard["canActivate"]
    >[0];
    const makeContext = (
      headers: Record<string, string>,
    ): GuardExecutionContext =>
      ({
        getHandler: () =>
          PassengerKnowledgeAdminController.prototype.listDocuments,
        getClass: () => PassengerKnowledgeAdminController,
        switchToHttp: () => ({
          getRequest: () => ({
            method: "GET",
            url: "/api/admin/voice/knowledge/documents",
            headers,
          }),
        }),
      }) as unknown as GuardExecutionContext;

    for (const forbiddenRealm of ["tenant", "driver", "passenger", "partner"]) {
      expect(() =>
        guard.canActivate(
          makeContext({
            "x-drts-realm": forbiddenRealm,
            "x-drts-actor-type": "tenant_admin",
            "x-drts-actor-id": "actor-forbidden",
            "x-drts-tenant-id": "tenant-alpha",
          }),
        ),
      ).toThrow();
    }
  });

  it("enforces passenger-only visibility, strict four-eyes (creator cannot self-approve even in platform realm), and full lifecycle audit", async () => {
    const h = createKnowledgeDbHarness();

    // Non-passenger visibility is rejected
    await expect(
      h.controller.submitDocument(opsAuthor, {
        tenantId: "tenant-alpha",
        language: "zh-TW",
        visibility: "admin",
        title: "Internal Runbook",
        chunks: [{ body: "Secret admin procedure" }],
      }),
    ).rejects.toMatchObject({
      code: "PASSENGER_KNOWLEDGE_VISIBILITY_FORBIDDEN",
    });

    // Submit a valid passenger-visible document with suggested colloquial aliases
    const aliasRes = h.controller.previewColloquialAliases({
      heading: "寵物乘車規定",
      body: "小型寵物置於提籠內可免費同行，導盲犬不限。",
    });
    expect(aliasRes.data.suggestions).toContain("毛小孩");
    expect(aliasRes.data.suggestions).toContain("貓咪");

    const submitted = await h.controller.submitDocument(platformAuthor, {
      tenantId: "tenant-alpha",
      language: "zh-TW",
      visibility: "passenger",
      title: "寵物乘車政策",
      chunks: [
        {
          heading: "寵物乘車規定",
          body: "小型寵物置於提籠內可免費同行，導盲犬不限。",
          aliases: aliasRes.data.suggestions,
        },
      ],
    });
    expect(submitted.data.version).toBe(1);

    // STRICT four-eyes negative case: submitter cannot self-approve even in platform realm
    await expect(
      h.controller.approveDocument(
        platformAuthor,
        submitted.data.documentId,
        1,
        { reason: "self approve attempt" },
      ),
    ).rejects.toMatchObject({
      code: "PASSENGER_KNOWLEDGE_FOUR_EYES_REQUIRED",
    });

    // Reject requires non-empty reason
    await expect(
      h.controller.rejectDocument(
        platformReviewer,
        submitted.data.documentId,
        1,
        { reason: "   " },
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // Second reviewer approves successfully
    const approved = await h.controller.approveDocument(
      platformReviewer,
      submitted.data.documentId,
      1,
      { reason: "Verified against current policy" },
    );
    expect(approved.data.status).toBe("approved");
    expect(approved.data.approvedBy).toBe("platform-reviewer-2");

    // Colloquial passenger query grounds cleanly via retrievePassengerKnowledge
    const retrievalResult = retrievePassengerKnowledge(
      "請問毛小孩可以一起搭車嗎？",
      h.buildApprovedCandidates(),
      {
        tenantId: "tenant-alpha",
        lineId: null,
        serviceAreaId: null,
        productCode: null,
        language: "zh-TW",
        asOf: new Date(Date.now() + 60_000),
      },
    );
    expect(retrievalResult.status).toBe("grounded");

    // Retire with audit trail
    const retired = await h.controller.retireDocument(
      platformReviewer,
      submitted.data.documentId,
      1,
      { reason: "Superseded by v2" },
    );
    expect(retired.data.status).toBe("retired");

    const detail = await h.controller.getDocumentVersion(
      submitted.data.documentId,
      1,
    );
    expect(detail.data.document.approvalStatus).toBe("retired");
    expect(detail.data.auditTrail.map((a) => a.action)).toEqual([
      "submitted",
      "approved",
      "retired",
    ]);
  });

  it("covers all 7 zh-TW colloquial alias categories and deduplicates existing aliases", () => {
    expect(COLLOQUIAL_ALIAS_RULES).toHaveLength(7);

    const luggage = suggestColloquialAliases({
      heading: "行李規定",
      body: "每位乘客可攜帶標準尺寸行李一件。",
      existingAliases: ["登機箱"],
    });
    expect(luggage).not.toContain("登機箱");
    expect(luggage).toContain("行李箱");

    const hours = suggestColloquialAliases({
      body: "本車隊提供24小時夜間與日間營運時間服務。",
    });
    expect(hours).toContain("半夜叫車");
  });
});
