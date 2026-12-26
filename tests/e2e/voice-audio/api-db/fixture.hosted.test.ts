import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import type {
  AutonomousDispatchOfferResult,
  VoiceAgentToolCall,
} from "@drts/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  VoiceCapabilityGuard,
  VoiceCapabilityService,
} from "../../../../apps/api/src/common/auth";
import {
  IdempotencyRepository,
  IdempotencyService,
} from "../../../../apps/api/src/common/idempotency";
import { computePayloadHash } from "../../../../apps/api/src/common/idempotency/canonical-json";
import { OpsDispatchEventsService } from "../../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../../../apps/api/src/modules/callcenter/callcenter.service";
import { VoiceHandoffQueueRepository } from "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { AcademyRepository } from "../../../../apps/api/src/modules/driver-academy/academy.repository";
import { AcademyService } from "../../../../apps/api/src/modules/driver-academy/academy.service";
import { DriverLeaveRepository } from "../../../../apps/api/src/modules/driver-leave/driver-leave.repository";
import { DriverLeaveService } from "../../../../apps/api/src/modules/driver-leave/driver-leave.service";
import { DriverProfileService } from "../../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { GeoService } from "../../../../apps/api/src/modules/geo/geo.service";
import { MockGeoProvider } from "../../../../apps/api/src/modules/geo/mock-geo.provider";
import { VoiceLocationService } from "../../../../apps/api/src/modules/geo/voice-location.service";
import { OwnedAutonomousDispatchExecutorService } from "../../../../apps/api/src/modules/owned-mobility/owned-autonomous-dispatch-executor.service";
import { OwnedMobilityRepository } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { RegulatoryRegistryRepository } from "../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.repository";
import { RegulatoryRegistryService } from "../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import { ServiceAreaRepository } from "../../../../apps/api/src/modules/service-area/service-area.repository";
import { ServiceAreaService } from "../../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductRepository } from "../../../../apps/api/src/modules/service-product/service-product.repository";
import { ServiceProductService } from "../../../../apps/api/src/modules/service-product/service-product.service";
import { EligibilityContextResolver } from "../../../../apps/api/src/modules/vehicle-eligibility/eligibility-context-resolver.service";
import { RuntimeEligibilityEvaluator } from "../../../../apps/api/src/modules/vehicle-eligibility/runtime-eligibility-evaluator.service";
import { VehicleEligibilityRepository } from "../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.repository";
import { VehicleEligibilityService } from "../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import { VoiceBookingAuthorizationService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import {
  createVoiceBookingCommandAccess,
  VoiceCommandCheckpointAuthority,
} from "../../../../apps/api/src/modules/voice-booking/voice-booking-command-access";
import { VoiceBookingCommandService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceBookingDraftService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceBookingRepository } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceCheckpointRepository } from "../../../../apps/api/src/modules/voice-booking/voice-checkpoint.repository";
import {
  VOICE_DISPATCH_WAITING_FOR_RECORDING_ERROR_PREFIX,
  VoiceCommandRunnerService,
} from "../../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { VoiceConfirmationService } from "../../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceContactService } from "../../../../apps/api/src/modules/voice-booking/voice-contact.service";
import { VoiceDomainToolPorts } from "../../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import {
  PBX_RECORDING_CONSENT,
  PBX_RECORDING_EVIDENCE_SOURCE,
  PBX_RECORDING_NOTICE,
  VoiceEvidenceService,
} from "../../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import { VoiceHandoffService } from "../../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceHandoffToolPorts } from "../../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceLineScopeService } from "../../../../apps/api/src/modules/voice-booking/voice-line-scope.service";
import {
  resolveRecordingEligibility,
  VoicePbxAdmissionService,
} from "../../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";
import { VoiceSessionRepository } from "../../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../../apps/api/src/modules/voice-booking/voice-session.service";
import { VoiceToolGatewayService } from "../../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import { captureR03CallerEvidence } from "../../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import {
  cancelFault,
  createFaultExecutionLedger,
  executeFault,
  // @ts-expect-error -- untyped harness module
} from "../faults/fault-execution.mjs";
// @ts-expect-error -- untyped harness module
import { FAULT_KINDS, scheduleFaults } from "../faults/fault-policy.mjs";
import {
  createFaultSchema,
  openFaultReceiptRecorder,
  openFaultStore,
  // @ts-expect-error -- untyped harness module
} from "../faults/fault-postgres-store.mjs";
// @ts-expect-error -- untyped harness module
import { reconcileFault } from "../faults/fault-reconciliation.mjs";
import { verifyBooking } from "./booking-probe";
import {
  withVoiceAudioDatabase,
  type VoiceAudioDatabaseRun,
} from "./postgres-run";
import {
  assertAwaitingFirstDispatch,
  bindVoiceAudioReadback,
} from "./readback";
import { seedVoiceAudioRun, type VoiceAudioFixture } from "./run-fixture";

const { Pool } = createRequire(
  new URL("../../../../apps/api/package.json", import.meta.url),
)("pg") as typeof import("pg");
const { EventEmitter2 } = createRequire(
  new URL("../../../../apps/api/package.json", import.meta.url),
)("@nestjs/event-emitter") as {
  EventEmitter2: new () => ConstructorParameters<
    typeof OpsDispatchEventsService
  >[0];
};

// Opt in only on the approved hosted sidecar. Synthetic boundary events here
// exercise the database lifecycle. They provide no SIP, live media or audio evidence.
describe.skipIf(process.env.VOICE_AUDIO_HOSTED_PG !== "1")(
  "voice audio hosted D1 prerequisites and handoff",
  () => {
    afterEach(() => vi.unstubAllEnvs());

    it("isolates repeated runs and verifies PostgreSQL booking, dispatch and handoff", async () => {
      const receipt = await withVoiceAudioDatabase(
        process.env,
        async (primary) => {
          const fixture = await seedVoiceAudioRun(primary);
          const primarySnapshot = await verifyFixture(primary, fixture);
          await verifyLookupFailureCleanup(primary);
          const faultStore = await verifyFaultStore(primary);

          const stopPeer = new Error("Synthetic failure after peer checks");
          let peerName: string | undefined;
          let handoff: Awaited<ReturnType<typeof verifyHandoff>> | undefined;
          await expect(
            withVoiceAudioDatabase(process.env, async (peer) => {
              peerName = `voice_audio_${peer.runId.replaceAll("-", "")}`;
              const foreign = await seedVoiceAudioRun(peer);
              expect(peer.schema).toEqual(primary.schema);
              expect(await hasFaultSchema(peer.connectionString)).toBe(false);
              for (const key of [
                "tenantId",
                "brandId",
                "scopeId",
                "lineBindingId",
                "dnis",
                "serviceAreaId",
                "driverId",
                "vehicleId",
              ] as const) {
                expect(foreign[key]).not.toEqual(fixture[key]);
              }
              await expect(
                new VoiceLineScopeService(
                  new VoiceBookingRepository(primary.database),
                ).resolveLineScope(foreign),
              ).rejects.toMatchObject({ code: "VOICE_LINE_NOT_BOUND" });
              expect(() => bindVoiceAudioReadback(primary, foreign)).toThrow(
                "another run",
              );
              await expect(
                seedVoiceAudioRun({ ...peer, runId: primary.runId }),
              ).rejects.toThrow("unrelated database");
              await verifyFixture(peer, foreign);
              handoff = await verifyHandoff(primary, fixture, foreign.scopeId);
              throw stopPeer;
            }),
          ).rejects.toBe(stopPeer);
          if (!peerName || !handoff)
            throw new Error("Missing isolated peer observations");

          const remaining = await primary.database.query<{ name: string }>(
            "SELECT datname AS name FROM pg_database WHERE datname = $1",
            [peerName],
          );
          expect(remaining.rows).toEqual([]);
          expect(await verifyFixture(primary, fixture)).toEqual(
            primarySnapshot,
          );
          vi.unstubAllEnvs();
          let spikeEndpointDbName: string | undefined;
          const spikeEndpointRecording = await withVoiceAudioDatabase(
            process.env,
            async (recordingRun) => {
              spikeEndpointDbName = `voice_audio_${recordingRun.runId.replaceAll("-", "")}`;
              return verifySpikeEndpointRecordingDispatch(recordingRun);
            },
          );
          const spikeRemaining = await primary.database.query<{ name: string }>(
            "SELECT datname AS name FROM pg_database WHERE datname = $1",
            [spikeEndpointDbName],
          );
          expect(spikeRemaining.rows).toEqual([]);
          return {
            schema: primary.schema,
            crossRunDenied: true,
            failedPeerRemoved: true,
            lookupFailureRemoved: true,
            survivingRunUnchanged: true,
            faultStore,
            spikeEndpointRecording: {
              ...spikeEndpointRecording,
              databaseRemoved: true,
            },
            ...handoff,
          };
        },
      );

      // Emitted only after the primary and both failure probes are removed.
      const sourceSha = execFileSync("git", ["rev-parse", "HEAD"], {
        encoding: "utf8",
        timeout: 5_000,
      }).trim();
      process.stdout.write(
        `voice-audio-d1 ${JSON.stringify({
          sourceSha,
          workflowRunId: process.env.GITHUB_RUN_ID ?? null,
          ...receipt,
          bothDatabasesRemoved: true,
        })}\n`,
      );
    }, 480_000);
  },
);

