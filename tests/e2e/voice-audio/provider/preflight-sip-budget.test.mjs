// Offline controller-bound SIP preflight verification for VOICE-E2E-LIVE-PROVIDER-001-DEV-7.
// Uses synthetic controller fixtures only. Never imported by any hosted entrypoint.
// All results remain liveAuthorized: false, livePasses: 0, reservable: false.
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Socket } from "node:net";
import { after, mock, test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { createResourceReadback } from "../compose/resource-readback.mjs";
import { preflightApprovedD2 } from "../ci/d2-approval.mjs";
import {
  LIVE,
  artifactRef,
  digestBytes,
  fixtureSha256,
  manifestBytes,
  manifestSha256,
} from "../evidence/format.mjs";
import {
  CONSERVATIVE_PRICING_SCHEDULE,
  EXECUTION_ENVELOPE,
  estimateBoundedWorkloadBudget,
  reserveRunBudget,
} from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  PINNED_PRICED_PROFILES,
  preflightProvider,
  pricingSha256,
} from "./preflight.mjs";
import {
  SIP_BUDGET_SPEC,
  inspectSipCase,
  inspectSipWithReadonlyProbe,
  preflightSipBudget as preflightSipBudgetWith,
  sipBudgetSpecBytes,
  sipBudgetSpecSha256,
  syntheticSipBoundContractForCase,
} from "./sip-budget.mjs";

// Under `node --import tsx` (SIP_REAL_RESOLVERS=1, and the child that the last
// test spawns) preflightSipBudget loads the Worker's real resolvers. A plain
// `node` (the hosted offline runner) cannot load that TypeScript, so there the
// same resolver contract is injected as the faithful stand-in below.
const REAL_RESOLVERS = process.env.SIP_REAL_RESOLVERS === "1";
const STAND_IN_RESOLVERS = {
  // Mirrors dialogue-provider-composition.ts / worker-profile.ts for the two
  // pinned profiles: what the real worker resolves from `env`.
  checkWorkerProfileConsistency(approved, env) {
    const routeEnabled = env.VOICE_NATIVE_ROUTE_ENABLED === "true";
    const hostedTransportConfigured =
      routeEnabled && env.VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED === "true";
    const hasKey = Boolean(env.VOICE_NATIVE_REALTIME_API_KEY);
    const hasGemini = Boolean(
      env.VOICE_NATIVE_GEMINI_PROJECT &&
      env.VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN === "true",
    );
    const mode = env.VOICE_NATIVE_PROVIDER;
    const provider =
      mode === "gemini_live" && hasGemini
        ? "gemini_live"
        : mode === "openai_realtime" && hasKey
          ? "openai_realtime"
          : undefined;
    const match = (ok) => ({ status: ok ? "match" : "mismatch" });
    const unconfirmed = { status: "unconfirmed" };
    const gemini = provider === "gemini_live";
    return {
      routeEnabled,
      hostedTransportConfigured,
      fields: {
        provider: match(provider === approved.provider),
        model: match(
          gemini
            ? (env.VOICE_NATIVE_GEMINI_MODEL_ID ||
                "gemini-live-2.5-flash-native-audio") === approved.model
            : provider === "openai_realtime" &&
                approved.model === "gpt-realtime",
        ),
        region: gemini
          ? match(
              (env.VOICE_NATIVE_GEMINI_LOCATION || "us-central1") ===
                approved.region,
            )
          : unconfirmed,
        protocol: gemini ? unconfirmed : match(approved.protocol === "ga"),
      },
    };
  },
  composeConfirmationTtsProvider({ env }) {
    const explicit = env.VOICE_CONFIRMATION_TTS_PROVIDER?.trim().toLowerCase();
    const google = ["google_cloud", "google_cloud_tts", "gcp"].includes(
      explicit,
    );
    const project =
      env.VOICE_CONFIRMATION_TTS_GCP_PROJECT || env.VOICE_NATIVE_GEMINI_PROJECT;
    if (google && project) {
      return { productionCapable: true, providerName: "google_cloud_tts" };
    }
    if (explicit === "openai" || explicit === "openai_tts") {
      return { productionCapable: true, providerName: "openai_tts" };
    }
    return { productionCapable: false, providerName: "none" };
  },
};
const preflightSipBudget = (request, control, sipControl) =>
  preflightSipBudgetWith(request, control, sipControl, {
    ...(REAL_RESOLVERS ? {} : { workerResolvers: STAND_IN_RESOLVERS }),
  });

const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
after(() => {
  mock.restoreAll();
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
});

const USD = 1_000_000;
const CI_TASK = "VOICE-E2E-CI-001";
const SIP_TASK = "VOICE-E2E-LIVE-PROVIDER-001-DEV-7";
const candidateSha = "ab".repeat(20);
const now = "2026-12-26T12:00:00.000Z";
const validFrom = "2026-12-26T11:00:00.000Z";
const validUntil = "2026-12-26T13:00:00.000Z";
const id = (label) => digestBytes("fixture:" + label);
const modules = Buffer.from("synthetic PBX manifest");
const current = { runId: 9_000, attempt: 1 };
const owner = { login: "ajoe734", id: 169176954 };
const { cases: catalogue } = loadCaseMap();
const byId = new Map(catalogue.map((row) => [row.case_id, row]));

const BASE_AUDIO_IN = EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds;
const BASE_AUDIO_OUT = Math.max(
  EXECUTION_ENVELOPE.perCaseProviderOutputAudioMaxSeconds,
  EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
);
const BASE_TEXT_TOKENS =
  CONSERVATIVE_PRICING_SCHEDULE.gemini_live_max_context_text_tokens_per_session;
const BASE_TTS_CHARS =
  CONSERVATIVE_PRICING_SCHEDULE.cloud_tts_max_chars_per_case;

const TTS_ENV = {
  NODE_ENV: "test",
  VOICE_NATIVE_ROUTE_ENABLED: "true",
  VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
  VOICE_CONFIRMATION_READBACK_MODE: "tts_only",
  VOICE_CONFIRMATION_TTS_URL: "http://127.0.0.1:8081/speech",
  VOICE_CONFIRMATION_TTS_PROVIDER: "google_cloud",
  VOICE_CONFIRMATION_TTS_GCP_PROJECT: "synthetic-project",
  VOICE_CONFIRMATION_TTS_USE_METADATA_TOKEN: "true",
};
// De-identified settings (secrets are only ever "<secret>") that the real
// worker resolvers accept for each pinned profile.
const PROVIDER_ENV = {
  gemini_live: {
    ...TTS_ENV,
    VOICE_NATIVE_PROVIDER: "gemini_live",
    VOICE_NATIVE_GEMINI_PROJECT: "synthetic-project",
    VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
  },
  openai_realtime: {
    ...TTS_ENV,
    VOICE_NATIVE_PROVIDER: "openai_realtime",
    VOICE_NATIVE_REALTIME_API_KEY: "<secret>",
  },
};
// An override of null removes the setting.
function envFor(provider, overrides = {}) {
  const env = { ...PROVIDER_ENV[provider] };
  for (const [name, value] of Object.entries(overrides)) {
    if (value === null) delete env[name];
    else env[name] = value;
  }
  return env;
}
const WORKER_ENV = envFor("gemini_live");
const OTHER_STAGES = {
  api_db: { POSTGRES_DB: "synthetic" },
  asterisk: {
    "etc/ari.conf": "[media-spike]\ntype=user\npassword = <secret>\n",
    "etc/pjsip.conf": "[spike-endpoint]\nallow=ulaw\n",
  },
};
// scope.configSha256 as compose/resource-readback.mjs builds it: a digest of
// every process stage's settings, not of the Worker alone.
const configDigest = (env) =>
  manifestSha256({
    api_db: OTHER_STAGES.api_db,
    asterisk: OTHER_STAGES.asterisk,
    worker: env,
  });
const corpusUrl = new URL(
  "../../../fixtures/voice-audio-e2e/manifest.json",
  import.meta.url,
);
const corpusManifest = JSON.parse(readFileSync(corpusUrl, "utf8"));
const corpusFiles = Object.fromEntries(
  corpusManifest.utterances
    .flatMap(({ original, transcoded }) => [original, transcoded])
    .map(({ location }) => [
      location,
      readFileSync(new URL(location, corpusUrl)),
    ]),
);
const CORPUS_SHA256 = (
  await createResourceReadback({
    readCorpus: () => ({ manifest: corpusManifest, files: corpusFiles }),
  }).asterisk({}, {})
).corpusSha256;

function proposal(costCeilingUsdMicros = 5 * USD) {
  return {
    cases: ["VA-R03"],
    projectIdHash: id("project"),
    runnerIdHash: id("runner"),
    runtimePrincipalHash: id("principal"),
    dataScope: "isolated_synthetic",
    validFrom,
    validUntil,
    scope: {
      candidateSha,
      candidateIdHash: id("candidate"),
      apiImageDigest: "sha256:" + id("api"),
      workerImageDigest: "sha256:" + id("worker"),
      pbxPackageDigest: "sha256:" + id("pbx"),
      pbxModuleManifest: artifactRef(digestBytes(modules)),
      schemaVersion: "1",
      migrationSha256: id("migration"),
      fixtureSha256,
      dataSha256: id("data"),
      configSha256: configDigest(WORKER_ENV),
      corpusSha256: CORPUS_SHA256,
      promptSha256: id("prompt"),
      toolSchemaSha256: id("tools"),
      environment: "isolated_hosted",
      runNamespaceHash: id("namespace"),
      evidenceClass: LIVE,
      provider: "gemini_live",
      model: "gemini-live-2.5-flash-native-audio",
      region: "us-central1",
      protocol: "v1beta1",
      profile: LIVE,
      audioProfile: {
        codec: "PCMU",
        sampleRateHz: 8000,
        channels: 1,
        packetizationMs: 20,
      },
      costCeilingUsdMicros,
      pricingSha256,
    },
  };
}

function githubEnvironment() {
  return {
    id: 32109693788,
    node_id: "EN_kwDOSAWuXc8AAAAHeeMLXA",
    name: "voice-audio-d2",
    created_at: "2026-12-25T09:55:38Z",
    updated_at: "2026-12-25T09:55:38Z",
    can_admins_bypass: true,
    protection_rules: [
      {
        id: 78154491,
        type: "required_reviewers",
        prevent_self_review: false,
        reviewers: [
          { type: "User", reviewer: { ...owner, type: "User", node_id: "U" } },
        ],
      },
    ],
    deployment_branch_policy: null,
  };
}

function past(runId, reserved, { settled, receipt, staged, ...change } = {}) {
  const record = {
    version: 1,
    taskId: CI_TASK,
    runId,
    attempt: 1,
    candidateSha,
    reservedUsdMicros: reserved,
    ...(settled === undefined ? {} : { settledUsdMicros: settled }),
    ...change,
  };
  if (settled === undefined || receipt === false) return { record };
  const bytes = manifestBytes(record);
  record.settlementReceipt = artifactRef(digestBytes(bytes));
  return staged === false ? { record } : { record, bytes };
}

function ledger(entries) {
  return {
    readAt: now,
    runs: [
      ...entries.map(({ record }) => ({
        runId: record.runId,
        attempt: record.attempt,
        recordSha256: manifestSha256(record),
      })),
      { ...current },
    ],
    records: entries.map(({ record }) => record),
    receipts: new Map(
      entries
        .filter(({ bytes }) => bytes)
        .map(({ record, bytes }) => [record.settlementReceipt.uri, bytes]),
    ),
  };
}

function fixture({ entries = [], run = proposal() } = {}) {
  const receipt = {
    version: 1,
    taskId: "VOICE-E2E-LIVE-PROVIDER-001",
    decision: "approved",
    approverIdHash: id("approver"),
    run: structuredClone(run),
  };
  const executionAuthorization = artifactRef(manifestSha256(receipt));
  return {
    request: {
      candidateSha,
      profile: LIVE,
      provider: { run, output: [] },
    },
    control: {
      hosted: {
        event: "workflow_dispatch",
        candidateSha,
        checkoutSha: candidateSha,
        provider: { now, receipt, executionAuthorization },
        pricing: { sha256: pricingSha256, validFrom, validUntil },
        artifacts: new Map([
          [executionAuthorization.uri, manifestBytes(receipt)],
          [run.scope.pbxModuleManifest.uri, modules],
        ]),
      },
      run: { ...current },
      approval: {
        taskId: CI_TASK,
        approverIdHash: receipt.approverIdHash,
        authorizationSha256: executionAuthorization.sha256,
        history: [
          {
            state: "approved",
            comment: "",
            environments: [{ id: 32109693788, name: "voice-audio-d2" }],
            user: { ...owner },
          },
        ],
      },
      environment: { readAt: now, settings: githubEnvironment() },
      capabilities: {
        humanAudio: false,
        pilot: false,
        outboundCall: false,
        pstn: false,
        productionData: false,
        realPsp: false,
        sms: false,
      },
      spend: ledger(entries),
    },
  };
}

