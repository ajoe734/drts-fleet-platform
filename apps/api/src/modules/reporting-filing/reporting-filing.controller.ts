import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  Optional,
  Param,
  Post,
  Query,
  StreamableFile,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";

import type {
  ApiListData,
  ApiSuccessEnvelope,
  CreateReportJobCommand,
  GenerateFilingPackageCommand,
} from "@drts/contracts";

import {
  ApiRequestError,
  toApiListData,
  toApiSuccessEnvelope,
} from "../../common/api-envelope";
import { CurrentIdentity, RequireRealms } from "../../common/auth";
import type { BootstrapRequestIdentity } from "../../common/auth";
import {
  IdempotencyRepository,
  IdempotencyService,
} from "../../common/idempotency";
import { REPORT_JOBS_RATE_LIMIT } from "../../common/throttling/rate-limit.constants";
import { ReportingFilingService } from "./reporting-filing.service";

type ListedReportJob = Awaited<
  ReturnType<ReportingFilingService["listReportJobsForRead"]>
>[number];
type ReportJobList = ApiSuccessEnvelope<ApiListData<ListedReportJob>>;
type DashboardReportList = ApiSuccessEnvelope<
  ApiListData<Pick<ListedReportJob, "status">>
>;

@Controller()
export class ReportingFilingController {
  constructor(
    private readonly reportingFilingService: ReportingFilingService,
    @Optional()
    private readonly idempotencyService: IdempotencyService = new IdempotencyService(
      new IdempotencyRepository(),
    ),
  ) {}

  private requireTenantId(tenantId?: string) {
    const normalizedTenantId = tenantId?.trim();
    if (!normalizedTenantId) {
      throw new ApiRequestError(
        400,
        "TENANT_ID_REQUIRED",
        "x-tenant-id header is required for tenant reporting endpoints.",
      );
    }
    return normalizedTenantId;
  }

