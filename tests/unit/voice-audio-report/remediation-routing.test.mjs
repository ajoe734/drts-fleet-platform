import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileRemediation } from "./remediation-routing.mjs";

// The formal report supplies this row only after validateBundle checks it.
const row = { caseId: "VA-B01", caseSha256: "a".repeat(64) };
const cases = new Set([row.caseId, "VA-B02"]);

function diagnosis(layer, owner) {
  return {
    layer,
    owner,
    fixTaskId: owner,
    caseSha256: row.caseSha256,
    retestScope: [...cases],
  };
}

function unverified(claim, missingCorrelation = false) {
  const result = reconcileRemediation(claim, row, cases, missingCorrelation);
  assert.equal(result.remediation, null);
  assert.ok(result.gaps.includes("unverified_remediation_routing"));
  return result.gaps;
}

test("a diagnosis must name the original component for its layer and case", () => {
  for (const [layer, owner] of [
    ["product", "VCS-ORDERCORE-001"],
    ["product", "VCS-BOOK-001"],
    ["harness", "VOICE-E2E-RTP-001"],
    ["harness", "VOICE-E2E-API-DB-001"],
    ["harness", "VOICE-E2E-LIVE-PROVIDER-001"],
    ["corpus", "VOICE-E2E-CORPUS-001"],
    ["environment", "VOICE-E2E-ASTERISK-001"],
    ["environment", "VOICE-E2E-CI-001"],
  ]) {
    const claim = diagnosis(layer, owner);
    assert.deepEqual(reconcileRemediation(claim, row, cases, false), {
      remediation: claim,
      gaps: [],
    });
    unverified({ ...claim, layer: undefined });
    unverified({
      ...claim,
      layer: layer === "product" ? "harness" : "product",
    });
  }
  for (const [layer, owner] of [
    ["product", "VCS-JOURNEYQA-001"],
    ["product", "VCS-CHANGE-001"],
    ["product", "VCS-CLEANUP-001"],
    ["harness", "VOICE-E2E-REPORT-001"],
    ["harness", "VOICE-E2E-86-RUN-001"],
    ["harness", "VOICE-E2E-FAULT-008"],
    ["environment", "VOICE-E2E-SCENARIO-001"],
    ["corpus", "VOICE-E2E-ASTERISK-001"],
  ]) {
    unverified(diagnosis(layer, owner));
  }
});

test("a different valid task cannot substitute for the diagnosed owner, even within a layer", () => {
  for (const [claim, fixTaskId] of [
    [diagnosis("product", "VCS-BOOK-001"), "VCS-ORDERCORE-001"],
    [diagnosis("harness", "VOICE-E2E-RTP-001"), "VOICE-E2E-FAULT-001"],
    [diagnosis("environment", "VOICE-E2E-CI-001"), "VOICE-E2E-ASTERISK-001"],
    [diagnosis("corpus", "VOICE-E2E-CORPUS-001"), "VOICE-E2E-SCENARIO-001"],
  ]) {
    assert.ok(
      unverified({ ...claim, fixTaskId }).includes("misrouted_fix_task"),
    );
  }
});

test("missing evidence, incomplete correlation and invalid retest scopes leave repairs pending", () => {
  const claim = diagnosis("harness", "VOICE-E2E-EVIDENCE-001");
  unverified(undefined);
  unverified(Object.create(claim));
  unverified({ ...claim, owner: undefined });
  unverified({ ...claim, fixTaskId: undefined });
  unverified({ ...claim, caseSha256: undefined });
  unverified({ ...claim, caseSha256: "b".repeat(64) });
  assert.ok(
    unverified(claim, true).includes("missing_deidentified_correlation"),
  );
  const sparse = [row.caseId];
  sparse.length = 2;
  for (const retestScope of [
    undefined,
    [],
    ["VA-B02"],
    ["VA-B01", "VA-X99"],
    ["VA-B01", "VA-B01"],
    sparse,
  ]) {
    assert.ok(
      unverified({ ...claim, retestScope }).includes("missing_retest_scope"),
    );
  }
});

test("only the de-identified diagnosis is copied, without retaining the input array", () => {
  const claim = diagnosis("corpus", "VOICE-E2E-CORPUS-001");
  const input = { ...claim, transcript: "private", reviewer: "private" };
  const { remediation } = reconcileRemediation(input, row, cases, false);
  input.retestScope.push("private");
  assert.deepEqual(remediation, diagnosis("corpus", "VOICE-E2E-CORPUS-001"));
  const gaps = unverified({ ...input, owner: "private", fixTaskId: "private" });
  assert.doesNotMatch(JSON.stringify(gaps), /private/);
});
