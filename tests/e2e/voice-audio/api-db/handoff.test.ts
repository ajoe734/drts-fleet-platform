import { describe, expect, it, vi } from "vitest";
import type { VoiceAudioDatabaseRun } from "./postgres-run";
import { bindVoiceAudioReadback } from "./readback";
import type { VoiceAudioFixture } from "./run-fixture";

describe("PBX handoff readback (offline PG row boundary)", () => {
  const fixture = {
    runId: "run",
    scopeId: "scope",
    providerAccountId: "provider",
    brandId: "brand",
    lineBindingId: "line",
    routeProfileId: "route",
    routeProfileVersion: 1,
    dnis: "700000",
    agentId: "agent",
    handoffQueueTarget: "ops-default-queue",
  } as VoiceAudioFixture;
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
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] }) // SET TRANSACTION
      .mockResolvedValueOnce({
        rows: [
          {
            ...identity,
            ...line,
            created_at: stamp,
            route_profile_id: fixture.routeProfileId,
            route_profile_version: fixture.routeProfileVersion,
            media_state: "active",
            session_version: 5,
            ...session,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [line] })
      .mockResolvedValueOnce({ rows: [scope] })
      .mockResolvedValueOnce({
        rows: [
          {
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
        ],
      });
    const database = {
      isEnabled: () => true,
      query,
      withTransaction: async (
        work: (tx: { query: typeof query }) => Promise<unknown>,
      ) => work({ query }),
    };
    const run = { runId: fixture.runId, database } as VoiceAudioDatabaseRun;
    return bindVoiceAudioReadback(run, fixture).handoff;
  }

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
  });
});
