import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  D2_CASE_IDS,
  buildNotRunCaseResults,
  parseDispatchInputs,
  validateEvidenceEvent,
} from "../../../tools/voice-d2-live-provider/offline-contract.mjs";

const candidate_sha = "a".repeat(40);
const command = fileURLToPath(
  new URL(
    "../../../tools/voice-d2-live-provider/offline-contract.mjs",
    import.meta.url,
  ),
);
const call = (extra = {}) =>
  spawnSync(process.execPath, [command], {
    encoding: "utf8",
    timeout: 5000,
    env: { CANDIDATE_SHA: candidate_sha, CASES: "VA-R06,VA-A02", ...extra },
  });

test("the allowlist names eight actual D2 cases with no PSTN prerequisite", () => {
  const dataset = JSON.parse(
    readFileSync(
      new URL(
        "../../fixtures/voice-customer-service/cases-86.json",
        import.meta.url,
      ),
    ),
  );
  assert.equal(new Set(D2_CASE_IDS).size, 8);
  for (const id of D2_CASE_IDS) {
    const record = dataset.cases.find((item) => item.case_id === id);
    assert.ok(record, id);
    assert.ok(
      record.required_evidence_levels.includes(
        "D2_formal_composition_live_provider",
      ),
      id,
    );
    assert.equal(record.required_environment.telephony_pbx, "not_required");
  }
});

test("CLI prints only normalized inputs and defaults to dry run", () => {
  const result = call({ CASES: "VA-R06, VA-A02,VA-R06" });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), {
    candidate_sha,
    cases: ["VA-R06", "VA-A02"],
    dry_run: true,
  });
  assert.equal(JSON.parse(call({ DRY_RUN: "false" }).stdout).dry_run, false);
});

test("unknown, malformed and ambiguous inputs fail without reflecting them", () => {
  for (const [extra, reason] of [
    [{ CANDIDATE_SHA: "dev" }, "invalid_candidate_sha"],
    [{ CANDIDATE_SHA: candidate_sha + "\n" }, "invalid_candidate_sha"],
    [{ CANDIDATE_SHA: "A".repeat(40) }, "invalid_candidate_sha"],
    [{ CASES: "private-fixture-marker" }, "invalid_case_list"],
    [{ CASES: "VA-A02," }, "invalid_case_list"],
    [{ CASES: "" }, "invalid_case_list"],
    [{ DRY_RUN: "off-private-fixture-marker" }, "invalid_dry_run"],
  ]) {
    const result = call(extra);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, reason + "\n");
  }
  assert.throws(
    () => parseDispatchInputs({ candidate_sha, cases: [] }),
    /invalid_case_list/,
  );
});

test("blocked and unselected cases keep separate rows and never manufacture live proof", () => {
  const report = buildNotRunCaseResults(
    { candidate_sha, cases: "VA-R01", dry_run: false },
    "provider_protocol_has_no_arguments_delta",
  );
  assert.deepEqual(
    report.case_results.map((row) => row.case_id),
    D2_CASE_IDS,
  );
  assert.deepEqual(report.case_results[0], {
    case_id: "VA-R01",
    status: "not_run",
    reason: "provider_protocol_has_no_arguments_delta",
    evidence_refs: [],
  });
  assert.ok(
    report.case_results
      .slice(1)
      .every(
        (row) => row.status === "not_run" && row.reason === "not_selected",
      ),
  );
  assert.equal(report.synthetic, true);
  assert.equal(report.dry_run, false);
  assert.throws(
    () =>
      buildNotRunCaseResults(
        { candidate_sha, cases: "VA-A04" },
        "private-fixture-marker",
      ),
    /invalid_not_run_reason/,
  );
});

test("the timeline accepts only bounded events and hashed correlations", () => {
  const event = {
    case_id: "VA-R06",
    event_type: "session_reconnected",
    elapsed_ms: 875,
    correlation_sha256: "b".repeat(64),
    generation: 1,
  };
  assert.deepEqual(validateEvidenceEvent(event), event);
  for (const change of [
    { raw_audio: "private-fixture-marker" },
    { case_id: "fixture" },
    { event_type: "a raw exception" },
    { elapsed_ms: 900001 },
    { elapsed_ms: -1 },
    { generation: 1.2 },
    { correlation_sha256: "private-fixture-marker" },
  ])
    assert.throws(
      () => validateEvidenceEvent({ ...event, ...change }),
      /invalid_evidence_event/,
    );
  assert.throws(() => validateEvidenceEvent(null), /invalid_evidence_event/);
});
