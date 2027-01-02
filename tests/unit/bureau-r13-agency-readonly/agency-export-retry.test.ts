import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth/auth.types";
import { InMemoryDocumentArtifactStore } from "../../../apps/api/src/common/document-artifacts";
import { AgencyAccessAuditService } from "../../../apps/api/src/modules/agency-access/agency-access-audit.service";
import { AgencyAccessLogRepository } from "../../../apps/api/src/modules/agency-access/agency-access-log.repository";
import { AgencyPortalService } from "../../../apps/api/src/modules/agency-access/agency-portal.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import type { StoredReportJobRecord } from "../../../apps/api/src/modules/reporting-filing/reporting-filing.repository";
import { ReportingFilingService } from "../../../apps/api/src/modules/reporting-filing/reporting-filing.service";
import { queueFixture } from "../system-remediation/sr-ops-capacity-20260911/reporting-queue-fixture";

const scope = { recordId: "mtr-test" };
const purpose = "Check trip fare";
const unavailable = { status: 503, code: "AGENCY_ACCESS_AUDIT_UNAVAILABLE" };

function fixture(durable?: ReportingFilingService) {
  const actor: BootstrapRequestIdentity = {
    authMode: "jwt_bearer",
    actorType: "agency_user",
    actorId: "operator",
    principalId: "operator",
    membershipId: "membership",
    realm: "agency",
    tenantId: null,
    agencyId: "agency",
    sessionId: "session",
    roleFamilies: ["agency"],
    roles: ["agency_exporter"],
    scopes: ["agency:trip_records:read", "agency:trip_records:export"],
    requestId: null,
  };
  const jobs = new Map<string, StoredReportJobRecord>();
  const store = new InMemoryDocumentArtifactStore();
  const reporting =
    durable ??
    new ReportingFilingService(
      new AuditNotificationService(),
      {
        async persistChanges({
          reportJobs,
        }: {
          reportJobs?: StoredReportJobRecord[];
        }) {
          for (const job of reportJobs ?? [])
            jobs.set(job.jobId, structuredClone(job));
        },
      } as never,
      store,
    );
  const access = new AgencyAccessLogRepository();
  const row = {
    ...scope,
    orderId: "order-test",
    tripId: "trip-test",
    actualFareMinor: 320,
    reservedAt: "2026-10-01T00:00:00Z",
    retainUntil: new Date(Date.now() + 86400000).toISOString(),
  };
  const portal = new AgencyPortalService(
    new AgencyAccessAuditService(access),
    {
      resolveActiveAccess: async () => ({
        agency: { agencyId: actor.agencyId },
        roleCode: actor.roles[0],
      }),
    } as never,
    { exportTripOperationalRecords: async () => ({ rows: [row] }) } as never,
    reporting,
    {} as never,
    {} as never,
  );
  const create = (idempotencyKey: string, reason = purpose) =>
    portal.createTripExport(
      actor,
      { scope, purpose: reason, idempotencyKey },
      {},
    );
  const failOnce = () =>
    vi
      .spyOn(access, "append")
      .mockRejectedValueOnce(new Error("audit unavailable"));
  const logs = async () => (await access.list({})).items;
  return { jobs, store, portal, actor, create, failOnce, logs };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Agency export creation and access logging", () => {
  it.each([
    ["same tab", "first", purpose],
    ["reload", "fresh-key", purpose],
    ["changed purpose", "changed-key", "Check route"],
  ])(
    "leaves no job on 503 and downloads exactly one after retry (%s)",
    async (_, key, reason) => {
      const f = fixture();
      const append = f.failOnce();
      await expect(f.create("first")).rejects.toMatchObject(unavailable);
      expect(append).toHaveBeenCalledTimes(1);
      expect(f.jobs.size).toBe(0);
      expect(await f.logs()).toEqual([]);

      const accepted = await f.create(key, reason);
      expect(accepted.idempotentReplay).toBe(false);
      const id = accepted.jobId;
      await vi.waitFor(() => expect(f.jobs.get(id)?.status).toBe("completed"));
      expect(f.jobs.size).toBe(1);
      expect(await f.portal.getTripExportJob(f.actor, id, {})).toMatchObject({
        jobId: id,
        scope,
        purpose: reason,
        recordCount: 1,
        downloadAvailable: true,
      });
      const download = await f.portal.issueTripExportDownload(f.actor, id, {});
      const file = await f.store.get(
        "multi-taxi-trip-records",
        f.jobs.get(id)!.artifact!.artifactId,
      );
      expect(file!.bytes.toString()).toContain(scope.recordId);
      const hash = createHash("sha256").update(file!.bytes).digest("hex");
      expect(download.manifestHash).toBe(hash);
      const logs = await f.logs();
      expect(logs.map((l) => l.action)).toEqual([
        "export_download",
        "export_status",
        "export_create",
      ]);
      expect(
        logs.every((l) => l.resourceId === id && l.outcome === "success"),
      ).toBe(true);
      expect(logs[0]?.exportManifestHash).toBe(hash);
    },
  );

  it("rolls back the durable enqueue when the audit write fails", async () => {
    const queue = queueFixture();
    const f = fixture(queue.service);
    const append = f.failOnce();
    await expect(f.create("first")).rejects.toMatchObject(unavailable);
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({ action: "export_create" }),
      expect.objectContaining({ query: expect.any(Function) }),
    );
    expect(queue.stored.size).toBe(0);
    expect(queue.writes).toEqual([]);
    expect(await f.logs()).toEqual([]);
    expect(queue.audit.listAuditLogs()).not.toContainEqual(
      expect.objectContaining({
        actionName: "create_multi_taxi_trip_export_job",
      }),
    );
  });

  it("preserves the original job on replay failure and records only an error for a conflict", async () => {
    const f = fixture();
    const [first, replay] = await Promise.all([
      f.create("same"),
      f.create("same"),
    ]);
    expect(replay).toMatchObject({
      jobId: first.jobId,
      idempotentReplay: true,
    });
    f.failOnce();
    await expect(f.create("same")).rejects.toMatchObject(unavailable);
    await expect(f.create("same", "Other purpose")).rejects.toMatchObject({
      status: 409,
      code: "MULTI_TAXI_EXPORT_IDEMPOTENCY_CONFLICT",
    });
    expect((await f.logs()).map((l) => l.outcome)).toEqual([
      "error",
      "success",
      "success",
    ]);
    expect(f.jobs.size).toBe(1);
    const next = await f.create("new");
    expect(next.jobId).not.toBe(first.jobId);
    expect(f.jobs.size).toBe(2);
  });

  it("keeps viewer denials separate from audit outages", async () => {
    const f = fixture();
    f.actor.roles = ["agency_viewer"];
    f.actor.scopes = ["agency:trip_records:read"];
    await expect(f.create("viewer")).rejects.toMatchObject({ status: 403 });
    expect(f.jobs.size).toBe(0);
    expect(await f.logs()).toMatchObject([{ outcome: "denied" }]);
  });
});
