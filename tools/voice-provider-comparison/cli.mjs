#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadAndVerifyAudioPack } from "./audio-pack.mjs";
import {
  createPersistentLedgerHandle,
  initLedgerFile,
  recordOpenAiTrialVerification,
} from "./ledger-store.mjs";
import {
  createLiveVoiceComparisonDriver,
  createPostgresDbAdapter,
  resolveRepoCandidateSha,
} from "./live-driver.mjs";
import {
  DEFAULT_MAX_CALL_DURATION_MS,
  DEFAULT_MAX_RESPONSES_PER_CALL,
  DEFAULT_PROVIDER_BUDGET_CAPS_USD,
  estimateConservativeCallUpperBoundUsd,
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

function buildDryRunPlan(opts) {
  const maxCallDurationMs = opts.maxCallSeconds * 1000;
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
      ...(opts.maxResponsesPerCall !== undefined
        ? { maxResponsesPerCall: opts.maxResponsesPerCall }
        : {}),
    });
    const plannedCalls =
      opts.stage === "openai-trial" && provider === "openai_realtime"
        ? 1
        : CALL_GROUPS.length;
    const maxAdmissibleCalls = Math.floor(capUsd / upperBoundPerCallUsd);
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
      max_responses_per_call:
        opts.maxResponsesPerCall ??
        (provider === "openai_realtime" ? 10 : DEFAULT_MAX_RESPONSES_PER_CALL),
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
    acceptance_disclaimers: [...ACCEPTANCE_DISCLAIMERS],
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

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
      : undefined;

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

  // Require explicit repo-root, audio-dir, candidate-sha, and api-base-url.
  if (
    typeof args["repo-root"] !== "string" ||
    !args["repo-root"].trim() ||
    !audioPackSha256 ||
    !candidateSha ||
    typeof args["api-base-url"] !== "string" ||
    !args["api-base-url"].trim()
  ) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        error: "missing_required_live_options",
        required: [
          "--repo-root",
          "--audio-dir",
          "--candidate-sha",
          "--api-base-url",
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
      !isLoopbackUrl(args["api-base-url"])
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
        required: ["--api-base-url-openai", "--api-base-url-gemini"],
      }) + "\n",
    );
    process.exitCode = 2;
    return;
  }

  const dbAdapter = localFakeEndpoints
    ? {
        getOrdersSnapshot: () => [],
        setGlobalKillSwitch: () => {},
        resetDbState: async () => ({
          initialDbStateSha256:
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
          ordersCount: 0,
        }),
      }
    : createPostgresDbAdapter({
        pgContainer: args["pg-container"],
      });

  const effectiveOpenAiCap = Math.min(
    openaiCapUsd,
    consent.approved_caps_usd.openai_realtime,
  );
  const effectiveGoogleCap = Math.min(
    geminiCapUsd,
    consent.approved_caps_usd.gemini_live,
  );

  let driver = null;
  try {
    const initialDb = await dbAdapter.resetDbState();
    const timeouts = {
      ...SHARED_COMPARISON_TIMEOUTS,
      call_max_ms: maxCallSeconds * 1000,
    };
    const condition = buildSameConditionDescriptor({
      candidateSha: actualRepoSha,
      audioPackSha256,
      initialDbStateSha256: initialDb.initialDbStateSha256,
      timeouts,
    });

    const googleLedger = ledgerHandle.createGoogleSharedLedger({
      capUsd: effectiveGoogleCap,
    });
    driver = createLiveVoiceComparisonDriver({
      repoRoot: args["repo-root"],
      audioDir: args["audio-dir"],
      apiBaseUrl: args["api-base-url"],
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
    });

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
          ...(maxResponsesPerCall !== undefined ? { maxResponsesPerCall } : {}),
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
      restoreDbState: () => dbAdapter.restoreOriginalState?.(),
      runS7KillSwitch: (ctx) => driver.runS7KillSwitch(ctx),
    });
    writeJsonOutput(args.output, report);
  } finally {
    await driver?.close();
    await dbAdapter.restoreOriginalState?.();
  }
}

main().catch((err) => {
  process.stderr.write(
    JSON.stringify({
      ok: false,
      error: err instanceof Error ? err.message : "cli_failed",
    }) + "\n",
  );
  process.exitCode = 1;
});
