/**
 * DEV-FIX-42B616105B5429B3 on PostgreSQL. A reservation left without a driver
 * after its hold was released must commit the no-supply outcome, or commit
 * nothing at all.
 *
 * Every file in infra/migrations is applied to a disposable database. The
 * owned-mobility service, repository, autonomous executor and voice projection
 * are the production ones. Only the supply lookup and the clock are synthetic;
 * no dispatch radius, push, PBX or shared environment is exercised.
 */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type {
  DispatchJobRecord,
  DispatchTraceLogRecord,
  OwnedOrderRecord,
} from "@drts/contracts";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { VoiceDispatchProjectionService } from "../../../apps/api/src/modules/voice-booking/voice-dispatch-projection.service";
import { buildOrderFixture } from "../../../apps/api/tests/integration/voice-order-fixture";

const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;
const { Pool } = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
)("pg") as typeof import("pg");
const migrations = new URL("../../../infra/migrations/", import.meta.url);

const MINUTE = 60_000;
// enterprise_dispatch confirms 30 minutes before pickup.
const BEFORE_WINDOW = 180 * MINUTE;
const INSIDE_WINDOW = 20 * MINUTE;
const LAPSE = 60 * MINUTE;
const TABLES = [
  "phase1_owned_orders",
  "phase1_dispatch_jobs",
  "phase1_dispatch_assignments",
  "phase1_driver_tasks",
  "phase1_dispatch_attempts",
  "phase1_dispatch_trace_logs",
  "dispatch_resource_reservations",
] as const;

type Candidate = {
  driverId: string;
  vehicleId: string;
  etaMinutes: number;
  operatingArea: string;
  serviceBuckets: string[];
};

