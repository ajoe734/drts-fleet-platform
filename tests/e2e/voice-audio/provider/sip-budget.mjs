// Offline comparison and controller-bound SIP preflight for VOICE-E2E-LIVE-PROVIDER-001-DEV-7.
// Covers a SIP run optionally preceded by COMPOSE DEV-33's independent native
// read-only call. The probe neither executes a catalogue case nor reuses one of
// its connections. Nothing here issues an approval, a hold, or live credit.
import { preflightApprovedD2 } from "../ci/d2-approval.mjs";
import {
  LIVE,
  check,
  controlledArtifact,
  digestBytes,
  fixtureSha256,
  hash,
  integer,
  manifestBytes,
  manifestSha256,
  oneOf,
  shape,
} from "../evidence/format.mjs";
import { verifyArtifactBytes } from "../evidence/store.mjs";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { buildSmokePlan } from "../compose/smoke-plan.mjs";
import {
  PINNED_PRICED_PROFILES,
  PRICED_JOB_REGION,
  isPricedProfile,
  pricingSha256,
} from "./preflight.mjs";
import {
  TASK_MAX_BUDGET_USD as FULL_BOOKING_TASK_MAX_BUDGET_USD,
  cases as FULL_BOOKING_CASES,
  maxCallMs as FULL_BOOKING_MAX_CALL_MS,
  maxConnections as FULL_BOOKING_MAX_CONNECTIONS,
  maxConsentConnections as FULL_BOOKING_MAX_CONSENT_CONNECTIONS,
  maxRepeatedAnswers as FULL_BOOKING_MAX_REPEATED_ANSWERS,
  maxTurns as FULL_BOOKING_MAX_TURNS,
  profile as FULL_BOOKING_PROFILE,
} from "./full-booking/policy.mjs";
import {
  CONSERVATIVE_PRICING_SCHEDULE,
  EXECUTION_ENVELOPE,
  MAX_DISPATCH_BUDGET_USD,
  plannedProviderSessionDurationsForCase,
  previewBudgetWithReadonlyProbe,
  reserveRunBudget,
} from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { PREPARED_CASE_IDS } from "../../../../tools/voice-d2-live-provider/prepared-case-requirements.mjs";

const SIP_BUDGET_TASK_ID = "VOICE-E2E-LIVE-PROVIDER-001-DEV-7";
const TOTAL_CAP_USD_MICROS = 20_000_000;
const PER_RUN_CAP_USD_MICROS = Math.round(MAX_DISPATCH_BUDGET_USD * 1_000_000);
const RECEIPT_REUSE_PATTERN = /^same_booking_receipt_as_step_([1-9]\d*)$/u;

const caseMap = loadCaseMap();
const catalogue = caseMap.cases;
const smokePlan = buildSmokePlan(caseMap);
const byId = new Map(catalogue.map((row) => [row.case_id, row]));
const providers = new Set(["gemini_live", "openai_realtime"]);

const refuse = (reason) => ({
  liveAuthorized: false,
  livePasses: 0,
  reservable: false,
  reason,
});

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const fullBookingPerCallConnections =
  FULL_BOOKING_MAX_CONNECTIONS + FULL_BOOKING_MAX_CONSENT_CONNECTIONS;

