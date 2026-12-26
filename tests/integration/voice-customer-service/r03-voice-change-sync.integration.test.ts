/**
 * VOICE-CHANGE-SYNC-AND-EARLY-TIME-CHECK-20261225: real PostgreSQL tests of
 * the phone booking and time-change flow, through the same tool calls the
 * voice agent makes.
 *
 *   - An unusable pickup time is refused while preparing, before any proposal
 *     exists. The commit repeats the check.
 *   - A confirmed change writes the order, its active assignment and its
 *     driver task together, or none of them.
 *   - Phone reservations carry the 30-minute change and cancel deadlines.
 *
 * The database uses the official migrations. External boundaries are the ones
 * listed in r03-voice-scheduled-hold.integration.test.ts: supply lookup,
 * service-area evaluation and caller audio.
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
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { captureR03CallerEvidence } from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import {
  createW7PgHarness,
  type SeededSession,
  type W7PgHarness,
} from "./w7-handoff-recovery/harness";

const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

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
const cutoff = (pickupAt: string) =>
  new Date(Date.parse(pickupAt) - 30 * MINUTE).toISOString();

describe.skipIf(!connectionString)(
  "VOICE-CHANGE-SYNC-AND-EARLY-TIME-CHECK-20261225: phone booking time changes on PostgreSQL",
  () => {
    let h: W7PgHarness;
    let regSchemaReady = false;
    const assignedVehicleLicenses = new Map<
      string,
      "taxi" | "multi_purpose_taxi"
    >();
    let licenseLookupPatched = false;

    beforeAll(async () => {
      h = await createW7PgHarness(connectionString!);
    }, 180_000);

    afterAll(async () => {
      await h?.close();
    }, 30_000);

    afterEach(() => {
      vi.useRealTimers();
    });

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
          servicePrincipalId: "ai-principal-change-sync",
          iss: "r03-voice-change-sync",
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
            resolutionVersion: "provider:change-sync-test",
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

    async function confirmProposal(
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
      if (!regSchemaReady) {
        await h.pool.query(
          "CREATE SCHEMA IF NOT EXISTS reg; CREATE SCHEMA IF NOT EXISTS billing;",
        );
        await h.pool.query(
          readFileSync(
            new URL(
              "../../../infra/migrations/V0012__phase1_remaining_runtime_snapshots.sql",
              import.meta.url,
            ),
            "utf8",
          ),
        );
        regSchemaReady = true;
      }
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
        // Only an active offer is loaded here, so a rejected one may exist.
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

    /** A phone reservation, three hours ahead by default, offered to one driver. */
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

    async function readOrder(orderId: string) {
      const { rows } = await h.pool.query<{ record: OwnedOrderRecord }>(
        "SELECT record FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      expect(rows).toHaveLength(1);
      return rows[0]!.record;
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

    const bothReservations = (status: string) =>
      ["driver", "vehicle"].map((resource_type) => ({ resource_type, status }));

    async function readAll(orderId: string, assignmentId: string) {
      const { rows } = await h.pool.query(
        `SELECT status, updated_at, record FROM ops.phase1_owned_orders
         WHERE order_id = $1`,
        [orderId],
      );
      return { order: rows, ...(await readDispatch(assignmentId)) };
    }

    /** The order, its assignment and its task hold the same new conditions. */
    async function expectSynced(
      orderId: string,
      assignmentId: string,
      pickupAt: string,
    ) {
      const order = await readOrder(orderId);
      expect(order.reservationWindowStart).toBe(pickupAt);
      expect(order.bookingQualification).toMatchObject({
        requestedAt: pickupAt,
        timingMode: "scheduled",
      });
      const conditions = {
        bookingQualification: order.bookingQualification,
        bookingRequirements: order.bookingRequirements,
        serviceProductCode: order.serviceProductCode,
      };
      expect(conditions.bookingRequirements).toBeTruthy();
      expect(conditions.serviceProductCode).toBe("taxi_reservation");
      const { assignment, task } = await readDispatch(assignmentId);
      for (const { record } of [assignment, task])
        expect({
          bookingQualification: record.bookingQualification,
          bookingRequirements: record.bookingRequirements,
          serviceProductCode: record.serviceProductCode,
        }).toEqual(conditions);
      return order;
    }

    async function countProposals(session: SeededSession) {
      const { rows } = await h.pool.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM voice.proposal
         WHERE voice_session_id = $1`,
        [session.voiceSessionId],
      );
      return rows[0]!.count;
    }

    /** Makes PostgreSQL itself refuse the write of one order's rows. */
    async function withFailingWrite<T>(
      table: "phase1_dispatch_assignments" | "phase1_driver_tasks",
      orderId: string,
      run: () => Promise<T>,
    ) {
      const name = `fail_sync_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      await h.pool.query(
        `CREATE FUNCTION ops.${name}() RETURNS trigger LANGUAGE plpgsql
         AS $$ BEGIN RAISE EXCEPTION 'injected: ${table} write failed'; END $$`,
      );
      await h.pool.query(
        `CREATE TRIGGER ${name} BEFORE UPDATE ON ops.${table}
         FOR EACH ROW WHEN (NEW.order_id = '${orderId}')
         EXECUTE FUNCTION ops.${name}()`,
      );
      try {
        return await run();
      } finally {
        await h.pool.query(`DROP TRIGGER ${name} ON ops.${table}`);
        await h.pool.query(`DROP FUNCTION ops.${name}()`);
      }
    }

    const unusableTimes: Array<[string, () => string]> = [
      ["yesterday", () => pickupIn(-24 * HOUR)],
      ["one minute ago", () => pickupIn(-MINUTE)],
      ["in four minutes", () => pickupIn(4 * MINUTE)],
      ["in 31 days", () => pickupIn(31 * 24 * HOUR)],
    ];

    it("refuses an unusable pickup time in prepare_booking without a proposal", async () => {
      const session = await h.seedSession();
      for (const [label, pickupAt] of unusableTimes) {
        const result = await prepareBooking(session, scheduledAt(pickupAt()));
        expect(result, label).toMatchObject({
          outcome: "rejected",
          error_code: "PICKUP_NOT_SERVICEABLE",
          data: { reason: "pickup_time_out_of_range" },
        });
        expect(result.error_message, label).toContain(
          "請重新詢問乘客上車的日期與時間",
        );
        expect(result.data.proposal_ref, label).toBeUndefined();
      }
      expect(await countProposals(session)).toBe(0);

      const usable = await prepareBooking(
        session,
        scheduledAt(pickupIn(3 * HOUR)),
      );
      expect(usable.outcome, usable.error_message).toBe("ok");
      const now = await prepareBooking(session, { mode: "on_demand" });
      expect(now.outcome, now.error_message).toBe("ok");
    });

    it("refuses an unusable pickup time in prepare_booking_change and keeps the order", async () => {
      const session = await h.seedSession();
      const orderId = await createOrder(
        session,
        scheduledAt(pickupIn(3 * HOUR)),
      );
      const before = await readOrder(orderId);
      const proposals = await countProposals(session);
      for (const [label, pickupAt] of unusableTimes) {
        const result = await prepareChange(session, orderId, {
          timing: scheduledAt(pickupAt()),
        });
        expect(result, label).toMatchObject({
          outcome: "rejected",
          error_code: "PICKUP_NOT_SERVICEABLE",
          data: { reason: "pickup_time_out_of_range" },
        });
        expect(result.data.proposal_ref, label).toBeUndefined();
      }
      expect(await countProposals(session)).toBe(proposals);
      expect(await readOrder(orderId)).toEqual(before);
    });

    it("checks the time again at commit when the caller answers too late", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const createSession = await h.seedSession();
      const soon = await prepareBooking(
        createSession,
        scheduledAt(pickupIn(5 * MINUTE + 30_000)),
      );
      expect(soon.outcome, soon.error_message).toBe("ok");
      vi.setSystemTime(Date.now() + 40_000);
      const created = await confirmProposal(
        createSession,
        requiredRef(soon.data.proposal_ref),
      );
      expect(created.confirmed).toMatchObject({
        outcome: "rejected",
        error_code: "PICKUP_NOT_SERVICEABLE",
      });
      const { rows } = await h.pool.query(
        "SELECT 1 FROM ops.phase1_owned_orders WHERE call_id = $1",
        [createSession.callId],
      );
      expect(rows).toHaveLength(0);

      const trip = await dispatchedReservation();
      const before = await readAll(trip.orderId, trip.assignmentId);
      const change = await prepareChange(trip.session, trip.orderId, {
        timing: scheduledAt(pickupIn(5 * MINUTE + 30_000)),
      });
      expect(change.outcome, change.error_message).toBe("ok");
      vi.setSystemTime(Date.now() + 40_000);
      const changed = await confirmProposal(
        trip.session,
        requiredRef(change.data.proposal_ref),
      );
      expect(changed.confirmed).toMatchObject({
        outcome: "rejected",
        error_code: "PICKUP_NOT_SERVICEABLE",
      });
      expect(await readAll(trip.orderId, trip.assignmentId)).toEqual(before);
    });

    it("updates the order, assignment and task together, twice in a row", async () => {
      const trip = await dispatchedReservation();
      const before = await readDispatch(trip.assignmentId);
      for (const hours of [5, 7]) {
        const pickupAt = pickupIn(hours * HOUR);
        const changed = await changeTime(
          trip.session,
          trip.orderId,
          scheduledAt(pickupAt),
        );
        expect(changed.outcome, changed.error_message).toBe("ok");
        const order = await expectSynced(
          trip.orderId,
          trip.assignmentId,
          pickupAt,
        );
        expect(order).toMatchObject({
          status: "assigned",
          modifiableUntil: cutoff(pickupAt),
          cancelableUntil: cutoff(pickupAt),
        });
      }
      // Nothing but the booking conditions moved on the offer.
      const after = await readDispatch(trip.assignmentId);
      expect(after.reservations).toEqual(bothReservations("held"));
      for (const kind of ["assignment", "task"] as const) {
        expect(after[kind].status).toBe(before[kind].status);
        expect(after[kind].record).toEqual({
          ...before[kind].record,
          bookingQualification: after[kind].record.bookingQualification,
          bookingRequirements: after[kind].record.bookingRequirements,
          ...(kind === "assignment"
            ? { updatedAt: after[kind].record.updatedAt }
            : {}),
        });
      }
    });

    it("rolls the order back when the assignment or task write fails", async () => {
      const trip = await dispatchedReservation();
      const before = await readAll(trip.orderId, trip.assignmentId);
      for (const table of [
        "phase1_dispatch_assignments",
        "phase1_driver_tasks",
      ] as const) {
        const outcome = await withFailingWrite(table, trip.orderId, () =>
          changeTime(
            trip.session,
            trip.orderId,
            scheduledAt(pickupIn(5 * HOUR)),
          ).then(
            (result) => result.outcome,
            (error: unknown) => String(error),
          ),
        );
        expect(outcome, table).toContain(`injected: ${table} write failed`);
        expect(await readAll(trip.orderId, trip.assignmentId), table).toEqual(
          before,
        );
      }
      // The same change goes through once the writes work again.
      const pickupAt = pickupIn(5 * HOUR);
      const changed = await changeTime(
        trip.session,
        trip.orderId,
        scheduledAt(pickupAt),
      );
      expect(changed.outcome, changed.error_message).toBe("ok");
      await expectSynced(trip.orderId, trip.assignmentId, pickupAt);
    });

    it("leaves a rejected earlier offer alone and refuses to write to it", async () => {
      const trip = await dispatchedReservation();
      const driver = await makeDispatchInstance(trip.orderId);
      try {
        await driver.applyDriverRejection(trip.taskId, {
          reasonCode: "too_far",
        });
      } finally {
        await driver.onModuleDestroy();
      }
      const closed = await readDispatch(trip.assignmentId);
      expect(closed.assignment.status).toBe("rejected");
      const current = await assignTaxi(trip.orderId);

      const pickupAt = pickupIn(5 * HOUR);
      const changed = await changeTime(
        trip.session,
        trip.orderId,
        scheduledAt(pickupAt),
      );
      expect(changed.outcome, changed.error_message).toBe("ok");
      const order = await expectSynced(
        trip.orderId,
        current.assignmentId,
        pickupAt,
      );
      expect(await readDispatch(trip.assignmentId)).toEqual(closed);

      await expect(
        h.ordersRepo.withTransaction((tx) =>
          h.ordersRepo.updateActiveDispatchBooking(
            tx,
            {
              assignmentId: trip.assignmentId,
              taskId: trip.taskId,
              orderId: trip.orderId,
            },
            order,
          ),
        ),
      ).rejects.toMatchObject({ code: "DISPATCH_ASSIGNMENT_CHANGED" });
      expect(await readDispatch(trip.assignmentId)).toEqual(closed);

      // One closed row of the pair is enough to refuse both writes.
      const active = await readDispatch(current.assignmentId);
      for (const table of [
        "phase1_dispatch_assignments",
        "phase1_driver_tasks",
      ])
        await expect(
          h.ordersRepo.withTransaction(async (tx) => {
            await tx.query(
              `UPDATE ops.${table} SET status = 'cancelled'
               WHERE assignment_id = $1`,
              [current.assignmentId],
            );
            await h.ordersRepo.updateActiveDispatchBooking(
              tx,
              { ...current, orderId: trip.orderId },
              order,
            );
          }),
          table,
        ).rejects.toMatchObject({ code: "DISPATCH_ASSIGNMENT_CHANGED" });
      expect(await readDispatch(current.assignmentId)).toEqual(active);
    });

    it("moves a dispatched immediate trip to a reservation on all three records", async () => {
      const session = await h.seedSession();
      await bindCallRecording(session);
      const orderId = await createOrder(session, { mode: "on_demand" });
      const { assignmentId } = await assignTaxi(orderId);
      expect((await readDispatch(assignmentId)).task.record).toMatchObject({
        serviceProductCode: "taxi_realtime",
      });
      const pickupAt = pickupIn(3 * HOUR);
      const changed = await changeTime(session, orderId, scheduledAt(pickupAt));
      expect(changed.outcome, changed.error_message).toBe("ok");
      expect(await expectSynced(orderId, assignmentId, pickupAt)).toMatchObject(
        {
          status: "assigned",
          cancelableUntil: cutoff(pickupAt),
        },
      );
    });

    it("releases the offer and both resources when cancelled after a change", async () => {
      const trip = await dispatchedReservation();
      const changed = await changeTime(
        trip.session,
        trip.orderId,
        scheduledAt(pickupIn(5 * HOUR)),
      );
      expect(changed.outcome, changed.error_message).toBe("ok");
      const cancelled = await cancelByVoice(trip.session, trip.orderId);
      expect(cancelled.outcome, cancelled.error_message).toBe("ok");
      expect(await readOrder(trip.orderId)).toMatchObject({
        status: "cancelled",
        reservationHoldStatus: "released",
      });
      const after = await readDispatch(trip.assignmentId);
      expect(after.assignment.status).toBe("cancelled");
      expect(after.task.status).toBe("cancelled");
      expect(after.reservations).toEqual(bothReservations("released"));
    });

    it("lets the driver accept after a change, and the caller change again until departure", async () => {
      const trip = await dispatchedReservation();
      const first = pickupIn(5 * HOUR);
      expect(
        (await changeTime(trip.session, trip.orderId, scheduledAt(first)))
          .outcome,
      ).toBe("ok");
      const accepting = await makeDispatchInstance(trip.orderId);
      try {
        await accepting.acceptDriverTask(trip.taskId, {
          acceptedAt: new Date().toISOString(),
        });
      } finally {
        await accepting.onModuleDestroy();
      }
      expect(
        await expectSynced(trip.orderId, trip.assignmentId, first),
      ).toMatchObject({ status: "driver_accepted" });
      const accepted = await readDispatch(trip.assignmentId);
      expect(accepted.assignment.status).toBe("accepted");
      expect(accepted.task.status).toBe("accepted");
      expect(accepted.reservations).toEqual(bothReservations("occupied"));

      const second = pickupIn(7 * HOUR);
      const changed = await changeTime(
        trip.session,
        trip.orderId,
        scheduledAt(second),
      );
      expect(changed.outcome, changed.error_message).toBe("ok");
      expect(
        await expectSynced(trip.orderId, trip.assignmentId, second),
      ).toMatchObject({ status: "driver_accepted" });
      expect(await readDispatch(trip.assignmentId)).toMatchObject({
        assignment: { status: "accepted" },
        task: { status: "accepted" },
        reservations: bothReservations("occupied"),
      });

      // The driver departs while the caller is still deciding.
      const pending = await prepareChange(trip.session, trip.orderId, {
        timing: scheduledAt(pickupIn(9 * HOUR)),
      });
      expect(pending.outcome, pending.error_message).toBe("ok");
      const departing = await makeDispatchInstance(trip.orderId);
      try {
        await departing.departDriverTask(trip.taskId, {
          departedAt: new Date().toISOString(),
        });
      } finally {
        await departing.onModuleDestroy();
      }
      const underway = await readAll(trip.orderId, trip.assignmentId);
      const { confirmed } = await confirmProposal(
        trip.session,
        requiredRef(pending.data.proposal_ref),
      );
      expect(confirmed).toMatchObject({
        outcome: "rejected",
        error_code: "ORDER_VERSION_CHANGED",
      });
      expect(await readAll(trip.orderId, trip.assignmentId)).toEqual(underway);
    });

    it("lets the driver reject after a change and keeps the new time for redispatch", async () => {
      const trip = await dispatchedReservation();
      const pickupAt = pickupIn(5 * HOUR);
      expect(
        (await changeTime(trip.session, trip.orderId, scheduledAt(pickupAt)))
          .outcome,
      ).toBe("ok");
      const driver = await makeDispatchInstance(trip.orderId);
      try {
        await driver.rejectDriverTask(trip.taskId, { reasonCode: "too_far" });
      } finally {
        await driver.onModuleDestroy();
      }
      expect(
        await expectSynced(trip.orderId, trip.assignmentId, pickupAt),
      ).toMatchObject({ status: "redispatch_required" });
      expect(await readDispatch(trip.assignmentId)).toMatchObject({
        assignment: { status: "rejected" },
        task: { status: "rejected" },
        reservations: bothReservations("released"),
      });
    });

    it("refuses the change and keeps everything when the vehicle no longer qualifies", async () => {
      const trip = await dispatchedReservation();
      const prepared = await prepareChange(trip.session, trip.orderId, {
        timing: scheduledAt(pickupIn(5 * HOUR)),
      });
      expect(prepared.outcome, prepared.error_message).toBe("ok");
      await h.pool.query(
        `UPDATE reg.phase1_registry_vehicles
         SET record = record || '{"licenseType":"rental_with_driver"}'::jsonb
         WHERE vehicle_id = $1`,
        [trip.vehicleId],
      );
      const before = await readAll(trip.orderId, trip.assignmentId);
      const { confirmed } = await confirmProposal(
        trip.session,
        requiredRef(prepared.data.proposal_ref),
      );
      expect(confirmed).toMatchObject({
        outcome: "rejected",
        error_code: "CAPABILITY_UNAVAILABLE",
        suggested_next_actions: ["request_handoff"],
      });
      expect(await readAll(trip.orderId, trip.assignmentId)).toEqual(before);
    });

    it("writes 30-minute deadlines for reservations only, and keeps them on other edits", async () => {
      const session = await h.seedSession();
      const orderId = await createOrder(session, { mode: "on_demand" });
      const none = { modifiableUntil: null, cancelableUntil: null };
      expect(await readOrder(orderId)).toMatchObject(none);

      const pickupAt = pickupIn(3 * HOUR);
      expect(
        (await changeTime(session, orderId, scheduledAt(pickupAt))).outcome,
      ).toBe("ok");
      const deadlines = {
        modifiableUntil: cutoff(pickupAt),
        cancelableUntil: cutoff(pickupAt),
      };
      expect(await readOrder(orderId)).toMatchObject(deadlines);

      const note = await prepareChange(session, orderId, {
        passenger_instructions: "請在東門等",
      });
      expect(note.outcome, note.error_message).toBe("ok");
      expect(
        (await confirmProposal(session, requiredRef(note.data.proposal_ref)))
          .confirmed.outcome,
      ).toBe("ok");
      expect(await readOrder(orderId)).toMatchObject({
        notes: "請在東門等",
        ...deadlines,
      });

      expect(
        (await changeTime(session, orderId, { mode: "on_demand" })).outcome,
      ).toBe("ok");
      expect(await readOrder(orderId)).toMatchObject(none);

      const created = await createOrder(
        await h.seedSession(),
        scheduledAt(pickupAt),
      );
      expect(await readOrder(created)).toMatchObject(deadlines);
    });

    it("cancels before the deadline and asks for an agent after it", async () => {
      const early = await dispatchedReservation();
      const cancelled = await cancelByVoice(early.session, early.orderId);
      expect(cancelled.outcome, cancelled.error_message).toBe("ok");
      expect((await readOrder(early.orderId)).status).toBe("cancelled");

      // The deadline passes between the preview and the caller's answer.
      vi.useFakeTimers({ toFake: ["Date"] });
      const late = await dispatchedReservation(31 * MINUTE);
      const preview = await call(late.session, {
        name: "prepare_booking_cancellation",
        args: { booking_ref: late.orderId },
      });
      expect(preview.outcome, preview.error_message).toBe("ok");
      vi.setSystemTime(Date.now() + MINUTE + 10_000);
      const before = await readAll(late.orderId, late.assignmentId);
      const { confirmed } = await confirmProposal(
        late.session,
        requiredRef(preview.data.proposal_ref),
      );
      expect(confirmed.outcome).toBe("rejected");
      expect(confirmed.error_message).toContain("須由客服協調");
      const refused = await call(late.session, {
        name: "prepare_booking_cancellation",
        args: { booking_ref: late.orderId },
      });
      expect(refused.outcome).toBe("rejected");
      expect(refused.error_message).toContain("須由客服協調");
      expect(await readAll(late.orderId, late.assignmentId)).toEqual(before);
    });
  },
);
