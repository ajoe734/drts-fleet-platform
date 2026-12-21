import {
  deepStrictEqual,
  notStrictEqual,
  ok,
  strictEqual,
} from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  nativeConfirmationUtteranceSchema,
  type NativeConfirmationUtterance,
} from "@drts/contracts";
import type { VoiceProposalRecord } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { RebookFollowupKeys } from "./followup-readback";
import {
  assertRebookOperationProjections,
  type RebookProjectionObservation,
} from "./operation-projection";

// Use the verified preflight keys from #4191 and the trusted session lease.
export type RebookConfirmationKeys = RebookFollowupKeys & {
  leaseEpoch: number;
};
type Role = "cancellation" | "replacement";
type Presentation = {
  confirmationId: string;
  readbackPlaybackId: string;
  proposal: Pick<
    VoiceProposalRecord,
    | "voiceSessionId"
    | "intentId"
    | "taskRef"
    | "operationRef"
    | "proposalId"
    | "proposalRef"
    | "proposalVersion"
    | "effect"
    | "confirmationPurpose"
    | "payloadHash"
    | "readbackVersion"
    | "authoritativeReadback"
    | "expiresAt"
    | "status"
  >;
};

/** Capture each presentProposalConfirmation result and its own worker answer
 * after markProposalReadbackCompleted, BEFORE respond_to_confirmation. Never
 * derive either identity or playback boundary from the resulting DB rows. */
export function captureRebookConfirmation(
  keys: RebookConfirmationKeys,
  role: Role,
  { proposal: p, confirmationId, readbackPlaybackId }: Presentation,
  utterance: NativeConfirmationUtterance,
) {
  const cancel = role === "cancellation";
  const effect = cancel ? "cancel_booking" : "create_booking";
  const ref = `${cancel ? "cancel" : "new"}_${keys.attemptRef}`;
  strictEqual(p.status, "awaiting_confirmation", "proposal already answered");
  strictEqual(p.voiceSessionId, keys.session.sid, "presentation session");
  strictEqual(p.taskRef, keys.taskRef, "presentation task");
  strictEqual(p.intentId, keys[role].intentId, "presentation intent");
  strictEqual(
    p.operationRef,
    keys[role].operationRef,
    "presentation operation",
  );
  strictEqual(p.operationRef, `op_${ref}`, "operation attempt");
  strictEqual(p.proposalRef, `prop_${ref}`, "proposal attempt");
  strictEqual(p.effect, effect, "proposal effect");
  strictEqual(p.confirmationPurpose, effect, "confirmation purpose");
  strictEqual(p.proposalVersion, 1, "proposal version");
  ok(
    [
      p.proposalId,
      confirmationId,
      readbackPlaybackId,
      p.payloadHash,
      p.authoritativeReadback,
      p.readbackVersion,
    ].every((value) => value?.trim()),
    "incomplete presentation",
  );
  const expires_ms = Date.parse(p.expiresAt);
  ok(Number.isFinite(expires_ms), "missing proposal expiry");
  const answer = nativeConfirmationUtteranceSchema.parse(utterance);
  strictEqual(answer.callerLegId, keys.session.sid, "answer session");
  strictEqual(answer.confirmationId, confirmationId, "answer confirmation");
  ok(
    answer.echoFiltered && answer.playbackGeneration > 0,
    "invalid playback answer",
  );

  // V0147 and #3887 matchesPlayback. Keep the spoken text out of diagnostics.
  const binding = {
    voice_session_id: p.voiceSessionId,
    intent_id: p.intentId,
    proposal_id: p.proposalId,
    confirmation_purpose: effect,
    expires_ms,
  };
  const readback = {
    proposal_ref: p.proposalRef,
    proposal_version: p.proposalVersion,
    effect,
    readback_version: p.readbackVersion,
    readback_hash: createHash("sha256")
      .update(p.authoritativeReadback)
      .digest("hex"),
  };
  return Object.freeze({
    proposal: Object.freeze({
      ...binding,
      ...readback,
      task_ref: p.taskRef,
      operation_ref: p.operationRef,
      payload_hash: p.payloadHash,
    }),
    ticket: Object.freeze({
      ...binding,
      ...readback,
      confirmation_id: confirmationId,
      action: effect,
      confirmation_method: "speech_llm",
      lease_epoch: keys.leaseEpoch,
      snapshot_hash: p.payloadHash,
      readback_playback_id: readbackPlaybackId,
      armed_after_playback_seq: String(answer.startedAfterPlaybackSeq),
      playback_generation: answer.playbackGeneration,
    }),
    answer: Object.freeze(answer),
  });
}

