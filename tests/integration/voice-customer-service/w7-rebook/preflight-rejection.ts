import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  trustedExecutionContextSchema,
  voiceAgentToolCallSchema,
  voiceToolExecutionResultSchema,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import { computePayloadHash } from "../../../../apps/api/src/common/idempotency/canonical-json";
import type { VoiceToolDomainPorts } from "../../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import {
  assertPreflightPreserved,
  readPreflightSnapshot,
  type PreflightKeys,
  type PreflightRows,
} from "./preflight-preservation";

type Invocation = Parameters<VoiceToolDomainPorts["executeToolCall"]>;
type Keys = PreflightKeys & { leaseEpoch: number };

// The W7 harness calls the domain port directly. Its makeCtx supplies scope
// through claims and only a subset of the media worker's trusted context.
const executionSchema = trustedExecutionContextSchema
  .pick({ voiceSessionId: true, executionRef: true, leaseEpoch: true })
  .strip();

function assertContext(
  keys: Keys,
  scopeId: string,
  context: Invocation[1],
  executions: Set<string>,
) {
  const { claims, trustedContext, authorizedOrderIds, verifiedCallScope } =
    context;
  const trusted = executionSchema.parse(trustedContext);
  // The domain receives the original context, before any schema trimming.
  strictEqual(
    trustedContext.voiceSessionId,
    keys.session.sid,
    "trusted session",
  );
  strictEqual(trusted.leaseEpoch, keys.leaseEpoch, "trusted lease");
  strictEqual(claims.voiceSessionId, keys.session.sid, "claim session");
  strictEqual(claims.leaseEpoch, keys.leaseEpoch, "claim lease");
  strictEqual(claims.resourceScopeId, scopeId, "claim scope");
  if (trustedContext.resourceScopeId !== undefined)
    strictEqual(trustedContext.resourceScopeId, scopeId, "trusted scope");
  if (trustedContext.routeProfileVersion !== undefined)
    strictEqual(
      trustedContext.routeProfileVersion,
      claims.routeProfileVersion,
      "trusted route",
    );
  if (trustedContext.controlOwner !== undefined)
    strictEqual(trustedContext.controlOwner, "ai", "trusted owner");
  if (verifiedCallScope)
    strictEqual(
      verifiedCallScope.resourceScope.brandId,
      keys.session.brandId,
      "verified brand",
    );
  ok(
    authorizedOrderIds.includes(keys.originalOrderId),
    "unauthorized original",
  );
  const { executionRef } = trusted;
  strictEqual(
    executionRef,
    trustedContext.executionRef,
    "execution whitespace",
  );
  ok(!executions.has(executionRef), "reused execution");
  executions.add(executionRef);
  return trusted;
}

function assertRefusal(result: VoiceToolExecutionResult) {
  // 8667e573 prepareReplacement / prepareRebookCancellation. In particular,
  // service outages share CAPABILITY_UNAVAILABLE and must not count. Neither
  // denial echoes a task, order or operation. Correlate via the invocation.
  if (result.tool === "prepare_booking") {
    strictEqual(result.outcome, "unavailable", "preflight outcome");
    strictEqual(result.error_code, "CAPABILITY_UNAVAILABLE", "preflight code");
    strictEqual(
      result.error_message,
      "無法核實新產品、車型、人數或服務資格，原單保留，請轉人工協助。",
      "qualification refusal",
    );
  } else {
    strictEqual(result.outcome, "rejected", "cancellation outcome");
    strictEqual(
      result.error_code,
      "ORDER_VERSION_CHANGED",
      "cancellation code",
    );
    strictEqual(
      result.error_message,
      "新方案或原單條件已失效，請重新核對。",
      "unqualified cancellation",
    );
  }
  deepStrictEqual(result.data, {}, "unexpected refusal payload");
  ok(
    !result.retryable &&
      !result.retry_deadline_at &&
      !result.suggested_next_actions?.length,
    "unexpected refusal action",
  );
}

// VoiceDomainToolPorts.deterministicRef for #3887's two event appends.
// A second attempt on this order can have exactly the same task_ref.
function eventRef(sid: string, result: VoiceToolExecutionResult) {
  const digest = createHash("sha256")
    .update(`${sid}:${result.tool}:${result.correlation_ref}`)
    .digest("hex");
  return `rebook_${digest.slice(0, 12)}`;
}

function assertAttempt(
  before: PreflightRows,
  after: PreflightRows,
  change: VoiceToolExecutionResult,
  preview: VoiceToolExecutionResult,
  changes: Record<string, unknown>,
) {
  // #4183 also supports later retries with a rejected command. Neither
  // prepare step of this isolated refusal should issue a command or intent.
  strictEqual(
    after.receipts.length,
    before.receipts.length,
    "unexpected preflight command",
  );
  strictEqual(
    after.intents.length,
    before.intents.length,
    "unexpected preflight intent",
  );
  const prior = new Set(before.events.map((e) => e.event_ref));
  const added = after.events.filter((e) => !prior.has(e.event_ref));
  strictEqual(added.length, 2, "expected fresh request and preflight");
  const request = added.find(
    (e) => e.event_type === "booking_replacement_requested",
  );
  const attempt = added.find(
    (e) => e.event_type === "booking_replacement_preflight",
  );
  ok(request && attempt, "missing request or preflight");
  strictEqual(request.task_ref, change.data.task_ref, "persisted task");
  strictEqual(
    request.event_ref,
    eventRef(request.voice_session_id, change),
    "request execution",
  );
  strictEqual(
    attempt.event_ref,
    eventRef(attempt.voice_session_id, preview),
    "preflight execution",
  );
  strictEqual(attempt.causation_ref, request.event_ref, "preflight cause");
  // This scenario only changes on-demand timing, count and capability.
  const hashes = Object.fromEntries(
    Object.entries(changes).map(([field, value]) => [
      field,
      computePayloadHash(value),
    ]),
  );
  deepStrictEqual(
    request.public_projection.field_hashes,
    hashes,
    "persisted changes",
  );
  strictEqual(
    request.public_projection.changes_hash,
    computePayloadHash(hashes),
    "persisted change digest",
  );
}

