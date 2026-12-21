import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { trustedExecutionContextSchema } from "@drts/contracts";
import type { createJourneyHarness } from "../w7-journey-geo/postgres-harness";
import { assertRebookAttemptSequence } from "./attempt-sequence";
import { readRebookConfirmations } from "./confirmation-readback";
import { assertRebookOperationProjections } from "./operation-projection";
import {
  assertRebookOperations,
  readRebookOperations,
} from "./operation-readback";
import {
  assertRebookEvidenceSequence,
  captureRebookCommand,
} from "./rebook-evidence-sequence";

type Harness = ReturnType<typeof createJourneyHarness>;
type Context = Parameters<Harness["ports"]["executeToolCall"]>[1];
type Sequence = Parameters<typeof assertRebookEvidenceSequence>;
type Plan = Sequence[0];
type Pair = Sequence[1];

const receiptWrite = "INSERT INTO voice.command_receipt";
// A second plan can capture the same prepared proposal. Keep dispatch
// identities on the isolated harness too, without sharing them across tests.
const histories = new WeakMap<
  Harness["database"],
  {
    active: boolean;
    proposals: Set<string>;
    executions: Set<string>;
  }
>();

function captureFaultCommand(
  database: Harness["database"],
  plan: Plan,
  trusted: Context["trustedContext"],
) {
  const history = histories.get(database) ?? {
    active: false,
    proposals: new Set<string>(),
    executions: new Set<string>(),
  };
  const execution = JSON.stringify([
    plan.keys.session.sid,
    trusted.executionRef,
  ]);
  ok(!history.active, "concurrent confirmation fault");
  ok(
    !history.proposals.has(plan.proposalId) &&
      !history.executions.has(execution),
    "repeated replacement fault",
  );
  captureRebookCommand(plan, trusted);
  history.proposals.add(plan.proposalId);
  history.executions.add(execution);
  history.active = true;
  histories.set(database, history);
  return history;
}

// #3817 exposes no hit flag. Observe the rejected query on its own checkout
// and require the very same error at the domain boundary. Never inject here.
// VoiceDomainToolPorts.executeConfirmedProposalEffect binds the replacement
// intent, brand and call at $2..$4 and the new order at $6.
async function rejectReceiptWrite(
  h: Harness,
  plan: Plan,
  proposalRef: string,
  context: Context,
) {
  const { database } = h;
  const { keys } = plan;
  const connect = database.connect;
  let writes = 0;
  let fault: Error | undefined;
  let rolledBack = false;

  const history = captureFaultCommand(database, plan, context.trustedContext);
  const toolCall = Object.freeze({
    name: "respond_to_confirmation",
    args: Object.freeze({ proposal_ref: proposalRef, decision: "confirm" }),
  });
  try {
    database.connect = async () => {
      const client = await connect.call(database);
      let failedHere = false;
      async function query(sql: string, params?: unknown[]) {
        const receipt = sql.split("(", 1)[0]?.trim() === receiptWrite;
        if (receipt) writes++;
        try {
          const result = await client.query(sql, params);
          if (failedHere && sql === "ROLLBACK") rolledBack = true;
          return result;
        } catch (error) {
          if (
            receipt &&
            error instanceof Error &&
            error.message === "injected connection loss before write" &&
            params?.[1] === keys.replacement.intentId &&
            params[2] === keys.session.brandId &&
            params[3] === keys.session.callId &&
            typeof params[5] === "string" &&
            params[5].trim() &&
            params[5] !== keys.originalOrderId
          ) {
            failedHere = true;
            fault = error;
          }
          throw error;
        }
      }
      return new Proxy(client, {
        get(target, prop) {
          return prop === "query" ? query : Reflect.get(target, prop);
        },
      });
    };
    h.failNextConfirmationWrite(receiptWrite);
    try {
      await h.ports.executeToolCall(toolCall, context);
    } catch (error) {
      if (!fault || error !== fault) throw error;
      strictEqual(writes, 1, "repeated receipt write");
      ok(rolledBack, "receipt transaction did not roll back");
      // Only these fields are needed for the hosted trace. Omit context,
      // SQL parameters and the stack of the rejected query.
      return { toolCall, write: receiptWrite, message: fault.message };
    }
    throw new Error("replacement returned without the injected rejection");
  } finally {
    database.connect = connect;
    history.active = false;
  }
}

