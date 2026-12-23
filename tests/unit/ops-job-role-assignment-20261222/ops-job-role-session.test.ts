import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPS_JOB_ROLES } from "@drts/contracts";
import { AUTH_SCOPE_PRESETS } from "../../../apps/api/src/common/auth/auth.constants";
import { describeOpsRevenueExport } from "../../../apps/api/src/modules/reporting-filing/ops-revenue-export";
import { buildOpsShellNav } from "../../../apps/ops-console-web/lib/ops-shell-nav";
import { createFixture, platformActor, stubAuthEnvironment } from "./fixture";

beforeEach(stubAuthEnvironment);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const showsApprovals = (roles: string[]) =>
  buildOpsShellNav("en", roles).some(
    (item) => "href" in item && item.href === "/approval-requests",
  );

describe("Ops job roles reach every session-issuing login path", () => {
  it.each(OPS_JOB_ROLES)("carries %s through IAP and proxy", async (role) => {
    const f = await createFixture();
    const updated = await f.update({ opsJobRoles: { assign: [role] } });
    expect(updated).toMatchObject({
      roleCode: "operator",
      opsJobRoles: [{ roleCode: role, validTo: null }],
    });
    expect((await f.findUser()).opsJobRoles).toEqual(updated.opsJobRoles);

    const proxy = await f.sessionIdentity((await f.proxySession()).token);
    const iapSession = await f.sessionIdentity((await f.iapSession()).token);
    const iapRequest = await f.iapRequest();
    for (const identity of [proxy, iapSession, iapRequest]) {
      expect(identity).toMatchObject({ actorType: "ops_user", realm: "ops" });
      expect([...identity.roles].sort()).toEqual(["ops_user", role].sort());
      expect([...identity.scopes].sort()).toEqual(
        [...AUTH_SCOPE_PRESETS.ops_user].sort(),
      );
      expect(showsApprovals(identity.roles)).toBe(
        ["ops_approval_triage", "ops_compliance", "ops_manager"].includes(role),
      );
      expect(describeOpsRevenueExport(identity).enabled).toBe(
        ["ops_finance_reviewer", "ops_manager"].includes(role),
      );
    }
  });

  it("leaves an ordinary operator login unchanged", async () => {
    const f = await createFixture();
    expect(f.user.opsJobRoles).toEqual([]);
    const proxy = await f.proxySession();
    const iap = await f.iapSession();
    for (const session of [proxy, iap]) {
      expect(session.expiresIn).toBe("8h");
      const identity = await f.sessionIdentity(session.token);
      expect(identity.roles).toEqual(["ops_user"]);
      expect(showsApprovals(identity.roles)).toBe(false);
      expect(describeOpsRevenueExport(identity).enabled).toBe(false);
    }
  });

  it("enables the revenue export on assignment and disables it on removal", async () => {
    const f = await createFixture();
    await f.update({
      opsJobRoles: { assign: ["ops_finance_reviewer", "ops_manager"] },
    });
    const sessions = [await f.proxySession(), await f.iapSession()];
    for (const { token } of sessions)
      expect(describeOpsRevenueExport(await f.sessionIdentity(token))).toEqual({
        action: "export",
        riskLevel: "medium",
        enabled: true,
      });
    await f.update({
      opsJobRoles: { remove: ["ops_finance_reviewer", "ops_manager"] },
    });
    for (const { token } of sessions)
      expect(await f.jwt.verifyAccessToken(token)).toBeNull();
    for (const identity of [
      await f.sessionIdentity((await f.proxySession()).token),
      await f.sessionIdentity((await f.iapSession()).token),
      await f.iapRequest(),
    ])
      expect(describeOpsRevenueExport(identity)).toMatchObject({
        enabled: false,
        disabledReasonCode: "ops_revenue_role_required",
      });
  });

  it("invalidates an issued token by token version alone when a role is removed", async () => {
    const f = await createFixture();
    await f.update({ opsJobRoles: { assign: ["ops_manager"] } });
    const { token } = await f.proxySession();
    const binding = (
      await f.repository.findRoleBindingsByMembershipId(f.user.userId)
    ).find((candidate) => candidate.roleCode === "ops_manager")!;
    const now = new Date(Date.now() + 5).toISOString();
    // No session revocation here: only the stored binding row changes.
    await f.repository.ensureRoleBindingRecord({
      ...binding,
      validTo: now,
      updatedAt: now,
    });
    expect(await f.jwt.verifyAccessToken(token)).toBeNull();
  });

  it("ends a session no later than the role it carries", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = await createFixture();
    const validTo = new Date(Date.now() + 60 * 60_000).toISOString();
    await f.update({ opsJobRoles: { assign: ["ops_manager"], validTo } });
    const sessions = [await f.proxySession(), await f.iapSession()];
    for (const { token, expiresIn } of sessions) {
      expect(expiresIn).toMatch(/^3(600|5\d\d)s$/);
      expect((await f.sessionIdentity(token)).roles).toContain("ops_manager");
    }
    vi.setSystemTime(Date.parse(validTo) + 1);
    for (const { token } of sessions)
      expect(await f.jwt.verifyAccessToken(token)).toBeNull();
    const next = await f.proxySession();
    expect(next.expiresIn).toBe("8h");
    expect((await f.sessionIdentity(next.token)).roles).toEqual(["ops_user"]);
    expect((await f.iapRequest()).roles).toEqual(["ops_user"]);
    expect((await f.findUser()).opsJobRoles).toEqual([]);
  });
});