export const SIP_BUDGET_SPEC = deepFreeze({
  version: 1,
  specId: "voice-sip-budget-v1",
  taskId: SIP_BUDGET_TASK_ID,
  pricingVersion: CONSERVATIVE_PRICING_SCHEDULE.pricing_version,
  pricingSha256,
  pricedJobRegion: PRICED_JOB_REGION,
  pinnedProfiles: PINNED_PRICED_PROFILES.map((profile) => ({ ...profile })),
  perRunCapUsdMicros: PER_RUN_CAP_USD_MICROS,
  totalCapUsdMicros: TOTAL_CAP_USD_MICROS,
  maxTotalProviderSessions: EXECUTION_ENVELOPE.maxTotalProviderSessions,
  taskTimeoutSeconds: EXECUTION_ENVELOPE.taskTimeoutSeconds,
  jobVcpu: 1,
  jobMemoryGib: 1,
  perCaseProviderSessionMaxSeconds:
    EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
  vaR06ConversationSessionMaxSeconds:
    EXECUTION_ENVELOPE.vaR06ConversationSessionMaxSeconds,
  perCaseSyntheticCallerAudioMaxSeconds:
    EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds,
  perCaseProviderOutputAudioMaxSeconds:
    EXECUTION_ENVELOPE.perCaseProviderOutputAudioMaxSeconds,
  cloudTtsMaxCharsPerCase:
    CONSERVATIVE_PRICING_SCHEDULE.cloud_tts_max_chars_per_case,
  readonlyProbePolicy: {
    sourceTaskId: "VOICE-E2E-COMPOSE-001-DEV-33",
    countsAsCatalogueCase: false,
    reusesCaseConnection: false,
    probeSessions: 1,
    probeSessionMaxSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
    probeTtsAllowanceCases: 1,
    pricesComputeTwice: false,
  },
  nonTransferablePolicies: {
    ariLoopbackBooking: {
      mediaPath: FULL_BOOKING_PROFILE.media_path,
      provider: FULL_BOOKING_PROFILE.provider,
      cases: [...FULL_BOOKING_CASES],
      maxTurns: FULL_BOOKING_MAX_TURNS,
      maxCallMs: FULL_BOOKING_MAX_CALL_MS,
      dialogueConnections: 1,
      maxConfirmationConnections: 1 + FULL_BOOKING_MAX_REPEATED_ANSWERS,
      maxConsentConnections: FULL_BOOKING_MAX_CONSENT_CONNECTIONS,
      perCallConnections: fullBookingPerCallConnections,
      pairConnections:
        fullBookingPerCallConnections * FULL_BOOKING_CASES.length,
      taskMaxBudgetUsdMicros: Math.round(
        FULL_BOOKING_TASK_MAX_BUDGET_USD * 1_000_000,
      ),
      transferableToSip: false,
    },
    dev5CancelChangePolicy: {
      commitPrefix: "08548de79170",
      transferableToSip: false,
    },
  },
  catalogDenominator: {
    totalCases: 86,
    d2Cases: 77,
    nonD2Cases: 9,
    distinctSmokeD2Cases: 15,
    smokeSteps: 10,
    singleBookingReceiptCase: "VA-B01",
    singleBookingReceiptSteps: [2, 3],
  },
});

export const sipBudgetSpecBytes = manifestBytes(SIP_BUDGET_SPEC);
export const sipBudgetSpecSha256 = digestBytes(sipBudgetSpecBytes);

const byteBuffer = (value, path) =>
  check(value instanceof Uint8Array, path, "expected_bytes");

const sipBindingReceiptShape = shape({
  version: oneOf(1),
  taskId: oneOf(SIP_BUDGET_TASK_ID),
  specSha256: hash,
  runSha256: hash,
  authorizationSha256: hash,
  approverIdHash: hash,
  pricingSha256: hash,
  readonlyProbe: oneOf("none", "separate_probe"),
  probeSessions: integer(0, 1),
  singleBookingReceiptDeduped: oneOf(true),
  perRunCapUsdMicros: oneOf(PER_RUN_CAP_USD_MICROS),
  totalCapUsdMicros: oneOf(TOTAL_CAP_USD_MICROS),
  maxTotalProviderSessions: oneOf(EXECUTION_ENVELOPE.maxTotalProviderSessions),
});

const sipControlShape = shape({
  specArtifact: controlledArtifact,
  stagedSpecBytes: byteBuffer,
  bindingReceipt: sipBindingReceiptShape,
  bindingArtifact: controlledArtifact,
  stagedBindingBytes: byteBuffer,
});

