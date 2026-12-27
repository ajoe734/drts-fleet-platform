#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadAndVerifyAudioPack } from "./audio-pack.mjs";
import {
  createPersistentLedgerHandle,
  initLedgerFile,
  recordOpenAiTrialVerification,
} from "./ledger-store.mjs";
import {
  createCommandApiBinder,
  createLiveVoiceComparisonDriver,
  createPostgresDbAdapter,
  resolveRepoCandidateSha,
} from "./live-driver.mjs";
import {
  assessComparisonBudgetCapacity,
  DEFAULT_MAPS_DESTINATIONS_ENABLED,
  DEFAULT_MAX_CALL_DURATION_MS,
  DEFAULT_MAX_RESPONSES_PER_CALL,
  DEFAULT_PROVIDER_BUDGET_CAPS_USD,
  estimateConservativeCallUpperBoundUsd,
  estimatePerResponseReservationUsd,
  GOOGLE_ANCILLARY_PRICING,
  isSupportedProviderModel,
  MAX_RETRIES,
  PRICING_SCHEDULE_VERSION,
  resolveModelPricing,
  SUPPORTED_GEMINI_MODELS,
  SUPPORTED_OPENAI_MODELS,
} from "./pricing-and-budget.mjs";
import { assertSafeComparisonReport } from "./privacy-sanitizer.mjs";
import { isLoopbackUrl } from "./provider-usage-preload.mjs";
import {
  runSameConditionComparison,
  validatePaidExecutionAuthorization,
} from "./runner.mjs";
import {
  ACCEPTANCE_DISCLAIMERS,
  buildSameConditionDescriptor,
  CALL_GROUPS,
  COMPARISON_JUDGE_VERSION,
  isValidGitSha,
  SHARED_COMPARISON_TIMEOUTS,
} from "./scenarios.mjs";

const SUPPORTED_PROVIDERS = new Set(["openai_realtime", "gemini_live"]);
const OPENAI_MODEL_SET = new Set(SUPPORTED_OPENAI_MODELS);
const GEMINI_MODEL_SET = new Set(SUPPORTED_GEMINI_MODELS);

function parseArgs(argv) {
  const args = {};
  for (const token of argv) {
    if (!token.startsWith("--")) continue;
    const eq = token.indexOf("=");
    if (eq === -1) {
      args[token.slice(2)] = true;
    } else {
      args[token.slice(2, eq)] = token.slice(eq + 1);
    }
  }
  return args;
}

function parsePositiveNumber(raw, fallback) {
  if (raw === undefined) return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`invalid_numeric_option:${String(raw)}`);
  }
  return num;
}

function parsePositiveInt(raw, fallback) {
  if (raw === undefined) return fallback;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`invalid_integer_option:${String(raw)}`);
  }
  return num;
}

function readConsentFile(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    return {};
  }
  const parsed = JSON.parse(readFileSync(path.resolve(filePath), "utf8"));
  return parsed && typeof parsed === "object" ? parsed : {};
}

function writeJsonOutput(outputPath, payload) {
  const text = JSON.stringify(payload, null, 2) + "\n";
  if (typeof outputPath === "string" && outputPath.trim()) {
    writeFileSync(path.resolve(outputPath), text);
  } else {
    process.stdout.write(text);
  }
}

