import { createHash, randomUUID, randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { VoiceCapabilityService } from "../../../../apps/api/src/common/auth";
import { VoiceBookingRepository } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceLineScopeService } from "../../../../apps/api/src/modules/voice-booking/voice-line-scope.service";
import { VoicePbxAdmissionService } from "../../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";
import { VoiceHandoffQueueRepository } from "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { VoiceCommandRunnerService } from "../../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { VoiceHandoffService } from "../../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceSessionRepository } from "../../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../../apps/api/src/modules/voice-booking/voice-session.service";
import { VoiceToolGatewayService } from "../../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import {
  effects,
  readSettlement,
  readSlot,
} from "../provider/full-booking/database";
import { verifyBooking } from "./booking-probe";
import {
  withVoiceAudioDatabase,
  type VoiceAudioDatabaseRun,
} from "./postgres-run";
import { seedVoiceAudioRun } from "./run-fixture";
// @ts-expect-error -- untyped ESM harness module
import * as batchChecks from "./concurrent-calls.mjs";
const { readConcurrentCall, reconcileLocalBatch } = batchChecks;
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
async function admit(run: VoiceAudioDatabaseRun) {
  const db = run.database;
  const fixture = await seedVoiceAudioRun(run);
  const snapshot = () =>
    db.withTransaction(async (tx) => {
      await tx.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
      );
      return readConcurrentCall(tx, effects);
    });
  await expect(snapshot()).rejects.toThrow("not_single_linked_session");
  vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_ID", fixture.routeProfileId);
  vi.stubEnv(
    "VOICE_PBX_ROUTE_PROFILE_VERSION",
    String(fixture.routeProfileVersion),
  );
  vi.stubEnv(
    "JWT_KEY_RING_JSON",
    JSON.stringify([
      {
        kid: "local-concurrency",
        status: "active",
        algorithm: "HS256",
        privateKey: randomBytes(32).toString("hex"),
      },
    ]),
  );
  const voice = new VoiceBookingRepository(db);
  const providerCallId = "concurrent-test-" + randomUUID();
  const admission = await new VoicePbxAdmissionService(
    new VoiceLineScopeService(voice),
    voice,
    new VoiceCapabilityService(),
  ).admitCall(
    {
      authMode: "bootstrap_headers",
      actorType: "system",
      realm: "system",
      actorId: fixture.providerAccountId,
      principalId: fixture.providerAccountId,
      tenantId: null,
      roleFamilies: [],
      roles: [],
      scopes: ["voice:capability:issue"],
      requestId: null,
    },
    {
      providerAccountId: fixture.providerAccountId,
      dnis: fixture.dnis,
      providerCallId,
    },
  );

  return { db, fixture, admission, snapshot, providerCallId };
}

