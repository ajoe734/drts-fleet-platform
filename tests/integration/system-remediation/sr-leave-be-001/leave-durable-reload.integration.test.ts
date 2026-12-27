import { describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseService } from "../../../../apps/api/src/common/db";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import {
  DriverLeaveRepository,
  DriverLeaveService,
} from "../../../../apps/api/src/modules/driver-leave";
import { RegulatoryRegistryRepository } from "../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.repository";
import { RegulatoryRegistryService } from "../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import { ShiftAttendanceService } from "../../../../apps/api/src/modules/shift-attendance/shift-attendance.service";
import { EligibilityContextResolver } from "../../../../apps/api/src/modules/vehicle-eligibility/eligibility-context-resolver.service";
import { RuntimeEligibilityEvaluator } from "../../../../apps/api/src/modules/vehicle-eligibility/runtime-eligibility-evaluator.service";
import { VehicleEligibilityService } from "../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import {
  buildOwnedMobilityServiceForTest,
  createTestPassengerOrder,
} from "../../../unit/system-remediation/sr-qa-dispatch-001/test-support";
import { createResolvedContext } from "../../../unit/system-remediation/sr-wire-001/runtime-context";

// Kept in its own file (not filtered out of the main suite via `-t`) so that
// vitest's JSON reporter never records unrelated tests as "pending" for this
// phase: the acceptance gate requires zero skips on every report it checks,
// and a `-t` subset run against a multi-test file would otherwise report the
// non-matching tests as pending/skipped.
const connectionString =
  process.env.DRTS_LEAVE_TEST_DATABASE_URL || process.env.DATABASE_URL;

const EVIDENCE_PATH =
  process.env.LEAVE_ACCEPTANCE_DURABLE_RELOAD_EVIDENCE_PATH ||
  ".artifacts/leave-acceptance/durable-reload-seed.json";

const phase =
  process.env.LEAVE_ACCEPTANCE_PHASE === "post-restart"
    ? "post-restart"
    : "pre-restart";

interface DurableReloadSnapshot {
  leaveId: string;
  driverId: string;
  shiftId: string;
  prevAdjacentShiftId: string;
  nextAdjacentShiftId: string;
  leaveStart: string;
  leaveEnd: string;
  consecutive: {
    driverId: string;
    leave1Id: string;
    leave2Id: string;
    start1: string;
    boundary: string;
    end2: string;
  };
  expected: {
    status: string;
    reviewNotes: string | null;
    impactedShiftIds: string[];
  };
  recordedAt: string;
}

