import { expect, it, vi } from "vitest";
import { VoiceCallbackService } from "../../../apps/api/src/modules/voice-booking/voice-callback.service";

import {
  loadCases86,
  selectTelephonyCases,
  TELEPHONY_OWNER_TASK_ID,
  type EvidenceRecord,
} from "./reconcile";
import {
  validateCallbackDueEvidence,
  type CallbackDueEvidence,
} from "./callback-due-evidence";

const taskId = "a0000000-0000-4000-8000-000000000002";
const created = "2026-12-20T00:00:00.000Z";
const deadline = "2026-12-20T06:00:00.000Z";

// Only the DB boundary is synthetic. Exercise getTaskForRead → loadDbTask →
// mapDbTaskRow, including readVoiceRecordingContext, without opening a pool.
async function project(due_at: Date | null) {
  const query = vi
    .fn()
    .mockResolvedValueOnce({
      rows: [
        {
          task_id: taskId,
          voice_session_id: "00000000-0000-4000-8000-000000000004",
          priority: "normal",
          status: "pending",
          version: 1,
          created_at: created,
          updated_at: created,
          scheduled_at: null,
          due_at,
        },
      ],
    })
    .mockResolvedValueOnce({
      rows: [
        { call_id: "synthetic", brand_id: "synthetic", bound_order_id: null },
      ],
    });
  const service = new VoiceCallbackService(undefined, {
    isEnabled: () => true,
    query,
  } as unknown as ConstructorParameters<typeof VoiceCallbackService>[1]);
  const task = await service.getTaskForRead(taskId);
  if (!task) throw new Error("Missing projected task");
  return task;
}

const otherId = "b0000000-0000-4000-8000-000000000003";
const context = {
  frozenCandidateSha: "a".repeat(40),
  frozenCandidateManifestRef: "manifest://synthetic-c11",
};
const cases = selectTelephonyCases(loadCases86());

