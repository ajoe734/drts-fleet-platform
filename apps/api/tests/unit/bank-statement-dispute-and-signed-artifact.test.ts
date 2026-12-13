import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { getIamTenantRoleScopes } from "@drts/contracts";

import {
  resolveRouteAuthPolicy,
  type BootstrapRequestIdentity,
} from "../../src/common/auth";
import { verifyControlledDownloadSignature } from "../../src/common/controlled-download";
import {
  DocumentArtifactRebuildRegistry,
  InMemoryDocumentArtifactStore,
} from "../../src/common/document-artifacts";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { BillingSettlementController } from "../../src/modules/billing-settlement/billing-settlement.controller";
import { BillingSettlementService } from "../../src/modules/billing-settlement/billing-settlement.service";
import { ControlledDownloadController } from "../../src/modules/controlled-download/controlled-download.controller";

const TENANT_ACME = "tenant-acme-001";
const TENANT_CONTOSO = "tenant-contoso-001";

function buildTenantIdentity(
  tenantId: string,
  roleCode: "tenant_admin" | "tenant_finance_admin" | "tenant_viewer",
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
      benefitReference: "BEN-ACME-202608-001",
      issuerAuthorizationRef: "AUTH-ACME-001",
      openedBy: financeIdentity.actorId,
    });
    expect(created.data.issueId).toMatch(/^recon-partner_sponsor_mismatch-/);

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
  });
});