async function verifyLookupFailureCleanup(primary: VoiceAudioDatabaseRun) {
  const fault = new Error("Synthetic first OID read failure");
  const original = Pool.prototype.query;
  // Send CREATE and every cleanup query to the sidecar. Interrupt only the
  // first catalog read, before a connection to the new database is opened.
  const query = vi
    .spyOn(Pool.prototype, "query")
    .mockImplementationOnce(original)
    .mockImplementationOnce(async () => {
      throw fault;
    });
  let name: string;
  try {
    await expect(
      withVoiceAudioDatabase(process.env, async () => {
        throw new Error("Unexpected run after failed ownership check");
      }),
    ).rejects.toBe(fault);
    const lookup = query.mock.calls[1];
    expect(lookup?.[0]).toContain("FROM pg_database");
    name = String(lookup?.[1]?.[0]);
    expect(name).toMatch(/^voice_audio_[0-9a-f]{32}$/);
  } finally {
    query.mockRestore();
  }
  const remaining = await primary.database.query(
    "SELECT datname FROM pg_database WHERE datname = $1",
    [name],
  );
  expect(remaining.rows).toEqual([]);
}

async function hasFaultSchema(connectionString: string) {
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5_000 });
  try {
    const { rows } = await pool.query<{ present: boolean }>(
      "SELECT to_regnamespace('voice_audio_faults') IS NOT NULL AS present",
    );
    return rows[0]?.present;
  } finally {
    await pool.end();
  }
}