// In-memory schema examples only. No ledger, PG, browser or phone acceptance.
function fixture(dueAt: string | null = null, case_id = "VA-H10") {
  const definition = cases.find((c) => c.case_id === case_id)!;
  const binding = {
    case_id,
    candidate_sha: context.frozenCandidateSha,
    manifest_ref: context.frozenCandidateManifestRef,
  };
  const record: EvidenceRecord = {
    case_id,
    candidate_sha: binding.candidate_sha,
    requirement_ids: definition.requirement_ids,
    full_acceptance_owner: TELEPHONY_OWNER_TASK_ID,
    required_evidence_levels: definition.required_evidence_levels,
    status: "passed",
    executed_at: created,
    scope: {
      product_ref: "synthetic",
      line_ref: "synthetic",
      provider_profile_version: "v1",
      prompt_version: "v1",
      tool_schema_version: "v1",
      language_stratum: "cmn_tw_mandarin",
    },
    evidence_levels: definition.required_evidence_levels,
    evidence_class: "live_pstn_telephony",
    artifacts: (
      [
        "db_receipt_snapshot",
        "static_audit_report",
        "tool_execution_trace",
        "controlled_audio_recording",
      ] as const
    ).map((kind) => ({
      kind,
      immutable_ref:
        kind === "static_audit_report"
          ? binding.manifest_ref + "/" + case_id
          : "evidence://telephony-dev-fixture/" + case_id + "/" + kind,
      sha256: "b".repeat(64),
      pii_redacted: true,
      storage_tier:
        kind === "static_audit_report"
          ? "repo_redacted_summary"
          : "controlled_external_evidence_store",
    })),
    observed_effects: {
      dialogue_summary: "Synthetic C11 unit example only",
      // Each case logs only what its own cases-86.json `expected_tools` names:
      // VA-H11 starts from an armed proposal and has no present_confirmation.
      tool_calls_observed:
        case_id === "VA-H10"
          ? [
              "begin_identity_verification(purpose=callback_contact)=ok",
              "complete_identity_verification(challenge_ref=synthetic)=ok",
              "prepare_callback(callback_window=synthetic,pending_goal=synthetic)=ok",
              "present_confirmation(proposal_ref=synthetic)=ok",
              "respond_to_confirmation(proposal_ref=synthetic,decision=confirm)=ok",
            ]
          : [
              "prepare_callback(callback_window=synthetic,pending_goal=synthetic)=ok",
              "respond_to_confirmation(proposal_ref=synthetic,decision=confirm)=ok",
              "get_handoff_status(handoff_ref=synthetic)=ok",
            ],
      domain_receipts_verified: [
        "candidate_version=" + binding.candidate_sha,
        "callback_task_id=" + taskId,
        ...(case_id === "VA-H10"
          ? [
              "contact_ref_source_and_scope=callback_contact",
              "callback_proposal_and_confirmation=confirmed",
              "db_durable_callback_receipt=succeeded",
              "scope_escalation_denial=denied",
            ]
          : [
              "coordinated_transaction_race_log=true",
              "callback_receipt_or_rejection=scheduled",
              "handoff_attempt_final_state=cancelled",
            ]),
      ],
      media_and_handoff_verified: null,
      discrepancies: [],
      negative_assertions_checked: definition.negative_cases.map(
        (_, i) => "negative_" + (i + 1) + "=pass",
      ),
    },
    reviewer: {
      reviewer_id: "synthetic-reviewer",
      review_role: "independent_agent_reviewer",
      reviewed_at: created,
      verdict: "approved",
    },
    blocker: null,
    not_applicable_scope_justification: null,
    full_service_still_unverified: false,
  };
  const target = {
    taskId,
    priority: "normal" as const,
    createdAt: created,
    dueAt,
  };
  const peer = {
    ...target,
    taskId: otherId,
    dueAt: dueAt === null ? deadline : null,
  };
  const order = dueAt === null ? [peer, target] : [target, peer];
  const sla = {
    ...binding,
    taskId,
    status: "pending" as const,
    dueAt,
    checkedAt: created,
    breached: false,
  };
  const evidence: CallbackDueEvidence = {
    persisted: {
      ...binding,
      task_id: taskId,
      due_at: dueAt,
      status: "pending",
      priority: "normal",
      created_at: new Date(created),
    },
    api: { ...binding, ...target, status: "pending" },
    voiceCallbacks: { ...binding, taskId, displayedDueAt: dueAt, order },
    callcenter: {
      ...binding,
      callbackTaskId: taskId,
      observedAt: created,
      display: dueAt === null ? null : { kind: "dueIn", minutes: 360 },
      order: order.map((row) => ({
        callbackTaskId: row.taskId,
        dueAt: row.dueAt,
      })),
    },
    serviceSla: { ...sla },
    callcenterSla: { ...sla },
  };
  const expected = { taskId, dueAt };
  function check(input: Partial<CallbackDueEvidence> = evidence) {
    return validateCallbackDueEvidence(record, context, expected, input).map(
      (v) => v.code,
    );
  }
  return { record, evidence, expected, binding, check };
}

it.each(["VA-H10", "VA-H11"])(
  "accepts explicit null on the same committed %s callback without mutating inputs",
  (id) => {
    const { record, evidence, check } = fixture(null, id);
    const original = structuredClone({ record, evidence });
    expect(check()).toEqual([]);
    expect({ record, evidence }).toEqual(original);
  },
);

it("rejects the service's null → epoch projection even when Ops masks it", async () => {
  const { evidence, check } = fixture();
  const task = await project(null);
  Object.assign(evidence.api, task);
  // C11 product fix is outstanding on 8af22fb3. A corrected service can
  // return null without making this offline guard depend on the defect.
  if (task.dueAt === null) expect(check()).toEqual([]);
  else expect(check()).toContain("EPOCH_DEADLINE");
});

it("rejects epoch in the API even if only the projected deadline is wrong", () => {
  const { evidence, check } = fixture();
  evidence.api.dueAt = "1970-01-01T00:00:00Z";
  expect(check()).toContain("EPOCH_DEADLINE");
});

it("accepts the real specified projection and equivalent offset, minute and PG timestamps", async () => {
  const { evidence, check } = fixture(deadline);
  Object.assign(evidence.api, await project(new Date(deadline)));
  evidence.persisted.due_at = new Date(deadline);
  evidence.voiceCallbacks.displayedDueAt = "2026-12-20T14:00+0800";
  evidence.callcenter.order[0]!.dueAt = "2026-12-20T01:00:00-05:00";
  expect(check()).toEqual([]);
});