it.skipIf(process.env.VOICE_AUDIO_HOSTED_PG !== "1")(
  "joins a single committed booking in a read-only snapshot and rejects a cross-call recording even with the same totals",
  async () => {
    await withVoiceAudioDatabase(process.env, async (run) => {
      const { db, fixture, admission, snapshot, providerCallId } =
        await admit(run);
      await verifyBooking(run, fixture, admission);
      const { rows } = await db.query<{
        call_id: string;
        order_id: string;
        dispatch_job_id: string;
      }>(
        "SELECT o.call_id, o.order_id, j.dispatch_job_id FROM ops.phase1_owned_orders o JOIN ops.phase1_dispatch_jobs j ON j.order_id=o.order_id",
      );
      expect(rows).toHaveLength(1);
      const identity = rows[0]!;
      const expected = await effects(run);
      expect(Object.values(expected)).toEqual(Array(7).fill(1));
      const actual = await snapshot();
      expect(actual).toMatchObject({
        effects: expected,
        providerCallIdSha256: hash(providerCallId),
        callIdSha256: hash(identity.call_id),
        voiceSessionIdSha256: hash(admission.sessionId),
        orderIdSha256: hash(identity.order_id),
        dispatchJobIdSha256: hash(identity.dispatch_job_id),
        recordingIdSha256: hash("recording-" + identity.call_id),
        closed: true,
        callEnds: 1,
        // verifyBooking uses a pre-booking recorder job AND a separate close job.
        // It cannot be used as a successful single-recorder SIP observation.
        recordingJobs: 2,
        finalizations: 0,
      });
      // Leave all seven counts and the completed call event untouched. Vary only
      // the leg on the private run DB, including an unrelated second carrier.
      const leg = await db.query<{
        leg_id: string;
        ended: string | null;
        ended_valid: boolean;
      }>(`
       SELECT leg_id,ended_at::text AS ended, ended_at IS NOT NULL AND ended_at>=started_at AS ended_valid
       FROM voice.call_leg WHERE leg_role='inbound_carrier'`);
      expect(leg.rows).toHaveLength(1);
      const original = leg.rows[0]!;
      expect(actual.carrierEnded).toBe(original.ended_valid);
      const update = async (value: string | null) => {
        await db.query(
          "UPDATE voice.call_leg SET ended_at=started_at+$2::interval WHERE leg_id=$1",
          [original.leg_id, value],
        );
      };
      const verifyLeg = async (expectedEnd: boolean) => {
        expect(await snapshot()).toMatchObject({
          carrierEnded: expectedEnd,
          callEnds: 1,
          effects: expected,
        });
      };
      await update("1 second");
      await verifyLeg(true);
      await update(null);
      await verifyLeg(false);
      await update("-1 second");
      await verifyLeg(false);
      await update("1 second");
      await db.query(
        "UPDATE voice.call_leg SET provider_leg_id=$2 WHERE leg_id=$1",
        [original.leg_id, "different-" + randomUUID()],
      );
      await verifyLeg(false);
      await db.query(
        "UPDATE voice.call_leg SET provider_leg_id=$2 WHERE leg_id=$1",
        [original.leg_id, providerCallId],
      );
      const extra = randomUUID();
      await db.query(
        `INSERT INTO voice.call_leg(leg_id,voice_session_id,provider_account_id,provider_leg_id,leg_role,started_at,ended_at)
        SELECT $2, voice_session_id,provider_account_id,$3,leg_role,started_at,ended_at FROM voice.call_leg WHERE leg_id=$1`,
        [original.leg_id, extra, "extra-" + randomUUID()],
      );
      await verifyLeg(false);
      await db.query("DELETE FROM voice.call_leg WHERE leg_id=$1", [extra]);
      await verifyLeg(true);
      await db.query(
        "UPDATE voice.call_leg SET ended_at=$2::timestamptz WHERE leg_id=$1",
        [original.leg_id, original.ended],
      );
      const serialized = JSON.stringify(actual);
      for (const value of [
        admission.sessionId,
        providerCallId,
        ...Object.values(identity),
      ])
        expect(serialized.includes(value)).toBe(false);
      await expect(
        db.withTransaction((tx) => readConcurrentCall(tx, effects)),
      ).rejects.toThrow("read_only_snapshot_required");
      await db.query(
        "UPDATE ops.phase1_owned_orders SET record=jsonb_set(record,'{recordingId}',to_jsonb($1::text)) WHERE order_id=$2",
        ["other-" + randomUUID(), identity.order_id],
      );
      expect(await effects(run)).toEqual(expected);
      await expect(snapshot()).rejects.toThrow("unlinked_dispatch");
    });
  },
  240000,
);

// Only the non-database inputs are synthetic. These are not SIP observations,
// signed receipts, a concurrency measurement or a hosted acceptance record.
type Observation = {
  databaseNameSha256: string;
  databaseOidSha256: string;
  callIdSha256: string;
  voiceSessionIdSha256: string;
  providerCallIdSha256: string;
  orderIdSha256: string | null;
  dispatchJobIdSha256: string | null;
  recordingIdSha256: string;
  bookingDecision: "consent" | "refusal" | null;
};

