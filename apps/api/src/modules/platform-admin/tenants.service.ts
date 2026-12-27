import {
  HttpStatus,
  Injectable,
  Logger,
  OnModuleInit,
  Optional,
} from "@nestjs/common";

import type {
  AcknowledgeTenantRoleCommand,
  AuditLogRecord,
  CreatePlatformTenantCommand,
  InviteTenantRoleCommand,
  PlatformAdminTenantRecord,
  PlatformTenantBootstrapDefaults,
  PlatformTenantBootstrapRoleDefault,
  PlatformTenantGateStatus,
  PlatformTenantIntegrationMode,
  PlatformTenantIntegrationPackage,
  PlatformTenantModule,
  PlatformTenantQuotaSummary,
  PlatformTenantRolloutStage,
  PlatformTenantRolloutState,
  SetPlatformTenantRolloutStageCommand,
  TenantNotificationSubscription,
  UpdatePlatformTenantOnboardingCommand,
  UpdatePlatformTenantSettingsCommand,
} from "@drts/contracts";
import {
  PLATFORM_TENANT_GATE_STATUSES,
  PLATFORM_TENANT_MODULES,
  PLATFORM_TENANT_ROLLOUT_STAGES,
} from "@drts/contracts";

import { ApiRequestError } from "../../common/api-envelope";
import { detectAuthEnvironment } from "../../config/auth-startup-config";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import {
  PlatformAdminRepository,
  type PersistPlatformAdminChanges,
} from "./platform-admin.repository";

export type TenantSummary = PlatformAdminTenantRecord;

const DEFAULT_QUOTAS: PlatformTenantQuotaSummary = {
  activeDrivers: 25,
  monthlyBookings: 500,
  monthlyApiCalls: 10000,
};

const DEFAULT_ROLE_DEFAULTS: PlatformTenantBootstrapRoleDefault[] = [
  {
    roleCode: "tenant_admin",
    displayName: "Tenant Admin",
    required: true,
    invitedAt: null,
    acknowledgedAt: null,
  },
  {
    roleCode: "tenant_ops_admin",
    displayName: "Tenant Ops Admin",
    required: true,
    invitedAt: null,
    acknowledgedAt: null,
  },
  {
    roleCode: "tenant_finance_admin",
    displayName: "Tenant Finance Admin",
    required: false,
    invitedAt: null,
    acknowledgedAt: null,
  },
  {
    roleCode: "tenant_viewer",
    displayName: "Tenant Viewer",
    required: false,
    invitedAt: null,
    acknowledgedAt: null,
  },
];

const DEFAULT_NOTIFICATION_SUBSCRIPTIONS: TenantNotificationSubscription[] = [
  {
    eventType: "reservation.failed",
    channel: "ops_console",
    enabled: true,
  },
  {
    eventType: "tenant.sla.threshold_breached",
    channel: "webhook",
    enabled: true,
  },
];

const DEFAULT_WEBHOOK_EVENTS = [
  "booking.created",
  "booking.updated",
  "dispatch.assigned",
  "invoice.issued",
];

const DEFAULT_API_KEY_SCOPES = [
  "tenant:bookings:write",
  "tenant:reports:read",
  "tenant:webhooks:write",
];

const DEMO_CREATED_AT = "2026-04-01T00:00:00.000Z";
const DEMO_TENANT_ID = "tenant-demo-001";

function isStrictAuthEnvironment(): boolean {
  const environment = detectAuthEnvironment(process.env);
  return environment === "production" || environment === "staging";
}

@Injectable()
export class TenantsService implements OnModuleInit {
  private readonly logger = new Logger(TenantsService.name);
  private readonly tenants: Map<string, PlatformAdminTenantRecord> = new Map();

  // Bootstrap supplies the initial local snapshot. Live requests use the
  // configured repository, including after a transient bootstrap failure.
  private tenantStore?: PlatformAdminRepository;

  constructor(
    private readonly auditNotificationService: AuditNotificationService,
    @Optional()
    private readonly platformAdminRepository?: PlatformAdminRepository,
  ) {
    if (!isStrictAuthEnvironment()) {
      const seed = this.createSeedTenant();
      this.tenants.set(seed.id, seed);
    }
  }

