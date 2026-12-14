import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildNotRunCaseResults,
  D2_CASE_IDS,
  parseDispatchInputs,
  validateEvidenceEvent,
} from "../../../tools/voice-d2-live-provider/offline-contract.mjs";

const sha = "a".repeat(40);
const runner = fileURLToPath(
  new URL(
    "../../../tools/voice-d2-live-provider/offline-contract.mjs",
    import.meta.url,
  ),
);
const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url)));
const prepared = read(
  "../../fixtures/voice-no-pbx-acceptance/scenario-inputs.json",
);
const catalog = read("../../fixtures/voice-customer-service/cases-86.json");
const extraCases = ["VA-C07", "VA-G08", "VA-G11"];
const options = (cases) => ({ candidate_sha: sha, cases, dry_run: true });
const cli = (env) =>
  spawnSync(process.execPath, [runner], {
    encoding: "utf8",
    timeout: 5000,
    env: { CANDIDATE_SHA: sha, ...env },
  });

test("dry CLI selects the three prepared inputs using the original dispatch command", () => {
  const result = cli({ CASES: "VA-C07,VA-G08,VA-G11,VA-G08" });
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.deepEqual(plan.cases, extraCases);
  assert.equal(plan.dry_run, true);
  assert.equal(plan.prepared_case_requirements.length, 3);
  const journal = buildNotRunCaseResults(options(extraCases));
  assert.deepEqual(
    journal.case_results.map((row) => row.case_id),
    [...D2_CASE_IDS, ...extraCases],
  );
  assert.ok(
    journal.case_results.every(
      (row) => row.status === "not_run" && !row.evidence_refs.length,
    ),
  );

  for (const row of plan.prepared_case_requirements) {
    const spec = catalog.cases.find((item) => item.case_id === row.case_id);
    const scenario = prepared.cases.find(
      (item) => item.case_id === row.case_id,
    );
    const needsGeo = row.case_id !== "VA-C07";
    const input = {
      scenario,
      ...(needsGeo ? { geo_candidates: prepared.geo_candidates } : {}),
    };
    assert.equal(
      row.case_input_sha256,
      createHash("sha256").update(JSON.stringify(input)).digest("hex"),
    );
    assert.deepEqual(
      row.required_tools,
      spec.reproducible_inputs.expected_tools,
    );
    assert.equal(
      row.required_domain_outcome,
      spec.expected_effects.domain_and_db_receipt,
    );
    assert.deepEqual(row.critical_evidence_keys, spec.critical_evidence_keys);
    assert.deepEqual(
      row.manifest_fields,
      prepared.hosted_handoff.required_manifest_fields,
    );
    assert.deepEqual(
      row.database_evidence,
      prepared.hosted_handoff.real_db_evidence,
    );
    assert.equal(
      row.required_geo_provider,
      needsGeo ? "real_geo_provider_sandbox" : "not_required",
    );
    assert.equal(row.status, "not_run");
    assert.deepEqual(row.evidence_refs, []);
  }
  assert.doesNotMatch(
    result.stdout,
    /fixture-session|fixture-place|合成測試站點|fixture-proposal/,
  );
});

test("mixed dry selection keeps the eight-case cohort and adds only selected new rows", () => {
  const plan = parseDispatchInputs(options(["VA-A01", "VA-G11"]));
  assert.deepEqual(
    plan.prepared_case_requirements.map((row) => row.case_id),
    ["VA-G11"],
  );
  const result = buildNotRunCaseResults(plan);
  assert.equal(result.case_results.length, 9);
  assert.equal(
    result.case_results.find((row) => row.case_id === "VA-R01").reason,
    "not_selected",
  );
  assert.equal(D2_CASE_IDS.length, 8);
  assert.ok(extraCases.every((id) => !D2_CASE_IDS.includes(id)));
  assert.equal(
    parseDispatchInputs(options(D2_CASE_IDS)).prepared_case_requirements,
    undefined,
  );
});

test("extra IDs cannot widen hosted authorization or yield evidence via operator inputs", () => {
  for (const case_id of extraCases) {
    const result = cli({
      CASES: "VA-A01," + case_id,
      DRY_RUN: "false",
      AUTHORIZED_CASES: case_id,
      CASE_STATUS: "passed",
      ARTIFACT_REF: "fixture-private-marker",
    });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim(), "separate_case_authorization_required");
    // Timeline envelopes still reject raw identity fields.
    assert.throws(
      () =>
        validateEvidenceEvent({
          case_id,
          event_type: "session_opened",
          session_id: "fixture-session-secret",
          elapsed_ms: 0,
        }),
      /invalid_evidence_event/,
    );
  }
  assert.equal(
    cli({ CASES: "VA-G08,unknown-code" }).stderr.trim(),
    "invalid_case_list",
  );
});
