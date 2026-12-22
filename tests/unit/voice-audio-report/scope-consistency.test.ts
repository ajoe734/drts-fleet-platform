import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import catalog from "../../fixtures/voice-customer-service/cases-86.json";
import initial from "../../fixtures/voice-customer-service/initial-evidence-ledger.json";
import {
  runCoverage,
  type ReleaseReport,
} from "../voice-release-evidence/run-coverage";
import { runRefreezeReview } from "./refreeze-review";
import { compareD2Scopes, type AudioCase } from "./scope-consistency";

const d2 = "D2_formal_composition_live_provider";
const caseId = "VA-R01";
const candidateSha = "a".repeat(40);
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

// Projection-level edge cases that the formal readers normally reject
// before grouping. The two-directory regressions are in refreeze-review.test.
function projections() {
  const profile = "private-profile";
  const release: ReleaseReport = JSON.parse(runCoverage(["--initial"]).stdout);
  const item = release.cases
    .find((row) => row.case_id === caseId)!
    .items.find((i) => i.level === d2)!;
  const scope = {
    candidateSha,
    scopeSha256: digest("scope"),
    latestFormalStatus: "not_run" as const,
    fullyAccepted: false,
    attempts: (["failed", "blocked", "not_run"] as const).map(
      (formalStatus, i) => ({
        formalStatus,
        attemptedAt: `2026-12-14T0${i}:00:00.000Z`,
        runIdHash: digest("run" + i),
        gaps: [],
      }),
    ),
  };
  const audio: AudioCase = {
    caseId,
    requiresD2Report: true,
    formalStatus: "not_run",
    byScope: [{ ...scope, profile }],
  };
  item.audioScopes.push({
    ...structuredClone(scope),
    profileSha256: digest(profile),
    gaps: [],
  });
  const compare = () =>
    compareD2Scopes([audio], release, false, false).cases[0]!;
  return { compare, scopes: item.audioScopes, scope: item.audioScopes[0]! };
}

it("checks the entire ordered sequence as well as the latest decision", () => {
  const { compare, scope } = projections();
  const [first, second] = scope.attempts;
  first!.formalStatus = "blocked";
  second!.formalStatus = "failed";
  expect(compare().groups[0]).toMatchObject({
    status: "mismatch",
    gaps: ["formal_history_mismatch"],
    audio: { formalStatuses: ["failed", "blocked", "not_run"] },
    release: { formalStatuses: ["blocked", "failed", "not_run"] },
  });
  scope.latestFormalStatus = "blocked";
  expect(compare().groups[0]!.gaps).toContain("latest_formal_status_mismatch");
});

it.each(["candidateSha", "scopeSha256", "profileSha256"] as const)(
  "does not join a group across %s",
  (key) => {
    const { compare, scope } = projections();
    scope[key] = key === "candidateSha" ? "b".repeat(40) : digest("different");
    const row = compare();
    expect(row.status).toBe("unknown");
    expect(row.semanticStatus).toBe("unknown");
    expect(row.groups.map((g) => g.gaps)).toEqual([
      ["missing_release_scope"],
      ["missing_audio_scope"],
    ]);
    expect(JSON.stringify(row)).not.toContain("private-profile");
  },
);

it.each(["missing", "duplicate"] as const)(
  "keeps equal status histories unknown for %s run identity",
  (kind) => {
    const { compare, scope } = projections();
    scope.attempts[1]!.runIdHash =
      kind === "missing" ? null : scope.attempts[0]!.runIdHash;
    expect(compare()).toMatchObject({
      status: "unknown",
      semanticStatus: "unknown",
      groups: [
        { runBinding: "unknown", gaps: ["missing_or_duplicate_run_id"] },
      ],
    });
  },
);

it("retains duplicate scopes without selecting a winner", () => {
  const { compare, scope, scopes } = projections();
  scopes.push({ ...scope, latestFormalStatus: "failed" });
  const row = compare();
  expect(row.status).toBe("unknown");
  expect(row.groups[0]).toMatchObject({
    semantic: { status: "unknown" },
    gaps: ["duplicate_release_scope"],
    release: null,
    duplicateRelease: [
      { latestFormalStatus: "not_run" },
      { latestFormalStatus: "failed" },
    ],
  });
});

