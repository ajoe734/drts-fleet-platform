import {
  DEFAULT_PROVIDER_BUDGET_CAPS_USD,
  isSupportedProviderModel,
  MAX_RETRIES,
} from "./pricing-and-budget.mjs";
import { assertSafeComparisonReport } from "./privacy-sanitizer.mjs";
import {
  buildSameConditionDescriptor,
  buildSideBySideComparisonReport,
  CALL_GROUPS,
  evaluateScenarioOutcome,
  SCENARIO_DEFINITIONS,
} from "./scenarios.mjs";

const SUPPORTED_PROVIDERS = new Set(["openai_realtime", "gemini_live"]);
const SECRET_VERSION_RE = /^[1-9]\d*$/;

/**
 * Enforces the hard Phase 2 paid-execution gate. Fails closed unless EVERY
 * precondition is explicitly satisfied.
 */
export function validatePaidExecutionAuthorization(auth = {}) {
  const reasons = [];
  if (auth.mode !== "live") reasons.push("mode_must_be_live");
  if (auth.executePaid !== true) reasons.push("execute_paid_flag_required");
  if (auth.userConsentRecorded !== true) {
    reasons.push("user_consent_not_recorded");
  }
  if (auth.openaiKeyVerifiedFree !== true) {
    reasons.push("openai_key_not_verified_free");
  }
  if (
    !Number.isInteger(auth.approvedMaxCallsPerProvider) ||
    auth.approvedMaxCallsPerProvider <= 0
  ) {
    reasons.push("invalid_approved_max_calls_per_provider");
  }

  const providers = Array.isArray(auth.providers)
    ? auth.providers
    : ["openai_realtime", "gemini_live"];
  if (
    providers.length === 0 ||
    providers.some((p) => !SUPPORTED_PROVIDERS.has(p))
  ) {
    reasons.push("invalid_providers");
  }

  const requiresOpenAi = providers.includes("openai_realtime");
  if (requiresOpenAi) {
    const version =
      auth.openaiSecretVersion !== undefined &&
      auth.openaiSecretVersion !== null
        ? String(auth.openaiSecretVersion).trim()
        : "";
    if (!SECRET_VERSION_RE.test(version)) {
      reasons.push("missing_or_invalid_openai_secret_version");
    }
    if (
      auth.openaiModelId !== undefined &&
      !isSupportedProviderModel("openai_realtime", auth.openaiModelId)
    ) {
      reasons.push("unsupported_or_unpriced_openai_model");
    }
  }

  if (
    providers.includes("gemini_live") &&
    auth.geminiModelId !== undefined &&
    !isSupportedProviderModel("gemini_live", auth.geminiModelId)
  ) {
    reasons.push("unsupported_or_unpriced_gemini_model");
  }

  if (auth.ledgerLoaded !== true) {
    reasons.push("persistent_ledger_not_loaded");
  }

  const stage = auth.executionStage ?? "full";
  if (stage !== "openai-trial" && stage !== "full") {
    reasons.push("invalid_execution_stage");
  } else if (stage === "openai-trial") {
    if (providers.length !== 1 || providers[0] !== "openai_realtime") {
      reasons.push("openai_trial_stage_allows_only_openai");
    }
    if (auth.approvedMaxCallsPerProvider !== 1) {
      reasons.push("openai_trial_stage_requires_max_1_call");
    }
  } else if (stage === "full" && auth.openaiTrialVerified !== true) {
    reasons.push("openai_trial_verification_required");
  }

  const caps = auth.approvedCapsUsd;
  if (!caps || typeof caps !== "object") {
    reasons.push("missing_approved_caps_usd");
  } else {
    for (const [provider, maxAllowed] of Object.entries(
      DEFAULT_PROVIDER_BUDGET_CAPS_USD,
    )) {
      const val = caps[provider];
      if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
        reasons.push(`invalid_cap_usd:${provider}`);
      } else if (val > maxAllowed) {
        reasons.push(`cap_exceeds_default_ceiling:${provider}`);
      }
    }
  }
  return {
    authorized: reasons.length === 0,
    reasons,
  };
}

function buildNotRunScenarios(scenarioIds, reason) {
  return scenarioIds.map((scenarioId) =>
    evaluateScenarioOutcome(scenarioId, {
      status: "not_run",
      reason,
    }),
  );
}

/**
 * Runs all authorized LLM call groups (or strictly 1 call in openai-trial
 * stage / under approvedMaxCallsPerProvider) and the non-LLM S7 kill-switch
 * check for a single provider under a strictly enforced CostMeter.
 * Zero auto-retries are performed. Stuck drivers are forcibly terminated
 * after a bounded grace window.
 */
