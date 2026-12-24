import "reflect-metadata";
import { Module, type INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import {
  PLATFORM_CODE_FORWARDER_SANDBOX,
  type ForwardedOrderRecord,
} from "@drts/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DatabaseModule } from "../../src/common/db";
import { AuditNotificationModule } from "../../src/modules/audit-notification/audit-notification.module";
import { DriverProfileModule } from "../../src/modules/driver-profile/driver-profile.module";
import {
  DRIVER_PUSH_FCM_ENABLED_ENV,
  DRIVER_PUSH_FCM_PROJECT_ID_ENV,
} from "../../src/modules/driver-profile/driver-push.provider";
import { DriverPushService } from "../../src/modules/driver-profile/driver-push.service";
import { ForwarderModule } from "../../src/modules/forwarder/forwarder.module";
import { ForwarderService } from "../../src/modules/forwarder/forwarder.service";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";

const ORDER_ID = "fwd-push-close-001";
const EXTERNAL_ID = "ext-push-close-001";
const DRIVER_ID = "driver-push-close-a";
const minuteAgo = () => new Date(Date.now() - 60_000).toISOString();

function seedOrder(
  patch: Partial<ForwardedOrderRecord> = {},
): ForwardedOrderRecord {
  const at = minuteAgo();
  return {
    mirrorOrderId: ORDER_ID,
    platformCode: PLATFORM_CODE_FORWARDER_SANDBOX,
    externalOrderId: EXTERNAL_ID,
    orderDomain: "forwarded",
    dispatchSemantics: "forwarder_broadcast",
    status: "accept_pending",
    candidateDriverIds: [DRIVER_ID],
    acceptedDriverId: DRIVER_ID,
    lastNativeStatus: null,
    payload: { serviceBucket: "standard_taxi" },
    authoritativeSnapshot: {},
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

const queuedJob = (): NonNullable<ForwardedOrderRecord["reconciliationJob"]> => ({
  reconciliationJobId: "FWD-REC-close-001",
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

const result = (rows: unknown[], rowCount = rows.length) => ({ rows, rowCount });

const fake = vi.hoisted(() => ({
  committed: new Map<string, ForwardedOrderRecord>(),
}));

vi.mock("pg", () => {
  class Pool {
    async query(sql: string, values: readonly any[] = []) {
      return this.run(fake.committed, sql, values);
    }
    async connect() {
      let pending = new Map<string, ForwardedOrderRecord>();
      return {
        query: async (sql: string, values: readonly any[] = []) => {
          if (sql === "BEGIN") {
            pending = new Map();
            return result([]);
          }
          if (sql === "ROLLBACK") return result([]);
          if (sql === "COMMIT") {
            for (const [id, order] of pending) fake.committed.set(id, order);
            return result([]);
          }
          return this.run(pending, sql, values);
        },
        release: () => undefined,
      };
    }
    run(
      store: Map<string, ForwardedOrderRecord>,
      sql: string,
      values: readonly any[],
    ) {
      const read = (id: string) => store.get(id) ?? fake.committed.get(id);
      if (sql.includes("INSERT INTO ops.phase1_forwarded_orders")) {
        const next = JSON.parse(values[6]) as ForwardedOrderRecord;
        const current = read(next.mirrorOrderId);
        if (current && current.updatedAt > next.updatedAt) return result([]);
        store.set(next.mirrorOrderId, next);
        return result([], 1);
      }
      if (sql.includes("FROM ops.phase1_forwarded_orders")) {
        const rows = [...fake.committed.keys()]
          .map((id) => read(id)!)
          .filter(
            (order) =>
              !values.length ||
              (sql.includes("mirror_order_id = $1")
                ? order.mirrorOrderId === values[0]
                : order.platformCode === values[0] &&
                  order.externalOrderId === values[1]),
          );
        return result(rows.map((r) => ({ record: structuredClone(r) })));
      }
      if (sql.includes("INSERT INTO ops.phase1_adapter_health")) {
        return result([], 1);
      }
      if (sql.includes("FROM ops.phase1_driver_profiles")) {
        const now = new Date().toISOString();
        return result([
          {
            record: {
              driverId: DRIVER_ID,
              name: DRIVER_ID,
              deviceBindings: [
                {
                  bindingId: `binding-${DRIVER_ID}`,
                  deviceId: `device-${DRIVER_ID}`,
                  deviceLabel: "phone",
                  status: "active",
                  issuedAt: now,
                  refreshedAt: now,
                  revokedAt: null,
                },
              ],
              updatedAt: now,
            },
          },
        ]);
      }
      if (sql.includes("FROM iam.driver_push_device_targets")) {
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
      }
      return result([]);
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

@Module({
  imports: [DatabaseModule, AuditNotificationModule, DriverProfileModule],
  providers: [
    ...Reflect.getMetadata("providers", ForwarderModule),
    { provide: RegulatoryRegistryService, useValue: {} },
    { provide: OwnedMobilityService, useValue: ownedMobility },
  ],
})
class ForwarderClosureTestModule {}

describe("DRIVER-PUSH-NOTIFICATION-CODE-20261209-DEV-12 forwarder task closure on push fault", () => {
  const apps: INestApplicationContext[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  let fcmPosts: unknown[];
  let fcmResponse: () => Response | Promise<Response>;

  async function boot(seed: ForwardedOrderRecord) {
    fake.committed.set(seed.mirrorOrderId, seed);
    const app = await NestFactory.createApplicationContext(
      ForwarderClosureTestModule,
      { logger: false, abortOnError: false },
    );
    apps.push(app);
    const push = app.get(DriverPushService);
    return {
      forwarder: app.get(ForwarderService),
      send: vi.spyOn(push, "sendUrgentInstruction"),
    };
  }

  async function settle(send: ReturnType<typeof vi.spyOn>) {
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await Promise.allSettled(send.mock.results.map((r) => r.value));
    await new Promise((resolve) => setImmediate(resolve));
  }

  beforeEach(() => {
    fake.committed.clear();
    fcmPosts = [];
    fcmResponse = () =>
      Response.json({ name: "projects/drts-driver-test/messages/msg-001" });
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
    ownedMobility.cancelForwarderTasks.mockReset().mockResolvedValue([]);
    vi.stubEnv("DATABASE_URL", "postgresql://fake.invalid/unit");
    vi.stubEnv(DRIVER_PUSH_FCM_ENABLED_ENV, "true");
    vi.stubEnv(DRIVER_PUSH_FCM_PROJECT_ID_ENV, "drts-driver-test");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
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
        fcmPosts.push(input);
        return fcmResponse();
      }),
    );
  });

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
    process.off("unhandledRejection", onUnhandled);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(["cancelled_by_platform", "lost_race"] as const)(
    "closes linked driver tasks on syncNativeStatus(%s) when FCM rejects",
    async (terminal) => {
      fcmResponse = () => Promise.reject(new Error("socket closed"));
      const { forwarder, send } = await boot(seedOrder());

      const response = await forwarder.syncNativeStatus(
        ORDER_ID,
        { nativeStatus: terminal },
        "req-sync-fault",
      );
      expect(response.status).toBe(terminal);
      expect(ownedMobility.cancelForwarderTasks).toHaveBeenCalledTimes(1);
      expect(ownedMobility.cancelForwarderTasks).toHaveBeenCalledWith(
        ORDER_ID,
        terminal,
        "req-sync-fault",
      );
      await settle(send);
      expect(send).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    },
  );

  it.each(["cancelled_by_platform", "lost_race"] as const)(
    "closes linked driver tasks without waiting when FCM hangs on syncNativeStatus(%s)",
    async (terminal) => {
      let release!: (response: Response) => void;
      fcmResponse = () => new Promise((resolve) => (release = resolve));
      const { forwarder, send } = await boot(seedOrder());

      const response = await forwarder.syncNativeStatus(
        ORDER_ID,
        { nativeStatus: terminal },
        "req-sync-hang",
      );
      expect(response.status).toBe(terminal);
      expect(ownedMobility.cancelForwarderTasks).toHaveBeenCalledTimes(1);
      expect(ownedMobility.cancelForwarderTasks).toHaveBeenCalledWith(
        ORDER_ID,
        terminal,
        "req-sync-hang",
      );
      await vi.waitFor(() => expect(fcmPosts).toHaveLength(1));
      release(new Response("{}", { status: 503 }));
      await settle(send);
      expect(unhandled).toEqual([]);
    },
  );

  it.each(["cancelled_by_platform", "lost_race"] as const)(
    "closes linked driver tasks on completeReconciliation(%s) when FCM rejects or hangs",
    async (terminal) => {
      let release!: (response: Response) => void;
      fcmResponse = () => new Promise((resolve) => (release = resolve));
      const { forwarder, send } = await boot(
        seedOrder({ status: "sync_failed", reconciliationJob: queuedJob() }),
      );

      const response = await forwarder.completeReconciliation(
        ORDER_ID,
        { nativeStatus: terminal, mismatchCount: 1, notes: "reconcile hang" },
        "req-rec-hang",
      );
      expect(response.status).toBe(terminal);
      expect(ownedMobility.cancelForwarderTasks).toHaveBeenCalledTimes(1);
      expect(ownedMobility.cancelForwarderTasks).toHaveBeenCalledWith(
        ORDER_ID,
        terminal,
        "req-rec-hang",
      );
      await vi.waitFor(() => expect(fcmPosts).toHaveLength(1));
      release(Promise.reject(new Error("timeout")) as unknown as Response);
      await settle(send);
      expect(send).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    },
  );
});