describe.skipIf(!connectionString)(
  "reservation left without a driver on PostgreSQL",
  () => {
    const databaseName = `r03_hold_${randomUUID().replaceAll("-", "")}`;
    let admin: InstanceType<typeof Pool>;
    let pool: InstanceType<typeof Pool>;
    let database: DatabaseService;
    let created = false;
    const services: OwnedMobilityService[] = [];

    beforeAll(async () => {
      admin = new Pool({ connectionString });
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const url = new URL(connectionString!);
      url.pathname = `/${databaseName}`;
      pool = new Pool({ connectionString: url.toString(), max: 8 });
      const files = (await readdir(migrations))
        .filter((name) => /^V.*\.sql$/.test(name))
        .sort();
      for (const name of files) {
        try {
          await pool.query(await readFile(new URL(name, migrations), "utf8"));
        } catch (cause) {
          throw new Error(`Migration failed: ${name}`, { cause });
        }
      }
      database = {
        isEnabled: () => true,
        query: pool.query.bind(pool),
        connect: pool.connect.bind(pool),
      } as unknown as DatabaseService;
    }, 180_000);

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
    });
    afterEach(async () => {
      vi.useRealTimers();
      for (const service of services.splice(0)) await service.onModuleDestroy();
    }, 30_000);
    afterAll(async () => {
      await pool?.end();
      if (created) await admin.query(`DROP DATABASE ${databaseName}`);
      await admin?.end();
    }, 30_000);

    const candidate = (): Candidate => ({
      driverId: `driver-${randomUUID()}`,
      vehicleId: `vehicle-${randomUUID()}`,
      etaMinutes: 5,
      operatingArea: "taipei",
      serviceBuckets: ["standard_taxi"],
    });

    /** One API instance: its own cache, the shared database. */
    async function instance(supply: Candidate[], orderId: string) {
      const repository = new OwnedMobilityRepository(database);
      const service = new OwnedMobilityService(
        {
          prepareMatchingSuppressions: () => undefined,
          assertCurrentMatchingSuppressionClear: () => undefined,
          getEligibleCandidates: () => [...supply],
          getVehicleDispatchability: () => true,
          getDriverAvailability: () => true,
          getVehicleLicenseType: () => null,
          getVehiclePassengerDisclosureProfile: () => null,
          getDriverPublicRegistrationCredential: () => null,
          listVehicles: () => [],
          listDrivers: () => [],
        } as never,
        new AuditNotificationService(),
        {
          registerRecordingAttachmentListener: () => undefined,
          registerRecordingStateChangeListener: () => undefined,
        } as never,
        new OwnedMobilityTaskEventsService(new EventEmitter() as never),
        undefined,
        repository,
      );
      services.push(service);
      await service.prepareOrderAction({ orderId });
      return service;
    }

    async function setup(untilPickup: number, minPhotoCount = 0) {
      const orderId = `r03-hold-${randomUUID()}`;
      const start = Date.now() + untilPickup;
      const repository = new OwnedMobilityRepository(database);
      await repository.withTransaction((tx) =>
        repository.insertVoiceOrder(
          tx,
          buildOrderFixture({
            orderId,
            dispatchSemantics: "reservation",
            businessDispatchSubtype: "enterprise_dispatch",
            reservationWindowStart: new Date(start).toISOString(),
            reservationWindowEnd: new Date(start + 30 * MINUTE).toISOString(),
            reservationHoldStatus: "requested",
            reservationHoldId: randomUUID(),
            reservationHoldExpiresAt: new Date(start).toISOString(),
            proofRequirements: {
              minPhotoCount,
              signoffRequired: false,
              expenseProofRequired: false,
            },
          }),
        ),
      );
      const driver = candidate();
      const supply = [driver];
      const service = await instance(supply, orderId);
      return { orderId, driver, supply, service };
    }

    /** Raw rows, so nothing the service caches can hide a missing write. */
    async function rows(orderId: string) {
      const result = {} as Record<
        (typeof TABLES)[number],
        Record<string, unknown>[]
      >;
      for (const table of TABLES) {
        const { rows: found } = await pool.query<{
          row: Record<string, unknown>;
        }>(
          `SELECT to_jsonb(t) AS row FROM ops.${table} t
            WHERE order_id = $1 ORDER BY to_jsonb(t)::text`,
          [orderId],
        );
        result[table] = found.map((item) => item.row);
      }
      return result;
    }
    async function saved(orderId: string) {
      const all = await rows(orderId);
      const records = <T>(table: (typeof TABLES)[number]) =>
        all[table].map((row) => row.record as T);
      const traces = records<DispatchTraceLogRecord>(
        "phase1_dispatch_trace_logs",
      );
      return {
        status: all.phase1_owned_orders[0]!.status,
        order: records<OwnedOrderRecord>("phase1_owned_orders")[0]!,
        jobs: records<DispatchJobRecord>("phase1_dispatch_jobs"),
        traces,
        events: (name: string) =>
          traces.filter((trace) => trace.eventType === name),
        heldResources: all.dispatch_resource_reservations.filter((row) =>
          ["held", "occupied"].includes(String(row.status)),
        ).length,
      };
    }

    async function offer(service: OwnedMobilityService, orderId: string) {
      const result = await service.executeAutoDispatch(orderId);
      expect(result.status).toBe("offered");
      const now = await saved(orderId);
      expect(now.order).toMatchObject({
        status: "assigned",
        reservationHoldStatus: "released",
      });
      expect(now.heldResources).toBe(2);
      return { taskId: result.taskId!, jobId: result.dispatchJobId };
    }
    async function assignByHand(
      service: OwnedMobilityService,
      orderId: string,
      driver: Candidate,
    ) {
      const job = await service.dispatchOrder(orderId, { mode: "auto" });
      const assignment = await service.assignDispatch({
        dispatchJobId: job.dispatchJobId,
        driverId: driver.driverId,
        vehicleId: driver.vehicleId,
      });
      expect((await saved(orderId)).order.reservationHoldStatus).toBe(
        "released",
      );
      return assignment as { taskId: string; assignmentId: string };
    }

    async function expectQueued(orderId: string) {
      const now = await saved(orderId);
      expect(now.status).toBe("redispatch_required");
      expect(now.order).toMatchObject({
        status: "redispatch_required",
        reservationHoldStatus: "redispatch_queue",
        exceptionHold: null,
      });
      const [job, ...others] = now.jobs.filter(
        (item) => item.status !== "closed",
      );
      expect(others).toEqual([]);
      expect(job!.status).toBe("queued");
      expect(now.events("dispatch.failed").map((row) => row.details)).toEqual([
        { dispatchJobId: job!.dispatchJobId, reasonCode: "no_eligible_supply" },
      ]);
      expect(now.events("queue.entry.created")).toHaveLength(1);
      expect(now.heldResources).toBe(0);
      await expect(project(orderId)).resolves.toMatchObject({
        projection: "retrying",
        driverId: null,
      });
    }
    async function expectHeld(orderId: string) {
      const now = await saved(orderId);
      const [job, ...others] = now.jobs.filter(
        (item) => item.status !== "closed",
      );
      expect(others).toEqual([]);
      expect(job!.status).toBe("failed");
      expect(now.status).toBe("exception_hold");
      expect(now.order).toMatchObject({
        status: "exception_hold",
        reservationHoldStatus: "exception_hold",
        exceptionHold: {
          reasonCode: "no_eligible_supply",
          dispatchJobId: job!.dispatchJobId,
        },
      });
      expect(now.events("dispatch.failed")).toHaveLength(1);
      expect(now.events("order.exception_hold")).toHaveLength(1);
      expect(now.heldResources).toBe(0);
      await expect(project(orderId)).resolves.toMatchObject({
        projection: "manual_intervention",
        driverId: null,
      });
    }
    const project = (orderId: string) =>
      new VoiceDispatchProjectionService(
        undefined,
        new OwnedMobilityRepository(database),
      ).projectDispatch(orderId);

    const windows = [
      ["before the confirmation window", BEFORE_WINDOW, expectQueued],
      ["inside the confirmation window", INSIDE_WINDOW, expectHeld],
    ] as const;

    describe.each(windows)("%s", (_label, untilPickup, expectOutcome) => {
      it("autonomous rejection", async () => {
        const { orderId, service } = await setup(untilPickup);
        const { taskId } = await offer(service, orderId);
        await service.rejectDriverTask(taskId, { reasonCode: "too_far" });
        await expectOutcome(orderId);
        expect((await saved(orderId)).events("driver.rejected")).toHaveLength(
          1,
        );
      });

      it("autonomous acceptance timeout found by the sweep", async () => {
        const { orderId, service } = await setup(untilPickup + LAPSE);
        await offer(service, orderId);
        const later = new Date(Date.now() + LAPSE);
        vi.setSystemTime(later);
        await expect(
          service.runDispatchSchedulerSweep(later),
        ).resolves.toMatchObject({ acceptanceTimeouts: 1, failures: 0 });
        await expectOutcome(orderId);
      });

      it("operator redispatch after a rejection", async () => {
        const { orderId, service, supply, driver } = await setup(untilPickup);
        const { taskId } = await assignByHand(service, orderId, driver);
        await service.rejectDriverTask(taskId, { reasonCode: "too_far" });
        supply.length = 0;
        await service.redispatchOrder(orderId, {
          reasonCode: "operator_redispatch",
          operatorId: "ops-1",
        });
        await expectOutcome(orderId);
      });

      it("operator redispatch after an acceptance timeout", async () => {
        const { orderId, service, supply, driver } = await setup(
          untilPickup + LAPSE,
        );
        const { assignmentId } = await assignByHand(service, orderId, driver);
        vi.setSystemTime(Date.now() + LAPSE);
        await expect(
          service.handleDispatchTimeout(
            orderId,
            "acceptance_timeout",
            undefined,
            { targetAssignmentId: assignmentId },
          ),
        ).resolves.toMatchObject({ status: "dispatch_timeout" });
        supply.length = 0;
        await service.redispatchOrder(orderId, {
          reasonCode: "operator_redispatch",
        });
        await expectOutcome(orderId);
      });

      it.each(["rejected", "lapsed"] as const)(
        "an order stuck before the repair by a %s offer, picked up by a new instance",
        async (cause) => {
          const { orderId, service } = await setup(untilPickup + LAPSE);
          const { taskId, jobId } = await offer(service, orderId);
          vi.setSystemTime(Date.now() + LAPSE);
          // The offer closed and committed; the next round threw and saved
          // nothing. This is what production holds for these orders.
          if (cause === "rejected") {
            await service.applyDriverRejection(taskId, {
              reasonCode: "too_far",
            });
          } else {
            const open = service.getActiveDispatchAssignmentForOrder(orderId)!;
            await service.handleDispatchTimeout(
              orderId,
              "acceptance_timeout",
              undefined,
              {
                targetAssignmentId: open.assignmentId,
                retryOffer: {
                  orderId,
                  targetJobId: jobId!,
                  targetAssignmentId: open.assignmentId,
                  round: open.assignmentVersion!,
                  assignmentVersion: open.assignmentVersion!,
                  acceptanceDeadline: open.acceptanceDeadline!,
                },
              },
            );
          }
          const stuck = await saved(orderId);
          expect(stuck.order).toMatchObject({
            status: "redispatch_required",
            reservationHoldStatus: "released",
          });
          expect(stuck.jobs.map((job) => job.status)).toEqual([
            cause === "rejected" ? "assigned" : "matching",
          ]);

          const restarted = await instance([], orderId);
          await restarted.redispatchOrder(orderId, {
            reasonCode: "operator_redispatch",
          });
          await expectOutcome(orderId);
        },
      );

      it("replays of the exhausted round write nothing", async () => {
        const { orderId, service, driver } = await setup(untilPickup);
        const { taskId, jobId } = await offer(service, orderId);
        await service.applyDriverRejection(taskId, { reasonCode: "too_far" });
        const stale = await instance([], orderId);
        await service
          .getAutonomousDispatchExecutor()
          .executeOfferRound(orderId, {
            round: 2,
            excludedDriverIds: [driver.driverId],
          });
        await expectOutcome(orderId);
        const before = await rows(orderId);

        vi.setSystemTime(Date.now() + MINUTE);
        const again = (peer: OwnedMobilityService) =>
          peer.completeAutonomousNoSupply(
            orderId,
            jobId,
            "no_eligible_candidate",
          );
        await again(service);
        await again(await instance([], orderId));
        // This instance still believes the round is open.
        await expect(again(stale)).rejects.toMatchObject({
          code: "DISPATCH_ROUND_SUPERSEDED",
        });
        expect(await rows(orderId)).toEqual(before);
      });

      it.each(["autonomous", "operator"] as const)(
        "%s: a failed write leaves nothing behind and can be retried",
        async (path) => {
          const { orderId, service, supply } = await setup(untilPickup);
          const { taskId, jobId } = await offer(service, orderId);
          await service.applyDriverRejection(taskId, { reasonCode: "too_far" });
          supply.length = 0;
          const before = await rows(orderId);
          const run = (peer: OwnedMobilityService) =>
            path === "autonomous"
              ? peer.completeAutonomousNoSupply(
                  orderId,
                  jobId,
                  "no_eligible_candidate",
                )
              : peer.redispatchOrder(orderId, { reasonCode: "operator" });

          // PostgreSQL refuses the trace, which is written after the order
          // and the job in the same transaction.
          const fault = `r03_fault_${randomUUID().replaceAll("-", "")}`;
          await pool.query(`
            CREATE FUNCTION ops.${fault}() RETURNS trigger LANGUAGE plpgsql AS
            $$ BEGIN
              IF (SELECT record->>'reservationHoldStatus'
                    FROM ops.phase1_owned_orders
                   WHERE order_id = NEW.order_id) = 'released' THEN
                RAISE EXCEPTION 'order was not written first';
              END IF;
              RAISE EXCEPTION 'injected trace fault';
            END $$;
            CREATE TRIGGER ${fault} BEFORE INSERT
              ON ops.phase1_dispatch_trace_logs FOR EACH ROW
              WHEN (NEW.order_id = '${orderId}'
                AND NEW.event_type = 'dispatch.failed')
              EXECUTE FUNCTION ops.${fault}();`);
          try {
            await expect(run(service)).rejects.toThrow("injected trace fault");
            expect(await rows(orderId)).toEqual(before);
            expect(service.getOrder(orderId)).toMatchObject({
              status: "redispatch_required",
              reservationHoldStatus: "released",
            });
          } finally {
            await pool.query(`DROP FUNCTION ops.${fault}() CASCADE`);
          }
          await run(service);
          await expectOutcome(orderId);
        },
      );
    });

    it("assigns the next driver from the queue and releases the hold again", async () => {
      const { orderId, service, supply } = await setup(BEFORE_WINDOW);
      const { taskId } = await offer(service, orderId);
      await service.rejectDriverTask(taskId, { reasonCode: "too_far" });
      await expectQueued(orderId);

      const next = candidate();
      supply.splice(0, supply.length, next);
      const job = await service.redispatchOrder(orderId, {
        reasonCode: "operator_redispatch",
      });
      expect((await saved(orderId)).order).toMatchObject({
        status: "preassigned",
        reservationHoldStatus: "requested",
      });
      await service.assignDispatch({
        dispatchJobId: job.dispatchJobId,
        driverId: next.driverId,
        vehicleId: next.vehicleId,
      });

      const now = await saved(orderId);
      expect(now.order).toMatchObject({
        status: "assigned",
        reservationHoldStatus: "released",
      });
      expect(now.events("reservation.hold.released")).toHaveLength(2);
      expect(now.heldResources).toBe(2);
    });

    it.each(
      windows.flatMap(([label, untilPickup]) =>
        (["cancelled", "completed", "proof_pending"] as const).map(
          (status) => [status, label, untilPickup] as const,
        ),
      ),
    )("a %s order is never reopened, %s", async (status, _label, until) => {
      const { orderId, service, supply } = await setup(
        until,
        status === "proof_pending" ? 1 : 0,
      );
      const { taskId, jobId } = await offer(service, orderId);
      if (status === "cancelled") {
        await service.cancelOwnedOrder(
          orderId,
          { reason: "passenger_requested" },
          undefined,
          { systemBypassCancelableCheck: true },
        );
      } else {
        const at = new Date().toISOString();
        await service.acceptDriverTask(taskId, { acceptedAt: at });
        await service.departDriverTask(taskId, { departedAt: at });
        await service.arrivedPickup(taskId, { arrivedAt: at });
        await service.startDriverTask(taskId, { startedAt: at });
        const completing = service.completeDriverTask(taskId, {
          completedAt: at,
          actualDistanceKm: 1,
          actualDurationSec: 60,
        });
        if (status === "proof_pending")
          await expect(completing).rejects.toMatchObject({
            code: "MIN_PHOTO_COUNT_NOT_MET",
          });
        else await completing;
      }
      supply.length = 0;
      const before = await rows(orderId);
      expect(before.phase1_owned_orders[0]).toMatchObject({
        status,
        record: { reservationHoldStatus: "released" },
      });

      // One instance never saw the order close, the other just loaded it.
      for (const peer of [service, await instance([], orderId)]) {
        await expect(
          peer.redispatchOrder(orderId, { reasonCode: "operator" }),
        ).rejects.toMatchObject({ code: "ORDER_NOT_READY_FOR_DISPATCH" });
        await expect(
          Promise.resolve().then(() =>
            peer.completeAutonomousNoSupply(
              orderId,
              jobId,
              "no_eligible_candidate",
            ),
          ),
        ).rejects.toMatchObject({ code: "DISPATCH_ROUND_SUPERSEDED" });
        await expect(
          peer.handleDispatchTimeout(orderId, "matching_timeout"),
        ).resolves.toMatchObject({ escalationAction: "superseded" });
        await peer.runDispatchSchedulerSweep(new Date(Date.now() + LAPSE));
        expect(await rows(orderId)).toEqual(before);
      }
    });

    const activeStatuses = [
      "driver_accepted",
      "enroute_pickup",
      "arrived_pickup",
      "on_trip",
    ] as const;

    async function advanceTo(
      service: OwnedMobilityService,
      taskId: string,
      status: (typeof activeStatuses)[number],
    ) {
      const at = new Date().toISOString();
      await service.acceptDriverTask(taskId, { acceptedAt: at });
      if (status !== "driver_accepted") {
        await service.departDriverTask(taskId, { departedAt: at });
      }
      if (status === "arrived_pickup" || status === "on_trip") {
        await service.arrivedPickup(taskId, { arrivedAt: at });
      }
      if (status === "on_trip") {
        await service.startDriverTask(taskId, { startedAt: at });
      }
    }

    it.each(
      windows.flatMap(([label, untilPickup]) =>
        activeStatuses.map((status) => [status, label, untilPickup] as const),
      ),
    )(
      "an active-trip %s reservation refuses no-supply redispatch, %s",
      async (status, _label, until) => {
        const { orderId, service, supply } = await setup(until);
        const { taskId } = await offer(service, orderId);
        await advanceTo(service, taskId, status);
        const started = await saved(orderId);
        expect(started.order).toMatchObject({
          status,
          reservationHoldStatus: "released",
        });
        expect(started.heldResources).toBe(2);

        supply.length = 0;
        const before = await rows(orderId);

        for (const peer of [service, await instance([], orderId)]) {
          await expect(
            peer.redispatchOrder(orderId, { reasonCode: "operator" }),
          ).rejects.toMatchObject({ code: "ORDER_NOT_READY_FOR_DISPATCH" });
          expect(await rows(orderId)).toEqual(before);
          expect(peer.getOrder(orderId)).toMatchObject({
            status,
            reservationHoldStatus: "released",
          });
        }
      },
    );

    it("still redispatches an on_trip reservation when another driver is eligible", async () => {
      const { orderId, service, supply } = await setup(INSIDE_WINDOW);
      const { taskId } = await offer(service, orderId);
      await advanceTo(service, taskId, "on_trip");
      const next = candidate();
      supply.splice(0, supply.length, next);

      const job = await service.redispatchOrder(orderId, {
        reasonCode: "operator",
      });

      expect(job.status).toBe("reserved");
      const now = await saved(orderId);
      expect(now.order).toMatchObject({
        status: "preassigned",
        reservationHoldStatus: "released",
      });
      const all = await rows(orderId);
      expect(
        all.phase1_driver_tasks.find(
          (row) => (row.record as { taskId: string }).taskId === taskId,
        )?.record,
      ).toMatchObject({ status: "cancelled" });
      expect(
        all.phase1_dispatch_assignments.map(
          (row) => (row.record as { status: string }).status,
        ),
      ).toEqual(["cancelled"]);
      expect(now.heldResources).toBe(0);
    });

    it.each(
      windows.flatMap(([label, untilPickup]) =>
        activeStatuses.map((status) => [status, label, untilPickup] as const),
      ),
    )(
      "an active-trip %s reservation refuses redispatch when only the current driver is eligible, %s",
      async (status, _label, until) => {
        const { orderId, driver, service, supply } = await setup(until);
        const { taskId } = await offer(service, orderId);
        await advanceTo(service, taskId, status);
        const started = await saved(orderId);
        expect(started.order).toMatchObject({
          status,
          reservationHoldStatus: "released",
        });
        expect(started.heldResources).toBe(2);

        supply.splice(0, supply.length, driver);
        const before = await rows(orderId);

        for (const peer of [service, await instance([driver], orderId)]) {
          await expect(
            peer.redispatchOrder(orderId, { reasonCode: "operator" }),
          ).rejects.toMatchObject({ code: "ORDER_NOT_READY_FOR_DISPATCH" });
          expect(await rows(orderId)).toEqual(before);
          expect(peer.getOrder(orderId)).toMatchObject({
            status,
            reservationHoldStatus: "released",
          });
        }
      },
    );

    it("still redispatches an on_trip reservation when both the current driver and another driver are eligible", async () => {
      const { orderId, driver, service, supply } = await setup(INSIDE_WINDOW);
      const { taskId } = await offer(service, orderId);
      await advanceTo(service, taskId, "on_trip");
      const next = candidate();
      supply.splice(0, supply.length, driver, next);

      const job = await service.redispatchOrder(orderId, {
        reasonCode: "operator",
      });

      expect(job.status).toBe("reserved");
      const now = await saved(orderId);
      expect(now.order).toMatchObject({
        status: "preassigned",
        reservationHoldStatus: "released",
      });
      const all = await rows(orderId);
      expect(
        all.phase1_driver_tasks.find(
          (row) => (row.record as { taskId: string }).taskId === taskId,
        )?.record,
      ).toMatchObject({ status: "cancelled" });
      expect(
        all.phase1_dispatch_assignments.map(
          (row) => (row.record as { status: string }).status,
        ),
      ).toEqual(["cancelled"]);
      expect(now.heldResources).toBe(0);
    });
  },
);
