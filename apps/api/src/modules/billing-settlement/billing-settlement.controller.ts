import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Optional,
  Param,
  Post,
  Query,
  Res,
  StreamableFile,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";

import type {
  AddReconciliationIssueCommentCommand,
  ApproveReimbursementBatchCommand,
  AssignReconciliationIssueCommand,
  CreateReconciliationIssueCommand,
  DriverStatementRecord,
  GenerateDriverStatementCommand,
  GenerateTenantInvoiceCommand,
  MarkReimbursementBatchReconciledCommand,
  MarkReimbursementPaidCommand,
  MarkReimbursementPaidWithProofCommand,
  RequestRemittanceProofReadbackCommand,
  ResolveReconciliationIssueCommand,
  ReopenReconciliationIssueCommand,
  TenantOrderListQuery,
  TenantPayableLineItem,
  PublishDriverFeePlanCommand,
  TenantPayableSummary,
  UpdateTenantBillingProfileCommand,
  UploadRemittanceProofCommand,
} from "@drts/contracts";

import {
  ApiRequestError,
  toApiListData,
  toApiSuccessEnvelope,
} from "../../common/api-envelope";
import {
  assertTenantVisibility,
  filterToTenantVisibility,
  resolveTenantVisibility,
} from "../../common/tenant-scope";
import {
  CurrentIdentity,
  RequireRealms,
  RequireScopes,
  isDriverIdentityMatching,
  normalizeDriverId,
  type BootstrapRequestIdentity,
} from "../../common/auth";
import {
  IdempotencyRepository,
  IdempotencyService,
} from "../../common/idempotency";
import { READ_HEAVY_RATE_LIMIT } from "../../common/throttling/rate-limit.constants";
import { authorizeInvoiceTenant } from "./invoice-mail.service";
import {
  BillingSettlementService,
  normalizeReimbursementApprovalReason,
  normalizeReportSettlementStatementDisputeInput,
} from "./billing-settlement.service";
import type {
  ReportSettlementStatementDisputeCommand,
  SettlementStatementRecord,
} from "./settlement-statement.types";

function canReadSettlementDisputeSummary(
  identity: BootstrapRequestIdentity | null | undefined,
): boolean {
  return Boolean(identity?.scopes.includes("tenant:billing:write"));
}

function redactSettlementStatementForIdentity(
  statement: SettlementStatementRecord,
  identity: BootstrapRequestIdentity | null | undefined,
): SettlementStatementRecord {
  if (canReadSettlementDisputeSummary(identity)) {
    return statement;
  }
  return {
    ...statement,
    lines: statement.lines.map((line) => ({
      ...line,
      disputeSummary: null,
    })),
  };
}

@Controller()
export class BillingSettlementController {
  constructor(
    private readonly billingSettlementService: BillingSettlementService,
    @Optional()
    private readonly idempotencyService: IdempotencyService = new IdempotencyService(
      new IdempotencyRepository(),
    ),
  ) {}

