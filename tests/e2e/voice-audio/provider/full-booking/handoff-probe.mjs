// Boundary probe only. No HTTP, PG, tool execution or fixture writes.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import test from "node:test";
import filter from "../../../../../apps/api/src/common/snake-case.exception-filter.ts";
import handoffs from "../../../../../apps/api/src/modules/voice-booking/voice-handoff.service.ts";
import queues from "../../../../../apps/api/src/modules/callcenter/voice-handoff-queue.service.ts";
import repositories from "../../../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository.ts";
import contracts from "../../../../../packages/contracts/src/voice-agent-tools.ts";
import { formatSafeStructuredLog } from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  handoffFailure,
  observeHandoffFailures,
} from "./handoff-observation.mjs";

const { DatabaseError } = createRequire(
  new URL("../../../../../apps/api/package.json", import.meta.url),
)("pg");
const secret = "private@example.invalid";

test("the Nest 500 response is unmodified and only known handoff symbols leave the filter", () => {
  const exception = Object.assign(new DatabaseError(secret, 1, "error"), {
    code: "23505",
    table: "handoff",
    constraint: "uq_voice_handoff_active_session",
    detail: secret,
    stack: `error: ${secret}\n    at async VoiceHandoffQueueRepository.save (/private:1:1)`,
  });
  const observations = [];
  const target = new filter.SnakeCaseExceptionFilter();
  const results = [];
  const req = {
    method: "POST",
    path: "/api/callcenter/voice/sessions/unit/tool-executions",
    body: { toolCall: { name: "request_handoff" } },
  };
  const host = {
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => ({
        status: (status) => ({
          json: (body) => results.push({ status, body }),
        }),
      }),
    }),
  };
  target.catch(exception, host);
  observeHandoffFailures(target, (value) => observations.push(value));
  target.catch(exception, host);
  req.body.toolCall.name = "list_bookings";
  target.catch(exception, host);
  assert.equal(results[0].status, 500);
  for (const { body } of results) {
    assert.match(body.error.trace_id, /^[a-f0-9-]{36}$/);
    delete body.error.trace_id;
  }
  assert.deepEqual(results[1], results[0]);
  assert.deepEqual(results[2], results[0]);
  assert.deepEqual(JSON.parse(formatSafeStructuredLog(observations)), [
    {
      error_class: "DatabaseError",
      sqlstate: "23505",
      table: "handoff",
      constraint: "uq_voice_handoff_active_session",
      function_name: "VoiceHandoffQueueRepository.save",
    },
  ]);
  Object.assign(exception, {
    code: secret,
    table: secret,
    constraint: secret,
    stack: secret,
  });
  assert.deepEqual(handoffFailure(exception), {
    error_class: "DatabaseError",
    sqlstate: null,
    table: null,
    constraint: null,
    function_name: null,
  });
});

test("a valid reason reaches the queue beyond V0086 width and a failed save leaves the CAS in place", async () => {
  // Exercise the production handoff and queue methods. Only the session store,
  // snapshot source and final database I/O are substituted. No PG claim.
  const migration = readFileSync(
    new URL(
      "../../../../../infra/migrations/V0086__voice_persistence_domain_schema.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const width = Number(
    /CREATE TABLE IF NOT EXISTS voice\.handoff \([^;]+?reason varchar\((\d+)\)/.exec(
      migration,
    )?.[1],
  );
  assert.equal(width, 60);
  const args = contracts.voiceAgentToolArgsSchemas.request_handoff.parse({
    initiated_by: "customer_request",
    customer_goal: "unit",
    reason_summary: "甲".repeat(width + 1),
  });
  const session = {
    voiceSessionId: "unit",
    callId: "call",
    resourceScopeId: "scope",
    sessionVersion: 1,
    controlOwner: "ai",
    dialogState: "admitted",
    leaseEpoch: 1,
  };
  const events = [];
  const repository = new repositories.VoiceHandoffQueueRepository({
    isEnabled: () => true,
    async query(sql, params) {
      if (sql.includes("SELECT * FROM voice.handoff")) return { rows: [] };
      assert.match(sql, /INSERT INTO voice\.handoff/);
      assert.equal(params[4], args.reason_summary);
      events.push("save");
      throw Object.assign(new DatabaseError(secret, 1, "error"), {
        code: "22001",
      });
    },
  });
  const service = new handoffs.VoiceHandoffService(
    {
      findSessionById: async () => ({ ...session }),
      async casUpdateSessionControl(id, version, patch) {
        assert.equal(id, session.voiceSessionId);
        assert.equal(version, session.sessionVersion);
        events.push("cas");
        Object.assign(session, patch, { sessionVersion: version + 1 });
        return { ...session };
      },
    },
    { getDialogueSnapshotRestoration: async () => null },
    undefined,
    new queues.VoiceHandoffQueueService(repository),
  );
  await assert.rejects(
    service.enqueueWaitingHandoff({
      voiceSessionId: session.voiceSessionId,
      initiatedBy: args.initiated_by,
      reasonSummary: args.reason_summary,
      customerGoal: args.customer_goal,
      expectedLeaseEpoch: session.leaseEpoch,
    }),
    (error) =>
      handoffFailure(error).sqlstate === "22001" &&
      handoffFailure(error).function_name ===
        "VoiceHandoffQueueRepository.save",
  );
  assert.deepEqual(events, ["cas", "save"]);
  assert.equal(session.dialogState, "handoff_wait");
  assert.equal(session.confirmationState, "invalidated");
});