  @Get("ops/revenue/export/descriptor")
  @RequireRealms("ops")
  @Header("Cache-Control", "private, no-store")
  getOpsRevenueExportDescriptor(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      this.reportingFilingService.getOpsRevenueExportDescriptor(identity),
      requestId,
    );
  }

  @Get("ops/revenue/export")
  @RequireRealms("ops")
  @Throttle(REPORT_JOBS_RATE_LIMIT)
  @Header("Cache-Control", "private, no-store")
  async downloadOpsRevenueExport(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Query() query: Record<string, unknown>,
    @Headers("x-request-id") requestId?: string,
  ) {
    const artifact = await this.reportingFilingService.downloadOpsRevenueExport(
      identity,
      query,
      requestId,
    );
    return new StreamableFile(artifact.buffer, {
      type: artifact.contentType,
      disposition: `attachment; filename="${artifact.fileName}"`,
    });
  }

  @Post("reports/jobs")
  @Throttle(REPORT_JOBS_RATE_LIMIT)
  @RequireRealms("platform", "ops")
  async createReportJob(
    @Body() command: CreateReportJobCommand,
    @CurrentIdentity() _identity: BootstrapRequestIdentity | null,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const scope = "reporting:job_create";
    const result = await this.idempotencyService.execute({
      scope,
      idempotencyKey,
      required: true,
      payload: command,
      execute: async () => {
        const data = await this.reportingFilingService.createReportJobDurably(
          command,
          requestId,
        );
        return {
          data,
          statusCode: 201,
        };
      },
    });

    return toApiSuccessEnvelope(result.data, requestId);
  }

  @Post("tenant/reports/jobs")
  @RequireRealms("tenant", "platform", "ops")
  async createTenantReportJob(
    @Body() command: CreateReportJobCommand,
    @CurrentIdentity() _identity: BootstrapRequestIdentity | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const normalizedTenantId = this.requireTenantId(tenantId);
    const scope = `tenant:${normalizedTenantId}:reporting:job_create`;
    const result = await this.idempotencyService.execute({
      scope,
      idempotencyKey,
      tenantId: normalizedTenantId,
      required: true,
      payload: { ...command, tenantId: normalizedTenantId },
      execute: async () => {
        const data = await this.reportingFilingService.createReportJobDurably(
          command,
          requestId,
          normalizedTenantId,
        );
        return {
          data,
          statusCode: 201,
        };
      },
    });

    return toApiSuccessEnvelope(result.data, requestId);
  }

  listReportJobs(
    identity: BootstrapRequestIdentity | null,
    requestId?: string,
    view?: undefined,
  ): Promise<ReportJobList>;
  listReportJobs(
    identity: BootstrapRequestIdentity | null,
    requestId: string | undefined,
    view: "dashboard",
  ): Promise<DashboardReportList>;
  listReportJobs(
    identity: BootstrapRequestIdentity | null,
    requestId?: string,
    view?: string,
  ): Promise<ReportJobList | DashboardReportList>;
  @Get("reports/jobs")
  @RequireRealms("platform", "ops")
  async listReportJobs(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
    @Query("view") view?: string,
  ) {
    const items = await this.reportingFilingService.listReportJobsForRead(
      requestId,
      identity,
    );
    // Access policy, export exclusions and the list audit all apply before
    // projection. Do not send report rows or artifacts to the dashboard.
    if (view === "dashboard") {
      return toApiSuccessEnvelope(
        toApiListData(items.map(({ status }) => ({ status }))),
        requestId,
      );
    }
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("tenant/reports/jobs")
  @RequireRealms("tenant", "platform", "ops")
  async listTenantReportJobs(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items = await this.reportingFilingService.listReportJobsForRead(
      requestId,
      identity,
      this.requireTenantId(tenantId),
    );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("reports/:jobId")
  @RequireRealms("platform", "ops")
  async getReportJob(
    @Param("jobId") jobId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.reportingFilingService.getReportJobForRead(
        jobId,
        requestId,
        identity,
      ),
      requestId,
    );
  }

  // The file itself. `GET reports/:jobId` describes the artifact; this one is
  // the artifact. Until now the description carried a `downloadUrl` and there
  // was nothing at the other end of it.
  @Get("reports/:jobId/artifact")
  @RequireRealms("platform", "ops")
  async downloadReportArtifact(
    @Param("jobId") jobId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const artifact =
      await this.reportingFilingService.renderReportArtifactForRead(
        jobId,
        requestId,
        identity,
      );
    return new StreamableFile(artifact.buffer, {
      type: artifact.contentType,
      disposition: `attachment; filename="${artifact.fileName}"`,
    });
  }

  @Get("tenant/reports/:jobId/artifact")
  @RequireRealms("tenant", "platform", "ops")
  async downloadTenantReportArtifact(
    @Param("jobId") jobId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const normalizedTenantId = this.requireTenantId(tenantId);
    const artifact =
      await this.reportingFilingService.renderReportArtifactForRead(
        jobId,
        requestId,
        identity,
        normalizedTenantId,
      );
    return new StreamableFile(artifact.buffer, {
      type: artifact.contentType,
      disposition: `attachment; filename="${artifact.fileName}"`,
    });
  }

  @Get("tenant/reports/:jobId")
  @RequireRealms("tenant", "platform", "ops")
  async getTenantReportJob(
    @Param("jobId") jobId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.reportingFilingService.getReportJobForRead(
        jobId,
        requestId,
        identity,
        this.requireTenantId(tenantId),
      ),
      requestId,
    );
  }

  @Post("filing-packages/generate")
  @RequireRealms("platform", "ops")
  async generateFilingPackage(
    @Body() command: GenerateFilingPackageCommand,
    @CurrentIdentity() _identity: BootstrapRequestIdentity | null,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const scope = "reporting:filing";

    const result = await this.idempotencyService.execute({
      scope,
      idempotencyKey,
      required: true,
      payload: command,
      execute: async () => {
        const data = this.reportingFilingService.generateFilingPackage(
          command,
          requestId,
        );
        return {
          data,
          statusCode: 201,
        };
      },
    });

    return toApiSuccessEnvelope(result.data, requestId);
  }

  @Get("filing-packages")
  @RequireRealms("platform", "ops")
  listFilingPackages(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const items = this.reportingFilingService.listFilingPackages(
      requestId,
      identity,
    );
    return toApiSuccessEnvelope(toApiListData(items), requestId);
  }

  @Get("filing-packages/:packageId")
  @RequireRealms("platform", "ops")
  getFilingPackage(
    @Param("packageId") packageId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      this.reportingFilingService.getFilingPackage(
        packageId,
        requestId,
        identity,
      ),
      requestId,
    );
  }
}