/**
 * VOICE-W7-REBOOK-PG-20261212, w7-r03-rebook.integration.test.ts, VA-B11.
 * After creating a taxi and looking up its replacement_task_ref, pass h.read(),
 * h.ports, the original keys and lease, and three [toolCall, authorizedCtx]
 * pairs. Only this helper dispatches these probes. Keep the returned trace
 * with the hosted evidence. No confirmation or successful rebook is run here.
 */
export async function observePreflightRejection(
  db: Parameters<typeof readPreflightSnapshot>[0],
  ports: VoiceToolDomainPorts,
  keys: Keys,
  change: Invocation,
  preview: Invocation,
  cancellation: Invocation,
) {
  strictEqual(keys.originalProductCode, "taxi_realtime", "original taxi");
  const before = await readPreflightSnapshot(db, keys);
  const scopeId = before.sessions[0]?.resource_scope_id;
  ok(scopeId, "missing original scope");
  const executions = new Set<string>();
  const execute = async (toolCall: Invocation[0], context: Invocation[1]) => {
    const trusted = assertContext(keys, scopeId, context, executions);
    const sent = structuredClone(toolCall);
    const raw = await ports.executeToolCall(sent, context);
    deepStrictEqual(sent, toolCall, "tool call changed");
    const result = voiceToolExecutionResultSchema.parse(raw);
    strictEqual(result.tool, toolCall.name, "response tool");
    strictEqual(
      raw.correlation_ref,
      trusted.executionRef,
      "response execution",
    );
    return { toolCall, trusted, result };
  };

  const request = voiceAgentToolCallSchema.parse(change[0]);
  ok(request.name === "prepare_booking_change", "change tool");
  strictEqual(request.args.booking_ref, keys.originalOrderId, "change order");
  const { changes } = request.args;
  deepStrictEqual(
    changes,
    {
      passenger_count: 6,
      required_capabilities: ["wheelchair"],
      timing: { mode: "on_demand" },
    },
    "six-person wheelchair change",
  );
  const requested = await execute(request, change[1]);
  const { data, outcome, error_code, suggested_next_actions } =
    requested.result;
  strictEqual(outcome, "ok", "change outcome");
  strictEqual(error_code, undefined, "change error");
  deepStrictEqual(
    suggested_next_actions,
    ["prepare_booking"],
    "change next action",
  );
  const task = data.task_ref;
  ok(
    typeof task === "string" && /^task_rebook_\S+$/.test(task),
    "missing rebook task",
  );
  if (request.args.task_ref !== undefined)
    strictEqual(request.args.task_ref, task, "change task");
  strictEqual(data.booking_ref, keys.originalOrderId, "requested order");
  strictEqual(
    data.order_version,
    before.orders[0]?.aggregate_version,
    "requested version",
  );
  strictEqual(data.requires_rebooking, true, "replacement required");
  // The port only reports the pending request and an explanatory message.
  const requestFields = [
    "task_ref",
    "booking_ref",
    "order_version",
    "requires_rebooking",
    "message",
  ];
  ok(
    Object.keys(data).every((key) => requestFields.includes(key)),
    "executable change",
  );

  const plan = voiceAgentToolCallSchema.parse(preview[0]);
  ok(plan.name === "prepare_booking", "preflight tool");
  strictEqual(plan.args.task_ref, task, "preflight task");
  strictEqual(
    plan.args.product_preference,
    "accessible_van",
    "preflight product",
  );
  strictEqual(
    plan.args.passenger_count,
    changes.passenger_count,
    "preflight passengers",
  );
  deepStrictEqual(
    plan.args.required_capabilities,
    changes.required_capabilities,
    "preflight capabilities",
  );
  deepStrictEqual(plan.args.timing, changes.timing, "preflight timing");
  const prepared = await execute(plan, preview[1]);
  assertRefusal(prepared.result);

  const cancel = voiceAgentToolCallSchema.parse(cancellation[0]);
  ok(cancel.name === "prepare_booking_cancellation", "cancellation tool");
  strictEqual(cancel.args.task_ref, task, "cancellation task");
  strictEqual(
    cancel.args.booking_ref,
    keys.originalOrderId,
    "cancellation order",
  );
  const blocked = await execute(cancel, cancellation[1]);
  assertRefusal(blocked.result);

  const after = await readPreflightSnapshot(db, keys);
  assertPreflightPreserved(keys, before, after);
  assertAttempt(before, after, requested.result, prepared.result, changes);
  return { before, requested, prepared, blocked, after };
}
