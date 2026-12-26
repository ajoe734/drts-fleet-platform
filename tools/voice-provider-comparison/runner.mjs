import {
  DEFAULT_PROVIDER_BUDGET_CAPS_USD,
  MAX_RETRIES,
} from "./pricing-and-budget.mjs";
import { assertSafeComparisonReport } from "./privacy-sanitizer.mjs";
import {
  buildSideBySideComparisonReport,
  CALL_GROUPS,
  evaluateScenarioOutcome,
  SCENARIO_DEFINITIONS,
} from "./scenarios.mjs";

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
 * Runs all 5 LLM call groups (S1+S2, S3, S4, S5, S6) and the non-LLM S7
 * kill-switch check for a single provider under a strictly enforced CostMeter.
 * Zero auto-retries are performed.
 */
export async function runComparisonForProvider({
  provider,
  modelId,
  condition,
  costMeter,
  callDriver,
  resetDbState,
  runS7KillSwitch,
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

  const resetInfo = await resetDbState();
  if (
    !resetInfo ||
    resetInfo.initialDbStateSha256 !== condition.initial_db_state_sha256
  ) {
    throw new Error(`initial_db_state_mismatch:${provider}`);
  }

  const scenarioResults = [];
  let maxCallsReached = false;

  for (let i = 0; i < CALL_GROUPS.length; i += 1) {
    const group = CALL_GROUPS[i];
    const remainingScenarioIds = CALL_GROUPS.slice(i).flatMap(
      (g) => g.scenario_ids,
    );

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
    const onForceHangup = (reason) => {
      forcedHangupReason = reason;
      abortController.abort(new Error(reason));
      if (typeof callDriver.forceHangup === "function") {
        void Promise.resolve(
          callDriver.forceHangup(group.call_id, reason),
        ).catch(() => {});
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

    let driverResult = null;
    let driverError = null;
    try {
      // Single attempt only; MAX_RETRIES === 0.
      driverResult = await callDriver.runCallGroup({
        provider,
        modelId,
        callGroup: group,
        condition,
        hangupSignal: abortController.signal,
        recordUsage: (rawUsage) =>
          costMeter.recordUsageEvent(group.call_id, rawUsage),
      });
    } catch (err) {
      driverError = err instanceof Error ? err.message : String(err);
    }

    const connectedToProvider =
      driverResult?.connectedToProvider !== undefined
        ? Boolean(driverResult.connectedToProvider)
        : true;
    const endRes = costMeter.endCall(group.call_id, { connectedToProvider });

    const obsByScenario = driverResult?.observationsByScenario ?? {};
    for (const scenarioId of group.scenario_ids) {
      const rawObs = obsByScenario[scenarioId] ?? {};
      if (driverError && rawObs.status === undefined) {
        scenarioResults.push(
          evaluateScenarioOutcome(scenarioId, {
            ...rawObs,
            reason: `call_error:${driverError.slice(0, 80)}`,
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

    if (costMeter.stopped || !endRes.ok) {
      const restScenarioIds = CALL_GROUPS.slice(i + 1).flatMap(
        (g) => g.scenario_ids,
      );
      if (restScenarioIds.length > 0) {
        scenarioResults.push(
          ...buildNotRunScenarios(
            restScenarioIds,
            `stopped_by_cost_meter:${costMeter.stopReason ?? endRes.reason}`,
          ),
        );
      }
      maxCallsReached = true;
      break;
    }
  }

  const s7Id = "S7_OPS_GLOBAL_PAUSE_KILL_SWITCH";
  if (maxCallsReached || costMeter.stopped) {
    scenarioResults.push(
      evaluateScenarioOutcome(s7Id, {
        status: "not_run",
        reason: `stopped_by_cost_meter:${costMeter.stopReason ?? "call_loop_stopped"}`,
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

  // Ensure canonical ordering matching SCENARIO_DEFINITIONS.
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
    max_retries: MAX_RETRIES,
    condition,
    scenarios: ordered,
    cost_ledger: costMeter.getSummary(),
  };

  return assertSafeComparisonReport(runReport, knownSecrets);
}

/**
 * Executes multiple providers sequentially under the exact same condition
 * descriptor and produces a privacy-checked side-by-side comparison report.
 */
export async function runSameConditionComparison({
  condition,
  providers,
  createCostMeter,
  callDriver,
  resetDbState,
  runS7KillSwitch,
  d2ProbeSummary = null,
  knownSecrets = [],
}) {
  if (!Array.isArray(providers) || providers.length === 0) {
    throw new Error("no_providers_configured");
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
      knownSecrets,
    });
  }
  return buildSideBySideComparisonReport({
    condition,
    runsByProvider,
    d2ProbeSummary,
    knownSecrets,
  });
}