type Fault = Awaited<ReturnType<typeof observeReplacementFault>>;
// Reserve before the first await. Failed and concurrent invocations cannot
// supply evidence or rerun the confirmation under a different executionRef.
const attempts = new WeakMap<
  Plan,
  {
    // Rollback leaves no answer in SQL. Keep the dispatched answer off the trace.
    answer: Pair["replacement"]["answer"];
    before: Fault["rows"];
    rows: Fault["rows"];
    armed: Fault["armed"];
    confirmationRows: Fault["rollback"]["confirmationRows"];
    atRead: Fault;
  } | null
>();

/**
 * VOICE-W7-REBOOK-PG-20261212, w7-r03-rebook.integration.test.ts.
 * After cancellation and both presentations, pass the isolated #3817 harness
 * and authorized context with the replacement answer. This helper owns the
 * first capture and dispatch. On a miss discard the journey (the harness
 * may still have an armed fault). Retain failure for the hosted trace.
 * Retry and replay use #4208 as usual.
 */
export async function observeReplacementFault(
  h: Harness,
  plan: Plan,
  pair: Pair,
  context: Context,
) {
  const { keys } = plan;
  const { proposal } = pair.replacement;
  // The caller may prepare another turn while the initial reads are pending.
  // Validate and dispatch the same snapshot, keeping cancellation live.
  const { signal, ...input } = context;
  const dispatch = Object.freeze({ ...structuredClone(input), signal });
  const { claims, trustedContext: trusted, verifiedCallScope } = dispatch;
  const executionRef = trustedExecutionContextSchema.shape.executionRef.parse(
    trusted.executionRef,
  );
  strictEqual(trusted.executionRef, executionRef, "command execution");
  strictEqual(claims.voiceSessionId, keys.session.sid, "claim session");
  strictEqual(claims.leaseEpoch, keys.leaseEpoch, "claim lease");
  strictEqual(claims.resourceScopeId, plan.scopeId, "claim scope");
  if (trusted.resourceScopeId !== undefined)
    strictEqual(trusted.resourceScopeId, plan.scopeId, "trusted scope");
  if (verifiedCallScope)
    strictEqual(
      verifiedCallScope.resourceScope.brandId,
      keys.session.brandId,
      "verified brand",
    );
  strictEqual(proposal.proposal_id, plan.proposalId, "prepared proposal");
  strictEqual(proposal.payload_hash, plan.payloadHash, "prepared payload");
  strictEqual(
    proposal.proposal_ref,
    `prop_new_${keys.attemptRef}`,
    "replacement proposal",
  );
  const answer = trusted.confirmationUtterance;
  ok(
    answer && isDeepStrictEqual(answer, pair.replacement.answer),
    "replacement answer",
  );
  strictEqual(trusted.providerCallId, answer.providerCallId, "answer call");
  strictEqual(
    trusted.providerResponseId,
    answer.providerResponseId,
    "answer response",
  );
  deepStrictEqual(
    trusted.sourceUtteranceRefs,
    [answer.sourceUtteranceRef],
    "answer source",
  );
  Object.freeze(answer);
  Object.freeze(trusted.sourceUtteranceRefs);
  Object.freeze(trusted);

  ok(!attempts.has(plan), "repeated replacement fault");
  attempts.set(plan, null);
  const expected = { state: "drafting" } as const;
  const before = await readRebookOperations(h.read(), keys);
  assertRebookOperations(keys, before, expected);
  const originalProduct = before.orders[0]?.service_product_code;
  ok(
    originalProduct?.trim() && originalProduct !== plan.product,
    "expected cross-product rebook",
  );
  const armed = await readRebookConfirmations(h.read(), pair);
  ok(
    context.trustedContext === input.trustedContext,
    "changed trusted context",
  );
  strictEqual(
    context.trustedContext.executionRef,
    executionRef,
    "command execution",
  );
  const failure = await rejectReceiptWrite(
    h,
    plan,
    proposal.proposal_ref,
    dispatch,
  );
  strictEqual(
    context.trustedContext.executionRef,
    executionRef,
    "command execution",
  );

  const rows = await readRebookOperations(h.read(), keys);
  const receipt = (ref: string) =>
    h.repository.findOperationReceiptByExecutionRef(keys.session.sid, ref);
  const rollback = {
    executionRef,
    expected,
    response: null,
    readback: null,
    cancellation: await receipt(keys.cancellation.operationRef),
    replacement: await receipt(keys.replacement.operationRef),
    confirmationRows: await readRebookConfirmations(h.read(), pair),
  };
  assertRebookAttemptSequence(keys, [
    { rows: before, expected },
    { rows, expected },
  ]);
  assertRebookOperationProjections(keys, { ...rollback, rows });
  strictEqual(
    rollback.cancellation?.taskRef,
    keys.taskRef,
    "cancellation task",
  );
  ok(
    rollback.confirmationRows.confirmations !== armed.confirmations,
    "reused armed confirmation",
  );
  // The two jsonb_agg results need not use the same order. #4208 checks
  // exact cardinality, ticket/answer binding and consumption on the full trip.
  const { confirmationRows } = rollback;
  for (const table of [
    "sessions",
    "proposals",
    "confirmations",
    "orders",
    "audits",
  ] as const) {
    const previous: unknown[] = armed[table];
    const current: unknown[] = confirmationRows[table];
    strictEqual(current.length, previous.length, "confirmation count changed");
    deepStrictEqual(
      new Set(current),
      new Set(previous),
      "confirmation changed",
    );
  }
  const observed = {
    armed,
    rows,
    rollback,
    failure: Object.freeze({ ...failure, executionRef }),
  };
  attempts.set(plan, {
    answer,
    before,
    rows,
    armed,
    confirmationRows,
    atRead: structuredClone(observed),
  });
  return observed;
}

