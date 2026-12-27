import { EventEmitter } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  type FinalizeRecordingParams,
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
import { AriHttpClient } from "../../../../apps/voice-media-worker/src/pbx/ari-http-client";
import {
  type PbxPairedCapture,
  cutPbxPairedCaptureAtStasisEnd,
  decodePbxPairedCapture,
  pairedCaptureBytes,
  parsePbxPairedCaptureCursor,
} from "../../../../apps/voice-media-worker/src/recording/pbx-paired-pcm";
import { captureR03CallerEvidence } from "../../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
// @ts-expect-error -- untyped harness module
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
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
// @ts-expect-error -- untyped harness module
import { createCallSource, createRunClock } from "../scenario/call-source.mjs";
// @ts-expect-error -- untyped harness module
import { indexPlaybackAssets } from "../scenario/timeline.mjs";
import {
  drivePbxPairedConsentCall,
  matchesHeardNoticeAudio,
  pairedCarrierDnis,
  // @ts-expect-error -- untyped harness module
} from "../scenario/ua-caller.mjs";
// @ts-expect-error -- untyped harness module
import * as synth from "../sip-to-llm-sim/audio-synth.mjs";
import { matchPbxRecordedAudio } from "../../../../apps/voice-media-worker/src/recording/pbx-recorded-playback";
import { attachAuthorizedPbxRecording } from "../../../../apps/voice-media-worker/src/server/pbx-recording-attachment";
import { PbxCallAuthorityVerifier } from "../../../../apps/voice-media-worker/src/pbx/pbx-call-authority-verifier";
import { ObjectStoreRecorderObjectStore } from "../../../../apps/voice-media-worker/src/recording/object-store-recorder";
import {
  PbxFixtureStore,
  checkpointLivePbx,
  verifyCheckpointIsolation,
  verifyPairedDirections,
} from "./paired-archive-pbx";
import { createPbxRecordingContinuationSource } from "../../../../apps/voice-media-worker/src/recording/pbx-recording-source";
import type { RecordingScope } from "../../../../apps/voice-media-worker/src/recording/sealed-recorder";
import {
  RecordingContinuation,
  type RecordingContinuationJournal,
} from "../../../../apps/voice-media-worker/src/recording/recording-continuation";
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

const { pcm16LeToUlaw, encodeWavPcm16, ulawToPcm16Le } = synth;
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

// D1 alone exercises the database lifecycle with synthetic boundary events.
// Only the separate, opt-in real_pbx_same_call result can attest to SIP media.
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
 * Optional configuration for the real-Asterisk + PJSUA2 same-call GAP1 check.
 * When unset (e.g., CI `voice-audio-d1`), `verifySpikeEndpointRecordingDispatch`
 * runs explicitly in `d1_db_regression` mode (`asteriskEvidence: false`) so a
 * D1 database regression can never stand in for real PBX same-call evidence.
 */
function readRealPbxConfig(env: NodeJS.ProcessEnv): {
  isolatedDnis: string;
  ariBaseUrl: string;
  ariUsername: string;
  ariPassword: string;
  app: string;
  python: string;
} | null {
  const rawUrl = env.VOICE_AUDIO_PBX_ARI_URL?.trim() ?? "";
  const ariPassword = env.VOICE_AUDIO_PBX_ARI_PASSWORD ?? "";
  const isolatedDnis = env.VOICE_AUDIO_PBX_DNIS;
  if (!rawUrl && !ariPassword && isolatedDnis === undefined) return null;
  if (!isolatedDnis || !/^700[1-9]\d{31,38}$/u.test(isolatedDnis))
    throw new Error("Expected the per-run internal VOICE_AUDIO_PBX_DNIS");
  if (!rawUrl || !ariPassword) {
    throw new Error(
      "Both VOICE_AUDIO_PBX_ARI_URL and VOICE_AUDIO_PBX_ARI_PASSWORD must be set together",
    );
  }
  const url = new URL(rawUrl);
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname !== "127.0.0.1" ||
    !url.port
  ) {
    throw new Error(
      "VOICE_AUDIO_PBX_ARI_URL must target an isolated loopback port (http://127.0.0.1:<port>)",
    );
  }
  const app = env.VOICE_AUDIO_PBX_APP?.trim() || "media-spike";
  return {
    isolatedDnis,
    ariBaseUrl: url.origin,
    ariUsername: env.VOICE_AUDIO_PBX_ARI_USERNAME?.trim() || app,
    ariPassword,
    app,
    python: env.VOICE_AUDIO_PBX_PYTHON?.trim() || "python3",
  };
}

function synthUlawTone(hz: number, durationMs: number): Buffer {
  const sampleCount = Math.round((durationMs * 8000) / 1000);
  const pcm = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    pcm.writeInt16LE(
      Math.round(Math.sin((2 * Math.PI * hz * i) / 8000) * 10000),
      i * 2,
    );
  }
  return Buffer.from(pcm16LeToUlaw(pcm));
}

// D1 alone synthesizes a post-consent interval. A fast booking can finish
// before those samples exist. SealedRecorder rejects a PUT before utcEnd.
async function waitForD1RecordingEnd(consentAtMs: number) {
  const earliestEndMs = consentAtMs + 500;
  return vi.waitUntil(
    () => {
      const now = Date.now();
      return now >= earliestEndMs && new Date(now).toISOString();
    },
    { timeout: 2_000 },
  );
}

// ci.yml checks for exactly one hosted assertion. Register media unit cases only offline.
if (process.env.VOICE_AUDIO_HOSTED_PG !== "1") {
  it("waits for the D1 recording interval before closing a fast booking", async () => {
    const consentAtMs = Date.parse("2026-01-01T00:00:00.123Z");
    vi.useFakeTimers({ now: consentAtMs });
    try {
      const end = Date.parse(await waitForD1RecordingEnd(consentAtMs));
      expect(end).toBeGreaterThanOrEqual(consentAtMs + 500);
      expect(end).toBeLessThanOrEqual(Date.now());
    } finally {
      vi.useRealTimers();
    }
  });

  it("admits only the staged extension from the current incoming StasisStart", () => {
    const line = "700" + "1".repeat(32);
    const event = {
      type: "StasisStart",
      channel: {
        id: "one",
        protocol_id: "test@local",
        name: "PJSIP/spike-endpoint-test",
      },
      args: [line, "caller"],
    };
    expect(pairedCarrierDnis(event, "test@local", line)).toBe(line);
    for (const args of [
      undefined,
      [],
      ["caller"],
      [""],
      [line + "1"],
      [{}, line],
    ]) {
      expect(() =>
        pairedCarrierDnis({ ...event, args }, "test@local", line),
      ).toThrow("paired_carrier_line_mismatch");
    }
    expect(() => pairedCarrierDnis(event, "peer@local", line)).toThrow(
      "paired_carrier_line_mismatch",
    );
  });

  describe("GAP1 receipt for every 20 ms of both approved announcements", () => {
    for (const hz of [520, 740]) {
      it(
        "accepts the complete clip and rejects an interior gap, substitution or missing endpoint at " +
          hz +
          " Hz",
        () => {
          const approved = synthUlawTone(hz, 1000);
          const heard = (bytes: Buffer) =>
            matchesHeardNoticeAudio(
              encodeWavPcm16(ulawToPcm16Le(bytes)),
              approved,
            );
          expect(heard(approved)).toMatchObject({
            matched: true,
            coverageRatio: 1,
          });
          for (const [start, end] of [
            [0, 160],
            [3200, 3360],
            [3240, 3280],
            [3200, 4800],
            [7840, 8000],
          ] as const) {
            const gap = Buffer.from(approved).fill(0xff, start, end);
            expect(heard(gap).matched).toBe(false);
            const other = Buffer.from(approved);
            synthUlawTone(900, 1000).copy(other, start, start, end);
            expect(heard(other).matched).toBe(false);
          }
          expect(heard(approved.subarray(0, -160)).matched).toBe(false);
          const paused = Buffer.from(approved).fill(0xff, 3200, 4800);
          expect(
            matchesHeardNoticeAudio(
              encodeWavPcm16(ulawToPcm16Le(paused)),
              paused,
            ).matched,
          ).toBe(true);
        },
      );
    }
  });
}

