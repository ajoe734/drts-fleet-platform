/**
 * DEV-FIX-33FB7E2AE661340F: Real PostgreSQL acceptance for transactional
 * completion event writes inside `handleRespondToConfirmation`.
 *
 * Uses official migrations via `createJourneyHarness()` (unmodified) and
 * real `VoiceDomainToolPorts`, `VoiceConfirmationService`,
 * `VoiceBookingRepository`, and `OwnedMobilityService`.
 *
 * Requires explicit `UV_BOOKING_TEST_DATABASE_URL`. Skipped runs never
 * constitute acceptance evidence.
 */
import { ok } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { VoiceAgentToolCall } from "@drts/contracts";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { captureR03CallerEvidence } from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { createJourneyHarness } from "./w7-journey-geo/postgres-harness";
import { prepareAssignedRebook } from "./w7-rebook/assigned-taxi";
import { createRebookLeg } from "./w7-rebook/caller-leg";

type Journey = ReturnType<typeof createJourneyHarness>;
type Session = Awaited<ReturnType<Journey["seedSession"]>>;
type Context = Parameters<Journey["ports"]["executeToolCall"]>[1];

function requiredRef(value: unknown): string {
  ok(typeof value === "string" && value.trim(), "missing tool reference");
  return value;
}