type Captured = ReturnType<typeof captureRebookConfirmation>;
type Pair = Record<Role, Captured>;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export type RebookConfirmationRows = {
  sessions: {
    voice_session_id: string;
    call_id: string;
    lease_epoch: number;
    active_confirmation_id: string | null;
    confirmation_state: string;
  }[];
  proposals: (Mutable<Captured["proposal"]> & { status: string })[];
  confirmations: (Mutable<Captured["ticket"]> & {
    state: string;
    decision: string | null;
    confirmed_at: string | null;
    source_utterance_refs: string[];
    answer: NativeConfirmationUtterance | null;
  })[];
  orders: {
    order_id: string;
    voice_intent_id: string | null;
    customer_confirmation_id: string | null;
  }[];
  audits: {
    command_id: string;
    order_id: string;
    intent_id: string | null;
    confirmation_id: string | null;
  }[];
};

// One independent statement on h.read(). Follow both ends of each binding
// even across sessions. Never hide extra rows with a join, state filter or
// LIMIT. The original create has its own unrelated consumed confirmation.
const confirmationSql = `
  WITH sessions AS (
    SELECT voice_session_id, call_id, lease_epoch, active_confirmation_id, confirmation_state
    FROM voice.session
    WHERE voice_session_id = $1 OR active_confirmation_id = ANY($2::uuid[])
  ), proposals AS (
    SELECT voice_session_id, intent_id, task_ref, operation_ref,
           proposal_id, proposal_ref, proposal_version, effect, confirmation_purpose,
           payload_hash, readback_version, status,
           encode(sha256(convert_to(authoritative_readback, 'UTF8')), 'hex') AS readback_hash,
           extract(epoch FROM expires_at) * 1000 AS expires_ms
    FROM voice.proposal
    WHERE proposal_id = ANY($3::uuid[]) OR intent_id = ANY($4::uuid[])
       OR proposal_ref = ANY($5::varchar[])
       OR (voice_session_id = $1 AND operation_ref = ANY($6::varchar[]))
  ), confirmations AS (
    SELECT voice_session_id, intent_id, proposal_id, confirmation_id,
           action, confirmation_purpose, confirmation_method, lease_epoch, snapshot_hash,
           readback_playback_id, armed_after_playback_seq::text AS armed_after_playback_seq,
           playback_generation, state, decision, confirmed_at, source_utterance_refs,
           extract(epoch FROM expires_at) * 1000 AS expires_ms,
           evidence->'proposalRef' AS proposal_ref, evidence->'proposalVersion' AS proposal_version,
           evidence->'effect' AS effect, evidence->'readbackVersion' AS readback_version,
           encode(sha256(convert_to(evidence->>'authoritativeReadback', 'UTF8')), 'hex') AS readback_hash,
           evidence->'confirmationUtterance' AS answer
    FROM voice.confirmation
    WHERE confirmation_id = ANY($2::uuid[]) OR proposal_id = ANY($3::uuid[])
       OR intent_id = ANY($4::uuid[]) OR evidence->>'proposalRef' = ANY($5::varchar[])
       OR readback_playback_id = ANY($7::uuid[])
       OR (voice_session_id = $1 AND state IN ('readback_playing', 'awaiting_answer', 'accepted'))
  ), orders AS (
    SELECT order_id, voice_intent_id, customer_confirmation_id
    FROM ops.phase1_owned_orders
    WHERE voice_intent_id = ANY($4::uuid[]) OR customer_confirmation_id = ANY($2::uuid[])
  ), audits AS (
    SELECT command_id, order_id, record->'intentId' AS intent_id,
           record->'confirmationId' AS confirmation_id
    FROM voice.booking_audit_intent
    WHERE record->>'intentId' = ANY($4::uuid[]::text[])
       OR record->>'confirmationId' = ANY($2::uuid[]::text[])
       OR order_id IN (SELECT order_id FROM orders)
  )
  SELECT (SELECT COALESCE(jsonb_agg(s), '[]') FROM sessions s) AS sessions,
         (SELECT COALESCE(jsonb_agg(p), '[]') FROM proposals p) AS proposals,
         (SELECT COALESCE(jsonb_agg(c), '[]') FROM confirmations c) AS confirmations,
         (SELECT COALESCE(jsonb_agg(o), '[]') FROM orders o) AS orders,
         (SELECT COALESCE(jsonb_agg(a), '[]') FROM audits a) AS audits`;