  async onModuleInit() {
    if (!this.platformAdminRepository) {
      return;
    }

    if (this.platformAdminRepository.isEnabled?.()) {
      this.tenantStore = this.platformAdminRepository;
    }
    try {
      const persistedState = await this.platformAdminRepository.loadState();
      const platformTenants = this.sanitizePersistedTenants(
        persistedState.platformTenants,
      );
      const deletedPlatformTenantIds = this.collectRemovedKeys(
        persistedState.platformTenants,
        platformTenants,
        (tenant) => tenant.id,
      );

      if (persistedState.platformTenants.length === 0) {
        try {
          // A peer may have seeded and edited this tenant since loadState.
          for (const tenant of this.list()) {
            await this.persistTenant(tenant, null, "module init bootstrap");
          }
        } catch (error) {
          // A concurrent insert won. Keep synchronous readers in sync too.
          if (
            error instanceof ApiRequestError &&
            error.code === "TENANT_CODE_CONFLICT"
          ) {
            await this.listForRead();
          }
          // Other persistence errors were reported and remain non-fatal.
        }
        return;
      }

      this.tenants.clear();
      for (const tenant of platformTenants) {
        this.tenants.set(tenant.id, this.cloneTenant(tenant));
      }
      if (isStrictAuthEnvironment() && deletedPlatformTenantIds.length > 0) {
        try {
          await this.persistChanges(
            {
              platformTenants: this.tenantStore ? [] : this.list(),
              deletedPlatformTenantIds,
            },
            "module init strict auth sanitize",
          );
        } catch {
          // Persistence failure is already reported by persistChanges;
          // preserve non-fatal startup semantics.
        }
      }
    } catch (error) {
      this.platformAdminRepository.reportPersistenceFailure(
        error,
        "tenant module init",
      );
    }
  }

  list(): TenantSummary[] {
    return Array.from(this.tenants.values()).map((tenant) =>
      this.cloneTenant(tenant),
    );
  }

  get(tenantId: string): TenantSummary {
    return this.cloneTenant(this.requireTenant(tenantId));
  }

  async listForRead(): Promise<TenantSummary[]> {
    if (this.tenantStore) {
      const rows = this.sanitizePersistedTenants(
        await this.tenantStore.readPlatformTenants(),
      );
      this.tenants.clear();
      for (const row of rows) this.tenants.set(row.id, row);
    }
    return this.list();
  }

  async getForRead(tenantId: string): Promise<TenantSummary> {
    if (this.tenantStore) {
      const [row] = this.sanitizePersistedTenants(
        await this.tenantStore.readPlatformTenants(tenantId),
      );
      if (row) this.tenants.set(tenantId, row);
      else this.tenants.delete(tenantId);
    }
    return this.get(tenantId);
  }

  async create(
    input: CreatePlatformTenantCommand,
    requestId?: string,
  ): Promise<TenantSummary> {
    const name = this.requireNonBlank(input.name, "name");
    const code = this.normalizeCode(input.code);
    this.assertCodeAvailable(code);

    const now = new Date().toISOString();
    const tenantId = this.buildTenantId(code);
    const created: PlatformAdminTenantRecord = {
      id: tenantId,
      code,
      name,
      status: input.status === "inactive" ? "paused" : "active",
      enabledModules: this.normalizeModules(input.enabledModules),
      quotas: this.mergeQuotas(DEFAULT_QUOTAS, input.quotas),
      bootstrapDefaults: this.createBootstrapDefaults(
        name,
        code,
        input.bootstrapAdminEmail,
      ),
      integrationPackage: this.createIntegrationPackage(
        input.integrationMode,
        input.sandboxBaseUrl,
      ),
      rollout: this.createRolloutState(),
      createdAt: now,
      updatedAt: now,
    };

    await this.persistTenant(created, null, "create tenant");
    this.tenants.set(created.id, this.cloneTenant(created));
    this.logger.log(`Created tenant ${created.id} (${created.code})`);
    this.recordAudit(
      {
        actorId: null,
        actorType: "platform_admin",
        tenantId: null,
        moduleName: "platform-admin",
        actionName: "create_platform_tenant",
        resourceType: "platform_tenant",
        resourceId: created.id,
        newValuesSummary: {
          code: created.code,
          status: created.status,
          enabledModules: [...created.enabledModules],
          quotas: { ...created.quotas },
          integrationMode: created.integrationPackage.mode,
          rolloutStage: created.rollout.stage,
        },
      },
      requestId,
    );
    return this.cloneTenant(created);
  }

  private tenantUpdateConflict(tenantId: string): ApiRequestError {
    return new ApiRequestError(
      HttpStatus.CONFLICT,
      "TENANT_UPDATE_CONFLICT",
      "Tenant changed. Reload its current settings and try again.",
      { tenantId },
    );
  }

