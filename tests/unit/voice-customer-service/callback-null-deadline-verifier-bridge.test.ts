/**
 * C11 offline contract only. The DB rows, confirmation, Ops displays and
 * telephony record are synthetic. No ledger writes or PG/browser/PSTN claims.
 * Real persistence is covered by r03-callback-recipient.integration.test.ts.
 */
import { afterEach, expect, it, vi } from "vitest";
import {
  compareCallbackDeadlines,
  compareVoiceCallbackTasks,
} from "@drts/contracts";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceCallbackController } from "../../../apps/api/src/modules/voice-booking/voice-callback.controller";
import { VoiceCallbackService } from "../../../apps/api/src/modules/voice-booking/voice-callback.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import {
  validateCallbackDueEvidence,
  type CallbackDueEvidence,
} from "../voice-telephony-evidence/callback-due-evidence";
import {
  loadCases86,
  selectTelephonyCases,
  type EvidenceRecord,
} from "../voice-telephony-evidence/reconcile";

const taskId = "a0000000-0000-4000-8000-000000000001";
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

function syntheticRecord(receipt: {
  taskId: string | null;
  status: string;
}): EvidenceRecord {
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
      tool_calls_observed: [],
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

async function bridge(confirmed: string | null, stored: Date | null) {
  vi.useFakeTimers({ now: new Date(checkedAt), toFake: ["Date"] });
  const row = {
    task_id: taskId,
    voice_session_id: "d0000000-0000-4000-8000-000000000004",
    resource_scope_id: scope,
    create_action_key: "synthetic:create_callback:c11",
    create_command_id: "e0000000-0000-4000-8000-000000000005",
    create_payload_hash: "c".repeat(64),
    created_at: new Date(created),
    updated_at: new Date(created),
    status: "pending" as const,
    version: 1,
    priority: null,
    scheduled_at: null,
    due_at: stored,
  };
  const peer = {
    ...row,
    task_id: peerId,
    voice_session_id: "f0000000-0000-4000-8000-000000000006",
    create_action_key: "synthetic:create_callback:peer",
    due_at: stored === null ? new Date("2026-12-20T02:00:00Z") : null,
  };
  const rows = stored === null ? [peer, row] : [row, peer];
  // Stub only query results. Receipt, detail, queue and SLA use production code.
  const database = {
    isEnabled: () => true,
    async query(sql: string, params: unknown[]) {
      if (sql.startsWith("SELECT * FROM voice.callback_task"))
        return { rows: rows.filter((r) => r.create_action_key === params[0]) };
      if (sql.startsWith("SELECT t.task_id"))
        return { rows: rows.filter((r) => r.resource_scope_id === params[0]) };
      if (sql.startsWith("SELECT t.*"))
        return { rows: rows.filter((r) => r.task_id === params[0]) };
      if (sql.startsWith("SELECT s.call_id"))
        return {
          rows: [
            {
              call_id: "synthetic",
              brand_id: "synthetic",
              bound_order_id: null,
            },
          ],
        };
      if (
        sql.includes("FROM voice.callback_attempt") ||
        sql.includes("FROM ops.idempotency_records")
      )
        return { rows: [] };
      throw new Error("Unexpected query: " + sql);
    },
  } as unknown as DatabaseService;
  const service = new VoiceCallbackService(undefined, database);
  const api = new VoiceCallbackController(
    service,
    new VoiceSessionRepository(database),
  );
  const { receipt, task: saved } = (await api.receipt(row.create_action_key))
    .data;
  if (!receipt?.taskId || !saved) throw new Error("Missing callback receipt");
  const { task } = (await api.get(receipt.taskId)).data;
  const { items } = (await api.list(scope)).data;
  expect(saved).toEqual(task);
  expect(items.find((item) => item.taskId === task.taskId)).toEqual(task);
  service["tasks"].set(task.taskId, task);
  const sla = {
    ...binding,
    taskId: task.taskId,
    dueAt: task.dueAt,
    status: task.status,
    checkedAt,
  };
  const evidence: CallbackDueEvidence = {
    persisted: { ...binding, ...row },
    api: { ...binding, ...task },
    voiceCallbacks: {
      ...binding,
      taskId,
      displayedDueAt: confirmed,
      order: [...items].sort(compareVoiceCallbackTasks),
    },
    callcenter: {
      ...binding,
      callbackTaskId: taskId,
      observedAt: checkedAt,
      display: confirmed === null ? null : { kind: "overdueBy", minutes: 30 },
      order: items
        .map((t) => ({ callbackTaskId: t.taskId, dueAt: t.dueAt }))
        .sort((a, b) => compareCallbackDeadlines(a.dueAt, b.dueAt)),
    },
    serviceSla: { ...sla, breached: service.isSlaBreached(task.taskId) },
    callcenterSla: { ...sla, breached: confirmed !== null },
  };
  const record = syntheticRecord(receipt);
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
  const { evidence, record, check } = await bridge(null, null);
  expect(check()).toEqual([]);
  expect(evidence.api.dueAt).toBeNull();
  expect(evidence.serviceSla.breached).toBe(false);
  record.observed_effects!.domain_receipts_verified.push(
    `callback_ref=${peerId}`,
  );
  expect(check()).toContain("CALLBACK_TASK_MISMATCH");
});

it("accepts an equivalent offset and detects an overdue callback", async () => {
  const { evidence, check } = await bridge(
    "2026-12-20T08:30:00+08:00",
    new Date("2026-12-20T00:30:00Z"),
  );
  expect(check()).toEqual([]);
  expect(evidence.serviceSla.breached).toBe(true);
  evidence.api.candidate_sha = "f".repeat(40);
  expect(check()).toContain("CALLBACK_CANDIDATE_MISMATCH");
});

it("rejects a projected epoch even when the synthetic displays say unset", async () => {
  const { check } = await bridge(null, new Date(0));
  expect(check()).toContain("EPOCH_DEADLINE");
});
