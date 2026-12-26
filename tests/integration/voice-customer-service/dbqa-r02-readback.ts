import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { expect } from "vitest";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import type { VoiceProposalRecord } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";

export const resources = {
  create_booking: ["booking_ref", "order"],
  cancel_booking: ["booking_ref", "order"],
  create_customer_case: ["case_ref", "customer_case"],
  execute_policy_refund: ["refund_ref", "refund"],
  schedule_callback: ["callback_ref", "callback"],
} as const;
export type Effect = keyof typeof resources;
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export async function constraints(pool: Pool, callback: boolean) {
  const indexes = [
    "voice.uq_voice_intent_session_operation_ref",
    "voice.uq_voice_confirmation_session_active_slot",
    "voice.proposal_proposal_ref_key",
    "voice.uq_voice_call_resource_link_unique",
    ...(callback
      ? [
          "voice.uq_voice_callback_create_action",
          "voice.callback_task_contact_binding_task_id_key",
        ]
      : [
          "ops.uq_phase1_owned_orders_voice_intent",
          "voice.uq_voice_command_receipt_action_key",
          "voice.booking_audit_intent_pkey",
          "crm.phase1_complaint_pending_commits_pkey",
          "crm.uq_phase1_complaint_prepared_create_case_no",
          "passenger.payment_idempotency_keys_pkey",
          "passenger.payment_charge_records_refund_idempotency_key_key",
        ]),
  ];
  const { rows } = await pool.query<{ definition: string }>(
    `SELECT pg_get_indexdef(indexrelid) AS definition FROM pg_index
      WHERE indisvalid AND indisunique AND indexrelid = ANY($1::regclass[])
      ORDER BY definition`,
    [indexes],
  );
  expect(rows).toHaveLength(indexes.length);
  const {
    rows: [db],
  } = await pool.query(
    "SELECT current_setting('server_version') AS postgres, postgis_lib_version() AS postgis",
  );
  expect(db?.postgres).toMatch(/^16\./);
  expect(db?.postgis).toMatch(/^3\./);
  return { ...db, uniqueIndexes: rows.map((r) => r.definition) };
}

export type Readback = {
  pool: Pool;
  callId: string;
  effect: Effect;
  proposal: VoiceProposalRecord;
  confirmationId: string;
  executionRef: string;
  resource?: string;
  refund?: { grantRef: string; providerCalls: number };
};

