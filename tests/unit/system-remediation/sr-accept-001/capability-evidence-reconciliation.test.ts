import { describe, expect, it } from "vitest";
import {
  loadSources,
  reconcileEvidence,
  type Inputs,
  type Receipt,
  type Sources,
} from "./capability-evidence-reconciliation";

// SR-ACCEPT-001-DEV-3 -> parent SR-ACCEPT-001.md preflight/44-issue mapping.
// Base f4d59f777d8d3c2575a6d2035fa016e0d98ca691; #3890 is the archived
// prerequisite index, #3936 an isolated fare regression: neither is live acceptance.
// Sources: coverage.json, source/{capabilities,findings,new-gaps}.json;
// sr-scope-001 checks scope; sr-readiness-001/collect.py produces historical
// readiness.json (never promoted here to an actual runtime receipt).
// Synthetic redacted receipt fixtures exercise the production reconciler; they are
// NOT claims about the actual parent task, deployed version, or provider resources.
// Codex2 review of PR #3953 d17ebe0edd57550cd11604e6db4b0f94c32a3d1f:
// timeout 25s node -e memory probe, 69 tasks / 240 receipts / 178 positive rows;
// 10 F1–F5 negative assertions FAIL (exit 1) on that old candidate. Each F test
// below exercises reconcileEvidence directly and documents the old failure.
// These synthetic redacted manifests/receipts are NOT live acceptance or proof of
// merge ancestry; parent SR-ACCEPT-001 retains those checks and external authority.
// New candidate (this file): timeout 55s node -e Vitest 4.1.4 startVitest
// (config:false, node, alias only vitest module) -> 12/12 for this file,
// scope/readiness combined 34/34 exit 0; TS 5.9.3 compiler API strict --noEmit
// two files -> zero diagnostics exit 0; Prettier --check, git diff --check
// exit 0. pnpm exec vitest failed exit 1 (broken shared node_modules link).
// No root typecheck or live hosted workflow was claimed. No VM services.
const version = "a".repeat(40);
const taskVersion = "b".repeat(40);
const mergedVersion = "c".repeat(40);
const sources = loadSources();
function complete(): Inputs {
  const tasks = [
    ...new Set(
      Object.values(sources.coverage).flatMap((c) => [
        ...c.implementation_tasks,
        ...c.verification_tasks,
      ]),
    ),
  ].map((id) => ({
    id,
    status: "done",
    owner: "owner",
    reviewer: "independent-reviewer",
    mutates_canonical: true,
    candidate_sha: taskVersion,
    reviewed_sha: taskVersion,
    ci_sha: taskVersion,
    ci_status: "success",
    ci_run_url: "https://example.invalid/synthetic-ci",
    merge_sha: mergedVersion,
    merged_candidate_sha: taskVersion,
    merge_evidence_ref: "redacted://synthetic/merge-pr",
    required_acceptance: sources.requiredByTask[id] ?? [],
    acceptance_evidence: Object.fromEntries(
      (sources.requiredByTask[id] ?? []).map((key) => [
        key,
        {
          evidence_ref: key.endsWith("candidate_sha")
            ? version
            : "redacted://synthetic/acceptance",
          task_candidate_sha: taskVersion,
          merge_sha: mergedVersion,
          system_sha: version,
        },
      ]),
    ),
  }));
  const receipts: Receipt[] = [];
  const add = (subject_id: string, task_id: string, excluded = false) => {
    const cap = sources.capabilities.find((c) => c.ID === subject_id);
    receipts.push({
      subject_id,
      task_id,
      system_sha: version,
      task_candidate_sha: taskVersion,
      status: excluded ? "not_applicable" : "passed",
      sample_count: excluded ? 0 : 2,
      evidence_ref: "redacted://synthetic/receipt",
      readback_ref: excluded ? undefined : "redacted://synthetic/resource",
      exclusion_reason: excluded ? cap?.["缺口／下一個驗收條件"] : undefined,
      exclusion_source: excluded ? cap?.["目前證據與限制"] : undefined,
    });
  };
  for (const [id, cov] of Object.entries(sources.coverage)) {
    const excluded =
      sources.capabilities.find((c) => c.ID === id)?.狀態 === "範圍排除";
    for (const task of cov.verification_tasks) add(id, task, excluded);
  }
  for (const id of [...sources.findings, ...sources.newGaps].map(
    (i) => i.編號 ?? i.ID!,
  )) {
    for (const task of new Set(
      Object.values(sources.coverage)
        .filter((c) => c.source_refs.includes(id))
        .flatMap((c) => c.verification_tasks),
    ))
      add(id, task);
  }
  return { system_sha: version, tasks, receipts };
}
function row(input: Inputs, id: string, authority: Sources = sources) {
  return reconcileEvidence(authority, input).rows.find((r) => r.id === id)!;
}

