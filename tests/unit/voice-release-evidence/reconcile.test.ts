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
    accepted_at: at(1),
    effect: "create_booking",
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
        admitted_after_stop: [],
      } as
        | {
            kind: "stop";
            stopped_at: string;
            operations_connected: boolean;
            admitted_after_stop: string[];
          }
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
          engine_history: [deployment.deployed_sha],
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
    kind: "restore" as const,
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
          negative_assertions_checked: spec.negative_cases.map(
            (_, index) => `negative_${index + 1}=pass`,
          ),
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

describe("record and controlled provenance", () => {
  it("supports a direct deploy and reconciles terminal failures without counting them as successes", () => {
    const sample = observations();
    const sha = deployment.candidate_sha;
    const deploy = sample.evt_a07_deploy;
    deploy.first_call.sha = sha;
    deploy.active_session_versions = [sha];
    deploy.components = components(sha, 6);
    sample.evt_a08_audit.sessions[0]!.engine_history = [sha];
    sample.evt_a07_drain.receipts[0]!.receipt.state = "failed";
    const input = capture(sample, (_ref, actual) => {
      actual.deployed_sha = sha;
    });
    input.pins.deployed_sha = sha;
    expect(check(input)).toEqual([[], []]);
  });
  it("keeps failures, blockers and untouched ledger entries distinct", () => {
    const { pins, store } = capture();
    const initial = ledger.records.filter(
      (r) => r.full_acceptance_owner === "VCS-RELEASE-001",
    );
    expect(
      reconcileReleaseEvidence(ledger.records, pins, store).map(
        (r) => r.source_status,
      ),
    ).toEqual(["not_run", "not_run"]);
    const result = reconcileReleaseEvidence(
      [
        { ...initial[0], status: "failed" },
        {
          ...initial[1],
          status: "blocked",
          blocker: {
            reason: "missing line",
            unblock_condition: "allocate seat",
            missing_environment: ["PBX"],
          },
        },
      ],
      pins,
      store,
    );
    expect(result.map((r) => [r.source_status, r.issues])).toEqual([
      ["failed", ["status.failed"]],
      ["blocked", ["status.blocked"]],
    ]);
  });
  it("keeps both cases visible for missing or conflicting records", () => {
    const { records, pins, store } = capture();
    const result = reconcileReleaseEvidence(
      [records[1], records[1]],
      pins,
      store,
    );
    expect(result.map((r) => r.issues)).toEqual([
      ["missing_record"],
      ["duplicate_record"],
    ]);
  });
  it("enforces the original schema including conditional and nested fields", () => {
    const { records, pins, store } = capture();
    const result = reconcileReleaseEvidence(
      [
        { ...records[0], executed_at: "2026-02-30T00:00:00Z", extra: true },
        {
          ...records[1],
          reviewer: { ...records[1]!.reviewer, verdict: "rejected" },
        },
      ],
      pins,
      store,
    );
    expect(result[0]!.issues).toContain("record/executed_at/format");
    expect(result[0]!.issues).toContain("record/additionalProperties");
    expect(result[1]!.issues).toContain("record/reviewer/verdict/const");
  });
  it.each([
    ["full_acceptance_owner", "VCS-DBQA-001"],
    ["requirement_ids", ["VC-01"]],
    ["required_evidence_levels", ["D1_contract_unit"]],
    ["evidence_class", "contract_unit"],
    ["evidence_levels", ["D1_contract_unit"]],
    ["candidate_sha", "c".repeat(40)],
  ] as const)(
    "checks schema-valid %s against the release case and pins",
    (key, value) => {
      const input = capture();
      Object.assign(input.records[0]!, { [key]: value });
      expect(recordErrors(input.records[0])).toEqual([]);
      const [a07, a08] = check(input);
      expect(a07).toHaveLength(1);
      expect(a08).toEqual([]);
    },
  );
  it.each([
    "candidate_sha",
    "deployed_sha",
    "deployed_product_sha256",
    "config_version",
    "data_version",
    "run_id",
    "scope",
  ] as const)("rejects a rehashed audit spliced from another %s", (key) => {
    const input = capture(observations(), (ref, actual) => {
      if (ref !== "evt_a08_audit") return;
      if (key === "scope") actual.scope.provider_profile_version = "different";
      else
        actual[key] = key.endsWith("sha")
          ? "c".repeat(40)
          : key.endsWith("sha256")
            ? hash("other product")
            : "4567";
    });
    expect(check(input)).toEqual([[], ["evt_a08_audit.source." + key]]);
  });
  it("requires byte equality in the pinned deployment workflow even for a plausible SHA", () => {
    const input = capture(observations(), (ref, actual) => {
      if (ref === "workflow")
        actual.deployed_product_sha256 = hash("other product");
    });
    for (const issues of check(input))
      expect(issues).toContain("workflow.source.deployed_product_sha256");
  });
  it("rejects an unpinned workflow and incomplete scope", () => {
    const input = capture();
    input.pins.workflow_sha256 = hash("unrelated");
    input.records[0]!.scope.provider_profile_version = " ";
    const [a07, a08] = check(input);
    expect(a07).toContain("scope.provider_profile_version");
    expect(a08).toContain("hosted_workflow_run");
  });
  it("rejects an unrelated controlled capture even when its own hash is correct", () => {
    const input = capture();
    const foreign = input.records[1]!.artifacts[0]!;
    input.records[0]!.artifacts.push(foreign);
    expect(check(input)).toEqual([["artifacts.unbound." + foreign.sha256], []]);
  });
  it("does not accept receipts omitted by the record or unresolved discrepancies", () => {
    const input = capture();
    input.records[0]!.observed_effects.domain_receipts_verified.pop();
    input.records[1]!.observed_effects.discrepancies.push("unresolved");
    expect(check(input)).toEqual([
      ["evt_a07_drain.receipt_ids"],
      ["observed_effects.discrepancies"],
    ]);
  });
  it.each(["missing", "changed", "uri", "tier", "redaction"] as const)(
    "rejects %s evidence even with a valid record",
    (fault) => {
      const input = capture();
      const item = input.records[0]!.artifacts[0]!;
      switch (fault) {
        case "missing":
          input.store.delete(item.immutable_ref);
          break;
        case "changed":
          input.store.set(item.immutable_ref, Buffer.from("{}"));
          break;
        case "uri":
          item.immutable_ref = "https://example.invalid/latest";
          break;
        case "tier":
          item.storage_tier = "repo_redacted_summary";
          break;
        case "redaction":
          item.pii_redacted = false;
      }
      expect(recordErrors(input.records[0])).toEqual([]);
      expect(check(input)[0]).toContain("evt_a07_drain.artifact");
    },
  );
});