describe.skipIf(!process.env.UV_BOOKING_TEST_DATABASE_URL)(
  "DEV-FIX-33FB7E2AE661340F transactional completion event write (PostgreSQL)",
  () => {
    const h = createJourneyHarness();

    beforeAll(async () => {
      await h.open();
      h.database.getActiveTransactionClient = () => undefined;
    }, 60_000);

    afterAll(async () => {
      await h.close();
    }, 60_000);

    async function sql<
      T extends Record<string, unknown> = Record<string, unknown>,
    >(text: string, values: unknown[] = []): Promise<T[]> {
      const res = await h.read().query<T>(text, values);
      return res.rows;
    }

    async function withFailingEventTrigger<T>(
      eventType: string,
      run: () => Promise<T>,
    ): Promise<T> {
      const fnName = `voice.fail_evt_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const trgName = `trg_fail_evt_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      await sql(
        `CREATE FUNCTION ${fnName}() RETURNS trigger LANGUAGE plpgsql
         AS $$ BEGIN RAISE EXCEPTION 'injected: event write failed for %', NEW.event_type; END $$`,
      );
      await sql(
        `CREATE TRIGGER ${trgName} BEFORE INSERT ON voice.application_event
         FOR EACH ROW WHEN (NEW.event_type = '${eventType}')
         EXECUTE FUNCTION ${fnName}()`,
      );
      try {
        return await run();
      } finally {
        await sql(
          `DROP TRIGGER IF EXISTS ${trgName} ON voice.application_event`,
        );
        await sql(`DROP FUNCTION IF EXISTS ${fnName}()`);
      }
    }

    async function context(s: Session): Promise<Context> {
      const current = await h.repository.findSessionById(s.sid);
      ok(current);
      const authorization = new VoiceBookingAuthorizationService(
        h.repository,
        h.orders,
      );
      const ctx: Context = h.makeCtx(s, randomUUID());
      ctx.trustedContext.sessionVersion = current.sessionVersion;
      ctx.trustedContext.inputEpoch = current.inputEpoch;
      ctx.authorizedOrderIds = await authorization.listAuthorizedOrderIds(
        s.sid,
        s.scopeId,
      );
      return ctx;
    }

    async function seedStops(s: Session, taskRef: string) {
      async function stop(
        field: "pickup" | "dropoff",
        lat: number,
        lng: number,
      ) {
        const place = h.place(`Synthetic ${field}`, lat, lng);
        const saved = await h.repository.upsertLocationTask({
          voiceSessionId: s.sid,
          taskRef,
          field,
          locationTaskRef: randomUUID(),
          resolutionState: "operationally_validated",
          currentClues: [],
          rejectedCandidateRefs: [],
          candidates: [],
          selectedCandidateRef: place.selectedCandidateId,
          locationRef: randomUUID(),
          locationKind: "street_address",
          resolvedLocation: place,
          pickupPlan: null,
          operationalStatus: "eligible",
          expiresAt: place.validUntil,
        });
        return requiredRef(saved?.locationRef);
      }
      return {
        pickup_location_ref: await stop("pickup", 25.055, 121.525),
        dropoff_location_ref: await stop("dropoff", 25.0375, 121.5637),
      };
    }

    async function presentAndArm(s: Session, proposalRef: string) {
      const presented = await h.ports.executeToolCall(
        { name: "present_confirmation", args: { proposal_ref: proposalRef } },
        await context(s),
      );
      expect(presented.outcome, presented.error_message).toBe("ok");
      const confirmationId = requiredRef(presented.data.confirmation_id);
      const answer = await captureR03CallerEvidence(
        s.sid,
        confirmationId,
        (playback) =>
          h.confirmation.markProposalReadbackCompleted({
            voiceSessionId: s.sid,
            confirmationId,
            ...playback,
          }),
      );
      return { confirmationId, answer };
    }

    async function respondConfirm(
      s: Session,
      proposalRef: string,
      answer: Awaited<ReturnType<typeof presentAndArm>>["answer"],
    ) {
      const ctx = await context(s);
      return h.ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision: "confirm" },
        },
        { ...ctx, trustedContext: { ...ctx.trustedContext, ...answer } },
      );
    }

    async function prepareBooking(s: Session) {
      const taskRef = randomUUID();
      const stops = await seedStops(s, taskRef);
      const prepared = await h.ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            task_ref: taskRef,
            ...stops,
            timing: { mode: "on_demand" },
            passenger_count: 1,
            luggage_count: 1,
            product_preference: "ordinary_taxi",
          },
        },
        await context(s),
      );
      expect(prepared.outcome, prepared.error_message).toBe("ok");
      const proposalRef = requiredRef(prepared.data.proposal_ref);
      const proposal = await h.repository.findProposalByRef(proposalRef);
      ok(proposal);
      return { taskRef, stops, proposalRef, proposal };
    }

    async function createBooking(s: Session) {
      const { proposalRef, proposal, stops } = await prepareBooking(s);
      const { answer } = await presentAndArm(s, proposalRef);
      const created = await respondConfirm(s, proposalRef, answer);
      expect(created.outcome, created.error_message).toBe("ok");
      const orderId = requiredRef(created.data.booking_ref);
      return { orderId, proposal, stops };
    }

    it("cancel_booking rolls back order, intent, and confirmation when cancel_booking_completed fails, then retries once and replays cleanly", async () => {
      const s = await h.seedSession();
      const { orderId } = await createBooking(s);
      const preview = await h.ports.executeToolCall(
        {
          name: "prepare_booking_cancellation",
          args: { booking_ref: orderId },
        },
        await context(s),
      );
      expect(preview.outcome, preview.error_message).toBe("ok");
      const proposalRef = requiredRef(preview.data.proposal_ref);
      const operationRef = requiredRef(preview.data.operation_ref);
      const { confirmationId, answer } = await presentAndArm(s, proposalRef);

      await withFailingEventTrigger("cancel_booking_completed", async () => {
        await expect(respondConfirm(s, proposalRef, answer)).rejects.toThrow(
          "injected: event write failed for cancel_booking_completed",
        );
      });

      const afterFail = await sql(
        `SELECT
             (SELECT status FROM ops.phase1_owned_orders WHERE order_id = $1) AS order_status,
             (SELECT aggregate_version FROM ops.phase1_owned_orders WHERE order_id = $1) AS order_version,
             (SELECT status FROM voice.intent WHERE operation_ref = $2) AS intent_status,
             (SELECT status FROM voice.proposal WHERE proposal_ref = $3) AS proposal_status,
             (SELECT state FROM voice.confirmation WHERE confirmation_id = $4) AS confirmation_state,
             (SELECT count(*)::int FROM voice.application_event WHERE operation_ref = $2 AND event_type = 'cancel_booking_completed') AS events`,
        [orderId, operationRef, proposalRef, confirmationId],
      );
      if (afterFail[0]?.order_status === "cancelled") {
        const replayProbe = await respondConfirm(s, proposalRef, answer);
        const statusProbe = await h.ports.executeToolCall(
          {
            name: "get_operation_status",
            args: { operation_ref: operationRef },
          },
          await context(s),
        );
        console.log(
          "BASELINE_CANCEL_DEFECT",
          JSON.stringify({
            afterFail: afterFail[0],
            replayProbe: {
              outcome: replayProbe.outcome,
              data: replayProbe.data,
            },
            statusProbe: {
              outcome: statusProbe.outcome,
              data: statusProbe.data,
            },
          }),
        );
      }
      expect(afterFail).toEqual([
        {
          order_status: "created",
          order_version: 1,
          intent_status: "collecting",
          proposal_status: "awaiting_confirmation",
          confirmation_state: "awaiting_answer",
          events: 0,
        },
      ]);

      const retried = await respondConfirm(s, proposalRef, answer);
      expect(retried).toMatchObject({
        outcome: "ok",
        data: {
          effect: "cancel_booking",
          booking_ref: orderId,
          operation_ref: operationRef,
          status: "cancelled",
          receipt_status: "succeeded",
        },
      });
      const afterRetry = await sql(
        `SELECT
             (SELECT status FROM ops.phase1_owned_orders WHERE order_id = $1) AS order_status,
             (SELECT aggregate_version FROM ops.phase1_owned_orders WHERE order_id = $1) AS order_version,
             (SELECT status FROM voice.intent WHERE operation_ref = $2) AS intent_status,
             (SELECT count(*)::int FROM voice.application_event WHERE operation_ref = $2 AND event_type = 'cancel_booking_completed') AS events`,
        [orderId, operationRef],
      );
      expect(afterRetry).toEqual([
        {
          order_status: "cancelled",
          order_version: 2,
          intent_status: "committed",
          events: 1,
        },
      ]);

      const replay = await respondConfirm(s, proposalRef, answer);
      expect(replay).toMatchObject({
        outcome: "ok",
        data: { idempotent_replay: true, receipt_status: "succeeded" },
      });
      const afterReplay = await sql(
        `SELECT count(*)::int AS events FROM voice.application_event WHERE operation_ref = $1 AND event_type = 'cancel_booking_completed'`,
        [operationRef],
      );
      expect(afterReplay).toEqual([{ events: 1 }]);
    }, 60_000);

    it("create_booking rolls back order, receipt, audit, link, and confirmation when create_booking_completed fails, then retries once and replays cleanly", async () => {
      const s = await h.seedSession();
      const { proposalRef, proposal } = await prepareBooking(s);
      const { confirmationId, answer } = await presentAndArm(s, proposalRef);

      await withFailingEventTrigger("create_booking_completed", async () => {
        await expect(respondConfirm(s, proposalRef, answer)).rejects.toThrow(
          "injected: event write failed for create_booking_completed",
        );
      });

      const afterFail = await sql(
        `SELECT
             (SELECT count(*)::int FROM ops.phase1_owned_orders WHERE voice_intent_id = $1) AS orders,
             (SELECT count(*)::int FROM voice.command_receipt WHERE intent_id = $1) AS receipts,
             (SELECT count(*)::int FROM voice.booking_audit_intent a JOIN voice.command_receipt r USING (command_id) WHERE r.intent_id = $1) AS audits,
             (SELECT count(*)::int FROM voice.call_resource_link WHERE intent_id = $1) AS links,
             (SELECT status FROM voice.intent WHERE intent_id = $1) AS intent_status,
             (SELECT status FROM voice.proposal WHERE proposal_ref = $2) AS proposal_status,
             (SELECT state FROM voice.confirmation WHERE confirmation_id = $3) AS confirmation_state,
             (SELECT count(*)::int FROM voice.application_event WHERE operation_ref = $4 AND event_type = 'create_booking_completed') AS events`,
        [proposal.intentId, proposalRef, confirmationId, proposal.operationRef],
      );
      expect(afterFail).toEqual([
        {
          orders: 0,
          receipts: 0,
          audits: 0,
          links: 0,
          intent_status: "drafting",
          proposal_status: "awaiting_confirmation",
          confirmation_state: "awaiting_answer",
          events: 0,
        },
      ]);

      const retried = await respondConfirm(s, proposalRef, answer);
      expect(retried).toMatchObject({
        outcome: "ok",
        data: {
          effect: "create_booking",
          operation_ref: proposal.operationRef,
          status: "created",
          receipt_status: "succeeded",
        },
      });
      const afterRetry = await sql(
        `SELECT
             (SELECT count(*)::int FROM ops.phase1_owned_orders WHERE voice_intent_id = $1) AS orders,
             (SELECT count(*)::int FROM voice.command_receipt WHERE intent_id = $1) AS receipts,
             (SELECT count(*)::int FROM voice.booking_audit_intent a JOIN voice.command_receipt r USING (command_id) WHERE r.intent_id = $1) AS audits,
             (SELECT count(*)::int FROM voice.call_resource_link WHERE intent_id = $1) AS links,
             (SELECT status FROM voice.intent WHERE intent_id = $1) AS intent_status,
             (SELECT count(*)::int FROM voice.application_event WHERE operation_ref = $2 AND event_type = 'create_booking_completed') AS events`,
        [proposal.intentId, proposal.operationRef],
      );
      expect(afterRetry).toEqual([
        {
          orders: 1,
          receipts: 1,
          audits: 1,
          links: 1,
          intent_status: "committed",
          events: 1,
        },
      ]);

      const replay = await respondConfirm(s, proposalRef, answer);
      expect(replay).toMatchObject({
        outcome: "ok",
        data: { idempotent_replay: true, receipt_status: "succeeded" },
      });
      const afterReplay = await sql(
        `SELECT
             (SELECT count(*)::int FROM ops.phase1_owned_orders WHERE voice_intent_id = $1) AS orders,
             (SELECT count(*)::int FROM voice.command_receipt WHERE intent_id = $1) AS receipts,
             (SELECT count(*)::int FROM voice.application_event WHERE operation_ref = $2 AND event_type = 'create_booking_completed') AS events`,
        [proposal.intentId, proposal.operationRef],
      );
      expect(afterReplay).toEqual([{ orders: 1, receipts: 1, events: 1 }]);
    }, 60_000);

    it("change_booking rolls back order mutation, intent, and confirmation when change_booking_completed fails, then retries once and replays cleanly", async () => {
      const s = await h.seedSession();
      const { orderId } = await createBooking(s);
      const preview = await h.ports.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: orderId,
            changes: { luggage_count: 2 },
          },
        } satisfies VoiceAgentToolCall,
        await context(s),
      );
      expect(preview.outcome, preview.error_message).toBe("ok");
      const proposalRef = requiredRef(preview.data.proposal_ref);
      const operationRef = requiredRef(preview.data.operation_ref);
      const { confirmationId, answer } = await presentAndArm(s, proposalRef);

      await withFailingEventTrigger("change_booking_completed", async () => {
        await expect(respondConfirm(s, proposalRef, answer)).rejects.toThrow(
          "injected: event write failed for change_booking_completed",
        );
      });

      const afterFail = await sql(
        `SELECT
             (SELECT aggregate_version FROM ops.phase1_owned_orders WHERE order_id = $1) AS order_version,
             (SELECT (record->'bookingRequirements'->>'luggageCount')::int FROM ops.phase1_owned_orders WHERE order_id = $1) AS luggage_count,
             (SELECT status FROM voice.intent WHERE operation_ref = $2) AS intent_status,
             (SELECT status FROM voice.proposal WHERE proposal_ref = $3) AS proposal_status,
             (SELECT state FROM voice.confirmation WHERE confirmation_id = $4) AS confirmation_state,
             (SELECT count(*)::int FROM voice.application_event WHERE operation_ref = $2 AND event_type = 'change_booking_completed') AS events`,
        [orderId, operationRef, proposalRef, confirmationId],
      );
      expect(afterFail).toEqual([
        {
          order_version: 1,
          luggage_count: 1,
          intent_status: "collecting",
          proposal_status: "awaiting_confirmation",
          confirmation_state: "awaiting_answer",
          events: 0,
        },
      ]);

      const retried = await respondConfirm(s, proposalRef, answer);
      expect(retried).toMatchObject({
        outcome: "ok",
        data: {
          effect: "change_booking",
          booking_ref: orderId,
          operation_ref: operationRef,
          receipt_status: "succeeded",
        },
      });
      const afterRetry = await sql(
        `SELECT
             (SELECT aggregate_version FROM ops.phase1_owned_orders WHERE order_id = $1) AS order_version,
             (SELECT (record->'bookingRequirements'->>'luggageCount')::int FROM ops.phase1_owned_orders WHERE order_id = $1) AS luggage_count,
             (SELECT status FROM voice.intent WHERE operation_ref = $2) AS intent_status,
             (SELECT count(*)::int FROM voice.application_event WHERE operation_ref = $2 AND event_type = 'change_booking_completed') AS events`,
        [orderId, operationRef],
      );
      expect(afterRetry).toEqual([
        {
          order_version: 2,
          luggage_count: 2,
          intent_status: "committed",
          events: 1,
        },
      ]);

      const replay = await respondConfirm(s, proposalRef, answer);
      expect(replay).toMatchObject({
        outcome: "ok",
        data: { idempotent_replay: true },
      });
      const afterReplay = await sql(
        `SELECT
             (SELECT aggregate_version FROM ops.phase1_owned_orders WHERE order_id = $1) AS order_version,
             (SELECT count(*)::int FROM voice.application_event WHERE operation_ref = $2 AND event_type = 'change_booking_completed') AS events`,
        [orderId, operationRef],
      );
      expect(afterReplay).toEqual([{ order_version: 2, events: 1 }]);
    }, 60_000);

    it("rebook step 2 (create_booking) rolls back replacement order and receipt on create_booking_completed failure while opening followup, then retries once and resolves followup", async () => {
      const s = await h.seedSession();
      const { orderId, proposal: original, stops } = await createBooking(s);
      const rebook = await prepareAssignedRebook(h, {
        keys: {
          session: s,
          original: {
            intentId: original.intentId,
            operationRef: original.operationRef,
          },
          originalOrderId: orderId,
          leaseEpoch: 1,
        },
        stops,
        context: () => context(s),
      });
      const replacementProposalRef =
        rebook.pair.replacement.proposal.proposal_ref;
      const replacementOpRef = rebook.keys.replacement.operationRef;
      const replacementIntentId = rebook.keys.replacement.intentId;

      await withFailingEventTrigger("create_booking_completed", async () => {
        await expect(
          h.ports.executeToolCall(
            {
              name: "respond_to_confirmation",
              args: {
                proposal_ref: replacementProposalRef,
                decision: "confirm",
              },
            },
            await rebook.answer(),
          ),
        ).rejects.toThrow(
          "injected: event write failed for create_booking_completed",
        );
      });

      const afterFail = await sql(
        `SELECT
             (SELECT count(*)::int FROM ops.phase1_owned_orders WHERE voice_intent_id = $1) AS orders,
             (SELECT count(*)::int FROM voice.command_receipt WHERE intent_id = $1) AS receipts,
             (SELECT status FROM voice.intent WHERE intent_id = $1) AS intent_status,
             (SELECT count(*)::int FROM voice.application_event WHERE operation_ref = $2 AND event_type = 'create_booking_completed') AS completed_events,
             (SELECT count(*)::int FROM voice.application_event WHERE voice_session_id = $3 AND event_type = 'rebook_followup_pending') AS pending_followups`,
        [replacementIntentId, replacementOpRef, s.sid],
      );
      expect(afterFail).toEqual([
        {
          orders: 0,
          receipts: 0,
          intent_status: "drafting",
          completed_events: 0,
          pending_followups: 1,
        },
      ]);

      const retried = await h.ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: {
            proposal_ref: replacementProposalRef,
            decision: "confirm",
          },
        },
        await rebook.answer(),
      );
      expect(retried).toMatchObject({
        outcome: "ok",
        data: {
          effect: "create_booking",
          status: "created",
          receipt_status: "succeeded",
          followup_status: "resolved",
        },
      });
      const afterRetry = await sql<{
        orders: number;
        receipts: number;
        completed_events: number;
        resolved_followups: number;
        projection: Record<string, unknown> | null;
      }>(
        `SELECT
             (SELECT count(*)::int FROM ops.phase1_owned_orders WHERE voice_intent_id = $1) AS orders,
             (SELECT count(*)::int FROM voice.command_receipt WHERE intent_id = $1) AS receipts,
             (SELECT count(*)::int FROM voice.application_event WHERE operation_ref = $2 AND event_type = 'create_booking_completed') AS completed_events,
             (SELECT count(*)::int FROM voice.application_event WHERE voice_session_id = $3 AND event_type = 'rebook_followup_resolved') AS resolved_followups,
             (SELECT public_projection FROM voice.application_event WHERE operation_ref = $2 AND event_type = 'create_booking_completed' LIMIT 1) AS projection`,
        [replacementIntentId, replacementOpRef, s.sid],
      );
      expect(afterRetry[0]).toMatchObject({
        orders: 1,
        receipts: 1,
        completed_events: 1,
        resolved_followups: 1,
      });
      expect(afterRetry[0]?.projection).not.toHaveProperty("followup_status");
      expect(afterRetry[0]?.projection).not.toHaveProperty("followup_ref");

      const replay = await h.ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: {
            proposal_ref: replacementProposalRef,
            decision: "confirm",
          },
        },
        await rebook.answer(),
      );
      expect(replay).toMatchObject({
        outcome: "ok",
        data: { idempotent_replay: true, followup_status: "resolved" },
      });
      const afterReplay = await sql(
        `SELECT count(*)::int AS completed_events FROM voice.application_event WHERE operation_ref = $1 AND event_type = 'create_booking_completed'`,
        [replacementOpRef],
      );
      expect(afterReplay).toEqual([{ completed_events: 1 }]);
    }, 60_000);

    it("rebook step 1 (cancel_booking) rolls back assigned taxi cancellation and reservations when cancel_booking_completed fails, then retries once", async () => {
      const s = await h.seedSession();
      const { orderId, stops } = await createBooking(s);
      // Seed assignment & held reservations via real ORDERCORE bundle
      const vehicleId = randomUUID();
      const driverId = randomUUID();
      const existingReg = await sql(
        "SELECT to_regclass('reg.phase1_registry_vehicles') AS reg_tbl",
      );
      if (!existingReg[0]?.reg_tbl) {
        await sql(
          "CREATE SCHEMA IF NOT EXISTS reg; CREATE SCHEMA IF NOT EXISTS billing",
        );
        const { readFileSync } = await import("node:fs");
        await sql(
          readFileSync(
            new URL(
              "../../../infra/migrations/V0012__phase1_remaining_runtime_snapshots.sql",
              import.meta.url,
            ),
            "utf8",
          ),
        );
      }
      await sql(
        `INSERT INTO reg.phase1_registry_vehicles
           (vehicle_id,plate_no,operating_area,dispatchable_flag,insurance_status,updated_at,record)
           VALUES ($1,'SYNTH-RB1','test',true,'valid',now(),$2::jsonb)`,
        [vehicleId, JSON.stringify({ vehicleId, licenseType: "taxi" })],
      );
      const eligibility = h.ports["domain"]?.vehicleEligibility;
      ok(eligibility);
      Object.assign(eligibility["regulatoryRegistryService"], {
        getVehicleLicenseType: (id: string) =>
          id === vehicleId ? "taxi" : null,
      });
      const assignmentId = await h.orders.withTransaction(async (tx) => {
        const { order } = await h.orders.loadOrderCancellationForUpdate(
          tx,
          orderId,
        );
        const bundle = await h.service["buildDispatchAssignmentBundle"](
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
        await h.orders.persistOrderWorkflow(tx, {
          orders: [bundle.order],
          dispatchJobs: [bundle.dispatchJob],
          dispatchAssignments: [bundle.assignment],
          driverTasks: [bundle.task],
          dispatchAttempts: [bundle.dispatchAttempt],
          dispatchTraceLogs: bundle.traceLogs,
        });
        await h.orders.reserveDispatchResources(tx, {
          orderId,
          assignmentId: bundle.assignment.assignmentId,
          driverId,
          vehicleId,
          expiresAt: bundle.assignment.acceptanceDeadline ?? null,
        });
        return bundle.assignment.assignmentId;
      });

      const lookup = await h.ports.executeToolCall(
        { name: "get_booking", args: { booking_ref: orderId } },
        await context(s),
      );
      const taskRef = requiredRef(lookup.data.replacement_task_ref);
      const changes = {
        timing: {
          mode: "scheduled" as const,
          pickup_at: new Date(Date.now() + 7_200_000).toISOString(),
          time_zone: "Asia/Taipei" as const,
        },
        luggage_count: 3,
      };
      const chg = await h.ports.executeToolCall(
        {
          name: "prepare_booking_change",
          args: { booking_ref: orderId, task_ref: taskRef, changes },
        },
        await context(s),
      );
      expect(chg.outcome, chg.error_message).toBe("ok");
      const preview = await h.ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            task_ref: taskRef,
            ...stops,
            ...changes,
            passenger_count: 1,
            product_preference: "taxi_reservation",
          },
        },
        await context(s),
      );
      expect(preview.outcome, preview.error_message).toBe("ok");
      const removal = await h.ports.executeToolCall(
        {
          name: "prepare_booking_cancellation",
          args: { booking_ref: orderId, task_ref: taskRef },
        },
        await context(s),
      );
      expect(removal.outcome, removal.error_message).toBe("ok");
      const cancelProposalRef = requiredRef(removal.data.proposal_ref);
      const cancelOpRef = requiredRef(removal.data.operation_ref);

      const presentCtx = async () => {
        const ctx = await context(s);
        Object.assign(ctx.trustedContext, {
          controlOwner: "ai",
          resourceScopeId: ctx.claims.resourceScopeId,
          routeProfileVersion: ctx.claims.routeProfileVersion,
        });
        return ctx;
      };
      const leg = createRebookLeg(
        s.sid,
        async () => (await presentCtx()).trustedContext,
        (confirmationId, meta) =>
          h.confirmation.markProposalReadbackCompleted({
            voiceSessionId: s.sid,
            confirmationId,
            ...meta,
          }),
      );
      try {
        const shown = await h.ports.executeToolCall(
          {
            name: "present_confirmation",
            args: { proposal_ref: cancelProposalRef },
          },
          await presentCtx(),
        );
        expect(shown.outcome, shown.error_message).toBe("ok");
        const proof = await leg.listen(shown);

        const submitStep1 = async () => {
          const ctx = await presentCtx();
          return h.ports.executeToolCall(
            {
              name: "respond_to_confirmation",
              args: { proposal_ref: cancelProposalRef, decision: "confirm" },
            },
            {
              ...ctx,
              trustedContext: {
                ...ctx.trustedContext,
                ...proof,
              },
            },
          );
        };

        await withFailingEventTrigger("cancel_booking_completed", async () => {
          await expect(submitStep1()).rejects.toThrow(
            "injected: event write failed for cancel_booking_completed",
          );
        });

        const afterFail = await sql(
          `SELECT
               (SELECT status FROM ops.phase1_owned_orders WHERE order_id = $1) AS order_status,
               (SELECT status FROM ops.phase1_dispatch_assignments WHERE assignment_id = $2) AS assignment_status,
               (SELECT count(*)::int FROM ops.dispatch_resource_reservations WHERE assignment_id = $2 AND status = 'held') AS held_count,
               (SELECT count(*)::int FROM voice.application_event WHERE operation_ref = $3 AND event_type = 'cancel_booking_completed') AS events`,
          [orderId, assignmentId, cancelOpRef],
        );
        expect(afterFail).toEqual([
          {
            order_status: "assigned",
            assignment_status: "assigned",
            held_count: 2,
            events: 0,
          },
        ]);

        const retried = await submitStep1();
        expect(retried).toMatchObject({
          outcome: "ok",
          data: {
            effect: "cancel_booking",
            booking_ref: orderId,
            status: "cancelled",
            receipt_status: "succeeded",
          },
        });
        const afterRetry = await sql(
          `SELECT
               (SELECT status FROM ops.phase1_owned_orders WHERE order_id = $1) AS order_status,
               (SELECT status FROM ops.phase1_dispatch_assignments WHERE assignment_id = $2) AS assignment_status,
               (SELECT count(*)::int FROM ops.dispatch_resource_reservations WHERE assignment_id = $2 AND status = 'released') AS released_count,
               (SELECT count(*)::int FROM voice.application_event WHERE operation_ref = $3 AND event_type = 'cancel_booking_completed') AS events`,
          [orderId, assignmentId, cancelOpRef],
        );
        expect(afterRetry).toEqual([
          {
            order_status: "cancelled",
            assignment_status: "cancelled",
            released_count: 2,
            events: 1,
          },
        ]);
      } finally {
        leg.close();
      }
    }, 60_000);

    it("post-commit finalize() failure after cancel_booking preserves the committed cancel_booking_completed event", async () => {
      const s = await h.seedSession();
      const { orderId } = await createBooking(s);
      const preview = await h.ports.executeToolCall(
        {
          name: "prepare_booking_cancellation",
          args: { booking_ref: orderId },
        },
        await context(s),
      );
      expect(preview.outcome, preview.error_message).toBe("ok");
      const proposalRef = requiredRef(preview.data.proposal_ref);
      const operationRef = requiredRef(preview.data.operation_ref);
      const { answer } = await presentAndArm(s, proposalRef);

      const origCancel = h.service.cancelOwnedOrder.bind(h.service);
      const spy = vi
        .spyOn(h.service, "cancelOwnedOrder")
        .mockImplementationOnce((async (
          ...args: Parameters<typeof origCancel>
        ) => {
          const res = await origCancel(...args);
          if (res && typeof res === "object" && "order" in res) {
            return {
              order: (res as { order: unknown }).order,
              finalize: async () => {
                throw new Error("injected post-commit finalize failure");
              },
            };
          }
          return res;
        }) as never);
      try {
        await expect(respondConfirm(s, proposalRef, answer)).rejects.toThrow(
          "injected post-commit finalize failure",
        );
      } finally {
        spy.mockRestore();
      }

      const afterFail = await sql(
        `SELECT
             (SELECT status FROM ops.phase1_owned_orders WHERE order_id = $1) AS order_status,
             (SELECT status FROM voice.intent WHERE operation_ref = $2) AS intent_status,
             (SELECT count(*)::int FROM voice.application_event WHERE operation_ref = $2 AND event_type = 'cancel_booking_completed') AS events`,
        [orderId, operationRef],
      );
      expect(afterFail).toEqual([
        {
          order_status: "cancelled",
          intent_status: "committed",
          events: 1,
        },
      ]);

      const replay = await respondConfirm(s, proposalRef, answer);
      expect(replay).toMatchObject({
        outcome: "ok",
        data: { idempotent_replay: true, receipt_status: "succeeded" },
      });
      const afterReplay = await sql(
        `SELECT count(*)::int AS events FROM voice.application_event WHERE operation_ref = $1 AND event_type = 'cancel_booking_completed'`,
        [operationRef],
      );
      expect(afterReplay).toEqual([{ events: 1 }]);
    }, 60_000);

    it("kill-switch rejection writes no create_booking_completed event, and replaying an old receipt under stop adds no event", async () => {
      const sCommitted = await h.seedSession();
      const { proposalRef: committedProposalRef, proposal: committedProposal } =
        await prepareBooking(sCommitted);
      const { answer: committedAnswer } = await presentAndArm(
        sCommitted,
        committedProposalRef,
      );
      const created = await respondConfirm(
        sCommitted,
        committedProposalRef,
        committedAnswer,
      );
      expect(created.outcome, created.error_message).toBe("ok");
      const beforeStop = await sql(
        `SELECT count(*)::int AS events FROM voice.application_event WHERE operation_ref = $1 AND event_type = 'create_booking_completed'`,
        [committedProposal.operationRef],
      );
      expect(beforeStop).toEqual([{ events: 1 }]);

      const sBlocked = await h.seedSession();
      const { proposalRef: blockedProposalRef, proposal: blockedProposal } =
        await prepareBooking(sBlocked);
      const { answer: blockedAnswer } = await presentAndArm(
        sBlocked,
        blockedProposalRef,
      );

      await sql(
        `UPDATE admin.feature_flags SET enabled = true WHERE flag_key = 'voice.admissionStopped'`,
      );
      try {
        const rejected = await respondConfirm(
          sBlocked,
          blockedProposalRef,
          blockedAnswer,
        );
        expect(rejected).toMatchObject({
          outcome: "rejected",
          error_code: "CAPABILITY_UNAVAILABLE",
        });
        const blockedEvents = await sql(
          `SELECT count(*)::int AS events FROM voice.application_event WHERE operation_ref = $1 AND event_type = 'create_booking_completed'`,
          [blockedProposal.operationRef],
        );
        expect(blockedEvents).toEqual([{ events: 0 }]);

        const replay = await respondConfirm(
          sCommitted,
          committedProposalRef,
          committedAnswer,
        );
        expect(replay).toMatchObject({
          outcome: "ok",
          data: { idempotent_replay: true, receipt_status: "succeeded" },
        });
        const afterReplay = await sql(
          `SELECT count(*)::int AS events FROM voice.application_event WHERE operation_ref = $1 AND event_type = 'create_booking_completed'`,
          [committedProposal.operationRef],
        );
        expect(afterReplay).toEqual([{ events: 1 }]);
      } finally {
        await sql(
          `UPDATE admin.feature_flags SET enabled = false WHERE flag_key = 'voice.admissionStopped'`,
        );
      }
    }, 60_000);
  },
);
