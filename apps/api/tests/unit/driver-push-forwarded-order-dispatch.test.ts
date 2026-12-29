import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { Module, type INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import {
  PLATFORM_CODE_FORWARDER_SANDBOX,
  type ForwardedOrderAcceptRelayClaim,
  type ForwardedOrderRecord,
} from "@drts/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DatabaseModule, DatabaseService } from "../../src/common/db";
import { AuditNotificationModule } from "../../src/modules/audit-notification/audit-notification.module";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverProfileModule } from "../../src/modules/driver-profile/driver-profile.module";
import {
  DRIVER_PUSH_FCM_ENABLED_ENV,
  DRIVER_PUSH_FCM_PROJECT_ID_ENV,
} from "../../src/modules/driver-profile/driver-push.provider";
import { DriverPushService } from "../../src/modules/driver-profile/driver-push.service";
import { ForwarderUrgentPushDispatcher } from "../../src/modules/forwarder/forwarder-urgent-push.dispatcher";
import { ForwarderModule } from "../../src/modules/forwarder/forwarder.module";
import { ForwarderRepository } from "../../src/modules/forwarder/forwarder.repository";
import { ForwarderService } from "../../src/modules/forwarder/forwarder.service";
import { SandboxAdapter } from "../../src/modules/forwarder/sandbox.adapter";
import { deriveDriverOpsInstructions } from "../../src/modules/incident/driver-ops-instruction";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";

const REAL_DATABASE_URL = process.env.DATABASE_URL;
const ORDER_ID = "fwd-push-dispatch-001";
const EXTERNAL_ID = "external-push-dispatch-001";
/** Accepted, competing, and offer-only drivers on the same broadcast. */
const [A, B, VIEWER] = ["driver-push-a", "driver-push-b", "driver-push-viewer"];
const PRIVATE_TEXT = [
  "Private Passenger",
  "0912345678",
  "Private Pickup Road 1",
  "Private Dropoff Road 2",
  "Private gate note",
];

type Order = ForwardedOrderRecord;
type Terminal = "cancelled_by_platform" | "lost_race";
const TERMINALS: Terminal[] = ["cancelled_by_platform", "lost_race"];

const minuteAgo = () => new Date(Date.now() - 60_000).toISOString();

function claim(
  driverId: string,
  patch: Partial<ForwardedOrderAcceptRelayClaim> = {},
): ForwardedOrderAcceptRelayClaim {
  return {
    offerEpoch: 1,
    driverId,
    requestId: `req-${driverId}`,
    instanceId: "instance-seed",
    claimId: `claim-${driverId}`,
    state: "dispatched",
    claimedAt: minuteAgo(),
    dispatchedAt: minuteAgo(),
    ...patch,
  };
}

function claims(...items: ForwardedOrderAcceptRelayClaim[]) {
  return Object.fromEntries(items.map((item) => [item.driverId, item]));
}

function seedOrder(patch: Partial<Order> = {}): Order {
  const at = minuteAgo();
  return {
    mirrorOrderId: ORDER_ID,
    platformCode: PLATFORM_CODE_FORWARDER_SANDBOX,
    externalOrderId: EXTERNAL_ID,
    orderDomain: "forwarded",
    dispatchSemantics: "forwarder_broadcast",
    status: "broadcasted",
    candidateDriverIds: [A, B, VIEWER],
    acceptedDriverId: null,
    lastNativeStatus: null,
    payload: {
      serviceBucket: "standard_taxi",
      passengerName: PRIVATE_TEXT[0],
      passengerPhone: PRIVATE_TEXT[1],
      pickupAddress: PRIVATE_TEXT[2],
      dropoffAddress: PRIVATE_TEXT[3],
      notes: PRIVATE_TEXT[4],
    },
    authoritativeSnapshot: { passengerName: PRIVATE_TEXT[0] },
    financeContext: {
      fareAuthority: "external_platform",
      settlementAuthority: "external_platform",
      driverPayoutAuthority: "external_platform",
      localLedgerMode: "shadow_only",
    },
    lastSyncError: null,
    manualFallback: {
      required: false,
      reason: null,
      requestedAt: null,
      requestedBy: null,
      notes: null,
    },
    reconciliationJob: null,
    offerEpoch: 1,
    createdAt: at,
    updatedAt: at,
    ...patch,
  };
}

/** A was accepted locally and is still waiting for the platform's answer. */
const acceptPending = (patch: Partial<Order> = {}) =>
  seedOrder({
    status: "accept_pending",
    acceptedDriverId: A,
    acceptRelayClaims: claims(claim(A)),
    ...patch,
  });

const queuedJob = (): NonNullable<Order["reconciliationJob"]> => ({
  reconciliationJobId: "FWD-REC-seed",
  mirrorOrderId: ORDER_ID,
  platformCode: PLATFORM_CODE_FORWARDER_SANDBOX,
  externalOrderId: EXTERNAL_ID,
  reason: "manual_fallback",
  status: "queued",
  mismatchCount: 0,
  notes: null,
  createdAt: minuteAgo(),
  completedAt: null,
});

type Result = { rows: unknown[]; rowCount: number };
const result = (rows: unknown[], rowCount = rows.length): Result => ({
  rows,
  rowCount,
});

/** PostgreSQL boundary only: SQL text, payloads, transactions and every push
 * decision come from the production repositories and services. */
class FakeDatabase {
  committed = new Map<string, Order>();
  log: string[] = [];
  failCommits = 0;
  failReads = false;
  /** Runs before the row lock or upsert, as if another replica got in first. */
  beforeLock: (() => void) | null = null;
  beforeUpsert: (() => void) | null = null;
  onCommitted: (() => void) | null = null;
  private rowLock: Promise<void> = Promise.resolve();

  get order() {
    return this.committed.get(ORDER_ID)!;
  }

  patch(patch: Partial<Order>) {
    this.committed.set(ORDER_ID, { ...this.order, ...patch });
  }

  /** `FOR UPDATE`: resolves with the release once earlier holders finish. */
  async lockRow() {
    const previous = this.rowLock;
    let release!: () => void;
    this.rowLock = new Promise((resolve) => (release = resolve));
    await previous;
    return release;
  }

