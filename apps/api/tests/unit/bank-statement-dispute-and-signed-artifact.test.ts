import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  getIamTenantRoleScopes,
  type AuditLogRecord,
  type ReconciliationIssueRecord,
} from "@drts/contracts";
import type { Pool, PoolClient } from "pg";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";

import { ApiRequestError } from "../../src/common/api-envelope";
import {
  resolveRouteAuthPolicy,
  type BootstrapRequestIdentity,
} from "../../src/common/auth";
import { verifyControlledDownloadSignature } from "../../src/common/controlled-download";
import { DatabaseService } from "../../src/common/db";
import {
  DocumentArtifactRebuildRegistry,
  InMemoryDocumentArtifactStore,
} from "../../src/common/document-artifacts";
import { AuditController } from "../../src/modules/audit-notification/audit.controller";
import { AuditLogRepository } from "../../src/modules/audit-notification/audit-log.repository";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { BillingSettlementController } from "../../src/modules/billing-settlement/billing-settlement.controller";
import { BillingSettlementRepository } from "../../src/modules/billing-settlement/billing-settlement.repository";
import { BillingSettlementService } from "../../src/modules/billing-settlement/billing-settlement.service";
import { ControlledDownloadController } from "../../src/modules/controlled-download/controlled-download.controller";
import { TenantPartnerController } from "../../src/modules/tenant-partner/tenant-partner.controller";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";

const TENANT_ACME = "tenant-acme-001";
const TENANT_CONTOSO = "tenant-contoso-001";

function buildTenantIdentity(
  tenantId: string,
  roleCode:
    | "tenant_admin"
    | "tenant_finance_admin"
    | "tenant_ops_admin"
    | "tenant_viewer",
): BootstrapRequestIdentity {
  return {
    actorType: "tenant_admin",
    actorId: `bank-console:${tenantId}:${roleCode}`,
    realm: "tenant",
    tenantId,
    partnerId: null,
    fleetId: null,
    roles: [roleCode],
    scopes: [...(getIamTenantRoleScopes(roleCode) ?? [])],
    authSource: "trusted_header",
  };
}

function buildInternalAuditIdentity(
  role: "platform_admin" | "ops_user",
): BootstrapRequestIdentity {
  return {
    actorType: role,
    actorId: `${role}:audit-inspector-001`,
    realm: role === "platform_admin" ? "platform" : "ops",
    tenantId: null,
    partnerId: null,
    fleetId: null,
    roles: [role],
    scopes: ["audit:read"],
    authSource: "trusted_header",
  };
}

function createAuditReadHarness(audit: AuditNotificationService, service?: BillingSettlementService) {
  const tenantPartnerService = new TenantPartnerService(audit);
  const tenantPartnerController = new TenantPartnerController(
    tenantPartnerService,
    (service ?? {}) as BillingSettlementService,
    {} as never,
    {} as never,
    {} as never,
  );
  const auditController = new AuditController(audit);
  return { tenantPartnerService, tenantPartnerController, auditController };
}

async function seedCardBenefitTrip(
  service: BillingSettlementService,
  input: {
    tenantId: string;
    orderId: string;
    completedAt: string;
    benefitReference: string;
    issuerAuthorizationRef: string;
    riderId?: string;
    fareMinor?: number;
  },
) {
  await service.handleOwnedMobilityTripCompleted({
    tenantId: input.tenantId,
    driverId: "driver-bank-001",
    orderId: input.orderId,
    bookingId: null,
    completedAt: input.completedAt,
    grossEarning: { amountMinor: input.fareMinor ?? 145000, currency: "TWD" },
    orderSource: "portal",
    serviceBucket: "business_dispatch",
    businessDispatchSubtype: "credit_card_airport_transfer",
    costCenterCode: null,
    riderId: input.riderId ?? "rider-cardholder-secret-9988",
    partnerId: "partner-bank-issuer",
    partnerProgramId: "program-airport-elite",
    partnerEntrySlug: "bank-airport-elite",
    eligibilityVerificationId: "elig-001",
    issuerAuthorizationRef: input.issuerAuthorizationRef,
    benefitReference: input.benefitReference,
    serviceProduct: "credit_card_airport_transfer",
  });
}

function createHarness() {
  const audit = new AuditNotificationService();
  const artifactStore = new InMemoryDocumentArtifactStore();
  const rebuildRegistry = new DocumentArtifactRebuildRegistry();
  const service = new BillingSettlementService(
    audit,
    undefined,
    undefined,
    undefined,
    artifactStore,
    undefined,
    rebuildRegistry,
  );
  const controller = new BillingSettlementController(service);
  const downloadController = new ControlledDownloadController(
    artifactStore,
    rebuildRegistry,
  );
  return { audit, artifactStore, rebuildRegistry, service, controller, downloadController };
}

async function readStreamableBytes(streamable: { getStream(): NodeJS.ReadableStream }) {
  const chunks: Buffer[] = [];
  for await (const chunk of streamable.getStream()) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function extractPdfReadableText(pdfBytes: Buffer): Promise<string> {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(pdfBytes),
    useSystemFonts: true,
    isEvalSupported: false,
  });
  const doc = await loadingTask.promise;
  try {
    const pages: string[] = [];
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      const page = await doc.getPage(pageNumber);
      const content = await page.getTextContent();
      const pageText = content.items
        .map((item) => ("str" in item ? item.str : ""))
        .join(" ");
      pages.push(pageText);
    }
    return pages.join("\n");
  } finally {
    await loadingTask.destroy();
  }
}

