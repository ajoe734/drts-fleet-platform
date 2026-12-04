import { describe, expect, it, vi } from "vitest";

import { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

import { VoiceHandoffQueueRepository } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { CallcenterService } from "../../../apps/api/src/modules/callcenter/callcenter.service";
import { CallcenterController } from "../../../apps/api/src/modules/callcenter/callcenter.controller";
import { CallcenterRepository } from "../../../apps/api/src/modules/callcenter/callcenter.repository";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";

describe("UV-PBX-003: durable confirmation uses one repository transaction", () => {
  function transactionFixture(
    failQueueUpdate = false,
    connected = false,
    assigned = false,
    bridgeAttempts = 2,
  ) {
    const time = "2026-05-01T12:00:00Z";
    let session = {
      voice_session_id: "session-1",
      call_id: "call-1",
      provider_call_id: "carrier-1",
      route_profile_version: 7,
      resource_scope_id: "scope-1",
      dialog_state: connected ? "human_controlled" : "handoff_pending",
      control_owner: connected ? "human" : "handoff",
      media_state: "active",
      session_version: 8,
      lease_epoch: 3,
      created_at: time,
      updated_at: time,
      recording_state: "pending",
      last_applied_control_sequence: 5,
      provider_account_id: "fixture-pbx",
      input_epoch: 1,
    };
    let handoff = {
      handoff_id: "handoff-1",
      voice_session_id: session.voice_session_id,
      call_id: session.call_id,
      resource_scope_id: session.resource_scope_id,
      agent_id: "agent-1" as string | null,
      bridge_attempts: bridgeAttempts,
      queue_status: connected
        ? "connected"
        : assigned
          ? "assigned"
          : "bridging",
      summary: null as unknown,
      last_error: null as string | null,
      enqueued_at: time,
      updated_at: time,
      redispatch_count: 0,
    };
    let pendingSession = { ...session };
    let pendingHandoff = { ...handoff };
    let open = false;
    let closeEvents = 0;
    let recordingWork = 0;
    let pendingCloseEvents = 0;
    let pendingRecordingWork = 0;
    let carrierEndedAt: string | null = null;
    let pendingCarrierEndedAt: string | null = null;
    const carrierLegId = "77777777-7777-4777-8777-777777777777";
    const ledger: string[] = [];
    const client = {
      release: vi.fn(),
      query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
        const text = sql.trim();
        if (text === "BEGIN") {
          open = true;
          pendingSession = { ...session };
          pendingHandoff = { ...handoff };
          pendingCloseEvents = closeEvents;
          pendingRecordingWork = recordingWork;
          pendingCarrierEndedAt = carrierEndedAt;
          ledger.push("begin");
          return { rows: [] };
        }
        if (!open)
          throw new Error("Transaction query issued outside BEGIN/COMMIT");
        if (text.startsWith("SET LOCAL")) return { rows: [] };
        if (text.startsWith("SELECT * FROM voice.handoff")) {
          expect(text).toMatch(/FOR UPDATE$/);
          ledger.push("lock handoff");
          return { rows: [pendingHandoff] };
        }
        if (text.startsWith("SELECT * FROM voice.session")) {
          if (text.endsWith("FOR UPDATE")) ledger.push("lock session");
          else {
            expect(
              ledger.at(-1) === "read carrier leg"
                ? ledger.at(-2)
                : ledger.at(-1),
            ).toBe("lock session");
            ledger.push("read locked session");
          }
          return { rows: [pendingSession] };
        }
        if (text.startsWith("SELECT leg_id FROM voice.call_leg")) {
          expect(values).toEqual(["session-1", "fixture-pbx", "carrier-1"]);
          ledger.push("read carrier leg");
          return {
            rows: pendingCarrierEndedAt ? [] : [{ leg_id: carrierLegId }],
          };
        }
        if (text.startsWith("UPDATE voice.call_leg")) {
          expect(text).toContain(
            "AND leg_role = 'inbound_carrier' AND ended_at IS NULL",
          );
          expect(values.slice(0, 4)).toEqual([
            carrierLegId,
            "session-1",
            "fixture-pbx",
            "carrier-1",
          ]);
          expect(pendingCarrierEndedAt).toBeNull();
          pendingCarrierEndedAt = String(values[4]);
          ledger.push("end carrier leg");
          return { rows: [{ leg_id: carrierLegId }] };
        }
        if (text.startsWith("SELECT s.call_id, scope.brand_id")) {
          return {
            rows: [
              {
                call_id: "call-1",
                brand_id: "fixture-brand",
                bound_order_id: null,
              },
            ],
          };
        }
        if (text.startsWith("SELECT * FROM voice.resource_scope")) {
          ledger.push("read resource scope");
          return {
            rows: [
              {
                scope_id: "scope-1",
                brand_id: "fixture-brand",
                status: "active",
              },
            ],
          };
        }
        if (text.startsWith("SELECT se.media_epoch"))
          return { rows: [{ epoch: 2 }] };
        if (text.startsWith("INSERT INTO voice.session_event")) {
          expect(values[10]).toBe("call.ended");
          expect(values[1]).toBe(pendingCarrierEndedAt ? carrierLegId : null);
          ledger.push("queue close event");
          pendingCloseEvents++;
          return { rows: [] };
        }
        if (text.startsWith("INSERT INTO voice.work_item")) {
          expect(values[1]).toBe("finalize_recording:ai:session-1");
          ledger.push("queue recording work");
          pendingRecordingWork++;
          return { rows: [] };
        }
        if (text.startsWith("UPDATE voice.session")) {
          ledger.push("update session");
          if (values[2] === "closed") {
            expect(values.slice(0, 6)).toEqual([
              "session-1",
              pendingSession.session_version,
              "closed",
              "ended",
              null,
              null,
            ]);
            pendingSession = {
              ...pendingSession,
              dialog_state: "closed",
              media_state: "ended",
              session_version: pendingSession.session_version + 1,
            };
          } else if (values[2] === "handoff_pending") {
            expect(values.slice(0, 6)).toEqual([
              "session-1",
              9,
              "handoff_pending",
              null,
              "handoff",
              5,
            ]);
            pendingSession = {
              ...pendingSession,
              control_owner: "handoff",
              dialog_state: "handoff_pending",
              session_version: 10,
              lease_epoch: 5,
            };
          } else {
            expect(values.slice(0, 6)).toEqual([
              "session-1",
              8,
              "human_controlled",
              null,
              "human",
              4,
            ]);
            pendingSession = {
              ...pendingSession,
              control_owner: "human",
              dialog_state: "human_controlled",
              session_version: 9,
              lease_epoch: 4,
            };
          }
          return { rows: [pendingSession] };
        }
        if (text.startsWith("UPDATE voice.handoff")) {
          ledger.push("update handoff");
          if (values[2] === "queued") {
            expect(values.slice(0, 4)).toEqual([
              "handoff-1",
              "queued",
              "queued",
              null,
            ]);
            pendingHandoff = {
              ...pendingHandoff,
              queue_status: "queued",
              agent_id: null,
              redispatch_count: 1,
              summary: JSON.parse(String(values[8])),
            };
            return { rows: [pendingHandoff] };
          }
          if (values[2] === "unanswered") {
            expect(values.slice(0, 4)).toEqual([
              "handoff-1",
              "queued",
              "unanswered",
              "agent-1",
            ]);
            pendingHandoff = {
              ...pendingHandoff,
              queue_status: "unanswered",
              last_error: String(values[7]),
            };
            return { rows: [pendingHandoff] };
          }
          if (values[2] === "bridging") {
            expect(values.slice(0, 4)).toEqual([
              "handoff-1",
              "claimed",
              "bridging",
              "agent-1",
            ]);
            expect(values[6]).toBe(
              pendingHandoff.bridge_attempts +
                (pendingHandoff.queue_status === "assigned" ? 1 : 0),
            );
            pendingHandoff = {
              ...pendingHandoff,
              queue_status: "bridging",
              bridge_attempts: Number(values[6]),
              summary: JSON.parse(String(values[8])),
            };
            return { rows: [pendingHandoff] };
          }
          const callerDropped = values[2] === "caller_dropped";
          expect(values.slice(0, 4)).toEqual(
            callerDropped
              ? ["handoff-1", "abandoned", "caller_dropped", "agent-1"]
              : ["handoff-1", "active", "connected", "agent-1"],
          );
          if (failQueueUpdate) throw new Error("fixture queue write failed");
          pendingHandoff = {
            ...pendingHandoff,
            queue_status: callerDropped ? "caller_dropped" : "connected",
            summary: JSON.parse(String(values[8])),
          };
          return { rows: [pendingHandoff] };
        }
        if (text === "COMMIT") {
          ledger.push("commit");
          session = pendingSession;
          handoff = pendingHandoff;
          closeEvents = pendingCloseEvents;
          recordingWork = pendingRecordingWork;
          carrierEndedAt = pendingCarrierEndedAt;
          open = false;
          return { rows: [] };
        }
        if (text === "ROLLBACK") {
          ledger.push("rollback");
          open = false;
          return { rows: [] };
        }
        throw new Error(`Unrecognized fixture query: ${sql}`);
      }),
    };
    const database = {
      isEnabled: () => true,
      connect: vi.fn(async () => client),
      query: vi.fn((sql: string, values: readonly unknown[]) => {
        if (sql.includes("SELECT handoff.* FROM voice.handoff AS handoff")) {
          expect(sql).toContain(
            "s.voice_session_id = handoff.voice_session_id AND s.call_id = handoff.call_id",
          );
          expect(sql).toContain(
            "s.dialog_state = 'closed' OR s.media_state = 'ended'",
          );
          return {
            rows:
              session.dialog_state === "closed" ||
              session.media_state === "ended"
                ? []
                : [handoff],
          };
        }
        if (sql.includes("SELECT h.* FROM voice.handoff AS h")) {
          expect(sql).toContain("s.dialog_state = 'handoff_pending'");
          expect(sql).toContain("LIMIT 25");
          const stored = (
            handoff.summary as {
              pbxCarrierRecovery?: {
                principalId: string;
                proof: {
                  channelCreatedAt: string;
                  instance: {
                    entityId: string;
                    startedAt: string;
                    nodeName?: string;
                  };
                };
              };
            } | null
          )?.pbxCarrierRecovery;
          const [principal, entity, startedAt, after, nodeName] = values;
          const original = stored?.proof.instance;
          const sameBoot =
            original?.startedAt === startedAt &&
            (!original?.nodeName || original.nodeName === nodeName);
          const newerBoot =
            typeof startedAt === "string" &&
            original?.nodeName &&
            original.nodeName === nodeName &&
            stored !== undefined &&
            stored.proof.channelCreatedAt < startedAt;
          return {
            rows:
              stored?.principalId === principal &&
              original?.entityId === entity &&
              (sameBoot || newerBoot) &&
              after === null &&
              session.media_state === "active"
                ? [handoff]
                : [],
          };
        }
        if (
          sql.includes("WHERE voice_session_id") &&
          values[0] === session.voice_session_id
        ) {
          return {
            rows: handoff.queue_status === "caller_dropped" ? [] : [handoff],
          };
        }
        throw new Error("Unexpected standalone database query");
      }),
    };
    const sessions = new VoiceSessionRepository(database as never);
    const queueRepository = new VoiceHandoffQueueRepository(database as never);
    const queue = new VoiceHandoffQueueService(queueRepository);
    const recordCallMetricFromSession = vi.fn(() => {
      expect(open).toBe(false);
      ledger.push("report metrics after commit");
    });
    const closeService = new VoiceSessionService(sessions, undefined, {
      recordCallMetricFromSession,
    } as never);
    const service = new VoiceHandoffService(
      sessions,
      closeService,
      new VoiceBookingRepository(database as never),
      queue,
    );
    const command = {
      voiceSessionId: "session-1",
      handoffId: "handoff-1",
      agentId: "agent-1",
      resourceScopeId: "scope-1",
      expectedBridgeAttempt: 2,
      expectedSessionVersion: 8,
      expectedLeaseEpoch: 3,
    };
    return {
      client,
      database,
      service,
      command,
      ledger,
      queueRepository,
      recordCallMetricFromSession,
      carrierEndedAt: () => carrierEndedAt,
      markLegacySessionEnded: () => {
        session = { ...session, media_state: "ended", dialog_state: "closed" };
      },
      closed: () => ({
        media: session.media_state,
        closeEvents,
        recordingWork,
        queue: handoff.queue_status,
      }),
      persisted: () => ({
        owner: session.control_owner,
        status: handoff.queue_status,
      }),
      handoffSummary: () => handoff.summary,
      handoffError: () => handoff.last_error,
      advanceSessionVersion: () => {
        session = { ...session, session_version: session.session_version + 1 };
      },
    };
  }

  it("rejects a previous attempt or a different agent before writing, then commits and replays idempotently", async () => {
    const f = transactionFixture();
    await expect(
      f.service.completeHandoffToHuman({
        ...f.command,
        expectedBridgeAttempt: 1,
      }),
    ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
    await expect(
      f.service.completeHandoffToHuman({
        ...f.command,
        agentId: "other-agent",
      }),
    ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
    expect(f.persisted()).toEqual({ owner: "handoff", status: "bridging" });
    expect(f.ledger).not.toContain("update session");

    const result = await f.service.completeHandoffToHuman(f.command);
    expect(result).toMatchObject({
      controlOwner: "human",
      sessionVersion: 9,
      leaseEpoch: 4,
    });
    expect(f.ledger.slice(-6)).toEqual([
      "begin",
      "lock handoff",
      "lock session",
      "update session",
      "update handoff",
      "commit",
    ]);
    expect(f.persisted()).toEqual({ owner: "human", status: "connected" });
    await expect(f.service.completeHandoffToHuman(f.command)).resolves.toEqual(
      result,
    );
    expect(f.ledger.slice(-4)).toEqual([
      "begin",
      "lock handoff",
      "lock session",
      "commit",
    ]);
    expect(f.database.query).not.toHaveBeenCalled();
    expect(f.client.release).toHaveBeenCalledTimes(4);
  });

  it.each([
    [
      "resource scope",
      { resourceScopeId: "other-scope" },
      "VOICE_HANDOFF_IDENTITY_MISMATCH",
    ],
    ["lease epoch", { expectedLeaseEpoch: 2 }, "VOICE_SESSION_NOT_OWNER"],
    ["session revision", { expectedSessionVersion: 7 }, "VOICE_DRAFT_STALE"],
  ] as const)(
    "leaves both rows intact when the %s differs",
    async (_dimension, change, code) => {
      const f = transactionFixture();
      await expect(
        f.service.completeHandoffToHuman({ ...f.command, ...change }),
      ).rejects.toMatchObject({ code });
      expect(f.ledger).toEqual([
        "begin",
        "lock handoff",
        "lock session",
        "rollback",
      ]);
      expect(f.persisted()).toEqual({ owner: "handoff", status: "bridging" });
      expect(f.database.query).not.toHaveBeenCalled();
    },
  );

  it("rolls back the session-owner write when the queue write fails", async () => {
    const f = transactionFixture(true);
    await expect(f.service.completeHandoffToHuman(f.command)).rejects.toThrow(
      "fixture queue write failed",
    );
    expect(f.ledger).toEqual([
      "begin",
      "lock handoff",
      "lock session",
      "update session",
      "update handoff",
      "rollback",
    ]);
    expect(f.persisted()).toEqual({ owner: "handoff", status: "bridging" });
    expect(f.database.query).not.toHaveBeenCalled();
    expect(f.client.release).toHaveBeenCalledOnce();
  });

  it("requires the current capability, session, agent and carrier before authorizing media", async () => {
    const f = transactionFixture();
    const command = {
      agentId: "agent-1",
      carrierChannelId: "carrier-1",
      expectedBridgeAttempt: 2,
    };
    const workload = {
      actorType: "system",
      principalId: "media-worker",
      scopes: ["voice:capability:issue"],
    } as NonNullable<
      Parameters<VoiceBookingController["verifyPbxHandoffOwner"]>[2]
    >;
    let leaseEpoch = 3;
    let servicePrincipalId = "media-worker";
    const authenticate = vi.fn(
      async ({ authorization }: { authorization: string }) => {
        expect(authorization).toBe("Bearer scoped-fixture");
        return {
          voiceSessionId: "session-1",
          resourceScopeId: "scope-1",
          routeProfileVersion: 7,
          scopes: ["session_execute"],
          servicePrincipalId,
          leaseEpoch,
        };
      },
    );
    const controller = new VoiceBookingController(
      {} as never,
      {} as never,
      undefined,
      undefined,
      { authenticate } as never,
      undefined,
      undefined,
      undefined,
      f.service,
    );
    await expect(
      controller.verifyPbxHandoffOwner(
        "session-1",
        "handoff-1",
        null,
        "Bearer scoped-fixture",
        command,
      ),
    ).rejects.toMatchObject({ code: "VOICE_SCOPE_DENIED" });
    expect(authenticate).not.toHaveBeenCalled();
    await expect(
      controller.verifyPbxHandoffOwner(
        "session-1",
        "handoff-1",
        workload,
        "Bearer scoped-fixture",
        command,
      ),
    ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
    expect(f.ledger).not.toContain("update handoff");

    await f.service.completeHandoffToHuman(f.command);
    await expect(
      controller.verifyPbxHandoffOwner(
        "session-1",
        "handoff-1",
        workload,
        "Bearer scoped-fixture",
        command,
      ),
    ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
    leaseEpoch = 4;
    for (const wrong of [
      { carrierChannelId: "other-carrier" },
      { agentId: "other-agent" },
      { expectedBridgeAttempt: 1 },
    ]) {
      await expect(
        controller.verifyPbxHandoffOwner(
          "session-1",
          "handoff-1",
          workload,
          "Bearer scoped-fixture",
          { ...command, ...wrong },
        ),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
    }
    servicePrincipalId = "other-agent-workload";
    await expect(
      controller.verifyPbxHandoffOwner(
        "session-1",
        "handoff-1",
        workload,
        "Bearer scoped-fixture",
        command,
      ),
    ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
    servicePrincipalId = "media-worker";

    const fetchImpl = vi.fn(
      async (request: RequestInfo | URL, init?: RequestInit) => {
        expect(new URL(String(request)).pathname).toBe(
          "/callcenter/voice/sessions/session-1/handoffs/handoff-1/pbx-owner/verify",
        );
        expect(init?.method).toBe("POST");
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe("Bearer system-fixture");
        const result = await controller.verifyPbxHandoffOwner(
          "session-1",
          "handoff-1",
          workload,
          headers.get("x-drts-voice-capability") ?? "",
          JSON.parse(String(init?.body)),
        );
        return Response.json(result);
      },
    );
    const client = new VoiceApiClient(
      { baseUrl: "http://fixture.invalid", fetchImpl },
      { getToken: async () => "system-fixture" },
    );
    await expect(
      client.verifyPbxHandoffOwner(
        "session-1",
        "handoff-1",
        "scoped-fixture",
        command,
        AbortSignal.timeout(2_000),
      ),
    ).resolves.toEqual({ sessionVersion: 9 });
    expect(f.ledger.slice(-4)).toEqual([
      "begin",
      "lock handoff",
      "lock session",
      "commit",
    ]);
    expect(f.ledger.filter((event) => event === "update handoff")).toHaveLength(
      1,
    );
  });

  it("reserves only the configured endpoint of the claimed operator for the exact carrier", async () => {
    const f = transactionFixture(false, false, true);
    const workload = {
      actorType: "system",
      principalId: "media-worker",
      scopes: ["voice:capability:issue"],
    } as NonNullable<
      Parameters<VoiceBookingController["reservePbxHandoff"]>[1]
    >;
    const authenticate = vi.fn(
      async ({ authorization }: { authorization: string }) => {
        expect(authorization).toBe("Bearer scoped-fixture");
        return {
          voiceSessionId: "session-1",
          resourceScopeId: "scope-1",
          routeProfileVersion: 7,
          scopes: ["session_execute"],
          servicePrincipalId: "media-worker",
          leaseEpoch: 3,
        };
      },
    );
    const controller = new VoiceBookingController(
      {} as never,
      {} as never,
      undefined,
      undefined,
      { authenticate } as never,
      undefined,
      undefined,
      undefined,
      f.service,
    );
    const mapping = {
      brandId: "fixture-brand",
      operatorId: "agent-1",
      endpointName: "agent-sip-1",
    };
    const body = {
      carrierChannelId: "carrier-1",
      agentId: "body-agent",
      endpointName: "body-endpoint",
    };
    try {
      vi.stubEnv(
        "VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS",
        JSON.stringify([mapping, { ...mapping, operatorId: "other-agent" }]),
      );
      const ambiguous = await controller.reservePbxHandoff(
        "session-1",
        workload,
        "Bearer scoped-fixture",
        body,
      );
      expect(ambiguous.data).toEqual({ reservation: null });
      expect(f.persisted().status).toBe("assigned");

      vi.stubEnv(
        "VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS",
        JSON.stringify([mapping]),
      );
      await expect(
        controller.reservePbxHandoff(
          "session-1",
          workload,
          "Bearer scoped-fixture",
          {
            carrierChannelId: "other-carrier",
          },
        ),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
      expect(f.persisted().status).toBe("assigned");

      const fetchImpl = vi.fn(
        async (request: RequestInfo | URL, init?: RequestInit) => {
          expect(new URL(String(request)).pathname).toBe(
            "/callcenter/voice/sessions/session-1/pbx-handoff-reservation",
          );
          const headers = new Headers(init?.headers);
          expect(headers.get("authorization")).toBe("Bearer system-fixture");
          return Response.json(
            await controller.reservePbxHandoff(
              "session-1",
              workload,
              headers.get("x-drts-voice-capability") ?? "",
              JSON.parse(String(init?.body)),
            ),
          );
        },
      );
      const client = new VoiceApiClient(
        { baseUrl: "http://fixture.invalid", fetchImpl },
        { getToken: async () => "system-fixture" },
      );
      await expect(
        client.reservePbxHandoff(
          "session-1",
          "scoped-fixture",
          "carrier-1",
          AbortSignal.timeout(2_000),
        ),
      ).resolves.toEqual({
        reservation: {
          handoffId: "handoff-1",
          voiceSessionId: "session-1",
          carrierChannelId: "carrier-1",
          agentId: "agent-1",
          endpointName: "agent-sip-1",
          expectedBridgeAttempt: 3,
          expectedSessionVersion: 8,
          leaseEpoch: 3,
        },
      });
      expect(f.persisted()).toEqual({ owner: "handoff", status: "bridging" });
      const duplicate = await controller.reservePbxHandoff(
        "session-1",
        workload,
        "Bearer scoped-fixture",
        body,
      );
      expect(duplicate.data).toEqual({ reservation: null });
      expect(
        f.ledger.filter((event) => event === "update handoff"),
      ).toHaveLength(1);
      expect(f.ledger).not.toContain("update session");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("commits the protected, exact PBX proof together with the new human owner", async () => {
    const f = transactionFixture();
    const workload = {
      actorType: "system",
      principalId: "media-worker",
      scopes: ["voice:capability:issue"],
    } as NonNullable<
      Parameters<VoiceBookingController["completePbxHandoff"]>[2]
    >;
    let leaseEpoch = 3;
    const authenticate = vi.fn(async () => ({
      voiceSessionId: "session-1",
      resourceScopeId: "scope-1",
      routeProfileVersion: 7,
      scopes: ["session_execute"],
      servicePrincipalId: "media-worker",
      leaseEpoch,
    }));
    const controller = new VoiceBookingController(
      {} as never,
      {} as never,
      undefined,
      undefined,
      { authenticate } as never,
      undefined,
      undefined,
      undefined,
      f.service,
    );
    const proof = {
      carrierChannelId: "carrier-1",
      endpointName: "agent-sip-1",
      agentChannelId: "11111111-1111-4111-8111-111111111111",
      relayChannelId: "22222222-2222-4222-8222-222222222222",
      bridgeId: "33333333-3333-4333-8333-333333333333",
    };
    const command = {
      agentId: "agent-1",
      expectedBridgeAttempt: 2,
      expectedSessionVersion: 8,
      proof,
    };
    const submit = (body: typeof command) =>
      controller.completePbxHandoff(
        "session-1",
        "handoff-1",
        workload,
        "Bearer coordinator-fixture",
        body,
      );
    try {
      vi.stubEnv(
        "VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS",
        JSON.stringify([
          {
            brandId: "fixture-brand",
            operatorId: "agent-1",
            endpointName: "agent-sip-1",
          },
        ]),
      );
      await expect(
        submit({
          ...command,
          proof: { ...proof, relayChannelId: proof.agentChannelId },
        }),
      ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
      await expect(
        submit({ ...command, proof: { ...proof, endpointName: "other" } }),
      ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
      await expect(submit(command)).rejects.toMatchObject({
        code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
      });
      expect(f.persisted()).toEqual({ owner: "handoff", status: "bridging" });
      expect(f.ledger).not.toContain("update session");
      await expect(
        controller.preparePbxHandoffCompletion(
          "session-1",
          "handoff-1",
          workload,
          "Bearer coordinator-fixture",
          command,
        ),
      ).resolves.toMatchObject({ data: { prepared: true } });
      expect(f.handoffSummary()).toMatchObject({
        pbxPreparedBridge: { bridgeAttempt: 2, proof },
      });
      await expect(
        submit({
          ...command,
          proof: { ...proof, bridgeId: "44444444-4444-4444-8444-444444444444" },
        }),
      ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
      expect(f.ledger).not.toContain("update session");
      await expect(submit(command)).resolves.toMatchObject({
        data: { sessionVersion: 9, leaseEpoch: 4 },
      });
      expect(f.persisted()).toEqual({ owner: "human", status: "connected" });
      expect(f.handoffSummary()).toMatchObject({ pbxBridge: proof });
      expect(f.ledger.slice(-7)).toEqual([
        "begin",
        "lock handoff",
        "lock session",
        "read resource scope",
        "update session",
        "update handoff",
        "commit",
      ]);
      await expect(
        submit({
          ...command,
          proof: { ...proof, bridgeId: "44444444-4444-4444-8444-444444444444" },
        }),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
      expect(f.handoffSummary()).toMatchObject({ pbxBridge: proof });
      const loadConnected = (
        identity = workload,
        carrierChannelId = "carrier-1",
      ) =>
        controller.readRecoverablePbxHandoff(
          "session-1",
          identity,
          "Bearer human-fixture",
          { carrierChannelId },
        );
      await expect(loadConnected()).resolves.toMatchObject({
        data: { binding: null },
      });
      leaseEpoch = 4;
      await expect(
        loadConnected({ ...workload, principalId: "other-workload" }),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
      await expect(
        loadConnected(workload, "other-carrier"),
      ).resolves.toMatchObject({ data: { binding: null } });
      await expect(loadConnected()).resolves.toMatchObject({
        data: {
          binding: {
            voiceSessionId: "session-1",
            handoffId: "handoff-1",
            agentId: "agent-1",
            expectedBridgeAttempt: 2,
            leaseEpoch: 4,
            sessionVersion: 9,
            state: "connected",
            proof,
          },
        },
      });
      expect(f.ledger.slice(-4)).toEqual([
        "begin",
        "lock handoff",
        "lock session",
        "commit",
      ]);
      const verify = (bridgeProof?: typeof proof) =>
        controller.verifyPbxHandoffOwner(
          "session-1",
          "handoff-1",
          workload,
          "Bearer human-fixture",
          {
            agentId: "agent-1",
            expectedBridgeAttempt: 2,
            carrierChannelId: "carrier-1",
            ...(bridgeProof ? { proof: bridgeProof } : {}),
          },
        );
      await expect(verify()).rejects.toMatchObject({
        code: "VOICE_SESSION_NOT_OWNER",
      });
      await expect(
        verify({ ...proof, bridgeId: "44444444-4444-4444-8444-444444444444" }),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
      await expect(verify(proof)).resolves.toMatchObject({
        data: { sessionVersion: 9 },
      });
      const report = (dropProof: typeof proof) =>
        controller.reportPbxHandoffDrop(
          "session-1",
          "handoff-1",
          workload,
          "Bearer human-fixture",
          {
            agentId: "agent-1",
            expectedBridgeAttempt: 2,
            leg: "agent",
            proof: dropProof,
          },
        );
      await expect(
        report({ ...proof, bridgeId: "44444444-4444-4444-8444-444444444444" }),
      ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
      await expect(report(proof)).resolves.toMatchObject({
        data: { redispatched: true, sessionClosed: false },
      });
      expect(f.persisted()).toEqual({ owner: "handoff", status: "queued" });
      expect(f.ledger.slice(-6)).toEqual([
        "begin",
        "lock handoff",
        "lock session",
        "update session",
        "update handoff",
        "commit",
      ]);
      const receipt = (
        input: Parameters<VoiceBookingController["verifyPbxAgentDrop"]>[4],
      ) =>
        controller.verifyPbxAgentDrop(
          "session-1",
          "handoff-1",
          workload,
          "Bearer coordinator-fixture",
          input,
        );
      const binding = {
        agentId: "agent-1",
        expectedBridgeAttempt: 2,
        priorLeaseEpoch: 4,
        proof,
      };
      await expect(receipt(binding)).rejects.toMatchObject({
        code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
      });
      leaseEpoch = 5;
      for (const wrong of [
        { agentId: "another-agent" },
        { expectedBridgeAttempt: 1 },
        {
          proof: { ...proof, bridgeId: "44444444-4444-4444-8444-444444444444" },
        },
      ]) {
        await expect(receipt({ ...binding, ...wrong })).rejects.toMatchObject({
          code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
        });
      }
      await expect(receipt(binding)).resolves.toMatchObject({
        data: { redispatched: true },
      });
      expect(f.ledger.slice(-4)).toEqual([
        "begin",
        "lock handoff",
        "lock session",
        "commit",
      ]);
      expect(
        f.ledger.filter((entry) => entry === "update handoff"),
      ).toHaveLength(3);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("records a failed reserved dial once and rejects a different or stale outcome", async () => {
    const f = transactionFixture();
    const workload = {
      actorType: "system",
      principalId: "media-worker",
      scopes: ["voice:capability:issue"],
    } as NonNullable<
      Parameters<VoiceBookingController["reportPbxDialFailure"]>[2]
    >;
    const authenticate = vi.fn(async () => ({
      voiceSessionId: "session-1",
      resourceScopeId: "scope-1",
      routeProfileVersion: 7,
      scopes: ["session_execute"],
      servicePrincipalId: "media-worker",
      leaseEpoch: 3,
    }));
    const controller = new VoiceBookingController(
      {} as never,
      {} as never,
      undefined,
      undefined,
      { authenticate } as never,
      undefined,
      undefined,
      undefined,
      f.service,
    );
    const command = {
      agentId: "agent-1",
      carrierChannelId: "carrier-1",
      expectedBridgeAttempt: 2,
      reason: "busy" as const,
    };
    const submit = (
      body: Parameters<VoiceBookingController["reportPbxDialFailure"]>[4],
    ) =>
      controller.reportPbxDialFailure(
        "session-1",
        "handoff-1",
        workload,
        "Bearer coordinator-fixture",
        body,
      );
    await expect(
      submit({ ...command, expectedBridgeAttempt: 1 }),
    ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
    await expect(submit(command)).resolves.toMatchObject({
      data: { status: "unanswered" },
    });
    expect(f.handoffError()).toBe("pbx_dial:busy");
    expect(f.persisted()).toEqual({ owner: "handoff", status: "unanswered" });
    await expect(submit(command)).resolves.toMatchObject({
      data: { status: "unanswered" },
    });
    expect(f.ledger.slice(-4)).toEqual([
      "begin",
      "lock handoff",
      "lock session",
      "commit",
    ]);
    await expect(
      submit({ ...command, reason: "no_answer" }),
    ).rejects.toMatchObject({ code: "VOICE_HANDOFF_INVALID_STATE" });
    expect(f.ledger.filter((event) => event === "update handoff")).toHaveLength(
      1,
    );
    expect(f.ledger).not.toContain("update session");
  });

  it.each([
    "retire-plan",
    "retire-origin",
    "retire",
    "retire-after-input",
    "complete",
  ] as const)(
    "preserves the exact channel for the original attempt (%s)",
    async (outcome) => {
      const f = transactionFixture(false, false, true, 1);
      const workload = {
        actorType: "system",
        principalId: "media-worker",
        scopes: ["voice:capability:issue"],
      } as NonNullable<
        Parameters<VoiceBookingController["reportPbxDialFailure"]>[2]
      >;
      let leaseEpoch = 3;
      const authenticate = vi.fn(async () => ({
        voiceSessionId: "session-1",
        resourceScopeId: "scope-1",
        routeProfileVersion: 7,
        scopes: ["session_execute"],
        servicePrincipalId: "media-worker",
        leaseEpoch,
      }));
      const controller = new VoiceBookingController(
        {} as never,
        {} as never,
        undefined,
        undefined,
        { authenticate } as never,
        undefined,
        undefined,
        undefined,
        f.service,
      );
      const proof = {
        carrierChannelId: "carrier-1",
        endpointName: "agent-sip-1",
        agentChannelId: "11111111-1111-4111-8111-111111111111",
        relayChannelId: "22222222-2222-4222-8222-222222222222",
        bridgeId: "33333333-3333-4333-8333-333333333333",
      };
      const wrong = {
        ...proof,
        bridgeId: "44444444-4444-4444-8444-444444444444",
      };
      const origin = {
        carrierChannelId: proof.carrierChannelId,
        agentChannelId: proof.agentChannelId,
        endpointName: proof.endpointName,
        channelName: "PJSIP/agent-sip-1-00000002",
        channelCreatedAt: "2026-05-01T12:00:01Z",
      };
      const command = {
        agentId: "agent-1",
        expectedBridgeAttempt: 2,
        expectedSessionVersion: 8,
        proof,
      };
      const args = [
        "session-1",
        "handoff-1",
        workload,
        "Bearer scoped-fixture",
      ] as const;
      const read = () =>
        controller.readRecoverablePbxHandoff(
          "session-1",
          workload,
          "Bearer scoped-fixture",
          {
            carrierChannelId: "carrier-1",
          },
        );
      const dialFailure = {
        agentId: "agent-1",
        expectedBridgeAttempt: 2,
        carrierChannelId: "carrier-1",
        reason: "agent_ended" as const,
      };
      const retire = () =>
        controller.reportPbxDialFailure(...args, {
          ...dialFailure,
          prepared: { sessionVersion: 8, proof },
        });
      try {
        vi.stubEnv(
          "VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS",
          JSON.stringify([
            {
              brandId: "fixture-brand",
              operatorId: "agent-1",
              endpointName: "agent-sip-1",
            },
          ]),
        );
        await expect(read()).resolves.toMatchObject({
          data: { binding: null },
        });
        const plan = {
          carrierChannelId: proof.carrierChannelId,
          agentChannelId: proof.agentChannelId,
          endpointName: proof.endpointName,
        };
        await expect(
          controller.reservePbxHandoff(
            "session-1",
            workload,
            "Bearer scoped-fixture",
            {
              carrierChannelId: proof.carrierChannelId,
              agentChannelId: proof.agentChannelId,
            },
          ),
        ).resolves.toMatchObject({
          data: {
            reservation: {
              expectedBridgeAttempt: 2,
              agentChannelId: proof.agentChannelId,
            },
          },
        });
        await expect(read()).resolves.toMatchObject({
          data: {
            binding: {
              state: "planned",
              sessionVersion: 8,
              leaseEpoch: 3,
              proof: plan,
            },
          },
        });
        expect(
          f.ledger.filter((event) => event === "update handoff"),
        ).toHaveLength(1);
        await expect(
          controller.preparePbxHandoffCompletion(...args, command),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        const retirePlan = () =>
          controller.reportPbxDialFailure(...args, {
            ...dialFailure,
            planned: { sessionVersion: 8, proof: plan },
          });
        if (outcome === "retire-plan") {
          await expect(retirePlan()).resolves.toMatchObject({
            data: { status: "unanswered" },
          });
          await expect(retirePlan()).resolves.toMatchObject({
            data: { status: "unanswered" },
          });
          await expect(
            controller.recordPbxDialOrigin(...args, {
              ...command,
              proof: origin,
            }),
          ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
          expect(
            f.ledger.filter((event) => event === "update handoff"),
          ).toHaveLength(2);
          return;
        }
        await expect(
          controller.recordPbxDialOrigin(...args, {
            ...command,
            proof: origin,
          }),
        ).resolves.toMatchObject({ data: { recorded: true } });
        await expect(
          controller.recordPbxDialOrigin(...args, {
            ...command,
            proof: origin,
          }),
        ).resolves.toMatchObject({ data: { recorded: true } });
        await expect(
          controller.recordPbxDialOrigin(...args, {
            ...command,
            proof: { ...origin, channelName: "PJSIP/foreign-00000002" },
          }),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(
          controller.recordPbxDialOrigin(...args, {
            ...command,
            proof: { ...origin, agentChannelId: wrong.bridgeId },
          }),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(
          controller.preparePbxHandoffCompletion(...args, {
            ...command,
            proof: { ...proof, agentChannelId: wrong.bridgeId },
          }),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(
          controller.completePbxHandoff(...args, command),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(read()).resolves.toMatchObject({
          data: {
            binding: {
              state: "originated",
              sessionVersion: 8,
              leaseEpoch: 3,
              proof: origin,
            },
          },
        });
        expect(
          f.ledger.filter((event) => event === "update handoff"),
        ).toHaveLength(2);
        await expect(retirePlan()).rejects.toMatchObject({
          code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
        });
        if (outcome === "retire-origin") {
          const originated = { sessionVersion: 8, proof: origin };
          await expect(
            controller.reportPbxDialFailure(...args, {
              ...dialFailure,
              originated: { ...originated, sessionVersion: 7 },
            }),
          ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
          await expect(
            controller.reportPbxDialFailure(...args, {
              ...dialFailure,
              originated,
            }),
          ).resolves.toMatchObject({ data: { status: "unanswered" } });
          await expect(
            controller.reportPbxDialFailure(...args, {
              ...dialFailure,
              originated,
            }),
          ).resolves.toMatchObject({ data: { status: "unanswered" } });
          await expect(
            controller.completePbxHandoff(...args, command),
          ).rejects.toMatchObject({ code: "VOICE_HANDOFF_INVALID_STATE" });
          expect(
            f.ledger.filter((event) => event === "update handoff"),
          ).toHaveLength(3);
          expect(f.ledger).not.toContain("update session");
          return;
        }
        await expect(
          controller.preparePbxHandoffCompletion(...args, {
            ...command,
            expectedSessionVersion: 7,
          }),
        ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
        await expect(
          controller.preparePbxHandoffCompletion(...args, command),
        ).resolves.toMatchObject({ data: { prepared: true } });
        await expect(
          controller.preparePbxHandoffCompletion(...args, command),
        ).resolves.toMatchObject({ data: { prepared: true } });
        expect(
          f.ledger.filter((event) => event === "update handoff"),
        ).toHaveLength(3);
        expect(f.persisted()).toEqual({ owner: "handoff", status: "bridging" });
        expect(f.ledger).not.toContain("update session");
        await expect(
          controller.preparePbxHandoffCompletion(...args, {
            ...command,
            proof: wrong,
          }),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(
          controller.completePbxHandoff(...args, { ...command, proof: wrong }),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(
          f.service.completeHandoffToHuman(f.command),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(
          controller.reportPbxDialFailure(...args, dialFailure),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(
          controller.reportPbxDialFailure(...args, {
            ...dialFailure,
            prepared: { sessionVersion: 8, proof: wrong },
          }),
        ).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
        await expect(read()).resolves.toMatchObject({
          data: {
            binding: {
              state: "prepared",
              sessionVersion: 8,
              leaseEpoch: 3,
              proof,
            },
          },
        });
        expect(f.ledger.slice(-4)).toEqual([
          "begin",
          "lock handoff",
          "lock session",
          "commit",
        ]);
        if (outcome !== "complete") {
          if (outcome === "retire-after-input") {
            f.advanceSessionVersion();
            await expect(read()).resolves.toMatchObject({
              data: {
                binding: {
                  state: "prepared",
                  sessionVersion: 8,
                  leaseEpoch: 3,
                  proof,
                },
              },
            });
            await expect(
              controller.reportPbxDialFailure(...args, {
                ...dialFailure,
                prepared: { sessionVersion: 9, proof },
              }),
            ).rejects.toMatchObject({
              code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
            });
          }
          await expect(retire()).resolves.toMatchObject({
            data: { status: "unanswered" },
          });
          await expect(retire()).resolves.toMatchObject({
            data: { status: "unanswered" },
          });
          await expect(
            controller.completePbxHandoff(...args, command),
          ).rejects.toMatchObject({ code: "VOICE_HANDOFF_INVALID_STATE" });
          await expect(read()).resolves.toMatchObject({
            data: { binding: null },
          });
          expect(f.persisted()).toEqual({
            owner: "handoff",
            status: "unanswered",
          });
          expect(f.ledger).not.toContain("update session");
        } else {
          await expect(
            controller.completePbxHandoff(...args, command),
          ).resolves.toMatchObject({
            data: { sessionVersion: 9, leaseEpoch: 4 },
          });
          await expect(retire()).rejects.toMatchObject({
            code: "VOICE_SESSION_NOT_OWNER",
          });
          expect(f.persisted()).toEqual({
            owner: "human",
            status: "connected",
          });
          await expect(read()).resolves.toMatchObject({
            data: { binding: null },
          });
          leaseEpoch = 4;
          await expect(read()).resolves.toMatchObject({
            data: {
              binding: {
                state: "connected",
                sessionVersion: 9,
                leaseEpoch: 4,
                proof,
              },
            },
          });
        }
        expect(
          f.ledger.filter((event) => event === "update handoff"),
        ).toHaveLength(4);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([false, true])(
    "allows only one final transition for the reserved attempt (completion first=%s)",
    async (completionFirst) => {
      const f = transactionFixture();
      const retire = () =>
        f.service.reportPbxDialFailure({
          handoffId: "handoff-1",
          voiceSessionId: "session-1",
          carrierChannelId: "carrier-1",
          resourceScopeId: "scope-1",
          routeProfileVersion: 7,
          leaseEpoch: 3,
          agentId: "agent-1",
          expectedBridgeAttempt: 2,
          reason: "agent_ended",
        });
      const complete = () => f.service.completeHandoffToHuman(f.command);
      if (completionFirst) {
        await expect(complete()).resolves.toMatchObject({
          controlOwner: "human",
          leaseEpoch: 4,
        });
        await expect(retire()).rejects.toMatchObject({
          code: "VOICE_SESSION_NOT_OWNER",
        });
        expect(f.persisted()).toEqual({ owner: "human", status: "connected" });
      } else {
        await expect(retire()).resolves.toBeUndefined();
        await expect(complete()).rejects.toMatchObject({
          code: "VOICE_HANDOFF_INVALID_STATE",
        });
        await expect(retire()).resolves.toBeUndefined();
        expect(f.persisted()).toEqual({
          owner: "handoff",
          status: "unanswered",
        });
        expect(f.handoffError()).toBe("pbx_dial:agent_ended");
        expect(f.ledger).not.toContain("update session");
      }
      expect(
        f.ledger.filter((event) => event === "update handoff"),
      ).toHaveLength(1);
    },
  );

  it.each([
    "waiting",
    "human-owned",
    "after-pbx-reboot",
    "operator-local-drop",
  ] as const)(
    "closes persisted carriers only for the original instance and workload (%s)",
    async (state) => {
      const f = transactionFixture();
      let leaseEpoch = 3;
      const workload = {
        actorType: "system",
        principalId: "media-worker",
        scopes: ["voice:capability:issue"],
      } as NonNullable<
        Parameters<VoiceBookingController["bindPbxCarrierRecovery"]>[1]
      >;
      const authenticate = vi.fn(async () => ({
        voiceSessionId: "session-1",
        resourceScopeId: "scope-1",
        routeProfileVersion: 7,
        scopes: ["session_execute"],
        servicePrincipalId: "media-worker",
        leaseEpoch,
      }));
      const controller = new VoiceBookingController(
        {} as never,
        {} as never,
        undefined,
        undefined,
        { authenticate } as never,
        undefined,
        undefined,
        undefined,
        f.service,
      );
      const proof = {
        carrierChannelId: "carrier-1",
        carrierLegId: "77777777-7777-4777-8777-777777777777",
        channelCreatedAt: "2026-05-01T12:00:00.000Z",
        instance: {
          entityId: "02:00:00:00:00:01",
          startedAt: "2026-05-01T11:59:00.000Z",
          ...(state === "after-pbx-reboot"
            ? { nodeName: "drts-pbx-0123456789" }
            : {}),
        },
      };
      const changed = {
        ...proof,
        instance: { ...proof.instance, startedAt: "2026-05-01T11:58:00.000Z" },
      };
      const bind = (input: typeof proof) =>
        controller.bindPbxCarrierRecovery(
          "session-1",
          workload,
          "Bearer scoped-fixture",
          input,
        );
      const payload = {
        carrierChannelId: proof.carrierChannelId,
        carrierLegId: proof.carrierLegId,
        occurredAt: "2026-05-01T12:01:00Z",
      };
      const close = (
        recovery: typeof proof,
        observedInstance?: typeof proof.instance,
      ) =>
        controller.closePbxHandoffCarrier(
          "session-1",
          workload,
          "Bearer scoped-fixture",
          {
            ...payload,
            recovery,
            ...(observedInstance ? { observedInstance } : {}),
          },
        );
      await expect(
        bind({
          ...proof,
          carrierLegId: "88888888-8888-4888-8888-888888888888",
        }),
      ).resolves.toMatchObject({ data: { bound: false } });
      await expect(close(proof)).rejects.toMatchObject({
        code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
      });
      await expect(bind(proof)).resolves.toMatchObject({
        data: { bound: true },
      });
      await expect(bind(proof)).resolves.toMatchObject({
        data: { bound: true },
      });
      await expect(bind(changed)).resolves.toMatchObject({
        data: { bound: false },
      });
      expect(
        f.ledger.filter((event) => event === "update handoff"),
      ).toHaveLength(1);
      const list = (identity = workload, instance = proof.instance) =>
        controller.queryPbxCarrierRecovery(identity, { instance });
      await expect(list()).resolves.toMatchObject({
        data: {
          candidates: [{ voiceSessionId: "session-1", proof }],
          nextHandoffId: null,
        },
      });
      await expect(list(workload, changed.instance)).resolves.toMatchObject({
        data: { candidates: [] },
      });
      await expect(
        list({ ...workload, principalId: "other-workload" }),
      ).resolves.toMatchObject({ data: { candidates: [] } });
      await expect(list({ ...workload, scopes: [] })).rejects.toMatchObject({
        code: "VOICE_SCOPE_DENIED",
      });
      const bridgeProof = {
        carrierChannelId: "carrier-1",
        endpointName: "agent-sip-1",
        agentChannelId: "11111111-1111-4111-8111-111111111111",
        relayChannelId: "22222222-2222-4222-8222-222222222222",
        bridgeId: "33333333-3333-4333-8333-333333333333",
      };
      const committed =
        state === "human-owned" || state === "operator-local-drop";
      if (committed) {
        vi.stubEnv(
          "VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS",
          JSON.stringify([
            {
              brandId: "fixture-brand",
              operatorId: "agent-1",
              endpointName: "agent-sip-1",
            },
          ]),
        );
        try {
          const completion = {
            ...f.command,
            pbx: { routeProfileVersion: 7, proof: bridgeProof },
          };
          await expect(
            f.service.preparePbxHandoffCompletion(completion),
          ).resolves.toEqual({ prepared: true });
          await expect(
            f.service.completeHandoffToHuman(completion),
          ).resolves.toMatchObject({ controlOwner: "human", leaseEpoch: 4 });
        } finally {
          vi.unstubAllEnvs();
        }
        leaseEpoch = 4;
      }
      await expect(close(changed)).rejects.toMatchObject({
        code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
      });
      expect(f.closed()).toEqual({
        media: "active",
        closeEvents: 0,
        recordingWork: 0,
        queue: committed ? "connected" : "bridging",
      });
      expect(f.carrierEndedAt()).toBeNull();
      if (state === "after-pbx-reboot") {
        const later = {
          ...proof.instance,
          startedAt: "2026-05-01T12:00:30.000Z",
        };
        const otherNode = { ...later, nodeName: "drts-pbx-abcdef1234" };
        await expect(list(workload, otherNode)).resolves.toMatchObject({
          data: { candidates: [] },
        });
        await expect(list(workload, later)).resolves.toMatchObject({
          data: { candidates: [{ voiceSessionId: "session-1", proof }] },
        });
        await expect(close(proof, otherNode)).rejects.toMatchObject({
          code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
        });
        await expect(close(proof, changed.instance)).rejects.toMatchObject({
          code: "VOICE_HANDOFF_IDENTITY_MISMATCH",
        });
        await expect(close(proof, later)).resolves.toMatchObject({
          data: { sessionClosed: true },
        });
      } else if (state === "operator-local-drop") {
        await expect(
          controller.reportPbxHandoffDrop(
            "session-1",
            "handoff-1",
            workload,
            "Bearer scoped-fixture",
            {
              agentId: "agent-1",
              expectedBridgeAttempt: 2,
              leg: "caller",
              proof: bridgeProof,
            },
          ),
        ).resolves.toMatchObject({ data: { sessionClosed: true } });
      } else {
        await expect(close(proof)).resolves.toMatchObject({
          data: { sessionClosed: true },
        });
      }
      expect(f.carrierEndedAt()).toEqual(expect.any(String));
      expect(f.closed()).toEqual({
        media: "ended",
        closeEvents: 1,
        recordingWork: 1,
        queue: "caller_dropped",
      });
    },
  );

  it("excludes legacy handoffs when their canonical voice session is already ended", async () => {
    const f = transactionFixture();
    await expect(f.queueRepository.listOpen()).resolves.toHaveLength(1);
    await expect(
      f.queueRepository.findOpenByCallId("call-1"),
    ).resolves.toMatchObject({ handoffId: "handoff-1" });
    f.markLegacySessionEnded();
    await expect(f.queueRepository.listOpen()).resolves.toEqual([]);
    await expect(
      f.queueRepository.findOpenByCallId("call-1"),
    ).resolves.toBeNull();
    expect(f.persisted().status).toBe("bridging");
    expect(f.ledger).not.toContain("update handoff");
  });

  it.each([false, true])(
    "closes the pending carrier and records the same transaction (queue error=%s)",
    async (rejectQueueWrite) => {
      const f = transactionFixture(rejectQueueWrite);
      const workload = {
        actorType: "system",
        principalId: "media-worker",
        scopes: ["voice:capability:issue"],
      } as NonNullable<
        Parameters<VoiceBookingController["closePbxHandoffCarrier"]>[1]
      >;
      let leaseEpoch = 3;
      const authenticate = vi.fn(async () => ({
        voiceSessionId: "session-1",
        resourceScopeId: "scope-1",
        routeProfileVersion: 7,
        scopes: ["session_execute"],
        servicePrincipalId: "media-worker",
        leaseEpoch,
      }));
      const controller = new VoiceBookingController(
        {} as never,
        {} as never,
        undefined,
        undefined,
        { authenticate } as never,
        undefined,
        undefined,
        undefined,
        f.service,
      );
      const binding = {
        carrierChannelId: "carrier-1",
        carrierLegId: "77777777-7777-4777-8777-777777777777",
        occurredAt: "2026-05-01T12:00:03Z",
      };
      const close = (body = binding) =>
        controller.closePbxHandoffCarrier(
          "session-1",
          workload,
          "Bearer scoped-fixture",
          body,
        );
      await expect(
        close({ ...binding, carrierChannelId: "other" }),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
      await expect(
        close({
          ...binding,
          carrierLegId: "88888888-8888-4888-8888-888888888888",
        }),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
      leaseEpoch = 2;
      await expect(close()).rejects.toMatchObject({
        code: "VOICE_SESSION_NOT_OWNER",
      });
      expect(f.closed()).toEqual({
        media: "active",
        closeEvents: 0,
        recordingWork: 0,
        queue: "bridging",
      });
      leaseEpoch = 3;
      if (rejectQueueWrite) {
        await expect(close()).rejects.toThrow("fixture queue write failed");
        expect(f.closed()).toEqual({
          media: "active",
          closeEvents: 0,
          recordingWork: 0,
          queue: "bridging",
        });
        expect(f.carrierEndedAt()).toBeNull();
        expect(f.ledger).toContain("end carrier leg");
        expect(f.recordCallMetricFromSession).not.toHaveBeenCalled();
      } else {
        await expect(close()).resolves.toMatchObject({
          data: { sessionClosed: true },
        });
        await expect(close()).resolves.toMatchObject({
          data: { sessionClosed: false },
        });
        expect(f.closed()).toEqual({
          media: "ended",
          closeEvents: 1,
          recordingWork: 1,
          queue: "caller_dropped",
        });
        expect(f.carrierEndedAt()).toBe("2026-05-01T12:00:03.000Z");
        expect(f.recordCallMetricFromSession).toHaveBeenCalledOnce();
      }
    },
  );

  it.each([false, true])(
    "writes caller close, recording work and queue together (queue error=%s)",
    async (fail) => {
      const f = transactionFixture(fail, true);
      const drop = {
        ...f.command,
        callerStillConnected: false,
        hangupReason: "caller_hangup" as const,
      };
      const active = {
        media: "active",
        closeEvents: 0,
        recordingWork: 0,
        queue: "connected",
      };
      const ended = {
        media: "ended",
        closeEvents: 1,
        recordingWork: 1,
        queue: "caller_dropped",
      };
      const prefix = [
        "begin",
        "lock handoff",
        "lock session",
        "read locked session",
        "queue close event",
        "update session",
        "queue recording work",
        "update handoff",
      ];
      if (fail) {
        await expect(f.service.handlePostBridgeDrop(drop)).rejects.toThrow(
          "fixture queue write failed",
        );
        expect(f.closed()).toEqual(active);
        expect(f.ledger).toEqual([...prefix, "rollback"]);
        expect(f.recordCallMetricFromSession).not.toHaveBeenCalled();
      } else {
        const result = await f.service.handlePostBridgeDrop(drop);
        expect(result).toEqual({
          callerStillConnected: false,
          redispatched: false,
          sessionClosed: true,
        });
        expect(f.closed()).toEqual(ended);
        expect(f.ledger).toEqual([
          ...prefix,
          "commit",
          "report metrics after commit",
        ]);
        await expect(f.service.handlePostBridgeDrop(drop)).resolves.toEqual(
          result,
        );
        expect(f.closed()).toEqual(ended);
        expect(f.ledger.slice(-4)).toEqual([
          "begin",
          "lock handoff",
          "lock session",
          "commit",
        ]);
        expect(f.recordCallMetricFromSession).toHaveBeenCalledOnce();
      }
      expect(f.database.query).not.toHaveBeenCalled();
    },
  );
});

describe("UV-PBX-003: operator claim protects the current bridge attempt", () => {
  const handoff = {
    handoffId: "handoff-1",
    callId: "call-1",
    voiceSessionId: "session-1",
    resourceScopeId: "scope-1",
    reason: "transfer",
  };

  it("allows one concurrent operator claim and preserves the winner through repeated requests", async () => {
    const queue = new VoiceHandoffQueueService();
    await queue.enqueue(handoff);
    const [first, second] = await Promise.allSettled([
      queue.claimSession({ callId: handoff.callId, operatorId: "agent-a" }),
      queue.claimSession({ callId: handoff.callId, operatorId: "agent-b" }),
    ]);
    expect(first).toMatchObject({
      status: "fulfilled",
      value: { assignedAgentId: "agent-a" },
    });
    expect(second).toMatchObject({
      status: "rejected",
      reason: { code: "VOICE_HANDOFF_ALREADY_ASSIGNED" },
    });
    const cti = { requestTransfer: vi.fn(async () => ({ accepted: true })) };
    await queue.requestBridge(handoff.handoffId, cti as never, "fixture");
    await queue.requestBridge(handoff.handoffId, cti as never, "fixture");
    const replay = await queue.enqueue({
      ...handoff,
      reason: "repeated handoff",
      target: "new-queue",
    });
    expect(replay).toMatchObject({
      assignedAgentId: "agent-a",
      status: "bridging",
      bridgeAttempts: 1,
      target: "ops-default-queue",
    });
    const connected = await queue.confirmBridge(handoff.handoffId);
    await expect(
      queue.requestBridge(handoff.handoffId, cti as never, "fixture"),
    ).resolves.toEqual(connected);
    await expect(
      queue.claimSession({ callId: handoff.callId, operatorId: "agent-a" }),
    ).resolves.toEqual(connected);
    await expect(
      queue.claimSession({ callId: handoff.callId, operatorId: "agent-b" }),
    ).rejects.toMatchObject({
      code: "VOICE_HANDOFF_ALREADY_ASSIGNED",
    });
    expect(cti.requestTransfer).toHaveBeenCalledOnce();
  });

  it("permits a new operator once the previous bridge attempt ended unanswered", async () => {
    const queue = new VoiceHandoffQueueService();
    await queue.enqueue(handoff);
    await queue.assignAgent(handoff.handoffId, "agent-a");
    await queue.requestBridge(handoff.handoffId);
    await queue.handleUnanswered(handoff.handoffId);
    await expect(
      queue.claimSession({ callId: handoff.callId, operatorId: "agent-b" }),
    ).resolves.toMatchObject({
      assignedAgentId: "agent-b",
      status: "assigned",
      bridgeAttempts: 1,
    });
    await expect(queue.requestBridge(handoff.handoffId)).resolves.toMatchObject(
      { bridgeAttempts: 2 },
    );
  });

  it("does not publish a competing takeover through the callcenter service", async () => {
    const queue = new VoiceHandoffQueueService();
    const callcenter = new CallcenterService(
      new AuditNotificationService(),
      undefined,
      undefined,
      undefined,
      queue,
    );
    const session = callcenter.openCallSession({
      callType: "booking",
      callerPhone: "0912000111",
      agentId: "initial",
    });
    await queue.enqueue({ ...handoff, callId: session.callId });
    await expect(
      callcenter.takeoverAiCallSession(session.callId, {
        operatorId: "agent-a",
      }),
    ).resolves.toMatchObject({ agentId: "agent-a" });
    await queue.requestBridge(handoff.handoffId);
    await expect(
      callcenter.takeoverAiCallSession(session.callId, {
        operatorId: "agent-b",
      }),
    ).rejects.toMatchObject({ code: "VOICE_HANDOFF_ALREADY_ASSIGNED" });
    expect(callcenter.getCallSession(session.callId)).toMatchObject({
      agentId: "agent-a",
    });
    expect(await queue.getHandoffItem(handoff.handoffId)).toMatchObject({
      assignedAgentId: "agent-a",
      status: "bridging",
      bridgeAttempts: 1,
    });
  });

  it("allows confirmBridge after an operator claim while rejecting unclaimed queued items", async () => {
    const queue = new VoiceHandoffQueueService();
    await queue.enqueue(handoff);
    await expect(queue.confirmBridge(handoff.handoffId)).rejects.toMatchObject({
      code: "VOICE_HANDOFF_INVALID_STATE",
    });
    const claimed = await queue.claimSession({
      callId: handoff.callId,
      operatorId: "OPS-7",
    });
    expect(claimed).toMatchObject({
      status: "assigned",
      assignedAgentId: "OPS-7",
    });
    const connected = await queue.confirmBridge(handoff.handoffId);
    expect(connected).toMatchObject({
      status: "connected",
      assignedAgentId: "OPS-7",
    });
    await expect(queue.confirmBridge(handoff.handoffId)).resolves.toEqual(
      connected,
    );
  });
});

describe("UV-PBX-003: authenticated takeover updates the cold API instance atomically", () => {
  it.each([false, true])(
    "binds the operator and the call-center row (projection failure=%s)",
    async (failWrite) => {
      const seeded = new CallcenterService(
        new AuditNotificationService(),
      ).openCallSession({
        callType: "booking",
        callerPhone: "0912000111",
        agentId: "old-projection",
      });
      let session = { ...seeded, sourceChannel: "voice_agent" };
      let handoff = {
        handoff_id: "handoff-1",
        voice_session_id: "session-1",
        call_id: session.callId,
        resource_scope_id: "scope-1",
        queue_status: "queued",
        agent_id: null as string | null,
        enqueued_at: "2026-05-01T12:00:00Z",
        updated_at: "2026-05-01T12:00:00Z",
        bridge_attempts: 0,
      };
      let pendingSession = { ...session };
      let pendingHandoff = { ...handoff };
      const ledger: string[] = [];
      const query = vi.fn(
        async (sql: string, values: readonly unknown[] = []) => {
          const text = sql.trim();
          if (text === "BEGIN") ledger.push("begin");
          else if (text === "COMMIT") {
            session = pendingSession;
            handoff = pendingHandoff;
            ledger.push("commit");
          } else if (text === "ROLLBACK") {
            pendingHandoff = handoff;
            pendingSession = session;
            ledger.push("rollback");
          } else if (text.startsWith("SELECT pg_advisory_xact_lock")) {
            ledger.push("lock call");
          } else if (
            text.startsWith("SELECT record FROM crm.phase1_call_sessions")
          ) {
            expect(text).toMatch(/FOR UPDATE$/);
            ledger.push("read call");
            return { rows: [{ record: pendingSession }] };
          } else if (text.startsWith("SELECT * FROM voice.session")) {
            ledger.push("read voice session");
            return {
              rows: [
                {
                  call_id: session.callId,
                  resource_scope_id: "scope-1",
                  created_at: "2026-05-01T12:00:00Z",
                  updated_at: "2026-05-01T12:00:00Z",
                },
              ],
            };
          } else if (text.startsWith("SELECT * FROM voice.resource_scope")) {
            ledger.push("read voice scope");
            return {
              rows: [
                {
                  scope_id: "scope-1",
                  brand_id: "fixture-brand",
                  status: "active",
                },
              ],
            };
          } else if (
            text.startsWith("SELECT handoff.* FROM voice.handoff AS handoff")
          ) {
            expect(text).toContain(
              "AND (s.dialog_state = 'closed' OR s.media_state = 'ended')",
            );
            ledger.push("find queue item");
            return { rows: [pendingHandoff] };
          } else if (text.startsWith("SELECT * FROM voice.handoff")) {
            expect(text).toMatch(/FOR UPDATE$/);
            ledger.push("lock queue item");
            return { rows: [pendingHandoff] };
          } else if (text.startsWith("UPDATE voice.handoff")) {
            ledger.push("write queue item");
            expect(values.slice(0, 4)).toEqual([
              "handoff-1",
              "claimed",
              "assigned",
              "authenticated-agent",
            ]);
            pendingHandoff = {
              ...pendingHandoff,
              queue_status: "assigned",
              agent_id: "authenticated-agent",
            };
            return { rows: [pendingHandoff] };
          } else if (text.startsWith("INSERT INTO crm.phase1_call_sessions")) {
            ledger.push("write call");
            if (failWrite) throw new Error("fixture call persistence failed");
            pendingSession = JSON.parse(String(values[4]));
          } else if (!text.startsWith("SET LOCAL")) {
            throw new Error(`Unexpected transaction query: ${text}`);
          }
          return { rows: [] };
        },
      );
      const database = {
        isEnabled: () => true,
        connect: vi.fn(async () => ({ query, release: vi.fn() })),
        query: vi.fn(() => {
          throw new Error("Unexpected standalone database query");
        }),
      };
      const calls = new CallcenterRepository(database as never);
      const queue = new VoiceHandoffQueueService(
        new VoiceHandoffQueueRepository(database as never),
      );
      const service = new CallcenterService(
        new AuditNotificationService(),
        calls,
        new VoiceBookingRepository(database as never),
        undefined,
        queue,
      );
      const controller = new CallcenterController(
        service,
        {} as never,
        {} as never,
        {} as never,
      );
      const identity: BootstrapRequestIdentity = {
        authMode: "jwt_bearer",
        realm: "ops",
        actorType: "ops_user",
        actorId: "authenticated-agent",
        tenantId: "fixture-brand",
        scopes: ["callcenter:write"],
        roles: [],
        roleFamilies: ["ops"],
        requestId: null,
      };
      const body = { operatorId: "body-agent", reason: "takeover" };
      await expect(
        controller.takeoverAiCallSession(
          session.callId,
          { ...identity, scopes: [] },
          body,
        ),
      ).rejects.toMatchObject({ code: "CALLCENTER_TAKEOVER_FORBIDDEN" });
      await expect(
        controller.takeoverAiCallSession(
          session.callId,
          { ...identity, actorType: "ops_observer" },
          body,
        ),
      ).rejects.toMatchObject({ code: "CALLCENTER_TAKEOVER_FORBIDDEN" });
      await expect(
        controller.takeoverAiCallSession(
          session.callId,
          { ...identity, realm: "platform", actorType: "platform_admin" },
          body,
        ),
      ).rejects.toMatchObject({ code: "CALLCENTER_TAKEOVER_FORBIDDEN" });
      await expect(
        controller.takeoverAiCallSession(
          session.callId,
          { ...identity, realm: "system", actorType: "system" },
          body,
        ),
      ).rejects.toMatchObject({ code: "CALLCENTER_TAKEOVER_FORBIDDEN" });
      expect(database.connect).not.toHaveBeenCalled();
      await expect(
        controller.takeoverAiCallSession(
          session.callId,
          { ...identity, tenantId: "other-brand" },
          body,
        ),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED_BRAND" });
      expect(ledger.splice(0)).toEqual([
        "begin",
        "lock call",
        "read call",
        "read voice session",
        "read voice scope",
        "rollback",
      ]);

      const result = controller.takeoverAiCallSession(
        session.callId,
        identity,
        body,
      );
      if (failWrite) {
        await expect(result).rejects.toThrow("fixture call persistence failed");
        expect(handoff.agent_id).toBeNull();
        expect(session.agentId).toBe("old-projection");
      } else {
        await expect(result).resolves.toMatchObject({
          data: { agentId: "authenticated-agent" },
        });
        expect(handoff.agent_id).toBe("authenticated-agent");
        expect(session.agentId).toBe("authenticated-agent");
      }
      expect(ledger).toEqual([
        "begin",
        "lock call",
        "read call",
        "read voice session",
        "read voice scope",
        "find queue item",
        "lock queue item",
        "write queue item",
        "write call",
        failWrite ? "rollback" : "commit",
      ]);
      expect(database.connect).toHaveBeenCalledTimes(2);
      expect(database.query).not.toHaveBeenCalled();
    },
  );
});
