import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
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
const active = new WeakSet<Harness["database"]>();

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

  ok(!active.has(database), "concurrent confirmation fault");
  active.add(database);
  try {
    database.connect = async () => {
      const client = await connect.call(database);
      let failedHere = false;
      async function query(sql: string, params?: unknown[]) {
        const receipt = /^INSERT INTO voice\.command_receipt[\s(]/.test(
          sql.trimStart(),
        );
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
    captureRebookCommand(plan, context.trustedContext);
    h.failNextConfirmationWrite(receiptWrite);
    try {
      await h.ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision: "confirm" },
        },
        context,
      );
    } catch (error) {
      if (!fault || error !== fault) throw error;
      strictEqual(writes, 1, "repeated receipt write");
      ok(rolledBack, "receipt transaction did not roll back");
      return;
    }
    throw new Error("replacement returned without the injected rejection");
  } finally {
    database.connect = connect;
    active.delete(database);
  }
}

type Fault = Awaited<ReturnType<typeof observeReplacementFault>>;
// Reserve before the first await. Failed and concurrent invocations cannot
// supply evidence or rerun the confirmation under a different executionRef.
const attempts = new WeakMap<Plan, { source: Fault; atRead: Fault } | null>();

/**
 * VOICE-W7-REBOOK-PG-20261212, w7-r03-rebook.integration.test.ts.
 * After cancellation and both presentations, pass the isolated #3817 harness
 * and authorized context with the replacement answer. This helper owns the
 * first capture and dispatch. On a miss discard the journey (the harness
 * may still have an armed fault). Retry and replay use #4208 as usual.
 */
export async function observeReplacementFault(
  h: Harness,
  plan: Plan,
  pair: Pair,
  context: Context,
) {
  const { keys } = plan;
  const { proposal, answer } = pair.replacement;
  const { claims, trustedContext: trusted } = context;
  const executionRef = trustedExecutionContextSchema.shape.executionRef.parse(
    trusted.executionRef,
  );
  strictEqual(trusted.executionRef, executionRef, "command execution");
  strictEqual(claims.voiceSessionId, keys.session.sid, "claim session");
  strictEqual(claims.leaseEpoch, keys.leaseEpoch, "claim lease");
  strictEqual(claims.resourceScopeId, plan.scopeId, "claim scope");
  strictEqual(proposal.proposal_id, plan.proposalId, "prepared proposal");
  strictEqual(proposal.payload_hash, plan.payloadHash, "prepared payload");
  strictEqual(
    proposal.proposal_ref,
    `prop_new_${keys.attemptRef}`,
    "replacement proposal",
  );
  deepStrictEqual(trusted.confirmationUtterance, answer, "replacement answer");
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

  ok(!attempts.has(plan), "repeated replacement fault");
  attempts.set(plan, null);
  const expected = { state: "drafting" } as const;
  const before = await readRebookOperations(h.read(), keys);
  assertRebookOperations(keys, before, expected);
  const armed = await readRebookConfirmations(h.read(), pair);
  strictEqual(
    context.trustedContext.executionRef,
    executionRef,
    "command execution",
  );
  await rejectReceiptWrite(h, plan, proposal.proposal_ref, context);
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
  const observed = { armed, rows, rollback };
  attempts.set(plan, { source: observed, atRead: structuredClone(observed) });
  return observed;
}

/** Combine rollback with the actual entry/result and a new
 * readRebookFollowupSnapshot after tracking. Keep the pre-sync rows separate.
 * #4208 checks the entire command history, including extra reconnect reads. */
export function assertReplacementFaultSequence(...args: Sequence) {
  const [plan, , armed, steps] = args;
  const observed = attempts.get(plan);
  ok(observed, "missing injected replacement fault");
  const first = steps.find((step) => step.entry !== "read");
  ok(first, "missing rollback command");
  const { source, atRead } = observed;
  strictEqual(
    first.executionRef,
    atRead.rollback.executionRef,
    "wrong fault execution",
  );
  ok(
    armed === source.armed &&
      first.confirmationRows === source.rollback.confirmationRows,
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
  ok(!steps.some((step) => step.rows === source.rows), "reused fault snapshot");
  assertRebookAttemptSequence(plan.keys, [
    { rows: atRead.rows, expected: atRead.rollback.expected },
    { rows: first.rows, expected: first.expected },
  ]);
  assertRebookEvidenceSequence(...args);
}
