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
import { verifyBooking } from "./booking-probe";
import {
  withVoiceAudioDatabase,
  type VoiceAudioDatabaseRun,
} from "./postgres-run";
import { bindVoiceAudioReadback } from "./readback";
import { seedVoiceAudioRun, type VoiceAudioFixture } from "./run-fixture";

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

          const stopPeer = new Error("Synthetic failure after peer checks");
          let peerName: string | undefined;
          let handoff: Awaited<ReturnType<typeof verifyHandoff>> | undefined;
          await expect(
            withVoiceAudioDatabase(process.env, async (peer) => {
              peerName = `voice_audio_${peer.runId.replaceAll("-", "")}`;
              const foreign = await seedVoiceAudioRun(peer);
              expect(peer.schema).toEqual(primary.schema);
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
  const { Pool } = createRequire(
    new URL("../../../../apps/api/package.json", import.meta.url),
  )("pg") as typeof import("pg");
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