  run(pending: Map<string, Order>, sql: string, values: readonly any[]) {
    const read = (id: string) => pending.get(id) ?? this.committed.get(id);
    if (sql.includes("INSERT INTO ops.phase1_forwarded_orders")) {
      this.beforeUpsert?.();
      const next = JSON.parse(values[6]) as Order;
      const current = read(next.mirrorOrderId);
      if (current && current.updatedAt > next.updatedAt) return result([]);
      pending.set(next.mirrorOrderId, next);
      return result([], 1);
    }
    if (sql.includes("FROM ops.phase1_forwarded_orders")) {
      if (this.failReads) throw new Error("read failed");
      const rows = [...this.committed.keys()]
        .map((id) => read(id)!)
        .filter(
          (order) =>
            !values.length ||
            (sql.includes("mirror_order_id = $1")
              ? order.mirrorOrderId === values[0]
              : order.platformCode === values[0] &&
                order.externalOrderId === values[1]),
        );
      return result(
        rows.map((record) => ({ record: structuredClone(record) })),
      );
    }
    if (sql.includes("INSERT INTO ops.phase1_adapter_health"))
      return result([], 1);
    if (sql.includes("FROM ops.phase1_driver_profiles")) {
      const now = new Date().toISOString();
      return result(
        (values.length ? [String(values[0])] : [A, B, VIEWER]).map(
          (driverId) => ({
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
          }),
        ),
      );
    }
    if (sql.includes("FROM iam.driver_push_device_targets"))
      return result([
        {
          driver_id: values[0],
          binding_id: `binding-${values[0]}`,
          device_id: `device-${values[0]}`,
          token: `token-${values[0]}`,
          status: "active",
          platform: "android",
          binding_status: "active",
          binding_revoked_at: null,
        },
      ]);
    return result([]);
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
      let pending = new Map<string, Order>();
      let unlock: (() => void) | null = null;
      const end = (entry: string) => {
        db().log.push(entry);
        unlock?.();
        unlock = null;
        return { rows: [], rowCount: 0 };
      };
      return {
        query: async (sql: string, values: readonly unknown[] = []) => {
          if (sql === "BEGIN") {
            pending = new Map();
            return { rows: [], rowCount: 0 };
          }
          if (sql === "ROLLBACK") return end("ROLLBACK");
          if (sql === "COMMIT") {
            if (db().failCommits > 0) {
              db().failCommits -= 1;
              throw new Error("commit rejected");
            }
            for (const [id, order] of pending) db().committed.set(id, order);
            const done = end("COMMIT");
            db().onCommitted?.();
            return done;
          }
          if (sql.includes("FOR UPDATE") && !unlock) {
            unlock = await db().lockRow();
            db().beforeLock?.();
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

const registry = {
  getEligibleCandidates: vi.fn(() =>
    [A, B, VIEWER].map((driverId) => ({ driverId })),
  ),
};

const ownedMobility = {
  registerForwarderSource: vi.fn(),
  findDriverTaskForRead: vi.fn(async () => null),
  cancelForwarderTasks: vi.fn(async (): Promise<unknown[]> => []),
};

// ForwarderModule's own providers and the production push stack. Only the two
// order-domain services it borrows from the wider application are replaced;
// neither takes part in selecting, building or sending a push.
@Module({
  imports: [DatabaseModule, AuditNotificationModule, DriverProfileModule],
  providers: [
    ...Reflect.getMetadata("providers", ForwarderModule),
    { provide: RegulatoryRegistryService, useValue: registry },
    { provide: OwnedMobilityService, useValue: ownedMobility },
  ],
})
class ForwarderTestModule {}

describe("DRIVER-PUSH-NOTIFICATION-CODE-20261209-DEV-9 forwarded order push", () => {
  const apps: INestApplicationContext[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  let fcmPosts: Array<{ url: string; body: any }>;
  let fcmResponse: (body: any) => Response | Promise<Response>;

  async function boot(seed?: Order) {
    if (seed) db().committed.set(seed.mirrorOrderId, seed);
    const app = await NestFactory.createApplicationContext(
      ForwarderTestModule,
      { logger: false, abortOnError: false },
    );
    apps.push(app);
    const push = app.get(DriverPushService);
    db().log = [];
    return {
      forwarder: app.get(ForwarderService),
      dispatcher: app.get(ForwarderUrgentPushDispatcher),
      push,
      audit: app.get(AuditNotificationService),
      send: vi.spyOn(push, "sendUrgentInstruction"),
      offer: vi.spyOn(push, "sendTaskOffer"),
    };
  }
  type Replica = Awaited<ReturnType<typeof boot>>;

  const sync = (
    replica: Replica,
    nativeStatus: string,
    payload?: Record<string, unknown>,
    requestId = "req-sync",
  ) =>
    replica.forwarder.syncNativeStatus(
      ORDER_ID,
      { nativeStatus, ...(payload ? { payload } : {}) },
      requestId,
    );

  /** Lets every background send reach its end before a negative assertion. */
  async function settle(...replicas: Replica[]) {
    for (let i = 0; i < 5; i += 1)
      await new Promise((resolve) => setImmediate(resolve));
    const settled = await Promise.allSettled(
      replicas.flatMap(({ send, offer }) =>
        [...send.mock.results, ...offer.mock.results].map((item) => item.value),
      ),
    );
    await new Promise((resolve) => setImmediate(resolve));
    return settled.map((item) =>
      item.status === "fulfilled" ? (item.value as any) : item.reason,
    );
  }

  const requested = ({ send }: Replica) =>
    send.mock.calls.map(([command]) => command.driverId).sort();
  const delivered = () =>
    fcmPosts
      .map(({ body }) => String(body.message.token).replace("token-", ""))
      .sort();

  beforeEach(() => {
    fake.current = new FakeDatabase();
    fcmPosts = [];
    fcmResponse = () =>
      Response.json({ name: "projects/drts-driver-test/messages/msg-001" });
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
    vi.stubEnv("DATABASE_URL", "postgresql://fake.invalid/unit");
    vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
    vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, "drts-driver-test");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        if (String(input).startsWith("http://metadata.google.internal/"))
          return Response.json(
            {
              access_token: "synthetic-access-token",
              token_type: "Bearer",
              expires_in: 3600,
            },
            { headers: { "metadata-flavor": "Google" } },
          );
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
    ownedMobility.cancelForwarderTasks.mockReset().mockResolvedValue([]);
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("imports the push module into ForwarderModule", () => {
    expect(Reflect.getMetadata("imports", ForwarderModule)).toContain(
      DriverProfileModule,
    );
  });

  it.each<[string, Terminal, Order, string[]]>([
    // Accepted, or an accept was sent and the platform has not answered.
    ["accept pending", "cancelled_by_platform", acceptPending(), [A]],
    [
      "accept sent, adapter reply outstanding",
      "cancelled_by_platform",
      seedOrder({ acceptRelayClaims: claims(claim(A)) }),
      [A],
    ],
    [
      "two accepts sent",
      "cancelled_by_platform",
      acceptPending({ acceptRelayClaims: claims(claim(A), claim(B)) }),
      [A, B],
    ],
    [
      "legacy single claim field",
      "cancelled_by_platform",
      seedOrder({ acceptRelayClaim: claim(A) }),
      [A],
    ],
    [
      "relay failed, platform answer unknown",
      "cancelled_by_platform",
      seedOrder({ status: "sync_failed", acceptedDriverId: A }),
      [A],
    ],
    [
      "confirmed: the losing accept is already settled",
      "cancelled_by_platform",
      acceptPending({
        status: "confirmed_by_platform",
        lastNativeStatus: "confirmed_by_platform",
        acceptRelayClaims: claims(claim(A), claim(B)),
      }),
      [A],
    ],
    [
      "confirmed without a known winner",
      "cancelled_by_platform",
      seedOrder({
        status: "confirmed_by_platform",
        lastNativeStatus: "confirmed_by_platform",
        acceptRelayClaims: claims(claim(A), claim(B)),
      }),
      [A, B],
    ],
    [
      "already lost",
      "cancelled_by_platform",
      acceptPending({ status: "lost_race", lastNativeStatus: "lost_race" }),
      [],
    ],
    ["offer only viewed", "cancelled_by_platform", seedOrder(), []],
    [
      "claim not sent yet",
      "cancelled_by_platform",
      seedOrder({ acceptRelayClaims: claims(claim(A, { state: "claimed" })) }),
      [],
    ],
    [
      "claim from an earlier offer round",
      "cancelled_by_platform",
      seedOrder({ offerEpoch: 2, acceptRelayClaims: claims(claim(A)) }),
      [],
    ],
    // Accept sent but not awarded.
    ["accept pending", "lost_race", acceptPending(), [A]],
    [
      "accept sent, adapter reply outstanding",
      "lost_race",
      seedOrder({ acceptRelayClaims: claims(claim(A)) }),
      [A],
    ],
    [
      "two accepts sent",
      "lost_race",
      acceptPending({ acceptRelayClaims: claims(claim(A), claim(B)) }),
      [A, B],
    ],
    [
      "confirmed winner",
      "lost_race",
      acceptPending({
        status: "confirmed_by_platform",
        lastNativeStatus: "confirmed_by_platform",
        acceptRelayClaims: claims(claim(A), claim(B)),
      }),
      [B],
    ],
    [
      "already cancelled",
      "lost_race",
      acceptPending({
        status: "cancelled_by_platform",
        lastNativeStatus: "cancelled_by_platform",
      }),
      [],
    ],
    ["offer only viewed", "lost_race", seedOrder(), []],
  ])("%s -> %s", async (_name, terminal, seed, expected) => {
    const replica = await boot(seed);
    // The notification may name anyone; it never selects a recipient.
    await sync(replica, terminal, {
      driverId: VIEWER,
      acceptedDriverId: VIEWER,
    });
    const deliveries = await settle(replica);

    expect(db().order.status).toBe(terminal);
    expect(requested(replica)).toEqual(expected);
    expect(delivered()).toEqual(expected);
    expect(deliveries.map(({ status }) => status)).toEqual(
      expected.map(() => "accepted"),
    );
    expect(db().log).toEqual(["COMMIT", ...expected.map(() => "FCM")]);
  });

  it.each(TERMINALS)(
    "sends fixed %s copy and only the allowed fields",
    async (terminal) => {
      const replica = await boot(acceptPending());
      await sync(replica, terminal, { cancelReason: PRIVATE_TEXT[4] });
      await settle(replica);

      const { message } = fcmPosts[0]!.body;
      expect(message.notification).toEqual(
        terminal === "lost_race"
          ? {
              title: "即時任務狀態更新",
              body: "您的任務狀態已更新，請開啟司機 App 確認",
            }
          : {
              title: "重要營運指示",
              body: "您有待處理的營運指示，請開啟司機 App 確認",
            },
      );
      expect(message.data).toEqual({
        event_id: expect.stringMatching(/^evt:[0-9a-f]{32}$/),
        resource_type: "driver_task",
        resource_id: ORDER_ID,
        instruction_id: `inst:task:${ORDER_ID}:${terminal}`,
        event: `driver.ops_instruction.${terminal}.v1`,
        kind: terminal,
        severity: terminal === "lost_race" ? "info" : "warning",
        effective_at: db().order.updatedAt,
        expires_at: expect.any(String),
        platform_code: PLATFORM_CODE_FORWARDER_SANDBOX,
        task_id: ORDER_ID,
        order_id: ORDER_ID,
      });
      for (const text of PRIVATE_TEXT)
        expect(JSON.stringify(fcmPosts)).not.toContain(text);
    },
  );

  it.each(TERMINALS)(
    "pushes the same %s instruction each driver's App pulls",
    async (terminal) => {
      const replica = await boot(
        acceptPending({ acceptRelayClaims: claims(claim(A), claim(B)) }),
      );
      await sync(replica, terminal);
      await settle(replica);

      expect(requested(replica)).toEqual([A, B]);
      for (const [{ driverId, instruction }] of replica.send.mock.calls) {
        const view = await replica.forwarder.getDriverTaskViewForRead(
          driverId,
          ORDER_ID,
        );
        expect(
          deriveDriverOpsInstructions({
            driverId,
            tasks: [view],
            audience: "driver",
          }),
        ).toEqual([instruction]);
      }
      // Being offered the order is still not enough once somebody accepted.
      await expect(
        replica.forwarder.getDriverTaskViewForRead(VIEWER, ORDER_ID),
      ).rejects.toMatchObject({ code: "DRIVER_TASK_VIEW_NOT_FOUND" });
    },
  );

  it.each(["confirmed_by_platform", "completed"])(
    "does not push when the platform reports %s",
    async (nativeStatus) => {
      const replica = await boot(acceptPending());
      await sync(replica, nativeStatus);
      await settle(replica);
      expect(replica.send).not.toHaveBeenCalled();
    },
  );

  it.each(TERMINALS)(
    "does not push %s again for replays on any replica",
    async (terminal) => {
      const first = await boot(acceptPending());
      const stale = await boot();
      await sync(first, terminal);
      await settle(first);
      await sync(first, terminal);
      await sync(stale, terminal);
      const cold = await boot();
      await sync(cold, terminal);
      await settle(first, stale, cold);

      expect(requested(first)).toEqual([A]);
      expect(stale.send).not.toHaveBeenCalled();
      expect(cold.send).not.toHaveBeenCalled();
      expect(delivered()).toEqual([A]);
    },
  );

  it("requests one push when two replicas sync the same status concurrently", async () => {
    const replicas = [await boot(acceptPending()), await boot()];
    await Promise.all(
      replicas.map((replica) => sync(replica, "cancelled_by_platform")),
    );
    await settle(...replicas);
    expect(replicas.flatMap(requested)).toEqual([A]);
  });

  it("does not push a rolled back change, then pushes once when the retry commits", async () => {
    const replica = await boot(acceptPending());
    db().failCommits = 1;
    await expect(sync(replica, "cancelled_by_platform")).rejects.toMatchObject({
      code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
    });
    await settle(replica);
    expect(db().log).toEqual(["ROLLBACK", "COMMIT"]);
    expect(db().order.status).toBe("sync_failed");
    expect(replica.send).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    await sync(replica, "cancelled_by_platform");
    await settle(replica);
    expect(db().order.status).toBe("cancelled_by_platform");
    expect(db().log).toEqual(["ROLLBACK", "COMMIT", "COMMIT", "FCM"]);
    expect(delivered()).toEqual([A]);
  });

  // A retry in the same millisecond as the failed write stores the order with
  // an `updatedAt` just ahead of the clock. The clock stays frozen so the push
  // cannot succeed by merely arriving later.
  describe("with the order stored ahead of a frozen clock", () => {
    const freezeClock = () => {
      const now = Date.now();
      vi.useFakeTimers({ toFake: ["Date"], now });
      return now;
    };
    const failOnce = async (replica: Replica, terminal: Terminal) => {
      db().failCommits = 1;
      await expect(sync(replica, terminal)).rejects.toMatchObject({
        code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
      });
      expect(replica.send).not.toHaveBeenCalled();
    };
    const lead = (now: number) => Date.parse(db().order.updatedAt) - now;

    it.each(TERMINALS)(
      "pushes %s once when the retry commits in the same millisecond",
      async (terminal) => {
        const replica = await boot(acceptPending());
        const now = freezeClock();
        await failOnce(replica, terminal);

        await sync(replica, terminal);
        const deliveries = await settle(replica);
        expect(lead(now)).toBeGreaterThan(0);
        expect(deliveries).toMatchObject([{ status: "accepted" }]);
        expect(delivered()).toEqual([A]);
        expect(fcmPosts[0]!.body.message.data).toMatchObject({
          instruction_id: `inst:task:${ORDER_ID}:${terminal}`,
          effective_at: new Date(now).toISOString(),
        });

        const cold = await boot();
        await sync(replica, terminal);
        await sync(cold, terminal);
        await settle(replica, cold);
        expect(requested(replica)).toEqual([A]);
        expect(cold.send).not.toHaveBeenCalled();
        expect(delivered()).toEqual([A]);
      },
    );

    it("keeps one effective time while the clock moves on during the send", async () => {
      const replica = await boot(acceptPending());
      const now = freezeClock();
      await failOnce(replica, "cancelled_by_platform");
      db().onCommitted = () => {
        const run = db().run.bind(db());
        vi.spyOn(db(), "run").mockImplementation((...args) => {
          vi.setSystemTime(Date.now() + 1);
          return run(...args);
        });
      };

      await sync(replica, "cancelled_by_platform");
      await settle(replica);
      expect(Date.now()).toBeGreaterThan(Date.parse(db().order.updatedAt));
      expect(delivered()).toEqual([A]);
      expect(fcmPosts[0]!.body.message.data.effective_at).toBe(
        new Date(now).toISOString(),
      );
    });

    it("requests one push when two replicas retry concurrently", async () => {
      const replicas = [await boot(acceptPending()), await boot()] as const;
      const now = freezeClock();
      await failOnce(replicas[0], "cancelled_by_platform");

      await Promise.all(
        replicas.map((replica) => sync(replica, "cancelled_by_platform")),
      );
      await settle(...replicas);
      expect(lead(now)).toBeGreaterThan(0);
      expect(replicas.flatMap(requested)).toEqual([A]);
    });

    it.each<[string, (now: number) => Partial<Order>]>([
      [
        "updated later with the same status",
        (now) => ({ updatedAt: new Date(now + lead(now) + 1).toISOString() }),
      ],
      ["changed to another end state", () => ({ status: "lost_race" })],
    ])("does not post when the stored order was %s", async (_name, change) => {
      const replica = await boot(acceptPending());
      const now = freezeClock();
      await failOnce(replica, "cancelled_by_platform");
      db().onCommitted = () => db().patch(change(now));

      await sync(replica, "cancelled_by_platform");
      const deliveries = await settle(replica);
      expect(lead(now)).toBeGreaterThan(0);
      expect(deliveries).toMatchObject([
        { status: "rejected", reason: "instruction_not_eligible" },
      ]);
      expect(fetch).not.toHaveBeenCalled();
    });

    it.each([
      [1_000, "accepted", undefined, [A]],
      [1_001, "rejected", "instruction_not_yet_effective", []],
      [60_000, "rejected", "instruction_not_yet_effective", []],
    ])(
      "leaves only a genuinely future order to be refused: %i ms ahead is %s",
      async (ahead, status, reason, expected) => {
        const now = freezeClock();
        const replica = await boot(
          acceptPending({ updatedAt: new Date(now + ahead - 1).toISOString() }),
        );
        await sync(replica, "cancelled_by_platform");
        const deliveries = await settle(replica);
        expect(lead(now)).toBe(ahead);
        expect(deliveries).toMatchObject([
          { status, ...(reason ? { reason } : {}) },
        ]);
        expect(delivered()).toEqual(expected);
      },
    );
  });

  it("short-circuits a committed same-request replay without consuming a write fault, mutating settlement, or closing an independent job", async () => {
    const first = await boot(acceptPending());
    await sync(
      first,
      "cancelled_by_platform",
      { settlementReference: "SIM-keep" },
      "req-sync-orig",
    );
    await settle(first);
    const committedUpdatedAt = db().order.updatedAt;

    const replica = await boot();
    db().log = [];
    db().failCommits = 1;
    await expect(
      sync(
        replica,
        "cancelled_by_platform",
        { settlementReference: "SIM-keep" },
        "req-sync-orig",
      ),
    ).resolves.toMatchObject({
      status: "cancelled_by_platform",
      authoritativeSnapshot: expect.objectContaining({
        settlementReference: "SIM-keep",
      }),
    });
    await settle(first, replica);
    expect(db().failCommits).toBe(1);
    expect(db().log).toEqual([]);
    expect(db().order.updatedAt).toBe(committedUpdatedAt);
    expect(db().order.authoritativeSnapshot).toMatchObject({
      settlementReference: "SIM-keep",
    });
    expect(replica.send).not.toHaveBeenCalled();

    db().failCommits = 0;
    await replica.forwarder.reportSyncFailure(ORDER_ID, {
      errorCode: "SIM_NEW",
      errorMessage: "independent issue",
      retryable: true,
    });
    const independentJobId = db().order.reconciliationJob!.reconciliationJobId;
    expect(db().order.status).toBe("sync_failed");
    expect(db().order.reconciliationJob?.status).toBe("queued");

    db().failCommits = 1;
    await expect(
      sync(
        replica,
        "cancelled_by_platform",
        { settlementReference: "SIM-keep" },
        "req-sync-orig",
      ),
    ).rejects.toMatchObject({ code: "FORWARDED_ORDER_ALREADY_RESOLVED" });
    await settle(first, replica);
    expect(db().failCommits).toBe(1);
    expect(db().order.status).toBe("sync_failed");
    expect(db().order.reconciliationJob).toMatchObject({
      reconciliationJobId: independentJobId,
      status: "queued",
    });
    expect(db().order.authoritativeSnapshot).toMatchObject({
      settlementReference: "SIM-keep",
    });
    expect(replica.send).not.toHaveBeenCalled();
    expect(delivered()).toEqual([A]);
  });

  it("does not push again when a legitimate new event on an already-cancelled order rolls back and is retried", async () => {
    const first = await boot(acceptPending());
    await sync(
      first,
      "cancelled_by_platform",
      { providerSequence: 1, cancelReason: "initial" },
      "req-sync-1",
    );
    await settle(first);

    const replica = await boot();
    db().log = [];
    for (let round = 0; round < 2; round += 1) {
      db().failCommits = 1;
      await expect(
        sync(
          replica,
          "cancelled_by_platform",
          { providerSequence: 2, cancelReason: "updated" },
          "req-sync-2",
        ),
      ).rejects.toMatchObject({ code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN" });
      expect(db().failCommits).toBe(0);
      expect(db().order.status).toBe("sync_failed");
      expect(replica.send).not.toHaveBeenCalled();
    }
    expect(db().log).toEqual(["ROLLBACK", "COMMIT", "ROLLBACK", "COMMIT"]);

    await sync(
      replica,
      "cancelled_by_platform",
      { providerSequence: 2, cancelReason: "updated" },
      "req-sync-2",
    );
    await settle(first, replica);
    expect(db().order.status).toBe("cancelled_by_platform");
    expect(db().order.authoritativeSnapshot).toMatchObject({
      providerSequence: 2,
      cancelReason: "updated",
    });
    expect(db().log).toEqual([
      "ROLLBACK",
      "COMMIT",
      "ROLLBACK",
      "COMMIT",
      "COMMIT",
    ]);
    expect(replica.send).not.toHaveBeenCalled();
    expect(delivered()).toEqual([A]);
  });

  it("does not push again when a reported sync failure is reconciled to the same status", async () => {
    const replica = await boot(acceptPending());
    await sync(replica, "cancelled_by_platform");
    await settle(replica);
    await replica.forwarder.reportSyncFailure(ORDER_ID, {
      errorCode: "PLATFORM_TIMEOUT",
      errorMessage: "platform timeout",
      retryable: true,
    });
    expect(db().order.status).toBe("sync_failed");
    await replica.forwarder.completeReconciliation(ORDER_ID, {
      nativeStatus: "cancelled_by_platform",
      mismatchCount: 0,
    });
    await settle(replica);
    expect(delivered()).toEqual([A]);
  });

  it.each<[Terminal, string[]]>([
    ["cancelled_by_platform", [A]],
    ["lost_race", [B]],
  ])(
    "still knows the winner after a reported sync failure hides the confirmation: %s",
    async (terminal, expected) => {
      const replica = await boot(
        acceptPending({ acceptRelayClaims: claims(claim(A), claim(B)) }),
      );
      await sync(replica, "confirmed_by_platform", { acceptedDriverId: A });
      await replica.forwarder.reportSyncFailure(ORDER_ID, {
        errorCode: "PLATFORM_TIMEOUT",
        errorMessage: "platform timeout",
        retryable: true,
        // A caller cannot settle the round by naming our own marker.
        payload: { recordedPlatformOutcome: "cancelled_by_platform" },
      });
      await sync(replica, terminal);
      await settle(replica);
      expect(requested(replica)).toEqual(expected);
    },
  );

  it("pushes again for a new offer round of the same order", async () => {
    const replica = await boot(acceptPending());
    await sync(replica, "cancelled_by_platform");
    await settle(replica);
    db().patch(
      seedOrder({
        offerEpoch: 2,
        acceptRelayClaims: claims(claim(B, { offerEpoch: 2 })),
        updatedAt: new Date().toISOString(),
      }),
    );
    await sync(replica, "cancelled_by_platform");
    await settle(replica);
    expect(delivered()).toEqual([A, B]);
  });

  it.each<[string, "beforeLock" | "beforeUpsert", Partial<Order>, string[]]>([
    [
      "another accept was sent before the row was locked",
      "beforeLock",
      { acceptRelayClaims: claims(claim(A), claim(B)) },
      [A, B],
    ],
    [
      "another replica cancelled before the row was locked",
      "beforeLock",
      {
        status: "cancelled_by_platform",
        acceptRelayClaims: claims(claim(A), claim(B)),
      },
      [],
    ],
    [
      "a newer row rejected the write",
      "beforeUpsert",
      { acceptedDriverId: B, acceptRelayClaims: claims(claim(B)) },
      [B],
    ],
  ])(
    "reselects recipients when a write conflict is retried: %s",
    async (_name, hook, change, expected) => {
      const replica = await boot(acceptPending());
      db()[hook] = () => {
        db()[hook] = null;
        db().patch({ ...change, updatedAt: new Date().toISOString() });
        // Stay clear of the retry's own monotonic timestamp.
        if (hook === "beforeUpsert")
          db().patch({ updatedAt: new Date(Date.now() + 2).toISOString() });
      };
      await sync(replica, "cancelled_by_platform");
      expect(db().log.slice(0, 2)).toEqual(["ROLLBACK", "COMMIT"]);
      await settle(replica);
      expect(db().order.status).toBe("cancelled_by_platform");
      expect(requested(replica)).toEqual(expected);
    },
  );

  it("trusts the stored row over an unacknowledged local fallback", async () => {
    const stale = await boot(acceptPending());
    db().failCommits = 1;
    const insert = db().run.bind(db());
    const down = vi.spyOn(db(), "run").mockImplementation((p, sql, values) => {
      if (
        sql.includes("INSERT INTO ops.phase1_forwarded_orders") &&
        JSON.parse(values[6]).status === "sync_failed"
      )
        throw new Error("database unavailable");
      return insert(p, sql, values);
    });
    await expect(sync(stale, "cancelled_by_platform")).rejects.toThrow();
    down.mockRestore();
    expect(db().order.status).toBe("accept_pending");

    const other = await boot();
    await sync(other, "cancelled_by_platform");
    await sync(stale, "cancelled_by_platform");
    await settle(other, stale);
    expect(requested(other)).toEqual([A]);
    expect(stale.send).not.toHaveBeenCalled();
  });

  it.each(TERMINALS)("pushes once when reconciled to %s", async (terminal) => {
    const replica = await boot(
      acceptPending({ status: "sync_failed", reconciliationJob: queuedJob() }),
    );
    for (let round = 0; round < 2; round += 1) {
      await replica.forwarder.completeReconciliation(
        ORDER_ID,
        { nativeStatus: terminal, mismatchCount: 1, notes: PRIVATE_TEXT[4]! },
        "req-reconcile",
      );
      await settle(replica);
    }
    expect(requested(replica)).toEqual([A]);
    expect(replica.send.mock.calls[0]![0].requestId).toBe("req-reconcile");
    expect(delivered()).toEqual([A]);
    expect(JSON.stringify(fcmPosts)).not.toContain(PRIVATE_TEXT[4]);
  });

  it.each([
    ["flag unset", undefined, "drts-driver-test"],
    ["flag off", "false", "drts-driver-test"],
    ["provider unconfigured", "true", ""],
  ])("stays silent with %s", async (_name, enabled, projectId) => {
    vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, enabled);
    vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, projectId);
    const replica = await boot(acceptPending());
    const recordAudit = vi.spyOn(replica.audit, "recordAuditLog");
    await expect(sync(replica, "cancelled_by_platform")).resolves.toMatchObject(
      { status: "cancelled_by_platform" },
    );
    await settle(replica);
    expect(replica.send).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(recordAudit.mock.calls.map(([log]) => log.actionName)).toEqual([
      "sync_forwarded_order_status",
    ]);
  });

  it.each<[string, () => void]>([
    [
      "FCM rejection",
      () => {
        fcmResponse = () => new Response("{}", { status: 503 });
      },
    ],
    [
      "FCM network error",
      () => {
        fcmResponse = () => Promise.reject(new Error("socket closed"));
      },
    ],
    [
      "order readback failure",
      () => {
        db().onCommitted = () => {
          db().failReads = true;
        };
      },
    ],
  ])("keeps the committed status on %s", async (_name, fault) => {
    const replica = await boot(acceptPending());
    fault();
    await expect(sync(replica, "cancelled_by_platform")).resolves.toMatchObject(
      { status: "cancelled_by_platform" },
    );
    await settle(replica);
    expect(replica.send).toHaveBeenCalledTimes(1);
    expect(db().order.status).toBe("cancelled_by_platform");
    expect(unhandled).toEqual([]);
  });

  it("still reaches the other driver when one delivery fails", async () => {
    const replica = await boot(
      acceptPending({ acceptRelayClaims: claims(claim(A), claim(B)) }),
    );
    fcmResponse = ({ message }) =>
      message.token === `token-${A}`
        ? Promise.reject(new Error("socket closed"))
        : Response.json({ name: "projects/drts-driver-test/messages/msg-b" });
    await sync(replica, "cancelled_by_platform");
    const deliveries = await settle(replica);
    expect(
      Object.fromEntries(deliveries.map((d) => [d.driverId, d.status])),
    ).toEqual({ [A]: "failed", [B]: "accepted" });
  });

  it("survives a synchronous push service failure", async () => {
    const replica = await boot(acceptPending());
    vi.spyOn(replica.push, "isEnabled").mockImplementation(() => {
      throw new Error("broken configuration");
    });
    await expect(sync(replica, "cancelled_by_platform")).resolves.toMatchObject(
      { status: "cancelled_by_platform" },
    );
    await settle(replica);
    expect(unhandled).toEqual([]);
  });

  it("answers the platform without waiting for a hanging provider", async () => {
    const replica = await boot(acceptPending());
    let release!: (response: Response) => void;
    fcmResponse = () => new Promise((resolve) => (release = resolve));
    await expect(sync(replica, "cancelled_by_platform")).resolves.toMatchObject(
      { status: "cancelled_by_platform" },
    );
    await vi.waitFor(() => expect(fcmPosts).toHaveLength(1));
    // The order lock is free too: a later command is not held up by delivery.
    await expect(sync(replica, "cancelled_by_platform")).resolves.toMatchObject(
      { status: "cancelled_by_platform" },
    );
    release(new Response("{}", { status: 503 }));
    await settle(replica);
    expect(unhandled).toEqual([]);
  });

  it("pushes even when closing the linked driver tasks fails, and not again on its retry", async () => {
    const replica = await boot(acceptPending());
    ownedMobility.cancelForwarderTasks.mockRejectedValueOnce(
      new Error("owned write failed"),
    );
    await expect(sync(replica, "cancelled_by_platform")).rejects.toThrow(
      "owned write failed",
    );
    await settle(replica);
    await sync(replica, "cancelled_by_platform");
    await settle(replica);
    expect(ownedMobility.cancelForwarderTasks).toHaveBeenCalledTimes(2);
    expect(delivered()).toEqual([A]);
  });

  it.each<[string, () => void]>([
    [
      "offered again",
      () => db().patch({ status: "broadcasted", offerEpoch: 2 }),
    ],
    ["confirmed", () => db().patch({ status: "confirmed_by_platform" })],
    ["changed to another end state", () => db().patch({ status: "lost_race" })],
    [
      "updated later with the same status",
      () => db().patch({ updatedAt: new Date(Date.now() + 1).toISOString() }),
    ],
    ["removed", () => db().committed.clear()],
  ])(
    "does not post when the stored order was already %s",
    async (_name, change) => {
      const replica = await boot(acceptPending());
      // Another replica changes the row: this replica's memory is unchanged.
      db().onCommitted = change;
      await expect(
        sync(replica, "cancelled_by_platform"),
      ).resolves.toMatchObject({ status: "cancelled_by_platform" });
      const [delivery] = await settle(replica);
      expect(delivery).toMatchObject({
        status: "rejected",
        reason: "instruction_not_eligible",
      });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("does not push without a database to commit to", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const replica = await boot();
    const { mirrorOrderId } = await replica.forwarder.ingestExternalOrder({
      platformCode: PLATFORM_CODE_FORWARDER_SANDBOX,
      externalOrderId: EXTERNAL_ID,
      payload: {},
    });
    await replica.forwarder.syncNativeStatus(mirrorOrderId, {
      nativeStatus: "cancelled_by_platform",
    });
    await settle(replica);
    expect(replica.send).not.toHaveBeenCalled();
  });

  describe("new task offers", () => {
    const received = (patch: Partial<Order> = {}) =>
      seedOrder({
        status: "received",
        candidateDriverIds: [],
        offerEpoch: 0,
        ...patch,
      });
    const broadcast = (replica: Replica, candidateDriverIds = [A, B]) =>
      replica.forwarder.broadcastOrder(
        ORDER_ID,
        { candidateDriverIds },
        "req-broadcast",
      );

    it("offers a committed broadcast once to each driver it names", async () => {
      const replica = await boot(received());
      await expect(broadcast(replica)).resolves.toMatchObject({
        status: "broadcasted",
        candidateDriverIds: [A, B],
      });
      await settle(replica);

      expect(delivered()).toEqual([A, B]);
      expect(db().log).toEqual(["COMMIT", "FCM", "FCM"]);
      const { updatedAt } = db().order;
      for (const { body } of fcmPosts) {
        expect(body.message.notification).toEqual({
          title: "新任務通知",
          body: "您有一筆新任務待接單，請開啟司機 App 確認",
        });
        expect(body.message.data).toEqual({
          event_id: expect.stringMatching(/^evt:[0-9a-f]{32}$/),
          resource_type: "driver_task",
          resource_id: ORDER_ID,
          instruction_id: `task_offer:${ORDER_ID}:1`,
          event: "driver.task.offered.v1",
          kind: "task_offered",
          severity: "critical",
          effective_at: updatedAt,
          expires_at: new Date(Date.parse(updatedAt) + 300_000).toISOString(),
          task_id: ORDER_ID,
          order_id: ORDER_ID,
        });
      }
      const written = JSON.stringify([
        fcmPosts,
        replica.audit
          .listAuditLogs()
          .filter((log) => log.actionName === "send_driver_urgent_push"),
      ]);
      for (const text of [...PRIVATE_TEXT, EXTERNAL_ID])
        expect(written).not.toContain(text);
      expect(replica.send).not.toHaveBeenCalled();
      expect(replica.offer.mock.calls.map(([c]) => c.requestId)).toEqual([
        "req-broadcast",
        "req-broadcast",
      ]);
    });

    it("sends a new notice for every offer round", async () => {
      const replica = await boot(received());
      for (let round = 0; round < 2; round += 1) {
        await broadcast(replica, [A]);
        await settle(replica);
      }
      const sent = fcmPosts.map(({ body }) => body.message.data);
      expect(sent.map((data) => data.instruction_id)).toEqual([
        `task_offer:${ORDER_ID}:1`,
        `task_offer:${ORDER_ID}:2`,
      ]);
      expect(new Set(sent.map((data) => data.event_id)).size).toBe(2);
    });

    it("notifies a driver once when the broadcast names them twice", async () => {
      const replica = await boot(received());
      await broadcast(replica, [A, B, A]);
      await settle(replica);
      expect(delivered()).toEqual([A, B]);
    });

    it("does not notify again when the platform repeats the order in the same round", async () => {
      const replica = await boot(received());
      await broadcast(replica);
      await settle(replica);
      for (const { forwarder } of [replica, await boot()]) {
        await expect(
          forwarder.ingestExternalOrder({
            platformCode: PLATFORM_CODE_FORWARDER_SANDBOX,
            externalOrderId: EXTERNAL_ID,
            payload: { serviceBucket: "standard_taxi" },
          }),
        ).resolves.toMatchObject({ mirrorOrderId: ORDER_ID });
      }
      await settle(replica);
      expect(db().order).toMatchObject({
        status: "broadcasted",
        offerEpoch: 1,
      });
      expect(delivered()).toEqual([A, B]);
    });

    it("keeps one event id and collapse id when the same round is sent again", async () => {
      const replica = await boot(received());
      const dispatch = vi.spyOn(replica.dispatcher, "dispatchTaskOffered");
      await broadcast(replica, [A]);
      await settle(replica);
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5_000 });
      replica.dispatcher.dispatchTaskOffered(dispatch.mock.calls[0]![0]);
      await settle(replica);

      const [first, again] = fcmPosts.map(({ body }) => body.message);
      expect(fcmPosts).toHaveLength(2);
      expect(again.data).toEqual(first.data);
      expect(again.android.collapse_key).toBe(first.android.collapse_key);
      expect(again.apns.headers["apns-collapse-id"]).toBe(
        first.apns.headers["apns-collapse-id"],
      );
    });

    it("never dates the offer ahead of the clock", async () => {
      const now = Date.now();
      vi.useFakeTimers({ now, toFake: ["Date"] });
      const at = new Date(now).toISOString();
      const replica = await boot(received({ updatedAt: at }));
      await broadcast(replica, [A]);
      await settle(replica);
      expect(Date.parse(db().order.updatedAt)).toBeGreaterThan(now);
      expect(fcmPosts[0]!.body.message.data.effective_at).toBe(at);
    });

    it("still reaches the others after one driver rejects", async () => {
      const replica = await boot(received());
      db().onCommitted = () =>
        db().patch({
          candidateDriverIds: [B],
          updatedAt: new Date(Date.now() + 1).toISOString(),
        });
      await broadcast(replica);
      await settle(replica);
      expect(delivered()).toEqual([B]);
    });

    it.each<[string, () => void]>([
      ["offered in a later round", () => db().patch({ offerEpoch: 2 })],
      [
        "awarded to a driver",
        () => db().patch({ status: "accept_pending", acceptedDriverId: B }),
      ],
      [
        "accepted by this driver",
        () => db().patch({ acceptRelayClaims: claims(claim(A)) }),
      ],
      ["lost", () => db().patch({ status: "lost_race" })],
      ["cancelled", () => db().patch({ status: "cancelled_by_platform" })],
      ["held by a sync failure", () => db().patch({ status: "sync_failed" })],
      ["removed", () => db().committed.clear()],
    ])(
      "does not post when the stored offer was already %s",
      async (_name, change) => {
        const replica = await boot(received());
        db().onCommitted = change;
        await broadcast(replica, [A]);
        const [delivery] = await settle(replica);
        expect(delivery).toMatchObject({
          status: "rejected",
          reason: "instruction_not_eligible",
        });
        expect(fetch).not.toHaveBeenCalled();
      },
    );

    it.each<[string, Partial<Order>]>([
      ["cancelled", { status: "cancelled_by_platform" }],
      ["awarded", { status: "accept_pending", acceptedDriverId: B }],
      ["offered again", { offerEpoch: 2 }],
    ])(
      "does not post when the order is %s between the first read and the send",
      async (_name, change) => {
        const replica = await boot(received());
        const run = db().run.bind(db());
        vi.spyOn(db(), "run").mockImplementation((pending, sql, values) => {
          // Device lookup sits between the first order read and the last one.
          if (sql.includes("FROM iam.driver_push_device_targets"))
            db().patch(change);
          return run(pending, sql, values);
        });
        await broadcast(replica, [A]);
        const [delivery] = await settle(replica);
        expect(delivery).toMatchObject({
          status: "rejected",
          reason: "ineligible_before_send",
        });
        expect(db().order).toMatchObject(change);
        expect(fcmPosts).toEqual([]);
      },
    );

    it("does not offer a rolled back broadcast, then offers the retry once", async () => {
      const replica = await boot(received());
      db().failCommits = 2;
      await expect(broadcast(replica, [A])).rejects.toThrow();
      await settle(replica);
      expect(replica.offer).not.toHaveBeenCalled();
      db().failCommits = 0;
      await broadcast(replica, [A]);
      await settle(replica);
      expect(delivered()).toEqual([A]);
    });

    it("offers only to the drivers the broadcast kept", async () => {
      const replica = await boot(received());
      await broadcast(replica, ["ineligible-driver", A]);
      await settle(replica);
      expect(replica.offer.mock.calls.map(([c]) => c.driverId)).toEqual([A]);
      expect(delivered()).toEqual([A]);
    });

    it("does not offer when no driver is eligible", async () => {
      const replica = await boot(received());
      await expect(
        broadcast(replica, ["unknown-driver"]),
      ).rejects.toMatchObject({
        code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
      });
      await settle(replica);
      expect(replica.offer).not.toHaveBeenCalled();
    });

    it.each<[string, (replica: Replica) => void]>([
      [
        "an FCM rejection",
        () => {
          fcmResponse = () => new Response("{}", { status: 503 });
        },
      ],
      [
        "an order readback failure",
        () => {
          db().onCommitted = () => {
            db().failReads = true;
          };
        },
      ],
      [
        "a broken push configuration",
        ({ push }) => {
          vi.spyOn(push, "isEnabled").mockImplementation(() => {
            throw new Error("broken configuration");
          });
        },
      ],
    ])("keeps the broadcast on %s", async (_name, fault) => {
      const replica = await boot(received());
      fault(replica);
      await expect(broadcast(replica)).resolves.toMatchObject({
        status: "broadcasted",
      });
      await settle(replica);
      expect(db().order.status).toBe("broadcasted");
      expect(unhandled).toEqual([]);
    });

    it("answers the broadcast without waiting for a hanging provider", async () => {
      const replica = await boot(received());
      let release!: (response: Response) => void;
      fcmResponse = () => new Promise((resolve) => (release = resolve));
      await expect(broadcast(replica, [A])).resolves.toMatchObject({
        status: "broadcasted",
      });
      await vi.waitFor(() => expect(fcmPosts).toHaveLength(1));
      release(new Response("{}", { status: 503 }));
      await settle(replica);
      expect(unhandled).toEqual([]);
    });

    it.each<[string, string, string | undefined]>([
      ["the push flag is unset", DRIVER_PUSH_FCM_ENABLED_ENV, undefined],
      ["the push flag is off", DRIVER_PUSH_FCM_ENABLED_ENV, "false"],
      ["the provider is unconfigured", DRIVER_PUSH_FCM_PROJECT_ID_ENV, ""],
      ["there is no database", "DATABASE_URL", ""],
    ])("neither sends nor audits when %s", async (_name, name, value) => {
      vi.stubEnv(name, value);
      const replica = await boot();
      const { mirrorOrderId } = await replica.forwarder.ingestExternalOrder({
        platformCode: PLATFORM_CODE_FORWARDER_SANDBOX,
        externalOrderId: EXTERNAL_ID,
        payload: { serviceBucket: "standard_taxi" },
      });
      await expect(
        replica.forwarder.broadcastOrder(mirrorOrderId, {
          candidateDriverIds: [A],
        }),
      ).resolves.toMatchObject({ status: "broadcasted" });
      await settle(replica);
      expect(replica.offer).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(
        replica.audit
          .listAuditLogs()
          .filter((log) => log.actionName === "send_driver_urgent_push"),
      ).toEqual([]);
    });
  });
});

// Needs the migrated database that hosted CI `product_api_unit` provides.
// Proves what the fake above can only assume: the row lock, the conditional
// upsert and the JSON round trip, with claims written by the real accept flow.
describe.skipIf(!REAL_DATABASE_URL)(
  "forwarded order push against real PostgreSQL",
  () => {
    const databases: DatabaseService[] = [];
    let pushes: Array<{ driverId: string; sent: any; latest: any }>;
    let offers: Array<{ sent: any; latest: any }>;
    /** Every offer send, recorded when the product asks for it. */
    let offerSends: Array<Promise<void>>;
    let beforeOfferRead: (sent: any) => Promise<unknown>;
    let afterOfferRead: (sent: any) => void;

    async function replica() {
      const { Pool } = await vi.importActual<typeof import("pg")>("pg");
      const { ForwarderUrgentPushDispatcher } =
        await import("../../src/modules/forwarder/forwarder-urgent-push.dispatcher");
      const database = new DatabaseService(
        new Pool({ connectionString: REAL_DATABASE_URL }),
      );
      databases.push(database);
      const repository = new ForwarderRepository(database);
      const adapter = new SandboxAdapter();
      const forwarder = new ForwarderService(
        registry as never,
        new AuditNotificationService(),
        [adapter],
        repository,
        undefined,
        undefined,
        undefined,
        new ForwarderUrgentPushDispatcher(
          {
            isEnabled: () => true,
            sendUrgentInstruction: async ({
              driverId,
              instruction,
              resolveLatestInstruction,
            }: any) => {
              const latest = await resolveLatestInstruction({ driverId });
              pushes.push({
                driverId,
                sent: instruction,
                latest: latest.instruction,
              });
            },
            sendTaskOffer: ({ resolveLatestOffer, ...sent }: any) => {
              const send = (async () => {
                await beforeOfferRead(sent);
                offers.push({ sent, latest: await resolveLatestOffer() });
                afterOfferRead(sent);
              })();
              offerSends.push(send);
              return send;
            },
          } as never,
          repository,
        ),
      );
      return { forwarder, repository, database, adapter };
    }

    beforeEach(() => {
      pushes = [];
      offers = [];
      offerSends = [];
      beforeOfferRead = async () => undefined;
      afterOfferRead = () => undefined;
    });

    it.each(TERMINALS)(
      "requests one %s push per accepting driver across concurrent replicas",
      async (terminal) => {
        const mirrorOrderId = randomUUID();
        const drivers = [randomUUID(), randomUUID()].sort() as [string, string];
        const replicas = [await replica(), await replica()] as const;
        const [{ repository, database }] = replicas;
        try {
          await repository.persistChanges({
            forwardedOrders: [
              seedOrder({
                mirrorOrderId,
                externalOrderId: mirrorOrderId,
                candidateDriverIds: [...drivers, VIEWER],
              }),
            ],
          });
          for (const { forwarder } of replicas) await forwarder.onModuleInit();

          // Hold both provider calls until each accept is durably dispatched.
          let sent = 0;
          let release!: () => void;
          const bothSent = new Promise<void>((resolve) => (release = resolve));
          for (const { adapter } of replicas) {
            const accept = adapter.accept.bind(adapter);
            vi.spyOn(adapter, "accept").mockImplementation(async (input) => {
              if (++sent === drivers.length) release();
              await bothSent;
              return accept(input);
            });
          }
          await Promise.all(
            replicas.map(({ forwarder }, index) =>
              forwarder.relayDriverAccept(mirrorOrderId, {
                driverId: drivers[index]!,
              }),
            ),
          );

          const replies = await Promise.all(
            replicas.map(({ forwarder }) =>
              forwarder.syncNativeStatus(mirrorOrderId, {
                nativeStatus: terminal,
              }),
            ),
          );
          expect(replies.map(({ status }) => status)).toEqual([
            terminal,
            terminal,
          ]);
          await vi.waitFor(() => expect(pushes).toHaveLength(drivers.length));
          await replicas[1].forwarder.syncNativeStatus(mirrorOrderId, {
            nativeStatus: terminal,
          });
          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(pushes.map(({ driverId }) => driverId).sort()).toEqual(
            drivers,
          );
        } finally {
          await database.query(
            "DELETE FROM ops.phase1_forwarded_orders WHERE mirror_order_id = $1",
            [mirrorOrderId],
          );
          for (const item of databases.splice(0)) await item.onModuleDestroy();
        }
      },
      20_000,
    );

    it("reads the committed order back as the same instruction", async () => {
      const mirrorOrderId = randomUUID();
      const { forwarder, repository, database } = await replica();
      try {
        await repository.persistChanges({
          forwardedOrders: [
            seedOrder({ mirrorOrderId, externalOrderId: mirrorOrderId }),
          ],
        });
        await forwarder.onModuleInit();
        await forwarder.relayDriverAccept(mirrorOrderId, { driverId: A });
        await forwarder.syncNativeStatus(mirrorOrderId, {
          nativeStatus: "cancelled_by_platform",
        });
        await vi.waitFor(() => expect(pushes).toHaveLength(1));
        expect(pushes[0]!.sent).toMatchObject({
          driverId: A,
          kind: "cancelled_by_platform",
          instructionId: `inst:task:${mirrorOrderId}:cancelled_by_platform`,
        });
        expect(pushes[0]!.latest).toEqual(pushes[0]!.sent);
      } finally {
        await database.query(
          "DELETE FROM ops.phase1_forwarded_orders WHERE mirror_order_id = $1",
          [mirrorOrderId],
        );
        for (const item of databases.splice(0)) await item.onModuleDestroy();
      }
    });

    // Each driver is sent to without waiting for the other, so either stored
    // offer may be read first. Both orders are forced here.
    it.each([
      [A, B],
      [B, A],
    ])(
      "gives concurrent broadcasts their own rounds and keeps the last one open when %s is read before %s",
      async (first, second) => {
        const mirrorOrderId = randomUUID();
        const replicas = [await replica(), await replica()] as const;
        const [{ repository, database }] = replicas;
        const reads = new EventEmitter();
        beforeOfferRead = async ({ driverId, assignmentId }) => {
          if (driverId === second) await once(reads, assignmentId);
        };
        afterOfferRead = ({ driverId, assignmentId }) => {
          if (driverId === first) reads.emit(assignmentId);
        };
        try {
          await repository.persistChanges({
            forwardedOrders: [
              seedOrder({
                mirrorOrderId,
                externalOrderId: mirrorOrderId,
                status: "received",
                candidateDriverIds: [],
                offerEpoch: 0,
              }),
            ],
          });
          for (const { forwarder } of replicas) await forwarder.onModuleInit();
          await Promise.all(
            replicas.map(({ forwarder }) =>
              forwarder.broadcastOrder(mirrorOrderId, {
                candidateDriverIds: [A, B],
              }),
            ),
          );
          // Sends start before the broadcast answers, so none can follow later.
          expect(offerSends).toHaveLength(4);
          await Promise.all(offerSends);
          const round = (epoch: number) =>
            offers.filter(
              ({ sent }) => sent.assignmentId === `${mirrorOrderId}:${epoch}`,
            );
          const recipients = (epoch: number) =>
            round(epoch)
              .map(({ sent }) => sent.driverId)
              .sort();
          expect(recipients(1)).toEqual([A, B]);
          expect(recipients(2)).toEqual([A, B]);
          for (const { sent, latest } of round(2)) expect(sent).toEqual(latest);
        } finally {
          await database.query(
            "DELETE FROM ops.phase1_forwarded_orders WHERE mirror_order_id = $1",
            [mirrorOrderId],
          );
          for (const item of databases.splice(0)) await item.onModuleDestroy();
        }
      },
      20_000,
    );

    it("keeps the offer open for the others after one driver rejects", async () => {
      const mirrorOrderId = randomUUID();
      const { forwarder, repository, database } = await replica();
      const { forwarder: other } = await replica();
      try {
        await repository.persistChanges({
          forwardedOrders: [
            seedOrder({
              mirrorOrderId,
              externalOrderId: mirrorOrderId,
              status: "received",
              candidateDriverIds: [],
              offerEpoch: 0,
            }),
          ],
        });
        await forwarder.onModuleInit();
        let rejected: Promise<unknown> | undefined;
        beforeOfferRead = () =>
          (rejected ??= other
            .onModuleInit()
            .then(() => other.rejectForwardedOrder(mirrorOrderId, A)));
        await forwarder.broadcastOrder(mirrorOrderId, {
          candidateDriverIds: [A, B],
        });
        await vi.waitFor(() => expect(offers).toHaveLength(2));
        const latest = (driverId: string) =>
          offers.find(({ sent }) => sent.driverId === driverId)!.latest;
        expect(latest(A)).toBeNull();
        expect(latest(B)).toMatchObject({
          driverId: B,
          taskId: mirrorOrderId,
          assignmentId: `${mirrorOrderId}:1`,
        });
      } finally {
        await database.query(
          "DELETE FROM ops.phase1_forwarded_orders WHERE mirror_order_id = $1",
          [mirrorOrderId],
        );
        for (const item of databases.splice(0)) await item.onModuleDestroy();
      }
    });

    it("keeps committed same-request replay read-only and retries a rolled-back newer event without re-pushing", async () => {
      const mirrorOrderId = randomUUID();
      const first = await replica();
      const second = await replica();
      const { repository, database } = first;
      try {
        await repository.persistChanges({
          forwardedOrders: [
            seedOrder({ mirrorOrderId, externalOrderId: mirrorOrderId }),
          ],
        });
        await first.forwarder.onModuleInit();
        await second.forwarder.onModuleInit();
        await first.forwarder.relayDriverAccept(mirrorOrderId, { driverId: A });

        await first.forwarder.syncNativeStatus(
          mirrorOrderId,
          {
            nativeStatus: "cancelled_by_platform",
            payload: {
              providerSequence: 1,
              settlementReference: "SIM-keep",
            },
          },
          "pg-req-1",
        );
        await vi.waitFor(() => expect(pushes).toHaveLength(1));
        const committedRow =
          await second.repository.findOrderByMirrorId(mirrorOrderId);
        expect(committedRow).toBeTruthy();
        const committedUpdatedAt = committedRow!.updatedAt;

        await expect(
          second.forwarder.syncNativeStatus(
            mirrorOrderId,
            {
              nativeStatus: "cancelled_by_platform",
              payload: {
                providerSequence: 1,
                settlementReference: "SIM-keep",
              },
            },
            "pg-req-1",
          ),
        ).resolves.toMatchObject({
          status: "cancelled_by_platform",
          authoritativeSnapshot: expect.objectContaining({
            settlementReference: "SIM-keep",
          }),
        });
        const afterReplay =
          await second.repository.findOrderByMirrorId(mirrorOrderId);
        expect(afterReplay!.updatedAt).toBe(committedUpdatedAt);
        expect(afterReplay!.authoritativeSnapshot).toMatchObject({
          settlementReference: "SIM-keep",
        });
        expect(pushes).toHaveLength(1);

        await first.forwarder.reportSyncFailure(mirrorOrderId, {
          errorCode: "SIM_NEW",
          errorMessage: "independent issue",
          retryable: true,
        });
        const afterFailure =
          await second.repository.findOrderByMirrorId(mirrorOrderId);
        const independentJobId =
          afterFailure!.reconciliationJob!.reconciliationJobId;
        expect(afterFailure!.status).toBe("sync_failed");
        expect(afterFailure!.reconciliationJob?.status).toBe("queued");

        await expect(
          second.forwarder.syncNativeStatus(
            mirrorOrderId,
            {
              nativeStatus: "cancelled_by_platform",
              payload: {
                providerSequence: 1,
                settlementReference: "SIM-keep",
              },
            },
            "pg-req-1",
          ),
        ).rejects.toMatchObject({ code: "FORWARDED_ORDER_ALREADY_RESOLVED" });
        const afterReplayOverJob =
          await second.repository.findOrderByMirrorId(mirrorOrderId);
        expect(afterReplayOverJob!.status).toBe("sync_failed");
        expect(afterReplayOverJob!.reconciliationJob).toMatchObject({
          reconciliationJobId: independentJobId,
          status: "queued",
        });
        expect(pushes).toHaveLength(1);

        const origPersist = second.repository.persistChanges.bind(
          second.repository,
        );
        let failedOnce = false;
        const persistSpy = vi
          .spyOn(second.repository, "persistChanges")
          .mockImplementation(async (changes, executor) => {
            if (
              !failedOnce &&
              changes.forwardedOrders?.some(
                (order) => order.status === "cancelled_by_platform",
              )
            ) {
              failedOnce = true;
              throw new Error("simulated pg write failure");
            }
            return origPersist(changes, executor);
          });
        await expect(
          second.forwarder.syncNativeStatus(
            mirrorOrderId,
            {
              nativeStatus: "cancelled_by_platform",
              payload: {
                providerSequence: 2,
                settlementReference: "SIM-v2",
              },
            },
            "pg-req-2",
          ),
        ).rejects.toMatchObject({
          code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
        });
        persistSpy.mockRestore();

        const afterFault =
          await second.repository.findOrderByMirrorId(mirrorOrderId);
        expect(afterFault!.status).toBe("sync_failed");
        expect(pushes).toHaveLength(1);

        await expect(
          second.forwarder.syncNativeStatus(
            mirrorOrderId,
            {
              nativeStatus: "cancelled_by_platform",
              payload: {
                providerSequence: 2,
                settlementReference: "SIM-v2",
              },
            },
            "pg-req-2",
          ),
        ).resolves.toMatchObject({
          status: "cancelled_by_platform",
          authoritativeSnapshot: expect.objectContaining({
            providerSequence: 2,
            settlementReference: "SIM-v2",
          }),
        });
        const afterRetry =
          await second.repository.findOrderByMirrorId(mirrorOrderId);
        expect(afterRetry!.status).toBe("cancelled_by_platform");
        expect(afterRetry!.authoritativeSnapshot).toMatchObject({
          providerSequence: 2,
          settlementReference: "SIM-v2",
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(pushes).toHaveLength(1);
        expect(pushes[0]!.driverId).toBe(A);
      } finally {
        await database.query(
          "DELETE FROM ops.phase1_forwarded_orders WHERE mirror_order_id = $1",
          [mirrorOrderId],
        );
        for (const item of databases.splice(0)) await item.onModuleDestroy();
      }
    }, 20_000);
  },
);
