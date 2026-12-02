import { describe, expect, it } from "vitest";

import type {
  AuditLogRecord,
  CanonicalIdentityMembershipRecord,
  CanonicalIdentityPrincipalRecord,
  CanonicalIdentityRoleBindingRecord,
} from "@drts/contracts";

import {
  FirstPlatformAdminBootstrapError,
  bootstrapAuditId,
  bootstrapFirstPlatformAdmin,
  maskEmail,
  readFirstPlatformAdminBootstrapInput,
  type FirstPlatformAdminBootstrapInput,
} from "../../../apps/api/src/modules/platform-admin/first-platform-admin-bootstrap";
import {
  CONTROL_PLANE_SCOPE_REF,
  PLATFORM_ADMIN_PLACEHOLDER_ISSUER,
  buildPlatformAdminMembershipRecord,
  buildPlatformAdminPrincipalRecord,
  buildPlatformAdminRoleBindingRecord,
} from "../../../apps/api/src/modules/platform-admin/platform-admin-workforce-records";

const NOW = new Date("2026-11-30T09:00:00.000Z");
const EMAIL = "first.admin@ops.drts.invalid";
const RUN =
  "https://github.com/ajoe734/drts-fleet-platform/actions/runs/123456789";

function input(
  overrides: Partial<FirstPlatformAdminBootstrapInput> = {},
): FirstPlatformAdminBootstrapInput {
  return {
    email: EMAIL,
    displayName: "First Admin",
    reason: "Bootstrap the first staging administrator",
    evidenceRef: RUN,
    environment: "staging",
    ...overrides,
  };
}

class FakeStores {
  principals = new Map<string, CanonicalIdentityPrincipalRecord>();
  memberships = new Map<string, CanonicalIdentityMembershipRecord>();
  bindings = new Map<string, CanonicalIdentityRoleBindingRecord>();
  audits: AuditLogRecord[] = [];
  upserts = 0;
  persistStatus: CanonicalIdentityPrincipalRecord["status"] | null = null;

  identity = {
    listMembershipsByScope: async (
      scopeRef: string,
      realms?: readonly string[],
    ) =>
      [...this.memberships.values()].filter(
        (m) => m.scopeRef === scopeRef && (!realms || realms.includes(m.realm)),
      ),
    findPrincipalById: async (id: string) => this.principals.get(id) ?? null,
    findPrincipalsByEmail: async (email: string) =>
      [...this.principals.values()].filter((p) => p.email === email),
    findMembershipsByPrincipalId: async (id: string) =>
      [...this.memberships.values()].filter((m) => m.principalId === id),
    findRoleBindingsByMembershipId: async (id: string) =>
      [...this.bindings.values()].filter((b) => b.membershipId === id),
    upsertWorkforceIdentity: async (
      principal: CanonicalIdentityPrincipalRecord,
      membership: CanonicalIdentityMembershipRecord,
      roleBindings: CanonicalIdentityRoleBindingRecord[],
    ) => {
      this.upserts += 1;
      const p = this.persistStatus
        ? { ...principal, status: this.persistStatus }
        : principal;
      this.principals.set(p.principalId, p);
      this.memberships.set(membership.membershipId, membership);
      for (const b of roleBindings) this.bindings.set(b.roleBindingId, b);
      return { principal: p, membership, roleBindings };
    },
  };

  audit = {
    append: async (record: AuditLogRecord) => {
      if (!this.audits.some((a) => a.auditId === record.auditId)) {
        this.audits.push(record);
      }
    },
  };

  seedAdmin(
    email: string,
    opts: {
      principalStatus?: CanonicalIdentityPrincipalRecord["status"];
      membershipStatus?: CanonicalIdentityMembershipRecord["status"];
      roleCode?: string;
      validTo?: string | null;
      scopeRef?: string;
    } = {},
  ) {
    const at = "2026-11-01T00:00:00.000Z";
    const principal = buildPlatformAdminPrincipalRecord({
      email,
      displayName: email,
      status: opts.principalStatus ?? "active",
      createdAt: at,
      updatedAt: at,
    });
    const membership = {
      ...buildPlatformAdminMembershipRecord({
        principalId: principal.principalId,
        email,
        realm: "platform",
        status: opts.membershipStatus ?? "active",
        invitedByPrincipalId: null,
        createdAt: at,
        updatedAt: at,
      }),
      ...(opts.scopeRef ? { scopeRef: opts.scopeRef } : {}),
    };
    const binding = {
      ...buildPlatformAdminRoleBindingRecord({
        email,
        realm: "platform",
        membershipId: membership.membershipId,
        roleCode: (opts.roleCode ?? "superadmin") as "superadmin",
        actorPrincipalId: null,
        createdAt: at,
        updatedAt: at,
        validFrom: at,
      }),
      validTo: opts.validTo ?? null,
    };
    this.principals.set(principal.principalId, principal);
    this.memberships.set(membership.membershipId, membership);
    this.bindings.set(binding.roleBindingId, binding);
  }
}

