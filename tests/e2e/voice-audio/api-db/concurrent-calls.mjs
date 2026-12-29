// F20 isolated calls only. No external carrier verification, keys, or live credit.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const hash = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const opaque = (s) =>
  typeof s === "string" && /^[a-zA-Z0-9_.-]{1,120}$/u.test(s);
const routes = ["orders", "jobs", "assignments", "tasks"];
const effects = [...routes, "dispatch", "receipts", "consumed"];
const bindings = [
  "runIdSha256",
  "databaseNameSha256",
  "callBindingSha256",
  "allowlistSha256",
];
const seeds = ["scopeIdSha256", "driverIdSha256", "vehicleIdSha256"];
const identities = [
  "callIdSha256",
  "voiceSessionIdSha256",
  "providerCallIdSha256",
];
const booked = ["orderIdSha256", "dispatchJobIdSha256"];
const check = (condition, code) => {
  if (!condition) throw new Error(code);
};
// Require the complete v1 row set, including zero-valued counters.
const anomalyKeys = [
  "missingOrderScope",
  "conflictingOrderFields",
  "duplicateOrderIds",
  "orphanJobs",
  "conflictingJobFields",
  "duplicateJobIds",
  "orphanAssignments",
  "missingAssignmentScope",
  "missingAssignmentDriver",
  "missingAssignmentVehicle",
  "conflictingAssignmentFields",
  "duplicateAssignmentIds",
  "duplicateAssignmentTaskLinks",
  "orphanTasks",
  "missingTaskScope",
  "missingTaskDriver",
  "missingTaskVehicle",
  "conflictingTaskFields",
  "duplicateTaskIds",
  "duplicateTaskAssignmentLinks",
  "inactiveScopes",
  "duplicateScopeIds",
  "conflictingDriverRows",
  "duplicateDriverIds",
  "conflictingVehicleRows",
  "duplicateVehicleIds",
  "unlinkedOrderRows",
  "unlinkedJobRows",
  "unlinkedAssignmentRows",
  "unlinkedTaskRows",
];
const zeroAnomalies = (list) =>
  list &&
  Object.keys(list).length === anomalyKeys.length &&
  anomalyKeys.every((key) => Object.hasOwn(list, key) && list[key] === 0);

// Read one ua_caller.py child at a time, retaining the raw monotonic microseconds.
// Ignore speech / RTP in this projection. Never use time of process start or receipt arrival.
export function callerInterval(events) {
  check(Array.isArray(events), "ua_events_required");
  const eventsOfInterest = events.filter((e) =>
    ["calling", "answered", "ended"].includes(e?.type),
  );
  const [dial, answer, end] = eventsOfInterest;
  check(
    eventsOfInterest.length === 3 &&
      dial.type === "calling" &&
      answer.type === "answered" &&
      end.type === "ended",
    "ua_lifecycle",
  );
  check(
    typeof dial.call_id === "string" &&
      dial.call_id.trim().length > 0 &&
      [answer, end].every(
        (e) => e.call_id === undefined || e.call_id === dial.call_id,
      ),
    "ua_call_mismatch",
  );
  check(
    [dial, answer, end].every(
      (e) => Number.isSafeInteger(e.at_us) && e.at_us >= 0,
    ) &&
      dial.at_us <= answer.at_us &&
      answer.at_us < end.at_us &&
      answer.status === 200,
    "ua_answer_window",
  );
  return Object.freeze({
    callBindingSha256: digest(dial.call_id),
    answeredUs: answer.at_us,
    endedUs: end.at_us,
  });
}

function verifyCounters(pre, post, n) {
  for (const [r, delta] of [
    [pre, 0],
    [post, n],
  ]) {
    check(zeroAnomalies(r.anomalies), "dispatch_anomaly");
    const c = r.counts;
    check(
      c &&
        c.sessions === (r === post ? 1 : 0) &&
        c.crmCallSessions === c.sessions,
      "call_cardinality",
    );
    for (const t of routes) check(c[t] === delta, "dispatch_count");
    for (const k of ["Scope", "Driver", "Vehicle"]) {
      check(
        c["outside" + k] === 0 &&
          c["total" + k + "s"] === 1 &&
          c["other" + k + "s"] === 0,
        "seed_mismatch",
      );
    }
  }
  for (const name of [
    "own",
    "swapScope",
    "swapDriver",
    "swapVehicle",
    "swapAll",
  ]) {
    const c = post.controls?.[name];
    check(c && routes.every((k) => c[k] === n), "peer_missing");
    for (const k of ["Scope", "Driver", "Vehicle"]) {
      const swapped = name === "swapAll" || name === "swap" + k;
      check(
        c["other" + k + "s"] === Number(swapped) &&
          c["outside" + k] === Number(swapped) * n * (k === "Scope" ? 4 : 2),
        "peer_control",
      );
    }
  }
}