type Sample = ReturnType<typeof observations>;
function rejects(
  index: number,
  examples: [string, (sample: Sample) => void][],
) {
  it.each(examples)("detects %s (sample %#)", (issue, mutate) => {
    const sample = observations();
    mutate(sample);
    const result = check(capture(sample));
    expect(result[index]).toContainEqual(expect.stringContaining(issue));
    expect(result[1 - index]).toEqual([]);
  });
}

describe("evt_a07_drain → evt_a07_deploy", () => {
  rejects(0, [
    [
      "stopped_at",
      (s) => Reflect.deleteProperty(s.evt_a07_drain, "stopped_at"),
    ],
    [
      "admitted_during_pause",
      (s) =>
        Object.assign(s.evt_a07_drain, {
          admitted_during_pause: [hash("intruder")],
        }),
    ],
    ["active.invalid_list", (s) => (s.evt_a07_drain.active = [])],
    ["sessions.missing", (s) => s.evt_a07_drain.sessions.pop()],
    ["sessions.at", (s) => (s.evt_a07_drain.sessions[0]!.at = at(0))],
    ["outcome", (s) => (s.evt_a07_drain.sessions[1]!.outcome = "queued")],
    ["accepted.invalid_list", (s) => (s.evt_a07_drain.accepted = [])],
    ["unreconciled", (s) => s.evt_a07_drain.receipts.pop()],
    [
      "unreconciled",
      (s) => (s.evt_a07_drain.receipts[0]!.receipt.updatedAt = at(0)),
    ],
    ["unreconciled", (s) => (s.evt_a07_drain.accepted[0]!.accepted_at = at(3))],
    [
      "unreconciled",
      (s) => (s.evt_a07_drain.receipts[0]!.receipt.effect = "change_booking"),
    ],
    [
      "unreconciled",
      (s) => (s.evt_a07_drain.receipts[0]!.receipt.taskRef = hash("another")),
    ],
    [
      "unreconciled",
      (s) => (s.evt_a07_drain.receipts[0]!.receipt.updatedAt = at(6)),
    ],
    [
      "receipt.state",
      (s) => (s.evt_a07_drain.receipts[0]!.receipt.state = "pending"),
    ],
    ["reconciled_at", (s) => (s.evt_a07_drain.reconciled_at = at(2))],
    ["components.api", (s) => (s.evt_a07_deploy.components.api.at = at(4))],
    [
      "components.ui",
      (s) => Reflect.deleteProperty(s.evt_a07_deploy.components, "ui"),
    ],
    [
      "components.worker",
      (s) =>
        (s.evt_a07_deploy.components.worker.sha = deployment.candidate_sha),
    ],
    [
      "components.contracts",
      (s) => (s.evt_a07_deploy.components.contracts.schema = "old"),
    ],
    ["routes", (s) => s.evt_a07_deploy.routes.push("legacy")],
    [
      "active_session_versions",
      (s) => s.evt_a07_deploy.active_session_versions.push("f".repeat(40)),
    ],
    ["resumed_at", (s) => (s.evt_a07_deploy.audited_at = at(8))],
    [
      "first_call",
      (s) =>
        (s.evt_a07_deploy.first_call.session_id = s.evt_a07_drain.active[0]!),
    ],
    ["first_call", (s) => (s.evt_a07_deploy.first_call.connected = false)],
  ]);
});

