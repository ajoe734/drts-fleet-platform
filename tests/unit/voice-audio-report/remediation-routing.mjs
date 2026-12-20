import { fixtureFor } from "../../e2e/voice-audio/evidence/format.mjs";

// Audio simulation execution plan §2–3. These are the original owners of
// test components, corpus and runtime infrastructure. Registration, running
// the matrix and reviewing the report do not own component repairs.
const audioLayers = new Map([
  ["VOICE-E2E-SIP-UA-SPIKE-001", "harness"],
  ["VOICE-E2E-RTP-001", "harness"],
  ["VOICE-E2E-SCENARIO-001", "harness"],
  ["VOICE-E2E-EVIDENCE-001", "harness"],
  ["VOICE-E2E-API-DB-001", "harness"],
  ["VOICE-E2E-LIVE-PROVIDER-001", "harness"],
  ["VOICE-E2E-FAULT-001", "harness"],
  ["VOICE-E2E-CASE-MAP-001", "harness"],
  ["VOICE-E2E-COMPOSE-001", "harness"],
  ["VOICE-E2E-CORPUS-001", "corpus"],
  ["VOICE-E2E-ASTERISK-001", "environment"],
  ["VOICE-E2E-CI-001", "environment"],
]);

function matchesOwner(caseId, layer, owner) {
  if (layer !== "product") {
    return audioLayers.has(owner) && audioLayers.get(owner) === layer;
  }
  // Use the same pinned fixture as validateBundle. A03's CLEANUP task
  // also owns the implementation (VCS execution plan §8).
  const spec = fixtureFor(caseId);
  return (
    spec.component_trace_tasks.includes(owner) ||
    (owner === "VCS-CLEANUP-001" && owner === spec.full_acceptance_owner)
  );
}

// A scope must explicitly list every required case. Spreading the input
// can fill holes from the prototype or drop cases via a custom iterator.
function snapshotRetestScope(scope, caseId, caseEntries) {
  if (!Array.isArray(scope)) return null;
  const length = scope.length;
  if (length > caseEntries.size) return null;
  const required = new Set();
  for (let index = 0; index < length; index++) {
    if (!Object.hasOwn(scope, index)) return null;
    const id = scope[index];
    if (!caseEntries.has(id) || required.has(id)) return null;
    required.add(id);
  }
  return required.has(caseId) ? [...required] : null;
}

// UAT §6. The supplied diagnosis cites validateBundle's digest of this
// exact case, including run, pinned scope and failure or blocker evidence.
// Owner identities are task IDs. A fix must go back to that original task.
// No stage or blocker reason supplies a missing diagnosis.
export function reconcileRemediation(
  claim,
  { caseId, caseSha256 },
  caseEntries,
  missingCorrelation,
) {
  const supplied =
    claim !== null && typeof claim === "object" && !Array.isArray(claim);
  const field = (key) =>
    supplied && Object.hasOwn(claim, key) ? claim[key] : undefined;
  const layer = field("layer");
  const owner = field("owner");
  const fixTaskId = field("fixTaskId");
  const retestScope = snapshotRetestScope(
    field("retestScope"),
    caseId,
    caseEntries,
  );
  const gaps = [];
  if (missingCorrelation) gaps.push("missing_deidentified_correlation");
  if (!matchesOwner(caseId, layer, owner)) gaps.push("missing_owner");
  if (typeof fixTaskId !== "string" || !fixTaskId) {
    gaps.push("missing_fix_task");
  } else if (fixTaskId !== owner) {
    gaps.push("misrouted_fix_task");
  }
  if (retestScope === null) gaps.push("missing_retest_scope");
  if (gaps.length || field("caseSha256") !== caseSha256) {
    gaps.push("unverified_remediation_routing");
    return { remediation: null, gaps };
  }
  return {
    remediation: { layer, owner, fixTaskId, caseSha256, retestScope },
    gaps,
  };
}
