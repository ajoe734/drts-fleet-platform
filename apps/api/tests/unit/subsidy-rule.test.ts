import { Reflector } from "@nestjs/core";
import { afterAll, describe, expect, it } from "vitest";
import {
  BootstrapAuthGuard,
  extractBootstrapRequestIdentity,
} from "../../src/common/auth";
import { DatabaseService } from "../../src/common/db";
import { AuditLogRepository } from "../../src/modules/audit-notification/audit-log.repository";
import { SubsidyRuleController } from "../../src/modules/subsidy-rule/subsidy-rule.controller";
import { SubsidyRuleRepository } from "../../src/modules/subsidy-rule/subsidy-rule.repository";

const headers = {
  "x-actor-type": "platform_admin",
  "x-actor-id": "principal_subsidy_admin",
  "x-realm": "platform",
};
const identity = extractBootstrapRequestIdentity(headers, {
  allowAnonymous: false,
})!;
const start = "2026-12-15T00:00:00+08:00";
const end = "2027-01-01T00:00:00+08:00";
const period = { effectiveFrom: start, effectiveTo: end };
const db = new DatabaseService();
const audit = new AuditLogRepository(db);
const api = new SubsidyRuleController(new SubsidyRuleRepository(db, audit));
afterAll(() => db.onModuleDestroy());

describe("platform subsidy rules", () => {
  it.each([
    ["GET", "", "list"],
    ["GET", "/versions", "versions"],
    ["POST", "", "create"],
    ["PATCH", "/1", "update"],
    ["DELETE", "/1?revision=1", "delete"],
    ["POST", "/1/publish", "publish"],
  ] as const)(
    "applies the real platform-admin policy for %s %s",
    async (method, path, handler) => {
      const guard = new BootstrapAuthGuard(new Reflector());
      async function authorize(actor: Record<string, string>) {
        const request = {
          headers: actor,
          method,
          url: "/api/platform-admin/subsidy-rules" + path,
        };
        return guard.canActivate({
          switchToHttp: () => ({ getRequest: () => request }),
          getHandler: () => SubsidyRuleController.prototype[handler],
          getClass: () => SubsidyRuleController,
        } as never);
      }
      await expect(authorize(headers)).resolves.toBe(true);
      await expect(
        authorize({
          ...headers,
          "x-actor-type": "tenant_admin",
          "x-realm": "tenant",
          "x-tenant-id": "other",
        }),
      ).rejects.toMatchObject({ code: "AUTH_REALM_DENIED" });
      if (method !== "GET") {
        await expect(
          authorize({ ...headers, "x-scopes": "foundation:read" }),
        ).rejects.toMatchObject({ code: "AUTH_SCOPE_DENIED" });
      }
    },
  );

  it.each([
    { ...period, kind: "wheelchair" },
    { ...period, percentage: 12 },
    { ...period, amountMinor: 180 },
    { ...period, effectiveFrom: "2026-12-15T00:00" },
    { ...period, effectiveFrom: "2026-02-30T01:00:00Z" },
    { ...period, effectiveFrom: end },
    { ...period, effectiveTo: "2026-12-14T16:00:00Z" },
    { ...period, effectiveTo: "2026-12-14T15:59:59Z" },
  ])("rejects unsupported policies or invalid periods %j", async (input) => {
    await expect(api.create(input)).rejects.toMatchObject({
      code: "SUBSIDY_INVALID_COMMAND",
    });
    await expect(
      api.update("1", { ...input, revision: 1 }),
    ).rejects.toMatchObject({ code: "SUBSIDY_INVALID_COMMAND" });
  });

  it("requires the real administrator, a revision and a nonblank reason", async () => {
    for (const actor of [
      null,
      { ...identity, actorId: " " },
      { ...identity, realm: "tenant" as const },
    ]) {
      await expect(
        api.publish("1", { revision: 1, reason: "approval" }, actor),
      ).rejects.toMatchObject({ code: "SUBSIDY_ADMIN_REQUIRED" });
    }
    for (const command of [
      { reason: "approval" },
      { revision: 1, reason: " \t " },
      { revision: 1, reason: "approval", publishedBy: "someone" },
    ]) {
      await expect(api.publish("1", command, identity)).rejects.toMatchObject({
        code: "SUBSIDY_INVALID_COMMAND",
      });
    }
    await expect(api.delete("1", "1abc")).rejects.toMatchObject({
      code: "SUBSIDY_INVALID_VERSION",
    });
  });

  it("refuses valid requests without durable audit storage instead of serving demo data", async () => {
    const unavailable = new SubsidyRuleController(
      new SubsidyRuleRepository(db, new AuditLogRepository()),
    );
    const failure = { status: 503, code: "SUBSIDY_STORAGE_UNAVAILABLE" };
    await expect(unavailable.list()).rejects.toMatchObject(failure);
    await expect(unavailable.versions()).rejects.toMatchObject(failure);
    await expect(unavailable.create(period)).rejects.toMatchObject(failure);
    await expect(
      unavailable.update("1", { revision: 1, effectiveFrom: start }),
    ).rejects.toMatchObject(failure);
    await expect(unavailable.delete("1", "1")).rejects.toMatchObject(failure);
    await expect(
      unavailable.publish("1", { revision: 1, reason: "approval" }, identity),
    ).rejects.toMatchObject(failure);
  });
});