// Each R02 session prepares just one action. Read the entire session (and
// domain rows by call/order), so an extra intent or a new resource cannot
// disappear behind a lookup of the expected receipt with LIMIT 1.
export async function readback(input: Readback) {
  const {
    pool,
    callId,
    effect,
    proposal: p,
    confirmationId,
    resource,
    refund,
  } = input;
  const sid = p.voiceSessionId;
  const n = resource ? 1 : 0;
  const rows = async (sql: string, ...params: string[]) =>
    (await pool.query(sql, params)).rows;
  const operations = await rows(
    `SELECT i.intent_id,i.operation_ref,i.effect,i.status,i.bound_order_id,i.target_resource_ref,
            p.proposal_ref,p.status AS proposal_status,p.payload,p.payload_hash,
            c.confirmation_id,c.snapshot_hash,c.state,c.decision,c.source_utterance_refs,
            c.confirmation_purpose,s.active_confirmation_id,s.confirmation_state
       FROM voice.intent i JOIN voice.session s USING(voice_session_id)
       LEFT JOIN voice.proposal p USING(voice_session_id,intent_id,operation_ref,effect)
       LEFT JOIN voice.confirmation c ON c.proposal_id=p.proposal_id
           AND c.voice_session_id=i.voice_session_id AND c.intent_id=i.intent_id
      WHERE i.voice_session_id=$1`,
    sid,
  );
  expect(operations).toMatchObject([
    {
      intent_id: p.intentId,
      operation_ref: p.operationRef,
      effect,
      proposal_ref: p.proposalRef,
      payload_hash: p.payloadHash,
      snapshot_hash: p.payloadHash,
      confirmation_id: confirmationId,
      confirmation_purpose: effect,
      ...(resource
        ? {
            status: "committed",
            proposal_status: "consumed",
            state: "consumed",
            confirmation_state: "consumed",
            source_utterance_refs: [expect.any(String)],
            decision: "confirm",
            active_confirmation_id: null,
            target_resource_ref: resource,
          }
        : {
            proposal_status: "awaiting_confirmation",
            state: "awaiting_answer",
            confirmation_state: "awaiting_answer",
            active_confirmation_id: confirmationId,
          }),
    },
  ]);
  expect(computePayloadHash(operations[0]!.payload)).toBe(p.payloadHash);
  const receipts = operations.filter((r) => r.status === "committed").length;
  expect(receipts).toBe(n);

  const events = await rows(
    `SELECT event_ref,event_type,operation_ref,causation_ref,public_projection FROM voice.application_event
     WHERE voice_session_id=$1 AND (operation_ref=$2 OR event_type=$3)`,
    sid,
    p.operationRef,
    effect + "_completed",
  );
  const links = await rows(
    "SELECT link_id,call_id,intent_id,resource_type,resource_ref FROM voice.call_resource_link WHERE voice_session_id=$1",
    sid,
  );
  const [field, kind] = resources[effect];
  expect(events).toMatchObject(
    resource
      ? [
          {
            event_type: effect + "_completed",
            operation_ref: p.operationRef,
            causation_ref: input.executionRef,
            public_projection: {
              effect,
              operation_ref: p.operationRef,
              receipt_status: "succeeded",
              [field]: resource,
            },
          },
        ]
      : [],
  );
  expect(links).toMatchObject(
    resource
      ? [
          {
            call_id: callId,
            intent_id: p.intentId,
            resource_type: kind,
            resource_ref: resource,
          },
        ]
      : [],
  );
  const commands = await rows(
    "SELECT command_id,brand_id,call_id,intent_id,action,order_id,payload_hash,status FROM voice.command_receipt WHERE call_id=$1 OR intent_id=$2",
    callId,
    p.intentId,
  );
  expect(commands).toHaveLength(effect === "create_booking" ? n : 0);

  const counts: Record<string, number> = {
    receipts,
    completions: events.length,
    links: links.length,
    bookingCommands: commands.length,
  };
  const proof: unknown[] = [operations, events, links, commands];
  let domainKey: string | undefined;
  let commandPayloadHash: string | undefined;
  switch (effect) {
    case "create_booking": {
      const orders = await rows(
        "SELECT order_id,voice_intent_id,status,aggregate_version FROM ops.phase1_owned_orders WHERE call_id=$1 OR voice_intent_id=$2",
        callId,
        p.intentId,
      );
      const audits = await rows(
        "SELECT a.command_id FROM voice.booking_audit_intent a JOIN voice.command_receipt r USING(command_id) WHERE r.call_id=$1",
        callId,
      );
      expect(orders).toMatchObject(
        resource
          ? [
              {
                order_id: resource,
                voice_intent_id: p.intentId,
                status: "created",
                aggregate_version: 1,
              },
            ]
          : [],
      );
      expect(audits).toHaveLength(n);
      if (resource) {
        const { proposalRef, operationRef, intentId } = p;
        expect(commands[0]).toMatchObject({
          call_id: callId,
          intent_id: intentId,
          action: "create_owned_order",
          status: "succeeded",
          order_id: resource,
          payload_hash: digest(
            JSON.stringify({ proposalRef, operationRef, intentId }),
          ),
        });
        expect(operations[0]!.bound_order_id).toBe(resource);
        expect(audits[0]!.command_id).toBe(commands[0]!.command_id);
        commandPayloadHash = commands[0]!.payload_hash;
        domainKey = [
          commands[0]!.brand_id,
          callId,
          intentId,
          commands[0]!.action,
        ].join(":");
      }
      counts.effects = orders.length;
      counts.audits = audits.length;
      proof.push(orders, audits);
      break;
    }
    case "cancel_booking": {
      const target = String(p.payload.bookingRef);
      const orders = await rows(
        "SELECT order_id,status,aggregate_version FROM ops.phase1_owned_orders WHERE order_id=$1",
        target,
      );
      expect(orders).toEqual([
        {
          order_id: target,
          status: resource ? "cancelled" : "created",
          aggregate_version: 1 + n,
        },
      ]);
      if (resource) {
        expect(resource).toBe(target);
        expect(operations[0]!.bound_order_id).toBe(target);
        domainKey = p.operationRef;
      }
      const original = await rows(
        "SELECT command_id,status FROM voice.command_receipt WHERE order_id=$1",
        target,
      );
      expect(original).toMatchObject([{ status: "succeeded" }]);
      counts.effects = orders.filter((o) => o.status === "cancelled").length;
      counts.version = orders[0]!.aggregate_version;
      proof.push(orders, original);
      break;
    }
    case "create_customer_case": {
      const cases = await rows(
        "SELECT case_no,record->>'category' AS category FROM crm.phase1_complaint_cases WHERE record->>'relatedCallId'=$1",
        callId,
      );
      const commands = await rows(
        "SELECT command_key,case_no,action,status FROM crm.phase1_complaint_pending_commits WHERE case_snapshot->>'relatedCallId'=$1",
        callId,
      );
      const timeline = await rows(
        "SELECT entry_id,case_no FROM crm.phase1_complaint_timelines JOIN crm.phase1_complaint_cases c USING(case_no) WHERE c.record->>'relatedCallId'=$1",
        callId,
      );
      expect(cases).toEqual(
        resource ? [{ case_no: resource, category: "lost_and_found" }] : [],
      );
      expect(commands).toMatchObject(
        resource
          ? [
              {
                case_no: resource,
                action: "create_complaint_case",
                status: "confirmed",
              },
            ]
          : [],
      );
      expect(timeline).toMatchObject(resource ? [{ case_no: resource }] : []);
      domainKey = commands[0]?.command_key;
      counts.effects = cases.length;
      counts.caseCommands = commands.length;
      counts.timeline = timeline.length;
      proof.push(cases, commands, timeline);
      break;
    }
    case "execute_policy_refund": {
      const target = String(p.payload.bookingRef);
      const key = "pax:refund:" + target;
      const charges = await rows(
        `SELECT c.status,b.status AS billing,c.amount_minor::int,c.refund_status,c.refund_actor_id,
                c.refund_idempotency_key,c.provider_refund_ref
           FROM passenger.payment_charge_records c JOIN billing.multi_taxi_passenger_payments b USING(payment_id)
          WHERE c.order_id=$1`,
        target,
      );
      const journal = await rows(
        "SELECT idempotency_key,outcome FROM passenger.payment_idempotency_keys WHERE entity_id=$1 AND operation='refund'",
        target,
      );
      expect(charges).toEqual([
        {
          status: resource ? "refunded" : "captured",
          billing: resource ? "refunded" : "captured",
          amount_minor: 125,
          refund_status: resource ? "completed" : null,
          refund_actor_id: resource ? `voice:${sid}:${refund!.grantRef}` : null,
          refund_idempotency_key: resource ? key : null,
          provider_refund_ref: resource ? "qa.refund." + key : null,
        },
      ]);
      expect(journal).toEqual(
        resource ? [{ idempotency_key: key, outcome: "completed" }] : [],
      );
      if (resource) expect(resource).toBe(key);
      domainKey = journal[0]?.idempotency_key;
      counts.effects = charges.filter(
        (c) => c.refund_status === "completed",
      ).length;
      counts.journal = journal.length;
      counts.syntheticRefunds = refund!.providerCalls;
      expect(counts.syntheticRefunds).toBe(n);
      proof.push(charges, journal);
      break;
    }
    case "schedule_callback": {
      const tasks = await rows(
        "SELECT task_id,status,create_action_key,create_command_id,create_payload_hash FROM voice.callback_task WHERE voice_session_id=$1",
        sid,
      );
      const bound = await rows(
        `SELECT b.task_id,c.consent_ref FROM voice.callback_task_contact_binding b
         JOIN voice.contact_role_revision c USING(voice_session_id,revision_number,role)
         WHERE b.voice_session_id=$1`,
        sid,
      );
      expect(tasks).toMatchObject(
        resource
          ? [
              {
                task_id: resource,
                status: "pending",
                create_command_id: expect.any(String),
                create_action_key: `${sid}:create_callback:${p.operationRef}`,
                create_payload_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
              },
            ]
          : [],
      );
      expect(bound).toEqual(
        resource ? [{ task_id: resource, consent_ref: confirmationId }] : [],
      );
      domainKey = tasks[0]?.create_action_key;
      commandPayloadHash = tasks[0]?.create_payload_hash;
      counts.effects = tasks.length;
      counts.callbackCommands = tasks.filter((t) => t.create_command_id).length;
      counts.contactBindings = bound.length;
      proof.push(tasks, bound);
      break;
    }
  }
  expect(counts.effects).toBe(n);
  return {
    counts,
    domainKey,
    commandPayloadHash,
    fingerprint: digest(JSON.stringify(proof)),
  };
}
