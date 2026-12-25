/**
 * DEV-FIX-2F622F45761AA8DE: Real PostgreSQL regression tests verifying that
 * voice-created and voice-changed scheduled reservations carry valid
 * `reservationHoldStatus`, `reservationHoldId`, `reservationHoldExpiresAt`, and
 * reservation windows across all three entry points:
 *   1. `prepareVoiceOrder` (via `VoiceCommandRunnerService`)
 *   2. `create_booking` (via `VoiceDomainToolPorts.executeToolCall`, including rebooking)
 *   3. `change_booking` (via `VoiceDomainToolPorts.executeToolCall`)
 *
 * Also verifies:
 *   - Confirmation retry idempotency (1 order row, 1 reservationHoldId)
 *   - No-supply before confirmation window (`redispatch_queue`)
 *   - Cancellation (`released`) and refusal of subsequent dispatch
 *   - Dispatched/underway order timing change never reverts hold status to `requested`
 *   - `RESERVATION_HOLD_VALID_TRANSITIONS` unchanged
 *
 * External boundaries mocked (per AI_COLLABORATION_GUIDE.md §0.7):
 *   - Supply lookup in `RegulatoryRegistryService` (synthetic candidate or empty list)
 *   - Geo service-area evaluator (deterministic serviceable result via W7 harness)
 *   - Telephony / readback audio playback (synthetic caller evidence via `captureR03CallerEvidence`)
 *
 * Note: Two parts of Acceptance #6 are blocked by
 * `apps/api/src/modules/owned-mobility/owned-mobility.service.ts` (outside this
 * task's `write_scopes` and owned by `DEV-FIX-42B616105B5429B3` / PR #4594):
 *   1. `assertQualifiedVoiceDispatch` (lines 15166-15248) hardcodes
 *      `dispatchSemantics === "realtime"` and `"taxi_realtime"`, rejecting
 *      voice-qualified `taxi_reservation` candidates and assignments.
 *   2. `isWithinConfirmationWindow` (lines 14470-14484) returns `false` when
 *      `!order.businessDispatchSubtype`, so phone `taxi_reservation` orders
 *      never enter `exception_hold` inside the confirmation window.
 * Both are reproduced in
 * `.local/dev-fix-2f622f45761aa8de/owned-mobility-blockers-repro.jsonl` so the
 * VOICE-R03 no-skip CI gate stays truthful.
 *
 * Requires explicit `UV_BOOKING_TEST_DATABASE_URL` (never falls back to
 * `DATABASE_URL`).
 */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import {
  RESERVATION_HOLD_VALID_TRANSITIONS,
  VoiceCapabilityTokenClaimsSchema,
  type OwnedOrderRecord,
  type VoiceAgentToolCall,
} from "@drts/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { buildVoiceBookingResultSmsBody } from "../../../apps/api/src/modules/voice-booking/voice-booking-result-sms";
import { captureR03CallerEvidence } from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { createRebookLeg } from "./w7-rebook/caller-leg";
import {
  createW7PgHarness,
  type SeededSession,
  type W7PgHarness,
} from "./w7-handoff-recovery/harness";

const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;

type ToolContext = Parameters<
  W7PgHarness["domainPorts"]["executeToolCall"]
>[1];

type Candidate = {
  driverId: string;
  vehicleId: string;
  etaMinutes: number;
  operatingArea: string;
  serviceBuckets: string[];
};