function defaultCasePlan(caseId, provider, overrides = {}) {
  const row = byId.get(caseId);
  const contract = syntheticSipBoundContractForCase(caseId, provider);
  const requiresGeo = Boolean(
    contract?.requiresGeoQuota || row?.prerequisites?.geo,
  );
  let conversationSessions = 1;
  // The worker retries a lost session twice (BACKOFF_MS) and never resets:
  // two reconnects is the only bound that is proven for every case.
  let reconnectSessions = 2;
  let confirmationOrTranscriptionSessions = 0;
  let recordingConsentMode = "disabled_or_dtmf_only";
  let recordingConsentSessions = 0;
  let readonlyToolPlan;
  let bookingReceiptReuse;

  if (caseId === "VA-B01") {
    conversationSessions = 1;
    reconnectSessions = 2;
    confirmationOrTranscriptionSessions = 1;
    bookingReceiptReuse = {
      createdAtStep: 2,
      reusedAtSteps: [3],
      chargedCount: 1,
      step3AdditionalSessions: 0,
      step3AdditionalUsdMicros: 0,
    };
  } else if (caseId === "VA-R03") {
    readonlyToolPlan = {
      mode: "dual_readonly_tools",
      separateFromL02Probe: true,
      tools: ["get_booking", "search_service_knowledge"],
    };
  } else if (caseId === "VA-R06") {
    conversationSessions = 1;
    reconnectSessions = 2;
    confirmationOrTranscriptionSessions = 3;
  } else if (caseId === "VA-R05") {
    if (provider === "gemini_live") {
      conversationSessions = 1;
      reconnectSessions = 2;
      confirmationOrTranscriptionSessions = 1;
    } else {
      conversationSessions = 1;
      reconnectSessions = 2;
      confirmationOrTranscriptionSessions = 5;
    }
  }

  const finalConv = overrides.conversationSessions ?? conversationSessions;
  const finalReconnect = overrides.reconnectSessions ?? reconnectSessions;
  const finalConf =
    overrides.confirmationOrTranscriptionSessions ??
    confirmationOrTranscriptionSessions;
  const finalConsentMode =
    overrides.recordingConsentMode ?? recordingConsentMode;
  const finalConsent =
    overrides.recordingConsentSessions ?? recordingConsentSessions;

  const roleList = [
    ...Array(finalConv).fill("conversation"),
    ...Array(finalReconnect).fill("reconnect"),
    ...Array(finalConf).fill("confirmation_or_transcription"),
    ...Array(finalConsent).fill("recording_consent"),
  ];
  const defaultDurations = roleList.map((role) =>
    contract ? contract.roles[role].minDurationSeconds : 60,
  );
  const sessionDurationsSeconds =
    overrides.sessionDurationsSeconds ?? defaultDurations;

  const attachedRoles = new Set();
  const buildSessionPlans = () => {
    const count = sessionDurationsSeconds.length;
    const plans = [];
    for (let i = 0; i < count; i++) {
      const role = roleList[i] ?? "conversation";
      const entry = {
        role,
        durationSeconds: sessionDurationsSeconds[i],
      };
      if (contract && !attachedRoles.has(role)) {
        const clips = contract.requiredAudioClips
          .filter((clip) => clip.role === role)
          .map(({ turnId, sha256, durationMs }) => ({
            turnId,
            sha256,
            durationMs,
          }));
        if (clips.length > 0) {
          entry.audioClips = clips;
        }
        attachedRoles.add(role);
      }
      plans.push(entry);
    }
    return plans;
  };
  const sessionPlans = overrides.sessionPlans ?? buildSessionPlans();

  return {
    caseId,
    mediaPath: "sip_pbx",
    hardBoundStatus: "verified_hard_bound",
    conversationSessions: finalConv,
    reconnectSessions: finalReconnect,
    confirmationOrTranscriptionSessions: finalConf,
    recordingConsentMode: finalConsentMode,
    recordingConsentSessions: finalConsent,
    sessionDurationsSeconds,
    sessionPlans,
    audioInputMaxSecondsPerUnit: BASE_AUDIO_IN,
    audioOutputMaxSecondsPerUnit: BASE_AUDIO_OUT,
    maxContextTextTokensPerSession: BASE_TEXT_TOKENS,
    ttsChars: BASE_TTS_CHARS,
    geoQuotaUsdMicros: requiresGeo ? 50_000 : 0,
    preparedQuotaUsdMicros: 0,
    evidenceRefs: contract
      ? [...contract.requiredEvidenceRefs]
      : [`synthetic:${caseId}`],
    ...(readonlyToolPlan ? { readonlyToolPlan } : {}),
    ...(bookingReceiptReuse ? { bookingReceiptReuse } : {}),
    ...overrides,
    ...(overrides.sessionPlans ? {} : { sessionPlans }),
  };
}

function estimateForPlan(executionPlan) {
  const formatTable =
    SIP_BUDGET_SPEC.providerOutputPolicy.formatsByProviderAndRole[
      executionPlan.provider
    ] ?? {};
  const connByKey = new Map();
  for (const conn of executionPlan.providerOutput?.connections ?? []) {
    connByKey.set(`${conn.kind}:${conn.caseId}:${conn.sessionIndex}`, conn);
  }
  const outputPerUnitFromConn = (
    kind,
    caseId,
    i,
    role,
    durationSeconds,
    fallback,
  ) => {
    const conn = connByKey.get(`${kind}:${caseId}:${i}`);
    const spec = formatTable[role];
    if (!conn || !spec || conn.format !== spec.formatId) return fallback;
    if (!spec.producesAudioOutput) return Math.max(BASE_AUDIO_OUT, 60);
    const bytes = conn.chunkBytes * conn.chunkCount;
    const verifiedSec = Math.ceil(bytes / spec.bytesPerSecond);
    const units =
      durationSeconds / EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds;
    return Math.max(BASE_AUDIO_OUT, 60, Math.ceil(verifiedSec / units));
  };
  const sessions = [];
  let ttsCharsTotal = 0;
  let extraQuotaUsdMicros = 0;
  for (const entry of executionPlan.cases) {
    entry.sessionDurationsSeconds.forEach((durationSeconds, i) => {
      const role = entry.sessionPlans?.[i]?.role ?? "conversation";
      sessions.push({
        durationSeconds,
        audioInputMaxSecondsPerUnit: Math.max(
          entry.audioInputMaxSecondsPerUnit,
          EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
        ),
        audioOutputMaxSecondsPerUnit: outputPerUnitFromConn(
          "session",
          entry.caseId,
          i,
          role,
          durationSeconds,
          entry.audioOutputMaxSecondsPerUnit,
        ),
        maxContextTextTokensPerSession: entry.maxContextTextTokensPerSession,
      });
    });
    ttsCharsTotal += entry.ttsChars;
    extraQuotaUsdMicros += entry.geoQuotaUsdMicros;
  }
  if (executionPlan.readonlyProbe.mode === "separate_probe") {
    for (let i = 0; i < executionPlan.readonlyProbe.sessions; i += 1) {
      const dur = executionPlan.readonlyProbe.durationSeconds;
      sessions.push({
        durationSeconds: dur,
        audioInputMaxSecondsPerUnit: Math.max(
          BASE_AUDIO_IN,
          EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
        ),
        audioOutputMaxSecondsPerUnit: outputPerUnitFromConn(
          "probe",
          "VA-L02",
          i,
          "probe",
          dur,
          BASE_AUDIO_OUT,
        ),
        maxContextTextTokensPerSession: BASE_TEXT_TOKENS,
      });
    }
    ttsCharsTotal += executionPlan.readonlyProbe.ttsChars;
  }
  const est = estimateBoundedWorkloadBudget({
    provider: executionPlan.provider,
    sessions,
    ttsCharsTotal,
    extraQuotaUsdMicros,
    jobVcpu: executionPlan.compute.jobVcpu,
    jobMemoryGib: executionPlan.compute.jobMemoryGib,
    jobMaxSeconds: executionPlan.compute.jobMaxSeconds,
  });
  return {
    sessionsCount: sessions.length,
    usdMicros: est.estimatedUsdMicros ?? 1,
  };
}

const EMPTY_SHA256 = createHash("sha256").digest("hex");

function outputConnection(provider, kind, caseId, sessionIndex, role, sec) {
  if (
    provider === "openai_realtime" &&
    role === "confirmation_or_transcription"
  ) {
    return {
      kind,
      caseId,
      sessionIndex,
      role,
      format: "openai_transcription_only",
      chunkBytes: 0,
      chunkCount: 0,
      fillByte: 0,
      sha256: EMPTY_SHA256,
    };
  }
  const isOpenAi = provider === "openai_realtime";
  const format = isOpenAi ? "openai_g711_ulaw_8000" : "gemini_pcm16_24000";
  const chunkBytes = isOpenAi ? 160 : 960;
  const bytesPerSecond = isOpenAi ? 8000 : 48000;
  const chunkCount = Math.round((sec * bytesPerSecond) / chunkBytes);
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(chunkBytes, 1);
  for (let i = 0; i < chunkCount; i += 1) hash.update(chunk);
  return {
    kind,
    caseId,
    sessionIndex,
    role,
    format,
    chunkBytes,
    chunkCount,
    fillByte: 1,
    sha256: hash.digest("hex"),
  };
}
function defaultOutputConnections(provider, cases, probeN, mode, sec) {
  const at = (kind, caseId, i, role, defaultSec) =>
    outputConnection(
      provider,
      kind,
      caseId,
      i,
      role,
      typeof sec === "function"
        ? sec(kind, caseId, i, role, defaultSec)
        : (sec ?? defaultSec),
    );
  const out = [];
  for (const c of cases) {
    c.sessionDurationsSeconds.forEach((dur, i) => {
      const role = c.sessionPlans?.[i]?.role ?? "conversation";
      out.push(at("session", c.caseId, i, role, dur));
    });
  }
  if (mode === "separate_probe") {
    for (let i = 0; i < probeN; i += 1) {
      out.push(at("probe", "VA-L02", i, "probe", 60));
    }
  }
  return out;
}

function sipControlFixture(
  pair,
  {
    readonlyProbe = "separate_probe",
    probeSessions,
    coveredByControllerApproval = false,
    boundSource = "synthetic_controller_fixture",
    casePlans,
    caseOverrides = {},
    planChanges = {},
    receiptChanges = {},
    workerEnv,
    otherStages = OTHER_STAGES,
    outputSeconds,
    outputConnections,
  } = {},
) {
  const run = pair.request.provider.run;
  const scope = run.scope;
  workerEnv ??= envFor(scope.provider);
  const resolvedProbeSessions =
    probeSessions ?? (readonlyProbe === "separate_probe" ? 3 : 0);
  const cases =
    casePlans ??
    run.cases.map((caseId) =>
      defaultCasePlan(caseId, scope.provider, caseOverrides[caseId] ?? {}),
    );
  const executionPlan = {
    version: 1,
    taskId: SIP_TASK,
    specSha256: sipBudgetSpecSha256,
    boundSource,
    pricingVersion: CONSERVATIVE_PRICING_SCHEDULE.pricing_version,
    pricingSha256,
    provider: scope.provider,
    model: scope.model,
    protocol: scope.protocol,
    region: scope.region,
    workerConfig: { env: workerEnv, otherStages },
    compute: {
      jobMaxSeconds: EXECUTION_ENVELOPE.taskTimeoutSeconds,
      jobVcpu: 1,
      jobMemoryGib: 1,
    },
    readonlyProbe:
      readonlyProbe === "separate_probe"
        ? {
            mode: "separate_probe",
            sessions: resolvedProbeSessions,
            durationSeconds:
              EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds,
            ttsChars: BASE_TTS_CHARS,
            canaryCaseId: "VA-L02",
            expectedTool: "search_service_knowledge",
            satisfiesCatalogueCases: false,
            coveredByControllerApproval,
          }
        : {
            mode: "none",
            sessions: resolvedProbeSessions,
            durationSeconds: 0,
            ttsChars: 0,
            canaryCaseId: null,
            expectedTool: null,
            satisfiesCatalogueCases: false,
            coveredByControllerApproval: false,
          },
    providerOutput: {
      version: 1,
      connections:
        outputConnections ??
        defaultOutputConnections(
          scope.provider,
          cases,
          resolvedProbeSessions,
          readonlyProbe,
          outputSeconds,
        ),
    },
    cases,
    ...planChanges,
  };

  const defaultCaseSessions = cases.reduce(
    (sum, entry) => sum + entry.sessionDurationsSeconds.length,
    0,
  );
  const computed = estimateForPlan(executionPlan);
  const stagedPlanBytes = manifestBytes(executionPlan);
  const planSha256 = digestBytes(stagedPlanBytes);

  const bindingReceipt = {
    version: 1,
    taskId: SIP_TASK,
    specSha256: sipBudgetSpecSha256,
    planSha256,
    runSha256: manifestSha256(run),
    authorizationSha256: pair.control.approval.authorizationSha256,
    approverIdHash: pair.control.approval.approverIdHash,
    pricingSha256,
    provider: scope.provider,
    model: scope.model,
    protocol: scope.protocol,
    region: scope.region,
    readonlyProbe,
    probeSessions: resolvedProbeSessions,
    declaredCaseSessions: Math.max(1, defaultCaseSessions),
    declaredTotalSessions: Math.max(
      1,
      defaultCaseSessions + resolvedProbeSessions,
    ),
    declaredEstimatedUsdMicros: Math.max(1, computed.usdMicros),
    singleBookingReceiptDeduped: true,
    perRunCapUsdMicros: 5 * USD,
    totalCapUsdMicros: 20 * USD,
    maxTotalProviderSessions: 8,
    ...receiptChanges,
  };
  const stagedBindingBytes = manifestBytes(bindingReceipt);
  return {
    specArtifact: artifactRef(sipBudgetSpecSha256),
    stagedSpecBytes: Buffer.from(sipBudgetSpecBytes),
    executionPlan,
    planArtifact: artifactRef(planSha256),
    stagedPlanBytes,
    bindingReceipt,
    bindingArtifact: artifactRef(digestBytes(stagedBindingBytes)),
    stagedBindingBytes,
  };
}

function prepareFor(profile, ids, cap = 5 * USD, entries = []) {
  const run = proposal(cap);
  run.cases = ids;
  Object.assign(run.scope, profile, {
    configSha256: configDigest(envFor(profile.provider)),
  });
  return fixture({ run, entries });
}

function assertRefusedNeverAuthorized(result, expectedReason, label) {
  assert.equal(result.ok, false, label);
  assert.equal(result.reason, expectedReason, label);
  assert.equal(result.liveAuthorized, false, label);
  assert.equal(result.livePasses, 0, label);
  assert.equal(result.reservable, false, label);
  return result;
}

function assertOfflineEstimateOnly(result, label) {
  assert.equal(result.ok, true, label);
  assert.equal(result.estimable, true, label);
  assert.equal(result.formalUpperBoundVerified, false, label);
  assert.equal(result.boundSource, "synthetic_controller_fixture", label);
  assert.equal(result.liveAuthorized, false, label);
  assert.equal(result.livePasses, 0, label);
  assert.equal(result.reservable, false, label);
  assert.equal(result.reason, null, label);
  return result;
}

