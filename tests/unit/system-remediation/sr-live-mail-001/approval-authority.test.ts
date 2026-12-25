import { afterEach, describe, expect, it, vi } from "vitest";
import { TenantPartnerService } from "../../../../apps/api/src/modules/tenant-partner/tenant-partner.service";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import {
  resolveCiTenantActorGrant,
  type ResolvedGoogleWorkloadIdentity,
} from "../../../../apps/api/src/modules/auth/google-workload-identity.adapter";
import { StepUpProofService } from "../../../../apps/api/src/common/auth/step-up-proof.service";
import { getTenantRoleScopes } from "../../../../apps/api/src/common/auth/auth.constants";

const tenantId = "10000000-0000-0000-0000-000000000201";
const actorId = "10000000-0000-0000-0000-000000000901";
const approver = "tenant_user_00000000-0000-0000-0000-000000000001";
afterEach(() => vi.unstubAllEnvs());

describe("self-provisioned approval identity prerequisite", () => {
  it("production decision service rejects tenant_admin acting for the sole invited approver", async () => {
    const service = new TenantPartnerService(new AuditNotificationService());
    // In-memory repository state only; actual lookup and authorization execute.
    Reflect.set(service, "approvalRequests", [
      {
        tenantId,
        approvalRequestId: "approval-request-probe",
        status: "pending",
        resolvedApproverUserIds: [approver],
      },
    ]);
    await expect(
      service.approveApprovalRequest({
        tenantId,
        approvalRequestId: "approval-request-probe",
        actorUserId: actorId,
        actorRoleCode: "tenant_admin",
        command: {},
      }),
    ).rejects.toMatchObject({ status: 403, code: "APPROVAL_NOT_AUTHORIZED" });
  });
  it("production WIF grant resolution admits the registered actor and refuses the dynamic approver", () => {
    vi.stubEnv("WORKLOAD_IDENTITY_CI_TENANT_ACTOR_ENABLED", "true");
    vi.stubEnv("NODE_ENV", "test");
    const grant = { tenantId, actorId, actorType: "tenant_admin" };
    const resolved = {
      ciTenantActorGrants: [grant],
    } as ResolvedGoogleWorkloadIdentity;
    expect(resolveCiTenantActorGrant(resolved, grant)).toEqual(grant);
    expect(
      resolveCiTenantActorGrant(resolved, { ...grant, actorId: approver }),
    ).toBeNull();
  });

  it("production decision service accepts the resolved +approve user acting as tenant_ops_admin", async () => {
    const service = new TenantPartnerService(new AuditNotificationService());
    Reflect.set(service, "approvalRequests", [
      {
        tenantId,
        approvalRequestId: "approval-request-probe-ok",
        bookingId: "booking-probe",
        orderId: "order-probe",
        evaluationId: "eval-probe",
        ruleIds: [],
        status: "pending",
        approvalMode: "any_of",
        approvers: [{ kind: "tenant_user", userId: approver }],
        resolvedApproverUserIds: [approver],
        previousApprovers: [],
        decisions: [],
        evaluationSnapshot: { matchedRules: [] },
        timeoutAt: new Date(Date.now() + 3_600_000).toISOString(),
        escalatedAt: null,
        escalationTarget: null,
        fallbackPolicy: "escalate_to_tenant_admin",
        createdAt: new Date().toISOString(),
        resolvedAt: null,
      },
    ]);
    const result = await service.approveApprovalRequest({
      tenantId,
      approvalRequestId: "approval-request-probe-ok",
      actorUserId: approver,
      actorRoleCode: "tenant_ops_admin",
      command: { reasonNote: "unit test" },
    });
    expect(result.status).toBe("approved");
  });

  it("StepUpProofService rejects password-only tenant sessions and accepts OTP-verified tenant_ops_admin sessions", () => {
    const stepUp = new StepUpProofService();
    const baseIdentity = {
      authMode: "jwt_bearer" as const,
      actorType: "tenant_admin" as const,
      actorId: approver,
      principalId: "principal_approver",
      sessionId: "sess_approver",
      realm: "tenant" as const,
      tenantId,
      roleFamilies: ["tenant" as const],
      roles: ["tenant_ops_admin"],
      scopes: [...(getTenantRoleScopes("tenant_ops_admin") ?? [])],
      authTime: new Date().toISOString(),
      acr: "aal1",
      policyVersion: "v1",
      requestId: null,
    };

    let denied: unknown;
    try {
      stepUp.createProof(
        { ...baseIdentity, amr: ["pwd"] },
        { actionId: "tenant:approval-requests:approve" },
      );
    } catch (error) {
      denied = error;
    }
    expect(denied).toMatchObject({ status: 403, code: "MFA_REQUIRED" });

    const proof = stepUp.createProof(
      { ...baseIdentity, amr: ["pwd", "otp"] },
      { actionId: "tenant:approval-requests:approve" },
    );
    expect(proof.required).toBe(true);
    expect(proof.actionId).toBe("tenant:approval-requests:approve");
    expect(typeof proof.stepUpReference).toBe("string");
  });

  it("tenant_ops_admin is the minimal role holding tenant:write without admin-only scopes", () => {
    expect(getTenantRoleScopes("tenant_viewer")).not.toContain("tenant:write");
    expect(getTenantRoleScopes("tenant_finance_admin")).not.toContain(
      "tenant:write",
    );
    const opsScopes = getTenantRoleScopes("tenant_ops_admin") ?? [];
    expect(opsScopes).toContain("tenant:write");
    expect(opsScopes).not.toContain("identity:sessions:write");
    expect(opsScopes).not.toContain("tenant:billing:write");
    const adminScopes = getTenantRoleScopes("tenant_admin") ?? [];
    expect(adminScopes).toContain("identity:sessions:write");
    expect(adminScopes).toContain("tenant:billing:write");
  });
});
