import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditLogRecord } from "@drts/contracts";

import { ApiRequestError } from "../../src/common/api-envelope";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import type { AuditLogRepository } from "../../src/modules/audit-notification/audit-log.repository";

const OPS_IDENTITY = {
  actorId: "ops-user-001",
  actorType: "ops_user" as const,
  realm: "ops" as const,
  scopes: ["audit:read"],
  tenantId: null,
};

const PLATFORM_IDENTITY = {
  actorId: "platform-admin-001",
  actorType: "platform_admin" as const,
  realm: "platform" as const,
  scopes: ["audit:read"],
  tenantId: null,
};

describe("AuditNotificationService evidence governance workflows", () => {
  it("tracks legal holds and deletion exceptions on the evidence subject view", async () => {
    const service = new AuditNotificationService();

    const hold = await service.placeEvidenceLegalHold(
      {
        family: "report_artifact",
        subjectId: "artifact-report-001",
        caseNumber: "CASE-2026-001",
        reasonCode: "settlement_dispute",
        manifestHash: "manifest-001",
        tenantId: "tenant-demo-001",
      },
      OPS_IDENTITY,
      "req-hold-001",
    );

    const deletionException = await service.registerEvidenceDeletionException(
      {
        family: "report_artifact",
        subjectId: "artifact-report-001",
        sourceResourceType: "reconciliation_issue",
        sourceResourceId: "recon-001",
        reviewerActorId: "platform-admin-001",
        reviewerActorType: "platform_admin",
        expiresAt: "2099-01-01T00:00:00.000Z",
        reasonCode: "settlement_dispute",
        manifestHash: "manifest-001",
        tenantId: "tenant-demo-001",
      },
      OPS_IDENTITY,
      "req-deletex-001",
    );

    const governance = service.getEvidenceSubjectGovernance(
      "report_artifact",
      "artifact-report-001",
      {
        manifestHash: "manifest-001",
        tenantId: "tenant-demo-001",
      },
    );

    expect(service.listEvidenceLegalHolds()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          holdId: hold.holdId,
          family: "report_artifact",
          status: "active",
        }),
      ]),
    );
    expect(service.listEvidenceDeletionExceptions()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          exceptionId: deletionException.exceptionId,
          family: "report_artifact",
          status: "active",
        }),
      ]),
    );
    expect(governance).toMatchObject({
      family: "report_artifact",
      subjectId: "artifact-report-001",
      deletionSuppressed: true,
    });
    expect(governance.activeLegalHolds).toHaveLength(1);
    expect(governance.activeDeletionExceptions).toHaveLength(1);
  });

  it("only allows platform admins to release legal holds", async () => {
    const service = new AuditNotificationService();
    const hold = await service.placeEvidenceLegalHold(
      {
        family: "filing_package",
        subjectId: "pkg-001",
        caseNumber: "CASE-2026-002",
        reasonCode: "regulatory_inquiry",
      },
      OPS_IDENTITY,
    );

    await expect(
      service.releaseEvidenceLegalHold(
        hold.holdId,
        { releaseReason: "ops attempted release" },
        OPS_IDENTITY,
      ),
    ).rejects.toThrowError(ApiRequestError);

    const released = await service.releaseEvidenceLegalHold(
      hold.holdId,
      { releaseReason: "regulator packet closed" },
      PLATFORM_IDENTITY,
      "req-hold-release-001",
    );
    expect(released.status).toBe("released");
    expect(released.releasedByActorType).toBe("platform_admin");
  });
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHoldLog(
  auditId: string,
  holdId: string,
  subjectId: string,
  createdAt: string,
): AuditLogRecord {
  return {
    auditId,
    actorId: PLATFORM_IDENTITY.actorId,
    actorType: "platform_admin",
    tenantId: "tenant-demo-001",
    moduleName: "audit-notification",
    actionName: "place_evidence_legal_hold",
    resourceType: "evidence_legal_hold",
    resourceId: holdId,
    newValuesSummary: {
      holdId,
      family: "report_artifact",
      subjectId,
      caseNumber: "CASE-RECOVER-001",
      reasonCode: "regulatory_inquiry",
      reasonNote: null,
      tenantId: "tenant-demo-001",
      manifestHash: null,
      status: "active",
      placedByActorId: PLATFORM_IDENTITY.actorId,
      placedByActorType: "platform_admin",
      placedAt: createdAt,
      releasedByActorId: null,
      releasedByActorType: null,
      releasedAt: null,
      releaseReason: null,
    },
    requestId: `req-${auditId}`,
    createdAt,
  };
}