const clock = () => NOW;

describe("first platform admin bootstrap", () => {
  it("creates an active superadmin with the same records Platform Admin user management builds, and audits it without the email", async () => {
    const stores = new FakeStores();
    const result = await bootstrapFirstPlatformAdmin(input(), stores, clock);

    const principal = buildPlatformAdminPrincipalRecord({
      email: EMAIL,
      displayName: "First Admin",
      status: "active",
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    });
    expect(result).toMatchObject({
      outcome: "created",
      environment: "staging",
      principalId: principal.principalId,
      roleCode: "superadmin",
      maskedEmail: "f…@ops.drts.invalid",
    });
    const stored = stores.principals.get(principal.principalId)!;
    // IAP login provisions from a non-IAP issuer with a control-plane membership.
    expect(stored).toMatchObject({
      issuer: PLATFORM_ADMIN_PLACEHOLDER_ISSUER,
      status: "active",
      email: EMAIL,
    });
    const membership = stores.memberships.get(result.membershipId)!;
    expect(membership).toMatchObject({
      realm: "platform",
      scopeRef: CONTROL_PLANE_SCOPE_REF,
      status: "active",
    });
    expect(stores.bindings.get(result.roleBindingId)).toMatchObject({
      roleCode: "superadmin",
      validTo: null,
      validFrom: NOW.toISOString(),
    });

    expect(stores.audits).toHaveLength(1);
    const audit = stores.audits[0]!;
    expect(audit).toMatchObject({
      auditId: bootstrapAuditId(principal.principalId, "123456789"),
      actorType: "system",
      actorId: "system:first-platform-admin-bootstrap",
      actionName: "bootstrap_first_platform_admin",
      resourceId: principal.principalId,
      requestId: "github-run-123456789",
    });
    expect(audit.newValuesSummary).toMatchObject({
      reason: "Bootstrap the first staging administrator",
      evidenceRef: RUN,
      environment: "staging",
    });
    expect(JSON.stringify(audit)).not.toContain(EMAIL);
    expect(JSON.stringify(result)).not.toContain(EMAIL);
  });

  it("is idempotent for the same email: a retry of the same run writes nothing new", async () => {
    const stores = new FakeStores();
    const first = await bootstrapFirstPlatformAdmin(input(), stores, clock);
    const retry = await bootstrapFirstPlatformAdmin(
      input({ reason: "Retry after an interrupted run" }),
      stores,
      clock,
    );
    expect(retry.outcome).toBe("already_active");
    expect(retry.principalId).toBe(first.principalId);
    expect(retry.auditId).toBe(first.auditId);
    expect(stores.upserts).toBe(1);
    expect(stores.audits).toHaveLength(1);
  });

  it("records a later run for the same email as its own audit row, without writing the identity again", async () => {
    const stores = new FakeStores();
    const first = await bootstrapFirstPlatformAdmin(input(), stores, clock);
    const later = await bootstrapFirstPlatformAdmin(
      input({ evidenceRef: `${RUN}0/attempts/2` }),
      stores,
      clock,
    );
    expect(later.outcome).toBe("already_active");
    expect(later.auditId).not.toBe(first.auditId);
    expect(stores.upserts).toBe(1);
    expect(stores.audits.map((a) => a.requestId)).toEqual([
      "github-run-123456789",
      "github-run-1234567890-2",
    ]);
    expect(stores.audits[1]!.newValuesSummary).toMatchObject({
      outcome: "already_active",
    });
  });

  it("reports the role the existing administrator actually holds", async () => {
    const stores = new FakeStores();
    stores.seedAdmin(EMAIL, { roleCode: "platform_admin" });
    const result = await bootstrapFirstPlatformAdmin(input(), stores, clock);
    expect(result).toMatchObject({
      outcome: "already_active",
      roleCode: "platform_admin",
    });
    expect(stores.upserts).toBe(0);
  });

  it.each(["superadmin", "platform_admin", "admin", "security_admin"])(
    "refuses when another active platform administrator holds %s",
    async (roleCode) => {
      const stores = new FakeStores();
      stores.seedAdmin("someone.else@ops.drts.invalid", { roleCode });
      await expect(
        bootstrapFirstPlatformAdmin(input(), stores, clock),
      ).rejects.toMatchObject({ code: "FIRST_ADMIN_ALREADY_EXISTS" });
      expect(stores.upserts).toBe(0);
      expect(stores.audits).toHaveLength(0);
    },
  );

  it("runs the check and the write inside the store's exclusive lock", async () => {
    const stores = new FakeStores();
    const events: string[] = [];
    const original = stores.identity.listMembershipsByScope;
    stores.identity.listMembershipsByScope = async (...args) => {
      events.push("check");
      return original(...args);
    };
    const result = await bootstrapFirstPlatformAdmin(
      input(),
      {
        identity: stores.identity,
        audit: stores.audit,
        withExclusiveLock: async (work) => {
          events.push("lock");
          try {
            return await work();
          } finally {
            events.push("unlock");
          }
        },
      },
      clock,
    );
    expect(result.outcome).toBe("created");
    expect(events).toEqual(["lock", "check", "unlock"]);
    expect(stores.upserts).toBe(1);
  });

  it("ignores accounts that cannot log in: seeded migration_pending, suspended, expired, non-admin role and non-control-plane scope", async () => {
    const stores = new FakeStores();
    stores.seedAdmin("seed@platform.drts", {
      principalStatus: "migration_pending",
      membershipStatus: "migration_pending",
    });
    stores.seedAdmin("gone@ops.drts.invalid", { principalStatus: "suspended" });
    stores.seedAdmin("expired@ops.drts.invalid", {
      validTo: "2026-11-02T00:00:00.000Z",
    });
    stores.seedAdmin("viewer@ops.drts.invalid", { roleCode: "viewer" });
    stores.seedAdmin("root@platform.drts", { scopeRef: "platform:root" });
    const result = await bootstrapFirstPlatformAdmin(input(), stores, clock);
    expect(result.outcome).toBe("created");
  });

  it("does not reactivate a suspended or disabled principal with the same email", async () => {
    const stores = new FakeStores();
    stores.seedAdmin(EMAIL, { principalStatus: "suspended" });
    await expect(
      bootstrapFirstPlatformAdmin(input(), stores, clock),
    ).rejects.toMatchObject({ code: "PRINCIPAL_NOT_ELIGIBLE" });
    expect(stores.upserts).toBe(0);
  });

  it("does not reactivate a suspended platform membership of an otherwise active principal", async () => {
    const stores = new FakeStores();
    stores.seedAdmin(EMAIL, { membershipStatus: "suspended" });
    await expect(
      bootstrapFirstPlatformAdmin(input(), stores, clock),
    ).rejects.toMatchObject({ code: "PRINCIPAL_NOT_ELIGIBLE" });
    expect(stores.upserts).toBe(0);
    expect(stores.audits).toHaveLength(0);
  });

  it("fails without an audit row if the store does not persist an active identity", async () => {
    const stores = new FakeStores();
    stores.persistStatus = "invited";
    await expect(
      bootstrapFirstPlatformAdmin(input(), stores, clock),
    ).rejects.toMatchObject({ code: "PERSISTENCE_NOT_ACTIVE" });
    expect(stores.audits).toHaveLength(0);
  });
});