export function buildDryRunPlan(opts) {
  const maxCallDurationMs = opts.maxCallSeconds * 1000;
  const effectiveMaxResponses =
    opts.maxResponsesPerCall ?? DEFAULT_MAX_RESPONSES_PER_CALL;
  const mapsDestinationsEnabled = Boolean(
    opts.mapsDestinationsEnabled ?? DEFAULT_MAPS_DESTINATIONS_ENABLED,
  );
  const capacity = assessComparisonBudgetCapacity({
    stage: opts.stage,
    providers: opts.providers,
    approvedMaxCallsPerProvider: CALL_GROUPS.length,
    openaiCapUsd: opts.openaiCapUsd,
    googleCapUsd: opts.geminiCapUsd,
    mapsDestinationsEnabled,
    maxCallDurationMs,
    openaiModelId: opts.openaiModel,
    geminiModelId: opts.geminiModel,
    plannedCallGroupsCount: CALL_GROUPS.length,
  });
  const providerPlans = {};
  for (const provider of opts.providers) {
    const modelId =
      provider === "openai_realtime" ? opts.openaiModel : opts.geminiModel;
    const capUsd =
      provider === "openai_realtime" ? opts.openaiCapUsd : opts.geminiCapUsd;
    const upperBoundPerCallUsd = estimateConservativeCallUpperBoundUsd({
      provider,
      modelId,
      maxCallDurationMs,
      maxResponsesPerCall: effectiveMaxResponses,
    });
    const perResponseReservationUsd = estimatePerResponseReservationUsd({
      provider,
      modelId,
      maxCallDurationMs,
    });
    const plannedCalls =
      opts.stage === "openai-trial" && provider === "openai_realtime"
        ? 1
        : CALL_GROUPS.length;
    const providerFits =
      provider === "openai_realtime"
        ? capacity.openai.fits_within_cap
        : capacity.google.fits_within_cap;
    const maxAdmissibleCalls = providerFits
      ? Math.max(plannedCalls, Math.floor(capUsd / perResponseReservationUsd))
      : 0;
    providerPlans[provider] = {
      model_id: modelId,
      ...(provider === "openai_realtime" && opts.openaiSecretVersion
        ? { secret_version: opts.openaiSecretVersion }
        : {}),
      cap_usd: capUsd,
      unit_pricing: resolveModelPricing(provider, modelId, {
        requireKnownModel: true,
      }),
      planned_llm_calls: plannedCalls,
      s7_connects_to_provider: false,
      max_responses_per_call: effectiveMaxResponses,
      reservation_mode: "per_response_locked",
      per_response_reservation_usd: perResponseReservationUsd,
      conservative_upper_bound_per_call_usd: upperBoundPerCallUsd,
      conservative_upper_bound_total_usd:
        Math.ceil(upperBoundPerCallUsd * plannedCalls * 1_000_000) / 1_000_000,
      max_admissible_calls_under_cap: maxAdmissibleCalls,
      max_retries: MAX_RETRIES,
    };
  }

  return assertSafeComparisonReport({
    schema_version: "2.0.0",
    mode: "dry-run",
    stage: opts.stage,
    paid_execution_blocked: true,
    pricing_version: PRICING_SCHEDULE_VERSION,
    judge_version: COMPARISON_JUDGE_VERSION,
    candidate_sha: opts.candidateSha ?? null,
    audio_pack_sha256: opts.audioPackSha256 ?? null,
    max_responses_per_call: effectiveMaxResponses,
    maps_destinations_enabled: mapsDestinationsEnabled,
    reservation_mode: "per_response_locked",
    capacity_assessment: capacity,
    google_ancillary_pricing: GOOGLE_ANCILLARY_PRICING,
    timeouts: {
      ...SHARED_COMPARISON_TIMEOUTS,
      call_max_ms: maxCallDurationMs,
    },
    providers: providerPlans,
    d2_probe: {
      status: "skipped",
      reason: "dry_run_only_and_requires_freeze_lift_and_release_owner_slot",
      va_r05_status: "not_run",
      va_r06_status: "not_run",
    },
    acceptance_disclaimers: [
      ...ACCEPTANCE_DISCLAIMERS,
      ...(!mapsDestinationsEnabled
        ? [
            "Google Maps Destinations (entrance lookup / 入口查詢) is disabled on both isolated APIs by default to stay within the shared US$2 Google cap; entrance-lookup behavior is not exercised.",
          ]
        : []),
    ],
  });
}