function makeExceptionLog(
  auditId: string,
  exceptionId: string,
  subjectId: string,
  createdAt: string,
): AuditLogRecord {
  return {
    auditId,
    actorId: PLATFORM_IDENTITY.actorId,
    actorType: "platform_admin",
    tenantId: "tenant-demo-001",
    moduleName: "audit-notification",
    actionName: "register_evidence_deletion_exception",
    resourceType: "evidence_deletion_exception",
    resourceId: exceptionId,
    newValuesSummary: {
      exceptionId,
      family: "report_artifact",
      subjectId,
      sourceResourceType: "complaint_case",
      sourceResourceId: "complaint-001",
      reviewerActorId: PLATFORM_IDENTITY.actorId,
      reviewerActorType: "platform_admin",
      expiresAt: "2099-01-01T00:00:00.000Z",
      reasonCode: "regulatory_request",
      reasonNote: null,
      tenantId: "tenant-demo-001",
      manifestHash: null,
      status: "active",
      requestedByActorId: PLATFORM_IDENTITY.actorId,
      requestedByActorType: "platform_admin",
      requestedAt: createdAt,
      resolvedByActorId: null,
      resolvedByActorType: null,
      resolvedAt: null,
      resolutionNote: null,
    },
    requestId: `req-${auditId}`,
    createdAt,
  };
}

function createRepoFixture(options: {
  initialTrail?: AuditLogRecord[];
  loadImpl?: () => Promise<AuditLogRecord[]>;
}) {
  const stored: AuditLogRecord[] = [...(options.initialTrail ?? [])];
  const loadEvidenceGovernanceTrail = vi.fn(async () =>
    options.loadImpl ? options.loadImpl() : [...stored],
  );
  const loadRecent = vi.fn(async () => []);
  const append = vi.fn(async (record: AuditLogRecord) => {
    stored.push(record);
  });
  const reportPersistenceFailure = vi.fn();
  const repository = {
    isEnabled: () => true,
    loadRecent,
    loadEvidenceGovernanceTrail,
    append,
    findById: vi.fn(async () => null),
    reportPersistenceFailure,
  } as unknown as AuditLogRepository;
  return {
    stored,
    repository,
    loadEvidenceGovernanceTrail,
    loadRecent,
    append,
    reportPersistenceFailure,
  };
}

const flushMicrotasks = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