describe("Bank settlement statement dispute reporting and signed PDF artifact download", () => {
  it("enforces tenant billing scopes in central route policy", () => {
    const listPolicy = resolveRouteAuthPolicy(
      "GET",
      "/api/tenant/settlement-statements",
    );
    const artifactPolicy = resolveRouteAuthPolicy(
      "GET",
      "/api/tenant/settlement-statements/2026-08/artifact",
    );
    const disputePolicy = resolveRouteAuthPolicy(
      "POST",
      "/api/tenant/settlement-statements/2026-08/disputes",
    );

    expect(listPolicy?.requiredScopes).toContain("tenant:billing:read");
    expect(artifactPolicy?.requiredScopes).toContain("tenant:billing:read");
    expect(disputePolicy?.requiredScopes).toContain("tenant:billing:write");
  });

  it("allows bank_finance and bank_program_admin to report line disputes, reflects dispute readback, and writes audit + operator notification", async () => {
    const { audit, service, controller } = createHarness();
    await seedCardBenefitTrip(service, {
      tenantId: TENANT_ACME,
      orderId: "trip-acme-001",
      completedAt: "2026-08-05T03:00:00Z",
      benefitReference: "BEN-ACME-202608-001",
      issuerAuthorizationRef: "AUTH-ACME-001",
    });
    await seedCardBenefitTrip(service, {
      tenantId: TENANT_ACME,
      orderId: "trip-acme-002",
      completedAt: "2026-08-06T03:00:00Z",
      benefitReference: "BEN-ACME-202608-002",
      issuerAuthorizationRef: "AUTH-ACME-002",
    });

    const financeIdentity = buildTenantIdentity(
      TENANT_ACME,
      "tenant_finance_admin",
    );
    const adminIdentity = buildTenantIdentity(TENANT_ACME, "tenant_admin");

    const before = await controller.getTenantSettlementStatement(
      "2026-08",
      TENANT_ACME,
      "req-before",
      financeIdentity,
    );
    expect(
      before.data.lines.find((line) => line.tripId === "trip-acme-001")
        ?.disputed,
    ).toBe(false);

    const created = await controller.reportTenantSettlementStatementDispute(
      "2026-08",
      {
        tripId: "trip-acme-001",
        reason: "Subsidy cap mismatch against issuer authorization",
        detail: "Expected TWD 1,200 cap per elite cardholder tier.",
      },
      TENANT_ACME,
      "idem-dispute-acme-001",
      "req-dispute-1",
      financeIdentity,
    );

    expect(created.data).toMatchObject({
      statementId: `settlement-statement-${TENANT_ACME}-2026-08`,
      tenantId: TENANT_ACME,
      period: "2026-08",
      tripId: "trip-acme-001",
      issueType: "partner_sponsor_mismatch",
      channelKey: "partner_airport",
      status: "open",
      summary: "Subsidy cap mismatch against issuer authorization",
      benefitReferenceMasked: "BEN-...01",
      issuerAuthorizationRefMasked: "AUTH...01",
      openedBy: financeIdentity.actorId,
    });
    expect(JSON.stringify(created.data)).not.toContain("BEN-ACME-202608-001");
    expect(JSON.stringify(created.data)).not.toContain("AUTH-ACME-001");
    expect(created.data.issueId).toMatch(/^recon-partner_sponsor_mismatch-/);

    // Internal reconciliation issue retains full unmasked correlation for DRTS operators.
    const internalIssue = service
      .listReconciliationIssues({ channelKey: "partner_airport" })
      .find((issue) => issue.issueId === created.data.issueId);
    expect(internalIssue?.sponsorReference).toBe("BEN-ACME-202608-001");
    expect(internalIssue?.comments[0]?.message).toContain("BEN-ACME-202608-001");
    expect(internalIssue?.comments[0]?.message).toContain("AUTH-ACME-001");

    // Same idempotency key replays the exact receipt instead of failing 409.
    const replayed = await controller.reportTenantSettlementStatementDispute(
      "2026-08",
      {
        tripId: "trip-acme-001",
        reason: "Subsidy cap mismatch against issuer authorization",
        detail: "Expected TWD 1,200 cap per elite cardholder tier.",
      },
      TENANT_ACME,
      "idem-dispute-acme-001",
      "req-dispute-1-replay",
      financeIdentity,
    );
    expect(replayed.data.issueId).toBe(created.data.issueId);

    // Without replay key, opening a second active dispute on the same line returns 409.
    await expect(
      controller.reportTenantSettlementStatementDispute(
        "2026-08",
        {
          tripId: "trip-acme-001",
          reason: "Duplicate dispute attempt",
        },
        TENANT_ACME,
        undefined,
        "req-dispute-dup",
        financeIdentity,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: {
        error: { code: "SETTLEMENT_STATEMENT_DISPUTE_ALREADY_OPEN" },
      },
    });

    // bank_program_admin (tenant_admin) can also report on another trip line.
    const adminCreated = await controller.reportTenantSettlementStatementDispute(
      "2026-08",
      {
        tripId: "trip-acme-002",
        reason: "Trip billed to wrong benefit program",
      },
      TENANT_ACME,
      "idem-dispute-acme-002",
      "req-dispute-2",
      adminIdentity,
    );
    expect(adminCreated.data.openedBy).toBe(adminIdentity.actorId);

    // Statement readback reflects the open disputes immediately.
    const after = await controller.getTenantSettlementStatement(
      "2026-08",
      TENANT_ACME,
      "req-after",
      financeIdentity,
    );
    expect(
      after.data.lines.find((line) => line.tripId === "trip-acme-001"),
    ).toMatchObject({
      disputed: true,
      disputeIssueId: created.data.issueId,
      disputeStatus: "open",
      disputeSummary: "Subsidy cap mismatch against issuer authorization",
    });

    // Audit trail and DRTS operator notification are recorded.
    const disputeAudits = audit
      .listAuditLogs()
      .filter(
        (entry) =>
          entry.actionName === "report_tenant_settlement_statement_dispute",
      );
    expect(disputeAudits).toHaveLength(2);
    expect(disputeAudits[0]).toMatchObject({
      tenantId: TENANT_ACME,
      resourceType: "reconciliation_issue",
      newValuesSummary: expect.objectContaining({
        benefitReference: "BEN-ACME-202608-002",
        issuerAuthorizationRef: "AUTH-ACME-002",
      }),
    });
    expect(
      audit
        .listNotifications()
        .some(
          (n) =>
            n.channel === "ops_notice" && n.message.includes("trip-acme-001"),
        ),
    ).toBe(true);
  });

  it("rejects bank_ops_viewer (tenant_viewer) and cross-bank callers on disputes, statements, and signed artifacts", async () => {
    const { service, controller } = createHarness();
    await seedCardBenefitTrip(service, {
      tenantId: TENANT_ACME,
      orderId: "trip-acme-001",
      completedAt: "2026-08-05T03:00:00Z",
      benefitReference: "BEN-ACME-001",
      issuerAuthorizationRef: "AUTH-ACME-001",
    });
    await seedCardBenefitTrip(service, {
      tenantId: TENANT_CONTOSO,
      orderId: "trip-contoso-001",
      completedAt: "2026-08-05T04:00:00Z",
      benefitReference: "BEN-CONTOSO-001",
      issuerAuthorizationRef: "AUTH-CONTOSO-001",
    });

    const viewerIdentity = buildTenantIdentity(TENANT_ACME, "tenant_viewer");
    const acmeFinance = buildTenantIdentity(
      TENANT_ACME,
      "tenant_finance_admin",
    );
    const contosoFinance = buildTenantIdentity(
      TENANT_CONTOSO,
      "tenant_finance_admin",
    );

    // Ops viewer can read statements (read scope), but CANNOT report disputes or download signed PDF.
    const viewerStatements = await controller.listTenantSettlementStatements(
      TENANT_ACME,
      "req-viewer-list",
      viewerIdentity,
    );
    expect(viewerStatements.data.items).toHaveLength(1);

    await expect(
      controller.reportTenantSettlementStatementDispute(
        "2026-08",
        { tripId: "trip-acme-001", reason: "Unauthorized attempt" },
        TENANT_ACME,
        undefined,
        "req-viewer-dispute",
        viewerIdentity,
      ),
    ).rejects.toMatchObject({
      status: 403,
      response: { error: { code: "INVOICE_ACCESS_DENIED" } },
    });

    await expect(
      controller.downloadTenantSettlementStatementArtifact(
        "2026-08",
        TENANT_ACME,
        "req-viewer-pdf",
        viewerIdentity,
      ),
    ).rejects.toMatchObject({
      status: 403,
      response: { error: { code: "INVOICE_ACCESS_DENIED" } },
    });

    // Cross-bank header mismatch is rejected with 403 TENANT_SCOPE_MISMATCH across every endpoint.
    await expect(
      controller.listTenantSettlementStatements(
        TENANT_CONTOSO,
        "req-xbank-list",
        acmeFinance,
      ),
    ).rejects.toMatchObject({
      status: 403,
      response: { error: { code: "TENANT_SCOPE_MISMATCH" } },
    });

    await expect(
      controller.downloadTenantSettlementStatementArtifact(
        "2026-08",
        TENANT_CONTOSO,
        "req-xbank-pdf",
        acmeFinance,
      ),
    ).rejects.toMatchObject({
      status: 403,
      response: { error: { code: "TENANT_SCOPE_MISMATCH" } },
    });

    await expect(
      controller.reportTenantSettlementStatementDispute(
        "2026-08",
        { tripId: "trip-contoso-001", reason: "Cross-bank header spoof" },
        TENANT_CONTOSO,
        undefined,
        "req-xbank-dispute",
        acmeFinance,
      ),
    ).rejects.toMatchObject({
      status: 403,
      response: { error: { code: "TENANT_SCOPE_MISMATCH" } },
    });

    // Cross-bank tripId under Acme's own header fails with 404 and leaves Contoso untouched.
    await expect(
      controller.reportTenantSettlementStatementDispute(
        "2026-08",
        { tripId: "trip-contoso-001", reason: "Cross-bank trip probe" },
        TENANT_ACME,
        undefined,
        "req-xbank-trip",
        acmeFinance,
      ),
    ).rejects.toMatchObject({
      status: 404,
      response: { error: { code: "SETTLEMENT_STATEMENT_LINE_NOT_FOUND" } },
    });

    const contosoStatement = await controller.getTenantSettlementStatement(
      "2026-08",
      TENANT_CONTOSO,
      "req-contoso-check",
      contosoFinance,
    );
    expect(contosoStatement.data.lines[0]?.disputed).toBe(false);
  });

  it("renders a real signed PDF artifact with verifiable HMAC signature, consistent filename/content-type, rebuild support, and honest 404 when no file exists", async () => {
    const { audit, artifactStore, service, controller, downloadController } =
      createHarness();
    await seedCardBenefitTrip(service, {
      tenantId: TENANT_ACME,
      orderId: "trip-acme-pdf-001",
      completedAt: "2026-08-10T05:30:00Z",
      benefitReference: "BEN-ACME-PDF-001",
      issuerAuthorizationRef: "AUTH-ACME-PDF-001",
      riderId: "raw-rider-pii-do-not-expose",
    });

    const financeIdentity = buildTenantIdentity(
      TENANT_ACME,
      "tenant_finance_admin",
    );

    const headers = new Map<string, string>();
    const streamable =
      await controller.downloadTenantSettlementStatementArtifact(
        "2026-08",
        TENANT_ACME,
        "req-pdf-1",
        financeIdentity,
        {
          setHeader: (name, value) => headers.set(name.toLowerCase(), value),
        },
      );

    expect(streamable.getHeaders()).toMatchObject({
      type: "application/pdf",
      disposition: `attachment; filename="settlement-statement-${TENANT_ACME}-2026-08.pdf"`,
    });

    const pdfBytes = await readStreamableBytes(streamable);
    expect(pdfBytes.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    const pdfReadableText = await extractPdfReadableText(pdfBytes);
    expect(pdfReadableText).toContain("trip-acme-pdf-001");
    expect(pdfReadableText).toContain("BEN-...01");
    expect(pdfReadableText).toContain("AUTH...01");
    expect(pdfReadableText).not.toContain("BEN-ACME-PDF-001");
    expect(pdfReadableText).not.toContain("AUTH-ACME-PDF-001");
    expect(pdfReadableText).not.toContain("raw-rider-pii-do-not-expose");
    expect(pdfBytes.toString("latin1")).not.toContain(
      "raw-rider-pii-do-not-expose",
    );

    const actualSha256 = createHash("sha256").update(pdfBytes).digest("hex");
    expect(headers.get("x-drts-artifact-sha256")).toBe(actualSha256);
    expect(headers.get("x-drts-artifact-id")).toBe(
      `settlement-statement-${TENANT_ACME}-2026-08`,
    );

    const downloadUrl = headers.get("x-drts-download-url")!;
    const parsedUrl = new URL(downloadUrl, "https://api.example.test");
    const verification = verifyControlledDownloadSignature({
      kind: "report",
      subjectId: `settlement-statement-${TENANT_ACME}-2026-08`,
      manifestHash: headers.get("x-drts-artifact-sha256")!,
      signedAt: headers.get("x-drts-signed-at")!,
      expiresAt: headers.get("x-drts-expires-at")!,
      keyId: headers.get("x-drts-signature-key-id")!,
      signatureVersion: Number(headers.get("x-drts-signature-version")),
      signature: headers.get("x-drts-signature")!,
    });
    expect(verification).toEqual({ ok: true });

    // Stored in shared documentArtifactStore and directly resolvable via ControlledDownloadController.
    const stored = await artifactStore.get(
      "report",
      `settlement-statement-${TENANT_ACME}-2026-08`,
    );
    expect(stored?.record.sha256).toBe(actualSha256);

    const controlled = await downloadController.resolve(
      "report",
      `settlement-statement-${TENANT_ACME}-2026-08`,
      parsedUrl.searchParams.get("signed_at") ?? undefined,
      parsedUrl.searchParams.get("expires_at") ?? undefined,
      parsedUrl.searchParams.get("key_id") ?? undefined,
      parsedUrl.searchParams.get("manifest_hash") ?? undefined,
      parsedUrl.searchParams.get("sig") ?? undefined,
      parsedUrl.searchParams.get("sig_v") ?? undefined,
    );
    const controlledBytes = await readStreamableBytes(controlled);
    expect(controlledBytes.equals(pdfBytes)).toBe(true);

    // Audit record written for artifact download.
    expect(
      audit
        .listAuditLogs()
        .find(
          (entry) =>
            entry.actionName === "download_tenant_settlement_statement_artifact",
        ),
    ).toMatchObject({
      tenantId: TENANT_ACME,
      resourceId: `settlement-statement-${TENANT_ACME}-2026-08`,
      newValuesSummary: expect.objectContaining({
        sha256: actualSha256,
        period: "2026-08",
      }),
    });

    // Empty period reports artifactRef.available=false and returns 404 on artifact download.
    const emptyStatement = await controller.getTenantSettlementStatement(
      "2025-01",
      TENANT_ACME,
      "req-empty",
      financeIdentity,
    );
    expect(emptyStatement.data.artifactRef).toMatchObject({
      available: false,
      contentType: null,
      filename: null,
    });

    await expect(
      controller.downloadTenantSettlementStatementArtifact(
        "2025-01",
        TENANT_ACME,
        "req-empty-pdf",
        financeIdentity,
      ),
    ).rejects.toMatchObject({
      status: 404,
      response: { error: { code: "SETTLEMENT_STATEMENT_ARTIFACT_NOT_FOUND" } },
    });
  });

  it("validates blank tripId, blank reason, and malformed periods with 400 VALIDATION_ERROR", async () => {
    const { controller } = createHarness();
    const financeIdentity = buildTenantIdentity(
      TENANT_ACME,
      "tenant_finance_admin",
    );

    await expect(
      controller.reportTenantSettlementStatementDispute(
        "2026/08",
        { tripId: "trip-1", reason: "bad period" },
        TENANT_ACME,
        undefined,
        "req-bad-period",
        financeIdentity,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { error: { code: "VALIDATION_ERROR" } },
    });

    await expect(
      controller.reportTenantSettlementStatementDispute(
        "2026-08",
        { tripId: "   ", reason: "missing trip" },
        TENANT_ACME,
        undefined,
        "req-bad-trip",
        financeIdentity,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { error: { code: "VALIDATION_ERROR" } },
    });

    await expect(
      controller.reportTenantSettlementStatementDispute(
        "2026-08",
        { tripId: "trip-1", reason: "   " },
        TENANT_ACME,
        undefined,
        "req-bad-reason",
        financeIdentity,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { error: { code: "VALIDATION_ERROR" } },
    });

    // F7: non-string field types must return 400 VALIDATION_ERROR instead of TypeError.
    await expect(
      controller.reportTenantSettlementStatementDispute(
        "2026-08",
        { tripId: "trip-1", reason: 44 as unknown as string },
        TENANT_ACME,
        "idem-non-string-reason",
        "req-non-string-reason",
        financeIdentity,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { error: { code: "VALIDATION_ERROR" } },
    });

    await expect(
      controller.reportTenantSettlementStatementDispute(
        "2026-08",
        { tripId: 123 as unknown as string, reason: "valid reason" },
        TENANT_ACME,
        undefined,
        "req-non-string-trip",
        financeIdentity,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { error: { code: "VALIDATION_ERROR" } },
    });

    await expect(
      controller.reportTenantSettlementStatementDispute(
        "2026-08",
        {
          tripId: "trip-1",
          reason: "valid reason",
          detail: { nested: true } as unknown as string,
        },
        TENANT_ACME,
        undefined,
        "req-non-string-detail",
        financeIdentity,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { error: { code: "VALIDATION_ERROR" } },
    });

    await expect(
      controller.reportTenantSettlementStatementDispute(
        "2026-08",
        null as unknown as { tripId: string; reason: string },
        TENANT_ACME,
        undefined,
        "req-null-body",
        financeIdentity,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { error: { code: "VALIDATION_ERROR" } },
    });
  });

  it("F2: fails closed on authoritative DB read errors (trips, disputes, or periods) instead of signing PDFs or downgrading active disputes, while preserving genuine empty 404", async () => {
    const orderRows: Array<{ order_record: unknown; task_record: unknown }> = [];
    const issueRows: ReconciliationIssueRecord[] = [];
    const fault = {
      failTrips: false,
      failDisputes: false,
      failPeriods: false,
    };

    const executeQuery = async (sqlInput: unknown, values?: unknown[]) => {
      const sql =
        typeof sqlInput === "string"
          ? sqlInput
          : typeof (sqlInput as { text?: unknown })?.text === "string"
            ? String((sqlInput as { text?: unknown }).text)
            : "";

      if (sql.includes("FROM billing.phase1_reconciliation_issues")) {
        if (fault.failDisputes) {
          throw new Error("simulated PG failure reading reconciliation issues");
        }
        const [channelKey, tenantId] = (values ?? []) as [string, string];
        const filtered = issueRows.filter(
          (issue) =>
            issue.channelKey === channelKey && issue.tenantId === tenantId,
        );
        return {
          command: "SELECT",
          rowCount: filtered.length,
          oid: 0,
          fields: [],
          rows: filtered.map((record) => ({ record: structuredClone(record) })),
        };
      }

      if (
        sql.includes("FROM ops.phase1_driver_tasks") &&
        sql.includes("SELECT DISTINCT")
      ) {
        if (fault.failPeriods) {
          throw new Error("simulated PG failure listing statement periods");
        }
        return {
          command: "SELECT",
          rowCount: orderRows.length > 0 ? 1 : 0,
          oid: 0,
          fields: [],
          rows: orderRows.length > 0 ? [{ period_month: "2026-08" }] : [],
        };
      }

      if (sql.includes("FROM ops.phase1_driver_tasks")) {
        if (fault.failTrips) {
          throw new Error("simulated PG failure reading completed trips");
        }
        const [, periodStart] = (values ?? []) as [string, string];
        const matching = periodStart?.startsWith("2026-08") ? orderRows : [];
        return {
          command: "SELECT",
          rowCount: matching.length,
          oid: 0,
          fields: [],
          rows: matching.map((row) => structuredClone(row)),
        };
      }

      return { command: "SELECT", rowCount: 0, oid: 0, fields: [], rows: [] };
    };

    const fakePool = {
      query: executeQuery,
      connect: async () =>
        ({
          query: executeQuery,
          release: () => undefined,
        }) as unknown as PoolClient,
      end: async () => undefined,
    } as unknown as Pool;

    const databaseService = new DatabaseService(fakePool);
    const repository = new BillingSettlementRepository(databaseService);
    const audit = new AuditNotificationService();
    const artifactStore = new InMemoryDocumentArtifactStore();
    const rebuildRegistry = new DocumentArtifactRebuildRegistry();
    const service = new BillingSettlementService(
      audit,
      repository,
      undefined,
      undefined,
      artifactStore,
      undefined,
      rebuildRegistry,
    );
    const controller = new BillingSettlementController(service);
    const downloadController = new ControlledDownloadController(
      artifactStore,
      rebuildRegistry,
    );
    const financeIdentity = buildTenantIdentity(
      TENANT_ACME,
      "tenant_finance_admin",
    );

    // Seed live trip in memory via handleOwnedMobilityTripCompleted AND in simulated PG.
    await seedCardBenefitTrip(service, {
      tenantId: TENANT_ACME,
      orderId: "trip-acme-auth-001",
      completedAt: "2026-08-10T05:30:00Z",
      benefitReference: "BEN-ACME-AUTH-001",
      issuerAuthorizationRef: "AUTH-ACME-AUTH-001",
    });
    orderRows.push({
      order_record: {
        orderId: "trip-acme-auth-001",
        tenantId: TENANT_ACME,
        passenger: { passengerId: "rider-auth-001" },
        bookingId: null,
        status: "completed",
        completedAt: "2026-08-10T05:30:00Z",
        updatedAt: "2026-08-10T05:30:00Z",
        orderSource: "portal",
        serviceBucket: "business_dispatch",
        businessDispatchSubtype: "credit_card_airport_transfer",
        costCenter: null,
        partnerId: "partner-bank-issuer",
        partnerProgramId: "program-airport-elite",
        partnerEntrySlug: "bank-airport-elite",
        eligibilityVerificationId: "elig-001",
        issuerAuthorizationRef: "AUTH-ACME-AUTH-001",
        benefitReference: "BEN-ACME-AUTH-001",
        serviceProduct: "credit_card_airport_transfer",
        quotedFare: { amountMinor: 145000, currency: "TWD" },
      },
      task_record: {
        driverId: "driver-bank-001",
        completedAt: "2026-08-10T05:30:00Z",
        updatedAt: "2026-08-10T05:30:00Z",
        fare: { amountMinor: 145000, currency: "TWD" },
      },
    });
    issueRows.push({
      issueId: "recon-partner_sponsor_mismatch-open-001",
      issueType: "partner_sponsor_mismatch",
      source: "finance_manual",
      status: "open",
      channelKey: "partner_airport",
      summary: "Active dispute on trip-acme-auth-001",
      ownerId: null,
      openedBy: financeIdentity.actorId,
      orderId: "trip-acme-auth-001",
      tenantId: TENANT_ACME,
      partnerId: "partner-bank-issuer",
      partnerProgramId: "program-airport-elite",
      sponsorReference: "BEN-ACME-AUTH-001",
      mirrorOrderId: null,
      externalOrderId: null,
      linkedReconciliationJobId: null,
      linkedInvoiceId: null,
      linkedReimbursementBatchId: null,
      forwardedFinanceContext: null,
      resolutionCode: null,
      resolutionSummary: null,
      resolvedAt: null,
      reopenCount: 0,
      evidenceArtifactIds: [],
      comments: [],
      createdAt: "2026-08-10T06:00:00Z",
      updatedAt: "2026-08-10T06:00:00Z",
      settlementStatementDispute: {
        origin: "bank_statement_dispute",
        statementId: `settlement-statement-${TENANT_ACME}-2026-08`,
        period: "2026-08",
      },
    } as ReconciliationIssueRecord);

    // Healthy baseline: active dispute is visible, PDF download succeeds, empty period returns 404.
    const healthyStatement = await service.getTenantSettlementStatement(
      TENANT_ACME,
      "2026-08",
    );
    expect(healthyStatement.lines[0]?.disputed).toBe(true);
    expect(healthyStatement.artifactRef.available).toBe(true);
    const healthyArtifact =
      await service.downloadTenantSettlementStatementArtifact(
        TENANT_ACME,
        "2026-08",
        financeIdentity,
      );
    const signedUrl = new URL(
      healthyArtifact.signature.downloadUrl,
      "https://api.example.test",
    );
    await expect(
      controller.downloadTenantSettlementStatementArtifact(
        "2025-01",
        TENANT_ACME,
        "req-auth-empty",
        financeIdentity,
      ),
    ).rejects.toMatchObject({
      status: 404,
      response: { error: { code: "SETTLEMENT_STATEMENT_ARTIFACT_NOT_FOUND" } },
    });

    // Clear in-memory artifact store to verify rebuild behavior under faults.
    const coldArtifactStore = new InMemoryDocumentArtifactStore();
    const coldRebuildRegistry = new DocumentArtifactRebuildRegistry();
    const coldService = new BillingSettlementService(
      new AuditNotificationService(),
      repository,
      undefined,
      undefined,
      coldArtifactStore,
      undefined,
      coldRebuildRegistry,
    );
    const coldDownloadController = new ControlledDownloadController(
      coldArtifactStore,
      coldRebuildRegistry,
    );

    // 1. Both trips and disputes fail: must NOT sign/return PDF from in-memory fallback.
    fault.failTrips = true;
    fault.failDisputes = true;
    await expect(
      service.downloadTenantSettlementStatementArtifact(
        TENANT_ACME,
        "2026-08",
        financeIdentity,
      ),
    ).rejects.toMatchObject({ status: 503 });
    await expect(
      coldDownloadController.resolve(
        "report",
        healthyArtifact.artifactId,
        signedUrl.searchParams.get("signed_at") ?? undefined,
        signedUrl.searchParams.get("expires_at") ?? undefined,
        signedUrl.searchParams.get("key_id") ?? undefined,
        signedUrl.searchParams.get("manifest_hash") ?? undefined,
        signedUrl.searchParams.get("sig") ?? undefined,
        signedUrl.searchParams.get("sig_v") ?? undefined,
      ),
    ).rejects.toMatchObject({ status: 503 });

    // 2. Only disputes query fails: must NOT downgrade active disputed=true to false,
    // must NOT issue a PDF with altered manifest, and must NOT allow duplicate dispute creation.
    fault.failTrips = false;
    fault.failDisputes = true;
    await expect(
      service.getTenantSettlementStatement(TENANT_ACME, "2026-08"),
    ).rejects.toMatchObject({
      status: 503,
      response: { error: { code: "SETTLEMENT_STATEMENT_DISPUTE_READ_UNAVAILABLE" } },
    });
    await expect(
      service.downloadTenantSettlementStatementArtifact(
        TENANT_ACME,
        "2026-08",
        financeIdentity,
      ),
    ).rejects.toMatchObject({
      status: 503,
      response: { error: { code: "SETTLEMENT_STATEMENT_DISPUTE_READ_UNAVAILABLE" } },
    });
    await expect(
      service.reportTenantSettlementStatementDispute(
        TENANT_ACME,
        "2026-08",
        { tripId: "trip-acme-auth-001", reason: "Should fail closed" },
        financeIdentity,
      ),
    ).rejects.toMatchObject({
      status: 503,
      response: { error: { code: "SETTLEMENT_STATEMENT_DISPUTE_READ_UNAVAILABLE" } },
    });
    await expect(
      coldDownloadController.resolve(
        "report",
        healthyArtifact.artifactId,
        signedUrl.searchParams.get("signed_at") ?? undefined,
        signedUrl.searchParams.get("expires_at") ?? undefined,
        signedUrl.searchParams.get("key_id") ?? undefined,
        signedUrl.searchParams.get("manifest_hash") ?? undefined,
        signedUrl.searchParams.get("sig") ?? undefined,
        signedUrl.searchParams.get("sig_v") ?? undefined,
      ),
    ).rejects.toMatchObject({ status: 503 });

    // 3. Only trips query fails: must fail closed with 503 instead of in-memory fallback or 404.
    fault.failTrips = true;
    fault.failDisputes = false;
    await expect(
      service.getTenantSettlementStatement(TENANT_ACME, "2026-08"),
    ).rejects.toMatchObject({
      status: 503,
      response: { error: { code: "TENANT_INVOICE_TRIP_READ_UNAVAILABLE" } },
    });
    await expect(
      service.downloadTenantSettlementStatementArtifact(
        TENANT_ACME,
        "2026-08",
        financeIdentity,
      ),
    ).rejects.toMatchObject({
      status: 503,
      response: { error: { code: "TENANT_INVOICE_TRIP_READ_UNAVAILABLE" } },
    });

    // 4. Only period discovery query fails: list must fail closed with 503.
    fault.failTrips = false;
    fault.failPeriods = true;
    await expect(
      coldService.listTenantSettlementStatements(TENANT_ACME),
    ).rejects.toMatchObject({
      status: 503,
      response: { error: { code: "SETTLEMENT_STATEMENT_PERIOD_READ_UNAVAILABLE" } },
    });
    expect(downloadController).toBeDefined();
  });

  it("F4: atomically serializes concurrent disputes with different idempotency keys across single and multiple instances so only one issue, audit, and notification are created", async () => {
    // 1. In-process race with two distinct idempotency keys via controller.
    const { audit, service, controller } = createHarness();
    await seedCardBenefitTrip(service, {
      tenantId: TENANT_ACME,
      orderId: "trip-acme-race-001",
      completedAt: "2026-08-11T05:30:00Z",
      benefitReference: "BEN-ACME-RACE-001",
      issuerAuthorizationRef: "AUTH-ACME-RACE-001",
    });
    const financeIdentity = buildTenantIdentity(
      TENANT_ACME,
      "tenant_finance_admin",
    );

    const [first, second] = await Promise.allSettled([
      controller.reportTenantSettlementStatementDispute(
        "2026-08",
        { tripId: "trip-acme-race-001", reason: "Concurrent dispute A" },
        TENANT_ACME,
        "idem-race-key-a",
        "req-race-a",
        financeIdentity,
      ),
      controller.reportTenantSettlementStatementDispute(
        "2026-08",
        { tripId: "trip-acme-race-001", reason: "Concurrent dispute B" },
        TENANT_ACME,
        "idem-race-key-b",
        "req-race-b",
        financeIdentity,
      ),
    ]);

    const fulfilled = [first, second].filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof controller.reportTenantSettlementStatementDispute>>> =>
        result.status === "fulfilled",
    );
    const rejected = [first, second].filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({
      status: 409,
      response: {
        error: { code: "SETTLEMENT_STATEMENT_DISPUTE_ALREADY_OPEN" },
      },
    });

    const openIssues = service
      .listReconciliationIssues({ channelKey: "partner_airport" })
      .filter(
        (issue) =>
          issue.orderId === "trip-acme-race-001" && issue.status !== "resolved",
      );
    expect(openIssues).toHaveLength(1);
    expect(
      audit
        .listAuditLogs()
        .filter(
          (entry) =>
            entry.actionName === "report_tenant_settlement_statement_dispute",
        ),
    ).toHaveLength(1);
    expect(
      audit
        .listNotifications()
        .filter(
          (entry) =>
            entry.channel === "ops_notice" &&
            entry.message.includes("trip-acme-race-001"),
        ),
    ).toHaveLength(1);

    // 2. Cross-instance race backed by real BillingSettlementRepository + pg_advisory_xact_lock.
    const persistedIssues: ReconciliationIssueRecord[] = [];
    const advisoryLockKeys: string[] = [];
    let lockTail: Promise<void> = Promise.resolve();
    const orderRows = [
      {
        order_record: {
          orderId: "trip-acme-xinst-001",
          tenantId: TENANT_ACME,
          passenger: { passengerId: "rider-xinst-001" },
          bookingId: null,
          status: "completed",
          completedAt: "2026-08-12T05:30:00Z",
          updatedAt: "2026-08-12T05:30:00Z",
          orderSource: "portal",
          serviceBucket: "business_dispatch",
          businessDispatchSubtype: "credit_card_airport_transfer",
          costCenter: null,
          partnerId: "partner-bank-issuer",
          partnerProgramId: "program-airport-elite",
          partnerEntrySlug: "bank-airport-elite",
          eligibilityVerificationId: "elig-001",
          issuerAuthorizationRef: "AUTH-ACME-XINST-001",
          benefitReference: "BEN-ACME-XINST-001",
          serviceProduct: "credit_card_airport_transfer",
          quotedFare: { amountMinor: 145000, currency: "TWD" },
        },
        task_record: {
          driverId: "driver-bank-001",
          completedAt: "2026-08-12T05:30:00Z",
          updatedAt: "2026-08-12T05:30:00Z",
          fare: { amountMinor: 145000, currency: "TWD" },
        },
      },
    ];

    const runSharedQuery = async (
      sqlInput: unknown,
      values: unknown[] | undefined,
      clientState: { releaseLock: (() => void) | null },
    ) => {
      const sql = typeof sqlInput === "string" ? sqlInput : "";
      if (sql === "BEGIN") {
        return { command: "BEGIN", rowCount: 0, oid: 0, fields: [], rows: [] };
      }
      if (sql.includes("pg_advisory_xact_lock")) {
        advisoryLockKeys.push(String(values?.[0] ?? ""));
        const previous = lockTail;
        let release!: () => void;
        lockTail = previous.then(
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        );
        await previous;
        clientState.releaseLock = release;
        return { command: "SELECT", rowCount: 1, oid: 0, fields: [], rows: [{}] };
      }
      if (sql === "COMMIT" || sql === "ROLLBACK") {
        clientState.releaseLock?.();
        clientState.releaseLock = null;
        return { command: sql, rowCount: 0, oid: 0, fields: [], rows: [] };
      }
      if (sql.includes("INSERT INTO billing.phase1_reconciliation_issues")) {
        // Yield once inside the lock to widen the race window between instances.
        await Promise.resolve();
        const record = JSON.parse(String(values?.[7])) as ReconciliationIssueRecord;
        persistedIssues.push(record);
        return { command: "INSERT", rowCount: 1, oid: 0, fields: [], rows: [] };
      }
      if (sql.includes("FROM billing.phase1_reconciliation_issues")) {
        const [channelKey, tenantId, orderId] = (values ?? []) as [
          string,
          string,
          string | undefined,
        ];
        const filtered = persistedIssues.filter(
          (issue) =>
            issue.channelKey === channelKey &&
            issue.tenantId === tenantId &&
            (!orderId || issue.orderId === orderId) &&
            (!sql.includes("status <> 'resolved'") ||
              issue.status !== "resolved"),
        );
        return {
          command: "SELECT",
          rowCount: filtered.length,
          oid: 0,
          fields: [],
          rows: filtered.map((record) => ({ record: structuredClone(record) })),
        };
      }
      if (sql.includes("FROM ops.phase1_driver_tasks")) {
        return {
          command: "SELECT",
          rowCount: orderRows.length,
          oid: 0,
          fields: [],
          rows: orderRows.map((row) => structuredClone(row)),
        };
      }
      return { command: "SELECT", rowCount: 0, oid: 0, fields: [], rows: [] };
    };

    const sharedPool = {
      query: (sqlInput: unknown, values?: unknown[]) =>
        runSharedQuery(sqlInput, values, { releaseLock: null }),
      connect: async () => {
        const clientState: { releaseLock: (() => void) | null } = {
          releaseLock: null,
        };
        return {
          query: (sqlInput: unknown, values?: unknown[]) =>
            runSharedQuery(sqlInput, values, clientState),
          release: () => {
            clientState.releaseLock?.();
            clientState.releaseLock = null;
          },
        } as unknown as PoolClient;
      },
      end: async () => undefined,
    } as unknown as Pool;

    const sharedDb = new DatabaseService(sharedPool);
    const sharedRepo = new BillingSettlementRepository(sharedDb);
    const auditA = new AuditNotificationService();
    const auditB = new AuditNotificationService();
    const serviceA = new BillingSettlementService(auditA, sharedRepo);
    const serviceB = new BillingSettlementService(auditB, sharedRepo);
    const controllerA = new BillingSettlementController(serviceA);
    const controllerB = new BillingSettlementController(serviceB);

    const [resA, resB] = await Promise.allSettled([
      controllerA.reportTenantSettlementStatementDispute(
        "2026-08",
        { tripId: "trip-acme-xinst-001", reason: "Instance A dispute" },
        TENANT_ACME,
        "idem-xinst-a",
        "req-xinst-a",
        financeIdentity,
      ),
      controllerB.reportTenantSettlementStatementDispute(
        "2026-08",
        { tripId: "trip-acme-xinst-001", reason: "Instance B dispute" },
        TENANT_ACME,
        "idem-xinst-b",
        "req-xinst-b",
        financeIdentity,
      ),
    ]);

    const xFulfilled = [resA, resB].filter((r) => r.status === "fulfilled");
    const xRejected = [resA, resB].filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(xFulfilled).toHaveLength(1);
    expect(xRejected).toHaveLength(1);
    expect(xRejected[0]!.reason).toMatchObject({
      status: 409,
      response: {
        error: { code: "SETTLEMENT_STATEMENT_DISPUTE_ALREADY_OPEN" },
      },
    });
    expect(persistedIssues).toHaveLength(1);
    expect(advisoryLockKeys).toEqual([
      `settlement-statement-dispute:${TENANT_ACME}:partner_airport:trip-acme-xinst-001`,
      `settlement-statement-dispute:${TENANT_ACME}:partner_airport:trip-acme-xinst-001`,
    ]);
    const totalCrossInstanceAudits =
      auditA
        .listAuditLogs()
        .filter(
          (entry) =>
            entry.actionName === "report_tenant_settlement_statement_dispute",
        ).length +
      auditB
        .listAuditLogs()
        .filter(
          (entry) =>
            entry.actionName === "report_tenant_settlement_statement_dispute",
        ).length;
    const totalCrossInstanceNotices =
      auditA
        .listNotifications()
        .filter(
          (entry) =>
            entry.channel === "ops_notice" &&
            entry.message.includes("trip-acme-xinst-001"),
        ).length +
      auditB
        .listNotifications()
        .filter(
          (entry) =>
            entry.channel === "ops_notice" &&
            entry.message.includes("trip-acme-xinst-001"),
        ).length;
    expect(totalCrossInstanceAudits).toBe(1);
    expect(totalCrossInstanceNotices).toBe(1);
  });

  it("R2.2: strips financial disputeSummary for tenant_viewer across list & detail APIs while preserving status, finance readback, and internal audit", async () => {
    const { service, controller, audit } = createHarness();
    await seedCardBenefitTrip(service, {
      tenantId: TENANT_ACME,
      orderId: "trip-acme-r22-001",
      completedAt: "2026-08-10T05:30:00Z",
      benefitReference: "BEN-ACME-R22-001",
      issuerAuthorizationRef: "AUTH-ACME-R22-001",
    });

    const financeIdentity = buildTenantIdentity(
      TENANT_ACME,
      "tenant_finance_admin",
    );
    const adminIdentity = buildTenantIdentity(TENANT_ACME, "tenant_admin");
    const viewerIdentity = buildTenantIdentity(TENANT_ACME, "tenant_viewer");
    const sensitiveSummary =
      "Expected subsidy TWD 1234.56 instead of TWD 1000.00";

    const created = await controller.reportTenantSettlementStatementDispute(
      "2026-08",
      {
        tripId: "trip-acme-r22-001",
        reason: sensitiveSummary,
        detail: "Internal invoice check TWD 234.56 variance",
      },
      TENANT_ACME,
      "idem-r22-001",
      "req-r22-001",
      financeIdentity,
    );

    // 1. Read-only tenant_viewer sees dispute status/issueId on BOTH endpoints,
    //    but NEVER the free-text financial disputeSummary.
    const viewerList = await controller.listTenantSettlementStatements(
      TENANT_ACME,
      "req-r22-vlist",
      viewerIdentity,
    );
    const viewerListLine = viewerList.data.items
      .find((item) => item.period === "2026-08")
      ?.lines.find((line) => line.tripId === "trip-acme-r22-001");
    expect(viewerListLine).toMatchObject({
      tripId: "trip-acme-r22-001",
      disputed: true,
      disputeIssueId: created.data.issueId,
      disputeStatus: "open",
      disputeSummary: null,
    });

    const viewerDetail = await controller.getTenantSettlementStatement(
      "2026-08",
      TENANT_ACME,
      "req-r22-vget",
      viewerIdentity,
    );
    const viewerDetailLine = viewerDetail.data.lines.find(
      (line) => line.tripId === "trip-acme-r22-001",
    );
    expect(viewerDetailLine).toMatchObject({
      tripId: "trip-acme-r22-001",
      disputed: true,
      disputeIssueId: created.data.issueId,
      disputeStatus: "open",
      disputeSummary: null,
    });
    expect(JSON.stringify(viewerList)).not.toContain("1234.56");
    expect(JSON.stringify(viewerDetail)).not.toContain("1234.56");

    // 2. Finance and program admin retain full disputeSummary on BOTH endpoints.
    for (const authorized of [financeIdentity, adminIdentity]) {
      const authList = await controller.listTenantSettlementStatements(
        TENANT_ACME,
        "req-r22-alist",
        authorized,
      );
      const authListLine = authList.data.items
        .find((item) => item.period === "2026-08")
        ?.lines.find((line) => line.tripId === "trip-acme-r22-001");
      expect(authListLine?.disputeSummary).toBe(sensitiveSummary);

      const authDetail = await controller.getTenantSettlementStatement(
        "2026-08",
        TENANT_ACME,
        "req-r22-aget",
        authorized,
      );
      const authDetailLine = authDetail.data.lines.find(
        (line) => line.tripId === "trip-acme-r22-001",
      );
      expect(authDetailLine?.disputeSummary).toBe(sensitiveSummary);
    }

    // 3. Internal reconciliation queue and audit trail keep full unredacted text.
    const internalIssue = service
      .listReconciliationIssues()
      .find((issue) => issue.issueId === created.data.issueId);
    expect(internalIssue?.summary).toBe(sensitiveSummary);
    const auditEntry = audit
      .listAuditLogs()
      .find(
        (entry) =>
          entry.actionName === "report_tenant_settlement_statement_dispute" &&
          entry.resourceId === created.data.issueId,
      );
    expect(auditEntry?.newValuesSummary?.summary).toBe(sensitiveSummary);
  });

  it("R2.3: coordinates reopenReconciliationIssue with dispute creation atomically (sequential conflict, concurrent race, and conflict-free reopen)", async () => {
    const { service, controller, audit } = createHarness();
    const financeIdentity = buildTenantIdentity(
      TENANT_ACME,
      "tenant_finance_admin",
    );
    const platformIdentity: BootstrapRequestIdentity = {
      authMode: "jwt_bearer",
      actorType: "platform_admin",
      actorId: "ops-r23-operator",
      realm: "platform",
      tenantId: null,
      partnerId: null,
      roleFamilies: ["platform"],
      roles: ["platform_admin"],
      scopes: ["billing:read", "billing:write"],
      requestId: "req-r23-ops",
    };

    // 1. Sequential: POST A -> resolve(A) -> POST B (201) -> reopen(A) must reject with 409.
    await seedCardBenefitTrip(service, {
      tenantId: TENANT_ACME,
      orderId: "trip-acme-r23-seq",
      completedAt: "2026-08-10T05:30:00Z",
      benefitReference: "BEN-ACME-R23-SEQ",
      issuerAuthorizationRef: "AUTH-ACME-R23-SEQ",
    });
    const issueA = (
      await controller.reportTenantSettlementStatementDispute(
        "2026-08",
        { tripId: "trip-acme-r23-seq", reason: "Initial dispute A" },
        TENANT_ACME,
        "idem-r23-seq-a",
        "req-r23-seq-a",
        financeIdentity,
      )
    ).data;
    await controller.resolveReconciliationIssue(
      issueA.issueId,
      {
        actorId: "ops-r23-operator",
        resolutionCode: "sponsor_corrected",
        resolutionSummary: "Closed A",
      },
      platformIdentity,
    );
    const issueB = (
      await controller.reportTenantSettlementStatementDispute(
        "2026-08",
        { tripId: "trip-acme-r23-seq", reason: "Second dispute B" },
        TENANT_ACME,
        "idem-r23-seq-b",
        "req-r23-seq-b",
        financeIdentity,
      )
    ).data;
    expect(issueB.issueId).not.toBe(issueA.issueId);

    await expect(
      controller.reopenReconciliationIssue(
        issueA.issueId,
        { actorId: "ops-r23-operator", reason: "Attempt to reopen stale A" },
        platformIdentity,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: {
        error: { code: "SETTLEMENT_STATEMENT_DISPUTE_ALREADY_OPEN" },
      },
    });

    const seqActive = service
      .listReconciliationIssues()
      .filter(
        (issue) =>
          issue.orderId === "trip-acme-r23-seq" && issue.status !== "resolved",
      );
    expect(seqActive.map((issue) => ({ id: issue.issueId, status: issue.status }))).toEqual([
      { id: issueB.issueId, status: "open" },
    ]);
    const readbackSeq = await controller.getTenantSettlementStatement(
      "2026-08",
      TENANT_ACME,
      "req-r23-readback",
      financeIdentity,
    );
    expect(
      readbackSeq.data.lines.find((line) => line.tripId === "trip-acme-r23-seq"),
    ).toMatchObject({
      disputed: true,
      disputeIssueId: issueB.issueId,
      disputeStatus: "open",
    });
    expect(
      audit
        .listAuditLogs()
        .filter(
          (entry) =>
            entry.actionName === "reopen_reconciliation_issue" &&
            entry.resourceId === issueA.issueId,
        ),
    ).toHaveLength(0);

    // 2. Legitimate conflict-free reopen still succeeds when no other dispute is active.
    await seedCardBenefitTrip(service, {
      tenantId: TENANT_ACME,
      orderId: "trip-acme-r23-ok",
      completedAt: "2026-08-11T05:30:00Z",
      benefitReference: "BEN-ACME-R23-OK",
      issuerAuthorizationRef: "AUTH-ACME-R23-OK",
    });
    const issueOk = (
      await controller.reportTenantSettlementStatementDispute(
        "2026-08",
        { tripId: "trip-acme-r23-ok", reason: "Dispute to reopen cleanly" },
        TENANT_ACME,
        "idem-r23-ok-a",
        "req-r23-ok-a",
        financeIdentity,
      )
    ).data;
    await controller.resolveReconciliationIssue(
      issueOk.issueId,
      {
        actorId: "ops-r23-operator",
        resolutionCode: "no_action_required",
        resolutionSummary: "Closed temporarily",
      },
      platformIdentity,
    );
    const reopenedOk = (
      await controller.reopenReconciliationIssue(
        issueOk.issueId,
        { actorId: "ops-r23-operator", reason: "Reopen with no conflict" },
        platformIdentity,
      )
    ).data;
    expect(reopenedOk).toMatchObject({
      issueId: issueOk.issueId,
      status: "reopened",
      reopenCount: 1,
    });

    // 3. Concurrent race: reopen(A2) vs POST B2 on same trip -> exactly one active issue.
    await seedCardBenefitTrip(service, {
      tenantId: TENANT_ACME,
      orderId: "trip-acme-r23-race",
      completedAt: "2026-08-12T05:30:00Z",
      benefitReference: "BEN-ACME-R23-RACE",
      issuerAuthorizationRef: "AUTH-ACME-R23-RACE",
    });
    const issueRaceA = (
      await controller.reportTenantSettlementStatementDispute(
        "2026-08",
        { tripId: "trip-acme-r23-race", reason: "Race initial dispute" },
        TENANT_ACME,
        "idem-r23-race-a",
        "req-r23-race-a",
        financeIdentity,
      )
    ).data;
    await controller.resolveReconciliationIssue(
      issueRaceA.issueId,
      {
        actorId: "ops-r23-operator",
        resolutionCode: "sponsor_corrected",
        resolutionSummary: "Closed before race",
      },
      platformIdentity,
    );

    const [reopenAttempt, postAttempt] = await Promise.allSettled([
      controller.reopenReconciliationIssue(
        issueRaceA.issueId,
        { actorId: "ops-r23-operator", reason: "Concurrent reopen A2" },
        platformIdentity,
      ),
      controller.reportTenantSettlementStatementDispute(
        "2026-08",
        { tripId: "trip-acme-r23-race", reason: "Concurrent new dispute B2" },
        TENANT_ACME,
        "idem-r23-race-b",
        "req-r23-race-b",
        financeIdentity,
      ),
    ]);

    const raceFulfilled = [reopenAttempt, postAttempt].filter(
      (r) => r.status === "fulfilled",
    );
    const raceRejected = [reopenAttempt, postAttempt].filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(raceFulfilled).toHaveLength(1);
    expect(raceRejected).toHaveLength(1);
    expect(raceRejected[0]!.reason).toMatchObject({
      status: 409,
      response: {
        error: { code: "SETTLEMENT_STATEMENT_DISPUTE_ALREADY_OPEN" },
      },
    });
    const raceActive = service
      .listReconciliationIssues()
      .filter(
        (issue) =>
          issue.orderId === "trip-acme-r23-race" &&
          issue.status !== "resolved",
      );
    expect(raceActive).toHaveLength(1);
  });

  it("R3.2: isolates bank settlement statement disputes from platform manual reconciliation issues across both orders, concurrency, reopen, and unrelated trips", async () => {
    const { service, controller } = createHarness();
    const tenantId = "tenant-demo-001";
    const financeIdentity = buildTenantIdentity(tenantId, "tenant_finance_admin");
    const platformIdentity: BootstrapRequestIdentity = {
      actorType: "platform_admin",
      actorId: "ops-r32-operator",
      realm: "platform",
      tenantId: null,
      partnerId: null,
      fleetId: null,
      roles: ["platform_admin"],
      scopes: ["billing:read", "billing:write"],
      authSource: "trusted_header",
    };

    // Seed four trips: Order 1 (bank->platform), Order 2 (platform->bank), Concurrent, Unrelated.
    for (const [orderId, idx] of [
      ["trip-acme-r32-bank-first", "01"],
      ["trip-acme-r32-ops-first", "02"],
      ["trip-acme-r32-concurrent", "03"],
      ["trip-acme-r32-unrelated", "04"],
    ] as const) {
      await seedCardBenefitTrip(service, {
        tenantId,
        orderId,
        completedAt: `2026-08-10T05:3${idx.slice(-1)}:00Z`,
        benefitReference: `BEN-ACME-R32-${idx}`,
        issuerAuthorizationRef: `AUTH-ACME-R32-${idx}`,
      });
    }

    // 1. Order 1: Bank reports A first, then platform creates manual ops issue B on same trip.
    const bankA = (
      await controller.reportTenantSettlementStatementDispute(
        "2026-08",
        {
          tripId: "trip-acme-r32-bank-first",
          reason: "Expected subsidy TWD 1234.56",
        },
        tenantId,
        "idem-r32-bank-first-a",
        "req-r32-bank-first-a",
        financeIdentity,
      )
    ).data;
    const opsB = (
      await controller.createReconciliationIssue(
        {
          tenantId,
          orderId: "trip-acme-r32-bank-first",
          issueType: "partner_sponsor_mismatch",
          channelKey: "partner_airport",
          openedBy: "ops-r23-operator",
          summary: "Ops-only sponsor adjustment TWD 9123",
        },
        platformIdentity,
      )
    ).data;

    // Platform internal queue preserves both A and B.
    const order1Issues = (
      await controller.listReconciliationIssues(
        "open",
        "partner_sponsor_mismatch",
        "partner_airport",
        platformIdentity,
      )
    ).data.items.filter((i) => i.orderId === "trip-acme-r32-bank-first");
    expect(order1Issues.map((i) => i.issueId).sort()).toEqual(
      [bankA.issueId, opsB.issueId].sort(),
    );

    // Finance statement detail and list must still show bank dispute A, NEVER internal ops B.
    const detailAfterOrder1 = (
      await controller.getTenantSettlementStatement(
        "2026-08",
        tenantId,
        undefined,
        financeIdentity,
      )
    ).data;
    const lineOrder1 = detailAfterOrder1.lines.find(
      (l) => l.tripId === "trip-acme-r32-bank-first",
    );
    expect(lineOrder1).toMatchObject({
      disputed: true,
      disputeIssueId: bankA.issueId,
      disputeSummary: "Expected subsidy TWD 1234.56",
    });
    expect(JSON.stringify(detailAfterOrder1)).not.toContain(
      "Ops-only sponsor adjustment TWD 9123",
    );

    // 2. Order 2: Platform creates ops issue first; bank statement must NOT show it as bank dispute,
    //    and bank POST must succeed (not 409) and show only the bank dispute.
    const opsFirst = (
      await controller.createReconciliationIssue(
        {
          tenantId,
          orderId: "trip-acme-r32-ops-first",
          issueType: "partner_sponsor_mismatch",
          channelKey: "partner_airport",
          openedBy: "ops-r23-operator",
          summary: "Ops-only pre-existing note TWD 8888",
        },
        platformIdentity,
      )
    ).data;
    expect(opsFirst.status).toBe("open");

    const beforeBankOrder2 = (
      await controller.getTenantSettlementStatement(
        "2026-08",
        tenantId,
        undefined,
        financeIdentity,
      )
    ).data.lines.find((l) => l.tripId === "trip-acme-r32-ops-first");
    expect(beforeBankOrder2).toMatchObject({
      disputed: false,
      disputeIssueId: null,
      disputeStatus: null,
      disputeSummary: null,
    });

    const bankOrder2 = (
      await controller.reportTenantSettlementStatementDispute(
        "2026-08",
        {
          tripId: "trip-acme-r32-ops-first",
          reason: "Bank dispute after ops issue",
        },
        tenantId,
        "idem-r32-ops-first-bank",
        "req-r32-ops-first-bank",
        financeIdentity,
      )
    ).data;
    expect(bankOrder2.summary).toBe("Bank dispute after ops issue");

    const afterBankOrder2 = (
      await controller.getTenantSettlementStatement(
        "2026-08",
        tenantId,
        undefined,
        financeIdentity,
      )
    ).data.lines.find((l) => l.tripId === "trip-acme-r32-ops-first");
    expect(afterBankOrder2).toMatchObject({
      disputed: true,
      disputeIssueId: bankOrder2.issueId,
      disputeSummary: "Bank dispute after ops issue",
    });

    // Platform resolving & reopening its own internal ops issue must not conflict with bank dispute
    // and must not overwrite bank statement readback.
    await controller.resolveReconciliationIssue(
      opsFirst.issueId,
      {
        actorId: "ops-r23-operator",
        resolutionCode: "no_action_required",
        resolutionSummary: "Internal ops check done",
      },
      platformIdentity,
    );
    const reopenedOps = (
      await controller.reopenReconciliationIssue(
        opsFirst.issueId,
        { actorId: "ops-r23-operator", reason: "Reopen internal ops check" },
        platformIdentity,
      )
    ).data;
    expect(reopenedOps.status).toBe("reopened");

    const afterOpsReopen = (
      await controller.getTenantSettlementStatement(
        "2026-08",
        tenantId,
        undefined,
        financeIdentity,
      )
    ).data.lines.find((l) => l.tripId === "trip-acme-r32-ops-first");
    expect(afterOpsReopen).toMatchObject({
      disputed: true,
      disputeIssueId: bankOrder2.issueId,
      disputeSummary: "Bank dispute after ops issue",
    });

    // 3. Concurrency: Bank POST + Platform manual create on same trip succeed independently;
    //    statement still reads bank dispute, and a second bank POST is still rejected with 409.
    const [concurrentBank, concurrentOps] = await Promise.all([
      controller.reportTenantSettlementStatementDispute(
        "2026-08",
        {
          tripId: "trip-acme-r32-concurrent",
          reason: "Concurrent bank dispute",
        },
        tenantId,
        "idem-r32-concurrent-bank",
        "req-r32-concurrent-bank",
        financeIdentity,
      ),
      controller.createReconciliationIssue(
        {
          tenantId,
          orderId: "trip-acme-r32-concurrent",
          issueType: "partner_sponsor_mismatch",
          channelKey: "partner_airport",
          openedBy: "ops-r23-operator",
          summary: "Concurrent ops internal issue TWD 7777",
        },
        platformIdentity,
      ),
    ]);
    expect(concurrentOps.data.status).toBe("open");
    const concurrentLine = (
      await controller.getTenantSettlementStatement(
        "2026-08",
        tenantId,
        undefined,
        financeIdentity,
      )
    ).data.lines.find((l) => l.tripId === "trip-acme-r32-concurrent");
    expect(concurrentLine).toMatchObject({
      disputed: true,
      disputeIssueId: concurrentBank.data.issueId,
      disputeSummary: "Concurrent bank dispute",
    });

    await expect(
      controller.reportTenantSettlementStatementDispute(
        "2026-08",
        {
          tripId: "trip-acme-r32-concurrent",
          reason: "Duplicate bank dispute",
        },
        tenantId,
        "idem-r32-concurrent-dup",
        "req-r32-concurrent-dup",
        financeIdentity,
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "SETTLEMENT_STATEMENT_DISPUTE_ALREADY_OPEN" } },
    });

    // 4. Unrelated trip remains clean and unaffected.
    const unrelatedLine = (
      await controller.getTenantSettlementStatement(
        "2026-08",
        tenantId,
        undefined,
        financeIdentity,
      )
    ).data.lines.find((l) => l.tripId === "trip-acme-r32-unrelated");
    expect(unrelatedLine).toMatchObject({
      disputed: false,
      disputeIssueId: null,
      disputeSummary: null,
    });
  });

  it("R3.3: resolves authoritative tenant invoice status across instances in list/detail/download/rebuild, changes manifestHash on status change, handles unbilled period, and fails closed on invoice query failure", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-13T00:00:00.000Z"));
      const tenantId = "tenant-demo-001";
      const financeIdentity = buildTenantIdentity(
        tenantId,
        "tenant_finance_admin",
      );

      // Instance A generates an issued 2026-11 invoice after trip completion.
      const harnessA = createHarness();
      await seedCardBenefitTrip(harnessA.service, {
        tenantId,
        orderId: "trip-acme-1110",
        completedAt: "2026-11-10T05:30:00Z",
        benefitReference: "BEN-ACME-202611-001",
        issuerAuthorizationRef: "AUTH-ACME-1101",
      });
      // Unbilled status before invoice issuance -> "due".
      const unbilledStatement = (
        await harnessA.controller.getTenantSettlementStatement(
          "2026-11",
          tenantId,
          undefined,
          financeIdentity,
        )
      ).data;
      expect(unbilledStatement.status).toBe("due");

      const issuedInvoice = await harnessA.service.generateTenantInvoice(
        tenantId,
        {
          tenantId,
          periodStart: "2026-11-01T00:00:00.000Z",
          periodEnd: "2026-11-30T23:59:59.999Z",
          status: "issued",
        },
        "req-r33-invoice",
      );
      expect(issuedInvoice.status).toBe("issued");

      const statementA = (
        await harnessA.controller.getTenantSettlementStatement(
          "2026-11",
          tenantId,
          undefined,
          financeIdentity,
        )
      ).data;
      expect(statementA.status).toBe("published");
      // Status change due -> published MUST change manifestHash so stale status mismatches are caught.
      expect(statementA.artifactRef.manifestHash).not.toBe(
        unbilledStatement.artifactRef.manifestHash,
      );
      const artifactA =
        await harnessA.service.downloadTenantSettlementStatementArtifact(
          tenantId,
          "2026-11",
          financeIdentity,
        );

      // Instance B uses production BillingSettlementRepository + DatabaseService,
      // mocking ONLY pool.query so listInvoicesForTenant returns Instance A's issued invoice.
      let failInvoiceQuery = false;
      let invoiceRows: Array<{ record: unknown }> = [{ record: issuedInvoice }];
      const fakePool = {
        query: async (sql: string) => {
          if (sql.includes("billing.phase1_tenant_invoices")) {
            if (failInvoiceQuery) {
              throw new Error("PG connection reset on phase1_tenant_invoices");
            }
            return { rows: invoiceRows };
          }
          return { rows: [] };
        },
        connect: async () => ({
          query: async () => ({ rows: [] }),
          release: () => undefined,
        }),
        end: async () => undefined,
      } as unknown as Pool;

      const dbB = new DatabaseService(fakePool);
      const repoB = new BillingSettlementRepository(dbB);
      const auditB = new AuditNotificationService();
      const artifactStoreB = new InMemoryDocumentArtifactStore();
      const rebuildRegistryB = new DocumentArtifactRebuildRegistry();
      const serviceB = new BillingSettlementService(
        auditB,
        repoB,
        undefined,
        undefined,
        artifactStoreB,
        undefined,
        rebuildRegistryB,
      );
      const controllerB = new BillingSettlementController(serviceB);

      // Same completed trip event on Instance B, NO local invoice generated on B.
      await seedCardBenefitTrip(serviceB, {
        tenantId,
        orderId: "trip-acme-1110",
        completedAt: "2026-11-10T05:30:00Z",
        benefitReference: "BEN-ACME-202611-001",
        issuerAuthorizationRef: "AUTH-ACME-1101",
      });

      // List, detail, download, and rebuild on B must ALL see authoritative "published" status.
      const listB = (
        await controllerB.listTenantSettlementStatements(
          tenantId,
          undefined,
          financeIdentity,
        )
      ).data.items.find((item) => item.period === "2026-11");
      const detailB = (
        await controllerB.getTenantSettlementStatement(
          "2026-11",
          tenantId,
          undefined,
          financeIdentity,
        )
      ).data;
      expect(listB?.status).toBe("published");
      expect(detailB.status).toBe("published");
      expect(listB?.artifactRef.manifestHash).toBe(
        statementA.artifactRef.manifestHash,
      );
      expect(detailB.artifactRef.manifestHash).toBe(
        statementA.artifactRef.manifestHash,
      );

      const artifactB = await serviceB.downloadTenantSettlementStatementArtifact(
        tenantId,
        "2026-11",
        financeIdentity,
      );
      expect(artifactB.statementManifestHash).toBe(
        statementA.artifactRef.manifestHash,
      );
      expect(artifactB.sha256).toBe(artifactA.sha256);
      const pdfTextB = await extractPdfReadableText(artifactB.bytes);
      expect(pdfTextB).toContain("Status: published");
      expect(pdfTextB).not.toContain("Status: due");

      // Cold rebuild on fresh Instance B artifactStore must also produce "Status: published" PDF.
      const coldStoreB = new InMemoryDocumentArtifactStore();
      const coldRegistryB = new DocumentArtifactRebuildRegistry();
      const coldServiceB = new BillingSettlementService(
        new AuditNotificationService(),
        repoB,
        undefined,
        undefined,
        coldStoreB,
        undefined,
        coldRegistryB,
      );
      await seedCardBenefitTrip(coldServiceB, {
        tenantId,
        orderId: "trip-acme-1110",
        completedAt: "2026-11-10T05:30:00Z",
        benefitReference: "BEN-ACME-202611-001",
        issuerAuthorizationRef: "AUTH-ACME-1101",
      });
      const coldDownloadController = new ControlledDownloadController(
        coldStoreB,
        coldRegistryB,
      );
      const signedUrl = new URL(
        artifactB.signature.downloadUrl,
        "https://downloads.drts.local",
      );
      const rebuiltStream = await coldDownloadController.resolve(
        "report",
        artifactB.artifactId,
        signedUrl.searchParams.get("signed_at") ?? undefined,
        signedUrl.searchParams.get("expires_at") ?? undefined,
        signedUrl.searchParams.get("key_id") ?? undefined,
        signedUrl.searchParams.get("manifest_hash") ?? undefined,
        signedUrl.searchParams.get("sig") ?? undefined,
        signedUrl.searchParams.get("sig_v") ?? undefined,
      );
      const rebuiltBytes = await readStreamableBytes(rebuiltStream);
      const rebuiltSha = createHash("sha256").update(rebuiltBytes).digest("hex");
      expect(rebuiltSha).toBe(artifactA.sha256);
      expect(await extractPdfReadableText(rebuiltBytes)).toContain(
        "Status: published",
      );

      // Unbilled period on Instance B (empty invoice table): legitimately returns "due".
      invoiceRows = [];
      const unbilledB = (
        await controllerB.getTenantSettlementStatement(
          "2026-11",
          tenantId,
          undefined,
          financeIdentity,
        )
      ).data;
      expect(unbilledB.status).toBe("due");
      expect(unbilledB.artifactRef.manifestHash).toBe(
        unbilledStatement.artifactRef.manifestHash,
      );

      // Authoritative invoice query failure MUST fail closed (503) across list, detail, download, rebuild.
      failInvoiceQuery = true;
      await expect(
        controllerB.listTenantSettlementStatements(
          tenantId,
          undefined,
          financeIdentity,
        ),
      ).rejects.toMatchObject({ status: 503 });
      await expect(
        controllerB.getTenantSettlementStatement(
          "2026-11",
          tenantId,
          undefined,
          financeIdentity,
        ),
      ).rejects.toMatchObject({ status: 503 });
      await expect(
        serviceB.downloadTenantSettlementStatementArtifact(
          tenantId,
          "2026-11",
          financeIdentity,
        ),
      ).rejects.toMatchObject({ status: 503 });

      const failColdStoreB = new InMemoryDocumentArtifactStore();
      const failColdRegistryB = new DocumentArtifactRebuildRegistry();
      const failColdServiceB = new BillingSettlementService(
        new AuditNotificationService(),
        repoB,
        undefined,
        undefined,
        failColdStoreB,
        undefined,
        failColdRegistryB,
      );
      await seedCardBenefitTrip(failColdServiceB, {
        tenantId,
        orderId: "trip-acme-1110",
        completedAt: "2026-11-10T05:30:00Z",
        benefitReference: "BEN-ACME-202611-001",
        issuerAuthorizationRef: "AUTH-ACME-1101",
      });
      const failColdDownloadController = new ControlledDownloadController(
        failColdStoreB,
        failColdRegistryB,
      );
      await expect(
        failColdDownloadController.resolve(
          "report",
          artifactB.artifactId,
          signedUrl.searchParams.get("signed_at") ?? undefined,
          signedUrl.searchParams.get("expires_at") ?? undefined,
          signedUrl.searchParams.get("key_id") ?? undefined,
          signedUrl.searchParams.get("manifest_hash") ?? undefined,
          signedUrl.searchParams.get("sig") ?? undefined,
          signedUrl.searchParams.get("sig_v") ?? undefined,
        ),
      ).rejects.toMatchObject({ status: 503 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("R3.4: produces identical line order, manifestHash, and PDF bytes when equal-timestamp trips are seeded in opposite orders", async () => {
    const tenantId = "tenant-demo-001";
    const financeIdentity = buildTenantIdentity(
      tenantId,
      "tenant_finance_admin",
    );
    const sameCompletedAt = "2026-08-10T05:30:00Z";
    const trip1 = {
      tenantId,
      orderId: "trip-acme-0810",
      completedAt: sameCompletedAt,
      benefitReference: "BEN-ACME-202608-001",
      issuerAuthorizationRef: "AUTH-ACME-001",
      fareMinor: 145000,
    };
    const trip2 = {
      tenantId,
      orderId: "trip-acme-0811",
      completedAt: sameCompletedAt,
      benefitReference: "BEN-ACME-202608-002",
      issuerAuthorizationRef: "AUTH-ACME-002",
      fareMinor: 160000,
    };

    const forwardHarness = createHarness();
    await seedCardBenefitTrip(forwardHarness.service, trip1);
    await seedCardBenefitTrip(forwardHarness.service, trip2);

    const reverseHarness = createHarness();
    await seedCardBenefitTrip(reverseHarness.service, trip2);
    await seedCardBenefitTrip(reverseHarness.service, trip1);

    const forwardStatement = (
      await forwardHarness.controller.getTenantSettlementStatement(
        "2026-08",
        tenantId,
        undefined,
        financeIdentity,
      )
    ).data;
    const reverseStatement = (
      await reverseHarness.controller.getTenantSettlementStatement(
        "2026-08",
        tenantId,
        undefined,
        financeIdentity,
      )
    ).data;

    expect(forwardStatement.lines.map((l) => l.tripId)).toEqual([
      "trip-acme-0810",
      "trip-acme-0811",
    ]);
    expect(reverseStatement.lines.map((l) => l.tripId)).toEqual([
      "trip-acme-0810",
      "trip-acme-0811",
    ]);
    expect(reverseStatement.artifactRef.manifestHash).toBe(
      forwardStatement.artifactRef.manifestHash,
    );

    const forwardArtifact =
      await forwardHarness.service.downloadTenantSettlementStatementArtifact(
        tenantId,
        "2026-08",
        financeIdentity,
      );
    const reverseArtifact =
      await reverseHarness.service.downloadTenantSettlementStatementArtifact(
        tenantId,
        "2026-08",
        financeIdentity,
      );

    expect(reverseArtifact.statementManifestHash).toBe(
      forwardArtifact.statementManifestHash,
    );
    expect(reverseArtifact.sha256).toBe(forwardArtifact.sha256);
    expect(Buffer.compare(reverseArtifact.bytes, forwardArtifact.bytes)).toBe(
      0,
    );

    const forwardList =
      await forwardHarness.controller.listTenantSettlementStatements(
        tenantId,
        "req-r34-list",
        financeIdentity,
      );
    const forwardListItem = forwardList.data.items.find(
      (item) => item.period === "2026-08",
    );
    expect(forwardListItem).toBeDefined();
    expect(forwardListItem!.lines.map((l) => l.tripId)).toEqual([
      "trip-acme-0810",
      "trip-acme-0811",
    ]);
    expect(forwardListItem!.artifactRef.available).toBe(true);
    expect(forwardListItem!.artifactRef.contentType).toBe("application/pdf");
    expect(forwardListItem!.artifactRef.filename).toBe(
      reverseArtifact.filename,
    );

    const reverseHeaders = new Map<string, string>();
    const reverseStreamable =
      await reverseHarness.controller.downloadTenantSettlementStatementArtifact(
        "2026-08",
        tenantId,
        "req-r34-pdf",
        financeIdentity,
        {
          setHeader: (name, value) =>
            reverseHeaders.set(name.toLowerCase(), value),
        },
      );
    expect(reverseStreamable.getHeaders()).toMatchObject({
      type: "application/pdf",
      disposition: `attachment; filename="${reverseArtifact.filename}"`,
    });
    const reverseStreamBytes = await readStreamableBytes(reverseStreamable);
    expect(Buffer.compare(reverseStreamBytes, forwardArtifact.bytes)).toBe(0);
    expect(reverseHeaders.get("x-drts-artifact-id")).toBe(
      forwardListItem!.artifactRef.artifactId,
    );
    expect(reverseHeaders.get("x-drts-statement-manifest-hash")).toBe(
      forwardListItem!.artifactRef.manifestHash,
    );
    expect(reverseHeaders.get("x-drts-artifact-sha256")).toBe(
      createHash("sha256").update(reverseStreamBytes).digest("hex"),
    );
  });

  it("R3.1: masks reference codes for tenant audit callers, strips dispute summary without tenant:billing:write, preserves internal audit, covers historical records, and enforces cross-tenant isolation", async () => {
    const { audit, service, controller } = createHarness();
    const financeIdentity = buildTenantIdentity(
      TENANT_ACME,
      "tenant_finance_admin",
    );
    const adminIdentity = buildTenantIdentity(TENANT_ACME, "tenant_admin");
    const viewerIdentity = buildTenantIdentity(TENANT_ACME, "tenant_viewer");
    const generalTenantIdentity = buildTenantIdentity(
      TENANT_ACME,
      "tenant_ops_admin",
    );
    const emptyScopeTenantIdentity: BootstrapRequestIdentity = {
      ...viewerIdentity,
      scopes: [],
    };
    const contosoViewer = buildTenantIdentity(TENANT_CONTOSO, "tenant_viewer");
    const contosoFinance = buildTenantIdentity(
      TENANT_CONTOSO,
      "tenant_finance_admin",
    );
    const platformIdentity = buildInternalAuditIdentity("platform_admin");
    const opsIdentity = buildInternalAuditIdentity("ops_user");

    await seedCardBenefitTrip(service, {
      tenantId: TENANT_ACME,
      orderId: "trip-acme-0810",
      completedAt: "2026-08-10T05:30:00.000Z",
      benefitReference: "BEN-ACME-202608-001",
      issuerAuthorizationRef: "AUTH-ACME-001",
    });

    const disputeResponse =
      await controller.reportTenantSettlementStatementDispute(
        "2026-08",
        {
          tripId: "trip-acme-0810",
          reason: "Expected subsidy TWD 1234.56",
        },
        TENANT_ACME,
        "idem-r31-001",
        "req-r31-001",
        financeIdentity,
      );
    const issueId = disputeResponse.data.issueId;

    const { tenantPartnerController, auditController } = createAuditReadHarness(
      audit,
      service,
    );

    const internalRecords = audit.listAuditLogs();
    const rawDisputeAudit = internalRecords.find(
      (entry) =>
        entry.actionName === "report_tenant_settlement_statement_dispute" &&
        entry.resourceId === issueId,
    );
    expect(rawDisputeAudit).toBeDefined();
    const disputeAuditId = rawDisputeAudit!.auditId;

    const assertRestrictedTenantRow = (
      row: AuditLogRecord | undefined,
      rawRef1: string,
      rawRef2: string,
      maskedRef1: string,
      maskedRef2: string,
      rawSummaryFragment: string,
    ) => {
      expect(row).toBeDefined();
      const summary = row!.newValuesSummary as Record<string, unknown>;
      expect(summary.benefitReference).toBe(maskedRef1);
      expect(summary.issuerAuthorizationRef).toBe(maskedRef2);
      expect("summary" in summary).toBe(false);
      expect(summary.summary).toBeUndefined();
      expect(summary.statementId).toBeDefined();
      expect(summary.tripId).toBeDefined();
      const serialized = JSON.stringify(row);
      expect(serialized).not.toContain(rawRef1);
      expect(serialized).not.toContain(rawRef2);
      expect(serialized).not.toContain(rawSummaryFragment);
    };

    const assertFinanceTenantRow = (
      row: AuditLogRecord | undefined,
      rawRef1: string,
      rawRef2: string,
      maskedRef1: string,
      maskedRef2: string,
      expectedSummary: string,
    ) => {
      expect(row).toBeDefined();
      const summary = row!.newValuesSummary as Record<string, unknown>;
      expect(summary.benefitReference).toBe(maskedRef1);
      expect(summary.issuerAuthorizationRef).toBe(maskedRef2);
      expect(summary.summary).toBe(expectedSummary);
      const serialized = JSON.stringify(row);
      expect(serialized).not.toContain(rawRef1);
      expect(serialized).not.toContain(rawRef2);
    };

    const assertInternalRow = (
      row: AuditLogRecord | undefined,
      rawRef1: string,
      rawRef2: string,
      expectedSummary: string,
    ) => {
      expect(row).toBeDefined();
      const summary = row!.newValuesSummary as Record<string, unknown>;
      expect(summary.benefitReference).toBe(rawRef1);
      expect(summary.issuerAuthorizationRef).toBe(rawRef2);
      expect(summary.summary).toBe(expectedSummary);
    };

    // 1. Live dispute audit across GET tenant/audit, GET audit, and GET audit?auditId=...
    for (const restrictedIdentity of [
      viewerIdentity,
      generalTenantIdentity,
      emptyScopeTenantIdentity,
    ]) {
      const fromTenantAudit = tenantPartnerController
        .listTenantAudit(restrictedIdentity, TENANT_ACME, "req-r31-ta")
        .data.items.find((entry) => entry.resourceId === issueId);
      assertRestrictedTenantRow(
        fromTenantAudit,
        "BEN-ACME-202608-001",
        "AUTH-ACME-001",
        "BEN-...01",
        "AUTH...01",
        "Expected subsidy",
      );

      const fromAuditList = auditController
        .listAuditLogs(restrictedIdentity, "req-r31-al")
        .data.items.find((entry) => entry.resourceId === issueId);
      assertRestrictedTenantRow(
        fromAuditList,
        "BEN-ACME-202608-001",
        "AUTH-ACME-001",
        "BEN-...01",
        "AUTH...01",
        "Expected subsidy",
      );

      const byIdResult = await auditController.listAuditLogs(
        restrictedIdentity,
        "req-r31-id",
        disputeAuditId,
      );
      assertRestrictedTenantRow(
        byIdResult.data.items.find((entry) => entry.auditId === disputeAuditId),
        "BEN-ACME-202608-001",
        "AUTH-ACME-001",
        "BEN-...01",
        "AUTH...01",
        "Expected subsidy",
      );
    }

    for (const financeCapableIdentity of [financeIdentity, adminIdentity]) {
      const fromTenantAudit = tenantPartnerController
        .listTenantAudit(financeCapableIdentity, TENANT_ACME, "req-r31-fin-ta")
        .data.items.find((entry) => entry.resourceId === issueId);
      assertFinanceTenantRow(
        fromTenantAudit,
        "BEN-ACME-202608-001",
        "AUTH-ACME-001",
        "BEN-...01",
        "AUTH...01",
        "Expected subsidy TWD 1234.56",
      );

      const fromAuditList = auditController
        .listAuditLogs(financeCapableIdentity, "req-r31-fin-al")
        .data.items.find((entry) => entry.resourceId === issueId);
      assertFinanceTenantRow(
        fromAuditList,
        "BEN-ACME-202608-001",
        "AUTH-ACME-001",
        "BEN-...01",
        "AUTH...01",
        "Expected subsidy TWD 1234.56",
      );

      const byIdResult = await auditController.listAuditLogs(
        financeCapableIdentity,
        "req-r31-fin-id",
        disputeAuditId,
      );
      assertFinanceTenantRow(
        byIdResult.data.items.find((entry) => entry.auditId === disputeAuditId),
        "BEN-ACME-202608-001",
        "AUTH-ACME-001",
        "BEN-...01",
        "AUTH...01",
        "Expected subsidy TWD 1234.56",
      );
    }

    // Internal callers (platform_admin, ops_user, system) preserve full unmasked refs & summary even after tenant reads.
    for (const internalId of [platformIdentity, opsIdentity, undefined]) {
      const fromAuditList = auditController
        .listAuditLogs(internalId ?? null, "req-r31-int-al")
        .data.items.find((entry) => entry.resourceId === issueId);
      assertInternalRow(
        fromAuditList,
        "BEN-ACME-202608-001",
        "AUTH-ACME-001",
        "Expected subsidy TWD 1234.56",
      );

      const byIdResult = await auditController.listAuditLogs(
        internalId ?? null,
        "req-r31-int-id",
        disputeAuditId,
      );
      assertInternalRow(
        byIdResult.data.items.find((entry) => entry.auditId === disputeAuditId),
        "BEN-ACME-202608-001",
        "AUTH-ACME-001",
        "Expected subsidy TWD 1234.56",
      );
    }

    const fromPlatformTenantAudit = tenantPartnerController
      .listTenantAudit(platformIdentity, TENANT_ACME, "req-r31-plat-ta")
      .data.items.find((entry) => entry.resourceId === issueId);
    assertInternalRow(
      fromPlatformTenantAudit,
      "BEN-ACME-202608-001",
      "AUTH-ACME-001",
      "Expected subsidy TWD 1234.56",
    );

    // Cross-tenant isolation across both tenant/audit and audit endpoints.
    for (const otherTenant of [contosoViewer, contosoFinance]) {
      expect(() =>
        tenantPartnerController.listTenantAudit(
          otherTenant,
          TENANT_ACME,
          "req-r31-xtenant-header",
        ),
      ).toThrowError(ApiRequestError);

      try {
        tenantPartnerController.listTenantAudit(
          otherTenant,
          TENANT_ACME,
          "req-r31-xtenant-status",
        );
      } catch (err) {
        expect((err as ApiRequestError).getStatus()).toBe(403);
      }

      const contosoTenantItems = tenantPartnerController.listTenantAudit(
        otherTenant,
        TENANT_CONTOSO,
        "req-r31-contoso-ta",
      ).data.items;
      expect(
        contosoTenantItems.some(
          (entry) =>
            entry.tenantId === TENANT_ACME || entry.resourceId === issueId,
        ),
      ).toBe(false);

      const contosoAuditItems = auditController.listAuditLogs(
        otherTenant,
        "req-r31-contoso-al",
      ).data.items;
      expect(
        contosoAuditItems.some(
          (entry) =>
            entry.tenantId === TENANT_ACME || entry.resourceId === issueId,
        ),
      ).toBe(false);

      const contosoById = await auditController.listAuditLogs(
        otherTenant,
        "req-r31-contoso-id",
        disputeAuditId,
      );
      expect(contosoById.data.items).toEqual([]);
    }

    // 2. Historical persisted audit records (both startup loadRecent & cold readAuditLogById/findById)
    const historicalAuditId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const historicalRecord: AuditLogRecord = {
      auditId: historicalAuditId,
      actorId: financeIdentity.actorId,
      actorType: "tenant_admin",
      tenantId: TENANT_ACME,
      moduleName: "billing-settlement",
      actionName: "report_tenant_settlement_statement_dispute",
      resourceType: "reconciliation_issue",
      resourceId: "recon-hist-001",
      oldValuesSummary: {
        benefitReference: "BEN-HIST-OLD-777",
        issuerAuthorizationRef: "AUTH-HIST-OLD-777",
        summary: "Prior historical note TWD 7777.00",
      },
      newValuesSummary: {
        statementId: "settlement-statement-tenant-acme-001-2026-07",
        period: "2026-07",
        tripId: "trip-acme-hist-001",
        issueType: "partner_sponsor_mismatch",
        channelKey: "partner_airport",
        status: "open",
        benefitReference: "BEN-HIST-202607-999",
        issuerAuthorizationRef: "AUTH-HIST-999",
        summary: "Historical subsidy variance TWD 8888.00",
      },
      requestId: "req-hist-seed-001",
      createdAt: "2026-07-31T23:59:59.000Z",
    };

    // Path A: loaded from repository at startup (onModuleInit)
    const warmHistoryRepo = {
      isEnabled: () => true,
      loadRecent: vi.fn(async () => [structuredClone(historicalRecord)]),
      loadEvidenceGovernanceTrail: vi.fn(async () => []),
      append: vi.fn(async () => {}),
      findById: vi.fn(async () => null),
      reportPersistenceFailure: vi.fn(),
    } as unknown as AuditLogRepository;
    const warmHistoryAudit = new AuditNotificationService(warmHistoryRepo);
    await warmHistoryAudit.onModuleInit();
    const warmHarnesses = createAuditReadHarness(warmHistoryAudit);

    const warmViewerRow = warmHarnesses.tenantPartnerController
      .listTenantAudit(viewerIdentity, TENANT_ACME, "req-r31-hist-warm-v")
      .data.items.find((entry) => entry.auditId === historicalAuditId);
    assertRestrictedTenantRow(
      warmViewerRow,
      "BEN-HIST-202607-999",
      "AUTH-HIST-999",
      "BEN-...99",
      "AUTH...99",
      "Historical subsidy variance",
    );
    const warmViewerOld = warmViewerRow!.oldValuesSummary as Record<
      string,
      unknown
    >;
    expect(warmViewerOld.benefitReference).toBe("BEN-...77");
    expect(warmViewerOld.issuerAuthorizationRef).toBe("AUTH...77");
    expect("summary" in warmViewerOld).toBe(false);
    expect(JSON.stringify(warmViewerRow)).not.toContain("7777.00");

    const warmFinanceRow = warmHarnesses.tenantPartnerController
      .listTenantAudit(financeIdentity, TENANT_ACME, "req-r31-hist-warm-f")
      .data.items.find((entry) => entry.auditId === historicalAuditId);
    assertFinanceTenantRow(
      warmFinanceRow,
      "BEN-HIST-202607-999",
      "AUTH-HIST-999",
      "BEN-...99",
      "AUTH...99",
      "Historical subsidy variance TWD 8888.00",
    );
    expect(
      (warmFinanceRow!.oldValuesSummary as Record<string, unknown>)
        .benefitReference,
    ).toBe("BEN-...77");

    const warmPlatformRow = warmHarnesses.auditController
      .listAuditLogs(platformIdentity, "req-r31-hist-warm-p")
      .data.items.find((entry) => entry.auditId === historicalAuditId);
    assertInternalRow(
      warmPlatformRow,
      "BEN-HIST-202607-999",
      "AUTH-HIST-999",
      "Historical subsidy variance TWD 8888.00",
    );

    // Path B: cold deep-link read via readAuditLogById / findById
    const coldHistoryRepo = {
      isEnabled: () => true,
      loadRecent: vi.fn(async () => []),
      loadEvidenceGovernanceTrail: vi.fn(async () => []),
      append: vi.fn(async () => {}),
      findById: vi.fn(async (id: string) =>
        id === historicalAuditId ? structuredClone(historicalRecord) : null,
      ),
      reportPersistenceFailure: vi.fn(),
    } as unknown as AuditLogRepository;
    const coldHistoryAudit = new AuditNotificationService(coldHistoryRepo);
    const coldHarnesses = createAuditReadHarness(coldHistoryAudit);

    const coldViewerRow = (
      await coldHarnesses.auditController.listAuditLogs(
        viewerIdentity,
        "req-r31-hist-cold-v",
        historicalAuditId,
      )
    ).data.items.find((entry) => entry.auditId === historicalAuditId);
    assertRestrictedTenantRow(
      coldViewerRow,
      "BEN-HIST-202607-999",
      "AUTH-HIST-999",
      "BEN-...99",
      "AUTH...99",
      "Historical subsidy variance",
    );

    const coldFinanceRow = (
      await coldHarnesses.auditController.listAuditLogs(
        financeIdentity,
        "req-r31-hist-cold-f",
        historicalAuditId,
      )
    ).data.items.find((entry) => entry.auditId === historicalAuditId);
    assertFinanceTenantRow(
      coldFinanceRow,
      "BEN-HIST-202607-999",
      "AUTH-HIST-999",
      "BEN-...99",
      "AUTH...99",
      "Historical subsidy variance TWD 8888.00",
    );

    const coldInternalRow = (
      await coldHarnesses.auditController.listAuditLogs(
        opsIdentity,
        "req-r31-hist-cold-ops",
        historicalAuditId,
      )
    ).data.items.find((entry) => entry.auditId === historicalAuditId);
    assertInternalRow(
      coldInternalRow,
      "BEN-HIST-202607-999",
      "AUTH-HIST-999",
      "Historical subsidy variance TWD 8888.00",
    );

    const coldCrossTenant = await coldHarnesses.auditController.listAuditLogs(
      contosoFinance,
      "req-r31-hist-cold-xtenant",
      historicalAuditId,
    );
    expect(coldCrossTenant.data.items).toEqual([]);
  });

  it("R4.2: excludes financial dispute free-text reason from tenant notification feed while preserving trip/issue correlation, single ops_notice, and internal/authorized readback", async () => {
    const { audit, service, controller } = createHarness();
    const financeIdentity = buildTenantIdentity(
      TENANT_ACME,
      "tenant_finance_admin",
    );
    const viewerIdentity = buildTenantIdentity(TENANT_ACME, "tenant_viewer");
    const opsAdminIdentity = buildTenantIdentity(
      TENANT_ACME,
      "tenant_ops_admin",
    );
    const contosoViewer = buildTenantIdentity(TENANT_CONTOSO, "tenant_viewer");
    const platformIdentity = buildInternalAuditIdentity("platform_admin");

    await seedCardBenefitTrip(service, {
      tenantId: TENANT_ACME,
      orderId: "trip-acme-0810",
      completedAt: "2026-08-10T05:30:00Z",
      benefitReference: "BEN-ACME-202608-001",
      issuerAuthorizationRef: "AUTH-ACME-001",
    });

    const disputeReason = "Expected subsidy TWD 1234.56";
    const disputeDetail = "Internal finance delta note 987.65";
    const disputeResponse =
      await controller.reportTenantSettlementStatementDispute(
        "2026-08",
        {
          tripId: "trip-acme-0810",
          reason: disputeReason,
          detail: disputeDetail,
        },
        TENANT_ACME,
        "idem-r42-001",
        "req-r42-001",
        financeIdentity,
      );
    const issueId = disputeResponse.data.issueId;
    const statementId = disputeResponse.data.statementId;

    const { tenantPartnerController, auditController } = createAuditReadHarness(
      audit,
      service,
    );

    const allOpsNotices = audit
      .listNotifications()
      .filter(
        (item) =>
          item.channel === "ops_notice" &&
          item.message.includes("trip-acme-0810"),
      );
    expect(allOpsNotices).toHaveLength(1);

    for (const [label, identity] of [
      ["viewer", viewerIdentity],
      ["ops_admin", opsAdminIdentity],
      ["finance_admin", financeIdentity],
    ] as const) {
      const feedItems = tenantPartnerController
        .listTenantNotificationFeed(TENANT_ACME, `req-r42-${label}`, identity)
        .data.items.filter((item) => item.message.includes("trip-acme-0810"));
      expect(feedItems).toHaveLength(1);
      const notice = feedItems[0]!;
      expect(notice.tenantId).toBe(TENANT_ACME);
      expect(notice.channel).toBe("ops_notice");
      expect(notice.message).toContain("trip-acme-0810");
      expect(notice.message).toContain(issueId);
      expect(notice.message).toContain(statementId);
      expect(notice.message).toContain("2026-08");
      const serialized = JSON.stringify({
        title: notice.title,
        message: notice.message,
      });
      expect(serialized).not.toContain("Expected subsidy");
      expect(serialized).not.toContain("1234.56");
      expect(serialized).not.toContain("987.65");
      expect(serialized).not.toContain("BEN-ACME-202608-001");
      expect(serialized).not.toContain("AUTH-ACME-001");
    }

    const contosoFeedItems = tenantPartnerController.listTenantNotificationFeed(
      TENANT_CONTOSO,
      "req-r42-contoso",
      contosoViewer,
    ).data.items;
    expect(
      contosoFeedItems.filter(
        (item) =>
          item.message.includes("trip-acme-0810") ||
          item.message.includes(issueId),
      ),
    ).toEqual([]);

    // Authorized finance statement readback & internal records preserve full reason and refs.
    const viewerStatement = await controller.getTenantSettlementStatement(
      "2026-08",
      TENANT_ACME,
      "req-r42-stmt-v",
      viewerIdentity,
    );
    expect(viewerStatement.data.lines[0]!.disputeSummary).toBeNull();

    const financeStatement = await controller.getTenantSettlementStatement(
      "2026-08",
      TENANT_ACME,
      "req-r42-stmt-f",
      financeIdentity,
    );
    expect(financeStatement.data.lines[0]!.disputeSummary).toBe(disputeReason);

    const internalIssue = service
      .listReconciliationIssues()
      .find((entry) => entry.issueId === issueId);
    expect(internalIssue).toBeDefined();
    expect(internalIssue!.summary).toBe(disputeReason);
    expect(internalIssue!.sponsorReference).toBe("BEN-ACME-202608-001");
    expect(internalIssue!.comments[0]?.message).toContain(disputeReason);
    expect(internalIssue!.comments[0]?.message).toContain(disputeDetail);

    const internalAuditRow = auditController
      .listAuditLogs(platformIdentity, "req-r42-plat-audit")
      .data.items.find((entry) => entry.resourceId === issueId);
    expect(internalAuditRow?.newValuesSummary).toMatchObject({
      summary: disputeReason,
      benefitReference: "BEN-ACME-202608-001",
      issuerAuthorizationRef: "AUTH-ACME-001",
    });

    const financeAuditRow = tenantPartnerController
      .listTenantAudit(financeIdentity, TENANT_ACME, "req-r42-fin-audit")
      .data.items.find((entry) => entry.resourceId === issueId);
    expect(financeAuditRow?.newValuesSummary).toMatchObject({
      summary: disputeReason,
      benefitReference: "BEN-...01",
      issuerAuthorizationRef: "AUTH...01",
    });
  });
});