for (const profile of PINNED_PRICED_PROFILES) {
  const { provider } = profile;
  const isGemini = provider === "gemini_live";
  const unitMicros = isGemini ? 58_800 : 350_000;

  test(
    provider +
      " preserves legacy D2 refusal and matches all 13 control scenarios",
    () => {
      const checkBoth = (
        pair,
        expectedReason,
        label,
        opts = {},
        legacyReason = expectedReason,
      ) => {
        const legacy = assertRefusedNeverAuthorized(
          inspectSipWithReadonlyProbe(pair.request, pair.control),
          legacyReason,
          `inspect:${provider}:${label}`,
        );
        const bound = assertRefusedNeverAuthorized(
          preflightSipBudget(
            pair.request,
            pair.control,
            sipControlFixture(pair, opts),
          ),
          expectedReason,
          `bound:${provider}:${label}`,
        );
        return { legacy, bound };
      };

      // The legacy entry prices R03 as 2 connections; the SIP plan prices R03
      // as 3 (conversation + 2 reconnects) plus the probe's connection and its
      // two possible reconnects, each with a full minute of caller frames.
      const legacyPrice = isGemini ? 123_530 : 416_650;
      const price = isGemini ? 389_450 : 2_136_650;
      const base = checkBoth(
        prepareFor(profile, ["VA-R03"]),
        "readonly_probe_not_covered",
        "baseline two connections",
      );
      assert.equal(base.bound.projectedSessions, 6);
      assert.equal(base.bound.additionalSessionsRequired, 3);
      assert.equal(base.legacy.projectedSessions, 2);
      assert.equal(base.legacy.projectedUsdMicros, legacyPrice);
      assert.equal(base.bound.projectedUsdMicros, price);

      const short = checkBoth(
        prepareFor(profile, ["VA-R03"], price - 1),
        "readonly_probe_over_ceiling",
        "one micro short",
        {},
        "readonly_probe_not_covered",
      );
      assert.equal(short.bound.shortfallUsdMicros, 1);
      const legacyShortPair = prepareFor(profile, ["VA-R03"], legacyPrice - 1);
      const legacyShort = {
        legacy: assertRefusedNeverAuthorized(
          inspectSipWithReadonlyProbe(
            legacyShortPair.request,
            legacyShortPair.control,
          ),
          "readonly_probe_over_ceiling",
          "legacy one micro short",
        ),
      };
      assert.equal(legacyShort.legacy.shortfallUsdMicros, 1);

      const exact = checkBoth(
        prepareFor(profile, ["VA-R03"], price),
        "readonly_probe_not_covered",
        "exact ceiling still uncovered",
      );
      assert.equal(exact.bound.shortfallUsdMicros, 0);

      checkBoth(
        prepareFor(profile, ["VA-R03"], 5 * USD + 1),
        "invalid_cost_ceiling",
        "over five",
      );

      const three = [past(1, 5 * USD), past(2, 5 * USD), past(3, 5 * USD)];
      const settled = past(4, 1, { settled: 0 });
      const exactTwenty = checkBoth(
        prepareFor(profile, ["VA-R03"], 5 * USD, [...three, settled]),
        "readonly_probe_not_covered",
        "ledger at 20 including ceiling, receipt counted once",
      );
      assert.equal(exactTwenty.bound.remainingAfterHoldUsdMicros, 0);

      checkBoth(
        prepareFor(profile, ["VA-R03"], 5 * USD, [
          ...three,
          past(4, 1, { settled: 0, staged: false }),
        ]),
        "total_budget_exhausted",
        "missing settlement, one micro over",
      );

      checkBoth(
        prepareFor(profile, ["VA-R03"], 5 * USD, [settled, settled]),
        "ledger_duplicate",
        "duplicate ledger",
      );

      let mutated = prepareFor(profile, ["VA-R03"]);
      mutated.request.provider.run.scope.candidateSha = "cd".repeat(20);
      checkBoth(mutated, "authorization_scope_mismatch", "candidate changed");

      mutated = prepareFor(profile, ["VA-R03"]);
      mutated.control.hosted.provider.now = validUntil;
      checkBoth(mutated, "outside_authorization_window", "expired");

      mutated = prepareFor(profile, ["VA-R03"]);
      mutated.control.hosted.artifacts.clear();
      const missingArtifact = preflightApprovedD2(
        mutated.request,
        mutated.control,
      );
      assert.equal(missingArtifact.ok, false);
      checkBoth(mutated, missingArtifact.reason, "artifact missing");

      // Legacy preflightApprovedD2 / inspectSipWithReadonlyProbe MUST still refuse VA-B01, VA-B06, VA-G08.
      assertRefusedNeverAuthorized(
        inspectSipWithReadonlyProbe(
          prepareFor(profile, ["VA-B01"]).request,
          prepareFor(profile, ["VA-B01"]).control,
        ),
        "budget_unverified",
        "legacy B01 stays refused",
      );
      assertRefusedNeverAuthorized(
        inspectSipWithReadonlyProbe(
          prepareFor(profile, ["VA-R03", "VA-B06"]).request,
          prepareFor(profile, ["VA-R03", "VA-B06"]).control,
        ),
        "budget_unverified",
        "legacy unpriced B06 stays refused",
      );
      assertRefusedNeverAuthorized(
        inspectSipWithReadonlyProbe(
          prepareFor(profile, ["VA-G08"]).request,
          prepareFor(profile, ["VA-G08"]).control,
        ),
        "budget_unverified",
        "legacy G08 stays refused",
      );
    },
  );

  test(
    provider +
      " preserves legacy 86-case and 127-subset refusal parity for inspectSipWithReadonlyProbe",
    () => {
      const referenceIds = [];
      let d2Count = 0;
      for (const row of catalogue) {
        const caseId = row.case_id;
        const sipClass = inspectSipCase(caseId, provider);
        if (!row.prerequisites.d2) {
          assert.equal(sipClass.reason, "outside_d2");
          continue;
        }
        d2Count++;
        const pair = prepareFor(profile, [caseId]);
        const old = preflightProvider(
          pair.request.provider,
          pair.control.hosted.provider,
        );
        const hosted = preflightApprovedD2(pair.request, pair.control);
        const legacy = inspectSipWithReadonlyProbe(pair.request, pair.control);
        assert.equal(hosted.liveAuthorized, false);
        assert.equal(legacy.liveAuthorized, false);
        assert.equal(legacy.reservable, false);
        if (!old.ok) {
          assert.equal(legacy.reason, old.reason, caseId);
        } else {
          referenceIds.push(caseId);
          assert.equal(legacy.caseSessions, old.sessions, caseId);
        }
      }
      assert.equal(catalogue.length, 86);
      assert.equal(d2Count, 77);
      assert.equal(referenceIds.length, 7);

      let costed = 0;
      let refused = 0;
      for (let mask = 1; mask < 1 << referenceIds.length; mask++) {
        const selected = referenceIds.filter((_, i) => (mask >> i) & 1);
        const pair = prepareFor(profile, selected);
        const original = preflightApprovedD2(pair.request, pair.control);
        const legacy = inspectSipWithReadonlyProbe(pair.request, pair.control);
        if (!original.ok) {
          assert.equal(legacy.reason, original.reason);
          refused++;
          continue;
        }
        const raw = reserveRunBudget({
          cases: selected,
          provider,
          includes_tts: true,
          dry_run: false,
        });
        assert.equal(original.sessions, raw.planned_provider_sessions);
        if (original.sessions === 8) {
          assert.equal(legacy.reason, "session_count_exceeds_envelope");
          refused++;
          continue;
        }
        assert.equal(legacy.projectedSessions, original.sessions + 1);
        assert.equal(legacy.reason, "readonly_probe_not_covered");
        costed++;
      }
      assert.deepEqual(
        { costed, refused },
        isGemini ? { costed: 80, refused: 47 } : { costed: 48, refused: 79 },
      );
    },
  );

  test(
    provider +
      " independently estimates VA-B01 via controller-bound SIP plan while keeping legacy preflight refused",
    () => {
      // Conversation + two proven reconnects + one confirmation connection.
      const b01Price = isGemini ? 315_450 : 1_480_250;
      const b01WithProbePrice = isGemini
        ? 23_850 + 7 * unitMicros + 2 * 6_400 + 50_000
        : 2_536_650;
      const b01Pair = prepareFor(profile, ["VA-B01"]);

      // Legacy entrypoints remain refused (budget_unverified).
      assert.equal(
        preflightProvider(
          b01Pair.request.provider,
          b01Pair.control.hosted.provider,
        ).ok,
        false,
      );
      assert.equal(
        preflightApprovedD2(b01Pair.request, b01Pair.control).reason,
        "budget_unverified",
      );

      // Independent SIP offline estimate succeeds for valid synthetic controller-bound plan.
      const b01Ok = assertOfflineEstimateOnly(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, { readonlyProbe: "none" }),
        ),
        `${provider} B01 valid synthetic plan`,
      );
      assert.equal(b01Ok.caseSessions, 4);
      assert.equal(b01Ok.probeSessions, 0);
      assert.equal(b01Ok.projectedSessions, 4);
      assert.equal(b01Ok.projectedUsdMicros, b01Price);
      assert.equal(b01Ok.singleBookingReceiptDeduped, true);
      assert.deepEqual(b01Ok.breakdownUsdMicros, {
        cloudRunJobComputeUsdMicros: 23_850,
        providerSessionsUsdMicros: isGemini ? 235_201 : 4 * unitMicros,
        ttsSynthesisUsdMicros: 6_400,
        extraQuotaUsdMicros: 50_000,
      });

      // Exact ceiling passes offline estimate; 1 micro-USD short fails.
      const exactB01 = prepareFor(profile, ["VA-B01"], b01Price);
      assertOfflineEstimateOnly(
        preflightSipBudget(
          exactB01.request,
          exactB01.control,
          sipControlFixture(exactB01, { readonlyProbe: "none" }),
        ),
        `${provider} B01 exact ceiling`,
      );
      const shortB01 = prepareFor(profile, ["VA-B01"], b01Price - 1);
      const shortRes = assertRefusedNeverAuthorized(
        preflightSipBudget(
          shortB01.request,
          shortB01.control,
          sipControlFixture(shortB01, { readonlyProbe: "none" }),
        ),
        "budget_exhausted",
        `${provider} B01 1 micro short`,
      );
      assert.equal(shortRes.shortfallUsdMicros, 1);

      // With separate L02 readonly probe (covered vs uncovered).
      const b01ProbeOk = assertOfflineEstimateOnly(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "separate_probe",
            coveredByControllerApproval: true,
          }),
        ),
        `${provider} B01 + covered separate L02 probe`,
      );
      assert.equal(b01ProbeOk.projectedSessions, 7);
      assert.equal(b01ProbeOk.projectedUsdMicros, b01WithProbePrice);

      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "separate_probe",
            coveredByControllerApproval: false,
          }),
        ),
        "readonly_probe_not_covered",
        `${provider} B01 + uncovered probe`,
      );

      // Recovery (2) + confirmation retries (4) = 7 sessions fits; + spoken consent (2) = 9 refuses.
      const sevenOk = assertOfflineEstimateOnly(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-B01": {
                conversationSessions: 1,
                reconnectSessions: 2,
                confirmationOrTranscriptionSessions: 4,
                sessionDurationsSeconds: [60, 60, 60, 60, 60, 60, 60],
              },
            },
          }),
        ),
        `${provider} B01 7 sessions with recovery + retries`,
      );
      assert.equal(sevenOk.projectedSessions, 7);

      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-B01": {
                conversationSessions: 1,
                reconnectSessions: 2,
                confirmationOrTranscriptionSessions: 4,
                recordingConsentMode: "spoken_bounded",
                recordingConsentSessions: 2,
                sessionDurationsSeconds: [60, 60, 60, 60, 60, 60, 60, 60, 60],
              },
            },
          }),
        ),
        "session_count_exceeds_envelope",
        `${provider} B01 9 sessions exceeds cap`,
      );

      // Missing Geo quota, ARI loopback non-transferable, duplicate receipt charges.
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "none",
            caseOverrides: { "VA-B01": { geoQuotaUsdMicros: 0 } },
          }),
        ),
        "missing_geo_quota",
        `${provider} B01 missing geo quota`,
      );
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "none",
            caseOverrides: { "VA-B01": { mediaPath: "ari_loopback" } },
          }),
        ),
        "ari_loopback_not_transferable",
        `${provider} B01 ari_loopback rejected`,
      );
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-B01": {
                bookingReceiptReuse: {
                  createdAtStep: 2,
                  reusedAtSteps: [3],
                  chargedCount: 2,
                  step3AdditionalSessions: 1,
                  step3AdditionalUsdMicros: unitMicros,
                },
              },
            },
          }),
        ),
        "duplicate_booking_receipt_charge",
        `${provider} B01 double-charged receipt rejected`,
      );
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "none",
            casePlans: [
              defaultCasePlan("VA-B01", provider),
              defaultCasePlan("VA-B01", provider),
            ],
          }),
        ),
        "duplicate_booking_receipt_charge",
        `${provider} duplicate VA-B01 inside executionPlan`,
      );
      const dupB01Run = prepareFor(profile, ["VA-B01", "VA-B01"]);
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          dupB01Run.request,
          dupB01Run.control,
          sipControlFixture(dupB01Run, { readonlyProbe: "none" }),
        ),
        "invalid_request",
        `${provider} duplicate VA-B01 in run.cases`,
      );
    },
  );

  test(
    provider +
      " validates VA-R03 dual-tool separation, anti-self-comparison (+1/-1), Worker floors, and 1-micro estimate mismatch",
    () => {
      const r03Pair = prepareFor(profile, ["VA-R03"]);
      // Conversation + two proven reconnects (+ one probe connection).
      // 172_091: the shared calculator's float rounding is 1 micro above the
      // exact sum 23_850 + 3 * 47_280 + 6_400.
      const r03Price = isGemini ? 206_650 : 1_080_250;
      const r03ProbePrice = isGemini
        ? 23_850 + 6 * unitMicros + 2 * 6_400
        : 2_136_650;

      // Valid standalone dual-tool VA-R03 synthetic estimate.
      const r03Ok = assertOfflineEstimateOnly(
        preflightSipBudget(
          r03Pair.request,
          r03Pair.control,
          sipControlFixture(r03Pair, { readonlyProbe: "none" }),
        ),
        `${provider} R03 valid dual-tool plan`,
      );
      assert.equal(r03Ok.projectedSessions, 3);
      assert.equal(r03Ok.projectedUsdMicros, r03Price);

      // Valid covered L02 separate probe.
      const r03ProbeOk = assertOfflineEstimateOnly(
        preflightSipBudget(
          r03Pair.request,
          r03Pair.control,
          sipControlFixture(r03Pair, {
            readonlyProbe: "separate_probe",
            coveredByControllerApproval: true,
          }),
        ),
        `${provider} R03 + covered separate L02 probe`,
      );
      assert.equal(r03ProbeOk.projectedSessions, 6);
      assert.equal(r03ProbeOk.projectedUsdMicros, r03ProbePrice);

      // L02 single-tool probe cannot substitute for R03 dual tools.
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          r03Pair.request,
          r03Pair.control,
          sipControlFixture(r03Pair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-R03": {
                readonlyToolPlan: {
                  mode: "l02_single_tool_probe",
                  separateFromL02Probe: false,
                  tools: ["search_service_knowledge"],
                },
              },
            },
          }),
        ),
        "l02_probe_cannot_satisfy_r03",
        `${provider} L02 probe cannot satisfy R03`,
      );

      // Anti-self-comparison: declaredCaseSessions / declaredTotalSessions off by +1 and -1.
      const plusOne = assertRefusedNeverAuthorized(
        preflightSipBudget(
          r03Pair.request,
          r03Pair.control,
          sipControlFixture(r03Pair, {
            readonlyProbe: "none",
            receiptChanges: {
              declaredCaseSessions: 2,
              declaredTotalSessions: 2,
            },
          }),
        ),
        "case_session_mismatch",
        `${provider} actual plan +1 connection over receipt`,
      );
      assert.equal(plusOne.sessionDelta, 1);

      const minusOne = assertRefusedNeverAuthorized(
        preflightSipBudget(
          r03Pair.request,
          r03Pair.control,
          sipControlFixture(r03Pair, {
            readonlyProbe: "none",
            receiptChanges: {
              declaredCaseSessions: 4,
              declaredTotalSessions: 4,
            },
          }),
        ),
        "case_session_mismatch",
        `${provider} actual plan -1 connection under receipt`,
      );
      assert.equal(minusOne.sessionDelta, -1);

      // Component sum vs duration array length mismatch.
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          r03Pair.request,
          r03Pair.control,
          sipControlFixture(r03Pair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-R03": {
                conversationSessions: 1,
                reconnectSessions: 2,
                sessionDurationsSeconds: [60, 60],
              },
            },
          }),
        ),
        "case_session_mismatch",
        `${provider} duration list length disagrees with components`,
      );

      // Declared estimate off by 1 micro-USD.
      const estOff = assertRefusedNeverAuthorized(
        preflightSipBudget(
          r03Pair.request,
          r03Pair.control,
          sipControlFixture(r03Pair, {
            readonlyProbe: "none",
            receiptChanges: {
              declaredEstimatedUsdMicros: r03Price - 1,
            },
          }),
        ),
        "sip_estimate_mismatch",
        `${provider} declared estimate 1 micro-USD low`,
      );
      assert.equal(estOff.estimateDeltaUsdMicros, 1);

      // Worker minimum floors: VA-B01 without confirmation session, spoken consent < 2, VA-R06 short duration / missing reconnect / confirm.
      const b01Pair = prepareFor(profile, ["VA-B01"]);
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-B01": {
                confirmationOrTranscriptionSessions: 0,
                sessionDurationsSeconds: [60],
              },
            },
          }),
        ),
        "case_session_plan_undercount",
        `${provider} B01 confirmation undercount`,
      );
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-B01": {
                recordingConsentMode: "spoken_bounded",
                recordingConsentSessions: 1,
                sessionDurationsSeconds: [60, 60, 60],
              },
            },
          }),
        ),
        "case_session_plan_undercount",
        `${provider} spoken consent undercount`,
      );
      const r06Pair = prepareFor(profile, ["VA-R06"]);
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          r06Pair.request,
          r06Pair.control,
          sipControlFixture(r06Pair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-R06": {
                reconnectSessions: 0,
                sessionDurationsSeconds: [120, 120, 60, 60],
              },
            },
          }),
        ),
        "case_session_plan_undercount",
        `${provider} R06 missing reconnect`,
      );
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          r06Pair.request,
          r06Pair.control,
          sipControlFixture(r06Pair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-R06": {
                sessionDurationsSeconds: [120, 60, 60, 60, 60, 60],
              },
            },
          }),
        ),
        "case_duration_bound_undercount",
        `${provider} R06 conversation duration undercount`,
      );

      // Anti-spoofing: repo_verified cannot bypass formal unverified status.
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          r03Pair.request,
          r03Pair.control,
          sipControlFixture(r03Pair, {
            readonlyProbe: "none",
            boundSource: "repo_verified",
          }),
        ),
        "unverified_formal_upper_bound",
        `${provider} repo_verified spoof rejected`,
      );

      // Missing prepared quota & unpriced case mixed in run.
      const g08Pair = prepareFor(profile, ["VA-G08"]);
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          g08Pair.request,
          g08Pair.control,
          sipControlFixture(g08Pair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-G08": { preparedQuotaUsdMicros: 0, geoQuotaUsdMicros: 0 },
            },
          }),
        ),
        "missing_prepared_quota",
        `${provider} G08 missing prepared quota`,
      );
      const mixedPair = prepareFor(profile, ["VA-R03", "VA-B06"]);
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          mixedPair.request,
          mixedPair.control,
          sipControlFixture(mixedPair, {
            readonlyProbe: "none",
            casePlans: [defaultCasePlan("VA-R03", provider)],
          }),
        ),
        "unpriced_case_in_run",
        `${provider} mixed run missing B06 plan`,
      );
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          mixedPair.request,
          mixedPair.control,
          sipControlFixture(mixedPair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-B06": { hardBoundStatus: "unverified" },
            },
          }),
        ),
        "missing_session_plan",
        `${provider} mixed run with unverified B06`,
      );
    },
  );

  test(
    provider +
      " rejects under-reported duration, compute envelope, WAV clips, and role mismatches (Codex2 #4877 Finding 1)",
    () => {
      const b01Cap = isGemini ? 315_449 : 1_480_249;
      const b01ShortPair = prepareFor(profile, ["VA-B01"], b01Cap);

      // Original [60,60,60,60] refuses 1 micro-USD short.
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01ShortPair.request,
          b01ShortPair.control,
          sipControlFixture(b01ShortPair, { readonlyProbe: "none" }),
        ),
        "budget_exhausted",
        `${provider} B01 [60,60] 1 micro short`,
      );
      // [1,1] must NOT slip under the ceiling.
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01ShortPair.request,
          b01ShortPair.control,
          sipControlFixture(b01ShortPair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-B01": { sessionDurationsSeconds: [1, 1, 1, 1] },
            },
          }),
        ),
        "case_duration_bound_undercount",
        `${provider} B01 [1,1] duration undercount`,
      );
      // Confirmation session under-reported [60,1].
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01ShortPair.request,
          b01ShortPair.control,
          sipControlFixture(b01ShortPair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-B01": { sessionDurationsSeconds: [60, 60, 60, 1] },
            },
          }),
        ),
        "case_duration_bound_undercount",
        `${provider} B01 [60,1] confirmation undercount`,
      );
      // Reconnect session under-reported [60,1,60].
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01ShortPair.request,
          b01ShortPair.control,
          sipControlFixture(b01ShortPair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-B01": {
                sessionDurationsSeconds: [60, 1, 60, 60],
              },
            },
          }),
        ),
        "case_duration_bound_undercount",
        `${provider} B01 [60,1,60] reconnect undercount`,
      );
      // Shortening jobMaxSeconds from 900 to 60 must be refused.
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01ShortPair.request,
          b01ShortPair.control,
          sipControlFixture(b01ShortPair, {
            readonlyProbe: "none",
            planChanges: {
              compute: { jobMaxSeconds: 60, jobVcpu: 1, jobMemoryGib: 1 },
            },
          }),
        ),
        "compute_envelope_undercount",
        `${provider} B01 compute jobMaxSeconds=60 refused`,
      );

      // VA-R03 [1] must be refused.
      const r03Pair = prepareFor(profile, ["VA-R03"]);
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          r03Pair.request,
          r03Pair.control,
          sipControlFixture(r03Pair, {
            readonlyProbe: "none",
            caseOverrides: { "VA-R03": { sessionDurationsSeconds: [1, 1, 1] } },
          }),
        ),
        "case_duration_bound_undercount",
        `${provider} R03 [1] duration undercount`,
      );

      // VA-R06 positive, 1 micro-USD short, [120,120,1,1,1], and swapped role [60,120,120,60,60].
      const r06Price = isGemini ? 559_450 : 3_180_250;
      const r06Pair = prepareFor(profile, ["VA-R06"]);
      const r06Ok = assertOfflineEstimateOnly(
        preflightSipBudget(
          r06Pair.request,
          r06Pair.control,
          sipControlFixture(r06Pair, { readonlyProbe: "none" }),
        ),
        `${provider} R06 valid [120,120,60,60,60]`,
      );
      assert.equal(r06Ok.projectedSessions, 6);
      assert.equal(r06Ok.projectedUsdMicros, r06Price);

      const r06Short = prepareFor(profile, ["VA-R06"], r06Price - 1);
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          r06Short.request,
          r06Short.control,
          sipControlFixture(r06Short, { readonlyProbe: "none" }),
        ),
        "budget_exhausted",
        `${provider} R06 1 micro short`,
      );
      for (const [label, durations] of [
        ["R06 [120,120,120,1,1,1]", [120, 120, 120, 1, 1, 1]],
        ["R06 [120,60,60,60,60,60]", [120, 60, 60, 60, 60, 60]],
        ["R06 swapped role [60,120,120,60,60,60]", [60, 120, 120, 60, 60, 60]],
      ]) {
        assertRefusedNeverAuthorized(
          preflightSipBudget(
            r06Pair.request,
            r06Pair.control,
            sipControlFixture(r06Pair, {
              readonlyProbe: "none",
              caseOverrides: {
                "VA-R06": { sessionDurationsSeconds: durations },
              },
            }),
          ),
          "case_duration_bound_undercount",
          `${provider} ${label}`,
        );
      }

      // VA-B01 WAV clip omission, wrong sha256, and shrunk durationMs.
      const b01Pair = prepareFor(profile, ["VA-B01"]);
      const baseB01Plan = defaultCasePlan("VA-B01", provider);
      const missingClipPlans = structuredClone(baseB01Plan.sessionPlans);
      delete missingClipPlans[3].audioClips;
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "none",
            caseOverrides: { "VA-B01": { sessionPlans: missingClipPlans } },
          }),
        ),
        "case_audio_clip_mismatch",
        `${provider} B01 missing utt_b01_02 clip`,
      );
      const badShaPlans = structuredClone(baseB01Plan.sessionPlans);
      badShaPlans[0].audioClips[0].sha256 = id("tampered-wav");
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "none",
            caseOverrides: { "VA-B01": { sessionPlans: badShaPlans } },
          }),
        ),
        "case_audio_clip_mismatch",
        `${provider} B01 tampered clip sha256`,
      );
      const shrunkClipPlans = structuredClone(baseB01Plan.sessionPlans);
      shrunkClipPlans[0].audioClips[0].durationMs = 500;
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "none",
            caseOverrides: { "VA-B01": { sessionPlans: shrunkClipPlans } },
          }),
        ),
        "case_audio_clip_mismatch",
        `${provider} B01 shrunk clip durationMs`,
      );

      // Role count mismatch and sessionDurationsSeconds vs sessionPlans mismatch.
      const badRolePlans = structuredClone(baseB01Plan.sessionPlans);
      badRolePlans[3].role = "reconnect";
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "none",
            caseOverrides: { "VA-B01": { sessionPlans: badRolePlans } },
          }),
        ),
        "case_session_role_mismatch",
        `${provider} B01 role mismatch`,
      );
      const badDurPlans = structuredClone(baseB01Plan.sessionPlans);
      badDurPlans[3].durationSeconds = 90;
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "none",
            caseOverrides: { "VA-B01": { sessionPlans: badDurPlans } },
          }),
        ),
        "case_session_duration_mismatch",
        `${provider} B01 sessionDurationsSeconds vs sessionPlans mismatch`,
      );
    },
  );

  test(
    provider +
      " rejects unpriced/unsupported cases even with verified_hard_bound and matching receipt (Codex2 #4877 Finding 2)",
    () => {
      // Standalone VA-A01.
      const a01Pair = prepareFor(profile, ["VA-A01"]);
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          a01Pair.request,
          a01Pair.control,
          sipControlFixture(a01Pair, { readonlyProbe: "none" }),
        ),
        "no_independent_boot_budget",
        `${provider} standalone VA-A01 refused`,
      );

      // Standalone VA-B06 and mixed VA-R03 + VA-B06 even with verified_hard_bound.
      const b06Pair = prepareFor(profile, ["VA-B06"]);
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b06Pair.request,
          b06Pair.control,
          sipControlFixture(b06Pair, { readonlyProbe: "none" }),
        ),
        "missing_session_plan",
        `${provider} standalone VA-B06 refused`,
      );
      const mixedPair = prepareFor(profile, ["VA-R03", "VA-B06"]);
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          mixedPair.request,
          mixedPair.control,
          sipControlFixture(mixedPair, { readonlyProbe: "none" }),
        ),
        "missing_session_plan",
        `${provider} mixed VA-R03+VA-B06 refused`,
      );

      // Prepared cases VA-C07 / VA-G08 / VA-G11 even with synthetic quotas.
      for (const prepId of ["VA-C07", "VA-G08", "VA-G11"]) {
        const prepPair = prepareFor(profile, [prepId]);
        assertRefusedNeverAuthorized(
          preflightSipBudget(
            prepPair.request,
            prepPair.control,
            sipControlFixture(prepPair, {
              readonlyProbe: "none",
              caseOverrides: {
                [prepId]: {
                  preparedQuotaUsdMicros: 500_000,
                  geoQuotaUsdMicros: byId.get(prepId)?.prerequisites?.geo
                    ? 50_000
                    : 0,
                },
              },
            }),
          ),
          "missing_prepared_quota",
          `${provider} prepared ${prepId} refused even with synthetic quota`,
        );
      }

      // Exhaustive sweep over ALL 65 missing_session_plan cases: 0/65 leaks.
      const missingPlanIds = catalogue
        .map((row) => row.case_id)
        .filter(
          (caseId) =>
            inspectSipCase(caseId, provider).reason === "missing_session_plan",
        );
      assert.equal(missingPlanIds.length, 65);
      for (const caseId of missingPlanIds) {
        const pair = prepareFor(profile, [caseId]);
        assertRefusedNeverAuthorized(
          preflightSipBudget(
            pair.request,
            pair.control,
            sipControlFixture(pair, { readonlyProbe: "none" }),
          ),
          "missing_session_plan",
          `${provider} ${caseId} must stay refused`,
        );
      }

      // Forged/freeform or incomplete evidenceRefs on supported cases.
      for (const caseId of ["VA-B01", "VA-R03"]) {
        const pair = prepareFor(profile, [caseId]);
        assertRefusedNeverAuthorized(
          preflightSipBudget(
            pair.request,
            pair.control,
            sipControlFixture(pair, {
              readonlyProbe: "none",
              caseOverrides: {
                [caseId]: { evidenceRefs: [`synthetic:${caseId}`] },
              },
            }),
          ),
          "unverified_case_evidence_refs",
          `${provider} ${caseId} forged synthetic evidenceRef refused`,
        );
        const fullRefs = defaultCasePlan(caseId, provider).evidenceRefs;
        assertRefusedNeverAuthorized(
          preflightSipBudget(
            pair.request,
            pair.control,
            sipControlFixture(pair, {
              readonlyProbe: "none",
              caseOverrides: {
                [caseId]: { evidenceRefs: fullRefs.slice(0, -1) },
              },
            }),
          ),
          "unverified_case_evidence_refs",
          `${provider} ${caseId} missing required evidenceRef refused`,
        );
      }

      // Spoken recording consent (2 sessions, total 4 <= 8) is unbounded in worker.
      const b01Pair = prepareFor(profile, ["VA-B01"]);
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-B01": {
                recordingConsentMode: "spoken_bounded",
                recordingConsentSessions: 2,
                sessionDurationsSeconds: [60, 60, 60, 60, 60, 60],
              },
            },
          }),
        ),
        "unbounded_spoken_recording_consent",
        `${provider} B01 spoken consent <=8 sessions refused`,
      );

      // Exceeding worker reconnect (max 2) or confirmation retry (max 4) bounds.
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-B01": {
                reconnectSessions: 3,
                sessionDurationsSeconds: [60, 60, 60, 60, 60],
              },
            },
          }),
        ),
        "case_session_plan_exceeds_bound",
        `${provider} B01 reconnectSessions=3 exceeds worker bound`,
      );
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          b01Pair.request,
          b01Pair.control,
          sipControlFixture(b01Pair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-B01": {
                confirmationOrTranscriptionSessions: 5,
                sessionDurationsSeconds: [60, 60, 60, 60, 60, 60, 60, 60],
              },
            },
          }),
        ),
        "case_session_plan_exceeds_bound",
        `${provider} B01 confirmationOrTranscriptionSessions=5 exceeds worker bound`,
      );
    },
  );

  test(
    provider +
      " enforces exact VA-R03 dual-tool scope and order (Codex2 #4877 Finding 3)",
    () => {
      const r03Pair = prepareFor(profile, ["VA-R03"]);
      for (const [label, tools] of [
        [
          "extra respond_to_confirmation",
          [
            "get_booking",
            "search_service_knowledge",
            "respond_to_confirmation",
          ],
        ],
        ["duplicate get_booking", ["get_booking", "get_booking"]],
        [
          "duplicate after valid pair",
          ["get_booking", "search_service_knowledge", "get_booking"],
        ],
        ["reversed order", ["search_service_knowledge", "get_booking"]],
        ["single tool only", ["get_booking"]],
      ]) {
        assertRefusedNeverAuthorized(
          preflightSipBudget(
            r03Pair.request,
            r03Pair.control,
            sipControlFixture(r03Pair, {
              readonlyProbe: "none",
              caseOverrides: {
                "VA-R03": {
                  readonlyToolPlan: {
                    mode: "dual_readonly_tools",
                    separateFromL02Probe: true,
                    tools,
                  },
                },
              },
            }),
          ),
          "invalid_r03_readonly_tool_plan",
          `${provider} R03 ${label}`,
        );
      }

      // Read-only R03 cannot carry a confirmation session.
      assertRefusedNeverAuthorized(
        preflightSipBudget(
          r03Pair.request,
          r03Pair.control,
          sipControlFixture(r03Pair, {
            readonlyProbe: "none",
            caseOverrides: {
              "VA-R03": {
                confirmationOrTranscriptionSessions: 1,
                sessionDurationsSeconds: [60, 60, 60, 60],
              },
            },
          }),
        ),
        "invalid_r03_readonly_tool_plan",
        `${provider} R03 confirmation session forbidden`,
      );
    },
  );
}