  @Get("payment-exceptions/:orderId")
  @RequireRealms("platform", "ops")
  @RequireScopes("billing:read")
  async getMultiTaxiPaymentException(
    @Param("orderId") orderId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.billingSettlementService.getMultiTaxiPaymentException(
        orderId,
        identity,
        requestId,
      ),
      requestId,
    );
  }

  @Post("payment-exceptions/:orderId/actions/:action")
  @RequireRealms("platform")
  @RequireScopes("billing:write")
  async executeMultiTaxiPaymentRecovery(
    @Param("orderId") orderId: string,
    @Param("action") action: string,
    @Body() command: unknown,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.billingSettlementService.executeMultiTaxiPaymentRecovery(
        orderId,
        action,
        command,
        identity,
        {
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(requestId ? { requestId } : {}),
        },
      ),
      requestId,
    );
  }

  private requireTenantId(tenantId?: string) {
    const normalizedTenantId = tenantId?.trim();
    if (!normalizedTenantId) {
      throw new ApiRequestError(
        400,
        "TENANT_ID_REQUIRED",
        "x-tenant-id header is required for tenant billing endpoints.",
      );
    }

    return normalizedTenantId;
  }

  @Get("tenant/billing/profile")
  getTenantBillingProfile(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
  ) {
    return toApiSuccessEnvelope(
      this.billingSettlementService.getTenantBillingProfile(
        authorizeInvoiceTenant(identity, tenantId, "tenant:billing:read"),
      ),
      requestId,
    );
  }

  @Post("tenant/billing/profile")
  async updateTenantBillingProfile(
    @Body() command: UpdateTenantBillingProfileCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
  ) {
    return toApiSuccessEnvelope(
      await this.billingSettlementService.updateTenantBillingProfile(
        authorizeInvoiceTenant(identity, tenantId, "tenant:billing:write"),
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("tenant/invoices/generate")
  async generateTenantInvoice(
    @Body() command: GenerateTenantInvoiceCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
  ) {
    return toApiSuccessEnvelope(
      await this.billingSettlementService.generateTenantInvoice(
        authorizeInvoiceTenant(identity, tenantId, "tenant:billing:write"),
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Get("tenant/payables/summary")
  async getTenantPayablesSummary(
    @Query("periodMonth") periodMonth?: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const summary: TenantPayableSummary =
      await this.billingSettlementService.getTenantPayableSummary(
        this.requireTenantId(tenantId),
        periodMonth,
      );
    return toApiSuccessEnvelope(summary, requestId);
  }

  @Get("tenant/payables/line-items")
  async listTenantPayableLineItems(
    @Query() query: TenantOrderListQuery & { periodMonth?: string },
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items: TenantPayableLineItem[] =
      await this.billingSettlementService.listTenantPayableLineItems(
        this.requireTenantId(tenantId),
        query,
      );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("tenant/statements")
  async listTenantStatements(
    @Query("periodMonth") periodMonth?: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items: DriverStatementRecord[] =
      await this.billingSettlementService.listTenantStatements(
        this.requireTenantId(tenantId),
        periodMonth,
      );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  // Card-benefit (CCAT) settlement statements — issuer-tenant scoped,
  // per-trip reconciliation in the issuer_pays_drts direction. Distinct
  // from the generic tenant `/invoices` surface.
  @Get("tenant/settlement-statements")
  async listTenantSettlementStatements(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
  ) {
    const authorizedTenantId = authorizeInvoiceTenant(
      identity,
      tenantId,
      "tenant:billing:read",
    );
    const items = (
      await this.billingSettlementService.listTenantSettlementStatements(
        authorizedTenantId,
      )
    ).map((statement) =>
      redactSettlementStatementForIdentity(statement, identity),
    );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("tenant/settlement-statements/:period/artifact")
  @RequireRealms("tenant")
  @RequireScopes("tenant:billing:write")
  async downloadTenantSettlementStatementArtifact(
    @Param("period") period: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
    @Res({ passthrough: true })
    res?: { setHeader(name: string, value: string): void },
  ) {
    const authorizedTenantId = authorizeInvoiceTenant(
      identity,
      tenantId,
      "tenant:billing:write",
    );
    const artifact =
      await this.billingSettlementService.downloadTenantSettlementStatementArtifact(
        authorizedTenantId,
        period,
        identity ?? null,
        requestId,
      );

    res?.setHeader("Cache-Control", "private, no-store");
    res?.setHeader("X-Content-Type-Options", "nosniff");
    res?.setHeader("X-DRTS-Artifact-Id", artifact.artifactId);
    res?.setHeader("X-DRTS-Artifact-Sha256", artifact.sha256);
    res?.setHeader(
      "X-DRTS-Statement-Manifest-Hash",
      artifact.statementManifestHash,
    );
    res?.setHeader("X-DRTS-Signature-Key-Id", artifact.signature.keyId);
    res?.setHeader(
      "X-DRTS-Signature-Version",
      String(artifact.signature.signatureVersion),
    );
    res?.setHeader("X-DRTS-Signature", artifact.signature.signature);
    res?.setHeader("X-DRTS-Signed-At", artifact.signature.signedAt);
    res?.setHeader("X-DRTS-Expires-At", artifact.signature.expiresAt);
    res?.setHeader("X-DRTS-Download-Url", artifact.signature.downloadUrl);

    return new StreamableFile(artifact.bytes, {
      type: artifact.contentType,
      length: artifact.bytes.length,
      disposition: `attachment; filename="${artifact.filename}"`,
    });
  }

  @Post("tenant/settlement-statements/:period/disputes")
  @HttpCode(HttpStatus.CREATED)
  @RequireRealms("tenant")
  @RequireScopes("tenant:billing:write")
  async reportTenantSettlementStatementDispute(
    @Param("period") period: string,
    @Body() command: ReportSettlementStatementDisputeCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
  ) {
    const authorizedTenantId = authorizeInvoiceTenant(
      identity,
      tenantId,
      "tenant:billing:write",
    );
    const normalized = normalizeReportSettlementStatementDisputeInput(
      period,
      command,
    );
    const scope = `billing:settlement_statement:${authorizedTenantId}:${normalized.period}:dispute:${normalized.tripId}`;
    const result = await this.idempotencyService.execute({
      scope,
      idempotencyKey,
      required: false,
      payload: {
        tenantId: authorizedTenantId,
        period: normalized.period,
        tripId: normalized.tripId,
        reason: normalized.reason,
        detail: normalized.detail,
      },
      execute: async () => {
        const data =
          await this.billingSettlementService.reportTenantSettlementStatementDispute(
            authorizedTenantId,
            normalized.period,
            {
              tripId: normalized.tripId,
              reason: normalized.reason,
              detail: normalized.detail,
            },
            identity ?? null,
            requestId,
          );
        return { data, statusCode: HttpStatus.CREATED };
      },
    });
    return toApiSuccessEnvelope(result.data, requestId);
  }

  @Get("tenant/settlement-statements/:period")
  async getTenantSettlementStatement(
    @Param("period") period: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
  ) {
    const authorizedTenantId = authorizeInvoiceTenant(
      identity,
      tenantId,
      "tenant:billing:read",
    );
    const statement =
      await this.billingSettlementService.getTenantSettlementStatement(
        authorizedTenantId,
        period,
      );
    return toApiSuccessEnvelope(
      redactSettlementStatementForIdentity(statement, identity),
      requestId,
    );
  }

  @Get("tenant/invoices")
  async listTenantInvoices(
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
  ) {
    const data = await this.billingSettlementService.listTenantInvoicesFresh(
      authorizeInvoiceTenant(identity, tenantId, "tenant:billing:read"),
    );
    return toApiSuccessEnvelope(data, requestId);
  }

  @Get("tenant/invoices/:invoiceId")
  async getTenantInvoice(
    @Param("invoiceId") invoiceId: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
  ) {
    return toApiSuccessEnvelope(
      await this.billingSettlementService.getTenantInvoiceFresh(
        authorizeInvoiceTenant(identity, tenantId, "tenant:billing:read"),
        invoiceId,
      ),
      requestId,
    );
  }

  @Get("settlement/invoices")
  @RequireRealms("system", "platform", "tenant", "ops", "partner")
  @RequireScopes("billing:read")
  async listPlatformInvoices(
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    // `partner` is an allowed realm here and was never narrowed, so a partner
    // could list every tenant's invoices. Visibility is resolved once and
    // applies to whoever is asking.
    const visibility = resolveTenantVisibility(identity);
    const items = filterToTenantVisibility(
      await this.billingSettlementService.listPlatformInvoicesFresh(visibility),
      visibility,
    );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("settlement/matrix")
  @RequireRealms("system", "platform", "tenant", "ops", "partner")
  @RequireScopes("billing:read")
  listSettlementMatrix(
    @CurrentIdentity() _identity?: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items = this.billingSettlementService.listSettlementMatrix();
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  // Read consumed on every Platform Admin pricing page load; READ_HEAVY
  // (180/min, no block) instead of the global default 60/min + 5-min block.
  @Get("driver-fee-plans")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listDriverFeePlans(@Headers("x-request-id") requestId?: string) {
    // A plan published on another already-warm API instance is only
    // persisted canonically; this instance's in-memory cache never reloads
    // on its own, so the read must refresh from the canonical source first.
    await this.billingSettlementService.refreshDriverFeePlansFromCanonicalSource();
    const items = this.billingSettlementService.listDriverFeePlans();
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Post("driver-fee-plans/publish")
  @RequireRealms("system", "platform", "tenant", "ops")
  @RequireScopes("billing:write")
  async publishDriverFeePlan(
    @Body() command: PublishDriverFeePlanCommand,
    @CurrentIdentity() _identity?: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.billingSettlementService.publishDriverFeePlan(
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("driver-statements/generate")
  @RequireRealms("platform", "ops")
  @RequireScopes("billing:write")
  async generateDriverStatements(
    @Body() command: GenerateDriverStatementCommand,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const scope = `billing:payout:driver:${command.driverId?.trim() || "all"}`;

    const result = await this.idempotencyService.execute({
      scope,
      idempotencyKey,
      required: true,
      payload: command,
      execute: async () => {
        const data =
          await this.billingSettlementService.generateDriverStatements(
            command,
            requestId,
          );
        return {
          data,
          statusCode: 200,
        };
      },
    });

    return toApiSuccessEnvelope(result.data, requestId);
  }

  @Get("driver-statements")
  @RequireRealms("platform", "ops", "driver")
  async listDriverStatements(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Query("period") period?: string,
    @Query("periodMonth") periodMonth?: string,
    @Query("driverId") driverId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    let effectiveDriverId = driverId?.trim() || undefined;
    if (identity?.realm === "driver" || identity?.actorType === "driver_user") {
      const actorDriverId = normalizeDriverId(identity.actorId);
      if (!actorDriverId) {
        throw new ApiRequestError(
          HttpStatus.UNAUTHORIZED,
          "DRIVER_IDENTITY_REQUIRED",
          "Driver identity is required.",
        );
      }
      if (
        effectiveDriverId &&
        !isDriverIdentityMatching(actorDriverId, effectiveDriverId)
      ) {
        throw new ApiRequestError(
          HttpStatus.FORBIDDEN,
          "DRIVER_IDENTITY_MISMATCH",
          "Driver identity may only view its own statements.",
          { actorId: identity.actorId, requestedDriverId: effectiveDriverId },
        );
      }
      effectiveDriverId = actorDriverId;
    }

    const items = await this.billingSettlementService.listDriverStatementsFresh(
      periodMonth ?? period,
      effectiveDriverId,
    );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("driver-statements/:statementId")
  @RequireRealms("platform", "ops", "driver")
  async getDriverStatement(
    @Param("statementId") statementId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Headers("x-request-id") requestId?: string,
  ) {
    let requestingDriverId: string | undefined;
    if (identity?.realm === "driver" || identity?.actorType === "driver_user") {
      const actorDriverId = normalizeDriverId(identity.actorId);
      if (!actorDriverId) {
        throw new ApiRequestError(
          HttpStatus.UNAUTHORIZED,
          "DRIVER_IDENTITY_REQUIRED",
          "Driver identity is required.",
        );
      }
      requestingDriverId = actorDriverId;
    }

    return toApiSuccessEnvelope(
      await this.billingSettlementService.getDriverStatementFresh(
        statementId,
        requestingDriverId,
      ),
      requestId,
    );
  }

  @Get("driver/profile/statements")
  @RequireRealms("driver")
  async listDriverOwnStatements(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Query("period") period?: string,
    @Query("periodMonth") periodMonth?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return await this.listDriverStatements(
      identity,
      period,
      periodMonth,
      undefined,
      requestId,
    );
  }

  @Get("driver/profile/statements/:statementId")
  @RequireRealms("driver")
  async getDriverOwnStatement(
    @Param("statementId") statementId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return await this.getDriverStatement(statementId, identity, requestId);
  }

  @Get("reimbursements")
  async listReimbursementBatches(
    @Query("status") status?: "pending" | "paid",
    @Query("periodMonth") periodMonth?: string,
    @Query("driverId") driverId?: string,
    @Query("statementId") statementId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const filters = {
      ...(status ? { status } : {}),
      ...(periodMonth ? { periodMonth } : {}),
      ...(driverId ? { driverId } : {}),
      ...(statementId ? { statementId } : {}),
    };
    const items =
      await this.billingSettlementService.listReimbursementBatchesFresh(
        filters,
      );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("settlement/reconciliation-issues")
  @RequireRealms("system", "platform", "tenant", "ops")
  @RequireScopes("billing:read")
  async listReconciliationIssues(
    @Query("status") status?: "open" | "assigned" | "resolved" | "reopened",
    @Query("issueType")
    issueType?: "forwarder_status_mismatch" | "partner_sponsor_mismatch",
    @Query("channelKey") channelKey?: string,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const visibility = resolveTenantVisibility(identity);
    const filters = {
      ...(status ? { status } : {}),
      ...(issueType ? { issueType } : {}),
      ...(channelKey ? { channelKey } : {}),
    };
    const issues =
      typeof this.billingSettlementService.listReconciliationIssuesFresh ===
      "function"
        ? await this.billingSettlementService.listReconciliationIssuesFresh(
            filters,
          )
        : this.billingSettlementService.listReconciliationIssues(filters);
    const items = filterToTenantVisibility(issues, visibility);
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Post("settlement/reconciliation-issues")
  @RequireRealms("system", "platform", "tenant", "ops")
  @RequireScopes("billing:write")
  async createReconciliationIssue(
    @Body() command: CreateReconciliationIssueCommand,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const visibility = resolveTenantVisibility(identity);
    if (visibility.scope === "tenant") {
      if (command.tenantId && command.tenantId !== visibility.tenantId) {
        throw new ApiRequestError(
          403,
          "TENANT_BOUNDARY_VIOLATION",
          "Tenant caller cannot create reconciliation issues for another tenant.",
        );
      }
      command.tenantId = visibility.tenantId;
    }
    return toApiSuccessEnvelope(
      await this.billingSettlementService.createReconciliationIssue(
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("settlement/reconciliation-issues/:issueId/assign")
  @RequireRealms("system", "platform", "tenant", "ops")
  @RequireScopes("billing:write")
  async assignReconciliationIssue(
    @Param("issueId") issueId: string,
    @Body() command: AssignReconciliationIssueCommand,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    // `issue.tenantId && ...` let a tenant act on any issue whose tenant was
    // null -- platform-level records were open to everyone.
    const visibility = resolveTenantVisibility(identity);
    assertTenantVisibility(
      (await this.findReconciliationIssueForVisibility(issueId))?.tenantId,
      visibility,
      { issueId },
    );
    return toApiSuccessEnvelope(
      await this.billingSettlementService.assignReconciliationIssue(
        issueId,
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("settlement/reconciliation-issues/:issueId/comment")
  @RequireRealms("system", "platform", "tenant", "ops")
  @RequireScopes("billing:write")
  async addReconciliationIssueComment(
    @Param("issueId") issueId: string,
    @Body() command: AddReconciliationIssueCommentCommand,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    // `issue.tenantId && ...` let a tenant act on any issue whose tenant was
    // null -- platform-level records were open to everyone.
    const visibility = resolveTenantVisibility(identity);
    assertTenantVisibility(
      (await this.findReconciliationIssueForVisibility(issueId))?.tenantId,
      visibility,
      { issueId },
    );
    return toApiSuccessEnvelope(
      await this.billingSettlementService.addReconciliationIssueComment(
        issueId,
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("settlement/reconciliation-issues/:issueId/resolve")
  @RequireRealms("system", "platform", "tenant", "ops")
  @RequireScopes("billing:write")
  async resolveReconciliationIssue(
    @Param("issueId") issueId: string,
    @Body() command: ResolveReconciliationIssueCommand,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    // `issue.tenantId && ...` let a tenant act on any issue whose tenant was
    // null -- platform-level records were open to everyone.
    const visibility = resolveTenantVisibility(identity);
    assertTenantVisibility(
      (await this.findReconciliationIssueForVisibility(issueId))?.tenantId,
      visibility,
      { issueId },
    );
    return toApiSuccessEnvelope(
      await this.billingSettlementService.resolveReconciliationIssue(
        issueId,
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("settlement/reconciliation-issues/:issueId/reopen")
  @RequireRealms("system", "platform", "tenant", "ops")
  @RequireScopes("billing:write")
  async reopenReconciliationIssue(
    @Param("issueId") issueId: string,
    @Body() command: ReopenReconciliationIssueCommand,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    // `issue.tenantId && ...` let a tenant act on any issue whose tenant was
    // null -- platform-level records were open to everyone.
    const visibility = resolveTenantVisibility(identity);
    assertTenantVisibility(
      (await this.findReconciliationIssueForVisibility(issueId))?.tenantId,
      visibility,
      { issueId },
    );
    return toApiSuccessEnvelope(
      await this.billingSettlementService.reopenReconciliationIssue(
        issueId,
        command,
        requestId,
      ),
      requestId,
    );
  }

  private async findReconciliationIssueForVisibility(issueId: string) {
    if (
      typeof this.billingSettlementService.findReconciliationIssueFresh ===
      "function"
    ) {
      return this.billingSettlementService.findReconciliationIssueFresh(
        issueId,
      );
    }
    return this.billingSettlementService
      .listReconciliationIssues()
      .find((item) => item.issueId === issueId);
  }

  @Post("reimbursements/:batchId/approve")
  async approveReimbursementBatch(
    @Param("batchId") batchId: string,
    @Body() command: ApproveReimbursementBatchCommand,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const scope = `billing:reimbursement_batch:${batchId}:approve`;
    const result = await this.idempotencyService.execute({
      scope,
      idempotencyKey,
      required: true,
      payload: {
        batchId,
        statementId: command.statementId,
        approvalReason: normalizeReimbursementApprovalReason(
          command.approvalReason,
        ),
      },
      execute: async () => {
        const data =
          await this.billingSettlementService.approveReimbursementBatch(
            batchId,
            command,
            requestId,
          );
        return {
          data,
          statusCode: 200,
        };
      },
    });

    return toApiSuccessEnvelope(result.data, requestId);
  }

  @Post("reimbursements/:batchId/pay")
  @HttpCode(HttpStatus.OK)
  @RequireRealms("system", "platform", "ops")
  @RequireScopes("billing:write")
  async markReimbursementPaid(
    @Param("batchId") batchId: string,
    @Body() command: MarkReimbursementPaidCommand,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
  ) {
    const scope = `billing:reimbursement_batch:${batchId}:pay`;
    const result = await this.idempotencyService.execute({
      scope,
      idempotencyKey,
      required: true,
      payload: {
        batchId,
        paidAt: command.paidAt,
        remittanceProofId: command.remittanceProofId,
      },
      execute: async () => {
        const data = await this.billingSettlementService.markReimbursementPaid(
          batchId,
          command,
          requestId,
          idempotencyKey,
          identity ?? null,
        );
        return {
          data,
          statusCode: 200,
        };
      },
    });

    return toApiSuccessEnvelope(result.data, requestId);
  }

  @Get("reimbursements/:batchId")
  async getReimbursementBatch(
    @Param("batchId") batchId: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.billingSettlementService.getReimbursementBatchFresh(batchId),
      requestId,
    );
  }

  /** C080 signed batch artifact export; not a remittance-proof readback or bank transfer. */
  @Post("reimbursements/:batchId/export")
  @HttpCode(HttpStatus.OK)
  @RequireRealms("system", "platform", "ops")
  @RequireScopes("billing:write")
  async exportReimbursementBatch(
    @Param("batchId") batchId: string,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
  ) {
    const scope = `billing:reimbursement_batch:${batchId}:export`;
    const result = await this.idempotencyService.execute({
      scope,
      idempotencyKey,
      required: true,
      payload: { batchId },
      execute: async () => {
        const data =
          await this.billingSettlementService.exportReimbursementBatch(
            batchId,
            identity ?? null,
            requestId,
          );
        return { data, statusCode: 200 };
      },
    });

    return toApiSuccessEnvelope(result.data, requestId);
  }

  /** C080 explicit manual paid -> reconciled transition (Q-ADM12). */
  @Post("reimbursements/:batchId/reconcile")
  @HttpCode(HttpStatus.OK)
  @RequireRealms("system", "platform", "ops")
  @RequireScopes("billing:write")
  async markReimbursementBatchReconciled(
    @Param("batchId") batchId: string,
    @Body() command: MarkReimbursementBatchReconciledCommand,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
  ) {
    const scope = `billing:reimbursement_batch:${batchId}:reconcile`;
    const result = await this.idempotencyService.execute({
      scope,
      idempotencyKey,
      required: true,
      payload: { batchId, reason: command?.reason },
      execute: async () => {
        const data =
          await this.billingSettlementService.markReimbursementBatchReconciled(
            batchId,
            command,
            identity ?? null,
            requestId,
          );
        return { data, statusCode: 200 };
      },
    });

    return toApiSuccessEnvelope(result.data, requestId);
  }

  // ── Remittance Proof (SR-PROOF-001) ──

  /**
   * Not part of the locked SR-RECOVERY-CONTRACTS-20260911 OpenAPI paths --
   * that contract's `UploadRemittanceProofCommand.stagedContentRef` is
   * deliberately opaque ("into the storage adapter's staged upload; not
   * the raw bytes") and assumes a prior staging call this task's
   * write_scopes never allocated an endpoint for. This route is the
   * missing first phase: it accepts the actual bytes (base64, to avoid a
   * multipart/`multer` dependency nothing else in this codebase uses) and
   * returns the `stagedContentRef` that `POST reimbursements/proofs`
   * expects. See `docs/04-uat/system-remediation-20260906/SR-PROOF-001.md`
   * for why this exists and its boundary.
   */
  @Post("reimbursements/proofs/staged-content")
  @HttpCode(HttpStatus.OK)
  @RequireRealms("driver")
  @RequireScopes("driver:write")
  async stageRemittanceProofContent(
    @Body() body: { contentBase64?: string; contentType?: string },
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const contentType = body?.contentType?.trim();
    if (!contentType) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        "contentType is required.",
      );
    }
    let bytes: Buffer;
    try {
      bytes = Buffer.from(body?.contentBase64 ?? "", "base64");
    } catch {
      bytes = Buffer.alloc(0);
    }
    if (bytes.length === 0) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        "contentBase64 must decode to non-empty bytes.",
      );
    }
    const result = await this.idempotencyService.execute({
      scope: "billing:remittance_proof:staged_content:create",
      idempotencyKey,
      required: true,
      payload: { contentType, contentBase64: body?.contentBase64 ?? "" },
      execute: async () => {
        const data =
          await this.billingSettlementService.stageRemittanceProofContent(
            bytes,
            contentType,
          );
        return {
          data,
          statusCode: 200,
        };
      },
    });
    return toApiSuccessEnvelope(result.data, requestId);
  }

  @Post("reimbursements/proofs")
  @RequireRealms("driver")
  @RequireScopes("driver:write")
  async uploadRemittanceProof(
    @Body() command: UploadRemittanceProofCommand,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const scope = `billing:remittance_proof:${command.batchId}:upload`;
    const result = await this.idempotencyService.execute({
      scope,
      idempotencyKey,
      required: true,
      payload: {
        batchId: command.batchId,
        originalFilename: command.originalFilename,
        stagedContentRef: command.stagedContentRef,
      },
      execute: async () => {
        const uploaded =
          await this.billingSettlementService.uploadRemittanceProof(
            command,
            identity ?? null,
            requestId,
          );
        // Scan actual persisted bytes. Failure keeps the committed upload and
        // pending state, rather than losing its ID or fabricating a clean result.
        const data = await this.billingSettlementService.scanRemittanceProof(
          uploaded.proofId,
          identity ?? null,
          requestId,
          true,
        );
        return { data, statusCode: 200 };
      },
    });
    return toApiSuccessEnvelope(result.data, requestId);
  }

  @Get("reimbursements/:batchId/proof")
  @RequireRealms("system", "platform", "ops")
  @RequireScopes("billing:read")
  async getReimbursementProof(
    @Param("batchId") batchId: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.billingSettlementService.getReimbursementProof(batchId),
      requestId,
    );
  }

  @Get("reimbursements/proofs/:proofId")
  @RequireRealms("system", "platform", "ops")
  @RequireScopes("billing:read")
  async getRemittanceProof(
    @Param("proofId") proofId: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const data =
      await this.billingSettlementService.getRemittanceProof(proofId);
    return toApiSuccessEnvelope(data, requestId);
  }

  @Post("reimbursements/proofs/:proofId/readback")
  @HttpCode(HttpStatus.OK)
  @RequireRealms("system", "platform", "ops")
  @RequireScopes("billing:write")
  async requestRemittanceProofReadback(
    @Param("proofId") proofId: string,
    @Body() command: RequestRemittanceProofReadbackCommand,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const data =
      await this.billingSettlementService.requestRemittanceProofReadback(
        { ...command, proofId },
        identity ?? null,
        requestId,
      );
    return toApiSuccessEnvelope(data, requestId);
  }

  /** Explicit, retryable real-scanner execution; a caller cannot submit a verdict. */
  @Post("reimbursements/proofs/:proofId/scan")
  @HttpCode(HttpStatus.OK)
  @RequireRealms("system", "platform", "ops")
  @RequireScopes("billing:write")
  async scanRemittanceProof(
    @Param("proofId") proofId: string,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.billingSettlementService.scanRemittanceProof(
        proofId,
        identity ?? null,
        requestId,
      ),
      requestId,
    );
  }

  @Post("reimbursements/:batchId/pay-with-proof")
  @HttpCode(HttpStatus.OK)
  @RequireRealms("system", "platform", "ops")
  @RequireScopes("billing:write")
  async markReimbursementPaidWithProof(
    @Param("batchId") batchId: string,
    @Body() command: MarkReimbursementPaidWithProofCommand,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const data =
      await this.billingSettlementService.markReimbursementPaidWithProof(
        batchId,
        { ...command, batchId },
        identity ?? null,
        requestId,
      );
    return toApiSuccessEnvelope(data, requestId);
  }

  // ── Finance-only remittance proof upload (REMITTANCE-FINANCE-PROOF-UPLOAD-FLOW-20261015) ──
  //
  // Parallel to the driver-only staged-content/upload pair above, for a
  // verified system/platform/ops caller with billing:write (the "出納"
  // half of capabilities.json C081's cashier/reviewer role). See
  // `.local/goal-continuation-20261015T0940-internal-frontier-root/REMITTANCE-PROOF-ACTOR-AUTHORITY-20261015.md`
  // §3-5 for why this is a new parallel route rather than widening the
  // driver-only route: `BootstrapAuthGuard.assertScopesAllowed` requires
  // ALL of a route's `@RequireScopes(...)` regardless of realm, so one
  // route cannot demand `driver:write` for a driver caller and
  // `billing:write` for a finance caller. The driver route above, its RBAC
  // and its existing tests are unchanged. `billingSettlementService`'s
  // `uploadRemittanceProof` already denormalises `driverId` from the batch
  // and records `uploadedByActorId` from `identity`, independent of realm;
  // no service-layer change is needed for this caller to be attributed
  // correctly.
  @Post("reimbursements/proofs/finance-staged-content")
  @HttpCode(HttpStatus.OK)
  @RequireRealms("system", "platform", "ops")
  @RequireScopes("billing:write")
  async financeStageRemittanceProofContent(
    @Body() body: { contentBase64?: string; contentType?: string },
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const contentType = body?.contentType?.trim();
    if (!contentType) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        "contentType is required.",
      );
    }
    let bytes: Buffer;
    try {
      bytes = Buffer.from(body?.contentBase64 ?? "", "base64");
    } catch {
      bytes = Buffer.alloc(0);
    }
    if (bytes.length === 0) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        "contentBase64 must decode to non-empty bytes.",
      );
    }
    const result = await this.idempotencyService.execute({
      scope: "billing:remittance_proof:staged_content:finance_create",
      idempotencyKey,
      required: true,
      payload: { contentType, contentBase64: body?.contentBase64 ?? "" },
      execute: async () => {
        const data =
          await this.billingSettlementService.stageRemittanceProofContent(
            bytes,
            contentType,
          );
        return {
          data,
          statusCode: 200,
        };
      },
    });
    return toApiSuccessEnvelope(result.data, requestId);
  }

  @Post("reimbursements/proofs/finance-upload")
  @RequireRealms("system", "platform", "ops")
  @RequireScopes("billing:write")
  async financeUploadRemittanceProof(
    @Body() command: UploadRemittanceProofCommand,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const scope = `billing:remittance_proof:${command.batchId}:finance_upload`;
    const result = await this.idempotencyService.execute({
      scope,
      idempotencyKey,
      required: true,
      payload: {
        batchId: command.batchId,
        originalFilename: command.originalFilename,
        stagedContentRef: command.stagedContentRef,
      },
      execute: async () => {
        const uploaded =
          await this.billingSettlementService.uploadRemittanceProof(
            command,
            identity ?? null,
            requestId,
          );
        // Scan actual persisted bytes, same as the driver path above.
        const data = await this.billingSettlementService.scanRemittanceProof(
          uploaded.proofId,
          identity ?? null,
          requestId,
          true,
        );
        return { data, statusCode: 200 };
      },
    });
    return toApiSuccessEnvelope(result.data, requestId);
  }
}
