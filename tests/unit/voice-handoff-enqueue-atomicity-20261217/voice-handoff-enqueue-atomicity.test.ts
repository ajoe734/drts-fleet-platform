import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  voiceAgentToolArgsSchemas,
  voiceToolExecutionResultSchema,
} from "@drts/contracts";

const requireApi = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { Logger } = requireApi(
  "@nestjs/common",
) as typeof import("../../../apps/api/node_modules/@nestjs/common");

import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceHandoffQueueRepository } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import {
  VoiceHandoffToolPorts,
  type HandoffExecutionContext,
} from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";

const trusted = {
  voiceSessionId: "00000000-0000-4000-8000-000000000001",
  resourceScopeId: "00000000-0000-4000-8000-000000000002",
  routeProfileVersion: 1,
  controlOwner: "ai" as const,
  leaseEpoch: 1,
  sessionVersion: 7,
  providerConnectionGeneration: 1,
  providerResponseId: "response",
  providerCallId: "call",
  executionRef: "exec-handoff",
  sourceUtteranceRefs: [],
  inputEpoch: 1,
  lastProcessedInputSequence: 1,
};

function makeContext(
  signal = new AbortController().signal,
): HandoffExecutionContext {
  return {
    claims: {
      iss: "drts_voice_capability_issuer",
      aud: "voice-tool-gateway",
      exp: Math.floor(Date.now() / 1000) + 60,
      servicePrincipalId: "test-worker",
      voiceSessionId: trusted.voiceSessionId,
      resourceScopeId: trusted.resourceScopeId,
      routeProfileVersion: 1,
      leaseEpoch: 1,
      scopes: ["session_execute", "handoff_request"],
    },
    trustedContext: trusted,
    signal,
  };
}

const longArgs = voiceAgentToolArgsSchemas.request_handoff.parse({
  initiated_by: "customer_request",
  reason_summary: "轉".repeat(61),
  customer_goal: "接".repeat(600),
});

