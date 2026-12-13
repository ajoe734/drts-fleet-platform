import { Module, OnModuleInit } from "@nestjs/common";

import { DatabaseModule } from "../../common/db";
import { IdempotencyModule } from "../../common/idempotency";
import { AccidentInvestigationModule } from "../accident-investigation/accident-investigation.module";
import { AuditNotificationModule } from "../audit-notification/audit-notification.module";
import { IdentityModule } from "../identity/identity.module";
import { TenantPartnerModule } from "../tenant-partner/tenant-partner.module";
import { TenantPartnerService } from "../tenant-partner/tenant-partner.service";
import { VehicleEvidenceModule } from "../vehicle-evidence/vehicle-evidence.module";
import { PlatformAdminComplianceController } from "./platform-admin-compliance.controller";
import { PlatformAdminComplianceService } from "./platform-admin-compliance.service";
import { PlatformAdminController } from "./platform-admin.controller";
import { PlatformTenantGovernanceController } from "./tenant-governance.controller";
import { PlatformTenantGovernanceService } from "./tenant-governance.service";
import { TenantsController } from "./tenants.controller";
import { TenantsService } from "./tenants.service";
import { PlatformAdminRepository } from "./platform-admin.repository";
import { PlatformAdminService } from "./platform-admin.service";
import { PlatformNoticesController } from "./platform-notices.controller";

@Module({
  imports: [
    DatabaseModule,
    IdempotencyModule,
    AuditNotificationModule,
    IdentityModule,
    TenantPartnerModule,
    AccidentInvestigationModule,
    VehicleEvidenceModule,
  ],
  controllers: [
    PlatformAdminController,
    PlatformNoticesController,
    PlatformAdminComplianceController,
    TenantsController,
    PlatformTenantGovernanceController,
  ],
  providers: [
    PlatformAdminRepository,
    PlatformAdminService,
    PlatformAdminComplianceService,
    TenantsService,
    PlatformTenantGovernanceService,
  ],
  exports: [
    PlatformAdminService,
    PlatformAdminComplianceService,
    TenantsService,
    PlatformTenantGovernanceService,
  ],
})
export class PlatformAdminModule implements OnModuleInit {
  constructor(
    private readonly tenantsService: TenantsService,
    private readonly tenantPartnerService: TenantPartnerService,
  ) {}

  onModuleInit() {
    this.tenantPartnerService.registerTenantModulesProvider(
      (tenantId) =>
        this.tenantsService.list().find((tenant) => tenant.id === tenantId)
          ?.enabledModules ?? [],
    );
  }
}
