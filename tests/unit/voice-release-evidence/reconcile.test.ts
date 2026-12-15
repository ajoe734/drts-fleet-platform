import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import ledger from "../../fixtures/voice-customer-service/initial-evidence-ledger.json";
import catalog from "../../fixtures/voice-customer-service/cases-86.json";
import { reconcileReleaseEvidence, recordErrors } from "./reconcile";

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const at = (second: number) =>
  new Date(Date.UTC(2026, 11, 10, 1, 0, second)).toISOString();
const route = "POST /callcenter/voice/sessions/:sessionId/tool-executions";
const scope = {
  product_ref: "synthetic-pilot",
  line_ref: "line-test",
  provider_profile_version: "profile-3",
  prompt_version: "prompt-1",
  tool_schema_version: catalog.tool_contract_version,
  language_stratum: "not_applicable",
};
const deployment = {
  candidate_sha: "a".repeat(40),
  deployed_sha: "b".repeat(40),
  run_id: "12345",
  config_version: "cfg-1",
  data_version: "data-1",
  scope,
};
const source = {
  ...deployment,
  deployed_product_sha256: hash("frozen product"),
};
const components = (sha: string, second: number) => {
  const part = () => ({
    sha,
    schema: scope.tool_schema_version,
    at: at(second),
  });
  return { api: part(), contracts: part(), worker: part(), ui: part() };
};

function observations() {
  const active = [hash("call-A"), hash("call-B")];
  const accepted = active.map((session_id, i) => ({
    session_id,
    operation_ref: hash("op" + i),
    action_key: hash("key" + i),
    task_ref: hash("task" + i),
  }));
  const orders = [1, 2].map((i) => ({
    session_id: hash("new-call"),
    order_id: hash("order" + i),
    operation_ref: hash("create" + i),
  }));
  const receipts = orders.map(({ session_id, operation_ref }, i) => ({
    session_id,
    operation_ref,
    receipt_id: hash("receipt" + i),
    content_sha256: hash("bytes" + i),
  }));
  const audit = () => ({
    routes: [route],
    schemas: [scope.tool_schema_version],
    legacy_classifier: false,
  });
  return {
    evt_a07_drain: {
      stopped_at: at(1),
      active,
      admitted_during_pause: [],
      sessions: active.map((session_id, i) => ({
        session_id,
        at: at(2 + i),
        outcome: i ? "operations_connected" : "ended",
      })),
      accepted,
      receipts: accepted.map((op, i) => ({
        session_id: op.session_id,
        receipt_id: hash("prior" + i),
        receipt: {
          operationRef: op.operation_ref,
          taskRef: op.task_ref,
          actionKey: op.action_key,
          effect: "create_booking",
          state: "succeeded",
          receiptVersion: 2,
          resourceType: "order",
          resourceRef: hash("prior-order" + i),
          updatedAt: at(4),
        },
      })),
      drained_at: at(3),
      reconciled_at: at(5),
    },
    evt_a07_deploy: {
      components: components(deployment.deployed_sha, 6),
      audited_at: at(7),
      ...audit(),
      active_session_versions: [deployment.deployed_sha],
      resumed_at: at(8),
      first_call: {
        at: at(9),
        session_id: hash("fresh"),
        sha: deployment.deployed_sha,
        connected: true,
      },
    },
    evt_a08_drill: {
      at: at(10),
      in_flight: [hash("new-call")],
      orders,
      receipts,
      strategy: {
        kind: "stop",
        stopped_at: at(11),
        operations_connected: true,
      } as
        | { kind: string; stopped_at: string; operations_connected: boolean }
        | ReturnType<typeof restore>,
    },
    evt_a08_audit: {
      at: at(15),
      ...audit(),
      orders: structuredClone(orders),
      receipts: structuredClone(receipts),
      unique_call_index: false,
      destructive_migration: false,
      sessions: [
        {
          session_id: hash("new-call"),
          outcome: "operations_connected",
          engine: "none",
        },
      ],
      open_media: [],
      pending_transactions: [],
      admissions_stopped: true,
    },
  };
}

function restore() {
  const sha = "c".repeat(40);
  return {
    kind: "restore",
    verified_sha: sha,
    verified_at: at(11),
    readable_data_version: deployment.data_version,
    components: components(sha, 12),
  };
}

