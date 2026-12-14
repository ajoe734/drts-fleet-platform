import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { DatabaseService } from "../../../../apps/api/src/common/db";
import type { VoiceAudioDatabaseRun } from "./postgres-run";
import { bindVoiceAudioReadback } from "./readback";
import type { VoiceAudioFixture } from "./run-fixture";

describe("PBX handoff readback (offline PG row boundary)", () => {
  const tenantId = randomUUID();
  const fixture: VoiceAudioFixture = {
    runId: "run",
    tenantId,
    scopeId: tenantId,
    queueId: "queue",
    serviceAreaId: "area",
    areaCode: "area",
    driverId: "driver",
    vehicleId: "vehicle",
    agentEndpoint: "endpoint",
    pickup: { lat: 24.92, lng: 121.23 },
    dropoff: { lat: 24.921, lng: 121.231 },
    providerAccountId: "provider",
    brandId: "brand",
    lineBindingId: "line",
    routeProfileId: randomUUID(),
    routeProfileVersion: 1,
    dnis: "700000",
    agentId: "agent",
    handoffQueueTarget: "ops-default-queue",
  };
  const stamp = new Date("2026-12-12T00:00:00Z");
  const observed = {
    sessionId: "session",
    handoffId: "handoff",
    initialLease: 1,
    phase: "connecting",
    lease: 3,
  } as const;
  const bridged = {
    control_owner: "human",
    lease_epoch: 3,
    conversation_mode: "connecting",
    dialog_state: "human_controlled",
  };
  const takeover = {
    control_owner: "coordinator",
    lease_epoch: 2,
    conversation_mode: "connecting",
    dialog_state: "handoff_pending",
  };
  const bridging = { queue_status: "bridging", handoff_status: "connecting" };
  const ack = { media_ack_at: stamp, media_ack_version: 1 };
  const acknowledged = {
    ...observed,
    phase: "acknowledged",
    mediaAckVersion: 1,
  } as const;

  // Feed raw rows through the production session, line, scope and queue mappers.
  function read(session = bridged, item: Record<string, unknown> = {}) {
    const identity = {
      voice_session_id: observed.sessionId,
      call_id: "call",
      resource_scope_id: fixture.scopeId,
      updated_at: stamp,
    };
    const line = {
      line_binding_id: fixture.lineBindingId,
      provider_account_id: fixture.providerAccountId,
      brand_id: fixture.brandId,
      dnis: fixture.dnis,
      enabled: true,
    };
    const scope = {
      scope_id: fixture.scopeId,
      brand_id: fixture.brandId,
      status: "active",
    };
    const rows = {
      session: {
        ...identity,
        line_binding_id: fixture.lineBindingId,
        provider_account_id: fixture.providerAccountId,
        created_at: stamp,
        route_profile_id: fixture.routeProfileId,
        route_profile_version: fixture.routeProfileVersion,
        media_state: "active",
        session_version: 5,
        ...session,
      },
      line_binding: line,
      resource_scope: scope,
      handoff: {
        ...identity,
        handoff_id: observed.handoffId,
        target_kind: "human_queue",
        target: fixture.handoffQueueTarget,
        agent_id: fixture.agentId,
        enqueued_at: stamp,
        queue_status: "connected",
        handoff_status: "connected",
        rebound_lease_epoch: 2,
        media_ack_at: null,
        media_ack_version: null,
        ...item,
      },
    };
    const query = async (sql: string) => {
      if (/^(BEGIN|SET TRANSACTION|ROLLBACK|COMMIT)/.test(sql))
        return { rows: [] };
      const table = /FROM voice\.(\w+)/.exec(sql)?.[1];
      if (!table || !Object.hasOwn(rows, table))
        throw new Error("Unexpected readback query");
      return { rows: [rows[table as keyof typeof rows]] };
    };
    const pool = {
      connect: vi.fn().mockResolvedValue({ query, release: vi.fn() }),
    } as unknown as Pool;
    const run = {
      runId: fixture.runId,
      database: new DatabaseService(pool),
    } as VoiceAudioDatabaseRun;
    return bindVoiceAudioReadback(run, fixture).handoff;
  }

  it("preserves AI ownership and the original lease while queued", async () => {
    const waiting = {
      control_owner: "ai",
      lease_epoch: observed.initialLease,
      conversation_mode: "handoff_wait",
      dialog_state: "handoff_wait",
    };
    const queued = {
      queue_status: "queued",
      handoff_status: "queued",
      agent_id: null,
      rebound_lease_epoch: null,
    };
    const input = {
      ...observed,
      phase: "queued",
      lease: observed.initialLease,
    } as const;
    await expect(read(waiting, queued)(input)).resolves.toMatchObject({
      owner: "ai",
      publicStatus: "queued",
      reboundLease: null,
    });
    await expect(read(waiting, { ...queued, ...ack })(input)).rejects.toThrow(
      "Handoff",
    );
  });

  it("keeps coordinator takeover and the completed PBX bridge connecting until ACK", async () => {
    await expect(
      read(takeover, bridging)({ ...observed, lease: 2 }),
    ).resolves.toMatchObject({
      owner: "coordinator",
      queueStatus: "bridging",
      publicStatus: "connecting",
      reboundLease: 2,
    });
    await expect(read()(observed)).resolves.toMatchObject({
      owner: "human",
      queueStatus: "connected",
      publicStatus: "connecting",
      reboundLease: 2,
      mediaAckAt: null,
      mediaAckVersion: null,
    });
    await expect(
      read({ ...bridged, conversation_mode: "human" }, ack)(acknowledged),
    ).resolves.toMatchObject({
      owner: "human",
      publicStatus: "connected",
      mediaAckVersion: 1,
    });
  });

  it.each([
    {
      fault: "wrong owner",
      session: { ...bridged, control_owner: "coordinator" },
    },
    {
      fault: "premature human mode",
      session: { ...bridged, conversation_mode: "human" },
    },
    { fault: "unfinished bridge", item: bridging },
    {
      fault: "stale stored handoff status",
      item: { handoff_status: "connecting" },
    },
    { fault: "wrong rebound lease", item: { rebound_lease_epoch: 3 } },
    { fault: "wrong agent", item: { agent_id: "another" } },
    { fault: "foreign scope", item: { resource_scope_id: "another" } },
    { fault: "early ACK time", item: { media_ack_at: stamp } },
    { fault: "early ACK version", item: { media_ack_version: 1 } },
  ])("rejects a pre-ACK bridge with $fault", async ({ session, item }) => {
    await expect(read(session, item)(observed)).rejects.toThrow("Handoff");
  });

  it("rejects early ACK at takeover, stale owner leases and incomplete or mismatched ACKs", async () => {
    await expect(
      read(takeover, { ...bridging, ...ack })({ ...observed, lease: 2 }),
    ).rejects.toThrow("Handoff");
    await expect(read()({ ...observed, lease: 2 })).rejects.toThrow("lease");
    await expect(read()(acknowledged)).rejects.toThrow("media ACK");
    const human = { ...bridged, conversation_mode: "human" };
    await expect(
      read(human, { media_ack_at: stamp })(acknowledged),
    ).rejects.toThrow("media ACK");
    await expect(
      read(human, ack)({ ...acknowledged, mediaAckVersion: 2 }),
    ).rejects.toThrow("media ACK");
    await expect(
      read({ ...human, control_owner: "coordinator" }, ack)(acknowledged),
    ).rejects.toThrow("media ACK");
    await expect(
      read(human, { ...ack, rebound_lease_epoch: 3 })(acknowledged),
    ).rejects.toThrow("media ACK");
  });
});
