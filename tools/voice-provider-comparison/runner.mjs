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

function isHardStopReason(reason) {
  if (!reason) return false;
  return (
    reason !== "approved_call_limit_reached" &&
    reason !== "max_responses_per_call_reached"
  );
}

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

/**
 * Shared authorization check used by BOTH single-provider and dual-provider
 * entrypoints. Strictly binds requested providers, models, secret version,
 * execution stage, and approved caps BEFORE touching DB or driver.
 */
export function assertComparisonAuthorization({
  authorization,
  requestedEntries,
}) {
  if (!authorization || typeof authorization !== "object") {
    throw new Error("paid_execution_blocked:missing_authorization");
  }
  if (!Array.isArray(requestedEntries) || requestedEntries.length === 0) {
    throw new Error("paid_execution_blocked:no_providers_requested");
  }
  const reasons = [];
  if (
    !Array.isArray(authorization.providers) ||
    authorization.providers.length === 0
  ) {
    reasons.push("missing_authorized_providers_list");
  }
  const baseRes = validatePaidExecutionAuthorization(authorization);
  reasons.push(...baseRes.reasons);

  const authorizedSet = new Set(
    Array.isArray(authorization.providers) ? authorization.providers : [],
  );
  const seenRequested = new Set();
  for (const entry of requestedEntries) {
    const provider = entry?.provider;
    if (!SUPPORTED_PROVIDERS.has(provider)) {
      reasons.push(`invalid_requested_provider:${String(provider)}`);
      continue;
    }
    if (seenRequested.has(provider)) {
      reasons.push(`duplicate_requested_provider:${provider}`);
    }
    seenRequested.add(provider);
    if (authorizedSet.size > 0 && !authorizedSet.has(provider)) {
      reasons.push(`unauthorized_provider:${provider}`);
    }
    if (
      provider === "openai_realtime" &&
      authorization.openaiModelId !== undefined &&
      entry.modelId !== undefined &&
      entry.modelId !== authorization.openaiModelId
    ) {
      reasons.push("openai_model_mismatch_with_authorization");
    }
    if (
      provider === "gemini_live" &&
      authorization.geminiModelId !== undefined &&
      entry.modelId !== undefined &&
      entry.modelId !== authorization.geminiModelId
    ) {
      reasons.push("gemini_model_mismatch_with_authorization");
    }
    if (
      provider === "openai_realtime" &&
      entry.openaiSecretVersion !== undefined &&
      entry.openaiSecretVersion !== null &&
      authorization.openaiSecretVersion !== undefined &&
      authorization.openaiSecretVersion !== null &&
      String(entry.openaiSecretVersion).trim() !==
        String(authorization.openaiSecretVersion).trim()
    ) {
      reasons.push("openai_secret_version_mismatch_with_authorization");
    }
  }

  if (
    authorization.executionStage === "openai-trial" &&
    (requestedEntries.length !== 1 ||
      requestedEntries[0]?.provider !== "openai_realtime")
  ) {
    reasons.push("openai_trial_stage_allows_only_openai");
  }

  if (reasons.length > 0) {
    throw new Error(
      `paid_execution_blocked:${[...new Set(reasons)].join(",")}`,
    );
  }
  return true;
}

function buildNotRunScenarios(scenarioIds, reason) {
  return scenarioIds.map((scenarioId) =>
    evaluateScenarioOutcome(scenarioId, {
      status: "not_run",
      reason,
    }),
  );
}