// The fault store on PostgreSQL. The faults and the observation are synthetic:
// this proves who may run a fault and what survives a new connection, not an
// injected fault or a recovered call.
async function verifyFaultStore(run: VoiceAudioDatabaseRun) {
  const controlUrl = process.env.VOICE_AUDIO_PG_CONTROL_URL!;
  await expect(
    createFaultSchema({ runId: run.runId, connectionString: controlUrl }),
  ).rejects.toThrow("fault_store_database_mismatch");
  expect(await hasFaultSchema(controlUrl)).toBe(false);
  await expect(openFaultStore(run)).rejects.toThrow(
    "fault_store_schema_missing",
  );
  await createFaultSchema(run);
  await expect(createFaultSchema(run)).rejects.toMatchObject({
    message: "fault_store_create_unconfirmed",
    code: "42P06",
  });

  const probe = new Pool({
    connectionString: run.connectionString,
    max: 2,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 20_000,
  });
  const opened: { close(): Promise<void> }[] = [];
  const open = async (options?: { timeoutMs: number }) => {
    const store = await openFaultStore(run, options);
    opened.push(store);
    return store;
  };
  const databaseMs = async () => {
    const { rows } = await probe.query<{ ms: string }>(
      "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms",
    );
    return Number(rows[0]!.ms);
  };
  // Keep both writes waiting on the server until each connection has sent one.
  // Without this the first could commit before the second is even sent.
  const contend = async <T>(start: () => Promise<T>): Promise<T> => {
    const gate = await probe.connect();
    try {
      await gate.query("BEGIN");
      await gate.query(
        "LOCK TABLE voice_audio_faults.executions IN SHARE MODE",
      );
      const writes = start();
      writes.catch(() => {});
      for (let tries = 0, waiting = 0; waiting < 2; tries++) {
        if (tries === 200) throw new Error("Fault writes did not overlap");
        await new Promise((resolve) => setTimeout(resolve, 10));
        const { rows } = await probe.query<{ waiting: number }>(
          `SELECT count(DISTINCT l.pid)::int AS waiting
             FROM pg_locks l JOIN pg_database d ON d.oid = l.database
            WHERE d.datname = current_database() AND NOT l.granted
              AND l.relation = 'voice_audio_faults.executions'::regclass`,
        );
        waiting = rows[0]!.waiting;
      }
      await gate.query("ROLLBACK");
      return await writes;
    } finally {
      gate.release(true);
    }
  };

  try {
    const [first, second] = await Promise.all([open(), open()]);
    const baseMs = first.now() - 1_000;
    const schedule = () => scheduleAllFaults(baseMs);
    const calls: string[] = [];
    const boundary = (snapshot: { kind: string }): unknown => {
      calls.push(snapshot.kind);
      return "ack";
    };
    const send = (
      store: { now: () => number },
      runIdHash: string,
      trigger: { kind: string },
      inject: unknown = boundary,
      now = store.now,
    ) =>
      executeFault(
        createFaultExecutionLedger(store),
        runIdHash,
        trigger,
        { [trigger.kind]: inject },
        now,
      ).promise;

    // Two connections race for every kind of fault. One of them runs it.
    let granted = 0;
    const counting = [first, second].map((store) => ({
      ...store,
      claim: async (claim: unknown) => {
        const won = await store.claim(claim);
        if (won) granted++;
        return won;
      },
    }));
    const settled = [];
    for (const trigger of schedule()) {
      const records = await contend(() =>
        Promise.all(counting.map((store) => send(store, "race", trigger))),
      );
      const [winner, loser] = records[0].ok ? records : records.reverse();
      expect(winner).toMatchObject({ status: "succeeded", ok: true });
      expect(loser).toMatchObject({
        key: winner.key,
        status: "unknown",
        reason: "receipt_pending",
      });
      const row = await first.read(winner.key);
      expect(row.trigger).toStrictEqual({ ...trigger });
      expect(row).not.toHaveProperty("committedAtMs");
      expect(row.completion.claimId).toBe(row.claimId);
      const nowMs = first.now();
      const { key } = winner;
      const verdict = reconcileFault(row, { key, trigger }, nowMs);
      settled.push({ key, kind: trigger.kind, row, nowMs, verdict });
    }
    expect(granted).toBe(FAULT_KINDS.length);
    expect([...calls].sort()).toEqual([...FAULT_KINDS].sort());

    // A restart keeps nothing but the database: new connection, new ledger and
    // a schedule computed again from the same plan and events.
    await Promise.all([first.close(), second.close()]);
    const restarted = await open();
    const replayed = schedule();
    for (const { key, kind, row, nowMs, verdict } of settled) {
      const trigger = replayed.find(
        (entry: { kind: string }) => entry.kind === kind,
      );
      const restored = await restarted.read(key);
      expect(restored).toStrictEqual(row);
      expect(reconcileFault(restored, { key, trigger }, nowMs)).toStrictEqual(
        verdict,
      );
      expect(await send(restarted, "race", trigger)).toMatchObject({
        key,
        status: "unknown",
        reason: "receipt_pending",
        dispatchedAtMs: row.completion.dispatchedAtMs,
      });
    }
    expect(calls).toHaveLength(FAULT_KINDS.length);
    const [trigger] = replayed;

    // A stop carries the database time of its commit.
    const beforeMs = await databaseMs();
    const stopped = cancelFault(
      createFaultExecutionLedger(restarted),
      "stop",
      trigger,
      restarted.now(),
    );
    await stopped.promise;
    const afterMs = await databaseMs();
    expect(stopped).toMatchObject({ status: "cancelled", cleanup: "clean" });
    const stop = await restarted.read(stopped.key);
    expect(stop.action).toBe("cancelled");
    expect(stop.committedAtMs).toBeGreaterThanOrEqual(
      Math.max(beforeMs, stop.atMs),
    );
    expect(stop.committedAtMs).toBeLessThanOrEqual(afterMs);
    const other = await open();
    expect(await send(other, "stop", trigger)).toMatchObject({
      status: "cancelled",
      cleanup: "clean",
      settledAtMs: stop.atMs,
    });

    // Only the matching claim can be finished, and only once.
    const claim = {
      key: "finish",
      claimId: randomUUID(),
      trigger,
      atMs: restarted.now(),
      action: "dispatch",
    };
    const completion = {
      claimId: claim.claimId,
      status: "succeeded",
      dispatchedAtMs: claim.atMs,
      settledAtMs: claim.atMs,
    };
    expect(await restarted.claim(claim)).toBe(true);
    expect(await other.claim({ ...claim, claimId: randomUUID() })).toBe(false);
    expect(
      await other.finish("finish", { ...completion, claimId: randomUUID() }),
    ).toBe(false);
    const finishes = await contend(() =>
      Promise.all(
        [restarted, other].map((store) => store.finish("finish", completion)),
      ),
    );
    expect(finishes.sort()).toEqual([false, true]);
    const finished = await other.read("finish");
    expect(
      await other.finish("finish", { ...completion, status: "failed" }),
    ).toBe(false);
    expect(await restarted.read("finish")).toStrictEqual(finished);

    // The claim commits but its reply is lost: nobody may run that fault.
    const lostReply = {
      ...restarted,
      claim: async (row: unknown) => {
        await restarted.claim(row);
        throw new Error("Synthetic lost claim reply");
      },
    };
    expect(await send(lostReply, "lost", trigger)).toMatchObject({
      status: "unknown",
      reason: "store_unconfirmed",
    });
    expect(await send(other, "lost", trigger)).toMatchObject({
      status: "unknown",
      reason: "receipt_pending",
    });
    expect(calls).toHaveLength(FAULT_KINDS.length);

    // PostgreSQL holds the completion past the timeout, after the fault ran.
    const impatient = await open({ timeoutMs: 500 });
    const blocker = await probe.connect();
    let blocked: { key: string; claimId: string } | undefined;
    try {
      const timedOut = await send(
        impatient,
        "timeout",
        trigger,
        async (
          snapshot: { kind: string },
          grant: { key: string; claimId: string },
        ) => {
          blocked = grant;
          await blocker.query("BEGIN");
          await blocker.query(
            "SELECT 1 FROM voice_audio_faults.executions WHERE execution_key = $1 FOR UPDATE",
            [grant.key],
          );
          return boundary(snapshot);
        },
      );
      expect(timedOut).toMatchObject({
        status: "unknown",
        ok: false,
        reason: "store_unconfirmed",
        error: { message: "fault_store_finish_unconfirmed" },
      });
    } finally {
      blocker.release(true);
    }
    expect(await send(other, "timeout", trigger)).toMatchObject({
      status: "unknown",
      reason: "receipt_pending",
    });
    expect((await other.read(blocked!.key)).claimId).toBe(blocked!.claimId);
    expect(calls).toHaveLength(FAULT_KINDS.length + 1);

    // Only a receipt from the separate observer completes the reconciliation.
    const loss = replayed.find(
      (entry: { kind: string }) => entry.kind === "rtp_loss",
    );
    const sentAtMs = baseMs + 20;
    const sent = await send(
      restarted,
      "receipt",
      loss,
      boundary,
      () => sentAtMs,
    );
    const { claimId } = await restarted.read(sent.key);
    const observed = observedPacketLoss(loss, baseMs);
    const receipt = {
      key: sent.key,
      claimId,
      trigger: loss,
      status: "succeeded",
      dispatchedAtMs: sentAtMs,
      settledAtMs: sentAtMs,
      booking: observed.before.booking,
      observed,
    };
    expect(Object.keys(restarted).sort()).toEqual([
      "claim",
      "close",
      "finish",
      "now",
      "read",
    ]);
    await expect(
      restarted.finish(sent.key, { ...completion, claimId, receipt }),
    ).rejects.toThrow("invalid_fault_completion");
    expect(await send(other, "receipt", loss)).toMatchObject({
      status: "unknown",
      reason: "receipt_pending",
    });
    const observer = await openFaultReceiptRecorder(run);
    opened.push(observer);
    expect(await observer.record({ ...receipt, claimId: randomUUID() })).toBe(
      false,
    );
    expect(await observer.record(receipt)).toBe(true);
    expect(await observer.record(receipt)).toBe(false);
    const verdicts = [];
    const nowMs = other.now();
    for (const store of [other, await open()]) {
      const row = await store.read(sent.key);
      expect(row.receipt).toStrictEqual(structuredClone(receipt));
      expect(row.completion.claimId).toBe(claimId);
      verdicts.push(
        reconcileFault(
          row,
          { key: sent.key, trigger: loss },
          Math.max(nowMs, row.completion.committedAtMs),
        ),
      );
      expect(await send(store, "receipt", loss)).toMatchObject({
        status: "succeeded",
        ok: true,
        cleanup: "clean",
        dispatchedAtMs: sentAtMs,
      });
    }
    expect(verdicts[0]).toMatchObject({ status: "succeeded", ok: true });
    expect(verdicts[1]).toStrictEqual(verdicts[0]);
    expect(calls).toHaveLength(FAULT_KINDS.length + 2);

    return {
      racedKinds: settled.length,
      grantedClaims: granted,
      restartUnchanged: true,
      stopTimeFromDatabase: true,
      singleFinish: true,
      lostReplyNotRepeated: true,
      timeoutNotRepeated: true,
      receiptFromObserverOnly: true,
      foreignDatabaseRefused: true,
    };
  } finally {
    await Promise.all(opened.map((handle) => handle.close()));
    await probe.end();
  }
}

/** All nine kinds, triggered 20 ms after `baseMs`, by the formal scheduler. */
function scheduleAllFaults(baseMs: number) {
  const scope = {
    callIdHash: "a".repeat(64),
    sessionIdHash: "b".repeat(64),
    generation: 3,
    connectionIdHash: "c".repeat(64),
    turnId: "turn",
    playbackIdHash: "3".repeat(64),
    providerTurnIdHash: "d".repeat(64),
    apiTurnIdHash: "e".repeat(64),
    itemIdHash: "1".repeat(64),
    toolCallIdHash: "2".repeat(64),
    taskRef: "語音任務",
    operationRef: "operation",
    receiptId: "receipt",
    confirmationId: "confirmation",
    proposalVersion: 2,
    playbackGeneration: 7,
  };
  const tool = { ...scope, toolName: "respond_to_confirmation" };
  const toolEvents = [
    { ...scope, type: "argument_delta", sequence: 1 },
    { ...tool, type: "arguments_complete", sequence: 2 },
    { ...tool, type: "tool_dispatched" },
    { ...tool, type: "tool_execution", statusCode: 201, outcome: "ok" },
    { ...tool, type: "tool_result_sent", sequence: 3 },
  ];
  const atMs = baseMs + 20;
  const event = { ...scope, atMs, channelIdHash: "4".repeat(64) };
  const triggers = scheduleFaults(
    {
      ...scope,
      seed: "hosted",
      startedAtMs: baseMs + 10,
      triggerTimeoutMs: 20,
      recoveryTimeoutMs: 120_000,
      cleanupTimeoutMs: 10_000,
      faults: FAULT_KINDS,
      handoff: null,
    },
    [
      { ...event, eventId: "accepted", type: "operation_accepted", toolEvents },
      { ...event, eventId: "committed", type: "receipt_committed", toolEvents },
      { ...event, eventId: "playing", type: "assistant_audio_started" },
      { ...event, eventId: "frame", type: "rtp_frame", direction: "caller" },
    ],
    atMs,
  );
  for (const trigger of triggers) expect(trigger.status).toBe("triggered");
  return triggers;
}