export async function runComparisonForProvider({
  provider,
  modelId,
  condition,
  costMeter,
  callDriver,
  resetDbState,
  runS7KillSwitch,
  authorization,
  approvedMaxCallsPerProvider = null,
  executionStage = "full",
  openaiSecretVersion = null,
  forceHangupGraceMs,
  knownSecrets = [],
}) {
  if (typeof resetDbState !== "function") {
    throw new Error("missing_reset_db_state");
  }
  if (!costMeter) {
    throw new Error("missing_cost_meter");
  }
  if (typeof callDriver?.runCallGroup !== "function") {
    throw new Error("missing_call_driver");
  }
  if (authorization !== undefined) {
    const authRes = validatePaidExecutionAuthorization(authorization);
    if (!authRes.authorized) {
      throw new Error(`paid_execution_blocked:${authRes.reasons.join(",")}`);
    }
  }

  let secretVersionToRecord = null;
  if (provider === "openai_realtime") {
    const rawVersion =
      openaiSecretVersion ?? authorization?.openaiSecretVersion ?? null;
    if (rawVersion !== null && rawVersion !== undefined) {
      const trimmed = String(rawVersion).trim();
      if (!SECRET_VERSION_RE.test(trimmed)) {
        throw new Error("missing_or_invalid_openai_secret_version");
      }
      secretVersionToRecord = trimmed;
    }
  }

  const resetInfo = await resetDbState();
  const observedInitialDbSha = resetInfo?.initialDbStateSha256;
  if (
    !observedInitialDbSha ||
    observedInitialDbSha !== condition.initial_db_state_sha256
  ) {
    throw new Error(`initial_db_state_mismatch:${provider}`);
  }

  let observedCandidateSha = condition.candidate_sha;
  let observedAudioPackSha256 = condition.audio_pack_sha256;
  if (typeof callDriver.getObservedCondition === "function") {
    const driverCond = await callDriver.getObservedCondition({
      provider,
      modelId,
    });
    if (driverCond?.candidateSha) {
      observedCandidateSha = driverCond.candidateSha;
    }
    if (driverCond?.audioPackSha256) {
      observedAudioPackSha256 = driverCond.audioPackSha256;
    }
  }
  if (observedCandidateSha !== condition.candidate_sha) {
    throw new Error(`candidate_sha_mismatch:${provider}`);
  }
  if (observedAudioPackSha256 !== condition.audio_pack_sha256) {
    throw new Error(`audio_pack_runtime_mismatch:${provider}`);
  }

  const effectiveStage = authorization?.executionStage ?? executionStage;
  const maxCallCandidates = [];
  if (
    Number.isInteger(approvedMaxCallsPerProvider) &&
    approvedMaxCallsPerProvider > 0
  ) {
    maxCallCandidates.push(approvedMaxCallsPerProvider);
  }
  if (
    Number.isInteger(authorization?.approvedMaxCallsPerProvider) &&
    authorization.approvedMaxCallsPerProvider > 0
  ) {
    maxCallCandidates.push(authorization.approvedMaxCallsPerProvider);
  }
  if (Number.isInteger(costMeter.maxCalls) && costMeter.maxCalls > 0) {
    maxCallCandidates.push(costMeter.maxCalls);
  }
  if (effectiveStage === "openai-trial") {
    maxCallCandidates.push(1);
  }
  const effectiveMaxCalls =
    maxCallCandidates.length > 0 ? Math.min(...maxCallCandidates) : null;

  const graceMs =
    typeof forceHangupGraceMs === "number" &&
    Number.isFinite(forceHangupGraceMs) &&
    forceHangupGraceMs >= 0
      ? forceHangupGraceMs
      : Math.min(1_000, Math.max(50, Math.floor(costMeter.maxCallDurationMs)));

  const scenarioResults = [];
  let maxCallsReached = false;
  let callsDialedInThisRun = 0;

  for (let i = 0; i < CALL_GROUPS.length; i += 1) {
    const group = CALL_GROUPS[i];
    const remainingScenarioIds = CALL_GROUPS.slice(i).flatMap(
      (g) => g.scenario_ids,
    );

    const priorPlusCurrentDialed =
      typeof costMeter.totalCallsDialed === "number"
        ? costMeter.totalCallsDialed
        : callsDialedInThisRun;
    if (
      effectiveMaxCalls !== null &&
      priorPlusCurrentDialed >= effectiveMaxCalls
    ) {
      scenarioResults.push(
        ...buildNotRunScenarios(
          remainingScenarioIds,
          `stopped_by_call_limit:approved_max_calls_${effectiveMaxCalls}`,
        ),
      );
      maxCallsReached = true;
      break;
    }

    const budgetCheck = costMeter.canStartNextCall(group.call_id);
    if (!budgetCheck.allowed) {
      scenarioResults.push(
        ...buildNotRunScenarios(
          remainingScenarioIds,
          `stopped_by_cost_meter:${budgetCheck.reason}`,
        ),
      );
      maxCallsReached = true;
      break;
    }

    const abortController = new AbortController();
    let forcedHangupReason = null;
    let forcedTermination = false;
    let graceTimer = null;
    let resolveForceSettle = null;
    const forceSettlePromise = new Promise((resolve) => {
      resolveForceSettle = resolve;
    });

    const onForceHangup = (reason) => {
      forcedHangupReason = reason;
      abortController.abort(new Error(reason));
      if (typeof callDriver.forceHangup === "function") {
        void Promise.resolve(
          callDriver.forceHangup(group.call_id, reason),
        ).catch(() => {});
      }
      if (!graceTimer) {
        graceTimer = setTimeout(() => {
          forcedTermination = true;
          if (typeof callDriver.forceTerminate === "function") {
            void Promise.resolve(
              callDriver.forceTerminate(group.call_id, reason),
            ).catch(() => {});
          }
          resolveForceSettle?.({ __forcedTimeout: true, reason });
        }, graceMs);
        if (typeof graceTimer.unref === "function") graceTimer.unref();
      }
    };

    const beginRes = costMeter.beginCall(group.call_id, { onForceHangup });
    if (!beginRes.ok) {
      scenarioResults.push(
        ...buildNotRunScenarios(
          remainingScenarioIds,
          `stopped_by_cost_meter:${beginRes.reason}`,
        ),
      );
      maxCallsReached = true;
      break;
    }
    callsDialedInThisRun += 1;

    let driverResult = null;
    let driverError = null;
    // Single attempt only; MAX_RETRIES === 0.
    const driverPromise = Promise.resolve().then(() =>
      callDriver.runCallGroup({
        provider,
        modelId,
        callGroup: group,
        condition,
        hangupSignal: abortController.signal,
        recordUsage: (rawUsage) =>
          costMeter.recordUsageEvent(group.call_id, rawUsage),
        recordProviderObservation: (obs) =>
          typeof costMeter.recordProviderObservation === "function"
            ? costMeter.recordProviderObservation(group.call_id, obs)
            : obs?.kind === "provider_usage"
              ? costMeter.recordUsageEvent(group.call_id, obs.usage)
              : { ok: true, ignored: true },
      }),
    );
    // Prevent unhandled rejection if forced termination wins the race.
    driverPromise.catch(() => {});

    try {
      const raced = await Promise.race([driverPromise, forceSettlePromise]);
      if (raced && raced.__forcedTimeout === true) {
        driverError = raced.reason || "call_duration_exceeded";
        driverResult = {
          connectedToProvider: true,
          observationsByScenario: {},
        };
      } else {
        driverResult = raced;
      }
    } catch (err) {
      driverError = err instanceof Error ? err.message : String(err);
    } finally {
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
    }

    if (driverResult?.observedCandidateSha) {
      if (driverResult.observedCandidateSha !== condition.candidate_sha) {
        costMeter.endCall(group.call_id, {
          connectedToProvider: Boolean(
            driverResult.connectedToProvider ?? true,
          ),
          interrupted: true,
          interruptionReason: "candidate_sha_mismatch",
        });
        throw new Error(`candidate_sha_mismatch:${provider}`);
      }
      observedCandidateSha = driverResult.observedCandidateSha;
    }
    if (driverResult?.observedAudioPackSha256) {
      if (
        driverResult.observedAudioPackSha256 !== condition.audio_pack_sha256
      ) {
        costMeter.endCall(group.call_id, {
          connectedToProvider: Boolean(
            driverResult.connectedToProvider ?? true,
          ),
          interrupted: true,
          interruptionReason: "audio_pack_runtime_mismatch",
        });
        throw new Error(`audio_pack_runtime_mismatch:${provider}`);
      }
      observedAudioPackSha256 = driverResult.observedAudioPackSha256;
    }

    const connectedToProvider =
      driverResult?.connectedToProvider !== undefined
        ? Boolean(driverResult.connectedToProvider)
        : true;
    const endRes = costMeter.endCall(group.call_id, {
      connectedToProvider,
      interrupted: Boolean(driverError || forcedTermination),
      interruptionReason: driverError || forcedHangupReason,
    });

    const obsByScenario = driverResult?.observationsByScenario ?? {};
    for (const scenarioId of group.scenario_ids) {
      const rawObs = obsByScenario[scenarioId] ?? {};
      if (driverError && rawObs.status === undefined) {
        scenarioResults.push(
          evaluateScenarioOutcome(scenarioId, {
            ...rawObs,
            reason: forcedTermination
              ? forcedHangupReason || driverError
              : `call_error:${driverError.slice(0, 80)}`,
          }),
        );
      } else if (!endRes.ok && rawObs.status === undefined) {
        scenarioResults.push(
          evaluateScenarioOutcome(scenarioId, {
            ...rawObs,
            reason: forcedHangupReason ?? endRes.reason,
          }),
        );
      } else {
        scenarioResults.push(evaluateScenarioOutcome(scenarioId, rawObs));
      }
    }

    if (
      costMeter.stopped ||
      !endRes.ok ||
      Boolean(driverError) ||
      forcedTermination
    ) {
      const restScenarioIds = CALL_GROUPS.slice(i + 1).flatMap(
        (g) => g.scenario_ids,
      );
      if (restScenarioIds.length > 0) {
        scenarioResults.push(
          ...buildNotRunScenarios(
            restScenarioIds,
            `stopped_by_cost_meter:${costMeter.stopReason ?? endRes.reason ?? driverError}`,
          ),
        );
      }
      maxCallsReached = true;
      break;
    }
  }

  const s7Id = "S7_OPS_GLOBAL_PAUSE_KILL_SWITCH";
  if (
    maxCallsReached ||
    costMeter.stopped ||
    effectiveStage === "openai-trial"
  ) {
    scenarioResults.push(
      evaluateScenarioOutcome(s7Id, {
        status: "not_run",
        reason:
          effectiveStage === "openai-trial"
            ? "openai_trial_stage_single_call_only"
            : `stopped_by_cost_meter:${costMeter.stopReason ?? "call_loop_stopped"}`,
      }),
    );
  } else if (typeof runS7KillSwitch === "function") {
    const s7Obs = await runS7KillSwitch({ provider, modelId, condition });
    if (s7Obs?.connected_to_provider) {
      throw new Error("s7_must_not_connect_to_provider");
    }
    scenarioResults.push(evaluateScenarioOutcome(s7Id, s7Obs));
  } else {
    scenarioResults.push(
      evaluateScenarioOutcome(s7Id, {
        status: "skipped",
        reason: "s7_runner_not_supplied",
      }),
    );
  }

  const observedCondition = buildSameConditionDescriptor({
    candidateSha: observedCandidateSha,
    audioPackSha256: observedAudioPackSha256,
    initialDbStateSha256: observedInitialDbSha,
    timeouts: condition.timeouts,
    judgeVersion: condition.judge_version,
  });

  const ordered = SCENARIO_DEFINITIONS.map(
    (def) =>
      scenarioResults.find((s) => s.scenario_id === def.scenario_id) ??
      evaluateScenarioOutcome(def.scenario_id, {
        status: "not_run",
        reason: "missing_result",
      }),
  );

  const runReport = {
    provider,
    model_id: modelId,
    ...(secretVersionToRecord ? { secret_version: secretVersionToRecord } : {}),
    max_retries: MAX_RETRIES,
    condition,
    observed_condition: observedCondition,
    scenarios: ordered,
    cost_ledger: costMeter.getSummary(),
  };

  return assertSafeComparisonReport(runReport, knownSecrets);
}