function buildHaltedProviderRun({
  provider,
  modelId,
  secretVersion,
  condition,
  reason,
  knownSecrets = [],
}) {
  const stopReason = `stopped_by_hard_stop:${reason}`;
  const runReport = {
    provider,
    model_id: modelId,
    ...(secretVersion ? { secret_version: String(secretVersion) } : {}),
    max_retries: MAX_RETRIES,
    condition,
    observed_condition: condition,
    hard_stopped: true,
    hard_stop_reason: reason,
    scenarios: SCENARIO_DEFINITIONS.map((def) =>
      evaluateScenarioOutcome(def.scenario_id, {
        status: "not_run",
        reason: stopReason,
      }),
    ),
    cost_ledger: {
      provider,
      model_id: modelId,
      max_retries: MAX_RETRIES,
      spent_usd: 0,
      committed_usd: 0,
      remaining_usd: 0,
      total_calls_dialed: 0,
      stopped: true,
      stop_reason: stopReason,
      call_count: 0,
      calls: [],
    },
  };
  return assertSafeComparisonReport(runReport, knownSecrets);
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
  preparedResetInfo = null,
  activateDbState = null,
  restoreDbState = null,
  skipFinalRestore = false,
  verifyApiBinding = null,
  runS7KillSwitch,
  authorization,
  approvedMaxCallsPerProvider = null,
  executionStage = "full",
  openaiSecretVersion = null,
  forceHangupGraceMs,
  knownSecrets = [],
}) {
  assertComparisonAuthorization({
    authorization,
    requestedEntries: [{ provider, modelId, openaiSecretVersion }],
  });
  if (typeof resetDbState !== "function") {
    throw new Error("missing_reset_db_state");
  }
  if (!costMeter) {
    throw new Error("missing_cost_meter");
  }
  if (typeof callDriver?.runCallGroup !== "function") {
    throw new Error("missing_call_driver");
  }

  // Enforce the lower approved cap & call count ceiling directly on the meter.
  const approvedProviderCap = authorization.approvedCapsUsd[provider];
  if (typeof costMeter.applyCapCeiling === "function") {
    costMeter.applyCapCeiling(approvedProviderCap);
  }
  if (
    costMeter.googleLedger &&
    typeof costMeter.googleLedger.applyCapCeiling === "function"
  ) {
    costMeter.googleLedger.applyCapCeiling(
      authorization.approvedCapsUsd.gemini_live,
    );
  }

  let secretVersionToRecord = null;
  if (provider === "openai_realtime") {
    const rawVersion =
      openaiSecretVersion ?? authorization.openaiSecretVersion ?? null;
    if (rawVersion !== null && rawVersion !== undefined) {
      const trimmed = String(rawVersion).trim();
      if (!SECRET_VERSION_RE.test(trimmed)) {
        throw new Error("missing_or_invalid_openai_secret_version");
      }
      secretVersionToRecord = trimmed;
    }
  }

  const effectiveStage = authorization.executionStage ?? executionStage;
  const maxCallCandidates = [];
  if (
    Number.isInteger(approvedMaxCallsPerProvider) &&
    approvedMaxCallsPerProvider > 0
  ) {
    maxCallCandidates.push(approvedMaxCallsPerProvider);
  }
  if (
    Number.isInteger(authorization.approvedMaxCallsPerProvider) &&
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
  if (
    effectiveMaxCalls !== null &&
    typeof costMeter.applyMaxCallsCeiling === "function"
  ) {
    costMeter.applyMaxCallsCeiling(effectiveMaxCalls);
  }

  const initialGlobalStop =
    costMeter.persistentAdapter?.syncState?.()?.global_hard_stop ?? null;
  if (
    initialGlobalStop?.stopped ||
    (costMeter.stopped && isHardStopReason(costMeter.stopReason))
  ) {
    return buildHaltedProviderRun({
      provider,
      modelId,
      secretVersion: secretVersionToRecord,
      condition,
      reason:
        initialGlobalStop?.reason ?? costMeter.stopReason ?? "global_hard_stop",
      knownSecrets,
    });
  }

  let restoreFn = restoreDbState ?? null;
  let hardStopReason = null;

  try {
    if (
      condition?.max_responses_per_call !== undefined &&
      costMeter.maxResponsesPerCall !== condition.max_responses_per_call
    ) {
      throw new Error(
        `max_responses_per_call_mismatch:${provider}:expected=${condition.max_responses_per_call}:actual=${costMeter.maxResponsesPerCall}`,
      );
    }

    const resetInfo = preparedResetInfo
      ? ((await (typeof activateDbState === "function"
          ? activateDbState({ provider, modelId })
          : preparedResetInfo.activate?.({ provider, modelId }))) ??
        preparedResetInfo)
      : await resetDbState({ provider, modelId });
    if (typeof resetInfo?.restoreOriginalState === "function") {
      restoreFn = resetInfo.restoreOriginalState;
    }
    if (typeof callDriver.setApiBaseUrl === "function") {
      await callDriver.setApiBaseUrl(resetInfo?.apiBaseUrl ?? null, provider);
    }
    if (typeof verifyApiBinding === "function") {
      const bindingCheck = await verifyApiBinding({
        provider,
        modelId,
        resetInfo,
        condition,
        phase: "before_provider",
      });
      if (!bindingCheck || bindingCheck.ok !== true) {
        throw new Error(
          bindingCheck?.reason || `api_binding_verification_failed:${provider}`,
        );
      }
    }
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

    const graceMs =
      typeof forceHangupGraceMs === "number" &&
      Number.isFinite(forceHangupGraceMs) &&
      forceHangupGraceMs >= 0
        ? forceHangupGraceMs
        : Math.min(
            1_000,
            Math.max(50, Math.floor(costMeter.maxCallDurationMs)),
          );

    const scenarioResults = [];
    let maxCallsReached = false;
    let callsDialedInThisRun = 0;

    for (let i = 0; i < CALL_GROUPS.length; i += 1) {
      const group = CALL_GROUPS[i];
      const remainingScenarioIds = CALL_GROUPS.slice(i).flatMap(
        (g) => g.scenario_ids,
      );

      // Re-check shared Google ledger stop before dialing next call for BOTH providers.
      if (costMeter.googleLedger?.stopped) {
        hardStopReason =
          costMeter.googleLedger.stopReason ??
          "google_ledger_previously_stopped";
        scenarioResults.push(
          ...buildNotRunScenarios(
            remainingScenarioIds,
            `stopped_by_cost_meter:${hardStopReason}`,
          ),
        );
        maxCallsReached = true;
        break;
      }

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
        if (isHardStopReason(budgetCheck.reason)) {
          hardStopReason = budgetCheck.reason;
        }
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
      const forceOperations = [];
      let forceError = null;
      const trackForceOperation = (operation) => {
        // The meter callback and grace timer cannot await a driver. Start the
        // stop at once, and keep a rejection until after endCall: an IPC write
        // error is neither a successful cost stop nor an unhandled exception.
        let started;
        try {
          started = Promise.resolve(operation());
        } catch (err) {
          started = Promise.reject(err);
        }
        forceOperations.push(
          started.catch((err) => {
            forceError ??= err;
          }),
        );
      };

      const onForceHangup = (reason) => {
        forcedHangupReason = reason;
        abortController.abort(new Error(reason));
        if (typeof callDriver.forceHangup === "function") {
          trackForceOperation(() =>
            callDriver.forceHangup(group.call_id, reason),
          );
        }
        // EVERY hangup reason (including max_responses_per_call_reached) must
        // carry a bounded force-termination deadline so a stuck driver can
        // never hang indefinitely without settling & stopping the meter.
        if (!graceTimer) {
          const timeoutReason =
            reason === "max_responses_per_call_reached"
              ? "hangup_grace_exceeded:max_responses_per_call_reached"
              : reason;
          graceTimer = setTimeout(() => {
            forcedTermination = true;
            if (typeof callDriver.forceTerminate === "function") {
              trackForceOperation(() =>
                callDriver.forceTerminate(group.call_id, timeoutReason),
              );
            }
            resolveForceSettle?.({
              __forcedTimeout: true,
              reason: timeoutReason,
            });
          }, graceMs);
          if (typeof graceTimer.unref === "function") graceTimer.unref();
        }
      };

      // Per-call runtime DB/API/Destinations binding verification BEFORE dialing.
      if (typeof verifyApiBinding === "function") {
        const callBindingCheck = await verifyApiBinding({
          provider,
          modelId,
          resetInfo,
          condition,
          callId: group.call_id,
          phase: "before_call",
        });
        if (!callBindingCheck || callBindingCheck.ok !== true) {
          const reason =
            callBindingCheck?.reason ||
            `api_binding_verification_failed:${provider}:${group.call_id}`;
          hardStopReason = reason;
          costMeter.stopped = true;
          costMeter.stopReason = costMeter.stopReason ?? reason;
          costMeter.persistentAdapter?.persistStop?.({
            provider,
            reason: costMeter.stopReason,
          });
          throw new Error(reason);
        }
      }

      // Warm up worker runtime (ARI WS only; zero provider connection) AFTER
      // budget/limit admission and BEFORE starting the single-call timer so
      // cold-start compile/spawn latency does not eat maxCallDurationMs.
      if (typeof callDriver.prepareRuntime === "function") {
        await callDriver.prepareRuntime({ provider, modelId });
      }

      const beginRes = costMeter.beginCall(group.call_id, { onForceHangup });
      if (!beginRes.ok) {
        if (isHardStopReason(beginRes.reason)) {
          hardStopReason = beginRes.reason;
        }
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
          forcedHangupReason = driverError;
          costMeter.stopped = true;
          costMeter.stopReason = costMeter.stopReason ?? driverError;
          costMeter.persistentAdapter?.persistStop?.({
            provider,
            reason: costMeter.stopReason,
          });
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
      if (forceOperations.length > 0) {
        // The meter is already settled. The live driver needs up to about 1 s
        // to stop a stalled worker; a driver that itself stalls stays bounded.
        let settlementTimer;
        try {
          await Promise.race([
            Promise.all(forceOperations),
            new Promise((_, reject) => {
              settlementTimer = setTimeout(
                () => reject(new Error("force_shutdown_settlement_timeout")),
                3_000,
              );
            }),
          ]);
        } catch (err) {
          forceError ??= err;
        } finally {
          clearTimeout(settlementTimer);
        }
      }
      if (forceError) throw forceError;

      const obsByScenario = driverResult?.observationsByScenario ?? {};
      const rawHangupReason =
        forcedHangupReason ?? endRes.callSummary?.hung_up_reason ?? null;
      const isToolCutoff =
        Boolean(forcedHangupReason) ||
        (typeof rawHangupReason === "string" &&
          /^(max_responses_per_call_|call_duration_exceeded|budget_|per_call_|hangup_grace_exceeded:|google_budget_)/.test(
            rawHangupReason,
          ));
      for (const scenarioId of group.scenario_ids) {
        const rawObs = obsByScenario[scenarioId] ?? {};
        if (
          rawObs.status === undefined &&
          isToolCutoff &&
          rawObs.completed_before_hangup !== true
        ) {
          scenarioResults.push(
            evaluateScenarioOutcome(scenarioId, {
              ...rawObs,
              status: "incomplete",
              reason: `truncated_by_tool:${rawHangupReason}`,
            }),
          );
        } else if (driverError && rawObs.status === undefined) {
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

      const googleStopped = Boolean(costMeter.googleLedger?.stopped);
      if (
        costMeter.stopped ||
        googleStopped ||
        !endRes.ok ||
        Boolean(driverError) ||
        forcedTermination
      ) {
        const candidateStop =
          costMeter.stopReason ??
          costMeter.googleLedger?.stopReason ??
          endRes.reason ??
          driverError ??
          forcedHangupReason;
        if (isHardStopReason(candidateStop)) {
          hardStopReason = candidateStop;
        }
        const restScenarioIds = CALL_GROUPS.slice(i + 1).flatMap(
          (g) => g.scenario_ids,
        );
        if (restScenarioIds.length > 0) {
          scenarioResults.push(
            ...buildNotRunScenarios(
              restScenarioIds,
              `stopped_by_cost_meter:${candidateStop}`,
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
      Boolean(hardStopReason) ||
      effectiveStage === "openai-trial"
    ) {
      scenarioResults.push(
        evaluateScenarioOutcome(s7Id, {
          status: "not_run",
          reason:
            effectiveStage === "openai-trial"
              ? "openai_trial_stage_single_call_only"
              : `stopped_by_cost_meter:${hardStopReason ?? costMeter.stopReason ?? "call_loop_stopped"}`,
        }),
      );
    } else if (typeof runS7KillSwitch === "function") {
      const s7Obs = await runS7KillSwitch({ provider, modelId, condition });
      if (s7Obs?.connected_to_provider || s7Obs?.provider_connect_attempted) {
        const s7Reason = s7Obs.connected_to_provider
          ? "s7_must_not_connect_to_provider"
          : "s7_provider_egress_blocked_before_connect";
        hardStopReason = s7Reason;
        costMeter.stopped = true;
        costMeter.stopReason = costMeter.stopReason ?? s7Reason;
        costMeter.persistentAdapter?.persistStop?.({
          provider,
          reason: s7Reason,
        });
        scenarioResults.push(
          evaluateScenarioOutcome(s7Id, {
            ...s7Obs,
            provider_connect_attempted: true,
            reason: s7Obs.reason || s7Reason,
          }),
        );
      } else {
        const s7Evaluated = evaluateScenarioOutcome(s7Id, s7Obs);
        if (s7Evaluated.status === "fail") {
          const s7Reason = s7Evaluated.reason || "s7_kill_switch_failed";
          hardStopReason = s7Reason;
          costMeter.stopped = true;
          costMeter.stopReason = costMeter.stopReason ?? s7Reason;
          costMeter.persistentAdapter?.persistStop?.({
            provider,
            reason: s7Reason,
          });
        }
        scenarioResults.push(s7Evaluated);
      }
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
      maxResponsesPerCall: costMeter.maxResponsesPerCall,
      mapsDestinationsEnabled: condition.maps_destinations_enabled,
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
      ...(secretVersionToRecord
        ? { secret_version: secretVersionToRecord }
        : {}),
      max_retries: MAX_RETRIES,
      condition,
      observed_condition: observedCondition,
      hard_stopped: Boolean(hardStopReason),
      hard_stop_reason: hardStopReason,
      scenarios: ordered,
      cost_ledger: costMeter.getSummary(),
    };

    return assertSafeComparisonReport(runReport, knownSecrets);
  } finally {
    if (!skipFinalRestore && typeof restoreFn === "function") {
      await restoreFn();
    }
  }
}

/**
 * Executes multiple providers sequentially under the exact same condition
 * descriptor and produces a privacy-checked side-by-side comparison report.
 * Always enforces paid-execution authorization BEFORE touching DB or driver,
 * halts all remaining providers on any hard stop (marking them not_run), and
 * always restores DB flags in finally.
 */
export async function runSameConditionComparison({
  condition,
  providers,
  authorization,
  createCostMeter,
  callDriver,
  resetDbState,
  prepareDbState = null,
  activateDbState = null,
  releaseDbState = null,
  restoreDbState = null,
  verifyApiBinding = null,
  runS7KillSwitch,
  googleLedger = null,
  forceHangupGraceMs,
  d2ProbeSummary = null,
  knownSecrets = [],
}) {
  assertComparisonAuthorization({
    authorization,
    requestedEntries: providers,
  });

  if (googleLedger && typeof googleLedger.applyCapCeiling === "function") {
    googleLedger.applyCapCeiling(authorization.approvedCapsUsd.gemini_live);
  }

  let restoreFn = restoreDbState ?? null;
  const wrappedResetDbState = async (ctx) => {
    const info = await resetDbState(ctx);
    if (typeof info?.restoreOriginalState === "function") {
      restoreFn = info.restoreOriginalState;
    }
    return info;
  };
  const wrappedPrepareDbState = async (ctx) => {
    const info =
      typeof prepareDbState === "function"
        ? await prepareDbState(ctx)
        : await wrappedResetDbState(ctx);
    if (typeof info?.restoreOriginalState === "function") {
      restoreFn = info.restoreOriginalState;
    }
    return info;
  };

  const runsByProvider = {};
  let globalHardStopReason = null;

  try {
    // Build all provider cost meters upfront so we can detect pre-existing
    // hard stops and condition mismatches BEFORE touching DB or spawning APIs.
    const costMetersByProvider = new Map();
    for (const entry of providers) {
      const costMeter = createCostMeter({
        ...entry,
        approvedCapUsd: authorization.approvedCapsUsd[entry.provider],
        approvedGoogleCapUsd: authorization.approvedCapsUsd.gemini_live,
      });
      costMetersByProvider.set(entry.provider, costMeter);

      if (!globalHardStopReason && googleLedger?.stopped) {
        globalHardStopReason =
          googleLedger.stopReason ?? "google_ledger_previously_stopped";
      }
      const diskGlobalStop =
        costMeter?.persistentAdapter?.syncState?.()?.global_hard_stop ?? null;
      if (!globalHardStopReason && diskGlobalStop?.stopped) {
        globalHardStopReason = diskGlobalStop.reason ?? "global_hard_stop";
      }
      if (
        !globalHardStopReason &&
        costMeter?.stopped &&
        isHardStopReason(costMeter?.stopReason)
      ) {
        globalHardStopReason = costMeter.stopReason;
      }
    }

    if (globalHardStopReason) {
      for (const entry of providers) {
        runsByProvider[entry.provider] = buildHaltedProviderRun({
          provider: entry.provider,
          modelId: entry.modelId,
          secretVersion:
            entry.provider === "openai_realtime"
              ? (entry.openaiSecretVersion ?? authorization.openaiSecretVersion)
              : null,
          condition,
          reason: globalHardStopReason,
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

    for (const entry of providers) {
      const costMeter = costMetersByProvider.get(entry.provider);
      if (
        condition?.max_responses_per_call !== undefined &&
        costMeter?.maxResponsesPerCall !== condition.max_responses_per_call
      ) {
        throw new Error(
          `max_responses_per_call_mismatch:${entry.provider}:expected=${condition.max_responses_per_call}:actual=${costMeter?.maxResponsesPerCall}`,
        );
      }
    }

    // Phase A (Upfront Pre-Flight): prepare AND verify ALL providers' isolated
    // DB clones, APIs, Destinations settings, and runtime conditions BEFORE the
    // very first call of ANY provider is dialed. Any misbinding stops with 0
    // calls and 0 new ledger spend, and `finally` cleans up all clones/APIs.
    const preparedByProvider = new Map();
    const seenDbNames = new Set();
    const seenApiUrls = new Set();
    for (const entry of providers) {
      const prepInfo = await wrappedPrepareDbState({
        provider: entry.provider,
        modelId: entry.modelId,
      });
      const observedInitialDbSha = prepInfo?.initialDbStateSha256;
      if (
        !observedInitialDbSha ||
        observedInitialDbSha !== condition.initial_db_state_sha256
      ) {
        throw new Error(`initial_db_state_mismatch:${entry.provider}`);
      }
      if (providers.length > 1) {
        if (prepInfo?.databaseName) {
          if (seenDbNames.has(prepInfo.databaseName)) {
            throw new Error(
              `shared_provider_database_detected:${entry.provider}:${prepInfo.databaseName}`,
            );
          }
          seenDbNames.add(prepInfo.databaseName);
        }
        if (prepInfo?.apiBaseUrl) {
          if (seenApiUrls.has(prepInfo.apiBaseUrl)) {
            throw new Error(
              `shared_provider_api_url_detected:${entry.provider}:${prepInfo.apiBaseUrl}`,
            );
          }
          seenApiUrls.add(prepInfo.apiBaseUrl);
        }
      }
      if (typeof callDriver?.setApiBaseUrl === "function") {
        await callDriver.setApiBaseUrl(
          prepInfo?.apiBaseUrl ?? null,
          entry.provider,
        );
      }
      if (typeof verifyApiBinding === "function") {
        const bindingCheck = await verifyApiBinding({
          provider: entry.provider,
          modelId: entry.modelId,
          resetInfo: prepInfo,
          condition,
          phase: "preflight",
        });
        if (!bindingCheck || bindingCheck.ok !== true) {
          throw new Error(
            bindingCheck?.reason ||
              `api_binding_verification_failed:${entry.provider}`,
          );
        }
      }
      if (typeof callDriver?.getObservedCondition === "function") {
        const driverCond = await callDriver.getObservedCondition({
          provider: entry.provider,
          modelId: entry.modelId,
        });
        if (
          driverCond?.candidateSha &&
          driverCond.candidateSha !== condition.candidate_sha
        ) {
          throw new Error(`candidate_sha_mismatch:${entry.provider}`);
        }
        if (
          driverCond?.audioPackSha256 &&
          driverCond.audioPackSha256 !== condition.audio_pack_sha256
        ) {
          throw new Error(`audio_pack_runtime_mismatch:${entry.provider}`);
        }
      }
      preparedByProvider.set(entry.provider, prepInfo);
    }

    // Phase B (Sequential Execution): run each pre-verified provider on its
    // own isolated clone & API, preserving per-call binding verification and
    // halting remaining providers immediately on any hard stop.
    for (const entry of providers) {
      const preparedResetInfo = preparedByProvider.get(entry.provider) ?? null;
      if (!globalHardStopReason && googleLedger?.stopped) {
        globalHardStopReason =
          googleLedger.stopReason ?? "google_ledger_previously_stopped";
      }
      if (globalHardStopReason) {
        runsByProvider[entry.provider] = buildHaltedProviderRun({
          provider: entry.provider,
          modelId: entry.modelId,
          secretVersion:
            entry.provider === "openai_realtime"
              ? (entry.openaiSecretVersion ?? authorization.openaiSecretVersion)
              : null,
          condition,
          reason: globalHardStopReason,
          knownSecrets,
        });
        if (typeof releaseDbState === "function") {
          await releaseDbState({ provider: entry.provider });
        } else {
          await preparedResetInfo?.closeApi?.();
        }
        continue;
      }

      const costMeter = costMetersByProvider.get(entry.provider);
      try {
        const providerRun = await runComparisonForProvider({
          provider: entry.provider,
          modelId: entry.modelId,
          condition,
          costMeter,
          callDriver,
          resetDbState: wrappedResetDbState,
          preparedResetInfo,
          activateDbState,
          skipFinalRestore: true,
          verifyApiBinding,
          runS7KillSwitch,
          authorization,
          approvedMaxCallsPerProvider:
            authorization.approvedMaxCallsPerProvider,
          executionStage: authorization.executionStage ?? "full",
          openaiSecretVersion:
            entry.provider === "openai_realtime"
              ? (entry.openaiSecretVersion ?? authorization.openaiSecretVersion)
              : null,
          forceHangupGraceMs,
          knownSecrets,
        });
        runsByProvider[entry.provider] = providerRun;

        if (providerRun.hard_stopped && providerRun.hard_stop_reason) {
          globalHardStopReason = providerRun.hard_stop_reason;
        } else if (googleLedger?.stopped) {
          globalHardStopReason =
            googleLedger.stopReason ?? "google_ledger_previously_stopped";
        } else if (
          providerRun.cost_ledger?.stopped &&
          isHardStopReason(providerRun.cost_ledger?.stop_reason)
        ) {
          globalHardStopReason = providerRun.cost_ledger.stop_reason;
        }
      } finally {
        if (typeof releaseDbState === "function") {
          await releaseDbState({ provider: entry.provider });
        } else {
          await preparedResetInfo?.closeApi?.();
        }
      }
    }

    return buildSideBySideComparisonReport({
      condition,
      runsByProvider,
      googleSharedLedger: googleLedger ? googleLedger.getSummary() : null,
      d2ProbeSummary,
      knownSecrets,
    });
  } finally {
    if (typeof restoreFn === "function") {
      await restoreFn();
    }
  }
}