type Pin = {
  sessionId: string;
  confirmationId: string;
  proposalId: string;
  intentId: string;
  proposalRef: string;
  operationRef: string;
  playbackId: string;
  playbackSequence: number;
  playbackGeneration: number;
};
const pinHashes = (pin: Pin) => ({
  confirmationIdSha256: hash(pin.confirmationId),
  proposalIdSha256: hash(pin.proposalId),
  intentIdSha256: hash(pin.intentId),
  proposalRefSha256: hash(pin.proposalRef),
  operationRefSha256: hash(pin.operationRef),
  playbackIdSha256: hash(pin.playbackId),
  playbackSequence: pin.playbackSequence,
  playbackGeneration: pin.playbackGeneration,
});
function reconcileCalls(
  calls: { db: Observation; pin: Pin; outcome: "consent" | "refusal" }[],
) {
  const candidateSha = "a".repeat(40),
    batchId = "local-postgres",
    clockId = "one-host";
  const rows = calls.map(({ db, pin, outcome }, i) => {
    const n = Number(outcome === "consent");
    const h = (kind: string) => hash(kind + i);
    const callId = "pg-" + i;
    const binding = {
      candidateSha,
      schemaVersion: 1,
      runIdSha256: h("run"),
      databaseNameSha256: db.databaseNameSha256,
      databaseOidSha256: db.databaseOidSha256,
      callBindingSha256: hash(callId),
      allowlistSha256: h("list"),
      savedAtDbEpochUs: "123456789000",
      anomalies: {
        missingOrderScope: 0,
        conflictingOrderFields: 0,
        duplicateOrderIds: 0,
        orphanJobs: 0,
        conflictingJobFields: 0,
        duplicateJobIds: 0,
        orphanAssignments: 0,
        missingAssignmentScope: 0,
        missingAssignmentDriver: 0,
        missingAssignmentVehicle: 0,
        conflictingAssignmentFields: 0,
        duplicateAssignmentIds: 0,
        duplicateAssignmentTaskLinks: 0,
        orphanTasks: 0,
        missingTaskScope: 0,
        missingTaskDriver: 0,
        missingTaskVehicle: 0,
        conflictingTaskFields: 0,
        duplicateTaskIds: 0,
        duplicateTaskAssignmentLinks: 0,
        inactiveScopes: 0,
        duplicateScopeIds: 0,
        conflictingDriverRows: 0,
        duplicateDriverIds: 0,
        conflictingVehicleRows: 0,
        duplicateVehicleIds: 0,
        unlinkedOrderRows: 0,
        unlinkedJobRows: 0,
        unlinkedAssignmentRows: 0,
        unlinkedTaskRows: 0,
      },
    };
    const seed = {
      scopeIdSha256: h("scope"),
      driverIdSha256: h("driver"),
      vehicleIdSha256: h("vehicle"),
    };
    const ids = {
      callIdSha256: db.callIdSha256,
      voiceSessionIdSha256: db.voiceSessionIdSha256,
      providerCallIdSha256: db.providerCallIdSha256,
      orderIdSha256: db.orderIdSha256,
      dispatchJobIdSha256: db.dispatchJobIdSha256,
    };
    const control = (name: string, k: number) => {
      const x: Record<string, number> = {
        orders: k,
        jobs: k,
        assignments: k,
        tasks: k,
      };
      for (const kind of ["Scope", "Driver", "Vehicle"]) {
        const other = Number(name === "swap" + kind || name === "swapAll");
        x["outside" + kind] = (kind === "Scope" ? 4 : 2) * other * k;
        x["other" + kind + "s"] = other;
      }
      return x;
    };
    const counts = (sessions: number, k: number) => ({
      ...control("own", k),
      sessions,
      crmCallSessions: sessions,
      totalScopes: 1,
      totalDrivers: 1,
      totalVehicles: 1,
    });

    return {
      plan: { ...seed, ...binding, outcome },
      input: {
        batchId,
        clockId,
        db,
        pre: { ...binding, ...seed, phase: "precall", counts: counts(0, 0) },
        post: {
          ...binding,
          ...ids,
          phase: "postcall",
          counts: counts(1, n),
          passed: true,
          sessionMatched: true,
          callEnded: true,
          controlsVerified: true,
          reasons: [],
          expectedOutcome: outcome,
          dispatchAcceptanceEligible: Boolean(n),
          verdict: n
            ? "verified_dispatch_isolated"
            : "verified_refusal_no_dispatch",
          savedBeforeSession: true,
          sessionCreatedAtEpochUs: "123456789001",
          controls: Object.fromEntries(
            ["own", "swapScope", "swapDriver", "swapVehicle", "swapAll"].map(
              (key) => [key, control(key, n)],
            ),
          ),
        },
        caller: [
          { type: "calling", at_us: 90 + i, call_id: callId },
          { type: "answered", status: 200, at_us: 100 + i * 10 },
          { type: "ended", status: 200, at_us: 150 + i * 10 },
        ],
        observed: {
          ...pinHashes(pin),
          ...ids,
          callBindingSha256: binding.callBindingSha256,
          decision: outcome,
          recordingIdSha256: db.recordingIdSha256,
          recordingVerified: true,
        },
        cleanup: {
          channels: 0,
          calls: 0,
          bridges: 0,
          listeners: 0,
          testDatabases: 0,
        },
      },
    };
  });
  return reconcileLocalBatch(
    {
      candidateSha,
      batchId,
      clockId,
      multiplier: calls.length === 3 ? 1.5 : 1,
      calls: rows.map((r) => r.plan),
    },
    rows.map((r) => r.input),
  );
}
function reconcilePair(
  consent: Observation,
  refusal: Observation,
  pins: [Pin, Pin],
) {
  return reconcileCalls([
    { db: consent, pin: pins[0], outcome: "consent" },
    { db: refusal, pin: pins[1], outcome: "refusal" },
  ]);
}