test("VA-R05 contract allows bounded OpenAI 7-session plan with WAV clip and refuses undercount or Gemini", () => {
  const [gemini, openai] = PINNED_PRICED_PROFILES;
  const oR05 = prepareFor(openai, ["VA-R05"]);
  const r05Price = 2_830_251;
  const oR05Ok = assertOfflineEstimateOnly(
    preflightSipBudget(
      oR05.request,
      oR05.control,
      sipControlFixture(oR05, { readonlyProbe: "none" }),
    ),
    "OpenAI VA-R05 valid 8-session plan",
  );
  assert.equal(oR05Ok.projectedSessions, 8);
  assert.equal(oR05Ok.projectedUsdMicros, r05Price);

  const oR05Short = prepareFor(openai, ["VA-R05"], r05Price - 1);
  assertRefusedNeverAuthorized(
    preflightSipBudget(
      oR05Short.request,
      oR05Short.control,
      sipControlFixture(oR05Short, { readonlyProbe: "none" }),
    ),
    "budget_exhausted",
    "OpenAI VA-R05 1 micro short",
  );
  assertRefusedNeverAuthorized(
    preflightSipBudget(
      oR05.request,
      oR05.control,
      sipControlFixture(oR05, {
        readonlyProbe: "none",
        caseOverrides: {
          "VA-R05": {
            sessionDurationsSeconds: [60, 60, 60, 60, 60, 60, 60, 1],
          },
        },
      }),
    ),
    "case_duration_bound_undercount",
    "OpenAI VA-R05 trailing 1s session refused",
  );

  const gR05 = prepareFor(gemini, ["VA-R05"]);
  assertRefusedNeverAuthorized(
    preflightSipBudget(
      gR05.request,
      gR05.control,
      sipControlFixture(gR05, { readonlyProbe: "none" }),
    ),
    "provider_responses_not_named",
    "Gemini VA-R05 stays protocol-refused",
  );
});