// Keep adapter limits separate from what the SIP runner can enforce. In
// particular a priced #3752 session is not a bound on all SIP traffic.
export function inspectSipCase(caseId, provider) {
  if (!providers.has(provider) || !byId.has(caseId))
    return refuse("unknown_case_or_provider");
  const row = byId.get(caseId);
  if (row.prerequisites.d2?.profile !== LIVE) return refuse("outside_d2");
  if (PREPARED_CASE_IDS.includes(caseId))
    return refuse("missing_prepared_quota");
  if (caseId === "VA-A01") return refuse("no_independent_boot_budget");
  if (caseId === "VA-B01") return refuse("missing_sip_booking_bounds");
  const seconds = plannedProviderSessionDurationsForCase(caseId, provider);
  if (!seconds.length) return refuse("missing_session_plan");
  return {
    ...refuse("sip_limits_unverified"),
    referenceSeconds: seconds,
  };
}

function uniqueStrings(items) {
  return [...new Set(items)];
}

function missingConditionsForCase(row, provider, reason) {
  const d2Approvals = row.unverified_approvals?.d2 ?? [];
  switch (reason) {
    case "outside_d2":
      return ["not_d2_live_obligation"];
    case "missing_prepared_quota":
      return uniqueStrings([
        "prepared_case_max_budget_usd",
        ...(row.prerequisites.geo ? ["prepared_case_geo_quota_usd"] : []),
        "sip_entrypoint_hard_bounds",
        ...d2Approvals,
      ]);
    case "no_independent_boot_budget":
      return uniqueStrings([
        "independent_boot_session_budget",
        "sip_entrypoint_hard_bounds",
        ...d2Approvals,
      ]);
    case "missing_sip_booking_bounds":
      return uniqueStrings([
        "sip_booking_duration_bound",
        "sip_booking_connection_bound",
        "sip_booking_reconnect_bound",
        "sip_booking_confirmation_transcription_bound",
        "sip_booking_audio_text_tts_compute_bound",
        "ari_loopback_not_transferable",
        "single_booking_receipt_steps_2_3",
        ...d2Approvals,
      ]);
    case "missing_session_plan":
      return uniqueStrings([
        "per_case_provider_session_plan",
        "sip_entrypoint_hard_bounds",
        ...d2Approvals,
      ]);
    case "sip_limits_unverified":
      return uniqueStrings([
        "sip_entrypoint_hard_bounds",
        "separate_readonly_probe_approval",
        ...(row.case_id === "VA-R05" && provider === "gemini_live"
          ? ["r05_gemini_readiness_blocked"]
          : []),
        ...d2Approvals,
      ]);
    default:
      return [reason];
  }
}

function sessionDecomposition(caseId, provider, durations) {
  if (caseId === "VA-R06") {
    return {
      conversationSessions: 1,
      reconnectSessions: 1,
      confirmationOrTranscriptionSessions: 3,
    };
  }
  if (caseId === "VA-R05") {
    return provider === "gemini_live"
      ? {
          conversationSessions: 1,
          reconnectSessions: 0,
          confirmationOrTranscriptionSessions: 1,
        }
      : {
          conversationSessions: 1,
          reconnectSessions: 1,
          confirmationOrTranscriptionSessions: 5,
        };
  }
  return {
    conversationSessions: durations.length,
    reconnectSessions: 0,
    confirmationOrTranscriptionSessions: 0,
  };
}

function buildReferenceBreakdown(caseId, provider, durations) {
  const standard = EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds;
  const costUnits = durations.reduce((sum, sec) => sum + sec / standard, 0);
  const standalone = reserveRunBudget({
    cases: [caseId],
    provider,
    dry_run: false,
    includes_tts: true,
  });
  const withReadonlyProbe = previewBudgetWithReadonlyProbe([caseId], provider);
  return {
    sessions: durations.length,
    sessionDurationsSeconds: [...durations],
    costUnits,
    ...sessionDecomposition(caseId, provider, durations),
    audioInputMaxSecondsPerUnit:
      EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds,
    audioOutputMaxSecondsPerUnit:
      EXECUTION_ENVELOPE.perCaseProviderOutputAudioMaxSeconds,
    ttsMaxChars: CONSERVATIVE_PRICING_SCHEDULE.cloud_tts_max_chars_per_case,
    jobComputeSeconds: EXECUTION_ENVELOPE.taskTimeoutSeconds,
    jobVcpu: 1,
    jobMemoryGib: 1,
    standaloneUsdMicros: standalone.ok
      ? Math.round(standalone.reserved_usd * 1_000_000)
      : null,
    withReadonlyProbe,
  };
}

