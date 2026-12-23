import "reflect-metadata";
import { randomUUID } from "node:crypto";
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
    { provide: RegulatoryRegistryService, useValue: {} },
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
      push,
      audit: app.get(AuditNotificationService),
      send: vi.spyOn(push, "sendUrgentInstruction"),
    };
  }
  type Replica = Awaited<ReturnType<typeof boot>>;

  const sync = (
    replica: Replica,
    nativeStatus: string,
    payload?: Record<string, unknown>,
  ) =>
    replica.forwarder.syncNativeStatus(
      ORDER_ID,
      { nativeStatus, ...(payload ? { payload } : {}) },
      "req-sync",
    );

  /** Lets every background send reach its end before a negative assertion. */
  async function settle(...replicas: Replica[]) {
    for (let i = 0; i < 5; i += 1)
      await new Promise((resolve) => setImmediate(resolve));
    const settled = await Promise.allSettled(
      replicas.flatMap(({ send }) =>
        send.mock.results.map((item) => item.value),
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
    expect(db().log).toEqual(["ROLLBACK"]);
    expect(db().order.status).toBe("sync_failed");
    expect(replica.send).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    await sync(replica, "cancelled_by_platform");
    await settle(replica);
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

  it("does not push again when a replay rolls back and is retried", async () => {
    const first = await boot(acceptPending());
    await sync(first, "cancelled_by_platform");
    await settle(first);

    const replica = await boot();
    for (let round = 0; round < 2; round += 1) {
      db().failCommits = 1;
      await expect(
        sync(replica, "cancelled_by_platform"),
      ).rejects.toMatchObject({ code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN" });
      expect(db().order.status).toBe("sync_failed");
    }
    await sync(replica, "cancelled_by_platform");
    await settle(first, replica);
    expect(db().order.status).toBe("cancelled_by_platform");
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
});

// Needs the migrated database that hosted CI `product_api_unit` provides.
// Proves what the fake above can only assume: the row lock, the conditional
// upsert and the JSON round trip, with claims written by the real accept flow.
describe.skipIf(!REAL_DATABASE_URL)(
  "forwarded order push against real PostgreSQL",
  () => {
    const databases: DatabaseService[] = [];
    let pushes: Array<{ driverId: string; sent: any; latest: any }>;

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
        {} as never,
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
          } as never,
          repository,
        ),
      );
      return { forwarder, repository, database, adapter };
    }

    beforeEach(() => {
      pushes = [];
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
  },
);
