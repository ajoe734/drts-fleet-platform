import { EXECUTION_ENVELOPE } from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { buildSmokePlan } from "../compose/smoke-plan.mjs";
import {
  LIVE,
  VERSION,
  check,
  commitSha,
  hash,
  manifestSha256,
  oneOf,
  shape,
  timestamp,
} from "../evidence/format.mjs";
import { verifyArtifactBytes } from "../evidence/store.mjs";
import { preflightProvider } from "../provider/preflight.mjs";

const caseMap = loadCaseMap();
const smokePlanSha256 = manifestSha256(buildSmokePlan(caseMap));
const d2Cases = new Set(
  caseMap.cases
    .filter((row) => row.prerequisites.d2?.profile === LIVE)
    .map((row) => row.case_id),
);

const unit = "D1_contract_unit";
const database = "D1_real_db";
const media = "media_only_deterministic";
const selection = {
  candidateSha: commitSha,
  profile: oneOf(unit, database, media, LIVE),
};
const source = {
  event: oneOf("pull_request", "workflow_dispatch"),
  candidateSha: commitSha,
  checkoutSha: commitSha,
};
const pricingWindow = shape({
  sha256: hash,
  validFrom: timestamp,
  validUntil: timestamp,
});

// Only the live lane may carry these inputs. The provider owns both nested
// schemas and the receipt comparison. Never fill missing approval fields.
const supplied = (value, path) =>
  check(value !== undefined, path, "missing_input");
const selectFree = shape(selection);
const freeSource = shape(source);
const selectLive = shape({ ...selection, provider: supplied });
const liveSource = shape(source, {
  provider: supplied,
  pricing: supplied,
  artifacts: supplied,
});

function denied(reason) {
  return { ok: false, liveAuthorized: false, livePasses: 0, reason };
}

// No resolver callback or URI fetching. Only verify the exact input objects
// staged in memory by the controller. Post-run bundles have a separate gate.
function verifyInputs({ run, output }, { provider, artifacts }) {
  const references = [
    provider.executionAuthorization,
    run.scope.pbxModuleManifest,
    ...output.map((row) => row.trace),
  ];
  if (!(artifacts instanceof Map)) return false;
  const expected = new Set(references.map((ref) => ref.uri));
  if (expected.size !== artifacts.size) return false;
  for (const ref of references)
    verifyArtifactBytes(ref, artifacts.get(ref.uri));
  return true;
}

/**
 * Offline comparison only. The trusted controller supplies the event, locked
 * candidate, measured HEAD and (for D2) provider inputs, rate validity and
 * locally staged bytes. A match never reserves money or permits execution.
 */
export function preflightHostedPlan(request, control) {
  let reason = "invalid_request";
  try {
    const live = request?.profile === LIVE;
    (live ? selectLive : selectFree)(request, "request");
    (live ? liveSource : freeSource)(control, "control");
    const { candidateSha, profile } = request;
    if (
      candidateSha === "0".repeat(40) ||
      candidateSha !== control.candidateSha ||
      candidateSha !== control.checkoutSha
    ) {
      return denied("candidate_mismatch");
    }
    const pr = control.event === "pull_request";
    if (
      (pr && profile !== unit && profile !== database) ||
      (!pr && profile === database)
    ) {
      return denied("invalid_trigger");
    }
    const plan = {
      ok: true,
      reason: null,
      candidateSha,
      profile,
      evidenceVersion: VERSION,
      smokePlanSha256,
      liveAuthorized: false,
      livePasses: 0,
    };
    if (!live) return plan;

    const estimate = preflightProvider(request.provider, control.provider);
    if (!estimate.ok) return denied(estimate.reason);
    const { run } = request.provider;
    if (run.scope.candidateSha !== candidateSha)
      return denied("candidate_mismatch");
    if (
      run.scope.profile !== LIVE ||
      !run.cases.every((id) => d2Cases.has(id))
    ) {
      return denied("invalid_profile");
    }

    // preflightProvider already checks the approval at 'now' and prices
    // the exact run. Its schedule digest alone cannot establish freshness.
    reason = "pricing_unverified";
    const { pricing } = control;
    pricingWindow(pricing, "pricing");
    const { now } = control.provider;
    if (
      pricing.sha256 !== run.scope.pricingSha256 ||
      now < pricing.validFrom ||
      now >= pricing.validUntil
    ) {
      return denied(reason);
    }
    const end = Date.parse(now) + EXECUTION_ENVELOPE.taskTimeoutSeconds * 1000;
    if (
      end > Date.parse(run.validUntil) ||
      end > Date.parse(pricing.validUntil)
    ) {
      return denied("insufficient_window");
    }

    reason = "artifact_unverified";
    if (!verifyInputs(request.provider, control)) return denied(reason);
    return {
      ...plan,
      sessions: estimate.sessions,
      reservedUsdMicros: estimate.reservedUsdMicros,
      envelope: EXECUTION_ENVELOPE,
      verifiedArtifactCount: control.artifacts.size,
    };
  } catch {
    // Never reflect arbitrary field names, evidence, URIs or exception text.
    return denied(reason);
  }
}
