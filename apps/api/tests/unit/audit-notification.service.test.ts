import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditLogRecord } from "@drts/contracts";
import { DatabaseError, type Pool } from "pg";

import { ApiRequestError } from "../../src/common/api-envelope";
import { DatabaseService } from "../../src/common/db/database.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { AuditController } from "../../src/modules/audit-notification/audit.controller";
import { AuditLogRepository } from "../../src/modules/audit-notification/audit-log.repository";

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
    const incomingId = record.auditId.toLowerCase();
    if (!stored.some((entry) => entry.auditId.toLowerCase() === incomingId)) {
      stored.push(record);
    }
  });
  const findById = vi.fn(async (auditId: string) => {
    const lookupId = auditId.toLowerCase();
    return (
      stored.find((entry) => entry.auditId.toLowerCase() === lookupId) ?? null
    );
  });
  const reportPersistenceFailure = vi.fn();
  const repository = {
    isEnabled: () => true,
    loadRecent,
    loadEvidenceGovernanceTrail,
    append,
    findById,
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

  function createPoolBackedFixture(options?: {
    initialTrail?: AuditLogRecord[];
    includeLoadRecent?: boolean;
    onGovernanceSelect?: (attempt: number) => Promise<{ rows: unknown[] }> | undefined;
    onInsert?: (args: unknown[]) => Promise<void> | undefined;
    onInsertDelayedCommit?: (
      args: unknown[],
      commitRow: () => void,
    ) => Promise<void> | undefined;
    onInsertResponse?: (args: unknown[], rowCount: number) => Promise<void> | undefined;
    onFindById?: (auditId: string) => Promise<{ rows: unknown[] }> | undefined;
    onLoadRecent?: () => Promise<{ rows: unknown[] }> | undefined;
  }) {
    const stored: AuditLogRecord[] = (options?.initialTrail ?? []).map((row) => ({
      ...row,
      auditId: row.auditId.toLowerCase(),
    }));
    let governanceSelectCount = 0;
    let inFlightGovernanceSelects = 0;
    const toRow = (row: AuditLogRecord) => ({
      audit_id: row.auditId.toLowerCase(),
      actor_id: row.actorId,
      actor_ref: row.actorId,
      actor_type: row.actorType,
      tenant_id: row.tenantId,
      module_name: row.moduleName,
      action_name: row.actionName,
      resource_type: row.resourceType,
      resource_id: row.resourceId,
      old_value: row.oldValuesSummary ?? null,
      new_value: row.newValuesSummary ?? null,
      request_id: row.requestId,
      created_at: row.createdAt,
    });
    const query = vi.fn(async (sql: string, args: unknown[] = []) => {
      if (sql.includes("INSERT INTO admin.audit_logs")) {
        await options?.onInsert?.(args);
        const incomingId = String(args[0]).toLowerCase();
        const commitRow = () => {
          if (!stored.some((row) => row.auditId.toLowerCase() === incomingId)) {
            const oldValue = args[8] ? JSON.parse(args[8] as string) : null;
            const newValue = args[9] ? JSON.parse(args[9] as string) : null;
            stored.push({
              auditId: incomingId,
              actorId: (args[12] ?? args[1]) as string | null,
              actorType: args[2] as AuditLogRecord["actorType"],
              tenantId: args[3] as string | null,
              moduleName: args[4] as string,
              actionName: args[5] as string,
              resourceType: args[6] as string,
              resourceId: args[7] as string | null,
              ...(oldValue ? { oldValuesSummary: oldValue } : {}),
              ...(newValue ? { newValuesSummary: newValue } : {}),
              requestId: args[10] as string,
              createdAt: args[11] as string,
            });
          }
        };
        if (options?.onInsertDelayedCommit) {
          let rowCount = 0;
          const wrappedCommit = () => {
            if (!stored.some((row) => row.auditId.toLowerCase() === incomingId)) {
              commitRow();
              rowCount = 1;
            }
          };
          await options.onInsertDelayedCommit(args, wrappedCommit);
          wrappedCommit();
          await options?.onInsertResponse?.(args, rowCount);
          return { rows: [], rowCount };
        }
        let rowCount = 0;
        if (!stored.some((row) => row.auditId.toLowerCase() === incomingId)) {
          commitRow();
          rowCount = 1;
        }
        await options?.onInsertResponse?.(args, rowCount);
        return { rows: [], rowCount };
      }
      if (sql.includes("WHERE audit_id = $1")) {
        const lookupId = String(args[0]).toLowerCase();
        const custom = options?.onFindById?.(lookupId);
        if (custom) {
          return await custom;
        }
        const found = stored.find(
          (row) => row.auditId.toLowerCase() === lookupId,
        );
        return { rows: found ? [toRow(found)] : [] };
      }
      if (sql.includes("WHERE resource_type IN")) {
        governanceSelectCount += 1;
        inFlightGovernanceSelects += 1;
        try {
          const custom = options?.onGovernanceSelect?.(governanceSelectCount);
          if (custom) {
            return await custom;
          }
          return {
            rows: stored
              .filter((row) =>
                row.resourceType === "evidence_legal_hold" ||
                row.resourceType === "evidence_deletion_exception",
              )
              .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
              .map(toRow),
          };
        } finally {
          inFlightGovernanceSelects -= 1;
        }
      }
      if (sql.includes("ORDER BY created_at DESC")) {
        const custom = options?.onLoadRecent?.();
        if (custom) {
          return await custom;
        }
        if (options?.includeLoadRecent) {
          const limit = Number(args[0] ?? 200);
          return {
            rows: [...stored]
              .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
              .slice(0, limit)
              .map(toRow),
          };
        }
      }
      return { rows: [] };
    });
    const database = new DatabaseService({ query } as unknown as Pool);
    const repository = new AuditLogRepository(database);
    return {
      stored,
      query,
      repository,
      toRow,
      getGovernanceSelectCount: () => governanceSelectCount,
      getInFlightGovernanceSelects: () => inFlightGovernanceSelects,
    };
  }

  for (const entity of ["hold", "exception"] as const) {
    for (const entrypoint of ["recordAuditLogAsync", "recordAuditLog"] as const) {
      it(`does not let a rejected ${entrypoint} terminal ${entity} event suppress protection during delayed recovery`, async () => {
        const subjectId = "11111111-1111-4111-8111-111111111111";
        const seedFixture = createPoolBackedFixture();
        const seedService = new AuditNotificationService(seedFixture.repository);
        await seedService.onModuleInit();

        const activeHold = await seedService.placeEvidenceLegalHold(
          {
            family: "audit_log",
            subjectId,
            caseNumber: "CASE-RACE-001",
            reasonCode: "regulatory_inquiry",
            tenantId: "tenant-demo-001",
          },
          PLATFORM_IDENTITY,
        );
        const activeException = await seedService.registerEvidenceDeletionException(
          {
            family: "audit_log",
            subjectId,
            sourceResourceType: "regulatory_request",
            sourceResourceId: "REQ-1",
            reviewerActorId: PLATFORM_IDENTITY.actorId,
            reviewerActorType: "platform_admin",
            expiresAt: "2099-01-01T00:00:00.000Z",
            reasonCode: "regulatory_request",
            tenantId: "tenant-demo-001",
          },
          PLATFORM_IDENTITY,
        );

        const activeStored = seedFixture.stored.filter((row) =>
          entity === "hold"
            ? row.resourceType === "evidence_legal_hold"
            : row.resourceType === "evidence_deletion_exception",
        );
        const pendingSnapshot = createDeferred<{ rows: unknown[] }>();
        let rejectNextGovernanceInsert = false;
        const fixture = createPoolBackedFixture({
          initialTrail: activeStored,
          onGovernanceSelect: (attempt) => {
            if (attempt === 1) {
              const err = new Error("read ECONNRESET") as Error & { code?: string };
              err.code = "ECONNRESET";
              return Promise.reject(err);
            }
            if (attempt === 2) {
              return pendingSnapshot.promise;
            }
            return undefined;
          },
          onInsert: (args) => {
            if (
              rejectNextGovernanceInsert &&
              (args[6] === "evidence_legal_hold" ||
                args[6] === "evidence_deletion_exception")
            ) {
              const err = new Error("permission denied") as Error & {
                code?: string;
              };
              err.code = "42501";
              return Promise.reject(err);
            }
            return undefined;
          },
        });

        const service = new AuditNotificationService(fixture.repository);
        await service.onModuleInit();

        expect(() => service.listEvidenceLegalHolds()).toThrowError(
          expect.objectContaining({
            status: 503,
            code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
          }),
        );

        rejectNextGovernanceInsert = true;
        const terminalEvent =
          entity === "hold"
            ? {
                actorId: PLATFORM_IDENTITY.actorId,
                actorType: "platform_admin" as const,
                tenantId: "tenant-demo-001",
                moduleName: "audit-notification",
                actionName: "release_evidence_legal_hold",
                resourceType: "evidence_legal_hold",
                resourceId: activeHold.holdId,
                oldValuesSummary: { ...activeHold },
                newValuesSummary: {
                  ...activeHold,
                  status: "released",
                  releasedByActorId: PLATFORM_IDENTITY.actorId,
                  releasedByActorType: "platform_admin",
                  releasedAt: "2026-12-29T06:00:00.000Z",
                  releaseReason: "rejected release attempt",
                },
              }
            : {
                actorId: PLATFORM_IDENTITY.actorId,
                actorType: "platform_admin" as const,
                tenantId: "tenant-demo-001",
                moduleName: "audit-notification",
                actionName: "resolve_evidence_deletion_exception",
                resourceType: "evidence_deletion_exception",
                resourceId: activeException.exceptionId,
                oldValuesSummary: { ...activeException },
                newValuesSummary: {
                  ...activeException,
                  status: "resolved",
                  resolvedByActorId: PLATFORM_IDENTITY.actorId,
                  resolvedByActorType: "platform_admin",
                  resolvedAt: "2026-12-29T06:00:00.000Z",
                  resolutionNote: "rejected resolve attempt",
                },
              };

        if (entrypoint === "recordAuditLogAsync") {
          await expect(service.recordAuditLogAsync(terminalEvent)).rejects.toThrow(
            "permission denied",
          );
        } else {
          service.recordAuditLog(terminalEvent);
          await flushMicrotasks();
        }

        pendingSnapshot.resolve({
          rows: activeStored.map((row) => ({
            audit_id: row.auditId,
            actor_id: row.actorId,
            actor_ref: row.actorId,
            actor_type: row.actorType,
            tenant_id: row.tenantId,
            module_name: row.moduleName,
            action_name: row.actionName,
            resource_type: row.resourceType,
            resource_id: row.resourceId,
            old_value: row.oldValuesSummary ?? null,
            new_value: row.newValuesSummary ?? null,
            request_id: row.requestId,
            created_at: row.createdAt,
          })),
        });
        await flushMicrotasks();

        const restarted = new AuditNotificationService(fixture.repository);
        await restarted.onModuleInit();

        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(true);
        expect(
          restarted.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(true);
        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId),
        ).toEqual(restarted.getEvidenceSubjectGovernance("audit_log", subjectId));
      });
    }
  }

  for (const entrypoint of ["recordAuditLogAsync", "recordAuditLog"] as const) {
    for (const ackTiming of ["before_snapshot", "after_snapshot"] as const) {
      it(`preserves confirmed ${entrypoint} legal hold straddling recovery start (${ackTiming})`, async () => {
        const subjectId = "22222222-2222-4222-8222-222222222222";
        const appendGate = createDeferred<void>();
        const snapshotGate = createDeferred<{ rows: unknown[] }>();
        const fixture = createPoolBackedFixture({
          onGovernanceSelect: (attempt) => {
            if (attempt === 1) {
              const err = new Error("read ECONNRESET") as Error & { code?: string };
              err.code = "ECONNRESET";
              return Promise.reject(err);
            }
            if (attempt === 2) {
              return snapshotGate.promise;
            }
            return undefined;
          },
          onInsert: (args) => {
            if (args[6] === "evidence_legal_hold") {
              return appendGate.promise;
            }
            return undefined;
          },
        });

        const service = new AuditNotificationService(fixture.repository);
        await service.onModuleInit();

        const newHoldEvent = makeHoldLog(
          "00000000-0000-4000-8000-000000000099",
          "hold-straddle-001",
          subjectId,
          "2026-12-29T06:10:00.000Z",
        );

        let asyncWrite: Promise<AuditLogRecord> | undefined;
        if (entrypoint === "recordAuditLogAsync") {
          asyncWrite = service.recordAuditLogAsync(newHoldEvent);
        } else {
          service.recordAuditLog(newHoldEvent);
        }
        await flushMicrotasks();

        // Start recovery while the write's append is still pending.
        expect(() => service.listEvidenceLegalHolds()).toThrowError(
          expect.objectContaining({
            status: 503,
            code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
          }),
        );

        if (ackTiming === "before_snapshot") {
          appendGate.resolve();
          await asyncWrite;
          await flushMicrotasks();
          snapshotGate.resolve({ rows: [] });
          await flushMicrotasks();
        } else {
          snapshotGate.resolve({ rows: [] });
          await flushMicrotasks();
          appendGate.resolve();
          await asyncWrite;
          await flushMicrotasks();
        }

        expect(service.listEvidenceLegalHolds().map((h) => h.holdId)).toContain(
          "hold-straddle-001",
        );
        expect(
          service.getEvidenceSubjectGovernance("report_artifact", subjectId)
            .deletionSuppressed,
        ).toBe(true);
      });
    }
  }

  it("keeps at most one in-flight governance SELECT across timeouts and backoff rounds, and ignores stale late snapshot", async () => {
    vi.useFakeTimers();
    const initialHold = makeHoldLog(
      "00000000-0000-4000-8000-000000000071",
      "hold-hung-initial-001",
      "artifact-hung-001",
      "2026-12-29T03:00:00.000Z",
    );
    const hungSelect = createDeferred<{ rows: unknown[] }>();
    const fixture = createPoolBackedFixture({
      onGovernanceSelect: (attempt) => {
        if (attempt === 1) {
          const err = new Error("read ECONNRESET") as Error & { code?: string };
          err.code = "ECONNRESET";
          return Promise.reject(err);
        }
        return hungSelect.promise;
      },
    });

    const service = new AuditNotificationService(fixture.repository);
    await service.onModuleInit();
    expect(fixture.getGovernanceSelectCount()).toBe(1);

    const readBoth = () => {
      expect(() => service.listEvidenceLegalHolds()).toThrowError(
        expect.objectContaining({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        }),
      );
      expect(() => service.listEvidenceDeletionExceptions()).toThrowError(
        expect.objectContaining({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        }),
      );
    };

    // Round 1
    readBoth();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.getInFlightGovernanceSelects()).toBe(1);
    expect(fixture.getGovernanceSelectCount() - 1).toBe(1);

    // Round 2 (10s timeout + 1s backoff)
    await vi.advanceTimersByTimeAsync(10_000 + 1_000);
    readBoth();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.getInFlightGovernanceSelects()).toBe(1);
    expect(fixture.getGovernanceSelectCount() - 1).toBe(1);

    // Round 3 (10s timeout + 2s backoff)
    await vi.advanceTimersByTimeAsync(10_000 + 2_000);
    readBoth();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.getInFlightGovernanceSelects()).toBe(1);
    expect(fixture.getGovernanceSelectCount() - 1).toBe(1);

    // Round 4 (10s timeout + 4s backoff)
    await vi.advanceTimersByTimeAsync(10_000 + 4_000);
    readBoth();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.getInFlightGovernanceSelects()).toBe(1);
    expect(fixture.getGovernanceSelectCount() - 1).toBe(1);

    // A newer mutation is ACKed while the hung SELECT is still in flight.
    const newerHold = makeHoldLog(
      "00000000-0000-4000-8000-000000000072",
      "hold-hung-newer-002",
      "artifact-hung-002",
      "2026-12-29T03:05:00.000Z",
    );
    await service.recordAuditLogAsync(newerHold);

    // The late-arriving stale snapshot resolves with only initialHold.
    hungSelect.resolve({
      rows: [
        {
          audit_id: initialHold.auditId,
          actor_id: initialHold.actorId,
          actor_ref: initialHold.actorId,
          actor_type: initialHold.actorType,
          tenant_id: initialHold.tenantId,
          module_name: initialHold.moduleName,
          action_name: initialHold.actionName,
          resource_type: initialHold.resourceType,
          resource_id: initialHold.resourceId,
          old_value: null,
          new_value: initialHold.newValuesSummary,
          request_id: initialHold.requestId,
          created_at: initialHold.createdAt,
        },
      ],
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(fixture.getInFlightGovernanceSelects()).toBe(0);
    expect(service.listEvidenceLegalHolds().map((h) => h.holdId)).toEqual([
      "hold-hung-newer-002",
      "hold-hung-initial-001",
    ]);
  });

  it("retries with a fresh governance SELECT after a hung SELECT eventually rejects and backoff expires", async () => {
    vi.useFakeTimers();
    const initialHold = makeHoldLog(
      "00000000-0000-4000-8000-000000000081",
      "hold-after-reject-001",
      "artifact-after-reject-001",
      "2026-12-29T03:00:00.000Z",
    );
    const hungSelect = createDeferred<{ rows: unknown[] }>();
    const fixture = createPoolBackedFixture({
      initialTrail: [initialHold],
      onGovernanceSelect: (attempt) => {
        if (attempt === 1) {
          const err = new Error("read ECONNRESET") as Error & { code?: string };
          err.code = "ECONNRESET";
          return Promise.reject(err);
        }
        if (attempt === 2) {
          return hungSelect.promise;
        }
        return undefined;
      },
    });

    const service = new AuditNotificationService(fixture.repository);
    await service.onModuleInit();

    expect(() => service.listEvidenceLegalHolds()).toThrowError(
      expect.objectContaining({
        status: 503,
        code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.getInFlightGovernanceSelects()).toBe(1);

    // Timeout fires at 10s, then hung SELECT rejects.
    await vi.advanceTimersByTimeAsync(10_000);
    hungSelect.reject(new Error("socket closed after timeout"));
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.getInFlightGovernanceSelects()).toBe(0);

    // After backoff expires, next read triggers a fresh SELECT and recovers.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(() => service.listEvidenceLegalHolds()).toThrowError(
      expect.objectContaining({
        status: 503,
        code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
      }),
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(fixture.getGovernanceSelectCount() - 1).toBe(2);
    expect(fixture.getInFlightGovernanceSelects()).toBe(0);
    expect(service.listEvidenceLegalHolds().map((h) => h.holdId)).toEqual([
      "hold-after-reject-001",
    ]);
  });

  for (const entity of ["hold", "exception"] as const) {
    for (const entrypoint of ["recordAuditLogAsync", "recordAuditLog"] as const) {
      for (const order of ["snapshot_then_insert", "insert_then_snapshot"] as const) {
        it(`does not resurrect terminal ${entity} or duplicate auditId when stale active event is retried via ${entrypoint} (${order})`, async () => {
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(new Date("2026-12-29T06:00:00.000Z"));
          const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
          const seedFixture = createPoolBackedFixture({ includeLoadRecent: true });
          const seedService = new AuditNotificationService(seedFixture.repository);
          await seedService.onModuleInit();
          const seedController = new AuditController(seedService);

          let creationLog: AuditLogRecord;
          if (entity === "hold") {
            const placed = await seedController.placeEvidenceLegalHold(
              {
                family: "audit_log",
                subjectId,
                caseNumber: "CASE-RETRY-001",
                reasonCode: "regulatory_inquiry",
                tenantId: "tenant-demo-001",
              },
              PLATFORM_IDENTITY,
              "req-retry-hold-create",
            );
            creationLog = seedFixture.stored.find(
              (row) =>
                row.resourceType === "evidence_legal_hold" &&
                row.resourceId === placed.data.holdId &&
                row.actionName === "place_evidence_legal_hold",
            )!;
            vi.setSystemTime(new Date("2026-12-29T06:00:01.000Z"));
            await seedController.releaseEvidenceLegalHold(
              placed.data.holdId,
              { releaseReason: "closed before retry" },
              PLATFORM_IDENTITY,
              "req-retry-hold-release",
            );
          } else {
            const registered =
              await seedController.registerEvidenceDeletionException(
                {
                  family: "audit_log",
                  subjectId,
                  sourceResourceType: "regulatory_request",
                  sourceResourceId: "REQ-RETRY-1",
                  reviewerActorId: PLATFORM_IDENTITY.actorId,
                  reviewerActorType: "platform_admin",
                  expiresAt: "2099-01-01T00:00:00.000Z",
                  reasonCode: "regulatory_request",
                  tenantId: "tenant-demo-001",
                },
                PLATFORM_IDENTITY,
                "req-retry-ex-create",
              );
            creationLog = seedFixture.stored.find(
              (row) =>
                row.resourceType === "evidence_deletion_exception" &&
                row.resourceId === registered.data.exceptionId &&
                row.actionName === "register_evidence_deletion_exception",
            )!;
            vi.setSystemTime(new Date("2026-12-29T06:00:01.000Z"));
            await seedController.resolveEvidenceDeletionException(
              registered.data.exceptionId,
              { resolutionNote: "resolved before retry" },
              PLATFORM_IDENTITY,
              "req-retry-ex-resolve",
            );
          }

          const seededGovernanceRows = seedFixture.stored.filter(
            (row) =>
              row.resourceType === "evidence_legal_hold" ||
              row.resourceType === "evidence_deletion_exception",
          );
          expect(seededGovernanceRows).toHaveLength(2);

          const snapshotGate = createDeferred<{ rows: unknown[] }>();
          const insertGate = createDeferred<void>();
          const fixture = createPoolBackedFixture({
            initialTrail: seededGovernanceRows,
            includeLoadRecent: true,
            onGovernanceSelect: (attempt) => {
              if (attempt === 1) {
                const err = new Error("read ECONNRESET") as Error & {
                  code?: string;
                };
                err.code = "ECONNRESET";
                return Promise.reject(err);
              }
              if (attempt === 2) {
                return snapshotGate.promise;
              }
              return undefined;
            },
            onInsert: (args) => {
              if (
                args[6] === "evidence_legal_hold" ||
                args[6] === "evidence_deletion_exception"
              ) {
                return insertGate.promise;
              }
              return undefined;
            },
          });

          const service = new AuditNotificationService(fixture.repository);
          await service.onModuleInit();
          const controller = new AuditController(service);

          expect(() => controller.listEvidenceLegalHolds()).toThrowError(
            expect.objectContaining({
              status: 503,
              code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
            }),
          );
          expect(() => controller.listEvidenceDeletionExceptions()).toThrowError(
            expect.objectContaining({
              status: 503,
              code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
            }),
          );

          // Advance clock so createAuditLogRecord computes a newer createdAt with
          // the exact same deterministic auditId.
          vi.setSystemTime(new Date("2026-12-29T06:00:05.000Z"));
          const {
            auditId: _omitAuditId,
            createdAt: _omitCreatedAt,
            ...retryInput
          } = creationLog;
          void _omitAuditId;
          void _omitCreatedAt;

          let asyncWrite: Promise<AuditLogRecord> | undefined;
          if (entrypoint === "recordAuditLogAsync") {
            asyncWrite = service.recordAuditLogAsync(retryInput);
          } else {
            service.recordAuditLog(retryInput);
          }
          await flushMicrotasks();

          const snapshotRows = seededGovernanceRows.map((row) =>
            fixture.toRow(row),
          );
          if (order === "snapshot_then_insert") {
            snapshotGate.resolve({ rows: snapshotRows });
            await flushMicrotasks();
            insertGate.resolve();
            await asyncWrite;
            await flushMicrotasks();
          } else {
            insertGate.resolve();
            await asyncWrite;
            await flushMicrotasks();
            snapshotGate.resolve({ rows: snapshotRows });
            await flushMicrotasks();
          }

          const restarted = new AuditNotificationService(fixture.repository);
          await restarted.onModuleInit();

          expect(
            service.getEvidenceSubjectGovernance("audit_log", subjectId)
              .deletionSuppressed,
          ).toBe(false);
          expect(
            restarted.getEvidenceSubjectGovernance("audit_log", subjectId)
              .deletionSuppressed,
          ).toBe(false);
          expect(
            service.getEvidenceSubjectGovernance("audit_log", subjectId),
          ).toEqual(
            restarted.getEvidenceSubjectGovernance("audit_log", subjectId),
          );

          const matchingLogs = service
            .getAuditLogsSnapshot()
            .filter(
              (row) =>
                row.auditId.toLowerCase() === creationLog.auditId.toLowerCase(),
            );
          expect(matchingLogs).toHaveLength(1);
          expect(matchingLogs[0]?.createdAt).toBe(creationLog.createdAt);
        });
      }
    }
  }

  it("does not resurrect terminal hold when creation row is outside loadRecent window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-29T06:00:00.000Z"));
    const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
    const seedFixture = createPoolBackedFixture({ includeLoadRecent: false });
    const seedService = new AuditNotificationService(seedFixture.repository);
    await seedService.onModuleInit();
    const seedController = new AuditController(seedService);

    const placed = await seedController.placeEvidenceLegalHold(
      {
        family: "audit_log",
        subjectId,
        caseNumber: "CASE-RETRY-OLD-001",
        reasonCode: "regulatory_inquiry",
        tenantId: "tenant-demo-001",
      },
      PLATFORM_IDENTITY,
      "req-retry-old-create",
    );
    const creationLog = seedFixture.stored.find(
      (row) =>
        row.resourceType === "evidence_legal_hold" &&
        row.resourceId === placed.data.holdId &&
        row.actionName === "place_evidence_legal_hold",
    )!;
    vi.setSystemTime(new Date("2026-12-29T06:00:01.000Z"));
    await seedController.releaseEvidenceLegalHold(
      placed.data.holdId,
      { releaseReason: "closed long ago" },
      PLATFORM_IDENTITY,
      "req-retry-old-release",
    );

    const seededRows = seedFixture.stored.filter(
      (row) => row.resourceType === "evidence_legal_hold",
    );
    const snapshotGate = createDeferred<{ rows: unknown[] }>();
    const insertGate = createDeferred<void>();
    const fixture = createPoolBackedFixture({
      initialTrail: seededRows,
      includeLoadRecent: false,
      onGovernanceSelect: (attempt) => {
        if (attempt === 1) {
          const err = new Error("read ECONNRESET") as Error & { code?: string };
          err.code = "ECONNRESET";
          return Promise.reject(err);
        }
        if (attempt === 2) {
          return snapshotGate.promise;
        }
        return undefined;
      },
      onInsert: (args) => {
        if (args[6] === "evidence_legal_hold") {
          return insertGate.promise;
        }
        return undefined;
      },
    });

    const service = new AuditNotificationService(fixture.repository);
    await service.onModuleInit();
    expect(() => service.listEvidenceLegalHolds()).toThrowError(
      expect.objectContaining({ status: 503 }),
    );

    vi.setSystemTime(new Date("2026-12-29T06:00:05.000Z"));
    const { auditId: _a, createdAt: _c, ...retryInput } = creationLog;
    void _a;
    void _c;
    const writePromise = service.recordAuditLogAsync(retryInput);
    await flushMicrotasks();

    insertGate.resolve();
    await writePromise;
    await flushMicrotasks();
    snapshotGate.resolve({ rows: seededRows.map((row) => fixture.toRow(row)) });
    await flushMicrotasks();

    expect(
      service.getEvidenceSubjectGovernance("audit_log", subjectId)
        .deletionSuppressed,
    ).toBe(false);
    expect(
      service
        .getAuditLogsSnapshot()
        .filter(
          (row) =>
            row.auditId.toLowerCase() === creationLog.auditId.toLowerCase(),
        ),
    ).toHaveLength(0);
  });

  // Round 4 Finding 1A: committed command response held while same-ID retry completes first.
  for (const entity of ["hold", "exception"] as const) {
    for (const retryEntrypoint of ["recordAuditLogAsync", "recordAuditLog"] as const) {
      for (const responseOrder of ["retry_first", "original_first"] as const) {
        it(`keeps protection and audit list entry for committed ${entity} command when retry via ${retryEntrypoint} completes (${responseOrder})`, async () => {
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(new Date("2026-12-29T07:00:00.000Z"));
          const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
          const expectedResourceType =
            entity === "hold"
              ? "evidence_legal_hold"
              : "evidence_deletion_exception";

          const firstInsertCommitted = createDeferred<string>();
          const firstInsertResponseGate = createDeferred<void>();
          const retryInsertDone = createDeferred<number>();
          const retryFindByIdDone = createDeferred<void>();
          let sawRetryInsert = false;

          const fixture = createPoolBackedFixture({
            includeLoadRecent: true,
            onGovernanceSelect: (attempt) => {
              if (attempt === 1) {
                const err = new Error("read ECONNRESET") as Error & {
                  code?: string;
                };
                err.code = "ECONNRESET";
                return Promise.reject(err);
              }
              return undefined;
            },
            onInsertResponse: async (args, rowCount) => {
              if (args[6] !== expectedResourceType) {
                return;
              }
              if (rowCount === 1) {
                firstInsertCommitted.resolve(String(args[0]).toLowerCase());
                await firstInsertResponseGate.promise;
              } else {
                sawRetryInsert = true;
                retryInsertDone.resolve(rowCount);
              }
            },
            onFindById: (auditId) => {
              if (sawRetryInsert) {
                const found = fixture.stored.find(
                  (row) => row.auditId.toLowerCase() === auditId,
                );
                retryFindByIdDone.resolve();
                return Promise.resolve({
                  rows: found ? [fixture.toRow(found)] : [],
                });
              }
              return undefined;
            },
          });

          const service = new AuditNotificationService(fixture.repository);
          await service.onModuleInit();
          const controller = new AuditController(service);

          const commandPromise =
            entity === "hold"
              ? controller.placeEvidenceLegalHold(
                  {
                    family: "audit_log",
                    subjectId,
                    caseNumber: "CASE-R4-1A-001",
                    reasonCode: "regulatory_inquiry",
                    tenantId: "tenant-demo-001",
                  },
                  PLATFORM_IDENTITY,
                  "req-r4-1a-hold",
                )
              : controller.registerEvidenceDeletionException(
                  {
                    family: "audit_log",
                    subjectId,
                    sourceResourceType: "regulatory_request",
                    sourceResourceId: "REQ-R4-1A-1",
                    reviewerActorId: PLATFORM_IDENTITY.actorId,
                    reviewerActorType: "platform_admin",
                    expiresAt: "2099-01-01T00:00:00.000Z",
                    reasonCode: "regulatory_request",
                    tenantId: "tenant-demo-001",
                  },
                  PLATFORM_IDENTITY,
                  "req-r4-1a-ex",
                );

          const committedAuditId = await firstInsertCommitted.promise;
          const committedRow = await fixture.repository.findById(committedAuditId);
          expect(committedRow).not.toBeNull();
          const {
            auditId: _omitAuditId,
            createdAt: _omitCreatedAt,
            ...retryInput
          } = committedRow!;
          void _omitAuditId;
          void _omitCreatedAt;

          vi.setSystemTime(new Date("2026-12-29T07:00:01.000Z"));
          let commandResult: { data: Record<string, unknown> };
          let retryWrite: Promise<AuditLogRecord> | undefined;

          if (responseOrder === "retry_first") {
            if (retryEntrypoint === "recordAuditLogAsync") {
              retryWrite = service.recordAuditLogAsync(retryInput);
            } else {
              service.recordAuditLog(retryInput);
            }
            expect(await retryInsertDone.promise).toBe(0);
            await retryFindByIdDone.promise;
            await retryWrite;
            await flushMicrotasks();

            firstInsertResponseGate.resolve();
            commandResult = await commandPromise;
          } else {
            firstInsertResponseGate.resolve();
            commandResult = await commandPromise;

            if (retryEntrypoint === "recordAuditLogAsync") {
              retryWrite = service.recordAuditLogAsync(retryInput);
            } else {
              service.recordAuditLog(retryInput);
            }
            expect(await retryInsertDone.promise).toBe(0);
            await retryWrite;
            await flushMicrotasks();
          }

          expect(commandResult.data.status).toBe("active");
          if (entity === "hold") {
            expect(
              controller.listEvidenceLegalHolds().data.items.map((h) => h.holdId),
            ).toContain(commandResult.data.holdId);
          } else {
            expect(
              controller
                .listEvidenceDeletionExceptions()
                .data.items.map((e) => e.exceptionId),
            ).toContain(commandResult.data.exceptionId);
          }
          expect(
            service.getEvidenceSubjectGovernance("audit_log", subjectId)
              .deletionSuppressed,
          ).toBe(true);

          const listedMatches = controller
            .listAuditLogs(PLATFORM_IDENTITY)
            .data.items.filter(
              (row) => row.auditId.toLowerCase() === committedAuditId,
            );
          expect(listedMatches).toHaveLength(1);
          expect(listedMatches[0]?.createdAt).toBe(committedRow!.createdAt);

          const byIdMatches = (
            await controller.listAuditLogs(
              PLATFORM_IDENTITY,
              undefined,
              committedAuditId,
            )
          ).data.items;
          expect(byIdMatches).toHaveLength(1);
          expect(byIdMatches[0]?.createdAt).toBe(committedRow!.createdAt);

          const restarted = new AuditNotificationService(fixture.repository);
          await restarted.onModuleInit();
          expect(
            restarted.getEvidenceSubjectGovernance("audit_log", subjectId)
              .deletionSuppressed,
          ).toBe(true);
          expect(
            new AuditController(restarted)
              .listAuditLogs(PLATFORM_IDENTITY)
              .data.items.filter(
                (row) => row.auditId.toLowerCase() === committedAuditId,
              ),
          ).toHaveLength(1);
        });
      }
    }
  }

  // Round 4 Finding 1B: recordAuditLog/recordAuditLogAsync new event with held empty snapshot and retry.
  for (const entity of ["hold", "exception"] as const) {
    for (const entrypoint of ["recordAuditLogAsync", "recordAuditLog"] as const) {
      for (const mode of [
        "retry_first_snapshot_before",
        "retry_first_snapshot_after",
        "original_first_snapshot_after",
      ] as const) {
        it(`keeps protection and audit list entry for new ${entity} via ${entrypoint} during held empty snapshot (${mode})`, async () => {
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(new Date("2026-12-29T07:10:00.000Z"));
          const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
          const expectedResourceType =
            entity === "hold"
              ? "evidence_legal_hold"
              : "evidence_deletion_exception";

          const seedFixture = createPoolBackedFixture({ includeLoadRecent: true });
          const seedService = new AuditNotificationService(seedFixture.repository);
          await seedService.onModuleInit();
          const seedController = new AuditController(seedService);
          if (entity === "hold") {
            await seedController.placeEvidenceLegalHold(
              {
                family: "audit_log",
                subjectId,
                caseNumber: "CASE-R4-1B-001",
                reasonCode: "regulatory_inquiry",
                tenantId: "tenant-demo-001",
              },
              PLATFORM_IDENTITY,
              "req-r4-1b-hold",
            );
          } else {
            await seedController.registerEvidenceDeletionException(
              {
                family: "audit_log",
                subjectId,
                sourceResourceType: "regulatory_request",
                sourceResourceId: "REQ-R4-1B-1",
                reviewerActorId: PLATFORM_IDENTITY.actorId,
                reviewerActorType: "platform_admin",
                expiresAt: "2099-01-01T00:00:00.000Z",
                reasonCode: "regulatory_request",
                tenantId: "tenant-demo-001",
              },
              PLATFORM_IDENTITY,
              "req-r4-1b-ex",
            );
          }
          const seededEvent = seedFixture.stored.find(
            (row) => row.resourceType === expectedResourceType,
          )!;
          const {
            auditId: _omitAuditId,
            createdAt: _omitCreatedAt,
            ...eventInput
          } = seededEvent;
          void _omitAuditId;
          void _omitCreatedAt;

          const snapshotGate = createDeferred<{ rows: unknown[] }>();
          const firstInsertCommitted = createDeferred<string>();
          const firstInsertResponseGate = createDeferred<void>();
          const retryInsertDone = createDeferred<number>();
          const retryFindByIdStarted = createDeferred<void>();
          const retryFindByIdGate = createDeferred<void>();
          const retryFindByIdDone = createDeferred<void>();
          let sawRetryInsert = false;

          const fixture = createPoolBackedFixture({
            includeLoadRecent: true,
            onGovernanceSelect: (attempt) => {
              if (attempt === 1) {
                const err = new Error("read ECONNRESET") as Error & {
                  code?: string;
                };
                err.code = "ECONNRESET";
                return Promise.reject(err);
              }
              if (attempt === 2) {
                return snapshotGate.promise;
              }
              return undefined;
            },
            onInsertResponse: async (args, rowCount) => {
              if (args[6] !== expectedResourceType) {
                return;
              }
              if (rowCount === 1) {
                firstInsertCommitted.resolve(String(args[0]).toLowerCase());
                await firstInsertResponseGate.promise;
              } else {
                sawRetryInsert = true;
                retryInsertDone.resolve(rowCount);
              }
            },
            onFindById: (auditId) => {
              if (sawRetryInsert) {
                const found = fixture.stored.find(
                  (row) => row.auditId.toLowerCase() === auditId,
                );
                retryFindByIdStarted.resolve();
                return retryFindByIdGate.promise.then(() => {
                  retryFindByIdDone.resolve();
                  return {
                    rows: found ? [fixture.toRow(found)] : [],
                  };
                });
              }
              return undefined;
            },
          });

          const service = new AuditNotificationService(fixture.repository);
          await service.onModuleInit();
          const controller = new AuditController(service);

          // Hold recovery SELECT #2 with an empty snapshot that does not contain the new event.
          expect(() => controller.listEvidenceLegalHolds()).toThrowError(
            expect.objectContaining({
              status: 503,
              code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
            }),
          );

          const originalWrite =
            entrypoint === "recordAuditLogAsync"
              ? service.recordAuditLogAsync(eventInput)
              : (service.recordAuditLog(eventInput), undefined);
          const committedAuditId = await firstInsertCommitted.promise;
          const originalCreatedAt = fixture.stored.find(
            (row) => row.auditId.toLowerCase() === committedAuditId,
          )!.createdAt;

          vi.setSystemTime(new Date("2026-12-29T07:10:01.000Z"));
          if (mode === "original_first_snapshot_after") {
            retryFindByIdGate.resolve();
            firstInsertResponseGate.resolve();
            await originalWrite;
            await flushMicrotasks();

            const retryWrite =
              entrypoint === "recordAuditLogAsync"
                ? service.recordAuditLogAsync(eventInput)
                : (service.recordAuditLog(eventInput), undefined);
            expect(await retryInsertDone.promise).toBe(0);
            await retryWrite;
            await flushMicrotasks();

            snapshotGate.resolve({ rows: [] });
            await flushMicrotasks();
          } else {
            const retryWrite =
              entrypoint === "recordAuditLogAsync"
                ? service.recordAuditLogAsync(eventInput)
                : (service.recordAuditLog(eventInput), undefined);
            expect(await retryInsertDone.promise).toBe(0);
            await retryFindByIdStarted.promise;

            if (mode === "retry_first_snapshot_before") {
              // Resolve the empty snapshot BEFORE either write response completes.
              snapshotGate.resolve({ rows: [] });
              await flushMicrotasks();
              retryFindByIdGate.resolve();
              await retryFindByIdDone.promise;
              await retryWrite;
              await flushMicrotasks();
              firstInsertResponseGate.resolve();
              await originalWrite;
              await flushMicrotasks();
            } else {
              retryFindByIdGate.resolve();
              await retryFindByIdDone.promise;
              await retryWrite;
              await flushMicrotasks();
              firstInsertResponseGate.resolve();
              await originalWrite;
              await flushMicrotasks();
              snapshotGate.resolve({ rows: [] });
              await flushMicrotasks();
            }
          }

          if (entity === "hold") {
            expect(
              controller.listEvidenceLegalHolds().data.items.map((h) => h.holdId),
            ).toContain(seededEvent.resourceId);
          } else {
            expect(
              controller
                .listEvidenceDeletionExceptions()
                .data.items.map((e) => e.exceptionId),
            ).toContain(seededEvent.resourceId);
          }
          expect(
            service.getEvidenceSubjectGovernance("audit_log", subjectId)
              .deletionSuppressed,
          ).toBe(true);

          const listedMatches = controller
            .listAuditLogs(PLATFORM_IDENTITY)
            .data.items.filter(
              (row) => row.auditId.toLowerCase() === committedAuditId,
            );
          expect(listedMatches).toHaveLength(1);
          expect(listedMatches[0]?.createdAt).toBe(originalCreatedAt);

          const byIdMatches = (
            await controller.listAuditLogs(
              PLATFORM_IDENTITY,
              undefined,
              committedAuditId,
            )
          ).data.items;
          expect(byIdMatches).toHaveLength(1);
          expect(byIdMatches[0]?.createdAt).toBe(originalCreatedAt);

          const restarted = new AuditNotificationService(fixture.repository);
          await restarted.onModuleInit();
          expect(
            restarted.getEvidenceSubjectGovernance("audit_log", subjectId)
              .deletionSuppressed,
          ).toBe(true);
        });
      }
    }
  }

  // Round 4 Finding 2: genuinely new event seen in recovery snapshot before INSERT response returns
  // must still appear once in the recent audit list without dumping older historical rows.
  for (const entity of ["hold", "exception"] as const) {
    for (const entrypoint of ["recordAuditLogAsync", "recordAuditLog"] as const) {
      for (const order of ["snapshot_first", "insert_first"] as const) {
        it(`records newly inserted ${entity} via ${entrypoint} in recent audit list without dumping history (${order})`, async () => {
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(new Date("2026-12-29T07:20:00.000Z"));
          const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
          const expectedResourceType =
            entity === "hold"
              ? "evidence_legal_hold"
              : "evidence_deletion_exception";

          const historicalHold = makeHoldLog(
            "00000000-0000-4000-8000-000000000201",
            "hold-historical-001",
            "artifact-historical-001",
            "2026-12-20T00:00:00.000Z",
          );

          const seedFixture = createPoolBackedFixture({ includeLoadRecent: true });
          const seedService = new AuditNotificationService(seedFixture.repository);
          await seedService.onModuleInit();
          const seedController = new AuditController(seedService);
          if (entity === "hold") {
            await seedController.placeEvidenceLegalHold(
              {
                family: "audit_log",
                subjectId,
                caseNumber: "CASE-R4-2-001",
                reasonCode: "regulatory_inquiry",
                tenantId: "tenant-demo-001",
              },
              PLATFORM_IDENTITY,
              "req-r4-2-hold",
            );
          } else {
            await seedController.registerEvidenceDeletionException(
              {
                family: "audit_log",
                subjectId,
                sourceResourceType: "regulatory_request",
                sourceResourceId: "REQ-R4-2-1",
                reviewerActorId: PLATFORM_IDENTITY.actorId,
                reviewerActorType: "platform_admin",
                expiresAt: "2099-01-01T00:00:00.000Z",
                reasonCode: "regulatory_request",
                tenantId: "tenant-demo-001",
              },
              PLATFORM_IDENTITY,
              "req-r4-2-ex",
            );
          }
          const seededEvent = seedFixture.stored.find(
            (row) => row.resourceType === expectedResourceType,
          )!;
          const {
            auditId: _omitAuditId,
            createdAt: _omitCreatedAt,
            ...eventInput
          } = seededEvent;
          void _omitAuditId;
          void _omitCreatedAt;

          const insertCommitted = createDeferred<string>();
          const insertResponseGate = createDeferred<void>();
          const snapshotSelected = createDeferred<void>();
          const snapshotGate = createDeferred<{ rows: unknown[] }>();
          let snapshotRowsAtSelect: unknown[] = [];

          const fixture = createPoolBackedFixture({
            initialTrail: [historicalHold],
            includeLoadRecent: false,
            onGovernanceSelect: (attempt) => {
              if (attempt === 1) {
                const err = new Error("read ECONNRESET") as Error & {
                  code?: string;
                };
                err.code = "ECONNRESET";
                return Promise.reject(err);
              }
              if (attempt === 2) {
                snapshotRowsAtSelect = fixture.stored
                  .filter(
                    (row) =>
                      row.resourceType === "evidence_legal_hold" ||
                      row.resourceType === "evidence_deletion_exception",
                  )
                  .sort((left, right) =>
                    left.createdAt.localeCompare(right.createdAt),
                  )
                  .map((row) => fixture.toRow(row));
                snapshotSelected.resolve();
                return snapshotGate.promise;
              }
              return undefined;
            },
            onInsertResponse: async (args, rowCount) => {
              if (args[6] === expectedResourceType && rowCount === 1) {
                insertCommitted.resolve(String(args[0]).toLowerCase());
                await insertResponseGate.promise;
              }
            },
          });

          const service = new AuditNotificationService(fixture.repository);
          await service.onModuleInit();
          const controller = new AuditController(service);

          const writePromise =
            entrypoint === "recordAuditLogAsync"
              ? service.recordAuditLogAsync(eventInput)
              : (service.recordAuditLog(eventInput), undefined);
          const newAuditId = await insertCommitted.promise;

          // Recovery SELECT #2 executes after the real INSERT committed, so the snapshot
          // includes both historicalHold and the new event.
          expect(() => controller.listEvidenceLegalHolds()).toThrowError(
            expect.objectContaining({
              status: 503,
              code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
            }),
          );
          await snapshotSelected.promise;
          expect(
            snapshotRowsAtSelect.some(
              (row) =>
                (row as { audit_id: string }).audit_id.toLowerCase() ===
                newAuditId,
            ),
          ).toBe(true);

          if (order === "snapshot_first") {
            snapshotGate.resolve({ rows: snapshotRowsAtSelect });
            await flushMicrotasks();
            insertResponseGate.resolve();
            await writePromise;
            await flushMicrotasks();
          } else {
            insertResponseGate.resolve();
            await writePromise;
            await flushMicrotasks();
            snapshotGate.resolve({ rows: snapshotRowsAtSelect });
            await flushMicrotasks();
          }

          expect(
            service.getEvidenceSubjectGovernance("audit_log", subjectId)
              .deletionSuppressed,
          ).toBe(true);

          const listed = controller.listAuditLogs(PLATFORM_IDENTITY).data.items;
          expect(
            listed.filter((row) => row.auditId.toLowerCase() === newAuditId),
          ).toHaveLength(1);
          expect(
            listed.filter(
              (row) =>
                row.auditId.toLowerCase() ===
                historicalHold.auditId.toLowerCase(),
            ),
          ).toHaveLength(0);

          const byId = (
            await controller.listAuditLogs(
              PLATFORM_IDENTITY,
              undefined,
              newAuditId,
            )
          ).data.items;
          expect(byId).toHaveLength(1);

          const restartFixture = createPoolBackedFixture({
            initialTrail: fixture.stored,
            includeLoadRecent: true,
          });
          const restarted = new AuditNotificationService(
            restartFixture.repository,
          );
          await restarted.onModuleInit();
          expect(
            new AuditController(restarted)
              .listAuditLogs(PLATFORM_IDENTITY)
              .data.items.filter(
                (row) => row.auditId.toLowerCase() === newAuditId,
              ),
          ).toHaveLength(1);
        });
      }
    }
  }

  // Round 4 Finding 3: stale active retry with failing findById must not forge +5000ms timestamp.
  for (const entity of ["hold", "exception"] as const) {
    for (const entrypoint of ["recordAuditLogAsync", "recordAuditLog"] as const) {
      it(`does not forge +5000ms timestamp when stale ${entity} retry via ${entrypoint} hits findById ECONNRESET`, async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const t0 = "2026-12-29T07:30:00.000Z";
        vi.setSystemTime(new Date(t0));
        const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
        const expectedResourceType =
          entity === "hold"
            ? "evidence_legal_hold"
            : "evidence_deletion_exception";

        const seedFixture = createPoolBackedFixture({ includeLoadRecent: true });
        const seedService = new AuditNotificationService(seedFixture.repository);
        await seedService.onModuleInit();
        const seedController = new AuditController(seedService);

        let creationLog: AuditLogRecord;
        if (entity === "hold") {
          const placed = await seedController.placeEvidenceLegalHold(
            {
              family: "audit_log",
              subjectId,
              caseNumber: "CASE-R4-3-001",
              reasonCode: "regulatory_inquiry",
              tenantId: "tenant-demo-001",
            },
            PLATFORM_IDENTITY,
            "req-r4-3-hold-create",
          );
          creationLog = seedFixture.stored.find(
            (row) =>
              row.resourceType === "evidence_legal_hold" &&
              row.resourceId === placed.data.holdId &&
              row.actionName === "place_evidence_legal_hold",
          )!;
          vi.setSystemTime(new Date("2026-12-29T07:30:01.000Z"));
          await seedController.releaseEvidenceLegalHold(
            placed.data.holdId,
            { releaseReason: "closed before stale retry" },
            PLATFORM_IDENTITY,
            "req-r4-3-hold-release",
          );
        } else {
          const registered =
            await seedController.registerEvidenceDeletionException(
              {
                family: "audit_log",
                subjectId,
                sourceResourceType: "regulatory_request",
                sourceResourceId: "REQ-R4-3-1",
                reviewerActorId: PLATFORM_IDENTITY.actorId,
                reviewerActorType: "platform_admin",
                expiresAt: "2099-01-01T00:00:00.000Z",
                reasonCode: "regulatory_request",
                tenantId: "tenant-demo-001",
              },
              PLATFORM_IDENTITY,
              "req-r4-3-ex-create",
            );
          creationLog = seedFixture.stored.find(
            (row) =>
              row.resourceType === "evidence_deletion_exception" &&
              row.resourceId === registered.data.exceptionId &&
              row.actionName === "register_evidence_deletion_exception",
          )!;
          vi.setSystemTime(new Date("2026-12-29T07:30:01.000Z"));
          await seedController.resolveEvidenceDeletionException(
            registered.data.exceptionId,
            { resolutionNote: "resolved before stale retry" },
            PLATFORM_IDENTITY,
            "req-r4-3-ex-resolve",
          );
        }

        const seededRows = seedFixture.stored.filter(
          (row) => row.resourceType === expectedResourceType,
        );
        expect(seededRows).toHaveLength(2);

        const snapshotGate = createDeferred<{ rows: unknown[] }>();
        const retryInsertDone = createDeferred<number>();
        let failNextFindById = true;
        const fixture = createPoolBackedFixture({
          initialTrail: seededRows,
          includeLoadRecent: true,
          onLoadRecent: () => {
            const err = new Error("read ECONNRESET") as Error & {
              code?: string;
            };
            err.code = "ECONNRESET";
            return Promise.reject(err);
          },
          onGovernanceSelect: (attempt) => {
            if (attempt === 1) {
              const err = new Error("read ECONNRESET") as Error & {
                code?: string;
              };
              err.code = "ECONNRESET";
              return Promise.reject(err);
            }
            if (attempt === 2) {
              return snapshotGate.promise;
            }
            return undefined;
          },
          onInsertResponse: async (args, rowCount) => {
            if (args[6] === expectedResourceType) {
              retryInsertDone.resolve(rowCount);
            }
          },
          onFindById: () => {
            if (failNextFindById) {
              failNextFindById = false;
              const err = new Error("read ECONNRESET") as Error & {
                code?: string;
              };
              err.code = "ECONNRESET";
              return Promise.reject(err);
            }
            return undefined;
          },
        });

        const service = new AuditNotificationService(fixture.repository);
        await service.onModuleInit();
        const controller = new AuditController(service);

        expect(() => controller.listEvidenceLegalHolds()).toThrowError(
          expect.objectContaining({
            status: 503,
            code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
          }),
        );

        vi.setSystemTime(new Date("2026-12-29T07:30:05.000Z"));
        const {
          auditId: _omitAuditId,
          createdAt: _omitCreatedAt,
          ...retryInput
        } = creationLog;
        void _omitAuditId;
        void _omitCreatedAt;

        if (entrypoint === "recordAuditLogAsync") {
          const retryPromise = service.recordAuditLogAsync(retryInput);
          const assertion = expect(retryPromise).rejects.toThrow("read ECONNRESET");
          expect(await retryInsertDone.promise).toBe(0);
          await assertion;
        } else {
          service.recordAuditLog(retryInput);
          expect(await retryInsertDone.promise).toBe(0);
          await flushMicrotasks();
        }

        snapshotGate.resolve({
          rows: seededRows.map((row) => fixture.toRow(row)),
        });
        await flushMicrotasks();

        const listedMatches = controller
          .listAuditLogs(PLATFORM_IDENTITY)
          .data.items.filter(
            (row) =>
              row.auditId.toLowerCase() === creationLog.auditId.toLowerCase(),
          );
        expect(listedMatches).toHaveLength(0);

        const byIdMatches = (
          await controller.listAuditLogs(
            PLATFORM_IDENTITY,
            undefined,
            creationLog.auditId,
          )
        ).data.items;
        expect(byIdMatches).toHaveLength(1);
        expect(byIdMatches[0]?.createdAt).toBe(t0);

        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(false);

        const restartFixture = createPoolBackedFixture({
          initialTrail: seededRows,
          includeLoadRecent: true,
        });
        const restarted = new AuditNotificationService(
          restartFixture.repository,
        );
        await restarted.onModuleInit();
        expect(
          restarted.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(false);
        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId),
        ).toEqual(
          restarted.getEvidenceSubjectGovernance("audit_log", subjectId),
        );
      });
    }
  }

  // Round 5 Finding 1: post-commit disconnect (ECONNRESET after rowCount=1) on formal governance commands.
  const makeCodedError = (message: string, code: string) => {
    const err = new Error(message) as Error & { code?: string };
    err.code = code;
    return err;
  };

  const makeNodeConnectError = (input: {
    code: string;
    errno: number;
    address: string;
    port?: number;
    syscall?: string;
    message?: string;
  }) => {
    const target =
      input.port !== undefined ? `${input.address}:${input.port}` : input.address;
    const syscall = input.syscall ?? "connect";
    const err = new Error(
      input.message ?? `${syscall} ${input.code} ${target}`,
    ) as Error & {
      code: string;
      errno: number;
      syscall: string;
      address: string;
      port?: number;
    };
    err.code = input.code;
    err.errno = input.errno;
    err.syscall = syscall;
    err.address = input.address;
    if (input.port !== undefined) {
      err.port = input.port;
    }
    return err;
  };

  const makeNodeGetaddrinfoError = (input: {
    code: string;
    errno: number;
    hostname: string;
    message?: string;
  }) => {
    const err = new Error(
      input.message ?? `getaddrinfo ${input.code} ${input.hostname}`,
    ) as Error & {
      code: string;
      errno: number;
      syscall: string;
      hostname: string;
    };
    err.code = input.code;
    err.errno = input.errno;
    err.syscall = "getaddrinfo";
    err.hostname = input.hostname;
    return err;
  };

  const makeHoldCommand = (subjectId: string, caseNumber: string) => ({
    family: "audit_log" as const,
    subjectId,
    caseNumber,
    reasonCode: "regulatory_inquiry" as const,
    tenantId: "tenant-demo-001",
  });

  const makeExceptionCommand = (subjectId: string, sourceResourceId: string) => ({
    family: "audit_log" as const,
    subjectId,
    sourceResourceType: "regulatory_request",
    sourceResourceId,
    reviewerActorId: PLATFORM_IDENTITY.actorId,
    reviewerActorType: "platform_admin" as const,
    expiresAt: "2099-01-01T00:00:00.000Z",
    reasonCode: "regulatory_request" as const,
    tenantId: "tenant-demo-001",
  });

  for (const entity of ["hold", "exception"] as const) {
    const expectedResourceType =
      entity === "hold"
        ? "evidence_legal_hold"
        : "evidence_deletion_exception";
    const duplicateCode =
      entity === "hold"
        ? "EVIDENCE_LEGAL_HOLD_ALREADY_ACTIVE"
        : "EVIDENCE_DELETION_EXCEPTION_ALREADY_ACTIVE";
    const terminalDuplicateCode =
      entity === "hold"
        ? "EVIDENCE_LEGAL_HOLD_ALREADY_RELEASED"
        : "EVIDENCE_DELETION_EXCEPTION_NOT_ACTIVE";

    it(`immediately confirms authoritative state after post-commit ECONNRESET on formal ${entity} create command when DB is reachable`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = "2026-12-29T08:00:00.000Z";
      vi.setSystemTime(new Date(t0));
      const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
      let failOnceAfterInsert = true;
      let committedAuditId = "";

      const fixture = createPoolBackedFixture({
        includeLoadRecent: true,
        onGovernanceSelect: (attempt) => {
          if (attempt === 1) {
            return Promise.reject(
              makeCodedError("read ECONNRESET", "ECONNRESET"),
            );
          }
          return undefined;
        },
        onInsertResponse: async (args, rowCount) => {
          if (args[6] === expectedResourceType && rowCount === 1) {
            committedAuditId = String(args[0]).toLowerCase();
            if (failOnceAfterInsert) {
              failOnceAfterInsert = false;
              throw makeCodedError("read ECONNRESET", "ECONNRESET");
            }
          }
        },
      });

      const service = new AuditNotificationService(fixture.repository);
      await service.onModuleInit();
      const controller = new AuditController(service);

      const sendCreate = () =>
        entity === "hold"
          ? controller.placeEvidenceLegalHold(
              makeHoldCommand(subjectId, "CASE-R5-1A-001"),
              PLATFORM_IDENTITY,
              "req-r5-1a-hold",
            )
          : controller.registerEvidenceDeletionException(
              makeExceptionCommand(subjectId, "REQ-R5-1A-1"),
              PLATFORM_IDENTITY,
              "req-r5-1a-ex",
            );

      await expect(sendCreate()).rejects.toThrow("read ECONNRESET");
      expect(committedAuditId).not.toBe("");
      // Confirmation SELECT #3 ran immediately inside commitEvidenceGovernanceLog.
      expect(fixture.getGovernanceSelectCount()).toBe(3);

      const byId = await service.readAuditLogById(
        committedAuditId,
        PLATFORM_IDENTITY,
      );
      expect(byId).toHaveLength(1);
      expect(byId[0]?.newValuesSummary?.status).toBe("active");

      const restarted = new AuditNotificationService(fixture.repository);
      await restarted.onModuleInit();
      expect(
        restarted.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(true);

      // Original instance immediately reflects the committed active protection and recent audit row.
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(true);
      if (entity === "hold") {
        expect(service.listEvidenceLegalHolds()).toHaveLength(1);
      } else {
        expect(service.listEvidenceDeletionExceptions()).toHaveLength(1);
      }
      const listedMatches = controller
        .listAuditLogs(PLATFORM_IDENTITY)
        .data.items.filter(
          (row) => row.auditId.toLowerCase() === committedAuditId,
        );
      expect(listedMatches).toHaveLength(1);
      expect(listedMatches[0]?.createdAt).toBe(t0);

      // Re-sending the exact same command + requestId rejects 409 and never creates a duplicate.
      await expect(sendCreate()).rejects.toMatchObject({
        status: 409,
        code: duplicateCode,
      });
      expect(
        fixture.stored.filter((row) => row.resourceType === expectedResourceType),
      ).toHaveLength(1);
      if (entity === "hold") {
        expect(service.listEvidenceLegalHolds()).toHaveLength(1);
        expect(restarted.listEvidenceLegalHolds()).toHaveLength(1);
      } else {
        expect(service.listEvidenceDeletionExceptions()).toHaveLength(1);
        expect(restarted.listEvidenceDeletionExceptions()).toHaveLength(1);
      }
    });

    it(`fails closed with 503 when confirmation SELECT also fails after post-commit ECONNRESET on formal ${entity} create command, then recovers`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = "2026-12-29T08:02:00.000Z";
      vi.setSystemTime(new Date(t0));
      const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
      let failOnceAfterInsert = true;
      let committedAuditId = "";

      const fixture = createPoolBackedFixture({
        includeLoadRecent: true,
        onGovernanceSelect: (attempt) => {
          if (attempt === 1 || attempt === 3) {
            return Promise.reject(
              makeCodedError("read ECONNRESET", "ECONNRESET"),
            );
          }
          return undefined;
        },
        onInsertResponse: async (args, rowCount) => {
          if (
            args[6] === expectedResourceType &&
            rowCount === 1 &&
            failOnceAfterInsert
          ) {
            failOnceAfterInsert = false;
            committedAuditId = String(args[0]).toLowerCase();
            throw makeCodedError("read ECONNRESET", "ECONNRESET");
          }
        },
      });

      const service = new AuditNotificationService(fixture.repository);
      await service.onModuleInit();
      const controller = new AuditController(service);

      const sendCreate = () =>
        entity === "hold"
          ? controller.placeEvidenceLegalHold(
              makeHoldCommand(subjectId, "CASE-R5-1A-FAIL-001"),
              PLATFORM_IDENTITY,
              "req-r5-1a-fail",
            )
          : controller.registerEvidenceDeletionException(
              makeExceptionCommand(subjectId, "REQ-R5-1A-FAIL-1"),
              PLATFORM_IDENTITY,
              "req-r5-1a-fail",
            );

      await expect(sendCreate()).rejects.toThrow("read ECONNRESET");
      expect(() =>
        service.getEvidenceSubjectGovernance("audit_log", subjectId),
      ).toThrowError(
        expect.objectContaining({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        }),
      );
      expect(() => service.listEvidenceLegalHolds()).toThrowError(
        expect.objectContaining({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        }),
      );
      expect(() => service.listEvidenceDeletionExceptions()).toThrowError(
        expect.objectContaining({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        }),
      );

      // Advance past backoff cooldown; explicit recoverEvidenceGovernance() runs SELECT #4.
      vi.setSystemTime(new Date("2026-12-29T08:02:02.000Z"));
      expect(await service.recoverEvidenceGovernance()).toBe(true);
      expect(fixture.getGovernanceSelectCount()).toBe(4);
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(true);
      if (entity === "hold") {
        expect(service.listEvidenceLegalHolds()).toHaveLength(1);
      } else {
        expect(service.listEvidenceDeletionExceptions()).toHaveLength(1);
      }
      const listedMatches = controller
        .listAuditLogs(PLATFORM_IDENTITY)
        .data.items.filter(
          (row) => row.auditId.toLowerCase() === committedAuditId,
        );
      expect(listedMatches).toHaveLength(1);
      expect(listedMatches[0]?.createdAt).toBe(t0);
    });

    it(`recovers before duplicate check on retry after post-commit ECONNRESET and failed confirmation SELECT for formal ${entity} create command`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-29T08:05:00.000Z"));
      const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
      let failOnceAfterInsert = true;

      const fixture = createPoolBackedFixture({
        includeLoadRecent: true,
        onGovernanceSelect: (attempt) => {
          if (attempt === 1 || attempt === 3) {
            return Promise.reject(
              makeCodedError("read ECONNRESET", "ECONNRESET"),
            );
          }
          return undefined;
        },
        onInsertResponse: async (args, rowCount) => {
          if (
            args[6] === expectedResourceType &&
            rowCount === 1 &&
            failOnceAfterInsert
          ) {
            failOnceAfterInsert = false;
            throw makeCodedError("read ECONNRESET", "ECONNRESET");
          }
        },
      });

      const service = new AuditNotificationService(fixture.repository);
      await service.onModuleInit();
      const controller = new AuditController(service);

      const sendCreate = () =>
        entity === "hold"
          ? controller.placeEvidenceLegalHold(
              makeHoldCommand(subjectId, "CASE-R5-1B-001"),
              PLATFORM_IDENTITY,
              "req-r5-1b-hold",
            )
          : controller.registerEvidenceDeletionException(
              makeExceptionCommand(subjectId, "REQ-R5-1B-1"),
              PLATFORM_IDENTITY,
              "req-r5-1b-ex",
            );

      await expect(sendCreate()).rejects.toThrow("read ECONNRESET");
      expect(() =>
        service.getEvidenceSubjectGovernance("audit_log", subjectId),
      ).toThrowError(
        expect.objectContaining({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        }),
      );

      // Advance past backoff cooldown and resend WITHOUT manual recoverEvidenceGovernance().
      vi.setSystemTime(new Date("2026-12-29T08:05:02.000Z"));
      await expect(sendCreate()).rejects.toMatchObject({
        status: 409,
        code: duplicateCode,
      });
      expect(fixture.getGovernanceSelectCount()).toBe(4);

      const storedGovernanceRows = fixture.stored.filter(
        (row) => row.resourceType === expectedResourceType,
      );
      expect(storedGovernanceRows).toHaveLength(1);
      if (entity === "hold") {
        expect(service.listEvidenceLegalHolds()).toHaveLength(1);
      } else {
        expect(service.listEvidenceDeletionExceptions()).toHaveLength(1);
      }

      const restarted = new AuditNotificationService(fixture.repository);
      await restarted.onModuleInit();
      if (entity === "hold") {
        expect(restarted.listEvidenceLegalHolds()).toHaveLength(1);
      } else {
        expect(restarted.listEvidenceDeletionExceptions()).toHaveLength(1);
      }
    });

    it(`preserves normal ACK duplicate guard and definite pre-write SQLSTATE rejection for formal ${entity} create command`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-29T08:10:00.000Z"));
      const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
      let rejectPreWriteOnce = true;

      const fixture = createPoolBackedFixture({
        includeLoadRecent: true,
        onInsert: async (args) => {
          if (args[6] === expectedResourceType && rejectPreWriteOnce) {
            rejectPreWriteOnce = false;
            throw makeCodedError("serialization failure", "40001");
          }
        },
      });

      const service = new AuditNotificationService(fixture.repository);
      await service.onModuleInit();
      const controller = new AuditController(service);
      const selectsBeforeReject = fixture.getGovernanceSelectCount();

      const sendCreate = () =>
        entity === "hold"
          ? controller.placeEvidenceLegalHold(
              makeHoldCommand(subjectId, "CASE-R5-1C-001"),
              PLATFORM_IDENTITY,
              "req-r5-1c-hold",
            )
          : controller.registerEvidenceDeletionException(
              makeExceptionCommand(subjectId, "REQ-R5-1C-1"),
              PLATFORM_IDENTITY,
              "req-r5-1c-ex",
            );

      await expect(sendCreate()).rejects.toThrow("serialization failure");

      // Definite pre-write SQLSTATE rejection keeps governance available with NO extra SELECT.
      expect(fixture.getGovernanceSelectCount()).toBe(selectsBeforeReject);
      expect(service.listEvidenceLegalHolds()).toEqual([]);
      expect(service.listEvidenceDeletionExceptions()).toEqual([]);

      const created = await sendCreate();
      expect(created.data.status).toBe("active");

      // Normal ACK duplicate guard rejects second call.
      await expect(sendCreate()).rejects.toMatchObject({
        status: 409,
        code: duplicateCode,
      });

      const storedGovernanceRows = fixture.stored.filter(
        (row) => row.resourceType === expectedResourceType,
      );
      expect(storedGovernanceRows).toHaveLength(1);
      const restarted = new AuditNotificationService(fixture.repository);
      await restarted.onModuleInit();
      if (entity === "hold") {
        expect(restarted.listEvidenceLegalHolds()).toHaveLength(1);
      } else {
        expect(restarted.listEvidenceDeletionExceptions()).toHaveLength(1);
      }
    });

    it(`keeps protection on rejected terminal command and fails closed on post-commit ECONNRESET for ${entity}`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-29T08:15:00.000Z"));
      const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
      let terminalMode:
        | "sqlstate"
        | "pre_econnreset_ok"
        | "pre_econnreset_down"
        | "post_econnreset_down" = "sqlstate";
      let failNextSelect = false;

      const fixture = createPoolBackedFixture({
        includeLoadRecent: true,
        onGovernanceSelect: () => {
          if (failNextSelect) {
            failNextSelect = false;
            return Promise.reject(
              makeCodedError("read ECONNRESET", "ECONNRESET"),
            );
          }
          return undefined;
        },
        onInsert: async (args) => {
          const isTerminal =
            args[5] === "release_evidence_legal_hold" ||
            args[5] === "resolve_evidence_deletion_exception";
          if (!isTerminal) {
            return;
          }
          if (terminalMode === "sqlstate") {
            throw makeCodedError("permission denied", "42501");
          }
          if (
            terminalMode === "pre_econnreset_ok" ||
            terminalMode === "pre_econnreset_down"
          ) {
            throw makeCodedError("read ECONNRESET", "ECONNRESET");
          }
        },
        onInsertResponse: async (args, rowCount) => {
          const isTerminal =
            args[5] === "release_evidence_legal_hold" ||
            args[5] === "resolve_evidence_deletion_exception";
          if (
            isTerminal &&
            rowCount === 1 &&
            terminalMode === "post_econnreset_down"
          ) {
            throw makeCodedError("read ECONNRESET", "ECONNRESET");
          }
        },
      });

      const service = new AuditNotificationService(fixture.repository);
      await service.onModuleInit();
      const controller = new AuditController(service);

      let entityId: string;
      if (entity === "hold") {
        const placed = await controller.placeEvidenceLegalHold(
          makeHoldCommand(subjectId, "CASE-R5-1C-TERM"),
          PLATFORM_IDENTITY,
          "req-r5-1c-term-create",
        );
        entityId = placed.data.holdId;
      } else {
        const registered = await controller.registerEvidenceDeletionException(
          makeExceptionCommand(subjectId, "REQ-R5-1C-TERM"),
          PLATFORM_IDENTITY,
          "req-r5-1c-term-create",
        );
        entityId = registered.data.exceptionId;
      }

      const sendTerminal = () =>
        entity === "hold"
          ? controller.releaseEvidenceLegalHold(
              entityId,
              { releaseReason: "attempt release" },
              PLATFORM_IDENTITY,
              "req-r5-1c-term-close",
            )
          : controller.resolveEvidenceDeletionException(
              entityId,
              { resolutionNote: "attempt resolve" },
              PLATFORM_IDENTITY,
              "req-r5-1c-term-close",
            );

      // Definite pre-write SQLSTATE rejection leaves protection active with NO extra SELECT.
      const selectsBeforeSqlstate = fixture.getGovernanceSelectCount();
      await expect(sendTerminal()).rejects.toThrow("permission denied");
      expect(fixture.getGovernanceSelectCount()).toBe(selectsBeforeSqlstate);
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(true);

      // Uncertain pre-write ECONNRESET cannot prove PG aborted the INSERT; fail closed 503
      // even when the immediate confirmation SELECT sees only the older active row.
      terminalMode = "pre_econnreset_ok";
      await expect(sendTerminal()).rejects.toThrow("read ECONNRESET");
      expect(fixture.getGovernanceSelectCount()).toBe(
        selectsBeforeSqlstate + 1,
      );
      expect(() =>
        service.getEvidenceSubjectGovernance("audit_log", subjectId),
      ).toThrowError(
        expect.objectContaining({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        }),
      );
      vi.setSystemTime(new Date("2026-12-29T08:15:02.000Z"));
      await expect(sendTerminal()).rejects.toMatchObject({
        status: 503,
        code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
      });

      // On a clean restarted instance, post-commit ECONNRESET with failing confirmation
      // SELECT fails closed 503, then after backoff retry recovers the committed terminal
      // row and rejects 409.
      const postService = new AuditNotificationService(fixture.repository);
      await postService.onModuleInit();
      const postController = new AuditController(postService);
      const sendPostTerminal = () =>
        entity === "hold"
          ? postController.releaseEvidenceLegalHold(
              entityId,
              { releaseReason: "attempt release" },
              PLATFORM_IDENTITY,
              "req-r5-1c-term-close",
            )
          : postController.resolveEvidenceDeletionException(
              entityId,
              { resolutionNote: "attempt resolve" },
              PLATFORM_IDENTITY,
              "req-r5-1c-term-close",
            );

      terminalMode = "post_econnreset_down";
      failNextSelect = true;
      await expect(sendPostTerminal()).rejects.toThrow("read ECONNRESET");
      expect(() =>
        postService.getEvidenceSubjectGovernance("audit_log", subjectId),
      ).toThrowError(
        expect.objectContaining({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        }),
      );
      vi.setSystemTime(new Date("2026-12-29T08:15:05.000Z"));
      await expect(sendPostTerminal()).rejects.toMatchObject({
        status: 409,
        code: terminalDuplicateCode,
      });

      expect(
        postService.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(false);
      const restarted = new AuditNotificationService(fixture.repository);
      await restarted.onModuleInit();
      expect(
        restarted.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(false);
      expect(
        fixture.stored.filter((row) => row.resourceType === expectedResourceType),
      ).toHaveLength(2);
    });
  }

  // Round 5 Finding 2: new event committed (rowCount=1) whose immediate findById throws ECONNRESET
  // while an earlier empty recovery snapshot is in flight (or resolves before error).
  const seedGovernanceEventInput = async (
    entity: "hold" | "exception",
    subjectId: string,
    seedTime: string,
  ) => {
    vi.setSystemTime(new Date(seedTime));
    const expectedResourceType =
      entity === "hold"
        ? "evidence_legal_hold"
        : "evidence_deletion_exception";
    const seedFixture = createPoolBackedFixture({ includeLoadRecent: true });
    const seedService = new AuditNotificationService(seedFixture.repository);
    await seedService.onModuleInit();
    const seedController = new AuditController(seedService);
    if (entity === "hold") {
      await seedController.placeEvidenceLegalHold(
        makeHoldCommand(subjectId, "CASE-R5-2-001"),
        PLATFORM_IDENTITY,
        "req-r5-2-hold",
      );
    } else {
      await seedController.registerEvidenceDeletionException(
        makeExceptionCommand(subjectId, "REQ-R5-2-1"),
        PLATFORM_IDENTITY,
        "req-r5-2-ex",
      );
    }
    const seededEvent = seedFixture.stored.find(
      (row) => row.resourceType === expectedResourceType,
    )!;
    const {
      auditId: _omitAuditId,
      createdAt: _omitCreatedAt,
      ...eventInput
    } = seededEvent;
    void _omitAuditId;
    void _omitCreatedAt;
    return { expectedResourceType, seededEvent, eventInput };
  };

  for (const entity of ["hold", "exception"] as const) {
    for (const entrypoint of ["recordAuditLogAsync", "recordAuditLog"] as const) {
      it(`does not let an older empty snapshot clear unconfirmed ${entity} written via ${entrypoint} when findById throws ECONNRESET (no retry)`, async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const t0 = "2026-12-29T08:20:00.000Z";
        const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
        const { expectedResourceType, seededEvent, eventInput } =
          await seedGovernanceEventInput(entity, subjectId, t0);

        const snapshotGate = createDeferred<{ rows: unknown[] }>();
        const insertCommitted = createDeferred<string>();
        const findByIdFailed = createDeferred<void>();
        let failFirstFindById = true;

        const fixture = createPoolBackedFixture({
          includeLoadRecent: true,
          onGovernanceSelect: (attempt) => {
            if (attempt === 1) {
              return Promise.reject(
                makeCodedError("read ECONNRESET", "ECONNRESET"),
              );
            }
            if (attempt === 2) {
              return snapshotGate.promise;
            }
            return undefined;
          },
          onInsertResponse: async (args, rowCount) => {
            if (args[6] === expectedResourceType && rowCount === 1) {
              insertCommitted.resolve(String(args[0]).toLowerCase());
            }
          },
          onFindById: () => {
            if (failFirstFindById) {
              failFirstFindById = false;
              findByIdFailed.resolve();
              return Promise.reject(
                makeCodedError("read ECONNRESET", "ECONNRESET"),
              );
            }
            return undefined;
          },
        });

        const service = new AuditNotificationService(fixture.repository);
        await service.onModuleInit();
        const controller = new AuditController(service);

        expect(() => controller.listEvidenceLegalHolds()).toThrowError(
          expect.objectContaining({ status: 503 }),
        );

        let writePromise: Promise<AuditLogRecord> | undefined;
        if (entrypoint === "recordAuditLogAsync") {
          writePromise = service.recordAuditLogAsync(eventInput);
          await expect(writePromise).rejects.toThrow("read ECONNRESET");
        } else {
          service.recordAuditLog(eventInput);
        }
        const committedAuditId = await insertCommitted.promise;
        await findByIdFailed.promise;
        await flushMicrotasks();

        // Release stale empty snapshot AFTER findById failed.
        snapshotGate.resolve({ rows: [] });
        await flushMicrotasks();

        expect(fixture.getGovernanceSelectCount()).toBeGreaterThanOrEqual(3);
        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(true);
        if (entity === "hold") {
          expect(
            controller.listEvidenceLegalHolds().data.items.map((h) => h.holdId),
          ).toEqual([seededEvent.resourceId]);
        } else {
          expect(
            controller
              .listEvidenceDeletionExceptions()
              .data.items.map((e) => e.exceptionId),
          ).toEqual([seededEvent.resourceId]);
        }
        const listedMatches = controller
          .listAuditLogs(PLATFORM_IDENTITY)
          .data.items.filter(
            (row) => row.auditId.toLowerCase() === committedAuditId,
          );
        expect(listedMatches).toHaveLength(1);
        expect(listedMatches[0]?.createdAt).toBe(t0);

        const byIdMatches = (
          await controller.listAuditLogs(
            PLATFORM_IDENTITY,
            undefined,
            committedAuditId,
          )
        ).data.items;
        expect(byIdMatches).toHaveLength(1);
        expect(byIdMatches[0]?.createdAt).toBe(t0);

        const restarted = new AuditNotificationService(fixture.repository);
        await restarted.onModuleInit();
        expect(
          restarted.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(true);
      });

      for (const timing of [
        "snapshot_before_retry",
        "snapshot_after_retry",
      ] as const) {
        it(`restores protection and original createdAt after +5s retry for ${entity} via ${entrypoint} when findById throws ECONNRESET (${timing})`, async () => {
          vi.useFakeTimers({ toFake: ["Date"] });
          const t0 = "2026-12-29T08:25:00.000Z";
          const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
          const { expectedResourceType, seededEvent, eventInput } =
            await seedGovernanceEventInput(entity, subjectId, t0);

          const snapshotGate = createDeferred<{ rows: unknown[] }>();
          const insertCommitted = createDeferred<string>();
          const retryInsertDone = createDeferred<number>();
          const findByIdFailed = createDeferred<void>();
          let failFirstFindById = true;

          const fixture = createPoolBackedFixture({
            includeLoadRecent: true,
            onGovernanceSelect: (attempt) => {
              if (attempt === 1) {
                return Promise.reject(
                  makeCodedError("read ECONNRESET", "ECONNRESET"),
                );
              }
              if (attempt === 2) {
                return snapshotGate.promise;
              }
              return undefined;
            },
            onInsertResponse: async (args, rowCount) => {
              if (args[6] === expectedResourceType) {
                if (rowCount === 1) {
                  insertCommitted.resolve(String(args[0]).toLowerCase());
                } else {
                  retryInsertDone.resolve(rowCount);
                }
              }
            },
            onFindById: () => {
              if (failFirstFindById) {
                failFirstFindById = false;
                findByIdFailed.resolve();
                return Promise.reject(
                  makeCodedError("read ECONNRESET", "ECONNRESET"),
                );
              }
              return undefined;
            },
          });

          const service = new AuditNotificationService(fixture.repository);
          await service.onModuleInit();
          const controller = new AuditController(service);

          expect(() => controller.listEvidenceLegalHolds()).toThrowError(
            expect.objectContaining({ status: 503 }),
          );

          if (entrypoint === "recordAuditLogAsync") {
            await expect(service.recordAuditLogAsync(eventInput)).rejects.toThrow(
              "read ECONNRESET",
            );
          } else {
            service.recordAuditLog(eventInput);
          }
          const committedAuditId = await insertCommitted.promise;
          await findByIdFailed.promise;
          await flushMicrotasks();

          if (timing === "snapshot_before_retry") {
            snapshotGate.resolve({ rows: [] });
            await flushMicrotasks();
          }

          vi.setSystemTime(new Date("2026-12-29T08:25:05.000Z"));
          const retryRecord = await service.recordAuditLogAsync(eventInput);
          expect(await retryInsertDone.promise).toBe(0);
          expect(retryRecord.createdAt).toBe(t0);

          if (timing === "snapshot_after_retry") {
            snapshotGate.resolve({ rows: [] });
            await flushMicrotasks();
          }

          expect(
            service.getEvidenceSubjectGovernance("audit_log", subjectId)
              .deletionSuppressed,
          ).toBe(true);
          if (entity === "hold") {
            expect(
              controller.listEvidenceLegalHolds().data.items.map((h) => h.holdId),
            ).toEqual([seededEvent.resourceId]);
          } else {
            expect(
              controller
                .listEvidenceDeletionExceptions()
                .data.items.map((e) => e.exceptionId),
            ).toEqual([seededEvent.resourceId]);
          }

          const listedMatches = controller
            .listAuditLogs(PLATFORM_IDENTITY)
            .data.items.filter(
              (row) => row.auditId.toLowerCase() === committedAuditId,
            );
          expect(listedMatches).toHaveLength(1);
          expect(listedMatches[0]?.createdAt).toBe(t0);

          const byIdMatches = (
            await controller.listAuditLogs(
              PLATFORM_IDENTITY,
              undefined,
              committedAuditId,
            )
          ).data.items;
          expect(byIdMatches).toHaveLength(1);
          expect(byIdMatches[0]?.createdAt).toBe(t0);

          const restarted = new AuditNotificationService(fixture.repository);
          await restarted.onModuleInit();
          expect(
            restarted.getEvidenceSubjectGovernance("audit_log", subjectId)
              .deletionSuppressed,
          ).toBe(true);
        });
      }

      it(`restores protection and recent list entry when empty snapshot resolves BEFORE findById ECONNRESET (${entity} / ${entrypoint})`, async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const t0 = "2026-12-29T08:30:00.000Z";
        const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
        const { expectedResourceType, seededEvent, eventInput } =
          await seedGovernanceEventInput(entity, subjectId, t0);

        const snapshotGate = createDeferred<{ rows: unknown[] }>();
        const insertCommitted = createDeferred<string>();
        const findByIdStarted = createDeferred<void>();
        const findByIdGate = createDeferred<void>();
        let failFirstFindById = true;

        const fixture = createPoolBackedFixture({
          includeLoadRecent: true,
          onGovernanceSelect: (attempt) => {
            if (attempt === 1) {
              return Promise.reject(
                makeCodedError("read ECONNRESET", "ECONNRESET"),
              );
            }
            if (attempt === 2) {
              return snapshotGate.promise;
            }
            return undefined;
          },
          onInsertResponse: async (args, rowCount) => {
            if (args[6] === expectedResourceType && rowCount === 1) {
              insertCommitted.resolve(String(args[0]).toLowerCase());
            }
          },
          onFindById: () => {
            if (failFirstFindById) {
              failFirstFindById = false;
              findByIdStarted.resolve();
              return findByIdGate.promise.then(() =>
                Promise.reject(makeCodedError("read ECONNRESET", "ECONNRESET")),
              );
            }
            return undefined;
          },
        });

        const service = new AuditNotificationService(fixture.repository);
        await service.onModuleInit();
        const controller = new AuditController(service);

        expect(() => controller.listEvidenceLegalHolds()).toThrowError(
          expect.objectContaining({ status: 503 }),
        );

        let asyncWrite: Promise<AuditLogRecord> | undefined;
        if (entrypoint === "recordAuditLogAsync") {
          asyncWrite = service.recordAuditLogAsync(eventInput);
        } else {
          service.recordAuditLog(eventInput);
        }
        const committedAuditId = await insertCommitted.promise;
        await findByIdStarted.promise;

        // Release stale empty snapshot FIRST, before findById rejects.
        // Because the acknowledged write was registered as pending confirmation
        // before awaiting findById, SELECT #3 runs immediately and sees the
        // committed authoritative row even before findById resolves.
        snapshotGate.resolve({ rows: [] });
        await flushMicrotasks();

        expect(fixture.getGovernanceSelectCount()).toBeGreaterThanOrEqual(3);
        expect(await service.recoverEvidenceGovernance()).toBe(true);
        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(true);

        findByIdGate.resolve();
        if (asyncWrite) {
          const resolved = await asyncWrite;
          expect(resolved.auditId.toLowerCase()).toBe(committedAuditId);
          expect(resolved.createdAt).toBe(t0);
        }
        await flushMicrotasks();

        expect(fixture.getGovernanceSelectCount()).toBeGreaterThanOrEqual(3);
        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(true);
        if (entity === "hold") {
          expect(
            controller.listEvidenceLegalHolds().data.items.map((h) => h.holdId),
          ).toEqual([seededEvent.resourceId]);
        } else {
          expect(
            controller
              .listEvidenceDeletionExceptions()
              .data.items.map((e) => e.exceptionId),
          ).toEqual([seededEvent.resourceId]);
        }

        const listedMatches = controller
          .listAuditLogs(PLATFORM_IDENTITY)
          .data.items.filter(
            (row) => row.auditId.toLowerCase() === committedAuditId,
          );
        expect(listedMatches).toHaveLength(1);
        expect(listedMatches[0]?.createdAt).toBe(t0);

        const restarted = new AuditNotificationService(fixture.repository);
        await restarted.onModuleInit();
        expect(
          restarted.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(true);
      });
    }
  }

  it("stays unavailable when bounded re-read for unconfirmed write also fails with ECONNRESET, then recovers on next read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = "2026-12-29T08:35:00.000Z";
    const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
    const { expectedResourceType, seededEvent, eventInput } =
      await seedGovernanceEventInput("hold", subjectId, t0);

    const snapshotGate = createDeferred<{ rows: unknown[] }>();
    const insertCommitted = createDeferred<string>();
    let failFirstFindById = true;
    let failThirdSelect = true;

    const fixture = createPoolBackedFixture({
      includeLoadRecent: true,
      onGovernanceSelect: (attempt) => {
        if (attempt === 1) {
          return Promise.reject(
            makeCodedError("read ECONNRESET", "ECONNRESET"),
          );
        }
        if (attempt === 2) {
          return snapshotGate.promise;
        }
        if (attempt === 3 && failThirdSelect) {
          failThirdSelect = false;
          return Promise.reject(
            makeCodedError("read ECONNRESET", "ECONNRESET"),
          );
        }
        return undefined;
      },
      onInsertResponse: async (args, rowCount) => {
        if (args[6] === expectedResourceType && rowCount === 1) {
          insertCommitted.resolve(String(args[0]).toLowerCase());
        }
      },
      onFindById: () => {
        if (failFirstFindById) {
          failFirstFindById = false;
          return Promise.reject(
            makeCodedError("read ECONNRESET", "ECONNRESET"),
          );
        }
        return undefined;
      },
    });

    const service = new AuditNotificationService(fixture.repository);
    await service.onModuleInit();
    const controller = new AuditController(service);

    expect(() => controller.listEvidenceLegalHolds()).toThrowError(
      expect.objectContaining({ status: 503 }),
    );
    await expect(service.recordAuditLogAsync(eventInput)).rejects.toThrow(
      "read ECONNRESET",
    );
    const committedAuditId = await insertCommitted.promise;

    snapshotGate.resolve({ rows: [] });
    await flushMicrotasks();

    // Re-read attempt #3 failed; service must remain 503 unavailable (never false/0).
    expect(await service.recoverEvidenceGovernance()).toBe(false);
    expect(() =>
      service.getEvidenceSubjectGovernance("audit_log", subjectId),
    ).toThrowError(
      expect.objectContaining({
        status: 503,
        code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
      }),
    );

    vi.setSystemTime(new Date("2026-12-29T08:35:05.000Z"));
    expect(await service.recoverEvidenceGovernance()).toBe(true);
    expect(fixture.getGovernanceSelectCount()).toBe(4);
    expect(
      service.getEvidenceSubjectGovernance("audit_log", subjectId)
        .deletionSuppressed,
    ).toBe(true);
    expect(
      controller.listEvidenceLegalHolds().data.items.map((h) => h.holdId),
    ).toEqual([seededEvent.resourceId]);
    const listedMatches = controller
      .listAuditLogs(PLATFORM_IDENTITY)
      .data.items.filter(
        (row) => row.auditId.toLowerCase() === committedAuditId,
      );
    expect(listedMatches).toHaveLength(1);
    expect(listedMatches[0]?.createdAt).toBe(t0);
  });

  it("exercises retry reconcile path when SELECT #3 is held during +5s retry after findById ECONNRESET", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = "2026-12-29T08:40:00.000Z";
    const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
    const { expectedResourceType, seededEvent, eventInput } =
      await seedGovernanceEventInput("hold", subjectId, t0);

    const snapshotGate = createDeferred<{ rows: unknown[] }>();
    const rereadGate = createDeferred<{ rows: unknown[] }>();
    const insertCommitted = createDeferred<string>();
    const retryInsertDone = createDeferred<number>();
    let failFirstFindById = true;

    const fixture = createPoolBackedFixture({
      includeLoadRecent: true,
      onGovernanceSelect: (attempt) => {
        if (attempt === 1) {
          return Promise.reject(
            makeCodedError("read ECONNRESET", "ECONNRESET"),
          );
        }
        if (attempt === 2) {
          return snapshotGate.promise;
        }
        if (attempt === 3) {
          return rereadGate.promise;
        }
        return undefined;
      },
      onInsertResponse: async (args, rowCount) => {
        if (args[6] === expectedResourceType) {
          if (rowCount === 1) {
            insertCommitted.resolve(String(args[0]).toLowerCase());
          } else {
            retryInsertDone.resolve(rowCount);
          }
        }
      },
      onFindById: () => {
        if (failFirstFindById) {
          failFirstFindById = false;
          return Promise.reject(
            makeCodedError("read ECONNRESET", "ECONNRESET"),
          );
        }
        return undefined;
      },
    });

    const service = new AuditNotificationService(fixture.repository);
    await service.onModuleInit();
    const controller = new AuditController(service);

    expect(() => controller.listEvidenceLegalHolds()).toThrowError(
      expect.objectContaining({ status: 503 }),
    );
    await expect(service.recordAuditLogAsync(eventInput)).rejects.toThrow(
      "read ECONNRESET",
    );
    const committedAuditId = await insertCommitted.promise;

    snapshotGate.resolve({ rows: [] });
    await flushMicrotasks();

    // SELECT #3 is now held; +5s retry must reconcile against unconfirmed original candidate.
    vi.setSystemTime(new Date("2026-12-29T08:40:05.000Z"));
    const retryRecord = await service.recordAuditLogAsync(eventInput);
    expect(await retryInsertDone.promise).toBe(0);
    expect(retryRecord.createdAt).toBe(t0);

    // Even when SELECT #3 returns an empty stale snapshot, pendingLogs keeps the reconciled hold.
    rereadGate.resolve({ rows: [] });
    await flushMicrotasks();

    expect(
      service.getEvidenceSubjectGovernance("audit_log", subjectId)
        .deletionSuppressed,
    ).toBe(true);
    expect(
      controller.listEvidenceLegalHolds().data.items.map((h) => h.holdId),
    ).toEqual([seededEvent.resourceId]);
    const listedMatches = controller
      .listAuditLogs(PLATFORM_IDENTITY)
      .data.items.filter(
        (row) => row.auditId.toLowerCase() === committedAuditId,
      );
    expect(listedMatches).toHaveLength(1);
    expect(listedMatches[0]?.createdAt).toBe(t0);
  });

  // Round 6: delayed-commit disconnect (client sees Connection terminated unexpectedly
  // while PG is still blocked, confirmation SELECT returns old/empty state, then original INSERT commits).
  for (const entity of ["hold", "exception"] as const) {
    const expectedResourceType =
      entity === "hold"
        ? "evidence_legal_hold"
        : "evidence_deletion_exception";
    const duplicateCode =
      entity === "hold"
        ? "EVIDENCE_LEGAL_HOLD_ALREADY_ACTIVE"
        : "EVIDENCE_DELETION_EXCEPTION_ALREADY_ACTIVE";
    const terminalDuplicateCode =
      entity === "hold"
        ? "EVIDENCE_LEGAL_HOLD_ALREADY_RELEASED"
        : "EVIDENCE_DELETION_EXCEPTION_NOT_ACTIVE";

    it(`fails closed on delayed-commit disconnect for formal ${entity} create command and recovers once committed`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = "2026-12-29T09:00:00.000Z";
      vi.setSystemTime(new Date(t0));
      const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
      let disconnectOnce = true;
      let deferredCommit: (() => void) | null = null;
      let disconnectedAuditId = "";

      const fixture = createPoolBackedFixture({
        includeLoadRecent: true,
        onGovernanceSelect: (attempt) => {
          if (attempt === 1) {
            return Promise.reject(
              makeCodedError("read ECONNRESET", "ECONNRESET"),
            );
          }
          return undefined;
        },
        onInsertDelayedCommit: async (args, commitRow) => {
          if (args[6] === expectedResourceType && disconnectOnce) {
            disconnectOnce = false;
            disconnectedAuditId = String(args[0]).toLowerCase();
            deferredCommit = commitRow;
            throw new Error("Connection terminated unexpectedly");
          }
        },
      });

      const service = new AuditNotificationService(fixture.repository);
      await service.onModuleInit();
      const controller = new AuditController(service);

      const sendCreate = () =>
        entity === "hold"
          ? controller.placeEvidenceLegalHold(
              makeHoldCommand(subjectId, "CASE-R6-CREATE-001"),
              PLATFORM_IDENTITY,
              "req-r6-create-hold",
            )
          : controller.registerEvidenceDeletionException(
              makeExceptionCommand(subjectId, "REQ-R6-CREATE-1"),
              PLATFORM_IDENTITY,
              "req-r6-create-ex",
            );

      await expect(sendCreate()).rejects.toThrow(
        "Connection terminated unexpectedly",
      );
      expect(deferredCommit).not.toBeNull();
      expect(disconnectedAuditId).not.toBe("");
      // Must NOT spin on fresh empty snapshot after disconnect error.
      expect(fixture.getGovernanceSelectCount()).toBe(3);

      expect(() =>
        service.getEvidenceSubjectGovernance("audit_log", subjectId),
      ).toThrowError(
        expect.objectContaining({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        }),
      );
      expect(() => controller.listEvidenceLegalHolds()).toThrowError(
        expect.objectContaining({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        }),
      );
      expect(() => controller.listEvidenceDeletionExceptions()).toThrowError(
        expect.objectContaining({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        }),
      );

      // Still uncommitted: recoverEvidenceGovernance() must return false and retry command must fail closed 503.
      vi.setSystemTime(new Date("2026-12-29T09:00:02.000Z"));
      expect(await service.recoverEvidenceGovernance()).toBe(false);
      await expect(sendCreate()).rejects.toMatchObject({
        status: 503,
        code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
      });
      expect(
        fixture.stored.filter((row) => row.resourceType === expectedResourceType),
      ).toHaveLength(0);

      // Now PostgreSQL releases the lock and commits the original INSERT.
      deferredCommit!();
      vi.setSystemTime(new Date("2026-12-29T09:00:10.000Z"));
      expect(await service.recoverEvidenceGovernance()).toBe(true);

      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(true);
      if (entity === "hold") {
        expect(service.listEvidenceLegalHolds()).toHaveLength(1);
      } else {
        expect(service.listEvidenceDeletionExceptions()).toHaveLength(1);
      }
      const listedMatches = controller
        .listAuditLogs(PLATFORM_IDENTITY)
        .data.items.filter(
          (row) => row.auditId.toLowerCase() === disconnectedAuditId,
        );
      expect(listedMatches).toHaveLength(1);
      expect(listedMatches[0]?.createdAt).toBe(t0);

      // Retry rejects 409 and never creates a duplicate row.
      await expect(sendCreate()).rejects.toMatchObject({
        status: 409,
        code: duplicateCode,
      });
      expect(
        fixture.stored.filter((row) => row.resourceType === expectedResourceType),
      ).toHaveLength(1);

      const restarted = new AuditNotificationService(fixture.repository);
      await restarted.onModuleInit();
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId),
      ).toEqual(
        restarted.getEvidenceSubjectGovernance("audit_log", subjectId),
      );
    });

    it(`fails closed on delayed-commit disconnect for formal ${entity} terminal command and recovers once committed`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = "2026-12-29T09:05:00.000Z";
      vi.setSystemTime(new Date(t0));
      const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
      let disconnectTerminalOnce = true;
      let deferredCommit: (() => void) | null = null;
      let terminalAuditId = "";

      const fixture = createPoolBackedFixture({
        includeLoadRecent: true,
        onInsertDelayedCommit: async (args, commitRow) => {
          const isTerminal =
            args[5] === "release_evidence_legal_hold" ||
            args[5] === "resolve_evidence_deletion_exception";
          if (isTerminal && disconnectTerminalOnce) {
            disconnectTerminalOnce = false;
            terminalAuditId = String(args[0]).toLowerCase();
            deferredCommit = commitRow;
            throw new Error("Connection terminated unexpectedly");
          }
        },
      });

      const service = new AuditNotificationService(fixture.repository);
      await service.onModuleInit();
      const controller = new AuditController(service);

      let entityId: string;
      if (entity === "hold") {
        const placed = await controller.placeEvidenceLegalHold(
          makeHoldCommand(subjectId, "CASE-R6-TERM-001"),
          PLATFORM_IDENTITY,
          "req-r6-term-create",
        );
        entityId = placed.data.holdId;
      } else {
        const registered = await controller.registerEvidenceDeletionException(
          makeExceptionCommand(subjectId, "REQ-R6-TERM-1"),
          PLATFORM_IDENTITY,
          "req-r6-term-create",
        );
        entityId = registered.data.exceptionId;
      }

      const tTerminal = "2026-12-29T09:05:01.000Z";
      vi.setSystemTime(new Date(tTerminal));
      const sendTerminal = () =>
        entity === "hold"
          ? controller.releaseEvidenceLegalHold(
              entityId,
              { releaseReason: "delayed release" },
              PLATFORM_IDENTITY,
              "req-r6-term-close",
            )
          : controller.resolveEvidenceDeletionException(
              entityId,
              { resolutionNote: "delayed resolve" },
              PLATFORM_IDENTITY,
              "req-r6-term-close",
            );

      await expect(sendTerminal()).rejects.toThrow(
        "Connection terminated unexpectedly",
      );
      expect(deferredCommit).not.toBeNull();
      expect(terminalAuditId).not.toBe("");

      // Must fail closed 503 rather than returning stale active status.
      expect(() =>
        service.getEvidenceSubjectGovernance("audit_log", subjectId),
      ).toThrowError(
        expect.objectContaining({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        }),
      );
      vi.setSystemTime(new Date("2026-12-29T09:05:03.000Z"));
      expect(await service.recoverEvidenceGovernance()).toBe(false);
      await expect(sendTerminal()).rejects.toMatchObject({
        status: 503,
        code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
      });

      // Now PostgreSQL commits the original terminal INSERT.
      deferredCommit!();
      vi.setSystemTime(new Date("2026-12-29T09:05:10.000Z"));
      expect(await service.recoverEvidenceGovernance()).toBe(true);

      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(false);
      if (entity === "hold") {
        expect(service.listEvidenceLegalHolds()[0]?.status).toBe("released");
      } else {
        expect(service.listEvidenceDeletionExceptions()[0]?.status).toBe(
          "resolved",
        );
      }
      const listedMatches = controller
        .listAuditLogs(PLATFORM_IDENTITY)
        .data.items.filter(
          (row) => row.auditId.toLowerCase() === terminalAuditId,
        );
      expect(listedMatches).toHaveLength(1);
      expect(listedMatches[0]?.createdAt).toBe(tTerminal);

      await expect(sendTerminal()).rejects.toMatchObject({
        status: 409,
        code: terminalDuplicateCode,
      });

      const restarted = new AuditNotificationService(fixture.repository);
      await restarted.onModuleInit();
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId),
      ).toEqual(
        restarted.getEvidenceSubjectGovernance("audit_log", subjectId),
      );
    });

    for (const entrypoint of ["recordAuditLogAsync", "recordAuditLog"] as const) {
      it(`fails closed on delayed-commit disconnect for ${entity} via ${entrypoint} and recovers once committed`, async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const t0 = "2026-12-29T09:10:00.000Z";
        const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
        const { expectedResourceType, seededEvent, eventInput } =
          await seedGovernanceEventInput(entity, subjectId, t0);

        let disconnectOnce = true;
        let deferredCommit: (() => void) | null = null;
        let disconnectedAuditId = "";
        const insertFailed = createDeferred<void>();

        const fixture = createPoolBackedFixture({
          includeLoadRecent: true,
          onGovernanceSelect: (attempt) => {
            if (attempt === 1) {
              return Promise.reject(
                makeCodedError("read ECONNRESET", "ECONNRESET"),
              );
            }
            return undefined;
          },
          onInsertDelayedCommit: async (args, commitRow) => {
            if (args[6] === expectedResourceType && disconnectOnce) {
              disconnectOnce = false;
              disconnectedAuditId = String(args[0]).toLowerCase();
              deferredCommit = commitRow;
              insertFailed.resolve();
              throw new Error("Connection terminated unexpectedly");
            }
          },
        });

        const service = new AuditNotificationService(fixture.repository);
        await service.onModuleInit();
        const controller = new AuditController(service);

        // Recover once so governance starts ready (SELECT #2).
        expect(await service.recoverEvidenceGovernance()).toBe(true);
        expect(fixture.getGovernanceSelectCount()).toBe(2);

        if (entrypoint === "recordAuditLogAsync") {
          await expect(service.recordAuditLogAsync(eventInput)).rejects.toThrow(
            "Connection terminated unexpectedly",
          );
        } else {
          service.recordAuditLog(eventInput);
          await insertFailed.promise;
          await flushMicrotasks();
        }
        expect(deferredCommit).not.toBeNull();
        expect(disconnectedAuditId).not.toBe("");

        // Recovery before original INSERT commits runs SELECT #3 (empty) and MUST fail closed.
        expect(await service.recoverEvidenceGovernance()).toBe(false);
        expect(fixture.getGovernanceSelectCount()).toBe(3);
        expect(() =>
          service.getEvidenceSubjectGovernance("audit_log", subjectId),
        ).toThrowError(
          expect.objectContaining({
            status: 503,
            code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
          }),
        );

        // Now original INSERT commits. Advance past backoff and recover.
        deferredCommit!();
        vi.setSystemTime(new Date("2026-12-29T09:10:05.000Z"));
        expect(await service.recoverEvidenceGovernance()).toBe(true);
        expect(fixture.getGovernanceSelectCount()).toBe(4);

        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(true);
        if (entity === "hold") {
          expect(
            controller.listEvidenceLegalHolds().data.items.map((h) => h.holdId),
          ).toEqual([seededEvent.resourceId]);
        } else {
          expect(
            controller
              .listEvidenceDeletionExceptions()
              .data.items.map((e) => e.exceptionId),
          ).toEqual([seededEvent.resourceId]);
        }
        const listedMatches = controller
          .listAuditLogs(PLATFORM_IDENTITY)
          .data.items.filter(
            (row) => row.auditId.toLowerCase() === disconnectedAuditId,
          );
        expect(listedMatches).toHaveLength(1);
        expect(listedMatches[0]?.createdAt).toBe(t0);

        const restarted = new AuditNotificationService(fixture.repository);
        await restarted.onModuleInit();
        expect(
          restarted.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(true);
      });
    }
  }

  it("coalesces concurrent recovery attempts and respects backoff while a delayed-commit write is unconfirmed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = "2026-12-29T09:15:00.000Z";
    vi.setSystemTime(new Date(t0));
    const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
    let disconnectOnce = true;
    let deferredCommit: (() => void) | null = null;
    const selectGate = createDeferred<{ rows: unknown[] }>();
    let gateNextSelect = false;

    const fixture = createPoolBackedFixture({
      includeLoadRecent: true,
      onGovernanceSelect: (attempt) => {
        if (attempt === 1) {
          return Promise.reject(
            makeCodedError("read ECONNRESET", "ECONNRESET"),
          );
        }
        if (gateNextSelect) {
          gateNextSelect = false;
          return selectGate.promise;
        }
        return undefined;
      },
      onInsertDelayedCommit: async (args, commitRow) => {
        if (args[6] === "evidence_legal_hold" && disconnectOnce) {
          disconnectOnce = false;
          deferredCommit = commitRow;
          throw new Error("Connection terminated unexpectedly");
        }
      },
    });

    const service = new AuditNotificationService(fixture.repository);
    await service.onModuleInit();
    const controller = new AuditController(service);

    await expect(
      controller.placeEvidenceLegalHold(
        makeHoldCommand(subjectId, "CASE-R6-COALESCE-001"),
        PLATFORM_IDENTITY,
        "req-r6-coalesce",
      ),
    ).rejects.toThrow("Connection terminated unexpectedly");
    expect(fixture.getGovernanceSelectCount()).toBe(3);

    // Backoff active right after failure: does not fire another SELECT.
    expect(await service.recoverEvidenceGovernance()).toBe(false);
    expect(fixture.getGovernanceSelectCount()).toBe(3);

    // After backoff expires, concurrent callers coalesce onto a single in-flight SELECT #4.
    vi.setSystemTime(new Date("2026-12-29T09:15:02.000Z"));
    deferredCommit!();
    gateNextSelect = true;
    const p1 = service.recoverEvidenceGovernance();
    const p2 = service.recoverEvidenceGovernance();
    await flushMicrotasks();
    expect(fixture.getGovernanceSelectCount()).toBe(4);
    expect(fixture.getInFlightGovernanceSelects()).toBe(1);

    selectGate.resolve({
      rows: fixture.stored
        .filter((row) => row.resourceType === "evidence_legal_hold")
        .map(fixture.toRow),
    });
    expect(await Promise.all([p1, p2])).toEqual([true, true]);
    expect(fixture.getGovernanceSelectCount()).toBe(4);
    expect(
      service.getEvidenceSubjectGovernance("audit_log", subjectId)
        .deletionSuppressed,
    ).toBe(true);
  });

  // Round 7: strict pre-commit write rejection allowlist.
  // Codes with unknown commit outcome (including 40003, EPIPE, 57*, 58*, XX*, 53*, 08*)
  // and bare Errors without .code MUST fail closed 503 and reconcile on recovery.
  const uncertainWriteCases: ReadonlyArray<{
    label: string;
    makeError: () => Error;
  }> = [
    {
      label: "40003",
      makeError: () =>
        makeCodedError("statement completion unknown", "40003"),
    },
    {
      label: "EPIPE",
      makeError: () => makeCodedError("write EPIPE", "EPIPE"),
    },
    {
      label: "57014",
      makeError: () =>
        makeCodedError("canceling statement due to statement timeout", "57014"),
    },
    {
      label: "57P04",
      makeError: () => makeCodedError("database dropped", "57P04"),
    },
    {
      label: "58030",
      makeError: () => makeCodedError("io error", "58030"),
    },
    {
      label: "XX000",
      makeError: () => makeCodedError("internal error", "XX000"),
    },
    {
      label: "53100",
      makeError: () => makeCodedError("disk full", "53100"),
    },
    {
      label: "08006",
      makeError: () => makeCodedError("connection failure", "08006"),
    },
    {
      label: "bare_error",
      makeError: () => new Error("append rejected"),
    },
  ];

  for (const { label, makeError } of uncertainWriteCases) {
    it(`fails closed 503 on uncertain delayed-commit write error ${label} and recovers once committed (formal hold create)`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = "2026-12-29T10:00:00.000Z";
      vi.setSystemTime(new Date(t0));
      const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
      let failOnce = true;
      let deferredCommit: (() => void) | null = null;
      let uncertainAuditId = "";
      const thrown = makeError();

      const fixture = createPoolBackedFixture({
        includeLoadRecent: true,
        onInsertDelayedCommit: async (args, commitRow) => {
          if (args[6] === "evidence_legal_hold" && failOnce) {
            failOnce = false;
            uncertainAuditId = String(args[0]).toLowerCase();
            deferredCommit = commitRow;
            throw thrown;
          }
        },
      });

      const service = new AuditNotificationService(fixture.repository);
      await service.onModuleInit();
      const controller = new AuditController(service);
      const selectsBefore = fixture.getGovernanceSelectCount();

      const sendCreate = () =>
        controller.placeEvidenceLegalHold(
          makeHoldCommand(subjectId, `CASE-R7-${label}`),
          PLATFORM_IDENTITY,
          `req-r7-${label}`,
        );

      await expect(sendCreate()).rejects.toBe(thrown);
      // Confirmation SELECT MUST execute for uncertain error codes.
      expect(fixture.getGovernanceSelectCount()).toBe(selectsBefore + 1);
      expect(uncertainAuditId).not.toBe("");
      expect(() =>
        service.getEvidenceSubjectGovernance("audit_log", subjectId),
      ).toThrowError(
        expect.objectContaining({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        }),
      );

      vi.setSystemTime(new Date("2026-12-29T10:00:02.000Z"));
      expect(await service.recoverEvidenceGovernance()).toBe(false);
      await expect(sendCreate()).rejects.toMatchObject({
        status: 503,
        code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
      });
      expect(
        fixture.stored.filter(
          (row) => row.resourceType === "evidence_legal_hold",
        ),
      ).toHaveLength(0);

      deferredCommit!();
      vi.setSystemTime(new Date("2026-12-29T10:00:10.000Z"));
      expect(await service.recoverEvidenceGovernance()).toBe(true);
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(true);
      expect(service.listEvidenceLegalHolds()).toHaveLength(1);
      const listedMatches = controller
        .listAuditLogs(PLATFORM_IDENTITY)
        .data.items.filter(
          (row) => row.auditId.toLowerCase() === uncertainAuditId,
        );
      expect(listedMatches).toHaveLength(1);
      expect(listedMatches[0]?.createdAt).toBe(t0);

      await expect(sendCreate()).rejects.toMatchObject({
        status: 409,
        code: "EVIDENCE_LEGAL_HOLD_ALREADY_ACTIVE",
      });
      expect(
        fixture.stored.filter(
          (row) => row.resourceType === "evidence_legal_hold",
        ),
      ).toHaveLength(1);

      const restarted = new AuditNotificationService(fixture.repository);
      await restarted.onModuleInit();
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId),
      ).toEqual(
        restarted.getEvidenceSubjectGovernance("audit_log", subjectId),
      );
    });
  }

  for (const code of ["40003", "EPIPE"] as const) {
    for (const entity of ["hold", "exception"] as const) {
      const expectedResourceType =
        entity === "hold"
          ? "evidence_legal_hold"
          : "evidence_deletion_exception";
      const duplicateCode =
        entity === "hold"
          ? "EVIDENCE_LEGAL_HOLD_ALREADY_ACTIVE"
          : "EVIDENCE_DELETION_EXCEPTION_ALREADY_ACTIVE";
      const terminalDuplicateCode =
        entity === "hold"
          ? "EVIDENCE_LEGAL_HOLD_ALREADY_RELEASED"
          : "EVIDENCE_DELETION_EXCEPTION_NOT_ACTIVE";

      it(`fails closed 503 on uncertain delayed-commit ${code} for formal ${entity} terminal command and recovers once committed`, async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const t0 = "2026-12-29T10:10:00.000Z";
        vi.setSystemTime(new Date(t0));
        const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
        let failTerminalOnce = true;
        let deferredCommit: (() => void) | null = null;
        let terminalAuditId = "";

        const fixture = createPoolBackedFixture({
          includeLoadRecent: true,
          onInsertDelayedCommit: async (args, commitRow) => {
            const isTerminal =
              args[5] === "release_evidence_legal_hold" ||
              args[5] === "resolve_evidence_deletion_exception";
            if (isTerminal && failTerminalOnce) {
              failTerminalOnce = false;
              terminalAuditId = String(args[0]).toLowerCase();
              deferredCommit = commitRow;
              throw makeCodedError(`uncertain ${code}`, code);
            }
          },
        });

        const service = new AuditNotificationService(fixture.repository);
        await service.onModuleInit();
        const controller = new AuditController(service);

        const entityId =
          entity === "hold"
            ? (
                await controller.placeEvidenceLegalHold(
                  makeHoldCommand(subjectId, `CASE-R7-TERM-${code}`),
                  PLATFORM_IDENTITY,
                  `req-r7-term-create-${code}`,
                )
              ).data.holdId
            : (
                await controller.registerEvidenceDeletionException(
                  makeExceptionCommand(subjectId, `REQ-R7-TERM-${code}`),
                  PLATFORM_IDENTITY,
                  `req-r7-term-create-${code}`,
                )
              ).data.exceptionId;

        const tTerminal = "2026-12-29T10:10:01.000Z";
        vi.setSystemTime(new Date(tTerminal));
        const sendTerminal = () =>
          entity === "hold"
            ? controller.releaseEvidenceLegalHold(
                entityId,
                { releaseReason: "close" },
                PLATFORM_IDENTITY,
                `req-r7-term-close-${code}`,
              )
            : controller.resolveEvidenceDeletionException(
                entityId,
                { resolutionNote: "close" },
                PLATFORM_IDENTITY,
                `req-r7-term-close-${code}`,
              );

        const selectsBefore = fixture.getGovernanceSelectCount();
        await expect(sendTerminal()).rejects.toThrow(`uncertain ${code}`);
        expect(fixture.getGovernanceSelectCount()).toBe(selectsBefore + 1);
        expect(() =>
          service.getEvidenceSubjectGovernance("audit_log", subjectId),
        ).toThrowError(
          expect.objectContaining({
            status: 503,
            code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
          }),
        );
        vi.setSystemTime(new Date("2026-12-29T10:10:03.000Z"));
        expect(await service.recoverEvidenceGovernance()).toBe(false);
        await expect(sendTerminal()).rejects.toMatchObject({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        });

        deferredCommit!();
        vi.setSystemTime(new Date("2026-12-29T10:10:10.000Z"));
        expect(await service.recoverEvidenceGovernance()).toBe(true);
        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(false);
        const listedMatches = controller
          .listAuditLogs(PLATFORM_IDENTITY)
          .data.items.filter(
            (row) => row.auditId.toLowerCase() === terminalAuditId,
          );
        expect(listedMatches).toHaveLength(1);
        expect(listedMatches[0]?.createdAt).toBe(tTerminal);
        await expect(sendTerminal()).rejects.toMatchObject({
          status: 409,
          code: terminalDuplicateCode,
        });
      });

      it(`immediately confirms authoritative state after post-commit ${code} on formal ${entity} create command`, async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const t0 = "2026-12-29T10:15:00.000Z";
        vi.setSystemTime(new Date(t0));
        const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
        let failOnce = true;
        let committedAuditId = "";

        const fixture = createPoolBackedFixture({
          includeLoadRecent: true,
          onInsertResponse: async (args, rowCount) => {
            if (args[6] === expectedResourceType && rowCount === 1 && failOnce) {
              failOnce = false;
              committedAuditId = String(args[0]).toLowerCase();
              throw makeCodedError(`post-commit ${code}`, code);
            }
          },
        });

        const service = new AuditNotificationService(fixture.repository);
        await service.onModuleInit();
        const controller = new AuditController(service);
        const selectsBefore = fixture.getGovernanceSelectCount();

        const sendCreate = () =>
          entity === "hold"
            ? controller.placeEvidenceLegalHold(
                makeHoldCommand(subjectId, `CASE-R7-POST-${code}`),
                PLATFORM_IDENTITY,
                `req-r7-post-${code}`,
              )
            : controller.registerEvidenceDeletionException(
                makeExceptionCommand(subjectId, `REQ-R7-POST-${code}`),
                PLATFORM_IDENTITY,
                `req-r7-post-${code}`,
              );

        await expect(sendCreate()).rejects.toThrow(`post-commit ${code}`);
        expect(fixture.getGovernanceSelectCount()).toBe(selectsBefore + 1);
        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(true);
        const listedMatches = controller
          .listAuditLogs(PLATFORM_IDENTITY)
          .data.items.filter(
            (row) => row.auditId.toLowerCase() === committedAuditId,
          );
        expect(listedMatches).toHaveLength(1);
        expect(listedMatches[0]?.createdAt).toBe(t0);
        await expect(sendCreate()).rejects.toMatchObject({
          status: 409,
          code: duplicateCode,
        });
        expect(
          fixture.stored.filter(
            (row) => row.resourceType === expectedResourceType,
          ),
        ).toHaveLength(1);
      });
    }

    for (const entrypoint of ["recordAuditLogAsync", "recordAuditLog"] as const) {
      it(`fails closed 503 on uncertain delayed-commit ${code} via ${entrypoint} and recovers once committed`, async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const t0 = "2026-12-29T10:20:00.000Z";
        const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
        const { expectedResourceType, seededEvent, eventInput } =
          await seedGovernanceEventInput("hold", subjectId, t0);

        let failOnce = true;
        let deferredCommit: (() => void) | null = null;
        let uncertainAuditId = "";
        const insertFailed = createDeferred<void>();

        const fixture = createPoolBackedFixture({
          includeLoadRecent: true,
          onInsertDelayedCommit: async (args, commitRow) => {
            if (args[6] === expectedResourceType && failOnce) {
              failOnce = false;
              uncertainAuditId = String(args[0]).toLowerCase();
              deferredCommit = commitRow;
              insertFailed.resolve();
              throw makeCodedError(`uncertain ${code}`, code);
            }
          },
        });

        const service = new AuditNotificationService(fixture.repository);
        await service.onModuleInit();
        const controller = new AuditController(service);

        if (entrypoint === "recordAuditLogAsync") {
          await expect(service.recordAuditLogAsync(eventInput)).rejects.toThrow(
            `uncertain ${code}`,
          );
        } else {
          service.recordAuditLog(eventInput);
          await insertFailed.promise;
          await flushMicrotasks();
        }
        expect(deferredCommit).not.toBeNull();
        expect(() =>
          service.getEvidenceSubjectGovernance("audit_log", subjectId),
        ).toThrowError(
          expect.objectContaining({
            status: 503,
            code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
          }),
        );
        expect(await service.recoverEvidenceGovernance()).toBe(false);

        deferredCommit!();
        vi.setSystemTime(new Date("2026-12-29T10:20:05.000Z"));
        expect(await service.recoverEvidenceGovernance()).toBe(true);
        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(true);
        expect(
          controller.listEvidenceLegalHolds().data.items.map((h) => h.holdId),
        ).toEqual([seededEvent.resourceId]);
        const listedMatches = controller
          .listAuditLogs(PLATFORM_IDENTITY)
          .data.items.filter(
            (row) => row.auditId.toLowerCase() === uncertainAuditId,
          );
        expect(listedMatches).toHaveLength(1);
        expect(listedMatches[0]?.createdAt).toBe(t0);
      });
    }
  }

  const definitePreCommitCases: ReadonlyArray<{
    label: string;
    makeError: () => Error;
  }> = [
    {
      label: "40001",
      makeError: () => makeCodedError("serialization failure", "40001"),
    },
    {
      label: "40002",
      makeError: () =>
        makeCodedError("transaction integrity constraint violation", "40002"),
    },
    {
      label: "40P01",
      makeError: () => makeCodedError("deadlock detected", "40P01"),
    },
    {
      label: "23503",
      makeError: () => makeCodedError("foreign key violation", "23503"),
    },
    {
      label: "23505",
      makeError: () => makeCodedError("unique violation", "23505"),
    },
    {
      label: "22P02",
      makeError: () => makeCodedError("invalid text representation", "22P02"),
    },
    {
      label: "42501",
      makeError: () => makeCodedError("insufficient privilege", "42501"),
    },
    {
      label: "25006",
      makeError: () => makeCodedError("read only sql transaction", "25006"),
    },
    {
      label: "ECONNREFUSED",
      makeError: () =>
        makeNodeConnectError({
          code: "ECONNREFUSED",
          errno: -111,
          address: "127.0.0.1",
          port: 5432,
        }),
    },
    {
      label: "ApiRequestError_400",
      makeError: () =>
        new ApiRequestError(400, "INVALID_AUDIT_RECORD", "bad payload"),
    },
  ];

  for (const { label, makeError } of definitePreCommitCases) {
    it(`treats ${label} as definite pre-commit rejection without extra confirmation SELECT and allows immediate retry`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-29T10:30:00.000Z"));
      const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
      let rejectOnce = true;
      const thrown = makeError();

      const fixture = createPoolBackedFixture({
        includeLoadRecent: true,
        onInsert: async (args) => {
          if (args[6] === "evidence_legal_hold" && rejectOnce) {
            rejectOnce = false;
            throw thrown;
          }
        },
      });

      const service = new AuditNotificationService(fixture.repository);
      await service.onModuleInit();
      const controller = new AuditController(service);
      const selectsBefore = fixture.getGovernanceSelectCount();

      const sendCreate = () =>
        controller.placeEvidenceLegalHold(
          makeHoldCommand(subjectId, `CASE-R7-DEF-${label}`),
          PLATFORM_IDENTITY,
          `req-r7-def-${label}`,
        );

      await expect(sendCreate()).rejects.toBe(thrown);
      expect(fixture.getGovernanceSelectCount()).toBe(selectsBefore);
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(false);
      expect(service.listEvidenceLegalHolds()).toEqual([]);

      const created = await sendCreate();
      expect(created.data.status).toBe("active");
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(true);
      await expect(sendCreate()).rejects.toMatchObject({
        status: 409,
        code: "EVIDENCE_LEGAL_HOLD_ALREADY_ACTIVE",
      });
      expect(
        fixture.stored.filter(
          (row) => row.resourceType === "evidence_legal_hold",
        ),
      ).toHaveLength(1);
    });
  }

  // Round 8: Finding 1 (post-ACK findById pending window) & Finding 2 (verified PG 53300/57014 rejections).
  const makePgDatabaseError = (input: {
    message: string;
    code: string;
    severity?: string;
    routine?: string;
    file?: string;
    line?: string;
  }) => {
    const error = new DatabaseError(input.message, 0, "error");
    error.code = input.code;
    error.severity = input.severity;
    error.routine = input.routine;
    error.file = input.file;
    error.line = input.line;
    return error;
  };

  for (const entity of ["hold", "exception"] as const) {
    const expectedResourceType =
      entity === "hold"
        ? "evidence_legal_hold"
        : "evidence_deletion_exception";
    const duplicateCode =
      entity === "hold"
        ? "EVIDENCE_LEGAL_HOLD_ALREADY_ACTIVE"
        : "EVIDENCE_DELETION_EXCEPTION_ALREADY_ACTIVE";

    const sendCreateWithRequestId = (
      controller: AuditController,
      subjectId: string,
      requestId: string,
    ) =>
      entity === "hold"
        ? controller.placeEvidenceLegalHold(
            makeHoldCommand(subjectId, "CASE-R5-2-001"),
            PLATFORM_IDENTITY,
            requestId,
          )
        : controller.registerEvidenceDeletionException(
            makeExceptionCommand(subjectId, "REQ-R5-2-1"),
            PLATFORM_IDENTITY,
            requestId,
          );

    for (const entrypoint of ["recordAuditLogAsync", "recordAuditLog"] as const) {
      for (const findByIdOutcome of ["active", "econnreset"] as const) {
        it(`seals ACK-to-findById window against stale empty snapshot and duplicate create (${entity} / ${entrypoint} / findById=${findByIdOutcome})`, async () => {
          vi.useFakeTimers({ toFake: ["Date"] });
          const t0 = "2026-12-29T11:00:00.000Z";
          const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
          const { seededEvent, eventInput } = await seedGovernanceEventInput(
            entity,
            subjectId,
            t0,
          );

          const snapshotGate = createDeferred<{ rows: unknown[] }>();
          const insertCommitted = createDeferred<string>();
          const findByIdStarted = createDeferred<void>();
          const findByIdGate = createDeferred<void>();
          let interceptFirstFindById = true;

          const fixture = createPoolBackedFixture({
            includeLoadRecent: true,
            onGovernanceSelect: (attempt) => {
              if (attempt === 1) {
                return Promise.reject(
                  makeCodedError("read ECONNRESET", "ECONNRESET"),
                );
              }
              if (attempt === 2) {
                return snapshotGate.promise;
              }
              return undefined;
            },
            onInsertResponse: async (args, rowCount) => {
              if (args[6] === expectedResourceType && rowCount === 1) {
                insertCommitted.resolve(String(args[0]).toLowerCase());
              }
            },
            onFindById: (lookupId) => {
              if (interceptFirstFindById) {
                interceptFirstFindById = false;
                findByIdStarted.resolve();
                return findByIdGate.promise.then(() => {
                  if (findByIdOutcome === "econnreset") {
                    throw makeCodedError("read ECONNRESET", "ECONNRESET");
                  }
                  const found = fixture.stored.find(
                    (row) => row.auditId.toLowerCase() === lookupId,
                  );
                  return { rows: found ? [fixture.toRow(found)] : [] };
                });
              }
              return undefined;
            },
          });

          const service = new AuditNotificationService(fixture.repository);
          await service.onModuleInit();
          const controller = new AuditController(service);

          expect(() => controller.listEvidenceLegalHolds()).toThrowError(
            expect.objectContaining({ status: 503 }),
          );

          let asyncWrite: Promise<AuditLogRecord> | undefined;
          if (entrypoint === "recordAuditLogAsync") {
            asyncWrite = service.recordAuditLogAsync(eventInput);
          } else {
            service.recordAuditLog(eventInput);
          }
          const committedAuditId = await insertCommitted.promise;
          await findByIdStarted.promise;

          // Another fresh instance reading the same DB already sees the committed active record.
          const freshReader = new AuditNotificationService(fixture.repository);
          await freshReader.onModuleInit();
          expect(
            freshReader.getEvidenceSubjectGovernance("audit_log", subjectId)
              .deletionSuppressed,
          ).toBe(true);
          expect(
            entity === "hold"
              ? freshReader.listEvidenceLegalHolds()
              : freshReader.listEvidenceDeletionExceptions(),
          ).toHaveLength(1);

          // Release the stale empty snapshot BEFORE findById finishes.
          snapshotGate.resolve({ rows: [] });
          await flushMicrotasks();

          // During the window before findById resolves, recovery MUST see the committed row
          // (never false / empty) and duplicate create MUST be rejected with 409.
          expect(await service.recoverEvidenceGovernance()).toBe(true);
          expect(
            service.getEvidenceSubjectGovernance("audit_log", subjectId)
              .deletionSuppressed,
          ).toBe(true);
          await expect(
            sendCreateWithRequestId(controller, subjectId, seededEvent.requestId),
          ).rejects.toMatchObject({
            status: 409,
            code: duplicateCode,
          });

          // Now release findById.
          findByIdGate.resolve();
          if (asyncWrite) {
            const resolved = await asyncWrite;
            expect(resolved.auditId.toLowerCase()).toBe(committedAuditId);
            expect(resolved.createdAt).toBe(t0);
          }
          await flushMicrotasks();

          expect(
            service.getEvidenceSubjectGovernance("audit_log", subjectId)
              .deletionSuppressed,
          ).toBe(true);
          expect(
            entity === "hold"
              ? controller.listEvidenceLegalHolds().data.items.map((h) => h.holdId)
              : controller
                  .listEvidenceDeletionExceptions()
                  .data.items.map((e) => e.exceptionId),
          ).toEqual([seededEvent.resourceId]);
          expect(
            fixture.stored.filter(
              (row) => row.resourceType === expectedResourceType,
            ),
          ).toHaveLength(1);

          const listedMatches = controller
            .listAuditLogs(PLATFORM_IDENTITY)
            .data.items.filter(
              (row) => row.auditId.toLowerCase() === committedAuditId,
            );
          expect(listedMatches).toHaveLength(1);
          expect(listedMatches[0]?.createdAt).toBe(t0);

          const restarted = new AuditNotificationService(fixture.repository);
          await restarted.onModuleInit();
          expect(
            restarted.getEvidenceSubjectGovernance("audit_log", subjectId)
              .deletionSuppressed,
          ).toBe(true);
          expect(
            entity === "hold"
              ? restarted.listEvidenceLegalHolds().map((h) => h.holdId)
              : restarted
                  .listEvidenceDeletionExceptions()
                  .map((e) => e.exceptionId),
          ).toEqual([seededEvent.resourceId]);
        });
      }

      it(`fails closed 503 during ACK-to-findById window when re-read SELECT #3 also fails (${entity} / ${entrypoint})`, async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const t0 = "2026-12-29T11:05:00.000Z";
        const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
        const { seededEvent, eventInput } = await seedGovernanceEventInput(
          entity,
          subjectId,
          t0,
        );

        const snapshotGate = createDeferred<{ rows: unknown[] }>();
        const insertCommitted = createDeferred<string>();
        const findByIdStarted = createDeferred<void>();
        const findByIdGate = createDeferred<void>();
        let failFirstFindById = true;
        let failThirdSelect = true;

        const fixture = createPoolBackedFixture({
          includeLoadRecent: true,
          onGovernanceSelect: (attempt) => {
            if (attempt === 1) {
              return Promise.reject(
                makeCodedError("read ECONNRESET", "ECONNRESET"),
              );
            }
            if (attempt === 2) {
              return snapshotGate.promise;
            }
            if (attempt === 3 && failThirdSelect) {
              failThirdSelect = false;
              return Promise.reject(
                makeCodedError("read ECONNRESET", "ECONNRESET"),
              );
            }
            return undefined;
          },
          onInsertResponse: async (args, rowCount) => {
            if (args[6] === expectedResourceType && rowCount === 1) {
              insertCommitted.resolve(String(args[0]).toLowerCase());
            }
          },
          onFindById: () => {
            if (failFirstFindById) {
              failFirstFindById = false;
              findByIdStarted.resolve();
              return findByIdGate.promise.then(() =>
                Promise.reject(makeCodedError("read ECONNRESET", "ECONNRESET")),
              );
            }
            return undefined;
          },
        });

        const service = new AuditNotificationService(fixture.repository);
        await service.onModuleInit();
        const controller = new AuditController(service);

        expect(() => controller.listEvidenceLegalHolds()).toThrowError(
          expect.objectContaining({ status: 503 }),
        );

        let asyncWrite: Promise<AuditLogRecord> | undefined;
        if (entrypoint === "recordAuditLogAsync") {
          asyncWrite = service.recordAuditLogAsync(eventInput);
        } else {
          service.recordAuditLog(eventInput);
        }
        const committedAuditId = await insertCommitted.promise;
        await findByIdStarted.promise;

        // Release stale empty snapshot while findById is still held; SELECT #3 fails.
        snapshotGate.resolve({ rows: [] });
        await flushMicrotasks();

        expect(await service.recoverEvidenceGovernance()).toBe(false);
        expect(() =>
          service.getEvidenceSubjectGovernance("audit_log", subjectId),
        ).toThrowError(
          expect.objectContaining({
            status: 503,
            code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
          }),
        );
        await expect(
          sendCreateWithRequestId(controller, subjectId, seededEvent.requestId),
        ).rejects.toMatchObject({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        });

        findByIdGate.resolve();
        if (asyncWrite) {
          await expect(asyncWrite).rejects.toThrow("read ECONNRESET");
        }
        await flushMicrotasks();

        expect(() => controller.listEvidenceLegalHolds()).toThrowError(
          expect.objectContaining({
            status: 503,
            code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
          }),
        );

        vi.setSystemTime(new Date("2026-12-29T11:05:05.000Z"));
        expect(await service.recoverEvidenceGovernance()).toBe(true);
        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(true);
        expect(
          fixture.stored.filter(
            (row) => row.resourceType === expectedResourceType,
          ),
        ).toHaveLength(1);
        const listedMatches = controller
          .listAuditLogs(PLATFORM_IDENTITY)
          .data.items.filter(
            (row) => row.auditId.toLowerCase() === committedAuditId,
          );
        expect(listedMatches).toHaveLength(1);
        expect(listedMatches[0]?.createdAt).toBe(t0);
        await expect(
          sendCreateWithRequestId(controller, subjectId, seededEvent.requestId),
        ).rejects.toMatchObject({
          status: 409,
          code: duplicateCode,
        });
      });

      it(`keeps protection and rejects duplicate when findById completes BEFORE stale snapshot (${entity} / ${entrypoint})`, async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const t0 = "2026-12-29T11:10:00.000Z";
        const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
        const { seededEvent, eventInput } = await seedGovernanceEventInput(
          entity,
          subjectId,
          t0,
        );

        const snapshotGate = createDeferred<{ rows: unknown[] }>();
        const insertCommitted = createDeferred<string>();
        const findByIdDone = createDeferred<void>();

        const fixture = createPoolBackedFixture({
          includeLoadRecent: true,
          onGovernanceSelect: (attempt) => {
            if (attempt === 1) {
              return Promise.reject(
                makeCodedError("read ECONNRESET", "ECONNRESET"),
              );
            }
            if (attempt === 2) {
              return snapshotGate.promise;
            }
            return undefined;
          },
          onInsertResponse: async (args, rowCount) => {
            if (args[6] === expectedResourceType && rowCount === 1) {
              insertCommitted.resolve(String(args[0]).toLowerCase());
            }
          },
          onFindById: (lookupId) => {
            const found = fixture.stored.find(
              (row) => row.auditId.toLowerCase() === lookupId,
            );
            findByIdDone.resolve();
            return Promise.resolve({
              rows: found ? [fixture.toRow(found)] : [],
            });
          },
        });

        const service = new AuditNotificationService(fixture.repository);
        await service.onModuleInit();
        const controller = new AuditController(service);

        expect(() => controller.listEvidenceLegalHolds()).toThrowError(
          expect.objectContaining({ status: 503 }),
        );

        if (entrypoint === "recordAuditLogAsync") {
          await service.recordAuditLogAsync(eventInput);
        } else {
          service.recordAuditLog(eventInput);
        }
        const committedAuditId = await insertCommitted.promise;
        await findByIdDone.promise;
        await flushMicrotasks();

        snapshotGate.resolve({ rows: [] });
        await flushMicrotasks();

        expect(await service.recoverEvidenceGovernance()).toBe(true);
        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(true);
        await expect(
          sendCreateWithRequestId(controller, subjectId, seededEvent.requestId),
        ).rejects.toMatchObject({
          status: 409,
          code: duplicateCode,
        });
        expect(
          fixture.stored.filter(
            (row) => row.resourceType === expectedResourceType,
          ),
        ).toHaveLength(1);
        const listedMatches = controller
          .listAuditLogs(PLATFORM_IDENTITY)
          .data.items.filter(
            (row) => row.auditId.toLowerCase() === committedAuditId,
          );
        expect(listedMatches).toHaveLength(1);
        expect(listedMatches[0]?.createdAt).toBe(t0);
      });
    }
  }

  // Round 8 Finding 2: verified PG 53300 FATAL and 57014 ERROR ProcessInterrupts rejections.
  const verifiedPgRejectionCases: ReadonlyArray<{
    label: string;
    makeError: () => DatabaseError;
  }> = [
    {
      label: "53300_FATAL_InitializeSessionUserId",
      makeError: () =>
        makePgDatabaseError({
          message: 'too many connections for role "probe_role"',
          code: "53300",
          severity: "FATAL",
          routine: "InitializeSessionUserId",
          file: "miscinit.c",
          line: "900",
        }),
    },
    {
      label: "55000_FATAL_CheckMyDatabase",
      makeError: () =>
        makePgDatabaseError({
          message: 'database "postgres" is not currently accepting connections',
          code: "55000",
          severity: "FATAL",
          routine: "CheckMyDatabase",
          file: "postinit.c",
          line: "400",
        }),
    },
    {
      label: "53300_FATAL_CheckMyDatabase",
      makeError: () =>
        makePgDatabaseError({
          message: 'too many connections for database "postgres"',
          code: "53300",
          severity: "FATAL",
          routine: "CheckMyDatabase",
          file: "postinit.c",
          line: "420",
        }),
    },
    {
      label: "53300_FATAL_InitProcess",
      makeError: () =>
        makePgDatabaseError({
          message: "sorry, too many clients already",
          code: "53300",
          severity: "FATAL",
          routine: "InitProcess",
          file: "proc.c",
          line: "390",
        }),
    },
    {
      label: "3D000_FATAL_InitPostgres",
      makeError: () =>
        makePgDatabaseError({
          message: 'database "missing_db" does not exist',
          code: "3D000",
          severity: "FATAL",
          routine: "InitPostgres",
          file: "postinit.c",
          line: "850",
        }),
    },
    {
      label: "57P03_FATAL_ProcessStartupPacket",
      makeError: () =>
        makePgDatabaseError({
          message: "the database system is starting up",
          code: "57P03",
          severity: "FATAL",
          routine: "ProcessStartupPacket",
          file: "postmaster.c",
          line: "2300",
        }),
    },
    {
      label: "57014_ERROR_ProcessInterrupts",
      makeError: () =>
        makePgDatabaseError({
          message: "canceling statement due to statement timeout",
          code: "57014",
          severity: "ERROR",
          routine: "ProcessInterrupts",
          file: "postgres.c",
          line: "3312",
        }),
    },
  ];

  for (const { label, makeError } of verifiedPgRejectionCases) {
    for (const commandKind of [
      "place",
      "register",
      "release",
      "resolve",
    ] as const) {
      it(`keeps governance recoverable on verified PG ${label} for formal ${commandKind} command`, async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-12-29T11:20:00.000Z"));
        const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
        const isTerminal =
          commandKind === "release" || commandKind === "resolve";
        const isHold = commandKind === "place" || commandKind === "release";
        const expectedAction =
          commandKind === "place"
            ? "place_evidence_legal_hold"
            : commandKind === "register"
              ? "register_evidence_deletion_exception"
              : commandKind === "release"
                ? "release_evidence_legal_hold"
                : "resolve_evidence_deletion_exception";
        const duplicateCode =
          commandKind === "place"
            ? "EVIDENCE_LEGAL_HOLD_ALREADY_ACTIVE"
            : commandKind === "register"
              ? "EVIDENCE_DELETION_EXCEPTION_ALREADY_ACTIVE"
              : commandKind === "release"
                ? "EVIDENCE_LEGAL_HOLD_ALREADY_RELEASED"
                : "EVIDENCE_DELETION_EXCEPTION_NOT_ACTIVE";

        let rejectOnce = true;
        const thrown = makeError();

        const fixture = createPoolBackedFixture({
          includeLoadRecent: true,
          onGovernanceSelect: (attempt) => {
            if (attempt === 1) {
              return Promise.reject(
                makeCodedError("read ECONNRESET", "ECONNRESET"),
              );
            }
            return undefined;
          },
          onInsert: async (args) => {
            if (args[5] === expectedAction && rejectOnce) {
              rejectOnce = false;
              throw thrown;
            }
          },
        });

        const service = new AuditNotificationService(fixture.repository);
        await service.onModuleInit();
        const controller = new AuditController(service);

        expect(await service.recoverEvidenceGovernance()).toBe(true);

        let entityId = "";
        if (isTerminal) {
          entityId = isHold
            ? (
                await controller.placeEvidenceLegalHold(
                  makeHoldCommand(subjectId, `CASE-R8-${label}`),
                  PLATFORM_IDENTITY,
                  `req-r8-seed-${commandKind}`,
                )
              ).data.holdId
            : (
                await controller.registerEvidenceDeletionException(
                  makeExceptionCommand(subjectId, `REQ-R8-${label}`),
                  PLATFORM_IDENTITY,
                  `req-r8-seed-${commandKind}`,
                )
              ).data.exceptionId;
        }

        const runCommand = () =>
          commandKind === "place"
            ? controller.placeEvidenceLegalHold(
                makeHoldCommand(subjectId, `CASE-R8-${label}`),
                PLATFORM_IDENTITY,
                `req-r8-cmd-${commandKind}`,
              )
            : commandKind === "register"
              ? controller.registerEvidenceDeletionException(
                  makeExceptionCommand(subjectId, `REQ-R8-${label}`),
                  PLATFORM_IDENTITY,
                  `req-r8-cmd-${commandKind}`,
                )
              : commandKind === "release"
                ? controller.releaseEvidenceLegalHold(
                    entityId,
                    { releaseReason: "close after recovery" },
                    PLATFORM_IDENTITY,
                    `req-r8-cmd-${commandKind}`,
                  )
                : controller.resolveEvidenceDeletionException(
                    entityId,
                    { resolutionNote: "resolve after recovery" },
                    PLATFORM_IDENTITY,
                    `req-r8-cmd-${commandKind}`,
                  );

        const selectsBefore = fixture.getGovernanceSelectCount();
        await expect(runCommand()).rejects.toBe(thrown);
        expect(fixture.getGovernanceSelectCount()).toBe(selectsBefore);

        // Governance lists, subject reads, and unrelated report_artifact stay available.
        expect(() => controller.listEvidenceLegalHolds()).not.toThrow();
        expect(() => controller.listEvidenceDeletionExceptions()).not.toThrow();
        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(isTerminal);
        expect(
          service.getEvidenceSubjectGovernance(
            "report_artifact",
            "artifact-unrelated-001",
          ).deletionSuppressed,
        ).toBe(false);

        // Retry succeeds cleanly and subsequent resend rejects 409.
        await expect(runCommand()).resolves.toBeDefined();
        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(!isTerminal);
        await expect(runCommand()).rejects.toMatchObject({
          status: 409,
          code: duplicateCode,
        });

        const restarted = new AuditNotificationService(fixture.repository);
        await restarted.onModuleInit();
        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId),
        ).toEqual(
          restarted.getEvidenceSubjectGovernance("audit_log", subjectId),
        );
      });
    }

    for (const entity of ["hold", "exception"] as const) {
      for (const entrypoint of ["recordAuditLogAsync", "recordAuditLog"] as const) {
        it(`keeps governance recoverable on verified PG ${label} for ${entity} via ${entrypoint}`, async () => {
          vi.useFakeTimers({ toFake: ["Date"] });
          const t0 = "2026-12-29T11:25:00.000Z";
          const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
          const { expectedResourceType, eventInput } =
            await seedGovernanceEventInput(entity, subjectId, t0);

          let rejectOnce = true;
          const thrown = makeError();
          const insertRejected = createDeferred<void>();

          const fixture = createPoolBackedFixture({
            includeLoadRecent: true,
            onGovernanceSelect: (attempt) => {
              if (attempt === 1) {
                return Promise.reject(
                  makeCodedError("read ECONNRESET", "ECONNRESET"),
                );
              }
              return undefined;
            },
            onInsert: async (args) => {
              if (args[6] === expectedResourceType && rejectOnce) {
                rejectOnce = false;
                insertRejected.resolve();
                throw thrown;
              }
            },
          });

          const service = new AuditNotificationService(fixture.repository);
          await service.onModuleInit();
          const controller = new AuditController(service);

          // Even if write fails while governance is unavailable after init ECONNRESET,
          // recovery MUST still succeed without getting stuck on unconfirmedGovernanceWritesById.
          if (entrypoint === "recordAuditLogAsync") {
            await expect(service.recordAuditLogAsync(eventInput)).rejects.toBe(
              thrown,
            );
          } else {
            service.recordAuditLog(eventInput);
            await insertRejected.promise;
            await flushMicrotasks();
          }

          expect(await service.recoverEvidenceGovernance()).toBe(true);
          expect(
            service.getEvidenceSubjectGovernance("audit_log", subjectId)
              .deletionSuppressed,
          ).toBe(false);

          await service.recordAuditLogAsync(eventInput);
          expect(
            service.getEvidenceSubjectGovernance("audit_log", subjectId)
              .deletionSuppressed,
          ).toBe(true);
          if (entity === "hold") {
            expect(controller.listEvidenceLegalHolds().data.items).toHaveLength(
              1,
            );
          } else {
            expect(
              controller.listEvidenceDeletionExceptions().data.items,
            ).toHaveLength(1);
          }
          expect(
            fixture.stored.filter(
              (row) => row.resourceType === expectedResourceType,
            ),
          ).toHaveLength(1);
        });
      }
    }
  }

  const adversarialUncertainPgCases: ReadonlyArray<{
    label: string;
    makeError: () => Error;
  }> = [
    {
      label: "synthetic_57014_plain_error",
      makeError: () =>
        makeCodedError("canceling statement due to statement timeout", "57014"),
    },
    {
      label: "proxy_57014_missing_routine",
      makeError: () =>
        makePgDatabaseError({
          message: "canceling statement due to statement timeout",
          code: "57014",
          severity: "ERROR",
        }),
    },
    {
      label: "57014_FATAL_severity",
      makeError: () =>
        makePgDatabaseError({
          message: "terminating connection",
          code: "57014",
          severity: "FATAL",
          routine: "ProcessInterrupts",
        }),
    },
    {
      label: "synthetic_53300_plain_error",
      makeError: () => makeCodedError("too many connections", "53300"),
    },
    {
      label: "53300_ERROR_severity",
      makeError: () =>
        makePgDatabaseError({
          message: "too many connections",
          code: "53300",
          severity: "ERROR",
          routine: "InitializeSessionUserId",
        }),
    },
    {
      label: "53100_ERROR_mdextend",
      makeError: () =>
        makePgDatabaseError({
          message: "could not extend file",
          code: "53100",
          severity: "ERROR",
          routine: "mdextend",
        }),
    },
    {
      label: "synthetic_55000_plain_error",
      makeError: () =>
        makeCodedError(
          'database "postgres" is not currently accepting connections',
          "55000",
        ),
    },
    {
      label: "proxy_55000_missing_routine",
      makeError: () =>
        makePgDatabaseError({
          message: 'database "postgres" is not currently accepting connections',
          code: "55000",
          severity: "FATAL",
        }),
    },
    {
      label: "55000_ERROR_severity_CheckMyDatabase",
      makeError: () =>
        makePgDatabaseError({
          message: 'database "postgres" is not currently accepting connections',
          code: "55000",
          severity: "ERROR",
          routine: "CheckMyDatabase",
        }),
    },
    {
      label: "55000_FATAL_non_startup_routine",
      makeError: () =>
        makePgDatabaseError({
          message: "object not in prerequisite state",
          code: "55000",
          severity: "FATAL",
          routine: "CommitTransaction",
        }),
    },
    {
      label: "proxy_53300_missing_routine",
      makeError: () =>
        makePgDatabaseError({
          message: "too many connections",
          code: "53300",
          severity: "FATAL",
        }),
    },
    {
      label: "57P01_FATAL_admin_shutdown",
      makeError: () =>
        makePgDatabaseError({
          message: "terminating connection due to administrator command",
          code: "57P01",
          severity: "FATAL",
          routine: "ProcessInterrupts",
        }),
    },
    {
      label: "proxy_57P03_missing_routine",
      makeError: () =>
        makePgDatabaseError({
          message: "the database system is starting up",
          code: "57P03",
          severity: "FATAL",
        }),
    },
  ];

  for (const { label, makeError } of adversarialUncertainPgCases) {
    it(`stays fail-closed 503 on adversarial/synthetic ${label} and recovers once delayed commit lands`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = "2026-12-29T11:30:00.000Z";
      vi.setSystemTime(new Date(t0));
      const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
      let failOnce = true;
      let deferredCommit: (() => void) | null = null;
      const thrown = makeError();

      const fixture = createPoolBackedFixture({
        includeLoadRecent: true,
        onInsertDelayedCommit: async (args, commitRow) => {
          if (args[6] === "evidence_legal_hold" && failOnce) {
            failOnce = false;
            deferredCommit = commitRow;
            throw thrown;
          }
        },
      });

      const service = new AuditNotificationService(fixture.repository);
      await service.onModuleInit();
      const controller = new AuditController(service);
      const selectsBefore = fixture.getGovernanceSelectCount();

      const sendCreate = () =>
        controller.placeEvidenceLegalHold(
          makeHoldCommand(subjectId, `CASE-R8-ADV-${label}`),
          PLATFORM_IDENTITY,
          `req-r8-adv-${label}`,
        );

      await expect(sendCreate()).rejects.toBe(thrown);
      expect(fixture.getGovernanceSelectCount()).toBe(selectsBefore + 1);
      expect(() =>
        service.getEvidenceSubjectGovernance("audit_log", subjectId),
      ).toThrowError(
        expect.objectContaining({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        }),
      );
      vi.setSystemTime(new Date("2026-12-29T11:30:02.000Z"));
      expect(await service.recoverEvidenceGovernance()).toBe(false);

      deferredCommit!();
      vi.setSystemTime(new Date("2026-12-29T11:30:10.000Z"));
      expect(await service.recoverEvidenceGovernance()).toBe(true);
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(true);
      await expect(sendCreate()).rejects.toMatchObject({
        status: 409,
        code: "EVIDENCE_LEGAL_HOLD_ALREADY_ACTIVE",
      });
    });
  }

  for (const entrypoint of ["recordAuditLogAsync", "recordAuditLog"] as const) {
    it(`stays fail-closed 503 on synthetic 57014 via ${entrypoint}`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = "2026-12-29T11:35:00.000Z";
      const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
      const { expectedResourceType, eventInput } =
        await seedGovernanceEventInput("hold", subjectId, t0);

      let failOnce = true;
      let deferredCommit: (() => void) | null = null;
      const insertFailed = createDeferred<void>();
      const thrown = makeCodedError(
        "canceling statement due to statement timeout",
        "57014",
      );

      const fixture = createPoolBackedFixture({
        includeLoadRecent: true,
        onInsertDelayedCommit: async (args, commitRow) => {
          if (args[6] === expectedResourceType && failOnce) {
            failOnce = false;
            deferredCommit = commitRow;
            insertFailed.resolve();
            throw thrown;
          }
        },
      });

      const service = new AuditNotificationService(fixture.repository);
      await service.onModuleInit();

      if (entrypoint === "recordAuditLogAsync") {
        await expect(service.recordAuditLogAsync(eventInput)).rejects.toBe(
          thrown,
        );
      } else {
        service.recordAuditLog(eventInput);
        await insertFailed.promise;
        await flushMicrotasks();
      }

      expect(() =>
        service.getEvidenceSubjectGovernance("audit_log", subjectId),
      ).toThrowError(
        expect.objectContaining({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        }),
      );
      expect(await service.recoverEvidenceGovernance()).toBe(false);

      deferredCommit!();
      vi.setSystemTime(new Date("2026-12-29T11:35:05.000Z"));
      expect(await service.recoverEvidenceGovernance()).toBe(true);
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(true);
    });
  }

  // Round 9 Finding 1: same-auditId retry completes before original INSERT ACK arrives,
  // cross-instance external-writer retry, and terminal precedence during in-flight retry.
  for (const entity of ["hold", "exception"] as const) {
    const expectedResourceType =
      entity === "hold"
        ? "evidence_legal_hold"
        : "evidence_deletion_exception";
    const duplicateCode =
      entity === "hold"
        ? "EVIDENCE_LEGAL_HOLD_ALREADY_ACTIVE"
        : "EVIDENCE_DELETION_EXCEPTION_ALREADY_ACTIVE";

    const sendCreateWithRequestId = (
      controller: AuditController,
      subjectId: string,
      requestId: string,
      caseNumber: string,
    ) =>
      entity === "hold"
        ? controller.placeEvidenceLegalHold(
            makeHoldCommand(subjectId, caseNumber),
            PLATFORM_IDENTITY,
            requestId,
          )
        : controller.registerEvidenceDeletionException(
            makeExceptionCommand(subjectId, "REQ-R9-1-1"),
            PLATFORM_IDENTITY,
            requestId,
          );

    for (const entrypoint of ["recordAuditLogAsync", "recordAuditLog"] as const) {
      for (const timing of [
        "stale_snapshot_after_retry",
        "already_recovered_before_write",
      ] as const) {
        it(`keeps protection and rejects duplicate BEFORE original INSERT ACK arrives (${entity} / ${entrypoint} / ${timing})`, async () => {
          vi.useFakeTimers({ toFake: ["Date"] });
          const t0 = "2026-12-29T12:00:00.000Z";
          const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
          const { seededEvent, eventInput } = await seedGovernanceEventInput(
            entity,
            subjectId,
            t0,
          );

          const snapshotGate = createDeferred<{ rows: unknown[] }>();
          const firstInsertCommitted = createDeferred<string>();
          const firstInsertResponseGate = createDeferred<void>();
          const retryInsertDone = createDeferred<number>();
          const retryFindByIdDone = createDeferred<void>();
          let sawRetryInsert = false;
          let heldOriginalInsert = false;

          const fixture = createPoolBackedFixture({
            includeLoadRecent: true,
            onGovernanceSelect: (attempt) => {
              if (attempt === 1) {
                return Promise.reject(
                  makeCodedError("read ECONNRESET", "ECONNRESET"),
                );
              }
              if (timing === "stale_snapshot_after_retry" && attempt === 2) {
                return snapshotGate.promise;
              }
              return undefined;
            },
            onInsertResponse: async (args, rowCount) => {
              if (args[6] !== expectedResourceType) {
                return;
              }
              if (rowCount === 1 && !heldOriginalInsert) {
                heldOriginalInsert = true;
                firstInsertCommitted.resolve(String(args[0]).toLowerCase());
                await firstInsertResponseGate.promise;
              } else {
                sawRetryInsert = true;
                retryInsertDone.resolve(rowCount);
              }
            },
            onFindById: (auditId) => {
              if (sawRetryInsert) {
                const found = fixture.stored.find(
                  (row) => row.auditId.toLowerCase() === auditId,
                );
                return Promise.resolve({
                  rows: found ? [fixture.toRow(found)] : [],
                }).then((res) => {
                  retryFindByIdDone.resolve();
                  return res;
                });
              }
              return undefined;
            },
          });

          const service = new AuditNotificationService(fixture.repository);
          await service.onModuleInit();
          const controller = new AuditController(service);

          if (timing === "already_recovered_before_write") {
            expect(await service.recoverEvidenceGovernance()).toBe(true);
            expect(
              service.getEvidenceSubjectGovernance("audit_log", subjectId)
                .deletionSuppressed,
            ).toBe(false);
          } else {
            expect(() => controller.listEvidenceLegalHolds()).toThrowError(
              expect.objectContaining({
                status: 503,
                code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
              }),
            );
          }

          const originalWrite =
            entrypoint === "recordAuditLogAsync"
              ? service.recordAuditLogAsync(eventInput)
              : (service.recordAuditLog(eventInput), undefined);
          const committedAuditId = await firstInsertCommitted.promise;
          const originalCreatedAt = fixture.stored.find(
            (row) => row.auditId.toLowerCase() === committedAuditId,
          )!.createdAt;
          expect(originalCreatedAt).toBe(t0);

          vi.setSystemTime(new Date("2026-12-29T12:00:00.001Z"));
          const retryWrite =
            entrypoint === "recordAuditLogAsync"
              ? service.recordAuditLogAsync(eventInput)
              : (service.recordAuditLog(eventInput), undefined);
          expect(await retryInsertDone.promise).toBe(0);
          await retryFindByIdDone.promise;
          const retryResult = await retryWrite;
          if (entrypoint === "recordAuditLogAsync") {
            expect(retryResult?.createdAt).toBe(originalCreatedAt);
          }
          await flushMicrotasks();

          if (timing === "stale_snapshot_after_retry") {
            // Release held empty snapshot BEFORE releasing firstInsertResponseGate.
            snapshotGate.resolve({ rows: [] });
            await flushMicrotasks();
          }

          // Assertions BEFORE original INSERT response arrives.
          expect(await service.recoverEvidenceGovernance()).toBe(true);
          expect(
            service.getEvidenceSubjectGovernance("audit_log", subjectId)
              .deletionSuppressed,
          ).toBe(true);
          if (entity === "hold") {
            const holds = controller.listEvidenceLegalHolds().data.items;
            expect(holds.map((h) => h.holdId)).toEqual([seededEvent.resourceId]);
          } else {
            const exceptions =
              controller.listEvidenceDeletionExceptions().data.items;
            expect(exceptions.map((e) => e.exceptionId)).toEqual([
              seededEvent.resourceId,
            ]);
          }
          const listedBeforeAck = controller
            .listAuditLogs(PLATFORM_IDENTITY)
            .data.items.filter(
              (row) => row.auditId.toLowerCase() === committedAuditId,
            );
          expect(listedBeforeAck).toHaveLength(1);
          expect(listedBeforeAck[0]?.createdAt).toBe(originalCreatedAt);

          await expect(
            sendCreateWithRequestId(
              controller,
              subjectId,
              seededEvent.requestId,
              String(seededEvent.newValuesSummary?.caseNumber ?? "CASE-R5-2-001"),
            ),
          ).rejects.toMatchObject({
            status: 409,
            code: duplicateCode,
          });
          expect(
            fixture.stored.filter(
              (row) => row.resourceType === expectedResourceType,
            ),
          ).toHaveLength(1);

          // Now release original INSERT response and verify final state + restart consistency.
          firstInsertResponseGate.resolve();
          await originalWrite;
          await flushMicrotasks();

          expect(
            fixture.stored.filter(
              (row) => row.resourceType === expectedResourceType,
            ),
          ).toHaveLength(1);
          const listedAfterAck = controller
            .listAuditLogs(PLATFORM_IDENTITY)
            .data.items.filter(
              (row) => row.auditId.toLowerCase() === committedAuditId,
            );
          expect(listedAfterAck).toHaveLength(1);
          expect(listedAfterAck[0]?.createdAt).toBe(originalCreatedAt);

          const restarted = new AuditNotificationService(fixture.repository);
          await restarted.onModuleInit();
          expect(
            restarted.getEvidenceSubjectGovernance("audit_log", subjectId),
          ).toEqual(
            service.getEvidenceSubjectGovernance("audit_log", subjectId),
          );
          expect(
            entity === "hold"
              ? restarted.listEvidenceLegalHolds()
              : restarted.listEvidenceDeletionExceptions(),
          ).toHaveLength(1);
        });
      }
    }

    for (const pgState of ["active_in_pg", "terminal_in_pg"] as const) {
      for (const timing of [
        "stale_snapshot_after_retry",
        "already_recovered_before_write",
      ] as const) {
        it(`reconciles cross-instance external-writer retry safely (${entity} / ${pgState} / ${timing})`, async () => {
          vi.useFakeTimers({ toFake: ["Date"] });
          const t0 = "2026-12-29T12:10:00.000Z";
          const tTerminal = "2026-12-29T12:10:01.000Z";
          const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";

          vi.setSystemTime(new Date(t0));
          const extFixture = createPoolBackedFixture({ includeLoadRecent: true });
          const extService = new AuditNotificationService(extFixture.repository);
          await extService.onModuleInit();
          const extController = new AuditController(extService);

          let resourceId = "";
          if (entity === "hold") {
            const placed = await extController.placeEvidenceLegalHold(
              makeHoldCommand(subjectId, "CASE-R9-EXT-001"),
              PLATFORM_IDENTITY,
              "req-r9-ext-hold",
            );
            resourceId = placed.data.holdId;
            if (pgState === "terminal_in_pg") {
              vi.setSystemTime(new Date(tTerminal));
              await extController.releaseEvidenceLegalHold(
                resourceId,
                { releaseReason: "released on peer instance" },
                PLATFORM_IDENTITY,
                "req-r9-ext-hold-rel",
              );
            }
          } else {
            const registered =
              await extController.registerEvidenceDeletionException(
                makeExceptionCommand(subjectId, "REQ-R9-EXT-1"),
                PLATFORM_IDENTITY,
                "req-r9-ext-ex",
              );
            resourceId = registered.data.exceptionId;
            if (pgState === "terminal_in_pg") {
              vi.setSystemTime(new Date(tTerminal));
              await extController.resolveEvidenceDeletionException(
                resourceId,
                { resolutionNote: "resolved on peer instance" },
                PLATFORM_IDENTITY,
                "req-r9-ext-ex-res",
              );
            }
          }

          const externalRows = extFixture.stored.filter(
            (row) => row.resourceType === expectedResourceType,
          );
          const creationLog = externalRows.find(
            (row) =>
              row.newValuesSummary?.status === "active" &&
              row.resourceId === resourceId,
          )!;
          const {
            auditId: _omitAuditId,
            createdAt: _omitCreatedAt,
            ...retryInput
          } = creationLog;
          void _omitAuditId;
          void _omitCreatedAt;

          const snapshotGate = createDeferred<{ rows: unknown[] }>();
          const fixture = createPoolBackedFixture({
            initialTrail: [],
            includeLoadRecent: true,
            onGovernanceSelect: (attempt) => {
              if (attempt === 1) {
                return Promise.reject(
                  makeCodedError("read ECONNRESET", "ECONNRESET"),
                );
              }
              if (timing === "stale_snapshot_after_retry" && attempt === 2) {
                return snapshotGate.promise;
              }
              return undefined;
            },
          });

          const service = new AuditNotificationService(fixture.repository);
          await service.onModuleInit();
          const controller = new AuditController(service);

          if (timing === "already_recovered_before_write") {
            expect(await service.recoverEvidenceGovernance()).toBe(true);
            expect(
              service.getEvidenceSubjectGovernance("audit_log", subjectId)
                .deletionSuppressed,
            ).toBe(false);
          } else {
            expect(() => controller.listEvidenceLegalHolds()).toThrowError(
              expect.objectContaining({ status: 503 }),
            );
          }

          // Peer instance wrote rows directly to PG without going through this service instance.
          for (const row of externalRows) {
            fixture.stored.push(row);
          }

          vi.setSystemTime(new Date("2026-12-29T12:10:05.000Z"));
          const retryResult = await service.recordAuditLogAsync(retryInput);
          expect(retryResult.createdAt).toBe(t0);

          if (timing === "stale_snapshot_after_retry") {
            snapshotGate.resolve({ rows: [] });
            await flushMicrotasks();
          }

          // MUST NEVER falsely report deletionSuppressed=false while active_in_pg.
          if (pgState === "active_in_pg") {
            let observedUnavailable = false;
            try {
              const gov = service.getEvidenceSubjectGovernance(
                "audit_log",
                subjectId,
              );
              expect(gov.deletionSuppressed).toBe(true);
            } catch (err) {
              expect(err).toMatchObject({
                status: 503,
                code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
              });
              observedUnavailable = true;
            }
            if (observedUnavailable) {
              expect(await service.recoverEvidenceGovernance()).toBe(true);
            }
            expect(
              service.getEvidenceSubjectGovernance("audit_log", subjectId)
                .deletionSuppressed,
            ).toBe(true);
            await expect(
              sendCreateWithRequestId(
                controller,
                subjectId,
                creationLog.requestId,
                String(
                  creationLog.newValuesSummary?.caseNumber ?? "CASE-R9-EXT-001",
                ),
              ),
            ).rejects.toMatchObject({
              status: 409,
              code: duplicateCode,
            });
          } else {
            expect(await service.recoverEvidenceGovernance()).toBe(true);
            expect(
              service.getEvidenceSubjectGovernance("audit_log", subjectId)
                .deletionSuppressed,
            ).toBe(false);
          }
        });
      }
    }

    it(`preserves terminal precedence when in-flight active ${entity} write is retried`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = "2026-12-29T12:20:00.000Z";
      const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
      const { seededEvent, eventInput } = await seedGovernanceEventInput(
        entity,
        subjectId,
        t0,
      );

      // Build matching terminal event with identical timestamp (terminal rank must win).
      const terminalFixture = createPoolBackedFixture({
        includeLoadRecent: true,
      });
      const terminalService = new AuditNotificationService(
        terminalFixture.repository,
      );
      await terminalService.onModuleInit();
      const terminalController = new AuditController(terminalService);
      if (entity === "hold") {
        const placed = await terminalController.placeEvidenceLegalHold(
          makeHoldCommand(subjectId, "CASE-R9-TERM-001"),
          PLATFORM_IDENTITY,
          "req-r9-term-seed",
        );
        await terminalController.releaseEvidenceLegalHold(
          placed.data.holdId,
          { releaseReason: "terminal tie" },
          PLATFORM_IDENTITY,
          "req-r9-term-rel",
        );
      } else {
        const reg = await terminalController.registerEvidenceDeletionException(
          makeExceptionCommand(subjectId, "REQ-R9-TERM-1"),
          PLATFORM_IDENTITY,
          "req-r9-term-seed",
        );
        await terminalController.resolveEvidenceDeletionException(
          reg.data.exceptionId,
          { resolutionNote: "terminal tie" },
          PLATFORM_IDENTITY,
          "req-r9-term-res",
        );
      }
      const terminalLog = terminalFixture.stored.find(
        (row) =>
          row.resourceType === expectedResourceType &&
          row.newValuesSummary?.status !== "active",
      )!;
      // Align resourceId and entity id to seededEvent so both apply to the same entity.
      const alignedTerminalLog: AuditLogRecord = {
        ...terminalLog,
        resourceId: seededEvent.resourceId,
        newValuesSummary: {
          ...terminalLog.newValuesSummary,
          ...(entity === "hold"
            ? { holdId: seededEvent.resourceId }
            : { exceptionId: seededEvent.resourceId }),
        },
        createdAt: t0,
      };

      const firstInsertCommitted = createDeferred<string>();
      const firstInsertResponseGate = createDeferred<void>();
      const retryInsertDone = createDeferred<number>();
      let sawRetryInsert = false;

      const fixture = createPoolBackedFixture({
        initialTrail: [alignedTerminalLog],
        includeLoadRecent: true,
        onInsertResponse: async (args, rowCount) => {
          if (args[6] !== expectedResourceType) {
            return;
          }
          if (rowCount === 1) {
            firstInsertCommitted.resolve(String(args[0]).toLowerCase());
            await firstInsertResponseGate.promise;
          } else {
            sawRetryInsert = true;
            retryInsertDone.resolve(rowCount);
          }
        },
        onFindById: (auditId) => {
          if (sawRetryInsert) {
            const found = fixture.stored.find(
              (row) => row.auditId.toLowerCase() === auditId,
            );
            return Promise.resolve({
              rows: found ? [fixture.toRow(found)] : [],
            });
          }
          return undefined;
        },
      });

      const service = new AuditNotificationService(fixture.repository);
      await service.onModuleInit();
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(false);

      const originalWrite = service.recordAuditLogAsync(eventInput);
      await firstInsertCommitted.promise;

      vi.setSystemTime(new Date("2026-12-29T12:20:00.001Z"));
      const retryResult = await service.recordAuditLogAsync(eventInput);
      expect(await retryInsertDone.promise).toBe(0);
      expect(retryResult.createdAt).toBe(t0);

      // Terminal status must win over reconciled active retry both before and after ACK.
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(false);

      firstInsertResponseGate.resolve();
      await originalWrite;
      await flushMicrotasks();

      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(false);

      const restarted = new AuditNotificationService(fixture.repository);
      await restarted.onModuleInit();
      expect(
        restarted.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(false);
    });
  }

  const poolTimeoutDetails = { reason: "DATABASE_POOL_ACQUIRE_TIMEOUT" };
  const makeCheckoutError = (
    status: number,
    code: string,
    details?: Record<string, unknown>,
  ) =>
    new ApiRequestError(
      status,
      code,
      "Timed out acquiring a database connection.",
      details,
      true,
    );

  // Round 10: structured Node pre-connect Unix socket / TCP / DNS failures
  // must not wedge governance into permanent 503, while missing-stage,
  // message-only, or post-connect errors must stay fail-closed 503.
  const fullMatrixPreConnectCases: ReadonlyArray<{
    label: string;
    makeError: () => Error;
  }> = [
    {
      label: "DATABASE_POOL_ACQUIRE_TIMEOUT",
      makeError: () =>
        makeCheckoutError(503, "SERVICE_DEGRADED", poolTimeoutDetails),
    },
    {
      label: "unix_socket_connect_ENOENT",
      makeError: () =>
        makeNodeConnectError({
          code: "ENOENT",
          errno: -2,
          address: "/cloudsql/drts:us-central1:dev/.s.PGSQL.5432",
        }),
    },
    {
      label: "happy_eyeballs_AggregateError",
      makeError: () =>
        new AggregateError(
          [
            makeNodeConnectError({
              code: "ENETUNREACH",
              errno: -101,
              address: "::1",
              port: 5432,
            }),
            makeNodeConnectError({
              code: "ECONNREFUSED",
              errno: -111,
              address: "127.0.0.1",
              port: 5432,
            }),
          ],
          "",
        ),
    },
  ];

  const subsetPreConnectCases: ReadonlyArray<{
    label: string;
    makeError: () => Error;
  }> = [
    {
      label: "unix_socket_connect_EACCES",
      makeError: () =>
        makeNodeConnectError({
          code: "EACCES",
          errno: -13,
          address: "/cloudsql/drts:us-central1:dev/.s.PGSQL.5432",
        }),
    },
    {
      label: "unix_socket_connect_ENOTDIR",
      makeError: () =>
        makeNodeConnectError({
          code: "ENOTDIR",
          errno: -20,
          address: "/tmp/not-a-dir/.s.PGSQL.5432",
        }),
    },
    {
      label: "tcp_connect_ECONNREFUSED",
      makeError: () =>
        makeNodeConnectError({
          code: "ECONNREFUSED",
          errno: -111,
          address: "127.0.0.1",
          port: 5432,
        }),
    },
    {
      label: "tcp_connect_ETIMEDOUT",
      makeError: () =>
        makeNodeConnectError({
          code: "ETIMEDOUT",
          errno: -110,
          address: "10.0.0.5",
          port: 5432,
        }),
    },
    {
      label: "dns_getaddrinfo_ENOTFOUND",
      makeError: () =>
        makeNodeGetaddrinfoError({
          code: "ENOTFOUND",
          errno: -3008,
          hostname: "db.internal",
        }),
    },
  ];

  const runPreConnectFormalCase = (
    label: string,
    makeError: () => Error,
    commandKind: "place" | "register" | "release" | "resolve",
    initState: "init_normal" | "init_ECONNRESET_then_recover",
  ) => {
    it(`keeps governance recoverable on ${label} for formal ${commandKind} (${initState})`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-29T13:00:00.000Z"));
      const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
      const isTerminal =
        commandKind === "release" || commandKind === "resolve";
      const isHold = commandKind === "place" || commandKind === "release";
      const expectedAction =
        commandKind === "place"
          ? "place_evidence_legal_hold"
          : commandKind === "register"
            ? "register_evidence_deletion_exception"
            : commandKind === "release"
              ? "release_evidence_legal_hold"
              : "resolve_evidence_deletion_exception";
      const duplicateCode =
        commandKind === "place"
          ? "EVIDENCE_LEGAL_HOLD_ALREADY_ACTIVE"
          : commandKind === "register"
            ? "EVIDENCE_DELETION_EXCEPTION_ALREADY_ACTIVE"
            : commandKind === "release"
              ? "EVIDENCE_LEGAL_HOLD_ALREADY_RELEASED"
              : "EVIDENCE_DELETION_EXCEPTION_NOT_ACTIVE";

      let rejectOnce = true;
      const thrown = makeError();

      const fixture = createPoolBackedFixture({
        includeLoadRecent: true,
        onGovernanceSelect:
          initState === "init_ECONNRESET_then_recover"
            ? (attempt) => {
                if (attempt === 1) {
                  return Promise.reject(
                    makeCodedError("read ECONNRESET", "ECONNRESET"),
                  );
                }
                return undefined;
              }
            : undefined,
        onInsert: async (args) => {
          if (args[5] === expectedAction && rejectOnce) {
            rejectOnce = false;
            throw thrown;
          }
        },
      });

      const service = new AuditNotificationService(fixture.repository);
      await service.onModuleInit();
      const controller = new AuditController(service);

      if (initState === "init_ECONNRESET_then_recover") {
        expect(await service.recoverEvidenceGovernance()).toBe(true);
      }

      let entityId = "";
      if (isTerminal) {
        entityId = isHold
          ? (
              await controller.placeEvidenceLegalHold(
                makeHoldCommand(subjectId, `CASE-R10-${label}`),
                PLATFORM_IDENTITY,
                `req-r10-seed-${label}-${commandKind}-${initState}`,
              )
            ).data.holdId
          : (
              await controller.registerEvidenceDeletionException(
                makeExceptionCommand(subjectId, `REQ-R10-${label}`),
                PLATFORM_IDENTITY,
                `req-r10-seed-${label}-${commandKind}-${initState}`,
              )
            ).data.exceptionId;
      }

      const cmdRequestId = `req-r10-cmd-${label}-${commandKind}-${initState}`;
      const runCommand = () =>
        commandKind === "place"
          ? controller.placeEvidenceLegalHold(
              makeHoldCommand(subjectId, `CASE-R10-${label}`),
              PLATFORM_IDENTITY,
              cmdRequestId,
            )
          : commandKind === "register"
            ? controller.registerEvidenceDeletionException(
                makeExceptionCommand(subjectId, `REQ-R10-${label}`),
                PLATFORM_IDENTITY,
                cmdRequestId,
              )
            : commandKind === "release"
              ? controller.releaseEvidenceLegalHold(
                  entityId,
                  { releaseReason: "close after socket recovery" },
                  PLATFORM_IDENTITY,
                  cmdRequestId,
                )
              : controller.resolveEvidenceDeletionException(
                  entityId,
                  { resolutionNote: "resolve after socket recovery" },
                  PLATFORM_IDENTITY,
                  cmdRequestId,
                );

      const selectsBefore = fixture.getGovernanceSelectCount();
      await expect(runCommand()).rejects.toBe(thrown);
      expect(fixture.getGovernanceSelectCount()).toBe(selectsBefore);
      expect(
        fixture.stored.filter((row) => row.requestId === cmdRequestId),
      ).toHaveLength(0);

      expect(() => controller.listEvidenceLegalHolds()).not.toThrow();
      expect(() => controller.listEvidenceDeletionExceptions()).not.toThrow();
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(isTerminal);
      expect(
        service.getEvidenceSubjectGovernance(
          "report_artifact",
          "artifact-unrelated-001",
        ).deletionSuppressed,
      ).toBe(false);

      await expect(runCommand()).resolves.toBeDefined();
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(!isTerminal);
      await expect(runCommand()).rejects.toMatchObject({
        status: 409,
        code: duplicateCode,
      });

      const restarted = new AuditNotificationService(fixture.repository);
      await restarted.onModuleInit();
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId),
      ).toEqual(
        restarted.getEvidenceSubjectGovernance("audit_log", subjectId),
      );
    });
  };

  const runPreConnectRecordEntryCase = (
    label: string,
    makeError: () => Error,
    entity: "hold" | "exception",
    entrypoint: "recordAuditLogAsync" | "recordAuditLog",
  ) => {
    it(`keeps governance recoverable on ${label} for ${entity} via ${entrypoint} after init ECONNRESET`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = "2026-12-29T13:05:00.000Z";
      const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
      const { expectedResourceType, eventInput } =
        await seedGovernanceEventInput(entity, subjectId, t0);

      let rejectOnce = true;
      const thrown = makeError();
      const insertRejected = createDeferred<void>();

      const fixture = createPoolBackedFixture({
        includeLoadRecent: true,
        onGovernanceSelect: (attempt) => {
          if (attempt === 1) {
            return Promise.reject(
              makeCodedError("read ECONNRESET", "ECONNRESET"),
            );
          }
          return undefined;
        },
        onInsert: async (args) => {
          if (args[6] === expectedResourceType && rejectOnce) {
            rejectOnce = false;
            insertRejected.resolve();
            throw thrown;
          }
        },
      });

      const service = new AuditNotificationService(fixture.repository);
      await service.onModuleInit();
      const controller = new AuditController(service);

      if (entrypoint === "recordAuditLogAsync") {
        await expect(service.recordAuditLogAsync(eventInput)).rejects.toBe(
          thrown,
        );
      } else {
        service.recordAuditLog(eventInput);
        await insertRejected.promise;
        await flushMicrotasks();
      }

      expect(await service.recoverEvidenceGovernance()).toBe(true);
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(false);
      expect(
        fixture.stored.filter(
          (row) => row.resourceType === expectedResourceType,
        ),
      ).toHaveLength(0);

      await service.recordAuditLogAsync(eventInput);
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(true);
      if (entity === "hold") {
        expect(controller.listEvidenceLegalHolds().data.items).toHaveLength(1);
      } else {
        expect(
          controller.listEvidenceDeletionExceptions().data.items,
        ).toHaveLength(1);
      }
      expect(
        fixture.stored.filter(
          (row) => row.resourceType === expectedResourceType,
        ),
      ).toHaveLength(1);
    });
  };

  for (const { label, makeError } of fullMatrixPreConnectCases) {
    for (const initState of [
      "init_normal",
      "init_ECONNRESET_then_recover",
    ] as const) {
      for (const commandKind of [
        "place",
        "register",
        "release",
        "resolve",
      ] as const) {
        runPreConnectFormalCase(label, makeError, commandKind, initState);
      }
    }
    for (const entity of ["hold", "exception"] as const) {
      for (const entrypoint of [
        "recordAuditLogAsync",
        "recordAuditLog",
      ] as const) {
        runPreConnectRecordEntryCase(label, makeError, entity, entrypoint);
      }
    }
  }

  for (const { label, makeError } of subsetPreConnectCases) {
    for (const commandKind of ["place", "release"] as const) {
      runPreConnectFormalCase(
        label,
        makeError,
        commandKind,
        "init_ECONNRESET_then_recover",
      );
    }
    for (const entrypoint of [
      "recordAuditLogAsync",
      "recordAuditLog",
    ] as const) {
      runPreConnectRecordEntryCase(label, makeError, "hold", entrypoint);
    }
  }

  // Exercise all three append paths with a row that becomes visible only
  // after the first recovery read. None of these errors rules out a commit.
  const uncertainCheckoutCases = [
    {
      label: "pool_timeout_other_reason",
      makeError: () =>
        makeCheckoutError(503, "SERVICE_DEGRADED", { reason: "OTHER" }),
    },
    {
      label: "pool_timeout_missing_details",
      makeError: () => makeCheckoutError(503, "SERVICE_DEGRADED"),
    },
    {
      label: "pool_timeout_other_code",
      makeError: () => makeCheckoutError(503, "OTHER", poolTimeoutDetails),
    },
    {
      label: "pool_timeout_other_status",
      makeError: () =>
        makeCheckoutError(504, "SERVICE_DEGRADED", poolTimeoutDetails),
    },
    {
      label: "pool_timeout_non_api_error",
      makeError: () =>
        Object.assign(new Error("checkout failed"), {
          code: "SERVICE_DEGRADED",
          getStatus: () => 503,
          getResponse: () => ({ error: { details: poolTimeoutDetails } }),
        }),
    },
    {
      label: "lost_commit_reply",
      makeError: () => makeCodedError("lost COMMIT reply", "ECONNRESET"),
    },
  ];

  const adversarialPreConnectCases: ReadonlyArray<{
    label: string;
    makeError: () => Error;
  }> = [
    ...uncertainCheckoutCases,
    {
      label: "message_only_connect_ENOENT",
      makeError: () =>
        new Error("connect ENOENT /cloudsql/drts/.s.PGSQL.5432"),
    },
    {
      label: "synthetic_ENOENT_missing_stage",
      makeError: () =>
        makeCodedError("connect ENOENT /cloudsql/drts/.s.PGSQL.5432", "ENOENT"),
    },
    {
      label: "connect_ENOENT_missing_errno",
      makeError: () =>
        Object.assign(new Error("connect ENOENT /tmp/.s.PGSQL.5432"), {
          code: "ENOENT",
          syscall: "connect",
          address: "/tmp/.s.PGSQL.5432",
        }),
    },
    {
      label: "connect_ENOENT_non_negative_errno",
      makeError: () =>
        Object.assign(new Error("connect ENOENT /tmp/.s.PGSQL.5432"), {
          code: "ENOENT",
          errno: 2,
          syscall: "connect",
          address: "/tmp/.s.PGSQL.5432",
        }),
    },
    {
      label: "connect_ENOENT_missing_address",
      makeError: () =>
        Object.assign(new Error("connect ENOENT"), {
          code: "ENOENT",
          errno: -2,
          syscall: "connect",
        }),
    },
    {
      label: "fs_open_ENOENT_wrong_syscall",
      makeError: () =>
        Object.assign(new Error("ENOENT: no such file"), {
          code: "ENOENT",
          errno: -2,
          syscall: "open",
          path: "/tmp/file",
          address: "/tmp/file",
        }),
    },
    {
      label: "synthetic_ECONNREFUSED_missing_stage",
      makeError: () => makeCodedError("connect ECONNREFUSED", "ECONNREFUSED"),
    },
    {
      label: "read_ETIMEDOUT_post_connect",
      makeError: () =>
        Object.assign(new Error("read ETIMEDOUT"), {
          code: "ETIMEDOUT",
          errno: -110,
          syscall: "read",
          address: "10.0.0.5",
          port: 5432,
        }),
    },
    {
      label: "connect_ECONNRESET_uncertain",
      makeError: () =>
        Object.assign(new Error("connect ECONNRESET"), {
          code: "ECONNRESET",
          errno: -104,
          syscall: "connect",
          address: "127.0.0.1",
          port: 5432,
        }),
    },
    {
      label: "synthetic_ENOTFOUND_missing_stage",
      makeError: () =>
        makeCodedError("getaddrinfo ENOTFOUND db.internal", "ENOTFOUND"),
    },
    {
      label: "empty_AggregateError",
      makeError: () => new AggregateError([], ""),
    },
    {
      label: "mixed_AggregateError_with_ECONNRESET",
      makeError: () =>
        new AggregateError(
          [
            makeNodeConnectError({
              code: "ENOENT",
              errno: -2,
              address: "/tmp/.s.PGSQL.5432",
            }),
            Object.assign(new Error("read ECONNRESET"), {
              code: "ECONNRESET",
              errno: -104,
              syscall: "read",
            }),
          ],
          "",
        ),
    },
    {
      label: "database_error_spoofing_connect_ENOENT",
      makeError: () =>
        Object.assign(
          new DatabaseError("connect ENOENT /tmp/.s.PGSQL.5432", 0, "error"),
          {
            code: "ENOENT",
            errno: -2,
            syscall: "connect",
            address: "/tmp/.s.PGSQL.5432",
          },
        ),
    },
  ];

  for (const { label, makeError } of adversarialPreConnectCases) {
    it(`stays fail-closed 503 on adversarial pre-connect error ${label} until delayed commit lands`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = "2026-12-29T13:10:00.000Z";
      vi.setSystemTime(new Date(t0));
      const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
      let failOnce = true;
      let deferredCommit: (() => void) | null = null;
      const thrown = makeError();

      const fixture = createPoolBackedFixture({
        includeLoadRecent: true,
        onInsertDelayedCommit: async (args, commitRow) => {
          if (args[6] === "evidence_legal_hold" && failOnce) {
            failOnce = false;
            deferredCommit = commitRow;
            throw thrown;
          }
        },
      });

      const service = new AuditNotificationService(fixture.repository);
      await service.onModuleInit();
      const controller = new AuditController(service);
      const selectsBefore = fixture.getGovernanceSelectCount();

      const sendCreate = () =>
        controller.placeEvidenceLegalHold(
          makeHoldCommand(subjectId, `CASE-R10-ADV-${label}`),
          PLATFORM_IDENTITY,
          `req-r10-adv-${label}`,
        );

      await expect(sendCreate()).rejects.toBe(thrown);
      expect(fixture.getGovernanceSelectCount()).toBe(selectsBefore + 1);
      expect(() =>
        service.getEvidenceSubjectGovernance("audit_log", subjectId),
      ).toThrowError(
        expect.objectContaining({
          status: 503,
          code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
        }),
      );
      vi.setSystemTime(new Date("2026-12-29T13:10:02.000Z"));
      expect(await service.recoverEvidenceGovernance()).toBe(false);

      deferredCommit!();
      vi.setSystemTime(new Date("2026-12-29T13:10:10.000Z"));
      expect(await service.recoverEvidenceGovernance()).toBe(true);
      expect(
        service.getEvidenceSubjectGovernance("audit_log", subjectId)
          .deletionSuppressed,
      ).toBe(true);
      await expect(sendCreate()).rejects.toMatchObject({
        status: 409,
        code: "EVIDENCE_LEGAL_HOLD_ALREADY_ACTIVE",
      });
    });
  }

  for (const { label, makeError } of [
    ...uncertainCheckoutCases,
    {
      label: "synthetic_ENOENT_missing_stage",
      makeError: () =>
        makeCodedError("connect ENOENT /cloudsql/drts/.s.PGSQL.5432", "ENOENT"),
    },
    {
      label: "message_only_connect_ENOENT",
      makeError: () =>
        new Error("connect ENOENT /cloudsql/drts/.s.PGSQL.5432"),
    },
  ]) {
    for (const entrypoint of [
      "recordAuditLogAsync",
      "recordAuditLog",
    ] as const) {
      it(`stays fail-closed 503 on ${label} via ${entrypoint} until delayed commit lands`, async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const t0 = "2026-12-29T13:15:00.000Z";
        const subjectId = "b3a6b8d2-5298-40de-aad7-d03690709a3f";
        const { expectedResourceType, eventInput } =
          await seedGovernanceEventInput("hold", subjectId, t0);

        let failOnce = true;
        let deferredCommit: (() => void) | null = null;
        const insertFailed = createDeferred<void>();
        const thrown = makeError();

        const fixture = createPoolBackedFixture({
          includeLoadRecent: true,
          onInsertDelayedCommit: async (args, commitRow) => {
            if (args[6] === expectedResourceType && failOnce) {
              failOnce = false;
              deferredCommit = commitRow;
              insertFailed.resolve();
              throw thrown;
            }
          },
        });

        const service = new AuditNotificationService(fixture.repository);
        await service.onModuleInit();

        if (entrypoint === "recordAuditLogAsync") {
          await expect(service.recordAuditLogAsync(eventInput)).rejects.toBe(
            thrown,
          );
        } else {
          service.recordAuditLog(eventInput);
          await insertFailed.promise;
          await flushMicrotasks();
        }

        expect(() =>
          service.getEvidenceSubjectGovernance("audit_log", subjectId),
        ).toThrowError(
          expect.objectContaining({
            status: 503,
            code: "EVIDENCE_GOVERNANCE_UNAVAILABLE",
          }),
        );
        expect(await service.recoverEvidenceGovernance()).toBe(false);

        deferredCommit!();
        vi.setSystemTime(new Date("2026-12-29T13:15:05.000Z"));
        expect(await service.recoverEvidenceGovernance()).toBe(true);
        expect(
          service.getEvidenceSubjectGovernance("audit_log", subjectId)
            .deletionSuppressed,
        ).toBe(true);
      });
    }
  }

  for (const mode of ["in_memory", "repository_enabled"] as const) {
    it(`preserves repeated non-governance audit entries with deterministic requestId (${mode})`, async () => {
      const fixture =
        mode === "repository_enabled"
          ? createPoolBackedFixture({ includeLoadRecent: true })
          : null;
      const service = fixture
        ? new AuditNotificationService(fixture.repository)
        : new AuditNotificationService();
      if (fixture) {
        await service.onModuleInit();
      }

      const syncInput = {
        actorId: null,
        actorType: "system" as const,
        tenantId: "tenant-1",
        moduleName: "tenant-governance-seed",
        actionName: "tenant.governance_seed.completed",
        resourceType: "tenant_governance_seed",
        resourceId: "tenant-1",
        newValuesSummary: { status: "completed" },
        requestId: "seed:tenant-governance:midmarket:tenant-1:audit:completed",
      };
      const asyncInput = {
        ...syncInput,
        actionName: "tenant.governance_seed.quota_policy",
        resourceType: "tenant_governance_seed_quota_policy",
        requestId:
          "seed:tenant-governance:midmarket:tenant-1:audit:quota-policy",
      };

      const firstSync = service.recordAuditLog(syncInput);
      const secondSync = service.recordAuditLog(syncInput);
      expect(secondSync.auditId).toBe(firstSync.auditId);

      const firstAsync = await service.recordAuditLogAsync(asyncInput);
      const secondAsync = await service.recordAuditLogAsync(asyncInput);
      expect(secondAsync.auditId).toBe(firstAsync.auditId);

      const allLogs = service.listAuditLogs(null);
      expect(
        allLogs.filter((entry) => entry.requestId === syncInput.requestId),
      ).toHaveLength(2);
      expect(
        allLogs.filter((entry) => entry.requestId === asyncInput.requestId),
      ).toHaveLength(2);
    });
  }

  for (const entrypoint of [
    "recordAuditLog",
    "recordAuditLogAsync",
  ] as const) {
    it(`continues deduplicating repeated evidence-governance entries by auditId (${entrypoint})`, async () => {
      const subjectId = "f4b8c2a1-7e3d-4c9b-8a5e-2d1f6c9b0a12";
      const { eventInput } = await seedGovernanceEventInput(
        "hold",
        subjectId,
        "2026-12-29T14:00:00.000Z",
      );
      const service = new AuditNotificationService();

      const first =
        entrypoint === "recordAuditLogAsync"
          ? await service.recordAuditLogAsync(eventInput)
          : service.recordAuditLog(eventInput);
      const second =
        entrypoint === "recordAuditLogAsync"
          ? await service.recordAuditLogAsync(eventInput)
          : service.recordAuditLog(eventInput);
      expect(second.auditId).toBe(first.auditId);

      const matching = service
        .listAuditLogs(null)
        .filter((entry) => entry.auditId === first.auditId);
      expect(matching).toHaveLength(1);
    });
  }
});
