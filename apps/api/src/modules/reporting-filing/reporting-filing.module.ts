import { Module, OnModuleInit } from "@nestjs/common";

import type { IdentityContext } from "@drts/contracts";

import { DatabaseModule } from "../../common/db";
import { IdempotencyModule } from "../../common/idempotency";
import { AuditNotificationModule } from "../audit-notification/audit-notification.module";
import { ComplaintModule } from "../complaint/complaint.module";
import { ComplaintService } from "../complaint/complaint.service";
import { IncidentModule } from "../incident/incident.module";
import { IncidentService } from "../incident/incident.service";
import { MaintenanceModule } from "../maintenance/maintenance.module";
import { MaintenanceService } from "../maintenance/maintenance.service";
import { OwnedMobilityModule } from "../owned-mobility/owned-mobility.module";
import { OwnedMobilityService } from "../owned-mobility/owned-mobility.service";
import { RegulatoryRegistryModule } from "../regulatory-registry/regulatory-registry.module";
import { RegulatoryRegistryService } from "../regulatory-registry/regulatory-registry.service";
import { ReportingModule } from "../reporting/reporting.module";
import { ControlledDownloadModule } from "../controlled-download/controlled-download.module";
import { ReportingService } from "../reporting/reporting.service";
import { TenantPartnerModule } from "../tenant-partner/tenant-partner.module";
import { TenantPartnerService } from "../tenant-partner/tenant-partner.service";
import { ReportingFilingController } from "./reporting-filing.controller";
import { ReportingFilingRepository } from "./reporting-filing.repository";
import { ReportingFilingService } from "./reporting-filing.service";

// Readiness reads are a system-level, tenant-scoped listing used only to
// compute the Q-TEN10 integration-governance summary; `realm: "system"`
// bypasses the per-tenant evidence-access rule in assertEvidenceAccess so
// the readiness route never fails with EVIDENCE_ACCESS_FORBIDDEN.
const REPORT_JOBS_READINESS_IDENTITY: IdentityContext = {
  actorType: "system",
  actorId: "tenant-integration-readiness",
  realm: "system",
  authMode: "bootstrap_headers",
  roleFamilies: [],
  roles: ["system_observability"],
  scopes: ["reports:read"],
  tenantId: null,
  partnerId: null,
  partnerProgramId: null,
  partnerEntrySlug: null,
  supportedExecutionModes: [
    "discussion_planning",
    "supervisor_managed_execution",
  ],
};

@Module({
  imports: [
    DatabaseModule,
    ControlledDownloadModule,
    IdempotencyModule,
    AuditNotificationModule,
    ComplaintModule,
    IncidentModule,
    MaintenanceModule,
    OwnedMobilityModule,
    RegulatoryRegistryModule,
    ReportingModule,
    TenantPartnerModule,
  ],
  controllers: [ReportingFilingController],
  providers: [ReportingFilingService, ReportingFilingRepository],
  exports: [ReportingFilingService],
})
export class ReportingFilingModule implements OnModuleInit {
  constructor(
    private readonly reportingFilingService: ReportingFilingService,
    private readonly ownedMobilityService: OwnedMobilityService,
    private readonly reportingService: ReportingService,
    private readonly tenantPartnerService: TenantPartnerService,
    private readonly regulatoryRegistryService: RegulatoryRegistryService,
    private readonly complaintService: ComplaintService,
    private readonly incidentService: IncidentService,
    private readonly maintenanceService: MaintenanceService,
  ) {}

  onModuleInit() {
    this.reportingFilingService.registerOrderFeedProvider(() =>
      this.ownedMobilityService.listOrders(),
    );
    this.reportingFilingService.registerDailyDispatchRecordProvider((filters) =>
      this.reportingService.listDailyDispatchRecords(filters),
    );
    this.reportingFilingService.registerSixMonthOperationsSummaryProvider(
      (filters) =>
        this.reportingService.previewSixMonthOperationsSummary(filters),
    );
    this.reportingFilingService.registerCostCenterDirectoryProvider(
      (tenantId) => this.tenantPartnerService.listCostCenters(tenantId),
    );
    // PRD 9.10.1 rosters read live registry state rather than a captured
    // snapshot, so the report is whatever the fleet is at export time.
    this.reportingFilingService.registerVehicleRegistryFeedProvider(() =>
      this.regulatoryRegistryService.listVehicles(),
    );
    this.reportingFilingService.registerDriverRegistryFeedProvider(() =>
      this.regulatoryRegistryService.listDrivers(),
    );
    this.reportingFilingService.registerVehicleContractFeedProvider(() =>
      this.regulatoryRegistryService.listContracts(),
    );
    this.reportingFilingService.registerInsurancePolicyFeedProvider(() =>
      this.regulatoryRegistryService.listPolicies(),
    );
    this.reportingFilingService.registerComplaintCaseFeedProvider(() =>
      this.complaintService.listComplaintCases(),
    );
    this.reportingFilingService.registerIncidentFeedProvider(() =>
      this.incidentService.listIncidents(),
    );
    this.reportingFilingService.registerMaintenanceFeedProvider(() =>
      this.maintenanceService.listMaintenanceLogs(),
    );
    if (
      typeof this.tenantPartnerService.registerReportJobsProvider ===
      "function"
    ) {
      this.tenantPartnerService.registerReportJobsProvider((tenantId) =>
        this.reportingFilingService.listReportJobs(
          undefined,
          REPORT_JOBS_READINESS_IDENTITY,
          tenantId,
        ),
      );
    }
  }
}