describe("SR-ACCEPT-001-DEV-3 authoritative itemized evidence preflight", () => {
  it("loads all 134 capabilities, 44 issues, and coverage links (not direct dependencies)", () => {
    const result = reconcileEvidence(sources, complete());
    expect(result.invalid).toEqual([]);
    expect(complete().tasks).toHaveLength(69);
    expect(complete().receipts).toHaveLength(240);
    expect(result.rows).toHaveLength(178);
    expect(result.rows.filter((r) => r.kind === "capability")).toHaveLength(
      134,
    );
    expect(result.rows.filter((r) => r.kind === "issue")).toHaveLength(44);
    expect(
      new Set(
        result.rows.flatMap((r) => [
          ...r.implementation_tasks,
          ...r.verification_tasks,
        ]),
      ).size,
    ).toBe(69);
    expect(result.passed).toBe(true); // synthetic only, not an actual acceptance
    expect(row(complete(), "C003").implementation_tasks).toEqual([]);
    expect(row(complete(), "C003").verification_tasks.length).toBeGreaterThan(
      0,
    );
    expect(row(complete(), "C003").source_refs).toEqual([]);
    expect(row(complete(), "R01").source_refs).toContain("C001");
  });
  it("requires matching task candidate, independent review, CI and merge even when archived done", () => {
    const input = complete();
    const task = input.tasks.find(
      (t) => t.id === sources.coverage.C001!.verification_tasks[0],
    )!;
    task.reviewed_sha = version;
    task.ci_status = "skipped";
    task.merge_sha = "";
    expect(row(input, "C001").missing).toEqual(
      expect.arrayContaining([
        `task:${task.id}:candidate_review_mismatch`,
        `task:${task.id}:ci_missing_or_mismatch`,
        `task:${task.id}:merge_missing`,
      ]),
    );
    expect(reconcileEvidence(sources, input).passed).toBe(false);
    task.merge_sha = mergedVersion;
    task.merged_candidate_sha = version;
    expect(row(input, "C001").missing).toContain(
      `task:${task.id}:merge_missing`,
    );
  });
  it("rejects wrong full-system or task version, skipped/failed/empty sample and missing readback", () => {
    for (const patch of [
      { system_sha: taskVersion },
      { task_candidate_sha: version },
      { status: "skipped" as const },
      { status: "failed" as const },
      { sample_count: 0 },
      { readback_ref: "" },
      { evidence_ref: "" },
    ]) {
      const input = complete();
      Object.assign(
        input.receipts.find((r) => r.subject_id === "C003")!,
        patch,
      );
      expect(row(input, "C003").passed).toBe(false);
    }
    const input = complete();
    input.receipts.splice(
      input.receipts.findIndex((r) => r.subject_id === "C003"),
      1,
    );
    expect(row(input, "C003").missing).toContain(
      `receipt:${sources.coverage.C003!.verification_tasks[0]}:missing`,
    );
  });
  it("rejects missing issue-specific reproduction even if every capability passed", () => {
    const input = complete();
    input.receipts.splice(
      input.receipts.findIndex((r) => r.subject_id === "N14"),
      1,
    );
    expect(row(input, "N14").passed).toBe(false);
    expect(row(input, "C134").passed).toBe(true);
  });
  it("rejects duplicate, unknown and dangling references without hiding other rows", () => {
    const input = complete();
    const first = input.receipts[0]!;
    input.receipts.push({ ...first });
    input.receipts.push({ ...first, subject_id: "C999" });
    input.receipts.push({ ...first, task_id: "UNKNOWN" });
    const mutated = structuredClone(sources);
    mutated.coverage.C001!.source_refs.push("N99", "R01");
    mutated.coverage.C002!.verification_tasks.push("UNKNOWN");
    const result = reconcileEvidence(mutated, input);
    expect(result.invalid).toEqual(
      expect.arrayContaining([
        "receipt:duplicate:C001/SR-QA-IDENTITY-001",
        "receipt:unknown_subject:C999/SR-QA-IDENTITY-001",
        "receipt:unknown_task:C001/UNKNOWN",
      ]),
    );
    expect(result.rows.find((r) => r.id === "C001")?.missing).toEqual(
      expect.arrayContaining([
        "source:unknown:N99",
        "C001:source:duplicate:R01",
      ]),
    );
    expect(result.rows.find((r) => r.id === "C002")?.missing).toContain(
      "task:UNKNOWN:missing",
    );
    expect(result.passed).toBe(false);
  });
  it("requires source-backed exclusions, while allowing actual out-of-scope items to be N/A", () => {
    const input = complete();
    expect(row(input, "C126").passed).toBe(true);
    const receipt = input.receipts.find((r) => r.subject_id === "C126")!;
    receipt.exclusion_source = "invented decision";
    expect(row(input, "C126").missing).toContain(
      `receipt:${receipt.task_id}:exclusion_unsubstantiated`,
    );
    receipt.exclusion_source = sources.capabilities.find(
      (c) => c.ID === "C126",
    )!["目前證據與限制"];
    receipt.status = "passed";
    expect(row(input, "C126").passed).toBe(false);
    const altered = structuredClone(sources);
    altered.coverage.C126!.implementation_tasks.push("SR-SCOPE-001");
    expect(row(complete(), "C126", altered).missing).toContain(
      "exclusion:implementation_present",
    );
  });
  it("F1: checks every issue's implementation and verification task (review, CI, merge, acceptance)", () => {
    for (const [id, field, issue, diagnostic] of [
      ["SR-PUBLIC-001", "reviewed_sha", "R01", "candidate_review_mismatch"],
      ["SR-QA-DISPATCH-001", "ci_sha", "N14", "ci_missing_or_mismatch"],
      ["SR-PUBLIC-001", "merge_sha", "R01", "merge_missing"],
      [
        "SR-LIVE-ENTRY-001",
        "acceptance_evidence",
        "R01",
        "acceptance:public_dns_tls_readback:missing",
      ],
    ] as const) {
      const input = complete();
      const task = input.tasks.find((t) => t.id === id)!;
      if (field === "ci_sha") task.ci_sha = version;
      else if (field === "acceptance_evidence")
        delete task.acceptance_evidence!.public_dns_tls_readback;
      else Reflect.deleteProperty(task, field);
      expect(row(input, issue).missing).toContain(`task:${id}:${diagnostic}`);
    }
    const input = complete();
    input.tasks.forEach((t) => Reflect.deleteProperty(t, "reviewed_sha"));
    expect(
      reconcileEvidence(sources, input).rows.filter(
        (r) => r.kind === "issue" && !r.passed,
      ),
    ).toHaveLength(44);
    // Old d17ebe0ed: these issue rows passed despite the task failures.
  });
  it("F2: authoritative acceptance keys survive omissions and bind three distinct versions", () => {
    const input = complete();
    const t = input.tasks.find((x) => x.id === "SR-LIVE-ENTRY-001")!;
    delete t.required_acceptance;
    delete t.acceptance_evidence;
    expect(row(input, "C001").missing).toEqual(
      expect.arrayContaining([
        "task:SR-LIVE-ENTRY-001:requirements_mismatch",
        ...sources.requiredByTask[t.id]!.map(
          (key) => `task:${t.id}:acceptance:${key}:missing`,
        ),
      ]),
    );
    const partial = complete();
    const live = partial.tasks.find((x) => x.id === t.id)!;
    delete live.acceptance_evidence!.public_dns_tls_readback;
    delete live.acceptance_evidence!.legitimate_role_accounts;
    expect(row(partial, "C001").missing).toEqual(
      expect.arrayContaining([
        `task:${t.id}:acceptance:public_dns_tls_readback:missing`,
        `task:${t.id}:acceptance:legitimate_role_accounts:missing`,
      ]),
    );
    const wrong = complete();
    const evidence = wrong.tasks.find(
      (x) => x.id === t.id,
    )!.acceptance_evidence!;
    evidence.live_candidate_sha!.evidence_ref = "d".repeat(40);
    evidence.authorized_environment_change!.system_sha = "d".repeat(40);
    evidence.public_dns_tls_readback!.task_candidate_sha = version;
    evidence.legitimate_role_accounts!.merge_sha = taskVersion;
    expect(row(wrong, "C001").missing).toEqual(
      expect.arrayContaining(
        sources.requiredByTask[t.id]!.map(
          (key) => `task:${t.id}:acceptance:${key}:version_mismatch`,
        ),
      ),
    );
    // Old d17ebe0ed accepted missing list / foreign live SHA and collapsed missing keys.
  });
  it("F3: absent canonical flag never grants noncanonical exemption", () => {
    const input = complete();
    const t = input.tasks.find((x) => x.id === "SR-PUBLIC-001")!;
    Reflect.deleteProperty(t, "mutates_canonical");
    t.candidate_sha = t.reviewed_sha = t.merge_sha = "not_applicable";
    Reflect.deleteProperty(t, "ci_sha");
    expect(row(input, "C001").missing).toEqual(
      expect.arrayContaining([
        `task:${t.id}:candidate_review_mismatch`,
        `task:${t.id}:ci_missing_or_mismatch`,
      ]),
    );
    // Old d17ebe0ed !mutates_canonical incorrectly accepted this bypass.
  });
  it("F4: source declarations reject repeated/unknown issues and malformed coverage without aborting", () => {
    for (const text of ["R01,R01", "R01,R29,N99", "R01,R29,R999"]) {
      const mutated = structuredClone(sources);
      mutated.capabilities[0]!["需求／證據"] = text;
      expect(row(complete(), "C001", mutated).passed).toBe(false);
    }
    const mutated = structuredClone(sources);
    Reflect.deleteProperty(mutated.coverage.C001!, "verification_tasks");
    const result = reconcileEvidence(mutated, complete());
    expect(result.rows.find((r) => r.id === "C001")!.missing).toContain(
      "verification:invalid",
    );
    expect(result.rows.find((r) => r.id === "C002")!.id).toBe("C002");
    // Old d17ebe0ed passed both source edits and threw on missing verification_tasks.
  });
  it("F5: duplicate receipt fails affected row regardless of insertion order", () => {
    for (const before of [true, false]) {
      const input = complete();
      const at = input.receipts.findIndex(
        (r) => r.subject_id === "R01" && r.task_id === "SR-QA-IDENTITY-001",
      );
      const failed: Receipt = { ...input.receipts[at]!, status: "failed" };
      input.receipts.splice(before ? at : at + 1, 0, failed);
      const result = reconcileEvidence(sources, input);
      expect(result.invalid).toContain(
        "receipt:duplicate:R01/SR-QA-IDENTITY-001",
      );
      expect(result.rows.find((r) => r.id === "R01")!.missing).toContain(
        "receipt:SR-QA-IDENTITY-001:duplicate",
      );
      expect(result.rows.find((r) => r.id === "R01")!.passed).toBe(false);
    }
    // Old d17ebe0ed: failed then passed leaves R01 passed.
  });
  it("only accepts explicit noncanonical not_applicable identity; no requirements stay optional", () => {
    const input = complete();
    const t = input.tasks.find(
      (t) => t.id === sources.coverage.C003!.verification_tasks[0],
    )!;
    t.mutates_canonical = false;
    t.candidate_sha = t.reviewed_sha = t.merge_sha = "not_applicable";
    input.receipts
      .filter((r) => r.task_id === t.id)
      .forEach((r) => {
        r.task_candidate_sha = "not_applicable";
      });
    expect(row(input, "C003").passed).toBe(true);
    expect(row(input, "C003").passed).toBe(true); // manifest has no required keys
    Reflect.deleteProperty(t, "required_acceptance");
    expect(row(input, "C003").passed).toBe(true); // truly no keys: absent list is allowed
    t.required_acceptance = ["invented-key"];
    expect(row(input, "C003").missing).toContain(
      `task:${t.id}:requirements_mismatch`,
    );
    t.required_acceptance = [];
    t.merge_sha = mergedVersion;
    expect(row(input, "C003").missing).toContain(
      `task:${t.id}:invalid_not_applicable`,
    );
  });
});
