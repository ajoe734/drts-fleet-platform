/**
 * DRIVER-REJECT-STALE-ORDER-OVERWRITE-20261226: real PostgreSQL tests proving
 * `applyDriverRejection` locks and reads the authoritative order row from
 * PostgreSQL and updates it with CAS instead of blind-upserting a stale
 * in-memory order snapshot.
 *
 * Covers:
 *   1. B2: another API instance loads the offer before a phone time-change,
 *      then rejects after the change commits -> new pickup time is preserved,
 *      order becomes `redispatch_required`, aggregate version advances,
 *      assignment/task are `rejected`, and driver+vehicle reservations release.
 *   2. Concurrent phone time/condition change vs driver rejection (>= 12 runs):
 *      no deadlocks, no regressed time/conditions/version, assignment/task stay
 *      rejected, driver+vehicle reservations released.
 *   3. Cancelled or completed order before rejection (both normal lifecycle
 *      and split DB state where assignment remained `assigned`): rejects with
 *      409 `ASSIGNMENT_NOT_AWAITING_ACCEPTANCE` and leaves order terminal.
 *   4. Concurrent phone cancel vs driver rejection: no deadlocks, consistent
 *      state, reservations released.
 *
 * Uses official migrations. External boundaries match
 * r03-voice-change-sync.integration.test.ts: supply lookup, service-area
 * evaluation, and caller audio.
 *
 * Requires explicit `UV_BOOKING_TEST_DATABASE_URL` (never falls back to
 * `DATABASE_URL`).
 */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import {
  VoiceCapabilityTokenClaimsSchema,
  type OwnedOrderRecord,
  type VoiceAgentToolCall,
} from "@drts/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditNotificationService } from "../../apps/api/src/modules/audit-notification/audit-notification.service";
import { OwnedMobilityRepository } from "../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { captureR03CallerEvidence } from "../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import {
  createW7PgHarness,
  type SeededSession,
  type W7PgHarness,
} from "./voice-customer-service/w7-handoff-recovery/harness";

const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PROOF_PHOTO = Buffer.from("proof").toString("base64");

type ToolContext = Parameters<W7PgHarness["domainPorts"]["executeToolCall"]>[1];
type Timing = Extract<
  VoiceAgentToolCall,
  { name: "prepare_booking" }
>["args"]["timing"];
type Changes = Extract<
  VoiceAgentToolCall,
  { name: "prepare_booking_change" }
>["args"]["changes"];
type DispatchRow = {
  status: string;
  updated_at: Date;
  record: Record<string, unknown>;
};