async function ordinaryHangup(run: VoiceAudioDatabaseRun, consent: boolean) {
  const { db, fixture, admission, providerCallId } = await admit(run);
  let pin: Pin | undefined;
  const pinnedSnapshot = (probe = pin) =>
    db.withTransaction(async (tx) => {
      await tx.query(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
      );
      return readConcurrentCall(tx, effects, probe);
    });
  const sessions = new VoiceSessionRepository(db);
  const service = new VoiceSessionService(sessions);
  const session = await service.getSession(admission.sessionId);
  const legId = admission.carrierLegId;
  if (!legId) throw new Error("Missing carrier");
  const boundary = new Error("At decision boundary");
  // The D1 probe normally enqueues a synthetic prerequisite under the call ID,
  // then closes explicitly and creates a second recording job. Pass the one
  // prerequisite through the real runner under the session's canonical key.
  const enqueue = VoiceCommandRunnerService.prototype.enqueueWorkItem;
  const execute = VoiceToolGatewayService.prototype.executeToolCall;
  const prerequisites: VoiceCommandRunnerService[] = [];
  try {
    vi.spyOn(
      VoiceCommandRunnerService.prototype,
      "enqueueWorkItem",
    ).mockImplementation(function (this: VoiceCommandRunnerService, tx, item) {
      if (item.workType === "finalize_recording") {
        expect(item.voiceSessionId).toBe(admission.sessionId);
        expect(item.dedupeKey).toBe("finalize_recording:ai:" + session.callId);
        prerequisites.push(this);
        return enqueue.call(this, tx, {
          ...item,
          dedupeKey: "finalize_recording:ai:" + admission.sessionId,
        });
      }
      return enqueue.call(this, tx, item);
    });
    {
      // Stop at the committed decision before verifyBooking's readback checks
      // its own call-ID key and runs the separate explicit session closure.
      // Change only the caller's armed decision. All gateway checks, writes and
      // readback run against the real database, including the unarmed response.
      vi.spyOn(
        VoiceToolGatewayService.prototype,
        "executeToolCall",
      ).mockImplementation(async function (this: VoiceToolGatewayService, raw) {
        const input = raw as {
          toolCall: { name: string; args: Record<string, unknown> };
          trustedContext: { confirmationUtterance?: unknown };
        };
        if (
          input.toolCall.name !== "respond_to_confirmation" ||
          !input.trustedContext.confirmationUtterance
        )
          return execute.call(this, raw);
        // Pin the presented slot before the passenger decision is committed.
        const slot = await readSlot(run, fixture, providerCallId);
        expect(slot?.state).toBe("awaiting_answer");
        expect(slot?.active_confirmation_id).toBe(slot?.confirmation_id);
        pin = {
          sessionId: slot!.voice_session_id,
          confirmationId: slot!.confirmation_id!,
          proposalId: slot!.proposal_id!,
          intentId: slot!.intent_id!,
          proposalRef: slot!.proposal_ref!,
          operationRef: slot!.operation_ref!,
          playbackId: slot!.readback_playback_id!,
          playbackSequence: Number(slot!.armed_after_playback_seq),
          playbackGeneration: slot!.playback_generation!,
        };
        const reply = await execute.call(
          this,
          consent
            ? raw
            : {
                ...input,
                toolCall: {
                  ...input.toolCall,
                  args: { ...input.toolCall.args, decision: "reject" },
                },
              },
        );
        expect(reply).toMatchObject({
          outcome: "ok",
          data: consent
            ? {
                effect: "create_booking",
                booking_ref: expect.any(String),
                receipt_status: "succeeded",
              }
            : { decision_status: "rejected" },
        });
        throw boundary;
      });
    }
    await verifyBooking(run, fixture, admission).then(
      () => {
        throw new Error("Missing armed decision");
      },
      (error) => {
        if (error !== boundary) throw error;
      },
    );
  } finally {
    vi.restoreAllMocks();
  }
  expect(prerequisites).toHaveLength(1);
  if (consent) {
    const dispatch = await prerequisites[0]!.runOnce({
      supportedTypes: ["request_dispatch"],
    });
    expect(dispatch).toMatchObject({
      success: true,
      result: {
        status: "offered",
        driverId: fixture.driverId,
        vehicleId: fixture.vehicleId,
      },
    });
  } else {
    const rejected = await db.query(
      "SELECT state,decision FROM voice.confirmation WHERE state='invalidated' AND decision='reject'",
    );
    expect(rejected.rows).toHaveLength(1);
  }
  const current = await service.getSession(admission.sessionId);
  expect(pin).toBeDefined();
  const before = await pinnedSnapshot();
  expect(before).toMatchObject({
    carrierEnded: false,
    closed: false,
    callEnds: 0,
    recordingJobs: 1,
    recordingBound: true,
    finalizations: 1,
  });
  const handoff = new VoiceHandoffService(
    sessions,
    service,
    new VoiceBookingRepository(db),
    new VoiceHandoffQueueService(new VoiceHandoffQueueRepository(db)),
  );
  const end = await handoff.closePbxHandoffCarrier({
    voiceSessionId: admission.sessionId,
    resourceScopeId: fixture.scopeId,
    routeProfileVersion: fixture.routeProfileVersion,
    leaseEpoch: current.leaseEpoch,
    carrierChannelId: current.providerCallId,
    carrierLegId: legId,
    occurredAt: new Date().toISOString(),
  });
  // An ordinary hangup ends the carrier, the session and the CRM call together
  // and adds no recording work of its own.
  expect(end.sessionClosed).toBe(true);
  const after = await pinnedSnapshot();
  expect(after).toMatchObject({
    carrierEnded: true,
    closed: true,
    callEnds: 1,
    recordingJobs: 1,
    recordingBound: true,
    finalizations: 1,
  });
  expect(Object.values(after.effects)).toEqual(Array(7).fill(Number(consent)));
  // Reopen only the dialog: the media has ended, so the pair is half closed.
  expect(current.dialogState).not.toBe("closed");
  await db.query(
    "UPDATE voice.session SET dialog_state=$2 WHERE voice_session_id=$1",
    [admission.sessionId, current.dialogState],
  );
  const partial = await pinnedSnapshot();
  expect(partial.closed).toBeNull();
  await db.query(
    "UPDATE voice.session SET dialog_state='closed' WHERE voice_session_id=$1",
    [admission.sessionId],
  );
  expect(await pinnedSnapshot()).toEqual(after);
  expect(after.bookingDecision).toBe(consent ? "consent" : "refusal");
  return {
    before,
    after,
    partial,
    db,
    snapshot: pinnedSnapshot,
    pin: pin!,
    sessionId: admission.sessionId,
  };
}

