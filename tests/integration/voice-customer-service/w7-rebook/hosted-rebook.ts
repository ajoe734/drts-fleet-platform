import { ok } from "node:assert/strict";
import { w7PostgresTarget, w7Version } from "../w7-local-postgres";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import { VehicleEligibilityRepository } from "../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.repository";
import { VoiceBookingRepository } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceDomainToolPorts } from "../../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import * as transactions from "../../../../apps/api/src/modules/voice-booking/rebooking/followup-transaction";
import { createJourneyHarness } from "../w7-journey-geo/postgres-harness";
import {
  dispatchSnapshot,
  prepareAssignedRebook,
  ref,
  type OriginalTaxi,
} from "./assigned-taxi";
import { readRebookConfirmations } from "./confirmation-readback";
import { readRebookFollowupSnapshot } from "./followup-readback";
import { assertRebookOperationProjections } from "./operation-projection";
import {
  assertRebookEvidenceSequence,
  captureRebookCommand,
  readRebookReplacement,
  type RebookEvidenceObservation,
} from "./rebook-evidence-sequence";
import {
  assertReplacementFaultSequence,
  observeReplacementFault,
} from "./replacement-fault-observation";

type Journey = ReturnType<typeof createJourneyHarness>;
type Scenario = "immediate-success" | "receipt-rollback" | "capacity-lost";
type Expected = RebookEvidenceObservation["expected"];

// Observe the actual independent transaction results. Calling sync again
// here could create the very event whose absence the test must detect.
export function observeTracking() {
  const sync = vi.spyOn(transactions, "syncRebookFollowupAfterCreation");
  const read = vi.spyOn(transactions, "readRebookFollowupOnReconnect");
  return {
    take(entry: "sync" | "read", executionRef: string) {
      const used = entry === "sync" ? sync : read;
      expect(entry === "sync" ? read : sync).not.toHaveBeenCalled();
      expect(used).toHaveBeenCalledTimes(1);
      expect(used.mock.calls[0]?.[1].executionRef).toBe(executionRef);
      const result = used.mock.settledResults[0];
      ok(result?.type === "fulfilled", "tracking did not settle");
      used.mockClear();
      return result.value;
    },
    restore() {
      sync.mockRestore();
      read.mockRestore();
    },
  };
}

