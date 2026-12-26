// Boundary probe only. No HTTP, PG, tool execution or fixture writes.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import test from "node:test";
import filter from "../../../../../apps/api/src/common/snake-case.exception-filter.ts";
import handoffs from "../../../../../apps/api/src/modules/voice-booking/voice-handoff.service.ts";
import sessions from "../../../../../apps/api/src/modules/voice-booking/voice-session.repository.ts";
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

test("a valid reason beyond V0086 width reaches the queue and a failed save rolls back the CAS", async () => {
  // Simulate a legacy 22001 at the driver boundary. V0151 widened the real
  // column. Both repositories must use the same client until rollback.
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
  const widened = readFileSync(
    new URL(
      "../../../../../infra/migrations/V0151__voice_handoff_reason_capacity.sql",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(widened, /ALTER COLUMN reason TYPE varchar\(600\)/);
  const args = contracts.voiceAgentToolArgsSchemas.request_handoff.parse({
    initiated_by: "customer_request",
    customer_goal: "unit",
    reason_summary: "甲".repeat(width + 1),
  });
  const session = {
    voice_session_id: "unit",
    call_id: "call",
    resource_scope_id: "scope",
    session_version: 1,
    control_owner: "ai",
    dialog_state: "admitted",
    lease_epoch: 1,
    created_at: new Date(),
    updated_at: new Date(),
  };
  const events = [];
  const client = {
    release: () => events.push("release"),
    async query(sql, params) {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) {
        events.push(sql);
        return { rows: [] };
      }
      if (sql.startsWith("SET LOCAL lock_timeout")) return { rows: [] };
      if (sql.includes("SELECT * FROM voice.session")) {
        assert.match(sql, /FOR UPDATE/);
        events.push("lock");
        return { rows: [session] };
      }
      if (sql.includes("SELECT * FROM voice.handoff")) return { rows: [] };
      if (sql.includes("UPDATE voice.session SET")) {
        assert.deepEqual(params.slice(0, 3), ["unit", 1, "handoff_wait"]);
        assert.equal(params[8], "invalidated");
        events.push("cas");
        return {
          rows: [{ ...session, session_version: 2, dialog_state: params[2] }],
        };
      }
      if (sql.includes("FROM voice.session s")) return { rows: [] };
      if (sql.includes("UPDATE voice.confirmation")) {
        events.push("invalidate");
        return { rows: [] };
      }
      assert.match(sql, /INSERT INTO voice\.handoff/);
      assert.equal(params[4], args.reason_summary);
      events.push("save");
      throw Object.assign(new DatabaseError(secret, 1, "error"), {
        code: "22001",
      });
    },
  };
  const database = {
    isEnabled: () => true,
    connect: async () => client,
    async query(sql, params) {
      assert.match(sql, /^SELECT \* FROM voice\.session /);
      assert.deepEqual(params, [session.voice_session_id]);
      return { rows: [session] };
    },
  };
  const repository = new repositories.VoiceHandoffQueueRepository(database);
  const service = new handoffs.VoiceHandoffService(
    new sessions.VoiceSessionRepository(database),
    { getDialogueSnapshotRestoration: async () => null },
    undefined,
    new queues.VoiceHandoffQueueService(repository),
  );
  await assert.rejects(
    service.enqueueWaitingHandoff({
      voiceSessionId: session.voice_session_id,
      initiatedBy: args.initiated_by,
      reasonSummary: args.reason_summary,
      customerGoal: args.customer_goal,
      expectedLeaseEpoch: session.lease_epoch,
    }),
    (error) =>
      handoffFailure(error).sqlstate === "22001" &&
      handoffFailure(error).function_name ===
        "VoiceHandoffQueueRepository.save",
  );
  assert.deepEqual(events, [
    "BEGIN",
    "lock",
    "cas",
    "invalidate",
    "save",
    "ROLLBACK",
    "release",
  ]);
});
