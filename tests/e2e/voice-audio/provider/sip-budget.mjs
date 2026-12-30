// Offline comparison, catalog classification, and independent controller-bound
// SIP preflight for VOICE-E2E-LIVE-PROVIDER-001-DEV-7.
//
// Keeps the legacy D2 authorization preflight (preflightProvider /
// preflightApprovedD2 / inspectSipWithReadonlyProbe) completely unchanged.
// preflightSipBudget performs its own full D2 governance check WITHOUT
// invoking legacy reserveRunBudget or the 7-case #3752 whitelist, then
// validates an independent controller-bound SIP execution plan and prices it
// through the shared estimateBoundedWorkloadBudget formula.
//
// Nothing here issues an approval, a hold, or live credit.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { preflightApprovedD2 } from "../ci/d2-approval.mjs";
import {
  EvidenceError,
  LIVE,
  bool,
  caseId as caseIdValidator,
  check,
  commitSha,
  controlledArtifact,
  digestBytes,
  fixtureSha256,
  hash,
  integer,
  list,
  manifestBytes,
  manifestSha256,
  nat,
  oneOf,
  positive,
  scopeShape,
  shape,
  slug,
  timestamp,
} from "../evidence/format.mjs";
import { verifyArtifactBytes } from "../evidence/store.mjs";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { OBSERVER_ENV, redirectsIn } from "../compose/native-readonly.mjs";
import { buildSmokePlan } from "../compose/smoke-plan.mjs";
import {
  TRIGGER_CATALOG_VERSION,
  loadTriggers,
  triggerRows,
} from "../scenario/audio-triggers.mjs";
import {
  PINNED_PRICED_PROFILES,
  PRICED_JOB_REGION,
  isPricedProfile,
  pricingSha256,
} from "./preflight.mjs";
import {
  DEV4_POLICY as ARI_LOOPBACK_BOOKING_POLICY,
  DEV5_POLICY as DEV5_CANCEL_CHANGE_POLICY,
} from "./full-booking/policy.mjs";
import {
  CONSERVATIVE_PRICING_SCHEDULE,
  EXECUTION_ENVELOPE,
  MAX_DISPATCH_BUDGET_USD,
  estimateBoundedWorkloadBudget,
  plannedProviderSessionDurationsForCase,
  previewBudgetWithReadonlyProbe,
  reserveRunBudget,
  scanObjectForDeniedPatterns,
} from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { PREPARED_CASE_IDS } from "../../../../tools/voice-d2-live-provider/prepared-case-requirements.mjs";

const CONFIRMATION_INPUT_MAX_SECONDS = 8; // native-voice-route.ts:262
// One connection and the Worker's two reconnects (maxReconnectsPerCall).
const SIP_PROBE_PRICED_SESSIONS = 3;
const SIP_BUDGET_TASK_ID = "VOICE-E2E-LIVE-PROVIDER-001-DEV-7";
const TOTAL_CAP_USD_MICROS = 20_000_000;
const PER_RUN_CAP_USD_MICROS = Math.round(MAX_DISPATCH_BUDGET_USD * 1_000_000);
const MAX_READBACK_AGE_SECONDS = 300;
const RECEIPT_REUSE_PATTERN = /^same_booking_receipt_as_step_([1-9]\d*)$/u;
const REFUSED = "refused";
const demand = (condition, reason) => check(condition, REFUSED, reason);