async function exercise(h: Journey, taxi: OriginalTaxi, scenario: Scenario) {
  const { keys, plan, pair, assignmentId, context, answer, trace } =
    await prepareAssignedRebook(h, taxi);
  const cancel = keys.cancellation.operationRef;
  const create = keys.replacement.operationRef;
  const receipt = (op: string) =>
    h.repository.findOperationReceiptByExecutionRef(keys.session.sid, op);
  async function snapshot(expected: Expected) {
    const { rows: cancellations } = await h.read().query(
      `SELECT event_ref, operation_ref, event_type, public_projection
         FROM voice.application_event
        WHERE voice_session_id=$1 AND event_type IN ('cancel_booking_completed','cancel_booking_failed')`,
      [keys.session.sid],
    );
    expect(cancellations).toEqual([
      {
        event_ref: expect.any(String),
        operation_ref: cancel,
        event_type: "cancel_booking_completed",
        public_projection: trace.cancelled.data,
      },
    ]);
    const state = {
      cancellations,
      expected,
      ...(await readRebookFollowupSnapshot(h.read(), keys)),
      cancellation: await receipt(cancel),
      replacement: await receipt(create),
    };
    assertRebookOperationProjections(keys, state);
    expect(await dispatchSnapshot(h, assignmentId, true)).toEqual(
      trace.released,
    );
    return state;
  }
  const afterCancel = await snapshot({ state: "drafting" });
  expect(afterCancel.followups).toEqual([]);
  const steps: (RebookEvidenceObservation &
    Pick<typeof afterCancel, "cancellations">)[] = [];
  const queries: VoiceToolExecutionResult[] = [];
  const tracking = observeTracking();
  const command = {
    name: "respond_to_confirmation",
    args: {
      proposal_ref: pair.replacement.proposal.proposal_ref,
      decision: "confirm",
    },
  } as const;
  let followup: string | undefined;
  function verifyReply(reply: VoiceToolExecutionResult, expected: Expected) {
    const succeeded = expected.state === "succeeded";
    const status =
      scenario === "immediate-success"
        ? "not_needed"
        : succeeded
          ? "resolved"
          : "pending";
    const message =
      status === "not_needed"
        ? "原訂單已取消。新訂單已建立。無需後續追蹤。"
        : status === "resolved"
          ? "原訂單已取消。新訂單已建立。後續追蹤已完成。"
          : expected.state === "failed"
            ? "原訂單已取消。新訂單建立失敗。已登記後續追蹤。"
            : "原訂單已取消。新訂單的建立結果待確認。已登記後續追蹤。";
    expect(reply.data).toMatchObject({
      original_booking_ref: keys.originalOrderId,
      original_status: "cancelled",
      cancellation_operation_ref: cancel,
      replacement_operation_ref: create,
      replacement_status:
        expected.state === "drafting" ? "unknown" : expected.state,
      followup_status: status,
      message,
    });
    expect(reply.data.followup_ref).toBe(followup);
  }

  async function reconnect(expected: Expected) {
    // Fresh repository and tool ports without the order writer. Read each
    // action and the independent tracking receipt, taking new SQL snapshots.
    const ports = new VoiceDomainToolPorts(
      h.ports["handoffPorts"],
      undefined,
      undefined,
      {
        ...h.ports["booking"]!,
        repository: new VoiceBookingRepository(h.database),
      },
    );
    for (const operation_ref of [
      cancel,
      create,
      ...(followup ? [followup] : []),
    ]) {
      const ctx = await context();
      const { executionRef } = ctx.trustedContext;
      const reply = await ports.executeToolCall(
        { name: "get_operation_status", args: { operation_ref } },
        ctx,
      );
      const result = tracking.take("read", executionRef);
      const state = await snapshot(expected);
      const original = operation_ref === cancel;
      const isTracking = operation_ref === followup;
      expect(reply).toMatchObject({
        outcome: "ok",
        correlation_ref: executionRef,
        data: {
          task_ref: keys.taskRef,
          operation_ref,
          status: isTracking
            ? expected.state === "succeeded"
              ? "resolved"
              : "pending"
            : original
              ? "succeeded"
              : expected.state,
          resource_ref: isTracking
            ? null
            : original
              ? keys.originalOrderId
              : expected.state === "succeeded"
                ? expected.orderId
                : null,
        },
      });
      verifyReply(reply, expected);
      queries.push(reply);
      steps.push({
        entry: "read",
        executionRef,
        result,
        ...state,
        reconnectRows: await readRebookConfirmations(h.read(), pair),
      });
    }
  }

  async function submit(reject: boolean) {
    const ctx = await answer();
    const { executionRef } = ctx.trustedContext;
    captureRebookCommand(plan, ctx.trustedContext);
    const response = await h.ports.executeToolCall(command, ctx);
    const result = tracking.take("sync", executionRef);
    const expected: Expected = reject
      ? {
          state: "failed",
          source: "application_event",
          errorCode: "CAPABILITY_UNAVAILABLE",
        }
      : { state: "succeeded", orderId: ref(response.data.booking_ref) };
    const state = await snapshot(expected);
    if (reject) {
      followup = ref(state.followups[0]?.eventRef);
      expect(response.error_message).toContain("已登記後續追蹤");
    }
    verifyReply(response, expected);
    const readback = reject
      ? null
      : await readRebookReplacement(
          h.read(),
          plan,
          ctx.trustedContext,
          response,
        );
    steps.push({
      entry: "sync",
      executionRef,
      result,
      response,
      readback,
      ...state,
      confirmationRows: await readRebookConfirmations(h.read(), pair),
    });
    return expected;
  }

  try {
    let fault;
    if (scenario === "receipt-rollback") {
      fault = await observeReplacementFault(h, plan, pair, await answer());
      const { executionRef, expected } = fault.rollback;
      const result = tracking.take("sync", executionRef);
      const state = await snapshot(expected);
      expect(state.cancellation).toEqual(fault.rollback.cancellation);
      expect(state.replacement).toBeNull();
      steps.push({ ...fault.rollback, ...state, entry: "sync", result });
      followup = ref(state.followups[0]?.eventRef);
      await reconnect(expected);
    }
    const armed =
      fault?.armed ?? (await readRebookConfirmations(h.read(), pair));
    if (scenario === "capacity-lost") {
      // Remove the only qualifying revision after both presentations.
      // The real locked recheck must reject and consume this answer once.
      const matrix = new VehicleEligibilityRepository(h.database);
      await matrix.amendMatrix((rows) => {
        const van = rows.find((r) => r.licenseType === "multi_purpose_taxi");
        ok(van && van.luggageCapacity === 3);
        van.luggageCapacity = 2;
        return rows;
      });
      await reconnect(await submit(true));
    } else {
      const created = await submit(false);
      await reconnect(created);
      const replay = await submit(false);
      expect(replay).toEqual(created);
      await reconnect(replay);
    }
    if (fault) assertReplacementFaultSequence(plan, pair, armed, steps);
    else
      assertRebookEvidenceSequence(
        plan,
        pair,
        armed,
        steps,
        scenario === "immediate-success" ? scenario : undefined,
      );
    assertRebookOperationProjections(keys, [afterCancel, ...steps]);
    for (const step of steps)
      expect(step.cancellations).toEqual(afterCancel.cancellations);
    // Retain public responses and independent evidence. The full replacement
    // detail includes caller contacts and addresses and stays in memory.
    return {
      domain_workflow_trace: {
        keys,
        ...trace,
        afterCancel,
        pair,
        armed,
        failure: fault?.failure,
        queries,
        steps: steps.map((step) =>
          step.entry === "read"
            ? step
            : {
                ...step,
                readback: step.readback && {
                  executionRef: step.readback.executionRef,
                  product: step.readback.detail.service_product_code,
                  luggageCount: step.readback.detail.requirements?.luggageCount,
                  passengerCount:
                    step.readback.detail.requirements?.passengerCount,
                  timing: step.readback.detail.timing_mode,
                },
              },
        ),
      },
      per_action_receipts: [afterCancel, ...steps].map(
        ({ cancellation, replacement }) => ({ cancellation, replacement }),
      ),
      partial_success_compensation_reply:
        scenario === "immediate-success" ? null : queries[0]!.data.message,
    };
  } finally {
    tracking.restore();
  }
}