  async updateSettings(
    tenantId: string,
    command: UpdatePlatformTenantSettingsCommand,
    requestId?: string,
  ): Promise<TenantSummary> {
    const current = await this.getForRead(tenantId);
    const expected = command.expectedSettings;
    if (expected) {
      const modules = expected.enabledModules;
      const quotas = expected.quotas;
      if (
        (expected.name !== undefined && expected.name !== current.name) ||
        (modules !== undefined &&
          (!Array.isArray(modules) ||
            modules.length !== current.enabledModules.length ||
            current.enabledModules.some((code) => !modules.includes(code)))) ||
        (quotas &&
          (
            ["activeDrivers", "monthlyBookings", "monthlyApiCalls"] as const
          ).some(
            (field) =>
              quotas[field] !== undefined &&
              quotas[field] !== current.quotas[field],
          ))
      ) {
        throw this.tenantUpdateConflict(tenantId);
      }
    }
    const before = this.cloneTenant(current);
    const tenant = this.cloneTenant(current);

    if (typeof command.name === "string") {
      tenant.name = this.requireNonBlank(command.name, "name");
    }
    if (command.enabledModules) {
      tenant.enabledModules = this.normalizeModules(command.enabledModules);
    }
    if (command.quotas) {
      tenant.quotas = this.mergeQuotas(tenant.quotas, command.quotas);
    }
    tenant.updatedAt = new Date().toISOString();

    await this.persistTenant(tenant, current, "update tenant settings");
    this.tenants.set(tenant.id, this.cloneTenant(tenant));
    this.recordAudit(
      {
        actorId: null,
        actorType: "platform_admin",
        tenantId: null,
        moduleName: "platform-admin",
        actionName: "update_platform_tenant_settings",
        resourceType: "platform_tenant",
        resourceId: tenant.id,
        oldValuesSummary: {
          name: before.name,
          enabledModules: [...before.enabledModules],
          quotas: { ...before.quotas },
        },
        newValuesSummary: {
          name: tenant.name,
          enabledModules: [...tenant.enabledModules],
          quotas: { ...tenant.quotas },
        },
      },
      requestId,
    );

    return this.cloneTenant(tenant);
  }

  async updateOnboarding(
    tenantId: string,
    command: UpdatePlatformTenantOnboardingCommand,
    requestId?: string,
  ): Promise<TenantSummary> {
    const current = await this.getForRead(tenantId);
    const before = this.cloneTenant(current);
    const tenant = this.cloneTenant(current);

    if (command.billingBaseline) {
      tenant.bootstrapDefaults.billingBaseline = {
        invoiceTitle:
          typeof command.billingBaseline.invoiceTitle === "string"
            ? this.requireNonBlank(
                command.billingBaseline.invoiceTitle,
                "billingBaseline.invoiceTitle",
              )
            : tenant.bootstrapDefaults.billingBaseline.invoiceTitle,
        contactName:
          typeof command.billingBaseline.contactName === "string"
            ? this.requireNonBlank(
                command.billingBaseline.contactName,
                "billingBaseline.contactName",
              )
            : tenant.bootstrapDefaults.billingBaseline.contactName,
        email:
          typeof command.billingBaseline.email === "string"
            ? this.normalizeEmail(command.billingBaseline.email)
            : tenant.bootstrapDefaults.billingBaseline.email,
      };
    }

    if (command.roleDefaults) {
      tenant.bootstrapDefaults.roleDefaults = this.normalizeRoleDefaults(
        command.roleDefaults,
      );
    }

    if (command.notificationSubscriptions) {
      tenant.bootstrapDefaults.notificationSubscriptions =
        this.normalizeNotificationSubscriptions(
          command.notificationSubscriptions,
        );
    }

    if (command.webhookEvents) {
      tenant.bootstrapDefaults.webhookEvents = this.normalizeStringList(
        command.webhookEvents,
        "webhookEvents",
        true,
      );
    }

    if (command.integrationPackage) {
      tenant.integrationPackage = {
        mode: command.integrationPackage.mode ?? tenant.integrationPackage.mode,
        apiKeyScopes:
          command.integrationPackage.apiKeyScopes !== undefined
            ? this.normalizeStringList(
                command.integrationPackage.apiKeyScopes,
                "apiKeyScopes",
                true,
              )
            : [...tenant.integrationPackage.apiKeyScopes],
        sandboxBaseUrl:
          command.integrationPackage.sandboxBaseUrl !== undefined
            ? this.normalizeNullableText(
                command.integrationPackage.sandboxBaseUrl,
              )
            : tenant.integrationPackage.sandboxBaseUrl,
        productionBaseUrl:
          command.integrationPackage.productionBaseUrl !== undefined
            ? this.normalizeNullableText(
                command.integrationPackage.productionBaseUrl,
              )
            : tenant.integrationPackage.productionBaseUrl,
      };
    }

    if (command.rollout) {
      tenant.rollout = {
        ...tenant.rollout,
        sandboxStatus:
          command.rollout.sandboxStatus !== undefined
            ? this.normalizeGateStatus(command.rollout.sandboxStatus)
            : tenant.rollout.sandboxStatus,
        pilotStatus:
          command.rollout.pilotStatus !== undefined
            ? this.normalizeGateStatus(command.rollout.pilotStatus)
            : tenant.rollout.pilotStatus,
        productionStatus:
          command.rollout.productionStatus !== undefined
            ? this.normalizeGateStatus(command.rollout.productionStatus)
            : tenant.rollout.productionStatus,
        cutoverOwner:
          command.rollout.cutoverOwner !== undefined
            ? this.normalizeNullableText(command.rollout.cutoverOwner)
            : tenant.rollout.cutoverOwner,
        rollbackOwner:
          command.rollout.rollbackOwner !== undefined
            ? this.normalizeNullableText(command.rollout.rollbackOwner)
            : tenant.rollout.rollbackOwner,
        rollbackPrepared:
          command.rollout.rollbackPrepared !== undefined
            ? command.rollout.rollbackPrepared
            : tenant.rollout.rollbackPrepared,
        lastPromotedAt:
          command.rollout.lastPromotedAt !== undefined
            ? this.normalizeNullableText(command.rollout.lastPromotedAt)
            : tenant.rollout.lastPromotedAt,
        notes:
          command.rollout.notes !== undefined
            ? this.normalizeNullableText(command.rollout.notes)
            : tenant.rollout.notes,
      };
    }

    tenant.updatedAt = new Date().toISOString();
    await this.persistTenant(tenant, current, "update tenant onboarding");
    this.tenants.set(tenant.id, this.cloneTenant(tenant));
    this.recordAudit(
      {
        actorId: null,
        actorType: "platform_admin",
        tenantId: null,
        moduleName: "platform-admin",
        actionName: "update_platform_tenant_onboarding",
        resourceType: "platform_tenant",
        resourceId: tenant.id,
        oldValuesSummary: {
          bootstrapDefaults: before.bootstrapDefaults,
          integrationPackage: before.integrationPackage,
          rollout: before.rollout,
        },
        newValuesSummary: {
          bootstrapDefaults: tenant.bootstrapDefaults,
          integrationPackage: tenant.integrationPackage,
          rollout: tenant.rollout,
        },
      },
      requestId,
    );

    return this.cloneTenant(tenant);
  }