// Hosted API unit shards apply the formal migrations including V0150.
// Keep fixtures and append-only audit records inside one rollback boundary.
it.skipIf(!process.env.DATABASE_URL)(
  "publishes disjoint immutable versions and the matching audit atomically",
  async () => {
    const rollback = new Error("roll back subsidy test data");
    const stale = { code: "SUBSIDY_DRAFT_CHANGED" };
    const reason = "  Platform-funded promotion  ";
    await expect(
      db.withTransaction(async () => {
        const original = (await api.create({ effectiveFrom: start })).data;
        const version = String(original.version);
        expect(original).toMatchObject({ status: "draft", effectiveTo: null });
        const edited = (
          await api.update(version, { ...period, revision: original.revision })
        ).data;
        expect(edited.effectiveFrom).toBe("2026-12-14T16:00:00.000Z");
        expect((await api.list()).data.items).toContainEqual(edited);
        expect((await api.versions()).data.items).not.toContainEqual(edited);
        await expect(
          api.publish(
            version,
            { reason, revision: original.revision },
            identity,
          ),
        ).rejects.toMatchObject(stale);
        await expect(
          api.delete(version, String(original.revision)),
        ).rejects.toMatchObject(stale);

        const approval = { reason, revision: edited.revision };
        // V0009 limits audit request_id to varchar(100). A rejected audit
        // insert must roll the UPDATE back and leave the same draft editable.
        await expect(
          api.publish(version, approval, identity, "x".repeat(101)),
        ).rejects.toMatchObject({ code: "22001" });
        expect((await api.list()).data.items).toContainEqual(edited);
        const published = (
          await api.publish(version, approval, identity, "trace-rule")
        ).data;
        expect(published).toMatchObject({
          status: "published",
          publishedBy: identity.actorId,
          publishReason: reason.trim(),
        });
        expect(await audit.findById(published.auditId)).toMatchObject({
          actorId: identity.actorId,
          resourceId: version,
          requestId: "trace-rule",
          newValuesSummary: published,
        });
        await expect(
          api.update(version, { ...period, revision: edited.revision }),
        ).rejects.toMatchObject(stale);
        await expect(
          api.delete(version, String(edited.revision)),
        ).rejects.toMatchObject(stale);
        await expect(
          api.publish(version, approval, identity),
        ).rejects.toMatchObject(stale);

        const next = (await api.create({ effectiveFrom: end })).data;
        const open = (
          await api.publish(
            String(next.version),
            { revision: next.revision, reason },
            identity,
          )
        ).data;
        const overlap = (
          await api.create({ effectiveFrom: "2026-12-31T15:59:59Z" })
        ).data;
        await expect(
          api.publish(
            String(overlap.version),
            { revision: overlap.revision, reason },
            identity,
          ),
        ).rejects.toMatchObject({ code: "SUBSIDY_PERIOD_OVERLAP" });
        expect(
          (await api.delete(String(overlap.version), String(overlap.revision)))
            .data,
        ).toEqual(overlap);
        expect((await api.list()).data.items).not.toContainEqual(overlap);
        expect((await api.versions()).data.items).toEqual([open, published]);
        // Probe the migration guard independently of the repository's draft
        // predicate. The nested transaction contains the expected PG error.
        await expect(
          db.withTransaction((client) =>
            client.query(
              "UPDATE billing.subsidy_rules SET publish_reason = 'tampered' WHERE version = $1",
              [published.version],
            ),
          ),
        ).rejects.toMatchObject({ code: "23514" });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  },
);
