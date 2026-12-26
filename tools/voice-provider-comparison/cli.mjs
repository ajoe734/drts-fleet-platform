#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadAndVerifyAudioPack } from "./audio-pack.mjs";
import {
  DEFAULT_MAX_CALL_DURATION_MS,
  DEFAULT_PROVIDER_BUDGET_CAPS_USD,
  estimateConservativeCallUpperBoundUsd,
  MAX_RETRIES,
  PRICING_SCHEDULE_VERSION,
  PROVIDER_UNIT_PRICING,
} from "./pricing-and-budget.mjs";
import { assertSafeComparisonReport } from "./privacy-sanitizer.mjs";
import { validatePaidExecutionAuthorization } from "./runner.mjs";
import {
  ACCEPTANCE_DISCLAIMERS,
  CALL_GROUPS,
  COMPARISON_JUDGE_VERSION,
  SHARED_COMPARISON_TIMEOUTS,
} from "./scenarios.mjs";

const SUPPORTED_PROVIDERS = new Set(["openai_realtime", "gemini_live"]);
const SUPPORTED_OPENAI_MODELS = new Set(["gpt-realtime", "gpt-realtime-2.1"]);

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

function readConsentFile(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    return {};
  }
  const parsed = JSON.parse(readFileSync(path.resolve(filePath), "utf8"));
  return parsed && typeof parsed === "object" ? parsed : {};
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
      maxCallDurationMs,
    });
    const plannedCalls = CALL_GROUPS.length;
    const maxAdmissibleCalls = Math.floor(capUsd / upperBoundPerCallUsd);
    providerPlans[provider] = {
      model_id: modelId,
      cap_usd: capUsd,
      unit_pricing: PROVIDER_UNIT_PRICING[provider],
      planned_llm_calls: plannedCalls,
      s7_connects_to_provider: false,
      conservative_upper_bound_per_call_usd: upperBoundPerCallUsd,
      conservative_upper_bound_total_usd:
        Math.ceil(upperBoundPerCallUsd * plannedCalls * 1_000_000) / 1_000_000,
      max_admissible_calls_under_cap: maxAdmissibleCalls,
      max_retries: MAX_RETRIES,
    };
  }

  return assertSafeComparisonReport({
    schema_version: "1.0.0",
    mode: "dry-run",
    paid_execution_blocked: true,
    pricing_version: PRICING_SCHEDULE_VERSION,
    judge_version: COMPARISON_JUDGE_VERSION,
    candidate_sha: opts.candidateSha ?? null,
    audio_pack_sha256: opts.audioPackSha256 ?? null,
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

function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = typeof args.mode === "string" ? args.mode.trim() : "dry-run";
  if (mode !== "dry-run" && mode !== "live") {
    throw new Error(`unsupported_mode:${mode}`);
  }

  const providers = (
    typeof args.providers === "string"
      ? args.providers.split(",")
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
  if (!SUPPORTED_OPENAI_MODELS.has(openaiModel)) {
    throw new Error(`unsupported_openai_model:${openaiModel}`);
  }

  const geminiModel =
    typeof args["gemini-model"] === "string"
      ? args["gemini-model"].trim()
      : "gemini-live-2.5-flash-native-audio";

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

  let audioPackSha256 = null;
  if (typeof args["audio-dir"] === "string" && args["audio-dir"].trim()) {
    const loaded = loadAndVerifyAudioPack(path.resolve(args["audio-dir"]));
    audioPackSha256 = loaded.audioPackSha256;
  }

  const candidateSha =
    typeof args["candidate-sha"] === "string" && args["candidate-sha"].trim()
      ? args["candidate-sha"].trim()
      : null;

  if (mode === "dry-run") {
    const plan = buildDryRunPlan({
      providers,
      openaiModel,
      geminiModel,
      openaiCapUsd,
      geminiCapUsd,
      maxCallSeconds,
      candidateSha,
      audioPackSha256,
    });
    const text = JSON.stringify(plan, null, 2) + "\n";
    if (typeof args.output === "string" && args.output.trim()) {
      writeFileSync(path.resolve(args.output), text);
    } else {
      process.stdout.write(text);
    }
    return;
  }

  // Phase 2 live mode: strictly fail closed before touching any secret, DB, or network.
  const consent = readConsentFile(args["consent-file"]);
  const authResult = validatePaidExecutionAuthorization({
    mode,
    executePaid: args["execute-paid"] === true,
    userConsentRecorded: consent.user_consent_recorded === true,
    openaiKeyVerifiedFree: consent.openai_key_verified_free === true,
    approvedCapsUsd: consent.approved_caps_usd,
    approvedMaxCallsPerProvider: consent.approved_max_calls_per_provider,
  });
  if (!authResult.authorized) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        error: "paid_execution_blocked",
        reasons: authResult.reasons,
      }) + "\n",
    );
    process.exitCode = 2;
    return;
  }

  // Even after consent validation passes, require explicit repo-root and audio-dir.
  if (
    typeof args["repo-root"] !== "string" ||
    !args["repo-root"].trim() ||
    !audioPackSha256 ||
    !candidateSha
  ) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        error: "missing_required_live_options",
        required: ["--repo-root", "--audio-dir", "--candidate-sha"],
      }) + "\n",
    );
    process.exitCode = 2;
    return;
  }

  process.stderr.write(
    JSON.stringify({
      ok: false,
      error: "live_driver_awaiting_phase2_dispatch",
      message:
        "Authorization gate passed, but Phase 2 live worker orchestration is intentionally not invoked during Phase 1 free preparation.",
    }) + "\n",
  );
  process.exitCode = 3;
}

try {
  main();
} catch (err) {
  process.stderr.write(
    JSON.stringify({
      ok: false,
      error: err instanceof Error ? err.message : "cli_failed",
    }) + "\n",
  );
  process.exitCode = 1;
}
