import { ok } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect } from "vitest";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import type { createJourneyHarness } from "../w7-journey-geo/postgres-harness";
import { createRebookLeg } from "./caller-leg";
import { captureRebookConfirmation } from "./confirmation-readback";
import { captureRebookEvidencePlan } from "./rebook-evidence-sequence";
import { readRebookOperations } from "./operation-readback";

type Journey = ReturnType<typeof createJourneyHarness>;
type Context = Parameters<Journey["ports"]["executeToolCall"]>[1];
export type OriginalTaxi = {
  keys: {
    session: Awaited<ReturnType<Journey["seedSession"]>>;
    original: { intentId: string; operationRef: string };
    originalOrderId: string;
    leaseEpoch: number;
  };
  stops: { pickup_location_ref: string; dropoff_location_ref: string };
  context: () => Promise<Context>;
};

export function ref(value: unknown) {
  ok(typeof value === "string" && value.trim(), "missing domain reference");
  return value;
}

// #3887 requires an assigned vehicle which fits the original trip but
// cannot take the requested load. Seed only dispatch inputs. Use ORDERCORE's
// actual bundle, workflow serializer and paired resource reservations.
async function assignTaxi(h: Journey, orderId: string) {
  const vehicleId = randomUUID();
  const driverId = randomUUID();
  await h
    .read()
    .query(
      "CREATE SCHEMA IF NOT EXISTS reg; CREATE SCHEMA IF NOT EXISTS billing",
    );
  await h
    .read()
    .query(
      readFileSync(
        new URL(
          "../../../../infra/migrations/V0012__phase1_remaining_runtime_snapshots.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
  const {
    rows: [vehicle],
  } = await h.read().query(
    `INSERT INTO reg.phase1_registry_vehicles
     (vehicle_id,plate_no,operating_area,dispatchable_flag,insurance_status,updated_at,record)
     VALUES ($1,'SYNTHETIC','test',true,'valid',now(),$2::jsonb)
     RETURNING record`,
    [vehicleId, { vehicleId, licenseType: "taxi" }],
  );
  const eligibility = h.ports["domain"]?.vehicleEligibility;
  ok(eligibility);
  // Supply the missing registry cache on the journey harness. The real
  // qualification also locks and compares the persisted registry license.
  Object.assign(eligibility["regulatoryRegistryService"], {
    getVehicleLicenseType: (id: string) =>
      id === vehicle.record.vehicleId ? vehicle.record.licenseType : null,
  });
  // The harness uses standalone pool checkouts with no ambient transaction.
  h.database.getActiveTransactionClient = () => undefined;
  return h.orders.withTransaction(async (tx) => {
    const { order, assignment } = await h.orders.loadOrderCancellationForUpdate(
      tx,
      orderId,
    );
    expect(assignment).toBeNull();
    expect(order).toMatchObject({
      status: "created",
      aggregateVersion: 1,
      serviceProductCode: "taxi_realtime",
    });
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
    const { assignmentId, acceptanceDeadline } = bundle.assignment;
    const held = await h.orders.reserveDispatchResources(tx, {
      orderId,
      assignmentId,
      driverId,
      vehicleId,
      expiresAt: acceptanceDeadline ?? null,
    });
    expect(held).toHaveLength(2);
    return assignmentId;
  });
}

export async function dispatchSnapshot(
  h: Journey,
  assignmentId: string,
  cancelled: boolean,
) {
  const { rows } = await h.read().query(
    `SELECT a.assignment_id, a.status AS assignment, t.status AS task,
            r.reservation_id, r.resource_type, r.resource_id,
            r.status AS reservation, r.version
     FROM ops.phase1_dispatch_assignments a
     JOIN ops.phase1_driver_tasks t USING (assignment_id,task_id,order_id)
     JOIN ops.dispatch_resource_reservations r USING (assignment_id,order_id)
     WHERE a.assignment_id=$1 ORDER BY r.resource_type`,
    [assignmentId],
  );
  expect(rows).toMatchObject(
    ["driver", "vehicle"].map((resource_type) => ({
      assignment_id: assignmentId,
      resource_type,
      assignment: cancelled ? "cancelled" : "assigned",
      task: cancelled ? "cancelled" : "pending_acceptance",
      reservation: cancelled ? "released" : "held",
      // V0087 starts at 1. This pending offer never enters occupied.
      version: cancelled ? 2 : 1,
    })),
  );
  return rows;
}

export async function prepareAssignedRebook(h: Journey, taxi: OriginalTaxi) {
  const { session, originalOrderId: booking_ref } = taxi.keys;
  const { sid } = session;
  const assignmentId = await assignTaxi(h, booking_ref);
  type Answer = Awaited<
    ReturnType<ReturnType<typeof createRebookLeg>["listen"]>
  >;
  async function context(answer?: Answer) {
    const ctx = await taxi.context();
    expect(ctx.authorizedOrderIds).toContain(booking_ref);
    Object.assign(ctx.trustedContext, {
      resourceScopeId: ctx.claims.resourceScopeId,
      routeProfileVersion: ctx.claims.routeProfileVersion,
      controlOwner: "ai",
      providerResponseId: randomUUID(),
      providerCallId: randomUUID(),
      ...answer,
    });
    return ctx;
  }
  // Assignment changes the sealed original conditions. Get a fresh handle.
  const lookup = await h.ports.executeToolCall(
    { name: "get_booking", args: { booking_ref } },
    await context(),
  );
  expect(lookup).toMatchObject({
    outcome: "ok",
    data: { booking_ref, status: "assigned", order_version: 1 },
  });
  const task_ref = ref(lookup.data.replacement_task_ref);
  const target = { booking_ref, task_ref };
  const changes = {
    timing: {
      mode: "scheduled" as const,
      pickup_at: new Date(Date.now() + 7200000).toISOString(),
      time_zone: "Asia/Taipei" as const,
    },
    luggage_count: 3,
  };
  const change = await h.ports.executeToolCall(
    { name: "prepare_booking_change", args: { ...target, changes } },
    await context(),
  );
  expect(change).toMatchObject({
    outcome: "ok",
    data: { ...target, requires_rebooking: true, order_version: 1 },
  });
  const preview = await h.ports.executeToolCall(
    {
      name: "prepare_booking",
      args: {
        task_ref,
        ...taxi.stops,
        ...changes,
        passenger_count: 1,
        product_preference: "taxi_reservation",
      },
    },
    await context(),
  );
  expect(preview).toMatchObject({
    outcome: "ok",
    data: {
      ...target,
      effect: "create_booking",
      service_product_code: "taxi_reservation",
    },
  });
  const removal = await h.ports.executeToolCall(
    { name: "prepare_booking_cancellation", args: target },
    await context(),
  );
  expect(removal).toMatchObject({
    outcome: "ok",
    data: {
      ...target,
      effect: "cancel_booking",
      replacement_proposal_ref: preview.data.proposal_ref,
    },
  });
  async function proposal(result: VoiceToolExecutionResult) {
    const p = await h.repository.findProposalByRef(
      ref(result.data.proposal_ref),
    );
    ok(p);
    expect(p.operationRef).toBe(result.data.operation_ref);
    return p;
  }
  const create = await proposal(preview);
  const cancel = await proposal(removal);
  const keys = {
    ...taxi.keys,
    taskRef: task_ref,
    originalVersion: 1,
    attemptRef: ref(
      (create.payload.rebook as Record<string, unknown>).attemptRef,
    ),
    cancellation: {
      intentId: cancel.intentId,
      operationRef: cancel.operationRef,
    },
    replacement: {
      intentId: create.intentId,
      operationRef: create.operationRef,
    },
  };
  const plan = captureRebookEvidencePlan(
    keys,
    create,
    await h.sessionRepository.findAssertedCallerPhone(sid),
    "assigned-reservation",
  );
  const before = await readRebookOperations(h.read(), keys);
  expect(before.orders).toMatchObject([
    {
      order_id: booking_ref,
      status: "assigned",
      record_status: "assigned",
      aggregate_version: 1,
      service_product_code: "taxi_realtime",
    },
  ]);
  expect(before.receipts).toMatchObject([
    {
      intent_id: keys.original.intentId,
      order_id: booking_ref,
      status: "succeeded",
    },
  ]);
  expect(before.intents).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        operation_ref: cancel.operationRef,
        status: "collecting",
      }),
      expect.objectContaining({
        operation_ref: create.operationRef,
        status: "drafting",
      }),
    ]),
  );
  const held = await dispatchSnapshot(h, assignmentId, false);
  const leg = createRebookLeg(
    sid,
    async () => (await context()).trustedContext,
    (confirmationId, meta) =>
      h.confirmation.markProposalReadbackCompleted({
        voiceSessionId: sid,
        confirmationId,
        ...meta,
      }),
  );
  async function present(
    role: "cancellation" | "replacement",
    result: VoiceToolExecutionResult,
    previous?: Answer,
  ) {
    const proposal_ref = ref(result.data.proposal_ref);
    const ctx = await context();
    if (previous)
      ctx.trustedContext.sourceUtteranceRefs = previous.sourceUtteranceRefs;
    const shown = await h.ports.executeToolCall(
      { name: "present_confirmation", args: { proposal_ref } },
      ctx,
    );
    const p = await proposal(result);
    expect(shown).toMatchObject({
      outcome: "ok",
      data: { proposal_ref, authoritative_readback: p.authoritativeReadback },
    });
    expect(p.authoritativeReadback).toContain("行李 3 件");
    expect(p.authoritativeReadback).toContain(
      role === "cancellation" ? "解除原派車" : "另行確認是否建立新訂單",
    );
    const proof = await leg.listen(shown);
    const capture = captureRebookConfirmation(
      keys,
      role,
      {
        proposal: p,
        confirmationId: ref(shown.data.confirmation_id),
        readbackPlaybackId: ref(shown.data.readback_playback_id),
      },
      proof.confirmationUtterance,
    );
    return { capture, proof };
  }
  try {
    const first = await present("cancellation", removal);
    // Playback arms the ticket. No answer has reached the domain yet.
    const beforeAnswer = await readRebookOperations(h.read(), keys);
    // Only intents has multiple rows. jsonb_agg does not order them.
    expect(beforeAnswer.intents).toHaveLength(before.intents.length);
    expect(beforeAnswer).toEqual({
      ...before,
      intents: expect.arrayContaining(before.intents),
    });
    expect(await dispatchSnapshot(h, assignmentId, false)).toEqual(held);
    const cancelled = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: cancel.proposalRef, decision: "confirm" },
      },
      await context(first.proof),
    );
    expect(cancelled).toMatchObject({
      outcome: "ok",
      data: {
        effect: "cancel_booking",
        booking_ref,
        status: "cancelled",
        receipt_status: "succeeded",
        operation_ref: cancel.operationRef,
        replacement_operation_ref: create.operationRef,
        replacement_status: "awaiting_separate_confirmation",
      },
    });
    const released = await dispatchSnapshot(h, assignmentId, true);
    expect(released).toMatchObject(
      held.map(({ reservation_id, resource_id }) => ({
        reservation_id,
        resource_id,
      })),
    );
    const second = await present("replacement", preview, first.proof);
    // Even on the correct session and current lease, the first answer must
    // not consume the armed replacement or initiate follow-up.
    const reusedAnswer = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: create.proposalRef, decision: "confirm" },
      },
      await context(first.proof),
    );
    expect(reusedAnswer).toMatchObject({
      outcome: "rejected",
      error_code: "CAPABILITY_UNAVAILABLE",
    });
    return {
      keys,
      plan,
      assignmentId,
      context,
      answer: () => context(second.proof),
      pair: { cancellation: first.capture, replacement: second.capture },
      trace: {
        change,
        preview,
        removal,
        before,
        beforeAnswer,
        held,
        cancelled,
        released,
        reusedAnswer,
      },
    };
  } finally {
    leg.close();
  }
}