it.each([
  null,
  "2026-12-20T14:00:00Z",
  "2026-12-20T06:00:00.000001Z",
  "2026-02-30T06:00Z",
  "2026-12-20T06:00",
  "",
])("rejects a lost, changed or invalid API deadline %s", (value) => {
  const { evidence, check } = fixture(deadline);
  evidence.api.dueAt = value;
  expect(check()).toContain("DUE_MISMATCH");
});

it("rejects a coordinated time change even when all readbacks agree", () => {
  const { expected, check } = fixture(deadline);
  expected.dueAt = "2026-12-20T06:01:00Z";
  expect(check().filter((code) => code === "DUE_MISMATCH")).toHaveLength(6);
});

it("rejects offset-equivalent epoch, invented deadlines and false overdue independently", () => {
  const { evidence, check } = fixture();
  evidence.persisted.due_at = new Date(0);
  evidence.voiceCallbacks.displayedDueAt = "1970-01-01T08:00+08:00";
  evidence.callcenter.display = { kind: "overdueBy", minutes: 1 };
  evidence.callcenterSla.breached = evidence.serviceSla.breached = true;
  expect(check()).toEqual([
    "EPOCH_DEADLINE",
    "EPOCH_DEADLINE",
    "FALSE_OVERDUE",
    "INVALID_SERVICE_SLA",
    "INVALID_CALLCENTER_SLA",
  ]);
});

it("lists every absent observation, never normalizing an omission to null or false", () => {
  const { check } = fixture();
  expect(check({})).toEqual([
    "MISSING_PERSISTED_DUE",
    "MISSING_API_DUE",
    "MISSING_VOICE_CALLBACKS_DISPLAY",
    "MISSING_CALLCENTER_DISPLAY",
    "MISSING_VOICE_CALLBACKS_ORDER",
    "MISSING_CALLCENTER_ORDER",
    "MISSING_SERVICE_SLA",
    "MISSING_CALLCENTER_SLA",
  ]);
});

it("rejects incomplete observations even in present receipt objects", () => {
  const { check, evidence } = fixture();
  Reflect.deleteProperty(evidence.api, "dueAt");
  Reflect.deleteProperty(evidence.persisted, "due_at");
  Reflect.deleteProperty(evidence.voiceCallbacks, "displayedDueAt");
  Reflect.deleteProperty(evidence.callcenter, "display");
  Reflect.deleteProperty(evidence.serviceSla, "breached");
  evidence.callcenterSla.checkedAt = "yesterday";
  expect(check()).toEqual(
    expect.arrayContaining([
      "MISSING_PERSISTED_DUE",
      "MISSING_API_DUE",
      "MISSING_VOICE_CALLBACKS_DISPLAY",
      "MISSING_CALLCENTER_DISPLAY",
      "MISSING_SERVICE_SLA",
      "MISSING_CALLCENTER_SLA",
    ]),
  );
});

it("requires the existing frozen candidate, manifest, receipt and DB artifact checks", () => {
  const { record, evidence, expected, check } = fixture();
  expect(
    validateCallbackDueEvidence(record, {}, expected, evidence).map(
      (v) => v.code,
    ),
  ).toContain("MISSING_FROZEN_CONTEXT");
  record.candidate_sha = "b".repeat(40);
  record.artifacts = record.artifacts.filter(
    (a) => a.kind !== "static_audit_report" && a.kind !== "db_receipt_snapshot",
  );
  expect(check()).toEqual(
    expect.arrayContaining([
      "CROSS_VERSION_SHA",
      "MANIFEST_REF_MISMATCH",
      "CANDIDATE_VERSION_RECEIPT_MISMATCH",
      "MISSING_DB_SNAPSHOT",
    ]),
  );
  record.status = "blocked";
  expect(check()).toContain("CALLBACK_RECORD_NOT_PASSED");
});

