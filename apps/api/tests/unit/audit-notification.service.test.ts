import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditLogRecord } from "@drts/contracts";
import type { Pool } from "pg";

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

  function createPoolBackedFixture(options?: {
    initialTrail?: AuditLogRecord[];
    includeLoadRecent?: boolean;
    onGovernanceSelect?: (attempt: number) => Promise<{ rows: unknown[] }> | undefined;
    onInsert?: (args: unknown[]) => Promise<void> | undefined;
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
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("WHERE audit_id = $1")) {
        const lookupId = String(args[0]).toLowerCase();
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
      if (options?.includeLoadRecent && sql.includes("ORDER BY created_at DESC")) {
        const limit = Number(args[0] ?? 200);
        return {
          rows: [...stored]
            .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
            .slice(0, limit)
            .map(toRow),
        };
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
              return Promise.reject(new Error("append rejected"));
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
            "append rejected",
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
});