const approved = JSON.parse(
  readFileSync(new URL("../ci/d2-approval.json", import.meta.url), "utf8"),
);
const cases86 = JSON.parse(
  readFileSync(
    new URL(
      "../../../fixtures/voice-customer-service/cases-86.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const rawSpecById = new Map(cases86.cases.map((row) => [row.case_id, row]));

const rawAudioManifestBytes = readFileSync(
  new URL("../../../fixtures/voice-audio-e2e/manifest.json", import.meta.url),
);
const audioManifestSha256 = digestBytes(rawAudioManifestBytes);
const audioManifest = JSON.parse(rawAudioManifestBytes.toString("utf8"));
const audioClipsByCase = new Map();
for (const utterance of audioManifest.utterances ?? []) {
  const transcoded = utterance?.transcoded;
  if (!utterance?.case_id || !utterance?.turn_id || !transcoded) continue;
  let byTurn = audioClipsByCase.get(utterance.case_id);
  if (!byTurn) {
    byTurn = new Map();
    audioClipsByCase.set(utterance.case_id, byTurn);
  }
  byTurn.set(utterance.turn_id, {
    turnId: utterance.turn_id,
    sha256: transcoded.sha256,
    durationMs: transcoded.duration_ms,
    location: transcoded.location,
  });
}

function clipSpec(caseId, turnId) {
  const clip = audioClipsByCase.get(caseId)?.get(turnId);
  if (!clip) {
    throw new Error(`missing_audio_manifest_clip:${caseId}:${turnId}`);
  }
  return { ...clip };
}

const STANDARD_ROLES_READONLY = (extra = {}) => ({
  conversation: {
    min: 1,
    max: 1,
    minDurationSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
  },
  reconnect: {
    min: 2,
    max: 2,
    minDurationSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
  },
  confirmation_or_transcription: {
    min: 0,
    max: 0,
    minDurationSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
  },
  recording_consent: {
    min: 0,
    max: 0,
    minDurationSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
    allowedModes: ["disabled_or_dtmf_only"],
  },
  ...extra,
});

const b01Clip1 = clipSpec("VA-B01", "utt_b01_01");
const b01Clip2 = clipSpec("VA-B01", "utt_b01_02");
const r05Clip1 = clipSpec("VA-R05", "utt_r05_01");

// Authoritative per-case / per-provider synthetic bound contracts backed by
// verified repository interfaces or pinned execution policies. Cases without
// an entry here (including VA-A01, VA-B06, VA-C07/G08/G11, Gemini VA-R01/R05,
// and all 65 missing_session_plan cases) can never obtain ok=true from
// preflightSipBudget, even if a caller declares verified_hard_bound and
// supplies a self-consistent bindingReceipt.
const SIP_CASE_BOUND_CONTRACTS = deepFreeze({
  "VA-B01": {
    allowedProviders: ["gemini_live", "openai_realtime"],
    interfaceAnchor: "tests/e2e/voice-audio/compose/drive-call.mjs#runBooking",
    roles: {
      conversation: {
        min: 1,
        max: 1,
        minDurationSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
      },
      reconnect: {
        min: 2,
        max: 2,
        minDurationSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
      },
      confirmation_or_transcription: {
        min: 1,
        max: 4,
        minDurationSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
      },
      recording_consent: {
        min: 0,
        max: 0,
        minDurationSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
        allowedModes: ["disabled_or_dtmf_only"],
      },
    },
    requiredAudioClips: [
      { role: "conversation", ...b01Clip1 },
      { role: "confirmation_or_transcription", ...b01Clip2 },
    ],
    requiresGeoQuota: true,
    requiresSingleBookingReceipt: { createdAtStep: 2, reusedAtSteps: [3] },
    requiredEvidenceRefs: [
      "repo:tests/e2e/voice-audio/compose/drive-call.mjs#runBooking",
      `audio:VA-B01:utt_b01_01:${b01Clip1.sha256}`,
      `audio:VA-B01:utt_b01_02:${b01Clip2.sha256}`,
      "repo:apps/voice-media-worker/src/server/native-provider-recovery.ts#BACKOFF_MS",
      "repo:apps/voice-media-worker/src/server/native-voice-route.ts#MAX_CONFIRMATION_FAILURES",
      "repo:apps/voice-media-worker/src/server/pbx-recording-consent.ts#disabled_or_dtmf_only",
    ],
  },
  "VA-R03": {
    allowedProviders: ["gemini_live", "openai_realtime"],
    interfaceAnchor:
      "tools/voice-d2-live-provider/same-turn-results.mjs#evaluateSameTurnResults",
    roles: STANDARD_ROLES_READONLY(),
    requiredAudioClips: [],
    requiresGeoQuota: false,
    exactReadonlyTools: ["get_booking", "search_service_knowledge"],
    requiredEvidenceRefs: [
      "repo:tools/voice-d2-live-provider/budget-and-privacy.mjs#plannedProviderSessionDurationsForCase:VA-R03",
      "repo:tools/voice-d2-live-provider/same-turn-results.mjs#evaluateSameTurnResults",
      `fixture:cases-86.json#VA-R03:${fixtureSha256}`,
    ],
  },
  "VA-R06": {
    allowedProviders: ["gemini_live", "openai_realtime"],
    interfaceAnchor: "tools/voice-d2-live-provider/job-runner.mjs#VA-R06",
    roles: {
      conversation: {
        min: 1,
        max: 1,
        minDurationSeconds:
          EXECUTION_ENVELOPE.vaR06ConversationSessionMaxSeconds,
      },
      reconnect: {
        min: 2,
        max: 2,
        minDurationSeconds:
          EXECUTION_ENVELOPE.vaR06ConversationSessionMaxSeconds,
      },
      confirmation_or_transcription: {
        min: 3,
        max: 4,
        minDurationSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
      },
      recording_consent: {
        min: 0,
        max: 0,
        minDurationSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
        allowedModes: ["disabled_or_dtmf_only"],
      },
    },
    requiredAudioClips: [],
    requiresGeoQuota: false,
    requiredEvidenceRefs: [
      "repo:tools/voice-d2-live-provider/budget-and-privacy.mjs#plannedProviderSessionDurationsForCase:VA-R06",
      "repo:tools/voice-d2-live-provider/job-runner.mjs#VA-R06",
      `fixture:cases-86.json#VA-R06:${fixtureSha256}`,
    ],
  },
  "VA-R05": {
    allowedProviders: ["openai_realtime"],
    interfaceAnchor:
      "tools/voice-d2-live-provider/r05-pending-fixture.mjs#checkR05Readiness",
    roles: {
      conversation: {
        min: 1,
        max: 1,
        minDurationSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
      },
      reconnect: {
        min: 2,
        max: 2,
        minDurationSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
      },
      confirmation_or_transcription: {
        min: 5,
        max: 5,
        minDurationSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
      },
      recording_consent: {
        min: 0,
        max: 0,
        minDurationSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
        allowedModes: ["disabled_or_dtmf_only"],
      },
    },
    requiredAudioClips: [{ role: "conversation", ...r05Clip1 }],
    requiresGeoQuota: false,
    requiredEvidenceRefs: [
      "repo:tools/voice-d2-live-provider/budget-and-privacy.mjs#plannedProviderSessionDurationsForCase:VA-R05:openai_realtime",
      "repo:tools/voice-d2-live-provider/r05-pending-fixture.mjs#checkR05Readiness",
      `audio:VA-R05:utt_r05_01:${r05Clip1.sha256}`,
    ],
  },
  "VA-R01": {
    allowedProviders: ["openai_realtime"],
    interfaceAnchor:
      "tools/voice-d2-live-provider/scenario-evaluator.mjs#VA-R01",
    roles: STANDARD_ROLES_READONLY(),
    requiredAudioClips: [],
    requiresGeoQuota: false,
    requiredEvidenceRefs: [
      "repo:tools/voice-d2-live-provider/budget-and-privacy.mjs#plannedProviderSessionDurationsForCase:VA-R01:openai_realtime",
      "repo:tools/voice-d2-live-provider/scenario-evaluator.mjs#VA-R01",
    ],
  },
  "VA-A02": {
    allowedProviders: ["gemini_live", "openai_realtime"],
    interfaceAnchor:
      "tools/voice-d2-live-provider/scenario-evaluator.mjs#VA-A02",
    roles: STANDARD_ROLES_READONLY(),
    requiredAudioClips: [],
    requiresGeoQuota: false,
    requiredEvidenceRefs: [
      "repo:tools/voice-d2-live-provider/budget-and-privacy.mjs#plannedProviderSessionDurationsForCase:VA-A02",
      "repo:tools/voice-d2-live-provider/scenario-evaluator.mjs#VA-A02",
    ],
  },
  "VA-A04": {
    allowedProviders: ["gemini_live", "openai_realtime"],
    interfaceAnchor:
      "tools/voice-d2-live-provider/scenario-evaluator.mjs#VA-A04",
    roles: STANDARD_ROLES_READONLY(),
    requiredAudioClips: [],
    requiresGeoQuota: false,
    requiredEvidenceRefs: [
      "repo:tools/voice-d2-live-provider/budget-and-privacy.mjs#plannedProviderSessionDurationsForCase:VA-A04",
      "repo:tools/voice-d2-live-provider/scenario-evaluator.mjs#VA-A04",
    ],
  },
  "VA-A05": {
    allowedProviders: ["gemini_live", "openai_realtime"],
    interfaceAnchor:
      "tools/voice-d2-live-provider/scenario-evaluator.mjs#VA-A05",
    roles: STANDARD_ROLES_READONLY(),
    requiredAudioClips: [],
    requiresGeoQuota: false,
    requiredEvidenceRefs: [
      "repo:tools/voice-d2-live-provider/budget-and-privacy.mjs#plannedProviderSessionDurationsForCase:VA-A05",
      "repo:tools/voice-d2-live-provider/scenario-evaluator.mjs#VA-A05",
    ],
  },
});

export function syntheticSipBoundContractForCase(caseId, provider) {
  if (
    !providers.has(provider) ||
    !Object.hasOwn(SIP_CASE_BOUND_CONTRACTS, caseId)
  ) {
    return null;
  }
  const contract = SIP_CASE_BOUND_CONTRACTS[caseId];
  return contract.allowedProviders.includes(provider) ? contract : null;
}

const caseMap = loadCaseMap();
const catalogue = caseMap.cases;
const smokePlan = buildSmokePlan(caseMap);
const byId = new Map(catalogue.map((row) => [row.case_id, row]));
const d2CasesSet = new Set(
  catalogue
    .filter((row) => row.prerequisites.d2?.profile === LIVE)
    .map((row) => row.case_id),
);
const providers = new Set(["gemini_live", "openai_realtime"]);

// Load the official SCENARIO audio trigger plan once with an empty env so
// ambient environment variables can never affect offline classification.
const triggerManifestSha256 = digestBytes(
  readFileSync(
    new URL("../scenario/trigger-audio/manifest.json", import.meta.url),
  ),
);
const triggerLibrary = await loadTriggers({ env: {} });
const triggerPlaybackAssetShas = new Set(
  triggerLibrary.playbackAssets.map((asset) => asset.transcoded.sha256),
);
const NO_SCENARIO_AUDIO_TRIGGER_STATUS = deepFreeze({
  required: false,
  catalogVersion: TRIGGER_CATALOG_VERSION,
  transportOnly: null,
  materialReady: null,
  wiredToSipExecution: null,
  turnsTotal: 0,
  readyTurns: 0,
  detourRequired: false,
  detourReady: null,
  missingRoles: [],
});
function isTriggerRoleReady(rolePlan) {
  return Boolean(
    rolePlan &&
    rolePlan.recognisable === true &&
    typeof rolePlan.pcmu_sha256 === "string" &&
    rolePlan.media?.transcoded_sha256 === rolePlan.pcmu_sha256 &&
    triggerPlaybackAssetShas.has(rolePlan.pcmu_sha256),
  );
}
const scenarioAudioTriggerStatusByCase = new Map();
for (const row of triggerRows(caseMap)) {
  if (row.kind !== "case") continue;
  const plan = await triggerLibrary.prepare(row.id, { transportOnly: false });
  const turnsTotal = plan.turns.length;
  const readyTurns = plan.turns.filter(isTriggerRoleReady).length;
  const detourRequired = Boolean(plan.detour);
  const detourReady = plan.detour ? isTriggerRoleReady(plan.detour) : null;
  const missingRoles = plan.missing.map(({ role, reason }) => ({
    role,
    reason,
  }));
  const materialReady =
    !plan.transport_only &&
    missingRoles.length === 0 &&
    readyTurns === turnsTotal &&
    (!detourRequired || detourReady === true);
  scenarioAudioTriggerStatusByCase.set(
    row.id,
    deepFreeze({
      required: true,
      catalogVersion: plan.catalog_version,
      transportOnly: plan.transport_only,
      materialReady,
      wiredToSipExecution: false,
      turnsTotal,
      readyTurns,
      detourRequired,
      detourReady,
      missingRoles,
    }),
  );
}

export function scenarioAudioTriggerStatusForCase(caseId) {
  if (!byId.has(caseId)) return null;
  const status =
    scenarioAudioTriggerStatusByCase.get(caseId) ??
    NO_SCENARIO_AUDIO_TRIGGER_STATUS;
  return {
    ...status,
    missingRoles: status.missingRoles.map((entry) => ({ ...entry })),
  };
}

function scenarioAudioTriggerConditions(triggerStatus) {
  if (!triggerStatus?.required) return [];
  return [
    ...(!triggerStatus.materialReady ? ["scenario_audio_trigger_missing"] : []),
    ...(!triggerStatus.wiredToSipExecution
      ? ["scenario_audio_trigger_not_wired_to_sip"]
      : []),
  ];
}

const refuse = (reason, extra = {}) => ({
  ok: false,
  liveAuthorized: false,
  livePasses: 0,
  reservable: false,
  reason,
  ...extra,
});

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const ariLoopbackPerCallConnections =
  ARI_LOOPBACK_BOOKING_POLICY.maxConnections +
  ARI_LOOPBACK_BOOKING_POLICY.maxConsentConnections;
const dev5PerCallConnections =
  DEV5_CANCEL_CHANGE_POLICY.maxConnections +
  DEV5_CANCEL_CHANGE_POLICY.maxConsentConnections;

export function providerProtocolLimitForCase(caseId, provider) {
  if (caseId === "VA-R01" && provider === "gemini_live") {
    return "provider_protocol_has_no_arguments_delta";
  }
  if (caseId === "VA-R05" && provider === "gemini_live") {
    return "provider_responses_not_named";
  }
  return null;
}

function caseRequiresConfirmation(caseId) {
  if (caseId === "VA-R06") return true;
  // VA-A02 lists all 19 tools purely for tool-registry schema parity checks.
  if (caseId === "VA-A02") return false;
  const spec = rawSpecById.get(caseId);
  return Boolean(
    spec?.reproducible_inputs?.expected_tools?.includes(
      "respond_to_confirmation",
    ),
  );
}

export function workerMinimumFloorForCase(caseId, provider) {
  const row = byId.get(caseId);
  const spec = rawSpecById.get(caseId);
  if (!providers.has(provider) || !row) return null;
  const requiresConfirmation = caseRequiresConfirmation(caseId);
  let minConversationSessions = row.prerequisites.d2?.profile === LIVE ? 1 : 0;
  let minReconnectSessions = 0;
  let minConfirmationOrTranscriptionSessions = requiresConfirmation ? 1 : 0;
  let minConversationDurationSeconds =
    EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds;

  if (caseId === "VA-R06") {
    minConversationSessions = 1;
    minReconnectSessions = 1;
    minConfirmationOrTranscriptionSessions = 3;
    minConversationDurationSeconds =
      EXECUTION_ENVELOPE.vaR06ConversationSessionMaxSeconds;
  } else if (caseId === "VA-R05" && provider === "openai_realtime") {
    minConversationSessions = 1;
    minReconnectSessions = 1;
    minConfirmationOrTranscriptionSessions = 5;
  }

  const requiresDualReadonlyTools = caseId === "VA-R03";
  const contract = syntheticSipBoundContractForCase(caseId, provider);
  return {
    minConversationSessions,
    minReconnectSessions,
    maxWorkerReconnects: 2,
    minConfirmationOrTranscriptionSessions,
    minConversationDurationSeconds,
    minReconnectDurationSeconds:
      caseId === "VA-R06"
        ? EXECUTION_ENVELOPE.vaR06ConversationSessionMaxSeconds
        : EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
    minConfirmationOrTranscriptionDurationSeconds:
      EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
    minRecordingConsentDurationSeconds:
      EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
    dtmfOrDisabledConsentSessions: 0,
    minSpokenConsentSessions: 2,
    spokenConsentBoundedInWorker: false,
    requiresGeoQuota: Boolean(row.prerequisites.geo),
    requiresPreparedQuota: PREPARED_CASE_IDS.includes(caseId),
    requiresDualReadonlyTools,
    expectedDualReadonlyTools: requiresDualReadonlyTools
      ? [...(spec?.reproducible_inputs?.expected_tools ?? [])]
      : null,
    separateFromL02Probe: requiresDualReadonlyTools,
    singleBookingReceiptSteps: caseId === "VA-B01" ? [2, 3] : null,
    requiredAudioClips: contract
      ? contract.requiredAudioClips.map((clip) => ({ ...clip }))
      : [],
  };
}

export const SIP_BUDGET_SPEC = deepFreeze({
  version: 4,
  specId: "voice-sip-budget-v4",
  taskId: SIP_BUDGET_TASK_ID,
  pricingVersion: CONSERVATIVE_PRICING_SCHEDULE.pricing_version,
  pricingSha256,
  audioManifestSha256,
  pricedJobRegion: PRICED_JOB_REGION,
  pinnedProfiles: PINNED_PRICED_PROFILES.map((profile) => ({ ...profile })),
  perRunCapUsdMicros: PER_RUN_CAP_USD_MICROS,
  totalCapUsdMicros: TOTAL_CAP_USD_MICROS,
  maxTotalProviderSessions: EXECUTION_ENVELOPE.maxTotalProviderSessions,
  taskTimeoutSeconds: EXECUTION_ENVELOPE.taskTimeoutSeconds,
  jobVcpu: 1,
  providerOutputPolicy: {
    workerTruncatesProviderOutput: false,
    callbackBoundAllowed: false,
    requirePerConnectionPlanProof: true,
    maxVerifiedSecondsPerConnection: 600,
    specFloorOutputSecondsPerUnit: Math.max(
      EXECUTION_ENVELOPE.perCaseProviderOutputAudioMaxSeconds,
      EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
    ),
    formatsByProviderAndRole: {
      gemini_live: {
        conversation: {
          formatId: "gemini_pcm16_24000",
          wireMimeType: "audio/pcm;rate=24000",
          bytesPerSecond: 48000,
          bytesPerSample: 2,
          producesAudioOutput: true,
          source:
            "apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts:26,605,709-710",
        },
        reconnect: {
          formatId: "gemini_pcm16_24000",
          wireMimeType: "audio/pcm;rate=24000",
          bytesPerSecond: 48000,
          bytesPerSample: 2,
          producesAudioOutput: true,
          source:
            "apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts:26,605,709-710",
        },
        confirmation_or_transcription: {
          formatId: "gemini_pcm16_24000",
          wireMimeType: "audio/pcm;rate=24000",
          bytesPerSecond: 48000,
          bytesPerSample: 2,
          producesAudioOutput: true,
          source:
            "apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts:26,367-373,605,709-710",
        },
        recording_consent: {
          formatId: "gemini_pcm16_24000",
          wireMimeType: "audio/pcm;rate=24000",
          bytesPerSecond: 48000,
          bytesPerSample: 2,
          producesAudioOutput: true,
          source:
            "apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts:26,605,709-710",
        },
        probe: {
          formatId: "gemini_pcm16_24000",
          wireMimeType: "audio/pcm;rate=24000",
          bytesPerSecond: 48000,
          bytesPerSample: 2,
          producesAudioOutput: true,
          source:
            "apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts:26,605,709-710",
        },
      },
      openai_realtime: {
        conversation: {
          formatId: "openai_g711_ulaw_8000",
          wireMimeType: "audio/pcmu",
          bytesPerSecond: 8000,
          bytesPerSample: 1,
          producesAudioOutput: true,
          source:
            "apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts:65,361;apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts:126-134,338,1233-1243;apps/voice-media-worker/src/providers/native-voice/types.ts:370",
        },
        reconnect: {
          formatId: "openai_g711_ulaw_8000",
          wireMimeType: "audio/pcmu",
          bytesPerSecond: 8000,
          bytesPerSample: 1,
          producesAudioOutput: true,
          source:
            "apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts:65,361;apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts:126-134,338,1233-1243;apps/voice-media-worker/src/providers/native-voice/types.ts:370",
        },
        confirmation_or_transcription: {
          formatId: "openai_transcription_only",
          wireMimeType: "none",
          inputWireMimeType: "audio/pcmu",
          bytesPerSecond: 0,
          bytesPerSample: 0,
          producesAudioOutput: false,
          maxTranscriptChars: 500,
          transcriptTimeoutMs: 6000,
          source:
            "apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts:794-807,831;apps/voice-media-worker/src/providers/native-voice/openai-answer-transcript.ts:8-9,16,81-98",
        },
        recording_consent: {
          formatId: "openai_g711_ulaw_8000",
          wireMimeType: "audio/pcmu",
          bytesPerSecond: 8000,
          bytesPerSample: 1,
          producesAudioOutput: true,
          source:
            "apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts:65,361;apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts:126-134,338,1233-1243;apps/voice-media-worker/src/providers/native-voice/types.ts:370",
        },
        probe: {
          formatId: "openai_g711_ulaw_8000",
          wireMimeType: "audio/pcmu",
          bytesPerSecond: 8000,
          bytesPerSample: 1,
          producesAudioOutput: true,
          source:
            "apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts:65,361;apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts:126-134,338,1233-1243;apps/voice-media-worker/src/providers/native-voice/types.ts:370",
        },
      },
    },
  },
  jobMemoryGib: 1,
  computeEnvelopeFloors: {
    jobMaxSeconds: EXECUTION_ENVELOPE.taskTimeoutSeconds,
    jobVcpu: 1,
    jobMemoryGib: 1,
  },
  sessionDurationFloors: {
    standardSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
    vaR06ConversationSeconds:
      EXECUTION_ENVELOPE.vaR06ConversationSessionMaxSeconds,
    vaR06ReconnectSeconds:
      EXECUTION_ENVELOPE.vaR06ConversationSessionMaxSeconds,
    confirmationOrTranscriptionSeconds:
      EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
    recordingConsentSeconds:
      EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
  },
  supportedSyntheticCaseContracts: SIP_CASE_BOUND_CONTRACTS,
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
    // One connection plus the Worker's two reconnects (native-provider-recovery
    // maxReconnectsPerCall): the probe has no pre-call truncation, so every
    // connection it may open is priced at the full session length.
    probeSessions: 3,
    probeSessionMaxSeconds: EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
    probeTtsAllowanceCases: 1,
    pricesComputeTwice: false,
  },
  workerRuntimeBounds: {
    recovery: {
      source: "apps/voice-media-worker/src/server/native-provider-recovery.ts",
      lines: [57, 1436, 1770],
      backoffMs: [250, 500],
      maxReconnectsPerCall: 2,
      attemptTimeoutMs: 15_000,
    },
    confirmationDecision: {
      sources: [
        "apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts:351-456",
        "apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts:770-838",
        "apps/voice-media-worker/src/providers/native-voice/openai-answer-transcript.ts:8,20-117",
        "apps/voice-media-worker/src/server/native-voice-route.ts:262,460,2309-2314",
      ],
      extraConnectionPerAttemptBothProviders: 1,
      maxConfirmationFailuresPerProposal: 3,
      maxConfirmationInputSeconds: 8,
      geminiDecisionTimeoutMs: 10_000,
      openaiTranscriptTimeoutMs: 6_000,
    },
    recordingConsent: {
      sources: [
        "apps/voice-media-worker/src/server.ts:221-242",
        "apps/voice-media-worker/src/server/pbx-recording-consent.ts:25-27,360-400",
        "apps/voice-media-worker/src/server/native-voice-route.ts:4276-4660",
      ],
      noticeTimeoutMs: 20_000,
      answerTimeoutMs: 12_000,
      decisionTimeoutMs: 10_000,
      minSpokenConsentSessions: 2,
      dtmfOrDisabledSessions: 0,
      spokenAttemptCountBoundedInWorker: false,
    },
    composeReadonlyCanary: {
      sources: [
        "tests/e2e/voice-audio/compose/native-worker-stage.mjs:73,345",
        "tests/e2e/voice-audio/compose/native-readonly.mjs:397-399,649,770-771",
      ],
      canaryCaseId: "VA-L02",
      canaryTurnId: "utt_l02_02",
      expectedTool: "search_service_knowledge",
      sessions: 1,
      maxReconnects: 2,
      pricedProbeSessions: 3,
      satisfiesVaL02: false,
      satisfiesVaR03: false,
      bookAndDispatchBlocked: true,
    },
    composeBookingDriver: {
      sources: ["tests/e2e/voice-audio/compose/drive-call.mjs:448,862,1158"],
      peerModeOnly: true,
      liveProviderBookingWired: false,
      step2CaseId: "VA-B01",
      step3ReusesStep2Receipt: true,
      step3AdditionalSessions: 0,
    },
  },
  providerProtocolLimits: {
    gemini_live: {
      "VA-R01": {
        reason: "provider_protocol_has_no_arguments_delta",
        sources: [
          "tests/e2e/voice-audio/case-map/case-map.mjs:455-458",
          "tools/voice-d2-live-provider/job-runner.mjs:1829",
          "tools/voice-d2-live-provider/scenario-evaluator.mjs:2015-2026",
        ],
      },
      "VA-R05": {
        reason: "provider_responses_not_named",
        sources: ["tools/voice-d2-live-provider/r05-pending-fixture.mjs:473"],
      },
    },
    openai_realtime: {},
  },
  perCasePlanMinimumFloors: {
    maxWorkerReconnects: 2,
    audioInputMaxSecondsPerUnit:
      EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds,
    audioOutputMaxSecondsPerUnit: Math.max(
      EXECUTION_ENVELOPE.perCaseProviderOutputAudioMaxSeconds,
      EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
    ),
    maxContextTextTokensPerSession:
      CONSERVATIVE_PRICING_SCHEDULE.gemini_live_max_context_text_tokens_per_session,
    ttsCharsPerCase: CONSERVATIVE_PRICING_SCHEDULE.cloud_tts_max_chars_per_case,
    dtmfOrDisabledConsentSessions: 0,
    minSpokenConsentSessions: 2,
    vaR06ConversationDurationSeconds:
      EXECUTION_ENVELOPE.vaR06ConversationSessionMaxSeconds,
    vaR06ConfirmationSessions: 3,
    vaR06ReconnectSessions: 1,
    vaR05OpenAiTranscriptionSessions: 5,
    vaR05OpenAiReconnectSessions: 1,
    vaB01SingleBookingReceiptSteps: [2, 3],
    vaR03DualReadonlyTools: ["get_booking", "search_service_knowledge"],
  },
  nonTransferablePolicies: {
    ariLoopbackBooking: {
      mediaPath: ARI_LOOPBACK_BOOKING_POLICY.mediaPath,
      provider: ARI_LOOPBACK_BOOKING_POLICY.provider,
      cases: [...ARI_LOOPBACK_BOOKING_POLICY.cases],
      maxCallsPerRun: ARI_LOOPBACK_BOOKING_POLICY.maxCallsPerRun,
      maxTurns: ARI_LOOPBACK_BOOKING_POLICY.maxTurns,
      maxCallMs: ARI_LOOPBACK_BOOKING_POLICY.maxCallMs,
      dialogueConnections: ARI_LOOPBACK_BOOKING_POLICY.dialogueConnections,
      maxRepeatedAnswers: ARI_LOOPBACK_BOOKING_POLICY.maxRepeatedAnswers,
      maxReadbackCorrections:
        ARI_LOOPBACK_BOOKING_POLICY.maxReadbackCorrections,
      maxConfirmationConnections:
        ARI_LOOPBACK_BOOKING_POLICY.maxConfirmationConnections,
      maxConsentConnections: ARI_LOOPBACK_BOOKING_POLICY.maxConsentConnections,
      perCallConnections: ariLoopbackPerCallConnections,
      pairConnections:
        ariLoopbackPerCallConnections *
        ARI_LOOPBACK_BOOKING_POLICY.cases.length,
      taskMaxBudgetUsdMicros:
        ARI_LOOPBACK_BOOKING_POLICY.taskMaxBudgetUsdMicros,
      transferableToSip: ARI_LOOPBACK_BOOKING_POLICY.transferableToSip,
    },
    dev5CancelChangePolicy: {
      commitPrefix: "08548de79170",
      mediaPath: DEV5_CANCEL_CHANGE_POLICY.mediaPath,
      provider: DEV5_CANCEL_CHANGE_POLICY.provider,
      cases: [...DEV5_CANCEL_CHANGE_POLICY.cases],
      maxCallsPerRun: DEV5_CANCEL_CHANGE_POLICY.maxCallsPerRun,
      maxTurns: DEV5_CANCEL_CHANGE_POLICY.maxTurns,
      maxCallMs: DEV5_CANCEL_CHANGE_POLICY.maxCallMs,
      dialogueConnections: DEV5_CANCEL_CHANGE_POLICY.dialogueConnections,
      maxRepeatedAnswers: DEV5_CANCEL_CHANGE_POLICY.maxRepeatedAnswers,
      maxReadbackCorrections: DEV5_CANCEL_CHANGE_POLICY.maxReadbackCorrections,
      maxConfirmationConnections:
        DEV5_CANCEL_CHANGE_POLICY.maxConfirmationConnections,
      maxConsentConnections: DEV5_CANCEL_CHANGE_POLICY.maxConsentConnections,
      perCallConnections: dev5PerCallConnections,
      taskMaxBudgetUsdMicros: DEV5_CANCEL_CHANGE_POLICY.taskMaxBudgetUsdMicros,
      transferableToSip: DEV5_CANCEL_CHANGE_POLICY.transferableToSip,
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
const nonEmptyString = (value, path) =>
  check(
    typeof value === "string" && value.trim().length > 0 && value.length <= 200,
    path,
    "invalid_string",
  );
const supplied = (value, path) =>
  check(value !== undefined, path, "missing_input");
const isApprover = (user) =>
  user?.login === approved.approver.login && user.id === approved.approver.id;
const runKey = ({ runId, attempt }) => `${runId}/${attempt}`;

// Shapes matching preflight.mjs / hosted-plan.mjs / d2-approval.mjs verbatim so
// independent SIP preflight preserves every governance & authorization gate
// without calling legacy reserveRunBudget or the 7-case #3752 whitelist.
const runShape = shape({
  scope: scopeShape,
  cases: list(caseIdValidator, 1, EXECUTION_ENVELOPE.maxTotalProviderSessions),
  projectIdHash: hash,
  runnerIdHash: hash,
  runtimePrincipalHash: hash,
  dataScope: oneOf("isolated_synthetic"),
  validFrom: timestamp,
  validUntil: timestamp,
});
const providerRequestShape = shape({
  run: runShape,
  output: list(
    shape(
      { caseId: caseIdValidator, trace: controlledArtifact },
      { callIdHash: hash, providerSessionIdHash: hash },
    ),
  ),
});
const providerControllerShape = shape({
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
const hostedRequestShape = shape({
  candidateSha: commitSha,
  profile: oneOf(
    "D1_contract_unit",
    "D1_real_db",
    "media_only_deterministic",
    LIVE,
  ),
  provider: supplied,
});
const hostedControlShape = shape(
  {
    event: oneOf("pull_request", "workflow_dispatch"),
    candidateSha: commitSha,
    checkoutSha: commitSha,
  },
  {
    provider: supplied,
    pricing: supplied,
    artifacts: supplied,
  },
);
const pricingWindowShape = shape({
  sha256: hash,
  validFrom: timestamp,
  validUntil: timestamp,
});
const d2ControlShape = shape({
  hosted: supplied,
  run: shape({ runId: positive, attempt: positive }),
  approval: supplied,
  environment: supplied,
  capabilities: supplied,
  spend: supplied,
});
const approvalShape = shape({
  taskId: oneOf(approved.taskId),
  approverIdHash: hash,
  authorizationSha256: hash,
  history: list(supplied),
});
const environmentShape = shape({ readAt: timestamp, settings: supplied });
const capabilitiesShape = shape(
  Object.fromEntries(approved.excluded.map((name) => [name, oneOf(false)])),
);
const spendShape = shape({
  readAt: timestamp,
  runs: list(
    shape({ runId: positive, attempt: positive }, { recordSha256: hash }),
    1,
  ),
  records: list(
    shape(
      {
        version: oneOf(1),
        taskId: slug,
        runId: positive,
        attempt: positive,
        candidateSha: commitSha,
        reservedUsdMicros: integer(1, approved.perRunUsdMicros),
      },
      { settledUsdMicros: nat, settlementReceipt: controlledArtifact },
    ),
  ),
  receipts: (value, path) =>
    check(value instanceof Map, path, "expected_receipt_map"),
});

function checkFresh(readAt, now, reason) {
  const age = Date.parse(now) - Date.parse(readAt);
  demand(age >= 0 && age <= MAX_READBACK_AGE_SECONDS * 1000, reason);
}

function checkApprovalHistory(history) {
  list(supplied)(history, "history");
  const reviews = history.filter((review) =>
    review.environments.some(({ name }) => name === approved.environment),
  );
  demand(reviews.length > 0, "approval_missing");
  demand(
    reviews.every(({ user }) => isApprover(user)),
    "approver_mismatch",
  );
  demand(
    reviews.every(({ state }) => state === "approved"),
    "approval_missing",
  );
}

function checkEnvironment(environment, now) {
  environmentShape(environment, "environment");
  const { readAt, settings } = environment;
  checkFresh(readAt, now, "environment_stale");
  demand(settings?.name !== undefined, "environment_missing");
  demand(settings.name === approved.environment, "environment_mismatch");
  bool(settings.can_admins_bypass, "environment.can_admins_bypass");
  list(supplied)(settings.protection_rules, "environment.protection_rules");
  const rules = settings.protection_rules.filter(
    ({ type }) => type === "required_reviewers",
  );
  const reviewers = rules.flatMap((rule) => {
    bool(rule.prevent_self_review, "environment.prevent_self_review");
    list(supplied)(rule.reviewers, "environment.reviewers");
    return rule.reviewers;
  });
  demand(reviewers.length > 0, "reviewer_missing");
  demand(
    reviewers.every(
      ({ type, reviewer }) => type === "User" && isApprover(reviewer),
    ),
    "approver_mismatch",
  );
  const limits = [];
  if (settings.can_admins_bypass) limits.push("admins_can_bypass");
  if (!rules.every((rule) => rule.prevent_self_review))
    limits.push("self_review_allowed");
  if (!settings.deployment_branch_policy) limits.push("any_branch_allowed");
  return limits;
}

function recordCost(record, receipts) {
  const { settlementReceipt: receipt, ...settlement } = record;
  const { reservedUsdMicros, settledUsdMicros } = settlement;
  demand(!(settledUsdMicros > reservedUsdMicros), "ledger_overrun");
  const bytes = receipt && receipts.get(receipt.uri);
  if (settledUsdMicros === undefined || bytes === undefined)
    return reservedUsdMicros;
  demand(receipt.sha256 === manifestSha256(settlement), "ledger_altered");
  try {
    verifyArtifactBytes(receipt, bytes);
  } catch {
    demand(false, "ledger_altered");
  }
  return settledUsdMicros;
}

function priorSpend(spend, current, now) {
  spendShape(spend, "spend");
  checkFresh(spend.readAt, now, "ledger_stale");
  const { runs, records, receipts } = spend;
  const listed = new Map(runs.map((run) => [runKey(run), run]));
  demand(listed.size === runs.length, "ledger_duplicate");
  for (const { runId, attempt } of runs) {
    demand(
      attempt === 1 || listed.has(runKey({ runId, attempt: attempt - 1 })),
      "ledger_missing",
    );
  }
  const currentKey = runKey(current);
  demand(listed.has(currentKey), "ledger_missing");

  const recorded = new Map(records.map((record) => [runKey(record), record]));
  demand(
    recorded.size === records.length &&
      !recorded.has(currentKey) &&
      listed.get(currentKey).recordSha256 === undefined,
    "ledger_duplicate",
  );
  for (const [key, record] of recorded) {
    demand(record.taskId === approved.taskId, "ledger_foreign");
    demand(listed.has(key), "ledger_unknown");
  }
  const referenced = new Set(records.map((row) => row.settlementReceipt?.uri));
  for (const uri of receipts.keys())
    demand(referenced.has(uri), "ledger_unknown");

  let spent = 0;
  for (const [key, { recordSha256 }] of listed) {
    if (key === currentKey) continue;
    const record = recorded.get(key);
    demand(record && recordSha256, "ledger_missing");
    demand(recordSha256 === manifestSha256(record), "ledger_altered");
    spent += recordCost(record, receipts);
  }
  return spent;
}

function verifyHostedArtifacts({ run, output }, { provider, artifacts }) {
  const references = [
    provider.executionAuthorization,
    run.scope.pbxModuleManifest,
    ...output.map((row) => row.trace),
  ];
  if (!(artifacts instanceof Map)) return false;
  const expected = new Set(references.map((ref) => ref.uri));
  if (expected.size !== artifacts.size) return false;
  for (const ref of references) {
    verifyArtifactBytes(ref, artifacts.get(ref.uri));
  }
  return true;
}

// Independent governance validator for preflightSipBudget: reproduces every
// authorization, candidate, window, artifact, environment, approver, and
// US$5 / US$20 ledger check without calling legacy reserveRunBudget or the
// 7-case #3752 whitelist.
function verifyD2GovernanceForSip(request, control) {
  let reason = "invalid_request";
  try {
    if (request?.profile !== LIVE) {
      return refuse("not_live_profile");
    }
    hostedRequestShape(request, "request");
    hostedControlShape(control?.hosted, "control.hosted");
    const hosted = control.hosted;
    const { candidateSha } = request;
    if (
      candidateSha === "0".repeat(40) ||
      candidateSha !== hosted.candidateSha ||
      candidateSha !== hosted.checkoutSha
    ) {
      return refuse("candidate_mismatch");
    }
    if (hosted.event === "pull_request") {
      return refuse("invalid_trigger");
    }

    // Provider request + output + authorization checks (without reserveRunBudget).
    if (!scanObjectForDeniedPatterns(request.provider?.output).ok) {
      return refuse("unsafe_output");
    }
    try {
      providerRequestShape(request.provider, "request.provider");
    } catch (error) {
      if (
        error instanceof EvidenceError &&
        error.path.startsWith("request.provider.output")
      ) {
        return refuse("unsafe_output");
      }
      return refuse("invalid_request");
    }
    const { run, output } = request.provider;
    const { scope, cases, validFrom, validUntil } = run;
    if (
      scope.evidenceClass !== LIVE ||
      scope.executionAuthorization ||
      scope.budgetReservation ||
      new Set(cases).size !== cases.length
    ) {
      return refuse("invalid_request");
    }
    if (output.some((record) => !cases.includes(record.caseId))) {
      return refuse("unsafe_output");
    }

    reason = "invalid_authorization";
    providerControllerShape(hosted.provider, "control.hosted.provider");
    const { now, receipt, executionAuthorization } = hosted.provider;
    if (manifestSha256(receipt) !== executionAuthorization.sha256) {
      return refuse("authorization_digest_mismatch");
    }
    if (manifestSha256(run) !== manifestSha256(receipt.run)) {
      return refuse("authorization_scope_mismatch");
    }
    if (now < validFrom || now >= validUntil) {
      return refuse("outside_authorization_window");
    }

    // Cost ceiling and rate card pin checks.
    const cap = scope.costCeilingUsdMicros;
    if (cap <= 0 || cap > PER_RUN_CAP_USD_MICROS) {
      return refuse("invalid_cost_ceiling");
    }
    if (scope.pricingSha256 !== pricingSha256 || !isPricedProfile(scope)) {
      return refuse("budget_unverified");
    }

    // Hosted plan candidate/profile/d2 membership checks.
    if (scope.candidateSha !== candidateSha) {
      return refuse("candidate_mismatch");
    }
    if (scope.profile !== LIVE || !cases.every((id) => d2CasesSet.has(id))) {
      return refuse("invalid_profile");
    }

    // Pricing freshness window check.
    reason = "pricing_unverified";
    pricingWindowShape(hosted.pricing, "control.hosted.pricing");
    if (
      hosted.pricing.sha256 !== scope.pricingSha256 ||
      now < hosted.pricing.validFrom ||
      now >= hosted.pricing.validUntil
    ) {
      return refuse("pricing_unverified");
    }
    const end = Date.parse(now) + EXECUTION_ENVELOPE.taskTimeoutSeconds * 1000;
    if (
      end > Date.parse(validUntil) ||
      end > Date.parse(hosted.pricing.validUntil)
    ) {
      return refuse("insufficient_window");
    }

    // Staged artifacts verification.
    reason = "artifact_unverified";
    if (!verifyHostedArtifacts(request.provider, hosted)) {
      return refuse("artifact_unverified");
    }

    // D2 approval & US$5 / US$20 ledger verification.
    reason = "invalid_control";
    demand(request.profile === approved.profile, "invalid_profile");
    d2ControlShape(control, "control");
    const { run: runRef, approval, environment, capabilities, spend } = control;
    demand(runRef.attempt === 1, "rerun_not_allowed");

    reason = "excluded_scope";
    capabilitiesShape(capabilities, "capabilities");
    reason = "environment_unverified";
    const knownLimits = checkEnvironment(environment, now);
    reason = "approval_unverified";
    approvalShape(approval, "approval");
    demand(
      approval.authorizationSha256 === executionAuthorization.sha256 &&
        approval.approverIdHash === receipt.approverIdHash,
      "approval_unverified",
    );
    checkApprovalHistory(approval.history);

    const holdUsdMicros = scope.costCeilingUsdMicros;
    demand(
      holdUsdMicros <= approved.perRunUsdMicros,
      "per_run_budget_exceeded",
    );
    reason = "ledger_invalid";
    const spentUsdMicros = priorSpend(spend, runRef, now);
    const remainingUsdMicros =
      approved.totalUsdMicros - spentUsdMicros - holdUsdMicros;
    demand(remainingUsdMicros >= 0, "total_budget_exhausted");

    return {
      ok: true,
      runSha256: manifestSha256(run),
      holdUsdMicros,
      spentUsdMicros,
      remainingUsdMicros,
      knownLimits,
      approvalSha256: manifestSha256(approved),
    };
  } catch (error) {
    return refuse(
      error instanceof EvidenceError && error.path === REFUSED
        ? error.code
        : reason,
    );
  }
}

const readonlyToolPlanShape = shape({
  mode: oneOf("dual_readonly_tools", "l02_single_tool_probe"),
  separateFromL02Probe: bool,
  tools: list(nonEmptyString, 1, 8),
});

const bookingReceiptReuseShape = shape({
  createdAtStep: positive,
  reusedAtSteps: list(positive, 0, 8),
  chargedCount: nat,
  step3AdditionalSessions: nat,
  step3AdditionalUsdMicros: nat,
});

// Same de-identified form as compose/resource-readback.mjs `stableSettings`
// (resource-readback.mjs:50-55,106-128,244-257): the stage's settings as the
// readback reads them, non-empty, without the host's own names, a secret-named
// value only `<secret>` (or empty), secret lines and URL logins masked. A
// value the readback would still change is not the digested form.
const SECRET_SETTING_NAME = /KEY|SECRET|PASSWORD|TOKEN|CREDENTIAL/iu;
const SECRET_SETTING_LINE =
  /^([ \t]*\w*(?:key|secret|password|token|credential)\w*[ \t]*=>?[ \t]*)\S.*$/gimu;
const URL_LOGIN_SETTING = /(:\/\/)[^/@\s"]+@/gu;
const HOST_SETTING_NAMES = new Set([
  "HOME",
  "HOSTNAME",
  "PATH",
  "PWD",
  "SHLVL",
  "_",
]);
const settingsRecord =
  (maxKeys, keyPattern, maxValueLength) => (value, path) => {
    check(
      value !== null && typeof value === "object" && !Array.isArray(value),
      path,
      "invalid_worker_env",
    );
    const keys = Object.keys(value);
    check(
      keys.length >= 1 && keys.length <= maxKeys,
      path,
      "invalid_worker_env",
    );
    for (const key of keys) {
      check(
        keyPattern.test(key) && !HOST_SETTING_NAMES.has(key),
        path,
        "invalid_worker_env",
      );
      const text = value[key];
      check(
        typeof text === "string" && text.length <= maxValueLength,
        path,
        "invalid_worker_env",
      );
      if (
        SECRET_SETTING_NAME.test(key) &&
        !key.endsWith("_USE_METADATA_TOKEN")
      ) {
        check(text === "" || text === "<secret>", path, "invalid_worker_env");
      }
      check(
        text
          .replace(SECRET_SETTING_LINE, "$1<secret>")
          .replace(URL_LOGIN_SETTING, "$1<secret>@") === text,
        path,
        "invalid_worker_env",
      );
    }
  };
const ENV_SETTING_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
// compose/isolated-wiring.mjs readSettings keys the PBX's files `etc/<name>`.
const PBX_SETTING_NAME = /^etc\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const workerEnvRecord = settingsRecord(256, ENV_SETTING_NAME, 4000);
const apiDbSettingsRecord = settingsRecord(256, ENV_SETTING_NAME, 4000);
const asteriskSettingsRecord = settingsRecord(64, PBX_SETTING_NAME, 100_000);

// Digest of the whole corpus as compose/resource-readback.mjs `corpusSha256`
// computes it: the manifest, with every recording's digest taken from the
// bytes on disk. Null (fail closed) if anything cannot be read.
const expectedCorpusSha256 = (() => {
  try {
    const manifestUrl = new URL(
      "../../../fixtures/voice-audio-e2e/manifest.json",
      import.meta.url,
    );
    const manifest = structuredClone(audioManifest);
    if (!manifest.utterances?.length) return null;
    for (const { original, transcoded } of manifest.utterances) {
      for (const asset of [original, transcoded]) {
        asset.sha256 = digestBytes(
          readFileSync(new URL(asset.location, manifestUrl)),
        );
      }
    }
    return manifestSha256(manifest);
  } catch {
    return null;
  }
})();

// The worker's own resolvers, loaded without ever reading process.env. They
// are TypeScript, so a plain `node` (no loader) cannot load them; then every
// positive estimate is refused instead of trusting the declared profile.
async function loadWorkerResolvers() {
  try {
    const profile = await import("./worker-profile.ts");
    const tts =
      await import("../../../../apps/voice-media-worker/src/server/provider-composition.ts");
    const pick = (ns, name) =>
      typeof ns[name] === "function" ? ns[name] : ns.default?.[name];
    const checkWorkerProfileConsistency = pick(
      profile,
      "checkWorkerProfileConsistency",
    );
    const composeConfirmationTtsProvider = pick(
      tts,
      "composeConfirmationTtsProvider",
    );
    if (
      typeof checkWorkerProfileConsistency !== "function" ||
      typeof composeConfirmationTtsProvider !== "function"
    ) {
      return null;
    }
    return { checkWorkerProfileConsistency, composeConfirmationTtsProvider };
  } catch {
    return null;
  }
}
const defaultWorkerResolvers = await loadWorkerResolvers();

// The resolvers are code, never request data: a caller (a test under a plain
// `node` that cannot load TypeScript) may pass its own through `deps`, the
// same way native-worker-stage.mjs takes `checkWorkerProfileConsistency`.
function resolversFrom(deps) {
  const injected = deps?.workerResolvers;
  if (
    injected &&
    typeof injected.checkWorkerProfileConsistency === "function" &&
    typeof injected.composeConfirmationTtsProvider === "function"
  ) {
    return injected;
  }
  return defaultWorkerResolvers;
}

// What the worker would really compose from the bound settings, against what
// the run claims. Mirrors native-worker-stage.mjs `checkSettings`.
function stageObserverFieldsOk(env) {
  const key = Object.hasOwn(env, OBSERVER_ENV.key);
  const port = Object.hasOwn(env, OBSERVER_ENV.port);
  if (!key && !port) return true;
  return (
    key &&
    port &&
    env[OBSERVER_ENV.key] === "<secret>" &&
    /^[1-9][0-9]{0,4}$/u.test(String(env[OBSERVER_ENV.port])) &&
    Number(env[OBSERVER_ENV.port]) <= 65535
  );
}
function withoutStageObserver(env) {
  const copy = { ...env };
  delete copy[OBSERVER_ENV.key];
  delete copy[OBSERVER_ENV.port];
  return copy;
}
const KNOWN_AFTER_CONNECTING = Object.freeze({
  openai_realtime: "region",
  gemini_live: "protocol",
});
// Provider output is not truncated by the Worker, so the only provable bound
// is the controller-bound synthetic output plan: one entry per priced
// connection, naming the connection's role, the model's wire output format from
// SIP_BUDGET_SPEC.providerOutputPolicy.formatsByProviderAndRole, chunk size,
// chunk count, fill byte and the SHA-256 of the stream. The verifier
// regenerates each stream, recounts bytes and digest, and derives seconds from
// the role-matched format (Gemini PCM16 24kHz = 48000 B/s; OpenAI G.711 u-law
// 8kHz = 8000 B/s; OpenAI confirmation transcription connection = no audio
// output, 0 B/s). A callback, a constant or request data can never supply a
// bound.
const EMPTY_STREAM_SHA256 = createHash("sha256").digest("hex");
const PROBE_OUTPUT_CASE_ID = "VA-L02";
function synthesizeOutputConnection(conn, provider, expectedRole) {
  if (conn.role !== expectedRole) return null;
  const spec =
    SIP_BUDGET_SPEC.providerOutputPolicy.formatsByProviderAndRole[provider]?.[
      expectedRole
    ];
  if (!spec || conn.format !== spec.formatId) return null;
  if (!spec.producesAudioOutput) {
    if (
      conn.chunkBytes !== 0 ||
      conn.chunkCount !== 0 ||
      conn.fillByte !== 0 ||
      conn.sha256 !== EMPTY_STREAM_SHA256
    ) {
      return null;
    }
    return 0;
  }
  if (
    conn.chunkBytes < spec.bytesPerSample ||
    conn.chunkBytes % spec.bytesPerSample !== 0 ||
    conn.chunkCount < 1
  ) {
    return null;
  }
  const totalBytes = conn.chunkBytes * conn.chunkCount;
  if (
    totalBytes <= 0 ||
    totalBytes >
      SIP_BUDGET_SPEC.providerOutputPolicy.maxVerifiedSecondsPerConnection *
        spec.bytesPerSecond
  ) {
    return null;
  }
  const chunk = Buffer.alloc(conn.chunkBytes, conn.fillByte);
  const hash = createHash("sha256");
  let bytes = 0;
  let chunks = 0;
  for (let i = 0; i < conn.chunkCount; i += 1) {
    hash.update(chunk);
    bytes += chunk.length;
    chunks += 1;
  }
  if (
    chunks !== conn.chunkCount ||
    bytes !== totalBytes ||
    hash.digest("hex") !== conn.sha256
  ) {
    return null;
  }
  const seconds = Math.ceil(bytes / spec.bytesPerSecond);
  return seconds >= 1 ? seconds : null;
}
// Returns { sessions: Map<caseId, number[]>, probe: number[] } of verified
// output seconds per connection, or null when any connection lacks proof, the
// list does not match the priced connections and roles one to one, or a stream
// is bad.
function verifiedOutputBounds(executionPlan, provider, expectedRoles) {
  const conns = executionPlan.providerOutput?.connections;
  if (!Array.isArray(conns)) return null;
  const sessions = new Map();
  const probe = [];
  const seen = new Set();
  for (const conn of conns) {
    const key = `${conn.kind}:${conn.caseId}:${conn.sessionIndex}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const roles = expectedRoles.get(`${conn.kind}:${conn.caseId}`);
    if (!roles || conn.sessionIndex >= roles.length) return null;
    const seconds = synthesizeOutputConnection(
      conn,
      provider,
      roles[conn.sessionIndex],
    );
    if (seconds === null) return null;
    if (conn.kind === "probe") probe[conn.sessionIndex] = seconds;
    else {
      const list = sessions.get(conn.caseId) ?? [];
      list[conn.sessionIndex] = seconds;
      sessions.set(conn.caseId, list);
    }
  }
  let needed = 0;
  for (const roles of expectedRoles.values()) needed += roles.length;
  if (seen.size !== needed) return null;
  return { sessions, probe };
}
function workerRuntimeProblem(workerResolvers, scope, env) {
  // Settings that put a double, a proxy or other code between main() and the
  // provider (native-worker-stage.mjs checkSettings): the stage refuses them.
  // The formal stage adds exactly VOICE_NATIVE_OBSERVER_KEY (masked) and
  // VOICE_NATIVE_OBSERVER_PORT to a start-up env it checked to be free of both
  // (compose/native-worker-stage.mjs), so the read-back shows them in that
  // shape only. Any other shape is a caller-supplied observer field.
  if (redirectsIn(env).length > 0 || !stageObserverFieldsOk(env)) {
    return "sip_worker_redirected";
  }
  env = withoutStageObserver(env);
  if (!workerResolvers) return "sip_worker_resolver_unavailable";
  let result;
  try {
    result = workerResolvers.checkWorkerProfileConsistency(
      {
        provider: scope.provider,
        model: scope.model,
        region: scope.region,
        protocol: scope.protocol,
      },
      { ...env },
    );
  } catch {
    return "sip_worker_profile_mismatch";
  }
  const fieldsWith = (status) =>
    Object.keys(result.fields).filter(
      (name) => result.fields[name].status === status,
    );
  if (
    fieldsWith("mismatch").length > 0 ||
    !result.routeEnabled ||
    !result.hostedTransportConfigured ||
    !fieldsWith("unconfirmed").every(
      (name) => name === KNOWN_AFTER_CONNECTING[scope.provider],
    )
  ) {
    return "sip_worker_profile_mismatch";
  }
  // An unpriced input-transcription model changes what the factory does and
  // what the confirmation transcript costs.
  if (env.VOICE_NATIVE_INPUT_TRANSCRIPTION_MODEL?.trim()) {
    return "sip_worker_unpriced_input_transcription";
  }
  return null;
}

// Readback TTS the budget prices ($/1M chars of Google Cloud TTS). Any other
// composition (none, OpenAI TTS, unsupported) is unpriced or cannot speak.
function confirmationTtsProblem(workerResolvers, env) {
  if (!workerResolvers) return "sip_worker_resolver_unavailable";
  try {
    const tts = workerResolvers.composeConfirmationTtsProvider({
      env: { ...env },
    });
    return tts.productionCapable === true &&
      tts.providerName === "google_cloud_tts"
      ? null
      : "sip_confirmation_tts_not_priced";
  } catch {
    return "sip_confirmation_tts_not_priced";
  }
}

// Worker policy derived only from the controller-bound worker env, which must
// hash to the run's scope.configSha256. Mirrors r05ReservationGap
// (tools/voice-d2-live-provider/job-runner.mjs) and
// apps/voice-media-worker/src/server.ts:221-238,382-460.
function workerConfigPolicy(env) {
  const mode = env.VOICE_CONFIRMATION_READBACK_MODE?.trim().toLowerCase();
  const url = URL.parse(env.VOICE_CONFIRMATION_TTS_URL?.trim() ?? "");
  return {
    // Only a job-local tts_only readback is priced (TTS chars); native_duplex,
    // auto, disabled or unset open (or may open) an unpriced extra provider
    // connection per readback.
    readbackTtsOnlyBound:
      mode === "tts_only" &&
      url?.hostname === "127.0.0.1" &&
      (url.protocol === "http:" || url.protocol === "https:"),
    // attachPbxRecordingConsent only runs when the notice dir is set. Once
    // attached, an ulaw notice that wins the race against a DTMF key opens a
    // speech consent listener that a later key can only close.
    recordingConsentAttached: Boolean(
      env.VOICE_PBX_RECORDING_NOTICE_DIR?.trim(),
    ),
  };
}

const sessionAudioClipShape = shape({
  turnId: nonEmptyString,
  sha256: hash,
  durationMs: positive,
});

const sessionPlanEntryShape = shape(
  {
    role: oneOf(
      "conversation",
      "reconnect",
      "confirmation_or_transcription",
      "recording_consent",
    ),
    durationSeconds: integer(1, 180),
  },
  {
    audioClips: list(sessionAudioClipShape, 0, 8),
  },
);

const sipCasePlanShape = shape(
  {
    caseId: caseIdValidator,
    mediaPath: oneOf("sip_pbx", "ari_loopback"),
    hardBoundStatus: oneOf("verified_hard_bound", "unverified"),
    conversationSessions: nat,
    reconnectSessions: nat,
    confirmationOrTranscriptionSessions: nat,
    recordingConsentMode: oneOf("disabled_or_dtmf_only", "spoken_bounded"),
    recordingConsentSessions: nat,
    sessionDurationsSeconds: list(integer(1, 180), 0, 16),
    sessionPlans: list(sessionPlanEntryShape, 0, 16),
    audioInputMaxSecondsPerUnit: positive,
    audioOutputMaxSecondsPerUnit: positive,
    maxContextTextTokensPerSession: positive,
    ttsChars: nat,
    geoQuotaUsdMicros: nat,
    preparedQuotaUsdMicros: nat,
    evidenceRefs: list(nonEmptyString, 1, 16),
  },
  {
    readonlyToolPlan: readonlyToolPlanShape,
    bookingReceiptReuse: bookingReceiptReuseShape,
  },
);

const sipOutputConnectionShape = shape({
  kind: oneOf("session", "probe"),
  caseId: caseIdValidator,
  sessionIndex: integer(0, 15),
  role: oneOf(
    "conversation",
    "reconnect",
    "confirmation_or_transcription",
    "recording_consent",
    "probe",
  ),
  format: nonEmptyString,
  chunkBytes: integer(0, 65536),
  chunkCount: integer(0, 1_000_000),
  fillByte: integer(0, 255),
  sha256: hash,
});

const sipExecutionPlanShape = shape({
  version: oneOf(1),
  taskId: oneOf(SIP_BUDGET_TASK_ID),
  specSha256: hash,
  boundSource: oneOf("synthetic_controller_fixture", "repo_verified"),
  pricingVersion: oneOf(CONSERVATIVE_PRICING_SCHEDULE.pricing_version),
  pricingSha256: hash,
  provider: oneOf("gemini_live", "openai_realtime"),
  model: nonEmptyString,
  protocol: nonEmptyString,
  region: nonEmptyString,
  compute: shape({
    jobMaxSeconds: integer(1, EXECUTION_ENVELOPE.taskTimeoutSeconds),
    jobVcpu: integer(1, 16),
    jobMemoryGib: integer(1, 64),
  }),
  workerConfig: shape({
    env: workerEnvRecord,
    otherStages: shape({
      api_db: apiDbSettingsRecord,
      asterisk: asteriskSettingsRecord,
    }),
  }),
  readonlyProbe: shape({
    mode: oneOf("none", "separate_probe"),
    sessions: integer(0, SIP_PROBE_PRICED_SESSIONS),
    durationSeconds: integer(
      0,
      EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
    ),
    ttsChars: integer(0, 4000),
    canaryCaseId: oneOf(null, "VA-L02"),
    expectedTool: oneOf(null, "search_service_knowledge"),
    satisfiesCatalogueCases: oneOf(false),
    coveredByControllerApproval: bool,
  }),
  providerOutput: shape({
    version: oneOf(1),
    connections: list(sipOutputConnectionShape, 0, 64),
  }),
  cases: list(
    sipCasePlanShape,
    1,
    EXECUTION_ENVELOPE.maxTotalProviderSessions * 2,
  ),
});

const sipBindingReceiptShape = shape({
  version: oneOf(1),
  taskId: oneOf(SIP_BUDGET_TASK_ID),
  specSha256: hash,
  planSha256: hash,
  runSha256: hash,
  authorizationSha256: hash,
  approverIdHash: hash,
  pricingSha256: hash,
  provider: oneOf("gemini_live", "openai_realtime"),
  model: nonEmptyString,
  protocol: nonEmptyString,
  region: nonEmptyString,
  readonlyProbe: oneOf("none", "separate_probe"),
  probeSessions: integer(0, SIP_PROBE_PRICED_SESSIONS),
  declaredCaseSessions: integer(1, 16),
  declaredTotalSessions: integer(1, 16),
  declaredEstimatedUsdMicros: positive,
  singleBookingReceiptDeduped: oneOf(true),
  perRunCapUsdMicros: oneOf(PER_RUN_CAP_USD_MICROS),
  totalCapUsdMicros: oneOf(TOTAL_CAP_USD_MICROS),
  maxTotalProviderSessions: oneOf(EXECUTION_ENVELOPE.maxTotalProviderSessions),
});

const sipControlShape = shape({
  specArtifact: controlledArtifact,
  stagedSpecBytes: byteBuffer,
  executionPlan: sipExecutionPlanShape,
  planArtifact: controlledArtifact,
  stagedPlanBytes: byteBuffer,
  bindingReceipt: sipBindingReceiptShape,
  bindingArtifact: controlledArtifact,
  stagedBindingBytes: byteBuffer,
});

// Keep adapter limits separate from what the SIP runner can enforce. In
// particular a priced #3752 session is not a bound on all SIP traffic.
export function inspectSipCase(caseId, provider) {
  if (!providers.has(provider) || !byId.has(caseId)) {
    return refuse("unknown_case_or_provider");
  }
  const row = byId.get(caseId);
  if (row.prerequisites.d2?.profile !== LIVE) {
    return { ...refuse("outside_d2"), protocolUnsupported: false };
  }
  const protocolLimit = providerProtocolLimitForCase(caseId, provider);
  if (protocolLimit) {
    return {
      ...refuse(protocolLimit),
      protocolUnsupported: true,
      referenceSeconds: plannedProviderSessionDurationsForCase(
        caseId,
        provider,
      ),
    };
  }
  if (PREPARED_CASE_IDS.includes(caseId)) {
    return {
      ...refuse("missing_prepared_quota"),
      protocolUnsupported: false,
    };
  }
  if (caseId === "VA-A01") {
    return {
      ...refuse("no_independent_boot_budget"),
      protocolUnsupported: false,
    };
  }
  if (caseId === "VA-B01") {
    return {
      ...refuse("missing_sip_booking_bounds"),
      protocolUnsupported: false,
    };
  }
  const seconds = plannedProviderSessionDurationsForCase(caseId, provider);
  if (!seconds.length) {
    return { ...refuse("missing_session_plan"), protocolUnsupported: false };
  }
  return {
    ...refuse("sip_limits_unverified"),
    protocolUnsupported: false,
    referenceSeconds: seconds,
  };
}

function uniqueStrings(items) {
  return [...new Set(items)];
}

function missingConditionsForCase(row, provider, reason) {
  const d2Approvals = row.unverified_approvals?.d2 ?? [];
  const triggerConditions = scenarioAudioTriggerConditions(
    scenarioAudioTriggerStatusForCase(row.case_id),
  );
  switch (reason) {
    case "outside_d2":
      return ["not_d2_live_obligation"];
    case "provider_protocol_has_no_arguments_delta":
      return uniqueStrings([
        "provider_protocol_has_no_arguments_delta",
        "arguments_delta_provider_profile",
        ...triggerConditions,
        ...d2Approvals,
      ]);
    case "provider_responses_not_named":
      return uniqueStrings([
        "provider_responses_not_named",
        "r05_gemini_readiness_blocked",
        ...triggerConditions,
        ...d2Approvals,
      ]);
    case "missing_prepared_quota":
      return uniqueStrings([
        "prepared_case_max_budget_usd",
        ...(row.prerequisites.geo ? ["prepared_case_geo_quota_usd"] : []),
        "sip_entrypoint_hard_bounds",
        ...triggerConditions,
        ...d2Approvals,
      ]);
    case "no_independent_boot_budget":
      return uniqueStrings([
        "independent_boot_session_budget",
        "sip_entrypoint_hard_bounds",
        ...triggerConditions,
        ...d2Approvals,
      ]);
    case "missing_sip_booking_bounds":
      return uniqueStrings([
        "sip_live_booking_runner_missing",
        "sip_booking_duration_bound",
        "sip_booking_connection_bound",
        "sip_booking_reconnect_bound",
        "sip_booking_confirmation_transcription_bound",
        "sip_booking_recording_consent_bound",
        "sip_booking_audio_text_tts_compute_bound",
        "sip_booking_geo_quota_usd",
        "ari_loopback_not_transferable",
        "single_booking_receipt_steps_2_3",
        ...triggerConditions,
        ...d2Approvals,
      ]);
    case "missing_session_plan":
      return uniqueStrings([
        "per_case_provider_session_plan",
        "sip_entrypoint_hard_bounds",
        ...(row.prerequisites.geo ? ["sip_geo_quota_usd"] : []),
        ...triggerConditions,
        ...d2Approvals,
      ]);
    case "sip_limits_unverified":
      return uniqueStrings([
        ...(row.case_id === "VA-R03"
          ? ["sip_dual_readonly_tool_runner", "l02_probe_is_not_r03_dual_tool"]
          : []),
        "sip_entrypoint_hard_bounds",
        "separate_readonly_probe_approval",
        ...triggerConditions,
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
    // Original (non-SIP) pricing, same as budget-and-privacy.mjs; the SIP
    // output ceiling is separate and only exists with a verified bound.
    audioOutputMaxSecondsPerUnit:
      EXECUTION_ENVELOPE.perCaseProviderOutputAudioMaxSeconds,
    sipOutputBound: "requires_plan_bound_output_proof",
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
      protocolUnsupported: false,
      workerMinimumFloor: null,
      scenarioAudioTrigger: null,
      missingConditions: ["unknown_case_or_provider"],
      referenceBreakdown: null,
    };
  }
  const row = byId.get(caseId);
  const classification = inspectSipCase(caseId, provider);
  const scenarioAudioTrigger = scenarioAudioTriggerStatusForCase(caseId);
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
    protocolUnsupported: Boolean(classification.protocolUnsupported),
    smokeOrders: [...row.smoke_orders],
    workerMinimumFloor: workerMinimumFloorForCase(caseId, provider),
    scenarioAudioTrigger,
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
    return { ...refuse("unknown_case_or_provider") };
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
      step3AdditionalSessions:
        step.order === 3 && reusesBookingReceiptFromStep === 2 ? 0 : undefined,
      step3AdditionalUsdMicros:
        step.order === 3 && reusesBookingReceiptFromStep === 2 ? 0 : undefined,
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
    step3AdditionalSessions: 0,
    step3AdditionalUsdMicros: 0,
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
    return { ...refuse("unknown_case_or_provider") };
  }
  const cases = catalogue.map((row) =>
    inspectSipCaseDetail(row.case_id, provider),
  );
  const d2Cases = cases.filter((entry) => entry.d2);
  const triggerRequiredCases = d2Cases.filter(
    (entry) => entry.scenarioAudioTrigger?.required,
  );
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
    triggerCatalogVersion: TRIGGER_CATALOG_VERSION,
    triggerManifestSha256,
    counts: {
      totalCases: cases.length,
      d2Cases: d2Cases.length,
      nonD2Cases: cases.length - d2Cases.length,
      referencePricedCases: d2Cases.filter(
        (entry) => entry.classification.referenceSeconds,
      ).length,
      protocolUnsupportedCases: d2Cases.filter(
        (entry) => entry.protocolUnsupported,
      ).length,
      scenarioAudioTriggerRequiredCases: triggerRequiredCases.length,
      scenarioAudioTriggerMaterialReadyCases: triggerRequiredCases.filter(
        (entry) => entry.scenarioAudioTrigger.materialReady,
      ).length,
      scenarioAudioTriggerMaterialMissingCases: triggerRequiredCases.filter(
        (entry) => !entry.scenarioAudioTrigger.materialReady,
      ).length,
      scenarioAudioTriggerWiredToSipCases: triggerRequiredCases.filter(
        (entry) => entry.scenarioAudioTrigger.wiredToSipExecution,
      ).length,
      formalEstimableCases: 0,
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
  if (!scanObjectForDeniedPatterns(sipControl).ok) {
    return { ok: false, reason: "unsafe_output" };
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
    executionPlan,
    planArtifact,
    stagedPlanBytes,
    bindingReceipt,
    bindingArtifact,
    stagedBindingBytes,
  } = sipControl;

  if (
    specArtifact.sha256 !== sipBudgetSpecSha256 ||
    bindingReceipt.specSha256 !== sipBudgetSpecSha256 ||
    executionPlan.specSha256 !== sipBudgetSpecSha256
  ) {
    return { ok: false, reason: "sip_spec_digest_mismatch" };
  }
  try {
    verifyArtifactBytes(specArtifact, stagedSpecBytes);
  } catch {
    return { ok: false, reason: "sip_spec_digest_mismatch" };
  }

  const computedPlanSha = manifestSha256(executionPlan);
  if (
    planArtifact.sha256 !== computedPlanSha ||
    bindingReceipt.planSha256 !== computedPlanSha
  ) {
    return { ok: false, reason: "sip_plan_digest_mismatch" };
  }
  try {
    verifyArtifactBytes(planArtifact, stagedPlanBytes);
  } catch {
    return { ok: false, reason: "sip_plan_digest_mismatch" };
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
  const scope = run.scope;
  if (
    bindingReceipt.runSha256 !== runSha256 ||
    bindingReceipt.authorizationSha256 !==
      control.approval.authorizationSha256 ||
    bindingReceipt.authorizationSha256 !==
      control.hosted.provider.executionAuthorization.sha256 ||
    bindingReceipt.approverIdHash !== control.approval.approverIdHash ||
    bindingReceipt.pricingSha256 !== pricingSha256 ||
    bindingReceipt.pricingSha256 !== scope.pricingSha256 ||
    executionPlan.pricingSha256 !== pricingSha256 ||
    bindingReceipt.provider !== scope.provider ||
    bindingReceipt.model !== scope.model ||
    bindingReceipt.protocol !== scope.protocol ||
    bindingReceipt.region !== scope.region ||
    executionPlan.provider !== scope.provider ||
    executionPlan.model !== scope.model ||
    executionPlan.protocol !== scope.protocol ||
    executionPlan.region !== scope.region
  ) {
    return { ok: false, reason: "sip_binding_scope_mismatch" };
  }

  const { readonlyProbe, probeSessions } = bindingReceipt;
  const probe = executionPlan.readonlyProbe;
  const validNone =
    readonlyProbe === "none" &&
    probeSessions === 0 &&
    probe.mode === "none" &&
    probe.sessions === 0 &&
    probe.durationSeconds === 0 &&
    probe.ttsChars === 0 &&
    probe.canaryCaseId === null &&
    probe.expectedTool === null;
  const validSeparate =
    readonlyProbe === "separate_probe" &&
    probeSessions === SIP_PROBE_PRICED_SESSIONS &&
    probe.mode === "separate_probe" &&
    probe.sessions === SIP_PROBE_PRICED_SESSIONS &&
    probe.durationSeconds ===
      EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds &&
    probe.ttsChars ===
      CONSERVATIVE_PRICING_SCHEDULE.cloud_tts_max_chars_per_case &&
    probe.canaryCaseId === "VA-L02" &&
    probe.expectedTool === "search_service_knowledge";
  if (!validNone && !validSeparate) {
    return { ok: false, reason: "invalid_sip_controller_binding" };
  }

  return {
    ok: true,
    runSha256,
    readonlyProbe,
    probeSessions,
    sipPlanSha256: computedPlanSha,
    sipBindingSha256: bindingArtifact.sha256,
    executionPlan,
    bindingReceipt,
  };
}

function evaluateIndependentSipPlan(request, governance, binding, deps) {
  const {
    executionPlan,
    bindingReceipt,
    runSha256,
    readonlyProbe,
    probeSessions,
  } = binding;
  const { cases, scope } = request.provider.run;
  const provider = scope.provider;

  // Reject duplicate entries in executionPlan.cases before matching run.cases.
  const planById = new Map();
  for (const entry of executionPlan.cases) {
    if (planById.has(entry.caseId)) {
      return refuse(
        entry.caseId === "VA-B01"
          ? "duplicate_booking_receipt_charge"
          : "invalid_sip_controller_binding",
        { runSha256 },
      );
    }
    planById.set(entry.caseId, entry);
  }

  // Exact 1-to-1 coverage between run.cases and executionPlan.cases.
  for (const id of cases) {
    if (!planById.has(id)) {
      return refuse("unpriced_case_in_run", { runSha256, missingCaseId: id });
    }
  }
  for (const id of planById.keys()) {
    if (!cases.includes(id)) {
      return refuse("sip_plan_case_mismatch", { runSha256, extraCaseId: id });
    }
  }

  // No case currently has repository-verified live SIP hard bounds; prevent
  // synthetic fixtures from claiming formal repo_verified status.
  if (executionPlan.boundSource === "repo_verified") {
    return refuse("unverified_formal_upper_bound", { runSha256 });
  }

  // Compute envelope floor: cannot shorten Cloud Run Job timeout without an
  // enforceable runtime guarantee.
  if (
    executionPlan.compute.jobMaxSeconds < EXECUTION_ENVELOPE.taskTimeoutSeconds
  ) {
    return refuse("compute_envelope_undercount", {
      runSha256,
      jobMaxSeconds: executionPlan.compute.jobMaxSeconds,
      requiredJobMaxSeconds: EXECUTION_ENVELOPE.taskTimeoutSeconds,
    });
  }

  // scope.configSha256 is the readback's digest of all three process stages
  // (compose/resource-readback.mjs), not of the Worker alone.
  if (
    manifestSha256({
      api_db: executionPlan.workerConfig.otherStages.api_db,
      asterisk: executionPlan.workerConfig.otherStages.asterisk,
      worker: executionPlan.workerConfig.env,
    }) !== scope.configSha256
  ) {
    return refuse("sip_worker_config_digest_mismatch", { runSha256 });
  }
  if (
    expectedCorpusSha256 === null ||
    scope.corpusSha256 !== expectedCorpusSha256
  ) {
    return refuse("sip_corpus_digest_mismatch", { runSha256 });
  }
  const workerResolvers = resolversFrom(deps);
  const runtimeProblem = workerRuntimeProblem(
    workerResolvers,
    scope,
    executionPlan.workerConfig.env,
  );
  if (runtimeProblem) {
    return refuse(runtimeProblem, { runSha256 });
  }
  const workerPolicy = workerConfigPolicy(executionPlan.workerConfig.env);

  const baseAudioIn = EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds;
  // The bound spec pins a per-unit output floor; a lower verified output never
  // lowers the price below it. Longer sessions (e.g. VA-R06 120s = 2 units)
  // divide verified seconds across their units with Math.ceil so priced output
  // is always >= verifiedSeconds while 120s stays at the 60s/unit baseline.
  const outputPerUnitFor = (verifiedSeconds, durationSeconds) => {
    const units =
      durationSeconds / EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds;
    const verifiedPerUnit = Math.ceil(verifiedSeconds / units);
    return Math.max(
      SIP_BUDGET_SPEC.perCasePlanMinimumFloors.audioOutputMaxSecondsPerUnit,
      EXECUTION_ENVELOPE.perCaseProviderOutputAudioMaxSeconds,
      verifiedPerUnit,
    );
  };
  const baseTextTokens =
    CONSERVATIVE_PRICING_SCHEDULE.gemini_live_max_context_text_tokens_per_session;
  const baseTtsChars =
    CONSERVATIVE_PRICING_SCHEDULE.cloud_tts_max_chars_per_case;

  const caseSessionsList = [];
  const perCaseBreakdown = [];
  const expectedRoles = new Map();
  let totalCaseTtsChars = 0;
  let totalGeoQuotaUsdMicros = 0;
  let actualCaseSessions = 0;
  let hasSpokenConsent = false;
  let effectiveCeilingUsdMicros = governance.holdUsdMicros;

  // Pass 1: validate per-case contracts, quotas, tool/receipt invariants, roles,
  // durations, WAV clips, and OpenAI text bounds while collecting verified roles
  // for per-connection output format verification.
  for (const caseId of cases) {
    const entry = planById.get(caseId);
    const row = byId.get(caseId);

    const protocolLimit = providerProtocolLimitForCase(caseId, provider);
    if (protocolLimit) {
      return refuse(protocolLimit, { runSha256, caseId });
    }
    if (entry.mediaPath === "ari_loopback") {
      return refuse("ari_loopback_not_transferable", { runSha256, caseId });
    }

    // Authoritative contract check: reject every case/provider without a
    // verified repository execution interface or pinned policy, even if the
    // caller declares verified_hard_bound and supplies a matching receipt.
    const contract = syntheticSipBoundContractForCase(caseId, provider);
    if (!contract) {
      const fallback = inspectSipCase(caseId, provider);
      return refuse(fallback.reason, { runSha256, caseId });
    }
    if (entry.hardBoundStatus !== "verified_hard_bound") {
      const fallback = inspectSipCase(caseId, provider);
      return refuse(fallback.reason, { runSha256, caseId });
    }

    // Auditable evidenceRefs check: must match the contract's exact set with
    // no duplicates and no freeform unverified strings (e.g. synthetic:<id>).
    const requiredRefs = new Set(contract.requiredEvidenceRefs);
    const suppliedRefs = new Set(entry.evidenceRefs);
    const validEvidenceRefs =
      entry.evidenceRefs.length === requiredRefs.size &&
      suppliedRefs.size === requiredRefs.size &&
      [...requiredRefs].every((ref) => suppliedRefs.has(ref));
    if (!validEvidenceRefs) {
      return refuse("unverified_case_evidence_refs", { runSha256, caseId });
    }

    // Confirmation readback must be the priced job-local tts_only path; any
    // other mode adds an unreserved provider connection per readback.
    if (
      contract.roles.confirmation_or_transcription.min > 0 &&
      !workerPolicy.readbackTtsOnlyBound
    ) {
      return refuse("confirmation_readback_not_reserved", {
        runSha256,
        caseId,
      });
    }
    if (contract.roles.confirmation_or_transcription.min > 0) {
      const ttsProblem = confirmationTtsProblem(
        workerResolvers,
        executionPlan.workerConfig.env,
      );
      if (ttsProblem) {
        return refuse(ttsProblem, { runSha256, caseId });
      }
    }

    // Prepared and Geo quotas.
    const isPrepared = PREPARED_CASE_IDS.includes(caseId);
    const requiresGeo = Boolean(
      contract.requiresGeoQuota || row.prerequisites.geo,
    );
    if (isPrepared) {
      if (
        entry.preparedQuotaUsdMicros <= 0 ||
        entry.preparedQuotaUsdMicros > PER_RUN_CAP_USD_MICROS ||
        (requiresGeo &&
          (entry.geoQuotaUsdMicros <= 0 ||
            entry.geoQuotaUsdMicros >= entry.preparedQuotaUsdMicros))
      ) {
        return refuse("missing_prepared_quota", { runSha256, caseId });
      }
      effectiveCeilingUsdMicros = Math.min(
        effectiveCeilingUsdMicros,
        entry.preparedQuotaUsdMicros,
      );
    } else if (requiresGeo && entry.geoQuotaUsdMicros <= 0) {
      return refuse("missing_geo_quota", { runSha256, caseId });
    }

    // VA-R03 exact dual-tool scope & order separate from L02 single-tool probe.
    if (contract.exactReadonlyTools) {
      const toolPlan = entry.readonlyToolPlan;
      if (
        !toolPlan ||
        toolPlan.mode !== "dual_readonly_tools" ||
        toolPlan.separateFromL02Probe !== true
      ) {
        return refuse("l02_probe_cannot_satisfy_r03", { runSha256, caseId });
      }
      const expectedTools = contract.exactReadonlyTools;
      const exactMatch =
        toolPlan.tools.length === expectedTools.length &&
        expectedTools.every((tool, idx) => toolPlan.tools[idx] === tool);
      if (!exactMatch) {
        return refuse("invalid_r03_readonly_tool_plan", {
          runSha256,
          caseId,
          expectedTools: [...expectedTools],
          actualTools: [...toolPlan.tools],
        });
      }
    }

    // VA-B01 single booking receipt across smoke steps 2 and 3.
    if (contract.requiresSingleBookingReceipt) {
      const reuse = entry.bookingReceiptReuse;
      const validReuse =
        reuse &&
        reuse.createdAtStep ===
          contract.requiresSingleBookingReceipt.createdAtStep &&
        reuse.reusedAtSteps.length ===
          contract.requiresSingleBookingReceipt.reusedAtSteps.length &&
        contract.requiresSingleBookingReceipt.reusedAtSteps.every(
          (step, idx) => reuse.reusedAtSteps[idx] === step,
        ) &&
        reuse.chargedCount === 1 &&
        reuse.step3AdditionalSessions === 0 &&
        reuse.step3AdditionalUsdMicros === 0;
      if (!validReuse) {
        return refuse("duplicate_booking_receipt_charge", {
          runSha256,
          caseId,
        });
      }
    }

    // Recording consent consistency.
    if (
      entry.recordingConsentMode === "disabled_or_dtmf_only" &&
      entry.recordingConsentSessions !== 0
    ) {
      return refuse("invalid_sip_controller_binding", { runSha256, caseId });
    }

    // Worker minimum floors (recovery, confirmation/transcription, consent).
    const floor = workerMinimumFloorForCase(caseId, provider);
    if (
      entry.conversationSessions < contract.roles.conversation.min ||
      entry.reconnectSessions < contract.roles.reconnect.min ||
      entry.confirmationOrTranscriptionSessions <
        contract.roles.confirmation_or_transcription.min ||
      (entry.recordingConsentMode === "spoken_bounded" &&
        entry.recordingConsentSessions < floor.minSpokenConsentSessions)
    ) {
      return refuse("case_session_plan_undercount", { runSha256, caseId });
    }
    if (caseId === "VA-R03" && entry.confirmationOrTranscriptionSessions > 0) {
      return refuse("invalid_r03_readonly_tool_plan", {
        runSha256,
        caseId,
        expectedTools: [...contract.exactReadonlyTools],
        actualTools: [...entry.readonlyToolPlan.tools],
        confirmationOrTranscriptionSessions:
          entry.confirmationOrTranscriptionSessions,
      });
    }
    if (
      entry.conversationSessions > contract.roles.conversation.max ||
      entry.reconnectSessions > contract.roles.reconnect.max ||
      entry.confirmationOrTranscriptionSessions >
        contract.roles.confirmation_or_transcription.max
    ) {
      return refuse("case_session_plan_exceeds_bound", { runSha256, caseId });
    }
    if (entry.recordingConsentMode === "spoken_bounded") {
      hasSpokenConsent = true;
    }

    const componentSessions =
      entry.conversationSessions +
      entry.reconnectSessions +
      entry.confirmationOrTranscriptionSessions +
      entry.recordingConsentSessions;
    if (
      entry.sessionDurationsSeconds.length !== componentSessions ||
      entry.sessionPlans.length !== componentSessions
    ) {
      return refuse("case_session_mismatch", {
        runSha256,
        caseId,
        componentSessions,
        durationEntries: entry.sessionDurationsSeconds.length,
        sessionPlanEntries: entry.sessionPlans.length,
      });
    }

    // Per-session role counts, duration floors, and WAV clip verification.
    const roleCounts = {
      conversation: 0,
      reconnect: 0,
      confirmation_or_transcription: 0,
      recording_consent: 0,
    };
    for (const sp of entry.sessionPlans) {
      roleCounts[sp.role] += 1;
    }
    if (
      roleCounts.conversation !== entry.conversationSessions ||
      roleCounts.reconnect !== entry.reconnectSessions ||
      roleCounts.confirmation_or_transcription !==
        entry.confirmationOrTranscriptionSessions ||
      roleCounts.recording_consent !== entry.recordingConsentSessions
    ) {
      return refuse("case_session_role_mismatch", {
        runSha256,
        caseId,
        roleCounts,
        declared: {
          conversation: entry.conversationSessions,
          reconnect: entry.reconnectSessions,
          confirmation_or_transcription:
            entry.confirmationOrTranscriptionSessions,
          recording_consent: entry.recordingConsentSessions,
        },
      });
    }

    const manifestClipsForCase = audioClipsByCase.get(caseId);
    const seenRequiredClipKeys = new Set();
    const clipTurnCounts = new Map();
    for (let i = 0; i < componentSessions; i++) {
      const sp = entry.sessionPlans[i];
      if (entry.sessionDurationsSeconds[i] !== sp.durationSeconds) {
        return refuse("case_session_duration_mismatch", {
          runSha256,
          caseId,
          sessionIndex: i,
          durationSeconds: entry.sessionDurationsSeconds[i],
          sessionPlanDurationSeconds: sp.durationSeconds,
        });
      }
      const clips = sp.audioClips ?? [];
      let sessionClipMs = 0;
      for (const clip of clips) {
        const expectedClip = manifestClipsForCase?.get(clip.turnId);
        if (
          !expectedClip ||
          expectedClip.sha256 !== clip.sha256 ||
          expectedClip.durationMs !== clip.durationMs
        ) {
          return refuse("case_audio_clip_mismatch", {
            runSha256,
            caseId,
            sessionIndex: i,
            turnId: clip.turnId,
          });
        }
        const roleAllowed = contract.requiredAudioClips.some(
          (required) =>
            required.role === sp.role && required.turnId === clip.turnId,
        );
        const occurrences = (clipTurnCounts.get(clip.turnId) ?? 0) + 1;
        clipTurnCounts.set(clip.turnId, occurrences);
        if (!roleAllowed || occurrences > 1) {
          return refuse("case_audio_clip_mismatch", {
            runSha256,
            caseId,
            sessionIndex: i,
            turnId: clip.turnId,
            role: sp.role,
          });
        }
        sessionClipMs += clip.durationMs;
        seenRequiredClipKeys.add(`${sp.role}:${clip.turnId}:${clip.sha256}`);
      }
      if (
        sp.role === "confirmation_or_transcription" &&
        sessionClipMs > CONFIRMATION_INPUT_MAX_SECONDS * 1000
      ) {
        return refuse("case_audio_input_exceeds_executable_bound", {
          runSha256,
          caseId,
          sessionIndex: i,
          sessionClipMs,
        });
      }
      const roleFloorSeconds = contract.roles[sp.role].minDurationSeconds;
      const requiredMinDurationSeconds = Math.max(
        EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
        roleFloorSeconds,
        Math.ceil(sessionClipMs / 1000),
      );
      if (sp.durationSeconds < requiredMinDurationSeconds) {
        return refuse("case_duration_bound_undercount", {
          runSha256,
          caseId,
          sessionIndex: i,
          role: sp.role,
          declaredDurationSeconds: sp.durationSeconds,
          requiredMinDurationSeconds,
        });
      }
      if (entry.audioInputMaxSecondsPerUnit * 1000 < sessionClipMs) {
        return refuse("budget_unverified", { runSha256, caseId });
      }
    }
    for (const requiredClip of contract.requiredAudioClips) {
      const key = `${requiredClip.role}:${requiredClip.turnId}:${requiredClip.sha256}`;
      if (!seenRequiredClipKeys.has(key)) {
        return refuse("case_audio_clip_mismatch", {
          runSha256,
          caseId,
          missingTurnId: requiredClip.turnId,
          expectedRole: requiredClip.role,
        });
      }
    }

    if (
      provider === "openai_realtime" &&
      entry.maxContextTextTokensPerSession > baseTextTokens
    ) {
      return refuse("budget_unverified", {
        runSha256,
        caseId,
        detail: "openai_text_tokens_exceed_fixed_overhead_range",
      });
    }
    expectedRoles.set(
      `session:${caseId}`,
      entry.sessionPlans.map((sp) => sp.role),
    );
  }

  if (readonlyProbe === "separate_probe") {
    expectedRoles.set(
      `probe:${PROBE_OUTPUT_CASE_ID}`,
      Array(executionPlan.readonlyProbe.sessions).fill("probe"),
    );
  }
  // Nothing on the SIP path truncates provider output: the Worker forwards the
  // whole stream, and a provider may deliver faster than real time (measured
  // 183 s over 180 s). Only the controller-bound synthetic output plan,
  // matched to each connection's verified role and wire format, regenerated and
  // recounted here, gives a bound; without it every case is refused.
  const outputBounds = verifiedOutputBounds(
    executionPlan,
    provider,
    expectedRoles,
  );
  if (!outputBounds) {
    return refuse("sip_provider_output_unbounded", { runSha256 });
  }

  // Pass 2: verify declared per-unit bounds against role-verified output bounds
  // and build priced session list and breakdown.
  for (const caseId of cases) {
    const entry = planById.get(caseId);
    const componentSessions =
      entry.conversationSessions +
      entry.reconnectSessions +
      entry.confirmationOrTranscriptionSessions +
      entry.recordingConsentSessions;
    const caseVerifiedSeconds = outputBounds.sessions.get(caseId);
    const pricedOutPerUnit = entry.sessionDurationsSeconds.map(
      (durationSeconds, sessionIndex) =>
        outputPerUnitFor(caseVerifiedSeconds[sessionIndex], durationSeconds),
    );
    if (
      entry.audioInputMaxSecondsPerUnit < baseAudioIn ||
      entry.audioOutputMaxSecondsPerUnit < Math.max(...pricedOutPerUnit) ||
      entry.maxContextTextTokensPerSession < baseTextTokens ||
      entry.ttsChars < baseTtsChars
    ) {
      return refuse("budget_unverified", { runSha256, caseId });
    }

    for (const [
      sessionIndex,
      durationSeconds,
    ] of entry.sessionDurationsSeconds.entries()) {
      caseSessionsList.push({
        durationSeconds,
        // Continuous SIP frames (silence included) reach the provider for the
        // whole session, so each 60 s unit carries up to 60 s of input, not
        // only the declared clips.
        audioInputMaxSecondsPerUnit: Math.max(
          entry.audioInputMaxSecondsPerUnit,
          EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
        ),
        audioOutputMaxSecondsPerUnit: pricedOutPerUnit[sessionIndex],
        maxContextTextTokensPerSession: entry.maxContextTextTokensPerSession,
      });
    }
    actualCaseSessions += componentSessions;
    totalCaseTtsChars += entry.ttsChars;
    totalGeoQuotaUsdMicros += entry.geoQuotaUsdMicros;
    perCaseBreakdown.push({
      caseId,
      sessions: componentSessions,
      conversationSessions: entry.conversationSessions,
      reconnectSessions: entry.reconnectSessions,
      confirmationOrTranscriptionSessions:
        entry.confirmationOrTranscriptionSessions,
      recordingConsentMode: entry.recordingConsentMode,
      recordingConsentSessions: entry.recordingConsentSessions,
      sessionDurationsSeconds: [...entry.sessionDurationsSeconds],
      ttsChars: entry.ttsChars,
      geoQuotaUsdMicros: entry.geoQuotaUsdMicros,
      preparedQuotaUsdMicros: entry.preparedQuotaUsdMicros,
    });
  }

  // Anti-self-comparison: check actual plan sum against binding receipt declarations.
  const actualTotalSessions = actualCaseSessions + probeSessions;
  if (
    actualCaseSessions !== bindingReceipt.declaredCaseSessions ||
    actualTotalSessions !== bindingReceipt.declaredTotalSessions
  ) {
    return refuse("case_session_mismatch", {
      runSha256,
      actualCaseSessions,
      declaredCaseSessions: bindingReceipt.declaredCaseSessions,
      actualTotalSessions,
      declaredTotalSessions: bindingReceipt.declaredTotalSessions,
      sessionDelta: actualTotalSessions - bindingReceipt.declaredTotalSessions,
    });
  }

  if (actualTotalSessions > EXECUTION_ENVELOPE.maxTotalProviderSessions) {
    return refuse("session_count_exceeds_envelope", {
      runSha256,
      caseSessions: actualCaseSessions,
      probeSessions,
      projectedSessions: actualTotalSessions,
      maxTotalProviderSessions: EXECUTION_ENVELOPE.maxTotalProviderSessions,
    });
  }

  if (hasSpokenConsent) {
    return refuse("unbounded_spoken_recording_consent", { runSha256 });
  }
  if (workerPolicy.recordingConsentAttached) {
    return refuse("unbounded_dtmf_recording_consent", { runSha256 });
  }

  const probe = executionPlan.readonlyProbe;
  const totalSessionsList =
    readonlyProbe === "separate_probe"
      ? [
          ...caseSessionsList,
          ...Array.from({ length: probe.sessions }, (_, probeIndex) => ({
            durationSeconds: probe.durationSeconds,
            // The SIP caller keeps sending frames (silence included) for the
            // whole call, and the Worker forwards them.
            audioInputMaxSecondsPerUnit: Math.max(
              baseAudioIn,
              EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
            ),
            audioOutputMaxSecondsPerUnit: outputPerUnitFor(
              outputBounds.probe[probeIndex],
              probe.durationSeconds,
            ),
            maxContextTextTokensPerSession: baseTextTokens,
          })),
        ]
      : caseSessionsList;

  const caseOnlyEstimate = estimateBoundedWorkloadBudget({
    provider,
    sessions: caseSessionsList,
    ttsCharsTotal: totalCaseTtsChars,
    extraQuotaUsdMicros: totalGeoQuotaUsdMicros,
    jobVcpu: executionPlan.compute.jobVcpu,
    jobMemoryGib: executionPlan.compute.jobMemoryGib,
    jobMaxSeconds: executionPlan.compute.jobMaxSeconds,
    maxBudgetUsdMicros: PER_RUN_CAP_USD_MICROS,
  });
  const totalEstimate = estimateBoundedWorkloadBudget({
    provider,
    sessions: totalSessionsList,
    ttsCharsTotal: totalCaseTtsChars + probe.ttsChars,
    extraQuotaUsdMicros: totalGeoQuotaUsdMicros,
    jobVcpu: executionPlan.compute.jobVcpu,
    jobMemoryGib: executionPlan.compute.jobMemoryGib,
    jobMaxSeconds: executionPlan.compute.jobMaxSeconds,
    maxBudgetUsdMicros: PER_RUN_CAP_USD_MICROS,
  });

  if (!caseOnlyEstimate.ok && caseOnlyEstimate.reason !== "budget_exhausted") {
    return refuse(caseOnlyEstimate.reason, { runSha256 });
  }
  if (!totalEstimate.ok && totalEstimate.reason !== "budget_exhausted") {
    return refuse(totalEstimate.reason, { runSha256 });
  }
  if (totalEstimate.estimatedUsdMicros === undefined) {
    return refuse(totalEstimate.reason, { runSha256 });
  }

  const projectedUsdMicros = totalEstimate.estimatedUsdMicros;
  const caseOnlyUsdMicros = caseOnlyEstimate.estimatedUsdMicros;
  if (projectedUsdMicros > effectiveCeilingUsdMicros) {
    const reason =
      readonlyProbe === "separate_probe" &&
      caseOnlyUsdMicros <= effectiveCeilingUsdMicros
        ? "readonly_probe_over_ceiling"
        : "budget_exhausted";
    return refuse(reason, {
      runSha256,
      sipSpecSha256: sipBudgetSpecSha256,
      sipPlanSha256: binding.sipPlanSha256,
      sipBindingSha256: binding.sipBindingSha256,
      readonlyProbe,
      caseSessions: actualCaseSessions,
      probeSessions,
      projectedSessions: actualTotalSessions,
      caseOnlyUsdMicros,
      projectedUsdMicros,
      shortfallUsdMicros: projectedUsdMicros - effectiveCeilingUsdMicros,
      remainingAfterHoldUsdMicros: governance.remainingUsdMicros,
      breakdownUsdMicros: totalEstimate.breakdownUsdMicros,
    });
  }

  if (bindingReceipt.declaredEstimatedUsdMicros !== projectedUsdMicros) {
    return refuse("sip_estimate_mismatch", {
      runSha256,
      declaredEstimatedUsdMicros: bindingReceipt.declaredEstimatedUsdMicros,
      projectedUsdMicros,
      estimateDeltaUsdMicros:
        projectedUsdMicros - bindingReceipt.declaredEstimatedUsdMicros,
    });
  }

  if (
    readonlyProbe === "separate_probe" &&
    !probe.coveredByControllerApproval
  ) {
    return refuse("readonly_probe_not_covered", {
      runSha256,
      sipSpecSha256: sipBudgetSpecSha256,
      sipPlanSha256: binding.sipPlanSha256,
      sipBindingSha256: binding.sipBindingSha256,
      readonlyProbe,
      caseSessions: actualCaseSessions,
      probeSessions,
      projectedSessions: actualTotalSessions,
      additionalSessionsRequired: probeSessions,
      caseOnlyUsdMicros,
      projectedUsdMicros,
      shortfallUsdMicros: 0,
      remainingAfterHoldUsdMicros: governance.remainingUsdMicros,
      breakdownUsdMicros: totalEstimate.breakdownUsdMicros,
      perCaseBreakdown,
    });
  }

  return {
    ok: true,
    estimable: true,
    formalUpperBoundVerified: false,
    boundSource: executionPlan.boundSource,
    liveAuthorized: false,
    livePasses: 0,
    reservable: false,
    reason: null,
    runSha256,
    sipSpecSha256: sipBudgetSpecSha256,
    sipPlanSha256: binding.sipPlanSha256,
    sipBindingSha256: binding.sipBindingSha256,
    readonlyProbe,
    caseSessions: actualCaseSessions,
    probeSessions,
    projectedSessions: actualTotalSessions,
    costUnits: totalEstimate.costUnits,
    caseOnlyUsdMicros,
    projectedUsdMicros,
    shortfallUsdMicros: 0,
    remainingAfterHoldUsdMicros: governance.remainingUsdMicros,
    singleBookingReceiptDeduped: true,
    breakdownUsdMicros: totalEstimate.breakdownUsdMicros,
    perCaseBreakdown,
  };
}

// Legacy comparison path preserved verbatim for the 7 legacy #3752 cases.
// request/control are the unchanged D2 CI objects. An approved amount is not
// permission for one more call.
export function inspectSipWithReadonlyProbe(request, control) {
  const checked = preflightApprovedD2(request, control);
  if (!checked.ok) return refuse(checked.reason);
  if (checked.profile !== LIVE) return refuse("not_live_profile");
  const { cases, scope } = request.provider.run;
  const lines = cases.map((id) => inspectSipCase(id, scope.provider));
  const unavailable = lines.find((line) => !line.referenceSeconds);
  if (unavailable) return refuse(unavailable.reason);
  const count = lines.reduce((n, row) => n + row.referenceSeconds.length, 0);
  if (count !== checked.sessions) return refuse("case_session_mismatch");

  const projection = previewBudgetWithReadonlyProbe(cases, scope.provider);
  if (projection.reason) return refuse(projection.reason);
  const { sessions, usdMicros } = projection;
  if (
    sessions !== count + 1 ||
    sessions > EXECUTION_ENVELOPE.maxTotalProviderSessions ||
    !Number.isSafeInteger(usdMicros) ||
    usdMicros <= checked.reservedUsdMicros
  ) {
    return refuse("projection_unverified");
  }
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

// Independent controller-bound SIP offline estimator. Decoupled from legacy
// preflightProvider / reserveRunBudget so cases like VA-B01 can be validated
// and priced against an independent controller-bound SIP execution plan while
// preserving every D2 governance, ledger, cap, and authorization rule.
// Always returns liveAuthorized: false, livePasses: 0, reservable: false.
export function preflightSipBudget(request, control, sipControl, deps) {
  const governance = verifyD2GovernanceForSip(request, control);
  if (!governance.ok) return governance;

  const binding = verifySipControlBinding(request, control, sipControl);
  if (!binding.ok) return refuse(binding.reason);

  return evaluateIndependentSipPlan(request, governance, binding, deps);
}