// Simulate only the controlled store and redacted captures in memory. Re-hash
// changed observations so negative tests exercise semantics past the digest gate.
function capture(
  observed = observations(),
  changeSource?: (ref: string, actual: typeof source) => void,
) {
  const store = new Map<string, Uint8Array>();
  function put(kind: string, json: unknown) {
    const data = JSON.stringify(json);
    const sha256 = hash(data);
    const immutable_ref = "voice-evidence://controlled/sha256/" + sha256;
    store.set(immutable_ref, Buffer.from(data));
    return {
      kind,
      immutable_ref,
      sha256,
      storage_tier: "controlled_external_evidence_store",
      pii_redacted: true,
    };
  }
  const events: Record<string, string> = {};
  const records = ledger.records
    .filter((r) => r.full_acceptance_owner === "VCS-RELEASE-001")
    .map((template) => {
      const { case_id } = template;
      const spec = catalog.cases.find((c) => c.case_id === case_id)!;
      const artifacts = spec.reproducible_inputs.turns_or_steps.map((step) => {
        const event_ref = ("event_ref" in step &&
          step.event_ref) as keyof typeof observed;
        const actual = structuredClone(source);
        changeSource?.(event_ref, actual);
        const artifact = put("static_audit_report", {
          case_id,
          event_ref,
          source: actual,
          observed: observed[event_ref],
        });
        events[event_ref] = artifact.sha256;
        return artifact;
      });
      const receipts =
        case_id === "VA-A07"
          ? observed.evt_a07_drain.receipts
          : observed.evt_a08_drill.receipts;
      return {
        ...structuredClone(template),
        candidate_sha: deployment.candidate_sha,
        scope: { ...scope },
        status: "passed",
        executed_at: at(16),
        evidence_levels: [...template.required_evidence_levels],
        evidence_class: "pilot_cutover",
        artifacts,
        observed_effects: {
          dialogue_summary: "synthetic drill",
          tool_calls_observed: [],
          domain_receipts_verified: receipts.map((r) => r.receipt_id),
          media_and_handoff_verified: "synthetic closure",
          negative_assertions_checked: spec.negative_cases,
          discrepancies: [] as string[],
        },
        reviewer: {
          reviewer_id: "synthetic-reviewer",
          review_role: "independent_agent_reviewer",
          verdict: "approved",
          reviewed_at: at(17),
        },
      };
    });
  const actual = structuredClone(source);
  changeSource?.("workflow", actual);
  const run = put("hosted_workflow_run", { source: actual, events });
  for (const record of records) record.artifacts.push(run);
  const pins = {
    ...deployment,
    product_sha256: source.deployed_product_sha256,
    workflow_sha256: run.sha256,
  };
  return { records, pins, store };
}

function check({ records, pins, store } = capture()) {
  return reconcileReleaseEvidence(records, pins, store).map((r) => r.issues);
}

describe("D1 synthetic reconciliation for VCS-RELEASE-001", () => {
  it("checks both catalog cases without writing records or awarding acceptance", () => {
    const { records, pins, store } = capture();
    const before = structuredClone(records);
    const results = reconcileReleaseEvidence(records, pins, store);
    expect(results.map((r) => r.case_id)).toEqual(["VA-A07", "VA-A08"]);
    expect(results.map((r) => r.issues)).toEqual([[], []]);
    expect(results.every((r) => r.full_acceptance_pass_credit === false)).toBe(
      true,
    );
    expect(records).toEqual(before);
    expect(ledger.records.every((r) => r.status === "not_run")).toBe(true);
  });
  it("rejects resumption before drain despite schema-valid records", () => {
    const sample = observations();
    sample.evt_a07_deploy.resumed_at = at(2);
    const input = capture(sample);
    expect(input.records.map(recordErrors)).toEqual([[], []]);
    expect(check(input)[0]).toContain("evt_a07_deploy.resumed_at");
  });
  it("identifies a same-count receipt substitution despite schema-valid records", () => {
    const sample = observations();
    const lost = sample.evt_a08_audit.receipts[1]!.receipt_id;
    sample.evt_a08_audit.receipts[1]!.receipt_id = hash("replacement");
    const input = capture(sample);
    expect(input.records.map(recordErrors)).toEqual([[], []]);
    expect(check(input)[1]).toContain("evt_a08_audit.receipts.missing." + lost);
  });
});
