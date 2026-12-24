import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceCapabilityService } from "../../../../apps/api/src/common/auth";
import { VoiceHandoffQueueRepository } from "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { RegulatoryRegistryRepository } from "../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.repository";
import { ServiceAreaRepository } from "../../../../apps/api/src/modules/service-area/service-area.repository";
import { ServiceAreaService } from "../../../../apps/api/src/modules/service-area/service-area.service";
import { VoiceBookingRepository } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceHandoffService } from "../../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceLineScopeService } from "../../../../apps/api/src/modules/voice-booking/voice-line-scope.service";
import { VoicePbxAdmissionService } from "../../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";
import { VoiceSessionRepository } from "../../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../../apps/api/src/modules/voice-booking/voice-session.service";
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
import { bindVoiceAudioReadback } from "./readback";
import { seedVoiceAudioRun, type VoiceAudioFixture } from "./run-fixture";

const { Pool } = createRequire(
  new URL("../../../../apps/api/package.json", import.meta.url),
)("pg") as typeof import("pg");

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
          return {
            schema: primary.schema,
            crossRunDenied: true,
            failedPeerRemoved: true,
            lookupFailureRemoved: true,
            survivingRunUnchanged: true,
            faultStore,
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
  const { sessionId } = await admission.admitCall(identity, facts);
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
