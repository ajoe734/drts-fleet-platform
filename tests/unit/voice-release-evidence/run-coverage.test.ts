import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import catalog from "../../fixtures/voice-customer-service/cases-86.json";
import initial from "../../fixtures/voice-customer-service/initial-evidence-ledger.json";
import { runCoverage, releaseCostsForReview } from "./run-coverage";
import type { EvidenceRecord } from "../voice-telephony-evidence/reconcile";
import {
  reconcileReleaseCoverage,
  type LevelReceipt,
  type CoverageInput,
} from "./coverage";

const entry = fileURLToPath(new URL("./run-coverage.ts", import.meta.url));
const marker = "private-content-never-print";
const file = marker + ".bin";
const bytes = Buffer.concat([
  Buffer.from([0xff, 0, 0x80]),
  Buffer.from(marker),
]);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const immutable_ref = "urn:fixture:" + marker;
const mapping = { immutable_ref, sha256, file };
const caseId = "VA-A03";
const spec = catalog.cases.find((row) => row.case_id === caseId)!;
let directory: string | undefined;
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

// Only the controlled files and the source observations are synthetic.
// Exercise the same argument parsing, serialization and failure boundary.
function invoke(source: string, exit: number) {
  const result = runCoverage([source]);
  expect(result.status, result.stderr).toBe(exit);
  expect(result.stdout + result.stderr).not.toContain(marker);
  return result;
}

function snapshot(index: unknown) {
  directory = mkdtempSync(join(tmpdir(), marker));
  writeFileSync(join(directory, "index.json"), JSON.stringify(index));
  return directory;
}

function check(source: string, input?: CoverageInput, issues: string[] = []) {
  const { stdout, stderr } = invoke(source, issues.length ? 2 : 1);
  expect(stderr).toBe("");
  const result = JSON.parse(stdout);
  const { audioCostScopes, ...coverage } = reconcileReleaseCoverage(input);
  expect(audioCostScopes).toEqual([]);
  expect(result).not.toHaveProperty("audioCostScopes");
  expect(result).toMatchObject(coverage);
  expect(result.inputIssues).toEqual(issues);
  expect(result.full_acceptance_pass_credit).toBe(false);
  expect(result.full_service_still_unverified).toBe(true);
  return result;
}