it("will not take task identity from tool logs or ignore earlier contradictory receipts", () => {
  const { record, check } = fixture();
  const effects = record.observed_effects!;
  effects.tool_calls_observed.push(
    effects.domain_receipts_verified.splice(1, 1)[0]!,
  );
  expect(check()).toContain("CALLBACK_TASK_MISMATCH");
  effects.domain_receipts_verified.push(
    "callback_task_id=" + otherId,
    "callback_task_id=" + taskId,
  );
  effects.domain_receipts_verified.unshift(
    "db_durable_callback_receipt=failed",
  );
  expect(check()).toEqual(
    expect.arrayContaining([
      "CALLBACK_TASK_MISMATCH",
      "CALLBACK_NOT_COMMITTED",
    ]),
  );
});

it.each([
  ["VA-H10", null],
  ["VA-H10", deadline],
  ["VA-H11", null],
  ["VA-H11", deadline],
] as const)("checks every callback_ref for %s due %s", (id, dueAt) => {
  const { record, check } = fixture(dueAt, id);
  const receipts = record.observed_effects!.domain_receipts_verified;
  expect(check()).toEqual([]);
  receipts.push("callback_ref=" + taskId);
  expect(check()).toEqual([]);
  receipts.pop();
  receipts.push("callback_ref=" + otherId);
  expect.soft(check()).toContain("CALLBACK_TASK_MISMATCH");
  receipts.push("callback_ref=" + taskId);
  expect(check()).toContain("CALLBACK_TASK_MISMATCH");
});

it("requires callback_task_id even with a valid callback_ref and rejects malformed refs", () => {
  const { record, check } = fixture();
  const receipts = record.observed_effects!.domain_receipts_verified;
  receipts.splice(1, 1, "callback_ref=" + taskId);
  expect(check()).toContain("CALLBACK_TASK_MISMATCH");
  receipts.push("callback_task_id=" + taskId);
  for (const ref of ["callback_ref", "callback_ref=", "callback_ref=invalid"]) {
    receipts.push(ref);
    expect.soft(check(), ref).toContain("CALLBACK_TASK_MISMATCH");
    receipts.pop();
  }
});

it.each(["VA-H10", "VA-H11"])(
  "matches %s UUID values across receipts, PG, API, both pages and SLA",
  (id) => {
    const { expected, evidence, record, check } = fixture(null, id);
    const receipts = record.observed_effects!.domain_receipts_verified;
    const upper = taskId.toUpperCase();
    receipts.push("callback_ref=" + upper);
    expect(check()).toEqual([]);
    receipts.push("callback_task_id=" + upper);
    expect.soft(check(), "callback_task_id").toEqual([]);
    receipts.pop();
    for (const change of [
      { persisted: { ...evidence.persisted, task_id: upper } },
      { api: { ...evidence.api, taskId: upper } },
      { voiceCallbacks: { ...evidence.voiceCallbacks, taskId: upper } },
      { callcenter: { ...evidence.callcenter, callbackTaskId: upper } },
      { serviceSla: { ...evidence.serviceSla, taskId: upper } },
      { callcenterSla: { ...evidence.callcenterSla, taskId: upper } },
    ]) {
      expect
        .soft(check({ ...evidence, ...change }), Object.keys(change)[0])
        .toEqual([]);
    }
    evidence.voiceCallbacks.order[1]!.taskId = upper;
    evidence.voiceCallbacks.taskId = upper;
    expect(check()).toEqual([]);
    expected.taskId = upper;
    expect(check()).toEqual([]);
  },
);

it.each(["VA-H10", "VA-H11"])(
  "checks the DB snapshot itself even with a valid %s audit report",
  (id) => {
    const { record, check } = fixture(null, id);
    const db = record.artifacts[0]!;
    const manifest = context.frozenCandidateManifestRef;
    const other = id === "VA-H10" ? "VA-H11" : "VA-H10";
    db.immutable_ref = manifest + "/" + id + "/db_receipt_snapshot";
    expect(check()).toEqual([]);
    db.immutable_ref = "voice-evidence://controlled/sha256/" + db.sha256;
    expect(check()).toEqual([]);
    db.immutable_ref = manifest + "/" + other + "/db_receipt_snapshot";
    expect(check()).toContain("CROSS_CASE_ARTIFACT_REF");
    record.artifacts.push({
      ...db,
      immutable_ref: manifest + "/" + id + "/db",
    });
    expect(check()).toContain("CROSS_CASE_ARTIFACT_REF");
    db.immutable_ref = manifest + "-other/" + id + "/db";
    expect(check()).toContain("MANIFEST_REF_MISMATCH");
  },
);

