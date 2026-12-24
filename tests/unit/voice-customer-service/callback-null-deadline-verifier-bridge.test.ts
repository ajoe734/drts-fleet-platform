/**
 * C11 offline contract only. SQL transport, SMS, media, Ops observations
 * and telephony evidence are synthetic. No ledger writes or PG/browser/PSTN claims.
 * Real persistence is covered by r03-callback-recipient.integration.test.ts.
 */
import { afterEach, assert, expect, it, vi } from "vitest";
import {
  compareCallbackDeadlines,
  compareVoiceCallbackTasks,
} from "@drts/contracts";
import { VoiceCallbackController } from "../../../apps/api/src/modules/voice-booking/voice-callback.controller";
import type { CallbackCommandReceipt } from "../../../apps/api/src/modules/voice-booking/voice-callback.service";
import { createCallbackFixture } from "../voice-r03-callback-recipient-20261210/callback-fixture";
import {
  validateCallbackDueEvidence,
  type CallbackDueEvidence,
} from "../voice-telephony-evidence/callback-due-evidence";
import {
  loadCases86,
  selectTelephonyCases,
  type EvidenceRecord,
} from "../voice-telephony-evidence/reconcile";

const voiceSessionId = "a0000000-0000-4000-8000-000000000001";
const peerId = "b0000000-0000-4000-8000-000000000002";
const scope = "c0000000-0000-4000-8000-000000000003";
const created = "2026-12-20T00:00:00.000Z";
const checkedAt = "2026-12-20T01:00:00.000Z";
const binding = {
  case_id: "VA-H10",
  candidate_sha: "a".repeat(40),
  manifest_ref: "manifest://synthetic-c11-bridge",
};
const context = {
  frozenCandidateSha: binding.candidate_sha,
  frozenCandidateManifestRef: binding.manifest_ref,
};

function syntheticRecord(
  taskId: string,
  receipt: CallbackCommandReceipt,
): EvidenceRecord {
  const definition = selectTelephonyCases(loadCases86()).find(
    (c) => c.case_id === binding.case_id,
  )!;
  return {
    case_id: definition.case_id,
    candidate_sha: binding.candidate_sha,
    requirement_ids: definition.requirement_ids,
    full_acceptance_owner: definition.full_acceptance_owner,
    required_evidence_levels: definition.required_evidence_levels,
    status: "passed",
    executed_at: checkedAt,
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
          ? `${binding.manifest_ref}/${binding.case_id}`
          : `evidence://telephony-dev-fixture/${binding.case_id}/${kind}`,
      sha256: "b".repeat(64),
      pii_redacted: true,
      storage_tier:
        kind === "static_audit_report"
          ? "repo_redacted_summary"
          : "controlled_external_evidence_store",
    })),
    observed_effects: {
      dialogue_summary: "Synthetic offline callback bridge only",
      tool_calls_observed: [
        "begin_identity_verification(purpose=callback_contact)=ok",
        "complete_identity_verification(challenge_ref=synthetic)=ok",
        "prepare_callback(callback_window=synthetic,pending_goal=synthetic)=ok",
        "present_confirmation(proposal_ref=synthetic)=ok",
        "respond_to_confirmation(proposal_ref=synthetic,decision=confirm)=ok",
      ],
      domain_receipts_verified: [
        `candidate_version=${binding.candidate_sha}`,
        `callback_task_id=${receipt.taskId}`,
        `callback_ref=${taskId}`,
        `db_durable_callback_receipt=${receipt.status}`,
        "contact_ref_source_and_scope=callback_contact",
        "callback_proposal_and_confirmation=confirmed",
        "scope_escalation_denial=denied",
      ],
      media_and_handoff_verified: null,
      discrepancies: [],
      negative_assertions_checked: definition.negative_cases.map(
        (_, i) => `negative_${i + 1}=pass`,
      ),
    },
    reviewer: {
      reviewer_id: "synthetic-reviewer",
      review_role: "independent_agent_reviewer",
      reviewed_at: checkedAt,
      verdict: "approved",
    },
    blocker: null,
    not_applicable_scope_justification: null,
    full_service_still_unverified: false,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

