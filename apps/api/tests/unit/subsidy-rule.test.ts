import { Reflector } from "@nestjs/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  BootstrapAuthGuard,
  extractBootstrapRequestIdentity,
} from "../../src/common/auth";
import { DatabaseService } from "../../src/common/db";
import {
  IdempotencyRepository,
  IdempotencyService,
} from "../../src/common/idempotency";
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
function controller(log = audit) {
  const idempotency = new IdempotencyService(new IdempotencyRepository(db));
  return new SubsidyRuleController(
    new SubsidyRuleRepository(db, log, idempotency),
  );
}
const api = controller();
// Only the HTTP response is a spy. All writes go through production repositories.
const response = () => ({ status: vi.fn(), setHeader: vi.fn() });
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
    await expect(
      api.create(input, identity, response(), "invalid"),
    ).rejects.toMatchObject({
      code: "SUBSIDY_INVALID_COMMAND",
    });
    await expect(
      api.update(
        "1",
        { ...input, revision: 1 },
        identity,
        response(),
        "invalid",
      ),
    ).rejects.toMatchObject({ code: "SUBSIDY_INVALID_COMMAND" });
  });

  it("rejects missing or non-platform administrators before any command can replay", async () => {
    for (const actor of [
      null,
      { ...identity, actorId: " " },
      { ...identity, realm: "tenant" as const },
      { ...identity, actorType: "tenant_admin" as const },
    ]) {
      await expect(
        api.create(period, actor, response(), "attempt"),
      ).rejects.toMatchObject({ code: "SUBSIDY_ADMIN_REQUIRED" });
      await expect(
        api.update(
          "1",
          { ...period, revision: 1 },
          actor,
          response(),
          "attempt",
        ),
      ).rejects.toMatchObject({ code: "SUBSIDY_ADMIN_REQUIRED" });
      await expect(
        api.publish(
          "1",
          { revision: 1, reason: "approval" },
          actor,
          response(),
          "attempt",
        ),
      ).rejects.toMatchObject({ code: "SUBSIDY_ADMIN_REQUIRED" });
    }
  });

  it("requires a revision and a nonblank reason", async () => {
    for (const command of [
      { reason: "approval" },
      { revision: 1, reason: " \t " },
      { revision: 1, reason: "approval", publishedBy: "someone" },
    ]) {
      await expect(
        api.publish("1", command, identity, response(), "invalid"),
      ).rejects.toMatchObject({
        code: "SUBSIDY_INVALID_COMMAND",
      });
    }
    await expect(api.delete("1", "1abc")).rejects.toMatchObject({
      code: "SUBSIDY_INVALID_VERSION",
    });
  });

  it("refuses valid requests without durable audit storage instead of serving demo data", async () => {
    const unavailable = controller(new AuditLogRepository());
    const failure = { status: 503, code: "SUBSIDY_STORAGE_UNAVAILABLE" };
    await expect(unavailable.list()).rejects.toMatchObject(failure);
    await expect(unavailable.versions()).rejects.toMatchObject(failure);
    await expect(
      unavailable.create(period, identity, response(), "create"),
    ).rejects.toMatchObject(failure);
    await expect(
      unavailable.update(
        "1",
        { revision: 1, effectiveFrom: start },
        identity,
        response(),
        "edit",
      ),
    ).rejects.toMatchObject(failure);
    await expect(unavailable.delete("1", "1")).rejects.toMatchObject(failure);
    await expect(
      unavailable.publish(
        "1",
        { revision: 1, reason: "approval" },
        identity,
        response(),
        "publish",
      ),
    ).rejects.toMatchObject(failure);
  });
});