describe("SR-LEAVE-BE-001-ACCEPTANCE-RUNNER: Durable Reload Across a Real PostgreSQL Restart", () => {
  it(`persists exact IDs before restart, then verifies the SAME rows survive with a brand-new process instance [phase=${phase}]`, async () => {
    if (!connectionString) {
      throw new Error(
        "SR-LEAVE-BE-001 Acceptance Requirement: DATABASE_URL or DRTS_LEAVE_TEST_DATABASE_URL " +
          "must be explicitly configured. Suite fails explicitly when DB is unconfigured.",
      );
    }

    // A brand-new DatabaseService/Repository/Service instance on every run of
    // this test, simulating a fresh process reconnecting to PostgreSQL after
    // the runner restarts the database container. Zero shared in-memory state
    // with any earlier phase.
    const db = new DatabaseService();
    const repo = new DriverLeaveRepository(db);
    const service = new DriverLeaveService(repo);

    try {
      if (phase === "pre-restart") {
        const driverId = `drv_reload_${randomUUID().slice(0, 8)}`;
        const shiftId = `sh_reload_${randomUUID().slice(0, 8)}`;
        const prevAdjacentShiftId = `sh_prev_${randomUUID().slice(0, 8)}`;
        const nextAdjacentShiftId = `sh_next_${randomUUID().slice(0, 8)}`;
        const leaveStart = "2026-09-10T13:00:00.000Z";
        const leaveEnd = "2026-09-10T17:00:00.000Z";
        const fixedNow = new Date("2026-09-10T10:00:00.000Z");

        await db.query(
          `
          INSERT INTO ops.phase1_driver_shifts (
            shift_id, shift_no, driver_id, scheduled_start, scheduled_end, clock_in_at,
            clock_out_at, status, record, created_at, updated_at
          ) VALUES (
            $1, $3, $2, '2026-09-10T12:00:00.000Z', '2026-09-10T18:00:00.000Z',
            '2026-09-10T12:00:00.000Z', null, 'scheduled',
            jsonb_build_object('shiftId', $1::varchar, 'driverId', $2::varchar),
            now(), now()
          ), (
            $4, $5, $2, '2026-09-10T08:00:00.000Z', $6::timestamptz,
            '2026-09-10T08:00:00.000Z', null, 'scheduled',
            jsonb_build_object('shiftId', $4::varchar, 'driverId', $2::varchar),
            now(), now()
          ), (
            $7, $8, $2, $9::timestamptz, '2026-09-10T21:00:00.000Z',
            $9::timestamptz, null, 'scheduled',
            jsonb_build_object('shiftId', $7::varchar, 'driverId', $2::varchar),
            now(), now()
          )
        `,
          [
            shiftId,
            driverId,
            `SFT-${shiftId}`,
            prevAdjacentShiftId,
            `SFT-${prevAdjacentShiftId}`,
            leaveStart,
            nextAdjacentShiftId,
            `SFT-${nextAdjacentShiftId}`,
            leaveEnd,
          ],
        );

        const leave = await service.createLeave(
          driverId,
          {
            leaveType: "annual",
            startTime: leaveStart,
            endTime: leaveEnd,
            reason: "durable reload test",
          },
          fixedNow,
        );

        const approved = await service.reviewLeave(
          leave.leaveId,
          "ops_manager_reload",
          { decision: "approve", reviewNotes: "approved for durable reload" },
          fixedNow,
        );

        expect(approved.status).toBe("approved");
        expect(approved.impactedShiftIds).toContain(shiftId);
        expect(approved.impactedShiftIds).not.toContain(prevAdjacentShiftId);
        expect(approved.impactedShiftIds).not.toContain(nextAdjacentShiftId);

        // Consecutive back-to-back approved leaves [start1, boundary) and [boundary, end2)
        // also confirm PG tstzrange(..., '[)') allows touching leave windows.
        const consecutiveDriverId = `drv_consec_${randomUUID().slice(0, 8)}`;
        const start1 = "2026-09-10T13:00:00.000Z";
        const boundary = "2026-09-10T15:00:00.000Z";
        const end2 = "2026-09-10T17:00:00.000Z";
        const leave1 = await service.createLeave(
          consecutiveDriverId,
          {
            leaveType: "personal",
            startTime: start1,
            endTime: boundary,
            reason: "durable reload consecutive leave 1",
          },
          fixedNow,
        );
        const leave2 = await service.createLeave(
          consecutiveDriverId,
          {
            leaveType: "sick",
            startTime: boundary,
            endTime: end2,
            reason: "durable reload consecutive leave 2",
          },
          new Date(fixedNow.getTime() + 1000),
        );
        await service.reviewLeave(
          leave1.leaveId,
          "ops_manager_reload",
          { decision: "approve" },
          fixedNow,
        );
        await service.reviewLeave(
          leave2.leaveId,
          "ops_manager_reload",
          { decision: "approve" },
          new Date(fixedNow.getTime() + 1000),
        );

        const snapshot: DurableReloadSnapshot = {
          leaveId: leave.leaveId,
          driverId,
          shiftId,
          prevAdjacentShiftId,
          nextAdjacentShiftId,
          leaveStart,
          leaveEnd,
          consecutive: {
            driverId: consecutiveDriverId,
            leave1Id: leave1.leaveId,
            leave2Id: leave2.leaveId,
            start1,
            boundary,
            end2,
          },
          expected: {
            status: "approved",
            reviewNotes: "approved for durable reload",
            impactedShiftIds: approved.impactedShiftIds,
          },
          recordedAt: new Date().toISOString(),
        };

        mkdirSync(dirname(EVIDENCE_PATH), { recursive: true });
        writeFileSync(EVIDENCE_PATH, JSON.stringify(snapshot, null, 2));
      } else {
        if (!existsSync(EVIDENCE_PATH)) {
          throw new Error(
            `SR-LEAVE-BE-001 Acceptance Requirement: durable reload evidence file missing at ` +
              `${EVIDENCE_PATH}. Phase 1 (pre-restart) must run and persist the exact IDs before ` +
              "this post-restart verification can run. Refusing to re-seed instead of verifying.",
          );
        }
        const snapshot = JSON.parse(
          readFileSync(EVIDENCE_PATH, "utf-8"),
        ) as DurableReloadSnapshot;

        // Read-only verification against the SAME leaveId/shiftId recorded
        // before the restart. No new rows are created in this phase.
        const reloadedLeave = await repo.findById(snapshot.leaveId);
        expect(reloadedLeave).not.toBeNull();
        expect(reloadedLeave!.status).toBe(snapshot.expected.status);
        expect(reloadedLeave!.reviewNotes).toBe(snapshot.expected.reviewNotes);
        expect(reloadedLeave!.impactedShiftIds).toEqual(
          snapshot.expected.impactedShiftIds,
        );

        const shiftRow = await db.query<{ record: Record<string, unknown> }>(
          `SELECT record FROM ops.phase1_driver_shifts WHERE shift_id = $1`,
          [snapshot.shiftId],
        );
        expect(shiftRow.rows).toHaveLength(1);
        expect(shiftRow.rows[0]!.record.leaveReassigned).toBe(true);
        expect(shiftRow.rows[0]!.record.reassignedReason).toBe(
          "DRIVER_ON_LEAVE",
        );
        expect(shiftRow.rows[0]!.record.leaveId).toBe(snapshot.leaveId);

        const adjacentRows = await db.query<{
          shift_id: string;
          record: Record<string, unknown>;
        }>(
          `SELECT shift_id, record FROM ops.phase1_driver_shifts WHERE shift_id = ANY($1::text[])`,
          [[snapshot.prevAdjacentShiftId, snapshot.nextAdjacentShiftId]],
        );
        expect(adjacentRows.rows).toHaveLength(2);
        for (const adj of adjacentRows.rows) {
          expect(adj.record.leaveReassigned).toBeFalsy();
        }

        const suppRow = await db.query<{
          active: boolean;
          reason_code: string;
        }>(
          `SELECT active, reason_code FROM ops.phase1_driver_matching_suppressions WHERE source_incident_id = $1`,
          [snapshot.leaveId],
        );
        expect(suppRow.rows).toHaveLength(1);
        expect(suppRow.rows[0]!.active).toBe(true);
        expect(suppRow.rows[0]!.reason_code).toBe("DRIVER_ON_LEAVE");

        // Verify half-open [start, end) boundary, clock-in, matching suppression,
        // and manual/auto dispatch candidates against restarted PostgreSQL (read-only).
        const regRepo = new RegulatoryRegistryRepository(db);
        const registry = new RegulatoryRegistryService(
          undefined!,
          new AuditNotificationService(),
          undefined!,
          regRepo,
        );

        const buildDispatchProbe = (
          targetDriverId: string,
          baseIso: string,
        ) => {
          const vehicleId = "veh-reload-001";
          const context = createResolvedContext({
            driverId: targetDriverId,
            vehicleId,
            evaluatedAt: baseIso,
          });
          context.driver.driverId = targetDriverId;
          context.vehicle.vehicleId = vehicleId;
          context.currentLocation!.driverId = targetDriverId;
          context.vehicle.supportedServiceBuckets = ["standard_taxi"];
          context.vehicle.operatingArea = "taipei";

          const { service: mobility, regulatoryRegistryService: synthetic } =
            buildOwnedMobilityServiceForTest({
              candidates: [
                {
                  driverId: targetDriverId,
                  vehicleId,
                  etaMinutes: 5,
                  operatingArea: "taipei",
                  serviceBuckets: ["standard_taxi"],
                },
              ],
            });
          Object.assign(synthetic, {
            prepareMatchingSuppressions:
              registry.prepareMatchingSuppressions.bind(registry),
            hasActiveMatchingSuppression:
              registry.hasActiveMatchingSuppression.bind(registry),
            assertCurrentMatchingSuppressionClear:
              registry.assertCurrentMatchingSuppressionClear.bind(registry),
            listDrivers: () => [context.driver],
            listVehicles: () => [context.vehicle],
            listLatestDriverLocations: () => [
              {
                ...context.currentLocation,
                recordedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            ],
          });
          const matrix = new VehicleEligibilityService(synthetic as never);
          const resolver = new EligibilityContextResolver(
            synthetic as never,
            (
              mobility as unknown as {
                serviceProductService: ConstructorParameters<
                  typeof EligibilityContextResolver
                >[1];
              }
            ).serviceProductService,
            matrix,
          );
          const evaluator = new RuntimeEligibilityEvaluator(
            resolver,
            undefined,
            undefined,
            undefined,
            service,
          );
          Object.assign(mobility, {
            runtimeEligibilityEvaluator: evaluator,
            vehicleEligibilityService: matrix,
          });
          return { mobility, vehicleId };
        };

        const pickCount = (
          rows: Array<{ driverId: string; vehicleId: string }>,
          targetDriverId: string,
          vehicleId: string,
        ) =>
          rows.filter(
            (r) => r.driverId === targetDriverId && r.vehicleId === vehicleId,
          ).length;

        const assertDriverAtInstant = async (
          label: string,
          targetDriverId: string,
          probe: {
            mobility: ReturnType<
              typeof buildOwnedMobilityServiceForTest
            >["service"];
            vehicleId: string;
          },
          orderId: string,
          dispatchJobId: string,
          atMs: number,
          expectedLeaveId: string | null,
        ) => {
          const expectedOnLeave = expectedLeaveId !== null;
          vi.setSystemTime(new Date(atMs));
          const at = new Date(atMs);

          const activeLeave = await service.getActiveLeaveForDriver(
            targetDriverId,
            at,
          );
          expect(activeLeave?.leaveId ?? null, `${label}: activeLeave`).toBe(
            expectedLeaveId,
          );
          expect(
            await service.isDriverOnLeave(targetDriverId, at),
            `${label}: isDriverOnLeave`,
          ).toBe(expectedOnLeave);

          const eligibility = await service.getDriverPresenceEligibility(
            targetDriverId,
            at,
          );
          expect(eligibility.onLeave, `${label}: eligibility.onLeave`).toBe(
            expectedOnLeave,
          );
          expect(
            eligibility.eligibility,
            `${label}: eligibility.eligibility`,
          ).toBe(expectedOnLeave ? "ineligible" : "eligible");

          const suppActive = registry.hasActiveMatchingSuppression(
            targetDriverId,
            atMs,
            { serviceBucket: "standard_taxi", platformCode: null },
          );
          expect(suppActive, `${label}: registry suppression`).toBe(
            expectedOnLeave,
          );

          const shiftAttendance = new ShiftAttendanceService(
            new AuditNotificationService(),
            undefined,
            undefined,
            service,
          );

          if (expectedOnLeave) {
            await expect(
              service.assertDriverCanClockIn(targetDriverId, at),
              `${label}: assertDriverCanClockIn`,
            ).rejects.toMatchObject({ code: "DRIVER_ON_LEAVE" });
            await expect(
              service.assertDriverCanGoOnline(targetDriverId, at),
              `${label}: assertDriverCanGoOnline`,
            ).rejects.toMatchObject({ code: "DRIVER_ON_LEAVE" });
            await expect(
              Promise.resolve().then(() =>
                registry.assertCurrentMatchingSuppressionClear(
                  targetDriverId,
                  undefined,
                  { serviceBucket: "standard_taxi", platformCode: null },
                ),
              ),
              `${label}: assertCurrentMatchingSuppressionClear`,
            ).rejects.toMatchObject({
              code: "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT",
            });
            await expect(
              shiftAttendance.clockIn({ driverId: targetDriverId }),
              `${label}: shiftAttendance.clockIn`,
            ).rejects.toMatchObject({ code: "DRIVER_ON_LEAVE" });
          } else {
            await expect(
              service.assertDriverCanClockIn(targetDriverId, at),
              `${label}: assertDriverCanClockIn`,
            ).resolves.toBeUndefined();
            await expect(
              service.assertDriverCanGoOnline(targetDriverId, at),
              `${label}: assertDriverCanGoOnline`,
            ).resolves.toBeUndefined();
            await expect(
              Promise.resolve().then(() =>
                registry.assertCurrentMatchingSuppressionClear(
                  targetDriverId,
                  undefined,
                  { serviceBucket: "standard_taxi", platformCode: null },
                ),
              ),
              `${label}: assertCurrentMatchingSuppressionClear`,
            ).resolves.toBeUndefined();
            const clockedIn = await shiftAttendance.clockIn({
              driverId: targetDriverId,
            });
            expect(clockedIn.status, `${label}: shiftAttendance.clockIn`).toBe(
              "active",
            );
          }

          const manual = pickCount(
            await probe.mobility.listDispatchCandidates(dispatchJobId),
            targetDriverId,
            probe.vehicleId,
          );
          const auto = pickCount(
            await probe.mobility.listEligibleDispatchCandidatesForOrder(
              orderId,
            ),
            targetDriverId,
            probe.vehicleId,
          );
          const wanted = expectedOnLeave ? 0 : 1;
          expect([manual, auto], `${label}: manual/auto candidates`).toEqual([
            wanted,
            wanted,
          ]);
        };

        await registry.prepareMatchingSuppressions(snapshot.driverId);
        await registry.prepareMatchingSuppressions(
          snapshot.consecutive.driverId,
        );

        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          const singleStartMs = Date.parse(snapshot.leaveStart);
          const singleEndMs = Date.parse(snapshot.leaveEnd);
          vi.setSystemTime(new Date(singleStartMs - 10_000));
          const singleProbe = buildDispatchProbe(
            snapshot.driverId,
            new Date(singleStartMs - 10_000).toISOString(),
          );
          const singleOrder = await createTestPassengerOrder(
            singleProbe.mobility,
          );
          await singleProbe.mobility.dispatchOrder(singleOrder.orderId, {
            mode: "auto",
          });
          const singleJob = singleProbe.mobility
            .listDispatchJobs()
            .find((j) => j.orderId === singleOrder.orderId)!;

          await assertDriverAtInstant(
            "single start - 1ms",
            snapshot.driverId,
            singleProbe,
            singleOrder.orderId,
            singleJob.dispatchJobId,
            singleStartMs - 1,
            null,
          );
          await assertDriverAtInstant(
            "single exact start",
            snapshot.driverId,
            singleProbe,
            singleOrder.orderId,
            singleJob.dispatchJobId,
            singleStartMs,
            snapshot.leaveId,
          );
          await assertDriverAtInstant(
            "single end - 1ms",
            snapshot.driverId,
            singleProbe,
            singleOrder.orderId,
            singleJob.dispatchJobId,
            singleEndMs - 1,
            snapshot.leaveId,
          );
          await assertDriverAtInstant(
            "single exact end",
            snapshot.driverId,
            singleProbe,
            singleOrder.orderId,
            singleJob.dispatchJobId,
            singleEndMs,
            null,
          );

          const start1Ms = Date.parse(snapshot.consecutive.start1);
          const boundaryMs = Date.parse(snapshot.consecutive.boundary);
          const end2Ms = Date.parse(snapshot.consecutive.end2);
          vi.setSystemTime(new Date(start1Ms - 10_000));
          const consecProbe = buildDispatchProbe(
            snapshot.consecutive.driverId,
            new Date(start1Ms - 10_000).toISOString(),
          );
          const consecOrder = await createTestPassengerOrder(
            consecProbe.mobility,
          );
          await consecProbe.mobility.dispatchOrder(consecOrder.orderId, {
            mode: "auto",
          });
          const consecJob = consecProbe.mobility
            .listDispatchJobs()
            .find((j) => j.orderId === consecOrder.orderId)!;

          await assertDriverAtInstant(
            "consecutive start1 - 1ms",
            snapshot.consecutive.driverId,
            consecProbe,
            consecOrder.orderId,
            consecJob.dispatchJobId,
            start1Ms - 1,
            null,
          );
          await assertDriverAtInstant(
            "consecutive exact start1",
            snapshot.consecutive.driverId,
            consecProbe,
            consecOrder.orderId,
            consecJob.dispatchJobId,
            start1Ms,
            snapshot.consecutive.leave1Id,
          );
          await assertDriverAtInstant(
            "consecutive boundary - 1ms",
            snapshot.consecutive.driverId,
            consecProbe,
            consecOrder.orderId,
            consecJob.dispatchJobId,
            boundaryMs - 1,
            snapshot.consecutive.leave1Id,
          );
          await assertDriverAtInstant(
            "consecutive exact boundary",
            snapshot.consecutive.driverId,
            consecProbe,
            consecOrder.orderId,
            consecJob.dispatchJobId,
            boundaryMs,
            snapshot.consecutive.leave2Id,
          );
          await assertDriverAtInstant(
            "consecutive end2 - 1ms",
            snapshot.consecutive.driverId,
            consecProbe,
            consecOrder.orderId,
            consecJob.dispatchJobId,
            end2Ms - 1,
            snapshot.consecutive.leave2Id,
          );
          await assertDriverAtInstant(
            "consecutive exact end2",
            snapshot.consecutive.driverId,
            consecProbe,
            consecOrder.orderId,
            consecJob.dispatchJobId,
            end2Ms,
            null,
          );
        } finally {
          vi.useRealTimers();
        }
      }
    } finally {
      await db.onModuleDestroy();
    }
  });
});