export function inspectSipCaseDetail(caseId, provider) {
  if (!providers.has(provider) || !byId.has(caseId)) {
    return {
      ...refuse("unknown_case_or_provider"),
      caseId,
      provider,
      missingConditions: ["unknown_case_or_provider"],
      referenceBreakdown: null,
    };
  }
  const row = byId.get(caseId);
  const classification = inspectSipCase(caseId, provider);
  const missingConditions = missingConditionsForCase(
    row,
    provider,
    classification.reason,
  );
  const referenceBreakdown = classification.referenceSeconds
    ? buildReferenceBreakdown(caseId, provider, classification.referenceSeconds)
    : null;
  return {
    liveAuthorized: false,
    livePasses: 0,
    reservable: false,
    caseId,
    provider,
    group: row.group,
    fullAcceptanceOwner: row.full_acceptance_owner,
    d2: row.prerequisites.d2?.profile === LIVE,
    smokeOrders: [...row.smoke_orders],
    classification,
    missingConditions,
    referenceBreakdown,
  };
}

function countByReason(items) {
  const counts = {};
  for (const item of items) {
    const reason = item.classification.reason;
    counts[reason] = (counts[reason] ?? 0) + 1;
  }
  return counts;
}

export function summarizeSipSmoke(provider) {
  if (!providers.has(provider)) {
    return { ok: false, ...refuse("unknown_case_or_provider") };
  }
  const seenBookingReceiptCases = new Set();
  const distinctSet = new Set();
  const d1SupportSet = new Set();
  const d2VariantSet = new Set();
  let rawStepD2CaseRefs = 0;

  const steps = smokePlan.map((step) => {
    const reuseCheck = step.checks.find((item) =>
      RECEIPT_REUSE_PATTERN.test(item),
    );
    const reusesBookingReceiptFromStep = reuseCheck
      ? Number(RECEIPT_REUSE_PATTERN.exec(reuseCheck)[1])
      : null;
    const d2CaseIds = step.cases.map((entry) => entry.case_id);
    const d1SupportCaseIds = step.support_cases.map((entry) => entry.case_id);
    const d2VariantIds = step.variants.map((entry) => entry.id);

    rawStepD2CaseRefs += d2CaseIds.length;
    for (const id of d2CaseIds) distinctSet.add(id);
    for (const id of d1SupportCaseIds) d1SupportSet.add(id);
    for (const id of d2VariantIds) d2VariantSet.add(id);

    const additionalD2CaseIds = d2CaseIds.filter((id) => {
      if (reusesBookingReceiptFromStep !== null) {
        return !seenBookingReceiptCases.has(id);
      }
      if (step.checks.includes("booking_receipt")) {
        seenBookingReceiptCases.add(id);
      }
      return true;
    });

    return {
      order: step.order,
      id: step.id,
      d2CaseIds,
      additionalD2CaseIds,
      reusesBookingReceiptFromStep,
      d1SupportCaseIds,
      d2VariantIds,
      caseClassifications: Object.fromEntries(
        d2CaseIds.map((id) => [id, inspectSipCase(id, provider)]),
      ),
      liveAuthorized: false,
      livePasses: 0,
      reservable: false,
    };
  });

  const distinctD2CaseIds = [...distinctSet];
  const cases = distinctD2CaseIds.map((id) =>
    inspectSipCaseDetail(id, provider),
  );
  const referencePricedSmokeCaseIds = cases
    .filter((entry) => entry.classification.referenceSeconds)
    .map((entry) => entry.caseId);

  return {
    ok: true,
    liveAuthorized: false,
    livePasses: 0,
    reservable: false,
    provider,
    stepCount: steps.length,
    rawStepD2CaseRefs,
    distinctD2CaseIds,
    singleBookingReceiptCase: "VA-B01",
    singleBookingReceiptSteps: [2, 3],
    d1SupportCaseIds: [...d1SupportSet],
    d2VariantIds: [...d2VariantSet],
    referencePricedSmokeCaseIds,
    reservableSmokeCaseIds: [],
    byReason: countByReason(cases),
    steps,
    cases,
  };
}