it.each([
  ["VA-H10", "callback_receipt_or_rejection", "received", "rejected"],
  ["VA-H11", "db_durable_callback_receipt", "succeeded", "failed"],
] as const)("checks optional outcome receipts for %s", (id, key, win, loss) => {
  const { record, check } = fixture(null, id);
  const receipts = record.observed_effects!.domain_receipts_verified;
  receipts.push(key + "=" + win);
  expect(check()).toEqual([]);
  receipts.pop();
  receipts.push(key + "=" + loss);
  expect(check()).toContain("CALLBACK_NOT_COMMITTED");
  receipts.push(key + "=" + win);
  expect(check()).toContain("CALLBACK_NOT_COMMITTED");
});

it.each(["connecting", "connected", "connected_handoff", "succeeded"])(
  "rejects an H11 handoff win of %s before or after withdrawal",
  (state) => {
    const { record, check } = fixture(null, "VA-H11");
    const receipts = record.observed_effects!.domain_receipts_verified;
    const win = "handoff_attempt_final_state=" + state;
    receipts.unshift(win);
    expect.soft(check(), "before").toContain("CALLBACK_RACE_AMBIGUOUS");
    receipts.shift();
    receipts.push(win);
    expect(check(), "after").toContain("CALLBACK_RACE_AMBIGUOUS");
  },
);

it("accepts all H11 withdrawal outcomes and requires one for a callback win", () => {
  const { record, check } = fixture(deadline, "VA-H11");
  const receipts = record.observed_effects!.domain_receipts_verified;
  receipts.pop();
  expect(check()).toContain("CALLBACK_RACE_AMBIGUOUS");
  for (const state of [
    "cancelled",
    "cancelled_handoff",
    "rejected",
    "rejected_handoff",
  ]) {
    receipts.push("handoff_attempt_final_state=" + state);
    expect(check()).toEqual([]);
  }
});

it("rejects an H11 handoff win as callback evidence", () => {
  const { record, check } = fixture(null, "VA-H11");
  record.observed_effects!.domain_receipts_verified.splice(
    -2,
    2,
    "callback_receipt_or_rejection=rejected",
    "handoff_attempt_final_state=connected",
  );
  expect(check()).toContain("CALLBACK_NOT_COMMITTED");
});

it.each([
  "persisted",
  "api",
  "voiceCallbacks",
  "callcenter",
  "serviceSla",
  "callcenterSla",
] as const)(
  "binds %s to the same candidate, manifest, case and callback",
  (layer) => {
    const { evidence, check } = fixture();
    const receipt = evidence[layer];
    receipt.candidate_sha = "c".repeat(40);
    expect(check()).toContain("CALLBACK_CANDIDATE_MISMATCH");
    receipt.candidate_sha = context.frozenCandidateSha;
    receipt.manifest_ref = context.frozenCandidateManifestRef + "-other";
    expect(check()).toContain("CALLBACK_CANDIDATE_MISMATCH");
    receipt.manifest_ref = context.frozenCandidateManifestRef;
    receipt.case_id = "VA-H11";
    expect(check()).toContain("CALLBACK_CANDIDATE_MISMATCH");
    receipt.case_id = "VA-H10";
    if ("task_id" in receipt) receipt.task_id = otherId;
    else if ("callbackTaskId" in receipt) receipt.callbackTaskId = otherId;
    else receipt.taskId = otherId;
    expect(check()).toContain("CALLBACK_TASK_MISMATCH");
  },
);

it.each([
  ["voiceCallbacks", "INVALID_VOICE_CALLBACKS_ORDER"],
  ["callcenter", "INVALID_CALLCENTER_ORDER"],
] as const)(
  "checks explicit bindings on target and peer in %s order",
  (page, code) => {
    const { evidence, binding, check } = fixture();
    const conflict = {
      candidate_sha: "c".repeat(40),
      manifest_ref: binding.manifest_ref + "-other",
      case_id: "VA-H11",
    };
    for (const row of evidence[page].order) {
      for (const key of ["candidate_sha", "manifest_ref", "case_id"] as const) {
        row[key] = conflict[key];
        expect.soft(check(), key).toEqual([code]);
        row[key] = binding[key];
        expect(check()).toEqual([]);
      }
    }
  },
);