describe("evt_a08_drill → evt_a08_audit", () => {
  it("accepts a verified complete recovery with reordered rows", () => {
    const sample = observations();
    sample.evt_a08_drill.strategy = restore();
    sample.evt_a08_audit.admissions_stopped = false;
    sample.evt_a08_audit.orders.reverse();
    sample.evt_a08_audit.receipts.reverse();
    expect(check(capture(sample))).toEqual([[], []]);
  });
  rejects(1, [
    ["strategy", (s) => Reflect.deleteProperty(s.evt_a08_drill, "strategy")],
    ["drill.stop", (s) => (s.evt_a08_audit.admissions_stopped = false)],
    [
      "admitted_after_stop",
      (s) =>
        Object.assign(s.evt_a08_drill.strategy, {
          admitted_after_stop: [hash("intruder")],
        }),
    ],
    ["audit.at", (s) => (s.evt_a08_audit.at = at(9))],
    [
      "readable_data_version",
      (s) =>
        (s.evt_a08_drill.strategy = {
          ...restore(),
          readable_data_version: "old",
        }),
    ],
    [
      "components.api",
      (s) => {
        const plan = restore();
        plan.components.api.sha = deployment.deployed_sha;
        s.evt_a08_drill.strategy = plan;
      },
    ],
    [
      "components.worker",
      (s) => (s.evt_a08_drill.strategy = { ...restore(), verified_at: at(13) }),
    ],
    ["orders.invalid_list", (s) => (s.evt_a08_drill.orders = [])],
    [
      "multiple_orders_per_call",
      (s) => (s.evt_a08_drill.orders[1]!.session_id = hash("other")),
    ],
    ["orders.missing", (s) => s.evt_a08_audit.orders.pop()],
    [
      "orders.changed",
      (s) => (s.evt_a08_audit.orders[1]!.session_id = hash("other")),
    ],
    ["receipts.invalid_list", (s) => (s.evt_a08_drill.receipts = [])],
    ["missing_receipt", (s) => s.evt_a08_drill.receipts.pop()],
    ["receipts.missing", (s) => (s.evt_a08_audit.receipts = [])],
    [
      "receipts.duplicate",
      (s) => (s.evt_a08_audit.receipts[1] = s.evt_a08_audit.receipts[0]!),
    ],
    [
      "receipts.changed",
      (s) => (s.evt_a08_audit.receipts[1]!.content_sha256 = hash("rewritten")),
    ],
    [
      "receipts.changed",
      (s) => (s.evt_a08_audit.receipts[1]!.operation_ref = hash("other")),
    ],
    ["unique_call_index", (s) => (s.evt_a08_audit.unique_call_index = true)],
    [
      "destructive_migration",
      (s) => (s.evt_a08_audit.destructive_migration = true),
    ],
    ["legacy_classifier", (s) => (s.evt_a08_audit.legacy_classifier = true)],
    ["routes", (s) => (s.evt_a08_audit.routes = ["legacy"])],
    ["engine", (s) => (s.evt_a08_audit.sessions[0]!.engine = "old")],
    [
      "engine_history",
      (s) => s.evt_a08_audit.sessions[0]!.engine_history.push("c".repeat(40)),
    ],
    [
      "sessions.missing",
      (s) => (s.evt_a08_audit.sessions[0]!.session_id = hash("other")),
    ],
    [
      "open_media",
      (s) => Object.assign(s.evt_a08_audit, { open_media: [hash("leak")] }),
    ],
    [
      "pending_transactions",
      (s) =>
        Object.assign(s.evt_a08_audit, {
          pending_transactions: [hash("pending")],
        }),
    ],
  ]);
});