describe("AuditNotificationService governance recovery", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("recovers after initial ECONNRESET once the authoritative trail is reachable again", async () => {
    const persistedHold = makeHoldLog(
      "00000000-0000-4000-8000-000000000001",
      "hold-persisted-001",
      "artifact-persisted-001",
      "2026-12-29T01:00:00.000Z",
    );
    const persistedException = makeExceptionLog(
      "00000000-0000-4000-8000-000000000002",
      "delex-persisted-001",
      "artifact-persisted-001",
      "2026-12-29T01:01:00.000Z",
    );
    let failInit = true;
    const fixture = createRepoFixture({
      initialTrail: [persistedHold, persistedException],
      loadImpl: async () => {
        if (failInit) {
          const err = new Error("read ECONNRESET") as Error & { code?: string };
          err.code = "ECONNRESET";
          throw err;
        }
        return [...fixture.stored];
      },
    });

    const service = new AuditNotificationService(fixture.repository);
    await service.onModuleInit();

    expect(fixture.reportPersistenceFailure).toHaveBeenCalledWith(
      expect.objectContaining({ message: "read ECONNRESET" }),
      "governance init",
    );

    // Source recovers after transient init failure; first read fails closed while
    // kicking off a coalesced background recovery.
    failInit = false;
    expect(() => service.listEvidenceLegalHolds()).toThrowError(
      expect.objectContaining({
        status: 503,
        code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
      }),
    );

    await flushMicrotasks();

    expect(service.listEvidenceLegalHolds()).toEqual([
      expect.objectContaining({ holdId: "hold-persisted-001", status: "active" }),
    ]);
    expect(service.listEvidenceDeletionExceptions()).toEqual([
      expect.objectContaining({
        exceptionId: "delex-persisted-001",
        status: "active",
      }),
    ]);
    expect(
      service.getEvidenceSubjectGovernance(
        "report_artifact",
        "artifact-persisted-001",
      ),
    ).toMatchObject({
      deletionSuppressed: true,
      activeLegalHolds: [
        expect.objectContaining({ holdId: "hold-persisted-001" }),
      ],
      activeDeletionExceptions: [
        expect.objectContaining({ exceptionId: "delex-persisted-001" }),
      ],
    });
  });

  it("recovers inline for governance writes and preserves duplicate/state guards", async () => {
    const persistedHold = makeHoldLog(
      "00000000-0000-4000-8000-000000000011",
      "hold-write-001",
      "artifact-write-001",
      "2026-12-29T02:00:00.000Z",
    );
    let failLoad = true;
    const fixture = createRepoFixture({
      initialTrail: [persistedHold],
      loadImpl: async () => {
        if (failLoad) {
          throw new Error("read ECONNRESET");
        }
        return [...fixture.stored];
      },
    });

    const service = new AuditNotificationService(fixture.repository);
    await service.onModuleInit();

    failLoad = false;

    // Duplicate hold on recovered subject must still be rejected with 409.
    await expect(
      service.placeEvidenceLegalHold(
        {
          family: "report_artifact",
          subjectId: "artifact-write-001",
          caseNumber: "CASE-RECOVER-001",
          reasonCode: "regulatory_inquiry",
          tenantId: "tenant-demo-001",
        },
        OPS_IDENTITY,
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "EVIDENCE_LEGAL_HOLD_ALREADY_ACTIVE",
    });

    const released = await service.releaseEvidenceLegalHold(
      "hold-write-001",
      { releaseReason: "resolved after recovery" },
      PLATFORM_IDENTITY,
    );
    expect(released.status).toBe("released");
  });

  it("keeps failing closed under sustained failure with bounded retry backoff, then recovers after cooldown", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-29T05:00:00.000Z"));
    let available = false;
    const fixture = createRepoFixture({
      initialTrail: [
        makeHoldLog(
          "00000000-0000-4000-8000-000000000021",
          "hold-sustained-001",
          "artifact-sustained-001",
          "2026-12-29T04:00:00.000Z",
        ),
      ],
      loadImpl: async () => {
        if (!available) {
          throw new Error("database unavailable");
        }
        return [...fixture.stored];
      },
    });

    const service = new AuditNotificationService(fixture.repository);
    await service.onModuleInit();
    expect(fixture.loadEvidenceGovernanceTrail).toHaveBeenCalledTimes(1);

    // First post-init read triggers immediate recovery attempt #2 (fails, sets backoff 1000ms).
    expect(() => service.listEvidenceLegalHolds()).toThrowError(
      expect.objectContaining({
        status: 503,
        code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
      }),
    );
    await flushMicrotasks();
    expect(fixture.loadEvidenceGovernanceTrail).toHaveBeenCalledTimes(2);

    // Reads & writes during cooldown must fail closed without hammering the DB.
    expect(() => service.listEvidenceDeletionExceptions()).toThrowError(
      expect.objectContaining({
        status: 503,
        code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
      }),
    );
    expect(() =>
      service.getEvidenceSubjectGovernance(
        "report_artifact",
        "artifact-sustained-001",
      ),
    ).toThrowError(
      expect.objectContaining({
        status: 503,
        code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
      }),
    );
    await expect(
      service.registerEvidenceDeletionException(
        {
          family: "report_artifact",
          subjectId: "artifact-sustained-001",
          sourceResourceType: "complaint_case",
          sourceResourceId: "complaint-002",
          reviewerActorId: "platform-admin-001",
          expiresAt: "2099-01-01T00:00:00.000Z",
          reasonCode: "regulatory_request",
        },
        OPS_IDENTITY,
      ),
    ).rejects.toMatchObject({
      status: 503,
      code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
    });
    expect(fixture.loadEvidenceGovernanceTrail).toHaveBeenCalledTimes(2);

    // Source recovers and cooldown passes.
    available = true;
    vi.setSystemTime(new Date("2026-12-29T05:00:02.000Z"));
    const created = await service.registerEvidenceDeletionException(
      {
        family: "report_artifact",
        subjectId: "artifact-sustained-001",
        sourceResourceType: "complaint_case",
        sourceResourceId: "complaint-002",
        reviewerActorId: "platform-admin-001",
        expiresAt: "2099-01-01T00:00:00.000Z",
        reasonCode: "regulatory_request",
      },
      OPS_IDENTITY,
    );
    expect(created.status).toBe("active");
    expect(fixture.loadEvidenceGovernanceTrail).toHaveBeenCalledTimes(3);
    expect(
      service.getEvidenceSubjectGovernance(
        "report_artifact",
        "artifact-sustained-001",
      ).activeLegalHolds,
    ).toHaveLength(1);
  });

  it("coalesces concurrent recovery attempts and prevents stale snapshots from overwriting new mutations", async () => {
    const initialHold = makeHoldLog(
      "00000000-0000-4000-8000-000000000031",
      "hold-initial-001",
      "artifact-race-001",
      "2026-12-29T03:00:00.000Z",
    );
    const pendingSnapshot = createDeferred<AuditLogRecord[]>();
    let callCount = 0;
    const fixture = createRepoFixture({
      initialTrail: [initialHold],
      loadImpl: async () => {
        callCount += 1;
        if (callCount === 1) {
          throw new Error("read ECONNRESET");
        }
        return pendingSnapshot.promise;
      },
    });

    const service = new AuditNotificationService(fixture.repository);
    await service.onModuleInit();

    // Multiple concurrent reads trigger only a single in-flight recovery query.
    expect(() => service.listEvidenceLegalHolds()).toThrowError(
      expect.objectContaining({ code: "EVIDENCE_GOVERNANCE_UNAVAILABLE" }),
    );
    expect(() => service.listEvidenceDeletionExceptions()).toThrowError(
      expect.objectContaining({ code: "EVIDENCE_GOVERNANCE_UNAVAILABLE" }),
    );
    expect(() =>
      service.getEvidenceSubjectGovernance(
        "report_artifact",
        "artifact-race-001",
      ),
    ).toThrowError(
      expect.objectContaining({ code: "EVIDENCE_GOVERNANCE_UNAVAILABLE" }),
    );
    expect(callCount).toBe(2);

    // While the stale recovery snapshot is in flight, a newer governance mutation
    // is acknowledged via recordAuditLogAsync (simulating an audit event committed
    // concurrently before the snapshot finishes loading).
    const newerHold = makeHoldLog(
      "00000000-0000-4000-8000-000000000032",
      "hold-newer-002",
      "artifact-race-002",
      "2026-12-29T03:05:00.000Z",
    );
    await service.recordAuditLogAsync(newerHold);

    // Now the stale snapshot (containing only initialHold) resolves.
    pendingSnapshot.resolve([initialHold]);
    await flushMicrotasks();

    expect(callCount).toBe(2);
    expect(service.listEvidenceLegalHolds().map((h) => h.holdId)).toEqual([
      "hold-newer-002",
      "hold-initial-001",
    ]);
  });
});
