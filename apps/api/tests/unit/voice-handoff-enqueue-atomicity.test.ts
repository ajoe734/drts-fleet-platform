import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  voiceAgentToolArgsSchemas,
  voiceToolExecutionResultSchema,
  type VoiceAgentToolCall,
} from "@drts/contracts";

import { createCallbackFixture } from "../../../../tests/unit/voice-r03-callback-recipient-20261210/callback-fixture";
import { verifyCallbackContact } from "../../../../tests/unit/voice-r03-callback-recipient-20261210/verified-callback";
import { buildTrustedExecutionContext } from "../../../voice-media-worker/src/server/voice-api-client";
import { VoiceCapabilityGuard } from "../../src/common/auth/voice-capability.guard";
import { VoiceCapabilityService } from "../../src/common/auth/voice-capability.service";
import type { DatabaseService } from "../../src/common/db";
import { VoiceHandoffQueueRepository } from "../../src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../src/modules/callcenter/voice-handoff-queue.service";
import { VoiceBookingAuthorizationService } from "../../src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceBookingRepository } from "../../src/modules/voice-booking/voice-booking.repository";
import {
  createVoiceHandoffCoordinationPort,
  VoiceHandoffToolPorts,
  type HandoffExecutionContext,
} from "../../src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceHandoffService } from "../../src/modules/voice-booking/voice-handoff.service";
import { VoiceSessionRepository } from "../../src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../src/modules/voice-booking/voice-session.service";
import { VoiceToolGatewayService } from "../../src/modules/voice-booking/voice-tool-gateway.service";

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
function setup(onSessionRead?: (via: string) => void) {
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
    if (sql.includes("SELECT * FROM voice.session")) {
      onSessionRead?.(via);
      return { rows: [session] };
    }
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
    if (
      sql.includes("WHERE handoff_id = $1") &&
      values?.[0] === "x".repeat(160)
    ) {
      throw Object.assign(new Error("invalid input syntax for type uuid"), {
        code: "22P02",
      });
    }
    if (sql.includes("INSERT INTO voice.handoff")) {
      const reason = String(values?.[4]);
      events.push(via + ":insert " + reason.length);
      if (reason === "customer_requested") throw new Error("queue unavailable");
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

describe("voice handoff queue failures", () => {
  it("reports a failed admission read without claiming a queue item", async () => {
    const { tools, events } = setup(() => {
      throw new Error("session storage unavailable");
    });
    const result = await tools.executeHandoffTool(
      { name: "request_handoff", args },
      context,
    );
    expect(result).toMatchObject({
      outcome: "unavailable",
      error_code: "CAPABILITY_UNAVAILABLE",
    });
    expect(result.data).toEqual({ status: "unavailable" });
    expect(events).toEqual([]);
  });

  it("rolls back before CAS if the turn expires while locking the session", async () => {
    const controller = new AbortController();
    const { tools, events } = setup((via) => {
      if (via === "tx") controller.abort();
    });
    await expect(
      tools.executeHandoffTool(
        { name: "request_handoff", args },
        { ...context, signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(events).toEqual(["BEGIN", "ROLLBACK", "release"]);
  });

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
        context,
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

// Reuse the R03 SQL transport and external SMS/media fixtures. Keep worker
// reference generation, gateway parsing, grants and repository bindings real.
async function waitingCallback() {
  const h = await createCallbackFixture({
    callId: randomUUID(),
    claims: context.claims,
  });
  const handoffRef = await h.requestHandoff();
  expect(h.session.conversation_mode).toBe("handoff_wait");
  const verifier = new VoiceCapabilityService();
  vi.spyOn(verifier, "verify").mockReturnValue(context.claims);
  const gateway = new VoiceToolGatewayService(
    new VoiceCapabilityGuard(verifier, h.repository),
    h.repository,
    new VoiceBookingAuthorizationService(h.repository),
    h.ports,
    {
      headers: { authorization: "Bearer fixture" },
      deadline: Date.now() + 10_000,
      signal: new AbortController().signal,
    },
  );
  const execute = (toolCall: VoiceAgentToolCall, length: number) => {
    const trustedContext = buildTrustedExecutionContext({
      ...context.claims,
      sessionVersion: h.session.session_version,
      inputEpoch: h.session.input_epoch,
      providerResponseId: randomUUID(),
      providerCallId: randomUUID().padEnd(length - 5, "x"),
    });
    expect(trustedContext.executionRef).toHaveLength(length);
    return gateway.executeToolCall({ toolCall, trustedContext });
  };
  const prepare = (contactRef: string, taskRef: string, length: number) =>
    execute(
      {
        name: "prepare_callback",
        args: {
          contact_ref: contactRef,
          task_ref: taskRef,
          replace_handoff_ref: handoffRef,
          callback_window: "今天稍後",
          pending_goal: "請專員回撥",
        },
      },
      length,
    );
  return { h, execute, prepare, handoffRef };
}

describe("VA-H11 callback while waiting for a human", () => {
  it.each([120, 121, 160])(
    "preserves %i-character execution references through contact verification",
    async (length) => {
      const { h, execute } = await waitingCallback();
      const refs: string[] = [];
      await verifyCallbackContact(async (call) => {
        const result = await execute(call, length);
        expect(result.correlation_ref).toHaveLength(length);
        refs.push(result.correlation_ref);
        return result;
      });
      const events = await h.repository.listApplicationEvents(
        trusted.voiceSessionId,
      );
      expect(events.map((event) => event.causationRef)).toEqual([
        refs[0],
        refs[1],
        refs[1],
      ]);
    },
  );

  it.each([120, 121, 160])(
    "requires verified contact and keeps a %i-character task through replacement",
    async (length) => {
      const { h, execute, prepare, handoffRef } = await waitingCallback();
      const taskRef = "任".repeat(length);
      expect(await prepare("unverified", taskRef, length)).toMatchObject({
        outcome: "rejected",
        error_code: "IDENTITY_REQUIRED",
      });
      expect(
        await h.repository.listSessionIntents(trusted.voiceSessionId),
      ).toEqual([]);
      const contact = await verifyCallbackContact((call) => execute(call, 120));
      const proposal = await prepare(contact, taskRef, length);
      expect(proposal).toMatchObject({
        outcome: "ok",
        data: { task_ref: taskRef },
      });
      const ref = String(proposal.data.proposal_ref);
      expect(await h.repository.findProposalByRef(ref)).toMatchObject({
        taskRef,
      });
      expect(
        await h.repository.listSessionIntents(trusted.voiceSessionId),
      ).toMatchObject([{ taskRef }]);
      const confirm = await h.present(ref);
      expect(await confirm()).toMatchObject({
        outcome: "ok",
        data: { replaced_handoff_ref: handoffRef, receipt_status: "succeeded" },
      });
      const events = await h.repository.listApplicationEvents(
        trusted.voiceSessionId,
      );
      expect(events.at(-1)).toMatchObject({
        eventType: "schedule_callback_completed",
        taskRef,
      });
    },
  );

  it.each(["executionRef", "task_ref"])(
    "rejects a 161-character %s at the gateway before any query",
    async (field) => {
      const { h, prepare } = await waitingCallback();
      const query = vi.spyOn(h.db, "query");
      await expect(
        prepare(
          "contact",
          "任".repeat(field === "task_ref" ? 161 : 160),
          field === "executionRef" ? 161 : 160,
        ),
      ).rejects.toMatchObject({
        issues: [
          expect.objectContaining({
            code: "too_big",
            path: expect.arrayContaining([field]),
          }),
        ],
      });
      expect(query).not.toHaveBeenCalled();
    },
  );
});