  async inviteRole(
    tenantId: string,
    command: InviteTenantRoleCommand,
    requestId?: string,
  ): Promise<TenantSummary> {
    const current = await this.getForRead(tenantId);
    const tenant = this.cloneTenant(current);
    const roleCode = this.requireNonBlank(command.roleCode, "roleCode");
    const role = tenant.bootstrapDefaults.roleDefaults.find(
      (r) => r.roleCode === roleCode,
    );
    if (!role) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "TENANT_ROLE_NOT_FOUND",
        "Role not found in tenant bootstrap defaults.",
        { tenantId, roleCode },
      );
    }

    const now = new Date().toISOString();
    role.invitedAt = now;
    tenant.updatedAt = now;

    await this.persistTenant(tenant, current, "invite tenant role");
    this.tenants.set(tenant.id, this.cloneTenant(tenant));
    this.recordAudit(
      {
        actorId: null,
        actorType: "platform_admin",
        tenantId: null,
        moduleName: "platform-admin",
        actionName: "invite_tenant_role",
        resourceType: "platform_tenant",
        resourceId: tenant.id,
        newValuesSummary: {
          roleCode,
          invitedAt: now,
          inviteeEmail: command.inviteeEmail ?? null,
        },
      },
      requestId,
    );

    return this.cloneTenant(tenant);
  }

  async acknowledgeRole(
    tenantId: string,
    command: AcknowledgeTenantRoleCommand,
    requestId?: string,
  ): Promise<TenantSummary> {
    const current = await this.getForRead(tenantId);
    const tenant = this.cloneTenant(current);
    const roleCode = this.requireNonBlank(command.roleCode, "roleCode");
    const role = tenant.bootstrapDefaults.roleDefaults.find(
      (r) => r.roleCode === roleCode,
    );
    if (!role) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "TENANT_ROLE_NOT_FOUND",
        "Role not found in tenant bootstrap defaults.",
        { tenantId, roleCode },
      );
    }
    if (!role.invitedAt) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "TENANT_ROLE_NOT_INVITED",
        "Role must be invited before it can be acknowledged.",
        { tenantId, roleCode },
      );
    }

    const now = new Date().toISOString();
    role.acknowledgedAt = now;
    tenant.updatedAt = now;

    await this.persistTenant(tenant, current, "acknowledge tenant role");
    this.tenants.set(tenant.id, this.cloneTenant(tenant));
    this.recordAudit(
      {
        actorId: null,
        actorType: "platform_admin",
        tenantId: null,
        moduleName: "platform-admin",
        actionName: "acknowledge_tenant_role",
        resourceType: "platform_tenant",
        resourceId: tenant.id,
        newValuesSummary: { roleCode, acknowledgedAt: now },
      },
      requestId,
    );

    return this.cloneTenant(tenant);
  }

  async setRollbackHold(
    tenantId: string,
    requestId?: string,
  ): Promise<TenantSummary> {
    const current = await this.getForRead(tenantId);
    const oldStatus = current.status;
    const tenant = this.cloneTenant(current);
    const now = new Date().toISOString();

    tenant.status = "rollback_hold";
    tenant.rollout.productionStatus = "blocked";
    tenant.updatedAt = now;

    await this.persistTenant(tenant, current, "set tenant rollback hold");
    this.tenants.set(tenant.id, this.cloneTenant(tenant));
    this.logger.log(`Tenant ${tenantId} placed in rollback_hold`);
    this.recordAudit(
      {
        actorId: null,
        actorType: "platform_admin",
        tenantId: null,
        moduleName: "platform-admin",
        actionName: "set_tenant_rollback_hold",
        resourceType: "platform_tenant",
        resourceId: tenant.id,
        oldValuesSummary: { status: oldStatus },
        newValuesSummary: {
          status: "rollback_hold",
          productionStatus: "blocked",
        },
      },
      requestId,
    );

    return this.cloneTenant(tenant);
  }

  async setRolloutStage(
    tenantId: string,
    command: SetPlatformTenantRolloutStageCommand,
    requestId?: string,
  ): Promise<TenantSummary> {
    const current = await this.getForRead(tenantId);
    const oldRollout = { ...current.rollout };
    const nextStage = this.normalizeRolloutStage(command.stage);

    try {
      this.enforcePromotionGates(current, nextStage);
    } catch (error) {
      // A blocked promotion is a governance event: audit the rejected attempt
      // (with the gate's error code) so the control-plane audit trail is complete.
      const errorCode =
        error instanceof ApiRequestError
          ? ((error.getResponse() as { error?: { code?: string } })?.error
              ?.code ?? "ROLLOUT_PROMOTION_BLOCKED")
          : "ROLLOUT_PROMOTION_BLOCKED";
      this.recordAudit(
        {
          actorId: null,
          actorType: "platform_admin",
          tenantId: null,
          moduleName: "platform-admin",
          actionName: "reject_platform_tenant_rollout",
          resourceType: "platform_tenant",
          resourceId: current.id,
          newValuesSummary: {
            attemptedStage: nextStage,
            currentStage: oldRollout.stage,
            status: current.status,
            errorCode,
          },
        },
        requestId,
      );
      throw error;
    }

    const tenant = this.cloneTenant(current);
    tenant.rollout.stage = nextStage;
    tenant.rollout.lastPromotedAt = new Date().toISOString();
    tenant.rollout.notes = this.coalesceNullableText(
      command.notes,
      tenant.rollout.notes,
    );

    if (nextStage === "sandbox") {
      tenant.rollout.sandboxStatus = "approved";
    }
    if (nextStage === "pilot") {
      tenant.rollout.sandboxStatus = "approved";
      tenant.rollout.pilotStatus = "approved";
    }
    if (nextStage === "production") {
      tenant.rollout.sandboxStatus = "approved";
      tenant.rollout.pilotStatus = "approved";
      tenant.rollout.productionStatus = "approved";
    }

    tenant.updatedAt = new Date().toISOString();
    await this.persistTenant(tenant, current, "set tenant rollout stage");
    this.tenants.set(tenant.id, this.cloneTenant(tenant));
    this.recordAudit(
      {
        actorId: null,
        actorType: "platform_admin",
        tenantId: null,
        moduleName: "platform-admin",
        actionName: "update_platform_tenant_rollout",
        resourceType: "platform_tenant",
        resourceId: tenant.id,
        oldValuesSummary: { ...oldRollout },
        newValuesSummary: { ...tenant.rollout },
      },
      requestId,
    );

    return this.cloneTenant(tenant);
  }

  async setStatus(
    tenantId: string,
    newStatus: "active" | "paused" | "rollback_hold",
    requestId?: string,
  ): Promise<TenantSummary> {
    const current = await this.getForRead(tenantId);
    const oldStatus = current.status;
    const tenant = this.cloneTenant(current);
    tenant.status = newStatus;
    tenant.updatedAt = new Date().toISOString();
    await this.persistTenant(tenant, current, "set tenant status");
    this.tenants.set(tenant.id, this.cloneTenant(tenant));
    this.logger.log(`Tenant ${tenantId} status set to ${newStatus}`);
    this.recordAudit(
      {
        actorId: null,
        actorType: "platform_admin",
        tenantId: null,
        moduleName: "platform-admin",
        actionName: "update_platform_tenant_status",
        resourceType: "platform_tenant",
        resourceId: tenant.id,
        oldValuesSummary: { status: oldStatus },
        newValuesSummary: { status: newStatus },
      },
      requestId,
    );
    return this.cloneTenant(tenant);
  }

  private enforcePromotionGates(
    tenant: PlatformAdminTenantRecord,
    nextStage: PlatformTenantRolloutStage,
  ) {
    if (tenant.status === "rollback_hold") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "TENANT_IN_ROLLBACK_HOLD",
        "Tenant is in rollback hold. Resolve the hold before promoting.",
        { tenantId: tenant.id, status: tenant.status },
      );
    }

    const missing: string[] = [];

    if (nextStage === "pilot") {
      if (tenant.rollout.sandboxStatus !== "approved") {
        missing.push("sandboxStatus must be approved");
      }
    }

    if (nextStage === "production") {
      if (tenant.rollout.pilotStatus !== "approved") {
        missing.push("pilotStatus must be approved");
      }
      if (!tenant.rollout.cutoverOwner) {
        missing.push("cutoverOwner is required");
      }
      if (!tenant.rollout.rollbackOwner) {
        missing.push("rollbackOwner is required");
      }
      if (!tenant.rollout.rollbackPrepared) {
        missing.push("rollbackPrepared must be true");
      }

      const unacknowledgedRequired = tenant.bootstrapDefaults.roleDefaults
        .filter((r) => r.required && !r.acknowledgedAt)
        .map((r) => r.roleCode);
      if (unacknowledgedRequired.length > 0) {
        missing.push(
          `required roles not acknowledged: ${unacknowledgedRequired.join(", ")}`,
        );
      }
    }

    if (missing.length > 0) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "TENANT_PROMOTION_GATE_BLOCKED",
        `Cannot promote to ${nextStage}: ${missing.join("; ")}.`,
        { tenantId: tenant.id, nextStage, missing },
      );
    }
  }

  private requireTenant(tenantId: string): PlatformAdminTenantRecord {
    const tenant = this.tenants.get(tenantId);
    if (!tenant) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "TENANT_NOT_FOUND",
        "Tenant not found.",
        { tenantId },
      );
    }
    return tenant;
  }

  private createSeedTenant() {
    return {
      id: DEMO_TENANT_ID,
      code: "demo",
      name: "Demo Tenant",
      status: "active",
      enabledModules: ["enterprise_dispatch", "billing", "reporting"],
      quotas: {
        activeDrivers: 50,
        monthlyBookings: 1200,
        monthlyApiCalls: 80000,
      },
      bootstrapDefaults: this.createBootstrapDefaults(
        "Demo Tenant",
        "demo",
        "admin@demo.example",
      ),
      integrationPackage: {
        mode: "api_key_and_webhook",
        apiKeyScopes: [...DEFAULT_API_KEY_SCOPES],
        sandboxBaseUrl: "https://sandbox.demo.drts.example",
        productionBaseUrl: "https://api.demo.drts.example",
      },
      rollout: {
        stage: "production",
        sandboxStatus: "approved",
        pilotStatus: "approved",
        productionStatus: "approved",
        cutoverOwner: "Platform Launch Lead",
        rollbackOwner: "Platform Operations",
        rollbackPrepared: true,
        lastPromotedAt: DEMO_CREATED_AT,
        notes:
          "Demo tenant already completed sandbox, pilot, and production promotion.",
      },
      createdAt: DEMO_CREATED_AT,
      updatedAt: DEMO_CREATED_AT,
    } satisfies PlatformAdminTenantRecord;
  }

  private sanitizePersistedTenants(
    tenants: readonly PlatformAdminTenantRecord[],
  ): PlatformAdminTenantRecord[] {
    if (!isStrictAuthEnvironment()) {
      return tenants.map((tenant) => this.cloneTenant(tenant));
    }

    return tenants
      .filter((tenant) => tenant.id !== DEMO_TENANT_ID)
      .map((tenant) => this.cloneTenant(tenant));
  }

  private collectRemovedKeys<T>(
    original: readonly T[],
    sanitized: readonly T[],
    keyOf: (value: T) => string,
  ) {
    const sanitizedKeys = new Set(sanitized.map(keyOf));
    return original.map(keyOf).filter((key) => !sanitizedKeys.has(key));
  }

  private buildTenantId(code: string) {
    return `tenant-${code.replace(/_/g, "-")}`;
  }

  private createBootstrapDefaults(
    tenantName: string,
    tenantCode: string,
    bootstrapAdminEmail?: string,
  ): PlatformTenantBootstrapDefaults {
    const normalizedCode = this.normalizeCode(tenantCode);
    const emailLocalPart = normalizedCode
      .replace(/_/g, "-")
      .replace(/^-+|-+$/g, "");
    return {
      roleDefaults: DEFAULT_ROLE_DEFAULTS.map((role) => ({ ...role })),
      billingBaseline: {
        invoiceTitle: tenantName,
        contactName: `${tenantName} Billing Owner`,
        email: this.normalizeEmail(
          bootstrapAdminEmail ?? `billing@${emailLocalPart}.example.com`,
        ),
      },
      notificationSubscriptions: DEFAULT_NOTIFICATION_SUBSCRIPTIONS.map(
        (subscription) => ({ ...subscription }),
      ),
      webhookEvents: [...DEFAULT_WEBHOOK_EVENTS],
    };
  }

  private createIntegrationPackage(
    mode?: PlatformTenantIntegrationMode,
    sandboxBaseUrl?: string | null,
  ): PlatformTenantIntegrationPackage {
    const resolvedMode = mode ?? "none";
    return {
      mode: resolvedMode,
      apiKeyScopes: resolvedMode === "none" ? [] : [...DEFAULT_API_KEY_SCOPES],
      sandboxBaseUrl: this.normalizeNullableText(sandboxBaseUrl),
      productionBaseUrl: null,
    };
  }

  private createRolloutState(): PlatformTenantRolloutState {
    return {
      stage: "sandbox",
      sandboxStatus: "ready",
      pilotStatus: "pending",
      productionStatus: "pending",
      cutoverOwner: null,
      rollbackOwner: null,
      rollbackPrepared: false,
      lastPromotedAt: null,
      notes:
        "Start in sandbox. Promote only after bootstrap defaults, billing baseline, notifications, and integration package are verified.",
    };
  }

  private assertCodeAvailable(code: string) {
    const duplicate = Array.from(this.tenants.values()).some(
      (tenant) => tenant.code === code,
    );
    if (duplicate) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "TENANT_CODE_CONFLICT",
        "Tenant code already exists.",
        { code },
      );
    }
  }

  private normalizeCode(value: string) {
    const trimmed = this.requireNonBlank(value, "code").toLowerCase();
    const normalized = trimmed
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
    if (!normalized) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "TENANT_CODE_INVALID",
        "Tenant code must contain letters or numbers.",
        { code: value },
      );
    }
    return normalized;
  }

  private normalizeModules(
    modules?: readonly PlatformTenantModule[],
  ): PlatformTenantModule[] {
    if (!modules || modules.length === 0) {
      return ["enterprise_dispatch"];
    }
    const unique = new Set<PlatformTenantModule>();
    for (const moduleCode of modules) {
      if (!PLATFORM_TENANT_MODULES.includes(moduleCode)) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "TENANT_MODULE_INVALID",
          "Unknown tenant module.",
          { moduleCode },
        );
      }
      unique.add(moduleCode);
    }
    return Array.from(unique);
  }

  private mergeQuotas(
    base: PlatformTenantQuotaSummary,
    incoming?: Partial<PlatformTenantQuotaSummary>,
  ): PlatformTenantQuotaSummary {
    return {
      activeDrivers: this.normalizeQuota(
        incoming?.activeDrivers ?? base.activeDrivers,
        "activeDrivers",
      ),
      monthlyBookings: this.normalizeQuota(
        incoming?.monthlyBookings ?? base.monthlyBookings,
        "monthlyBookings",
      ),
      monthlyApiCalls: this.normalizeQuota(
        incoming?.monthlyApiCalls ?? base.monthlyApiCalls,
        "monthlyApiCalls",
      ),
    };
  }

  private normalizeQuota(value: number, field: string): number {
    if (!Number.isFinite(value) || value < 0) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "TENANT_QUOTA_INVALID",
        `Invalid quota value for ${field}.`,
        { field, value },
      );
    }
    return Math.floor(value);
  }

  private normalizeRoleDefaults(
    roles: readonly PlatformTenantBootstrapRoleDefault[],
  ) {
    if (roles.length === 0) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "TENANT_ROLE_DEFAULTS_REQUIRED",
        "At least one role default is required.",
      );
    }

    return roles.map((role) => ({
      roleCode: this.requireNonBlank(role.roleCode, "roleDefaults.roleCode"),
      displayName: this.requireNonBlank(
        role.displayName,
        "roleDefaults.displayName",
      ),
      required: Boolean(role.required),
      invitedAt: role.invitedAt ?? null,
      acknowledgedAt: role.acknowledgedAt ?? null,
    }));
  }

  private normalizeNotificationSubscriptions(
    subscriptions: readonly TenantNotificationSubscription[],
  ) {
    return subscriptions.map((subscription) => ({
      eventType: this.requireNonBlank(
        subscription.eventType,
        "notificationSubscriptions.eventType",
      ),
      channel: subscription.channel,
      enabled: Boolean(subscription.enabled),
    }));
  }

  private normalizeStringList(
    values: readonly string[],
    field: string,
    allowEmpty = false,
  ) {
    const normalized = Array.from(
      new Set(values.map((value) => this.requireNonBlank(value, field))),
    );
    if (normalized.length === 0 && !allowEmpty) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "FIELD_REQUIRED",
        `${field} must contain at least one value.`,
        { field },
      );
    }
    return normalized;
  }

  private normalizeRolloutStage(stage: PlatformTenantRolloutStage) {
    if (!PLATFORM_TENANT_ROLLOUT_STAGES.includes(stage)) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "TENANT_ROLLOUT_STAGE_INVALID",
        "Unknown rollout stage.",
        { stage },
      );
    }
    return stage;
  }

  private normalizeGateStatus(status: PlatformTenantGateStatus) {
    if (!PLATFORM_TENANT_GATE_STATUSES.includes(status)) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "TENANT_GATE_STATUS_INVALID",
        "Unknown rollout gate status.",
        { status },
      );
    }
    return status;
  }

  private normalizeEmail(value: string) {
    const normalized = this.requireNonBlank(value, "email").toLowerCase();
    if (!normalized.includes("@")) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "TENANT_EMAIL_INVALID",
        "A valid email is required.",
        { email: value },
      );
    }
    return normalized;
  }

  private normalizeNullableText(value: string | null | undefined) {
    const normalized = value?.trim();
    return normalized ? normalized : null;
  }

  private coalesceNullableText(
    value: string | null | undefined,
    fallback: string | null,
  ) {
    if (value === undefined) {
      return fallback;
    }
    return this.normalizeNullableText(value);
  }

  private requireNonBlank(value: string, field: string): string {
    const normalized = value.trim();
    if (!normalized) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "FIELD_REQUIRED",
        `${field} is required.`,
        { field },
      );
    }
    return normalized;
  }

  private cloneTenant(
    tenant: PlatformAdminTenantRecord,
  ): PlatformAdminTenantRecord {
    return {
      ...tenant,
      enabledModules: [...tenant.enabledModules],
      quotas: { ...tenant.quotas },
      bootstrapDefaults: {
        roleDefaults: tenant.bootstrapDefaults.roleDefaults.map((role) => ({
          ...role,
        })),
        billingBaseline: { ...tenant.bootstrapDefaults.billingBaseline },
        notificationSubscriptions:
          tenant.bootstrapDefaults.notificationSubscriptions.map(
            (subscription) => ({ ...subscription }),
          ),
        webhookEvents: [...tenant.bootstrapDefaults.webhookEvents],
      },
      integrationPackage: {
        ...tenant.integrationPackage,
        apiKeyScopes: [...tenant.integrationPackage.apiKeyScopes],
      },
      rollout: { ...tenant.rollout },
    };
  }

  private async persistTenant(
    tenant: TenantSummary,
    previous: TenantSummary | null,
    context: string,
  ) {
    if (!this.tenantStore) {
      return this.persistChanges(
        { platformTenants: [this.cloneTenant(tenant)] },
        context,
      );
    }

    let saved: boolean;
    try {
      saved = await this.tenantStore.writePlatformTenant(tenant, previous);
    } catch (error) {
      this.tenantStore.reportPersistenceFailure(error, context);
      throw error;
    }
    if (!saved) {
      throw previous
        ? this.tenantUpdateConflict(tenant.id)
        : new ApiRequestError(
            HttpStatus.CONFLICT,
            "TENANT_CODE_CONFLICT",
            "Tenant code already exists.",
            { code: tenant.code },
          );
    }
  }

  private async persistChanges(
    changes: PersistPlatformAdminChanges,
    context: string,
  ): Promise<void> {
    if (!this.platformAdminRepository) {
      return;
    }

    try {
      await this.platformAdminRepository.persistChanges(changes);
    } catch (error) {
      this.platformAdminRepository.reportPersistenceFailure(error, context);
      throw error;
    }
  }

  private recordAudit(
    input: Omit<AuditLogRecord, "auditId" | "createdAt" | "requestId">,
    requestId?: string,
  ) {
    this.auditNotificationService.recordAuditLog({
      ...input,
      ...(requestId ? { requestId } : {}),
    });
  }
}