test("protocol limits distinguish Gemini VA-R01 and VA-R05 from OpenAI inside preflightSipBudget", () => {
  const [gemini, openai] = PINNED_PRICED_PROFILES;
  const gR01 = prepareFor(gemini, ["VA-R01"]);
  assertRefusedNeverAuthorized(
    preflightSipBudget(
      gR01.request,
      gR01.control,
      sipControlFixture(gR01, { readonlyProbe: "none" }),
    ),
    "provider_protocol_has_no_arguments_delta",
    "Gemini VA-R01 protocol unsupported",
  );
  const oR01 = prepareFor(openai, ["VA-R01"]);
  const oR01Res = assertOfflineEstimateOnly(
    preflightSipBudget(
      oR01.request,
      oR01.control,
      sipControlFixture(oR01, { readonlyProbe: "none" }),
    ),
    "OpenAI VA-R01 synthetic estimate allowed",
  );
  assert.equal(oR01Res.projectedUsdMicros, 1_080_250);

  const gR05 = prepareFor(gemini, ["VA-R05"]);
  assertRefusedNeverAuthorized(
    preflightSipBudget(
      gR05.request,
      gR05.control,
      sipControlFixture(gR05, { readonlyProbe: "none" }),
    ),
    "provider_responses_not_named",
    "Gemini VA-R05 protocol unsupported",
  );
});

test("OpenAI VA-R05 plus VA-R03 passes 8-session case-only preflight but refuses 9 sessions with separate probe", () => {
  const openai = PINNED_PRICED_PROFILES[1];
  const pair = prepareFor(openai, ["VA-R05", "VA-R03"]);
  const old = preflightProvider(
    pair.request.provider,
    pair.control.hosted.provider,
  );
  assert.equal(old.ok, true);
  assert.equal(old.liveAuthorized, false);
  assert.equal(old.sessions, 8);
  const hosted = preflightApprovedD2(pair.request, pair.control);
  assert.equal(hosted.ok, true);
  assert.equal(hosted.liveAuthorized, false);
  assert.equal(hosted.sessions, 8);

  assertRefusedNeverAuthorized(
    inspectSipWithReadonlyProbe(pair.request, pair.control),
    "session_count_exceeds_envelope",
    "inspect R05+R03+probe=9",
  );
  assertRefusedNeverAuthorized(
    preflightSipBudget(pair.request, pair.control, sipControlFixture(pair)),
    "session_count_exceeds_envelope",
    "bound R05+R03+probe=9",
  );
});

test("preflightSipBudget enforces independent SIP controller binding and rejects tampered or caller-injected fields", () => {
  const gemini = PINNED_PRICED_PROFILES[0];
  const pair = prepareFor(gemini, ["VA-R03"]);

  // Valid binding with readonlyProbe: "none".
  const noneResult = assertOfflineEstimateOnly(
    preflightSipBudget(
      pair.request,
      pair.control,
      sipControlFixture(pair, { readonlyProbe: "none" }),
    ),
    "none probe mode",
  );
  assert.equal(noneResult.probeSessions, 0);
  assert.equal(noneResult.caseSessions, 3);
  assert.equal(noneResult.projectedSessions, 3);
  assert.equal(noneResult.projectedUsdMicros, 206_650);
  assert.equal(noneResult.sipSpecSha256, sipBudgetSpecSha256);

  // Missing sipControl.
  assertRefusedNeverAuthorized(
    preflightSipBudget(pair.request, pair.control),
    "missing_sip_controller_binding",
    "missing sipControl",
  );

  // Caller-injected sipControl inside request.
  const injectedRequest = structuredClone(pair.request);
  injectedRequest.sipControl = sipControlFixture(pair);
  assertRefusedNeverAuthorized(
    preflightSipBudget(injectedRequest, pair.control, sipControlFixture(pair)),
    "invalid_request",
    "caller-injected sipControl",
  );

  // Wrong taskId, widened caps, bad dedupe flag, inconsistent probe count.
  for (const [label, opts] of [
    [
      "wrong taskId",
      { receiptChanges: { taskId: "VOICE-E2E-LIVE-PROVIDER-001" } },
    ],
    [
      "#3752 taskId",
      {
        receiptChanges: {
          taskId: "VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211",
        },
      },
    ],
    [
      "widened per-run cap",
      { receiptChanges: { perRunCapUsdMicros: 5 * USD + 1 } },
    ],
    [
      "widened total cap",
      { receiptChanges: { totalCapUsdMicros: 20 * USD + 1 } },
    ],
    [
      "widened session cap",
      { receiptChanges: { maxTotalProviderSessions: 9 } },
    ],
    [
      "un-deduped booking receipt",
      { receiptChanges: { singleBookingReceiptDeduped: false } },
    ],
    ["none with 1 probe session", { readonlyProbe: "none", probeSessions: 1 }],
    [
      "separate_probe with 0 probe sessions",
      { readonlyProbe: "separate_probe", probeSessions: 0 },
    ],
  ]) {
    assertRefusedNeverAuthorized(
      preflightSipBudget(
        pair.request,
        pair.control,
        sipControlFixture(pair, opts),
      ),
      "invalid_sip_controller_binding",
      label,
    );
  }

  // Tampered spec bytes / specSha256.
  const badSpecBytes = sipControlFixture(pair);
  badSpecBytes.stagedSpecBytes = Buffer.from("tampered-spec");
  assertRefusedNeverAuthorized(
    preflightSipBudget(pair.request, pair.control, badSpecBytes),
    "sip_spec_digest_mismatch",
    "tampered spec bytes",
  );
  assertRefusedNeverAuthorized(
    preflightSipBudget(
      pair.request,
      pair.control,
      sipControlFixture(pair, {
        receiptChanges: { specSha256: id("other-spec") },
      }),
    ),
    "sip_spec_digest_mismatch",
    "mismatched specSha256",
  );

  // Tampered plan bytes / planArtifact digest.
  const badPlanBytes = sipControlFixture(pair);
  badPlanBytes.stagedPlanBytes = Buffer.from("tampered-plan");
  assertRefusedNeverAuthorized(
    preflightSipBudget(pair.request, pair.control, badPlanBytes),
    "sip_plan_digest_mismatch",
    "tampered plan bytes",
  );
  const badPlanArtifact = sipControlFixture(pair);
  badPlanArtifact.planArtifact = artifactRef(id("other-plan"));
  assertRefusedNeverAuthorized(
    preflightSipBudget(pair.request, pair.control, badPlanArtifact),
    "sip_plan_digest_mismatch",
    "mismatched planArtifact digest",
  );

  // Tampered binding artifact / bytes.
  const badBindingBytes = sipControlFixture(pair);
  badBindingBytes.stagedBindingBytes = Buffer.from("tampered-binding");
  assertRefusedNeverAuthorized(
    preflightSipBudget(pair.request, pair.control, badBindingBytes),
    "sip_binding_digest_mismatch",
    "tampered binding bytes",
  );
  const badBindingArtifact = sipControlFixture(pair);
  badBindingArtifact.bindingArtifact = artifactRef(id("other-binding"));
  assertRefusedNeverAuthorized(
    preflightSipBudget(pair.request, pair.control, badBindingArtifact),
    "sip_binding_digest_mismatch",
    "mismatched bindingArtifact digest",
  );

  // Mismatched run/auth/approver/pricing/provider/model/protocol/region hashes.
  for (const field of [
    "runSha256",
    "authorizationSha256",
    "approverIdHash",
    "pricingSha256",
    "provider",
    "model",
    "protocol",
    "region",
  ]) {
    const wrongValue =
      field === "provider"
        ? "openai_realtime"
        : field === "model"
          ? "gpt-realtime"
          : field === "protocol"
            ? "ga"
            : field === "region"
              ? "europe-west4"
              : id("wrong-" + field);
    assertRefusedNeverAuthorized(
      preflightSipBudget(
        pair.request,
        pair.control,
        sipControlFixture(pair, {
          receiptChanges: { [field]: wrongValue },
        }),
      ),
      "sip_binding_scope_mismatch",
      `mismatched ${field}`,
    );
  }
});

// ---- Codex2 退修 #4877 (be5eb7c086): readback / DTMF / B01 WAV / OpenAI text ----

// `overrides` change the pinned profile's worker settings (null removes one);
// the run's configSha256 is rebuilt from them, so only the Worker's own
// consistency with its claimed profile can refuse.
function checkSipPlan(
  profile,
  cases,
  overrides = {},
  changes = {},
  extra = {},
) {
  const env = envFor(profile.provider, overrides);
  const run = proposal();
  run.cases = cases;
  Object.assign(run.scope, profile, {
    configSha256: configDigest(env),
    ...extra,
  });
  const pair = fixture({ run });
  const control = sipControlFixture(pair, {
    readonlyProbe: "none",
    caseOverrides: changes,
    workerEnv: env,
  });
  return preflightSipBudget(pair.request, pair.control, control);
}

test("readback mode must be the bound job-local tts_only path (B01/R06/R05)", () => {
  for (const profile of PINNED_PRICED_PROFILES) {
    for (const cases of [["VA-B01"], ["VA-R06"], ["VA-B01", "VA-R03"]]) {
      assert.equal(checkSipPlan(profile, cases).ok, true, cases.join());
      for (const overrides of [
        {
          VOICE_CONFIRMATION_READBACK_MODE: null,
          VOICE_CONFIRMATION_TTS_URL: null,
        },
        { VOICE_CONFIRMATION_READBACK_MODE: "native_duplex" },
        { VOICE_CONFIRMATION_TTS_URL: null },
        { VOICE_CONFIRMATION_TTS_URL: "http://example.com/speech" },
      ]) {
        assertRefusedNeverAuthorized(
          checkSipPlan(profile, cases, overrides),
          "confirmation_readback_not_reserved",
          cases.join() + JSON.stringify(overrides),
        );
      }
    }
  }
  const openai = PINNED_PRICED_PROFILES.find(
    (p) => p.provider === "openai_realtime",
  );
  assert.equal(checkSipPlan(openai, ["VA-R05"]).ok, true);
  assertRefusedNeverAuthorized(
    checkSipPlan(openai, ["VA-R05"], {
      VOICE_CONFIRMATION_READBACK_MODE: "native_duplex",
    }),
    "confirmation_readback_not_reserved",
  );
  // The Worker's stage settings must hash to scope.configSha256.
  const run = proposal();
  run.cases = ["VA-R03"];
  const pair = fixture({ run });
  const control = sipControlFixture(pair, {
    readonlyProbe: "none",
    workerEnv: { ...WORKER_ENV, EXTRA: "1" },
  });
  assertRefusedNeverAuthorized(
    preflightSipBudget(pair.request, pair.control, control),
    "sip_worker_config_digest_mismatch",
  );
});

test("an attached recording consent listener (DTMF race) is never counted as zero", () => {
  for (const profile of PINNED_PRICED_PROFILES) {
    assert.equal(checkSipPlan(profile, ["VA-B01", "VA-R03"]).ok, true);
    const result = checkSipPlan(profile, ["VA-R03"], {
      VOICE_PBX_RECORDING_NOTICE_DIR: "/virtual",
    });
    assertRefusedNeverAuthorized(result, "unbounded_dtmf_recording_consent");
  }
});

test("B01 clips: exact role, once, within the 8s executable bound", () => {
  for (const profile of PINNED_PRICED_PROFILES) {
    const plans = defaultCasePlan("VA-B01", profile.provider).sessionPlans;
    const answer = plans[3].audioClips[0];
    for (const clips of [
      plans.flatMap((x) => x.audioClips ?? []),
      Array(5).fill(answer),
      [],
    ]) {
      const result = checkSipPlan(
        profile,
        ["VA-B01"],
        {},
        {
          "VA-B01": {
            sessionPlans: [
              plans[0],
              plans[1],
              plans[2],
              { ...plans[3], audioClips: clips },
            ],
          },
        },
      );
      assert.equal(result.ok, false);
      assert.match(
        result.reason,
        /case_audio_clip_mismatch|case_audio_input_exceeds_executable_bound/u,
      );
    }
  }
});