// Plan is held by the controller, independently of the receipts supplied by a run.
// Each expected call uses a dedicated seeded database. Same host monotonic clock only.
export function reconcileLocalBatch(plan, observations) {
  const { candidateSha, batchId, clockId, multiplier, calls } = plan;
  check(
    typeof candidateSha === "string" &&
      /^[a-f0-9]{40}$/u.test(candidateSha) &&
      opaque(batchId) &&
      opaque(clockId),
    "batch_identity",
  );
  check(multiplier === 1 || multiplier === 1.5, "unsupported_multiplier");
  const target = Math.ceil(2 * multiplier);
  check(
    Array.isArray(calls) &&
      Array.isArray(observations) &&
      calls.length === target &&
      observations.length === target,
    "wrong_size",
  );
  const consent = calls.filter((c) => c.outcome === "consent").length;
  check(
    consent > 0 &&
      consent < target &&
      calls.every((c) => ["consent", "refusal"].includes(c.outcome)),
    "missing_control",
  );
  const seen = new Set();
  function unique(key, value) {
    check(hash(value) && !seen.has(key + value), "missing_or_reused_" + key);
    seen.add(key + value);
  }
  const windows = [];
  const totals = Object.fromEntries(effects.map((k) => [k, 0]));
  for (const want of calls) {
    const input = observations.find(
      (o) => o?.pre?.runIdSha256 === want.runIdSha256,
    );
    check(
      input && input.clockId === clockId && input.batchId === batchId,
      "batch_or_clock_mismatch",
    );
    const { pre, post, caller, observed, db, cleanup } = input;
    check(
      pre.phase === "precall" &&
        post?.phase === "postcall" &&
        pre.schemaVersion === 1 &&
        post.schemaVersion === 1 &&
        post.candidateSha === candidateSha &&
        pre.candidateSha === candidateSha,
      "candidate_mismatch",
    );
    for (const k of [...bindings, ...seeds]) {
      unique(k, pre[k]);
      check(
        want[k] === pre[k] && (!bindings.includes(k) || pre[k] === post[k]),
        "precall_changed",
      );
    }
    unique("databaseOidSha256", pre.databaseOidSha256);
    check(
      want.databaseOidSha256 === pre.databaseOidSha256 &&
        post.databaseOidSha256 === pre.databaseOidSha256,
      "wrong_database",
    );
    const timing = callerInterval(caller);
    check(timing.callBindingSha256 === pre.callBindingSha256, "wrong_caller");
    windows.push(timing);
    const n = Number(want.outcome === "consent");
    check(
      post.expectedOutcome === want.outcome &&
        post.passed === true &&
        post.dispatchAcceptanceEligible === Boolean(n) &&
        post.verdict ===
          (n ? "verified_dispatch_isolated" : "verified_refusal_no_dispatch") &&
        isDeepStrictEqual(post.reasons, []),
      "decision_mismatch",
    );
    check(
      post.sessionMatched === true &&
        post.savedBeforeSession === true &&
        post.callEnded === true &&
        post.controlsVerified === true &&
        pre.savedAtDbEpochUs === post.savedAtDbEpochUs &&
        pre.savedAtDbEpochUs === want.savedAtDbEpochUs &&
        [post.savedAtDbEpochUs, post.sessionCreatedAtEpochUs].every(
          (s) => typeof s === "string" && /^[1-9][0-9]{1,19}$/u.test(s),
        ) &&
        BigInt(post.savedAtDbEpochUs) < BigInt(post.sessionCreatedAtEpochUs),
      "unfinished_call",
    );
    verifyCounters(pre, post, n);
    check(
      db &&
        observed &&
        db.databaseNameSha256 === pre.databaseNameSha256 &&
        db.databaseOidSha256 === pre.databaseOidSha256 &&
        observed.callBindingSha256 === pre.callBindingSha256 &&
        observed.decision === want.outcome,
      "wrong_observation",
    );
    // Pin identities independently before the caller answers, never derive
    // them from the post-answer DB or a historical session decision.
    for (const k of [
      "confirmationIdSha256",
      "proposalIdSha256",
      "intentIdSha256",
      "proposalRefSha256",
      "operationRefSha256",
      "playbackIdSha256",
    ]) {
      check(
        hash(observed[k]) && observed[k] === db[k],
        "database_decision_mismatch",
      );
    }
    check(
      Number.isSafeInteger(observed.playbackSequence) &&
        observed.playbackSequence >= 0 &&
        Number.isSafeInteger(observed.playbackGeneration) &&
        observed.playbackGeneration >= 0 &&
        db.playbackSequence === observed.playbackSequence &&
        db.playbackGeneration === observed.playbackGeneration &&
        db.bookingDecision === want.outcome,
      "database_decision_mismatch",
    );
    for (const k of [...identities, ...booked]) {
      if (!n && booked.includes(k)) check(post[k] === null, "unexpected_order");
      else unique(k, post[k]);
      check(observed[k] === post[k] && db[k] === post[k], "wrong_link");
    }
    // A completed recording or a closed session alone is not a SIP hangup.
    check(db.carrierEnded === true, "inbound_carrier_not_ended");
    unique("recordingIdSha256", db.recordingIdSha256);
    check(
      db.recordingIdSha256 === observed.recordingIdSha256 &&
        db.recordingBound === true &&
        typeof db.closed === "boolean" &&
        db.finalizations === 1 &&
        db.recordingJobs === 1 &&
        db.callEnds === (db.closed ? 1 : 0) &&
        observed.recordingVerified === true,
      "recording_mismatch",
    );
    for (const k of effects) {
      check(db.effects?.[k] === n, "wrong_effect_count");
      totals[k] += db.effects[k];
    }
    check(
      cleanup?.channels === 0 &&
        cleanup.calls === 0 &&
        cleanup.bridges === 0 &&
        cleanup.testDatabases === 0 &&
        cleanup.listeners === 0,
      "cleanup_incomplete",
    );
  }
  check(
    Object.values(totals).every((v) => v === consent),
    "aggregate_mismatch",
  );
  // Exactly target distinct calls are required. For [answer, end), full occupancy
  // lasts from the last answer to the earliest end. Touching boundaries give zero.
  const overlapUs =
    Math.min(...windows.map((c) => c.endedUs)) -
    Math.max(...windows.map((c) => c.answeredUs));
  check(overlapUs > 0, "no_common_answer_window");
  return {
    candidateSha,
    batchId,
    clockId,
    target,
    overlapUs,
    consent,
    refusal: target - consent,
    totals,
    livePasses: 0,
  };
}

