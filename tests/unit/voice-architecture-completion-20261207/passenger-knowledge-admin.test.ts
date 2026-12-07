import { describe, expect, it, vi } from "vitest";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { suggestColloquialAliases } from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-alias-catalog";
import { PassengerKnowledgeAdminController } from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-admin.controller";
import {
  PassengerKnowledgeRepository,
  type PassengerKnowledgeQueryExecutor,
} from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.repository";

function platformIdentity(actorId: string): BootstrapRequestIdentity {
  return {
    authMode: "jwt_bearer",
    actorType: "platform_admin",
    actorId,
    principalId: actorId,
    subject: actorId,
    realm: "platform",
    tenantId: null,
    roleFamilies: ["platform"],
    roles: ["platform_admin"],
    scopes: [],
    requestId: "req-test",
  };
}

describe("VOICE-ARCH-COMPLETION-20261207: Passenger RAG admin & colloquial aliases", () => {
  it("suggests zh-TW colloquial aliases for pet, luggage, operating hours, and accessibility policies while deduplicating existing aliases", () => {
    const petSuggestions = suggestColloquialAliases({
      heading: "寵物乘車規定",
      body: "小型寵物須裝入提籠內方可乘車，導盲犬除外。",
      existingAliases: ["毛小孩"],
    });
    expect(petSuggestions).toContain("貓咪");
    expect(petSuggestions).toContain("外出籃");
    expect(petSuggestions).not.toContain("毛小孩");

    const luggageSuggestions = suggestColloquialAliases({
      body: "標準行李箱限兩件以內放置後車廂。",
    });
    expect(luggageSuggestions).toContain("登機箱");

    const hoursSuggestions = suggestColloquialAliases({
      body: "本車隊營業時間為每日早上六點至晚間十一點。",
    });
    expect(hoursSuggestions).toContain("半夜");
    expect(hoursSuggestions).toContain("凌晨");

    const wheelchairSuggestions = suggestColloquialAliases({
      body: "提供無障礙輪椅乘客預約服務。",
    });
    expect(wheelchairSuggestions).toContain("通用計程車");
  });

  it("enforces visibility='passenger' and submits, rejects, approves (with four-eyes guard), and retires document versions", async () => {
    const submittedRows: unknown[] = [];
    const detailFixture = {
      document: {
        documentId: "doc-1",
        version: 1,
        sourceUri: "drts://passenger-knowledge/tenant-alpha/1",
        sourceHash: "h1",
        contentHash: "h1",
        tenantId: "tenant-alpha",
        lineId: null,
        serviceAreaId: null,
        productCode: null,
        language: "zh-TW",
        visibility: "passenger" as const,
        title: "寵物乘車規定",
        effectiveFrom: "2026-01-01T00:00:00.000Z",
        effectiveTo: null,
        approvalStatus: "draft" as const,
        approvedBy: null,
        approvedAt: null,
        lastReviewedAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        createdBy: "admin-author",
      },
      lastAction: "submitted" as const,
      lastReason: null,
      chunks: [],
      auditTrail: [],
    };

    const mockRepo = {
      listDocumentVersions: vi.fn(async () => [
        {
          document: detailFixture.document,
          lastAction: "submitted" as const,
          lastReason: null,
          chunkCount: 1,
        },
      ]),
      getDocumentVersionDetail: vi.fn(async () => detailFixture),
      submitDocumentVersion: vi.fn(async (input) => {
        submittedRows.push(input);
        return { documentId: "doc-1", version: 1 };
      }),
      approveDocumentVersion: vi.fn(async () => {}),
      rejectDocumentVersion: vi.fn(async () => {}),
      retireDocumentVersion: vi.fn(async () => {}),
    } as unknown as PassengerKnowledgeRepository;

    const controller = new PassengerKnowledgeAdminController(mockRepo);

    await expect(
      controller.submitDocument(
        platformIdentity("admin-author"),
        {
          tenantId: "tenant-alpha",
          language: "zh-TW",
          visibility: "platform_admin",
          title: "Bad",
          effectiveFrom: "2026-01-01T00:00:00.000Z",
          chunks: [{ body: "text" }],
        },
        "req-1",
      ),
    ).rejects.toMatchObject({
      code: "PASSENGER_KNOWLEDGE_VISIBILITY_FORBIDDEN",
    });

    const created = await controller.submitDocument(
      platformIdentity("admin-author"),
      {
        tenantId: "tenant-alpha",
        language: "zh-TW",
        title: "寵物乘車規定",
        effectiveFrom: "2026-01-01T00:00:00.000Z",
        chunks: [{ body: "小型寵物須裝入提籠", aliases: ["貓咪", "毛小孩"] }],
      },
      "req-2",
    );
    expect(created.data).toEqual({ documentId: "doc-1", version: 1 });
    expect(submittedRows).toHaveLength(1);

    // Same author cannot approve without explicit platform overrideFourEyesReason
    await expect(
      controller.approveDocument(
        platformIdentity("admin-author"),
        "doc-1",
        1,
        {},
        "req-3",
      ),
    ).rejects.toMatchObject({ code: "PASSENGER_KNOWLEDGE_FOUR_EYES_REQUIRED" });

    // Different reviewer approves cleanly
    const approved = await controller.approveDocument(
      platformIdentity("admin-reviewer"),
      "doc-1",
      1,
      { reason: "Verified against policy" },
      "req-4",
    );
    expect(approved.data).toMatchObject({
      documentId: "doc-1",
      version: 1,
      status: "approved",
      approvedBy: "admin-reviewer",
    });

    await expect(
      controller.rejectDocument(
        platformIdentity("admin-reviewer"),
        "doc-1",
        1,
        { reason: "" },
        "req-5",
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const retired = await controller.retireDocument(
      platformIdentity("admin-reviewer"),
      "doc-1",
      1,
      { reason: "Superseded by v2" },
      "req-6",
    );
    expect(retired.data).toMatchObject({ status: "retired" });

    const listRes = await controller.listDocuments(
      "tenant-alpha",
      "zh-TW",
      "draft",
      "10",
      "req-7",
    );
    expect(listRes.data.items).toHaveLength(1);
  });

  it("executes repository listDocumentVersions and getDocumentVersionDetail SQL cleanly via injected executor", async () => {
    const repo = new PassengerKnowledgeRepository(undefined);
    const executor: PassengerKnowledgeQueryExecutor = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM passenger_knowledge.document_version dv")) {
          return {
            rows: [
              {
                document_id: "doc-99",
                version: 2,
                source_uri: "drts://kb/doc-99",
                source_hash: "s-hash",
                content_hash: "c-hash",
                tenant_id: "tenant-alpha",
                line_id: null,
                service_area_id: null,
                product_code: null,
                language: "zh-TW",
                visibility: "passenger",
                title: "行李規範",
                effective_from: new Date("2026-01-01T00:00:00.000Z"),
                effective_to: null,
                created_at: new Date("2026-01-02T00:00:00.000Z"),
                created_by: "admin-1",
                approval_status: "approved",
                last_action: "approved",
                last_reason: "ok",
                approved_by: "admin-2",
                approved_at: new Date("2026-01-03T00:00:00.000Z"),
                last_reviewed_at: new Date("2026-01-03T00:00:00.000Z"),
                chunk_count: 1,
              },
            ],
          } as never;
        }
        if (sql.includes("FROM passenger_knowledge.chunk")) {
          return {
            rows: [
              {
                chunk_id: "chk-1",
                document_id: "doc-99",
                version: 2,
                ordinal: 1,
                heading: "行李",
                body: "限兩件",
                aliases: ["登機箱"],
                content_hash: "ch-1",
              },
            ],
          } as never;
        }
        return {
          rows: [
            {
              audit_id: "aud-1",
              document_id: "doc-99",
              version: 2,
              action: "approved",
              actor: "admin-2",
              reason: "ok",
              occurred_at: new Date("2026-01-03T00:00:00.000Z"),
            },
          ],
        } as never;
      }),
    };

    const list = await repo.listDocumentVersions(
      { tenantId: "tenant-alpha", approvalStatus: "approved" },
      executor,
    );
    expect(list).toHaveLength(1);
    expect(list[0]?.chunkCount).toBe(1);

    const detail = await repo.getDocumentVersionDetail("doc-99", 2, executor);
    expect(detail?.chunks[0]?.aliases).toEqual(["登機箱"]);
    expect(detail?.auditTrail[0]?.actor).toBe("admin-2");
  });
});