function example() {
  const frozen = {
    pr_candidate_sha: "a".repeat(40),
    merge_sha: "b".repeat(40),
    manifest_ref: "urn:manifest:" + marker,
    product_ref: "product",
    product_sha256: "c".repeat(64),
    config_version: "cfg",
    data_version: "data",
    prompt_version: "prompt",
    provider_profile_version: "profile",
  };
  const deployment = {
    run_id: "234",
    deployed_sha: "d".repeat(40),
    deployed_product_sha256: frozen.product_sha256,
  };
  const candidate_sha = frozen.merge_sha;
  const receipt: LevelReceipt = {
    ...frozen,
    candidate_sha,
    checkout_sha: candidate_sha,
    run_id: "123",
    deployment,
    case_id: caseId,
    level: "D1_contract_unit",
    evidence_class: "contract_unit",
    status: "passed",
    execution: "measured",
    samples: 1,
    environment: "deployed",
    artifact: { immutable_ref, sha256, kind: "static_audit_report" },
  };
  const records = structuredClone(
    initial.records,
  ) as unknown as EvidenceRecord[];
  const row = records.find((r) => r.case_id === caseId)!;
  Object.assign(row, {
    candidate_sha,
    status: "passed",
    executed_at: "2026-12-12T00:01:00Z",
    scope: {
      product_ref: frozen.product_ref,
      line_ref: null,
      prompt_version: frozen.prompt_version,
      provider_profile_version: frozen.provider_profile_version,
      tool_schema_version: catalog.tool_contract_version,
      language_stratum: spec.stratification.language_stratum,
    },
    evidence_class: receipt.evidence_class,
    evidence_levels: [receipt.level],
    artifacts: [
      {
        ...receipt.artifact,
        pii_redacted: true,
        storage_tier: "controlled_external_evidence_store",
      },
    ],
    observed_effects: {
      dialogue_summary: marker,
      tool_calls_observed: ["trace"],
      domain_receipts_verified: ["snapshot"],
      media_and_handoff_verified: null,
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
  } satisfies Partial<EvidenceRecord>);
  const input = {
    ledger: {
      records,
      frozen_candidate_f_sha: candidate_sha,
      frozen_candidate_f_manifest_ref: frozen.manifest_ref,
    },
    frozen,
    receipts: [receipt],
    deployments: [{ ...frozen, candidate_sha, ...deployment }],
  };
  const index = { version: 1, ...input, artifacts: [{ ...mapping }] };
  return {
    index,
    receipt,
    input: { ...input, store: new Map([[immutable_ref, bytes]]) },
  };
}

it("reports every canonical obligation from the untouched initial ledger", () => {
  const result = check("--initial");
  const ids = catalog.cases.flatMap((c) =>
    c.required_evidence_levels.map((level) => c.case_id + "/" + level),
  );
  expect(result.denominator).toMatchObject({ cases: 86, items: 295 });
  expect(result.issues).toContain("freeze");
  expect(result.unexecuted).toEqual(ids);
  expect(result.unresolved).toEqual(ids);
  expect(result.verified).toBe(0);
});

it("keeps submitted costs out of the private projection and public release JSON", () => {
  const index = {
    version: 1,
    ledger: initial,
    frozen: null,
    receipts: [],
    artifacts: [],
  };
  const runCosts = [
    {
      runIdHash: sha256,
      billedUsdMicros: 4321,
      budgetVerified: true,
      trace: marker,
    },
  ];
  const root = snapshot({
    ...index,
    audioAttempts: [{ profile: marker, runCosts }],
  });
  const read = runCoverage([root], { forReview: true });
  expect(read.release?.audioRejected).toHaveLength(1);
  expect(releaseCostsForReview(read.release!)).toEqual([]);
  expect(read.stdout).toEqual(invoke(root, 1).stdout);
  for (const key of [
    marker,
    sha256,
    "runCosts",
    "billedUsdMicros",
    "budgetVerified",
  ])
    expect(JSON.stringify(read)).not.toContain(key);
  writeFileSync(
    join(root, "index.json"),
    JSON.stringify({ ...index, audioCostScopes: [{ runCosts }] }),
  );
  expect(invoke(root, 2)).toMatchObject({
    stdout: "",
    stderr: '{"error":"invalid_index"}\n',
  });
});

it("never hydrates submitted semantic projections as formal audio evidence", () => {
  const source = snapshot({
    version: 1,
    ledger: initial,
    frozen: null,
    receipts: [],
    artifacts: [],
    audioAttempts: [
      {
        caseId: "VA-L03",
        semanticReview: {
          minIndependentRaters: 1,
          raterCount: 1,
          observedAssistantWavSha256: sha256,
          reviews: [
            {
              raterIdHash: sha256,
              method: "independent_human",
              verdict: "pass",
              assistantWavSha256: sha256,
              matchesObservedAudio: true,
              assessment: marker,
            },
          ],
        },
      },
    ],
  });
  const plain = invoke(source, 1);
  expect(plain).not.toHaveProperty("release");
  const read = runCoverage([source], { forReview: true });
  expect(read.stdout).toBe(plain.stdout);
  expect(read.release?.audioRejected).toHaveLength(1);
  expect(read.release?.verified).toBe(0);
  expect(read.release?.full_acceptance_pass_credit).toBe(false);
  for (const value of [marker, sha256, "semanticReview", "independent_human"])
    expect(JSON.stringify(read.release)).not.toContain(value);
});

it("loads an explicit unfrozen ledger with no receipts", () => {
  check(
    snapshot({
      version: 1,
      ledger: initial,
      frozen: null,
      receipts: [],
      artifacts: [],
    }),
  );
});

it.each([
  "valid",
  "mixed",
  "merge",
  "disputed",
  "deployment",
  "skipped",
  "empty",
  "absent",
] as const)(
  "preserves the reader verdict and binding for a %s receipt",
  (mode) => {
    const { index, receipt, input } = example();
    if (mode === "mixed") receipt.checkout_sha = "e".repeat(40);
    if (mode === "merge") receipt.merge_sha = "f".repeat(40);
    if (mode === "disputed")
      index.receipts.push({ ...receipt, status: "failed" });
    if (mode === "deployment") index.deployments[0]!.data_version = "stale";
    if (mode === "skipped") receipt.execution = "skipped";
    if (mode === "empty") receipt.samples = 0;
    if (mode === "absent") index.receipts.length = 0;
    const root = snapshot(index);
    writeFileSync(join(root, file), bytes);
    const result = check(root, input);
    expect(result.verified).toBe(mode === "valid" ? 1 : 0);
    expect(result.unexecuted.includes(caseId + "/" + receipt.level)).toBe(
      mode === "skipped",
    );
    if (mode === "valid")
      expect(result.cases).toContainEqual(
        expect.objectContaining({
          case_id: caseId,
          items: [
            expect.objectContaining({
              receipt_merge_shas: [index.frozen.merge_sha],
              deployed_sha: receipt.deployment!.deployed_sha,
              run_id: receipt.run_id,
              deployment_run_id: receipt.deployment!.run_id,
              artifact_sha256: sha256,
            }),
          ],
        }),
      );
  },
);

it("keeps a verified sibling when a different receipt's bytes are missing", () => {
  const { index, input, receipt } = example();
  const other = {
    ...mapping,
    immutable_ref: "urn:fixture:missing",
    file: "missing.bin",
    sha256: "e".repeat(64),
  };
  index.artifacts.push(other);
  index.receipts.push({
    ...receipt,
    case_id: "VA-L01",
    status: "failed",
    artifact: {
      kind: receipt.artifact.kind,
      immutable_ref: other.immutable_ref,
      sha256: other.sha256,
    },
  });
  const root = snapshot(index);
  writeFileSync(join(root, file), bytes);
  expect(check(root, input, ["artifacts[1].unreadable"]).verified).toBe(1);
});

it.each(["missing", "changed", "symlink", "unmapped"] as const)(
  "keeps per-item gaps and rejects %s bytes",
  (mode) => {
    const { index, input } = example();
    if (mode === "unmapped") index.artifacts.length = 0;
    const root = snapshot(index);
    if (mode === "changed")
      writeFileSync(join(root, file), Buffer.from(bytes).reverse());
    if (mode === "symlink") {
      writeFileSync(join(root, "target"), bytes);
      symlinkSync("target", join(root, file));
    }
    input.store.clear();
    const issues =
      mode === "unmapped"
        ? [
            `records[${input.ledger.records.findIndex((r) => r.case_id === caseId)}].artifacts[0].unmapped`,
            "receipts[0].artifact.unmapped",
          ]
        : [
            "artifacts[0]." +
              (mode === "changed" ? "content_mismatch" : "unreadable"),
          ];
    expect(check(root, input, issues).verified).toBe(0);
  },
);

it.each([
  ["relative", "unsafe_file"],
  ["absolute", "unsafe_file"],
  ["duplicate", "duplicate_mapping"],
  ["conflict", "conflicting_reference"],
  ["uri", "invalid_reference"],
  ["unbound", "unbound_mapping"],
  ["calls", "invalid_index"],
  ["langGeo", "invalid_index"],
  ["store", "invalid_index"],
  ["json", "unreadable_input"],
  ["linked index", "unreadable_input"],
] as const)("rejects %s input without disclosing it", (mode, code) => {
  const { index, receipt } = example();
  const member = index.artifacts[0]!;
  if (mode === "relative") member.file = "../" + file;
  if (mode === "absolute") member.file = join(tmpdir(), file);
  if (mode === "duplicate")
    index.artifacts.push({
      ...member,
      file: "second.bin",
      sha256: "a".repeat(64),
    });
  if (mode === "conflict") receipt.artifact.sha256 = "a".repeat(64);
  if (mode === "uri")
    member.immutable_ref =
      "voice-evidence://controlled/sha256/" + "e".repeat(64);
  if (mode === "unbound") member.immutable_ref = "urn:fixture:other";
  if (mode === "calls")
    Object.assign(index, {
      calls: { "VA-H08": { independentlyReviewed: true } },
    });
  if (mode === "langGeo")
    Object.assign(index, {
      langGeo: { isConsentCurrent: true, resolveArtifact: {} },
    });
  if (mode === "store")
    Object.assign(index, { store: { [immutable_ref]: sha256 } });
  const root = snapshot(index);
  const path = join(root, "index.json");
  if (mode === "json") writeFileSync(path, "{" + marker);
  if (mode === "linked index") {
    rmSync(path);
    writeFileSync(join(root, file), JSON.stringify(index));
    symlinkSync(file, path);
  }
  const { stdout, stderr } = invoke(root, 2);
  expect(stdout).toBe("");
  expect(JSON.parse(stderr)).toEqual({ error: code });
});

it("redacts malformed source identifiers without concealing the source veto", () => {
  const { index, receipt } = example();
  receipt.checkout_sha = marker;
  receipt.run_id = marker;
  receipt.deployment!.run_id = marker;
  receipt.deployment!.deployed_sha = marker;
  const root = snapshot(index);
  writeFileSync(join(root, file), bytes);
  const result = JSON.parse(invoke(root, 1).stdout);
  expect(result.verified).toBe(0);
  expect(result.cases).toContainEqual(
    expect.objectContaining({
      case_id: caseId,
      items: [
        expect.objectContaining({
          checkout_sha: null,
          run_id: null,
          deployment_run_id: null,
          deployed_sha: null,
          gaps: expect.arrayContaining(["source", "deployment"]),
        }),
      ],
    }),
  );
});

// Check the Node/tsx adapter against the entry for partial and invalid input.
it.each(["--initial", "directory", "--invalid"])(
  "returns the same streams and exit status via tsx for %s",
  (mode) => {
    let source = mode;
    if (mode === "directory") {
      source = snapshot(example().index);
      writeFileSync(join(source, file), bytes);
    }
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", entry, source],
      {
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    expect(result.error).toBeUndefined();
    expect({
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    }).toEqual(runCoverage([source]));
  },
  20_000,
);