export async function runCli(
  argv = process.argv.slice(2),
  { createDriverOverride = null, dbAdapterOverride = null } = {},
) {
  const args = parseArgs(argv);

  // Subcommand: initialize a persistent spend ledger once (zero network/paid calls).
  if (args["init-ledger"] === true) {
    const ledgerPath = args["ledger-file"];
    if (typeof ledgerPath !== "string" || !ledgerPath.trim()) {
      throw new Error("missing_ledger_file");
    }
    const openaiCapUsd = parsePositiveNumber(
      args["openai-cap-usd"],
      DEFAULT_PROVIDER_BUDGET_CAPS_USD.openai_realtime,
    );
    const googleCapUsd = parsePositiveNumber(
      args["gemini-cap-usd"],
      DEFAULT_PROVIDER_BUDGET_CAPS_USD.gemini_live,
    );
    const state = initLedgerFile(ledgerPath, {
      openaiCapUsd,
      googleCapUsd,
      overwrite: args.overwrite === true,
    });
    writeJsonOutput(args.output, { ok: true, action: "init-ledger", state });
    return;
  }

  // Subcommand: explicitly record verification of OpenAI trial call #1.
  if (args["verify-openai-trial"] === true) {
    const ledgerPath = args["ledger-file"];
    const verifiedBy = args["verified-by"];
    if (typeof ledgerPath !== "string" || !ledgerPath.trim()) {
      throw new Error("missing_ledger_file");
    }
    const state = recordOpenAiTrialVerification(ledgerPath, {
      verifiedBy,
      note: typeof args.note === "string" ? args.note : "",
    });
    writeJsonOutput(args.output, {
      ok: true,
      action: "verify-openai-trial",
      trial_call: state.openai_realtime.trial_call,
    });
    return;
  }

  const mode = typeof args.mode === "string" ? args.mode.trim() : "dry-run";
  if (mode !== "dry-run" && mode !== "live") {
    throw new Error(`unsupported_mode:${mode}`);
  }

  const stage =
    typeof args.stage === "string" ? args.stage.trim() : "openai-trial";
  if (stage !== "openai-trial" && stage !== "full") {
    throw new Error(`unsupported_stage:${stage}`);
  }

  const providers = (
    typeof args.providers === "string"
      ? args.providers.split(",")
      : stage === "openai-trial"
        ? ["openai_realtime"]
        : ["openai_realtime", "gemini_live"]
  )
    .map((p) => p.trim())
    .filter(Boolean);
  if (
    providers.length === 0 ||
    providers.some((p) => !SUPPORTED_PROVIDERS.has(p))
  ) {
    throw new Error(`invalid_providers:${providers.join(",")}`);
  }

  const openaiModel =
    typeof args["openai-model"] === "string"
      ? args["openai-model"].trim()
      : "gpt-realtime-2.1";
  if (
    !OPENAI_MODEL_SET.has(openaiModel) ||
    !isSupportedProviderModel("openai_realtime", openaiModel)
  ) {
    throw new Error(`unsupported_openai_model:${openaiModel}`);
  }

  const geminiModel =
    typeof args["gemini-model"] === "string"
      ? args["gemini-model"].trim()
      : "gemini-live-2.5-flash-native-audio";
  if (
    !GEMINI_MODEL_SET.has(geminiModel) ||
    !isSupportedProviderModel("gemini_live", geminiModel)
  ) {
    throw new Error(`unsupported_gemini_model:${geminiModel}`);
  }

  const openaiCapUsd = parsePositiveNumber(
    args["openai-cap-usd"],
    DEFAULT_PROVIDER_BUDGET_CAPS_USD.openai_realtime,
  );
  const geminiCapUsd = parsePositiveNumber(
    args["gemini-cap-usd"],
    DEFAULT_PROVIDER_BUDGET_CAPS_USD.gemini_live,
  );
  const maxCallSeconds = parsePositiveNumber(
    args["max-call-seconds"],
    DEFAULT_MAX_CALL_DURATION_MS / 1000,
  );
  const maxResponsesPerCall =
    args["max-responses-per-call"] !== undefined
      ? parsePositiveInt(args["max-responses-per-call"])
      : DEFAULT_MAX_RESPONSES_PER_CALL;
  const mapsDestinationsEnabled =
    args["maps-destinations-enabled"] === true ||
    args["maps-destinations-enabled"] === "true";

  const openaiSecretVersion =
    typeof args["openai-secret-version"] === "string" &&
    args["openai-secret-version"].trim()
      ? args["openai-secret-version"].trim()
      : null;

  let audioPackSha256 = null;
  if (typeof args["audio-dir"] === "string" && args["audio-dir"].trim()) {
    const loaded = loadAndVerifyAudioPack(path.resolve(args["audio-dir"]));
    audioPackSha256 = loaded.audioPackSha256;
  }

  const candidateSha =
    typeof args["candidate-sha"] === "string" && args["candidate-sha"].trim()
      ? args["candidate-sha"].trim()
      : null;
  if (candidateSha !== null && !isValidGitSha(candidateSha)) {
    throw new Error(`invalid_candidate_sha:${candidateSha}`);
  }

  if (mode === "dry-run") {
    const plan = buildDryRunPlan({
      stage,
      providers,
      openaiModel,
      geminiModel,
      openaiCapUsd,
      geminiCapUsd,
      maxCallSeconds,
      maxResponsesPerCall,
      mapsDestinationsEnabled,
      openaiSecretVersion,
      candidateSha,
      audioPackSha256,
    });
    writeJsonOutput(args.output, plan);
    return;
  }

  // Live mode: load persistent ledger first and fail closed on any error.
  let ledgerHandle = null;
  let ledgerError = null;
  if (typeof args["ledger-file"] === "string" && args["ledger-file"].trim()) {
    try {
      ledgerHandle = createPersistentLedgerHandle(args["ledger-file"]);
    } catch (err) {
      ledgerError =
        err instanceof Error ? err.message : "ledger_unreadable_or_missing";
    }
  } else {
    ledgerError = "persistent_ledger_file_required";
  }

  const consent = readConsentFile(args["consent-file"]);
  const auth = {
    mode,
    executePaid: args["execute-paid"] === true,
    userConsentRecorded: consent.user_consent_recorded === true,
    openaiKeyVerifiedFree: consent.openai_key_verified_free === true,
    approvedCapsUsd: consent.approved_caps_usd,
    approvedMaxCallsPerProvider: consent.approved_max_calls_per_provider,
    providers,
    openaiModelId: openaiModel,
    geminiModelId: geminiModel,
    openaiSecretVersion:
      openaiSecretVersion ?? consent.openai_secret_version ?? null,
    ledgerLoaded: Boolean(ledgerHandle),
    executionStage: stage,
    openaiTrialVerified: ledgerHandle
      ? ledgerHandle.isOpenAiTrialVerified()
      : false,
  };
  const authResult = validatePaidExecutionAuthorization(auth);
  if (!authResult.authorized || ledgerError) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        error: "paid_execution_blocked",
        reasons: [...authResult.reasons, ...(ledgerError ? [ledgerError] : [])],
      }) + "\n",
    );
    process.exitCode = 2;
    return;
  }

  const apiBindCmd =
    typeof args["api-bind-cmd"] === "string" && args["api-bind-cmd"].trim()
      ? args["api-bind-cmd"].trim()
      : null;

  // Require explicit repo-root, audio-dir, candidate-sha, and either
  // --api-bind-cmd or --api-base-url.
  if (
    typeof args["repo-root"] !== "string" ||
    !args["repo-root"].trim() ||
    !audioPackSha256 ||
    !candidateSha ||
    (!apiBindCmd &&
      (typeof args["api-base-url"] !== "string" ||
        !args["api-base-url"].trim()))
  ) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        error: "missing_required_live_options",
        required: [
          "--repo-root",
          "--audio-dir",
          "--candidate-sha",
          "--api-bind-cmd (or --api-base-url)",
          "--ledger-file",
        ],
      }) + "\n",
    );
    process.exitCode = 2;
    return;
  }

  // Verify expected candidate SHA matches actual git HEAD of repo-root.
  const actualRepoSha = resolveRepoCandidateSha(args["repo-root"]);
  if (actualRepoSha !== candidateSha.toLowerCase()) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        error: "candidate_sha_mismatch",
        expected: candidateSha.toLowerCase(),
        actual: actualRepoSha,
      }) + "\n",
    );
    process.exitCode = 2;
    return;
  }

  // Optional loopback-only fake endpoints for zero-cost offline verification
  // of the formal CLI entrypoint with a real compiled worker.
  const fakeOpenAiWs =
    typeof args["local-fake-openai-ws"] === "string"
      ? args["local-fake-openai-ws"].trim()
      : null;
  const fakeGeminiWs =
    typeof args["local-fake-gemini-ws"] === "string"
      ? args["local-fake-gemini-ws"].trim()
      : null;
  const fakeTtsUrl =
    typeof args["local-fake-tts-url"] === "string"
      ? args["local-fake-tts-url"].trim()
      : null;
  const hasAnyFake = Boolean(fakeOpenAiWs || fakeGeminiWs || fakeTtsUrl);
  if (hasAnyFake) {
    if (
      (fakeOpenAiWs && !isLoopbackUrl(fakeOpenAiWs)) ||
      (fakeGeminiWs && !isLoopbackUrl(fakeGeminiWs)) ||
      (fakeTtsUrl && !isLoopbackUrl(fakeTtsUrl)) ||
      (typeof args["api-base-url"] === "string" &&
        args["api-base-url"].trim() &&
        !isLoopbackUrl(args["api-base-url"]))
    ) {
      throw new Error("local_fake_endpoints_must_be_loopback");
    }
  }

  const localFakeEndpoints = hasAnyFake
    ? {
        ...(fakeOpenAiWs ? { openai_realtime: fakeOpenAiWs } : {}),
        ...(fakeGeminiWs ? { gemini_live: fakeGeminiWs } : {}),
        ...(fakeTtsUrl ? { ttsUrl: fakeTtsUrl } : {}),
      }
    : null;

  const apiBaseUrlOpenAi =
    typeof args["api-base-url-openai"] === "string" &&
    args["api-base-url-openai"].trim()
      ? args["api-base-url-openai"].trim()
      : null;
  const apiBaseUrlGemini =
    typeof args["api-base-url-gemini"] === "string" &&
    args["api-base-url-gemini"].trim()
      ? args["api-base-url-gemini"].trim()
      : null;
  const apiBaseUrlByProvider =
    apiBaseUrlOpenAi || apiBaseUrlGemini
      ? {
          ...(apiBaseUrlOpenAi ? { openai_realtime: apiBaseUrlOpenAi } : {}),
          ...(apiBaseUrlGemini ? { gemini_live: apiBaseUrlGemini } : {}),
        }
      : null;

  if (
    !apiBindCmd &&
    !localFakeEndpoints &&
    providers.length > 1 &&
    (!apiBaseUrlOpenAi ||
      !apiBaseUrlGemini ||
      apiBaseUrlOpenAi === apiBaseUrlGemini)
  ) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        error: "missing_per_provider_isolated_api_binding",
        required: [
          "--api-bind-cmd OR (--api-base-url-openai and --api-base-url-gemini)",
        ],
      }) + "\n",
    );
    process.exitCode = 2;
    return;
  }

  const effectiveOpenAiCap = Math.min(
    openaiCapUsd,
    consent.approved_caps_usd.openai_realtime,
  );
  const effectiveGoogleCap = Math.min(
    geminiCapUsd,
    consent.approved_caps_usd.gemini_live,
  );

  // Pre-run capacity & shortfall check BEFORE touching DB, API, or providers.
  const ledgerState = ledgerHandle.getState();
  const priorGoogleSpentUsd =
    ledgerState.google_shared.vertex_spent_usd +
    ledgerState.google_shared.tts_spent_usd +
    ledgerState.google_shared.maps_spent_usd;
  const capacity = assessComparisonBudgetCapacity({
    stage,
    providers,
    approvedMaxCallsPerProvider: auth.approvedMaxCallsPerProvider,
    openaiCapUsd: effectiveOpenAiCap,
    googleCapUsd: effectiveGoogleCap,
    priorOpenAiSpentUsd: ledgerState.openai_realtime.spent_usd,
    priorOpenAiReservedUsd: ledgerState.openai_realtime.unsettled_reserved_usd,
    priorGoogleSpentUsd,
    priorGoogleReservedUsd: ledgerState.google_shared.unsettled_reserved_usd,
    mapsDestinationsEnabled,
    maxCallDurationMs: maxCallSeconds * 1000,
    openaiModelId: openaiModel,
    geminiModelId: geminiModel,
    plannedCallGroupsCount: CALL_GROUPS.length,
  });
  if (!capacity.fits_within_cap) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        error: "insufficient_budget_for_planned_calls",
        shortfall_usd: capacity.shortfall_usd,
        calls_dialed: 0,
        capacity,
      }) + "\n",
    );
    process.exitCode = 2;
    return;
  }

  const pgContainer =
    typeof args["pg-container"] === "string" && args["pg-container"].trim()
      ? args["pg-container"].trim()
      : null;
  const pgDbOpenAi =
    typeof args["pg-db-openai"] === "string" && args["pg-db-openai"].trim()
      ? args["pg-db-openai"].trim()
      : null;
  const pgDbGemini =
    typeof args["pg-db-gemini"] === "string" && args["pg-db-gemini"].trim()
      ? args["pg-db-gemini"].trim()
      : null;
  const pgDatabaseByProvider =
    pgDbOpenAi || pgDbGemini
      ? {
          ...(pgDbOpenAi ? { openai_realtime: pgDbOpenAi } : {}),
          ...(pgDbGemini ? { gemini_live: pgDbGemini } : {}),
        }
      : null;

  const bindApiForDatabase = apiBindCmd
    ? createCommandApiBinder({
        command: apiBindCmd,
        cwd: args["repo-root"],
        mapsDestinationsEnabled,
        requireLoopback: true,
      })
    : null;

  const dbAdapter =
    dbAdapterOverride ??
    (pgContainer || !localFakeEndpoints
      ? createPostgresDbAdapter({
          pgContainer,
          pgUser:
            typeof args["pg-user"] === "string" && args["pg-user"].trim()
              ? args["pg-user"].trim()
              : "drts",
          pgDatabase:
            typeof args["pg-database"] === "string" &&
            args["pg-database"].trim()
              ? args["pg-database"].trim()
              : "drts",
          pgHost:
            typeof args["pg-host"] === "string" && args["pg-host"].trim()
              ? args["pg-host"].trim()
              : "127.0.0.1",
          pgPort:
            args["pg-port"] !== undefined
              ? parsePositiveInt(args["pg-port"])
              : 5432,
          pgPassword:
            typeof args["pg-password"] === "string"
              ? args["pg-password"]
              : null,
          pgDatabaseByProvider,
          bindApiForDatabase,
        })
      : {
          getOrdersSnapshot: () => [],
          setGlobalKillSwitch: () => {},
          resetDbState: async () => ({
            initialDbStateSha256:
              "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            ordersCount: 0,
          }),
        });

  const probeAuthHeaders =
    typeof args["api-probe-auth-header"] === "string" &&
    args["api-probe-auth-header"].trim()
      ? { Authorization: args["api-probe-auth-header"].trim() }
      : {};

  let driver = null;
  try {
    const initialDbSha =
      typeof dbAdapter.captureBaseline === "function"
        ? dbAdapter.captureBaseline().baselineOrdersSha256
        : (await dbAdapter.resetDbState()).initialDbStateSha256;
    const timeouts = {
      ...SHARED_COMPARISON_TIMEOUTS,
      call_max_ms: maxCallSeconds * 1000,
    };
    const condition = buildSameConditionDescriptor({
      candidateSha: actualRepoSha,
      audioPackSha256,
      initialDbStateSha256: initialDbSha,
      timeouts,
      maxResponsesPerCall,
      mapsDestinationsEnabled,
    });

    const googleLedger = ledgerHandle.createGoogleSharedLedger({
      capUsd: effectiveGoogleCap,
    });
    const driverOptions = {
      repoRoot: args["repo-root"],
      audioDir: args["audio-dir"],
      apiBaseUrl: args["api-base-url"] ?? null,
      apiBaseUrlByProvider,
      dbAdapter,
      gcpProject:
        typeof args["gcp-project"] === "string"
          ? args["gcp-project"].trim()
          : null,
      openaiSecretName:
        typeof args["openai-secret-name"] === "string"
          ? args["openai-secret-name"].trim()
          : "drts-dev-voice-openai-api-key",
      openaiSecretVersion: auth.openaiSecretVersion,
      geminiLocation:
        typeof args["gemini-location"] === "string"
          ? args["gemini-location"].trim()
          : "us-central1",
      timeouts,
      localFakeEndpoints,
      googleLedger,
      allowRealExternalNetwork: !localFakeEndpoints,
      cleanBuildWorker: args["no-clean-build"] !== true,
      mapsDestinationsEnabled,
    };
    driver = createDriverOverride
      ? createDriverOverride(driverOptions)
      : createLiveVoiceComparisonDriver(driverOptions);

    const verifyApiBinding =
      typeof dbAdapter.verifyApiDatabaseBinding === "function"
        ? async ({ provider, resetInfo }) => {
            const targetApiUrl =
              resetInfo?.apiBaseUrl ||
              apiBaseUrlByProvider?.[provider] ||
              args["api-base-url"];
            return dbAdapter.verifyApiDatabaseBinding({
              provider,
              databaseName: resetInfo?.databaseName ?? null,
              apiBaseUrl: targetApiUrl,
              expectedMapsDestinationsEnabled: mapsDestinationsEnabled,
              authHeaders: probeAuthHeaders,
            });
          }
        : null;

    const providerEntries = providers.map((provider) => ({
      provider,
      modelId: provider === "openai_realtime" ? openaiModel : geminiModel,
      ...(provider === "openai_realtime"
        ? { openaiSecretVersion: auth.openaiSecretVersion }
        : {}),
    }));
    const report = await runSameConditionComparison({
      condition,
      providers: providerEntries,
      authorization: auth,
      googleLedger,
      createCostMeter: (entry) =>
        ledgerHandle.createProviderCostMeter({
          provider: entry.provider,
          modelId: entry.modelId,
          capUsd:
            entry.provider === "openai_realtime"
              ? Math.min(effectiveOpenAiCap, entry.approvedCapUsd)
              : Math.min(effectiveGoogleCap, entry.approvedCapUsd),
          maxCallDurationMs: maxCallSeconds * 1000,
          maxResponsesPerCall,
          maxCalls: auth.approvedMaxCallsPerProvider,
          openaiSecretVersion:
            entry.provider === "openai_realtime"
              ? auth.openaiSecretVersion
              : null,
          googleLedger,
          requireKnownModelPricing: true,
        }),
      callDriver: driver,
      resetDbState: (ctx) => dbAdapter.resetDbState(ctx),
      prepareDbState:
        typeof dbAdapter.prepareProviderEnvironment === "function"
          ? (ctx) => dbAdapter.prepareProviderEnvironment(ctx)
          : null,
      activateDbState:
        typeof dbAdapter.activateProviderEnvironment === "function"
          ? (ctx) => dbAdapter.activateProviderEnvironment(ctx)
          : null,
      releaseDbState:
        typeof dbAdapter.closeProviderApi === "function"
          ? (ctx) => dbAdapter.closeProviderApi(ctx?.provider)
          : null,
      restoreDbState: () => dbAdapter.restoreOriginalState?.(),
      verifyApiBinding,
      runS7KillSwitch: (ctx) => driver.runS7KillSwitch(ctx),
    });
    writeJsonOutput(args.output, report);
    return report;
  } finally {
    await driver?.close?.();
    await dbAdapter.restoreOriginalState?.();
  }
}

const isMainModule =
  typeof process.argv[1] === "string" &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMainModule) {
  runCli().catch((err) => {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : "cli_failed",
      }) + "\n",
    );
    process.exitCode = 1;
  });
}