// Only the object backend and event transport are in memory. The Worker owns
// fork credentials, closure, both immutable tracks and final manifest readback.
function createSpikeRecorder(
  voice: VoiceBookingRepository,
  admission: VoicePbxAdmissionService,
) {
  const client = new PbxFixtureStore();
  const store = new ObjectStoreRecorderObjectStore(client);
  const journal: RecordingContinuationJournal = {
    append: (id, event) => voice.appendRecordingContinuation(id, event),
    read: (id, scope) => voice.readRecordingContinuation(id, scope),
  };
  let live: PbxPairedCapture | undefined;
  let prefix: Awaited<ReturnType<typeof checkpointLivePbx>> | undefined;
  let verified:
    | {
        receipt: Awaited<ReturnType<RecordingContinuation["finalize"]>>;
        evidence: Awaited<ReturnType<NonNullable<typeof prefix>["verify"]>>;
      }
    | undefined;
  const gateway = Object.assign(new EventEmitter(), {
    async readActivePairedRecording(
      id: string,
      leg: string,
      signal: AbortSignal,
    ) {
      signal.throwIfAborted();
      if (!live || id !== sessionId || leg !== scope.legId || sealed)
        throw new Error("Missing same-leg live recording");
      return live;
    },
  });

  const source = createPbxRecordingContinuationSource(gateway, journal);
  const continuation = new RecordingContinuation(store, journal, source);
  const verifier = new PbxCallAuthorityVerifier(async (token, operation) => {
    const claims = admission.verifyCallAuthorityToken(token, operation);
    return { ...claims, scope: claims.scope };
  });
  let attachment: Awaited<ReturnType<typeof attachAuthorizedPbxRecording>>;
  let sessionId: string;
  let scope: RecordingScope;
  let sealed: PbxPairedCapture | undefined;
  let finalizeEntered = 0;
  let finalizeRejected = 0;
  return {
    async finalizedCount(id: string, s: RecordingScope) {
      return (await journal.read(id, s)).filter((e) => e.kind === "finalized")
        .length;
    },
    finalizeStats() {
      return { entered: finalizeEntered, rejected: finalizeRejected };
    },
    async attach(
      id: string,
      legId: string,
      token: string | undefined,
      isCurrent: () => boolean,
    ) {
      if (!token || attachment)
        throw new Error("Missing or repeated recording grant");
      sessionId = id;
      attachment = await attachAuthorizedPbxRecording(
        verifier,
        continuation,
        id,
        legId,
        token,
        isCurrent,
      );
      if (!attachment?.scope?.legId)
        throw new Error("No current recording attachment");
      scope = Object.freeze({
        ...attachment.scope,
        legId: attachment.scope.legId,
      });
      expect(await journal.read(id)).toMatchObject([
        { kind: "admission", scope },
        { kind: "attachment", scope },
      ]);
      await expect(
        admission.issueFinalizeAuthority(id, scope),
      ).rejects.toMatchObject({
        code: "VOICE_PBX_RECORDING_ADMISSION_UNAVAILABLE",
      });
      return scope;
    },
    client,
    async checkpoint(
      capture: PbxPairedCapture,
      captureId: string,
      carrierChannelId: string,
    ) {
      if (!attachment || live || sealed || prefix)
        throw new Error("Expected one active recording");
      live = capture;
      prefix = await checkpointLivePbx(
        {
          voiceSessionId: sessionId,
          carrierChannelId,
          captureId,
          scope,
          client,
          journal,
        },
        source,
        continuation,
        capture,
      );
      return prefix.checkpoint;
    },
    verified() {
      return verified;
    },
    async publish(capture: PbxPairedCapture) {
      // StasisCallController.publishFinalPairedRecording publishes the verified
      // carrier cutoff (which can precede StasisEnd), then the two PCM tracks.
      if (!attachment || sealed || capture.captureId === scope.recordingId)
        throw new Error("Unexpected recording capture");
      gateway.emit("call.ended", {
        sessionId,
        channelId: capture.carrierChannelId,
      });
      gateway.emit("call.recording_call_ended", {
        sessionId,
        endedAt: capture.utcEnd,
      });
      for (const [channel, bytes] of [
        ["in", capture.inbound],
        ["out", capture.outbound],
      ] as const) {
        gateway.emit("call.recording_segment_ready", {
          sessionId,
          channel,
          bytes,
          durationMs: capture.endMs,
          recordingStartedAt: capture.utcStart,
          pairedCaptureId: capture.captureId,
          name: capture.captureId,
        });
      }
      await vi.waitFor(() => expect(source.hasPendingPersistence).toBe(false), {
        timeout: 8000,
      });
      const events = await journal.read(sessionId, scope);
      if (prefix && live) {
        const parts = events.filter((e) => e.kind === "segment");
        const tail = live.endMs < capture.endMs;
        expect(parts).toHaveLength(tail ? 4 : 2);
        expect(events.map((e) => e.kind)).toEqual([
          "admission",
          "attachment",
          "segment",
          "segment",
          "checkpoint",
          ...(tail ? ["segment", "segment"] : []),
          "closure",
        ]);
        expect(events.at(-1)?.payload).toMatchObject({
          checkpointRefs: [prefix.checkpoint],
        });
      } else {
        expect(events.map((event) => event.kind)).toEqual([
          "admission",
          "attachment",
          "segment",
          "segment",
          "closure",
        ]);
        for (const channel of ["inbound", "outbound"] as const) {
          expect(
            events.find(
              (e) => e.kind === "segment" && e.payload.channel === channel,
            )?.payload,
          ).toMatchObject({
            startMs: 0,
            endMs: capture.endMs,
            checksum: createHash("sha256")
              .update(capture[channel])
              .digest("hex"),
          });
        }
      }
      expect(events.at(-1)?.payload).toMatchObject({
        endedAt: capture.utcEnd,
        endMs: capture.endMs,
      });
      sealed = capture;
    },
    async finalizeRecording(request: FinalizeRecordingParams) {
      if (!sealed || request.voiceSessionId !== sessionId)
        throw new Error("Missing sealed recording for session");
      expect(request.scope).toEqual(scope);
      const grant = await admission.issueFinalizeAuthority(sessionId, scope);
      const claims = await verifier.verifySessionAuthority(
        grant.callAuthorityToken,
        "finalize",
      );
      const attached = await continuation.readAttachedAdmission(
        sessionId,
        scope,
      );
      expect(grant.sessionId).toBe(sessionId);
      expect(claims).toMatchObject({
        sessionId,
        scope,
        principalId: attached.principalId,
        epoch: attached.epoch,
      });
      verified = undefined;
      // The first outage must surface inside the Worker's own finalize
      // verification, so no helper pre-reads the checkpoint here.
      finalizeEntered += 1;
      let final: Awaited<ReturnType<RecordingContinuation["finalize"]>>;
      try {
        final = await continuation.finalize(sessionId, scope, attached);
      } catch (error) {
        finalizeRejected += 1;
        throw error;
      }
      expect(final.coverage).toMatchObject({
        endMs: sealed.endMs,
        endedAt: sealed.utcEnd,
      });
      expect((await journal.read(sessionId, scope)).at(-1)).toMatchObject({
        kind: "finalized",
        authority: attached,
        payload: final,
      });
      if (prefix) {
        const evidence = await prefix.verify(sealed, final);
        expect(
          await continuation.readAttachedAdmission(sessionId, scope),
        ).toStrictEqual(attached);
        verified = { receipt: final, evidence };
      }
      return final;
    },
    close() {
      attachment?.close();
      client.clear();
    },
  };
}

