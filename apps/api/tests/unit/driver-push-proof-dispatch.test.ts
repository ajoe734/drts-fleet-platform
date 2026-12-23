import "reflect-metadata";
import { Logger, Module, type INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type {
  DispatchAssignmentRecord,
  DispatchJobRecord,
  DispatchTraceLogRecord,
  DriverTaskRecord,
  OwnedOrderRecord,
} from "@drts/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DatabaseModule } from "../../src/common/db";
import { AuditNotificationModule } from "../../src/modules/audit-notification/audit-notification.module";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../src/modules/callcenter/callcenter.service";
import { DriverProfileModule } from "../../src/modules/driver-profile/driver-profile.module";
import {
  DRIVER_PUSH_FCM_ENABLED_ENV,
  DRIVER_PUSH_FCM_PROJECT_ID_ENV,
} from "../../src/modules/driver-profile/driver-push.provider";
import { DriverPushService } from "../../src/modules/driver-profile/driver-push.service";
import { DriverProofPushDispatcher } from "../../src/modules/owned-mobility/driver-proof-push.dispatcher";
import { DriverSettingsService } from "../../src/modules/driver-settings/driver-settings.service";
import { ForwarderService } from "../../src/modules/forwarder/forwarder.service";
import { OwnedMobilityTaskEventsService } from "../../src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityModule } from "../../src/modules/owned-mobility/owned-mobility.module";
import { OwnedMobilityRepository } from "../../src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";
import { ServiceAreaService } from "../../src/modules/service-area/service-area.service";
import { ShiftAttendanceService } from "../../src/modules/shift-attendance/shift-attendance.service";

const DRIVER_ID = "driver-proof-push-001";
const OTHER_DRIVER_ID = "driver-proof-push-002";
const VEHICLE_ID = "veh-proof-push-001";
const ORDER_ID = "order-proof-push-001";
const JOB_ID = "job-proof-push-001";
const ASSIGNMENT_ID = "assign-proof-push-001";
const TASK_ID = "task-proof-push-001";
const PRIVATE_TEXT = [
  "Private Proof Passenger",
  "0988777666",
  "Private Proof Pickup 123",
  "Private Proof Dropoff 456",
  "Private Proof Note",
];

type Tables = {
  orders: Map<string, OwnedOrderRecord>;
  dispatchJobs: Map<string, DispatchJobRecord>;
  assignments: Map<string, DispatchAssignmentRecord>;
  tasks: Map<string, DriverTaskRecord>;
  traceLogs: Map<string, DispatchTraceLogRecord>;
};

const emptyTables = (): Tables => ({
  orders: new Map(),
  dispatchJobs: new Map(),
  assignments: new Map(),
  tasks: new Map(),
  traceLogs: new Map(),
});

const cloneTables = (t: Tables): Tables => ({
  orders: new Map(
    [...t.orders.entries()].map(([k, v]) => [k, structuredClone(v)]),
  ),
  dispatchJobs: new Map(
    [...t.dispatchJobs.entries()].map(([k, v]) => [k, structuredClone(v)]),
  ),
  assignments: new Map(
    [...t.assignments.entries()].map(([k, v]) => [k, structuredClone(v)]),
  ),
  tasks: new Map(
    [...t.tasks.entries()].map(([k, v]) => [k, structuredClone(v)]),
  ),
  traceLogs: new Map(
    [...t.traceLogs.entries()].map(([k, v]) => [k, structuredClone(v)]),
  ),
});

class FakeDatabase {
  committed: Tables = emptyTables();
  log: string[] = [];
  failCommits = 0;
  failTaskWrite = false;
  failTaskRead = false;
  onCommitted: (() => void) | null = null;

  seed(
    patch?: {
      order?: Partial<OwnedOrderRecord>;
      task?: Partial<DriverTaskRecord>;
      assignment?: Partial<DispatchAssignmentRecord>;
    },
  ) {
    const now = new Date().toISOString();
    const startedAt = new Date(Date.now() - 30 * 60_000).toISOString();
    const acceptedAt = new Date(Date.now() - 35 * 60_000).toISOString();
    const order = {
      orderId: ORDER_ID,
      orderNo: "ORD-PROOF-001",
      orderSource: "owned_app",
      serviceBucket: "standard_taxi",
      dispatchSemantics: "owned_direct",
      status: "on_trip",
      passenger: {
        name: PRIVATE_TEXT[0],
        phone: PRIVATE_TEXT[1],
      },
      pickup: {
        address: PRIVATE_TEXT[2],
        lat: 25.033,
        lng: 121.565,
      },
      dropoff: {
        address: PRIVATE_TEXT[3],
        lat: 25.047,
        lng: 121.517,
      },
      notes: PRIVATE_TEXT[4],
      fixedPrice: false,
      quotedFare: { amountMinor: 25000, currency: "TWD" },
      proofRequirements: {
        minPhotoCount: 1,
        signoffRequired: false,
        expenseProofRequired: false,
      },
      approvalState: "not_required",
      approvalRequestIds: [],
      complianceFlags: [],
      complianceGates: [],
      quotedFareSource: "pricing_rule",
      quotedFareRuleVersion: null,
      bookedBy: null,
      onsiteContact: null,
      etaSnapshot: null,
      manualFareOverride: null,
      exceptionHold: null,
      mapFallbackReview: null,
      noSupplyEscalation: null,
      dispatchTimeout: null,
      createdAt: acceptedAt,
      updatedAt: now,
      ...patch?.order,
    } as unknown as OwnedOrderRecord;

    const dispatchJob = {
      dispatchJobId: JOB_ID,
      orderId: ORDER_ID,
      status: "assigned",
      createdAt: acceptedAt,
      updatedAt: now,
    } as unknown as DispatchJobRecord;

    const assignment = {
      assignmentId: ASSIGNMENT_ID,
      dispatchJobId: JOB_ID,
      orderId: ORDER_ID,
      taskId: TASK_ID,
      driverId: DRIVER_ID,
      vehicleId: VEHICLE_ID,
      assignmentType: "owned",
      status: "accepted",
      acceptedAt,
      createdAt: acceptedAt,
      updatedAt: now,
      ...patch?.assignment,
    } as unknown as DispatchAssignmentRecord;

    const task = {
      taskId: TASK_ID,
      orderId: ORDER_ID,
      dispatchJobId: JOB_ID,
      assignmentId: ASSIGNMENT_ID,
      driverId: DRIVER_ID,
      vehicleId: VEHICLE_ID,
      status: "on_trip",
      acceptedAt,
      startedAt,
      completedAt: null,
      actualDistanceKm: null,
      actualDurationSec: null,
      proof: null,
      sourcePlatform: null,
      ...patch?.task,
    } as unknown as DriverTaskRecord;

    this.committed = emptyTables();
    this.committed.orders.set(ORDER_ID, order);
    this.committed.dispatchJobs.set(JOB_ID, dispatchJob);
    this.committed.assignments.set(ASSIGNMENT_ID, assignment);
    this.committed.tasks.set(TASK_ID, task);
  }

  run(tables: Tables, sql: string, values: readonly any[]) {
    if (sql.includes("SET LOCAL ")) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("INSERT INTO ops.phase1_owned_orders")) {
      const record = JSON.parse(String(values[14])) as OwnedOrderRecord;
      tables.orders.set(String(values[0]), record);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO ops.phase1_dispatch_assignments")) {
      const record = JSON.parse(String(values[7])) as DispatchAssignmentRecord;
      tables.assignments.set(String(values[0]), record);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO ops.phase1_driver_tasks")) {
      if (this.failTaskWrite) {
        throw new Error("driver task write failed");
      }
      const record = JSON.parse(String(values[7])) as DriverTaskRecord;
      tables.tasks.set(String(values[0]), record);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO ops.phase1_dispatch_trace_logs")) {
      const record = JSON.parse(String(values[4])) as DispatchTraceLogRecord;
      tables.traceLogs.set(String(values[0]), record);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("SELECT EXISTS") && sql.includes("ops.phase1_dispatch_trace_logs")) {
      const [orderId, eventType, taskId, requestId] = values.map(String);
      const matched = [...tables.traceLogs.values()].some(
        (log) =>
          log.orderId === orderId &&
          log.eventType === eventType &&
          log.details?.taskId === taskId &&
          log.details?.requestId === requestId,
      );
      return { rows: [{ matched }], rowCount: 1 };
    }
    if (
      sql.includes("FROM ops.phase1_dispatch_assignments") &&
      sql.includes("SELECT assignment_id FROM ops.phase1_driver_tasks")
    ) {
      const task = tables.tasks.get(String(values[0]));
      const assignment = task ? tables.assignments.get(task.assignmentId) : null;
      return {
        rows: assignment ? [{ record: structuredClone(assignment) }] : [],
        rowCount: assignment ? 1 : 0,
      };
    }
    if (sql.includes("FROM ops.phase1_driver_tasks")) {
      if (!sql.includes("FOR UPDATE") && this.failTaskRead) {
        throw new Error("task read failed with sensitive-token-abc");
      }
      const task = tables.tasks.get(String(values[0]));
      return {
        rows: task ? [{ record: structuredClone(task) }] : [],
        rowCount: task ? 1 : 0,
      };
    }
    if (sql.includes("FROM ops.phase1_dispatch_jobs")) {
      const job = tables.dispatchJobs.get(String(values[0]));
      return {
        rows: job ? [{ record: structuredClone(job) }] : [],
        rowCount: job ? 1 : 0,
      };
    }
    if (sql.includes("FROM ops.phase1_owned_orders")) {
      const order = tables.orders.get(String(values[0]));
      return {
        rows: order
          ? [{ record: structuredClone(order), aggregate_version: 1 }]
          : [],
        rowCount: order ? 1 : 0,
      };
    }
    if (sql.includes("FROM ops.phase1_driver_profiles")) {
      const now = new Date().toISOString();
      const ids = values.length ? [String(values[0])] : [DRIVER_ID];
      return {
        rows: ids.map((driverId) => ({
          record: {
            driverId,
            name: driverId,
            deviceBindings: [
              {
                bindingId: `binding-${driverId}`,
                deviceId: `device-${driverId}`,
                deviceLabel: "phone",
                status: "active",
                issuedAt: now,
                refreshedAt: now,
                revokedAt: null,
              },
            ],
            updatedAt: now,
          },
        })),
        rowCount: ids.length,
      };
    }
    if (sql.includes("FROM iam.driver_push_device_targets")) {
      const driverId = String(values[0]);
      return {
        rows: [
          {
            driver_id: driverId,
            binding_id: `binding-${driverId}`,
            device_id: `device-${driverId}`,
            token: `token-${driverId}`,
            status: "active",
            platform: "android",
            binding_status: "active",
            binding_revoked_at: null,
          },
        ],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  }
}

const fake = vi.hoisted(() => ({ current: null as unknown }));
const db = () => fake.current as FakeDatabase;

vi.mock("pg", () => {
  class Pool {
    async query(sql: string, values: readonly unknown[] = []) {
      return db().run(db().committed, sql, values);
    }
    async connect() {
      let pending = emptyTables();
      let wroteProofPending = false;
      return {
        query: async (sql: string, values: readonly unknown[] = []) => {
          if (sql === "BEGIN") {
            pending = cloneTables(db().committed);
            wroteProofPending = false;
            return { rows: [], rowCount: 0 };
          }
          if (sql === "ROLLBACK") {
            db().log.push("ROLLBACK");
            return { rows: [], rowCount: 0 };
          }
          if (sql === "COMMIT") {
            if (db().failCommits > 0) {
              db().failCommits -= 1;
              throw new Error("commit rejected");
            }
            db().committed = pending;
            db().log.push(
              wroteProofPending ? "COMMIT:proof_pending" : "COMMIT",
            );
            if (
              db().onCommitted &&
              db().committed.tasks.get(TASK_ID)?.status === "proof_pending"
            ) {
              const hook = db().onCommitted!;
              db().onCommitted = null;
              hook();
            }
            return { rows: [], rowCount: 0 };
          }
          if (
            sql.includes("INSERT INTO ops.phase1_driver_tasks") &&
            String(values[4]) === "proof_pending"
          ) {
            wroteProofPending = true;
          }
          return db().run(pending, sql, values);
        },
        release: () => undefined,
      };
    }
    on() {}
    async end() {}
  }
  return { Pool, default: { Pool } };
});

const taskEventsMock = {
  publishTaskUpdated: vi.fn(async () => undefined),
  publishDispatchJobUpdated: vi.fn(async () => undefined),
};

@Module({
  imports: [DatabaseModule, AuditNotificationModule, DriverProfileModule],
  providers: [
    OwnedMobilityRepository,
    DriverProofPushDispatcher,
    OwnedMobilityService,
    { provide: RegulatoryRegistryService, useValue: {} },
    {
      provide: CallcenterService,
      useValue: {
        registerRecordingAttachmentListener: vi.fn(),
        registerRecordingStateChangeListener: vi.fn(),
      },
    },
    { provide: OwnedMobilityTaskEventsService, useValue: taskEventsMock },
    { provide: ServiceAreaService, useValue: new ServiceAreaService() },
    { provide: DriverSettingsService, useValue: {} },
    { provide: ShiftAttendanceService, useValue: {} },
    {
      provide: ForwarderService,
      useValue: { registerOwnedTripReader: vi.fn() },
    },
  ],
})
class OwnedMobilityProofTestModule {}

const completeCommand = (overrides: Record<string, unknown> = {}) =>
  ({
    completedAt: new Date().toISOString(),
    actualDistanceKm: 12.4,
    actualDurationSec: 1800,
    proof: {
      photos: [],
      signatureId: null,
      expenseItems: [],
    },
    ...overrides,
  }) as any;

describe("DRIVER-PUSH-NOTIFICATION-CODE-20261209-DEV-12 proof_required push", () => {
  const apps: INestApplicationContext[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  let fcmPosts: Array<{ url: string; body: any }>;
  let fcmResponse: (body: any) => Response | Promise<Response>;

  async function boot() {
    const app = await NestFactory.createApplicationContext(
      OwnedMobilityProofTestModule,
      { logger: false, abortOnError: false },
    );
    apps.push(app);
    const push = app.get(DriverPushService);
    const audit = app.get(AuditNotificationService);
    db().log = [];
    return {
      service: app.get(OwnedMobilityService),
      repository: app.get(OwnedMobilityRepository),
      dispatcher: app.get(DriverProofPushDispatcher),
      push,
      audit,
      send: vi.spyOn(push, "sendUrgentInstruction"),
    };
  }
  type Harness = Awaited<ReturnType<typeof boot>>;

  async function settle(h: Harness) {
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const settled = await Promise.allSettled(
      h.send.mock.results.map((item) => item.value),
    );
    await new Promise((resolve) => setImmediate(resolve));
    return settled.map((item) =>
      item.status === "fulfilled" ? (item.value as any) : item.reason,
    );
  }

  beforeEach(() => {
    fake.current = new FakeDatabase();
    db().seed();
    fcmPosts = [];
    fcmResponse = () =>
      Response.json({ name: "projects/drts-driver-test/messages/msg-proof-1" });
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
    taskEventsMock.publishTaskUpdated.mockClear();
    taskEventsMock.publishDispatchJobUpdated.mockClear();
    vi.stubEnv("DATABASE_URL", "postgresql://fake.invalid/unit");
    vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
    vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, "drts-driver-test");
    vi.spyOn(
      OwnedMobilityService.prototype,
      "onApplicationBootstrap",
    ).mockResolvedValue(undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        if (String(input).startsWith("http://metadata.google.internal/")) {
          return Response.json(
            {
              access_token: "synthetic-access-token",
              token_type: "Bearer",
              expires_in: 3600,
            },
            { headers: { "metadata-flavor": "Google" } },
          );
        }
        const body = JSON.parse(String(init?.body));
        db().log.push("FCM");
        fcmPosts.push({ url: String(input), body });
        return fcmResponse(body);
      }),
    );
  });

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
    process.off("unhandledRejection", onUnhandled);
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("wires DriverProfileModule and DriverProofPushDispatcher into OwnedMobilityModule while preserving positional construction", () => {
    expect(Reflect.getMetadata("imports", OwnedMobilityModule)).toContain(
      DriverProfileModule,
    );
    expect(Reflect.getMetadata("providers", OwnedMobilityModule)).toContain(
      DriverProofPushDispatcher,
    );

    const legacyService = new OwnedMobilityService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    expect(legacyService).toBeInstanceOf(OwnedMobilityService);
  });

  it.each<[string, Partial<OwnedOrderRecord["proofRequirements"]>, number, string]>([
    ["missing photo", { minPhotoCount: 1, signoffRequired: false, expenseProofRequired: false }, 409, "MIN_PHOTO_COUNT_NOT_MET"],
    ["missing signature", { minPhotoCount: 0, signoffRequired: true, expenseProofRequired: false }, 400, "PROOF_REQUIRED"],
    ["missing expense proof", { minPhotoCount: 0, signoffRequired: false, expenseProofRequired: true }, 409, "EXPENSE_PROOF_REQUIRED"],
  ])(
    "pushes proof_required once after COMMIT for first on_trip -> proof_pending (%s)",
    async (_label, proofRequirements, expectedStatus, expectedCode) => {
      const now = Date.now();
      vi.useFakeTimers({ toFake: ["Date"], now });
      const startedAt = new Date(now - 30 * 60_000).toISOString();
      db().seed({
        order: { proofRequirements: proofRequirements as OwnedOrderRecord["proofRequirements"] },
        task: { startedAt },
      });

      const h = await boot();
      await expect(
        h.service.completeDriverTask(TASK_ID, completeCommand(), "req-proof-first"),
      ).rejects.toMatchObject({ status: expectedStatus, code: expectedCode });

      const [delivery] = await settle(h);
      expect(db().committed.tasks.get(TASK_ID)?.status).toBe("proof_pending");
      expect(db().log.filter((entry) => entry !== "COMMIT")).toEqual([
        "COMMIT:proof_pending",
        "FCM",
      ]);
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(h.send.mock.calls[0]![0]).toMatchObject({
        driverId: DRIVER_ID,
        requestId: "req-proof-first",
      });
      expect(delivery).toMatchObject({ status: "accepted" });

      const { message } = fcmPosts[0]!.body;
      expect(message.notification).toEqual({
        title: "重要營運指示",
        body: "您有待處理的營運指示，請開啟司機 App 確認",
      });
      expect(message.data).toEqual({
        event_id: expect.stringMatching(/^evt:[0-9a-f]{32}$/),
        resource_type: "driver_task",
        resource_id: TASK_ID,
        instruction_id: `inst:task:${TASK_ID}:proof_required`,
        event: "driver.ops_instruction.proof_required.v1",
        kind: "proof_required",
        severity: "warning",
        effective_at: startedAt,
        expires_at: new Date(now + 300_000).toISOString(),
        task_id: TASK_ID,
        order_id: ORDER_ID,
      });
      for (const secret of PRIVATE_TEXT) {
        expect(JSON.stringify(fcmPosts)).not.toContain(secret);
      }
      expect(unhandled).toEqual([]);
    },
  );

  it("clamps a startedAt slightly ahead of the clock (<= 1s) and rejects far-future startedAt (> 1s)", async () => {
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now });

    // Within 1_000 ms lead -> clamped to now and accepted.
    db().seed({
      task: { startedAt: new Date(now + 200).toISOString() },
    });
    const h1 = await boot();
    await expect(
      h1.service.completeDriverTask(TASK_ID, completeCommand(), "req-lead-ok"),
    ).rejects.toMatchObject({ status: 409, code: "MIN_PHOTO_COUNT_NOT_MET" });
    const [d1] = await settle(h1);
    expect(d1).toMatchObject({ status: "accepted" });
    expect(fcmPosts[0]!.body.message.data.effective_at).toBe(
      new Date(now).toISOString(),
    );

    // Beyond 1_000 ms lead -> left as-is and refused by DriverPushService.
    fcmPosts = [];
    db().seed({
      task: { startedAt: new Date(now + 60_000).toISOString() },
    });
    const h2 = await boot();
    await expect(
      h2.service.completeDriverTask(TASK_ID, completeCommand(), "req-lead-far"),
    ).rejects.toMatchObject({ status: 409, code: "MIN_PHOTO_COUNT_NOT_MET" });
    const [d2] = await settle(h2);
    expect(d2).toMatchObject({
      status: "rejected",
      reason: "instruction_not_yet_effective",
    });
    expect(fcmPosts).toHaveLength(0);
  });

  it("does not re-send when an already proof_pending task is re-submitted with insufficient proof", async () => {
    const h = await boot();
    await expect(
      h.service.completeDriverTask(TASK_ID, completeCommand(), "req-proof-1"),
    ).rejects.toMatchObject({ status: 409, code: "MIN_PHOTO_COUNT_NOT_MET" });
    await settle(h);
    expect(fcmPosts).toHaveLength(1);

    await expect(
      h.service.completeDriverTask(TASK_ID, completeCommand(), "req-proof-2"),
    ).rejects.toMatchObject({ status: 409, code: "MIN_PHOTO_COUNT_NOT_MET" });
    await settle(h);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(fcmPosts).toHaveLength(1);
  });

  it("does not re-send on same requestId replay", async () => {
    const h = await boot();
    await expect(
      h.service.completeDriverTask(TASK_ID, completeCommand(), "req-replay-1"),
    ).rejects.toMatchObject({ status: 409, code: "MIN_PHOTO_COUNT_NOT_MET" });
    await settle(h);
    expect(fcmPosts).toHaveLength(1);

    const replayed = await h.service.completeDriverTask(
      TASK_ID,
      completeCommand(),
      "req-replay-1",
    );
    expect(replayed.status).toBe("proof_pending");
    await settle(h);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(fcmPosts).toHaveLength(1);
  });

  it("does not push when the transaction rolls back, then pushes once when the retry commits", async () => {
    db().failCommits = 1;
    const h = await boot();
    await expect(
      h.service.completeDriverTask(TASK_ID, completeCommand(), "req-rb-1"),
    ).rejects.toThrow("commit rejected");
    await settle(h);
    expect(db().log).toEqual(["ROLLBACK"]);
    expect(db().committed.tasks.get(TASK_ID)?.status).toBe("on_trip");
    expect(h.send).not.toHaveBeenCalled();
    expect(fcmPosts).toHaveLength(0);

    await expect(
      h.service.completeDriverTask(TASK_ID, completeCommand(), "req-rb-2"),
    ).rejects.toMatchObject({ status: 409, code: "MIN_PHOTO_COUNT_NOT_MET" });
    await settle(h);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(fcmPosts).toHaveLength(1);
  });

  it.each<[string, () => void]>([
    [
      "completed",
      () => {
        const task = db().committed.tasks.get(TASK_ID)!;
        db().committed.tasks.set(TASK_ID, { ...task, status: "completed" });
      },
    ],
    [
      "cancelled",
      () => {
        const task = db().committed.tasks.get(TASK_ID)!;
        db().committed.tasks.set(TASK_ID, { ...task, status: "cancelled" });
      },
    ],
    [
      "reassigned to another driver",
      () => {
        const task = db().committed.tasks.get(TASK_ID)!;
        db().committed.tasks.set(TASK_ID, {
          ...task,
          driverId: OTHER_DRIVER_ID,
        });
      },
    ],
    [
      "deleted",
      () => {
        db().committed.tasks.clear();
      },
    ],
  ])(
    "does not post when the persisted task was already %s before send",
    async (_label, mutate) => {
      db().onCommitted = mutate;
      const h = await boot();
      await expect(
        h.service.completeDriverTask(TASK_ID, completeCommand(), "req-stale"),
      ).rejects.toMatchObject({ status: 409, code: "MIN_PHOTO_COUNT_NOT_MET" });
      const [delivery] = await settle(h);
      expect(delivery).toMatchObject({
        status: "rejected",
        reason: "instruction_not_eligible",
      });
      expect(fcmPosts).toHaveLength(0);
    },
  );

  it.each([
    ["flag unset", undefined, "drts-driver-test"],
    ["flag off", "false", "drts-driver-test"],
    ["provider unconfigured", "true", ""],
  ])(
    "stays silent and writes no push audit log when %s",
    async (_label, enabled, projectId) => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, enabled);
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, projectId);
      const h = await boot();
      const recordAudit = vi.spyOn(h.audit, "recordAuditLog");

      await expect(
        h.service.completeDriverTask(TASK_ID, completeCommand(), "req-flag-off"),
      ).rejects.toMatchObject({ status: 409, code: "MIN_PHOTO_COUNT_NOT_MET" });
      await settle(h);

      expect(h.send).not.toHaveBeenCalled();
      expect(fcmPosts).toHaveLength(0);
      expect(
        recordAudit.mock.calls.filter(
          ([entry]) => entry.actionName === "send_driver_urgent_push",
        ),
      ).toHaveLength(0);
    },
  );

  it.each<[string, () => void]>([
    [
      "FCM HTTP 503",
      () => {
        fcmResponse = () => new Response("{}", { status: 503 });
      },
    ],
    [
      "FCM network rejection",
      () => {
        fcmResponse = () => Promise.reject(new Error("socket closed"));
      },
    ],
    [
      "task readback error",
      () => {
        db().onCommitted = () => {
          db().failTaskRead = true;
        };
      },
    ],
  ])(
    "preserves the original error code and status on %s",
    async (_label, fault) => {
      fault();
      const h = await boot();
      await expect(
        h.service.completeDriverTask(TASK_ID, completeCommand(), "req-fault"),
      ).rejects.toMatchObject({ status: 409, code: "MIN_PHOTO_COUNT_NOT_MET" });
      await settle(h);
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    },
  );

  it("preserves the original error code on a synchronous push failure and logs only the error type name", async () => {
    const warnSpy = vi.spyOn(Logger.prototype, "warn");
    const h = await boot();
    vi.spyOn(h.push, "isEnabled").mockImplementation(() => {
      throw new TypeError("secret-token-value-12345");
    });

    await expect(
      h.service.completeDriverTask(TASK_ID, completeCommand(), "req-sync-throw"),
    ).rejects.toMatchObject({ status: 409, code: "MIN_PHOTO_COUNT_NOT_MET" });
    await settle(h);

    expect(unhandled).toEqual([]);
    const messages = warnSpy.mock.calls.map(([msg]) => String(msg));
    expect(messages.some((m) => m.includes("TypeError"))).toBe(true);
    expect(messages.some((m) => m.includes("secret-token-value-12345"))).toBe(
      false,
    );
  });

  it("throws the original error without waiting for a hanging FCM provider", async () => {
    let release!: (response: Response) => void;
    fcmResponse = () => new Promise((resolve) => (release = resolve));
    const h = await boot();

    await expect(
      h.service.completeDriverTask(TASK_ID, completeCommand(), "req-hang"),
    ).rejects.toMatchObject({ status: 409, code: "MIN_PHOTO_COUNT_NOT_MET" });
    await vi.waitFor(() => expect(fcmPosts).toHaveLength(1));
    release(new Response("{}", { status: 503 }));
    await settle(h);
    expect(unhandled).toEqual([]);
  });

  it("does not push on the no-database markDriverTaskProofPending path", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const h = await boot();
    const order = db().committed.orders.get(ORDER_ID)!;
    const job = db().committed.dispatchJobs.get(JOB_ID)!;
    const assignment = db().committed.assignments.get(ASSIGNMENT_ID)!;
    const task = db().committed.tasks.get(TASK_ID)!;
    (h.service as any).orders = [order];
    (h.service as any).dispatchJobs = [job];
    (h.service as any).dispatchAssignments = [assignment];
    (h.service as any).driverTasks = [task];

    await expect(
      h.service.completeDriverTask(TASK_ID, completeCommand(), "req-no-db"),
    ).rejects.toMatchObject({ status: 409, code: "MIN_PHOTO_COUNT_NOT_MET" });
    await settle(h);

    expect(
      ((h.service as any).driverTasks as DriverTaskRecord[])[0]?.status,
    ).toBe("proof_pending");
    expect(h.send).not.toHaveBeenCalled();
    expect(fcmPosts).toHaveLength(0);
  });
});
