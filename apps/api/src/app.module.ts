import {
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from "@nestjs/common";
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from "@nestjs/core";
import { EventEmitterModule } from "@nestjs/event-emitter";
import { ThrottlerModule } from "@nestjs/throttler";

import {
  BootstrapAuthGuard,
  FeatureGateGuard,
  InternalKeyMiddleware,
} from "./common/auth";
import { JwtAuthService } from "./common/auth/jwt-auth.service";
import { LlmGatewayModule } from "./common/llm-gateway";
import { SnakeCaseExceptionFilter } from "./common/snake-case.exception-filter";
import { SnakeCaseInterceptor } from "./common/snake-case.interceptor";
import { BootstrapThrottlerGuard } from "./common/throttling/bootstrap-throttler.guard";
import { KeyScopedThrottlerStorage } from "./common/throttling/key-scoped-throttler.storage";
import { GLOBAL_RATE_LIMIT } from "./common/throttling/rate-limit.constants";
import { HealthModule } from "./health/health.module";
import { AgencyAccessModule } from "./modules/agency-access/agency-access.module";
import { AuditNotificationModule } from "./modules/audit-notification/audit-notification.module";
import { AssistantModule } from "./modules/assistant/assistant.module";
import { BillingSettlementModule } from "./modules/billing-settlement/billing-settlement.module";
import { CallcenterModule } from "./modules/callcenter/callcenter.module";
import { CertificateSupportModule } from "./modules/certificate-support/certificate-support.module";
import { ComplaintModule } from "./modules/complaint/complaint.module";
import { ControlledDownloadModule } from "./modules/controlled-download/controlled-download.module";
import { DriverAcademyModule } from "./modules/driver-academy/driver-academy.module";
import { DriverLeaveModule } from "./modules/driver-leave/driver-leave.module";
import { DriverProfileModule } from "./modules/driver-profile/driver-profile.module";
import { DriverSosModule } from "./modules/driver-sos/driver-sos.module";
import { DriverSettingsModule } from "./modules/driver-settings/driver-settings.module";
import { FeatureFlagsModule } from "./modules/feature-flags/feature-flags.module";
import { FleetPartnerModule } from "./modules/fleet-partner/fleet-partner.module";
import { FoundationModule } from "./modules/foundation/foundation.module";
import { ForwarderModule } from "./modules/forwarder/forwarder.module";
import { GeoModule } from "./modules/geo/geo.module";
import { HostViewModule } from "./modules/host-view/host-view.module";
import { IdentityModule } from "./modules/identity/identity.module";
import { IncidentModule } from "./modules/incident/incident.module";
import { MaintenanceModule } from "./modules/maintenance/maintenance.module";
import { MultiTaxiModule } from "./modules/multi-taxi/multi-taxi.module";
import { OwnedMobilityModule } from "./modules/owned-mobility/owned-mobility.module";
import { OperationalObservabilityModule } from "./modules/operational-observability/operational-observability.module";
import { PassengerPushDevicesModule } from "./modules/passenger-push-devices/passenger-push-devices.module";
import { PlatformAdminModule } from "./modules/platform-admin/platform-admin.module";
import { PlatformAdminAssistantModule } from "./modules/platform-admin-assistant/platform-admin-assistant.module";
import { PlatformPresenceModule } from "./modules/platform-presence/platform-presence.module";
import { PlatformEarningsModule } from "./modules/platform-earnings/platform-earnings.module";
import { ProductRuleModule } from "./modules/product-rule/product-rule.module";
import { SubsidyRuleModule } from "./modules/subsidy-rule/subsidy-rule.module";
import { RegulatoryRegistryModule } from "./modules/regulatory-registry/regulatory-registry.module";
import { ReportingModule } from "./modules/reporting/reporting.module";
import { ReportingFilingModule } from "./modules/reporting-filing/reporting-filing.module";
import { ServiceAreaModule } from "./modules/service-area/service-area.module";
import { ServiceProductModule } from "./modules/service-product/service-product.module";
import { ShiftAttendanceModule } from "./modules/shift-attendance/shift-attendance.module";
import { SecurityEventsModule } from "./modules/security-events/security-events.module";
import { TenantPartnerModule } from "./modules/tenant-partner/tenant-partner.module";
import { AuthModule } from "./modules/auth/auth.module";
import { VehicleEligibilityModule } from "./modules/vehicle-eligibility/vehicle-eligibility.module";
import { IamObservabilityModule } from "./observability/iam-observability.module";
// Phase 2 — Tesla / FSD / AV sandbox scaffolds (phase2-tesla-fsd-sandbox-202606)
import { TeslaIntegrationModule } from "./modules/tesla-integration/tesla-integration.module";
import { TeslaTelemetryModule } from "./modules/tesla-telemetry/tesla-telemetry.module";
import { TeslaRegulatoryEventsModule } from "./modules/tesla-regulatory-events/tesla-regulatory-events.module";
import { SandboxGovernanceModule } from "./modules/sandbox-governance/sandbox-governance.module";
import { SandboxDispatchGateModule } from "./modules/sandbox-dispatch-gate/sandbox-dispatch-gate.module";
import { SafetyOperatorModule } from "./modules/safety-operator/safety-operator.module";
import { RocOperationsModule } from "./modules/roc-operations/roc-operations.module";
import { VehicleEvidenceModule } from "./modules/vehicle-evidence/vehicle-evidence.module";
import { AccidentInvestigationModule } from "./modules/accident-investigation/accident-investigation.module";
import { RegulatoryReportingModule } from "./modules/regulatory-reporting/regulatory-reporting.module";

import { CandidateShaMiddleware } from "./common/candidate-sha.middleware";
import { PassengerAppModule } from "./modules/passenger-app/passenger-app.module";

@Module({
  imports: [
    EventEmitterModule.forRoot(),
    ThrottlerModule.forRoot({
      throttlers: [...GLOBAL_RATE_LIMIT],
      storage: new KeyScopedThrottlerStorage(),
    }),
    // Register static /reports readers before the generic /reports/:jobId
    // controller, also reached indirectly through PassengerApp/MultiTaxi.
    ReportingModule,
    LlmGatewayModule,
    AuthModule,
    PassengerAppModule,
    AssistantModule,
    HealthModule,
    FoundationModule,
    IdentityModule,
    TenantPartnerModule,
    RegulatoryRegistryModule,
    ProductRuleModule,
    SubsidyRuleModule,
    AuditNotificationModule,
    CallcenterModule,
    CertificateSupportModule,
    ComplaintModule,
    ControlledDownloadModule,
    DriverProfileModule,
    DriverSosModule,
    OwnedMobilityModule,
    OperationalObservabilityModule,
    PassengerPushDevicesModule,
    PlatformAdminModule,
    PlatformAdminAssistantModule,
    BillingSettlementModule,
    ReportingFilingModule,
    SecurityEventsModule,
    ServiceAreaModule,
    ServiceProductModule,
    ForwarderModule,
    GeoModule,
    FeatureFlagsModule,
    FleetPartnerModule,
    IncidentModule,
    MaintenanceModule,
    MultiTaxiModule,
    ShiftAttendanceModule,
    DriverLeaveModule,
    DriverAcademyModule,
    HostViewModule,
    // BUREAU-R13 regulatory agency read-only portal and access audit.
    AgencyAccessModule,
    DriverSettingsModule,
    PlatformPresenceModule,
    PlatformEarningsModule,
    VehicleEligibilityModule,
    IamObservabilityModule,
    // Phase 2 — Tesla / FSD / AV sandbox scaffolds
    TeslaIntegrationModule,
    TeslaTelemetryModule,
    TeslaRegulatoryEventsModule,
    SandboxGovernanceModule,
    SandboxDispatchGateModule,
    SafetyOperatorModule,
    RocOperationsModule,
    VehicleEvidenceModule,
    AccidentInvestigationModule,
    RegulatoryReportingModule,
  ],
  providers: [
    JwtAuthService,
    {
      provide: APP_GUARD,
      useClass: BootstrapAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: BootstrapThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: FeatureGateGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: SnakeCaseInterceptor,
    },
    {
      provide: APP_FILTER,
      useClass: SnakeCaseExceptionFilter,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(CandidateShaMiddleware)
      .forRoutes({ path: "*", method: RequestMethod.ALL });

    consumer
      .apply(InternalKeyMiddleware)
      .exclude(
        { path: "health", method: RequestMethod.ALL },
        { path: "api/health", method: RequestMethod.ALL },
        { path: "auth/token", method: RequestMethod.POST },
        { path: "api/auth/token", method: RequestMethod.POST },
      )
      .forRoutes({ path: "*", method: RequestMethod.ALL });
  }
}