export function classifySipCatalog(provider) {
  if (!providers.has(provider)) {
    return { ok: false, ...refuse("unknown_case_or_provider") };
  }
  const cases = catalogue.map((row) =>
    inspectSipCaseDetail(row.case_id, provider),
  );
  const d2Cases = cases.filter((entry) => entry.d2);
  const smoke = summarizeSipSmoke(provider);
  return {
    ok: true,
    liveAuthorized: false,
    livePasses: 0,
    reservable: false,
    provider,
    specSha256: sipBudgetSpecSha256,
    pricingSha256,
    fixtureSha256,
    counts: {
      totalCases: cases.length,
      d2Cases: d2Cases.length,
      nonD2Cases: cases.length - d2Cases.length,
      referencePricedCases: d2Cases.filter(
        (entry) => entry.classification.referenceSeconds,
      ).length,
      reservableCases: 0,
      smokeSteps: smoke.stepCount,
      distinctSmokeD2Cases: smoke.distinctD2CaseIds.length,
      smokeReferencePricedCases: smoke.referencePricedSmokeCaseIds.length,
      byReason: countByReason(cases),
      d2ByReason: countByReason(d2Cases),
    },
    cases,
    d2Cases,
    smoke,
  };
}

function verifySipControlBinding(request, control, sipControl) {
  if (sipControl === undefined || sipControl === null) {
    return { ok: false, reason: "missing_sip_controller_binding" };
  }
  try {
    sipControlShape(sipControl, "sipControl");
  } catch {
    return {
      ok: false,
      reason: "invalid_sip_controller_binding",
    };
  }
  const {
    specArtifact,
    stagedSpecBytes,
    bindingReceipt,
    bindingArtifact,
    stagedBindingBytes,
  } = sipControl;

  if (
    specArtifact.sha256 !== sipBudgetSpecSha256 ||
    bindingReceipt.specSha256 !== sipBudgetSpecSha256
  ) {
    return { ok: false, reason: "sip_spec_digest_mismatch" };
  }
  try {
    verifyArtifactBytes(specArtifact, stagedSpecBytes);
  } catch {
    return { ok: false, reason: "sip_spec_digest_mismatch" };
  }

  if (bindingArtifact.sha256 !== manifestSha256(bindingReceipt)) {
    return { ok: false, reason: "sip_binding_digest_mismatch" };
  }
  try {
    verifyArtifactBytes(bindingArtifact, stagedBindingBytes);
  } catch {
    return { ok: false, reason: "sip_binding_digest_mismatch" };
  }

  const run = request.provider.run;
  const runSha256 = manifestSha256(run);
  if (
    bindingReceipt.runSha256 !== runSha256 ||
    bindingReceipt.authorizationSha256 !==
      control.approval.authorizationSha256 ||
    bindingReceipt.authorizationSha256 !==
      control.hosted.provider.executionAuthorization.sha256 ||
    bindingReceipt.approverIdHash !== control.approval.approverIdHash ||
    bindingReceipt.pricingSha256 !== pricingSha256 ||
    bindingReceipt.pricingSha256 !== run.scope.pricingSha256
  ) {
    return { ok: false, reason: "sip_binding_scope_mismatch" };
  }

  const { readonlyProbe, probeSessions } = bindingReceipt;
  if (
    !(
      (readonlyProbe === "none" && probeSessions === 0) ||
      (readonlyProbe === "separate_probe" && probeSessions === 1)
    )
  ) {
    return { ok: false, reason: "invalid_sip_controller_binding" };
  }

  if (!isPricedProfile(run.scope)) {
    return { ok: false, reason: "budget_unverified" };
  }

  return {
    ok: true,
    runSha256,
    readonlyProbe,
    probeSessions,
    sipBindingSha256: bindingArtifact.sha256,
  };
}

