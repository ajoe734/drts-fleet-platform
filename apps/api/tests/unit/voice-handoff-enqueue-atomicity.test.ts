import { describe, expect, it } from "vitest";
import {
  voiceAgentToolArgsSchemas,
  voiceToolExecutionResultSchema,
} from "@drts/contracts";

import type { DatabaseService } from "../../src/common/db";
import { VoiceHandoffQueueRepository } from "../../src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../src/modules/callcenter/voice-handoff-queue.service";
import { VoiceBookingRepository } from "../../src/modules/voice-booking/voice-booking.repository";
import {
  createVoiceHandoffCoordinationPort,
  VoiceHandoffToolPorts,
  type HandoffExecutionContext,
} from "../../src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceHandoffService } from "../../src/modules/voice-booking/voice-handoff.service";
import { VoiceSessionRepository } from "../../src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../src/modules/voice-booking/voice-session.service";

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
const context: HandoffExecutionContext = {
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
  signal: new AbortController().signal,
};

const args = voiceAgentToolArgsSchemas.request_handoff.parse({
  initiated_by: "customer_request",
  reason_summary: "轉".repeat(61),
  customer_goal: "接".repeat(600),
});

// Simulate only the driver boundary. Both repositories issue their own SQL,
// including BEGIN/COMMIT/ROLLBACK. Real column capacity is tested on hosted PG.
function setup() {
  const events: string[] = [];
  const session = {
    voice_session_id: trusted.voiceSessionId,
    call_id: "call",
    resource_scope_id: trusted.resourceScopeId,
    control_owner: "ai",
    dialog_state: "collecting",
    lease_epoch: 1,
    session_version: 7,
    created_at: new Date(),
    updated_at: new Date(),
  };
  const driver = (via: string) => async (sql: string, values?: unknown[]) => {
    if (sql.includes("SELECT * FROM voice.session")) return { rows: [session] };
    if (sql.includes("UPDATE voice.session")) {
      events.push(via + ":CAS");
      return {
        rows: [
          { ...session, session_version: 8, dialog_state: "handoff_wait" },
        ],
      };
    }
    if (sql.includes("UPDATE voice.confirmation"))
      events.push(via + ":invalidate");
    if (sql.includes("INSERT INTO voice.handoff")) {
      const reason = String(values?.[4]);
      events.push(via + ":insert " + reason.length);
      if (reason.length > 60) {
        throw Object.assign(
          new Error("value too long for type character varying(60)"),
          { code: "22001" },
        );
      }
    }
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) events.push(sql);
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
    coordination: createVoiceHandoffCoordinationPort(service),
  };
}

describe("request_handoff failed enqueue", () => {
  it("rolls back the session and ticket when an old database rejects character 61", async () => {
    const { service, events } = setup();
    await expect(
      service.enqueueWaitingHandoff({
        voiceSessionId: trusted.voiceSessionId,
        expectedLeaseEpoch: 1,
        reasonSummary: args.reason_summary,
        customerGoal: args.customer_goal,
        initiatedBy: args.initiated_by,
      }),
    ).rejects.toMatchObject({ code: "22001" });
    expect(events).toEqual([
      "BEGIN",
      "tx:CAS",
      "tx:invalidate",
      "tx:insert 61",
      "ROLLBACK",
      "release",
    ]);
  });

  it.each(["tool", "coordination"])(
    "returns an honest, sanitized %s result",
    async (path) => {
      const { tools, coordination } = setup();
      const result =
        path === "tool"
          ? await tools.executeHandoffTool(
              { name: "request_handoff", args },
              context,
            )
          : await coordination.requestHandoff(args, {
              trusted,
              conversationMode: "active",
              grant: null,
              activeTaskRef: null,
            });
      expect(voiceToolExecutionResultSchema.parse(result)).toMatchObject({
        tool: "request_handoff",
        outcome: "unavailable",
        error_code: "CAPABILITY_UNAVAILABLE",
        data: { status: "unavailable" },
        correlation_ref: trusted.executionRef,
      });
      expect(result.data).not.toHaveProperty("handoff_ref");
      expect(result.data).not.toHaveProperty("conversation_mode");
      expect(result.suggested_next_actions).toBeUndefined();
      expect(result.error_message).not.toContain("character varying");
    },
  );
});