/** One caller packet missing after the trigger, then audio again. */
function observedPacketLoss(
  trigger: {
    callIdHash: string;
    sessionIdHash: string;
    generation: number;
    channelIdHash: string;
    triggerId: string;
    operationRef: string;
  },
  baseMs: number,
) {
  const { callIdHash, sessionIdHash, generation, channelIdHash, triggerId } =
    trigger;
  const scope = { callIdHash, sessionIdHash, generation };
  const packet = (direction: "caller" | "callee", index: number) => ({
    ...scope,
    channelIdHash,
    direction,
    source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
    ssrc: direction === "caller" ? 1111 : 2222,
    payloadType: 0,
    sequenceNumber: 1000 + index,
    timestamp: 500_000 + index * 160,
    arrivalMs: baseMs + index * 20,
    payload: new Uint8Array(160).fill(
      (direction === "caller" ? 0x20 : 0xa0) + index,
    ),
  });
  const booking = {
    action: "create_owned_order",
    intentId: "intent",
    operationRef: trigger.operationRef,
    confirmationId: "confirmation",
    proposalVersion: 2,
    draftVersion: 1,
    receiptId: "receipt",
    receiptVersion: 1,
    orderId: "order",
    orderVersion: 1,
    dispatchWorkId: "dispatch",
    qualificationSha256: "3".repeat(64),
    requirementsSha256: "4".repeat(64),
    callState: "awaiting_dispatch",
    hangup: null,
  };
  return {
    confirmation: {
      ...scope,
      confirmationId: booking.confirmationId,
      proposalVersion: booking.proposalVersion,
      decision: "confirm",
      playbackGeneration: 7,
      atMs: baseMs + 13,
      expiresMs: baseMs + 19,
    },
    before: { ...scope, atMs: baseMs + 20, playbackGeneration: 7, booking },
    fault: {
      ...scope,
      atMs: baseMs + 21,
      triggerId,
      type: "packet_loss",
      direction: "caller",
      lostPacketCount: 1,
    },
    recovery: {
      ...scope,
      type: "audio_resumed",
      triggerId,
      direction: "caller",
      atMs: baseMs + 65,
      echoAssessment: "checked_non_echo",
      booking: structuredClone(booking),
      commands: [
        {
          callIdHash,
          commandId: booking.receiptId,
          intentId: booking.intentId,
          action: booking.action,
          status: "succeeded",
          orderId: booking.orderId,
          resultVersion: booking.receiptVersion,
        },
      ],
      durableCommitCount: 1,
      unexpectedWrites: 0,
      handoff: null,
    },
    cleanup: {
      callIdHash,
      atMs: baseMs + 71,
      openChannels: 0,
      openBridges: 0,
      openExternalMedia: 0,
      openProviderSessions: 0,
      orphanedFixtures: 0,
      orphanedOffers: 0,
      orphanedRecordings: 0,
    },
    mediaCapture: {
      ...scope,
      channelIdHash,
      packets: [0, 1, 2, 3].flatMap((index) => [
        packet("callee", index),
        ...(index === 2 ? [] : [packet("caller", index)]),
      ]),
    },
  };
}

async function verifyFixture(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
) {
  const line = await new VoiceLineScopeService(
    new VoiceBookingRepository(run.database),
  ).resolveLineScope(fixture);
  expect(line.resourceScope.scopeId).toBe(fixture.scopeId);
  expect(line.lineBinding.lineBindingId).toBe(fixture.lineBindingId);
  expect(line.lineBinding.brandId).toBe(fixture.brandId);

  const tenant = await run.database.query<{ name: string }>(
    "SELECT brand_name AS name FROM core.tenants WHERE tenant_id = $1",
    [fixture.tenantId],
  );
  expect(tenant.rows).toEqual([{ name: fixture.brandId }]);

  const registry = await new RegulatoryRegistryRepository(
    run.database,
  ).loadState();
  expect(registry.drivers.map((driver) => driver.driverId)).toEqual([
    fixture.driverId,
  ]);
  expect(registry.vehicles.map((vehicle) => vehicle.vehicleId)).toEqual([
    fixture.vehicleId,
  ]);
  expect(registry.supplyPairs).toMatchObject([
    { driverId: fixture.driverId, vehicleId: fixture.vehicleId },
  ]);

  const areas = new ServiceAreaService(new ServiceAreaRepository(run.database));
  await areas.onModuleInit();
  expect(
    areas.evaluate({
      serviceProductType: "taxi_realtime",
      pickup: fixture.pickup,
      dropoff: fixture.dropoff,
    }),
  ).toMatchObject({
    decision: "serviceable",
    serviceAreaCodes: [fixture.areaCode],
    stops: [
      {
        kind: "pickup",
        location: fixture.pickup,
        decision: "serviceable",
        serviceAreaCodes: [fixture.areaCode],
      },
      {
        kind: "dropoff",
        location: fixture.dropoff,
        decision: "serviceable",
        serviceAreaCodes: [fixture.areaCode],
      },
    ],
  });
  expect(
    areas.evaluate({
      serviceProductType: "taxi_realtime",
      pickup: { lat: 24.93, lng: 121.18 },
    }).decision,
  ).toBe("not_serviceable");
  expect(
    areas.evaluate({
      serviceProductType: "taxi_realtime",
      pickup: fixture.pickup,
      dropoff: { lat: 24.93, lng: 121.18 },
    }),
  ).toMatchObject({
    decision: "not_serviceable",
    serviceAreaCodes: [fixture.areaCode],
    stops: [
      { kind: "pickup", decision: "serviceable" },
      { kind: "dropoff", decision: "not_serviceable", serviceAreaCodes: [] },
    ],
  });
  const geometry = await run.database.query<{
    srid: number;
    pickup: boolean;
    dropoff: boolean;
    outside: boolean;
  }>(
    `SELECT ST_SRID(geometry) AS srid,
            ST_Covers(geometry, ST_SetSRID(ST_MakePoint($2, $3), 4326)) AS pickup,
            ST_Covers(geometry, ST_SetSRID(ST_MakePoint($4, $5), 4326)) AS dropoff,
            ST_Covers(geometry, ST_SetSRID(ST_MakePoint(121.18, 24.93), 4326)) AS outside
       FROM ops.service_area_boundaries WHERE service_area_id = $1 AND status = 'active'`,
    [
      fixture.serviceAreaId,
      fixture.pickup.lng,
      fixture.pickup.lat,
      fixture.dropoff.lng,
      fixture.dropoff.lat,
    ],
  );
  expect(geometry.rows).toEqual([
    { srid: 4326, pickup: true, dropoff: true, outside: false },
  ]);
  return {
    areaId: fixture.serviceAreaId,
    lineId: fixture.lineBindingId,
    geometry: geometry.rows[0],
  };
}