test("OpenAI text tokens beyond the fixed-overhead range are refused", () => {
  const openai = PINNED_PRICED_PROFILES.find(
    (p) => p.provider === "openai_realtime",
  );
  assert.equal(
    checkSipPlan(
      openai,
      ["VA-R03"],
      {},
      {
        "VA-R03": { maxContextTextTokensPerSession: 12000 },
      },
    ).ok,
    true,
  );
  assertRefusedNeverAuthorized(
    checkSipPlan(
      openai,
      ["VA-R03"],
      {},
      {
        "VA-R03": { maxContextTextTokensPerSession: 1200000 },
      },
    ),
    "budget_unverified",
  );
});

// ---- Codex2 退修 #4877 (c9291ea051): Worker pricing, scope digests, reconnect ----

test("the Worker's real resolvers must agree with the priced profile (provider/model/region/TTS/transcription)", () => {
  const [gemini, openai] = PINNED_PRICED_PROFILES;
  // Positive: each profile with its own consistent settings is estimable.
  for (const profile of PINNED_PRICED_PROFILES) {
    assert.equal(checkSipPlan(profile, ["VA-B01"]).ok, true, profile.provider);
    assert.equal(checkSipPlan(profile, ["VA-R03"]).ok, true, profile.provider);
  }
  // A profile priced for one provider cannot ride on the other's settings:
  // provider_mismatch in worker-profile.ts (R03 would otherwise be priced at
  // Gemini 160570 instead of OpenAI 600251).
  const mismatch = (profile, cases, overrides, reason, label) =>
    assertRefusedNeverAuthorized(
      checkSipPlan(profile, cases, overrides),
      reason,
      label,
    );
  for (const [profile, other] of [
    [openai, gemini],
    [gemini, openai],
  ]) {
    const env = envFor(other.provider);
    const run = proposal();
    run.cases = ["VA-R03"];
    Object.assign(run.scope, profile, { configSha256: configDigest(env) });
    const pair = fixture({ run });
    assertRefusedNeverAuthorized(
      preflightSipBudget(
        pair.request,
        pair.control,
        sipControlFixture(pair, { readonlyProbe: "none", workerEnv: env }),
      ),
      "sip_worker_profile_mismatch",
      `${profile.provider} priced on ${other.provider} settings`,
    );
  }
  mismatch(
    gemini,
    ["VA-R03"],
    { VOICE_NATIVE_GEMINI_MODEL_ID: "gemini-live-1.5-flash" },
    "sip_worker_profile_mismatch",
    "gemini other model",
  );
  mismatch(
    gemini,
    ["VA-R03"],
    { VOICE_NATIVE_GEMINI_LOCATION: "asia-east1" },
    "sip_worker_profile_mismatch",
    "gemini other region",
  );
  mismatch(
    gemini,
    ["VA-R03"],
    { VOICE_NATIVE_ROUTE_ENABLED: "false" },
    "sip_worker_profile_mismatch",
    "route disabled",
  );
  mismatch(
    openai,
    ["VA-R03"],
    { VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "false" },
    "sip_worker_profile_mismatch",
    "hosted transport disabled",
  );
  // The readback speaks through a TTS the budget does not price.
  for (const profile of PINNED_PRICED_PROFILES) {
    for (const overrides of [
      { VOICE_CONFIRMATION_TTS_PROVIDER: "none" },
      { VOICE_CONFIRMATION_TTS_PROVIDER: "openai" },
      { VOICE_CONFIRMATION_TTS_PROVIDER: "unsupported_tts" },
    ]) {
      mismatch(
        profile,
        ["VA-B01"],
        overrides,
        "sip_confirmation_tts_not_priced",
        `${profile.provider} ${JSON.stringify(overrides)}`,
      );
    }
    // Input transcription changes the factory and its cost: refuse always.
    mismatch(
      profile,
      ["VA-R03"],
      { VOICE_NATIVE_INPUT_TRANSCRIPTION_MODEL: "fixture-unpriced" },
      "sip_worker_unpriced_input_transcription",
      `${profile.provider} transcription model`,
    );
  }
  // De-identified settings only: a raw secret is not accepted.
  const raw = checkSipPlan(openai, ["VA-R03"], {
    VOICE_NATIVE_REALTIME_API_KEY: "sk-real-looking-value",
  });
  assert.equal(raw.ok, false);
  assert.equal(raw.liveAuthorized, false);
});

test("scope.configSha256 is the three-stage readback digest and scope.corpusSha256 is bound", () => {
  const gemini = PINNED_PRICED_PROFILES[0];
  // Positive: the three-stage digest in the readback's own form.
  const ok = checkSipPlan(gemini, ["VA-B01"]);
  assert.equal(ok.ok, true);
  // A Worker-only digest is the old, wrong binding.
  assertRefusedNeverAuthorized(
    checkSipPlan(
      gemini,
      ["VA-B01"],
      {},
      {},
      {
        configSha256: manifestSha256(WORKER_ENV),
      },
    ),
    "sip_worker_config_digest_mismatch",
    "worker-only digest",
  );
  // Any other stage's drift changes the digest.
  const run = proposal();
  run.cases = ["VA-B01"];
  const pair = fixture({ run });
  assertRefusedNeverAuthorized(
    preflightSipBudget(
      pair.request,
      pair.control,
      sipControlFixture(pair, {
        readonlyProbe: "none",
        otherStages: {
          ...OTHER_STAGES,
          asterisk: {
            ...OTHER_STAGES.asterisk,
            "etc/pjsip.conf": "[spike-endpoint]\nallow=alaw\n",
          },
        },
      }),
    ),
    "sip_worker_config_digest_mismatch",
    "asterisk stage drift",
  );

  // Corpus: swapping one recording (b01-confirm-kokoro -> b01-instant-booking)
  // changes the readback's corpusSha256, and then the old run is refused.
  const files = { ...corpusFiles };
  files["seeds/b01-confirm-kokoro.ulaw"] =
    corpusFiles["seeds/b01-instant-booking.ulaw"];
  assert.notEqual(
    files["seeds/b01-confirm-kokoro.ulaw"],
    corpusFiles["seeds/b01-confirm-kokoro.ulaw"],
  );
  return createResourceReadback({
    readCorpus: () => ({ manifest: corpusManifest, files }),
  })
    .asterisk({}, {})
    .then(({ corpusSha256 }) => {
      assert.notEqual(corpusSha256, CORPUS_SHA256);
      for (const profile of PINNED_PRICED_PROFILES) {
        assertRefusedNeverAuthorized(
          checkSipPlan(profile, ["VA-B01"], {}, {}, { corpusSha256 }),
          "sip_corpus_digest_mismatch",
          `${profile.provider} drifted corpus`,
        );
        assertRefusedNeverAuthorized(
          checkSipPlan(
            profile,
            ["VA-R03"],
            {},
            {},
            {
              corpusSha256: id("unrelated-corpus"),
            },
          ),
          "sip_corpus_digest_mismatch",
          `${profile.provider} unrelated corpus`,
        );
      }
    });
});

test("reconnects are priced at the Worker's proven bound of two, never 0 or 1", () => {
  for (const profile of PINNED_PRICED_PROFILES) {
    for (const [caseId, base] of [
      ["VA-B01", 2],
      ["VA-R03", 2],
    ]) {
      for (const reconnectSessions of [0, 1, 3]) {
        const total = {
          "VA-B01": 1 + reconnectSessions + 1,
          "VA-R03": 1 + reconnectSessions,
        }[caseId];
        const result = checkSipPlan(
          profile,
          [caseId],
          {},
          {
            [caseId]: {
              reconnectSessions,
              sessionDurationsSeconds: Array(total).fill(60),
            },
          },
        );
        assert.equal(result.ok, false, `${caseId}/${reconnectSessions}`);
        assert.equal(
          result.reason,
          reconnectSessions < base
            ? "case_session_plan_undercount"
            : "case_session_plan_exceeds_bound",
          `${caseId}/${reconnectSessions}`,
        );
        assert.equal(result.liveAuthorized, false);
      }
    }
    // B01 + R06 + R03 needs 4 + 6 + 3 = 13 connections: never within eight.
    assertRefusedNeverAuthorized(
      checkSipPlan(profile, ["VA-B01", "VA-R06", "VA-R03"]),
      "session_count_exceeds_envelope",
      `${profile.provider} 13 connections`,
    );
    // Eight connections with their reconnects included remain estimable.
    const bounded = checkSipPlan(profile, ["VA-B01", "VA-R03"]);
    assert.equal(bounded.ok, true);
    assert.equal(bounded.projectedSessions, 7);
  }
});

// The three process stages exactly as the formal readback reads them
// (compose/isolated-wiring.mjs readSettings): the Worker's and API's
// environments, and the PBX's files keyed `etc/<name>`.
const RAW_STAGES = (workerEnv) => ({
  api_db: {
    POSTGRES_DB: "voice_audio",
    DATABASE_URL: "postgresql://drts:pw@127.0.0.1:5432/voice_audio",
    HOME: "/root",
    PATH: "/usr/bin",
  },
  asterisk: {
    "etc/ari.conf": "[media-spike]\ntype=user\npassword = hunter2\n",
    "etc/pjsip.conf": "[spike-endpoint]\nallow=ulaw\n",
  },
  worker: { ...workerEnv, HOSTNAME: "worker-1", PATH: "/usr/bin" },
});
const RUN_UUID = "1a2b3c4d-1111-4222-8333-444455556666";
async function formalDigest(raw) {
  const resources = new Map([
    ["api_db", { dbRunId: RUN_UUID }],
    ["asterisk", {}],
    ["worker", { pid: 1 }],
  ]);
  const observed = await createResourceReadback({
    readSettings: async (_resource, { stage }) => raw[stage],
  }).worker(resources.get("worker"), { resources });
  return observed.configSha256;
}
// The de-identified form that digest is taken over.
const DEIDENTIFIED_STAGES = (workerEnv) => ({
  api_db: {
    POSTGRES_DB: "voice_audio",
    DATABASE_URL: "postgresql://<secret>@127.0.0.1:5432/voice_audio",
  },
  asterisk: {
    "etc/ari.conf": "[media-spike]\ntype=user\npassword = <secret>\n",
    "etc/pjsip.conf": "[spike-endpoint]\nallow=ulaw\n",
  },
  worker: { ...workerEnv },
});

async function checkFormalStages(
  profile,
  { stages, workerOverrides = {}, cases = ["VA-B01"] },
) {
  const env = envFor(profile.provider, workerOverrides);
  const run = proposal();
  run.cases = cases;
  Object.assign(run.scope, profile, {
    configSha256: await formalDigest(RAW_STAGES(env)),
  });
  const pair = fixture({ run });
  const deidentified = stages ?? DEIDENTIFIED_STAGES(env);
  return preflightSipBudget(
    pair.request,
    pair.control,
    sipControlFixture(pair, {
      readonlyProbe: "none",
      workerEnv: deidentified.worker ?? env,
      otherStages: {
        api_db: deidentified.api_db,
        asterisk: deidentified.asterisk,
      },
    }),
  );
}

test("the three-stage settings are the formal readback's shape: etc/<file> keys, masks, no host names", async () => {
  for (const profile of PINNED_PRICED_PROFILES) {
    const ok = await checkFormalStages(profile, {});
    assert.equal(ok.ok, true, `${profile.provider} ${ok.reason}`);
    assert.equal(ok.liveAuthorized, false);

    const env = envFor(profile.provider);
    const refuse = async (label, change) => {
      const stages = DEIDENTIFIED_STAGES(env);
      change(stages);
      const result = await checkFormalStages(profile, { stages });
      assert.equal(result.ok, false, `${profile.provider} ${label}`);
      assert.equal(result.liveAuthorized, false);
      return result.reason;
    };
    // A drifted PBX file changes the digest the readback would take.
    assert.equal(
      await refuse("asterisk drift", (x) => {
        x.asterisk["etc/pjsip.conf"] = "[spike-endpoint]\nallow=alaw\n";
      }),
      "sip_worker_config_digest_mismatch",
    );
    // An empty stage cannot be read back, and a self-filled one is not it.
    for (const stage of ["api_db", "asterisk"]) {
      assert.equal(
        await refuse(`empty ${stage}`, (x) => {
          x[stage] = {};
        }),
        "invalid_sip_controller_binding",
      );
    }
    // Host names are dropped by the readback; a plan that keeps them is not
    // in its form. Unmasked secrets and URL logins likewise.
    assert.equal(
      await refuse("host name kept", (x) => {
        x.api_db.HOME = "/root";
      }),
      "invalid_sip_controller_binding",
    );
    assert.equal(
      await refuse("raw secret line", (x) => {
        x.asterisk["etc/ari.conf"] = "[m]\npassword = hunter2\n";
      }),
      "invalid_sip_controller_binding",
    );
    assert.equal(
      await refuse("raw URL login", (x) => {
        x.api_db.DATABASE_URL = "postgresql://drts:pw@127.0.0.1:5432/v";
      }),
      "invalid_sip_controller_binding",
    );
    // Env-style names are not the PBX's keys.
    assert.equal(
      await refuse("asterisk env-style key", (x) => {
        x.asterisk = { ASTERISK_ROLE: "synthetic" };
      }),
      "invalid_sip_controller_binding",
    );
  }
});

test("a worker setting that redirects the provider is refused as the worker stage does", async () => {
  for (const profile of PINNED_PRICED_PROFILES) {
    for (const redirect of [
      { VOICE_NATIVE_REALTIME_URL: "ws://127.0.0.1:18094" },
      { VOICE_ISOLATED_SOMETHING: "1" },
      { NODE_OPTIONS: "--require x" },
      { VOICE_NATIVE_OBSERVER_PORT: "1" },
    ]) {
      const env = envFor(profile.provider, redirect);
      const run = proposal();
      run.cases = ["VA-B01"];
      const raw = RAW_STAGES(env);
      Object.assign(run.scope, profile, {
        configSha256: await formalDigest(raw),
      });
      const pair = fixture({ run });
      const deidentified = DEIDENTIFIED_STAGES(env);
      const result = preflightSipBudget(
        pair.request,
        pair.control,
        sipControlFixture(pair, {
          readonlyProbe: "none",
          workerEnv: env,
          otherStages: {
            api_db: deidentified.api_db,
            asterisk: deidentified.asterisk,
          },
        }),
      );
      assert.equal(result.ok, false, JSON.stringify(redirect));
      assert.equal(result.reason, "sip_worker_redirected");
      assert.equal(result.liveAuthorized, false);
    }
  }
});