it("detects changed attempt times even for the same run hashes", () => {
  const { compare, scope } = projections();
  scope.attempts[0]!.attemptedAt = "2026-12-14T00:30:00.000Z";
  expect(compare().groups[0]).toMatchObject({
    status: "mismatch",
    semantic: { status: "unknown" },
    gaps: ["attempt_time_mismatch"],
  });
});

// Exercise the independent formal composition path using a real, readable
// receipt and ledger attachment. Only R01's D2 item should be verified.
it("preserves a verified non-SIP D2 decision with no audio history", async () => {
  const root = mkdtempSync(join(tmpdir(), "voice-independent-"));
  try {
    const marker = "private-receipt";
    const frozen = {
      merge_sha: candidateSha,
      pr_candidate_sha: "b".repeat(40),
      manifest_ref: "urn:test:freeze",
      product_sha256: digest("product"),
      config_version: "cfg1",
      data_version: "db1",
      product_ref: "test-product",
      provider_profile_version: "profile1",
      prompt_version: "prompt1",
    };
    const artifact = {
      kind: "tool_execution_trace",
      immutable_ref: "urn:test:" + marker,
      sha256: digest(marker),
    };
    const receipt = {
      ...frozen,
      case_id: caseId,
      level: d2,
      evidence_class: "live_provider",
      candidate_sha: candidateSha,
      checkout_sha: candidateSha,
      run_id: "123",
      status: "passed",
      execution: "measured",
      samples: 1,
      provider_path: "formal_composition",
      environment: "isolated_hosted",
      artifact,
    };
    const ledger = {
      ...structuredClone(initial),
      frozen_candidate_f_sha: candidateSha,
      frozen_candidate_f_manifest_ref: frozen.manifest_ref,
    };
    const row = ledger.records.find((r) => r.case_id === caseId)!;
    Object.assign(row, {
      candidate_sha: candidateSha,
      status: "passed",
      executed_at: "2026-12-12T00:01:00Z",
      scope: {
        product_ref: frozen.product_ref,
        line_ref: null,
        prompt_version: frozen.prompt_version,
        provider_profile_version: frozen.provider_profile_version,
        tool_schema_version: catalog.tool_contract_version,
        language_stratum: catalog.cases.find((c) => c.case_id === caseId)!
          .stratification.language_stratum,
      },
      evidence_class: receipt.evidence_class,
      evidence_levels: row.required_evidence_levels,
      artifacts: [
        {
          ...artifact,
          pii_redacted: true,
          storage_tier: "controlled_external_evidence_store",
        },
      ],
      observed_effects: {
        dialogue_summary: marker,
        tool_calls_observed: ["trace"],
        domain_receipts_verified: ["snapshot"],
        media_and_handoff_verified: "media",
        negative_assertions_checked: ["negative"],
        discrepancies: [],
      },
      reviewer: {
        reviewer_id: marker,
        review_role: "independent_agent_reviewer",
        verdict: "approved",
        reviewed_at: "2026-12-12T00:02:00Z",
      },
      full_service_still_unverified: false,
    });
    writeFileSync(join(root, marker), marker);
    writeFileSync(
      join(root, "index.json"),
      JSON.stringify({
        version: 1,
        ledger,
        frozen,
        receipts: [receipt],
        artifacts: [
          {
            immutable_ref: artifact.immutable_ref,
            sha256: artifact.sha256,
            file: marker,
          },
        ],
      }),
    );
    const audio = mkdtempSync(join(root, "audio-"));
    writeFileSync(
      join(audio, "index.json"),
      JSON.stringify({ version: 1, audioAttempts: [], artifacts: [] }),
    );
    const result = await runRefreezeReview([audio, root]);
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain(marker);
    const report = JSON.parse(result.stdout);
    const item = report.refreezeReview.scopeConsistency.cases.find(
      (c: AudioCase) => c.caseId === caseId,
    );
    expect(item).toMatchObject({
      status: "unknown",
      semanticStatus: "unknown",
      audioStatus: "not_run",
      groups: [],
      releaseD2: {
        status: "verified",
        providerPath: "formal_composition",
        verified: true,
        unexecuted: false,
        audioStatus: null,
      },
    });
    expect(report.liveAuthorized).toBe(false);
    expect(report.refreezeReview.full_acceptance_pass_credit).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