describe("Ops job role assignment authority", () => {
  it.each([
    ["viewer", platformActor(["viewer"])],
    ["security_admin", platformActor(["security_admin"])],
    [
      "an Ops manager",
      platformActor(["ops_user", "ops_manager"], {
        actorType: "ops_user",
        realm: "ops",
      }),
    ],
    [
      "a non-platform realm claiming admin",
      platformActor(["admin"], { realm: "tenant", actorType: "tenant_admin" }),
    ],
  ])("rejects assignment and removal by %s", async (_label, actor) => {
    const f = await createFixture();
    await expect(
      f.update({ opsJobRoles: { assign: ["ops_manager"] } }, actor),
    ).rejects.toMatchObject({ code: "OPS_JOB_ROLE_ADMIN_REQUIRED" });
    await f.update({ opsJobRoles: { assign: ["ops_manager"] } });
    await expect(
      f.update({ opsJobRoles: { remove: ["ops_manager"] } }, actor),
    ).rejects.toMatchObject({ code: "OPS_JOB_ROLE_ADMIN_REQUIRED" });
    // Leaving the operator role would end the job role, so it needs the same.
    await expect(f.update({ roleCode: "viewer" }, actor)).rejects.toMatchObject(
      { code: "OPS_JOB_ROLE_ADMIN_REQUIRED" },
    );
    expect((await f.findUser()).opsJobRoles).toHaveLength(1);
  });

  it.each(["superadmin", "admin", "platform_admin"])(
    "accepts %s, requires a reason and audits both directions",
    async (role) => {
      const f = await createFixture();
      const actor = platformActor([role]);
      await expect(
        f.update(
          { reason: " ", opsJobRoles: { assign: ["ops_manager"] } },
          actor,
        ),
      ).rejects.toThrow();
      await f.update(
        { reason: "取得月結權限", opsJobRoles: { assign: ["ops_manager"] } },
        actor,
      );
      await f.update(
        { reason: "調離職務", opsJobRoles: { remove: ["ops_manager"] } },
        actor,
      );
      const held = [expect.objectContaining({ roleCode: "ops_manager" })];
      const logs = f.audit
        .getAuditLogsSnapshot()
        .filter((log) => log.actionName === "update_platform_admin_user_role");
      expect(
        logs.find((log) => log.newValuesSummary?.reason === "取得月結權限"),
      ).toMatchObject({
        actorId: actor.actorId,
        oldValuesSummary: { opsJobRoles: [] },
        newValuesSummary: { opsJobRoles: held },
      });
      expect(
        logs.find((log) => log.newValuesSummary?.reason === "調離職務"),
      ).toMatchObject({
        oldValuesSummary: { opsJobRoles: held },
        newValuesSummary: { opsJobRoles: [] },
      });
    },
  );

  it("changes only the listed roles and reuses one row per role", async () => {
    const f = await createFixture();
    await f.update({
      opsJobRoles: { assign: ["ops_dispatcher", "ops_compliance"] },
    });
    await f.update({ opsJobRoles: { remove: ["ops_dispatcher"] } });
    const again = await f.update({
      opsJobRoles: { assign: ["ops_dispatcher"] },
    });
    expect(again.opsJobRoles?.map((held) => held.roleCode)).toEqual([
      "ops_dispatcher",
      "ops_compliance",
    ]);
    expect(
      await f.repository.findRoleBindingsByMembershipId(f.user.userId),
    ).toHaveLength(3);
  });

  it("does not bring job roles back after the account leaves and rejoins operator", async () => {
    const f = await createFixture();
    await f.update({ opsJobRoles: { assign: ["ops_manager"] } });
    await f.update({ roleCode: "viewer" });
    expect((await f.update({})).opsJobRoles).toEqual([]);
  });

  it.each([
    [{ assign: ["ops_observer"] }, "OPS_JOB_ROLE_INVALID"],
    [{ assign: ["superadmin"] }, "OPS_JOB_ROLE_INVALID"],
    [
      { assign: ["ops_manager"], remove: ["ops_manager"] },
      "OPS_JOB_ROLE_INVALID",
    ],
    [
      { assign: ["ops_manager"], validTo: "2020-01-01T00:00:00Z" },
      "OPS_JOB_ROLE_VALID_TO_INVALID",
    ],
  ])("rejects malformed change %j", async (opsJobRoles, code) => {
    const f = await createFixture();
    await expect(
      f.update({ opsJobRoles: opsJobRoles as never }),
    ).rejects.toMatchObject({ code });
  });

  it("refuses platform accounts", async () => {
    const f = await createFixture();
    const admin = (await f.service.listPlatformAdminUsers()).find(
      (user) => user.canonicalRealm === "platform",
    )!;
    await expect(
      f.service.updatePlatformAdminUserRole(
        admin.userId,
        {
          roleCode: "operator",
          reason: "wrong realm",
          opsJobRoles: { assign: ["ops_manager"] },
        },
        undefined,
        "principal_platform_admin_default",
        platformActor(["superadmin"]),
      ),
    ).rejects.toMatchObject({ code: "OPS_JOB_ROLE_ACCOUNT_INELIGIBLE" });
  });
});

describe("ops_observer never holds a job role", () => {
  it("cannot be assigned one", async () => {
    const f = await createFixture();
    await f.addBinding("ops_observer");
    await expect(
      f.update({ opsJobRoles: { assign: ["ops_manager"] } }),
    ).rejects.toMatchObject({ code: "OPS_JOB_ROLE_ACCOUNT_INELIGIBLE" });
  });

  it("loses a stored one at login on both paths", async () => {
    const f = await createFixture();
    await f.update({ opsJobRoles: { assign: ["ops_manager"] } });
    await f.addBinding("ops_observer");
    const proxy = await f.sessionIdentity((await f.proxySession()).token);
    for (const identity of [proxy, await f.iapRequest()]) {
      expect(identity.roles).not.toContain("ops_manager");
      expect(describeOpsRevenueExport(identity).enabled).toBe(false);
    }
  });
});