async function verifyHandoff(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  foreignScopeId: string,
) {
  vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_ID", fixture.routeProfileId);
  vi.stubEnv(
    "VOICE_PBX_ROUTE_PROFILE_VERSION",
    String(fixture.routeProfileVersion),
  );
  vi.stubEnv(
    "JWT_KEY_RING_JSON",
    JSON.stringify([
      {
        kid: "voice-audio-test",
        status: "active",
        algorithm: "HS256",
        privateKey: randomBytes(32).toString("hex"),
      },
    ]),
  );
  vi.stubEnv(
    "VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS",
    JSON.stringify([
      {
        brandId: fixture.brandId,
        operatorId: fixture.agentId,
        endpointName: fixture.agentEndpoint,
      },
    ]),
  );

  const voice = new VoiceBookingRepository(run.database);
  const sessions = new VoiceSessionRepository(run.database);
  const sessionService = new VoiceSessionService(sessions);
  const queue = new VoiceHandoffQueueService(
    new VoiceHandoffQueueRepository(run.database),
  );
  const service = new VoiceHandoffService(
    sessions,
    sessionService,
    voice,
    queue,
  );
  const admission = new VoicePbxAdmissionService(
    new VoiceLineScopeService(voice),
    voice,
    new VoiceCapabilityService(),
  );
  const identity = {
    authMode: "bootstrap_headers" as const,
    actorType: "system" as const,
    realm: "system" as const,
    actorId: fixture.providerAccountId,
    principalId: fixture.providerAccountId,
    tenantId: null,
    roleFamilies: [],
    roles: [],
    scopes: ["voice:capability:issue"],
    requestId: null,
  };
  const facts = {
    providerAccountId: fixture.providerAccountId,
    dnis: fixture.dnis,
    providerCallId: randomUUID(),
  };
  await expect(
    admission.admitCall({ ...identity, scopes: [] }, facts),
  ).rejects.toMatchObject({ code: "VOICE_PBX_INVALID_ACTOR" });
  const admitted = await admission.admitCall(identity, facts);
  const { sessionId } = admitted;
  expect(admitted.recordingEligible).toBe(false);
  expect(admitted.recordingNotice).toBeUndefined();
  const replay = await admission.admitCall(identity, facts);
  expect(replay.sessionId).toBe(sessionId);

  const readback = bindVoiceAudioReadback(run, fixture);
  await expect(
    readback.requireScopeDenied(sessionId, foreignScopeId),
  ).resolves.toEqual({
    status: 403,
    code: "VOICE_SCOPE_DENIED",
  });
  const session = await sessionService.getSession(sessionId);
  // Synthetic transport prerequisite for D1. The API created the session
  // above. Only the formal handoff service writes the handoff and ACK.
  expect(
    await sessions.casUpdateSessionControl(sessionId, session.sessionVersion, {
      mediaState: "active",
      dialogState: "collecting",
    }),
  ).toBeTruthy();

  const { handoffRef } = await service.enqueueWaitingHandoff({
    voiceSessionId: sessionId,
    initiatedBy: "customer_request",
    reasonSummary: "Synthetic handoff",
    customerGoal: "Synthetic route assistance",
    expectedLeaseEpoch: session.leaseEpoch,
  });
  const observed = {
    sessionId,
    handoffId: handoffRef,
    initialLease: session.leaseEpoch,
  };
  const queued = await readback.handoff({
    ...observed,
    phase: "queued",
    lease: session.leaseEpoch,
  });
  expect(queued.owner).toBe("ai");
  await queue.assignAgent(handoffRef, fixture.agentId);
  const takeover = await service.beginTakeover({
    voiceSessionId: sessionId,
    handoffRef,
    agentId: fixture.agentId,
    expectedLeaseEpoch: session.leaseEpoch,
  });
  await expect(
    readback.handoff({
      ...observed,
      phase: "connecting",
      lease: takeover.reboundLeaseEpoch,
    }),
  ).resolves.toMatchObject({
    owner: "coordinator",
    queueStatus: "bridging",
    publicStatus: "connecting",
    reboundLease: session.leaseEpoch + 1,
  });
  await expect(
    service.recordMediaActivationAck({
      voiceSessionId: sessionId,
      handoffRef,
      expectedLeaseEpoch: takeover.reboundLeaseEpoch,
      mediaAckVersion: 1,
    }),
  ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
  const complete = {
    voiceSessionId: sessionId,
    handoffId: handoffRef,
    expectedSessionVersion: takeover.expectedSessionVersion,
    expectedLeaseEpoch: takeover.reboundLeaseEpoch,
    agentId: fixture.agentId,
    resourceScopeId: fixture.scopeId,
    expectedBridgeAttempt: takeover.expectedBridgeAttempt,
    pbx: {
      routeProfileVersion: fixture.routeProfileVersion,
      proof: {
        carrierChannelId: facts.providerCallId,
        agentChannelId: randomUUID(),
        relayChannelId: randomUUID(),
        bridgeId: randomUUID(),
        endpointName: fixture.agentEndpoint,
      },
    },
  };
  await service.preparePbxHandoffCompletion(complete);
  const human = await service.completeHandoffToHuman(complete);
  await expect(
    readback.handoff({
      ...observed,
      phase: "acknowledged",
      lease: human.leaseEpoch,
      mediaAckVersion: 1,
    }),
  ).rejects.toThrow("missing the committed human owner and media ACK");
  const preAck = await readback.handoff({
    ...observed,
    phase: "connecting",
    lease: human.leaseEpoch,
  });
  expect(preAck).toMatchObject({
    owner: "human",
    queueStatus: "connected",
    publicStatus: "connecting",
    reboundLease: takeover.reboundLeaseEpoch,
    mediaAckAt: null,
    mediaAckVersion: null,
  });
  await service.recordMediaActivationAck({
    voiceSessionId: sessionId,
    handoffRef,
    expectedLeaseEpoch: human.leaseEpoch,
    mediaAckVersion: 1,
  });
  const acked = await readback.handoff({
    ...observed,
    phase: "acknowledged",
    lease: human.leaseEpoch,
    mediaAckVersion: 1,
  });
  expect(acked.publicStatus).toBe("connected");
  const booking = await verifyBooking(
    run,
    fixture,
    await admission.admitCall(identity, {
      ...facts,
      providerCallId: randomUUID(),
    }),
  );
  return {
    admissionReplay: true,
    foreignScopeDenied: true,
    earlyAckRejected: true,
    finalHandoffStatus: acked.publicStatus,
    mediaAckVersion: acked.mediaAckVersion,
    ...booking,
  };
}

/**
 * Verifies GAP1 on real PostgreSQL/PostGIS:
 * - Recording policy binds to the actual `spike-endpoint` line binding (never `not_configured`).
 * - Notice + post-notice DTMF consent + paired disclosure authority are enforced on the same leg.
 * - Same-call booking before hangup leaves `request_dispatch` pending (`jobs=0, tasks=0`)
 *   under the recording compliance gate; closing the SAME call with paired recording closure,
 *   finalizing it, and running `request_dispatch` produces exactly 1 job, 1 offer, and 1 task.
 */
async function verifySpikeEndpointRecordingDispatch(
  run: VoiceAudioDatabaseRun,
) {
  const endpoint = "spike-endpoint";
  const noticeSha = createHash("sha256")
    .update("synthetic-spike-notice-ulaw")
    .digest("hex");
  const pairedSha = createHash("sha256")
    .update("synthetic-spike-paired-disclosure-ulaw")
    .digest("hex");
  const syntheticRecording = {
    consentEvidenceRef: "synthetic-spike-consent-v1",
    disclosureTextVersion: "disclosure-v1",
    noticeAudio: { sha256: noticeSha, format: "ulaw", expectedDigit: "1" },
    pairedDisclosureAudio: { sha256: pairedSha, format: "ulaw" },
  };

  await expect(
    seedVoiceAudioRun(run, syntheticRecording, { providerAccountId: " " }),
  ).rejects.toThrow("Invalid providerAccountId");
  await expect(
    seedVoiceAudioRun(
      run,
      { ...syntheticRecording, providerAccountId: "other-endpoint" },
      { providerAccountId: endpoint },
    ),
  ).rejects.toThrow("Conflicting providerAccountId");

  const fixture = await seedVoiceAudioRun(run, syntheticRecording, {
    providerAccountId: endpoint,
  });
  expect(fixture.providerAccountId).toBe(endpoint);

  const policyRow = await run.database.query<{ recording_policy: unknown }>(
    `SELECT recording_policy FROM voice.route_profile WHERE profile_id = $1 AND version = $2`,
    [fixture.routeProfileId, fixture.routeProfileVersion],
  );
  const storedPolicy = policyRow.rows[0]?.recording_policy;
  expect(storedPolicy).not.toHaveProperty("providerAccountId");
  const now = new Date();
  expect(
    resolveRecordingEligibility(
      storedPolicy,
      {
        brandId: fixture.brandId,
        providerAccountId: endpoint,
        lineBindingId: fixture.lineBindingId,
      },
      now,
    ),
  ).toEqual({ eligible: true });
  expect(
    resolveRecordingEligibility(
      storedPolicy,
      {
        brandId: fixture.brandId,
        providerAccountId: "audio-pbx-wrong",
        lineBindingId: fixture.lineBindingId,
      },
      now,
    ),
  ).toEqual({ eligible: false, reason: "scope_mismatch" });
  expect(
    resolveRecordingEligibility(
      storedPolicy,
      {
        brandId: fixture.brandId,
        providerAccountId: endpoint,
        lineBindingId: "line-binding-wrong",
      },
      now,
    ),
  ).toEqual({ eligible: false, reason: "scope_mismatch" });
  expect(
    resolveRecordingEligibility(
      storedPolicy,
      {
        brandId: "brand-wrong",
        providerAccountId: endpoint,
        lineBindingId: fixture.lineBindingId,
      },
      now,
    ),
  ).toEqual({ eligible: false, reason: "scope_mismatch" });

  vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_ID", fixture.routeProfileId);
  vi.stubEnv(
    "VOICE_PBX_ROUTE_PROFILE_VERSION",
    String(fixture.routeProfileVersion),
  );
  vi.stubEnv(
    "JWT_KEY_RING_JSON",
    JSON.stringify([
      {
        kid: "voice-audio-spike-test",
        status: "active",
        algorithm: "HS256",
        privateKey: randomBytes(32).toString("hex"),
      },
    ]),
  );

  const { database } = run;
  const voice = new VoiceBookingRepository(database);
  const sessions = new VoiceSessionRepository(database);
  const sessionService = new VoiceSessionService(sessions);
  const capabilityService = new VoiceCapabilityService();
  const admission = new VoicePbxAdmissionService(
    new VoiceLineScopeService(voice),
    voice,
    capabilityService,
  );
  const identity = {
    authMode: "bootstrap_headers" as const,
    actorType: "system" as const,
    realm: "system" as const,
    actorId: endpoint,
    principalId: endpoint,
    tenantId: null,
    roleFamilies: [],
    roles: [],
    scopes: ["voice:capability:issue"],
    requestId: null,
  };
  const admitted = await admission.admitCall(identity, {
    providerAccountId: endpoint,
    dnis: fixture.dnis,
    providerCallId: randomUUID(),
  });
  expect(admitted.recordingEligible).toBe(true);
  expect(admitted.lineBindingId).toBe(fixture.lineBindingId);
  expect(admitted.recordingNotice).toEqual({
    audioSha256: noticeSha,
    format: "ulaw",
    expectedDigit: "1",
    consentEvidenceRef: syntheticRecording.consentEvidenceRef,
    disclosureTextVersion: syntheticRecording.disclosureTextVersion,
    pairedDisclosure: { audioSha256: pairedSha, format: "ulaw" },
  });
  const legId = admitted.carrierLegId;
  if (!legId) throw new Error("Admission did not create a spike carrier leg");

  const { sessionId } = admitted;
  const session = await sessionService.getSession(sessionId);
  const legStartedRow = await database.query<{ started_at: Date | string }>(
    `SELECT started_at FROM voice.call_leg WHERE leg_id = $1`,
    [legId],
  );
  const legStartedMs = new Date(legStartedRow.rows[0]!.started_at).getTime();
  const asteriskId = "02:00:00:00:00:01";
  const noticeAtMs = legStartedMs + 5;
  const consentDurationMs = 160;
  const consentAtMs = noticeAtMs + 200;
  const noticeSourceEventId = `asterisk-recording-notice:${randomUUID()}`;
  const consentSourceEventId = `asterisk-dtmf:${createHash("sha256").update(randomUUID()).digest("hex")}`;

  const noticeEvent = await sessionService.recordControlEvent({
    voiceSessionId: sessionId,
    legId,
    source: PBX_RECORDING_EVIDENCE_SOURCE,
    providerAccountId: endpoint,
    sourceEventId: noticeSourceEventId,
    occurredAt: new Date(noticeAtMs).toISOString(),
    sequence: 1,
    mediaEpoch: 0,
    leaseEpoch: session.leaseEpoch,
    eventType: PBX_RECORDING_NOTICE,
    payload: {
      audioSha256: noticeSha,
      audioFormat: "ulaw",
      expectedDigit: "1",
      consentEvidenceRef: syntheticRecording.consentEvidenceRef,
      disclosureTextVersion: syntheticRecording.disclosureTextVersion,
      asteriskId,
      completionSource: "provider_playback",
      outcome: "completed",
      playbackMarkerId: randomUUID(),
    },
  });
  expect(noticeEvent.gap).toBe(false);
  expect(noticeEvent.appliedThroughSequence).toBe(1);

  const consentEvent = await sessionService.recordControlEvent({
    voiceSessionId: sessionId,
    legId,
    source: PBX_RECORDING_EVIDENCE_SOURCE,
    providerAccountId: endpoint,
    sourceEventId: consentSourceEventId,
    occurredAt: new Date(consentAtMs).toISOString(),
    sequence: 2,
    mediaEpoch: 0,
    leaseEpoch: session.leaseEpoch,
    eventType: PBX_RECORDING_CONSENT,
    payload: {
      noticeSourceEventId,
      digit: "1",
      durationMs: consentDurationMs,
      asteriskId,
      timingSource: "provider",
      replay: false,
    },
  });
  expect(consentEvent.gap).toBe(false);
  expect(consentEvent.appliedThroughSequence).toBe(2);

  const recordingAuthority = await admission.issueRecordingAuthority(
    admitted.lineCapability.claims,
    legId,
    0,
    consentSourceEventId,
  );
  expect(typeof recordingAuthority).toBe("string");
  expect(recordingAuthority!.length).toBeGreaterThan(0);

  expect(
    await admission.verifyPairedRecordingDisclosure(
      admitted.lineCapability.claims,
      legId,
      {
        mediaEpoch: 0,
        consentSourceEventId,
        audioSha256: pairedSha,
        disclosureTextVersion: syntheticRecording.disclosureTextVersion,
        captureStartedAt: new Date(consentAtMs + 10).toISOString(),
        asteriskId,
      },
    ),
  ).toBe(true);
  expect(
    await admission.verifyPairedRecordingDisclosure(
      admitted.lineCapability.claims,
      legId,
      {
        mediaEpoch: 0,
        consentSourceEventId,
        audioSha256: pairedSha,
        disclosureTextVersion: syntheticRecording.disclosureTextVersion,
        captureStartedAt: new Date(consentAtMs - 10).toISOString(),
        asteriskId,
      },
    ),
  ).toBe(false);
  expect(
    await admission.verifyPairedRecordingDisclosure(
      admitted.lineCapability.claims,
      legId,
      {
        mediaEpoch: 0,
        consentSourceEventId,
        audioSha256: "0".repeat(64),
        disclosureTextVersion: syntheticRecording.disclosureTextVersion,
        captureStartedAt: new Date(consentAtMs + 10).toISOString(),
        asteriskId,
      },
    ),
  ).toBe(false);

  const auth = new VoiceBookingAuthorizationService(voice);
  const guard = new VoiceCapabilityGuard(capabilityService, voice);
  const headers = { authorization: `Bearer ${admitted.lineCapability.token}` };
  const area = new ServiceAreaService(new ServiceAreaRepository(database));
  await area.onModuleInit();
  const audit = new AuditNotificationService();
  const products = new ServiceProductService(
    audit,
    new ServiceProductRepository(database),
  );
  await products.onModuleInit();
  const emitter = new EventEmitter2();
  const events = new OpsDispatchEventsService(emitter, database);
  const supply = new RegulatoryRegistryRepository(database);
  await supply.upsertDriverLocation({
    driverId: fixture.driverId,
    ...fixture.pickup,
    accuracyM: 5,
    recordedAt: new Date().toISOString(),
  });
  const academy = new AcademyService(new AcademyRepository(database));
  const registry = new RegulatoryRegistryService(
    events,
    audit,
    new DriverProfileService(audit),
    supply,
    undefined,
    academy,
  );
  await registry.onModuleInit();
  const tasks = new OwnedMobilityTaskEventsService(emitter, database);
  const orders = new OwnedMobilityRepository(database);
  const eligibilityRepository = new VehicleEligibilityRepository(database);
  const eligibility = new VehicleEligibilityService(
    registry,
    audit,
    eligibilityRepository,
    products,
  );
  await eligibility.onModuleInit();
  const evaluator = new RuntimeEligibilityEvaluator(
    new EligibilityContextResolver(registry, products, eligibility),
    audit,
    eligibilityRepository,
    academy,
    new DriverLeaveService(new DriverLeaveRepository(database)),
  );
  const idempotency = new IdempotencyService(
    new IdempotencyRepository(database),
  );
  const mobility = new OwnedMobilityService(
    registry,
    audit,
    new CallcenterService(audit, undefined, voice),
    tasks,
    events,
    orders,
    undefined,
    eligibility,
    products,
    emitter,
    evaluator,
    undefined,
    undefined,
    area,
    undefined,
    idempotency,
  );
  const drafts = new VoiceBookingDraftService(
    voice,
    new VoiceLocationService(new GeoService(new MockGeoProvider())),
    area,
    products,
  );
  const evidence = new VoiceEvidenceService(
    new VoiceCheckpointRepository(database),
    voice,
  );
  const confirmation = new VoiceConfirmationService(voice, evidence, drafts);
  const dispatch = new OwnedAutonomousDispatchExecutorService(
    mobility,
    orders,
    tasks,
    events,
    idempotency,
  );
  const commands = new VoiceBookingCommandService(
    voice,
    evidence,
    products,
    area,
    createVoiceBookingCommandAccess(
      capabilityService,
      guard,
      voice,
      new VoiceCommandCheckpointAuthority(voice),
    ),
  );
  const recordingId = `recording-${session.callId}`;
  let closeAtIso = new Date(
    Math.max(Date.now(), consentAtMs + 500),
  ).toISOString();
  const closedEventId = randomUUID();
  const expectedScope = {
    brandId: fixture.brandId,
    callId: session.callId,
    recordingId,
    legId,
  };
  const runner = new VoiceCommandRunnerService(
    commands,
    orders,
    dispatch,
    undefined,
    undefined,
    {
      async finalizeRecording({ scope }) {
        expect(scope).toEqual(expectedScope);
        const manifest = Buffer.from(JSON.stringify(scope));
        return {
          scope: expectedScope,
          recordingId: scope.recordingId,
          manifestRef: {
            objectKey: `synthetic/${scope.recordingId}/manifest`,
            objectVersion: "1",
            checksum: createHash("sha256").update(manifest).digest("hex"),
            byteLength: manifest.byteLength,
            durableAt: closeAtIso,
          },
          coverage: {
            startMs: 0,
            endMs: 1000,
            channels: ["inbound", "outbound"],
            closedEventId,
            endedAt: closeAtIso,
          },
          verifiedAt: closeAtIso,
        };
      },
    },
  );

  const assertedCallerPhone = "+12025550102";
  await database.query(
    `UPDATE crm.phase1_call_sessions
        SET record = jsonb_set(record, '{callerPhone}', to_jsonb($2::text))
      WHERE call_id = $1`,
    [session.callId, assertedCallerPhone],
  );

  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(
      voice,
      new VoiceHandoffService(
        sessions,
        sessionService,
        voice,
        new VoiceHandoffQueueService(new VoiceHandoffQueueRepository(database)),
      ),
    ),
    undefined,
    undefined,
    {
      sessions: sessionService,
      sessionRepository: sessions,
      contacts: new VoiceContactService(sessions),
      repository: voice,
      drafts,
      confirmation,
      credential: headers.authorization,
      commands,
    },
    undefined,
    undefined,
    { ownedMobility: mobility },
  );
  const callTool = async (
    toolCall: VoiceAgentToolCall,
    answer?: Awaited<ReturnType<typeof captureR03CallerEvidence>>,
  ) => {
    const current = await sessionService.getSession(sessionId);
    const gateway = new VoiceToolGatewayService(guard, voice, auth, ports, {
      headers,
      deadline: Date.now() + 25_000,
      signal: new AbortController().signal,
    });
    return gateway.executeToolCall({
      toolCall,
      trustedContext: {
        voiceSessionId: sessionId,
        resourceScopeId: fixture.scopeId,
        routeProfileVersion: fixture.routeProfileVersion,
        controlOwner: current.controlOwner,
        leaseEpoch: current.leaseEpoch,
        sessionVersion: current.sessionVersion,
        providerConnectionGeneration:
          answer?.confirmationUtterance?.playbackGeneration ?? 1,
        ...(answer ?? {
          providerResponseId: randomUUID(),
          providerCallId: session.providerCallId,
          sourceUtteranceRefs: [randomUUID()],
        }),
        executionRef: randomUUID(),
        inputEpoch: current.inputEpoch,
        lastProcessedInputSequence: current.lastAppliedControlSequence,
      },
    });
  };

  const taskRef = randomUUID();
  const operationRef = `op_${randomUUID()}`;
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const timestamp = new Date().toISOString();
  const scope = await voice.findResourceScopeById(session.resourceScopeId);
  const { record: product, policy } = await new ServiceProductRepository(
    database,
  ).findRuntimeContext("ordinary_taxi", "taxi_realtime");
  if (!scope || !product || !policy) {
    throw new Error("Missing spike booking scope or product policy");
  }
  const storeStop = async (field: "pickup" | "dropoff") => {
    const locationRef = `locref_${randomUUID()}`;
    const resolvedLocation = {
      locationRef,
      rawText: `Synthetic ${field}`,
      selectedCandidateId: randomUUID(),
      entranceId: null,
      resolutionVersion: "v1",
      validUntil: expiresAt,
      address: {
        ...fixture[field],
        address: `Synthetic ${field}`,
        normalizedAddress: `Synthetic ${field}`,
        geocodeConfidence: "exact",
        resolvedAt: timestamp,
        coordinateSource: "provider_candidate",
      },
    };
    await voice.upsertLocationTask({
      voiceSessionId: sessionId,
      taskRef,
      field,
      locationTaskRef: `loctask_${randomUUID()}`,
      resolutionState: "operationally_validated",
      currentClues: [],
      rejectedCandidateRefs: [],
      candidates: [],
      selectedCandidateRef: resolvedLocation.selectedCandidateId,
      locationRef,
      locationKind: "street_address",
      resolvedLocation,
      pickupPlan: null,
      operationalStatus: "eligible",
      expiresAt,
    });
    const snapshot = await voice.findResolvedLocationByRef(
      sessionId,
      locationRef,
    );
    if (!snapshot) throw new Error(`Missing stored ${field} snapshot`);
    return { locationRef, snapshot };
  };
  const pickup = await storeStop("pickup");
  const dropoff = await storeStop("dropoff");
  const payload = {
    qualificationScope: {
      resourceScopeId: scope.scopeId,
      scopeVersion: scope.version,
    },
    scopeOwner: {
      brandId: scope.brandId,
      operatingUnitId: scope.operatingUnitId,
    },
    runtimePolicyUpdatedAt: policy.updatedAt,
    serviceProductUpdatedAt: product.updatedAt,
    pickupLocation: pickup.snapshot,
    dropoffLocation: dropoff.snapshot,
    timing: { mode: "on_demand" },
    passengerCount: 1,
    luggageCount: 0,
  };
  const intent = await voice.createOrGetTaskIntent({
    voiceSessionId: sessionId,
    taskRef,
    operationRef,
    action: "create_owned_order",
    effect: "create_booking",
  });
  const proposal = await voice.createProposal({
    voiceSessionId: sessionId,
    taskRef,
    operationRef,
    intentId: intent.intentId,
    proposalRef: `prop_${randomUUID()}`,
    proposalVersion: 1,
    effect: "create_booking",
    resourceRefs: [],
    payload,
    payloadHash: computePayloadHash(payload),
    resourceVersions: {},
    policyVersion: `scope-v${scope.version}`,
    locationEvidenceRefs: [pickup.locationRef, dropoff.locationRef],
    authoritativeReadback: "Synthetic spike pickup and dropoff",
    readbackVersion: "v1",
    confirmationPurpose: "create_booking",
    expiresAt,
  });
  const presented = await callTool({
    name: "present_confirmation",
    args: { proposal_ref: proposal.proposalRef },
  });
  const confirmationId = presented.data.confirmation_id;
  const playbackId = presented.data.readback_playback_id;
  if (
    presented.outcome !== "ok" ||
    typeof confirmationId !== "string" ||
    typeof playbackId !== "string"
  ) {
    throw new Error("Spike confirmation presentation failed");
  }
  let playback:
    | {
        playbackSequence: number;
        playbackGeneration: number;
        armedAtInputEpoch: number;
      }
    | undefined;
  const answer = await captureR03CallerEvidence(
    sessionId,
    confirmationId,
    async (meta) => {
      const { inputEpoch } = await sessionService.getSession(sessionId);
      const armed = await confirmation.markProposalReadbackCompleted({
        voiceSessionId: sessionId,
        confirmationId,
        ...meta,
      });
      expect(armed).toBe(true);
      playback = { ...meta, armedAtInputEpoch: inputEpoch };
      return armed;
    },
  );
  if (!playback) throw new Error("Missing spike confirmation playback");
  const booked = await callTool(
    {
      name: "respond_to_confirmation",
      args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
    },
    answer,
  );
  const orderId = booked.data.booking_ref;
  if (booked.outcome !== "ok" || typeof orderId !== "string") {
    throw new Error("Spike confirmed booking failed");
  }

  const readback = bindVoiceAudioReadback(run, fixture);
  const input = {
    sessionId,
    presentation: {
      callId: session.callId,
      assertedCallerPhone,
      principalId: admitted.lineCapability.claims.servicePrincipalId,
      playbackId,
      ...playback,
      sourceUtteranceRefs: answer.sourceUtteranceRefs,
      proposal,
    },
    intentId: intent.intentId,
    proposalRef: proposal.proposalRef,
    confirmationId,
    operationRef,
    orderId,
  };
  const awaiting = await readback.createdBooking({
    ...input,
    expectOffer: false,
  });
  assertAwaitingFirstDispatch(awaiting);

  const blockedDispatch = await runner.runOnce({
    supportedTypes: ["request_dispatch"],
  });
  expect(blockedDispatch).toMatchObject({
    workId: awaiting.dispatchWorkId,
    workType: "request_dispatch",
    success: false,
    deferred: true,
  });
  expect(
    blockedDispatch?.error?.startsWith(
      VOICE_DISPATCH_WAITING_FOR_RECORDING_ERROR_PREFIX,
    ),
  ).toBe(true);
  const pendingWorkRow = await database.query<{
    status: string;
    last_error: string | null;
  }>(`SELECT status, last_error FROM voice.work_item WHERE work_id = $1`, [
    awaiting.dispatchWorkId,
  ]);
  expect(pendingWorkRow.rows[0]?.status).toBe("pending");
  expect(
    pendingWorkRow.rows[0]?.last_error?.startsWith(
      VOICE_DISPATCH_WAITING_FOR_RECORDING_ERROR_PREFIX,
    ),
  ).toBe(true);
  const stillWaiting = await readback.createdBooking({
    ...input,
    expectOffer: false,
  });
  expect(stillWaiting.dispatchJobs).toHaveLength(0);
  expect(stillWaiting.offers).toHaveLength(0);
  expect(stillWaiting.driverTasks).toHaveLength(0);

  const current = await sessionService.getSession(sessionId);
  closeAtIso = new Date(Math.max(Date.now(), consentAtMs + 500)).toISOString();
  const close = {
    voiceSessionId: sessionId,
    expectedSessionVersion: current.sessionVersion,
    expectedLeaseEpoch: current.leaseEpoch,
    pbxCarrierLegId: legId,
    recordingId,
    closeEvent: {
      source: "media_worker",
      sourceEventId: randomUUID(),
      occurredAt: closeAtIso,
      sequence: current.lastAppliedControlSequence + 1,
      eventType: "call.ended",
      payload: { reason: "caller_hangup" },
    },
  } as const;
  expect(
    await sessionService.closeSessionWithFinalizeRecording(close),
  ).toMatchObject({ deduped: false, workItemEnqueued: true });
  await voice.appendRecordingContinuation(sessionId, {
    kind: "closure",
    eventKey: "closure",
    scope: expectedScope,
    payload: {
      closedEventId,
      endedAt: closeAtIso,
      endMs: 1000,
      checkpointRefs: [],
    },
  });

  const finalized = await runner.runOnce({
    supportedTypes: ["finalize_recording"],
  });
  expect(finalized).toMatchObject({
    workType: "finalize_recording",
    success: true,
  });
  const wokenWorkRow = await database.query<{
    status: string;
    last_error: string | null;
    due: boolean;
  }>(
    `SELECT status, last_error, (run_after <= now()) AS due
       FROM voice.work_item WHERE work_id = $1`,
    [awaiting.dispatchWorkId],
  );
  expect(wokenWorkRow.rows).toEqual([
    { status: "pending", last_error: null, due: true },
  ]);

  const dispatched = await runner.runOnce({
    supportedTypes: ["request_dispatch"],
  });
  const offer = dispatched?.result as AutonomousDispatchOfferResult | undefined;
  expect(dispatched).toMatchObject({
    workId: awaiting.dispatchWorkId,
    workType: "request_dispatch",
    success: true,
  });
  if (
    offer?.status !== "offered" ||
    offer.orderId !== orderId ||
    offer.driverId !== fixture.driverId ||
    offer.vehicleId !== fixture.vehicleId ||
    !offer.dispatchJobId
  ) {
    throw new Error("Expected a new offer after same-call recording finalized");
  }

  const completed = await readback.createdBooking({
    ...input,
    expectOffer: true,
    initialDispatchJobId: offer.dispatchJobId,
    close,
  });
  expect(completed.dispatchJobs).toHaveLength(1);
  expect(completed.offers).toHaveLength(1);
  expect(completed.driverTasks).toHaveLength(1);
  const orderRow = await database.query<{
    record: { recordingId?: string; complianceFlags?: string[] };
  }>(`SELECT record FROM ops.phase1_owned_orders WHERE order_id = $1`, [
    orderId,
  ]);
  expect(orderRow.rows[0]?.record.recordingId).toBe(recordingId);
  expect(orderRow.rows[0]?.record.complianceFlags).toContain("recording_bound");

  expect(
    await sessionService.closeSessionWithFinalizeRecording(close),
  ).toMatchObject({ deduped: true, workItemEnqueued: false });

  return {
    providerAccountId: endpoint,
    recordingEligible: true,
    pairedDisclosureVerified: true,
    blockedBeforeHangup: true,
    dispatchJobCount: completed.dispatchJobs.length,
    offerCount: completed.offers.length,
    driverTaskCount: completed.driverTasks.length,
  };
}