test("the L02 probe is priced for every connection it may open and a full minute of caller frames", () => {
  for (const profile of PINNED_PRICED_PROFILES) {
    const priced = (cases, probe) => {
      const run = proposal();
      run.cases = cases;
      const env = envFor(profile.provider);
      Object.assign(run.scope, profile, { configSha256: configDigest(env) });
      const pair = fixture({ run });
      return preflightSipBudget(
        pair.request,
        pair.control,
        sipControlFixture(pair, {
          readonlyProbe: probe ? "separate_probe" : "none",
          coveredByControllerApproval: true,
          workerEnv: env,
        }),
      );
    };
    // B01 (4) + one probe connection and its two reconnects = 7.
    const withProbe = priced(["VA-B01"], true);
    assert.equal(withProbe.ok, true, withProbe.reason);
    assert.equal(withProbe.probeSessions, 3);
    assert.equal(withProbe.projectedSessions, 7);
    // B01 + R03 (7) + three probe connections = 10 > 8: the unbounded probe
    // is refused instead of being priced as one connection.
    const tooMany = priced(["VA-B01", "VA-R03"], true);
    assert.equal(tooMany.ok, false);
    assert.equal(tooMany.reason, "session_count_exceeds_envelope");
    assert.equal(tooMany.projectedSessions, 10);
    assert.equal(priced(["VA-B01", "VA-R03"], false).ok, true);

    // A probe declared as one connection no longer matches the controller
    // binding (the Worker may reconnect twice).
    const run = proposal();
    run.cases = ["VA-B01"];
    const env = envFor(profile.provider);
    Object.assign(run.scope, profile, { configSha256: configDigest(env) });
    const pair = fixture({ run });
    const base = sipControlFixture(pair, {
      readonlyProbe: "separate_probe",
      coveredByControllerApproval: true,
      workerEnv: env,
    });
    const oneConnection = sipControlFixture(pair, {
      readonlyProbe: "separate_probe",
      coveredByControllerApproval: true,
      workerEnv: env,
      probeSessions: 1,
    });
    assert.notDeepEqual(base, oneConnection);
    const refused = preflightSipBudget(
      pair.request,
      pair.control,
      oneConnection,
    );
    assert.equal(refused.ok, false);
    assert.equal(refused.liveAuthorized, false);

    // Silence: every session carries up to 60 s of frames per 60 s unit
    // (continuous SIP frames), not only the declared clips.
    const r03 = priced(["VA-R03"], false);
    const sessions = (inputSeconds) =>
      Array.from({ length: 3 }, () => ({
        durationSeconds: 60,
        audioInputMaxSecondsPerUnit: inputSeconds,
        audioOutputMaxSecondsPerUnit: BASE_AUDIO_OUT,
        maxContextTextTokensPerSession: BASE_TEXT_TOKENS,
      }));
    const estimate = (inputSeconds) =>
      estimateBoundedWorkloadBudget({
        provider: profile.provider,
        sessions: sessions(inputSeconds),
        ttsCharsTotal: BASE_TTS_CHARS,
      }).estimatedUsdMicros;
    assert.equal(r03.projectedUsdMicros, estimate(60));
    assert.ok(r03.projectedUsdMicros > estimate(20));
  }
});

if (!REAL_RESOLVERS) {
  test("the real Worker resolvers (tsx) agree with every plain-node expectation above", () => {
    // A child of the test runner must not inherit its context, or it would
    // run as a nested file and print no report.
    const inherited = { ...process.env };
    delete inherited.NODE_TEST_CONTEXT;
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--test",
        "--test-reporter=tap",
        fileURLToPath(import.meta.url),
      ],
      {
        env: { ...inherited, SIP_REAL_RESOLVERS: "1" },
        encoding: "utf8",
        timeout: 120_000,
        cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
      },
    );
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.match(child.stdout, /^# pass [1-9]\d*$/mu);
    assert.match(child.stdout, /^# fail 0$/mu);
  });
}

test("formal read-back with the stage's own observer fields is estimable; caller-set or drifted ones stay refused", async () => {
  const stageFields = {
    VOICE_NATIVE_OBSERVER_KEY: "<secret>",
    VOICE_NATIVE_OBSERVER_PORT: "18096",
  };
  for (const profile of PINNED_PRICED_PROFILES) {
    const ok = await checkFormalStages(profile, {
      workerOverrides: stageFields,
    });
    assert.equal(ok.ok, true, `${profile.provider} ${ok.reason}`);
    assert.equal(ok.liveAuthorized, false);
    // R03 with the separate probe prices too.
    const env = envFor(profile.provider, stageFields);
    const run = proposal();
    run.cases = ["VA-R03"];
    Object.assign(run.scope, profile, {
      configSha256: await formalDigest(RAW_STAGES(env)),
    });
    const pair = fixture({ run });
    const probe = preflightSipBudget(
      pair.request,
      pair.control,
      sipControlFixture(pair, {
        coveredByControllerApproval: true,
        workerEnv: env,
        otherStages: {
          api_db: DEIDENTIFIED_STAGES(env).api_db,
          asterisk: DEIDENTIFIED_STAGES(env).asterisk,
        },
      }),
    );
    assert.equal(probe.ok, true, `${profile.provider} R03 ${probe.reason}`);

    const refused = async (overrides) =>
      (await checkFormalStages(profile, { workerOverrides: overrides })).reason;
    // A single field, an unmasked key, a non-port value: not the stage's shape.
    assert.equal(
      await refused({ VOICE_NATIVE_OBSERVER_PORT: "18096" }),
      "sip_worker_redirected",
    );
    assert.notEqual(
      await refused({ ...stageFields, VOICE_NATIVE_OBSERVER_KEY: "k1" }),
      undefined,
    ); // refused by the mask check of the controller binding
    assert.equal(
      await refused({ ...stageFields, VOICE_NATIVE_OBSERVER_PORT: "evil" }),
      "sip_worker_redirected",
    );
    // A redirect next to the stage fields is still refused.
    assert.equal(
      await refused({
        ...stageFields,
        VOICE_NATIVE_REALTIME_URL: "wss://example.invalid",
      }),
      "sip_worker_redirected",
    );
    // Dropping the fields from the read-back changes its digest.
    const stripped = await checkFormalStages(profile, {
      workerOverrides: stageFields,
      stages: DEIDENTIFIED_STAGES(envFor(profile.provider)),
    });
    assert.equal(stripped.reason, "sip_worker_config_digest_mismatch");
  }
});

test("provider output is priced at the whole session: a 30 s per-unit claim is refused", () => {
  for (const profile of PINNED_PRICED_PROFILES) {
    const pair = prepareFor(profile, ["VA-R03"]);
    const result = preflightSipBudget(
      pair.request,
      pair.control,
      sipControlFixture(pair, {
        readonlyProbe: "none",
        caseOverrides: { "VA-R03": { audioOutputMaxSecondsPerUnit: 30 } },
      }),
    );
    assert.equal(result.ok, false, profile.provider);
    assert.equal(result.reason, "budget_unverified");
    assert.equal(result.liveAuthorized, false);
  }
});

const outDeps = () =>
  REAL_RESOLVERS ? {} : { workerResolvers: STAND_IN_RESOLVERS };

test("SIP output without a plan-bound, role- and format-matched regenerated output proof is refused", () => {
  for (const p of PINNED_PRICED_PROFILES) {
    const f = prepareFor(p, ["VA-R03"], 5 * USD);
    const good = sipControlFixture(f, { readonlyProbe: "none" }).executionPlan
      .providerOutput.connections;
    assert.ok(good.length >= 1);
    const run = (conns, extra = {}) => {
      const s = sipControlFixture(f, {
        readonlyProbe: "none",
        outputConnections: conns,
        ...extra,
      });
      return preflightSipBudgetWith(f.request, f.control, s, outDeps());
    };
    assert.equal(run(good).ok, true, p.provider);
    const refused = (conns, label) => {
      const r = run(conns);
      assert.equal(r.ok, false, `${p.provider} ${label}`);
      assert.equal(
        r.reason,
        "sip_provider_output_unbounded",
        `${p.provider} ${label}`,
      );
      assert.equal(r.liveAuthorized, false, `${p.provider} ${label}`);
    };
    refused([], "no proof");
    refused([...good, ...good], "duplicate connection");
    refused([...good, { ...good[0], sessionIndex: 15 }], "unpriced index");
    refused([{ ...good[0], caseId: "VA-R04" }, ...good.slice(1)], "wrong case");
    refused(
      [{ ...good[0], role: "reconnect" }, ...good.slice(1)],
      "wrong role",
    );
    refused(
      [{ ...good[0], sha256: "0".repeat(64) }, ...good.slice(1)],
      "digest mismatch",
    );
    refused(
      [{ ...good[0], chunkCount: good[0].chunkCount + 1 }, ...good.slice(1)],
      "bytes mismatch",
    );
    refused(
      [{ ...good[0], fillByte: 2 }, ...good.slice(1)],
      "content mismatch",
    );
    refused(
      [{ ...good[0], format: "openai_pcm16_24000" }, ...good.slice(1)],
      "obsolete openai_pcm16_24000 format",
    );
    refused(
      [
        {
          ...good[0],
          format:
            p.provider === "gemini_live"
              ? "openai_g711_ulaw_8000"
              : "gemini_pcm16_24000",
        },
        ...good.slice(1),
      ],
      "other model format",
    );
    // a stream beyond the bounded range is refused even with a matching digest
    refused(
      [
        outputConnection(p.provider, "session", "VA-R03", 0, good[0].role, 601),
        ...good.slice(1),
      ],
      "oversize 601s",
    );
    // a constant callback no longer supplies a bound
    const s = sipControlFixture(f, {
      readonlyProbe: "none",
      outputConnections: [],
    });
    assert.equal(
      preflightSipBudgetWith(f.request, f.control, s, {
        ...outDeps(),
        outputBoundResolver: () => ({
          verified: true,
          maxOutputSecondsPerSession: 60,
        }),
      }).reason,
      "sip_provider_output_unbounded",
      `${p.provider} constant callback ignored`,
    );
  }
});

test("OpenAI confirmation transcription role is separated from audio output connections", () => {
  const openai = PINNED_PRICED_PROFILES.find(
    (x) => x.provider === "openai_realtime",
  );
  const gemini = PINNED_PRICED_PROFILES.find(
    (x) => x.provider === "gemini_live",
  );
  for (const caseId of ["VA-B01", "VA-R06", "VA-R05"]) {
    const f = prepareFor(openai, [caseId], 5 * USD);
    const good = sipControlFixture(f, { readonlyProbe: "none" }).executionPlan
      .providerOutput.connections;
    const txIdx = good.findIndex(
      (c) => c.role === "confirmation_or_transcription",
    );
    assert.ok(txIdx >= 0, `${caseId} has transcription connection`);
    assert.equal(good[txIdx].format, "openai_transcription_only");
    assert.equal(good[txIdx].chunkBytes, 0);
    assert.equal(good[txIdx].chunkCount, 0);
    assert.equal(good[txIdx].sha256, EMPTY_SHA256);

    const runOpenAi = (conns) =>
      preflightSipBudgetWith(
        f.request,
        f.control,
        sipControlFixture(f, {
          readonlyProbe: "none",
          outputConnections: conns,
        }),
        outDeps(),
      );
    const ok = runOpenAi(good);
    assert.equal(ok.ok, true, `${caseId} valid transcription-only`);
    assert.equal(ok.liveAuthorized, false);

    const replaceTx = (patch) => [
      ...good.slice(0, txIdx),
      { ...good[txIdx], ...patch },
      ...good.slice(txIdx + 1),
    ];
    for (const bad of [
      { format: "openai_g711_ulaw_8000" },
      { format: "openai_pcm16_24000" },
      { format: "gemini_pcm16_24000" },
      { chunkBytes: 160, chunkCount: 1 },
      { chunkCount: 1 },
      { fillByte: 1 },
      { sha256: "0".repeat(64) },
    ]) {
      const r = runOpenAi(replaceTx(bad));
      assert.equal(r.ok, false, `${caseId} bad tx ${JSON.stringify(bad)}`);
      assert.equal(r.reason, "sip_provider_output_unbounded");
      assert.equal(r.liveAuthorized, false);
    }

    // openai_transcription_only on a conversation connection is refused.
    const convIdx = good.findIndex((c) => c.role === "conversation");
    const badConv = [
      ...good.slice(0, convIdx),
      {
        ...good[convIdx],
        format: "openai_transcription_only",
        chunkBytes: 0,
        chunkCount: 0,
        fillByte: 0,
        sha256: EMPTY_SHA256,
      },
      ...good.slice(convIdx + 1),
    ];
    assert.equal(runOpenAi(badConv).reason, "sip_provider_output_unbounded");
  }

  // Gemini confirmation_or_transcription must still use gemini_pcm16_24000.
  const gf = prepareFor(gemini, ["VA-B01"], 5 * USD);
  const gGood = sipControlFixture(gf, { readonlyProbe: "none" }).executionPlan
    .providerOutput.connections;
  const gTxIdx = gGood.findIndex(
    (c) => c.role === "confirmation_or_transcription",
  );
  assert.ok(gTxIdx >= 0);
  assert.equal(gGood[gTxIdx].format, "gemini_pcm16_24000");
  const gBad = [
    ...gGood.slice(0, gTxIdx),
    {
      ...gGood[gTxIdx],
      format: "openai_transcription_only",
      chunkBytes: 0,
      chunkCount: 0,
      fillByte: 0,
      sha256: EMPTY_SHA256,
    },
    ...gGood.slice(gTxIdx + 1),
  ];
  assert.equal(
    preflightSipBudgetWith(
      gf.request,
      gf.control,
      sipControlFixture(gf, {
        readonlyProbe: "none",
        outputConnections: gBad,
      }),
      outDeps(),
    ).reason,
    "sip_provider_output_unbounded",
  );
});

test("OpenAI 8000 B/s G.711 u-law catches 3000x960 byte stream over the US$5 ceiling", () => {
  const openai = PINNED_PRICED_PROFILES.find(
    (x) => x.provider === "openai_realtime",
  );
  const makeBigConns = (base) => {
    const chunk = Buffer.alloc(960, 1);
    const h = createHash("sha256");
    for (let i = 0; i < 3000; i += 1) h.update(chunk);
    const digest = h.digest("hex");
    return base.map((c) => ({
      ...c,
      format: "openai_g711_ulaw_8000",
      chunkBytes: 960,
      chunkCount: 3000,
      fillByte: 1,
      sha256: digest,
    }));
  };
  const f = prepareFor(openai, ["VA-R03"], 5 * USD);
  const basePlan = sipControlFixture(f, {
    coveredByControllerApproval: true,
  });
  const ok = preflightSipBudgetWith(f.request, f.control, basePlan, outDeps());
  assert.equal(ok.ok, true);
  assert.equal(ok.projectedSessions, 6);
  assert.equal(ok.projectedUsdMicros, 2_136_650);
  assert.equal(ok.liveAuthorized, false);

  const tight = prepareFor(openai, ["VA-R03"], 2_136_649);
  const tightRes = preflightSipBudgetWith(
    tight.request,
    tight.control,
    sipControlFixture(tight, { coveredByControllerApproval: true }),
    outDeps(),
  );
  assert.equal(tightRes.ok, false);
  assert.equal(tightRes.reason, "readonly_probe_over_ceiling");
  assert.equal(tightRes.liveAuthorized, false);

  // 3000 x 960 bytes under audio/pcmu (8000 B/s) is 360 s/conn (2160 s total).
  const bigConns = makeBigConns(
    basePlan.executionPlan.providerOutput.connections,
  );
  const underDeclared = preflightSipBudgetWith(
    f.request,
    f.control,
    sipControlFixture(f, {
      coveredByControllerApproval: true,
      outputConnections: bigConns,
      caseOverrides: { "VA-R03": { audioOutputMaxSecondsPerUnit: 60 } },
    }),
    outDeps(),
  );
  assert.equal(underDeclared.ok, false);
  assert.equal(underDeclared.reason, "budget_unverified");
  assert.equal(underDeclared.liveAuthorized, false);

  const overBudget = preflightSipBudgetWith(
    f.request,
    f.control,
    sipControlFixture(f, {
      coveredByControllerApproval: true,
      outputConnections: bigConns,
      caseOverrides: { "VA-R03": { audioOutputMaxSecondsPerUnit: 360 } },
    }),
    outDeps(),
  );
  assert.equal(overBudget.ok, false);
  assert.equal(overBudget.reason, "readonly_probe_over_ceiling");
  assert.equal(overBudget.projectedUsdMicros, 9_336_650);
  assert.equal(overBudget.shortfallUsdMicros, 4_336_650);
  assert.equal(overBudget.liveAuthorized, false);
});

