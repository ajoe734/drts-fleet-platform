import {
  CONSERVATIVE_PRICING_SCHEDULE,
  EXECUTION_ENVELOPE,
  MAX_DISPATCH_BUDGET_USD,
  plannedProviderSessionsForCase,
  reserveRunBudget,
  scanObjectForDeniedPatterns,
} from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  EvidenceError,
  LIVE,
  caseId,
  controlledArtifact,
  digestBytes,
  hash,
  list,
  manifestSha256,
  oneOf,
  scopeShape,
  shape,
  timestamp,
} from "../evidence/format.mjs";

// The rate card contains fractional USD rates. Evidence manifests only
// support integers, so pin the actual JSON bytes of this frozen schedule.
export const pricingSha256 = digestBytes(
  JSON.stringify(CONSERVATIVE_PRICING_SCHEDULE),
);

const runShape = shape({
  scope: scopeShape,
  cases: list(caseId, 1, EXECUTION_ENVELOPE.maxTotalProviderSessions),
  projectIdHash: hash,
  runnerIdHash: hash,
  runtimePrincipalHash: hash,
  dataScope: oneOf("isolated_synthetic"),
  validFrom: timestamp,
  validUntil: timestamp,
});
const requestShape = shape({
  run: runShape,
  output: list(
    shape(
      { caseId, trace: controlledArtifact },
      { callIdHash: hash, providerSessionIdHash: hash },
    ),
  ),
});
const controllerShape = shape({
  now: timestamp,
  executionAuthorization: controlledArtifact,
  receipt: shape({
    version: oneOf(1),
    taskId: oneOf("VOICE-E2E-LIVE-PROVIDER-001"),
    decision: oneOf("approved"),
    approverIdHash: hash,
    run: runShape,
  }),
});

// tools/voice-d2-live-provider/budget-and-privacy.mjs only prices Cloud Run
// Jobs in us-central1; .github/workflows/voice-d2-live-provider-probe.yml
// passes the same region to both the Cloud Run Job and the Gemini endpoint.
export const PRICED_JOB_REGION = "us-central1";

export const PINNED_PRICED_PROFILES = Object.freeze([
  Object.freeze({
    provider: "gemini_live",
    model: "gemini-live-2.5-flash-native-audio",
    protocol: "v1beta1",
    region: PRICED_JOB_REGION,
  }),
  Object.freeze({
    provider: "openai_realtime",
    model: "gpt-realtime",
    protocol: "ga",
    region: PRICED_JOB_REGION,
  }),
]);

export function isPricedProfile(scope) {
  if (!scope || scope.region !== PRICED_JOB_REGION) return false;
  return PINNED_PRICED_PROFILES.some(
    (profile) =>
      scope.provider === profile.provider &&
      scope.model === profile.model &&
      scope.protocol === profile.protocol,
  );
}

function denied(reason) {
  return { ok: false, liveAuthorized: false, reason };
}

function estimate({ scope, cases }) {
  const cap = scope.costCeilingUsdMicros;
  if (cap <= 0 || cap > MAX_DISPATCH_BUDGET_USD * 1_000_000) {
    return denied("invalid_cost_ceiling");
  }
  if (scope.pricingSha256 !== pricingSha256 || !isPricedProfile(scope)) {
    return denied("budget_unverified");
  }
  // dry_run prices compute alone. This pure calculator must price the
  // proposed live workload, including TTS, even during an offline check.
  const budget = reserveRunBudget({
    cases,
    provider: scope.provider,
    pricing: CONSERVATIVE_PRICING_SCHEDULE,
    max_budget_usd: cap / 1_000_000,
    dry_run: false,
    includes_tts: true,
  });
  if (!budget.ok) return denied(budget.reason);

  // #3752 can ignore unpriced cases and share VA-A01's boot session.
  // Reuse the official per-case session planner so every case in the run
  // carries its own priced session(s) and extra Gemini confirmation-judgment
  // connections on VA-R05/VA-R06 can never mask an unpriced or shared case.
  let sessions = 0;
  for (const id of cases) {
    const planned = plannedProviderSessionsForCase(id, scope.provider);
    if (!Number.isSafeInteger(planned) || planned <= 0) {
      return denied("budget_unverified");
    }
    sessions += planned;
  }
  const reservedUsdMicros = Math.round(budget.reserved_usd * 1_000_000);
  if (
    budget.planned_provider_sessions !== sessions ||
    !(budget.breakdown_usd.provider_sessions_usd > 0) ||
    !(budget.breakdown_usd.tts_synthesis_usd > 0) ||
    !Number.isSafeInteger(reservedUsdMicros) ||
    reservedUsdMicros <= 0
  ) {
    return denied("budget_unverified");
  }
  if (
    sessions > EXECUTION_ENVELOPE.maxTotalProviderSessions ||
    reservedUsdMicros > cap
  ) {
    return denied("budget_exhausted");
  }
  return {
    ok: true,
    liveAuthorized: false,
    reason: null,
    sessions,
    reservedUsdMicros,
  };
}

/**
 * Compare a proposed SIP run to a receipt pinned independently by the
 * hosted controller. Inputs are decoded JSON. Never issue authority, spend
 * money, publish output or create evidence, even on a matching fixture.
 */
export function preflightProvider(request, controller) {
  let reason = "invalid_request";
  try {
    if (!scanObjectForDeniedPatterns(request?.output).ok) {
      return denied("unsafe_output");
    }
    requestShape(request, "request");
    const { run, output } = request;
    const { scope, cases, validFrom, validUntil } = run;
    if (
      scope.evidenceClass !== LIVE ||
      scope.executionAuthorization ||
      scope.budgetReservation ||
      new Set(cases).size !== cases.length
    ) {
      return denied("invalid_request");
    }
    if (output.some((record) => !cases.includes(record.caseId))) {
      return denied("unsafe_output");
    }

    reason = "invalid_authorization";
    controllerShape(controller, "controller");
    const { now, receipt, executionAuthorization } = controller;
    if (manifestSha256(receipt) !== executionAuthorization.sha256) {
      return denied("authorization_digest_mismatch");
    }
    if (manifestSha256(run) !== manifestSha256(receipt.run)) {
      return denied("authorization_scope_mismatch");
    }
    // timestamp() enforces canonical UTC milliseconds on all three values.
    if (now < validFrom || now >= validUntil) {
      return denied("outside_authorization_window");
    }
    reason = "budget_unverified";
    return estimate(run);
  } catch (error) {
    // Avoid reflecting arbitrary field names, values, or exception messages.
    if (
      error instanceof EvidenceError &&
      error.path.startsWith("request.output")
    ) {
      return denied("unsafe_output");
    }
    return denied(reason);
  }
}