// Simulate only the DB driver boundary. Both repositories issue their own SQL,
// including BEGIN/COMMIT/ROLLBACK and SET LOCAL lock_timeout.
function setup(options?: { failWithoutSqlState?: boolean }) {
  const events: string[] = [];
  const session = {
    voice_session_id: trusted.voiceSessionId,
    call_id: "call",
    provider_account_id: "acct-1",
    provider_call_id: "pcall-1",
    resource_scope_id: trusted.resourceScopeId,
    line_binding_id: "line-1",
    route_profile_id: "route-1",
    route_profile_version: 1,
    control_owner: "ai",
    dialog_state: "collecting",
    media_state: "active",
    conversation_mode: "active",
    commit_status: "none",
    recording_state: "capturing",
    confirmation_state: "none",
    outcome: null,
    input_epoch: 1,
    pending_input: false,
    last_resolved_input_epoch: 1,
    last_applied_control_sequence: 1,
    dialogue_snapshot_fence_version: 0,
    dialogue_snapshot_history_unavailable_floor: 0,
    lease_epoch: 1,
    session_version: 7,
    created_at: new Date(),
    updated_at: new Date(),
  };

  const driver = (via: string) => async (sql: string, values?: unknown[]) => {
    const trimmed = sql.trim();
    if (trimmed.includes("SELECT * FROM voice.session")) {
      return { rows: [session] };
    }
    if (trimmed === "SET LOCAL lock_timeout = '3s'") {
      events.push(`${via}:lock_timeout`);
      return { rows: [] };
    }
    if (trimmed.includes("UPDATE voice.session SET")) {
      events.push(`${via}:CAS`);
      return {
        rows: [
          { ...session, session_version: 8, dialog_state: "handoff_wait" },
        ],
      };
    }
    if (trimmed.includes("UPDATE voice.confirmation")) {
      events.push(`${via}:invalidate`);
      return { rows: [] };
    }
    if (
      trimmed.includes("WHERE handoff_id = $1") &&
      values?.[0] === "x".repeat(160)
    ) {
      throw Object.assign(new Error("invalid input syntax for type uuid"), {
        code: "22P02",
      });
    }
    if (trimmed.includes("INSERT INTO voice.handoff")) {
      const reason = String(values?.[4]);
      events.push(`${via}:insert ${reason.length}`);
      if (reason === "customer_requested") {
        throw new Error("queue unavailable for 0912345678");
      }
      if (options?.failWithoutSqlState) {
        throw new Error("connection lost for passenger 0912345678");
      }
      if (reason.length > 60) {
        throw Object.assign(
          new Error("value too long for type character varying(60)"),
          { code: "22001" },
        );
      }
    }
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(trimmed)) {
      events.push(trimmed);
    }
    return { rows: [] };
  };

  const db = {
    isEnabled: () => true,
    query: driver("pool"),
    connect: async () => ({
      query: driver("tx"),
      release: () => events.push("release"),
    }),
  } as unknown as DatabaseService;

  const sessions = new VoiceSessionRepository(db);
  const booking = new VoiceBookingRepository(db);
  const queue = new VoiceHandoffQueueService(
    new VoiceHandoffQueueRepository(db),
  );
  const service = new VoiceHandoffService(
    sessions,
    new VoiceSessionService(sessions),
    booking,
    queue,
  );

  return {
    events,
    service,
    tools: new VoiceHandoffToolPorts(booking, service),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("voice handoff queue atomicity and error handling", () => {
  it("rolls back the coordinator transfer if pressing zero cannot enqueue", async () => {
    const { service, events } = setup();
    await expect(
      service.initiateHandoff({
        voiceSessionId: trusted.voiceSessionId,
        expectedLeaseEpoch: 1,
        expectedSessionVersion: 7,
        reason: "customer_requested",
      }),
    ).rejects.toThrow("queue unavailable");
    expect(events).toEqual([
      "BEGIN",
      "tx:lock_timeout",
      "tx:CAS",
      "tx:insert 18",
      "ROLLBACK",
      "release",
    ]);
  });

  it.each(["get_handoff_status", "cancel_handoff"] as const)(
    "rejects a non-UUID opaque reference for %s without a PostgreSQL cast error",
    async (name) => {
      const { tools } = setup();
      const result = await tools.executeHandoffTool(
        { name, args: { handoff_ref: "x".repeat(160) } },
        makeContext(),
      );
      expect(voiceToolExecutionResultSchema.parse(result)).toMatchObject({
        outcome: "rejected",
        error_code: "RESOURCE_NOT_ACCESSIBLE",
      });
    },
  );

  it("rolls back the session and ticket when an old database rejects character 61", async () => {
    const { service, events } = setup();
    await expect(
      service.enqueueWaitingHandoff({
        voiceSessionId: trusted.voiceSessionId,
        expectedLeaseEpoch: 1,
        reasonSummary: longArgs.reason_summary,
        customerGoal: longArgs.customer_goal,
        initiatedBy: longArgs.initiated_by,
      }),
    ).rejects.toMatchObject({ code: "22001" });
    expect(events).toEqual([
      "BEGIN",
      "tx:lock_timeout",
      "tx:CAS",
      "tx:invalidate",
      "tx:insert 61",
      "ROLLBACK",
      "release",
    ]);
  });

  it("returns an honest, sanitized unavailable result via VoiceHandoffToolPorts and logs only SQLSTATE", async () => {
    const warnSpy = vi
      .spyOn(Logger, "warn")
      .mockImplementation(() => undefined);
    const { tools } = setup();
    const result = await tools.executeHandoffTool(
      { name: "request_handoff", args: longArgs },
      makeContext(),
    );

    expect(voiceToolExecutionResultSchema.parse(result)).toMatchObject({
      tool: "request_handoff",
      outcome: "unavailable",
      error_code: "CAPABILITY_UNAVAILABLE",
      retryable: true,
      data: { status: "unavailable" },
      correlation_ref: trusted.executionRef,
    });
    expect(result.data).not.toHaveProperty("handoff_ref");
    expect(result.data).not.toHaveProperty("conversation_mode");
    expect(result.suggested_next_actions).toBeUndefined();
    expect(result.error_message).not.toContain("character varying");
    expect(result.error_message).not.toContain("轉".repeat(5));
    expect(result.error_message).not.toContain("接".repeat(5));
    expect(warnSpy).toHaveBeenCalledWith(
      "request_handoff failed (SQLSTATE=22001)",
      "VoiceHandoffToolPorts",
    );
  });

  it("logs SQLSTATE=unknown without leaking error details when failure has no SQLSTATE", async () => {
    const warnSpy = vi
      .spyOn(Logger, "warn")
      .mockImplementation(() => undefined);
    const { tools } = setup({ failWithoutSqlState: true });
    const result = await tools.executeHandoffTool(
      { name: "request_handoff", args: longArgs },
      makeContext(),
    );

    expect(voiceToolExecutionResultSchema.parse(result)).toMatchObject({
      tool: "request_handoff",
      outcome: "unavailable",
      error_code: "CAPABILITY_UNAVAILABLE",
      retryable: true,
      data: { status: "unavailable" },
    });
    expect(warnSpy).toHaveBeenCalledWith(
      "request_handoff failed (SQLSTATE=unknown)",
      "VoiceHandoffToolPorts",
    );
    expect(warnSpy.mock.calls[0]?.[0]).not.toContain("0912345678");
  });

  it("maps 4xx ApiRequestError from enqueueWaitingHandoff to rejected tool outcomes and propagates abort", async () => {
    const { tools, service } = setup();
    vi.spyOn(service, "enqueueWaitingHandoff").mockRejectedValueOnce(
      new ApiRequestError(409, "VOICE_SESSION_NOT_OWNER", "Lease changed."),
    );
    const ownerChanged = await tools.executeHandoffTool(
      { name: "request_handoff", args: longArgs },
      makeContext(),
    );
    expect(ownerChanged).toMatchObject({
      tool: "request_handoff",
      outcome: "rejected",
      error_code: "OWNER_CHANGED",
      data: {},
    });

    vi.spyOn(service, "enqueueWaitingHandoff").mockRejectedValueOnce(
      new ApiRequestError(409, "VOICE_DRAFT_STALE", "Version changed."),
    );
    const stale = await tools.executeHandoffTool(
      { name: "request_handoff", args: longArgs },
      makeContext(),
    );
    expect(stale).toMatchObject({
      tool: "request_handoff",
      outcome: "rejected",
      error_code: "RESOURCE_NOT_ACCESSIBLE",
      data: {},
    });

    const controller = new AbortController();
    vi.spyOn(service, "enqueueWaitingHandoff").mockImplementationOnce(
      async () => {
        controller.abort();
        throw new Error("aborted in flight");
      },
    );
    await expect(
      tools.executeHandoffTool(
        { name: "request_handoff", args: longArgs },
        makeContext(controller.signal),
      ),
    ).rejects.toBeDefined();
  });
});