test("each connection is priced from its own verified output for both models (reconnect, L02, B01, R06)", () => {
  for (const p of PINNED_PRICED_PROFILES) {
    const isGemini = p.provider === "gemini_live";
    const f = prepareFor(p, ["VA-R03"], 5 * USD);
    const at = (sec, ctl = f, probeMode = "none", declaredOut = 60) =>
      preflightSipBudgetWith(
        ctl.request,
        ctl.control,
        sipControlFixture(ctl, {
          readonlyProbe: probeMode,
          coveredByControllerApproval: probeMode === "separate_probe",
          outputSeconds: sec,
          caseOverrides: {
            "VA-R03": { audioOutputMaxSecondsPerUnit: declaredOut },
          },
        }),
        outDeps(),
      );
    const base60 = at(60);
    assert.equal(base60.ok, true, p.provider);
    assert.equal(base60.projectedSessions, 3);
    // 61 s on a connection exceeds the declared 60 s unit: refused, not clamped.
    const over = at(61);
    assert.equal(over.ok, false, p.provider);
    assert.equal(over.reason, "budget_unverified", p.provider);
    // shorter output never lowers the price below the bound spec floor
    const low = at(30);
    assert.equal(low.ok, true, p.provider);
    assert.equal(low.projectedUsdMicros, base60.projectedUsdMicros, p.provider);
    const tight = prepareFor(p, ["VA-R03"], base60.projectedUsdMicros - 1);
    assert.equal(at(60, tight).ok, false, p.provider);
    assert.equal(at(30, tight).ok, false, p.provider);
    // declared 61 with a verified 61 s connection is priced at 61, not at 60
    const w = at(61, f, "none", 61);
    assert.equal(w.ok, true, p.provider);
    assert.ok(w.projectedUsdMicros > base60.projectedUsdMicros, p.provider);
    const tightW = prepareFor(p, ["VA-R03"], w.projectedUsdMicros - 1);
    assert.equal(at(61, tightW, "none", 61).ok, false, p.provider);

    // Reconnect-only 61 s bump on VA-R03 sessionIndex=1.
    const r03Reconnect61 = (ctl, declaredOut) =>
      preflightSipBudgetWith(
        ctl.request,
        ctl.control,
        sipControlFixture(ctl, {
          readonlyProbe: "none",
          outputSeconds: (_kind, _caseId, i) => (i === 1 ? 61 : 60),
          caseOverrides: {
            "VA-R03": { audioOutputMaxSecondsPerUnit: declaredOut },
          },
        }),
        outDeps(),
      );
    assert.equal(r03Reconnect61(f, 60).reason, "budget_unverified");
    const recOk = r03Reconnect61(f, 61);
    assert.equal(recOk.ok, true, `${p.provider} reconnect 61s`);
    assert.ok(recOk.projectedUsdMicros > base60.projectedUsdMicros);
    const recTight = prepareFor(p, ["VA-R03"], recOk.projectedUsdMicros - 1);
    assert.equal(r03Reconnect61(recTight, 61).ok, false);

    // L02 probe-only 61 s bump on VA-R03 + approved VA-L02 (6 connections).
    const probe60 = at(60, f, "separate_probe", 60);
    assert.equal(probe60.ok, true, `${p.provider} probe 60s`);
    assert.equal(probe60.projectedSessions, 6);
    const probe60Tight = prepareFor(
      p,
      ["VA-R03"],
      probe60.projectedUsdMicros - 1,
    );
    assert.equal(at(60, probe60Tight, "separate_probe", 60).ok, false);
    const probe61 = (ctl) =>
      preflightSipBudgetWith(
        ctl.request,
        ctl.control,
        sipControlFixture(ctl, {
          readonlyProbe: "separate_probe",
          coveredByControllerApproval: true,
          outputSeconds: (kind, _caseId, i) =>
            kind === "probe" && i === 2 ? 61 : 60,
        }),
        outDeps(),
      );
    const p61 = probe61(f);
    assert.equal(p61.ok, true, `${p.provider} probe 61s`);
    assert.ok(p61.projectedUsdMicros > probe60.projectedUsdMicros);
    const p61Tight = prepareFor(p, ["VA-R03"], p61.projectedUsdMicros - 1);
    assert.equal(probe61(p61Tight).ok, false);

    // VA-B01 single booking receipt with role-matched outputs and 1 micro-USD short.
    const b01Price = isGemini ? 315_450 : 1_480_250;
    const b01 = prepareFor(p, ["VA-B01"], b01Price);
    const b01Ok = preflightSipBudgetWith(
      b01.request,
      b01.control,
      sipControlFixture(b01, { readonlyProbe: "none" }),
      outDeps(),
    );
    assert.equal(b01Ok.ok, true, `${p.provider} B01`);
    assert.equal(b01Ok.singleBookingReceiptDeduped, true);
    assert.equal(b01Ok.projectedUsdMicros, b01Price);
    const b01Short = prepareFor(p, ["VA-B01"], b01Price - 1);
    assert.equal(
      preflightSipBudgetWith(
        b01Short.request,
        b01Short.control,
        sipControlFixture(b01Short, { readonlyProbe: "none" }),
        outDeps(),
      ).reason,
      "budget_exhausted",
    );

    // VA-R06 long sessions [120, 120, 120, 60, 60, 60] (6 conns / 9 units).
    const r06Price = isGemini ? 559_450 : 3_180_250;
    const r06 = prepareFor(p, ["VA-R06"], r06Price);
    const r06Ok = preflightSipBudgetWith(
      r06.request,
      r06.control,
      sipControlFixture(r06, { readonlyProbe: "none" }),
      outDeps(),
    );
    assert.equal(r06Ok.ok, true, `${p.provider} R06 120s`);
    assert.equal(r06Ok.projectedSessions, 6);
    assert.equal(r06Ok.projectedUsdMicros, r06Price);
    const r06Short = prepareFor(p, ["VA-R06"], r06Price - 1);
    assert.equal(
      preflightSipBudgetWith(
        r06Short.request,
        r06Short.control,
        sipControlFixture(r06Short, { readonlyProbe: "none" }),
        outDeps(),
      ).reason,
      "budget_exhausted",
    );
    // 121 s on a 120 s VA-R06 reconnect needs 61 s/unit (2 units = 122 s >= 121 s).
    const r06Wide = (ctl, declaredOut) =>
      preflightSipBudgetWith(
        ctl.request,
        ctl.control,
        sipControlFixture(ctl, {
          readonlyProbe: "none",
          outputSeconds: (_kind, _caseId, i, _role, defaultSec) =>
            i === 1 ? 121 : defaultSec,
          caseOverrides: {
            "VA-R06": { audioOutputMaxSecondsPerUnit: declaredOut },
          },
        }),
        outDeps(),
      );
    const r06Full = prepareFor(p, ["VA-R06"], 5 * USD);
    assert.equal(r06Wide(r06Full, 60).reason, "budget_unverified");
    const r06W = r06Wide(r06Full, 61);
    assert.equal(r06W.ok, true, `${p.provider} R06 121s reconnect`);
    assert.ok(r06W.projectedUsdMicros > r06Price);
    const r06WTight = prepareFor(p, ["VA-R06"], r06W.projectedUsdMicros - 1);
    assert.equal(r06Wide(r06WTight, 61).ok, false);
  }
});

if (REAL_RESOLVERS) {
  test("real Worker duplex factories match plan wire formats and byte counts (offline in-memory transport)", async () => {
    const { composeNativeVoiceDuplexSessionFactory } =
      await import("../../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts");
    const { NativeVoiceCallRoute } =
      await import("../../../../apps/voice-media-worker/src/server/native-voice-route.ts");
    const openai = PINNED_PRICED_PROFILES.find(
      (x) => x.provider === "openai_realtime",
    );
    const gemini = PINNED_PRICED_PROFILES.find(
      (x) => x.provider === "gemini_live",
    );

    // 1. OpenAI VA-R03 + approved VA-L02 default connections (6 x 3000 x 160 = 2,880,000 B = 360 s).
    const of = prepareFor(openai, ["VA-R03"], 5 * USD);
    const os = sipControlFixture(of, { coveredByControllerApproval: true });
    const oRes = preflightSipBudgetWith(of.request, of.control, os);
    assert.equal(oRes.ok, true);
    assert.equal(oRes.projectedUsdMicros, 2_136_650);
    const oConns = os.executionPlan.providerOutput.connections;
    let oBytes = 0;
    let oWireFmt;
    for (const kind of ["session", "probe"]) {
      let d;
      let w;
      const make = composeNativeVoiceDuplexSessionFactory({
        env: os.executionPlan.workerConfig.env,
        transportFactory: () =>
          (w = Object.assign(new EventTarget(), {
            send(x) {
              oWireFmt =
                JSON.parse(x).session?.audio?.output?.format?.type ?? oWireFmt;
            },
            close() {},
          })),
      });
      const route = new NativeVoiceCallRoute({
        sessionId: kind,
        scopeId: "x",
        principalId: "ai",
        outputSampleRateHz: 8000,
        createDuplexSession: (fence) => (d = make(kind, fence)),
        pbx: {
          flush() {},
          sendAudio(_, b, ack) {
            oBytes += b.length;
            ack();
            return "sent";
          },
        },
      });
      const send = (x) =>
        w.dispatchEvent(
          new MessageEvent("message", { data: JSON.stringify(x) }),
        );
      try {
        for (const c of oConns.filter((x) => x.kind === kind)) {
          const attempt = c.sessionIndex ? d.reconnect() : d.connect();
          const id = kind + c.sessionIndex;
          await new Promise(setImmediate);
          w.dispatchEvent(new Event("open"));
          send({
            type: "session.created",
            event_id: "s" + id,
            session: { id },
          });
          send({
            type: "response.created",
            event_id: "c" + id,
            response: { id },
          });
          await attempt;
          const delta = Buffer.alloc(c.chunkBytes, c.fillByte).toString(
            "base64",
          );
          for (let i = 0; i < c.chunkCount; i += 1) {
            send({
              type: "response.output_audio.delta",
              event_id: `${id}-${i}`,
              response_id: id,
              item_id: id,
              output_index: 0,
              content_index: 0,
              delta,
            });
          }
        }
      } finally {
        route.close();
      }
      assert.equal(oWireFmt, "audio/pcmu");
      assert.equal(d.profile.outputAudioFormat, "g711_ulaw");
      assert.equal(d.profile.sampleRateHz, 8000);
    }
    assert.equal(oBytes, 2_880_000);
    assert.equal(oBytes / 8000, 360);

    // 2. OpenAI requestConfirmationDecision opens a separate transcription-only connection.
    const txSent = [];
    const wires = [];
    const origMake = composeNativeVoiceDuplexSessionFactory({
      env: os.executionPlan.workerConfig.env,
      transportFactory: () => {
        const w = Object.assign(new EventTarget(), {
          send(raw) {
            if (w !== wires[0]) txSent.push(JSON.parse(raw));
          },
          close() {},
        });
        wires.push(w);
        return w;
      },
    });
    const d2 = origMake("tx2", {
      onOutputCleared() {},
      assertSequence() {
        return true;
      },
    });
    const ac = new AbortController();
    const conn = d2.connect();
    await new Promise(setImmediate);
    wires[0].dispatchEvent(new Event("open"));
    wires[0].dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "session.created",
          event_id: "s0",
          session: { id: "s0" },
        }),
      }),
    );
    await conn;
    d2.requestConfirmationDecision(
      {
        requestId: "req1",
        instructions: "judge",
        audio: Buffer.alloc(160, 0xff),
      },
      ac.signal,
    );
    assert.equal(wires.length, 2);
    wires[1].dispatchEvent(new Event("open"));
    ac.abort();
    d2.terminate();
    assert.equal(txSent[0].type, "session.update");
    assert.equal(txSent[0].session.audio.input.format.type, "audio/pcmu");
    assert.equal(txSent[0].session.audio.input.turn_detection, null);
    assert.equal(txSent[1].type, "input_audio_buffer.append");
    assert.equal(txSent[2].type, "input_audio_buffer.commit");
    assert.equal(
      txSent.some((ev) => ev.type === "response.create"),
      false,
    );

    // 3. Gemini VA-R03 + approved VA-L02 default connections (6 x 3000 x 960 PCM24k -> 2,880,000 u-law B = 360 s).
    const gf = prepareFor(gemini, ["VA-R03"], 5 * USD);
    const gs = sipControlFixture(gf, { coveredByControllerApproval: true });
    const gRes = preflightSipBudgetWith(gf.request, gf.control, gs);
    assert.equal(gRes.ok, true);
    const gConns = gs.executionPlan.providerOutput.connections;
    let gBytes = 0;
    for (const kind of ["session", "probe"]) {
      let d;
      let w;
      const make = composeNativeVoiceDuplexSessionFactory({
        env: gs.executionPlan.workerConfig.env,
        vertexTokenSource: { getAccessToken: async () => "test" },
        transportFactory: () =>
          (w = Object.assign(new EventTarget(), {
            send() {},
            close() {},
          })),
      });
      const route = new NativeVoiceCallRoute({
        sessionId: kind,
        scopeId: "x",
        principalId: "ai",
        outputSampleRateHz: 8000,
        createDuplexSession: (fence) => (d = make(kind, fence)),
        pbx: {
          flush() {},
          sendAudio(_, b, ack) {
            gBytes += b.length;
            ack();
            return "sent";
          },
        },
      });
      const send = (x) =>
        w.dispatchEvent(
          new MessageEvent("message", { data: JSON.stringify(x) }),
        );
      try {
        for (const c of gConns.filter((x) => x.kind === kind)) {
          const attempt = c.sessionIndex ? d.reconnect() : d.connect();
          await new Promise(setImmediate);
          w.dispatchEvent(new Event("open"));
          send({ setupComplete: {} });
          await attempt;
          const data = Buffer.alloc(c.chunkBytes, c.fillByte).toString(
            "base64",
          );
          for (let i = 0; i < c.chunkCount; i += 1) {
            send({
              serverContent: {
                modelTurn: {
                  parts: [
                    { inlineData: { mimeType: "audio/pcm;rate=24000", data } },
                  ],
                },
              },
            });
          }
        }
      } finally {
        route.close();
      }
    }
    assert.equal(gBytes, 2_880_000);
    assert.equal(gBytes / 8000, 360);
  });
}