it("matches UUIDs by value for both queue targets and voice sort ties", () => {
  const { evidence, check } = fixture(deadline);
  const [target, peer] = evidence.voiceCallbacks.order;
  evidence.voiceCallbacks.order = [
    target!,
    { ...peer!, taskId: otherId.toUpperCase(), dueAt: deadline },
    { ...peer!, taskId: "00000000-0000-4000-8000-000000000005" },
  ];
  evidence.callcenter.order[0]!.callbackTaskId = taskId.toUpperCase();
  expect(check()).toEqual([]);
});

it("rejects a voice peer that repeats the target UUID in uppercase", () => {
  const { evidence, check } = fixture();
  evidence.voiceCallbacks.order[0]!.taskId = taskId.toUpperCase();
  expect(check()).toEqual(["INVALID_VOICE_CALLBACKS_ORDER"]);
});

it("distinguishes opaque callcenter IDs but rejects duplicate UUIDs", () => {
  const { evidence, check } = fixture();
  const [peer, target] = evidence.callcenter.order;
  evidence.callcenter.order = [
    { ...peer!, callbackTaskId: "Desk" },
    { ...peer!, callbackTaskId: "desk" },
    target!,
  ];
  expect(check()).toEqual([]);
  evidence.callcenter.order = [
    { ...peer!, callbackTaskId: taskId.toUpperCase() },
    target!,
  ];
  expect(check()).toEqual(["INVALID_CALLCENTER_ORDER"]);
});

it("respects voice priority before nulls-last and the separate callcenter deadline sort", () => {
  const { evidence: e, check } = fixture();
  const [peer, target] = e.voiceCallbacks.order;
  const emergency = {
    ...target!,
    taskId: "00000000-0000-4000-8000-000000000001",
    priority: "emergency" as const,
  };
  e.voiceCallbacks.order = [emergency, peer!, target!];
  expect(check()).toEqual([]);
  e.voiceCallbacks.order = [peer!, emergency, target!];
  expect(check()).toEqual(["INVALID_VOICE_CALLBACKS_ORDER"]);
  e.voiceCallbacks.order = [emergency, target!, peer!];
  e.callcenter.order = [...e.callcenter.order].reverse();
  expect(check()).toEqual([
    "INVALID_VOICE_CALLBACKS_ORDER",
    "INVALID_CALLCENTER_ORDER",
  ]);
});

it("checks chronological order and voice created_at and task_id ties", () => {
  const { evidence: e, check } = fixture(deadline);
  const [target, peer] = e.voiceCallbacks.order;
  const tie = { ...peer!, dueAt: "2026-12-20T14:00+08:00" };
  const later = {
    ...target!,
    taskId: "00000000-0000-4000-8000-000000000005",
    dueAt: "2026-12-20T03:00-04:00",
  };
  e.voiceCallbacks.order = [target!, tie, later];
  expect(check()).toEqual([]);
  e.voiceCallbacks.order = [tie, target!, later];
  expect(check()).toContain("INVALID_VOICE_CALLBACKS_ORDER");
  tie.createdAt = "2026-12-19T23:59Z";
  expect(check()).toEqual([]);
  e.voiceCallbacks.order = [target!, tie, later];
  expect(check()).toContain("INVALID_VOICE_CALLBACKS_ORDER");
  e.voiceCallbacks.order = [later, target!];
  expect(check()).toContain("INVALID_VOICE_CALLBACKS_ORDER");
});

it("rejects trivial, duplicate, missing-target and changed-target orders", () => {
  const { evidence: e, check } = fixture();
  const [peer, target] = e.callcenter.order;
  for (const rows of [
    [target!],
    [peer!, target!, target!],
    [peer!, { ...target!, callbackTaskId: "other" }],
    [peer!, { ...target!, dueAt: deadline }],
  ]) {
    e.callcenter.order = rows;
    expect(check()).toEqual(["INVALID_CALLCENTER_ORDER"]);
  }
});

it.each(["serviceSla", "callcenterSla", "callcenter"] as const)(
  "rejects %s observations before callback creation even with no deadline",
  (layer) => {
    const { evidence, check } = fixture();
    const early = "2025-12-20T00:00Z";
    if (layer === "callcenter") evidence.callcenter.observedAt = early;
    else evidence[layer].checkedAt = early;
    expect(check()).toEqual(["OBSERVATION_BEFORE_CREATION"]);
  },
);