it.skipIf(process.env.VOICE_AUDIO_HOSTED_PG !== "1")(
  "reconciles actual single-recording consent and refusal snapshots after ordinary carrier end",
  async () => {
    await withVoiceAudioDatabase(process.env, async (runYes) => {
      const yes = await ordinaryHangup(runYes, true);
      await withVoiceAudioDatabase(process.env, async (runNo) => {
        const no = await ordinaryHangup(runNo, false);
        const rejection = await no.db.query<{ ref: string }>(
          "SELECT record->>'recordingEvidenceRef' AS ref FROM crm.phase1_call_sessions WHERE voice_session_id=$1",
          [no.sessionId],
        );
        expect(rejection.rows[0]?.ref).toBeTruthy();
        const ownRef = await readSettlement(runYes, yes.sessionId);
        expect(ownRef.evidenceRef).toBeTruthy();
        expect(rejection.rows[0]?.ref).not.toBe(ownRef.evidenceRef);
        const consentRow = await yes.db.query<{ order_id: string }>(
          "SELECT order_id FROM ops.phase1_owned_orders",
        );
        const orderId = consentRow.rows[0]?.order_id;
        expect(orderId).toBeTruthy();
        const base = reconcilePair(yes.after, no.after, [yes.pin, no.pin]);
        expect(base.livePasses).toBe(0);
        expect(Object.values(base.totals)).toEqual(Array(7).fill(1));
        const consumedCommand = await yes.db.query<{
          consumed_command_id: string | null;
        }>(
          "SELECT consumed_command_id::text FROM voice.confirmation WHERE confirmation_id=$1",
          [yes.pin.confirmationId],
        );
        expect(consumedCommand.rows).toHaveLength(1);
        if (consumedCommand.rows[0]!.consumed_command_id !== null) {
          await yes.db.query(
            "UPDATE voice.confirmation SET consumed_command_id=NULL WHERE confirmation_id=$1",
            [yes.pin.confirmationId],
          );
          try {
            expect(await yes.snapshot()).toEqual(yes.after);
          } finally {
            await yes.db.query(
              "UPDATE voice.confirmation SET consumed_command_id=$1 WHERE confirmation_id=$2",
              [
                consumedCommand.rows[0]!.consumed_command_id,
                yes.pin.confirmationId,
              ],
            );
          }
        }
        expect((await yes.snapshot()).bookingDecision).toBe("consent");
        // F5: real migrated rows, unchanged independent plan/answer and seven
        // counters. Every single-field corruption must fail in the same snapshot;
        // restore it before the next probe and require the original positive.
        for (const [table, field, key, bad] of [
          ["voice.intent", "target_resource_ref", "intent_id", "other-order"],
          ["voice.intent", "operation_ref", "intent_id", no.pin.operationRef],
          ["voice.intent", "action", "intent_id", "cancel_booking"],
          ["voice.intent", "effect", "intent_id", "cancel_booking"],
          ["voice.intent", "status", "intent_id", "collecting"],
          [
            "voice.confirmation",
            "snapshot_hash",
            "confirmation_id",
            hash("other-snapshot"),
          ],
          ["voice.confirmation", "confirmed_at", "confirmation_id", null],
          [
            "voice.confirmation",
            "consumed_command_id",
            "confirmation_id",
            no.pin.confirmationId,
          ],
          [
            "voice.command_receipt",
            "payload_hash",
            "intent_id",
            hash("other-receipt"),
          ],
          ["voice.command_receipt", "brand_id", "intent_id", "other-brand"],
          ["voice.command_receipt", "call_id", "intent_id", "other-call"],
          [
            "voice.work_item",
            "payload_ref",
            "voice_session_id",
            "other-command",
          ],
          [
            "voice.work_item",
            "dedupe_key",
            "voice_session_id",
            "other-command:request_dispatch",
          ],
        ] as const) {
          const where =
            table === "voice.work_item"
              ? "voice_session_id=$1 AND work_type='request_dispatch'"
              : `${key}=$1`;
          const id =
            table === "voice.confirmation"
              ? yes.pin.confirmationId
              : table === "voice.work_item"
                ? yes.sessionId
                : yes.pin.intentId;
          const original = await yes.db.query<Record<string, unknown>>(
            `SELECT ${field} FROM ${table} WHERE ${where}`,
            [id],
          );
          expect(original.rows).toHaveLength(1);
          const changed = await yes.db.query(
            `UPDATE ${table} SET ${field}=$1 WHERE ${where.replace("$1", "$2")}`,
            [bad, id],
          );
          expect(changed.rowCount).toBe(1);
          try {
            const reread = await yes.snapshot();
            expect(reread.effects).toEqual(yes.after.effects);
            expect(reread.bookingDecision).toBeNull();
            expect(() =>
              reconcilePair(reread, no.after, [yes.pin, no.pin]),
            ).toThrow("database_decision_mismatch");
          } finally {
            await yes.db.query(
              `UPDATE ${table} SET ${field}=$1 WHERE ${where.replace("$1", "$2")}`,
              [original.rows[0]![field], id],
            );
          }
          expect(await yes.snapshot()).toEqual(yes.after);
        }
        // Modify only persisted decisions; reload the complete read-only snapshot
        // each time. Neither frozen plan nor independent observations change.
        for (const [which, decision] of [
          [yes, "reject"],
          [no, null],
          [no, "confirm"],
        ] as const) {
          const state = which === yes ? "consumed" : "invalidated";
          const previous = which === yes ? "confirm" : "reject";
          const update = `UPDATE voice.confirmation SET decision=$1 WHERE voice_session_id=$2 AND state=$3 AND confirmation_purpose='create_booking'`;
          const changed = await which.db.query(update, [
            decision,
            which.sessionId,
            state,
          ]);
          expect(changed.rowCount).toBe(1);
          try {
            const reread = await which.snapshot();
            expect(reread.bookingDecision).toBeNull();
            expect(Object.values(reread.effects)).toEqual(
              Array(7).fill(Number(which === yes)),
            );
            expect(() =>
              reconcilePair(
                which === yes ? reread : yes.after,
                which === no ? reread : no.after,
                [yes.pin, no.pin],
              ),
            ).toThrow("database_decision_mismatch");
          } finally {
            await which.db.query(update, [previous, which.sessionId, state]);
          }
          expect(await which.snapshot()).toEqual(which.after);
        }
        // A different confirmation/proposal/intent cannot be substituted for
        // either outcome, even if the linked order and seven effects are intact.
        for (const which of [yes, no]) {
          for (const key of [
            "confirmationId",
            "proposalId",
            "intentId",
          ] as const) {
            const wrong = await which.snapshot({
              ...which.pin,
              [key]: randomUUID(),
            });
            expect(wrong.bookingDecision).toBeNull();
            expect(wrong.effects).toEqual(which.after.effects);
            expect(() =>
              reconcilePair(
                which === yes ? wrong : yes.after,
                which === no ? wrong : no.after,
                [yes.pin, no.pin],
              ),
            ).toThrow("database_decision_mismatch");
          }
        }
        // The seven effects remain identical when the presented confirmation
        // loses its proposal, action, effect, playback or decision. Read back
        // the formal tables after each one-row change and restore each value.
        for (const which of [yes, no]) {
          for (const [table, field, bad] of [
            ["voice.confirmation", "proposal_id", null],
            ["voice.confirmation", "action", "cancel_booking"],
            ["voice.confirmation", "readback_playback_id", randomUUID()],
            ["voice.proposal", "effect", "cancel_booking"],
            ["voice.proposal", "status", "invalidated"],
          ] as const) {
            const idField =
              table === "voice.proposal" ? "proposal_id" : "confirmation_id";
            const id =
              table === "voice.proposal"
                ? which.pin.proposalId
                : which.pin.confirmationId;
            const original = await which.db.query<Record<string, unknown>>(
              `SELECT ${field} FROM ${table} WHERE ${idField}=$1`,
              [id],
            );
            expect(original.rows).toHaveLength(1);
            await which.db.query(
              `UPDATE ${table} SET ${field}=$1 WHERE ${idField}=$2`,
              [bad, id],
            );
            try {
              const reread = await which.snapshot();
              expect(reread.bookingDecision).toBeNull();
              expect(reread.effects).toEqual(which.after.effects);
              expect(() =>
                reconcilePair(
                  which === yes ? reread : yes.after,
                  which === no ? reread : no.after,
                  [yes.pin, no.pin],
                ),
              ).toThrow("database_decision_mismatch");
            } finally {
              await which.db.query(
                `UPDATE ${table} SET ${field}=$1 WHERE ${idField}=$2`,
                [original.rows[0]![field], id],
              );
            }
            expect(await which.snapshot()).toEqual(which.after);
          }
        }
        // An earlier, valid rejection must not replace this call's missing
        // answer; the caller/Worker pin stays on the original confirmation.
        const old = await no.db.query<{ confirmation_id: string }>(
          `INSERT INTO voice.confirmation SELECT (jsonb_populate_record(NULL::voice.confirmation,
           to_jsonb(c)||jsonb_build_object('confirmation_id',gen_random_uuid(),
           'created_at',c.created_at-interval '1 minute',
           'readback_playback_id',gen_random_uuid()))).* FROM voice.confirmation c
           WHERE confirmation_id=$1 RETURNING confirmation_id`,
          [no.pin.confirmationId],
        );
        expect(old.rows).toHaveLength(1);
        try {
          await no.db.query(
            "UPDATE voice.confirmation SET decision=NULL WHERE confirmation_id=$1",
            [no.pin.confirmationId],
          );
          const reread = await no.snapshot();
          expect(reread.bookingDecision).toBeNull();
          expect(reread.effects).toEqual(no.after.effects);
          expect(() =>
            reconcilePair(yes.after, reread, [yes.pin, no.pin]),
          ).toThrow("database_decision_mismatch");
        } finally {
          await no.db.query(
            "UPDATE voice.confirmation SET decision='reject' WHERE confirmation_id=$1",
            [no.pin.confirmationId],
          );
          await no.db.query(
            "DELETE FROM voice.confirmation WHERE confirmation_id=$1",
            [old.rows[0]!.confirmation_id],
          );
        }
        expect(await no.snapshot()).toEqual(no.after);
        // Leaving a second answer pending cannot be mistaken for a complete
        // refusal merely because an older invalidated/reject row still exists.
        const pending = await no.db.query<{ confirmation_id: string }>(
          `INSERT INTO voice.confirmation SELECT (jsonb_populate_record(NULL::voice.confirmation,
           to_jsonb(c)||jsonb_build_object('confirmation_id',gen_random_uuid(),
           'state','awaiting_answer','decision',NULL,'readback_playback_id',gen_random_uuid()))).*
           FROM voice.confirmation c WHERE confirmation_id=$1 RETURNING confirmation_id`,
          [no.pin.confirmationId],
        );
        expect(pending.rows).toHaveLength(1);
        await no.db.query(
          "UPDATE voice.session SET active_confirmation_id=$1, confirmation_state='awaiting_answer' WHERE voice_session_id=$2",
          [pending.rows[0]!.confirmation_id, no.sessionId],
        );
        try {
          expect((await no.snapshot()).bookingDecision).toBeNull();
        } finally {
          await no.db.query(
            "UPDATE voice.session SET active_confirmation_id=NULL, confirmation_state='invalidated' WHERE voice_session_id=$1",
            [no.sessionId],
          );
          await no.db.query(
            "DELETE FROM voice.confirmation WHERE confirmation_id=$1",
            [pending.rows[0]!.confirmation_id],
          );
        }
        expect(await no.snapshot()).toEqual(no.after);
        // An unrelated call's evidence reference (or no reference) cannot
        // bind this order, even with its correct recordingId and seven effects.
        for (const ref of [rejection.rows[0]!.ref, null]) {
          const changed = await yes.db.query(
            `UPDATE ops.phase1_owned_orders SET record=CASE WHEN $1::text IS NULL
               THEN record-'recordingEvidenceRef'
               ELSE jsonb_set(record,'{recordingEvidenceRef}',to_jsonb($1::text)) END WHERE order_id=$2`,
            [ref, orderId],
          );
          expect(changed.rowCount).toBe(1);
          try {
            expect(await effects(runYes)).toEqual(yes.after.effects);
            expect(
              (await readSettlement(runYes, yes.sessionId)).report.order_bound,
            ).toBe(ref === null ? null : false);
            await expect(yes.snapshot()).rejects.toThrow("unlinked_dispatch");
          } finally {
            await yes.db.query(
              `UPDATE ops.phase1_owned_orders o SET record=jsonb_set(o.record,'{recordingEvidenceRef}',to_jsonb(c.record->>'recordingEvidenceRef'))
               FROM crm.phase1_call_sessions c WHERE o.order_id=$1 AND c.voice_session_id=$2`,
              [orderId, yes.sessionId],
            );
          }
          expect(await yes.snapshot()).toEqual(yes.after);
        }
        const report = reconcilePair(yes.after, no.after, [yes.pin, no.pin]);
        expect(report).toMatchObject({
          consent: 1,
          refusal: 1,
          target: 2,
          livePasses: 0,
        });
        expect(Object.values(report.totals)).toEqual(Array(7).fill(1));
        // Cross-call references from a second, independently committed consent
        // (rather than arbitrary strings). Both calls must return their own
        // immutable snapshot after every single-column substitution.
        await withVoiceAudioDatabase(process.env, async (runOther) => {
          const other = await ordinaryHangup(runOther, true);
          const { rows: otherOrders } = await other.db.query<{
            order_id: string;
          }>("SELECT order_id FROM ops.phase1_owned_orders");
          const { rows: otherCommands } = await other.db.query<{
            command_id: string;
            payload_hash: string;
            brand_id: string;
          }>(
            "SELECT command_id,payload_hash,brand_id FROM voice.command_receipt",
          );
          expect(otherOrders).toHaveLength(1);
          expect(otherCommands).toHaveLength(1);
          const triple = (first: Observation, third: Observation) =>
            reconcileCalls([
              { db: first, pin: yes.pin, outcome: "consent" },
              { db: no.after, pin: no.pin, outcome: "refusal" },
              { db: third, pin: other.pin, outcome: "consent" },
            ]);
          expect(triple(yes.after, other.after)).toMatchObject({
            target: 3,
            consent: 2,
            refusal: 1,
            livePasses: 0,
          });
          const wrongOrder = otherOrders[0]!.order_id;
          const wrongCommand = otherCommands[0]!.command_id;
          const substitutions = [
            [
              "voice.intent",
              "intent_id",
              yes.pin.intentId,
              "target_resource_ref",
              wrongOrder,
            ],
            [
              "voice.intent",
              "intent_id",
              yes.pin.intentId,
              "operation_ref",
              other.pin.operationRef,
            ],
            [
              "voice.confirmation",
              "confirmation_id",
              yes.pin.confirmationId,
              "snapshot_hash",
              (
                await other.db.query<{ snapshot_hash: string }>(
                  "SELECT snapshot_hash FROM voice.confirmation WHERE confirmation_id=$1",
                  [other.pin.confirmationId],
                )
              ).rows[0]!.snapshot_hash,
            ],
            [
              "voice.command_receipt",
              "intent_id",
              yes.pin.intentId,
              "payload_hash",
              otherCommands[0]!.payload_hash,
            ],
            [
              "voice.command_receipt",
              "intent_id",
              yes.pin.intentId,
              "brand_id",
              otherCommands[0]!.brand_id,
            ],
            [
              "voice.work_item",
              "command_id",
              (
                await yes.db.query<{ command_id: string }>(
                  "SELECT command_id FROM voice.command_receipt",
                )
              ).rows[0]!.command_id,
              "payload_ref",
              wrongCommand,
            ],
            [
              "voice.work_item",
              "command_id",
              (
                await yes.db.query<{ command_id: string }>(
                  "SELECT command_id FROM voice.command_receipt",
                )
              ).rows[0]!.command_id,
              "dedupe_key",
              `${wrongCommand}:request_dispatch`,
            ],
          ] as const;
          for (const [table, key, id, column, wrong] of substitutions) {
            const selector =
              table === "voice.work_item"
                ? ` AND work_type='request_dispatch'`
                : "";
            const original = await yes.db.query<Record<string, unknown>>(
              `SELECT ${column} FROM ${table} WHERE ${key}=$1${selector}`,
              [id],
            );
            expect(original.rows).toHaveLength(1);
            await yes.db.query(
              `UPDATE ${table} SET ${column}=$1 WHERE ${key}=$2${selector}`,
              [wrong, id],
            );
            try {
              const reread = await yes.snapshot();
              expect(reread.bookingDecision).toBeNull();
              expect(reread.effects).toEqual(yes.after.effects);
              expect(await other.snapshot()).toEqual(other.after);
              expect(() =>
                reconcilePair(reread, no.after, [yes.pin, no.pin]),
              ).toThrow("database_decision_mismatch");
              expect(() => triple(reread, other.after)).toThrow(
                "database_decision_mismatch",
              );
            } finally {
              await yes.db.query(
                `UPDATE ${table} SET ${column}=$1 WHERE ${key}=$2${selector}`,
                [original.rows[0]![column], id],
              );
            }
            expect(await yes.snapshot()).toEqual(yes.after);
          }
          // The actual F5 swap: two independently committed consent intents
          // point at each other's order, but their bound orders and counters
          // stay unchanged. Swapping only DB readbacks must reject the triple.
          await yes.db.query(
            "UPDATE voice.intent SET target_resource_ref=$1 WHERE intent_id=$2",
            [wrongOrder, yes.pin.intentId],
          );
          await other.db.query(
            "UPDATE voice.intent SET target_resource_ref=$1 WHERE intent_id=$2",
            [orderId, other.pin.intentId],
          );
          try {
            const first = await yes.snapshot();
            const third = await other.snapshot();
            expect(first.bookingDecision).toBeNull();
            expect(third.bookingDecision).toBeNull();
            expect(first.effects).toEqual(yes.after.effects);
            expect(third.effects).toEqual(other.after.effects);
            expect(() => triple(first, third)).toThrow(
              "database_decision_mismatch",
            );
          } finally {
            await yes.db.query(
              "UPDATE voice.intent SET target_resource_ref=$1 WHERE intent_id=$2",
              [orderId, yes.pin.intentId],
            );
            await other.db.query(
              "UPDATE voice.intent SET target_resource_ref=$1 WHERE intent_id=$2",
              [wrongOrder, other.pin.intentId],
            );
          }
          expect(await yes.snapshot()).toEqual(yes.after);
          expect(await other.snapshot()).toEqual(other.after);
          expect(triple(yes.after, other.after).livePasses).toBe(0);
        });
        expect(() =>
          reconcilePair(yes.before, no.after, [yes.pin, no.pin]),
        ).toThrow("inbound_carrier_not_ended");
        expect(() =>
          reconcilePair(yes.after, no.before, [yes.pin, no.pin]),
        ).toThrow("inbound_carrier_not_ended");
        expect(() =>
          reconcilePair(yes.partial, no.after, [yes.pin, no.pin]),
        ).toThrow("recording_mismatch");
        expect(() =>
          reconcilePair(yes.after, no.partial, [yes.pin, no.pin]),
        ).toThrow("recording_mismatch");
      });
    });
  },
  480000,
);
