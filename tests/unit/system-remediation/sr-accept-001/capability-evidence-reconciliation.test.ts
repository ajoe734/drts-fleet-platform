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
// Local verification: scoped Vitest 7/7; scoped tsc, ESLint, Prettier pass.
// Root typecheck with default heap OOM (134); 4GB retry timed out (124/150s).
// Unverified: live roles/resources, Git merge ancestry, full root typecheck, hosted CI.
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
    required_acceptance: ["synthetic-key"],
    acceptance_evidence: { "synthetic-key": "synthetic receipt" },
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
  it("only accepts explicit noncanonical not_applicable task identity with acceptance evidence", () => {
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
    delete t.acceptance_evidence;
    expect(row(input, "C003").missing).toContain(
      `task:${t.id}:acceptance_missing`,
    );
    t.merge_sha = mergedVersion;
    expect(row(input, "C003").missing).toContain(
      `task:${t.id}:invalid_not_applicable`,
    );
  });
});