function projectSipRun(checked, request, readonlyProbe) {
  const { cases, scope } = request.provider.run;
  const lines = cases.map((id) => inspectSipCase(id, scope.provider));
  const unavailable = lines.find((line) => !line.referenceSeconds);
  if (unavailable) return refuse(unavailable.reason);
  const count = lines.reduce((n, row) => n + row.referenceSeconds.length, 0);
  if (count !== checked.sessions) return refuse("case_session_mismatch");

  if (readonlyProbe === "none") {
    return {
      ...refuse("sip_limits_unverified"),
      runSha256: manifestSha256(request.provider.run),
      caseSessions: count,
      probeSessions: 0,
      projectedSessions: count,
      projectedUsdMicros: checked.reservedUsdMicros,
      shortfallUsdMicros: 0,
      additionalSessionsRequired: 0,
      boundStatus: "sip_limits_unverified",
    };
  }

  const projection = previewBudgetWithReadonlyProbe(cases, scope.provider);
  if (projection.reason) return refuse(projection.reason);
  const { sessions, usdMicros } = projection;
  if (
    sessions !== count + 1 ||
    sessions > EXECUTION_ENVELOPE.maxTotalProviderSessions ||
    !Number.isSafeInteger(usdMicros) ||
    usdMicros <= checked.reservedUsdMicros
  )
    return refuse("projection_unverified");
  const shortfall = Math.max(0, usdMicros - checked.holdUsdMicros);
  return {
    ...refuse(
      shortfall ? "readonly_probe_over_ceiling" : "readonly_probe_not_covered",
    ),
    runSha256: manifestSha256(request.provider.run),
    caseSessions: count,
    probeSessions: 1,
    projectedSessions: sessions,
    projectedUsdMicros: usdMicros,
    shortfallUsdMicros: shortfall,
    additionalSessionsRequired: sessions - checked.sessions,
    boundStatus: "sip_limits_unverified",
  };
}

// request/control are the unchanged D2 CI objects, not caller-provided counts,
// prior spend, prices or provider overrides. The old controller remains the
// sole validator. An approved amount is not permission for one more call.
export function inspectSipWithReadonlyProbe(request, control) {
  const checked = preflightApprovedD2(request, control);
  if (!checked.ok) return refuse(checked.reason);
  if (checked.profile !== LIVE) return refuse("not_live_profile");
  return projectSipRun(checked, request, "separate_probe");
}

// Independent controller-bound SIP preflight. Requires both the unchanged D2
// CI control tuple and an independent sipControl artifact pinned to
// SIP_BUDGET_SPEC, the exact run, approval digest, approver, and rate card.
// Always returns liveAuthorized: false, livePasses: 0, reservable: false.
export function preflightSipBudget(request, control, sipControl) {
  const checked = preflightApprovedD2(request, control);
  if (!checked.ok) return refuse(checked.reason);
  if (checked.profile !== LIVE) return refuse("not_live_profile");

  const binding = verifySipControlBinding(request, control, sipControl);
  if (!binding.ok) return refuse(binding.reason);

  const projected = projectSipRun(checked, request, binding.readonlyProbe);
  if (!projected.runSha256) return projected;
  return {
    ...projected,
    sipSpecSha256: sipBudgetSpecSha256,
    sipBindingSha256: binding.sipBindingSha256,
    readonlyProbe: binding.readonlyProbe,
    remainingAfterHoldUsdMicros: checked.remainingUsdMicros,
  };
}