describe("observed_effects.negative_assertions_checked", () => {
  const cases = [
    [0, "VA-A07"],
    [1, "VA-A08"],
  ] as const;

  it("accepts formal negative_N=pass entries regardless of order with no pass credit", () => {
    const input = capture();
    for (const [index] of cases) {
      input.records[index]!.observed_effects.negative_assertions_checked = [
        "negative_2=pass",
        "negative_1=pass",
      ];
    }
    const results = reconcileReleaseEvidence(
      input.records,
      input.pins,
      input.store,
    );
    expect(results.map((r) => r.issues)).toEqual([[], []]);
    expect(results.every((r) => r.full_acceptance_pass_credit === false)).toBe(
      true,
    );
  });

  const counterexamples: [
    string,
    (caseId: (typeof cases)[number][1]) => string[],
  ][] = [
    ["arbitrary prose", () => ["arbitrary negative assertion note"]],
    [
      "legacy cases-86 negative_cases prose",
      (caseId) =>
        catalog.cases.find((c) => c.case_id === caseId)!.negative_cases.slice(),
    ],
    ["missing negative_2", () => ["negative_1=pass"]],
    ["missing negative_1", () => ["negative_2=pass"]],
    [
      "duplicate key replacing missing key",
      () => ["negative_1=pass", "negative_1=pass"],
    ],
    [
      "duplicate pass",
      () => ["negative_1=pass", "negative_1=pass", "negative_2=pass"],
    ],
    [
      "duplicate fail before pass",
      () => ["negative_1=fail", "negative_1=pass", "negative_2=pass"],
    ],
    [
      "duplicate pass before fail",
      () => ["negative_1=pass", "negative_2=pass", "negative_1=fail"],
    ],
    [
      "out-of-range key negative_3",
      () => ["negative_1=pass", "negative_2=pass", "negative_3=pass"],
    ],
    ["unknown key negative_99", () => ["negative_99=pass", "negative_2=pass"]],
    [
      "zero-indexed key negative_0",
      () => ["negative_0=pass", "negative_1=pass"],
    ],
    [
      "case-prefixed key",
      (caseId) => [`${caseId}_negative_1=pass`, "negative_2=pass"],
    ],
    ["negative_1=fail", () => ["negative_1=fail", "negative_2=pass"]],
    ["negative_2=fail", () => ["negative_1=pass", "negative_2=fail"]],
    ["negative_1=not_run", () => ["negative_1=not_run", "negative_2=pass"]],
    ["key with trailing space", () => ["negative_1 =pass", "negative_2=pass"]],
    ["empty value", () => ["negative_1=", "negative_2=pass"]],
    ["empty key", () => ["=pass", "negative_2=pass"]],
    ["blank entry", () => ["   ", "negative_2=pass"]],
    ["uppercase value PASS", () => ["negative_1=PASS", "negative_2=pass"]],
    ["value failed", () => ["negative_1=failed", "negative_2=pass"]],
    ["value true", () => ["negative_1=true", "negative_2=pass"]],
  ];

  describe.each(cases)("case %s (%s)", (index, caseId) => {
    it.each(counterexamples)("rejects %s", (_label, build) => {
      const input = capture();
      input.records[index]!.observed_effects.negative_assertions_checked =
        build(caseId);
      expect(recordErrors(input.records[index])).toEqual([]);
      const results = reconcileReleaseEvidence(
        input.records,
        input.pins,
        input.store,
      );
      expect(results[index]!.issues).toEqual([
        "observed_effects.negative_assertions_checked",
      ]);
      expect(results[1 - index]!.issues).toEqual([]);
      expect(
        results.every((r) => r.full_acceptance_pass_credit === false),
      ).toBe(true);
    });

    it("rejects empty negative_assertions_checked array via schema", () => {
      const input = capture();
      input.records[index]!.observed_effects.negative_assertions_checked = [];
      const results = reconcileReleaseEvidence(
        input.records,
        input.pins,
        input.store,
      );
      expect(results[index]!.issues).toEqual([
        "record/observed_effects/negative_assertions_checked/minItems",
      ]);
      expect(results[1 - index]!.issues).toEqual([]);
      expect(
        results.every((r) => r.full_acceptance_pass_credit === false),
      ).toBe(true);
    });
  });

  it("keeps observed_effects and reviewer timing issues distinct", () => {
    const input = capture();
    input.records[0]!.observed_effects.dialogue_summary = " ";
    input.records[1]!.observed_effects.media_and_handoff_verified = " ";
    expect(check(input)).toEqual([["observed_effects"], ["observed_effects"]]);

    const timed = capture();
    timed.records[0]!.reviewer.reviewed_at = at(15);
    expect(check(timed)).toEqual([["reviewer"], []]);
  });
});