it("allows independent observation times at or after creation, including offset equivalents", () => {
  const { evidence, check } = fixture(deadline);
  evidence.serviceSla.checkedAt = "2026-12-20T08:00+08:00";
  evidence.callcenterSla.checkedAt = "2026-12-20T06:01Z";
  evidence.callcenterSla.breached = true;
  evidence.callcenter.observedAt = "2026-12-20T05:59Z";
  evidence.callcenter.display = { kind: "dueIn", minutes: 1 };
  expect(check()).toEqual([]);
});

it("checks creation down to PG microseconds for a specified deadline", () => {
  const { evidence, check } = fixture(deadline);
  const createdAt = "2026-12-20T00:00:00.000001Z";
  evidence.persisted.created_at = evidence.api.createdAt = createdAt;
  evidence.voiceCallbacks.order[0]!.createdAt = createdAt;
  evidence.callcenter.observedAt = evidence.serviceSla.checkedAt = createdAt;
  expect(check()).toEqual(["OBSERVATION_BEFORE_CREATION"]);
  evidence.callcenterSla.checkedAt = "2026-12-20T08:00:00.000001+08:00";
  expect(check()).toEqual([]);
});

it("rejects changed SLA inputs even if the decision happens to match", () => {
  const { evidence, check } = fixture(deadline);
  evidence.serviceSla.dueAt = null;
  evidence.callcenterSla.status = "cancelled";
  expect(check()).toEqual(["DUE_MISMATCH", "INVALID_CALLCENTER_SLA"]);
});

it("rejects a false callcenter order between two specified instants, regardless of offset", () => {
  const { evidence, check } = fixture(deadline);
  const target = evidence.callcenter.order[0]!;
  const earlier = { callbackTaskId: otherId, dueAt: "2026-12-20T13:00+08:00" };
  evidence.callcenter.order = [earlier, target];
  expect(check()).toEqual([]);
  evidence.callcenter.order = [target, earlier];
  expect(check()).toEqual(["INVALID_CALLCENTER_ORDER"]);
});

it("rejects a changed PG row or mismatched API sort keys", () => {
  const { evidence, check } = fixture(deadline);
  evidence.persisted.due_at = null;
  evidence.api.priority = "urgent";
  expect(check()).toEqual([
    "DUE_MISMATCH",
    "CALLBACK_ROW_MISMATCH",
    "INVALID_VOICE_CALLBACKS_ORDER",
  ]);
});

it("distinguishes strict SLA boundaries, relative display rounding and status eligibility", () => {
  const { evidence: e, check } = fixture(deadline);
  e.callcenter.observedAt = "2026-12-20T06:00:30Z";
  e.callcenter.display = { kind: "dueIn", minutes: 0 };
  e.serviceSla.checkedAt = e.callcenterSla.checkedAt = deadline;
  expect(check()).toEqual([]);
  e.serviceSla.checkedAt = e.callcenterSla.checkedAt =
    "2026-12-20T06:00:00.001Z";
  expect(check()).toEqual(["INVALID_SERVICE_SLA", "INVALID_CALLCENTER_SLA"]);
  e.serviceSla.breached = e.callcenterSla.breached = true;
  expect(check()).toEqual([]);
  e.callcenter.observedAt = "2026-12-20T06:00:30.001Z";
  expect(check()).toEqual(["DUE_MISMATCH"]);
  e.callcenter.display = { kind: "overdueBy", minutes: 1 };
  expect(check()).toEqual([]);
  e.api.status =
    e.persisted.status =
    e.serviceSla.status =
    e.callcenterSla.status =
      "claimed";
  expect(check()).toEqual(["INVALID_CALLCENTER_SLA"]);
  e.callcenterSla.breached = false;
  expect(check()).toEqual([]);
  e.api.status =
    e.persisted.status =
    e.serviceSla.status =
    e.callcenterSla.status =
      "completed";
  expect(check()).toEqual(["INVALID_SERVICE_SLA"]);
  e.serviceSla.breached = false;
  expect(check()).toEqual([]);
});
