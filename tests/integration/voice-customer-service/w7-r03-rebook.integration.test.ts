import { ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { captureR03CallerEvidence } from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { createJourneyHarness } from "./w7-journey-geo/postgres-harness";
import { registerAssignedRebookTests } from "./w7-rebook/hosted-rebook";
import { observePreflightRejection } from "./w7-rebook/preflight-rejection";

type Journey = ReturnType<typeof createJourneyHarness>;
type Context = Parameters<Journey["ports"]["executeToolCall"]>[1];

function requiredRef(value: unknown) {
  ok(typeof value === "string" && value.trim(), "missing tool reference");
  return value;
}

// Use synthetic admission, selected stops and caller audio. The domain creates
// the receipt and the authorized lookup supplies the replacement task.
async function createOriginalTaxi(h: Journey) {
  const session = await h.seedSession();
  const { sid, scopeId } = session;
  const authorization = new VoiceBookingAuthorizationService(
    h.repository,
    h.orders,
  );
  async function context(): Promise<Context> {
    const current = await h.repository.findSessionById(sid);
    ok(current);
    const ctx: Context = h.makeCtx(session, randomUUID());
    expect(current.leaseEpoch).toBe(ctx.claims.leaseEpoch);
    ctx.trustedContext.sessionVersion = current.sessionVersion;
    ctx.trustedContext.inputEpoch = current.inputEpoch;
    ctx.authorizedOrderIds = await authorization.listAuthorizedOrderIds(
      sid,
      scopeId,
    );
    return ctx;
  }

  const taskRef = randomUUID();
  async function stop(field: "pickup" | "dropoff", lat: number, lng: number) {
    const place = h.place(`Synthetic ${field}`, lat, lng);
    const saved = await h.repository.upsertLocationTask({
      voiceSessionId: sid,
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
  const stops = {
    pickup_location_ref: await stop("pickup", 25.055, 121.525),
    dropoff_location_ref: await stop("dropoff", 25.0375, 121.5637),
  };
  const prepared = await h.ports.executeToolCall(
    {
      name: "prepare_booking",
      args: {
        task_ref: taskRef,
        ...stops,
        timing: { mode: "on_demand" },
        passenger_count: 1,
        product_preference: "ordinary_taxi",
      },
    },
    await context(),
  );
  expect(prepared.outcome, prepared.error_message).toBe("ok");
  const proposalRef = requiredRef(prepared.data.proposal_ref);
  const original = await h.repository.findProposalByRef(proposalRef);
  ok(original);
  const presented = await h.ports.executeToolCall(
    { name: "present_confirmation", args: { proposal_ref: proposalRef } },
    await context(),
  );
  expect(presented.outcome, presented.error_message).toBe("ok");
  const confirmationId = requiredRef(presented.data.confirmation_id);
  const answer = await captureR03CallerEvidence(
    sid,
    confirmationId,
    (playback) =>
      h.confirmation.markProposalReadbackCompleted({
        voiceSessionId: sid,
        confirmationId,
        ...playback,
      }),
  );
  const confirm = await context();
  const created = await h.ports.executeToolCall(
    {
      name: "respond_to_confirmation",
      args: { proposal_ref: proposalRef, decision: "confirm" },
    },
    { ...confirm, trustedContext: { ...confirm.trustedContext, ...answer } },
  );
  expect(created).toMatchObject({
    outcome: "ok",
    data: { receipt_status: "succeeded", operation_ref: original.operationRef },
  });
  const originalOrderId = requiredRef(created.data.booking_ref);
  const lookup = await h.ports.executeToolCall(
    { name: "get_booking", args: { booking_ref: originalOrderId } },
    await context(),
  );
  expect(lookup).toMatchObject({
    outcome: "ok",
    data: {
      booking_ref: originalOrderId,
      status: "created",
      order_version: 1,
      service_product_code: "taxi_realtime",
      passenger_count: 1,
      required_capabilities: [],
    },
  });
  return {
    keys: {
      session,
      original: {
        intentId: original.intentId,
        operationRef: original.operationRef,
      },
      originalOrderId,
      originalProductCode: "taxi_realtime" as const,
      leaseEpoch: confirm.claims.leaseEpoch,
    },
    target: {
      booking_ref: originalOrderId,
      task_ref: requiredRef(lookup.data.replacement_task_ref),
    },
    stops,
    context,
    created,
    lookup,
  };
}

it.skipIf(
  !process.env.UV_BOOKING_TEST_DATABASE_URL ||
    process.env.GITHUB_ACTIONS !== "true",
)(
  "VA-B11: failed six-person wheelchair accessible_van preflight blocks cancellation and preserves the original taxi",
  async ({ task, onTestFinished }) => {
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
      const { keys, target, stops, context, created, lookup } =
        await createOriginalTaxi(h);
      const changes = {
        timing: { mode: "on_demand" as const },
        passenger_count: 6,
        required_capabilities: ["wheelchair" as const],
      };
      // qualifyReplacement maps several failures to the same public refusal.
      // Observe the real qualification after booking the original taxi.
      const qualification = vi.spyOn(
        VoiceBookingDraftService.prototype,
        "qualifyResolved",
      );
      onTestFinished(() => qualification.mockRestore());
      const trace = await observePreflightRejection(
        h.read(),
        h.ports,
        keys,
        [
          { name: "prepare_booking_change", args: { ...target, changes } },
          await context(),
        ],
        [
          {
            name: "prepare_booking",
            args: {
              task_ref: target.task_ref,
              ...stops,
              ...changes,
              product_preference: "accessible_van",
            },
          },
          await context(),
        ],
        [
          { name: "prepare_booking_cancellation", args: target },
          await context(),
        ],
      );
      expect(qualification).toHaveBeenCalledTimes(1);
      expect(qualification.mock.calls[0]?.[1]).toMatchObject({
        productPreference: "accessible_van",
        requirements: {
          passengerCount: 6,
          requiredCapabilities: ["wheelchair"],
        },
      });
      const [result] = qualification.mock.settledResults;
      ok(
        result?.type === "rejected" && result.value instanceof ApiRequestError,
      );
      const refusal = result.value.getResponse();
      expect(refusal).toMatchObject({
        error: {
          code: "VOICE_PRODUCT_HANDOFF_REQUIRED",
          message: expect.stringContaining("accessible_van"),
        },
      });

      // The observer compares committed evidence. Also rule out a stray
      // prepared proposal or an armed answer outside its consumed rows.
      const {
        rows: [counts],
      } = await h.read().query(
        `SELECT (SELECT count(*)::int FROM voice.proposal WHERE voice_session_id = $1) AS proposals,
                (SELECT count(*)::int FROM voice.confirmation WHERE voice_session_id = $1) AS confirmations`,
        [keys.session.sid],
      );
      expect(counts).toEqual({ proposals: 1, confirmations: 1 });
      expect(trace.before.intents).toHaveLength(1);
      expect(trace.before.receipts).toHaveLength(1);

      const dir = ".artifacts/voice-r03-postgres";
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        `${dir}/w7-rebook-readbacks.json`,
        JSON.stringify(
          {
            taskId: "VOICE-W7-REBOOK-PG-20261212-DEV-11",
            test: task.name,
            sourceSha: execFileSync("git", ["rev-parse", "HEAD"], {
              encoding: "utf8",
            }).trim(),
            workflowSha: process.env.GITHUB_SHA,
            runId: process.env.GITHUB_RUN_ID,
            database,
            keys,
            created,
            lookup,
            refusal,
            trace,
            counts,
          },
          null,
          2,
        ),
      );
    } finally {
      await h.close();
    }
  },
  60_000,
);

registerAssignedRebookTests(createOriginalTaxi);