// Invoke in the same read-only database snapshot as the established seven effects() counters.
// Only the aggregate and hashed identities leave the isolated transaction.
export async function readConcurrentCall(tx, readEffects, pinned) {
  const { rows } = await tx.query(
    `SELECT
   current_setting('transaction_read_only')='on' AND
      current_setting('transaction_isolation') IN ('repeatable read','serializable') AS snapshot,
   current_database() AS db_name,
   (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS db_oid,
   s.voice_session_id::text, s.call_id, s.provider_call_id,
   s.active_confirmation_id IS NULL AS no_active_confirmation, s.confirmation_state,
   (SELECT count(*)::int FROM voice.confirmation pending WHERE pending.voice_session_id=s.voice_session_id
     AND pending.state IN ('readback_playing','awaiting_answer')) AS pending_answers,
   pc.confirmation_id::text AS pinned_confirmation_id, pc.state AS pinned_state,
   pc.decision AS pinned_decision, pc.proposal_id::text AS pinned_proposal_id,
   pc.intent_id::text AS pinned_intent_id, pc.action AS pinned_action,
   pc.confirmation_purpose AS pinned_purpose, pc.confirmation_method AS pinned_method,
   pc.readback_playback_id AS pinned_playback_id, pc.playback_generation AS pinned_generation,
   pc.armed_after_playback_seq::text AS pinned_sequence,
   p.proposal_ref AS pinned_proposal_ref, p.operation_ref AS pinned_operation_ref,
   p.effect AS pinned_effect, p.status AS pinned_proposal_status,
   p.task_ref AS proposal_task_ref, p.payload_hash AS proposal_payload_hash,
   i.task_ref AS intent_task_ref, i.operation_ref AS intent_operation_ref,
   i.action AS intent_action, i.effect AS intent_effect, i.status AS intent_status,
   i.target_resource_type AS intent_resource_type, i.target_resource_ref AS intent_resource_ref,
   pc.snapshot_hash AS confirmation_snapshot_hash,
   pc.confirmed_at IS NOT NULL AS confirmation_confirmed, pc.consumed_command_id::text AS consumed_command_id,
   cr.command_id::text, cr.brand_id AS receipt_brand_id, cr.call_id AS receipt_call_id,
   cr.action AS receipt_action,
   cr.payload_hash AS receipt_payload_hash, cr.status AS receipt_status,
   cr.order_id AS receipt_order_id,
   wr.voice_session_id::text AS dispatch_session_id, wr.dedupe_key AS dispatch_dedupe_key,
   wr.payload_ref AS dispatch_payload_ref, wr.status AS dispatch_status,
   rs.brand_id AS scope_brand_id, o.record->>'brandId' AS order_brand_id,
   p.intent_id::text AS proposal_intent_id,
   p.voice_session_id::text AS proposal_session_id, p.confirmation_purpose AS proposal_purpose,
   (SELECT count(*)=1 AND count(*) FILTER (
       WHERE leg.voice_session_id=s.voice_session_id
       AND leg.provider_account_id=s.provider_account_id AND leg.provider_leg_id=s.provider_call_id
       AND isfinite(leg.started_at) AND isfinite(leg.ended_at) AND leg.ended_at >= leg.started_at
    )=1 FROM voice.call_leg leg WHERE leg.leg_role='inbound_carrier') AS carrier_ended,
   c.record->>'recordingId' AS recording_id,
   c.record->>'recordingState'='bound' AND s.recording_state='finalized'
     AND NULLIF(c.record->>'recordingEvidenceRef','') IS NOT NULL
     AND c.status IN ('active','closed') AND c.record->>'status'=c.status
     AND c.record->>'voiceSessionId'=s.voice_session_id::text AS bound,
   -- Ordinary carrier hangup permits an open session for a racing handoff.
   -- Inconsistent dialog and media states are neither open nor closed.
   CASE WHEN s.dialog_state='closed' AND s.media_state='ended' THEN true
        WHEN s.dialog_state<>'closed' AND s.media_state<>'ended' THEN false
        ELSE NULL END AS closed,
   (SELECT count(*)::int FROM voice.session_event e WHERE e.voice_session_id=s.voice_session_id AND e.event_type='call.ended') AS ends,
   (SELECT count(*)::int FROM voice.work_item w WHERE w.voice_session_id=s.voice_session_id AND w.work_type='finalize_recording' AND w.status='completed'
      AND w.dedupe_key='finalize_recording:ai:'||s.voice_session_id::text) AS finalized,
   (SELECT count(*)::int FROM voice.work_item w WHERE w.work_type='finalize_recording') AS recording_jobs,
   (SELECT count(*)::int FROM voice.call_resource_link WHERE resource_type='order') AS links,
   (SELECT count(*)::int FROM voice.command_receipt receipt WHERE receipt.intent_id=i.intent_id) AS intent_receipts,
   (SELECT count(*)::int FROM voice.work_item work WHERE work.command_id=cr.command_id AND work.work_type='request_dispatch') AS dispatch_works,
   o.order_id,j.dispatch_job_id, o.customer_confirmation_id::text AS order_confirmation_id,
   cf.confirmation_id IS NOT NULL AND cf.decision='confirm'
     AND cf.action='create_booking' AND cf.confirmation_purpose='create_booking'
     AND cf.confirmation_method='speech_llm' AS linked_confirm,
   (SELECT count(*)::int FROM voice.confirmation d
      WHERE d.voice_session_id=s.voice_session_id AND d.confirmation_purpose='create_booking'
        AND d.confirmation_method='speech_llm' AND d.state='consumed') AS consumed_decisions,
   (SELECT count(*)::int FROM voice.confirmation d
      WHERE d.voice_session_id=s.voice_session_id AND d.confirmation_purpose='create_booking'
        AND d.confirmation_method='speech_llm' AND d.state='invalidated' AND d.decision='reject') AS rejected_decisions,
   (SELECT count(*)::int FROM voice.confirmation d
      WHERE d.voice_session_id=s.voice_session_id AND d.confirmation_purpose='create_booking'
        AND d.confirmation_method='speech_llm' AND d.state='invalidated' AND d.decision='confirm') AS contrary_refusals
   FROM voice.session s
   JOIN voice.resource_scope rs ON rs.scope_id=s.resource_scope_id
   JOIN crm.phase1_call_sessions c ON c.voice_session_id=s.voice_session_id AND c.call_id=s.call_id
   LEFT JOIN voice.call_resource_link l ON l.voice_session_id=s.voice_session_id AND l.call_id=s.call_id AND l.resource_type='order'
   LEFT JOIN voice.intent i ON i.intent_id=l.intent_id AND i.voice_session_id=s.voice_session_id AND i.bound_order_id=l.resource_ref
   LEFT JOIN voice.confirmation pc ON pc.voice_session_id=s.voice_session_id AND pc.confirmation_id=$1::uuid
   LEFT JOIN voice.confirmation cf ON cf.intent_id=i.intent_id
     AND cf.voice_session_id=s.voice_session_id AND cf.state='consumed'
   LEFT JOIN voice.proposal p ON p.proposal_id=pc.proposal_id AND p.voice_session_id=s.voice_session_id AND p.intent_id=pc.intent_id
   LEFT JOIN voice.command_receipt cr ON cr.intent_id=i.intent_id
   LEFT JOIN voice.work_item wr ON wr.command_id=cr.command_id AND wr.work_type='request_dispatch'
   LEFT JOIN ops.phase1_owned_orders o ON o.call_id=s.call_id AND o.order_id=l.resource_ref
     AND o.voice_intent_id=l.intent_id AND o.customer_confirmation_id=cf.confirmation_id
     AND wr.command_id IS NOT NULL AND o.record->>'recordingId'=c.record->>'recordingId'
     AND NULLIF(c.record->>'recordingEvidenceRef','') IS NOT NULL
     AND o.record->>'recordingEvidenceRef'=c.record->>'recordingEvidenceRef'
   LEFT JOIN ops.phase1_dispatch_jobs j ON j.order_id=o.order_id
   WHERE (c.linked_order_id IS NULL OR c.linked_order_id=o.order_id)
     AND (c.record->>'linkedOrderId' IS NULL OR c.record->>'linkedOrderId'=o.order_id)`,
    [pinned?.confirmationId ?? null],
  );
  check(rows.length === 1, "not_single_linked_session");
  const r = rows[0];
  check(r.snapshot === true, "read_only_snapshot_required");
  const counts = await readEffects({ database: tx });
  check(
    [
      r.db_name,
      r.db_oid,
      r.voice_session_id,
      r.provider_call_id,
      r.call_id,
      r.recording_id,
    ].every((id) => typeof id === "string" && id.trim()) &&
      r.links === counts.orders,
    "database_identity",
  );
  check(
    [0, 1].includes(counts.orders) &&
      [r.order_id, r.dispatch_job_id].every((id) =>
        counts.orders === 1 ? typeof id === "string" && id.trim() : id === null,
      ),
    "unlinked_dispatch",
  );
  // A historical refusal is not the independently pinned answered confirmation.
  const pinMatches =
    pinned &&
    r.voice_session_id === pinned.sessionId &&
    r.pinned_confirmation_id === pinned.confirmationId &&
    r.pinned_proposal_id === pinned.proposalId &&
    r.pinned_intent_id === pinned.intentId &&
    r.pinned_proposal_ref === pinned.proposalRef &&
    r.pinned_operation_ref === pinned.operationRef &&
    r.pinned_playback_id === pinned.playbackId &&
    r.pinned_sequence != null &&
    Number(r.pinned_sequence) === pinned.playbackSequence &&
    r.pinned_generation === pinned.playbackGeneration &&
    r.proposal_intent_id === pinned.intentId &&
    r.proposal_session_id === pinned.sessionId &&
    r.pinned_effect === "create_booking" &&
    r.proposal_purpose === "create_booking" &&
    r.pinned_action === "create_booking" &&
    r.pinned_purpose === "create_booking" &&
    r.pinned_method === "speech_llm" &&
    r.no_active_confirmation === true &&
    r.pending_answers === 0;
  // Bind the order to the exact confirmed intent, snapshot, command receipt
  // and dispatch work. Effect counters do not carry any of these fields.
  const commandPayload =
    r.pinned_proposal_ref && r.pinned_operation_ref && r.proposal_intent_id
      ? digest(
          JSON.stringify({
            proposalRef: r.pinned_proposal_ref,
            operationRef: r.pinned_operation_ref,
            intentId: r.proposal_intent_id,
          }),
        )
      : null;
  const boundCommand =
    r.pinned_intent_id === pinned?.intentId &&
    r.intent_task_ref === r.proposal_task_ref &&
    r.intent_operation_ref === r.pinned_operation_ref &&
    r.intent_action === "create_owned_order" &&
    r.intent_effect === "create_booking" &&
    r.intent_status === "committed" &&
    (r.intent_resource_type === null || r.intent_resource_type === "order") &&
    r.intent_resource_ref === r.order_id &&
    r.confirmation_snapshot_hash === r.proposal_payload_hash &&
    r.confirmation_confirmed === true &&
    r.intent_receipts === 1 &&
    r.command_id != null &&
    (r.consumed_command_id === null ||
      r.consumed_command_id === r.command_id) &&
    r.receipt_brand_id === r.scope_brand_id &&
    r.receipt_brand_id === r.order_brand_id &&
    r.receipt_call_id === r.call_id &&
    r.receipt_action === r.intent_action &&
    r.receipt_payload_hash === commandPayload &&
    r.receipt_status === "succeeded" &&
    r.receipt_order_id === r.order_id &&
    r.dispatch_works === 1 &&
    r.dispatch_session_id === r.voice_session_id &&
    r.dispatch_dedupe_key === `${r.command_id}:request_dispatch` &&
    r.dispatch_payload_ref === r.command_id &&
    r.dispatch_status === "completed";
  const pinnedHash = (key) => (r[key] == null ? null : digest(r[key]));
  return {
    confirmationIdSha256: pinnedHash("pinned_confirmation_id"),
    proposalIdSha256: pinnedHash("pinned_proposal_id"),
    intentIdSha256: pinnedHash("pinned_intent_id"),
    proposalRefSha256: pinnedHash("pinned_proposal_ref"),
    operationRefSha256: pinnedHash("pinned_operation_ref"),
    playbackIdSha256: pinnedHash("pinned_playback_id"),
    playbackSequence:
      r.pinned_sequence == null ? null : Number(r.pinned_sequence),
    playbackGeneration: r.pinned_generation,
    databaseNameSha256: digest(r.db_name),
    databaseOidSha256: digest(r.db_oid),
    callIdSha256: digest(r.call_id),
    voiceSessionIdSha256: digest(r.voice_session_id),
    providerCallIdSha256: digest(r.provider_call_id),
    recordingIdSha256: digest(r.recording_id),
    carrierEnded: r.carrier_ended === true,
    // A linked consumed/confirm belongs to this order. Refusal has no order,
    // and must be backed by this session's invalidated/reject (not a receipt).
    bookingDecision:
      counts.orders === 1 &&
      pinMatches &&
      r.pinned_state === "consumed" &&
      r.pinned_decision === "confirm" &&
      r.pinned_proposal_status === "consumed" &&
      r.confirmation_state === "consumed" &&
      r.linked_confirm === true &&
      boundCommand &&
      r.order_confirmation_id === r.pinned_confirmation_id &&
      r.consumed_decisions === 1
        ? "consent"
        : counts.orders === 0 &&
            pinMatches &&
            r.pinned_state === "invalidated" &&
            r.pinned_decision === "reject" &&
            r.pinned_proposal_status === "prepared" &&
            r.confirmation_state === "invalidated" &&
            r.consumed_decisions === 0 &&
            r.rejected_decisions === 1 &&
            r.contrary_refusals === 0
          ? "refusal"
          : null,
    closed: r.closed,
    recordingBound: r.bound,
    finalizations: r.finalized,
    recordingJobs: r.recording_jobs,
    callEnds: r.ends,
    orderIdSha256: r.order_id === null ? null : digest(r.order_id),
    dispatchJobIdSha256:
      r.dispatch_job_id === null ? null : digest(r.dispatch_job_id),
    effects: counts,
  };
}
