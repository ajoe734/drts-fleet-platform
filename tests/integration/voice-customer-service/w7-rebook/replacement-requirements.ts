import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import {
  bookingRequirementsSchema,
  voiceOrdinaryRuntimeMappingSchema,
  type BookingQualification,
  type BookingRequirements,
} from "@drts/contracts";
import type { Pool } from "pg";
import { computePayloadHash } from "../../../../apps/api/src/common/idempotency/canonical-json";
import type { VoiceProposalRecord } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import {
  assertRebookOperationProjections,
  type RebookProjectionObservation,
} from "./operation-projection";
import {
  classifyRebookOperations,
  readRebookOperations,
  type RebookKeys,
} from "./operation-readback";

type ReplacementRow = {
  order_id: string;
  call_id: string | null;
  voice_intent_id: string | null;
  service_product_code: string | null;
  runtime_profile_code: string | null;
  timing_mode: string | null;
  record_order_id: string | null;
  record_session_id: string | null;
  record_brand_id: string | null;
  record_scope_id: string | null;
  record_product: string | null;
  record_profile: string | null;
  record_timing: string | null;
  qualification: BookingQualification | null;
  requirements: BookingRequirements | null;
};

// insertVoiceOrder writes the V0056 columns separately from the JSONB
// snapshot read by findOrderById. V0088 generates call_id and voice_intent_id
// from that record. Keep either side of a broken link and preserve JSON types.
const replacementSql = `
  SELECT order_id, call_id, voice_intent_id, service_product_code,
         runtime_profile_code, timing_mode,
         record->'orderId' AS record_order_id,
         record#>'{bookingActor,voiceSessionId}' AS record_session_id,
         record->'brandId' AS record_brand_id,
         record->'resourceScopeId' AS record_scope_id,
         record->'serviceProductCode' AS record_product,
         record->'runtimeProfileCode' AS record_profile,
         record->'timingMode' AS record_timing,
         record->'bookingQualification' AS qualification,
         record->'bookingRequirements' AS requirements
  FROM ops.phase1_owned_orders
  WHERE order_id = $1 OR voice_intent_id = $2::uuid OR record->>'orderId' = $1`;

/** After each successful confirmation or replay, read both sets on the same
 * independent checkout. The cancelled order must never supply the details. */
export async function readReplacementSnapshot(
  pool: Pick<Pool, "connect">,
  keys: RebookKeys,
) {
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    const rows = await readRebookOperations(client, keys);
    const outcome = classifyRebookOperations(keys, rows);
    ok(outcome.state === "succeeded", "missing verified replacement");
    const result = await client.query<ReplacementRow>(replacementSql, [
      outcome.orderId,
      keys.replacement.intentId,
    ]);
    strictEqual(result.rows.length, 1, "expected one replacement record");
    await client.query("COMMIT");
    committed = true;
    return { rows, detail: result.rows[0]! };
  } finally {
    client.release(!committed);
  }
}

type PreparedReplacement = Pick<
  VoiceProposalRecord,
  | "voiceSessionId"
  | "operationRef"
  | "intentId"
  | "taskRef"
  | "effect"
  | "status"
  | "resourceRefs"
  | "payload"
  | "payloadHash"
  | "policyVersion"
>;

/** Capture #3887's verified prepare_booking proposal BEFORE either answer.
 * Use findProposalByRef and sessionRepository.findAssertedCallerPhone. The
 * selected product is rebook.product, not the optional productPreference. */
export function captureReplacementPlan(
  keys: RebookKeys,
  proposal: PreparedReplacement,
  callerPhone: string | null,
  scenario?: "assigned-reservation",
) {
  const { payload } = proposal;
  strictEqual(proposal.status, "prepared", "replacement already answered");
  strictEqual(proposal.effect, "create_booking", "replacement effect");
  strictEqual(proposal.voiceSessionId, keys.session.sid, "proposal session");
  strictEqual(proposal.intentId, keys.replacement.intentId, "proposal intent");
  strictEqual(
    proposal.operationRef,
    keys.replacement.operationRef,
    "proposal operation",
  );
  deepStrictEqual(
    proposal.resourceRefs,
    [keys.originalOrderId],
    "proposal target",
  );
  strictEqual(
    proposal.payloadHash,
    computePayloadHash(payload),
    "proposal payload",
  );
  const binding = payload.rebook as Record<string, unknown> | undefined;
  ok(
    binding &&
      binding.bookingRef === keys.originalOrderId &&
      binding.callId === keys.session.callId,
    "replacement binding",
  );
  const product =
    voiceOrdinaryRuntimeMappingSchema.shape.serviceProductCode.parse(
      binding.product,
    );
  const { qualificationHash } = binding;
  ok(
    typeof qualificationHash === "string" && qualificationHash.trim(),
    "qualification hash",
  );
  ok(callerPhone && callerPhone.trim(), "missing asserted caller");
  const scope = payload.qualificationScope as
    | Record<string, unknown>
    | undefined;
  ok(
    typeof scope?.resourceScopeId === "string" &&
      scope.resourceScopeId.trim() &&
      typeof scope.scopeVersion === "number" &&
      Number.isSafeInteger(scope.scopeVersion),
    "qualification scope",
  );

  const capabilities =
    bookingRequirementsSchema.shape.requiredCapabilities.parse(
      payload.requiredCapabilities,
    );
  // #3887's supported control has its own exact load. Never infer the
  // scenario from the proposal, which could silently downgrade VA-B11.
  if (scenario === "assigned-reservation") {
    strictEqual(product, "taxi_reservation");
    strictEqual(payload.passengerCount, 1);
    strictEqual(payload.luggageCount, 3);
    deepStrictEqual(capabilities, []);
  } else {
    strictEqual(payload.passengerCount, 6, "six passengers required");
    ok(capabilities.includes("wheelchair"), "wheelchair required");
  }
  // Keep the asserted phone in memory only. A later proposal update must
  // not alter the expected product or capabilities used for the replay.
  return Object.freeze({
    keys: structuredClone(keys),
    taskRef: proposal.taskRef,
    product,
    scopeId: scope.resourceScopeId,
    scopeVersion: scope.scopeVersion,
    policyVersion: proposal.policyVersion,
    passengerCount: payload.passengerCount,
    capabilities: Object.freeze(capabilities),
    matchesQualification: (q: BookingQualification, r: BookingRequirements) =>
      persistedQualificationHash(q, r, callerPhone) === qualificationHash,
  });
}