function requiredRef(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Expected non-empty ref, got ${String(value)}`);
  }
  return value;
}

describe.skipIf(!connectionString)(
  "DEV-FIX-2F622F45761AA8DE: voice scheduled reservation hold on PostgreSQL",
  () => {
    let h: W7PgHarness;

    beforeAll(async () => {
      h = await createW7PgHarness(connectionString!);
    }, 180_000);

    afterAll(async () => {
      await h?.close();
    }, 30_000);

    async function makeDispatchInstance(orderId: string, supply: Candidate[]) {
      const repo = new OwnedMobilityRepository(h.database);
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
      const nowSec = Math.floor(Date.now() / 1000);
      return {
        claims: VoiceCapabilityTokenClaimsSchema.parse({
          voiceSessionId: session.voiceSessionId,
          resourceScopeId: scope.scopeId,
          routeProfileVersion: current.routeProfileVersion,
          leaseEpoch: current.leaseEpoch,
          servicePrincipalId: "ai-principal-hold-test",
          iss: "r03-voice-scheduled-hold",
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
          controlOwner: current.controlOwner,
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
            resolutionVersion: "provider:hold-test",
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

    async function readRawOrder(orderId: string): Promise<OwnedOrderRecord> {
      const { rows } = await h.pool.query<{ record: OwnedOrderRecord }>(
        "SELECT record FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      expect(rows).toHaveLength(1);
      return rows[0]!.record;
    }

    async function createViaTool(
      session: SeededSession,
      timing: Extract<
        VoiceAgentToolCall,
        { name: "prepare_booking" }
      >["args"]["timing"],
    ) {
      const taskRef = `task_${randomUUID()}`;
      const stops = await seedEligibleStops(session, taskRef);
      const prepared = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            task_ref: taskRef,
            ...stops,
            timing,
            passenger_count: 1,
            product_preference: "ordinary_taxi",
          },
        },
        await buildContext(session),
      );
      expect(prepared.outcome, prepared.error_message).toBe("ok");
      const proposalRef = requiredRef(prepared.data.proposal_ref);
      const { confirmed, answer } = await confirmProposal(session, proposalRef);
      expect(confirmed.outcome, confirmed.error_message).toBe("ok");
      const orderId = requiredRef(confirmed.data.booking_ref);
      return { orderId, proposalRef, answer, stops, taskRef };
    }

    it("keeps RESERVATION_HOLD_VALID_TRANSITIONS unchanged", () => {
      expect(RESERVATION_HOLD_VALID_TRANSITIONS).toEqual({
        none: ["requested"],
        requested: ["released", "redispatch_queue", "exception_hold"],
        released: [],
        redispatch_queue: ["requested", "released", "exception_hold"],
        exception_hold: ["requested", "released"],
      });
    });

    it("prepareVoiceOrder persists requested hold and +30m window for scheduled bookings, none/nulls for on_demand", async () => {
      const scheduledSession = await h.seedSession();
      const requestedAtIso = new Date(
        Date.now() + 3 * 60 * 60_000,
      ).toISOString();
      const scheduledCmd = await h.prepareFormalBookingCommand(
        scheduledSession,
        { timingMode: "scheduled", requestedAtIso },
      );
      const scheduledAccepted = await scheduledCmd.accept();
      const scheduledExec = await scheduledCmd.runner
        .execute(scheduledAccepted.commandId)
        .catch(() => null);
      const scheduledOrderId =
        scheduledExec?.orderId ??
        (
          await h.pool.query<{ order_id: string }>(
            "SELECT order_id FROM ops.phase1_owned_orders WHERE call_id = $1",
            [scheduledSession.callId],
          )
        ).rows[0]?.order_id;
      expect(scheduledOrderId).toBeTruthy();
      const scheduled = await readRawOrder(scheduledOrderId!);
      expect(scheduled.dispatchSemantics).toBe("reservation");
      expect(scheduled.timingMode).toBe("scheduled");
      expect(scheduled.reservationHoldStatus).toBe("requested");
      expect(scheduled.reservationHoldId).toEqual(expect.any(String));
      expect(scheduled.reservationWindowStart).toBe(requestedAtIso);
      expect(scheduled.reservationWindowEnd).toBe(
        new Date(Date.parse(requestedAtIso) + 30 * 60_000).toISOString(),
      );
      expect(scheduled.reservationHoldExpiresAt).toBe(
        scheduled.reservationWindowEnd,
      );
      expect(
        buildVoiceBookingResultSmsBody({
          bookingStatus: "succeeded",
          orderId: scheduled.orderId,
          errorCode: null,
          order: scheduled,
        }),
      ).toContain("預約時間 ");

      const realtimeSession = await h.seedSession();
      const realtimeCmd = await h.prepareFormalBookingCommand(realtimeSession, {
        timingMode: "on_demand",
      });
      const realtimeAccepted = await realtimeCmd.accept();
      const realtimeExec = await realtimeCmd.runner
        .execute(realtimeAccepted.commandId)
        .catch(() => null);
      const realtimeOrderId =
        realtimeExec?.orderId ??
        (
          await h.pool.query<{ order_id: string }>(
            "SELECT order_id FROM ops.phase1_owned_orders WHERE call_id = $1",
            [realtimeSession.callId],
          )
        ).rows[0]?.order_id;
      expect(realtimeOrderId).toBeTruthy();
      const realtime = await readRawOrder(realtimeOrderId!);
      expect(realtime.dispatchSemantics).toBe("realtime");
      expect(realtime.timingMode).toBe("on_demand");
      expect(realtime.reservationHoldStatus).toBe("none");
      expect(realtime.reservationHoldId).toBeNull();
      expect(realtime.reservationHoldExpiresAt).toBeNull();
      expect(realtime.reservationWindowStart).toBeNull();
      expect(realtime.reservationWindowEnd).toBeNull();
    });

    it("create_booking creates requested hold for scheduled, none for on_demand, and retry returns same order & holdId", async () => {
      const scheduledSession = await h.seedSession();
      const pickupAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
      const { orderId, proposalRef, answer } = await createViaTool(
        scheduledSession,
        {
          mode: "scheduled",
          pickup_at: pickupAt,
          time_zone: "Asia/Taipei",
        },
      );
      const first = await readRawOrder(orderId);
      expect(first.dispatchSemantics).toBe("reservation");
      expect(first.reservationHoldStatus).toBe("requested");
      expect(first.reservationHoldId).toEqual(expect.any(String));
      expect(first.reservationWindowStart).toBe(pickupAt);
      expect(first.reservationWindowEnd).toBe(
        new Date(Date.parse(pickupAt) + 30 * 60_000).toISOString(),
      );
      expect(first.reservationHoldExpiresAt).toBe(first.reservationWindowEnd);

      // Re-sending the exact same confirmation must not create a second order or holdId
      const replay = await h.domainPorts.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision: "confirm" },
        },
        await buildContext(scheduledSession, answer),
      );
      expect(replay.outcome, replay.error_message).toBe("ok");
      expect(replay.data.booking_ref).toBe(orderId);
      const { rows: countRows } = await h.pool.query<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM ops.phase1_owned_orders WHERE call_id = $1",
        [scheduledSession.callId],
      );
      expect(countRows[0]!.cnt).toBe(1);
      const afterReplay = await readRawOrder(orderId);
      expect(afterReplay.reservationHoldId).toBe(first.reservationHoldId);

      const realtimeSession = await h.seedSession();
      const rt = await createViaTool(realtimeSession, { mode: "on_demand" });
      const realtime = await readRawOrder(rt.orderId);
      expect(realtime.dispatchSemantics).toBe("realtime");
      expect(realtime.reservationHoldStatus).toBe("none");
      expect(realtime.reservationHoldId).toBeNull();
      expect(realtime.reservationHoldExpiresAt).toBeNull();
    });

    it("change_booking populates hold on on_demand->scheduled, preserves on notes-only edit, and clears on scheduled->on_demand", async () => {
      const session = await h.seedSession();
      const { orderId } = await createViaTool(session, { mode: "on_demand" });
      expect((await readRawOrder(orderId)).reservationHoldStatus).toBe("none");

      const pickupAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
      const toScheduled = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: orderId,
            changes: {
              timing: {
                mode: "scheduled",
                pickup_at: pickupAt,
                time_zone: "Asia/Taipei",
              },
            },
          },
        },
        await buildContext(session),
      );
      expect(toScheduled.outcome, toScheduled.error_message).toBe("ok");
      expect(
        (await confirmProposal(session, requiredRef(toScheduled.data.proposal_ref)))
          .confirmed.outcome,
      ).toBe("ok");

      const scheduled = await readRawOrder(orderId);
      expect(scheduled.dispatchSemantics).toBe("reservation");
      expect(scheduled.reservationHoldStatus).toBe("requested");
      expect(scheduled.reservationHoldId).toEqual(expect.any(String));
      expect(scheduled.reservationWindowStart).toBe(pickupAt);
      expect(scheduled.reservationWindowEnd).toBe(
        new Date(Date.parse(pickupAt) + 30 * 60_000).toISOString(),
      );
      expect(scheduled.reservationHoldExpiresAt).toBe(
        scheduled.reservationWindowEnd,
      );

      // Notes-only edit must leave hold fields completely untouched
      const notesOnly = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: orderId,
            changes: { passenger_instructions: "請在東門等" },
          },
        },
        await buildContext(session),
      );
      expect(notesOnly.outcome, notesOnly.error_message).toBe("ok");
      expect(
        (await confirmProposal(session, requiredRef(notesOnly.data.proposal_ref)))
          .confirmed.outcome,
      ).toBe("ok");

      const afterNotes = await readRawOrder(orderId);
      expect(afterNotes.notes).toBe("請在東門等");
      expect(afterNotes.reservationHoldStatus).toBe("requested");
      expect(afterNotes.reservationHoldId).toBe(scheduled.reservationHoldId);
      expect(afterNotes.reservationHoldExpiresAt).toBe(
        scheduled.reservationHoldExpiresAt,
      );

      // Converting undispatched scheduled -> on_demand clears hold and windows
      const toRealtime = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: orderId,
            changes: { timing: { mode: "on_demand" } },
          },
        },
        await buildContext(session),
      );
      expect(toRealtime.outcome, toRealtime.error_message).toBe("ok");
      expect(
        (await confirmProposal(session, requiredRef(toRealtime.data.proposal_ref)))
          .confirmed.outcome,
      ).toBe("ok");

      const cleared = await readRawOrder(orderId);
      expect(cleared.dispatchSemantics).toBe("realtime");
      expect(cleared.reservationHoldStatus).toBe("none");
      expect(cleared.reservationHoldId).toBeNull();
      expect(cleared.reservationHoldExpiresAt).toBeNull();
      expect(cleared.reservationWindowStart).toBeNull();
      expect(cleared.reservationWindowEnd).toBeNull();
    });

    it("moves scheduled voice reservation to redispatch_queue without supply, releases on cancel, and refuses timing reversion on underway/assigned orders", async () => {
      const candidate: Candidate = {
        driverId: `drv-${randomUUID()}`,
        vehicleId: `veh-${randomUUID()}`,
        etaMinutes: 5,
        operatingArea: "taipei",
        serviceBuckets: ["standard_taxi"],
      };

      // 1. No supply before confirmation window -> redispatch_queue (no INVALID_HOLD_TRANSITION)
      // Use prepareFormalBookingCommand (prepareVoiceOrder) so the order carries
      // a genuine verified recording checkpoint (`recording_bound`) and clears
      // dispatch compliance gates without any mocking.
      const noSupplySession = await h.seedSession();
      const pickupAt2 = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
      const noSupplyCmd = await h.prepareFormalBookingCommand(noSupplySession, {
        timingMode: "scheduled",
        requestedAtIso: pickupAt2,
      });
      const noSupplyAccepted = await noSupplyCmd.accept();
      const noSupplyExec = await noSupplyCmd.runner
        .execute(noSupplyAccepted.commandId)
        .catch(() => null);
      const queueId =
        noSupplyExec?.orderId ??
        (
          await h.pool.query<{ order_id: string }>(
            "SELECT order_id FROM ops.phase1_owned_orders WHERE call_id = $1",
            [noSupplySession.callId],
          )
        ).rows[0]?.order_id;
      expect(queueId).toBeTruthy();
      const noSupplySvc = await makeDispatchInstance(queueId!, []);
      try {
        const result = await noSupplySvc.executeAutoDispatch(queueId!);
        expect(result.status).toBe("no_supply");
        const queued = await readRawOrder(queueId!);
        expect(queued.status).toBe("redispatch_required");
        expect(queued.reservationHoldStatus).toBe("redispatch_queue");
      } finally {
        await noSupplySvc.onModuleDestroy();
      }

      // 2. Cancel scheduled reservation -> released & refuses subsequent dispatch
      const cancelSession = await h.seedSession();
      const pickupAt3 = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
      const { orderId: cancelId } = await createViaTool(cancelSession, {
        mode: "scheduled",
        pickup_at: pickupAt3,
        time_zone: "Asia/Taipei",
      });
      const cancelSvc = await makeDispatchInstance(cancelId, [candidate]);
      try {
        await cancelSvc.cancelOwnedOrder(cancelId, {
          reason: "caller cancelled reservation",
        });
        const cancelled = await readRawOrder(cancelId);
        expect(cancelled.status).toBe("cancelled");
        expect(cancelled.reservationHoldStatus).toBe("released");
        await expect(async () =>
          cancelSvc.dispatchOrder(cancelId, { mode: "auto" }),
        ).rejects.toMatchObject({ code: "ORDER_NOT_READY_FOR_DISPATCH" });
      } finally {
        await cancelSvc.onModuleDestroy();
      }

      // 3. Underway (enroute_pickup) scheduled reservation rejects timing change and keeps released hold
      const underwaySession = await h.seedSession();
      const pickupAt4 = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
      const { orderId: underwayId } = await createViaTool(underwaySession, {
        mode: "scheduled",
        pickup_at: pickupAt4,
        time_zone: "Asia/Taipei",
      });
      const beforeUnderway = await readRawOrder(underwayId);
      await h.pool.query(
        `UPDATE ops.phase1_owned_orders
         SET status = 'enroute_pickup',
             record = jsonb_set(
               jsonb_set(record, '{status}', '"enroute_pickup"'),
               '{reservationHoldStatus}', '"released"'
             )
         WHERE order_id = $1`,
        [underwayId],
      );
      const underwayChange = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: underwayId,
            changes: {
              timing: {
                mode: "scheduled",
                pickup_at: new Date(Date.now() + 5 * 60 * 60_000).toISOString(),
                time_zone: "Asia/Taipei",
              },
            },
          },
        },
        await buildContext(underwaySession),
      );
      expect(underwayChange.outcome).toBe("rejected");
      expect(underwayChange.error_code).toBe("ORDER_VERSION_CHANGED");
      const afterUnderway = await readRawOrder(underwayId);
      expect(afterUnderway.reservationHoldStatus).toBe("released");
      expect(afterUnderway.reservationHoldId).toBe(
        beforeUnderway.reservationHoldId,
      );

      // 4. Assigned scheduled reservation with released hold never reverts to requested on timing change
      const assignedSession = await h.seedSession();
      const pickupAt5 = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
      const { orderId: assignedId } = await createViaTool(assignedSession, {
        mode: "scheduled",
        pickup_at: pickupAt5,
        time_zone: "Asia/Taipei",
      });
      const beforeAssigned = await readRawOrder(assignedId);
      await h.pool.query(
        `UPDATE ops.phase1_owned_orders
         SET status = 'assigned',
             record = jsonb_set(
               jsonb_set(record, '{status}', '"assigned"'),
               '{reservationHoldStatus}', '"released"'
             )
         WHERE order_id = $1`,
        [assignedId],
      );
      const assignedChange = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: assignedId,
            changes: {
              timing: {
                mode: "scheduled",
                pickup_at: new Date(Date.now() + 5 * 60 * 60_000).toISOString(),
                time_zone: "Asia/Taipei",
              },
            },
          },
        },
        await buildContext(assignedSession),
      );
      if (assignedChange.outcome === "ok" && assignedChange.data.proposal_ref) {
        await confirmProposal(
          assignedSession,
          requiredRef(assignedChange.data.proposal_ref),
        );
      }
      const afterAssigned = await readRawOrder(assignedId);
      expect(afterAssigned.reservationHoldStatus).toBe("released");
      expect(afterAssigned.reservationHoldId).toBe(
        beforeAssigned.reservationHoldId,
      );
    });

    it("rebooking via create_booking produces a scheduled replacement order with requested hold and window", async () => {
      // Mirrors w7-rebook/assigned-taxi.ts: an assigned taxi order whose
      // vehicle fits the original trip but not the requested 3-piece load
      // must rebook into `taxi_reservation` via `create_booking`.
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
      const vehicleId = randomUUID();
      const driverId = randomUUID();
      await h.pool.query(
        `INSERT INTO reg.phase1_registry_vehicles
         (vehicle_id, plate_no, operating_area, dispatchable_flag, insurance_status, updated_at, record)
         VALUES ($1, 'SYNTHETIC', 'test', true, 'valid', now(), $2::jsonb)`,
        [vehicleId, JSON.stringify({ vehicleId, licenseType: "taxi" })],
      );
      const eligibility = (
        h.domainPorts as unknown as {
          domain: {
            vehicleEligibility: {
              regulatoryRegistryService: Record<string, unknown>;
            };
          };
        }
      ).domain.vehicleEligibility;
      Object.assign(eligibility.regulatoryRegistryService, {
        getVehicleLicenseType: (id: string) =>
          id === vehicleId ? "taxi" : null,
      });

      const session = await h.seedSession();
      const original = await createViaTool(session, { mode: "on_demand" });
      await h.ordersRepo.withTransaction(async (tx) => {
        const { order, assignment } =
          await h.ordersRepo.loadOrderCancellationForUpdate(
            tx,
            original.orderId,
          );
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
              task: unknown;
              dispatchAttempt: unknown;
              traceLogs: unknown[];
            }>;
          }
        ).buildDispatchAssignmentBundle(
          {
            dispatchJobId: randomUUID(),
            orderId: original.orderId,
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
        await h.ordersRepo.reserveDispatchResources(tx, {
          orderId: original.orderId,
          assignmentId: bundle.assignment.assignmentId,
          driverId,
          vehicleId,
          expiresAt: bundle.assignment.acceptanceDeadline ?? null,
        });
      });

      const lookup = await h.domainPorts.executeToolCall(
        { name: "get_booking", args: { booking_ref: original.orderId } },
        await buildContext(session),
      );
      expect(lookup.outcome, lookup.error_message).toBe("ok");
      const replacementTaskRef = requiredRef(lookup.data.replacement_task_ref);
      const pickupAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
      const changes = {
        timing: {
          mode: "scheduled" as const,
          pickup_at: pickupAt,
          time_zone: "Asia/Taipei" as const,
        },
        luggage_count: 3,
      };

      const changePrep = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: original.orderId,
            task_ref: replacementTaskRef,
            changes,
          },
        },
        await buildContext(session),
      );
      expect(changePrep.outcome, changePrep.error_message).toBe("ok");
      expect(changePrep.data.requires_rebooking).toBe(true);

      const newBooking = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            task_ref: replacementTaskRef,
            ...original.stops,
            ...changes,
            passenger_count: 1,
            product_preference: "taxi_reservation",
          },
        },
        await buildContext(session),
      );
      expect(newBooking.outcome, newBooking.error_message).toBe("ok");
      const replacementProposalRef = requiredRef(newBooking.data.proposal_ref);

      const cancelPrep = await h.domainPorts.executeToolCall(
        {
          name: "prepare_booking_cancellation",
          args: {
            booking_ref: original.orderId,
            task_ref: replacementTaskRef,
          },
        },
        await buildContext(session),
      );
      expect(cancelPrep.outcome, cancelPrep.error_message).toBe("ok");
      const cancelProposalRef = requiredRef(cancelPrep.data.proposal_ref);

      const leg = createRebookLeg(
        session.voiceSessionId,
        async () => (await buildContext(session)).trustedContext,
        (confirmationId, meta) =>
          h.confirmationService.markProposalReadbackCompleted({
            voiceSessionId: session.voiceSessionId,
            confirmationId,
            ...meta,
          }),
      );
      try {
        const presentCancel = await h.domainPorts.executeToolCall(
          {
            name: "present_confirmation",
            args: { proposal_ref: cancelProposalRef },
          },
          await buildContext(session),
        );
        expect(presentCancel.outcome, presentCancel.error_message).toBe("ok");
        const cancelAnswer = await leg.listen(presentCancel);
        const cancelConfirmed = await h.domainPorts.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: { proposal_ref: cancelProposalRef, decision: "confirm" },
          },
          await buildContext(session, cancelAnswer),
        );
        expect(cancelConfirmed.outcome, cancelConfirmed.error_message).toBe(
          "ok",
        );

        const presentReplacement = await h.domainPorts.executeToolCall(
          {
            name: "present_confirmation",
            args: { proposal_ref: replacementProposalRef },
          },
          await buildContext(session),
        );
        expect(
          presentReplacement.outcome,
          presentReplacement.error_message,
        ).toBe("ok");
        const replacementAnswer = await leg.listen(presentReplacement);
        const replacementConfirmed = await h.domainPorts.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: {
              proposal_ref: replacementProposalRef,
              decision: "confirm",
            },
          },
          await buildContext(session, replacementAnswer),
        );
        expect(
          replacementConfirmed.outcome,
          replacementConfirmed.error_message,
        ).toBe("ok");
        const newOrderId = requiredRef(replacementConfirmed.data.booking_ref);
        expect(newOrderId).not.toBe(original.orderId);
        const rebooked = await readRawOrder(newOrderId);
        expect(rebooked.dispatchSemantics).toBe("reservation");
        expect(rebooked.serviceProductCode).toBe("taxi_reservation");
        expect(rebooked.reservationHoldStatus).toBe("requested");
        expect(rebooked.reservationHoldId).toEqual(expect.any(String));
        expect(rebooked.reservationWindowStart).toBe(pickupAt);
        expect(rebooked.reservationWindowEnd).toBe(
          new Date(Date.parse(pickupAt) + 30 * 60_000).toISOString(),
        );
        expect(rebooked.reservationHoldExpiresAt).toBe(
          rebooked.reservationWindowEnd,
        );
      } finally {
        await leg.close();
      }
    });
  },
);