export async function readRebookConfirmations(
  db: {
    query(
      sql: string,
      values: unknown[],
    ): Promise<{ rows: RebookConfirmationRows[] }>;
  },
  pair: Pair,
) {
  const steps = [pair.cancellation, pair.replacement];
  const { rows } = await db.query(confirmationSql, [
    pair.cancellation.proposal.voice_session_id,
    steps.map(({ ticket }) => ticket.confirmation_id),
    steps.map(({ proposal }) => proposal.proposal_id),
    steps.map(({ proposal }) => proposal.intent_id),
    steps.map(({ proposal }) => proposal.proposal_ref),
    steps.map(({ proposal }) => proposal.operation_ref),
    steps.map(({ ticket }) => ticket.readback_playback_id),
  ]);
  const [snapshot] = rows;
  ok(rows.length === 1 && snapshot, "expected one confirmation snapshot");
  return snapshot;
}

export type RebookConfirmationObservation = RebookProjectionObservation & {
  confirmationRows: RebookConfirmationRows;
};

// Each jsonb_agg can return a different order. The command assertions
// independently check exact ticket identities and cardinalities.
export function assertUnchangedConfirmations(
  before: RebookConfirmationRows,
  after: RebookConfirmationRows,
) {
  for (const table of [
    "sessions",
    "proposals",
    "confirmations",
    "orders",
    "audits",
  ] as const) {
    const previous: unknown[] = before[table];
    const current: unknown[] = after[table];
    strictEqual(current.length, previous.length, "confirmation count changed");
    deepStrictEqual(
      new Set(current),
      new Set(previous),
      "confirmation changed",
    );
  }
}

function assertPair(
  keys: RebookConfirmationKeys,
  { cancellation, replacement }: Pair,
) {
  for (const [role, step] of [
    ["cancellation", cancellation],
    ["replacement", replacement],
  ] as const) {
    const { proposal, ticket } = step;
    strictEqual(
      proposal.voice_session_id,
      keys.session.sid,
      "captured session",
    );
    strictEqual(proposal.task_ref, keys.taskRef, "captured task");
    strictEqual(
      proposal.operation_ref,
      keys[role].operationRef,
      "captured operation",
    );
    strictEqual(proposal.intent_id, keys[role].intentId, "captured intent");
    strictEqual(ticket.lease_epoch, keys.leaseEpoch, "captured lease");
    strictEqual(
      proposal.proposal_ref,
      `prop_${role === "cancellation" ? "cancel" : "new"}_${keys.attemptRef}`,
      "captured attempt",
    );
  }
  for (const field of [
    "proposal_id",
    "confirmation_id",
    "readback_playback_id",
  ] as const)
    notStrictEqual(
      cancellation.ticket[field],
      replacement.ticket[field],
      `reused ${field}`,
    );
  for (const field of [
    "requestId",
    "providerItemId",
    "providerCallId",
    "providerResponseId",
  ] as const)
    notStrictEqual(
      cancellation.answer[field],
      replacement.answer[field],
      `reused ${field}`,
    );

  // #3887 orders caller speech on the same leg. A generation need not
  // increase between readbacks and is independent of provider reconnects.
  function onset({ answer }: Captured) {
    const prefix = `utt_${keys.session.sid}_`;
    const n = Number(answer.sourceUtteranceRef.slice(prefix.length));
    ok(
      Number.isSafeInteger(n) &&
        n > 0 &&
        answer.sourceUtteranceRef === prefix + n,
      "invalid caller onset",
    );
    return n;
  }
  ok(onset(cancellation) < onset(replacement), "reused or stale answer");
}