function requiredRef(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Expected non-empty ref, got ${String(value)}`);
  }
  return value;
}

const pickupIn = (ms: number) => new Date(Date.now() + ms).toISOString();
const scheduledAt = (pickupAt: string): Timing => ({
  mode: "scheduled",
  pickup_at: pickupAt,
  time_zone: "Asia/Taipei",
});
const bothReservations = (status: string) =>
  ["driver", "vehicle"].map((resource_type) => ({ resource_type, status }));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!connectionString)(
  "DRIVER-REJECT-STALE-ORDER-OVERWRITE-20261226: driver reject on PostgreSQL",
  () => {
    let h: W7PgHarness;
    let regSchemaReady = false;
    let notificationSchemaReady = false;
    const assignedVehicleLicenses = new Map<
      string,
      "taxi" | "multi_purpose_taxi"
    >();
    let licenseLookupPatched = false;

    async function ensureRegAndNotificationSchemas() {
      if (!regSchemaReady) {
        await h.pool.query(
          "CREATE SCHEMA IF NOT EXISTS reg; CREATE SCHEMA IF NOT EXISTS billing;",
        );
        await h.pool.query(
          readFileSync(
            new URL(
              "../../infra/migrations/V0012__phase1_remaining_runtime_snapshots.sql",
              import.meta.url,
            ),
            "utf8",
          ),
        );
        regSchemaReady = true;
      }
      if (!notificationSchemaReady) {
        await h.pool.query(
          "CREATE SCHEMA IF NOT EXISTS admin; CREATE SCHEMA IF NOT EXISTS iam; CREATE SCHEMA IF NOT EXISTS mobility;",
        );
        for (const migration of [
          "V0021__partner_registry_and_eligibility_persistence.sql",
          "V0065__driver_completion_outbox.sql",
          "V0104__sr_partner_notification_binding_and_routing.sql",
          "V0107__push_channel_first_party_registry_and_routing.sql",
          "V0108__push_channel_first_party_delivery_context.sql",
          "V0143__first_party_passenger_notification_delivery.sql",
        ]) {
          await h.pool.query(
            readFileSync(
              new URL(`../../infra/migrations/${migration}`, import.meta.url),
              "utf8",
            ),
          );
        }
        notificationSchemaReady = true;
      }
    }

    beforeAll(async () => {
      h = await createW7PgHarness(connectionString!);
    }, 180_000);

    afterAll(async () => {
      await h?.close();
    }, 30_000);

    async function makeDispatchInstance(orderId: string) {
      const repo = new OwnedMobilityRepository(h.database);
      const service = new OwnedMobilityService(
        {
          prepareMatchingSuppressions: () => undefined,
          assertCurrentMatchingSuppressionClear: () => undefined,
          getEligibleCandidates: () => [],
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
        repo,
      );
      await service.prepareOrderAction({ orderId });
      return service;
    }

    async function buildContext(
      session: SeededSession,
      answer?: Awaited<ReturnType<typeof captureR03CallerEvidence>>,
    ): Promise<ToolContext> {
      const current = await h.sessionRepo.findSessionById(
        session.voiceSessionId,
      );
      if (!current) throw new Error("Missing seeded session");
      const scope = await h.bookingRepo.findResourceScopeById(session.scopeId);
      if (!scope) throw new Error("Missing seeded resource scope");
      const controlOwner =
        current.controlOwner === "ai" ||
        current.controlOwner === "human" ||
        current.controlOwner === "coordinator"
          ? current.controlOwner
          : (() => {
              throw new Error(
                `Unexpected controlOwner in test session: ${current.controlOwner}`,
              );
            })();
      const nowSec = Math.floor(Date.now() / 1000);
      return {
        claims: VoiceCapabilityTokenClaimsSchema.parse({
          voiceSessionId: session.voiceSessionId,
          resourceScopeId: scope.scopeId,
          routeProfileVersion: current.routeProfileVersion,
          leaseEpoch: current.leaseEpoch,
          servicePrincipalId: "ai-principal-reject-stale",
          iss: "r03-driver-reject-stale",
          aud: "voice-tool-gateway",
          iat: nowSec,
          exp: nowSec + 600,
          scopes: ["session_execute", "order_create_bound", "order_read_bound"],
        }),
        trustedContext: h.makeTrustedContext(session, {
          sessionVersion: current.sessionVersion,
          inputEpoch: current.inputEpoch,
          leaseEpoch: current.leaseEpoch,
          lastProcessedInputSequence: current.lastAppliedControlSequence,
          routeProfileVersion: current.routeProfileVersion,
          controlOwner,
          ...(answer ?? {}),
        }),
        authorizedOrderIds: await h.authorizationService.listAuthorizedOrderIds(
          session.voiceSessionId,
          scope.scopeId,
        ),
        signal: new AbortController().signal,
        verifiedCallScope: {
          lineBindingId: current.lineBindingId,
          resourceScope: scope,
        },
      };
    }

    async function seedEligibleStops(session: SeededSession, taskRef: string) {
      const makeStop = async (
        field: "pickup" | "dropoff",
        address: string,
        lat: number,
        lng: number,
      ) => {
        const locationRef = `loc_${field}_${randomUUID()}`;
        const validUntil = new Date(Date.now() + 180_000).toISOString();
        const saved = await h.bookingRepo.upsertLocationTask({
          voiceSessionId: session.voiceSessionId,
          taskRef,
          field,
          locationTaskRef: `lt_${field}_${randomUUID()}`,
          resolutionState: "operationally_validated",
          currentClues: [],
          rejectedCandidateRefs: [],
          candidates: [],
          selectedCandidateRef: `cand_${field}`,
          locationRef,
          locationKind: "street_address",
          resolvedLocation: {
            rawText: address,
            selectedCandidateId: `cand_${field}`,
            entranceId: null,
            address: {
              address,
              lat,
              lng,
              resolvedAt: new Date().toISOString(),
              coordinateSource: "provider_candidate",
              geocodeConfidence: "exact",
            },
            resolutionVersion: "provider:reject-stale-test",
            validUntil,
          },
          pickupPlan: { pickupPointRef: null },
          operationalStatus: "eligible",
          expiresAt: validUntil,
        });
        return requiredRef(saved?.locationRef);
      };
      return {
        pickup_location_ref: await makeStop(
          "pickup",
          "台北市中山區測試上車點",
          25.055,
          121.525,
        ),
        dropoff_location_ref: await makeStop(
          "dropoff",
          "台北市信義區市府路1號",
          25.0375,
          121.5637,
        ),
      };
    }

    async function presentAndCaptureConfirm(
      session: SeededSession,
      proposalRef: string,
    ) {
      const presented = await h.domainPorts.executeToolCall(
        { name: "present_confirmation", args: { proposal_ref: proposalRef } },
        await buildContext(session),
      );
      expect(presented.outcome, presented.error_message).toBe("ok");
      const confirmationId = requiredRef(presented.data.confirmation_id);
      const answer = await captureR03CallerEvidence(
        session.voiceSessionId,
        confirmationId,
        (playback) =>
          h.confirmationService.markProposalReadbackCompleted({
            voiceSessionId: session.voiceSessionId,
            confirmationId,
            ...playback,
          }),
      );
      return { confirmationId, answer };
    }

    async function confirmProposal(
      session: SeededSession,
      proposalRef: string,
    ) {
      const { answer, confirmationId } = await presentAndCaptureConfirm(
        session,
        proposalRef,
      );
      const confirmed = await h.domainPorts.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision: "confirm" },
        },
        await buildContext(session, answer),
      );
      return { confirmed, answer, confirmationId };
    }

    async function bindCallRecording(session: SeededSession) {
      await h.pool.query(
        `UPDATE crm.phase1_call_sessions
         SET record = record || $2::jsonb
         WHERE call_id = $1`,
        [
          session.callId,
          JSON.stringify({
            recordingState: "bound",
            recordingId: `rec-${session.callId}`,
            recordingEvidenceRef: `chk-${session.callId}`,
          }),
        ],
      );
    }

    async function assignTaxi(
      orderId: string,
      licenseType: "taxi" | "multi_purpose_taxi" = "taxi",
    ) {
      await ensureRegAndNotificationSchemas();
      const vehicleId = randomUUID();
      const driverId = randomUUID();
      await h.pool.query(
        `INSERT INTO reg.phase1_registry_vehicles
         (vehicle_id, plate_no, operating_area, dispatchable_flag, insurance_status, updated_at, record)
         VALUES ($1, $3, 'test', true, 'valid', now(), $2::jsonb)`,
        [
          vehicleId,
          JSON.stringify({ vehicleId, licenseType }),
          `S-${vehicleId.slice(0, 8)}`,
        ],
      );
      assignedVehicleLicenses.set(vehicleId, licenseType);
      if (!licenseLookupPatched) {
        const eligibility = (
          h.domainPorts as unknown as {
            domain: {
              vehicleEligibility: {
                regulatoryRegistryService: {
                  getVehicleLicenseType?: (id: string) => string | null;
                };
              };
            };
          }
        ).domain.vehicleEligibility;
        const previousLookup =
          eligibility.regulatoryRegistryService.getVehicleLicenseType?.bind(
            eligibility.regulatoryRegistryService,
          );
        eligibility.regulatoryRegistryService.getVehicleLicenseType = (
          id: string,
        ) => assignedVehicleLicenses.get(id) ?? previousLookup?.(id) ?? null;
        licenseLookupPatched = true;
      }
      return h.ordersRepo.withTransaction(async (tx) => {
        const { order, assignment } =
          await h.ordersRepo.loadOrderCancellationForUpdate(tx, orderId);
        expect(assignment).toBeNull();
        const bundle = await (
          h.ownedMobility as unknown as {
            buildDispatchAssignmentBundle: (
              job: Record<string, unknown>,
              order: OwnedOrderRecord,
              vehicleId: string,
              driverId: string,
            ) => Promise<{
              order: OwnedOrderRecord;
              dispatchJob: unknown;
              assignment: {
                assignmentId: string;
                acceptanceDeadline?: string | null;
              };
              task: { taskId: string };
              dispatchAttempt: unknown;
              traceLogs: unknown[];
            }>;
          }
        ).buildDispatchAssignmentBundle(
          {
            dispatchJobId: randomUUID(),
            orderId,
            mode: "auto",
            status: "matching",
            createdAt: order.createdAt,
            updatedAt: order.updatedAt,
            latestEtaMinutes: null,
          },
          order,
          vehicleId,
          driverId,
        );
        await h.ordersRepo.persistOrderWorkflow(tx, {
          orders: [bundle.order],
          dispatchJobs: [bundle.dispatchJob as never],
          dispatchAssignments: [bundle.assignment as never],
          driverTasks: [bundle.task as never],
          dispatchAttempts: [bundle.dispatchAttempt as never],
          dispatchTraceLogs: bundle.traceLogs as never[],
        });
        const held = await h.ordersRepo.reserveDispatchResources(tx, {
          orderId,
          assignmentId: bundle.assignment.assignmentId,
          driverId,
          vehicleId,
          expiresAt: bundle.assignment.acceptanceDeadline ?? null,
        });
        expect(held).toHaveLength(2);
        return {
          assignmentId: bundle.assignment.assignmentId,
          taskId: bundle.task.taskId,
          driverId,
          vehicleId,
        };
      });
    }

    async function call(session: SeededSession, tool: VoiceAgentToolCall) {
      return h.domainPorts.executeToolCall(tool, await buildContext(session));
    }

    async function prepareBooking(session: SeededSession, timing: Timing) {
      const taskRef = `task_${randomUUID()}`;
      const stops = await seedEligibleStops(session, taskRef);
      return call(session, {
        name: "prepare_booking",
        args: {
          task_ref: taskRef,
          ...stops,
          timing,
          passenger_count: 1,
          product_preference: "ordinary_taxi",
        },
      });
    }

    async function createOrder(session: SeededSession, timing: Timing) {
      const prepared = await prepareBooking(session, timing);
      expect(prepared.outcome, prepared.error_message).toBe("ok");
      const { confirmed } = await confirmProposal(
        session,
        requiredRef(prepared.data.proposal_ref),
      );
      expect(confirmed.outcome, confirmed.error_message).toBe("ok");
      return requiredRef(confirmed.data.booking_ref);
    }

    async function dispatchedReservation(ahead = 3 * HOUR) {
      const session = await h.seedSession();
      await bindCallRecording(session);
      const orderId = await createOrder(session, scheduledAt(pickupIn(ahead)));
      return { session, orderId, ...(await assignTaxi(orderId)) };
    }

    const prepareChange = (
      session: SeededSession,
      orderId: string,
      changes: Changes,
    ) =>
      call(session, {
        name: "prepare_booking_change",
        args: { booking_ref: orderId, changes },
      });

    async function changeTime(
      session: SeededSession,
      orderId: string,
      timing: Timing,
    ) {
      const prepared = await prepareChange(session, orderId, { timing });
      expect(prepared.outcome, prepared.error_message).toBe("ok");
      const { confirmed } = await confirmProposal(
        session,
        requiredRef(prepared.data.proposal_ref),
      );
      return confirmed;
    }

    async function cancelByVoice(session: SeededSession, orderId: string) {
      const prepared = await call(session, {
        name: "prepare_booking_cancellation",
        args: { booking_ref: orderId },
      });
      expect(prepared.outcome, prepared.error_message).toBe("ok");
      const { confirmed } = await confirmProposal(
        session,
        requiredRef(prepared.data.proposal_ref),
      );
      return confirmed;
    }

    async function readOrderRow(orderId: string) {
      const { rows } = await h.pool.query<{
        status: string;
        aggregate_version: number;
        record: OwnedOrderRecord;
      }>(
        `SELECT status, aggregate_version, record
         FROM ops.phase1_owned_orders
         WHERE order_id = $1`,
        [orderId],
      );
      expect(rows).toHaveLength(1);
      return {
        status: rows[0]!.status,
        aggregateVersion: rows[0]!.aggregate_version,
        record: rows[0]!.record,
      };
    }

    async function readDispatch(assignmentId: string) {
      const one = async (table: string) => {
        const { rows } = await h.pool.query<DispatchRow>(
          `SELECT status, updated_at, record FROM ops.${table}
           WHERE assignment_id = $1`,
          [assignmentId],
        );
        expect(rows).toHaveLength(1);
        return rows[0]!;
      };
      const { rows: reservations } = await h.pool.query<{
        resource_type: string;
        status: string;
      }>(
        `SELECT resource_type, status FROM ops.dispatch_resource_reservations
         WHERE assignment_id = $1 ORDER BY resource_type`,
        [assignmentId],
      );
      return {
        assignment: await one("phase1_dispatch_assignments"),
        task: await one("phase1_driver_tasks"),
        reservations,
      };
    }

    it("B2: stale instance rejecting after voice time-change preserves the new time and advances aggregate_version", async () => {
      const trip = await dispatchedReservation();
      const initial = await readOrderRow(trip.orderId);
      const stale = await makeDispatchInstance(trip.orderId);
      try {
        const newPickupAt = pickupIn(5 * HOUR);
        const changed = await changeTime(
          trip.session,
          trip.orderId,
          scheduledAt(newPickupAt),
        );
        expect(changed.outcome, changed.error_message).toBe("ok");

        const afterChange = await readOrderRow(trip.orderId);
        expect(afterChange.record.reservationWindowStart).toBe(newPickupAt);
        expect(afterChange.aggregateVersion).toBeGreaterThan(
          initial.aggregateVersion,
        );

        await stale.applyDriverRejection(trip.taskId, {
          reasonCode: "too_far",
        });

        const afterReject = await readOrderRow(trip.orderId);
        expect(afterReject.status).toBe("redispatch_required");
        expect(afterReject.record.status).toBe("redispatch_required");
        expect(afterReject.record.reservationWindowStart).toBe(newPickupAt);
        expect(afterReject.record.bookingQualification?.requestedAt).toBe(
          newPickupAt,
        );
        expect(afterReject.aggregateVersion).toBeGreaterThan(
          afterChange.aggregateVersion,
        );

        const dispatch = await readDispatch(trip.assignmentId);
        expect(dispatch.assignment.status).toBe("rejected");
        expect(dispatch.task.status).toBe("rejected");
        expect(dispatch.reservations).toEqual(bothReservations("released"));

        expect(stale.getOrder(trip.orderId)).toMatchObject({
          status: "redispatch_required",
          reservationWindowStart: newPickupAt,
        });
      } finally {
        await stale.onModuleDestroy();
      }
    });

    it("concurrent voice time/condition changes and driver rejections never regress time, conditions, or version (12 runs)", async () => {
      const summary: Record<string, number> = {};
      for (let i = 0; i < 12; i++) {
        const trip = await dispatchedReservation();
        const initial = await readOrderRow(trip.orderId);
        const oldPickupAt = initial.record.reservationWindowStart!;
        const newPickupAt = pickupIn((5 + (i % 3)) * HOUR);
        const updatePassengers = i % 2 === 0;
        const changes: Changes = updatePassengers
          ? { timing: scheduledAt(newPickupAt), passenger_count: 2 }
          : { timing: scheduledAt(newPickupAt), luggage_count: 1 };

        const prepared = await prepareChange(
          trip.session,
          trip.orderId,
          changes,
        );
        expect(prepared.outcome, prepared.error_message).toBe("ok");
        const ref = requiredRef(prepared.data.proposal_ref);
        const { answer } = await presentAndCaptureConfirm(trip.session, ref);
        const ctx = await buildContext(trip.session, answer);
        const driver = await makeDispatchInstance(trip.orderId);
        try {
          const delayMs = (i % 4) * 20;
          const changeFirst = i % 2 === 0;
          const [changeRes, rejectRes] = await Promise.all([
            (changeFirst ? Promise.resolve() : wait(delayMs))
              .then(() =>
                h.domainPorts.executeToolCall(
                  {
                    name: "respond_to_confirmation",
                    args: { proposal_ref: ref, decision: "confirm" },
                  },
                  ctx,
                ),
              )
              .then(
                (r) => ({ outcome: r.outcome, code: r.error_code ?? "" }),
                (e: unknown) => ({
                  outcome: "throw",
                  code: String((e as { code?: string; message?: string }).code ?? (e as Error).message),
                }),
              ),
            (changeFirst ? wait(delayMs) : Promise.resolve())
              .then(() =>
                driver.applyDriverRejection(trip.taskId, {
                  reasonCode: "too_far",
                }),
              )
              .then(
                () => ({ outcome: "ok", code: "" }),
                (e: unknown) => ({
                  outcome: "throw",
                  code: String((e as { code?: string; message?: string }).code ?? (e as Error).message),
                }),
              ),
          ]);

          expect(rejectRes, `iter ${i} reject`).toEqual({
            outcome: "ok",
            code: "",
          });

          const afterOrder = await readOrderRow(trip.orderId);
          const dispatch = await readDispatch(trip.assignmentId);
          expect(afterOrder.status).toBe("redispatch_required");
          expect(afterOrder.record.status).toBe("redispatch_required");
          expect(dispatch.assignment.status).toBe("rejected");
          expect(dispatch.task.status).toBe("rejected");
          expect(dispatch.reservations).toEqual(bothReservations("released"));

          if (changeRes.outcome === "ok") {
            expect(afterOrder.record.reservationWindowStart).toBe(newPickupAt);
            expect(afterOrder.record.bookingQualification?.requestedAt).toBe(
              newPickupAt,
            );
            if (updatePassengers) {
              expect(
                afterOrder.record.bookingRequirements?.passengerCount,
              ).toBe(2);
            } else {
              expect(afterOrder.record.bookingRequirements?.luggageCount).toBe(
                1,
              );
            }
            expect(afterOrder.aggregateVersion).toBeGreaterThanOrEqual(
              initial.aggregateVersion + 2,
            );
          } else {
            expect(changeRes.outcome, `iter ${i} change`).toBe("rejected");
            expect(afterOrder.record.reservationWindowStart).toBe(oldPickupAt);
            expect(afterOrder.aggregateVersion).toBeGreaterThanOrEqual(
              initial.aggregateVersion + 1,
            );
          }

          const key = `change:${changeRes.outcome}:${changeRes.code}|reject:${rejectRes.outcome}`;
          summary[key] = (summary[key] ?? 0) + 1;
        } finally {
          await driver.onModuleDestroy();
        }
      }
      console.log("race summary:", JSON.stringify(summary));
    }, 120_000);

    it("refuses rejection when order was already cancelled via voice", async () => {
      const trip = await dispatchedReservation();
      const stale = await makeDispatchInstance(trip.orderId);
      try {
        const cancelled = await cancelByVoice(trip.session, trip.orderId);
        expect(cancelled.outcome, cancelled.error_message).toBe("ok");
        const beforeReject = await readOrderRow(trip.orderId);
        expect(beforeReject.status).toBe("cancelled");

        await expect(
          stale.applyDriverRejection(trip.taskId, { reasonCode: "too_far" }),
        ).rejects.toMatchObject({
          status: 409,
          code: "ASSIGNMENT_NOT_AWAITING_ACCEPTANCE",
        });

        const afterReject = await readOrderRow(trip.orderId);
        expect(afterReject.status).toBe("cancelled");
        expect(afterReject.record.status).toBe("cancelled");
        expect(afterReject.aggregateVersion).toBe(
          beforeReject.aggregateVersion,
        );
        expect((await readDispatch(trip.assignmentId)).reservations).toEqual(
          bothReservations("released"),
        );
      } finally {
        await stale.onModuleDestroy();
      }
    });

    it("refuses rejection when DB order row is cancelled even if assignment is still assigned", async () => {
      const trip = await dispatchedReservation();
      const stale = await makeDispatchInstance(trip.orderId);
      try {
        await h.pool.query(
          `UPDATE ops.phase1_owned_orders
           SET status = 'cancelled',
               record = jsonb_set(record, '{status}', '"cancelled"'::jsonb)
           WHERE order_id = $1`,
          [trip.orderId],
        );
        const beforeReject = await readOrderRow(trip.orderId);

        await expect(
          stale.applyDriverRejection(trip.taskId, { reasonCode: "too_far" }),
        ).rejects.toMatchObject({
          status: 409,
          code: "ASSIGNMENT_NOT_AWAITING_ACCEPTANCE",
        });

        const afterReject = await readOrderRow(trip.orderId);
        expect(afterReject.status).toBe("cancelled");
        expect(afterReject.record.status).toBe("cancelled");
        expect(afterReject.aggregateVersion).toBe(
          beforeReject.aggregateVersion,
        );
        const dispatch = await readDispatch(trip.assignmentId);
        expect(dispatch.assignment.status).toBe("assigned");
        expect(dispatch.task.status).toBe("pending_acceptance");
        expect(dispatch.reservations).toEqual(bothReservations("held"));
      } finally {
        await stale.onModuleDestroy();
      }
    });

    it("refuses rejection when order was already completed via driver lifecycle", async () => {
      const trip = await dispatchedReservation();
      const stale = await makeDispatchInstance(trip.orderId);
      const completer = await makeDispatchInstance(trip.orderId);
      try {
        const now = () => new Date().toISOString();
        await completer.acceptDriverTask(trip.taskId, { acceptedAt: now() });
        await completer.departDriverTask(trip.taskId, { departedAt: now() });
        await completer.arrivedPickup(trip.taskId, {
          arrivedAt: now(),
        } as never);
        await completer.startDriverTask(trip.taskId, { startedAt: now() });
        await completer.completeDriverTask(trip.taskId, {
          completedAt: now(),
          actualDistanceKm: 5.2,
          actualDurationSec: 600,
          proof: { photos: [PROOF_PHOTO] },
        });
        const beforeReject = await readOrderRow(trip.orderId);
        expect(beforeReject.status).toBe("completed");

        await expect(
          stale.applyDriverRejection(trip.taskId, { reasonCode: "too_far" }),
        ).rejects.toMatchObject({
          status: 409,
          code: "ASSIGNMENT_NOT_AWAITING_ACCEPTANCE",
        });

        const afterReject = await readOrderRow(trip.orderId);
        expect(afterReject.status).toBe("completed");
        expect(afterReject.record.status).toBe("completed");
        expect(afterReject.aggregateVersion).toBe(
          beforeReject.aggregateVersion,
        );
      } finally {
        await completer.onModuleDestroy();
        await stale.onModuleDestroy();
      }
    });

    it("refuses rejection when DB order row is completed even if assignment is still assigned", async () => {
      const trip = await dispatchedReservation();
      const stale = await makeDispatchInstance(trip.orderId);
      try {
        await h.pool.query(
          `UPDATE ops.phase1_owned_orders
           SET status = 'completed',
               record = jsonb_set(record, '{status}', '"completed"'::jsonb)
           WHERE order_id = $1`,
          [trip.orderId],
        );
        const beforeReject = await readOrderRow(trip.orderId);

        await expect(
          stale.applyDriverRejection(trip.taskId, { reasonCode: "too_far" }),
        ).rejects.toMatchObject({
          status: 409,
          code: "ASSIGNMENT_NOT_AWAITING_ACCEPTANCE",
        });

        const afterReject = await readOrderRow(trip.orderId);
        expect(afterReject.status).toBe("completed");
        expect(afterReject.record.status).toBe("completed");
        expect(afterReject.aggregateVersion).toBe(
          beforeReject.aggregateVersion,
        );
        const dispatch = await readDispatch(trip.assignmentId);
        expect(dispatch.assignment.status).toBe("assigned");
        expect(dispatch.task.status).toBe("pending_acceptance");
        expect(dispatch.reservations).toEqual(bothReservations("held"));
      } finally {
        await stale.onModuleDestroy();
      }
    });

    it("concurrent voice cancellation and driver rejection never deadlock and keep state consistent (4 runs)", async () => {
      for (let i = 0; i < 4; i++) {
        const trip = await dispatchedReservation();
        const prepared = await call(trip.session, {
          name: "prepare_booking_cancellation",
          args: { booking_ref: trip.orderId },
        });
        expect(prepared.outcome, prepared.error_message).toBe("ok");
        const ref = requiredRef(prepared.data.proposal_ref);
        const { answer } = await presentAndCaptureConfirm(trip.session, ref);
        const ctx = await buildContext(trip.session, answer);
        const driver = await makeDispatchInstance(trip.orderId);
        try {
          const [cancelRes, rejectRes] = await Promise.all([
            h.domainPorts
              .executeToolCall(
                {
                  name: "respond_to_confirmation",
                  args: { proposal_ref: ref, decision: "confirm" },
                },
                ctx,
              )
              .then(
                (r) => ({ outcome: r.outcome, code: r.error_code ?? "" }),
                (e: unknown) => ({
                  outcome: "throw",
                  code: String((e as { code?: string; message?: string }).code ?? (e as Error).message),
                }),
              ),
            driver
              .applyDriverRejection(trip.taskId, { reasonCode: "too_far" })
              .then(
                () => ({ outcome: "ok", code: "" }),
                (e: unknown) => ({
                  outcome: "throw",
                  code: String((e as { code?: string; message?: string }).code ?? (e as Error).message),
                }),
              ),
          ]);

          expect(cancelRes.code).not.toBe("40P01");
          expect(rejectRes.code).not.toBe("40P01");
          const afterOrder = await readOrderRow(trip.orderId);
          const dispatch = await readDispatch(trip.assignmentId);
          expect(dispatch.reservations).toEqual(bothReservations("released"));

          if (cancelRes.outcome === "ok") {
            expect(afterOrder.status).toBe("cancelled");
            expect(afterOrder.record.status).toBe("cancelled");
            if (rejectRes.outcome !== "ok") {
              expect(rejectRes.code).toBe("ASSIGNMENT_NOT_AWAITING_ACCEPTANCE");
              expect(dispatch.assignment.status).toBe("cancelled");
              expect(dispatch.task.status).toBe("cancelled");
            } else {
              // Reject committed first, then cancel cancelled the order.
              expect(dispatch.assignment.status).toBe("rejected");
              expect(dispatch.task.status).toBe("rejected");
            }
          } else {
            expect(rejectRes.outcome).toBe("ok");
            expect(afterOrder.status).toBe("redispatch_required");
            expect(dispatch.assignment.status).toBe("rejected");
            expect(dispatch.task.status).toBe("rejected");
          }
        } finally {
          await driver.onModuleDestroy();
        }
      }
    }, 60_000);
  },
);