// Hosted API unit shards apply the formal migrations including V0150.
// Keep fixtures and append-only audit records inside one rollback boundary.
it.skipIf(!process.env.DATABASE_URL)(
  "deduplicates draft creation by administrator, path and key across repository instances",
  async () => {
    const rollback = new Error("roll back retry test data");
    await expect(
      db.withTransaction(async () => {
        const before = (await api.list()).data.items.length;
        await expect(
          api.create(period, identity, response()),
        ).rejects.toMatchObject({
          status: 400,
          code: "IDEMPOTENCY_KEY_REQUIRED",
        });
        const key = "draft-attempt";
        const first = response();
        const draft = (await api.create(period, identity, first, key)).data;
        expect(first.status).toHaveBeenCalledWith(201);
        expect(first.setHeader).not.toHaveBeenCalled();
        const retry = response();
        const replay = await controller().create(period, identity, retry, key);
        expect(replay.data).toEqual(draft);
        expect(retry.status).toHaveBeenCalledWith(201);
        expect(retry.setHeader).toHaveBeenCalledWith(
          "x-idempotent-replay",
          "true",
        );
        await expect(
          api.create({ effectiveFrom: end }, identity, response(), key),
        ).rejects.toMatchObject({
          status: 409,
          code: "IDEMPOTENCY_KEY_REUSED",
        });
        const other = { ...identity, actorId: "other_subsidy_admin" };
        const separate = await api.create(period, other, response(), key);
        expect(separate.data.version).not.toBe(draft.version);
        expect((await api.list()).data.items).toHaveLength(before + 2);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  },
);

it.skipIf(!process.env.DATABASE_URL)(
  "publishes disjoint immutable versions and the matching audit atomically",
  async () => {
    const rollback = new Error("roll back subsidy test data");
    const stale = { code: "SUBSIDY_DRAFT_CHANGED" };
    const reason = "  Platform-funded promotion  ";
    await expect(
      db.withTransaction(async () => {
        const key = "rule-attempt";
        const original = (
          await api.create({ effectiveFrom: start }, identity, response(), key)
        ).data;
        const version = String(original.version);
        expect(original).toMatchObject({ status: "draft", effectiveTo: null });
        const edit = { ...period, revision: original.revision };
        const edited = (
          await api.update(version, edit, identity, response(), key)
        ).data;
        const retryEdit = response();
        const replayEdit = await controller().update(
          version,
          edit,
          identity,
          retryEdit,
          key,
        );
        expect(replayEdit.data).toEqual(edited);
        expect(retryEdit.status).toHaveBeenCalledWith(200);
        expect(retryEdit.setHeader).toHaveBeenCalledWith(
          "x-idempotent-replay",
          "true",
        );
        await expect(
          api.update(version, edit, identity, response(), "new-edit"),
        ).rejects.toMatchObject(stale);
        expect(edited.effectiveFrom).toBe("2026-12-14T16:00:00.000Z");
        expect((await api.list()).data.items).toContainEqual(edited);
        expect((await api.versions()).data.items).not.toContainEqual(edited);
        await expect(
          api.publish(
            version,
            { reason, revision: original.revision },
            identity,
            response(),
            "stale",
          ),
        ).rejects.toMatchObject(stale);
        await expect(
          api.delete(version, String(original.revision)),
        ).rejects.toMatchObject(stale);

        const approval = { reason, revision: edited.revision };
        await expect(
          api.publish(version, approval, identity, response(), " "),
        ).rejects.toMatchObject({
          status: 400,
          code: "IDEMPOTENCY_KEY_REQUIRED",
        });
        // V0009 limits audit request_id to varchar(100). A rejected audit
        // insert must roll back the UPDATE and allow retry with the same key.
        await expect(
          api.publish(
            version,
            approval,
            identity,
            response(),
            key,
            "x".repeat(101),
          ),
        ).rejects.toMatchObject({ code: "22001" });
        expect((await api.list()).data.items).toContainEqual(edited);
        const published = (
          await api.publish(
            version,
            approval,
            identity,
            response(),
            key,
            "trace-rule",
          )
        ).data;
        expect(published).toMatchObject({
          status: "published",
          publishedBy: identity.actorId,
          publishReason: reason.trim(),
        });
        const retry = response();
        const replay = await controller().publish(
          version,
          approval,
          identity,
          retry,
          key,
          "trace-retry",
        );
        expect(replay.data).toEqual(published);
        expect(retry.setHeader).toHaveBeenCalledWith(
          "x-idempotent-replay",
          "true",
        );
        await expect(
          api.publish(
            version,
            { ...approval, reason: "changed" },
            identity,
            response(),
            key,
          ),
        ).rejects.toMatchObject({
          status: 409,
          code: "IDEMPOTENCY_KEY_REUSED",
        });
        expect(await audit.findById(published.auditId)).toMatchObject({
          actorId: identity.actorId,
          resourceId: version,
          requestId: "trace-rule",
          newValuesSummary: published,
        });
        await expect(
          api.update(
            version,
            { ...period, revision: edited.revision },
            identity,
            response(),
            "after-publish",
          ),
        ).rejects.toMatchObject(stale);
        await expect(
          api.delete(version, String(edited.revision)),
        ).rejects.toMatchObject(stale);
        await expect(
          api.publish(
            version,
            approval,
            identity,
            response(),
            "another-attempt",
          ),
        ).rejects.toMatchObject(stale);

        const next = (
          await api.create({ effectiveFrom: end }, identity, response(), "next")
        ).data;
        const open = (
          await api.publish(
            String(next.version),
            { revision: next.revision, reason },
            identity,
            response(),
            key,
          )
        ).data;
        const overlap = (
          await api.create(
            { effectiveFrom: "2026-12-31T15:59:59Z" },
            identity,
            response(),
            "overlap",
          )
        ).data;
        await expect(
          api.publish(
            String(overlap.version),
            { revision: overlap.revision, reason },
            identity,
            response(),
            key,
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