function assertSnapshot(
  keys: RebookConfirmationKeys,
  pair: Pair,
  rows: RebookConfirmationRows,
  observation?: RebookProjectionObservation,
) {
  const pending = !observation || observation.expected.state === "drafting";
  deepStrictEqual(
    rows.sessions,
    [
      {
        voice_session_id: keys.session.sid,
        call_id: keys.session.callId,
        lease_epoch: keys.leaseEpoch,
        confirmation_state: pending ? "awaiting_answer" : "consumed",
        active_confirmation_id: pending
          ? pair.replacement.ticket.confirmation_id
          : null,
      },
    ],
    "wrong session or active confirmation",
  );
  strictEqual(
    rows.proposals.length,
    2,
    "expected exactly two rebook proposals",
  );
  strictEqual(
    rows.confirmations.length,
    2,
    "expected exactly two rebook confirmations",
  );

  // V0088 and V0092. Only a successful replacement can own these writes.
  // Neither rebook answer may be attached to the original order or audit.
  if (observation?.expected.state === "succeeded") {
    const { intent_id, confirmation_id } = pair.replacement.ticket;
    const order_id = observation.expected.orderId;
    const receipt = observation.rows.receipts.find(
      (r) => r.intent_id === intent_id,
    );
    ok(receipt, "missing replacement command");
    deepStrictEqual(
      rows.orders,
      [
        {
          order_id,
          voice_intent_id: intent_id,
          customer_confirmation_id: confirmation_id,
        },
      ],
      "replacement order confirmation",
    );
    deepStrictEqual(
      rows.audits,
      [
        {
          command_id: receipt.command_id,
          order_id,
          intent_id,
          confirmation_id,
        },
      ],
      "replacement audit confirmation",
    );
  } else {
    deepStrictEqual(rows.orders, [], "unexpected confirmed order");
    deepStrictEqual(rows.audits, [], "unexpected confirmation audit");
  }

  function check(role: Role, consumed: boolean) {
    const { ticket, proposal, answer } = pair[role];
    const p = rows.proposals.find(
      (row) => row.proposal_id === proposal.proposal_id,
    );
    deepStrictEqual(
      p,
      {
        ...proposal,
        status: consumed ? "consumed" : "awaiting_confirmation",
      },
      `${role} proposal binding or status`,
    );
    const row = rows.confirmations.find(
      (c) => c.confirmation_id === ticket.confirmation_id,
    );
    ok(row, `missing ${role} confirmation`);
    if (consumed)
      ok(
        row.confirmed_at && Number.isFinite(Date.parse(row.confirmed_at)),
        `${role} confirmation timestamp`,
      );
    deepStrictEqual(
      row,
      {
        ...ticket,
        state: consumed ? "consumed" : "awaiting_answer",
        decision: consumed ? "confirm" : null,
        confirmed_at: consumed ? row.confirmed_at : null,
        source_utterance_refs: consumed ? [answer.sourceUtteranceRef] : [],
        answer: consumed ? answer : null,
      },
      `${role} confirmation binding, playback or decision`,
    );
    return row.confirmed_at;
  }
  return {
    cancelledAt: check("cancellation", true),
    replacedAt: check("replacement", !pending),
  };
}

/**
 * VOICE-W7-REBOOK-PG-20261212, w7-r03-rebook.integration.test.ts:
 * keep both captures. Read armed via readRebookConfirmations(h.read(), pair)
 * immediately before answering the replacement. After each call attach a
 * fresh read as confirmationRows to the same #4104 operation observation
 * used by assertRebookFollowupSequence and assertReplacementRequirements.
 * Keep one continuous caller leg for the two distinct answers. The original
 * journey's commit() hides the presentation and cannot supply these captures.
 * The hosted test must still show #3817's injected command_receipt write
 * throw, the same answer retried, and both responses' own booking_ref.
 * A classified #3887 refusal instead commits consumption and a failure event
 * after ROLLBACK TO SAVEPOINT. It ends this path without a retry.
 */
export function assertRebookConfirmationSequence(
  keys: RebookConfirmationKeys,
  pair: Pair,
  armed: RebookConfirmationRows,
  attempts: readonly RebookConfirmationObservation[],
  scenario?: "immediate-success",
) {
  const first = attempts[0];
  ok(first, "missing confirmation outcome");
  assertPair(keys, pair);
  assertRebookOperationProjections(
    keys,
    attempts.length === 1 ? first : attempts,
  );

  if (scenario === "immediate-success") {
    deepStrictEqual(
      attempts.map(({ expected }) => expected.state),
      ["succeeded", "succeeded"],
      "expected immediate success and replay",
    );
  } else if (first.expected.state === "failed") {
    strictEqual(
      first.expected.source,
      "application_event",
      "expected a classified rebook failure",
    );
    strictEqual(attempts.length, 1, "business refusal is terminal");
  } else {
    deepStrictEqual(
      attempts.map(({ expected }) => expected.state),
      ["drafting", "succeeded", "succeeded"],
      "expected rollback, retry and replay",
    );
  }

  const before = assertSnapshot(keys, pair, armed);
  const seen = new Set([armed.confirmations]);
  let consumedAt: string | null = null;
  for (const attempt of attempts) {
    const { confirmationRows, cancellation, replacement } = attempt;
    strictEqual(cancellation?.taskRef, keys.taskRef, "cancellation task");
    if (replacement)
      strictEqual(replacement.taskRef, keys.taskRef, "replacement task");
    ok(
      !seen.has(confirmationRows.confirmations),
      "reused confirmation snapshot",
    );
    seen.add(confirmationRows.confirmations);
    const current = assertSnapshot(keys, pair, confirmationRows, attempt);
    strictEqual(
      current.cancelledAt,
      before.cancelledAt,
      "cancellation changed",
    );
    if (consumedAt !== null)
      strictEqual(
        current.replacedAt,
        consumedAt,
        "replacement changed on replay",
      );
    consumedAt = current.replacedAt;
  }
}
