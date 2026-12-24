import "reflect-metadata";
import { createHash } from "node:crypto";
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
import { DriverSettingsService } from "../../src/modules/driver-settings/driver-settings.service";
import { ForwarderService } from "../../src/modules/forwarder/forwarder.service";
import { DriverProofPushDispatcher } from "../../src/modules/owned-mobility/driver-proof-push.dispatcher";
import { DriverTaskOfferPushDispatcher } from "../../src/modules/owned-mobility/driver-task-offer-push.dispatcher";
import { OwnedMobilityTaskEventsService } from "../../src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityModule } from "../../src/modules/owned-mobility/owned-mobility.module";
import { OwnedMobilityRepository } from "../../src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";
import { ServiceAreaService } from "../../src/modules/service-area/service-area.service";
import { ShiftAttendanceService } from "../../src/modules/shift-attendance/shift-attendance.service";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const DRIVER_ID = "driver-offer-push-001";
const NEW_DRIVER_ID = "driver-offer-push-002";
const VEHICLE_ID = "veh-offer-push-001";
const NEW_VEHICLE_ID = "veh-offer-push-002";
const ORDER_ID = "order-offer-push-001";
const JOB_ID = "job-offer-push-001";
const OLD_ASSIGNMENT_ID = "assign-offer-push-old";
const OLD_TASK_ID = "task-offer-push-old";
const PRIVATE_TEXT = [
  "Private Offer Passenger",
  "0988777666",
  "Private Offer Pickup 123",
  "Private Offer Dropoff 456",
  "Private Offer Note",
  "25000",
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

const cloneMap = <T>(map: Map<string, T>) =>
  new Map([...map.entries()].map(([k, v]) => [k, structuredClone(v)]));

const cloneTables = (t: Tables): Tables => ({
  orders: cloneMap(t.orders),
  dispatchJobs: cloneMap(t.dispatchJobs),
  assignments: cloneMap(t.assignments),
  tasks: cloneMap(t.tasks),
  traceLogs: cloneMap(t.traceLogs),
});

const rowsOf = <T>(records: T[], extra: Record<string, unknown> = {}) => ({
  rows: records.map((record) => ({
    record: structuredClone(record),
    ...extra,
  })),
  rowCount: records.length,
});

/** Minimal SQL double for the order/assignment/task tables used by assignment. */
class FakeDatabase {
  committed: Tables = emptyTables();
  log: string[] = [];
  failCommits = 0;
  /** Runs once right after the first COMMIT that persisted a new assignment. */
  onAssignmentCommitted: (() => void) | null = null;

  seedOrder(patch?: Partial<OwnedOrderRecord>) {
    const now = new Date().toISOString();
    const order = {
      orderId: ORDER_ID,
      orderNo: "ORD-OFFER-001",
      orderSource: "owned_app",
      serviceBucket: "standard_taxi",
      dispatchSemantics: "owned_direct",
      status: "dispatching",
      passenger: { name: PRIVATE_TEXT[0], phone: PRIVATE_TEXT[1] },
      pickup: { address: PRIVATE_TEXT[2], lat: 25.033, lng: 121.565 },
      dropoff: { address: PRIVATE_TEXT[3], lat: 25.047, lng: 121.517 },
      notes: PRIVATE_TEXT[4],
      fixedPrice: false,
      quotedFare: { amountMinor: 25000, currency: "TWD" },
      proofRequirements: {
        minPhotoCount: 0,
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
      createdAt: now,
      updatedAt: now,
      ...patch,
    } as unknown as OwnedOrderRecord;
    const job = {
      dispatchJobId: JOB_ID,
      orderId: ORDER_ID,
      status: "queued",
      createdAt: now,
      updatedAt: now,
    } as unknown as DispatchJobRecord;
    this.committed = emptyTables();
    this.committed.orders.set(ORDER_ID, order);
    this.committed.dispatchJobs.set(JOB_ID, job);
    return { order, job };
  }

  /** An already-assigned offer to DRIVER_ID, to be superseded by a reassign. */
  seedPreviousAssignment() {
    const now = new Date().toISOString();
    const assignment = {
      assignmentId: OLD_ASSIGNMENT_ID,
      dispatchJobId: JOB_ID,
      orderId: ORDER_ID,
      taskId: OLD_TASK_ID,
      driverId: DRIVER_ID,
      vehicleId: VEHICLE_ID,
      assignmentType: "metered",
      status: "assigned",
      acceptanceDeadline: new Date(Date.now() + 120_000).toISOString(),
      acceptedAt: null,
      rejectedAt: null,
      rejectReasonCode: null,
      createdAt: now,
      updatedAt: now,
    } as unknown as DispatchAssignmentRecord;
    const task = {
      taskId: OLD_TASK_ID,
      orderId: ORDER_ID,
      dispatchJobId: JOB_ID,
      assignmentId: OLD_ASSIGNMENT_ID,
      driverId: DRIVER_ID,
      vehicleId: VEHICLE_ID,
      status: "pending_acceptance",
      acceptedAt: null,
      startedAt: null,
      completedAt: null,
      actualDistanceKm: null,
      actualDurationSec: null,
      proof: null,
      sourcePlatform: null,
    } as unknown as DriverTaskRecord;
    this.committed.assignments.set(OLD_ASSIGNMENT_ID, assignment);
    this.committed.tasks.set(OLD_TASK_ID, task);
    const job = this.committed.dispatchJobs.get(JOB_ID)!;
    this.committed.dispatchJobs.set(JOB_ID, {
      ...job,
      status: "assigned",
    } as DispatchJobRecord);
    return { assignment, task };
  }

  run(tables: Tables, sql: string, values: readonly any[]) {
    if (sql.includes("SET LOCAL ")) return { rows: [], rowCount: 0 };
    const id = String(values[0]);
    // ---- writes ----
    if (sql.includes("INSERT INTO ops.phase1_owned_orders")) {
      tables.orders.set(id, JSON.parse(String(values[14])));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO ops.phase1_dispatch_jobs")) {
      tables.dispatchJobs.set(id, JSON.parse(String(values[5])));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO ops.phase1_dispatch_assignments")) {
      tables.assignments.set(id, JSON.parse(String(values[7])));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO ops.phase1_driver_tasks")) {
      tables.tasks.set(id, JSON.parse(String(values[7])));
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO ops.phase1_dispatch_trace_logs")) {
      tables.traceLogs.set(id, JSON.parse(String(values[4])));
      return { rows: [], rowCount: 1 };
    }
    if (sql.trimStart().startsWith("INSERT INTO")) {
      return { rows: [], rowCount: 1 };
    }
    // ---- assignment reads ----
    if (sql.includes("FROM ops.phase1_dispatch_assignments")) {
      if (sql.includes("WHERE assignment_id = $1")) {
        const found = tables.assignments.get(id);
        return rowsOf(found ? [found] : []);
      }
      if (sql.includes("count(*)")) {
        const count = [...tables.assignments.values()].filter(
          (a) => a.orderId === id,
        ).length;
        return { rows: [{ count: String(count) }], rowCount: 1 };
      }
      const active = [...tables.assignments.values()]
        .filter(
          (a) =>
            a.orderId === id && ["assigned", "accepted"].includes(a.status),
        )
        .sort((a, b) => a.assignmentId.localeCompare(b.assignmentId));
      return sql.includes("SELECT assignment_id")
        ? {
            rows: active.map((a) => ({ assignment_id: a.assignmentId })),
            rowCount: active.length,
          }
        : rowsOf(active);
    }
    if (sql.includes("FROM ops.phase1_driver_tasks")) {
      if (sql.includes("WHERE assignment_id = $1")) {
        return rowsOf(
          [...tables.tasks.values()].filter((t) => t.assignmentId === id),
        );
      }
      const task = tables.tasks.get(id);
      return rowsOf(task ? [task] : []);
    }
    if (sql.includes("FROM ops.phase1_dispatch_jobs")) {
      const jobs = [...tables.dispatchJobs.values()].filter(
        (j) => j.orderId === id,
      );
      return sql.includes("SELECT dispatch_job_id")
        ? {
            rows: jobs.map((j) => ({ dispatch_job_id: j.dispatchJobId })),
            rowCount: jobs.length,
          }
        : rowsOf(jobs);
    }
    if (sql.includes("FROM ops.phase1_owned_orders")) {
      const order = tables.orders.get(id);
      return rowsOf(order ? [order] : [], { aggregate_version: 1 });
    }
    if (sql.includes("FROM ops.phase1_driver_profiles")) {
      const now = new Date().toISOString();
      const ids = values.length
        ? [String(values[0])]
        : [DRIVER_ID, NEW_DRIVER_ID];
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
      return {
        rows: [
          {
            driver_id: id,
            binding_id: `binding-${id}`,
            device_id: `device-${id}`,
            token: `token-${id}`,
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
      let wroteNewAssignment = false;
      return {
        query: async (sql: string, values: readonly unknown[] = []) => {
          if (sql === "BEGIN") {
            pending = cloneTables(db().committed);
            wroteNewAssignment = false;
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
            db().log.push(wroteNewAssignment ? "COMMIT:assignment" : "COMMIT");
            if (wroteNewAssignment && db().onAssignmentCommitted) {
              const hook = db().onAssignmentCommitted!;
              db().onAssignmentCommitted = null;
              hook();
            }
            return { rows: [], rowCount: 0 };
          }
          if (
            sql.includes("INSERT INTO ops.phase1_dispatch_assignments") &&
            JSON.parse(String(values[7])).status === "assigned"
          ) {
            wroteNewAssignment = true;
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
  publishTaskAssigned: vi.fn(async () => undefined),
  publishTaskUpdated: vi.fn(async () => undefined),
  publishTaskCancelled: vi.fn(async () => undefined),
  publishDispatchJobUpdated: vi.fn(async () => undefined),
};

@Module({
  imports: [DatabaseModule, AuditNotificationModule, DriverProfileModule],
  providers: [
    OwnedMobilityRepository,
    DriverProofPushDispatcher,
    DriverTaskOfferPushDispatcher,
    OwnedMobilityService,
    {
      provide: RegulatoryRegistryService,
      useValue: {
        assertCurrentMatchingSuppressionClear: vi.fn(async () => undefined),
      },
    },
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
class OwnedMobilityTaskOfferTestModule {}

const sha = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

describe("DRIVER-PUSH-NOTIFICATION-CODE-20261209-DEV-13 driver.task.offered push", () => {
  const apps: INestApplicationContext[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  let fcmPosts: Array<{ url: string; body: any }>;
  let fcmResponse: (body: any) => Response | Promise<Response>;

  async function boot() {
    const app = await NestFactory.createApplicationContext(
      OwnedMobilityTaskOfferTestModule,
      { logger: false, abortOnError: false },
    );
    apps.push(app);
    const push = app.get(DriverPushService);
    const service = app.get(OwnedMobilityService);
    const repository = app.get(OwnedMobilityRepository);
    const { order, job } = {
      order: db().committed.orders.get(ORDER_ID)!,
      job: db().committed.dispatchJobs.get(JOB_ID)!,
    };
    const s = service as any;
    s.orders = [structuredClone(order)];
    s.dispatchJobs = [structuredClone(job)];
    s.dispatchAssignments = [...db().committed.assignments.values()].map((a) =>
      structuredClone(a),
    );
    s.driverTasks = [...db().committed.tasks.values()].map((t) =>
      structuredClone(t),
    );
    // Domain eligibility (vehicle forms, radius, fare anomalies, sandbox) is
    // covered by their own suites; only the push seam is under test here.
    vi.spyOn(s, "prepareDispatchEligibility").mockResolvedValue([]);
    vi.spyOn(s, "assertAssignmentEligibilityRecheck").mockResolvedValue(
      undefined,
    );
    vi.spyOn(s, "assertSandboxDispatchGate").mockResolvedValue(undefined);
    vi.spyOn(s, "recheckOfferRadius").mockResolvedValue(undefined);
    vi.spyOn(s, "resolveSuccessfulFareQuoteAnomalies").mockResolvedValue(
      undefined,
    );
    const reserve = vi
      .spyOn(repository, "reserveDispatchResources")
      .mockResolvedValue(undefined as never);
    db().log = [];
    return {
      service,
      repository,
      push,
      reserve,
      audit: app.get(AuditNotificationService),
      dispatcher: app.get(DriverTaskOfferPushDispatcher),
      send: vi.spyOn(push, "sendTaskOffer"),
    };
  }
  type Harness = Awaited<ReturnType<typeof boot>>;

  async function settle(h: Harness) {
    for (let i = 0; i < 8; i += 1) {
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

  const assignCommand = () =>
    ({
      dispatchJobId: JOB_ID,
      vehicleId: VEHICLE_ID,
      driverId: DRIVER_ID,
    }) as any;

  const reassignCommand = () =>
    ({
      dispatchJobId: JOB_ID,
      vehicleId: NEW_VEHICLE_ID,
      driverId: NEW_DRIVER_ID,
      reasonCode: "driver_unavailable",
    }) as any;

  const newAssignment = () =>
    [...db().committed.assignments.values()].find(
      (a) => a.assignmentId !== OLD_ASSIGNMENT_ID,
    )!;

  beforeEach(() => {
    fake.current = new FakeDatabase();
    db().seedOrder();
    fcmPosts = [];
    fcmResponse = () =>
      Response.json({ name: "projects/drts-driver-test/messages/msg-offer-1" });
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
    for (const mock of Object.values(taskEventsMock)) mock.mockClear();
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
        db().log.push("FCM");
        const body = JSON.parse(String(init?.body));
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

  it("wires DriverTaskOfferPushDispatcher into OwnedMobilityModule and keeps positional construction", () => {
    expect(Reflect.getMetadata("providers", OwnedMobilityModule)).toContain(
      DriverTaskOfferPushDispatcher,
    );
    const legacyService = new OwnedMobilityService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    expect(legacyService).toBeInstanceOf(OwnedMobilityService);
  });

  it("sends one driver.task.offered push to the assigned driver only after COMMIT", async () => {
    const h = await boot();
    const result = await h.service.assignDispatch(
      assignCommand(),
      "req-offer-1",
    );
    const [delivery] = await settle(h);

    const assignment = newAssignment();
    expect(result).toEqual({
      assignmentId: assignment.assignmentId,
      status: "assigned",
      taskId: assignment.taskId,
    });
    expect(db().log.filter((entry) => entry !== "COMMIT")).toEqual([
      "COMMIT:assignment",
      "FCM",
    ]);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send.mock.calls[0]![0]).toMatchObject({
      driverId: DRIVER_ID,
      taskId: assignment.taskId,
      orderId: ORDER_ID,
      assignmentId: assignment.assignmentId,
      assignedAt: assignment.createdAt,
      acceptanceDeadline: assignment.acceptanceDeadline,
      requestId: "req-offer-1",
    });
    expect(delivery).toMatchObject({
      status: "accepted",
      event: "driver.task.offered.v1",
    });

    expect(fcmPosts).toHaveLength(1);
    const { message } = fcmPosts[0]!.body;
    expect(message.token).toBe(`token-${DRIVER_ID}`);
    expect(message.notification).toEqual({
      title: "新任務通知",
      body: "您有一筆新任務待接單，請開啟司機 App 確認",
    });
    const expectedEventId = `evt:${sha([
      assignment.taskId,
      assignment.assignmentId,
      assignment.createdAt,
      "driver.task.offered.v1",
    ]).slice(0, 32)}`;
    expect(message.data).toEqual({
      event_id: expectedEventId,
      resource_type: "driver_task",
      resource_id: assignment.taskId,
      instruction_id: `task_offer:${assignment.assignmentId}`,
      event: "driver.task.offered.v1",
      kind: "task_offered",
      severity: "critical",
      effective_at: assignment.createdAt,
      expires_at: expect.any(String),
      task_id: assignment.taskId,
      order_id: ORDER_ID,
    });
    // T0 urgent: high priority and an expiry that never outlives the offer.
    expect(message.android.priority).toBe("high");
    expect(message.apns.headers["apns-priority"]).toBe("10");
    expect(Date.parse(message.data.expires_at)).toBeLessThanOrEqual(
      Date.parse(assignment.acceptanceDeadline!),
    );
    expect(Date.parse(message.data.expires_at)).toBeGreaterThan(Date.now());
    expect(Number.parseInt(message.android.ttl, 10)).toBeLessThanOrEqual(
      Math.ceil(
        (Date.parse(assignment.acceptanceDeadline!) - Date.now()) / 1000,
      ),
    );
    for (const secret of PRIVATE_TEXT) {
      expect(JSON.stringify(fcmPosts)).not.toContain(secret);
    }
    expect(unhandled).toEqual([]);
  });

  it("derives the same event id when the same assignment is re-sent, never from the current time", async () => {
    const h = await boot();
    await h.service.assignDispatch(assignCommand(), "req-offer-resend");
    await settle(h);
    const assignment = newAssignment();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5_000 });
    h.dispatcher.dispatchTaskOffered(
      db().committed.tasks.get(assignment.taskId)!,
      assignment,
      "req-offer-resend-2",
    );
    await settle(h);

    expect(fcmPosts).toHaveLength(2);
    expect(fcmPosts[1]!.body.message.data.event_id).toBe(
      fcmPosts[0]!.body.message.data.event_id,
    );
    expect(fcmPosts[1]!.body.message.android.collapse_key).toBe(
      fcmPosts[0]!.body.message.android.collapse_key,
    );
  });

  it("sends the replacement driver their own event on reassign and nothing to the previous driver", async () => {
    db().seedPreviousAssignment();
    const h = await boot();
    const result = await h.service.reassignDispatch(
      reassignCommand(),
      "req-reassign",
    );
    const [delivery] = await settle(h);

    expect(result.status).toBe("assigned");
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(delivery).toMatchObject({ status: "accepted" });
    expect(fcmPosts).toHaveLength(1);
    const { message } = fcmPosts[0]!.body;
    expect(message.token).toBe(`token-${NEW_DRIVER_ID}`);
    expect(message.data.task_id).toBe(result.taskId);
    expect(message.data.task_id).not.toBe(OLD_TASK_ID);
    expect(message.data.instruction_id).toBe(
      `task_offer:${result.assignmentId}`,
    );
    expect(db().committed.assignments.get(OLD_ASSIGNMENT_ID)?.status).toBe(
      "cancelled",
    );
  });

  it.each<[string, (h: Harness) => string]>([
    [
      "the dispatch guard sees the in-memory order change",
      (h) => {
        db().onAssignmentCommitted = () => {
          (h.service as any).orders[0].updatedAt = new Date(0).toISOString();
        };
        return "DISPATCH_ROUND_SUPERSEDED";
      },
    ],
    [
      "applying the committed bundle fails",
      (h) => {
        vi.spyOn(h.audit, "recordNotification").mockImplementation(() => {
          throw Object.assign(new Error("inbox"), { code: "INBOX_FAILED" });
        });
        return "INBOX_FAILED";
      },
    ],
  ])(
    "still pushes the committed offer once when %s",
    async (_label, breakAfterCommit) => {
      const h = await boot();
      const code = breakAfterCommit(h);
      const s = h.service as any;
      // The autonomous executor's call: the attempt sequence arms the guard.
      await expect(
        h.service.createDispatchAssignment(
          s.dispatchJobs[0],
          s.orders[0],
          VEHICLE_ID,
          DRIVER_ID,
          undefined,
          "req-post-commit-throw",
          { dispatchAttemptSequence: 1 },
        ),
      ).rejects.toMatchObject({ code });
      await settle(h);

      const assignment = newAssignment();
      expect(assignment.status).toBe("assigned");
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(fcmPosts).toHaveLength(1);
      expect(fcmPosts[0]!.body.message.token).toBe(`token-${DRIVER_ID}`);
      expect(fcmPosts[0]!.body.message.data.instruction_id).toBe(
        `task_offer:${assignment.assignmentId}`,
      );
      expect(unhandled).toEqual([]);
    },
  );

  it("sends nothing when the transaction rolls back at COMMIT, and the original error is unchanged", async () => {
    db().failCommits = 1;
    const h = await boot();
    await expect(
      h.service.assignDispatch(assignCommand(), "req-rollback"),
    ).rejects.toThrow("commit rejected");
    await settle(h);

    expect(h.send).not.toHaveBeenCalled();
    expect(fcmPosts).toHaveLength(0);
    expect(db().committed.assignments.size).toBe(0);
    expect(unhandled).toEqual([]);
  });

  it("sends nothing when the assignment fails inside the transaction", async () => {
    const h = await boot();
    h.reserve.mockRejectedValueOnce(new Error("reservation write failed"));
    await expect(
      h.service.assignDispatch(assignCommand(), "req-reserve-fail"),
    ).rejects.toThrow("reservation write failed");
    await settle(h);

    expect(db().log).toContain("ROLLBACK");
    expect(h.send).not.toHaveBeenCalled();
    expect(fcmPosts).toHaveLength(0);
  });

  it.each<[string, (taskId: string, assignmentId: string) => void]>([
    [
      "accepted",
      (taskId, assignmentId) => {
        const task = db().committed.tasks.get(taskId)!;
        db().committed.tasks.set(taskId, {
          ...task,
          status: "accepted",
        } as DriverTaskRecord);
        const assignment = db().committed.assignments.get(assignmentId)!;
        db().committed.assignments.set(assignmentId, {
          ...assignment,
          status: "accepted",
        });
      },
    ],
    [
      "cancelled",
      (taskId, assignmentId) => {
        const task = db().committed.tasks.get(taskId)!;
        db().committed.tasks.set(taskId, {
          ...task,
          status: "cancelled",
        } as DriverTaskRecord);
        const assignment = db().committed.assignments.get(assignmentId)!;
        db().committed.assignments.set(assignmentId, {
          ...assignment,
          status: "cancelled",
        });
      },
    ],
    [
      "reassigned to another driver",
      (taskId, assignmentId) => {
        const task = db().committed.tasks.get(taskId)!;
        db().committed.tasks.set(taskId, {
          ...task,
          driverId: NEW_DRIVER_ID,
        } as DriverTaskRecord);
        const assignment = db().committed.assignments.get(assignmentId)!;
        db().committed.assignments.set(assignmentId, {
          ...assignment,
          driverId: NEW_DRIVER_ID,
        });
      },
    ],
    [
      "past its acceptance deadline",
      (_taskId, assignmentId) => {
        const assignment = db().committed.assignments.get(assignmentId)!;
        db().committed.assignments.set(assignmentId, {
          ...assignment,
          acceptanceDeadline: new Date(Date.now() - 1_000).toISOString(),
        });
      },
    ],
    [
      "deleted",
      (taskId) => {
        db().committed.tasks.delete(taskId);
      },
    ],
  ])(
    "does not post when the persisted offer was %s before send",
    async (_label, mutate) => {
      const h = await boot();
      db().onAssignmentCommitted = () => {
        const assignment = newAssignment();
        mutate(assignment.taskId, assignment.assignmentId);
      };
      await h.service.assignDispatch(assignCommand(), "req-stale");
      const [delivery] = await settle(h);

      expect(delivery).toMatchObject({
        status: "rejected",
        reason: "instruction_not_eligible",
      });
      expect(fcmPosts).toHaveLength(0);
    },
  );

  it("does not post when the offer changes between the first read and the pre-send validation", async () => {
    const h = await boot();
    const reads = vi.spyOn(h.repository, "findDriverTaskForRead");
    reads.mockImplementation(async (taskId) => {
      const task = structuredClone(db().committed.tasks.get(taskId) ?? null);
      // Initial read passes; every later read sees an accepted task.
      return reads.mock.calls.length > 1 && task
        ? ({ ...task, status: "accepted" } as DriverTaskRecord)
        : task;
    });
    await h.service.assignDispatch(assignCommand(), "req-late-accept");
    await settle(h);
    expect(reads.mock.calls.length).toBeGreaterThan(1);
    expect(fcmPosts).toHaveLength(0);
  });

  it.each([
    ["flag unset", undefined, "drts-driver-test"],
    ["flag off", "false", "drts-driver-test"],
    ["provider unconfigured", "true", ""],
  ])(
    "keeps the assignment result and stays silent when %s",
    async (_label, enabled, projectId) => {
      vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, enabled);
      vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, projectId);
      const h = await boot();
      const recordAudit = vi.spyOn(h.audit, "recordAuditLog");

      const result = await h.service.assignDispatch(
        assignCommand(),
        "req-flag-off",
      );
      await settle(h);

      const assignment = newAssignment();
      expect(result).toEqual({
        assignmentId: assignment.assignmentId,
        status: "assigned",
        taskId: assignment.taskId,
      });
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
  ])("returns the unchanged assignment result on %s", async (_label, fault) => {
    fault();
    const h = await boot();
    const result = await h.service.assignDispatch(
      assignCommand(),
      "req-transport-fail",
    );
    const [delivery] = await settle(h);

    expect(result).toMatchObject({ status: "assigned" });
    expect(db().committed.assignments.get(result.assignmentId)?.status).toBe(
      "assigned",
    );
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(delivery.status).not.toBe("accepted");
    expect(unhandled).toEqual([]);
  });

  it("logs only the error type name when the push path throws synchronously", async () => {
    const warnSpy = vi.spyOn(Logger.prototype, "warn");
    const h = await boot();
    vi.spyOn(h.push, "isEnabled").mockImplementation(() => {
      throw new TypeError("secret-token-value-12345");
    });

    const result = await h.service.assignDispatch(
      assignCommand(),
      "req-sync-throw",
    );
    await settle(h);

    expect(result).toMatchObject({ status: "assigned" });
    expect(unhandled).toEqual([]);
    const messages = warnSpy.mock.calls.map(([msg]) => String(msg));
    expect(messages.some((m) => m.includes("TypeError"))).toBe(true);
    expect(messages.some((m) => m.includes("secret-token-value-12345"))).toBe(
      false,
    );
  });

  it("returns without waiting for a hanging FCM provider", async () => {
    let release!: (response: Response) => void;
    fcmResponse = () => new Promise((resolve) => (release = resolve));
    const h = await boot();

    const result = await h.service.assignDispatch(assignCommand(), "req-hang");
    expect(result).toMatchObject({ status: "assigned" });
    await vi.waitFor(() => expect(fcmPosts).toHaveLength(1));
    release(new Response("{}", { status: 503 }));
    await settle(h);
    expect(unhandled).toEqual([]);
  });

  it("does not push on the no-database path", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const h = await boot();
    const result = await h.service.assignDispatch(assignCommand(), "req-no-db");
    await settle(h);

    expect(result).toMatchObject({ status: "assigned" });
    expect(h.send).not.toHaveBeenCalled();
    expect(fcmPosts).toHaveLength(0);
  });
});
