import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { PlatformAdminTenantRecord as Tenant } from "@drts/contracts";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import {
  PlatformAdminRepository,
  type PersistPlatformAdminChanges,
} from "../../../apps/api/src/modules/platform-admin/platform-admin.repository";
import { TenantsController } from "../../../apps/api/src/modules/platform-admin/tenants.controller";
import { TenantsService } from "../../../apps/api/src/modules/platform-admin/tenants.service";
import { PlatformTenantGovernanceController } from "../../../apps/api/src/modules/platform-admin/tenant-governance.controller";
import { PlatformTenantGovernanceService } from "../../../apps/api/src/modules/platform-admin/tenant-governance.service";
import { TenantPartnerService } from "../../../apps/api/src/modules/tenant-partner/tenant-partner.service";

// Each service has a separate snapshot. Only the committed rows are shared.
class SharedRows extends PlatformAdminRepository {
  constructor(private readonly rows: Map<string, Tenant>) {
    super();
  }
  override isEnabled() {
    return true;
  }
  override async loadState() {
    return {
      platformTenants: await this.readPlatformTenants(),
      publicInfoVersions: [],
      placardVersions: [],
      platformAdapters: [],
    };
  }
  override async persistChanges(changes: PersistPlatformAdminChanges) {
    for (const t of changes.platformTenants ?? [])
      this.rows.set(t.id, structuredClone(t));
  }
  override async readPlatformTenants(id?: string) {
    return structuredClone(
      [...this.rows.values()].filter((t) => id === undefined || t.id === id),
    );
  }
  override async writePlatformTenant(t: Tenant, prior: Tenant | null) {
    if (!isDeepStrictEqual(this.rows.get(t.id) ?? null, prior)) return false;
    this.rows.set(t.id, structuredClone(t));
    return true;
  }
}
const changes = {
  quotas: { activeDrivers: 37, monthlyBookings: 731, monthlyApiCalls: 32000 },
  enabledModules: ["enterprise_dispatch", "billing", "reporting", "webhooks"],
} as const;
async function session(repo: PlatformAdminRepository) {
  const audit = new AuditNotificationService();
  const service = new TenantsService(audit, repo);
  await service.onModuleInit();
  const api = new TenantsController(service);
  return { api, service, audit, repo };
}
async function fixture() {
  const rows = new Map<string, Tenant>();
  const open = () => session(new SharedRows(rows));
  const first = await open();
  const a = (
    await first.api.create({ name: "Synthetic Alpha", code: "trial-alpha" })
  ).data;
  const b = (
    await first.api.create({ name: "Synthetic Beta", code: "trial-beta" })
  ).data;
  const second = await open();
  const writer = () =>
    first.api.updateSettings(a.id, {
      quotas: changes.quotas,
      enabledModules: [...changes.enabledModules],
    });
  return { first, second, a, b, writer, open };
}
describe("C102 tenant state across platform services", () => {
  it("does not overwrite a peer's edits when two instances bootstrap an empty store", async () => {
    const rows = new Map<string, Tenant>();
    const lagging = new SharedRows(rows);
    const empty = await lagging.loadState();
    const peer = await session(new SharedRows(rows));
    const seed = peer.service.get("tenant-demo-001");
    const paused = (await peer.api.suspend(seed.id)).data;
    // The other instance's initial SELECT preceded the peer's insert and edit.
    vi.spyOn(lagging, "loadState").mockResolvedValueOnce(empty);
    const reader = await session(lagging);
    expect(reader.service.get(seed.id)).toEqual(paused);
    expect((await reader.api.getTenant(seed.id)).data).toEqual(paused);
  });

  it("reads new rows, quotas, modules and suspension in list, detail and governance without a restart", async () => {
    const { a, b, first, second, writer } = await fixture();
    const c = (
      await first.api.create({ name: "Synthetic Third", code: "trial-third" })
    ).data;
    await writer();
    const paused = (await first.api.suspend(a.id)).data;
    expect((await second.api.list()).data.items).toEqual(
      expect.arrayContaining([paused, b, c]),
    );
    expect((await second.api.getTenant(a.id)).data).toEqual(paused);
    const partner = new TenantPartnerService(
      second.audit,
      undefined,
      undefined,
      [],
    );
    try {
      const governance = new PlatformTenantGovernanceController(
        new PlatformTenantGovernanceService(second.service, partner),
      );
      await first.api.activate(a.id);
      const summary = (await governance.readSummary()).data;
      expect(summary.items.find((t) => t.tenantId === a.id)?.tenantStatus).toBe(
        "active",
      );
      expect(second.service.get(a.id)).toMatchObject({
        ...changes,
        status: "active",
      });
    } finally {
      partner.onModuleDestroy();
    }
  });
  it("keeps previously committed fields when another service only changes status or name", async () => {
    const { a, b, first, second, writer, open } = await fixture();
    await writer();
    const paused = (await second.api.suspend(a.id)).data;
    expect(paused).toMatchObject({ ...changes, status: "paused" });
    const renamed = (
      await first.api.updateSettings(a.id, { name: "Updated Alpha" })
    ).data;
    expect(renamed).toMatchObject({
      ...changes,
      status: "paused",
      name: "Updated Alpha",
    });
    const fresh = await open();
    expect((await fresh.api.getTenant(a.id)).data).toEqual(renamed);
    expect((await fresh.api.getTenant(b.id)).data).toEqual(b);
  });
  it("does not replace a tenant created on a peer after the local snapshot", async () => {
    const { first, second } = await fixture();
    const newTenant = (
      await first.api.create({ code: "late-entry", name: "Original" })
    ).data;
    await expect(
      second.api.create({ code: "late_entry", name: "Duplicate" }),
    ).rejects.toMatchObject({ code: "TENANT_CODE_CONFLICT" });
    expect((await second.api.getTenant(newTenant.id)).data).toEqual(newTenant);
  });
  it("reports a concurrent change before acknowledging a write or recording its success", async () => {
    const { a, first, second, writer } = await fixture();
    const save = second.repo.writePlatformTenant.bind(second.repo);
    vi.spyOn(second.repo, "writePlatformTenant").mockImplementationOnce(
      async (tenant, prior) => {
        await writer();
        return save(tenant, prior);
      },
    );
    await expect(
      second.api.suspend(a.id, "c102-lost-update"),
    ).rejects.toMatchObject({ code: "TENANT_UPDATE_CONFLICT" });
    expect(
      second.audit
        .listAuditLogs()
        .some((log) => log.requestId === "c102-lost-update"),
    ).toBe(false);
    expect((await first.api.getTenant(a.id)).data).toMatchObject({
      ...changes,
      status: "active",
    });
    expect((await second.api.suspend(a.id)).data).toMatchObject({
      ...changes,
      status: "paused",
    });
  });
  it("does not acknowledge a failed write or fall back to old data on a failed read", async () => {
    const { a, second } = await fixture();
    vi.spyOn(second.repo, "writePlatformTenant").mockRejectedValueOnce(
      new Error("write interrupted"),
    );
    await expect(second.api.suspend(a.id, "c102-write")).rejects.toThrow(
      "write interrupted",
    );
    expect(
      second.audit
        .listAuditLogs()
        .some((log) => log.requestId === "c102-write"),
    ).toBe(false);
    vi.spyOn(second.repo, "readPlatformTenants").mockRejectedValueOnce(
      new Error("read interrupted"),
    );
    await expect(second.api.getTenant(a.id)).rejects.toThrow(
      "read interrupted",
    );
    expect((await second.api.getTenant(a.id)).data).toEqual(a);
  });
});