/**
 * Executes multiple providers sequentially under the exact same condition
 * descriptor and produces a privacy-checked side-by-side comparison report.
 * Always enforces paid-execution authorization BEFORE touching DB or driver.
 */
export async function runSameConditionComparison({
  condition,
  providers,
  authorization,
  createCostMeter,
  callDriver,
  resetDbState,
  runS7KillSwitch,
  googleLedger = null,
  forceHangupGraceMs,
  d2ProbeSummary = null,
  knownSecrets = [],
}) {
  if (!Array.isArray(providers) || providers.length === 0) {
    throw new Error("no_providers_configured");
  }
  const authResult = validatePaidExecutionAuthorization({
    ...(authorization ?? {}),
    providers: authorization?.providers ?? providers.map((p) => p.provider),
  });
  if (!authResult.authorized) {
    throw new Error(`paid_execution_blocked:${authResult.reasons.join(",")}`);
  }

  const runsByProvider = {};
  for (const entry of providers) {
    const costMeter = createCostMeter(entry);
    runsByProvider[entry.provider] = await runComparisonForProvider({
      provider: entry.provider,
      modelId: entry.modelId,
      condition,
      costMeter,
      callDriver,
      resetDbState,
      runS7KillSwitch,
      authorization,
      approvedMaxCallsPerProvider: authorization.approvedMaxCallsPerProvider,
      executionStage: authorization.executionStage ?? "full",
      openaiSecretVersion:
        entry.provider === "openai_realtime"
          ? (entry.openaiSecretVersion ?? authorization.openaiSecretVersion)
          : null,
      forceHangupGraceMs,
      knownSecrets,
    });
  }
  return buildSideBySideComparisonReport({
    condition,
    runsByProvider,
    googleSharedLedger: googleLedger ? googleLedger.getSummary() : null,
    d2ProbeSummary,
    knownSecrets,
  });
}