// Registered from the top-level R03 file so the no-skip glob includes all
// three cases. Each case owns a separate migrated database and evidence file.
export function registerAssignedRebookTests(
  createOriginalTaxi: (h: Journey) => Promise<OriginalTaxi>,
) {
  const postgresTarget = w7PostgresTarget();
  for (const scenario of [
    "immediate-success",
    "receipt-rollback",
    "capacity-lost",
  ] as const) {
    it.skipIf(!postgresTarget)(
      "VA-B11: assigned taxi_realtime to taxi_reservation with three bags / " +
        scenario,
      async ({ task }) => {
        const h = createJourneyHarness();
        try {
          await h.open();
          const {
            rows: [database],
          } = await h
            .read()
            .query(
              "SELECT current_setting('server_version') AS postgres_version, postgis_full_version() AS postgis_version, current_database() AS isolated_database",
            );
          expect(database.postgis_version).toContain("POSTGIS=");
          const evidence = await exercise(
            h,
            await createOriginalTaxi(h),
            scenario,
          );
          // Pull requests run on GitHub's merge checkout. Retain the PR
          // candidate separately from the commit actually tested.
          let head: string | undefined;
          if (postgresTarget?.source === "github-actions") {
            const event = JSON.parse(
              readFileSync(ref(process.env.GITHUB_EVENT_PATH), "utf8"),
            );
            head = event.pull_request?.head?.sha;
            if (process.env.GITHUB_EVENT_NAME === "pull_request")
              expect(head).toMatch(/^[a-f0-9]{40}$/);
          }
          const dir = ".artifacts/voice-r03-postgres";
          mkdirSync(dir, { recursive: true });
          writeFileSync(
            `${dir}/w7-rebook-${scenario}.json`,
            JSON.stringify(
              {
                taskId: "VOICE-W7-REBOOK-PG-20261212",
                test: task.name,
                database,
                candidate_version: {
                  pullRequestHead: head ?? null,
                  ...w7Version(postgresTarget),
                  runAttempt:
                    postgresTarget?.source === "github-actions"
                      ? process.env.GITHUB_RUN_ATTEMPT
                      : null,
                },
                ...evidence,
              },
              null,
              2,
            ),
          );
        } finally {
          await h.close();
        }
      },
      60000,
    );
  }
}