function pcm16Rms(pcm: Uint8Array): number {
  const view = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const samples = Math.floor(view.byteLength / 2);
  if (samples === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const sample = view.readInt16LE(i * 2);
    sum += sample * sample;
  }
  return Math.sqrt(sum / samples);
}

/**
 * Verifies GAP1 on real PostgreSQL/PostGIS:
 * - Recording policy binds to the actual `spike-endpoint` line binding (never `not_configured`).
 * - When `VOICE_AUDIO_PBX_ARI_URL` and `VOICE_AUDIO_PBX_ARI_PASSWORD` are supplied, drives ONE
 *   real Asterisk 22.12.0 + PJSUA2 call over a `drts_paired` bridge (`func_drts_paired_recording.so`),
 *   correlates the exact same SIP call / API session / carrier channel / leg / order / dispatch work
 *   / paired capture, verifies pre-hangup dispatch deferral (`jobs=0, offers=0, tasks=0`), and after
 *   real hangup/`StasisEnd` verifies `finalize_recording` + unique `1 job / 1 offer / 1 task`.
 * - Without PBX env vars (CI `voice-audio-d1`), executes the D1 database regression explicitly
 *   tagged `mode: "d1_db_regression"` and `asteriskEvidence: false`.
 */
async function verifySpikeEndpointRecordingDispatch(
  run: VoiceAudioDatabaseRun,
) {
  const pbxConfig = readRealPbxConfig(process.env);
  const endpoint = "spike-endpoint";
  const noticeUlaw = pbxConfig ? synthUlawTone(520, 1000) : null;
  const pairedDisclosureUlaw = pbxConfig ? synthUlawTone(740, 1000) : null;
  const noticeSha = createHash("sha256")
    .update(noticeUlaw ?? "synthetic-spike-notice-ulaw")
    .digest("hex");
  const pairedSha = createHash("sha256")
    .update(pairedDisclosureUlaw ?? "synthetic-spike-paired-disclosure-ulaw")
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

  await expect(
    seedVoiceAudioRun(run, syntheticRecording, {
      providerAccountId: endpoint,
      isolatedDnis: "caller",
    }),
  ).rejects.toThrow("Invalid isolated spike DNIS");
  const fixture = await seedVoiceAudioRun(run, syntheticRecording, {
    ...(pbxConfig && { isolatedDnis: pbxConfig.isolatedDnis }),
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

  await expect(
    admission.admitCall(identity, {
      providerAccountId: endpoint,
      dnis: "caller",
      providerCallId: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "VOICE_LINE_NOT_BOUND" });

  if (pbxConfig && noticeUlaw && pairedDisclosureUlaw) {
    return verifyRealPbxSameCallDispatch({
      run,
      fixture,
      endpoint,
      pbxConfig,
      noticeUlaw,
      pairedDisclosureUlaw,
      noticeSha,
      pairedSha,
      syntheticRecording,
      database,
      voice,
      sessions,
      sessionService,
      capabilityService,
      admission,
      identity,
    });
  }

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
  const recorder = createSpikeRecorder(voice, admission);
  const expectedScope = await recorder.attach(
    sessionId,
    legId,
    recordingAuthority,
    () => true,
  );
  expect(expectedScope).toMatchObject({
    brandId: fixture.brandId,
    callId: session.callId,
    legId,
  });
  const { recordingId } = expectedScope;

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
  const runner = new VoiceCommandRunnerService(
    commands,
    orders,
    dispatch,
    undefined,
    undefined,
    recorder,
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
  const closeAtIso = await waitForD1RecordingEnd(consentAtMs);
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
  // D1 only. Feed synthetic tracks through the same authorization and journal.
  const endMs = Math.min(1000, Date.parse(closeAtIso) - consentAtMs);
  try {
    await recorder.publish({
      captureId: randomUUID(),
      carrierChannelId: session.providerCallId!,
      startMs: 0,
      endMs,
      utcStart: new Date(Date.parse(closeAtIso) - endMs).toISOString(),
      utcEnd: closeAtIso,
      inbound: Buffer.alloc(endMs * 16, 1),
      outbound: Buffer.alloc(endMs * 16, 2),
    });
  } catch (error) {
    recorder.close();
    throw error;
  }

  // Keep the in-memory store until the Worker has read every version back.
  const finalized = await runner
    .runOnce({
      supportedTypes: ["finalize_recording"],
    })
    .finally(() => recorder.close());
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
    mode: "d1_db_regression" as const,
    asteriskEvidence: false,
    providerAccountId: endpoint,
    recordingEligible: true,
    pairedDisclosureVerified: false,
    disclosurePolicyVerified: true,
    blockedBeforeHangup: true,
    dispatchJobCount: completed.dispatchJobs.length,
    offerCount: completed.offers.length,
    driverTaskCount: completed.driverTasks.length,
  };
}

async function verifyRealPbxSameCallDispatch(params: {
  run: VoiceAudioDatabaseRun;
  fixture: VoiceAudioFixture;
  endpoint: string;
  pbxConfig: NonNullable<ReturnType<typeof readRealPbxConfig>>;
  noticeUlaw: Buffer;
  pairedDisclosureUlaw: Buffer;
  noticeSha: string;
  pairedSha: string;
  syntheticRecording: {
    consentEvidenceRef: string;
    disclosureTextVersion: string;
    noticeAudio: { sha256: string; format: string; expectedDigit: string };
    pairedDisclosureAudio: { sha256: string; format: string };
  };
  database: VoiceAudioDatabaseRun["database"];
  voice: VoiceBookingRepository;
  sessions: VoiceSessionRepository;
  sessionService: VoiceSessionService;
  capabilityService: VoiceCapabilityService;
  admission: VoicePbxAdmissionService;
  identity: Parameters<VoicePbxAdmissionService["admitCall"]>[0];
}) {
  const {
    run,
    fixture,
    endpoint,
    pbxConfig,
    noticeUlaw,
    pairedDisclosureUlaw,
    noticeSha,
    pairedSha,
    syntheticRecording,
    database,
    voice,
    sessions,
    sessionService,
    capabilityService,
    admission,
    identity,
  } = params;

  const assetRoot = new URL(
    "../../../fixtures/voice-audio-e2e/",
    import.meta.url,
  );
  const { playbackAssets } = await validateCorpus(
    JSON.parse(readFileSync(new URL("manifest.json", assetRoot), "utf8")),
    { assetRoot },
  );
  const callerAsset = playbackAssets.find(
    (asset: { turn_id?: string; source_type?: string }) =>
      asset.turn_id === "utt_l01_01" && asset.source_type !== "noise_overlay",
  );
  if (!callerAsset) {
    throw new Error("Missing validated caller clip utt_l01_01");
  }
  const callerClip = {
    transcoded_sha256: callerAsset.transcoded.sha256,
    overlays: [],
  };

  const uaDir = mkdtempSync(join(tmpdir(), "gap1-real-pbx-ua-"));
  const sipCallId = `${randomUUID()}@gap1`;
  const clock = createRunClock();
  const callSource = createCallSource({
    caseId: "VA-B01",
    playbackIndex: indexPlaybackAssets(playbackAssets),
    callId: sipCallId,
    hashId: (domain: string, value: string) =>
      `${domain}:${createHash("sha256").update(String(value)).digest("hex").slice(0, 16)}`,
    clock,
    ua: { dial() {}, play() {}, hangup() {} },
  });
  const ariClient = new AriHttpClient({
    baseUrl: pbxConfig.ariBaseUrl,
    ariUsername: pbxConfig.ariUsername,
    ariPassword: pbxConfig.ariPassword,
  });

  const auth = new VoiceBookingAuthorizationService(voice);
  const guard = new VoiceCapabilityGuard(capabilityService, voice);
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

  let admitted!: Awaited<ReturnType<VoicePbxAdmissionService["admitCall"]>>;
  let sessionId = "";
  let legId = "";
  let apiCallId = "";
  let carrierChannelName = "";
  let carrierChannelId = "";
  let asteriskId = "";
  let consentSourceEventId = "";
  let bookingInput!: Omit<
    Parameters<ReturnType<typeof bindVoiceAudioReadback>["createdBooking"]>[0],
    "expectOffer"
  >;
  let dispatchWorkId = "";
  let orderId = "";
  let expectedScope!: RecordingScope;
  let boundCaptureId = "";
  let beforeHangup!: {
    workId: string;
    orderId: string;
    jobs: number;
    offers: number;
    tasks: number;
  };
  let disclosureWindow: { startMs: number; endMs: number } | undefined;
  const recorder = createSpikeRecorder(voice, admission);
  const store = recorder.client;
  let checkpoint!: Awaited<ReturnType<typeof recorder.checkpoint>>;
  const readback = bindVoiceAudioReadback(run, fixture);
  const runner = new VoiceCommandRunnerService(
    commands,
    orders,
    dispatch,
    undefined,
    undefined,
    recorder,
  );

  try {
    const pbxRun = await drivePbxPairedConsentCall({
      ariBaseUrl: pbxConfig.ariBaseUrl,
      ariUsername: pbxConfig.ariUsername,
      ariPassword: pbxConfig.ariPassword,
      app: pbxConfig.app,
      expectedDnis: fixture.dnis,
      directory: uaDir,
      callId: sipCallId,
      noticeUlaw,
      expectedDigit: "1",
      pairedDisclosureUlaw,
      callerClip,
      playbackAssets,
      assetRoot,
      clock,
      python: pbxConfig.python,
      onUaFrame: (frame: unknown) => callSource.observeUa(frame),
      async onStasisStart(start: {
        dnis: string;
        sipCallId: string;
        carrierChannelId: string;
        carrierChannelName: string;
        asteriskId: string;
      }) {
        carrierChannelId = start.carrierChannelId;
        carrierChannelName = start.carrierChannelName;
        asteriskId = start.asteriskId;
        expect(carrierChannelName).toMatch(/^PJSIP\/spike-endpoint-/);
        expect(start.sipCallId).toBe(sipCallId);
        expect(start.dnis).toBe(fixture.dnis);
        admitted = await admission.admitCall(identity, {
          providerAccountId: endpoint,
          dnis: start.dnis,
          providerCallId: start.carrierChannelId,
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
        if (!admitted.carrierLegId) {
          throw new Error("Admission did not create a spike carrier leg");
        }
        sessionId = admitted.sessionId;
        legId = admitted.carrierLegId;
        const session = await sessionService.getSession(sessionId);
        expect(session.providerCallId).toBe(carrierChannelId);
        apiCallId = session.callId;
        return {
          sessionId,
          carrierLegId: legId,
          apiCallId,
          recordingNotice: admitted.recordingNotice,
        };
      },
      async onNoticeAndConsent(ev: {
        isCurrent: () => boolean;
        notice: {
          sourceEventId: string;
          pbxEndedAt: string;
          playbackMarkerId: string;
          asteriskId: string;
        };
        pbxDtmf: {
          sourceEventId: string;
          occurredAt: string;
          digit: string;
          durationMs: number;
          asteriskId: string;
        };
      }) {
        const session = await sessionService.getSession(sessionId);
        const legStartedRow = await database.query<{
          started_at: Date | string;
        }>(`SELECT started_at FROM voice.call_leg WHERE leg_id = $1`, [legId]);
        const legStartedMs = new Date(
          legStartedRow.rows[0]!.started_at,
        ).getTime();
        const rawNoticeMs = Date.parse(ev.notice.pbxEndedAt);
        const rawConsentMs = Date.parse(ev.pbxDtmf.occurredAt);
        expect(rawNoticeMs).toBeGreaterThanOrEqual(legStartedMs);
        expect(rawConsentMs - ev.pbxDtmf.durationMs).toBeGreaterThan(
          rawNoticeMs,
        );
        consentSourceEventId = ev.pbxDtmf.sourceEventId;

        const noticeEvent = await sessionService.recordControlEvent({
          voiceSessionId: sessionId,
          legId,
          source: PBX_RECORDING_EVIDENCE_SOURCE,
          providerAccountId: endpoint,
          sourceEventId: ev.notice.sourceEventId,
          occurredAt: ev.notice.pbxEndedAt,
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
            asteriskId: ev.notice.asteriskId,
            completionSource: "provider_playback",
            outcome: "completed",
            playbackMarkerId: ev.notice.playbackMarkerId,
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
          occurredAt: ev.pbxDtmf.occurredAt,
          sequence: 2,
          mediaEpoch: 0,
          leaseEpoch: session.leaseEpoch,
          eventType: PBX_RECORDING_CONSENT,
          payload: {
            noticeSourceEventId: ev.notice.sourceEventId,
            digit: ev.pbxDtmf.digit,
            durationMs: ev.pbxDtmf.durationMs,
            asteriskId: ev.pbxDtmf.asteriskId,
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
        expectedScope = await recorder.attach(
          sessionId,
          legId,
          recordingAuthority,
          ev.isCurrent,
        );
        expect(expectedScope).toEqual({
          brandId: fixture.brandId,
          callId: apiCallId,
          legId,
          recordingId: createHash("sha256")
            .update(JSON.stringify([sessionId, legId]))
            .digest("hex"),
        });
        return expectedScope;
      },
      async onCaptureArmed(armed: {
        captureId: string;
        activeCursor: {
          sampleZeroUtc: string;
          committedSamples: number;
          prefixSha256: string;
        };
        disclosure: {
          captureId: string;
          carrierChannelId: string;
          carrierLegId: string;
          asteriskId: string;
          callId: string;
          startedAt: string;
          completedAt: string;
          audioSha256: string;
          heardSha256: string;
          coverageRatio: number;
          marker: string;
        };
      }) {
        expect(armed.captureId).not.toBe(expectedScope.recordingId);
        boundCaptureId = armed.captureId;
        const { disclosure } = armed;
        expect(disclosure).toMatchObject({
          captureId: armed.captureId,
          carrierChannelId,
          carrierLegId: legId,
          asteriskId,
          callId: sipCallId,
          audioSha256: pairedSha,
          coverageRatio: 1,
        });
        expect(disclosure.heardSha256).toMatch(/^[a-f0-9]{64}$/u);
        const committed = await ariClient.readPairedRecording(
          carrierChannelId,
          armed.captureId,
          AbortSignal.timeout(5000),
        );
        expect(committed.captureId).toBe(armed.captureId);
        expect(committed.carrierChannelId).toBe(carrierChannelId);
        expect(committed.utcStart).toBe(armed.activeCursor.sampleZeroUtc);
        expect(committed.endMs * 8).toBeGreaterThanOrEqual(
          armed.activeCursor.committedSamples,
        );
        disclosureWindow = matchPbxRecordedAudio(
          committed,
          pairedDisclosureUlaw,
          disclosure.startedAt,
          disclosure.completedAt,
        );
        if (!disclosureWindow)
          throw new Error("Missing exact active PBX disclosure");
        expect(disclosureWindow.endMs - disclosureWindow.startMs).toBe(
          pairedDisclosureUlaw.byteLength / 8,
        );
        // Change only the observed track. The approved asset and clocks
        // stay unchanged for both the half-second cut and the replacement.
        for (const replacement of [
          Buffer.alloc(8000),
          Buffer.from(ulawToPcm16Le(synthUlawTone(900, 500))),
        ]) {
          const outbound = Buffer.from(committed.outbound);
          replacement.copy(
            outbound,
            disclosureWindow.endMs * 16 - replacement.length,
          );
          expect(
            matchPbxRecordedAudio(
              { ...committed, outbound },
              pairedDisclosureUlaw,
              disclosure.startedAt,
              disclosure.completedAt,
            ),
          ).toBeUndefined();
        }
        const wrong = Buffer.from(pairedDisclosureUlaw);
        wrong.fill(0xff, 3200, 4800);
        expect(
          matchPbxRecordedAudio(
            committed,
            wrong,
            disclosure.startedAt,
            disclosure.completedAt,
          ),
        ).toBeUndefined();
        expect(
          matchPbxRecordedAudio(
            committed,
            pairedDisclosureUlaw,
            disclosure.startedAt,
            new Date(
              Date.parse(committed.utcStart) + disclosureWindow.endMs - 20,
            ).toISOString(),
          ),
        ).toBeUndefined();
        expect(
          await admission.verifyPairedRecordingDisclosure(
            admitted.lineCapability.claims,
            legId,
            {
              mediaEpoch: 0,
              consentSourceEventId,
              audioSha256: disclosure.audioSha256,
              disclosureTextVersion: syntheticRecording.disclosureTextVersion,
              captureStartedAt: armed.activeCursor.sampleZeroUtc,
              asteriskId,
            },
          ),
        ).toBe(true);
        const current = await voice.findSessionById(sessionId);
        if (
          !current ||
          current.providerCallId !== carrierChannelId ||
          (await voice.resolvePbxRecordingLeg(
            current,
            admitted.lineCapability.claims.servicePrincipalId,
            0,
          )) !== legId
        ) {
          throw new Error("Disclosure does not belong to the attached carrier");
        }
        const recorded = await sessionService.recordPbxDisclosureEvent(
          current.sessionVersion,
          {
            voiceSessionId: sessionId,
            legId,
            source: PBX_RECORDING_EVIDENCE_SOURCE,
            providerAccountId: endpoint,
            sourceEventId: `asterisk-recording-disclosure:${disclosure.marker}`,
            occurredAt: disclosure.completedAt,
            sequence: 3,
            mediaEpoch: 0,
            leaseEpoch: current.leaseEpoch,
            eventType: "recording_disclosure_completed",
            payload: {
              captureId: boundCaptureId,
              captureStartedAt: committed.utcStart,
              audioSha256: disclosure.audioSha256,
              disclosureTextVersion: syntheticRecording.disclosureTextVersion,
              consentSourceEventId,
              asteriskId,
              playbackMarkerId: disclosure.marker,
              completionSource: "provider_playback",
              outcome: "completed",
              recordingWindow: {
                ...disclosureWindow,
                timingSource: "provider",
                timingPrecision: "exact",
              },
            },
          },
        );
        expect(recorded).toMatchObject({
          applied: true,
          gap: false,
          appliedThroughSequence: 3,
        });
        const legEventRow = await database.query<{
          occurred_at: Date | string;
        }>(
          `SELECT occurred_at FROM voice.session_event WHERE source_event_id = $1`,
          [consentSourceEventId],
        );
        const storedConsentMs = new Date(
          legEventRow.rows[0]!.occurred_at,
        ).getTime();
        expect(
          await admission.verifyPairedRecordingDisclosure(
            admitted.lineCapability.claims,
            legId,
            {
              mediaEpoch: 0,
              consentSourceEventId,
              audioSha256: pairedSha,
              disclosureTextVersion: syntheticRecording.disclosureTextVersion,
              captureStartedAt: new Date(storedConsentMs - 10).toISOString(),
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
              captureStartedAt: new Date(storedConsentMs + 10).toISOString(),
              asteriskId,
            },
          ),
        ).toBe(false);
      },
      async onBeforeHangup(armed: { captureId: string }) {
        expect(armed.captureId).toBe(boundCaptureId);
        const session = await sessionService.getSession(sessionId);
        const headers = {
          authorization: `Bearer ${admitted.lineCapability.token}`,
        };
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
              new VoiceHandoffQueueService(
                new VoiceHandoffQueueRepository(database),
              ),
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
          const gateway = new VoiceToolGatewayService(
            guard,
            voice,
            auth,
            ports,
            {
              headers,
              deadline: Date.now() + 25_000,
              signal: new AbortController().signal,
            },
          );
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
        const scope = await voice.findResourceScopeById(
          session.resourceScopeId,
        );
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
            const armedPlayback =
              await confirmation.markProposalReadbackCompleted({
                voiceSessionId: sessionId,
                confirmationId,
                ...meta,
              });
            expect(armedPlayback).toBe(true);
            playback = { ...meta, armedAtInputEpoch: inputEpoch };
            return armedPlayback;
          },
        );
        if (!playback) throw new Error("Missing spike confirmation playback");
        // Use a fresh active prefix on the approved leg before any booking.
        const live = await ariClient.readPairedRecording(
          carrierChannelId,
          boundCaptureId,
          AbortSignal.timeout(8000),
        );
        checkpoint = await recorder.checkpoint(
          live,
          boundCaptureId,
          carrierChannelId,
        );
        const prefix = await database.query(
          `SELECT count(*)::int AS checkpoints,
        NOT EXISTS(SELECT 1 FROM voice.session_event WHERE event_type='call.ended') AS active,
        NOT EXISTS(SELECT 1 FROM voice.command_receipt WHERE action='create_owned_order') AS before_order
        FROM voice.recording_continuation_event WHERE voice_session_id=$1 AND event_kind='checkpoint'`,
          [sessionId],
        );
        expect(prefix.rows).toEqual([
          { checkpoints: 1, active: true, before_order: true },
        ]);
        const booked = await callTool(
          {
            name: "respond_to_confirmation",
            args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
          },
          answer,
        );
        orderId = String(booked.data.booking_ref);
        if (
          booked.outcome !== "ok" ||
          typeof booked.data.booking_ref !== "string"
        ) {
          throw new Error("Spike confirmed booking failed");
        }

        expect(expectedScope.callId).toBe(session.callId);
        expect(expectedScope.legId).toBe(legId);
        bookingInput = {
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
          ...bookingInput,
          expectOffer: false,
        });
        assertAwaitingFirstDispatch(awaiting);
        dispatchWorkId = awaiting.dispatchWorkId;

        const blockedDispatch = await runner.runOnce({
          supportedTypes: ["request_dispatch"],
        });
        expect(blockedDispatch).toMatchObject({
          workId: dispatchWorkId,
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
        }>(
          `SELECT status, last_error FROM voice.work_item WHERE work_id = $1`,
          [dispatchWorkId],
        );
        expect(pendingWorkRow.rows[0]?.status).toBe("pending");
        expect(
          pendingWorkRow.rows[0]?.last_error?.startsWith(
            VOICE_DISPATCH_WAITING_FOR_RECORDING_ERROR_PREFIX,
          ),
        ).toBe(true);
        expect(
          await verifyCheckpointIsolation(store, expectedScope, checkpoint),
        ).toBe(live.endMs);
        const stillWaiting = await readback.createdBooking({
          ...bookingInput,
          expectOffer: false,
        });
        expect(stillWaiting.dispatchJobs).toHaveLength(0);
        expect(stillWaiting.offers).toHaveLength(0);
        expect(stillWaiting.driverTasks).toHaveLength(0);
        beforeHangup = {
          workId: stillWaiting.dispatchWorkId,
          orderId,
          jobs: stillWaiting.dispatchJobs.length,
          offers: stillWaiting.offers.length,
          tasks: stillWaiting.driverTasks.length,
        };
        expect(beforeHangup.workId).toBe(dispatchWorkId);
      },
    });

    // Finding 2: `call-source.mjs` never saw `dtmf_sent` or any unknown UA frame.
    expect(callSource.diagnostics().failure).toBeNull();
    // Finding 3: Real PBX same-call verification must succeed with zero reasons.
    expect(pbxRun.verification.ok).toBe(true);
    expect(pbxRun.dnis).toBe(fixture.dnis);
    expect(pbxRun.rtpDirections).toEqual(
      expect.arrayContaining(["ua_to_pbx_rtp", "pbx_to_ua_rtp"]),
    );
    expect(pbxRun.recordingId).toBe(expectedScope.recordingId);
    expect(pbxRun.captureId).toBe(boundCaptureId);
    expect(pbxRun.verification.summary).toMatchObject({
      captureId: boundCaptureId,
      recordingId: expectedScope.recordingId,
      callId: sipCallId,
      carrierChannelId,
      carrierLegId: legId,
      asteriskId,
    });
    expect(pbxRun.verification.reasons).toEqual([]);
    expect(pbxRun.notice.coverageRatio).toBe(1);
    expect(pbxRun.sentDtmfCount).toBe(1);
    expect(pbxRun.receivedDtmfCount).toBe(1);
    const consentEvents = await database.query<{
      leg_id: string;
      provider_account_id: string;
      source_event_id: string;
      occurred_at: Date;
    }>(
      `SELECT leg_id, provider_account_id, source_event_id, occurred_at
         FROM voice.session_event
        WHERE voice_session_id = $1 AND event_type = $2`,
      [sessionId, PBX_RECORDING_CONSENT],
    );
    expect(consentEvents.rows).toEqual([
      {
        leg_id: legId,
        provider_account_id: endpoint,
        source_event_id: pbxRun.pbxDtmf.sourceEventId,
        occurred_at: new Date(pbxRun.pbxDtmf.occurredAt),
      },
    ]);

    // Independently verify using the production Worker AriHttpClient + pbx-paired-pcm.ts.
    const workerFinal = await ariClient.readFinalPairedRecording(
      pbxRun.carrierChannelId,
      pbxRun.captureId,
      pbxRun.stasisEnd.occurredAt,
      AbortSignal.timeout(12_000),
    );
    const parsedCursor = parsePbxPairedCaptureCursor(
      pbxRun.terminalCursorJson,
      pbxRun.carrierChannelId,
      pbxRun.captureId,
      "terminal",
    );
    expect(parsedCursor).not.toBeNull();
    // The final spool must extend the exact prefix observed while this leg
    // was still in the bridge, including the recording's sample-zero clock.
    const active = pbxRun.activeCursor;
    expect(parsedCursor!.sampleZeroUtc).toBe(active.sampleZeroUtc);
    expect(
      parsedCursor!.terminalCutoff!.carrierEndSample,
    ).toBeGreaterThanOrEqual(active.committedSamples);
    expect(
      decodePbxPairedCapture(
        pbxRun.rawPcmBytes.subarray(0, pairedCaptureBytes(active)),
        active,
      ),
    ).not.toBeNull();
    const decoded = decodePbxPairedCapture(pbxRun.rawPcmBytes, parsedCursor!);
    expect(decoded).not.toBeNull();
    const cut = cutPbxPairedCaptureAtStasisEnd(
      decoded!,
      pbxRun.stasisEnd.occurredAt,
    );
    expect(cut).not.toBeNull();
    expect(workerFinal.captureId).toBe(cut!.captureId);
    expect(workerFinal.carrierChannelId).toBe(cut!.carrierChannelId);
    expect(workerFinal.endMs).toBe(cut!.endMs);
    expect(workerFinal.utcStart).toBe(cut!.utcStart);
    expect(workerFinal.utcEnd).toBe(cut!.utcEnd);
    expect(Buffer.from(workerFinal.inbound)).toEqual(Buffer.from(cut!.inbound));
    expect(Buffer.from(workerFinal.outbound)).toEqual(
      Buffer.from(cut!.outbound),
    );
    expect(workerFinal.inbound.byteLength).toBe(workerFinal.endMs * 16);
    expect(workerFinal.outbound.byteLength).toBe(workerFinal.endMs * 16);
    expect(pcm16Rms(workerFinal.inbound)).toBeGreaterThan(0);
    expect(pcm16Rms(workerFinal.outbound)).toBeGreaterThan(0);
    const inboundPcmSha256 = createHash("sha256")
      .update(workerFinal.inbound)
      .digest("hex");
    const outboundPcmSha256 = createHash("sha256")
      .update(workerFinal.outbound)
      .digest("hex");
    expect(inboundPcmSha256).not.toBe(outboundPcmSha256);

    expect(workerFinal.startMs).toBe(0);
    expect(disclosureWindow).toBeDefined();
    expect(
      matchPbxRecordedAudio(
        workerFinal,
        pairedDisclosureUlaw,
        pbxRun.disclosure.startedAt,
        pbxRun.disclosure.completedAt,
      ),
    ).toEqual(disclosureWindow);
    verifyPairedDirections(
      workerFinal,
      {
        ulaw: readFileSync(new URL(callerAsset.transcoded.location, assetRoot)),
        sha256: callerClip.transcoded_sha256,
      },
      { ulaw: pairedDisclosureUlaw, sha256: pairedSha },
    );

    const current = await sessionService.getSession(sessionId);
    const closeAtIso = pbxRun.stasisEnd.occurredAt;
    const close = {
      voiceSessionId: sessionId,
      expectedSessionVersion: current.sessionVersion,
      expectedLeaseEpoch: current.leaseEpoch,
      pbxCarrierLegId: legId,
      recordingId: expectedScope.recordingId,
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
    const ended = await database.query<{ event_id: string }>(
      "SELECT event_id FROM voice.session_event WHERE voice_session_id=$1 AND event_type='call.ended' AND source_event_id=$2 AND occurred_at=$3",
      [sessionId, close.closeEvent.sourceEventId, closeAtIso],
    );
    expect(ended.rows).toHaveLength(1);
    expect(workerFinal.captureId).toBe(boundCaptureId);
    await recorder.publish(workerFinal);

    await expect(
      admission.issueFinalizeAuthority(sessionId, {
        ...expectedScope,
        recordingId: pbxRun.captureId,
      }),
    ).rejects.toMatchObject({
      code: "VOICE_PBX_RECORDING_ADMISSION_UNAVAILABLE",
    });
    await expect(
      admission.issueFinalizeAuthority(sessionId, {
        ...expectedScope,
        legId: randomUUID(),
      }),
    ).rejects.toMatchObject({
      code: "VOICE_PBX_RECORDING_ADMISSION_UNAVAILABLE",
    });

    // Exercise the queue's normal retry path against this call's own
    // immutable checkpoint. No test clock, direct status change, or reseed.
    const ref = checkpoint;
    const readVersion = store.getObjectVersion.bind(store);
    let failures = 0;
    const outage = vi
      .spyOn(store, "getObjectVersion")
      .mockImplementation(async (key, version) => {
        if (key === ref.objectKey && version === ref.objectVersion) {
          failures += 1;
          throw new Error("Checkpoint version temporarily unavailable");
        }
        return readVersion(key, version);
      });
    const firstAttempt = await runner
      .runOnce({ supportedTypes: ["finalize_recording"] })
      .finally(() => outage.mockRestore());
    expect(failures).toBeGreaterThan(0);
    // The Worker's formal finalize was entered once and itself refused the
    // unreadable checkpoint: no finalized journal event, no CRM binding.
    expect(recorder.finalizeStats()).toEqual({ entered: 1, rejected: 1 });
    expect(await recorder.finalizedCount(sessionId, expectedScope)).toBe(0);
    const unbound = await database.query(
      `SELECT 1 FROM crm.phase1_call_sessions WHERE call_id=$1 AND voice_session_id=$2
         AND (record->>'recordingState') IS DISTINCT FROM 'bound' AND (record->>'recordingEvidenceRef') IS NULL`,
      [apiCallId, sessionId],
    );
    expect(unbound.rows).toHaveLength(1);
    expect(firstAttempt).toMatchObject({
      workType: "finalize_recording",
      success: false,
    });
    expect(firstAttempt?.error).toContain("Recording manifest unreadable");
    expect(recorder.verified()).toBeUndefined();
    const held = await database.query<{
      retry_ms: number;
      waiting_error: string;
    }>(
      `SELECT GREATEST(0,CEIL(EXTRACT(EPOCH FROM (f.run_after - clock_timestamp()))*1000))::int AS retry_ms,
       d.last_error AS waiting_error
       FROM voice.work_item f
       JOIN voice.work_item d ON f.voice_session_id=d.voice_session_id
       JOIN crm.phase1_call_sessions c ON c.voice_session_id=f.voice_session_id
       WHERE f.voice_session_id=$1 AND c.call_id=$2
         AND f.work_id=$3 AND f.work_type='finalize_recording' AND f.status='pending' AND f.attempt=1
         AND d.work_id=$4 AND d.work_type='request_dispatch' AND d.status='pending'
         AND (c.record->>'recordingState') IS DISTINCT FROM 'bound'
         AND (c.record->>'recordingEvidenceRef') IS NULL
         AND EXISTS(SELECT 1 FROM ops.phase1_owned_orders WHERE order_id=$5)
         AND NOT EXISTS(SELECT 1 FROM ops.phase1_dispatch_jobs WHERE order_id=$5)
         AND NOT EXISTS(SELECT 1 FROM ops.phase1_dispatch_assignments WHERE order_id=$5)
         AND NOT EXISTS(SELECT 1 FROM ops.phase1_driver_tasks WHERE order_id=$5)`,
      [sessionId, apiCallId, firstAttempt!.workId, dispatchWorkId, orderId],
    );
    expect(held.rows).toHaveLength(1);
    expect(
      held.rows[0]!.waiting_error.startsWith(
        VOICE_DISPATCH_WAITING_FOR_RECORDING_ERROR_PREFIX,
      ),
    ).toBe(true);
    const retryMs = held.rows[0]!.retry_ms;
    expect(
      Number.isSafeInteger(retryMs) && retryMs >= 0 && retryMs <= 2000,
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, retryMs + 5));
    const finalized = await runner.runOnce({
      supportedTypes: ["finalize_recording"],
    });
    expect(finalized).toMatchObject({
      workType: "finalize_recording",
      success: true,
    });
    expect(finalized?.workId).toBe(firstAttempt!.workId);
    const retried = await database.query(
      "SELECT attempt, status FROM voice.work_item WHERE voice_session_id=$1 AND work_type='finalize_recording' AND work_id=$2",
      [sessionId, firstAttempt!.workId],
    );
    expect(retried.rows).toEqual([{ attempt: 2, status: "completed" }]);
    const verified = recorder.verified();
    if (!verified) throw new Error("No verified paired archive");
    const { receipt: again, evidence: firstEvidence } = verified;
    const versions = store.size;
    const replay = await recorder.finalizeRecording({
      voiceSessionId: sessionId,
      scope: expectedScope,
    });
    expect(replay).toStrictEqual(again);
    expect(recorder.verified()).toStrictEqual(verified);
    expect(store.size).toBe(versions);
    expect(firstEvidence.terminalMs).toBe(workerFinal.endMs);
    const binding = await database.query(
      `SELECT (record->>'recordingEvidenceRef')=$2 AS manifest,
      (record->>'recordingId')=$3 AS recording, (record->>'recordingState')='bound' AS bound
      FROM crm.phase1_call_sessions WHERE call_id=$1 AND voice_session_id=$4`,
      [
        apiCallId,
        again.manifestRef.objectKey,
        expectedScope.recordingId,
        sessionId,
      ],
    );
    expect(binding.rows).toEqual([
      { manifest: true, recording: true, bound: true },
    ]);
    const wokenWorkRow = await database.query<{
      status: string;
      last_error: string | null;
      due: boolean;
    }>(
      `SELECT status, last_error, (run_after <= now()) AS due
         FROM voice.work_item WHERE work_id = $1`,
      [dispatchWorkId],
    );
    expect(wokenWorkRow.rows).toEqual([
      { status: "pending", last_error: null, due: true },
    ]);

    const dispatched = await runner.runOnce({
      supportedTypes: ["request_dispatch"],
    });
    const offer = dispatched?.result as
      | AutonomousDispatchOfferResult
      | undefined;
    expect(dispatched).toMatchObject({
      workId: dispatchWorkId,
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
      throw new Error(
        "Expected a new offer after real PBX same-call recording finalized",
      );
    }

    const completed = await readback.createdBooking({
      ...bookingInput,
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
    expect(orderRow.rows[0]?.record.recordingId).toBe(
      expectedScope.recordingId,
    );
    expect(orderRow.rows[0]?.record.complianceFlags).toContain(
      "recording_bound",
    );
    expect(
      await sessionService.closeSessionWithFinalizeRecording(close),
    ).toMatchObject({ deduped: true, workItemEnqueued: false });

    return {
      mode: "real_pbx_same_call" as const,
      archive: {
        ...firstEvidence,
        decisionSource: "synthetic_tool_input",
        unavailableReads: failures,
        retryAttempts: retried.rows[0]!.attempt,
        heldForCheckpoint: true,
        manifestChecksum: again.manifestRef.checksum,
        checkpointChecksum: checkpoint.checksum,
      },
      lineBindingId: admitted.lineBindingId,
      dnisSha256: createHash("sha256").update(pbxRun.dnis).digest("hex"),
      rtpDirections: pbxRun.rtpDirections,
      beforeHangup,
      disclosureWindow,
      disclosureMarkerId: pbxRun.disclosure.marker,
      closureEventId: ended.rows[0]!.event_id,
      recordingEvents: (
        await voice.readRecordingContinuation(sessionId, expectedScope)
      ).map((e) => e.kind),
      boundRecordingId: orderRow.rows[0]!.record.recordingId,
      asteriskEvidence: true,
      providerAccountId: endpoint,
      recordingEligible: true,
      pairedDisclosureVerified: true,
      blockedBeforeHangup: true,
      callSourceFailure: null,
      sipCallId,
      apiCallId,
      sessionId,
      carrierChannelId,
      carrierChannelName,
      carrierLegId: legId,
      asteriskId,
      captureId: pbxRun.captureId,
      recordingId: expectedScope.recordingId,
      orderId,
      dispatchWorkId,
      dispatchJobId: offer.dispatchJobId,
      noticeCorrelation: pbxRun.notice.correlation,
      noticeHeadCorrelation: pbxRun.notice.headCorrelation,
      noticeTailCorrelation: pbxRun.notice.tailCorrelation,
      noticeExpectedMs: pbxRun.notice.expectedDurationMs,
      noticeHeardMs: pbxRun.notice.heardDurationMs,
      noticeCoverageRatio: pbxRun.notice.coverageRatio,
      dtmfSentCount: pbxRun.sentDtmfCount,
      dtmfReceivedCount: pbxRun.receivedDtmfCount,
      dtmfConsentEventCount: consentEvents.rows.length,
      dtmfDigit: pbxRun.pbxDtmf.digit,
      dtmfDurationMs: pbxRun.pbxDtmf.durationMs,
      dtmfAfterSpeechId: pbxRun.dtmfSent.afterSpeechId,
      dtmfAfterNoticeMs:
        Date.parse(pbxRun.pbxDtmf.occurredAt) -
        pbxRun.pbxDtmf.durationMs -
        Date.parse(pbxRun.notice.pbxEndedAt),
      pairedDisclosureMs: disclosureWindow!.endMs - disclosureWindow!.startMs,
      pairedHeardCoverage: pbxRun.disclosure.coverageRatio,
      pairedCaptureEndMs: workerFinal.endMs,
      activeSamples: active.committedSamples,
      activePrefixSha256: active.prefixSha256,
      pairedCaptureUtcStart: workerFinal.utcStart,
      pairedCaptureUtcEnd: workerFinal.utcEnd,
      stasisEndAt: workerFinal.stasisEndAt,
      prefixSha256: parsedCursor!.prefixSha256,
      inboundPcmSha256,
      outboundPcmSha256,
      dispatchJobCount: completed.dispatchJobs.length,
      offerCount: completed.offers.length,
      driverTaskCount: completed.driverTasks.length,
    };
  } finally {
    recorder.close();
    rmSync(uaDir, { recursive: true, force: true });
  }
}