describe("first platform admin bootstrap input", () => {
  const env = {
    DRTS_ENV: "staging",
    BOOTSTRAP_ADMIN_EMAIL: "  First.Admin@Ops.DRTS.invalid ",
    BOOTSTRAP_REASON: "Bootstrap the first staging administrator",
    BOOTSTRAP_EVIDENCE_REF: RUN,
  };

  it("normalizes the email and defaults the display name", () => {
    expect(readFirstPlatformAdminBootstrapInput(env)).toEqual({
      email: EMAIL,
      displayName: "first.admin",
      reason: "Bootstrap the first staging administrator",
      evidenceRef: RUN,
      environment: "staging",
    });
  });

  it.each([
    [{ DRTS_ENV: "development" }, "DRTS_ENV"],
    [{ DRTS_ENV: undefined }, "DRTS_ENV"],
    [{ BOOTSTRAP_ADMIN_EMAIL: "a@b.c,d@e.f" }, "BOOTSTRAP_ADMIN_EMAIL"],
    [{ BOOTSTRAP_ADMIN_EMAIL: "" }, "BOOTSTRAP_ADMIN_EMAIL"],
    [{ BOOTSTRAP_REASON: "short" }, "BOOTSTRAP_REASON"],
    [
      { BOOTSTRAP_REASON: "grant admin to first.admin@ops.drts.invalid" },
      "BOOTSTRAP_REASON",
    ],
    [
      {
        BOOTSTRAP_EVIDENCE_REF:
          "https://github.com/someone/fork/actions/runs/1",
      },
      "BOOTSTRAP_EVIDENCE_REF",
    ],
    [{ BOOTSTRAP_EVIDENCE_REF: "" }, "BOOTSTRAP_EVIDENCE_REF"],
  ])("rejects %j", (override, field) => {
    let caught: unknown;
    try {
      readFirstPlatformAdminBootstrapInput({ ...env, ...override });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FirstPlatformAdminBootstrapError);
    expect((caught as FirstPlatformAdminBootstrapError).code).toBe(
      "INVALID_INPUT",
    );
    expect((caught as Error).message).toContain(field);
    expect((caught as Error).message).not.toContain("first.admin@");
  });

  it("masks addresses to the first character and domain", () => {
    expect(maskEmail(EMAIL)).toBe("f…@ops.drts.invalid");
  });

  it("derives a stable RFC 4122-shaped audit id per principal and run", () => {
    const id = bootstrapAuditId("principal_platform_user_abc", "42");
    expect(id).toBe(bootstrapAuditId("principal_platform_user_abc", "42"));
    expect(id).not.toBe(bootstrapAuditId("principal_platform_user_abc", "43"));
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});