async function bridge(confirmed: string | null) {
  vi.useFakeTimers({ now: new Date(created), toFake: ["Date"] });
  const h = await createCallbackFixture({
    callId: "call-1",
    claims: {
      iss: "drts_voice_capability_issuer",
      aud: "voice-tool-gateway",
      exp: Math.floor(Date.now() / 1000) + 300,
      servicePrincipalId: "voice-worker",
      voiceSessionId,
      resourceScopeId: scope,
      routeProfileVersion: 1,
      leaseEpoch: 1,
      scopes: ["session_execute"],
    },
  });
  const callbackWindow =
    confirmed === null ? "未指定" : `2026-12-20T08:10:00+08:00..${confirmed}`;
  const prepared = await h.execute({
    name: "prepare_callback",
    args: {
      contact_ref: await h.verify(),
      callback_window: callbackWindow,
      pending_goal: "請專員回撥",
    },
  });
  expect(prepared.outcome).toBe("ok");
  const proposalRef = String(prepared.data.proposal_ref);
  expect(h.getProposal(proposalRef)?.authoritative_readback).toContain(
    callbackWindow,
  );
  const confirm = await h.present(proposalRef);
  const result = await confirm();
  expect(result).toMatchObject({
    outcome: "ok",
    data: { effect: "schedule_callback", receipt_status: "succeeded" },
  });
  const taskId = String(result.data.callback_ref);
  expect(h.tasks).toHaveLength(1);
  const row = h.tasks[0]!;
  assert(row.task_id === taskId && row.voice_session_id === voiceSessionId);
  assert(row.status === "pending" && row.priority === null);
  assert(row.due_at === null || typeof row.due_at === "string");
  expect(row.due_at).toBe(
    confirmed === null ? null : "2026-12-20T00:30:00.000Z",
  );

  // The R03 SQL transport supports single reads. Supply its one queue row
  // for listTasksForRead, leaving the detail and receipt queries untouched.
  const query = h.db.query;
  h.db.query = async (sql, params = []) => {
    if (sql.startsWith("SELECT t.task_id FROM voice.callback_task")) {
      expect(params[0]).toBe(scope);
      return { rows: [{ task_id: row.task_id }], rowCount: 1 };
    }
    return query(sql, params);
  };
  const api = new VoiceCallbackController(h.callbacks, h.sessionRepository);
  const { receipt, task: saved } = (
    await api.receipt(String(row.create_action_key))
  ).data;
  if (!receipt?.taskId || !saved) throw new Error("Missing callback receipt");
  const { task } = (await api.get(taskId)).data;
  const { items } = (await api.list(scope)).data;
  expect(saved).toEqual(task);
  expect(items).toEqual([task]);
  expect(task.consentRef).toBe(h.getConfirmations()[0]!.confirmationId);
  vi.setSystemTime(new Date(checkedAt));
  h.callbacks["tasks"].set(task.taskId, task);
  // One comparable synthetic peer per page. Keep the actual callback's
  // projection separate from the expected, originally confirmed deadline.
  const pageRows = [
    ...items.map(({ taskId, priority, dueAt, createdAt }) => ({
      taskId,
      priority,
      dueAt,
      createdAt,
    })),
    {
      taskId: peerId,
      priority: "normal" as const,
      createdAt: created,
      dueAt: confirmed === null ? "2026-12-20T02:00:00Z" : null,
    },
  ];
  const sla = {
    ...binding,
    taskId: task.taskId,
    dueAt: task.dueAt,
    status: task.status,
    checkedAt,
  };
  const evidence: CallbackDueEvidence = {
    persisted: {
      ...binding,
      task_id: row.task_id,
      created_at: String(row.created_at),
      due_at: row.due_at,
      status: row.status,
      priority: row.priority,
    },
    api: {
      ...binding,
      taskId: task.taskId,
      status: task.status,
      dueAt: task.dueAt,
      createdAt: task.createdAt,
      priority: task.priority,
    },
    voiceCallbacks: {
      ...binding,
      taskId,
      displayedDueAt: confirmed,
      order: [...pageRows].sort(compareVoiceCallbackTasks),
    },
    callcenter: {
      ...binding,
      callbackTaskId: taskId,
      observedAt: checkedAt,
      display: confirmed === null ? null : { kind: "overdueBy", minutes: 30 },
      order: pageRows
        .map((t) => ({ callbackTaskId: t.taskId, dueAt: t.dueAt }))
        .sort((a, b) => compareCallbackDeadlines(a.dueAt, b.dueAt)),
    },
    serviceSla: { ...sla, breached: h.callbacks.isSlaBreached(task.taskId) },
    callcenterSla: { ...sla, breached: confirmed !== null },
  };
  const record = syntheticRecord(taskId, receipt);
  const check = () =>
    validateCallbackDueEvidence(
      record,
      context,
      { taskId, dueAt: confirmed },
      evidence,
    ).map((v) => v.code);
  return { evidence, record, check };
}

it("requires the actual receipt, detail, list and SLA to agree on explicit null", async () => {
  const { evidence, record, check } = await bridge(null);
  expect(check()).toEqual([]);
  expect(evidence.api.dueAt).toBeNull();
  expect(evidence.serviceSla.breached).toBe(false);
  record.observed_effects!.domain_receipts_verified.push(
    `callback_ref=${peerId}`,
  );
  expect(check()).toContain("CALLBACK_TASK_MISMATCH");
});

it("accepts an equivalent offset and detects an overdue callback", async () => {
  const { evidence, check } = await bridge("2026-12-20T08:30:00+08:00");
  expect(check()).toEqual([]);
  expect(evidence.serviceSla.breached).toBe(true);
  evidence.api.candidate_sha = "f".repeat(40);
  expect(check()).toContain("CALLBACK_CANDIDATE_MISMATCH");
});

it("rejects a projected epoch even when the synthetic displays say unset", async () => {
  const { evidence, check } = await bridge(null);
  expect(check()).toEqual([]);
  evidence.api.dueAt = new Date(0).toISOString();
  expect(check()).toContain("EPOCH_DEADLINE");
});