/** Combine rollback with the actual entry/result and a new
 * readRebookFollowupSnapshot after tracking. Keep the pre-sync rows separate.
 * #4208 checks the entire command history, including extra reconnect reads. */
export function assertReplacementFaultSequence(...args: Sequence) {
  const [plan, pair, armed, steps] = args;
  const observed = attempts.get(plan);
  ok(observed, "missing injected replacement fault");
  ok(
    isDeepStrictEqual(pair.replacement.answer, observed.answer),
    "changed fault answer",
  );
  const first = steps.find((step) => step.entry !== "read");
  ok(first, "missing rollback command");
  const { atRead } = observed;
  strictEqual(
    first.executionRef,
    atRead.rollback.executionRef,
    "wrong fault execution",
  );
  ok(
    armed === observed.armed &&
      first.confirmationRows === observed.confirmationRows,
    "wrong fault confirmation source",
  );
  deepStrictEqual(armed, atRead.armed, "changed armed confirmation");
  deepStrictEqual(
    first.confirmationRows,
    atRead.rollback.confirmationRows,
    "changed rollback confirmation",
  );
  deepStrictEqual(
    first.cancellation,
    atRead.rollback.cancellation,
    "changed cancellation receipt",
  );
  ok(
    !steps.some(
      (step) => step.rows === observed.rows || step.rows === observed.before,
    ),
    "reused fault snapshot",
  );
  assertRebookAttemptSequence(plan.keys, [
    { rows: atRead.rows, expected: atRead.rollback.expected },
    { rows: first.rows, expected: first.expected },
  ]);
  assertRebookEvidenceSequence(...args);
}