type Plan = ReturnType<typeof captureReplacementPlan>;
export type ReplacementObservation = RebookProjectionObservation & {
  detail: ReplacementRow;
};

// #3887 qualificationHash binds policy, locations, service-area decisions,
// contacts and load. qualifyResolved refreshes these times and the validation
// reference at confirmation. Only the first comparison may ignore them.
function persistedQualificationHash(
  q: BookingQualification,
  requirements: BookingRequirements,
  callerPhone: string,
) {
  return computePayloadHash({
    ...q,
    callerPhone,
    validatedAt: undefined,
    validUntil: undefined,
    requestedAt: q.timingMode === "scheduled" ? q.requestedAt : undefined,
    serviceArea: { ...q.serviceArea, evaluatedAt: undefined },
    requirements: { ...requirements, validationReference: undefined },
  });
}

function assertDetail(plan: Plan, row: ReplacementRow, orderId: string) {
  const { keys, product } = plan;
  strictEqual(row.order_id, orderId, "replacement order");
  strictEqual(row.record_order_id, orderId, "record order");
  strictEqual(
    row.voice_intent_id,
    keys.replacement.intentId,
    "replacement intent",
  );
  strictEqual(row.call_id, keys.session.callId, "replacement call");
  strictEqual(row.record_session_id, keys.session.sid, "record session");
  strictEqual(row.record_brand_id, keys.session.brandId, "record brand");
  strictEqual(row.record_scope_id, plan.scopeId, "record scope");
  strictEqual(row.service_product_code, product, "replacement product");
  strictEqual(row.record_product, product, "record product");

  const q = row.qualification;
  ok(q, "missing bookingQualification");
  strictEqual(q.serviceProductCode, product, "qualified product");
  strictEqual(q.resourceScopeId, plan.scopeId, "qualified scope");
  strictEqual(q.scopeVersion, plan.scopeVersion, "scope version");
  strictEqual(row.runtime_profile_code, q.runtimeProfileCode, "profile");
  strictEqual(row.record_profile, q.runtimeProfileCode, "record profile");
  strictEqual(row.timing_mode, q.timingMode, "timing");
  strictEqual(row.record_timing, q.timingMode, "record timing");
  for (const time of [
    q.requestedAt,
    q.validatedAt,
    q.validUntil,
    q.serviceArea?.evaluatedAt,
  ])
    ok(
      typeof time === "string" && Number.isFinite(Date.parse(time)),
      "qualification timestamp",
    );
  ok(
    Date.parse(q.validUntil) > Date.parse(q.validatedAt),
    "expired qualification",
  );

  const r = row.requirements;
  ok(
    r && bookingRequirementsSchema.safeParse(r).success,
    "invalid bookingRequirements",
  );
  strictEqual(r.policyVersion, plan.policyVersion, "policy version");
  strictEqual(r.passengerCount, plan.passengerCount, "passenger count");
  if (plan.passengerCount === 1)
    strictEqual(r.luggageCount, 3, "luggage count");
  deepStrictEqual(
    r.requiredCapabilities,
    plan.capabilities,
    "required capabilities",
  );
  ok(plan.matchesQualification(q, r), "qualification changed");
}

/**
 * VOICE-W7-REBOOK-PG-20261212, w7-r03-rebook.integration.test.ts:
 * for each success combine readReplacementSnapshot(h.read(), keys) with the
 * two repository receipt views and that response's own booking_ref. Keep
 * #4191's partial-result sequence separately. Do not log contacts or locations
 * from the raw record. A matching snapshot cannot prove vehicle availability.
 */
export function assertReplacementRequirements(
  plan: Plan,
  observations: readonly ReplacementObservation[],
) {
  const first = observations[0];
  ok(first, "missing replacement observation");
  const { keys } = plan;
  assertRebookOperationProjections(
    keys,
    observations.length === 1 ? first : observations,
  );
  const seen = new Set<ReplacementRow>();
  for (const observation of observations) {
    const { rows, expected, replacement, cancellation, detail } = observation;
    ok(expected.state === "succeeded", "replacement did not succeed");
    strictEqual(cancellation?.taskRef, plan.taskRef, "cancellation task");
    strictEqual(replacement?.taskRef, plan.taskRef, "replacement task");
    const original = rows.orders.find(
      (o) => o.order_id === keys.originalOrderId,
    );
    const created = rows.orders.find((o) => o.order_id === expected.orderId);
    ok(
      original?.service_product_code?.trim() &&
        original.service_product_code !== plan.product,
      "not cross-product",
    );
    strictEqual(
      created?.service_product_code,
      plan.product,
      "operation product",
    );
    ok(!seen.has(detail), "reused replacement detail");
    seen.add(detail);
    assertDetail(plan, detail, expected.orderId);
    ok(
      isDeepStrictEqual(detail, first.detail),
      "replacement changed on replay",
    );
  }
}
